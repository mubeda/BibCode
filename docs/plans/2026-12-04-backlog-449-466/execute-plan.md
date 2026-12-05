# Execute plan: Backlog #449–#456, #461, #463–#466

You are about to execute an approved implementation plan. Read this whole file before doing anything.

- Plan folder: docs/plans/2026-12-04-backlog-449-466
- Spec: docs/plans/2026-12-04-backlog-449-466/spec.md (binding authority; the plan argues from it)
- Planned on: Antigravity, 2026-12-04
- Plan reviewed by: codex, gpt-6.2-astra xhigh, writer unknown
- Base branch: main
- Recommended mode: Inline, because the user explicitly requested autonomous inline execution in one single pull request on `plan/backlog-449-466` with Codex `gpt-6.2-astra` `xhigh` reviews processed via `mstack-receive-review`.

## 1. Check the plan

1. Read `progress.md`, `plan.md`, `spec.md` and every file in `phases/`.
   Check that the three shared skills `mstack-vendors`, `mstack-best-model-for` and `mstack-receive-review` are in this session's skill list (each as `<name>` or `<plugin>:<name>`).
2. If `progress.md` says `Plan status: Draft`, stop.
3. Compute the sha256 of `spec.md` (`shasum -a 256 spec.md`). If its first 12 hex digits differ from the `Spec` line of `progress.md`, stop and reconcile before continuing.
4. Continue on branch `plan/backlog-449-466`. Tasks marked Closed are never redone once verified via `git merge-base --is-ancestor <commit> HEAD`.
5. A task marked In progress was interrupted; read its log lines and `git log` to resume cleanly.

## 2. Execution mode & commit authority

- Options supported: `(a) Inline` (selected by user for this run on `plan/backlog-449-466`) or `(b) mstack-build` (multi-lane workflow).
- Mode: Inline (user explicitly requested inline execution on `plan/backlog-449-466` for all 13 issues in one new PR).
- Reviews: Invoke Codex CLI (`-m gpt-6.2-astra -c model_reasoning_effort=xhigh --sandbox read-only`) and process every review with `mstack-receive-review` (verify against real code, discuss with Codex until mutual agreement).
- Diagnosis: Always use `mstack-diagnose` when finding the root cause of any error.

## 3. Inline execution

### Rules for the whole run

1. Work on branch `plan/backlog-449-466` (never directly on `main`).
2. Set `Executor: inline` and `Branch: plan/backlog-449-466` in `progress.md`, omit `Code writer:`, and append `Executor: inline.` to `## Log`.
3. Follow TDD red-green for every task, proving tests fail before fixing and pass afterwards.
4. For helpers in Antigravity: `invoke_subagent` on the subagent tier `flash_lite` for cheap read-only helpers and on the subagent tier `flash` for standard read-only helpers (in Claude Code: `none (planned in Antigravity)`; in Codex: `none (planned in Antigravity)`).
5. Prefix all `cargo`, `vp run typecheck`, and `vp run check:contracts` commands on macOS with `PATH="/opt/homebrew/opt/rustup/bin:$PATH"`.
6. For phases changing `packages/contracts`, export updated fixtures (`node packages/contracts/scripts/export-rust-rpc-fixtures.ts` and `export-mcp-tool-fixtures.ts`), review and **stage** them (`git add packages/contracts/fixtures`), then run `PATH="/opt/homebrew/opt/rustup/bin:$PATH" vp run check:contracts` (its `git diff --exit-code --stat -- packages/contracts/fixtures` compares working tree to the staged index and passes cleanly).
7. After each phase checkpoint and `check:contracts` pass, run a read-only Codex (`gpt-6.2-astra`, `xhigh`) review on the complete staged phase diff, process findings with `mstack-receive-review` until mutual agreement, and commit once atomically with `progress.md`.

### After the last task

1. Run every **Local pre-push gate** in `plan.md` › End-to-end verification and log each result in `progress.md`.
2. Perform `vercel-react-best-practices` and `UI.md` reviews on all changed UI components.
3. Run a final whole-branch read-only Codex (`gpt-6.2-astra`, `xhigh`) review against `main...HEAD`, process every finding via `mstack-receive-review` until mutual agreement, and verify sensitive-data hygiene (`BIBCODE_SENSITIVE_RANGE="origin/main..HEAD" vp test run scripts/no-sensitive-data.test.ts`).
4. Push `plan/backlog-449-466` and open one pull request whose body enumerates the exact 13 closing references (`Closes #449`, `Closes #450`, `Closes #451`, `Closes #452`, `Closes #453`, `Closes #454`, `Closes #455`, `Closes #456`, `Closes #461`, `Closes #463`, `Closes #464`, `Closes #465`, `Closes #466`) — never an inclusive range that touches `#457`–`#460` or `#462`.
5. **Post-push PR CI & Windows PE stack gates:** Execute the **Post-push PR CI gates** from `plan.md`: monitor PR CI on the final SHA until green, explicitly verify and record `conclusion == success` for both Windows x64 and Windows ARM64 symbol-build PE stack-budget jobs (`scripts/verify-windows-stack-budget.ts`, `.github/workflows/ci.yml:473`), and for macOS native desktop CI verification (`ci:full` at `.github/workflows/ci.yml:487`, `docs/operations/ci.md:38`) apply `ci:full` before the final push OR explicitly dispatch `gh workflow run ci.yml --ref plan/backlog-449-466` on the final ref — and in EITHER case wait for both macOS native desktop jobs (`arm64` and `x64`) on that final SHA and require `conclusion == success` for both before declaring completion.
