// @vitest-environment happy-dom
// @effect-diagnostics nodeBuiltinImport:off - Parity checks verify checked-in CSS lane tokens.

import * as NodeFS from "node:fs";

import { AVAILABLE_CONNECTION_STATE } from "@bibcode/client-runtime/connection";
import type {
  GitManagerCommitEntry,
  GitManagerRefEntry,
  GitManagerRefsSnapshot,
  GitManagerStashEntry,
  ServerConfig,
  VcsStatusResult,
} from "@bibcode/contracts";
import { makeTestExecutionEnvironmentCapabilities } from "@bibcode/shared/testSupport";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useGitManagerStore } from "../../gitManagerStore";
import { useSourceControlPanelStore } from "../../sourceControlPanelStore";
import { textSizesBelowTextXs } from "../../test/uiTypography";

const h = vi.hoisted(() => ({
  getRefsCalls: 0,
  refsSnapshot: null as GitManagerRefsSnapshot | null,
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
  noop: vi.fn(),
  runOperation: vi.fn(),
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
  useServerConfigs: () =>
    new Map([
      [
        "environment-1",
        {
          availableEditors: [],
          environment: {
            capabilities: makeTestExecutionEnvironmentCapabilities({
              gitManagerReads: true,
              gitManagerBranchSyncOperations: true,
              gitManagerStashMergeOperations: true,
              gitManagerRewriteOperations: true,
              gitManagerTagOperations: true,
              gitManagerLiveSignal: true,
              gitManagerMergeIntoOperations: true,
              gitManagerPullRequests: true,
              gitManagerCommitOperations: true,
              gitManagerPartialStaging: true,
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
    getCommits: () => ({ kind: "commits" }),
    getHistoryFirstPage: () => ({ kind: "commits" }),
    getRetainedCommitPages: () => ({ kind: "retained" }),
    getStashes: () => ({ kind: "stashes" }),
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
  runGitSignIn: vi.fn(() => ({
    cancel: vi.fn(),
    result: Promise.resolve({ _tag: "Success", value: { outcome: "signedIn", message: "" } }),
  })),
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
                : kind === "commits"
                  ? h.commitPage
                  : kind === "remote-tags"
                    ? h.remoteTags
                    : null;
    return {
      data,
      emission: cachedEmission(data),
      error: null,
      isPending: false,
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
    tags: [makeRef("v1.0.0")],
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

      // Repo Overview button is visible-disabled with explanation until Phase 5.2.
      const overviewBtn = findButton("Repo Overview");
      expect(overviewBtn?.disabled).toBe(true);
      expect(overviewBtn?.parentElement?.title).toContain("Phase 5");

      // Phase 1-3 header worktree selector + branch pill + split Fetch/Pull/Push + Refresh + Undo + Stash
      expect(container.querySelector('[aria-label="Worktree"]')).not.toBeNull();
      expect(container.querySelector('[aria-label="Choose branch"]')).not.toBeNull();
      expect(findButton("Fetch")).not.toBeUndefined();
      expect(findButton("Pull")).not.toBeUndefined();
      expect(findButton("Push")).not.toBeUndefined();
      expect(findButton("Refresh repository")).not.toBeUndefined();
      expect(findButton("Undo")).not.toBeUndefined();

      // Push confirmation retains "Also push tags"
      await act(async () => findButton("Push")?.click());
      expect(document.body.textContent).toContain("Also push tags");
      await act(async () => findButton("Cancel")?.click());

      // Overflow menu retains Show/Hide Pull Requests, New branch, Merge into, Merge, Rebase
      const moreBtn = findButton("More Git actions");
      expect(moreBtn).not.toBeUndefined();
      await act(async () => moreBtn?.click());
      expect(document.body.textContent).toContain("Show pull requests");
      expect(document.body.textContent).toContain("New branch");
      expect(document.body.textContent).toContain("Merge main into");
      expect(document.body.textContent).toContain("Merge…");
      expect(document.body.textContent).toContain("Rebase…");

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

  it("triggers header Undo from Graph tab (Commit Box unmounted) and restores summary, description, and co-authors in Commit", async () => {
    await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
    expect(findTab("Graph")?.getAttribute("aria-selected")).toBe("true");
    expect(container.querySelector('form[aria-label="Commit Changes"]')).toBeNull();

    await act(async () => findButton("Undo")?.click());
    expect(document.body.textContent).toContain("Undo Latest Commit?");
    await act(async () => findButton("Undo Commit")?.click());

    await vi.waitFor(() => expect(h.undoCommit).toHaveBeenCalledOnce());

    await act(async () => findTab("Commit")?.click());
    const summary = container.querySelector<HTMLInputElement>("#git-manager-summary");
    const description = container.querySelector<HTMLTextAreaElement>("#git-manager-description");
    expect(summary?.value).toBe("Restored header undo summary");
    expect(description?.value).toBe("Restored header undo body");
    expect(container.textContent).toContain("Ada Lovelace <ada@example.test>");
  });

  it("owns getRefs from a single GitManagerPanel subscriber without duplicates in toolbar, Changes, or PR dialog", async () => {
    await act(async () => root.render(<GitManagerPanel projectRef={projectRef} />));
    expect(h.getRefsCalls).toBe(1);
    await act(async () => findTab("Commit")?.click());
    expect(h.getRefsCalls).toBe(1);
    const moreBtn = findButton("More Git actions");
    expect(moreBtn).toBeDefined();
    await act(async () => moreBtn!.click());
    const showPrItem = [
      ...document.body.querySelectorAll<HTMLElement>('[role="menuitem"], button'),
    ].find((el) => el.textContent?.includes("Show pull requests"));
    expect(showPrItem).toBeDefined();
    await act(async () => showPrItem!.click());
    const createPrBtn = findButton("Create pull request");
    expect(createPrBtn).toBeDefined();
    await act(async () => createPrBtn!.click());
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    expect(h.getRefsCalls).toBe(1);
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
});
