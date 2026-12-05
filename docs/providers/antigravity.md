# Antigravity

Antigravity is enabled by default in **Settings → Providers** (explicitly saving it
disabled keeps it off). When `agy` is installed and enabled, BiBCode shows
Antigravity in the chat and terminal menus.

BiBCode offers two ways to use it:

- **Antigravity Terminal** launches the `agy` CLI in a provider terminal.
- **Antigravity chat** talks to `agy acp`, which speaks the Agent Client
  Protocol (ACP) over stdio.

Install the Antigravity CLI on the machine running the BiBCode server, then
check it:

```bash
agy --version
```

Chat needs CLI version 1.5.4 or later. The terminal works with older versions.

## Sign in

Sign in inside the CLI itself: run `agy` in a terminal, for example in an
Antigravity Terminal. On a server without a browser, run `agy acp --login`
instead. BiBCode never handles your credentials. If you are not signed in,
Settings and the chat report that state and tell you to sign in first.

If Google has disabled Antigravity for the signed-in account, the CLI answers
with Google's notice that the service was disabled for a violation of its Terms
of Service. BiBCode then fails the message once, without sending it again, with
"Google has disabled Antigravity for this account. Appeal through Google to
restore access." followed by Google's own notice.

## Settings

Antigravity is enabled by default in **Settings → Providers**; toggle it off
there if you do not want to use it, and if `agy` is not on the server's `PATH`,
set **Binary path**. The default is `agy`.

The IDE has shipped a launcher that is also named `agy`. If an old launcher comes
first on `PATH`, BiBCode runs the wrong program, and the version probe cannot
tell them apart. Check which one is found with `command -v agy` (or `where agy`
on Windows) and then `agy --version`. If it is the wrong one, set an absolute
**Binary path**.

## Models and thinking levels

BiBCode has no model list of its own for Antigravity. The models and thinking
levels you can pick come from what the CLI advertises. One stored default model
serves both the chat and the terminal.

## Chat

BiBCode starts `agy acp` in the thread's checkout (passing
`--process-per-session` when BiBCode's built-in HTTP MCP server is configured so
Antigravity exposes HTTP MCP support) and streams replies, tool activity, and
approval requests like the other chat providers. When `agy acp` advertises HTTP
MCP support (`agentCapabilities.mcpCapabilities.http: true`), BiBCode passes its
built-in `bibcode` HTTP MCP server in `session/new`, `session/resume`, and
`session/load`; when the CLI does not advertise HTTP MCP capability, BiBCode
sends an empty `mcpServers` list and starts the session normally.

- **Approval required:** BiBCode sets the CLI's `default` mode and refuses to
  start the session if the CLI does not confirm it.
- **Auto-accept edits:** BiBCode sets the CLI's `accept-edits` mode. The CLI
  edits files without asking and still asks before it runs a command.
- **Full access:** BiBCode sets the CLI's `auto` mode. The CLI then runs tools
  without asking.

If the CLI has not finished starting the session within 60 seconds, the chat
shows "Antigravity is taking longer than usual to start. One of its MCP servers
may not be responding; run `agy mcp list` in a terminal to see which one." and
BiBCode keeps waiting; see [Starting a provider](README.md#starting-a-provider).

BiBCode never answers a permission request with an approval for you, in any mode.
Normally, a request the CLI sends is always shown to you; in a code review panel
running in auto mode (`full-access` and `default`), BiBCode cancels stray
permission requests at once without opening a card (switching the panel to
Supervised or Plan restores normal cards). When you change the mode while the
agent is working, the change applies once the CLI confirms it; use **Stop** to
end the turn at once. If the CLI does not confirm a mode, the next message is
refused until it does.

## Terminal

The Antigravity Terminal starts the CLI with `--dangerously-skip-permissions`,
like the other provider terminals start their CLIs in their bypass mode. The CLI
then runs tools in that terminal without asking. The chat never uses that flag.

The first run of the CLI in a workspace asks a few questions in the terminal.
Answer them there; BiBCode does not answer them for you. It is simplest to open
an Antigravity Terminal once before the first chat.

## Quota and usage-limit notices

Antigravity supports both an **opt-in** status-bar usage meter and in-chat
usage-limit notices:

- **Opt-in status-bar usage meter:** Off by default. Enable **Show Antigravity
  usage** in **Settings → Status bar** and grant **Antigravity usage access**
  for the target environment (defaults to `ask`). BiBCode probes `agy --version`
  (CLI 1.1.11+) and `agy --help` for `--settings` support, then runs
  `agy --settings '{"disableSlashCommands":false}' -p "/usage" --output-format json`
  in an isolated scratch directory so a persistent `disableSlashCommands: true`
  setting can never fall back to a model prompt. If `--settings` is unsupported,
  BiBCode skips `-p` and reports usage as unavailable. Refreshes obey a
  server-enforced five-minute floor across automatic and manual refreshes and
  poll only while the window is visible and focused. BiBCode never reads
  Antigravity OAuth tokens, keyrings, or credential files and never calls
  private quota HTTP endpoints. Servers that do not advertise
  `antigravityUsageAccess` render the meter as unavailable and receive zero
  Antigravity usage refresh RPCs.
- **In-chat usage-limit notices:** When an active `agy acp` chat session reports
  a quota or capacity limit (either as a single-line `⚠` quota notice or as a
  `session/prompt` quota error), BiBCode classifies it into a single in-chat
  usage-limit notice showing the parsed reset time when present. ACP
  `usage_update` notifications continue to report the conversation's
  context-window tokens only.

## Skills and slash commands

Typing `/` in an Antigravity chat opens native slash commands and skills.
BiBCode queries `agy acp` (without sending a prompt) and merges
`available_commands_update` with bounded local skill discovery across
`.agents/skills`, `.agent/skills`, `_agents/skills`, and `_agent/skills` up to
the containing Git root plus `~/.gemini/config/skills`. Matching skills appear
under **Skills** and extra ACP commands appear under **Commands**; when the CLI
is signed out, older, or times out, BiBCode falls back to locally discovered
skills and shows a notice in the menu.

## How often BiBCode contacts the CLI

Reading the model list opens and closes one session in your account. BiBCode
does that when you change Antigravity's settings, when you refresh providers by
hand, and otherwise at most every five minutes.

## Text generation

When Antigravity is selected in **Settings → Text Generation** (defaulting to a
Flash model), BiBCode supports user-clicked one-shot generation for:

- **Commit messages** (`vcs.generateCommitMessage`) — strictly scoped to the
  explicitly selected files (`filePaths` must be non-empty; empty or omitted
  file selections are rejected with zero spawns).
- **Pull request title and body** (`vcs.generatePullRequestContent`) — uses a
  three-dot merge-base branch diff (`base...head`) plus the explicit pending
  commit scope (`stagedIndex` or selected `paths`).
- **Thread titles** (`orchestration.generateThreadTitle`) — accepts only
  `{ threadId }` and reads persisted messages on the server.

Each generation runs **at most one** supervised CLI process with
`agy --input-format stream-json --output-format stream-json --mode plan --sandbox --disable-slash-commands --print-timeout 30s`,
delivering a single fixed-template NDJSON user line over `stdin` (zero prompt
or diff bytes in CLI arguments) from a canonical scratch directory outside every
Git worktree. Clicking **Stop** cancels the RPC and immediately reaps the
subprocess. Before spawning, BiBCode runs a fail-closed isolation pre-flight
verifying sandbox availability, checkout placement outside default-exposed
sandbox mounts, absence of enabled global/plugin/manifest/ancestor hooks or MCP
servers, and absence of filesystem grants covering the checkout.

### Clause 6(b) boundary

BiBCode never exposes `agy` as a general model proxy or arbitrary-prompt
endpoint. No RPC or MCP tool accepts a caller-supplied prompt to forward to
`agy`, and MCP `git_generate_commit_message` remains strictly deterministic
with zero LLM spawns even when Antigravity is selected. BiBCode runs no
background generation and no automatic retry loops.

## Known limits

- A session that cannot be resumed starts fresh.
- BiBCode trusts the configured `agy` binary.
- A second Antigravity instance cannot be added from Settings yet; the add
  button is hidden for every provider.
- A very large single file write can exceed the transport's line limit and end
  the session.

## Account terms

Google's [Antigravity Terms](https://antigravity.google/terms)
([1 Dec 2026 archive](https://web.archive.org/web/20261201050552/https://antigravity.google/terms)) and
[Antigravity FAQ](https://antigravity.google/docs/faq)
([1 Dec 2026 archive](https://web.archive.org/web/20261201050611/https://antigravity.google/docs/faq))
govern CLI use under clause 6:

> "Do not abuse, harm, interfere with, or disrupt the Service. This includes,
> but is not limited to: (a) using entitlements or credentials (such as OAuth
> tokens) provided by the Antigravity service directly within third-party
> software, tools, or services outside the official Antigravity runtime; (b)
> modifying or bypassing the Antigravity runtime, or repurposing the Antigravity
> harness to act as a raw model proxy for an external agent loop or inference
> backend; or (c) sharing, pooling, or reselling individual entitlements across
> multiple users. However, running the unmodified Antigravity harness through
> its supported interfaces—such as wrapping it with a third-party UI (e.g., via
> agent client protocol), calling it as a tool or subagent from another harness,
> using the Antigravity CLI in headless mode, or configuring it through
> supported customization and extension mechanisms (such as custom agents, MCP
> servers, skills, rules, hooks, plugins, or supported prompt extensions)—is
> permitted."

- **Permitted:** Driving your own unmodified official `agy` binary through the
  documented [ACP server](https://antigravity.google/docs/cli/acp) (`agy acp`)
  and headless mode (`agy` stream-JSON / `-p`).
- **Prohibited (clause 6(a)–(c)):**
  - **(a)** Reusing or extracting Antigravity OAuth credentials or tokens
    outside the official `agy` runtime.
  - **(b)** Modifying or bypassing the official `agy` runtime, or repurposing
    it as a raw model proxy or API endpoint.
  - **(c)** Sharing, pooling, or reselling one individual entitlement across
    multiple users.

Google may also gate third-party models in ACP separately by plan or product
tier.

### Host and OS-account isolation boundary

BiBCode invokes `agy` under the BiBCode server process's OS account and
configured provider environment. Pairing another client to the same BiBCode
server shares that host-side CLI profile across chat, usage reads, and text
generation. Multiple people relying on individual entitlements must run
separate isolated BiBCode server instances under separate OS accounts and CLI
profiles rather than sharing one server instance.

Settings → Providers summarizes clause 6 on the Antigravity card while
Antigravity is enabled or installed and links to this section; it never stops
you from keeping Antigravity enabled or turning it off.
