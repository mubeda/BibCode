# Phase 4: Desktop Native Context Menu Policy (#466)

- Goal: Suppress native browser page, image, link, and Inspect menus in release builds across Windows (WebView2), macOS (WKWebView), and Linux (WebKitGTK) on both main and preview guest webviews while preserving text-edit menus, dev Inspect, and JS `api.contextMenu.show`.
- Round: 4
- Depends on: 3
- Owns: `apps/desktop/src-tauri/src/native_context_menu_policy.rs`, `apps/desktop/src-tauri/src/native_context_menu.rs`, `apps/desktop/src-tauri/src/window.rs`, `apps/desktop/src-tauri/src/preview/host.rs`
- Must not touch: Phases 1–3, 5, 6 exclusive paths.
- Skills: tdd (red-green pure Rust policy, platform classifier, and behavioral release-policy hook tests)
- Read first: `docs/plans/2026-12-04-backlog-449-466/spec.md` (R11); `docs/plans/2026-12-04-desktop-native-context-menu-design.md`; `apps/desktop/src-tauri/src/window.rs`; `apps/desktop/src-tauri/src/preview/host.rs`
- Checkpoint: `PATH="/opt/homebrew/opt/rustup/bin:$PATH" cargo test -p bibcode-desktop` passes with 0 failures (including all 3 platform classifier suites, dev/release Inspect policy, main & preview guest behavioral checks covering blank chrome, editable input, selected text, unselected image/link, keyboard trigger, and JS `api.contextMenu.show`, plus unboxed async command guard); post-push CI verifies Windows x64 and ARM64 symbol-build PE stack budgets.

## Tasks

### Task 4.1: Pure `native_context_menu_policy.rs` and platform item classifiers (Windows, Linux, macOS)

- Satisfies: R11 (shared `NativeContextMenuPolicy`, `NativeContextMenuTarget`, `NativeMenuItemKind`, separator collapsing, Windows exact camelCase `spellCheck`, Linux real `webkit2gtk::ContextMenuAction` variants without nonexistent Undo/Redo, macOS classify-before-policy with exact `WKMenuItemIdentifierLookUp` and `WKMenuItemIdentifierCopyImage`/`CopyLink`/`OpenFrameInNewWindow` denylist + positive edit/selection evidence)
- Depends on: none
- Files: create `apps/desktop/src-tauri/src/native_context_menu_policy.rs`; modify `apps/desktop/src-tauri/src/lib.rs`
- Interfaces: produces `NativeContextMenuPolicy`, `NativeContextMenuTarget`, `NativeMenuItemKind`, `NativeContextMenuDecision`, `filter_native_context_menu`, `classify_webview2_menu_item`, `classify_webkitgtk_menu_action`, and `classify_macos_menu_item`.
- Skills: tdd (write comprehensive unit tests for all 3 platforms before implementation)
- Read first: `docs/plans/2026-12-04-desktop-native-context-menu-design.md`
- Tier: most capable
- TDD: red-green
- Done when: `PATH="/opt/homebrew/opt/rustup/bin:$PATH" cargo test -p bibcode-desktop native_context_menu` exits 0 with all Windows, Linux, and macOS classifier + policy tests passing.

Steps

1. [ ] Write failing unit tests in `apps/desktop/src-tauri/src/native_context_menu_policy.rs` covering: (a) release blank chrome -> `Suppress`; (b) release editable/selection keeps `Edit`, strips `BrowserChrome` + `Inspect`, collapses leading/trailing/consecutive separators; (c) dev (`allow_inspect: true`) preserves `Inspect`; (d) Windows WebView2 exact `spellCheck` (`Edit`), `inspectElement` (`Inspect`), `reload`/`saveAs`/`print` (`BrowserChrome`); (e) Linux WebKitGTK real stock variants (`Cut`/`Copy`/`Paste`/`SelectAll`/`SpellingGuess` vs `InspectElement` vs `Reload`/`OpenLinkInNewWindow`); (f) macOS exact `WKMenuItemIdentifierLookUp` (`Edit`), `WKMenuItemIdentifierInspectElement` (`Inspect` — kept in dev, stripped in release), `WKMenuItemIdentifierCopyImage` / `WKMenuItemIdentifierCopyLink` / `WKMenuItemIdentifierOpenFrameInNewWindow` (`BrowserChrome`), `WKMenuItemIdentifierShareMenu` kept ONLY with positive edit/selection evidence, and release guest preview image/link without text selection -> `Suppress`.
2. [ ] Run `PATH="/opt/homebrew/opt/rustup/bin:$PATH" cargo test -p bibcode-desktop native_context_menu`. Expected: FAIL (module/functions unimplemented).
3. [ ] Implement `native_context_menu_policy.rs` and register module in `apps/desktop/src-tauri/src/lib.rs`.
4. [ ] Run `PATH="/opt/homebrew/opt/rustup/bin:$PATH" cargo test -p bibcode-desktop native_context_menu`. Expected: PASS.
5. [ ] Prove the test can fail: temporarily classify `WKMenuItemIdentifierCopyImage` as `Edit` or spell Windows `spellcheck` lowercase, run tests, Expected: FAIL; restore and re-run, Expected: PASS.
6. [ ] Run `PATH="/opt/homebrew/opt/rustup/bin:$PATH" cargo fmt --all --check`. Expected: exits 0.

### Task 4.2: Attach platform native hooks to main (`window.rs`) and preview guest (`preview/host.rs`) webviews & release-policy behavioral verification

- Satisfies: R11 (Windows `ICoreWebView2_11::add_ContextMenuRequested`, Linux `connect_context_menu`, macOS `WryWebView` `willOpenMenu:withEvent:` swizzle via `Once` calling original first, wired into both main and preview guest webviews, release-policy behavioral checks on main & preview guest webviews covering pointer & keyboard triggers on blank chrome, editable input, selected text, unselected image/link, and JS `api.contextMenu.show`, preserving `desktop_preview_open_devtools`, zero logging of text/URLs)
- Depends on: 4.1
- Files: create `apps/desktop/src-tauri/src/native_context_menu.rs`; modify `apps/desktop/src-tauri/src/window.rs`; modify `apps/desktop/src-tauri/src/preview/host.rs`
- Interfaces: consumes `native_context_menu_policy` from Task 4.1; produces `attach_native_context_menu_policy(webview, policy)` called during webview creation in `window.rs` and `preview/host.rs`.
- Skills: tdd (write desktop hook attachment and release-policy behavioral tests exercising main & guest menu handling and JS app menus)
- Read first: `apps/desktop/src-tauri/src/window.rs`; `apps/desktop/src-tauri/src/preview/host.rs`; `apps/desktop/src-tauri/Cargo.toml`
- Tier: most capable
- TDD: red-green
- Done when: `PATH="/opt/homebrew/opt/rustup/bin:$PATH" cargo test -p bibcode-desktop` and `PATH="/opt/homebrew/opt/rustup/bin:$PATH" cargo clippy -p bibcode-desktop --all-targets -- -D warnings` exit 0.

Steps

1. [ ] Write failing tests verifying: (a) policy resolution (`cfg!(debug_assertions)` default + release-like test/e2e override hook); (b) real **actual main and preview guest webview** behavioral checks exercising pointer right-click AND keyboard (`Shift+F10` / `ContextMenu`) events under release policy on blank chrome, editable input, selected text, unselected preview guest image/link, AND selecting an item from a JS `api.contextMenu.show` application menu (plus confirming `desktop_preview_open_devtools` remains intact); (c) platform adapter `NSMenu` / `NSMenuItem` mutation under both release and dev policies.
2. [ ] Run `PATH="/opt/homebrew/opt/rustup/bin:$PATH" cargo test -p bibcode-desktop native_context_menu`. Expected: FAIL until `native_context_menu.rs`, hook attachments, and webview behavioral checks exist.
3. [ ] Implement `apps/desktop/src-tauri/src/native_context_menu.rs` with `#[cfg(target_os = "macos")]`, `#[cfg(target_os = "windows")]`, and `#[cfg(target_os = "linux")]` adapters delegating all decisions to `native_context_menu_policy.rs`; attach hooks in `window.rs` and `preview/host.rs`.
4. [ ] Run `PATH="/opt/homebrew/opt/rustup/bin:$PATH" cargo test -p bibcode-desktop` and `PATH="/opt/homebrew/opt/rustup/bin:$PATH" cargo clippy -p bibcode-desktop --all-targets -- -D warnings`. Expected: PASS with 0 warnings.
5. [ ] Prove the test can fail: temporarily disable the release override check or leave `WKMenuItemIdentifierCopyImage` unstripped on the preview guest webview test, run test, Expected: FAIL; restore and re-run, Expected: PASS.
6. [ ] Run `PATH="/opt/homebrew/opt/rustup/bin:$PATH" cargo fmt --all --check`. Expected: exits 0.
