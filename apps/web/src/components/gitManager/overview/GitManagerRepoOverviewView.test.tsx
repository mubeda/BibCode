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
    const releaseOption = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.includes("release/v2"),
    );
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
});
