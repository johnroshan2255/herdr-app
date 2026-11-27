//! Stealth mode (`"stealth": true` in settings.json, or Settings > Privacy):
//! keeps Herdr's windows out of screen sharing, recordings and screenshots
//! (Zoom, Teams, Meet, OBS, Snipping Tool, PrintScreen...). The window still
//! shows normally on this screen; only captures leave it out.
//!
//! Windows: `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)` (Windows 10
//! 2004+; older versions fall back to `WDA_MONITOR`, which captures black),
//! plus an iconic taskbar preview and no Aero Peek.
//! macOS: `NSWindowSharingNone` on every window of the app. Honored by every
//! capture path on macOS 14 and macOS 26+ (measured: ScreenCaptureKit, the
//! `screencapture` tool, CGWindowList). macOS 15 (Sequoia) broke it for
//! ScreenCaptureKit (Zoom, Teams, OBS, the system recorder); legacy capture
//! still honors it there.
//! Everywhere: the accessibility tree (UI Automation, macOS Accessibility,
//! AT-SPI) is published empty, so programs can't read names and labels off
//! the window without a screenshot either (vendor/gpui-pre, HERDR:). Screen
//! readers see an empty window while stealth is on.
//!
//! The Dock icon is a setting of its own (`"hide_dock_icon": true`, macOS):
//! the app runs as an accessory app, with no Dock icon, no entry in the
//! Cmd+Tab switcher and no menu bar. Its windows and menu shortcuts work as
//! before. gpui makes every windowed app a regular one when it finishes
//! launching, which also overrides `LSUIElement` in a bundle's Info.plist, so
//! the policy is chosen here: before the app starts (`dock_at_start`) and
//! when the setting changes (`apply_dock`).

use gpui::{ActivationPolicy, App, Window};
use std::sync::atomic::{AtomicU8, Ordering};

/// The setting as last applied: 0 before the first apply, 1 off, 2 on.
static LAST: AtomicU8 = AtomicU8::new(0);

/// Applies the setting to `window` (and, on macOS, every window of the app).
/// Cheap and idempotent: it runs whenever the look is applied.
///
/// Returns true when the app must relaunch for the setting to take effect:
/// on macOS, a window that was shareable keeps showing up in captures after
/// it is marked `NSWindowSharingNone` (CGWindowList reports the new state,
/// but screenshots still include the window; re-ordering the window or
/// resizing its drawables does not help, measured on macOS 26.3). Marking
/// windows at startup, before they are shown, works. So switching stealth on
/// in a running app relaunches it; the core keeps every terminal running.
/// Switching it off takes effect at once.
pub fn apply(window: &mut Window, on: bool) -> bool {
    window.set_a11y_suppressed(on);
    platform::apply(window, on);
    let now = if on { 2 } else { 1 };
    let before = LAST.swap(now, Ordering::SeqCst);
    cfg!(target_os = "macos") && on && before == 1
}

/// The Dock setting as last applied: 0 before the first apply, 1 shown, 2 hidden.
static DOCK: AtomicU8 = AtomicU8::new(0);

fn dock_policy(hide: bool) -> ActivationPolicy {
    if hide { ActivationPolicy::Accessory } else { ActivationPolicy::Regular }
}

/// The activation policy to start the app with, from settings.json as read
/// before the window opens: an app that starts as an accessory never shows a
/// Dock icon (with `LSUIElement` in the bundle, not even while launching).
pub fn dock_at_start(hide: bool) -> ActivationPolicy {
    DOCK.store(if hide { 2 } else { 1 }, Ordering::SeqCst);
    dock_policy(hide)
}

/// Applies a changed `hide_dock_icon` to the running app. Only macOS has an
/// activation policy; elsewhere this does nothing.
pub fn apply_dock(cx: &mut App, hide: bool) {
    let now = if hide { 2 } else { 1 };
    if DOCK.swap(now, Ordering::SeqCst) == now {
        return;
    }
    cx.set_activation_policy(dock_policy(hide));
    // Changing the policy deactivates the app, and a regular app's menu bar
    // only appears once it is activated again.
    cx.activate(true);
}

#[cfg(windows)]
mod platform {
    use gpui::Window;
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::Graphics::Dwm::{DWMWA_DISALLOW_PEEK, DWMWA_FORCE_ICONIC_REPRESENTATION, DwmSetWindowAttribute};
    use windows_sys::Win32::UI::WindowsAndMessaging::{SetWindowDisplayAffinity, WDA_EXCLUDEFROMCAPTURE, WDA_MONITOR, WDA_NONE};

    pub fn apply(window: &Window, on: bool) {
        let Some(h) = (match HasWindowHandle::window_handle(window).ok().map(|h| h.as_raw()) {
            Some(RawWindowHandle::Win32(h)) => Some(h.hwnd.get() as HWND),
            _ => None,
        }) else {
            return;
        };
        // The taskbar's hover preview and Aero Peek are drawn by the shell,
        // not by this window: a live preview there would show the window's
        // content inside a capture of the taskbar. While stealthy, both show
        // the app's icon instead of the window.
        let iconic: i32 = on.into();
        for attribute in [DWMWA_FORCE_ICONIC_REPRESENTATION, DWMWA_DISALLOW_PEEK] {
            unsafe {
                DwmSetWindowAttribute(h, attribute as u32, (&raw const iconic).cast(), size_of::<i32>() as u32);
            }
        }
        unsafe {
            if !on {
                SetWindowDisplayAffinity(h, WDA_NONE);
            } else if SetWindowDisplayAffinity(h, WDA_EXCLUDEFROMCAPTURE) == 0 {
                // Before Windows 10 2004: captures show a black window instead.
                if SetWindowDisplayAffinity(h, WDA_MONITOR) == 0 {
                    tracing::warn!("stealth: this Windows version cannot hide the window from capture");
                }
            }
        }
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use gpui::Window;
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSApplication, NSWindowSharingType};

    pub fn apply(_window: &Window, on: bool) {
        let Some(mtm) = MainThreadMarker::new() else {
            tracing::warn!("stealth: applied off the main thread");
            return;
        };
        let sharing = if on { NSWindowSharingType::None } else { NSWindowSharingType::ReadOnly };
        let windows = NSApplication::sharedApplication(mtm).windows();
        for i in 0..windows.count() {
            let w = windows.objectAtIndex(i);
            if w.sharingType() != sharing {
                w.setSharingType(sharing);
            }
        }
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
mod platform {
    use gpui::Window;

    // Linux compositors have no per-window capture exclusion.
    pub fn apply(_window: &Window, _on: bool) {}
}
