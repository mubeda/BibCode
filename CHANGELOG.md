# Changelog

## [v0.20.0] - 2026-12-07

BiBCode v0.20.0 introduces a redesigned Git Manager with multi-lane commit graphs, branch compare, Worktrees/Stash/Reflog tabs, Repo Overview, and Undo; adds in-file Find (`Mod+F`) across all Files editor modes, native desktop context menus and clipboard bridges (including Linux Wayland Edit actions), Windows UI-thread stack-overflow protection with PE stack-budget verification, Antigravity ACP HTTP MCP forwarding and isolated text generation, remote pairing diagnostics and provider usage consent controls, and fixes across orchestration, terminals, preview, command palette, and pipelines. This release includes PRs #457, #458, #467, #493, #494, #495, #496, #498, and #499 since v0.19.0.

### Git Manager and Source Control

- Redesigned Git Manager with a deterministic `--date-order` multi-lane commit graph, all ref pills, scope-keyed tips (`This branch` / `All branches` / `HEAD`), commit search, bounded three-dot branch comparison and range diffs, unified branch actions, Unified/Split/Wrap diff toolbars, Worktrees/Stash/Reflog tabs (with audited unadopted worktree removal), Repo Overview with batch Fetch/Pull/Push, confirmation-bound multi-step Undo, and keyboard-accessible command search. (#445)
- Preserved partial file staging when committing from the Git Manager Commit tab, surfaced partial-stage row state, fixed Commit tab diff height and form overlap, kept Graph rows/ref pills/search usable at default panel widths, kept branch names readable alongside tinted ahead/behind badges, allowed dismissing failed operation banners, and used provider-aware Pull request / Merge request wording across Git Manager and Pipelines. (#471, #472, #482, #483, #488, #489, #490)
- Source Control **Create/View MR** now opens inside the Pull Request tab with preserved draft state and distinct provider icons. (#450)

### Files editor, Command Palette, and Preview

- Added Find in file (`Mod+F` and toolbar button) across editable rich Markdown (TipTap), read-only rendered Markdown, and virtualized source views with rendered-to-source query continuity and a `Partial preview` indicator on >1 MB truncated files. (#463)
- Kept the Files view toggle and Find button pinned while formatting controls scroll on narrow panels, preserved find focus across read-only/TipTap/truncated/tree surfaces, and synchronized closed `<details>` match counts between rich and read-only Markdown views. (#474, #475, #476)
- Command Palette search now matches full action titles and multi-word queries while preserving keyword ranking. (#477)
- Surfaced rejected desktop preview tab creation as a visible failed state with warning and Reload retry instead of an endless loading bar. (#485)

### Desktop, Clipboard, and Windows Reliability

- Eliminated Windows x64 and ARM64 `0xc00000fd` (`STATUS_STACK_OVERFLOW`) UI-thread IPC crashes by raising the Windows PE stack reserve to 8 MiB, boxing all async desktop commands and heavy startup seams, enforcing fail-closed PE stack-budget verification on Windows `--symbols` builds, and adding an isolated shipped-release Windows smoke harness. (#457)
- Added a release-safe native WebView context-menu policy across main and preview windows on macOS, Windows, and Linux, plus native desktop clipboard text and image bridges (`desktop_bridge_write_clipboard_text`, `desktop_bridge_write_clipboard_image`) with user-visible error toasts on copy failure. (#464, #465, #466, #470)
- Wired Linux Wayland desktop **Edit** menu actions (`Cut`, `Copy`, `Paste`, `Select All`) through `DesktopBridge` with a one-shot paste read gate, wired **Toggle Full Screen** in the **View** menu on Linux and Windows, and used platform-accurate file manager labels (`Finder` on macOS) in the Sidebar **Open in** menu. (#479, #480, #486)

### Providers, Orchestration, Terminals, and Remote

- Added remote pairing startup diagnostics, explicit per-provider usage consent controls, streaming bounded ACP oversized stdout handling, and hardened client connection storage and timeouts. (#444, #446, #447, #448)
- Added Antigravity ACP HTTP MCP server forwarding, opt-in status-bar usage meter with consent persistence, and isolated server-side `agy` text generation for commit messages, PR descriptions, and thread titles. (#452, #453, #454, #455)
- Recovered stuck approval and clarifying-question cards with wire-level `pendingRequestDisposition` (`staleRequestSettled`), emitted declared orchestration dispatch error tags so Add Project displays inline errors instead of raw schema errors, fixed colon-prefixed remote environment IDs (`wsl:`, `ssh:`) in scoped keys, and handled macOS mid-exit `EPERM` during supervised process stop. (#451, #456, #469, #473, #478, #481)
- Added Chat and Terminal file context menus with keyboard menu anchoring to the link cell rect, fixed scaled terminal mirror wheel routing and binary PTY input, added Inbox unknown-row accounting, and passed `--allow-escape-sequences` (with fallback) when fetching GitHub Actions job logs. (#449, #461, #464, #465, #487, #491)
- Claude AI Terminals keep status hooks on Claude Code up to 2.1.337 (verified with the live `PreToolUse` guard proof on build 2.1.337).

### CI, Packaging, and Tests

- Updated five stale packaged desktop UI E2E specs and provisioned Windows E2E fixture `AppData/Roaming` and `AppData/Local` directories. (#484, #492)
- Hardened `CI / Test` and `Release / Preflight` on hosted `ubuntu-24.04` runners by splitting CI test and server build steps (`--lib`, `--bins`, `--tests` at `-j 1`), capping CI web Vitest to 1 worker fork, adding an 8 GiB swapfile backed by in-RAM compressed `zswap` and `earlyoom` runner-protection containment, and publishing live `ci/test-telemetry` plus runner memory and OOM diagnostics. (#494, #495, #496, #498, #499)

## [v0.19.0] - 2026-11-28

BiBCode v0.19.0 adds interactive clarifying-questions cards across Claude, Codex, Cursor, and Antigravity chats, a fixed right-panel icon bar with lazy singletons and embedded project views, inline slash-skill chips and a workspace context strip in the composer, non-cancelling Antigravity turn steering and in-chat quota notices, atomic bracketed terminal pastes, pinned Settings navigation, and cleaner PR lookup and deleted-thread recovery. This release includes PR #436 since v0.18.1.

### Chat, clarifying questions, and composer

- Added an interactive clarifying-questions card and disposition protocol across Claude, Codex, Cursor, and Antigravity chats, supporting multi-question navigation, option selection or custom answers, skip/submit/dismiss dispositions, and safe turn-admission guards for asynchronous answers. (#430, #442)
- Slash-invoked composer skills render as darkened inline chips in both the composer and sent message bubbles across providers, including Antigravity `/` slash skills. (#427)
- Added a muted context strip beneath the composer showing the active host, folder, checkout kind, and branch, inset cleanly to the bottom-left curve of the composer card. (#428)

### Workspace and navigation

- Replaced the right panel's mixed header with a fixed top icon bar (`Files`, `Source Control`, `Diff`, `Pull Request`, `Git Manager`, `Pipelines`, `Device`, `Browser`, `Terminal`), lazy-mounted panel singletons, embedded project views, and a separate dynamic tab strip for open files. (#426)
- Pinned the **Back** button at the top of the Settings sidebar with a clear divider so it stays reachable while scrolling. (#425)

### Providers and Antigravity

- Gated Antigravity concurrent turn steering on `agy >= 1.5.0`, implemented non-cancelling concurrent `session/prompt` steering (including early steer while a turn is starting), and fenced approval steer acceptance against the previous prompt. (#434)
- Removed Antigravity usage-meter polling and surfaced quota updates as in-chat ACP quota notices. (#429)
- Logged sanitized Antigravity ACP transport error reasons and automatically recycled broken ACP sessions on retry. (#433)
- Claude AI Terminals keep status hooks on Claude Code up to 2.1.332 (verified with the live `PreToolUse` guard proof on build 2.1.332).

### Terminals, Source Control, and reliability

- Terminal bracketed pastes are assembled atomically, `\x1b[?2004h` bracketed-paste mode is preserved across replay and `terminal.clear`, long unfinished control sequences survive replay intact, and Antigravity terminal pastes are guarded. (#431)
- Classified open-PR/MR lookup errors, fixed `glab mr list` flags, preserved `prLookupError` across same-branch local status updates, and deduplicated persistent warning log spam. (#432)
- Projected `thread.deleted` in the messages projector and skipped and cleared leftover streaming assistant messages for deleted threads on startup. (#435)

### CI and tests

- Stabilized native process adapter test event ordering when `user-input.resolved` and `session.stderr` arrive concurrently, and flushed macOS FSEvents setup events in `IndexWatch::start` before recording `index.lock` observations.

## [v0.18.1] - 2026-11-26

BiBCode v0.18.1 promotes Antigravity to general availability with native `/` slash skills, runs code reviews autonomously across all active providers without blocking on interactive prompts, simplifies provider authentication display in Settings, and streamlines GitHub Releases to desktop assets only. This release includes PR #424 since v0.18.0.

### Antigravity

- Antigravity is now enabled by default for new installations, its usage indicator is shown in the agent status bar by default, and Preview badges and labels are removed from Settings.
- Antigravity chats now support native `/` slash skills in the composer, merging local workspace and user skills with ACP-advertised commands and keeping capability cache filesystem checks off the settings lock.
- Provider authentication status in Settings now shows plain **Authenticated** without displaying the signed-in account email address.

### Code reviews

- Code reviews started from Source Control or **Send to agent → Review** using Claude, Cursor, OpenCode (V1 and V2), or Antigravity now launch in non-prompting auto mode and automatically decline or cancel stray permission or question prompts so reviews run to completion without stalling.
- Codex code reviews continue to use Codex's read-only sandbox with the locked **Read-only review** indicator.

### Releases and packaging

- GitHub Releases now build, verify, and publish desktop assets only—six platform installers, six Breakpad symbol archives, and nine signed updater metadata files—removing standalone server archives, Linux `.deb`/`.rpm` packages, and standalone server symbol archives from release output.
- Updated the download page, remote manual-update instructions, profiler symbolication handling, publish-approval draft verification, and release documentation to match desktop-only releases.

## [v0.18.0] - 2026-11-24

BiBCode v0.18.0 adds Antigravity AI Terminal and ACP chat support, remote branch deletion in the Git Manager, desktop and keyboard undo/redo in the Files editor and preview browser, Cursor's parameterized model picker, a Linux software-rendering option for WebKitGTK compositor hangs, and fixes provider startup cancellation, late Stop handling, preview focus return, and AppImage packaging. This release includes PRs #420 and #423 since v0.17.0.

### Antigravity

- Added Antigravity as an AI Terminal and ACP chat provider, with model and effort selection and an opt-in usage indicator in the agent status bar. (#399)
- BiBCode never answers Antigravity permission requests automatically: full access uses the CLI's own `auto` mode, auto-accept-edits uses `accept-edits`, and approval-required uses `default`, with each mode confirmed by the CLI.
- The Antigravity settings card states Google's written position on third-party CLI wrappers on consumer plans, surfaces disabled-account errors distinctly, and reports BiBCode's real version in the ACP handshake.

### Git Manager and Source Control

- Delete a remote branch from the Git Manager branch list. Deletion refuses unsafe configurations (non-standard fetch refspecs, multiple URLs, `pushurl`/`pushInsteadOf`, remote groups, nested remote names, symbolic refs, truncated git output, or `GIT_CONFIG` overrides) and pushes with `--force-with-lease` against the displayed tip. Covers block reasons in dialogs, toolbar sign-in, tag/branch disambiguation, remote default-branch protection, upstream selection, MCP check ordering, and `/HEAD`-suffixed names. (#397, #401–#407)
- **View PR** opens the in-app PR/MR panel when targeting the current repository, while **Open PR in browser** keeps the external browser action. (#400)

### Files editor and preview

- Undo and redo work from keyboard shortcuts and the desktop **Edit** menu across macOS, Windows, and Linux, including `Ctrl+Z` in Linux text fields and inside the preview browser. (#398, #408)
- Closing a preview returns keyboard focus to the main window on Linux and Windows instead of leaving focus on the bare window frame.
- Preview webview calls on macOS no longer leak native retains, the preview browser renders in packaged E2E builds, the main window remains discoverable after opening a preview, and packaged E2E runs no longer probe real host tools. (#409, #410, #417, #418)

### Providers and Stop reliability

- Cursor chats now request the CLI's parameterized model picker so every listed model and option (such as effort or fast variants) can be selected while sending only session-advertised values; older CLIs keep the bracketed fallback and saved bracketed selections remain openable. A stopped Cursor turn ends once and is never resent, and 5 minutes of silence displays a status notice while continuing to wait. (#416)
- Slow provider starts display a notice after 60 s (Cursor, Antigravity) or 120 s (other providers) while continuing to wait. Stop, closing a session, deleting a thread, and shutdown cancel a hung start cleanly without resending or reporting a spurious error.
- Dismissing a queued message cancels only that message's start, and a message dismissed after freezing for delivery is not sent.
- A late Stop naming an already-finished turn is resolved once when committed—returning done without reaching the provider, expiring requests, holding the queue, or disturbing compaction.
- Claude AI Terminals keep status hooks on Claude Code up to 2.1.330.

### Desktop and Linux packaging

- Added a Linux software-rendering setting to mitigate WebKitGTK compositor hangs on affected GPUs. (#411)
- `bibcode://` links launch from an extracted Linux AppDir, foreign AppImage library paths are not inherited, and AppImage helper tooling respects `CARGO_TARGET_DIR`. (#412, #413, #415)
- Cancellation now interrupts supervised subprocess spawn retries on macOS and Linux, and prevents queued Windows spawns from starting (an already-running Windows `CreateProcess` still finishes before the child is stopped). (#414)

### CI and tests

- Seeded packaged upgrade builds drop workspace and patched `portable-pty` Cargo fingerprints between sequential builds so shared target reuse never mixes checkouts, and the racing terminal send-request cancel test counts writes before initiating the send. (#423)

## [v0.17.0] - 2026-11-19

BiBCode v0.17.0 adds Send to agent and agent messaging, approval, question and plan-review cards for Claude chats, read-only Codex chat reviews, a "Codex default" model that follows Codex's own choice, the server's own terminal and new branch and merge actions in the Git Manager, and fixes a Claude turn that stayed "running" after a background task, a chat timeline that jumped to the top and a blank PDF preview on macOS. This release includes PRs #370, #373, #379 and #387 since v0.16.0.

### Send to agent and agent messaging

- **Send to agent** in every chat panel's composer footer and every AI Terminal's toolbar sends a request to another agent of the project: **Review**, **Second opinion**, **Hand off**, **Take over from** or **Message**. A preview shows exactly what is sent (a lead-in, your note and editable attachments, up to 48,000 characters), and nothing is sent until you press **Send**. A row above the composer follows the request (queued, waiting, delivered, read, answered, not answered, cancelled), **Cancel** withdraws one the agent has not taken, and an answer shows a notice whose **Bring back** drafts it into your composer without sending anything. An agent that ran out of context or usage is marked in the menu.
- An AI Terminal can be the source and the target of a request. As a source it attaches your selection, else the CLI's own conversation when BiBCode can read it (Claude's transcript, Codex's newest 20 turns), else the recent output, and the preview says which. As a target it is told with one fixed line once its agent waits for a prompt, and reads the request with `bibcode agent inbox`. A Claude Code terminal counts as waiting only after Claude's own idle notice, which comes once the prompt has waited a while.
- **Agent messaging**, off by default in Settings → Agents → Agent integrations, lets the agents of one project message each other with `agents_list`, `agent_message_send`, `agent_message_reply`, `agent_message_status` and `agent_message_cancel`, and an AI Terminal's agent with `bibcode agent`. A message names its sender in an envelope and shows in the recipient's transcript with a **From agent** chip. An agent can message only an agent that runs with no more access than its own, an exchange stops after 8 hops until you write, a sender may send 30 messages a minute, and a recipient may hold 20 unread ones. Sends, replies and the delivered, read and failed steps are rows of Agent activity with ids, thread titles and states, never message text.
- A side chat's seed and the context handoff after a lost provider session now start with your first message (cut at 4,000 characters) in front of the last 40.
- A message to a Codex agent, in a chat or an AI Terminal, no longer loads a skill: a `$name` in its text gets a zero-width space after the `$`, and the envelope says so in one header line.
- A restarted AI Terminal can no longer read the status of, or cancel, the messages its predecessor sent, and a reply to a message from a terminal that has since restarted is refused instead of reaching the new process.
- A request whose delivery BiBCode could not record before it stopped now ends as **did not answer: BiBCode stopped before it could record the answer** instead of staying queued, and nothing is sent again.
- The recent output a Send to agent attaches from a full-screen terminal app is readable when the terminal is on screen, because it is read from what the terminal shows. A terminal that is not on screen, and Take over from started in a chat, still read the raw output.
- Take over from keeps the newest part of a long terminal conversation instead of its oldest.
- A Cursor or Grok answer chunk that arrives after its turn completed is no longer lost, and `wait_for_thread` no longer returns a reply that is still streaming.
- A terminal attachment or `terminal_read` tail no longer starts with half an escape sequence.
- AI Terminal agent calls (`bibcode agent`) appear in the Profiler's request timings as `agent.<operation>`.
- When the server restarts, a turn that was still running is failed and replies left streaming are settled, so a thread no longer shows a turn that never ends.

### Chats and providers

- A Claude chat on a Claude Code that supports it now asks instead of denying: a tool that needs approval opens the approval card, a question from Claude opens the question card, and plan review stays in BiBCode. **Always allow this session** applies to that session only. (#383)
- A Claude background task that Claude answers inside the current turn no longer leaves a turn "running" with nothing happening. An answer Claude gives by itself after a background agent finishes completes its text, tools and subagent rows without opening a turn, and the working timer restarts when a new turn follows a finished one. (#389)
- Codex no longer names a fixed model. A thread, terminal or setting with no chosen model shows **Codex default** and lets Codex pick. A thread or a saved default that names a retired model moves to the default when it is used, and says so once. (#380)
- A Codex chat review runs in Codex's read-only sandbox without asking before commands, on every launch, restart and resume. The composer shows a disabled **Read-only review** lock. (#376)
- The chat timeline no longer jumps to the top when a turn finishes, and an opened or closed Thinking row or work step keeps its place.
- Opening a Markdown file no longer draws its diagram twice.
- When the desktop app's connection storage does not answer at launch, BiBCode says "Quit BiBCode and open it again" instead of loading forever. (#381)
- A client whose expired or revoked session is pruned is told so. (#374)

### Git, Source Control and worktrees

- The Git Manager toolbar has **New branch** and **Merge <branch> into…**, with disabled states that say why and loading and refresh states. (#388)
- When a pull-request or pipeline read is refused, the Git Manager hides the stale data, on every page and across a reload, until a newer read succeeds. (#377)
- Source Control has a labelled **Review** button, and the **Send to agent** button is prominent in the toolbar. (#382, #386)
- Collapsing a project or environment card in the sidebar hides every card inside it. (#371)
- Planning, removing or detaching a worktree that was already removed says "This worktree was already removed." instead of reporting an error. (#391)
- Source-control discovery probes its tools together, so one slow tool no longer adds its timeout to the others.

### Files and terminals

- The Files panel loads a large project's entries page by page and still shows the whole tree, and a history page with a very large first commit lists its first changed files and counts the rest. (#390)
- The PDF preview is no longer blank on macOS.
- The server's own terminal and dashboard open from the Local rail icon and the server card, and removing a workspace never closes that terminal. (#378)

### Reliability

- Settings, keybindings, the provider list and tools each carry a version in the config stream, so a resync after a lag never shows an older value.
- The Profiler no longer reports stalls for a page that macOS slows down while it is visually idle.

### Providers

- Claude AI Terminals keep status hooks on Claude Code up to 2.1.328.
- A Claude AI Terminal in a BiBCode started from inside a Claude Code session saves its transcript again, so Send to agent attaches its conversation instead of the recent output, because terminals no longer inherit `CLAUDE_CODE_CHILD_SESSION`.

### CI and tests

- CI measures where its build time goes and splits the Windows server tests into their own rows. (#370)
- The auth revoke test waits for the whole reconcile batch instead of racing it. (#373)

## [v0.16.0] - 2026-11-14

BiBCode v0.16.0 adds custom themes, a Host dashboard for each environment, a Review changes button in Source Control and editable rendered Markdown, stops background status reads from taking Git's index lock, keeps terminal sizes correct across panels, displays and windows, and lists this computer's private addresses in Share this host. This release includes PRs #349, #359, #365 and #369 since v0.15.3.

### Diagnostics

- Each environment has a Host dashboard (the environment card's menu, Settings > Remote Servers, and the status bar's Resource Manager) with its host's CPU, memory and volumes, live and since the server started. It lists the volumes it hides and why, shows per-volume statistics, never reads network volumes, and says when the volume list is not answering. Agents can read the same figures with the `host_metrics` MCP tool. (#292)
- The Host dashboard on Linux no longer lists another running BiBCode AppImage's mount, or one a killed instance left behind, as a full read-only volume. (#353)
- A refused pairing offer or pairing credential is now logged as a warning with a fixed reason, so a pairing that fails shows in the server log; the log never holds the offered link or the credential. (#358)
- An expired pairing link, pairing offer or session is refused from the moment it expires. Before, one whose expiry fell on a whole second could still be accepted for up to a second, because expiry times were compared as text. The same text form could delete a signed-in device's refresh token up to a second early. The server now writes every stored timestamp at one fixed width, and re-writes the timestamps a client sends or a session import carries in that form before storing them. (#362, #366)
- With the Profiler on, an error that the "Something went wrong" screen catches is recorded as a `client.render-error` event and grouped in one finding. It holds the error's type, React's error number, component names and the route pattern, never the error's message. (#360)

### Pipelines

- Stage, layer and Jobs headers in the pipeline detail view now read as group labels on their own strip, apart from the job rows below them, in the wide and the stacked layout; each is still one heading with its status, name and job count. (#340)

### Git

- A push that fails for missing credentials on a remote server now says that Git ran on that server, names it, and tells you to run `git push` in a terminal there; Source Control and the Git Manager show the same guidance. (#343)
- Background status reads no longer take Git's index lock, so your own `git add` or `git commit` in a terminal no longer fails with "index.lock: File exists" while BiBCode is open. On Linux and macOS BiBCode asks Git to stop before it forces it; on Windows it forces it as before. Either way it then removes an `index.lock` that its own stopped process left and that nothing else is using, including when it quits. (#341)
- Local status for a worktree is delivered while a stacked action or a Git Manager push, publish, force push or remote branch delete waits on the network. Writes stay one at a time; pull and fetch still wait. (#345)
- The profiler warns about a leftover worktree folder only when it shows worktree evidence, one finding per folder, and the warning ends when the folder is gone. BiBCode records the worktrees it creates, so folders that were never worktrees no longer warn every ten minutes. (#344)
- Create worktree starts fresh every time it opens, after a creation or a close: the last Name, Create From, mode, base override, Advanced, Create more and agent pick no longer come back. Input stays while the dialog is open, and Create more still keeps the project, mode, agent and base override for its batch. (#346)
- Source Control has a **Review changes** button that starts a code review of your branch and its uncommitted changes in a chat panel beside the thread or in an AI Terminal. A Claude review starts in Claude's plan mode, a Codex review runs in Codex's read-only sandbox, other chat agents ask before edits or are only told not to edit, and Settings → Agents and the button's tooltip say which applies. A review's findings offer no Implement. The review prompt can be set per user in Settings → Agents and per project from the button's menu, which also starts a review once with another agent or with added instructions. Mod+Alt+Shift+R starts a review from the keyboard. On Windows, a terminal review gets the prompt with its line breaks as spaces. (#293)
- Sign-in guidance after a failed fetch or push now appears only when Git's own `fatal:` line says it could not read a username, so a commit message or hook output that contains those words no longer triggers it. (#354)
- A pull request that the forge CLI could not look up is no longer asked for again at once on every status change: a failed lookup waits 5 seconds, and a pull request shown for a branch disappears when the lookups keep failing and the last answer is more than 5 minutes old. A status-neutral local change no longer leaves an outdated answer in place, and a lookup that is running when BiBCode quits ends with it. (#355)
- A worktree recreated at the path of a removed one keeps its own creation record, and a record on a volume that is not mounted is no longer deleted by the profiler's worktree audit. A failed worktree creation that is rolled back is now visible to the profiler. (#356)

### Chats

- A new worktree's or project's chat lists only its own provider's models in the composer, before the first message too; to use another provider, add a chat panel from the chat header `+`. A new chat that has not been sent still lists every ready provider. A chat whose provider is disabled or removed now says so above the composer and keeps Send unavailable, and **Add as project** in Files opens the new Main on your Default Agent instead of Codex. (#347)
- Expanding a reasoning row in the chat no longer scrolls the list to its end on Windows. (#351)
- The app no longer falls to the "Something went wrong" screen (React error 185) when a closed branch picker in Git Manager, or a closed model picker, receives a new list, as happened after a branch switch and a fetch in a repository with thousands of branches. (#360)
- The model picker opens with an empty search every time, instead of the text from the last time it was open. (#358)

### Files

- Markdown opens editable in rendered view, with a formatting group in the Files toolbar (paragraph, headings 1 to 5, bold, italic, strikethrough, bullet, numbered and task lists, block quote, a link dialog, Insert image next to the file, collapsible section). Undo and Redo work in both views and a save changes only what you edited; frontmatter and constructs the editor cannot represent stay as written or read-only. (#342)
- Images a Markdown file links by a relative path show in the editable rendered view, read from the project relative to the file, in the desktop app, the browser and remote environments; an inserted image shows at once, and a path outside the project is not read. (#345)
- Ticking a task checkbox in a read-only Markdown or `.mdx` file keeps the file's source Undo history. (#342)
- Mermaid diagrams in an editable rendered Markdown file are drawn again, as one block that is not edited in place; the file's source is kept as written. (#342)
- The Linux AppImage now carries its own GStreamer plugins for the audio Files previews in WAV, MP3, Ogg, WebM and FLAC files, instead of relying on the system's plugins, which its bundled GStreamer cannot load on newer distributions. M4A is not covered: its AAC decoder is not bundled.
- A PDF preview in the Files panel is no longer blocked by the page's content security policy in Chromium-based webviews and browsers: the Windows desktop app, and browser mode in Chrome or Edge.
- A read-only rendered Markdown file (large files, and files the editor cannot change safely) now loads its relative images from the project, as the editable view does. (#358)
- After you allow an update to install, the Files block survives a reload of the window and covers a Files source opened during the install, and the "Installing an update" dialog has **Check again**, which asks the desktop whether the install is still running. (#357)
- While an update you allowed is installing, the remote-update notice's **Manage devices** action is switched off and says it is available when the update finishes, instead of opening Settings underneath the dialog. (#357)
- **Share this host** lists this computer's private addresses (local network, VPN or overlay, and Tailscale) while remote access is still local-only, each marked as enabling remote access; choosing one turns remote access on and makes the code for that address. Before, only "Automatic (LAN)" was offered. (#361)
- On Windows, when BiBCode has no administrator rights and needs its firewall rule, it now asks through the Windows permission prompt when you generate a code, and if you decline it says what is missing and offers **Retry**, instead of failing with a raw error. Without administrator rights BiBCode cannot remove that rule later: turning sharing off returns the server to local-only and may leave the rule in place. A rule that was disabled or changed to block is replaced instead of reused. (#361)
- BiBCode no longer manages Tailscale Serve: the Tailscale HTTPS switch is gone, BiBCode only reads Tailscale addresses, and a Serve address you set up yourself is listed when it answers. (#361)

### Appearance

- Settings > Appearance lists six built-in themes (Tokyo Night, Matrix Dark, Matrix Light, Verdant Light and the existing Light and Dark) and lets you duplicate, edit with a live preview, import, export and delete custom themes, with contrast warnings. New terminal sessions and the pipeline job log can follow the theme's terminal colors, and a theme can also set scrollbars, focus rings, control shadows and selected rows. (#290)
- Clicking a theme row applies it and, when the theme's base differs from the mode on screen, switches the mode with an Undo that restores the previous mode and theme. (#290)
- The left panel draws its repository, environment, primary checkout, worktree and chat rows as five visually distinct levels in every built-in theme, and a theme can style each level. (#290)
- On the desktop app, exporting a theme or plan opens the native Save dialog, and closing, quitting, restarting or installing an update with unsaved Files edits asks first with Save all, Discard and Cancel. (#290, #342)
- On the macOS desktop app, a menu, popover, select or combobox opened over a native browser preview is drawn above it, and the preview is hidden only where the popup covers it. (#358)

### Terminals

- When you return to a Claude AI Terminal on a macOS or Linux server after it printed more than BiBCode keeps for a redraw (1 MiB or 5,000 lines, or 512 KiB in the client), BiBCode asks Claude to redraw its screen, the way it does when resumed, so characters missing from the replay come back. This is a best-effort repaint for Claude terminals BiBCode starts, not a rebuild of the terminal's state; other programs and Windows servers still need a panel resize, and a Claude session you suspended in that terminal resumes. (#348)
- A terminal that kept an old row count, so an AI CLI lost its bottom lines or footer until you changed the panel's width, now corrects itself: the server confirms each size in order with the output, a size it did not apply never resizes the view, and a window whose connection dropped gets the terminal's size back when it reconnects, unless someone typed in the other window meanwhile. (#348)
- A terminal laid out with no width or height, such as a center terminal behind a maximized right panel, keeps its size instead of resizing its program to 2 columns or 1 row. (#348)
- A terminal refits when the display scale changes, for example after moving the window to another display, so a bottom row clipped by the new scale's row height no longer stays cut off until a panel is resized. (#348)
- When resizing a terminal's program fails, BiBCode retries it a few times, so the program no longer keeps its old size, with its bottom rows cut off, until the next panel resize or keypress. (#348)
- Opening, collapsing or dragging a panel no longer resizes its terminal's program to 2 or 5 columns on the way: a terminal takes a new size once its panel holds still for a moment, and a small panel that holds still still sizes it. (#348)
- A terminal that was off-screen or hidden while its program kept printing after its rows shrank comes back showing its last lines and footer, instead of a view stuck rows above them until you changed a panel's size; a terminal you had scrolled up to read stays where you left it. (#348)
- When two windows, for example on two machines, show the same terminal, the window you last used sizes it and the other one shows the whole terminal scaled down to fit instead of cutting off its bottom rows; a window nobody is clicking or typing in, such as an idle server host window, no longer takes the size back when it regains focus, where its web view reports recent input. A click or **Fit to this window** that takes the size leaves the terminal focused, so the first keys you type reach the program. (#348)
- A terminal repaints and refits after a font loads late, and one created after the server's settings arrived no longer keeps a stale picture until a panel is resized. (#348)
- Every terminal counts an emoji as two columns, as programs such as the Claude CLI assume, so their lines no longer drift. (#353)
- **Fit to this window** now says when the server already holds the size, and a terminal no longer shows a transient size change of a few rows right after you return to it. (#353)
- A new terminal tries the WebGL renderer again after an earlier terminal fell back to the standard one. (#353)
- A client uses the typed-last size hand-over only with a server that says it has it, so a client and a server of different versions keep working. (#358)

### Providers

- Claude AI Terminals keep status hooks on Claude Code up to 2.1.323.

## [v0.15.3] - 2026-11-08

BiBCode v0.15.3 guards checkpoint restores in shared checkouts, offers Git Credential Manager sign-in on the desktop, keeps named MCP clients across runs, reworks the Pipelines and Files views, loads pipelines for self-hosted GitLab on any port, and hardens load-sensitive tests and secret scanning. This release includes PR #337 since v0.15.2.

### Checkpoints and Git

- A file restore in a checkout that other chats share is refused while one of them is writing, warns about their changes before restoring, and holds their turns from planning to completion. **Rewind conversation only** rewinds a chat without touching the working tree. (#279)
- A restore can proceed beside a chat on an external OpenCode 2 server you mark **Only BiBCode uses this server**; BiBCode refuses if it sees that server working. (#326)
- BiBCode's Git calls read only a curated set of system Git settings (line endings, symlinks, a recognized Git LFS filter, known credential helpers, TLS settings), so checkpoints run no system hooks, other filters or textconv, LFS files restore and check out with real content, and background fetches never open a credential window. When the system configuration cannot be read or holds an unrecognized LFS setup, checkpoints fall back to inheriting it as before. On Windows, clones and checkpoints use Git-for-Windows-safe null paths. (#283, #264)
- On the desktop app, a Git Manager or Source Control fetch, pull or push that needs Git Credential Manager offers a sign-in for the named destination, capped at 10 minutes. Source Control pull and push can be cancelled. (#325)

### MCP and access

- `bibcode mcp --client <name>` keeps an agent's retries, panels and paired webhook endpoint across restarts. Revoke or Stop ends that identity; an idle named client is listed with Revoke, and Take over sticks to it until Hand back. (#280, #324)
- Access-change events are sent under the auth lock, so a revoked client no longer reappears in Settings. (#294)

### Files and pipelines

- Opening a file uses its own tab and keeps the Files tab with its open folders and selection. Folder crumbs are clickable, and **Show in Files** reveals the file. (#288, #323)
- The pipeline list has an aligned header, resizable and hideable columns and a "+N" stage overflow; widths are remembered per repository. The pipeline page's stages fill the panel, can wrap, open a job's log beside them, and GitLab pipelines that use `needs` can group jobs by dependency. (#285, #286, #321, #322)
- The list's Status column shows "Passed with warnings" in full, and opening a job in the narrow, stacked layout brings its log into view. (#334)
- Pipelines and Pull requests load for a self-hosted GitLab or GitHub Enterprise on a non-default web port, and SSH remotes to such a host match it by name. (#332)

### Providers

- Claude AI Terminals keep status hooks on Claude Code up to 2.1.319.

### Reliability

- `bibcode storage restore --resume` checks each staged file's size and SHA-256 before finishing an interrupted restore. The recovery journal is now version 3; a version-2 restore journal is refused with a documented manual recovery. (#289)
- A desktop stop no longer waits for an outside agent's in-flight MCP `wait_for_thread`. (Refs #303)
- Server startup runs provider and tool version probes concurrently. (#318)

### Docs, CI and tests

- The README shows light and dark screenshots, a feature overview and the bibcode.dev link; CI checks Markdown links. (#291, #320)
- The macOS crash smoke logs its build time; the CI guide describes its settings. (#295)
- Load-sensitive queue, client-runtime, desktop, job log parse and Windows server tests no longer depend on machine speed, and Cursor and Grok oversized-output recovery is covered. (#263, #264, #316, #319, #327, #328, #329)
- Native Git watcher tests no longer fail when macOS reports fixture setup changes late under heavy load. (#330)
- Diff tool, MCP interrupt and terminal observer tests no longer fail under CPU load: they wait for the fake tool's own output, count only interrupt events, and keep a held test join off the shared reaper. (#333)
- Server tests no longer depend on how fast a loaded Mac first runs a new executable: Cursor fixture tests reuse a binary that has already run, the startup probe test runs its scripts once first, isolated test cases are timed from their first output and fail instead of hanging when a child outlives SIGKILL, and the clone retention test answers for Git. (#335)
- A web link-notice test loads its modules outside the test timer. (#336)
- Desktop tests reserve their ports across test processes, so the exposure-restart test no longer loses its port to a parallel test. (#338)
- CI runs a **Secrets** job: gitleaks scans every commit a pull request or push adds, merge resolutions and merged branches included, and a hash-based guard checks files and commit messages for private values. Test fixtures and plan docs use placeholder hosts and names. (#331)
- `scripts/gitlab-local-test/` starts a throwaway GitLab CE with a runner in Docker for testing pipeline screens without a real GitLab server.

## [v0.15.2] - 2026-11-05

BiBCode v0.15.2 fixes chat and diff interactions, provider compatibility, and diagnostics. This release includes the fixes from PR #308, PR #314, and issue #316 since v0.15.1.

### Chats and diffs

- The divider between a split chat and terminal is easier to grab, follows dragging smoothly, and keeps chat content within its pane. (#284)
- Compare mode's file list can be resized to read long file names. (#306)
- A turn's changed-files tree starts collapsed. (#311)

### Providers

- Codex no longer requests the MCP catalogue that can exceed its chat transport limit on new or resumed threads. Oversized stdout failures during launch stop automatic retries and preserve Retry/Dismiss recovery. MCP status now reflects startup notifications, so servers without notifications may be absent. (#316)
- The Codex skill picker includes skills installed through plugins, including Superpowers. (#298)
- Codex stderr logs no longer appear as raw **Codex warning** rows with ANSI escapes and incorrect severity. (#299)
- The Claude model picker shows model names rather than taglines with Claude Code 2.1.318. (#300)

### Diagnostics and device previews

- Orphan worktree directory findings identify each directory separately and retain path evidence outside the home directory. (#309)
- The `profiler.finding` webhook sends notifications for new findings, reopenings, and severity changes; unchanged recurrences remain available through catch-up. (#310)
- Android device previews distinguish an installed SDK missing its emulator from a missing SDK and show the appropriate installation advice. (#312)

### Regression coverage

- The Unix PTY setup-failure test waits for a complete descendant PID before checking process-group cleanup. The native macOS arm64 CI build has a four-hour job budget, matching x64. (#314)
- Changed files coverage now clicks **View diff** through the chat and verifies that the selected diff stays open through same-turn plan updates. (#275)
- The packaged resume-at-end check follows the active timeline through turn completion, avoiding stale scrollers and replies from history. (#215)

## [v0.15.1] - 2026-11-04

BiBCode v0.15.1 is an emergency fix for desktop hosts with an Another device pairing.

- The desktop no longer loses its local server at launch. A host with a live Another device pairing restarts its server to switch remote access on. In v0.15.0 that server could take just over the 5 seconds the restart allowed to stop, and the desktop then stayed open with no server, showing cached data and "Local is not connected". Remote access read as switched off and paired clients looked lost, though their pairings were intact. The restart now waits up to 30 seconds, and a stop that still times out is reported as an error instead of being treated as a verified local-only state.

## [v0.15.0] - 2026-11-04

BiBCode v0.15.0 adds side chats, lets outside agents authenticate webhooks and act from the CLI, and makes large threads and stores lighter to load and keep. It also fixes Codex chat when BiBCode's MCP is registered, hardens turn checkpoints, and lifts the Windows file-write limit on the MCP Files tools. This release includes the changes since v0.14.0.

### Agents and MCP

- Outside agents can authenticate webhooks (bearer token, projectId, per-endpoint status filters), keep one identity across runs, and act from the CLI with `bibcode thread ...` and `bibcode mcp call/tools`. (#271)
- Codex chat works again when BiBCode's MCP is registered and enabled. The `mcp_servers.bibcode` collision no longer breaks it. (#273)
- The MCP Files tools write through handle-bound file changes on Windows. (#216)
- MCP agents can clone over SSH, pinned to the checked public address. (#217)
- MCP `preview_*` tools declare real, compact argument schemas. (#220)
- A lost `/oauth/token` response no longer leaves an unrevoked mcp-client session. The relay publishes a pending link record and revokes unconfirmed credentials. (#281)

### Chats and timeline

- Side chats (`:btw`, `:side` and the + menu) start with the thread's context, delete themselves when closed unused, and can bring an answer back to the host draft. (#265)
- Scrolling up through very long replies no longer loops the list into React's maximum update depth. (#228)
- "Open in BiBCode browser" on a chat link opens it in the in-app browser. (#210)
- Threads open with a byte-budgeted history window and page older history on scroll. (#226)
- Cached threads resume as unchanged after a cold start, checkpoint file lists are capped, and HTTP assets are compressed. (#227)
- The shell stream sends only the threads that changed, instead of the full list every 500 ms. (#223)

### Source Control and Files

- The Git Changes diff has resizable panes and next and previous difference navigation across files. (#211)
- Git discard reports a stranded staged entry as `kept_in_staging`. (#218)
- Commit-message drafts typed in two tabs no longer overwrite each other. (#219)
- The thread's pull request refreshes right after an agent runs `gh pr create` or `glab mr create`. (#221)
- Images, SVG, PDF and audio preview through the capped asset route, and timeline images load lazily. (#224)
- On Windows, BiBCode's Git reads the system `core.autocrlf`, `core.eol` and `core.safecrlf`, and nothing else from the system configuration. (#282)

### Turn checkpoints

- A failed write of the error status keeps the thread. (#234)
- A turn captured with a missing baseline is handled. (#235)
- Leftover refs from two Git failures on one turn number are fenced from later diffs. (#236)
- The first turn's delivery waits for its ref-0 baseline capture. (#261)

### Storage and performance

- Storage reports database size and free space, new stores use incremental auto-vacuum, and the offline `bibcode storage compact` command compacts a store. (#230)
- `bibcode storage compact` also handles stores whose pre-compact backup takes longer than 30 seconds. (#262)
- Load bytes and time are measured on a 3G profile and gated by a CI byte budget. (#225)
- Idle terminals stop scanning the host process table every second. (#232)
- Recovery after a memory dip no longer reads as growth in small processes in the memory leak check. (#272)

### Terminals and providers

- Terminal file links match Windows backslash relative paths and case- or slash-variant home folders. (#231)
- The Cursor skill scan is bounded and keeps a partial list on timeout. (#229)
- Update notices cover Claude Code and CodeGraph, as they already did for Codex. (#212)

### Upgrades, tests and CI

- Remote install no longer falls back to a desktop bootstrap token that the restart revokes. (#233)
- The seeded-upgrade lane on macOS arm64 sees the pre-update backup. (#238)
- The three seeded-upgrade builds share one Cargo target, which cut the macOS x64 lane from 185 to 122 minutes. (#239)
- Three server tests that failed under heavy local load are hardened. (#237)
- A lint rule bans em dashes in interface text. A lone dash placeholder is allowed. (#222)

### Known limitations

- The fix for "View diff" staying closed over a task panel that opened automatically has shipped, and the issue stays open until the reporter confirms. (#275)
- Test hardening for load-sensitive tests and for tests that fail only on a Windows development machine is partial. (#263, #264)
- Some checks have no native evidence yet: the Windows WSL seeded-upgrade lane was skipped, and the Unix-only permission checks for the Git configuration change (#282) run only on CI.
- Open follow-ups: checkpoint and bootstrap Git policy (#283), backup resume content check (#289), and access-event ordering in Settings (#294).
- The macOS reconnect footprint still needs heap evidence. (#134)

## [v0.14.0] - 2026-11-01

BiBCode v0.14.0 lets outside AI agents operate BiBCode through its MCP server, locally or remotely, with a person always able to see, take over and stop what they do. Every turn now records a checkpoint again, so turn diffs and revert work. The timeline keeps its reading line during the sent-row glide, and Linux AppImage clones no longer load bundled libraries into Git. This release includes the changes since v0.13.0.

### Agents through MCP

- Claude Code, Codex, Cursor, OpenCode and other MCP clients can start and steer threads, answer questions and approvals, read turn diffs and revert, manage worktrees, branch, commit, push and pull, create, edit and merge pull requests on GitHub and GitLab, read and write project files, open terminals, drive the browser and device previews, open chat panels, and read diagnostics. (#139)
- Settings → Agents → Agent integrations has **Connect an agent**, which adds BiBCode to Claude Code, Codex, Cursor or OpenCode in one click and removes it again. "Agents may" sets what agents can do: read only, approval required, or operate. (#139)
- Work done by an agent is labeled "Agent · MCP" in the chat, the sidebar and the status bar. **Take over** pauses an agent's changes, **Hand back** returns control, and **Stop** ends its access. An agent's request to show a file waits until you click Show. (#139)
- Remote agents can connect over HTTPS with OAuth. Each new client shows a consent code that you approve under Requests to connect, or with `bibcode mcp authorize`. Access lasts 30 days and can be revoked. (#139)
- Outbound webhooks send signed thread, turn and approval events to an HTTPS address, with retries and a delivery history. (#139)
- Agents can clone public HTTPS repositories. Internal hosts and SSH URLs are refused, and hooks never run. The Files tools never read or change `.git`, and refuse to change files on Windows for now. (#139)
- `docs/reference/mcp.md` and `docs/reference/webhooks.md` describe every tool, argument and error, so an agent can work from the docs alone. (#139)

### Chats and timeline

- Every turn that ends in a Git checkout records a checkpoint again, so the Diff panel's turn list, turn diffs and revert have data. A queued message waits until the previous turn's checkpoint is saved, and a turn whose checkpoint could not be saved can't be diffed or reverted to. Turns from before this release start recording from their thread's next turn. (#139)
- A scroll key pressed during the sent-row glide pages as asked, and no longer jumps the reading line. (#207, #214)
- A finished reply no longer drops for a frame when its work log turns into "Worked for". (#208)

### Linux and macOS

- Clone from URL in a Linux AppImage no longer loads the bundled libraries into the system Git when `APPDIR` doesn't match the running AppDir. (#209)
- The live Codex terminal Activity dock shows on macOS x64. (#192)
- Claude Terminal status hooks now cover Claude Code 2.1.220 through 2.1.314.
- Discarding to the trash on macOS no longer needs Finder automation and gives up after 10 seconds.

### Known limitations

- The MCP Files tools refuse to change files on Windows until handle-bound writes land (#216). Agent clones over SSH are refused (#217).
- The macOS reconnect footprint still needs heap evidence. (#134)

## [v0.13.0] - 2026-10-28

BiBCode v0.13.0 adds an Inbox for agent work, makes agent status more reliable, and moves Activity into each chat and AI Terminal. Chats keep drafts and their reading position through reconnects and streaming. Diagnostics can collect logs from a connected server, and a paired CLI can download a remote bundle while the desktop app is closed. This release includes the changes since v0.12.0.

### Agents and Activity

- The sidebar Inbox groups agents into All Agents, Needs Attention, Working, and Done. Open a row to return to its exact chat or terminal. (#186)
- Agent status distinguishes active work, questions, failed work, and a provider that has stopped reporting. Open subagents close as Interrupted when their BiBCode-owned provider process ends. (#187, #206)
- Activity opens as a collapsible card in its chat or AI Terminal. Each pane keeps its own open state and section. (#188)
- Create Worktree and Add Project use the Default Agent selected in Settings for the target environment. (#185)

### Chats and composer

- Text typed while a new chat starts or an attachment waits for authorization stays in the composer. A failed first send restores the draft in the thread. (#189)
- The composer stays editable during a disconnect. Send and other actions explain why they cannot run, and a reconnect does not send saved text by itself. (#199)
- Keyboard scrolling stops live following. A new sent message lands at its intended offset, and a growing reply or Activity card keeps the right reading position. (#190, #191, #193)
- Sidebar subscriptions retain less thread data across reconnects, and long-lived chat handlers no longer hold old renders. (#198, #204)

### Diagnostics and remote access

- Diagnostics downloads logs from the selected connected environment. A download opened from a thread uses that thread's environment. (#194, #201)
- The CLI can request a remote diagnostics bundle through an in-app approval, or pair a diagnostics-only credential for unattended downloads while the app is closed. (#201, #202)
- A v0.13.0 server skips an authorization row with an unknown future scope, warns, and refuses that credential. Before rolling back to v0.12.0 or earlier, revoke diagnostics clients in Share this host or wait for them to expire. (#202)

### AI Terminals and providers

- Claude status checks use the executable and environment that the terminal will launch, including supported mise shims. A failed probe no longer leaves subagents looking active. (#195, #196)
- Each provider controls its terminal preparation time. Claude has a bounded preparation period before it starts without status observation. (#200)
- Claude AI Terminal status hooks cover the proven Claude Code 2.1.220 through 2.1.312 builds. Newer builds show Status unavailable until a release proves their hooks safe. (#203)
- Silent Codex terminal observer exits now log their stage and elapsed time without prompt or terminal content. The macOS x64 terminal Activity check remains open for native confirmation. (#192)

### Known limitations

- The macOS reconnect footprint still needs heap evidence to distinguish a leak from retained allocator memory. (#134)
- The trigger behind the reported remote-server subagent case was not captured; process-end closure is covered by tests, but that exact remote incident remains unconfirmed. (#206)

## [v0.12.0] - 2026-10-26

BiBCode v0.12.0 adds a Pipelines module for GitLab pipelines and GitHub Actions runs, with a page for each pipeline and each job's log. Chats gain Thinking rows for Claude and Codex reasoning, Mermaid diagrams, find in thread, a History menu for past chats and Claude Code terminal sessions, and recovery from a full context window: BiBCode compacts the conversation and sends your message again. The Diff panel gains a side-by-side Compare view and Open with for your diff app, open files reload when an agent changes them on disk, the Device panel runs up to four devices at once, and a failed Source Control action now names the step that failed, with Git's reason. This release includes the changes since v0.11.0.

### Pipelines

- A new Pipelines module lists a repository's GitLab pipelines or GitHub Actions runs, with filters for status, branch or tag and, on GitHub, workflow. Open it from the Pipelines button next to Git Manager and Pull Requests, or from the repository row in the Repositories view.
- A pipeline's page shows its status, commit, branch and times, with its stages and jobs side by side on a wide panel and stacked on a narrow one. A job's page shows its log with colors, timestamps, collapsible sections and search, and a 100,000-line log stays responsive.
- Retry, Cancel and Run work for pipelines and jobs on both hosts. A merge request's Pipelines tab and merge box open a job or its pipeline in Pipelines, with a link to the host beside it.
- GitLab pipelines and running job logs update live. GitHub runs refresh while the page is open; a running GitHub job shows its steps, with its log on GitHub until the job finishes.
- A pipeline you can no longer view says so instead of showing an old copy.
- **Settings → Source Control → Pipelines** turns the module off.

### Pull requests

- A GitLab merge request's merge box and Pipelines tab show the pipeline it waits on as it runs: its status, commit, branch and a strip of stages. A pipeline that ran before the latest push is marked "Older commit". (#156)
- The merge box names the real reason a GitLab merge is blocked, instead of "GitLab is still computing mergeability". Under "Pipelines must succeed" it says when no pipeline is visible, when one waits for a manual job, or when it was skipped or canceled. (#156)
- **Disable auto-merge** on GitLab now fails when GitLab refuses it, instead of reporting success, and uses the newer endpoint on GitLab 19.5 and later. (#156)
- The Changes tab's file list can be resized by dragging its divider or with the arrow keys, so long paths are easier to tell apart. Double-click resets it. (#153)

### Sidebar

- In the Repositories view, the Pull Requests and Pipelines buttons sit on the repository row instead of on each environment row inside it. With several environments, BiBCode asks which one to read from. The Environments view keeps them on each row.
- Row action icons are always visible instead of appearing on hover. A chat row's Archive still appears on hover.

### Claude

- When a conversation fills the context window, BiBCode compacts it and sends your message again, so you no longer compact and resend by hand. A message that would start close to Claude's own compaction point is sent after a compaction. While a compaction runs, new messages wait in the queue and Stop is offered. (#160)
- A large tool result, such as a command that printed megabytes, is kept as a 16 KiB preview in the chat instead of being sent to every client that opens the thread. The full result stays in Claude's own transcript. (#148)

### Codex

- Codex retries show as warnings while they happen, a compaction shows as a step in the turn, and `/compact` compacts the conversation. A full context window now offers **Compact conversation** and recovers the same way as Claude. (#163)

### OpenCode

- OpenCode 2 chats have a context meter, `/compact`, a compaction step in the turn, and a warning when OpenCode retries an upstream error. (#164)

### Chat

- Claude thinking and Codex reasoning summaries show as collapsed "Thought" rows among the tool calls, "Thinking" while they stream. Click one to read the full trace. The working row shows the latest thought, and Claude's thinking no longer shows as a second answer or leaves a turn reading "(empty response)". (#173)
- Mermaid diagrams in replies, plans and rendered Markdown files are drawn once their fence is closed. **Show source** switches back to the source, Copy copies the fenced source, and drawing a diagram no longer moves the line you are reading. Links and images in diagrams are not drawn. (#171)
- **Find in thread** (Cmd+F or Ctrl+F in a chat, or from the command palette) searches a chat's messages, plans and tool commands, including folded turns and rows scrolled out of view, and opens what hides each match. (#175)
- **History** in the composer lists the thread's closed chats and the Claude Code sessions started in a terminal in the same folder. **Continue** picks one up in a chat panel. A session still open in a terminal is continued in a copy, so two programs never write one conversation. (#141)
- **Settings → General → Verbose chat** keeps finished turns and tool calls open. Turns and tool groups can still be folded, and your choice stays when a row scrolls away. Tool rows show their time on hover. (#142)
- The minimap has Previous turn and Next turn buttons, and PageUp and PageDown in the composer scroll the chat when the draft has no use for them. (#176)
- The `/` menu opens for a `/` typed mid-prompt, not only at the start of a line. Escape closes the `/`, `@`, `$` and `:` menus for the word being typed. (#152)
- The Activity button opens the Activity panel in one click, on the section that needs attention. **Always show Activity** (on by default) keeps the button on a chat before any activity, and the panel has Subagents and Background tasks tabs when both are running. (#143)
- Streaming replies with code are much lighter: a 15,600-character reply took 2.3 ms per update instead of 16.9 ms, and blocks keep their state, such as line wrap, while text arrives. Ported from upstream PRs 11193, 11196 and 11198. (#172)

### Diff

- A **Compare** view shows one file's previous and current versions side by side in full, beside a list of the changed files with name and status filters. **Changes only** shows changed lines with the context you choose, F7 and Shift+F7 move between changes, and a narrow panel shows the files as a picker. (#140)
- **Open with** opens a file, or the whole change, in a diff app Git knows, such as Beyond Compare, Meld or WinMerge. The app opens on the server's computer and stays open when BiBCode quits. (#140)
- The panel remembers Stacked or Split, and an unsent comment survives switching between Changes and Compare. (#140)
- A turn's changes show again; every turn read "No net changes". (#140)

### Files

- An open file that changes on disk, for example when an agent edits it, now reloads in place if you have no unsaved edits, and Undo brings back the old text. With unsaved edits, a bar offers **Reload from disk** or **Overwrite disk**, and no save writes over the newer file. Before, the next save overwrote the agent's work. (#180)
- A file deleted on disk shows "Deleted on disk", and a background tab with a conflict shows a dot.

### Git and worktrees

- A failed Source Control action is titled by its step, such as "Push failed" or "Commit failed", and shows Git's reason, instead of "failed during execution". The reason stays when the connection drops right after the failure. (#174)
- The dialog that commits, pushes and creates a pull or merge request names a failed branch or commit step, such as a rejecting pre-commit hook, instead of blaming the request. (#174)
- In **Create Worktree**, picking a branch fills the field and closes the list, a branch whose name is a number is created from that branch, and reopening the dialog for another project clears the field. (#151)

### Terminal

- New terminals no longer inherit tmux, screen or Zellij variables from the server, and fish 4.1 and later no longer waits at startup for a terminal reply. (#149)
- Reopening a terminal whose shell exited no longer leaves mouse tracking or bracketed paste on, which typed escape codes into the next shell. (#150)

### Device previews

- Up to four devices can run at once in an environment, in any mix of Android and iOS. Each thread shows its own device, the picker says which thread started each one, and deleting a thread stops its devices. Agents act only on their own thread's devices. (#170)
- **Refresh devices** finds a device created in Android Studio or Xcode without restarting BiBCode. It shows only on servers that support it. (#169)

### Providers

- **Settings → Providers → Update all** updates outdated providers on every connected environment, then installs a remote server's update where its host offers one. Every skipped environment is listed with its reason. (#147)

### Upgrade notes

- This version adds store migrations 55 and 56 for Thinking rows and compaction. They are one-way: once v0.12.0 has run, an older BiBCode cannot open the store. (#160, #173)

### Known limitations

- OpenCode conversations do not compact automatically, and the thread error does not offer **Compact conversation** for them; type `/compact` in an OpenCode 2 chat instead.
- GitHub pipelines refresh on a timer rather than live, and a running GitHub job's log is shown only on GitHub.
- Find in thread does not search tool output or drawn diagrams.

## [v0.11.0] - 2026-10-23

BiBCode v0.11.0 moves the desktop to Tauri 2.11.6, which closes a High-severity IPC advisory, moves the toolchain and every dependency line to current releases (Effect 4.0 stable, Vite+ 1.1, Vitest 5, Node 26.12.1, Rust 1.98.1), and fixes twelve bugs: Claude chats that stopped at a full context window or after `/compact`, Claude follow-up turns cut off by idle suspension, a webview that grew with every streamed tool input, Codex errors that were never classified, Push on a branch that tracks a differently named remote branch, dialogs that lost their input on an outside click, and memory figures on macOS that were about 3.5 times too high. This release includes the changes since v0.10.2.

### Security

- The desktop moves to Tauri 2.11.6. Tauri 2.11.5 and earlier let any WebView read IPC channel responses meant for another WebView (GHSA-w28w-mhc8-qvjv, High).
- The TLS stack used for outbound HTTPS is updated (rustls 0.23.46, rustls-webpki 0.103.16, webpki-root-certs 1.0.10), which drops a distrusted root and fixes the rustls advisories RUSTSEC-2026-0285, -0346, -0348 and -0349. The server's ZIP handling moves to zip 9 for RUSTSEC-2026-0367, -0368 and -0369.
- Development and CI run on Node.js 26.12.1, a security release, and the CI setup action moves to setup-vp 1.21.2, which fixes a command injection. `pnpm audit` now reports no critical advisories (it reported 3) and 55 in total (it reported 163); the rest are pinned by upstream packages.

### Claude

- When a conversation fills Claude's context window, the chat now says so, keeps Claude's own explanation, and offers **Compact conversation**. Before, the turn failed as "Claude turn failed (blocking_limit)". (#160)
- A failed Claude turn now shows Claude's own error text, a running compaction shows as a step in the turn, and the context meter shows when Claude will compact automatically. (#161)
- `/compact` no longer stays "Delivery uncertain" and blocks every later message. (#166)
- When a background task finished during a turn, Claude's answer to it was cut off by idle suspension. It now gets its own turn and runs to the end. (#165)
- A tool call whose input streams in many pieces is stored once, with its complete input, instead of once per piece; threads with many tool calls stop growing the webview. Threads saved by earlier versions keep their extra rows. (#167)

### Codex

- Codex turn errors are classified again: an authorization failure, a rejected request and an HTTP failure each show their own cause instead of a generic provider error. (#162)

### Git

- **Push** on a branch that tracks a differently named remote branch, such as one made from `origin/develop`, now publishes a branch of the same name and tracks it, instead of failing. A configured `push.default` other than `simple` is still respected. (#157)
- A failed push now shows what Git said. (#157)
- The opt-in Profiler records failed commits, pushes and pull requests, and raises a finding when the same step keeps failing in one worktree. (#158)

### Chat and dialogs

- When a turn ends on a short status line, the "Worked for…" fold keeps the agent's answer above it visible. (#154)
- Clicking outside a dialog no longer closes it and discards what you typed, for example in **Create merge request**. Close it with Cancel, × or Escape. (#155)
- Keyboard focus no longer jumps into the composer when a chat finishes loading its provider's skills or agents, so tabbing through a newly opened chat stays where you are. Tabbing back into the composer puts the caret where you left it.
- An open folder, file, save or confirmation dialog no longer holds up the desktop app. Each open dialog used to tie up some of the app's background work. On a machine with few cores, two of them could stop the window from loading again after a reload. A confirmation box also froze the whole window while it was open.

### Files

- An edited file no longer shows its original text after you switch the right panel to another tab and back. The edit was saved, but the editor could show the old text.
- Ticking a task in the rendered Markdown view no longer discards source edits that were not saved yet. The rendered view now shows those edits too.

### Resource usage

- On macOS, Resource Manager and the status bar show each process's physical footprint, the figure Activity Monitor shows, instead of its resident size, which overstated memory about 3.5 times. Linux and Windows still show resident memory. (#159)
- A window that is hidden or not focused stops polling diagnostics, and the server stops sending local server lists that have not changed. (#168)

### Platform and toolchain

- Desktop: Tauri 2.11.6. Tauri 2.12 follows in its own release.
- Development: Effect 4.0.2 stable, Vite+ 1.1.0 with Vitest 5, TypeScript 7.0.2, pnpm 11.28.5, Rust 1.98.1, and alchemy 2.0.0-beta.81 for the relay.

### Known limitations

- Automatic compaction before a context-limit stop, and Compact for Codex and OpenCode conversations, are not yet available.
- Windows and Linux still report resident memory rather than a footprint figure.

## [v0.10.2] - 2026-10-20

BiBCode v0.10.2 fixes device previews on iOS simulators and Android emulators, a status bar that went blank on Macs with a saved remote server, and a long thread that kept many extra copies of its messages each time it reconnected. It also fixes several Git and checkpoint bugs. This release includes the changes since v0.10.1.

### Device previews

- On an iOS simulator, a finger is no longer left held down when a touch release fails twice. The release is retried before the next input. (#130)
- Two simulators with the same name and OS can now be told apart in the Device picker by the end of their identifier, and AVDs whose names differ only by `_` are now distinct too. (#131)
- When an Android emulator crashes after booting, the server log now keeps the emulator's last error output. (#145)

### Desktop and status bar

- On a Mac with a saved remote server, the status bar showed "--" for memory and CPU, and no AI usage, because BiBCode selected the remote before the local server finished starting. It now selects this computer, and a selected server that is not connected is named in the status bar. Introduced in v0.7.0.

### Memory

- A long thread keeps far fewer copies of its messages after reconnecting. The Timeline minimap copied every user message in full on each update, and those copies stayed reachable. In a 200-message test, 8 reconnects grew the JS heap by 115 MB before this fix and by 33 MB after it. (#96, #134)

### Git, worktrees and checkpoints

- **Leave my changes** now saves new, untracked files in its stash and switches branches, instead of being blocked. Restoring that stash over a file with the same name keeps the stash and explains why. (#137)
- **Create Worktree** from a branch that is already checked out now creates the branch you named, instead of a numbered copy of the source branch. (#136)
- Reverts in two chats that share one checkout now restore in the order you asked for them. (#129)
- Refreshing Source Control no longer waits on the hosting service each time: the open pull request lookup is shared and reused for 10 seconds. (#138)

### Reliability

- An OpenCode session sends nothing after it reports that it exited.
- On macOS, stopping a process that had already exited no longer logs a false cleanup failure. (#133)

### Known limitations

- Restoring a "Leave my changes" stash needs Git 2.32 or later.
- Each reconnect that resends a long thread still keeps part of an extra copy of its messages, so memory still grows across many reconnects. This is tracked as a follow-up.

## [v0.10.1] - 2026-10-19

BiBCode v0.10.1 gives device previews their own place in Settings, so they are easy to find.

### Settings

- Device previews moved from **Settings → Diagnostics** to a new **Settings → Mobile emulators** page. It lists a **Device previews** switch for every connected environment, named by environment when there is more than one, and the Device panel's **Open settings** goes straight to that environment's switch.
- **Settings → About** no longer repeats a **View diagnostics** link; **Diagnostics** stays in the Settings sidebar.

## [v0.10.0] - 2026-10-18

BiBCode v0.10.0 adds device previews: an Android emulator, or an iOS simulator on a macOS server, running beside the chat and streamed live to the browser and desktop. It also adds OpenCode 2 support, makes remote environments over slow links feel faster (terminal echo, compression on plain connections, fewer connect round trips, and resuming a thread instead of resending it), hardens **Revert to this message** against running and queued work, keeps Source Control responsive with thousands of changes, recovers long Codex threads in pages, and never sends an OpenCode message twice. This release includes the changes since v0.9.4; v0.9.5 was prepared but not published, and its changes are part of this release.

### Device previews (#70)

- A **Device** panel shows an Android emulator running on the environment's server beside the chat, and you can touch it, type into it, paste into it, rotate it, and use its buttons. Turn it on per environment at **Settings → Diagnostics → Device previews**; the server needs the Android SDK with at least one virtual device. The screen is H.264 video, end-to-end encrypted on connections that pin the server's key, and falls back to still images, with the reason, where video can't play, such as a browser on plain HTTP. Coding agents can list, open, screenshot and close the same device. (#70)
- On a macOS server with Xcode, the same panel runs iOS simulators, next to an Android emulator if you like. The simulator's screen is live video, takes a single touch, keys and text (text a US keyboard can't type is pasted, so iOS may ask to **Allow Paste**), and rotates. When BiBCode can't use the installed Xcode's simulator interfaces, simulators open view only, as still screenshots without touch, and the panel says why. BiBCode shuts down only the simulators it started. (#70)
- Pasting into an Android emulator types the text a character at a time, paced so Android keeps every key; text over 100 characters is refused with a message instead of being cut short.

### OpenCode 2 support (#115)

- OpenCode 2 works as a provider: chats (messages, slash commands, permissions, questions and **Stop**), streamed replies, and the follow-up turns OpenCode starts itself to deliver a background subagent's result, which now show as running.
- Subagent activity is tracked for OpenCode 2, and the provider row lists its models (with variants), agents, commands and skills. A slash skill attaches the skill, and a command wins over a skill of the same name.
- **Revert to this message** rewinds OpenCode 2 conversations turn by turn, then restores the files. An interrupted rewind is finished by reverting again, and the session stays open until it is.
- OpenCode 2 terminals open with arguments it accepts (it has no `--model`): observed through `--server`/`--session`, or, when they cannot be observed, as `--standalone` with the selected model.
- OpenCode 2 update notices and update actions use `@opencode/cli`, Windows npm installs of OpenCode 2 are recognized, and an OpenCode version BiBCode cannot drive (3.x or later) shows an actionable error instead of reading Ready.
- Fixed: OpenCode 1.18.32 and 1.19 rejected every message BiBCode sent, because its delivery id was not a `msg_` id. Deliveries now use an id OpenCode accepts.
- Fixed: an inherited `OPENCODE_PASSWORD` no longer breaks the OpenCode servers BiBCode starts.
- OpenCode messages are never sent twice: before resending, BiBCode checks whether OpenCode already has the message (OpenCode 1 ran the model again on a resent message). A message OpenCode refuses now fails once instead of staying uncertain, and a 408 or 429 answer is retried after its `Retry-After`.

### Remote environments and slow links

- Terminals over slow links echo as you type: on a 250 ms link, typing 40 characters went from about 10.5 s to 4.3 s, because the server no longer waits a round trip per echoed key.
- Large server messages on plain connections (SSH and plain remotes) are compressed, as encrypted connections already were; a long thread's first load is about 70% smaller.
- Connecting shows the first thread sooner: on a 250 ms link, from about 1.6 s to 1.1 s. The server descriptor is fetched once per connect and read-only subscriptions go out with the settings request.
- Reconnecting to a thread that has not changed costs one small message instead of resending the whole thread (6.5 MB for a 200-message thread in testing).
- Reconnects no longer add a provider capability fetch each time, keep a copy of the server config, or keep a copy of the Git status.
- A standalone `bibcode serve --mode web` page pairs with its own server again, and a pairing link for another server no longer bounces back to `/pair`. A session check that stalls is asked again instead of timing out on every retry.

### Revert and running work

- A message sent, or a queued message released, while **Revert to this message** runs waits and is sent once the revert finishes. A revert is refused while a session is starting, still settling a turn, or still running background work such as a Claude background task or Codex subagents.
- A revert on one thread no longer holds up checkpoint work on other threads while it waits for a delivery or reopens a suspended provider.
- Turning Chat Activity off and back on no longer lets an idle Codex or OpenCode session be stopped before its running subagents are found again.
- A provider whose executable is missing fails the message once, with what to do, instead of retrying every second; other launch failures back off up to 30 s, and identical retries no longer update the thread.
- Dismissing an uncertain OpenCode message keeps the queue blocked until OpenCode reports the session idle, then releases it; after a restart, a message OpenCode already has releases the queue once the session is idle.

### Codex

- Codex activity recovers long threads from their newest 20 turns through `thread/turns/list` instead of reading the whole history, and only a missing method marks a Codex activity method unsupported. Large or unexpected replies are retried instead of reported unsupported, and a large subagent thread no longer makes the Codex terminal observer reconnect. (#120)

### Source Control, Files and the left panel

- Source Control stays responsive with thousands of changes: the change sections and the Merge Changes list render only the rows in view. (#119)
- The Files tree opens as quickly as before while reading the file list once instead of twice. Workspaces past 25,000 entries notice outside changes in subfolders again, and build their index about 30 times faster.
- After a checkout, the chat header writes the thread's new branch once instead of several times. The left panel keeps a card's PR badge and uncommitted-changes dot when a pull request lookup fails, and the Agents view shows each checkout's current branch.
- On Linux, Git status keeps following a directory after it is renamed (`git mv`, or a rename in an editor or file manager). (#97)
- After the local server restarts, the desktop keeps the new server address even when an older topology read finishes or fails afterwards. (#109)

### Terminals and the profiler

- A provider terminal past the observer limit keeps working unobserved instead of breaking, and the refusal is logged; closing such an OpenCode terminal no longer deletes the session you worked in. The limit is now 64 observers across the app.
- The profiler no longer reports a provider process BiBCode stopped itself as a crash when the report runs late.

### Release reliability

- Server tests that capture logs, start terminal observers, or depend on the profiler setting run in a process of their own, and the worktree lifecycle test reads every event of a combined update; several tests that failed under load no longer do.

### Known limitations

- On an iOS simulator, a touch whose release fails, and whose cleanup then also fails, can leave a finger held down on the simulator.
- Two simulators with the same name show as identical rows in the Device picker.
- When two chats share one checkout, reverts in both can finish in the order their providers reopen rather than the order you asked, so the earlier revert can overwrite the later one's files.
- The Source Control speedup for thousands of changes and the reconnect memory fix were measured on Linux; their macOS measurements are still to be done.

## [v0.9.4] - 2026-10-15

BiBCode v0.9.4 opens pull and merge requests in a thread's right panel, keeps Claude background agents and other provider work running after a turn ends, stops the server from burning CPU on failed thread subscriptions, makes **Revert to this message** work again, keeps the Claude MCP token off the command line, and reports OpenCode 2 as not supported yet instead of failing late. This release includes the changes since v0.9.3.

### Pull and merge requests

- A pull or merge request can open as a tab in a thread's right panel, beside the conversation. **Done** after creating one from the Source Control panel opens it there, **Open MR in panel** (**Open PR in panel** on GitHub) opens the branch's open request, and the full Pull Requests page offers **Open beside a thread…**.

### Responsiveness and memory

- A view of a deleted thread no longer makes the server use several CPU cores after a few hours. Each failed subscription to the thread left a task on the server that received every agent event until the app restarted, and the client retried every 250 ms. A failed subscription now ends with its request, and the client waits longer between retries, up to 30 s. (#113)
- Reconnecting to a long thread no longer leaves another full copy of the thread in the app's memory. The app keeps the parts of a resent thread that did not change; in a test with a 200-message thread, six reconnects grew the web view's memory by 20 MB instead of 58 MB. (#96)
- The Files panel no longer re-reads the whole file list when a formatter or editor saves files without adding or removing any. A burst of new files costs one read when it ends, or one about every 10 s while it lasts, instead of one every few seconds. (#111)

### Providers

- In the chat panel, Claude background subagents, background shells and Monitor watches are no longer stopped about a minute after the turn ends, and Claude's reply when one of them finishes runs as its own turn. A failed check of Claude's activity flags is retried on the next launch instead of turning off subagent tracking until BiBCode restarts, and each check writes one line to the server log.
- An idle chat session is no longer stopped while its provider may still be working: a turn the provider starts itself counts as running, Chat Activity being off no longer lets idle sessions stop running subagents, and Cursor sessions are not stopped while idle. The server log says why a session was suspended.
- The BiBCode MCP token is no longer visible on Claude's command line: Claude reads it from a file only your account can open, removed when the session ends. Providers reach BiBCode's MCP server on loopback (`127.0.0.1`) instead of the wildcard address.
- OpenCode 2 is reported as not supported yet, in Settings and when you send a message, with the setting to change (point **Binary path** at an OpenCode 1.x executable), instead of failing later with "HTTP 405" or "error decoding response body". BiBCode now waits for the OpenCode 1.x API to answer before it treats a server as ready.
- **Revert to this message** works again, including a minute or more after a turn: BiBCode reopens the idle session, asks the agent to rewind, and only then restores the files, so a rewind the agent refuses leaves your workspace and conversation as they were. A revert is refused while a turn is running.
- Codex rewinds use `thread/revert` and need Codex 0.151.0 or later; an older Codex, or a thread started in Codex's older history format, gets a message saying to update Codex or start a new thread. Codex's answer for a removed method now counts as a missing method, so activity falls back correctly.
- Claude, Cursor and Grok cannot rewind their conversation, so for them revert restores the files and says the conversation was not rewound; the confirmation says so before you agree.

### Left panel and Git Manager

- After you check out another branch in the Git Manager, the left panel's cards show the new branch even when the repository's pull request lookup fails. They used to go back to the thread's old branch about half a second later.
- Removing a worktree thread from BiBCode no longer waits for the removal dialog's Git details to finish loading: those details are read without holding the project's lock. A slow load logs how long each of its steps took. (#114)

### Profiler

- The startup crash scan reports only crashes of this BiBCode executable: the same path, or another mount of the same AppImage. An extracted AppImage or another build with the same file name no longer raises a `crash.native` finding. (#110)

### Release reliability

- Server tests that check log output run in a process of their own, so a test running beside them can no longer switch off the warning they look for. One of them failed a release check. (#112)

## [v0.9.3] - 2026-10-14

BiBCode v0.9.3 ends the macOS freezes caused by a page-wide label scan after every render, keeps long conversations smooth to scroll, stops terminals from losing output, stops the server from growing while threads stay open during agent turns, opens remote development servers at their real address on the Linux desktop, exits cleanly when Windows shuts down, and makes the Profiler's findings more accurate. This release includes the changes since v0.9.2.

### Responsiveness and memory

- On macOS the interface no longer freezes for seconds at a time while the status bar refreshes. Every switch, checkbox and radio button scanned the whole page for its label after each render, which WebKit does by walking the document. Base UI 1.9 skips the scan for labelled controls, and the file checkboxes in the commit dialog now have labels. (#106)
- Scrolling up a long conversation no longer holds the interface. A finished message's code blocks show at once and are colored right after, one at a time, instead of all being colored while their rows appear. In a 100-turn test thread, the time the interface stalled while scrolling to the top fell from about 2 s to under 0.7 s. (#103)
- The server no longer keeps a full copy of each open thread for every client that shows it. During agent turns that copy grew by about twice the thread's new content, and it was kept for as long as the thread stayed open. (#101)
- The process history behind the status bar's resource readout keeps its hour in about 0.5 MB instead of 3 to 15 MB. (#100)
- The desktop reads the local server's connection details from memory instead of asking the app on every check, which slowed the web view's memory growth on Linux. (#96)

### Terminals

- A program printing many short lines quickly, such as a build or an agent's output, no longer loses lines in the terminal. The server publishes the output waiting together instead of one read at a time. A client that still falls behind gets the terminal's full state instead of a gap, and keeps the input it has not sent yet.

### Git and files

- In the Git manager's **History** tab, a page of older commits that fails to load no longer re-requests itself in a loop. It shows its error, and loads again when you scroll back to the end of the list or choose **Refresh**.
- The file editor's **Saved** notice no longer stays up after you open another file right after saving.

### Preview

- On the Linux desktop, a remote environment's development server opens at its real address (`http://localhost:5173`, a wildcard address such as `http://0.0.0.0:5173`, HTTPS included) instead of a gateway address, through a tunnel on the environment's own connection. Only the account signed in on this computer can use the tunnel. (#69)

### Windows

- Shutting down or signing out of Windows with BiBCode open no longer crashes it with "cannot move state from Destroyed". It exits, and the next start reports no crash. (#102)
- BiBCode 0.7.x on Windows closes when you choose **Install** for an update. Download the latest installer and run it; your projects and settings are kept. 0.8.0 and later update themselves. (#95)

### Profiler

- Events, findings and status name the BiBCode version that recorded them (`bibcode`, `firstVersion`, `lastVersion`, `version`). A `session.start` event records the host, OS and architecture, and client batches carry the client's own version. (#98)
- On macOS, `client.stall` no longer counts the timer slowdown of a covered or background window, or the catch-up right after waking. (#99)
- A previous run that ended without a crash record names how it ended when it recorded that: a lost display on Linux, a quit, a signal, or Windows ending the session. On Linux the finding adds systemd's own lines about the run's unit. (#87, #102)
- On macOS the Profiler samples the WebKit process that runs the interface, so its CPU and memory can raise findings. (#104)
- `worktree.orphan-dir` no longer reports hidden folders other tools create in a managed worktree directory, such as Orca's `.orca-worktree-trash`. (#105)
- `server.getProviderCapabilities` waiting on a provider check right after start no longer raises `rpc.slow`. (#107)
- On Linux, an AppImage run as a systemd service stops its crash monitor before it exits. The service's stop took the AppImage's files away while the monitor still ran, which ended it with `SIGBUS` and raised a false `crash.native` after each update. An update run by v0.9.2 or earlier can still leave one.

## [v0.9.2] - 2026-10-13

BiBCode v0.9.2 keeps remote clients responsive on slow links, paints the Pull Requests panel at once, ends the Linux Git watcher's CPU loop, fixes "Delivery uncertain" on Claude messages, keeps the app alive when a Linux update relaunches it under a systemd launcher, and opens server-side development servers from BiBCode Connect clients. This release includes the changes since v0.9.1.

### Remote clients

- An open thread receives only what changed after each event instead of the whole thread, which reached 6 to 10 MB on long threads, and thread and sidebar updates are batched (100 ms and 500 ms). Terminal typing and other replies no longer wait seconds behind those snapshots on a slow link. (#89)
- Server replies of 16 KiB or more are compressed before encryption when the client supports it. `BIBCODE_REMOTE_COMPRESSION=0` in the server's environment turns this off. (#89)
- The Profiler records, every five minutes, how many bytes each method sent to remote clients (`rpc.bytes`). (#89)

### Pull Requests and Git

- The Pull Requests panel paints the list and an open pull request or merge request from stored copies, then refreshes them, for GitHub and GitLab. GitLab commands no longer wait about a second each for `glab`'s telemetry request. (#90)
- Approving a GitLab merge request reads its permissions in one wave, and a failed pull request action logs its error code. (#90)
- After **Create**, the Create PR/MR dialog shows only **Done**.
- On Linux, the Git watcher no longer watches directories Git ignores, such as `node_modules`, `target`, and agent worktrees inside a checkout: one affected checkout went from about 312,000 watched directories to about 2,400. After a kernel queue overflow, full re-registrations are spaced out (30 s, doubling to 30 min) instead of looping at full CPU. (#88)
- **Hide** on discovered worktrees works again after the worktree catalog refreshes, and a view that subscribes to the branch summary while it is already running gets the current branch at once.

### Chat

- When Claude reports a result before reading a newly sent message, which happened after an idle thread resumed, that result no longer ends the new message's turn. The thread stays **Running** while Claude works, and the next message waits in the queue instead of showing "Delivery uncertain". A message Claude reads after its 60-second confirmation wait is marked delivered. (#93)
- The composer's skills and commands come from a cache refreshed in the background instead of starting the provider's CLI every time, which took about a second for Claude.

### Preview over BiBCode Connect

- A client connected through BiBCode Connect opens a development server on the server's `localhost` in the BiBCode browser at its own `https://` preview hostname. Each Connect endpoint gets four preview hostnames, and the primary client re-links once to add them to an older link. (#68)
- The Connect tunnel comes back by itself after a server restart, and linking no longer fails with "Invalid managed endpoint origin." on every real client.

### Updates and crash reporting

- On Linux, when BiBCode runs as a systemd service (for example started with `systemd-run --user`), an update relaunches the new version in its own scope, so stopping the old service no longer kills it. (#94)
- The Profiler reports crashes of BiBCode processes that no profiler session covered, such as an app relaunched by an update, from systemd-coredump. (#94)
- The packaged upgrade checks can start from any stable release, and on Windows they require the updated app to come back with a window. (#95)

## [v0.9.1] - 2026-10-12

BiBCode v0.9.1 fixes the slowdowns, memory growth, dropped connections, and crash that the Profiler recorded on v0.9.0. The desktop stops reloading every thread's history while an agent runs, returns freed memory on Linux, keeps terminal typing, Git panels, and process diagnostics responsive under load, and keeps remote clients connected after they wake. This release includes the changes since v0.9.0.

### Performance and reliability

- While an agent runs, the desktop no longer reloads every thread's full history in a loop to refresh the archived thread list. The list is refetched only when a thread is created, archived, unarchived, deleted, or closed as a panel, and the Settings archived list and the **Reopen closed chat** menu refresh when they open. Shell and thread snapshots read only the rows they return, so reconnecting and opening a thread take milliseconds instead of seconds on large stores, and they no longer write temporary files to disk. (#78)
- On Linux, BiBCode returns freed memory to the system every 30 seconds instead of keeping several gigabytes after large loads. (#79)
- Process diagnostics in the status bar and Diagnostics answer from a sample taken in the background instead of sampling every process while you wait, and sampling skips per-thread data it never used. (#80)
- A remote client whose window was suspended, such as a backgrounded macOS app, no longer drops its connection when it wakes, and the server keeps answering connection checks while a request waits for the database. The Profiler records connection ends and reconnects as `rpc.disconnect` and `rpc.reconnect`. (#81)
- Typing in a terminal no longer queries the database on every keystroke, and a change of the thread's workspace, such as the worktree created by a thread's first message, no longer interrupts terminal input. (#82)
- Process cleanup no longer reports a process group that had already exited as a failure, and never signals a process that was already reaped. (#83)
- The server no longer panics when a connection closes while a request is still finishing. (#84)
- Inside the Linux AppImage, Git commands and review diffs start without copying the app's memory, so branch lists, status refreshes, and review diffs stay fast while the app holds several gigabytes. (#85)

## [v0.9.0] - 2026-10-11

BiBCode v0.9.0 opens clicked links in the in-app browser by default, reaches a development server on the server's localhost from SSH, LAN, tailnet, and WSL clients, keeps chat panels and provider conversations across clients and restarts, merges a branch without checking it out, and adds a Profiler that records crashes, leaks, CPU, and slow responses for diagnosis. This release includes the changes since v0.8.2. Database migrations 053 and 054 ship with this release.

### Links

- Settings → General → **Open links in** chooses **BiBCode browser** or **System browser**. The new `browserLinkTarget` default is `app`, so a clicked link opens in the in-app browser. The row is shown only where that browser exists.
- Chat links, chat file chips, terminal URLs, OSC 8 hyperlinks, terminal `.html`, `.htm`, and `.pdf` paths, preview popups, and agent `preview_open` share one router. In chat, a modifier-click or middle-click opens the other target. In the terminal, Ctrl/Cmd+Shift-click does.
- A server-loopback URL (`localhost`, `127.0.0.0/8`, `0.0.0.0`, `[::]`, `*.localhost`) is resolved for the thread's environment. On the same host it opens unchanged. For a LAN, tailnet, WSL, or host name it is rewritten onto the server's address. A public IP, or a server this client cannot reach, shows a notice with **Copy link** instead of opening the wrong machine. A development server on the server's own localhost uses the preview gateway below, including over SSH.
- Network and device paths (`\\server`, `//server`, `\\?\`, `\\.\`) and `file://` URLs with a host are refused from the terminal. An OSC 8 link whose visible text does not match its destination asks for confirmation. Chat links to network or device paths never become file links.
- On the desktop, preview popups become new preview tabs in the same thread, and the opener plugin's click capture is off. Agent-written HTML, XHTML, SVG, and `*+xml` assets are served with a sandbox content security policy. Discovered ports are attributed to the terminal that started them.

### Preview gateway

- A development server on the server's `localhost` opens in the BiBCode browser from a desktop over SSH, a browser on the LAN or tailnet, and WSL. Shared preview state keeps the canonical `http://localhost:<port>` URL, and each client loads the address it can reach.
- The gateway binds the address the caller used to reach the server and refuses public and proxied callers with `not-reachable`. Access uses a 60-second single-use capability URL. An HttpOnly cookie is set on a bootstrap page, then the target path replaces it. BiBCode Connect (relay) environments still get the unreachable notice. HTTPS development servers are not proxied.
- Provider sessions and every terminal receive `BROWSER=bibcode-open-url`. `bibcode open-url <url>` posts to the server, and the client showing the thread opens it. If no client is listening, the helper prints the URL. On Windows the helper is a `bibcode-open-url.exe` alias.
- A typed server refusal (HTTPS, a non-loopback URL, or nothing listening) is shared. A failure of this client's own reach stays on that client and shows an overlay with Reload.

- Over SSH, a preview tab keeps the development server's real origin (`http://localhost:<port>`) when that port is free on this computer, so OAuth redirects and CORS allowlists work as on the server. When it is busy, the preview uses a random `127.0.0.1` port and a note names the busy port once. Each environment's previews keep their own cookies and storage. The system browser always opens SSH previews on `127.0.0.1`, since it has no per-environment storage.
- In browser mode, previews open in the page instead of a new tab, framed through the gateway. Removing an environment deletes its preview profile unless one of its previews was opened this session.

### Profiler

- Settings → About → Diagnostics → **Profiler**, off by default. While it is on, BiBCode records to local files under its data directory and lists findings in Diagnostics. Each environment has its own switch, and clients send their measurements to the server they are connected to.
- Crashes: a crash of the app or server is recorded with where it crashed. A minidump is written by the same executable relaunched as a crash monitor, and the operating system's own crash record is used too (systemd-coredump or the journal, Windows Error Reporting, macOS crash reports). Panics, webview crashes, provider and helper process crashes, and exits that did not finish shutting down are recorded as well.
- Memory leaks and sustained CPU in BiBCode's own processes, slow and hung requests with the time split between server, network, and rendering, interface stalls and slow interactions, and failed or incomplete worktree removals.
- `bibcode profiler status | findings | events | crashes | symbolicate` reads the data, Diagnostics exports it, optionally with crash dumps, and `bibcode profiler mcp` serves the same read-only data to an AI harness. The `bibcode-profiler` repository skill in `docs/skills/` monitors the profiler, investigates findings, and drafts GitHub issues after checking for duplicates.
- Nothing from prompts, messages, or terminals is recorded, and minidumps never leave the machine unless they are exported. A client paired with an older server shows that its profiler is not available there instead of failing the connection.

### Windows updates

- A Windows update relaunched by an elevated installer returns on the same data root and port, so remote clients reconnect to the same address. A detached waiter starts the app if the installer exits without relaunching it, and it is stopped when the installer fails to start. The handoff is deleted once the new version is running, so a later ordinary launch keeps its own defaults.
- The installer's preinstall hook, which ends a running BiBCode and retries replacing it, now runs only for passive and silent installs. An interactive install keeps the standard prompt.
- Remote access on a non-English Windows no longer fails when `netsh` reports a missing firewall rule in another language.

### Chat panels and sessions

- An AI terminal or chat panel opened in one client appears, with its existing work, in every client connected to the same server. Closing one closes it everywhere. A tab adopted from another client does not take focus. A label taken from the command follows the session's current command; a custom label stays.
- Closing a chat panel archives it instead of deleting it, so its history and provider resume state survive. **+ → Reopen closed chat** lists up to 10 of the host's archived panels, newest first, and brings the panel back on every client. The menu shows **No closed chats** when there are none, and **Couldn't load closed chats. Select to retry.** when loading fails. Settings → Archived hides panel threads. Deleting a thread also deletes its panel threads.
- A provider session stays up while a subagent is still working. Idle suspension no longer shuts the driver down 60 seconds after the turn that launched those subagents. A clean server shutdown saves each session as suspended with its resume cursor, so an ordinary restart or update continues the same provider conversation. Explicit stop, delete, and restart are unchanged.
- **Import CLI sessions…** on the project menu imports Claude Code and Codex CLI sessions whose working directory is the project root, from the last 30 days, at most 200, excluding BiBCode's own conversations. The imported thread shows that history, and the next message resumes the same CLI conversation. A session that is already imported offers **Open**.
- When a provider conversation cannot be resumed, BiBCode starts a new one and sends a bounded summary of this thread. The thread records "Couldn't resume the previous <provider> conversation. Started a new one with a summary of this thread." The composer notice reads "Sent in a new conversation with a summary of earlier messages." The stored message keeps the typed text. A Cursor `session/load` error starts a replacement session only when the provider says that saved session is gone. Any other JSON-RPC error is returned and the saved session id stays in place. OpenCode starts a new session only on a 404. Claude resumes only when its transcript file still exists.

### Git

- The Git Manager **Merge…** dialog has an **Into** picker. Choose another local branch to merge into it without checking it out: your files and checked-out branch stay as they are, a merge that would conflict is refused before anything changes, and a branch checked out in another worktree is blocked. The result is published with a fast-forward-only update, so a target that moved is left unchanged.
- The Merge dialog lists remote branches as sources.
- Source Control has **Merge into current branch…**: pick a local or remote branch, **Fetch** it, and merge it into the checked-out branch. A merge in progress shows **Commit merge** and **Abort**, with **Ours**, **Theirs**, and **Mark resolved** for each conflicted file. **Commit merge** stays disabled until every conflict is resolved, and the control shows "Resolve and stage every conflicted file first."
- Source Control and the Git Manager Changes tab no longer lose their file list while a merge has conflicts, and conflicted files appear once.
- On Git older than 2.38, the merge preview says which Git version it needs instead of reporting unrelated histories.

### Pull and merge requests

- GitLab detail and timeline reads that do not depend on each other now run together, and suggestion note bodies on one discussion page run together too. The list was already one wave.
- While the document is visible, a GitLab merge request paints from the last stored snapshot and stays current. Hiding the document stops that refresh. Merge, review, comment, and the other actions stay inactive until a live detail succeeds on this visit. A row hovered for 150 ms prefetches detail and timeline, at most two per environment, and a prefetch younger than 5 seconds is shown when the merge request opens.
- GitLab Overview shows **Approve** under the description. It approves the current head and does not post pending inline comments. After approval the same control becomes **Revoke approval**. Until the live detail succeeds it stays inactive with **Loading…**. GitHub still approves from the review popover, and GitHub routes stay on demand.
- Snapshots live in the environment SQLite database, capped at 32 MiB. Files over 1 MiB are not stored. Logout and authentication or permission failures delete that host's rows. Rescan does not.

### Database

- Migration 053, `PullRequestSnapshots`, creates `pull_request_snapshots` with host, project, kind, key, fingerprint, payload, observed time, and generation. That table holds the GitLab merge-request snapshots above.
- Migration 054, `ProjectionThreadHostThread`, adds a nullable `host_thread_id` column on `projection_threads` when that table exists without the column. A panel thread records its host thread so every client can open it as a tab under that host.

### Tests

- An intentional hermetic-guard abort still ends in `SIGABRT`. It now clears the core limit and, on Linux, the dumpable flag before aborting, so a passing guard test no longer writes a core or raises a desktop crash notification. Release builds without the hermetic feature are unchanged.

### Known limitations

- The Profiler's native crash checks on Windows and macOS run in CI. Its whole-app overhead was measured only on a headless Linux server; on Windows and macOS only its sampler was timed. On Windows and Linux a preview tab's web content counts as the webview, so a busy or leaking previewed app can raise a webview finding. A stall caused by a browser-mode preview counts as the client's. A Windows update ends a running `profiler mcp` server.

- Windows and macOS were built and upgrade-tested only in CI. The native desktop checks for link routing, cross-client panels, the preview gateway, and Source Control merge were not run on them. Validation for those features was on Linux. The Linux preview child-webview geometry check was launched, but the desktop session was locked, so the UI was not driven. Live preview-gateway procedures (SSH preview, the brainstorm companion over SSH, browser-mode cross-site bootstrap, revocation, the cross-port 403, and whether Codex agents receive `BIBCODE_OPEN_URL_AUTH`) were not run. `fetch .` publishing was not exercised on reftable repositories, and a packaged end-to-end walk through Source Control merge was not run.
- On desktop, agent `preview_open` always shows the tab (`show: false` is ignored), and a request for a thread that is not on screen times out. Server ports on BiBCode Connect still show the unreachable notice. HTTPS development servers are not proxied. A hostname that resolves to `127.0.1.1` on the same machine is refused as proxied; use `localhost`. A reverse proxy on another LAN host, global IPv6 to a `::`-bound server, and dev Vite over the LAN are refused. The desktop does not report native page-load failures; after a page has loaded, a dropped forward shows the webview's own error page, and Reload recovers.
- A visible terminal tab still closes itself when its session reports `closed` or `exited`. A restart that fails while another client is viewing the tab closes it there too. Split arrangement and tab order stay per client. Terminal scrollback is still lost when the server restarts.
- Session continuity applies to BiBCode-hosted agent sessions after the desktop app is rebuilt and reinstalled. A provider that keeps emitting no-op events can hold a session until the 30-minute quiet cap, and a projection that fails to apply can leave a subagent marked live until that cap. A prompt that is already being sent when a chat panel closes still starts. A Codex model taken from an imported transcript may be retired. Symlinked workspace paths may list Claude sessions that cannot be resumed.
- A reconcile that finds a provider conversation gone can replace the saved cursor while the row stays frozen to the old id, and a later explicit Retry then fails the identity check. A released frozen retry shows both the new-conversation activity and the notice. A crash right after sending can resend the handoff once.
- Pipe-pattern core handlers are not asserted to skip a filesystem core. The dumpable clear still applies on Linux. Hermetic report mode and allowed roots are unchanged.
- Open-url tokens live 8 hours with no renewal. `delivered` means a subscriber exists, not that the URL was opened. A desktop SSH forward can be shared across threads after an ephemeral port is reused.

### Downloads

Desktop installers and standalone server distributions support macOS, Linux, and Windows on ARM64 and x64. Linux server `.deb` and `.rpm` packages are included for both architectures. Symbol archives (`bibcode-desktop-symbols-*.zip`, `bibcode-server-symbols-*.zip`) let `bibcode profiler symbolicate` name the functions in a crash; they are optional downloads. Stable desktop updater payloads and signatures use the six-target `latest.json` manifest.

On macOS, copy BiBCode.app from the DMG to Applications before launching it. macOS bundles remain ad-hoc signed and unnotarized; Windows installers remain without Authenticode.

**Full Changelog**: https://github.com/mubeda/BibCode/compare/v0.8.2...v0.9.0

## [v0.8.2] - 2026-10-07

BiBCode v0.8.2 makes the left panel easier to read with lifted project and repository cards, adds projects from the Repositories view on any environment, keeps repositories in name order, lets New Branch start from any local or remote branch without switching to it, warns before targeting the main branch in a pull or merge request, and shows progress while a chat panel opens on a slow remote server. This release includes the changes since v0.8.1.

### Left panel

- Projects (Environments view) and repositories (Repositories view) are now lifted cards on a recessed list background. Inside a repository card each environment checkout sits on its own shaded band, and chats are borderless rows with a clearer fill for the open one. Dark mode separates the layers much more strongly and brightens secondary text on the cards so paths and ages stay readable.
- The Repositories view sorts repositories by name by default, so cards keep their place as chats update. Its sort menu offers **Sort repositories** (Name, Last user message, Created at), separate from the Environments view's project sort.
- The Repositories view has an **Add project** button in its header and empty state. Because that view hides the environment rail, Add Project now shows its **Host** selector on macOS and Linux desktop whenever saved remote servers exist, so you pick the target environment in the dialog.
- **Create new project** gains **Browse…** for its parent folder: the native picker on this device, or the selected remote server's directory browser, returning to the form with the project name kept.

### Git

- **New Branch** has a **From** field that searches every local and remote branch; it defaults to the checked-out branch, the current HEAD when detached, or the commit you opened it from in History.
- **Check out after creating** is on by default. Turn it off to only create the branch: the checkout and working tree stay on the branch you were on.
- A new branch never tracks its source, so a branch created from `origin/main` publishes under its own name instead of pulling from and pushing to `main`.
- Choosing `main`, `master`, or the repository's default branch as the target of a pull or merge request shows a red warning naming the branch. Creation stays available.

### Chat panels

- Opening a chat panel on a remote server with latency no longer shows an empty tab while the server creates the chat. The panel shows **Opening chat…** until the chat arrives; a failed creation still closes the panel with an error.

### Known limitations and qualification still in progress

- The new panel layout and dialogs were verified in the web client in light and dark themes; native packaged visual validation on macOS, Windows, and Linux has not been run yet.
- Native qualification for remote updates ([#16](https://github.com/mubeda/BibCode/issues/16)), the typography audit ([#27](https://github.com/mubeda/BibCode/issues/27)), the light/dark screenshot matrix ([#29](https://github.com/mubeda/BibCode/issues/29)), and the manual SSH check on a real Mac ([#38](https://github.com/mubeda/BibCode/issues/38)) remain open.
- End-to-end-encrypted file transfers ([#18](https://github.com/mubeda/BibCode/issues/18)) remain deferred.

### Downloads

Desktop installers and standalone server distributions support macOS, Linux, and Windows on ARM64 and x64. Linux server `.deb` and `.rpm` packages are included for both architectures. Stable desktop updater payloads and signatures use the six-target `latest.json` manifest.

On macOS, copy BiBCode.app from the DMG to Applications before launching it. macOS bundles remain ad-hoc signed and unnotarized; Windows installers remain without Authenticode.

**Full Changelog**: https://github.com/mubeda/BibCode/compare/v0.8.1...v0.8.2

## [v0.8.1] - 2026-10-06

BiBCode v0.8.1 lets you set draft, people, labels, milestone, and merge options when creating a pull or merge request, pastes clipboard images into terminal programs on any host, and fixes terminal copy and browser discovery behind the UI proxy. This release includes the changes since v0.8.0.

### Pull and merge request options

- The create dialog now offers **Mark as draft**, assignees with **Assign to me**, reviewers, a milestone, and labels on GitHub and GitLab. GitLab merge requests also get **Delete source branch** and **Squash commits**, prefilled from the project's settings; a project that always or never squashes shows the box locked with a note. GitLab takes one assignee and one reviewer, GitHub several.
- Pickers search the host as you type. A picker or settings read that fails offers **Retry** and never blocks creation; untouched merge boxes then leave the decision to the project.
- When GitHub creates the pull request but cannot apply an option (for example a reviewer without access on github.com), the request is reported as created with a warning naming what was not applied, and it is never retried. When a request already exists for the branch, the dialog says your chosen options were not applied.
- Provider failures show the provider's own message. GitLab request bodies travel in a private temporary file instead of on the command line.
- The dialog brings the outcome into view when the request settles. Azure DevOps and Bitbucket keep the plain dialog, and older servers without `pullRequestCreateOptions` show no new fields.

### Terminal

- Pasting a screenshot or other clipboard image into a terminal running Codex or Claude Code now attaches it, including on remote, WSL, and SSH environments. The image is uploaded to the terminal's server, saved there, and its path is pasted. A status with **Cancel** shows during the upload, typed input waits behind the path, and older servers print a message instead of sending an empty paste.
- Selections in terminals running Codex, opencode, or other mouse-tracking programs no longer disappear on the next hover or right-click, so keyboard and context-menu copy work. The desktop selection menu gains **Copy**.

### Connection

- A browser primary behind the loopback UI proxy now discovers and stores its server through the same authenticated HTTP routing it signs in with. The WebSocket endpoint, the desktop-managed bypass, and non-loopback access are unchanged.

### Agent workflow

- Added the `issue-delivery` skill and a CI-checked delivery checker for agent issue batches, and agents now confirm a delegated reviewer is running before waiting on it.

### Known limitations and qualification still in progress

- Create options have not yet been exercised against live GitHub and GitLab hosts, and terminal image paste is unverified in the macOS and Linux webviews and with Windows servers.
- Native qualification for remote updates ([#16](https://github.com/mubeda/BibCode/issues/16)), the typography audit ([#27](https://github.com/mubeda/BibCode/issues/27)), the light/dark screenshot matrix ([#29](https://github.com/mubeda/BibCode/issues/29)), and the manual SSH check on a real Mac ([#38](https://github.com/mubeda/BibCode/issues/38)) remain open.
- End-to-end-encrypted file transfers ([#18](https://github.com/mubeda/BibCode/issues/18)) remain deferred.

### Downloads

Desktop installers and standalone server distributions support macOS, Linux, and Windows on ARM64 and x64. Linux server `.deb` and `.rpm` packages are included for both architectures. Stable desktop updater payloads and signatures use the six-target `latest.json` manifest.

On macOS, copy BiBCode.app from the DMG to Applications before launching it. macOS bundles remain ad-hoc signed and unnotarized; Windows installers remain without Authenticode.

**Full Changelog**: https://github.com/mubeda/BibCode/compare/v0.8.0...v0.8.1

## [v0.8.0] - 2026-10-05

BiBCode v0.8.0 adds a Repositories view to the left panel, keeps remote chats from hanging in Working, and fixes terminal copy, project collapse, and the merge-request flow. This release includes the changes since v0.7.4.

### Repositories view

- The left panel has an Environments | Repositories toggle. The Repositories view groups projects from every connected environment under one read-only card per Git repository, with a card per environment that keeps all of the project's normal actions. The environment rail is hidden in this view, and an empty view links back to Environments.
- Each card collapses independently and the primary local environment is listed first. The selected view and group expansion are remembered.
- The server derives each project's repository identity from its `origin` remote and publishes it with the project. Credentials, query strings, and fragments are stripped from the stored remote URL. Identities are reconciled after project creation or a workspace move, at startup, and on catalog scans, when `.git/config` changes or at most every five minutes otherwise. The work runs off the catalog refresh lock, with bounded Git reads.
- Composer drafts stay reachable when a project gains a repository identity.

### Chat reliability

- A Claude message that starts with a slash command or skill (for example `/superpowers:receiving-code-review …`) no longer hangs in Working. The Claude CLI echoes these messages in their expanded command form, which BiBCode now recognizes as the delivery acknowledgement.
- A Claude message that is never acknowledged no longer holds its thread forever. After 60 seconds it is marked uncertain, so you can retry or dismiss it, and later messages can go through.
- Stop now works when a provider stops responding. If a provider process BiBCode owns has not settled the turn within 10 seconds, BiBCode ends its session, marks the turn interrupted, and keeps the conversation so the next message resumes it in a new process. An OpenCode session on an external server is only asked to abort, since BiBCode can't end that server's work.
- Messages queued for a deleted thread are dismissed instead of being retried forever, and server startup no longer retries sessions of deleted threads.

### Git, terminal, and interface fixes

- Push + MR and MR now both push first and then open the shared pull/merge-request review dialog. The source defaults to the pushed branch, and remote branches are listed as sources. The dialog asks you to publish when the branch is not on the remote yet.
- Ctrl+C copies text selected in AI terminal chats even when the CLI enables mouse tracking. A plain drag selects text, and Shift+drag (Option+drag on macOS) sends the mouse to the CLI.
- Collapsing a project now hides its discovered-worktree section and primary card.
- Git branch footer labels stay inside their controls. Connection notices give guidance on server availability and network reachability instead of raw fetch errors.

### Validation and CI

- Registered manual dispatch for the visual and remote-UI release qualification workflows. These remain registration-only on `main`.

### Known limitations and qualification still in progress

- Native qualification for remote updates ([#16](https://github.com/mubeda/BibCode/issues/16)), the typography audit ([#27](https://github.com/mubeda/BibCode/issues/27)), the light/dark screenshot matrix ([#29](https://github.com/mubeda/BibCode/issues/29)), and the manual SSH check on a real Mac ([#38](https://github.com/mubeda/BibCode/issues/38)) remain open.
- End-to-end-encrypted file transfers ([#18](https://github.com/mubeda/BibCode/issues/18)) remain deferred.

### Downloads

Desktop installers and standalone server distributions support macOS, Linux, and Windows on ARM64 and x64. Linux server `.deb` and `.rpm` packages are included for both architectures. Stable desktop updater payloads and signatures use the six-target `latest.json` manifest.

On macOS, copy BiBCode.app from the DMG to Applications before launching it. macOS bundles remain ad-hoc signed and unnotarized; Windows installers remain without Authenticode.

**Full Changelog**: https://github.com/mubeda/BibCode/compare/v0.7.4...v0.8.0

## [v0.7.4] - 2026-10-05

BiBCode v0.7.4 improves message recovery, attachment uploads, Git workflows, and remote-update feedback. This release includes the changes since v0.7.2.

### Chat, attachments, and session recovery

- Large chat attachments use server staging with sequential upload progress, verified completion, and turn-bound attachment ownership. Upload cancellation restores the prompt and attachments; navigation and an uncertain admission preserve the original attempt instead of silently duplicating a send.
- Retrying a message after its provider session loses resumable state can start a new conversation and explains that outcome. Intentional session stops have distinct feedback from lost connections.
- Provider delivery settlement fences late events and publications after workspace loss, keeping stopped sessions from being projected as running again. The conservative provider idle policy and its recovery after sends without a turn, turn-less sessions, and failed turns are now documented explicitly.

### Git, projects, and interface fixes

- Clone parent folders can be browsed on the selected server. Add Project waits for host platform information and preserves its entered data while metadata loads.
- Automatic fetch attaches again when an unavailable Git repository is repaired.
- Hosting CLI launch failures retain their category and recovery guidance in request dialogs. Diagnostics distinguish unavailable timing from measured short operations without exposing private launch context.
- Git Manager keeps selected rows aligned with the opened diff, preserves selection through unchanged status refreshes, and shares remaining Changes-panel space between its list and diff. Settings uses the height available above the status bar.
- Side-by-side image diffs use each image's natural dimensions within the preview pane, avoiding one-pixel thumbnails.
- Expanded the readable text-size floor across chat, Git Manager, Settings, sidebar, and other controls. Complete native visual and typography qualification remains tracked below.

### Remote updates and protocol reliability

- Remote-server updates use shared named confirmation from Settings and sidebar, advisory running-work counts, download/protection/restart progress, actionable failure and Retry, and operator instructions for manual hosts. Host notices identify the requester; browser reload prompts preserve unsent input.
- Desktop primary HTTP requests share the bridge-owned bearer cache, so backend restart invalidates old credentials; a late failed exchange cannot clear its replacement.
- The orchestration HTTP snapshot now uses its declared client read model with full thread details and archived/deleted markers. Shared Rust serializers preserve existing WebSocket output; a populated cross-language fixture guards decoding.
- Heartbeat regressions distinguish controlled scheduling cadence from real-connection survival, and Git status overflow retry has cross-language contract coverage.

### Runtime, packaging, and validation

- Native process sampling starts lazily instead of scanning all host processes on every server construction; requested diagnostics and owned-process cleanup retain on-demand discovery.
- Automated provider, hosting, Git, SSH, and desktop fixtures isolate user configuration and credentials. The hermetic guard rejects host provider/hosting executable resolution and credential reads; Unix test-child watchdogs reap owned descendants after parent interruption or death.
- Desktop shutdown-race tests observe the exact runtime join. SSH fixtures retain explicit cleanup and loopback behavior across native platforms; delayed-interpreter watchdog fixtures establish their intended TERM immunity before interpreter startup.
- Packaged composer fixtures advertise the native Claude skill catalog consistently. Queue smoke checks verify visual FIFO independently of temporary virtualized DOM slot order, retaining reload, steering, and exact provider-input checks.
- Windows upgrade evidence records a timed-out version probe as unavailable after verified child cleanup, preserving the overall installer deadline and strict installed-version checks.
- Release preflight explains workflow-token permission mismatches before native builds. Cold macOS Intel CI and seeded-build budgets account for the complete required jobs, preserving runtime assertions and all supported platform rows. Both macOS release jobs verify Finder's rendered icon from their exact mounted DMG payload before upload.
- Intel desktop and server distributions build on supported macOS 15; desktop installers retain the same signature and Finder pixel checks. Native macOS 26 Intel runtime validation remains separate. macOS 15 verification does not establish hosted macOS 26 Intel Finder qualification.
- AppImage packaging reports unsupported GdkPixbuf loader layouts with actionable guidance. Native Windows trust-command coverage, living procedures, and issue-specific evidence reports were expanded.

### Known limitations and qualification still in progress

- The remote-update feature is integrated ([#16](https://github.com/mubeda/BibCode/issues/16)); native qualification remains incomplete. The previous-stable Windows qualification did not establish the installed candidate, and observation hardening is separate from an actual installation pass.
- The remaining typography audit ([#27](https://github.com/mubeda/BibCode/issues/27)), complete light/dark screenshot matrix ([#29](https://github.com/mubeda/BibCode/issues/29)), and required manual SSH check on a real Mac ([#38](https://github.com/mubeda/BibCode/issues/38)) remain open. Source and hermetic tests do not establish those native scenarios as passed.
- End-to-end-encrypted file transfers ([#18](https://github.com/mubeda/BibCode/issues/18)) remain deferred and are excluded from this release.
- The supplementary throttled browser immediate-close profile for legacy whole-request attachment delivery remains unqualified. API-side queue completion does not guarantee receiver delivery; staged uploads require their normal completion/admission flow.
- The desktop restart guard retains its documented check-then-exit limitation around an update admitted concurrently with a manual restart.

### Downloads

Desktop installers and standalone server distributions support macOS, Linux, and Windows on ARM64 and x64. Linux server `.deb` and `.rpm` packages are included for both architectures. Stable desktop updater payloads and signatures use the six-target `latest.json` manifest.

On macOS, copy BiBCode.app from the DMG to Applications before launching it. macOS bundles remain ad-hoc signed and unnotarized; Windows installers remain without Authenticode.

**Full Changelog**: https://github.com/mubeda/BibCode/compare/v0.7.2...v0.7.4

## [v0.7.2] - 2026-10-01

BiBCode v0.7.2 restores skill discovery across AI providers and fixes request
creation, terminal clipboard shortcuts, file-tree refreshes, and folder downloads.

### AI skills and provider configuration

- The Chat AI command menu discovers skills for the active workspace and provider
  instance, including user-level skills outside the repository. Codex, Claude,
  Cursor, and OpenCode use their effective user configuration instead of an
  environment-wide catalog discovered from the server's own directory.
- Switching workspaces or provider configuration cannot display an older
  workspace's catalog. Loading, partial discovery, and failures have feedback
  and Retry preserves the draft.
- Cursor discovers nested and linked skills across its supported roots. Claude
  skill visibility and invocation aliases are preserved. OpenCode requests use
  the workspace directory and retain skill classification.
- Configured sensitive environment values reach native provider launch and
  discovery without being mistaken for redacted placeholders.

### Pull and merge requests

- Every creation entry point opens the shared review dialog. The target starts
  unselected and must be chosen explicitly before any commit, push, or request
  creation; typing a branch name alone cannot enable the action.
- Source and target dropdowns show only fetched branches from origin, including
  remote branches that also have a local copy. Local-only branches, other
  remotes, and symbolic HEAD entries are excluded. Use Fetch to refresh the list.
  An unpublished checkout is not preselected for ordinary request creation.
- Selecting another source keeps the current checkout and working files intact.
  Title and description suggestions come from that source's tip commit, rather
  than the newest commit anywhere in the repository. Edited content survives
  source changes, and changing source requires a new target selection.
- The server receives the exact reviewed branches, rejects invalid or identical
  choices before mutation, and never substitutes master or main as the target.
  Selected local sources publish with an exact origin refspec without force or
  tags; origin-only sources need no push.
- Combined commit/push/request actions explain their fixed source and reread Git
  before retrying, preserving completed commits and generated branches. Changed
  sources require review again; existing requests are reused instead of duplicated.
- Older servers that cannot honor source and target choices disable creation
  with update guidance, including after reconnect. Plain Push remains separate
  from request creation.

### Terminals and files

- Unix PTY launches preserve Rust's spawn handshake. Failed executable or
  interpreter launches report an error instead of returning false success and
  aborting the child process.
- Ctrl+C copies selected AI-terminal output and Ctrl+V pastes through the
  terminal's native clipboard handling. Ctrl+C without selection still interrupts.
  Selecting text keeps keyboard focus; Add to chat is available on right-click.
- Files refreshes no longer crash with “Unknown directory child index” when
  an entry changes between a file and a folder. Surviving selection and focus
  remain usable after the refresh.
- Folder-download failures retain their reason and recovery guidance instead
  of showing only a generic error. Sanitized diagnostics identify client,
  desktop, and server failure stages without exposing signed download URLs.
- Desktop downloads mint their access token after destination selection, so
  waiting in the picker does not consume the token lifetime. Failed archive
  production rejects the download stream, and failed desktop streams remove
  partial files instead of saving an incomplete ZIP as a successful download.

### Validation and documentation

- Added behavioral regressions for workspace/user skill catalogs, provider
  configuration, remote request selectors, reconnect compatibility, partial
  retries, native clipboard behavior, tree transitions, and download failures.
- Updated provider, architecture, source-control, observability, and native
  validation documentation to describe the supported behavior and diagnostics.

### Downloads

Desktop installers and standalone server distributions are provided for macOS,
Linux, and Windows on ARM64 and x64. Linux server `.deb` and `.rpm` packages are
included for both architectures. Stable desktop updater payloads and signatures
are available through `latest.json`.

On macOS, copy BiBCode.app from the DMG to Applications before launching it.

**Full Changelog**: https://github.com/mubeda/BibCode/compare/v0.7.1...v0.7.2

## [v0.7.1] - 2026-09-29

BiBCode v0.7.1 adds remote branch checkout to Git Manager and improves
switching branches with uncommitted work.

### Git Manager

- The branch picker searches fetched remote branches alongside local
  branches, without regard to case. Select `origin/develop`, for example,
  to create and check out a local `develop` branch that tracks it. Use
  **Fetch** to discover branches added on the remote.
- Remote branches appear in their own group, with checkout as their action.
  Existing local branches are preserved; if the local name already exists,
  the error explains how to select or rename it. Local and remote rows stay
  distinct even when their displayed names match.
- **Bring my changes** carries non-conflicting edits while preserving Git's
  overwrite protection, occupied-worktree checks, and operation-in-progress
  guards. **Leave my changes** saves a stash before switching. Failed
  checkouts show their error inside the changes dialog and allow retry.
- Partial staging of new files works when Git is configured to use mnemonic
  diff prefixes or omit prefixes. Git Manager now requests a consistent
  patch format, preserving unselected file contents through partial stage,
  unstage, and discard operations.

### Diffs and commit messages

- Review diffs retain their file names when Git uses mnemonic, omitted, or
  custom diff prefixes. Both review sources and Git Manager request the
  same canonical patch format without changing your Git configuration.
- Generated commit messages name the changed files correctly with those
  Git display settings, instead of falling back to a generic subject.

### Connections

- Heartbeat scheduling no longer accumulates delays when timers wake
  slightly late.

### Release reliability and contributor documentation

- CI and release verification now run package test tasks one at a time as
  intended, keeping Rust compilation from competing with running suites.
  The full CI test job has enough time for both Rust passes, SSH integration,
  and cleanup without shortening any checks. Native CI also allows cold
  macOS Intel builds to finish host tests, recovery probes, and packaging.
- SSH tunnel test fixtures use numeric loopback without reverse-DNS lookups,
  making their readiness independent of the build host's DNS configuration.
- Claude hook tests wait for server admission before toggling activity,
  removing a timing assumption from stale-request checks.

- Release, flaky-test diagnosis, and Linux desktop-validation procedures
  now live in shared repository documentation for Codex and Claude Code.
  Automated checks keep the two copies of the release skill synchronized.

### Downloads

Desktop installers and standalone server distributions are provided for
macOS, Linux, and Windows on ARM64 and x64. Linux server `.deb` and `.rpm`
packages are included for both architectures. Stable desktop updater
payloads and signatures remain available through `latest.json`.

On macOS, copy BiBCode.app from the DMG to Applications before launching it.

**Full Changelog**: https://github.com/mubeda/BibCode/compare/v0.7.0...v0.7.1

## [v0.7.0] - 2026-09-27

BiBCode v0.7.0 makes remote work more reliable: clones survive reconnects,
slow connections can finish loading, and shared terminals stay readable
across windows. The release also brings workspace cards to the left panel,
faster Git updates, clearer message-delivery errors, and Linux desktop and
update-recovery fixes.

### Chat and agents

- Failed and uncertain messages explain what happened, name the provider
  instance, and say how **Retry** and **Dismiss** affect the queue. A refused
  model or option fails once instead of retrying forever; its notice offers
  **Dismiss** and explains how to send a corrected message. Later messages
  say **Waiting for an earlier message** instead of offering a **Send now**
  that cannot work.
- A queued turn that starts as the previous turn finishes is no longer cut
  off by the previous turn's idle timeout. If a workspace disappears during
  a turn, the conversation stops showing **Working**, keeps the partial
  reply, and holds queued messages for **Send now** after the workspace
  returns.
- Provider instances use the same name in Settings, model pickers, chat
  headers, context meters and delivery notices. Partially configured
  providers no longer appear ready in Settings but disabled when sending;
  Cursor is enabled by default unless you explicitly turned it off. A
  disabled provider no longer claims to be installed before it is checked.
- Codex custom models accept their configured reasoning effort, and Claude
  Fast Mode follows the selected model's capabilities, including aliases.
  A later multi-select question keeps your selections instead of answering
  itself after the first pick.
- The work log uses plain titles such as **Session ready** and **Turn
  completed**, names tool steps, and shows provider warnings with their
  explanation. Context-window and question-card text is easier to read.

### Workspace and terminals

- The left panel groups the primary checkout and worktrees into outlined
  workspace cards, showing status, branch, pull or merge request, local
  changes, terminals, model, age and other chats. It opens wider on a first
  launch while respecting smaller windows and your saved width.
- Card and project menus group their actions and add **Pull**, **Copy Branch
  Name**, **New Worktree…** and **Show Hidden Worktrees (N)**. Cards and
  in-app menus support keyboard navigation; disabled menu items remain
  reachable so you can read or hear why they are unavailable.
- When several windows share a terminal, the window you use controls its
  size and the others mirror it without garbling the screen. **Sized for
  another window** offers **Fit to this window**. Reopening or reloading a
  terminal no longer replays terminal-query replies into your command line.
- Tabs visibly mark their selection, and the command palette highlights
  the action Enter will run after filtering. **Retry** keeps keyboard focus
  while it works, explains when it is waiting for a connection, and cannot
  start duplicate reads while busy.

### Git Manager and source control

- Commits, branches, tags, stashes and fetches made from another terminal,
  including BiBCode's terminal panel, refresh the Git Manager promptly.
  History decorations stay current, duplicate refreshes are reduced, and
  long stash lists scroll inside their panel.
- **Clone from URL** no longer stops after 30 seconds and keeps running on
  the server through a dropped connection. The dialog reconnects to the
  same clone, and **Cancel clone** reaches the server after reconnection.
  Failed or cancelled clones clean up the folder they created; retries
  refuse incomplete earlier clones instead of adding a broken project.
- Git transfers allow time for large repositories and report stalled HTTP
  transfers clearly. Repositories without a commit show **No commits yet**
  instead of **Detached HEAD**.
- Changes, History, Tags and the primary workspace card explain whether a
  folder has no repository, damaged Git metadata, or an ownership trust
  problem. Unavailable actions show the same reason, and trust commands
  quote the folder for the server's shell. Repairing HEAD or config is
  noticed automatically, without leaving stale branches or errors behind.
- The chosen tab survives Git failures and reconnects. **Retry** stays busy
  for the checkout it is reading even when you switch tabs or worktrees;
  a failed History refresh keeps the commits already loaded.
- **Delete Worktree…** refuses while a session in that checkout is running
  or starting, including one started by another client. If removal fails
  after stopping idle sessions, their conversation context remains available
  for the next message.
- Self-hosted GitLab instances are recognised through configured `glab`
  hosts even when their domain has no "gitlab" in it. Pull Requests opens
  and switches repositories faster, GitLab uses **merge request** and `!N`,
  and create dialogs show the host's real address. While the host is still
  loading, the wording stays **change request**.

### Remote servers and sharing

- Large History pages and diffs can finish over slow connections without
  repeatedly disconnecting. A silent connection is detected and shows why
  BiBCode is reconnecting; a read interrupted twice waits for **Retry**
  instead of downloading the same result in a loop.
- Connecting allows up to two minutes to receive the server's settings
  after the socket is ready, with **Receiving settings from…** progress in
  the remote-server row and connection notices. **Slow requests** now lives
  in the status bar, with request and server names, instead of covering
  content with a persistent toast.
- SSH environments launch and pair correctly, reuse their saved credential
  on reconnect, and restart a server that stopped behind an existing tunnel.
  Remote steps have time limits and actionable errors; pairing work on the
  host is also bounded if the client goes away.
- Hosted pairing links stay open until you choose **Pair this backend**.
  Incomplete links explain what is missing instead of showing unrelated
  connection advice.
- **Rename…** in **Settings → Remote Servers** changes a saved server's
  name on this device without reconnecting it. Headless `bibcode serve`
  defaults to its hostname, and selecting a remote server no longer jumps
  back to Local during startup or background updates. **Share This Host**
  explains when a private default network route is missing.

### Desktop

- The Linux AppImage follows the system light or dark theme at launch and
  during live changes, including its native menus. Explicit Light and Dark
  choices stay in place. System-theme changes also reach every app route,
  and the browser UI served by `bibcode serve` paints its saved theme without
  flashing light first.
- Protected in-app updates work while **Share This Host** is enabled,
  keeping the pre-update backup and shutdown checks in place.
- If an update fails and the local server cannot restart, the app explains
  the failure, including a port already in use, and offers **Restart server**.
  A failed retry also offers **Restart BiBCode**. The downloaded update and
  unsent drafts are retained while the server recovers.
- Restarting an AppImage after an update or from recovery releases the old
  runtime and mount instead of keeping them alive until the app quits.

### Server reliability and performance

- Reconnecting clients reuse recent provider checks for up to five minutes,
  reducing repeated CLI launches and unchanged settings traffic. Manual
  refreshes and settings changes still take effect immediately.
- Git status resumes automatically after a busy client falls behind.
  Long-running subscription retries release their old resources, and event
  recovery reads bounded pages without forwarding events twice. Oversized
  RPC responses fail their own request while keeping the connection usable.
- Interrupted Git commands stop their helper processes too. Terminal commands
  that exit immediately report their exit status reliably, and provider
  helpers briefly retry an executable that is busy being updated. Attachment
  reuse is limited to the conversation that attached it.

### Developer and test infrastructure

- Server and desktop tests isolate provider and hosting CLIs, terminal homes
  and SSH configuration from the developer's machine. Regression coverage
  exercises slow links, SSH reconnects, process cleanup and React Compiler
  behavior, with bounded waits and fewer timing-dependent test failures.

### Downloads

On macOS, copy BiBCode.app from the DMG to Applications before launching it.

Desktop installers and standalone server distributions are provided for macOS,
Linux, and Windows on ARM64 and x64. Linux server `.deb` and `.rpm` packages are
included for both architectures. Stable desktop updater payloads and signatures
remain available through `latest.json`.

**Full Changelog**: https://github.com/mubeda/BibCode/compare/v0.6.2...v0.7.0

## [v0.6.2] - 2026-09-23

BiBCode v0.6.2 fixes terminals and tools on the Linux AppImage. Git, Python and
other system tools work again in BiBCode terminals, and so do Claude Code
status line scripts and the commands your agents run, on Fedora, Ubuntu,
Omarchy and other distributions.

### Fixed

- `git pull`, `git fetch` and other HTTPS Git commands in a BiBCode terminal
  on the Linux AppImage no longer fail with a `libcurl` "symbol lookup error",
  and system tools no longer print `libpcre2` "no version information
  available" warnings. BiBCode was handing the AppImage's own bundled
  libraries and paths to every program it started; terminals, agents and
  tools now get your normal system environment, as they would in an SSH
  session.
- Claude Code status line scripts and other tools that run the system Python
  start normally in BiBCode terminals on the AppImage instead of failing with
  "Failed to import encodings".
- Chat-mode and terminal-mode agents, their probes and helper processes, Git
  and source-control commands, and editors and file managers opened from
  BiBCode also run without AppImage paths or the launcher's forced GTK theme,
  display backend and Python settings. Extracted AppImages
  (`squashfs-root/AppRun`) are covered too.
- Commands started from BiBCode no longer search the current directory for
  libraries when the AppImage launcher left an empty library path.

### Downloads

On macOS, copy BiBCode.app from the DMG to Applications before launching it.

Desktop installers and standalone server distributions are provided for macOS,
Linux, and Windows on ARM64 and x64. Linux server `.deb` and `.rpm` packages are
included for both architectures. Stable desktop updater payloads and signatures
remain available through `latest.json`.

**Full Changelog**: https://github.com/mubeda/BibCode/compare/v0.6.1...v0.6.2

## [v0.6.1] - 2026-09-23

BiBCode v0.6.1 lets you keep typing while an agent is working. Messages you
send during a turn join a durable queue, send themselves in order when the
turn ends, or go straight into the running turn when you steer them. The
release also makes the Linux AppImage use the native Wayland backend, and
hardens provider and terminal recovery after a crash or a restart.

### Message queue

- Send a message while an agent is working and it becomes a queued card in
  the conversation instead of waiting behind a disabled composer. Cards keep
  their order, and the first one starts the next turn automatically when the
  current turn finishes.
- **Steer** on the first queued card delivers it into the turn that is still
  running, on Codex and on Claude, without starting a second turn. **Cancel**
  takes the message back out of the queue and returns its text to the
  composer, attachments included.
- **Stop** drains the queue back into your draft before it interrupts the
  turn, so nothing is sent by surprise and nothing is lost.
- The queue lives on the server, so every window sees the same queue: a
  browser tab, the desktop app and a remote client stay in step, and a reload
  or a server restart never double-sends or drops a queued message.
- Queued messages never send themselves into an approval prompt, a question,
  or a turn that ended in an error or an interruption. Those cards say
  **Waiting for you** and offer **Send now**.
- `Mod+Shift+Enter` steers the first queued message from the composer.

### Fixed

- Sending after a provider process exits mid-turn now starts a new provider
  session instead of failing against the dead connection. This includes
  **Send now** on a queued message that is waiting for you.
- A server restart while a turn was running no longer leaves the conversation
  stuck as if it were still working. The interrupted turn is settled, queued
  messages are held, and **Send now** resumes the conversation.
- Closing or restarting a terminal while it is still opening no longer starts
  the original command a second time. Terminal processes are also spawned off
  the async runtime, so a busy machine cannot stall unrelated work while a
  terminal starts.
- The Linux AppImage prefers the native Wayland backend on a Wayland session
  and falls back to X11 elsewhere. This fixes the window rendering about a
  third too large on Hyprland and Omarchy with fractional scaling (#15). Set
  `BIBCODE_GDK_BACKEND=x11` to force the previous behaviour.

### Downloads

On macOS, copy BiBCode.app from the DMG to Applications before launching it.

Desktop installers and standalone server distributions are provided for macOS,
Linux, and Windows on ARM64 and x64. Linux server `.deb` and `.rpm` packages are
included for both architectures. Stable desktop updater payloads and signatures
remain available through `latest.json`.

**Full Changelog**: https://github.com/mubeda/BibCode/compare/v0.6.0...v0.6.1

## [v0.6.0] - 2026-09-21

BiBCode v0.6.0 adds a Pull Requests module: a project-scoped view, next to
the Git Manager, that lists pull requests and merge requests, opens them,
reviews, edits, merges and checks them out locally, on GitHub and on
self-hosted GitLab.

### Pull Requests

- A **Pull Requests** button on each project header (after Git Manager) opens
  the hosted repository for the selected checkout. The view detects whether it
  can be used and explains what is missing: no `origin`, an unsupported
  provider (Azure DevOps, Bitbucket), a host that the `gh`/`glab` CLI does not
  know (with the exact `auth login --hostname` command), a missing CLI, or a
  host that is not authenticated. **Settings → Source Control → Pull
  requests** turns the module off and lists every configured GitHub and
  GitLab host with its authentication state.
- List with Open/Closed tabs (GitLab: Open, Merged, Closed, All), search,
  author, assignee, reviewer, review-status, draft, label, milestone and
  target-branch filters, sort, and explicit **Load more**.
- Detail page in the shape of the GitHub pull request page: header with
  state, branches and server-computed merge readiness; Conversation with
  comments, reviews, threads, suggestions, reactions and system events;
  Commits; Checks (GitLab: Pipelines); Files changed with lazy diffs,
  **Viewed** state and an ignore-whitespace toggle. The selected tab lives in
  the URL.
- Reviewing: post, edit and delete comments; reactions; reply, resolve and
  unresolve threads; inline comments from a diff line with **Insert
  suggestion**; a pending review submitted as Comment, Approve or Request
  changes against the head you reviewed; dismiss and re-request reviews;
  GitLab approve, revoke, remove your change request and apply suggestions
  with an optional commit message.
- Editing: title, description and base branch; reviewers, assignees, labels
  and milestone through searchable pickers with a five-second **Undo**;
  lock (GitHub reasons) and unlock; convert to draft and mark ready; close
  and reopen.
- Merge box with the methods the repository allows, subject and body,
  delete-branch and auto-merge options, and a confirmation that names the
  method, target and options; bypass of branch requirements with its own
  warning; update branch or rebase when behind; revert a merged request into
  a new one; delete a merge request (GitLab).
- **Checkout** for local verification into the current checkout, another
  worktree or a **New worktree…**; blocked checkouts show the Git Manager's
  reason; a started checkout always completes even if the window closes.
- Every control that the host does not allow stays visible, disabled, with
  the host's reason. Drafts (comments, replies, pending review, title,
  description, merge message) survive navigation and reload. Actions on the
  same request are serialized on the server; permissions are re-read before
  each write; a changed head is reported instead of merged.
- Verified end to end on GitHub and on a self-hosted GitLab 19.3 instance.
  Along the way: `glab` JSON bodies now send an explicit content type, GitLab
  inline notes with subclass ids parse, and repeated CLI probes are memoized
  for thirty seconds so GitLab actions take about half the time.

### Git Manager and Source Control

- Worktree toolbars no longer show **Loading worktrees…** after the list has
  loaded.
- Worktrees created from a pull request use the head branch name, or
  `<head>-pr-<n>` when that branch is already checked out elsewhere.

### Server

- A supervised process spawn retries briefly while the executable is still
  busy being written, and fixture capture reads wait for content (test-only
  robustness on hosted runners).

### Downloads

On macOS, copy BiBCode.app from the DMG to Applications before launching it.

Desktop installers and standalone server distributions are provided for macOS,
Linux, and Windows on ARM64 and x64. Linux server `.deb` and `.rpm` packages are
included for both architectures. Stable desktop updater payloads and signatures
remain available through `latest.json`.

**Full Changelog**: https://github.com/mubeda/BibCode/compare/v0.5.13...v0.6.0

## [v0.5.13] - 2026-09-18

BiBCode v0.5.13 shows where pending changes live in the Source Control panel,
narrows Files-panel upload tokens to a single file, and makes download and
upload names behave on every platform.

### Source Control

- Pending changes are grouped by folder inside each section. A folder row
  shows the full relative directory (shortened from the start so the deepest
  part stays readable), a file count, a collapse chevron, and a checkbox that
  stages, unstages, or selects every file in that folder in one request. File
  rows underneath show only the name and its diff stats.
- A **Group by folder / Flat list** toggle next to the section actions is
  remembered per user. The flat list keeps file names visible and shortens
  only the directory.

### Git Manager

- **New branch** now forks from the branch you have checked out (or the
  current HEAD commit when HEAD is detached) instead of the repository's
  default branch, and the dialog shows that base branch in a highlighted chip
  before you confirm.

### Files panel transfers

- An upload URL is now bound to one file name; a leaked upload link can no
  longer write any other name in that folder, and a request that names a
  different file is refused.
- Download names with non-ASCII characters arrive intact in browser mode
  (`Content-Disposition` carries an RFC 5987 encoded name), and a name that
  previously broke the response no longer does.
- Upload names are validated for the filesystem that stores them: Windows-only
  rules (reserved names, `<>:"|?*`, trailing dots or spaces) apply only when
  the server runs on Windows, so Linux and macOS workspaces keep accepting
  their legal names. Names up to 255 bytes upload; the desktop host shortens
  an over-long download name instead of refusing it, and on Windows renames a
  download that Windows could not store, reporting the saved path.
- A refused upload now names the file in its message.

### Desktop

- macOS builds stay ad-hoc signed; the README and the release runbook explain
  that folder and network permissions are asked again after each update.

### Downloads

On macOS, copy BiBCode.app from the DMG to Applications before launching it.

Desktop installers and standalone server distributions are provided for macOS,
Linux, and Windows on ARM64 and x64. Linux server `.deb` and `.rpm` packages are
included for both architectures. Stable desktop updater payloads and signatures
remain available through `latest.json`.

**Full Changelog**: https://github.com/mubeda/BibCode/compare/v0.5.12...v0.5.13

## [v0.5.12] - 2026-09-17

BiBCode v0.5.12 adds Download and Upload to the Files panel for local and
remote environments, gives the Git Manager a Tags tab with push options, and
fixes four left-panel and Git Manager presentation problems.

### Files panel

- **Download** on a right-clicked file saves that file; on a folder it saves a
  `.zip` of the folder. The desktop app asks for a destination folder and never
  overwrites an existing file (`name (2).ext`); a browser uses its own
  download location. Folders over 2 GiB or 200,000 entries are refused with a
  message before the download starts; symbolic links and special files are
  skipped, ignored files are included.
- **Upload Files…** on a folder row, or on the tree background for the
  workspace root, opens a file picker and uploads the chosen files into that
  folder. It is disabled on file rows with the reason in the label. A file
  that already exists asks before it is replaced; a failure names the file and
  the rest of the batch still uploads. Files up to 1 GiB each are accepted.
- Both actions work for remote environments. Transfers stream over two new
  token-authenticated routes on the server that owns the workspace
  (`/api/transfers/{token}`, five-minute signed tokens bound to one file,
  folder, or upload directory), so they work on every connection profile.
  After an upload the file tree and the Git status refresh at once.

### Git Manager tags

- A **Tags** tab after Changes and History lists local tags and, per remote,
  the tags that remote advertises, in collapsible sections whose state is
  remembered per project. Remote tags are queried when the tab opens and on
  its refresh button; rows are marked when a tag is missing locally or points
  elsewhere, and an unreachable remote shows its reason with Retry.
- Creating a tag offers **Push to `<remote>` after creating**; if that push
  fails the tag still exists locally and the failure says so.
- Push, publish, and force push confirm in one dialog with **Also push tags**,
  which sends every local tag with the branch in one atomic push.
- Annotated tags are compared by the commit they point to on both sides, so a
  tag that matches the remote is no longer reported as differing.

### Left panel and Git Manager

- A selected project node stays selected in the left panel until another
  thread is opened.
- The Git Manager toolbar shows the connected environment next to the project.
- The merge dialog's **Merge commit** option is the default and stays visibly
  selected.
- A thread that runs in its own worktree shows its branch as a muted label
  after its title instead of a folder icon that looked like the project's
  "New worktree" action.

### Server

- Asset and transfer URL tokens share one signed-token module with separate
  purposes, so a token minted for one can never be redeemed as the other.
- The route inventory used by the maintenance audit now lists the transfer
  routes.

### Downloads

On macOS, copy BiBCode.app from the DMG to Applications before launching it.

Desktop installers and standalone server distributions are provided for macOS,
Linux, and Windows on ARM64 and x64. Linux server `.deb` and `.rpm` packages are
included for both architectures. Stable desktop updater payloads and signatures
remain available through `latest.json`.

**Full Changelog**: https://github.com/mubeda/BibCode/compare/v0.5.11...v0.5.12

## [v0.5.11] - 2026-09-16

BiBCode v0.5.11 makes the left panel follow Git Manager branch changes at
once and makes the active host and the managed project visible at a glance.

### Left panel and Git Manager

- The project row's branch label updates as soon as a Git Manager or
  source-control mutation finishes, or a terminal command exits, instead of
  waiting for the passive status summary's 30-second cycle.
- Worktree rows follow a Git Manager checkout, branch create, rename, delete,
  pull, merge, rebase, cherry-pick, revert, or reset without waiting for the
  worktree catalog's polling interval.
- The Git Manager shows which project it manages: the project's header row
  stays highlighted in the left panel while the manager is open, and the
  toolbar leads with the project's name, with its checkout path on hover.

### Environment rail

- The selected host is framed by a primary-colored ring and unselected hosts
  are muted, so the active host is unambiguous next to the panel separator.

### Downloads

On macOS, copy BiBCode.app from the DMG to Applications before launching it.

Desktop installers and standalone server distributions are provided for macOS,
Linux, and Windows on ARM64 and x64. Linux server `.deb` and `.rpm` packages are
included for both architectures. Stable desktop updater payloads and signatures
remain available through `latest.json`.

**Full Changelog**: https://github.com/mubeda/BibCode/compare/v0.5.10...v0.5.11

## [v0.5.10] - 2026-09-15

BiBCode v0.5.10 makes Git Manager merges keep their promises, detects and
launches Zed as an external editor, lets Add Project browse remote host
folders, and fixes Create Worktree and terminal input problems.

### Git Manager merges

- **Merge commit** always records a merge commit. It never fast-forwards and
  overrides repository settings such as `merge.ff` or branch merge options
  that would skip the commit or squash it.
- **Squash merge** now works in repositories that set `merge.ff=false`,
  `merge.ff=only`, or a branch `--commit` merge option; Git previously
  rejected or aborted the squash.
- The bypass-hooks option of the squash-merge operation now applies to the
  squash commit itself.
- The merge dialog disables Merge and says **Nothing to merge** when the
  source branch has no commits the current branch lacks.

### External editors

- **Open in Zed** now appears when Zed is installed. Zed is detected on `PATH`,
  through the `zeditor` alias, a Flatpak export (`dev.zed.Zed`),
  `~/.local/bin`, the macOS app bundle CLI, and the Windows per-user install
  directory.
- Every external editor is resolved through one shared server catalog.
  Detection runs on the server that owns the environment, so a remote
  environment lists the editors installed on that remote host.
- Flatpak editors are launched with access to the opened file's directory, so
  projects outside the home directory open without extra Flatpak overrides.

### Add Project on remote hosts

- Remote hosts, and browser clients without a native dialog, open a folder
  browser that lists the selected host's directories; **Type a path instead**
  switches to manual entry of an absolute or home-relative path. Local and WSL
  locations keep the native folder picker.
- The Settings remote directory picker uses the same browser and stays stable
  through the dialog's exit transition.

### Create Worktree

- The **Reuse branch** control is visible whenever a branch is selected. It is
  enabled for a free local branch and disabled, with an explanation, for a
  remote branch or a branch already checked out elsewhere.
- A branch list that fails to load is reported in the dialog with a recovery
  hint, and a typed name still creates a new branch.

### Terminals

- `Shift+Enter` inside a terminal sends a soft newline, so Codex and Claude
  Code prompts insert a line break instead of submitting; plain `Enter` still
  submits.

### Release engineering

- Raised the publication preflight budget to 60 minutes after v0.5.9 approval
  runs reached the previous 30- and 45-minute limits while the full test graph
  was still running. Every gate stays enabled, and the workflow contract and
  release runbook record the measured limits.

### Downloads

On macOS, copy BiBCode.app from the DMG to Applications before launching it.

Desktop installers and standalone server distributions are provided for macOS,
Linux, and Windows on ARM64 and x64. Linux server `.deb` and `.rpm` packages are
included for both architectures. Stable desktop updater payloads and signatures
remain available through `latest.json`.

**Full Changelog**: https://github.com/mubeda/BibCode/compare/v0.5.9...v0.5.10

## [v0.5.9] - 2026-09-11

BiBCode v0.5.9 fixes Git network operations from the Linux AppImage and adds
repeatable compatibility coverage for Debian, Ubuntu, Fedora, and Arch.

### Linux Git compatibility

- Fixed **Fetch origin** and other system Git operations failing from the Linux
  AppImage with `symbol lookup error` when Fedora's `libcurl` loaded an
  incompatible `libnghttp2` bundled by the AppImage.
- Isolated Git and source-control helper processes from both the current
  AppImage library directory and stale `.mount_*` directories inherited after
  application updates. This applies to text and binary-output Git commands.
- Preserved unrelated host library directories, credential and SSH-agent
  settings, command-local environment overrides, and Linux loader semantics for
  current-directory entries. The desktop process environment remains unchanged.
- Kept ordinary non-AppImage server launches unchanged and avoided
  distribution-specific library paths, so the fix uses each host's own system
  Git dependency set.

### Validation and supported distributions

- Added a production-runner regression that builds an intentionally
  incompatible shared library, proves the system Git HTTPS helper fails when it
  loads that library, and verifies the patched runner restores normal helper
  initialization without contacting an external Git server.
- Added CI coverage using system Git on Debian 12 and 13, Ubuntu 22.04 and
  24.04, Fedora 44, and Arch rolling. Coverage includes extracted AppImages,
  paths containing spaces, stale mounts, colon and semicolon separators, and
  parent-environment isolation.
- Reproduced the original Fedora failure and verified a patched dry-run fetch
  against the affected repository completed without a loader error or changing
  refs or `FETCH_HEAD`.
- Updated the Linux testing runbook, runtime architecture, CI reference, and
  script reference to define the cross-distribution Git compatibility contract
  and distinguish it from complete packaged desktop qualification.

### Downloads

On macOS, copy BiBCode.app from the DMG to Applications before launching it.

Desktop installers and standalone server distributions are provided for macOS,
Linux, and Windows on ARM64 and x64. Linux server `.deb` and `.rpm` packages are
included for both architectures. Stable desktop updater payloads and signatures
remain available through `latest.json`.

**Full Changelog**: https://github.com/mubeda/BibCode/compare/v0.5.8...v0.5.9

## [v0.5.8] - 2026-09-08

BiBCode v0.5.8 improves remote terminal responsiveness and makes AI usage status
follow the server you are working on.

### Remote terminal responsiveness

- Added capability-negotiated, ordered terminal input. Updated clients can send
  subsequent keystrokes before the previous write's reply, reducing the extra
  queue delay on remote connections. A controlled 120 ms round-trip test reduced
  median time queued before sending from about 59 ms to under 1 ms. Network
  round-trip latency still affects when remote output appears.
- Added bounded input windows and reserved RPC capacity for control operations,
  including when terminal traffic competes with persistent subscriptions.
  Unicode paste and control sequences retain their delivery order.
- Bound each input lease to its physical connection and exact terminal process.
  Failed, duplicate, incomplete, disconnected, or stale input cannot be replayed
  into a replacement process. A delayed old attachment request cannot replace
  a newer attachment's lease.
- Added **Reconnect input** after delivery failures. It reattaches to the
  existing agent process without restarting it or replaying discarded text.
- Fixed input preparation after open, reopen, restart, and fresh attachment so
  immediate programmatic writes work before the terminal renderer arrives.
  Visual panel hiding and moving preserve the existing input binding.
- Older servers retain the existing serialized input path. Update both the
  desktop client and remote server to activate ordered input; failures on the
  new path never silently retry through the old path.

### Correct AI usage and environment status

- Claude and Codex usage now comes from the environment selected in the rail,
  rather than always using the primary local server.
- Manual/background refresh and usage-reset actions target that same selected
  environment. Late responses remain associated with their original server.
- A loading or disconnected remote server no longer borrows local account
  usage. Terminal counts and remote diagnostics also follow the selection,
  while the separate local desktop diagnostic source remains available.

### Reliability and validation

- Fixed newly active center panels remaining blank while a geometry update is
  waiting for paint. Initial and activation layout measurements run before
  paint and refresh replaced targets, while ordinary resizing remains batched.

- Fixed macOS process termination when navigation cancels an in-flight WebKit
  request. Optimized builds now retain the exception unwinding required by
  Wry's recovery path, with a native release-profile regression and build guard.

- Wait for native navigation and the new document's load event after desktop
  test reloads. This avoids sending JavaScript into a document being replaced.
  Readiness generations are recorded only in test builds. Backend logs and
  bounded macOS crash summaries are retained for native test failures. macOS
  smoke tests now verify and run an isolated installation copied from the DMG.
  Scenario reloads restore the test motion guard, while motion assertions
  explicitly exercise native transitions.

- Made packaged desktop validation independent of suspended macOS paint frames,
  wait for native viewport resizing and workspace terminal controls, and target
  Pierre selection shortcuts
  at the shadow editor on Windows. Existing edit, undo, and lifecycle assertions
  remain in the native platform suite.

- Added regression coverage for input ordering, queue bounds, cancellation,
  stale attachments, legacy-server compatibility, immediate writes after
  lifecycle changes, and provider-usage isolation.
- Added a native encrypted-transport test that delivers reversed frame arrivals
  into a real PTY in the correct order and refuses another socket's lease use,
  even when it authenticates with the same bearer.
- Integrated current main without reverting its toolchain changes and
  regenerated the new RPC fixtures against the current Effect protocol.
- Updated the connection/RPC architecture, workspace guide, and native testing
  procedures for input recovery and selected-server usage.

### Downloads

On macOS, copy BiBCode.app from the DMG to Applications before launching it.

Desktop installers and standalone server distributions are provided for macOS,
Linux, and Windows on ARM64 and x64. Linux server `.deb` and `.rpm` packages are
included for both architectures. Stable desktop updater payloads and signatures
remain available through `latest.json`.

**Full Changelog**: https://github.com/mubeda/BibCode/compare/v0.5.7...v0.5.8

## [v0.5.7] - 2026-09-07

BiBCode v0.5.7 makes remote servers easier to identify when sharing a host or
saving a paired connection.

### Remote server sharing

- The **Share this host → Address** dropdown now displays each endpoint's IP
  address or hostname instead of repeated labels such as “Local network” and
  “Private network”. Active LAN, Tailscale, and NetBird interfaces can be
  distinguished directly in the list, with duplicate endpoint URLs removed by
  the existing selection logic.
- **Automatic (LAN)** remains available. Explicit network addresses appear once
  native sharing is enabled; endpoint availability, default selection, public
  address restrictions, and pairing behavior remain unchanged.

### Server aliases

- Added **Server alias (optional)** to the **Add Server** pairing-code form.
  The alias is saved on the connecting device and appears in its saved-server
  list and environment rail, including after reconnecting or restarting.
- Aliases are trimmed; blank input uses the name supplied by the pairing code.
  Failed pairing preserves the entered alias for retry, while successful
  pairing clears the completed form.
- Aliases use the existing connection catalog labels and retain the
  storage-instance identity introduced in v0.5.5. They do not rename the remote
  host, change its identity, or affect names on other clients.

### Reliability, validation, and documentation

- Fixed loopback/SSH-tunnel pairing being rolled back when an already-active
  standard credential could not call the administrative confirmation RPC. The
  client now verifies that credential through its connection supervisor;
  server permission checks and pending-pairing confirmation remain enforced.
- Fixed a terminal cleanup race by retaining a child process's exit result for
  late subscribers, including children that finish before a watcher attaches.

- Added regression coverage for address selection, alias persistence and
  hydration, blank aliases, and failed-pairing retry behavior.
- Updated the remote-access guide, connection-runtime documentation, and
  macOS, Linux, and Windows native validation procedures.

**Full Changelog**: https://github.com/mubeda/BibCode/compare/v0.5.6...v0.5.7

## [v0.5.6] - 2026-09-04

BiBCode v0.5.6 is a supported dependency and toolchain convergence release. It
moves the web, desktop, server, relay, and repository tooling onto one reviewed
set of current compatible versions while preserving the native Rust/Tauri
runtime and the existing browser/desktop RPC boundary.

### Toolchains and frontend foundations

- Standardized development on Node.js 26.8.1, pnpm 11.25.0, Rust/Cargo 1.98.0,
  Vite+ 0.3.0, Vite 8.2.2, and the single Vitest 4.1.11 runtime supplied by
  Vite+. The main workspace now uses TypeScript 7.0.2; the Astro marketing app
  remains on TypeScript 6.0.3 until its public checker supports TypeScript 7.
- Updated React and React DOM to 19.2.8 with matching types, and refreshed the
  Base UI, Lexical, TanStack, fonts, icons, DOM test runtime, and other
  maintained frontend dependencies as compatible cohorts.
- Moved Pierre Diffs to stable 1.3.6 and its public editing API, removed the
  retired Pierre prerelease patch, and retained diff review, partial staging,
  editor history, undo, and conversation rendering behavior.

### Runtime and dependency compatibility

- Converged Effect core and its selected v4 companions on
  `4.0.0-beta.107`. Alchemy remains on the newest compatible beta.72 release,
  paired with the exact Drizzle ORM and Kit RC5 build required by that train,
  avoiding the incompatible Effect RC.112 split.
- Updated the supported Rust and Tauri dependency floors under Rust 1.98,
  including the source compatibility repairs required by the new compiler and
  libraries. The application remains a native Rust/Tauri desktop and server
  runtime; no production Node.js service or Electron host was introduced.
- Retained WebdriverIO 9.29 and the Tauri automation service/plugin 1.2 cohort.
  The 1.3 line remains blocked until upstream fixes teardown ordering and aligns
  its globals/expect dependency train.

### Reliability, security, and maintenance

- Reworked vendored-reference synchronization into an exact,
  history-independent snapshot transaction. Linked worktrees share one writer
  lock; literal Git paths, pruning, casing, and file modes are preserved; and
  typed failures, defects, interruption, and timed rollback all quiesce their
  child processes before recovery advances. An unverifiable recovery keeps the
  lock for explicit repair instead of exposing partial state.
- Refreshed the exact Effect and Alchemy reference snapshots and made the
  dependency ledger declaration-complete: 221 audited entries, no pending row,
  and no unaccounted direct dependency or toolchain declaration.
- Hardened Clerk frontend-domain validation by rejecting malformed or
  unsupported Punycode labels before URL construction. Valid IDN custom Clerk
  domains remain unsupported until BiBCode owns one deterministic
  cross-runtime IDNA validator.
- Updated immutable GitHub Actions pins, release/test contracts, native port
  probing, process-watchdog coverage, raw Git parsing, and repository identity
  checks used by the cross-platform build and packaged-test paths. The Git
  broadcaster cancellation regression now proves synchronous lifecycle
  cancellation and joined cleanup without depending on a five-second scheduler
  race, and Claude hook-plumbing coverage uses an isolated probe context under
  parallel load. Catalog joins now reserve a workspace's current direct path
  before any retained-snapshot fallback, preventing duplicate old/new ownership
  after a retarget; its integration coverage uses an owned healthy-refresh
  boundary.

### Supported release assets

- Desktop installers for macOS 11+ on Apple Silicon and Intel, Linux on ARM64
  and x64, and Windows 11 ARM64 plus Windows 10/11 x64.
- Standalone server archives for all six OS/architecture targets, plus ARM64
  and x64 Debian and RPM packages and `bibcode-server-SHA256SUMS`.
- Signed updater payloads and a six-target `latest.json` manifest for the
  stable in-app update channel. macOS applications remain ad-hoc signed and
  unnotarized, and Windows installers remain without Authenticode.

**Full Changelog**: https://github.com/mubeda/BibCode/compare/v0.5.5...v0.5.6

## [v0.5.5] - 2026-09-04

BiBCode v0.5.5 fixes desktop pairing: **Add Server** refused every pairing code
with "Server already saved" even when no server was saved at all.

### Pairing fixes

- A saved remote server is now identified by the host's storage instance id
  rather than by the environment id the host declares about itself. Every
  BiBCode server declares the same id — `local` — including the server the
  desktop app runs in process, so the app's own **Local** environment and every
  remote host claimed one key in the client's environment registry. Pairing saw
  that key already taken and refused the code; removing the saved server could
  not help, because the entry it collided with was Local, which cannot be
  removed. Two different remote servers would have overwritten each other the
  same way. Reproduced in the desktop app on a data root that had never seen the
  remote host, and verified afterwards against an independent second server:
  both hosts declare `local` with different storage ids, the remote pairs
  end-to-end encrypted, and it now appears in the environment rail alongside
  Local instead of replacing it.
- The host's declared id is kept beside the client's own key, and the connection
  resolver checks the endpoint against that stored value on every connect, so
  the identity assertion is preserved rather than dropped. Servers saved before
  this release carry the declared id in their existing field and resolve through
  it unchanged — no re-pairing and no migration.
- The manual endpoint-and-token path identifies a server the same way, keeping
  the declared id for hosts that report no storage id.
- "Server already saved" now names the entry that was collided with instead of
  printing one generic sentence, so the dialog says which saved server to
  reconnect to or adopt.

### Documentation

- The remote architecture document records how a saved remote is identified and
  why a host's declared id cannot key it. The Linux, macOS, and Windows desktop
  runbooks check that a paired server appears alongside Local and that a second
  offer from the same host is refused by name.

## [v0.5.4] - 2026-09-04

BiBCode v0.5.4 fixes the desktop workspace sidebar: the floating **Toggle main
sidebar** control sat on top of the environment rail's first entry, so aiming
at **Local** collapsed the sidebar instead of selecting the environment.

### Interface fixes

- The environment rail now reserves the same topbar strip the thread sidebar
  header reserves, so the first environment entry starts below the fixed
  toggle instead of underneath it. The rail's separator line is continued
  across the reserved strip, keeping the header edge unbroken between rail and
  sidebar. On a native macOS titlebar the control resolves to the top-left
  52px column, which is exactly the rail's width, so the two overlapped
  completely; a WebKit geometry harness built from the shipped stylesheet
  reported 672 px^2 of overlap and a hit-test at Local's centre landing on the
  toggle, and reports no overlap with Local receiving the hit after the fix.
  The thread sidebar brand drops its control-clearance margin because the
  control no longer overlays that header, while the collapsed-sidebar centre
  panel header keeps using the shared offset variable. A regression assertion
  pins the reserved strip ahead of the environments group.

## [v0.5.3] - 2026-09-03

BiBCode v0.5.3 fixes the encrypted pairing channel in every desktop app: with
the v0.5.1 connect policy and the v0.5.2 macOS transport exception in place,
pairing still ended as "Server unreachable" because the client rejected the
server's handshake reply.

### Connection fixes

- The end-to-end-encrypted channel now reads WebSocket frames delivered as
  `ArrayBuffer`, which is what every real browser hands over once the socket
  is switched to `binaryType "arraybuffer"`. The client previously treated
  such frames as non-binary, failed the Noise handshake as a protocol error
  right after receiving the server's reply, and closed the socket without
  sending its pairing message. Verified end to end inside a WebKit page
  carrying the app's policy against a live server: the handshake completes,
  the pairing token is consumed, and the session is minted. A regression test
  drives the handshake through a socket that delivers `ArrayBuffer` frames.

### Test reliability

- The blocked-remote cancellation test in the Git status broadcaster awaits
  the cancellation before releasing the blocking permit, removing a race that
  failed a release preflight under CI load.

## [v0.5.2] - 2026-09-03

BiBCode v0.5.2 is a macOS-only fix on top of v0.5.1: the desktop app can now
reach plain-HTTP remote servers on a LAN or tailnet, which App Transport
Security had been refusing before any packet left the machine.

### Connection fixes

- The macOS bundle now merges an `Info.plist` that relaxes App Transport
  Security for web content only (`NSAllowsArbitraryLoadsInWebContent` and
  `NSAllowsLocalNetworking`) and declares the Local Network usage description,
  so **Add Server → Pairing code** works against `http://` servers. Native
  code keeps the default policy, and the hardening test rejects the blanket
  `NSAllowsArbitraryLoads`.

### Documentation

- The remote architecture and release documents record the macOS gate beside
  the webview connect policy introduced in v0.5.1.

## [v0.5.1] - 2026-09-03

BiBCode v0.5.1 makes headless servers pairable from the desktop app without a
browser detour, keeps them running across reboots as a per-user service, and
fixes two connection blockers found in real use: the desktop webview refused
plain-HTTP remote servers, and a WebKit downgrade left the Linux desktop unable
to open its connection database.

### Headless server pairing

- Added `bibcode pairing offer`, which mints an encrypted `bibcode://pair?code=…`
  offer directly against the data root, beside a running server, for pasting
  into **Add Server → Pairing code**. Endpoint and reach rules are shared with
  the Share tab, and the command fails closed until the server has started on
  that data root once.
- `bibcode serve` now prints a ready-to-paste `pairingCode` in its startup line
  when bound to a routable address. `--no-startup-pairing-offer` (or
  `BIBCODE_NO_STARTUP_PAIRING_OFFER=1`) keeps that credential out of service
  logs; loopback and wildcard binds print none.
- The Add Server dialog names the CLI as a source of pairing codes alongside the
  Share tab.

### Per-user background service

- Added `bibcode service install | uninstall | status`, which installs a systemd
  user unit on Linux (enabling lingering so it starts at boot), a LaunchAgent on
  macOS, or a logon scheduled task on Windows, running `bibcode serve` as the
  invoking user with that shell's `PATH` so provider CLIs keep finding their
  credentials. Nothing ships inside the Linux packages; the definition is
  written on request.

### Connection fixes

- Fixed the desktop webview policy that made every Add Server attempt against
  a LAN or tailnet server fail with "Server unreachable" before a packet left
  the machine, on all desktop platforms. `connect-src` now admits `http:` and
  `ws:` in addition to loopback and TLS, while scripts and default sources stay
  same-origin; a hardening test pins the policy.
- The Linux desktop now offers its acknowledged reset when WebKit reports
  "Unable to establish IDB database file", which happens when an AppImage
  bundling an older WebKitGTK opens a connection database migrated by a newer
  one. The dialog explains each cause, and the runbook documents the data-root
  isolation that avoids it.
- Server bind failures now report the address and the operating-system error
  instead of a bare "failed to bind the server listener".

### Release reliability

- The updater signature verifier covers all six supported desktop targets,
  including Linux ARM64 and Windows ARM64, and manual release repair runs stay
  pinned to the immutable tag while using current release tooling.

### Documentation

- Remote access and standalone server guides cover the CLI pairing offer, the
  startup pairing code, and running the server as a per-user service. The
  remote architecture document records the offline offer path, the startup
  offer, the service installer, and the webview connect policy. The three OS
  runbooks add headless pairing, restart, and service validation steps.

## [v0.5.0] - 2026-09-03

BiBCode v0.5.0 adds first-class remote environments, a complete project-level
Git Manager, and a dedicated Agents view. It also expands native desktop and
standalone-server releases to six OS/architecture targets and hardens the
connection, process, packaging, and test boundaries exercised by those
features.

### Remote servers and secure connectivity

- Added **Remote Servers** settings, pairing-code and `bibcode://` deep-link
  flows, manual and SSH-assisted connection setup, saved-server lifecycle
  controls, compatibility/version status, remote update actions, and an
  environment rail that scopes projects and actions to the selected machine.
- Added authenticated Noise NK transport with bounded record fragmentation,
  no-downgrade credentials, pinned host identity, transport-scoped sessions,
  and explicit protocol-compatibility negotiation for off-host connections.
- Added grant-derived sharing state and verified exposure transitions. Windows
  remote access uses a program-scoped firewall rule and rolls back firewall,
  listener, and persisted state when widening or narrowing cannot complete.
- Hardened pairing and session authority across cancellation, reconnects,
  concurrent server processes, stale delivery, duplicate requests, revocation,
  forwarded loopback peers, and bounded per-principal byte/message capacity.
  Remote failures remain typed and retryable without silently substituting a
  local or WSL backend.
- Added remote server update discovery and installation through the existing
  desktop-owned updater boundary, including status badges and bounded
  multi-server checks.

### Project-level Git Manager

- Added a GitHub Desktop-shaped centre panel for each project, covering working
  tree and staged changes, per-line and per-hunk selection, commit/amend/undo,
  safe discard, paged history and diffs, branches, tags, fetch/pull/push,
  publication and force-with-lease, stashes, merge previews, rebase,
  cherry-pick, squash, reorder, revert, reset, conflict recovery, and image
  diffs.
- Added an on-demand pull-request and checks pane with GitHub, GitLab, and Azure
  provider resolution. Pull-request creation now opens a non-mutating review
  dialog and only publishes the branch and creates the PR after final
  confirmation; retries reuse an existing pull request.
- Kept Git Manager activity server-owned, bounded, non-interactive, and free of
  background telemetry. Repository generations fence stale reads, concurrent
  mutations share one owner, capabilities degrade independently, and remote
  environments retain the same typed RPC boundary.
- Improved the final packaged behavior found during macOS and Windows native
  validation: clean checkouts select **History**, dirty/loading selections are
  preserved, merge recovery stays on **Changes**, history rejects stale pages,
  symbolic remote `*/HEAD` pointers are not shown as branches, and a temporarily
  missing upstream tracking ref no longer makes the manager unavailable.
- Redesigned the pull-request review dialog for readable repository/base/head
  metadata, clear branch-publication guidance, stable padding, and a fixed
  action footer.

### Agents view and interface polish

- Added a full-height **Agents** view with environment/project/status grouping,
  filtering, unread state, provider identity, branch and conversation previews,
  live detail, and capped server-pushed shell summaries.
- Raised the sidebar and navigation text floor, increased the default sidebar
  width with double-click reset, and improved Linux WebKitGTK font hinting and
  subpixel rendering without changing other applications' GTK settings.
- Added a shared orange panel-separator token and aligned the environment rail,
  sidebar, content headers, Git Manager, diff/file/preview panels, terminal,
  status bar, and top frame in both themes.
- Corrected route, capability, stale-status, dialog, and layout edge cases found
  during packaged macOS, Linux, and Windows interaction testing.

### Native releases and standalone server packages

- Expanded the release matrix to macOS, Linux, and Windows on both ARM64 and
  x64. Desktop downloads now include two DMGs, two AppImages, and two NSIS
  installers; the signed updater manifest contains all six matching targets.
- Added standalone `bibcode` server archives for all six targets plus native
  ARM64/x64 Debian and RPM packages, install-and-run container tests, a sorted
  SHA-256 manifest, and optional minisign signatures.
- Hardened Windows ARM64 and x64 builds with architecture-aware MSVC setup,
  drive-safe portable ZIP creation, checkout-local Vite+ execution, cached NSIS
  tooling, explicit sidecar execution manifests, bind-only port probes that do
  not trigger firewall prompts, and targeted cleanup for test-generated rules.
- Hardened Linux packaging around an Ubuntu 20.04 server compatibility build,
  native package smoke matrices, AppImage portability, minimal RPM curl
  dependencies, and ownership restoration after container builds.
- Hardened macOS/Linux startup PATH hydration so login-shell probes detach from
  inherited controlling terminals, accept a complete framed result without
  waiting for lingering descendants, and reap their process group before
  desktop startup continues.

### Data, compatibility, and validation

- Database migrations 46–49 add pairing reach metadata, a durable pairing-offer
  idempotency ledger, shared authentication-authority revision state, and active
  pairing-delivery state. Existing stores continue through the verified
  pre-migration backup path.
- Remote transport, Git Manager, Agents-view, provider-check, and update
  contracts are additive; no intentional breaking API change is documented.
- Expanded native CI, release-candidate validation, packaged desktop UI and
  upgrade smoke tests, remote Docker validation, source-control fixtures, and
  cross-platform runbooks. The macOS Git Manager flow was exercised against a
  real private GitHub repository through branch, diff, staging, commit, history,
  push, pull-request, checks, tag, fetch, and checkout behavior.
- Stabilized release gates by target-gating macOS-only test imports, giving
  uncached Rust workspace jobs an explicit workflow budget, and replacing a
  scheduler-sensitive Git broadcaster teardown timer with canonical lifecycle
  retirement. Windows forced-shutdown coverage now exercises the production
  timeout instead of a scheduler-sensitive 250 ms fixture window, and
  cross-process auth revocation coverage distinguishes queued prior revisions
  from the forbidden post-revocation event. Authority-expiry coverage starts
  its short-lived grant only after nonessential fixture setup is complete.
- Removed an accidental literal NUL from tracked TypeScript source and added a
  repository-wide guard so text-source corruption fails tests immediately.

### Supported downloads and trust

- macOS 11+ Apple Silicon (`arm64`) DMG
- macOS 11+ Intel (`x64`) DMG
- Linux ARM64 AppImage
- Linux x64 AppImage
- Windows 11 ARM64 NSIS installer
- Windows 10/11 x64 NSIS installer
- Standalone server archives for all six targets, plus Linux ARM64/x64 `.deb`
  and `.rpm` packages and `bibcode-server-SHA256SUMS`

macOS builds remain ad-hoc signed and unnotarized, and Windows installers remain
without Authenticode. Tauri updater payloads are independently signed and
verified by BiBCode before publication.

**Full changelog:** [v0.4.2...v0.5.0](https://github.com/mubeda/BibCode/compare/v0.4.2...v0.5.0)

## [v0.4.2] - 2026-08-25

BiBCode v0.4.2 makes desktop updates easier to understand and recover from,
while keeping Codex and Claude terminal interfaces readable across app-theme
changes.

### Safer, observable desktop updates

- Added live update-protection progress for every local backend, including the
  current protection stage, elapsed time, and active mutation count while
  BiBCode drains work, quiesces the runtime, checkpoints SQLite, creates a
  verified backup, and stops the backend.
- Classified RPC methods through the typed contract inventory so long-lived
  read subscriptions do not block an update, while unknown methods still fail
  closed as mutations.
- Kept verified backup protection as the default and the primary retry path.
  Installing without a backup is available only after a real protection
  attempt fails and the user explicitly acknowledges the risk; the native host
  rejects forged first-attempt bypasses.
- Preserved exact backend-topology safety for the acknowledged fallback: the
  desktop host still snapshots and stops the running native and WSL backends,
  restarts that same set if installation fails, and reports each environment
  as skipped instead of protected.
- Improved the protection-failure dialog so retry, exact secondary exclusions,
  and the destructive no-backup action remain distinct and correctly laid out.

### Terminal and agent compatibility

- Kept each Codex terminal on its launch palette until an explicit restart, so
  changing the BiBCode app theme cannot make Codex composer text disappear or
  leave the terminal half-repainted on macOS, Linux, or Windows.
- Applied the resolved terminal palette when opening agent and script
  terminals, including the OSC foreground, background, cursor, and Windows
  console markers that terminal applications snapshot at spawn.
- Prevented a light in-band color-scheme reply from selecting Claude Code's
  broken fullscreen light path inside the embedded xterm host, while retaining
  dark-scheme and OSC color support.
- Removed inherited `NO_COLOR`/disabled-color host settings from PTY launches
  unless the launch explicitly opts out, and advertised true-color support so
  agent TUIs do not silently lose their ANSI colors.
- Changed the device-local terminal-theme default to **Follow app theme**;
  **Always dark** remains available for users who prefer a fixed terminal
  palette.

### Release reliability

- Prevented the chat surface from reading an unavailable nested platform value
  while server configuration is still partial, so opening a local draft cannot
  fail during configuration bootstrap.
- Made the startup activity-recovery test use a current fixture timestamp so it
  continues to exercise unresolved-versus-completed recovery after the
  production 30-day completed-activity retention window advances.

### Compatibility and downloads

- No database migration or intentional breaking API change is included. New
  updater progress and skipped-protection fields are additive and decode with
  safe defaults.
- The release pipeline provides macOS 11+ Apple Silicon and Intel DMGs, a Linux
  x64 AppImage, and a Windows 10/11 x64 NSIS installer, plus signed updater
  payloads and the four-platform `latest.json` manifest.
- macOS builds remain ad-hoc signed and unnotarized; Windows installers remain
  without Authenticode. Tauri updater payloads are independently signed and
  verified by BiBCode.

**Full changelog:** [v0.4.1...v0.4.2](https://github.com/mubeda/BibCode/compare/v0.4.1...v0.4.2)

## [v0.4.1] - 2026-08-24

BiBCode v0.4.1 is a reliability release for Git/worktree coordination, the
Files surface, provider error reporting, and embedded terminals. It replaces
poll-heavy or ambiguous state with lifecycle-owned observation, keeps UI state
honest across races and failures, and restores the intended Create Worktree
flow.

### Source control and worktrees

- Replaced per-project branch polling with server-owned, event-driven VCS
  observation. Native worktree and Git-metadata watches coalesce bursts, retain
  one trailing read, and use a bounded 60–300 second safety read when native
  observation is unavailable or misses an event.
- Added shared local/full status-read owners with cancellation leases, mutation
  epochs, publication fences, deterministic shutdown, and clean reattachment.
  A slow remote fetch, provider lookup, or cancelled caller can no longer delay
  or publish over newer local state.
- Added one automatic-fetch owner per physical repository. Linked worktrees
  share the default 180-second fetch, exact remotes are fetched once, failures
  use bounded backoff, and `0` still disables automatic fetch.
- Added lightweight passive VCS summaries for sidebar state. Fresh local and
  provider data publishes independently from pull-request enrichment; a prior
  matching PR may be retained for only one stale cycle, and provider failures
  no longer make the repository appear clean or unavailable.
- Reduced Git work by using one porcelain-v2 status snapshot, running numstat
  only for areas that exist, and setting `GIT_OPTIONAL_LOCKS=0` on background
  reads. Added native measurement tooling for Git-process rate and foreground
  mutation queue latency.
- Added bounded, no-follow repository fingerprints so healthy Focus refreshes
  can reuse trusted worktree inventory between mandatory five-minute Git
  reconciliations. Unknown, changed, malformed, replaced, or over-limit inputs
  fail open to a real inventory scan.
- Hardened create, publish, retarget, detach, remove, file-write, and stacked Git
  mutations so their status/catalog invalidation settles after the actual
  filesystem, Git, and durable ownership result—even when the requester
  disconnects, cancellation races, or a panic occurs.
- Reworked Create Worktree around one permanent Name editor plus optional
  Smart/GitHub/Branch sources. Exact local and remote refs no longer appear as a
  duplicate result, free local branches enable **Reuse branch** by default, and
  edited names remain stable.
- If a selected remote branch becomes local before submission, the server now
  reuses that free local branch. A branch already checked out by another
  worktree retains the safe suffixed-branch fallback, including concurrent
  creation races.
- Added strict Bitbucket request/body bounds and exact selected-remote handling
  when publishing repositories, including protection against option-shaped
  remote names.

### Files surface

- Added a server-authoritative workspace entry stream and immediate **Refresh**
  action. External file/folder creates, renames, and removals rescan without
  collapsing expanded folders; watcher startup now closes the initial-snapshot
  race with an explicit resync.
- Rebuilt the cached file index from concurrent tracked/ignored Git listings
  plus bounded directory walks. Ignored trees and empty directories remain
  visible, cold callers share one build, and ordinary warm reads start no Git
  work.
- Added explicit cache invalidation for create, rename, delete, duplicate, new
  parent paths, `.gitignore`, and `.git` classification controls while keeping
  ordinary existing-file content saves inexpensive.
- Added drag-and-drop moves to folders or the workspace root, correct new-entry
  parent selection, open-tab path updates after rename/move, and close-on-delete
  behavior.
- Failed, cancelled, or availability-raced moves and mutations now roll the
  optimistic tree back to server truth instead of leaving duplicated or stale
  rows. Refresh failures preserve the existing tree and remain retryable.
- Kept every directory as its own row rather than merging single-child folder
  chains, so actions and paths always target the directory the user sees.

### Providers, delivery, and runtime lifecycle

- Added compatible runtime error classes beside provider messages. The UI can
  now distinguish a provider-reported failure from a BiBCode transport,
  permission, or validation failure without guessing who is at fault.
- Preserved provider-native failure details and terminal reasons for Claude,
  Codex, Cursor, Grok, and OpenCode. Fixed healthy Codex turns with `error: null`
  being reported as failures and mapped documented refusal, output-limit, and
  content-filter outcomes truthfully.
- Made refused or uncertain delivery visible in the sidebar and thread status,
  derived atomically from the durable outbox. Retry, dismissal, or successful
  delivery clears it without overwriting provider-session identity or state.
- Hardened OpenCode event-stream handling so connection failures, HTTP errors,
  clean EOF, chunk failures, and explicit stop all publish their terminal state
  and close the provider stream. Supervisors no longer wait forever on a sender
  retained by a completed runtime.
- Tightened process, logging, provider, VCS, watcher, workspace, and catalog
  ownership across shutdown and reattachment so cancellation-ignoring work is
  still awaited and cannot publish into a replacement lifecycle.

### Terminal and interface fixes

- Added a device-local Terminal theme setting: **Always dark** by default,
  **Always light**, or **Follow app theme**. Terminal OSC colors and xterm's
  extended grayscale palette now match that choice, avoiding dark TUI panels on
  an otherwise light terminal.
- Fixed resize bursts that could strand Codex or another full-screen TUI at an
  intermediate PTY size. Every requested resize is retained and the worker
  coalesces only to the newest dimensions.
- Fixed center-panel separators disappearing against adjacent surfaces.
- Prevented stale sidebar and thread-status updates from overwriting newer
  unresolved-delivery, worktree, provider, or availability state.

### Data, compatibility, and documentation

- Database migrations 44–45 add provider error attribution and unresolved
  delivery projection fields. Existing stores upgrade through the normal
  verified pre-migration backup path.
- Contract additions are additive and older error-class values decode safely as
  unknown. No intentional breaking API change is documented.
- Expanded living architecture, source-control, workspace, observability, and
  cross-platform validation documentation. Added implementation plans and
  reference screenshots for the future full Git Manager UI; those planning
  documents do not claim that the complete planned Git Manager interface ships
  in v0.4.1.

### Validation and supported downloads

- `vp check`, all 11 `vp run typecheck` targets, 8,266 Vite+ tests, release
  smoke, Rust formatting, workspace Clippy with warnings denied, the full Rust
  workspace test suite, and the production desktop build passed with Rust
  1.97.1.
- Packaged macOS interaction was visually verified with Codex Computer Use,
  including the single-editor Create Worktree dialog and the checked/unchecked
  **Reuse branch** behavior.
- The release pipeline builds and verifies macOS 11+ Apple Silicon and Intel
  DMGs, a Linux x64 AppImage, and a Windows 10/11 x64 NSIS installer, together
  with signed updater payloads and the four-platform `latest.json` manifest.
- macOS builds remain ad-hoc signed and unnotarized; Windows installers remain
  without Authenticode. Tauri updater payloads are independently signed and
  verified by BiBCode.

### Known limitations

- External Files changes are detected within seconds rather than instantly;
  use **Refresh** for an immediate rescan. An arbitrary custom Git
  `core.excludesFile` also requires manual Refresh after it changes.
- The complete Git Manager interface described in the new implementation plans
  is future work; this release ships its VCS coordination, summaries,
  measurement, and reliability foundations.

**Full changelog:** [v0.4.0...v0.4.1](https://github.com/mubeda/BibCode/compare/v0.4.0...v0.4.1)

## [v0.4.0] - 2026-08-17

### Highlights

- Added an authoritative worktree catalog that discovers existing Git worktrees, lets users adopt one or all discovered checkouts without recreating them, and preserves physical identity across path aliases and reconnects.
- Added explicit recovery and removal flows for missing or present worktrees, including fresh server-side plans, dirty/stale-registration confirmations, durable retry receipts, and identity-safe cleanup on Windows, macOS, and Linux.
- Improved local desktop presentation: macOS and Linux now focus on the local environment, Windows keeps truthful WSL location and recovery controls, Cursor is enabled as a supported provider, and legacy Grok actions are hidden.
- Improved Activity timestamps and hierarchy while bounding Claude fallback ambiguity so stale or unrelated processes are not presented as controllable activity.
- Hardened provider, terminal, logging, persistence, update, and shutdown ownership under parallel load, including bounded OpenCode reaping, isolated native fixtures, and per-runtime process cleanup that preserves sibling desktop runtimes.
- Hardened Linux packaging and expanded repeatable native validation across macOS arm64/x64, Linux x64, and Windows x64.

### Data and compatibility

- Database migrations 40–43 add per-project worktree discovery state, repository identity pins, and durable worktree-removal receipts. Existing stores are migrated through the normal verified pre-migration backup path.
- No intentional breaking API change is documented. Older servers that do not advertise worktree-catalog support continue without the new catalog controls.
- macOS artifacts remain ad-hoc signed and unnotarized; Windows installers remain unsigned.

### Known issues

- Native Windows, Linux, and both macOS architectures require their respective release runners for final installer and updater verification.

**Full changelog:** [v0.3.13...v0.4.0](https://github.com/mubeda/BibCode/compare/v0.3.13...v0.4.0)

[v0.4.0]: https://github.com/mubeda/BibCode/releases/tag/v0.4.0
[v0.4.1]: https://github.com/mubeda/BibCode/releases/tag/v0.4.1
[v0.4.2]: https://github.com/mubeda/BibCode/releases/tag/v0.4.2
[v0.5.0]: https://github.com/mubeda/BibCode/releases/tag/v0.5.0
