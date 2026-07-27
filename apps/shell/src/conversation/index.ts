/**
 * Public surface of the conversation subsystem.
 * Re-exports the orchestrator, state machine, types, and
 * adapters so the App.tsx (and future tests) can wire them
 * up with one import.
 */

export {
  ConversationManager,
  type ConversationManagerDeps,
} from "./ConversationManager";

export {
  ConversationStateMachine,
  CancellationToken,
  type TransitionTrigger,
  type TransitionResult,
  type ConversationStateListener,
} from "./ConversationStateMachine";

export {
  type ConversationConfig,
  type ConversationState,
  type ConversationEvent,
  type InterruptReason,
  type TurnEndReason,
  type PartialTranscript,
  type ClaudeCodeToken,
  type SpokenToken,
  type TtsSentence,
  type TtsAudioChunk,
  type MappedRendererState,
  DEFAULT_CONVERSATION_CONFIG,
  mapToRendererState,
  mapToIdleStateHint,
} from "./types";

export {
  type IWakeWord,
  type ISpeechRecognizer,
  type IClaudeCode,
  type IClaudeCodeTurnHandle,
  type IDialogueLayer,
  type ITTS,
  type ITTSHandle,
  type IAudioPlayer,
  type IConversationAnimation,
  type IConversationBubble,
  type IConversationTelemetry,
  type ITranscriptSink,
  type ConversationEventListener,
  type Unsubscribe,
  NullTelemetry,
} from "./interfaces";

export {
  AnimationAdapter,
  SpeechBubbleAdapter,
  WebAudioPlayer,
  ConsoleTelemetry,
} from "./adapters";

export { DialogueLayer } from "./dialogueLayer";

export {
  ConversationSessionManager,
  DEFAULT_SESSION_TIMEOUT_MS,
  type ConversationSessionManagerDeps,
} from "./sessionManager";

export {
  TauriVoiceAdapter,
  type VoiceEvent,
  type BrainStatus,
  type AudioContextFactory,
  defaultAudioContextFactory,
} from "./TauriVoiceAdapter";

export {
  TauriEventBus,
  FakeEventBus,
  type IEventBus,
  type EventSubscription,
  type AttachableSubscription,
  type Unsubscribe as EventUnsubscribe,
} from "./eventBus";

export {
  BrainClaudeCode,
  CLAUDE_CODE_CHANNEL,
  USER_TURN_CHANNEL,
  type ClaudeCodeEvent,
  type BrainClaudeCodeDeps,
} from "./BrainClaudeCode";

export { type UserTurn } from "./types";
