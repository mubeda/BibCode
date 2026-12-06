// @vitest-environment happy-dom

import type { GitManagerRefEntry } from "@bibcode/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { textSizesBelowTextXs } from "~/test/uiTypography";

import { GitManagerBranchesSidebar } from "./GitManagerBranchesSidebar";

function makeBranch(name: string, overrides: Partial<GitManagerRefEntry> = {}): GitManagerRefEntry {
  return {
    name,
    tipSha: "a".repeat(40),
    upstream: null,
    ahead: 0,
    behind: 0,
    current: false,
    isDefault: false,
    worktreePath: null,
    blocked: [],
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root | null;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  container.remove();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
});

describe("GitManagerBranchesSidebar", () => {
  const nowMs = Date.now();
  const localBranches: ReadonlyArray<GitManagerRefEntry> = [
    makeBranch("main", {
      current: true,
      isDefault: true,
      upstream: "origin/main",
      ahead: 2,
      behind: 1,
      worktreePath: "/repo/main",
      lastCommitAt: nowMs - 15 * 60 * 1_000,
    }),
    makeBranch("feature/sidebar", {
      upstream: "origin/feature/sidebar",
      ahead: 3,
      behind: 0,
      lastCommitAt: nowMs - 2 * 60 * 60 * 1_000,
    }),
  ];
  const remoteBranches: ReadonlyArray<GitManagerRefEntry> = [
    makeBranch("origin/main", { isDefault: true }),
    makeBranch("origin/release"),
  ];

  it("renders branch counts, current indicator, ahead/behind counts, relative age, + create, and delete actions", async () => {
    const onToggleOpen = vi.fn();
    const onCreateBranch = vi.fn();
    const onSelectBranch = vi.fn();
    const onDeleteBranch = vi.fn();

    await act(async () =>
      root?.render(
        <GitManagerBranchesSidebar
          open
          branchDisabledReason={null}
          localBranches={localBranches}
          mergeDisabledReason={null}
          remoteBranches={remoteBranches}
          selectedWorktreeCwd="/repo/main"
          onCreateBranch={onCreateBranch}
          onDeleteBranch={onDeleteBranch}
          onMergeInto={vi.fn()}
          onRenameBranch={vi.fn()}
          onSelectBranch={onSelectBranch}
          onSwitchWorktree={vi.fn()}
          onToggleOpen={onToggleOpen}
        />,
      ),
    );

    const aside = container.querySelector('aside[aria-label="Branches"]');
    expect(aside).not.toBeNull();
    expect(aside?.textContent).toContain("Branches");
    expect(aside?.textContent).toContain("2");
    expect(aside?.querySelector('[aria-label="Current branch"]')).not.toBeNull();
    expect(aside?.textContent).toContain("↑2");
    expect(aside?.textContent).toContain("↓1");
    expect(aside?.textContent).toContain("↑3");
    expect(aside?.textContent).toContain("15m ago");
    expect(aside?.textContent).toContain("2h ago");
    expect(aside?.querySelector('[data-text-surface="background"]')).not.toBeNull();

    const createBtn = aside?.querySelector<HTMLButtonElement>('button[aria-label="Create branch"]');
    expect(createBtn).not.toBeNull();
    await act(async () => createBtn?.click());
    expect(onCreateBranch).toHaveBeenCalledOnce();

    const deleteFeature = aside?.querySelector<HTMLButtonElement>(
      'button[aria-label="Delete branch feature/sidebar"]',
    );
    expect(deleteFeature).not.toBeNull();
    await act(async () => deleteFeature?.click());
    expect(onDeleteBranch).toHaveBeenCalledWith(localBranches[1]);

    const selectFeature = [...(aside?.querySelectorAll("button") ?? [])].find((btn) =>
      btn.textContent?.includes("feature/sidebar"),
    );
    await act(async () => selectFeature?.click());
    expect(onSelectBranch).toHaveBeenCalledWith(localBranches[1], false);
  });

  it("handles missing lastCommitAt from older servers without crashing", async () => {
    const legacyBranch = makeBranch("legacy-branch", { current: true });
    const markup = renderToStaticMarkup(
      <GitManagerBranchesSidebar
        open
        branchDisabledReason={null}
        localBranches={[legacyBranch]}
        mergeDisabledReason={null}
        remoteBranches={[]}
        selectedWorktreeCwd="/repo/main"
        onCreateBranch={vi.fn()}
        onDeleteBranch={vi.fn()}
        onMergeInto={vi.fn()}
        onRenameBranch={vi.fn()}
        onSelectBranch={vi.fn()}
        onSwitchWorktree={vi.fn()}
        onToggleOpen={vi.fn()}
      />,
    );

    expect(markup).toContain("legacy-branch");
    expect(textSizesBelowTextXs(markup)).toEqual([]);
  });

  it("collapses cleanly when open is false", async () => {
    await act(async () =>
      root?.render(
        <GitManagerBranchesSidebar
          open={false}
          branchDisabledReason={null}
          localBranches={localBranches}
          mergeDisabledReason={null}
          remoteBranches={remoteBranches}
          selectedWorktreeCwd="/repo/main"
          onCreateBranch={vi.fn()}
          onDeleteBranch={vi.fn()}
          onMergeInto={vi.fn()}
          onRenameBranch={vi.fn()}
          onSelectBranch={vi.fn()}
          onSwitchWorktree={vi.fn()}
          onToggleOpen={vi.fn()}
        />,
      ),
    );

    expect(container.querySelector('aside[aria-label="Branches"]')).toBeNull();
  });

  it("keeps hover actions out of row flow, gives branch names a floor, and tints ahead/behind badges (#490)", async () => {
    await act(async () =>
      root?.render(
        <GitManagerBranchesSidebar
          open
          branchDisabledReason={null}
          branchMenuContext={{
            currentBranchName: "main",
            defaultBranchName: "main",
            remotes: ["origin"],
            branchSyncDisabledReason: null,
            stashMergeDisabledReason: null,
            rewriteDisabledReason: null,
            setUpstreamDisabledReason: null,
            branchCompareDisabledReason: null,
            pullRequestsDisabledReason: null,
            codeReviewDisabledReason: null,
            reviewLauncher: null,
          }}
          localBranches={localBranches}
          mergeDisabledReason={null}
          remoteBranches={remoteBranches}
          selectedWorktreeCwd="/repo/main"
          onBranchMenuAction={vi.fn()}
          onCreateBranch={vi.fn()}
          onDeleteBranch={vi.fn()}
          onSelectBranch={vi.fn()}
          onSwitchWorktree={vi.fn()}
          onToggleOpen={vi.fn()}
        />,
      ),
    );

    const aside = container.querySelector('aside[aria-label="Branches"]')!;
    const mainRow = aside.querySelector('ul[aria-label="Local branches"] > li')!;
    const nameSpan = mainRow.querySelector<HTMLElement>('span[translate="no"]');
    expect(nameSpan?.className).toContain("min-w-20");

    const aheadBadge = mainRow.querySelector<HTMLElement>('[aria-label="2 ahead"]');
    const behindBadge = mainRow.querySelector<HTMLElement>('[aria-label="1 behind"]');
    expect(aheadBadge?.className).toContain("text-success-foreground");
    expect(aheadBadge?.className).toContain("bg-success/");
    expect(behindBadge?.className).toContain("text-warning-foreground");
    expect(behindBadge?.className).toContain("bg-warning/");

    const actionsTray = mainRow.querySelector<HTMLElement>("[data-branch-row-actions]");
    expect(actionsTray).not.toBeNull();
    expect(actionsTray?.className).toContain("absolute");
    expect(
      actionsTray?.querySelector('button[aria-label="Branch actions for main"]'),
    ).not.toBeNull();
    expect(actionsTray?.querySelector('button[aria-label="Delete branch main"]')).not.toBeNull();
  });
});
