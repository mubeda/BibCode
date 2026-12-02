# Remote Pairing Observability, Recovery, Renewal, and Provider Usage Consent

Status: Approved 2026-11-30 (approved in chat by the user)
Size: full Mode: gated Type: feature
Source: https://github.com/mubeda/BibCode/issues/444, https://github.com/mubeda/BibCode/issues/446

## Problem

Remote server pairings silently become invalid after an update or offline gap while neither side logs why the server rejected the saved credential, `e2ee_authenticated` / bearer acknowledgements and the client catalog do not convey or persist session expiry, the server's Paired clients list hides expired and revoked sessions without distinguishing them, and the saved server card offers only a failing Connect action instead of an in-place re-pair flow (observed on v0.19.0, confirmed in E2EE session establishment and auth session verification at commit `5985cd45d`). Separately, while the window is focused, the status bar polls Claude and Codex usage every 30 seconds and reads the Claude keychain or credentials file and Codex auth file even when both usage meters are hidden in Settings, with no user consent step before the first credential read (confirmed in status-bar refresh and provider usage service at commit `5985cd45d`).

## Goals

1. Operators and users can diagnose every rejected remote E2EE authentication from server logs, profiler records, and the client's saved server card without exposing any secret material.
2. Actively used remote pairings remain connected past 30 days through crash-safe, atomic sliding renewal, and offline pairings nearing expiry warn the user before failing.
3. Users whose saved remote bearer credential is rejected can re-pair that server in place with a fresh pairing code without deleting the saved entry or losing its local alias.
4. Hiding Claude or Codex usage in the status bar immediately stops polling and sign-in reads for that provider.
5. No Claude or Codex sign-in store or external usage endpoint is read on an environment until the user explicitly grants usage access for that provider on that environment.

## Non-goals

- Changing Noise NK handshake cryptography or unconfirmed host-identity mismatch handling — host-identity mismatches during normal reconnect continue to close with code `4403` and distinct client messaging.
- Allowing Pair again to overwrite a different remote host's `storageInstanceId`, or offering Pair again on SSH or BiBCode Connect Relay targets — those targets authenticate via SSH or Clerk rather than pairing codes.
- Reintroducing Antigravity status-bar quota polling or `agy -p "/usage"` — removed in #429 and superseded by in-chat ACP quota notices.
- Changing provider CLI readiness probes (`claude auth status`, Codex `account/read`) or chat-turn execution credentials — only background/manual usage polling, Settings enable-Claude usage refresh, and Codex rate-limit reset reads are governed by usage consent.
- Adding a blocking modal dialog on application startup to request usage consent — startup must stay uninterrupted per repository UI guidelines.
- **Anti-goals (count as failure even if tests pass):**
  - Logging or emitting bearer tokens, pairing codes, raw signing keys, Keychain secrets, or `auth.json` contents in server logs, wire errors, or profiler events.
  - Exposing whether an arbitrary session ID exists, expired, or was revoked to a caller whose bearer token fails HMAC signature verification or is not a `kind == "session"` token (WebSocket tickets and MCP access tokens share the same HMAC key).
  - Revoking a client's previous valid bearer token before the client stages the replacement token and confirms renewal, or stranding the client on `pending_delivery` / transient failure after a crash between local staging and confirmation.
  - Letting one paired client confirm another client's pending renewal session.
  - Reading Claude Keychain, `.credentials.json`, or Codex `auth.json` for usage when the provider's usage access is `ask` or `deny`, letting an in-flight refresh repopulate a purged cache after revocation, or polling a hidden provider.

## Users and scenarios

1. **As a remote desktop operator**, I want every rejected E2EE pairing or bearer authentication logged with a non-secret reason and trace ID, and shown on my saved server card when my credential was legitimately issued by that host, so that I can tell immediately whether my pairing expired, was revoked, or hit a retryable server storage error.
2. **As a daily remote desktop user**, I want my actively used remote pairing to renew automatically before its 30-day expiry and to recover via an in-place Pair again action if it ever becomes invalid, so that updates and offline gaps do not force me to delete and recreate saved servers.
3. **As a privacy-conscious developer**, I want BiBCode to stop reading my Claude and Codex sign-ins whenever their usage meters are hidden and to ask before the first read on each environment, so that my keychain and auth files are never touched without my explicit permission.
4. **As a multi-environment user connected to an older remote server**, I want my upgraded client to respect my status-bar visibility toggles and local consent even before the remote server upgrades, so that hidden providers are never polled.

## Requirements

### R1. Server-side E2EE authentication rejection logging and profiler recording [Must]

IF an E2EE session establishment rejects a pairing bootstrap or bearer credential, THEN the server SHALL write one warning log containing a fixed non-secret rejection class aligned with the actual verification order (`invalid_signature`, `expired`, `revoked`, `unknown_session`, `pending_delivery`, `claim_mismatch` — covering wrong token kind, transport, scope, audience/MCP-client refusal, or mismatched claims — `store_error`, or `pairing_refused`) and a correlation trace ID without any secret material, and SHALL emit a redacted profiler event (documented in `docs/skills/bibcode-profiler/references/` and `docs/architecture/overview.md#profiler`) when the profiler is enabled.

#### Scenario: Expired bearer token rejected on E2EE connect

- GIVEN a confirmed E2EE session whose 30-day expiry timestamp in signed claims is in the past
- WHEN the client presents that validly signed `kind == "session"` bearer token during E2EE session establishment
- THEN the server logs a warning with rejection class `expired` and a non-empty trace ID, emits a redacted profiler event carrying class `expired` when profiling is enabled, and omits the bearer token and session secret from all logs and profiler payloads.

#### Scenario: Forged, tampered, or non-session token rejected

- GIVEN an incoming E2EE bearer token that fails HMAC signature verification, OR a validly signed non-session token (such as a WebSocket ticket or MCP access token sharing the HMAC key)
- WHEN the server evaluates the token
- THEN the server logs a warning with rejection class `invalid_signature` (or `claim_mismatch` for a non-session token) and a trace ID, and MUST NOT log the token text or query session state to reveal whether any session ID exists.

### R2. Signature- and kind-gated structured E2EE rejection wire error [Must]

IF an E2EE bearer token passes HMAC signature verification against the host signing key AND has `kind == "session"` and fails session authorization, THEN the server SHALL return an E2EE error message containing code `unauthorized`, the trace ID, a non-secret rejection reason (`expired`, `revoked`, `unknown_session`, `pending_delivery`, `claim_mismatch`, or `store_error`), and the `expiredAt` timestamp when the reason is `expired`; tokens failing HMAC verification or having `kind != "session"` SHALL receive `code: "unauthorized"` and `traceId` only.

#### Scenario: Validly signed expired session token receives expiry reason and timestamp

- GIVEN a `kind == "session"` bearer token signed by the host's signing key whose `exp` claim is `2026-11-29T12:00:00Z` (in the past)
- WHEN the client connects over E2EE with that token
- THEN the server sends an E2EE error frame with `code: "unauthorized"`, `reason: "expired"`, `expiredAt: "2026-11-29T12:00:00Z"`, and a non-empty `traceId`, and closes the socket.

#### Scenario: Unverified or non-session token receives generic unauthorized without state oracle

- GIVEN a bearer token signed by a different key, tampered with in transit, or carrying `kind != "session"` (e.g., WS ticket or MCP access token)
- WHEN the client connects over E2EE with that token
- THEN the server sends an E2EE error frame with `code: "unauthorized"` and `traceId` only, and MUST NOT include `reason` or `expiredAt`.

### R3. Rejection reason, retryable `store_error` handling, and trace ID on saved server card [Must]

WHEN a saved remote server fails E2EE authentication with `reason: "store_error"`, the client SHALL classify it as a retryable transient error (showing a transient server storage-error notice with Retry and Copy trace ID rather than hard auth-blocking into Pair again); WHEN a saved remote server enters an authentication-blocked state (`expired`, `revoked`, `unknown_session`, `claim_mismatch`, or generic `unauthorized`), the Remote Servers UI SHALL display the mapped rejection reason (including the formatted expiry date when `reason == "expired"`) and SHALL provide a Copy trace ID action whenever a trace ID is present.

#### Scenario: Card displays formatted expiry date and trace ID, and treats `store_error` as retryable

- GIVEN a saved server whose E2EE connection failed with `reason: "expired"`, `expiredAt: "2026-11-29T12:00:00Z"`, and `traceId: "tr-123"`, OR failed with `reason: "store_error"` and `traceId: "tr-456"`
- WHEN the user opens Settings -> Remote Servers -> Connect to a host
- THEN the `expired` card displays the expiry date, primary Pair again, and Copy trace ID (`tr-123`), while the `store_error` card shows a retryable transient storage-error notice with Retry and Copy trace ID (`tr-456`) without forcing Pair again.

#### Scenario: Older server omits reason and trace ID

- GIVEN an older remote server that returns `{ "type": "e2ee_error", "code": "unauthorized" }` without `reason` or `traceId`
- WHEN the connection fails
- THEN the saved server card displays the generic credential rejection message and MUST NOT fail to decode the error or display an empty trace ID button.

### R4. In-place Pair again recovery on saved bearer remote server cards [Must]

WHEN a saved bearer remote server is blocked by an authentication failure, the Remote Servers UI SHALL offer a primary Pair again action (and expose Pair again in every saved bearer remote server's overflow menu, never on SSH or Relay targets) that accepts a fresh pairing code, matches against the saved server's accepted storage identity (`storageInstanceId`, not `environmentId`), updates the saved credential, persisted `expiresAt`, and endpoint URLs in place when the storage identity matches while preserving the local alias, and requires explicit confirmation before replacing a changed `hostKey` (or before binding a first storage identity / `hostKey` on legacy entries that lacked one).

#### Scenario: Successful in-place re-pair replaces dead credential, expiry, and updated URL

- GIVEN a saved bearer remote server named `Build Box` with accepted storage identity `remote:abc` and pinned host key `pk-1` whose saved credential is rejected
- WHEN the user clicks Pair again, pastes a fresh pairing code generated by `remote:abc` with the same host key `pk-1` and a newer endpoint URL, and submits
- THEN the client verifies the pairing code, updates the stored credential, persisted `expiresAt`, and endpoint URLs for `remote:abc` in place, reconnects automatically, and preserves the alias `Build Box` without creating a duplicate saved server entry.

#### Scenario: Matching storage identity with rotated host key (or legacy missing identity/key) requires confirmation

- GIVEN a saved bearer remote server with accepted storage identity `remote:abc` and pinned host key `pk-1` (or a legacy saved bearer entry with `hostKey: null` or no accepted storage identity)
- WHEN the user submits a pairing code carrying a different host key `pk-2` (or establishing the first identity/key on a legacy entry)
- THEN the client warns clearly and MUST NOT replace the pinned host key, storage identity, or credential until the user explicitly confirms.

#### Scenario: Pairing code from a different server is rejected

- GIVEN a saved bearer remote server with accepted storage identity `remote:abc`
- WHEN the user submits a pairing code belonging to `remote:xyz` in the Pair again flow
- THEN the client refuses the replacement with a message stating that the pairing code belongs to a different host, and MUST NOT overwrite `remote:abc`'s saved credential, URLs, or host identity.

### R5. Crash-safe, atomic, bound sliding renewal and expiry wire propagation [Must]

The server SHALL include optional `expiresAt` in both `e2ee_authenticated` and bearer authentication acknowledgement frames (persisted as nullable `expiresAt` on the client's saved server profile/credential, with legacy null entries populated on next connect); WHILE a confirmed E2EE paired session has fewer than 15 days remaining before its 30-day `expiresAt` and the server advertises `sessionRenewal`, the client SHALL initiate two-phase renewal right after authentication (before opening subscriptions or terminal input leases): the server mints a pending replacement session bound to `renews_session_id` (copying label, reach, and scopes, and excluded from the Paired clients list while pending), the client stages the replacement token alongside its active token in dual-slot storage, and renewal confirmation executes ONE atomic SQLite transaction verifying `renews_session_id == caller.session_id`, promoting the replacement to active, revoking the superseded session, and closing the live socket so the client promotes the staged token and reconnects immediately; on reconnect with a staged token present, the client SHALL delete the staged token ONLY on a signature-verified `revoked`, `unknown_session`, or `expired` rejection, and on `pending_delivery` or any other rejection/transient failure SHALL keep the staged token and fall back to the active token without entering a blocking auth-error state.

#### Scenario: Active client renews pairing at 14 days remaining right after authentication

- GIVEN an authenticated E2EE session whose auth reply reports `expiresAt` 14 days away and capability `sessionRenewal: true`
- WHEN the client requests session renewal right after authentication, persists the replacement token and new `expiresAt` in a staged slot alongside the active token, and sends renewal confirmation
- THEN the server atomically promotes the replacement (verifying `renews_session_id` matches the caller) and revokes the superseded session in one transaction, closes the live socket, and the client promotes the staged token and `expiresAt` to active, clears the staged slot, and reconnects immediately without duplicating entries in Paired clients.

#### Scenario: Client restarts or opens a second tab inside the 2-minute pending window before confirmation

- GIVEN the server minted a pending replacement credential and the client staged it alongside its active token before crashing or opening a second tab
- WHEN the client reconnects inside the 2-minute pending window and receives `pending_delivery` for the staged token, OR reconnects after the 2-minute sweep and receives signature-verified `revoked` or `unknown_session`
- THEN on `pending_delivery` the client keeps the staged token and falls back immediately to the active token without entering a blocking auth error, and on signature-verified `revoked`/`unknown_session`/`expired` the client discards the staged token and reconnects cleanly with the active token without stranding the user.

#### Scenario: Cross-session renewal confirmation is rejected

- GIVEN Client A has a pending replacement session renewing Session A
- WHEN Client B (authenticated as Session B) calls renewal confirmation naming Client A's replacement session
- THEN the server refuses the confirmation because `renews_session_id != Session B` and leaves both sessions unchanged.

#### Scenario: Client crashes after server confirms renewal but before client clears staged slot

- GIVEN the server atomically confirmed renewal (promoting the replacement and revoking the superseded session) before the client crashed
- WHEN the client restarts and reconnects using the staged token first
- THEN the staged token authenticates successfully, and the client promotes it to the active slot and clears the superseded token.

### R6. Session expiry visibility and offline expiry warning [Should]

The Remote Servers UI SHALL display each active paired session's expiry date in Paired clients (using the existing `expiresAt` field on client-session views) and SHALL display a pre-expiry warning banner on any saved bearer server card whose locally persisted non-null `expiresAt` is within 7 days (or already past) while the server is unreachable or unable to renew.

#### Scenario: Offline saved server within 7 days of expiry shows warning

- GIVEN a saved bearer remote server that has not been reachable for 24 days and has 6 days remaining before its persisted `expiresAt`
- WHEN the user views Settings -> Remote Servers -> Connect to a host
- THEN the card shows a warning stating when the pairing expires and noting that reconnecting renews it or Pair again can replace it.

#### Scenario: Healthy server or legacy entry without `expiresAt` shows no spurious warning

- GIVEN a saved bearer remote server whose persisted `expiresAt` is 20 days away, OR a legacy saved entry whose `expiresAt` is `null` prior to its next connect
- WHEN the user views the saved server card
- THEN no pre-expiry warning banner is rendered, and the card MUST NOT prompt the user to re-pair.

### R7. Durable persistence of confirmed paired sessions across server updates [Must]

WHEN the server restarts after a software update without changing its data directory or signing key, the server SHALL preserve every active non-expired paired session across boot hydration and background sweeping, SHALL log a warning if a missing signing key is regenerated during startup (`lifecycle.rs` / `secret_store.rs`), and SHALL record a warning log if any stored session is skipped during hydration due to unknown scopes.

#### Scenario: Confirmed E2EE session survives server restart

- GIVEN a confirmed `active` E2EE paired session stored in persistent auth storage with 25 days remaining
- WHEN the server restarts and runs startup pending-session sweep and hydration
- THEN the session remains active in memory and in Paired clients, and the client reconnects without re-pairing.

#### Scenario: Pending unconfirmed session swept without touching active sessions

- GIVEN one `pending-pairing` (or pending renewal) session older than the 2-minute sweep grace and one `active` paired session
- WHEN the startup sweep runs
- THEN only the expired pending row is revoked, and the `active` session MUST NOT be revoked or dropped.

### R8. Visibility-filtered Claude and Codex status-bar usage polling [Must]

WHILE a provider's usage meter (`claude` or `codex`) is hidden in status-bar visibility settings, the status bar SHALL exclude that provider from automatic 30-second and manual usage refreshes and SHALL keep the 30-second auto-refresh timer stopped whenever both Claude and Codex usage meters are hidden.

#### Scenario: Both Claude and Codex hidden stops polling completely

- GIVEN status-bar visibility settings hide both Claude and Codex usage meters
- WHEN the application window is visible and focused for 60 seconds
- THEN zero provider usage refresh requests are issued for Claude or Codex, and neither provider's sign-in store is accessed.

#### Scenario: Only Claude visible polls Claude only

- GIVEN status-bar visibility settings show Claude usage and hide Codex usage, and Claude usage access is `allow`
- WHEN the 30-second auto-refresh or manual refresh runs
- THEN the usage refresh requests Claude only, and MUST NOT request or read the Codex sign-in store.

### R9. Server-enforced per-provider usage access consent, worker abort, and cache clearing [Must]

The server SHALL persist per-provider usage access (`ask`, `allow`, or `deny`) for Claude and Codex per environment defaulting to `ask` for both new and upgraded environments, SHALL apply consent filtering both when specific `providers` are requested and when `providers` is omitted (which defaults to both Claude and Codex), SHALL refuse to read a provider's sign-in store or query its external usage endpoint unless that provider's usage access is `allow` (returning `status: "unavailable"` with an additive optional consent field on usage snapshots without consuming the 30-second refresh throttle slot, and returning a typed `ServerProviderUsageResetError` on Codex rate-limit reset), and SHALL immediately purge that provider's cached usage snapshot, drop its generation, and abort any in-flight refresh worker whenever usage access changes away from `allow` so an in-flight fetch can never repopulate the purged cache.

#### Scenario: Provider in ask or deny state never touches Keychain, auth files, or throttle slot

- GIVEN an environment where Claude usage access is `ask` and Codex usage access is `deny`
- WHEN any client invokes a usage refresh (explicit providers, omitted `providers`, or Settings enable-Claude forced refresh) or a Codex rate-limit reset action
- THEN the usage refresh returns `status: "unavailable"` with additive consent state (`ask` or `deny`) without consuming the 30-second refresh throttle slot, the Codex rate-limit reset fails with a typed error explaining Codex usage access is not allowed, and the server MUST NOT read macOS Keychain, `.credentials.json`, or `auth.json` or make any outbound usage HTTP call.

#### Scenario: Switching from allow to ask or deny aborts in-flight refresh and clears cached usage immediately

- GIVEN Claude usage access is `allow`, the server holds a cached `"ok"` Claude usage snapshot, AND an async Claude refresh is currently in flight
- WHEN the user changes Claude usage access to `ask` or `deny`
- THEN the in-flight worker is aborted and its generation invalidated so `commit_refresh` cannot repopulate the cache, subsequent cache reads (`getProviderUsage`) immediately return the unavailable consent state instead of the prior `"ok"` snapshot, and Send-to-agent MUST NOT display stale out-of-usage hints.

#### Scenario: Explicitly allowed provider refreshes immediately with `force` after Allow

- GIVEN Claude usage access was `ask` and a throttled request occurred 5 seconds ago
- WHEN the user clicks Allow for Claude
- THEN the post-Allow refresh passes `force: true` so the 30-second throttle never swallows the first consented fetch, Claude fetches normally, and Codex (still `ask`) is untouched.

### R10. Non-modal first-read consent UI and environment-scoped Settings control [Must]

WHILE a provider's usage meter is visible in the status bar, the application UI SHALL render a non-modal consent affordance in the status bar offering Allow and Don't allow actions when that active environment's usage access is `ask` (without opening a startup modal dialog), SHALL hide the status-bar usage chip cleanly when that active environment's usage access is `deny`, and SHALL expose an environment selector (defaulting to the active environment) with per-provider `Ask`, `Allow`, and `Deny` controls in Settings -> Status bar alongside the client-global visibility toggles (updating `docs/architecture/remote.md:664-666` to document this explicit per-environment exception and accepting `orchestration:operate` on paired devices to edit that environment's consent).

#### Scenario: User clicks Allow from status-bar affordance

- GIVEN Claude usage is visible in the status bar and the active environment's Claude usage access is `ask`
- WHEN the user clicks the Claude usage affordance and chooses Allow
- THEN the client updates the active environment's Claude usage access to `allow`, triggers one immediate forced (`force: true`) Claude-only usage refresh, and displays the usage readout.

#### Scenario: User chooses Don't allow and later re-enables from Settings for a remote environment

- GIVEN Codex usage is visible in the status bar and the active remote environment's Codex usage access is `ask`
- WHEN the user chooses Don't allow
- THEN Codex usage access on that remote environment becomes `deny`, the Codex chip disappears from the status bar, and selecting that remote environment in Settings -> Status bar lets the user change Codex back to `Ask` or `Allow`.

#### Scenario: Visibility and consent remain independent

- GIVEN the user sets Codex usage access to `deny` on an environment, hides Codex in Settings -> Status bar, and later shows Codex again
- WHEN Codex is shown again
- THEN Codex usage access on that environment remains `deny`, and the application MUST NOT read the Codex sign-in store until the user explicitly changes consent to `allow`.

### R11. Backward compatibility with older remote servers for usage consent [Should]

WHERE a connected remote server does not advertise the `usageAccess` capability, the client SHALL filter usage refreshes by status-bar visibility settings and SHALL hold automatic and Settings-triggered usage refreshes behind a local per-environment consent choice (`ask`, `allow`, or `deny`, defaulting to `ask`) until the user allows.

#### Scenario: Older server without capability receives zero unconsented polls

- GIVEN a connected remote server whose capabilities omit `usageAccess` and whose local client consent for Claude is `ask`
- WHEN the window is focused with Claude visible in the status bar
- THEN the client sends zero usage refresh requests for Claude until the user selects Allow in the status-bar affordance.

#### Scenario: Older server with hidden provider never polled even after earlier allow

- GIVEN an older remote server where the user previously allowed Claude locally and then hides Claude in status-bar visibility settings
- WHEN the status bar auto-refresh runs
- THEN the client MUST NOT include Claude in any usage refresh request.

## Constraints and assumptions

- Existing paired session lifetime constant is `SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1_000` (30 days); pending-pairing sweep grace is `PENDING_PAIRING_SWEEP_GRACE_MS = 2 * 60 * 1_000` (2 minutes) (`apps/server/src/auth/service.rs:43,51`). SQLite `auth_sessions` rows are already retained rather than deleted, and expiry is evaluated from signed claims before DB lookup (`service.rs:1177-1185`).
- Existing `e2ee_error` message is `{ type: "e2ee_error", code: "unauthorized" | "protocol" }` (`packages/contracts/src/remotePairing.ts:62-68`); new fields (`reason`, `expiredAt`, `traceId`) and `expiresAt` on `e2ee_authenticated` / bearer ack MUST be optional so older clients and servers remain wire-compatible.
- Existing `ServerProviderUsageStatus` is a strict literal union (`"idle" | "fetching" | "ok" | "error" | "unavailable"` in `packages/contracts/src/providerUsage.ts:9-15`); consent state MUST be sent in an additive optional field alongside `status: "unavailable"` so older clients still decode `ServerProviderUsageResult`.
- Every new capability flag (`sessionRenewal`, `usageAccess`) MUST be added to every descriptor producer (`apps/server/src/lifecycle.rs:69-93`, `apps/server/src/http.rs:756-788`, `apps/server/src/production/control.rs`, and `docs/architecture/remote.md:731-736`).
- New profiler events MUST be documented in `docs/skills/bibcode-profiler/references/` and `docs/architecture/overview.md#profiler` per `AGENTS.md`.
- Living doc `docs/architecture/remote.md:664-666` MUST be updated in the same change to document `Settings -> Status bar -> Usage access` as an explicit per-environment settings exception (and that `orchestration:operate` on paired devices is accepted to toggle host usage access).
- Existing `statusBarItems` defaults to `["claude", "codex", "resource-usage"]` in client settings (`packages/contracts/src/settings.ts:29-35`); status-bar auto-refresh interval is `30_000` ms while visible and focused (`apps/web/src/components/status-bar/AppStatusBar.tsx:50`).
- Antigravity usage polling remains permanently removed per #429 (`apps/server/src/provider_usage/mod.rs:359-371`).
- UI copy obeys `UI.md`: minimum font size `text-xs` (12px), no alpha reduction on `text-muted-foreground`, no em dashes (`bibcode/no-em-dash-copy`), concise plain-language controls.

## Decisions

D1. Gate structured `e2ee_error` rejection reasons (`expired` + `expiredAt`, `revoked`, `unknown_session`, `pending_delivery`, `claim_mismatch`, `store_error`) behind both HMAC signature verification AND `kind == "session"` (since WS tickets and MCP tokens share the HMAC key); return generic `unauthorized` + `traceId` for unverified or non-session tokens, map `store_error` to a retryable transient client error (not auth-blocked Pair again), and always log a fixed non-secret warning class + documented profiler event on the server.
Alternatives considered: logging server-side only without wire reasons; gating on HMAC without checking `kind == "session"`; treating `store_error` as auth-blocked Pair again.
Decided by: user + codebase review fix (`kind == "session"` and retryable `store_error`). Source: interview 2026-11-30 Q1 and Claude Fable 5.2 review 2026-11-30.

D2. Propagate optional `expiresAt` in `e2ee_authenticated` and bearer ack frames and persist nullable `expiresAt` in the client catalog/credential; renew active E2EE paired sessions right after authentication (before subscriptions) using an atomic, `renews_session_id`-bound two-phase RPC (`renew` -> dual-slot client staging -> atomic single-transaction `confirm` promoting replacement, revoking superseded session, and closing the live socket); discard the staged token ONLY on signature-verified `revoked`/`unknown_session`/`expired`, falling back to the active token without blocking on `pending_delivery` or transient failures.
Alternatives considered: keeping live socket open; separate promote/revoke transactions (races with sweep); discarding staged token on any failure or blocking on `pending_delivery` (strands client on restart/second tab).
Decided by: user + codebase review fix (`expiresAt` wire/storage, atomic bound confirm, `pending_delivery` fallback). Source: interview 2026-11-30 Q2, Review Q1, and Claude Fable 5.2 review 2026-11-30.

D3. Provide an in-place Pair again recovery action on auth-blocked saved bearer remote server cards and in every saved bearer server row's overflow menu (excluding SSH and Relay targets), matching on accepted storage identity (`storageInstanceId`), updating credential, persisted `expiresAt`, and endpoint URLs, preserving local alias, and requiring explicit user confirmation if `hostKey` changed or on legacy entries missing `hostKey`/accepted identity.
Alternatives considered: matching on `environmentId`; allowing Pair again on SSH/Relay targets; refusing rotated host keys permanently.
Decided by: user + codebase review fix (accepted storage identity + legacy null handling). Source: interview 2026-11-30 Q3, Review Q4, and Claude Fable 5.2 review 2026-11-30.

D4. Persist per-provider `usageAccess` (`ask`, `allow`, `deny`, defaulting to `ask` for both fresh and upgraded environments) in environment server settings and enforce it inside `ProviderUsageService` (including omitted `providers` lists, without consuming the 30s throttle slot on consent-denied calls, with `force: true` on post-Allow refresh, and aborting in-flight workers + dropping generation on revocation), gated by `usageAccess` capability with client-side visibility and local consent fallback for older servers.
Alternatives considered: client-settings-only gating; leaving in-flight refresh to race with cache purge; letting 30s throttle swallow post-Allow refresh.
Decided by: user + codebase review fix (abort in-flight worker, `force: true`, throttle slot, omitted `providers`). Source: interview 2026-11-30 Q4, Q5, Q8, Review Q3, and Claude Fable 5.2 review 2026-11-30.

D5. Surface first-read usage consent via a non-modal status-bar affordance (Allow / Don't allow) when visible and `ask`, hide the status-bar usage chip cleanly when `deny`, and add an environment selector (defaulting to the active environment) with per-provider `Ask` / `Allow` / `Deny` controls in Settings -> Status bar — explicitly amending `docs/architecture/remote.md:664-666` to document this per-environment settings exception and accepting `orchestration:operate` on paired devices to edit it.
Alternatives considered: blocking startup modal dialog; keeping Settings primary-environment-only (locks out remote-environment consent changes after denial).
Decided by: user. Source: interview 2026-11-30 Q6, Review Q2, and Claude Fable 5.2 review decision 2026-11-30 Q4.

D6. Display each active session's expiry date in Paired clients (existing field), show a pre-expiry warning banner on saved bearer server cards when persisted non-null `expiresAt` is within 7 days, and warn during startup if a missing signing key is regenerated or a stored session is skipped on unknown scopes.
Alternatives considered: showing expiry only in Paired clients with no saved-card warning; silent signing-key regeneration.
Decided by: user + codebase review fix (signing-key regeneration warning). Source: interview 2026-11-30 Q7 and Claude Fable 5.2 review 2026-11-30.

D7. Reuse the existing 2-minute pending-pairing sweep grace for unconfirmed session-renewal records and store pre-capability server local usage consent in client persistence.
Alternatives considered: adding a separate renewal sweeper interval or skipping consent on older servers.
Decided by: agent's call. Source: existing pending-pairing sweeper behavior at commit `5985cd45d`.

## Risks

- **Mid-rotation crash, second tab, or sweep race during sliding renewal** -> Mitigated by atomic single-transaction confirm bound to `renews_session_id`, renewing right after auth before subscriptions, and staged-slot fallback that deletes staged token ONLY on signature-verified `revoked`/`unknown_session`/`expired` while falling back without blocking on `pending_delivery` (R5).
- **Wire incompatibility with mixed-version clients and servers** -> Mitigated by optional fields on `e2ee_error`, `e2ee_authenticated`, and bearer ack (R2-R3, R5), additive optional consent field alongside `status: "unavailable"` on usage snapshots (R9), capability flags across all descriptor producers, and client-side fallback for pre-capability servers (R11).
- **Accidental secret leakage or token-kind confusion** -> Mitigated by fixed enum rejection classes only (R1), requiring `kind == "session"` alongside HMAC verification (R2), explicit redaction tests asserting tokens/codes never appear in log or profiler output, and documented profiler schemas.
- **In-flight usage refresh repopulating cache after consent revocation, or 30s throttle swallowing post-Allow refresh** -> Mitigated by aborting in-flight workers and dropping generation on revocation, skipping throttle slots on denied calls, and passing `force: true` on post-Allow refresh (R9).
- **Send-to-agent out-of-tokens hint regressions when usage is `ask`/`deny`** -> Mitigated because switching away from `allow` purges cached snapshots (R9) and Send-to-agent treats unavailable snapshots as no-hint cleanly; add regression test coverage.

## Verification

- **R1-R2 (Server E2EE logging, profiler event, signature+kind-gated wire reason):** Rust server unit and integration tests covering every rejection class (`invalid_signature`, `expired`, `revoked`, `unknown_session`, `pending_delivery`, `claim_mismatch` including WS ticket / MCP access token / wrong transport / scope / audience, `store_error`, `pairing_refused`), asserting exact `e2ee_error` payload, warning class + `traceId`, profiler event emission + docs, and zero token/secret substrings.
- **R3-R4, R6 (Client error mapping, retryable `store_error`, Pair again, expiry display & 7-day warning):** Client-runtime unit tests for E2EE failure mapping (new structured fields, retryable `store_error`, older generic payload), persisted nullable `expiresAt`, and in-place re-pair (matching accepted `storageInstanceId` with URL/expiry update, changed `hostKey` and legacy null-identity confirmation gate, mismatched `storageInstanceId` refusal, SSH/Relay exclusion); web component tests for saved server cards and Paired clients expiry date.
- **R5, R7 (Atomic bound sliding renewal, `pending_delivery` fallback & restart persistence):** Rust server tests for `expiresAt` in `e2ee_authenticated` + bearer ack, atomic single-transaction renewal confirm, `renews_session_id` cross-session rejection, pending replacement hidden from Paired clients, signing-key regeneration warning, and server restart + pending sweep preserving active sessions; client-runtime dual-slot staging tests covering confirm-then-reconnect, `pending_delivery` non-blocking fallback inside 2-minute window, post-sweep `revoked`/`unknown_session` staged discard, and post-confirm crash recovery.
- **R8-R11 (Visibility-filtered polling, server-enforced consent, worker abort, non-modal UX, older-server fallback):** Rust server tests for `ProviderUsageService` proving zero fetcher invocations for `ask`/`deny` (explicit providers, omitted `providers`, forced refresh, typed error on Codex rate-limit reset, throttle slot untouched), in-flight worker abort + generation drop on `allow` -> `ask`/`deny`, `force: true` post-Allow refresh bypassing throttle, additive optional consent field with `status: "unavailable"`, and Antigravity staying excluded; capability descriptor tests across `lifecycle.rs`, `http.rs`, and `control.rs`; web tests for status bar and Settings -> Status bar / Agents plus `docs/architecture/remote.md` update.
- **Uncovered input classes:** Unknown/future `e2ee_error.reason` strings from newer servers degrade cleanly to generic credential rejection with `traceId`; malformed/corrupt `usageAccess` values in persisted settings fall back safely to `ask`; clock skew where client clock differs from server `expiresAt` relies on server authority for rejection while clamping client countdown labels to `"Expires soon"` / `"Expired"`.

## Appendix: interview record

- 2026-11-30 Evidence: `apps/server/src/rpc/e2ee.rs:1068-1144,1165-1170`, `apps/server/src/auth/service.rs:43,51,1135-1267,1374-1473,2132-2144`, `apps/server/src/persistence/repositories.rs:2955-3137`, `apps/server/src/lifecycle.rs:69-93,299`, `apps/server/src/auth/secret_store.rs:238-261`, `packages/contracts/src/remotePairing.ts:47-68`, `packages/client-runtime/src/connection/catalog.ts:32-63`, `packages/client-runtime/src/rpc/session.ts:115-140`, `packages/client-runtime/src/connection/pairingAdd.ts:237-269`, `apps/web/src/components/settings/remote-servers/ConnectTab.tsx:172-530`, `apps/web/src/components/status-bar/AppStatusBar.tsx:193-271,611-624`, `apps/web/src/components/settings/SettingsPanels.tsx:1610-1626,2094-2106`, `apps/server/src/provider_usage/mod.rs:287-505,1187-1189`, `docs/architecture/remote.md:664-666,731-736` / Decision: Confirmed all current paths and Claude Fable 5.2 findings.
- 2026-11-30 Q (initial + independent read): All Batch A requirements settled and approved; see Decisions D1-D7.
- 2026-11-30 Q (Claude Fable 5.2 review): Amend `docs/architecture/remote.md` so Settings -> Status bar -> Usage access is an explicit per-environment exception (accepting `orchestration:operate` on paired devices), and fold all verified technical fixes (`expiresAt` wire/storage, `pending_delivery` non-blocking fallback, atomic `renews_session_id`-bound confirm, retryable `store_error`, `kind == "session"` gate, in-flight worker abort + `force: true` post-Allow refresh, descriptor producers, profiler docs)? / Recommended: Yes / Decision: Accepted.
