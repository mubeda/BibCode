# Phase 5: Chat & Terminal File Context Menus + Desktop Clipboard Image Bridge (#464, #465)

- Goal: Add a boxed desktop clipboard-image bridge command with Tauri shell permission parity, build the shared environment/workspace-scoped file context menu with synchronous Promise-backed browser `ClipboardItem`, wire Chat `ChangedFilesTree` / `MessagesTimeline` and `ChatMarkdown` (eliminating path logging and verifying remote download `environmentId`), and wire Terminal wide-char cell hit-testing, capture-phase TUI interception, and standalone `ServerTerminalPanel` gating.
- Round: 5
- Depends on: 4
- Owns: `apps/desktop/src-tauri/src/bridge.rs`, `apps/desktop/src-tauri/src/lib.rs`, `apps/desktop/src-tauri/permissions/desktop-bridge.toml`, `apps/web/src/contextMenuFallback.ts`, `apps/web/src/components/files/fileContextMenu.logic.ts`, `apps/web/src/components/files/useWorkspaceFileContextMenu.ts`, `apps/web/src/components/markdown/markdownActionFailure.ts`, `apps/web/src/components/ChatMarkdown.tsx`, `apps/web/src/components/chat/ChangedFilesTree.tsx`, `apps/web/src/components/chat/MessagesTimeline.tsx`, `apps/web/src/terminal-links.ts`, `apps/web/src/components/serverCommands/ServerTerminalPanel.tsx`
- Must not touch: Phases 1–4, 6 exclusive paths (`ThreadTerminalPanel.tsx` is extended sequentially after Phase 2 completes).
- Skills: tdd (red-green Rust bridge/permission and web menu/hit-test tests); vercel-react-best-practices (review React hooks and event handlers in Chat and Terminal components)
- Read first: `docs/plans/2026-12-04-backlog-449-466/spec.md` (R12); `docs/plans/2026-12-04-chat-file-context-menu-design.md`; `docs/plans/2026-12-04-terminal-path-link-context-menu-design.md`; `UI.md`
- Checkpoint: `PATH="/opt/homebrew/opt/rustup/bin:$PATH" cargo test -p bibcode-desktop` (including `find_unboxed_async_tauri_commands` and `permissions/desktop-bridge.toml` parity at `lib.rs:1599`) and focused web tests for `fileContextMenu.logic`, `useWorkspaceFileContextMenu`, `ChatMarkdown`, `ChangedFilesTree`, `MessagesTimeline`, `terminal-links`, `ThreadTerminalPanel`, and `serverCommands/ServerTerminalPanel` all pass.

## Tasks

### Task 5.1: Boxed `desktop_bridge_write_clipboard_image` command, Tauri permission allowlist & shared `fileContextMenu` builder/runner (#464, #465)

- Satisfies: R12 (boxed `desktop_bridge_write_clipboard_image` complying with `#457` PE stack guard + registered in `permissions/desktop-bridge.toml` + typed `DesktopBridge` invoke; synchronous browser selection helper in `apps/web/src/contextMenuFallback.ts` routing BOTH pointer `click` (`:579`) AND keyboard `Enter`/`Space` (`:298`) through the same synchronous `onSelect` callback so `navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlobPromise })])` executes synchronously inside either user gesture before the menu promise microtask resolves; shared `fileContextMenu.logic.ts` and `useWorkspaceFileContextMenu.ts` gating `isPrimaryEnvironment`, `hasWorkspace`, raster image copy, download via `projects.createDownloadUrl`, remote JPEG verification in both desktop and browser fallback menu)
- Depends on: none
- Files: modify `apps/desktop/src-tauri/src/bridge.rs`; modify `apps/desktop/src-tauri/src/lib.rs`; modify `apps/desktop/src-tauri/permissions/desktop-bridge.toml`; modify `apps/web/src/contextMenuFallback.ts`; create `apps/web/src/components/files/fileContextMenu.logic.ts`; create `apps/web/src/components/files/useWorkspaceFileContextMenu.ts` (plus typed `DesktopBridge` client binding)
- Interfaces: produces Tauri command `desktop_bridge_write_clipboard_image` (wrapped in `box_desktop_command`, top-level `Deserialize` struct, listed in `apps/desktop/src-tauri/permissions/desktop-bridge.toml`), typed `DesktopBridge.writeClipboardImage(...)`, optional synchronous `onSelect` callback in `apps/web/src/contextMenuFallback.ts:579`, `buildWorkspaceFileContextMenu(...)`, and `useWorkspaceFileContextMenu(...)`.
- Skills: tdd (red-green bridge, permission parity, real fallback-menu synchronous click activation, and shared menu runner tests); vercel-react-best-practices (review `useWorkspaceFileContextMenu.ts`)
- Read first: `apps/desktop/src-tauri/src/bridge.rs`; `apps/desktop/src-tauri/src/lib.rs` (line 1599, `box_desktop_command` and `find_unboxed_async_tauri_commands`); `apps/desktop/src-tauri/permissions/desktop-bridge.toml` (line 4); `apps/web/src/contextMenuFallback.ts` (lines 298, 579); `docs/plans/2026-12-04-chat-file-context-menu-design.md`
- Tier: standard
- TDD: red-green
- Done when: `PATH="/opt/homebrew/opt/rustup/bin:$PATH" cargo test -p bibcode-desktop` and `vp test run apps/web/src/contextMenuFallback apps/web/src/components/files/fileContextMenu.logic.test.ts apps/web/src/components/files/useWorkspaceFileContextMenu.test.ts` exit 0.

Steps

1. [ ] Write failing Rust and web tests covering: (a) `desktop_bridge_write_clipboard_image` decodes PNG/JPEG bytes cleanly, rejects empty/oversized/corrupt input, passes `find_unboxed_async_tauri_commands` static stack guard, AND passes the `permissions/desktop-bridge.toml` parity test at `lib.rs:1599`; (b) typed `DesktopBridge` invokes `desktop_bridge_write_clipboard_image`; (c) `buildWorkspaceFileContextMenu` enforces primary-env-only external open, `hasWorkspace: false` omission of Open/Reveal/Download/Copy image, UNC/network path refusal, and Changed-files `View diff`; (d) remote JPEG `Copy image` invokes `DesktopBridge.writeClipboardImage` in desktop mode, AND in browser mode exercised through the **real `contextMenuFallback.ts` on BOTH pointer `click` (`:579`) AND keyboard `Enter`/`Space` (`:298`)** invokes `navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlobPromise })])` once synchronously inside the user gesture handler (before the fallback menu Promise microtask resolves and before fetch resolves).
2. [ ] Run `PATH="/opt/homebrew/opt/rustup/bin:$PATH" cargo test -p bibcode-desktop` and `vp test run apps/web/src/components/files/fileContextMenu.logic.test.ts`. Expected: FAIL.
3. [ ] Implement boxed `desktop_bridge_write_clipboard_image` in `bridge.rs`, register in `lib.rs` and `apps/desktop/src-tauri/permissions/desktop-bridge.toml`, wire typed `DesktopBridge` binding, route BOTH pointer `click` (`:579`) and keyboard `Enter`/`Space` (`:298`) through one synchronous `selectItem(id)` helper invoking `onSelect` in `apps/web/src/contextMenuFallback.ts`, and implement `fileContextMenu.logic.ts` + `useWorkspaceFileContextMenu.ts`.
4. [ ] Run `PATH="/opt/homebrew/opt/rustup/bin:$PATH" cargo test -p bibcode-desktop` and `vp test run apps/web/src/contextMenuFallback apps/web/src/components/files/fileContextMenu.logic.test.ts apps/web/src/components/files/useWorkspaceFileContextMenu.test.ts`. Expected: PASS.
5. [ ] Prove the test can fail: temporarily bypass `onSelect` on keyboard `Enter`/`Space` in `contextMenuFallback.ts:298`, run the real fallback-menu keyboard activation test, Expected: FAIL; restore and re-run, Expected: PASS.
6. [ ] Run `vp check` and `PATH="/opt/homebrew/opt/rustup/bin:$PATH" cargo fmt --all --check`. Expected: exits 0.

### Task 5.2: Chat `ChangedFilesTree` / `MessagesTimeline` & `ChatMarkdown` file menus + remote Download caller + zero path logging (#464)

- Satisfies: R12 (`MessagesTimeline.tsx:2039` carries originating workspace & `environmentId` into `ChangedFilesTree` so remote Download calls `projects.createDownloadUrl` on that remote `environmentId`; `ChangedFilesTree` file-row right-click + `Shift+F10`/`ContextMenu` with echo dedupe preserving directory toggle and left-click `onOpenTurnDiff`; `ChatMarkdown` `MarkdownFileLink` upgraded with Open/Reveal/Download/Copy image + keyboard support; `markdownActionFailure.ts` and `ChatMarkdown.tsx` never log `targetPath` to `console.error`)
- Depends on: 5.1
- Files: modify `apps/web/src/components/markdown/markdownActionFailure.ts`; modify `apps/web/src/components/ChatMarkdown.tsx`; modify `apps/web/src/components/chat/ChangedFilesTree.tsx`; modify `apps/web/src/components/chat/MessagesTimeline.tsx`
- Interfaces: consumes `useWorkspaceFileContextMenu` from Task 5.1 and `contextMenuKeyboard.ts`; passes originating `{ environmentId, workspaceRoot, isPrimaryEnvironment }` from `MessagesTimeline.tsx` into `ChangedFilesTree`.
- Skills: tdd (red-green tests including remote Download `environmentId` assertion and sentinel-path `console.error` assertion); vercel-react-best-practices (review `ChangedFilesTree.tsx`, `MessagesTimeline.tsx`, and `ChatMarkdown.tsx`)
- Read first: `apps/web/src/components/markdown/markdownActionFailure.ts`; `apps/web/src/components/ChatMarkdown.tsx` (line 930); `apps/web/src/components/chat/ChangedFilesTree.tsx`; `apps/web/src/components/chat/MessagesTimeline.tsx` (line 2039)
- Tier: standard
- TDD: red-green
- Done when: `vp test run apps/web/src/components/markdown/ apps/web/src/components/ChatMarkdown apps/web/src/components/chat/` exits 0.

Steps

1. [ ] Write failing tests covering: (a) `ChangedFilesTree` rendered through its real `MessagesTimeline` caller carries remote `environmentId` and workspace context so choosing **Download** on a remote JPEG row calls `projects.createDownloadUrl` with that exact remote `environmentId` (and hides primary-only External Editor / File Manager); (b) `ChangedFilesTree` right-click and `Shift+F10`/`ContextMenu` on file rows open the shared file menu with `View diff`, while directory rows toggle only and left-click still calls `onOpenTurnDiff`; (c) `ChatMarkdown` file chip menu includes Open (Files panel), Reveal in Files, Download, Copy image, and keyboard echo dedupe; (d) failing Open/Copy/Copy-image with a sentinel path NEVER logs the sentinel path to `console.error`.
2. [ ] Run `vp test run apps/web/src/components/markdown/ apps/web/src/components/ChatMarkdown apps/web/src/components/chat/`. Expected: FAIL.
3. [ ] Remove `targetPath`/raw error path logging from `markdownActionFailure.ts` and `ChatMarkdown.tsx`; pass originating workspace/`environmentId` from `MessagesTimeline.tsx` into `ChangedFilesTree.tsx`; wire `useWorkspaceFileContextMenu` + keyboard echo dedupe into `ChangedFilesTree.tsx` and `ChatMarkdown.tsx`.
4. [ ] Run `vp test run apps/web/src/components/markdown/ apps/web/src/components/ChatMarkdown apps/web/src/components/chat/`. Expected: PASS.
5. [ ] Prove the test can fail: temporarily re-add `targetPath` to `console.error` in `markdownActionFailure.ts` or drop `environmentId` on `MessagesTimeline` -> `ChangedFilesTree`, run tests, Expected: FAIL; restore and re-run, Expected: PASS.
6. [ ] Run `vp check`. Expected: exits 0.

### Task 5.3: Terminal wide-char cell hit-testing, capture-phase TUI interception & `ServerTerminalPanel` workspace gating (#465)

- Satisfies: R12 (`findTerminalPathLinkAtCell` wide-char display-column mapping for `界界界 src/a.ts`; capture-phase button-2 interception before mouse-tracking TUIs; selection priority adding `Copy selection` when link + selection coexist and preserving selection-only menu when no link hit; `Shift+F10`/Menu key with echo dedupe; `apps/web/src/components/serverCommands/ServerTerminalPanel.tsx` `hasWorkspace: false` gating; UNC refusal; `Ctrl/Cmd`-click preserved)
- Depends on: 5.1, 2.3
- Files: modify `apps/web/src/terminal-links.ts`; modify `apps/web/src/components/ThreadTerminalPanel.tsx`; modify `apps/web/src/components/serverCommands/ServerTerminalPanel.tsx`
- Interfaces: produces `findTerminalPathLinkAtCell` in `terminal-links.ts`; consumes `useWorkspaceFileContextMenu` from Task 5.1; passes `hasWorkspace: false` from `apps/web/src/components/serverCommands/ServerTerminalPanel.tsx`.
- Skills: tdd (red-green wide-char cell mapping, capture-phase TUI, and standalone server-terminal gating tests); vercel-react-best-practices (review event listeners in `ThreadTerminalPanel.tsx` and `ServerTerminalPanel.tsx`)
- Read first: `apps/web/src/terminal-links.ts`; `apps/web/src/components/serverCommands/ServerTerminalPanel.tsx` (line 150); `docs/plans/2026-12-04-terminal-path-link-context-menu-design.md`
- Tier: standard
- TDD: red-green
- Done when: `vp test run apps/web/src/terminal-links.test.ts apps/web/src/components/ThreadTerminalPanel apps/web/src/components/serverCommands/` exits 0.

Steps

1. [ ] Write failing tests covering: (a) `findTerminalPathLinkAtCell` on `界界界 src/a.ts` resolves `src/a.ts` at display column 10 (and misses column 5); (b) right-clicking a detected path link while `mouseTrackingMode !== "none"` intercepts in capture phase and opens the shared file menu without forwarding button 2 to the TUI; (c) active selection + path link includes `Copy selection`, while non-link selection keeps existing `Copy`/`Add to chat`; (d) `apps/web/src/components/serverCommands/ServerTerminalPanel.tsx` passes `hasWorkspace: false` so home directory is never treated as a workspace (omits Open in Files / Reveal / Download / Copy image, keeps Copy path); (e) UNC paths stay refused and `Ctrl/Cmd`-click still opens links.
2. [ ] Run `vp test run apps/web/src/terminal-links.test.ts apps/web/src/components/serverCommands/`. Expected: FAIL.
3. [ ] Implement `findTerminalPathLinkAtCell` in `terminal-links.ts`; wire capture-phase right-click & keyboard link context menu into `ThreadTerminalPanel.tsx`; pass `hasWorkspace: false` from `apps/web/src/components/serverCommands/ServerTerminalPanel.tsx`.
4. [ ] Run `vp test run apps/web/src/terminal-links.test.ts apps/web/src/components/ThreadTerminalPanel apps/web/src/components/serverCommands/`. Expected: PASS.
5. [ ] Prove the test can fail: temporarily use UTF-16 index instead of display columns in `findTerminalPathLinkAtCell`, run `界界界 src/a.ts` test, Expected: FAIL; restore and re-run, Expected: PASS.
6. [ ] Run `vp check`. Expected: exits 0.
