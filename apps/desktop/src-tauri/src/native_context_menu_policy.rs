//! Shared pure policy and platform item classifiers for native desktop webview context menus (#466).
//!
//! All decision logic lives here (compiled and unit-tested on every OS) so Windows WebView2,
//! Linux WebKitGTK, and macOS WKWebView adapters share one source of truth for release/dev
//! suppression, edit/selection retention, and separator collapsing.

/// Build-time / runtime policy controlling whether native developer Inspect items are kept.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct NativeContextMenuPolicy {
    pub(crate) allow_inspect: bool,
}

impl NativeContextMenuPolicy {
    pub(crate) const fn release() -> Self {
        Self {
            allow_inspect: false,
        }
    }

    #[cfg(any(debug_assertions, test, feature = "desktop-e2e"))]
    pub(crate) const fn dev() -> Self {
        Self {
            allow_inspect: true,
        }
    }

    /// Resolves the active policy for the current build.
    ///
    /// Shipped release builds (`!debug_assertions && !test && !desktop-e2e`) unconditionally
    /// enforce `allow_inspect: false` so an environment variable cannot re-enable Inspect in
    /// production. Debug, unit-test, and `desktop-e2e` builds honor an optional
    /// `BIBCODE_NATIVE_CONTEXT_MENU_POLICY` (`release` | `dev`) override for release-like testing.
    pub(crate) fn for_current_build() -> Self {
        #[cfg(any(debug_assertions, test, feature = "desktop-e2e"))]
        {
            Self::from_override(
                std::env::var("BIBCODE_NATIVE_CONTEXT_MENU_POLICY")
                    .ok()
                    .as_deref(),
                cfg!(debug_assertions),
            )
        }
        #[cfg(not(any(debug_assertions, test, feature = "desktop-e2e")))]
        {
            Self::release()
        }
    }

    #[cfg(any(debug_assertions, test, feature = "desktop-e2e"))]
    pub(crate) fn from_override(override_value: Option<&str>, default_allow_inspect: bool) -> Self {
        match override_value.map(str::trim) {
            Some(value) if value.eq_ignore_ascii_case("release") => Self::release(),
            Some(value) if value.eq_ignore_ascii_case("dev") => Self::dev(),
            _ => Self {
                allow_inspect: default_allow_inspect,
            },
        }
    }
}

/// Target surface metadata reported by the webview engine (or inferred on macOS from menu items).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct NativeContextMenuTarget {
    pub(crate) is_editable: bool,
    pub(crate) has_selection: bool,
}

impl NativeContextMenuTarget {
    pub(crate) const fn allows_text_edit_menu(self) -> bool {
        self.is_editable || self.has_selection
    }
}

/// Semantic category of a single native context-menu item before build policy is applied.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum NativeMenuItemKind {
    /// Positive text-edit or text-selection action (Cut, Copy, Paste, Select All, Spell Check,
    /// Look Up, Translate, Writing Tools, etc.).
    Edit,
    /// Developer Inspector action (`inspectElement` / `InspectElement` /
    /// `WKMenuItemIdentifierInspectElement`). Kept when `policy.allow_inspect == true`, stripped
    /// in release.
    Inspect,
    /// Browser chrome, navigation, link, image, media, or frame action that must never appear in
    /// the desktop shell's native context menus.
    BrowserChrome,
    /// Visual separator between groups.
    Separator,
    /// Secondary platform action (e.g. macOS `WKMenuItemIdentifierShareMenu`) kept only when
    /// paired with positive `Edit` evidence on an editable or text-selection target.
    Other,
}

/// Result of applying [`filter_native_context_menu`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum NativeContextMenuDecision {
    /// Suppress the native menu completely (nothing survives).
    Suppress,
    /// Show the native menu keeping only the listed 0-based item indices (with leading, trailing,
    /// and consecutive separators already collapsed).
    ShowFiltered(Vec<usize>),
}

/// Applies the shared release/dev policy to a classified list of native context-menu items.
pub(crate) fn filter_native_context_menu(
    policy: NativeContextMenuPolicy,
    target: NativeContextMenuTarget,
    items: &[NativeMenuItemKind],
) -> NativeContextMenuDecision {
    if !policy.allow_inspect && !target.allows_text_edit_menu() {
        return NativeContextMenuDecision::Suppress;
    }

    let has_positive_edit_evidence =
        target.allows_text_edit_menu() && items.contains(&NativeMenuItemKind::Edit);

    let mut kept_indices = Vec::with_capacity(items.len());
    let mut non_separator_count = 0usize;
    let mut pending_separator: Option<usize> = None;

    for (index, kind) in items.iter().copied().enumerate() {
        match kind {
            NativeMenuItemKind::Separator => {
                if non_separator_count > 0 {
                    pending_separator = Some(index);
                }
            }
            NativeMenuItemKind::Edit if target.allows_text_edit_menu() => {
                if let Some(sep_index) = pending_separator.take() {
                    kept_indices.push(sep_index);
                }
                kept_indices.push(index);
                non_separator_count += 1;
            }
            NativeMenuItemKind::Inspect if policy.allow_inspect => {
                if let Some(sep_index) = pending_separator.take() {
                    kept_indices.push(sep_index);
                }
                kept_indices.push(index);
                non_separator_count += 1;
            }
            NativeMenuItemKind::Other if has_positive_edit_evidence => {
                if let Some(sep_index) = pending_separator.take() {
                    kept_indices.push(sep_index);
                }
                kept_indices.push(index);
                non_separator_count += 1;
            }
            NativeMenuItemKind::Edit
            | NativeMenuItemKind::Inspect
            | NativeMenuItemKind::BrowserChrome
            | NativeMenuItemKind::Other => {}
        }
    }

    if non_separator_count == 0 {
        NativeContextMenuDecision::Suppress
    } else {
        NativeContextMenuDecision::ShowFiltered(kept_indices)
    }
}

/// Classifies a Windows WebView2 `ICoreWebView2ContextMenuItem` by kind and exact camelCase `Name`.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) fn classify_webview2_menu_item(is_separator: bool, name: &str) -> NativeMenuItemKind {
    if is_separator {
        return NativeMenuItemKind::Separator;
    }
    match name {
        "undo" | "redo" | "cut" | "copy" | "paste" | "pasteAndMatchStyle" | "selectAll"
        | "spellCheck" | "emoji" | "writingAssistance" => NativeMenuItemKind::Edit,
        "inspectElement" => NativeMenuItemKind::Inspect,
        "back"
        | "forward"
        | "reload"
        | "saveAs"
        | "print"
        | "share"
        | "webCapture"
        | "saveImageAs"
        | "viewSource"
        | "openLinkInNewWindow"
        | "saveLinkAs"
        | "createQrCode"
        | "readAloud"
        | "translate" => NativeMenuItemKind::BrowserChrome,
        // Fail closed for unrecognized WebView2 chrome commands so future browser chrome items
        // cannot leak into release menus.
        _ => NativeMenuItemKind::BrowserChrome,
    }
}

/// Platform-independent mirror of real `webkit2gtk::ContextMenuAction` stock variants.
/// Note: WebKitGTK has NO `Undo` or `Redo` stock context-menu variants.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum WebKitGtkStockAction {
    Cut,
    Copy,
    Paste,
    PasteAsPlainText,
    Delete,
    SelectAll,
    SpellingGuess,
    NoGuessesFound,
    IgnoreSpelling,
    LearnSpelling,
    InputMethods,
    Unicode,
    InsertEmoji,
    InspectElement,
    GoBack,
    GoForward,
    Reload,
    Stop,
    OpenLink,
    OpenLinkInNewWindow,
    DownloadLinkToDisk,
    CopyLinkToClipboard,
    OpenImageInNewWindow,
    DownloadImageToDisk,
    CopyImageToClipboard,
    CopyImageUrlToClipboard,
    OpenFrameInNewWindow,
    DownloadVideoToDisk,
    DownloadAudioToDisk,
    OpenVideoInNewWindow,
    OpenAudioInNewWindow,
    Other,
}

/// Classifies a Linux WebKitGTK context-menu item strictly from its separator flag and real
/// `ContextMenuAction` stock variant.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn classify_webkitgtk_menu_action(
    is_separator: bool,
    action: WebKitGtkStockAction,
) -> NativeMenuItemKind {
    if is_separator {
        return NativeMenuItemKind::Separator;
    }
    match action {
        WebKitGtkStockAction::Cut
        | WebKitGtkStockAction::Copy
        | WebKitGtkStockAction::Paste
        | WebKitGtkStockAction::PasteAsPlainText
        | WebKitGtkStockAction::Delete
        | WebKitGtkStockAction::SelectAll
        | WebKitGtkStockAction::SpellingGuess
        | WebKitGtkStockAction::NoGuessesFound
        | WebKitGtkStockAction::IgnoreSpelling
        | WebKitGtkStockAction::LearnSpelling
        | WebKitGtkStockAction::InputMethods
        | WebKitGtkStockAction::Unicode
        | WebKitGtkStockAction::InsertEmoji => NativeMenuItemKind::Edit,
        WebKitGtkStockAction::InspectElement => NativeMenuItemKind::Inspect,
        WebKitGtkStockAction::GoBack
        | WebKitGtkStockAction::GoForward
        | WebKitGtkStockAction::Reload
        | WebKitGtkStockAction::Stop
        | WebKitGtkStockAction::OpenLink
        | WebKitGtkStockAction::OpenLinkInNewWindow
        | WebKitGtkStockAction::DownloadLinkToDisk
        | WebKitGtkStockAction::CopyLinkToClipboard
        | WebKitGtkStockAction::OpenImageInNewWindow
        | WebKitGtkStockAction::DownloadImageToDisk
        | WebKitGtkStockAction::CopyImageToClipboard
        | WebKitGtkStockAction::CopyImageUrlToClipboard
        | WebKitGtkStockAction::OpenFrameInNewWindow
        | WebKitGtkStockAction::DownloadVideoToDisk
        | WebKitGtkStockAction::DownloadAudioToDisk
        | WebKitGtkStockAction::OpenVideoInNewWindow
        | WebKitGtkStockAction::OpenAudioInNewWindow
        | WebKitGtkStockAction::Other => NativeMenuItemKind::BrowserChrome,
    }
}

/// WebKit ABI-stable `WebMenuItemTag` integer values from Apple's macOS SDK `WebUIDelegate.h`.
/// `WebContextMenuProxyMac` assigns these tags to `forwardContextMenuAction:` menu items so
/// localized titles (e.g. Spanish `Cortar` / `Copiar` / `Pegar`) classify identically across
/// locales even when `identifier` is unset or auto-generated (`_NS:*`).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn classify_macos_webkit_tag(tag: isize) -> Option<NativeMenuItemKind> {
    match tag {
        // WebMenuItemTagCopy (8), Cut (13), Paste (14), SpellingGuess (15), NoGuessesFound (16),
        // IgnoreSpelling (17), LearnSpelling (18), SearchWeb (21), LookUpInDictionary (22).
        8 | 13..=18 | 21 | 22 => Some(NativeMenuItemKind::Edit),
        // WebMenuItemTagOpenLinkInNewWindow (1)..=OpenFrameInNewWindow (7),
        // GoBack (9), GoForward (10), Stop (11), Reload (12).
        1..=7 | 9..=12 => Some(NativeMenuItemKind::BrowserChrome),
        _ => None,
    }
}

/// Classifies a macOS `WKWebView` `NSMenuItem` BEFORE build policy is applied.
///
/// WebKit's `WebContextMenuProxyMac` wires standard menu items through `forwardContextMenuAction:`
/// and can leave `identifier` `nil` (auto-generated `_NS:*`) on tag-mapped edit items (`Cut`,
/// `Copy`, `Paste`). Exact `WKMenuItemIdentifier*` spellings are checked first, followed by
/// WebKit's locale-independent `tag` on `forwardContextMenuAction:` items, then AppKit selectors
/// (`selectAll:`, `pasteAndMatchStyle:`, etc.) and normalized title fallbacks.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn classify_macos_menu_item(
    is_separator: bool,
    identifier: Option<&str>,
    action_selector: Option<&str>,
    tag: isize,
    title: &str,
) -> NativeMenuItemKind {
    if is_separator {
        return NativeMenuItemKind::Separator;
    }

    // AppKit auto-generates synthetic `_NS:<n>` identifiers for `NSMenuItem`s that have no
    // explicit identifier. Only trust actual `WKMenuItemIdentifier*` identifiers here; fall
    // through to WebKit tag / selector / title classification otherwise.
    if let Some(id) = identifier.filter(|value| value.starts_with("WKMenuItemIdentifier")) {
        return match id {
            "WKMenuItemIdentifierInspectElement" => NativeMenuItemKind::Inspect,
            "WKMenuItemIdentifierCopy"
            | "WKMenuItemIdentifierCut"
            | "WKMenuItemIdentifierPaste"
            | "WKMenuItemIdentifierPasteAndMatchStyle"
            | "WKMenuItemIdentifierSelectAll"
            | "WKMenuItemIdentifierLookUp"
            | "WKMenuItemIdentifierSearchWeb"
            | "WKMenuItemIdentifierTranslate"
            | "WKMenuItemIdentifierSpellingMenu"
            | "WKMenuItemIdentifierSubstitutionsMenu"
            | "WKMenuItemIdentifierTransformationsMenu"
            | "WKMenuItemIdentifierSpeechMenu"
            | "WKMenuItemIdentifierWritingTools"
            | "WKMenuItemIdentifierProofread"
            | "WKMenuItemIdentifierRewrite"
            | "WKMenuItemIdentifierSummarize" => NativeMenuItemKind::Edit,
            "WKMenuItemIdentifierShareMenu" => NativeMenuItemKind::Other,
            "WKMenuItemIdentifierReload"
            | "WKMenuItemIdentifierGoBack"
            | "WKMenuItemIdentifierGoForward"
            | "WKMenuItemIdentifierOpenLink"
            | "WKMenuItemIdentifierOpenLinkInNewWindow"
            | "WKMenuItemIdentifierDownloadLinkedFile"
            | "WKMenuItemIdentifierDownloadImage"
            | "WKMenuItemIdentifierDownloadMedia"
            | "WKMenuItemIdentifierOpenImageInNewWindow"
            | "WKMenuItemIdentifierOpenMediaInNewWindow"
            | "WKMenuItemIdentifierCopyImage"
            | "WKMenuItemIdentifierCopyLink"
            | "WKMenuItemIdentifierOpenFrameInNewWindow"
            | "WKMenuItemIdentifierCopyImageUrl"
            | "WKMenuItemIdentifierCopyMediaLink" => NativeMenuItemKind::BrowserChrome,
            // Never treat unrecognized WKMenuItemIdentifier values as Edit.
            _ => NativeMenuItemKind::BrowserChrome,
        };
    }

    if identifier == Some("__NSTextViewContextSubmenuIdentifierWritingTools") {
        return NativeMenuItemKind::Edit;
    }

    // Locale-independent WebKit action tag for identifier-less `forwardContextMenuAction:` items.
    if action_selector == Some("forwardContextMenuAction:")
        && let Some(kind) = classify_macos_webkit_tag(tag)
    {
        return kind;
    }

    // Fallback path when WebKit leaves `NSMenuItem.identifier` nil:
    // check AppKit selectors first, then exact standard item titles.
    if let Some(sel) = action_selector {
        match sel {
            "reload:" | "reloadFromOrigin:" | "goBack:" | "goForward:" | "stopLoading:" => {
                return NativeMenuItemKind::BrowserChrome;
            }
            "undo:"
            | "redo:"
            | "cut:"
            | "copy:"
            | "paste:"
            | "pasteAsPlainText:"
            | "pasteAndMatchStyle:"
            | "delete:"
            | "selectAll:"
            | "checkSpelling:"
            | "showGuessPanel:"
            | "orderFrontSubstitutionsPanel:"
            | "uppercaseWord:"
            | "lowercaseWord:"
            | "capitalizeWord:"
            | "startSpeaking:"
            | "stopSpeaking:" => {
                return NativeMenuItemKind::Edit;
            }
            _ => {}
        }
    }

    let normalized = title.trim();
    if normalized.eq_ignore_ascii_case("Inspect Element")
        || normalized.eq_ignore_ascii_case("Inspect")
    {
        return NativeMenuItemKind::Inspect;
    }
    if normalized.eq_ignore_ascii_case("Reload")
        || normalized.eq_ignore_ascii_case("Back")
        || normalized.eq_ignore_ascii_case("Forward")
        || normalized.eq_ignore_ascii_case("Copy Image")
        || normalized.eq_ignore_ascii_case("Copy Link")
        || normalized.eq_ignore_ascii_case("Copy Link with Highlight")
        || normalized.eq_ignore_ascii_case("Open Link")
        || normalized.eq_ignore_ascii_case("Open Link in New Window")
        || normalized.eq_ignore_ascii_case("Open Image in New Window")
        || normalized.eq_ignore_ascii_case("Open Frame in New Window")
        || normalized.eq_ignore_ascii_case("Download Linked File")
        || normalized.eq_ignore_ascii_case("Download Image")
        || normalized.eq_ignore_ascii_case("Save Image As...")
        || normalized.eq_ignore_ascii_case("Save Image As\u{2026}")
    {
        return NativeMenuItemKind::BrowserChrome;
    }
    if normalized.eq_ignore_ascii_case("Undo")
        || normalized.eq_ignore_ascii_case("Redo")
        || normalized.eq_ignore_ascii_case("Cut")
        || normalized.eq_ignore_ascii_case("Copy")
        || normalized.eq_ignore_ascii_case("Paste")
        || normalized.eq_ignore_ascii_case("Paste and Match Style")
        || normalized.eq_ignore_ascii_case("Delete")
        || normalized.eq_ignore_ascii_case("Select All")
        || normalized.eq_ignore_ascii_case("Spelling and Grammar")
        || normalized.eq_ignore_ascii_case("Substitutions")
        || normalized.eq_ignore_ascii_case("Transformations")
        || normalized.eq_ignore_ascii_case("Speech")
        || normalized.eq_ignore_ascii_case("Writing Tools")
        || normalized.eq_ignore_ascii_case("Translate")
        || normalized.starts_with("Look Up")
        || normalized.starts_with("Search with ")
    {
        return NativeMenuItemKind::Edit;
    }
    if normalized.eq_ignore_ascii_case("Share") {
        return NativeMenuItemKind::Other;
    }

    NativeMenuItemKind::BrowserChrome
}

/// Derives positive edit/selection target flags for macOS `WKWebView`, where AppKit passes the
/// populated `NSMenu` without a separate `ContextMenuTarget` struct.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn infer_macos_target_from_items(
    items: &[NativeMenuItemKind],
) -> NativeContextMenuTarget {
    let has_edit = items.contains(&NativeMenuItemKind::Edit);
    NativeContextMenuTarget {
        is_editable: has_edit,
        has_selection: has_edit,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn policy_override_controls_allow_inspect_deterministically() {
        assert!(!NativeContextMenuPolicy::from_override(Some("release"), true).allow_inspect);
        assert!(NativeContextMenuPolicy::from_override(Some("dev"), false).allow_inspect);
        assert!(NativeContextMenuPolicy::from_override(Some("  DEV "), false).allow_inspect);
        assert!(!NativeContextMenuPolicy::from_override(None, false).allow_inspect);
        assert!(NativeContextMenuPolicy::from_override(None, true).allow_inspect);
    }

    #[test]
    fn release_blank_chrome_suppresses_entire_menu() {
        let items = [
            NativeMenuItemKind::BrowserChrome,
            NativeMenuItemKind::BrowserChrome,
            NativeMenuItemKind::Separator,
            NativeMenuItemKind::Inspect,
        ];
        assert_eq!(
            filter_native_context_menu(
                NativeContextMenuPolicy::release(),
                NativeContextMenuTarget {
                    is_editable: false,
                    has_selection: false,
                },
                &items,
            ),
            NativeContextMenuDecision::Suppress
        );
    }

    #[test]
    fn release_editable_or_selection_keeps_edit_strips_chrome_and_inspect_and_collapses_separators()
    {
        let items = [
            NativeMenuItemKind::Separator,     // 0 leading -> drop
            NativeMenuItemKind::BrowserChrome, // 1 drop
            NativeMenuItemKind::Edit,          // 2 keep
            NativeMenuItemKind::Separator,     // 3 collapse with 4 -> keep 4
            NativeMenuItemKind::Separator,     // 4 keep
            NativeMenuItemKind::Edit,          // 5 keep
            NativeMenuItemKind::Separator,     // 6 dangling before stripped tail -> drop
            NativeMenuItemKind::BrowserChrome, // 7 drop
            NativeMenuItemKind::Inspect,       // 8 drop in release
            NativeMenuItemKind::Separator,     // 9 trailing -> drop
        ];
        assert_eq!(
            filter_native_context_menu(
                NativeContextMenuPolicy::release(),
                NativeContextMenuTarget {
                    is_editable: true,
                    has_selection: false,
                },
                &items,
            ),
            NativeContextMenuDecision::ShowFiltered(vec![2, 4, 5])
        );
    }

    #[test]
    fn dev_policy_preserves_inspect_on_blank_chrome_and_editable_surfaces() {
        let blank_items = [
            NativeMenuItemKind::BrowserChrome,
            NativeMenuItemKind::Separator,
            NativeMenuItemKind::Inspect,
        ];
        assert_eq!(
            filter_native_context_menu(
                NativeContextMenuPolicy::dev(),
                NativeContextMenuTarget {
                    is_editable: false,
                    has_selection: false,
                },
                &blank_items,
            ),
            NativeContextMenuDecision::ShowFiltered(vec![2])
        );

        let edit_items = [
            NativeMenuItemKind::Edit,
            NativeMenuItemKind::Separator,
            NativeMenuItemKind::BrowserChrome,
            NativeMenuItemKind::Separator,
            NativeMenuItemKind::Inspect,
        ];
        assert_eq!(
            filter_native_context_menu(
                NativeContextMenuPolicy::dev(),
                NativeContextMenuTarget {
                    is_editable: true,
                    has_selection: true,
                },
                &edit_items,
            ),
            NativeContextMenuDecision::ShowFiltered(vec![0, 3, 4])
        );
    }

    #[test]
    fn webview2_classifier_matches_exact_camelcase_names() {
        assert_eq!(
            classify_webview2_menu_item(true, ""),
            NativeMenuItemKind::Separator
        );
        for edit in [
            "undo",
            "redo",
            "cut",
            "copy",
            "paste",
            "pasteAndMatchStyle",
            "selectAll",
            "spellCheck",
            "emoji",
            "writingAssistance",
        ] {
            assert_eq!(
                classify_webview2_menu_item(false, edit),
                NativeMenuItemKind::Edit,
                "expected Edit for WebView2 item `{edit}`"
            );
        }
        // Lowercase `spellcheck` is NOT WebView2's exact name and must fail closed.
        assert_eq!(
            classify_webview2_menu_item(false, "spellcheck"),
            NativeMenuItemKind::BrowserChrome
        );
        assert_eq!(
            classify_webview2_menu_item(false, "inspectElement"),
            NativeMenuItemKind::Inspect
        );
        for chrome in [
            "back",
            "forward",
            "reload",
            "saveAs",
            "print",
            "share",
            "webCapture",
            "saveImageAs",
            "viewSource",
            "openLinkInNewWindow",
            "saveLinkAs",
            "createQrCode",
            "readAloud",
            "translate",
            "unknownFutureChromeCommand",
        ] {
            assert_eq!(
                classify_webview2_menu_item(false, chrome),
                NativeMenuItemKind::BrowserChrome,
                "expected BrowserChrome for WebView2 item `{chrome}`"
            );
        }
    }

    #[test]
    fn webkitgtk_classifier_covers_real_stock_actions() {
        assert_eq!(
            classify_webkitgtk_menu_action(true, WebKitGtkStockAction::Other),
            NativeMenuItemKind::Separator
        );
        for edit in [
            WebKitGtkStockAction::Cut,
            WebKitGtkStockAction::Copy,
            WebKitGtkStockAction::Paste,
            WebKitGtkStockAction::PasteAsPlainText,
            WebKitGtkStockAction::Delete,
            WebKitGtkStockAction::SelectAll,
            WebKitGtkStockAction::SpellingGuess,
            WebKitGtkStockAction::NoGuessesFound,
            WebKitGtkStockAction::IgnoreSpelling,
            WebKitGtkStockAction::LearnSpelling,
            WebKitGtkStockAction::InputMethods,
            WebKitGtkStockAction::Unicode,
            WebKitGtkStockAction::InsertEmoji,
        ] {
            assert_eq!(
                classify_webkitgtk_menu_action(false, edit),
                NativeMenuItemKind::Edit
            );
        }
        assert_eq!(
            classify_webkitgtk_menu_action(false, WebKitGtkStockAction::InspectElement),
            NativeMenuItemKind::Inspect
        );
        for chrome in [
            WebKitGtkStockAction::GoBack,
            WebKitGtkStockAction::GoForward,
            WebKitGtkStockAction::Reload,
            WebKitGtkStockAction::Stop,
            WebKitGtkStockAction::OpenLink,
            WebKitGtkStockAction::OpenLinkInNewWindow,
            WebKitGtkStockAction::DownloadLinkToDisk,
            WebKitGtkStockAction::CopyLinkToClipboard,
            WebKitGtkStockAction::OpenImageInNewWindow,
            WebKitGtkStockAction::DownloadImageToDisk,
            WebKitGtkStockAction::CopyImageToClipboard,
            WebKitGtkStockAction::CopyImageUrlToClipboard,
            WebKitGtkStockAction::OpenFrameInNewWindow,
            WebKitGtkStockAction::DownloadVideoToDisk,
            WebKitGtkStockAction::DownloadAudioToDisk,
            WebKitGtkStockAction::OpenVideoInNewWindow,
            WebKitGtkStockAction::OpenAudioInNewWindow,
            WebKitGtkStockAction::Other,
        ] {
            assert_eq!(
                classify_webkitgtk_menu_action(false, chrome),
                NativeMenuItemKind::BrowserChrome
            );
        }
    }

    #[test]
    fn macos_classifier_honors_exact_webkit_identifiers_nil_fallbacks_and_positive_edit_evidence() {
        assert_eq!(
            classify_macos_menu_item(true, None, None, 0, ""),
            NativeMenuItemKind::Separator
        );
        // Exact capital-U LookUp identifier and InspectElement kept distinct for policy.
        assert_eq!(
            classify_macos_menu_item(
                false,
                Some("WKMenuItemIdentifierLookUp"),
                Some("forwardContextMenuAction:"),
                22,
                "Look Up \"hello\""
            ),
            NativeMenuItemKind::Edit
        );
        assert_eq!(
            classify_macos_menu_item(
                false,
                Some("WKMenuItemIdentifierInspectElement"),
                Some("forwardContextMenuAction:"),
                0,
                "Inspect Element"
            ),
            NativeMenuItemKind::Inspect
        );
        // Browser/image/link/frame denylist must never classify as Edit.
        for chrome_id in [
            "WKMenuItemIdentifierReload",
            "WKMenuItemIdentifierGoBack",
            "WKMenuItemIdentifierGoForward",
            "WKMenuItemIdentifierOpenLink",
            "WKMenuItemIdentifierOpenLinkInNewWindow",
            "WKMenuItemIdentifierDownloadLinkedFile",
            "WKMenuItemIdentifierDownloadImage",
            "WKMenuItemIdentifierDownloadMedia",
            "WKMenuItemIdentifierOpenImageInNewWindow",
            "WKMenuItemIdentifierOpenMediaInNewWindow",
            "WKMenuItemIdentifierCopyImage",
            "WKMenuItemIdentifierCopyLink",
            "WKMenuItemIdentifierOpenFrameInNewWindow",
            "WKMenuItemIdentifierCopyImageUrl",
            "WKMenuItemIdentifierCopyMediaLink",
            "WKMenuItemIdentifierUnknownFutureChrome",
        ] {
            assert_eq!(
                classify_macos_menu_item(
                    false,
                    Some(chrome_id),
                    Some("forwardContextMenuAction:"),
                    0,
                    "Item"
                ),
                NativeMenuItemKind::BrowserChrome,
                "expected BrowserChrome for `{chrome_id}`"
            );
        }
        // Nil or AppKit auto-generated `_NS:*` identifier with forwardContextMenuAction: still
        // recognizes ordinary edit items — including localized Spanish titles via WebKit tags.
        assert_eq!(
            classify_macos_menu_item(false, None, Some("forwardContextMenuAction:"), 8, "Copy"),
            NativeMenuItemKind::Edit
        );
        assert_eq!(
            classify_macos_menu_item(
                false,
                Some("_NS:42"),
                Some("forwardContextMenuAction:"),
                13,
                "Cortar"
            ),
            NativeMenuItemKind::Edit
        );
        assert_eq!(
            classify_macos_menu_item(false, None, Some("forwardContextMenuAction:"), 8, "Copiar"),
            NativeMenuItemKind::Edit
        );
        assert_eq!(
            classify_macos_menu_item(false, None, Some("forwardContextMenuAction:"), 14, "Pegar"),
            NativeMenuItemKind::Edit
        );
        assert_eq!(
            classify_macos_menu_item(
                false,
                None,
                Some("forwardContextMenuAction:"),
                12,
                "Recargar"
            ),
            NativeMenuItemKind::BrowserChrome
        );
        assert_eq!(
            classify_macos_menu_item(
                false,
                None,
                Some("forwardContextMenuAction:"),
                0,
                "Select All"
            ),
            NativeMenuItemKind::Edit
        );
        assert_eq!(
            classify_macos_menu_item(false, None, Some("cut:"), 0, "Cut"),
            NativeMenuItemKind::Edit
        );
        // AppKit Writing Tools submenu & WebKit top-level Proofread/Rewrite/Summarize items stay
        // classified as Edit regardless of UI locale.
        assert_eq!(
            classify_macos_menu_item(
                false,
                Some("__NSTextViewContextSubmenuIdentifierWritingTools"),
                Some("submenuAction:"),
                0,
                "Herramientas de escritura"
            ),
            NativeMenuItemKind::Edit
        );
        for wt_id in [
            "WKMenuItemIdentifierProofread",
            "WKMenuItemIdentifierRewrite",
            "WKMenuItemIdentifierSummarize",
        ] {
            assert_eq!(
                classify_macos_menu_item(
                    false,
                    Some(wt_id),
                    Some("forwardContextMenuAction:"),
                    0,
                    "Item"
                ),
                NativeMenuItemKind::Edit
            );
        }

        // Release preview guest image/link without text selection (only chrome + Share + Inspect)
        // has NO positive Edit evidence -> MUST Suppress in release, keep Inspect only in dev.
        let unselected_image_menu = vec![
            classify_macos_menu_item(
                false,
                Some("WKMenuItemIdentifierOpenImageInNewWindow"),
                Some("forwardContextMenuAction:"),
                4,
                "Open Image in New Window",
            ),
            classify_macos_menu_item(
                false,
                Some("WKMenuItemIdentifierCopyImage"),
                Some("forwardContextMenuAction:"),
                6,
                "Copy Image",
            ),
            classify_macos_menu_item(
                false,
                Some("WKMenuItemIdentifierCopyLink"),
                Some("forwardContextMenuAction:"),
                3,
                "Copy Link",
            ),
            classify_macos_menu_item(
                false,
                Some("WKMenuItemIdentifierShareMenu"),
                None,
                0,
                "Share",
            ),
            NativeMenuItemKind::Separator,
            classify_macos_menu_item(
                false,
                Some("WKMenuItemIdentifierInspectElement"),
                Some("forwardContextMenuAction:"),
                0,
                "Inspect Element",
            ),
        ];
        let image_target = infer_macos_target_from_items(&unselected_image_menu);
        assert!(!image_target.allows_text_edit_menu());
        assert_eq!(
            filter_native_context_menu(
                NativeContextMenuPolicy::release(),
                image_target,
                &unselected_image_menu,
            ),
            NativeContextMenuDecision::Suppress
        );
        assert_eq!(
            filter_native_context_menu(
                NativeContextMenuPolicy::dev(),
                image_target,
                &unselected_image_menu,
            ),
            NativeContextMenuDecision::ShowFiltered(vec![5])
        );

        // Selected text with Look Up + Copy + Share + Inspect keeps Look Up, Copy, Share in
        // release (stripping Inspect and dangling separator).
        let selected_text_menu = vec![
            classify_macos_menu_item(
                false,
                Some("WKMenuItemIdentifierLookUp"),
                Some("forwardContextMenuAction:"),
                22,
                "Look Up",
            ),
            classify_macos_menu_item(
                false,
                Some("WKMenuItemIdentifierCopy"),
                Some("forwardContextMenuAction:"),
                8,
                "Copy",
            ),
            NativeMenuItemKind::Separator,
            classify_macos_menu_item(
                false,
                Some("WKMenuItemIdentifierShareMenu"),
                None,
                0,
                "Share",
            ),
            NativeMenuItemKind::Separator,
            classify_macos_menu_item(
                false,
                Some("WKMenuItemIdentifierInspectElement"),
                Some("forwardContextMenuAction:"),
                0,
                "Inspect Element",
            ),
        ];
        let selection_target = infer_macos_target_from_items(&selected_text_menu);
        assert!(selection_target.allows_text_edit_menu());
        assert_eq!(
            filter_native_context_menu(
                NativeContextMenuPolicy::release(),
                selection_target,
                &selected_text_menu,
            ),
            NativeContextMenuDecision::ShowFiltered(vec![0, 1, 2, 3])
        );
        assert_eq!(
            filter_native_context_menu(
                NativeContextMenuPolicy::dev(),
                selection_target,
                &selected_text_menu,
            ),
            NativeContextMenuDecision::ShowFiltered(vec![0, 1, 2, 3, 4, 5])
        );
    }
}
