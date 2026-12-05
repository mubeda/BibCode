// @vitest-environment happy-dom
// @effect-diagnostics nodeBuiltinImport:off - Parity checks verify checked-in CSS lane tokens.

import * as NodeFS from "node:fs";

import { AVAILABLE_CONNECTION_STATE } from "@bibcode/client-runtime/connection";
import {
  GitManagerOperationError,
  type GitManagerCommitEntry,
  type GitManagerRefEntry,
  type GitManagerReflogSnapshot,
  type GitManagerRefsSnapshot,
  type GitManagerStashEntry,
  type ServerConfig,
  type VcsStatusResult,
} from "@bibcode/contracts";
import { makeTestExecutionEnvironmentCapabilities } from "@bibcode/shared/testSupport";
import * as Cause from "effect/Cause";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useGitManagerStore } from "../../gitManagerStore";
import { useSourceControlPanelStore } from "../../sourceControlPanelStore";
import { textSizesBelowTextXs } from "../../test/uiTypography";

const h = vi.hoisted(() => ({
  getRefsCalls: 0,
  getReflogCalls: 0,
  gitManagerReflogEnabled: true,
  gitManagerCommitOperationsEnabled: true,
  refsSnapshot: null as GitManagerRefsSnapshot | null,
  reflogSnapshot: null as GitManagerReflogSnapshot | null,
  status: null as VcsStatusResult | null,
  stashes: [] as GitManagerStashEntry[],
  commitPage: null as {
    readonly generation: number;
    readonly pinnedTips: ReadonlyArray<string>;
    readonly commits: ReadonlyArray<GitManagerCommitEntry>;
    readonly nextOffset: number | null;
    readonly exhausted: boolean;
    readonly degradedToAllPaging: boolean;
  } | null,
  catalog: {
    worktrees: [
      { path: "/opaque/main", branch: "main", isPrimary: true },
      { path: "/opaque/feature", branch: "feature", isPrimary: false },
    ],
  },
  signal: { generation: 1 },
  remoteTags: { remote: "origin", status: "available", reason: null, tags: [] },
  commitCalls: [] as Array<unknown>,
  compareCalls: [] as Array<unknown>,
  compareResult: null as unknown,
  noop: vi.fn(),
  runOperation: vi.fn(),
  runSignIn: vi.fn(),
  undoCommit: vi.fn(),
  commit: vi.fn(),
  stageFiles: vi.fn(),
  unstageFiles: vi.fn(),
  refreshStatus: vi.fn(),
  discard: vi.fn(),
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

vi.mock("../../hooks/useTheme", () => ({
  useTheme: () => ({ resolvedTheme: "light" }),
}));

vi.mock("../../state/entities", () => ({
  useProject: () => ({
    id: "project-1",
    environmentId: "environment-1",
    title: "SecretProjectName",
    workspaceRoot: "/opaque/main",
  }),
  useProjects: () => [
    {
      id: "project-1",
      environmentId: "environment-1",
      title: "SecretProjectName",
      workspaceRoot: "/opaque/main",
    },
  ],
  useServerConfigs: () =>
    new Map([
      [
        "environment-1",
        {
          availableEditors: [],
          environment: {
            capabilities: makeTestExecutionEnvironmentCapabilities({
              gitManagerReads: true,
              gitManagerCommitSearch: true,
              gitManagerBranchSyncOperations: true,
              gitManagerStashMergeOperations: true,
              gitManagerRewriteOperations: true,
              gitManagerTagOperations: true,
              gitManagerLiveSignal: true,
              gitManagerMergeIntoOperations: true,
              gitManagerPullRequests: true,
              gitManagerCommitOperations: h.gitManagerCommitOperationsEnabled,
              gitManagerPartialStaging: true,
              gitManagerSetUpstream: true,
              gitManagerBranchCompare: true,
              gitManagerWorktreeLifecycle: true,
              gitManagerStashKeepIndex: true,
              gitManagerReflog: h.gitManagerReflogEnabled,
              gitManagerRepoOverview: true,
            }),
          },
        } as unknown as ServerConfig,
      ],
    ]),
  useThreadShellsForProjectRefs: () => [],
}));

vi.mock("../../state/environments", () => ({
  useEnvironmentConnectionState: () => ({
    data: {
      ...AVAILABLE_CONNECTION_STATE,
      desired: true,
      phase: "connected",
      network: "online",
    },
  }),
  useEnvironment: () => ({
    environmentId: "environment-1",
    label: "Local machine",
    displayUrl: null,
  }),
  usePrimaryEnvironmentId: () => "environment-1",
}));

vi.mock("../../state/worktrees", () => ({
  worktreeEnvironment: {
    catalog: () => ({ kind: "catalog" }),
  },
}));

vi.mock("../../state/vcs", () => ({
  vcsActionManager: {
    runStackedAction: () => "cmd:stacked-action",
  },
  vcsEnvironment: {
    status: () => ({ kind: "status" }),
    listRefs: () => ({ kind: "list-refs" }),
    refreshStatus: "cmd:refresh-status",
    stageFiles: "cmd:stage-files",
    unstageFiles: "cmd:unstage-files",
  },
}));

vi.mock("../../state/sourceControlActions", () => ({
  useGitStackedAction: () => ({
    run: vi.fn(),
    isPending: false,
    error: null,
  }),
}));

vi.mock("../../state/shell", () => ({
  shellEnvironment: { openInEditor: "cmd:open-editor" },
}));

vi.mock("../../state/server", () => ({
  primaryServerKeybindingsAtom: { value: {} },
}));

vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: () => [],
  };
});

vi.mock("../../editorPreferences", () => ({
  useOpenInPreferredEditor: () => vi.fn(),
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (cmd: unknown) => {
    switch (cmd) {
      case "cmd:undo-commit":
        return h.undoCommit;
      case "cmd:commit":
        return h.commit;
      case "cmd:stage-files":
        return h.stageFiles;
      case "cmd:unstage-files":
        return h.unstageFiles;
      case "cmd:refresh-status":
        return h.refreshStatus;
      case "cmd:discard":
        return h.discard;
      default:
        return vi.fn();
    }
  },
}));

vi.mock("../../state/gitManager", () => ({
  gitManagerEnvironment: {
    getRefs: () => {
      h.getRefsCalls += 1;
      return { kind: "refs" };
    },
    signalWithDegradedFocusRefresh: () => ({ kind: "signal" }),
    getCommits: (args: unknown) => {
      h.commitCalls.push(args);
      return { kind: "commits" };
    },
    getHistoryFirstPage: (args: unknown) => {
      h.commitCalls.push(args);
      return { kind: "commits" };
    },
    compareBranch: (args: unknown) => {
      h.compareCalls.push(args);
      return { kind: "compare" };
    },
    getRetainedCommitPages: () => ({ kind: "retained" }),
    getStashes: () => ({ kind: "stashes" }),
    getReflog: () => {
      h.getReflogCalls += 1;
      return { kind: "reflog" };
    },
    getRemoteTags: () => ({ kind: "remote-tags" }),
    getDiff: () => ({ kind: "diff" }),
    listPullRequests: () => ({ kind: "provider" }),
    previewMerge: () => ({ kind: "preview" }),
    commit: "cmd:commit",
    undoCommit: "cmd:undo-commit",
    discard: "cmd:discard",
    stagePartial: "cmd:stage-partial",
    unstagePartial: "cmd:unstage-partial",
  },
  runGitManagerOperation: h.runOperation,
  runGitSignIn: h.runSignIn,
  readGitManagerProjectOverview: () => ({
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
  }),
  readGitManagerRefs: () => ({
    result: Promise.resolve({ _tag: "Success", value: h.refsSnapshot }),
    cancel: vi.fn(),
  }),
}));

const INITIAL_EMISSION = { _tag: "Initial", waiting: false } as const;
const successCache = new WeakMap<object, { _tag: "Success"; value: unknown; waiting: false }>();
function cachedEmission(data: unknown) {
  if (data === null || typeof data !== "object") return INITIAL_EMISSION;
  let cached = successCache.get(data);
  if (cached === undefined) {
    cached = { _tag: "Success", value: data, waiting: false };
    successCache.set(data, cached);
  }
  return cached;
}

vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (atom: { kind?: string } | null) => {
    const kind = atom?.kind;
    const data =
      kind === "catalog"
        ? h.catalog
        : kind === "refs"
          ? h.refsSnapshot
          : kind === "status"
            ? h.status
            : kind === "signal"
              ? h.signal
              : kind === "stashes"
                ? h.stashes
                : kind === "reflog"
                  ? h.reflogSnapshot
                  : kind === "commits"
                    ? h.commitPage
                    : kind === "remote-tags"
                      ? h.remoteTags
                      : kind === "compare"
                        ? h.compareResult
                        : null;
    return {
      data,
      emission: cachedEmission(data),
      error: null,
      // Live subscriptions (`status`, `catalog`) keep `isPending: true` between emissions in production.
      isPending: kind === "status" || kind === "catalog",
      refresh: h.noop,
      revalidate: h.noop,
      requiresRetry: false,
    };
  },
}));

vi.mock("../diffs/AnnotatableCodeView", () => ({ AnnotatableCodeView: () => <div /> }));
vi.mock("../DiffWorkerPoolProvider", () => ({
  DiffWorkerPoolProvider: ({ children }: { children: React.ReactNode }) => children,
}));

import { GitManagerPanel } from "./GitManagerPanel";

const projectRef = { environmentId: "environment-1", projectId: "project-1" } as never;

function makeRef(name: string, overrides: Partial<GitManagerRefEntry> = {}): GitManagerRefEntry {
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
    lastCommitAt: 1_700_000_000_000,
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;

function setPanelWidth(widthPx: number): void {
  container.style.width = `${widthPx}px`;
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(widthPx);
}

function findButton(labelOrText: string): HTMLButtonElement | undefined {
  return [...document.body.querySelectorAll<HTMLButtonElement>("button")].find(
    (btn) =>
      btn.getAttribute("aria-label") === labelOrText || btn.textContent?.includes(labelOrText),
  );
}

function findTab(name: string): HTMLElement | undefined {
  return [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find((el) =>
    el.textContent?.trim().startsWith(name),
  );
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  useGitManagerStore.setState({ byProjectKey: {}, toolbarByProjectKey: {} });
  useSourceControlPanelStore.setState({ byThreadKey: {}, byCwdKey: {} });
  h.getRefsCalls = 0;
  h.getReflogCalls = 0;
  h.gitManagerReflogEnabled = true;
  h.gitManagerCommitOperationsEnabled = true;
  h.commitCalls = [];
  h.compareCalls = [];
  h.compareResult = null;
  h.reflogSnapshot = {
    headSha: "1".repeat(40),
    entries: [
      {
        sha: "1".repeat(40),
        shortSha: "1111111",
        previousHeadSha: "2".repeat(40),
        selector: "HEAD@{0}",
        kind: "commit",
        message: "commit: latest work",
        timestamp: 1_700_000_000_000,
        rewindsPushed: false,
      },
    ],
  };
  h.refsSnapshot = {
    generation: 1,
    headRef: "main",
    detachedSha: null,
    isDirty: true,
    defaultBranch: "main",
    remotes: ["origin"],
    localBranches: [
      makeRef("main", {
        current: true,
        isDefault: true,
        upstream: "origin/main",
        ahead: 1,
        behind: 0,
        worktreePath: "/opaque/main",
      }),
      makeRef("feature", {
        upstream: null,
        worktreePath: "/opaque/feature",
      }),
    ],
    remoteBranches: [makeRef("origin/main", { isDefault: true })],
    tags: [makeRef("v1.0.0", { tipSha: "0".repeat(40) })],
    worktrees: [],
    inProgressOperation: null,
    conflictedPaths: [],
  };
  h.status = {
    isRepo: true,
    sourceControlProvider: { kind: "github", name: "GitHub", baseUrl: "https://github.com" },
    hasPrimaryRemote: true,
    isDefaultRef: true,
    refName: "main",
    defaultRefName: "main",
    hasWorkingTreeChanges: true,
    workingTree: {
      files: [
        { path: "src/app.ts", status: "modified", area: "unstaged", insertions: 2, deletions: 1 },
      ],
      insertions: 2,
      deletions: 1,
    },
    hasUpstream: true,
    aheadCount: 1,
    behindCount: 0,
    aheadOfDefaultCount: 0,
    pr: null,
  } as VcsStatusResult;
  h.stashes = [
    {
      index: 0,
      sha: "s".repeat(40),
      message: "WIP local work",
      committedAtMs: 1_700_000_000_000,
      parents: [],
      files: [{ path: "src/app.ts", status: "modified", insertions: 2, deletions: 1 }],
    },
  ];
  h.commitPage = {
    generation: 1,
    pinnedTips: [],
    commits: [
      {
        sha: "c".repeat(40),
        shortSha: "ccccccc",
        parents: ["b".repeat(40)],
        decorations: ["HEAD -> main"],
        subject: "Latest commit",
        body: "",
        authorName: "Test User",
        authorEmail: "user@example.test",
        authoredAtMs: 1_700_000_000_000,
        committerName: "Test User",
        committerEmail: "user@example.test",
        committedAtMs: 1_700_000_000_000,
        changedFiles: ["src/app.ts"],
      },
    ],
    nextOffset: null,
    exhausted: true,
    degradedToAllPaging: false,
  };
  h.runOperation.mockReset();
  h.runOperation.mockImplementation((_reg, { input }, onEvent) => {
    const finished = { _tag: "finished", operation: input._tag, message: "Done." };
    onEvent(finished);
    return { cancel: vi.fn(), result: Promise.resolve({ _tag: "Success", value: finished }) };
  });
  h.runSignIn.mockReset();
  h.runSignIn.mockImplementation(() => ({
    cancel: vi.fn(),
    result: Promise.resolve({ _tag: "Success", value: { outcome: "signedIn", message: "" } }),
  }));
  h.commit.mockReset();
  h.commit.mockResolvedValue({
    _tag: "Success",
    value: { sha: "9".repeat(40) },
  });
  h.refreshStatus.mockReset();
  h.refreshStatus.mockImplementation(() => Promise.resolve({ _tag: "Success", value: h.status }));
  h.stageFiles.mockReset();
  h.stageFiles.mockResolvedValue({ _tag: "Success", value: undefined });
  h.unstageFiles.mockReset();
  h.unstageFiles.mockResolvedValue({ _tag: "Success", value: undefined });
  h.undoCommit.mockReset();
  h.undoCommit.mockResolvedValue({
    _tag: "Success",
    value: {
      summary: "Restored header undo summary",
      description: "Restored header undo body",
      coAuthors: [{ name: "Ada Lovelace", email: "ada@example.test" }],
    },
  });

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
});

describe("GitManager Phase 1 action parity & layout contract", () => {
  it.each([360, 1200] as const)(
    "preserves all legacy actions and omits excluded controls at %ipx width",
    async (width) => {
      setPanelWidth(width);
      await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));

      // Environment chip stays; project name chip & excluded controls NEVER appear.
      expect(container.querySelector('[data-testid="git-manager-environment"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="git-manager-project"]')).toBeNull();
      expect(container.textContent).not.toContain("SecretProjectName");
      for (const tabLabel of ["Pipelines", "MR / PR", "Settings"]) {
        expect(findTab(tabLabel)).toBeUndefined();
      }
      expect(container.querySelector('[aria-label="Language selector"]')).toBeNull();

      // Repo Overview button is enabled in Phase 5 and opens the current-environment Repo Overview view.
      const overviewBtn = findButton("Repo Overview");
      expect(overviewBtn?.disabled).toBe(false);
      expect(overviewBtn?.getAttribute("aria-disabled")).toBeNull();
      expect(overviewBtn?.getAttribute("aria-pressed")).toBe("false");

      // Phase 4 retires the header worktree selector (replaced by Worktrees tab "View here").
      expect(container.querySelector('[aria-label="Worktree"]')).toBeNull();
      expect(container.querySelector('[aria-label="Choose branch"]')).not.toBeNull();
      expect(findButton("Fetch")).not.toBeUndefined();
      expect(findButton("Pull")).not.toBeUndefined();
      expect(findButton("Push")).not.toBeUndefined();
      expect(findButton("Refresh repository")).not.toBeUndefined();
      expect(findButton("Search Git actions")).not.toBeUndefined();
      expect(findButton("Undo")).not.toBeUndefined();

      // Worktrees tab provides full View here checkout-switching parity at both widths.
      await act(async () => findTab("Worktrees")?.click());
      expect(findTab("Worktrees")?.getAttribute("aria-selected")).toBe("true");
      const viewFeatureBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="View feature here"]',
      );
      expect(viewFeatureBtn).not.toBeNull();
      expect(viewFeatureBtn?.disabled).toBe(false);
      await act(async () => viewFeatureBtn?.click());
      expect(useGitManagerStore.getState().selectViewState(projectRef).selectedWorktreeCwd).toBe(
        "/opaque/feature",
      );
      // Return to main checkout & Graph tab for the rest of the parity assertions.
      const viewMainBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="View main here"]',
      );
      await act(async () => viewMainBtn?.click());
      await act(async () => findTab("Graph")?.click());

      // Push confirmation retains "Also push tags"
      await act(async () => findButton("Push")?.click());
      expect(document.body.textContent).toContain("Also push tags");
      await act(async () => findButton("Cancel")?.click());

      // New branch is promoted to the main toolbar before Stash; overflow menu keeps Merge/Rebase
      const headerButtons = [...container.querySelectorAll<HTMLButtonElement>("header button")];
      const newBranchIndex = headerButtons.findIndex(
        (btn) => btn.getAttribute("aria-label") === "New branch",
      );
      const stashIndex = headerButtons.findIndex(
        (btn) => btn.getAttribute("aria-label") === "Stash",
      );
      expect(newBranchIndex).toBeGreaterThan(-1);
      expect(stashIndex).toBeGreaterThan(newBranchIndex);

      const moreBtn = findButton("More Git actions");
      expect(moreBtn).not.toBeUndefined();
      await act(async () => moreBtn?.click());
      const overflowMenuItems = [
        ...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ].map((el) => el.textContent?.trim() ?? "");
      expect(overflowMenuItems.some((text) => text.includes("Show pull requests"))).toBe(false);
      expect(overflowMenuItems).not.toContain("New branch");
      expect(overflowMenuItems.some((text) => text.includes("Merge main into"))).toBe(true);
      expect(overflowMenuItems).toContain("Merge…");
      expect(overflowMenuItems).toContain("Rebase…");

      // Rounded tabs include Graph, Commit (with badge), Worktrees, Stash, Reflog, Tags
      expect(findTab("Graph")).toBeDefined();
      expect(findTab("Commit")?.textContent).toContain("1");
      expect(findTab("Worktrees")).toBeDefined();
      expect(findTab("Stash")).toBeDefined();
      expect(findTab("Reflog")).toBeDefined();
      expect(findTab("Tags")).toBeDefined();

      // Non-mutating header Stash navigates to Stash tab without dispatching stash-push
      await act(async () => findButton("Stash")?.click());
      expect(findTab("Stash")?.getAttribute("aria-selected")).toBe("true");
      expect(h.runOperation).not.toHaveBeenCalled();

      // Stash tab preserves stash creation (stash-push) + list/apply/pop/drop
      const stashInput = container.querySelector<HTMLInputElement>(
        'input[aria-label="Stash message"]',
      );
      expect(stashInput).not.toBeNull();
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          stashInput!,
          "Save work",
        );
        stashInput!.dispatchEvent(new Event("input", { bubbles: true }));
        stashInput!.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await act(async () => findButton("Stash changes")?.click());
      expect(h.runOperation).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          input: expect.objectContaining({
            _tag: "stash-push",
            message: "Save work",
          }),
        }),
        expect.any(Function),
      );

      // Tags tab offers Create tag...
      await act(async () => findTab("Tags")?.click());
      const createTagBtn = findButton("Create tag");
      expect(createTagBtn).toBeDefined();
      await act(async () => createTagBtn?.click());
      const dialogsText = [...document.body.querySelectorAll('[role="dialog"]')]
        .map((el) => el.textContent ?? "")
        .join("\n");
      expect(dialogsText).toContain("Create Tag");
      const cancelBtn = [...document.body.querySelectorAll<HTMLButtonElement>("button")].findLast(
        (btn) => btn.textContent?.includes("Cancel"),
      );
      await act(async () => cancelBtn?.click());

      // Zero font sizes below text-xs (12px)
      expect(textSizesBelowTextXs(container.innerHTML)).toEqual([]);
    },
  );

  it("triggers header Undo from Graph tab (Commit Box unmounted) and restores summary, description, and co-authors in Commit and submits them", async () => {
    const headSha = "a".repeat(40);
    h.reflogSnapshot = {
      headSha,
      entries: [
        {
          sha: headSha,
          shortSha: "aaaaaaa",
          previousHeadSha: "b".repeat(40),
          selector: "HEAD@{0}",
          kind: "commit",
          message: "commit: latest work",
          timestamp: 1_700_000_000_000,
          rewindsPushed: false,
        },
      ],
    };
    await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
    expect(findTab("Graph")?.getAttribute("aria-selected")).toBe("true");
    expect(container.querySelector('form[aria-label="Commit Changes"]')).toBeNull();
    expect(h.getReflogCalls).toBe(0);

    await act(async () => findButton("Undo")?.click());
    expect(h.getReflogCalls).toBe(1);
    expect(document.body.textContent).toContain("Undo Recent Action");
    await act(async () => findButton("Undo Commit")?.click());

    await vi.waitFor(() => expect(h.undoCommit).toHaveBeenCalledOnce());

    await act(async () => findTab("Commit")?.click());
    const summary = container.querySelector<HTMLInputElement>("#git-manager-summary");
    const description = container.querySelector<HTMLTextAreaElement>("#git-manager-description");
    expect(summary?.value).toBe("Restored header undo summary");
    expect(description?.value).toBe("Restored header undo body");
    expect(container.textContent).toContain("Ada Lovelace <ada@example.test>");

    await act(async () => {
      container
        .querySelector<HTMLFormElement>('form[aria-label="Commit Changes"]')
        ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => expect(h.commit).toHaveBeenCalledOnce());
    expect(h.commit).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          summary: "Restored header undo summary",
          description: "Restored header undo body",
          coAuthors: [{ name: "Ada Lovelace", email: "ada@example.test" }],
        }),
      }),
    );
  });

  it("owns getRefs from a single GitManagerPanel subscriber without duplicates in toolbar, Changes, or PR dialog", async () => {
    await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
    expect(h.getRefsCalls).toBe(1);
    await act(async () => findTab("Commit")?.click());
    expect(h.getRefsCalls).toBe(1);
    const searchBtn = findButton("Search Git actions");
    expect(searchBtn).toBeDefined();
    await act(async () => searchBtn!.click());
    const showPrItem = [
      ...document.body.querySelectorAll<HTMLElement>('[role="option"], button'),
    ].find((el) => el.textContent?.includes("Show pull requests"));
    expect(showPrItem).toBeDefined();
    await act(async () => showPrItem!.click());
    const createPrBtn = findButton("Create pull request");
    expect(createPrBtn).toBeDefined();
    await act(async () => createPrBtn!.click());
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    expect(h.getRefsCalls).toBe(1);
  });

  it("resizes the inline branches sidebar via its vertical separator and persists width", async () => {
    window.localStorage.removeItem("bibcode:git-manager-branches-width");
    await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
    const separator = container.querySelector<HTMLElement>(
      '[role="separator"][aria-label="Resize branches sidebar"]',
    );
    expect(separator).not.toBeNull();
    expect(separator?.getAttribute("aria-orientation")).toBe("vertical");
    const initialWidth = Number(separator?.getAttribute("aria-valuenow"));
    expect(initialWidth).toBe(240);

    await act(async () => {
      separator?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(Number(separator?.getAttribute("aria-valuenow"))).toBe(256);
    expect(container.querySelector<HTMLElement>('aside[aria-label="Branches"]')?.style.width).toBe(
      "256px",
    );

    await act(async () => {
      separator?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(Number(separator?.getAttribute("aria-valuenow"))).toBe(240);
  });

  it("shows visual refresh feedback only on refresh and stays idle with live status subscriptions", async () => {
    await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
    const refreshBtn = findButton("Refresh repository");
    expect(refreshBtn).toBeDefined();
    expect(refreshBtn?.getAttribute("aria-busy")).toBeNull();
    expect(refreshBtn?.querySelector(".motion-safe\\:animate-spin")).toBeNull();

    await act(async () => refreshBtn!.click());
    expect(refreshBtn?.getAttribute("aria-busy")).toBe("true");
    expect(refreshBtn?.querySelector(".motion-safe\\:animate-spin")).not.toBeNull();
  });

  it("clears drag cursor and user-select when the inline branches sidebar hides mid-drag", async () => {
    await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
    const separator = container.querySelector<HTMLElement>(
      '[role="separator"][aria-label="Resize branches sidebar"]',
    );
    expect(separator).not.toBeNull();
    Object.defineProperty(separator!, "setPointerCapture", {
      value: vi.fn(),
      configurable: true,
    });
    Object.defineProperty(separator!, "hasPointerCapture", {
      value: vi.fn(() => true),
      configurable: true,
    });
    Object.defineProperty(separator!, "releasePointerCapture", {
      value: vi.fn(),
      configurable: true,
    });

    await act(async () => {
      separator!.dispatchEvent(
        new PointerEvent("pointerdown", { button: 0, pointerId: 7, clientX: 240, bubbles: true }),
      );
    });
    expect(document.body.style.cursor).toBe("col-resize");
    expect(document.body.style.userSelect).toBe("none");

    const hideBtn = findButton("Hide Branches sidebar");
    expect(hideBtn).toBeDefined();
    await act(async () => hideBtn!.click());
    expect(document.body.style.cursor).toBe("");
    expect(document.body.style.userSelect).toBe("");
  });

  it("defines derived --git-lane-1..8 tokens in both light and dark blocks of index.css", () => {
    const css = NodeFS.readFileSync(`${import.meta.dirname}/../../index.css`, "utf8");
    const lightStart = css.indexOf(":root {\n  color-scheme: light;");
    const darkStart = css.indexOf("@variant dark {", lightStart);
    const darkEnd = css.indexOf("\n}\n", darkStart);
    const lightBlock = css.slice(lightStart, darkStart);
    const darkBlock = css.slice(darkStart, darkEnd);

    for (let i = 1; i <= 8; i += 1) {
      expect(lightBlock).toMatch(new RegExp(`--git-lane-${i}:\\s*[^;#]*var\\(--`));
      expect(darkBlock).toMatch(new RegExp(`--git-lane-${i}:\\s*[^;#]*var\\(--`));
    }
  });

  it("cancelling sidebar remote branch deletion clears its pending sign-in offer so sign-in completion never resends delete", async () => {
    const offer = {
      remote: "origin",
      destination: "https://gitlab.example.test/example-group/sample-project.git",
      host: "gitlab.example.test",
      direction: "push" as const,
    };
    const resume = {
      _tag: "remote-branch-delete" as const,
      cwd: "/opaque/main",
      projectId: "project-1" as never,
      remote: "origin",
      branch: "topic",
      expectedDestination: offer.destination,
    };
    const signInRequired = {
      _tag: "failed",
      operation: "remote-branch-delete",
      code: "sign-in-required",
      message: "Sign in to continue.",
      blocked: null,
      signIn: { ...offer, resume },
    };
    h.refsSnapshot = {
      ...h.refsSnapshot!,
      remoteBranches: [makeRef("origin/main", { isDefault: true }), makeRef("origin/topic")],
    };
    let resolveSignIn: (value: unknown) => void = () => undefined;
    const cancelSignInHandle = vi.fn();
    h.runSignIn.mockImplementation(() => ({
      cancel: cancelSignInHandle,
      result: new Promise((resolve) => {
        resolveSignIn = resolve;
      }),
    }));
    h.runOperation.mockImplementation((_reg, { input }, onEvent) => {
      if (input._tag === "remote-branch-delete") {
        onEvent(signInRequired);
        return {
          cancel: vi.fn(),
          result: Promise.resolve({ _tag: "Success", value: signInRequired }),
        };
      }
      const finished = { _tag: "finished", operation: input._tag, message: "Done." };
      onEvent(finished);
      return { cancel: vi.fn(), result: Promise.resolve({ _tag: "Success", value: finished }) };
    });

    await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));

    // Expand Remote section in Branches sidebar and open delete dialog for origin/topic.
    const remoteToggle = [...container.querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
      btn.textContent?.includes("Remote"),
    );
    expect(remoteToggle).toBeDefined();
    await act(async () => remoteToggle?.click());

    const deleteRemoteBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Delete remote branch origin/topic"]',
    );
    expect(deleteRemoteBtn).not.toBeNull();
    await act(async () => deleteRemoteBtn?.click());

    const dialog = [...document.body.querySelectorAll('[role="dialog"]')].find((el) =>
      el.textContent?.includes("Delete Remote Branch?"),
    );
    expect(dialog).toBeDefined();
    const confirmCheck = dialog?.querySelector<HTMLInputElement>('input[name="confirm-delete"]');
    expect(confirmCheck).not.toBeNull();
    await act(async () => confirmCheck?.click());

    const deleteSubmit = [...(dialog?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
      (btn) => btn.textContent?.includes("Delete remote branch"),
    );
    await act(async () => deleteSubmit?.click());

    expect(h.runOperation).toHaveBeenCalledTimes(1);
    expect(dialog?.textContent).toContain("gitlab.example.test");

    // Start sign-in, then click the dialog footer Cancel button before sign-in completes.
    await act(async () => findButton("Sign in")?.click());
    const dialogCancel = [
      ...(dialog?.querySelectorAll<HTMLButtonElement>("button") ?? []),
    ].findLast((btn) => btn.textContent?.trim() === "Cancel");
    expect(dialogCancel).toBeDefined();
    await act(async () => dialogCancel?.click());

    expect(cancelSignInHandle).toHaveBeenCalled();
    expect(
      [...document.body.querySelectorAll('[role="dialog"]')].some((el) =>
        el.textContent?.includes("Delete Remote Branch?"),
      ),
    ).toBe(false);
    expect(container.textContent).not.toContain("gitlab.example.test");

    // Simulate sign-in completing afterwards -> ZERO second delete RPC is sent.
    await act(async () =>
      resolveSignIn({ _tag: "Success", value: { outcome: "signedIn", message: "" } }),
    );
    expect(h.runOperation).toHaveBeenCalledTimes(1);

    // Also verify cancelling in approval phase (before clicking Sign in) clears the offer
    // so a later Fetch sign-in resumes Fetch and never resends remote-branch-delete.
    const fetchResume = {
      _tag: "fetch" as const,
      cwd: "/opaque/main",
      projectId: "project-1" as never,
      remote: "origin",
      expectedDestination: offer.destination,
    };
    const fetchSignIn = {
      _tag: "failed" as const,
      operation: "fetch",
      code: "sign-in-required",
      message: "Sign in to continue.",
      blocked: null,
      signIn: { ...offer, direction: "fetch" as const, resume: fetchResume },
    };
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Delete remote branch origin/topic"]')
        ?.click(),
    );
    const secondDialog = [...document.body.querySelectorAll('[role="dialog"]')].find((el) =>
      el.textContent?.includes("Delete Remote Branch?"),
    );
    await act(async () =>
      secondDialog?.querySelector<HTMLInputElement>('input[name="confirm-delete"]')?.click(),
    );
    await act(async () =>
      [...(secondDialog?.querySelectorAll<HTMLButtonElement>("button") ?? [])]
        .find((btn) => btn.textContent?.includes("Delete remote branch"))
        ?.click(),
    );
    await act(async () =>
      [...(secondDialog?.querySelectorAll<HTMLButtonElement>("button") ?? [])]
        .findLast((btn) => btn.textContent?.trim() === "Cancel")
        ?.click(),
    );
    expect(container.textContent).not.toContain("gitlab.example.test");

    h.runOperation.mockImplementation((_reg, { input }, onEvent) => {
      if (input._tag === "fetch") {
        onEvent(fetchSignIn);
        return {
          cancel: vi.fn(),
          result: Promise.resolve({ _tag: "Success", value: fetchSignIn }),
        };
      }
      const finished = { _tag: "finished", operation: input._tag, message: "Done." };
      onEvent(finished);
      return { cancel: vi.fn(), result: Promise.resolve({ _tag: "Success", value: finished }) };
    });
    h.runSignIn.mockImplementation(() => ({
      cancel: vi.fn(),
      result: Promise.resolve({ _tag: "Success", value: { outcome: "signedIn", message: "" } }),
    }));
    await act(async () => findButton("Fetch")?.click());
    await act(async () => findButton("Sign in")?.click());
    expect(h.runOperation.mock.calls.map((call) => call[1].input._tag)).toEqual([
      "remote-branch-delete",
      "remote-branch-delete",
      "fetch",
      "fetch",
    ]);
  });

  it("displays typed Undo refusal inside the open header Undo confirmation dialog", async () => {
    const headSha = "a".repeat(40);
    h.reflogSnapshot = {
      headSha,
      entries: [
        {
          sha: headSha,
          shortSha: "aaaaaaa",
          previousHeadSha: "b".repeat(40),
          selector: "HEAD@{0}",
          kind: "commit",
          message: "commit: tagged head",
          timestamp: 1_700_000_000_000,
          rewindsPushed: false,
        },
      ],
    };
    h.undoCommit.mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.fail(
        new GitManagerOperationError({
          operation: "undo-commit",
          code: "tagged-commit",
          message: "Cannot undo commit because HEAD is tagged v1.0.0.",
          blocked: null,
        }),
      ),
    });

    await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
    await act(async () => findButton("Undo")?.click());
    await act(async () => findButton("Undo Commit")?.click());

    const undoDialog = [...document.body.querySelectorAll('[role="dialog"]')].find((el) =>
      el.textContent?.includes("Undo Recent Action"),
    );
    expect(undoDialog).toBeDefined();
    expect(undoDialog?.querySelector('[role="alert"]')?.textContent).toContain(
      "Cannot undo commit because HEAD is tagged v1.0.0.",
    );
  });

  it("uses responsive overlay Branches and stacked Stash layout at 360px vs inline side-by-side layout at 1200px", async () => {
    // 360px narrow mode
    setPanelWidth(360);
    await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));

    // Branches defaults collapsed in narrow mode so tabs and content keep full width.
    expect(container.querySelector('aside[aria-label="Branches"]')).toBeNull();
    const toggleBranches = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Show Branches sidebar"]',
    );
    expect(toggleBranches?.getAttribute("aria-pressed")).toBe("false");

    // Toggling opens Branches as an overlay/drawer with a close button while tabs remain scrollable.
    await act(async () => toggleBranches?.click());
    const overlayAside = container.querySelector<HTMLElement>('aside[aria-label="Branches"]');
    expect(overlayAside).not.toBeNull();
    expect(overlayAside?.getAttribute("data-layout")).toBe("overlay");
    expect(overlayAside?.className).toContain("absolute");
    expect(
      overlayAside?.querySelector('button[aria-label="Collapse branches sidebar"]'),
    ).not.toBeNull();

    const tabListWrapper = container.querySelector('[role="tablist"]')?.parentElement;
    expect(tabListWrapper?.className).toContain("overflow-x-auto");
    for (const tabEl of container.querySelectorAll<HTMLElement>('[role="tab"]')) {
      expect(tabEl.className).toContain("shrink-0");
    }

    // Close overlay and inspect Stash vertical stack at 360px.
    await act(async () =>
      overlayAside
        ?.querySelector<HTMLButtonElement>('button[aria-label="Collapse branches sidebar"]')
        ?.click(),
    );
    await act(async () => findTab("Stash")?.click());
    const narrowSplit = container.querySelector<HTMLElement>(
      '[data-testid="git-manager-stash-split"]',
    );
    expect(narrowSplit).not.toBeNull();
    expect(narrowSplit?.className).toContain("flex-col");
    expect(narrowSplit?.className).not.toContain("grid-cols-[minmax(14rem,32%)_minmax(0,1fr)]");

    // 1200px wide mode
    await act(async () => root.unmount());
    root = createRoot(container);
    setPanelWidth(1200);
    useGitManagerStore.setState({ byProjectKey: {}, toolbarByProjectKey: {} });
    await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));

    const wideAside = container.querySelector<HTMLElement>('aside[aria-label="Branches"]');
    expect(wideAside).not.toBeNull();
    expect(wideAside?.getAttribute("data-layout")).toBe("inline");
    expect(wideAside?.className).not.toContain("absolute");

    await act(async () => findTab("Stash")?.click());
    const wideSplit = container.querySelector<HTMLElement>(
      '[data-testid="git-manager-stash-split"]',
    );
    expect(wideSplit?.className).toContain("grid-cols-[minmax(14rem,32%)_minmax(0,1fr)]");
  });

  it("defaults single-tag Push and Create-tag push-after-create to the checked-out branch upstream remote and falls back to remotes[0]", async () => {
    const typeTagInput = async (value: string) => {
      const input = document.body.querySelector<HTMLInputElement>('input[aria-label="Tag name"]');
      expect(input).not.toBeNull();
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input!,
          value,
        );
        input!.dispatchEvent(new Event("input", { bubbles: true }));
        input!.dispatchEvent(new Event("change", { bubbles: true }));
      });
    };

    h.refsSnapshot = {
      ...h.refsSnapshot!,
      remotes: ["origin", "release"],
      localBranches: [
        makeRef("main", {
          current: true,
          isDefault: true,
          upstream: "release/topic",
          worktreePath: "/opaque/main",
        }),
      ],
    };

    await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
    await act(async () => findTab("Tags")?.click());

    // Single-tag Push defaults to "release"
    const pushTagBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Push tag v1.0.0"]',
    );
    expect(pushTagBtn).not.toBeNull();
    await act(async () => pushTagBtn?.click());
    const pushDialog = [...document.body.querySelectorAll('[role="dialog"]')].find((el) =>
      el.textContent?.includes("Push tag v1.0.0"),
    );
    expect(pushDialog?.textContent).toContain("to release.");
    await act(async () => findButton("Push Tag")?.click());
    expect(h.runOperation).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        input: expect.objectContaining({
          _tag: "tag-push",
          name: "v1.0.0",
          remote: "release",
        }),
      }),
      expect.any(Function),
    );

    // Create-tag push-after-create defaults to "release"
    await act(async () => findButton("Create tag")?.click());
    const pushReleaseCheckbox = document.body.querySelector<HTMLElement>(
      '[aria-label="Push to release after creating"]',
    );
    expect(pushReleaseCheckbox).not.toBeNull();
    await typeTagInput("v2.0.0");
    await act(async () => pushReleaseCheckbox?.closest("label")?.click());
    await act(async () => findButton("Create Tag")?.click());
    expect(h.runOperation).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        input: expect.objectContaining({
          _tag: "tag-create",
          name: "v2.0.0",
          pushRemote: "release",
        }),
      }),
      expect.any(Function),
    );

    // Falls back to remotes[0] ("origin") when no upstream remote is configured.
    h.refsSnapshot = {
      ...h.refsSnapshot,
      localBranches: [
        makeRef("main", {
          current: true,
          isDefault: true,
          upstream: null,
          worktreePath: "/opaque/main",
        }),
      ],
    };
    await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Push tag v1.0.0"]')?.click(),
    );
    const fallbackPushDialog = [...document.body.querySelectorAll('[role="dialog"]')].find((el) =>
      el.textContent?.includes("Push tag v1.0.0"),
    );
    expect(fallbackPushDialog?.textContent).toContain("to origin.");
    await act(async () =>
      [...(fallbackPushDialog?.querySelectorAll<HTMLButtonElement>("button") ?? [])]
        .find((btn) => btn.textContent?.trim() === "Cancel")
        ?.click(),
    );

    await act(async () => findButton("Create tag")?.click());
    expect(
      document.body.querySelector('[aria-label="Push to origin after creating"]'),
    ).not.toBeNull();
  });

  it("requires a non-empty trimmed Stash message, keeps Stash changes disabled for blank/whitespace input, and trims on submit", async () => {
    await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
    await act(async () => findTab("Stash")?.click());

    const stashInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Stash message"]',
    );
    expect(stashInput).not.toBeNull();
    expect(stashInput?.placeholder).not.toContain("optional");
    expect(container.textContent).toContain("Enter a message to save a stash.");

    const stashBtn = () => findButton("Stash changes")!;
    expect(stashBtn().disabled).toBe(true);
    const describedBy = stashBtn().getAttribute("aria-describedby") ?? "";
    expect(describedBy).not.toBe("");
    expect(document.getElementById(describedBy)?.textContent).toContain(
      "Enter a message to save a stash.",
    );

    // Empty submit does nothing.
    await act(async () => stashBtn().click());
    expect(h.runOperation).not.toHaveBeenCalled();

    // Whitespace-only keeps button disabled and sends zero RPCs.
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        stashInput!,
        "   \t  ",
      );
      stashInput!.dispatchEvent(new Event("input", { bubbles: true }));
      stashInput!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(stashBtn().disabled).toBe(true);
    expect(container.textContent).toContain("Enter a message to save a stash.");
    await act(async () => {
      stashInput!
        .closest("form")
        ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(h.runOperation).not.toHaveBeenCalled();

    // Non-empty message enables button, hides hint, and trims on submit.
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        stashInput!,
        "  Save work  ",
      );
      stashInput!.dispatchEvent(new Event("input", { bubbles: true }));
      stashInput!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(stashBtn().disabled).toBe(false);
    await act(async () => stashBtn().click());
    expect(h.runOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        input: expect.objectContaining({
          _tag: "stash-push",
          message: "Save work",
        }),
      }),
      expect.any(Function),
    );
  });

  it("uses authoritative upstreamRemote when remotes include slash-prefixed names (origin vs origin/fork)", async () => {
    h.refsSnapshot = {
      ...h.refsSnapshot!,
      remotes: ["origin", "origin/fork"],
      localBranches: [
        makeRef("main", {
          current: true,
          isDefault: true,
          upstream: "origin/fork/topic",
          upstreamRemote: "origin",
          ahead: 1,
          behind: 0,
          worktreePath: "/opaque/main",
        }),
      ],
    };

    await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
    await act(async () => findButton("Push")?.click());
    const pushConfirmDialog = [...document.body.querySelectorAll('[role="dialog"]')].find((el) =>
      el.textContent?.includes("Also push tags"),
    );
    expect(pushConfirmDialog?.textContent).toContain("Push main to origin?");
    const confirmPushBtn = [
      ...(pushConfirmDialog?.querySelectorAll<HTMLButtonElement>("button") ?? []),
    ].find((btn) => btn.textContent?.trim() === "Push");
    await act(async () => confirmPushBtn?.click());
    expect(h.runOperation).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        input: expect.objectContaining({
          _tag: "push",
          remote: "origin",
          remoteBranch: "fork/topic",
        }),
      }),
      expect.any(Function),
    );

    await act(async () => findTab("Tags")?.click());
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Push tag v1.0.0"]')?.click(),
    );
    const pushDialog = [...document.body.querySelectorAll('[role="dialog"]')].find((el) =>
      el.textContent?.includes("Push tag v1.0.0"),
    );
    expect(pushDialog?.textContent).toContain("to origin.");
    expect(pushDialog?.textContent).not.toContain("origin/fork");
  });

  it("wraps GitManagerStashDiff section directly in an @container boundary so section and file list evaluate one container width", async () => {
    setPanelWidth(800);
    await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
    expect(container.querySelector('aside[aria-label="Branches"]')).not.toBeNull();

    await act(async () => findTab("Stash")?.click());
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Select stash stash@{0}"]')
        ?.click(),
    );
    const diffSection = container.querySelector<HTMLElement>('section[aria-label="Stash 0 diff"]');
    expect(diffSection).not.toBeNull();
    expect(diffSection?.className).not.toContain("@container");
    expect(diffSection?.parentElement?.className).toContain("@container");
  });

  it("closes header Undo confirmation in GitManagerPanel without calling undoCommit when branch switches at the same HEAD SHA", async () => {
    const sharedSha = "abc1234".padEnd(40, "0");
    const snapshotFor = (branchName: string): GitManagerRefsSnapshot => ({
      ...h.refsSnapshot!,
      headRef: branchName,
      localBranches: [
        makeRef("feature-a", {
          current: branchName === "feature-a",
          tipSha: sharedSha,
          worktreePath: "/opaque/main",
        }),
        makeRef("feature-b", {
          current: branchName === "feature-b",
          tipSha: sharedSha,
          worktreePath: "/opaque/main",
        }),
      ],
    });
    h.refsSnapshot = snapshotFor("feature-a");

    await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
    await act(async () => findButton("Undo")?.click());
    expect(document.body.textContent).toContain("Undo Recent Action");
    expect(document.body.textContent).toContain("feature-a");

    h.refsSnapshot = snapshotFor("feature-b");
    await act(async () => {
      useGitManagerStore.getState().setSelectedRef(projectRef, "feature-b");
    });

    expect(document.body.textContent).not.toContain("Undo Recent Action");
    expect(h.undoCommit).not.toHaveBeenCalled();
  });

  it("wires branch-menu Push remoteBranch, Rebase force-push confirmation, ref identity disambiguation, PR initialSourceBranch, and Open file disablement", async () => {
    setPanelWidth(1200);
    const localCollidingSha = "1".repeat(40);
    const remoteCollidingSha = "2".repeat(40);
    h.refsSnapshot = {
      ...h.refsSnapshot!,
      headRef: "main",
      defaultBranch: "main",
      remotes: ["origin"],
      localBranches: [
        makeRef("main", {
          current: true,
          isDefault: true,
          fullName: "refs/heads/main",
          tipSha: "0".repeat(40),
          upstream: "origin/main",
          upstreamRemote: "origin",
          worktreePath: "/opaque/main",
        }),
        makeRef("origin/topic", {
          fullName: "refs/heads/origin/topic",
          tipSha: localCollidingSha,
          upstream: "origin/review/topic",
          upstreamRemote: "origin",
        }),
      ],
      remoteBranches: [
        makeRef("origin/main", {
          fullName: "refs/remotes/origin/main",
          isDefault: true,
          tipSha: "0".repeat(40),
        }),
        makeRef("origin/topic", {
          fullName: "refs/remotes/origin/topic",
          tipSha: remoteCollidingSha,
        }),
      ],
    };

    const openBranchMenu = async (branchName: string, remote = false) => {
      if (remote && container.querySelector('ul[aria-label="Remote branches"]') === null) {
        const remoteToggle = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
          (btn) =>
            btn.getAttribute("aria-expanded") !== null && btn.textContent?.includes("Remote"),
        );
        expect(remoteToggle).toBeDefined();
        await act(async () => remoteToggle?.click());
      }
      const list = container.querySelector(
        remote ? 'ul[aria-label="Remote branches"]' : 'ul[aria-label="Local branches"]',
      );
      expect(list).not.toBeNull();
      const target = list?.querySelector<HTMLButtonElement>(
        `button[aria-label="Branch actions for ${branchName}"]`,
      );
      expect(target).not.toBeNull();
      await act(async () => target?.click());
    };
    const clickMenuAction = async (actionId: string) => {
      const item = document.body.querySelector<HTMLElement>(
        `[data-branch-menu-action="${actionId}"]`,
      );
      expect(item).not.toBeNull();
      await act(async () => item?.click());
    };

    await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));

    // Finding 1: Branch-menu Push sends explicit remoteBranch parsed after <remote>/
    await openBranchMenu("origin/topic", false);
    await clickMenuAction("push");
    expect(h.runOperation).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        input: expect.objectContaining({
          _tag: "push",
          remote: "origin",
          localBranch: "origin/topic",
          remoteBranch: "review/topic",
        }),
      }),
      expect.any(Function),
    );

    // Finding 3: Branch-menu Rebase on pushed current branch stops at warn-force-push confirmation
    h.runOperation.mockClear();
    await openBranchMenu("origin/topic", false);
    await clickMenuAction("rebase");
    expect(h.runOperation).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Rewrite Rebase History?");
    const confirmRewrite = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === "Rewrite History",
    );
    expect(confirmRewrite).toBeDefined();
    await act(async () => confirmRewrite?.click());
    expect(h.runOperation).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        input: expect.objectContaining({
          _tag: "rebase",
          base: "origin/topic",
          target: "main",
        }),
      }),
      expect.any(Function),
    );

    // Finding 4: Remote branch Show history pins remote tip (NOT colliding local branch)
    await openBranchMenu("origin/topic", true);
    await clickMenuAction("show-history");
    expect(h.commitCalls.at(-1)).toEqual(
      expect.objectContaining({
        input: expect.objectContaining({
          pinnedTips: [remoteCollidingSha],
        }),
      }),
    );

    // Finding 4: Remote branch Compare with default passes qualified ref while displaying short name
    await openBranchMenu("origin/topic", true);
    await clickMenuAction("compare-with-default");
    expect(h.compareCalls.at(-1)).toEqual(
      expect.objectContaining({
        input: expect.objectContaining({
          baseBranch: "refs/heads/main",
          targetBranch: "refs/remotes/origin/topic",
        }),
      }),
    );
    expect(container.textContent).toContain("origin/topic");

    // Finding 13: Branch-menu Merge request preselects the clicked branch
    await openBranchMenu("origin/topic", false);
    await clickMenuAction("merge-request");
    expect(document.body.textContent).toContain("origin/topic");
    const cancelPrDialog = findButton("Cancel");
    if (cancelPrDialog !== undefined) {
      await act(async () => cancelPrDialog.click());
    }

    // Finding 15: Open file exposes actionable disablement when no editor is available
    await act(async () => findTab("Commit")?.click());
    await act(async () => {
      const option = container.querySelector<HTMLElement>('[data-path="src/app.ts"]');
      if (option !== null) {
        option.click();
      } else {
        useGitManagerStore.getState().setSelectedFile(projectRef, "src/app.ts");
      }
    });
    const standaloneOpenBtn = findButton("Open file");
    expect(standaloneOpenBtn).toBeDefined();
    expect(standaloneOpenBtn?.disabled).toBe(true);
    expect(standaloneOpenBtn?.parentElement?.getAttribute("title")).toBe(
      "Configure an editor in Settings to open files in your editor.",
    );
    const standaloneReasonId = standaloneOpenBtn?.getAttribute("aria-describedby");
    expect(standaloneReasonId).toBeTruthy();
    expect(document.getElementById(standaloneReasonId!)?.textContent).toBe(
      "Configure an editor in Settings to open files in your editor.",
    );

    const openCheckoutFile = vi.fn();
    await act(async () =>
      root.render(
        <GitManagerPanel
          projectRef={projectRef}
          openCheckoutFileDisabledReason={() =>
            "Configure an editor in Settings to open files from another checkout."
          }
          onOpenCheckoutFile={openCheckoutFile}
        />,
      ),
    );
    const checkoutOpenBtn = findButton("Open file");
    expect(checkoutOpenBtn).toBeDefined();
    expect(checkoutOpenBtn?.disabled).toBe(true);
    expect(checkoutOpenBtn?.parentElement?.getAttribute("title")).toBe(
      "Configure an editor in Settings to open files from another checkout.",
    );
    const checkoutReasonId = checkoutOpenBtn?.getAttribute("aria-describedby");
    expect(checkoutReasonId).toBeTruthy();
    expect(document.getElementById(checkoutReasonId!)?.textContent).toBe(
      "Configure an editor in Settings to open files from another checkout.",
    );
    await act(async () => checkoutOpenBtn?.click());
    expect(openCheckoutFile).not.toHaveBeenCalled();
  });

  it("sends upstreamRemoteBranch on branch-menu Push across custom fetch refspecs", async () => {
    setPanelWidth(1200);
    h.refsSnapshot = {
      generation: 1,
      headRef: "review-local",
      detachedSha: null,
      isDirty: false,
      defaultBranch: "main",
      remotes: ["origin"],
      localBranches: [
        makeRef("review-local", {
          current: true,
          upstream: "origin/review",
          upstreamRemote: "origin",
          upstreamRemoteBranch: "published",
          ahead: 1,
          worktreePath: "/opaque/main",
        }),
      ],
      remoteBranches: [makeRef("origin/review")],
      tags: [],
      worktrees: [],
      inProgressOperation: null,
      conflictedPaths: [],
    };
    await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));

    const branchTrigger = container.querySelector<HTMLButtonElement>(
      'ul[aria-label="Local branches"] button[aria-label="Branch actions for review-local"]',
    );
    expect(branchTrigger).not.toBeNull();
    await act(async () => branchTrigger?.click());

    const pushItem = document.body.querySelector<HTMLElement>('[data-branch-menu-action="push"]');
    expect(pushItem).not.toBeNull();
    await act(async () => pushItem?.click());

    expect(h.runOperation).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        input: expect.objectContaining({
          _tag: "push",
          remote: "origin",
          localBranch: "review-local",
          remoteBranch: "published",
        }),
      }),
      expect.any(Function),
    );
  });

  it("invalidates an open rebase confirmation when an external checkout changes branch or tip", async () => {
    setPanelWidth(1200);
    const mainTipSha = "1".repeat(40);
    const otherTipSha = "2".repeat(40);
    const remoteTopicSha = "3".repeat(40);
    h.refsSnapshot = {
      generation: 1,
      headRef: "main",
      detachedSha: null,
      isDirty: false,
      defaultBranch: "main",
      remotes: ["origin"],
      localBranches: [
        makeRef("main", {
          current: true,
          isDefault: true,
          tipSha: mainTipSha,
          upstream: "origin/main",
          ahead: 1,
          worktreePath: "/opaque/main",
        }),
        makeRef("other", { tipSha: otherTipSha }),
      ],
      remoteBranches: [
        makeRef("origin/main", { isDefault: true, tipSha: mainTipSha }),
        makeRef("origin/topic", { tipSha: remoteTopicSha }),
      ],
      tags: [],
      worktrees: [],
      inProgressOperation: null,
      conflictedPaths: [],
    };
    await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));

    const remoteToggle = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.getAttribute("aria-expanded") !== null && btn.textContent?.includes("Remote"),
    );
    expect(remoteToggle).toBeDefined();
    await act(async () => remoteToggle?.click());
    const trigger = container.querySelector<HTMLButtonElement>(
      'ul[aria-label="Remote branches"] button[aria-label="Branch actions for origin/topic"]',
    );
    expect(trigger).not.toBeNull();
    await act(async () => trigger?.click());
    const rebaseItem = document.body.querySelector<HTMLElement>(
      '[data-branch-menu-action="rebase"]',
    );
    expect(rebaseItem).not.toBeNull();
    await act(async () => rebaseItem?.click());

    const dialog = () => document.body.querySelector('[data-slot="dialog-popup"]');
    const confirmBtn = () =>
      [...(dialog()?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
        (btn) => btn.textContent?.trim() === "Rewrite History",
      );
    expect(dialog()).not.toBeNull();
    expect(confirmBtn()?.disabled).toBe(false);

    // Simulate external checkout switching from main -> other while warning dialog is open
    h.refsSnapshot = {
      ...h.refsSnapshot,
      generation: 2,
      headRef: "other",
      localBranches: [
        makeRef("main", {
          current: false,
          isDefault: true,
          tipSha: mainTipSha,
          upstream: "origin/main",
        }),
        makeRef("other", {
          current: true,
          tipSha: otherTipSha,
          upstream: "origin/other",
          worktreePath: "/opaque/main",
        }),
      ],
    };
    await act(async () =>
      root.render(
        <GitManagerPanel
          projectRef={{ environmentId: "environment-1", projectId: "project-1" } as never}
        />,
      ),
    );

    expect(confirmBtn()?.disabled).toBe(true);
    expect(dialog()?.textContent).toContain("Checked-out branch changed from main");
    await act(async () => confirmBtn()?.click());
    expect(h.runOperation).not.toHaveBeenCalled();
  });

  it("switches History scope to branch on Show history and never falls back to a local branch when the remote vanishes", async () => {
    setPanelWidth(1200);
    const mainTipSha = "1".repeat(40);
    const localTopicSha = "2".repeat(40);
    const remoteTopicSha = "3".repeat(40);
    useGitManagerStore.getState().setActiveTab(projectRef, "history");
    h.refsSnapshot = {
      generation: 1,
      headRef: "main",
      detachedSha: null,
      isDirty: false,
      defaultBranch: "main",
      remotes: ["origin"],
      localBranches: [
        makeRef("main", {
          current: true,
          isDefault: true,
          tipSha: mainTipSha,
          worktreePath: "/opaque/main",
        }),
        makeRef("topic", { tipSha: localTopicSha }),
      ],
      remoteBranches: [makeRef("origin/topic", { tipSha: remoteTopicSha })],
      tags: [],
      worktrees: [],
      inProgressOperation: null,
      conflictedPaths: [],
    };
    await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));

    const headScopeBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === "HEAD",
    );
    expect(headScopeBtn).toBeDefined();
    await act(async () => headScopeBtn?.click());
    expect(headScopeBtn?.getAttribute("aria-pressed")).toBe("true");

    const remoteToggle = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.getAttribute("aria-expanded") !== null && btn.textContent?.includes("Remote"),
    );
    expect(remoteToggle).toBeDefined();
    await act(async () => remoteToggle?.click());
    const remoteTrigger = container.querySelector<HTMLButtonElement>(
      'ul[aria-label="Remote branches"] button[aria-label="Branch actions for origin/topic"]',
    );
    expect(remoteTrigger).not.toBeNull();
    await act(async () => remoteTrigger?.click());
    const showHistoryItem = document.body.querySelector<HTMLElement>(
      '[data-branch-menu-action="show-history"]',
    );
    expect(showHistoryItem).not.toBeNull();
    h.commitCalls = [];
    await act(async () => showHistoryItem?.click());

    const branchScopeBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === "This branch",
    );
    expect(branchScopeBtn?.getAttribute("aria-pressed")).toBe("true");
    expect(h.commitCalls.at(-1)).toEqual(
      expect.objectContaining({
        input: expect.objectContaining({
          historyScope: "branch",
          pinnedTips: [remoteTopicSha],
        }),
      }),
    );

    // Refresh refs with origin/topic gone while local topic remains -> must not query localTopicSha
    h.commitCalls = [];
    h.refsSnapshot = {
      ...h.refsSnapshot,
      generation: 2,
      remoteBranches: [],
    };
    await act(async () =>
      root.render(
        <GitManagerPanel
          projectRef={{ environmentId: "environment-1", projectId: "project-1" } as never}
        />,
      ),
    );
    expect(h.commitCalls).toEqual([]);
    expect(container.textContent).toContain("Branch origin/topic is no longer available.");
  });

  it("refreshes the open Set upstream dialog when an in-progress merge arrives", async () => {
    setPanelWidth(1200);
    useGitManagerStore.getState().setActiveTab(projectRef, "history");
    h.refsSnapshot = {
      generation: 1,
      headRef: "main",
      detachedSha: null,
      isDirty: false,
      defaultBranch: "main",
      remotes: ["origin"],
      localBranches: [
        makeRef("main", {
          current: true,
          isDefault: true,
          upstream: "origin/main",
          worktreePath: "/opaque/main",
        }),
        makeRef("feature", { upstream: null, blocked: [] }),
      ],
      remoteBranches: [makeRef("origin/main", { isDefault: true })],
      tags: [],
      worktrees: [],
      inProgressOperation: null,
      conflictedPaths: [],
    };
    await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));

    const featureTrigger = container.querySelector<HTMLButtonElement>(
      'ul[aria-label="Local branches"] button[aria-label="Branch actions for feature"]',
    );
    expect(featureTrigger).not.toBeNull();
    await act(async () => featureTrigger?.click());
    const setUpstreamItem = document.body.querySelector<HTMLElement>(
      '[data-branch-menu-action="set-upstream"]',
    );
    expect(setUpstreamItem).not.toBeNull();
    await act(async () => setUpstreamItem?.click());

    const dialog = () => document.body.querySelector('[data-slot="dialog-popup"]');
    const setUpstreamBtn = () =>
      [...(dialog()?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
        (btn) => btn.textContent?.trim() === "Set upstream",
      );
    expect(dialog()).not.toBeNull();
    expect(setUpstreamBtn()?.disabled).toBe(false);

    // Introduce in-progress merge on refs refresh while dialog remains open
    h.refsSnapshot = {
      ...h.refsSnapshot,
      generation: 2,
      inProgressOperation: { kind: "merge", current: null, total: null },
      conflictedPaths: ["src/conflict.ts"],
      localBranches: [
        makeRef("main", {
          current: true,
          isDefault: true,
          upstream: "origin/main",
          worktreePath: "/opaque/main",
          blocked: [
            {
              operation: "set-upstream",
              code: "merge-in-progress",
              message: "Finish or abort the in-progress merge first.",
            },
          ],
        }),
        makeRef("feature", {
          upstream: null,
          blocked: [
            {
              operation: "set-upstream",
              code: "merge-in-progress",
              message: "Finish or abort the in-progress merge first.",
            },
            {
              operation: "publish-branch",
              code: "merge-in-progress",
              message: "Finish or abort the in-progress merge first.",
            },
          ],
        }),
      ],
    };
    await act(async () =>
      root.render(
        <GitManagerPanel
          projectRef={{ environmentId: "environment-1", projectId: "project-1" } as never}
        />,
      ),
    );

    expect(dialog()).not.toBeNull();
    expect(setUpstreamBtn()?.disabled).toBe(true);
    expect(dialog()?.textContent).toContain("Finish or abort the in-progress merge first.");
  });

  it("stays on Stash and Reflog tabs when mutations clean the working tree and binds expectedHeadSha on Reflog Reset here", async () => {
    setPanelWidth(1200);
    await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));

    // Switch to Stash tab while tree is dirty, submit stash, then clean tree -> stays on Stash tab.
    await act(async () => findTab("Stash")?.click());
    expect(findTab("Stash")?.getAttribute("aria-selected")).toBe("true");
    const stashInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Stash message"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        stashInput,
        "keep clean",
      );
      stashInput.dispatchEvent(new Event("input", { bubbles: true }));
      stashInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => findButton("Stash changes")?.click());
    h.status = {
      ...h.status!,
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
    };
    h.refsSnapshot = { ...h.refsSnapshot!, isDirty: false, generation: 2 };
    await act(async () =>
      root.render(
        <GitManagerPanel
          projectRef={{ environmentId: "environment-1", projectId: "project-1" } as never}
        />,
      ),
    );
    expect(findTab("Stash")?.getAttribute("aria-selected")).toBe("true");

    // Switch to Reflog tab, mark dirty, trigger Reset here, confirm, clean tree -> stays on Reflog tab.
    h.status = {
      ...h.status!,
      hasWorkingTreeChanges: true,
      workingTree: {
        files: [{ path: "src/app.ts", insertions: 2, deletions: 0 }],
        insertions: 2,
        deletions: 0,
      },
    };
    h.refsSnapshot = { ...h.refsSnapshot!, isDirty: true, generation: 3 };
    await act(async () => findTab("Reflog")?.click());
    await act(async () =>
      root.render(
        <GitManagerPanel
          projectRef={{ environmentId: "environment-1", projectId: "project-1" } as never}
        />,
      ),
    );
    expect(findTab("Reflog")?.getAttribute("aria-selected")).toBe("true");
    expect(container.textContent).toContain("commit: latest work");

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Reset to HEAD@{0}"]')?.click();
    });
    const dirtyCheckbox = document.body.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(dirtyCheckbox).not.toBeNull();
    await act(async () => dirtyCheckbox?.click());
    const resetBtn = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === "Keep Changes Unstaged",
    );
    expect(resetBtn).toBeDefined();
    await act(async () => resetBtn?.click());
    expect(h.runOperation).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        input: expect.objectContaining({
          _tag: "reset",
          sha: "1".repeat(40),
          mode: "mixed",
          expectedHeadSha: "1".repeat(40),
          allowDirty: true,
          allowPushed: false,
        }),
      }),
      expect.any(Function),
    );

    h.status = {
      ...h.status!,
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
    };
    h.refsSnapshot = { ...h.refsSnapshot!, isDirty: false, generation: 4 };
    await act(async () =>
      root.render(
        <GitManagerPanel
          projectRef={{ environmentId: "environment-1", projectId: "project-1" } as never}
        />,
      ),
    );
    expect(findTab("Reflog")?.getAttribute("aria-selected")).toBe("true");
  });

  it("falls back to single-step undoCommit with checkout-keyed draft restoration when gitManagerReflog capability is false", async () => {
    h.gitManagerReflogEnabled = false;
    await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
    expect(h.getReflogCalls).toBe(0);

    await act(async () => findButton("Undo")?.click());
    expect(h.getReflogCalls).toBe(0);
    expect(document.body.textContent).toContain("Undo Latest Commit?");
    await act(async () => findButton("Undo Commit")?.click());

    await vi.waitFor(() => expect(h.undoCommit).toHaveBeenCalledOnce());

    await act(async () => findTab("Commit")?.click());
    expect(container.querySelector<HTMLInputElement>("#git-manager-summary")?.value).toBe(
      "Restored header undo summary",
    );
    expect(container.querySelector<HTMLTextAreaElement>("#git-manager-description")?.value).toBe(
      "Restored header undo body",
    );
    expect(container.textContent).toContain("Ada Lovelace <ada@example.test>");
  });

  it("opens Command Search via / shortcut (never hijacking inputs), enforces edge-case guards for unborn, detached HEAD, in-progress rebase, and zero remotes, and never lists excluded surfaces", async () => {
    setPanelWidth(1200);

    const typeCommandQuery = async (value: string) => {
      const combobox = document.body.querySelector<HTMLInputElement>('[role="combobox"]');
      expect(combobox).not.toBeNull();
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          combobox!,
          value,
        );
        combobox!.dispatchEvent(new Event("input", { bubbles: true }));
        combobox!.dispatchEvent(new Event("change", { bubbles: true }));
      });
      return combobox!;
    };

    // 1. Unborn repo (no commits yet): Graph/Reflog/Tags stay clean; Undo & Create tag disabled in Command Search.
    h.refsSnapshot = {
      generation: 1,
      headRef: "main",
      detachedSha: null,
      isDirty: false,
      defaultBranch: "main",
      remotes: ["origin"],
      localBranches: [],
      remoteBranches: [],
      tags: [],
      worktrees: [],
      inProgressOperation: null,
      conflictedPaths: [],
    };
    h.reflogSnapshot = { headSha: null, entries: [] };
    h.commitPage = {
      generation: 1,
      pinnedTips: [],
      commits: [],
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };

    await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
    expect(findButton("Undo")?.disabled).toBe(true);

    // Pressing "/" inside an editable input MUST NOT open Command Search.
    await act(async () => findTab("Commit")?.click());
    const summaryInput = container.querySelector<HTMLInputElement>("#git-manager-summary")!;
    await act(async () => {
      summaryInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true }),
      );
    });
    expect(document.body.querySelector('[role="combobox"]')).toBeNull();

    // Pressing "/" on the panel container opens Command Search.
    await act(async () => findTab("Graph")?.click());
    await act(async () => {
      findTab("Graph")?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true }),
      );
    });
    expect(document.body.querySelector('[role="combobox"]')).not.toBeNull();
    expect(textSizesBelowTextXs(document.body.innerHTML)).toEqual([]);

    // Excluded surfaces NEVER appear in Command Search.
    for (const excluded of ["Pipelines", "MR / PR", "Settings", "Repository selector"]) {
      await typeCommandQuery(excluded);
      expect(document.body.querySelectorAll('[role="option"]')).toHaveLength(0);
    }

    // Unborn repo disables Undo and Create tag with explicit reasons and refuses execution.
    const combobox = await typeCommandQuery("Create tag");
    const tagOpt = document.body.querySelector<HTMLElement>(
      '[data-command-id="action-create-tag"]',
    );
    expect(tagOpt?.getAttribute("aria-disabled")).toBe("true");
    expect(tagOpt?.textContent).toContain("Create a commit before creating a tag.");
    await act(async () => {
      combobox.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    expect(document.body.querySelector('[role="combobox"]')).not.toBeNull();

    await typeCommandQuery("Undo");
    const undoOpt = document.body.querySelector<HTMLElement>('[data-command-id="action-undo"]');
    expect(undoOpt?.getAttribute("aria-disabled")).toBe("true");
    expect(undoOpt?.textContent).toContain("Create a commit before undoing one.");

    // Close Command Search via Escape.
    await act(async () => {
      combobox.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(document.body.querySelector('[role="combobox"]')).toBeNull();

    // 2. Detached HEAD + zero remotes + in-progress rebase edge cases.
    h.refsSnapshot = {
      generation: 2,
      headRef: null,
      detachedSha: "d".repeat(40),
      isDirty: false,
      defaultBranch: "main",
      remotes: [],
      localBranches: [makeRef("main", { current: false, isDefault: true })],
      remoteBranches: [],
      tags: [],
      worktrees: [],
      inProgressOperation: { kind: "rebase", current: 1, total: 2 },
      conflictedPaths: [],
    };
    await act(async () =>
      root.render(
        <GitManagerPanel
          projectRef={{ environmentId: "environment-1", projectId: "project-1" } as never}
        />,
      ),
    );
    await act(async () => findButton("Search Git actions")?.click());

    await typeCommandQuery("Fetch");
    const fetchOpt = document.body.querySelector<HTMLElement>('[data-command-id="action-fetch"]');
    expect(fetchOpt?.getAttribute("aria-disabled")).toBe("true");
    expect(fetchOpt?.textContent).toContain("This repository has no configured remote.");

    await typeCommandQuery("Set upstream");
    const setUpstreamOpt = document.body.querySelector<HTMLElement>(
      '[data-command-id="action-set-upstream"]',
    );
    expect(setUpstreamOpt?.getAttribute("aria-disabled")).toBe("true");

    await typeCommandQuery("Rebase");
    const rebaseOpt = document.body.querySelector<HTMLElement>('[data-command-id="action-rebase"]');
    expect(rebaseOpt?.getAttribute("aria-disabled")).toBe("true");
    expect(rebaseOpt?.textContent).toContain("Check out a branch before rebasing.");
    expect(h.runOperation).not.toHaveBeenCalled();

    // 3. Detached HEAD with a remote: Fetch enabled, Pull/Push/Rebase/Set upstream disabled.
    h.refsSnapshot = {
      ...h.refsSnapshot,
      generation: 3,
      remotes: ["origin"],
      inProgressOperation: null,
    };
    await act(async () =>
      root.render(
        <GitManagerPanel
          projectRef={{ environmentId: "environment-1", projectId: "project-1" } as never}
        />,
      ),
    );
    await typeCommandQuery("Pull");
    const detachedPullOpt = document.body.querySelector<HTMLElement>(
      '[data-command-id="action-pull"]',
    );
    expect(detachedPullOpt?.getAttribute("aria-disabled")).toBe("true");
    expect(detachedPullOpt?.textContent).toContain("Sync is unavailable while HEAD is detached.");

    await typeCommandQuery("Push");
    const detachedPushOpt = document.body.querySelector<HTMLElement>(
      '[data-command-id="action-push"]',
    );
    expect(detachedPushOpt?.getAttribute("aria-disabled")).toBe("true");
    expect(detachedPushOpt?.textContent).toContain("Sync is unavailable while HEAD is detached.");
  });

  it("executes multi-step reflog reset undo at HEAD@{1} from header Undo without ejecting the active tab and opens Push confirmation with Also push tags from Command Search", async () => {
    setPanelWidth(1200);
    const headSha = "a".repeat(40);
    const prevSha = "b".repeat(40);
    const targetSha = "c".repeat(40);
    h.refsSnapshot = {
      ...h.refsSnapshot!,
      isDirty: false,
      localBranches: [
        makeRef("main", {
          current: true,
          isDefault: true,
          tipSha: headSha,
          upstream: "origin/main",
          ahead: 1,
          behind: 0,
          worktreePath: "/opaque/main",
        }),
      ],
    };
    h.reflogSnapshot = {
      headSha,
      entries: [
        {
          sha: headSha,
          shortSha: "aaaaaaa",
          previousHeadSha: prevSha,
          selector: "HEAD@{0}",
          kind: "commit",
          message: "commit: top local commit",
          timestamp: 1_700_000_200_000,
          rewindsPushed: false,
        },
        {
          sha: prevSha,
          shortSha: "bbbbbbb",
          previousHeadSha: targetSha,
          selector: "HEAD@{1}",
          kind: "merge",
          message: "merge feature: Merge branch feature",
          timestamp: 1_700_000_100_000,
          rewindsPushed: false,
        },
      ],
    };

    await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
    await act(async () => findTab("Tags")?.click());
    expect(findTab("Tags")?.getAttribute("aria-selected")).toBe("true");

    // Open header Undo, select HEAD@{1} merge entry, confirm guarded reset -> stays on Tags tab.
    await act(async () => findButton("Undo")?.click());
    const mergeOption = document.body.querySelector<HTMLButtonElement>(
      'button[data-undo-selector="HEAD@{1}"]',
    );
    expect(mergeOption).not.toBeNull();
    await act(async () => mergeOption?.click());
    expect(document.body.textContent).toContain("ccccccc");
    await act(async () => findButton("Undo to ccccccc")?.click());

    expect(h.runOperation).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        input: expect.objectContaining({
          _tag: "reset",
          sha: targetSha,
          mode: "mixed",
          expectedHeadSha: headSha,
          allowDirty: false,
          allowPushed: false,
        }),
      }),
      expect.any(Function),
    );
    expect(findTab("Tags")?.getAttribute("aria-selected")).toBe("true");

    // Execute Push via Command Search -> opens Push confirmation preserving "Also push tags".
    await act(async () => findButton("Search Git actions")?.click());
    const combobox = document.body.querySelector<HTMLInputElement>('[role="combobox"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        combobox,
        "Push",
      );
      combobox.dispatchEvent(new Event("input", { bubbles: true }));
      combobox.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      combobox.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    expect(document.body.textContent).toContain("Also push tags");
  });

  it("refuses to dispatch Undo commit or Undo reset when live refs HEAD drifts before confirm and prompts Refresh Reflog", async () => {
    setPanelWidth(1200);
    const headA = "a".repeat(40);
    const prevSha = "b".repeat(40);
    const olderSha = "c".repeat(40);
    const headB = "9".repeat(40);
    h.refsSnapshot = {
      ...h.refsSnapshot!,
      isDirty: false,
      localBranches: [
        makeRef("main", {
          current: true,
          isDefault: true,
          tipSha: headA,
          upstream: "origin/main",
          ahead: 1,
          behind: 0,
          worktreePath: "/opaque/main",
        }),
      ],
    };
    h.reflogSnapshot = {
      headSha: headA,
      entries: [
        {
          sha: headA,
          shortSha: "aaaaaaa",
          previousHeadSha: prevSha,
          selector: "HEAD@{0}",
          kind: "commit",
          message: "commit: top local commit",
          timestamp: 1_700_000_200_000,
          rewindsPushed: false,
        },
        {
          sha: prevSha,
          shortSha: "bbbbbbb",
          previousHeadSha: olderSha,
          selector: "HEAD@{1}",
          kind: "reset",
          message: "reset: moving to HEAD~1",
          timestamp: 1_700_000_100_000,
          rewindsPushed: false,
        },
      ],
    };

    await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
    await act(async () => findButton("Undo")?.click());
    expect(document.body.textContent).toContain("Undo Recent Action");

    // Externally move live HEAD in refs before confirming Undo Commit at HEAD@{0}.
    h.refsSnapshot = {
      ...h.refsSnapshot,
      generation: 2,
      localBranches: [
        makeRef("main", {
          current: true,
          isDefault: true,
          tipSha: headB,
          upstream: "origin/main",
          ahead: 2,
          behind: 0,
          worktreePath: "/opaque/main",
        }),
      ],
    };
    await act(async () =>
      root.render(
        <GitManagerPanel
          projectRef={{ environmentId: "environment-1", projectId: "project-1" } as never}
        />,
      ),
    );

    await act(async () => findButton("Undo Commit")?.click());
    expect(h.undoCommit).not.toHaveBeenCalled();
    expect(h.runOperation).not.toHaveBeenCalled();
    expect(document.body.querySelector('[role="alert"]')?.textContent).toMatch(/Refresh reflog/i);
    expect(findButton("Undo Commit")?.disabled).toBe(true);

    // Switching to HEAD@{1} (reset route) on the same stale snapshot stays locked too.
    const resetEntryBtn = document.body.querySelector<HTMLButtonElement>(
      'button[data-undo-selector="HEAD@{1}"]',
    );
    expect(resetEntryBtn).not.toBeNull();
    await act(async () => resetEntryBtn?.click());
    expect(findButton("Undo to ccccccc")?.disabled).toBe(true);
    await act(async () => findButton("Undo to ccccccc")?.click());
    expect(h.runOperation).not.toHaveBeenCalled();
    expect(h.undoCommit).not.toHaveBeenCalled();
  });

  it("disables Fetch in Command Search during a paused interactive rebase on detached HEAD with a configured remote and refuses Enter", async () => {
    setPanelWidth(1200);
    h.refsSnapshot = {
      generation: 1,
      headRef: null,
      detachedSha: "d".repeat(40),
      isDirty: false,
      defaultBranch: "main",
      remotes: ["origin"],
      localBranches: [
        makeRef("main", {
          current: false,
          isDefault: true,
          blocked: [
            {
              operation: "fetch",
              code: "merge-in-progress",
              message: "Blocked: a rebase is in progress; resolve or abort it first.",
            },
          ],
        }),
      ],
      remoteBranches: [makeRef("origin/main", { isDefault: true })],
      tags: [],
      worktrees: [],
      inProgressOperation: { kind: "rebase", current: 1, total: 2 },
      conflictedPaths: [],
    };

    await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
    await act(async () => findButton("Search Git actions")?.click());

    const combobox = document.body.querySelector<HTMLInputElement>('[role="combobox"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        combobox,
        "Fetch",
      );
      combobox.dispatchEvent(new Event("input", { bubbles: true }));
      combobox.dispatchEvent(new Event("change", { bubbles: true }));
    });

    const fetchOpt = document.body.querySelector<HTMLElement>('[data-command-id="action-fetch"]');
    expect(fetchOpt?.getAttribute("aria-disabled")).toBe("true");
    expect(fetchOpt?.textContent).toContain(
      "Blocked: a rebase is in progress; resolve or abort it first.",
    );

    await act(async () => {
      combobox.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    expect(h.runOperation).not.toHaveBeenCalled();

    // Even when branch blocked arrays are empty, inProgressOperation still blocks Fetch on detached HEAD.
    h.refsSnapshot = {
      ...h.refsSnapshot,
      generation: 2,
      localBranches: [makeRef("main", { current: false, isDefault: true, blocked: [] })],
    };
    await act(async () =>
      root.render(
        <GitManagerPanel
          projectRef={{ environmentId: "environment-1", projectId: "project-1" } as never}
        />,
      ),
    );
    const fallbackFetchOpt = document.body.querySelector<HTMLElement>(
      '[data-command-id="action-fetch"]',
    );
    expect(fallbackFetchOpt?.getAttribute("aria-disabled")).toBe("true");
    expect(fallbackFetchOpt?.textContent).toMatch(/rebase/i);
    await act(async () => {
      combobox.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    expect(h.runOperation).not.toHaveBeenCalled();
  });

  it("stays on the Commit tab after a successful Undo reset makes the working tree clean", async () => {
    setPanelWidth(1200);
    const headSha = "a".repeat(40);
    const prevSha = "b".repeat(40);
    h.refsSnapshot = {
      ...h.refsSnapshot!,
      isDirty: true,
      localBranches: [
        makeRef("main", {
          current: true,
          isDefault: true,
          tipSha: headSha,
          upstream: "origin/main",
          ahead: 1,
          behind: 0,
          worktreePath: "/opaque/main",
        }),
      ],
    };
    h.reflogSnapshot = {
      headSha,
      entries: [
        {
          sha: headSha,
          shortSha: "aaaaaaa",
          previousHeadSha: prevSha,
          selector: "HEAD@{0}",
          kind: "reset",
          message: "reset: moving to HEAD~1",
          timestamp: 1_700_000_200_000,
          rewindsPushed: false,
        },
      ],
    };

    await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
    await act(async () => findTab("Commit")?.click());
    expect(findTab("Commit")?.getAttribute("aria-selected")).toBe("true");

    // Open header Undo from Commit tab, confirm dirty reset.
    await act(async () => findButton("Undo")?.click());
    const undoDialog = [...document.body.querySelectorAll('[role="dialog"]')].find((el) =>
      el.textContent?.includes("Undo Recent Action"),
    )!;
    const dirtyCheckbox = undoDialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(dirtyCheckbox).not.toBeNull();
    await act(async () => dirtyCheckbox.click());
    await act(async () => findButton("Undo to bbbbbbb")?.click());
    expect(h.runOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        input: expect.objectContaining({ _tag: "reset", sha: prevSha }),
      }),
      expect.any(Function),
    );

    // Working tree becomes clean right after Undo -> active tab MUST stay on Commit ("changes"), not jump to Graph!
    h.status = {
      ...h.status!,
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
    };
    h.refsSnapshot = {
      ...h.refsSnapshot,
      isDirty: false,
      generation: 2,
    };
    await act(async () =>
      root.render(
        <GitManagerPanel
          projectRef={{ environmentId: "environment-1", projectId: "project-1" } as never}
        />,
      ),
    );

    expect(findTab("Commit")?.getAttribute("aria-selected")).toBe("true");
    expect(findTab("Graph")?.getAttribute("aria-selected")).toBe("false");
  });

  it("keeps Commit-tab Undo suppression across an intermediate dirty remote-status update before the clean local-status update arrives", async () => {
    setPanelWidth(1200);
    const headSha = "a".repeat(40);
    const prevSha = "b".repeat(40);
    h.refsSnapshot = {
      ...h.refsSnapshot!,
      isDirty: true,
      localBranches: [
        makeRef("main", {
          current: true,
          isDefault: true,
          tipSha: headSha,
          upstream: "origin/main",
          ahead: 1,
          behind: 0,
          worktreePath: "/opaque/main",
        }),
      ],
    };
    h.reflogSnapshot = {
      headSha,
      entries: [
        {
          sha: headSha,
          shortSha: "aaaaaaa",
          previousHeadSha: prevSha,
          selector: "HEAD@{0}",
          kind: "reset",
          message: "reset: moving to HEAD~1",
          timestamp: 1_700_000_200_000,
          rewindsPushed: false,
        },
      ],
    };

    await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
    await act(async () => findTab("Commit")?.click());
    expect(findTab("Commit")?.getAttribute("aria-selected")).toBe("true");

    await act(async () => findButton("Undo")?.click());
    const undoDialog = [...document.body.querySelectorAll('[role="dialog"]')].find((el) =>
      el.textContent?.includes("Undo Recent Action"),
    )!;
    const dirtyCheckbox = undoDialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await act(async () => dirtyCheckbox.click());
    await act(async () => findButton("Undo to bbbbbbb")?.click());

    // 1. Intermediate remote-only status refresh arrives while working tree is STILL dirty.
    h.status = {
      ...h.status!,
      aheadCount: 2,
      hasWorkingTreeChanges: true,
    };
    await act(async () =>
      root.render(
        <GitManagerPanel
          projectRef={{ environmentId: "environment-1", projectId: "project-1" } as never}
        />,
      ),
    );
    expect(findTab("Commit")?.getAttribute("aria-selected")).toBe("true");

    // 2. Post-Undo local status update arrives reporting a clean working tree -> MUST STILL stay on Commit!
    h.status = {
      ...h.status!,
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
    };
    h.refsSnapshot = {
      ...h.refsSnapshot,
      isDirty: false,
      generation: 2,
    };
    await act(async () =>
      root.render(
        <GitManagerPanel
          projectRef={{ environmentId: "environment-1", projectId: "project-1" } as never}
        />,
      ),
    );

    expect(findTab("Commit")?.getAttribute("aria-selected")).toBe("true");
    expect(findTab("Graph")?.getAttribute("aria-selected")).toBe("false");
  });

  it("blocks header Undo for an amended HEAD commit tagged with v1.0.0", async () => {
    setPanelWidth(1200);
    const headSha = "a".repeat(40);
    const prevSha = "b".repeat(40);
    h.refsSnapshot = {
      ...h.refsSnapshot!,
      isDirty: false,
      localBranches: [
        makeRef("main", {
          current: true,
          isDefault: true,
          tipSha: headSha,
          upstream: "origin/main",
          ahead: 1,
          behind: 0,
          worktreePath: "/opaque/main",
        }),
      ],
      tags: [makeRef("v1.0.0", { tipSha: headSha })],
    };
    h.reflogSnapshot = {
      headSha,
      entries: [
        {
          sha: headSha,
          shortSha: "aaaaaaa",
          previousHeadSha: prevSha,
          selector: "HEAD@{0}",
          kind: "commit",
          message: "commit (amend): release prep",
          timestamp: 1_700_000_200_000,
          rewindsPushed: false,
        },
      ],
    };

    await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
    await act(async () => findButton("Undo")?.click());

    const undoDialog = [...document.body.querySelectorAll('[role="dialog"]')].find((el) =>
      el.textContent?.includes("Undo Recent Action"),
    )!;
    expect(undoDialog.textContent).toContain("v1.0.0");
    const confirmBtn = findButton("Undo to bbbbbbb");
    expect(confirmBtn?.disabled).toBe(true);
    await act(async () => confirmBtn?.click());
    expect(h.runOperation).not.toHaveBeenCalled();
    expect(h.undoCommit).not.toHaveBeenCalled();
  });

  it("clears the previous checkout's Compare target when switching checkouts via Worktrees View here", async () => {
    setPanelWidth(1200);
    h.compareResult = {
      baseBranch: "refs/heads/main",
      targetBranch: "refs/heads/feature",
      baseSha: "a".repeat(40),
      targetSha: "b".repeat(40),
      ahead: 1,
      behind: 0,
      commits: [],
      files: [],
      truncatedCommits: false,
      truncatedFiles: false,
    };

    await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));

    // 1. Open Compare with default on main checkout.
    const featureMenuTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Branch actions for feature"]',
    );
    expect(featureMenuTrigger).not.toBeNull();
    await act(async () => featureMenuTrigger?.click());
    const compareItem = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (el) => el.textContent?.includes("Compare with default"),
    );
    expect(compareItem).toBeDefined();
    await act(async () => compareItem?.click());
    expect(h.compareCalls.length).toBeGreaterThan(0);
    const compareCallsBeforeSwitch = h.compareCalls.length;
    expect(container.textContent).toContain("Back to graph");

    // 2. Switch to Worktrees tab and click View here on feature worktree.
    await act(async () => findTab("Worktrees")?.click());
    const viewFeatureBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="View feature here"]',
    );
    expect(viewFeatureBtn).not.toBeNull();
    await act(async () => viewFeatureBtn?.click());
    expect(useGitManagerStore.getState().selectViewState(projectRef).selectedWorktreeCwd).toBe(
      "/opaque/feature",
    );

    // 3. Switch back to Graph via Command Search -> previous Compare view MUST NOT reopen!
    await act(async () => findButton("Search Git actions")?.click());
    const combobox = document.body.querySelector<HTMLInputElement>('[role="combobox"]');
    expect(combobox).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        combobox!,
        "Graph",
      );
      combobox!.dispatchEvent(new Event("input", { bubbles: true }));
      combobox!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const graphOption = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (el) => el.textContent?.includes("Graph"),
    );
    expect(graphOption).toBeDefined();
    await act(async () => graphOption?.click());

    expect(findTab("Graph")?.getAttribute("aria-selected")).toBe("true");
    expect(container.textContent).not.toContain("Back to graph");
    expect(h.compareCalls.length).toBe(compareCallsBeforeSwitch);
  });

  it("disables legacy header Undo and Command Search Undo when gitManagerReflog and gitManagerCommitOperations are false without calling undoCommit", async () => {
    setPanelWidth(1200);
    h.gitManagerReflogEnabled = false;
    h.gitManagerCommitOperationsEnabled = false;

    await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));

    const headerUndo = findButton("Undo");
    expect(headerUndo).toBeDefined();
    expect(headerUndo?.disabled).toBe(true);
    expect(headerUndo?.parentElement?.getAttribute("title")).toBe(
      "This environment does not support Git Manager commit operations.",
    );
    await act(async () => headerUndo?.click());
    expect(h.undoCommit).not.toHaveBeenCalled();

    // Command Search Undo must also be disabled with explicit reason and never call undoCommit.
    await act(async () => findButton("Search Git actions")?.click());
    const combobox = document.body.querySelector<HTMLInputElement>('[role="combobox"]');
    expect(combobox).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        combobox!,
        "Undo",
      );
      combobox!.dispatchEvent(new Event("input", { bubbles: true }));
      combobox!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const undoOption = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (el) => el.textContent?.includes("Undo"),
    );
    expect(undoOption).toBeDefined();
    expect(undoOption?.getAttribute("aria-disabled")).toBe("true");
    expect(undoOption?.textContent).toContain(
      "This environment does not support Git Manager commit operations.",
    );
    await act(async () => undoOption?.click());
    expect(h.undoCommit).not.toHaveBeenCalled();
  });

  it("forwards pushTags: true from Set upstream Publish to remote when Also push tags is checked", async () => {
    setPanelWidth(1200);
    await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));

    await act(async () => findButton("Search Git actions")?.click());
    const combobox = document.body.querySelector<HTMLInputElement>('[role="combobox"]');
    expect(combobox).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        combobox!,
        "Set upstream",
      );
      combobox!.dispatchEvent(new Event("input", { bubbles: true }));
      combobox!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const setUpstreamOption = [
      ...document.body.querySelectorAll<HTMLElement>('[role="option"]'),
    ].find((el) => el.textContent?.includes("Set upstream"));
    expect(setUpstreamOption).toBeDefined();
    await act(async () => setUpstreamOption?.click());

    await act(async () => findButton("Publish to remote")?.click());
    expect(document.body.textContent).toContain("Also push tags");

    const pushTagsCheckbox = document.body.querySelector<HTMLElement>(
      'input[aria-label="Also push tags"], [role="checkbox"][aria-label="Also push tags"]',
    );
    expect(pushTagsCheckbox).not.toBeNull();
    await act(async () => {
      (pushTagsCheckbox?.closest("label") ?? pushTagsCheckbox)?.click();
    });
    const confirmCheckbox = document.body.querySelector<HTMLElement>(
      'input[type="checkbox"][data-publish-confirm="true"], [role="checkbox"][data-publish-confirm="true"]',
    );
    expect(confirmCheckbox).not.toBeNull();
    await act(async () => {
      (confirmCheckbox?.closest("label") ?? confirmCheckbox)?.click();
    });
    await act(async () => findButton("Confirm and publish")?.click());

    expect(h.runOperation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        input: expect.objectContaining({
          _tag: "publish-branch",
          remote: "origin",
          localBranch: "main",
          remoteBranch: "main",
          pushTags: true,
        }),
      }),
      expect.any(Function),
    );
  });
});
