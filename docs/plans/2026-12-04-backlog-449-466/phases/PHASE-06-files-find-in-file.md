# Phase 6: Files Editor Find-in-File (#463)

- Goal: Add a Find toolbar button, `Cmd/Ctrl+F` scoped find bar, and `"files.find"` command/shortcut-picker/palette entry across TipTap rich Markdown (cross-mark search), read-only `RenderedMarkdownSurface` (nearest-block ownership including `[data-markdown-details-summary]`), and virtualized Pierre source editors (using measured `getLinePosition` reveal, mounted highlight verification, and `"Partial preview"` labeling).
- Round: 6
- Depends on: 5
- Owns: `packages/contracts/src/keybindings.ts`, `apps/web/src/keybindings.ts`, `apps/web/src/components/settings/KeybindingsSettings.logic.ts`, `apps/web/src/components/files/fileFindSource.ts`, `apps/web/src/components/files/fileFindProseMirror.ts`, `apps/web/src/components/files/fileFindDom.ts`, `apps/web/src/components/files/FileFindBar.tsx`, `apps/web/src/components/files/FileEditorToolbar.tsx`, `apps/web/src/components/files/FilePreviewPanel.tsx`, `apps/web/src/components/CommandPalette.tsx`, `docs/user/workspace-ui.md`
- Must not touch: Phases 1–5 exclusive paths.
- Skills: tdd (red-green tests for keybindings, shortcut picker, source matcher, ProseMirror cross-mark plugin, DOM nearest-block search, Pierre mounted highlights, and FilePreviewPanel mode switching); vercel-react-best-practices (review React hooks and DOM effects in `FileFindBar` and `FilePreviewPanel`)
- Read first: `docs/plans/2026-12-04-backlog-449-466/spec.md` (R13); `docs/plans/2026-12-04-files-find-in-file-design.md`; `apps/web/src/components/settings/KeybindingsSettings.logic.ts` (line 273); `apps/web/src/components/files/FilePreviewPanel.tsx` (line 265); `apps/web/src/components/ChatMarkdown.tsx` (line 451); `apps/web/src/components/chat/threadFind/threadFindHighlights.ts` (line 73); `UI.md`
- Checkpoint: Focused tests for `keybindings.test.ts`, `KeybindingsSettings`, `apps/web/src/components/files/`, `CommandPalette`, `vp run check:markdown-links`, and (with staged fixtures) `PATH="/opt/homebrew/opt/rustup/bin:$PATH" vp run check:contracts` all pass.

## Tasks

### Task 6.1: `"files.find"` keybinding contract, shortcut picker, scoped `Mod+F` routing & pure search engines (Source, ProseMirror, DOM)

- Satisfies: R13 (`STATIC_KEYBINDING_COMMANDS` `"files.find"` with no shipped default rule, listed in `KeybindingsSettings.logic.ts:273` so `"files.find"` appears in the shortcut picker on a fresh configuration, shadow-root-aware `isFilesEditorFocus`/`shouldOpenFilesFind` preserving `chat.find`/job-log/keybindings search, `fileFindSource.ts`, `fileFindProseMirror.ts` cross-mark `build **failed**`, `fileFindDom.ts` single nearest-block ownership including `[data-markdown-details-summary]`)
- Depends on: none
- Files: modify `packages/contracts/src/keybindings.ts`; modify `apps/web/src/keybindings.ts`; modify `apps/web/src/components/settings/KeybindingsSettings.logic.ts`; create `apps/web/src/components/files/fileFindSource.ts`; create `apps/web/src/components/files/fileFindProseMirror.ts`; create `apps/web/src/components/files/fileFindDom.ts`
- Interfaces: produces `isFilesEditorFocus`, `shouldOpenFilesFind`, `findSourceMatches`, `createFileFindProseMirrorPlugin`, and `findRenderedMarkdownMatches`, plus `"files.find"` in `KeybindingsSettings.logic.ts`.
- Skills: tdd (red-green tests for every matcher, shortcut picker entry, and keybinding boundary)
- Read first: `packages/contracts/src/keybindings.ts`; `apps/web/src/keybindings.ts`; `apps/web/src/components/settings/KeybindingsSettings.logic.ts` (line 273); `apps/web/src/components/ChatMarkdown.tsx` (line 451); `apps/web/src/components/chat/threadFind/threadFindHighlights.ts` (line 73)
- Tier: standard
- TDD: red-green
- Done when: `vp test run apps/web/src/keybindings.test.ts apps/web/src/components/settings/KeybindingsSettings apps/web/src/components/files/fileFindSource.test.ts apps/web/src/components/files/fileFindProseMirror.test.ts apps/web/src/components/files/fileFindDom.test.ts` exits 0.

Steps

1. [ ] Write failing tests covering: (a) `Mod+F` inside `[data-files-editor-surface]` (including shadow-root active element) triggers `shouldOpenFilesFind`, while chat composer / body focus keeps `shouldOpenChatFind` unchanged; (b) `KeybindingsSettings.logic.ts` includes `"files.find"` in the shortcut picker on a fresh configuration with no custom rules; (c) `fileFindSource.ts` finds all case-insensitive line/col matches across full source; (d) `fileFindProseMirror.ts` finds `build failed` spanning `build **failed**` (`1 of 1`) with exact inline decoration `[from, to]`; (e) `fileFindDom.ts` counts `> build **failed**` as `1 of 1` (NOT 2) AND counts top-level `<details><summary>Release notes</summary></details>` (`[data-markdown-details-summary]`) as `1 of 1`.
2. [ ] Run `vp test run apps/web/src/keybindings.test.ts apps/web/src/components/settings/KeybindingsSettings apps/web/src/components/files/fileFindSource.test.ts apps/web/src/components/files/fileFindProseMirror.test.ts apps/web/src/components/files/fileFindDom.test.ts`. Expected: FAIL.
3. [ ] Add `"files.find"` to `packages/contracts/src/keybindings.ts` (and Rust parity + export fixtures via `node packages/contracts/scripts/export-rust-rpc-fixtures.ts`) and `apps/web/src/components/settings/KeybindingsSettings.logic.ts:273`; implement `isFilesEditorFocus`/`shouldOpenFilesFind` in `apps/web/src/keybindings.ts`; implement `fileFindSource.ts`, `fileFindProseMirror.ts`, and `fileFindDom.ts`.
4. [ ] Run `vp test run apps/web/src/keybindings.test.ts apps/web/src/components/settings/KeybindingsSettings apps/web/src/components/files/fileFindSource.test.ts apps/web/src/components/files/fileFindProseMirror.test.ts apps/web/src/components/files/fileFindDom.test.ts`. Expected: PASS.
5. [ ] Prove the test can fail: temporarily omit `[data-markdown-details-summary]` from `BLOCK_SELECTOR` in `fileFindDom.ts` or omit `"files.find"` from `KeybindingsSettings.logic.ts`, run tests, Expected: FAIL; restore and re-run, Expected: PASS.
6. [ ] Run `vp check`. Expected: exits 0.

### Task 6.2: `FileFindBar`, `FileEditorToolbar` Find button, `FilePreviewPanel` wiring across all 3 surfaces (including Pierre mounted highlights) & mode-switch continuity

- Satisfies: R13 (Find toolbar button with `"Find in file"` label & platform tooltip, `FileFindBar` keyboard controls `Enter`/`Mod+G`/`F3`/`Shift+Enter`/`Esc`, `"Partial preview"` badge when `isTruncated`, Pierre measured `getLinePosition` reveal AND mounted match highlight verification with exact column range + fallback marker after virtualized scroll, TipTap & `RenderedMarkdownSurface` integration, Rendered ↔ Source state continuity, zero query logging)
- Depends on: 6.1
- Files: create `apps/web/src/components/files/FileFindBar.tsx`; modify `apps/web/src/components/files/FileEditorToolbar.tsx`; modify `apps/web/src/components/files/FilePreviewPanel.tsx`
- Interfaces: consumes `shouldOpenFilesFind`, `findSourceMatches`, `createFileFindProseMirrorPlugin`, and `findRenderedMarkdownMatches` from Task 6.1.
- Skills: tdd (red-green tests for toolbar, find bar, all 3 surfaces, Pierre `getLinePosition` reveal + mounted column-range highlight & fallback marker, partial preview badge, and mode-switch continuity); vercel-react-best-practices (review React state/effects in `FileFindBar.tsx` and `FilePreviewPanel.tsx`)
- Read first: `apps/web/src/components/files/FileEditorToolbar.tsx`; `apps/web/src/components/files/FilePreviewPanel.tsx` (line 265); `UI.md`
- Tier: standard
- TDD: red-green
- Done when: `vp test run apps/web/src/components/files/` exits 0.

Steps

1. [ ] Write failing tests covering: (a) `FileEditorToolbar` shows `"Find in file"` button on all text/Markdown files; (b) `FileFindBar` supports `Enter`/`Mod+G`/`F3`, `Shift+Enter`/`Shift+Mod+G`/`Shift+F3`, `Esc` restoring focus, `"No matches"`, `"3 of 12"`, and `"Partial preview"` when `isTruncated`; (c) `FilePreviewPanel` reveals off-viewport line 450 in wrapped Pierre via `getLinePosition` **AND verifies the mounted Pierre source match is highlighted at its exact `[startCol, endCol]` range (both via `CSS.highlights` and via fallback data marker when `CSS.highlights` is absent)**, highlights TipTap cross-mark & `RenderedMarkdownSurface` matches, and preserves `{ open, query }` across Rendered ↔ Source mode switches.
2. [ ] Run `vp test run apps/web/src/components/files/`. Expected: FAIL.
3. [ ] Implement `FileFindBar.tsx` (`>= 12px` typography), add Find button to `FileEditorToolbar.tsx`, and wire `[data-files-editor-surface]`, `Mod+F` handler, TipTap plugin, `RenderedMarkdownSurface` DOM highlight, and Pierre `getLinePosition` reveal + shadow-root mounted match highlighting (with fallback data markers) into `FilePreviewPanel.tsx`.
4. [ ] Run `vp test run apps/web/src/components/files/`. Expected: PASS.
5. [ ] Prove the test can fail: temporarily omit the Pierre mounted highlight/fallback marker after `getLinePosition` scroll, run test, Expected: FAIL; restore and re-run, Expected: PASS.
6. [ ] Run `vp check`. Expected: exits 0.

### Task 6.3: `CommandPalette` `"Find in file"` entry & `docs/user/workspace-ui.md` documentation

- Satisfies: R13 (`CommandPalette` exposes `"Find in file"` when a searchable file is open; `docs/user/workspace-ui.md` updated)
- Depends on: 6.2
- Files: modify `apps/web/src/components/CommandPalette.tsx`; modify `docs/user/workspace-ui.md`
- Interfaces: triggers Files find open event/action consumed by `FilePreviewPanel.tsx`.
- Skills: tdd (red-green CommandPalette visibility & trigger test)
- Read first: `apps/web/src/components/CommandPalette.tsx`; `docs/user/workspace-ui.md`
- Tier: cheap
- TDD: red-green
- Done when: `vp test run apps/web/src/components/CommandPalette`, `vp run check:markdown-links`, and (with staged fixtures) `PATH="/opt/homebrew/opt/rustup/bin:$PATH" vp run check:contracts` exit 0.

Steps

1. [ ] Write failing test asserting `CommandPalette` shows `"Find in file"` when a searchable file is open and omits it when no searchable file is open.
2. [ ] Run `vp test run apps/web/src/components/CommandPalette`. Expected: FAIL.
3. [ ] Wire `"Find in file"` command in `CommandPalette.tsx` and document Find-in-File shortcut and toolbar control in `docs/user/workspace-ui.md`.
4. [ ] Run `vp test run apps/web/src/components/CommandPalette` and `vp run check:markdown-links`. Expected: PASS.
5. [ ] Prove the test can fail: temporarily hide `"Find in file"` unconditionally, run test, Expected: FAIL; restore and re-run, Expected: PASS.
6. [ ] Run `vp check`, stage reviewed fixtures (`git add packages/contracts/fixtures`), verify `PATH="/opt/homebrew/opt/rustup/bin:$PATH" vp run check:contracts` exits 0 against the staged index, run Phase 6 Codex review on the complete staged diff, then commit once atomically with `progress.md`. Expected: exits 0.
