// @vitest-environment happy-dom

import type {
  EnvironmentId,
  GitManagerDiff,
  GitManagerStashEntry,
  ProjectId,
  ScopedProjectRef,
} from "@bibcode/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useGitManagerStore } from "../../../gitManagerStore";

const h = vi.hoisted(() => ({
  diff: null as GitManagerDiff | null,
  diffError: null as string | null,
  diffPending: false,
  parser: vi.fn((patch: string | undefined) =>
    patch
      ? {
          kind: "files" as const,
          files: [
            { name: "src/stash.ts", prevName: "src/stash.ts", type: "change" as const, hunks: [] },
          ],
        }
      : { kind: "raw" as const, text: "", reason: "empty" },
  ),
  codeViewProps: [] as Array<Record<string, unknown>>,
}));

vi.mock("@legendapp/list/react", () => ({
  LegendList: (props: {
    data: ReadonlyArray<unknown>;
    keyExtractor: (item: unknown) => string;
    renderItem: (input: { item: unknown; index: number }) => React.ReactNode;
  }) => (
    <div>
      {props.data.map((item, index) => (
        <div key={props.keyExtractor(item)}>{props.renderItem({ item, index })}</div>
      ))}
    </div>
  ),
}));

vi.mock("../../../state/gitManager", () => ({
  gitManagerEnvironment: {
    getDiff: vi.fn(() => ({ kind: "stash-diff" })),
  },
}));

vi.mock("../../../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: h.diff,
    emission: { _tag: "Success" },
    error: h.diffError,
    isPending: h.diffPending,
    refresh: vi.fn(),
  }),
}));

vi.mock("../../../hooks/useTheme", () => ({
  useTheme: () => ({ resolvedTheme: "dark" }),
}));

vi.mock("~/lib/diffRendering", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/lib/diffRendering")>();
  return {
    ...actual,
    getRenderablePatch: h.parser,
    buildFileDiffRenderKey: () => "stash-key",
    resolveFileDiffPath: () => "src/stash.ts",
  };
});

vi.mock("../../DiffWorkerPoolProvider", () => ({
  DiffWorkerPoolProvider: ({ children }: { children?: React.ReactNode }) => children,
}));

vi.mock("../../diffs/AnnotatableCodeView", () => ({
  AnnotatableCodeView: (props: Record<string, unknown>) => {
    h.codeViewProps.push(props);
    return <div data-testid="stash-code-view" />;
  },
}));

import { gitManagerEnvironment } from "../../../state/gitManager";
import { GitManagerStashDiff } from "./GitManagerStashDiff";

const projectRef = {
  environmentId: "environment-1" as EnvironmentId,
  projectId: "project-1" as ProjectId,
} as ScopedProjectRef;

const scope = {
  environmentId: "environment-1" as EnvironmentId,
  cwd: "/repo/wt",
};

const entry: GitManagerStashEntry = {
  index: 0,
  sha: "a".repeat(40),
  message: "WIP on feature",
  committedAtMs: 1_700_000_000_000,
  parents: [],
  files: [{ path: "src/stash.ts", status: "modified", insertions: 1, deletions: 0 }],
};

let container: HTMLDivElement;
let root: Root | null;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  useGitManagerStore.setState({ byProjectKey: {}, toolbarByProjectKey: {} });
  h.diff = {
    _tag: "patch",
    generation: 1,
    source: { _tag: "stash", sha: entry.sha, path: "src/stash.ts" },
    byteLength: 100,
    longestLineLength: 20,
    patch: "diff --git a/src/stash.ts b/src/stash.ts",
  };
  h.diffError = null;
  h.diffPending = false;
  h.parser.mockClear();
  h.codeViewProps.length = 0;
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

function button(text: string): HTMLButtonElement {
  const match = [...container.querySelectorAll("button")].find((candidate) =>
    candidate.textContent?.includes(text),
  );
  if (!match) throw new Error(`Missing button: ${text}`);
  return match;
}

describe("GitManagerStashDiff", () => {
  it("integrates Unified/Split/Wrap diff toolbar and Open file checkout callback", async () => {
    const onOpenCheckoutFile = vi.fn();
    await act(async () =>
      root?.render(
        <GitManagerStashDiff
          entries={[entry]}
          projectRef={projectRef}
          scope={scope}
          selectedPath="src/stash.ts"
          selectedStashSha={entry.sha}
          stacked={false}
          stashesPending={false}
          onOpenCheckoutFile={onOpenCheckoutFile}
          onRefreshStashes={vi.fn()}
          onSelectPath={vi.fn()}
        />,
      ),
    );

    await act(async () => button("Split").click());
    expect((h.codeViewProps.at(-1)?.options as { diffStyle?: string } | undefined)?.diffStyle).toBe(
      "split",
    );
    await act(async () => button("Wrap").click());
    expect((h.codeViewProps.at(-1)?.options as { overflow?: string } | undefined)?.overflow).toBe(
      "wrap",
    );
    await act(async () => button("Open file").click());
    expect(onOpenCheckoutFile).toHaveBeenCalledWith("/repo/wt", "src/stash.ts");
  });

  it("enforces pre-parser size ladder on >4.4 MB stash diffs", async () => {
    h.diff = {
      _tag: "patch",
      generation: 1,
      source: { _tag: "stash", sha: entry.sha, path: "src/stash.ts" },
      byteLength: 4_500_000,
      longestLineLength: 50,
      patch: "diff --git a/src/stash.ts b/src/stash.ts",
    };

    await act(async () =>
      root?.render(
        <GitManagerStashDiff
          entries={[entry]}
          projectRef={projectRef}
          scope={scope}
          selectedPath="src/stash.ts"
          selectedStashSha={entry.sha}
          stacked={false}
          stashesPending={false}
          onRefreshStashes={vi.fn()}
          onSelectPath={vi.fn()}
        />,
      ),
    );

    expect(h.parser).not.toHaveBeenCalled();
    expect(container.textContent).toContain("too large");
  });

  it("refetches with allowLargeText on Show diff anyway and respects openFileDisabledReason", async () => {
    const getDiffMock = vi.mocked(gitManagerEnvironment.getDiff);
    getDiffMock.mockClear();
    h.diff = {
      _tag: "large-text",
      generation: 4,
      source: { _tag: "stash", sha: entry.sha, path: "src/stash.ts" },
      byteLength: 5_000_000,
      longestLineLength: 120,
    };

    const renderDiff = () =>
      root?.render(
        <GitManagerStashDiff
          entries={[entry]}
          openFileDisabledReason="Configure an editor in Settings."
          projectRef={projectRef}
          scope={scope}
          selectedPath="src/stash.ts"
          selectedStashSha={entry.sha}
          stacked={false}
          stashesPending={false}
          onOpenCheckoutFile={vi.fn()}
          onRefreshStashes={vi.fn()}
          onSelectPath={vi.fn()}
        />,
      );

    await act(async () => renderDiff());
    expect(h.parser).not.toHaveBeenCalled();
    expect(button("Open file").disabled).toBe(true);

    await act(async () => button("Show diff anyway").click());
    expect(getDiffMock).toHaveBeenLastCalledWith({
      environmentId: "environment-1",
      input: {
        cwd: "/repo/wt",
        source: { _tag: "stash", sha: entry.sha, path: "src/stash.ts" },
        allowLargeText: true,
      },
    });

    h.diff = {
      _tag: "patch",
      generation: 4,
      source: { _tag: "stash", sha: entry.sha, path: "src/stash.ts" },
      byteLength: 5_000_000,
      longestLineLength: 120,
      patch: "diff --git a/src/stash.ts b/src/stash.ts",
    };
    await act(async () => renderDiff());
    expect(h.parser).toHaveBeenCalledWith(
      "diff --git a/src/stash.ts b/src/stash.ts",
      "git-manager-stash",
    );
  });

  it("renders a settled unavailable message when an older server keeps returning large-text after Show diff anyway", async () => {
    h.diff = {
      _tag: "large-text",
      generation: 4,
      source: { _tag: "stash", sha: entry.sha, path: "src/stash.ts" },
      byteLength: 5_000_000,
      longestLineLength: 120,
    };
    const renderDiff = () =>
      root?.render(
        <GitManagerStashDiff
          entries={[entry]}
          openFileDisabledReason={null}
          projectRef={projectRef}
          scope={scope}
          selectedPath="src/stash.ts"
          selectedStashSha={entry.sha}
          stacked={false}
          stashesPending={false}
          onOpenCheckoutFile={vi.fn()}
          onRefreshStashes={vi.fn()}
          onSelectPath={vi.fn()}
        />,
      );
    await act(async () => renderDiff());

    const showBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
      btn.textContent?.includes("Show diff anyway"),
    );
    expect(showBtn).toBeDefined();

    h.diffPending = true;
    await act(async () => showBtn?.click());
    expect(container.textContent).toContain("Loading full stash diff…");

    h.diffPending = false;
    await act(async () => renderDiff());
    expect(container.textContent).not.toContain("Loading full stash diff…");
    expect(container.textContent).toContain(
      "This server does not support loading large diffs on demand. Open the file in your editor to inspect it.",
    );
  });
});
