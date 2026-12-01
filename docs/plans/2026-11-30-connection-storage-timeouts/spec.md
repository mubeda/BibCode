# Connection Storage Cache-Timeout Isolation, Recovery, and Durable Diagnostics

Status: Approved 2026-11-30 (approved in chat by the user)
Size: full Mode: quick Type: bug class
Source: https://github.com/mubeda/BibCode/issues/448

## Problem

A single slow best-effort IndexedDB cache write (`saveShell` or `saveThread`) exceeding the 10-second deadline calls `reportConnectionDatabaseTimedOut`, which puts global connection-database health into a sticky `unavailable` / `timedOut` state that never clears during the session and locks the entire app behind an undismissable "Connection storage is not responding" modal with Reload hidden (observed on desktop v0.19.0 macOS arm64, confirmed in `apps/web/src/connection/storage.ts`, `databaseHealth.ts`, and `ConnectionDatabaseRecoveryDialog.tsx` at commit `5985cd45d`). Nothing is written to persistent logs or the profiler, so quitting to recover erases all evidence of the stall.

## Goals

1. A slow or hung best-effort shell, thread, or quarantine cache operation in IndexedDB never locks the user out of the application.
2. Blocking `open` and IndexedDB-backed `catalog` timeouts keep clear **Quit and reopen BiBCode** guidance (matching the documented WebKit in-flight IndexedDB constraint), while an already-open database automatically returns health to `ready` once a subsequent `catalog` operation succeeds.
3. Hidden-page WebKit timer throttling does not trigger false 10-second deadlines while the page is not visible, while capping total hidden extension so uninterruptible catalog operations stay bounded.
4. Every missed IndexedDB deadline leaves a content-free diagnostic record in persistent server logs (and in the profiler when enabled) — including early `open` timeouts and hosted remote-client timeouts buffered in bounded `localStorage` until the next primary connect — so a diagnostics bundle taken after restart always contains it without breaking older servers.

## Non-goals

- Diagnosing or patching WebKit's underlying silent-IndexedDB-request behavior (#381 / #395 item 5) — this spec fixes BiBCode's disproportionate failure reaction and captures the diagnostics needed to separate slow writes from hung WebKit requests.
- Reintroducing a **Reload** button on timed-out modals — `docs/architecture/connection-runtime.md:485-488` and `apps/desktop/e2e/wdio.conf.ts:104-105` document that reloading in the same WebKit process with an in-flight IndexedDB request leaves subsequent opens pending; quit and reopen remains the primary recovery guidance on genuine `open`/`catalog` timeouts unless future E2E proves WebKit recovery.
- Reworking eager startup database opening into a lazy/retryable background opener — a failed startup `open` fails the one-shot connection runtime layer (`storage.ts:731-735`) and late opens remain intentionally closed (`storage.ts:249-250`).
- Moving desktop connection catalog storage out of the native desktop bridge — desktop already stores saved servers, credentials, and accepted storage identities natively, not in IndexedDB.
- Adding a destructive reset button on timed-out states — a timed-out store does not imply corruption, so destructive reset remains restricted to `incompatible` schema states.
- **Anti-goals (count as failure even if tests pass):**
  - Opening the blocking recovery dialog for any timeout on the `shell` or `thread` cache object stores or best-effort catalog quarantine writes.
  - Letting debounced `shell`/`thread` cache successes or muted late `open` callbacks prematurely dismiss a blocking timeout modal.
  - Sending an unregistered diagnostic WebSocket RPC to an older server that lacks the capability flag, or omitting `required_scope` registration on the server RPC.
  - Recording IndexedDB keys, thread/environment IDs, serialized shell/thread payloads, credentials, or file paths in any timeout diagnostic record or `localStorage` buffer.
  - Breaking the desktop E2E connection-store readiness harness (`data-connection-store` attribute semantics: `pending` | `ready` | `failed`).

## Users and scenarios

1. **As a desktop user running active chats**, I want a slow or unanswered shell/thread cache write to fail locally without locking the app behind a modal, so that I do not have to quit BiBCode and interrupt running local agent turns.
2. **As a user whose browser-mode catalog stalls temporarily on an already-open database**, I want the blocking recovery dialog to clear automatically if a subsequent `catalog` request succeeds, while keeping honest Quit-and-reopen guidance when a startup `open` or stuck `catalog` genuinely hangs.
3. **As an operator diagnosing a future IndexedDB stall**, I want every missed deadline (including startup `open` timeouts and whether a late answer arrived afterward) recorded durably in the server warning log and profiler without any sensitive keys or values, so that a diagnostics bundle taken after restart still contains it.

## Requirements

### R1. Scope IndexedDB deadline failures by store criticality [Must]

IF an IndexedDB request on a cache-only store (`shell` or `thread`, covering `saveShell`, `saveThread`, `loadShell`, `loadThread`, `removeThread`, and `clear-environment`) or a best-effort quarantine write (`catalog` quarantine) misses its deadline, THEN `withDeadline` (parameterized with explicit store/criticality) SHALL fail that operation locally and log a warning without reporting global timed-out health, opening the blocking recovery dialog, or showing a toast.

#### Scenario: Hung `saveShell`, `saveThread`, or best-effort quarantine write keeps the app usable

- GIVEN a stubbed IndexedDB where `write` on the `shell` or `thread` store (or a best-effort quarantine write) never fires `complete` or `error`
- WHEN the deadline elapses
- THEN the operation rejects locally, logs a warning, emits a durable diagnostic record (R5), leaves global connection database health at `ready` and `data-connection-store="ready"`, and MUST NOT open the blocking recovery dialog or show a toast.

#### Scenario: Hung `open` or blocking IndexedDB-backed `catalog` still triggers blocking health state

- GIVEN a stubbed IndexedDB where `open` (on any host) or a blocking `catalog` store operation (on a host where the catalog lives in IndexedDB) never answers before the deadline
- WHEN the deadline elapses
- THEN the connection storage layer reports global timed-out `unavailable` health (`data-connection-store="failed"`) and opens the blocking recovery dialog.

### R2. Automatic health recovery on subsequent `catalog` success over an open handle [Must]

WHILE global connection database health is in a timed-out `unavailable` state on an already-open database handle, WHEN a subsequent blocking `catalog` operation completes successfully on that open handle, the database health store SHALL republish `ready` health without requiring an application restart; muted late `open` callbacks (after the one-shot startup runtime layer already failed), `shell`/`thread` cache successes, and `incompatible` states MUST NOT republish `ready`.

#### Scenario: Later successful `catalog` request clears timed-out state

- GIVEN global connection database health entered `unavailable` (`timedOut: true`) after a missed blocking `catalog` deadline on an already-open browser IndexedDB handle
- WHEN a later blocking `catalog` read or write completes successfully on that handle
- THEN connection database health transitions back to `{ status: "ready", message: null }` (with `timedOut` unset) and the blocking recovery dialog closes automatically.

#### Scenario: Late `open`, debounced `shell`/`thread` cache success, or `incompatible` state does not clear blocking health

- GIVEN global connection database health is `unavailable` (`timedOut: true`) due to a startup `open` timeout (where the late open handle is intentionally closed) or a `catalog` timeout, or is `incompatible` (`VersionError`)
- WHEN a late `open` fires after deadline, or a `shell`/`thread` cache operation succeeds without a successful blocking `catalog` operation
- THEN global connection database health MUST NOT transition to `ready` or dismiss the blocking recovery dialog over a failed runtime.

### R3. Honest Quit-and-reopen recovery dialog on blocking timeouts [Must]

WHILE the connection database recovery dialog is displayed for a timed-out state (`open` or blocking IndexedDB-backed `catalog`), the recovery dialog SHALL keep **Quit BiBCode and open it again** as the primary recovery guidance alongside **Copy diagnostics**, SHALL NOT render a **Reload** button (preserving `docs/architecture/connection-runtime.md:485-488`), and SHALL NOT offer destructive data deletion.

#### Scenario: Startup `open` timeout modal keeps Quit guidance and Copy diagnostics without Reload or Reset

- GIVEN startup database open missed its deadline and set timed-out `unavailable` health
- WHEN the recovery dialog renders
- THEN the dialog renders "Connection storage is not responding", Quit-and-reopen guidance, and **Copy diagnostics**, and MUST NOT render a **Reload** button or the destructive reset button.

#### Scenario: Cache-only timeout does not render the modal at all

- GIVEN only a `shell` or `thread` cache operation timed out
- WHEN the app renders
- THEN the recovery dialog remains closed and `data-connection-store` stays `"ready"`.

### R4. Visibility-aware deadline measurement with bounded hidden extension [Should]

WHILE `document.visibilityState` is not `"visible"`, the IndexedDB deadline timer SHALL pause (resuming or resetting the remaining visible budget upon returning to `"visible"`) up to a hard wall-clock safety cap (5 minutes) so macOS WebKit background timer throttling does not trigger false 10-second timeouts while hidden while keeping uninterruptible catalog operations bounded.

#### Scenario: Hidden page does not falsely fire the 10-second deadline

- GIVEN a cache write starts and `document.visibilityState` transitions to `"hidden"` after 2 seconds, staying hidden for 20 seconds before returning to `"visible"` and completing 1 second later
- WHEN the page resumes visibility and the transaction completes
- THEN the write succeeds cleanly and MUST NOT fire a missed-deadline timeout while hidden.

#### Scenario: Visible 10-second deadline and hidden wall-clock cap both enforce termination

- GIVEN `document.visibilityState` stays `"visible"` for 10 seconds with no answer, OR stays `"hidden"` past the 5-minute wall-clock cap with no answer
- WHEN the active bound elapses
- THEN the deadline fires cleanly and settles the request as timed out.

### R5. Capability-gated content-free durable diagnostics with bounded `localStorage` queue [Must]

IF any IndexedDB request misses its deadline (whether cache-only, `open`, or `catalog`), THEN BiBCode SHALL create one content-free diagnostic record containing `operation`, `store` (`open` | `catalog` | `shell` | `thread`), `valueBytes` (numeric byte estimate or `null` for non-writes), `elapsedMs`, `visibilityState`, and `lateAnswer` (`none` | `success` | `complete` | `error` | `abort`, updated if a late event arrives within 60 seconds after the deadline), SHALL send it over a capability-gated WebSocket RPC (with explicit `required_scope` registration) to the primary server when connected and supported — or buffer up to 20 content-free records in `localStorage` when no primary server is connected yet (such as startup `open` timeouts or hosted remote-client pages) and flush them on the next capability-advertised primary connect — and SHALL persist each received record via a structured server warning log (plus a redacted profiler event documented in profiler references when the profiler is enabled) so a diagnostics bundle collected after restart still contains it.

#### Scenario: Timeout record survives restart even with Profiler disabled (both live and buffered `open` timeouts)

- GIVEN the Profiler is disabled, the primary server advertises the storage-timeout diagnostics capability, and either (a) a `saveThread` write (value size ~48 KiB) misses its 10-second deadline (causing `transaction.abort()` and observing a late `abort` or `error` event 2 seconds later), or (b) a startup `open` times out before WebSocket connect and settles with a late `success` 3 seconds later before the user restarts BiBCode
- WHEN the live RPC sends or the next primary connect flushes the bounded `localStorage` queue
- THEN the persisted server log contains the structured warning with `operation`, `store`, `value_bytes`, `elapsed_ms`, `visibility_state`, and `late_answer` (`abort`/`error` for aborted writes, `success` for late reads/`open`), and MUST NOT contain any IndexedDB key, thread ID, environment ID, or payload content.

#### Scenario: Older server without capability degrades safely without protocol defect

- GIVEN the client connects to an older server that omits the storage-timeout diagnostics capability flag
- WHEN a deadline fires or queued `localStorage` diagnostics exist
- THEN the client logs locally without invoking the unregistered WebSocket RPC, and MUST NOT trigger a connection-level protocol defect, block recovery, or grow `localStorage` past 20 entries.

## Constraints and assumptions

- Existing IndexedDB deadline is `CONNECTION_DATABASE_DEADLINE_MS = 10_000` ms (`apps/web/src/connection/databaseHealth.ts:14`); bounded hidden-tab safety cap is `300_000` ms (5 minutes) (agent's call: prevents an uninterruptible catalog compare-and-set from hanging forever if a tab remains hidden).
- Existing IndexedDB object stores are `catalog`, `shell`, and `thread` (`apps/web/src/connection/storage.ts:228-236`); on protected desktop hosts `connectionCatalogLivesInIndexedDb()` returns `false` because the catalog lives in the native desktop bridge (`storage.ts:196-202`). Best-effort quarantine writes to `catalog` (`storage.ts:513-514`) are explicitly tagged non-blocking.
- Existing desktop E2E connection-store readiness harness inspects `<html data-connection-store="pending|ready|failed">` (`apps/web/src/connection/connectionStoreReadiness.ts:11`, `apps/desktop/e2e/wdio.conf.ts:116-118`); `open` timeouts keep setting `failed` while cache-only timeouts leave it `ready`.
- Because `withDeadline` calls `transaction?.abort()` at deadline (`storage.ts:166-170`), a slow write that finishes after deadline settles as `abort` (or `error`), whereas reads and `open` settle as `success` (or `error`). `lateAnswer` therefore uses `"none" | "success" | "complete" | "error" | "abort"`.
- Calling an unregistered WebSocket RPC method on an older server triggers a connection-level `Defect` (`apps/server/src/rpc/session.rs:1308-1317`), and any new server RPC MUST also register its `required_scope` (`session.rs:1319-1331`) and advertise its capability flag in every descriptor producer (`apps/server/src/lifecycle.rs`, `apps/server/src/http.rs`, `docs/architecture/remote.md`).
- New profiler events MUST be documented in `docs/skills/bibcode-profiler/references/` and `docs/architecture/overview.md#profiler` per `AGENTS.md`.
- Bounded `localStorage` queue for pre-connect / hosted-remote timeout diagnostics holds at most 20 content-free records (FIFO eviction) and catches `QuotaExceededError` / disabled storage silently so it never throws.
- Server RPC for reporting content-free client storage timeouts is rate-limited per connection (e.g., max 20 reports/minute) and accepts only fixed enum values (`operation`, `store`, `visibilityState`, `lateAnswer`) plus bounded integers (`valueBytes`, `elapsedMs`, `lateElapsedMs`) so an untrusted or looping client cannot flood server logs or inject free-form strings.

## Decisions

D1. Scope missed IndexedDB deadlines by store/operation criticality: `shell`, `thread`, and best-effort quarantine operations fail locally with a warning and durable diagnostic (no blocking modal, no noisy toast), while `open` and blocking IndexedDB-backed `catalog` operations keep the blocking recovery dialog.
Alternatives considered: showing a non-blocking toast on every cache timeout (noisy on 500 ms debounced best-effort writes); keeping global blocking modal for all operations (locks out active work over a disposable cache write).
Decided by: user + codebase review fix (quarantine classification). Source: interview 2026-11-30 #448 Q2 and Claude Fable 5.2 review 2026-11-30.

D2. Keep **Quit and reopen BiBCode** as the primary recovery action on blocking `open`/`catalog` timeouts (no Reload button, preserving `docs/architecture/connection-runtime.md:485-488`), and restrict automatic `ready` recovery to subsequent successful blocking `catalog` operations on an already-open handle (never late `open` callbacks, `shell`/`thread` cache successes, or `incompatible` states).
Alternatives considered: restoring Reload on timed-out modals (contradicts documented WebKit in-flight IndexedDB hang in `wdio.conf.ts:104-105`); allowing late `open` to republish `ready` over a failed one-shot runtime layer.
Decided by: user. Source: Claude Fable 5.2 review decision 2026-11-30 Q1.

D3. Send content-free timeout diagnostics from the client to the primary server over a capability-gated WebSocket RPC (with `required_scope` and every descriptor producer updated), buffered in a 20-entry `localStorage` queue whenever no primary server is connected yet (capturing early `open` timeouts and hosted remote pages) and flushed on the next capability-advertised primary connect; server persists every record as a structured warning log plus a documented redacted profiler event when enabled.
Alternatives considered: live RPC only (loses `open` timeouts and hosted remote-client timeouts); Profiler client-batch channel only (drops all evidence when Profiler is off).
Decided by: user + codebase review fix (`localStorage` queue, `lateAnswer` `success`, `required_scope`, descriptor producers, profiler docs). Source: interview 2026-11-30 #448 Q1, Review Q1, and Claude Fable 5.2 review 2026-11-30.

D4. Pause the 10-second IndexedDB deadline timer while `document.visibilityState !== "visible"`, capped at a 5-minute total wall-clock bound so uninterruptible catalog operations cannot hang indefinitely in a background tab.
Alternatives considered: measuring raw wall-clock 10 seconds regardless of visibility (false timeouts on macOS WebKit); uncapped pause while hidden (removes the only bound on uninterruptible catalog operations).
Decided by: user + codebase review fix (5-minute cap). Source: interview 2026-11-30 #448 Q3 and Claude Fable 5.2 review 2026-11-30.

## Risks

- **Server log flooding or injection from client-reported timeout RPC** -> Mitigated by strict enum-only fields (`operation`, `store`, `visibilityState`, `lateAnswer`), bounded numeric fields (`valueBytes`, `elapsedMs`, `lateElapsedMs`), zero free-form string fields, `required_scope` enforcement, and per-session rate limiting (Constraints).
- **Early `open` timeout before primary server WebSocket connects, or older server lacking capability** -> Mitigated by bounded 20-entry `localStorage` buffering + capability-gated flush on next connect (R5).
- **Desktop E2E readiness regression** -> Mitigated by preserving `data-connection-store` (`pending`/`ready`/`failed`) semantics on `open` timeouts, keeping `shell`/`thread` cache timeouts at `ready`, and verifying against `apps/desktop/e2e/wdio.conf.ts`.
- **Stale `lateAnswer` listeners leaking memory if requests hang forever** -> Mitigated by bounding the post-deadline late-answer observation window to 60 seconds and detaching listeners afterward.

## Verification

- **R1 (Store-scoped timeout isolation):** Web unit tests with a stubbed silent IndexedDB verifying `saveShell`, `saveThread`, `loadShell`, `loadThread`, `removeThread`, `clearEnvironment`, and best-effort quarantine writes time out locally without reporting global timed-out health, without changing `data-connection-store` from `ready`, without opening `ConnectionDatabaseRecoveryDialog`, and without showing a toast; verifying `open` and blocking IndexedDB-backed `catalog` timeouts still enter timed-out `unavailable` health (`data-connection-store="failed"`).
- **R2 (Automatic `ready` recovery scoped to open-handle `catalog`):** Web unit tests verifying that after a `catalog` timed-out state on an open handle, a subsequent successful blocking `catalog` request republishes `ready` and closes `ConnectionDatabaseRecoveryDialog`, while late `open` callbacks, `shell`/`thread` cache successes, and `incompatible` states do not clear it.
- **R3 (Honest Quit guidance without Reload on timed-out modals):** `ConnectionDatabaseRecoveryDialog` component tests covering cache-only timeout (no modal), startup `open` timeout (modal with Quit guidance and **Copy diagnostics**, zero Reload button, zero destructive reset), and `data-connection-store` attribute.
- **R4 (Visibility-aware deadline with 5-minute cap):** Fake-timer web unit tests transitioning `document.visibilityState` between `"visible"` and `"hidden"` proving 20s hidden time does not fire the 10-second deadline, 10 visible seconds fire it, and staying hidden past 5 minutes triggers the safety cap.
- **R5 (Capability-gated durable content-free diagnostics + `localStorage` queue):** Contract/capability tests (covering every descriptor producer) + Rust server RPC/scope/logging/profiler tests verifying `required_scope`, strict enum schema (`success`/`complete`/`error`/`abort`/`none`), rate limiting, persistent warning log with Profiler off, profiler event recording with Profiler on (plus updated profiler docs), and zero key/value leakage; web unit tests verifying `localStorage` buffering on pre-connect `open` timeouts + flush on next primary connect, capability gating (zero RPC sent to older servers), and late-answer follow-up (`abort` after write deadline abort, `success` on late read/`open`).
- **E2E & gates:** Desktop E2E connection-store readiness harness (`apps/desktop/e2e/wdio.conf.ts`), `docs/architecture/connection-runtime.md` consistency check, `vp check`, `vp run typecheck`, focused Rust and web/client-runtime tests.
- **Uncovered input classes:** Non-browser/SSR environments where `document` or `localStorage` is undefined fall back to standard 10-second wall-clock timer with `visibilityState: "unknown"` and skip `localStorage` buffering without throwing; non-serializable or circular cache values fall back to `valueBytes: null` without throwing.

## Appendix: interview record

- 2026-11-30 Evidence: `apps/web/src/connection/storage.ts:144-250,259-404,513-514,731-735`, `apps/web/src/connection/databaseHealth.ts:14,75,85-92`, `apps/web/src/connection/connectionStoreReadiness.ts:11`, `apps/web/src/components/ConnectionDatabaseRecoveryDialog.tsx:63,102-123,201`, `apps/server/src/rpc/session.rs:1308-1331`, `docs/architecture/connection-runtime.md:470-499`, `apps/desktop/e2e/wdio.conf.ts:104-118` / Decision: Confirmed global sticky timeout on all `withDeadline` callers including cache-only `shell`/`thread` stores and quarantine writes, documented Quit-only Reload exclusion on WebKit, late-open close behavior, `data-connection-store` attribute name, and `required_scope` requirement.
- 2026-11-30 Q: Persist content-free missed-deadline diagnostics via server warning log (+ Profiler event when enabled) vs Profiler-only? / Recommended: Server warning log + Profiler event when enabled / Decision: Accepted.
- 2026-11-30 Q: Keep cache-only timeouts silent in UI (log + durable diagnostic only) vs non-blocking toast? / Recommended: Silent in UI / Decision: Accepted.
- 2026-11-30 Q: Pause 10-second deadline while page is hidden and keep #448 in its own spec + plan folder (`docs/plans/2026-11-30-connection-storage-timeouts/`)? / Recommended: Yes / Decision: Accepted.
- 2026-11-30 Q (independent read): Gate the diagnostic WS RPC on an `ExecutionEnvironmentCapabilities` flag? / Recommended: Yes / Decision: Accepted.
- 2026-11-30 Q (Claude Fable 5.2 review): Keep Quit & reopen as primary action on `open`/`catalog` timeouts (no Reload until WebKit recovery is proven), restrict auto-recovery to open-handle `catalog` ops, cap hidden extension at 5 minutes, buffer pre-connect/hosted diagnostics in bounded `localStorage`, and add `success` to `lateAnswer`? / Recommended: Yes / Decision: Accepted.
