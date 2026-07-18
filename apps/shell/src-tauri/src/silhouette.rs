//! Silhouette reader + per-pixel click-through mask.
//!
//! Phase 4.4 wires up real click-through: the renderer publishes a
//! low-resolution binary mask (avatar alpha > threshold) over a
//! Tauri event; the Rust side stores the latest mask and the panel's
//! `hitTest:` override samples it to decide whether the click falls
//! on the avatar silhouette or on empty (transparent) pixels.
//!
//! Mask format:
//!   - Row-major, packed bits, 1 = opaque (avatar), 0 = transparent.
//!   - Fixed grid size (declared by the renderer; e.g. 56×72 for a
//!     224×288 canvas at 1/4 resolution). The shell can change the
//!     grid by sending a new `assistant://silhouette_update` frame;
//!     a re-grid invalidates any cached size on this side.
//!   - Coordinates inside `hitTest:` are in window-space, so we
//!     invert Y (macOS origin is bottom-left, mask origin is
//!     top-left) before sampling.

use std::sync::Mutex;

use once_cell::sync::Lazy;

use crate::monitor::MonitorInfo;

/// A silhouette mask as uploaded by the renderer. The renderer is
/// expected to publish this at most ~5 Hz (every 200 ms) — uploading
/// on every animation frame would be wasteful.
#[derive(Debug, Clone)]
pub struct Silhouette {
    pub width: u32,
    pub height: u32,
    pub bits: Vec<u8>,
}

impl Silhouette {
    /// Empty (fully transparent) mask — used as the initial state so
    /// `hitTest:` returns `nil` for every pixel until the renderer
    /// publishes a real silhouette.
    pub fn empty() -> Self {
        Self {
            width: 0,
            height: 0,
            bits: Vec::new(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.width == 0 || self.height == 0 || self.bits.is_empty()
    }

    /// Sample the mask at a window-space point. The window passed in
    /// is the panel's `NSWindow.contentLayoutRect` frame (in points).
    /// Returns `true` when the pixel at `(x, y)` is opaque.
    pub fn hit(&self, window: (f64, f64, f64, f64), x: f64, y: f64) -> bool {
        if self.is_empty() {
            return false;
        }
        let (wx, wy, ww, wh) = window;
        if x < wx || x >= wx + ww || y < wy || y >= wy + wh {
            return false;
        }
        let u = ((x - wx) / ww).clamp(0.0, 0.999_999);
        // macOS window coordinates: origin at the bottom-left.
        // Our mask origin: top-left (matches the canvas).
        let v = (1.0 - ((y - wy) / wh)).clamp(0.0, 0.999_999);
        let col = (u * self.width as f64) as u32;
        let row = (v * self.height as f64) as u32;
        let idx = (row * self.width + col) as usize;
        let byte = self.bits.get(idx / 8).copied().unwrap_or(0);
        ((byte >> (7 - (idx % 8))) & 1) == 1
    }
}

static SILHOUETTE: Lazy<Mutex<Silhouette>> = Lazy::new(|| Mutex::new(Silhouette::empty()));

/// Replace the cached silhouette. Called from the IPC consumer when
/// the renderer emits `assistant://silhouette_update`.
pub fn update(silhouette: Silhouette) {
    let mut guard = match SILHOUETTE.lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    *guard = silhouette;
}

/// Read a snapshot of the current silhouette (used by the hit-test
/// override; takes the lock briefly).
pub fn current() -> Silhouette {
    let guard = match SILHOUETTE.lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    guard.clone()
}

/// Reasonable defaults so the panel is click-through-only while the
/// renderer is still warming up. Once the first silhouette arrives
/// it takes over.
pub fn reset() {
    update(Silhouette::empty());
}

/// Apply the current panel size into the supplied `window` tuple so
/// callers don't need to recompute. The 4-tuple is `(x, y, w, h)` in
/// window-space points.
pub fn current_window_rect(monitor: &MonitorInfo, panel_x: i32, panel_y: i32, panel_w: u32, panel_h: u32) -> (f64, f64, f64, f64) {
    let _ = monitor;
    (panel_x as f64, panel_y as f64, panel_w as f64, panel_h as f64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_mask_never_hits() {
        let s = Silhouette::empty();
        assert!(!s.hit((0.0, 0.0, 100.0, 100.0), 10.0, 10.0));
        assert!(!s.hit((0.0, 0.0, 100.0, 100.0), 50.0, 50.0));
    }

    #[test]
    fn opaque_quadrant_hits_inside() {
        // 4x4 mask; top-left quadrant (rows 0..2, cols 0..2) is opaque.
        let mut bits = vec![0u8; 2]; // 16 bits = 2 bytes
        for r in 0..2 {
            for c in 0..2 {
                let idx = r * 4 + c;
                bits[idx / 8] |= 1 << (7 - (idx % 8));
            }
        }
        let s = Silhouette { width: 4, height: 4, bits };
        // (x, y) = (10, 10) in a 100x100 window → u=0.1, v=0.9 → row=3, col=0 → transparent
        assert!(!s.hit((0.0, 0.0, 100.0, 100.0), 10.0, 10.0));
        // (x, y) = (10, 90) → u=0.1, v=0.1 → row=0, col=0 → opaque
        assert!(s.hit((0.0, 0.0, 100.0, 100.0), 10.0, 90.0));
    }

    #[test]
    fn outside_window_returns_false() {
        let mut bits = vec![0xffu8; 2]; // all opaque
        let s = Silhouette { width: 4, height: 4, bits };
        assert!(!s.hit((0.0, 0.0, 100.0, 100.0), 200.0, 200.0));
        assert!(!s.hit((0.0, 0.0, 100.0, 100.0), -10.0, 50.0));
    }
}
