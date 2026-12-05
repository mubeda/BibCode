# Design Note: Terminal File Path-Link Context Menu (#465)

Status: Approved 2026-12-04 (approved via Codex gpt-6.2-astra xhigh cross-vendor review)
Issue: #465
Spec: [docs/plans/2026-12-04-backlog-449-466/spec.md](./2026-12-04-backlog-449-466/spec.md) (R12)

## Problem

`ThreadTerminalPanel` detects file paths via `extractTerminalLinks` and opens them on `Ctrl/Cmd`-click, but `handleContextMenu` only handles active text selections and otherwise lets the native webview page menu appear.

## Architecture

1. **Wide-Character-Accurate Buffer Cell Hit-Testing**
   - String UTF-16 code-unit offsets do NOT equal terminal display columns when wide characters (CJK/emoji, e.g. `界界界 src/a.ts`) precede a link (`src/a.ts` starts at UTF-16 index 4, but display column 8).
   - Add a pure helper `findTerminalPathLinkAtCell` in `apps/web/src/terminal-links.ts` that maps each wrapped buffer line's cells (`IBufferLine.getCell(col)?.getWidth()`, tracking width 2 cells and width 0 continuation cells, with a pure Unicode width helper for unit tests) between display columns and UTF-16 offsets, reuses `collectWrappedTerminalLinkLine`, `extractTerminalLinks`, and `resolvePathLinkTarget`, and returns the exact path link spanning the 1-based `(col, row)` display cell.

2. **Capture-Phase Interception & Selection Priority**
   - When a full-screen TUI enables mouse tracking (`terminal.modes.mouseTrackingMode !== "none"`), xterm captures `mousedown` button 2 before `contextmenu` fires.
   - Intercept button-2 `mousedown` / `contextmenu` in capture phase on the terminal mount when a detected file path link lies under the pointer: call `event.preventDefault()` and `event.stopPropagation()` so the TUI does not receive a stray right-click, then show the shared workspace file context menu (`buildWorkspaceFileContextMenu` from `#464`).
   - If the terminal also has a text selection (`terminal.hasSelection()`), include a `Copy selection` action in the file menu so the user does not lose selection copy.
   - If NO path link is hit and `terminal.hasSelection()` is true: keep the existing `Copy` / `Add to chat` selection menu unchanged.
   - Keyboard: handle `Shift+F10` / `ContextMenu` when a hovered/targeted link is active, using `contextMenuKeyboard.ts` echo dedupe.

3. **Workspace Gating (Standalone `ServerTerminalPanel`), Remote Actions & Safety**
   - Reuse `#464`'s shared menu actions scoped to `environmentId` and `terminalLaunch.cwd`: `Open` (passing `line`/`column` from `splitPathAndPosition` for text files, or opening Files preview for images), `Open in Preview` (HTML/PDF), `Open in External Editor` / `Open in File Manager` (primary env only), `Reveal in Files`, `Download` (`projects.createDownloadUrl` on `environmentId`), `Copy path`, and `Copy image` (via `#464`'s desktop clipboard bridge / synchronous Promise-backed browser `ClipboardItem` PNG conversion).
   - **Standalone server terminal (`ServerTerminalPanel.tsx`):** Because it runs under a synthetic thread rooted in the server user's home directory (no real project workspace or thread asset scope), explicitly pass `hasWorkspace: false`: offer `Copy path` (and local external open on primary env only), and omit workspace-bound `Open` (Files panel), `Reveal in Files`, `Download`, and `Copy image`. Never treat the home directory as a project root.
   - Network / UNC paths (`isNetworkPath` or remote-host `file://` rejected by `fileUrlToPath`) stay refused with a clear message and never trigger Open/Download/Preview.
   - `Ctrl/Cmd`-click activation stays intact. Shared across Claude, Codex, Antigravity, OpenCode, Cursor, and plain shells.
   - Privacy: terminal text and file paths never reach `console.error`, profiler records, or logs.
