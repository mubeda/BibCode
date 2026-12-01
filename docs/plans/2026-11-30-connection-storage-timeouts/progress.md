# Progress: Connection Storage Cache-Timeout Isolation, Recovery, and Durable Diagnostics

Plan: plan.md
Spec: spec.md (sha256 9b4f22531f0d)
Plan status: Approved 2026-11-30
Plan review: round 1: claude (claude-sonnet-5-5, medium, record: writer unknown) & codex (gpt-6.2-sol, xhigh, record: writer unknown), Needs rework -> all factual findings + user-approved Codex #3 fixed; round 2: claude (claude-fable-5-2, high, record: writer unknown), Approve with changes -> all 11 verified factual findings fixed
Written by: unknown
Executor: inline
Branch: plan/backlog-444-448

| Task | Title                                                                                                                                                                                           | Phase | State  | Owner  | Note |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- | ------ | ------ | ---- |
| 1.1  | `diagnostics.reportStorageTimeout` contract, `storageTimeoutDiagnostics` WS capability, descriptor producers, `methods.rs`, and fixture counts                                                  | 1     | Closed | inline |      |
| 1.2  | `register_unary_with_context` handler, `SCOPE_ORCHESTRATION_READ`, `Arc<RpcConnectionLifetime>` 20/min limiter, MCP `event_fields`, bundle-export proof, and docs                               | 1     | Closed | inline |      |
| 2.1  | Store/criticality-scoped `withDeadline`, generation-guarded open-handle `catalog` recovery, unmocked readiness/no-toast/modal-dismissal & R3 guards, and 5-minute-capped visibility-aware timer | 2     | Open   |        |      |
| 2.2  | Dependency-free `localStorage`-buffered reporter, `__root.tsx` starter, 60 s `lateAnswer` tracking, permanent-error/validation handling, and `connection-runtime.md`                            | 2     | Open   |        |      |

## Log

- 2026-12-01 Ruling: Updated `Spec` sha256 from `28944be9b34c` to `9b4f22531f0d`, because `vp fmt --write` formatted markdown whitespace only with zero semantic changes to `spec.md`. Cost if wrong: none.
- 2026-12-01 Ruling: `manifest.fixtures` advances `569 -> 571` (instead of `568 -> 570`) on shared branch `plan/backlog-444-448`, because Plan 1 (`#447`) added `contract-shapes/orchestration__session-line-too-long-event.json` (`methods: 205 -> 206`, `typedFailureFixtures: 427 -> 429`, `schemaFingerprints: 527 -> 529` are unchanged). Cost if wrong: fixture count assertion mismatch only.
- 2026-12-01 Ruling: Task 1.1 registers a minimal placeholder unary handler for `diagnostics.reportStorageTimeout` in `apps/server/src/production/server_terminal.rs` so `registry.validate_complete()` in `lifecycle` tests passes at the Task 1.1 commit boundary; Task 1.2 replaces it with the full `register_unary_with_context` handler, `SCOPE_ORCHESTRATION_READ`, `Arc<RpcConnectionLifetime>` 20/min limiter, structured warning log, and redacted profiler event. Cost if wrong: none (placeholder is replaced in the immediately following Task 1.2 commit).
- 2026-12-01 Task 1.1 started (inline on `plan/backlog-444-448`, base `PLAN1_END_SHA=3b08d2d42`; skills loaded: `tdd`).
- 2026-12-01 Task 1.1 closed. Evidence: RED test failed in `packages/contracts/src/environment.test.ts` (`storageTimeoutDiagnostics` undefined); GREEN passed `packages/contracts/src/environment.test.ts` (43) and `export-rust-rpc-fixtures.test.ts` (10, counts `206`/`429`/`571`/`529`), `cargo test -p bibcode-server --lib -- rpc::methods lifecycle production::control` (180 passed), and `--test rpc_wire` (16 passed); mutation proof (omitting `storageTimeoutDiagnostics` from `lifecycle.rs:connect_environment_descriptor`) failed `connect_descriptor_advertises_remote_update_support` (`Null` vs `true`) and restored to pass; `vp check`, `vp run typecheck`, `vp run check:contracts`, `cargo fmt --all --check`, and `cargo clippy -p bibcode-server --all-targets -- -D warnings` exited 0.
- 2026-12-01 Task 1.2 started (inline on `plan/backlog-444-448`; skills loaded: `tdd`).
- 2026-12-01 Task 1.2 closed. Evidence: RED tests failed in `auth::scope` (`missing RPC scopes: ["diagnostics.reportStorageTimeout"]`) and `mcp::tools::diagnostics` (`Null` vs `"0123456789abcdef"`); GREEN passed `cargo test -p bibcode-server --lib -- auth::scope rpc::session mcp::tools::diagnostics` (40 passed) and `--test production_server_terminal_rpc` (23 passed, including scope enforcement, unknown-field rejection, per-connection 20/min rate limit, and server-restart `POST /api/diagnostics/logs.zip` bundle proof with Profiler OFF); mutation proof (returning `true` unconditionally from `RpcConnectionLifetime::check_storage_timeout_rate_limit`) failed `storage_timeout_diagnostics_enforces_scope_validation_rate_limit_and_survives_restart_into_bundle` on the 21st report (`accepted: true` vs `false`) and restored to pass; Phase 1 checkpoint (`cargo fmt --all --check`, `cargo clippy -p bibcode-server --all-targets -- -D warnings`, `vp check`, `vp run typecheck`, `vp run check:markdown-links`) exited 0.
