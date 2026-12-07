# Workspace UI

BiBCode is split into left, center, and right work areas. The left panel
navigates agents and project/worktree threads, the center panel runs chats and
terminals, and the right panel hosts project tools.

The bottom status bar shows Claude and Codex usage by default for the
environment selected in the left rail, and also supports an opt-in Antigravity
usage meter (off by default; toggle any provider in **Settings → Status bar**
and manage per-environment **Usage access** consent there; Antigravity quota
limits also appear in chat, see [Antigravity](../providers/antigravity.md)).
Selecting a remote server changes both the displayed account usage and the
target of refresh or usage-reset actions. A server that has not returned usage
does not borrow the local server's values.

When a request has waited more than 15 seconds for a response, the status bar
shows a warning such as **2 slow requests**. Click it to see each request's name,
the environment it was sent to, and its start time. The warning goes away when
the requests finish. The hosted web app has no status bar, so there a bar holding
only this warning appears at the bottom while requests are slow.

## Host dashboard

The Host dashboard shows the computer a BiBCode server runs on: its CPU, its
memory and its disks. Each environment has one, so you can look at a remote
server's host as well as this machine. It opens in two forms.

- As a center panel, from the **Dashboard** command of a server (see
  [Server commands](#server-commands)) or from **Host dashboard** in the
  **Environment actions** menu on the environment card. Each server has one
  Dashboard panel; running the command again shows the panel already open.
- As a panel on the right, from **Settings → Remote Servers** (the **Host
  dashboard** button on a connected server) or from the **Resource Manager**
  popover in the status bar (its **Host dashboard** button).

Both forms show the same sections:

- **CPU** shows the current use and the number of cores, with a chart of the
  last 15 minutes.
- **Memory** shows used and total memory, with the same chart.
- **Volumes** lists each disk with its used and total size and its free space.
  A volume can carry a **Removable**, **Read-only** or **Not responding**
  badge. **Hidden volumes** below the list names each volume that is not shown
  and why: a network volume, a container layer, a file mount, a system mount
  (memory-backed system storage such as `/dev/shm` on Linux, or the running
  AppImage's own image), an empty volume, or the same storage as another
  volume. Hidden volumes are never sized.
- **Since** shows the time the server started and how long it has been up, then
  a table of the current, minimum, average, p95 and maximum use of CPU, memory
  and each volume, and a chart of the whole run. Each bar is an average, with
  its peak drawn lighter above it. The figures cover this server process only.
  They start again when the server restarts.

On macOS and Linux, free space is the free space of the volume itself: a
per-user quota is not applied. On Windows, total and free space are the
figures for the user the server runs as, so a quota on that user applies to
both. BiBCode does not read network volumes, so a disconnected share cannot
stall the dashboard.

The dashboard updates once a second while you can see it. It stops asking the
server when the window is hidden and starts again when you return. A reading
that is more than a few seconds old dims the values and says how old it is.

A notice at the top says when something is off:

- **Disconnected**: the connection to the server dropped. The last values stay
  on screen until it returns.
- **This server's version doesn't report host metrics**: the server is too old.
  Update it, or choose **Open Remote Servers** to find it.
- **Server restarted at** a time: the server restarted while the dashboard was
  open. The Since figures start again.
- An error from the server, with **Retry**.

If a disk stops answering, its volume shows **Not responding** and the
dashboard says that volume sizes are paused until the earlier reads answer.
If the list of volumes itself does not answer, the dashboard says so and shows
the volumes from the last list that did. CPU and memory keep updating.

An agent can read the same figures with the `host_metrics` MCP tool; it
returns mount points only for a file system root such as `/` or `C:\`. See the
[MCP reference](../reference/mcp.md).

## Server commands

Every server offers two commands where you choose it:

- **Open terminal** opens a terminal in the center panel, on that server, in
  the home folder of the user the server runs as (the folder the server's
  `USERPROFILE`, then `HOME`, names on Windows and `HOME` elsewhere, as for `~`
  in the folder picker).
- **Dashboard** opens that server's [Host dashboard](#host-dashboard) in the
  center panel.

You reach them in three places:

- In the Environments view, right-click a rail icon (the **Local** monitor or
  a saved server's letters), or focus it and press Shift+F10 or the Menu key.
  The menu acts on that server and does not change the rail selection. On
  **Local** it acts on the local backend in view, or on this device.
- On a server card in the Repositories view, the terminal and gauge buttons
  after **Git Manager**.
- On the environment card at the top of the Environments view, the same two
  buttons next to its **…** menu.

Each server has one terminal panel and one Dashboard panel. Running a command
again shows the panel already open; **Open terminal** keeps a running shell and
moves the keyboard focus to it, and starts a new shell if the last one exited.
The terminal belongs to the server, not to a chat. Leaving its panel keeps the
shell running. When the shell exits (for example after `exit`), the panel
closes and the view you opened it from comes back; the next **Open terminal**
starts a new shell. Its selection menu offers **Copy** only, and links
open in the system browser rather than in a chat's preview. On a phone the
sidebar closes so the panel is visible. After a reload the panel comes back for
the same server; if that server is no longer saved, the panel says it is not
available.

While a server is not connected, both commands are disabled and say why: the
menu item carries the reason, and the button's tooltip shows it. If the home
folder cannot be read, the server does not start the shell, or the connection
drops while the terminal opens, a **Could not open terminal** notice names the
reason and the previous view comes back. Run **Open terminal** again once the
server is connected.

## Left Panel

The panel opens 422px wide by default (a 370px projects panel beside the 52px
rail); on a narrower window it opens narrower so the main area keeps its
minimum width. Drag its right edge to resize it; the width is remembered, and
double-clicking the edge restores the default for the current window size.

The rail chooses which environment the panel shows: **Local** (this machine) or
one of your saved servers. The choice stays until you pick another entry;
background updates from this machine's server never switch it back to Local. If
the selected server is removed, the rail returns to Local. Saved servers show
the name you gave them on this device (see
[Remote access](./remote-access.md#name-a-saved-server)).

The **Environments | Repositories | Inbox** switch at the top of the left panel
picks what the panel lists; the choice is remembered on this device. On a
narrow panel the switch shows only its icons; hovering one names it.
**Environments** is the per-environment view described above. **Repositories**
hides the environment rail and lists one read-only card per Git repository,
matched by its `origin` remote, across every connected environment. Each card
holds one entry per checkout showing the environment, its connection state and
the folder path; that entry is the project itself, with the same menu, actions,
threads and worktrees. Projects without an `origin` get a card of their own
named after their folder. Unavailable environments appear dimmed. Cards are
sorted by repository name by default, so they keep their place as chats update;
the sort menu's **Sort repositories** choice also offers **Last user message**
and **Created at**, and is separate from the Environments view's project sort. In
this view the sort menu's grouping choice is hidden, and each entry's menu is the normal
project menu; its **Group into…** item affects the Environments view.
Collapsing a repository card hides all its entries. Each entry keeps its own
collapse state, so collapsing one environment's entry leaves the others open.
Collapsing or expanding the project in Environments also updates its entries
here, except other environments' entries you have already toggled in this
view. The header's **Add project** button (also offered when the view is
empty) opens Add Project with its **Host** selector, so the target environment
is chosen in the dialog rather than on the hidden rail. A changed `origin`
moves its entry to the new card after the next refresh of that project: when
the window regains focus, after a Git action, or when you reopen the project.
An unsent message draft belongs to the repository's project rather than one
checkout: starting a new thread from another environment's entry of the same
repository continues that draft there, and its branch and worktree choice
resets.
Switching back to **Environments** restores the rail with its previous
selection.

**Inbox** lists agents across every connected environment, so like
Repositories it hides the rail. Four tiles sit at the top, each with a live
count: **All Agents** (every agent), **Needs Attention** (Pending Approval and
Awaiting Input), **Working**, and **Done**. An agent whose status is unknown
(stale, not observable on this platform, or on a disconnected environment)
counts only under All Agents. One tile is always selected, and the list below
shows that tile's agents, most recent activity first, with the same rows as
the Agents view. Until you pick a tile, the Inbox shows Needs Attention while
an agent needs you, otherwise All Agents, and remembers that choice on this
device only once every environment has reported; a tile you pick is
remembered at once. Counts show a dash while agents load. When the list may be
incomplete, a note above it says why: a named server needs attention (its
data must be recovered, moved or reconfigured; **Show in Environments**
switches to Environments with that server selected), is not connected (with
**Open Remote Servers**, or **Diagnostics** for this machine), or is
reconnecting, or the saved servers couldn't be read (with **Diagnostics**).
The Intel-build warning and local backend notices appear in the Inbox too.
Selecting an agent marks it read and opens its worktree with that agent in
front: its chat (brought back if you had closed every tab), its chat panel, or
its AI Terminal. The row stays highlighted while that agent is on screen.
An empty tile says so, for example **No agents are running.**

The **Search** row is followed by an **Agents** nav row, then Projects. Its
unread-count badge covers agents across all connected environments and is hidden when nothing is unread. Selecting
the row opens the full-screen Agents view; its top strip has a back arrow for
returning to the normal workspace, the title **agents**, and an **N unread**
badge.

The view's list column provides a filter, grouping by **Status** (the default),
**Project**, or **Environment**, an unread-only bell, and a menu with **Mark all
read**. Status groups have counts and appear in a fixed order, with Done
collapsed by default:

1. **Working**
2. **Pending Approval**
3. **Awaiting Input**
4. **Unknown**
5. **Done**

Each agent gets its own row: a thread's chat, and each AI Terminal it hosts,
even in a workspace with no chat session. Selecting a terminal row shows that
terminal.

**Unknown** holds agents whose status BiBCode cannot vouch for. The row's label
says why:

- **No update:** the agent was Working but has reported nothing for 30 minutes.
- **Offline:** its environment is disconnected.
- **Status unavailable:** BiBCode has no way to observe it. That applies to
  Cursor and Grok terminals, to every AI Terminal on Windows, and to Claude
  Terminals running a Claude Code that BiBCode has not verified.

A session that failed reads **Failed** in Done.

**Which AI Terminals report a status.** On macOS and Linux, Claude, Codex and
OpenCode AI Terminals report their agent's status. A Claude Terminal needs Claude
Code 2.1.220 to 2.1.337, installed directly or through mise. A newer Claude Code
reads **Status unavailable** until a BiBCode update verifies it. On macOS it must
also be Anthropic's signed build. On a slow Linux disk, a Claude Terminal can
also read **Status unavailable** when copying the build takes longer than
BiBCode waits. These terminals run with BiBCode's status observer even when
**AI Terminal** activity is off; that setting now controls only the detailed
Subagents and Background Tasks activity.

**Requests the agent stopped waiting on.** An approval or question left
unanswered when its turn ended (Stop, a crash, a restart) is expired and
leaves Pending Approval and Awaiting Input.

**Workspace cards.** A card's status glyph includes its AI Terminals. A dashed
circle means an agent whose status is unknown, and it never reads Done. Each row opens with the project name, the provider icon, the status
dot, and the relative time, then shows the branch as its main line (the
checkout's current branch, as in the left panel), the thread
title, a one-line conversation preview, and a footer with the status, the
provider, and the environment badge. While a thread is working, the preview
shows its current tool; otherwise it shows the latest assistant message or
prompt. Rows from environments that are not live are greyed and add the
environment's availability to the badge. Unread rows carry a dot and stay bold
until visited.

Selecting an agent row marks it read and shows its live session in the right
pane while keeping the list visible. The per-row **Jump to workspace** action
exits to the normal workspace view and re-points the environment rail to that
row's environment.

Projects are shown as cards lifted off a recessed list background, in both the
Environments and Repositories views; in the Repositories view the repository is
the card and each environment checkout is a shaded band inside it. A project's
chats are workspace cards drawn as rows inside the project card, without their
own outline: the open card has a fill and selected cards a tinted outline. Dark
mode separates the layers more strongly and brightens secondary text on the
cards so it stays readable. A workspace card has up to three lines:

- **Line 1:** a status glyph, the title (bold while unread), a **primary**
  chip on the main checkout, and a pin when pinned. Hovering or focusing a
  worktree card shows **Archive**; holding the thread-jump modifier shows its
  number instead.
- **Line 2:** the branch (hidden when it equals the title), the pull or merge
  request number (`#12`, or `!57` on GitLab), coloured by state and opening
  the request when clicked, a dot for uncommitted changes, a terminal icon
  while a terminal process runs, and a globe that opens a discovered local
  server.
- **Line 3:** the provider icon, what the agent is doing (its current tool
  while working, otherwise the latest reply or prompt, or **Delivery failed**
  or **Delivery uncertain** when a message didn't land), the model (its short
  name, or its identifier such as `sonnet` when the catalog gives it none), and
  how long ago that was.

The glyph's shape carries the status: a hand (needs approval), a question mark
(waiting for your answer), a spinner (working or connecting), a warning
triangle (failed), a checklist (plan ready), a filled dot (finished, not opened
yet) and a hollow ring (idle). A collapsed project and the **Show more** row
show the most urgent glyph among the cards they hide. A collapsed project hides
all its cards and discovered worktrees, the card of the chat you are viewing
included, and its header stays highlighted while it holds that chat. The cards
appear again when you expand it.

- The primary card represents the project's live checkout. Its title is the
  checkout's current branch, refreshed from Git rather than from a stored
  thread title. When Git cannot use the checkout, the title shows the project
  name and line 2 says **Not a Git repository**, **Repository unreadable**,
  **Repository not trusted**, or **Repository unavailable**, with the full
  explanation on hover and for screen readers.
- The primary card is backed by an undeletable default thread; to remove it,
  remove the project from its header.
- Worktree cards represent worktree threads. Creating a worktree creates both
  the Git worktree and its thread before the first message.
- Other chats open in a worktree show as **N more chats** under its card;
  chats in the main checkout count on the primary card. The count includes
  finished chats the panel did not load. Selecting it lists the checkout's
  chats; the ones the panel did not load follow, 20 at a time, and selecting a
  chat opens it in its workspace.

To load quickly, the panel loads each server's live and recent threads: every
working or waiting agent, every workspace card, threads you pinned, left unread
or have open, and the newest finished ones (25 in all, and at least the 3
newest of each project). A project with more finished threads ends with **N
older threads**; selecting it loads them 20 at a time (**Load 20 more**), and
**Hide older threads** folds them away again. While the server is not
connected the row reads **N older threads: reconnect to load**. In the Agents
view and the Inbox, the **Done** group ends with **Show older**, which loads
the finished agents the panel did not load, chat panels included; when none
loaded, the Agents view offers **Show older finished agents** instead. The command
palette's search also asks the server once you pause typing, and lists matches
the panel did not load under **Older threads**. Under its results it says
**Searching older threads…** until the server answers, offers **Retry** when
the search fails, and names any server that is not connected, whose older
threads it cannot search. A thread you open from these lists opens as usual,
however slow the connection.

Tab moves between cards; **Enter** opens one, and **Shift+F10** or the
**Menu** key opens its menu at the card.

The sidebar says **No projects yet** only after every configured environment
has connected and returned a successful empty project snapshot. During startup,
reconnects, unavailable environments, storage-location changes, or recovery
conditions it shows that availability state instead. Cached project rows stay
visible during those conditions and are replaced only after a newly accepted
environment completes synchronization. When an environment cannot connect, the
notice names it ("<name> is not connected."); hover or focus that line for the
reason, which the chat's banner states in full.

In a chat whose environment is not connected, the banner above the composer
gives the state in its title and the reason once in its body, and the composer
says only that the environment is not connected. The banner offers
**Reconnect** where this client reconnects in place. For a remote environment
in the desktop app, which manages remote connections in **Settings → Remote
Servers**, the banner and the sidebar notice offer **Open Remote Servers**
instead.

Use the project `+` action to create a worktree. The Create Worktree dialog has a
permanent Name field, an optional Smart/GitHub/Branch **Create From** selector,
an agent picker, advanced options, a Create more toggle, and Ctrl+Enter submit.
The agent picker starts on **Settings → Agents → Default Agent**, including for
a project on another server. That setting also chooses the agent of a newly
added project's Main. If the project's server does not offer that agent, or it
is not ready there, the picker starts on the first ready chat. A line under the
picker names the reason, and it goes away when you pick an agent. **Create
worktree** stays disabled until the project's server is connected, has sent its
agents, and has one of them ready. Until then, the line says what it is waiting
for. When no agent is ready, the line says where to sign in to or enable one.
Selecting any branch suggests its name and shows **Reuse branch**. It is enabled and on by default
for a free local branch; for a remote branch or a branch already checked out
elsewhere it stays visible but disabled, with a note explaining that a new
branch will be created from it through the server's safe suffixed-branch flow.
If the branch list fails to load, the dialog says so and a typed name still
creates a new branch. Edited names are preserved. Typing an exact local
or remote branch selects that ref and hides the result rows below the input.
Picking a row fills the field with that branch, which closes the list the same
way; editing the field clears the choice and brings the rows back. In Smart, a
field that exactly names a branch is that branch even when the name is a number
such as `2026`; type `#2026` for the GitHub item instead. The field is
the choice, so it survives switching between Smart and Branch, and changing
Project clears it. Every opening of the dialog starts fresh: Name and Create
From are empty, Smart is selected, Advanced is collapsed with no base override,
Create more is off, the Project is the one you opened it from (or the first
project), and the agent follows Default Agent. This holds after a creation and
after you close the dialog. While it stays open, your input survives a failed
create and data refreshes. With **Create more** on, a successful create clears
Name and Create From for the next worktree and keeps the project, mode, agent,
base override and Advanced for that batch. If the chosen remote branch becomes
local before submit, the server reuses it when free and still suffixes it when
another worktree owns it.

BiBCode's Git follows your system Git settings for line endings, Git LFS,
symlinks and long paths, so a new worktree and a reverted turn hold the same
files your own Git would write, LFS files included. It never opens a sign-in
window. Fetches, including the one before a worktree that starts from `origin`,
use the credentials your Git credential helper already stores, and otherwise
fail with an authentication error; sign in with your own Git, then retry.

Use Add Project to open one existing project folder, clone a Git URL, or create
a new Git repository. It starts on the environment selected in the rail. On
macOS and Linux desktop, it shows a **Host** selector when saved remote servers
are available, offering **This device** and those servers, and omits it when
this device is the only host. On Windows, the selector is labelled **Location**
and also offers the usable WSL locations. Browser clients retain connected-host
selection. Local and mapped
WSL locations use the native folder picker. Remote hosts, and browser clients
without a native dialog, open a folder browser that lists the selected host's
directories; **Type a path instead** switches to manual entry of an absolute
or home-relative path. Selecting a folder adds that folder as one project and
does not scan for nested repositories.

While host information is loading, manual entry keeps the path editable and
explains why **Open project** is unavailable. The button becomes available when
the information arrives, keeping the entered path and selected host. Nothing is
submitted automatically.

In **Clone from URL**, **Browse…** beside **Parent folder** opens the native
picker for local and mapped WSL locations, or a directory browser on the selected
server for remote hosts and browser clients. The browser names the server and
starts at the entered parent folder. Choose a folder to return to the clone form;
the repository is cloned beneath it on that same server. **Cancel** or **Back**
keeps the Git URL and parent folder as entered. Manual path entry remains available.
**Create new project** offers the same **Browse…** for its parent folder: the
native picker locally, or the selected server's directory browser, returning to
the form with the project name kept.
If browsing fails or the connection drops, use **Refresh** in the browser or
return to the form; its input is retained.

While a clone runs, the clone form stays open with **Cancel clone**. If the
connection to the host drops, the clone keeps running there: the form shows
"Lost the connection to <host>. The clone continues on the server;
reconnecting…", and when the connection returns it resumes following the clone
and adds the project once it finishes. Cancelling stops Git, shows "Clone
cancelled.", and removes the folder the clone created; while disconnected, the
form shows **Cancelling…** until the host is back, and it accepts a new clone
only once the host has confirmed the cancel. If the clone had already finished,
the form says so and names its folder; the folder stays unregistered, and the
next **Clone** into it adds it. While the form shows the reconnecting line or
**Cancelling…**, you can close the dialog: the clone is cancelled once the host
is back, and a new clone of that URL into that folder waits for the cancel to
finish. Closing the window
during a clone asks the host to cancel it, but a closing or disconnected window
may not reach the host; the clone then keeps running there, and cloning the
same URL into the same folder later joins it or adds the finished repository.
A failed clone shows the reason in the form,
including a stalled transfer or an incomplete earlier clone in the chosen
folder (remove it or choose another folder). If the host cannot be reached
again, the form says so; cloning the same URL into the same folder later joins
the clone or adds the finished repository. The dialog closes once the project
has been added and opened.

Clicking a project header selects it and toggles its thread list; the header
stays highlighted as the selected node until you open a thread, and it is also
highlighted while that project's Git Manager or Pull Requests route is open.
Every header always shows **⋯** (project actions), **+** (New worktree),
**Git Manager** and, when enabled, **Pull Requests**. In the
Repositories view **Pull Requests** sits on the repository row instead, since
pull requests belong to the repository, not to one environment's checkout.

Menus separate their groups:

- **Worktree card:** **Open in ›**, **Pull** · **Copy Path**, **Copy Branch
  Name**, **Copy Thread ID** · **Pin** or **Unpin**, **Mark as Unread** or
  **Mark as Read**, **Rename…** · **Delete Worktree…**. A thread without a
  worktree offers **Delete Thread** instead, with an ellipsis when deletion
  asks for confirmation. While a session in the worktree is running or starting, on the
  card or in one of its other chats, **Delete Worktree…** is disabled with
  "Stop the running session before deleting this worktree." (the card hides
  **Archive** while its session runs, too). The removal dialog follows the same
  rule however it opens (this menu, a missing worktree's **Remove from
  BiBCode**, or **Delete** on an archived worktree in **Settings → Archive**):
  its delete buttons stay disabled, with that sentence shown, until the session
  stops. The server also refuses deletion while a session is running or
  starting, so a turn started by another client is protected even before this
  window updates. A server refusal shows the same sentence and keeps the
  worktree. **Remove from BiBCode** remains available without deleting the
  checkout.
- **Primary card (the main checkout):** **Open in ›**, **Pull** · **Copy Path**,
  **Copy Branch Name** · **Pin** or **Unpin**, **Mark as Unread** or **Mark as
  Read**. It can't be deleted; remove the project from its header instead.
- **Project header** (**⋯** or right-click): **New Worktree…** · **Rename…**,
  **Group into…**, **Copy Path** · **Show Hidden Worktrees (N)** or **Hide
  Discovered Worktrees**, **Archived Threads** · **Remove Project…**. N appears
  once the project is expanded. Grouped projects list their members in a
  submenu for the actions that target one member.
- **Several selected cards:** **Mark as Unread (N)** · **Delete (N)**.

**Pull** runs `git pull` in that checkout. **Copy Branch Name** copies the
branch the card shows and is left out when the card shows none. On the local
desktop environment, **Open in → File Explorer** opens the repository folder
for a primary card or the worktree folder for a worktree card; it is left out for
remote environments and browser mode.

The desktop app shows native menus on macOS and Linux. In the browser and on
Windows the menu opens inside the app: its first enabled item is focused, the
arrow keys move between items (skipping separators, but stopping on disabled
items so you can read or hear why they are unavailable; choosing one does
nothing), **Home** and **End** jump to the ends, **→** and **←** open and
close a submenu, **Enter** or **Space** chooses, and **Escape** closes the menu
and returns focus to where you were.

External editors are listed when the server host can find them on `PATH`. Zed
is additionally detected through the `zeditor` alias, a Flatpak export
(`dev.zed.Zed`), `~/.local/bin`, the macOS app bundle CLI, and the Windows
per-user install directory. A Flatpak editor is launched with access to the
opened file's directory, so projects outside your home directory open without
extra Flatpak overrides. Detection runs on the server that owns the
environment, so a remote environment lists the editors installed on that remote
host.

The left panel shows five levels, and each one looks different from its
neighbors even without color. A repository is an outlined card with a larger
title. Inside it, an environment (a machine) is an inset band with a coloured
rule on its left edge and a machine icon. The primary checkout leads with a house
icon, a bold name and a **primary** badge. A worktree has a branch icon, sits
indented under a thin guide line and has its own outlined surface. A chat is the
smallest text, below the name of the checkout or worktree it belongs to. Themes
can restyle each level (see [Appearance](#appearance)).

### Discovering existing worktrees

When a connected server advertises worktree-catalog support, BiBCode can show
Git worktrees that already belong to a project repository but have no workspace
row. New projects start with discovery hidden. The first authoritative result
offers **Add**, **Add all**, or **Keep hidden**; the project menu can later
switch between hidden and shown discovery. A hidden acknowledged result is a
compact `Hiding N` summary, while shown results appear as dashed discovered
rows grouped by connected environment and project.

Adding a discovered row adopts that exact server-observed candidate as an
ordinary workspace. It does not create a Git worktree and does not run the
project's worktree-creation script. Concurrent clicks converge on the same
workspace. Discovered rows are grouped beneath their parent directory and use
compact branch or detached-HEAD labels. When labels would otherwise duplicate,
the row adds its final path component as a discriminator. The full host path is
available in a tooltip and accessible name; the compact row copy is separately
keyboard-focusable. The client submits only the project, opaque catalog key,
generation, and command data; the server rechecks the path and repository.

Catalog controls are absent for servers without the capability. Active
catalogs refresh after reconnect and when the window regains focus or becomes
visible. If an observation is degraded, the UI keeps the last authoritative
rows instead of treating them as deleted.

### Missing and removing worktrees

An adopted worktree that is authoritatively missing remains selectable. Its row
shows the branch, host path, registration/lock context, a warning, and actions
to retry verification or remove it. The same warning and disabled filesystem
work apply to all chat panels hosted by that workspace. A temporary Git,
permission, or probe failure is shown as verification unavailable and does not
claim that the directory is missing.

Removal always begins by loading a fresh server plan. For a present worktree the
dialog offers exactly these outcomes: cancel, remove the workspace from
BiBCode, or delete the Git worktree and remove it from BiBCode. Dirty changes
and stale-registration prune impact require separate confirmations. If the plan
changes before execution, the dialog requires review again.

For an already missing worktree, BiBCode may offer verified cleanup of its stale
Git registration before detaching. Cleanup failure is reported as a partial
outcome while the workspace can still be removed from BiBCode. A failed
deletion of a present worktree leaves the workspace attached. Removal requests
contain IDs, the plan token and generation, the selected mode, and confirmation
flags—not a filesystem path.
Deleting a worktree closes its workspace and linked-panel terminals under a
server-held fence before filesystem cleanup begins. Selecting a stale row while
deletion is in progress cannot reopen a terminal into that checkout. If an
external process still uses the worktree as its current directory, deletion
fails before removing files; close that process and retry the same row. If Git
removal succeeds but deleting the sidebar row fails, retrying that stale row is
safe even when a new worktree has since reused the old folder.

### Importing CLI sessions

To continue a conversation you started in Claude Code or Codex outside
BiBCode, open the project menu and choose **Import CLI sessions…**. The dialog
lists the sessions run in the project's folder on the server in the last 30
days, newest first, with the provider, last activity and message count. Select
sessions (or **Select all**) and choose **Import**. Each becomes a thread with
the session's recent messages (up to 200, always including the first prompt); your
next message in it continues the same CLI conversation. BiBCode opens the most
recently active imported thread and reports how many sessions were imported or
skipped and why.

A session imported earlier shows **Already imported** with **Open**; importing
it again does nothing, and **Open** on a session continued from History shows
its host thread with that chat panel active. Conversations started in BiBCode,
sessions run in a subfolder, and sessions run in a worktree are not listed:
sessions run in a worktree are in that worktree thread's History. Only the
default Claude Code and Codex providers are scanned, and a provider turned off
in settings is skipped. Titles are the name you gave a Claude Code session
with `/rename` (or the one Claude generated), else its first prompt.

## Center Panel

Terminal input pauses if delivery fails. **Reconnect input** reattaches to the
existing running process without restarting the agent or replaying discarded
keystrokes. Check the prompt before typing again. With an updated client and
server, normal typing no longer waits for each preceding write's reply;
network latency still affects when remote output appears.

A full-screen program you return to after long output can show missing
characters, because a terminal is redrawn from its last 1 MiB or 5,000 lines;
a Claude AI Terminal on a macOS or Linux server is then asked to redraw (and a
Claude session suspended in it resumes). Other programs, and terminals on a
Windows server, still need a panel resize.

The active thread's main chat starts as the first center tab. It can be reordered,
moved between split panes, or closed from the center layout without deleting the
thread. While present, it remains mounted throughout layout and tab changes. The
chat header `+` menu contains:

- Side chat, which opens an empty [side chat](#side-chats) of this thread
- enabled AI providers, which create new chat panels
- Reopen closed chat, which lists this thread's ten most recently closed chat
  panels, newest first; it is disabled with **No closed chats** when there are
  none, and offers a retry when closed chats could not be loaded
- Open Terminal, which creates a shell terminal panel in the current worktree
- enabled provider terminal actions, which launch the selected provider CLI in
  the current worktree using that provider instance's configured binary path
- Add custom action, which opens the custom action dialog

The composer's model picker lists only the chat's own provider. A worktree's or
project's chat and a chat panel list the models of the provider account they
were created with, even before the first message. Once a worktree's or
project's chat has started, it also lists that provider's other accounts that
can continue the same session; a chat panel stays on its own account. To use
another provider, add a chat panel from this `+` menu, or create a worktree with
that agent. A new chat that has not been sent yet lists every ready provider,
and choosing a model there also chooses its provider. The picker never lists
another provider's models in place of the chat's own. When the chat's provider
is not ready, its status banner says why. When it is disabled or removed, the
banner above the composer names it, offers **Open Providers** (Settings →
Providers) on this computer's server, and Send stays unavailable until the
provider is back.

Each extra chat panel is an isolated AI session. For contributors, this is
implemented as a hidden sibling thread with `kind: "panel"` that shares the host
thread's project, branch, and worktree. Panel threads are hidden from the left
panel and from Settings → Archived. Closing a chat panel's tab stops its running
turn, keeps its queued messages waiting, and archives the panel thread, so its
history is kept and it can resume;
**Reopen closed chat** brings it back as the active tab (messages queued
behind a stopped turn then offer **Send now**), and a
**Failed to reopen chat panel** toast gives the reason if that fails. Deleting
the host thread deletes its chat panels, open or closed. A new chat panel's tab shows
**Opening chat…** until the server confirms the panel thread; if creation fails,
the tab closes and a **Failed to open chat panel** toast gives the reason.
Closing a tab whose panel is still being created opens nothing: the panel is
closed as soon as the server creates it. If BiBCode can't tell whether a close
reached the server (a dropped connection, or a reload meanwhile), the tab comes
back rather than risk closing a chat someone reopened; close it again.

### Side chats

A side chat is a chat panel that starts with what its thread knows. Use it to
ask about the thread while it keeps working, without adding to its messages,
queue or context. Type `:btw <question>` or `:side <question>` as the whole
message in a thread's composer, or choose **Side chat** in the `+` menu. The
side chat opens as the active tab, runs on the thread's provider and model, and
sends your question there; the thread's composer is cleared once it did. A bare
`:btw` (or the menu) opens an empty side chat with focus in its composer. The
`:` menu lists `:btw` and `:side` with the other composer actions (`:model`,
`:plan`, `:default`); `/btw` still goes to the provider as its own command.

Its first answer is based on the thread's delivered messages, sent with that first
question: your first message (cut at 4,000 characters) when it is older than the
rest, then up to the last 40 within 24,000 characters; the work log shows
**Started with the thread's last N messages**, counting your first message too. Later questions use the side
chat's own history. It sees message text only, not tool output or attachments,
and reads files from the same checkout, which the thread may still be changing.
A side chat starts in **Supervised** mode, so it asks before it edits files or
runs commands; its runtime mode picker can change that. Its tab reads **Side chat
· <provider>**. It keeps no checkpoints and offers no restore: restore files from
the main thread.

Side chats follow the chat panel rules: hidden from the left panel and Settings
→ Archived, an Inbox row opens the thread with the side chat active, closing
archives it, **Reopen closed chat** lists it, and deleting the thread deletes
it. One exception: closing a side chat nobody ever sent a message to deletes it,
so **Reopen closed chat** does not fill with empty ones. If someone sent it a
message meanwhile, on any client, it is archived as usual. A server too old to
refuse deleting a used side chat always archives it. **Side chat** and `:btw`
are unavailable inside a chat panel or side chat ("Side chats start from the
main chat. Use :btw there."), on a server too old to support them ("This server
doesn't support side chats. Update it to use them."), before the thread has
started, and while the thread's provider is not ready. The menu item stays
visible with its reason; a refused `:btw` keeps your text and shows the reason
under the composer. A `:btw` with attachments or contexts is refused too, so
nothing is split between two chats. If the question can't be sent, it waits in
the side chat's composer.

**Bring back**, above the side chat's composer, puts the side chat's last answer,
quoted under "From the side chat:", into the thread's composer as a draft and
shows the thread. Anything already typed there stays, with the answer after it.
Nothing is sent: read, edit and send it yourself. It is unavailable while the
thread is working ("Available when the thread is idle.") and before the side
chat has answered.

The composer's **History** button (left of **Attach files**) brings back
earlier work for the thread, in a chat panel's composer too, where it acts for
the host thread:

- **This thread** lists the same closed chat panels as **Reopen closed chat**;
  choosing one reopens it as the active tab.
- **Claude Code terminal** lists the Claude Code sessions run in a terminal in
  this thread's folder (its worktree, or the project root) in the last 30 days,
  newest first, with their branch. **Continue** opens a session as a chat
  panel of this thread, in its branch, worktree and permission mode, and your
  next message continues the same conversation. When the session may still be
  open in a terminal, when its earlier chat was deleted, or when Claude Code
  refused to continue it here, the row offers **Continue in a copy** instead,
  which leaves the terminal's conversation untouched. A session you already
  continued shows **Open**. The row shows **Opening…** until its panel opens;
  if it can't, a **Couldn't open the session** toast gives the reason and the
  list reloads. See [Claude](../providers/claude.md#terminal-sessions-in-history).

History lists only sessions run on the thread's own server: for a remote
environment, its empty state says so. A server too old to list them asks to be
updated. The button is disabled, with the reason in its tooltip, until the
thread has started, while its environment is not connected, while its
workspace is unavailable, and for a connection that can only view threads. The
approval footer shows no History button.

Tabs persist across reloads. The host chat remains mounted while another center
tab is active, so its transcript, scroll state, and composer state are preserved.

Chat panels and center terminals, including AI Terminals, appear on every
client connected to the same server. A panel opened on another client is added
to this client's host thread as a new tab in the focused pane without switching
to it; its terminal history or chat messages load when you open the tab.
Closing a panel closes it on every client: closing a terminal tab ends its
session, and closing a chat panel archives its thread. A reopened chat panel
returns to every client. Tab order and splits stay per client.

A terminal's program has one size, so when two windows show the same terminal,
for example the server host's desktop window and a client on another machine,
the window you last used sizes it: clicking in it, typing in it, or choosing
**Fit to this window**. The other window shows the program at that size. If it
has less room, it shows the whole terminal scaled down to fit, down to half
size, with a note that it is **Sized for another window** and the scale; below
half size it enters scrolled to the bottom rows and preserves your scroll
position so you can reach both the top and bottom rows. Scrolling normal
scrollback with the wheel or touchpad keeps it scaled (handing off to the
overflowing container once scrollback reaches its boundary), while wheeling
inside a wheel-capable mouse-tracking TUI forwards the gesture and takes the
size, and pressing its scroll bar counts as a click and takes the size. If it has
more room, it shows the terminal at normal size with empty space around it.
The first click in a scaled window takes the size and returns it to normal
size; it is not passed to the program. After that click, or after **Fit to this
window**, the terminal has keyboard focus, so what you type next reaches the
program. A window that regains focus without
anyone clicking or typing in it, such as a server host window after its display
wakes, does not take the size, where its web view reports recent input (Safari
16.4 and later on macOS); elsewhere a focused window still takes it. When the window that sized the terminal closes or
disconnects, the other window takes the size.

Only the focused center pane may programmatically focus its terminal. Moving
focus to a chat pane leaves visible terminals mounted but prevents them from
reclaiming keyboard input until the user explicitly activates a terminal again.

Use `Cmd+J` on macOS or `Ctrl+J` elsewhere to create and focus a terminal tab in
the focused center pane. When a center terminal owns focus, `Cmd/Ctrl+N` creates
another terminal tab, `Cmd/Ctrl+D` creates a terminal in a new right-hand center
split, `Cmd/Ctrl+Shift+D` creates one in a new lower center split, and
`Cmd/Ctrl+W` closes the focused terminal. Closing the final tab in a split
collapses the empty pane. Infeasible splits, including attempts beyond the
four-pane limit or below the minimum pane size, show a notice without opening a
terminal session. Inside a terminal, `Shift+Enter` sends a soft newline (ESC CR)
so Codex and Claude Code prompts insert a line break instead of submitting;
plain `Enter` still submits.

Terminals do not inherit tmux, screen, or Zellij session variables from the
environment BiBCode was started in, so a shell started there does not treat
itself as running inside that multiplexer. fish starts with `no-query-term`
added to `fish_features`, so it does not pause at startup waiting for a
terminal reply. fish features that need those replies stay off, and because
the variable is exported, flags you set with `set -U fish_features` are hidden.
To keep your flags, or to turn the queries back on with `query-term`, set
`fish_features` in the environment that starts BiBCode (a shell export only
applies when BiBCode is launched from that shell).

Project script actions run in a visible center terminal. They reuse the focused
idle center terminal when possible and otherwise open a new center terminal.
The retired bottom terminal drawer and its bottom-toolbar toggle no longer
exist.

A ` ```mermaid ` block in a chat message, a plan, or a Markdown file's rendered
view draws as a diagram once its closing fence has arrived; while a reply is
still writing it, the block shows its source. The diagram stays in the code
block's card: **Copy** copies its source, and **Show source** switches between
the diagram and its highlighted source (line wrap is offered with the source).
Selecting text inside a diagram and copying it copies the whole fenced source.
Diagrams follow the light or dark theme; colors set in the diagram with `style`
or `classDef` are kept, while Mermaid theme directives are not applied. An
invalid diagram keeps its source and says what is wrong, with the line; a
diagram over 25,000 characters or 500 edges says it is too large to draw; and
if the diagram renderer cannot be loaded, **Retry** tries again. Diagrams do
not open links or load images. A diagram that draws above the line you are
reading in the chat does not move that line.

### Send to agent

**Send to agent** sends a request from one agent to another agent of the same project, in your
name: a review, a second opinion, the work of one thread handed to another, or a plain message.
You choose what is sent and see it before it goes. Nothing reaches either agent until you press
**Send**. The control is in the composer footer of every chat panel, left of **History**, and in
the toolbar of every AI Terminal, where it is the highlighted (primary color) button so it is easy
to find. A plain terminal has none. On a server too old to support it,
the control is disabled and says "Update the BiBCode server on this environment to use Send to
agent." Your own requests work whether or not [agent messaging](./mcp.md#agents-messaging-each-other)
is on.

Its menu has five actions, each listing the other agents of the project, most recently active
first, then (except for Take over from) a new chat panel for each provider that is ready. Take
over from lists the agents with a context or usage warning first and offers no new panel. An agent that is working shows
**Busy**; it is still a valid choice, and the request waits for its turn. An agent that ran out
of context or usage shows "Context window full" or "Out of usage until <time>" under its name,
and the preview warns that it may not answer.

| Action             | What it asks                                 | What it attaches                                                                                                                                                                                                                                   |
| ------------------ | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Review**         | Review the code changes of this checkout     | Nothing: the reviewing agent reads the checkout. You pick **Branch vs origin/<base> and uncommitted changes** or **Uncommitted changes**. The prompt is the one of **Review changes**.                                                             |
| **Second opinion** | Assess this agent's last answer              | **The user's last message** and **The agent's last finished answer**, each cut at 16,000 characters with the count left out                                                                                                                        |
| **Hand off**       | Continue this thread's work in another agent | The attachment **Handoff from <title>** holds the thread's last 40 messages within 24,000 characters and, when the person's first message is older than those, that message in front (cut at 4,000 characters) with a marker for what was left out |
| **Take over from** | Continue in this thread after another agent  | The same handoff text, read from the agent you pick. It is queued on this agent. Nothing is sent to the picked one                                                                                                                                 |
| **Message**        | Whatever you write                           | Nothing. The note is the message                                                                                                                                                                                                                   |

A request reaches the other agent as your own message. In a chat it reads "Review, sent from
<title>", "Second opinion, sent from <title>" and so on, with no agent chip, because you sent
it; in an AI Terminal it reaches the agent as a request from the user of the project (see
**AI Terminals** below). A Review asks the agent not to edit files; when the agent can change files, the preview
says "This agent can change files. The request asks it not to, but BiBCode cannot stop it."

**The preview.** Choosing an agent opens a dialog titled with the action, "From <this agent> to
<agent>". It shows the fixed lead-in BiBCode writes, a **Note (optional)** box (**Message** for a
Message), and each attachment as an editable box with **Remove**. The counter reads "N of 48,000
characters", counting the note and the attachments. Edit or remove anything: what you see is
exactly what is sent. The agents' text that attaches, such as a thread's messages, is read when the
preview opens, and **Send** waits for it; if it cannot be read the dialog says so and offers
**Retry**. A request over 48,000 characters says "This request is over the 48,000 character
limit. Remove or shorten an attachment." and cannot be sent. A Message with an empty note says
"Write a message first". If the send fails, the dialog stays open with your note, and **Send**
again sends the same request once: a request id makes a repeat harmless, even after a lost
connection. A send to a new panel creates the panel once, and a failed send does not leave a
second one.

**Disabled reasons.** An action or an agent that cannot be used stays in the menu and says why:

- "No answer to review yet": Second opinion needs a finished answer in this panel.
- "This agent works in another checkout and cannot see these changes": a Review of this
  checkout cannot be sent to an agent that works in a different folder.
- "This terminal cannot be notified of new requests": BiBCode cannot tell that terminal's agent
  about a request (it is not a running Claude, Codex or OpenCode AI Terminal that BiBCode
  observes).
- "Nothing to take over yet": the agent you picked has no messages.
- "Nothing to attach yet": the AI Terminal has no text yet to attach.

**What happens next.** Each request has a row above the composer (on a terminal, in a popover on
its control) with its state:

| Row                                   | Meaning                                                                                           | Buttons       |
| ------------------------------------- | ------------------------------------------------------------------------------------------------- | ------------- |
| Queued for <agent>                    | Waiting for the agent's running turn to end                                                       | Open, Cancel  |
| Waiting: this agent's queue is paused | Its session errored, was interrupted or stopped; its queue holds the request until you release it | Open, Cancel  |
| Delivered to <agent>                  | An AI Terminal was told about it (a chat agent skips this state)                                  | Open          |
| <agent> read it                       | Its turn started                                                                                  | Open          |
| <agent> answered                      | It finished a turn with an answer                                                                 | Open, Dismiss |
| <agent> did not answer: <reason>      | See below                                                                                         | Open, Dismiss |
| Cancelled                             | You cancelled it before the agent took it                                                         | Dismiss       |

**Cancel** withdraws a request the agent has not taken. It is refused once a chat agent started
its turn on the request, and once a terminal's agent was told about it. The reasons for "did not answer" are "its
queue is paused", "BiBCode could not deliver it", "its turn failed", "its turn was interrupted",
"the agent was deleted", "it finished without an answer", "BiBCode stopped before it could record the answer" (BiBCode
restarted after handing the request to the agent and could not find its turn, so nothing is
sent again) and, for an AI Terminal, "the terminal
closed". A Message, a Hand off and a Take over from need nothing more once the agent read them,
so their row goes then. A Review and a Second opinion keep their row until you dismiss it.

**The answer.** When the agent answers a Review or a Second opinion, the row becomes a notice,
"<agent> answered", and the control's name says how many answers wait ("Send to agent, 2
answers waiting"). **Bring back** puts the answer into this panel's composer as a draft, quoted,
and shows the panel; anything already typed stays, with the answer after it. It sends nothing:
read, edit and send it yourself. **Open** shows the agent that answered. The answer is kept with
the request, up to 48,000 characters, so Bring back works after a reload and after the other
agent's thread changes. A notice from an AI Terminal opens the **Message** action with the answer
quoted in the note, because a Message needs an agent first; nothing is typed into the terminal.

**AI Terminals.** An AI Terminal is a source and a target.

- _As a source_, **Second opinion** and **Hand off** attach text from the terminal. If you have
  text selected in the terminal, the selection is attached ("Selection from <terminal>").
  Otherwise BiBCode reads the CLI's own conversation when it can ("Conversation of <terminal>"),
  and otherwise attaches the recent output ("Recent output of <terminal>, because the
  conversation could not be read"). The preview says which, so you can remove what you do not
  want. The recent output of a terminal that is on screen is read from its rendered buffer: the
  scrollback plus the screen, or only the screen for a full-screen app, marked as cut when the
  scrollback limit already dropped lines. A terminal that is not on screen, and a Take over from
  started in a chat, use the server's raw read of the output instead, which is garbled for a
  full-screen app that repaints. A
  Claude terminal's conversation is the session its hooks reported, read only from the
  Claude project folder of the terminal's own working directory, and a transcript elsewhere,
  such as under another config folder, falls back to the recent output. A Codex terminal's
  conversation is its newest 20 turns, and a Hand off says "The start of the conversation is
  not included." when the conversation is longer (a Second opinion reads only the last answer
  and never says it). A terminal's text is read, never written:
  the preview types nothing into the terminal.
- _As a target_, a terminal agent never gets your text typed for you. BiBCode stores the request
  and tells the agent with one fixed line, "BiBCode: you have new messages. Run `bibcode agent
  inbox` to read them, and answer each one that asks for a reply.", once its agent waits for a prompt and nothing was typed meanwhile. The
  agent reads the request there as coming from the user, and answers with
  `bibcode agent reply`. Only a Claude, Codex or OpenCode AI Terminal that BiBCode observes can
  be told. A Claude Code terminal is ready for the line only after Claude's own idle notice,
  which comes once the prompt has waited a while, so the line can come late or not at all while
  you type in it;
  the request stays queued, and **Cancel** works until the line was typed. If the terminal ends
  first, the request ends as not answered with "the terminal closed", and a reply stored before
  the stop is kept.

### Reading the timeline

A finished turn folds its commentary and tool calls behind a **Worked for**
row, leaving its answer visible; click the row to open the turn. A run of tool
calls shows its newest call with a **+N previous tool calls** row, and a tool
call opens to its command, output, and changed files when clicked. Hover or
focus a tool call or a **Worked for** row to see its time.

The provider's reasoning (Claude's thinking, Codex's reasoning summaries) shows
as one collapsed line among the tool calls, in the order it happened:
**Thought - <what it is about>**, or **Thinking - …** while the provider is still
thinking. Click the line, or focus it and press Enter or Space, to read the whole
thought; while it streams, the open thought follows its newest text until you
scroll up in it. A finished turn's thoughts fold under **Worked for** with its
tool calls, and a hidden run that includes a thought reads **+N previous steps**.
A thought is never shown as the turn's answer. Providers that send no thinking
text (Claude models from Opus 4.7 on, when the Claude CLI cannot ask for
summaries) show no thought rows.

**Settings → General → Verbose chat** (off by default) opens finished turns:
each **Worked for** row starts open, each run of tool calls shows every call
above a **Show fewer tool calls** row, and each tool call starts open to its
output. Thoughts open the same way tool calls do. One click on a **Worked for**
row folds that turn again, and one click on **Show fewer tool calls** or a tool
call collapses it. The turn still running
looks the same either way until it finishes. A turn you fold stays folded when
the next turn starts; each choice, like an opened tool call, long message, plan,
or details block, holds while you scroll and until you switch threads or reload.
The setting applies to open threads at once and is stored on this device.

With a mouse or trackpad, a thread with two or more of your messages shows a
minimap at the timeline's left edge, one mark per message. Hover it to preview
a turn and click to jump there. **Previous turn** and **Next turn** above and
below it step to the nearest turn start above or below where you are reading;
partway through a turn, **Previous turn** returns to that turn's start. At the
start or end of the thread the button in that direction is dimmed and does
nothing.

PageUp and PageDown in the composer scroll the timeline by about a screen, so
you can read back without leaving the draft. While the key can still move the
caret to another line of a multi-line draft, it moves the caret instead:
PageUp scrolls once the caret is on the first line, PageDown once it is on the
last. A long paragraph's wrapped lines count as lines. With text selected, or
with Shift, Alt, Ctrl, or Cmd held, the keys keep their usual meaning.
These keys and the minimap jump instead of scrolling smoothly when the system
asks for reduced motion.

A long thread opens with its latest turns, so it shows quickly on a slow link.
Scrolling up near the top loads the turns before them and keeps the line you are
reading in place; the top row, **Load earlier messages (N more)**, does the same
without scrolling. While a page loads it reads **Loading earlier messages…**; if
one fails it reads **Couldn't load earlier messages.** with **Retry**. The
earlier turns stay loaded until you switch threads or reload. A turn whose start
has not loaded yet shows **Worked** without a duration until it does.

While a reply streams, the timeline follows it. Scrolling the timeline yourself
stops that: the wheel, a touch, the scrollbar, or the arrow keys, PageUp,
PageDown, Home, End, or Space while the timeline has focus (for example after
you tab to a button in it). Return to the end, with End or **Scroll to end**,
and it follows again.

### Finding text in a chat

Press **Mod+F** (Cmd+F on macOS, Ctrl+F elsewhere) in a chat, or choose **Find
in thread** in the command palette, to open the find bar at the top right of the
timeline. It searches the whole thread as it reads on screen: your messages,
replies, proposed plans, and tool commands, including queued messages. Link
text counts but not its URL, a file link counts by its chip label, and a skill
by its name. Matching ignores case and treats any whitespace as a space; a match
never spans two paragraphs, list items, or table cells.

The bar shows the selected match and the total, such as **3/17**. **Enter** or
**Next** goes to the next match and **Shift+Enter** or **Previous** to the one
before, wrapping at both ends; Cmd+G or Ctrl+G and F3 do the same, and with
Shift go back. A new search starts at the first match from the top of what you
are reading. Going to a match opens whatever hides it (a finished turn, a run
of tool calls, a tool call, a long message or plan, a details block) and
scrolls to it. Matches on screen are highlighted and the selected one stands
out; where the engine cannot highlight text, the selected match's row is
outlined instead.

**Esc** closes the bar and returns to the composer. Your reading position and
whatever find opened stay as they are, and reopening find restores the last
search. Find searches the copy of the thread the app holds: while the
connection is restoring, the status adds **may be out of date**, and while a
thread is still loading it says **Loading thread…**. While the thread's earlier
turns are not loaded yet, find searches the loaded messages and says **Searched
loaded messages.** with **Search all**, which loads every earlier turn and
searches again; if a page fails it says **Couldn't load all earlier messages.**
with **Retry**. Closing the bar stops Search all. One chat's find is open at
a time; opening it in a chat panel closes the host chat's. The palette opens it
in the chat you were using, or the chat on screen. Outside a chat, Mod+F
keeps its usual meaning. To use another key, bind the `chat.find` command (see
[Keybindings](./keybindings.md)).

### Uploading chat attachments

When the server supports staged attachments and a message's total encoded
attachments exceed 256 KiB, its local pending row shows **Uploading 2 attachments
— 3.1 of 20 MiB** and **Cancel**. Progress counts bytes acknowledged by the
server. Attachments upload one after another; a dropped connection shows
**Reconnecting…**, then resumes the acknowledged bytes when the host returns.
An expired upload can restart once per file. Completed files are kept alive
while later attachments upload and verified before the message is sent. A
server without this capability keeps the
inline attachment path.

**Cancel** stops the upload and immediately restores its prompt, attachments,
terminal and element context, preview annotations and review comments to the
composer. Newer composer edits are kept alongside that snapshot. An upload
failure restores the same work and explains which file failed and how to retry.
Cancel remains available while reconnecting; once turn admission starts, the
upload action disappears and the normal message delivery controls apply.

A send made while an agent is running shows the same local pending upload row
before the server accepts its queue entry. It does not claim to be queued or
start another agent. The running agent's **Stop** remains available. The local
row disappears once queue admission completes. Completed uploads may be reused
by an unchanged send attempt after a failed admission; upload ids are never
saved in composer drafts, and abandoned attempts release their uploads or let
them expire while disconnected.

Switching threads or closing and reopening a view after the upload enters
normal message admission does not cancel or forget that send. Other views wait
for its outcome rather than sending a second copy. If its reply is lost, the next **Send** first checks the
original send without uploading a second copy. An unchanged restored draft
clears once that send is confirmed. New edits remain in the composer with an
**Earlier send confirmed** notice, so you can review them before sending another
message. If the original was not accepted and its upload expired, the error
asks you to send again; that explicit send uploads a fresh copy.

If the environment changes host or data store while a send is unresolved,
BiBCode keeps the draft and original intent and asks you to reconnect to the
original environment before sending another copy. A reconnect or credential
renewal on the same store checks the original send under your current permissions.

### Queued messages

While a turn runs or the provider is still accepting your previous message,
Enter queues your message and clears the composer so you can keep writing.
Queued cards show your text and attachment count below the working indicator,
in the order the server accepted them. Queueing does not start another turn or
change the sidebar's Working indicator. The queue is shared across connected
clients and survives page reloads, disconnects, and server restarts.

The first card says **Sends when the turn ends**; later cards say **Sends after
the messages above**. When the session is ready, the first eligible message
starts the next turn, and each later message waits its turn. The model and modes
selected when you queued it are retained. Its timeline timestamp updates when
it starts, placing it after the preceding reply.

On Codex and Claude, **Steer** or `Mod+Shift+Enter` sends the first queued message
to the running provider. Codex uses it at the next turn boundary. Claude consumes
it at the next tool boundary, or immediately after a reply without tool calls as
its next turn. The card shows **Steering…** until acknowledged, then becomes an
ordinary user message in its attributed turn. You can keep composing while it
waits. Cursor, Grok, and OpenCode explain that steering is unavailable; their
queued messages still send automatically. A rejected or unavailable steer
returns the message to the queue with its reason on the card.

**Cancel** removes the card for everyone and appends its text to the cancelling
client's draft. Attachments queued in that client session return up to the
attachment limit. After reload or cancellation from another client, unavailable
files are reported so you can attach them again. **Stop** restores queued messages
in order before interrupting. If cancellation fails, that card stays with an
error and Stop still interrupts.

Approvals and questions must be answered before automatic sending resumes.
Interrupts and errors hold queued messages even when the provider later becomes
ready. A held first card says **Waiting for you** and offers **Send now**, which
becomes available once the running turn and any pending approval or question are
done. Cancelling remains available while the message is queued; it is disabled
while steering is being acknowledged.

### When the context window is full

When a conversation no longer fits the provider's context window, the thread's
error (for Claude, **Claude ran out of context**) offers **Compact
conversation**, on any provider that can compact it (Claude and Codex). It is
disabled with **Compacting the conversation…** while a compaction runs, and the
timeline shows a **Conversation compaction** step.

If the provider refused your message before doing anything and its own
auto-compaction is on, BiBCode recovers on its own: the error reads **The
context window is full. Compacting the conversation, then sending your message
again.**, without the button, and the failed message shows **Sends again after
the conversation is compacted.** Once the compaction succeeds, a copy of your
message is sent, labelled **Sent again after the conversation was compacted.**,
and any messages you queued meanwhile follow it. Don't send it again by hand.
If the compaction fails, or you stop it, nothing is sent: the error names what
happened, the original stays in the thread, and **Compact conversation**
returns. If the copy fails at the limit again, the error says the conversation
was already compacted once.

When a Claude conversation is close to where Claude compacts on its own,
BiBCode compacts it before sending your next message. The message shows
**Waiting for the conversation to be compacted.** and is sent once the
compaction ends. **Stop** during that compaction leaves the message unsent with
**Not sent: you stopped the conversation compaction. Retry sends it.**; Retry
sends it without compacting again. While any compaction runs, what you send is
queued and Stop is offered. Turning Claude's auto-compaction off
(`autoCompactEnabled: false` or `DISABLE_AUTO_COMPACT`) turns both automatic
behaviours off and keeps **Compact conversation**.

If an earlier message has a failed or uncertain delivery, the first queued card
shows **Waiting for an earlier message**. **Steer** and **Send now** are disabled
with **Retry or dismiss the earlier message first**, or **Dismiss the earlier
message first** when its model or options were refused and Retry cannot help.
Later cards keep their usual **Sends after the messages above** status.

Delivery notices name the provider instance the message was sent to, using its
configured name when available. If the instance is no longer available or an
older server supplied no instance identity, the notice uses the provider name.
A failed delivery whose model or options were refused keeps its failure detail
and offers only **Dismiss**: **Sending it again unchanged would fail, and later
messages wait behind it. Dismiss it, then send it again with another model or
without that option.** The message
remains in the timeline with its copy button so you can prepare the corrected
message. Other failed deliveries still offer Retry and Dismiss; uncertain
deliveries still warn that Retry could send a duplicate.

When BiBCode cannot resume a thread's provider conversation (the provider no
longer has it, for example after its history was cleared), it starts a new one
and the thread shows **Couldn't resume the previous <provider> conversation.
Started a new one with a summary of this thread.** Your next message reaches the
provider together with the thread's earlier messages (your first message, then up
to the last 40, about 24,000 characters, oldest left out first), so the agent can
pick up where it left off; the thread still shows only what you typed. A provider command starting with
`/` is sent as written, and so is an agent's message, and the summary goes with the next
ordinary message. A
retried message that had to start a new conversation shows **Sent in a new
conversation with a summary of earlier messages.**

### Composer context window

In the normal composer footer, controls remain visible in this order: MCP
status, context-window usage, then send or stop. Both status controls are
capability gated by the selected provider instance:

| Provider         | MCP-status control | Context-window control |
| ---------------- | ------------------ | ---------------------- |
| Codex            | Supported          | Supported              |
| Claude           | Supported          | Supported              |
| Cursor           | Disabled           | Disabled               |
| Grok             | Disabled           | Disabled               |
| OpenCode 2       | Disabled           | Supported              |
| OpenCode 1       | Disabled           | Disabled               |
| Other or unknown | Disabled           | Disabled               |

Disabled providers still show the corresponding control with an unavailable
tooltip, but the control cannot open a status popover. Stale activity does not
override the selected provider's capability.

For Codex, the MCP popover shows status notifications from the current provider
connection. Servers that have not reported a status may be absent, and an empty
popover shows **Awaiting MCP status**. The popover does not determine which MCP
tools the model can use.

For Claude, the MCP popover starts with the status reported during session
initialization and refreshes after successful provider responses. It preserves
the last valid snapshot if a refresh is unavailable.

A supported provider with no valid reading shows an awaiting-data popover until
the first provider response. Once measured, the meter's popover shows active
usage, the maximum when known, and lifetime processed tokens when supplied.
Usage above 90 percent is presented as a warning through the meter's red
treatment. Automatic-compaction support is stated when the provider reports it.

The access and reasoning controls remain icon-only in the composer toolbar.
When Full Access is selected, its lock icon is red in both the toolbar and the
access menu. When the selected reasoning level is the highest level advertised
by the active provider and model, the toolbar's reasoning bars and the selected
level title in the menu are red; lower levels remain neutral.

While a provider turn is active, the timeline shows a reversed paint-and-fade
dotted square followed by `Waiting for` and a whole-second elapsed timer, such
as `Waiting for 3s`. While the provider thinks, the same line adds its latest
thought after the timer, as in `Waiting for 12s · Planning the migration`,
truncated to one line; it is left out when the thought is already the newest row
above, and once the answer has arrived. The timer is anchored to the persisted
user-message time after reload and never moves backward when the provider start
time arrives.
The animation uses the current theme's muted foreground and becomes static when
reduced motion is requested. A later `pending` delivery blocked behind an
unresolved failed or uncertain delivery shows the
muted line **Waiting for an earlier message. Retry or dismiss it to send this
one.**, or **Waiting for an earlier message. Dismiss it to send this one.** when
the earlier message's model or options were refused. Resolve that earlier
delivery's notice before the pending message can run.
The composer offers `Cancel queued message` for this blocked pending delivery.
That control cancels an already admitted start; the durable **Queued** cards
above have their own Cancel action and let you continue composing.

Question and approval composer footers retain their specialized controls and do
not gain the normal context-window control.

Center tabs can be arranged into as many as four visible split panes. Drag a tab
within its strip to reorder it, into another pane to move it, or onto a pane edge
to create a left, right, upper, or lower split. The tab context menu offers the
same four moves. Each pane has its own active tab; the focused pane owns the
center creation actions, so new chats and terminals open there.

Drag pane dividers to resize them. Layout, focus, tab order, and split ratios
persist across reloads. Closing a split pane merges its tabs into the adjacent
layout without closing chats or terminals. Explicit tab close commands remain
pane-local and do archive their chat panel thread or end their terminal
session.

## Git Manager

Each project header in the left panel has a **Git Manager** branch icon directly
after **New worktree**. It opens the project-scoped centre route
`/project/<environmentId>/<projectId>/git`; opening it again navigates to the
same route instead of creating a second manager or centre tab. While it is
open, that project's header row stays highlighted in the left panel, and the
toolbar leads with the project's name (its checkout path on hover) and the
environment it is connected to. The selected
environment owns every path and Git process, so a remote project's checkout
path remains opaque to the browser. Git Manager handles line endings the way
your own Git does on that host, including Git for Windows' system
`core.autocrlf`. If an earlier version committed files with CRLF line endings,
they stay that way. To normalize them, run `git add --renormalize .` yourself.

The toolbar has three segments:

1. **Worktree** selects the main checkout or one of the project's catalogued
   worktrees. A first open or reload starts on the main checkout; a later
   selection is remembered while the current client session remains alive.
2. **Branch** groups local branches into Default, Recent, and Other, and offers
   create, checkout, rename, delete, and merge actions. **Remote branches** lists
   fetched remote-tracking branches such as `origin/develop`; search matches
   both local and remote names without regard to case. Selecting a remote
   branch creates and checks out a local branch with that upstream. If its
   local name already exists, checkout stops and asks you to select or rename
   that local branch; existing work is never replaced. Remote rows offer
   checkout and **Delete**; before deleting, BiBCode asks the remote for its
   default branch and refuses to delete it, but the default, or a branch turned
   into a pointer to another branch, can change between that check and the
   delete, so the hosting service's own branch protection is the last line.
   A remote with custom fetch or push settings is refused; delete its branches
   with git on the command line. Use **Fetch** to discover branches added on the remote.
   **New branch** starts from the checked-out branch (or the current HEAD
   commit when HEAD is detached), never from the repository default; its
   **From** field shows that source and searches every local and remote branch
   to start elsewhere. Creating a branch from a History commit starts at that
   commit. A new branch never tracks its source, so one started from
   `origin/main` publishes under its own name. **Check out after creating** is
   on by default; turn it off to only create the branch, leaving the checked-out
   branch and working tree as they were. Before the first commit, **From** is
   the current HEAD and checkout stays on while it is, because Git can start a
   branch with no commit only by switching to it. Pick another start point to
   create without checking out. The same segment exposes
   tag creation, deletion, and push actions. Symbolic remote default pointers
   such as `origin/HEAD` are not branch rows, while an actual local branch named
   `origin` remains available.
3. **Sync** derives fetch, pull, push, publish-branch, and diverged
   force-with-lease states from the current branch and upstream. Push, publish,
   and force push confirm in one dialog that offers **Also push tags**: every
   local tag then travels with the branch in one atomic push, and a tag the
   remote rejects cancels the whole push. Creating a tag from History offers
   **Push to `<remote>` after creating**; if that push fails, the tag still
   exists locally and the failure says so. A configured
   upstream whose remote-tracking ref has not been fetched keeps the local
   repository usable; ahead/behind remain unknown at zero until Fetch obtains
   that ref instead of making the complete Git Manager unavailable.

**Signing in with Git Credential Manager.** In the desktop app on this computer, when a
fetch, pull, push, publish, force push, tag push or remote branch delete fails because Git
Credential Manager needs you to sign in, the operation banner asks **Sign in to
`github.com/owner/repo`?** and names the remote. Nothing opens until you choose **Sign in**;
**Not now** keeps the authentication error. Git Credential Manager then shows its own window
or a browser page, and the banner waits with **Cancel**. After you sign in, the operation
runs again on its own, against the same address you approved; if the remote's address
changed in the meantime, it stops instead. A sign-in times out after 10 minutes, and only
one can be open at a time. Cancel stops BiBCode's Git command, but a sign-in you already
finished may already be saved, and a browser tab Git Credential Manager opened stays open.
The Source Control panel offers the same sign-in for its pull and push, and its progress
shows **Cancel** while it pulls or pushes. The offer needs an `https://` remote with one URL
in that direction; SSH remotes, `osxkeychain`-only setups, the browser app, paired devices,
WSL and remote servers, and agents' Git tools never get it. They show the authentication
error, and a push on a remote server adds the guidance below.

**Pushing from a remote server.** Git runs on the server that owns the project, not on
the device you are looking at. A "remote server" here is any server the desktop app did
not start inside itself. When a push, publish, force push, tag push or tag creation that
pushes fails because Git has no stored sign-in and cannot ask for one, BiBCode shows
"Push ran on the remote server" and names the server when it has a name. The message
appears in the Git Manager and in the Source Control panel, followed by Git's own text. To
fix it, open a terminal on that server, go to the same repository as the user that runs
BiBCode, and run `git push` to sign in. Then retry the push in BiBCode. A server that has
a stored sign-in needs none of this. BiBCode does not open a sign-in window on a remote
server, and it does not offer one for a plain credential store.

The manager keeps the chosen tab for the session but does not save it, so it
opens on **History** after a reload. A reconnect keeps the chosen tab and is not
an opening. Opening it, or switching to another
worktree, selects History for a clean checkout and **Changes** while a merge is
pending; otherwise the chosen tab stays. The manager also returns to History
when a checkout with pending changes becomes clean, for example after a commit
or discard, and selects Changes when a merge starts, since the merge is
finished there. A clean checkout never pulls the user off the **Tags** tab,
which is unrelated to the working tree. A repository Git cannot read is not
a clean checkout: the chosen tab stays during the failure and after repair.
**Changes**, **History** and **Tags** show the same explanation with **Retry**:
no repository (run `git init`); Git can't read it (check `.git`, for example
HEAD or config); or Git doesn't trust another user's repository (run
`git config --global --add safe.directory <folder>` with the selected checkout's
path quoted for the server's shell: single quotes for POSIX shells; forward
slashes in PowerShell single quotes on Windows).
When an older server omits the reason, the message suggests `git init`
or checking an existing repository's `.git` folder. The toolbar shows **No
branch** and **Sync unavailable**; branch, tag, sync, stash, merge and rebase
actions are disabled with that reason. Tabs and Worktree stay usable.
Everything reloads automatically once status reports that Git can read the
repository again; a repaired HEAD or config file is noticed within a moment,
while after `git init` or trusting the folder the manager rechecks within about
a minute, or at once with **Retry**.

The **Tags** tab lists local tags newest first, then one collapsible section
per remote with the tags that remote currently advertises, queried with
`git ls-remote` when the tab opens and again on its refresh button. Remote rows
are marked **not fetched** or **differs locally** against the local set; an
unreachable remote shows its reason with Retry instead of hiding the local
list. Local rows offer Push and Delete through the tag dialog. Each section's
collapsed state is remembered per project.

The **Changes** tab filters and groups working-directory changes, keeps file
inclusion separate from row selection, renders per-file diffs, uses whole-file
inclusion for commits, supports line/hunk stage or unstage, and confirms discard. Its commit box
supports summary and description, no-verify, signoff, allow-empty, co-author
trailers, amend, and eligible undo. Binary, submodule, and oversized content use
explicit interstitials; repository-owned image bytes can be viewed as 2-up,
swipe, onion-skin, or difference without loading an external image.

The file list, the selected file's diff and the commit form are stacked panes.
Drag the handle between the list and the diff, or the one above the commit form,
or focus a handle and use Up and Down (Home and End jump to the smallest and
largest size); double-click a handle to reset it. The list height and the commit
form's maximum height are remembered per browser, and a taller commit form
scrolls instead of taking the diff's room. **Previous change** and **Next
change** above the diff (**F7** and **Shift+F7** by default, see
[keybindings](keybindings.md)) move through the blocks of changes in the
selected file and then into the next or previous file of the list, landing on
its first or last change; a file with nothing to step through (binary, too large)
is passed over. They stop at the first and last change of the list, and the
disabled button says so.

The **History** tab pages a flat commit list and shows the selected commit's
metadata, changed files, and diff. A commit that changed too many files to send
at once lists the first ones and says how many more are not listed. New repository generations are spliced above
the loaded tip-pinned snapshot; repositories beyond the pin limit show the
less-stable paging warning. A next page that fails to load shows its error at
the end of the list and is requested again only when you scroll back to the end
or choose **Refresh**. Author circles use only locally derived initials and
color. Right-click a commit to access reset, revert, cherry-pick, reorder,
branch or tag creation, and SHA-copy actions. Contiguous multi-commit selections
also offer cherry-pick, squash, and reorder. History actions use the panel's
mounted confirmation and multi-commit dialogs.

Above the tabs, **Stashes** opens the full native stash list with per-entry diff
and apply, pop, and drop actions; untracked files a stash saved are listed as
added files. Choosing **Leave my changes** while switching branches saves every
change, untracked files included, in a normal visible stash named
`WIP before switching to <branch>`, then switches. Ignored files stay where they
are. If Git cannot stash anything (for example, the only changes are inside a
submodule), or changes remain after the stash, the dialog stays open, says so,
and the branch is not switched. If a stashed untracked file collides with a
file the target branch tracks, the switch still succeeds; applying the stash
later fails with an explanation and Git keeps the entry, so move the file aside
and apply again. **Merge…** loads a server preview and
starts a merge-commit or squash merge. **Merge commit** never fast-forwards:
whenever the source has commits the current branch lacks, it records a merge
commit. Both modes override repository merge settings such as `merge.ff` or
branch merge options that would otherwise skip the commit, squash, or reject
the merge. A source with no commits the current branch lacks is reported as
nothing to merge and Merge stays disabled. Sources include remote branches,
listed under **Remote**. **Into** chooses the branch to merge into; it defaults
to the checked-out branch. Choosing another local branch updates that branch
without checking it out: your files and the checked-out branch do not change,
the checked-out branch can be the source, Squash is not offered, and commit
hooks do not run (commit signing is still honored). A merge into another branch
that would conflict stays disabled with a hint to check that branch out and
merge there, and a branch checked out in another worktree is blocked with the
worktree's path. On Git older than 2.38 there is no preview: a merge into the
checked-out branch stays available, and merging into another branch is
disabled. The top-right toolbar also has **New branch**, which opens the same
dialog as the branch dropdown's **New branch** with **From** set to the
checked-out branch (or the current HEAD when detached), and
**Merge <branch> into…**, which opens the merge dialog with the checked-out
branch fixed as the source. Choose the branch to merge into; **Into** stays
empty and Merge stays disabled until you do, and the merge follows the
merge-into rules above. **Merge <branch> into…** is disabled, with the reason
in its tooltip, when no branch is checked out, the server does not support
merging into another branch (the server reads its Git version once at startup
and withdraws the capability on Git older than 2.38, so the tooltip names that
version), or there is no other local branch. Choosing a branch that has since been
checked out keeps Merge disabled too; use **Merge…** for the checked-out
branch.
**Rebase…** opens a branch chooser
and warns when the rewrite will require updating an upstream with
force-with-lease.
Repositories with a merge, rebase, cherry-pick, or revert in progress show a
continue/abort strip, and conflicted paths are marked in Changes. For supported
conflicted operations, resolve each listed path with Ours or Theirs in the
panel's conflict list, then choose Continue once it is enabled.

**Show pull requests** (**Show merge requests** on GitLab) opens the provider
pane without making a request. Pull-request and check data load only when
**Refresh** is pressed, and the pane never starts a
provider timer. The pane's toggle, heading, status messages, request number and
Create button follow the provider: GitLab uses merge-request wording, `!N` and
**Create merge request**. Until the repository status has loaded, the toggle,
the pane and its review dialog say “change request”; a loaded status that
names no host keeps pull-request wording. Its
create-pull-request review
dialog groups repository, base, and head details separately from branch-publication status, then keeps the
editable title and description in one padded form above the fixed action footer.
Against servers that support it, the form also offers **Mark as draft**,
**Assignee** (with **Assign to me**), **Reviewer**, **Milestone** and **Labels**
for GitHub and GitLab, and GitLab's **Delete source branch** and **Squash
commits**, which start from the project's settings.
On GitLab it says **Create merge request** and uses `!N`. A self-hosted host
that BiBCode has not identified yet shows "Not identified yet" with the next
step (open Pull Requests for the project or Rescan in **Settings → Source
Control**); nothing is published until the host is identified. **New merge
request** in Pull Requests already knows the host and shows it right away.
Hover a disabled **Create** button to see why it is unavailable.
GitHub checks are available; other providers currently return checks
unavailable.

Project view state is stored under `bibcode:git-manager-state:v1` for the two
most recently used physical projects. Its persisted project record contains
`selectedRef`, `selectedCommitSha`, `multiCommitSelection`,
`selectedFilePath`, `selectedStashSha`, `stashPaneOpen`, `imageDiffMode`,
`providerPaneOpen`, `lineSelectionByPath`, `filterText`, `loadedPageCount`,
`loadedPageCursors`, `scrollAnchor`, `commitDraft`, and the `lastUsedAt` value
that enforces eviction. The companion toolbar record contains
`branchFilterText` and `openDropdown`. The mounted commit box does not currently
read the legacy `commitDraft` field; its active draft instead uses the shared
`bibcode:source-control-panel-state:v1` store keyed by environment and checkout,
so the right-panel Source Control surface and Git Manager do not diverge. The
store keeps each checkout's draft in its own entry
(`bibcode:source-control-panel-state:v1:draft:<environment>::<checkout>`) and follows
other tabs through `storage` events, so tabs editing different checkouts cannot overwrite
each other. When tabs write different messages for one checkout, the newest stays in the
box and the others (up to five, oldest dropped after that) are listed under it, each with
**Use** and **Dismiss**; no text any tab wrote leaves storage until someone uses,
dismisses or commits it. A commit clears only the message it sent, and only if the box
still holds it. Web Storage has no cross-window lock, so two saves landing in the same
instant can still lose one version. The selected worktree is intentionally session-only and resets to the main checkout
after a reload. Evicted or hidden projects retain no mounted panel or live Git
Manager subscription.

## Pull Requests

Choose **Pull Requests** on a project header, immediately after Git
Manager, to browse the hosted repository for one checkout. Grouped projects
use the same environment/member picker as other project actions. In the
Repositories view, use the repository row's button instead: with one environment it
opens directly, with several it asks which environment to read from. An
environment that is not connected is listed as "Not connected" and cannot be
picked; when only one is connected, it opens directly. The project
header stays highlighted on the list and detail routes, including after reload.

While a list or detail loads for the first time, the panel shows a spinner with a
label such as **Loading pull requests…**; a connecting environment shows its
reason the same way, not as "unavailable". A later refresh keeps the content on
screen and adds a short **Refreshing…** line above it. Each wait is named once: a
pull request tab opened for the first time says **Loading Commits…** (or its own
name) rather than also showing **Refreshing…**. Screen readers hear each line as
soon as it appears, and the content being read is marked busy. Pipelines and Git
Manager History, Changes and Tags behave the same; a failed first read of Tags
says so with Retry instead of listing no tags. Spinners and skeletons stop moving
when the system asks for reduced motion.

When the host refuses a pull request list, a pull request, a pipelines list or a pipeline
(you lost access, or it no longer exists), on its first page or on **Load more**,
the panel hides everything it held for it, including the tab counts, until a later read of the same list,
request or pipeline succeeds. A timeout on Retry, a refresh still running, clearing the
filters, leaving and reopening the page, or reloading the window does not bring
the hidden rows back. The refusal is kept for the window's session, so a new
window shows the stored copy until its first read is refused again.

### Availability and setup

**Settings → Source Control → Pull requests** controls the button and views
for every environment. Turning it off hides the button; an existing route
explains the setting and links back to Source Control. GitHub and GitLab
provider rows list configured hosts, with account names redacted until revealed.

The repository header shows the provider, account, and custom host. Choose a
worktree to change the checkout scope, **Refresh** to reload the first list
page, or **Rescan** to recheck repository context. Opening the module or
switching worktree reuses host answers from the last 30 seconds and loads the
first list page alongside the context; Rescan asks the host again. A
disconnected environment
stays disconnected. Missing remotes, tools, authentication, and repository
access show server advice, install hints, and a copyable login command when
available. The checkout selector remains available for recovery when a saved
checkout cannot resolve context. Availability identifies `no_remote` (add an
`origin`), `unsupported_provider` (Azure DevOps or Bitbucket), `unknown_host`
(configure that host with `gh auth login --hostname <host>` or
`glab auth login --hostname <host>`), `cli_missing` (install the named CLI on
the server), and `not_authenticated` (log in to the selected host). A missing
checkout path says to select another checkout or restore the directory, then
Rescan. An older server without read support explains that the environment does
not support Pull Requests; without mutation support the view stays read-only.

### List and detail views

GitHub has Open and Closed tabs (Closed includes merged); GitLab has Open,
Merged, Closed, and All. Search applies after 300 ms or immediately on Enter.
Author, assignee, reviewer, review status, draft, labels, milestone, target
branch, and sort controls filter the list. Picker vocabulary loads on first
open. **Load more** appears only when the host supplies a next page; provider
errors remain visible with **Retry** and filtered errors offer **Clear filters**.
GitHub search currently has no further page or total count and does not display
its unknown comment counts as zero badges. GitLab review-status filters
currently return advice to clear that filter because list data lacks approvals.

List rows open a detail view with the title, branches, state, and
server-reported merge readiness. Conversation, Commits, Checks/Pipelines, and
Files changed/Changes show counts and keep the selected tab in the `tab` search
parameter (`conversation`, `commits`, `checks`, or `files`). Only
the active tab loads its data; Files also loads review threads. Detail
**Refresh** reloads the header and active tab, including those threads in Files.
Reviewers, assignees, labels, milestone, linked issues, and GitLab approval rules appear alongside the review, or above the merge box on narrow screens.
Comments, reviews, threads, suggestions, and system events retain host order;
actors use local initials and names/logins, and remote markdown images become
labelled browser links without loading avatars or image URLs. File diffs load
near the viewport,
with **Viewed** saved per request, a local **Ignore whitespace** toggle, and
host links for unavailable or oversized content and a Binary file fallback.
When the detail is wide enough to show the file list beside the diffs, drag the
divider between them, or focus it and use the arrow keys, Home and End, to
resize the list. The width is remembered in this browser; a narrower window
shrinks the list only until there is room again, and double-clicking the
divider restores the default.

### Checkout for local verification

**Checkout** checks out the request in the selected checkout. Its arrow menu
lists **Current checkout**, other project worktrees and **New worktree…**, which
creates a managed workspace from the request head. Dirty targets and unfinished Git operations
show the server's reason. If another worktree holds the branch, **Switch to that
worktree** retries there. A success toast names the branch and path and offers
**Open Git Manager there**; opening it selects that worktree. Existing work and
conflicting local branches are preserved. A matching branch is reused when it is
free. If its name is already checked out anywhere or points to another commit,
the new worktree uses `<head>-pr-<number>`, then `<head>-pr-<number>-2` and so on
if needed. Other unavailable actions show the host's permission reason.

Once checkout starts writing, closing the view/browser or losing the connection
ends only your wait; the checkout continues on the server. Reconnect, reopen Pull
Requests and use **Refresh** to see the result, or check the project's worktree list.
A cancelled wait clears the busy button and shows a neutral background message;
cancellation before writing says that no Git changes were made. Checkout is never
retried automatically. If Git itself reports a failure, run `git status` in the
checkout path shown by the action and inspect its state before retrying.

### Comments and pending reviews

Post comments with Write/Preview and Ctrl/Cmd+Enter. The comment menu offers
own-comment editing and confirmed deletion, host-supported minimize/unminimize,
Copy link, and Open on host. Reactions toggle from the count or eight-emoji
picker. Threads keep reply drafts and offer Resolve/Unresolve with the host's
permission reason when unavailable.

Click or drag a diff line to compose an inline comment. **Insert suggestion**
prefills the selected new source lines. **Add review comment** saves an amber
pending card; **Add single comment** posts it immediately. The sticky Review
bar in Conversation and Files opens a popover with a summary and Comment,
Approve, and Request changes, plus separate Revoke approval and Remove my change request controls. A review
uses the loaded head commit. On a changed head, Refresh and inspect the new
commits before submitting again; pending comments remain. Partial results keep
failed comments by file, line, and body and list host messages. An already-posted
summary is cleared and retries default to Comment so they do not repeat the
summary or approval. Saved comments for files no longer in the diff remain
available to edit or remove.

GitLab suggestions offer Apply with an optional commit message; selecting
several enables **Apply N selected** in Files. Unsupported Apply keeps its
reason visible and offers Copy. Dismiss review requires a message and
confirmation; eligible reviewers offer Re-request. Unsupported host controls
stay visible with their reasons. Successful writes refresh affected views.
Comment text, edits, replies, inline drafts, pending comments, and review
summaries survive navigation and reload; failures preserve them.

### Editing and Undo

Use the title pencil or description **Edit** to change the request in place.
Descriptions offer Write/Preview; Save publishes the edit, while Cancel or Escape
keeps its draft. Reviewers, assignees, labels and milestones have searchable
pickers. Changes apply immediately and offer **Undo** for five seconds; expiry
does nothing. Milestone **Clear** removes the milestone. Changing the base branch
asks before clearing pending review comments and keeps them if the change fails.
The base confirmation says “Changing the base clears N pending review comments.”
(with singular wording for one). Title, description, and base saves do not offer
Undo; the five-second Undo applies to reviewer, assignee, label, milestone, lock
and draft-state changes. Clicking it reverses the exact edit once and may wait
for a running action; closing the toast or letting it expire sends no write.
Picker choices stay disabled with “Refreshing request details…” until the
refreshed selection arrives after a write or Undo.
Linked issues come from the description.

### Merge and other host actions

The merge box shows allowed methods and the repository's defaults. GitLab shows
its project method as text. Edit the merge subject/body, choose branch deletion
and optional auto-merge, then inspect the confirmation's method and target before
merging. A read-only viewer sees the server reason without a method picker.
**Auto-merge enabled** means merging has been scheduled, not completed; use
**Disable auto-merge** to cancel it. If GitLab refuses the cancellation, the
action reports an error with GitLab's reason instead of succeeding. GitHub
disables bypass while auto-merge is selected, and the server rejects the
auto-merge/bypass combination on GitHub.

When GitLab blocks a merge, the merge box names the reason GitLab reports, such
as missing approvals, unresolved threads, a blocking merge request dependency,
locked paths or a policy rule. Under **Pipelines must succeed** it says whether
the pipeline is still running, failed, was canceled, was skipped, is waiting for
a manual job, or has not run at all. Only GitLab's short-lived checking states
read “GitLab is still computing mergeability; refresh in a moment”.

On GitLab, the merge box also shows the gating pipeline under its title, for
example “Merge request pipeline **#4821** running · abc1234 on feature/login”,
with the number linking to the pipeline and a strip of its stages, each with an
icon whose shape gives its status (passed, passed with warnings, failed,
running, queued, manual, scheduled, canceled, skipped). The commit shows only
for merge request and branch pipelines; a merged-results or merge train
pipeline runs on a merge commit GitLab made. **Older commit** marks a pipeline
that ran before the latest push. An account that cannot view the project's
pipelines sees “You can't view pipelines in this project.” instead. While the
merge request is open on Conversation or Pipelines in a visible window and the
pipeline runs, its stages update within about 10 seconds without a refresh, and
a pipeline that finishes while shown is announced to screen readers once. The
Pipelines tab shows the same summary above its jobs, grouped by stage in
GitLab's order with trigger jobs linking their downstream pipeline; when a stage
has more than 100 jobs it says so and links the pipeline for the rest.
When **Pipelines** is on in Settings and the environment's server supports it,
the summary on the full page also offers **View pipeline**, which opens the
pipeline in the Pipelines module, and each job's name opens its job page there,
with **Open on GitLab** beside it. A trigger job, a job of a fork's pipeline
and every job on an older server link to GitLab as before. On GitHub, the
Checks tab opens a GitHub Actions job's page the same way, with **Open on
GitHub** beside it; other status checks keep their host links. In a thread's
side panel these links stay on the host; **Open full page** first.
Beyond three merge requests watched at once, the others' pipeline status
updates every 20 seconds, and their Pipelines tab reloads its jobs whenever
that status changes.
The normal confirmation title is “Merge pull request” on GitHub and “Merge
merge request” on GitLab. Request-specific recovery messages and accessibility
labels use the same host vocabulary; the module remains **Pull Requests**.
For a target named `main`, the confirmation says “Merge now into main.” or
“Merge automatically when requirements pass into main.” and lists Method,
Delete branch, and Auto-merge.
Bypass additionally says “Branch requirements will be bypassed.” on GitHub or
“Requested changes will be overridden.” on GitLab. Behind branches offer
**Update branch** or **Rebase**,
with **Skip CI** on GitLab. A changed head asks you to refresh and try again;
merge drafts remain. Partial-progress messages state what completed and never
trigger an automatic retry.

**More actions** offers Mark ready/Convert to draft, Lock/Unlock, Close/Reopen,
Copy URL and Open in browser. GitHub Lock lists the host's reasons. Merged requests
offer **Revert**, whose confirmation explains that it creates a new request;
success opens that request. GitLab **Delete** names the request and host, for
example “Delete !14. This cannot be undone on gitlab.company.example.”, then
returns to the list after success. Revert says “This creates a new pull request
that reverts #14.” (or “merge request” and `!14` on GitLab). Dismiss review names
the reviewer and host, for example “This dismisses alice’s review on github.com.
Include a message explaining why.”, and requires that message. These actions require explicit confirmation; Close/Reopen do not.
Title, description and merge-message drafts survive navigation and reload.

### Navigation, refresh, and saved work

**New pull request**
(or the host's equivalent wording) reuses the Git Manager creation dialog:
opening it creates nothing, and only its explicit primary action publishes.
Git Manager's current-branch pane also links each row to **Open in Pull Requests**,
selecting that pane's checkout before navigation. **Open beside a thread…** in
the detail's header opens the request in a thread's right panel instead (see
[Pull and merge requests in the panel](#pull-and-merge-requests-in-the-panel)).
The local `bibcode:pull-requests-state:v1` cache retains the two most recently
used physical projects (LRU), including checkout, filters, tab, sort, scroll
position, viewed files, and unsent per-review drafts. This module does not fetch avatar images or refresh on a timer or
window focus.

The server serializes actions for the same provider, host, repository and
request number, including actions from different checkouts or clients. An
action rereads current permissions before writing; the host can still refuse
it. Approval and merge carry the head you reviewed. A stale-head error says
“This pull request changed; reload and try again” and offers Refresh while
preserving drafts. Errors include server recovery advice; partial writes report
what landed and are never retried automatically.

## Pipelines

Choose **Pipelines** (the linked-nodes icon) on a project header, immediately
after Pull Requests, to see the project's CI pipelines for one checkout.
Grouped projects use the same environment/member picker as the other project
actions; in the Repositories view, use the repository row's Pipelines button,
after its Pull Requests button. The project header stays highlighted on the
Pipelines routes, including after reload.

**Settings → Source Control → Pipelines** shows or hides both buttons,
independently of Pull Requests. Turning it off leaves an open Pipelines route
explaining the setting with a link back to Source Control. Pipelines share the
Pull Requests module's checkout selector, repository context, sign-in and
recovery states: moving between the two modules on one checkout does not ask
the host again. An older server says to update it. Both GitLab projects and GitHub
repositories are supported: on GitHub each row is one workflow run, labeled
like GitHub's Actions page ("CI #312").

The list opens on the copy BiBCode last stored for that filter, then the
host's current page. A header names the columns (Status, Pipeline, Created by,
Stages, Actions) and stays in place while the rows scroll. On a wide panel
drag the edge of the Pipeline, Created by or Stages header (or focus it and use
the arrow keys, Home and End; double-click resets) to resize it. The columns
button in the header hides Created by, Stages or the duration and age under
Status. Widths and hidden columns are remembered for each repository; a
repository you have not changed uses the choice you made before this setting
was per repository, or the defaults.
As the panel narrows, Created by hides first, then the stage icons shrink to
as many as fit followed by a "+3" count (hover it for the names), then Status
shrinks to its icon. Each row shows the status with its duration and age
(hover for the exact time), the title, the pipeline number, the branch, tag or
merge request, the short commit, badges such as **latest** or **merge
request**, who started it, and one icon per stage (each named, for example
"test: failed"). Choose anywhere on a row to open the pipeline in BiBCode; the
row's menu has **Open on GitLab**. **All**, **Running** and **Finished**
filter by state, and the branch field filters by ref: pick one of the checkout's
branches or tags, or type any name and press Enter. Filters live in the URL,
so Back and a copied link keep them, and the last ones are remembered for the
project. **Load more** appears when the host has another page. On GitHub a
**Workflow** select narrows the list to one workflow's runs; a filtered GitHub
list ends at the 1,000 runs GitHub returns and says so. A GitHub repository
with no workflows says "This repository has no workflows."; when GitHub does
not return the runs at all, the list says Actions may be turned off or your
sign-in may not be allowed to read Actions.

While the list is visible, a running GitLab pipeline updates within about
20 seconds without a Refresh, through one shared server poller however many
windows show the list; a hidden window stops reading. A GitHub list re-reads
its first page every 20 seconds while one of its runs is still running, and
not at all once every shown run has finished. **Refresh** reloads the
first page. When GitLab asks BiBCode to slow down, the list keeps what it
shows, counts down to the host's retry time with Refresh disabled, and then
reads again. **Retry** appears on a finished pipeline that did not pass and
**Cancel** on one that is still running; on GitHub the row's menu also has
**Retry failed jobs**. A row your account cannot act on says why, and an older
server says to update it.

A pipeline's page (`/pipelines/<id>`) also opens on the last stored copy,
then the host's. Its header shows the status (for example **Failed**,
**Passed with warnings** or **Waiting for approval**), the title, "Pipeline
#4821 created 2h ago by Ana Rossi · finished 1h ago", the commit (its short
id opens it on the host), the branch or tag (a merge request opens its page in
BiBCode), the job count, the duration and the queued time, with Retry, Cancel,
**Retry failed jobs** (GitHub) and **Open on GitLab**. Each job row has one
action where it applies: **Run** for a manual job, **Cancel** for one still
running, **Retry** for a finished one. Below it the stages sit side by side in GitLab's order
on a wide panel, stacked on a narrow one. The columns grow to fill the panel up
to a maximum width, and the row scrolls sideways only when the stages do not
fit at 256 px each; drag the edge of the first column, or use the arrow keys,
Home and End on it, to change that maximum for all columns (double-click
resets); it is remembered. **Wrap stages** above them puts the stages that do
not fit on more rows instead of scrolling sideways; it is remembered too. Each stage
shows its status, name and job count; each job its status, name and
duration. A parallel group such as `rspec 3` is one row that expands to its
jobs, a trigger job links to its **Downstream pipeline**, and a job that
failed but was allowed to fail shows a warning instead of a failure. Choosing
a job opens its log beside the stages (below them on a narrow panel), with
**Open job page** for its details and **Close** (or Escape) to put it away;
Ctrl-, Cmd- or middle-click a job to open its job page in BiBCode (below)
instead. The open log is part of the page's address, so Back closes it and a
copied link opens it again. On a GitLab pipeline that uses `needs`, each job
lists what it needs ("Needs: build, lint"), and **Group jobs by** switches
between **Stage** and **Job dependencies**, which puts each job one column
after the jobs it waits for; it is remembered. When GitLab returns only the first 100 jobs of a
stage, the page says so and links to the full pipeline; an account that
cannot see the jobs keeps the header and is told so. A pipeline you cannot
view, or one that no longer exists, says that on the page, with **Open on
GitLab** or **Back to pipelines**, and never signs you out.

On GitHub the page shows one **Jobs** column in GitHub's order, and the
run's artifacts (name, size, expiry, or **Expired**) below it, each opening the
run's page on GitHub, where the download is. When a run has more than 1,000
jobs the page shows the first 1,000 and says how many there are. A re-run
run has an **Attempt** select: each earlier attempt opens its own page
(`?attempt=<n>`), whose header, status and jobs describe that attempt.

While it is visible, a running pipeline's page updates within about 10
seconds through the same shared poller as its project's list, without asking
GitLab again from each window. A running GitHub run is re-read every 10
seconds for each 100 of its jobs. Either stops once the pipeline finishes, and
a screen reader hears the result once.

### Job page and log

A job page (`…/pipelines/<pipeline>/jobs/<job>`) shows one job: its status,
name, number, stage and start time, **Open on GitLab**, and its log, with the
job's details beside it on a wide panel or under **Details** on a narrow one.
It opens on the job BiBCode last stored, then the host's answer. The details
list the duration (**Elapsed** while it runs), when it finished, how long it
queued, the runner, the pipeline source, the runner tags, the job's artifacts
(size, expiry, and **Download** and **Browse** links to GitLab's pages), the
commit, the pipeline and the stage's other jobs: pick a stage to see its jobs
and choose one to open its page. Timeout is not shown; neither host's API
returns it. Retry, Cancel and Run (for a manual job) appear where they apply.
A GitHub job offers only Retry: GitHub re-runs one job, as the run's next
attempt, but cancels only whole runs.

Actions run at once, without a confirmation: a retry only adds work and a
canceled pipeline can be retried. The button spins until the page shows the
result. Retrying a GitLab job opens the new job's page; re-running a GitHub
run from an earlier attempt, or a job from its page, opens the run's latest
attempt; a GitHub run being canceled shows **Canceling** until GitHub stops it.
When the host refuses, a message says why. On GitHub, where repository write
access does not prove you can run Actions, the button then stays disabled in
every window until you rescan, with "GitHub refused: this sign-in can't run
Actions for this repository. A fine-grained token needs Actions write." On
GitLab the page reads the pipeline again and shows what GitLab now allows. A
refusal never signs you out. When the host asks BiBCode to
slow down, or a run has already finished, the message says so.

The log keeps the job's colors in the terminal's palette for the current
theme, numbers its lines, and folds GitLab's collapsible sections (the header
shows the section's duration; sections GitLab marks collapsed start folded).
**Timestamps** (shown only when the runner stamps its lines) adds a time
column, **Wrap lines** wraps long lines, **Collapse all**/**Expand all** folds
every section, and the arrows jump to the top or the end. **Search log**
(Mod+F while the job page is open; Escape returns to the log) finds text in
any line, counting "3 of 17", with Enter and Shift+Enter or the arrows to step
through matches; a match inside a folded section opens it. **Raw log** opens
GitLab's plain log.

A finished log opens at its end, where failures print. A running job's log
follows new output about every 5 seconds while the window is visible and you
are at the bottom; scroll up to read and **Jump to latest** returns. Opening a
running log reads at most about 2 MB; a running log larger than that keeps
what loaded and says GitLab shows the live end, then loads in full when the
job finishes. **Load earlier** reads the text before what is shown (up to
16 MB per job page). When the loaded text does not start at the beginning of
the log, line numbers count from the first loaded line until earlier text
loads. Click a line number to put that line in the address (`?at=`, its byte
offset): a copied link opens on that line without reading the log before it.
A job that has not started, has no output yet, produced no log, or had its
log erased says so instead of showing an empty log.

A GitHub job's details also list its **Steps**, each with its status and
time, and its run's artifacts. GitHub serves a job's log only once the job
completes: while it runs, the page shows its steps where the log will be,
says "GitHub shows live logs on its site." with **Open on GitHub**, and
re-reads the steps every 10 seconds while the window is visible (a queued job
says it hasn't started yet). When the job
finishes the log loads once; choosing a step then scrolls to where its output
starts. A log past GitHub's retention says "This log has expired."

### Reverting to a message

**Revert to this message** on a sent message opens a dialog with named choices:

- **Revert files and conversation** puts the checkout's files back to how they
  were after that turn and removes the newer messages in the thread. It can't be
  undone.
- **Rewind conversation only** removes the newer messages and leaves every file
  as it is. It is offered when the provider can rewind without touching files
  (Codex and OpenCode 2) and the server supports it.
- A provider that can't rewind its conversation (Claude, Cursor, Grok) offers
  **Restore files** instead, and the newer messages stay.

Other chats can work in the same checkout: the thread's panels and side chats,
other threads on the project's root, and threads of a project on a subfolder of
the same Git worktree. When they do, the dialog lists the files the revert
restores and the changes other chats, terminals or editors made since that turn,
because restoring files undoes those too. If another chat there is running a
turn or background work, is starting, or BiBCode can't tell whether it is still
working, the dialog says **Can't restore files right now**, names the chat, and
offers **Rewind conversation only**. While a revert restores files, messages
sent to the other chats in that checkout wait and are delivered after it; their
idle provider sessions are stopped and start again with their next message.

## Right Panel

The right panel hosts project and thread tools behind a fixed top outline-icon
bar, with the active icon underlined. Surfaces mount lazily on first selection;
opening an empty right panel does not spawn terminals or preview sessions until
you pick an icon.

Fixed top-bar surfaces (single instance per thread unless noted):

- **Browser** opens a new closable Browser tab for a local application preview
  or URL (multiple Browser tabs can stay open beside the bar). In the desktop
  app on macOS 14+, Windows, and Linux it is a Tauri child webview. In a
  browser tab served over plain HTTP it shows the server's localhost dev
  servers in a frame (see
  [Previewing the server's dev servers](#previewing-the-servers-dev-servers));
  a browser tab served over HTTPS disables the Browser icon with a tooltip
  explaining why.
- **Terminal** opens or focuses the thread's single Terminal surface, which can
  hold up to 4 split panes (using **New terminal** or split controls).
- **Files** opens or returns to the workspace file tree; opening individual
  files adds closable file tabs beside the fixed icon bar.
- **Diff** reviews the working tree, branch changes, or a turn's changes (see
  [Diff](#diff)).
- **Source Control** stages, commits, and reviews changes in the active
  checkout.
- **Device** shows an Android emulator or, on a macOS server, an iOS simulator
  running on the environment's server (see [Device previews](#device-previews)).
  The icon appears only while device previews are enabled in settings.
- **Git Manager** embeds the project's Git Manager beside the active chat.
- **Pipelines** embeds the project's Pipelines list, pipeline details, and job
  logs beside the active chat without leaving the conversation.
- **Pull Request** embeds the project's Pull/Merge Requests list and request
  details beside the active chat (see
  [Pull and merge requests in the panel](#pull-and-merge-requests-in-the-panel)).
- **Plan** appears as a closable tab when the active agent supplies a plan.
  With **Auto-open task panel** on, it opens when a turn's steps appear.
  Closing it, or switching to another surface such as a turn's **View diff**,
  keeps it closed until the next turn's steps.

Opening Git Manager, Pipelines, or Pull Requests from the sidebar opens the
matching surface in the active or most relevant eligible chat thread's right
panel, falling back to a standalone project view only when the project has no
eligible chat threads.

### Diff

The scope menu chooses what the Diff panel compares: **Working tree** (against
`HEAD`), **Branch changes** (against a base branch you can change), **Latest
turn**, or any **Turn**. A turn's changes come from the checkpoints BiBCode
saves before and after it. When a checkpoint is gone, or Git can't compare
two of them, the panel says so instead of showing no changes.

**Changes | Compare** chooses how to read them:

- **Changes** stacks every changed file. **Stacked** and **Split** lay out each
  file's hunks.
- **Compare** lists the changed files on the left and shows the selected
  file's previous and current versions side by side, aligned and scrolling
  together. The full files load after the changed lines, which show at once.
  - Drag the divider beside the file list to resize it. The width is remembered
    in this browser, with space reserved for the diff. A focused divider also
    accepts Left, Right, Home and End; double-click resets the width. Hover a
    truncated file name to see its full path.
  - The list filters by name (**Esc** clears it) and by status, and says
    "N of M files" while a filter is on. Up, Down, Home, End, Page Up and Page
    Down move the selection. In a panel narrower than 640 px, the list becomes
    a searchable file picker above the diff, between **Previous file** and
    **Next file**.
  - **All lines** shows the whole file. **Changes only** shows the changes with
    **Context lines** around them (3 by default, up to 99); collapsed regions
    still expand. If the changes with that count fail to load, Compare says so
    with **Retry**.
  - **Previous change** and **Next change** step through the blocks of
    changes; **F7** and **Shift+F7** do the same while Compare has focus.
  - A file that Compare cannot show in full says why: added and deleted files
    show their one side, and a pure rename, a file mode change, a binary file
    and a submodule each get a short explanation. A file over 4.4 MB, a
    version no longer in the repository, a patch from an older server and a
    turn patch saved before checkpoints kept full files show the changed lines
    with the reason. A working file that keeps changing says "This file is
    changing." with **Refresh**.

**Open with** opens the changes in a diff app such as Beyond Compare, Meld,
KDiff3, WinMerge or FileMerge, through `git difftool`. In Changes, the
toolbar's **Open with** opens every file of the scope. In Compare, the one
beside the file opens that file, and **All files in** opens every file. The
menu lists the apps Git finds on the computer, including your own
`difftool.<tool>.cmd`, with the default marked: the one `git config
diff.guitool` or `diff.tool` names, then the last one you chose, then the
first listed. A failed launch shows Git's message with **Copy command**, so
you can run it yourself. The app stays open when BiBCode quits, so unsaved
edits in it are kept.

- It works for threads on this computer only. For another environment the menu
  says where the thread runs.
- Untracked files can't open on their own; stage one to compare it.
- With no app found, the menu says to install one or set
  `git config diff.tool`.
- In a browser, the app opens on the computer running the server.

The view, the layout, the line filter and the context count are remembered
across restarts, and Compare remembers the selected file for each thread. Its
filters reset when the page reloads, so it never opens with files hidden.
Switching between Changes and Compare keeps the scope and the base ref.

### Pull and merge requests in the panel

A pull or merge request can open as a right-panel tab beside a thread, with its
Conversation, Commits, Checks/Pipelines and Files changed/Changes and every
action, against the thread's checkout:

- Creating a request from Source Control opens the Create PR/MR review surface
  inline inside the **Pull Request** tab (with **Back to Source Control** and
  draft edits preserved across tab switches) whenever Pull Requests is enabled,
  the server supports Pull Requests (`pullRequestsReads`), and the host is
  supported, falling back to the modal dialog otherwise.
- **Done** after creating or finding a request from Source Control or the chat
  Git actions opens that request in the **Pull Request** panel when the Pull
  Requests setting is on, the server supports Pull Requests, and the host is
  supported.
- **View MR** (**View PR** on GitHub) in the Source Control panel opens the
  branch's open request in the panel with **Back to Source Control**. **Open MR
  in browser** (**Open PR in browser**) in the same menu opens it on the hosting
  service instead. When the panel cannot show the request (the Pull Requests
  setting is off, the provider is unsupported, or the server is too old),
  **View MR** opens the browser.
- **Open beside a thread…** on the full Pull Requests page lists the project's
  threads, those on the request's branch first, and opens the request in the
  one you choose. With no thread to choose, it is disabled and says why.

**Done** only closes the dialog when it was opened from the Pull Requests page
or the Git Manager, or when **Settings → Source Control → Pull requests** is off,
the server does not support Pull Requests, or the host is Bitbucket or Azure
DevOps (which Pull Requests does not support).

Each thread has one **Pull Request** surface in its fixed top icon bar showing
either the embedded Pull Requests list, the inline Create PR/MR review surface
(when opened from Source Control), or a selected request; opening a request
replaces the current selection inside that surface, and Back returns to the
list (or to Pipelines when opened from a pipeline's merge request link, or to
Source Control when opened from Source Control). The
selected request and section survive a reload. **Open full page** shows the
request on the Pull Requests page for the selected checkout, and switches that
page's **Worktree** picker to it. Deleting the selected request returns the
surface to the embedded list, and a revert request switches the surface to the
revert request. When the Pull Requests setting is off, the environment is
disconnected, the workspace was removed, or the host is unsupported, the
surface explains what to do instead of showing an error, and recovers when the
workspace returns. The detail switches to its narrow layout, with the request's
details above the merge box, when the panel is narrow, not only when the window
is.

### Opening links

Web links open in the BiBCode browser by default. **Settings → General → Open
links in** chooses **BiBCode browser** or **System browser**; a change applies to
the next click. Without a thread or without desktop preview support (for example
macOS before 14), web links open in the system browser, and the setting is not
shown. In a browser tab the setting is not shown either: links to the server's
localhost dev servers open in the Browser surface when the tab is served over
plain HTTP from that server, and every other link opens a new browser tab.

- **Chat:** Ctrl/Cmd-, Shift-, or Alt-click or middle-click opens the other
  target. Right-click on an `http(s)` link offers **Open in BiBCode browser**,
  **Open in system browser**, and **Copy link**. A link, file, or turn diff in a
  chat panel opens in its host thread's right panel, the one on screen. If the
  BiBCode browser can't open a link, a notice says so and offers **Open in
  system browser**. Any
  modifier-click on an `.html`, `.htm`, or `.pdf` file chip opens
  it in the editor instead of the browser. Links to network or device paths
  (`file://server/…`, `file:////server/…`, `\\server\share`, `\\?\…`, `\\.\…`)
  never become file chips, so they can't open in the editor or the browser; a
  `//host/…` link stays an ordinary web link.
- **Terminal:** Ctrl/Cmd-click opens a link (Cmd on macOS); adding Shift opens
  the other target. `.html`, `.htm`, and `.pdf` paths, including a bare
  `index.html` and `file:///` URLs, open in the BiBCode browser; Ctrl/Cmd+Shift
  opens them in the editor, and every other path opens in the editor. Without a
  thread or desktop preview support, they open in the editor too. If such a
  file can't be previewed (for example, the environment isn't connected), a
  "Couldn't preview this file" notice offers **Open in editor**. A printed path
  that starts with two separators (`\\server\share`, `//server/share`, `\\?\…`,
  `\\.\…`) is refused with "Network paths can't be opened from the terminal."
  A `file://` URL with a host shows "Unable to open this file link." Relative
  links under a network working directory, such as a WSL `\\wsl.localhost\…`
  folder, still open. On Windows, relative paths with backslashes
  (`src\index.ts:12`, `.\a.ts`, `..\a.ts`) and `~\` or `~/` paths are links
  too, `~` resolves against a home folder written in any case or with forward
  slashes, and a path in quotes keeps its spaces (put `:line` inside the
  quotes). A hyperlink a program emits (OSC 8)
  needs the same Ctrl/Cmd activation. When its visible text doesn't match its
  destination, a menu shows **Open …** with the destination and **Copy link**.
- **Browser tabs:** popups and `target=_blank` links inside a preview tab open
  as a new tab in the same thread. `about:blank` popups are dropped. A
  `target=_blank` link in the app itself, such as a pull request title in Git
  Manager, opens in the system browser.

A link to `localhost`, a `*.localhost` name, any `127.x.x.x` address, `::1`, or a
wildcard address (`0.0.0.0`, `[::]`) means the server's machine, not this
computer. From a thread on this computer's own server it opens directly. From
any other thread BiBCode never opens this computer's `localhost`, whatever the
target, modifier, or setting; see
[Previewing the server's dev servers](#previewing-the-servers-dev-servers).

A file outside the thread's workspace can't be previewed; the notice offers
**Open in editor**. If the system browser fails to open a link, the notice shows
the link with **Copy link**.

HTML, XHTML, SVG, and XML files the agent wrote are served to the browser in a
sandbox with no origin of their own, so their scripts can't use `localStorage`
or cookies. The agent's `preview_open` tool works on desktop for opening and
navigating a tab; reading the page, clicking, and typing aren't supported yet.
On desktop it always shows the tab it opens, and a request for a thread that
isn't on screen times out. In a browser tab, `preview_open` shows the open
prompt (below) and tells the agent the open is waiting for you.
A server a terminal starts is listed as a discovered port for that terminal and
its thread.

### Previewing the server's dev servers

A dev server or tool listening on the server's loopback, such as
`http://localhost:5173`, opens through the server's preview gateway when the
thread's environment is:

- on a LAN, tailnet (`100.64.0.0/10`), or WSL address, or reached by a host
  name such as `devbox` or `box.lan`; the preview loads from
  `http://<server address>:<gateway port>`;
- desktop-managed SSH, on desktop only; the desktop forwards the gateway port
  over the SSH connection. The preview loads from the same address as on the
  server, such as `http://localhost:5173`, so sign-in redirects and other
  links to that address keep working. When that port is already in use on
  your computer, it loads from `http://127.0.0.1:<local port>` instead, and a
  note says the port is in use and that apps expecting it (OAuth sign-in, for
  example) may not work until you free it;
- reached through BiBCode Connect; the preview loads from one of the
  environment's 4 preview addresses, `https://<environment address>-p1` to
  `-p4` in the same domain. Up to 4 previews of one environment can be open at
  once; a preview's address frees when its BiBCode browser tab closes, or after
  10 minutes without connections. In a browser tab, these
  previews always open in a new tab, not in the Browser panel. Environments
  linked before preview addresses existed get them the next time you open
  BiBCode on that environment while signed in to BiBCode Connect. Service
  workers don't run in these previews.

The gateway opens one port per thread and dev-server port, so the client must
be able to reach that host on ports other than BiBCode's own. The BiBCode
browser's address bar and the thread's shared tab state keep showing the
`localhost` address, and its **Reload** opens the address through the gateway
again. A
gateway port closes when its last BiBCode browser tab closes, after 10 minutes
without connections, when its thread is deleted, or when the server stops.
Closing a system-browser or browser tab doesn't close it; the idle timeout
does.

Over SSH, the desktop keeps a tab's forward for a minute after you switch to
another tab, so switching back reuses it; closing the tab ends its forward at
once. An address opened in the system browser keeps its forward for 5 minutes.

The previewed app runs on a new origin, not `localhost`. The gateway sends the
app `Host: localhost:<port>`, but anything the browser checks against the page's
own origin breaks if the app hard-codes `localhost`: OAuth redirect URLs, CORS
allowlists, and links or scripts that name `http://localhost:<port>`.

These cases show "Can't open this address here" with the address and **Copy
link**:

| Situation                                                           | Message                                                                                                                                                                                   |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A public IP address, or SSH in a browser tab                        | "This address is on <environment>, not this computer. Opening its ports from here isn't supported yet."                                                                                   |
| BiBCode Connect before its previews are set up                      | "Previews over BiBCode Connect aren't set up for <environment> yet. Open BiBCode on <environment> to finish setting them up."                                                             |
| BiBCode Connect with too many previews open                         | "Too many previews of <environment> are open over BiBCode Connect. Close one, then try again; one closed in a web browser takes up to 10 minutes to free up."                             |
| BiBCode Connect inside a browser tab's panel                        | "<environment> is reached through BiBCode Connect, so its previews can't show inside this page. Ctrl-click (⌘-click on Mac) the address in the chat or terminal to open it in a new tab." |
| The environment isn't connected, or its SSH connection is down      | "<environment> isn't connected. Reconnect it, then open the link again."                                                                                                                  |
| An `https://` dev server                                            | "HTTPS dev servers can't be previewed through the gateway yet; serve over HTTP or open it on <environment> directly."                                                                     |
| Nothing listens on the port                                         | "Nothing is listening on port <port> on <environment>."                                                                                                                                   |
| The server refused the address                                      | "BiBCode can only preview plain HTTP addresses on <environment>'s own localhost."                                                                                                         |
| You reached the server on a public address                          | "Previews aren't available on a public address. Open it on <environment> directly."                                                                                                       |
| You reached the server through a reverse proxy or Tailscale Serve   | "Previews aren't available through a proxied address. Open it on <environment> directly."                                                                                                 |
| The gateway or SSH forward failed, or this client's session expired | "Couldn't open a preview connection to <environment>. Try again, or reconnect <environment> if it keeps failing."                                                                         |
| A terminal with no thread                                           | "Open this address from a thread's chat or terminal to reach it from here."                                                                                                               |

When a BiBCode browser tab's address can't load, the tab shows the reason in
place of the page, and **Reload** resolves the address again and reopens it.
For BiBCode's own reasons (the messages above) the page reads "Can't show this
page here" and shows the sentence alone, without network error codes or
connection tips. A network error reads "This site can't be reached".

A refusal about the address itself (HTTPS, nothing listening, an address the
server won't preview) shows the same on every client. A failure on this
computer's side shows on this computer only, because another client may load
the page fine: its SSH forward, its BiBCode session, the public or proxied
address it reached the server on, or a failure resolving or forwarding the
address. After a page has loaded, a dropped forward shows the webview's own
error page instead; **Reload** recovers. An agent asking for the tab's status,
or opening a new tab, gets the same reason as an error.

Gateway traffic is plain HTTP on the server's address, outside BiBCode's
encrypted transport, so previews need a direct private route to the server: a
LAN, tailnet, or WSL address, or a desktop-managed SSH connection. When the
environment's address is a public IP address, BiBCode doesn't use the gateway.
When you reach the server on a public address under a host name, or through a
reverse proxy or Tailscale Serve, the server refuses the preview with the
messages above. See [Reverse proxies](./remote-access.md#reverse-proxies).

**In a browser tab served over plain HTTP**, a link to the localhost of the
server that serves the page opens in the Browser surface, through the gateway
even when the browser runs on the server's own machine. Another environment's
gateway refuses to be framed by this page, so its links open new tabs. The address bar shows the `localhost` address and
follows the page. Back and Forward need a browser with the Navigation API;
without it, or on a page whose security policy blocks BiBCode's navigation
script, they stay disabled and the address bar keeps the address you opened.
Screenshots, recording, element picking, zoom, hard reload, DevTools, and
clearing site data aren't available there (**Reload** in the address bar
reloads the page); the browser's own DevTools inspect the frame. An address
the frame can't show, such as another site, says so with **Open in new tab**;
the address bar's **Open in new tab** button does the same for any page. A
link to the server's `localhost`, however you open it, opens as a new BiBCode
browser tab, and a click on a link to another site opens a new browser tab.
A redirect to another site (a sign-in provider, for example) can't show in the
frame; the browser shows its own error there, and **Reload** returns to the
last page the frame reported.

Zoom keys zoom the whole browser tab there. While you type or click inside the
page, BiBCode's shortcuts don't reach BiBCode; Ctrl/Cmd+R and F5 reload only
the page.

**In a browser tab served over HTTPS or on an IPv6 address**, or with a
modifier-click, a gateway link opens a new browser tab: such a page can't frame
the plain-HTTP gateway. The
tab opens blank at once and loads the preview after BiBCode resolves it; if
resolution fails, the tab closes and the notice appears. If the browser blocks
the new tab, a bar at the top of the window asks again:

- "Agent wants to open <address>": the agent's `preview_open`.
- "A command wants to open <address>": a `$BROWSER` request (below).
- "A command in “<thread title>” wants to open <address>": a `$BROWSER`
  request from a thread that isn't on screen, on desktop too. Its button reads
  **Show thread and open**.
- "Your browser blocked a new tab for <address>": a click whose tab was
  blocked, followed by "Allow pop-ups for this site to open links directly."

**Open** opens the address from your click (**Show thread and open** first
shows the thread the bar names); **Copy link** copies the address and keeps the request;
**Dismiss** drops the request. The bar shows one request at a time, with
"(N more waiting)" when more are queued, and keeps a request whose open failed
so you can try again. The gateway pages a preview tab can show:

- "This preview link expired. Go back to BiBCode and open it again." The
  preview's sign-in is gone: the link was already used or is older than 60
  seconds, or your BiBCode session ended or was revoked. A live preview stops
  within 30 seconds of its BiBCode session being revoked.
- "Nothing is listening on port <port> on <environment>." The dev server
  stopped.
- "This request didn't come from the preview itself, so the gateway blocked
  it." Another page, such as another preview, tried to send data or open a
  live connection to this one.
- "This preview has too many open connections. Try again in a moment."

Reloading such a browser tab works while its gateway port is open. After the
port closes, the tab shows a connection error or the expired page; open the
link again from BiBCode, which starts a new gateway session.

**Commands that open a browser.** Every agent and terminal session gets
`BROWSER` and `BRAINSTORM_OPEN_CMD` set to `bibcode-open-url` (a
`bibcode-open-url.exe` on Windows), so tools that launch a browser through
either variable, such as the brainstorming companion, ask BiBCode instead of
opening a browser on the server's machine. One BiBCode client takes the
request. A visible client showing that thread takes it at once. Otherwise,
after 2 seconds, a visible client takes it and asks with the "A command in
“<thread title>” wants to open" bar; a client whose window is hidden takes it
only while showing the thread. On desktop, a request from a thread on screen
opens like a clicked link, in the system browser when the thread is only shown
in a side panel. In a browser tab it always waits for **Open** on the bar. A
request no client takes within 60 seconds is dropped.

`bibcode-open-url` prints the address instead when it has no BiBCode session
(for example, run outside an agent or terminal session) or when BiBCode can't
take the request. Its credential lasts 8 hours from the start of the agent or
terminal session and is not renewed, so a longer session falls back to
printing. It also prints when the command can't reach BiBCode, for example
inside a sandbox without network access. See
[Provider architecture](../architecture/providers.md) for the mechanism.

### Device previews

The Device surface runs an Android emulator (AVD), or on a macOS server an iOS
simulator, on the server of the active thread's environment and shows its
screen beside the chat. It is off by default.

**Turn it on.** Open **Settings → Mobile emulators** and turn on
**Device previews** ("Android emulators and, on macOS servers, iOS
simulators.") for that environment. Turning the setting off while a device runs
asks first, naming the running devices, then stops them. A server too old for
device previews shows the switch disabled with "This server's BiBCode version
has no device previews. Update the server to use them."

- **Android** needs the Android SDK on the server, with `emulator` and
  `platform-tools`, at least one virtual device created in Android Studio's
  Device Manager, and hardware acceleration (KVM on Linux). The server finds
  the SDK through `ANDROID_HOME` or `ANDROID_SDK_ROOT`, or in the platform's
  default location. If **Back**, **Home**, **Recents**, or the volume buttons
  do nothing, set `hw.keyboard=yes` in the virtual device's `config.ini`
  (under `~/.android/avd/<name>.avd/`) and start it again: devices created
  with `avdmanager` default to `no`, and the emulator then ignores those keys.
- **iOS** needs a macOS server with Xcode installed and set up (open it once,
  or run `sudo xcodebuild -runFirstLaunch`) and at least one iPhone or iPad
  simulator, created in Xcode under **Window → Devices and Simulators**.
  BiBCode uses the Xcode that `xcode-select` points to.

**Open it.** Choose **Device** in the right panel's top icon bar, or run **Open
device preview** from the command palette. The device list groups devices
under **Android** and **iOS**. When a platform cannot run a device, its group
says why (for example Android SDK not found, no virtual devices, Xcode not
found, or no simulators) and what to do; the other platform still works. A
simulator already running outside BiBCode, for example in Xcode's Simulator
app, is listed as "— Running outside BiBCode" and cannot be picked: shut it
down there first. The list is read when the panel opens and kept for 30
seconds; after creating a device in Android Studio or Xcode, choose **Refresh
devices** (the circular-arrows button beside the list, or the button under the
message when no device can start yet) to see it without restarting BiBCode.
A server running an older BiBCode has no **Refresh devices**; close and reopen
the panel after 30 seconds instead.

**Use it.** Pick a device and choose **Start**. The state pill moves through
**Starting…** and **Booting…** to **Ready**; a first boot can take a few
minutes. Then:

- click or drag on the screen to touch it. An iOS simulator takes one finger:
  there is no pinch or other multi-touch;
- with the screen focused, type to send text, and use Backspace, Delete,
  Enter, Tab, and the arrow keys; shortcuts with Ctrl, Cmd, or Alt stay with
  BiBCode, and Shift+Tab leaves the screen;
- paste into the focused screen with Ctrl+V or ⌘V, or choose **Paste** in the
  toolbar, to send the clipboard's text. If the browser will not hand the
  clipboard to the button, the panel says so; click the screen and use the
  keyboard shortcut instead;
- use the toolbar's **Rotate left**, **Rotate right**, and **Home**, plus
  **Back**, **Recents**, **Power**, **Volume down**, and **Volume up** on
  Android, or **Lock**, **Volume down**, and **Volume up** on iOS. An Android
  screen turns only when the device's auto-rotate is on and the app allows
  it; an iOS screen turns when the app on screen supports that orientation.
  **Rotate left** from portrait gives landscape on both. The two Rotate
  buttons wait, with the tooltip "Rotating…", until the device has turned (or
  refused), so the next press starts from where the last one left the device.
  When an Android screen keeps its orientation, the panel says the device
  didn't rotate for a few seconds, and that the app on screen may lock its
  orientation or the device's auto-rotate may be off.

On iOS, text that a US keyboard can type is typed key by key. Other text, such
as accented letters or emoji, is pasted into the simulator instead, and iOS
may ask to **Allow Paste**. Answer it before typing more: keys typed while the
prompt is up can arrive before the pasted text. The panel reminds you once.

On Android, text is typed as plain ASCII. Typing or pasting other characters,
such as accented letters or emoji, sends nothing, and the panel says so for a
few seconds. The characters typed or pasted with them are not sent either, so
typing `café au lait` quickly can lose more than the `é`. A paste of more than
100 characters sends nothing either, and the panel asks you to paste it in parts.

A disabled control says why when you point at it. **Stop** shuts the device
down. A device that fails shows **Failed:** with the reason, for example a boot
that did not finish within 180 s, or a simulator shut down outside BiBCode, and
a stopped one says so; **Start** starts it again. BiBCode only shuts down
simulators it started.

**One device per task.** Up to four devices run at once on a server, of either
platform, and each image runs once. Each thread's Device panel remembers the
device you picked or started there: switch threads and each one shows its own
device, or its last attempt and why it ended, without picking it again. A
thread with nothing picked shows the device its agent started. Running devices
stay in the list with whose they are, such as "Pixel 8 — Running here" or
"Pixel 8 — Running in Fix login"; pick one to look at it and use it. Another
thread's device says "Started in Fix login." under the toolbar, and stopping it
asks first, because that task loses its device and a new boot takes minutes.
With four devices running, **Start** says so; a start the server refuses lists
**Stop** for each running device. Deleting a thread stops the devices it
started; archiving it does not. A chat panel's devices are its host thread's.
A second desktop window or browser tab on another thread shows a second device
at the same time.

**View only.** An iOS simulator opens view only when BiBCode cannot use this
Xcode's simulator interfaces: an Xcode release that changed them ("Xcode
version not supported"), or a change of Xcode while the server was running
(restart the server). The iOS group and the screen say so before and after you
start it. A view-only simulator shows still screenshots about twice a second,
with no video, touch, keys, rotation, or toolbar buttons. Rarely, one
simulator opens view only because BiBCode could not attach to its screen, or
takes no input because it could not connect to its input; the **Still
images** badge or the error after a touch says why. Stop it and start it
again.

**Video or still images.** The desktop app, and a browser on HTTPS or
`localhost`, show the screen as video. A browser on plain HTTP to another
address, such as `http://192.168.1.20:3773`, cannot decode video and shows
**Still images** instead (at most 15 per second), as does any client of a
server started with `--unsafe-no-auth` and any view-only simulator; the
badge's tooltip says why and what to do. If video stops arriving, **Reconnect
screen** starts it again.

**Agents.** While device previews are on, coding agents on that environment can
use the `device_list`, `device_open`, `device_screenshot`, and `device_close`
tools on the same devices you see. An agent's devices are its thread's (a chat
panel's agent counts as its host): `device_list` marks them, a screenshot
without a device id takes the agent's own device, opening an image its thread
already runs returns that device, and it cannot start an image or stop a device
another thread is using. The tools disappear from an agent's tool list once
the setting is off.

### Activity and targeted Stop

Activity combines provider-attributed observation with capability-gated
control. The **Activity** button just above the composer shows the provider icon
for that chat and the combined **Active** and **Done** counts. A Codex Terminal
shows its own button at the bottom of its pane once BiBCode is observing it.

One click, or **Enter** or **Space**, opens the Activity panel inside the same
pane, directly above the button, on the section that needs you: the one with an
error, else the one with running work (Subagents first), else the one with the
most recent record. Focus moves into the panel. When that is the section you
left, the record you had open is still open.

Another click on the button, or **Escape** inside the panel, collapses it and
returns focus to the button. The panel takes space from the pane rather than
covering it: in a chat, what you were reading stays in place; in a terminal, the
terminal gives up rows and redraws at its new size.

Each pane has its own panel and remembers whether it was open, and on which
section and record, after a reload, without taking focus. With split panes,
every chat and terminal pane keeps its own. The right panel no longer shows
Activity, and a right panel that last showed it reopens closed. When the
provider reports both sections, **Subagents** and **Background tasks** tabs at
the top of the panel switch between them, and a tab marks a stale or failing
section. A stale or error icon on the button means a section, or the whole
observation, is degraded; errors win over stale. A section that fails before its
first record still marks the button, and a click opens it on that error. The
button's accessible name and tooltip give the counts for each section. Each
Subagents row in the panel shows one provider icon for its actor.

**Settings → Agents → Always show Activity** (on by default) keeps the button
above a chat whose provider reports subagents or background tasks even before
any record exists. Until then it shows a muted **Activity** label instead of
counts, and opens the panel's empty state. Providers that report neither get no
button, because a permanent zero would suggest nothing runs when BiBCode cannot
see it. With the setting off, the button appears once the chat has a record.
The setting needs **Chat agent activity** on, and provider terminals always wait
for their first record.

Activity record details format Started, Ended, and event instants using the
user's timestamp preference. The exact canonical RFC 3339 value remains
available in the semantic time metadata and hover tooltip.

Subagents follow the canonical actor hierarchy, using indentation and a
connector for a visible parent. Missing, invalid, cyclic, or otherwise unusable
parentage safely renders the actor as a root rather than inventing a hierarchy.
In a structured-chat **Subagents** roster, an active actor shows a persistent
trailing action only while the current provider runtime has proved a current
admitted control target for that actor. The row and action are separate
keyboard-focusable controls: the row opens detail, while the action acts
immediately and does not open detail. Its accessible label and tooltip name the
actor and the number of currently active child agents included in the subtree.
An active actor without a current exact provider target keeps its observed
**Running** lifecycle and shows read-only **Stop unavailable** in the action
column. The label can take keyboard focus, and its tooltip and accessible
description say the provider doesn't offer a way to stop that subagent from
BiBCode.
That label performs no RPC and is distinct from server-authoritative
**Stopping**; it makes target-retirement state explicit without inventing
cancellation authority.

A subagent or background task whose provider process ended before it reported
an end moves to **Done** as **Interrupted**. Its process ends when the chat is
stopped, removed, suspended when idle, restarted for a setting change, shut down
for an update, or crashes, or when BiBCode restarts. Its first line says why,
for example "Claude session ended before this subagent reported; last report 34m
after it started." Its time reads "Interrupted after …", how long it ran.
Rows never read
**Completed** unless the provider reported completion: failed rows read
"Failed after …" and stopped rows "Stopped after …". If a provider later
reports the same subagent running again, as a resumed Codex session can, the row
returns to **Active**. A chat attached to an OpenCode server you run yourself
keeps its rows as they are, because that server may still be running them. A
chat from before this behavior, whose owner BiBCode never recorded, counts as
yours when its own OpenCode provider instance has a **Server URL** set.

**Stop subtree** targets the selected actor and every attributable descendant
in its canonical subtree; **Stop** targets an actor with no active descendants.
Neither targets the actor's parent, siblings, root chat, unrelated work, or an
Activity-enabled terminal. Unsupported and terminal actors have no action. The
composer Stop remains the separate root-turn action.

After admission, every currently covered active actor shows **Stopping** and
its action is disabled. This label is server-authoritative intent, not a
completed lifecycle: the row moves to Done only after provider events report a
terminal state. If dispatch finishes with active residuals, the panel reports
the bounded remaining count and offers **Retry remaining**. Retry is constrained
by the server to residuals and late descendants under the original cancellation
fence; it cannot expand to a parent, sibling, or replacement provider runtime.
An operation that still has active residuals ten seconds after admission becomes
partial even if provider delivery returned without a terminal lifecycle event,
so the UI cannot remain on **Stopping** indefinitely.
Reconnect restores the current server's control state, while a server restart
requires the new runtime to prove exact targets again.

Right-panel terminals retain their internal terminal grouping and splitting.
When a right-panel terminal owns focus, the terminal new, split right, split
down, and close shortcuts operate within that right-panel terminal surface;
`Cmd/Ctrl+J` still creates a center terminal.

### Source Control

The Source Control panel is Orca-parity for the shipped local Git workflow:

- The primary action is adaptive. With staged files it defaults to Commit. With
  only unstaged or untracked files it becomes Stage All Changes. Clean-tree
  states then move through pull, push, and PR actions when available. **Push &
  create MR/PR** and **Create MR/PR** publish a branch that is not on the remote
  yet, then open the Create MR/PR review surface inline inside the **Pull
  Request** tab (with **Back to Source Control**) whenever Pull Requests is
  enabled, the server supports Pull Requests (`pullRequestsReads`), and the host
  is supported, falling back to the shared review dialog otherwise, with that
  branch as the source. Publish is
  currently shown disabled in this right-panel surface; the separate GitHub
  publish flow lives in the chat-header Git actions control.
- The dropdown is always rendered and disables unavailable actions instead of
  hiding them.
- Files are grouped into staged, unstaged, and untracked sections with status
  badges.
- Inside each section, pending files sit under a folder header that names the
  full relative directory, counts its files, and collapses with its chevron.
  Files in the repository root come first under `/`, then directories in path
  order. A directory too long for the panel truncates from its start so the
  deepest folder stays readable, and the header tooltip carries the full path.
  A collapsed folder stays collapsed, also while its section is collapsed,
  until the panel closes; the state is not persisted.
- The folder header checkbox stages or unstages every file in that folder in one
  request, and selects or deselects them in selection mode. It shows a mixed
  state when only some of the folder's files are staged or selected.
- The change sections and the **Merge Changes** list render only the rows in
  view, so a working tree with thousands of changes stays responsive. Rows keep
  their screen order for Tab and screen readers.
- **Group by folder** next to the panel actions switches between the folder view
  and a flat list whose rows each show their own directory. The choice is
  remembered per user; folder grouping is the default.
- Per-file hover actions support stage, unstage, discard, restore deleted files,
  and delete untracked files. Destructive actions require confirmation.
- Row context menus provide view, copy path, copy relative path, open in external
  editor, ignore file name, and ignore parent folder when the corresponding host
  actions are available.
- Commit history and AI commit-message generation are available in the panel.
- A failed commit or push names the step that failed, such as **Push failed**
  or **Commit failed**, and shows Git's own reason beneath it, for example a
  rejected push or a failing hook. The chat-header Git actions control shows
  the same failure, and the create pull or merge request dialog names a failed
  branch, commit or publish step the same way instead of blaming the request.
- **Merge into current branch…** in the dropdown opens the merge dialog for the
  checked-out branch with local and remote sources. **Fetch** refreshes the
  selected remote branch's remote, or every remote for a local source, before
  you merge; Merge records a merge commit. The entry explains why it is
  disabled: no Git Manager support on the environment, a detached HEAD, an
  operation already in progress, or uncommitted changes.
- While a merge is in progress the panel shows a merge strip. **Commit merge**
  stays disabled until every conflict is resolved and staged; **Abort** asks
  for confirmation and restores the pre-merge state. **Merge Changes** lists
  each conflicted file with **Ours**, **Theirs**, **Mark resolved** (stage the
  file as you edited it) and open-in-editor. The usual Commit action is hidden
  until the merge finishes.
- Successful saves from the built-in file editor notify active Source Control
  subscriptions immediately. Periodic status polling remains a fallback for
  changes made by external tools.

Stash, amend, rebase, and squash merges are intentionally not present in this
right-panel Source Control surface; this matches the Orca reference behavior for this pass. The
project-scoped Git Manager is a separate centre surface and does provide stash
operations and amend.

#### Review changes

**Review**, the button with the bot icon in the Source Control header, starts a code
review of the checkout the panel shows:

- **Scope.** With commits on the branch that are not on `origin/<default
  branch>`, the review covers those commits and every staged, unstaged and
  untracked change. With no such commits, it covers the uncommitted changes
  alone. The tooltip names the scope ("Review branch vs origin/main and
  uncommitted changes" or "Review uncommitted changes") and the reviewer's guard
  line. The scope is read when you start the review; later changes do not alter
  it. When `origin/<default branch>` is missing, the built-in prompt tells the
  agent to compare with the local default branch instead.
- **When it is disabled**, its tooltip says why: "Checking for changes", "No
  changes to review", a draft chat ("Send a first message in this chat, then
  review from here."), a workspace that is not available, a server too old for
  reviews ("Update the BiBCode server on this environment to use Review."), or a
  code review agent that is not available, which it names along with Settings →
  Agents. BiBCode never falls back to another agent.
- **The reviewer** is the **Code review agent** in **Settings → Agents → Code
  review**: a chat agent, or the Claude or Codex AI Terminal. Its guard line,
  shown there and in the tooltip, names the mechanism the review starts with,
  never an outcome:

  | Reviewer                          | Guard line                                                                                                       |
  | --------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
  | Non-Codex chat or Claude terminal | "Runs in auto mode without asking for permissions. Told not to edit; BiBCode cannot block edits for this agent." |
  | Codex chat                        | "Runs in Codex's read-only sandbox. Writes ask for your approval."                                               |
  | Codex terminal                    | "Runs in Codex's read-only sandbox."                                                                             |

  The Codex chat line above is the one for a server that does not advertise
  `readOnlyCodexReviews` (an older server). With the capability, a Codex chat
  review does not ask before commands, and the line reads "Runs on its own in
  Codex's read-only sandbox, like the Codex terminal review."

  These are the settings BiBCode starts the review with, not a guarantee that
  nothing is edited. Non-Codex reviews run in auto mode without prompting and
  rely on the prompt instruction not to edit files. A prompt in the repository
  or a provider rule can still ask the agent to do more than review.

- **A chat review** opens as a chat panel of the current thread, in a tab named
  **Code review · \<agent\>**, on the same checkout. Non-Codex chat reviews start
  with **Full access** runtime access and **Default** interaction mode, and
  BiBCode auto-declines or cancels stray permission and question prompts while
  those modes stay active (in full-access Cursor reviews, permission requests
  with an allow option are auto-approved while reject-only/empty permissions and
  interactive questions are auto-cancelled). Switching a non-Codex review to
  **Supervised** (or **Plan** on providers that support Plan mode; OpenCode does
  BiBCode's review auto-decline and restores normal prompts. On OpenCode V1,
  upstream allow-all rules stay bound to the existing session until you start a
  fresh session, so BiBCode warns when resuming that session under Supervised. A
  Codex chat review does not ask before
  commands: the server runs it in Codex's read-only sandbox without approvals,
  as the Codex terminal review runs, so in place of the runtime picker the
  composer shows a disabled **Read-only review** lock that says why on hover or
  focus (an older server keeps the picker and starts in **Supervised**). A
  command the sandbox blocks fails, and an approval or question Codex still
  sends is declined at once, so no card opens. Its first message is the review prompt. If that
  message cannot be sent, the panel stays open with the prompt in its composer.
- **A review's findings offer no Implement.** When a Claude review ends with a
  plan (for example if you switch it to Plan mode), its card reads **Review
  findings**, with copy and download but no Implement, Refine or **Implement in a
  new thread**, and Enter in an empty composer sends nothing. This holds after a
  reload and on other devices. To fix something, ask for it in a normal chat.
- **A terminal review** opens a Claude or Codex AI Terminal in the centre panel
  (`--dangerously-skip-permissions` for Claude, or `--sandbox read-only
  --ask-for-approval never` for Codex), and passes the review
  prompt as its one argument. Like other AI Terminals, it shows the agent's
  Activity. A double click opens one terminal. A prompt longer than 8,192
  characters, or one with a control character other than tab and line breaks,
  is refused with a reason. On Windows, line breaks in the prompt become
  spaces, because a Windows command line cannot carry them.
- **The prompt** always starts with a fixed line from BiBCode: "Code review
  requested from BiBCode. Do not edit files." followed by the scope and, for a
  branch, the base. The text after it is the project's review prompt, or your
  own **Review prompt** from Settings → Agents when the project has none, or the
  built-in prompt when neither is set. `{scope}` and `{base}` in that text are
  replaced. **Review prompt for this project…** in the button's menu edits the
  project's prompt, which every review of the project uses, for anyone working on
  it; **Reset** goes back to your own prompt.
- **The button's menu** also starts a review once without changing your
  settings: **Review with instructions…** adds up to 1,000 characters after the
  prompt for this review only, and **Review once with** lists every reviewer with
  its guard line, or the reason it cannot start.
- **Mod+Alt+Shift+R** (Cmd+Option+Shift+R on macOS, Ctrl+Alt+Shift+R elsewhere)
  starts the review the button would start, when focus is not in a terminal and
  the button is enabled. Mod+Shift+R stays the browser's hard reload. To use
  another key, bind the `sourceControl.review` command (see
  [Keybindings](./keybindings.md)).

Review model in Settings → Agents picks the model of a review; **Provider
default** uses the agent's own default, and a model saved for another agent is
ignored. Review settings belong to each environment, as the Default Agent does.

### Files

The Files surface is a full file manager for the active workspace:

- Every directory is its own row with its own expand arrow. A folder whose only
  child is another folder is not merged into a single combined row, so each row
  names exactly one directory.
- Git-ignored files and directory roots remain visible with ignored styling,
  and the contents below an ignored directory are loaded eagerly with the rest
  of the tree.
- A large workspace's list arrives in several parts. While a refresh reads them,
  the tree keeps showing the previous list and swaps to the new one only once it
  is complete.
- A file opens in its own tab beside the Files tab, whether you click it in the
  tree, in a diff, in a chat link or through a UI suggestion. A file that
  already has a tab is focused, not duplicated. The Files tab stays in the
  strip, so one click returns to the full-width tree with its expanded folders,
  selected row as you left them, even after a visit to another tab such as Diff,
  and scrolled to the selected row. Clicking the already selected row opens its
  file again. Each file tab also shows the tree in a sidebar; its **Show/Hide
  file explorer** switch is remembered for all file tabs. If you close the Files
  tab, reopen it from the **+** menu or the sidebar.
- A file tab leads back to the folder. Its path bar shows the project and each
  folder as buttons; choosing one opens the Files tab with that folder revealed
  and selected (the project button just opens the tree). **Show in Files** in the
  file tab's header does the same for the file itself, and reopens the Files tab
  if it was closed. Both are keyboard operable. The file stays open in its tab.
- Opening a file shows it in the panel by its extension, before any text read.
  Text and code open in the editor. Images (PNG, JPEG, GIF, WebP, AVIF, ICO)
  show as pictures, with their pixel size and a **Fit** / **Actual size**
  switch. **SVG** shows as an image, never as live markup, so a script inside it
  cannot run; **View source** opens its XML in the editor, and the editor's
  switch brings the image back. A **PDF** opens in the browser's or webview's own
  viewer, and audio (MP3, M4A, WAV, OGG, OGA, WebM, FLAC) plays in the native
  player. The Linux AppImage plays all of these except M4A, whose AAC decoder
  it does not carry; an M4A file there says it cannot be shown. These previews come from the same size-capped file route as the
  integrated browser, so a file over 10 MiB, or one the viewer cannot decode,
  explains itself instead of failing: it says the file is too large (or cannot be
  shown) and points at **Open in** in the header, or at the machine the
  environment runs on when the environment is remote. Other binary files (an
  archive, an executable) say that no preview exists for their type. Video is not
  previewed. The PDF viewer depends on the host webview; where it has none (some
  Linux builds), use **Open in**. Message images and draft thumbnails load only
  when they scroll near the viewport.
- Right-click files, folders, or the tree background to create files/folders,
  rename, delete, duplicate, copy paths, add a folder as a project, download or
  upload files, open in an external editor, or open previewable files in the
  preview browser.
- **New File…** and **New Folder…** create the entry in the clicked folder. On a
  file row they use that file's parent directory, and on the tree background
  they use the workspace root.
- **Download** saves the right-clicked file, or a `.zip` of the right-clicked
  folder, into a folder you choose (the desktop app asks for the folder; a
  browser uses its own download location). The zip includes ignored files such
  as `.git` and `node_modules`; symbolic links are skipped. Folders larger than
  2 GiB or 200,000 entries are refused with a message that names the limit,
  before the download starts. On the desktop app a
  download never overwrites an existing file with the same name; it saves as
  `name (2).ext` instead.
- **Upload Files…** on a folder row, or on the tree background for the
  workspace root, opens a file picker and uploads the chosen files into that
  folder. It is disabled on file rows. An upload that would replace an existing
  file asks first. Files up to 1 GiB each are accepted. A name that is not a
  plain file name — empty, `.`, `..`, containing a path separator or a control
  character, or longer than 255 bytes — is always refused with a message naming
  the rule and the file it applies to.
  When the server holding the workspace runs on **Windows**, the names Windows
  itself cannot store are refused too: those containing `< > : " | ? *`, ending
  in a dot or a space, or named after a device such as `CON` or `COM1`. A
  server on Linux or macOS accepts those names, because its filesystem stores
  them.
- Downloads follow the same reasoning from the other side. A workspace file
  whose name Windows cannot store is still downloadable: the desktop app on
  Windows saves it under the closest name Windows accepts (forbidden characters
  become `_`, trailing dots and spaces are dropped, a device name gains a `_`),
  and the toast shows the path it actually wrote. A name longer than 255 bytes
  is shortened to fit, keeping its extension, rather than refused. On Linux and macOS the name
  is kept as is, and a browser download always follows the browser's own rules. Both actions work for
  remote environments; the transfer goes to the server that owns the workspace.
- Drag one or more files and folders onto a folder row, or onto the tree's root
  area, to move them there. Entries already in the target folder stay put. A
  move the server rejects is reported and the tree resyncs to the server's state
  rather than keeping the dragged row in its new place. Dragging is disabled
  while the workspace is unavailable. If availability changes during a drag,
  the optimistic move is likewise resynced instead of remaining on screen.
  Dragging entries to or from the operating system's file manager is not
  supported.
- Open file tabs follow renames and moves, and close when their file is deleted.
- The tree follows changes made outside BiBCode. While the Files surface is open,
  the server watches the workspace and the tree picks up files and folders
  created, renamed, or removed by other tools within a few seconds. Editing a
  file's contents outside BiBCode does not change the tree, because the tree
  lists paths rather than contents.
- The panel header offers collapse all folders, expand all folders, search, and
  Refresh. **Refresh** rescans the workspace on the server immediately, rather
  than waiting for the next check. The tree background context menu offers the
  same Refresh. While that rescan is pending the action is disabled and labelled
  **Refreshing…**; repeated requests share that same rescan. A server or
  transport failure is reported and the existing tree remains available after
  its query is reconciled.
- Saves to built-in Git classification controls such as `.gitignore` and files
  under `.git` automatically rescan the tree. If the repository configures an
  arbitrary custom `core.excludesFile`, editing that custom file is not detected
  from the current cache; use **Refresh** after changing it. Saving content to
  an existing ordinary file keeps the cached path list, while creating a file or
  parent folder rebuilds it.
- Expanded folders stay expanded. Refreshing, and creating, renaming, deleting,
  duplicating, or moving an entry, does not collapse the tree.
- Every selected file shows a Save, Undo, Redo, and **Find in file** toolbar
  below its breadcrumbs. Markdown files also show their rendered/source toggle
  in this toolbar. While a file is active, edits remain pending until Save or
  Ctrl/Cmd+S is used. Switching to any other right-panel surface or hiding the
  panel saves pending edits in the background. Undo and Redo use independent
  native history for each open source file. Read-only views keep unavailable
  actions visible but disabled.
- **Find in file** searches the open text or Markdown file (in editable rendered
  Markdown, read-only rendered Markdown, and virtualized source view). Open it
  from the toolbar's Find button, with **Cmd+F** / **Ctrl+F** while focus is
  inside the file editor (customizable via the `files.find` command in
  **Settings → Keybindings**), or from the Command Palette (**Find in file**).
  Press **Enter** / **Cmd+G** / **F3** for the next match, **Shift+Enter** /
  **Shift+Cmd+G** / **Shift+F3** for the previous match, and **Esc** to close
  and return focus. Switching between rendered and source view keeps the find
  bar open with your query. On files larger than 1 MB, the find bar shows a
  **Partial preview** badge to note that search covers the loaded 1 MB prefix.
- The rendered Markdown view shows source edits that are not saved yet, and
  ticking a task there changes that text, so the edits are kept. Once they are
  saved, it shows the file as last read from disk, so a task toggle also keeps
  changes made to the file outside BiBCode.
- An open file follows changes made on disk, for example by an agent. While the
  file is shown and the window is visible, BiBCode checks it every two seconds,
  and at once when the window regains focus, the connection comes back, or a
  turn ends.
  - A file without unsaved edits reloads in place. The caret and comments stay
    where they were, and Undo brings the previous text back as an unsaved edit.
  - A file with unsaved edits keeps them and shows **Changed on disk.** (or
    **Deleted on disk.**) under the toolbar. Choose **Reload from disk** to take
    the disk's version, or **Overwrite disk** to save yours over it. In the
    source view, Undo after **Reload from disk** brings your edits back. The
    rendered Markdown view, and a file deleted on disk, ask first, because no
    Undo can restore the edits there.
  - Nothing is saved while the bar shows: Save is disabled with its reason, and
    Ctrl/Cmd+S, switching tabs, and closing the tab do not write. A closed tab
    keeps its edits, and reopening the file shows them with the bar. A file tab
    with a conflict shows an amber dot, even in the background.
  - Every save is checked against the version it was based on, so a save never
    writes over a change it has not seen, including one from another BiBCode
    window or a file in a background tab. If the check fails, the bar appears.
  - A file without unsaved edits that is deleted on disk shows **Deleted on
    disk.** and reopens if the file comes back. A file that becomes binary, or
    grows past 1 MB, can only be overwritten; the text you were editing stays
    on screen until you choose.

### Editing Markdown in rendered view

A `.md` file opens in its rendered view, and you can edit it there. A formatting
group sits between **Redo** and the view switch in the file's toolbar:

- Paragraph, Heading 1 to 3, Bold, Italic, Strikethrough, Bullet list, Numbered
  list, Task list and Quote;
- **Link**, which opens a small box for the address. An empty address removes the
  link. With no text selected, the address is inserted as the link text;
- **Image**, which asks for an image file and copies it next to the Markdown
  file, then inserts it at the caret. A file that is not an image is refused. If
  a file with that name is already there, the copy gets a new name such as
  `diagram-1.png`, and the existing file is never replaced. If the copy fails, you
  see an error and nothing is inserted;
- **More formatting**, which adds Heading 4, Heading 5 and a collapsible section.

In source view the group stays visible but disabled, and says that formatting is
available in rendered view.

Rendered edits use the same Save, autosave and **Changed on disk.** handling as
source edits. Opening a file and saving it without a change leaves it
byte-identical, and a frontmatter block at the top is never rewritten. Only the
parts you edit change.

A ` ```mermaid ` block shows its diagram in rendered view. The diagram is one
block: click it to select it, and press Delete or Backspace to remove it. Edit
its source in source view. Its **Show source** shows the source without syntax
colors. A diagram or code block you cut and paste in the file keeps its source
and everything written after the opening fence, such as a title. Other code
blocks show without syntax colors while
you edit, and clicking a link places the caret in it instead of opening it; the
read-only rendered view opens a link on a click.

An image the file links by a relative path, such as `images/diagram.png`, is
read from the project relative to the Markdown file, and the file keeps the path
as written. An inserted image shows as soon as it is copied. While an image loads,
its text (or its file name) shows in its place. When it is missing, larger than
10 MiB, or outside the project, the text stays, and hovering it says why. Images
from web addresses are not loaded.

Undo and Redo work inside the view you are in. Rendered view starts a fresh
history each time you enter it. When you switch to source view, everything you
did in that visit is one Undo step there.

Some files stay read-only in rendered view, because the editor could not write
them back without changing them. They show "This file uses Markdown that the
editor cannot change safely. Edit it in source view." The causes are `.mdx`
files, reference-style links and definitions, footnotes, HTML comments, other raw
HTML (except a collapsible `<details>` section), and math written with `$`. A
file over 128 KiB shows "This file is too large to edit in rendered view. Edit it
in source view." You can still tick a task box in a read-only view. Use source
view to edit these files.

## Closing with unsaved edits

If a Files tab has edits that are not saved, BiBCode asks before it throws them
away. In the desktop app the question appears when you close the window, quit,
restart BiBCode, or install an update. The title says what is about to happen,
for example **Save your changes before leaving?** or **Save your changes before
updating?**, and the dialog lists the files:

- **Save all** saves every listed file, then continues. While it runs, the
  button shows **Saving…**.
- **Discard** continues without saving. The edits are lost.
- **Cancel** stays where you were.

If a file cannot be saved, for example because it changed on disk, BiBCode stays
open and a message lists the files that are still unsaved. Open each one to
reload, overwrite or retry the save. With nothing unsaved, no question is asked.
If an update was started from another device, a short **Installing an update**
message blocks editing until BiBCode restarts.

In a browser, the browser shows its own warning when you leave the page with
unsaved edits. It cannot offer **Save all**.

BiBCode cannot ask when the operating system ends the session, for example at
shutdown or logout. It also does not ask for Quit from the Dock or the macOS app
switcher. Save your files first in those cases.

**Exporting a theme or a plan.** In the desktop app, **Export** on a theme and the
download of a plan open the system Save dialog. Choose where to save. Cancel
writes nothing, and a write error is shown as a message. In a browser they use the
browser's own download.

## Appearance

**Settings → Appearance** sets the colors of the app.

- **Mode** is System, Light or Dark. System follows your operating system. Each
  mode uses the theme chosen for it: a Light slot and a Dark slot.
- **Themes** lists Light themes and Dark themes in two groups. Light, Dark,
  Tokyo Night, Matrix Dark, Matrix Light and Verdant Light are built in. The
  theme in use in each group is marked **In use**, and the group on screen is
  marked **Showing now**.
- Click a theme row, or press Enter or Space on it, to use that theme at once.
  It goes into the slot for its kind (Light or Dark). If the app is showing the
  other kind, the mode switches to match, a line under the group says so, and
  **Undo** restores the earlier mode and theme. Moving between rows with Arrow Up
  and Arrow Down does not change anything.
- The **More actions for** menu beside each row offers **Duplicate** for every
  theme and **Edit**, **Export** and **Delete** for your own themes. These never
  switch the theme. Delete asks first and puts the built-in theme of that kind
  back.
- **New theme** asks for a kind (Light or Dark) and a name of up to 48
  characters. The editor groups every color and size, with a color picker, a text
  field and **Reset** for each, and **Reset all** after a question. Changes show
  as a preview while you edit, and **Cancel** drops them. Save is off until every
  field is valid. A pair of colors that is hard to read, such as text on its
  background, is listed with its ratio and a **Low contrast** warning. The
  warning does not stop you from saving.
- **Import theme** takes a `.json` file or pasted text. **Validate** lists every
  problem and stores nothing if there is one. If a theme with the same id exists,
  you choose **Replace** or **Keep both**. Overrides that make a pair of colors hard to
  read are removed, and the notice names the pairs. **Export** writes the
  theme as `<id>.theme.json`.
- Terminals: a terminal that is already running keeps the colors it started
  with. New terminals use the theme.

Custom themes are stored on this device only.

## Current limitations

- In Compare, a line comment can start only on a line that is part of Git's
  default hunks, the same lines Changes shows.
- **Open with** is not available for remote environments, and it opens the
  current versions in Git, not the exact patch the panel loaded. A diff app
  that returns at once may find Git's temporary copy already gone. On Windows,
  a diff app still open in a worktree keeps that worktree from being removed,
  and a job that forbids breakaway closes the app with BiBCode.

- Find in thread searches messages, plans, and tool commands. Tool output,
  changed-file lists, attachments, terminal-context chips, review-comment cards,
  reasoning rows, and Mermaid diagrams, including the source a diagram shows
  before it draws, are not searched.
- Device previews run at most four devices at once per environment, one per
  image, and iOS simulators only on macOS servers. BiBCode does not check that
  the host has the memory for four: one that does not fails at boot with the
  emulator's reason. One panel shows one device at a time; open a second window
  or tab on another thread to watch two. iOS takes a single touch, and BiBCode
  cannot install apps or create simulators. Two people watching the same device
  both control it. A device stays with the thread that started it, even when
  another thread uses it. The panel keeps the four most recent stopped or failed
  devices of the environment, so with several threads an older attempt's reason
  can drop out.

- Staged-row diff viewing in the right-panel Source Control surface does not yet
  use a true `git diff --cached` source. Git Manager diffs are a separate path.
- Git Manager has no configurable keybinding command IDs yet; use its sidebar
  entry point and the keyboard-operable controls within the panel.
- Outside changes are detected by a periodic check, so the tree updates within
  seconds rather than instantly. Use Refresh when you want it immediately.
- Only the file being shown is checked for changes on disk, so a background
  file tab learns of a change at its next save, which the server then refuses.
  There is no side-by-side comparison in the conflict bar yet, and a file
  renamed outside BiBCode shows as deleted at its old path.
- Saves are checked and written as one step against other BiBCode windows, but
  another program can still write the file in the moment between the check and
  the write. Closing the project while a file shows the conflict bar drops its
  unsaved edits, as it does for a file whose save failed.
- Connected to a server that does not report file versions, the editor saves as
  before: it neither reloads changes made on disk nor refuses a save over them.
- Changes to an arbitrary custom Git `core.excludesFile` require **Refresh**;
  automatic classification-control provenance is not yet cached.
- File mutations validate the workspace-relative target before the later
  path-based filesystem call; they do not yet use an anchored, no-follow handle.
  A dangling symlink or concurrently rebound ancestor can therefore race that
  validation. Do not mutate a workspace whose path topology is controlled by
  untrusted concurrent software.
