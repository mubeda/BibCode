//! Native OS clipboard image writer for DesktopBridge (#464, #465).
//!
//! Decodes validated raster image bytes (PNG, JPEG, GIF, WebP, ICO) with strict byte/dimension
//! limits, normalizes to canonical PNG + RGBA8, and writes directly to the OS clipboard without
//! relying on WebKit transient user activation.

use std::io::Cursor;

use base64::Engine as _;
use image::ImageReader;
use serde::Deserialize;
use tauri::AppHandle;

use crate::bridge::DesktopRuntime;

pub(crate) const MAX_CLIPBOARD_IMAGE_BYTES: usize = 20 * 1024 * 1024;
const MAX_CLIPBOARD_IMAGE_BASE64_BYTES: usize = MAX_CLIPBOARD_IMAGE_BYTES.div_ceil(3) * 4 + 4;
const MAX_CLIPBOARD_IMAGE_DIMENSION: u32 = 16_384;
const MAX_CLIPBOARD_IMAGE_PIXELS: u64 = 64_000_000;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardImageInput {
    pub data_base64: String,
    #[serde(default)]
    pub mime_type: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct NormalizedClipboardImage {
    pub(crate) width: u32,
    pub(crate) height: u32,
    pub(crate) rgba: Vec<u8>,
    pub(crate) png_bytes: Vec<u8>,
}

pub(crate) fn decode_and_normalize_clipboard_image(
    input: &ClipboardImageInput,
) -> Result<NormalizedClipboardImage, String> {
    let encoded = input.data_base64.trim();
    if encoded.is_empty() {
        return Err("Clipboard image payload is empty.".to_owned());
    }
    if encoded.len() > MAX_CLIPBOARD_IMAGE_BASE64_BYTES {
        return Err("Clipboard image exceeds the 20 MiB size limit.".to_owned());
    }
    let raw_bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .map_err(|_| "Clipboard image payload is not valid base64.".to_owned())?;
    if raw_bytes.is_empty() {
        return Err("Clipboard image payload is empty.".to_owned());
    }
    if raw_bytes.len() > MAX_CLIPBOARD_IMAGE_BYTES {
        return Err("Clipboard image exceeds the 20 MiB size limit.".to_owned());
    }

    if let Some(mime) = input
        .mime_type
        .as_deref()
        .map(str::trim)
        .filter(|m| !m.is_empty())
    {
        let base_mime = mime.split(';').next().unwrap_or(mime).trim();
        if !base_mime.to_ascii_lowercase().starts_with("image/")
            || base_mime.eq_ignore_ascii_case("image/svg+xml")
        {
            return Err("Clipboard image must be a raster image MIME type.".to_owned());
        }
    }

    let build_reader = || -> Result<ImageReader<Cursor<&[u8]>>, String> {
        let mut reader = ImageReader::new(Cursor::new(raw_bytes.as_slice()))
            .with_guessed_format()
            .map_err(|_| "Could not inspect clipboard image bytes.".to_owned())?;
        if reader.format().is_none()
            && let Some(mime) = input.mime_type.as_deref().map(str::trim)
            && let Some(format) =
                image::ImageFormat::from_mime_type(mime.split(';').next().unwrap_or(mime).trim())
        {
            reader.set_format(format);
        }
        let mut limits = image::Limits::default();
        limits.max_image_width = Some(MAX_CLIPBOARD_IMAGE_DIMENSION);
        limits.max_image_height = Some(MAX_CLIPBOARD_IMAGE_DIMENSION);
        limits.max_alloc = Some(MAX_CLIPBOARD_IMAGE_PIXELS * 4);
        reader.limits(limits);
        Ok(reader)
    };

    let map_image_error = |error: image::ImageError| {
        if matches!(error, image::ImageError::Limits(_)) {
            "Clipboard image exceeds the maximum supported resolution.".to_owned()
        } else {
            "Clipboard image data could not be decoded as a supported raster image.".to_owned()
        }
    };

    // Inspect image header dimensions BEFORE decoding pixels so high-resolution grayscale/indexed
    // images cannot allocate hundreds of megabytes before failing the pixel-count cap.
    let (header_width, header_height) =
        build_reader()?.into_dimensions().map_err(map_image_error)?;
    if header_width == 0 || header_height == 0 {
        return Err("Clipboard image has zero dimensions.".to_owned());
    }
    if header_width > MAX_CLIPBOARD_IMAGE_DIMENSION
        || header_height > MAX_CLIPBOARD_IMAGE_DIMENSION
        || u64::from(header_width) * u64::from(header_height) > MAX_CLIPBOARD_IMAGE_PIXELS
    {
        return Err("Clipboard image exceeds the maximum supported resolution.".to_owned());
    }

    let map_decode_error = |error: image::ImageError| {
        if matches!(error, image::ImageError::Limits(_)) {
            "Clipboard image exceeds the maximum supported decode size.".to_owned()
        } else {
            "Clipboard image data could not be decoded as a supported raster image.".to_owned()
        }
    };

    let decoded = build_reader()?.decode().map_err(map_decode_error)?;
    let rgba_image = decoded.to_rgba8();
    let (width, height) = rgba_image.dimensions();
    if width == 0 || height == 0 {
        return Err("Clipboard image has zero dimensions.".to_owned());
    }
    if u64::from(width) * u64::from(height) > MAX_CLIPBOARD_IMAGE_PIXELS {
        return Err("Clipboard image exceeds the maximum supported resolution.".to_owned());
    }

    let mut png_bytes = Vec::new();
    decoded
        .write_to(&mut Cursor::new(&mut png_bytes), image::ImageFormat::Png)
        .map_err(|_| "Could not encode clipboard image as PNG.".to_owned())?;

    Ok(NormalizedClipboardImage {
        width,
        height,
        rgba: rgba_image.into_raw(),
        png_bytes,
    })
}

pub(crate) async fn write_clipboard_image(
    app: AppHandle<DesktopRuntime>,
    input: ClipboardImageInput,
) -> Result<(), String> {
    let normalized =
        tokio::task::spawn_blocking(move || decode_and_normalize_clipboard_image(&input))
            .await
            .map_err(|_| "Clipboard image decoding task failed.".to_owned())??;

    write_normalized_clipboard_image(&app, normalized).await
}

#[cfg(test)]
async fn write_normalized_clipboard_image(
    _app: &AppHandle<DesktopRuntime>,
    _image: NormalizedClipboardImage,
) -> Result<(), String> {
    // Keep unit tests hermetic so `cargo test` never mutates the developer's host clipboard.
    Ok(())
}

#[cfg(all(target_os = "macos", not(test)))]
async fn write_normalized_clipboard_image(
    app: &AppHandle<DesktopRuntime>,
    image: NormalizedClipboardImage,
) -> Result<(), String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let png_bytes = image.png_bytes;
    app.run_on_main_thread(move || {
        use objc2_app_kit::{NSPasteboard, NSPasteboardTypePNG};
        use objc2_foundation::NSData;

        let pasteboard = NSPasteboard::generalPasteboard();
        pasteboard.clearContents();
        let data = NSData::with_bytes(&png_bytes);
        // SAFETY: `NSPasteboardTypePNG` is an AppKit static `NSPasteboardType` constant.
        let ok = unsafe { pasteboard.setData_forType(Some(&data), NSPasteboardTypePNG) };
        let result = if ok {
            Ok(())
        } else {
            Err("macOS pasteboard rejected the PNG image.".to_owned())
        };
        let _ = tx.send(result);
    })
    .map_err(|error| format!("Could not schedule macOS clipboard write: {error}"))?;
    rx.await
        .map_err(|_| "macOS clipboard write task was cancelled.".to_owned())?
}

#[cfg(all(target_os = "windows", not(test)))]
async fn write_normalized_clipboard_image(
    app: &AppHandle<DesktopRuntime>,
    image: NormalizedClipboardImage,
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
        let _ = tx.send(write_windows_clipboard_image(owner_hwnd, &image));
    })
    .map_err(|error| format!("Could not schedule Windows clipboard write: {error}"))?;
    rx.await
        .map_err(|_| "Windows clipboard write task was cancelled.".to_owned())?
}

#[cfg(all(target_os = "windows", not(test)))]
fn write_windows_clipboard_image(
    owner_hwnd: isize,
    image: &NormalizedClipboardImage,
) -> Result<(), String> {
    use std::ptr::copy_nonoverlapping;

    use windows::Win32::Foundation::{GlobalFree, HANDLE, HGLOBAL, HWND};
    use windows::Win32::Graphics::Gdi::{BI_RGB, BITMAPINFOHEADER};
    use windows::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
    };
    use windows::Win32::System::Memory::{GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalUnlock};
    use windows::core::w;

    const CF_DIB: u32 = 8;

    let hwnd = HWND(owner_hwnd as *mut core::ffi::c_void);
    if hwnd.is_invalid() {
        return Err("Invalid window handle for Windows clipboard ownership.".to_owned());
    }

    fn set_global_clipboard_bytes(format: u32, bytes: &[u8]) -> Result<(), String> {
        // SAFETY: Allocates moveable global memory, copies `bytes`, unlocks, and hands ownership
        // to Windows on `SetClipboardData` success (or frees it on failure).
        unsafe {
            let hmem: HGLOBAL = GlobalAlloc(GMEM_MOVEABLE, bytes.len())
                .map_err(|error| format!("GlobalAlloc failed for clipboard image: {error}"))?;
            let ptr = GlobalLock(hmem);
            if ptr.is_null() {
                let _ = GlobalFree(Some(hmem));
                return Err("GlobalLock returned null for clipboard image.".to_owned());
            }
            copy_nonoverlapping(bytes.as_ptr(), ptr.cast::<u8>(), bytes.len());
            let _ = GlobalUnlock(hmem);
            if SetClipboardData(format, Some(HANDLE(hmem.0))).is_err() {
                let _ = GlobalFree(Some(hmem));
                return Err(format!("SetClipboardData failed for format {format}."));
            }
            Ok(())
        }
    }

    // Build bottom-up 32-bit BGRA CF_DIB payload for universal Windows paste compatibility.
    let header_size = std::mem::size_of::<BITMAPINFOHEADER>();
    let pixel_bytes_len = (image.width as usize)
        .checked_mul(image.height as usize)
        .and_then(|pixels| pixels.checked_mul(4))
        .ok_or_else(|| "Clipboard image dimensions overflowed.".to_owned())?;
    let mut dib = Vec::with_capacity(header_size + pixel_bytes_len);
    let header = BITMAPINFOHEADER {
        biSize: header_size as u32,
        biWidth: image.width as i32,
        biHeight: image.height as i32,
        biPlanes: 1,
        biBitCount: 32,
        biCompression: BI_RGB.0,
        biSizeImage: pixel_bytes_len as u32,
        biXPelsPerMeter: 0,
        biYPelsPerMeter: 0,
        biClrUsed: 0,
        biClrImportant: 0,
    };
    // SAFETY: `BITMAPINFOHEADER` is a plain C ABI struct with no uninitialized padding bytes.
    let header_bytes = unsafe {
        std::slice::from_raw_parts(
            (&header as *const BITMAPINFOHEADER).cast::<u8>(),
            header_size,
        )
    };
    dib.extend_from_slice(header_bytes);

    let row_stride = image.width as usize * 4;
    for y in (0..image.height as usize).rev() {
        let row = &image.rgba[y * row_stride..(y + 1) * row_stride];
        for px in row.chunks_exact(4) {
            dib.extend_from_slice(&[px[2], px[1], px[0], px[3]]);
        }
    }

    // SAFETY: Standard Win32 clipboard sequence with a valid owner HWND so `EmptyClipboard`
    // assigns ownership to our main window and `SetClipboardData` succeeds. `CloseClipboard`
    // always runs after `OpenClipboard`.
    unsafe {
        OpenClipboard(Some(hwnd))
            .map_err(|error| format!("Could not open Windows clipboard: {error}"))?;
        let result = (|| -> Result<(), String> {
            EmptyClipboard()
                .map_err(|error| format!("Could not clear Windows clipboard: {error}"))?;
            let png_format = RegisterClipboardFormatW(w!("PNG"));
            if png_format != 0 {
                set_global_clipboard_bytes(png_format, &image.png_bytes)?;
            }
            set_global_clipboard_bytes(CF_DIB, &dib)?;
            Ok(())
        })();
        let _ = CloseClipboard();
        result
    }
}

#[cfg(all(target_os = "linux", not(test)))]
async fn write_normalized_clipboard_image(
    app: &AppHandle<DesktopRuntime>,
    image: NormalizedClipboardImage,
) -> Result<(), String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let result = (|| -> Result<(), String> {
            let width = i32::try_from(image.width)
                .map_err(|_| "Clipboard image width exceeds GTK limits.".to_owned())?;
            let height = i32::try_from(image.height)
                .map_err(|_| "Clipboard image height exceeds GTK limits.".to_owned())?;
            let rowstride = width
                .checked_mul(4)
                .ok_or_else(|| "Clipboard image rowstride exceeds GTK limits.".to_owned())?;
            let bytes = gtk::glib::Bytes::from_owned(image.rgba);
            let pixbuf = gtk::gdk_pixbuf::Pixbuf::from_bytes(
                &bytes,
                gtk::gdk_pixbuf::Colorspace::Rgb,
                true,
                8,
                width,
                height,
                rowstride,
            );
            let clipboard = gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD);
            clipboard.set_image(&pixbuf);
            clipboard.store();
            Ok(())
        })();
        let _ = tx.send(result);
    })
    .map_err(|error| format!("Could not schedule Linux clipboard write: {error}"))?;
    rx.await
        .map_err(|_| "Linux clipboard write task was cancelled.".to_owned())?
}

#[cfg(all(
    not(target_os = "macos"),
    not(target_os = "windows"),
    not(target_os = "linux"),
    not(test)
))]
async fn write_normalized_clipboard_image(
    _app: &AppHandle<DesktopRuntime>,
    _image: NormalizedClipboardImage,
) -> Result<(), String> {
    Err("Native clipboard image writes are unsupported on this platform.".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encode_test_png(width: u32, height: u32) -> Vec<u8> {
        let mut out = Vec::new();
        let mut encoder = png::Encoder::new(&mut out, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().expect("png header");
        let pixels: Vec<u8> = (0..(width * height))
            .flat_map(|_| [0x12u8, 0x34, 0x56, 0xff])
            .collect();
        writer.write_image_data(&pixels).expect("png pixels");
        drop(writer);
        out
    }

    fn encode_test_jpeg(width: u16, height: u16) -> Vec<u8> {
        let mut out = Vec::new();
        let rgb: Vec<u8> = (0..(usize::from(width) * usize::from(height)))
            .flat_map(|_| [0x20u8, 0x80, 0xd0])
            .collect();
        jpeg_encoder::Encoder::new(&mut out, 90)
            .encode(&rgb, width, height, jpeg_encoder::ColorType::Rgb)
            .expect("jpeg encode");
        out
    }

    #[test]
    fn decodes_png_and_jpeg_and_reencodes_valid_png() {
        let png_raw = encode_test_png(3, 2);
        let normalized_png = decode_and_normalize_clipboard_image(&ClipboardImageInput {
            data_base64: base64::engine::general_purpose::STANDARD.encode(&png_raw),
            mime_type: Some("image/png".to_owned()),
        })
        .expect("PNG payload should decode cleanly");
        assert_eq!(normalized_png.width, 3);
        assert_eq!(normalized_png.height, 2);
        assert_eq!(normalized_png.rgba.len(), 3 * 2 * 4);
        assert!(normalized_png.png_bytes.starts_with(b"\x89PNG\r\n\x1a\n"));

        let jpeg_raw = encode_test_jpeg(4, 3);
        let normalized_jpeg = decode_and_normalize_clipboard_image(&ClipboardImageInput {
            data_base64: base64::engine::general_purpose::STANDARD.encode(&jpeg_raw),
            mime_type: Some("image/jpeg".to_owned()),
        })
        .expect("JPEG payload should decode cleanly");
        assert_eq!(normalized_jpeg.width, 4);
        assert_eq!(normalized_jpeg.height, 3);
        assert_eq!(normalized_jpeg.rgba.len(), 4 * 3 * 4);
        assert!(normalized_jpeg.png_bytes.starts_with(b"\x89PNG\r\n\x1a\n"));
    }

    #[test]
    fn rejects_empty_oversized_invalid_base64_and_corrupt_payloads() {
        assert!(
            decode_and_normalize_clipboard_image(&ClipboardImageInput {
                data_base64: "   ".to_owned(),
                mime_type: None,
            })
            .is_err()
        );
        assert!(
            decode_and_normalize_clipboard_image(&ClipboardImageInput {
                data_base64: "not valid base64!!!".to_owned(),
                mime_type: None,
            })
            .is_err()
        );
        assert!(
            decode_and_normalize_clipboard_image(&ClipboardImageInput {
                data_base64: base64::engine::general_purpose::STANDARD.encode(b"not-an-image"),
                mime_type: Some("image/png".to_owned()),
            })
            .is_err()
        );
        assert!(
            decode_and_normalize_clipboard_image(&ClipboardImageInput {
                data_base64: "A".repeat(MAX_CLIPBOARD_IMAGE_BASE64_BYTES + 16),
                mime_type: Some("image/png".to_owned()),
            })
            .is_err()
        );

        // Patch a real 1x1 PNG's IHDR to 10,000 x 10,000 (100M pixels > 64M limit) with a valid
        // IHDR CRC32 so `into_dimensions()` parses the header and rejects it BEFORE pixel decode.
        let mut oversized_header = encode_test_png(1, 1);
        oversized_header[16..20].copy_from_slice(&10_000u32.to_be_bytes());
        oversized_header[20..24].copy_from_slice(&10_000u32.to_be_bytes());
        let mut crc = 0xffff_ffffu32;
        for &byte in &oversized_header[12..29] {
            crc ^= u32::from(byte);
            for _ in 0..8 {
                crc = if (crc & 1) != 0 {
                    (crc >> 1) ^ 0xedb8_8320
                } else {
                    crc >> 1
                };
            }
        }
        oversized_header[29..33].copy_from_slice(&(!crc).to_be_bytes());
        let err = decode_and_normalize_clipboard_image(&ClipboardImageInput {
            data_base64: base64::engine::general_purpose::STANDARD.encode(&oversized_header),
            mime_type: Some("image/png".to_owned()),
        })
        .expect_err("oversized-resolution header must be rejected before decode");
        assert!(err.contains("resolution"), "unexpected error: {err}");
    }
}
