# Plan: Backlog #449–#456, #461, #463–#466 (Stuck Cards, Inbox, Source Control MR, Terminal Mirror, Antigravity, Context Menus, Files Find)

Status: Approved 2026-12-04 (approved via Codex gpt-6.2-astra xhigh review per user instruction)
Spec: spec.md (Status line: Approved 2026-12-04 (approved via Codex gpt-6.2-astra xhigh cross-vendor review), sha256 99ac635d9395)
Repository: this repository
Base: main

## Goal

Deliver all 13 remaining open issues (`#449`, `#450`, `#451`, `#452`, `#453`, `#454`, `#455`, `#456`, `#461`, `#463`, `#464`, `#465`, `#466`) in one verified pull request on branch `plan/backlog-449-466`:

1. Eliminate permanently stuck chat question and approval cards across all 6 providers while preserving live, in-flight, and externally resumable requests (`#451`, `#456`).
2. Fix Sidebar Inbox row accounting and transport-vs-sync notices (`#449`), Source Control Create/View MR navigation with surviving form state and distinct icons (`#450`), and scaled terminal mirror wheel scrolling across all xterm protocols, overflow boundaries, and byte-preserving PTY input (`#461`).
3. Complete post-terms Antigravity alignment: clause 6(a)–(c) copy and host-isolation docs (`#455`), ACP MCP server passthrough (`#454`), opt-in `/usage` status-bar meter with 5-minute server floor, `ProcessAttributionRegistry`, and strict mixed-version gating (`#452`), and isolated user-click-only `agy --input-format stream-json --output-format stream-json` text generation (`#453`).
4. Suppress desktop native browser page/image/link/Inspect menus in release across Windows, macOS, and Linux (`#466`), add environment-scoped Chat and Terminal file context menus with boxed desktop clipboard image bridge (`#464`, `#465`), and add Files editor Find-in-File across TipTap, read-only rendered Markdown, and virtualized Pierre (`#463`).

## Global constraints

- Public repo sensitive-data hygiene: zero real usernames, emails, private hosts, tokens, or local machine paths in code, tests, fixtures, docs, or commits (Global Constraints).
- Profiler, crash, and trace coverage: never log prompt text, terminal text, selected text, search queries, file paths, bearer tokens, or image bytes; register usage and text-generation child processes with `ProcessAttributionRegistry::register_identity` at spawn time and clean up on cancellation; classify new long-running RPCs in `is_long_running` (`apps/server/src/diagnostics/profiler/latency.rs`) (Global Constraints, `AGENTS.md`).
- Windows PE stack budget (`#457`): every `async #[tauri::command]` stays wrapped in a single `box_desktop_command(async move { ... }).await`; never define `#[derive(Deserialize)]` inside an `async fn`; `/STACK:8388608` stays Windows-MSVC-only; never weaken `verify-windows-stack-budget.ts`; post-push CI must verify both Windows x64 and ARM64 symbol-build PE stack budgets on the final SHA (Global Constraints).
- Typography floor: all UI text stays `>= 12px` (`text-xs` or larger, `uiTypography.source.test.ts`) (Global Constraints).
- Contract parity: any change to `packages/contracts` updates Rust parity (`apps/server/src/rpc/methods.rs`, `apps/server/src/auth/scope.rs`, `apps/server/tests/rpc_wire.rs`, `packages/contracts/scripts/export-rust-rpc-fixtures.ts`, `packages/contracts/scripts/export-rust-rpc-fixtures.test.ts` including method, typed-failure, total-fixture, and fingerprint counts), exports and stages updated `packages/contracts/fixtures/*`, verifies `vp run check:contracts` exits 0 against the staged index, reviews the staged phase diff, and then commits once atomically with `progress.md` (Global Constraints).
- macOS Rust toolchain: prefix `cargo`, `vp run typecheck`, and `vp run check:contracts` with `PATH="/opt/homebrew/opt/rustup/bin:$PATH"` (`rustc 1.98.1`).
- Never run `pnpm exec tsc`; run `vp run --filter @bibcode/web test` solo.

## Review focus

- Metadata-only legacy approval recovery surviving a full projection rebuild that clears `projection_pending_approvals`, `projection_threads.pending_approval_count`, and both owning projector cursors (`engine.rs:8930`, `engine.rs:7967`, `engine.rs:16103`) + request-ownership rejection on wrong-thread / already-settled responses (`engine.rs:5887`) -> pinned in Task 1.1 & Task 1.3.
- OpenCode v1 `permission.replied` racing an in-flight HTTP transport loss + OpenCode v2 duplicate in-flight question guard (`runtime.rs:2310`) + detached OpenCode survival vs expiry + lost-session Cancel turn (`ChatView.tsx:7690`) -> pinned in Task 1.2 & Task 1.3.
- Scaled mirror overflowing mount scroll handoff at the `0.5` readability floor + X10 alternate-buffer cursor-key fallback + `onBinary` byte `0x84` through `terminalInput.ts` scheduler -> `orderedTerminalInput.ts` -> `terminal.ts` -> `server_terminal.rs` -> `terminal/input.rs` -> `terminal/writer.rs` -> `pty.rs` (capability-gated for mixed-version safety via `terminalBinaryInput`) -> pinned in Task 2.3.
- Antigravity `agy` bounded path-scoped git reads, 4-boundary fail-closed pre-flight (including unreadable/malformed config and unavailable host sandbox), `ProcessAttributionRegistry`, real WebSocket-connected Stop child reaping (`rpc/session.rs:1691`, `supervised.rs:471`) + server wall-clock deadline against a child ignoring `--print-timeout`, and passing Windows `%TEMP%` under benign `%USERPROFILE%\.agents\skills` -> pinned in Task 3.3, 3.4 & 3.5.
- Desktop native context menu release suppression exercised with pointer/keyboard events on main & preview guest webviews + JS app-menu selection (macOS `WKMenuItemIdentifierLookUp` / `WKMenuItemIdentifierCopyImage`, Windows `spellCheck`), boxed `desktop_bridge_write_clipboard_image` + `permissions/desktop-bridge.toml` parity + synchronous browser `contextMenuFallback.ts` click callback, and post-push Windows x64/ARM64 PE stack gates -> pinned in Task 4.1, 4.2 & 5.1.

## Out of scope

- Replacing Pierre (`@pierre/diffs`) or TipTap, or adding Find & Replace / regex / case-sensitive / whole-word toggles (Spec Non-goals, `#463` P2).
- Free-form prompt proxy or MCP tool forwarding arbitrary prompts to `agy` (Spec Non-goals, Antigravity Terms 6(b)).
- Reading Antigravity OAuth tokens, keyring entries, credential files, or calling Google private quota endpoints (Spec Non-goals, Antigravity Terms 6(a)).
- Changing left-click behavior on Chat `ChangedFilesTree` rows or removing Open DevTools from preview chrome (Spec Non-goals).
- Broad rewrites of `extractTerminalLinks` regexes or allowing UNC/network paths (Spec Non-goals).
- Rewriting shipped default keybindings that older user configs would not receive (Spec Non-goals).

## Sources

- Repository rules: `AGENTS.md` (delivery discipline, sensitive data, profiler coverage, React & `UI.md` review, Rust fmt/clippy, Windows PE stack budget invariants).
- Repository docs: `UI.md`, `docs/architecture/overview.md`, `docs/architecture/rpc-and-orchestration.md`, `docs/testing/cross-platform-validation.md`, `docs/providers/antigravity.md`, `docs/user/workspace-ui.md`, `docs/reference/scripts.md`, `docs/operations/observability.md`.
- Approved companion design notes: `docs/plans/2026-12-04-desktop-native-context-menu-design.md`, `docs/plans/2026-12-04-chat-file-context-menu-design.md`, `docs/plans/2026-12-04-terminal-path-link-context-menu-design.md`, `docs/plans/2026-12-04-files-find-in-file-design.md`.
- External: GitHub issues `#449`, `#450`, `#451`, `#452`, `#453`, `#454`, `#455`, `#456`, `#461`, `#463`, `#464`, `#465`, `#466`; Google Antigravity CLI docs; Microsoft WebView2 `ICoreWebView2ContextMenuItem`; WebKit `WebContextMenuProxyMac.mm`.

## Stack and commands

- Rust server & desktop (`apps/server`, `apps/desktop/src-tauri`): `PATH="/opt/homebrew/opt/rustup/bin:$PATH" cargo test -p bibcode-server <single-filter>`, `PATH="/opt/homebrew/opt/rustup/bin:$PATH" cargo test -p bibcode-desktop`, `PATH="/opt/homebrew/opt/rustup/bin:$PATH" cargo fmt --all --check`, `PATH="/opt/homebrew/opt/rustup/bin:$PATH" cargo clippy --workspace --all-targets -- -D warnings`.
- TypeScript / React / Contracts (`packages/contracts`, `packages/client-runtime`, `apps/web`): `vp test run <file>`, `vp run --filter @bibcode/web test` (solo), `vp check`, `PATH="/opt/homebrew/opt/rustup/bin:$PATH" vp run typecheck`, `vp run check:markdown-links`.
- Contract fixture export & verification order: run `node packages/contracts/scripts/export-rust-rpc-fixtures.ts && node packages/contracts/scripts/export-mcp-tool-fixtures.ts`, review and `git add packages/contracts/fixtures`, run `PATH="/opt/homebrew/opt/rustup/bin:$PATH" vp run check:contracts` (whose `git diff --exit-code --stat -- packages/contracts/fixtures` compares working tree to staged index and passes cleanly), review the complete staged phase diff, and then commit once atomically with `progress.md`.
- Sensitive-data gate: `BIBCODE_SENSITIVE_RANGE="origin/main..HEAD" vp test run scripts/no-sensitive-data.test.ts`.

## Phases

| Phase | File                                                    | Goal                                                                                                                                                                    | Round | Depends on | Tier         |
| ----- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- | ---------- | ------------ |
| 1     | phases/PHASE-01-stuck-chat-cards.md                     | Fix stuck chat question and approval cards end-to-end across SQLite, provider runtimes, RPC, and Chat UI (`#451`, `#456`).                                              | 1     | none       | most capable |
| 2     | phases/PHASE-02-inbox-source-control-terminal-mirror.md | Fix Inbox accounting & notices (`#449`), Source Control MR flow & icons (`#450`), and scaled terminal mirror wheel + ordered binary PTY (`#461`).                       | 2     | 1          | standard     |
| 3     | phases/PHASE-03-antigravity-terms-mcp-usage-textgen.md  | Align Antigravity terms/docs (`#455`), ACP MCP passthrough (`#454`), opt-in usage meter + descriptors + runbooks (`#452`), and isolated `agy` text generation (`#453`). | 3     | 2          | most capable |
| 4     | phases/PHASE-04-desktop-native-context-menu.md          | Implement desktop native context-menu policy across Windows, macOS, and Linux for main and preview webviews (`#466`).                                                   | 4     | 3          | most capable |
| 5     | phases/PHASE-05-chat-and-terminal-file-menus.md         | Add boxed desktop clipboard image bridge + Tauri permission and shared Chat/Terminal file context menus (`#464`, `#465`).                                               | 5     | 4          | standard     |
| 6     | phases/PHASE-06-files-find-in-file.md                   | Add Files editor Find-in-File across TipTap, read-only Markdown, and virtualized Pierre + shortcut picker (`#463`).                                                     | 6     | 5          | standard     |

## File map

| Path or external change                                                             | Action | Phase | Verification                                                                          |
| ----------------------------------------------------------------------------------- | ------ | ----- | ------------------------------------------------------------------------------------- |
| `apps/server/src/persistence/migrations.rs`                                         | modify | 1     | `cargo test -p bibcode-server pending_approval`                                       |
| `apps/server/src/persistence/repositories.rs`                                       | modify | 1     | `cargo test -p bibcode-server pending_approval`                                       |
| `apps/server/src/orchestration/engine.rs`                                           | modify | 1     | `cargo test -p bibcode-server projection`                                             |
| `apps/server/src/provider/opencode/runtime.rs`                                      | modify | 1     | `cargo test -p bibcode-server opencode`                                               |
| `apps/server/src/production/provider_runtime.rs`                                    | modify | 1     | `cargo test -p bibcode-server holds_unsettled_work`                                   |
| `apps/server/src/production/orchestration_rpc.rs`                                   | modify | 1     | `cargo test -p bibcode-server orchestration_rpc`                                      |
| `packages/contracts/src/orchestration.ts`                                           | modify | 1     | `vp run check:contracts`                                                              |
| `apps/web/src/session-logic.ts`                                                     | modify | 1     | `vp test run apps/web/src/session-logic.test.ts`                                      |
| `apps/web/src/components/ChatView.tsx`                                              | modify | 1     | `vp test run apps/web/src/components/ChatView`                                        |
| `packages/client-runtime/src/state/shell.ts`                                        | modify | 2     | `vp test run packages/client-runtime/src/state/shell`                                 |
| `apps/web/src/components/sidebar/inbox/inbox.logic.ts`                              | modify | 2     | `vp test run apps/web/src/components/sidebar/inbox/inbox.logic.test.ts`               |
| `apps/web/src/components/sidebar/inbox/SidebarInboxView.tsx`                        | modify | 2     | `vp test run apps/web/src/components/sidebar/inbox/`                                  |
| `apps/web/src/rightPanelStore.ts`                                                   | modify | 2     | `vp test run apps/web/src/rightPanelStore`                                            |
| `apps/web/src/components/RightPanelTabs.tsx`                                        | modify | 2     | `vp test run apps/web/src/components/RightPanelTabs`                                  |
| `apps/web/src/components/SourceControlPanel.tsx`                                    | modify | 2     | `vp test run apps/web/src/components/SourceControlPanel.test.tsx`                     |
| `apps/web/src/components/pullRequests/PullRequestPanelSurface.tsx`                  | modify | 2     | `vp test run apps/web/src/components/pullRequests/`                                   |
| `apps/web/src/components/GitActionsControl.tsx`                                     | modify | 2     | `vp test run apps/web/src/components/GitActionsControl`                               |
| `packages/contracts/src/terminal.ts`                                                | modify | 2     | `vp run check:contracts`                                                              |
| `packages/client-runtime/src/state/terminalInput.ts`                                | modify | 2     | `vp test run packages/client-runtime/src/state/terminalInput`                         |
| `packages/client-runtime/src/state/orderedTerminalInput.ts`                         | modify | 2     | `vp test run packages/client-runtime/src/state/orderedTerminalInput`                  |
| `packages/client-runtime/src/state/terminal.ts`                                     | modify | 2     | `vp test run packages/client-runtime/src/state/terminal`                              |
| `apps/server/src/terminal/input.rs`                                                 | modify | 2     | `cargo test -p bibcode-server terminal`                                               |
| `apps/server/src/terminal/writer.rs`                                                | modify | 2     | `cargo test -p bibcode-server terminal`                                               |
| `apps/server/src/terminal/pty.rs`                                                   | modify | 2     | `cargo test -p bibcode-server terminal`                                               |
| `apps/server/src/production/server_terminal.rs`                                     | modify | 2     | `cargo test -p bibcode-server server_terminal`                                        |
| `apps/web/src/components/ThreadTerminalPanel.tsx`                                   | modify | 2     | `vp test run apps/web/src/components/ThreadTerminalPanel`                             |
| `apps/web/src/components/settings/ProviderInstanceCard.tsx`                         | modify | 3     | `vp test run apps/web/src/components/settings/`                                       |
| `docs/providers/antigravity.md`                                                     | modify | 3     | `vp run check:markdown-links`                                                         |
| `docs/testing/cross-platform-validation.md`                                         | modify | 3     | `vp run check:markdown-links`                                                         |
| `docs/architecture/rpc-and-orchestration.md`                                        | modify | 3     | `vp run check:markdown-links`                                                         |
| `apps/server/src/provider/antigravity/runtime.rs`                                   | modify | 3     | `cargo test -p bibcode-server antigravity`                                            |
| `apps/server/src/provider_usage/antigravity.rs`                                     | modify | 3     | `cargo test -p bibcode-server provider_usage`                                         |
| `apps/server/src/provider_usage/mod.rs`                                             | modify | 3     | `cargo test -p bibcode-server provider_usage`                                         |
| `packages/contracts/src/environment.ts`                                             | modify | 3     | `vp run check:contracts`                                                              |
| `apps/server/src/http.rs`                                                           | modify | 3     | `cargo test -p bibcode-server http`                                                   |
| `apps/server/src/lifecycle.rs`                                                      | modify | 3     | `cargo test -p bibcode-server lifecycle`                                              |
| `apps/server/src/server_settings/mod.rs`                                            | modify | 3     | `cargo test -p bibcode-server usage_access`                                           |
| `apps/server/src/production/control.rs`                                             | modify | 3     | `cargo test -p bibcode-server usage_access`                                           |
| `apps/web/src/components/status-bar/AppStatusBar.tsx`                               | modify | 3     | `vp test run apps/web/src/components/status-bar/`                                     |
| `apps/web/src/components/settings/StatusBarSettingsSection.tsx`                     | modify | 3     | `vp test run apps/web/src/components/settings/StatusBarSettingsSection.test.tsx`      |
| `packages/contracts/src/settings.ts`                                                | modify | 3     | `vp run check:contracts`                                                              |
| `packages/contracts/src/model.ts`                                                   | modify | 3     | `vp run check:contracts`                                                              |
| `packages/contracts/src/rpc.ts`                                                     | modify | 3     | `vp run check:contracts`                                                              |
| `packages/contracts/scripts/export-rust-rpc-fixtures.ts`                            | modify | 3     | `vp run check:contracts`                                                              |
| `packages/contracts/scripts/export-rust-rpc-fixtures.test.ts`                       | modify | 3     | `vp run check:contracts`                                                              |
| `apps/server/src/rpc/methods.rs`                                                    | modify | 3     | `cargo test -p bibcode-server --test rpc_wire`                                        |
| `apps/server/src/auth/scope.rs`                                                     | modify | 3     | `cargo test -p bibcode-server --test rpc_wire`                                        |
| `apps/server/tests/rpc_wire.rs`                                                     | modify | 3     | `cargo test -p bibcode-server --test rpc_wire`                                        |
| `apps/server/src/git/repository.rs`                                                 | modify | 3     | `cargo test -p bibcode-server commit_context`                                         |
| `apps/server/src/text_generation/mod.rs`                                            | modify | 3     | `cargo test -p bibcode-server text_generation`                                        |
| `apps/server/src/text_generation/antigravity.rs`                                    | create | 3     | `cargo test -p bibcode-server text_generation`                                        |
| `apps/server/src/production/git_vcs.rs`                                             | modify | 3     | `cargo test -p bibcode-server git_vcs`                                                |
| `apps/server/src/diagnostics/profiler/latency.rs`                                   | modify | 3     | `cargo test -p bibcode-server latency`                                                |
| `apps/web/src/components/gitManager/changes/GitManagerChangesView.tsx`              | modify | 3     | `vp test run apps/web/src/components/gitManager/changes/`                             |
| `apps/web/src/components/gitManager/changes/GitManagerCommitBox.tsx`                | modify | 3     | `vp test run apps/web/src/components/gitManager/changes/GitManagerCommitBox.test.tsx` |
| `apps/web/src/components/gitManager/provider/GitManagerCreatePullRequestDialog.tsx` | modify | 3     | `vp test run apps/web/src/components/gitManager/provider/`                            |
| `apps/web/src/state/sourceControlActions.ts`                                        | modify | 3     | `vp test run apps/web/src/state/sourceControlActions.behavior.test.ts`                |
| `apps/web/src/components/Sidebar.tsx`                                               | modify | 3     | `vp test run apps/web/src/components/Sidebar`                                         |
| `apps/desktop/src-tauri/src/native_context_menu_policy.rs`                          | create | 4     | `cargo test -p bibcode-desktop native_context_menu`                                   |
| `apps/desktop/src-tauri/src/native_context_menu.rs`                                 | create | 4     | `cargo test -p bibcode-desktop native_context_menu`                                   |
| `apps/desktop/src-tauri/src/window.rs`                                              | modify | 4     | `cargo test -p bibcode-desktop`                                                       |
| `apps/desktop/src-tauri/src/preview/host.rs`                                        | modify | 4     | `cargo test -p bibcode-desktop`                                                       |
| `apps/desktop/src-tauri/src/bridge.rs`                                              | modify | 5     | `cargo test -p bibcode-desktop`                                                       |
| `apps/desktop/src-tauri/src/lib.rs`                                                 | modify | 5     | `cargo test -p bibcode-desktop`                                                       |
| `apps/desktop/src-tauri/permissions/desktop-bridge.toml`                            | modify | 5     | `cargo test -p bibcode-desktop`                                                       |
| `apps/web/src/contextMenuFallback.ts`                                               | modify | 5     | `vp test run apps/web/src/contextMenuFallback`                                        |
| `apps/web/src/components/files/fileContextMenu.logic.ts`                            | create | 5     | `vp test run apps/web/src/components/files/fileContextMenu.logic.test.ts`             |
| `apps/web/src/components/files/useWorkspaceFileContextMenu.ts`                      | create | 5     | `vp test run apps/web/src/components/files/useWorkspaceFileContextMenu.test.ts`       |
| `apps/web/src/components/markdown/markdownActionFailure.ts`                         | modify | 5     | `vp test run apps/web/src/components/markdown/`                                       |
| `apps/web/src/components/ChatMarkdown.tsx`                                          | modify | 5     | `vp test run apps/web/src/components/ChatMarkdown`                                    |
| `apps/web/src/components/chat/ChangedFilesTree.tsx`                                 | modify | 5     | `vp test run apps/web/src/components/chat/ChangedFilesTree`                           |
| `apps/web/src/components/chat/MessagesTimeline.tsx`                                 | modify | 5     | `vp test run apps/web/src/components/chat/`                                           |
| `apps/web/src/terminal-links.ts`                                                    | modify | 5     | `vp test run apps/web/src/terminal-links.test.ts`                                     |
| `apps/web/src/components/serverCommands/ServerTerminalPanel.tsx`                    | modify | 5     | `vp test run apps/web/src/components/serverCommands/`                                 |
| `packages/contracts/src/keybindings.ts`                                             | modify | 6     | `vp run check:contracts`                                                              |
| `apps/web/src/keybindings.ts`                                                       | modify | 6     | `vp test run apps/web/src/keybindings.test.ts`                                        |
| `apps/web/src/components/settings/KeybindingsSettings.logic.ts`                     | modify | 6     | `vp test run apps/web/src/components/settings/KeybindingsSettings`                    |
| `apps/web/src/components/files/fileFindSource.ts`                                   | create | 6     | `vp test run apps/web/src/components/files/fileFindSource.test.ts`                    |
| `apps/web/src/components/files/fileFindProseMirror.ts`                              | create | 6     | `vp test run apps/web/src/components/files/fileFindProseMirror.test.ts`               |
| `apps/web/src/components/files/fileFindDom.ts`                                      | create | 6     | `vp test run apps/web/src/components/files/fileFindDom.test.ts`                       |
| `apps/web/src/components/files/FileFindBar.tsx`                                     | create | 6     | `vp test run apps/web/src/components/files/FileFindBar.test.tsx`                      |
| `apps/web/src/components/files/FileEditorToolbar.tsx`                               | modify | 6     | `vp test run apps/web/src/components/files/`                                          |
| `apps/web/src/components/files/FilePreviewPanel.tsx`                                | modify | 6     | `vp test run apps/web/src/components/files/FilePreviewPanel`                          |
| `apps/web/src/components/CommandPalette.tsx`                                        | modify | 6     | `vp test run apps/web/src/components/CommandPalette`                                  |
| `docs/user/workspace-ui.md`                                                         | modify | 6     | `vp run check:markdown-links`                                                         |

Shared files reserved for the executor: `progress.md`, `packages/contracts/fixtures/*` (exported, reviewed, staged with `git add packages/contracts/fixtures`, verified with `vp run check:contracts` against the staged index, reviewed as part of the complete staged phase diff, then committed once atomically with `progress.md`), `apps/desktop/src-tauri/Cargo.toml` & `Cargo.lock` (if clipboard image crate added in Phase 5).
Parallel conflicts: none (all 6 phases run sequentially in rounds 1–6 during inline execution; shared files such as `ThreadTerminalPanel.tsx`, `SourceControlPanel.tsx`, `orchestration_rpc.rs`, `provider_runtime.rs`, and `docs/providers/antigravity.md` are edited sequentially by their phase order).

## Traceability

| Requirement | Tasks         |
| ----------- | ------------- |
| R1          | 1.1, 1.2, 1.3 |
| R2          | 1.2           |
| R3          | 1.3           |
| R4          | 2.1           |
| R5          | 2.2           |
| R6          | 2.3           |
| R7          | 3.1           |
| R8          | 3.2           |
| R9          | 3.3           |
| R10         | 3.4, 3.5      |
| R11         | 4.1, 4.2      |
| R12         | 5.1, 5.2, 5.3 |
| R13         | 6.1, 6.2, 6.3 |

## End-to-end verification

### Local pre-push gates (must all pass before push)

- `vp check` exits 0.
- `PATH="/opt/homebrew/opt/rustup/bin:$PATH" vp run typecheck` exits 0.
- With updated `packages/contracts/fixtures/*` staged/committed, `PATH="/opt/homebrew/opt/rustup/bin:$PATH" vp run check:contracts` exits 0.
- `vp run check:markdown-links` exits 0.
- `PATH="/opt/homebrew/opt/rustup/bin:$PATH" cargo fmt --all --check` exits 0.
- `PATH="/opt/homebrew/opt/rustup/bin:$PATH" cargo clippy --workspace --all-targets -- -D warnings` exits 0.
- `PATH="/opt/homebrew/opt/rustup/bin:$PATH" cargo test -p bibcode-desktop` passes (including `find_unboxed_async_tauri_commands`, `permissions/desktop-bridge.toml` parity test at `lib.rs:1599`, and native context-menu policy + real main/preview webview behavioral tests).
- Focused `bibcode-server` tests covering every R1, R2, R3, R6, R8, R9, R10 scenario pass.
- `vp run --filter @bibcode/web test` (run solo) passes.
- `BIBCODE_SENSITIVE_RANGE="origin/main..HEAD" vp test run scripts/no-sensitive-data.test.ts` passes.
- `vercel-react-best-practices` and `UI.md` reviews completed on all changed UI components.
- Final cross-vendor code review by Codex (`gpt-6.2-astra`, `xhigh`) processed via `mstack-receive-review` until mutual agreement.

### Post-push PR CI gates (executed after opening/updating the PR)

- Wait for and record both Windows x64 and Windows ARM64 symbol-build PE stack-budget job results (`scripts/verify-windows-stack-budget.ts`, `.github/workflows/ci.yml:473`) on the final SHA.
- For macOS native desktop CI verification (`ci:full` condition at `.github/workflows/ci.yml:487` and `docs/operations/ci.md:38`), either apply `ci:full` before the final push OR explicitly dispatch `gh workflow run ci.yml --ref plan/backlog-449-466` on the final ref — and in EITHER case wait for both macOS native desktop jobs (`arm64` and `x64`) on that final SHA and require `conclusion == success` for both before declaring completion.

## Risks

- Cross-platform native context menu code (`#466`) compiles conditionally per OS -> keep all classification & filtering logic in platform-independent `native_context_menu_policy.rs`, add release-policy behavioral tests on main & preview guest webviews on macOS, and verify Windows x64/ARM64 and Linux on GitHub CI.
- Windows PE stack budget (`#457`) on new `desktop_bridge_write_clipboard_image` command -> enforce `box_desktop_command` wrapper, top-level `Deserialize` struct, `permissions/desktop-bridge.toml` registration, `cargo test -p bibcode-desktop` static guard, and post-push Windows x64/ARM64 symbol-build PE stack verification.
- Large single PR spanning 6 workstreams -> execute sequentially with clean atomic commits per phase, per-phase focused verification, and per-phase Codex (`gpt-6.2-astra`, `xhigh`) review processed via `mstack-receive-review`.

## Decisions

- P1. Execute all 6 phases sequentially in inline mode on `plan/backlog-449-466` with per-phase Codex (`gpt-6.2-astra`, `xhigh`) code reviews processed via `mstack-receive-review`. Alternatives: parallel worktree lanes (rejected per user instruction "execute plan inline mode" and "the same PR for all issues"). Decided by: user.
- P2. Keep `projection_pending_approvals` migration replay-safe by merging `event.metadata.requestId` in `apply_activities_projector_tx` as well as reconstructing missing rows during migration. Alternatives: one-time migration backfill only (rejected because projection rebuilds overwrite `payload_json`). Decided by: agent's call (verified with Codex R6/R7).

## Appendix: questions record

- 2026-12-04 Q: Separate PRs or one PR? / Recommended: One PR / Decision: User answered "is a new PR , the same PR for all issues".
- 2026-12-04 Q: Approval and review process / Decision: User instructed "always use codex cli to ask for a second opinion or code review with model gpt 6.2 astra effort xhigh. auto approve spects and plans if codex agree then execute plan inline mode. codex approves things for you, be autonomus" and "Always process review with the receive review skill , do not take it for granted use verification principle and discuss with codex until you agree both".
- 2026-12-04 Evidence: Spec Rev 1–8 reviewed with Codex (`gpt-6.2-astra`, `xhigh`) -> `VERDICT: APPROVED` on Rev 8 (`sha256 99ac635d9395`). Plan Rev 1 reviewed by Codex -> all 17 verified findings addressed in Rev 2 (`reviews/plan-review-1.md`).
