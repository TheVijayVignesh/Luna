//! IPC client the Tauri commands use to talk to the Python brain.
//!
//! Phase 1: a long-lived consumer thread pumps any incoming audio events
//! (VadState / WakeWord / SttPartial / SttFinal) from the brain out as Tauri
//! events (`assistant://voice_event`) so the frontend can render live
//! transcripts and state.
//!
//! Phase 4.4: a sibling consumer pumps `assistant://silhouette_update`
//! Tauri events the renderer publishes (via `appHandle.emit` with a
//! `{width, height, bits: base64}` payload) into
//! [`crate::silhouette::update`]. This is what makes the
//! click-through hit-test consult the live avatar silhouette.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;

use crate::silhouette::{self, Silhouette};
use crate::supervisor::ipc_socket_path;

#[derive(Debug, thiserror::Error)]
pub enum IpcError {
    #[error("brain not connected")]
    NotConnected,
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    #[error("decode: {0}")]
    Decode(String),
    #[error("timeout after {0:?}")]
    Timeout(Duration),
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct HelloFrame {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub world: String,
    #[serde(default)]
    pub ts_ms: u64,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ReplyFrame {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub world: Option<String>,
    #[serde(default)]
    pub ts_ms: u64,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(tag = "type")]
pub enum VoiceEvent {
    #[serde(rename = "vad_state")]
    VadState {
        id: String,
        state: String,
        speech_prob: f64,
        frame_index: u64,
    },
    #[serde(rename = "wake_word")]
    WakeWord {
        id: String,
        word: String,
        confidence: f64,
        model_id: String,
    },
    #[serde(rename = "stt_partial")]
    SttPartial {
        id: String,
        text: String,
        language: Option<String>,
        utterance_id: String,
    },
    #[serde(rename = "stt_final")]
    SttFinal {
        id: String,
        text: String,
        language: Option<String>,
        utterance_id: String,
    },
    #[serde(rename = "tts_start")]
    TtsStart {
        id: String,
        voice: String,
        sample_rate_hz: u32,
        generation_id: i64,
    },
    #[serde(rename = "tts_audio")]
    TtsAudio {
        id: String,
        generation_id: i64,
        sample_rate_hz: u32,
        samples_b64: String,
        flush: bool,
        #[serde(default)]
        visemes: Vec<i64>,
    },
    #[serde(rename = "tts_end")]
    TtsEnd {
        id: String,
        generation_id: i64,
        cancelled: bool,
    },
}

/// Wire format for the silhouette update published by the renderer.
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SilhouetteUpdate {
    pub width: u32,
    pub height: u32,
    pub bits_b64: String,
}

impl SilhouetteUpdate {
    pub fn decode(&self) -> Option<Silhouette> {
        let bytes = base64_decode(&self.bits_b64)?;
        let expected = (self.width as usize * self.height as usize).div_ceil(8);
        if bytes.len() != expected {
            return None;
        }
        Some(Silhouette {
            width: self.width,
            height: self.height,
            bits: bytes,
        })
    }
}

static LOCK: Lazy<Mutex<()>> = Lazy::new(|| Mutex::new(()));

pub struct BrainIpc {
    app: Option<AppHandle>,
    _private: (),
}

impl Default for BrainIpc {
    fn default() -> Self {
        Self::new()
    }
}

impl BrainIpc {
    pub fn new() -> Self {
        Self {
            app: None,
            _private: (),
        }
    }

    /// Bind the long-lived Tauri-side consumer so voice events from the brain
    /// are emitted as `assistant://voice_event` Tauri events on the runtime.
    pub fn attach_app(&mut self, app: AppHandle) {
        self.app = Some(app);
    }

    /// Send a Hello frame and wait for the echoed reply.
    pub fn hello_blocking(&self, world: &str) -> Result<ReplyFrame, IpcError> {
        let frame = HelloFrame {
            id: uuid::Uuid::new_v4().to_string(),
            kind: "hello".to_string(),
            world: world.to_string(),
            ts_ms: now_ms(),
        };
        self.send_frame_blocking(&frame)
    }

    /// Send an arbitrary JSON message to the brain and wait for one reply.
    ///
    /// Phase 5.5: the shell routes user turns and barge-in cancels through
    /// here. The message must be serialisable to the brain's discriminated
    /// IPC envelope (`{"type": "user_turn" | "interrupt", …}`); the brain
    /// replies with a Pong and streams response events on the publisher
    /// pump (see `spawn_voice_consumer`).
    pub fn send_message_blocking<T: serde::Serialize>(
        &self,
        message: &T,
    ) -> Result<ReplyFrame, IpcError> {
        let payload = serde_json::to_vec(message).expect("message serialises");
        self.send_bytes_blocking(&payload)
    }

    fn send_frame_blocking(&self, frame: &HelloFrame) -> Result<ReplyFrame, IpcError> {
        let payload = serde_json::to_vec(frame).expect("hello serialises");
        self.send_bytes_blocking(&payload)
    }

    fn send_bytes_blocking(&self, payload: &[u8]) -> Result<ReplyFrame, IpcError> {
        let socket: PathBuf = ipc_socket_path();
        let _g = LOCK.lock().map_err(|_| IpcError::NotConnected)?;

        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_io()
            .enable_time()
            .build()
            .map_err(IpcError::Io)?;
        runtime.block_on(async_send_bytes(&socket, payload))
    }

    /// Spin up a background tokio task that maintains a long-lived connection
    /// to the brain and emits any incoming audio event as a Tauri event.
    pub fn spawn_voice_consumer(&self) {
        if let Some(app) = self.app.clone() {
            std::thread::spawn(move || {
                let runtime = tokio::runtime::Builder::new_current_thread()
                    .enable_io()
                    .enable_time()
                    .build()
                    .expect("tokio runtime");
                runtime.block_on(voice_consumer_loop(app));
            });
        }
    }

    /// Phase 4.4: install a Tauri-event listener for the renderer-published
    /// silhouette mask. The renderer posts `assistant://silhouette_update`
    /// whenever it has a new mask; we forward it to the silhouette store.
    pub fn spawn_silhouette_consumer(&self) {
        if let Some(app) = self.app.clone() {
            std::thread::spawn(move || {
                let runtime = tokio::runtime::Builder::new_current_thread()
                    .enable_io()
                    .enable_time()
                    .build()
                    .expect("tokio runtime");
                runtime.block_on(silhouette_event_loop(app));
            });
        }
    }
}

async fn voice_consumer_loop(app: AppHandle) {
    let socket = ipc_socket_path();
    loop {
        if let Err(err) = consume_once(&app, &socket).await {
            tracing::debug!(error = %err, "voice consumer disconnected; will retry");
            tokio::time::sleep(Duration::from_millis(750)).await;
        }
    }
}

async fn consume_once(app: &AppHandle, socket: &Path) -> anyhow::Result<()> {
    let mut stream = tokio::time::timeout(
        Duration::from_millis(1500),
        UnixStream::connect(socket),
    )
    .await
    .map_err(|_| anyhow::anyhow!("timeout connecting to brain"))??;

    let (mut r, mut w) = stream.into_split();

    // Send a Hello to register our interest in subsequent pushes.
    let hello = HelloFrame {
        id: uuid::Uuid::new_v4().to_string(),
        kind: "hello".to_string(),
        world: "subscribe".to_string(),
        ts_ms: now_ms(),
    };
    let payload = serde_json::to_vec(&hello).unwrap();
    let len = payload.len() as u32;
    w.write_all(&len.to_be_bytes()).await?;
    w.write_all(&payload).await?;
    w.flush().await?;

    // Read framed messages forever. Each frame is one of:
    //   - A typed `VoiceEvent` (VadState / WakeWord / SttPartial / SttFinal
    //     / TtsStart / TtsEnd / TtsAudio) — emitted on
    //     `assistant://voice_event`.
    //   - A `Hello` carrier with `world = "type|key=value|..."` carrying
    //     a Claude Code event (speak_delta / claude_code_token /
    //     claude_code_end / claude_code_error / claude_code_session_*
    //     / turn_started / turn_completed / tool_use / permission_request
    //     / tts_request). Emitted on `assistant://claude_code_event`.
    loop {
        let mut len_buf = [0u8; 4];
        r.read_exact(&mut len_buf).await?;
        let len = u32::from_be_bytes(len_buf) as usize;
        if len == 0 || len > 8 * 1024 * 1024 {
            return Err(anyhow::anyhow!("invalid frame length {len}"));
        }
        let mut body = vec![0u8; len];
        r.read_exact(&mut body).await?;

        if let Ok(event) = serde_json::from_slice::<VoiceEvent>(&body) {
            let _ = app.emit("assistant://voice_event", &event);
            continue;
        }
        if let Ok(hello) = serde_json::from_slice::<HelloFrame>(&body) {
            // The orchestrator encodes Claude Code events as
            // `Hello { world: "type|key=value|..." }`. Route to
            // the Claude Code channel if the world prefix is
            // one we recognise. Unknown prefixes are dropped
            // (a stale protocol the renderer doesn't speak).
            if let Some(event_type) = claude_code_event_type(&hello.world) {
                let payload = ClaudeCodeShellEvent {
                    event_type: event_type.to_string(),
                    world: hello.world.clone(),
                    ts_ms: hello.ts_ms,
                };
                let _ = app.emit("assistant://claude_code_event", &payload);
            }
        }
    }
}

/// Recognised prefixes for the `Hello`-carrier Claude Code events
/// the orchestrator publishes. Returns the renderer-side event
/// type label. New types must be added here AND to the shell-side
/// `ClaudeCodeEvent` union in `apps/shell/src/conversation/
/// BrainClaudeCode.ts`.
fn claude_code_event_type(world: &str) -> Option<&'static str> {
    let kind = world.split('|').next().unwrap_or("");
    match kind {
        "speak_delta" => Some("speak_delta"),
        "claude_code_token" => Some("claude_code_token"),
        "claude_code_end" => Some("claude_code_end"),
        "claude_code_error" => Some("claude_code_error"),
        "claude_code_session_started" => Some("claude_code_session_started"),
        "claude_code_session_disconnected" => Some("claude_code_session_disconnected"),
        "claude_code_session_resumed" => Some("claude_code_session_resumed"),
        "turn_started" => Some("turn_started"),
        "turn_completed" => Some("turn_completed"),
        "tool_use" => Some("tool_use"),
        "permission_request" => Some("permission_request"),
        "tts_request" => Some("tts_request"),
        "tts_end" => Some("tts_end"),
        "thinking_delta" => Some("thinking_delta"),
        _ => None,
    }
}

/// Tauri-side payload for `assistant://claude_code_event`. The
/// renderer parses `world` (a `type|key=value|...` string) to
/// reconstruct the typed event. This is the same wire format
/// the brain already uses; we don't change the brain to
/// support a richer envelope just for one renderer.
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ClaudeCodeShellEvent {
    pub event_type: String,
    pub world: String,
    pub ts_ms: u64,
}

/// Phase 4.4: listen for `assistant://silhouette_update` events from
/// the renderer and forward them to the silhouette store. We use a
/// plain Tauri event listener (not a brain IPC frame) because the
/// silhouette is purely a render-side construct.
async fn silhouette_event_loop(app: AppHandle) {
    use tauri::Listener;
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<SilhouetteUpdate>();
    let app_for_listener = app.clone();
    let _ = app_for_listener.listen_any("assistant://silhouette_update", move |event| {
        if let Ok(update) = serde_json::from_str::<SilhouetteUpdate>(event.payload()) {
            let _ = tx.send(update);
        }
    });
    // Also listen for `assistant://diagnostics` — frontend console
    // output and JS errors — and re-emit them via the tracing
    // subscriber so they show up in the launch log.
    let (diag_tx, mut diag_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    let app_for_diag = app.clone();
    let _ = app_for_diag.listen_any("assistant://diagnostics", move |event| {
        if let Ok(payload) = serde_json::from_str::<serde_json::Value>(event.payload()) {
            let level = payload.get("level").and_then(|v| v.as_str()).unwrap_or("log");
            let source = payload.get("source").and_then(|v| v.as_str()).unwrap_or("?");
            let message = payload.get("message").and_then(|v| v.as_str()).unwrap_or("");
            let _ = diag_tx.send(format!("[diag:{level}:{source}] {message}"));
        }
    });
    loop {
        tokio::select! {
            Some(update) = rx.recv() => {
                if let Some(silhouette) = update.decode() {
                    silhouette::update(silhouette);
                }
            }
            Some(msg) = diag_rx.recv() => {
                tracing::info!("{}", msg);
            }
            else => break,
        }
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

async fn async_send_bytes(socket: &Path, payload: &[u8]) -> Result<ReplyFrame, IpcError> {
    let mut stream = match tokio::time::timeout(
        Duration::from_millis(1500),
        UnixStream::connect(socket),
    )
    .await
    {
        Ok(Ok(s)) => s,
        Ok(Err(e))
            if matches!(
                e.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused
            ) =>
        {
            return Err(IpcError::NotConnected);
        }
        Ok(Err(e)) => return Err(IpcError::Io(e)),
        Err(_) => return Err(IpcError::Timeout(Duration::from_millis(1500))),
    };

    let len = payload.len() as u32;
    let header = len.to_be_bytes();
    let (mut r, mut w) = stream.into_split();

    w.write_all(&header).await?;
    w.write_all(payload).await?;
    w.flush().await?;

    let mut len_buf = [0u8; 4];
    r.read_exact(&mut len_buf).await?;
    let len = u32::from_be_bytes(len_buf) as usize;
    if len == 0 || len > 8 * 1024 * 1024 {
        return Err(IpcError::Decode(format!("invalid length {len}")));
    }
    let mut body = vec![0u8; len];
    r.read_exact(&mut body).await?;

    let reply: ReplyFrame = serde_json::from_slice(&body)
        .map_err(|e| IpcError::Decode(e.to_string()))?;
    Ok(reply)
}

/// Minimal RFC 4648 base64 decoder. The renderer's mask update
/// already travels as a JSON object; we need raw bytes to feed the
/// silhouette store, so we decode here rather than pulling in the
/// `base64` crate.
fn base64_decode(s: &str) -> Option<Vec<u8>> {
    fn val(c: u8) -> Option<u8> {
        match c {
            b'A'..=b'Z' => Some(c - b'A'),
            b'a'..=b'z' => Some(c - b'a' + 26),
            b'0'..=b'9' => Some(c - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }
    let bytes = s.as_bytes();
    if bytes.len() % 4 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len() / 4 * 3);
    let mut buf: u32 = 0;
    let mut bits: u32 = 0;
    for &c in bytes {
        if c == b'=' {
            break;
        }
        let v = val(c)?;
        buf = (buf << 6) | v as u32;
        bits += 6;
        if bits == 24 {
            out.push((buf >> 16) as u8);
            out.push((buf >> 8) as u8);
            out.push(buf as u8);
            bits = 0;
            buf = 0;
        }
    }
    if bits == 12 {
        out.push((buf >> 4) as u8);
    } else if bits == 18 {
        out.push((buf >> 10) as u8);
        out.push((buf >> 2) as u8);
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_round_trip() {
        // "AQID" == [1, 2, 3]
        assert_eq!(base64_decode("AQID"), Some(vec![1, 2, 3]));
        // "AAA=" == 2 bytes: 18 bits of A=0 → 0x00 0x00
        assert_eq!(base64_decode("AAA="), Some(vec![0, 0]));
        // "AA==" == 1 byte: 12 bits of A=0 → 0x00
        assert_eq!(base64_decode("AA=="), Some(vec![0]));
        // empty
        assert_eq!(base64_decode(""), Some(vec![]));
    }

    #[test]
    fn silhouette_update_validates_length() {
        let u = SilhouetteUpdate {
            width: 4,
            height: 4,
            // 4*4=16 bits = 2 bytes; we provide 1 → should reject.
            bits_b64: "AA==".into(),
        };
        assert!(u.decode().is_none());
    }
}
