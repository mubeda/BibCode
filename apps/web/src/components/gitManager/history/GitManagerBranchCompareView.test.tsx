// @vitest-environment happy-dom

import type {
  EnvironmentId,
  GitManagerCommitEntry,
  GitManagerCompareBranchResult,
  GitManagerDiff,
  ProjectId,
  ScopedProjectRef,
} from "@bibcode/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { textSizesBelowTextXs } from "~/test/uiTypography";

const h = vi.hoisted(() => ({
  compareResult: null as GitManagerCompareBranchResult | null,
  compareError: null as string | null,
  comparePending: false,
  diffResult: null as GitManagerDiff | null,
  diffError: null as string | null,
  diffPending: false,
  compareCalls: [] as Array<unknown>,
  diffCalls: [] as Array<unknown>,
  compareRefresh: vi.fn(),
  diffRefresh: vi.fn(),
  parser: vi.fn(() => ({ kind: "raw" as const, text: "parsed", reason: "test" })),
}));

vi.mock("@legendapp/list/react", () => ({
  LegendList: (props: {
    data: ReadonlyArray<unknown>;
    keyExtractor?: (item: unknown) => string;
    renderItem: (input: { item: unknown; index: number }) => React.ReactNode;
  }) => (
    <div>
      {props.data.map((item, index) => (
        <div key={props.keyExtractor ? props.keyExtractor(item) : `row-${String(index)}`}>
          {props.renderItem({ item, index })}
        </div>
      ))}
    </div>
  ),
}));

vi.mock("../../../state/gitManager", () => ({
  gitManagerEnvironment: {
    compareBranch: vi.fn((input: unknown) => {
      h.compareCalls.push(input);
      return { kind: "compare", input };
    }),
    getDiff: vi.fn((input: unknown) => {
      h.diffCalls.push(input);
      return { kind: "diff", input };
    }),
  },
}));

vi.mock("../../../state/query", () => ({
  useEnvironmentQuery: (atom: { kind?: string } | null) => {
    if (atom?.kind === "compare") {
      return {
        data: h.compareResult,
        emission: { _tag: "Success" },
        error: h.compareError,
        isPending: h.comparePending,
        refresh: h.compareRefresh,
        revalidate: h.compareRefresh,
      };
    }
    if (atom?.kind === "diff") {
      return {
        data: h.diffResult,
        emission: { _tag: "Success" },
        error: h.diffError,
        isPending: h.diffPending,
        refresh: h.diffRefresh,
        revalidate: h.diffRefresh,
      };
    }
    return {
      data: null,
      emission: { _tag: "Initial" },
      error: null,
      isPending: false,
      refresh: vi.fn(),
      revalidate: vi.fn(),
    };
  },
}));

vi.mock("../../../hooks/useTheme", () => ({
  useTheme: () => ({ resolvedTheme: "dark" }),
}));

vi.mock("../../../lib/diffRendering", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/diffRendering")>();
  return { ...actual, getRenderablePatch: h.parser };
});

vi.mock("../../DiffWorkerPoolProvider", () => ({
  DiffWorkerPoolProvider: ({ children }: { children?: React.ReactNode }) => children,
}));

vi.mock("@pierre/diffs/react", () => ({
  FileDiff: () => <div data-testid="file-diff" />,
}));

import { GitManagerBranchCompareView } from "./GitManagerBranchCompareView";

const scope = {
  environmentId: "environment-1" as EnvironmentId,
  cwd: "/repo/main",
};
const projectRef = {
  environmentId: "environment-1" as EnvironmentId,
  projectId: "project-1" as ProjectId,
} as ScopedProjectRef;

function makeCommit(sha: string, subject: string): GitManagerCommitEntry {
  return {
    sha: sha.padEnd(40, "0"),
    shortSha: sha.slice(0, 7),
    parents: [],
    decorations: [],
    subject,
    body: "",
    authorName: "Test User",
    authorEmail: "test@example.test",
    authoredAtMs: 1_700_000_000_000,
    committerName: "Test User",
    committerEmail: "test@example.test",
    committedAtMs: 1_700_000_000_000,
    changedFiles: ["src/app.ts"],
  };
}

let container: HTMLDivElement;
let root: Root | null;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  h.compareResult = null;
  h.compareError = null;
  h.comparePending = false;
  h.diffResult = null;
  h.diffError = null;
  h.diffPending = false;
  h.compareCalls.length = 0;
  h.diffCalls.length = 0;
  h.compareRefresh.mockReset();
  h.diffRefresh.mockReset();
  h.parser.mockClear();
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

describe("GitManagerBranchCompareView", () => {
  it("renders ahead/behind commits, changed files, and loads selected file diff via getDiff range source", async () => {
    h.compareResult = {
      status: "ok",
      mergeBaseSha: "1".repeat(40),
      aheadCount: 2,
      behindCount: 1,
      aheadTruncated: false,
      behindTruncated: false,
      aheadCommits: [makeCommit("aaa1111", "Add feature"), makeCommit("bbb2222", "Polish feature")],
      behindCommits: [makeCommit("ccc3333", "Main hotfix")],
      files: [{ path: "src/feature.ts", status: "added", insertions: 12, deletions: 0 }],
    };
    h.diffResult = {
      _tag: "patch",
      generation: 1,
      source: {
        _tag: "range",
        baseRef: "main",
        headRef: "feature/test",
        path: "src/feature.ts",
      },
      byteLength: 128,
      longestLineLength: 24,
      patch: "diff --git a/src/feature.ts b/src/feature.ts",
    };

    await act(async () =>
      root?.render(
        <GitManagerBranchCompareView
          baseBranch="main"
          branchCompareDisabledReason={null}
          projectRef={projectRef}
          scope={scope}
          targetBranch="feature/test"
          onClose={vi.fn()}
        />,
      ),
    );

    expect(container.textContent).toContain("Add feature");
    expect(container.textContent).toContain("Main hotfix");
    expect(container.textContent).toContain("src/feature.ts");
    expect(h.compareCalls[0]).toEqual({
      environmentId: "environment-1",
      input: {
        cwd: "/repo/main",
        baseBranch: "main",
        targetBranch: "feature/test",
        commitLimit: 200,
      },
    });
    expect(h.diffCalls[0]).toEqual({
      environmentId: "environment-1",
      input: {
        cwd: "/repo/main",
        source: {
          _tag: "range",
          baseRef: "main",
          headRef: "feature/test",
          path: "src/feature.ts",
        },
      },
    });
    expect(h.parser).toHaveBeenCalledOnce();
    expect(textSizesBelowTextXs(container.innerHTML)).toEqual([]);
  });

  it("handles no-merge-base and missing default branch cleanly", async () => {
    await act(async () =>
      root?.render(
        <GitManagerBranchCompareView
          baseBranch={null}
          branchCompareDisabledReason={null}
          projectRef={projectRef}
          scope={scope}
          targetBranch="feature/test"
          onClose={vi.fn()}
        />,
      ),
    );
    expect(container.textContent).toContain("No default branch");
    expect(h.compareCalls).toHaveLength(0);

    h.compareResult = {
      status: "no-merge-base",
      mergeBaseSha: null,
      aheadCount: 0,
      behindCount: 0,
      aheadTruncated: false,
      behindTruncated: false,
      aheadCommits: [],
      behindCommits: [],
      files: [],
    };
    await act(async () =>
      root?.render(
        <GitManagerBranchCompareView
          baseBranch="main"
          branchCompareDisabledReason={null}
          projectRef={projectRef}
          scope={scope}
          targetBranch="orphan"
          onClose={vi.fn()}
        />,
      ),
    );
    expect(container.textContent).toContain("No common ancestor");
  });

  it("enforces pre-parser size ladder for oversized range diffs", async () => {
    h.compareResult = {
      status: "ok",
      mergeBaseSha: "1".repeat(40),
      aheadCount: 1,
      behindCount: 0,
      aheadTruncated: false,
      behindTruncated: false,
      aheadCommits: [makeCommit("aaa1111", "Large diff")],
      behindCommits: [],
      files: [{ path: "src/huge.bin", status: "modified", insertions: 1000, deletions: 0 }],
    };
    h.diffResult = {
      _tag: "large-text",
      generation: 1,
      source: {
        _tag: "range",
        baseRef: "main",
        headRef: "feature/test",
        path: "src/huge.bin",
      },
      byteLength: 5_000_000,
      longestLineLength: 100,
    };

    await act(async () =>
      root?.render(
        <GitManagerBranchCompareView
          baseBranch="main"
          branchCompareDisabledReason={null}
          projectRef={projectRef}
          scope={scope}
          targetBranch="feature/test"
          onClose={vi.fn()}
        />,
      ),
    );

    expect(h.parser).not.toHaveBeenCalled();
    expect(container.textContent).toContain("too large");
  });

  it("integrates Unified/Split/Wrap diff toolbar and Open file checkout callback", async () => {
    const onOpenCheckoutFile = vi.fn();
    h.compareResult = {
      status: "ok",
      mergeBaseSha: "1".repeat(40),
      aheadCount: 1,
      behindCount: 0,
      aheadTruncated: false,
      behindTruncated: false,
      aheadCommits: [makeCommit("aaa1111", "Add feature")],
      behindCommits: [],
      files: [{ path: "src/feature.ts", status: "added", insertions: 5, deletions: 0 }],
    };
    h.diffResult = {
      _tag: "patch",
      generation: 1,
      source: {
        _tag: "range",
        baseRef: "main",
        headRef: "feature/test",
        path: "src/feature.ts",
      },
      byteLength: 100,
      longestLineLength: 20,
      patch: "diff --git a/src/feature.ts b/src/feature.ts",
    };

    await act(async () =>
      root?.render(
        <GitManagerBranchCompareView
          baseBranch="main"
          branchCompareDisabledReason={null}
          projectRef={projectRef}
          scope={scope}
          targetBranch="feature/test"
          onClose={vi.fn()}
          onOpenCheckoutFile={onOpenCheckoutFile}
        />,
      ),
    );

    const openBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Open file"),
    );
    const splitBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Split"),
    );
    expect(openBtn).toBeDefined();
    expect(splitBtn).toBeDefined();
    await act(async () => openBtn?.click());
    expect(onOpenCheckoutFile).toHaveBeenCalledWith("/repo/main", "src/feature.ts");
  });

  it("pins range diffs to resolved SHAs, passes rename oldPath, supports allowLargeText opt-in, refreshes together, and honors openFileDisabledReason", async () => {
    const baseTipSha = "1".repeat(40);
    const headTipSha = "2".repeat(40);
    h.compareResult = {
      status: "ok",
      mergeBaseSha: "0".repeat(40),
      baseTipSha,
      headTipSha,
      aheadCount: 1,
      behindCount: 0,
      aheadTruncated: false,
      behindTruncated: false,
      aheadCommits: [makeCommit("2".repeat(40), "Rename huge file")],
      behindCommits: [],
      files: [
        {
          path: "src/new-name.ts",
          oldPath: "src/old-name.ts",
          status: "renamed",
          insertions: 0,
          deletions: 0,
        },
      ],
    };
    h.diffResult = {
      _tag: "large-text",
      generation: 7,
      source: {
        _tag: "range",
        baseRef: baseTipSha,
        headRef: headTipSha,
        path: "src/new-name.ts",
        oldPath: "src/old-name.ts",
      },
      byteLength: 5_000_000,
      longestLineLength: 100,
    };

    const renderCompare = () =>
      root?.render(
        <GitManagerBranchCompareView
          baseBranch="main"
          baseBranchRef="refs/heads/main"
          branchCompareDisabledReason={null}
          openFileDisabledReason="Configure an editor in Settings."
          projectRef={projectRef}
          scope={scope}
          targetBranch="origin/topic"
          targetBranchRef="refs/remotes/origin/topic"
          onClose={vi.fn()}
          onOpenCheckoutFile={vi.fn()}
        />,
      );

    await act(async () => renderCompare());

    // Qualified refs sent to compareBranch while UI keeps human-readable display names.
    expect(h.compareCalls.at(-1)).toEqual({
      environmentId: "environment-1",
      input: {
        cwd: "/repo/main",
        baseBranch: "refs/heads/main",
        targetBranch: "refs/remotes/origin/topic",
        commitLimit: 200,
      },
    });
    expect(container.textContent).toContain("origin/topic");

    // Range diff uses immutable baseTipSha/headTipSha + oldPath and keeps parser uncalled initially.
    expect(h.diffCalls.at(-1)).toEqual({
      environmentId: "environment-1",
      input: {
        cwd: "/repo/main",
        source: {
          _tag: "range",
          baseRef: baseTipSha,
          headRef: headTipSha,
          path: "src/new-name.ts",
          oldPath: "src/old-name.ts",
        },
      },
    });
    expect(h.parser).not.toHaveBeenCalled();

    const openBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Open file"),
    );
    expect(openBtn?.disabled).toBe(true);

    const refreshBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh comparison"]',
    );
    await act(async () => refreshBtn?.click());
    expect(h.compareRefresh).toHaveBeenCalledOnce();
    expect(h.diffRefresh).toHaveBeenCalledOnce();

    const showAnywayBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Show diff anyway"),
    );
    expect(showAnywayBtn).toBeDefined();
    await act(async () => showAnywayBtn?.click());

    expect(h.diffCalls.at(-1)).toEqual({
      environmentId: "environment-1",
      input: {
        cwd: "/repo/main",
        source: {
          _tag: "range",
          baseRef: baseTipSha,
          headRef: headTipSha,
          path: "src/new-name.ts",
          oldPath: "src/old-name.ts",
        },
        allowLargeText: true,
      },
    });
  });

  it("renders a settled unavailable message when an older server keeps returning large-text after Show diff anyway", async () => {
    const baseTipSha = "1".repeat(40);
    const headTipSha = "2".repeat(40);
    h.compareResult = {
      status: "ok",
      baseTipSha,
      headTipSha,
      mergeBaseSha: "1".repeat(40),
      aheadCount: 1,
      behindCount: 0,
      aheadTruncated: false,
      behindTruncated: false,
      aheadCommits: [makeCommit("aaa1111", "Large compare diff")],
      behindCommits: [],
      files: [{ path: "src/large.ts", status: "modified", insertions: 1000, deletions: 0 }],
    };
    h.diffResult = {
      _tag: "large-text",
      generation: 7,
      source: {
        _tag: "range",
        baseRef: baseTipSha,
        headRef: headTipSha,
        path: "src/large.ts",
      },
      byteLength: 5_000_000,
      longestLineLength: 100,
    };

    const renderCompare = () =>
      root?.render(
        <GitManagerBranchCompareView
          baseBranch="main"
          baseBranchRef="refs/heads/main"
          branchCompareDisabledReason={null}
          openFileDisabledReason={null}
          projectRef={projectRef}
          scope={scope}
          targetBranch="origin/topic"
          targetBranchRef="refs/remotes/origin/topic"
          onClose={vi.fn()}
          onOpenCheckoutFile={vi.fn()}
        />,
      );
    await act(async () => renderCompare());

    const showBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
      btn.textContent?.includes("Show diff anyway"),
    );
    expect(showBtn).toBeDefined();

    h.diffPending = true;
    await act(async () => showBtn?.click());
    expect(container.textContent).toContain("Loading full diff for src/large.ts...");

    h.diffPending = false;
    await act(async () => renderCompare());
    expect(container.textContent).not.toContain("Loading full diff for src/large.ts...");
    expect(container.textContent).toContain(
      "This server does not support loading large diffs on demand. Open the file in your editor to inspect it.",
    );
  });

  it("renders accurate oversized-diff guidance without 70 MB contradiction when unrenderable", async () => {
    const baseTipSha = "1".repeat(40);
    const headTipSha = "2".repeat(40);
    h.compareResult = {
      status: "ok",
      baseTipSha,
      headTipSha,
      mergeBaseSha: "1".repeat(40),
      aheadCount: 1,
      behindCount: 0,
      aheadTruncated: false,
      behindTruncated: false,
      aheadCommits: [makeCommit("aaa1111", "Escaped large diff")],
      behindCommits: [],
      files: [{ path: "src/encoded-huge.txt", status: "modified", insertions: 1000, deletions: 0 }],
    };
    h.diffResult = {
      _tag: "unrenderable",
      generation: 0,
      source: {
        _tag: "range",
        baseRef: baseTipSha,
        headRef: headTipSha,
        path: "src/encoded-huge.txt",
      },
      // Raw size is below 70 MB, degraded due to encoded RPC transport cap.
      byteLength: 12_000_000,
      longestLineLength: 100,
    };

    await act(async () =>
      root?.render(
        <GitManagerBranchCompareView
          baseBranch="main"
          baseBranchRef="refs/heads/main"
          branchCompareDisabledReason={null}
          openFileDisabledReason={null}
          projectRef={projectRef}
          scope={scope}
          targetBranch="origin/topic"
          targetBranchRef="refs/remotes/origin/topic"
          onClose={vi.fn()}
          onOpenCheckoutFile={vi.fn()}
        />,
      ),
    );

    expect(h.parser).not.toHaveBeenCalled();
    expect(container.textContent).toContain(
      "This diff exceeds the maximum inline diff size and cannot be rendered here. Open the file in your editor to inspect it.",
    );
    expect(container.textContent).not.toContain("70 MB");
    expect(textSizesBelowTextXs(container.innerHTML)).toEqual([]);
  });
});
