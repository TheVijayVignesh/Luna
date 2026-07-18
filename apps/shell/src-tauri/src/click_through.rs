//! Click-through wiring for the floating panel.
//!
//! Phase 4.4 installs a runtime NSWindow subclass (`AssistantPanel`)
//! whose `hitTest:` override consults the silhouette mask published
//! by the renderer. If the point under the cursor maps to a
//! transparent pixel, `hitTest:` returns `nil` so the click falls
//! through to whatever is behind the panel.
//!
//! The subclass is created once at startup via `objc::declare::ClassDecl`
//! and registered globally; afterwards `install` calls
//! `object_setClass` on the existing NSWindow so we don't have to
//! recreate the WKWebView or any AppKit-managed state.
//!
//! Drag handling: when the click falls on the silhouette we want it
//! to act as a drag handle for the panel, *not* forward the click
//! to the WebView. We achieve that by returning the window itself
//! from `hitTest:` for opaque pixels — AppKit then routes the click
//! to `mouseDown:` / `mouseDragged:` on the window, which Cocoa
//! natively interprets as a drag (since the panel is
//! `setMovableByWindowBackground:YES`).
//!
//! The renderer publishes the silhouette via the
//! `assistant://silhouette_update` Tauri event; the IPC consumer in
//! `ipc.rs` decodes it and forwards it to [`crate::silhouette::update`].

use cocoa::base::{id, BOOL, NO, YES};
use objc::declare::ClassDecl;
use objc::runtime::{Class, Object, Sel};
use objc::{class, msg_send, sel, sel_impl};
use tauri::WebviewWindow;

use crate::silhouette;

/// Install the click-through override on the given window. Safe to
/// call once per process; calling it again on a different window
/// re-points the override at the new window.
pub fn install(window: &WebviewWindow) {
    match window.ns_window() {
        Ok(ns_win_raw) => {
            let ns_win = ns_win_raw as id;
            unsafe {
                let alpha: f64 = msg_send![ns_win, alphaValue];
                let opaque: BOOL = msg_send![ns_win, isOpaque];
                let ignores_mouse: BOOL = msg_send![ns_win, ignoresMouseEvents];
                tracing::info!(
                    alpha,
                    opaque = opaque == YES,
                    ignores_mouse = ignores_mouse == YES,
                    "[click_through] NSWindow pre-install state"
                );

                ensure_subclass();
                let _: () = msg_send![ns_win, setAcceptsMouseMovedEvents: YES];
                swap_class(ns_win);

                // Verify the class swap actually happened.
                extern "C" {
                    fn object_getClass(obj: *mut Object) -> *const Class;
                }
                let actual_cls = object_getClass(ns_win as *mut Object);
                let new_cls: *const Class = Class::get("AssistantPanel").unwrap() as *const Class;
                tracing::info!(
                    new_class = "AssistantPanel",
                    classes_match = actual_cls == new_cls,
                    "[click_through] NSWindow post-install class"
                );
            }
        }
        Err(e) => tracing::error!(error = %e, "[click_through] window.ns_window() FAILED"),
    }
}

unsafe fn swap_class(obj: id) {
    // We can't call object_setClass through objc's msg_send! because
    // it's a C function. Declare it locally and link via libobjc's
    // weak symbol at runtime; this avoids a hard dependency on a
    // newer objc crate version.
    extern "C" {
        fn object_setClass(obj: *mut Object, new_class: *const Class) -> *const Class;
    }
    let new_class: *const Class = Class::get("AssistantPanel").unwrap() as *const Class;
    object_setClass(obj as *mut Object, new_class);
}

pub fn install_hit_test_subclass(window: &WebviewWindow) {
    install(window);
}

unsafe fn ensure_subclass() {
    if let Some(_) = Class::get("AssistantPanel") {
        return;
    }
    let mut decl = ClassDecl::new("AssistantPanel", class!(NSWindow))
        .expect("declare AssistantPanel subclass");
    decl.add_method(
        sel!(hitTest:),
        hit_test_override as extern "C" fn(&Object, Sel, id) -> id,
    );
    decl.register();
}

extern "C" fn hit_test_override(_self: &Object, _cmd: Sel, point: id) -> id {
    // `point` is an NSValue wrapping an NSPoint.
    unsafe {
        let p: cocoa::foundation::NSPoint = msg_send![point, pointValue];
        let sil = silhouette::current();

        if sil.is_empty() {
            // No silhouette published yet → treat the whole panel as
            // opaque so the user can drag it. This matches the
            // pre-Phase-4.4 behaviour.
            return point;
        }

        // Pull the panel's content frame in window-space points.
        let self_id = _self as *const Object as id;
        let content_rect: cocoa::foundation::NSRect =
            msg_send![self_id, contentLayoutRect];
        let window_rect = (
            content_rect.origin.x as f64,
            content_rect.origin.y as f64,
            content_rect.size.width as f64,
            content_rect.size.height as f64,
        );
        if sil.hit(window_rect, p.x, p.y) {
            // Opaque pixel — return the window so AppKit can start
            // a drag or send a mouseDown: to the WebView.
            point
        } else {
            // Transparent pixel — return nil so the click falls
            // through to the window behind us.
            std::ptr::null_mut()
        }
    }
}

pub fn configure_initial(window: &WebviewWindow) {
    install(window);
    if let Ok(ns_win) = window.ns_window() {
        let ns_win = ns_win as id;
        let _: BOOL = unsafe { msg_send![ns_win, setIgnoresMouseEvents: NO] };
    }
}
