# Progress: Shared ACP Oversized Stdout Tolerance, Diagnostics, and Continuation

Plan: plan.md
Spec: spec.md (sha256 7186390c85dc)
Plan status: Approved 2026-11-30
Plan review: round 1: claude (claude-sonnet-5-5, medium, record: writer unknown) & codex (gpt-6.2-sol, xhigh, record: writer unknown), Needs rework -> all 11 Claude + 12 Codex findings fixed; round 2: claude (claude-fable-5-2, high, record: writer unknown), Needs rework -> all 9 verified factual findings fixed
Written by: unknown
Executor: inline
Branch: plan/backlog-444-448

| Task | Title                                                                                                                                                       | Phase | State  | Owner  | Note |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- | ------ | ------ | ---- |
| 1.1  | Buffered 8 MiB stdout reader, `args` stripping during parse, bounded channel, typed `Closed` cause, depth-aware prefix drainer, and allowlisted diagnostics | 1     | Closed | inline |      |
| 1.2  | Typed `errorReason: "line_too_long"` emission and per-session/turn skipped-tool settlement across Antigravity, Cursor, and Grok                             | 1     | Closed | inline |      |
| 2.1  | End-to-end `lastErrorReason` contract, Migration 78, repositories, wire JSON, production supervisor R5 recovery, and `providers.md`                         | 2     | Closed | inline |      |
| 2.2  | Wire `session.lastErrorReason` through `ChatView.tsx` and render `line_too_long` continuation copy in `ThreadErrorBanner`                                   | 2     | Closed | inline |      |

## Log

- 2026-11-30 Task 1.1 started (inline on `plan/backlog-444-448`; skills loaded: `tdd`, `mstack-diagnose`).
- 2026-11-30 Task 1.1 closed. Evidence: RED run failed as expected before implementation (`AcpCloseCause`/`SkippedOversizedNotification` absent); GREEN passed `cargo test -p bibcode-server provider::cursor::acp` (21 passed), `provider_inventory::capabilities` (19 passed), `--test provider_cursor` (28 passed), `--test provider_grok` (5 passed); mutation proof (disabling `\u` escape decoding in `read_json_string`) failed `depth_aware_tokenizer_and_drainer_fail_closed_on_unsafe_or_unbounded_frames` on escaped top-level `id` key and restored to 21/21 pass; `cargo fmt --all --check` and `cargo clippy -p bibcode-server --all-targets -- -D warnings` exited 0.
- 2026-11-30 Task 1.2 started (inline on `plan/backlog-444-448`; skills loaded: `tdd`).
- 2026-11-30 Task 1.2 closed (Phase 1 Checkpoint passed). Evidence: RED runs failed on missing skipped-notification warning/settlement and missing Cursor/Grok `errorReason: "line_too_long"`; mutation proof (no-op `settle_skipped_tools` in `antigravity/runtime.rs`) failed `antigravity_oversized_session_update_warns_filters_and_settles_open_tools_at_turn_end` (`tool-1` settled count 0 vs 1); Phase 1 Checkpoint passed `cargo fmt --all --check`, `cargo clippy -p bibcode-server --all-targets -- -D warnings`, `provider::cursor::acp` (21 passed), `provider::antigravity` (73 passed), `provider::cursor::runtime` (38 passed), `provider::grok` (4 passed), `provider_inventory::capabilities` (19 passed), `--test provider_cursor` (28 passed), `--test provider_grok` (5 passed).
- 2026-11-30 Task 2.1 started (inline on `plan/backlog-444-448`; skills loaded: `tdd`).
- 2026-11-30 Task 2.1 closed. Evidence: RED run failed on missing `last_error_reason` / `SessionErrorState`; GREEN passed `persistence::migrations` (54), `persistence::repositories` (12), `orchestration::engine` (101), `production::provider_runtime` (411), `production::orchestration_rpc` (140), `production::worktree_catalog_rpc`, `--test repositories`, `--test production_provider_runtime` (212), `--test rpc_wire` (16), TS parity (`export-rust-rpc-fixtures.test.ts`, `rpcRustParity.test.ts`, `orchestration.test.ts`, `threadStreamParity.test.ts` — 159 passed), `cargo fmt --all --check`, `cargo clippy -p bibcode-server --all-targets -- -D warnings`, and `vp run check:markdown-links`; mutation proof (retaining `last_error_reason` on turn-start reset) failed `line_too_long_session_error_reason_persists_resets_and_restores_across_notices_and_reconcile` (`Some("line_too_long")` vs `None`) and restored to pass.
- 2026-11-30 Task 2.2 started (inline on `plan/backlog-444-448`; skills loaded: `tdd`, `vercel-react-best-practices`; `UI.md` reviewed).
- 2026-11-30 Task 2.2 closed (Phase 2 Checkpoint passed). Evidence: RED runs failed on `threadErrorAttribution` and `ChatView.test.tsx` (`BiBCode lost its connection to ...` instead of `... sent an update that was too large to display`); GREEN passed `vp test run apps/web/src/components/ChatView.logic.test.ts apps/web/src/components/chat/ThreadErrorBanner.test.tsx apps/web/src/components/ChatView.test.tsx` (355/355 passed); mutation proof (omitting `errorReason` in `ChatView.tsx`) failed all 3 provider `line_too_long` snapshot tests and restored to 355/355 pass; `vp check` and `vp run typecheck` exited 0; reviewed against `vercel-react-best-practices` and `UI.md`.
