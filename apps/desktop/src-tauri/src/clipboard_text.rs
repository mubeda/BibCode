//! Native desktop clipboard text writes across macOS, Windows, and Linux (#470).
//!
//! WebKitGTK (Linux) and WKWebView (macOS) reject `navigator.clipboard.writeText`
//! and `document.execCommand("copy")` once a native context menu closes because
//! the IPC reply runs outside a browser user gesture. Writing directly through
//! the main-webview-only `DesktopBridge` bypasses the gesture gate without
//! exposing gesture-free clipboard access to preview webviews.

use tauri::AppHandle;

use crate::bridge::DesktopRuntime;

const MAX_CLIPBOARD_TEXT_BYTES: usize = 16 * 1024 * 1024;

pub(crate) fn validate_clipboard_text(text: &str) -> Result<(), String> {
    if text.len() > MAX_CLIPBOARD_TEXT_BYTES {
        return Err(format!(
            "Clipboard text exceeds the {} MiB limit.",
            MAX_CLIPBOARD_TEXT_BYTES / (1024 * 1024)
        ));
    }
    Ok(())
}

pub(crate) async fn write_clipboard_text(
    app: AppHandle<DesktopRuntime>,
    text: String,
) -> Result<(), String> {
    validate_clipboard_text(&text)?;
    write_platform_clipboard_text(&app, text).await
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
    fn validates_clipboard_text_size_bound() {
        assert!(validate_clipboard_text("").is_ok());
        assert!(validate_clipboard_text("src/app.ts").is_ok());
        let oversized = "a".repeat(MAX_CLIPBOARD_TEXT_BYTES + 1);
        let err = validate_clipboard_text(&oversized).expect_err("oversized text must fail");
        assert!(err.contains("limit"), "{err}");
    }
}
