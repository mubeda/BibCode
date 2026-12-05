# Plan Review 3

- Review: Codex plan review R3 (`gpt-6.2-astra`, `xhigh`, read-only)
- Writers: unknown
- Reviewer vendor: codex
- Record: writer unknown

## Handling (verified via `mstack-receive-review` against HEAD `497de8aac`)

| #   | Severity      | Finding                                                                                                                                                                                | Outcome | Verification & Action                                                                                                                                                                                                                                        | Record         |
| --- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------- |
| 1   | blocking (P1) | `StatusBarSettingsSection.tsx:64` owns the visibility switch and `STATUS_BAR_ITEM_ORDER` (dropping `"antigravity"` if absent); `StatusBarSettingsSection.test.tsx:281` asserts absence | fixed   | Verified `StatusBarSettingsSection.tsx:64` & test. Added `StatusBarSettingsSection.tsx` to `plan.md` & `PHASE-03` Task 3.3 with default-off enablement and other-switch preservation tests.                                                                  | writer unknown |
| 2   | blocking (P1) | `AppStatusBar.tsx:813` reads usage with `{}` (`provider_usage/mod.rs:1509` excludes Antigravity unless named) and shared poll timer is 30s (`AppStatusBar.tsx:65`)                     | fixed   | Verified `AppStatusBar.tsx:65,813` and `provider_usage/mod.rs:1509`. Required naming `"antigravity"` in `providerUsage` reads, asserting fetched quota renders in the meter, and verifying dedicated 5-min client RPC count (<=1 per 5 min).                 | writer unknown |
| 3   | blocking (P2) | Manual macOS `workflow_dispatch` CI path can finish PR green while dispatched macOS run is still queued/failing                                                                        | fixed   | Verified `.github/workflows/ci.yml:487`. Required waiting for both macOS native desktop jobs on the final SHA and recording their conclusions in both `plan.md` and `execute-plan.md`.                                                                       | writer unknown |
| 4   | blocking (P2) | `plan.md:158` shared-files note still said commit fixtures before `check:contracts`                                                                                                    | fixed   | Verified `plan.md:158`. Aligned with staged-index order (export -> review -> stage -> `check:contracts` -> review staged diff -> commit once with `progress.md`).                                                                                            | writer unknown |
| 5   | blocking (P2) | `contextMenuFallback.ts:298` keyboard `Enter`/`Space` bypassed button `click` handler (`:579`)                                                                                         | fixed   | Verified `contextMenuFallback.ts:298`. Routed both pointer `click` and keyboard `Enter`/`Space` through one synchronous `selectItem` helper invoking `onSelect`, with tests asserting one synchronous `clipboard.write` before fetch resolves on both paths. | writer unknown |

## Tally

- Codex plan review R3 (`record: writer unknown`): 5 fixed, 0 rejected, 0 deferred.
