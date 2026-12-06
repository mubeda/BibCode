// @vitest-environment happy-dom

import type {
  EnvironmentId,
  GitManagerRefEntry,
  ProjectId,
  ScopedProjectRef,
} from "@bibcode/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useGitManagerStore } from "~/gitManagerStore";
import { textSizesBelowTextXs } from "~/test/uiTypography";

const h = vi.hoisted(() => ({
  createWorktreeDialogProps: [] as Array<Record<string, unknown>>,
}));

vi.mock("@legendapp/list/react", () => ({
  LegendList: ({
    data,
    renderItem,
    keyExtractor,
  }: {
    data: ReadonlyArray<unknown>;
    renderItem: (input: { item: unknown; index: number }) => React.ReactNode;
    keyExtractor: (item: unknown) => string;
  }) => (
    <div>
      {data.map((item, index) => (
        <div key={keyExtractor(item)}>{renderItem({ item, index })}</div>
      ))}
    </div>
  ),
}));

vi.mock("~/components/ui/popover", () => ({
  Popover: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PopoverTrigger: ({ children, ...props }: React.ComponentProps<"button">) => (
    <button {...props}>{children}</button>
  ),
  PopoverPopup: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock("~/components/CreateWorktreeDialog", () => ({
  CreateWorktreeDialog: (props: Record<string, unknown>) => {
    h.createWorktreeDialogProps.push(props);
    return props.open === true ? (
      <div data-initial-branch={String(props.initialBranch ?? "")} role="dialog">
        Create worktree for {String(props.initialBranch ?? "")}
      </div>
    ) : null;
  },
}));

import { GitManagerBranchDropdown } from "../toolbar/GitManagerBranchDropdown";
import {
  BRANCH_MENU_ACTION_IDS,
  GitManagerBranchContextMenu,
  GitManagerBranchWorktreeDialog,
} from "./GitManagerBranchContextMenu";
import { GitManagerBranchesSidebar } from "./GitManagerBranchesSidebar";

const projectRef = {
  environmentId: "environment-1" as EnvironmentId,
  projectId: "project-1" as ProjectId,
} as ScopedProjectRef;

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
  h.createWorktreeDialogProps.length = 0;
  useGitManagerStore.setState({ byProjectKey: {}, toolbarByProjectKey: {} });
  useGitManagerStore.getState().setOpenDropdown(projectRef, "branch");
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

function visibleMenuActionIds(): string[] {
  return [...document.querySelectorAll<HTMLElement>("[data-branch-menu-action]")].map(
    (node) => node.dataset.branchMenuAction ?? "",
  );
}

describe("GitManagerBranchContextMenu", () => {
  const expectedIds = [
    "checkout",
    "merge-into-current",
    "rebase",
    "new-branch",
    "new-worktree",
    "show-history",
    "compare-with-default",
    "push",
    "set-upstream",
    "rename",
    "copy-name",
    "delete",
    "merge-request",
    "review-with-ai",
  ];

  it("renders all 14 required action IDs identically in sidebar and dropdown menus", async () => {
    expect([...BRANCH_MENU_ACTION_IDS]).toEqual(expectedIds);
    const featureBranch = makeBranch("feature/unified", { upstream: "origin/feature/unified" });
    const mainBranch = makeBranch("main", { current: true, isDefault: true });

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
            reviewLauncher: {
              threadId: "thread-1",
              threadCwd: "/repo/main",
              onStartReview: vi.fn(),
            },
          }}
          localBranches={[mainBranch, featureBranch]}
          mergeDisabledReason={null}
          remoteBranches={[]}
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

    const sidebarTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Branch actions for feature/unified"]',
    );
    expect(sidebarTrigger).not.toBeNull();
    await act(async () => {
      sidebarTrigger?.click();
    });
    const sidebarIds = visibleMenuActionIds();
    expect(sidebarIds).toEqual(expectedIds);
    expect(textSizesBelowTextXs(document.body.innerHTML)).toEqual([]);

    await act(async () =>
      root?.render(
        <GitManagerBranchDropdown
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
            reviewLauncher: {
              threadId: "thread-1",
              threadCwd: "/repo/main",
              onStartReview: vi.fn(),
            },
          }}
          currentBranchName="main"
          mergeDisabledReason={null}
          noBranchLabel="Detached HEAD"
          projectRef={projectRef}
          recentNames={[]}
          refs={[mainBranch, featureBranch]}
          remoteRefs={[]}
          selectedWorktreeCwd="/repo/main"
          onBranchMenuAction={vi.fn()}
          onCreateBranch={vi.fn()}
          onMergeInto={vi.fn()}
          onSelectBranch={vi.fn()}
          onSwitchWorktree={vi.fn()}
        />,
      ),
    );

    const dropdownTrigger = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Branch actions for feature/unified"]',
    );
    expect(dropdownTrigger).not.toBeNull();
    await act(async () => {
      dropdownTrigger?.click();
    });
    expect(visibleMenuActionIds()).toEqual(sidebarIds);
  });

  it("shows verbatim server block reasons for occupied branches", async () => {
    const occupiedMsg =
      "Rename is blocked: the worktree at /repo/wt-occupied has this branch checked out.";
    const deleteMsg =
      "Delete is blocked: this branch is checked out in the worktree at /repo/wt-occupied.";
    const occupiedBranch = makeBranch("feature/occupied", {
      worktreePath: "/repo/wt-occupied",
      blocked: [
        { operation: "rename-branch", code: "worktree-checked-out", message: occupiedMsg },
        { operation: "delete-branch", code: "worktree-checked-out", message: deleteMsg },
      ],
    });

    await act(async () =>
      root?.render(
        <GitManagerBranchContextMenu
          branch={occupiedBranch}
          context={{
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
          isRemote={false}
          open
          selectedWorktreeCwd="/repo/main"
          onAction={vi.fn()}
          onOpenChange={vi.fn()}
        >
          <button type="button">Trigger</button>
        </GitManagerBranchContextMenu>,
      ),
    );

    const renameItem = document.querySelector<HTMLElement>('[data-branch-menu-action="rename"]');
    const deleteItem = document.querySelector<HTMLElement>('[data-branch-menu-action="delete"]');
    expect(renameItem?.dataset.disabledReason).toBe(occupiedMsg);
    expect(renameItem?.textContent).toContain(occupiedMsg);
    expect(deleteItem?.dataset.disabledReason).toBe(deleteMsg);
    expect(deleteItem?.textContent).toContain(deleteMsg);
  });

  it("hands off initialBranch from New worktree action to CreateWorktreeDialog", async () => {
    const targetBranch = makeBranch("feature/handoff");
    let openedBranch: string | null = null;
    const renderHarness = async (worktreeBranch: string | null) => {
      await act(async () =>
        root?.render(
          <>
            <GitManagerBranchContextMenu
              branch={targetBranch}
              context={{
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
              isRemote={false}
              open={worktreeBranch === null}
              selectedWorktreeCwd="/repo/main"
              onAction={(action, branch) => {
                if (action === "new-worktree") {
                  openedBranch = branch.name;
                  void renderHarness(branch.name);
                }
              }}
              onOpenChange={vi.fn()}
            >
              <button type="button">Trigger</button>
            </GitManagerBranchContextMenu>
            <GitManagerBranchWorktreeDialog
              branchName={worktreeBranch}
              projectRef={projectRef}
              onClose={() => {
                openedBranch = null;
              }}
            />
          </>,
        ),
      );
    };

    await renderHarness(null);
    const newWorktreeItem = document.querySelector<HTMLElement>(
      '[data-branch-menu-action="new-worktree"]',
    );
    expect(newWorktreeItem).not.toBeNull();
    await act(async () => {
      newWorktreeItem?.click();
    });
    expect(openedBranch).toBe("feature/handoff");
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog?.dataset.initialBranch).toBe("feature/handoff");
  });

  it("enables Review with AI only when capability is true, branch is checked out, and cwd matches host thread", async () => {
    const onStartReview = vi.fn();
    const checkedOutBranch = makeBranch("feature/review", { current: true });
    const otherBranch = makeBranch("feature/other", { current: false });

    // 1. Non-checked-out branch -> disabled
    await act(async () =>
      root?.render(
        <GitManagerBranchContextMenu
          branch={otherBranch}
          context={{
            currentBranchName: "feature/review",
            defaultBranchName: "main",
            remotes: ["origin"],
            branchSyncDisabledReason: null,
            stashMergeDisabledReason: null,
            rewriteDisabledReason: null,
            setUpstreamDisabledReason: null,
            branchCompareDisabledReason: null,
            pullRequestsDisabledReason: null,
            codeReviewDisabledReason: null,
            reviewLauncher: { threadId: "t-1", threadCwd: "/repo/wt-1", onStartReview },
          }}
          isRemote={false}
          open
          selectedWorktreeCwd="/repo/wt-1"
          onAction={vi.fn()}
          onOpenChange={vi.fn()}
        >
          <button type="button">Trigger</button>
        </GitManagerBranchContextMenu>,
      ),
    );
    const nonCurrentReview = document.querySelector<HTMLElement>(
      '[data-branch-menu-action="review-with-ai"]',
    );
    expect(nonCurrentReview?.getAttribute("aria-disabled")).toBe("true");
    expect(nonCurrentReview?.dataset.disabledReason).toContain("Check out");

    // 2. Cwd mismatch -> disabled with reason naming mismatch
    await act(async () =>
      root?.render(
        <GitManagerBranchContextMenu
          branch={checkedOutBranch}
          context={{
            currentBranchName: "feature/review",
            defaultBranchName: "main",
            remotes: ["origin"],
            branchSyncDisabledReason: null,
            stashMergeDisabledReason: null,
            rewriteDisabledReason: null,
            setUpstreamDisabledReason: null,
            branchCompareDisabledReason: null,
            pullRequestsDisabledReason: null,
            codeReviewDisabledReason: null,
            reviewLauncher: { threadId: "t-1", threadCwd: "/repo/main", onStartReview },
          }}
          isRemote={false}
          open
          selectedWorktreeCwd="/repo/wt-other"
          onAction={vi.fn()}
          onOpenChange={vi.fn()}
        >
          <button type="button">Trigger</button>
        </GitManagerBranchContextMenu>,
      ),
    );
    const mismatchReview = document.querySelector<HTMLElement>(
      '[data-branch-menu-action="review-with-ai"]',
    );
    expect(mismatchReview?.getAttribute("aria-disabled")).toBe("true");
    expect(mismatchReview?.dataset.disabledReason).toContain("/repo/main");

    // 3. Standalone route (no launcher) -> disabled
    await act(async () =>
      root?.render(
        <GitManagerBranchContextMenu
          branch={checkedOutBranch}
          context={{
            currentBranchName: "feature/review",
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
          isRemote={false}
          open
          selectedWorktreeCwd="/repo/main"
          onAction={vi.fn()}
          onOpenChange={vi.fn()}
        >
          <button type="button">Trigger</button>
        </GitManagerBranchContextMenu>,
      ),
    );
    expect(
      document
        .querySelector<HTMLElement>('[data-branch-menu-action="review-with-ai"]')
        ?.getAttribute("aria-disabled"),
    ).toBe("true");

    // 4. Missing capability -> disabled with verbatim capability reason
    await act(async () =>
      root?.render(
        <GitManagerBranchContextMenu
          branch={checkedOutBranch}
          context={{
            currentBranchName: "feature/review",
            defaultBranchName: "main",
            remotes: ["origin"],
            branchSyncDisabledReason: null,
            stashMergeDisabledReason: null,
            rewriteDisabledReason: null,
            setUpstreamDisabledReason: null,
            branchCompareDisabledReason: null,
            pullRequestsDisabledReason: null,
            codeReviewDisabledReason: "Code review requires a newer server.",
            reviewLauncher: { threadId: "t-1", threadCwd: "/repo/main", onStartReview },
          }}
          isRemote={false}
          open
          selectedWorktreeCwd="/repo/main"
          onAction={vi.fn()}
          onOpenChange={vi.fn()}
        >
          <button type="button">Trigger</button>
        </GitManagerBranchContextMenu>,
      ),
    );
    expect(
      document.querySelector<HTMLElement>('[data-branch-menu-action="review-with-ai"]')?.dataset
        .disabledReason,
    ).toBe("Code review requires a newer server.");

    // 5. All conditions satisfied -> enabled and invokes action
    const onAction = vi.fn();
    await act(async () =>
      root?.render(
        <GitManagerBranchContextMenu
          branch={checkedOutBranch}
          context={{
            currentBranchName: "feature/review",
            defaultBranchName: "main",
            remotes: ["origin"],
            branchSyncDisabledReason: null,
            stashMergeDisabledReason: null,
            rewriteDisabledReason: null,
            setUpstreamDisabledReason: null,
            branchCompareDisabledReason: null,
            pullRequestsDisabledReason: null,
            codeReviewDisabledReason: null,
            reviewLauncher: { threadId: "t-1", threadCwd: "/repo/main", onStartReview },
          }}
          isRemote={false}
          open
          selectedWorktreeCwd="/repo/main"
          onAction={onAction}
          onOpenChange={vi.fn()}
        >
          <button type="button">Trigger</button>
        </GitManagerBranchContextMenu>,
      ),
    );
    const enabledReview = document.querySelector<HTMLElement>(
      '[data-branch-menu-action="review-with-ai"]',
    );
    expect(enabledReview?.getAttribute("aria-disabled")).not.toBe("true");
    await act(async () => {
      enabledReview?.click();
    });
    expect(onAction).toHaveBeenCalledWith("review-with-ai", checkedOutBranch);
  });

  it("disables Review with AI when reviewLauncher carries a disabledReason", async () => {
    const checkedOutBranch = makeBranch("feature/review", { current: true });
    await act(async () =>
      root?.render(
        <GitManagerBranchContextMenu
          branch={checkedOutBranch}
          context={{
            currentBranchName: "feature/review",
            defaultBranchName: "main",
            remotes: ["origin"],
            branchSyncDisabledReason: null,
            stashMergeDisabledReason: null,
            rewriteDisabledReason: null,
            setUpstreamDisabledReason: null,
            branchCompareDisabledReason: null,
            pullRequestsDisabledReason: null,
            codeReviewDisabledReason: null,
            reviewLauncher: {
              threadId: "t-1",
              threadCwd: "/repo/main",
              disabledReason: "Save or send a message before starting a code review.",
              onStartReview: vi.fn(),
            },
          }}
          isRemote={false}
          open
          selectedWorktreeCwd="/repo/main"
          onAction={vi.fn()}
          onOpenChange={vi.fn()}
        >
          <button type="button">Trigger</button>
        </GitManagerBranchContextMenu>,
      ),
    );
    const item = document.querySelector<HTMLElement>('[data-branch-menu-action="review-with-ai"]');
    expect(item?.getAttribute("aria-disabled")).toBe("true");
    expect(item?.dataset.disabledReason).toBe(
      "Save or send a message before starting a code review.",
    );
  });

  it("wires server in-progress and mutation block reasons while keeping Set-upstream prompt on no-upstream Push", async () => {
    const inProgressMsg = "Blocked: a merge is in progress; resolve or abort it first.";
    const guardedBranch = makeBranch("feature/guarded", {
      blocked: [
        { operation: "checkout", code: "merge-in-progress", message: inProgressMsg },
        { operation: "merge", code: "merge-in-progress", message: inProgressMsg },
        { operation: "rebase", code: "merge-in-progress", message: inProgressMsg },
        { operation: "branch-create", code: "merge-in-progress", message: inProgressMsg },
        { operation: "push", code: "merge-in-progress", message: inProgressMsg },
        { operation: "set-upstream", code: "merge-in-progress", message: inProgressMsg },
        { operation: "publish-branch", code: "merge-in-progress", message: inProgressMsg },
        { operation: "rename-branch", code: "merge-in-progress", message: inProgressMsg },
        { operation: "delete-branch", code: "merge-in-progress", message: inProgressMsg },
      ],
    });
    await act(async () =>
      root?.render(
        <GitManagerBranchContextMenu
          branch={guardedBranch}
          context={{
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
          isRemote={false}
          open
          selectedWorktreeCwd="/repo/main"
          onAction={vi.fn()}
          onOpenChange={vi.fn()}
        >
          <button type="button">Trigger</button>
        </GitManagerBranchContextMenu>,
      ),
    );
    for (const action of [
      "checkout",
      "merge-into-current",
      "rebase",
      "new-branch",
      "push",
      "set-upstream",
      "rename",
      "delete",
    ]) {
      const el = document.querySelector<HTMLElement>(`[data-branch-menu-action="${action}"]`);
      expect(el?.getAttribute("aria-disabled")).toBe("true");
      expect(el?.dataset.disabledReason).toBe(inProgressMsg);
    }

    // No-upstream alone must keep Push enabled so users can trigger the Set upstream prompt.
    const unpushedBranch = makeBranch("feature/unpushed", {
      blocked: [
        {
          operation: "push",
          code: "no-upstream",
          message: "Push is blocked: this branch has no upstream.",
        },
      ],
    });
    await act(async () =>
      root?.render(
        <GitManagerBranchContextMenu
          branch={unpushedBranch}
          context={{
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
          isRemote={false}
          open
          selectedWorktreeCwd="/repo/main"
          onAction={vi.fn()}
          onOpenChange={vi.fn()}
        >
          <button type="button">Trigger</button>
        </GitManagerBranchContextMenu>,
      ),
    );
    const pushItem = document.querySelector<HTMLElement>('[data-branch-menu-action="push"]');
    expect(pushItem?.getAttribute("aria-disabled")).not.toBe("true");
  });

  it("allows rebasing onto a base branch checked out in another worktree while keeping current-branch rebase guards", () => {
    act(() =>
      root?.render(
        <GitManagerBranchContextMenu
          branch={{
            name: "main",
            fullName: "refs/heads/main",
            tipSha: "1".repeat(40),
            upstream: null,
            upstreamRemote: null,
            ahead: 0,
            behind: 0,
            current: false,
            isDefault: true,
            worktreePath: "/repo/main-wt",
            blocked: [
              {
                operation: "rebase",
                code: "worktree-checked-out",
                message: "Branch main is checked out in /repo/main-wt.",
              },
            ],
            lastCommitAt: null,
          }}
          context={{
            currentBranchName: "feature/clean",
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
            inProgressBlockedReason: null,
            mergeBlockedReason: null,
            rebaseBlockedReason: null,
            branchCreateBlockedReason: null,
          }}
          isRemote={false}
          open
          selectedWorktreeCwd="/repo/feature"
          onAction={vi.fn()}
          onOpenChange={vi.fn()}
        >
          <button type="button">Trigger</button>
        </GitManagerBranchContextMenu>,
      ),
    );
    const rebaseItem = document.querySelector<HTMLElement>('[data-branch-menu-action="rebase"]');
    expect(rebaseItem).not.toBeNull();
    expect(rebaseItem?.getAttribute("aria-disabled")).not.toBe("true");
  });

  it("uses provider-aware change-request wording for GitHub, GitLab, and unidentified hosts (#482)", async () => {
    const remoteBranch = makeBranch("origin/feature/x", {
      fullName: "refs/remotes/origin/feature/x",
      upstreamRemote: null,
      lastCommitAt: null,
    });
    const cases = [
      {
        label: "github",
        provider: {
          kind: "github" as const,
          name: "GitHub",
          baseUrl: "https://github.com",
        },
        expectedItem: "Create pull request...",
        expectedDisabledReason: "Push or check out a local branch to open a pull request.",
      },
      {
        label: "gitlab",
        provider: {
          kind: "gitlab" as const,
          name: "GitLab",
          baseUrl: "https://gitlab.example.test",
        },
        expectedItem: "Create merge request...",
        expectedDisabledReason: "Push or check out a local branch to open a merge request.",
      },
      {
        label: "unidentified",
        provider: null,
        expectedItem: "Create pull request...",
        expectedDisabledReason: "Push or check out a local branch to open a pull request.",
      },
    ];
    for (const testCase of cases) {
      await act(async () =>
        root?.render(
          <GitManagerBranchContextMenu
            branch={remoteBranch}
            context={{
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
              sourceControlProvider: testCase.provider,
            }}
            isRemote
            open
            selectedWorktreeCwd="/repo"
            onAction={vi.fn()}
            onOpenChange={vi.fn()}
          >
            <button type="button">Trigger</button>
          </GitManagerBranchContextMenu>,
        ),
      );
      const item = document.querySelector<HTMLElement>('[data-branch-menu-action="merge-request"]');
      expect(item?.textContent, testCase.label).toContain(testCase.expectedItem);
      expect(item?.dataset.disabledReason, testCase.label).toBe(testCase.expectedDisabledReason);
      expect(item?.textContent, testCase.label).toContain(testCase.expectedDisabledReason);
    }
  });
});
