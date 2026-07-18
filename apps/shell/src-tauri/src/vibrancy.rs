//! Vibrancy (NSVisualEffectView) applied to the floating panel.
//!
//! **Phase 4.4 fix:** the previous implementation called
//! `setContentView(effect_view)`, which *replaced* the Tauri
//! WKWebView with the NSVisualEffectView. The WKWebView was
//! orphaned — the user saw a blank vibrancy panel with no avatar,
//! no UI, and no clickable content. This rewrite mounts the
//! NSVisualEffectView as the new content view and re-parents the
//! WKWebView as a subview of it, so the webview sits on top of
//! the vibrancy and the vibrancy shows through the webview's
//! transparent regions.

use cocoa::base::{id, BOOL, NO, YES};
use cocoa::foundation::NSRect;
use objc::runtime::Class;
use objc::{class, msg_send, sel, sel_impl};

use tauri::WebviewWindow;

/// Material selectors; mirror AppKit's `NSVisualEffectMaterial`.
#[repr(u64)]
#[derive(Clone, Copy, Debug)]
pub enum Material {
    AppearanceBased = 0,
    Light = 1,
    Dark = 2,
    MediumLight = 3,
    UltraDark = 4,
    Titlebar = 5,
    Selection = 6,
    Menu = 7,
    Popover = 8,
    Sidebar = 9,
    HeaderView = 10,
    Sheet = 11,
    WindowBackground = 12,
    HudWindow = 13,
    FullScreenUI = 14,
    Tooltip = 15,
    ContentBackground = 16,
    UnderWindowBackground = 17,
    UnderPageBackground = 18,
}

const NS_VISUAL_EFFECT_STATE_FOLLOWS_WINDOW_ACTIVE: u64 = 1;
const NS_VISUAL_EFFECT_STATE_ACTIVE: u64 = 2;
const NS_VISUAL_EFFECT_STATE_INACTIVE: u64 = 3;

const NS_VISUAL_EFFECT_BLENDING_BEHIND_WINDOW: u64 = 0;

const NS_AUTORESIZING_MASK_WIDTH_SIZABLE: u64 = 2;
const NS_AUTORESIZING_MASK_HEIGHT_SIZABLE: u64 = 16;

/// Apply vibrancy with the supplied material + corner radius.
///
/// Steps:
///   1. Save the existing content view (the Tauri WKWebView).
///   2. Create a new NSVisualEffectView with the same frame.
///   3. Set the NSVisualEffectView as the new content view.
///   4. Add the old content view (WKWebView) as a subview of the
///      NSVisualEffectView so it fills the vibrancy area and the
///      vibrancy shows through its transparent regions.
pub fn apply(window: &WebviewWindow, material: Material, corner: f64, _blur: f64) {
    let ns_window = match window.ns_window() {
        Ok(p) => p as id,
        Err(_) => return,
    };

    unsafe {
        // 1. Save the existing content view (Tauri's WKWebView).
        let webview: id = msg_send![ns_window, contentView];
        if webview == std::ptr::null_mut() {
            tracing::warn!("vibrancy: contentView is null, nothing to reparent");
            return;
        }
        let frame: NSRect = msg_send![webview, frame];
        let autoresize_mask = NS_AUTORESIZING_MASK_WIDTH_SIZABLE | NS_AUTORESIZING_MASK_HEIGHT_SIZABLE;

        // 2. Create the NSVisualEffectView.
        let effect_view: id = msg_send![class!(NSVisualEffectView), alloc];
        let effect_view: id = msg_send![effect_view, initWithFrame: frame];
        if effect_view == std::ptr::null_mut() {
            tracing::warn!("vibrancy: NSVisualEffectView alloc/init returned null");
            return;
        }

        // 3. Configure vibrancy.
        let _: () = msg_send![effect_view, setAutoresizingMask: autoresize_mask];
        let _: () = msg_send![effect_view, setMaterial: material as u64];
        let _: () = msg_send![
            effect_view,
            setState: NS_VISUAL_EFFECT_STATE_FOLLOWS_WINDOW_ACTIVE
        ];
        let _: () = msg_send![
            effect_view,
            setBlendingMode: NS_VISUAL_EFFECT_BLENDING_BEHIND_WINDOW
        ];

        // 4. Round the corners on the vibrancy view so the blur
        //    doesn't bleed past the panel's rounded shape.
        let _: () = msg_send![effect_view, setWantsLayer: YES];
        let layer: id = msg_send![effect_view, layer];
        if layer != std::ptr::null_mut() {
            let _: () = msg_send![layer, setCornerRadius: corner];
            let _: () = msg_send![layer, setMasksToBounds: YES];
        }
        // Vibrancy views must have a transparent background.
        let _: () = msg_send![effect_view, setBackgroundColor: std::ptr::null::<u8>() as id];

        // 5. Reparent: the vibrancy view becomes the new content
        //    view; the old WKWebView becomes a subview of the
        //    vibrancy view, filling it.
        let _: () = msg_send![ns_window, setContentView: effect_view];
        let _: () = msg_send![webview, removeFromSuperview];
        let _: () = msg_send![effect_view, addSubview: webview];
        let _: () = msg_send![webview, setFrame: frame];
        let _: () = msg_send![webview, setAutoresizingMask: autoresize_mask];

        // 6. The window itself must be non-opaque so the vibrancy
        //    and the webview's transparent areas reveal the
        //    desktop behind.
        let _: () = msg_send![ns_window, setOpaque: NO];
        let _: () = msg_send![ns_window, setHasShadow: NO];
        let _: BOOL = msg_send![ns_window, setMovableByWindowBackground: YES];

        let _ = Class::get("NSVisualEffectView");
        let _ = YES; // keep import warning silenced
        let _ = NO;
        let _: () = (); // satisfy no-op
    }
}

/// Switch the vibrancy view to `.Active` (full vibrancy) or
/// `.Inactive` (dimmed). Called by the panel on app focus events.
pub fn set_active(window: &WebviewWindow, active: bool) {
    let ns_window = match window.ns_window() {
        Ok(p) => p as id,
        Err(_) => return,
    };
    unsafe {
        let content: id = msg_send![ns_window, contentView];
        if content == std::ptr::null_mut() {
            return;
        }
        if let Some(view) = find_visual_effect_view(content) {
            let state = if active {
                NS_VISUAL_EFFECT_STATE_ACTIVE
            } else {
                NS_VISUAL_EFFECT_STATE_INACTIVE
            };
            let _: () = msg_send![view, setState: state];
        }
    }
}

unsafe fn find_visual_effect_view(view: id) -> Option<id> {
    let cls = Class::get("NSVisualEffectView")?;
    let is_visual: BOOL = msg_send![view, isKindOfClass: cls];
    if is_visual == YES {
        return Some(view);
    }
    let subviews: id = msg_send![view, subviews];
    if subviews == std::ptr::null_mut() {
        return None;
    }
    let count: usize = msg_send![subviews, count];
    for i in 0..count {
        let sub: id = msg_send![subviews, objectAtIndex: i];
        if let Some(found) = find_visual_effect_view(sub) {
            return Some(found);
        }
    }
    None
}
