# Connection Storage Cache-Timeout Isolation, Recovery, and Durable Diagnostics

Status: Approved 2026-11-30 (approved in chat by the user)
Spec: spec.md (Status line: Approved 2026-11-30 (approved in chat by the user), sha256 28944be9b34c)
Repository: ../../..
Base: main

## Goal

1. Slow or hung best-effort IndexedDB cache (`shell`, `thread`) and `catalog` quarantine operations fail locally without opening the blocking recovery modal, showing a toast, or flipping `data-connection-store` away from `ready`.
2. Blocking `open` and IndexedDB-backed `catalog` timeouts keep honest **Quit BiBCode and open it again** guidance (no Reload button on timed-out modals), while an established runtime with an open database handle automatically restores `ready` health when a subsequent blocking `catalog` operation started after the timeout succeeds.
3. Every missed IndexedDB deadline leaves a correlated, content-free durable diagnostic record in persistent server warning logs (verified to reach exported diagnostics bundles with Profiler off, plus redacted profiler events allowlisted for MCP diagnostics when Profiler is on), wired from the app root (`__root.tsx`) with pre-connect `open` timeouts buffered in bounded `localStorage` until the next capable primary connect (or on hosted static pages / remote-only pages without a primary target, the currently active connected remote environment advertising `storageTimeoutDiagnostics`).

## Global constraints

- Existing IndexedDB deadline is `CONNECTION_DATABASE_DEADLINE_MS = 10_000` ms (`apps/web/src/connection/databaseHealth.ts:14`); visibility-aware hidden-tab pause extension is capped at `300_000` ms (5 minutes wall-clock elapsed from request start) (R4, D4, Constraints).
- `withDeadline` accepts explicit `store` and `criticality`: `readDatabaseValue` accepts explicit `criticality` (`"blocking"` at `storage.ts:506` catalog read, `"cache"` at `:964,1000` shell/thread reads); `writeDatabaseValue` is always `"cache"` (`storage.ts:514` quarantine write, `:991,1033` shell/thread writes); `open`, `compare`, and `compareAndSetDatabaseValue` (`:511-512`) remain `"blocking"` (R1, D1).
- Automatic `ready` recovery tracks `timeoutSource: "open" | "catalog" | "delete"` and `timeoutGeneration` in `databaseHealth.ts` and applies ONLY when a blocking `catalog` operation started AFTER a `"catalog"` timeout completes on an established open handle — never late `open` callbacks (`storage.ts:249-250`, which keep closing even after the 60 s diagnostic window expires), stale pre-timeout ops, `shell`/`thread`/quarantine successes, or `incompatible` states (R2, D2).
- Timed-out recovery dialogs keep **Quit BiBCode and open it again** + **Copy diagnostics**, with NO **Reload** button and NO destructive reset button (`docs/architecture/connection-runtime.md:485-488`, already satisfied by `ConnectionDatabaseRecoveryDialog.tsx:119-123,201` and preserved by regression tests) (R3, D2).
- DOM readiness attribute is `<html data-connection-store="pending|ready|failed">` (`apps/web/src/connection/connectionStoreReadiness.ts:11`) (Constraints).
- All 6 `DeadlineOperation` values (`storage.ts:129`) map explicitly onto wire `operation: "open" | "read" | "write" | "delete"` (`"compare"` -> `"read"`, `"compare and set"` -> `"write"`, `"remove"` -> `"delete"`).
- Content-free timeout diagnostic schema uses strict enums (`operation`, `store`: `open|catalog|shell|thread`, `visibilityState`: `visible|hidden|unknown`, `lateAnswer`: `none|success|complete|error|abort`), a bounded client-generated `reportId` (16-char lowercase hex correlation ID so live initial + late follow-up share one logical record), and bounded integers (`valueBytes <= 256_000_000`, `elapsedMs <= 3_600_000`, `lateElapsedMs <= 3_600_000`), zero free-form strings, `read_unary("diagnostics.reportStorageTimeout")` (non-mutating telemetry with `error: EnvironmentRpcError`, authorized via `SCOPE_ORCHESTRATION_READ`), per-connection 20/min limiter on shared `Arc<RpcConnectionLifetime>` (`rpc/session.rs:287,294-297`) via `register_unary_with_context` returning `{ accepted: boolean, rateLimited: boolean }`, 60-second late-answer window, and 20-entry FIFO `localStorage` buffer validated on load (dropping malformed entries, dropping permanently on authorization/decode failure with local log, retrying on disconnect/`rateLimited`), with in-place late-answer update, multi-tab claim, paced flush under the limit, and dequeue-only-on-`accepted` (R5, Constraints).
- Capability flag `storageTimeoutDiagnostics` uses `Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false)))` (`environment.ts:90`), advertised on the WS/control descriptors (`production/control.rs:3550-3574` driven by handler registration and `lifecycle.rs:52-99` `connect_environment_descriptor`, NOT the 7-flag HTTP-only `http.rs` subset), updating `export-rust-rpc-fixtures.ts`, `export-rust-rpc-fixtures.test.ts`, and `apps/server/tests/rpc_wire.rs` counts (`205 -> 206`, `427 -> 429`, `568 -> 570`, `527 -> 529` with `error: EnvironmentRpcError`), plus `packages/shared/src/testSupport.ts` and `packages/contracts/src/environment.test.ts`.
- Avoid circular web imports by keeping `apps/web/src/connection/storageTimeoutDiagnostics.ts` dependency-free (imported by `storage.ts`) and starting `apps/web/src/connection/startStorageTimeoutDiagnostics.ts` from `apps/web/src/routes/__root.tsx` alongside `startClientCollector` with an injected sender.
- New profiler event `client.storage_timeout` is documented in `docs/skills/bibcode-profiler/references/events.md` and `docs/architecture/overview.md` and its safe fields are added to `event_fields` in `apps/server/src/mcp/tools/diagnostics.rs` (`AGENTS.md` Profiler Coverage).

## Review focus

- Best-effort quarantine writes into the `catalog` object store (`storage.ts:513-514`, via cache-only `writeDatabaseValue`) must NOT trigger the blocking modal, and a successful quarantine write must NOT clear a blocking catalog timeout (pinned by Task 2.1).
- A stale catalog op that started BEFORE a catalog timeout (or a late `open` after 60 s) must NEVER clear `timedOut` health, and a late `open` >60 s must still close its handle (pinned by Tasks 2.1 and 2.2).
- `export-rust-rpc-fixtures.ts`, `export-rust-rpc-fixtures.test.ts`, and `apps/server/tests/rpc_wire.rs` pin four counts (`206`, `429`, `570`, `529`) and alphabetical order (`device.subscribeFrames`..`filesystem.browse`) (pinned by Task 1.1).
- Capable-to-older server reconnect with a non-empty `localStorage` queue must never send `diagnostics.reportStorageTimeout` to an older server lacking the capability, and mounted `__root.tsx` must start the flush without circular imports (pinned by Task 2.2).
- Live timeout + restart + diagnostics bundle export with Profiler off must prove the correlated warning reaches the exported ZIP with zero sensitive keys/IDs/values (pinned by Task 1.2).

## Out of scope

- Diagnosing or patching WebKit's underlying silent-IndexedDB-request behavior (#381 / #395 item 5).
- Reintroducing a **Reload** button on timed-out modals (`connection-runtime.md:485-488`, `wdio.conf.ts:104-105`).
- Reworking eager startup database opening into a lazy/retryable background opener (startup first-read failures in `registry.ts:166` remain fatal until quit & reopen).
- Moving desktop connection catalog storage out of the native desktop bridge.
- Adding a destructive reset button on timed-out states.

## Sources

- Repository rules: `AGENTS.md` (RPC `session.rs` wrappers, `required_scope`, profiler event docs in `docs/skills/bibcode-profiler/references/events.md` and `docs/architecture/overview.md`, `vp run check:contracts`, `vp check`, `vp run typecheck`, `vercel-react-best-practices` and `UI.md`).
- Repository docs: `docs/architecture/connection-runtime.md` (lines 470-499), `docs/architecture/remote.md` (lines 155-160, 731-736), `docs/architecture/overview.md`, `docs/operations/observability.md` (line 213), `docs/skills/bibcode-profiler/references/events.md`, `UI.md`.
- External: `https://github.com/mubeda/BibCode/issues/448`. Research: none needed.

## Stack and commands

- **Rust (`apps/server`):** Rust 1.98.1 / Cargo / Tokio / Axum
  - Format check: `cargo fmt --all --check`
  - Lint: `cargo clippy -p bibcode-server --all-targets -- -D warnings`
  - Focused tests: `cargo test -p bibcode-server <filter>`
- **Contracts (`packages/contracts`):** TypeScript 7.0.2 / Effect Schema / Vite+
  - Parity & fixtures: `vp run check:contracts` (note: fails while regenerated fixtures differ from committed tree; inspect and commit updated fixtures with the task)
- **Web & Client Runtime (`packages/client-runtime`, `apps/web`):** React / TypeScript / Effect / Vite+ (`vp`)
  - Focused tests: `vp test run <path>`
  - Lint & format: `vp check`
  - Typecheck: `vp run typecheck`
  - Packaged desktop E2E: `vp run test:ui:desktop:build` and `vp run test:ui:desktop`

## Phases

| Phase | File                                                       | Goal                                                                                                                                                                                                                                                                                                                           | Round | Depends on | Tier     |
| ----- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----- | ---------- | -------- |
| 1     | phases/PHASE-01-server-timeout-diagnostics-rpc.md          | Add capability-gated content-free `diagnostics.reportStorageTimeout` WS RPC (`read_unary`, `EnvironmentRpcError`), fixture counts (`206`/`429`/`570`/`529`), `register_unary_with_context` handler, `SCOPE_ORCHESTRATION_READ`, `Arc<RpcConnectionLifetime>` 20/min limiter, MCP `event_fields`, bundle-export proof, and docs | 1     | none       | standard |
| 2     | phases/PHASE-02-scoped-deadlines-and-buffered-reporting.md | Scope IndexedDB deadlines by store/criticality, add generation-guarded open-handle `catalog` recovery, unmocked readiness/no-toast/modal-dismissal & R3 guards, 5-minute-capped visibility timer, dependency-free `localStorage` reporter + `__root.tsx` starter, and docs                                                     | 2     | 1          | standard |

## File map

| Path or external change                                             | Action | Phase | Verification                                                                    |
| ------------------------------------------------------------------- | ------ | ----- | ------------------------------------------------------------------------------- |
| `packages/contracts/src/environment.ts`                             | modify | 1     | `vp run check:contracts`                                                        |
| `packages/contracts/src/environment.test.ts`                        | modify | 1     | `vp test run packages/contracts/src/environment.test.ts`                        |
| `packages/contracts/src/rpc.ts`                                     | modify | 1     | `vp run check:contracts`                                                        |
| `packages/contracts/scripts/export-rust-rpc-fixtures.ts`            | modify | 1     | `vp run check:contracts`                                                        |
| `packages/contracts/scripts/export-rust-rpc-fixtures.test.ts`       | modify | 1     | `vp test run packages/contracts/scripts/export-rust-rpc-fixtures.test.ts`       |
| `packages/contracts/fixtures/` (regenerated RPC fixtures)           | modify | 1     | `vp run check:contracts`                                                        |
| `packages/shared/src/testSupport.ts`                                | modify | 1     | `vp run typecheck`                                                              |
| `apps/server/src/auth/scope.rs`                                     | modify | 1     | `cargo test -p bibcode-server auth::scope`                                      |
| `apps/server/src/rpc/methods.rs`                                    | modify | 1     | `cargo test -p bibcode-server rpc::`                                            |
| `apps/server/src/rpc/session.rs`                                    | modify | 1     | `cargo test -p bibcode-server rpc::session`                                     |
| `apps/server/src/production/server_terminal.rs`                     | modify | 1     | `cargo test -p bibcode-server --test production_server_terminal_rpc`            |
| `apps/server/src/mcp/tools/diagnostics.rs`                          | modify | 1     | `cargo test -p bibcode-server mcp::tools::diagnostics`                          |
| `apps/server/src/lifecycle.rs`                                      | modify | 1     | `cargo test -p bibcode-server lifecycle`                                        |
| `apps/server/src/production/control.rs`                             | modify | 1     | `cargo test -p bibcode-server production::control`                              |
| `apps/server/tests/rpc_wire.rs`                                     | modify | 1     | `cargo test -p bibcode-server --test rpc_wire`                                  |
| `apps/server/tests/production_server_terminal_rpc.rs`               | modify | 1     | `cargo test -p bibcode-server --test production_server_terminal_rpc`            |
| `docs/skills/bibcode-profiler/references/events.md`                 | modify | 1     | `vp run check:markdown-links`                                                   |
| `docs/architecture/overview.md`                                     | modify | 1     | `vp run check:markdown-links`                                                   |
| `docs/architecture/remote.md`                                       | modify | 1     | `vp run check:markdown-links`                                                   |
| `packages/contracts/src/ipc.ts`                                     | modify | 2     | `vp run typecheck`                                                              |
| `packages/client-runtime/src/state/server.ts`                       | modify | 2     | `vp test run packages/client-runtime/src/state/`                                |
| `apps/web/src/localApi.ts`                                          | modify | 2     | `vp run typecheck`                                                              |
| `apps/web/src/connection/storage.ts`                                | modify | 2     | `vp test run apps/web/src/connection/storage.deadline.test.ts`                  |
| `apps/web/src/connection/storage.deadline.test.ts`                  | modify | 2     | `vp test run apps/web/src/connection/storage.deadline.test.ts`                  |
| `apps/web/src/connection/databaseHealth.ts`                         | modify | 2     | `vp test run apps/web/src/connection/databaseHealth.test.ts`                    |
| `apps/web/src/connection/databaseHealth.test.ts`                    | modify | 2     | `vp test run apps/web/src/connection/databaseHealth.test.ts`                    |
| `apps/web/src/connection/connectionStoreReadiness.test.tsx`         | modify | 2     | `vp test run apps/web/src/connection/connectionStoreReadiness.test.tsx`         |
| `apps/web/src/connection/storageTimeoutDiagnostics.ts`              | create | 2     | `vp test run apps/web/src/connection/storageTimeoutDiagnostics.test.ts`         |
| `apps/web/src/connection/startStorageTimeoutDiagnostics.ts`         | create | 2     | `vp test run apps/web/src/connection/storageTimeoutDiagnostics.test.ts`         |
| `apps/web/src/connection/storageTimeoutDiagnostics.test.ts`         | create | 2     | `vp test run apps/web/src/connection/storageTimeoutDiagnostics.test.ts`         |
| `apps/web/src/routes/__root.tsx`                                    | modify | 2     | `vp test run apps/web/src/connection/storageTimeoutDiagnostics.test.ts`         |
| `apps/web/src/components/ConnectionDatabaseRecoveryDialog.test.tsx` | modify | 2     | `vp test run apps/web/src/components/ConnectionDatabaseRecoveryDialog.test.tsx` |
| `docs/architecture/connection-runtime.md`                           | modify | 2     | `vp run check:markdown-links`                                                   |

Shared files reserved for the executor: `progress.md`, `packages/contracts/fixtures/`.
Parallel conflicts: none (Rounds 1 and 2 run sequentially).

## Traceability

| Requirement | Tasks                                                                                               |
| ----------- | --------------------------------------------------------------------------------------------------- |
| R1          | 2.1                                                                                                 |
| R2          | 2.1                                                                                                 |
| R3          | 2.1 (already implemented in `ConnectionDatabaseRecoveryDialog.tsx`; regression-guarded in Task 2.1) |
| R4          | 2.1                                                                                                 |
| R5          | 1.1, 1.2, 2.2                                                                                       |

## End-to-end verification

- `cargo fmt --all --check` and `cargo clippy -p bibcode-server --all-targets -- -D warnings` exit 0.
- `vp run check:contracts` exits 0 with updated counts (`206`, `429`, `570`, `529`) and committed fixtures.
- Focused Rust tests pass for `auth::scope`, `rpc::session`, `mcp::tools::diagnostics`, `lifecycle`, `production::control`, `--test rpc_wire`, and `--test production_server_terminal_rpc` (including authorized + under-scoped sockets, two-connection `Arc<RpcConnectionLifetime>` limiter with per-test `reportId` marker, and restart-to-diagnostics-bundle ZIP verification with Profiler off).
- Focused TypeScript/web tests pass for `packages/client-runtime/src/state/`, `apps/web/src/connection/`, and `apps/web/src/components/ConnectionDatabaseRecoveryDialog.test.tsx` (covering cache/quarantine isolation, generation-guarded open-handle `catalog` recovery, unmocked `data-connection-store` + `toastManager` zero-toast + modal-dismissal assertions, 5-minute-capped visibility timer + listener cleanup + SSR/circular-value fallbacks, correlated `reportId` + validated `localStorage` queue/flush + permanent-error drop + hosted/remote-only active-environment fallback + mounted `__root.tsx` starter + capable-to-older reconnect, and >60 s late-open handle close).
- Desktop E2E readiness verification: run `vp run test:ui:desktop:build` and `vp run test:ui:desktop` (or report clearly if native desktop build cannot run in the executing environment) to confirm `apps/desktop/e2e/wdio.conf.ts` readiness checks stay green.
- `vp check`, `vp run typecheck`, and `vp run check:markdown-links` exit 0.
- Changed React components/hooks reviewed against `vercel-react-best-practices` and `UI.md`; profiler coverage confirmed (`diagnostics.reportStorageTimeout` registered via `rpc/session.rs`, `client.storage_timeout` documented in `events.md` and `overview.md` and allowlisted in `mcp/tools/diagnostics.rs`).

## Risks

- Log flooding or free-form string injection via client-reported timeout RPC -> mitigated by enum-only fields, bounded integers, 16-hex `reportId`, `SCOPE_ORCHESTRATION_READ`, and per-connection 20/min limiter on `Arc<RpcConnectionLifetime>` (Task 1.2).
- Dropped, duplicated, or wedged records during queue flush or multi-tab connect -> mitigated by `{ accepted, rateLimited }` response, load-time validation dropping malformed entries, permanent-error drop vs retryable retention, in-place queue update before flush, multi-tab claim, paced flush under limit, and dequeue-only-on-`accepted` (Task 2.2).
- Circular module imports between `storage.ts` and `state/server.ts` -> mitigated by keeping `storageTimeoutDiagnostics.ts` dependency-free and injecting the sender from `startStorageTimeoutDiagnostics.ts` mounted in `__root.tsx` (Task 2.2).
- Hidden-tab pause removing bounds on uninterruptible catalog ops -> mitigated by 5-minute wall-clock cap from request start and `visibilitychange` listener cleanup (Task 2.1).
- Desktop E2E readiness regressions (`data-connection-store`) -> mitigated by unmocked readiness assertions in Task 2.1 and packaged desktop E2E verification.

## Decisions

- P1. Split server contract/capability/fixture wiring (Task 1.1) and handler/limiter/bundle-proof/docs (Task 1.2) in Phase 1 (Round 1), and client deadline isolation/recovery/UI tests (Task 2.1) and dependency-free reporter + `__root.tsx` starter (Task 2.2) in Phase 2 (Round 2). Alternatives: monolithic 22-file Task 1.1. Decided by: agent's call (outline approved by user 2026-11-30; Task 1.1 split cleanly after Plan Review Round 2).
- P2. Keep all tasks on `standard` tier; no `most capable` flagged models are needed. Decided by: agent's call (outline approved by user 2026-11-30).
- P3. Hosted static pages (`platform.ts:616`, `remote.md:155`) and served pages opened as remote-only clients (`platform.ts:636-639`) have no `PrimaryConnectionTarget`: flush buffered `localStorage` timeout reports to the primary server on desktop and primary-connected web pages, and when no primary target exists fall back to flushing on the currently selected/active connected remote environment advertising `storageTimeoutDiagnostics`. Alternatives: console-only when no primary target exists. Decided by: user (approved 2026-11-30 from Codex Round 1 #3).

## Appendix: questions record

- 2026-11-30 Evidence: `apps/server/src/production/server_terminal.rs:520,722`, `apps/server/src/rpc/session.rs:287,294-297,688-701`, `apps/server/src/rpc/methods.rs:77-78`, `apps/server/src/auth/scope.rs:156,250-258,511-518`, `apps/server/src/lifecycle.rs:52-99`, `apps/server/src/http.rs:753-795`, `apps/server/tests/{rpc_wire.rs:91-102,production_server_terminal_rpc.rs:2145}`, `packages/contracts/scripts/export-rust-rpc-fixtures.ts:1083-1139`, `apps/web/src/routes/__root.tsx:285-296`, `apps/web/src/connection/{storage.ts,storage.deadline.test.ts,databaseHealth.ts,databaseHealth.test.ts,connectionStoreReadiness.test.tsx}` / Decision: Verified all Round 1 and Round 2 findings and folded factual fixes into Phases 1-2.
- 2026-11-30 Q: Approve Phase 3 outlines across all 4 plan folders? / Recommended: Approve / Decision: Approved by user.
