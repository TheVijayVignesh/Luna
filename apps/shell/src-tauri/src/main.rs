//! Assistant desktop shell — main entry.
//!
//! v0.5 (desktop companion redesign):
//!   - borderless, transparent, always-on-top, click-through
//!     window; no rounded corners, no vibrancy.
//!   - default position: bottom-right of the primary monitor
//!     (the "desktop companion" position) when no saved
//!     position is available; saved positions are restored
//!     with monitor-aware clamping as in Phase 4.4.
//!   - the renderer is the WebGL canvas; nothing else renders
//!     except the temporary speech bubble.
//!   - click-through hit-test consults the silhouette mask
//!     published by the renderer (Phase 4.4 wiring kept).
//!
//! v0.5 removes the old dashboard / status / latency / phase
//! text completely. The avatar is the interface.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod click_through;
mod commands;
mod ipc;
mod menu;
mod monitor;
mod panel;
mod silhouette;
mod store;
mod supervisor;

use std::sync::Arc;

use tauri::{Listener, Manager, PhysicalSize, LogicalPosition, RunEvent, WindowEvent};

use crate::monitor::MonitorInfo;
use tracing_subscriber::{fmt, EnvFilter};

/// Application entry.
fn main() {
    init_tracing();

    tauri::Builder::default()
        .plugin(tauri_plugin_store::Builder::default().build())
        .setup(|app| {
            let handle = app.handle().clone();
            tracing::info!("[boot] tauri setup() entered");

            // 1. Build the IPC client used by Tauri commands.
            let mut brain_ipc = ipc::BrainIpc::new();
            brain_ipc.attach_app(handle.clone());
            brain_ipc.spawn_voice_consumer();
            brain_ipc.spawn_silhouette_consumer();
            let brain_ipc = Arc::new(brain_ipc);
            app.manage(brain_ipc.clone());

            // 2. Spawn the Python brain and supervise it.
            supervisor::spawn_brain(app.handle().clone(), brain_ipc.clone());

            // 3. Configure the main floating window once it is created.
            tracing::info!("[boot] get_webview_window(\"main\") …");
            if let Some(window) = handle.get_webview_window("main") {
                tracing::info!("[boot] window exists, ns_window_handle present");

                // Log the full monitor layout so we can see
                // whether the resolved position lands on a
                // visible display.
                let monitors = crate::monitor::enumerate();
                tracing::info!(count = monitors.len(), "[boot] monitor layout");
                for (i, m) in monitors.iter().enumerate() {
                    tracing::info!(
                        index = i, id = m.id.0,
                        x = m.x, y = m.y, w = m.width, h = m.height,
                        scale = m.scale,
                        "[boot]   monitor"
                    );
                }
                if let Some(primary) = monitors.first() {
                    tracing::info!(
                        primary_x = primary.x, primary_y = primary.y,
                        primary_w = primary.width, primary_h = primary.height,
                        primary_id = primary.id.0,
                        "[boot] PRIMARY monitor (index 0)"
                    );
                }

                // Log initial state before any modifications.
                if let Ok(pos) = window.outer_position() {
                    tracing::info!(x = pos.x, y = pos.y, "[boot] initial window.outer_position");
                } else {
                    tracing::warn!("[boot] initial window.outer_position FAILED");
                }
                if let Ok(size) = window.outer_size() {
                    tracing::info!(
                        width = size.width,
                        height = size.height,
                        "[boot] initial window.outer_size"
                    );
                } else {
                    tracing::warn!("[boot] initial window.outer_size FAILED");
                }
                let visible = window.is_visible().unwrap_or(false);
                let focused = window.is_focused().unwrap_or(false);
                let minimised = window.is_minimized().unwrap_or(false);
                tracing::info!(
                    visible, focused, minimised,
                    "[boot] initial visible/focused/minimised"
                );

                tracing::info!("[boot] calling panel::configure_as_panel …");
                panel::configure_as_panel(&window);
                tracing::info!("[boot] panel::configure_as_panel done");

                tracing::info!("[boot] calling click_through::install …");
                click_through::install(&window);
                tracing::info!("[boot] click_through::install done");

                // Resolve the initial position. We always place the
                // panel on the PRIMARY monitor so the user can
                // see it on first launch regardless of the saved
                // position. The saved position is recorded when
                // the user explicitly drags the panel; on the
                // next launch we still prefer the primary monitor
                // for the initial placement because the previous
                // session's monitor configuration may have
                // changed (external display unplugged, etc.) and
                // a stale saved position can land the window
                // off-screen.
                let (x, y) = default_bottom_right(&window);
                tracing::info!(
                    x, y,
                    "[boot] using primary-monitor bottom-right (saved position ignored for safety)"
                );

                tracing::info!("[boot] calling set_size …");
                match window.set_size(PhysicalSize::new(320, 460)) {
                    Ok(_) => tracing::info!(width = 320, height = 460, "[boot] set_size OK"),
                    Err(e) => tracing::error!(error = %e, "[boot] set_size FAILED"),
                }

                tracing::info!("[boot] calling window.show() …");
                match window.show() {
                    Ok(_) => tracing::info!("[boot] window.show() returned Ok"),
                    Err(e) => tracing::error!(error = %e, "[boot] window.show() FAILED"),
                }

                // CRITICAL: set_position() must be called AFTER show() on macOS.
                // When the window is hidden, macOS may ignore position changes
                // or place the window at a default location.
                // Use LogicalPosition because monitor coordinates are in logical points.
                tracing::info!("[boot] calling set_position (after show) …");
                match window.set_position(LogicalPosition::new(x as f64, y as f64)) {
                    Ok(_) => tracing::info!(x, y, "[boot] set_position OK"),
                    Err(e) => tracing::error!(error = %e, "[boot] set_position FAILED"),
                }

                // Re-read state after positioning.
                if let (Ok(pos), Ok(size)) = (window.outer_position(), window.outer_size()) {
                    tracing::info!(
                        x = pos.x, y = pos.y,
                        width = size.width, height = size.height,
                        "[boot] post-position outer_position/outer_size"
                    );
                }

                // Some macOS AppKit versions also need an explicit
                // set_focus(true) after show() to bring a
                // borderless floating panel to the front.
                tracing::info!("[boot] calling window.set_focus(true) …");
                match window.set_focus() {
                    Ok(_) => tracing::info!("[boot] window.set_focus() OK"),
                    Err(e) => tracing::warn!(error = %e, "[boot] window.set_focus() FAILED"),
                }

                // Final state report.
                let visible = window.is_visible().unwrap_or(false);
                let focused = window.is_focused().unwrap_or(false);
                let minimised = window.is_minimized().unwrap_or(false);
                if let (Ok(pos), Ok(size)) = (window.outer_position(), window.outer_size()) {
                    tracing::info!(
                        x = pos.x, y = pos.y,
                        width = size.width, height = size.height,
                        visible, focused, minimised,
                        "[boot] FINAL window state"
                    );
                }

                // Verify the NSWindow is non-nil and the WebView
                // is attached.
                match window.ns_window() {
                    Ok(ns_win) => {
                        tracing::info!(ns_window_ptr = format!("{:p}", ns_win as *const _), "[boot] window.ns_window OK");
                    }
                    Err(e) => tracing::error!(error = %e, "[boot] window.ns_window FAILED"),
                }
            } else {
                tracing::error!("[boot] get_webview_window(\"main\") returned None — no window");
            }

            // 4. Build the macOS status-bar item.
            if let Err(e) = menu::install_tray(&handle) {
                tracing::warn!(error = %e, "tray-icon init failed");
            } else {
                tracing::info!("[boot] menu::install_tray OK");
            }

            // 5. Register a listener for the renderer's
            //    `assistant://diagnostics` event so React-side
            //    console.log / .warn / .error reach the Rust
            //    stderr stream. This is critical for debugging
            //    per-pixel transparent windows — if the WebView
            //    has no visible pixels we can't see React's
            //    output otherwise.
            let h2 = handle.clone();
            handle.listen("assistant://diagnostics", move |event| {
                if let Ok(payload) = serde_json::from_str::<serde_json::Value>(event.payload()) {
                    let level = payload.get("level").and_then(|v| v.as_str()).unwrap_or("log");
                    let source = payload.get("source").and_then(|v| v.as_str()).unwrap_or("?");
                    let message = payload.get("message").and_then(|v| v.as_str()).unwrap_or("");
                    tracing::info!(
                        level = level,
                        source = source,
                        message = message,
                        "[diag] react console"
                    );
                }
            });
            tracing::info!("[boot] diagnostics listener registered");

            // 6. Register a Tauri command the renderer can call
            //    to confirm it booted. This is the safety net
            //    for the `assistant://diagnostics` event path
            //    in case events aren't being delivered to the
            //    Rust side.
            tracing::info!("[boot] renderer_alive command registered (id=commands::renderer_alive)");

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::brain_hello,
            commands::brain_status,
            commands::brain_send_turn,
            commands::brain_cancel_turn,
            commands::current_position,
            commands::save_current_position,
            commands::enumerate_monitors,
            commands::renderer_alive,
        ])
        .build(tauri::generate_context!())
        .expect("failed to build tauri app")
        .run(|app_handle, event| {
            match event {
                RunEvent::Exit => {
                    tracing::info!("[run] RunEvent::Exit");
                    supervisor::stop_brain();
                }
                RunEvent::Reopen { .. } => {
                    tracing::info!("[run] RunEvent::Reopen");
                    supervisor::reannounce_ready(app_handle);
                }
                RunEvent::WindowEvent { label, event, .. } => {
                    if label == "main" {
                        match &event {
                            WindowEvent::Focused(f) => {
                                tracing::info!(focused = f, "[run] WindowEvent::Focused");
                            }
                            WindowEvent::Resized(s) => {
                                tracing::info!(
                                    width = s.width, height = s.height,
                                    "[run] WindowEvent::Resized"
                                );
                            }
                            WindowEvent::Moved(p) => {
                                tracing::info!(x = p.x, y = p.y, "[run] WindowEvent::Moved");
                            }
                            WindowEvent::CloseRequested { .. } => {
                                tracing::warn!("[run] WindowEvent::CloseRequested");
                            }
                            _ => {}
                        }
                        if let WindowEvent::Focused(_focused) = event {
                            // No-op in the redesign; the panel has
                            // no chrome to re-apply on focus.
                        }
                        if let WindowEvent::Moved(_) = event {
                            if let Some(window) = app_handle.get_webview_window("main") {
                                persist_position(app_handle, &window);
                            }
                        }
                    }
                }
                _ => {}
            }
        });
}

fn persist_position(app_handle: &tauri::AppHandle, window: &tauri::WebviewWindow) {
    if let (Ok(pos), Ok(size)) = (window.outer_position(), window.outer_size()) {
        if let Err(e) = store::capture(
            app_handle,
            pos.x,
            pos.y,
            size.width,
            size.height,
        ) {
            tracing::warn!(error = %e, "failed to persist window position");
        }
    }
}

/// Default placement: bottom-right of the primary monitor with
/// a 24-px margin. Returns the top-left `(x, y)` of the panel
/// in screen coordinates.
fn default_bottom_right(window: &tauri::WebviewWindow) -> (i32, i32) {
    let monitors = crate::monitor::enumerate();
    let primary: MonitorInfo = monitors
        .first()
        .cloned()
        .unwrap_or(MonitorInfo {
            id: crate::monitor::ScreenId::primary(),
            index: 0,
            x: 0,
            y: 0,
            width: 1440,
            height: 900,
            scale: 2.0,
        });
    let size = window
        .outer_size()
        .unwrap_or(PhysicalSize::new(320, 460));
    let margin = 24;
    let right = primary.x + primary.width as i32 - size.width as i32 - margin;
    let top = primary.y + primary.height as i32 - size.height as i32 - margin;
    // `top` from AppKit's `visibleFrame` is the upper bound of
    // the usable area; we want the panel to sit *above* the
    // Dock, so y decreases from the top of the visible frame.
    (right.max(primary.x), top.max(primary.y))
}

fn init_tracing() {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    let _ = fmt().with_env_filter(filter).with_target(false).try_init();
}
