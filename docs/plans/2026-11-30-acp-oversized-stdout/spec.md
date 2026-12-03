# Shared ACP Oversized Stdout Tolerance, Diagnostics, and Continuation

Status: Approved 2026-11-30 (approved in chat by the user)
Size: full Mode: quick Type: bug class
Source: https://github.com/mubeda/BibCode/issues/447

## Problem

A single ACP JSON-RPC stdout line larger than 128 KiB (for example an `agy` `tool_call_update` notification repeating a written file's contents in its ignored non-standard `args` field) immediately closes the entire shared ACP connection with `transport_error: line_too_long`, failing the active chat turn and displaying a misleading "BiBCode lost its connection to Antigravity" banner (observed on v0.19.0, confirmed in shared ACP transport at commit `5985cd45d`, where the 128 KiB limit is 64 times smaller than Codex's 8 MiB ceiling, `read_bounded_line` reads 1 byte per `.await`, and the close path logs no diagnostic fields).

## Goals

1. Normal agent file reads, writes, and diffs producing ACP stdout lines up to 8 MiB complete without interrupting the session or multiplying memory/CPU across Antigravity, Cursor, and Grok.
2. An oversized `session/update` notification past 8 MiB is drained and skipped in bounded memory with privacy-safe diagnostics and a non-fatal work-log notice rather than terminating the active turn or leaving a tool item stuck spinning forever.
3. Fatal `line_too_long` failures (oversized responses, requests, or runaway lines without newlines) propagate structured `line_too_long` reason metadata across Antigravity, Cursor, and Grok, log privacy-safe diagnostics without payload text, explain clearly in the chat banner what happened and how to continue, and allow the next message in the thread to continue cleanly (via `session/resume` without history replay on Antigravity, and existing `session/load` on Cursor and Grok).

## Non-goals

- Reading Antigravity sign-in files or invoking `agy -p` — BiBCode communicates with Antigravity exclusively over `agy acp`.
- Parsing or storing the non-standard `args` payload of oversized `tool_call` / `tool_call_update` notifications — BiBCode already ignores `args` for normal tool updates.
- Adding full `item.*` tool-call projection to Grok — oversized notification warnings use the shared `runtime.warning` work-log activity uniformly across Antigravity, Cursor, and Grok.
- Adding `session/resume` support to Cursor or Grok — those providers continue using their existing `session/load` fallback.
- Changing Codex's 8 MiB transport limit or Claude's stream-json transport — those providers already use separate transports.
- **Anti-goals (count as failure even if tests pass):**
  - Logging raw JSON-RPC payload text, file contents, user paths, or tokens in `line_too_long` or oversized-notification warnings.
  - Allocating unbounded memory or reading 1 byte per `.await` while reading or draining a multi-megabyte stdout line.
  - Displaying "lost its connection" in the chat banner (either attribution or error message) when the turn failed with `line_too_long`.
  - Leaving a tool item spinning forever after a skipped >8 MiB `tool_call_update` or prematurely closing an active tool mid-turn.

## Users and scenarios

1. **As an Antigravity, Cursor, or Grok chat user**, I want normal agent turns that read, write, or diff large files to complete without crashing the session, so that my in-progress work and final answer are not lost.
2. **As a chat user whose provider sends a notification larger than 8 MiB**, I want the turn to continue, record a concise non-fatal work-log notice, and settle any skipped tool item cleanly at turn end, so that one huge tool payload neither kills the conversation nor leaves a stuck spinner.
3. **As a chat user or operator hitting a fatal `line_too_long` error**, I want a clear banner telling me the provider sent an oversized message and that sending my next message continues the thread, plus privacy-safe server logs identifying the method and byte count.

## Requirements

### R1. Shared 8 MiB buffered ACP stdout line ceiling [Must]

The shared ACP transport used by Antigravity, Cursor, and Grok SHALL accept JSON-RPC stdout lines up to 8 MiB (8,388,608 bytes) using buffered chunk reads (replacing the 1-byte-per-`.await` loop), moving `params` without redundant whole-line or whole-`params` cloning, stripping ignored `args` on `tool_call`/`tool_call_update` before queueing into a bounded incoming channel, while keeping the stderr line ceiling at 64 KiB.

#### Scenario: Antigravity, Cursor, or Grok `tool_call_update` over 2 MiB completes normally

- GIVEN an Antigravity, Cursor, or Grok ACP peer that emits a `session/update` `tool_call_update` notification containing an `args` payload of at least 2 MiB (well over the previous 128 KiB limit and under 8 MiB)
- WHEN the turn runs to completion
- THEN the shared ACP transport reads the line via buffered chunks without error, strips ignored `args` before queueing, delivers the notification, renders the tool item status (for providers that project tool items), and completes the turn with its final answer.

#### Scenario: Stderr line over 64 KiB remains bounded

- GIVEN an ACP peer that emits a single stderr line longer than 64 KiB
- WHEN the stderr reader processes the line
- THEN stderr reading stays bounded at 64 KiB per line and MUST NOT allocate 8 MiB for stderr.

### R2. Bounded draining, skipping, and turn-end settlement of oversized `session/update` notifications [Must]

IF an ACP stdout line exceeds the configured stdout maximum (default 8 MiB) and a depth-aware tokenizer over its leading 4 KiB prefix identifies a `session/update` JSON-RPC notification (`method` equal to `"session/update"` at JSON object depth 1, no top-level `"id"` observed in the prefix; `session/update` is notification-only in ACP), THEN the shared ACP transport SHALL discard the remaining bytes of that line in constant memory up to the 64 MiB runaway drain cap, SHALL emit a non-fatal `runtime.warning` work-log activity ("Skipped an oversized update; the turn continued.") carrying optional recovered `toolCallId` metadata (optional because `toolCallId` or `sessionUpdate` may follow `args` past the 4 KiB prefix), SHALL record any skipped in-flight `toolCallId` (or open tool items on that turn when `toolCallId` was past the prefix) so Antigravity/Cursor settle still-open tool items cleanly when the turn finishes without mutating lifecycle mid-turn, and SHALL continue reading subsequent lines on the same connection.

#### Scenario: Oversized `tool_call_update` past the stdout limit does not kill the turn or leave a stuck spinner

- GIVEN a configured stdout limit and an Antigravity, Cursor, or Grok ACP peer that emits a `tool_call` in progress, then sends a `session/update` `tool_call_update` notification exceeding that limit (whether `toolCallId` appears before or after the 4 KiB prefix) followed by a normal `agent_message_chunk` and prompt response
- WHEN the shared ACP transport reads stdout and the turn completes
- THEN the transport discards the oversized line past the limit in bounded memory, emits a non-fatal `runtime.warning` work-log entry (carrying `toolCallId` when recovered in the 4 KiB prefix) without prematurely closing the tool mid-turn, continues reading the next line, completes the turn normally, and settles any still-open tool item at turn end so no spinner remains stuck.

#### Scenario: Oversized JSON-RPC response, request, or unidentifiable line fails cleanly

- GIVEN an ACP stdout line exceeding the configured stdout limit whose 4 KiB prefix carries a top-level JSON-RPC `id` (response or server-to-client request), has a method other than `session/update`, lacks identifiable `"method": "session/update"` metadata in the prefix, or exceeds the 64 MiB runaway drain cap without a newline
- WHEN the shared ACP transport reads stdout
- THEN the transport fails the connection cleanly with `line_too_long` and MUST NOT silently drop a response or request or allocate unbounded memory.

### R3. Privacy-safe diagnostics for oversized ACP lines [Must]

IF an ACP stdout line exceeds the configured stdout maximum (whether skipped as an oversized `session/update` notification or rejected fatally as `line_too_long`), THEN the server SHALL write one warning log containing `stream`, `maximum`, `bytes_seen`, `lf_observed`, `method` (when recovered), `session_update` kind (when recovered), and deduplicated `pending_methods`, without any message content, file paths, or tokens.

#### Scenario: Fatal `line_too_long` logs privacy-safe metadata only

- GIVEN a peer sends an oversized JSON-RPC response while a `session/prompt` request is pending, embedding sensitive sentinel text inside the payload
- WHEN the transport rejects the line with `line_too_long`
- THEN the server emits a warning log containing `stream = "stdout"`, `maximum`, `bytes_seen`, `lf_observed`, recovered metadata (when present in the prefix), and `pending_methods = ["session/prompt"]`, and MUST NOT include any payload content, sentinel text, path, or token.

#### Scenario: Skipped oversized notification logs privacy-safe metadata only

- GIVEN a peer sends an oversized `session/update` `tool_call_update` notification embedding sentinel text in `args`
- WHEN the transport drains and skips the notification
- THEN the server emits a warning log containing `stream = "stdout"`, `maximum`, `bytes_seen`, `lf_observed = true`, `method = "session/update"`, and `session_update` (when present in the 4 KiB prefix), and MUST NOT include the sentinel text or `args` content.

### R4. Structured `lastErrorReason` persistence, reset rules, and specific UI banner copy for `line_too_long` [Must]

WHEN an Antigravity, Cursor, or Grok chat turn fails with typed transport error reason `line_too_long` (without relying on fragile error-string prefix matching), BiBCode SHALL emit `errorReason: "line_too_long"` from all three runtimes, SHALL persist and project optional `lastErrorReason` alongside `lastErrorClass` (adding the required SQLite projection migration and carrying both fields in a single error-state struct cleared at every `last_error_class: None` reset site so stale `line_too_long` never persists), and SHALL render both the chat banner attribution (`ChatView.logic.ts`) and error message so the user sees that the provider sent a single update larger than BiBCode accepts and that sending the next message continues the conversation, without using "lost its connection" wording in either string.

#### Scenario: `line_too_long` banner explains cause and continuation across shared ACP providers and clears on next turn

- GIVEN an Antigravity, Cursor, or Grok turn failed with `lastErrorClass: "transport_error"` and `lastErrorReason: "line_too_long"`
- WHEN the chat timeline renders the turn failure banner, and when a subsequent turn later runs or fails for another reason
- THEN the initial banner (attribution and message) states that the provider sent a single update larger than BiBCode accepts and that sending the next message continues the conversation without containing "lost its connection", and once the next turn starts or sets a different error, `lastErrorReason` is cleared alongside `lastErrorClass`.

#### Scenario: Other transport errors and older servers without `lastErrorReason` keep existing banner

- GIVEN a turn failed with `lastErrorClass: "transport_error"` and `lastErrorReason` absent or different from `"line_too_long"` (such as an unexpected process exit or an older server snapshot)
- WHEN the chat timeline renders the turn failure banner
- THEN the session decodes cleanly and the banner displays the existing connection-lost message.

### R5. Post-failure continuation via `session/resume` without history replay on Antigravity [Must]

WHEN the user sends a follow-up message in an Antigravity thread after a fatal `line_too_long` turn failure, the server SHALL spawn a fresh `agy acp` process, resume the existing provider session via `session/resume` (when advertised) without replaying prior history, and deliver the follow-up turn to completion (while Cursor and Grok continue using their existing `session/load` recovery path).

#### Scenario: Next message after fatal `line_too_long` succeeds on resumed Antigravity session

- GIVEN an Antigravity thread whose previous turn failed fatally with `line_too_long` (retiring the broken ACP connection) and a peer advertising `session/resume`
- WHEN the user sends a follow-up message in the same thread
- THEN BiBCode launches a new ACP process, calls `session/resume` with the saved provider session ID rather than `session/load`, receives the follow-up answer, and MUST NOT replay the prior oversized turn history.

#### Scenario: Follow-up when peer lacks `session/resume` falls back predictably

- GIVEN an ACP peer that does not advertise `session/resume` after a fatal `line_too_long`
- WHEN the user sends a follow-up message
- THEN BiBCode follows its existing fallback path without leaving the thread permanently stuck or entering a retry loop.

## Constraints and assumptions

- Existing shared ACP stdout limit is `128 * 1024` (128 KiB) and stderr limit is `64 * 1024` (64 KiB) (`apps/server/src/provider/cursor/acp.rs:26-33`); Codex's stdout limit is `8 * 1024 * 1024` (8 MiB) (`apps/server/src/provider/codex/protocol.rs:26`).
- Antigravity, Cursor, and Grok share `apps/server/src/provider/cursor/acp.rs`; all three receive the 8 MiB buffered reader ceiling, bounded incoming channel, `args` stripping before queueing, oversized `session/update` draining, privacy-safe diagnostics, and typed `errorReason: "line_too_long"` propagation (`packages/contracts/src/providerRuntime.ts:406` and Antigravity already have `errorReason`; Cursor, Grok, and the orchestration projection/migration add it).
- `lastErrorReason` MUST be optional/nullable in contracts and SQLite projection (`apps/server/src/persistence/migrations.rs`, `apps/server/src/orchestration/engine.rs`, `apps/server/src/production/provider_runtime.rs`) and MUST be grouped with `last_error_class` in one typed struct so every reset path clears both together.
- Leading prefix retained during oversized-line draining is bounded at 4 KiB (`4 * 1024` bytes) and parsed by a depth-aware JSON tokenizer (tracking string escapes and `{}`/`[]` nesting depth) so nested keys inside `params` cannot spoof top-level `"method"` or `"id"`.
- Maximum drained bytes for a single oversized line without `\n` is capped at 64 MiB (`64 * 1024 * 1024` bytes) (agent's call: bounds CPU/read time against a hung or malicious peer emitting infinite bytes without a newline while easily draining realistic multi-megabyte `tool_call_update` payloads).
- Because `session/update` is notification-only in ACP, confirming top-level `"method": "session/update"` with no top-level `"id"` in the 4 KiB prefix is safe to drain and skip; any line whose 4 KiB prefix has a top-level `"id"`, a different `"method"`, or no top-level `"method": "session/update"` fails closed with `line_too_long`.
- Typed `AcpProtocolError::LineTooLong` MUST propagate its reason structurally rather than matching formatted display-string prefixes (`acp.rs:917-930`).
- UI banner copy obeys `UI.md` (plain words, no em dashes per `bibcode/no-em-dash-copy`, minimum `text-xs`).

## Decisions

D1. Raise the shared ACP default `max_stdout_line_bytes` to 8 MiB across Antigravity, Cursor, and Grok using buffered chunk reads, moving `params`, dropping ignored `args` before queueing into a bounded incoming channel, and adding bounded oversized `session/update` notification draining/skipping past 8 MiB.
Alternatives considered: keeping the 1-byte-per-`.await` loop (causes 8.4M awaits per 8 MiB line); raising the limit for Antigravity only while leaving Cursor and Grok at 128 KiB; raising the limit to 8 MiB without draining notifications past 8 MiB.
Decided by: user (8 MiB + draining) and codebase review fix (buffered reads + bounded channel + drop `args`). Source: interview 2026-11-30 #447 Q1 and Claude Fable 5.2 review 2026-11-30.

D2. When an oversized `session/update` notification past 8 MiB is drained and skipped, log a privacy-safe warning, emit a non-fatal `runtime.warning` work-log entry carrying optional `toolCallId` metadata without mutating tool lifecycle mid-turn, and settle any open tool items affected by skipped updates cleanly when the turn ends so no tool spinner stays stuck forever.
Alternatives considered: emitting mid-turn `item.completed` immediately on skip (closes active tools early when a non-terminal update was skipped); never settling open tool items at turn end (leaves stuck spinners when the final `completed` update was the oversized one).
Decided by: user + codebase review fix. Source: interview 2026-11-30 #447 Q2, Review Q2, and Claude Fable 5.2 review 2026-11-30.

D3. Add optional `lastErrorReason` to the session wire/projection state (with SQLite migration and unified error-state reset struct alongside `last_error_class`), propagate typed `errorReason: "line_too_long"` from Antigravity, Cursor, and Grok without display-string prefix matching, and update both banner attribution and message strings for `line_too_long`.
Alternatives considered: substring-matching `lastError` in the web UI or in `acp.rs` (fragile and silently broken by rewording).
Decided by: user + codebase review fix. Source: interview 2026-11-30 #447 Review Q1 and Claude Fable 5.2 review 2026-11-30.

D4. Cap single-line draining past 8 MiB at 64 MiB and inspect the 4 KiB prefix with a depth-aware JSON tokenizer treating `session/update` as notification-only and failing closed on anything else.
Alternatives considered: unbounded draining until EOF/LF; naive substring checks that confuse nested keys with top-level JSON-RPC fields.
Decided by: agent's call + codebase review fix. Source: safety bound derived from #447 Option B and Claude Fable 5.2 review 2026-11-30.

## Risks

- **Prefix extractor misclassifying a response or nested key as `session/update`** -> Mitigated by a depth-aware JSON tokenizer (D4) that inspects only depth-1 keys for `"method": "session/update"` and absence of depth-1 `"id"`; everything else fails closed with `line_too_long`.
- **Skipped final `tool_call_update` (`completed`/`failed`) leaving a stuck spinner** -> Mitigated by tracking skipped updates and settling any still-open tool items cleanly when the turn finishes (R2).
- **Memory/CPU amplification on 8 MiB lines** -> Mitigated by buffered chunked reads, moving `params`, dropping ignored `args` before queueing, and bounding the incoming channel (R1).
- **Stale `lastErrorReason` surviving into a later error or healthy turn** -> Mitigated by bundling `last_error_class` and `last_error_reason` in one struct cleared at every reset site plus a SQLite projection migration (R4).
- **Mixed-version compatibility on `lastErrorReason`** -> Mitigated by making `lastErrorReason` optional/nullable in contracts and defaulting absent values cleanly in projection and web banner (R4).

## Verification

- **R1 (8 MiB buffered ceiling across Antigravity, Cursor, Grok):** Rust ACP unit tests and Antigravity/Cursor/Grok runtime fixture tests sending >2 MiB `tool_call_update` payloads under 8 MiB verifying buffered read completion, `args` dropped before queueing, bounded incoming channel, and stderr 64 KiB cap preserved.
- **R2 (Depth-aware prefix draining, skipping, and turn-end settlement):** Rust ACP unit and Antigravity/Cursor/Grok fixture tests with a small configured `max_stdout_line_bytes` (and default 8 MiB) proving: (a) oversized `session/update` notification drains in constant memory whether `toolCallId`/`sessionUpdate` appear before or after the 4 KiB prefix, emits non-fatal `runtime.warning` (with optional `toolCallId`), leaves active tools running mid-turn, settles still-open tool items at turn end (zero stuck spinners), and subsequent lines succeed; (b) oversized response, request, nested `"method": "session/update"` spoof, non-`session/update` notification, or >64 MiB no-LF runaway line fails cleanly with typed `line_too_long`.
- **R3 (Privacy-safe diagnostics):** Rust tracing-capture tests asserting warning logs include `stream`, `maximum`, `bytes_seen`, `lf_observed`, `method` (when recovered), `session_update` (when recovered), and `pending_methods` while asserting canary payload/token/path strings are completely absent.
- **R4 (`lastErrorReason` migration, reset rules & banner copy):** SQLite migration + projection tests confirming `last_error_reason` persists and clears together with `last_error_class` at every reset site; Cursor/Grok/Antigravity runtime tests asserting typed `errorReason: "line_too_long"` without display-prefix matching; web unit tests for `ThreadErrorBanner` and `threadErrorAttribution` confirming neither attribution nor message says "lost its connection" on `line_too_long`, while other `transport_error` reasons and older snapshots keep existing wording.
- **R5 (`session/resume` continuation):** Antigravity runtime fixture test where turn 1 fails fatally with `line_too_long`, the broken process retires, and turn 2 spawns a fresh ACP peer, calls `session/resume` (not `session/load`), and completes with an answer.
- **Uncovered input classes:** Multi-byte UTF-8 characters split across buffered read chunks or the 4 KiB prefix boundary are handled safely without panicking; CRLF (`\r\n`) endings on oversized lines drain cleanly without leaving a stray `\r` on the next line.

## Appendix: interview record

- 2026-11-30 Evidence: `apps/server/src/provider/cursor/acp.rs:26-33,640-804`, `apps/server/src/provider/antigravity/runtime.rs:7-10,198-199,2223-2240`, `apps/server/src/provider/codex/protocol.rs:24-26,739-755`, `apps/web/src/components/ChatView.logic.ts:845`, `apps/server/src/persistence/migrations.rs:2364-2368`, `apps/server/src/production/provider_runtime.rs:15043-15099` / Decision: Confirmed shared 128 KiB ACP stdout limit, 1-byte-per-await reader, fatal `read_bounded_line` without draining or diagnostic logging, Codex 8 MiB reference diagnostics, and missing `last_error_reason` projection column.
- 2026-11-30 Q: Apply both 8 MiB stdout ceiling and oversized `session/update` draining to shared ACP transport (Antigravity, Cursor, Grok)? / Recommended: Yes / Decision: Accepted.
- 2026-11-30 Q: Surface skipped >8 MiB notification in UI? / Recommended: Non-fatal `runtime.warning` work-log entry carrying optional `toolCallId` metadata / Decision: Accepted `runtime.warning`.
- 2026-11-30 Q: Keep #447 in its own focused spec + plan folder (`docs/plans/2026-11-30-acp-oversized-stdout/`)? / Recommended: Yes / Decision: Accepted.
- 2026-11-30 Q (independent read): Add optional `lastErrorReason` to `OrchestrationSession` and emit `errorReason: "line_too_long"` from Antigravity, Cursor, and Grok? / Recommended: Yes / Decision: Accepted.
- 2026-11-30 Codebase review (Claude Fable 5.2 high): Verified 4 majors (1-byte-per-await & clone amplification in `acp.rs`, stuck spinner on skipped `tool_call_update`, depth-aware tokenizer & optional `sessionUpdate`/`toolCallId` in 4 KiB prefix, `last_error_reason` migration & unified reset struct, plus Cursor/Grok `session/load` vs Antigravity `session/resume` and both banner strings); all folded into spec.
