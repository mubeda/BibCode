//! Platform webview hooks that enforce [`crate::native_context_menu_policy`] on main and preview
//! guest webviews (#466).
//!
//! All three platform hooks run AFTER JS `contextmenu` dispatch so custom application menus
//! (`api.contextMenu.show`) and `desktop_preview_open_devtools` remain untouched. Never log
//! selected text, menu item titles, or page URLs.

use crate::native_context_menu_policy::NativeContextMenuPolicy;

/// Attaches the native context-menu policy to the main `WebviewWindow`.
pub(crate) fn attach_to_webview_window<R: tauri::Runtime>(
    window: &tauri::WebviewWindow<R>,
    policy: NativeContextMenuPolicy,
) {
    let result = window.with_webview(move |platform| {
        attach_platform(platform, policy);
    });
    if let Err(error) = result {
        tracing::warn!("failed to attach native context menu policy to main window: {error}");
    }
}

/// Attaches the native context-menu policy to a child `Webview` (e.g., preview browser guest).
pub(crate) fn attach_to_webview<R: tauri::Runtime>(
    webview: &tauri::Webview<R>,
    policy: NativeContextMenuPolicy,
) {
    let result = webview.with_webview(move |platform| {
        attach_platform(platform, policy);
    });
    if let Err(error) = result {
        tracing::warn!("failed to attach native context menu policy to child webview: {error}");
    }
}

#[cfg(target_os = "macos")]
fn attach_platform(platform: tauri::webview::PlatformWebview, _policy: NativeContextMenuPolicy) {
    let Some(webview) = crate::macos_webview::take_platform_webview(platform) else {
        tracing::warn!("failed to adopt macOS WKWebView for native context menu policy");
        return;
    };
    macos::install_swizzle_for_webview(&webview);
}

#[cfg(target_os = "windows")]
fn attach_platform(platform: tauri::webview::PlatformWebview, policy: NativeContextMenuPolicy) {
    // SAFETY: Tauri runs `with_webview` on the UI thread that owns the WebView2 controller.
    let core = match unsafe { platform.controller().CoreWebView2() } {
        Ok(core) => core,
        Err(error) => {
            tracing::warn!(%error, "failed to acquire CoreWebView2 for native context menu policy");
            return;
        }
    };
    if let Err(error) = windows_impl::attach_to_core_webview2(&core, policy) {
        tracing::warn!(%error, "failed to attach WebView2 ContextMenuRequested policy");
    }
}

#[cfg(target_os = "linux")]
fn attach_platform(platform: tauri::webview::PlatformWebview, policy: NativeContextMenuPolicy) {
    linux_impl::attach_to_webkit_webview(&platform.inner(), policy);
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
fn attach_platform(_platform: tauri::webview::PlatformWebview, _policy: NativeContextMenuPolicy) {}

/// Installs the macOS `WKWebView` `willOpenMenu:withEvent:` swizzle for main-thread integration
/// tests (`tests/macos_native_context_menu.rs`).
#[cfg(target_os = "macos")]
#[doc(hidden)]
pub fn install_macos_swizzle_for_wkwebview(webview: &objc2_web_kit::WKWebView) {
    macos::install_swizzle_for_webview(webview);
}

#[cfg(target_os = "macos")]
mod macos {
    use std::collections::HashSet;
    use std::ffi::c_void;
    use std::sync::Once;
    use std::sync::atomic::{AtomicPtr, Ordering};

    use objc2::ffi;
    use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
    use objc2::sel;
    use objc2_app_kit::{NSEvent, NSMenu, NSUserInterfaceItemIdentification};
    use objc2_web_kit::WKWebView;

    use crate::native_context_menu_policy::{
        NativeContextMenuDecision, NativeContextMenuPolicy, classify_macos_menu_item,
        filter_native_context_menu, infer_macos_target_from_items,
    };

    type WillOpenMenuFn = unsafe extern "C" fn(*mut AnyObject, Sel, *mut NSMenu, *mut NSEvent);

    static SWIZZLE_ONCE: Once = Once::new();
    static ORIGINAL_WILL_OPEN_MENU: AtomicPtr<c_void> = AtomicPtr::new(std::ptr::null_mut());

    pub(super) fn install_swizzle_for_webview(webview: &WKWebView) {
        // No per-instance pointer table is needed: every webview in the process shares the same
        // build policy (`NativeContextMenuPolicy::for_current_build()`), so closing preview tabs
        // leaves zero residual state behind.
        install_swizzle_once(webview.class());
    }

    fn install_swizzle_once(class: &AnyClass) {
        SWIZZLE_ONCE.call_once(|| {
            let selector = sel!(willOpenMenu:withEvent:);
            let cls_ptr = (class as *const AnyClass).cast_mut();
            // SAFETY: Objective-C runtime class/method inspection runs on the main thread inside
            // `with_webview` and replaces `willOpenMenu:withEvent:` once via `Once`.
            unsafe {
                let method = ffi::class_getInstanceMethod(cls_ptr, selector);
                let Some(method_ref) = method.as_ref() else {
                    tracing::warn!("WKWebView class does not expose willOpenMenu:withEvent:");
                    return;
                };
                let replacement: WillOpenMenuFn = swizzled_will_open_menu;
                let replacement_imp: Imp = std::mem::transmute::<WillOpenMenuFn, Imp>(replacement);
                let types = ffi::method_getTypeEncoding(method_ref);
                if ffi::class_addMethod(cls_ptr, selector, replacement_imp, types).as_bool() {
                    // `WryWebView` inherited the method from `WKWebView`; `class_addMethod`
                    // installed our override directly on the subclass while `method_ref` still
                    // holds the superclass IMP.
                    if let Some(orig) = ffi::method_getImplementation(method_ref) {
                        ORIGINAL_WILL_OPEN_MENU.store(orig as *mut c_void, Ordering::Release);
                    }
                } else if let Some(prev) =
                    ffi::method_setImplementation(method.cast_mut(), replacement_imp)
                {
                    ORIGINAL_WILL_OPEN_MENU.store(prev as *mut c_void, Ordering::Release);
                }
            }
        });
    }

    unsafe extern "C" fn swizzled_will_open_menu(
        this: *mut AnyObject,
        cmd: Sel,
        menu: *mut NSMenu,
        event: *mut NSEvent,
    ) {
        let orig_ptr = ORIGINAL_WILL_OPEN_MENU.load(Ordering::Acquire);
        if !orig_ptr.is_null() {
            // SAFETY: `orig_ptr` was obtained from Objective-C's `method_getImplementation` /
            // `method_setImplementation` for `willOpenMenu:withEvent:`.
            let orig: WillOpenMenuFn =
                unsafe { std::mem::transmute::<*mut c_void, WillOpenMenuFn>(orig_ptr) };
            unsafe { orig(this, cmd, menu, event) };
        }
        // SAFETY: AppKit passes a valid non-null `NSMenu` on the main thread.
        let Some(menu_ref) = (unsafe { menu.as_ref() }) else {
            return;
        };
        let policy = NativeContextMenuPolicy::for_current_build();
        let _ = apply_macos_menu_policy(menu_ref, policy);
    }

    /// Classifies every item in `menu`, applies the shared policy, mutates `menu` in place, and
    /// returns the decision.
    pub(crate) fn apply_macos_menu_policy(
        menu: &NSMenu,
        policy: NativeContextMenuPolicy,
    ) -> NativeContextMenuDecision {
        let count = usize::try_from(menu.numberOfItems()).unwrap_or(0);
        let mut kinds = Vec::with_capacity(count);
        for index in 0..count {
            let Some(item) = menu.itemAtIndex(index as isize) else {
                continue;
            };
            let is_separator = item.isSeparatorItem();
            let identifier = item.identifier().map(|id| id.to_string());
            let action_selector = item
                .action()
                .map(|sel| sel.name().to_string_lossy().into_owned());
            let tag = item.tag();
            let title = item.title().to_string();
            kinds.push(classify_macos_menu_item(
                is_separator,
                identifier.as_deref(),
                action_selector.as_deref(),
                tag,
                &title,
            ));
        }
        let target = infer_macos_target_from_items(&kinds);
        let decision = filter_native_context_menu(policy, target, &kinds);
        match &decision {
            NativeContextMenuDecision::Suppress => {
                menu.removeAllItems();
                menu.cancelTrackingWithoutAnimation();
            }
            NativeContextMenuDecision::ShowFiltered(keep_indices) => {
                let keep_set: HashSet<usize> = keep_indices.iter().copied().collect();
                for index in (0..count).rev() {
                    if !keep_set.contains(&index) {
                        menu.removeItemAtIndex(index as isize);
                    }
                }
            }
        }
        decision
    }
}

#[cfg(target_os = "windows")]
mod windows_impl {
    use std::collections::HashSet;

    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND, COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_SEPARATOR,
        ICoreWebView2, ICoreWebView2_11,
    };
    use webview2_com::{ContextMenuRequestedEventHandler, take_pwstr};
    use windows::core::{BOOL, Interface, PWSTR};

    use crate::native_context_menu_policy::{
        NativeContextMenuDecision, NativeContextMenuPolicy, NativeContextMenuTarget,
        classify_webview2_menu_item, filter_native_context_menu,
    };

    pub(super) fn attach_to_core_webview2(
        core: &ICoreWebView2,
        policy: NativeContextMenuPolicy,
    ) -> windows::core::Result<()> {
        let webview11: ICoreWebView2_11 = core.cast()?;
        let handler = ContextMenuRequestedEventHandler::create(Box::new(move |_sender, args| {
            let Some(args) = args else {
                return Ok(());
            };
            // SAFETY: WebView2 invokes `ContextMenuRequested` on the UI thread with valid COM
            // interface pointers for the duration of the callback.
            unsafe {
                let target_com = args.ContextMenuTarget()?;
                let mut is_editable = BOOL(0);
                let mut has_selection = BOOL(0);
                target_com.IsEditable(&mut is_editable)?;
                target_com.HasSelection(&mut has_selection)?;
                let target = NativeContextMenuTarget {
                    is_editable: is_editable.as_bool(),
                    has_selection: has_selection.as_bool(),
                };

                let items = args.MenuItems()?;
                let mut count = 0u32;
                items.Count(&mut count)?;
                let mut kinds = Vec::with_capacity(count as usize);
                for index in 0..count {
                    let item = items.GetValueAtIndex(index)?;
                    let mut kind = COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND::default();
                    item.Kind(&mut kind)?;
                    let is_separator = kind == COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_SEPARATOR;
                    let mut raw_name = PWSTR::null();
                    item.Name(&mut raw_name)?;
                    let name = take_pwstr(raw_name);
                    kinds.push(classify_webview2_menu_item(is_separator, &name));
                }

                match filter_native_context_menu(policy, target, &kinds) {
                    NativeContextMenuDecision::Suppress => {
                        for index in (0..count).rev() {
                            items.RemoveValueAtIndex(index)?;
                        }
                        args.SetHandled(true)?;
                    }
                    NativeContextMenuDecision::ShowFiltered(keep_indices) => {
                        let keep_set: HashSet<usize> = keep_indices.iter().copied().collect();
                        for index in (0..count).rev() {
                            if !keep_set.contains(&(index as usize)) {
                                items.RemoveValueAtIndex(index)?;
                            }
                        }
                    }
                }
            }
            Ok(())
        }));
        let mut token = 0i64;
        // SAFETY: `webview11` and `handler` are valid UI-thread COM objects.
        unsafe { webview11.add_ContextMenuRequested(&handler, &mut token) }
    }
}

#[cfg(target_os = "linux")]
mod linux_impl {
    use std::collections::HashSet;

    use webkit2gtk::{
        ContextMenuAction, ContextMenuExt, ContextMenuItemExt, HitTestResultExt, WebView,
        WebViewExt,
    };

    use crate::native_context_menu_policy::{
        NativeContextMenuDecision, NativeContextMenuPolicy, NativeContextMenuTarget,
        WebKitGtkStockAction, classify_webkitgtk_menu_action, filter_native_context_menu,
    };

    fn map_stock_action(action: ContextMenuAction) -> WebKitGtkStockAction {
        match action {
            ContextMenuAction::Cut => WebKitGtkStockAction::Cut,
            ContextMenuAction::Copy => WebKitGtkStockAction::Copy,
            ContextMenuAction::Paste => WebKitGtkStockAction::Paste,
            ContextMenuAction::PasteAsPlainText => WebKitGtkStockAction::PasteAsPlainText,
            ContextMenuAction::Delete => WebKitGtkStockAction::Delete,
            ContextMenuAction::SelectAll => WebKitGtkStockAction::SelectAll,
            ContextMenuAction::SpellingGuess => WebKitGtkStockAction::SpellingGuess,
            ContextMenuAction::NoGuessesFound => WebKitGtkStockAction::NoGuessesFound,
            ContextMenuAction::IgnoreSpelling => WebKitGtkStockAction::IgnoreSpelling,
            ContextMenuAction::LearnSpelling => WebKitGtkStockAction::LearnSpelling,
            ContextMenuAction::InputMethods => WebKitGtkStockAction::InputMethods,
            ContextMenuAction::Unicode => WebKitGtkStockAction::Unicode,
            ContextMenuAction::InsertEmoji => WebKitGtkStockAction::InsertEmoji,
            ContextMenuAction::InspectElement => WebKitGtkStockAction::InspectElement,
            ContextMenuAction::GoBack => WebKitGtkStockAction::GoBack,
            ContextMenuAction::GoForward => WebKitGtkStockAction::GoForward,
            ContextMenuAction::Reload => WebKitGtkStockAction::Reload,
            ContextMenuAction::Stop => WebKitGtkStockAction::Stop,
            ContextMenuAction::OpenLink => WebKitGtkStockAction::OpenLink,
            ContextMenuAction::OpenLinkInNewWindow => WebKitGtkStockAction::OpenLinkInNewWindow,
            ContextMenuAction::DownloadLinkToDisk => WebKitGtkStockAction::DownloadLinkToDisk,
            ContextMenuAction::CopyLinkToClipboard => WebKitGtkStockAction::CopyLinkToClipboard,
            ContextMenuAction::OpenImageInNewWindow => WebKitGtkStockAction::OpenImageInNewWindow,
            ContextMenuAction::DownloadImageToDisk => WebKitGtkStockAction::DownloadImageToDisk,
            ContextMenuAction::CopyImageToClipboard => WebKitGtkStockAction::CopyImageToClipboard,
            ContextMenuAction::CopyImageUrlToClipboard => {
                WebKitGtkStockAction::CopyImageUrlToClipboard
            }
            ContextMenuAction::OpenFrameInNewWindow => WebKitGtkStockAction::OpenFrameInNewWindow,
            ContextMenuAction::DownloadVideoToDisk => WebKitGtkStockAction::DownloadVideoToDisk,
            ContextMenuAction::DownloadAudioToDisk => WebKitGtkStockAction::DownloadAudioToDisk,
            ContextMenuAction::OpenVideoInNewWindow => WebKitGtkStockAction::OpenVideoInNewWindow,
            ContextMenuAction::OpenAudioInNewWindow => WebKitGtkStockAction::OpenAudioInNewWindow,
            _ => WebKitGtkStockAction::Other,
        }
    }

    pub(super) fn attach_to_webkit_webview(webview: &WebView, policy: NativeContextMenuPolicy) {
        webview.connect_context_menu(move |_wv, menu, _event, hit_test| {
            let target = NativeContextMenuTarget {
                is_editable: hit_test.context_is_editable(),
                has_selection: hit_test.context_is_selection(),
            };
            let items = menu.items();
            let kinds: Vec<_> = items
                .iter()
                .map(|item| {
                    classify_webkitgtk_menu_action(
                        item.is_separator(),
                        map_stock_action(item.stock_action()),
                    )
                })
                .collect();
            match filter_native_context_menu(policy, target, &kinds) {
                NativeContextMenuDecision::Suppress => {
                    menu.remove_all();
                    true
                }
                NativeContextMenuDecision::ShowFiltered(keep_indices) => {
                    let keep_set: HashSet<usize> = keep_indices.iter().copied().collect();
                    for (index, item) in items.iter().enumerate() {
                        if !keep_set.contains(&index) {
                            menu.remove(item);
                        }
                    }
                    false
                }
            }
        });
    }
}

#[cfg(test)]
mod wiring_tests {
    #[test]
    fn main_window_and_preview_host_both_attach_native_context_menu_policy() {
        let window_src = include_str!("window.rs");
        let preview_host_src = include_str!("preview/host.rs");
        assert!(
            window_src.contains("native_context_menu::attach_to_webview_window"),
            "window.rs must attach native_context_menu policy to the main window"
        );
        assert!(
            preview_host_src.contains("native_context_menu::attach_to_webview"),
            "preview/host.rs must attach native_context_menu policy to preview guest webviews"
        );
    }
}
