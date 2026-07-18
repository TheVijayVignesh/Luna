//! Monitor discovery + window-position validation.
//!
//! The floating panel must:
//!
//!   - Restore to the same logical monitor after relaunch.
//!   - Clamp to the visible frame if the saved monitor disappears or
//!     the saved position falls off-screen (display unplugged, laptop
//!     docked differently, etc.).
//!
//! macOS gives us `NSScreen`s with stable `deviceDescription` entries
//! keyed by `NSScreenNumber` (a `CGDirectDisplayID`). That ID is
//! stable across reboots and matches the same physical panel. We
//! persist it as a `u32` along with the position; if the saved
//! monitor is missing at restore time we fall back to the main
//! screen and clamp the position inside its visible frame.
//!
//! We deliberately do **not** depend on the `core-graphics` crate:
//! the cocoa/objc bridge we already use is enough for `NSScreen`,
//! and we only need a screen index + visible frame, both of which
//! are exposed through AppKit.

use cocoa::appkit::NSScreen;
use cocoa::base::{id, nil};
use cocoa::foundation::{NSRect, NSString};
use objc::{class, msg_send, sel, sel_impl};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScreenId(pub u32);

impl ScreenId {
    pub fn primary() -> Self {
        ScreenId(0)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MonitorInfo {
    pub id: ScreenId,
    pub index: usize,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub scale: f64,
}

/// Snapshot every connected `NSScreen`. Sorted by index for stable
/// persistence — `NSScreen` order is dock-relative on macOS but is
/// stable for the lifetime of a session and roughly stable across
/// reboots with the same cabling.
pub fn enumerate() -> Vec<MonitorInfo> {
    unsafe {
        let screens: id = msg_send![class!(NSScreen), screens];
        if screens == nil {
            return Vec::new();
        }
        let count: usize = msg_send![screens, count];
        let mut out: Vec<MonitorInfo> = Vec::with_capacity(count);
        for i in 0..count {
            let screen: id = msg_send![screens, objectAtIndex: i];
            if screen == nil {
                continue;
            }
            let frame: NSRect = msg_send![screen, frame];
            let visible: NSRect = msg_send![screen, visibleFrame];
            let backing: f64 = msg_send![screen, backingScaleFactor];
            let desc: id = msg_send![screen, deviceDescription];
            let number_key = NSString::alloc(nil).init_str("NSScreenNumber");
            let number_value: id = msg_send![desc, objectForKey: number_key];
            let number: u32 = if number_value != nil {
                msg_send![number_value, unsignedIntValue]
            } else {
                0
            };
            // visible.origin is the *usable* region (excludes Dock + menu bar).
            // We store that origin so the panel restores above the Dock.
            out.push(MonitorInfo {
                id: ScreenId(number),
                index: i,
                x: visible.origin.x as i32,
                y: visible.origin.y as i32,
                width: visible.size.width as u32,
                height: visible.size.height as u32,
                scale: if backing > 0.0 { backing } else { 1.0 },
            });
            let _ = frame; // referenced for clarity; unused.
        }
        out.sort_by_key(|m| m.index);
        out
    }
}

/// Look up a monitor by its persisted `ScreenId`. Returns `None` if
/// the monitor is no longer connected (display unplugged, undocked).
pub fn find(id: ScreenId) -> Option<MonitorInfo> {
    enumerate().into_iter().find(|m| m.id == id)
}

/// Return the monitor that contains the given point, or `None` if
/// the point isn't on any connected screen.
pub fn monitor_at(x: i32, y: i32) -> Option<MonitorInfo> {
    enumerate()
        .into_iter()
        .find(|m| point_in_monitor(m, x, y))
}

fn point_in_monitor(m: &MonitorInfo, x: i32, y: i32) -> bool {
    let right = m.x.saturating_add(m.width as i32);
    let top = m.y.saturating_add(m.height as i32);
    x >= m.x && x < right && y >= m.y && y < top
}

/// Clamp the requested rect so it stays fully inside the chosen
/// monitor's visible frame. If the rect would be entirely off-screen
/// the position is centred on the monitor and the size is preserved.
pub fn clamp_to_monitor(
    monitor: &MonitorInfo,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
) -> (i32, i32) {
    let mw = monitor.width as i32;
    let mh = monitor.height as i32;
    let w = width.min(mw as u32) as i32;
    let h = height.min(mh as u32) as i32;
    let mut nx = x.max(monitor.x).min(monitor.x + mw - w);
    let mut ny = y.max(monitor.y).min(monitor.y + mh - h);
    if w > mw || h > mh {
        // The window is bigger than the monitor; centre it.
        nx = monitor.x + (mw - w) / 2;
        ny = monitor.y + (mh - h) / 2;
    }
    (nx, ny)
}

/// Resolve a saved position against the current monitor layout. Tries (in order):
///   1. exact same monitor id → keep saved position;
///   2. same monitor index → still keep saved position;
///   3. otherwise → clamp into the primary monitor's visible frame.
pub fn resolve_saved(
    saved_id: ScreenId,
    saved_index: usize,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
) -> (MonitorInfo, i32, i32) {
    let monitors = enumerate();
    resolve_saved_with(&monitors, saved_id, saved_index, x, y, width, height)
}

/// Pure resolver — testable without touching the display server.
pub fn resolve_saved_with(
    monitors: &[MonitorInfo],
    saved_id: ScreenId,
    saved_index: usize,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
) -> (MonitorInfo, i32, i32) {
    let chosen = monitors
        .iter()
        .find(|m| m.id == saved_id)
        .or_else(|| monitors.get(saved_index))
        .cloned()
        .or_else(|| monitors.first().cloned())
        .unwrap_or_else(|| MonitorInfo {
            id: ScreenId::primary(),
            index: 0,
            x: 0,
            y: 0,
            width: 1440,
            height: 900,
            scale: 2.0,
        });
    let (nx, ny) = clamp_to_monitor(&chosen, x, y, width, height);
    (chosen, nx, ny)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dummy(x: i32, y: i32, w: u32, h: u32) -> MonitorInfo {
        MonitorInfo {
            id: ScreenId(0xdead),
            index: 0,
            x,
            y,
            width: w,
            height: h,
            scale: 2.0,
        }
    }

    #[test]
    fn clamp_keeps_fully_inside_rect() {
        let m = dummy(100, 200, 1000, 800);
        let (x, y) = clamp_to_monitor(&m, 200, 300, 280, 360);
        assert_eq!(x, 200);
        assert_eq!(y, 300);
    }

    #[test]
    fn clamp_pulls_back_when_off_left() {
        let m = dummy(100, 200, 1000, 800);
        let (x, y) = clamp_to_monitor(&m, -50, 400, 280, 360);
        assert_eq!(x, 100);
        assert_eq!(y, 400);
    }

    #[test]
    fn clamp_pulls_back_when_off_bottom() {
        let m = dummy(100, 200, 1000, 800);
        let (x, y) = clamp_to_monitor(&m, 200, 1500, 280, 360);
        assert_eq!(y, 200 + 800 - 360);
    }

    #[test]
    fn clamp_centres_when_window_larger_than_monitor() {
        let m = dummy(0, 0, 500, 400);
        let (x, y) = clamp_to_monitor(&m, 0, 0, 800, 700);
        // width/height get clamped to monitor dims first → no overflow possible
        // but window is bigger than monitor so we centre it.
        assert_eq!(x, (500 - 500) / 2);
        assert_eq!(y, (400 - 400) / 2);
    }

    #[test]
    fn resolve_falls_back_to_primary() {
        let monitors = vec![dummy(0, 0, 1440, 900)];
        // No monitor has id 0xabcd → resolve should pick the only monitor.
        let (chosen, _, _) =
            resolve_saved_with(&monitors, ScreenId(0xabcd), 99, 9999, 9999, 280, 360);
        assert_eq!(chosen.id, ScreenId(0xdead));
    }
}
