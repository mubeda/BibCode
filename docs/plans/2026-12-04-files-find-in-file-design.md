# Design Note: Files Editor Find-in-File (#463)

Status: Approved 2026-12-04 (approved via Codex gpt-6.2-astra xhigh cross-vendor review)
Issue: #463
Spec: [docs/plans/2026-12-04-backlog-449-466/spec.md](./2026-12-04-backlog-449-466/spec.md) (R13)

## Problem

`FilePreviewPanel` renders open text files in three surfaces: editable TipTap/ProseMirror (`RichMarkdownView`), read-only `RenderedMarkdownSurface` (`ChatMarkdown` fallback for unsupported constructs or large Markdown), and Pierre `@pierre/diffs` inside a `Virtualizer` behind a shadow root (source mode and non-Markdown text). None supports find-in-file, `FileEditorToolbar` has no Find control, and `Mod+F` falls through unclaimed inside Files.

## Architecture

1. **Shortcut Routing & Surface Scoping**
   - Mark the Files editor wrapper (toolbar + find bar + rendered/source container) with `data-files-editor-surface="true"`.
   - Add `"files.find"` to `STATIC_KEYBINDING_COMMANDS` (`packages/contracts/src/keybindings.ts`) without adding a new default shipped rule (matching `chat.find`).
   - Add `isFilesEditorFocus(target)` and `shouldOpenFilesFind(event, keybindings)` in `apps/web/src/keybindings.ts`. While focus is inside `[data-files-editor-surface]` (crossing shadow roots via `composedPath()` / `document.activeElement`), `Mod+F` (or custom `files.find` binding) calls `event.preventDefault()`, opens `FileFindBar`, focuses the input, and selects its value.
   - `isChatSurfaceFocus` and `shouldOpenChatFind` remain unchanged: chat focus or body focus still opens Find in thread. Job-log and Keybindings-settings `Mod+F` remain unchanged.

2. **Editable Rendered Markdown (TipTap / ProseMirror — Cross-Mark Search)**
   - ProseMirror splits formatted runs such as `build **failed**` across multiple text nodes.
   - `apps/web/src/components/files/fileFindProseMirror.ts` walks each textblock (`node.isTextblock`) to build a concatenated visible text string with an exact `offset -> pmPos` table across inline marks/children, runs case-insensitive substring matching on the block text, and maps each match back to ProseMirror `[from, to]` document positions.
   - Emit `Decoration.inline(from, to, { class: "file-find-match" | "file-find-match-active", "data-file-find-match": ... })` and scroll the active match DOM position (`view.coordsAtPos` / `domAtPos`) into view.

3. **Read-Only Rendered Markdown Fallback (`RenderedMarkdownSurface`)**
   - When Markdown renders via `ChatMarkdown` (unsupported rich constructs or above the rich-edit threshold), run a single-pass DOM `TreeWalker` search (`apps/web/src/components/files/fileFindDom.ts`) that assigns each text node strictly to its **single nearest enclosing search block** (`element.closest(BLOCK_SELECTOR)` where `BLOCK_SELECTOR` covers `p, li, h1, h2, h3, h4, h5, h6, td, th, blockquote, pre, [data-markdown-details-summary]` — covering `ChatMarkdown.tsx:451` disclosure summaries alongside standard blocks, or reusing `threadFindHighlights.ts:73`'s segment walker with nearest-block ownership) rather than walking descendants of every matching block element. Nested blocks such as `> build **failed**` (`<blockquote><p>build <strong>failed</strong></p></blockquote>`) therefore yield `1 of 1` AND top-level disclosure summaries (`<details><summary>...</summary></details>`) also yield `1 of 1`, while still matching across inline `<strong>`/`<code>`/`<em>` tags and highlighting via CSS Custom Highlight API (`CSS.highlights`) with active-element scroll + deterministic state markers.

4. **Virtualized Pierre Source Editor Search (Measured `getLinePosition` Reveal)**
   - `apps/web/src/components/files/fileFindSource.ts` scans the full loaded source string for case-insensitive substring matches (`{ index, line, startCol, endCol, startOffset, endOffset }[]`), counting matches across the entire file even when outside the mounted virtualizer window.
   - Because Pierre wraps lines by default and may display annotations, revealing an off-viewport match MUST NOT use naive `(line - 1) * estimatedLineHeight`. Instead, reuse `FilePreviewPanel.tsx`'s existing measured `getLinePosition` reveal path (`FilePreviewPanel.tsx:265`) to scroll accurately to the target line regardless of wrapping/annotations, then apply active/all match highlights inside the shadow root once mounted (via `CSS.highlights` with fallback data markers).
   - When `FilePreviewPanel` displays a truncated preview (`isTruncated`), `FileFindBar` labels match counts as a **Partial preview** so the user knows search covers the loaded prefix only.

5. **Mode-Switch Continuity, UI & Privacy**
   - `FileEditorToolbar` gains a `Find` button (`SearchIcon`, accessible label `"Find in file"`, platform tooltip `Cmd+F`/`Ctrl+F`) visible in all text/Markdown modes.
   - `FileFindBar` renders below the toolbar matching `ThreadFindBar` (`Enter`/`Mod+G`/`F3`, `Shift+Enter`/`Shift+Mod+G`/`Shift+F3`, `Esc` -> close & restore focus).
   - Switching Rendered ↔ Source preserves `{ open, query }` and recomputes matches on the active surface.
   - `CommandPalette` exposes `"Find in file"` when a searchable file is open.
   - Privacy: search queries stay in local React/ProseMirror state and never enter profiler records or logs.
