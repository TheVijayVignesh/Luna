# Brain Memory (`apps/brain/src/assistant/memory`)

## Purpose

The persistent + temporary memory system, composed behind a single
`MemoryManager` facade. Three layers: **Profile** (durable user facts via
the knowledge store), **Episodic** (conversation history: recent turns +
semantically-relevant chunks), and **Working** (session-scoped, cleared on
session expiry). Provider-independent: nothing here knows about MiniMax or
any LLM backend.

Phase 7 adds **memory extraction** (ADR-034): the persona teaches the
model to emit internal `[MEMORY]` notes; `MemoryManager.remember_notes`
applies a hard allowlist before persisting durable facts. See
`extraction.py` and `docs/MEMORY_ARCHITECTURE.md`.

It does NOT: run the reasoning pipeline, decide what belongs in a prompt
(the orchestrator calls `build_turn_context`), or talk to the shell.

## Public interface

### `manager.py` — `MemoryManager`

- `__init__(*, episodic, semantic, knowledge, working, episodic_n=10,
  semantic_top_k=8, knowledge_top_k=8, semantic_relevance=0.35,
  memory_confidence=0.6)`.
- Profile: `async set_profile_fact(key, value, *, category="user",
  source="agent", confidence=1.0)`, `async get_profile_fact(key)`,
  `async profile_context() -> str`.
- Extraction: `async remember_notes(notes: list[MemoryNote]) -> int`
  (persists accepted `[MEMORY]`-derived facts, returns how many).
- Episodic: `async append_turn(*, session_id, user_text, assistant_text,
  turn_index, tool_calls=None, tool_results=None)` (also chunk-indexes
  the exchange into the semantic store),
  `async episodic_context(session_id, user_text) -> str`.
- Working: `set_working(session_id, key, value)`,
  `get_working(session_id, key)`, `working_context(session_id) -> str`,
  `clear_working(session_id)`, `is_session_active(session_id)`,
  `touch_session(session_id, key, value)`.
- Turn assembly: `async build_turn_context(session_id, user_text) -> str`
  (profile + working + episodic, `""` when nothing retrievable, capped).
- `async close()` — closes all stores, clears working memory.

### Store protocols — `types.py`

- `EpisodicStore` — `append(EpisodicTurn)`, `last_n(session_id, n)`,
  `recent(limit)`.
- `SemanticStore` — `upsert(SemanticChunk)`, `search(query, *, k,
  min_score=0.0)`, `search_with_embedding(embedding, *, k, min_score=0.0)`.
  `min_score` is the relevance floor (0 disables).
- `KnowledgeStore` — `upsert(KnowledgeFact)`, `get(key)`,
  `search(query, *, k)`, `decay_confidence(*, half_life_days)`.
- `MemoryStores` — value container bundling `episodic`, `semantic`,
  `knowledge`, `working`; `async close()`.

### Implementations

- `SQLiteEpisodicStore(path)` — aiosqlite, WAL.
- `InMemoryEpisodicStore()` — list-backed (tests/minimal boots).
- `LanceDBSemanticStore(path, *, embedder)` — LanceDB vector index;
  `min_score` filters by explicit cosine similarity.
- `InMemorySemanticStore()` — char-overlap relevance heuristic (tests).
- `LanceDBKnowledgeStore(path, *, embedder)` — LanceDB facts w/ confidence
  decay.
- `InMemoryKnowledgeStore()` — dict-backed (default in `__main__`).
- `WorkingMemoryStore(timeout_s=None)` — in-memory, session-scoped,
  lazily expires idle sessions after `timeout_s`.
- `BgeSmallEmbedder` / `HashingEmbedder` — embeddings (see `embeddings.py`).
- `extraction.py` — `MemoryNote`, `extract_memory_notes(text)`,
  `strip_memory_notes(text)`.

## File inventory

```
__init__.py    — re-exports every store + MemoryManager + extraction
types.py       — Episodic/Semantic/Knowledge protocols + MemoryStores
manager.py     — MemoryManager facade (incl. remember_notes)
extraction.py  — [MEMORY] note parser + strip_memory_notes
episodic.py    — SQLiteEpisodicStore + InMemoryEpisodicStore
semantic.py    — LanceDBSemanticStore + InMemorySemanticStore
knowledge.py   — LanceDBKnowledgeStore + InMemoryKnowledgeStore
working.py     — WorkingMemoryStore (session-scoped, TTL)
embeddings.py  — Embedder Protocol + HashingEmbedder + BgeSmallEmbedder
```

## Data structures / types

Schemas live in `brain/types.py`: `EpisodicTurn`, `SemanticChunk`,
`KnowledgeFact`, `SessionSummary`, `WorkingMemoryEntry` (see the brain
README for fields). Key non-obvious fields:
- `EpisodicTurn.turn_index` — `turn*2` (user) / `turn*2+1` (assistant);
  ordering key for `last_n`.
- `KnowledgeFact.category` — Literal `user|hardware|software|preferences|
  project|coding_style|misc`.
- `KnowledgeFact.confidence` — decays over time; `prune_threshold`
  (`MemoryConfig`) governs pruning.
- `WorkingMemoryEntry.updated_at` — used by `snapshot()` ordering.

## Dependencies

- **Depends on**: `brain.types` (schemas), `assistant.paths` (DATA_DIR —
  used by `__main__` when constructing stores), `numpy` + `scipy`
  (embeddings/limiter not here; embedding model via sentence-transformers).
- **Depended on by**: `brain.orchestrator` (constructs MemoryManager,
  calls `build_turn_context`/`append_turn`), `assistant.__main__`
  (builds `MemoryStores`).
- **External deps**: `aiosqlite`, `lancedb`, `sentence-transformers`,
  `numpy`, `pyarrow` (via LanceDB).

## Invariants & gotchas

- **Do NOT couple memory to the LLM provider.** `MemoryManager` imports
  nothing from pydantic-ai/openai.
- **`MemoryStores.working` is optional** (`Any | None`) — the strict
  Protocol bundle only covers the durable stores, so existing fakes keep
  working. The orchestrator fills in a `WorkingMemoryStore` if absent.
- **`build_turn_context` never injects the whole history** — only
  `episodic_n` recent turns + `semantic_top_k` relevant (relevance-floored)
  chunks, deduped and capped.
- **Extraction is two-gated**: the persona prompt teaches the model what
  to remember (`[MEMORY]` notes); `remember_notes` enforces category +
  confidence + length. Noise never becomes a durable fact. The dialogue
  layer strips `[MEMORY]` so a note can never be spoken.
- **`__main__.py` uses `InMemoryKnowledgeStore` for profile facts today**
  — profile memory does NOT persist across restarts yet (tech debt, see
  `ARCHITECTURE.md`).
- **The LanceDB semantic table is empty until something writes chunks** —
  `search` logs "Table not found" per turn until then; benign.
- **`WorkingMemoryStore` expiry is lazy**: checked on `set/get/snapshot/
  is_session_active`, not on a background timer. Sessions idle longer than
  `timeout_s` are dropped.
- **Store writes are wrapped in try/except and logged** — a failed store
  never breaks a turn. `build_turn_context` catches per-store failures.
- **`InMemorySemanticStore.search` uses a char-overlap heuristic** — good
  for deterministic tests, NOT a real embedder. Don't use it in prod.

## Common tasks

1. **Persist a new memory shape**: add a Pydantic schema to
   `brain/types.py`, a protocol method in `types.py`, implement it in the
   concrete stores, expose it on `MemoryManager`, and (if it should reach
   the prompt) include it in `build_turn_context`.
2. **Swap profile storage to LanceDB**: change `__main__.py` to construct
   `LanceDBKnowledgeStore` instead of `InMemoryKnowledgeStore` (the class
   already exists).
3. **Teach the model a new memory kind**: add the remember rule to the
   persona's Memory layer (`assistant/persona.py`), ensure the category is
   in the `_NOTE_CATEGORIES` allowlist, and add an extraction test.
4. **Tune retrieval**: `MemoryConfig.semantic_top_k` / `episodic_n` /
   `knowledge_top_k` / `semantic_relevance` / `memory_confidence`, or the
   `MemoryManager` constructor args.

## Testing

```bash
cd apps/brain && uv run --quiet python -m pytest -q tests/test_memory.py \
  tests/test_memory_manager.py
```

Covers store round-trips (SQLite in-memory file, in-memory fakes), the
three-layer facade, working-memory expiry, and `build_turn_context`
assembly. Not covered: real LanceDB vector search, real bge-small model
load, cross-restart persistence of profile facts.

## Cross-references

[brain README](../../../README.md) · [System architecture](../../../../../ARCHITECTURE.md) ·
[brain core](../brain/README.md) · [config](../../config.py)
