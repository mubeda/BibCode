# Remote Pairing Observability, Recovery, Renewal, and Provider Usage Consent

Status: Approved 2026-11-30 (approved in chat by the user)
Spec: spec.md (Status line: Approved 2026-11-30 (approved in chat by the user), sha256 2319c960dc70)
Repository: ../../..
Base: main

## Goal

1. Operators and users can diagnose every rejected remote E2EE authentication from server logs, documented profiler events, and the saved server card without exposing secret material, and recover auth-blocked bearer servers in place via **Pair again**.
2. Actively used E2EE pairings stay connected past 30 days through crash-safe, atomic, `renews_session_id`-bound two-phase sliding renewal, while offline or non-renewable pairings within 7 days of expiry display a clear warning.
3. Hiding Claude or Codex usage in the status bar immediately stops polling and sign-in reads, and no Claude or Codex sign-in store or external usage endpoint is read on an environment until the user explicitly grants `usageAccess: "allow"` for that provider on that environment.

## Global constraints

- Paired session TTL is `SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1_000` (30 days); sliding renewal triggers when `< 15` days remain; offline or non-renewable card warning triggers when `<= 7` days remain (non-null persisted `expiresAt`, clamping clock skew to `"Expires soon"` / `"Expired"`); pending renewal sweep grace reuses `PENDING_PAIRING_SWEEP_GRACE_MS = 2 * 60 * 1_000` (2 minutes) (R5, R6, Constraints).
- Structured `e2ee_error` fields (`reason`, `expiredAt`, `traceId`) on `E2eeErrorMessage` (`remotePairing.ts:47`) are sent ONLY after HMAC verification succeeds on a minimal `{ kind, sub, exp }` envelope AND `kind == "session" && sub != MCP_CLIENT_SUBJECT` (excluding both WS tickets and MCP OAuth tokens BEFORE any DB lookup); unverified, WS-ticket, or MCP-subject tokens receive `code: "unauthorized"` + `traceId` only (R2, D1).
- `reason: "store_error"` maps to a retryable transient client error (Retry + Copy trace ID), NOT auth-blocked Pair again; unknown future `e2ee_error.reason` strings degrade cleanly to generic credential rejection with `traceId` (R3, D1, Verification).
- Optional `expiresAt` is added to both `E2eeAuthenticatedMessage` (`remotePairing.ts:65`) and bearer auth ack frames and persisted nullable on the saved server profile/credential; legacy null entries populate on next connect (R4, R5, D2).
- Renewal runs right after authentication before subscriptions (`driver.ts:72`); `auth.renewSession` / `auth.confirmSessionRenewal` register in `auth/rpc.rs` using an explicit self-renewal gate in `rpc/session.rs::admit_request` (no `access:*` scope required for eligible paired devices), refusing renewal unless the caller record is E2EE transport, has NO proof key, is NOT `desktop-bootstrap` or `mcp-client`, is `Active`, and has `< 15` days remaining, while inheriting `subject`, `method`, `transport`, `off_host`, `label`, `reach`, and `scopes`; `confirm` executes ONE atomic SQLite transaction verifying `renews_session_id == caller.session_id`, promoting replacement, revoking superseded session, emitting `ClientUpserted` for the promoted row + removal of the superseded row, and closing the live socket; pending replacement sessions are filtered centrally from `access_snapshot`, `list_clients`, and `emit_access_change` (including refresh and watcher paths); client uses conditional CAS dual-slot store methods (`credentialStore.ts`, `storage.ts`, `storageDocument.ts`), immediately reconnects staged-first without backoff, deletes staged token ONLY on signature-verified `revoked`, `unknown_session`, or `expired`, and falls back to active token without blocking on `pending_delivery` or transient errors (R5, D2).
- Pair again applies to saved bearer remote servers only (never SSH/Relay), matches accepted `storageInstanceId` (not `environmentId`), uses dedicated conditional replacement store methods & compensation (never removing the original saved entry if confirmation fails), updates credential/expiry/URLs, preserves alias, and requires explicit confirmation on rotated `hostKey` or legacy null identity/key (R4, D3).
- `usageAccess` (`ask` | `allow` | `deny`, default `ask` on fresh, upgraded, or malformed environments) is persisted per environment in `ProviderSettingsState` (`server_settings/mod.rs:204`) and raw-JSON `server.updateSettings` (`production/control.rs`: `apply_settings_defaults`, `validate_settings_document`, `apply_settings_patch`, sanitizing persisted corrupt disk values to `"ask"` without setting `settings_load_error` at `:819` while rejecting invalid incoming patches), enforced in `ProviderUsageService` (via `.with_usage_access_consent(...)` builder keeping `ProviderUsageService::new` compatible for existing unit-test callers; covering `read_selected`, omitted `providers`, and `force: true`; returning `status: "unavailable"` + per-provider additive `usageAccess` snapshot field without taking the 30 s throttle slot; returning typed `ServerProviderUsageResetError` on Codex reset), receives committed updates via a late-attach slot on `ServerControl` called AFTER `control.rs:923` inside the awaited commit task so the pushed value is the sole consent source under `ProviderUsageService`'s lock, handles `JoinError::is_cancelled()` as expected cancellation (avoiding `panic!` at `mod.rs:431-453`) with per-provider isolation, invalidates client usage query cache immediately on revocation so both open `ChatSendToAgentControl` and `TerminalSendComposer` drop stale hints, and coordinates post-Allow refresh to fire exactly ONE immediate `force: true` single-provider fetch (R9, R10, D4).
- Older-server fallback consent is stored in `apps/web/src/state/providerUsageFallbackConsent.ts` (`localStorage` key `bibcode:usage-access-fallback:v1:<environmentId>` with cross-window `storage` listener and safe try/catch fallback) so `AppStatusBar`, `StatusBarSettingsSection`, `SettingsPanels`, and Send-to-agent share one source of truth across windows (R11).
- `usageAccess` capability is declared default-false in Phase 1 (`withDecodingDefault(false)`) and flipped to `true` ONLY at the end of Task 3.2 AFTER enforcement and production RPC tests pass (never advertised while unenforced).
- `docs/architecture/remote.md` is updated in Task 4.2 across E2EE auth/renewal/Pair-again (`:279-291`), the explicit `Settings -> Status bar -> Usage access` per-environment exception (`:664-666`, accepting `orchestration:operate` on paired devices), and capabilities (`:731-736`) (R10, D5, `AGENTS.md`).
- Capability flags (`sessionRenewal`, `usageAccess`) are registered across every descriptor producer (`lifecycle.rs`, `http.rs`, `production/control.rs`, `docs/architecture/remote.md`, plus `testSupport.ts`, `environment.test.ts`), `WsRpcGroup` method count (`205 -> 207`) and dependent fixture counts (`export-rust-rpc-fixtures.ts`, `export-rust-rpc-fixtures.test.ts`, `apps/server/tests/rpc_wire.rs`) update together, and `auth.e2ee_rejected` is documented in `docs/skills/bibcode-profiler/references/events.md` & `docs/architecture/overview.md` and allowlisted in `apps/server/src/mcp/tools/diagnostics.rs::event_fields`.
- UI obeys `UI.md` (`text-xs` minimum, no em dashes, no alpha-reduced `text-muted-foreground`, non-modal startup consent).

## Review focus

- Real minted WS tickets and MCP OAuth tokens (`kind: "session", sub: MCP_CLIENT_SUBJECT`) must fail with zero DB lookups and generic `unauthorized` + `traceId` (pinned by Task 1.1).
- Renewal eligibility gate refusing proof-key, `desktop-bootstrap`, `mcp-client`, non-E2EE, inactive, and >=15-days-remaining sessions, atomic rollback on DB failure between promote and revoke, and pending rows hidden from `access_snapshot`, `list_clients`, refresh, and watcher upserts (pinned by Task 1.2).
- Two-tab conditional CAS dual-slot writes across `credentialStore.ts`/`storage.ts`/`storageDocument.ts`, immediate staged-first reconnect without backoff, `pending_delivery` non-blocking fallback, and Pair-again compensation never deleting the original saved entry (pinned by Tasks 2.1, 2.2, 2.3).
- `server.updateSettings` in `production/control.rs` (`apply_settings_defaults`, `validate_settings_document`, `:923` post-swap late-attach hook), `ProviderUsageService` non-panicking per-provider abort while leaving sibling allowed provider usable, and activating `usageAccess: true` only at end of Task 3.2 (pinned by Tasks 3.1 and 3.2).
- `StatusBarSettingsSection.tsx` per-environment controls (`useEnvironmentSettings`/`useUpdateEnvironmentSettings`), both `ChatSendToAgentControl` and `TerminalSendComposer` immediately clearing cached 100% hints when consent changes, and clicking Allow firing exactly ONE immediate `force: true` single-provider refresh (pinned by Tasks 4.1 and 4.2).

## Out of scope

- Changing Noise NK handshake cryptography or unconfirmed host-identity mismatch handling (`4403`).
- Allowing Pair again to overwrite a different host's `storageInstanceId` or enabling Pair again on SSH / Relay targets.
- Reintroducing Antigravity status-bar quota polling or `agy -p "/usage"` (removed in #429).
- Changing provider CLI readiness probes (`claude auth status`, Codex `account/read`) or chat-turn execution credentials.
- Adding a blocking startup modal dialog to request usage consent.

## Sources

- Repository rules: `AGENTS.md` (Sensitive Data, Profiler Coverage, `vp run check:contracts`, `vp check`, `vp run typecheck`, `cargo fmt`/`clippy`, `vercel-react-best-practices`, `UI.md`).
- Repository docs: `docs/architecture/remote.md` (lines 270-295, 650-680, 731-736), `docs/architecture/connection-runtime.md` (line 817), `docs/architecture/overview.md`, `docs/skills/bibcode-profiler/references/events.md`, `UI.md`.
- External: `https://github.com/mubeda/BibCode/issues/444` and `https://github.com/mubeda/BibCode/issues/446`. Research: none needed.

## Stack and commands

- **Rust (`apps/server`):** Rust 1.98.1 / Cargo / Axum / Tokio / SQLite (`rusqlite`)
  - Format check: `cargo fmt --all --check`
  - Lint: `cargo clippy -p bibcode-server --all-targets -- -D warnings`
  - Focused tests: `cargo test -p bibcode-server <filter>`
- **Contracts (`packages/contracts`):** TypeScript 7.0.2 / Effect Schema / Vite+
  - Parity & fixtures: `vp run check:contracts` (note: fails while regenerated fixtures differ from committed tree; inspect and commit updated fixtures with the task)
- **Client Runtime & Web (`packages/client-runtime`, `apps/web`):** TypeScript / Effect / React / Vite+ (`vp`)
  - Focused tests: `vp test run <path>`
  - Lint & format: `vp check`
  - Typecheck: `vp run typecheck`

## Phases

| Phase | File                                                  | Goal                                                                                                                                                                                                                                                                                                                                                                               | Round | Depends on | Tier         |
| ----- | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- | ---------- | ------------ |
| 1     | phases/PHASE-01-server-e2ee-auth-and-renewal.md       | Implement server E2EE rejection logging/profiler events + MCP allowlist, HMAC+kind/subject envelope gate, startup key-regeneration warning, `expiresAt` wire frames, eligibility-gated atomic bound renewal (`auth/rpc.rs`), centralized pending-row filtering, and fixture count updates (`205 -> 207`)                                                                           | 1     | none       | most capable |
| 2     | phases/PHASE-02-client-renewal-and-pair-again-ui.md   | Implement error/presentation mapping + nullable `expiresAt` + CAS store methods (`credentialStore.ts`/`storage.ts`/`storageDocument.ts`), proactive dual-slot renewal (`driver.ts`/`supervisor.ts`), safe-compensation Pair again (`pairingAdd.ts`/`registry.ts`), and `ConnectTab`/`ShareTab` UI                                                                                  | 2     | 1          | standard     |
| 3     | phases/PHASE-03-server-usage-consent-enforcement.md   | Implement per-environment `usageAccess` in `ProviderSettingsState` + `production/control.rs` (`apply_settings_defaults`/`validate_settings_document`), per-provider snapshot consent, typed Codex reset error, late-attach post-`:923` revocation hook, synchronized `ProviderUsageService` enforcement + non-panicking abort, and activate `usageAccess: true` at end of Task 3.2 | 2     | 1          | standard     |
| 4     | phases/PHASE-04-status-bar-and-settings-consent-ui.md | Implement visibility-filtered polling + interval teardown, single-refresh Allow/Don't allow affordance, `providerUsageFallbackConsent.ts` persistent fallback, `StatusBarSettingsSection.tsx` env selector + `SettingsPanels.tsx` enable-Claude guard, `ChatSendToAgentControl` + `TerminalSendComposer` cache invalidation, and `remote.md` updates                               | 3     | 3          | standard     |

## File map

| Path or external change                                                  | Action | Phase | Verification                                                                      |
| ------------------------------------------------------------------------ | ------ | ----- | --------------------------------------------------------------------------------- |
| `packages/contracts/src/remotePairing.ts`                                | modify | 1     | `vp run check:contracts`                                                          |
| `packages/contracts/src/auth.ts`                                         | modify | 1     | `vp run check:contracts`                                                          |
| `packages/contracts/src/rpc.ts`                                          | modify | 1     | `vp run check:contracts`                                                          |
| `packages/contracts/src/environment.ts`                                  | modify | 1     | `vp run check:contracts`                                                          |
| `packages/contracts/src/environment.test.ts`                             | modify | 1     | `vp test run packages/contracts/src/environment.test.ts`                          |
| `packages/contracts/scripts/export-rust-rpc-fixtures.ts`                 | modify | 1     | `vp run check:contracts`                                                          |
| `packages/contracts/scripts/export-rust-rpc-fixtures.test.ts`            | modify | 1     | `vp test run packages/contracts/scripts/export-rust-rpc-fixtures.test.ts`         |
| `packages/shared/src/testSupport.ts`                                     | modify | 1     | `vp run typecheck`                                                                |
| `apps/server/src/auth/service.rs`                                        | modify | 1     | `cargo test -p bibcode-server auth::service`                                      |
| `apps/server/src/auth/rpc.rs`                                            | modify | 1     | `cargo test -p bibcode-server auth::`                                             |
| `apps/server/src/auth/secret_store.rs`                                   | modify | 1     | `cargo test -p bibcode-server auth::secret_store`                                 |
| `apps/server/src/auth/scope.rs`                                          | modify | 1     | `cargo test -p bibcode-server auth::scope`                                        |
| `apps/server/src/rpc/e2ee.rs`                                            | modify | 1     | `cargo test -p bibcode-server rpc::e2ee`                                          |
| `apps/server/src/rpc/methods.rs`                                         | modify | 1     | `cargo test -p bibcode-server rpc::`                                              |
| `apps/server/src/rpc/session.rs`                                         | modify | 1     | `cargo test -p bibcode-server rpc::session`                                       |
| `apps/server/src/mcp/tools/diagnostics.rs`                               | modify | 1     | `cargo test -p bibcode-server mcp::tools::diagnostics`                            |
| `apps/server/src/persistence/migrations.rs`                              | modify | 1     | `cargo test -p bibcode-server persistence::migrations`                            |
| `apps/server/src/persistence/repositories.rs`                            | modify | 1     | `cargo test -p bibcode-server persistence::repositories`                          |
| `apps/server/src/lifecycle.rs`                                           | modify | 1     | `cargo test -p bibcode-server lifecycle`                                          |
| `apps/server/src/http.rs`                                                | modify | 1     | `cargo test -p bibcode-server http`                                               |
| `apps/server/src/production/control.rs`                                  | modify | 1     | `cargo test -p bibcode-server production::control`                                |
| `apps/server/tests/rpc_wire.rs`                                          | modify | 1     | `cargo test -p bibcode-server --test rpc_wire`                                    |
| `docs/skills/bibcode-profiler/references/events.md`                      | modify | 1     | `vp run check:markdown-links`                                                     |
| `docs/architecture/overview.md`                                          | modify | 1     | `vp run check:markdown-links`                                                     |
| `packages/client-runtime/src/connection/model.ts`                        | modify | 2     | `vp test run packages/client-runtime/src/connection/`                             |
| `packages/client-runtime/src/connection/presentation.ts`                 | modify | 2     | `vp test run packages/client-runtime/src/connection/`                             |
| `packages/client-runtime/src/connection/catalog.ts`                      | modify | 2     | `vp test run packages/client-runtime/src/connection/`                             |
| `packages/client-runtime/src/connection/credentialStore.ts`              | modify | 2     | `vp test run packages/client-runtime/src/connection/`                             |
| `packages/client-runtime/src/connection/registry.ts`                     | modify | 2     | `vp test run packages/client-runtime/src/connection/`                             |
| `packages/client-runtime/src/connection/resolver.ts`                     | modify | 2     | `vp test run packages/client-runtime/src/connection/`                             |
| `packages/client-runtime/src/connection/driver.ts`                       | modify | 2     | `vp test run packages/client-runtime/src/connection/`                             |
| `packages/client-runtime/src/connection/supervisor.ts`                   | modify | 2     | `vp test run packages/client-runtime/src/connection/`                             |
| `packages/client-runtime/src/connection/pairingAdd.ts`                   | modify | 2     | `vp test run packages/client-runtime/src/connection/`                             |
| `packages/client-runtime/src/platform/persistence.ts`                    | modify | 2     | `vp test run packages/client-runtime/src/platform/`                               |
| `packages/client-runtime/src/platform/storageDocument.ts`                | modify | 2     | `vp test run packages/client-runtime/src/platform/`                               |
| `packages/client-runtime/src/state/vcsClone.registry.test.ts`            | modify | 2     | `vp test run packages/client-runtime/src/state/vcsClone.registry.test.ts`         |
| `packages/client-runtime/src/e2ee/socket.ts`                             | modify | 2     | `vp test run packages/client-runtime/src/e2ee/`                                   |
| `packages/client-runtime/src/rpc/session.ts`                             | modify | 2     | `vp test run packages/client-runtime/src/rpc/`                                    |
| `apps/web/src/connection/storage.ts`                                     | modify | 2     | `vp test run apps/web/src/connection/`                                            |
| `apps/web/src/connection/storage.test.ts`                                | modify | 2     | `vp test run apps/web/src/connection/`                                            |
| `apps/web/src/components/settings/remote-servers/ConnectTab.tsx`         | modify | 2     | `vp test run apps/web/src/components/settings/remote-servers/`                    |
| `apps/web/src/components/settings/remote-servers/connectPresentation.ts` | modify | 2     | `vp test run apps/web/src/components/settings/remote-servers/`                    |
| `apps/web/src/components/settings/remote-servers/ShareTab.tsx`           | modify | 2     | `vp test run apps/web/src/components/settings/remote-servers/`                    |
| `docs/architecture/connection-runtime.md`                                | modify | 2     | `vp run check:markdown-links`                                                     |
| `packages/contracts/src/settings.ts`                                     | modify | 3     | `vp run check:contracts`                                                          |
| `packages/contracts/src/providerUsage.ts`                                | modify | 3     | `vp run check:contracts`                                                          |
| `apps/server/src/server_settings/mod.rs`                                 | modify | 3     | `cargo test -p bibcode-server server_settings`                                    |
| `apps/server/src/production/runtime.rs`                                  | modify | 3     | `cargo test -p bibcode-server production::runtime`                                |
| `apps/server/src/production/server_terminal.rs`                          | modify | 3     | `cargo test -p bibcode-server --test production_server_terminal_rpc`              |
| `apps/server/src/provider_usage/mod.rs`                                  | modify | 3     | `cargo test -p bibcode-server provider_usage`                                     |
| `apps/server/src/provider_usage/codex_backend.rs`                        | modify | 3     | `cargo test -p bibcode-server provider_usage`                                     |
| `apps/web/src/state/providerUsageFallbackConsent.ts`                     | create | 4     | `vp test run apps/web/src/components/status-bar/`                                 |
| `apps/web/src/components/status-bar/AppStatusBar.tsx`                    | modify | 4     | `vp test run apps/web/src/components/status-bar/`                                 |
| `apps/web/src/components/settings/StatusBarSettingsSection.tsx`          | modify | 4     | `vp test run apps/web/src/components/settings/StatusBarSettingsSection.test.tsx`  |
| `apps/web/src/components/settings/StatusBarSettingsSection.test.tsx`     | modify | 4     | `vp test run apps/web/src/components/settings/StatusBarSettingsSection.test.tsx`  |
| `apps/web/src/components/settings/SettingsPanels.tsx`                    | modify | 4     | `vp test run apps/web/src/components/settings/`                                   |
| `apps/web/src/components/sendToAgent/ChatSendToAgentControl.tsx`         | modify | 4     | `vp test run apps/web/src/components/sendToAgent/ChatSendToAgentControl.test.tsx` |
| `apps/web/src/components/sendToAgent/ChatSendToAgentControl.test.tsx`    | modify | 4     | `vp test run apps/web/src/components/sendToAgent/ChatSendToAgentControl.test.tsx` |
| `apps/web/src/components/sendToAgent/TerminalSendComposer.tsx`           | modify | 4     | `vp test run apps/web/src/components/sendToAgent/TerminalSendComposer.test.tsx`   |
| `apps/web/src/components/sendToAgent/TerminalSendComposer.test.tsx`      | modify | 4     | `vp test run apps/web/src/components/sendToAgent/TerminalSendComposer.test.tsx`   |
| `apps/web/src/components/sendToAgent/outOfTokens.logic.ts`               | modify | 4     | `vp test run apps/web/src/components/sendToAgent/outOfTokens.logic.test.ts`       |
| `apps/web/src/components/sendToAgent/outOfTokens.logic.test.ts`          | modify | 4     | `vp test run apps/web/src/components/sendToAgent/outOfTokens.logic.test.ts`       |
| `docs/architecture/remote.md`                                            | modify | 4     | `vp run check:markdown-links`                                                     |

Shared files reserved for the executor: `progress.md`, `packages/contracts/fixtures/` (regenerated cleanly in Phase 1 and Phase 3), and the sequential `usageAccess` settings/hook/capability updates in `production/control.rs`, `lifecycle.rs`, and `http.rs` in Phase 3 (after Phase 1 completes and disjoint from Phase 2).
Parallel conflicts: none — Round 2 runs Phase 2 (`packages/client-runtime/**` + `apps/web/src/connection/**` + `apps/web/src/components/settings/remote-servers/**`) in parallel with Phase 3 (`packages/contracts/src/{settings,providerUsage}.ts` + `apps/server/src/{server_settings,provider_usage,production,lifecycle,http}/**`). Run Round 2 lanes in separate git worktrees with distinct `CARGO_TARGET_DIR` paths so `vp run typecheck` and Cargo builds stay isolated.

## Traceability

| Requirement | Tasks              |
| ----------- | ------------------ |
| R1          | 1.1                |
| R2          | 1.1                |
| R3          | 2.1, 2.4           |
| R4          | 2.1, 2.3, 2.4      |
| R5          | 1.2, 2.1, 2.2      |
| R6          | 2.4                |
| R7          | 1.1, 1.2           |
| R8          | 4.1                |
| R9          | 3.1, 3.2, 4.2      |
| R10         | 3.1, 3.2, 4.1, 4.2 |
| R11         | 4.1, 4.2           |

## End-to-end verification

- `cargo fmt --all --check` and `cargo clippy -p bibcode-server --all-targets -- -D warnings` exit 0.
- `vp run check:contracts` exits 0 with updated method count (`207`) and dependent fixture counts cleanly committed.
- Focused Rust tests pass for `auth::`, `rpc::`, `mcp::tools::diagnostics`, `persistence::`, `lifecycle`, `http`, `production::control`, `server_settings`, `production::runtime`, `provider_usage`, `--test rpc_wire`, and `--test production_server_terminal_rpc`.
- Focused TypeScript/web tests pass for `packages/client-runtime/src/{connection,platform,e2ee,rpc}/`, `packages/client-runtime/src/state/vcsClone.registry.test.ts`, `apps/web/src/connection/`, `apps/web/src/components/settings/remote-servers/`, `apps/web/src/components/status-bar/`, `apps/web/src/components/settings/`, `apps/web/src/components/sendToAgent/ChatSendToAgentControl.test.tsx`, `apps/web/src/components/sendToAgent/TerminalSendComposer.test.tsx`, and `apps/web/src/components/sendToAgent/outOfTokens.logic.test.ts`.
- `vp check`, `vp run typecheck`, and `vp run check:markdown-links` exit 0.
- Changed React components/hooks reviewed against `vercel-react-best-practices` and `UI.md`; profiler coverage confirmed (`auth.e2ee_rejected` documented in `events.md` & `overview.md` and allowlisted in `mcp/tools/diagnostics.rs`, new RPCs registered via `rpc/session.rs`).

## Risks

- Renewal privilege escalation (e.g., 1 h proof-key or bootstrap session minting a 30-day bearer) -> mitigated by strict server-side eligibility checks (E2EE transport, no proof key, not `desktop-bootstrap`/`mcp-client`, `Active`, `< 15` days remaining) + per-type refusal tests (Task 1.2).
- Mid-rotation crash, second tab, or sweep race during sliding renewal -> mitigated by single-transaction `renews_session_id`-bound confirm with rollback test (Task 1.2), CAS dual-slot store methods + pre-subscription gate + `pending_delivery` non-blocking fallback (Tasks 2.1-2.2).
- Secret leakage or token-kind/MCP-subject confusion on `/ws-e2ee` -> mitigated by minimal `{ kind, sub, exp }` envelope peek before DB lookup, fixed enum classes, and canary-absence tests with real minted WS tickets and MCP tokens (Task 1.1).
- In-flight usage refresh panicking on abort or reading pre-swap consent, or stale hints on open Send-to-agent surfaces -> mitigated by post-`:923` late-attach hook + synchronized lock boundary + non-panicking per-provider abort (Task 3.2), coordinated single `force: true` Allow refresh (Task 4.1), and shared consent gating across both `ChatSendToAgentControl` and `TerminalSendComposer` (Task 4.2).
- Pair-again compensation deleting an existing saved entry -> mitigated by dedicated conditional replacement store methods & compensation path in Task 2.3.

## Decisions

- P1. Parallelize Round 2 cleanly by placing `#444` client-runtime/storage/Remote Servers UI in Phase 2 (split into 4 cohesive tasks 2.1-2.4) and `#446` server usage consent in Phase 3 in separate worktrees/Cargo targets (both depending on Phase 1, touching disjoint files), followed by Phase 4 (`#446` web UI & `remote.md`) in Round 3. Alternatives: four purely sequential rounds. Decided by: agent's call (outline approved by user 2026-11-30; Task 2.1 split cleanly after Plan Review Round 2).
- P2. Phase 1, Task 1.1, and Task 1.2 use `most capable` (`gpt-6.2-astra` on Codex explicitly approved by the user on 2026-11-30); Phases 2-4 stay on `standard`. Decided by: user (2026-11-30 individual Rule 8 approvals for Phase 1, Task 1.1, and Task 1.2).

## Appendix: questions record

- 2026-11-30 Q (Rule 8): Approve `most capable` (`gpt-6.2-astra` on Codex) for Plan 3 Phase 1, Task 1.1, and Task 1.2 (asked individually)? / Recommended: `gpt-6.2-astra` / Decision: User explicitly approved `gpt-6.2-astra` for Phase 1, Task 1.1, and Task 1.2.
- 2026-11-30 Q (Claude Fable 5.2 review): Amend `docs/architecture/remote.md:664-666` so `Settings -> Status bar -> Usage access` is a scoped per-environment exception accepting `orchestration:operate` on paired devices? / Recommended: Yes / Decision: Accepted by user.
