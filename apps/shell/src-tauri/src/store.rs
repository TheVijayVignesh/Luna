//! Persisted window position via `tauri-plugin-store`.
//!
//! Phase 4.4 stores the position *with* the monitor it was last
//! shown on. On restore we look up that monitor; if it's gone (e.g.
//! the user undocked an external display) we fall back to the
//! primary monitor and clamp the position to its visible frame so
//! the panel never restores off-screen.
//!
//! The serialized shape is intentionally versioned (`schema: 1`) so
//! we can migrate without breaking older installs.

use serde::{Deserialize, Serialize};
use tauri::AppHandle;
use tauri_plugin_store::StoreExt;

use crate::monitor::{self, MonitorInfo, ScreenId};

const STORE_FILE: &str = "window-position.json";
const POSITION_KEY: &str = "last_position";
const SCHEMA: u32 = 1;

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Position {
    pub schema: u32,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub monitor_id: u32,
    pub monitor_index: usize,
    pub scale: f64,
}

impl Position {
    pub fn from_monitor(monitor: &MonitorInfo, x: i32, y: i32, w: u32, h: u32) -> Self {
        Self {
            schema: SCHEMA,
            x,
            y,
            width: w,
            height: h,
            monitor_id: monitor.id.0,
            monitor_index: monitor.index,
            scale: monitor.scale,
        }
    }
}

pub fn load_position(app: &AppHandle) -> Option<Position> {
    let store = app.store(STORE_FILE).ok()?;
    let value = store.get(POSITION_KEY)?;
    serde_json::from_value::<Position>(value).ok()
}

pub fn save_position(app: &AppHandle, position: &Position) -> tauri::Result<()> {
    let store = app
        .store(STORE_FILE)
        .map_err(|e| tauri::Error::Anyhow(anyhow::anyhow!("store open failed: {e}")))?;
    store.set(
        POSITION_KEY,
        serde_json::to_value(position).expect("position serialises"),
    );
    store.save().ok();
    Ok(())
}

/// Resolve a saved position against the current monitor layout.
/// Returns the clamped `(x, y)` and the chosen monitor.
pub fn resolve(saved: &Position) -> (MonitorInfo, i32, i32) {
    monitor::resolve_saved(
        ScreenId(saved.monitor_id),
        saved.monitor_index,
        saved.x,
        saved.y,
        saved.width,
        saved.height,
    )
}

/// Capture the current window position + monitor so the next launch
/// can restore the same place.
pub fn capture(app: &AppHandle, x: i32, y: i32, width: u32, height: u32) -> tauri::Result<()> {
    let monitors = monitor::enumerate();
    // Prefer the monitor containing the (x, y) origin; fall back to primary.
    let chosen = monitor::monitor_at(x, y)
        .or_else(|| monitors.first().cloned())
        .unwrap_or(MonitorInfo {
            id: ScreenId::primary(),
            index: 0,
            x: 0,
            y: 0,
            width: 1440,
            height: 900,
            scale: 2.0,
        });
    let position = Position::from_monitor(&chosen, x, y, width, height);
    save_position(app, &position)
}
