// @vitest-environment happy-dom

import {
  AVAILABLE_CONNECTION_STATE,
  type SupervisorConnectionState,
} from "@bibcode/client-runtime/connection";
import { projectKey } from "@bibcode/client-runtime/state/entities";
import type { GitManagerCommitEntry, ServerConfig } from "@bibcode/contracts";
import { makeTestExecutionEnvironmentCapabilities } from "@bibcode/shared/testSupport";
import { setupServer } from "msw/node";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { useGitManagerStore } from "../../gitManagerStore";

const h = vi.hoisted(() => ({
  connectionState: null as SupervisorConnectionState | null,
  serverConfig: null as ServerConfig | null,
  project: {
    id: "project-1",
    environmentId: "environment-1",
    title: "Repository",
    workspaceRoot: "/opaque/main",
  } as Record<string, unknown> | null,
  catalog: {
    worktrees: [{ path: "/opaque/main", branch: "main", isPrimary: true }],
  } as Record<string, unknown> | null,
  queriedAtoms: [] as Array<{ kind?: string; cwd?: string }>,
  catalogAtom: vi.fn(() => ({ kind: "catalog" })),
  signalAtom: vi.fn((arg?: { input?: { cwd?: string } }) => ({
    kind: "signal",
    cwd: arg?.input?.cwd,
  })),
  refsAtom: vi.fn((arg?: { input?: { cwd?: string } }) => ({
    kind: "refs",
    cwd: arg?.input?.cwd,
  })),
  stashesAtom: vi.fn(() => ({ kind: "stashes" })),
  reflogAtom: vi.fn(() => ({ kind: "reflog" })),
  remoteTagsAtom: vi.fn(() => ({ kind: "remote-tags" })),
  diffAtom: vi.fn(() => ({ kind: "diff" })),
  listPullRequests: vi.fn(() => ({ kind: "provider" })),
  readProjectOverview: vi.fn(() => ({
    result: Promise.resolve({
      _tag: "Success",
      value: {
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
      },
    }),
    cancel: vi.fn(),
  })),
  readRefs: vi.fn(() => ({
    result: Promise.resolve({ _tag: "Success", value: null }),
    cancel: vi.fn(),
  })),
  runOperation: vi.fn(),
  runSignIn: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock("@legendapp/list/react", () => ({
  LegendList: (props: {
    data: ReadonlyArray<GitManagerCommitEntry>;
    keyExtractor: (commit: GitManagerCommitEntry) => string;
    renderItem: (input: { item: GitManagerCommitEntry; index: number }) => React.ReactNode;
  }) => (
    <div>
      {props.data.map((item, index) => (
        <div key={props.keyExtractor(item)}>{props.renderItem({ item, index })}</div>
      ))}
    </div>
  ),
}));

vi.mock("../../hooks/useTheme", () => ({
  useTheme: () => ({ resolvedTheme: "light" }),
}));

vi.mock("../../state/entities", () => ({
  useProject: () => h.project,
  useProjects: () => (h.project === null ? [] : [h.project]),
  useServerConfigs: () =>
    new Map(h.serverConfig === null ? [] : [["environment-1", h.serverConfig]]),
}));

vi.mock("../../state/environments", () => ({
  useEnvironmentConnectionState: () => ({ data: h.connectionState }),
  useEnvironment: () => ({ label: "Local" }),
}));

vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (atom: { kind?: string; cwd?: string } | null) => {
    if (atom?.kind !== undefined) {
      h.queriedAtoms.push(atom);
    }
    return {
      data: atom?.kind === "catalog" ? h.catalog : null,
      error: null,
      isPending: false,
      refresh: h.refresh,
      revalidate: h.refresh,
      requiresRetry: false,
      emission: { _tag: "Initial", waiting: false },
    };
  },
}));

vi.mock("../../state/worktrees", () => ({
  worktreeEnvironment: { catalog: h.catalogAtom },
}));

vi.mock("../../state/gitManager", () => ({
  gitManagerEnvironment: {
    signalWithDegradedFocusRefresh: h.signalAtom,
    getRefs: h.refsAtom,
    getStashes: h.stashesAtom,
    getReflog: h.reflogAtom,
    getRemoteTags: h.remoteTagsAtom,
    getDiff: h.diffAtom,
    listPullRequests: h.listPullRequests,
    commit: { label: "test:commit" },
    undoCommit: { label: "test:undo-commit" },
    discard: { label: "test:discard" },
  },
  readGitManagerProjectOverview: h.readProjectOverview,
  readGitManagerRefs: h.readRefs,
  runGitManagerOperation: h.runOperation,
  runGitSignIn: h.runSignIn,
}));

vi.mock("../../state/sourceControlActions", () => ({
  useGitStackedAction: () => ({ run: vi.fn(), isPending: false, error: null }),
}));

vi.mock("../ui/tabs", () => ({
  Tabs: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  TabsList: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  TabsPanel: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  TabsTab: ({ children }: { children: React.ReactNode }) => <button>{children}</button>,
}));

vi.mock("./GitManagerToolbar", () => ({
  GitManagerToolbar: () => <div data-testid="git-manager-toolbar" />,
}));

vi.mock("./changes/GitManagerChangesView", () => ({
  GitManagerChangesView: () => <div data-testid="git-manager-changes" />,
}));

vi.mock("./history/GitManagerHistoryView", () => ({
  GitManagerHistoryView: () => <div data-testid="git-manager-history" />,
}));

vi.mock("./rewrite/gitManagerCommitDrag", () => ({
  GitManagerCommitDndContext: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  GitManagerCommitInsertionTarget: () => null,
  useGitManagerCommitDragSource: () => ({
    attributes: {},
    listeners: {},
    setNodeRef: () => undefined,
    isDragging: false,
    transform: undefined,
  }),
}));

import { GitManagerPanel } from "./GitManagerPanel";
import { GitManagerCommitDetail } from "./history/GitManagerCommitDetail";
import { GitManagerCommitList } from "./history/GitManagerCommitList";
import { GitManagerPullRequestPanel } from "./provider/GitManagerPullRequestPanel";

const server = setupServer();
const deniedFetch = vi.fn(() => {
  throw new Error("Unexpected fetch from Git Manager");
});
const deniedImage = vi.fn(function DeniedImage() {
  throw new Error("Unexpected Image construction from Git Manager");
});
const deniedWebSocket = vi.fn(function DeniedWebSocket() {
  throw new Error("Unexpected WebSocket construction from Git Manager");
});
const deniedXmlHttpRequest = vi.fn(function DeniedXmlHttpRequest() {
  throw new Error("Unexpected XMLHttpRequest construction from Git Manager");
});
const projectRef = {
  environmentId: "environment-1",
  projectId: "project-1",
} as never;

let container: HTMLDivElement;
let root: Root;

function config(): ServerConfig {
  return {
    environment: {
      capabilities: makeTestExecutionEnvironmentCapabilities({
        gitManagerReads: true,
        gitManagerCommitSearch: true,
        gitManagerBranchSyncOperations: true,
        gitManagerStashMergeOperations: true,
        gitManagerRewriteOperations: true,
        gitManagerTagOperations: true,
        gitManagerLiveSignal: true,
        gitManagerPullRequests: true,
        gitManagerSetUpstream: true,
        gitManagerBranchCompare: true,
        gitManagerWorktreeLifecycle: true,
        gitManagerStashKeepIndex: true,
        gitManagerReflog: true,
        gitManagerRepoOverview: true,
      }),
    },
  } as ServerConfig;
}

async function render(node: React.ReactNode): Promise<void> {
  await act(async () => root.render(node));
}

function button(text: string): HTMLButtonElement {
  const result = [...container.querySelectorAll<HTMLButtonElement>("button")].find((candidate) =>
    candidate.textContent?.includes(text),
  );
  if (!(result instanceof HTMLButtonElement)) throw new Error(`Missing button: ${text}`);
  return result;
}

function expectNoDirectNetwork(): void {
  expect(deniedFetch).not.toHaveBeenCalled();
  expect(deniedImage).not.toHaveBeenCalled();
  expect(deniedWebSocket).not.toHaveBeenCalled();
  expect(deniedXmlHttpRequest).not.toHaveBeenCalled();
}

function localCommit(): GitManagerCommitEntry {
  return {
    sha: "0123456789abcdef0123456789abcdef01234567",
    shortSha: "0123456",
    parents: [],
    decorations: [],
    subject: "Keep author identity local",
    body: "",
    authorName: "",
    authorEmail: "grace.hopper@example.test",
    authoredAtMs: 1_700_000_000_000,
    committerName: "Alan Turing",
    committerEmail: "alan.turing@example.test",
    committedAtMs: 1_700_000_000_000,
    changedFiles: [],
  };
}

beforeAll(() => {
  server.listen({ onUnhandledRequest: "error" });
});

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  h.connectionState = {
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    phase: "connected",
    network: "online",
  };
  h.serverConfig = config();
  h.catalog = {
    worktrees: [{ path: "/opaque/main", branch: "main", isPrimary: true }],
  };
  h.queriedAtoms.length = 0;
  vi.clearAllMocks();
  vi.stubGlobal("fetch", deniedFetch);
  vi.stubGlobal("Image", deniedImage);
  vi.stubGlobal("WebSocket", deniedWebSocket);
  vi.stubGlobal("XMLHttpRequest", deniedXmlHttpRequest);
  useGitManagerStore.setState({ byProjectKey: {} });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  server.resetHandlers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
});

afterAll(() => {
  server.close();
});

describe("Git Manager zero-telemetry runtime", () => {
  it("renders the panel without issuing a request or constructing an Image", async () => {
    await render(<GitManagerPanel projectRef={projectRef} />);

    expect(container.textContent).toContain("Graph");
    expect(container.textContent).toContain("Commit");
    expect(h.catalogAtom).not.toHaveBeenCalled();
    expect(h.stashesAtom).not.toHaveBeenCalled();
    expect(h.reflogAtom).not.toHaveBeenCalled();
    expect(h.remoteTagsAtom).not.toHaveBeenCalled();
    expect(h.listPullRequests).not.toHaveBeenCalled();

    useGitManagerStore.getState().setActiveTab(projectRef, "changes");
    await render(<GitManagerPanel projectRef={projectRef} />);
    expect(h.catalogAtom).not.toHaveBeenCalled();
    expect(h.stashesAtom).not.toHaveBeenCalled();
    expect(h.reflogAtom).not.toHaveBeenCalled();
    expect(h.remoteTagsAtom).not.toHaveBeenCalled();
    expect(h.listPullRequests).not.toHaveBeenCalled();

    useGitManagerStore.getState().setActiveTab(projectRef, "worktrees");
    await render(<GitManagerPanel projectRef={projectRef} />);
    expect(h.catalogAtom).toHaveBeenCalled();
    expect(h.stashesAtom).not.toHaveBeenCalled();
    expect(h.reflogAtom).not.toHaveBeenCalled();

    useGitManagerStore.getState().setActiveTab(projectRef, "stash");
    await render(<GitManagerPanel projectRef={projectRef} />);
    expect(h.stashesAtom).toHaveBeenCalled();
    expect(h.reflogAtom).not.toHaveBeenCalled();

    useGitManagerStore.getState().setActiveTab(projectRef, "reflog");
    await render(<GitManagerPanel projectRef={projectRef} />);
    expect(h.reflogAtom).toHaveBeenCalled();
    expect(h.readProjectOverview).not.toHaveBeenCalled();
    expectNoDirectNetwork();
  });

  it("stops subscribing to worktreeEnvironment.catalog after View here on a linked worktree and switching to Graph", async () => {
    h.catalog = {
      worktrees: [
        {
          worktreeKey: "wt-main",
          path: "/opaque/main",
          branch: "main",
          head: "1111111111111111111111111111111111111111",
          isPrimary: true,
          isBare: false,
          locked: false,
          registrationState: "registered",
          directoryState: "present",
          adoptionState: "none",
          eligibleForAdoption: false,
        },
        {
          worktreeKey: "wt-linked",
          path: "/opaque/linked",
          branch: "feat/linked",
          head: "2222222222222222222222222222222222222222",
          isPrimary: false,
          isBare: false,
          locked: false,
          registrationState: "registered",
          directoryState: "present",
          adoptionState: "none",
          eligibleForAdoption: true,
        },
      ],
      adoptedWorkspaces: [],
    };

    useGitManagerStore.getState().setActiveTab(projectRef, "worktrees");
    await render(<GitManagerPanel projectRef={projectRef} />);
    expect(h.catalogAtom).toHaveBeenCalled();

    // Select the linked checkout via View here while on Worktrees tab.
    const viewHereBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="View feat/linked here"]',
    );
    expect(viewHereBtn).not.toBeNull();
    await act(async () => {
      viewHereBtn!.click();
    });
    expect(
      useGitManagerStore.getState().byProjectKey[projectKey(projectRef)]?.selectedWorktreeCwd,
    ).toBe("/opaque/linked");

    // Switch to Graph tab and verify ZERO catalog queries/subscriptions remain active
    // while the linked checkout stays selected.
    h.catalogAtom.mockClear();
    h.queriedAtoms.length = 0;

    await act(async () => {
      useGitManagerStore.getState().setActiveTab(projectRef, "history");
    });
    await render(<GitManagerPanel projectRef={projectRef} />);

    expect(h.catalogAtom).not.toHaveBeenCalled();
    expect(h.queriedAtoms.some((atom) => atom.kind === "catalog")).toBe(false);
    expect(
      h.queriedAtoms.some((atom) => atom.kind === "signal" && atom.cwd === "/opaque/linked"),
    ).toBe(true);
    expect(
      h.queriedAtoms.some((atom) => atom.kind === "refs" && atom.cwd === "/opaque/linked"),
    ).toBe(true);
    expectNoDirectNetwork();
  });

  it("clears rejected linked checkout selection when authoritative catalog removes it so switching to Graph reads main without polling catalog", async () => {
    const mainWorktree = {
      worktreeKey: "wt-main",
      path: "/opaque/main",
      branch: "main",
      head: "1111111111111111111111111111111111111111",
      isPrimary: true,
      isBare: false,
      locked: false,
      registrationState: "registered" as const,
      directoryState: "present" as const,
      adoptionState: "none" as const,
      eligibleForAdoption: false,
    };
    const linkedWorktree = {
      worktreeKey: "wt-linked",
      path: "/opaque/linked",
      branch: "feat/linked",
      head: "2222222222222222222222222222222222222222",
      isPrimary: false,
      isBare: false,
      locked: false,
      registrationState: "registered" as const,
      directoryState: "present" as const,
      adoptionState: "none" as const,
      eligibleForAdoption: true,
    };
    h.catalog = {
      worktrees: [mainWorktree, linkedWorktree],
      adoptedWorkspaces: [],
    };

    useGitManagerStore.getState().setActiveTab(projectRef, "worktrees");
    await render(<GitManagerPanel projectRef={projectRef} />);

    // Select the linked checkout via View here while on Worktrees tab.
    const viewHereBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="View feat/linked here"]',
    );
    expect(viewHereBtn).not.toBeNull();
    await act(async () => {
      viewHereBtn!.click();
    });
    expect(
      useGitManagerStore.getState().byProjectKey[projectKey(projectRef)]?.selectedWorktreeCwd,
    ).toBe("/opaque/linked");

    // Authoritative Worktrees catalog refresh no longer contains the externally removed checkout.
    h.catalog = {
      worktrees: [mainWorktree],
      adoptedWorkspaces: [],
    };
    await render(
      <GitManagerPanel
        projectRef={{ environmentId: "environment-1", projectId: "project-1" } as never}
      />,
    );
    expect(
      useGitManagerStore.getState().byProjectKey[projectKey(projectRef)]?.selectedWorktreeCwd,
    ).toBeNull();

    // Switch to Graph: Graph must read the main checkout, NEVER the removed path, and run zero catalog polling.
    h.catalogAtom.mockClear();
    h.queriedAtoms.length = 0;

    await act(async () => {
      useGitManagerStore.getState().setActiveTab(projectRef, "history");
    });
    await render(<GitManagerPanel projectRef={projectRef} />);

    expect(h.catalogAtom).not.toHaveBeenCalled();
    expect(h.queriedAtoms.some((atom) => atom.kind === "catalog")).toBe(false);
    expect(h.queriedAtoms.some((atom) => atom.kind === "refs" && atom.cwd === "/opaque/main")).toBe(
      true,
    );
    expect(
      h.queriedAtoms.some((atom) => atom.kind === "signal" && atom.cwd === "/opaque/main"),
    ).toBe(true);
    expect(h.queriedAtoms.some((atom) => atom.cwd === "/opaque/linked")).toBe(false);
    expectNoDirectNetwork();
  });

  it("never calls getReflog on older servers without gitManagerReflog even when Reflog tab is active", async () => {
    h.serverConfig = {
      environment: {
        capabilities: makeTestExecutionEnvironmentCapabilities({
          gitManagerReads: true,
          gitManagerReflog: false,
        }),
      },
    } as ServerConfig;
    useGitManagerStore.getState().setActiveTab(projectRef, "reflog");
    await render(<GitManagerPanel projectRef={projectRef} />);

    expect(h.reflogAtom).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Requires a newer BiBCode server");
    expectNoDirectNetwork();
  });

  it("never calls getReflog while GitManagerUndoDialog is closed even when gitManagerReflog is enabled and panel sits idle", async () => {
    vi.useFakeTimers();
    await render(<GitManagerPanel projectRef={projectRef} />);

    expect(h.reflogAtom).not.toHaveBeenCalled();
    expect(h.queriedAtoms.some((atom) => atom.kind === "reflog")).toBe(false);

    await act(async () => vi.advanceTimersByTimeAsync(60 * 60 * 1_000));
    expect(h.reflogAtom).not.toHaveBeenCalled();
    expect(h.queriedAtoms.some((atom) => atom.kind === "reflog")).toBe(false);
    expectNoDirectNetwork();
  });

  it("never calls getProjectOverview while Repo Overview is closed, never polls while open and idle, and skips calls on older servers", async () => {
    vi.useFakeTimers();

    // Closed across standard tabs + 1 hour idle -> ZERO getProjectOverview calls.
    await render(<GitManagerPanel projectRef={projectRef} />);
    await act(async () => vi.advanceTimersByTimeAsync(60 * 60 * 1_000));
    expect(h.readProjectOverview).not.toHaveBeenCalled();

    // Open Repo Overview -> exactly ONE on-demand read per current-environment project, then ZERO polling over an idle hour.
    await act(async () => {
      useGitManagerStore.getState().setActiveTab(projectRef, "overview");
    });
    await render(<GitManagerPanel projectRef={projectRef} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(h.readProjectOverview).toHaveBeenCalledTimes(1);

    await act(async () => vi.advanceTimersByTimeAsync(60 * 60 * 1_000));
    expect(h.readProjectOverview).toHaveBeenCalledTimes(1);

    // Older server without gitManagerRepoOverview -> ZERO getProjectOverview calls even when open.
    h.readProjectOverview.mockClear();
    h.serverConfig = {
      environment: {
        capabilities: makeTestExecutionEnvironmentCapabilities({
          gitManagerReads: true,
          gitManagerRepoOverview: false,
        }),
      },
    } as ServerConfig;
    await render(
      <GitManagerPanel
        projectRef={{ environmentId: "environment-1", projectId: "project-1" } as never}
      />,
    );
    expect(h.readProjectOverview).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Requires a newer BiBCode server");
    expectNoDirectNetwork();
  });

  it("does not request provider or third-party data after an idle hour", async () => {
    vi.useFakeTimers();
    useGitManagerStore.getState().setProviderPaneOpen(projectRef, true);
    await render(<GitManagerPanel projectRef={projectRef} />);

    await act(async () => vi.advanceTimersByTimeAsync(60 * 60 * 1_000));

    expect(h.listPullRequests).not.toHaveBeenCalled();
    expect(container.textContent).toContain("load only when you choose Refresh");
    expectNoDirectNetwork();
  });

  it("dispatches one provider command on Refresh without direct network access", async () => {
    await render(
      <GitManagerPullRequestPanel
        scope={{ environmentId: "environment-1" as never, cwd: "/opaque/main" }}
        statusLoaded={false}
        onRefresh={vi.fn()}
      />,
    );

    await act(async () => button("Refresh").click());

    expect(h.listPullRequests).toHaveBeenCalledOnce();
    expect(h.listPullRequests).toHaveBeenCalledWith({
      environmentId: "environment-1",
      input: { cwd: "/opaque/main" },
    });
    expectNoDirectNetwork();
  });

  it("renders every author identity from local commit data without a remote image", async () => {
    const commit = localCommit();
    await render(
      <>
        <GitManagerCommitList
          commits={[commit]}
          isLoadingMore={false}
          selectedSha={commit.sha}
          onReachEnd={() => undefined}
          onSelect={() => undefined}
        />
        <GitManagerCommitDetail
          commit={commit}
          cwd="/opaque/main"
          environmentId={"environment-1" as never}
          selectedFilePath={null}
          onSelectFile={() => undefined}
        />
      </>,
    );

    expect(container.textContent).toContain("GH");
    expect(container.textContent).toContain("AT");
    expect(container.textContent).toContain("grace.hopper@example.test");
    expect(container.querySelectorAll('img[src^="http://"], img[src^="https://"]')).toHaveLength(0);
    expectNoDirectNetwork();
  });
});
