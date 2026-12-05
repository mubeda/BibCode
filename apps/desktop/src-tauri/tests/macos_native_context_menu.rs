//! Main-thread macOS integration test for native `WKWebView` context-menu swizzling (#466).
//!
//! Uses `harness = false` so `fn main()` executes on macOS's actual main thread and obtains a real
//! `MainThreadMarker::new()` (never `new_unchecked()`), exercising the real Objective-C
//! `willOpenMenu:withEvent:` swizzle on two real `WKWebView` instances (main and preview guest).
//! Each policy mode (`release` and `dev`) runs in its own child process with the environment
//! variable set before process start, avoiding any `set_var` mutation after WebKit spawns threads.

#[cfg(target_os = "macos")]
fn main() {
    let mut args = std::env::args().skip(1);
    match (args.next().as_deref(), args.next().as_deref()) {
        (Some("--child-mode"), Some("release")) => run_release_assertions(),
        (Some("--child-mode"), Some("dev")) => run_dev_assertions(),
        _ => {
            let exe = std::env::current_exe().expect("resolve current test binary");
            for mode in ["release", "dev"] {
                let status = std::process::Command::new(&exe)
                    .arg("--child-mode")
                    .arg(mode)
                    .env("BIBCODE_NATIVE_CONTEXT_MENU_POLICY", mode)
                    .status()
                    .unwrap_or_else(|err| panic!("failed to run child mode `{mode}`: {err}"));
                assert!(
                    status.success(),
                    "macos_native_context_menu child mode `{mode}` failed with status {status}"
                );
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn run_release_assertions() {
    use objc2::{MainThreadMarker, sel};
    use objc2_app_kit::{NSMenu, NSMenuItem};
    use objc2_foundation::NSString;

    let mtm = MainThreadMarker::new()
        .expect("macos_native_context_menu harness=false binary must run on the macOS main thread");

    let main_webview = make_webview(mtm);
    let preview_webview = make_webview(mtm);
    bibcode_desktop_lib::native_context_menu::install_macos_swizzle_for_wkwebview(&main_webview);
    bibcode_desktop_lib::native_context_menu::install_macos_swizzle_for_wkwebview(&preview_webview);

    // 1. Release policy: blank chrome on main webview is suppressed completely.
    let blank_release = NSMenu::initWithTitle(mtm.alloc(), &NSString::from_str(""));
    blank_release.addItem(&make_item(
        mtm,
        "Reload",
        Some("WKMenuItemIdentifierReload"),
        Some(sel!(forwardContextMenuAction:)),
        12,
    ));
    blank_release.addItem(&NSMenuItem::separatorItem(mtm));
    blank_release.addItem(&make_item(
        mtm,
        "Inspect Element",
        Some("WKMenuItemIdentifierInspectElement"),
        Some(sel!(forwardContextMenuAction:)),
        0,
    ));
    invoke_will_open_menu(&main_webview, &blank_release);
    assert_eq!(
        blank_release.numberOfItems(),
        0,
        "release blank chrome on main WKWebView must suppress all items"
    );

    // 2. Release policy: unselected image/link on preview guest webview is suppressed completely.
    let preview_image = NSMenu::initWithTitle(mtm.alloc(), &NSString::from_str(""));
    preview_image.addItem(&make_item(
        mtm,
        "Copy Image",
        Some("WKMenuItemIdentifierCopyImage"),
        Some(sel!(forwardContextMenuAction:)),
        6,
    ));
    preview_image.addItem(&make_item(
        mtm,
        "Copy Link",
        Some("WKMenuItemIdentifierCopyLink"),
        Some(sel!(forwardContextMenuAction:)),
        3,
    ));
    preview_image.addItem(&make_item(
        mtm,
        "Open Frame in New Window",
        Some("WKMenuItemIdentifierOpenFrameInNewWindow"),
        Some(sel!(forwardContextMenuAction:)),
        7,
    ));
    preview_image.addItem(&make_item(
        mtm,
        "Share",
        Some("WKMenuItemIdentifierShareMenu"),
        None,
        0,
    ));
    preview_image.addItem(&NSMenuItem::separatorItem(mtm));
    preview_image.addItem(&make_item(
        mtm,
        "Inspect Element",
        Some("WKMenuItemIdentifierInspectElement"),
        Some(sel!(forwardContextMenuAction:)),
        0,
    ));
    invoke_will_open_menu(&preview_webview, &preview_image);
    assert_eq!(
        preview_image.numberOfItems(),
        0,
        "release unselected image/link on preview WKWebView must suppress all items including Share"
    );

    // 3. Release policy: localized Spanish editable menu (Cortar/Copiar/Pegar via WebKit tags +
    // Look Up + Share + Reload + Inspect) preserves edit items + Share and strips chrome/Inspect.
    let localized_edit = NSMenu::initWithTitle(mtm.alloc(), &NSString::from_str(""));
    localized_edit.addItem(&make_item(
        mtm,
        "Cortar",
        None,
        Some(sel!(forwardContextMenuAction:)),
        13,
    ));
    localized_edit.addItem(&make_item(
        mtm,
        "Copiar",
        None,
        Some(sel!(forwardContextMenuAction:)),
        8,
    ));
    localized_edit.addItem(&make_item(
        mtm,
        "Pegar",
        None,
        Some(sel!(forwardContextMenuAction:)),
        14,
    ));
    localized_edit.addItem(&NSMenuItem::separatorItem(mtm));
    localized_edit.addItem(&make_item(
        mtm,
        "Consultar \"texto\"",
        Some("WKMenuItemIdentifierLookUp"),
        Some(sel!(forwardContextMenuAction:)),
        22,
    ));
    localized_edit.addItem(&make_item(
        mtm,
        "Compartir",
        Some("WKMenuItemIdentifierShareMenu"),
        None,
        0,
    ));
    localized_edit.addItem(&NSMenuItem::separatorItem(mtm));
    localized_edit.addItem(&make_item(
        mtm,
        "Recargar",
        None,
        Some(sel!(forwardContextMenuAction:)),
        12,
    ));
    localized_edit.addItem(&make_item(
        mtm,
        "Inspeccionar elemento",
        Some("WKMenuItemIdentifierInspectElement"),
        Some(sel!(forwardContextMenuAction:)),
        0,
    ));
    invoke_will_open_menu(&main_webview, &localized_edit);
    assert_eq!(
        menu_titles(&localized_edit),
        vec![
            "Cortar",
            "Copiar",
            "Pegar",
            "---",
            "Consultar \"texto\"",
            "Compartir",
        ]
    );
}

#[cfg(target_os = "macos")]
fn run_dev_assertions() {
    use objc2::{MainThreadMarker, sel};
    use objc2_app_kit::{NSMenu, NSMenuItem};
    use objc2_foundation::NSString;

    let mtm = MainThreadMarker::new()
        .expect("macos_native_context_menu harness=false binary must run on the macOS main thread");

    let preview_webview = make_webview(mtm);
    bibcode_desktop_lib::native_context_menu::install_macos_swizzle_for_wkwebview(&preview_webview);

    let blank_dev = NSMenu::initWithTitle(mtm.alloc(), &NSString::from_str(""));
    blank_dev.addItem(&make_item(
        mtm,
        "Reload",
        Some("WKMenuItemIdentifierReload"),
        Some(sel!(forwardContextMenuAction:)),
        12,
    ));
    blank_dev.addItem(&NSMenuItem::separatorItem(mtm));
    blank_dev.addItem(&make_item(
        mtm,
        "Inspect Element",
        Some("WKMenuItemIdentifierInspectElement"),
        Some(sel!(forwardContextMenuAction:)),
        0,
    ));
    invoke_will_open_menu(&preview_webview, &blank_dev);

    // Debug / desktop-e2e builds honor BIBCODE_NATIVE_CONTEXT_MENU_POLICY=dev and retain Inspect.
    // Shipped release builds ignore the env var and suppress Inspect completely.
    if cfg!(any(debug_assertions, feature = "desktop-e2e")) {
        assert_eq!(menu_titles(&blank_dev), vec!["Inspect Element"]);
    } else {
        assert_eq!(
            blank_dev.numberOfItems(),
            0,
            "release build must ignore BIBCODE_NATIVE_CONTEXT_MENU_POLICY=dev and suppress Inspect"
        );
    }
}

#[cfg(target_os = "macos")]
fn make_webview(mtm: objc2::MainThreadMarker) -> objc2::rc::Retained<objc2_web_kit::WKWebView> {
    use objc2_foundation::{NSPoint, NSRect, NSSize};
    use objc2_web_kit::{WKWebView, WKWebViewConfiguration};

    let frame = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(320.0, 240.0));
    // SAFETY: Called on the verified macOS main thread with valid frame and configuration.
    unsafe {
        let config = WKWebViewConfiguration::new(mtm);
        WKWebView::initWithFrame_configuration(mtm.alloc(), frame, &config)
    }
}

#[cfg(target_os = "macos")]
fn make_item(
    mtm: objc2::MainThreadMarker,
    title: &str,
    identifier: Option<&str>,
    action: Option<objc2::runtime::Sel>,
    tag: isize,
) -> objc2::rc::Retained<objc2_app_kit::NSMenuItem> {
    use objc2_app_kit::{NSMenuItem, NSUserInterfaceItemIdentification};
    use objc2_foundation::NSString;

    let title_ns = NSString::from_str(title);
    let key_eq = NSString::from_str("");
    // SAFETY: Called on the verified macOS main thread.
    let item = unsafe {
        NSMenuItem::initWithTitle_action_keyEquivalent(mtm.alloc(), &title_ns, action, &key_eq)
    };
    item.setTag(tag);
    if let Some(id) = identifier {
        let id_ns = NSString::from_str(id);
        item.setIdentifier(Some(&id_ns));
    }
    item
}

#[cfg(target_os = "macos")]
fn menu_titles(menu: &objc2_app_kit::NSMenu) -> Vec<String> {
    (0..menu.numberOfItems())
        .filter_map(|idx| menu.itemAtIndex(idx))
        .map(|item| {
            if item.isSeparatorItem() {
                "---".to_owned()
            } else {
                item.title().to_string()
            }
        })
        .collect()
}

#[cfg(target_os = "macos")]
fn invoke_will_open_menu(webview: &objc2_web_kit::WKWebView, menu: &objc2_app_kit::NSMenu) {
    use objc2::msg_send;
    use objc2_app_kit::NSEvent;

    // SAFETY: `willOpenMenu:withEvent:` is an `NSView` method implemented by `WKWebView` and
    // swizzled by `install_macos_swizzle_for_wkwebview`; passing a null event pointer is safe
    // because neither WebKit's default implementation nor our swizzle dereferences it on a
    // detached menu.
    unsafe {
        let _: () = msg_send![webview, willOpenMenu: menu, withEvent: std::ptr::null::<NSEvent>()];
    }
}

#[cfg(not(target_os = "macos"))]
fn main() {}
