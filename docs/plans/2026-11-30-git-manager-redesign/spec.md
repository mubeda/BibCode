# Git Manager Redesign and Missing Views (Superseding Selected Clauses of `git-manager-spec.md`)

Status: Approved 2026-11-30 (approved in chat by the user)
Size: full Mode: gated Type: feature
Source: https://github.com/mubeda/BibCode/issues/445

## Problem

BiBCode's Git Manager currently uses a dense three-segment toolbar plus separate action row across three tabs (`Changes`, `History`, `Tags`), shows only a flat commit list with at most one ref decoration per row, lacks commit search, branch-scope toggles, a persistent Branches sidebar, unified branch menus, Worktrees/Stash/Reflog tabs, diff split/wrap controls, and a multi-project overview (verified at commit `5985cd45d`). Users working across branches, worktrees, stashes, and multiple projects in the current environment must jump between panels or drop to the CLI for routine Git workflows.

### Formal Supersession of `docs/plans/git-manager/git-manager-spec.md`

Approval of this specification formally records five narrowly scoped supersessions of [docs/plans/git-manager/git-manager-spec.md](../git-manager/git-manager-spec.md):

1. **Supersedes §3.2 (lane commit graph exclusion only):** The Git Manager adds a multi-lane commit graph with themeable lane colors and ref pills. All other §3.2 exclusions remain in force (no GitHub sign-in/OAuth, no fork/upstream-remote management — note `set-upstream` is local branch tracking config, distinct from upstream-remote management — no repository lifecycle, no avatars or third-party asset fetches).
2. **Supersedes §2 Constraint 1's "no repository list" clause and Constraint 2 (Repo Overview view only):** A current-environment **Repo Overview** view may list existing BiBCode projects in the current environment and run guarded user-initiated batch Fetch/Pull/Push over checked rows. Constraint 1's repository-lifecycle ban (no add/create/clone/publish/delete repository), Constraint 2 for the project-scoped Git Manager itself, Constraint 3 (one manager per project), Constraint 4 (zero telemetry, zero background polling), Constraint 5 (provider-agnostic), and Constraint 6 (no unnecessary dependencies) remain in force.
3. **Supersedes §4's centre-route placement sentence only:** As already implemented (`_chat.project.$environmentId.$projectId.git.tsx:45-53`, `ChatView.tsx:8602-8608`), the `/project/.../git` route redirects into a host thread's right panel. The rest of §4 (state-only cache with no mounted hidden panels; LRU view-state cache, noting Phase 5 Repo Overview navigation may bump or preserve drafts cleanly) stays binding.
4. **Supersedes §5 (three-segment toolbar and single sync state machine):** Replaced by the redesigned single header row with branch pill, split Fetch/Pull/Push controls, compact environment chip, Phase 1-3 worktree selector, and unified operation runner.
5. **Supersedes §6.1's worktree creation/removal exclusion sentence only:** Git Manager adds New worktree, Worktree Lock/Unlock, adopted removal via `WorktreeRemovalDialog`, and guarded clean unadopted removal; §6-§7 occupancy guards, server-authored `GitManagerBlockedReason`, and `--force-with-lease` only remain binding.

## Goals

1. Every existing Git Manager action remains reachable across all six delivery phases with zero capability regression, verified by an automated parity check.
2. Users can inspect diverged branch topology, search full history by message/author/file/hash/ref, compare branches inline, and execute all branch, staging, diff, worktree, stash, and reflog actions from one cohesive Orca-inspired layout built from BiBCode's theme tokens.
3. Users can inspect and batch-sync projects in the current environment from Repo Overview on demand using local Git state only without any background polling or telemetry.
4. No excluded surface (repository selector, project name chip in header, MR/PR tab, Pipelines tab, CI/Pipelines pill, Settings tab, or language selector) is rendered in Git Manager, while the compact environment chip (local vs remote cue) is preserved in the header.

## Non-goals

- Adding a repository/project selector or displaying the selected project's name chip in the Git Manager header (the existing project name chip in `GitManagerToolbar.tsx:702-711` is removed per #445, while the compact environment chip at `:712-725` stays as the local/remote cue).
- Adding a **Pipelines** tab, **MR / PR** tab, or any **CI / Pipelines pill** anywhere in Git Manager or Repo Overview — Pipelines stays strictly in BiBCode's dedicated Pipelines surface, and Pull Requests stay in the Pull Requests surface (plus existing toggleable Pull Requests drawer parity).
- Adding a Git Manager **Settings** tab (git config / identity profiles) or **language selector** — explicitly excluded.
- Listing projects from other remote environments inside Repo Overview, or running `gh`/`glab` CLI lookups across projects when opening Repo Overview — Repo Overview reads local Git state in the current environment only.
- Copying source code from Orca's Git Control plugin (`orca-git-extension`, which carries no `LICENSE` file) — design style and layout only; all code is authored natively using BiBCode components and theme tokens.
- Adding arbitrary-branch or thread-less AI code review plumbing — Review with AI reuses the existing checked-out-branch/active-worktree review launcher and explains why when disabled elsewhere.
- Building a split-aware line/hunk staging selection model in Phase 3 — line/hunk staging remains Unified-mode only, and Split mode disables line/hunk staging with a clear hint.
- **Anti-goals (count as failure even if tests pass):**
  - Removing or hiding any existing Git Manager action before its replacement is live and tested (including worktree switching in Phases 1-3 and tag creation at HEAD).
  - Introducing background git remote polling, provider-CLI polling, avatar fetches, or third-party network calls (`gitManagerTelemetry` invariant).
  - Rendering any font size below `text-xs` (12px), alpha-reducing `text-muted-foreground`, or using em dashes in UI copy (`UI.md` and `textSizesBelowTextXs`).
  - Bypassing server-side worktree occupancy guards, `--force-with-lease`, or destructive reset/remove confirmations, or breaking `GitManagerBlockedCode` decoding on older clients.

## Users and scenarios

1. **As a developer navigating active branches**, I want a clean header row with compact environment cue, branch pill, split Fetch/Pull/Push counts, rounded tabs, and a collapsible Branches sidebar with one unified branch context menu, so that common branch and sync actions take one click without clutter.
2. **As a developer reading commit history**, I want a multi-lane commit graph with all ref pills, branch scope toggles (`This branch` / `All branches` / `HEAD`), full-history commit search, and inline three-dot branch comparison against default, so that I can trace merges and locate commits without leaving BiBCode.
3. **As a developer staging and reviewing changes**, I want AI commit message generation, Review with AI, and Unified/Split/Wrap + Open file controls inside the Git Manager Commit and diff views, so that Commit matches Source Control and DiffPanel ergonomics.
4. **As a developer managing worktrees, stashes, and history recovery**, I want dedicated Worktrees (with lock/unlock and guarded remove), Stash (inline form with Keep staged), Reflog (Branch here / Reset here), and post-Reflog multi-step undo + command search, so that advanced Git recovery stays safe and visual.
5. **As a developer working across several repositories in my current environment**, I want an on-demand Repo Overview with filter tiles, health bar, and guarded batch Fetch/Pull/Push, so that I can check repository state without background polling.

## Requirements

### MODIFIED (against `docs/plans/git-manager/git-manager-spec.md`)

### R1. Redesigned shell, header row, tab row, shared runner, and zero-loss action parity [Must]

The Git Manager SHALL render a single header row — compact environment chip (local/remote cue; removing the old project name chip), compact worktree selector during Phases 1-3 (retired once Phase 4's Worktrees tab "View here" ships), branch pill dropdown, labelled **Fetch**, **Pull**, and adaptive **Push** (adapting to **Publish** when no upstream exists and **Force push** with `--force-with-lease` when diverged, preserving the **Also push tags** option on every push/publish/force-push confirmation as today), **Stash** button (navigating cleanly to the Stash tab without mutating the working tree), **Refresh** button, **Undo** button (invoking existing `undoCommit` in Phases 1-5 and upgrading to reflog undo in Phase 6), **Repo Overview** button, and a header secondary/overflow **Show/Hide Pull Requests** toggle — omitting any project name chip, repository selector, or CI/Pipelines pill, alongside a rounded tab row (`Graph`, `Commit` with changed-file count badge, `Worktrees`, `Stash`, `Reflog`, `Tags` with an explicit **Create tag…** action), a collapsible left Branches sidebar (branch count, `+` create and delete actions, ahead/behind counts, optional `lastCommitAt` relative age from an additive optional ref field, and current-branch indicator), one shared operation runner + single `getRefs` consumer, and updated `gitManagerStore.ts` / `gitManagerTabTransition.ts` (exempting `tags`, `stash`, `reflog`, `worktrees`, and `overview` from auto-switching to `Graph`/`history` when the working tree becomes clean, and retiring dead `stashPaneOpen` state), while keeping every existing Git Manager action reachable at both sidebar and full-panel widths.

#### Scenario: Action parity preserved after Phase 1 and every later phase

- GIVEN a repository with branches, worktrees, uncommitted changes, stashes, tags, and pull requests
- WHEN the Git Manager renders after Phase 1 (and after every subsequent phase)
- THEN every action from the previous toolbar and action row (worktree switch via header selector in Phases 1-3 and Worktrees tab in Phases 4-6, branch create/checkout/rename/delete/delete-remote, fetch/pull/push/publish/force-push-with-lease/push-tags, tag create-at-HEAD via Tags tab/menus + delete/push, stash list/apply/pop/drop, Show/Hide Pull/Merge Requests toggle, Merge into, Merge, Rebase, commit/amend/undo/co-authors/options, hunk/line staging, partial discard, rewrite/conflict actions) is reachable, clicking header Stash switches to the Stash tab without mutating the working tree, clean-tree transitions do not eject users from `stash`/`reflog`/`worktrees`/`tags`/`overview`, and every text element is at least 12px (`text-xs`).

#### Scenario: Excluded controls never appear in Git Manager while environment chip stays

- GIVEN any connected project opened in Git Manager
- WHEN the header, tab bar, and menus render
- THEN the header retains the compact environment chip (local/remote cue) and MUST NOT render a repository selector, the selected project's name chip, an MR/PR tab, a Pipelines tab, any CI/Pipelines pill, a Settings tab, or a language selector.

### R2. Themeable Orca-inspired design tokens and custom-theme compatibility [Must]

The Git Manager SHALL implement its surface ladder, borders, rounded tabs, branch pill, count/status badges, ref pills, and 8-color graph lane palette through BiBCode's semantic CSS theme tokens (`background`, `muted`, `card`, `accent`, `border`, `panel-separator`, `foreground`, `muted-foreground`, `primary`, `success`, `warning`, `destructive`, plus 8 derived CSS lane variables `--git-lane-1` through `--git-lane-8`) with zero hardcoded hex colors in component styles and minimum font size 12px (`text-xs`, verified by per-view `textSizesBelowTextXs` assertions).

#### Scenario: Custom themes render Git Manager surfaces and lane palette cleanly

- GIVEN a user activates a custom dark or light theme
- WHEN Git Manager renders its tabs, pills, badges, and graph lanes
- THEN every surface, border, and lane color resolves from theme CSS variables without altering `ThemeFile` schema validation, panel edges use `panel-separator`, scrollable panes set `data-text-surface`, and `textSizesBelowTextXs` reports zero violations on every new view.

#### Scenario: No code copied from unlicensed reference plugin

- GIVEN the redesign matches Orca Git Control's visual layout and density
- WHEN the codebase is inspected
- THEN all components and styles are authored natively using BiBCode's existing `lucide-react` icons and UI primitives, and MUST NOT copy code from `orca-git-extension`.

### R3. Multi-lane commit graph, all ref pills, `pinnedTips` scope toggle, and dedicated server-side OR commit search [Must]

The Git Manager Graph tab SHALL render a deterministic multi-lane commit graph (adding `--date-order` / `--topo-order` in `git_manager_log_page` so lane layout is deterministic under clock skew; one themeable lane color per active lane, showing all local, remote, tag, and current-branch ref pills per commit row alongside subject, author, date, and short SHA), a segmented scope toggle defaulting to `This branch` (`This branch` tracking the selected branch + its upstream via existing `pinnedTips`, `HEAD` tracking checked-out HEAD via existing `pinnedTips`, and `All branches` using existing all-refs paging — requiring NO server capability so older servers retain full scope toggling and drag-rewrite!), and a separate capability-gated `gitManager.searchCommits` RPC (own cursor, capability flag, and `is_long_running` latency classification) performing an OR union across message, author, file path, hash, and ref — suppressing lane graphics while search filtering is active and disabling drag-and-drop history rewriting during search, in `All branches`, or whenever the selected scope includes non-HEAD commits (selected branch != HEAD or `This branch` includes upstream commits not on HEAD).

#### Scenario: Diverged branches render two lanes, all ref pills, and OR search matches

- GIVEN a repository with two diverged branches and a tag on one commit
- WHEN the user opens Graph (defaulting to `This branch`), switches scope to `All branches` and `HEAD`, and searches by message, author, short SHA, ref, and file path via `gitManager.searchCommits`
- THEN `All branches` reveals commits hidden by `This branch`, the unfiltered graph renders two deterministic lanes with current-branch and tag pills visible on the same row, each search query returns matching commits as a flat list with drag-and-drop rewrite disabled, drag-rewrite stays enabled only on pure `HEAD` history, and 100-commit paging and virtualized scrolling stay intact.

#### Scenario: Older server without `searchCommits` capability keeps scope toggles and disables search cleanly

- GIVEN a connected server that does not advertise the `commitSearch` capability flag
- WHEN the user opens the Graph tab
- THEN `This branch` / `All branches` / `HEAD` scopes still work via existing `pinnedTips` (keeping drag-rewrite intact on `HEAD`), while the commit search box is disabled with an explicit explanation ("Requires a newer BiBCode server") and MUST NOT send unknown fields to `gitManager.getCommits`.

### ADDED

### R4. Unified branch context menu, `set-upstream`, and inline three-dot Compare with default [Must]

The Git Manager SHALL expose one unified context menu on every branch in the Branches sidebar and branch dropdown containing Checkout, Merge into current, Rebase, New branch from here, New worktree (opening the worktree-creation dialog), Show history, Compare with default (backed by a capability-gated three-dot merge-base `default...branch` branch-compare RPC displaying ahead and behind commit lists plus branch-only file diff inline inside the Graph surface), Push, Set upstream (opening a picker/confirmation dialog to link an existing remote ref via `set-upstream` or confirm publishing over the network), Rename, Copy name, Delete (local or remote), Merge request (opening the existing create-PR dialog), and Review with AI (receiving explicit launcher and host-thread props into `GitManagerPanel` and enabled ONLY when code-review capability is true, the branch is checked out, AND the Git Manager selected worktree cwd matches the host thread's cwd — disabled with a clear explanation otherwise), with every guarded action running through server occupancy and safety guards and displaying verbatim server block reasons when blocked.

#### Scenario: Compare with default opens inline in Graph tab and Set upstream tracks remote ref

- GIVEN a feature branch diverged from the repository's default branch
- WHEN the user chooses Compare with default from the branch context menu, or chooses Set upstream and selects an existing remote branch in the picker dialog
- THEN Compare with default displays ahead/behind commit counts and lists plus the three-dot `default...branch` file diff inline inside the Graph surface without leaving Git Manager, and Set upstream updates the branch's upstream tracking ref cleanly (or confirms before running a network publish).

#### Scenario: Guarded branch actions and cwd-mismatched Review with AI behave safely

- GIVEN a branch checked out in another worktree, or a Git Manager worktree cwd that differs from the host thread's cwd when inspecting Review with AI
- WHEN the user invokes Rename, Delete, Checkout, or Review with AI from the unified branch menu
- THEN guarded mutations run through existing server guards and surface verbatim server block reasons (or redirect checkout to the occupying worktree), Review with AI is disabled with an explicit explanation naming the mismatch or missing thread/capability, and NO safety guard is bypassed.

### R5. Commit tab AI message, Review with AI, and Diff viewer Unified/Split/Wrap + Open file [Must]

The Git Manager SHALL integrate AI commit-message generation (reusing the shared commit draft) and Review with AI (using the new `GitManagerPanel` launcher/thread props, disabled with an explicit reason when the panel worktree cwd differs from the host thread cwd, when standalone without a thread, or when the server lacks code-review capability) in the Commit tab, and SHALL provide a Unified, Split, Wrap, and Open file toolbar in every Git Manager diff pane (Commit, Graph commit detail, Compare with default diff, and Stash diff) — keeping file, hunk, and line staging intact in **Unified** mode, disabling line and hunk staging in **Split** mode with an explicit hint ("Switch to Unified view to stage lines or hunks"), and preserving the diff size ladder in all modes.

#### Scenario: Commit tab generates AI message, toggles Split + Wrap with explicit staging hint, and opens file

- GIVEN staged or unstaged changes in the Commit tab
- WHEN the user clicks AI message, switches the diff pane from Unified to Split and Wrap, and clicks Open file on a changed file
- THEN the generated message populates the shared commit draft box, line/hunk staging works in Unified mode and shows the explicit "Switch to Unified view to stage lines or hunks" disabled hint in Split mode, Wrap toggles cleanly, and Open file opens the file in the right panel (or preferred editor when standalone).

#### Scenario: Diff size ladder stays enforced in Split and Wrap modes

- GIVEN a file diff exceeding 70 MB (`unrenderable`) or 4.4 MB (`large-text` gated behind Show diff anyway)
- WHEN the user toggles Split or Wrap in the Git Manager diff pane
- THEN the size ladder interstitial remains enforced and MUST NOT eagerly parse or highlight oversized diffs.

### R6. Worktrees tab with joined cards, Lock/Unlock RPCs, and audited guarded removal [Must]

The Git Manager Worktrees tab SHALL join `GitManagerWorktreeEntry` (`prunable`, `locked`, `lockReason`) with worktree catalog descriptors (adoption, `adoptedThreadId`) to display every repository worktree as a card with **Open** (opening the adopted BiBCode thread for adopted worktrees, or opening the directory in the user's preferred editor for unadopted worktrees), **View here** (scoping Git Manager to that worktree), and an overflow menu containing **Lock / Unlock** (backed by capability-gated server lock and unlock operations), **Copy path**, and **Remove** (reusing the existing `WorktreeRemovalDialog` for adopted worktrees, and a dedicated capability-gated unary `worktree.removeUnadopted` RPC classified in `is_long_running` for clean unlocked unadopted worktrees that runs check-then-remove without `--force` under the project mutation lock, quiesces Git Manager's signal subscription on that path, refuses dirty, locked, or prunable unadopted worktrees with explicit guidance without breaking `GitManagerBlockedCode` on older clients, and records EVERY outcome — success and every refusal with kebab-case reason and new `mode` — via `worktree_audit::record_removal_outcome`).

#### Scenario: Lock, unlock, Open, View here, and audited removal behave safely

- GIVEN a repository with an adopted worktree and a clean unlocked unadopted secondary worktree
- WHEN the user locks and unlocks a worktree via the card overflow menu, clicks Open or View here, and removes either worktree
- THEN lock/unlock updates the worktree's locked badge and optional lock reason via server git commands, Open navigates to the adopted thread or launches the preferred editor for unadopted worktrees, View here switches the active Git Manager worktree scope, adopted removal runs through `WorktreeRemovalDialog`, and clean unadopted removal quiesces signals, runs under the project mutation lock without `--force`, succeeds, and records its outcome via `worktree_audit::record_removal_outcome`.

#### Scenario: Main checkout and dirty, locked, or prunable unadopted worktrees are refused and audited

- GIVEN the repository's main checkout, or a dirty, locked, or prunable unadopted worktree
- WHEN the user opens its card overflow menu or attempts removal
- THEN Remove is disabled on the main checkout with a reason, unadopted dirty, locked, or prunable worktrees are refused with explicit guidance (clean changes, unlock first, or prune manually) without deleting data, and every refusal outcome is recorded via `worktree_audit::record_removal_outcome`.

### R7. Dedicated Stash tab with inline creation form and capability-gated `Keep staged` [Must]

The Git Manager Stash tab SHALL provide an inline stash creation form (required non-empty message input, `Include untracked` checkbox, and capability-gated `Keep staged` / `--keep-index` checkbox — strictly capability-gated because the operation enum lacks `deny_unknown_fields`) alongside the full stash list, per-entry diff viewer, and existing Apply, Pop, and Drop actions, while keeping the user on the Stash tab after creating a stash cleans the working tree.

#### Scenario: Creating a stash with Keep staged preserves index and stays on Stash tab

- GIVEN a repository with both staged and unstaged changes
- WHEN the user enters a non-empty message, checks Keep staged, and submits the inline stash form
- THEN the server creates the stash preserving the index, the UI stays on the Stash tab (never auto-ejecting to Graph/History), the new stash appears at the top of the Stash tab list with its diff inspectable, and the previously staged changes remain in the Git index.

#### Scenario: Older server without keep-staged capability disables only Keep staged

- GIVEN a connected server that does not advertise the stash keep-index capability
- WHEN the user opens the Stash tab
- THEN the Keep staged checkbox is disabled with an explanation and MUST NOT send `keepIndex` to an older server, while standard stash creation, apply, pop, and drop continue working.

### R8. Dedicated Reflog tab with `Branch here` and guarded `Reset here` [Must]

The Git Manager Reflog tab SHALL display bounded repository reflog entries (up to 200 entries per read) from a capability-gated server reflog read (each showing short SHA, normalized operation type pill such as commit, checkout, merge, rebase, reset, or pull, and message) with **Branch here** (opening the branch-create flow at that SHA) and **Reset here** (routing through `GitManagerResetDialog` extended with explicit dirty-working-tree and pushed-history warnings/guards since `git reset` currently checks only in-progress/lock state), while keeping the user on the Reflog tab if a reset cleans the working tree.

#### Scenario: Reflog lists recent entries and Reset here enforces dirty/pushed warnings

- GIVEN a repository with recent commits, checkouts, and a reset recorded in its reflog
- WHEN the user opens the Reflog tab and selects Branch here or Reset here on an entry
- THEN each entry displays its short SHA, type pill, and message, Branch here creates a branch at that commit, and Reset here opens the reset confirmation dialog (`soft`/`mixed`/`hard`) with explicit dirty-tree and pushed-history warnings and enforces server guards.

#### Scenario: Reflog respects output caps and never leaks outside the active repository

- GIVEN a repository with thousands of reflog entries
- WHEN the server reads the repository reflog
- THEN the server bounds returned entries (max 200) and subprocess output per existing git subprocess limits, reads only the target repository's reflog without acquiring `index.lock`, and MUST NOT run an unbounded reflog read.

### R9. Current-environment Repo Overview with per-project local-Git read, filter tiles, health bar, and serialized-sign-in batch sync [Must]

The Git Manager Repo Overview view SHALL render inside the active Git Manager surface, SHALL list every BiBCode project in the **current environment only**, SHALL load each project's local Git state via a capability-gated bounded per-project unary RPC (fanned out at most 4 projects concurrently by the client, enforcing per-project path admission, avoiding a single multi-project unary that trips `rpc.slow`/`rpc.hang`, with zero `gh`/`glab` CLI lookups and zero background polling — reading only on opening Repo Overview or explicit refresh), SHALL partition project health into `needs fixing` (conflicts, in-progress merge/rebase/cherry-pick, missing repo, or error), `something to do` (dirty working tree, behind upstream, ahead/unpushed, or detached HEAD), and `clean` (clean and up to date, with `need attention` = `needs fixing` + `something to do`), SHALL render 5 interactive filter stat tiles (`projects`, `need attention`, `with changes`, `to pull`, `to push`) plus a 3-segment health bar, SHALL render each project row with project name, on-demand guarded-checkout branch dropdown (fetching that row's refs on dropdown open and reusing the dirty-switch confirmation dialog), status/changed count, latest tag pill, **Open** (navigating to that project's Git Manager without losing active commit drafts needlessly), and overflow menu (with NO CI/Pipelines pill), SHALL provide a Pull Requests link to the existing Pull Requests surface, and SHALL run guarded batch **Fetch**, **Pull**, and **Push** over ticked rows only through a dedicated multi-project batch runner (bounded to at most 4 concurrent projects, serializing credential sign-in prompts so concurrent projects never collide on the server's single sign-in slot, and reporting an explicit reason for every skipped row).

#### Scenario: Filter tiles count accurately, filter rows, and batch Fetch/Push runs safely on ticked rows only

- GIVEN a current environment with three projects (one clean, one with uncommitted changes, one behind its upstream)
- WHEN the user opens Repo Overview, clicks each stat tile, ticks two projects, and clicks batch Fetch (or batch Push needing credentials)
- THEN per-project overview reads fan out at most 4 at a time, the stat tiles display `3` projects / `2` need attention / `1` with changes / `1` to pull / `0` to push accurately, clicking a tile filters the list to matching rows, batch sync runs only on the two ticked projects (serializing any sign-in prompts without "Another sign-in is open" collisions and showing skip reasons for dirty/detached/no-upstream rows), clicking Open navigates to that project's Git Manager, and zero `gh`/`glab` CLI commands are invoked.

#### Scenario: Closed Repo Overview triggers zero git or network reads

- GIVEN the user has not opened Repo Overview (or has closed it)
- WHEN the user works in Git Manager or chat panels
- THEN Repo Overview MUST NOT issue any status reads, git fetches, or background polling timers (verified in `gitManagerTelemetry.test.tsx`).

### R10. Post-Reflog multi-step undo (preserving `undoCommit` draft restoration) and Git Manager command search [Should]

WHERE the Reflog capability is available, the Git Manager SHALL upgrade the header **Undo** button to a multi-step undo flow for recent local commit, reset, merge, and rebase actions (derived from repository reflog entries, preserving existing `gitManager.undoCommit` behavior — mixed reset restoring summary, description, and co-authors into the commit draft and refusing tagged commits — when undoing a local unpushed HEAD commit, refusing unsafe dirty conflicts, and requiring an explicit extra confirmation warning before rewinding already-pushed history) and SHALL provide a keyboard-accessible command search box filtering reachable Git Manager actions for the active repository.

#### Scenario: Multi-step undo preserves draft restoration for local commits and restores prior HEAD for reset/merge

- GIVEN a user either (a) just created a local unpushed commit or (b) completed a local reset or merge recorded at `HEAD@{1}` in a clean working tree
- WHEN the user opens Undo from the header, reviews the target entry, and confirms
- THEN undoing the local commit routes through `undoCommit` and restores its message/co-authors into the commit draft, while undoing a reset/merge restores HEAD through the guarded reset path and leaves refs/graph/commit state consistent.

#### Scenario: Already-pushed history requires explicit extra confirmation and command search respects disabled reasons

- GIVEN a repository whose target reflog entry rewinds commits already pushed to its upstream, or a repository in detached HEAD / in-progress rebase state
- WHEN the user selects that entry in Undo, or searches for a blocked action in command search
- THEN Undo blocks the rewind until the user explicitly confirms the pushed-history warning, and command search displays blocked actions with their disabled reasons and MUST NOT execute blocked or excluded actions.

## Constraints and assumptions

- Formal supersessions of [docs/plans/git-manager/git-manager-spec.md](../git-manager/git-manager-spec.md) are enumerated in the top-level **Formal Supersession** section above (superseding §3.2 lane graph only, §2 Constraint 1's "no repository list" clause & Constraint 2 for Repo Overview only, §4 centre-route sentence only, §5 toolbar/sync machine, and §6.1 worktree creation/removal exclusion only); all other constraints remain binding.
- `UI.md` rules bind every view: minimum font size `text-xs` (12px, enforced by per-view `textSizesBelowTextXs` tests), no alpha reduction on `text-muted-foreground`, no em dashes (`bibcode/no-em-dash-copy`), `panel-separator` on panel edges and toolbars, `data-text-surface` on scrollable reading surfaces.
- `GitManagerBlockedCode` (`packages/contracts/src/gitManager.ts:9-19`) is a closed 9-literal union decoded by older clients on both ref entries and `failed` events; NEVER emit new `GitManagerBlockedCode` literals to older clients. New refusal reasons (locked/dirty/prunable unadopted removal, pushed-history reset) use typed `operation_error` codes or capability-gated fields.
- Full RPC registration surface for every new server RPC (`gitManager.searchCommits`, `gitManager.compareBranch`, `set-upstream`, `worktree-lock`/`unlock`, `worktree.removeUnadopted`, `stash --keep-index`, `gitManager.getReflog`, `gitManager.getProjectOverview`):
  - `apps/server/src/auth/scope.rs` and `apps/server/src/rpc/methods.rs`
  - `apps/server/src/rpc/session.rs` wrappers and `apps/server/src/diagnostics/profiler/latency.rs` (`is_long_running` for `searchCommits`, `worktree.removeUnadopted`, and any remote/slow unary)
  - `packages/contracts/src/rpc.ts`, `packages/contracts/src/gitManager.ts`, and `rpc-wire` fixtures
  - `apps/server/src/git/manager/guards.rs` (and its exact-set test) and `apps/server/src/git/manager/operations.rs` allowlist
  - Default-false capability flags across every descriptor producer (`apps/server/src/production/control.rs`, `apps/server/src/lifecycle.rs`, `apps/server/src/http.rs`, `docs/architecture/remote.md`)
  - `apps/server/src/diagnostics/profiler/worktree_audit.rs` + `docs/skills/bibcode-profiler/references/` + `docs/architecture/overview.md#profiler`
  - `docs/testing/` runbook review per `AGENTS.md` (required because unadopted worktree removal adds a removal path).
- `GitManagerRefEntry` adds an optional `lastCommitAt` timestamp (omitted by older servers) so the Branches sidebar renders relative age when available.
- Reflog default limit is 200 entries per read with bounded subprocess output; Repo Overview per-project reads and batch sync concurrency are bounded to at most 4 projects at a time with serialized credential sign-in queueing.
- `Set upstream` opens a picker/confirmation dialog letting the user pick an existing remote tracking ref (`git branch --set-upstream-to`) or confirm publishing over the network (`publish-branch` with `GitSignInPrompt`).
- The 8 graph lane colors are defined as derived CSS variables (`--git-lane-1` through `--git-lane-8`) in theme stylesheets rather than expanding `ThemeFile`'s strict `UI_COLOR_TOKENS` schema.
- Phase delivery order follows `#445`:
  - **Phase 1:** Shared operation runner, single `getRefs` consumer, tab/store migration + `gitManagerTabTransition` exemptions, redesigned shell/style + environment chip + Phase 1-3 worktree selector + Tags tab Create tag + Branches sidebar (`lastCommitAt`).
  - **Phase 2:** Deterministic `--date-order`/`--topo-order` lane graph + all ref pills + `pinnedTips` scope toggle (no capability required) + dedicated `gitManager.searchCommits` RPC.
  - **Phase 3:** Unified branch menu, `set-upstream`, inline 3-dot `Compare with default`, `GitManagerPanel` AI/Review props + cwd guard, Unified/Split/Wrap/Open file diff toolbar (Unified-only line/hunk staging with Split hint).
  - **Phase 4:** Worktrees tab (joined cards, Lock/Unlock, audited `worktree.removeUnadopted`, retire header worktree selector), Stash tab (inline form + capability-gated `Keep staged`), Reflog tab (max 200, Branch here, guarded Reset here).
  - **Phase 5:** Current-environment Repo Overview (per-project unary read fanned out max 4, on-demand branch dropdown, filter tiles, health bar, batch runner with serialized sign-in queueing).
  - **Phase 6:** Multi-step reflog undo (preserving `undoCommit` draft restoration + pushed-history confirmation) + command search.

## Decisions

D1. Formally supersede `git-manager-spec.md` §3.2 (lane graph only), §2 Constraint 1's "no repository list" clause & Constraint 2 (current-environment Repo Overview only), §4's centre-route sentence only, §5 (toolbar/sync machine), and §6.1's worktree creation/removal exclusion only, while keeping all other §2-§9 constraints binding.
Alternatives considered: leaving §4/§5/§6.1 unaddressed (contradicts spec requirements).
Decided by: user + codebase review fix. Source: issue #445 Decisions 1-2, Phase 3 confirmation, and Claude Fable 5.2 review 2026-11-30.

D2. Exclude Pipelines completely from Git Manager UI changes (no Pipelines tab, no CI/Pipelines pill anywhere). Remove the header project name chip per #445 while keeping the compact environment chip (local/remote cue), keeping the compact worktree selector in Phases 1-3 until Phase 4's Worktrees tab ships, placing Create tag in the Tags tab/menus, preserving `Also push tags` on every push confirmation, and preserving `Show/Hide Pull Requests` in the header secondary/overflow control.
Alternatives considered: removing both project and environment chips (loses local/remote cue); dropping worktree selector in Phase 1 (breaks Phases 1-3 action parity).
Decided by: user. Source: issue #445 Decisions 3-5, interview 2026-11-30 #445 Q4, Review Q4, and Claude Fable 5.2 review decision 2026-11-30 Q2.

D3. Scope Repo Overview to projects in the current environment only, rendered inside the active Git Manager surface and backed by a capability-gated per-project local-Git unary RPC fanned out at most 4 concurrent projects (avoiding `rpc.slow`/`rpc.hang` and enforcing per-project path admission, zero `gh`/`glab` calls, zero background polling), with on-demand row refs for guarded branch-dropdown checkout and a dedicated batch runner that serializes credential sign-in prompts.
Alternatives considered: one giant multi-project unary RPC (trips 1 s `rpc.slow` / 10 s `rpc.hang`); unserialized parallel pushes (collides on the server's single sign-in slot).
Decided by: user + codebase review fix. Source: interview 2026-11-30 #445 Q1, Review Q1, and Claude Fable 5.2 review 2026-11-30.

D4. Support adopted worktrees via `WorktreeRemovalDialog` and clean unlocked unadopted worktrees via dedicated `worktree.removeUnadopted` (`is_long_running`, check-then-remove without `--force` under project mutation lock, quiescing panel signals, recording every success and refusal outcome via `worktree_audit::record_removal_outcome`); add `worktree-lock`/`unlock`; join `GitManagerWorktreeEntry` with catalog descriptors; pass explicit AI review/thread props into `GitManagerPanel` and disable Review with AI when panel cwd != host thread cwd.
Alternatives considered: recording only success in `worktree_audit` (violates `AGENTS.md`); running review on host thread cwd while viewing a different worktree.
Decided by: user + codebase review fix. Source: interview 2026-11-30 #445 Q2, Review Q3, and Claude Fable 5.2 review 2026-11-30.

D5. Implement `This branch` (default) and `HEAD` graph scopes via existing `pinnedTips` (no server capability needed; add `--date-order`/`--topo-order`; disable drag-rewrite on non-HEAD scopes too), put OR-union commit search in a dedicated capability-gated `gitManager.searchCommits` RPC (`is_long_running`, own cursor), and add capability-gated `set-upstream` and three-dot `default...branch` `compareBranch`.
Alternatives considered: putting `query` on `gitManager.getCommits` (old servers without `deny_unknown_fields` silently return unfiltered history as matches; pollutes latency class).
Decided by: user + codebase review fix. Source: interview 2026-11-30 #445 Q3, Review Q2, and Claude Fable 5.2 review 2026-11-30.

D6. Keep file/hunk/line staging in **Unified** diff mode and disable line/hunk staging in **Split** mode with an explicit hint (`"Switch to Unified view to stage lines or hunks"`), preserving the diff size ladder in all modes.
Alternatives considered: building a split-aware line-staging selection model in Phase 3 (high complexity/risk against unified-indexed `gitManagerHunkModel.ts`).
Decided by: user. Source: Claude Fable 5.2 review decision 2026-11-30 Q3.

D7. Adapt header **Push** into **Publish** / **Force push** (preserving `Also push tags` on all push confirmations); make header **Stash** switch safely to the Stash tab; exempt `tags`/`stash`/`reflog`/`worktrees`/`overview` from clean-tree auto-switch to History; wire header **Undo** to `undoCommit` in Phases 1-5 and preserve `undoCommit` draft restoration for local commits inside Phase 6 multi-step reflog undo while adding explicit dirty/pushed reset guards.
Alternatives considered: letting clean-tree transition eject users after stashing/resetting; breaking commit-draft restoration in Phase 6.
Decided by: user + codebase review fix. Source: interview 2026-11-30 #445 Review Q4 and Claude Fable 5.2 review 2026-11-30.

D8. Specify and plan all 6 phases in one unified specification and plan folder (`docs/plans/2026-11-30-git-manager-redesign/`) with derived CSS lane tokens (`--git-lane-1`..`--git-lane-8`), 200-entry reflog cap, 4-project overview/batch concurrency, and per-phase action-parity regression tests.
Alternatives considered: splitting into two sequential specs or expanding strict `ThemeFile` schema keys.
Decided by: user + agent's call. Source: interview 2026-11-30 #445 Phase 3 confirmation.

D9. Keep Pipelines and CI status pills excluded from Git Manager and Repo Overview (affirming D2, Goal 4, and Non-goals; superseding #445 Decision 4's CI status pill acceptance line). Pipelines remain strictly in BiBCode's dedicated Pipelines surface, matching `GitManagerRepoOverviewView.test.tsx`'s assertion that no CI or Pipelines pill is rendered in Repo Overview.
Alternatives considered: amending D2/Goal 4/R9 to add a branch CI status pill in Git Manager and Repo Overview.
Decided by: Claude Opus 5.5 architectural approval (per user delegation). Source: issue #489, 2026-12-06.

## Risks

- **Accidental loss of an existing Git Manager action during shell/menu reorganization** -> Mitigated by keeping header worktree selector in Phases 1-3, placing Create tag in Tags tab/menus, preserving `Also push tags`, and running an automated action-parity test after every phase (R1).
- **Clean-tree tab transition ejecting users from Stash/Reflog/Worktrees/Overview** -> Mitigated by updating `gitManagerTabTransition.ts`, `gitManagerStore.ts`, and `GitManagerPanel.tsx` tab whitelist in Phase 1 (R1, R7-R8).
- **Breaking older clients on `GitManagerBlockedCode` or silent unknown-field drops on older servers** -> Mitigated by never emitting new `GitManagerBlockedCode` literals to older clients, putting OR search in a dedicated `gitManager.searchCommits` RPC, and capability-gating `keepIndex` and all new RPCs (R3, R6-R7).
- **Worktree removal safety gap or missing profiler/runbook coverage** -> Mitigated by routing adopted worktrees through `WorktreeRemovalDialog`, running `worktree.removeUnadopted` under mutation lock without `--force`, quiescing signals, recording every success/refusal via `worktree_audit::record_removal_outcome`, and reviewing `docs/testing/` runbooks (R6).
- **Concurrent Repo Overview reads tripping `rpc.slow` or batch pushes colliding on the single sign-in slot** -> Mitigated by per-project unary reads fanned out max 4 concurrent and serialized credential sign-in queueing in the batch runner (R9).
- **Telemetry test regressions (`gitManagerTelemetry.test.tsx`)** -> Mitigated by gating every new read behind active tab/view visibility (optional-call pattern) and extending telemetry tests to cover Repo Overview and Reflog (R9).
- **License contamination from reference plugin** -> Mitigated by zero copied code from `orca-git-extension` (visual layout/style inspiration only, R2).

## Verification

- **R1-R2 (Shell, parity, theme tokens, exclusions, transitions):** Automated action-parity test after Phase 1 and every later phase (covering Phase 1-3 header worktree switch, Tags Create tag, `Also push tags` on all pushes, Show/Hide Pull Requests, non-mutating header Stash, Phase 1-5 Undo, environment chip kept, project name chip and all excluded controls absent); `gitManagerTabTransition` tests for `stash`/`reflog`/`worktrees`/`overview` exemptions; per-view `textSizesBelowTextXs`, `vp check` (`bibcode/no-em-dash-copy`), and updated `gitManagerTelemetry.test.tsx`.
- **R3 (Lane graph, ref pills, `pinnedTips` scopes, `gitManager.searchCommits`):** Rust server tests for `--date-order`/`--topo-order` deterministic `getCommits` and dedicated `gitManager.searchCommits` (OR union across message/author/file/hash/ref, cursor paging, `is_long_running`); web tests with a two-diverged-branch + tag fixture verifying default `This branch`, `All branches` + `HEAD` via `pinnedTips` without server capability, two lanes, multiple ref pills on one row, drag-rewrite disabled on search / `All branches` / non-HEAD commits, and older-server capability degradation on search only.
- **R4-R5 (Unified branch menu, Set upstream, inline 3-dot Compare with default, Commit AI/Review, Diff toolbar):** Rust server tests for `set-upstream`, three-dot `compareBranch` (`default...branch`), and occupancy/safety guards; web tests for every branch context menu item, Set upstream picker/confirmation, inline Compare with default, Commit tab AI commit message + Review with AI (including disabled reason when panel cwd != host thread cwd), and Unified/Split/Wrap + Open file across all diff panes (verifying staging works in Unified, shows explicit disabled hint in Split, and preserves the size ladder).
- **R6-R8 (Worktrees, Stash, Reflog):** Rust server tests for `worktree-lock`, `worktree-unlock`, `worktree.removeUnadopted` (under mutation lock, without `--force`, refusing dirty/locked/prunable cleanly without breaking `GitManagerBlockedCode`, recording EVERY success and refusal via `worktree_audit::record_removal_outcome`), `stash` `--keep-index` leaving the index intact, and bounded `getReflog` (max 200); web tests for Worktrees joined cards, inline Stash form (staying on Stash tab), and Reflog Branch here / Reset here with dirty/pushed warnings.
- **R9 (Current-environment Repo Overview):** Rust server tests for per-project local-Git overview read (zero `gh`/`glab` calls, per-project path admission); web tests with a 3-project current-environment fixture verifying 3/2/1/1/0 tile counts, health-bar partition, tile filtering, on-demand row branch dropdown with dirty-switch guard, ticked-only batch Fetch/Push with serialized sign-in queueing and skip reasons, Open navigation, Pull Requests link, zero CI/Pipelines pills, and zero requests while Repo Overview is closed.
- **R10 (Multi-step undo & command search):** Rust + web tests confirming local commit undo preserves `undoCommit` draft restoration, reflog reset/merge undo enforces dirty/pushed confirmations, and command search respects disabled reasons.
- **Repo gates:** `cargo fmt --all --check`, `cargo clippy -- -D warnings`, Rust server tests (including `guards.rs` exact-set test and `rpc-wire` fixtures), `vp check`, `vp run typecheck`, web `components/gitManager` tests, `docs/skills/bibcode-profiler/references/` + `docs/testing/` runbook review, and `UI.md` + `vercel-react-best-practices` reviews.
- **Uncovered input classes:** Unborn repository (no commits yet) renders empty Graph, Reflog, and Tags states cleanly while keeping Commit/Stash/Branches usable; detached HEAD disables branch-specific actions with explicit reasons; repositories with zero remotes disable Fetch/Pull/Push/Set-upstream cleanly with explanations.

## Appendix: interview record

- 2026-11-30 Evidence: `docs/plans/git-manager/git-manager-spec.md`, `apps/web/src/components/gitManager/*`, `apps/web/src/gitManagerStore.ts`, `packages/contracts/src/gitManager.ts`, `apps/server/src/production/git_manager_rpc.rs`, `apps/server/src/git/manager/graph.rs`, `apps/server/src/git/manager/operations.rs`, `apps/server/src/git/manager/guards.rs`, `apps/server/src/git/repository.rs`, `apps/server/src/diagnostics/profiler/worktree_audit.rs`, `apps/server/src/diagnostics/profiler/latency.rs`, `apps/web/src/components/ChatView.tsx`, `packages/contracts/src/theme.ts` / Decision: Confirmed all current seams and Claude Fable 5.2 findings.
- 2026-11-30 Q (initial + independent read): All #445 scope, Repo Overview, Worktrees, Branch menu, Compare, Search, Header, and Pipelines exclusion decisions settled; see Decisions D1-D8.
- 2026-11-30 Q (Claude Fable 5.2 review): Drop project name chip while keeping compact environment chip in header (Q2), keep line/hunk staging in Unified mode and disable with explicit hint in Split mode (Q3), and fold all verified technical fixes (supersede §4/§5/§6.1/Constraint 1 explicitly, keep worktree selector in Phases 1-3 + Tags Create tag, `pinnedTips` scopes + dedicated `gitManager.searchCommits`, `GitManagerPanel` review/cwd props, `gitManagerTabTransition` exemptions, `GitManagerBlockedCode` compatibility, `worktree.removeUnadopted` audit on every outcome + runbook review, per-project Repo Overview RPC + serialized sign-in batch runner, `undoCommit` draft parity + dirty/pushed reset guards, full RPC registration surface)? / Recommended: Yes / Decision: Accepted.
