# Memory architecture — MemoryManager (Phase 6)

## Problem

Before Phase 6, memory existed as three raw stores (`SQLiteEpisodicStore`,
`LanceDBSemanticStore`, `LanceDBKnowledgeStore`) that the orchestrator
called directly. There was:
- no dedicated Memory Manager interface,
- no *working memory* (session-scoped, temporary),
- no *profile memory* abstraction (durable user facts were just
  "knowledge facts" queried ad hoc),
- no relevance-filtered retrieval (the orchestrator injected the last-N
  raw turns).

## Design

`MemoryManager` (`apps/brain/src/assistant/memory/manager.py`) is the
single facade the reasoning pipeline uses. It composes three independent
layers behind one stable, provider-independent interface:

```
                    ┌──────────────────────────────┐
                    │         MemoryManager        │
                    └──────────────┬───────────────┘
          ┌───────────────┬────────┴───────┬───────────────┐
          ▼               ▼                ▼               ▼
   Profile Memory   Episodic Memory   Working Memory   (semantic)
   (KnowledgeStore) (EpisodicStore)  (WorkingMemory)   (LanceDB)
    durable facts   recent turns     session-scoped    relevance
    categories      + semantic       temporary,        ranking for
    user/hardware/   related chunks  cleared on        episodic
    preferences/                     session expiry    retrieval
    coding_style/
    project
```

### Layer 4 — Memory extraction (durable facts from conversation)

Phase 7 (ADR-034) adds **extraction**: the persona's Memory layer instructs
the reasoning model to emit internal `[MEMORY]` notes (never inside
`[SPEAK]`) when it notices a durable fact, in the form:

```
[MEMORY]category: key = value | confidence=0.9[/MEMORY]
```

A single block may pack several `|`-separated facts. `assistant.memory.extraction`
parses them tolerantly; `MemoryManager.remember_notes` then applies a hard
allowlist before persisting as profile facts:

- category must be a known profile category (`user`, `hardware`, `software`,
  `preferences`, `project`, `coding_style`, `misc`);
- confidence must clear `MemoryConfig.memory_confidence` (default 0.6);
- the value must be sane length (2..512 chars).

This is the two-gate design: the persona prompt teaches the model WHAT to
remember; the allowlist guarantees noise can never become a durable fact.
The dialogue layer strips `[MEMORY]` blocks so a note is never spoken.

### Layer 1 — Profile memory (durable)

Long-term facts about the user: preferred name, hardware, preferences,
coding style, long-term projects. Backed by the existing
`KnowledgeStore` (LanceDB in prod, in-memory in tests) with the
`user/hardware/software/preferences/project/coding_style` categories.
Persists indefinitely until explicitly modified.

API: `set_profile_fact(key, value, category=…)`,
`get_profile_fact(key)`, `profile_context()`.

### Layer 2 — Episodic memory (history)

Conversation history, retrieved *selectively*:
- **Recent** same-session turns (`EpisodicStore.last_n`).
- **Relevant** past chunks via semantic search (`SemanticStore.search`
  on the user text — embedding-ranked, k=8 default) with a **relevance
  floor** (`MemoryConfig.semantic_relevance`, default 0.35): semantic hits
  below the cosine bar are dropped so unrelated memories never flood the
  context.
- Semantic hits are **deduped** against the recent turns and the total
  injected context is **capped** (~1400 chars).
- Never blindly inject the whole history.

**Write path (Phase 7):** each turn is also chunked (~800 chars) and
indexed into the semantic store on `append_turn`, so cross-session recall
has something to retrieve (previously the semantic store was never
populated in production).

API: `append_turn(...)` (persist one user+assistant exchange),
`episodic_context(session_id, user_text)`.

### Layer 3 — Working memory (temporary)

Current-session context: the active goal, recent topic, last question.
Backed by the new in-memory `WorkingMemoryStore`
(`apps/brain/src/assistant/memory/working.py`), keyed by
`(session_id, key)`. **Cleared automatically when the conversation
session expires** (lazy expiry via the session timeout).

API: `set_working(session_id, key, value)`, `get_working(...)`,
`working_context(session_id)`, `clear_working(session_id)`,
`touch_session(session_id, key, value)`.

### Turn-context assembly

`build_turn_context(session_id, user_text)` renders profile + working +
episodic into one compact `[Memory context for this turn]` block the
orchestrator folds into the prompt. Returns `""` when nothing is
retrievable, and degrades gracefully if any store is unavailable.

## Provider independence

`MemoryManager` imports nothing from MiniMax, PydanticAI, or any
reasoning backend. It exposes typed reads/writes and one context
renderer. Swapping the LLM provider does not touch memory code.

## Storage technologies

| Layer | Prod store | Test store |
|---|---|---|
| Profile | `LanceDBKnowledgeStore` (LanceDB + bge-small embeddings) | `InMemoryKnowledgeStore` |
| Episodic (recent) | `SQLiteEpisodicStore` (aiosqlite, WAL) | `InMemoryEpisodicStore` |
| Episodic (semantic) | `LanceDBSemanticStore` | `InMemorySemanticStore` |
| Working | `WorkingMemoryStore` (in-memory, session-scoped) | same |

`InMemoryEpisodicStore` / `InMemorySemanticStore` were added in Phase 6
so the facade works without a database or embedder in tests and minimal
boots.

## Future extension points

- **Semantic search** already exists (`SemanticStore` + embeddings).
- **Vector DB** already exists (LanceDB); the facade isolates it.
- **Long-term reasoning** — add an `EpisodicStore.summarize()` /
  session-summary writer behind `MemoryManager`; the `SessionSummary`
  type already exists in `brain/types.py`.
- **Memory tools/MCP** — expose `MemoryManager` to a future memory MCP
  server; the interface is already typed and provider-independent.
