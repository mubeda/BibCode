// @vitest-environment happy-dom

import type { EnvironmentProject } from "@bibcode/client-runtime/state/shell";
import type {
  EnvironmentId,
  GitManagerOperationRequest,
  GitManagerProjectOverview,
  GitManagerRefsSnapshot,
  ProjectId,
} from "@bibcode/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { sourceControlDraftKey } from "../../../sourceControlDraft";
import { useSourceControlPanelStore } from "../../../sourceControlPanelStore";
import { textSizesBelowTextXs } from "../../../test/uiTypography";
import { resetEnvironmentBatchSignInGatesForTest } from "./gitManagerBatchRunner";
import { GitManagerRepoOverviewView } from "./GitManagerRepoOverviewView";

const ENV_1 = "environment-1" as EnvironmentId;
const ENV_2 = "environment-2" as EnvironmentId;

function project(
  id: string,
  title: string,
  workspaceRoot: string,
  environmentId: EnvironmentId = ENV_1,
): EnvironmentProject {
  return {
    id: id as ProjectId,
    environmentId,
    title,
    workspaceRoot,
  } as EnvironmentProject;
}

function overview(overrides: Partial<GitManagerProjectOverview> = {}): GitManagerProjectOverview {
  return {
    isRepo: true,
    branch: "main",
    detached: false,
    remoteName: "origin",
    upstream: "origin/main",
    upstreamRemoteBranch: "main",
    isDirty: false,
    changedCount: 0,
    ahead: 0,
    behind: 0,
    inProgressKind: null,
    hasConflicts: false,
    latestTag: null,
    health: "clean",
    errorMessage: null,
    ...overrides,
  };
}

function refsSnapshot(
  branches: string[],
  currentBranch: string,
  isDirty: boolean,
): GitManagerRefsSnapshot {
  return {
    generation: 1,
    headRef: currentBranch,
    detachedSha: null,
    isDirty,
    defaultBranch: "main",
    remotes: ["origin"],
    localBranches: branches.map((name) => ({
      name,
      fullName: `refs/heads/${name}`,
      tipSha: "1111111111111111111111111111111111111111",
      upstream: `origin/${name}`,
      upstreamRemote: "origin",
      upstreamRemoteBranch: name,
      ahead: 0,
      behind: 0,
      current: name === currentBranch,
      isDefault: name === "main",
      worktreePath: null,
      blocked: [],
    })),
    remoteBranches: [],
    tags: [],
    worktrees: [],
    inProgressOperation: null,
    conflictedPaths: [],
  };
}

const h = vi.hoisted(() => ({
  projects: [] as EnvironmentProject[],
  readOverview: vi.fn(),
  readRefs: vi.fn(),
  runOperation: vi.fn(),
  runSignIn: vi.fn(),
}));

vi.mock("../../../state/entities", () => ({
  useProjects: () => h.projects,
}));

vi.mock("../../../state/gitManager", () => ({
  readGitManagerProjectOverview: h.readOverview,
  readGitManagerRefs: h.readRefs,
  runGitManagerOperation: h.runOperation,
  runGitSignIn: h.runSignIn,
}));

let container: HTMLDivElement;
let root: Root;

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  resetEnvironmentBatchSignInGatesForTest();
  useSourceControlPanelStore.setState({ byCwdKey: {} });
  h.projects = [
    project("proj-clean", "Clean App", "/opaque/clean", ENV_1),
    project("proj-dirty", "Dirty Service", "/opaque/dirty", ENV_1),
    project("proj-behind", "Behind Lib", "/opaque/behind", ENV_1),
    project("proj-other-env", "Remote Other Env", "/opaque/other", ENV_2),
  ];
  vi.clearAllMocks();
  const byProjectId: Record<string, GitManagerProjectOverview> = {
    "proj-clean": overview({
      branch: "main",
      latestTag: "v2.0.0",
      health: "clean",
    }),
    "proj-dirty": overview({
      branch: "feat/drafts",
      remoteName: "upstream",
      upstream: "upstream/feat/drafts",
      upstreamRemoteBranch: "feat/drafts",
      isDirty: true,
      changedCount: 2,
      health: "something-to-do",
    }),
    "proj-behind": overview({
      branch: "main",
      behind: 3,
      ahead: 0,
      health: "something-to-do",
    }),
  };
  h.readOverview.mockImplementation(
    (_registry: unknown, target: { readonly input: { readonly projectId: string } }) => {
      const value = byProjectId[target.input.projectId] ?? overview();
      return {
        result: Promise.resolve({ _tag: "Success", value }),
        cancel: vi.fn(),
      };
    },
  );
  h.readRefs.mockImplementation(() => ({
    result: Promise.resolve({
      _tag: "Success",
      value: refsSnapshot(["main", "feat/drafts", "release/v2"], "feat/drafts", true),
    }),
    cancel: vi.fn(),
  }));
  h.runOperation.mockImplementation(
    (
      _registry: unknown,
      target: { readonly input: GitManagerOperationRequest },
      onEvent: (event: unknown) => void,
    ) => {
      const finished = {
        _tag: "finished",
        operation: target.input._tag,
        message: `Completed ${target.input._tag}`,
      };
      onEvent(finished);
      return {
        result: Promise.resolve({ _tag: "Success", value: finished }),
        cancel: vi.fn(),
      };
    },
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
});

describe("GitManagerRepoOverviewView", () => {
  it("renders current-environment projects only, 3/2/1/1/0 filter tiles, 3-segment health bar, latest tag, Pull Requests link, zero CI pills, and >= text-xs typography", async () => {
    const onOpenPullRequests = vi.fn();
    await act(async () =>
      root.render(
        <GitManagerRepoOverviewView
          branchSyncDisabledReason={null}
          connected
          environmentId={ENV_1}
          repoOverviewDisabledReason={null}
          stashMergeDisabledReason={null}
          onClose={vi.fn()}
          onOpenProject={vi.fn()}
          onOpenPullRequests={onOpenPullRequests}
        />,
      ),
    );
    await flush();

    // Only current environment projects appear and are fetched.
    expect(container.textContent).toContain("Clean App");
    expect(container.textContent).toContain("Dirty Service");
    expect(container.textContent).toContain("Behind Lib");
    expect(container.textContent).not.toContain("Remote Other Env");
    expect(h.readOverview).toHaveBeenCalledTimes(3);
    expect(h.readRefs).not.toHaveBeenCalled();

    // Exact 3 / 2 / 1 / 1 / 0 tile counts.
    const tile = (id: string) =>
      container.querySelector<HTMLButtonElement>(`[data-testid="overview-tile-${id}"]`);
    expect(tile("all")?.textContent).toContain("3");
    expect(tile("attention")?.textContent).toContain("2");
    expect(tile("changes")?.textContent).toContain("1");
    expect(tile("pull")?.textContent).toContain("1");
    expect(tile("push")?.textContent).toContain("0");
    expect(tile("all")?.getAttribute("aria-pressed")).toBe("true");

    // 3-segment health bar + latest tag pill + ZERO CI/Pipelines pills.
    expect(container.querySelector('[data-testid="overview-health-bar"]')).not.toBeNull();
    expect(container.textContent).toContain("v2.0.0");
    expect(container.textContent).not.toContain("Pipelines");
    expect(container.textContent).not.toContain("CI");

    // Interactive tile filtering.
    await act(async () => tile("changes")?.click());
    expect(tile("changes")?.getAttribute("aria-pressed")).toBe("true");
    expect(container.textContent).toContain("Dirty Service");
    expect(container.textContent).not.toContain("Clean App");
    expect(container.textContent).not.toContain("Behind Lib");

    await act(async () => tile("pull")?.click());
    expect(container.textContent).toContain("Behind Lib");
    expect(container.textContent).not.toContain("Dirty Service");

    await act(async () => tile("all")?.click());
    expect(container.textContent).toContain("Clean App");

    // Pull Requests navigation link.
    const prLink = container.querySelector<HTMLButtonElement>(
      'button[data-testid="overview-pull-requests-link"]',
    );
    expect(prLink).not.toBeNull();
    await act(async () => prLink?.click());
    expect(onOpenPullRequests).toHaveBeenCalledTimes(1);

    // Typography minimum text-xs rule.
    expect(textSizesBelowTextXs(container.innerHTML)).toEqual([]);
  });

  it("loads row branches only on dropdown open and confirms dirty switch via GitManagerSwitchWithChangesDialog", async () => {
    await act(async () =>
      root.render(
        <GitManagerRepoOverviewView
          branchSyncDisabledReason={null}
          connected
          environmentId={ENV_1}
          repoOverviewDisabledReason={null}
          stashMergeDisabledReason={null}
          onClose={vi.fn()}
          onOpenProject={vi.fn()}
          onOpenPullRequests={vi.fn()}
        />,
      ),
    );
    await flush();

    expect(h.readRefs).not.toHaveBeenCalled();

    const dirtyBranchBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Switch branch for Dirty Service"]',
    );
    expect(dirtyBranchBtn).not.toBeNull();
    await act(async () => dirtyBranchBtn?.click());
    await flush();

    expect(h.readRefs).toHaveBeenCalledTimes(1);
    const releaseOption = [
      ...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((item) => item.textContent?.includes("release/v2"));
    expect(releaseOption).toBeDefined();
    await act(async () => releaseOption?.click());
    await flush();

    // Dirty row triggers GitManagerSwitchWithChangesDialog.
    expect(document.body.textContent).toContain("Switch to release/v2?");
    const leaveBtn = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
      btn.textContent?.includes("Leave my changes"),
    );
    expect(leaveBtn).toBeDefined();
    await act(async () => leaveBtn?.click());
    await flush();

    expect(h.runOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        environmentId: ENV_1,
        input: {
          _tag: "branch-checkout",
          cwd: "/opaque/dirty",
          projectId: "proj-dirty",
          name: "release/v2",
          strategy: "stash",
        },
      }),
      expect.any(Function),
    );
  });

  it("runs batch Fetch on ticked rows only without opening any dropdown, and preserves live commit drafts across 3 projects when clicking Open", async () => {
    // Seed live commit drafts for all 3 projects in sourceControlDraft.ts store.
    const store = useSourceControlPanelStore.getState();
    const keyClean = sourceControlDraftKey({ environmentId: ENV_1, cwd: "/opaque/clean" });
    const keyDirty = sourceControlDraftKey({ environmentId: ENV_1, cwd: "/opaque/dirty" });
    const keyBehind = sourceControlDraftKey({ environmentId: ENV_1, cwd: "/opaque/behind" });
    store.setCwdMessage(keyClean, "Draft for clean app");
    store.setCwdMessage(keyDirty, "Draft for dirty service");
    store.setCwdMessage(keyBehind, "Draft for behind lib");

    const openedProjects: string[] = [];
    await act(async () =>
      root.render(
        <GitManagerRepoOverviewView
          branchSyncDisabledReason={null}
          connected
          environmentId={ENV_1}
          repoOverviewDisabledReason={null}
          stashMergeDisabledReason={null}
          onClose={vi.fn()}
          onOpenProject={(ref) => openedProjects.push(ref.projectId)}
          onOpenPullRequests={vi.fn()}
        />,
      ),
    );
    await flush();

    // Tick Clean App and Dirty Service (differing remotes: origin vs upstream).
    const cleanCheck = container.querySelector<HTMLInputElement>(
      'input[aria-label="Select Clean App for batch sync"]',
    );
    const dirtyCheck = container.querySelector<HTMLInputElement>(
      'input[aria-label="Select Dirty Service for batch sync"]',
    );
    await act(async () => {
      cleanCheck?.click();
      dirtyCheck?.click();
    });

    const batchFetchBtn = container.querySelector<HTMLButtonElement>(
      'button[data-testid="overview-batch-fetch"]',
    );
    expect(batchFetchBtn?.disabled).toBe(false);
    await act(async () => batchFetchBtn?.click());
    await flush();

    const fetchedInputs = h.runOperation.mock.calls.map(
      (call) => (call[1] as { input: GitManagerOperationRequest }).input,
    );
    expect(fetchedInputs).toEqual(
      expect.arrayContaining([
        { _tag: "fetch", cwd: "/opaque/clean", projectId: "proj-clean", remote: "origin" },
        { _tag: "fetch", cwd: "/opaque/dirty", projectId: "proj-dirty", remote: "upstream" },
      ]),
    );
    expect(fetchedInputs).toHaveLength(2);
    expect(h.readRefs).not.toHaveBeenCalled();

    // Click Open on all 3 projects and verify every live commit draft stays intact!
    for (const label of ["Clean App", "Dirty Service", "Behind Lib"]) {
      const openBtn = container.querySelector<HTMLButtonElement>(
        `button[aria-label="Open ${label} in Git Manager"]`,
      );
      expect(openBtn).not.toBeNull();
      await act(async () => openBtn?.click());
    }
    expect(openedProjects).toEqual(["proj-clean", "proj-dirty", "proj-behind"]);
    const draftsAfter = useSourceControlPanelStore.getState().byCwdKey;
    expect(draftsAfter[keyClean]?.message).toBe("Draft for clean app");
    expect(draftsAfter[keyDirty]?.message).toBe("Draft for dirty service");
    expect(draftsAfter[keyBehind]?.message).toBe("Draft for behind lib");
  });

  it("explains older-server unavailability without issuing getProjectOverview calls and cancels in-flight reads on disconnect", async () => {
    await act(async () =>
      root.render(
        <GitManagerRepoOverviewView
          branchSyncDisabledReason={null}
          connected
          environmentId={ENV_1}
          repoOverviewDisabledReason="Requires a newer BiBCode server"
          stashMergeDisabledReason={null}
          onClose={vi.fn()}
          onOpenProject={vi.fn()}
          onOpenPullRequests={vi.fn()}
        />,
      ),
    );
    await flush();

    expect(h.readOverview).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Requires a newer BiBCode server");

    // Now simulate an active in-flight read interrupted by socket disconnect.
    const cancelSpy = vi.fn();
    h.readOverview.mockImplementation(() => ({
      result: new Promise(() => {}),
      cancel: cancelSpy,
    }));
    await act(async () =>
      root.render(
        <GitManagerRepoOverviewView
          branchSyncDisabledReason={null}
          connected
          environmentId={ENV_1}
          repoOverviewDisabledReason={null}
          stashMergeDisabledReason={null}
          onClose={vi.fn()}
          onOpenProject={vi.fn()}
          onOpenPullRequests={vi.fn()}
        />,
      ),
    );
    await flush();
    expect(h.readOverview).toHaveBeenCalled();

    await act(async () =>
      root.render(
        <GitManagerRepoOverviewView
          branchSyncDisabledReason={null}
          connected={false}
          environmentId={ENV_1}
          repoOverviewDisabledReason={null}
          stashMergeDisabledReason={null}
          onClose={vi.fn()}
          onOpenProject={vi.fn()}
          onOpenPullRequests={vi.fn()}
        />,
      ),
    );
    await flush();
    expect(cancelSpy).toHaveBeenCalled();
  });

  it("holds the environment sign-in slot on cancel and disconnect until server settled resolves even when cancel resolves result immediately", async () => {
    const signInServerSettlers: Array<() => void> = [];
    const signInCancels: Array<ReturnType<typeof vi.fn>> = [];
    h.runSignIn.mockImplementation(() => {
      let resolveResult!: (value: unknown) => void;
      const result = new Promise((res) => {
        resolveResult = res;
      });
      let resolveSettled!: () => void;
      const settled = new Promise<void>((res) => {
        resolveSettled = res;
      });
      const cancel = vi.fn(() => {
        // Matches real `runGitSignIn`: `result` settles immediately for UI responsiveness while
        // `settled` remains pending until the interrupted server fiber actually terminates.
        resolveResult({
          _tag: "Failure",
          cause: { _tag: "Interrupt" },
        });
      });
      signInServerSettlers.push(resolveSettled);
      signInCancels.push(cancel);
      return { result, settled, cancel };
    });

    h.runOperation.mockImplementation(
      (
        _registry: unknown,
        target: { readonly input: GitManagerOperationRequest },
        onEvent: (event: unknown) => void,
      ) => {
        const failed = {
          _tag: "failed",
          operation: target.input._tag,
          code: "sign-in-required",
          message: "Credentials required.",
          signIn: {
            remote: "origin",
            host: "git.example.test",
            direction: "fetch" as const,
            destination: `https://git.example.test/${target.input.projectId}.git`,
            resume: {
              ...target.input,
              expectedDestination: `https://git.example.test/${target.input.projectId}.git`,
            },
          },
        };
        onEvent(failed);
        return {
          result: Promise.resolve({ _tag: "Success", value: failed }),
          cancel: vi.fn(),
        };
      },
    );

    await act(async () =>
      root.render(
        <GitManagerRepoOverviewView
          branchSyncDisabledReason={null}
          connected
          environmentId={ENV_1}
          repoOverviewDisabledReason={null}
          stashMergeDisabledReason={null}
          onClose={vi.fn()}
          onOpenProject={vi.fn()}
          onOpenPullRequests={vi.fn()}
        />,
      ),
    );
    await flush();

    // Tick two rows that will both require sign-in.
    await act(async () => {
      container
        .querySelector<HTMLInputElement>('input[aria-label="Select Clean App for batch sync"]')
        ?.click();
      container
        .querySelector<HTMLInputElement>('input[aria-label="Select Behind Lib for batch sync"]')
        ?.click();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[data-testid="overview-batch-fetch"]')
        ?.click();
    });
    await flush();

    // First row prompt is open; verify high-contrast Batch Cancel button while batch is running.
    const batchCancelBtn = container.querySelector<HTMLButtonElement>(
      'button[data-testid="overview-batch-cancel"]',
    );
    expect(batchCancelBtn).not.toBeNull();
    expect(batchCancelBtn?.className).toContain("bg-destructive-foreground");
    expect(batchCancelBtn?.className).toContain("text-background");

    expect(
      container.querySelector('[data-testid="overview-batch-sign-in"]')?.textContent,
    ).toContain("Clean App");

    // Approve first sign-in so runGitSignIn is in flight on the server.
    const approveBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === "Sign in",
    );
    expect(approveBtn).toBeDefined();
    await act(async () => approveBtn?.click());
    await flush();
    expect(h.runSignIn).toHaveBeenCalledTimes(1);

    // Click Cancel on the sign-in prompt while server cancellation is still pending!
    const signInPromptEl = container.querySelector('[data-testid="overview-batch-sign-in"]');
    const cancelPromptBtn = [
      ...(signInPromptEl?.querySelectorAll<HTMLButtonElement>("button") ?? []),
    ].find((btn) => btn.textContent?.trim() === "Cancel");
    expect(cancelPromptBtn).toBeDefined();
    await act(async () => cancelPromptBtn?.click());
    await flush();

    expect(signInCancels[0]).toHaveBeenCalledTimes(1);
    // Second row MUST NOT acquire the sign-in prompt/slot until the first server cancel settles!
    expect(container.querySelector('[data-testid="overview-batch-sign-in"]')).toBeNull();
    expect(h.runSignIn).toHaveBeenCalledTimes(1);

    // Now settle the first server fiber -> second row acquires the prompt cleanly!
    await act(async () => {
      signInServerSettlers[0]!();
    });
    await flush();
    expect(
      container.querySelector('[data-testid="overview-batch-sign-in"]')?.textContent,
    ).toContain("Behind Lib");

    // Approve second row and simulate socket disconnect while server cancel is still pending.
    const approveSecond = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === "Sign in",
    );
    await act(async () => approveSecond?.click());
    await flush();
    expect(h.runSignIn).toHaveBeenCalledTimes(2);

    await act(async () =>
      root.render(
        <GitManagerRepoOverviewView
          branchSyncDisabledReason={null}
          connected={false}
          environmentId={ENV_1}
          repoOverviewDisabledReason={null}
          stashMergeDisabledReason={null}
          onClose={vi.fn()}
          onOpenProject={vi.fn()}
          onOpenPullRequests={vi.fn()}
        />,
      ),
    );
    await flush();
    expect(signInCancels[1]).toHaveBeenCalledTimes(1);

    // Settle second server fiber so no dangling promises remain.
    await act(async () => {
      signInServerSettlers[1]!();
    });
    await flush();
  });

  it("caps shared initial and single-row Refresh reads at 4 and discards delayed stale single-row responses", async () => {
    h.projects = [
      project("p1", "Repo One", "/opaque/p1", ENV_1),
      project("p2", "Repo Two", "/opaque/p2", ENV_1),
      project("p3", "Repo Three", "/opaque/p3", ENV_1),
      project("p4", "Repo Four", "/opaque/p4", ENV_1),
      project("p5", "Repo Five", "/opaque/p5", ENV_1),
    ];

    let activeReads = 0;
    let peakReads = 0;
    const pendingByProject = new Map<
      string,
      Array<{ resolve: (value: unknown) => void; cancel: ReturnType<typeof vi.fn> }>
    >();

    h.readOverview.mockImplementation(
      (_registry: unknown, target: { readonly input: { readonly projectId: string } }) => {
        activeReads += 1;
        peakReads = Math.max(peakReads, activeReads);
        let resolve!: (value: unknown) => void;
        const result = new Promise((res) => {
          resolve = (val: unknown) => {
            activeReads = Math.max(0, activeReads - 1);
            res(val);
          };
        });
        const cancel = vi.fn(() => {
          activeReads = Math.max(0, activeReads - 1);
        });
        const list = pendingByProject.get(target.input.projectId) ?? [];
        list.push({ resolve, cancel });
        pendingByProject.set(target.input.projectId, list);
        return { result, cancel };
      },
    );

    await act(async () =>
      root.render(
        <GitManagerRepoOverviewView
          branchSyncDisabledReason={null}
          connected
          environmentId={ENV_1}
          repoOverviewDisabledReason={null}
          stashMergeDisabledReason={null}
          onClose={vi.fn()}
          onOpenProject={vi.fn()}
          onOpenPullRequests={vi.fn()}
        />,
      ),
    );
    await flush();

    // 4 initial reads are in flight (p1..p4); p5 is queued.
    expect(h.readOverview).toHaveBeenCalledTimes(4);
    expect(peakReads).toBe(4);

    // Open More actions on Repo Five and click "Refresh project" while 4 reads are in flight!
    const moreBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="More actions for Repo Five"]',
    );
    expect(moreBtn).not.toBeNull();
    await act(async () => moreBtn?.click());
    await flush();
    const refreshItem = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (item) => item.textContent?.includes("Refresh project"),
    );
    expect(refreshItem).toBeDefined();
    await act(async () => refreshItem?.click());
    await flush();

    // Still strictly capped at 4 concurrent reads (never launches a 5th concurrent read)!
    expect(h.readOverview).toHaveBeenCalledTimes(4);
    expect(peakReads).toBe(4);

    // Resolve all initial reads so rows settle.
    for (const id of ["p1", "p2", "p3", "p4"]) {
      await act(async () => {
        pendingByProject.get(id)?.[0]?.resolve({
          _tag: "Success",
          value: overview({ branch: `initial-${id}` }),
        });
      });
    }
    await flush();
    // Resolve queued p5 reads.
    for (const entry of pendingByProject.get("p5") ?? []) {
      await act(async () => {
        entry.resolve({ _tag: "Success", value: overview({ branch: "initial-p5" }) });
      });
    }
    await flush();
    expect(peakReads).toBe(4);

    // Now test stale-response protection: start a slow single-row refresh for p1,
    // then run Refresh All which resolves faster, then resolve the older single-row refresh.
    const staleResolvers: Array<(value: unknown) => void> = [];
    h.readOverview.mockImplementation(
      (_registry: unknown, target: { readonly input: { readonly projectId: string } }) => {
        if (target.input.projectId === "p1" && staleResolvers.length === 0) {
          let resolve!: (value: unknown) => void;
          const result = new Promise((res) => {
            resolve = res;
          });
          staleResolvers.push(resolve);
          return { result, cancel: vi.fn() };
        }
        return {
          result: Promise.resolve({
            _tag: "Success",
            value: overview({ branch: "fresh-branch" }),
          }),
          cancel: vi.fn(),
        };
      },
    );

    // Trigger single-row refresh on Repo One (captures staleResolvers[0]).
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="More actions for Repo One"]')
        ?.click();
    });
    await flush();
    const refreshP1 = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (item) => item.textContent?.includes("Refresh project"),
    );
    await act(async () => refreshP1?.click());
    await flush();
    expect(staleResolvers).toHaveLength(1);

    // Trigger Refresh All -> finishes immediately with "fresh-branch".
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Refresh overview"]')?.click();
    });
    await flush();
    expect(container.querySelector('[data-testid="overview-row-p1"]')?.textContent).toContain(
      "fresh-branch",
    );

    // Delayed older single-row response resolves later -> MUST NOT overwrite "fresh-branch"!
    await act(async () => {
      staleResolvers[0]!({
        _tag: "Success",
        value: overview({ branch: "stale-old-branch" }),
      });
    });
    await flush();
    expect(container.querySelector('[data-testid="overview-row-p1"]')?.textContent).toContain(
      "fresh-branch",
    );
    expect(container.querySelector('[data-testid="overview-row-p1"]')?.textContent).not.toContain(
      "stale-old-branch",
    );
  });

  it("classifies both initial workspace-unavailable errors and failed refreshes over cached clean data as Need Attention with visible errors", async () => {
    let failCleanRefresh = false;
    h.readOverview.mockImplementation(
      (_registry: unknown, target: { readonly input: { readonly projectId: string } }) => {
        if (target.input.projectId === "proj-behind") {
          return {
            result: Promise.reject(new Error("The project workspace is currently unavailable.")),
            cancel: vi.fn(),
          };
        }
        if (target.input.projectId === "proj-clean") {
          if (failCleanRefresh) {
            return {
              result: Promise.reject(new Error("Workspace refresh failed.")),
              cancel: vi.fn(),
            };
          }
          return {
            result: Promise.resolve({ _tag: "Success", value: overview({ health: "clean" }) }),
            cancel: vi.fn(),
          };
        }
        return {
          result: Promise.resolve({
            _tag: "Success",
            value: overview({ isDirty: true, changedCount: 1, health: "something-to-do" }),
          }),
          cancel: vi.fn(),
        };
      },
    );

    await act(async () =>
      root.render(
        <GitManagerRepoOverviewView
          branchSyncDisabledReason={null}
          connected
          environmentId={ENV_1}
          repoOverviewDisabledReason={null}
          stashMergeDisabledReason={null}
          onClose={vi.fn()}
          onOpenProject={vi.fn()}
          onOpenPullRequests={vi.fn()}
        />,
      ),
    );
    await flush();

    const attentionTile = container.querySelector<HTMLButtonElement>(
      '[data-testid="overview-tile-attention"]',
    );
    // proj-behind (initial error -> needs-fixing) + proj-dirty (something-to-do) = 2 need attention.
    expect(attentionTile?.textContent).toContain("2");
    await act(async () => attentionTile?.click());
    expect(container.textContent).toContain("Behind Lib");
    expect(container.textContent).toContain("The project workspace is currently unavailable.");
    expect(container.textContent).not.toContain("Clean App");

    // Now fail refresh on Clean App (which had previously cached clean data)!
    failCleanRefresh = true;
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Refresh overview"]')?.click();
    });
    await flush();

    // All 3 now need attention (2 read errors + 1 dirty), and Clean App MUST show its error visibly (never masked as Clean!).
    expect(attentionTile?.textContent).toContain("3");
    const cleanRow = container.querySelector('[data-testid="overview-row-proj-clean"]');
    expect(cleanRow).not.toBeNull();
    expect(
      cleanRow?.querySelector('[data-testid="overview-row-error-proj-clean"]')?.textContent,
    ).toContain("Needs fixing");
    expect(cleanRow?.textContent).toContain("Workspace refresh failed.");
    expect(
      [...(cleanRow?.querySelectorAll("span") ?? [])].some((span) => span.textContent === "Clean"),
    ).toBe(false);
  });

  it("supports keyboard ArrowDown/Escape navigation on the branch menu and renders AA high-contrast tile labels", async () => {
    await act(async () =>
      root.render(
        <GitManagerRepoOverviewView
          branchSyncDisabledReason={null}
          connected
          environmentId={ENV_1}
          repoOverviewDisabledReason={null}
          stashMergeDisabledReason={null}
          onClose={vi.fn()}
          onOpenProject={vi.fn()}
          onOpenPullRequests={vi.fn()}
        />,
      ),
    );
    await flush();

    // Verify stat tile labels use text-foreground (AA > 10:1 in light & dark).
    const tiles = [
      ...container.querySelectorAll<HTMLButtonElement>('[data-testid^="overview-tile-"]'),
    ];
    expect(tiles.length).toBe(5);
    for (const tileEl of tiles) {
      const spans = tileEl.querySelectorAll("span");
      expect(spans[1]?.className).toContain("text-foreground");
      expect(spans[1]?.className).not.toContain("text-muted-foreground");
    }

    // Open branch menu via trigger button, navigate with ArrowDown, and dismiss with Escape.
    const branchTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Switch branch for Dirty Service"]',
    );
    expect(branchTrigger).not.toBeNull();
    await act(async () => {
      branchTrigger?.focus();
      branchTrigger?.click();
    });
    await flush();

    const menuItems = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    expect(menuItems.length).toBe(3);

    await act(async () => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
      );
    });
    await flush();
    expect(
      menuItems.some(
        (item) => item.hasAttribute("data-highlighted") || document.activeElement === item,
      ),
    ).toBe(true);

    await act(async () => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    await flush();
    expect(document.body.querySelectorAll('[role="menuitem"]').length).toBe(0);
  });

  it("keeps healthy sibling row branch dropdowns and batch sync enabled when another row checkout is unavailable", async () => {
    h.readOverview.mockImplementation(
      (_registry: unknown, target: { readonly input: { readonly projectId: string } }) => {
        if (target.input.projectId === "proj-dirty") {
          return {
            result: Promise.resolve({
              _tag: "Success",
              value: overview({
                isRepo: false,
                branch: null,
                remoteName: null,
                upstream: null,
                upstreamRemoteBranch: null,
                health: "needs-fixing",
                errorMessage: "Project directory is not a Git repository root.",
              }),
            }),
            cancel: vi.fn(),
          };
        }
        return {
          result: Promise.resolve({
            _tag: "Success",
            value: overview({ branch: "main", health: "clean" }),
          }),
          cancel: vi.fn(),
        };
      },
    );

    await act(async () =>
      root.render(
        <GitManagerRepoOverviewView
          branchSyncDisabledReason={null}
          connected
          environmentId={ENV_1}
          repoOverviewDisabledReason={null}
          stashMergeDisabledReason={null}
          onClose={vi.fn()}
          onOpenProject={vi.fn()}
          onOpenPullRequests={vi.fn()}
        />,
      ),
    );
    await flush();

    // Unavailable row disables its own branch dropdown.
    const brokenBranchBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Switch branch for Dirty Service"]',
    );
    expect(brokenBranchBtn?.disabled).toBe(true);

    // Healthy sibling row keeps its branch dropdown and batch sync enabled!
    const healthyBranchBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Switch branch for Clean App"]',
    );
    expect(healthyBranchBtn?.disabled).toBe(false);

    await act(async () => {
      container
        .querySelector<HTMLInputElement>('input[aria-label="Select Clean App for batch sync"]')
        ?.click();
    });
    const batchFetchBtn = container.querySelector<HTMLButtonElement>(
      'button[data-testid="overview-batch-fetch"]',
    );
    expect(batchFetchBtn?.disabled).toBe(false);
  });

  it("never exceeds 4 concurrent in-flight server reads when clicking Refresh while 4 initial reads are still pending", async () => {
    h.projects = [
      project("r1", "Repo 1", "/opaque/r1", ENV_1),
      project("r2", "Repo 2", "/opaque/r2", ENV_1),
      project("r3", "Repo 3", "/opaque/r3", ENV_1),
      project("r4", "Repo 4", "/opaque/r4", ENV_1),
    ];

    let activeServerReads = 0;
    let peakServerReads = 0;
    const serverFinishers: Array<(branch: string) => void> = [];

    h.readOverview.mockImplementation(() => {
      activeServerReads += 1;
      peakServerReads = Math.max(peakServerReads, activeServerReads);
      let resolveResult!: (value: unknown) => void;
      const result = new Promise((res) => {
        resolveResult = res;
      });
      let resolveSettled!: () => void;
      const settled = new Promise<void>((res) => {
        resolveSettled = res;
      });
      let finishedOnServer = false;
      const finishOnServer = (branch: string) => {
        if (finishedOnServer) return;
        finishedOnServer = true;
        activeServerReads -= 1;
        resolveResult({ _tag: "Success", value: overview({ branch }) });
        resolveSettled();
      };
      serverFinishers.push(finishOnServer);
      const cancel = vi.fn(() => {
        // Real `readGitManagerProjectOverview` resolves `result` immediately while the server
        // fiber (`settled`) remains active until the server completes interruption.
        resolveResult({ _tag: "Failure", cause: { _tag: "Interrupt" } });
      });
      return { result, settled, cancel };
    });

    await act(async () =>
      root.render(
        <GitManagerRepoOverviewView
          branchSyncDisabledReason={null}
          connected
          environmentId={ENV_1}
          repoOverviewDisabledReason={null}
          stashMergeDisabledReason={null}
          onClose={vi.fn()}
          onOpenProject={vi.fn()}
          onOpenPullRequests={vi.fn()}
        />,
      ),
    );
    await flush();

    expect(activeServerReads).toBe(4);
    expect(peakServerReads).toBe(4);
    expect(h.readOverview).toHaveBeenCalledTimes(4);

    // Click Refresh while all 4 initial server reads are STILL pending!
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Refresh overview"]')?.click();
    });
    await flush();

    // Peak concurrent in-flight server reads MUST stay <= 4 until superseded server reads settle!
    expect(peakServerReads).toBe(4);
    expect(activeServerReads).toBe(4);
    expect(h.readOverview).toHaveBeenCalledTimes(4);

    // Settle initial 4 server reads -> Refresh reads now launch without exceeding 4!
    for (let idx = 0; idx < 4; idx += 1) {
      await act(async () => {
        serverFinishers[idx]!("stale-branch");
      });
      await flush();
      expect(peakServerReads).toBe(4);
    }

    expect(h.readOverview).toHaveBeenCalledTimes(8);
    expect(peakServerReads).toBe(4);

    for (let idx = 4; idx < 8; idx += 1) {
      await act(async () => {
        serverFinishers[idx]!(`fresh-${idx - 3}`);
      });
    }
    await flush();

    expect(activeServerReads).toBe(0);
    expect(peakServerReads).toBe(4);
    expect(container.querySelector('[data-testid="overview-row-r1"]')?.textContent).toContain(
      "fresh-1",
    );
    expect(container.textContent).not.toContain("stale-branch");
  });

  it("post-sync refresh supersedes only affected rows and never aborts unrelated pending initial loads", async () => {
    h.projects = [
      project("row-a", "Repo A", "/opaque/a", ENV_1),
      project("row-b", "Repo B", "/opaque/b", ENV_1),
    ];

    let resolveRowB!: (value: unknown) => void;
    const cancelRowB = vi.fn();
    let rowAReadCount = 0;

    h.readOverview.mockImplementation(
      (_registry: unknown, target: { readonly input: { readonly projectId: string } }) => {
        if (target.input.projectId === "row-b") {
          return {
            result: new Promise((res) => {
              resolveRowB = res;
            }),
            settled: Promise.resolve(),
            cancel: cancelRowB,
          };
        }
        rowAReadCount += 1;
        return {
          result: Promise.resolve({
            _tag: "Success",
            value: overview({ branch: rowAReadCount === 1 ? "main" : "main-synced" }),
          }),
          settled: Promise.resolve(),
          cancel: vi.fn(),
        };
      },
    );

    await act(async () =>
      root.render(
        <GitManagerRepoOverviewView
          branchSyncDisabledReason={null}
          connected
          environmentId={ENV_1}
          repoOverviewDisabledReason={null}
          stashMergeDisabledReason={null}
          onClose={vi.fn()}
          onOpenProject={vi.fn()}
          onOpenPullRequests={vi.fn()}
        />,
      ),
    );
    await flush();

    // Row A is loaded; Row B is still loading.
    expect(container.querySelector('[data-testid="overview-row-row-a"]')?.textContent).toContain(
      "main",
    );
    expect(container.querySelector('[data-testid="overview-row-row-b"]')?.textContent).toContain(
      "Loading...",
    );

    // Tick Row A and run batch Fetch -> triggers post-sync refresh for Row A only!
    await act(async () => {
      container
        .querySelector<HTMLInputElement>('input[aria-label="Select Repo A for batch sync"]')
        ?.click();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[data-testid="overview-batch-fetch"]')
        ?.click();
    });
    await flush();

    expect(container.querySelector('[data-testid="overview-row-row-a"]')?.textContent).toContain(
      "main-synced",
    );
    // Row B MUST NOT have been aborted by Row A's post-sync refresh!
    expect(cancelRowB).not.toHaveBeenCalled();

    // Row B's original initial read resolves cleanly!
    await act(async () => {
      resolveRowB({
        _tag: "Success",
        value: overview({ branch: "feature/b-loaded", health: "clean" }),
      });
    });
    await flush();

    expect(container.querySelector('[data-testid="overview-row-row-b"]')?.textContent).toContain(
      "feature/b-loaded",
    );
  });

  it("preserves last failure in Need Attention and keeps row ineligible for batch sync while Retry is pending until recovery succeeds", async () => {
    h.projects = [project("proj-clean", "Clean App", "/opaque/clean", ENV_1)];

    let phase: "initial" | "fail" | "retry-pending" = "initial";
    let resolveRetry!: (value: unknown) => void;

    h.readOverview.mockImplementation(() => {
      if (phase === "initial") {
        return {
          result: Promise.resolve({
            _tag: "Success",
            value: overview({ branch: "main", health: "clean" }),
          }),
          settled: Promise.resolve(),
          cancel: vi.fn(),
        };
      }
      if (phase === "fail") {
        return {
          result: Promise.reject(new Error("Workspace refresh failed.")),
          settled: Promise.resolve(),
          cancel: vi.fn(),
        };
      }
      return {
        result: new Promise((res) => {
          resolveRetry = res;
        }),
        settled: Promise.resolve(),
        cancel: vi.fn(),
      };
    });

    await act(async () =>
      root.render(
        <GitManagerRepoOverviewView
          branchSyncDisabledReason={null}
          connected
          environmentId={ENV_1}
          repoOverviewDisabledReason={null}
          stashMergeDisabledReason={null}
          onClose={vi.fn()}
          onOpenProject={vi.fn()}
          onOpenPullRequests={vi.fn()}
        />,
      ),
    );
    await flush();

    const attentionTile = container.querySelector<HTMLButtonElement>(
      '[data-testid="overview-tile-attention"]',
    );
    expect(attentionTile?.textContent).toContain("0");

    // Trigger Refresh which fails -> row enters Need attention with visible error.
    phase = "fail";
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Refresh overview"]')?.click();
    });
    await flush();

    expect(attentionTile?.textContent).toContain("1");
    expect(
      container.querySelector('[data-testid="overview-row-error-proj-clean"]')?.textContent,
    ).toContain("Needs fixing");
    expect(
      container.querySelector('[data-testid="overview-row-error-message-proj-clean"]')?.textContent,
    ).toContain("Workspace refresh failed.");

    // Click Retry and hold the reply pending!
    phase = "retry-pending";
    const retryBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="overview-row-retry-proj-clean"]',
    );
    expect(retryBtn).not.toBeNull();
    await act(async () => retryBtn?.click());
    await flush();

    // While retry is in flight: STILL in Need attention, STILL shows error, STILL disabled Retry!
    expect(attentionTile?.textContent).toContain("1");
    expect(
      container.querySelector('[data-testid="overview-row-error-proj-clean"]')?.textContent,
    ).toContain("Needs fixing");
    expect(
      container.querySelector('[data-testid="overview-row-error-message-proj-clean"]')?.textContent,
    ).toContain("Workspace refresh failed.");
    expect(
      container.querySelector<HTMLButtonElement>('[data-testid="overview-row-retry-proj-clean"]')
        ?.disabled,
    ).toBe(true);

    // Tick the row and run batch Fetch while retry is pending -> MUST be skipped (ineligible)!
    await act(async () => {
      container
        .querySelector<HTMLInputElement>('input[aria-label="Select Clean App for batch sync"]')
        ?.click();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[data-testid="overview-batch-fetch"]')
        ?.click();
    });
    await flush();
    expect(h.runOperation).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="overview-row-outcome-proj-clean"]')?.textContent,
    ).toContain("Workspace refresh failed.");

    // Now resolve the retry cleanly -> error clears and row returns to Clean!
    await act(async () => {
      resolveRetry({
        _tag: "Success",
        value: overview({ branch: "main", health: "clean" }),
      });
    });
    await flush();

    expect(attentionTile?.textContent).toContain("0");
    expect(container.querySelector('[data-testid="overview-row-error-proj-clean"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="overview-row-proj-clean"]')?.textContent,
    ).toContain("Clean");
  });
});
