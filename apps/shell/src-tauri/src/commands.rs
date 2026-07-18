//! Tauri command handlers callable from the renderer.

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tauri::{Manager, State, WebviewWindow};

use crate::ipc::{BrainIpc, IpcError, ReplyFrame};
use crate::monitor::{self, MonitorInfo};

#[derive(Serialize, Deserialize)]
pub struct HelloResult {
    pub ok: bool,
    pub reply: Option<ReplyFrame>,
    pub error: Option<String>,
    pub elapsed_ms: u128,
}

#[tauri::command]
pub fn brain_hello(ipc: State<Arc<BrainIpc>>, world: String) -> HelloResult {
    let started = std::time::Instant::now();
    match ipc.hello_blocking(&world) {
        Ok(reply) => HelloResult {
            ok: true,
            reply: Some(reply),
            error: None,
            elapsed_ms: started.elapsed().as_millis(),
        },
        Err(e) => HelloResult {
            ok: false,
            reply: None,
            error: Some(humanise_error(&e)),
            elapsed_ms: started.elapsed().as_millis(),
        },
    }
}

#[derive(Serialize, Deserialize)]
pub struct SendTurnResult {
    pub ok: bool,
    pub error: Option<String>,
    pub elapsed_ms: u128,
}

/// Route a user turn to the brain's reasoning runtime.
///
/// Phase 5.5: the renderer's `BrainClaudeCode` invokes this to start a
/// turn (`UserTurnMsg` over the Unix socket). The brain replies with a
/// Pong immediately and streams the response events on the publisher
/// pump; the renderer receives them on `assistant://claude_code_event`.
#[tauri::command]
pub fn brain_send_turn(
    ipc: State<Arc<BrainIpc>>,
    text: String,
    session_id: Option<String>,
    generation: Option<i64>,
) -> SendTurnResult {
    let started = std::time::Instant::now();
    let frame = serde_json::json!({
        "type": "user_turn",
        "id": uuid::Uuid::new_v4().to_string(),
        "text": text,
        "session_id": session_id,
        "generation": generation,
    });
    match ipc.send_message_blocking(&frame) {
        Ok(_) => SendTurnResult { ok: true, error: None, elapsed_ms: started.elapsed().as_millis() },
        Err(e) => SendTurnResult {
            ok: false,
            error: Some(humanise_error(&e)),
            elapsed_ms: started.elapsed().as_millis(),
        },
    }
}

/// Cancel the in-flight turn (barge-in).
///
/// Phase 5.5: the renderer's `BrainClaudeCode` invokes this when the user
/// interrupts. The brain cancels the reasoning stream AND the streaming
/// TTS worker so no audio plays after the interrupt.
#[tauri::command]
pub fn brain_cancel_turn(ipc: State<Arc<BrainIpc>>) -> SendTurnResult {
    let started = std::time::Instant::now();
    let frame = serde_json::json!({
        "type": "interrupt",
        "id": uuid::Uuid::new_v4().to_string(),
    });
    match ipc.send_message_blocking(&frame) {
        Ok(_) => SendTurnResult { ok: true, error: None, elapsed_ms: started.elapsed().as_millis() },
        Err(e) => SendTurnResult {
            ok: false,
            error: Some(humanise_error(&e)),
            elapsed_ms: started.elapsed().as_millis(),
        },
    }
}

#[tauri::command]
pub fn brain_status() -> &'static str {
    "Phase 4.4 — desktop polish"
}

#[derive(Serialize, Deserialize)]
pub struct PositionInfo {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[tauri::command]
pub fn current_position(window: WebviewWindow) -> Result<PositionInfo, String> {
    let pos = window.outer_position().map_err(|e| e.to_string())?;
    let size = window.outer_size().map_err(|e| e.to_string())?;
    Ok(PositionInfo {
        x: pos.x,
        y: pos.y,
        width: size.width,
        height: size.height,
    })
}

#[tauri::command]
pub fn save_current_position(
    app: tauri::AppHandle,
    window: WebviewWindow,
) -> Result<(), String> {
    let pos = window.outer_position().map_err(|e| e.to_string())?;
    let size = window.outer_size().map_err(|e| e.to_string())?;
    crate::store::capture(&app, pos.x, pos.y, size.width, size.height)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn enumerate_monitors() -> Vec<MonitorInfo> {
    monitor::enumerate()
}

fn humanise_error(e: &IpcError) -> String {
    match e {
        IpcError::NotConnected => {
            "Brain IPC socket is not bound. The Python brain is starting or failed to boot."
                .to_string()
        }
        IpcError::Io(e) => format!("I/O error talking to the brain: {e}"),
        IpcError::Decode(s) => format!("Malformed reply from the brain: {s}"),
        IpcError::Timeout(d) => format!("Brain did not reply within {d:?}"),
    }
}

/// Tauri command the renderer can call to confirm it
/// booted. Logs to stderr so we can see the React mount
/// in the Rust log even when the diagnostics event
/// channel is broken.
#[tauri::command]
pub fn renderer_alive(stage: String) {
    tracing::info!(stage = stage, "[diag] renderer_alive");
}
