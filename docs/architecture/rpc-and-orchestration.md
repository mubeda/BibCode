# RPC and orchestration

BiBCode uses Effect RPC over one authenticated WebSocket per connected
environment. The same protocol is used by browser and Tauri clients; the
desktop bridge is reserved for host-native capabilities.

## Full orchestration HTTP snapshot

The existing `GET /api/orchestration/snapshot` endpoint requires
`orchestration:read` and returns the declared `OrchestrationReadModel`.
Its camel-case project/default-thread identities and full message, activity,
plan, checkpoint and session records come from one full repository snapshot
load, the only remaining reader of the whole store.
The HTTP projection includes archived and deleted records with their markers;
WS shell snapshots retain their existing active/archived filtering.
Shared pure project/thread serializers keep the public field policy aligned,
with borrowed rows grouped once per thread for the full response. Persistence
states, command receipts and raw projection column names are not wire fields.
HTTP fields declared optional rather than nullable are omitted when absent;
the existing WS shell/thread output remains unchanged.

## Provider capabilities by workspace

`server.getProviderCapabilities` is a read-only unary RPC with
`{ instanceId, cwd }` input, authorized by `orchestration:read`. It returns the
selected provider's commands, skills,
agents, and partial-discovery issues for that directory and its user configuration.
Invalid contexts and failed discovery use `ServerProviderCapabilitiesError`.
Successful catalogs are served from a server cache and refreshed in the
background ([providers](./providers.md#workspace-capability-discovery)).
The request cannot override server-owned provider settings or credentials. It
uses the same authenticated environment RPC path in browser and desktop clients.
See [provider capability ownership and lifecycle](./providers.md#workspace-capability-discovery).

## CLI session import

`agentSessions.scan { projectId }` and
`agentSessions.import { projectId, sessions: [{ provider, sessionId }] }` are
unary RPCs that both require `orchestration:operate`, because scan returns
transcript content (first prompts as titles) from the server host's home
directory, outside BiBCode's own data. They are owned by
[`agent_sessions_rpc`](../../apps/server/src/production/agent_sessions_rpc.rs);
the bounded transcript reader is
[`agent_sessions`](../../apps/server/src/agent_sessions/mod.rs). Both fail with
`AgentSessionsError { message }`.

Scan reads Claude Code and Codex transcripts on the **server host** for the
built-in `claudeAgent` and `codex` instances (a disabled driver is not
scanned). It lists sessions whose first recorded working directory is the
project's workspace root after canonicalization, whose file changed in the last
30 days, newest first, at most 200 (`truncated` reports more). Each candidate
carries title, last activity and visible message count. `alreadyImported` is set
once thread `import:<instanceId>:<sessionId>` was deleted or its history command
was accepted, and `threadId` names that thread while it is live; an import
interrupted before its history committed stays selectable. `hostThreadId` is
set when that thread is a chat panel (a session continued from History), so the
dialog's **Open** shows the host with the panel active. Sessions run in a
worktree are not matched here; they belong to the worktree thread's History. Sessions another
BiBCode thread already runs (a `provider_turn_outbox.provider_session_id` or a
`provider_session_runtime` cursor owned by a thread other than their import)
are left out, because BiBCode's own conversations write into the same homes;
import skips them too. The scan keeps only metadata; import reads the
transcript again.

Import handles each requested session independently and reports it as
`imported { sessionId, threadId }` or `skipped { sessionId, reason }`. It
re-reads and re-validates the transcript, then:

1. dispatches `thread.create` with command ID `<threadId>:create`, unless an
   interrupted import already created the thread;
2. inserts a `suspended` `provider_session_runtime` row with the CLI session as
   its resume cursor only when the thread has no row, turn, or user message yet
   (see
   [imported CLI sessions](./providers.md#imported-cli-sessions)); a thread that
   started its own conversation before an interrupted import finished keeps it
   and the session is skipped;
3. dispatches the server-internal `thread.history.import` with command ID
   `<threadId>:history`, which emits one `thread.message-sent` per message
   (`turnId: null`, `streaming: false`, no attachments) for at most 200
   messages: the first user message and the latest ones. Its events carry
   `metadata.historyImport: true`, so effects capture no checkpoint baseline
   for them; the first real turn takes its own. The engine rejects it
   once the thread has a turn or a user message, so a turn another client
   started during the import keeps CLI history out of its conversation.

Both commands use a digest of the step and thread ID, so a retry after a
partial failure replays the committed steps; an accepted history command marks
the session imported. A deleted import keeps its thread ID and is skipped
rather than recreated. `thread.history.import` is rejected by public
`orchestration.dispatchCommand` like every other server-internal command.

### Terminal sessions in History

`agentSessions.listForThread { threadId }` and
`agentSessions.openInPanel { commandId, hostThreadId, sessionId, mode }` serve
the composer's **History** menu. Both require `orchestration:operate`, fail
with `AgentSessionsError { message }` (fixed texts, never transcript content),
and exist only on servers that advertise the `cliSessionHistory` capability
(decoded `false` when absent); a client shows an older server's thread only
its closed chats. They read only the built-in `claudeAgent` instance's config
directory; when that instance is off they fail with "Claude Code is turned off
on the server. Turn it on in Settings → Providers."

**List.** The server resolves the folder from the thread row: the thread, or
its host when it is a chat panel; the host's worktree, else the project's
workspace root. The client names no path. Listing reads the entry names of
`<config dir>/projects/` and keeps the directories that encode the folder or
its canonical path (a name Claude shortened past 200 characters matches by its
first 200), then stats only their `*.jsonl` files within the 30-day window.
One request opens at most 1,000 transcripts and reads at most 64 MiB; a file
whose stem is not a resumable UUID, is owned by another BiBCode thread, or was
seen already is rejected by name without being opened. Per transcript, newest
first, until 200 rows or the budget runs out (`truncated`):

- a head read takes the first cwd, which must match the folder, and the first
  `entrypoint`, which must be `cli` or absent; it stops at the first record
  that excludes the session (`sdk-*`, including BiBCode's own `sdk-rust`,
  `claude-desktop`, or any other) or at the first visible prompt;
- a tail read of the last 64 KiB takes the last `customTitle`, `aiTitle` and
  `gitBranch`; when it holds no title, a backward walk in 256 KiB steps
  searches the raw bytes for a buried `custom-title` or `aiTitle`, parsing only
  the matching line, within 16 MiB of the budget;
- the title is the last custom title, then the AI title, then the first prompt
  line (100 characters), then "Untitled session".

Liveness reads `<config dir>/sessions/*.json` once (at most 256 files of
64 KiB, fields `sessionId`, `pid` and `entrypoint`): a file naming the session
whose process runs makes it `live`; BiBCode's own `sdk-rust` entries are
skipped. A process the process table leaves out because this user may not
inspect it (a root process, or another user's under a restricted `/proc`)
still runs when a signal-zero check finds it, so it is `live` too. Only a complete read makes the rest `closed`; a missing or unreadable
directory, more than 256 files, or one file that is unreadable, unparsable or
oversized leaves every session not found live `unknown`. Claude Code keeps
the directory once it created it (observed on macOS with 2.1.310), so a
missing one means a version that writes none. Each row also reports
`importedThread { threadId, hostThreadId, archived, resumeRefused }` for an
import whose history committed, or `importDeleted`. `copySupported` is whether
the published provider inventory's Claude version is 2.0.73 or later. The read
runs off the async runtime and stops between files and records once the RPC is
cancelled, which a closed menu does.

**Open** creates a chat panel of the host and returns
`{ threadId, hostThreadId, outcome: created | existing }`:

1. It reads the host (live, not a panel) and resolves the folder as listing
   does. A copy (`mode: fork`) is refused unless `copySupported`.
2. The thread ID is `import:claudeAgent:<sessionId>` to resume, or
   `copy:claudeAgent:<forkId>` for a copy, where `forkId` is a UUID v4 taken
   from a SHA-256 of a fixed domain string, the command ID and the session ID:
   a retry with the same command ID reaches the same copy, every other command
   makes a new one. Because a copy's thread is not an import of `forkId`, the
   owner filter leaves the copy out of History and the Import dialog once its
   transcript exists beside the source's.
3. A thread with that ID whose history committed returns `existing` with its
   own host (`null` for a sidebar thread); one in another project is refused;
   a deleted resume thread is refused ("This session's chat was deleted. Choose
   Continue in a copy."); an interrupted import finishes and keeps its own kind
   and host.
4. It reloads the transcript through the folder's directories (walking every
   project only when they do not hold it), keeps only a terminal session, and
   for a resume checks liveness again: `live` or `unknown` is refused ("This
   session is open in a terminal. Choose Continue in a copy."). This read takes
   no lock.
5. Under the project mutation lock it re-reads the host and requires the folder
   from step 1 ("This thread's folder changed. Try again."). A thread with the
   ID that another open created meanwhile returns `existing` with that
   thread's own host, finishing its import if needed. Otherwise it dispatches
   `thread.create` as `<threadId>:create` with `kind: panel`, the host's ID,
   branch, worktree and runtime mode, interaction mode `default`, the import's
   model selection, and the session's title (`<title> (copy)` for a copy). The
   engine refuses a panel whose host was deleted meanwhile ("The thread was
   deleted.", see the
   [worktree catalog](./worktree-catalog.md#discovery-policy-and-adoption)).
6. It inserts the suspended runtime row in the host's runtime mode with cursor
   `{"sessionId": id}`, or `{"sessionId": forkId, "forkedFrom": sessionId}`
   for a copy, and dispatches `thread.history.import` as `<threadId>:history`,
   as import does.

Closing the menu does not cancel an open in flight; two clients resuming one
session reach the same thread, and the later one gets `existing`. The client
keeps an open's command ID until the server answers it or refuses it, so a
retry after a dropped connection reaches the copy the first attempt made.

## Session establishment

`ConnectionResolver` first produces a `PreparedConnection`. Remote bearer and
DPoP clients exchange their credential for a short-lived, one-purpose
WebSocket ticket and put only `wsTicket` on the `/ws` URL. `RpcSessionFactory`
then opens the socket, builds the Effect RPC client, and opens the connection's
one `subscribeServerConfig` stream. The session is ready only after the socket
opens and the first snapshot arrives; later config subscriptions on the same
session replay that stream.

The client allows 15 seconds from attempt start to a connected socket (for E2EE,
after authentication), then bounds the first snapshot by liveness and a
120-second configuring ceiling; see [Connection runtime](./connection-runtime.md#state-and-retry-policy).

Primary desktop/browser bootstraps may already have a host-authorized socket
URL, but they enter the same session and RPC pipeline.

## Wire protocol

The TypeScript client is built by
[`makeWsRpcProtocolClient`](../../packages/client-runtime/src/rpc/protocol.ts)
from the schema-only `WsRpcGroup`. The Rust mirror is
[`apps/server/src/rpc/message.rs`](../../apps/server/src/rpc/message.rs).

| Direction        | `_tag`                | Purpose                                                                           |
| ---------------- | --------------------- | --------------------------------------------------------------------------------- |
| Client to server | `Request`             | Numeric-string request ID, RPC tag, payload, headers, and optional trace context. |
| Client to server | `Ack`                 | Acknowledge streamed values for flow control.                                     |
| Client to server | `Interrupt`           | Cancel one request and its server work.                                           |
| Client to server | `Ping` / `Eof`        | Probe or close the protocol session.                                              |
| Server to client | `Chunk`               | Deliver one or more stream values.                                                |
| Server to client | `Exit`                | Complete with an Effect success or typed failure cause.                           |
| Server to client | `Defect`              | Report a protocol/session defect not tied to a normal typed failure.              |
| Server to client | `Pong`                | Answer a protocol probe.                                                          |
| Server to client | `ClientProtocolError` | Report malformed or unsupported client protocol input.                            |

A stream has one `Chunk` in flight: the server sends the next only after the
client's `Ack` for the previous one. Items the handler queued meanwhile leave
together in that next `Chunk`, in order, up to 64 KiB of encoded values (or the
connection's message limit when smaller); a failure or an item that does not
fit goes out after it. A slow link therefore costs a stream one round trip per
`Chunk` rather than one per item: before this, typing over a 250 ms link echoed
one key per round trip.

Schemas validate payloads at the client boundary. The Rust session validates
request IDs, registered method names, authorization scopes, cancellation, and
stream flow before invoking handlers. The read loop never waits on the
database: it checks IDs, capacity and the method's declared scope at once, then
starts the request's task, which authorizes the session against the auth store
and takes the maintenance admission before the handler runs. A request that
waits there is in flight, so `Interrupt` cancels it, and it keeps an E2EE
message's inbound byte permits until it is admitted. A refusal (a missing scope,
an invalid session, maintenance) that cannot be queued before its 5-second
deadline goes through the control lane, and one that reaches neither ends the
session. A periodic task that holds the single database worker therefore delays
only the requests behind it, and the read loop keeps answering `Ping`. When a
request's task ends, however it ends (a reply, a stream terminal, a refusal, an
interrupt or a panic), the session cancels the request's cancellation token, so
work its handler started ends with the request rather than with the connection.
A stream producer that kept waiting for events after its error terminal held an
engine event receiver for as long as the socket stayed open (#113).

Each connection has one writer task that owns the socket sink. It drains a
bounded control lane before every queued message: RPC `Pong`, interrupt exits,
`RpcOutboundAdmissionError` terminals, and client protocol errors (80 entries,
one per in-flight request plus room for Pongs). A `Ping` never ends the read
loop; when the lane is full its `Pong` is dropped, because the client's
liveness counts any inbound data. Terminal output and other data never use the
lane. Every write is bounded by progress: a record must be accepted within 20
seconds, a whole frame within its message deadline, and every message within
30 seconds plus its size at 16 KiB/s. When a deadline passes, the writer ends
the session at once, so the socket closes instead of staying open and silent.

Plain and E2EE sessions share one heartbeat rule. Once a socket is
authenticated (plain `/ws` after the upgrade, E2EE after `e2ee_authenticated`),
the heartbeat asks the writer for a WebSocket Ping every 15 seconds, which it
sends between frames or records. Ping deadlines advance from their scheduled
times, so small check delays do not accumulate. Every inbound frame, including
the browser's automatic Pong, counts as activity. A data write counts only if it
had to wait at least 100 ms for the peer to drain the socket before it completed; a write the
socket accepts at once, or after a brief internal handoff, proves nothing about
the peer, so small frames the server keeps sending to a frozen client never move
the silence origin. No control write (Ping, Pong, interrupt, admission terminal or
protocol error) is data progress. The heartbeat checks every 5 seconds and ends the session after
45 seconds without activity, so a stopped reader is reaped within 50 seconds.
A check that fires more than 10 seconds late, because the process was suspended
or starved, restarts the silence clock and Ping schedule with one immediate Ping
instead of reaping or sending catch-up Pings.
How a session ended, and the info log line an abnormal end writes, are described
in [Connection ends](#connection-ends). Device media sockets apply the same rule
once their ticket is redeemed and close as `slow` when it reaps them; see
[Device media sockets](./remote.md#device-media-sockets).
Inbound activity counts per complete frame, so a single plain request that
takes longer than 45 s to arrive on an otherwise idle connection is reaped (and
the client's own 30 s monitor ends it first); E2EE requests travel in records.
[Remote environments](./remote.md#direct-connection-e2ee) covers what reaping
releases on E2EE sessions.

A plain `/ws` client may offer the WebSocket subprotocol
`bibcode.rpc.chunked.v1`. When the server selects it, every RPC message over 64
KiB leaves as binary frames, one record per frame, in the E2EE record format:
`0x00` for the final record, `0x01` for a continuation, and `0x02` for a
stand-alone control message sent between the records of another message, which
the client returns without touching the partial message. Smaller messages stay
whole text frames, individual requests are never split, and the limits are 64 MiB and
2,048 records per message. Without the echoed subprotocol the server keeps
today's whole text frames. E2EE sockets always use records; `0x02` control
records are used there only when the client lists `interleave-v1` in
`e2ee_auth` and the server confirms it. Likewise, `0x10` marks every record of a
raw-deflate compressed server message only after the client lists `deflate-v1`
and the server confirms it ([Remote environments](./remote.md#direct-connection-e2ee)).

A plain client that can inflate raw deflate offers
`bibcode.rpc.chunked-deflate.v1` before `bibcode.rpc.chunked.v1`, except on a
loopback socket that is not an SSH tunnel (a backend on the same machine). The
server prefers it unless `BIBCODE_REMOTE_COMPRESSION=0` is set. Selecting it means
chunked records as above, and a data message of at least 16 KiB that compresses
smaller leaves in the `deflate-v1` form: binary records that all carry `0x10`,
even below 64 KiB. A server that predates it selects `bibcode.rpc.chunked.v1`
([design](../superpowers/specs/2026-10-13-e2ee-message-compression-design.md#addendum-2026-10-17-compression-on-plain-ws)).

A response that does not fit the connection's message limit (64 MiB on E2EE and
record-framed plain sockets) fails only its own request with a typed
`RpcResponseTooLargeError { method, bytes, limitBytes }`; the session stays
open. Clients decode it for every method through the client-runtime
`RpcTransportErrors` middleware, and its message reads "This result is too large
to send (<size>; limit 64 MiB)."
An unpaged `orchestration.replayEvents` stops reading and fails with the same
error as soon as its events pass 64 MiB, on every framing, so `bytes` is a lower
bound there.

## Server composition

`ProductionRuntime::start` constructs the durable services first, then
registers their RPC adapters in `RpcRegistry`:

- `OrchestrationEngine` owns command admission, persisted events, snapshots,
  and projections;
- `ProviderRuntimeSupervisor` owns provider session processes and native
  protocol adapters;
- `ActivityCancellationService` owns bounded, generation-fenced targeted
  cancellation admission and dispatches only server-held provider targets. The
  provider supervisor accepts those targets only for the matching current live
  session, runtime generation, and control registration, then invokes the
  driver's targeted-cancellation seam outside the ordered root turn-delivery
  lane. Drivers without an exact provider-native adapter fail closed with
  `targetUnavailable`; this path never translates an activity request into a
  root turn interrupt;
- `TurnDeliveryService` routes admitted turns to provider runtimes while
  preserving delivery and recovery invariants;
- activity, preview, Git/VCS, terminal, settings, diagnostics, authentication,
  and lifecycle services register their own unary or streaming methods.

The authoritative method inventory is
[`ACTIVE_RPC_METHODS`](../../apps/server/src/rpc/methods.rs). The authoritative
authorization mapping is
[`required_scope`](../../apps/server/src/auth/scope.rs); adding a live method
without exactly one declared scope fails a server test.

## Git process environment

Status, diff, the Git Manager, worktrees, refs, the watcher, turn checkpoints, the
bootstrap fetch and the other commands built on `git_environment()`
(`apps/server/src/git/repository.rs`) run Git noninteractively: `GCM_INTERACTIVE=never`,
empty `GIT_ASKPASS` and `SSH_ASKPASS`, `SSH_ASKPASS_REQUIRE=never`,
`GIT_TERMINAL_PROMPT=0` and `LC_ALL=C`. Reads add `GIT_OPTIONAL_LOCKS=0`. No operation
opens a credential window or prompt: a fetch, pull or push uses a stored credential
through a kept helper, or fails with an authentication error. The one exception is
[Git Credential Manager sign-in](#git-credential-manager-sign-in), a separate command the
person approves. `osxkeychain` and `libsecret` can still raise an OS Keychain or keyring
unlock dialog, and `ssh` can read a key passphrase from `/dev/tty`; no Git variable controls
those.

### Git Credential Manager sign-in

#325, [design](../plans/2026-11-07-git-manager-interactive-sign-in-design.md). On the
desktop's in-process server only, a fetch, pull or push the person starts can lead to Git
Credential Manager's (GCM) sign-in. Background Git (bootstrap fetch, watchers, automatic
fetch, checkpoints), the `/mcp` tools, paired devices, remote and WSL servers never prompt.

- **Eligibility.** `sign_in_eligible` (`production/git_manager_rpc.rs`) is true when
  `ServerConfig::interactive_git_sign_in` is set and the session's principal subject is
  `desktop-bootstrap`. Only `server_config_for_launch` in the desktop's in-process launch sets
  the flag; no CLI flag or bootstrap key does. A header, payload field or scope never grants
  it. `gitManager.runOperation` and `git.runStackedAction` are registered with their session
  context for this; the domain receives `CredentialPrompt::{Never, OfferSignIn}`.
- **Detection.** Operations keep `GCM_INTERACTIVE=never`. Git Manager `fetch`, `pull`,
  `push`, `publish-branch`, `force-push`, `tag-push`, `remote-branch-delete`, and
  `branch-delete` with `deleteRemote`, Source Control `vcs.pull` and the stacked action's
  push step report a sign-in when, on an eligible session, the failed command was not
  cancelled, a stderr line starts with GCM's
  `fatal: Cannot prompt because user interactivity has been disabled.` (compared without
  case), and `git remote get-url --all [--push] <remote>` prints exactly one `https://` URL
  without a query, fragment or `=`. The line is an untrusted hint: a remote's band-3
  sideband or a hook can print it, and it only shows the approval. The destination is that
  URL without user information, frozen at failure time, never text from stderr. Several URLs
  in the direction append "BiBCode offers a sign-in only for a remote with one {fetch | push}
  URL. Sign in with your own Git." to the authentication error. Nothing is retried.
- **Outcome.** Git Manager's `failed` event uses code `sign-in-required` and an optional
  `signIn { remote, destination, host, direction, resume }`; `vcs.pull` fails with
  `GitSignInRequiredError` carrying the same fields; `action_failed` gains an optional
  `signIn`. `resume` is the request to send after a sign-in, carrying `expectedDestination`.
  A branch delete resumes as `remote-branch-delete` of the failed remote step, because its
  local branch is already gone. A stacked action resumes without its commit: `commit_push`
  and `push` as `push`, the pull request actions as `create_pr` (`commit_push_pr` without
  `pullRequestHeadBranch`, so it pushes the current branch as before).
- **`git.signIn`** (unary, `orchestration:operate`, long-running) takes
  `{ projectId?, cwd, remote, direction, destination }`. It refuses an ineligible caller
  (`GitSignInUnavailableError`), validates `cwd` as the failed operation did (project
  ownership when `projectId` is given, then workspace admission), resolves the remote's URLs
  again and refuses a change or a second URL (`GitSignInDestinationChangedError`, with the
  new URL or null), and takes the server's single slot (`GitSignInBusyError`). It holds no
  project lock and no status mutation guard. In a new `0700` repository under
  `<state>/git-sign-in/`, removed on every outcome, it refuses when any
  `url.*.insteadOf` or `pushInsteadOf` value (`git config --includes -z --get-regexp`)
  prefixes the destination (`GitSignInRewrittenError`), then runs
  `git -c http.followRedirects=false -c http.<destination>.followRedirects=false` with
  `ls-remote <destination> HEAD` (fetch) or
  `push --dry-run --no-verify --porcelain <destination> :refs/heads/bibcode-sign-in-<uuid>`
  (push). Its environment is `git_environment()` without `GCM_INTERACTIVE` (so the person's
  own `GCM_INTERACTIVE` or `credential.interactive=never` still wins) plus
  `GIT_ALLOW_PROTOCOL=https`, on the network-transfer configuration with a 10-minute timeout.
  It answers `{ outcome, message }`: `signedIn` for exit 0 or a push refused only because the
  probe branch does not exist, `failed`, `timedOut` or `cancelled`. It is not run in a
  spawned task: an interrupt or lost connection drops it and the supervised runner kills the
  probe's process group or Job, which ends GCM and its `GitHub.UI` helper. Cancel does not
  undo a sign-in GCM already stored, nor close a browser tab or OS broker window GCM opened.
- **Resume.** A request with `expectedDestination` resolves its remote's URLs again right
  before its network step, under the lock and guard it already holds, and fails with
  `destination-changed` (Git Manager) or `GitSignInDestinationChangedError` (Source Control)
  unless there is exactly that one URL. The field can only add a refusal.

They read one curated subset of the system configuration (#282,
[design](../plans/2026-11-03-git-system-line-endings-design.md); #283,
[design](../plans/2026-11-07-checkpoint-git-isolation-design.md)), so the files they write
match the person's own Git, for example under Git for Windows' system `core.autocrlf=true`
and LFS filter, and a fetch authenticates as the person's does:

- **Probe.** Before the server starts, `git::system_config::install_once` reads
  `git config --system --includes -z --get-regexp` for `core.autocrlf`, `core.eol`,
  `core.safecrlf`, `core.symlinks`, `core.fscache`, `core.longpaths`,
  `filter.lfs.{clean,smudge,process,required}`, `credential.helper`, `http.sslBackend` and
  `http.sslCAInfo`, from an empty temporary directory. The
  two binaries call it, `bibcode serve` and the desktop's in-process backend, and
  `ServerRuntime::start` does not, so library and lifecycle tests keep
  `GIT_CONFIG_NOSYSTEM=1`. `bibcode serve` first resolves its data root the way startup
  does (`ServerConfig::resolve_data_root`), so the state directory is the absolute one the
  server will use, never a relative `--base-dir`.
- **Includes.** Unconditional `include.path` files are followed. `includeIf` cannot be
  resolved outside a repository and is not applied.
- **Values.** The last value of each key wins. Booleans are canonicalized as Git reads them,
  and an invalid last value drops its key. The written values are BiBCode's own constants,
  never text copied from the system file, except one validated path:
  - The LFS group is kept whole only when `clean` and `smudge` are present and every value
    byte-equals one `git lfs install` writes (with or without `--skip`, or the legacy
    `git-lfs clean %f` and `git-lfs smudge %f`), and `required` is a boolean. Any other
    `filter.lfs.*` value makes the policy `Unread` (below).
  - `credential.helper` is read as Git reads the list, an empty value resetting it. It is
    kept only when every entry is `manager`, `manager-core`, `osxkeychain`, `wincred`,
    `cache` or `store`; a path, arguments or a `!` command keep none.
    `credential.<url>.*` is not read.
  - `http.sslBackend` is one of `openssl`, `schannel`, `gnutls` and `secure-transport`.
    `http.sslCAInfo` is an absolute path to an existing regular file, without control
    characters or quotes, written as a quoted Git string with each `\` escaped.
- **The generated file.** The canonical values are written to
  `<state>/git/system-config-<hash>.gitconfig` in the server's own state directory, in the
  sections `[core]`, `[filter "lfs"]`, `[credential]` and `[http]`.
  The path loses a Windows `\\?\` verbatim prefix, which Git ignores in
  `GIT_CONFIG_SYSTEM`, and must be absolute, because Git resolves a relative one inside
  each repository. The write is atomic: a fresh `create_new` temporary name (`0600` on
  Unix) is renamed into place, in a `0700` directory on Unix. The server uses the file only
  if `<state>/git` is a real directory and the file is a regular file with exactly the bytes
  written. On Unix both must also be owned by the server and writable by no group or other
  user. The ancestors and Windows ACLs are not checked: the state directory already holds
  the database, so it is the trust boundary. Git then runs with `GIT_CONFIG_SYSTEM=<file>`
  and without `GIT_CONFIG_NOSYSTEM`. These are system-scope values, so repository and global settings
  still win. No hook, include, other filter, textconv, diff or merge driver, URL rule,
  proxy or other `http.*` key from the system configuration gets in.
- **No kept key.** The policy is `NoSystem`: `GIT_CONFIG_NOSYSTEM=1`.
- **Unread.** The policy is `Unread` when it is not installed (library and lifecycle
  tests), when the system file holds an LFS group BiBCode does not recognize, or when any of
  these hold:
  - on Unix, the child `PATH` has a relative entry, which could resolve another Git per
    directory (Windows searches it from the server's own directory, so it cannot);
  - the resolved Git is older than 2.32, which ignores `GIT_CONFIG_SYSTEM`;
  - the probe takes more than 2 s in total, and its children are killed;
  - the write or a check fails.

  `git_environment()` and the bootstrap fetch then run with `GIT_CONFIG_NOSYSTEM=1`: their
  worst case is a fetch that fails and can be retried, or a worktree with LFS pointers.
  Checkpoints (`git_environment_inheriting_unread()`) set no variable and read the inherited
  system file, as they always did, so a checkpoint captured with a system LFS filter BiBCode
  could not read still restores real content. Their hook override (below) still applies.

  A failure, an unrecognized LFS group, or an ignored value logs one warning with no path.
  The probe runs before logging starts, so the server logs the warnings right after it
  installs logging.

- **Restart rule.** The result is fixed for the process. A desktop backend restart reuses
  it, and quitting and reopening the app, or restarting `bibcode serve`, reads the settings
  again.
- **Known limits.** A Git downgraded below 2.32 while BiBCode runs reads the full system
  file until restart. A generated file that goes missing is ignored by Git, which is the
  same as `GIT_CONFIG_NOSYSTEM=1`. Whether `git lfs prune` keeps objects reachable only
  from `refs/bibcode/*` is not verified; a restore whose LFS object was pruned tries to
  download it, as it did before.

Checkpoint Git ([Turn checkpoints](#turn-checkpoints)) adds `-c core.hooksPath=<no
hooks>` (the clone policy's `NO_HOOKS`: `\\.\nul` on Windows, `/dev/null` elsewhere; Git for
Windows treats `nul/<hook>` as present, fails to spawn it and aborts the ref update, and
`/dev/null` there names `\dev\null\` on the current drive) and
`-c core.fsmonitor=false` to every command, so no system, global or repository hook runs
for BiBCode's own `refs/bibcode/*` writes, and no fsmonitor starts for its temporary index.
Filters from global and repository configuration stay on. The bootstrap fetch takes
`git_environment()` with no override: it updates real remote-tracking refs, so repository
and global hooks run, as for the person's fetch.

The streamed review diff and its untracked listing, workspace search's `git ls-files`
and the pull-request service's Bitbucket remote read use `git_read_environment()`. The
external difftool launch takes only the policy's system-configuration variable, the same
policy its `--tool-help` listing runs under: the prompt guards and the C locale would reach
the diff app. These spawns keep their own configuration:

- The clone tools' fully isolated configuration ([Clone tools](#clone-tools)). A clone's
  LF checkout is clean for both Gits under `autocrlf=true`.
- Source-control discovery's `git --version` probe, which reads no configuration.

## VCS status and mutation coordination

`subscribeVcsStatus` and `vcs.refreshStatus` add the optional
[`repositoryUnavailableReason`](../superpowers/specs/2026-09-26-vcs-repository-state-design.md)
to their local status part when `isRepo` is false; the production server
coordinates their work by canonical worktree path.
The status owner has independent Local and Full read keys. Concurrent callers
for one key share one physical load while retaining cancellation leases; one
caller leaving does not cancel peers, while final-lease release removes and
cancels that load. Subscription bootstrap, delayed local fallback, workspace
invalidation, and explicit full refresh all use this owner.

`subscribeVcsStatusSummary` is the read-scoped passive counterpart. Its
latest-value stream shares one 30-second producer per canonical cwd; a
subscriber that joins a running producer receives its current value at once
instead of waiting for the next publication. It emits only repository identity, dirty, provider, matching named-branch PR,
observation time, and stale state. It performs no numstat, full-file storage,
or fetch. After a failed status read, the shared repository probe and bounded
classifier decide the same optional `repositoryUnavailableReason` as the status
stream: malformed config or an ownership refusal becomes `isRepo: false`
instead of an error, with a reason only when the server can tell.
Clients decode a reason they do not know, in either stream, as absent.
A finished local mutation or a reported local change (a terminal
command exiting) for the same worktree starts a fresh cycle at once, so passive
labels such as the sidebar branch follow a checkout without waiting for the
deadline; status reads, including watcher-driven reads, also nudge it when
repository availability (`isRepo` or `repositoryUnavailableReason`) changes, so
the sidebar follows a break or repair at once.
The left panel reads a card's branch, PR badge and dirty dot from the latest
summary even when it is stale: a failed PR lookup marks a just-read base stale,
and a stale PR is the last one the server read for the summary's own ref and
provider. Hiding them would show an older branch, a missing PR, or a clean
checkout. A thread's recorded `branch` is the fallback when no summary names
one, and a workspace card's PR badge matches the branch the card names. An
Agents view row names its branch by the same rule while its environment is live.
Each successful base cycle publishes current local and provider state. A same-ref/provider PR from the immediately prior cycle may be carried
only into cycle N+1 while enrichment runs or fails, preserving its original
`observedAt` with `stale: true`; cycle N+2 expires it unless enrichment refreshes
it. An initial base-load failure with no prior value remains an error. If PR
enrichment fails without an eligible carried PR, the stream retains the
just-published current local/provider base as stale with `pr: null`; successful
provider or open-PR absence clears the corresponding fields on the next fresh
value.
Final-subscriber release cancels and awaits the in-flight read before removing
the generation, so an immediate alias reattachment cannot inherit or be erased
by old lifecycle cleanup. Final worktree-lifecycle cancellation also retires the
status-owner entry once active mutations and cancellation-ignoring physical
reads finish, so paths that are never reattached do not accumulate owner state.

The first active status subscriber resolves worktree, Git directory, and common
directory with one bounded, cancellation-aware Git command. When Git cannot
resolve them, the watcher uses the nearest `.git` directory with a repository
marker found by the classifier's bounded discovery walk, with its parent as the
worktree root, so a repaired HEAD or config triggers a read. These fallback
roots feed only the watcher; Git Manager identity and fetch attachment still
resolve through Git. Plain folders, gitfiles, and trust changes still converge
through the safety read or **Retry**. The server installs
native watches for those admitted execution-host paths before the initial local
read. Watcher readiness is proved by a final, test-owned-style sentinel watch in
a unique temporary directory outside all user and Git roots. Setup attempts
cleanup of that watch and directory on every outcome, never writes into an
admitted root, and treats cleanup failure as setup unavailability.
Readiness failure, watcher loss, overflow, or unavailable delivery preserves the
subscription in sticky fallback health. An ordinary later event cannot mark it
healthy.

When a local or full status observation, including a new subscription's snapshot,
sees a previously unavailable repository become available, its active lifecycle
reattaches automatic fetch if it has no fetch identity. One owned common-directory
resolution runs at a time; rapid break/repair observations coalesce into a trailing
resolution of the latest available state. Resolution and publication cross the
same mutation epoch fence as status reads, so a retired read waits for settlement
and resolves again. Publication verifies the lifecycle and attaches only its
current subscribers to the shared physical-repository fetch owner. Final release
and shutdown cancel and drain that owned work. Healthy unchanged observations and
already attached lifecycles perform no additional attachment discovery.

Working-tree and metadata signals use a 125 ms trailing debounce. A signal that
arrives during a physical local read retains exactly one trailing read. Explicit
mutation and workspace invalidations bypass that debounce, as do structured
terminal-process completions; focus, reveal, and Git-menu catch-up retain their
explicit refresh path. While a subscriber remains active, the local scheduler
also reads after `max(60 seconds, 4 * last completed read duration)`, capped at
300 seconds. Remote fetch and post-fetch remote reconciliation have separate
workers, so blocked remote work does not delay local invalidation. No periodic
`symbolic-ref` worker remains: watcher and safety local observations read branch
identity from the authoritative porcelain result.

Each canonical worktree has one lifecycle identifier and owned task tracker.
Final release advances the shared status-read epoch before its retirement fence
can admit a replacement, cancels the scheduler and watcher, and waits for all
old lifecycle tasks before retrying subscription setup with a fresh watcher
generation. First-lifecycle task insertion is reserved atomically with
registration, including concurrent backpressure removal. Shutdown closes the
broadcaster and status-read admission fences, rejects later subscribers, and
awaits subscription setup, physical status workers, shared
physical-repository fetch workers, retired generations, and active lifecycle
tasks; late reads cannot publish into a later lifecycle. Fetch shutdown clears
repository and worktree ownership only after closing admission, cancels every
worker, and retains join ownership even when an injected process runner ignores
cancellation.

A status subscriber whose bounded queue fills is removed; its stream delivers
all queued publications and then ends with a `GitCommandError` whose operation
is `GitStatusBroadcaster.fellBehind`, also used when setup exhausts its admission
retries. The client runtime resubscribes only on that error with backoff starting
at 250 ms, doubling to a 30 s cap, and resetting after the stream stays up for
30 s. Shutdown and cancellation still end the stream without an error.

`ProductionRuntime` connects only the structured `TerminalManager` process-exit
callback to local invalidation. An explicit worktree path has priority;
otherwise the callback chooses the deepest canonical active worktree ancestor
of the command cwd and does nothing when none is active. The terminal's Exited
event and metadata publication complete without holding the generation
publication lock across that callback. Provider lifecycle, session, completion,
and delivery events do not enter this path. Commands typed inside a persistent
interactive shell have no structured completion metadata, so their changes rely
on execution-host native watching and the 60-second safety fallback. Filesystem
changes that occur only on an unmounted remote host are outside the native-watch
boundary and likewise require an explicit invalidation or safety convergence.

Post-fetch remote reconciliation acquires the same worktree epoch before Git
work and rechecks it around publication. Unary pull-request enrichment carries
that producing epoch internally through its final delivery check. Stream
enrichment delivers under the epoch of the newest event its subscriber
received, as described below. The public status schemas contain no epoch field.
Cached remote state is reused only with a local snapshot from the same epoch
and ref identity. A watcher, safety, or explicit local observation of a ref
change clears server cache,
requests current-branch reconciliation, and makes the shared stream reducer
reset upstream, ahead/behind, default-delta, and pull-request fields while
same-ref local invalidation preserves them.

Stream and unary pull-request enrichment ask the hosting service for the
branch's open request through one shared, short-lived lookup
([`open_pull_request_lookups`](../../apps/server/src/source_control/open_pull_request_lookups.rs)),
because the forge CLI (`gh pr list`, `glab mr list`, `az repos pr list`) or
Bitbucket request takes hundreds of milliseconds to seconds while local status
takes tens. Entries are keyed by worktree path, provider, and branch, so a
branch change or another repository never reads them. A successful answer,
including no open request, is reused for 10 seconds and clears failure-warning
suppression. A failed lookup is remembered for 5 seconds on transient errors or
60 seconds on persistent classes (`cli_missing`, `cli_too_old`,
`not_authenticated`, `forbidden`, `not_found`) so repeated status reads do not
re-run a failing forge CLI on every poll; it emits a `warn` log carrying only
`provider`, sanitized `error_code` (allowlisted to `timeout`,
`not_authenticated`, `forbidden`, `cli_missing`, `cli_too_old`,
`host_unreachable`, `rate_limited`, `not_found`, or `unknown`), and
`backoff_secs` once per failure transition until recovery, invalidation, or a
different error class. A cancelled lookup (its last caller left, or shutdown) is
never stored. Concurrent callers for one key, such as a unary refresh and the
stream enrichment of the publication it causes, share one provider run that
holds a lease per waiting caller: a stream replacing its enrichment does not
cancel a waiting refresh, and the last caller leaving cancels the run. Creating
a request through the service, every finished Git Manager or VCS mutation
(pushes included), and every reported local change such as a terminal command
exiting forget that worktree's entries and reset warning suppression; a run in
flight across such an invalidation still answers its waiters but is not stored.
At most 64 entries are held; when full, expired and abandoned entries are
evicted first, then the entry closest to expiring, and a lookup with no cache
room still runs uncoalesced and unstored while keeping deduplicated failure
warnings.

The broadcaster's cached remote for a worktree owns both the open request and
the optional sanitized `prLookupError` code known for its current branch. A
remote read never finds a request, so a newer remote or snapshot for the same
branch keeps the cached request and lookup error, and a branch change clears
both with the rest of the remote. A lookup that ends with an open request or
with none open records its answer there and clears `prLookupError`. A failed
lookup preserves the last known request and records the sanitized
`prLookupError` code so callers and status subscribers can surface why the
lookup failed without leaking raw stderr, tokens, or remote addresses; a
cancelled lookup records nothing. Each status stream folds what it sent the way
the client reducer does. A snapshot or remote update is sent with the request
and `prLookupError` known for its branch, so a publication queued before a
lookup answered does not briefly show stale state. After every event it sends,
the stream compares the request and `prLookupError` its subscriber shows with the
known state and sends a remote update when either differs. That send uses the
fence of the newest event the subscriber received, so an answer that arrives
across an epoch change waits for the next event that passes its fence and is
delivered once. An event for the same branch leaves the stream's lookup running,
so repeated events cannot keep a slow forge from answering. Any event for the
same branch that arrives meanwhile, a local update included, asks for one more
lookup when the running one ends, because it may follow an invalidation that
made the running answer outdated. That lookup reads the cache unless the
invalidation dropped it. A branch change stops the lookup.

When nothing current is held, `vcs.refreshStatus` waits for the lookup for at
most `REFRESH_PULL_REQUEST_LOOKUP_BOUND` (2 seconds). At the bound it answers
with the known request and `prLookupError` for the same branch. Only status
subscribers need the late answer, so the lookup keeps its lease in a task of the
worktree's status lifecycle. The broadcaster cancels that task when the last
status subscriber leaves, even while a Git Manager signal subscription keeps the
worktree's entry, and at shutdown. A workspace loss ends every status stream, so
it ends the task too. With no status subscriber the lookup is dropped at the
bound. When the late lookup ends with an answer or a new failure error code,
that task records it and calls `notify_pull_request_change`, so each stream
publishes the update without starting the forge CLI again. The passive summary,
the pre-creation existence check in `git.runStackedAction`, and
`gitManager.listPullRequests` keep asking the hosting service directly.

A physical observation starts with one
`git -c core.quotePath=false status --porcelain=2 --branch --untracked-files=all`.
Its headers supply branch, upstream, and ahead/behind state. Staged and
unstaged numstat commands run concurrently only when the porcelain records show
those areas. Each unmerged record yields one `conflicted` entry in the unstaged
area, and the Git Manager in-progress detector runs alongside the remote-name
read to fill optional `operationInProgress`; a failed probe omits the field and
never fails status. Default-ref, remote-provider, and pull-request enrichment
remain separate when the requested result needs them. If porcelain fails, only a
successful existing repository probe returning false maps to the compatible
non-repository result; otherwise the original structured Git error is returned.
Status and background-observation Git reads use `GIT_OPTIONAL_LOCKS=0`. Fetch
and mutation paths do not.

Every effectful registered Git mutation is validated before admission and then
crosses one status-mutation guard for its whole operation. Admission closes the
read gate, advances the epoch, and retires Local and Full reads. The server-owned
continuation retains the workspace admission, process cleanup, terminal result,
and guard even if the RPC waiter is interrupted or dropped; panic still reaches
the outer RPC defect boundary after guard settlement. Empty file lists and
decode, path, mode, or pull-request resolution failures that have not reached a
Git effect do not fence status. Stacked actions acquire one guard around the
complete action and repository calls do not reacquire it.

A push-family operation keeps the guard's write lock to the end but reopens
status reads once its local writes are finished (#345). A stacked action calls
`StatusMutationGuard::local_writes_finished` right before its push, or before
its pull-request step when it does not push. A Git Manager push, branch
publish, force push or remote branch delete calls it right before the network
step. The call advances the epoch, so a read started earlier cannot publish,
reopens the read gate even when other mutations are queued, and requests one
local refresh. A mutation queued behind that lock closes the gate only when it
acquires the lock, so background writes that take the guard cannot bring the
wait back. Every other write still waits for the lock, and the worktree entry
is never retired while the lock is held. Settlement advances the epoch again
and publishes a fresh status whatever the gate state. The first local status
read under a new epoch reaches subscribers even when it equals the cached one,
because a status stream drops a copy it queued under an older epoch. Pull and fetch keep
reads waiting to the end, because pull rewrites files at its end.

`sourceControl.publishRepository` likewise validates its provider, repository,
visibility, remote, and protocol before admission, then owns GitHub repository
creation plus the push as one mutation through terminal success, partial
failure, panic, or caller disconnect. Repository and remote operands cannot be
option-shaped; GitHub receives `--remote=<name>`, and the final Git command
pushes and sets upstream for exactly that selected remote with option
termination, regardless of an older branch upstream.

`projects.writeFile` and `projects.writeFileIfUnchanged` use the same guard.
After admission each continues through
the terminal filesystem result and then settles the status guard. A successful
content-only write to an existing ordinary file retains the workspace entry
index; creating a path or writing a built-in Git classification control
invalidates it. An error or panic after a possible filesystem effect invalidates
the index before preserving the original failure or unwind. Managed worktree
create, retarget, detach, and destructive removal do not move under the VCS
mutation lock: their existing command/project/repository lock order and
runtime-owned continuation settle first. After terminal durable or Git outcome
and catalog-lock release, they notify the affected canonical status paths and
invalidate only their physical-repository fetch-owner keys. Replay-only and
preflight failures do not notify; partial Git/durable failures that may have
changed state do.

Automatic fetch is owned separately by canonical `--git-common-dir`. The first
subscription lifecycle resolves that key with one bounded read. One owner keeps
the live interval and bounded failure backoff, discovers the attached branches'
upstream remotes once, and starts at most one exact fetch process per deadline:
`git fetch --quiet -- <remote>` or
`git fetch --quiet --multiple -- <sorted-remotes...>`. Successful fetches fan
out only a coalesced reconciliation signal. Every attached worktree recomputes
and publishes its own branch-specific remote result. The default interval is
180 seconds. Live interval changes, bounded failure backoff, and `0 = disabled`
remain supported, and the last attachment cancels the owner.

The same subscriber-owned broadcaster lifecycle carries the Git Manager's
repository-change signal; it does not start another poller or watcher. The
worktree root keeps its native recursive watch, including nested `.git` entries.
Linux notify/inotify expands recursion internally; macOS uses FSEvents and
Windows uses native subtree watching. Application code does not register every
worktree directory. Events for the top-level `objects/` and `lfs/` stores and
for submodule object stores (`modules/<name>/objects/`) are filtered after
delivery from worktree recursion; other submodule metadata still refreshes
status. Git metadata outside that root is watched
non-recursively at its root and recursively only at `refs/`, `logs/`,
`reftable/`, and `worktrees/`. The common directory's own object stores are
never watched; the recursive `worktrees/` watch does reach linked worktrees'
submodule Git directories (`worktrees/<name>/modules/`), whose object-store
events are filtered.
Only a sibling's `HEAD`, `reftable/**`, and administrative-directory
creation/removal invalidate this worktree; sibling index and log churn is
ignored. A shared metadata-layout classifier supplies both watch admission and
event classification, respecting uppercase-normalized Windows path keys.

Ref-shaped metadata includes `refs/**`, `logs/refs/stash`, `packed-refs`, root
`HEAD`/`*_HEAD`, `reftable/**`, and sibling `worktrees/<name>/HEAD` and
`worktrees/<name>/reftable/**`. New metadata containers invalidate refs. Only
first-level store roots (`refs/`, `logs/`, `reftable/`, `worktrees/`) are
queued for native recursive registration, outside the native callback; deeper
directories and ref lock renames never start registration work, so a large
fetch cannot overflow the queue. The queue stays bounded and would coalesce to a
rescan on overflow. On Linux, every directory under the recursive `worktrees/`
watch, including those submodule object folders, costs one inotify watch. Every
full rescan
publishes `RefMetadata` after reinstallation, even if reinstallation fails;
both native-overflow and registration-queue-overflow gaps therefore reconcile
refs. Cancellation, retirement, and shutdown await in-flight registration. A retained ref version
prevents a later index or working-tree event from overwriting an unconsumed ref
change.

Ref events alone use a 125 ms trailing debounce with a one-second cap from the
first ref event. Continuous working-tree/index writes do not postpone that
lane. Local and ref reads remain independent and each retains one trailing
refresh. The lightweight signature hashes bounded `for-each-ref` output for
heads, remotes, tags, and `refs/stash` (including `worktreepath`), structured
symbolic/object HEAD identity from `symbolic-ref` and `rev-parse`, and the stash
reflog. Loose stash logs are read as bounded regular files; reftable stores use
a bounded `git stash list` observation because they have no `logs/refs/stash`
file. This covers non-top stash drop/pop even when the stash tip is unchanged.
No full remote-status read runs for a ref burst. Signature observations share a
per-lifecycle lock, only changed hashes increment generation, and a read rejected
by a mutation fence waits for settlement and retries within the same lifecycle.
Retirement and cancellation prevent publication into a replacement lifecycle.
Remote-status publication and pending local reconciliation complete before
signature I/O. A failed HEAD or stash-reflog observation is logged without
changing the signature or suppressing remote status, and is retried on the next
trigger. Automatic fetch keeps its independent remote-tracking role.

`subscribeGitManagerSignal` carries cwd, generation, and optional
`watcherDegraded`. The watcher source owns sticky degraded health; health changes
publish without incrementing generation. Client-runtime consumes the platform's
shared `ConnectionWakeups.focusVisibility` stream, whose browser adapter coalesces focus/visibility
returns. The explicit `signalWithDegradedFocusRefresh` atom enables one shared
fallback per environment/worktree: only a true degraded flag invalidates active
refs, commit-page, and stash queries on these returns. Supervisor
`application-active` wakeups remain limited to visible-document transitions. Healthy
watchers and older servers omitting the field do not enable it. Plain signal
access starts no focus subscription, and no query polling is added.

The client runtime keeps mutations on the serial `(environmentId, cwd)` lane.
Only `vcs.refreshStatus` uses a separate `latest` lane with the same key: callers
share the active refresh and signals during it retain one newest trailing
refresh. Window focus is still debounced, transition to a visible document and
Git-menu open still request freshness, and hidden documents request nothing.
Successful pull, stage, unstage, discard, stacked action, and repository
publication still trigger their subscription refresh. A post-mutation signal
therefore cannot be satisfied by an older active read, while the server epoch
remains the correctness boundary across clients.

## Git Manager flow

The Git Manager uses the same authenticated Effect RPC session as every other
application surface. Its unary methods are:

| Methods                                                                                                       | Scope                   | Responsibility                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gitManager.getRefs`, `gitManager.getCommits`, `gitManager.getDiff`                                           | `orchestration:read`    | Read refs and worktree occupancy, page history, and load working-tree, commit, stash, text, binary, or image diffs.                                                                                                     |
| `gitManager.getStashes`, `gitManager.previewMerge`, `gitManager.listPullRequests`, `gitManager.getRemoteTags` | `orchestration:read`    | Read the native stash list, compute a merge preview, explicitly ask the configured provider integration for the current pull request and checks, or ask one remote which tags it advertises (`git ls-remote`, network). |
| `gitManager.commit`, `gitManager.undoCommit`, `gitManager.discard`                                            | `orchestration:operate` | Commit or amend selected paths, undo the latest eligible local commit, or discard whole-file changes.                                                                                                                   |
| `gitManager.stagePartial`, `gitManager.unstagePartial`, `gitManager.discardPartial`                           | `orchestration:operate` | Apply a generation-checked patch to the index or working tree.                                                                                                                                                          |

**Whole-file discard** (`gitManager.discard`, for the Changes view and MCP's
`git_discard`) restores tracked paths from Git and sends untracked ones to the
server's trash. These refuse the whole call before anything moves:

- a path whose folder resolves outside the checkout;
- a path with a `.git` component in any case, anywhere in the path
  (`git::names_git_metadata`). `validate_pathspecs` refuses this for stage, unstage,
  stash and discard alike, and the Files tools share the predicate;
- a path that resolves into, or holds, the Git directory or common directory.

On macOS and Linux the trash takes a path and resolves it later, so each entry is
first staged by folder handle:

1. The canonical checkout is opened, and each folder of the path below it, with
   `O_DIRECTORY|O_NOFOLLOW`, so a folder that is, or turns into, a link is never
   entered.
2. The entry is `renameat`ed by that handle into a new `0700` folder
   `<git_dir>/bibcode-discard/<uuid>/`, created and opened the same way. That
   folder sits on the repository's file system; Git never writes there, and no
   checkout operation can reach it. `bibcode-discard` must be owned by the
   server's user and writable by no group or other user. Otherwise it is not
   used: the entry counts as a trash refusal. Before the rename, an origin record
   `<uuid>.origin` is written beside the holder. It holds only the entry's path
   below the worktree root Git reports for this Git directory; the root itself is
   never stored. Right before the rename, the entry's held folder must still be
   under the checkout (its `..` chain reaches the checkout's device and inode): a
   folder another process moved out after it was opened stages nothing, and the
   entry is kept where that folder went.
3. Before the trash runs, the staged path, resolved by string, must name the
   folders (from the Git directory down) and the entry BiBCode holds, by device and
   inode. After a trash that answered success, the entry must be gone from the held
   folder. If either check fails, the entry goes back and is kept.
4. A refused entry is renamed back, never over a file created meanwhile
   (`renameat2(RENAME_NOREPLACE)`, `renameatx_np(RENAME_EXCL)`). The holder and its
   record are removed once the entry is trashed or back. An entry whose name was taken
   meanwhile stays in its holder: a discard lists it in `keptInStaging` (`path`, and
   `stagedAt`, its path below the Git directory), never in `trashUnavailable`, and a
   Files delete answers `kept_in_staging` with where it is (below). Under
   `permitPermanent` it is still not removed: its name belongs to something else now,
   which `git clean` would delete, and the next discard's recovery moves it back once
   the name is free. `keptInStaging` is additive: a client that predates it ignores it
   (and sees nothing for that path), and a client reading an older server's answer
   decodes an empty list.
5. Each discard first recovers what a crash left behind. A discard holds an
   exclusive `flock` on its holder folder from just after creating it until it is
   done, so recovery, which takes that lock without waiting, never touches a holder a
   live discard in any server process owns. The OS drops a dead process's lock. A
   record whose holder recovery can lock, and that still holds its entry, has the
   entry moved back the same way, from the worktree root down, when its place is free. Otherwise
   the entry stays and a warning is logged. A record whose holder is empty is removed.
   Records are not trusted. One whose path has anything but plain parts (a root, `.`
   or `..`), a NUL, or starts with `.git` is ignored. Its path is opened without
   following a link, so it can only restore into the checkout.

A folder that is a link keeps its entry in `trashUnavailable`, also under
`permitPermanent`. Any other staging failure, such as a Git directory on another
file system or a missing entry, counts as a trash refusal, so `permitPermanent`
still removes the entry through `git clean`. Because the trash took the staged
path, **Put Back** does not return a file to the checkout; the Changes view says
so on a macOS or Linux server. On Windows the move re-checks the canonical path and
refuses a folder that is a reparse point, leaving the PowerShell call's own path
resolution as the remaining window. After a permanent discard, the Changes view
names any path still kept (an ignored file, or one in a linked folder).

`subscribeGitManagerSignal` is the read-scoped generation/health stream described in
the VCS section above. `gitManager.runOperation` is the one operate-scoped
streaming command for branch lifecycle, fetch/pull/push, stash, merge, history
rewrite, conflict continuation or resolution, and tag operations. It emits one
`started` event, zero or more `output` events—one capped chunk per completed Git
command in the current supervised-process implementation—and exactly one
`finished` or `failed` event. Client interrupt and socket cancellation reach the
supervised child process. On the desktop's own session a network operation that Git
Credential Manager refused fails with `sign-in-required` and a `signIn` object; the panel
asks, calls `git.signIn`, then sends `signIn.resume` (see
[Git Credential Manager sign-in](#git-credential-manager-sign-in)).

Source Control's `vcs.pull` runs server-owned, but its Git process uses a child of the
request's token, so an interrupt (the panel's Cancel) or a lost connection kills it; the
mutation guard still settles. `git.runStackedAction` stops its running push the same way;
the panel shows Cancel only during the push phase, and a commit the action made stays
("Push cancelled. Your commit is saved locally.").

`merge-into {source, target}` merges a full source ref into a local branch that
is not checked out, without touching any worktree. It is advertised by the
`gitManagerMergeIntoOperations` capability; an older server cannot decode the
variant, so clients send it only when advertised. The server refuses a target
that is checked out in the selected worktree (`target-is-current`), missing or
written as a revision expression (`local-branch-not-found`), a symbolic ref
(`invalid-request`), or checked out in another worktree (blocked
`worktree-checked-out`); a dirty selected worktree does not block it. On Git
older than 2.38 it fails with `git-too-old`. Otherwise it resolves
`refs/heads/<target>` and the source once, reports "Already up to date." when
the source is already contained, and computes the merge with
`merge-tree --write-tree` (with `--attr-source=<target>` on Git 2.43 or
later). A conflict fails with `conflicts` before any write, because no checkout
holds the conflict; unrelated histories fail with `unrelated-histories`. The
commit is created with `commit-tree -p <target> -p <source>`, passing `-S` when
`commit.gpgSign` is true, and published with
`git -c maintenance.auto=false -c fetch.writeCommitGraph=false -c fetch.bundleURI= fetch --no-tags --no-prune --no-recurse-submodules --no-write-fetch-head --quiet . <commit>:refs/heads/<target>`
and `GIT_REFLOG_ACTION="merge-into <source>"`. Git's refusal for a branch in use
by any worktree maps to blocked `worktree-checked-out`; any other publish failure
re-reads the target and reports `non-fast-forward` if it moved, or Git's error
otherwise. Commit and merge hooks do not run; a `reference-transaction` hook
does and can reject the publish. `gitManager.previewMerge` accepts an optional
`target` and then compares against `refs/heads/<target>`, returning
`current = target`; it fails with `git-too-old` below Git 2.38 and with
`merge-tree-failed` (carrying Git's first stderr line) for any merge-tree result
other than clean, conflicted, or Git's unrelated-histories refusal.

Branch selections send `branch-checkout.name` as a fully qualified
`refs/heads/<branch>` or `refs/remotes/<remote>/<branch>` ref, keeping local
names that resemble remote refs unambiguous. The server resolves that exact snapshot
entry and uses a non-forcing tracking checkout, so a similarly named local
branch cannot shadow the requested remote. A missing remote ref or an existing
local destination produces an actionable failure; neither falls back to a
different branch or replaces local history. Local branch names and unambiguous
short remote names remain accepted by the operation. The explicit `bring`
checkout strategy skips only the dirty-worktree guard: Git still rejects
overwrites, and operation-in-progress and worktree-occupancy guards still apply.
The `stash` UI choice completes the existing `stash-push` operation, with
`includeUntracked` set, before checkout. That flag adds `--include-untracked`
(never `--all`, so ignored files stay in place) and turns Git's exit-0 "No
local changes to save" into a `nothing-to-stash` failure, so the client never
switches believing the work was saved. Without the flag `stash-push` keeps its
plain `git stash push` behavior. Stash listings and stash diffs read
`git stash show --include-untracked`, so a stash's untracked files appear as
added files; that flag needs Git 2.32 or later, below which stash listing and
stash diffs fail instead of omitting those files. Applying or popping a stash whose untracked file now exists in the
working tree fails with `stash-untracked-collision`; Git keeps the entry.
Checkout failures remain visible inside an open dirty-changes dialog.

History preserves pinned pages, ordering, selection, and scroll context while
splicing new commits. Overlapping entries take the fresh page data. The first
page is read once the signal's availability is known, then on a signal change
or when the repository generation moves past the loaded pages (in-app
operations while the watcher is degraded), each time under a never-reused key;
the watcher's echo of a repository-triggered read is absorbed, so one change
never causes two reads. Absorption relies on generation 0 meaning "no signature
yet": the server's first computed signature always advances it. A name-only ref
change (for example renaming a branch that is not checked out) leaves the
repository generation unchanged, so if its signal is absorbed as an echo, its
decorations update on the next refresh. Each completed first-page response captures one
retained-page batch through the existing `getCommits` RPC, with original pinned
tips/offsets and at most two reads in flight. Offset zero is omitted when its
tips match the fresh first page, and a first page covering all loaded rows
needs no retained read. Changed tips require the old pinned graph only to
update rows outside the new page. Retained responses from older generations
cannot overwrite newer decorations. Completed first-page reads, including
degraded-focus refreshes, own this batch; there is no independent retained-page
focus refresh. The key is local cache identity and is never
sent over RPC. Responses update decoration arrays without replacing retained
rows or cursors. Git's `%D` output is the only decoration source, preserving
`origin/HEAD` and Git's ordering; the client does not reconstruct labels from
refs. Same-tip ref renames also refresh decorations. Query lifetimes cancel
obsolete or unmounted batches, and selected-row lookup uses a SHA index.
Background failures preserve loaded commits and offer a Retry action.

Every Git Manager mutation revalidates the selected checkout after admission;
operations with server-authored blocked conditions recompute those reasons
there as well. Mutations reuse `WorktreeCatalogService`'s existing project lock followed by
its optional physical-repository lock. Inside those locks, branch and sync
operations then take the checkout's status-mutation guard before building that
refs snapshot and hold it through execution, so `vcs.*` writes, which take the
guard but not the project lock, cannot change the repository between validation
and execution. Unlike `vcs.*` failures that reach no Git effect, a branch or
sync operation that ends blocked still fences status reads, because it held the
guard while validating. Push, branch publish, force push and remote branch
delete reopen status reads right before their network step and keep the guard's
write lock to the end. Pull and fetch do not. The non-waiting acquisition returns the structured
`operation-in-flight` blocked reason when either lock is occupied; there is no
second Git Manager lock and no silently queued competing operation. The client
uses each returned `GitManagerBlockedReason.message` verbatim in disabled-state
and failure presentation instead of recreating Git or worktree policy.

Git Manager, review-preview, and commit-context diff reads share command-local
Git settings that always emit `a/` and `b/` path prefixes. User or repository
settings such as `diff.mnemonicPrefix` and `diff.noprefix` cannot alter the
patch format consumed by partial selection, the Diff panel's file parser,
and generated commit subjects. Commit-context diffs also pass `--no-ext-diff`
and `--no-textconv`, including the unstaged fallback used when the index is
clean, so a repository `diff.external` program or textconv driver cannot run
or replace that patch.

History paging is pinned to repository tips. The first page resolves at most
512 unique head, remote, and tag tips and returns their SHAs; later pages echo
those SHAs so offsets remain stable. When the generation changes, the client
deduplicates and splices newly observed commits above the loaded snapshot. An
explicit refresh or an unresolvable pinned tip resets the pages. Repositories
over the cap fall back to `--all` paging with `degradedToAllPaging: true`, and
the History view warns that new commits may shift the list.

## Diff Compare and Open with

The Diff panel reads three kinds of patch: the working tree and the branch
range from `review.getDiffPreview`, and a turn or the whole thread from
`orchestration.getTurnDiff` and `orchestration.getFullThreadDiff`.

### Review and turn patches

- **Arguments.** Every patch runs
  `git diff --no-ext-diff --patch --minimal --full-index` with the shared
  prefix settings above. `--full-index` prints whole object IDs on each
  `index` line, so a client can name either side of a file by its blob ID.
  `ignoreWhitespace` adds `--ignore-all-space`. An optional `contextLines`
  (an integer from 0 to 99, checked on the server) adds `-U<N>`, formatted from
  the integer. Without it Git's own context applies (3, or `diff.context`).
  Each result echoes the count it applied as `contextLines` on the source or
  the turn patch; an older server ignores the request and omits it.
- **Bounds.** Each patch is capped at 4,375,000 bytes and cut at a file
  boundary; `truncated` says later files were dropped. The runner reads at most
  the cap plus one probe byte and then stops Git.
- **Base ref.** A `baseRef` that starts with `-` is refused with
  `InvalidRequest` before Git starts, so a value such as `--output=<file>` never
  reaches Git as an option. `git check-ref-format --branch` forbids that form
  for branch names, so no real branch is refused.
- **Git exits.** The runner reports its child's exit to the Profiler as a
  `git` command watched for signals. Its own kill, at the cap or after a failed
  capture, is a requested stop and is never a `subprocess.crash`. A request
  dropped by cancellation kills Git through `kill_on_drop` and reports nothing.
- **Review sources on failure.** `getDiffPreview` still returns an empty
  source when Git fails (for example, a base ref that does not exist).

### Turn checkpoints

A checkpoint is a commit of the whole checkout, written through a temporary
index, so the person's own index and branches are untouched. The orchestration
effects worker (`orchestration_effects.rs`) writes every numbered ref; turn
delivery writes ref 0. `refs/bibcode/checkpoints/<base64
thread id>/turn/<n>` is the checkout after turn `n`; ref 0 is the checkout
before the thread's first recorded turn. Turn `n`'s patch is ref `n - 1` to ref
`n`, and the read model's `projection_turns.checkpoint_*` columns hold each
turn's number, ref, status, changed files and whether its diff is available
(`checkpoint_diff_available`, migration 63).

A `ready` turn's ref `n` is its end state, so it is a revert target. Its diff
also needs a **trusted baseline**: ref 0, or ref `n - 1` of a `ready` turn. A
numbered ref is written only by that turn's own capture, while the turn's hold
keeps every later turn out of the checkout. That is the only time the checkout
is known to be the turn's end state.

1. **Turn start.** Turn delivery captures ref 0 before it first claims a start
   (attempt 0) of a thread with no numbered turn (#261), so ref 0 is the
   checkout before that turn. A baseline stage in the delivery loop
   (`FirstTurnBaselines` in `turn_delivery.rs`) runs the capture
   (`ensure_first_turn_baseline`) outside the delivery slots, at most four at a
   time and one per thread. The row takes a slot only once the stage has
   ended. A start with a `bootstrap` runs it in a slot first, then releases the
   slot, so its baseline is taken in the checkout the bootstrap set up. A thread
   with a numbered turn costs one read and no Git, and a project outside Git
   costs a filesystem probe. Every step is bounded by the checkpoint hold limit.
   Cancelled steps get 10 seconds to stop, and a capture waits at most 5
   seconds to remove its temporary index. That removal is then left to finish
   on its own and logged, so a stalled filesystem never holds the stage.
   A failure or timeout is logged and shown once as a
   `checkpoint.capture.failed` activity (`turnCount: 0`, no turn id). The turn
   still goes, and its capture is then `ready` without a diff. Shutdown cancels
   the stage, which leaves the row pending and unclaimed. A row claimed before
   never captures, because the checkout may hold its edits. A claim sets
   `provider_turn_outbox.claimed_once` (migration 65), which a manual retry
   does not clear, and every row from before the migration counts as claimed. Every Git command whose output ref 0 holds finishes before the claim.
   Only `update-ref` can outlive a timeout (a stalled Windows spawn), and it
   publishes a commit fixed before the claim. A turn start never writes a
   numbered ref. A thread with settled turns but no recorded checkpoint, whose
   turns predate turn checkpoints, captures ref 0 again at that first claim, so
   its first recorded turn does not reach back to the thread's first turn.
2. **Turn end.** Provider ingestion's `turn.completed` (not a compaction's own
   turn) records the turn's number, the latest plus one, with status `missing`
   before the session settles (`record_turn_end`). A turn that already has a
   number is left alone, and a record that cannot be written fails the
   projection before the session settles. Only a thread with a recorded
   checkpoint, or a turn whose working directory lies in a Git work tree (a
   `.git` in it or above), is numbered, so numbering never waits for the
   effects worker and a project outside Git gets no checkpoints. A side chat's
   turns are never numbered, and turn start writes no ref 0 for it, so a side
   chat captures no checkpoints in the checkout it shares with its host. It also takes
   a checkpoint hold for the turn: turn delivery holds every turn of the
   thread (direct starts, Send now, promoted follow-ups, steers, MCP sends)
   while any of its ended turns is held, so no turn edits the checkout before
   the capture. Holds exist only while the effects worker runs, and a deleted
   thread's holds are released.
3. **Capture.** The worker handles the `missing` record: it captures ref `n`
   (always written: a ref already there is a leftover a revert could not
   delete; a capture that fails tries to delete it, and one left behind is
   never read), records `ready` with the turn's own answer id, appends a
   `checkpoint.captured` activity, and releases that turn's hold. A `ready` or
   `error` row is never captured again. When ref `n - 1` is a trusted baseline
   and resolves, the row carries the changed files from ref `n - 1`. Otherwise
   it is `ready` with no files and `diffAvailable: false`, and its
   `checkpoint.captured` activity has tone `warning` and says the turn's
   changes cannot be shown but it can still be reverted to. A failed capture
   leaves the turn `missing` with a `checkpoint.capture.failed` activity. So
   the turn after one whose capture did not complete (it failed, timed out or
   was cut off by a restart) has no diff, though it can be reverted to. It
   never gets a diff from a late baseline that may hold its own edits. A hold
   still pending after `EffectsOptions::checkpoint_hold_limit` (120 seconds)
   gives the capture up: one attempt records the turn's checkpoint `error`
   (terminal: no later record of it changes that) before the hold is released,
   with a warning and one `checkpoint.capture.failed` activity. If that record
   fails, it is logged and the row stays `missing`, which is just as safe: it
   is no revert target, no baseline, and no baseline writes its ref, across
   restarts too. The worker never captures or records a stale turn `ready`.
   Expiry and completion decide once per turn under the hold lock
   (`claim_checkpoint_completion`): a turn ends `ready` or `error`, never both.
   A stale turn's hold is released only by its expiry task, after its record
   attempt: the worker's release (`release_checkpoint_hold_unless_stale`)
   reads the stale mark and removes the hold under that same lock, so no
   record of the turn lands after its release. An `error` checkpoint does not
   change the turn's own state.
4. **Restart.** Startup reconciliation records a turn the restart cut off as
   `missing`, without a capture, when the thread already has a recorded
   checkpoint, so the numbers stay dense and a revert's provider rewind
   (current number minus target) still counts every turn. No baseline writes
   that turn's ref, so the next turn is captured without a diff. A first turn
   still pending at the restart passes the baseline stage before its first
   claim, even though the effects worker never replays its start event.

A provider stream that ends mid-turn synthesizes a failed `turn.completed`, so
that turn is recorded too. The turn-diff projector keeps a turn's `interrupted` or `error` state and its answer
id when a checkpoint lands. A thread without its own worktree shares its
project's checkout, so its turn's patch holds every change made in the checkout
while the turn ran, and edits made between turns land in the next turn's patch.
Git runs through the supervised process runner, 30 seconds per call, with the shared
system-configuration policy, no hooks and no fsmonitor
([Git process environment](#git-process-environment)), on the sequential worker, which also orders captures before the thread's next baseline
and any revert of the same checkout. Turns that ended before checkpoints were
recorded have none, and a deleted thread's refs are not removed.

### Turn patches

Turn and full-thread patches are computed live from the checkpoint refs at
`refs/bibcode/checkpoints/<thread>/turn/<n>`. A request works in this order:

0. It serves only captured turns, as a revert restores only them: each end of
   the range past turn 0 must have a `ready` checkpoint row. Otherwise it
   returns the method's error with "Turn n has no captured checkpoint (its
   capture failed or timed out), so its changes cannot be shown.", whatever
   refs exist. The start of a one-turn range is vouched for only by its end's
   `diffAvailable`; an end without it returns "Turn n has no diff: the
   checkpoint before it is missing. You can still revert to it." A wider
   range between two `ready` ends is served, since both refs are end states.
   The Diff panel shows either error as it shows a checkpoint that is gone.
1. It acquires the thread's workspace admission, which resolves the thread's
   worktree or its project's root. The lease is held until Git exits. A
   workspace that is being removed, or is gone, returns
   `WorkspaceUnavailableError` before Git starts.
2. It resolves both checkpoint refs with `rev-parse --verify --quiet`.
3. When both resolve, it runs the patch arguments above on
   `<from-ref>^{commit} <to-ref>^{commit}`. Workspace loss while Git runs
   drops the read, which kills Git, and returns `WorkspaceUnavailableError`.
4. When either ref is missing, it serves a stored `checkpoint_diff_blobs` row
   for the exact range, if there is one. Nothing at this version writes those
   rows; the fallback serves older data. A stored row has short object IDs,
   ignores the whitespace and context options, omits `contextLines`, and
   reports `truncated: false`.
5. Otherwise it returns the method's error (`OrchestrationGetTurnDiffError` or
   `OrchestrationGetFullThreadDiffError`) with "The checkpoint for turn <n> is
   no longer in the repository."
6. A non-zero Git exit that the runner did not cause returns the same error
   type with "Git couldn't compare these checkpoints (exit <code>).", never an
   empty patch.

Turn ranges must be non-negative and ordered, and the revisions are built on
the server from the thread ID and the turn counts; the client sends no ref
names. An older server serves only stored rows, which a turn captured by it
never had, and never returns `WorkspaceUnavailableError` for these methods.

### Full-file reads

`review.readFileVersion` (`read_unary`, `review:write`) returns one side of a
changed file, named by the content it must have rather than by a revision:

- **`blob { oid }`** reads the object with one `git cat-file --batch`, with the
  read environment plus `GIT_NO_LAZY_FETCH=1`, so a partial clone never
  fetches from the network. The ID must be 40 or 64 lowercase hex digits,
  which is neither an option nor a path. A deleted file, a rename's old side
  and a branch or checkpoint file absent from the checkout are all read this
  way, without touching the working tree. No filter or text conversion
  applies.
- **`worktree { path, expectedOid }`** reads the working-tree file once and
  hashes its bytes with `git hash-object --stdin --path=<path>`, which applies
  that path's clean filters and end-of-line rules as `git diff` did when it
  printed the ID. A different ID returns `changed`. The path is named from the
  top of `cwd`'s repository (`git rev-parse --show-toplevel`), as the patch
  names it, so a project rooted in a repository subdirectory reads its files
  too. It goes through the workspace's `resolve_relative` and
  `canonical_existing_within` against that top: an absolute path, `..` or a
  symlink that leaves the repository is refused, a symlink, directory or
  submodule is `not-a-file`, and a path that no longer exists is `missing`.
  The read reaches no further than the blob reads, which already cover the
  whole repository, and returns text only for bytes that hash to the ID the
  client names.
- **Results.** `text { contents, byteLength }` is lossy UTF-8, as the patch
  is. `unavailable { reason, byteLength }` says why there is none: `missing`,
  `binary` (a NUL byte), `too-large` (over the 4,375,000-byte patch cap, with
  the size from `cat-file --batch-check`), `not-a-file` or `changed`.
- **Bounds.** The method is dispatched in `WorkspaceRpc` behind the same
  `acquire_path` admission as `getDiffPreview`, and shares the workspace's 32
  operation permits. Each Git step has a 30 s timeout and the request's
  cancellation.

The client keeps version reads and patches with a `contextLines` in their own
query families with `idleTtlMs: 0`. Releasing one interrupts a read in flight
and drops its result, so moving to another file, or to another context count,
keeps no multi-megabyte result behind. The default patch keeps today's
family, so Changes and Compare's **All lines** share it.

### Compare view

The Diff panel's Compare view (`apps/web/src/components/diffs/DiffCompareView.tsx`,
with its pure model in `apps/web/src/lib/diffCompareModel.ts`) works from the
patch the panel already loaded:

- **Rows** (path, status, +/− counts) are derived once per parsed patch;
  filtering never re-parses it, and the name filter is deferred.
- **Version plan.** For the working tree it reads `blob { prevObjectId }` and
  `worktree { path, newObjectId }`; for a branch or a turn, two blobs. Added,
  deleted, pure-rename, mode-only, binary and submodule files read nothing.
  Abbreviated object IDs fall back to the hunks: a turn patch from a server
  that reports `truncated` is a stored row, any other is an older server.
- **Hydration.** Both texts fill Git's hunks with pierre's
  `hydratePartialDiff("clone", …)`, so the patch Changes renders stays partial.
  Every added and deleted line is then checked against the full files,
  ignoring a trailing `\r`; a textconv driver or a filter that rewrote the
  diff falls back to the hunks with a note. The file's metadata is kept while
  its object IDs and hunk ranges stay the same, so a refresh of the patch
  hydrates it again only when the file changed.
- **`changed`.** A working file that moved past the patch revalidates the
  patch and reads the file again, once. Only a read after that request that is
  `changed` again, of a new object ID or of the same one when the refreshed
  patch names the same content, shows "This file is changing." with
  **Refresh**, so a file an agent keeps writing never loops and a file never
  loads forever. Metadata is kept across refreshes only for a file with both
  full object IDs: a file shown from its hunks alone, such as an untracked
  one, takes each new patch as it is.
- **Line filter.** **All lines** renders the hydrated default patch with
  `expandUnchanged`. **Changes only** requests the patch again with
  `contextLines`, renders that file hydrated with its gaps collapsed, and keeps
  the default patch's file for placing comments, whose positions index its
  hunks. The count commits 300 ms after typing stops. A result without
  `contextLines` disables the field with its reason. A failed request shows
  its error with **Retry**, an explicit refresh of that query, never the
  default patch under the chosen count.
- **Truncation.** A truncated patch, review or turn, shows the truncation
  banner, and an empty truncated patch never reads as "No net changes".
- **Navigation.** `diff.nextChange` and `diff.previousChange` (F7 and
  Shift+F7, `when: "diffFocus"`) are resolved by a `keydown` handler on the
  Compare root with `diffFocus` set, and scroll to each block of changes by
  line target.
- **Persistence.** `diffViewMode`, `diffRenderMode`, `diffCompareLines` and
  `diffCompareContextLines` are `ClientSettings`. The selected file is
  persisted per thread in `bibcode:diff-panel-state:v1`; the filters are kept
  in memory only.

### Open with

**Open with** hands a file, or every file of the scope, to a diff app through
`git difftool` on the server's computer
(`apps/server/src/production/diff_tool.rs`). Git owns each tool's arguments,
its temporary pre-image files and the user's `difftool.<tool>.cmd`.

- **`review.listDiffTools`** (`read_unary`, `review:write`, long-running) runs
  `git difftool --tool-help` with `LC_ALL=C` and an empty `LANGUAGE`, so the
  headings are stable, and a 30 s timeout. It keeps the first section only:
  built-ins marked "(requires a graphical session)" and the `user-defined:`
  entries, once each. The default is the first of `diff.guitool`,
  `merge.guitool`, `diff.tool` and `merge.tool` whose value is listed, which is
  Git's own `--gui` order, and `defaultSource` names the key. When Git
  succeeds but nothing parses, the configured `diff.guitool` or `diff.tool` is
  still offered. There is no server cache; the client keeps the list for ten
  minutes per environment and `cwd` and asks for it when the pointer reaches
  the button.
- **`review.openDiffTool`** (`mutation_unary`, `orchestration:operate`, like
  `shell.openInEditor`, long-running) builds
  `git -C <top> difftool -y --trust-exit-code [--dir-diff] --tool=<id> [-M]
  <revs> -- [paths]`, where `<top>` is `cwd`'s repository top
  (`rev-parse --show-toplevel`), because the patch names paths from there,
  also for a project in a subdirectory. `--trust-exit-code` makes Git return the tool's
  failure. The revisions come from the scope: `HEAD` for the working tree;
  for a branch, the base (or the repository's default ref) resolved with
  `rev-parse --verify --quiet --end-of-options <base>^{commit}`, then
  `<base-oid>...HEAD`; for a turn, both checkpoint refs `^{commit}`, built
  from the thread ID and turn counts. A rename passes both paths with `-M`.
  Paths are checked lexically by `resolve_relative` and never against the
  disk, so a deleted file, a rename's old path and a file only a base or a
  checkpoint holds are valid; they follow `--` with `GIT_LITERAL_PATHSPECS=1`.
  The launch also takes the shared system-configuration variable
  ([Git process environment](#git-process-environment)).
  The tool ID matches `[A-Za-z0-9][A-Za-z0-9._-]*` and is passed only as the
  value of `--tool=`. The environment adds `GIT_TERMINAL_PROMPT=0`, and the
  AppImage environment is isolated.
- **Launch.** Stdin and stdout are null and stderr goes to a log in the
  temporary directory. The child has no kill-on-drop and starts in its own
  process group, so a terminal's Ctrl+C to a standalone server does not reach
  it; on Windows it uses `CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP |
  CREATE_BREAKAWAY_FROM_JOB` and retries without breakaway when the job
  forbids it. The server waits up to 1 s: an exit 0 or a process still running
  returns `opened`, and a non-zero exit returns `ReviewDiffToolError` with
  reason `launch-failed`, the last 2 KiB of stderr with the exit code, and the
  command for **Copy command**. At most 16 launches run at once
  (`too-many-open`), and a launch after shutdown began is `shutting-down`. The
  child goes to its reaper as soon as it starts, and the launch only listens
  for an exit within the window, so a request dropped during the window
  (a client that disconnects) leaves the slot, the registration, the log and
  the exit report with the reaper. The reaper waits for the exit, reports it,
  logs a failure after the window with the tool ID and exit code only, deletes
  the log and drops the registration.
- **Surviving shutdown.** A diff app holds the user's edits: the working-tree
  side is the real file, and with `--dir-diff` Git copies an edited temporary
  file back only when the tool exits. So the launcher registers each
  `git difftool` with `register_identity` (`External`/`Helper`, label
  `diff app`) and `survives_shutdown`. `freeze_and_snapshot_ownership`
  leaves survivors out of the roots that ownership cleanup kills, and a
  standalone server's cleanup of its own descendants spares each survivor and
  its descendants, matched by start time so a reused PID is not spared. In
  `quiesce_for_update` the launcher's `shutdown()` runs before ownership is
  frozen: it stops accepting launches and cancels the reapers without
  signalling their children, and keeps their registrations. A Windows job
  that forbids breakaway still ends the app with BiBCode.
- **Client.** The menu is enabled for the primary environment only, the gate
  the header's **Open in** picker uses, and for a server with the
  `reviewDiffTools` capability. A remote thread, an older server, an untracked
  file and an empty list each show their reason in the menu. The default is
  the server's `defaultToolId`, then `diffToolLastChoice` in `ClientSettings`,
  then the first tool; VS Code is left out of folder comparisons. A remote
  environment's diff app would need a `DesktopBridge` command that downloads
  both versions, which is out of scope.

## Pull Requests contract boundary

`packages/contracts/src/pullRequests.ts` defines the repository-scoped Pull
Requests model, server-authored permissions and `PullRequestsOperationError`.
Eight unary reads (`pullRequests.getContext`, `getVocabulary`, `list`, `get`,
`getTimeline`, `getCommits`, `getChecks`, `getFiles`) require
`orchestration:read`; `pullRequests.runAction` and `pullRequests.checkout`
require `orchestration:operate`. Every request carries the selected checkout's
`cwd`; the client does not resolve repository paths or compute permissions.

`capabilities.vocabulary.pullRequest` and `pullRequests` are compatibility-only
request nouns. Both remain required and are sent by the GitHub and GitLab
adapters so older clients can decode context. Current clients ignore those two
fields and derive nouns and number prefixes from the provider kind through
`@bibcode/shared/sourceControl`; the remaining vocabulary fields still describe
host-specific controls.

A stacked push of the current branch (`push`, `commit_push`, and the publish
step of a request action without an explicit source) runs a bare `git push`,
which follows the user's Git configuration, with two exceptions. A branch
without an upstream publishes with `push --set-upstream origin <branch>`. A
branch whose upstream has another name, such as one made with
`git checkout -b feature-x origin/develop`, publishes
`refs/heads/<branch>:refs/heads/<branch>` with `--set-upstream` to the
upstream's remote (`origin` for a local `.` upstream) (#157). Git's default
`push.default=simple` refuses a bare push there. This exception applies only
while `push.default` is unset or `simple` (Git's default spelled out) and no
push remote (`remote.pushDefault`, `branch.<name>.pushRemote`) or push refspec
(`remote.<name>.push`, which outranks `push.default`) is configured. The branch then tracks
`<remote>/<branch>`, so ahead/behind counts against what was pushed. The
upstream it started from is never written, and nothing is forced.

An `action_failed` event names the step that failed in `phase` (`branch`,
`commit`, `push` or `pr`), or `null` when the request was refused before any
step ran (#174). Its `message` is the failure's wire `detail`, which carries
Git's or the host CLI's own reason. The server redacts that output with
`redact_sensitive_text` when it builds the detail, so the client is a
pass-through: `VcsActionRemoteFailureError` keeps the message and uses it as
its user-facing text, falling back to the action and phase only when the
message is empty. The Source Control toasts title the failure by step ("Push
failed", "Commit failed") and show that message beneath it. The terminal
`action_finished` or `action_failed` item arrives ahead of the RPC exit, so
`consumeVcsActionProgress` settles from it: a transport failure after it, such
as a socket closing before the exit, does not replace the server's result or
reason.

### Pull Requests flow

`git.runStackedAction` carries the explicitly reviewed `pullRequestBaseBranch`
for `create_pr` and `commit_push_pr`. The field is optional in the shared input
schema because commit/push-only actions do not use it; the server requires it
for request actions and rejects it on other actions. Target syntax and
source/target identity are checked before branch, commit, push, or hosting
mutations. There is no default-branch fallback. All client creation entry points
use the shared review dialog, which requires a fresh explicit selection on open.
Both branch selectors request `vcs.listRefs` with `refKind: "remote"` and
`includeMatchingRemoteRefs: true`, then restrict results to origin branches.
Ordinary request creation prefills the checkout only when it has a matching
origin-tracking branch. Combined commit actions keep their fixed current or
generated source because they explicitly publish it before creating the request.

The same action accepts an optional `pullRequestHeadBranch`. An explicitly
selected source is validated against local heads or origin-tracking branches
before mutation. `create_pr` publishes an existing local source with an exact,
non-forced origin refspec without tags; an origin-only source skips publication.
Neither changes the checkout, index, or working files. A combined commit action
accepts only the current source and then uses its current/generated branch.
Callers omitting the source retain current-branch behavior. The review reads the
selected source's tip from `gitManager.getRefs` and pins `getCommits` to that SHA,
so unrelated branches cannot supply the request title or description.
The authenticated environment advertises `gitPullRequestBranchSelection`
(default false for older servers). The dialog requires it and the client action
checks it again on the same live session used for the mutation stream. Older
servers therefore cannot silently ignore the reviewed branch fields.

The same action takes optional `pullRequestOptions` on request actions:
`draft`, `assignees`, `reviewers` and `labels` (Pull Requests vocabulary entry
ids; at most 20, 20 and 50), `milestone` (`{ id, title }`), and the GitLab-only
`removeSourceBranch` and `squash`. Before any branch, commit or push, the server
refuses options the resolved provider cannot honor: merge options outside
GitLab, non-numeric GitLab person or milestone ids, and any option for Azure
DevOps or Bitbucket. GitHub receives `gh pr create` flags (`--draft`,
`--assignee`, `--reviewer`, CSV-quoted `--label`, `--milestone <title>`);
GitLab receives one JSON body over stdin (`glab api … --input -`) with
`assignee_ids`, `reviewer_ids`, `labels`, `milestone_id`,
`remove_source_branch`, `squash`, and a `Draft: ` title prefix added unless the
title already carries a draft marker. Requests without options keep the plain
commands. When `gh` exits 1 after printing the request URL, the step reports
`created` with `pr.warning` and is not retried; an existing open request reports
that the options were not applied. Servers advertise `pullRequestCreateOptions`
(default false for older servers); the dialog shows the fields and the client
action sends them only when it is present. `pullRequests.getCreateDefaults`
supplies the dialog's "Assign to me" viewer and GitLab's `squash_option` and
`remove_source_branch_after_merge`; the dialog re-reads it on every open.

| Method                           | Required scope          | Responsibility                                                          |
| -------------------------------- | ----------------------- | ----------------------------------------------------------------------- |
| `pullRequests.getContext`        | `orchestration:read`    | Resolve origin, host/account, repository policy and availability.       |
| `pullRequests.getVocabulary`     | `orchestration:read`    | Load bounded searchable picker values on demand.                        |
| `pullRequests.getCreateDefaults` | `orchestration:read`    | Viewer and GitLab merge defaults for the create dialog.                 |
| `pullRequests.list`              | `orchestration:read`    | Page the repository list for explicit tabs/filters.                     |
| `pullRequests.get`               | `orchestration:read`    | Read detail and compute permissions/readiness.                          |
| `pullRequests.getTimeline`       | `orchestration:read`    | Read bounded comments, reviews, threads and events.                     |
| `pullRequests.getCommits`        | `orchestration:read`    | Read the request's commit list.                                         |
| `pullRequests.getChecks`         | `orchestration:read`    | Read GitHub checks or GitLab pipeline jobs.                             |
| `pullRequests.getFiles`          | `orchestration:read`    | Read file metadata, bounded patches and diff refs.                      |
| `pullRequests.runAction`         | `orchestration:operate` | Revalidate and serialize review/metadata/merge/state mutations.         |
| `pullRequests.checkout`          | `orchestration:operate` | Guard current/other/new-worktree checkout and settle durable ownership. |

Browser and desktop clients use these same typed unary RPCs; native actions such
as opening a host URL retain the existing DesktopBridge/local API boundary.
Reads begin on route/tab/picker open, user filters/pagination, Refresh, Rescan,
or successful-action invalidation. No timer, window focus, constructor, or idle
worker initiates provider traffic. Mounted list and detail routes of both
hosts paint from `pullRequests.readSnapshot` (display copies in SQLite; zero
host calls) while their live reads run. A mounted GitLab merge request list or
detail route also opens `pullRequests.subscribe` only while the document is
visible, and keeps the client's 20 s mounted-query refresh timer
paused from the subscription's first, all-false event until the subscription
ends. Successful unary `list` (first page), `get`, `getTimeline`, `getCommits`,
`getChecks`, and `getFiles` reads store those display copies. One cooperative
server poller per list key runs inside the `subscribe` calls that share it (no
spawned task). It reads the list page every 20 s and probes every subscribed
merge request (`GET merge_requests/:iid`). A number with a subscriber on
Conversation or Pipelines whose head pipeline is `created`, queued, waiting,
`running` or `canceling` is active: it is probed, and its pipeline read
through one GraphQL `headPipeline` query (stages and up to 100 jobs each),
every 10 s, dropping to 20 s after 30 minutes without a stage change. A number
that may settle soon (a transient merge status, a push, a pipeline that just
finished, or REST and GraphQL naming different pipelines) is probed every 10 s
for at most six ticks. A pipeline read that fails, or stores no copy, is
retried on each later probe of the number until one is written, so the row
never keeps a status the probe has moved past. At most three numbers per list
key are active or fast;
the rest are probed every 20 s. The first tick waits 10 s when a subscriber is
on Conversation or Pipelines, otherwise 20 s. While polling, the repository's
tab totals are reused until the first page changes or the copy is 5 minutes
old. The poller stores the list page, the probe fingerprint, and one
`pipeline` row (the header, the stages and, when read, the job groups) and
names what changed; it never runs the detail, timeline, commits, checks, or
files reads. A `head_pipeline` id or status change names `checks`, and
`detail` only when it moves the pipeline between the "Pipelines must succeed"
reasons with the merge status unchanged; merge request metadata, merge status
and auto-merge changes name `detail`; a new `pipeline` row names `pipeline`.
Names travel as per-name revisions in the probe row, and each subscriber emits
what it has not been sent yet, so every subscriber of a number gets every
change whichever poller saw it first, and a name the stream could not take is
sent with the next event. The client answers `list` and `pipeline` with
`readSnapshot`, keeping whichever list copy has the newer `observedAt` (a live
first page counts as observed at the newest stored copy already seen) and
whichever pipeline copy has the higher `revision` (the generation each read
took before its first host call). It also keeps the newest pipeline copy it
has shown for the merge request, so a tab switch, which re-keys the snapshot
read, or a failed snapshot read never moves the merge box or the Pipelines tab
back. It answers the other names with the unary reads, and `checks` without
`pipeline` with `getChecks`. A check (in `getChecks` and in the `pipeline`
row's job groups) may carry `pipelineId` and `jobId`, together or not at all:
the Pipelines job route's ids, set only for a job of this project whose job
page can read it (a GitLab build job under the project's web URL, a GitHub
Actions job page on this repository). Older servers and stored rows omit
them, and the client then keeps the host link. A number past the three-number pipeline read cap
gets `pipeline` rows with the header only (`checks: null`); on the Pipelines
tab such a row, arriving after a `pipeline` name, is answered with one
`getChecks` per row revision, so the job list follows the header. A row that
carries jobs never re-reads them. A 429 from any poller
read, totals included, backs off every poller of the host (60, 120, then
300 s) across hand-offs and re-keyed subscriptions; a `not_authenticated` or
`forbidden` read ends the poller, deletes the host's rows, and ends every
subscription with that error. Every display write is fenced on the database
worker by the host's last logout, so a read that started earlier cannot write
its rows back. Hiding the document or leaving the route drops the
subscription, resumes the client timer, and stops the shared poller when no
subscriber remains. The route still prefetches `get` plus `getTimeline` for a
row hovered 150 ms, at most two per environment, and an open within 5 s of that
prefetch shows it without reading again. `pullRequests.runAction` and
`pullRequests.checkout` re-read the host and do not use snapshots; a successful
`runAction` deletes that number's rows. GitHub routes store and paint display
copies but do not subscribe or poll. The
explicit Refresh action is unchanged. `pullRequests.getContext` accepts an
optional
`rescan`: without it the server reuses its bounded 30 s probe and host-context
answers (the origin is still read); with it the server clears those caches and
forgets the origin host's recorded provider before resolving. Only Rescan and
authentication recovery set it. It also accepts an optional `allowStale`, which the
panel sends on its first read of a checkout: when a stored context exists, the
server answers from it with `stale: true` and no host call, and the panel then
reads live at once and replaces it; a failed live read keeps the stored context
on screen; each stored answer is followed by one live read. Each live
`available` answer is stored as the display copy (kind `context`);
`repository_unreachable`, `cli_missing` and `cli_too_old` answers replace it with
an empty tombstone, and `not_authenticated`, or a Rescan answering
`unknown_host`, deletes every row for the host. A context read that started
before such an invalidation never writes its answer afterwards. On
its first read after start the service records the provider of every host that
has a stored context, so a self-hosted origin resolves without CLI discovery.
Older clients never send `allowStale` and always read live. `pullRequests.list` accepts an optional
`refreshTotals`, set only by an explicit list Refresh: GitLab's three
repository-wide totals are otherwise reused for 30 s per host and repository
across filters and pages, and cleared by Rescan, auth/permission failures, any
successful `runAction`, and a request created through `git.runStackedAction`
(the Git VCS service reports it through `CreatedRequestObserver`).
`server.discoverSourceControl` accepts an optional `recordHosts`: only
**Settings → Source Control** (and its Rescan) sets it, making each CLI's
authenticated host list the recorded hosts. Recognized full GitLab logout
reports Unauthenticated with an empty list and clears recorded GitLab hosts;
unrecognized output reports Unknown without a host list and retains them.
Background reads such as the publish dialog's never write them. The five-second Undo lifetime and 300 ms
input debounce do not poll. Detail mounts `get` plus the active tab's query;
Files also mounts timeline for line-anchored threads. Inactive atom invalidation
does not mount extra reads.

`@bibcode/client-runtime/state/pull-requests` exposes the query families and
commands. Reads have bounded stale times without polling; mutations share the
existing VCS scheduler, serialized by environment and checkout path. The
`pullRequestsEnabled` client preference defaults to true. The environment
flags `pullRequestsReads` and `pullRequestsMutations` default to false when
omitted by older servers and are advertised by the current server.

Production registers all ten handlers through `PullRequestsRpcServices` with
the environment state directory and durable repositories. The server's
`pull_requests` module implements all eight reads for GitHub and GitLab:
context, lazy vocabulary, paginated lists, detail, timeline, commits,
checks/pipelines, and files. `runAction` also implements conversation and
review mutations: comments, edits/deletes, reactions, replies/resolution,
review submission, and each host's supported review controls. It also implements
metadata edits, locking, branch updates, merge/auto-merge, draft and open/closed
state changes, GitLab deletion, and revert creation. Checkout uses the guarded
worktree catalog path described below.

### Permissions and serialized mutations

Detail reads context once and joins host observations with the pure
`permissions::compute` policy. The server owns every action reason, merge
method/default, version gate, and readiness explanation. The client renders
those values verbatim; the host remains authoritative when a later mutation
runs. GitHub approvals need no write grant, but self-approval is denied;
GitLab comment/approval/merge answers come from the host, including public
readers with no project membership. GitHub suggestion application
remains unavailable because there is no public API. GitLab versions that
cannot be read retain the explicit version-unavailable reason. The current
public GitLab reads do not expose a custom maintainer-delete grant, so that
branch of the permission rule remains closed. GitLab readiness leaves the
active auto-merge method null when unknown; the repository default remains in
merge permissions.

Mutations resolve the checkout, acquire a gate shared by service clones for the
normalized provider/host/repository/request number, and read fresh permission
observations before checking the same pure policy that the client displays.
GitLab mutation prechecks read the MR, approvals, reviewers, GraphQL permission
metadata and current project access/merge policy. `ActionDetail` carries those
inputs and action operands without constructing the full UI detail; approval-rule
display, reaction counts, closing issues and display-only diff-base recovery are
not read for a mutation. Full detail retains those reads. Cached context never
replaces the fresh MR/head or project access/policy check. Denials preserve
the permission reason; unsupported host capabilities return `unavailable`.
Review submission rejects a changed head before starting side effects. GitHub
submits one atomic review; a comment-related 422 reports zero landed comments
and a failure for every inline draft. GitLab fetches diff versions once,
rechecks the head, reads that immutable version’s diff to derive rename paths
and context-line coordinates, posts inline discussions individually, then the general
summary and review event. Inline failures do not discard successful comments.
A later summary/event failure reports the number already posted and tells the
client to refresh before retrying. Success performs no server reread; the
client owns explicit invalidation. The result's `landed` count covers inline
comments, while a partial-error message also counts a posted general summary.
The version diff uses the 8 MiB patch budget and is scanned once per selected
file; missing/unavailable positions remain failed drafts.

Merge requires the viewed head SHA and a method from the computed allowed list.
Immediate merge checks `merge`; bypass checks `mergeBypass`; scheduling auto-merge
checks `enableAutoMerge`. GitLab requests selecting both special paths must satisfy
both permissions. GitHub rejects the combination with `invalid_request` before
the adapter starts a CLI process; its merge controls must offer the two modes
separately. These permissions include access and their own readiness rules,
so immediate-merge readiness does not block an authorized bypass or scheduled merge.
GitHub pins the head with `--match-head-commit`; GitLab pins it with `--sha` or
the REST merge body's `sha`. GitLab bypass first calls the public
`mergeRequestUpdate(overrideRequestedChanges: true)` mutation. If merging then
fails, the error reports that the override already succeeded. Delete checks
fresh host capability and permission; its contract has no head SHA.

An internal action context carries the fresh metadata snapshot to the adapter;
it is never client supplied or persisted. GitLab reviewer and assignee updates
resolve each retained login once and send the complete current-plus-add-minus-remove
ID list. GitHub milestone IDs remain milestone numbers, resolved to titles before
`gh pr edit --milestone`. GitLab milestone IDs are numeric database IDs.
Empty metadata edits do not start an interactive CLI.
The mutation gate covers the read/modify/write sequence across different checkouts
of the same host request. Waiting respects the RPC cancellation token and overall
deadline; unrelated requests remain independent. Weak gate entries are removed on
subsequent admission, without a timer or permanent per-request queue. For hosted-only actions, this remote
identity gate does not use the local cwd status-mutation lock or trigger local Git
refreshes. Checkout additionally participates in the catalog and VCS mutation lifecycle. External host edits still remain subject to the host's API concurrency
semantics.

GitLab merge messages use REST with a private JSON body file. Plain CLI merges
explicitly pass `--auto-merge=false` for immediate merging because the CLI defaults
to enabling auto-merge. A revert creates
`revert-<iid>-<eight-character-sha>` from the target branch, reverts the known
merge commit (or known squash commit), then calls `source_control::PullRequestService::create`.
That service owns creation payloads and response normalization; an injected,
crate-private GitLab transport keeps this module's calls inside `HostCommandRunner`.
Classified command failures cross that internal seam without changing the legacy
source-control wire error. A partial revert error states which steps succeeded
and requires inspecting the host before retrying; it does not retry or delete the
created branch. GitHub revert reuses the existing create URL parser. Both return
the created request's number and URL without rereading it.

### Checkout lifecycle

`pullRequests.checkout` uses the same per-request action gate and the worktree
catalog's non-waiting project/repository lock. Under that lock it resolves project
ownership and verifies both physical Git common directories against the catalog's
repository pin, then evaluates the shared Git Manager guards for the target.
Unknown targets and targets owned by another project return a successful `blocked`
payload. Registered external worktrees are accepted only after repository identity
and live membership checks. Dirty or in-progress targets are blocked before the
provider checkout command. A current branch still runs the ordinary non-forcing
provider checkout: its name alone cannot prove it contains the request's head.

New-worktree checkout fetches the provider head ref with the bounded,
non-interactive Git runner and reuses a matching local branch only when it is
unoccupied. A divergent tip or occupancy in any worktree (including the current
checkout or a registration whose directory is missing) selects `<head>-pr-<number>`,
then `<head>-pr-<number>-2` and subsequent suffixes on further collisions. Planning
uses the live worktree snapshot under the catalog lock before invoking the existing
managed creation transaction; it does not rely on generic numeric worktree naming. It inherits the project's
default workspace settings; the transaction owns Git rollback, durable workspace
creation and catalog/status publication. The shared worktree operation runtime
retains admission and cleanup through durable handoff. Only pre-write reads and
planning receive the request token. At write admission, a separate token shields
the complete Git/write-and-owner sequence; each write command uses a 24-hour safety
ceiling instead of the 60-second request budget or managed Git's ordinary 30-second
budget. The catalog lock and availability lease stay with that task even if the
RPC wait ends. The preparation deadline and admission loss also notify the waiter,
without interrupting the write. The cancellation observer ends before normal read
scope cleanup, so successful completion cannot manufacture a cancelled wait.

After handoff, an interrupted wait returns `PullRequestsOperationError` with code
`timeout`, `retryable: false`, and the neutral message “Checkout continues in the
background; refresh to see the result”. Pre-write cancellation states that no Git
changes were made. Browser interruption and socket/heartbeat loss have an unknown
outcome and show “Checkout may still be running; refresh to see the result”. Pending
UI state clears in all cases; none automatically retry or report the cancelled wait
as a failed checkout. Context/detail and worktree catalog refresh use their normal
paths after reconnect. Git's own failure remains an error: inspect `git status` in
the checkout path before retrying, with no automatic reset or lock-file removal.

Graceful server shutdown drains the existing worktree operation runtime; it does
not cancel started writes. That runtime has no additional drain deadline; the
24-hour per-command ceiling remains. The desktop's existing five-second stop wait
does not abort the in-process server owner. Forced process exit is outside this
lifetime guarantee. Runtime admission failures are translated into
`PullRequestsOperationError` at the RPC boundary. Local Git mutations invalidate
catalog views even when Git fails after fetching. The web uses the shared environment catalog query for targets. Catalog loading
is shown only while there is no snapshot: Effect's stream `waiting` flag remains
true between emissions and is not a refresh-progress signal. The web
shows server-authored blocked reasons, and offers explicit Git Manager navigation
for successful receipts; stale toast retries recheck current mutation eligibility.

Mutation bodies use GitHub stdin or GitLab's private body file. GitLab review
GraphQL commands contain only escaped identifiers via `-f query=…`; comment
bodies never enter argv. Timeline identifiers retain their host kind, database
and node segments when passed back to actions; malformed or inappropriate
kinds fail as typed request errors. Reactions and thread resolution read the
current state before changing it so repeating the current state succeeds
without another mutation. GitLab multi-line comments currently post on their
end line: this server has no directly usable SHA-1 dependency for the host's
line codes, and does not substitute Git object hashes.

Tabs read independently. GitHub timelines use bounded GraphQL connections
(including nested thread comments), while GitLab joins discussions, resource
events, and synthetic approval/reviewer entries. Comment/review/thread ids are
opaque host-specific identifiers carrying the prefixes needed by later
mutations. GitLab note GlobalIDs accept the `Note` subtype family (including
`DiffNote`, `DiscussionNote` and `LegacyDiffNote`); the wire/action ids retain
the numeric REST note id and opaque discussion hash. Non-note GlobalID kinds
remain rejected at the note boundary. GitHub body reaction flags come from the supplementary GraphQL
read; GitLab body awards are explicitly paginated. GitLab timeline GraphQL
pages include discussion notes, award emoji and positions, keeping the number
of child processes bounded independently of note count.
Synthetic GitLab review timestamps use the MR update timestamp
because approvals have no submission timestamp. The GitHub check read reuses
the existing newest-run fold and adds workflow grouping and nullable timing
metadata; GitLab groups jobs from the latest pipeline by stage. GitLab detail
uses bounded public GraphQL metadata for counts and source-branch permissions
absent from the REST record and reads closing issues separately.

### Client views and drafts

The web shell uses project-scoped `/pull-requests` and `/pull-requests/$number`
routes inside the chat route inset. Availability checks the client preference,
passive connection state, and read capability before mounting context or
catalog queries; it never dials a disconnected environment. Context and list
reads use only the client-runtime atom families; `getContext` stays keyed by
`{ cwd }`, and Rescan or recovery registers a one-shot `rescan` for that key
(likewise `refreshTotals` for the list's first page). Reads of the key send it
until one is answered, a success or the server's typed failure; an interrupted
read or a lost connection keeps it. The current value stays visible while it
runs. A list or detail/tab authentication failure rescans context once through
the panel's existing refresh callback. While the context is pending on the
list route, the panel mounts the first list page for the stored filters when
the stored tab is Open or Closed, so the two reads overlap. It remembers that
page's `environmentRpcKey` as a value, capturing a changed prefetch key through
a guarded state adjustment during render. The list treats the page as fresh
on its first open only. Consumption occurs after the list commits, so
StrictMode or suspended renders cannot consume it; the key is dropped once the list opened, on a detail
route, or when the context settles unavailable. Any other open refreshes a cached page or failure
and shows loading until the new read answers.
There are no provider timers or focus refreshes; the 300 ms text-input debounce
is scheduled only by typing.

`apps/web/src/pullRequestsStore.ts` owns version-1 local view state under
`bibcode:pull-requests-state:v1`, keyed by the physical environment/project
identity and bounded to the two most recently used projects. It persists the
opaque checkout, tab, filters, sort, scroll position, last number, viewed files,
and separate per-number comment/review/edit/merge drafts. Server results and
permissions remain in atoms. Paging retains prior rows in the mounted view,
resets on scope/filter changes and explicit Refresh, and requests a further
page only through Load more when a non-null cursor exists. Rows are virtualized
at 56 px. Navigation back to a saved offset reopens only enough cursor pages
to restore that viewport. Scroll is saved on navigation and pagehide without
writing storage on every scroll event. Because a checkout path can acquire a
new origin/account, each explicit list/picker/detail/tab open refreshes a cached value
before displaying it (without restarting an already-pending mount read, and
without re-reading the first page the panel loaded during the same open).
Rescan identity changes remount repository-bound UI, clearing open dialogs and
picker state before new data appears. Creation uses the existing Git Manager
dialog and mutation capability reason.

`PullRequestsDetailView` mounts `get` plus the active tab read; Files also
mounts timeline in parallel for existing inline threads. Its route search
stores `conversation|commits|checks|files`; Refresh invalidates `get` and that
tab, including timeline when Files is active. Timeline ids remain opaque, including host kind prefixes. The
conversation and file lists use LegendList; file bodies mount through
IntersectionObserver with a 600 px margin and apply the Git Manager size
ladder before parsing. File anchors use `#file=<encodeURIComponent(path)>`.
Viewed paths persist in the existing per-project, per-number store; the
whitespace toggle starts from the existing client setting and only changes
the rendered patch, retaining source line coordinates. The full files result
retains diff refs for later review submission.

Markdown reuses the sanitizer exported by ChatMarkdown and replaces images
with links opened through the local shell API. No avatar or host image is
loaded. Readiness text and denied-action reasons are displayed verbatim.
Review controls use the server permission, including visible disabled controls
for unsupported host actions. The environment mutation capability gate applies to write controls and before
dispatch; read-only Refresh/Retry and local draft recovery remain available.
Metadata, merge and state controls use the same command path. Checkout uses
`pullRequestsEnvironment.checkout` through its sibling checkout runner.
Approval rules have no edit action/permission in the current contract and are
displayed without an edit control.

`useRunPullRequestsAction(scope, number)` is the detail surface's hosted-action write
path through `pullRequestsEnvironment.runAction`. The detail view supplies
refresh handles; inactive affected atoms are invalidated without extra query
subscriptions. Success (including a `reviewSubmitted` partial receipt) refreshes
`get` plus these queries:

| Actions                                                                                 | Queries                  |
| --------------------------------------------------------------------------------------- | ------------------------ |
| comment, editComment, deleteComment, minimizeComment, react, replyThread, resolveThread | timeline                 |
| submitReview                                                                            | timeline, files          |
| revokeApproval, removeOwnChangeRequest, dismissReview, rerequestReview                  | timeline                 |
| applySuggestions                                                                        | timeline, files, commits |
| editPullRequest, setDraft, close, reopen                                                | timeline                 |
| setReviewers, setAssignees, setLabels, setMilestone, lock, unlock, disableAutoMerge     | none beyond get          |
| updateBranch                                                                            | commits, checks, files   |
| merge                                                                                   | timeline, commits        |

A `deleted` receipt navigates to the project list; `pullRequestCreated` navigates
to its returned number on Conversation. These receipts do not re-read the old
detail. A `merged` receipt with `autoMergeEnabled: true` reports **Auto-merge
enabled**; otherwise it reports **Merged**. Both refresh the merge queries.
No optimistic cache writes, provider timers, direct provider requests, or focus
refreshes are introduced. A typed failure is toasted and rethrown. `stale_head` offers an
explicit Refresh action for detail and all four tab atoms and keeps every
pending comment and merge draft. Structured error messages and optional host
detail are displayed verbatim; no failure automatically retries a write. Review requests send
the loaded detail's `headSha` and strip only locally generated draft ids.
Receipts reconcile the submitted snapshot with current drafts, preserving
concurrent edits/additions. Failed entries include the original body, so the
client matches path + line + body. Indistinguishable duplicate drafts are
preserved conservatively. `reviewPosted` distinguishes a completed review/event
and summary from GitHub's atomic rejection: only a confirmed posted summary
is cleared, and retrying partial success defaults to Comment without repeating
an approval. A thrown failure keeps all drafts. Thread comments include the
host's `minimized` state; both initial and paginated GitHub comment reads select
`isMinimized`, while GitLab reports false and denies the unsupported action.

Title and description edits use the existing per-request drafts and clear only
the successfully submitted value. Cancel/Escape retains the draft. Merge drafts
add a backward-compatible `mergeDraftEdited` boolean: legacy nonempty messages
remain edited, while legacy empty defaults remain untouched. Explicitly blank
new edits stay blank across reloads; clearing a successful merge draft restores
host-derived defaults. Merge confirmation snapshots retain the selected method,
target, deletion/auto/bypass choices and loaded detail head SHA until submission.
GitHub auto-merge selection disables bypass with an explanation; GitLab supports
both when the server grants both permissions. Read-only viewers have the server's
merge denial and no method picker.

Metadata and branch vocabularies mount only while their picker is open. Complete
results filter locally; truncated results search the server after a 300 ms typing
debounce that is cancelled on close. Reviewers exclude the author. Metadata writes
send exact add/remove deltas; milestone values remain numeric strings. A successful
metadata, lock or draft-state edit may offer a five-second toast whose Undo dispatches
its exact inverse through the scoped command hook, once and only on explicit click.
Expiry and dismissal perform no write. A clicked Undo uses the hook's explicit
`waitForPending` admission option to run once after any current command settles;
ordinary duplicate submissions are still rejected. This queues an authorized
intent and never retries a dispatched mutation. Picker selection reconciles on
each authoritative detail receipt, including a receipt identical to the initial
selection after Undo. Metadata controls remain disabled with “Refreshing request
details…” while the detail query is pending after a successful write or Undo;
command completion alone cannot enable a checkbox showing the previous state.
Late revert/delete results retain success feedback but
automatic navigation is fenced by the initiating view's mounted identity. A base change confirms pending review-comment
loss and clears those comments only after the host accepts the change. Linked issues
remain description-derived and have no separate editing action.

Version-1 drafts additionally persist `replyDrafts`, `inlineDrafts`, and
`reviewBody`; old snapshots sanitize these to empty values. Text is cleared
only after a confirmed action, and a successful old submission cannot erase a
newer draft. Gutter selections use path, source-side line/range, and side;
annotation slots anchor composers, pending comments, and threads. Unrenderable
or missing lines retain their annotations below the diff; drafts for files no
longer present have an editable/removable recovery section. Comment links use
the loaded request URL because timeline contracts have no comment permalink;
opaque ids are never decoded to manufacture host URLs.

### Context reuse

Each service still reads the selected checkout's origin for every RPC. Successful
CLI presence/auth/discovery probes and parsed GitLab host contexts are memoized
for at most **30 seconds from the start of their load**, without extending that
window on hits. Each cache has at most **32 entries**, evicts the oldest admitted
entry when full, and owns no timer or worker. Context keys contain normalized
host plus the exact repository path; probe keys additionally include provider
and argv. Values belong to this server runtime, remain in memory and are never
persisted or logged.

Concurrent loads of the same key share a cancellable lock; unrelated keys load
independently. Failures and cancelled loads are not cached. Invalidating or
evicting an entry detaches its in-flight load, so late completion cannot restore
a superseded cache entry. Only `pullRequests.getContext` with `rescan`
(Rescan/auth recovery) clears context/probe caches before reading. Authentication,
repository-denial/missing and CLI-availability failures also invalidate them.

Once the provider and remote scope are resolved, context and list reads share
one authenticated-read helper that runs the login recheck concurrently with
the host read. A failed login cancels the host read and awaits its supervised
child cleanup before returning the login error, discarding any host response.
Unknown hosts still require discovery before any adapter is selected. Mutation paths
finish authentication before host reads or writes. Created-request totals
invalidation reuses the same remote-to-scope decoder and only selects GitHub
or GitLab adapters. After a successful login check, both context and list
recheck checkout availability before accepting the host response or its error,
including when all provider children started before the directory disappeared
and returned successful responses.

GitLab timeline reads reuse an available context viewer; reaction mutations use
the viewer carried by their fresh permission observations. Neither needs a
second `api user` when that identity is already held. Identity/version can lag
external CLI-account or host-version changes within the bounded window; use
Rescan for immediate refresh. Every mutation still reads fresh repository access,
merge policy, MR state/head, approvals, reviewers and host permission flags under
the per-request gate, and the host remains authoritative on the write itself.

### CLI boundary and resource limits

Each explicit read resolves the selected checkout's origin once. Known
providers use the existing source-control detection; unknown hosts are matched
against bounded CLI auth discovery. Host and repository identity are pinned on
every subsequent command. Context returns actionable unavailable data for
missing remotes, unsupported/unconfigured hosts, missing or outdated CLIs,
authentication, and repository access. Process failures remain typed errors.

`HostCommandRunner` is the module's single process boundary and delegates all
Git/provider work to `ProcessRunner`. It supplies noninteractive Git settings
([Git process environment](#git-process-environment)),
host environment variables, repository operands, cancellation, output caps,
and deadlines. One overall deadline covers context/vocabulary (30 seconds),
lists, detail/tab reads and ordinary mutations (60 seconds), including their
child calls; cancellation awaits bounded process cleanup. Checkout is the
documented exception: after the guarded write handoff, each Git/provider write
has a 24-hour safety ceiling and an independent cancellation token. The caller
may stop waiting while the operation owner retains locks/admission and settles
the write; it must not inherit the short read/mutation deadline. Metadata JSON responses are
capped at 1 MiB. Patch reads, including GitLab's patch-bearing diff JSON, use
an 8 MiB budget. Per-file patches over 1 MiB are omitted with `tooLarge: true`;
binary rows remain without text patches. Whole-patch overflow returns a
truncated file list with omitted patches. GitLab recovers that list from
bounded metadata-only `diffStats`; when a diff never arrived, its unavailable
change-kind metadata is represented conservatively as `modified`. GitHub inventories at the CLI’s
100-file boundary are completed with bounded GraphQL pages. Timelines
cap paginated connections/discussions at ten pages, resource events at 100 per
type, GitHub file metadata at ten 100-file pages, and GitLab file reads at
twenty 50-file pages. GitLab award reads cap at ten 100-award pages; a capped
note read marks the timeline truncated, while detail reports `output_limit`
because its contract has no truncation field. GitLab commits and latest
pipeline jobs currently use the specified first 100-row read; their contracts
have no truncation field. The GitLab body helper writes only a private temporary
file under the state directory and removes it after success, failure, or
cancellation. GitLab private-file requests set `Content-Type: application/json`
explicitly, including GraphQL reads with query/variables in that file.
Construction and idle time start no provider work or poller. Source tripwires
cover every module file and the RPC adapter: no direct process constructors,
`reqwest` HTTP client, periodic intervals or thread workers; async task spawning
is confined to the request-owning production boundary. A constructor tripwire
checks the actual default command specifications (`gh`, `glab`, `git`).
One-shot request deadlines and the protected checkout write ceiling remain
permitted. Bodies never appear in argv: GitHub uses stdin, and GitLab uses the
private body helper; process output and user/host content stay out of logs.

GitHub lists use GraphQL cursors unless filters require CLI search. Search
never requests comment bodies and currently reports comment count zero with
unknown totals and no next cursor. GitLab lists use 30-row pages and optional
header totals; list rows do not include approval decisions or pipeline status.
Review-status filters return an actionable `unavailable` error until per-row approval
reads are added to list filtering. Filtered result totals remain unknown while tab counts
remain available. GitLab version gates close when the version cannot be read;
the wire context exposes a null version, and internal context retains the
reason for permission computation. No host data or CLI stderr is logged.

## Pipelines contract boundary

`packages/contracts/src/pipelines.ts` defines a project's CI pipelines: list
rows, a pipeline's stages, groups and jobs, a job, and byte windows of a job
log. It reuses `PullRequestsPipelineStatus`, `PullRequestsPipelineStage`,
`PullRequestsActor` and `PullRequestsOperationError`, whose optional
`retryAfterSeconds` carries the host's backoff deadline on `rate_limited`
answers. Route identifiers are the host's global ids (GitLab pipeline and job
`id`, GitHub run and job `id`); `iid` and `run_number` are display only. The
context read stays `pullRequests.getContext`, so both modules share one
provider context, sign-in state and unavailable copy.

| Method                   | Required scope          | Responsibility                                                                   |
| ------------------------ | ----------------------- | -------------------------------------------------------------------------------- |
| `pipelines.list`         | `orchestration:read`    | Page the project's pipelines for a scope (`all`, `running`, `finished`) and ref. |
| `pipelines.get`          | `orchestration:read`    | Read one pipeline's header, stages, groups and jobs.                             |
| `pipelines.getJob`       | `orchestration:read`    | Read one job: runner, tags, artifacts, log size, erasure.                        |
| `pipelines.getJobLog`    | `orchestration:read`    | Read a window of a job log by byte offset (`tail`, `offset`, `before`).          |
| `pipelines.readSnapshot` | `orchestration:read`    | Return the stored list, pipeline and job rows with no host call.                 |
| `pipelines.subscribe`    | `orchestration:read`    | Stream (GitLab): name what the cooperative poller stored.                        |
| `pipelines.runAction`    | `orchestration:operate` | Retry, retry the failed jobs of, cancel, or play one pipeline or job.            |

`capabilities.pipelinesReads` is advertised only by a server that registers all
six reads, and `pipelinesMutations` only by one that registers
`pipelines.runAction`; a test ties each flag to its registered methods. Both
decode as false from older servers. Every read
carries the checkout's `cwd` and a `refresh` kind (`user`, `follow` for log
catch-up, `timer`); ids are positive and range-checked to a JavaScript
`Number` before any read.

Every list page, pipeline and job answer carries `revision`, the generation
stamp taken before its host read, equal to its stored row's generation, so
the clients' `shownCopy` and `keepNewestCopy` pick between live, stored and
polled copies unchanged. Successful unary reads store the display rows
(`pipelines_list` for first pages only, `pipelines_detail` up to 1 MiB,
`pipelines_job`) with the account login that read them; `readSnapshot` paints
a row only for the login of the host's stored context row, on both providers.
Log text is never stored. Every read checks the host-wide backoff deadline
first and answers `rate_limited` without a host call while it is ahead; a 429
backs off every merge request and pipelines reader of the host for the later
of the ladder step (60, 120, 300 s) and the provider's `Retry-After` or reset
header, capped at one hour. A list's `count` (at most 1,000) is read on a
first page's `user` read, and otherwise reused for 5 minutes.
`not_authenticated` invalidates the shared context and deletes the host's
rows; a `forbidden` or `not_found` is about the resource that refused and
deletes only its rows (that list key, pipeline or job), leaving the Pull
Requests context and snapshots in place.

`pipelines.subscribe` runs only for GitLab and only with a database; GitHub
answers `unavailable`. Its first event is all false. One cooperative poller
per (host, project, list key) runs inside the subscribe calls that share it: it
reads the first page every 20 s and each subscribed pipeline that is not
terminal every 10 s (at most three per key in join order; 20 s after 30
minutes without a change), stores the rows that changed, and names them
(`list`, `pipeline`) as cumulative revisions per subscriber, so a full stream
or a lagged receiver catches up on the next event and a joining subscriber is
not sent the rows it painted. It never reads `count`, jobs or logs; a pipeline
whose stored row is already terminal is not read, and one seen terminal is
read once more and then left. A `forbidden` or `not_found` on one pipeline
deletes its rows, names it once with `refused` (`forbidden` or `not_found`;
absent on every other event and from older servers), so its pipeline and job
views replace the copy on screen with the refusal without a host read, and
stops reading it; a subscriber that joins later is told too. A refused list
or a lost sign-in ends the key's subscriptions.

Logs are byte windows whose offsets always fall on character starts. On a
GitLab host a one-byte `byte_offset=1&byte_limit=1` probe, sent after the
first whole download of at least two bytes, proves whether ranges are
honored; until it answers, logs are downloaded whole. A proved host reads
512,000-byte windows: a finished log opens on its last window (from the
archived trace's size), a running one from the start, and a `follow` read
that still fills its window at or past 2,048,000 bytes answers
`unavailable: too_large_live`. Followers of one running log share its last
tail for 4 s. A whole download keeps the last 16 MiB (`truncatedHead`) in
server memory (`LogCache`) and serves 1 MiB windows from the end, with
absolute `firstLine` when nothing was dropped. A running log of 2 MiB or more
is not downloaded again until its job is terminal, when the unfinished copy is
dropped and the finished log read; meanwhile a follow read past its end
answers `unavailable: too_large_live`, so the page keeps the copy and stops
following. Every pipelines read sweeps the cache:
logs idle for 10 minutes and tails past their 4 s are released whichever job
the read is for. The module runs no background task, so a server that serves
no pipelines read keeps its last logs until the next one, a rescan or a
sign-out. A trace 404 is told apart by a
job read: `not_started` for a job that is not terminal, `erased`, `no_output`,
or `not_found` only when the job itself is missing.

GitHub serves Actions as pipelines (`pull_requests/github/runs.rs`): one row
per workflow run, labeled "`<workflow>` #`<run_number>`", the cursor an opaque
page number of 20 runs. A list filtered by ref or state stops at GitHub's
1,000 results (`total.capped`, no cursor past them); a first page's `user`
read also returns the repository's workflows for the Workflow filter, which
the server reuses for the reads that skip them. A 404 on the run list names
both causes GitHub cannot tell apart (Actions turned off, or a sign-in that may
not read Actions). Statuses map from `status` and `conclusion` with their own
`terminal` flag, so `completed` + `action_required` is a `manual` row that no
timer reads again, and `neutral` and `stale` are `skipped` with a `reason`.
A pipeline reads the run (or `attempts/:n` for an earlier attempt), its jobs
in pages of 100 (the rest concurrently, at most ten pages, `truncated` past
1,000) and its artifacts, all in one `get`; its jobs sit in one stage, and
artifacts link to the run's page, never to `archive_download_url`. GitHub
permissions are `unknown` from repository write and `denied` below it; jobs
have no cancel or play. A job's log is served only once the job completes,
through the whole-download path (a 410 is `expired`); a running job's
`getJobLog` answers `unavailable: live_on_host` with no download.

The client (`@bibcode/client-runtime/state/pipelines`) mirrors the Pull
Requests atoms: `list`, `get` and `getJob` are fresh for 5 s and kept 5 minutes
after their last subscriber; `getJobLog`, `readSnapshot` and `subscribe` keep
nothing. Views key every read with `refresh: "user"`; a visible-refresh timer
marks the next execution of that same atom as `timer` (`requestTimerRead`),
so a timer read reuses the list's total without a second cache entry. The
context is the Pull Requests `getContext` family itself, so moving between the
two modules on one checkout costs no context read within the client's 60 s.
A list route reads its default first page alongside a pending context and
paints the stored first page from `readSnapshot`, then the live page;
`shownCopy` picks between them by `observedAt`, and on GitHub a stored copy
arriving after the live page is ignored. A GitLab list subscribes with its
list key (`pipelineId: null`) only while the document is visible; the first
event, all false, stands the client's 20 s timer down until the stream fails
or waits, and a `list` name re-reads `readSnapshot` only, keeping loaded later
pages. GitHub has no stream: its timer re-reads the first page every 20 s
only while a shown pipeline is not `terminal`. A `rate_limited` answer shows
the server's `retryAfterSeconds` as a countdown, disables Refresh and Retry
until it ends, then reads once as a timer read. A row hovered 150 ms prefetches
its `get`, at most two per environment and not again within 5 s. On GitHub the
toolbar's Workflow select comes from the first page's `workflows`, kept while
another filter's page loads.

A pipeline route reads `get` with the exact input the hover prefetched
(`attempt: null` for the latest attempt, `refresh: "user"`), so an open within
5 s of that prefetch shows its answer without a second read. Its
`readSnapshot` and `subscribe` input is the list key remembered for the
project (the list's filters, first page) plus `pipelineId` and `attempt`, so
a pipeline page and its list share one poller. The page shows the copy with
the highest `revision` across the live `get` and the stored detail, keeping
it per pipeline (`keepNewestCopy`), so a slower unary answer never replaces a
newer poller row. A `pipeline` name re-reads `readSnapshot` only, never `get`.
GitHub, and GitLab while its stream is not live, re-read `get` on the visible
timer while the shown pipeline is not `terminal`: every 10 s on GitLab, and
every 10 s per 100 jobs (at most ten pages) on GitHub, doubled after 30
minutes without a status change. The read that sees the pipeline turn
`terminal` is the last. A `forbidden` or `not_found` answer stays on the page
("You can't view this pipeline." with the host link, "This pipeline no longer
exists." with Back to pipelines) and never reaches the shared sign-in state;
only `not_authenticated` asks the shell to read the context again. On GitHub
a run with more than one attempt shows an Attempt select: the latest page
takes the count from its own copy, and an earlier attempt's page reads the
latest attempt's stored row (`readSnapshot` with `attempt: null`, no host
call) to name it, or offers "Latest attempt" without it.

A job page reads `getJob` and its pipeline's `get` once on open, paints the
stored `pipelines_job` and `pipelines_detail` rows from one `readSnapshot`,
and on GitLab subscribes with the project's remembered list key plus
`pipelineId` and `jobId`, so it shares the list's poller; a `pipeline` name
re-reads `readSnapshot` only. The job's status and permissions come from the
newest pipeline copy by `revision`; while the stream is down a running
pipeline is re-read every 10 s on the visible timer, and `getJob` is read
again only once, when the job turns terminal. `getJobLog` is a one-shot
command, never an atom: the log's worker owns the text. Opening reads the
`tail` (a line link's `offset` instead), then, while a running job's answer
fills its window, at most three `offset` reads at `nextOffset` with
`refresh: "follow"`; a running job is then followed with one `follow` read
5 s after the last one settles, only while the document is visible; a
`not_started` answer re-reads the tail on the same cadence. `too_large_live`
keeps the loaded head and reads nothing until the job is terminal, when the
tail is read once; a followed job that finishes gets one final read and then
none. Load earlier reads `before` the loaded start with `refresh: "user"`
until the view holds 16 MiB or a window brings nothing earlier.

A GitHub job page has no stream. While the job runs its log source is
`unavailable: live_on_host` (`not_started` before it starts), so it reads no
log and shows the job's steps in the log's place; `getJob` is re-read every
10 s for the steps, and `get` every 30 s per page of jobs, while the document
is visible and only while the job itself runs. A job read newer by
`revision` than the pipeline copy gives the job's status (the pipeline copy
keeps its permissions). Once the job is terminal the log is read once under
the job's own `attempt` (from `getJob`, which the page waits for), and a step
jumps to the first log line stamped at or after its start.

`pipelines.runAction` takes `{ cwd, target, action }`: a `pipeline` or `job`
target by its host id and one of `retry`, `retry_failed`, `cancel` or `play`.
GitLab posts `pipelines/:id/retry|cancel` (its pipeline retry already retries
the failed jobs, so `retry_failed` is the same call) or `jobs/:id/retry|cancel|play`
and answers with the host's ids: a retried job is a new one, so `jobId` names
it. GitHub posts `actions/runs/:id/rerun|rerun-failed-jobs|cancel` or
`actions/jobs/:id/rerun` and answers `{ pipelineId: <run>, jobId: null }` (a
job re-run, `{ null, null }`), since its re-run is the run's next attempt; a
GitHub job is never canceled or played alone, and neither host plays a
pipeline. An unsupported pair answers `unavailable` before any host call. The
action is admitted as a read is, so a backed-off host gets no POST, and it is
single flight per (host, project, target, action): a second identical request
while one is in flight shares its answer. A settled action keeps its answer
past its 60 s budget. A `forbidden` keeps the shared context and every stored
row. On GitHub, whose permission is only `unknown` from repository write, it
is remembered in server memory per (host, account login, project, action
kind: retry, cancel, play) until the next rescan or sign-out: the next
request of that kind answers `forbidden` with no host call, and every `list`,
`get`, `getJob` and `readSnapshot` answer shows that permission `denied`
while the stored rows keep the host's own answer. GitLab reports its
permissions on every read and also answers 403 for a job whose state moved
on, so its refusal is shown, not remembered, and "Job is not retryable" or
"not playable" is `host_rejected` with copy to refresh. A GitHub 409 or a 403
for a run that is still running is `host_rejected` with its copy; a 429 backs
off the host's ladder as a read's does; `not_found` deletes the
target's rows; `not_authenticated` invalidates the shared context. A
successful action on a pipeline, or on a job whose pipeline GitLab named,
makes every GitLab poller of the project that watches it read it again, even
one it had left as terminal.

The views run actions through `PipelineActions` (`components/pipelines/actions/`),
a provider per list, pipeline and job page over the `runAction` command on the
shared VCS scheduler. A button spins from the click until the page's next copy
lands (its `revision` grows) or 15 s pass, and a second click on the same
action sends nothing. Every answer re-reads the page (`list` first page and
the page the row is on, `get`, or `getJob` and `get`), so a remembered refusal
shows at the button; a failure is also a toast with the server's copy. A
GitLab job retry opens the new job's page; a GitHub re-run from an earlier
attempt or from a job page opens the run's latest attempt. A GitHub cancel
(202) shows `canceling` until the run's own status moves on. On GitHub a
`denied` permission with repository write or higher is GitHub's refusal and
says so ("GitHub refused: … A fine-grained token needs Actions write.");
below write it names the missing role.

## Worktree catalog flow

The catalog protocol is server-resolved and capability gated:

| RPC                              | Scope                   | Boundary                                                                                    |
| -------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------- |
| `subscribeWorktreeCatalog`       | `orchestration:read`    | Stream the latest project snapshot; the request contains only `projectId`.                  |
| `vcs.refreshWorktreeCatalog`     | `orchestration:read`    | Request one bounded observation and return its snapshot.                                    |
| `worktree.updateDiscoveryPolicy` | `orchestration:operate` | Persist a policy derived from an authoritative generation with unchanged candidates.        |
| `worktree.createManaged`         | `orchestration:operate` | Resolve the project root and checkout path, create Git state, then persist one owner.       |
| `worktree.createPanel`           | `orchestration:operate` | Derive panel project, kind, branch, and path from a persisted host thread.                  |
| `worktree.retarget`              | `orchestration:operate` | Resolve an opaque catalog key/generation before changing a workspace owner path.            |
| `worktree.adopt`                 | `orchestration:operate` | Resolve an opaque catalog candidate and create, restore, or return its canonical workspace. |
| `worktree.getRemovalPlan`        | `orchestration:read`    | Bind current removal facts into an opaque plan token.                                       |
| `worktree.removeFromBibCode`     | `orchestration:operate` | Detach ownership without a Git mutation.                                                    |
| `worktree.remove`                | `orchestration:operate` | Perform the explicitly selected verified Git action and apply its detach rules.             |

The browser never supplies a checkout path to these methods. Repository trust,
path normalization, catalog joins, availability, plan validation, and Git
effects remain server-owned. See [Worktree catalog](./worktree-catalog.md) for
the full lifecycle and resource bounds.

This dedicated surface is exclusive for worktree authority. Generic
`orchestration.dispatchCommand`, over either WebSocket or HTTP, rejects
client-supplied discovery policy, thread kind/worktree path, bootstrap
worktree root, metadata path retargeting, adopted-owner deletion, and project
deletion while an adopted owner exists. Ordinary non-worktree orchestration
continues through the generic surface; the server derives the permitted
default/workspace kind and project working directory. Internal resolved
commands remain unavailable to public dispatch. The orchestration engine
repeats ownership/deletion validation so another in-process caller cannot
bypass the public decoder.

`subscribeWorktreeCatalog` publishes the server-owned latest catalog snapshot
for one persisted project through a watch-backed RPC stream: the atomic initial
read is marked seen, and acknowledgement lag replaces pending state instead of
queueing stale generations. Request cancellation also cancels bootstrap before
it can retain a catalog view. `vcs.refreshWorktreeCatalog` accepts `projectId`
plus an optional `reason`. Omission or `explicit` requests an authoritative Git
observation; only `focus` may reuse a healthy matching repository fingerprint,
and even then the server performs real inventory at exactly five minutes from
the last successful real scan. Both methods require `orchestration:read`;
clients never submit baseline or checkout paths.

The additive reason is gated by the default-false
`worktreeCatalogRefreshReason` capability. Current catalog-capable servers
advertise it. New clients keep Focus and Explicit as separate local
single-flight classes, but omit `reason` for an older server; manual Retry
remains Explicit. Negotiation never retries a rejected request with a different
meaning. Fingerprint reuse skips only repository inventory: per-project joins,
suppressions, availability probes, generation publication, and authoritative
branch reconciliation still execute from the rebuilt healthy snapshot.

Catalog entry lifetime is shared by subscriptions and unary users. Refresh,
adoption, retarget, removal, trusted-anchor resolution, and current-snapshot
reads acquire scoped unary ownership alongside subscriber ownership. When the
combined subscriber/unary-user count reaches zero, the view schedules
pointer-checked eviction after 60 seconds; reuse cancels the old timer, and
cancellation cannot evict a newly installed entry or repository observation.

`worktree.updateDiscoveryPolicy` requires `orchestration:operate`. An
acknowledgement must name a generation whose eligible candidate paths still
match the last authoritative snapshot; a refresh that changed nothing does not
invalidate it. The server derives the baseline from eligible normalized paths
in that snapshot,
deduplicates it, caps it at 512, and persists the complete policy through the
durable `project.meta.update` command. The policy handler digests the decoded
public payload, acquires its cancellation-aware command claim, and transfers
that claim plus the digest into engine persistence. Receipt lookup remains
cancellable while the claim is local. Mutation serialization then acquires the
stable project-identity lock before the optional physical-repository lock. The
policy mutation task may outlive an interrupted RPC: cancellation wins while
waiting for either lock or before engine-envelope handoff, but a successfully
enqueued envelope retains both mutation locks and the command claim until its
terminal receipt. A different command therefore re-reads the complete policy
after its predecessor commits instead of enqueueing a stale full replacement.
This command-claim, project, repository order is the same order used by
adoption and removal. It prevents both command/project lock cycles and a
project switching mutexes while its durable trust pin is established, while
still serializing known cross-project repository aliases. An opposite-payload
retry fails with typed `command-conflict`. A digest-less accepted legacy
receipt replays only when its project identity, terminal sequence, sole empty-
metadata `project.meta-updated` event, and exact complete policy payload prove
that it was the same policy operation; unrelated project, generic metadata,
adoption, and removal receipts fail closed as `command-conflict`.
Digest-less `reserved` or `prepared` policy receipts still follow the engine's
aggregate-checked restart-resume path; only accepted legacy replay requires the
terminal-event proof.

`worktree.createManaged` accepts project/ref intent, an idempotency command
identity, a thread identity/title, and ordinary thread defaults. It does not
accept `cwd` or a target path. Under the project/repository mutation locks the
server resolves the persisted project root, lets the Git owner select the
managed checkout path, and then hands an internal workspace-thread creation to
orchestration. If owner persistence fails after Git creation, a private
rollback verifies and removes only that exact just-created registered
nonprimary checkout and the actual branch reported as newly created by Git,
including an automatically suffixed branch; the rollback is not registered as
a public RPC. Public `vcs.createWorktree` is also absent. Pull-request worktree
mode resolves the PR branch and then invokes this same atomic owner-creation
boundary, while `git.preparePullRequestThread` remains local-checkout-only.

`worktree.createPanel` accepts only a persisted host thread plus new panel
identity/title/defaults. The server re-reads the host under its mutation lock
and derives project, `panel` kind, branch, and worktree path. The panel
thread records the host as `hostThreadId` on `thread.created`, persisted in
`projection_threads.host_thread_id` and emitted on thread shells and details so
every client can open the panel under its host; public `thread.create` rejects a
client-supplied `hostThreadId`. A generic `thread.delete` emits `thread.deleted`
for every non-deleted panel whose `hostThreadId` is the deleted thread, live or
archived, in id order before the thread's own event and in the same command, so
the existing deletion effects clean up their sessions and terminals.

A **side chat** (#265) is a panel with `sideChat: true`. Only
`worktree.createPanel` sets it, and only on a server that advertises
`capabilities.sideChats`; an older server's `deny_unknown_fields` input would
refuse the field, so the client never sends it there. The Rust input omits a
`false` marker when it hashes the command (`skip_serializing_if`), so a plain
panel request digests as it did before side chats and replays its stored
receipt. The engine requires a side chat to be a `panel` with a host, copies
the marker into `thread.created` only when true, and the projector stores it in
`projection_threads.side_chat` (migration 67); replaying older events yields
`false`. Thread shells, details and MCP thread summaries carry `sideChat: true`
only for a side chat. A side chat is a panel, so nesting, the delete cascade,
visibility and the MCP credential scope are the panel rules. The engine drops
`title` from `thread.meta.update` on a side chat (the first-message rename any
client sends), so its `Panel: Side chat · <provider>` title, which every client
labels its tab from, stays; the other fields apply. It refuses
`thread.checkpoint.revert` for a side chat ("Side chats can't restore files.
Restore from the main thread."): with no checkpoints of its own, a revert would
fall back to `HEAD` and clean the host's uncommitted work.

The client opens a side chat with `createPanel` (`sideChat: true`,
`approval-required`, the host's model) and then sends its question with
`thread.turn.start`; no first prompt rides on `createPanel`. The host's `:btw`
draft stays until the question was handed over.

A **code review panel** (#293) is a panel with `codeReview: true`, carried like
`sideChat`. Only `worktree.createPanel` sets it, and only on a server that
advertises `capabilities.codeReviews`; the client sends no review field,
setting or project prompt to a server without it. The Rust input omits a
`false` marker when it hashes the command, the engine refuses the flag on a
thread that is not a `panel` with a host, `thread.created` carries it only when
true, and the projector stores it in `projection_threads.code_review`
(migration 74, `ProjectionThreadCodeReview`); replaying older events yields
`false`. Thread shells and details carry `codeReview: true` only for a review
panel, and the client offers no Implement, Refine or "Implement in a new thread"
on such a thread. The client opens a review with `createPanel`
(`full-access` and `default` for non-Codex drivers; `approval-required` and
`default` for Codex, where the server enforces `CodexRuntimeMode::CodeReview`
read-only sandbox and `approvalPolicy: "never"`; the review model when it
belongs to the reviewer's instance) and then sends the
resolved review prompt with `thread.turn.start`. The project's review prompt is
`codeReviewPrompt` on the project (default `""`), set through
`project.meta.update` and stored in `projection_projects.code_review_prompt`
(migration 73, `ProjectCodeReviewPrompt`); `project.meta-updated` writes it with
`COALESCE`, so an explicit `""` (Reset) survives replay and an older event
without the key leaves it alone. The user's review agent, model and prompt are
server settings (`codeReviewAgent`, `codeReviewModelSelection`,
`codeReviewPrompt`). A terminal review uses no new path: it is an AI Terminal
opened through the terminal open RPC with `--dangerously-skip-permissions` for
Claude or `--sandbox read-only --ask-for-approval never` for Codex, `--` and
the prompt as the last argument.

Closing a chat panel follows one rule (`apps/web/src/centerPanelClose.ts`): a
close hides the panel from adoption while this page's own request about it is
in flight (its archive, or the creation it waits on), and an archive is sent
once and never retried. A successful archive keeps the panel hidden until a
shell at or after the archive's own sequence (`DispatchResult.sequence`,
compared with `engineSequence ?? snapshotSequence`): the shell is published up
to 500 ms after the reply, and the shell held meanwhile still lists the panel.
A shell row carries no sequence of its own, so the release is decided by the
panel's row in such a shell: gone, it was archived; still live, it was reopened
by someone, but only in a shell that ends a publication (a whole snapshot, or
the last item of a delta chunk, which alone carries the shell's revision),
because between per-thread deltas the shell can be past the archive and still
show the panel's old row. A reopened panel comes back as a tab. Any other outcome (a refusal, an interruption, a lost
reply) is uncertain: the panel stops being hidden at once, adoption runs again
on the shell it holds, and a panel still listed live comes back as a tab, so the
user can close it again. A closed tab coming back is the accepted cost of never
closing a panel someone else reopened. The first question of a side chat is
guarded by the creation itself: the open's continuation remembers that its tab
closed while `createPanel` was in flight, sends nothing and keeps the host
draft, archives the panel once unless the server refused the creation, and is
never overridden by a snapshot. One ordering of that archive is accepted: if
another client archives and then reopens the panel while this page's creation
reply is still withheld, the late continuation archives the reopened panel.
Nothing about a close is persisted: after a reload, a panel created late, or
whose archive did not land, is adopted as a tab. A definite archive failure
shows **Failed to close chat panel**.

Closing a side chat nobody sent to deletes it instead (#265, P1).
`thread.delete` takes `onlyIfUnused`; the engine then refuses with
`OrchestrationThreadInUseError` (`threadId`: the used thread) when any thread
the command would delete, its cascaded panels included, has a message (queued
ones too) or a turn (pending ones too) in the projection. The check runs in
`plan_command`, in the engine's command order, so a first send that commits
first makes the delete refused, and one that commits after finds the thread
deleted. A refusal is stored as a rejected receipt, so a duplicate of the same
command replays as rejected and never deletes. The Rust field is omitted when
`false`, so a plain delete digests as before. The serde command enum accepts
unknown fields, so an older server would ignore `onlyIfUnused` and delete a
used side chat: the client sends it only to a server that advertises
`capabilities.threadDeleteOnlyIfUnused`, and only for a side chat whose shell
shows no turn or user message and that this page has not sent to (every
`thread.turn.start` from `ChatView` and the `:btw` send note it first). A
refusal archives the side chat through the normal close (interrupt, then
`thread.archive`); an interrupted delete is uncertain, as an interrupted
archive is. A delete settles the close as an archive does: the shell that
reaches its sequence no longer lists the panel, and it never reaches **Reopen
closed chat**, which lists archived panels only.

**Bring back** in a side chat composes, on the client, "From the side chat:" and
the last finished assistant answer as a Markdown quote
(`apps/web/src/sideChatBringBack.ts`), and appends it to the host's composer
draft. It names no question: the thread detail carries no link from a turn to
the user message that started it, so a question queued or retried meanwhile
could be named wrongly. It sends nothing and calls no RPC; it is disabled while
the host's session is running.

Similarly, `worktree.retarget` accepts project/thread IDs, an opaque worktree key, and an
expected catalog generation. It refreshes and revalidates present
nonprimary/nonbare membership and exclusive ownership before dispatching the
resolved metadata change. Neither operation accepts generic path or kind
authority.

`worktree.adopt` also requires `orchestration:operate`. Its public payload
contains an opaque catalog key, expected generation, project ID, command ID,
and ordinary thread defaults; it never accepts a checkout path. The handler
digests that decoded public payload before server resolution. An existing
receipt is checked before project/catalog lookup: an identical accepted retry
returns its durable result, while reuse of the command ID with any different
public field returns `command-conflict` without resolving or exposing a path.
The final resolved dispatch carries the same admission digest, so concurrent
preflight misses still conflict transactionally. The handler holds the same
stable project-then-physical-repository mutation locks. A stale
or non-authoritative generation forces one bounded refresh before the server
rechecks current registration, directory presence, nonprimary/nonbare
eligibility, canonical common-directory membership, and canonical thread
ownership. Present paths are canonicalized only after current Git membership
is proven. Adoption is read-only with respect to Git: it never creates or
repairs a worktree and never auto-runs a worktree-creation script.

After resolution, the server dispatches internal
`worktree.adopt-resolved` planning. The orchestration engine creates an
ordinary workspace thread, returns an existing active owner, or restores an
archived owner while updating the discovery baseline in the same
`persist_command` transaction. The public result is exactly the canonical
thread ID plus `created`, `existing`, or `restored`; replay of an accepted
command returns the original disposition from immutable result metadata on
the receipt-linked adoption event, without consulting a mutable thread
projection. Present but malformed metadata, or metadata inconsistent with the
transaction's immutable thread event, fails closed as an internal error. A
legacy receipt with no result metadata may recover `created` or `restored`
only from its matching immutable `thread.created` or `thread.unarchived`
event; a project-only legacy receipt cannot reconstruct `existing` from
current ownership and also fails closed. Canonical ownership compares one
server physical identity for create, metadata retarget, adoption, restart, and
replay. Present paths use filesystem canonicalization; a missing leaf uses its
canonical nearest existing ancestor plus normalized suffix. POSIX comparison
remains case-sensitive, while Windows drive and UNC keys normalize separators
and use native invariant uppercase mapping compatible with Windows ordinal
caseless identity. Symlink, macOS alias, lexical, non-ASCII special-fold, and
missing-leaf spellings therefore cannot create a second owner. Resolved
adoption and branch reconciliation command variants are rejected by
`orchestration.dispatchCommand` even though trusted server services may admit
them directly.

Worktree removal is a server-resolved three-method flow. The read-scoped
`worktree.getRemovalPlan` accepts only project and thread IDs and returns a
fresh catalog generation plus an opaque, versioned SHA-256 token. The token
length-frames the physical project, thread, repository identity, current
worktree key or missing-path identity, availability, dirty counts, target lock
state, and sorted normalized `(registration path, exact prune reason)` impact.
The operate-scoped `worktree.remove` accepts that token, generation, one of the
two explicit modes, and explicit dirty/prune confirmations; it never accepts a
path. Under the stable project-then-repository mutation locks, the server
re-resolves the persisted path, installs `Removing`, reruns Git preflight, and
rejects any token drift before mutation. Present deletion uses verified Git
removal and preserves the local branch. Missing cleanup uses the verified
target/prune owners; locked registrations and replacement directories fail
closed, while an attempted cleanup that fails may detach with a bounded
`failed` outcome. `worktree.removeFromBibCode` performs the same atomic detach
without requesting a Git mutation.

Planning and execution resolve the catalog's trusted repository anchor rather
than assuming the primary checkout is reachable. A pinned project may use the
primary, a present adopted sibling, or the lifetime common directory only when
the chosen anchor is not the target and resolves to the durable repository key.
After quiesce and while mutation locks are still owned, execution resolves the
anchor again and rechecks the pin immediately before Git. Missing primary,
anchor substitution, pin drift, or repository mismatch therefore cannot
transfer destructive authority.

After any successful Git decision, internal `worktree.detach-resolved` deletes
same-path panels, the canonical workspace thread, and its discovery baseline
entry in one orchestration transaction. Accepted-command result metadata makes
identical retries exact even after the thread projection is deleted; changed
payload reuse conflicts. A present Git mutation or absence verification
failure does not detach. The `worktreeCatalog` capability is advertised only
with the complete catalog handler set, scopes, and wire fixtures.

The durable detach transaction emits the same-path panel `thread.deleted`
events in stable order, the canonical `thread.deleted`, and one
`project.meta-updated` policy compaction. The receipt-linked immutable removal
result commits with those events. Adoption similarly commits its immutable
result, thread create/unarchive event when needed, and policy compaction in one
transaction. These event groups, rather than the current projection, are the
accepted replay proof.

Every command-ID reservation path first acquires the orchestration engine's
process-local command-admission claim. The engine keeps a weak, bounded registry
of per-ID gates, so exactly one live claimant may inspect or change that ID's
durable receipt or perform external preparation. Same-ID callers wait without
provider, attachment, Git, quiesce, or detach effects; after acquiring the claim
they re-read the receipt and replay, conflict, or resume it. Handing admitted
work to the engine worker transfers a shared claim that remains live after RPC
cancellation and is released only after terminal persistence or exact owned
reservation cleanup. Command claims are acquired before project/catalog and
workspace-admission locks. They are intentionally process-local: a restarted
engine has a fresh registry and may resume durable `reserved` or `prepared`
receipts.

Catalog mutations execute in a runtime-owned operation task. Client
`Interrupt`, socket closure, or request cancellation may win while command
admission, catalog refresh, or mutation-lock acquisition is still before the
engine-envelope handoff. Once the envelope is handed off, caller cancellation
only ends the wait: the server owner retains the command claim,
project/repository/physical-owner locks, removal reservation and cleanup slot,
`Removing` guard, quiesce lease, and any rollback responsibility until a
durable accepted/rejected terminal result exists. Runtime shutdown first stops
accepting these operations and drains their tasks, then shuts down catalog and
process owners. This is the lifecycle boundary tested by post-enqueue
WebSocket-interrupt and socket-close races.

The catalog-operation runtime has one named global bound of 64 in-flight
server-owned lifetimes. It performs non-waiting admission before spawning, so
there is no unbounded waiter queue. Saturation and closed shutdown admission are
typed `WorktreeOperationError` results (`operation-capacity` and
`operation-shutting-down`). Each accepted task owns its permit through the
terminal result; completion releases capacity and shutdown closes admission
before draining all accepted tasks.

The clone runtime (`apps/server/src/production/clone_operations.rs`, owned by
`GitVcsRpcServices`) serves `vcs.clone` and `sourceControl.cloneRepository`. It
keys one live clone per destination: the canonical parent folder plus the leaf
derived from `directoryName` or the URL. The leaf must be a single folder name:
the server refuses a `directoryName` that is a path, `.`, or `..`, and a URL that
yields no usable name (never echoing the URL) before admission, the disk check,
a cancel, or the reservation, so a destination key always names the folder the
kernel resolves. A request for the same URL joins the live clone and shares its
outcome; another URL is refused as `busy` at once, without naming the running
clone's URL. Errors follow each method's declared union. `vcs.clone` reports
the leaf refusal as a `GitCommandError` and runtime refusals (`busy`,
`capacity`, `shutting-down`, `not-in-progress`, `cancelled`) as
`GitCloneOperationError` reasons. `vcs.cancelClone` answers `{ cancelled }`,
or a `GitCommandError` for the leaf refusal or a parent folder it cannot
resolve; it has no runtime refusal. `sourceControl.cloneRepository` reports
every clone-runtime failure, the leaf refusal and a failed clone included, as a
`SourceControlRepositoryError` carrying the same detail. A new clone of the same
URL waits for a cancelled one's cleanup, then starts. Admission never waits: at
most 16 clones are live, and a full or closed runtime answers `capacity` or
`shutting-down`. Each clone owns a root cancellation token, a tracked task, and
a clone of its starter's admission permit, so the update drain names a detached
`vcs.clone` until Git has stopped and its cleanup has finished. Git runs in a
task of its own: the clone's task removes the folder it created after any
failure, cancellation, or panic of that transfer, and only then publishes the
outcome and frees its slot. A cancelled clone whose folder could not be removed
reports that folder, not a clean cancel. `attach: true` is join-only: it joins
a live clone, returns a failed or cancelled outcome retained for the same URL,
or runs the reuse check without reserving (the finished clone's path, the
incomplete-clone error, or `not-in-progress`). An attach that raced a new clone
admits again and joins it. Outcomes are retained for five minutes per
destination and URL and swept on every access. None is dropped early: once
live clones plus retained outcomes reach 256, a new clone is refused with
`capacity` until outcomes expire.
`vcs.cancelClone` takes the clone's own input, cancels a live clone of that
URL, and answers `{ cancelled }` after that clone's outcome is published:
`true` unless Git had already succeeded, and it never touches a finished clone.
A caller that leaves a waiting `vcs.clone` or `vcs.cancelClone` gets an
`Interrupt` exit, never a typed failure. Shutdown closes admission, cancels
every live clone, and drains beside the worktree-removal tasks, so Git stops
and each partial folder is removed before providers and terminals shut down.
Clients send `attach` and `detach` only when the server advertises
`vcsCloneReattach`: `CloneInput` accepts unknown fields, so an older server
would run an `attach` as a new clone. An outside agent's clone also meets the
agent clone policy first (see [Clone tools](#clone-tools)).

With that claim held, an already-accepted retry is replayed first. Every new
removal must then acquire one finite runtime-cleanup lifetime slot before receipt
reservation, `Removing`, quiesce, Git, or detach; saturation returns the retryable
`cleanup-capacity` failure with no removal mutation. The slot follows the request
through foreground cleanup, queued retry, retry backoff, cancellation, or
shutdown. Once admitted, removal atomically inserts an immutable generic command
receipt in `reserved` state. A different payload or project for that command ID
conflicts even when requests hold different physical-repository locks. Generic
commands finalize receipts with compare-and-set semantics: an intervening
removal reservation/preparation cannot be overwritten, and project creation
reserves its identity before directory or Git initialization. After the fresh
plan token and mode-specific preflight pass, the receipt advances to `prepared`
and is re-proved immediately before Git; successful detach upgrades it to
`accepted` in the same transaction as the events. After a live predecessor has
released its claim, matching `reserved` work is safely re-preflighted, while
matching `prepared` work may infer a prior verified Git success only when the
exact target is now missing and unregistered. This makes a crash between Git and
detach resumable without allowing an unvalidated request to claim success.

RPC preparation that can change an external provider or publish attachment
files follows the same durable arbitration rule. A model-changing
`thread.meta.update` reserves the exact command aggregate and canonical payload
digest before calling the provider. A turn start reserves that identity before
attachment publication, provider identity lookup, or delivery-route freezing.
An attachment sent by id without its bytes is accepted only when an accepted
command already attached that id in the same thread, the stored file's size
equals the request's claimed `sizeBytes`, and, when a digest was recorded for
that id, the file still matches it; the attachment cap and each id's shape are
checked before that lookup, and any other id is refused as `InvalidRequest`
before anything persists.
An accepted replay performs none of those effects; a concurrent matching caller
waits for the live claim and then replays without repeating preparation. A
matching reserved receipt is restart-resumable, while a changed payload conflicts
before external work.
Provider failure leaves the matching metadata reservation resumable. Turn
failures before worker enqueue release only the exact matching reserved receipt,
and a failed or canceled worker command performs the same conditional release,
so it cannot delete a replacement, accepted, or rejected receipt. Attachment
publication remains rollback-owned until the command, references, and provider
outbox commit atomically; startup scavenges a final file left by a process crash
after reservation and publication but before that transaction.

### Attachment staging

Servers with `capabilities.attachmentStaging` accept chat attachments through
`uploads.begin`, `uploads.append`, `uploads.get`, and `uploads.cancel`. These
unary RPCs use the existing WebSocket framing and authorization;
all four require `orchestration:operate`. Attachments travel as several
acknowledged requests, each carrying at most 1 MiB of canonical base64-decoded
bytes. The client normally keeps at most two smaller chunks outstanding.
Each append acknowledges only bytes written and flushed to disk. A completing
append requires a verified SHA-256 supplied either at begin or completion.
Zero-byte uploads finalize with a digest at begin or an empty append.

The Rust server owns one registry shared by upload handlers and durable turn
admission. Ownership follows the authenticated session across reconnects.
Unknown, expired, and foreign upload IDs return the same `UploadError` with
`reason: "not_found"`; cancellation of inaccessible IDs returns an empty success.
There are at most 16 open stages per owner, 10 MiB per stage, and 256 MiB of
declared staging bytes across the server. Partial and complete unbound stages
expire after ten idle minutes; begin, acknowledged append, and get refresh
activity. An operation may keep completed stages alive with get while uploading
other attachments. A minute sweeper and admission-time expiry release quotas.
Server startup removes only owned UUID upload leaves in `attachment-uploads/`;
durable attachments remain in `attachments/`. Shutdown closes staging admission,
joins admitted writers and the sweeper, and removes remaining stages.

A turn names `uploadId` instead of `dataUrl`. The staged branch runs before
attachment-by-ID reuse, rejects both byte sources and duplicate upload IDs, and
checks owner, completion, name, type, MIME, size, and verified content digest.
It holds the upload's write guard while publishing a final attachment through a
hard link or bounded copy. Only finals created by that batch are rollback-owned;
identical existing files are adopted. Failed durable admission removes owned
finals and retains completed stages for retry. The durable commit consumes the
bound stages and quotas, leaving only attachment metadata in events and the
provider delivery outbox. Direct and queued turns share this transaction.
Accepted command replays skip staging preparation. Legacy clients and servers
continue using inline data URLs when the capability is absent.

Canonical workspace ownership is protected by a server-owned global fence keyed
by physical host identity. Present paths canonicalize through the filesystem;
missing leaves resolve the nearest existing ancestor and append their normalized
suffix. The same key strategy covers Git/catalog joins, owner create/delete/
retarget/adopt/detach, availability, project-root mutations, removal, and
cross-project cleanup. Windows drive and UNC keys use native invariant
uppercase mapping compatible with Windows ordinal caseless identity; POSIX keys
remain case-sensitive. Mutations acquire deterministically
ordered keys before worker enqueue. Generic public creation cannot nominate a
kind or path; trusted resolved commands still acquire every affected physical
owner key. Removal discovers a server-owned candidate key, acquires it, reruns
the authoritative unique-owner preflight, and retains the lease through verified
Git and detach publication. A mutation that waited behind a committed owner
change re-resolves the current old/new keys before reacquiring the fence. A
committed removal invalidates the stale waiter instead of allowing it to publish
ownership, and detach retains the transaction-time ownership check as a defense.

Every healthy authoritative catalog publication also compares active adopted
worktrees with durable thread branch metadata. A change dispatches one
idempotent `thread.meta-updated` command whose ID contains the thread ID plus a
versioned hash of the observed branch and HEAD, never a path. Unchanged healthy
observations emit nothing, and refreshing/degraded retained snapshots never
reconcile branch state.

The production runtime owns one catalog service built from the same Git
repository and orchestration repositories used by Git/VCS and project state.
After its Git rollback identity and durable owner receipt settle, successful
dedicated managed creation records the exact server-created physical path for
bounded suppression and invalidates the shared repository fingerprint plus its
project catalog. Retarget invalidates after its durable receipt, and dedicated
verified Git removal invalidates the fingerprint and every matching live view
of the durably pinned repository after terminal settlement. The public raw-path
`vcs.removeWorktree` method is not registered,
typed, scoped, or bridged; the same is true of raw `vcs.createWorktree`. The
only rollback removal is a private server call
for the exact just-created registered checkout when managed owner persistence
fails. Pin mismatches and unverifiable identities fail observation closed.
Observation failure never changes a successful Git response into a failure.
Server-owned destructive Git primitives re-read repository inventory before
and after mutation and never accept a client path as authority. Repository-wide
stale-registration cleanup binds confirmation to a versioned digest of every
sorted normalized registration path and its exact dry-run prune reason; either
kind of drift fails closed before mutation. Runtime shutdown permanently
closes the service under one lifecycle-registration mutex before draining
pollers, queued mutation refreshes, repository-observation leaders, scans, and
eviction work. Every spawned task registers an abort handle under that mutex
and removes it through a completion guard, so shutdown can abort and wait for
the bounded active set, and a final release racing the terminal transition
cannot register post-drain eviction. Ordinary view detach still permits an
aliased subscribed view to keep an exact-anchor repository observation alive;
terminal shutdown aborts and joins every such leader. Task registration takes
entry state before the short-lived lifecycle mutex. Shutdown holds the
lifecycle mutex only long enough to mark terminal and copy abort handles, then
releases it before acquiring the main registry, entry, or repository locks.
Observation result publication takes the lifecycle mutex before repository
state and skips publication after terminal transition. Later subscribe,
refresh, invalidation, and release paths cannot restart the service.

### Terminal image paste

Servers with `capabilities.terminalImagePaste` accept
`terminal.stageImagePaste { uploadId, name, mimeType, sizeBytes }`, which needs
`terminal:operate`; the upload before it needs `orchestration:operate`, which
every issued scope bundle that grants `terminal:operate` includes. A terminal program reads its own host's clipboard, never the
client's, so the web terminal turns an image-only paste (no `text/plain`) into a
staged upload and asks the server for a file the program can open. The upload
uses the `chat-attachment` target with type `image`, so it shares the staging
limits, ownership, and expiry above. The server binds the completed upload,
accepts only PNG, JPEG, GIF, and WebP, copies it to
`terminal-pastes/<uuid>.<ext>` under the state directory, retires the stage, and
returns the absolute path. The client sends that path as terminal input,
escaped for the server platform (backslashes on POSIX, quotes on Windows) when
it contains other characters, and wrapped in bracketed-paste markers when the
program enabled them. The paste
reserves its place in the terminal's persistent input queue, so input typed
during the upload waits behind the path within the 1 MiB pending limit, and a
terminal restart drops both. The terminal shows the upload with a Cancel
action, which releases the held input. A result for an earlier terminal process is dropped, a failed commit
releases its stage, and closing the viewport aborts the upload. Codex and Claude Code
attach an image from a pasted path. Copies are not tied to threads: each paste
removes files in `terminal-pastes/` older than 24 hours. Against a server
without the capability, the terminal reports that image paste needs a newer
server instead of sending an empty paste.

### Missing-workspace runtime guard

The production runtime owns one `WorkspaceAvailabilityRegistry` and injects
that same instance into the catalog, orchestration, terminal, Git/VCS, and
workspace/file/search/review RPC owners. The registry is the server-side source
of truth for whether an adopted workspace may begin new path-dependent work.
It indexes both the durable thread ID and the workspace's physical identity.
Present paths canonicalize through the filesystem; missing paths resolve their
nearest existing ancestor and retain a normalized missing suffix. Path guards
therefore cover the workspace root and descendants across present and missing
symlink/macOS/lexical aliases. The public failure is the structured
`WorkspaceUnavailableError`, including the thread ID, last-known path, and
catalog availability.
If physical identity resolution returns anything other than `NotFound`, the
registry returns typed `WorkspaceIdentityError` and aborts guard admission,
loss/removal installation, recovery, or snapshot reconciliation without
changing existing authority. Only a genuinely missing suffix is resolved
through its nearest existing ancestor.

Only a healthy authoritative catalog snapshot may change this state. Catalog
reconciliation synchronously closes every superseded terminal-signal gate, then
drains already-owned permits asynchronously without retaining availability,
catalog-entry, or catalog-registry locks. The refresh fence is revalidated after
that drain. While the catalog publication lock is held again, reconciliation
commits the guard change before the new snapshot becomes visible or a
runtime-loss callback can run. Bootstrap follows the same close, unlocked
drain, and commit-before-publication order. Degraded scans retain the prior
state and perform no teardown. Loss work is admitted once per `(threadId,
generation, availability)` transition. Exact recovery clears the guard only
when the same physical path is present again in the same physical repository;
an active removal guard takes precedence over catalog loss and recovery.

Missing-path identity also collapses duplicate separators plus lexical `.` and
`..` components without escaping POSIX roots, Windows drive roots, or UNC share
roots; Windows comparison uses native invariant uppercase mapping compatible
with ordinal caseless comparison rather than ASCII or Unicode lowercase.
Public work admission takes a path-scoped lease after resolving the durable
thread projection. This includes panel threads that do not appear in the
workspace catalog: their persisted worktree path, or their project root when
they have no override, is authoritative. File, browse, search, asset, transfer,
review, and filesystem-mutation handlers retain that lease for the entire
operation, not just an entry-point check. Mutations acquire its finalization
permit before the filesystem/durable commit boundary. Turn and process handlers retain the
lease through durable command admission or external-process publication. An
ordered terminal input session retains the lease it took at
`terminal.beginInput` for its whole life, so its frames need no admission of
their own (see [Ordered terminal input](#ordered-terminal-input)). Guard
installation and lease admission are serialized, so loss either waits for work
owned by an earlier lease and finalization permit or rejects a later lease.
Lease drop, including cancellation and error unwinding, releases every
thread/path scope. Every lease also carries the exact loss error and a
cancellation token.
The turn RPC transfers its lease into the queued engine envelope, so client
disconnect only stops the caller wait: an already-admitted command retains its
existing durable-delivery semantics. Authoritative loss cancels that envelope
before persistence and the worker drops the lease only after it has produced
the dispatch result. The same envelope carries a generic commit fence into the
blocking SQLite worker for both accepted commands and persisted plan-error
rejections. Immediately before the real transaction commit, the worker takes
an owned finalization permit. Loss and removal serialize with that permit: if
loss wins, permit acquisition is rejected and dropping the transaction rolls
back its receipt, events, projections, attachment references, and provider
outbox; if commit finalization wins, guard publication waits until the local
commit has completed. Permit drop on success or error always wakes a waiting
loss transition. Gate rejection publishes the exact structured loss on the
admission while holding that same gate, before the SQLite worker can observe
rejection. The RPC therefore reports `WorkspaceUnavailableError` even when the
rejected database result is ready before cancellation notification. The fence
is persistence-generic; neither orchestration nor SQLite imports worktree
availability policy. Nested removal guards retain independent tokens;
arbitrary drop order cannot reveal a pending missing workspace before the last
removal completes, and removal cancels already-admitted matching work just like
authoritative loss.

Removal quiesce uses an exact identity minted by its `RemovalGuard`, not a
synthetic catalog-loss generation. Provider and terminal cleanup resolve
same-path aliases while projections still exist and run under the existing
five-second deadline, global concurrency cap, bounded reaper queue, and runtime
shutdown owner. A failed or timed-out attempt returns
`orphanCleanupPending: true` only after the reaper has retained a distinct
exact removal token and the resolved alias IDs. Durable detach commits that
lease so cleanup may finish after projections disappear; any preflight, Git,
or orchestration failure drops the lease, cancels the queued retry, and releases
its retained guard before it can affect a later session.

The retry supervisor admits removals through the finite lifetime slots described
above. Its nonblocking handoff can therefore contain no more removal jobs than
there are slot holders, including foreground, queued, active, and retry-backoff
work. A round-robin scheduler shares capacity among catalog-loss work, newly
queued removals, and retries. Failed and timed-out removal jobs retain their
exact `Removing` guard and slot, wait a cancellation-aware bounded backoff, and
re-resolve aliases on every attempt instead of hot-looping. The server seeds
retries with preflight-known aliases so same-project panels remain cleanable
after detach. Shutdown cancels and drops active, queued, and backoff work,
releasing both ownership and capacity.
Destructive removal resolution additionally spans live projects durably pinned
to the same repository identity and exact physical checkout path; unrelated
or unpinned repositories are excluded. A verified Git removal/cleanup
invalidates every live catalog view sharing the repository entry, whereas
detach-only and failed cleanup remain scoped to the initiating project.

The guard rejects a new turn before durable admission; terminal open, restart,
write, input begin, and restart-on-attach, and seals live input sessions;
client Git status and mutations; and project
file, search, mutation, editor, asset, and review operations. It intentionally
allows catalog refresh, conversation/history reads, non-restarting terminal
attach, terminal close, dedicated detach/removal, ordinary non-worktree thread
deletion, and direct internal cleanup Git operations. Generic deletion of an
adopted owner, and project deletion while any adopted owner remains, fails
closed. Guard checks occur before the affected owner starts durable or external
side effects, so a path disappearing between client resolution and handler
execution cannot fall through to a generic filesystem or process failure.

Provider delivery and restart reconciliation repeat the persisted thread/path
admission immediately before provider routing. This closes the gap between a
durable turn commit and asynchronous delivery. Git process boundaries likewise
hold a path lease through command execution or the lifetime of a long-lived
subscription. Loss cancels the operation child token and stream publication
returns the same structured unavailable error. Terminal process publication
checks its lease cancellation after spawn and again under the manager
publication lock; a PTY that finishes spawning after loss is killed by its
uncommitted-process owner and is never inserted as a live session.

Initial PTY spawn and prepared-command fallback both run on Tokio's blocking
pool. Unix PTY cleanup marks inherited descriptors close-on-exec, preserving
Rust's spawn-reporting socket until exec succeeds or reports an error. A failed
executable or interpreter launch cannot publish a successful PTY process.
The blocking task constructs the uncommitted-process guard before
returning its result; the join carries that guard until session supervision
takes ownership. The guard also retains the per-terminal operation lock, so
cancelling the caller cannot admit a same-key replacement before the late
process has been killed. Cancelling or dropping the async caller therefore kills
an unclaimed late process when the blocking result is discarded, including after
terminal-manager shutdown. The native PTY backend retains its process waiter,
which cleans up the process group or Windows Job and reaps the root independently
of the caller's async task. A started native spawn cannot be forcibly cancelled;
this ownership guarantee applies when that call returns, without blocking an
async runtime worker for its duration.

Runtime shutdown adds a separate per-runtime process-admission fence before
provider and terminal managers drain. A terminal spawned after that fence is
rejected as shut down and its uncommitted PTY owner kills and waits for the
process tree before the RPC completes. Registered terminal and provider roots
are captured by exact PID and creation time; residual cleanup follows only
their descendant closure and cannot signal children registered to a peer
runtime in the same application process.

Native PTY exit completion is retained even when no observer is subscribed.
A terminal that exits before manager subscription, or while close replaces the
supervisor's subscription with its cleanup subscription, still exposes its
completed reap result to the later subscriber. Closing that terminal does not
wait for a second exit notification or extend the cleanup deadline.

For each admitted loss transition, `WorktreeRuntime` resolves every live
ordinary or panel thread in the same persisted project whose physical path
matches the guarded physical workspace. It deduplicates those IDs, appends one
warning activity to the catalog owner with a deterministic transition-derived
ID, requests every affected provider session to stop, and quiesces every
affected terminal. Terminal quiesce
signals all processes before waiting and retains each session as an exited
snapshot with its bounded transcript; it does not use destructive terminal
close. Conversation and thread rows are likewise retained. A warning-write
failure is logged but cannot prevent process cleanup.

Provider cleanup captures the supervisor's exact active runtime identity only
while the loss transition remains current, then asks the supervisor to stop
that identity and settle the thread. The actor rechecks identity against its
current thread session; a live replacement is neither stopped nor settled.
When no live session remains and the projection is starting, connecting, or
running, it uses the shared restart reconciliation function at the loss time:
streaming assistant text is retained and settled, the active turn is cleared,
the turn ends as error, and the session reports `session_stopped` with
"Provider session stopped because its workspace became unavailable. Review
delivery status before continuing." A shutdown error does not skip settlement
after detach. Cleanup also requests settlement without a captured identity, so
a later attempt can retry a failed settlement. Ready projections are left alone;
removal cleanup retains its existing stop-only behavior. Accepted start publication remains owned by the supervisor's current driver
identity and delivery generation. A per-session publication fence captures the
terminal revision before native delivery and serializes both running writes
with the pump's complete core batches. Cancellation, closure or any terminal
observed since admission suppresses optimistic running publication without
changing Accepted or resending input, including unknown native turn IDs. A fresh
later admission uses the newer revision. Detach closes and drains admitted
submitted core writers before pump abort and runtime deletion; successful
restart uses the same drain and a fresh replacement fence after native shutdown.
Shutdown failure preserves the existing old-session behavior. Retry resolution repeats
capture only while its transition ownership is current, and recovery/newer-loss
cancellation still short-circuits the whole
attempt. Terminal cleanup applies the same transition-scoped pattern to every
session for the affected thread: it captures the exact session, generation, and
process only while the loss transition is current, then acquires a counted
terminal-signal permit owned by that exact guarded transition. Permit
acquisition revalidates the transition after capture and is the linearization
boundary with recovery or a newer loss. If invalidation wins, the stale cleanup
cannot signal; if cleanup wins, synchronous gate closure prevents later permits
while an asynchronous, lost-wake-safe drain waits for the already-owned permit
covering the terminal lifecycle-lock identity check and process signal.
Concurrent canonical and persisted-alias cleanup calls hold independent
permits, so the drain waits for every signal already authorized without parking
a Tokio worker. Cancellation keeps the old gate closed until those permits
drain, then reopens it only if the prepared catalog transition was not committed.
Registry invalidation never takes a terminal lock, and permit release never
re-enters the registry. A stale cleanup therefore skips both an unchanged
recovered session and a recovered replacement published under the same terminal
key. Exit finalization keeps its existing exact-generation check, so an older
process result cannot overwrite replacement history.

The single graceful cleanup deadline starts when loss quiescence begins and is
five seconds. Warning persistence and known canonical provider/terminal
cleanup start immediately, in parallel with persisted alias resolution. Any
resolved non-canonical aliases are cleaned under that same original deadline;
a stuck resolver therefore cannot delay cleanup of the known owner. Timeout or
cancellation drops an owned terminal-signal permit with the cleanup future, so
the signal gate adds no separate wait beyond the existing cleanup lifetime.
Active admissions are canceled rather than awaited without a bound.

Incomplete, failed, or panicked cleanup is marked as
`orphanCleanupPending` and handed to the runtime-owned reaper. Its queue and
active set are bounded to 64 jobs. One runtime-owned semaphore admits at most
16 cleanup attempts globally across overlapping catalog observers and reaper
work. Each reaper job owns exactly one independently five-second-bounded
attempt, including fresh alias resolution, and always releases its permit on
success, error, timeout, recovery, or shutdown. Failure retains the marker for
later explicit reconciliation; it does not loop and monopolize a permit. The
ownership is keyed to the exact transition. Exact recovery or a newer loss
transition cancels stale queued/active ownership before it can stop recovered
or newer sessions, including ownership retained after queue saturation. Only
confirmed provider-and-terminal success while ownership is still current
clears the marker. Saturation is logged without clearing the workspace guard
or orphan marker. `ProductionRuntime` shuts down the catalog observer first,
then cancels and drains the reaper's queued and active futures before stopping
provider and terminal owners.

## Provider turn flow

```mermaid
sequenceDiagram
  participant UI as Client runtime
  participant RPC as RpcRegistry
  participant Engine as OrchestrationEngine
  participant Delivery as TurnDeliveryService
  participant Provider as ProviderRuntimeSupervisor

  UI->>RPC: thread.turn.start
  RPC->>Engine: validate and admit command
  alt queued requested while session is running or starting
    Engine->>Engine: persist user message and queued/start outbox row
    Note over Engine,Delivery: queued rows create no turn or Working state
  else ordinary start
    Engine->>Delivery: pending/start delivery
    Delivery->>Provider: provider-native turn start
  end
  Engine-->>RPC: durable command result
  RPC-->>UI: typed Exit
  Engine-->>UI: subscribeThread / subscribeShell snapshots

  opt Steer queued head while running, with provider capability
    UI->>RPC: thread.turn.steer(messageId)
    RPC->>Engine: validate head and active turn
    Engine->>Delivery: pending/steer with expected turn ID
    Delivery->>Provider: ProviderDriver.steer
    alt provider acknowledges input
      Provider->>Engine: delivered with runtime turn ID
      Engine-->>UI: user message belongs to that turn
    else definite rejection or unavailable turn
      Provider->>Engine: return to queued/start with delivery.detail
    end
  end

  Provider->>Engine: canonical turn settle
  alt ready, unheld head, no pending approval/question or delivery
    Engine->>Delivery: wake after committed ready
    Delivery->>Engine: thread.turn.promote(oldest messageId)
    Engine->>Engine: stamp promotion time and persist pending/start
    Engine->>Delivery: one promoted turn
    Delivery->>Provider: provider-native turn start
  else interrupted or error
    Engine->>Engine: hold queued rows until explicit Send now
  end
  Engine-->>UI: durable turn, delivery and queue updates
```

Unary command acceptance is not a promise that an external provider process
will finish successfully. Provider delivery and completion are reflected by
subsequent durable orchestration events. Resync after reconnect is snapshot-first:
`subscribeShell` and `subscribeThread` send a whole snapshot. `subscribeThread` and
`subscribeShell` register their durable-event receiver before reading the
initial snapshot, so a commit concurrent with that read is queued and then
projected instead of being lost between snapshot and live delivery. Live
updates are coalesced: a thread stream re-reads its thread 100 ms after the
first of a burst of its events, and the shell stream re-reads the shell
500 ms after the first event of a burst. After its first snapshot the shell
stream sends only what changed (#223). Per subscription it keeps a keyed
64-bit fingerprint of each project and thread shell it last sent, never the
shell itself, and leaves `lastActivityAgeMs` out of it: that age grows on every
re-read. The client pins each received age to its own clock on receipt
(`lastActivityObservedAt`), since an unchanged thread is not sent again and its
age would otherwise be as old as the item that carried it. Each
re-read sends, in one chunk, `project-upserted` and `thread-upserted` for the
entries that changed or appeared, then `thread-removed` and `project-removed`
for those that left the live shell (deleted, archived, or in a deleted
project). A re-read that changes nothing sends nothing. The items take
consecutive sequences ending at the re-read shell's `snapshotSequence`, so the
client's reducer, which drops an item at or below the sequence it holds,
applies each item once, drops a redelivered one, and ends at the sequence a new
snapshot would carry. When a window had fewer events than items (an AI
Terminal's agent started working, which is no orchestration event), the
numbering continues past that sequence instead, always above what the client
holds, and each item past it carries the engine's sequence as
`engineSequence`. The client keeps that value beside its shell: the lifecycle
reconciler compares the archived snapshot's sequence with it, never with the
item sequence, and a resume sends it as `snapshotSequence`. The stream sends a
whole snapshot instead when its event receiver lagged. A failed re-read sends
nothing and keeps the stream open, because the client resubscribes only when
its session changes: the stream logs a warning, re-reads 2 s later whether or
not events arrive, and sends a whole snapshot once a read succeeds. A capped
stream keeps the ids it held across the failure, so that snapshot keeps them
too. Every
subscription, including each one after a reconnect, starts with a snapshot (or
`unchanged`, below), so a client cannot miss a delta between streams. Every
released client decodes and applies these items (the union and its reducer
predate them), so no input flag gates them; an older server keeps sending
snapshots.

**The finished-thread cap and shell resume** ([design](../plans/2026-11-02-shell-finished-thread-cap-design.md)).
A subscriber that sends `cap: { include? }` gets the kept set instead of every
thread: live threads (a starting or running session, a running latest turn, a
pending request, an unresolved delivery, an unsettled compaction, a queued
message), hosts of AI Terminals whose agent is working, blocked or waiting,
every `default` thread and every `workspace` thread with a worktree, the
client's `include` ids (at most 256: its routed thread, open chat panels'
hosts, pinned and unread threads), and of the rest the newest 25 across the
environment plus the newest 3 non-panel threads of each project, newest by
`COALESCE(latest_user_message_at, updated_at)` then `thread_id`. The cap is
applied in `load_capped_shell_snapshot_rows` before the per-thread reads, so a
left-out thread costs one row of the thread scan. The snapshot carries
`capped: true`, and each project shell `olderThreads { count, chats }`: its
left-out non-panel threads, and its left-out chat panels per checkout, grouped
as the left panel groups chats. The kept set is sticky within a subscription:
each re-read and each fallback snapshot keeps every thread the client holds, so
a thread never disappears for leaving the cap. A held or included thread keeps
its place in the newest-first ranking, so it never hands its slot to an older
thread and a re-read never widens the cap. Removals for left-out threads:
the stream collects the ids of the window's `thread.archived`,
`thread.deleted` and `thread.unarchived` events and, at the tick, sends
`thread-removed` for those that are not live-shell threads then (an archive
undone in the same window sends nothing). A removal only says "no longer in the
live shell": it never deletes client state.

`orchestration.listOlderThreads` pages left-out threads newest first with an
opaque keyset cursor (base64url JSON of a timestamp and an id): scope
`project` (its non-panel threads), `checkout` (its chat panels in one
checkout), `agents` (every left-out thread with a session, panels included),
or `search` (every unarchived thread whose title contains `query`,
case-insensitively and literally, kept or not; `query` is required). Without a
query the set is computed without `include`. `orchestration.getThreadShells`
returns the named threads, live or archived, and lists the ids that are
deleted or never existed as `missing`: the only evidence a capped shell's
client has that a thread is gone. Both are local reads registered with
`register_unary` and are not long-running.

A subscriber that sends `cap` or `resume` gets a `revision` on each snapshot
and on the last item of each delta chunk: a 128-bit digest of the held
fingerprints, ids and cap flag under keys secret to the server process. A
resubscribe with `resume: { revision, snapshotSequence }` is answered
`{ kind: "unchanged", snapshotSequence, revision, activityAges }` when the
fresh kept set has that revision and the server's sequence is at least the
client's; anything else gets a snapshot. `activityAges` re-ages each kept
thread's provider progress, which a cached shell cannot age itself; the client
pins those ages on receipt. A request with neither `cap` nor `resume`, as an
old client sends, gets today's full list without any of these fields.
A thread subscriber that sends
`patches: true` then receives a `patch` item against the snapshot it holds:
changed fields are replaced, removed fields listed, and each changed array
sends its new length and only the entries that differ, by index, so an
appended activity or a message updated in place costs one entry instead of
the whole thread. To compute the next patch the server keeps, per subscription,
a 64-bit fingerprint of each field of the snapshot it last sent and of each
array entry, never the thread itself: a held copy grew the server by about
twice the thread's content for as long as the thread stayed open (#101). The
client decodes only the changed fields with the thread's field
schemas, and `packages/contracts/fixtures/thread-stream/lifecycle.json` pins
that patches rebuild the server's snapshot exactly. Older clients omit
`patches` and keep receiving whole snapshots; older servers ignore it.
The thread stream sends at most the first 200 files of each checkpoint, in
their stored (path) order so patches do not churn, and the checkpoint's
`filesTotal` (#227): one formatter run or generated folder made every open of
its thread carry thousands of entries. The chat's changed-files section shows
the total and an "and N more files" row that opens the turn diff, which
`getTurnDiff` computes from the checkpoint refs with every file. The HTTP read
model keeps the full list and no total; an older server sends every file
without `filesTotal`, and an older client ignores the field.

The chat's changed-files folders start collapsed. Explicit **Expand all** choices
are stored per environment/thread and turn in `bibcode:ui-state:v1`;
**Collapse all** removes that preference, and legacy collapsed entries are
discarded on load. Per-folder overrides stay local to the mounted tree and
survive changed-file list updates and re-renders. A global expand/collapse
action resets them.

A resubscribe resumes instead of resending the thread
([design](../superpowers/specs/2026-10-17-thread-resubscribe-resume-design.md)).
For a `patches: true` subscriber, every `snapshot` and `patch` item carries a
`revision`: a 128-bit digest of the thread's held fingerprints, keyed by
random keys secret to the server process. The client records the revision of
the last item it applied in full and sends it on each resubscribe as
`resume: { revision, snapshotSequence }`. The server loads the thread as
before, and answers `{ kind: "unchanged", snapshotSequence, revision }` only
when the thread still has that revision and its sequence is at least the
client's. It then patches against that thread. The client caches the revision
with the thread, so this also holds for its first subscribe after a reload or
an app restart ([connection runtime](./connection-runtime.md)). Anything else gets the whole
snapshot: a change the client missed, a revision from before a restart (new
keys), one the server never produced, a sequence newer than the server's, or a
client that does not apply patches. The client clears its revision whenever it
changes the thread without one (an event item, deletion), so it never resumes
from a thread it does not hold. Older clients send no `resume` and older
servers ignore it and send no `revision`, so either side alone keeps today's
full snapshot. `packages/contracts/fixtures/thread-stream/resume.json` pins the
items; revisions in it are placeholders, because they mean nothing to another
process.

A subscriber that sends `history: {}` opens a **history window** (#226,
[design](../plans/2026-11-01-thread-history-window-design.md)): the first item
holds recent history under a byte budget, and older rows load in pages. The
four history arrays (messages, activities, reasoning, proposed plans) are cut by
the key `K = (createdAt, kindRank, id)`, the timeline's order across kinds. A
window has a fixed floor `{ K | ALL, openedAt, epoch }`, and a row is in it when
`K >= floor.K`, when its `written_sequence` is greater than `openedAt` (it was
written after the window opened), or when it is live: a streaming message or
reasoning row, or a message whose delivery is `queued`, `pending`, `sending`,
`uncertain` or `failed`. Every projector write to a history row sets
`written_sequence` to the sequence of the event it projects, so it never
repeats and a projection rebuild gives the same values; a rowid would do
neither. A row stops being live only through a write, so rows only ever enter a
window: index patches stay exact and nothing outside the window is sent as a
removal. The server chooses a fresh floor by serializing the fixed parts first
(the shell, live rows, carried rows and the turn index) and then walking the
other rows newest first by `K` until 1 MiB of JSON, 500 rows or 10 user
messages, always taking the newest row. The floor is the oldest whole turn
reached, the oldest row taken inside one oversized turn, or `ALL` when the walk
reaches the oldest row. The thread then has `history: { floor, hasOlder,
olderRows, carried }`; `floor` is opaque base64url JSON of ids, timestamps and
sequences.

State a window may not hold travels in `history.carried`, selected by the same
rules the web's readers use: every `*.requested` activity of a request still
open (a pending approval in `projection_pending_approvals`, or a user-input
request `open_user_input_requests_sql` lists, of any turn or none), the
context-window and MCP status rows `deriveLatestContextWindowSnapshot` and
`deriveMcpStatusSnapshot` would select (the newest valid one in canonical
activity order, per provider instance for MCP), the newest proposed plan, the
newest of the latest turn, and any plan a `running` turn names as its source.
`packages/contracts/fixtures/thread-stream/carried-status.json` runs the Rust
selector and the web readers on the same cases. Every checkpoint is sent, but
one whose turn has no row in the window comes with `files: []` and its
`filesTotal`: the turn index. A resubscribe echoes `history.floor`; the server
keeps that floor when its epoch is the thread's and the whole value it admits
is at most 4 MiB, and opens a fresh window otherwise. The revision covers the
window value, so a resubscribe at the current revision with its floor still
answers `unchanged`.

`orchestration.getThreadHistoryPage { threadId, cursor }` (orchestration read
scope; a local database read, so not in the profiler's `is_long_running`)
returns the rows below the cursor that its window does not hold
(`written_sequence <= openedAt` and not live), newest first, at most 75 rows or
512 KiB but always one, the checkpoints of their turns with their files, the
next `cursor` (`null` when nothing is older) and `olderRows`. The first cursor
is the window's floor. A revert is the only deletion of settled rows: the
`thread.reverted` projection sets `projection_threads.history_epoch` to its
event sequence. Every re-read compares that epoch with the window's and
re-windows with a snapshot when it moved, a revert lost to `Lagged` included;
a resubscribe with an older floor gets a fresh window, and a page whose cursor
carries an older epoch fails with `OrchestrationThreadHistoryStaleError`. A
malformed cursor or an unreadable thread fails with
`OrchestrationGetThreadHistoryPageError`, logged with the method, the thread id
and the reason only. Without `history` the stream is byte-identical to a whole
thread, and an older server ignores the field and sends one.
`packages/contracts/fixtures/thread-stream/window.json` pins the windowed
snapshot, a patch, every page, a stale page and the whole thread the client
merges them back into.

A thread stream ends with its first error, such as `Thread … was not found`
for a missing or deleted thread, whose targeted load reads none of its rows.
The client retries a failed `subscribeThread` or `subscribeActivity` with
backoff starting at 250 ms, doubling to a 30 s cap, and resetting after the
stream stays up for 30 s: a thread can appear just after its view subscribes,
while a view of a deleted thread retried every 250 ms for as long as it stayed
mounted (#113).
The client's thread detail projection keeps every object of a new snapshot or patch
that equals what it already shows, and remembers which source object resolved
to which shown one so later patches compare only what they changed. An array
entry with an `id` is compared with the shown entry of that `id`, not the one at
its position: messages are ordered by delivery and time, so a turn added while
the client was away can land before messages it already shows. A resync
snapshot therefore does not hand the UI a second copy of an unchanged thread;
each copy used to stay pinned by memoized render closures (#96, #134). Memoized
callbacks recreated at different renders also pin each other's older renders,
so ChatView and ChatComposer route such handlers through
`apps/web/src/hooks/useLatestHandler.ts` (one identity, the latest committed
handler, called only after commit). An operation that awaits resolves where its
error is shown before its first await, so a thread or environment switch cannot
redirect it (#198, #204). Beside
the shown copy, the thread state holds only the latest received snapshot,
whatever the number of reconnects. The sidebar's thread prewarmer still reads
the raw thread state, so its React state keeps one earlier snapshot of each
prewarmed thread: three copies in steady state, not two (follow-up filed
separately).
Every shell snapshot, live or from `orchestration.getArchivedShellSnapshot`,
is read in one SQLite job: projects, the undeleted live or archived threads
whose project row exists, and per thread only its session, latest turn, the
messages tied for its newest user and assistant message, and, while the latest
turn runs, the tool activities tied for that turn's newest. A thread snapshot
reads that one thread's rows. Neither reads the rest of the store, so their
cost follows the threads shown and the thread opened rather than the whole
message and activity history; their wire output equals what the full-store
load produces, and only the HTTP read model below loads the whole store. A
thread's activities are read in the order of their
`(thread_id, sequence, created_at, activity_id)` index, so the listing needs
no temporary sort that would spill large payloads to a temporary file.

The shell carries what the left panel's agent status reads (#187):

- **`hasPendingApprovals`** comes from `projection_pending_approvals`.
- **`hasPendingUserInput`** is the thread's count of open blocking questions. A question
  is open while the newest record for its request is the ask itself, or a
  refused answer that the provider did not call stale. That rule is shared via
  `open_user_input_requests_sql` (all open questions, used for expiry on stop,
  session-end, and startup recovery) and `open_blocking_user_input_requests_sql`
  (excluding non-blocking `isBlocking: false` asks such as Codex async
  clarifying questions, used for `pending_user_input_count`, `hasPendingUserInput`,
  and queued-turn promotion so a running turn with an optional question stays in
  `Working` and remains steerable).
  The count is recomputed only when a request's state changes, not on every
  thread event. `thread.user-input.respond` carries an optional backward-compatible
  `disposition` (`"answered" | "skipped" | "cancelled"`, defaulting to `"answered"`
  for older answers-only callers such as MCP `answer_question`). Providers map
  skip/cancel outcomes explicitly (Antigravity ACP `elicitation/create` form mode
  maps answers to `action: "accept"` with schema-coerced `content`, empty skips to
  `action: "decline"`, and cancels to `action: "cancel"`; Cursor `outcome: "skipped"`,
  OpenCode v1 `POST /question/{id}/reject` and v2 session-scoped
  `DELETE /api/session/{sid}/form/{id}`, empty entries for Claude/Codex/Grok) and
  persist self-sufficient `user-input.resolved` receipt metadata (`answers`,
  `disposition`, and compact `questions` summaries) so windowed history reloads
  render receipts even when `user-input.requested` is on an older unloaded page.
  Codex `serverRequest/resolved`, Codex `turn/completed`, and Antigravity turn
  completion/cancellation emit `user-input.expired` for unsettled prompts so
  non-blocking and interrupted questions clear cleanly.
- **`lastActivityAt`** is the time of the thread's latest provider progress:
  either an event the engine attributes to the provider, or a session update to
  `starting` or `running`. Titles, modes, archiving and BiBCode's own
  settlements (a refused answer's `*.respond.failed` included) never move it,
  and it never moves backwards. Migration 057 seeds it from each thread's latest
  provider event.
- **`lastActivityAgeMs`** is how old `lastActivityAt` was on the server's clock
  when the shell item carrying it was built. The client ages a Working status
  from its own receipt of that value, recorded when the item arrives rather than
  when a row first renders, so it never compares clocks with the server.

Requests also settle without an answer:

- A stale or unknown `provider.approval.respond.failed` resolves its approval.
  A request expires only on evidence that nobody can answer it. Each expiry is an
  `approval.expired` or `user-input.expired` activity for every request still
  open, payload `{ requestId, reason, sessionStatus? }`:

- **The user stops it.** A turn interrupt or a `thread.session.stop` expires
  the thread's open requests in the same commit (`reason: "stopped"`), for
  every provider. One rule guards a late Stop: an interrupt is stale when it
  names a turn and the session's active turn is a different one. A stale
  interrupt expires no request, holds no queue, does not ask a running
  compaction to stop, and is not routed to the provider supervisor, whose
  driver would otherwise stop the turn running now. The engine reads the
  active turn inside the interrupt's own transaction and returns its decision
  to the RPC layer with the dispatch result; the supervisor, which reads the
  session later, never judges it again, and a live interrupt always reaches
  the driver. Any
  other interrupt, one naming the active turn, one sent while no turn is
  active, or one naming no turn, expires every open request on the thread,
  whatever turn a request was recorded under: a Codex child agent asks under
  its own turn, and OpenCode keeps the turn of a request asked before a resume.
- **An in-process provider's session ends.** A `thread.session-set` to
  `error`, `interrupted`, `stopped` or `idle` that moves a Codex or Claude
  session out of `running` or `starting` (read in the same transaction)
  expires them (`reason: "session-ended"`): those asks end with the session.
  At startup, after abandoned sessions are reconciled, requests still open on
  such threads whose session is not live expire the same way
  (`sessionStatus: "settled"`). That pass runs once before provider sessions
  start. Each selected request gets a fresh command and activity identity:
  provider request IDs can repeat across threads or later processes, while
  committed expiries leave no open request for the next startup to select.
- **OpenCode no longer lists it.** OpenCode's server outlives a BiBCode session
  and a BiBCode restart, so its session ending proves nothing and the startup
  pass skips it (`EXTERNALLY_RESUMABLE_PROVIDERS`). On resume, a completed read
  of its pending lists (both OpenCode 1 lists, or every OpenCode 2 list in the
  session tree) reports `requests.listed`; each open request it does not list
  expires (`reason: "provider-unlisted"`). A read that failed, or a tree read cut
  short, reports nothing, and the requests stay open.
- A session that settles `ready` keeps its open requests, and a session settling
  again or a launch's `ready` expires nothing.
- An expired request reopens if the provider asks it again, which OpenCode does
  for the asks it recovers on resume. `request_is_recorded` treats an expired
  request as not recorded, so the recovered ask is shown.

Queue consequence: an open request holds queued follow-ups until it is answered
or expires, exactly as before #187; an expiry wakes the delivery service.

A resumed OpenCode session may hold an ask BiBCode never recorded, which it shows
only after its first read of the pending lists since subscribing. Until that
read finishes, the engine holds the thread's automatic queue promotion
(`AskRecoveryHold`, held by the session). The read reports
`requests.recovery-read` after showing what it found, completed or failed, which
releases the hold; so does the session ending. A failed read releases the queue
with today's behavior, and so does a subscription OpenCode has not confirmed
(`server.connected`) 15 seconds after the stream opened (logged). A recovered
ask whose projection fails is projected again, in order, with a bounded backoff;
until it is recorded the read does not release the hold, and if it never is the
queue stays held until the session ends. Every completed read, the resume's,
the first after subscribing and each retry, reports `requests.listed`. An
OpenCode 2 subagent list answered without its `data` array, or listing a child
without a valid id, leaves the tree read incomplete.
`orchestration.replayEvents` with `paged: true` returns about 1 MiB pages
`{ events, exhausted }`, keeping at least one event when any remain. Replay
resumes from the last applied `sequence` with no server state; the cursor is
scoped to the environment and storage instance. An array answer from an old
server is one exhausted page.
`orchestration.replayEvents` refuses a negative `fromSequenceExclusive` with
`InvalidRequest`, as the contract's non-negative integer requires.

The `subscribeShell` thread-shell contract has an additive optional
`conversationPreview` field with `prompt`, `tool`, and `assistantMessage`
members capped at 200, 160, and 320 characters respectively. The server trims
the values and truncates them at character boundaries; `tool` is populated only
while the latest turn is running. The field is omitted when there is no preview
content, and older servers omit it.

A turn whose delivery was refused, or whose fate the provider never confirmed,
is reported in the open thread by the delivery notice and, independently, as an
unresolved-delivery field on the thread shell. `OrchestrationEngine` derives that
field from the durable outbox inside the same transaction that commits the
delivery transition, so it is atomic with the transition and is recomputed —
and therefore cleared — by every later transition to pending, delivered or
dismissed. Deriving it keeps the projection owner unchanged: no delivery
component writes the provider session, and the field never alters session
`status`, provider identity, runtime mode, the active turn, or any turn row.

A launch refused because the selected model or session does not accept the
turn's own options fails the delivery once, because the unchanged durable
payload would be refused on every attempt. Its failed delivery carries the
optional reason `modelSelectionRefused`, also used when a frozen turn's model
or options are refused before delivery. A launch refused because the provider
itself cannot be driven, such as an unsupported version, or because its
executable is missing (`ProviderRuntimeError::MissingExecutable`), fails the
delivery once without a reason; a retry after the setting is fixed, or once the
executable exists at the same path, launches normally (a retry keeps the
turn's original route). Other launch failures, such as another spawn error,
stay definitely not sent and retry with backoff: 50 ms, doubling to a 30-second
cap per delivery (a one-second cap retried a provider that could not start
every second). A retry that fails again with the same detail returns the
delivery to exactly what the thread already shows, so it records the attempt
but appends no `thread.turn-delivery-updated` event. A provider that asks to
send the message later (OpenCode answering 408 or 429) leaves it definitely not
sent too; its next attempt waits for the backoff and for any `Retry-After` it
named, capped at 30 seconds. The delivery detail is what the turn shows, so every one is plain text from a single
formatter that names the provider by its instance label, never by a driver id:
the refusal itself, such as "Fast Mode is not supported by the selected model.
Choose another option for this model.";
for a spawn failure, that the provider could not start and why; for an uncertain
delivery, that the Claude instance never confirmed a written message, or that
BiBCode can't check after a restart whether a provider without exact
reconciliation received it. Error text, logs and runtime rows keep the internal
detail.

### Durable message queue

The server owns the queue through durable outbox rows and projected user
messages. Delivery metadata includes state `queued`, optional `mode` (`start`
or `steer`, absent means `start`), and optional `held`. Turn-start commands accept an
optional boolean `queued`; steer and promote commands address an existing
message by `threadId` and `messageId`. Promote is available to both client and
internal callers. Delivery resolution recognizes `cancel`. Provider snapshots
may advertise `supportsTurnSteer`; omission does not advertise support.

The client runtime exposes steer/promote commands through the existing typed
RPC and serial per-thread command scheduler. A `thread.turn-steer-requested`
event marks the existing message's delivery pending with mode `steer` without
changing the session or latest turn. Delivery updates replace delivery data,
apply optional `held`/`mode` payload overrides, bind an optional `turnId`, and
remove the addressed message when `withdrawn` is true. Missing messages are
not recreated by these updates.

The web composer requests queued admission while a turn is running, the
session is starting, an earlier non-queued start delivery remains pending or
sending, or the snapshot's `compaction` is set (see
[Context-limit recovery](#context-limit-recovery)), and it offers Stop while a
compaction is unsettled. It decides this before the local dispatch/busy guard and creates no
new local dispatch or optimistic message for the enqueue. The request-in-flight,
provider-conflict, workspace, and environment guards still apply.
Cards derive from the thread snapshot in its durable FIFO order, after the
working indicator; queued messages and pending/sending steers are excluded from
normal message rows and busy delivery state. Once delivered, a steered user
message belongs to its attributed turn, including that turn's fold.

Only the head can steer, using the bound provider instance's advertised
capability. Held heads and non-running sessions offer Send now; it waits for
running/starting sessions and pending approvals/questions to clear. Cancel
withdraws through the existing command and restores text to the cancelling
client's current draft. A session-local file cache holds only locally enqueued
Files; missing files and attachment-limit overflow are reported. Stop cancels
and restores queued messages head to tail before interrupting, continuing past
individual cancellation failures. Failed queue actions remain visible on the
card. The composer consumes the configured steer shortcut before submit,
menu selection, or Shift+Enter newline handling.

Queue admission and delivery are owned by the Rust server. Admission resolves
`queued: true` against the projected session: running or starting retains the
flag and persists a queued outbox row; other states rewrite it to false and use
normal pending delivery. While a compaction of the thread is unsettled,
admission treats the thread as running and queues every start, also one sent
without `queued` (an older client), so nothing is admitted ahead of the copy a
recovery sends. The engine checks this again on its sequential worker, in the
admission's own command, because a recovery can begin between the RPC's check
and admission: a start admitted then becomes queued (outbox row, message and
stored payload) with no turn-start event or pending marker. The original
request digest still owns command replay.
Admission stores the model selection even when the request omitted it, together
with the turn's modes and provider route. Queued admission records the user
message and complete delivery metadata without a turn-start event, pending turn,
or session-status change.

The outbox persists `queued`, delivery `mode`, and `held` alongside the original
command receipt and payload. The message projection stores delivery state, mode
and hold metadata for snapshots and event replay; it is a view of the outbox,
which remains the queue's source of truth.

The outbox's nullable `failure_reason` and the message projection's nullable
`delivery_reason` carry a state-scoped typed reason: `modelSelectionRefused` only
for a failed delivery, and `startedNewConversation` only for a delivered retry.
The engine writes the reason with the state and delivery event in one
transaction; `thread.turn-delivery-updated` projects its nested `delivery.reason`
into messages and snapshots. Retry and dismiss clear failed-delivery reasons;
delivered rows remain terminal. Every later
delivery update replaces the projected reason, clearing it when absent. Event
replay restores the reason. Old rows and events have no reason, and contracts
decode unknown reason values as an absent key. Delivery events and projected
messages also carry the delivery's `providerInstanceId`, from the outbox's
`provider_instance_id` through the nullable `delivery_provider_instance_id`
projection column into snapshots. The projection keeps it once set; old rows
and events lack it.

The web decides which deliveries wait behind an unresolved one by comparing
message `createdAt`, relying on the outbox `created_at` equalling the admitted
message's `createdAt`; only promotion restamps the message, later.

This W1 order proxy has a blind spot when the failed head was itself promoted:
its message `createdAt` is the promotion time, while its outbox row retains the
enqueue time. A pending start admitted between those times sits behind it in
outbox order, but `waitsBehind` returns false, so that row shows no waiting line.
Conversely, a promoted pending row whose enqueue time is older than the head's
can show a transient false waiting line until it is claimed. Both errors are
permissive or transient; the outbox remains authoritative for delivery order.

The delivery worker examines the oldest queued row per thread before filling
its available slots. Queue FIFO uses the original command receipt's durable
result sequence, so equal client timestamps or clock skew cannot reorder
admitted messages. Thread snapshots retain that same order for queued messages;
clients rendering queue cards preserve it instead of sorting their timestamps.

Automatic promotion requires an unheld head, a ready session, no pending/sending
delivery, no running projected turn, no pending approval or user-input
request, no [checkpoint revert](#checkpoint-revert) of the thread in
flight, and no unsettled `thread_compactions` row (`requested`, `running` or
`unresolved`, checked in SQL); the delivery worker also claims nothing for such
a thread. The gate reads approvals and the latest durable user-input activity
for each request, rather than the thread summary's input counter. A running
turn placeholder continues to block the next promotion after provider acceptance
releases the worker slot, until the provider's running and ready cycle settles
that turn. An unbound placeholder for a delivery dismissed while pending or
failed does not block promotion; resolution metadata records that prior state
so a rejected head can be dismissed without stranding its tail. Dismissal of
sending or uncertain work does not prove the provider received nothing, so
those placeholders and bound running turns continue to block automatic
promotion. OpenCode, whose session status can be read, releases a placeholder
dismissed while uncertain once it shows the session idle: the delivery worker
asks on every pass (a ready session update wakes it) and, while OpenCode
reports the session busy, again after a backoff of up to 10 seconds. A session
whose status cannot be read keeps the placeholder, and a manual send still
clears it. Other providers keep the rule unchanged. An archived `panel` thread (a closed chat panel) never promotes
automatically, and delivery neither selects nor claims its pending rows, so
neither its queue nor a prompt sent just before closing starts work after its
tab closed; unarchiving it resumes both. A delivery claimed before the panel
closed is refused at the provider supervisor before any driver I/O and returns
to pending, and accepting `thread.archive` for a panel interrupts its provider
session on the server, so closing a panel stops its work without relying on the
client's view of the session. Explicit Send now remains available under its client gate,
except while a compaction of the thread is unsettled: promotion of any kind is
refused then, because a promoted start would sit ahead of a recovery's copy
with a marker of its own.

Pending start deliveries from older clients also wait while the session is
running or starting; the SQLite claim repeats this check so a stale worker read
cannot claim through it.

`ThreadTurnPromote` reconstructs the normal turn-start event from the stored
payload, clears that row's hold, and moves it to pending in the same transaction
as the start/delivery events and projections. It rechecks eligibility inside
that transaction. Server-originated promotions use the existing `server:`
command-id convention and require the automatic gate. Client **Send now** may
promote the head when the session is neither running nor starting and no
pending/sending row exists, including a held head. It clears only that hold.
The delivery service registers its existing `Arc<Notify>` with the engine;
after committed ready, steer, promote, resolve, unarchive, and relevant
request-resolution commands, the engine wakes the worker without retaining the
service itself.
The event's `createdAt` is the promote command's time. Its message projector
stamps the addressed user message's `created_at` and `updated_at` to that time
in the same transaction, so the promoted prompt appears after the preceding
turn's later reply. Replay and the client reducer apply that event time as well.
Still-queued rows retain their enqueue timestamps and durable receipt FIFO;
steering emits no turn-start event and preserves the message's enqueue time.

Interrupt requests and error/interrupted session updates atomically hold every
queued row and emit a complete delivery update per message. A later ready event preserves
those holds. A provider that has not settled the turn 10 seconds after Stop is
retired by the provider supervisor and projected `interrupted`, so a hung
provider cannot keep the session `running`
([providers](./providers.md#failure-attribution)); a Claude write without a replay
60 seconds after it was written settles as an uncertain delivery instead of
holding its delivery slot. Cancelling accepts only queued rows: the row becomes dismissed,
the delivery event carries `withdrawn: true`, and its projector deletes only
the addressed message. The row and original payload remain durable, while
same-command replay remains idempotent. Queued rows never enter crash
reconciliation or provider claiming; restart preserves their queued state and
payload until an eligible promotion or explicit user action. Before delivery
starts, startup reconciles abandoned live runtime rows and every projected
session still starting, connecting, or running without a live runtime row,
including sessions whose row graceful shutdown left `suspended` (the row keeps its
resume cursor). It settles the abandoned turn's
streaming assistant messages, clears the active turn, and projects the existing
restart error as `session_stopped`. That error settlement holds queued messages
for explicit **Send now** and releases the pending-start claim gate. Completed
reconciliation does not dispatch again on a later startup; ready/idle/stopped
projections without live runtimes retain their existing state. After those loops,
every started turn still running is failed the same way with the session-stopped error
("Provider session ended when BiBCode stopped. Review delivery status before continuing."),
which covers a turn cut off before its send was accepted while its session read ready; the
runtime row is left alone, so a suspended session still resumes. Assistant replies left streaming
are settled last, so an abandoned turn fails before its reply settles instead of completing.
Queued messages that never started are untouched
(`reconcile_abandoned_provider_sessions`).

A deleted thread (including every thread of a deleted project) can never accept
a session projection, so its work is terminal rather than retryable. Each
delivery-worker pass dismisses every `pending` row whose thread is deleted,
with a plain detail, before any claim, bootstrap, or provider launch; this also
settles rows stranded by an earlier retry loop. Other states are untouched.
Startup reconciliation skips a deleted thread and drops any runtime row a late
delivery left behind, so it does not warn and retry on every start.

Workspace-loss settlement uses the same error rule: every queued row is held,
and pending or sending steer rows latch the hold. The queued head shows
**Waiting for you**; **Send now** works once no running or starting session
exists and the workspace admits work again. Settlement wakes the delivery
worker to re-examine pending, non-queued starts. A refusal before provider routing
is definitely not sent and may retry with backoff. Loss after routing has begun
is uncertain: cancelling the route cannot undo a possible provider write. That
message stays behind the existing explicit uncertain-retry confirmation, even
after the workspace returns. While the workspace is
unavailable, admission refuses and delivery retries with backoff; after recovery,
the existing provider-loss relaunch starts a replacement session. A retry bound
to the stopped session's native identity recovers when its exact provider/instance
runtime is absent or has no resume cursor. A guarded update clears only that
sending start's native identity at its current attempt, retaining the command
receipt, FIFO position, payload, model/options and delivery key. It refuses changed
delivery ownership or newly restored/conflicting runtime identity; another native
session's cursor remains a rejection. The retry starts without resume, freezes to
the new native session, and immediate acceptance records `startedNewConversation`
with the delivered state. A retry that resumes its frozen session but finds the
provider no longer has it (the driver starts a different conversation) recovers
the same way inside `launch_session`: before the new cursor is saved, the saved
cursor is cleared and the same guarded update releases the start, so the retry is
delivered once in the new conversation instead of failing its identity check; a
crash between those steps leaves a cursorless runtime the next retry recovers
from. Reconciliation launches never release a frozen start. A restart
reconciliation whose launch finds the frozen conversation gone starts nothing:
it shuts the replacement down, keeps the saved cursor and the frozen row, and
settles the row uncertain because whether the lost conversation received it is
unknowable, so a later restart reaches the same answer. An explicit Retry then
releases it into a new conversation as above. The new conversation receives the thread's earlier
messages ([context handoff](./providers.md#resume-failures-and-context-handoff)),
and the user message shows "Sent in a new conversation with a summary of earlier
messages." in muted status text. A
still-resumable frozen session resumes normally without that notice. Automatic
reconciliation never unfreezes ambiguous work. Nonaccepted fresh attempts keep
their existing outcomes and no notice; the fact is not retained for a later
accepted attempt. Unfrozen fresh starts remain outside this recovery policy. The
settled turn retains its partial assistant text and ends as error.

`ThreadTurnSteer` validates the queued head, a running session with an active
turn, and the driver-owned steering capability (for Antigravity, admission also
requires that no pending approval/question is open and that the running start
delivery has already received its first update, while provider inventory
advertises `supportsTurnSteer` for Antigravity only when `agy >= 1.5.0` and the
runtime enforces the same version floor). It atomically moves the row to
pending/steer, clears its hold, and emits
`thread.turn-steer-requested { turnId }` plus a complete nested delivery update.
It creates no turn-start event or pending turn and never changes session state.
The requested turn ID remains durable in that event; delivery rechecks it against
the active session instead of retargeting a newer turn.

The existing provider supervisor preserves frozen route/session identity and
per-thread serialization while dispatching `ProviderDriver::steer`. It does not
reconfigure or launch a replacement runtime for steering. Acceptance sets the
message's `turn_id` through delivery-updated `turnId`; it does not restore running
state if the turn settled while acknowledgement was in flight. A stale/settled
turn or definite rejection atomically returns the row to queued/start, resets
attempts, retains the reason in `delivery.detail`, and wakes normal promotion. Other outcomes retain
the existing retry/uncertain behavior. A target lookup failure after claim is
known not sent and returns to pending, so transient database failures cannot
strand a newly claimed steer in sending.

Interrupt, error and provider-reported interrupted updates also latch the hold
on pending/sending steer rows. Their delivery updates retain the actual state;
if steering is then rejected, the requeued message stays held even after ready.
Recovery applies each driver's existing crash truth table to steer rows. Codex
reconciles the same delivery key and uses the requested turn event for attribution
when acceptance was lost; Claude sending rows become uncertain.

### Assistant message identity

Provider assistant text preserves a native runtime `itemId` when the provider
exposes one. The server converts it to a thread-namespaced orchestration
message ID before persistence. Assistant text whose provider event carries no
message identity uses one deterministic assistant message per thread turn.
Provider reasoning never takes this path: it is its own entity (see
[Provider reasoning](#provider-reasoning)), so a reasoning delta without an item
id cannot become a second assistant message of the turn.

Terminal turn projection completes every existing streaming assistant message
for that thread and turn and never creates an empty assistant message. The
client therefore receives the same message boundaries from live events and
reloaded SQLite projections; Markdown rendering does not infer or repair
provider message boundaries. A live completion that no longer owns a matching
streaming assistant row is accepted idempotently without appending an event, so
a projector rewind cannot reinterpret that no-op with historical upsert
semantics. Genuine historical message events retain their established replay
behavior.

The turn's final assistant pointer follows durable message chronology, ordered
by message creation time and then message ID. A delayed completion for an older
assistant item therefore cannot replace a later answer, including when provider
events share a timestamp. Startup reconciliation and an unexpected provider
event-stream end settle the exact abandoned turn's existing assistant rows;
they retain provider failure and session error state without inserting fallback
text. This terminal settlement performs one thread-scoped read and no per-delta
database work. If both live settlement attempts fail after an unexpected stream
end, the durable error runtime retains thread-scoped recovery ownership: the
next startup settles the exact stored message and turn identities without
rewriting the original provider or session error.

### Provider reasoning

Claude thinking and Codex reasoning summaries reach the chat as reasoning
entries, never as assistant text. Provider adapters emit `content.delta` with
`streamKind` `reasoning_text` (Claude) or `reasoning_summary_text` (Codex) and
an `item.completed` with `itemType: "reasoning"`; Codex's completion carries the
whole summary, joined by blank lines, which is authoritative over what streamed.
Raw Codex reasoning and Claude's redacted, omitted (empty) or subagent thinking
produce no entry.

- **Identity:** `reasoning:{thread}:item:{itemId}`, or
  `reasoning:{thread}:turn:{turn}` when the event has no item. Claude's item is
  `{messageId}:{blockIndex}`, one entry per thinking block.
- **Coalescing:** the provider event pump buffers each entry and writes it at most
  once per 250 ms window (`thread.reasoning.delta`), so an entry whose deltas
  span D writes at most D / 250 ms + 1 streaming rows instead of one per delta.
  Only the entry's own completion, its turn's `turn.completed` and the pump's end
  write early. The first write keeps the time the first delta was buffered, so a
  thought sorts before the tool call that followed it. An entry stops at 32 KiB,
  cut at a UTF-8 boundary and ending with `…`; completion text is cut the same way.
  Text that fits is kept whole: a window's write holds back the bytes the `…`
  would need until a later delta shows whether the entry is cut.
- **Persistence:** `thread.reasoning.delta` and `thread.reasoning.complete` become
  `thread.reasoning-sent` events, projected by the message projector into
  `projection_thread_reasoning` (migration 55) by the assistant-message rule: a
  streaming write appends, a completion with text replaces the text and creates
  a missing entry, and a completion without text only settles a streaming entry.
  A text-less completion with no streaming entry appends no event. A revert drops
  the reasoning of reverted turns, and a message-projection rebuild rebuilds it.
- **Settlement:** a turn's completion and its interrupt deadline settle that
  turn's streaming entries. When a session ends, every entry still streaming on
  its thread settles, whatever its turn: at the pump's end of stream, after
  `detach_session` reaps an aborted pump (`stop_session`, idle suspension,
  shutdown), and once at startup over the reasoning table itself, before any
  session starts.
- **Wire:** the `orchestration.subscribeThread` snapshot carries a `reasoning`
  array and patches diff it like any other array; clients that do not know the
  field drop it, and a thread from an older server decodes to `[]`. Reasoning
  never enters messages, the context handoff, the turn's assistant pointer or
  checkpoints, and its text reaches no log, trace or profiler record.

### Context-window usage flow

Provider-native usage data is normalized in the server runtime as canonical
`thread.token-usage.updated`. `ProviderRuntimeSupervisor` maps that canonical
event to an informational `context-window.updated` thread activity, which the
`OrchestrationEngine` appends through the same durable event and typed
subscription path as other provider activity.

The append-only event log preserves every accepted context activity for audit
and replay. Durable projections and client snapshots retain only the latest
valid context-window activity for each turn, so a newer valid reading replaces
the prior valid reading for that turn. A malformed row cannot evict a valid row,
and reverting a turn removes only that turn's projected usage; neither behavior
creates a separate usage cache.

### Context-limit recovery

One server path compacts a conversation for three triggers: **Compact
conversation** (`thread.compact`, `trigger: manual`), automatic recovery of a
context-limit failure (`contextRecovery`), and the guard before a delivery
(`guard`). The table `thread_compactions` is the source of truth for an
unsettled compaction, as the outbox is for the queue: each row records the
provider instance, kind and conversation it compacts (the resume cursor's
session or thread id), its state (`requested`, `running` and `unresolved` are
unsettled; then `completed`, `failed` or `interrupted`), `stop_requested`, the
tagged turn, and for recovery the failed message (unique) or for the guard the
guarded delivery (unique). Events `thread.compact-requested` and
`thread.compacted` project the snapshot's `compaction` field
(`{ trigger, state, failedMessageId? }`) while one is unsettled; a thread has at
most one. A compaction is not a delivery: it has no outbox row and no user
message, so it never becomes "Delivery uncertain".

**Effect.** `thread.compact-requested` wakes the orchestration effects, which
run the compaction off the sequential worker with the thread's turns reserved,
like a checkpoint revert. The effect reopens a suspended session (recovery and
the guard with the delivery's frozen launch, a manual compaction with the
thread's saved runtime; never a new conversation), moves the row from
`requested` to `running` with a conditional update so a Stop that came first
wins, checks that the live session has the recorded instance and conversation
(otherwise it settles `failed`, "The thread's provider or conversation changed,
so it wasn't compacted."), and calls the driver's `compact` (see
[Providers](./providers.md#conversation-compaction)). `NotStarted` settles
`failed`; `Unknown` marks the row `unresolved`, with no retry. A request the
driver has not answered within 60 seconds (or whose session ends meanwhile)
counts as `Unknown`, so a provider that never answers cannot hold the thread.
The event pump reports the tagged turn's start and end to the effect; once the
turn is known, a Stop asked for before it existed interrupts it. Every bound
counts from the request. The bound is 15 minutes: then the effect interrupts
the turn and, if that is not confirmed within 30 seconds, stops the session it
captured (`stop_session_if_current`); an `Unknown` request whose turn does not
start within 60 seconds is ended the same way, and settles `failed` with
"BiBCode couldn't confirm whether the conversation was compacted." Settlement
(`thread.compaction.settle`, internal) runs in one transaction and wakes
delivery.

While a compaction is unsettled, a pending start's marker (a guarded message
that waits, unsent, behind it) is neither bound nor deleted by an untagged
running session update either, such as a turn the provider starts on its own:
no turn can be that message's until the claim takes it.

**Recovery.** A failed `turn.completed` passes its context-limit facts on the
internal `thread.session.set` as `contextLimit`. In that transaction the engine
starts a recovery only when every rule holds: the class is `context_limit`,
`beforeOutput` is true and `compactable` is not false; the turn was started by
a delivered start of a user message that is not itself a copy, has no
recovery row and no failed or stopped guard; the provider supports compaction;
the latest context-window reading tagged with the failed delivery's instance
and conversation says `compactsAutomatically: true` (an untagged reading never
matches, and a reading of a Claude instance whose environment sets
`DISABLE_AUTO_COMPACT` or `DISABLE_COMPACT` is tagged `false`); and nothing else of the thread is unsettled, pending or sending
(a steer written during the failing turn is input the provider reads next), and
the thread is neither deleted nor an archived panel. An eligible failure
projects the session `error` with `lastErrorClass: context_limit` and the text
"The context window is full. Compacting the conversation, then sending your
message again.", does **not** hold the queue (its rows follow the message that
is sent again), and inserts a `requested` row. Otherwise nothing changes from
an ordinary failure, and a copy that fails at the limit again says the
conversation was already compacted once.

On `completed` (with no Stop requested) the settlement admits a copy of the
failed message as a pending start: command id
`server:context-resend:<failedMessageId>`, message id `resend:<failedMessageId>`,
the original's stored payload, frozen route and conversation, its attachment
references recorded under the copy's command, a new delivery key, and
`resendOf` on the message (`projection_thread_messages.resend_of_message_id`).
Its own `thread.turn-start-requested` stamps it after the compaction turn, and
it is the thread's only pending start, so it is delivered first and queued
rows follow it. On `failed` the session reads `error` with
`lastErrorClass: context_limit` and the compaction's failure, and the queue is
held. On `interrupted` (Stop, before or during the compaction, even if it then
completed) no copy is sent, `lastError` returns to the context-limit text so
the manual action returns, and the queue is held.

**Guard.** Before claiming a pending start, the delivery worker reads the
latest context-window reading of the delivery's frozen instance and the
conversation it will continue. When the provider reports `autoCompactTokens`
and `compactsAutomatically: true` and `usedTokens >= autoCompactTokens - 0.05 *
maxTokens`, it dispatches `thread.compact` with the delivery's command id
(command id `server:context-guard:<deliveryCommandId>`, one per delivery), sets
the delivery's detail to "Waiting for the conversation to be compacted.", and
skips the claim. It skips a thread whose last completed compaction no ordinary
turn has followed, because that reading predates it. `completed` or `failed`
delivers the message; a failed guard makes it ineligible for recovery.
`interrupted` moves it from `pending` to `failed` (a server-only transition)
with "Not sent: you stopped the conversation compaction. Retry sends it.";
Retry sends it without compacting again. Providers that do not report where
they compact are not guarded.

**Stop.** `thread.turn.interrupt` is admitted without a running turn. In its
transaction a `requested` row settles `interrupted` (nothing was sent); a
`running` or `unresolved` row gets `stop_requested`, the runtime interrupts its
turn, and the row settles `interrupted` when that turn or its session ends. A
stale interrupt, one naming a turn other than the session's active turn, does
neither.

**Restart.** Startup reconciliation, which treats every provider session as
ended when BiBCode stopped, settles every unsettled row `interrupted` before
delivery starts: a recovery sends no copy and holds the queue, leaving the
original's error and the manual action; a guard fails its message with
"BiBCode restarted before the conversation was compacted. Retry sends it."
Shutdown abandons a running compaction like a revert waiter; it stops with the
orchestration effects, before the Profiler's teardown.

### Checkpoint revert

`thread.checkpoint.revert` is accepted at once; the orchestration effect does
the work. A provider cannot undo a rewind, so the effect orders the steps to
keep a failure from leaving the files and the conversation out of step:

1. It checks that no checkpoint hold stands on the thread, that the workspace
   is a Git repository, and that the target checkpoint is `ready` and its ref
   resolves (turn 0: ref 0, or `HEAD`). A `ready` turn without a diff
   (`diffAvailable: false`) is a target like any other. While a hold stands
   (a stale turn's expiry is still writing its record) the revert is refused:
   "The last turn's checkpoint is still being recorded. Try the revert again
   in a moment." Every record of a turn lands before its hold is released, so
   none can bring back a row the revert deletes. A turn whose checkpoint was
   not captured (`missing`) or was given up (`error`) is refused: "Turn n has
   no captured checkpoint (its capture failed or timed out), so the thread
   cannot be reverted to it."
2. It asks the provider to drop the newer turns. If the session was suspended
   while idle, the supervisor first reopens it with the launch a new message
   would use: the thread's provider, modes and saved resume cursor. One case
   differs: a conversation the provider no longer has fails the revert instead
   of starting a new conversation, because a new one has nothing to rewind.
   For the same reason, a thread with no saved conversation for its provider
   fails without starting a session.
   After the rewind, the session idles again under the normal deadline. A
   provider that refuses, or a session that cannot be reopened, fails the
   revert here, and nothing changes.
3. It restores the files from the checkpoint ref, deletes the newer checkpoint
   refs, and dispatches `thread.revert.complete`.

Only Codex and OpenCode can rewind a conversation. This is the driver-owned
`supportsConversationRewind` capability (see
[Providers](./providers.md)), so the supervisor never asks Claude, Cursor or
Grok to rewind. For them, step 2 reports `FilesOnly`. The effect then restores
the files and keeps the thread's messages, checkpoints and turn count, because
the provider keeps its conversation. It adds an informational
`checkpoint.revert.files-only` activity that says the conversation was not
rewound.

The effect also refuses a revert while the thread's session holds a turn,
whichever client asked for it: it is `running` or `starting`, or it still names
an active turn. This is the same test idle suspension uses for a busy session.
A running turn would write over the restored files, or the rewind would cut it
off. The supervisor likewise refuses, before it rewinds or reports files only,
while the live session still runs background work that keeps idle suspension
away: a Claude background task, or a subagent or work item Activity shows
running, reported within the last 30 minutes. The session reads idle then, but
its process would write over the restored files. Work BiBCode cannot see does
not block a revert.

A revert and the thread's turn deliveries exclude each other. The revert
reserves the thread on `OrchestrationEngine` before its busy check and releases
it once the revert is recorded or has failed; a delivery holds the same
reservation from just before its claim until the provider has the turn. A
revert therefore waits for a delivery already in flight, and then usually
refuses its running turn. No turn starts from its busy check until it ends,
whichever client sent the message, and also when a session the revert reopened
reads `ready`. Delivery skips the reserved thread instead of claiming its
messages or promoting its queue automatically, so a message sent or queued
meanwhile keeps its place and is delivered after the revert, in queue order;
the release wakes delivery. A client's **Send now** still moves the queue head
to pending, where it waits the same way.
The slow part of a revert does not hold the effects worker, which serves every
thread. The worker parks the reverting thread, and a waiter does the
preparation off the worker: it takes the reservation, which can wait for a
delivery in flight, then runs step 1 and the busy check, which only read the
checkout. If the provider can rewind, it then reopens a session that was
suspended while idle, which can be a cold start. Meanwhile the thread's later
effects, such as a turn baseline, queue behind the revert in event order, and
other threads' checkpoint work goes on. Once the preparation is done, the
worker runs the rewind and the restore, then the queued effects. Every effect
that writes still runs on the worker one at a time, so checkpoint work on a
checkout that sibling threads share never overlaps. Reverts of one checkout
(chats without a worktree of their own share the project's) also restore in
the order they were requested. The worker fixes each file restore's place by
its checkout key (see [Shared checkouts](#shared-checkouts)) when it receives
the request, before any preparation, and that includes a revert that queues
behind the same thread's earlier revert. A waiter starts its preparation only
once the checkout's previous restore has finished, so a later revert cannot
restore first and then be undone by the earlier one's restore and clean; the
preparation of one checkout's restores is therefore serial. Reverts of
different checkouts do not wait for each other, and at most four are prepared
at once. A revert past that bound still parks: its waiter takes the thread's
reservation first and only then waits for a free slot, so a message sent after
the revert is not delivered ahead of it.
The worker never prepares a revert itself. A parked thread holds at most 64 events; past that the worker
waits for the thread's revert, as it did before parking.
The reservation is in memory only. That is enough because a revert never
outlives its process: the effects worker does not replay a revert requested
before a restart.

Once the provider has rewound, the revert must be recorded, or a retry would
rewind the provider again. Shutdown therefore waits for step 3 instead of
interrupting it, and a restore that fails is still recorded: the work log
then says the conversation was rewound but the files were not restored. Every
failure is a `checkpoint.revert.failed` activity.

#### Shared checkouts

Several threads can work in one checkout: a thread's panels and side chats,
other threads on the project root, and threads of a project registered on a
subdirectory of the same worktree. A file restore (any revert that runs
`restore_checkpoint`, a `FilesOnly` provider's included) would overwrite their
work, so it is guarded (#279).

- **Checkout key.** `git rev-parse --show-toplevel` in the thread's stored
  directory, passed through `canonical_worktree_path_key`. It is resolved fresh
  every time, never cached: a nested repository removed later changes it while no
  stored path changes. Linked worktrees keep their own keys. The key orders the
  checkout's restores and names its gate.
- **Siblings.** Every other non-deleted thread, in any project, whose stored
  directory lies inside the checkout's top level and resolves to the same key. A
  candidate whose directory is gone or that Git cannot resolve refuses the
  restore ("BiBCode can't tell whether ... works in this checkout"). A thread
  that never started a provider session and has no turn (such as a project's
  untouched default thread) cannot have written a file: it does not make the
  checkout shared, is not suspended and needs no token, but the restore still
  holds it, so its first message waits.
- **Gate.** `OrchestrationEngine` keeps one in-memory read/write lock per key.
  Each turn delivery and compaction holds it shared, after its thread
  reservation, from before its claim until the provider has the turn. A file
  restore holds it exclusively from its planning until the revert is recorded,
  after waiting for the checkout's previous restore. The exclusive wait is capped
  at 15 s; on timeout the restore is refused with nothing changed ("Another chat
  in this checkout is starting a turn") and its place in line is given up.
  Delivery and queue promotion skip a thread a restore holds, and the restore's
  end wakes delivery, so a message sent meanwhile is delivered after it.
- **Writing siblings refuse the restore.** A sibling refuses it while its session
  holds a turn, its delivery or compaction is admitted (under any key, so one
  keyed before a repository change still counts), its provider session is
  launching, or its last turn's checkpoint is still being recorded. The
  supervisor adds: background work reported recently, work BiBCode cannot see
  (Cursor, Grok, or Chat Activity off), an OpenCode instance with a
  `serverUrl`, live or suspended, because BiBCode cannot prove an external
  server quiet, and a suspended session whose provider instance no longer
  resolves (it may have named such a server). The refusal names the
  `exclusiveServer` setting below.
- **Marked external OpenCode servers (#326).** An OpenCode instance with a
  `serverUrl` and `exclusiveServer` on ("Only BiBCode uses this server") is
  judged as a managed sibling: its live session must be idle and is suspended.
  The person's statement that nothing else starts work on that server is the
  guarantee. BiBCode then probes the server (`provider/opencode/quiet.rs`),
  which is best-effort detection: `GET /api/info` (OpenCode 1 refuses), the
  event stream opened before any read, the sibling's session tree from its
  persisted resume cursor, `/api/session/active`, the tree's background jobs,
  each tree session's inbox, forms, `time.busy` after `time.idle` and active
  schedules (the schedules-disabled `ForbiddenError` counts as none), and the
  checkout location's running shells and PTYs. Anything it cannot read refuses.
  One 10 s budget covers every probe of one restore. The probe returns a fence
  that rides with the plan and closes when the revert ends, on success and on
  every refusal. The fence trips on a start event (`session.execution.started`,
  `inbox.enqueued`, `synthetic`, `shell.started`, `revert.staged`) for a tree
  session, or for any session located in the checkout or with no location,
  except the reverting thread's own `session.revert.*` on the same server. A
  second `server.connected`, a stream that ends, 20 s without a byte, or a
  changed server `pid` also trip it. Step 7 checks the fence instead of probing
  again; a trip refuses with nothing changed. A trip after the provider rewind
  skips the Git restore and ends through the unrestored completion; a trip
  during the restore adds a `checkpoint.revert.sibling-started` warning. The
  preview leaves a marked sibling out of `writingSiblings`.
- **Quiet siblings.** Under the gate the restore marks every sibling, then the
  supervisor suspends each live, idle sibling session through the idle
  suspension path. `launch_session`, where every provider driver is created,
  refuses a marked thread ("Another chat in this checkout is restoring files"),
  so no delivery, compaction, rewind or reconciliation reopens it. One engine
  mutex covers the marks, launches in progress and admitted turns: a launch or
  admission either registers before the marks and the restore refuses, or comes
  after and is refused. The restoring thread's own reopen is not held.
- **Checked again.** On the worker, immediately before the irreversible rewind,
  the restore repeats the sibling checks (a fenced sibling's fence is checked,
  not probed again) and recomputes the checkout's current
  tree; a change refuses it ("Files in this checkout changed after you
  confirmed").
- **Turn 0.** The `HEAD` fallback for a missing ref 0 is refused when siblings
  exist, because `clean -fd` would discard their uncommitted work. A project's
  default thread lives on its root, but while it never started it does not
  count.

The warning reads only evidence no sibling action removes: Git, through one
temporary index as a capture uses, and the append-only event log.
`orchestration.previewCheckpointRevert` returns the files the restore changes
(the target versus the current tree of every tracked and untracked,
non-ignored file), the files changed since the thread's last checkpoint, the
sibling turns between the target and that checkpoint
(`thread.turn-diff-completed` and running `thread.session-set` events of
every thread with the key, deleted ones included), the writing siblings, the
conversation-rewind support and `siblingChangesToken`: the SHA-256 of the
target commit, the current tree id and the sorted event ids. A full revert on a
shared checkout proceeds only when its token matches the one recomputed under
the gate. A request without a token (an older client) proceeds only when no
outside change exists. Otherwise the refusal carries the new token in its
activity payload. The preview is advisory, runs Git, and is in
`is_long_running`. It needs `orchestration:operate`, as a revert does: its
`git add` into a temporary index runs the repository's clean filters, which can
run commands on the host.

#### Conversation-only rewind

`thread.checkpoint.revert` with `mode: "conversationOnly"` (default `full`;
older events decode as `full`) rewinds the provider, deletes the newer
checkpoint refs and dispatches `thread.revert.complete`, plus an info activity
`checkpoint.revert.conversation-only`. It never runs `restore`, `clean` or
`reset`, takes only the thread reservation (no gate, no place in the checkout's
order) and runs while siblings are busy. It needs a rewind that keeps files
(`rewind_keeps_files`): Codex and OpenCode 2 do, OpenCode 1's
`/session/{id}/revert` restores files, and Claude, Cursor and Grok cannot
rewind. The supervisor answers from the live session after the preparation
reopened it, and a refusal comes before any rewind request. A newer client
offers it only when the environment reports `conversationOnlyRewind`. Side
chats stay refused in both modes.

## Outside-agent thread tools

The tools an outside agent calls on `/mcp` (#139) run inside the server. They live
in families under `mcp::tools` (`threads`, `previews`, and one per later slice), each
registered by one line in `mcp::control::FAMILIES`; a tool's `ToolSpec` names its
principal kind, scope, RPC methods, capability set and hints, and lookup is by kind
and name, so a client tool may share a provider tool's name. They reach the same
handlers the UI uses through `RpcRegistry::invoke_local`, which checks the method's
declared scope on the caller's session, takes its maintenance admission and runs the
registered handler with its timing; `thread.turn.start` therefore goes through the
durable ingress, workspace admission and receipt replay exactly as a WebSocket
request does. Stream-only methods (`gitManager.runOperation`,
`git.runStackedAction`) go through `RpcRegistry::invoke_local_stream`, which runs
the same checks and drains the stream to its schema's terminal event: `finished` or
`action_finished` is success, `failed`, `action_failed` or an error chunk is a typed
failure, and a stream that closes first (or is cancelled, or passes its budget) is
`McpStreamEndedError`.

| Tool                        | Maps to                                                                               | Scope   |
| --------------------------- | ------------------------------------------------------------------------------------- | ------- |
| `list_projects_and_threads` | the `subscribeShell` builder, threads and projects each paged by offset               | read    |
| `list_providers_and_models` | `server.getConfig` providers and session defaults                                     | read    |
| `start_thread`              | `thread.turn.start` with `bootstrap.createThread`; attachments staged first           | operate |
| `send_message`              | `thread.turn.start` with `queued: true`, then `thread.turn.steer` for `mode: "steer"` | operate |
| `wait_for_thread`           | engine events and one targeted read                                                   | read    |
| `read_thread`               | one keyset page of `projection_thread_messages` with `LIMIT`, texts cut in SQL        | read    |
| `list_pending_requests`     | open questions and pending approvals, read directly                                   | read    |
| `answer_question`           | `thread.user-input.respond`; an approval id is refused (`McpRequestKindError`)        | operate |
| `answer_approval`           | `thread.approval.respond`; a question id is refused (`McpRequestKindError`)           | operate |
| `revert_thread_to_turn`     | `thread.checkpoint.revert`, then the effects worker's outcome event                   | operate |
| `interrupt_turn`            | `thread.turn.interrupt` for the running turn; nothing when no turn runs               | operate |
| `get_turn_diff`             | `orchestration.getTurnDiff`, paged by file and offset                                 | read    |
| `git_status`                | `vcs.refreshStatus` on the thread's folder                                            | read    |

- **Retries.** With a `clientRequestId`, the first call stores the commands it built
  in `mcp_tool_requests` (`INSERT OR IGNORE`, keyed by request scope and id, with the
  argument digest). Every call with that key dispatches the stored payloads, so
  command admission replays them by receipt state; other arguments under the same
  key get `idempotency_conflict`. Rows older than 24 h are pruned on insert. The scope
  (`ClientPrincipal::request_scope`, computed once in `McpControl::authenticate` from the
  cached session record) is the session's named client id (`bibcode mcp --client`,
  #280), else `CLI · bibcode thread` for that CLI's credentials, else the session. Every
  run of a named client or of the CLI mints its own credential, so they share one scope.
  Stored requests, recorded outcomes, the claim map and the activity log's retry check all
  key on it; cancellation, live controls, owned slots and presence stay per session.
- **Recorded outcomes.** A tool whose RPC has no command receipt (Git and pull
  request writes) runs it through `ToolCall::recorded` (`mcp::outcome`). With a
  `clientRequestId` it is an owned mutation: its `mcp_tool_requests` row goes
  `running`, then `done`, `failed` or `unknown` with the tool result (migration 59;
  slice-1 rows read `commands`), it runs as a task `McpControl` owns, and a retry
  returns the stored outcome without running anything. A `running` row no process
  owns answers `McpOutcomeUnknownError`. Owned and unkeyed work alike runs under one
  token that the off switch, read-only, revoking the session (through
  `mark_connected_guard`) and `McpControl::shutdown` cancel; work they interrupt is
  `unknown`, never success.
- **Pages.** `list_projects_and_threads` pages threads with `cursor`/`nextCursor`
  (`t:<n>`) and projects with `projectCursor`/`nextProjectCursor` (`p:<n>`), each
  cursor continuing after the last entry its page returns. A call that continues
  only one list returns only that list.
- **Ceiling.** A start runs at most at the lower of the session's `mcp_access` and
  `mcpServerAccess`; a send, an answer, an accepted approval or a revert on a thread
  above it is refused, and `read-only` hides and refuses every operate tool. Declining
  or cancelling an approval stops work, so it passes no thread to `ToolCall::commands`
  and a retry is judged as its first call was.
- **Attachments.** `start_thread` and `send_message` take at most 8 attachments, 3 MiB
  decoded per call, as base64. A new request stages each through `uploads.begin` and
  `uploads.append` under the MCP session, which owns the uploads and whose quota bounds
  them, and stores commands that name the `uploadId`s, never the bytes; turn admission
  consumes them. A failure cancels the uploads the call began. A staged upload lives
  10 minutes idle and is lost on restart, so a retry whose stored turn was never
  admitted after that gets `McpAttachmentExpiredError`, never a turn without its
  attachments.
- **Checkpoint revert.** `revert_thread_to_turn` refuses a running turn
  (`McpTurnRunningError`, as the UI does) and a `turnCount` past the latest checkpoint,
  then subscribes to engine events, dispatches, and waits up to 30 s for the first
  outcome after its dispatch sequence in `orchestration_events`: `thread.reverted`,
  `checkpoint.revert.files-only` (files restored, conversation kept), or
  `checkpoint.revert.failed` (`McpCheckpointRevertError` with the worker's detail).
  Reading the log rather than the live stream also answers a receipt replay.
  `mode: "conversationOnly"` and `siblingChangesToken` pass through to the command
  (#279). A file restore first runs the revert preview without the supervisor: a
  writing sibling is `McpTurnRunningError` naming it, and an unacknowledged outside
  change is `McpSharedCheckoutChangedError` with `restoredPaths`, `siblingChanges` and
  the token in its structured error. A worker refusal that carries a token comes back
  the same way. A preview that cannot run leaves the refusal to the worker.
- **Waiting.** `wait_for_thread` subscribes to `subscribe_events()` before its first
  read, keeps only the thread's events, re-reads at most once per 100 ms burst, and
  returns when the selected turn settles (or, without `messageId`, the thread is
  idle with nothing waiting to start), needs a person, fails, or 50 s pass. The
  reply is the selected turn's own `assistant_message_id`. A `progressToken` turns
  the answer into `text/event-stream` with status-only `notifications/progress`.
  Every way out drops the receiver.
- **Bounds.** At most 8 calls and 4 waits per session and 32 waits per
  environment; only a tool that idles on the engine (`wait_for_thread`) holds a wait
  slot. Owned mutations take 2 slots per session and 8 per environment, held until
  their outcome is written. `enableMcpServer` off refuses calls with
  `McpServerDisabledError` and ends waits; shutdown ends them right after the
  profiler starts stopping.
- **Capability sets.** `mcpCapabilities` turns tool sets on or off per environment
  (`workspace`, `sourceControl`, `files`, `diagnostics` on; `terminals` off). A set
  that is off hides its tools and refuses them with `McpCapabilityDisabledError`,
  live.
- **Clients.** `bibcode mcp` relays an agent's messages unchanged. `bibcode thread`
  (`mcp::thread_cli`) calls the same tools itself in the modern era (`requests`,
  `answer`, `approve`, `decline`, `interrupt` and `changes` are one tool call each), over the
  relay's `Connection` (setting check, endpoint proof, credential minted on first
  call and revoked on exit, orphan sweep). It resolves `start .` from
  `list_projects_and_threads`'s `workspaceRoot` over every project page, sends a
  `clientRequestId` with each start and send (`--request-id`, else made up, and
  reported as `requestId`), and loops `wait_for_thread` in 30 s slices for
  `--wait`.

### Worktree tools

The `worktrees` family (`mcp::tools::worktrees`) reaches the worktree catalog's
handlers, so creation and removal keep their command claims, generation checks,
`operation_runtime` and profiler coverage.

| Tool                        | Maps to                                                                                                                                           | Scope   |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `list_worktrees`            | `vcs.refreshWorktreeCatalog`: descriptors joined with `adoptedWorkspaces` by `worktreeKey`, paged by offset                                       | read    |
| `create_worktree`           | `worktree.createManaged`, thread defaults capped by the ceiling                                                                                   | operate |
| `get_worktree_removal_plan` | `worktree.getRemovalPlan` for the host thread's project                                                                                           | read    |
| `remove_worktree`           | `worktree.remove` (`delete-git-worktree` or `cleanup-stale-registration`, `forceDirty = discardChanges`) or `worktree.removeFromBibCode` (detach) | operate |

- **Host threads only.** A thread with no worktree path, or one that is not the
  worktree's `workspace` thread, is refused with `McpNotAWorktreeError` before any
  RPC.
- **Retries.** Both mutations store their RPC payload (with its `commandId`) through
  `ToolCall::commands`, so a retry replays it by the catalog's receipt: a removal
  replay records no second `worktree.removal` profiler event. The stored row carries
  the host thread's `runtimeMode` beside the payload, so an unaccepted creation still
  meets the current ceiling. The thread is resolved only for a new request, since a
  completed removal deletes it.
- **Removal plan.** `remove_worktree` sends `planToken` and `expectedGeneration`
  as the agent passed them and never fetches a plan itself. The tool's `planToken`
  is opaque: the catalog's token and whether `pruneImpact` fit in the result
  (`pruneImpactCount` gives the total), signed under a per-process key
  (`signed_token`, purpose `mcp-worktree-removal-plan`). A new removal opens it and
  sends the catalog's token on; one the server did not sign is refused, and so is
  `confirmRepositoryWidePrune` with a plan that did not fit
  (`McpPruneImpactTooLongError`), since the prune would remove registrations the
  agent never saw. A keyed replay sends the stored catalog token.
- **Handoff.** The removal RPC runs in a task of its own under `McpControl`'s
  shutdown token, not the call's, so a call cancelled or dropped after the catalog
  took the removal over does not stop it. `McpControl::call` writes the
  `MCP destructive tool` line when the call is still waiting. Otherwise the task
  writes the line when the removal ends; a close-then-`try_recv` on the waiting side
  makes that exactly one line.

### Source Control reads and the commit message suggestion

`mcp::tools::git` (slice X7, beside slice G's write tools) resolves the thread's folder
when the call runs and calls the Source Control panel's reads. Every tool is in the
`sourceControl` set; the three reads are read-only and idempotent, so they work at the
read-only ceiling.

| Tool                          | Maps to                                                                                   | Scope   |
| ----------------------------- | ----------------------------------------------------------------------------------------- | ------- |
| `git_diff`                    | `gitManager.getDiff` `working-tree` for one C5-checked path, paged at 16,000 characters   | read    |
| `git_log`                     | `gitManager.getRefs` to resolve the ref, then `gitManager.getCommits` with one pinned tip | read    |
| `git_refs`                    | `gitManager.getRefs` and `gitManager.getStashes`, projected without the guard reasons     | read    |
| `git_generate_commit_message` | `vcs.generateCommitMessage` (deterministic "Update <paths>")                              | operate |
| `git_set_commit_message`      | `ui.publishIntent` with `kind: "commitMessage"` and the folder the tool resolved          | operate |

- **Diff.** `path` is required: the handler diffs one path and refuses `.`. The tool
  drops Git's `--patch-with-raw -z` header (everything before the first `diff --git`
  that starts a line) and pages the rest with `get_turn_diff`'s `diff_page`. A
  `large-text` or `unrenderable` diff returns its kind and `byteLength` only, and an
  image's bytes are never returned.
- **Log.** `ref` is HEAD unless set; a branch, remote branch, tag (peeled) or full sha
  resolves to one commit, which is the only pinned tip. The cursor is `sha:offset`, so
  pages follow the first page's tip after the branch moves. Each subject is cut at
  1,000 characters, each body at 2,000 (with `bodyChars`), and each file list at 50 (with
  `changedFileCount`); the page is fitted to the result cap before its cursor is set.
- **Generate** needs `orchestration:operate` because its method is registered as a
  mutation, though it changes nothing; it carries `idempotentHint`.
- **Suggest.** See the UI intents bullet below. The message must hold text, at most
  8,000 characters, with no control character but tabs and line breaks
  (`McpInvalidArgumentError` from the tool, `UiIntentError` `invalid` from the handler).

### Pull request tools

`mcp::tools::pull_requests` resolves the thread's folder and calls the handlers the
Pull Requests and Source Control panels use. Every tool is in the `sourceControl`
set and marked open-world (and so long-running); none holds a wait slot.

| Tool                  | Maps to                                                                          | Scope   |
| --------------------- | -------------------------------------------------------------------------------- | ------- |
| `list_pull_requests`  | `pullRequests.list` (newest first, no filters, the host's opaque cursor)         | read    |
| `view_pull_request`   | `pullRequests.get` and `pullRequests.getChecks`, together; body cut at 16,000    | read    |
| `pull_request_checks` | `pullRequests.getChecks`                                                         | read    |
| `create_pull_request` | `git.runStackedAction` with `action: "create_pr"`, through `invoke_local_stream` | operate |
| `update_pull_request` | `pullRequests.runAction` `editPullRequest`, then `setDraft`                      | operate |
| `merge_pull_request`  | `pullRequests.runAction` `merge` with `bypass: false` and the agent's `headSha`  | operate |

The three writes run through `ToolCall::recorded`. A create's `action_failed` is a
typed `GitActionFailedError` (with its `phase`) recorded as `failed`; a stream that
closes before `action_finished` is `unknown`. When the edit lands and the draft
change does not, `update_pull_request` records `McpPartialOutcomeError` naming what
changed. The merge is destructive, so it writes the `MCP destructive tool` line.

### Terminal tools

`mcp::tools::terminals` is the `terminals` set. Every tool needs `terminal:operate`
(minted only while the set is on at Full access), the set on, and an effective ceiling
of Full access, which the family checks on every call, the reads included. The runtime
attaches the `TerminalManager` to `McpControl` (`attach_terminals`).

| Tool              | Maps to                                                                                                              | Hints       |
| ----------------- | -------------------------------------------------------------------------------------------------------------------- | ----------- |
| `terminal_list`   | `TerminalManager::thread_sessions` (memory)                                                                          | read-only   |
| `terminal_open`   | `terminal.open` with a server-minted `mcp-<uuid>` id, the thread's `cwd`, `centerPanel: true`, no `command` or `env` | —           |
| `terminal_write`  | `terminal.write`, after a status check (an exited terminal is `McpTerminalExitedError`)                              | destructive |
| `terminal_read`   | `TerminalManager::read_history`: `TerminalHistory::read_window` or `tail` (memory)                                   | read-only   |
| `terminal_resize` | `terminal.resize` without a size claim                                                                               | idempotent  |
| `terminal_close`  | `terminal.close` for one terminal                                                                                    | destructive |

- **Cursor.** `TerminalHistory` counts every byte ever pushed (`total_bytes_written`,
  kept across `clear`) and an epoch from a counter that starts at a random 64-bit value
  in each server lifetime. A cursor is
  `<epoch>:<offset>`; one of another history (a restart or a reopened id), older than
  the retained 1 MiB, or past the end reads from the oldest retained byte with
  `dropped: true`. Without `raw`, CSI, OSC and other escape sequences are removed after
  the raw window is read. An escape cut at the page's end moves `nextCursor` back to
  its start; a page that is one unfinished escape skips it whole when the retained
  output holds its end, else keeps `nextCursor` at its start.
- **Writes.** `terminal.write` is the unordered unary path: MCP has no WebSocket
  connection to scope the ordered input lease to. Every PTY write, unary or ordered,
  goes through the process's `terminal::writer::TerminalWriter`: the caller checks the
  session and enqueues under the publication lock without waiting (an ended process is
  `TerminalNotRunningError`), and one `terminal-input` thread of the writer's own, not
  Tokio's blocking pool, writes the queue in order outside that lock. The queue holds at
  most 1 MiB queued or in flight per process. The thread retires after 30 s idle, and
  close, exit, restart and shutdown stop it at once (`SessionGeneration::invalidate`)
  without waiting for a write stuck in the kernel. OSC color replies go to a PTY-level
  reply thread, so the output reader never waits on the PTY writer.
  An ordered frame is queued once, in the poll that returns, so a replaced admission
  never queues it twice; loss of its admission, or dropping the call, drops it unless
  the writer started it. Writes to one terminal also take a per-terminal lock in the
  tool layer, and one the terminal does not take within 10 s is
  `McpOutcomeUnknownError` (`no-answer`). Keyed `terminal_open` and
  `terminal_write` run through `ToolCall::recorded`; a write's stored payload keeps its
  length, not its data.
- **Lifetime.** A terminal an agent opened is the thread's terminal. It is a center-panel
  terminal of the owner thread (a chat panel's host, else the thread itself), the kind
  every client adopts through `subscribeTerminalMetadata`, and it outlives the MCP
  session. Every terminal tool works on that owner thread.
- **Content.** Terminal input and output never reach a log line or a profiler record.

### Diagnostics tools

`mcp::tools::diagnostics` serves the `diagnostics` set. Every result is an allowlisted
projection built from named fields, never the RPC's own reply.

| Tool                   | Maps to                                                                                                               | Scope   |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------- | ------- |
| `profiler_status`      | the stdio `profiler_status` handler over the server's own profiler directory, in `spawn_blocking`; findings projected | read    |
| `profiler_findings`    | the same for `profiler_findings`, with its cursor; each finding keeps its kind's documented evidence                  | read    |
| `profiler_events`      | the same for `profiler_events`; each event keeps its envelope and its kind's documented fields                        | read    |
| `profiler_crash`       | the same for `profiler_crash` (local symbols only); the record, its events and its frames' files projected            | read    |
| `diagnose_environment` | `server.getConfig`, `server.discoverSourceControl` (never `recordHosts`) and `server.getProfilerStatus`               | read    |
| `refresh_providers`    | `server.refreshProviders` with no `instanceId`                                                                        | operate |
| `process_diagnostics`  | `server.getProcessDiagnostics` and `server.getProcessResourceHistory`, without commands, labels or messages           | read    |
| `trace_diagnostics`    | `server.getTraceDiagnostics`, without paths, causes or log entries                                                    | read    |
| `host_metrics`         | `server.getHostMetrics` (one host Snapshot), without volume names, non-root mount points or hidden volumes' paths     | read    |

The profiler tools take no RPC admission: they read files in process, as the stdio
server does. A section of `diagnose_environment` that fails carries its error's tag
instead of failing the call.

### Feed tools

`mcp::tools::feed` holds the two tools of no capability set (slice X3). Both need
`orchestration:read`, call no RPC, and are listed at every ceiling.

- **`server_capabilities`** returns `CARGO_PKG_VERSION` (as `serverInfo` does), the MCP
  `protocol::VERSIONS`, the remote protocol window, `toolsVersion` (the first 8 bytes of
  the SHA-256 of `McpControl::tools(principal)`, hex), the effective ceiling, the
  `mcpCapabilities` sets, the credential's scopes, and `feed::ERRORS`, the table of every
  tag the MCP layer returns with its meaning and fix. A unit test scans `mcp/**` and
  `rpc/session.rs` and fails on an `Mcp…Error` literal the table lacks.
- **`changes_since`** reads `Repositories::read_change_feed` in one SQLite transaction: at
  most 5,000 events after the cursor's sequence (a thread's through its stream index),
  stopped before the event whose transition-type payload, and for a session update the
  previous session update its mapping reads, would bring the bytes SQLite parses past 4 MiB
  (`octet_length` reads each size from the record header; the first event is always kept and
  charged), of which `thread.created`, `thread.archived`, `thread.turn-start-requested`,
  `thread.session-set` and the approval and input `thread.activity-appended` events come
  back with only ids, enums, timestamps and `metadata.actor`, extracted by `json_extract`
  (a `requestId` is returned only when it matches `[A-Za-z0-9_.:-]{1,128}`), and a
  `thread.created` with its `purpose` (the agent's own reason, at most 200 characters,
  #271), which webhook payloads never copy;
  and the `mcp_activity` rows after the cursor's activity id. A session update reads the
  status and turn of the thread's previous session update (both that lookup and its cost
  seek the partial index `idx_orch_events_thread_session_updates`, migration 60), so it maps
  to `turn.started`,
  `turn.completed`, `turn.interrupted`, `turn.failed` or `session.status`, or to nothing.
  The cursor is `v1.<sequence>.<activityId>`; a page lists event entries first, then
  activity entries, each with the cursor just after it, so cursors increase strictly and
  nothing written in the same second is skipped. `activityDropped` compares the cursor
  with the oldest activity row, or with `sqlite_sequence` once every row is pruned.
- **The stdio relay** answers a `tools/call` whose credential is refused with
  `McpCredentialRefusedError`, one it cannot deliver with `McpServerUnreachableError`, and
  one it cannot sign in for with `McpSignInError`, each a typed tool result; other requests
  keep their JSON-RPC errors.

### Clone tools

`mcp::tools::clone` is in the `workspace` set.

| Tool               | Maps to                                                                              | Scope   |
| ------------------ | ------------------------------------------------------------------------------------ | ------- |
| `clone_repository` | one owned mutation: `vcs.clone` (no `detach`), then `project.create` with frozen ids | operate |
| `clone_status`     | the clone's `mcp_tool_requests` row, read by replaying its key through `recorded`    | read    |
| `cancel_clone`     | fires the clone task's stop token, then waits up to 15 s for the row to settle       | operate |

- **Always owned.** `clone_repository` runs through `ToolCall::recorded` with the agent's
  `clientRequestId` or a minted `clone-<uuid>`; that key is the `cloneId`, returned at the
  top of every result so the activity row records it. The stored payload holds the
  arguments, the URL, the destination and the frozen `projectId` and `commandId`. The call
  waits 50 s, then answers `{ state: "running", cloneId }` and the task goes on, holding its
  owned slot. `clone_status` replays the stored arguments with an already-cancelled wait:
  a held claim answers `running`, a settled row its outcome, and a `running` row no process
  owns `McpOutcomeUnknownError` (`restarted`).
- **Stopping.** The task races its `vcs.clone` call against a stop token, the child of the
  live controls' token, that `cancel_clone` also fires (a process-wide map by session and
  `cloneId`). Dropping the call is what stops Git: without `detach`, the clone runtime's drop
  guard cancels a clone this task started and removes its folder, and a clone it joined
  goes on. Either way the work answers `McpOutcomeUnknownError`, recorded `unknown`; a live
  control replaces it with its own reason, `cancel_clone`'s keeps `cancelled`.
- **Registration.** After Git finishes, `project.create` runs with a fresh cancellation
  token, under the agent's credential, so its events carry the agent's actor. The engine
  answers a workspace root that is already registered with that project's id
  (`process_envelope`'s existing-root check), so a retry never creates a second project.

`vcs.clone` and `sourceControl.cloneRepository` read the principal from their context.
For an `mcp-client` principal, before the runtime admits or joins anything, the parent
folder must be the folder that holds a registered project (`clone_destination_refused`),
and `git::clone_policy` checks the URL and returns the `ClonePlan` that
`ReservedClone::transfer` runs Git with:

- the URL is `https://`, written as the URL parser would write it, without user
  information, or `ssh://[user@]host[:port]/path` written plainly (a plain user, no
  password, a host that is an address or a DNS name with a non-numeric last label), and the
  folder name does not start with `-` (`clone_url_refused`; the scp-like `host:path` and
  `git+ssh://` get a message naming the `ssh://` spelling);
- an `ssh://` URL needs the Terminals gate (#217, option A1):
  `GitVcsRpcServices::agent_acts_as_server_user` reads the live MCP settings
  (`with_mcp_settings`) and the session's live `mcpAccess` (`AuthService::mcp_client_access`)
  and applies `mcp::control::acts_as_server_user`, the predicate the terminal tools use
  (MCP on, Terminals on, effective ceiling Full access, `terminal:operate`); otherwise
  `clone_ssh_not_allowed`, naming the `https://` URL on a known forge, before Git or DNS
  run;
- Git is 2.37 or later, for `http.curloptResolve` (`clone_git_too_old`);
- every Git command of the clone runs with an isolated configuration:
  `GIT_CONFIG_GLOBAL` is the null device, `GIT_CONFIG_NOSYSTEM=1`,
  `GIT_CONFIG_PARAMETERS` empty, `GIT_CONFIG_COUNT=0`, every proxy variable empty and
  `NO_PROXY=*`, so none of the person's rewrites, credentials, proxies, URL-specific
  `http.<url>.*` settings, hooks, fsmonitor or filter drivers apply; the commands inherit
  nothing from the server (`env_clear`) but an allowlist (`PATH`, `TMPDIR`, `TEMP`, `TMP`,
  `LANG`, `LC_*`, `TZ`, and the Windows system variables), with `HOME` the null device, and
  the clone gets `--template=` so no hooks are copied, and it does not get the system
  line-ending keys of the [Git process environment](#git-process-environment);
- `git ls-remote --get-url -- <url>` gives the URL after any `insteadOf` left (the clone
  folder's enclosing repository, which `git ls-remote` reads and `git clone` does not, so
  Git clones the URL as written): an HTTPS expansion must pass the same checks and may not
  be SSH, and an SSH URL whose expansion differs from it is refused;
- every address of the original and the rewritten host (an SSH URL's written host) is
  globally reachable: no range the
  IANA special-purpose registries mark otherwise, no multicast, no IPv6 outside `2000::/3`,
  and mapped, NAT64 and 6to4 addresses judged by the IPv4 address they embed
  (`clone_host_refused`, or `clone_host_unresolved`);
- Git runs with `protocol.allow=never`, `protocol.https.allow=always`,
  `GIT_ALLOW_PROTOCOL=https`, `http.followRedirects=false`, one
  `http.curloptResolve=<host>:<port>:<first address>` per named host, `http.proxy=`,
  `core.hooksPath` and `core.fsmonitor` off, an empty and optional `filter.lfs` smudge and
  process, `GIT_LFS_SKIP_SMUDGE=1` and `submodule.recurse=false`;
- an SSH plan instead admits `protocol.ssh.allow=always` and `GIT_ALLOW_PROTOCOL=ssh`, sets
  no `curloptResolve`, and pins ssh through `GIT_SSH_COMMAND` (above `core.sshCommand`) with
  `GIT_SSH_VARIANT=ssh`: `-F none`, `HostName=<first checked address>`,
  `HostKeyAlias=<host>` (`[<host>]:<port>` off port 22), strict host key checking against
  the server user's `~/.ssh/known_hosts` and `known_hosts2` without writing them,
  `IdentityFile=none` with `IdentityAgent=SSH_AUTH_SOCK`, no proxy, multiplexing or
  forwarding, `ConnectTimeout=30` and `ServerAliveInterval=15` x `ServerAliveCountMax=4`.
  The known_hosts paths are refused when they hold `${` or a control character, `%`-escaped,
  quoted for ssh's `argv_split`, and then quoted for Git's `sh -c`. `SSH_AUTH_SOCK` is passed
  when the agent is a socket (Linux, macOS, an MSYS agent on Windows); on Windows without it,
  the Windows OpenSSH client uses its agent service's pipe. No agent is
  `clone_ssh_unavailable`. ssh runs as Git's child inside the clone's supervised process
  group, so cancel, the 24-hour bound and reaping cover it. A failed SSH transfer keeps its
  `GitCommandError` and gets one line built from the plan (`ClonePlan::explain_failure`):
  unknown host key, changed key, publickey denial, host certificate off port 22, and an ssh
  without an option (`reason: clone_ssh_unavailable`).

For an agent principal `vcs.clone` also refuses `detach: true` (`clone_detach_refused`): a
long clone goes through `clone_repository`, which owns it. A clone records the agent session
that started it, and `vcs.cancelClone` from an agent cancels only such a clone
(`clone_not_owned` otherwise); a person's `vcs.cancelClone` is unchanged.

A refusal is a `GitCommandError` with a `reason` (`vcs.clone`), or a
`SourceControlRepositoryError` with one (`sourceControl.cloneRepository`). A person's clone
gets no plan and is unchanged. A request that joins a running clone shares the starter's
Git, so an agent that joins a person's clone of the same URL, after its own check passed,
waits on that unpinned clone.

### Files tools

`mcp::tools::files` serves the `files` set over the Files panel's own handlers.

| Tool             | Maps to                                                                      | Scope   |
| ---------------- | ---------------------------------------------------------------------------- | ------- |
| `files_list`     | `projects.listEntries`, at most 200 entries                                  | read    |
| `files_search`   | `projects.searchEntries`                                                     | read    |
| `files_read`     | `projects.readFile`, paged to 16,000 characters (halved until the page fits) | read    |
| `files_write`    | `projects.writeFileIfUnchanged` with a `version` or `missing` precondition   | operate |
| `files_create`   | `projects.createEntry`                                                       | operate |
| `files_rename`   | `projects.renameEntry`                                                       | operate |
| `files_delete`   | `projects.deleteEntry` with `toTrash` unless `permanent`, recorded (C4)      | operate |
| `files_download` | `projects.createDownloadUrl`, on the transfer base                           | read    |
| `files_upload`   | `projects.createUploadUrl` with `overwrite` bound, on the transfer base      | operate |

**Threat model.** Other processes work in the same folder, the provider's own agent among
them, and can move, swap or write anything there at any moment.

- (a) **Containment.** BiBCode never follows a link and never resolves a swapped path
  component outside the workspace: every operation walks through no-follow handles, and every
  held folder is re-checked right before each mutation. **Residual:** a concurrent process
  moving an already-opened folder out of the workspace in the instant between that check and
  the system call. BiBCode detects it afterwards where it can (a rename is undone, a folder it
  just created is removed, a delete stops) and refuses further work, but cannot prevent it
  without kernel support (`openat2` with `RESOLVE_BENEATH` is Linux-only).
- (b) **BiBCode's own writers are serialized.** An agent's `files_*` call and a person's
  Files-panel save, upload, rename or delete of the same path never race: all go through this
  server and take the same per-path lock.
- (c) **Not guaranteed:** atomicity against an editor outside BiBCode writing the same file.
  POSIX has no compare-and-swap on file contents, so a write between a guarded write's check
  and its write lands and is then overwritten. This is a documented residual.

- **Git's own metadata.** Neither the Files tools nor the Files panel reach it: changing
  `.git/config` or a hook would let an agent run a command through Git as the server's user.
  `workspace::paths` refuses (`WorkspaceError::GitMetadata`, `git_metadata`) a target with a
  `.git` component in any case (`git::names_git_metadata`, shared with `validate_pathspecs`),
  checked lexically first and again on the canonical target, so a symlink into `.git` is
  caught; and a canonical target in, or holding, the Git directory or common directory that a
  `.git` file names below the root (`git::checkout_git_dirs`, read from the file system, no
  `git` process; the workspace trash's holder uses it too). `canonical_existing_within`,
  `safe_mutation_target` and `Place::new` all apply it, so every service operation, both
  transfer mints and both transfer routes get it. Only a rename or delete of a symlink that
  points into `.git` passes: it acts on the link. The `files_*` tools also refuse a `.git`
  component up front (`McpInvalidArgumentError`) and map `git_metadata` to that tag. The
  search index, which lists and searches for the panel and the tools, and the folder archive
  skip every `.git` entry.
- **Containment.** Paths pass `validate_paths` (C5) first. The workspace service then
  resolves the target's folder canonically and opens it from the canonical root one
  component at a time with `O_DIRECTORY | O_NOFOLLOW`, acting on the entry by name through
  that handle (`openat`, `unlinkat`, `renameat`, `mkdirat`; `workspace::beneath`). A symlink
  met on the walk means the tree changed since the check and is `resolved_path_outside_root`.
  Every caller, the Files panel included, gets this. The root is opened with
  `O_DIRECTORY | O_NOFOLLOW` and must have the device and inode recorded when it was
  validated (`beneath::Root`). Before each mutating call a held folder must still be under
  the root (`Dir::contained`: `..` walked by handle to the root's identity), and a rename is
  checked again after and undone if either folder left. Each folder a walk creates is made
  only while its parent is under the root, checked before and after `mkdirat`, and removed
  through the parent's handle if the parent moved out (one that something was already put in
  stays, and the error says so). A folder's permanent removal renames it through the handle
  to a fresh name, opens that name by handle, and empties it with `openat` and `unlinkat`,
  re-checking that it is under the root before each removal, the parked name's own included,
  and stopping at the first failed check; it removes the name only while it is still that
  folder, so a folder put at the
  parked name survives. If it stops, what is left goes back with a no-replace rename and the
  caller learns where (`partially_removed`, `leftAt`). Folder downloads plan and stream
  through the same no-follow handles (`plan_dir`, `archive_body_from`) and enforce the entry
  and size limits while the zip streams.
- **Trash by staging.** `projects.deleteEntry { toTrash }` reuses Source Control's discard
  staging (`git::trash_by_staging`): the entry is renamed by handle into a private
  `bibcode-discard` holder (in the workspace's Git directory, else under the server's state
  directory, `workspace-trash/<hash of the root>`), each folder on the staged path is checked
  against what BiBCode holds, and only that path goes to the native trash. No workspace path
  is handed to it. A holder on another file system, or one without the no-replace rename,
  stages nothing: `trash_unavailable`. An entry the trash refused that cannot go back,
  because something took its name meanwhile, stays in its holder and the delete answers
  `kept_in_staging` (`McpTrashStagedError` for agents) with `stagedAt`, its path below the
  folder `stagedIn` names (`git-dir` or `state-dir`); the panel's message gives the full
  path. The next trash or discard there moves it back once the name is free.
- **One writer per path.** `PathLocks` (in the workspace service, shared with the upload
  route), keyed by canonical path, serializes a guarded or plain write, an upload, a delete
  or trash, and a rename (both its paths, in key order). An upload holds it from its
  reservation to its install; a write arriving meanwhile is refused at once (`path_busy`,
  `McpFileBusyError` for agents), and other writers wait at most 10 seconds.
- **Writes in place.** `projects.writeFileIfUnchanged` with `missing` creates with `O_EXCL`;
  with a `version` it opens the file `O_RDWR | O_NOFOLLOW` through the re-validated folder,
  checks its identity and content through that descriptor, then truncates and writes it, so
  the file keeps its inode, links, owner, permissions, ACLs and extended attributes. The old
  content (up to 16 MiB) is kept and written back if the write fails after the truncation;
  `write_failed` says whether it came back. With `singleLinkOnly` (set by `files_write`, not
  by the Files panel) a file with more than one hard link is refused (`hard_linked`,
  `McpHardLinkedFileError`): writing it in place would change its other names, which can be
  outside the workspace. A person may save their own hard-linked file.
- **No replacement by surprise.** `projects.renameEntry`, an upload without `overwrite` and a
  delete's restore use one no-replace rename (`beneath::rename_no_replace`, shared with
  Source Control's discard staging): `renameat2(RENAME_NOREPLACE)` or
  `renameatx_np(RENAME_EXCL)`. A file system without the flag is refused
  (`ErrorKind::Unsupported`), for files and folders alike. An upload replaces or removes its
  name only while it is still its own empty reservation (`Dir::remove_own`).
- **Windows.** The same design through native handles (`workspace::beneath`, Windows
  `imp`), for the Files panel and the tools alike. Every folder is opened with
  `FILE_OPEN_REPARSE_POINT`, the root by its canonical path and each component by name
  relative to its parent's handle (`NtCreateFile` with `RootDirectory`); a reparse point
  that names another entry (a symlink, junction or mount point, `IsReparseTagNameSurrogate`)
  met on the walk is `resolved_path_outside_root`. The root's identity is its volume serial
  and 128-bit file ID (`FileIdInfo`). A name must be one plain entry: a separator, `:` (an
  alternate data stream), NUL, `.` and `..` are refused, and the entry opened must carry the
  name asked for (compared with `CompareStringOrdinal`, ignoring case, against its normalized
  final path), so an 8.3 short name that stands for another entry (`GIT~1`) is refused. A
  file is opened without truncation and truncated only after it is known to be a plain file;
  a data reparse point (a cloud placeholder) is read as stored and never changed. Renames
  use `FileRenameInformation` through `NtSetInformationFile` (kernel32 refuses a
  `RootDirectory`), with the target folder's handle as `RootDirectory`: no-replace when
  `ReplaceIfExists` is false, in one step. Deletes set `FileDispositionInfoEx` with POSIX
  semantics on the entry's own handle. `Dir::contained` compares the final paths of the
  held folder and the held root (they follow every rename). Hard links are counted with
  `FileStandardInfo` for `singleLinkOnly`. NTFS also refuses to rename any folder above one
  held open, so a held folder's ancestors cannot move while BiBCode works in it.
- **Trash on Windows.** The native trash (`Microsoft.VisualBasic.FileIO`) takes a path, so
  there is no staging: the entry's folder is held and pinned for the whole trash call
  (`Dir::pin`: reopened through its own handle without `FILE_SHARE_DELETE`, refused unless
  the volume is NTFS or ReFS), so no folder on the path can be renamed or replaced, and the
  trash moves a junction or symlink at the entry itself, never what it names. The pinned
  handle must be the folder held (same file ID), and the folder's path, reopened without
  following a link, must be that same folder at that very final path; a folder put at the
  path before the pin is refused. The entry's name is checked through its handle and the
  trash gets its full name, so an 8.3 short name (`GIT~1` for `.git`) is refused. A volume
  that cannot pin answers `trash_unavailable`.
- **Trash.** `projects.deleteEntry { toTrash }` uses the same `FileTrash` as Source
  Control's discard and fails `trash_unavailable` rather than deleting.
- **Errors.** A workspace error's `failure` is kept on the tool failure, and the message is
  rewritten to name the path the agent gave, never the host's absolute path.
- **Transfers.** `McpControl::attach_transfer_base` holds the bound address
  (`local_http_base`, set after bind); the URL is that base plus the minted relative URL, and
  `transferId` (`transfer::transfer_id`, a hash of the token) ties the mint's activity row to
  the route's.

### Actor attribution and agent activity

Slice X1 (`mcp::activity`) makes an outside agent's work visible as its own.

- **Actor.** `principal_actor(context)` is `{ kind: "mcp-client", clientId, label }` for an
  `mcp-client` principal (its session id and its Authorized clients label at dispatch time),
  plus `namedClientId` for a run of a named client (#280), and `None` for any other. Panel
  ownership (`send_panel_message`) accepts either id, so a named client's next run still
  owns what its earlier runs opened. `orchestration.dispatchCommand`, `worktree.createManaged` and
  `worktree.createPanel` attribute their `CommandAdmissionClaim` to it
  (`attribute_to`), and `process_envelope` stamps `metadata.actor` on every event the command
  plans. The actor never comes from the command, so a client cannot claim one: a public
  command's `actor` or `metadata` is ignored. `infer_actor_kind` stores `actor_kind =
  'mcp-client'` for such events, and `wire_event` already carries the metadata.
- **Projections (migration 60).** `projection_thread_messages.actor_json` holds the actor of
  a `role = 'user'` message, `projection_thread_messages.source_thread_id` a message's
  `sourceThreadId` (another thread of the target's worktree, set only by X4's panel
  messages; see below), and
  `projection_threads.requester_json` `{ actor, purpose }` for a thread an agent created
  (a `thread.create` or `bootstrap.createThread` `purpose`, at most 200 characters, an
  engine invariant). The thread stream's messages carry `actor` and `sourceThreadId`, the
  shell's threads carry `requester`, and `read_thread` and every thread summary
  (`list_projects_and_threads`, `list_chat_panels`) return it.
- **Activity rows.** `McpControl::call_in` records one `mcp_activity` row per call of a
  non-read-only tool that reached its handler: time, session, label, tool, thread, outcome
  (`success` or the error tag) and a target of ids and counts only (`sha`, `revertedSha`,
  `pullRequest`, `worktreeKey`, `fileCount`, `cloneId`, `transferId`). A keyed call whose
  `clientRequestId` already has a live `mcp_tool_requests` row is a retry and records
  nothing; a keyed call cancelled while its owned mutation goes on is recorded once that
  row settles. Rows are pruned past 7 days or 5,000 after each insert and past 7 days at
  startup; reads only filter by that cutoff and never write, so an `access:read` subscriber
  deletes nothing. A write failure is a `tracing::warn!` and never fails the call.
- **Attributed turns.** A running turn belongs to the actor of the command that started
  it: the user message it was started for (`projection_turns.pending_message_id`) carries
  that actor. A turn started by no message, such as a compaction, belongs to no agent. The
  lookup walks the partial index `idx_projection_turns_running` (migration 60), so it reads
  running turns only.
- **`subscribeMcpActivity`** (`access:read`, read stream) sends a snapshot of the newest
  200 rows and the active agents, then each new row and each change of who is active. An
  agent is active with a call in flight or in the last 2 minutes, an owned mutation
  running, or a running turn it started (`runningTurns`, revoked or not, so Stop stays in
  reach). One task refreshes the running turns for every subscriber every 15 s while any
  subscribes, and each refresh is also every stream's re-check that drops a quiet agent.
- **Stop.** `POST /api/auth/clients/revoke` with `interruptTurns: true` revokes the session
  (cancelling its calls and owned mutations), then waits up to 10 s while `McpControl`
  dispatches `thread.turn.interrupt` (`server:mcp-stop:…`, through the dispatch RPC, so the
  provider is told) for each running turn the agent started, and answers with
  `interrupted`, `failed` and `timedOut` (the interrupts go on after that). An `mcp-client`
  session revoked earlier is stopped too; `revoked: false` means an unknown session or a
  revoked one that was not an agent's. A named client's run (#280) is one identity: Stop or
  Revoke on any of its sessions, revoked or live, ends the identity
  (`Repositories::revoke_auth_session_and_identity`: the `mcp_named_clients` row, every
  pairing link carrying it, consumed or not, and every live session, in one transaction),
  and Stop interrupts each running turn whose actor's `clientId` is the session or whose
  `namedClientId` is the identity. Revoke others ends the named clients of the sessions it
  revokes. A relay's own revoke (`revoke_mcp_credential`) never ends the identity. The web reports `revoked: false`, any failure and a
  timeout as a failed Stop. A plain revocation, such as the `bibcode thread` CLI revoking
  its own credential, interrupts nothing.
- **Take over.** `POST /api/auth/clients/mcp-access { sessionId, access }` (`access:write`)
  sets an `mcp-client` session's `mcp_access` to `read-only` and remembers the level it
  replaced in `auth_sessions.mcp_access_hand_back`; any other level must be exactly that
  level (Hand back), so the route never raises an agent above its pairing. Either change
  cancels the session's live tokens, so owned mutations stop (they record `revoked`), and
  emits a `clientUpserted` access event; the client list carries `mcpAccess` and
  `mcpAccessHandBack`. Every refusal is a 400 `invalid_mcp_access`.

### Chat panel and UI intent tools

Slice X4 (`mcp::tools::panels`, Workspace set) adds four tools.

| Tool                 | Maps to                                                                                                    | Scope   |
| -------------------- | ---------------------------------------------------------------------------------------------------------- | ------- |
| `create_chat_panel`  | `worktree.createPanel`, its `commandId` and `threadId` stored with the request so a retry replays by claim | operate |
| `list_chat_panels`   | the `subscribeShell` builder: threads of kind `panel` whose `hostThreadId` is the host                     | read    |
| `send_panel_message` | `thread.turn.start` (`queued: true`) with `message.sourceThreadId`, then `thread.turn.steer` for `steer`   | operate |
| `focus_ui`           | `ui.publishIntent`, after the C5 check of `path` against the thread's folder                               | operate |

- **Who may name a source thread.** `message.sourceThreadId` on `thread.turn.start` is
  provenance a person reads ("From <panel>"), so the engine accepts it only when the
  command's admission claim carries an `mcp-client` actor and the source is another live
  thread of the target's worktree (the same host thread, or one hosts the other). A
  person's client and an agent naming an unrelated thread are both refused as an invariant,
  with nothing projected. MCP clients reach dispatch only through tools, and only
  `send_panel_message` sets the field, after its own `McpNotSameWorktreeError` check and a
  check that the calling agent owns the source: it is the thread's `requester`, or its
  actor sent the thread's latest user message (`McpSourceThreadNotOwnedError` otherwise);
  `send_message` refuses an unknown argument.
- **`includeLastReply`** appends the source's latest assistant message as a Markdown quote,
  at most 16,000 characters with a note of where it was cut. Message and quote together stay
  within the 120,000-character turn limit.
- **UI intents** (`production::ui_intents_rpc`). `ui.publishIntent` (`orchestration:operate`,
  unary) accepts only an `mcp-client` principal and stamps its actor; it repeats the shape
  checks (`surface`, a relative literal `path` for `files` and `diff`). An intent
  `{ kind: "focus", intentId, threadId, surface, path, actor, createdAt, expiresAt }` lives
  in memory for 60 seconds, at most 16 pending per thread and 64 per agent credential
  (`UiIntentError`, `reason: "limit"`), and at most 256 in all, past which the oldest are
  dropped; the result reports how many streams were subscribed.
  `subscribeUiIntents` (`orchestration:read`, read stream) sends the newest 64 pending
  intents (one server is one environment) and then each new one (a lagging stream gets a
  fresh snapshot).
- **Commit message suggestions** (slice X7). `ui.publishIntent` takes `kind`, `focus`
  unless set; `kind: "commitMessage"` takes `{ threadId, cwd, message }` and publishes
  `{ kind: "commitMessage", intentId, bootId, sequence, threadId, cwd, message, actor,
  createdAt, expiresAt, expiresInMs }`. These live apart from the `focus` intents: the last
  one per `cwd` for 24 hours, at most 64 folders (the oldest dropped first), outside the
  per-thread and per-agent limits, and every snapshot carries all of them after the newest 64
  `focus` intents. `sequence` rises with every publish of one server process, whose random
  `bootId` each message names; it is taken, the folder updated and the intent broadcast under
  one lock. Every intent of either kind carries `expiresInMs`, the time it had left when sent
  (recomputed per snapshot). The handler trusts the `cwd` the tool resolved from the thread;
  it has no projection to check it against, and the suggestion is advice a panel labels. The
  client runtime gives each intent a deadline on its own clock (arrival, read through
  Effect's `Clock`, plus `expiresInMs`), drops intents past it, caps each kind separately,
  and keeps a folder's newest message: the higher `sequence` within one boot, and a message
  from another boot over anything it holds (one server serves one environment).
- **Clients.** `UiIntentNotifier` (one per environment, outside the router) raises a
  non-modal toast per intent, **Agent <label> wants to show <surface>** with **Show**, and
  moves nothing until it is clicked; a hidden window raises it when shown again if it has
  not expired. **Show** routes to the thread (a panel's host, with the panel's tab active)
  and opens the surface there. A chat panel tab an agent opened carries an **Agent** badge,
  with the agent and purpose in its tooltip. `UiIntentNotifier` skips `commitMessage`
  intents; `SourceControlAgentSuggestion`, under the Source Control message box, follows
  only its folder's newest one. The draft store (`sourceControlPanelStore`) fills an empty
  draft (**Message from Agent <label>**), or offers it beside text (**Use it**, **Dismiss**,
  then **Undo**), and remembers each intent id per folder in local storage, so a pending
  suggestion never refills the box after a commit cleared it. Applying a suggestion first
  promotes the thread's draft from before folder drafts. It fills only when this tab's draft
  and the saved one are both empty, and that fill writes only its folder's draft and record
  into the saved state; otherwise the suggestion is offered and nothing is written (an
  unhandled suggestion reads as offered). The panel applies each suggestion once while it is
  mounted, never applies one past its local deadline, and hides a shown one when that
  passes.

## Send requests and agent messaging

Two features move text between agents of one project. A **send request** is a signed-in
person's request to a specific agent (Review, Second opinion, Hand off, Take over from,
Message), made with Send to agent. An **agent message** is one agent's message to another
(`agent_message_send` and `bibcode agent send`). They share the turn queue, the activity log
and, for an AI Terminal, the mailbox, and differ in who may start them and which rules apply.
The code is `apps/server/src/send_requests/` and `apps/server/src/agent_messaging/`. The tables
are `send_requests` (migration 75, which also adds `projection_thread_messages.person_send_json`)
and `agent_messages` (migration 76). Migration 76 changed while unreleased: a developer database
that ran an earlier build of it lacks `sender_terminal_generation` and the unique index over the
sender, generation and `clientRequestId`, and no later start adds them (the migration only creates the table when it is missing).

### The person-send path

`sendRequests.*` has seven methods. All of them start with `require_person`, which refuses a
session whose principal is an outside agent (`mcp-client`) with `person_only`. A terminal
credential opens only `POST /api/agent/call`, and a hosted agent reaches only its provider tools,
which call the messaging service directly, so neither holds a session for these methods. The
engine refuses a hosted-agent actor that carries a `personSend` as well.

| Method                           | Scope                   | What it does                                                                                                          |
| -------------------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `sendRequests.send`              | `orchestration:operate` | Stores the request, then queues it on the target (a chat) or stores it in the mailbox (a terminal)                    |
| `sendRequests.cancel`            | `orchestration:operate` | Withdraws a request the target has not taken. Returns `{ request, cancelled }`                                        |
| `sendRequests.dismiss`           | `orchestration:operate` | Hides a final request (`not_final` otherwise)                                                                         |
| `sendRequests.getTerminalOutput` | `orchestration:operate` | Reads an AI Terminal's text for a preview (see Terminal sources below)                                                |
| `sendRequests.getAnswer`         | `orchestration:read`    | The stored answer of an answered request                                                                              |
| `sendRequests.getHandoffText`    | `orchestration:read`    | A thread's handoff text, read from its stored messages                                                                |
| `sendRequests.subscribe`         | `orchestration:read`    | A stream, optionally of one source `threadId`: a `snapshot`, further `page` events of 100, then `upsert` and `remove` |

None of the methods but `getTerminalOutput` waits on a provider, a network or a hosting service,
so none of the others is in the profiler's `is_long_running` list, and the stream is log-only.
The wire fixtures are in `packages/contracts/fixtures/rpc-wire/`.

**Input.** `send` takes `requestId` (1 to 128 characters of letters, digits, `-`, `_`, `.` and `:`,
because an AI Terminal's agent reads it back in a command), `action`, `source`, `target`, an
optional `takenOver`, `leadIn` (at most 16,000 characters), `note` and `attachments`
(`{ label, text }`). The note and the attachment texts together are at most 48,000 characters
(`too_long`); this is the one place the 16,000-character text rule of agent messages does not
apply. The server resolves the actor, the modes and the project: unknown fields are refused, and
no field names a sender. An address is `thread:<id>` or `terminal:<threadId>/<terminalId>`. The
source, the target and a taken-over agent must be live threads of one project
(`unknown_thread`, `other_project`). A Take over from is queued on the source itself and names
the picked agent as `takenOver`; every other action needs a target other than the source. A
Message needs a non-empty note. The queued text is the lead-in, the note and each attachment
under `=== label ===`, joined by blank lines.

**Provenance.** A chat request is a `thread.turn.start` with `queued: true` whose message carries
`personSend: { requestId, action, sourceAddress }`, dispatched with the person actor through the
server-only dispatcher, with the target thread's own runtime and interaction mode. The engine
accepts `personSend` only on a person's claim (an agent actor of either kind is refused as an
invariant), only without a `sourceThreadId`, and only when its source is a live thread of the
target's project. The source-thread rule of an agent's panel message is unchanged. The message
stores `person_send_json`, and the transcript labels it "<action>, sent from <title>" with no
agent chip. A `personSend` message is queued, like a compaction's start, while its thread blocks a
new turn (an open approval or question, a held queue, an errored session), also when that began
after the RPC's own check. Cancel through the public delivery resolve command also withdraws a
pending person's request, the same as `sendRequests.cancel` does.

**States.** A request is `queued`, `waiting`, `delivered`, `read`, `answered`, `not_answered` or
`cancelled`; the last three are final. The row keeps the sizes of the note and attachments and
the answer text (cut at 48,000 characters, with `answerTruncated`), never the note or the
attachments. Every change is a compare and set on the stored state, so a late event never moves a
request back or overwrites a final state, and every change is published to subscribers in the
order it was stored.

| State          | For a chat target                                                                                            | For an AI Terminal target                                    |
| -------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| `queued`       | Its queue entry waits behind the turn that runs                                                              | Stored in the terminal's mailbox, not yet announced          |
| `waiting`      | `queue_paused`: the entry is held, or the session errored, was interrupted or stopped                        | Not used                                                     |
| `delivered`    | Not used                                                                                                     | The pointer line was typed                                   |
| `read`         | The target's turn for it started                                                                             | `bibcode agent inbox` returned it                            |
| `answered`     | The turn completed with an assistant message (or a proposed plan, which is the answer)                       | The terminal replied with `bibcode agent reply`              |
| `not_answered` | `target_deleted`, `delivery_failed`, `turn_failed`, `turn_interrupted`, `no_answer` or `answer_not_recorded` | `recipient_gone`                                             |
| `cancelled`    | `sendRequests.cancel` won the race against the claim                                                         | `sendRequests.cancel` before the pointer or an inbox read it |

`answer_not_recorded` ends a chat request whose target message delivery recovery found delivered
at an idle provider with no turn of it (`TurnDeliveryFailureReason::FoundWithoutTurn`): BiBCode
stopped before it recorded the turn, so the answer cannot be read. Nothing is sent again, because
the provider already holds the message. The web row reads "BiBCode stopped before it could record
the answer". The agent-message counterpart is `failed` with `recipient_turn_failed`.

The **follower** (`SendRequestsService::start_follower`) moves a chat request. It sweeps every open
request once at start, then re-reads the requests of a target thread on each event of it (a
streamed chunk is skipped, a lagged broadcast sweeps everything), and `decide` derives the state
from what the target shows: the queue entry, its session, the turn and the assistant message. A
turn whose reply still streams reads `read`, not `answered`. A message, a hand off and a take over
are dismissed once the target read them; a review and a second opinion keep their row until the
person dismisses it. A deleted source thread removes its requests (`remove` events), also at the
sweep after a restart. The follower stops in the `send-requests-follower` step of the runtime's
stop and resumes from its first sweep.

**Idempotency, replay and cancel.** The row is stored once per `requestId` with a digest of the
canonical input. A repeat with the same input replays without validating again, because the
target may be gone by then: for a chat, the command receipt says what the first attempt reached
(accepted, nothing is sent again; rejected, the failure is returned; none or reserved, the same
command is dispatched again and the engine admits it once). A different input with the same id is
`request_conflict`. Concurrent calls with one id store one row. For a terminal a repeat stores
the mailbox row again only while the request is `queued`, and a generation other than the
stored one ends the request as `recipient_gone`. A chat cancel holds the dispatch gate: with no
delivery yet the request is marked `cancelled` and `send` cannot queue it afterwards; with a
delivery the engine's worker runs `thread.turn-delivery.resolve` `cancel`, so the cancel and
the claim are one compare and set each and exactly one wins. A request already read, or whose
delivery was claimed, is returned unchanged with `cancelled: false`. A terminal cancel runs under
the terminal's exclusion, in one transaction that cancels the mailbox row (only while `queued`)
and the request, and is `not_cancellable` once the pointer announced the mail or the inbox
returned it.

**Refusals** are `{ "_tag": "SendRequestError", "reason", "message" }` with the reason
`person_only`, `invalid`, `too_long`, `request_conflict`, `unknown_thread`, `other_project`,
`target_not_notifiable`, `not_found`, `not_final`, `not_cancellable`, `not_answered` or `storage`.
No refusal quotes the note or an attachment, and no log or profiler record holds one.

**Terminal sources.** `sendRequests.getTerminalOutput { sourceThreadId, threadId, terminalId,
source, part }` reads an AI Terminal of the source's project for a preview. `source` is `output`
(the last 16,000 characters of the retained output, escape sequences and other controls
removed) or `conversation` (the CLI's own conversation, see
[Activity observation](./activity-observation.md#conversation-reads-for-a-send)); `part` is
`last-answer` or `handoff`. The result says `usedSource`, `fellBack` (the conversation was asked
for and the output stands in), `startMissing` and `truncated`. A conversation that is not readable
for any reason falls back to the output, and the reason is never logged. Reading a terminal's
text needs `orchestration:operate`, and it only reads. It waits on Codex for up to 5 seconds, so
it is in the profiler's `is_long_running` list.

### Agent message lifecycle

`AgentMessaging` (`agent_messaging/mod.rs`) is the one place both the provider tools and
`bibcode agent` go through (`call_as`), so both obey every rule. Its pieces:

- `policy.rs`: the mode ceiling, the hop count, the rate and backlog limits and the **claim gate**.
- `store.rs`: the `agent_messages` row and its status.
- `delivery.rs`: the **tracker** that derives a chat message's status from its recipient.
- `envelope.rs`: the agent envelope and the person-request envelope.
- `directory.rs`: `agents_list`.
- `pointer.rs` and `terminal_credential.rs`: the AI Terminal side (below).

**Send.** For a chat recipient, `send` stores the message and queues its turn in one
transaction: a `thread.turn.start` with `queued: true` and the envelope as its text, dispatched
with the `hosted-agent` actor (`{ kind: "hosted-agent", address, label }`, the sender's thread
title), and the `agent_messages` row as a companion of that command. The row is inserted
together with the outbox entry, so a crash leaves both or neither, and the rate and backlog limits
are checked in that same transaction. The sender's mode and hop are stored on the row. A recipient with
a paused queue gets the entry held (`recipient_queue_held`), one with an open ask or a running
session gets it queued, any other gets a start. The command's id is `agent-message:<messageId>`,
so a retry with the same `clientRequestId` returns a receipt for the stored message with its current status (the unique index on the
sender and `clientRequestId` also answers a concurrent one), and a different recipient or text
is `AgentMessagingConflictError`.

**Status.** `accepted`, `queued`, `held`, `delivered`, `consumed`, `completed`, `cancelled` and
`failed`, with the reasons of [Provider tools](../reference/mcp.md#provider-tools). A terminal
status is never left. For a chat message the tracker derives the status from the recipient: a deleted
recipient is `failed` with `recipient_gone`; a turn that started from the message's own queue
entry is `consumed`, and `completed` once the turn completed and its reply stopped streaming
(`failed` with `recipient_turn_failed` for an errored or interrupted turn, and also when delivery
recovery after a restart found the message delivered at an idle provider with no turn of it); with no such turn the
outbox entry decides (`pending` or `sending` is `accepted`, `queued` is `queued` or, when held,
`held` with `recipient_queue_held`, `delivered` is `delivered`, `uncertain` is `held` with
`delivery_uncertain`, `failed` or `dismissed` is `failed` with `delivery_failed`). The tracker
re-derives each open message on the events of its recipient's thread and once at start, so a
restart or a lost broadcast cannot leave a status behind. A status change reports to the outcome
sink (the activity log), once per change. The tracker stops in the `agent-message-tracker`
step.

**The claim gate.** `claim_provider_turn` asks `policy::claim_gate` first, inside the claiming
database call, so no claim slips between the decision and the claim. For an entry of an agent
message the gate returns `Hold(reason)`, which writes the hold and wakes the tracker, which
takes the entry out of the queue; `Wait`, which claims nothing and which the delivery
worker skips so a person's own message behind it can still be claimed; or `Proceed`. It holds with
`messaging_off` while `agentMessaging.enabled` is false and with `recipient_mode_above_sender` when
the recipient runs above the sender's stored mode (a terminal recipient counts as `full-access`);
it waits while the recipient has an open approval or question. A person's request and any entry
with no agent message proceed. An agent message's turn runs in its recipient's current runtime mode,
never the mode it was admitted in. Holds are released by the tracker, in acceptance order, when the
setting is on again or the mode ceiling holds again, as a fresh turn start under
`agent-message:<messageId>:<n>` that replaces the old entry in one transaction. A message whose
recipient is gone fails then. A `recipient_queue_held` hold is released only by a person's Send
now.

**Hops, rate and backlog.** `next_hop` is one more than the hop of the message that started the
sender's latest turn (`store::trigger_hop`), unless a later turn started from a signed-in
person's message (one with no actor); an outside agent's or a hosted agent's message keeps the
chain. A turn with no known message resets nothing, and time never does. Past `HOP_LIMIT` (8) the
send is refused. `enforce_limits` counts only agent-origin rows: 30 sent by one sender in 60
seconds, and 20 unconsumed for one recipient. The text is at most 16,000 Unicode scalar values.

**Cancel.** `agent_message_cancel` is allowed while the setting is off. For a chat message it
cancels the row while it is `accepted`, `queued` or `held`, then withdraws its queue entry (the
claim gate never claims a cancelled message, and the tracker withdraws an entry left behind).
For a terminal message it cancels the row under the terminal's exclusion while no inbox has
returned it. Anything else is `AgentMessagingNotCancellableError`; a second cancel is `cancelled`.

**Restart.** Nothing is kept in memory that a restart cannot rebuild. The tracker's first pass
re-derives every open chat message; the pointer's first sweep ends the generations of an earlier
boot; the follower's first sweep re-reads every open request.

**Activity log.** Each send and reply call, refused calls included, writes one row of the agent activity log (the `mcp_activity` table, tools
`agent_message_send`, `agent_message_reply` and `agent_message_delivery`): sender address, the two
titles, the recipient address, the message and conversation ids, the status and the reason, never
text. The delivery rows (`agent_message_delivery`) are written for `delivered`, `consumed` and
`failed` (chat tracker and terminal pointer, `recipient_gone` included) and for `completed` of a
chat message. A terminal message's completion (`reply`, `answer_person`) and every cancellation,
a send's `held` or `queued` status and a hold by the claim gate update storage without telling the
outcome sink, so they have no row. One task writes them in arrival order from a bounded queue of 1,024 rows; a full queue drops
the row and counts it in one warning. The send row and the delivery rows come from separate parts of
the server, so in a rare scheduling a `delivered` row precedes the `accepted` row of its message;
each row carries its own state and time. The writer stops in the `agent-message-activity` step,
after the tracker, the MCP calls and the pointer, and writes every queued row first. A row that is
reported after the stop is dropped.

### AI Terminal mailbox, credential and pointer

An AI Terminal has no turn queue, so its mail is a set of `agent_messages` rows bound to the
terminal's **generation** (the process, `boot:process`), with no queue entry.

- **Credential** (`terminal_credential.rs`). Issued at launch, in the terminal's own environment,
  only to an AI Terminal: a random 256-bit value stored as a SHA-256 hash, bound to the
  environment, the owner thread, the terminal id and the generation. Any credential variable
  that a caller or a prepared environment supplied is removed first, so no caller can pick one.
  `verify` accepts a token only while the terminal's live generation is still the one it was
  issued to. The revoker task revokes on `Exited` and `Closed` by generation and on `Restarted` by
  a sweep, and stops in the `terminal-credential-revoker` step. The variables are
  `BIBCODE_AGENT_AUTH` and `BIBCODE_AGENT_ENDPOINT`; the `bibcode` shim folder is put first on
  the terminal's `PATH`. See [Providers](./providers.md#agent-messaging).
- **Route.** `POST /api/agent/call` (`mcp/agent_cli.rs`) takes only that bearer, at most 256 KiB,
  and a body of `operation` and `arguments`; a sender field is refused. It calls the same
  `call_as` as the provider tools, with the terminal as the caller. It is not an RPC method: a
  terminal's agent holds no session, so none of the RPC authorization applies, and the
  credential grants nothing else.
- **Store.** `AgentMessaging::send` to a terminal checks the recipient is a running AI Terminal of the
  project (one with an agent status, a Cursor terminal included), then `TerminalPointer::accept` stores one `queued` row bound to its
  generation (it takes no per-terminal exclusion; `accept_person`, the inbox, cancel, generation
  end, the setting's hold and release and marking mail delivered do), obeying the mode ceiling (a terminal receives as
  `full-access`), the rate and backlog limits and the setting (`held` with `messaging_off` while it
  is off). A person's request goes through `accept_person` and skips all of that.
- **Sender generation.** A row a terminal sends stores `sender_terminal_generation` (migration
  76; `NULL` for a chat agent or a person). `status_as` and `cancel_as` match the sender's address
  and generation, so a restarted terminal at the same address reads and cancels none of its
  predecessor's rows. A reply to a terminal sender goes to that generation only: when another
  generation runs, the reply is refused as `recipient_gone`, and a generation that ends while the
  reply is stored ends the row in `accept`. The rate and backlog limits stay per address; the hop
  ledger is keyed by address and generation and is dropped when the generation ends.
- **Pointer.** One task (`TerminalPointer::start`) rescans on every terminal metadata change, new
  message and change of the setting. For each terminal with `queued` mail for its live generation
  it asks the terminal manager for a **write permit** at the PTY write boundary
  (`TerminalManager::write_when_ready`, see
  [Activity observation](./activity-observation.md#prompt-readiness)) and, only if the permit is
  granted, pastes one fixed line followed by Enter, then marks that mail `delivered`. A held row is
  never announced, a person's request is announced while the setting is off, and each terminal
  writes in its own bounded task (2 seconds), so a terminal that stopped reading input holds up
  no other terminal and no shutdown. The pointer stops in the `terminal-pointer` step, before the
  activity writer closes.
- **Inbox.** `bibcode agent inbox` returns the mail of the caller's own generation, oldest
  first, `consumed` in the same fetch; an agent's message only while the setting is on and its
  sender's mode reaches `full-access`; a person's request always. Each is rendered as stored
  (a person's request) or in the agent envelope. The fetch also records the highest hop fetched
  for the terminal's hop chain, which a person's typing, or fetching a person's request, resets.
- **Reply.** `agent_message_reply` from a terminal completes the mail it answers. A reply to a
  person's request is stored `completed` with no queue entry, so it starts no turn; one reply is
  stored per request, in the transaction that completes the mail, and the request takes it as
  its answer through the request sink.
- **Generation end.** The pointer ends each generation with open mail that no process holds now,
  those of an earlier boot included, each in its own task under the terminal's exclusion. In one
  transaction it fails the unconsumed mail with `recipient_gone` and records the end on the
  consumed mail, and it then tells the generation-end sink once per generation, across restarts.
  The sink ends the open requests of that generation as `not_answered` with `recipient_gone`; an
  answer already stored wins over it.
- **Start-up.** Before the pointer starts, `fail_open_terminal_requests` gives every open terminal
  request the reply already stored for it, then ends the rest as `not_answered` with
  `recipient_gone`, because no terminal survives a restart.

**Amendments for a person's request to a terminal.** A person's request differs from an agent's
message in seven ways, each tested: its note and attachments may be 48,000 characters; the inbox
and reply work for it while agent messaging is off; it reaches a terminal whatever any thread's
mode is; it is printed as from the user, in its own envelope, not in the agent envelope; the reply
to it is stored as its answer and queued for nobody; fetching it resets the terminal's hop count,
as a person typing does; and the inbox returns it with agent messages, oldest first, while only it
is returned when the setting is off or the ceiling fails.

## Targeted Activity cancellation flow

Targeted Activity control uses typed WebSocket RPC in browser and desktop
modes. It does not cross `DesktopBridge`. Reads and `subscribeActivity` require
`orchestration:read`; `activity.cancelSubtree` and
`activity.retrySubtreeCancellation` are maintenance-classified mutations and
require `orchestration:operate`. Both mutations reject terminal Activity scopes
before provider I/O.

```mermaid
sequenceDiagram
  participant UI as Activity panel
  participant RPC as Activity RPC
  participant Cancel as Cancellation service
  participant Provider as Current provider runtime
  participant Stream as Activity subscription

  UI->>RPC: cancelSubtree(scope, scopeId, actorId, controlRevision)
  RPC->>Cancel: authorize and admit canonical subtree
  Cancel-->>Stream: requested overlay / Stopping
  Cancel->>Provider: exact server-held targets, selected actor first
  RPC-->>UI: accepted, inProgress, or alreadyTerminal
  Provider-->>Stream: authoritative lifecycle events
  Cancel-->>Stream: operation removed or partial residual summary
  UI->>RPC: retrySubtreeCancellation(rootActorId, operationRevision)
  RPC->>Cancel: residuals plus late descendants under original fence only
```

The client supplies canonical scope and actor identities plus concurrency
revisions; it never supplies descendants or provider-native thread, turn, task,
process, or agent identifiers. Admission installs the cancellation fence before
provider dispatch. The selected actor is sent first, descendants use bounded
parallelism, each native attempt has a two-second timeout, and one operation has
a lifecycle-owned ten-second deadline. The deadline finalizes any still-active
residual as `partial` even after dispatch draining has ended; it is fenced by
runtime generation, operation ownership, and a private deadline identity and
cannot terminalize provider observation. Coverage, residual, and public
operation-revision reconciliation leaves that deadline identity unchanged;
retry and absorption create a fresh deadline window. Duplicate and overlapping
requests join or absorb the existing operation without broadening the canonical
boundary.

Observation history and its revision persist in SQLite. Exact handles,
cancellation fences, operation summaries, residuals, and the independently
monotonic control revision are bounded runtime state only. Reconnect can recover
the current server's control snapshot; restart or provider-generation
replacement invalidates it. `Stopping` is server-authoritative intent, while
provider events remain the sole authority for terminal lifecycle. A partial
retry is fenced by its operation revision and cannot recompute parents,
siblings, or unrelated work. Public operation revisions are allocated from one
checked registry-lifetime monotonic high-water counter, so a stable scope/root
pair cannot replay an old retry revision after replacement or bounded scope
eviction; exhaustion fails closed before provider I/O. Runtime cleanup retains
only bounded target-free scope/actor revision tombstones so a stable public
scope cannot reuse a stale pre-restart control fence; no operation or
provider-native identity survives.

## Workspace entry index and refresh

`projects.listEntries` and `projects.searchEntries` are served from one
server-owned entry index per canonical workspace root, built on first use and
retained for later requests. Concurrent cold callers share one build, and an
invalidation generation prevents an older in-flight scan from becoming current.

A Git build starts one concurrent wave of two reads with `git_read_environment()`
([Git process environment](#git-process-environment)),
request cancellation, and a workspace-index-specific ten-second post-spawn
execution bound:

```text
git -c core.quotePath=false ls-files -z -t --cached --others --deleted --exclude-standard --
git -c core.quotePath=false ls-files -z --others --ignored --exclude-standard --directory --
```

The tagged listing distinguishes cached, deleted, and ordinary untracked paths;
deleted paths are excluded from the tree. The second listing supplies ignored
files and directory roots. Ignored roots and every descendant are still loaded
eagerly. A separate directory walk adds empty directories because `git
ls-files` reports only files. If either Git read cannot start, times out,
truncates, exits unsuccessfully, or returns malformed classification data, the
complete Git snapshot is rejected and that request uses the existing bounded
filesystem fallback. Non-Git workspaces use the same fallback. Both paths are
bounded by entry count, total memory, and path length; exceeding a bound returns
the entries accepted so far with `truncated: true`.

`projects.listEntries` with `limit` answers at most that many entries (200 at
most). With `paged: true` it answers the first page of the index, and with the
previous page's `cursor` the next one. Each page encodes to at most 960 KiB,
leaving room for the RPC envelope under a remote client's 1 MiB message limit,
and holds at least one entry. `nextCursor` is absent on the last page. The cursor
names a random per-index value, the index snapshot's generation and an offset.
When the index was rebuilt since the first page, or the server restarted, the
server refuses the cursor with the
`search_index_cursor_stale` failure, so pages of two snapshots are never joined.
A later page never rebuilds the index, even with `refresh`. `limit` takes
precedence over paging. The Files panel's query reads every page and shows the
joined list only when it is complete, so a re-read keeps the previous list on
screen. It restarts from the first page at most three times on a stale cursor,
then shows the list error. The panel's rescan sends `refresh: true` with
`limit: 1`, because it only rebuilds the index.

Compatibility path: a request with neither `paged`, `cursor` nor `limit`, as
older clients send it, still answers the whole index in one reply. A server
that predates paging ignores both fields and answers the whole list without
`nextCursor`, which the client reads as one complete page.

Lazy ignored-directory loading remains a separately reviewed follow-up. It is
required only if a representative native measurement finds ignored walking
above 500 ms at p95 or above 50% of p95 cache-build time; until then the eager
tree is the supported behavior.

The index is the server's cached view of the tree. A cached root is rebuilt when
something invalidates it:

- `projects.createEntry`, `projects.renameEntry`, `projects.deleteEntry`, and
  `projects.duplicateEntry` drop the cached index after a successful mutation;
- `projects.writeFile` and `projects.writeFileIfUnchanged` drop it when the
  write creates a file or parent, or when
  either the logical path or safely resolved effective target contains a
  case-insensitive `.gitignore` or `.git` component. An ordinary existing-file
  content save keeps the index while still notifying VCS status. Arbitrary
  custom `core.excludesFile` paths are not retained as cache provenance, so
  changing one requires explicit `refresh: true`;
- `subscribeProjectEntries` streams a signal whenever a periodic sweep observes
  that the path set under `cwd` changed outside the application. The sweep stats
  the directories the last scan saw rather than walking the tree, because
  adding, renaming, or removing an entry moves its parent directory's mtime
  while an in-place content edit does not. An mtime moves only when the clock
  ticks (15.6 ms on Windows, 2 s on FAT), so a directory whose mtime is under
  two seconds old, past or future, also has its entry names read on that sweep
  and the next, and an entry added or renamed within the same tick still shows. The index keeps that directory set
  apart from its entry list, because past the entry limit the list keeps files
  and drops directories, and a sweep that took its directories from the list
  went blind to every nested change. Every listed directory is swept. A
  directory the list dropped is swept within the entry count limit and the
  memory the list leaves, so the index stays within its one memory bound. A truncated
  index therefore pays a rebuild for each burst of changes it sees, even when
  the change falls outside the listed entries. The first subscriber for a root
  starts the sweep and the last one to leave stops it. The sweep runs every two
  seconds and reports a burst of changes once, at the first sweep that sees
  nothing new; while changes keep arriving it reports about every ten seconds.
  A report drops the cached index and rebuilds it before deciding whether to
  signal, so a subscriber that re-lists on the signal sees the new state. It
  stays silent only when the rebuilt entries (paths, kinds, ignored flags, and
  truncation) match the list it last announced and nothing else (a mutation or
  an explicit refresh) rebuilt the index since: an atomic save (write a
  temporary file, rename it over the target) moves its directory but lists the
  same entries, and every signal costs each subscriber a full re-read. A failed
  rebuild is signalled. The rebuild holds a path admission and cancels its scan
  when the workspace is lost, the last subscriber leaves, or the server shuts
  down, so it holds up none of them. The event carries only `cwd` — the index
  stays the single source of truth for entry data, so subscribers re-list rather
  than apply a diff, which also keeps the payload independent of how many files
  changed. Subscribing resyncs the index and then signals, so a list read
  before that first signal could predate the resync. The web client therefore
  subscribes and reads the list once, after that signal (or a failed
  subscription), while a thread is open, so opening Files paints at once with
  no read of its own. A later signal while Files is closed only marks the list
  stale; the open panel re-reads on each signal, including one it missed while
  closed, after painting the stale list;
- `projects.listEntries` accepts an optional boolean `refresh`. Omitting it, or
  sending `false`, serves the retained index and preserves compatibility for
  older clients. `refresh: true` drops the cached index before listing, so the
  result includes files and directories created or removed outside the
  application.

A client that changes the workspace only through this RPC surface therefore
normally needs no `refresh`; the explicit exceptions are an immediate rescan of
external changes and a content change to a configured custom
`core.excludesFile`. The flag changes cache admission only. It does not widen
the path boundary, bypass the workspace-availability guard, or otherwise change
what the caller may read.

## Open-file versions and guarded saves

An open file's editor never saves over a change it has not seen. Three pieces
ship together, and a client uses the last two only when the server's
`projects.readFile` result carried a `version`. An older server returns none,
and the editor then saves with `projects.writeFile` as before, without claiming
protection.

- **Version.** `projects.readFile` returns `version`: the lowercase hex SHA-256
  of the exact bytes it returned, before lossy UTF-8 decoding. Content, not
  mtime, is the truth, because mtime is coarse on some filesystems and can
  repeat within a second.
- **`projects.getFileVersion({ cwd, relativePath })`** reports what is on disk
  now without its contents:
  - `{ _tag: "present", version }` for an editable file, whose version matches
    the one `projects.readFile` returns for it;
  - `{ _tag: "missing" }` when nothing exists at the path, including a missing
    parent;
  - `{ _tag: "unreadable", failure, version }` for a file that became binary
    (`binary_file`, a NUL byte in the first 1 MB, as `readFile` decides) or
    larger than the 1 MB read limit (`file_too_large`). Its version hashes the
    whole file, streamed, so a save can still be guarded against exactly that
    state.

  Failures use `ProjectReadFileError`. A path that is not a regular file, such
  as a directory or a named pipe put in its place, fails with `path_not_file`
  before it is opened, because opening a pipe with no writer blocks. The client
  polls this method for the one file it shows, every 2 s while the window is
  visible, and at once on window focus, on visibility, on a new connection
  generation, when a turn ends, and after a refused save. Each poll
  costs one bounded read and hash on the server, where the workspace lives, so
  WSL and SSH workspaces are covered by the same path.

- **`projects.writeFileIfUnchanged`** takes `projects.writeFile`'s input plus a
  required `precondition`: `{ _tag: "version", version }` or
  `{ _tag: "missing" }`. It is a separate method rather than an optional field
  on `projects.writeFile`, because an older server's `WriteInput` ignores
  unknown fields and would write anyway. It hashes the current file whole and refuses with a
  `ProjectWriteFileError` whose `failure` is `file_changed_on_disk` (the file
  differs from the version, or exists when `missing` was required) or
  `file_missing_on_disk` (a save based on an existing file finds none). A
  refusal leaves the file untouched. Success returns
  `{ relativePath, version }`, the hash of the bytes written, which is the
  client's next base. The write
  stays in place and creates missing parents, preserving `projects.writeFile`'s
  symlink-target behaviour.

The check and the write run under a lock keyed by the canonical target path,
which `projects.writeFile` also takes, so two BiBCode clients cannot both pass
the check. The key ignores case: an existing path canonicalizes to its on-disk
spelling, but a missing one keeps the caller's, and on a case-insensitive
volume two spellings of a file being recreated name one file. On a
case-sensitive volume, writes to names that differ only in case merely wait for
each other. A writer outside BiBCode can still land in the milliseconds between
the check and the write; closing that window would need locking that other
tools do not honour.

Client reconciliation is described in the
[approved design](../plans/2026-10-23-open-file-disk-changes-design.md): the
editing session takes its disk base, and with it the capability, from a server
read or a guarded save's committed version, never from an optimistic draft
such as a ticked Markdown task that is not saved yet; it keeps that base apart
from the document, fences poll
results by a generation bumped on every save, reloads a clean document as one
Pierre undo step (`Editor.applyEdits(edits, true, true)`, a dependency patch on
`@pierre/diffs` 1.3.6), and blocks every write while a conflict stands. Neither
method waits on anything outside the server, so neither is
`is_long_running` in the profiler's latency classifier.

Moving an entry is a rename. The file tree's drag-and-drop move sends
`projects.renameEntry` with the source and destination as workspace-relative
paths under the request's workspace root; there is no separate move method.
Every method on this surface holds a path admission lease for the whole
operation, and the mutations additionally cross the finalization fence described
in [Missing-workspace runtime guard](#missing-workspace-runtime-guard).

## Ordered terminal input

Current servers advertise `terminalOrderedInput`, `terminalPasteAssembly`, and
`terminalBinaryInput`. The client negotiates from the actual RPC session's
initial configuration; an omitted/false `terminalOrderedInput` capability keeps
the serialized `terminal.write` path (which sends complete bracketed-paste
envelopes up to 64 KiB in a single write instead of slicing at 16 KiB, and fails
cleanly above 64 KiB rather than emitting a partial unclosed envelope). A
failure on the ordered path does not retry through the legacy method.

| Method                 | Input                                                                                                            | Successful result                                                                         |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `terminal.beginInput`  | Thread, terminal, and a monotonically increasing `attachmentSequence`                                            | An opaque `inputId`                                                                       |
| `terminal.writeInput`  | Thread, terminal, `inputId`, zero-based frame `sequence`, `data`, optional `pasteStage`, and optional `encoding` | The matching `inputId` and `sequence`, after the PTY write (or after staging a `"chunk"`) |
| `terminal.cancelInput` | Thread, terminal, and `inputId`                                                                                  | Null; unknown/already removed leases are harmless                                         |

Both `terminal.write` and `terminal.writeInput` accept optional
`encoding: "utf8" | "base64"` (default `"utf8"`). Binary terminal reports from
xterm `onBinary` (for example VT200/X10 mouse reports containing bytes `>= 0x80`
such as columns past 95) are base64-encoded on the client and decoded directly
to raw bytes on the server (`TerminalWriter::enqueue_bytes`) without UTF-8
re-encoding when the server advertises `terminalBinaryInput`. Against older
servers without `terminalBinaryInput`, the client omits `encoding` and forwards
only pure 7-bit ASCII reports (`<= 0x7f`), dropping non-ASCII binary reports
rather than corrupting the PTY stream with multi-byte UTF-8 sequences.

When `terminalPasteAssembly` is advertised, multi-frame bracketed pastes
(`\x1b[200~...\x1b[201~` spanning more than one 16 KiB frame) carry
`pasteStage: "chunk"` on intermediate frames and `pasteStage: "commit"` on the
final frame, while client framing never splits either 6-byte delimiter across
frame boundaries. Intermediate `"chunk"` frames append into the lease's bounded
1 MiB staged paste buffer and acknowledge immediately so per-connection frame
and 256 KiB byte permits are released before later frames arrive; `"commit"`
writes the complete assembled envelope atomically to `TerminalWriter::enqueue`
and acknowledges after PTY delivery. Ordinary frames without `pasteStage` keep
their per-frame PTY-delivery acknowledgement unchanged. Cancelling,
disconnecting, losing workspace admission, interrupting an open staged paste
with a non-staged frame, exceeding 1 MiB, or letting an unclosed staged paste
expire discards the unpublished staged buffer with zero PTY writes and fails
the lease.

All three use `terminal:operate`. The server binds each lease to the physical
RPC connection and captured terminal process generation. Reconnecting with the
same bearer still creates a different connection identity. A newer attachment
supersedes the previous lease; a delayed older begin cannot supersede the newer
attachment. Cancellation and terminal generation changes invalidate leases.

`terminal.beginInput` is the input session's only workspace resolution: it
reads the thread's persisted workspace (its worktree path, or its project root)
and takes the [workspace admission](#missing-workspace-runtime-guard) for the
thread and that path, and the input lease holds that admission until the lease
ends. Frames are therefore admitted in memory and a keystroke never waits for
the database. Workspace loss or removal cancels the admission, which seals the
lease like a closed connection: a frame in flight fails with
`WorkspaceUnavailableError`, later frames fail with `TerminalInputError`, and
the admission is released so the loss or removal does not wait for it. A new
`terminal.beginInput` then fails with `WorkspaceUnavailableError`.

A changed workspace re-admits the session in place: frames keep their
`inputId` and order and the user sees nothing. The production runtime feeds
orchestration events to `ServerTerminalServices::watch_workspace_changes`,
which re-resolves and replaces the admission of the thread's leases on
`thread.created` and on `thread.meta-updated` carrying `worktreePath`. On
`project.meta-updated` carrying `workspaceRoot` it re-admits only the leases
admitted for that project's root, that is, of its threads without a worktree of
their own; each admission records that origin when it resolves, so the filter
reads no database. A session whose workspace is still being re-resolved is
included, since its origin is not known yet. Other sessions, of other projects
and of threads with their own worktree, are untouched. A lagged subscription re-admits every lease, since the
missed changes are unknown. While a round resolves, the session's frames wait for its
result, so none writes under an admission the round may replace or refuse; a
frame that already holds its turn when a round starts writes under the
admission current at that moment, as a frame admitted just before the change
did under per-frame admission. Sessions resolve independently, so one slow
workspace holds only its own frames, with at most one resolution in flight per
session: changes that arrive meanwhile coalesce into one more resolution at the
latest round. A result older than one already applied, or than the latest round
started for the session, is ignored, and the replaced admission is released. Only the loss of the session's
current admission seals it, atomically with re-admission, and a frame checks
for that loss itself before and while it writes. When the new workspace cannot
be admitted (unavailable, or its
resolution fails), the lease is sealed and the reconnecting
`terminal.beginInput` reports `WorkspaceUnavailableError`. A begin reads the
re-admission epoch before it resolves the workspace and again after its lease
registers; if a round started in between, the begin re-admits its own lease
in a round of its own before it returns, so later rounds see it pending, and
fails with the admission error instead of returning a sealed lease, so a
change committed during that read is not missed.

The Rust terminal owner reserves each frame from a shared per-connection window
of 16 frames and 256 KiB before the frame waits for its turn. Each frame is at
most 16 KiB of UTF-8. Reordered arrivals wait for the missing sequence without
writing a suffix early. A five-second gap deadline, duplicate/invalid sequence,
overflow, dropped admitted work, or I/O failure seals the lease and wakes all
waiters. PTY delivery uses the existing generation publication guard and exact
process identity. A write already executing when cancellation arrives can have
completed; it is never replayed after a lost acknowledgement.

The shared client runtime counts unary and persistent stream requests against
the physical connection's 64-request limit. Input begins/writes stop admission
at 56 occupied slots, leaving eight for other operations; input also shares the
16-frame/256-KiB window. Its aggregate waiting dispatch payload is capped at
1 MiB. Each terminal's renderer scheduler and negotiated binding separately cap
pending data at 1 MiB, so the renderer limit is per terminal. Frames split at
Unicode scalar boundaries. Reset cancels the captured old lease asynchronously
without deleting or cancelling a newer binding, and stale replies cannot
revive failed input. Lease preparation starts after confirmed attachment to
avoid an additional setup round trip on the first keystroke. Successful open
and restart commands also prepare the confirmed terminal on the same captured
session before returning, so immediate programmatic writes work before the
renderer arrives. Idempotent open preserves an already-live binding.

The renderer retains its input binding across visual hide/reparent operations.
Process/attachment changes reset it. On delivery failure it pauses input and
offers **Reconnect input**, which refreshes the attachment to the same running
process and never replays discarded text. This removes acknowledgement queuing
during ordinary typing; remote echo still includes network round-trip latency.

## Terminal size and reply ownership

`terminalSizeOwnership` is negotiated from the environment capability set and is
decoded as false when absent. The rule: the window last used sizes the terminal. Another
window never clips it: it scales the picture down to fit (floor 0.5, then
scrolls pinned to the bottom) or shows it at normal size with empty space. An
unattended window never takes the size by itself; when the sizing window goes
away, a visible window takes it. The terminal manager owns PTY dimensions and one
optional attachment owner; renderers mirror that applied state.

| Protocol surface                        | Additions and behavior                                                                                                                                                                                                                                                                                                                                               |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `terminal.attach` input                 | Optional `sizeClaim`, a fresh random token for each renderer mount; optional fitted `cols`/`rows` initialize a missing PTY and never resize an existing one.                                                                                                                                                                                                         |
| `terminal.resize` input                 | Optional `sizeClaim`; a registered claim transfers ownership, including at equal dimensions. Omitting it clears ownership for legacy callers. Optional `structuredResult: true`: the caller decodes the result below; current clients always send it.                                                                                                                |
| `terminal.resize` result                | `{ outcome, size, generation, sequence }`: `applied`, `unchanged`, `sessionMissing`, `claimNotRegistered`, `processAbsent` or `generationInvalidated`, with the size the server holds, only to a request with `structuredResult`. Otherwise `null`: older clients declare a void result, which the JSON RPC codec decodes as null only. Older servers answer `null`. |
| `terminal.write`, `terminal.writeInput` | Optional `userInputClaim`: the size claim of the window a user produced the input in, or `null` for the terminal's own query replies, which never share a frame with typed input. Absent from older clients, whose input counts as use. Sent only when the server advertises `terminalUserInputClaim`.                                                               |
| Snapshot, `exited`, `closed`            | Optional `generation { boot, process }`; see the terminal section of the architecture overview.                                                                                                                                                                                                                                                                      |
| Attach snapshot                         | Optional `size { cols, rows, sizeClaim, replyClaim? }`; the whole object may be absent for older servers and `sizeClaim: null` means an unowned current size.                                                                                                                                                                                                        |
| Attach snapshot                         | `oscColorResponderActive`, default false when absent, reports whether the actual spawned PTY color responder is active.                                                                                                                                                                                                                                              |
| Attach snapshot                         | `firstAttachmentGrant`, default false when absent, grants one startup-history reply pass only before any claim, or a claimed stream surviving a restart, has consumed it.                                                                                                                                                                                            |
| Attach event                            | `resized { threadId, terminalId, size }`, only on streams opened with `sizeClaim`; never on `subscribeTerminalEvents` or operational-log records.                                                                                                                                                                                                                    |

The thread id `server-terminal` names the terminal each server owns in its
user's home folder (#378), not a thread. The engine refuses `thread.create` and
a bootstrapped `thread.turn.start` with that id. Terminal requests on it skip
workspace admission, and thread-wide terminal cleanup skips it. Only
`terminal.open` starts or replaces that shell; clients attach to it without a
working directory and never close it.

`terminalSizeHandOver` is a separate environment capability, decoded as false
when absent. A server advertising it leaves a released size un-owned until a
window is used and names the window that answers queries meanwhile
(`replyClaim`). A client hands over only against such a server, and never infers
it from `terminalUserInputClaim`. Against a server without it, a null owner
prompts a visible window to claim the size at once, as it did before.

First-attachment grant selection and ownership assignment are atomic under the
PTY generation publication lock. Attach assigns an owner only when unowned; it
grants startup-history replies only when no claim has been applied and no
claim-carrying stream survived a restart into this generation. A claimed attach
or applied resize claim consumes the latch. Surviving claimed streams consume
it only on the restart path: `Restarted` resets their sequence cursors, so they
answer the restarted process's startup queries live as owner or under the
null-claim rule. Restart without those streams permits one new grant.

A non-restart `terminal.open` on an exited session publishes `Started` at
sequence 1. Surviving streams do not reset their cursors for that event and drop
it and early output, so those registrations do not consume the new generation's
first-attachment grant. The next claim-carrying attach can receive it once.
Dropping that `Started` event is a known limitation of surviving streams. Later
and concurrent
attaches neither renew a consumed grant nor displace a live owner. Claim
eligibility ends with the exact attachment lifetime; dropping the owner
republishes ownership without changing dimensions (a lone remaining claimed
viewer takes it; among several, the one a user typed in last takes it, and with
none typed in it stays un-owned; the departed claim gets it back if it attaches
again before anyone types, where a terminal's own query replies are not
typing), and stale resize requests cannot
reclaim it. While a size is left un-owned that way, `size.replyClaim` names one
remaining viewer (the least claim; another when it leaves) that alone answers
the terminal's queries, a new attach does not take the size (only the departed
claim does), and a lone viewer left takes it. The field is absent otherwise and
from older servers, whose clients keep answering from every window. A query the
other viewers suppressed is lost if the replier leaves or is frozen before it
answers, as it is when an owner does; it is not retried under the next replier.
Manager shutdown cancels and drains attachment cleanup
workers.

Accepted resize/claim changes publish before subsequent PTY output under the
same lock; failed resizes preserve state. An exact no-op with a registered
claim, from a caller that set `structuredResult`, publishes `resized` to that
claim's attachment only, behind the output already queued for it, so a renderer whose applied size went stale repairs it
with an ordered event and no timer (#348). A renderer retains one pending claim
until RPC completion, on success or failure. Resize requests queue per terminal
and renderer claim, so a result is always that renderer's own latest claim's.
xterm geometry changes only through ordered size events and snapshots, behind
the output parsed before them. An `applied` or `unchanged` answer names the
sequence of its acknowledgement; the claim's outcome is the applied size at or
after that sequence in the same generation, so an older publication parsed
after the answer neither applies the claim nor ends notice suppression. When
the PTY refused the requested size on every retry, the server publishes the
size the PTY kept, and an owner's later claim of the refused size is answered
`unchanged` with the kept size and that publication's sequence, publishing
nothing; the client does not send that geometry again until the server's state
changes. Any
other outcome changed nothing: xterm keeps its size and the same geometry is
not sent again until the server's state changes. A claim the server did not
know (a remount claiming before its stream attached, or a reconnecting stream)
is claimed again when the renderer's own stream attaches, even when that
stream's snapshot is a state the shared runtime already applied; the client
does not re-attach for it, since an attach can recreate a closed terminal. An
`unchanged` claim for the geometry still awaiting its acknowledgement is not
re-sent, so typing sends no repeated requests. With an older server (a `null`
answer, or one without a sequence) the client waits for no acknowledgement: the
same geometry is not sent again until the server publishes a size, and the next
published size is the claim's outcome. Such a server publishes nothing for an
owner's claim of the size it already holds, nor for a claim it ignored, so one
read settles those: an attach without `cwd`, claim or restart, whose first
snapshot alone is taken, which cannot create, restart or claim a session. An
owner applies the size it reads; a takeover the read shows as applied waits for
its owner change, and any other result ends notice suppression. Notice suppression
covers the pending claim and its acknowledgement; after it the notice shows
whenever another owner's size differs from this renderer's fit.
A mirror scales its xterm element down to show the owner's whole grid, never
up, with a 0.5 floor below which it scrolls pinned to the bottom rows; this is
presentation only and sends no request. Attach and focus claims against a live
owner also require transient user activation in the page, so an unattended
window does not take the size; null ownership is still claimed at once.
Input
and reply decisions do not treat a pending claim as applied ownership. Null
ownership permits live replies while attached renderers immediately try to claim
it; mirrors suppress device/status/palette query replies. OSC 10/11/12 are
suppressed for all renderers when the server responder is active; otherwise the
owner can answer. The server continues handling `CSI ? 996 n`.

Each attach stream is in sequence order, but several streams for one terminal
can feed the same transcript runtime (two mounted viewports of one terminal, or
a remounted renderer's old attachment until its release, which the atom
registry defers by one scheduler task). The runtime orders processes by the
server's generation: a snapshot or restart of an earlier process, or of a
server instance the runtime has left, is never applied, and a stream's events
count only once it has delivered the snapshot or restart of the current
process. Within a process each sequence is applied once: an event at or below
the highest sequence another stream already applied is skipped, and size
events keep their own watermark because only claimed streams receive them. A
snapshot whose transcript another stream already applied still delivers its size
when it is newer than the last size applied: a no-op acknowledgement reaches
only its requester, and a requester that fell behind receives it only in its
catch-up snapshot. While a claimed stream on the current process is live, the
sequenced events of a stream without a claim are not applied; the claimed
stream delivers them behind the sizes published before them, so no output is
parsed at a size the server had already replaced. A stream is released when it
ends, so an ended one holds nothing back. The panel can mix them only when the
ownership capability arrives after a claimless attach (a plain terminal may
attach before the server configuration loads), until the old stream ends. A
`closed` with a generation is applied by generation (once), not against
another stream's sequence, and fences that process: a delayed snapshot or
restart of it is dropped, and only a newer process, which the server issues to
a re-created terminal, reopens it. With an older server (no generation) the `pid`
tells processes apart as before, and a snapshot without one belongs to the
last process. Pointer-down, focus and the first keydown of each frame
re-measure the mount before deciding a claim.

The transcript runtime delivers the first-attachment grant once to the renderer
with the matching claim. Its history replay may answer startup DSR/DA; ordinary
replay drops xterm `onData` through the final parse callback, including cached
remounts. Input before the first snapshot uses the existing bounded scheduler
and negotiated lease. No reply-shaped input filtering is used.

UI creation uses `terminal.open`, retaining its workspace admission lease and
workspace-loss fence. An attach carrying `cwd` can still create a missing
session without that lease/fence, for example when it arrives before open or
recreates a terminal after a server restart (a known gap). Open and attach send fitted dimensions only when a mounted renderer can
supply them; new right-panel reservations have none and use server defaults.
A mount whose computed width or height is zero, such as a center column behind a
maximized right panel, supplies no fitted dimensions and sends no layout-driven
resize until it has area again, instead of the fit addon's 2-column or 1-row
floor. Its attach still carries its `sizeClaim`, so attachment ownership is
unchanged. A failed layout resize or owner claim is retried by re-measuring
after 250 ms, 1 s and 4 s; a success restores those attempts, and a renderer
whose size belongs to another window does not retry its claim.

Against a server without `terminalSizeOwnership`, every replay is guarded;
startup-history queries are not answered on that transitional path. Live replies
and legacy fit-and-resize behavior remain available. See [terminal attachment
fidelity](overview.md#terminal-attachment-fidelity) for interaction and
dismissal behavior, and the [validation
runbook](../testing/cross-platform-validation.md#terminal-size-and-reply-ownership)
for replay, multi-window, and legacy-client checks.

## Provider usage refresh

`server.getProviderUsage` reads the server's current provider-usage snapshots.
The status bar targets the environment selected in the rail for this query and
for refresh or usage-reset commands. Switching environments changes the query
and interaction state; a late command result remains in its originating
environment's cache.
`server.refreshProviderUsage` accepts an optional provider list and an optional
boolean `force`. Omitting `force`, or sending `false`, uses the normal refresh
throttle; `force: true` starts an explicit fetch even inside that interval.
The default preserves compatibility for older clients.

Antigravity account quota polling is opt-in and capability-gated (#452).
`server.getProviderUsage` and `server.refreshProviderUsage` answer an omitted
provider list with Claude and Codex alone so older clients never trigger
Antigravity reads. Servers advertise `antigravityUsageAccess: true` in their
environment descriptor (`GET /api/environment`, lifecycle descriptor, and
`server.getConfig`). When a request explicitly names `antigravity` and
`usageAccess.antigravity` is `"allow"`, the server probes `agy --version`
(1.1.11+) and `agy --help` for `--settings` support, runs
`agy --settings '{"disableSlashCommands":false}' -p "/usage" --output-format json`
inside a scratch directory with `ProcessAttributionRegistry` attribution, and
enforces a per-provider five-minute floor across both automatic and forced
refreshes without consuming the 30-second Claude/Codex refresh throttle.
Revoking consent cancels any in-flight attempt and clears the cached snapshot
without resetting the five-minute floor. Clients connected to servers lacking
`antigravityUsageAccess` render Antigravity usage as unavailable with no
consent prompt and send zero Antigravity refresh RPCs. Antigravity quota limits
and reset times also continue to be classified in-band from active `agy acp`
chat sessions (`session/update` `agent_message_chunk` notices and
`session/prompt` quota errors) and surfaced as a single in-chat usage-limit
notice per turn.

Forced refresh changes admission only. It does not authorize credential
mutation or account management: provider usage fetchers remain observers of
the local provider CLI's account. The client waits for the refresh command to
settle before refreshing the query, so a committed snapshot is not displayed
one cycle late. Background status-bar polling is single-flighted separately
from a forced manual request; repeated manual activation still shares one
manual request per environment.

## Worktree removal flow

`worktree.remove` refuses with `WorktreeRemovalError { reason: "session-running" }`
and "Stop the running session before deleting this worktree." when any session
it would stop has projected status `running` or `starting` **and** the provider
supervisor holds a live session for that thread. The check asks the supervisor
only about threads with those projected statuses; a liveness lookup failure
also refuses removal with `session-running`. A stale projection without a live
session no longer blocks deletion. This includes workspace-loss cleanup, whose
`stop_session` does not settle the projected status. After resolving
workspace ownership, an early check verifies the known checkout threads before
marking the workspace `Removing`. Prepared retries skip this early check so
their verified post-Git state can be resolved.

After plan validation and Git preflight, the authoritative check waits up to
five seconds for existing workspace admissions to drain while `Removing`
refuses new admissions. A drain timeout returns the same typed refusal. The
check resolves the quiescer's full thread set, including other projects sharing
the repository, and checks their projected statuses and provider liveness before
durable removal preparation, quiesce, or Git mutation. Refusal drops the removal guard and
restores availability without stopping sessions or deleting the checkout.
Cancellation is checked before quiesce and again afterward, before the trusted
repository anchor is re-resolved and Git mutation starts.

The authoritative check is bypassed only for a prepared retry in
`delete-git-worktree` mode whose target is verified `missing-unregistered`:
Git already succeeded, and durable detach must finish even with a running
session row. Accepted receipts replay before either check. The foreground
quiesce and its reaper retries suspend a current provider session only when its
projection is neither `running` nor `starting`, has no active turn, and the
supervisor has no active delivery generation. Suspension shuts down the driver
and retains its resume cursor in a `suspended` runtime row. Other current
sessions are stopped; `worktree.removeFromBibCode` retains its detach-only
behavior, including stopping running sessions. Pending, queued, and uncertain
deliveries alone do not cause the session refusal.

Both removal RPCs tombstone the owner and its panels through the shared
`thread.deleted` transaction, which also deletes each deleted thread's provider
runtime row regardless of status. Other threads retain their rows. Suspension
uses an atomic conditional upsert that refuses to recreate or update runtime
state after thread deletion, so a late reaper attempt cannot leave an orphan.

If removal fails or is cancelled after quiesce, idle provider conversations
remain resumable on the next send. Terminals stay closed with their history
kept and can be restarted when the checkout is available. A partially completed
filesystem removal cannot be undone; a prepared retry completes durable detach
after verified Git removal.

`vcs.removeWorktree` is a server-held terminal, persistence, and filesystem
critical section. `ownerThreadId` identifies the workspace owner, and the
production server verifies its persisted project and worktree path. `threadIds`
must include that owner and helps invalidate known generations, while the authoritative fence
is also keyed by lexical and canonical target paths (including Windows junction
aliases) and discovers every server-known terminal under it. The server installs
the fence before closing terminals, invalidates
an open already in flight, rejects later open, attach, and restart operations,
and retains the fence until Git removal and its durable receipt settle. Once
admitted, that owned task finishes even if its initiating RPC is interrupted or
disconnected: it retains a clone of the RPC mutation permit, is tracked by the
production runtime, and is drained before maintenance or shutdown can complete.
A failed operation drops the fence so an explicit retry can launch terminals
again.

The server writes a random identity durably into the linked worktree's Git
administrative directory and root, then persists a
`worktree_removal_receipts` row keyed by the owner thread. The repository
revalidates that identity and the exact linked-worktree `.git` backlink inside
the removal transaction. On Windows it atomically moves the admitted directory
through its delete-capable filesystem handle, rather than resolving the source
name a second time, to a
deterministic nonce-bound quarantine and creates a minimal identity-checked
tombstone at the registered path. On Windows tombstone creation atomically
returns the same delete-capable directory handle used by the transaction; there
is no create-then-reopen gap, and its no-delete parent handle remains held while
the marker and Git backlink are initialized. The checkout quarantine,
tombstone, and administrative quarantine handles remain owned continuously
through deregistration and final deletion; path absence after admission is
never accepted as cleanup success. While a no-delete filesystem handle pins that
tombstone, the server atomically moves the nonce-verified administrative
directory out of Git's `worktrees` namespace; it never issues a path-based Git
delete that could target a replacement. Recursive cleanup pins each verified
directory object against name rebinding, verifies every Windows descendant by
file identity before deleting it, never follows reparse points such as
junctions at either the root or descendant level, and deletes the now-empty root
through its bound handle. An empty
registered path without the transaction marker fails closed instead of being
treated as a recoverable tombstone. Durable marker publication still uses a
write-through rename. A terminal or external process that still owns the
checkout as its current directory makes quarantine admission fail without
deleting checkout contents or changing Git registration. Interrupted attempts
recover the deterministic quarantine rather than treating path absence as
success. The browser still performs thread deletion after the VCS result. After
cleanup succeeds, the receipt moves to `removed`; a later retry after a
thread-deletion failure returns success without inspecting or deleting a
replacement that now occupies the old path.

## Failure diagnostics and elapsed timing

The configured local `TraceDiagnosticsStore` records failed unary handlers and
terminal domain failures from stacked Git actions. Unary registration owns its
handler timer. The stacked-action owner records the failure before converting
it to an `action_failed` progress chunk; generic stream transport does not infer
domain errors from arbitrary message bodies. Both owners reuse the registry's
configured recorder and preserve the original result if diagnostic writing fails.

Process errors provide private closed failure facts to source-control and Git
Manager error mapping. User-facing launch messages may contain a known tool
label and numeric OS error, but never raw error sources, command arguments or
process output. A not-found launch category does not assert that the executable
is absent rather than a required directory or interpreter.

Native trace records and responses add optional `durationMeasured` on occurrences
and recent failures, and `measuredCount` on span summaries. Existing finite numeric
duration fields remain compatible with older clients. New failures measure
server-handler/action elapsed time with the monotonic clock before logging;
untimed events are explicitly unmeasured. Unmarked legacy zero durations are
unavailable, while positive legacy durations remain measured. Unknown samples
retain their failure/count evidence but do not contribute to latency statistics
or slow rankings. An older server's summary lacks a known measured denominator,
so current clients display its summary timing as unavailable.

## Diagnostic logs download

`server.downloadDiagnosticLogs` (`diagnostics:read`, which `orchestration:read`
satisfies; a stream) sends the
server's redacted diagnostic bundle over the connection that asks for it, so a
remote environment's archive needs no HTTP route of its own and stays inside a
pinned connection's Noise channel (#194). Its schemas are in
[`server.ts`](../../packages/contracts/src/server.ts); the server side is
[`diagnostic_logs_rpc.rs`](../../apps/server/src/production/diagnostic_logs_rpc.rs)
and the client side
[`client-runtime/src/diagnostics/logs.ts`](../../packages/client-runtime/src/diagnostics/logs.ts).

- **Request:** `frontendLog` (the client's bounded warning/error snapshot) and
  optional `includeCrashDumps`. Dumps also need `orchestration:operate` of the
  same session, checked in the handler before anything is built; a refusal is
  the usual `EnvironmentAuthorizationError`.
- **Items:** one `Started` (`fileName`, `byteLength`, `manifest`), then `Data`
  items of base64 carrying at most 64 KiB each, then completion. Each item
  rides alone in its chunk, so the client's `Ack` paces the download and other
  replies go out between items. An item the client does not take within 60 s
  (a link under about 1 KiB/s, or a client that stopped acknowledging) ends the
  request and releases the archive.
- **Failures:** `DiagnosticLogsError` with `reason` `invalid`, `build-failed`,
  or `too-large` (over 20 MiB, refused before any item).
- **Client checks:** it sends the request only to a server advertising
  `capabilities.diagnosticLogs`, and fails closed: the connection's
  `server.getConfig` must report a `storageInstanceId`, the manifest must name
  the same one, `Started` must come first and once, and each item's encoded
  length is checked against the item bound and the bytes still due before it
  is decoded into the one output buffer. A stream that ends short or fails
  saves nothing.

The handler waits only on local disk reads and compression; it is timed to its
first item like every stream, which is log-only, so it is not in
`is_long_running`.

## Diagnostic logs relay

`bibcode diagnostics download` reaches a connected environment through the
desktop app, which holds the connection (#201). Three methods serve the app's
side, all requiring `access:write` and, in the handler, the desktop app's own
session (subject `desktop-bootstrap`); any other session is refused with
`DiagnosticLogsRelayError` `not-desktop`. The server side is
[`diagnostic_logs_relay.rs`](../../apps/server/src/production/diagnostic_logs_relay.rs),
the app side
[`client-runtime/src/diagnostics/relay.ts`](../../packages/client-runtime/src/diagnostics/relay.ts)
and [`apps/web/src/diagnostics/`](../../apps/web/src/diagnostics/), and the
command [`relay_cli.rs`](../../apps/server/src/diagnostics/relay_cli.rs).

- **`server.subscribeDiagnosticLogsRelay`** (stream): the waiting request on
  subscribing, then `Pending { requestId, environment, includeCrashDumps,
  code, outputDirectory }` for each new one (the environment as typed, the
  code the command printed, and its output directory, all for the prompt),
  `Claimed { requestId }` once a window took it, and `Closed { requestId }`
  when it ends. A new `requestId` is minted for every request.
- **`server.claimDiagnosticLogsRelay { requestId }`** → `{ claimed }`: binds a
  waiting request to the calling session and connection; `false` when it is
  taken or over.
- **`server.sendDiagnosticLogsRelayItem { requestId, item }`**: `Denied` or
  `Failed { reason, message }` alone, or `Started`, `Data`
  (base64, at most 64 KiB) and `Finished`, checked against the order, the
  20 MiB archive bound, the archive-name shape and the declared length. It
  answers once the command read the previous item, so the server holds at most
  one. An item from another connection, or for a request that is over, is
  `stale`; one for a request whose command left is `cancelled`; a broken order
  or bound is `invalid` and ends the request.

The command's side is `POST /api/diagnostics/relay` with `{ environment,
includeCrashDumps, code, outputDirectory }`, accepted only from a peer on this
machine, without forwarding headers, with the per-boot token of the state
directory's `diagnostics-relay.json`, and only when no field holds a control
character. It answers one JSON line per step (`waiting`, `started`, `data`,
`finished`, `denied`, `failed`, or `ended` with `busy`, `cooling-down`,
`no-app`, `expired`, `connection-lost`, `stalled` or `invalid`). The
subscription waits on a person and the send call on the command, so those two
are in `is_long_running`; the claim only takes a lock and is not. Deadlines and
outcomes are in
[Observability](../operations/observability.md#from-the-command-line).

## Profiler timing and client reports

The [Profiler](./overview.md#profiler) adds two unary methods, whose schemas are
in [`profiler.ts`](../../packages/contracts/src/profiler.ts). A server advertises
them with the environment descriptor's `capabilities.profiler`, which decodes as
`false` for an older server. Clients send neither method, poll no status, and
start no collector for an environment without it, because an older server
answers an unknown method with a connection-level defect: it fails every request
in flight on that connection and silences its config stream while the socket
stays open. An older server also stores and echoes back an `enableProfiler: true`
it never acts on, so clients ignore that setting without the capability. A
client that still receives `Unknown request tag: server.getProfilerStatus` or
`server.reportProfilerClientBatch` treats it as a permanent refusal for that
environment.

| RPC                                | Scope                   | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `server.getProfilerStatus`         | `orchestration:read`    | `ProfilerStatus`: `enabled`, `recordingSince`, `diskBytes`, `eventCount`, `droppedEvents`, `lastCrashAt`, `capabilities` (`nativeDumps`, `osCrashRecords`, and `storage`: `ok`, `failing`, or `locked` when another process records to the folder), and the 20 newest findings without evidence. It reads the profiler directory on a blocking thread.                                                                                                                                                                                                                                                                                          |
| `server.reportProfilerClientBatch` | `orchestration:operate` | One client batch. It answers `{ accepted: true }` once recorded, `{ accepted: false }` while the profiler is off, and `{ accepted: false, reason: "too-frequent" }`, with nothing written, for a batch within 5 s of the same `clientId`'s previous one (the collector sends every 10 s, and a caught render error as soon as this pacing allows; the last 256 client ids are remembered). A batch over 64 KiB, with more than 64 records or histograms, or with more than 8 render errors fails with `ProfilerClientBatchTooLarge`, an invalid field with `ProfilerClientBatchInvalid`, before the toggle is checked and with nothing written. |

### Server timing

While the profiler is on, the unary `register` wrapper in `rpc/session.rs` times
every handler from its start, and a stream is timed to its first item with the
outcome `first-item`. `git.runStackedAction` reports a failed step inside a
successful stream, so its terminal outcome is recorded separately as a
`git.stacked-action` event (see
[Detectors and watches](./overview.md#detectors-and-watches)). With the profiler off the timer reads, inserts, and
allocates nothing. Each `(method, outcome)` has a window of six 5-minute slots on
the monotonic clock, each holding 100 log-scale buckets that grow by a factor of
1.12. The five finished slots are the baseline; the current one is excluded.

- **Absolute tiers raise findings.** A unary request that takes at least 1 s
  raises an `rpc.slow` finding of severity warn, and one of at least 10 s an
  error. The detector raises them on its 5 s tick, one per `(method, outcome)`,
  so a finding lags its request by up to 5 s.
- **The relative tier is log-only.** After 100 baseline samples, a request over
  max(3 × p95, floor) is written as an `rpc.timing` event with
  `tier: "relative"` and never becomes a finding. The floor is 250 ms, or 1 s
  for background methods (`git.`, `vcs.`, `worktree.`, `pullRequests.`, and
  `server.refresh` prefixes, and `projects.searchEntries`). It is promoted to
  findings only once each method has a baseline from real sessions.
- Every request over a tier writes an `rpc.timing` event with its method,
  outcome, duration, tier, baseline p95, sample count, and correlation ID.
- **Long-running methods** wait on networks, hosting services, provider CLIs,
  model calls, or setup hooks. The list is `is_long_running` in
  [`latency.rs`](../../apps/server/src/diagnostics/profiler/latency.rs): repository
  clone, publish, lookup, and discovery (`vcs.clone`,
  `sourceControl.cloneRepository`, `publishRepository`, and `lookupRepository`,
  and `server.discoverSourceControl`); `vcs.pull` and `vcs.generateCommitMessage`;
  `git.signIn`, which waits on a person for up to 10 minutes and has its own 660 s
  hang budget;
  `gitManager.commit`, `gitManager.getRemoteTags`, and
  `gitManager.listPullRequests`; `git.resolvePullRequest` and
  `git.preparePullRequestThread`; the pull request reads and actions
  `pullRequests.checkout`, `runAction`, `list`, `get`, `getTimeline`,
  `getCommits`, `getChecks`, `getFiles`, `getContext`, `getVocabulary`, and
  `getCreateDefaults`; `updater.check` and `updater.install`;
  `server.updateProvider`, `server.updateTool`, `server.refreshProviders`, and
  `server.refreshProviderUsage`; `worktree.createManaged` and `worktree.remove`
  (which deletes the whole tree, dependencies and build output included); and
  `agentSessions.import` and `agentSessions.openInPanel` (a whole transcript
  read and a wait on the project mutation lock), and
  `sendRequests.getTerminalOutput` (a Codex AI Terminal's conversation waits on Codex for up to
  5 seconds). `agentSessions.listForThread`
  stays out: its per-request budget bounds it, so a slow listing is a finding.
  They still emit `rpc.timing`, but never raise `rpc.slow` or count toward
  saturation.
- **Hangs.** Each 5 s tick checks the unary requests still in flight. One past
  its budget, 10 s, 300 s for a long-running method or 660 s for `git.signIn`, raises one `rpc.hang`
  finding (error) before it finishes. Streams are log-only and never hang-checked,
  because an event stream may wait any time for its first item.
- **Saturation.** When five or more distinct methods are slow in the same tick,
  one `rpc.saturation` finding replaces their `rpc.slow` findings.
- **Histograms.** Each finished slot is written as one `rpc.histogram` event per
  `(method, outcome)`.
- **Fences.** A request in flight across a profiler stop and start is not
  measured. On Windows the monotonic clock counts suspended time, so a detector
  tick more than 30 s late means the machine slept, and the requests spanning it
  are discarded. Elsewhere the clock stops during a suspend, so a late tick is a
  stall that the hang check reports.

### Correlation join

The wire request ID is not visible to the client's observer, and one trace spans
several RPCs, so neither can match a client measurement to the server's. While
the profiler is on for an environment, the client therefore sends a per-request
correlation ID, `<clientId>:<counter>`, in the `x-bibcode-profiler-rid` RPC
header. The server keeps the last 4,096 `(correlationId, method, serverMs,
queuedMs)` entries, ignoring IDs over 64 bytes. A client record joins only an
entry with its correlation ID and the same method; there is no time-based
fallback. An unjoined record has `joinedBy: "none"` and `slowPart: "unknown"`.

A joined record splits the client's wait into `serverMs`, `networkMs = rttMs −
serverMs`, and `renderMs`, and the largest part names the slow part: `server`,
`network`, or `render`. The session loop has no frame-receipt instant yet, so
queue time is not measured: `queuedMs` is `null` in events and 0 in the join
log, and server queueing counts as network. Only durations cross the wire,
never timestamps.

### Client collector

[`clientCollector.ts`](../../apps/web/src/profiler/clientCollector.ts) observes
every RPC through the environment request observer. It measures only while at
least one connected environment has `capabilities.profiler` and its
`enableProfiler` on, and then records:

- the round trip of each request, and its render time, from the response to the
  second animation frame after it;
- main-thread stalls, from Long Animation Frames where the engine supports them
  (WebView2, Chromium), and elsewhere from a 500 ms heartbeat that counts more
  than 50 ms of lateness as a stall, pauses while the page is hidden, and counts
  no stalls for a run of beats that each arrive about 500 ms late (WebKit
  delivering the page's timers 1 s apart);
- slow interactions from Event Timing, over 104 ms, where supported; and
- the JavaScript heap where `performance.memory` exists (Chromium).

Every 10 s it sends each profiled environment at most one batch, with one
upload in flight per environment. A batch carries per-method histograms in the
server's buckets, individual records for requests over 250 ms, stall and
interaction totals, the heap size, and the capabilities it detected. Request
data goes only to the environment that served the request; stalls,
interactions, and heap go to every profiled environment. A sample that spans a
visibility change or a sleep is dropped. A sleep shows as the wall clock
running more than 5 s ahead of the monotonic clock; with Long Animation Frames,
whose engines count sleep in the monotonic clock, a heartbeat over 60 s late
counts too. An authorization refusal, or an older server's unknown-method
defect, stops reporting to that environment for the session; every other failure
is swallowed, so profiling never surfaces an error. The batch RPC is excluded from the slow-request acknowledgement
indicator.

The server drops records and histograms of methods it does not serve. Each
record becomes a `client.request` event, and each batch a `client.batch` event,
under the source `client:<clientId>`. Findings from a batch use the source
`client`:

- `rpc.slow` when a record's round trip plus render crosses an absolute tier,
  unless its method is long-running, with the slow part in the fingerprint;
- `client.stall` (warn) when stalls add up to more than 1 s in the batch; and
- `client.interaction` (warn) when the slowest interaction took over 500 ms.

[Remote environments](./remote.md#profiler-data) describes where reports go when
a client is connected to several environments.

### Connection ends

When a session ends, plain or E2EE, the session loop classifies why from its own
side: a client close frame (`client-liveness-timeout` for code 4408,
`client-closed` otherwise), a socket that ended without one (`client-gone`), a
client `Eof` (`client-eof`), the heartbeat (`heartbeat-timeout`), a writer
failure (`writer-stalled`, `writer-closed`, `writer-failed`), or the server
(`server`). `ConnectionLiveness` keeps the connection's start, its last inbound
frame, the end of its last outbound RPC message (heartbeat Pings excluded), and
the longest wait of a queued data message before its write began. Every
abnormal end writes one info log line, `RPC connection ended`, with those
durations, the queue depth, the requests in flight and the client id; a
1000 or 1001 close, an `Eof`, and a server-side end log at debug level.

While the profiler is on, the same end is an `rpc.disconnect` event. The
session also notes the client id of its first request that carries the
correlation header; when that client's previous connection ended in this
process, it writes `rpc.reconnect` with the gap between them. The last 256
disconnected clients are remembered. The fields are in the
[events reference](../skills/bibcode-profiler/references/events.md#rpcdisconnect).

## Device previews flow

[Device previews](./overview.md#device-previews) add eight methods, registered
in `production/device_rpc.rs` through the session wrappers. Each first checks
`DeviceManager::enabled()` and fails with `DevicePreviewsDisabledError` while
`enableDevicePreviews` is off; a stream fails at subscribe. Other failures are
the typed `DeviceRpcError` union in `packages/contracts/src/device.ts`.

| Method                     | Kind   | Scope                   | Payload and result                                                                                        |
| -------------------------- | ------ | ----------------------- | --------------------------------------------------------------------------------------------------------- |
| `device.subscribeCatalog`  | stream | `orchestration:read`    | The current catalog (per platform: availability and images; devices in open order), then every change.    |
| `device.refreshCatalog`    | unary  | `orchestration:read`    | `{}`; reruns every platform's discovery past its 30 s cache. Changes arrive on `device.subscribeCatalog`. |
| `device.open`              | unary  | `orchestration:operate` | `{ platform, imageId, threadId? }` → `{ deviceId }` at `starting`, or the image's running device's id.    |
| `device.close`             | unary  | `orchestration:operate` | `{ deviceId }`; returns once the device has ended (up to the 10 s stop timeout).                          |
| `device.input`             | unary  | `orchestration:operate` | `{ deviceId, events }`: 1 to 64 touch, key, or text events. The client keeps one batch in flight.         |
| `device.rotate`            | unary  | `orchestration:operate` | `{ deviceId, orientation }` → `{ orientation }` the device ended in; the catalog shows what it reports.   |
| `device.subscribeFrames`   | stream | `orchestration:read`    | `{ deviceId }` → JPEG frames `{ seq, width, height, orientation, jpegBase64 }`, conflated to the latest.  |
| `device.createMediaTicket` | unary  | `orchestration:read`    | `{ deviceId }` → `{ ticket, expiresAtMs }` for one H.264 media socket on this connection's channel.       |

`device.open`, `device.refreshCatalog`, `device.close`, `device.input`, and
`device.rotate` are in the profiler's `is_long_running` list, because they wait
on discovery or the emulator: `emulator -list-avds` and `simctl` (with the Xcode
probes on macOS), `check_available`'s `simctl list` (up to 15 s), a stop (up to
10 s), a stalled input stream (up to 5 s), and reading back a rotation (about
2.5 s on Android, 1.2 s on iOS).

`device.open`'s optional `threadId` names the root thread the device is for (a
chat panel's host, else the thread). The server trims it, refuses a blank one
with `DeviceInputError`, publishes it as the snapshot's `threadId`, and refuses
a recently deleted thread with `DeviceNotFoundError`. Boot progress arrives in
the catalog. An image whose device is starting, booting, or ready returns that
device and keeps its owner; a stopping one fails with `DeviceNotReadyError`;
a fifth live device fails with `DeviceLimitError`. Older servers ignore
`threadId` and run one device per platform; older clients strip the snapshot's
`threadId`, so neither needs a capability.

`device.refreshCatalog` is newer than the other device methods, so servers that
have it also advertise the `deviceCatalogRefresh` capability (decoded `false`
when absent). Clients call it only when that capability is on: an older server
answers an unknown method with a connection-level defect that fails every
request in flight and silences the config stream.

H.264 video does not travel over RPC. The ticket from
`device.createMediaTicket` opens `/api/device-media` or
`/api/device-media-e2ee`, as described in
[Device media sockets](./remote.md#device-media-sockets).

## Invariants

- The server owns one durable FIFO per thread. Reloads, disconnects, and server
  restarts preserve queued rows in order; queued rows never become uncertain
  merely because the server restarted.
- Queued messages never look like work: no turn-start event, pending turn,
  session-status change, or sidebar Working state is created by enqueueing.
- Automatic promotion sends only the oldest unheld message into a `ready`
  session, with no outstanding approval, question, or active delivery. Interrupt
  and error settles hold queued rows; a later ready event does not clear holds.
- Promotion snapshots no new user choices: the enqueued model and modes are
  retained, while the message timestamp becomes the promotion time.
- Steering uses the provider's native operation and attributes the message to
  its runtime turn without starting a second BiBCode turn. Codex preserves the
  active turn ID; Claude attributes its matching echo to the runtime turn
  current when that echo arrives.
- Cancel never discards user text. It withdraws the queued message and restores
  it to the cancelling client's draft. Stop drains queued text in FIFO order
  before interrupting; unavailable attachments and failed cancellations remain
  visible to the user.
- Contracts define the wire; server and client fixtures guard compatibility.
- A person's request (`personSend`) is admitted only from the person-send path: never from an
  agent actor, never with a source thread, and never with a source outside the target's project.
  The request row keeps the sizes of the note and attachments, never their text (the text is the
  target's own message, or a terminal's mailbox row), and the answer, cut at 48,000 characters.
- An agent message and its queue entry are written in one transaction, and its status only moves
  forward: a terminal status (`completed`, `cancelled`, `failed`) is never left. The claim gate
  decides each delivery at the moment of the claim, so the setting, the mode ceiling and an open
  approval or question are checked there, not only when the message was sent.
- An AI Terminal receives agent mail only through its own mailbox. BiBCode types nothing but the
  fixed pointer line into a terminal, once per ready period, only under a write permit decided at
  the PTY write, and never any message text. A credential names one process of one terminal and
  is refused once another process holds that terminal.
- One connection supervisor owns reconnects. The Effect RPC protocol does not
  retry sockets independently.
- Authorization is checked at each HTTP route or RPC method, not inferred from
  successful authentication alone.
- Device H.264 media is the only application traffic outside typed RPC. It is
  admitted by a single-use ticket minted over typed RPC and bound to that
  session, device, and channel, and it is Noise-encrypted on pinned profiles.
- `GET /api/assets/{token}/{path}` serves workspace files, chat attachments and
  project icons. `assets.createUrl` mints a one-hour HMAC capability for one
  resource. A `workspace-file` request is checked at issue time: the path must
  resolve to a regular file inside the thread's normalized workspace root (no
  traversal, no link out of it) and have an allowed extension. Images (including
  SVG) and audio (`flac`, `m4a`, `mp3`, `oga`, `ogg`, `wav`, `webm`) get an
  exact-file capability that reaches no sibling; HTML and PDF get a sibling
  capability for their directory. Every response is `nosniff` with a
  `mime_guess` content type and at most 10 MiB (`MAX_ATTACHMENT_BYTES`): a file
  over the cap is refused from its size before any read, as `413
  AssetTooLargeError`, and the read is bounded again for a file that grew. HTML
  gets `sandbox allow-scripts allow-forms allow-popups`; SVG and any XML type get
  `default-src 'none'; style-src 'unsafe-inline'; sandbox`; images, audio and
  PDF get no policy. The Files panel (`FileMediaPreview`) fetches the bytes
  through the capability URL (`connect-src` already reaches the environment, so
  this works on a relay or LAN host too), refuses a 413 or a body past 10 MiB,
  and renders from a `blob:` URL it creates: `<img>`, `<audio>` and `<embed>`
  (PDF only). The URL is revoked on unmount and when the asset URL changes, and
  the fetch is `no-cache` and credential-free, so a file saved since the last
  view is read again. SVG goes through `<img>` only, which runs no script
  whatever the file holds. The page policies (`tauri.conf.json` `csp` and
  `devCsp`, and the server's `CONTENT_SECURITY_POLICY_VALUE`) therefore add
  exactly `media-src 'self' blob:`, `object-src blob:` (was `'none'`) and
  `blob:` in `frame-src` (Chromium loads a PDF `<embed>` in a frame), with
  `img-src` already allowing `blob:`; an environment origin is deliberately not
  an image, media or object source. `scripts/tauri-hardening.test.ts` and the
  server's `the_ui_may_play_media_and_objects_from_blob_urls_only` pin them. The
  signed URL is reissued by the asset atom's refresh interval, well before the
  hour ends. No asset bytes or tokens enter profiler records or logs.
- `GET`/`POST /api/transfers/{token}` authenticate with a five-minute HMAC
  token minted by `projects.createDownloadUrl` (read scope) or
  `projects.createUploadUrl` (operate scope) while those RPCs hold the
  workspace path lease. Transfer and asset tokens share the server secret but
  not the MAC input: each signature covers a purpose string, so an asset
  capability can never redeem as a transfer capability, and the reverse.
  A download token names one file or folder under a normalized workspace root.
  A folder is sized against the archive limits when its URL is minted, so an
  oversized folder is refused as a `ProjectTransferError` the panel can show;
  the route repeats the pre-scan before streaming because the tree can grow
  between mint and redemption. A file download carries `Content-Length`; a zip
  is produced as it streams and stays chunked. Archive producer failures fail the
  response stream rather than ending it successfully with a partial ZIP. Desktop
  clients choose the destination before minting the download URL, so time spent
  in the native picker does not consume the token lifetime. Native download
  failures preserve bounded server error details and recovery guidance; transfer
  capability URLs are excluded from error messages and logs. `Content-Disposition` names the
  entry with an ASCII-safe `filename` plus an RFC 5987 `filename*`, because a
  raw non-ASCII or control byte is not a legal header value and would fail the
  whole response. One file-name policy (`transfer::upload`) governs both
  directions: a plain, non-empty name with no path separator or control
  character, within the 255-byte path-component limit. The `.part` sibling is
  sized separately by `partial_transfer_file_name`, which echoes only as much
  of the name as its own budget allows, so the partial never constrains the
  name a user may upload. The additional Windows rules (`< > : " | ? *`, a trailing dot or
  space, the reserved device names) are applied for the filesystem that will
  store the file, not the host asking — the upload route applies them only when
  the server itself runs on Windows, and a Windows desktop host renames a
  download it cannot store rather than refusing it, so a workspace file
  legitimately named `report:v2.txt` on Linux stays transferable. An upload token names one
  directory, one file name, and a byte cap: `POST /api/transfers/{token}` takes
  the name from the token, so a leaked URL can write only that one file, and a
  `?name=` that disagrees with the token is refused with 400 rather than
  honoured. Uploads reserve the target name, stream into a per-invocation
  `.part` file, and rename into place, refusing collisions unless
  `overwrite=1`, never replacing directories, and removing the partial and any
  reservation this server created on failure. The upload handler
  invalidates the entries index for that root and notifies the Git status
  broadcaster. Every step of an upload, and a file download, goes through a
  handle on its folder opened without following symlinks below the root
  (`workspace::beneath`). A token an outside agent minted (both mints run with
  the caller's credential) also names the agent's session inside its claims, and
  an upload token can bind `overwrite` (bound `false` refuses `?overwrite=1`
  with 400). The route serves such a token only while that session is live, the
  MCP server and the Files set are on, and for an upload the session's ceiling
  is above read-only; it then runs the transfer under the session's live
  controls (`McpControl::transfer_controls`): a download's body breaks off with
  an error when access ends, and an upload stops while streaming and is checked
  once more before its final rename, removing its partial. An ended access
  answers 404 like an expired token. Such a transfer writes one `mcp_activity`
  row (`files_download` or `files_upload`, with its `transferId`) when it ends.
- Cancellation flows from client interrupt or socket closure until the
  operation's documented handoff. After a durable engine handoff, the
  server-owned lifecycle continues to a terminal receipt while only the caller
  wait is canceled.
- Cancellation flows from client interrupt or socket closure into registered
  handlers and supervised processes. An inline handler is dropped on interrupt
  or teardown instead of observing its token; the supervised runner's drop
  guard then stops the whole process tree (the process group on Unix, the job
  on Windows), as it does for an aborted request task, runtime shutdown, or a
  panic. The guard never waits (tokio reaps the root, the adopting parent reaps
  descendants) and signals only while the root is unreaped, so a run dropped
  after its root was reaped but before its output closed is not signalled; a
  descendant that still holds the pipes then survives until it exits. A failed
  run, which already owns an orderly termination path, still signals its group
  after the root was reaped: a descendant that is still in the group keeps the
  group id reserved, so the kill reaches exactly the stragglers, and only an
  empty group's id could be reused, which takes a PID wrap-around in between.
  Work that must finish cleanup before the caller continues cancels its token
  instead: a clone's owned transfer task stops the process group and removes the
  destination it created. With `detach`, admission into the clone runtime is
  the clone's handoff: caller cancellation (Interrupt, socket teardown, a
  dropped handler) then ends only that caller's wait, and only
  `vcs.cancelClone` or shutdown stops the clone. Without `detach`, a starter's
  cancellation still cancels its clone; a caller that joined a running clone
  never cancels it by leaving.
- Git Manager mutations use the worktree catalog's project-then-repository lock
  order and fail a competing operation with `operation-in-flight`; they do not
  introduce an independent repository lock.
- Git Manager guard text is authored by the server and rendered verbatim by the
  client. A stale client decision never authorizes a mutation.
- Git Manager provider data is requested only by an explicit user refresh; its
  live repository signal performs Git reads only and never polls a provider.
- Worktree removal holds one server terminal-admission fence from terminal
  shutdown through filesystem and Git settlement; client-side teardown alone
  is never the deletion safety boundary.
- Durable orchestration state, not a WebSocket connection, is the recovery
  boundary.
- A refused or unconfirmed turn delivery is visible outside the open thread as
  engine-derived thread state, never by a delivery component writing the
  provider session.
