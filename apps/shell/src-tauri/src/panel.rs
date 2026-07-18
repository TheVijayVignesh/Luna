//! NSPanel subclass + collection behaviour + floating level.
//!
//! Pure macOS AppKit calls wrapped through `cocoa` + `objc`. The
//! panel is borderless, vibrancy-free, and floats above all
//! Spaces at level 25.
//!
//! The redesign: there is no rounded shape, no vibrancy, no
//! panel chrome. The window is per-pixel transparent so the
//! avatar and stand are the only visible pixels. The panel
//! owns its own collection behaviour and a default position
//! (bottom-right of the primary monitor) used when no saved
//! position is available.
//!
//! Click-through: the click-through mask is installed by
//! [`crate::click_through::install`]. Drag is owned by
//! AppKit (`setMovableByWindowBackground:YES`) so the user can
//! drag the panel from any opaque pixel.

use cocoa::appkit::{NSWindow, NSWindowCollectionBehavior};
use cocoa::base::{id, BOOL, NO, YES};
use objc::{msg_send, sel, sel_impl};

use tauri::WebviewWindow;

/// Configure the given `WebviewWindow` as a transparent floating
/// panel. No rounded corners, no vibrancy — just a per-pixel
/// transparent window that floats above the desktop.
pub fn configure_as_panel(window: &WebviewWindow) {
    if let Ok(ns_win) = window.ns_window() {
        let ns_win = ns_win as id;
        unsafe {
            // Snapshot the panel state BEFORE any modification.
            let frame: cocoa::foundation::NSRect = msg_send![ns_win, frame];
            let backing_scale: f64 = msg_send![ns_win, backingScaleFactor];
            let alpha: f64 = msg_send![ns_win, alphaValue];
            let opaque: BOOL = msg_send![ns_win, isOpaque];
            let level: i64 = msg_send![ns_win, level];
            let style: u64 = msg_send![ns_win, styleMask];
            let has_shadow: BOOL = msg_send![ns_win, hasShadow];
            let ignores_mouse: BOOL = msg_send![ns_win, ignoresMouseEvents];
            let collection_behavior: u64 = msg_send![ns_win, collectionBehavior];
            tracing::info!(
                frame_x = frame.origin.x, frame_y = frame.origin.y,
                frame_w = frame.size.width, frame_h = frame.size.height,
                backing_scale, alpha,
                opaque = opaque == YES, level, style,
                has_shadow = has_shadow == YES,
                ignores_mouse = ignores_mouse == YES,
                collection_behavior,
                "[panel] NSWindow pre-configure state"
            );

            set_panel_attributes(ns_win);

            // Snapshot again AFTER to verify the attributes stuck.
            let frame: cocoa::foundation::NSRect = msg_send![ns_win, frame];
            let alpha: f64 = msg_send![ns_win, alphaValue];
            let opaque: BOOL = msg_send![ns_win, isOpaque];
            let level: i64 = msg_send![ns_win, level];
            let style: u64 = msg_send![ns_win, styleMask];
            let has_shadow: BOOL = msg_send![ns_win, hasShadow];
            let collection_behavior: u64 = msg_send![ns_win, collectionBehavior];
            tracing::info!(
                frame_x = frame.origin.x, frame_y = frame.origin.y,
                frame_w = frame.size.width, frame_h = frame.size.height,
                alpha,
                opaque = opaque == YES, level, style,
                has_shadow = has_shadow == YES,
                collection_behavior,
                "[panel] NSWindow post-configure state"
            );
        };
    } else {
        tracing::error!("[panel] window.ns_window() returned Err");
    }
}

/// Set the panel attributes that we don't expose at runtime.
unsafe fn set_panel_attributes(panel: id) {
    // borderless
    let _: () = msg_send![panel, setStyleMask: 0];
    // no shadow (vibrancy owns the look; the redesign drops
    // vibrancy, but a shadow on a transparent window is just
    // a blurry dark rectangle, which is never wanted)
    let _: () = msg_send![panel, setHasShadow: NO];
    // floating — above all Spaces, menu bar, full-screen apps
    let _: () = msg_send![panel, setLevel: 25_i64];
    // collection behaviour: every Space, transient, ignores Cycle
    let behaviour = NSWindowCollectionBehavior::NSWindowCollectionBehaviorCanJoinAllSpaces
        | NSWindowCollectionBehavior::NSWindowCollectionBehaviorTransient
        | NSWindowCollectionBehavior::NSWindowCollectionBehaviorIgnoresCycle;
    let _: () = msg_send![panel, setCollectionBehavior: behaviour];
    // don't hide when app deactivates
    let _: () = msg_send![panel, setHidesOnDeactivate: NO];
    // movable by background — AppKit starts a drag when the
    // click hits an opaque pixel of the avatar silhouette
    // (see click_through.rs).
    let _: BOOL = msg_send![panel, setMovableByWindowBackground: YES];
    // Allow the panel to participate in the App Switcher escape hatch.
    let _: () = msg_send![panel, setRestorable: NO];
    // Make the panel the proper alpha-blended kind.
    let _: () = msg_send![panel, setAlphaValue: 1.0];
    // Backing scale policy: `ScaleToFit` so the content scales
    // with backing-scale changes (Retina ↔ non-Retina).
    let _: () = msg_send![panel, setBackingType: 1_i64];
    // Per-pixel transparency is driven by the Tauri's
    // `transparent: true` config + the WKWebView's transparent
    // background. Calling setOpaque(NO) explicitly here caused
    // the window to render as zero-alpha pixels when the
    // WebView content was still loading — the user saw
    // "no window visible" even though the NSWindow was on
    // screen. Leave the opaque flag at its Tauri's default.
}

/// Re-apply the panel attributes on resize. Currently a no-op
/// (no rounded corners to re-apply); kept for symmetry with the
/// Phase 4.4 hook.
pub fn reapply_on_resize(_window: &WebviewWindow) {
    // No-op: there are no shape attributes to re-apply on resize.
}
