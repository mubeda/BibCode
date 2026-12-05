# Progress: Backlog #449–#456, #461, #463–#466

Plan: plan.md
Spec: spec.md (sha256 99ac635d9395)
Plan status: Approved 2026-12-04
Plan review: Codex gpt-6.2-astra xhigh, round 6, APPROVED
Written by: unknown
Executor: inline
Branch: plan/backlog-449-466

| Task | Title                                                                                                                                                                              | Phase | State  | Owner  | Note |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- | ------ | ------ | ---- |
| 1.1  | Composite-PK `projection_pending_approvals` migration, replay-safe metadata fallback & startup recovery                                                                            | 1     | Closed | inline |      |
| 1.2  | Typed `ProviderRuntimeError` states, OpenCode v1 & v2 reply ordering, `holds_unsettled_work` & idle-suspension guard                                                               | 1     | Closed | inline |      |
| 1.3  | Wire-level `pendingRequestDisposition` RPC contract, detached OpenCode & lost-session Cancel turn, and Chat `X` / two-blocker recovery                                             | 1     | Closed | inline |      |
| 2.1  | Inbox unknown-row accounting, transport-vs-sync cause split & multi-env partial notices (#449)                                                                                     | 2     | Closed | inline |      |
| 2.2  | Source Control Create/View MR in Pull Request tab, lifted state, return target & distinct icons (#450)                                                                             | 2     | Closed | inline |      |
| 2.3  | Scaled terminal mirror wheel routing, overflowing mount boundary & ordered byte-preserving `onBinary` PTY write (#461)                                                             | 2     | Closed | inline |      |
| 3.1  | Antigravity Settings Card & Docs Clause 6(a)–(c) Terms and Host-Isolation Boundary (#455)                                                                                          | 3     | Closed | inline |      |
| 3.2  | Antigravity ACP MCP server passthrough gated on `mcpCapabilities.http` (#454)                                                                                                      | 3     | Closed | inline |      |
| 3.3  | Opt-in Antigravity status-bar usage meter, descriptors, consent persistence, `ProcessAttributionRegistry`, 5-min floor & living docs (#452)                                        | 3     | Closed | inline |      |
| 3.4  | Server-side isolated `agy` text generation (`stream-json`, pre-flight isolation, bounded Git reads, `ProcessAttributionRegistry`, UTF-8 sanitizers & 215-method RPC parity) (#453) | 3     | Closed | inline |      |
| 3.5  | Web callers for commit, PR, and focus-preserving Sidebar thread-title generation with real Stop cancellation (#453)                                                                | 3     | Closed | inline |      |
| 4.1  | Pure `native_context_menu_policy.rs` and platform item classifiers (Windows, Linux, macOS)                                                                                         | 4     | Open   |        |      |
| 4.2  | Attach platform native hooks to main (`window.rs`) and preview guest (`preview/host.rs`) webviews & release-policy behavioral verification                                         | 4     | Open   |        |      |
| 5.1  | Boxed `desktop_bridge_write_clipboard_image` command, Tauri permission allowlist & shared `fileContextMenu` builder/runner (#464, #465)                                            | 5     | Open   |        |      |
| 5.2  | Chat `ChangedFilesTree` / `MessagesTimeline` & `ChatMarkdown` file menus + remote Download caller + zero path logging (#464)                                                       | 5     | Open   |        |      |
| 5.3  | Terminal wide-char cell hit-testing, capture-phase TUI interception & `ServerTerminalPanel` workspace gating (#465)                                                                | 5     | Open   |        |      |
| 6.1  | `"files.find"` keybinding contract, shortcut picker, scoped `Mod+F` routing & pure search engines (Source, ProseMirror, DOM)                                                       | 6     | Open   |        |      |
| 6.2  | `FileFindBar`, `FileEditorToolbar` Find button, `FilePreviewPanel` wiring across all 3 surfaces (including Pierre mounted highlights) & mode-switch continuity                     | 6     | Open   |        |      |
| 6.3  | `CommandPalette` `"Find in file"` entry & `docs/user/workspace-ui.md` documentation                                                                                                | 6     | Open   |        |      |

## Log

- 2026-12-04 07:45 Spec approved by Codex (`gpt-6.2-astra`, `xhigh`, Round 8, `VERDICT: APPROVED`, `sha256 99ac635d9395`). Plan drafted across 6 phases (19 tasks) for single-PR inline delivery on `plan/backlog-449-466`.
- 2026-12-04 08:04 Processed Codex plan review R1 (`reviews/plan-review-1.md`, `record: writer unknown`): verified and fixed all 17 findings against HEAD `497de8aac`.
- 2026-12-04 08:29 Plan approved by Codex (`gpt-6.2-astra`, `xhigh`, Round 6, `VERDICT: APPROVED`). Executor: inline.
- 2026-12-04 08:29 1.1 In progress. Owner: inline.
- 2026-12-04 08:52 1.1 Closed. Evidence: `cargo test -p bibcode-server --lib persistence::migrations::tests` (56/56 ok), `cargo test -p bibcode-server --lib orchestration::engine::agent_status_tests` (26/26 ok).
- 2026-12-04 08:53 1.2 In progress. Owner: inline.
- 2026-12-04 09:12 1.2 Closed. Evidence: `v1_permission_retry_succeeds_after_unconfirmed_http_failure_and_confirmed_sse_wins`, `v1_and_v2_duplicate_in_flight_questions_return_response_in_flight`, `session_is_confirmed_idle_returns_false_while_approval_or_user_input_is_open` (3/3 ok).
- 2026-12-04 09:12 1.3 In progress. Owner: inline.
- 2026-12-04 09:33 1.3 Closed. Evidence: `orchestration_rpc` (139/139 ok), `mcp_tools_tests::thread_actions` (19/19 ok), `repositories` integration test ok, `vp run check:contracts` ok, `vp run typecheck` (11/11 ok), `session-logic.test.ts` (131/131), `ComposerPendingUserInputPanel.test.tsx` (18/18), `ChatComposer.test.tsx` (165/165), `ChatView.hooks.test.tsx` (226/226). Under Phase 1 Codex review.
- 2026-12-04 21:06 Phase 1 APPROVED by Codex (`gpt-6.2-astra`, `xhigh`, Round 34, `VERDICT: APPROVED`). All Clippy (`-D warnings`) and server unit/integration suites green.
- 2026-12-04 23:33 Phase 2 (Tasks 2.1 #449, 2.2 #450, 2.3 #461) APPROVED by Codex (`gpt-6.2-astra`, `xhigh`, Round 6, `VERDICT: APPROVED`). Evidence: `vp check` (0 warnings / 0 errors across 2602 files), `vp run typecheck` (10/10), `vp run check:contracts` (7/7, `rpc_wire` 16/16), `vp run check:markdown-links`, `cargo clippy -p bibcode-server --all-targets -- -D warnings`, `cargo fmt --all --check`, `server_terminal::input_admission_tests::` (15/15), `remote_update_rpc` (1/1), `ThreadTerminalPanel.mirrorWheel.xterm.test.tsx` (7/7), `ThreadTerminalPanel.interactions.test.tsx` (344/344), `rightPanelStore.test.ts` (72/72), `PullRequestPanelSurface.test.tsx` (16/16), `GitManagerCreatePullRequestDialog.test.tsx` (54/54), `inbox.logic.test.ts` (28/28), `SidebarInboxView.test.tsx` (2/2), `shell-sync.test.ts` (15/15), `terminalInput.test.ts` (36/36), `orderedTerminalInput.test.ts` (17/17).
- 2026-12-05 07:01 Phase 3 (Tasks 3.1 #455, 3.2 #454, 3.3 #452, 3.4 & 3.5 #453) Closed. Reviewed with Codex (`gpt-6.2-astra`, `xhigh`) through Round 21 (`#455`, `#454`, `#452`, and profiler coverage cleared; `#453` hardened across all real findings including `agy acp --process-per-session` for HTTP MCP, Windows KB5121003 `.9168`, Windows drive-stripped permission normalization, full 31-key grant validation, monotonic 5-min floor, connected WebSocket Stop cancellation test; then capped under `mstack-receive-review` Rule 11 + Coordinator Duty 5 and simplified to single-open `read_native_plugin_manifest` with zero `#[cfg(test)]` hooks). Evidence: `text_generation::antigravity` (6/6), `antigravity_chat_with_http_mcp_uses_process_per_session_and_respects_capability` & `an_antigravity_chat_runs_agy_acp_in_the_checkout_for_any_instance` (2/2), `cargo clippy -p bibcode-server --all-targets -- -D warnings`, `cargo fmt --all --check`, `vp check` (0 warnings / 0 errors across 2603 files), `vp run typecheck`, `vp run check:contracts` (215 methods, 447 typed failures, 589 fixtures, `rpc_wire` 16/16), `session.test.ts` + `GitManagerCreatePullRequestDialog.test.tsx` + `SourceControlPanel.test.tsx` (220/220).
