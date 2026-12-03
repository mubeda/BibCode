# Git Manager Redesign and Missing Views

Status: Approved 2026-11-30 (approved in chat by the user)
Spec: spec.md (Status line: Approved 2026-11-30 (approved in chat by the user), sha256 4992b12c6235)
Repository: ../../..
Base: main

## Goal

1. Redesign BiBCode's Git Manager across six ordered phases with zero loss of existing actions (verified by automated action-parity tests at both sidebar and full-panel widths plus the compiled React test lane in every phase checkpoint) while removing the header project name chip, keeping the compact environment chip, and excluding all forbidden surfaces (no repo selector, MR/PR tab, Pipelines tab, CI/Pipelines pill, Settings tab, or language selector).
2. Deliver deterministic multi-lane commit graph (`--date-order`, child-before-parent) + all ref pills + `pinnedTips` scope toggles + dedicated server-side OR commit search (`gitManager.searchCommits`), unified 14-item branch menu (including `New worktree` -> `CreateWorktreeDialog`) + `set-upstream` + bounded inline 3-dot `Compare with default` (using `getDiff` range source for pre-parser size ladder), Commit AI message/Review + checkout-correct Open file + Unified/Split/Wrap diff toolbar, Worktrees (Lock/Unlock + verified non-force audited `worktree.removeUnadopted` + Copy path), Stash (`Keep staged`), Reflog + confirmation-bound `rewindsPushed` reset guard, current-environment Repo Overview (with serialized-sign-in batch sync), and post-Reflog multi-step undo (reusing Phase 1's checkout-keyed message + co-authors restoration) + command search.
3. Keep zero background polling or telemetry (mounted positive/negative tests in `gitManagerTelemetry.test.tsx`), strict custom-theme compatibility via derived lane CSS variables (`--git-lane-1`..`--git-lane-8`), and older-client/older-server compatibility via default-false capability flags and closed `GitManagerBlockedCode` safety.

## Global constraints

- Formal supersessions of `docs/plans/git-manager/git-manager-spec.md`: §3.2 (lane commit graph only), §2 Constraint 1's "no repository list" clause & Constraint 2 (current-environment Repo Overview only), §4's centre-route sentence only, §5 (toolbar/sync machine), and §6.1's worktree creation/removal exclusion only; all other constraints remain binding (Formal Supersession, D1).
- `UI.md` binds every view: minimum `text-xs` (12px, enforced via per-view `textSizesBelowTextXs`), no alpha reduction on `text-muted-foreground`, no em dashes (`bibcode/no-em-dash-copy`), `panel-separator` on edges/toolbars, `data-text-surface` on scrollable reading surfaces (R2, Constraints).
- Never copy code from `orca-git-extension` (no `LICENSE` file); design style/layout inspiration only (R2, Non-goals).
- Header removes the old project name chip (`GitManagerToolbar.tsx:702-711`), retains the compact environment chip (`:712-725`), keeps the compact worktree selector in Phases 1-3 until Phase 4 Task 4.3's Worktrees tab passes parity, keeps existing stash creation + list accessible inside Phase 1's Stash tab (upgraded with `Keep staged` in Phase 4), keeps Create tag in Tags tab/menus, preserves `Also push tags` on all push confirmations, routes Phase 1-5 header Undo through checkout-keyed draft+co-authors restoration (`sourceControlDraft.ts`, `sourceControlPanelStore.ts`, `GitManagerCommitBox.tsx`) so Undo from Graph/Stash/Tags never drops co-authors, keeps Repo Overview button visible-disabled with explanation until Phase 5 Task 5.2, and keeps `Show/Hide Pull Requests` in header secondary/overflow (R1, R10, D2, D7).
- `gitManagerTabTransition.ts` exempts `tags`, `stash`, `reflog`, `worktrees`, and `overview` from clean-tree auto-switch to Graph/History; `stashPaneOpen` stays transitional in Task 1.1 and is retired together with `GitManagerPanel.tsx` in Task 1.2 (R1, R7, R8, D7).
- `This branch` (default) and `HEAD` graph scopes use existing `pinnedTips` across first-page, next-page, and retained-page reads (`packages/client-runtime/src/state/gitManager.ts:83`, `GitManagerPanel.tsx:1236`, `GitManagerHistoryView.tsx:406`); `git_manager_log_page` adds `--date-order` (deterministic child-before-parent topological order); drag-rewrite is disabled during search, in `All branches`, and whenever selected scope includes non-HEAD commits (R3, D5).
- OR commit search uses dedicated capability-gated `gitManager.searchCommits` (`is_long_running`, merging 5 sub-queries in `--date-order` with `:(literal)` pathspec magic neutralization, per-query offset cursor, and cross-page SHA deduplication) (R3, D5).
- `GitManagerPanel` receives explicit AI review launcher + host thread/cwd props (`ChatView.tsx:5636,3675`); Review with AI is disabled with reason whenever panel worktree cwd != host thread cwd, standalone, or missing capability; Open file passes `(selectedWorktreeCwd, relativePath)` — opening in the side panel when `selectedWorktreeCwd === threadCwd`, opening in the preferred editor when standalone or another worktree (never silently opening the host thread's copy) (R4, R5, D4).
- `gitManager.compareBranch` caps `aheadCommits`/`behindCommits` at 200 per side (with truncation flags and counts) and returns changed `files` metadata only; individual file diffs load via `gitManager.getDiff` with a new `{ kind: "range", baseRef, headRef, path }` source so Compare inherits `GitManagerDiff`'s 70 MB / 4.4 MB size ladder BEFORE parsing; file/hunk/line staging works in Unified view while Split disables line/hunk staging with `"Switch to Unified view to stage lines or hunks"` (R4, R5, D6).
- `GitManagerBlockedCode` (closed 9-literal union) must NEVER emit new literals to older clients; new refusal reasons use typed `operation_error` `code` (open string at `gitManager.ts:384,567`) or `WorktreeRemovalErrorReason` (`worktree.ts:276-294`) rather than new `GitManagerBlockedCode` literals (R6, Constraints).
- Unadopted worktree removal uses capability-gated unary `worktree.removeUnadopted` (`is_long_running`), a true non-`--force` removal path (never passing `true` force like `repository.rs:2172`), trusted project anchor, fresh adoption/registration checks, a dedicated path-keyed `PathRemovalGuard` in `worktree_catalog/availability.rs` rejecting `acquire_path_admission` during removal and draining in-flight admissions, server-owned completion, `WorktreeRemovalErrorReason` reusing existing `locked`/`protected-target`/`dirty-confirmation-required` + missing unadopted variants, `Warn`-severity `worktree_audit.rs::removal_failure` entries with separate string `mode = "unadopted-git-manager"` (without changing `WorktreeRemovalMode` wire enum), a dedicated Git Manager checkout resolver (`resolve_git_manager_project_id`) using Git-registered worktree matching ONLY as a fallback when no project root or thread matches (disambiguated by `projectId`, leaving `pull_requests/checkout.rs` untouched), updated profiler docs, and `docs/testing/{README,cross-platform-validation,execution-report-template,macos-desktop,linux-desktop,windows-desktop}.md` review (R6, D4, `AGENTS.md`).
- Stash (`GitManagerOperationRequest::StashPush`, tag `stash-push`) keeps message required/non-empty; `keepIndex` is strictly capability-gated (R7).
- Reflog caps reads at 200 entries (`gitManager.getReflog`, local bounded read — NOT `is_long_running`), computes `previousHeadSha` and per-entry `rewindsPushed: boolean | null` (true iff target commit is strictly behind `merge-base(HEAD, upstream)`, `null` when upstream is absent/unknown), and Phase 4 adds confirmation-bound reset guards (`expectedHeadSha`, `allowDirty`, `allowPushed` — absent fields preserve legacy behavior for older clients; present fields are revalidated under the project mutation lock returning `GitManagerOperationError.code` in `"head-moved" | "dirty-worktree-reset-blocked" | "pushed-history-reset-blocked"`) (R8, R10, D7).
- Repo Overview uses capability-gated per-project unary `gitManager.getProjectOverview` (`{ projectId }`, local bounded read — NOT `is_long_running`, resolving registered project ownership BEFORE `acquire_path_admission`, returning `remoteName` + `upstream` + `branch` so untouched rows can batch sync cleanly), fanned out max 4 concurrent, with dedicated `gitManagerBatchRunner.ts` serializing sign-in offers tied to each row through approval/cancel/close/disconnect; zero `gh`/`glab` calls and zero background polling (R9, D3).
- `latency.rs::is_long_running` includes ONLY `gitManager.searchCommits` and `worktree.removeUnadopted` (per `spec.md:193`, `AGENTS.md:145-148`, `latency.rs:1279-1284`); bounded local reads (`compareBranch`, `getReflog`, `getProjectOverview`) stay normal so slow local reads remain visible.
- Real `gitManager*` capability and RPC registration surface: `production/control.rs:3561-3570` (+ key-list test `:10346-10355`) — NOT `lifecycle.rs`/`http.rs` and NOT `SendRequestsUnreadTracker.test.tsx` — plus `gitManagerAvailability.ts:54`, `gitManagerAvailability.test.ts`, `GitManagerPanel.test.tsx:263-266`, `gitManagerTelemetry.test.tsx:171-174`, `packages/shared/src/testSupport.ts`, `packages/contracts/src/environment.test.ts`, `docs/architecture/connection-runtime.md`, `auth/scope.rs`, `rpc/methods.rs`, `rpc/session.rs`, `git_manager_rpc.rs:1186`, `git/manager/guards.rs` (`MUTATING_OPERATIONS` + exact-set test `:647-716`), `git/manager/operations.rs:650,1021` (`is_implemented_through_phase_16`), `packages/contracts/src/{rpc,gitManager,worktree,environment}.ts`, `packages/client-runtime/src/state/gitManager.ts:68`, and ALL THREE hardcoded fixture count pins (`export-rust-rpc-fixtures.ts:1122,1139`, `export-rust-rpc-fixtures.test.ts:101,108,114`, `apps/server/tests/rpc_wire.rs:91,102`).

## Review focus

- Task 1.1 must NOT remove `stashPaneOpen`/`setStashPaneOpen` before Task 1.2 migrates `GitManagerPanel.tsx`, and Task 1.2 must preserve existing stash creation AND wire checkout-keyed message + co-authors restoration for header Undo from Graph/Stash/Tags (pinned by Tasks 1.1 and 1.2).
- `git_manager_log_page` `--date-order` yields child-before-parent ordering; `pinnedTips` flows through first-page (`state/gitManager.ts:83`), next-page, and retained-page reads keyed by scope; `searchCommits` neutralizes pathspec magic (`:(literal)`) and handles unborn/detached repos (pinned by Tasks 2.1 and 2.2).
- `compareBranch` caps commits at 200 per side and delegates file diffs to `getDiff` range source so the 70 MB / 4.4 MB ladder holds before parsing (pinned by Tasks 3.1 and 3.3).
- `worktree.removeUnadopted` uses a true non-force helper, path-keyed `PathRemovalGuard` in `worktree_catalog/availability.rs`, `Warn`-severity audit refusals, and fallback-only `resolve_git_manager_project_id` that leaves shared repos and `pull_requests/checkout.rs` unbroken (pinned by Task 4.1).
- Per-entry `rewindsPushed` and confirmation-bound reset (`"head-moved"`, `"dirty-worktree-reset-blocked"`, `"pushed-history-reset-blocked"`) revalidated under the mutation lock, keeping legacy behavior when fields are absent (pinned by Tasks 4.2, 4.4, and 6.1).
- Every phase checkpoint runs `gitManagerActionParity.test.tsx` at both widths AND the compiled Happy-DOM lane `vp run --filter @bibcode/web test`; every unary-RPC task updates all three fixture count pins + runs `vp check && vp run typecheck` (pinned by Phases 1-6).

## Out of scope

- Repository/project selector or project name chip in the Git Manager header.
- Pipelines tab, MR/PR tab, or any CI/Pipelines pill anywhere in Git Manager or Repo Overview.
- Git Manager Settings tab or language selector.
- Cross-environment Repo Overview or `gh`/`glab` CLI lookups on opening Repo Overview.
- Copying source code from `orca-git-extension`.
- Arbitrary-branch or thread-less AI code review plumbing.
- Split-aware line/hunk staging selection model in Phase 3 (Unified-only with explicit hint in Split).

## Sources

- Repository rules: `AGENTS.md` (RPC wrappers, `latency.rs`, `worktree_audit::record_removal_outcome`, `docs/testing/` runbook maintenance, `vp run check:contracts`, `vp check`, `vp run typecheck`, `cargo fmt`/`clippy`, `vercel-react-best-practices`, `UI.md`).
- Repository docs: `docs/plans/git-manager/git-manager-spec.md` (partially superseded baseline), `docs/architecture/overview.md`, `docs/architecture/connection-runtime.md`, `docs/skills/bibcode-profiler/references/events.md`, `docs/testing/README.md`, `docs/testing/cross-platform-validation.md`, `docs/testing/execution-report-template.md`, `UI.md`.
- External: `https://github.com/mubeda/BibCode/issues/445`. Research: none needed.

## Stack and commands

- **Rust (`apps/server`):** Rust 1.98.1 / Cargo / Tokio / Axum / Git subprocesses
  - Format check: `cargo fmt --all --check`
  - Lint: `cargo clippy -p bibcode-server --all-targets -- -D warnings`
  - Focused tests: `cargo test -p bibcode-server <filter>`
- **Contracts (`packages/contracts`):** TypeScript 7.0.2 / Effect Schema / Vite+
  - Parity & fixtures: `vp run check:contracts` (note: fails while regenerated fixtures differ from committed tree; inspect diff and stage/commit updated fixtures with the task)
- **Client Runtime & Web (`packages/client-runtime`, `apps/web`):** React / TypeScript / Vite+ (`vp`)
  - Focused tests: `vp test run <path>` AND compiled Happy-DOM lane `vp run --filter @bibcode/web test` (every phase checkpoint with mounted React tests, per `docs/testing/README.md:230-241`)
  - Lint & format: `vp check`
  - Typecheck: `vp run typecheck`

## Phases

| Phase | File                                                    | Goal                                                                                                                                                                                                                                                                                                                                                               | Round | Depends on | Tier     |
| ----- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----- | ---------- | -------- |
| 1     | phases/PHASE-01-shell-tokens-sidebar-and-parity.md      | Deliver derived lane CSS tokens, optional `lastCommitAt` (`refs.rs`), shared operation runner, tab/transition migration, checkout-keyed Undo message+co-authors draft restoration, redesigned header/tabs/Branches sidebar, Tags Create tag, Phase 1 Stash tab parity, and parity/telemetry/typography tests                                                       | 1     | none       | standard |
| 2     | phases/PHASE-02-lane-graph-scopes-and-search.md         | Deliver deterministic `--date-order` multi-lane graph, all ref pills, full `pinnedTips` scope keying (`state/gitManager.ts`), dedicated `gitManager.searchCommits` OR search (`is_long_running`, `:(literal)`, unborn/detached tests), and drag-rewrite guards                                                                                                     | 2     | 1          | standard |
| 3     | phases/PHASE-03-branch-menu-compare-and-diff-toolbar.md | Deliver `set-upstream` + bounded 3-dot `compareBranch` + `getDiff` range source (unborn/detached tests), unified 14-item branch menu (`CreateWorktreeDialog`), inline Compare, Commit AI/Review + checkout-correct Open file, and Unified/Split/Wrap diff toolbar                                                                                                  | 3     | 2          | standard |
| 4     | phases/PHASE-04-worktrees-stash-and-reflog-tabs.md      | Deliver Worktrees (`worktree-lock`/`unlock`, true non-force audited `worktree.removeUnadopted` + `PathRemovalGuard` in `availability.rs` + fallback `resolve_git_manager_project_id`, Copy path, retire header selector), Stash (`Keep staged`), Reflog (`max 200`, per-entry `rewindsPushed`, confirmation-bound reset codes), and `docs/testing/` runbook review | 4     | 3          | standard |
| 5     | phases/PHASE-05-repo-overview-and-batch-sync.md         | Deliver current-environment Repo Overview backed by ownership-verified `{ projectId }` `gitManager.getProjectOverview` (max 4 fan-out, unborn/detached tests), 5 filter tiles, health bar, on-demand row checkout, live draft check, serialized-sign-in batch Fetch/Pull/Push, and executable remote client-to-server integration tests                            | 5     | 4          | standard |
| 6     | phases/PHASE-06-reflog-undo-and-command-search.md       | Deliver confirmation-bound reflog multi-step Undo (reusing Phase 1 checkout-keyed draft+co-authors store and Phase 4 reset codes), keyboard command search, UI edge-case repo checks, and final parity/telemetry/compiled verification                                                                                                                             | 6     | 5          | standard |

## File map

| Path or external change                                                             | Action | Phase | Verification                                                                     |
| ----------------------------------------------------------------------------------- | ------ | ----- | -------------------------------------------------------------------------------- |
| `apps/web/src/index.css`                                                            | modify | 1     | `vp check`                                                                       |
| `apps/server/src/git/manager/refs.rs`                                               | modify | 1     | `cargo test -p bibcode-server git::manager::refs`                                |
| `apps/web/src/gitManagerStore.ts`                                                   | modify | 1     | `vp test run apps/web/src/gitManagerStore.test.ts`                               |
| `apps/web/src/gitManagerStore.test.ts`                                              | modify | 1     | `vp test run apps/web/src/gitManagerStore.test.ts`                               |
| `apps/web/src/sourceControlDraft.ts`                                                | modify | 1     | `vp test run apps/web/src/components/gitManager/`                                |
| `apps/web/src/sourceControlPanelStore.ts`                                           | modify | 1     | `vp test run apps/web/src/components/gitManager/`                                |
| `apps/web/src/components/gitManager/gitManagerTabTransition.ts`                     | modify | 1     | `vp test run apps/web/src/components/gitManager/gitManagerTabTransition.test.ts` |
| `apps/web/src/components/gitManager/useGitManagerOperationRunner.ts`                | create | 1     | `vp test run apps/web/src/components/gitManager/`                                |
| `apps/web/src/components/gitManager/GitManagerPanel.tsx`                            | modify | 1     | `vp test run apps/web/src/components/gitManager/`                                |
| `apps/web/src/components/gitManager/GitManagerToolbar.tsx`                          | modify | 1     | `vp test run apps/web/src/components/gitManager/GitManagerToolbar.test.tsx`      |
| `apps/web/src/components/gitManager/branches/GitManagerBranchesSidebar.tsx`         | create | 1     | `vp test run apps/web/src/components/gitManager/branches/`                       |
| `apps/web/src/components/gitManager/tags/GitManagerTagsView.tsx`                    | modify | 1     | `vp test run apps/web/src/components/gitManager/tags/`                           |
| `apps/web/src/components/gitManager/provider/GitManagerCreatePullRequestDialog.tsx` | modify | 1     | `vp test run apps/web/src/components/gitManager/provider/`                       |
| `apps/web/src/components/gitManager/gitManagerActionParity.test.tsx`                | create | 1     | `vp test run apps/web/src/components/gitManager/gitManagerActionParity.test.tsx` |
| `apps/web/src/components/gitManager/gitManagerTelemetry.test.tsx`                   | modify | 1     | `vp test run apps/web/src/components/gitManager/gitManagerTelemetry.test.tsx`    |
| `apps/server/src/git/manager/graph.rs`                                              | modify | 2     | `cargo test -p bibcode-server git::manager::graph`                               |
| `apps/server/src/git/repository.rs`                                                 | modify | 2     | `cargo test -p bibcode-server git::repository`                                   |
| `apps/web/src/components/gitManager/history/gitManagerLaneGraph.ts`                 | create | 2     | `vp test run apps/web/src/components/gitManager/history/`                        |
| `apps/web/src/components/gitManager/history/GitManagerCommitList.tsx`               | modify | 2     | `vp test run apps/web/src/components/gitManager/history/`                        |
| `apps/web/src/components/gitManager/history/GitManagerHistoryView.tsx`              | modify | 2     | `vp test run apps/web/src/components/gitManager/history/`                        |
| `apps/web/src/components/CreateWorktreeDialog.tsx`                                  | modify | 3     | `vp test run apps/web/src/components/CreateWorktreeDialog.test.tsx`              |
| `apps/web/src/components/gitManager/branches/GitManagerBranchContextMenu.tsx`       | create | 3     | `vp test run apps/web/src/components/gitManager/branches/`                       |
| `apps/web/src/components/gitManager/dialogs/GitManagerSetUpstreamDialog.tsx`        | create | 3     | `vp test run apps/web/src/components/gitManager/dialogs/`                        |
| `apps/web/src/components/gitManager/history/GitManagerBranchCompareView.tsx`        | create | 3     | `vp test run apps/web/src/components/gitManager/history/`                        |
| `apps/web/src/components/ChatView.tsx`                                              | modify | 3     | `vp test run apps/web/src/components/ChatView.test.tsx`                          |
| `apps/web/src/components/gitManager/changes/GitManagerChangesView.tsx`              | modify | 3     | `vp test run apps/web/src/components/gitManager/changes/`                        |
| `apps/web/src/components/gitManager/changes/GitManagerCommitBox.tsx`                | modify | 3     | `vp test run apps/web/src/components/gitManager/changes/`                        |
| `apps/web/src/components/gitManager/diff/GitManagerDiffToolbar.tsx`                 | create | 3     | `vp test run apps/web/src/components/gitManager/diff/`                           |
| `apps/web/src/components/gitManager/changes/GitManagerDiffPane.tsx`                 | modify | 3     | `vp test run apps/web/src/components/gitManager/changes/`                        |
| `apps/web/src/components/gitManager/history/GitManagerCommitDetail.tsx`             | modify | 3     | `vp test run apps/web/src/components/gitManager/history/`                        |
| `apps/web/src/components/gitManager/stash/GitManagerStashDiff.tsx`                  | modify | 3     | `vp test run apps/web/src/components/gitManager/stash/`                          |
| `apps/server/src/worktree_catalog/availability.rs`                                  | modify | 4     | `cargo test -p bibcode-server worktree_catalog::availability`                    |
| `apps/server/src/production/worktree_catalog_rpc.rs`                                | modify | 4     | `cargo test -p bibcode-server production::worktree_catalog_rpc`                  |
| `apps/server/src/diagnostics/profiler/worktree_audit.rs`                            | modify | 4     | `cargo test -p bibcode-server diagnostics::profiler::worktree_audit`             |
| `apps/web/src/components/gitManager/worktrees/GitManagerWorktreesView.tsx`          | create | 4     | `vp test run apps/web/src/components/gitManager/worktrees/`                      |
| `apps/web/src/components/gitManager/stash/GitManagerStashView.tsx`                  | create | 4     | `vp test run apps/web/src/components/gitManager/stash/`                          |
| `apps/web/src/components/gitManager/reflog/GitManagerReflogView.tsx`                | create | 4     | `vp test run apps/web/src/components/gitManager/reflog/`                         |
| `apps/web/src/components/gitManager/rewrite/GitManagerResetDialog.tsx`              | modify | 4     | `vp test run apps/web/src/components/gitManager/rewrite/`                        |
| `docs/skills/bibcode-profiler/references/events.md`                                 | modify | 4     | `vp run check:markdown-links`                                                    |
| `docs/architecture/overview.md`                                                     | modify | 4     | `vp run check:markdown-links`                                                    |
| `docs/testing/README.md`                                                            | modify | 4     | `vp run check:markdown-links`                                                    |
| `docs/testing/cross-platform-validation.md`                                         | modify | 4     | `vp run check:markdown-links`                                                    |
| `docs/testing/execution-report-template.md`                                         | modify | 4     | `vp run check:markdown-links`                                                    |
| `apps/web/src/components/gitManager/overview/GitManagerRepoOverviewView.tsx`        | create | 5     | `vp test run apps/web/src/components/gitManager/overview/`                       |
| `apps/web/src/components/gitManager/overview/gitManagerBatchRunner.ts`              | create | 5     | `vp test run apps/web/src/components/gitManager/overview/`                       |
| `apps/web/src/components/gitManager/undo/GitManagerUndoDialog.tsx`                  | create | 6     | `vp test run apps/web/src/components/gitManager/undo/`                           |
| `apps/web/src/components/gitManager/command/GitManagerCommandSearch.tsx`            | create | 6     | `vp test run apps/web/src/components/gitManager/command/`                        |

Shared files reserved for the executor (updated sequentially across Phases 1-6; zero parallel phases exist in this plan): `progress.md`, `packages/contracts/src/{gitManager,worktree,rpc,environment,environment.test}.ts`, `packages/contracts/scripts/export-rust-rpc-fixtures{.ts,.test.ts}`, `packages/contracts/fixtures/`, `packages/shared/src/testSupport.ts`, `packages/client-runtime/src/state/gitManager.ts`, `apps/web/src/components/gitManager/{gitManagerAvailability.ts,gitManagerAvailability.test.ts,GitManagerPanel.test.tsx}`, `apps/server/src/production/{git_manager_rpc,control}.rs`, `apps/server/src/git/manager/{operations,guards}.rs`, `apps/server/src/{auth/scope,rpc/methods,rpc/session,diagnostics/profiler/latency}.rs`, `apps/server/tests/rpc_wire.rs`, `docs/architecture/connection-runtime.md`.
Parallel conflicts: none (Phases 1-6 run in sequential Rounds 1-6).

## Traceability

| Requirement | Tasks                   |
| ----------- | ----------------------- |
| R1          | 1.1, 1.2, 4.3, 5.2, 6.1 |
| R2          | 1.1, 1.2, 2.2           |
| R3          | 2.1, 2.2                |
| R4          | 3.1, 3.2, 3.3           |
| R5          | 3.1, 3.3                |
| R6          | 4.1, 4.3                |
| R7          | 4.2, 4.4                |
| R8          | 4.2, 4.4                |
| R9          | 5.1, 5.2                |
| R10         | 1.2, 4.2, 6.1           |

## End-to-end verification

- `cargo fmt --all --check` and `cargo clippy -p bibcode-server --all-targets -- -D warnings` exit 0.
- `vp run check:contracts` exits 0 with all updated `WsRpcGroup` method, typed-failure, and total fixture counts cleanly committed.
- Focused Rust tests pass for `git::repository`, `git::manager::{refs,graph,operations,guards}` (including `MUTATING_OPERATIONS` exact-set test), `worktree_catalog::availability`, `production::{git_manager_rpc,worktree_catalog_rpc,control}` (including `control.rs:10346` capability key-list test, unborn/detached/zero-remote tests, shared-repo & PR-checkout ownership tests, and multi-worktree RPC integration test in Task 5.2), `diagnostics::profiler::{worktree_audit,latency}`, `auth::scope`, and `--test rpc_wire`.
- Focused web tests pass for `apps/web/src/components/gitManager/` (including `gitManagerActionParity.test.tsx` at both sidebar and full-panel widths, mounted positive/negative `gitManagerTelemetry.test.tsx`, `gitManagerTabTransition.test.ts`, per-view `textSizesBelowTextXs` checks, custom light/dark theme token checks, unborn/detached/zero-remotes checks, `CreateWorktreeDialog.test.tsx`, `ChatView.test.tsx`, and mounted remote-project capability-downgrade / interruption integration test in `GitManagerRepoOverviewView.test.tsx`), plus the compiled Happy-DOM lane `vp run --filter @bibcode/web test`.
- `vp check`, `vp run typecheck`, and `vp run check:markdown-links` exit 0.
- Changed React components/hooks reviewed against `vercel-react-best-practices` and `UI.md`; profiler coverage confirmed (`latency.rs::is_long_running` ONLY for `gitManager.searchCommits` and `worktree.removeUnadopted`; `worktree_audit::record_removal_outcome` on every unadopted removal outcome with `Warn`-severity user refusals; profiler docs + `docs/testing/{README,cross-platform-validation,execution-report-template,macos-desktop,linux-desktop,windows-desktop}.md` reviewed and updated).

## Risks

- Action parity regressions during Phase 1 shell rewrite or Phase 4 worktree-selector retirement -> mitigated by keeping stash creation in Phase 1's Stash tab, moving checkout-keyed Undo draft+co-authors restoration into Phase 1.2, keeping header worktree selector until Task 4.3 passes parity, and running `gitManagerActionParity.test.tsx` at both widths + compiled Happy-DOM lane in EVERY phase checkpoint.
- Reset/Undo acting on a stale HEAD or discarding pushed commits -> mitigated by per-entry `rewindsPushed` and confirmation-bound `expectedHeadSha`, `allowDirty`, `allowPushed` revalidated under the mutation lock with explicit refusal codes (Tasks 4.2, 4.4, 6.1).
- Destructive unadopted worktree removal bypassing non-force or admission fencing -> mitigated by true non-force helper (not `repository.rs:2172`), trusted anchor, path-keyed `PathRemovalGuard` in `worktree_catalog/availability.rs`, server-owned completion, and `Warn`-severity audit refusals (Task 4.1).
- Breaking older clients on closed `GitManagerBlockedCode` union or breaking hardcoded fixture counts -> mitigated by typed `operation_error` `code` / `WorktreeRemovalErrorReason` and updating all three fixture count pins on every new unary RPC.

## Decisions

- P1. Run all six phases sequentially (Rounds 1-6) matching `#445`'s phase order and sharing the contract/RPC registration spine cleanly without parallel merge conflicts; split Phases 3 and 4 into behavior-scoped tasks (`3.1`/`3.2`/`3.3` and `4.1`/`4.2`/`4.3`/`4.4`) so every task fits one fresh agent session. Alternatives: parallelizing Phases 4 and 5 (collides on `GitManagerPanel.tsx`, `git_manager_rpc.rs`, `guards.rs`, and `rpc.ts`). Decided by: agent's call (outline approved by user 2026-11-30; tasks refined after Plan Reviews Round 1 and Round 2).
- P2. Keep all fourteen tasks on `standard` tier; no `most capable` flagged models are needed. Decided by: agent's call (outline approved by user 2026-11-30).

## Appendix: questions record

- 2026-11-30 Evidence: Verified `refs.rs:46,413`, `GitManagerPanel.tsx:197,270,309,964,1236`, `GitManagerChangesView.tsx:286,564,624,906`, `GitManagerCommitBox.tsx:94,211`, `sourceControlPanelStore.ts:8-15`, `GitManagerCreatePullRequestDialog.tsx:163`, `CreateWorktreeDialog.tsx:94`, `ChatView.tsx:3675,5636`, `control.rs:3561,10346`, `worktree_catalog/availability.rs:568,1517`, `pull_requests/checkout.rs:144,239,250`, `operations.rs:307,650,1021,1992`, `latency.rs:1279`, `worktree.ts:276-294`, `gitManager.ts:123-149,384,567`, `export-rust-rpc-fixtures.ts:1083-1139`, `docs/testing/cross-platform-validation.md:3821` / Decision: Folded all Round 1 and Round 2 findings into Phases 1-6.
- 2026-11-30 Q: Approve Phase 3 outlines across all 4 plan folders? / Recommended: Approve / Decision: Approved by user.
