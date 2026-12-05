// @vitest-environment happy-dom

import {
  AVAILABLE_CONNECTION_STATE,
  type SupervisorConnectionState,
} from "@bibcode/client-runtime/connection";
import type {
  GitManagerRefsSnapshot,
  GitManagerStashEntry,
  ServerConfig,
  VcsStatusResult,
} from "@bibcode/contracts";
import { makeTestExecutionEnvironmentCapabilities } from "@bibcode/shared/testSupport";
import * as Cause from "effect/Cause";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useGitManagerStore } from "../../gitManagerStore";
import {
  GIT_MANAGER_BRANCH_SYNC_DISABLED_REASON,
  GIT_MANAGER_MERGE_INTO_DISABLED_REASON,
  GIT_MANAGER_STASH_MERGE_DISABLED_REASON,
} from "./gitManagerAvailability";

const h = vi.hoisted(() => ({
  connectionState: null as SupervisorConnectionState | null,
  serverConfig: null as ServerConfig | null,
  project: {
    id: "project-1",
    environmentId: "environment-1",
    title: "Repository",
    workspaceRoot: "/opaque/main",
  } as Record<string, unknown> | null,
  catalog: null as Record<string, unknown> | null,
  catalogPending: false,
  queryAtoms: [] as Array<{ kind: string; cwd?: string } | null>,
  effects: [] as Array<() => void | (() => void)>,
  activeSubscriptions: 0,
  catalogAtom: vi.fn((args: { input: { projectId: string } }) => ({
    kind: "catalog",
    projectId: args.input.projectId,
  })),
  signalAtom: vi.fn((args: { input: { cwd: string } }) => ({
    kind: "signal",
    cwd: args.input.cwd,
  })),
  refsAtom: vi.fn((args: { input: { cwd: string } }) => ({
    kind: "refs",
    cwd: args.input.cwd,
  })),
  stashesAtom: vi.fn((args: { input: { cwd: string } }) => ({
    kind: "stashes",
    cwd: args.input.cwd,
  })),
  statusAtom: vi.fn((args: { input: { cwd: string } }) => ({
    kind: "status",
    cwd: args.input.cwd,
  })),
  listPullRequests: vi.fn((args: { input: { cwd: string } }) => ({
    kind: "provider",
    cwd: args.input.cwd,
  })),
  toolbarProps: [] as Array<Record<string, unknown>>,
  historyProps: [] as Array<Record<string, unknown>>,
  overviewProps: [] as Array<Record<string, unknown>>,

  tagsViewProps: [] as Array<Record<string, unknown>>,
  refsSnapshot: null as GitManagerRefsSnapshot | null,
  mergePreview: null as Record<string, unknown> | null,
  status: null as VcsStatusResult | null,
  /** A failed status read: its message, with `status` left at its last answer. */
  statusError: null as string | null,
  refsError: null as string | null,
  stashes: null as ReadonlyArray<GitManagerStashEntry> | null,
  refreshed: [] as string[],
  signalGeneration: 1 as number | null,
  runOperation: vi.fn((_registry: unknown, _target: unknown, _onEvent: unknown) => ({
    result: new Promise(() => undefined),
    cancel: vi.fn(),
  })),
  branchDialogProps: [] as Array<Record<string, unknown>>,
  historyTagDialogProps: [] as Array<Record<string, unknown>>,
  runSignIn: vi.fn((_registry: unknown, _target: unknown) => ({
    result: Promise.resolve({
      _tag: "Success",
      value: { outcome: "signedIn", message: "Signed in." },
      waiting: false,
    }),
    cancel: vi.fn(),
  })),
}));

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useEffect: (effect: () => void | (() => void)) => h.effects.push(effect),
}));

vi.mock("../../state/entities", () => ({
  useProject: () => h.project,
  useServerConfigs: () =>
    new Map(h.serverConfig === null ? [] : [["environment-1", h.serverConfig]]),
  useThreadShellsForProjectRefs: () => [],
}));

vi.mock("../../state/environments", () => ({
  useEnvironmentConnectionState: () => ({ data: h.connectionState }),
  useEnvironment: () => ({ label: "Local" }),
}));

vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (atom: { kind: string; cwd?: string } | null) => {
    h.queryAtoms.push(atom);
    if (atom !== null) {
      h.effects.push(() => {
        h.activeSubscriptions += 1;
        return () => {
          h.activeSubscriptions -= 1;
        };
      });
    }
    const data =
      atom?.kind === "catalog"
        ? h.catalog
        : atom?.kind === "refs"
          ? h.refsSnapshot
          : atom?.kind === "status"
            ? h.status
            : atom?.kind === "signal"
              ? { generation: h.signalGeneration }
              : atom?.kind === "stashes"
                ? h.stashes
                : atom?.kind === "preview"
                  ? h.mergePreview
                  : null;
    // Automatic re-reads record the same way as refreshes.
    const refresh = () => {
      if (atom !== null) h.refreshed.push(atom.kind);
    };
    const error =
      atom?.kind === "status" ? h.statusError : atom?.kind === "refs" ? h.refsError : null;
    return {
      data,
      error,
      isPending: atom?.kind === "catalog" && h.catalogPending,
      refresh,
      revalidate: refresh,
      requiresRetry: false,
      emission:
        error !== null
          ? { _tag: "Failure", cause: Cause.fail(new Error(error)) }
          : data === null
            ? { _tag: "Initial" }
            : { _tag: "Success", value: data },
    };
  },
}));

vi.mock("../../state/worktrees", () => ({
  worktreeEnvironment: { catalog: h.catalogAtom },
}));

vi.mock("../../state/vcs", () => ({
  vcsEnvironment: {
    status: h.statusAtom,
    refreshStatus: { label: "test:refresh-status" },
    stageFiles: { label: "test:stage-files" },
    unstageFiles: { label: "test:unstage-files" },
  },
}));

vi.mock("../../state/gitManager", () => ({
  gitManagerEnvironment: {
    signalWithDegradedFocusRefresh: h.signalAtom,
    getRefs: h.refsAtom,
    getStashes: h.stashesAtom,
    getCommits: () => ({ kind: "commits" }),
    previewMerge: () => ({ kind: "preview" }),
    listPullRequests: h.listPullRequests,
    commit: { label: "test:commit" },
    undoCommit: { label: "test:undo-commit" },
    discard: { label: "test:discard" },
  },
  runGitManagerOperation: h.runOperation,
  runGitSignIn: h.runSignIn,
}));

vi.mock("../../state/sourceControlActions", () => ({
  useGitStackedAction: () => ({
    run: vi.fn(),
    isPending: false,
    error: null,
  }),
}));

vi.mock("../ui/tabs", () => ({
  Tabs: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  TabsList: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  TabsPanel: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  TabsTab: ({ children }: { children: React.ReactNode }) => <button>{children}</button>,
}));

vi.mock("./GitManagerToolbar", () => ({
  GitManagerToolbar: (props: Record<string, unknown>) => {
    h.toolbarProps.push(props);
    const branchSnapshot = (
      props.sharedRefs as { data?: GitManagerRefsSnapshot | null } | undefined
    )?.data;
    const currentBranch = branchSnapshot?.localBranches.find((b) => b.current)?.name ?? null;
    const mergeMainLabel = `Merge ${currentBranch ?? "branch"} into…`;
    const renderAction = (
      label: string,
      onClick: unknown,
      disabledReason: unknown,
      enabledTitle: string,
      ariaLabel?: string,
    ) => {
      const reason = typeof disabledReason === "string" ? disabledReason : null;
      const descId = reason === null ? undefined : `mock-toolbar-${label.replace(/\W+/g, "-")}`;
      return (
        <>
          <span title={reason ?? undefined}>
            <button
              aria-describedby={descId}
              aria-label={ariaLabel}
              disabled={reason !== null}
              title={reason === null ? enabledTitle : undefined}
              type="button"
              onClick={onClick as (() => void) | undefined}
            >
              {label}
            </button>
          </span>
          {reason === null ? null : (
            <span className="sr-only" id={descId}>
              {reason}
            </span>
          )}
        </>
      );
    };
    return (
      <div data-testid="git-manager-toolbar">
        {props.branchSyncDisabledReason as React.ReactNode}
        {props.stashMergeDisabledReason as React.ReactNode}
        {props.tagDisabledReason as React.ReactNode}
        {renderAction(
          "Search Git actions",
          props.onOpenCommandSearch,
          null,
          "Search Git actions",
          "Search Git actions",
        )}
        {renderAction(
          "New branch",
          props.onNewBranch,
          props.newBranchDisabledReason ?? null,
          `Create a branch from ${currentBranch ?? "the current HEAD"}`,
        )}
        {renderAction(
          mergeMainLabel,
          props.onMergeCurrentIntoBranch,
          props.mergeCurrentIntoDisabledReason ?? null,
          `Merge ${currentBranch} into another local branch`,
          `Merge ${currentBranch ?? "selected branch"} into another branch`,
        )}
        {renderAction(
          "Merge…",
          props.onOpenMergeDialog,
          props.mergeDisabledReason ?? null,
          "Merge one branch into another",
        )}
        {renderAction(
          "Rebase…",
          props.onOpenRebaseDialog,
          props.rebaseDisabledReason ?? null,
          "Rebase the current branch onto another branch",
        )}
      </div>
    );
  },
}));

vi.mock("./history/GitManagerHistoryView", () => ({
  GitManagerHistoryView: (props: Record<string, unknown>) => {
    h.historyProps.push(props);
    return <div data-testid="git-manager-history" />;
  },
}));

vi.mock("./tags/GitManagerTagsView", () => ({
  GitManagerTagsView: (props: Record<string, unknown>) => {
    h.tagsViewProps.push(props);
    return <div data-testid="git-manager-tags" />;
  },
}));

vi.mock("./dialogs/GitManagerBranchDialogs", () => ({
  GitManagerBranchDialogs: (props: Record<string, unknown>) => {
    h.branchDialogProps.push(props);
    return props.dialog === null ? null : <div role="dialog">History branch dialog</div>;
  },
}));

vi.mock("./tags/GitManagerTagDialog", () => ({
  GitManagerTagDialog: (props: Record<string, unknown>) => {
    h.historyTagDialogProps.push(props);
    return props.open === true ? <div role="dialog">History tag dialog</div> : null;
  },
}));

vi.mock("./overview/GitManagerRepoOverviewView", () => ({
  GitManagerRepoOverviewView: (props: Record<string, unknown>) => {
    h.overviewProps.push(props);
    return <div data-testid="git-manager-repo-overview" />;
  },
}));

import { GitManagerPanel } from "./GitManagerPanel";
import { expectLoadingModel } from "~/components/ui/loading-state.testing";

const projectRef = {
  environmentId: "environment-1",
  projectId: "project-1",
} as never;

function config(
  gitManagerReads: boolean,
  overrides: Parameters<typeof makeTestExecutionEnvironmentCapabilities>[0] = {},
): ServerConfig {
  return {
    environment: {
      capabilities: makeTestExecutionEnvironmentCapabilities({
        gitManagerReads,
        gitManagerCommitSearch: true,
        gitManagerBranchSyncOperations: true,
        gitManagerStashMergeOperations: true,
        gitManagerRewriteOperations: true,
        gitManagerTagOperations: true,
        gitManagerLiveSignal: true,
        gitManagerMergeIntoOperations: true,
        gitManagerPullRequests: true,
        gitManagerSetUpstream: true,
        gitManagerBranchCompare: true,
        gitManagerWorktreeLifecycle: true,
        gitManagerStashKeepIndex: true,
        gitManagerReflog: true,
        gitManagerRepoOverview: true,
        ...overrides,
      }),
    },
  } as ServerConfig;
}

function connection(overrides: Partial<SupervisorConnectionState>): SupervisorConnectionState {
  return { ...AVAILABLE_CONNECTION_STATE, ...overrides };
}

function renderPanel(): string {
  h.effects.length = 0;
  h.queryAtoms.length = 0;
  h.toolbarProps.length = 0;
  h.historyProps.length = 0;
  h.overviewProps.length = 0;
  h.tagsViewProps.length = 0;
  return renderToStaticMarkup(<GitManagerPanel projectRef={projectRef} />);
}

function refsSnapshot(overrides: Partial<GitManagerRefsSnapshot> = {}): GitManagerRefsSnapshot {
  return {
    generation: 1,
    headRef: "main",
    detachedSha: null,
    isDirty: false,
    defaultBranch: "main",
    remotes: ["origin"],
    localBranches: [
      {
        name: "main",
        tipSha: "a".repeat(40),
        upstream: "origin/main",
        ahead: 1,
        behind: 0,
        current: true,
        isDefault: true,
        worktreePath: "/opaque/main",
        blocked: [],
      },
      {
        name: "feature/base",
        tipSha: "f".repeat(40),
        upstream: null,
        ahead: 0,
        behind: 0,
        current: false,
        isDefault: false,
        worktreePath: null,
        blocked: [],
      },
    ],
    remoteBranches: [],
    tags: [],
    worktrees: [],
    inProgressOperation: null,
    conflictedPaths: [],
    ...overrides,
  };
}

function vcsStatus(hasWorkingTreeChanges: boolean): VcsStatusResult {
  return {
    isRepo: true,
    sourceControlProvider: { kind: "github", name: "GitHub", baseUrl: "https://github.com" },
    hasPrimaryRemote: true,
    isDefaultRef: true,
    refName: "main",
    defaultRefName: "main",
    hasWorkingTreeChanges,
    workingTree: { files: [], insertions: 0, deletions: 0 },
    hasUpstream: true,
    aheadCount: 0,
    behindCount: 0,
    pr: null,
  } as VcsStatusResult;
}

beforeEach(() => {
  h.connectionState = connection({
    desired: true,
    phase: "connected",
    network: "online",
  });
  h.serverConfig = config(true);
  h.project = {
    id: "project-1",
    environmentId: "environment-1",
    title: "Repository",
    workspaceRoot: "/opaque/main",
  };
  h.catalogPending = false;
  h.catalog = {
    worktrees: [
      { path: "/opaque/main", branch: "main", isPrimary: true },
      { path: "/opaque/worktree", branch: "feature", isPrimary: false },
    ],
  };
  h.activeSubscriptions = 0;
  h.refsSnapshot = refsSnapshot();
  h.mergePreview = null;
  h.status = vcsStatus(false);
  h.statusError = null;
  h.refsError = null;
  h.stashes = null;
  h.refreshed.length = 0;
  h.signalGeneration = 1;
  h.catalogAtom.mockClear();
  h.signalAtom.mockClear();
  h.refsAtom.mockClear();
  h.stashesAtom.mockClear();
  h.statusAtom.mockClear();
  h.listPullRequests.mockClear();
  h.runOperation.mockClear();
  h.historyProps.length = 0;
  h.overviewProps.length = 0;
  h.tagsViewProps.length = 0;
  h.branchDialogProps.length = 0;
  h.historyTagDialogProps.length = 0;
  useGitManagerStore.setState({ byProjectKey: {} });
});

const REMOTE_PUSH_GUIDANCE =
  "Push ran on the remote server example-server. In a terminal on example-server, open this repository as the user that runs BiBCode and run `git push` to sign in to Git. Then retry the push in BiBCode.";
const GIT_USERNAME_LINE =
  "fatal: could not read Username for 'https://gitlab.example.test': terminal prompts disabled";
const REMOTE_PUSH_FAILURE = `${REMOTE_PUSH_GUIDANCE}\n\n${GIT_USERNAME_LINE}`;

/** The element showing the failure keeps both paragraphs on their own lines. */
function expectMultiLineFailure(root: ParentNode): void {
  const shown = [...root.querySelectorAll("p")].find((element) =>
    element.textContent?.includes(REMOTE_PUSH_GUIDANCE),
  );
  expect(shown?.textContent).toContain(REMOTE_PUSH_FAILURE);
  expect(shown?.classList).toContain("whitespace-pre-line");
  expect(shown?.classList).toContain("select-text");
}

describe("GitManagerPanel", () => {
  it("reports catalog loading only until the first live snapshot", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    useGitManagerStore.getState().setActiveTab(projectRef, "worktrees");
    h.catalogPending = true;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
      expect(h.toolbarProps.at(-1)).toMatchObject({ catalogPending: false });
      h.catalog = null;
      await act(async () =>
        root.render(
          <GitManagerPanel
            projectRef={{ environmentId: "environment-1", projectId: "project-1" } as never}
          />,
        ),
      );
      expect(h.toolbarProps.at(-1)).toMatchObject({ catalogPending: true });
    } finally {
      await act(async () => root.unmount());
      container.remove();
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    }
  });

  it("renders the disconnected reason and starts no RPC-backed atom", () => {
    h.connectionState = connection({
      desired: false,
      phase: "available",
      network: "online",
    });

    const markup = renderPanel();

    expect(markup).toContain("This environment is disconnected.");
    expect(h.catalogAtom).not.toHaveBeenCalled();
    expect(h.signalAtom).not.toHaveBeenCalled();
    expect(h.queryAtoms).toEqual([null, null, null]);
  });

  it("shows a loading status, not the unavailable card, while the environment is pending", () => {
    h.connectionState = connection({ desired: true, phase: "connecting", stage: "synchronizing" });
    const markup = renderPanel();

    const host = document.createElement("div");
    host.innerHTML = markup;
    expectLoadingModel(host, ["This environment is synchronizing."]);
    expect(markup).not.toContain("Git Manager Unavailable");
  });

  it("keeps the unavailable card for disconnected and unsupported environments", () => {
    h.connectionState = connection({ desired: false, phase: "available", network: "online" });
    const disconnected = renderPanel();
    expect(disconnected).toContain("Git Manager Unavailable");
    expect(disconnected).toContain("This environment is disconnected.");

    h.connectionState = connection({ desired: true, phase: "connected", network: "online" });
    h.serverConfig = config(false);
    const unsupported = renderPanel();
    expect(unsupported).toContain("Git Manager Unavailable");
    expect(unsupported).toContain("Missing capability: gitManagerReads");
  });

  it("keeps Waiting for project data as the unavailable card", () => {
    h.project = null;
    expect(renderPanel()).toContain("Waiting for project data.");
  });

  it("tells the Tags view refs are pending only until they arrive or fail", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    useGitManagerStore.getState().setActiveTab(projectRef, "tags");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const pending = async () => {
      h.tagsViewProps.length = 0;
      await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
      return h.tagsViewProps.at(-1)?.refsPending;
    };

    try {
      h.refsSnapshot = null;
      expect(await pending()).toBe(true);
      h.refsSnapshot = refsSnapshot();
      await act(async () => root.unmount());
      const next = createRoot(container);
      h.tagsViewProps.length = 0;
      await act(async () => next.render(<GitManagerPanel projectRef={projectRef} />));
      expect(h.tagsViewProps.at(-1)?.refsPending).toBe(false);
      await act(async () => next.unmount());
      // A refs failure is not "still loading".
      h.refsSnapshot = null;
      h.refsError = "Could not read refs.";
      const failed = createRoot(container);
      h.tagsViewProps.length = 0;
      await act(async () => failed.render(<GitManagerPanel projectRef={projectRef} />));
      expect(h.tagsViewProps.at(-1)?.refsPending).toBe(false);
      expect(h.tagsViewProps.at(-1)?.refsError).toBe("Could not read refs.");
      expect(h.tagsViewProps.at(-1)?.refsLoaded).toBe(false);
      await act(async () => failed.unmount());
    } finally {
      container.remove();
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    }
  });

  it("renders tabs and targets the selected checkout only while ready", () => {
    useGitManagerStore
      .getState()
      .setSelectedWorktree(
        { environmentId: "environment-1", projectId: "different-project" } as never,
        "/opaque/different-worktree",
      );
    const markup = renderPanel();

    expect(markup).toContain("Commit");
    expect(markup).toContain("Graph");
    expect(markup).toContain("Tags");
    // Catalog is active-tab gated: zero reads while the Worktrees tab is inactive.
    expect(h.catalogAtom).not.toHaveBeenCalled();
    expect(h.signalAtom).toHaveBeenCalledWith(
      expect.objectContaining({ input: { cwd: "/opaque/main" } }),
    );
    expect(h.toolbarProps[0]).toMatchObject({
      mainCheckoutCwd: "/opaque/main",
      selectedWorktreeCwd: "/opaque/main",
    });
    (h.toolbarProps[0]?.onSelectedWorktreeChange as ((cwd: string) => void) | undefined)?.(
      "/opaque/worktree",
    );
    expect(useGitManagerStore.getState().selectViewState(projectRef).selectedWorktreeCwd).toBe(
      "/opaque/worktree",
    );
  });

  it.each([
    [
      "gitManagerBranchSyncOperations",
      "This environment does not support Git Manager branch and sync operations.",
    ],
    [
      "gitManagerStashMergeOperations",
      "This environment does not support Git Manager stash and merge operations.",
    ],
    [
      "gitManagerRewriteOperations",
      "This environment does not support Git Manager rewrite operations.",
    ],
    ["gitManagerTagOperations", "This environment does not support Git Manager tag operations."],
  ] as const)("degrades only the %s surface and renders its reason", (capability, reason) => {
    h.serverConfig = config(true, { [capability]: false });

    const markup = renderPanel();

    expect(markup).toContain(reason);
    expect(markup).toContain("Commit");
    expect(markup).toContain("Graph");
    expect(markup).not.toContain("Git Manager Unavailable");
    expect(h.refsAtom).toHaveBeenCalled();
  });

  it("degrades only the gitManagerPullRequests surface and reports its reason in command search", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    h.serverConfig = config(true, { gitManagerPullRequests: false });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
      const searchBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Search Git actions"]',
      );
      expect(searchBtn).not.toBeNull();
      await act(async () => searchBtn!.click());
      expect(document.body.textContent).toContain(
        "This environment does not support Git Manager pull request operations.",
      );
      expect(container.textContent).toContain("Commit");
      expect(container.textContent).toContain("Graph");
      expect(container.textContent).not.toContain("Git Manager Unavailable");
      expect(h.refsAtom).toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    }
  });

  it("passes commitSearchDisabledReason and refsSnapshot to History when gitManagerCommitSearch is false", () => {
    h.serverConfig = config(true, { gitManagerCommitSearch: false });

    const markup = renderPanel();

    expect(markup).toContain("Graph");
    expect(markup).not.toContain("Git Manager Unavailable");
    expect(h.historyProps.at(-1)?.commitSearchDisabledReason).toBe(
      "Requires a newer BiBCode server",
    );
    expect(h.historyProps.at(-1)?.refsSnapshot).toEqual(h.refsSnapshot);
    expect(h.historyProps.at(-1)?.onRefreshRefs).toBeTypeOf("function");
  });

  it("uses explicit reads without a live subscription or timer when live updates are unsupported", () => {
    const setIntervalSpy = vi.spyOn(window, "setInterval");
    const setTimeoutSpy = vi.spyOn(window, "setTimeout");
    h.serverConfig = config(true, { gitManagerLiveSignal: false });

    try {
      const markup = renderPanel();

      expect(markup).toContain(
        "This environment does not support Git Manager live updates. Use Refresh to load new repository data.",
      );
      expect(markup).toContain("Commit");
      expect(markup).toContain("Graph");
      expect(h.signalAtom).not.toHaveBeenCalled();
      expect(h.refsAtom).toHaveBeenCalled();
      expect(setIntervalSpy).not.toHaveBeenCalled();
      expect(setTimeoutSpy).not.toHaveBeenCalled();
    } finally {
      setIntervalSpy.mockRestore();
      setTimeoutSpy.mockRestore();
    }
  });

  it("releases every server subscription when the panel unmounts", () => {
    renderPanel();
    const expectedSubscriptions = h.queryAtoms.filter((atom) => atom !== null).length;
    const cleanups = h.effects.map((effect) => effect()).filter((value) => value !== undefined);

    expect(h.activeSubscriptions).toBe(expectedSubscriptions);
    for (const cleanup of cleanups) cleanup?.();
    expect(h.activeSubscriptions).toBe(0);
  });

  it("does not mount the provider pane while it is disabled", () => {
    expect(renderPanel()).not.toContain("Pull requests and checks");
    expect(h.listPullRequests).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a GitHub host",
      { kind: "github", name: "Forge", baseUrl: "https://forge.invalid" },
      "pull requests",
      "Pull requests",
    ],
    [
      "a GitLab host",
      { kind: "gitlab", name: "Forge", baseUrl: "https://forge.invalid" },
      "merge requests",
      "Merge requests",
    ],
    ["a status without a provider", undefined, "pull requests", "Pull requests"],
  ] as const)(
    "toggles the provider pane for %s using its vocabulary without requesting data",
    async (_label, sourceControlProvider, plural, title) => {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
      h.status = { ...vcsStatus(false), sourceControlProvider };
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);

      try {
        await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));

        const openSearchAndFind = async (label: string) => {
          const searchBtn = container.querySelector<HTMLButtonElement>(
            'button[aria-label="Search Git actions"]',
          );
          expect(searchBtn).not.toBeNull();
          await act(async () => searchBtn!.click());
          return [...document.body.querySelectorAll<HTMLElement>('[role="option"], button')].find(
            (el) => el.textContent?.includes(label),
          );
        };

        const showAction = await openSearchAndFind(`Show ${plural}`);
        expect(showAction).toBeDefined();
        expect(container.querySelector(`section[aria-label="${title} and checks"]`)).toBeNull();
        expect(h.listPullRequests).not.toHaveBeenCalled();
        await act(async () => showAction!.click());

        expect(container.textContent).toContain(`${title} and checks`);
        expect(container.textContent).toContain("load only when you choose Refresh");
        expect(h.listPullRequests).not.toHaveBeenCalled();

        const refresh = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
          (button) => button.textContent?.includes("Refresh"),
        );
        expect(refresh).toBeDefined();
        await act(async () => refresh?.click());

        expect(h.listPullRequests).toHaveBeenCalledOnce();
        const hideAction = await openSearchAndFind(`Hide ${plural}`);
        expect(hideAction).toBeDefined();
        await act(async () => hideAction!.click());
        expect(container.querySelector(`section[aria-label="${title} and checks"]`)).toBeNull();
        expect(h.listPullRequests).toHaveBeenCalledOnce();
      } finally {
        await act(async () => root.unmount());
        container.remove();
        (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
      }
    },
  );

  it.each([
    ["has not answered", null],
    ["failed", "Git status failed."],
  ] as const)(
    "names requests neutrally in the toggle and the pane while status %s",
    async (_state, statusError) => {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
      h.status = null;
      h.statusError = statusError;
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);

      try {
        await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));

        const searchBtn = container.querySelector<HTMLButtonElement>(
          'button[aria-label="Search Git actions"]',
        );
        expect(searchBtn).not.toBeNull();
        await act(async () => searchBtn!.click());
        const toggle = [
          ...document.body.querySelectorAll<HTMLElement>('[role="option"], button'),
        ].find((el) => el.textContent?.includes("Show change requests"));
        expect(toggle).toBeDefined();
        await act(async () => toggle!.click());

        const pane = container.querySelector('section[aria-label="Change requests and checks"]');
        expect(pane?.querySelector("h2")?.textContent).toBe("Change requests and checks");
        expect(pane?.textContent).toContain("Create change request");
        // The host is still unnamed, so no surface in the panel uses a host's noun.
        expect(container.textContent).not.toMatch(/pull requests?|merge requests?/i);
        expect(h.listPullRequests).not.toHaveBeenCalled();
      } finally {
        await act(async () => root.unmount());
        container.remove();
        (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
      }
    },
  );

  it("opens the multi-commit dialog when History chooses an operation", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    useGitManagerStore.getState().setActiveTab(projectRef, "history");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
      const historyProps = h.historyProps.at(-1);
      expect(historyProps).toBeDefined();
      const onAction = historyProps?.onAction;
      expect(onAction).toBeTypeOf("function");

      await act(async () =>
        (onAction as (action: unknown) => void)({
          _tag: "cherry-pick",
          shas: ["b".repeat(40)],
        }),
      );

      expect(document.body.textContent).toContain("Cherry-Pick in Progress");
      expect(h.runOperation).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          input: expect.objectContaining({ _tag: "cherry-pick", shas: ["b".repeat(40)] }),
        }),
        expect.any(Function),
      );
    } finally {
      await act(async () => root.unmount());
      container.remove();
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    }
  });

  it("opens on History, or on Changes while a merge is pending", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    // The React mock collects effects; flush the ones a mount registered.
    const openManager = async () => {
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
      await act(async () => {
        for (const effect of h.effects.splice(0)) effect();
      });
      const tab = useGitManagerStore.getState().selectViewState(projectRef).activeTab;
      await act(async () => root.unmount());
      container.remove();
      return tab;
    };

    try {
      // A tab picked last time does not carry over: the manager opens on History.
      useGitManagerStore.getState().setActiveTab(projectRef, "changes");
      expect(await openManager()).toBe("history");

      h.refsSnapshot = refsSnapshot({
        inProgressOperation: { kind: "merge", current: null, total: null },
        conflictedPaths: ["src/conflicted.bin"],
      });
      expect(await openManager()).toBe("changes");

      h.refsSnapshot = refsSnapshot({
        inProgressOperation: { kind: "rebase", current: 1, total: 2 },
      });
      expect(await openManager()).toBe("history");
    } finally {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    }
  });

  it("moves from Changes to History when the checkout becomes clean", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    h.effects.length = 0;
    h.status = vcsStatus(true);
    useGitManagerStore.getState().setActiveTab(projectRef, "changes");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
      await act(async () => {
        for (const effect of h.effects.splice(0)) effect();
      });
      expect(useGitManagerStore.getState().selectViewState(projectRef).activeTab).toBe("changes");

      h.status = vcsStatus(false);
      h.signalGeneration = 2;
      await act(async () =>
        root.render(
          <GitManagerPanel
            projectRef={{ environmentId: "environment-1", projectId: "project-1" } as never}
          />,
        ),
      );
      await act(async () => {
        for (const effect of h.effects.splice(0)) effect();
      });

      expect(useGitManagerStore.getState().selectViewState(projectRef).activeTab).toBe("history");
    } finally {
      await act(async () => root.unmount());
      container.remove();
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    }
  });

  it("reads stashes only while the Stash tab is active, then on each signal change", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const stash = (index: number): GitManagerStashEntry => ({
      index,
      sha: String(index).repeat(40),
      message: `WIP ${index}`,
      committedAtMs: index,
      parents: [],
      files: [],
    });
    h.effects.length = 0;
    h.stashes = [stash(1), stash(2)];
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const flushEffects = () =>
      act(async () => {
        for (const effect of h.effects.splice(0)) effect();
      });
    const renderPanelState = async () => {
      await act(async () =>
        root.render(
          <GitManagerPanel
            projectRef={{ environmentId: "environment-1", projectId: "project-1" } as never}
          />,
        ),
      );
      await flushEffects();
    };
    const bumpSignal = async (generation: number) => {
      h.signalGeneration = generation;
      await renderPanelState();
    };

    try {
      await renderPanelState();
      // An inactive Stash tab reads no stashes even across a signal change.
      expect(useGitManagerStore.getState().selectViewState(projectRef).activeTab).toBe("history");
      h.refreshed.length = 0;
      await bumpSignal(2);
      expect(h.refreshed).toEqual(["refs"]);
      expect(h.stashesAtom).not.toHaveBeenCalled();

      // Selecting the Stash tab mounts the stash query once without an extra refresh.
      h.refreshed.length = 0;
      await act(async () => useGitManagerStore.getState().setActiveTab(projectRef, "stash"));
      await renderPanelState();
      expect(h.stashesAtom).toHaveBeenCalledWith(
        expect.objectContaining({ input: { cwd: "/opaque/main" } }),
      );
      expect(h.refreshed).not.toContain("stashes");

      // An external `git stash push` bumps the signal while the Stash tab is active.
      h.refreshed.length = 0;
      h.stashes = [stash(3), stash(1), stash(2)];
      await bumpSignal(3);
      expect(h.refreshed).toEqual(expect.arrayContaining(["refs", "stashes"]));
    } finally {
      await act(async () => root.unmount());
      container.remove();
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    }
  });

  it("does not re-read a just-mounted stash list when the signal (re)subscribes", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    h.effects.length = 0;
    h.stashes = [];
    h.signalGeneration = null;
    useGitManagerStore.getState().setActiveTab(projectRef, "stash");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const flushEffects = () =>
      act(async () => {
        for (const effect of h.effects.splice(0)) effect();
      });
    const renderWithSignal = async (generation: number) => {
      h.signalGeneration = generation;
      await act(async () =>
        root.render(
          <GitManagerPanel
            projectRef={{ environmentId: "environment-1", projectId: "project-1" } as never}
          />,
        ),
      );
      await flushEffects();
    };

    try {
      await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
      await flushEffects();
      expect(h.stashesAtom).toHaveBeenCalled();
      // The first generation after (re)subscribing is covered by the mount read.
      h.refreshed.length = 0;
      await renderWithSignal(5);
      expect(h.refreshed).not.toContain("stashes");
      // The next generation is a real change and re-reads the open list.
      await renderWithSignal(6);
      expect(h.refreshed).toContain("stashes");
    } finally {
      await act(async () => root.unmount());
      container.remove();
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    }
  });

  it("reads no stashes while the Stash tab is inactive or stash operations are unavailable", () => {
    h.stashes = [];
    expect(renderPanel()).not.toContain("WIP ");
    expect(h.stashesAtom).not.toHaveBeenCalled();
    useGitManagerStore.getState().setActiveTab(projectRef, "stash");
    h.serverConfig = config(true, { gitManagerStashMergeOperations: false });
    expect(renderPanel()).toContain(GIT_MANAGER_STASH_MERGE_DISABLED_REASON);
    expect(h.stashesAtom).not.toHaveBeenCalled();
  });

  it("mounts the conflict list for an externally conflicted history operation", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    h.refsSnapshot = refsSnapshot({
      inProgressOperation: { kind: "cherry-pick", current: 1, total: 2 },
      conflictedPaths: ["src/conflicted.bin"],
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));

      expect(document.body.querySelector('section[aria-label="Conflicted files"]')).not.toBeNull();
      expect(document.body.textContent).toContain("src/conflicted.bin");
      const resolve = document.body.querySelector<HTMLButtonElement>(
        '[aria-label="Resolve src/conflicted.bin with theirs"]',
      );
      expect(resolve).not.toBeNull();
      await act(async () => resolve?.click());
      expect(h.runOperation).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          input: expect.objectContaining({
            _tag: "resolve-conflict",
            path: "src/conflicted.bin",
            side: "theirs",
          }),
        }),
        expect.any(Function),
      );
    } finally {
      await act(async () => root.unmount());
      container.remove();
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    }
  });

  it("leaves an external non-conflicted operation in the existing resumable strip", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    h.refsSnapshot = refsSnapshot({
      inProgressOperation: { kind: "rebase", current: 1, total: 2 },
      conflictedPaths: [],
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));

      expect(document.body.textContent).toContain("Rebase underway");
      expect(document.body.textContent).not.toContain("Rebase in Progress");
    } finally {
      await act(async () => root.unmount());
      container.remove();
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    }
  });

  it("keeps reset behind a destructive confirmation before dispatching", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    useGitManagerStore.getState().setActiveTab(projectRef, "history");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const sha = "c".repeat(40);

    try {
      await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
      const onAction = h.historyProps.at(-1)?.onAction;
      expect(onAction).toBeTypeOf("function");
      await act(async () => (onAction as (action: unknown) => void)({ _tag: "reset", sha }));

      expect(document.body.textContent).toContain("Reset to ccccccc?");
      expect(h.runOperation).not.toHaveBeenCalled();
      const hardReset = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent === "Discard Changes and Reset",
      );
      expect(hardReset?.className).toContain("destructive");

      await act(async () => hardReset?.click());
      expect(h.runOperation).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          input: expect.objectContaining({ _tag: "reset", mode: "hard", sha }),
        }),
        expect.any(Function),
      );
    } finally {
      await act(async () => root.unmount());
      container.remove();
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    }
  });

  it("a failed push in history shows the multi-line message", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    useGitManagerStore.getState().setActiveTab(projectRef, "history");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const failed = {
      _tag: "failed",
      operation: "push",
      code: "authentication",
      message: REMOTE_PUSH_FAILURE,
      blocked: null,
    };
    h.runOperation.mockImplementation((_registry, _target, onEvent) => {
      (onEvent as (event: unknown) => void)(failed);
      return {
        result: Promise.resolve({ _tag: "Success", value: failed, waiting: false }),
        cancel: vi.fn(),
      };
    });
    try {
      await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
      const onAction = h.historyProps.at(-1)?.onAction as (action: unknown) => void;
      await act(async () => onAction({ _tag: "revert", sha: "d".repeat(40) }));
      await act(async () => {
        for (const effect of h.effects.splice(0)) effect();
      });
      expectMultiLineFailure(container);
    } finally {
      h.runOperation.mockReset();
      h.runOperation.mockImplementation(() => ({
        result: new Promise(() => undefined),
        cancel: vi.fn(),
      }));
      await act(async () => root.unmount());
      container.remove();
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    }
  });

  it("asks before a Git Credential Manager sign-in and resumes the named request once", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    useGitManagerStore.getState().setActiveTab(projectRef, "history");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const destination = "https://github.com/owner/repo.git";
    const resume = {
      _tag: "fetch",
      cwd: "/opaque/main",
      projectId: "project-1",
      remote: "origin",
      expectedDestination: destination,
    };
    const signInRequired = {
      _tag: "failed",
      operation: "fetch",
      code: "sign-in-required",
      message: "Git Credential Manager needs you to sign in before Git can reach this remote.",
      blocked: null,
      signIn: { remote: "origin", destination, host: "github.com", direction: "fetch", resume },
    };
    h.runOperation.mockImplementation((_registry, _target, onEvent) => {
      (onEvent as (event: unknown) => void)(signInRequired);
      return {
        result: Promise.resolve({ _tag: "Success", value: signInRequired, waiting: false }),
        cancel: vi.fn(),
      };
    });
    const button = (label: string) =>
      [...document.body.querySelectorAll<HTMLButtonElement>("button")].find(
        (candidate) => candidate.textContent === label,
      );

    try {
      await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
      const onAction = h.historyProps.at(-1)?.onAction as (action: unknown) => void;
      await act(async () => onAction({ _tag: "revert", sha: "d".repeat(40) }));

      expect(document.body.textContent).toContain("Sign in to github.com/owner/repo.git?");
      expect(document.body.textContent).toContain("fetch from remote origin");
      expect(h.runSignIn).not.toHaveBeenCalled();

      await act(async () => button("Not now")?.click());
      await act(async () => {
        for (const effect of h.effects.splice(0)) effect();
      });
      expect(document.body.textContent).toContain(
        "Authentication failed. Check the configured credentials and try again.",
      );
      expect(h.runSignIn).not.toHaveBeenCalled();

      await act(async () => onAction({ _tag: "revert", sha: "d".repeat(40) }));
      const calls = h.runOperation.mock.calls.length;
      await act(async () => {
        for (const effect of h.effects.splice(0)) effect();
      });
      await act(async () => button("Sign in")?.click());
      await act(async () => {
        for (const effect of h.effects.splice(0)) effect();
      });
      expect(h.runSignIn).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          input: {
            projectId: "project-1",
            cwd: "/opaque/main",
            remote: "origin",
            direction: "fetch",
            destination,
          },
        }),
      );
      // The resume request is sent once, as the server named it.
      expect(h.runOperation).toHaveBeenCalledTimes(calls + 1);
      expect(h.runOperation).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ input: resume }),
        expect.any(Function),
      );
      // A second refusal after the sign-in shows the error without a new offer.
      expect(document.body.textContent).not.toContain("Sign in to github.com/owner/repo.git?");
      expect(document.body.textContent).toContain(
        "Signed in, but Git Credential Manager still asked to sign in.",
      );
    } finally {
      h.runOperation.mockReset();
      h.runOperation.mockImplementation(() => ({
        result: new Promise(() => undefined),
        cancel: vi.fn(),
      }));
      await act(async () => root.unmount());
      container.remove();
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    }
  });

  it("routes revert, create-branch, and create-tag intents through existing parent owners", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    useGitManagerStore.getState().setActiveTab(projectRef, "history");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const sha = "d".repeat(40);

    try {
      await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
      const onAction = h.historyProps.at(-1)?.onAction as (action: unknown) => void;

      await act(async () => onAction({ _tag: "revert", sha }));
      expect(h.runOperation).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ input: expect.objectContaining({ _tag: "revert", sha }) }),
        expect.any(Function),
      );

      await act(async () => onAction({ _tag: "create-branch", sha }));
      expect(h.branchDialogProps.at(-1)?.dialog).toEqual({
        kind: "create",
        baseBranch: null,
        baseCommit: sha,
      });

      await act(async () => onAction({ _tag: "create-tag", sha }));
      expect(h.historyTagDialogProps.at(-1)).toMatchObject({
        action: "create",
        open: true,
        targetSha: sha,
      });
    } finally {
      await act(async () => root.unmount());
      container.remove();
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    }
  });

  it("creates a branch from a History commit without checking it out when asked", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    useGitManagerStore.getState().setActiveTab(projectRef, "history");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const sha = "e".repeat(40);

    try {
      await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
      const onAction = h.historyProps.at(-1)?.onAction as (action: unknown) => void;
      await act(async () => onAction({ _tag: "create-branch", sha }));
      const props = h.branchDialogProps.at(-1)!;
      expect(Array.isArray(props.remoteRefs)).toBe(true);
      // The mocked operation never settles, so the submission is not awaited.
      await act(async () => {
        void (props.onSubmit as (submission: unknown) => Promise<void>)({
          kind: "create",
          name: "from-commit",
          startPoint: sha,
          checkout: false,
        });
      });
      expect(h.runOperation).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          input: expect.objectContaining({
            _tag: "branch-create",
            name: "from-commit",
            startPoint: sha,
            checkout: false,
          }),
        }),
        expect.any(Function),
      );
    } finally {
      await act(async () => root.unmount());
      container.remove();
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    }
  });

  describe("branch-scoped toolbar actions", () => {
    async function withPanel(run: (container: HTMLElement) => Promise<void>) {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      try {
        await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
        await run(container);
      } finally {
        await act(async () => root.unmount());
        container.remove();
        (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
      }
    }
    const button = (container: ParentNode, text: string) =>
      [...container.querySelectorAll<HTMLButtonElement>("button")].find(
        (candidate) => candidate.textContent === text,
      );
    const NEW_BRANCH = "New branch";
    const MERGE_MAIN = "Merge main into…";

    it("opens the create dialog from the checked-out branch", async () => {
      await withPanel(async (container) => {
        expect(button(container, MERGE_MAIN)).toBeDefined();
        await act(async () => button(container, NEW_BRANCH)?.click());
        expect(h.branchDialogProps.at(-1)?.dialog).toEqual({
          kind: "create",
          baseBranch: "main",
          baseCommit: null,
          unborn: false,
        });
      });
    });

    it("starts the new branch from HEAD when no branch is checked out", async () => {
      h.refsSnapshot = refsSnapshot({
        headRef: null,
        detachedSha: "c".repeat(40),
        localBranches: refsSnapshot().localBranches.map((branch) => ({
          ...branch,
          current: false,
        })),
      });
      await withPanel(async (container) => {
        await act(async () => button(container, NEW_BRANCH)?.click());
        expect(h.branchDialogProps.at(-1)?.dialog).toEqual({
          kind: "create",
          baseBranch: null,
          baseCommit: null,
          unborn: false,
        });
        expect(button(container, "Merge branch into…")?.disabled).toBe(true);
        expect(button(container, "Merge branch into…")?.parentElement?.title).toBe(
          "Check out a branch before merging.",
        );
      });
    });

    it("opens the merge dialog with the selected branch as the fixed source", async () => {
      await withPanel(async (container) => {
        await act(async () => button(container, MERGE_MAIN)?.click());
        expect(document.body.textContent).toContain("Source: main");
        expect(document.body.textContent).toContain("Choose a branch to merge into.");
        expect(
          [...document.body.querySelectorAll("button")].find(
            (candidate) => candidate.textContent === "Merge",
          ),
        ).toMatchObject({ disabled: true });
      });
    });

    it("keeps Merge… choosing its own source after the branch-scoped merge", async () => {
      await withPanel(async (container) => {
        await act(async () => button(container, MERGE_MAIN)?.click());
        await act(async () =>
          [...document.body.querySelectorAll("button")]
            .find((candidate) => candidate.textContent === "Cancel")
            ?.click(),
        );
        await act(async () => button(container, "Merge…")?.click());
        expect(document.body.textContent).not.toContain("Source: main");
        expect(document.body.querySelector('[aria-label="Source branches"]')).not.toBeNull();
      });
    });

    it("starts from no start point on an unborn branch, whose name is not a ref yet", async () => {
      h.refsSnapshot = refsSnapshot({
        headRef: "main",
        localBranches: refsSnapshot().localBranches.map((branch) => ({
          ...branch,
          current: false,
        })),
      });
      await withPanel(async (container) => {
        await act(async () => button(container, NEW_BRANCH)?.click());
        expect(h.branchDialogProps.at(-1)?.dialog).toEqual({
          kind: "create",
          baseBranch: null,
          baseCommit: null,
          unborn: true,
        });
      });
    });

    it("names the branch entry when HEAD's short name is shadowed by a tag", async () => {
      h.refsSnapshot = refsSnapshot({ headRef: "heads/main" });
      await withPanel(async (container) => {
        await act(async () => button(container, NEW_BRANCH)?.click());
        expect(h.branchDialogProps.at(-1)?.dialog).toMatchObject({ baseBranch: "main" });
      });
    });

    it("reopens Merge <branch> into… without the earlier target", async () => {
      const input = () =>
        document.body.querySelector<HTMLInputElement>("#git-manager-merge-target");
      await withPanel(async (container) => {
        await act(async () => button(container, MERGE_MAIN)?.click());
        await act(async () => {
          input()
            ?.closest('[data-slot="input-control"]')
            ?.parentElement?.querySelector<HTMLButtonElement>('[data-slot="combobox-trigger"]')
            ?.click();
        });
        const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
          (item) => item.textContent?.trim() === "feature/base",
        );
        await act(async () => option?.click());
        expect(input()?.value).toBe("feature/base");
        await act(async () =>
          [...document.body.querySelectorAll("button")]
            .find((candidate) => candidate.textContent === "Cancel")
            ?.click(),
        );
        await act(async () => button(container, MERGE_MAIN)?.click());
        expect(input()?.value).toBe("");
      });
    });

    it("keeps the choices made in Merge… when it is reopened", async () => {
      const dialogButton = (text: string) =>
        [...document.body.querySelectorAll("button")].find(
          (candidate) => candidate.textContent === text,
        );
      await withPanel(async (container) => {
        await act(async () => button(container, "Merge…")?.click());
        await act(async () => dialogButton("Squash merge")?.click());
        expect(dialogButton("Squash merge")?.getAttribute("aria-pressed")).toBe("true");
        await act(async () => dialogButton("Cancel")?.click());
        await act(async () => button(container, "Merge…")?.click());
        expect(dialogButton("Squash merge")?.getAttribute("aria-pressed")).toBe("true");
      });
    });

    it.each([
      [
        "New branch",
        { gitManagerBranchSyncOperations: false },
        NEW_BRANCH,
        GIT_MANAGER_BRANCH_SYNC_DISABLED_REASON,
      ],
      [
        "Merge main into…",
        { gitManagerStashMergeOperations: false },
        MERGE_MAIN,
        GIT_MANAGER_STASH_MERGE_DISABLED_REASON,
      ],
      [
        "Merge main into…",
        { gitManagerMergeIntoOperations: false },
        MERGE_MAIN,
        GIT_MANAGER_MERGE_INTO_DISABLED_REASON,
      ],
    ])(
      "%s is disabled with the reason when the server lacks the capability",
      async (_n, caps, label, reason) => {
        h.serverConfig = config(true, caps);
        await withPanel(async (container) => {
          const trigger = button(container, label);
          expect(trigger?.disabled).toBe(true);
          expect(trigger?.parentElement?.title).toBe(reason);
          expect(trigger?.getAttribute("aria-describedby")).not.toBeNull();
          expect(container.textContent).toContain(reason);
        });
      },
    );

    it("names the Git version in the toolbar reason when the server withdraws merge-into", async () => {
      h.serverConfig = config(true, { gitManagerMergeIntoOperations: false });
      await withPanel(async (container) => {
        const trigger = button(container, MERGE_MAIN);
        expect(trigger?.disabled).toBe(true);
        expect(trigger?.parentElement?.title).toContain("Git 2.38");
      });
    });

    it.each([
      ["Merge…", "Merge one branch into another"],
      ["Rebase…", "Rebase the current branch onto another branch"],
      [NEW_BRANCH, "Create a branch from main"],
      [MERGE_MAIN, "Merge main into another local branch"],
    ])(
      "%s explains itself on hover when disabled and keeps its tooltip when enabled",
      async (label, tooltip) => {
        await withPanel(async (container) => {
          const enabled = button(container, label);
          expect(enabled?.disabled).toBe(false);
          expect(enabled?.title).toBe(tooltip);
        });
        h.serverConfig = config(true, {
          gitManagerBranchSyncOperations: false,
          gitManagerStashMergeOperations: false,
          gitManagerRewriteOperations: false,
        });
        await withPanel(async (container) => {
          const disabled = button(container, label);
          expect(disabled?.disabled).toBe(true);
          // The disabled Button has pointer-events-none, so the reason lives on its wrapper.
          expect(disabled?.title).toBe("");
          expect(disabled?.parentElement?.title).not.toBe("");
          const describedBy = disabled?.getAttribute("aria-describedby") ?? "";
          expect(container.querySelector(`#${describedBy}`)?.textContent).toBe(
            disabled?.parentElement?.title,
          );
        });
      },
    );

    it("disables New branch while the branches load", async () => {
      h.refsSnapshot = null;
      await withPanel(async (container) => {
        expect(button(container, NEW_BRANCH)?.disabled).toBe(true);
        expect(button(container, NEW_BRANCH)?.parentElement?.title).toBe("Loading branches.");
      });
    });

    it("keeps a running merge when Merge… is reopened", async () => {
      h.mergePreview = {
        _tag: "clean",
        source: "refs/heads/feature/base",
        current: "main",
        ahead: 1,
        behind: 0,
      };
      await withPanel(async (container) => {
        await act(async () => button(container, "Merge…")?.click());
        const confirm = [...document.body.querySelectorAll("button")].find(
          (candidate) => candidate.textContent === "Merge",
        );
        await act(async () => confirm?.click());
        expect(h.runOperation).toHaveBeenCalledTimes(1);
        await act(async () => button(container, "Merge…")?.click());
        // A remount would drop the dialog's running state (and cancel its operation).
        expect(
          [...document.body.querySelectorAll("button")].find(
            (candidate) => candidate.textContent === "Merge",
          )?.parentElement?.title,
        ).toBe("The selected Git operation is running.");
      });
    });

    it("explains that no other local branch exists to merge into", async () => {
      h.refsSnapshot = refsSnapshot({ localBranches: refsSnapshot().localBranches.slice(0, 1) });
      await withPanel(async (container) => {
        expect(button(container, MERGE_MAIN)?.disabled).toBe(true);
        expect(button(container, MERGE_MAIN)?.parentElement?.title).toBe(
          "No other local branch to merge into.",
        );
      });
    });
  });

  it("opens the existing multi-commit chooser from the Rebase control", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
      const rebase = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent === "Rebase…",
      );
      expect(rebase).toBeDefined();

      await act(async () => rebase?.click());
      expect(document.body.textContent).toContain("Choose a Branch to Rebase");
      const baseBranch = document.body.querySelector<HTMLButtonElement>(
        '[aria-label="Choose branch feature/base"]',
      );
      expect(baseBranch).not.toBeNull();
      await act(async () => baseBranch?.click());
      const confirmRewrite = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent === "Rewrite History",
      );
      expect(confirmRewrite).toBeDefined();
      await act(async () => confirmRewrite?.click());
      expect(h.runOperation).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          input: expect.objectContaining({
            _tag: "rebase",
            base: "feature/base",
            target: "main",
          }),
        }),
        expect.any(Function),
      );
    } finally {
      await act(async () => root.unmount());
      container.remove();
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    }
  });

  it("dispatches squash and drag reorder intents through the multi-commit dialog owner", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    useGitManagerStore.getState().setActiveTab(projectRef, "history");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const first = "1".repeat(40);
    const second = "2".repeat(40);

    try {
      h.runOperation.mockImplementationOnce(() => ({
        result: Promise.resolve({
          _tag: "Success",
          value: { _tag: "finished", operation: "squash", message: "Squashed." },
        }),
        cancel: vi.fn(),
      }));
      await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
      const onAction = h.historyProps.at(-1)?.onAction as (action: unknown) => void;

      await act(async () =>
        onAction({ _tag: "squash", shas: [first, second], message: "Combined change" }),
      );
      expect(document.body.textContent).toContain("Rewrite Squash History?");
      expect(h.runOperation).not.toHaveBeenCalled();
      const confirmSquash = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent === "Rewrite History",
      );
      await act(async () => confirmSquash?.click());
      expect(document.body.textContent).toContain("Squash in Progress");
      expect(h.runOperation).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({
          input: expect.objectContaining({
            _tag: "squash",
            shas: [first, second],
            message: "Combined change",
          }),
        }),
        expect.any(Function),
      );
      await act(async () => onAction({ _tag: "reorder", shas: [second], insertBeforeSha: first }));
      expect(document.body.textContent).toContain("Rewrite Reorder History?");
      const confirmReorder = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent === "Rewrite History",
      );
      await act(async () => confirmReorder?.click());
      expect(document.body.textContent).toContain("Reorder in Progress");
      expect(h.runOperation).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({
          input: expect.objectContaining({
            _tag: "reorder",
            shas: [second],
            insertBeforeSha: first,
          }),
        }),
        expect.any(Function),
      );
    } finally {
      await act(async () => root.unmount());
      container.remove();
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    }
  });

  it("keeps Repo Overview environment-level capabilities enabled even when the host checkout is unavailable", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    h.status = {
      ...vcsStatus(false),
      isRepo: false,
    };
    useGitManagerStore.getState().setActiveTab(projectRef, "overview");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
      const toolbarProps = h.toolbarProps.at(-1);
      const overviewProps = h.overviewProps.at(-1);
      // Host checkout toolbar actions are disabled because the host checkout is not a Git repo.
      expect(typeof toolbarProps?.branchSyncDisabledReason).toBe("string");
      // Repo Overview receives environment-level capability gates (not the host checkout failure).
      expect(overviewProps).toBeDefined();
      expect(overviewProps?.repoOverviewDisabledReason).toBeNull();
      expect(overviewProps?.branchSyncDisabledReason).toBeNull();
      expect(overviewProps?.stashMergeDisabledReason).toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    }
  });
});
