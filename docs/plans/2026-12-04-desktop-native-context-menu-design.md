# Design Note: Desktop Native Context Menu Policy (#466)

Status: Approved 2026-12-04 (approved via Codex gpt-6.2-astra xhigh cross-vendor review)
Issue: #466
Spec: [docs/plans/2026-12-04-backlog-449-466/spec.md](./2026-12-04-backlog-449-466/spec.md) (R11)

## Problem

The Tauri desktop host enables `devtools` globally and installs no default context-menu policy on its main or preview webviews. Right-clicking any non-custom surface exposes browser chrome actions (Back, Refresh, Save as, Print, Share, Inspect) in production releases.

## Architecture

1. **Shared Pure Policy Helper (`apps/desktop/src-tauri/src/native_context_menu_policy.rs`)**
   - Platform-independent types:
     - `NativeContextMenuPolicy { allow_inspect: bool }` (`cfg!(debug_assertions)` by default; overridable in tests and release-like e2e via env/config hook).
     - `NativeContextMenuTarget { is_editable: bool, has_selection: bool }`.
     - `NativeMenuItemKind`: `Edit`, `Inspect`, `BrowserChrome`, `Separator`, `Other`.
   - `filter_native_context_menu(policy, target, items) -> NativeContextMenuDecision`:
     - When `!policy.allow_inspect` (Release):
       - If `!target.is_editable && !target.has_selection`, return `Suppress`.
       - Otherwise keep `Edit` (and safe platform text-selection items), strip `BrowserChrome` and `Inspect`, collapse leading, trailing, and consecutive `Separator`s; return `Suppress` if zero non-separator items survive, else `ShowFiltered(keep_indices)`.
     - When `policy.allow_inspect` (Dev): keep `Inspect` alongside `Edit` (still collapsing dangling separators).

2. **Platform-Accurate Engine Classifiers & Hooks (All Run AFTER JS `contextmenu` Dispatch)**
   - **Windows (WebView2, `webview2-com 0.38`):**
     - Attach `ICoreWebView2_11::add_ContextMenuRequested` (`ContextMenuRequestedEventHandler::create`) on main (`window.rs`) and preview (`preview/host.rs`) webviews.
     - Read `ContextMenuTarget` (`IsEditable`, `HasSelection`) and classify each `ICoreWebView2ContextMenuItem` by `Kind()` (separator vs command/submenu) and `Name()`:
       - `Edit`: `undo`, `redo`, `cut`, `copy`, `paste`, `pasteAndMatchStyle`, `selectAll`, `spellCheck`, `emoji`, `writingAssistance`
       - `Inspect`: `inspectElement`
       - `BrowserChrome`: `back`, `forward`, `reload`, `saveAs`, `print`, `share`, `webCapture`, `saveImageAs`, `viewSource`, `openLinkInNewWindow`, `saveLinkAs`, `createQrCode`, `readAloud`, `translate`
     - Remove disallowed items in reverse index order; on `Suppress`, clear collection and call `args.SetHandled(true)`.
   - **Linux (WebKitGTK, `webkit2gtk 2.0`):**
     - Attach `webkit_webview.connect_context_menu(|_, menu, _, hit_test| ...)` on main and preview webviews.
     - Read `hit_test.context_is_editable()` and `hit_test.context_is_selection()`, and classify each `ContextMenuItem` strictly via **real** `webkit2gtk::ContextMenuAction` stock enum variants (noting WebKitGTK has NO `Undo`/`Redo` stock context-menu variants):
       - `Edit`: `Cut`, `Copy`, `Paste`, `PasteAsPlainText`, `Delete`, `SelectAll`, `SpellingGuess`, `NoGuessesFound`, `IgnoreSpelling`, `LearnSpelling`, `InputMethods`, `Unicode`, `InsertEmoji`
       - `Inspect`: `InspectElement`
       - `BrowserChrome`: `GoBack`, `GoForward`, `Reload`, `Stop`, `OpenLink`, `OpenLinkInNewWindow`, `DownloadLinkToDisk`, `CopyLinkToClipboard`, `OpenImageInNewWindow`, `DownloadImageToDisk`, `CopyImageToClipboard`, `CopyImageUrlToClipboard`, `OpenFrameInNewWindow`, `DownloadVideoToDisk`, `DownloadAudioToDisk`, `OpenVideoInNewWindow`, `OpenAudioInNewWindow`
       - `Separator`: `item.is_separator()`
     - Remove disallowed items; return `true` on `Suppress` (hides menu), `false` on `ShowFiltered`.
   - **macOS (WKWebView, `objc2-web-kit 0.3` + `objc2-app-kit 0.3`):**
     - WebKit's `WebContextMenuProxyMac` constructs standard context-menu items with action `forwardContextMenuAction:` and may assign `nil` identifiers to ordinary edit items (`Cut`, `Copy`, `Paste`, `Select All`). Therefore matching only `cut:`/`selectAll:` selectors or an allowlist of `WKMenuItemIdentifier*` would strip legitimate edit actions!
     - Hook `willOpenMenu:withEvent:` on `WryWebView`'s runtime class (once via `Once`, delegating to original implementation first).
     - Classify each `NSMenuItem` BEFORE applying the shared build policy (`filter_native_context_menu(policy, target, items)`):
       - Classify `WKMenuItemIdentifierInspectElement` (and Inspect fallback when identifier is `nil`) as `NativeMenuItemKind::Inspect` — NEVER strip Inspect unconditionally in the classifier so dev (`allow_inspect: true`) preserves Inspect while release (`allow_inspect: false`) strips it.
       - Classify browser/image/link/frame items (`WKMenuItemIdentifierReload`, `WKMenuItemIdentifierGoBack`, `WKMenuItemIdentifierGoForward`, `WKMenuItemIdentifierOpenLink`, `WKMenuItemIdentifierOpenLinkInNewWindow`, `WKMenuItemIdentifierDownloadLinkedFile`, `WKMenuItemIdentifierDownloadImage`, `WKMenuItemIdentifierDownloadMedia`, `WKMenuItemIdentifierOpenImageInNewWindow`, `WKMenuItemIdentifierOpenMediaInNewWindow`, `WKMenuItemIdentifierCopyImage`, `WKMenuItemIdentifierCopyLink`, `WKMenuItemIdentifierOpenFrameInNewWindow`, `WKMenuItemIdentifierCopyImageUrl`, `WKMenuItemIdentifierCopyMediaLink`, plus fallback nav selectors `reload:`/`goBack:`/`goForward:` and nav titles when identifier is `nil`) as `NativeMenuItemKind::BrowserChrome`.
       - Classify positively recognized edit/text-selection items using exact WebKit identifier spellings — `WKMenuItemIdentifierCopy`, `WKMenuItemIdentifierCut`, `WKMenuItemIdentifierPaste`, `WKMenuItemIdentifierPasteAndMatchStyle`, `WKMenuItemIdentifierSelectAll`, `WKMenuItemIdentifierLookUp` (capital `U`), `WKMenuItemIdentifierSearchWeb`, `WKMenuItemIdentifierTranslate`, `WKMenuItemIdentifierSpellingMenu`, `WKMenuItemIdentifierSubstitutionsMenu`, `WKMenuItemIdentifierTransformationsMenu`, `WKMenuItemIdentifierSpeechMenu`, `WKMenuItemIdentifierWritingTools` (or standard edit/text-selection selectors/titles when WebKit leaves `identifier` `nil`) — as `NativeMenuItemKind::Edit` (keeping `WKMenuItemIdentifierShareMenu` as `Other` only when paired with positive `Edit` evidence; never treating arbitrary unknown items as `Edit`).
       - Pass the classified items and positive edit/selection target flags into `filter_native_context_menu(policy, target, items)`. When the decision is `Suppress` (e.g., blank chrome or unselected preview guest image/link in release), call `menu.removeAllItems()` and `menu.cancelTrackingWithoutAnimation()`; when `ShowFiltered`, remove non-kept indices and collapse separators.

3. **Verification & Safety**
   - Because all three hooks run AFTER JS `contextmenu` dispatch, all existing `api.contextMenu.show` / `#464` / `#465` application menus continue to work untouched, and `desktop_preview_open_devtools` (preview chrome menu) is unaffected.
   - Verification covers: pure policy unit tests for all 3 platform classifiers (including Windows `spellCheck`, macOS exact `WKMenuItemIdentifierLookUp` / `WKMenuItemIdentifierCopyImage` / `WKMenuItemIdentifierCopyLink` / `WKMenuItemIdentifierOpenFrameInNewWindow`, dev `allow_inspect: true` preserving Inspect, and release-like guest preview image/link without selection), release-like pointer and keyboard checks across blank chrome, editable input, selected text, application menu, and preview guest webview, plus both Windows x64 and ARM64 symbol-build PE stack-budget gates (`scripts/verify-windows-stack-budget.ts`).
   - Never log selected text, target text, or page URLs.
