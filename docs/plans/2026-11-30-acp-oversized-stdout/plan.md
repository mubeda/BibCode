# Shared ACP Oversized Stdout Tolerance, Diagnostics, and Continuation

Status: Approved 2026-11-30 (approved in chat by the user)
Spec: spec.md (Status line: Approved 2026-11-30 (approved in chat by the user), sha256 7186390c85dc)
Repository: ../../..
Base: main

## Goal

1. Antigravity, Cursor, and Grok ACP sessions process stdout lines up to 8 MiB via buffered chunk reads without memory/CPU amplification or dropping the turn.
2. Oversized `session/update` notifications past 8 MiB drain in constant memory up to a 64 MiB total frame cap, log allowlisted privacy-safe metadata, emit a non-fatal `runtime.warning` work-log notice, and settle still-open skipped tool items cleanly at turn end.
3. Fatal `line_too_long` failures propagate a typed close cause through `fail_connection` and `Closed`, persist and project optional `lastErrorReason: "line_too_long"` across SQLite and wire snapshots, render non-alarmist continuation copy in ChatView without "lost its connection", and continue cleanly on the next Antigravity message via production supervisor relaunch and `session/resume` without replaying history.

## Global constraints

- Default `AcpConnectionConfig`: `max_stdout_line_bytes = 8 * 1024 * 1024` (8 MiB), `max_stderr_line_bytes = 64 * 1024` (64 KiB), `max_oversized_drain_bytes = 64 * 1024 * 1024` (64 MiB total frame cap, inclusive of the initial limit, configurable on `AcpConnectionConfig` for fast tests) (R1, R2, Constraints).
- Buffered chunked stdout reading (`fill_buf`/`consume`) replaces 1-byte-per-`.await`; trim `\r`/`\n` in place on `Vec<u8>` without full-line copy; strip ignored `args` on `tool_call`/`tool_call_update` during JSON parse (`IgnoredAny` / typed struct) and move `params` out of the parsed JSON object (`object.remove("params")`, zero `.clone()` at `acp.rs:676,686`) before queueing into a bounded `mpsc::channel(256)` with awaited send on `IncomingEvent::Closed` and `pub async fn barrier(&self)` so neither closure nor turn-end barriers are dropped at capacity (R1, D1).
- Oversized line prefix inspection buffer: `4 * 1024` (4 KiB) parsed by a depth-aware JSON tokenizer decoding JSON string escapes (so `"\u0069d"` cannot bypass top-level `"id"` detection); `session/update` is notification-only; EOF before `\n` on an oversized line fails closed with `LineTooLong` (`lf_observed = false`) (R2, D4).
- Never log raw JSON-RPC payload text, file contents, user paths, tokens, or unvalidated peer strings; log only allowlisted protocol labels (`method = "session/update"` and known ACP `sessionUpdate` kinds, `"other"` otherwise) plus `stream`, `maximum`, `bytes_seen`, `lf_observed`, and deduplicated `pending_methods` (R3, Anti-goals, `AGENTS.md` Sensitive Data).
- Typed `AcpCloseCause` (`LineTooLong`, `ReadFailure`, `WriteFailure`, `InvalidMessage`, `UnknownResponse`, `ConnectionClosed`) flows through `fail_connection`, `AcpProtocolError::Closed { reason, cause }`, and `IncomingEvent::Closed { reason, cause }` so `acp_error_reason` maps directly from `AcpCloseCause` with zero Display-prefix parsing while preserving all existing recovered reasons and keeping `AcpProtocolError::LineTooLong` Display text byte-stable (`"ACP JSON-RPC read line exceeded ..."`) for existing `provider_runtime.rs` guards (R4, D3).
- `lastErrorReason` is `Schema.optional(Schema.NullOr(TrimmedNonEmptyString))` in `packages/contracts/src/orchestration.ts`, added via SQLite Migration 78 (registered at `migrations.rs:681` with `table_exists`/`table_has_column` guard), wired through `repositories.rs`, `engine.rs`, `orchestration_rpc.rs` (omitted from wire JSON when `None`, emitted as `"lastErrorReason": reason` when `Some` so existing hand-kept/stream fixtures remain valid), `worktree_catalog_rpc.rs`, and `provider_runtime.rs` reset/save/restore/reconcile sites (R4, D3).
- Exact `line_too_long` user-facing copy (obeying `UI.md`: `text-xs` minimum, zero em dashes per `bibcode/no-em-dash-copy`, zero "lost its connection"): attribution in `ChatView.logic.ts` is `"${agent} sent an update that was too large to display"`; body (emitted by server runtimes in Task 1.2 on `session.exited` and `turn.completed`, and used by `ChatView.tsx` in Task 2.2 whenever `lastError` is missing or contains `"Provider event stream ended unexpectedly:"` / `"lost its connection"`) is `"The agent sent a single update larger than BiBCode's 8 MiB limit, so this turn stopped. Send your next message to continue."` (R4, Constraints).
- Antigravity resumes via `session/resume` (no history replay); Cursor and Grok keep existing `session/load` recovery (R5, Non-goals).

## Review focus

- Exact boundary framing: 8 MiB exact vs 8 MiB + 1, `\r\n` at the exact limit, multi-byte UTF-8 split across normal `fill_buf` chunks AND the 4 KiB prefix boundary, and EOF before LF (pinned by Task 1.1).
- Depth-aware tokenizer fail-closed cases: nested `"method": "session/update"`, escaped `"id"` (`"\u0069d"`), duplicate keys, and `"method"` as a depth-1 value (pinned by Task 1.1).
- Allowlisted warning-log labels with canaries inside `method`, `sessionUpdate`, and `args` (pinned by Task 1.1).
- Skipped `tool_call_update` settlement: foreign-session filtering via `session_id`, Cursor `pending`+`inProgress` tracking, stable `itemId` matching `tool.updated`/`tool.completed` projection so no duplicate row is created, and turn-end barrier ordering (pinned by Task 1.2).
- End-to-end `lastErrorReason` persistence/wire/reset across `migrations.rs` (Migration 78), `repositories.rs`, `orchestration_rpc.rs`, `provider_runtime.rs` (`SessionBeforeNotice` restore, turn start, restart reconciliation), and `ChatView.tsx` (pinned by Tasks 2.1 and 2.2).

## Out of scope

- Reading Antigravity sign-in files or invoking `agy -p` — BiBCode communicates with Antigravity exclusively over `agy acp`.
- Parsing or storing ignored non-standard `args` payloads on `tool_call`/`tool_call_update` notifications — BiBCode ignores `args`.
- Adding full `item.*` tool-call projection to Grok — `runtime.warning` work-log activity is shared across all three providers.
- Adding `session/resume` to Cursor or Grok — those providers keep existing `session/load`.
- Changing Codex's 8 MiB transport limit or Claude's stream-json transport — separate transports.

## Sources

- Repository rules: `AGENTS.md` (Rust fmt/clippy, `vp check`, `vp run typecheck`, `vp run check:contracts`, `vercel-react-best-practices` and `UI.md` for web changes, same-patch living docs, profiler coverage line in final report).
- Repository docs: `docs/architecture/overview.md`, `docs/architecture/providers.md` (projected error fields and work-log diagnostics), `docs/reference/scripts.md` (workspace test and contract fixture checks), `UI.md`.
- External: `https://github.com/mubeda/BibCode/issues/447`; reference `packages/effect-acp/src/{protocol,client,AcpSessionRuntime}.ts` verified via `mstack-research` on 2026-11-30 (second reference transport files were behind redirect and not opened).

## Stack and commands

- **Rust (`apps/server`):** Rust 1.98.1 / Cargo / Tokio / SQLite (`rusqlite`)
  - Format check: `cargo fmt --all --check`
  - Lint: `cargo clippy -p bibcode-server --all-targets -- -D warnings`
  - Focused tests: `cargo test -p bibcode-server <filter>`
- **Contracts (`packages/contracts`):** TypeScript 7.0.2 / Effect Schema / Vite+
  - Regenerate fixtures & parity check: `vp run check:contracts` (note: fails if regenerated fixtures differ from committed tree; inspect and commit updated fixtures with the task)
- **Web (`apps/web`):** React / TypeScript / Vite+ (`vp`)
  - Focused tests: `vp test run <path>`
  - Lint & format: `vp check`
  - Typecheck: `vp run typecheck`

## Phases

| Phase | File                                                  | Goal                                                                                                                                                                                                                      | Round | Depends on | Tier     |
| ----- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- | ---------- | -------- |
| 1     | phases/PHASE-01-shared-acp-reader-and-recovery.md     | Implement 8 MiB buffered shared ACP reading, bounded channel, typed `Closed` cause, oversized notification draining, allowlisted diagnostics, skipped-tool settlement, and runtime error propagation across all consumers | 1     | none       | standard |
| 2     | phases/PHASE-02-error-reason-projection-and-banner.md | Persist and project optional `lastErrorReason` end to end (Migration 78, repositories, RPC wire, production supervisor R5 relaunch/resume), update `providers.md`, and wire `ChatView.tsx` + `ThreadErrorBanner` copy     | 2     | 1          | standard |

## File map

| Path or external change                                         | Action | Phase                                                               | Verification                                                          |
| --------------------------------------------------------------- | ------ | ------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `apps/server/src/provider/cursor/acp.rs`                        | modify | 1                                                                   | `cargo test -p bibcode-server provider::cursor::acp`                  |
| `apps/server/src/provider/antigravity/runtime.rs`               | modify | 1                                                                   | `cargo test -p bibcode-server provider::antigravity`                  |
| `apps/server/src/provider/antigravity/runtime_tests.rs`         | modify | 1                                                                   | `cargo test -p bibcode-server provider::antigravity`                  |
| `apps/server/src/provider/cursor/runtime.rs`                    | modify | 1                                                                   | `cargo test -p bibcode-server provider::cursor::runtime`              |
| `apps/server/src/provider/grok/runtime.rs`                      | modify | 1                                                                   | `cargo test -p bibcode-server provider::grok`                         |
| `apps/server/src/production/provider_inventory/capabilities.rs` | modify | 1                                                                   | `cargo test -p bibcode-server provider_inventory::capabilities`       |
| `apps/server/tests/provider_cursor.rs`                          | modify | 1                                                                   | `cargo test -p bibcode-server --test provider_cursor`                 |
| `apps/server/tests/provider_grok.rs`                            | modify | 1                                                                   | `cargo test -p bibcode-server --test provider_grok`                   |
| `packages/contracts/src/orchestration.ts`                       | modify | 2                                                                   | `vp run check:contracts`                                              |
| `packages/contracts/scripts/export-rust-rpc-fixtures.ts`        | modify | 2                                                                   | `vp run check:contracts`                                              |
| `packages/contracts/fixtures/` (regenerated RPC fixtures)       | modify | 2                                                                   | `vp run check:contracts`                                              |
| `apps/server/src/persistence/migrations.rs`                     | modify | 2                                                                   | `cargo test -p bibcode-server persistence::migrations`                |
| `apps/server/src/persistence/repositories.rs`                   | modify | 2                                                                   | `cargo test -p bibcode-server persistence::repositories`              |
| `apps/server/src/orchestration/engine.rs`                       | modify | 2                                                                   | `cargo test -p bibcode-server orchestration::engine`                  |
| `apps/server/src/production/provider_runtime.rs`                | modify | 2 (Phase 1 updates 3 `AcpProtocolError::Closed` test literals only) | `cargo test -p bibcode-server production::provider_runtime`           |
| `apps/server/src/production/orchestration_rpc.rs`               | modify | 2                                                                   | `cargo test -p bibcode-server production::orchestration_rpc`          |
| `apps/server/src/production/worktree_catalog_rpc.rs`            | modify | 2                                                                   | `cargo test -p bibcode-server production::worktree_catalog_rpc`       |
| `apps/server/tests/repositories.rs`                             | modify | 2                                                                   | `cargo test -p bibcode-server --test repositories`                    |
| `apps/server/tests/support/load_fixture.rs`                     | modify | 2                                                                   | `cargo test -p bibcode-server --test transfer_budget`                 |
| `apps/server/tests/production_provider_runtime.rs`              | modify | 2                                                                   | `cargo test -p bibcode-server --test production_provider_runtime`     |
| `docs/architecture/providers.md`                                | modify | 2                                                                   | `vp run check:markdown-links`                                         |
| `apps/web/src/components/ChatView.tsx`                          | modify | 2                                                                   | `vp test run apps/web/src/components/ChatView.test.tsx`               |
| `apps/web/src/components/ChatView.logic.ts`                     | modify | 2                                                                   | `vp test run apps/web/src/components/ChatView.logic.test.ts`          |
| `apps/web/src/components/chat/ThreadErrorBanner.tsx`            | modify | 2                                                                   | `vp test run apps/web/src/components/chat/ThreadErrorBanner.test.tsx` |
| `apps/web/src/components/ChatView.logic.test.ts`                | modify | 2                                                                   | `vp test run apps/web/src/components/ChatView.logic.test.ts`          |
| `apps/web/src/components/chat/ThreadErrorBanner.test.tsx`       | modify | 2                                                                   | `vp test run apps/web/src/components/chat/ThreadErrorBanner.test.tsx` |
| `apps/web/src/components/ChatView.test.tsx`                     | modify | 2                                                                   | `vp test run apps/web/src/components/ChatView.test.tsx`               |

Shared files reserved for the executor: `progress.md`, `packages/contracts/fixtures/`.
Parallel conflicts: none (Rounds 1 and 2 run sequentially).

## Traceability

| Requirement | Tasks              |
| ----------- | ------------------ |
| R1          | 1.1                |
| R2          | 1.1, 1.2           |
| R3          | 1.1                |
| R4          | 1.1, 1.2, 2.1, 2.2 |
| R5          | 1.2, 2.1           |

## End-to-end verification

- `cargo fmt --all --check` and `cargo clippy -p bibcode-server --all-targets -- -D warnings` exit 0.
- `cargo test -p bibcode-server provider::cursor::acp`, `provider::antigravity`, `provider::cursor::runtime`, `provider::grok`, `provider_inventory::capabilities`, `--test provider_cursor`, and `--test provider_grok` pass.
- `cargo test -p bibcode-server persistence::migrations`, `persistence::repositories`, `orchestration::engine`, `production::provider_runtime`, `production::orchestration_rpc`, and `production::worktree_catalog_rpc` pass (covering Migration 78, wire JSON snapshots, reset/restore/reconcile sites, production supervisor R5 relaunch + `session/resume`, and Cursor/Grok `session/load` regression).
- `vp run check:contracts` passes with reason-bearing and reason-absent session fixtures cleanly committed.
- `vp test run apps/web/src/components/ChatView.logic.test.ts apps/web/src/components/chat/ThreadErrorBanner.test.tsx apps/web/src/components/ChatView.test.tsx` passes.
- `vp check`, `vp run typecheck`, and `vp run check:markdown-links` exit 0.
- Changed React components/hooks reviewed against `vercel-react-best-practices` and `UI.md`; profiler coverage confirmed (no new RPC or child-process wrapper bypass; allowlisted `tracing::warn!` without prompt/payload content).

## Risks

- Prefix extractor misclassifying a response or escaped/nested key as `session/update` -> mitigated by depth-aware JSON tokenizer decoding string escapes in Task 1.1.
- Skipped terminal `tool_call_update` leaving a stuck spinner or duplicating work-log rows -> mitigated by per-`(session_id, turn_id)` tracking with stable `itemId` settled once after `barrier()` in Task 1.2.
- Stale `lastErrorReason` surviving across turns, notice restores, or restart reconciliation -> mitigated by bundling `last_error_class`/`last_error_reason` across all `provider_runtime.rs` + `engine.rs` + `repositories.rs` + `orchestration_rpc.rs` sites in Task 2.1.

## Decisions

- P1. Split delivery into two sequential rounds: Phase 1 owns the shared ACP transport, its compile-boundary consumers (`capabilities.rs`, integration tests), and provider runtime settlement/error emission; Phase 2 owns end-to-end `lastErrorReason` persistence/RPC wire, production supervisor R5 recovery test, `docs/architecture/providers.md`, and `ChatView.tsx` banner wiring. Alternatives: one monolithic phase (harder to review cleanly). Decided by: agent's call (outline approved by user 2026-11-30; file boundaries refined after Plan Review Round 1).
- P2. Keep all tasks on `standard` tier; no `most capable` flagged models are needed. Alternatives: escalating ACP tokenizer to `most capable` (unnecessary given tight unit-testable state machine). Decided by: agent's call (outline approved by user 2026-11-30).

## Appendix: questions record

- 2026-11-30 Evidence: `apps/server/src/provider/cursor/acp.rs`, `apps/server/src/provider/{antigravity,cursor,grok}/runtime.rs`, `apps/server/src/provider/antigravity/runtime_tests.rs`, `apps/server/src/production/provider_inventory/capabilities.rs`, `apps/server/src/persistence/{migrations,repositories}.rs`, `apps/server/src/production/{provider_runtime,orchestration_rpc,worktree_catalog_rpc}.rs`, `apps/web/src/components/{ChatView.tsx,ChatView.logic.ts,chat/ThreadErrorBanner.tsx}` / Decision: Verified all symbol names and Phase 1-2 review findings from Round 1.
- 2026-11-30 Q: Approve Phase 3 outlines across all 4 plan folders? / Recommended: Approve / Decision: Approved by user.
