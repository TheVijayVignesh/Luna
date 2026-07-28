# Conversation Session Manager — design

Phase 6. Continuous-conversation mode: the user says the wake phrase once
to *begin* a conversation, then speaks naturally without re-waking until
the session times out.

## Problem

Before Phase 6 the interaction model was strictly:

```
Hey Assistant → question → answer → Hey Assistant → question → answer → …
```

The wake phrase was required before every single request. That is not how
a real companion behaves.

## Behaviour after Phase 6

```
(wake phrase)  →  session ACTIVE
   │
   ├─ user speaks naturally ─────────────► answer  (no wake phrase)
   ├─ user speaks naturally ─────────────► answer  (no wake phrase)
   ├─ … every interaction resets the inactivity timer …
   │
   └─ no interaction for sessionTimeoutMs ─► session EXPIRES
                                            └─► back to Idle; wake phrase required again
```

## Components

### Shell: `ConversationSessionManager` (`apps/shell/src/conversation/sessionManager.ts`)

A small, pure, timer-based state holder:

- `touch()` — starts (or keeps) an Active session and re-arms the
  inactivity timer. Called on: wake word, VAD speech, STT partial, STT
  final, barge-in.
- `deactivate()` — ends the session immediately (`stop()`/dispose).
- `expire()` — force expiry (tests / manual).
- `isActive` — whether speech may auto-wake the assistant.
- `onExpire` callback — the ConversationManager uses it to return to
  Idle and re-arm the wake word detector.

### Config

`ConversationConfig.sessionTimeoutMs` (shell) — default **8 minutes**,
configurable in the companion manifest (`conversation.sessionTimeoutMs`)
and `DEFAULT_CONVERSATION_CONFIG`. Never hardcoded.

`MemoryConfig.session_timeout_s` + `SessionConfig.timeout_s` (brain) —
parallel timers so working memory is cleared even if the shell is absent.

### Wiring (ConversationManager)

- `onWakeWord()` → `session.touch()` then Idle→WakeDetected→Listening.
- `onVadSpeech()` in **Idle** → if `session.isActive`, transition
  Idle→Listening (auto-wake) + `session.touch()`; else no-op (wake
  phrase required).
- `onPartialTranscript` / `onFinalTranscript` → `session.touch()`.
- `onSessionExpired()` → `cancelInternal`, force Idle, re-arm wake word,
  emit `session_expired`.

### Brain: session + working memory

The brain keeps a parallel `WorkingMemoryStore` with the same timeout.
`MemoryManager.touch_session()` records activity + a working-memory note;
`WorkingMemoryStore` lazily drops idle sessions. So working memory is
cleared on session expiry even if the shell never sends an explicit
message.

## Session lifecycle

| State | Entered by | Exited by |
|---|---|---|
| Inactive | boot, expiry, stop() | first wake word / activate |
| Active | wake word (first) | inactivity timeout, stop() |
| Expired | inactivity timeout | next wake word |

## Why the shell owns the session

The wake-phrase gate lives in the shell's `ConversationManager` FSM
(Idle→Listening). Keeping the session manager beside that FSM means the
auto-wake decision (`session.isActive && VAD speech`) is a one-line
check in `onVadSpeech`, and the brain stays provider-independent — it
only holds the memory side of the session.
