//! Native desktop clipboard text writes across macOS, Windows, and Linux (#470).
//!
//! WebKitGTK (Linux) and WKWebView (macOS) reject `navigator.clipboard.writeText`
//! and `document.execCommand("copy")` once a native context menu closes because
//! the IPC reply runs outside a browser user gesture. Writing directly through
//! the main-webview-only `DesktopBridge` bypasses the gesture gate without
//! exposing gesture-free clipboard access to preview webviews.

use std::{
    sync::Mutex,
    time::{Duration, Instant},
};

use tauri::{AppHandle, Manager};

use crate::bridge::DesktopRuntime;

const MAX_CLIPBOARD_TEXT_BYTES: usize = 16 * 1024 * 1024;
const CLIPBOARD_READ_ARM_TTL: Duration = Duration::from_secs(5);

/// One-shot time-bounded gate ensuring native clipboard reads only happen in
/// direct response to a native `Edit > Paste` menu action (#486).
#[derive(Default)]
pub(crate) struct ClipboardReadGate {
    armed_at: Mutex<Option<Instant>>,
}

impl ClipboardReadGate {
    #[cfg(any(target_os = "linux", test))]
    pub(crate) fn arm(&self) {
        self.arm_at(Instant::now());
    }

    #[cfg(any(target_os = "linux", test))]
    fn arm_at(&self, now: Instant) {
        if let Ok(mut guard) = self.armed_at.lock() {
            *guard = Some(now);
        }
    }

    fn consume_at(&self, now: Instant) -> Result<(), String> {
        let mut guard = self
            .armed_at
            .lock()
            .map_err(|_| "Clipboard read gate lock was poisoned.".to_owned())?;
        let Some(armed) = guard.take() else {
            return Err(
                "Clipboard read is only permitted in response to a native Edit > Paste menu action."
                    .to_owned(),
            );
        };
        if now.saturating_duration_since(armed) > CLIPBOARD_READ_ARM_TTL {
            return Err("Native Edit > Paste clipboard read window expired.".to_owned());
        }
        Ok(())
    }
}

pub(crate) fn validate_clipboard_text(text: &str) -> Result<(), String> {
    if text.contains('\0') {
        return Err("Clipboard text cannot contain NUL characters.".to_owned());
    }
    if text.len() > MAX_CLIPBOARD_TEXT_BYTES {
        return Err(format!(
            "Clipboard text exceeds the {} MiB limit.",
            MAX_CLIPBOARD_TEXT_BYTES / (1024 * 1024)
        ));
    }
    Ok(())
}

/// Decodes a Windows `CF_UNICODETEXT` UTF-16 slice up to the first NUL unit,
/// returning an explicit limit error instead of silently truncating text whose
/// UTF-16 length exceeds [`MAX_CLIPBOARD_TEXT_BYTES`].
#[cfg(any(target_os = "windows", test))]
fn decode_windows_utf16_clipboard_units(
    units: &[u16],
    buffer_exceeded_limit: bool,
) -> Result<String, String> {
    let nul_index = units.iter().position(|&unit| unit == 0);
    let len = match nul_index {
        Some(index) => index,
        None if buffer_exceeded_limit || units.len() > MAX_CLIPBOARD_TEXT_BYTES => {
            return Err(format!(
                "Clipboard text exceeds the {} MiB limit.",
                MAX_CLIPBOARD_TEXT_BYTES / (1024 * 1024)
            ));
        }
        None => units.len(),
    };
    if len > MAX_CLIPBOARD_TEXT_BYTES {
        return Err(format!(
            "Clipboard text exceeds the {} MiB limit.",
            MAX_CLIPBOARD_TEXT_BYTES / (1024 * 1024)
        ));
    }
    let decoded = String::from_utf16_lossy(&units[..len]);
    validate_clipboard_text(&decoded)?;
    Ok(decoded)
}

pub(crate) async fn write_clipboard_text(
    app: AppHandle<DesktopRuntime>,
    text: String,
) -> Result<(), String> {
    validate_clipboard_text(&text)?;
    write_platform_clipboard_text(&app, text).await
}

pub(crate) async fn read_clipboard_text(app: AppHandle<DesktopRuntime>) -> Result<String, String> {
    let Some(gate) = app.try_state::<ClipboardReadGate>() else {
        return Err("Clipboard read gate is not initialized.".to_owned());
    };
    gate.consume_at(Instant::now())?;
    let text = read_platform_clipboard_text(&app).await?;
    validate_clipboard_text(&text)?;
    Ok(text)
}

#[cfg(test)]
async fn read_platform_clipboard_text(_app: &AppHandle<DesktopRuntime>) -> Result<String, String> {
    // Keep unit tests hermetic so `cargo test` never reads the developer's host clipboard.
    Ok(String::new())
}

#[cfg(all(target_os = "macos", not(test)))]
async fn read_platform_clipboard_text(app: &AppHandle<DesktopRuntime>) -> Result<String, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        use objc2_app_kit::{NSPasteboard, NSPasteboardTypeString};

        let pasteboard = NSPasteboard::generalPasteboard();
        // SAFETY: `NSPasteboardTypeString` is an AppKit static `NSPasteboardType` constant.
        let text = unsafe { pasteboard.stringForType(NSPasteboardTypeString) }
            .map(|ns| ns.to_string())
            .unwrap_or_default();
        let _ = tx.send(Ok(text));
    })
    .map_err(|error| format!("Could not schedule macOS clipboard read: {error}"))?;
    rx.await
        .map_err(|_| "macOS clipboard read task was cancelled.".to_owned())?
}

#[cfg(all(target_os = "windows", not(test)))]
async fn read_platform_clipboard_text(app: &AppHandle<DesktopRuntime>) -> Result<String, String> {
    let Some(main_window) = crate::window::main_window(app) else {
        return Err("Main desktop window is unavailable to open the Windows clipboard.".to_owned());
    };
    let owner_hwnd = main_window
        .hwnd()
        .map(|hwnd| hwnd.0 as isize)
        .map_err(|error| {
            format!("Could not resolve main window HWND for clipboard read: {error}")
        })?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(read_windows_clipboard_text(owner_hwnd));
    })
    .map_err(|error| format!("Could not schedule Windows clipboard read: {error}"))?;
    rx.await
        .map_err(|_| "Windows clipboard read task was cancelled.".to_owned())?
}

#[cfg(all(target_os = "windows", not(test)))]
fn read_windows_clipboard_text(owner_hwnd: isize) -> Result<String, String> {
    use windows::Win32::Foundation::{HGLOBAL, HWND};
    use windows::Win32::System::DataExchange::{
        CloseClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard,
    };
    use windows::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};

    const CF_UNICODETEXT: u32 = 13;

    let hwnd = HWND(owner_hwnd as *mut core::ffi::c_void);
    if hwnd.is_invalid() {
        return Err("Invalid window handle for Windows clipboard read.".to_owned());
    }

    // SAFETY: Standard Win32 clipboard sequence; `CloseClipboard` always runs after `OpenClipboard`.
    unsafe {
        if IsClipboardFormatAvailable(CF_UNICODETEXT).is_err() {
            return Ok(String::new());
        }
        OpenClipboard(Some(hwnd))
            .map_err(|error| format!("Could not open Windows clipboard: {error}"))?;
        let result = (|| -> Result<String, String> {
            let Ok(handle) = GetClipboardData(CF_UNICODETEXT) else {
                return Ok(String::new());
            };
            let hmem = HGLOBAL(handle.0);
            let byte_size = GlobalSize(hmem);
            if byte_size < 2 {
                return Ok(String::new());
            }
            let ptr = GlobalLock(hmem);
            if ptr.is_null() {
                return Err("GlobalLock returned null while reading clipboard text.".to_owned());
            }
            let total_units = byte_size / 2;
            let max_units = total_units.min(MAX_CLIPBOARD_TEXT_BYTES + 1);
            let slice = std::slice::from_raw_parts(ptr.cast::<u16>(), max_units);
            let decoded =
                decode_windows_utf16_clipboard_units(slice, total_units > MAX_CLIPBOARD_TEXT_BYTES);
            let _ = GlobalUnlock(hmem);
            decoded
        })();
        let _ = CloseClipboard();
        result
    }
}

#[cfg(all(target_os = "linux", not(test)))]
async fn read_platform_clipboard_text(app: &AppHandle<DesktopRuntime>) -> Result<String, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let clipboard = gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD);
        let text = clipboard
            .wait_for_text()
            .map(|s| s.to_string())
            .unwrap_or_default();
        let _ = tx.send(Ok(text));
    })
    .map_err(|error| format!("Could not schedule Linux clipboard read: {error}"))?;
    rx.await
        .map_err(|_| "Linux clipboard read task was cancelled.".to_owned())?
}

#[cfg(all(
    not(test),
    not(any(target_os = "macos", target_os = "windows", target_os = "linux"))
))]
async fn read_platform_clipboard_text(_app: &AppHandle<DesktopRuntime>) -> Result<String, String> {
    Err("Native clipboard text reading is unsupported on this platform.".to_owned())
}

#[cfg(test)]
async fn write_platform_clipboard_text(
    _app: &AppHandle<DesktopRuntime>,
    _text: String,
) -> Result<(), String> {
    // Keep unit tests hermetic so `cargo test` never mutates the host clipboard.
    Ok(())
}

#[cfg(all(target_os = "macos", not(test)))]
async fn write_platform_clipboard_text(
    app: &AppHandle<DesktopRuntime>,
    text: String,
) -> Result<(), String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        use objc2_app_kit::{NSPasteboard, NSPasteboardTypeString};
        use objc2_foundation::NSString;

        let pasteboard = NSPasteboard::generalPasteboard();
        pasteboard.clearContents();
        let ns_text = NSString::from_str(&text);
        // SAFETY: `NSPasteboardTypeString` is an AppKit static `NSPasteboardType` constant.
        let ok = unsafe { pasteboard.setString_forType(&ns_text, NSPasteboardTypeString) };
        let result = if ok {
            Ok(())
        } else {
            Err("macOS pasteboard rejected the clipboard text.".to_owned())
        };
        let _ = tx.send(result);
    })
    .map_err(|error| format!("Could not schedule macOS clipboard write: {error}"))?;
    rx.await
        .map_err(|_| "macOS clipboard write task was cancelled.".to_owned())?
}

#[cfg(all(target_os = "windows", not(test)))]
async fn write_platform_clipboard_text(
    app: &AppHandle<DesktopRuntime>,
    text: String,
) -> Result<(), String> {
    let Some(main_window) = crate::window::main_window(app) else {
        return Err("Main desktop window is unavailable to own the Windows clipboard.".to_owned());
    };
    let owner_hwnd = main_window
        .hwnd()
        .map(|hwnd| hwnd.0 as isize)
        .map_err(|error| {
            format!("Could not resolve main window HWND for clipboard write: {error}")
        })?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(write_windows_clipboard_text(owner_hwnd, &text));
    })
    .map_err(|error| format!("Could not schedule Windows clipboard write: {error}"))?;
    rx.await
        .map_err(|_| "Windows clipboard write task was cancelled.".to_owned())?
}

#[cfg(all(target_os = "windows", not(test)))]
fn write_windows_clipboard_text(owner_hwnd: isize, text: &str) -> Result<(), String> {
    use std::ptr::copy_nonoverlapping;

    use windows::Win32::Foundation::{GlobalFree, HANDLE, HGLOBAL, HWND};
    use windows::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData,
    };
    use windows::Win32::System::Memory::{GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalUnlock};

    const CF_UNICODETEXT: u32 = 13;

    let hwnd = HWND(owner_hwnd as *mut core::ffi::c_void);
    if hwnd.is_invalid() {
        return Err("Invalid window handle for Windows clipboard ownership.".to_owned());
    }

    let utf16: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
    let byte_len = utf16
        .len()
        .checked_mul(std::mem::size_of::<u16>())
        .ok_or_else(|| "Clipboard text UTF-16 length overflowed.".to_owned())?;

    // SAFETY: Standard Win32 clipboard sequence with valid owner HWND. `CloseClipboard` always
    // runs after `OpenClipboard`. On `SetClipboardData` success, Windows owns `hmem`.
    unsafe {
        OpenClipboard(Some(hwnd))
            .map_err(|error| format!("Could not open Windows clipboard: {error}"))?;
        let result = (|| -> Result<(), String> {
            EmptyClipboard()
                .map_err(|error| format!("Could not clear Windows clipboard: {error}"))?;
            let hmem: HGLOBAL = GlobalAlloc(GMEM_MOVEABLE, byte_len)
                .map_err(|error| format!("GlobalAlloc failed for clipboard text: {error}"))?;
            let ptr = GlobalLock(hmem);
            if ptr.is_null() {
                let _ = GlobalFree(Some(hmem));
                return Err("GlobalLock returned null for clipboard text.".to_owned());
            }
            copy_nonoverlapping(utf16.as_ptr().cast::<u8>(), ptr.cast::<u8>(), byte_len);
            let _ = GlobalUnlock(hmem);
            if SetClipboardData(CF_UNICODETEXT, Some(HANDLE(hmem.0))).is_err() {
                let _ = GlobalFree(Some(hmem));
                return Err("SetClipboardData failed for CF_UNICODETEXT.".to_owned());
            }
            Ok(())
        })();
        let _ = CloseClipboard();
        result
    }
}

#[cfg(all(target_os = "linux", not(test)))]
async fn write_platform_clipboard_text(
    app: &AppHandle<DesktopRuntime>,
    text: String,
) -> Result<(), String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let clipboard = gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD);
        clipboard.set_text(&text);
        // Persists clipboard ownership across X11 exit; harmless no-op on Wayland.
        clipboard.store();
        let _ = tx.send(Ok(()));
    })
    .map_err(|error| format!("Could not schedule Linux clipboard write: {error}"))?;
    rx.await
        .map_err(|_| "Linux clipboard write task was cancelled.".to_owned())?
}

#[cfg(all(
    not(test),
    not(any(target_os = "macos", target_os = "windows", target_os = "linux"))
))]
async fn write_platform_clipboard_text(
    _app: &AppHandle<DesktopRuntime>,
    _text: String,
) -> Result<(), String> {
    Err("Native clipboard text writing is unsupported on this platform.".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_clipboard_text_size_bound_and_nul() {
        assert!(validate_clipboard_text("").is_ok());
        assert!(validate_clipboard_text("src/app.ts").is_ok());
        let nul_err = validate_clipboard_text("before\0after")
            .expect_err("embedded NUL must be rejected before native clipboard APIs");
        assert!(nul_err.contains("NUL"), "{nul_err}");
        let oversized = "a".repeat(MAX_CLIPBOARD_TEXT_BYTES + 1);
        let err = validate_clipboard_text(&oversized).expect_err("oversized text must fail");
        assert!(err.contains("limit"), "{err}");
    }

    #[test]
    fn decodes_windows_utf16_without_truncating_valid_ascii_or_hiding_oversized() {
        // 9 MiB ASCII is well under the 16 MiB UTF-8 limit and must not truncate at 8 MiB.
        let nine_mib_len = 9 * 1024 * 1024;
        let mut units = vec![b'x' as u16; nine_mib_len + 1];
        units[nine_mib_len] = 0;
        let decoded = decode_windows_utf16_clipboard_units(&units, false)
            .expect("9 MiB ASCII must decode completely");
        assert_eq!(decoded.len(), nine_mib_len);

        // Trailing garbage after NUL is ignored.
        let with_trailing = [b'h' as u16, b'i' as u16, 0, b'!' as u16];
        assert_eq!(
            decode_windows_utf16_clipboard_units(&with_trailing, false).unwrap(),
            "hi"
        );

        // Over-limit text without a NUL terminator inside the scan window errors explicitly.
        let over_limit = vec![b'a' as u16; MAX_CLIPBOARD_TEXT_BYTES + 1];
        let err = decode_windows_utf16_clipboard_units(&over_limit, true)
            .expect_err("over-limit UTF-16 clipboard text must fail instead of truncating");
        assert!(err.contains("limit"), "{err}");
    }

    #[test]
    fn clipboard_read_gate_is_one_shot_and_time_bounded() {
        let gate = ClipboardReadGate::default();
        let start = Instant::now();
        assert!(
            gate.consume_at(start).is_err(),
            "unarmed clipboard read must fail"
        );

        gate.arm_at(start);
        assert!(
            gate.consume_at(start + Duration::from_secs(1)).is_ok(),
            "armed clipboard read inside TTL must succeed"
        );
        assert!(
            gate.consume_at(start + Duration::from_secs(1)).is_err(),
            "second read without re-arming must fail"
        );

        gate.arm_at(start);
        let expired = gate
            .consume_at(start + CLIPBOARD_READ_ARM_TTL + Duration::from_millis(1))
            .expect_err("expired armed clipboard read must fail");
        assert!(expired.contains("expired"), "{expired}");
    }
}
