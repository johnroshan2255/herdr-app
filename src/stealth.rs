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

use gpui::Window;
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
