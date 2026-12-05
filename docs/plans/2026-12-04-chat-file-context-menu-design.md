# Design Note: Chat Changed-Files & File-Chip Context Menu (#464)

Status: Approved 2026-12-04 (approved via Codex gpt-6.2-astra xhigh cross-vendor review)
Issue: #464
Spec: [docs/plans/2026-12-04-backlog-449-466/spec.md](./2026-12-04-backlog-449-466/spec.md) (R12)

## Problem

Right-clicking a file row in `ChangedFilesTree` (used by `AssistantChangedFilesSection` and `ChangedFilesCard`) has no `onContextMenu` handler and falls through to the webview's native page menu. In-message Markdown file chips (`ChatMarkdown.tsx`) lack Reveal in Files, Download, Open in Files panel, and Copy image, and currently pass `targetPath` to `reportMarkdownActionFailure` (`console.error`).

## Architecture

1. **Shared Workspace File Context Menu Policy & Runner**
   - Create `apps/web/src/components/files/fileContextMenu.logic.ts` (pure menu builder) and `apps/web/src/components/files/useWorkspaceFileContextMenu.ts` (action dispatcher), shared by `#464` (Chat) and `#465` (Terminal).
   - Menu items (gated by workspace/environment context):
     - `open` ("Open") — opens the file in the Files panel (`useRightPanelStore.openFile` -> text editor or image/SVG/PDF/audio preview).
     - `view-diff` ("View diff") — only on `ChangedFilesTree` rows, invoking `onOpenTurnDiff`.
     - `open-preview` ("Open in Preview") — only when `isBrowserPreviewFile(path)` is true and preview is available.
     - `open-external-editor` ("Open in External Editor") & `open-in-file-manager` ("Open in File Manager") — ONLY when `isPrimaryEnvironment` is true (hidden on remote environments).
     - `reveal-in-files` ("Reveal in Files") — `useRightPanelStore.revealInFiles` scoped to `environmentId` when path is inside the workspace.
     - `download` ("Download") — workspace files on local or remote environments, reusing `projects.createDownloadUrl` (`useFileTransfers.downloadEntry`) for that `environmentId`.
     - `copy-image` ("Copy image") — raster image files (`png`, `jpg`, `jpeg`, `gif`, `webp`, `avif`, `ico`) when a real thread/workspace asset route (`assets.createUrl`) can fetch the bytes.
     - `copy-relative-path` ("Copy relative path") & `copy-path` ("Copy path").
   - Paths outside the workspace: offer `Copy path` (and local external open on primary env if permitted); refuse network/UNC paths.

2. **Reliable `Copy image` Across Native Menus & WebKit**
   - Because `api.contextMenu.show` resolves asynchronously after the native OS menu closes, WebKit (macOS WKWebView / Linux WebKitGTK) rejects `navigator.clipboard.write(...)` due to expired user activation, and `ClipboardItem` only universally supports `image/png`.
   - Desktop mode: add a boxed Tauri bridge command `desktop_bridge_write_clipboard_image` (wrapped in `box_desktop_command` per `#457`) that accepts fetched image bytes (decoded/normalized to RGBA/PNG natively or PNG bytes) and writes directly to the OS clipboard without needing WebKit user activation.
   - Browser mode: start `navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlobPromise })])` **synchronously inside the menu-selection click gesture** before awaiting network fetch or canvas conversion (WebKit bug #222262). Pass a `Promise<Blob>` that fetches the asset URL and converts non-PNG raster images (e.g., remote JPEG/WebP) to `image/png` via `createImageBitmap` + offscreen `<canvas>` (`toBlob("image/png")`), surfacing a clear toast on permission/activation error. Verify a remote JPEG through both the desktop bridge menu and the browser menu.

3. **ChangedFilesTree, ChatMarkdown & Zero Path Logging**
   - `ChangedFilesTree`: add `onContextMenu` and `onKeyDown` (`Shift+F10` / `ContextMenu` using `contextMenuKeyboard.ts` echo dedupe) on file `<button>` rows only (directory rows expand/collapse only; left-click stays `onOpenTurnDiff`). Always call `event.preventDefault()`.
   - `ChatMarkdown` (`MarkdownFileLink`): keep existing items (`Open in editor`, optional `Open in BiBCode browser`, `Copy relative path`, `Copy full path`) and add `Open` (Files panel), `Reveal in Files`, `Download`, `Copy image`, plus `Shift+F10` / `ContextMenu` echo-deduped support.
   - **Privacy fix (`markdownActionFailure.ts` & `ChatMarkdown.tsx`):** Stop passing `targetPath`, URLs, or raw error causes containing paths to `console.error`. Log only the safe operation identifier and normalized error class, verified by a sentinel-path failure test.
   - Provider coverage: shared across Claude, Codex, Antigravity, OpenCode, and Cursor.
