// @vitest-environment happy-dom

import type {
  EnvironmentId,
  GitManagerDiff,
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
  parserCalls: [] as Array<string | undefined>,
  codeViewProps: [] as Array<Record<string, unknown>>,
}));

vi.mock("../../../state/gitManager", () => ({
  gitManagerEnvironment: {
    getDiff: vi.fn(() => ({ kind: "diff" })),
    stagePartial: "cmd:stage-partial",
    unstagePartial: "cmd:unstage-partial",
  },
}));

vi.mock("../../../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: h.diff,
    emission: { _tag: "Success" },
    error: h.diffError,
    isPending: h.diffPending,
    refresh: vi.fn(),
    revalidate: vi.fn(),
  }),
}));

vi.mock("../../../state/use-atom-command", () => ({
  useAtomCommand: () => vi.fn(),
}));

vi.mock("../../../hooks/useTheme", () => ({
  useTheme: () => ({ resolvedTheme: "dark" }),
}));

vi.mock("../../diffs/AnnotatableCodeView", () => ({
  AnnotatableCodeView: (props: Record<string, unknown>) => {
    h.codeViewProps.push(props);
    return <div data-testid="annotatable-code-view" />;
  },
}));

vi.mock("~/lib/diffRendering", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/lib/diffRendering")>();
  return {
    ...actual,
    getRenderablePatch: (
      patch: string | undefined,
      scope?: string,
      options?: Parameters<typeof actual.getRenderablePatch>[2],
    ) => {
      h.parserCalls.push(patch);
      return actual.getRenderablePatch(patch, scope, options);
    },
    buildFileDiffRenderKey: () => "file-key",
    resolveFileDiffPath: () => "src/app.ts",
  };
});

vi.mock("../../DiffWorkerPoolProvider", () => ({
  DiffWorkerPoolProvider: ({ children }: { children?: React.ReactNode }) => children,
}));

vi.mock("../staging/GitManagerStagingGutter", () => ({
  GitManagerStagingGutter: (props: { disabledReason: string | null }) => (
    <div data-gutter-disabled={String(props.disabledReason !== null)} data-testid="staging-gutter">
      {props.disabledReason ?? ""}
    </div>
  ),
}));

import { gitManagerEnvironment } from "../../../state/gitManager";
import { GitManagerDiffPane } from "./GitManagerDiffPane";

const projectRef = {
  environmentId: "environment-1" as EnvironmentId,
  projectId: "project-1" as ProjectId,
} as ScopedProjectRef;

const scope = {
  environmentId: "environment-1" as EnvironmentId,
  cwd: "/repo/main",
};

let container: HTMLDivElement;
let root: Root | null;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  useGitManagerStore.setState({ byProjectKey: {}, toolbarByProjectKey: {} });
  h.diff = {
    _tag: "patch",
    generation: 1,
    source: { _tag: "working-tree", path: "src/app.ts", staged: false },
    byteLength: 160,
    longestLineLength: 25,
    patch: [
      "diff --git a/src/app.ts b/src/app.ts",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -1,2 +1,2 @@",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 3;",
    ].join("\n"),
  };
  h.diffError = null;
  h.diffPending = false;
  h.parserCalls.length = 0;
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

describe("GitManagerDiffPane", () => {
  it("keeps line/hunk staging enabled in Unified mode and disables it with guidance in Split mode", async () => {
    const onOpenFile = vi.fn();
    await act(async () =>
      root?.render(
        <GitManagerDiffPane
          availableAreas={["unstaged"]}
          mutationBusy={false}
          partialStagingDisabledReason={null}
          path="src/app.ts"
          projectRef={projectRef}
          scope={scope}
          onOpenFile={onOpenFile}
        />,
      ),
    );

    expect(
      container.querySelector<HTMLElement>('[data-testid="staging-gutter"]')?.dataset
        .gutterDisabled,
    ).toBe("false");
    expect(h.codeViewProps.at(-1)?.enableLineSelection).toBe(true);
    expect((h.codeViewProps.at(-1)?.options as { diffStyle?: string } | undefined)?.diffStyle).toBe(
      "unified",
    );

    await act(async () => button("Split").click());

    expect((h.codeViewProps.at(-1)?.options as { diffStyle?: string } | undefined)?.diffStyle).toBe(
      "split",
    );
    expect(h.codeViewProps.at(-1)?.enableLineSelection).toBe(false);
    expect(
      container.querySelector<HTMLElement>('[data-testid="staging-gutter"]')?.dataset
        .gutterDisabled,
    ).toBe("true");
    expect(container.textContent).toContain("Switch to Unified view to stage lines or hunks");

    await act(async () => button("Wrap").click());
    expect((h.codeViewProps.at(-1)?.options as { overflow?: string } | undefined)?.overflow).toBe(
      "wrap",
    );

    await act(async () => button("Open file").click());
    expect(onOpenFile).toHaveBeenCalledOnce();
  });

  it("enforces pre-parser size ladder before parsing even when Split mode is active", async () => {
    useGitManagerStore.getState().setDiffStyle?.(projectRef, "split");
    h.diff = {
      _tag: "patch",
      generation: 2,
      source: { _tag: "working-tree", path: "src/huge.ts", staged: false },
      byteLength: 4_500_000,
      longestLineLength: 100,
      patch: "diff --git a/src/huge.ts b/src/huge.ts",
    };

    await act(async () =>
      root?.render(
        <GitManagerDiffPane
          availableAreas={["unstaged"]}
          mutationBusy={false}
          partialStagingDisabledReason={null}
          path="src/huge.ts"
          projectRef={projectRef}
          scope={scope}
        />,
      ),
    );

    expect(h.parserCalls).toHaveLength(0);
    expect(container.textContent).toContain("too large");
  });

  it("refetches with allowLargeText when Show diff anyway is clicked on a large-text server response", async () => {
    const getDiffMock = vi.mocked(gitManagerEnvironment.getDiff);
    getDiffMock.mockClear();
    h.diff = {
      _tag: "large-text",
      generation: 3,
      source: { _tag: "working-tree", path: "src/huge.ts", staged: false },
      byteLength: 5_000_000,
      longestLineLength: 100,
    };

    const renderPane = () =>
      root?.render(
        <GitManagerDiffPane
          availableAreas={["unstaged"]}
          mutationBusy={false}
          openFileDisabledReason="Configure an editor in Settings."
          partialStagingDisabledReason={null}
          path="src/huge.ts"
          projectRef={projectRef}
          scope={scope}
          onOpenFile={vi.fn()}
        />,
      );

    await act(async () => renderPane());
    expect(h.parserCalls).toHaveLength(0);
    expect(button("Open file").disabled).toBe(true);
    const showBtn = button("Show diff anyway");
    await act(async () => showBtn.click());

    expect(getDiffMock).toHaveBeenLastCalledWith({
      environmentId: "environment-1",
      input: {
        cwd: "/repo/main",
        source: { _tag: "working-tree", path: "src/huge.ts", staged: false },
        allowLargeText: true,
      },
    });

    h.diff = {
      _tag: "patch",
      generation: 3,
      source: { _tag: "working-tree", path: "src/huge.ts", staged: false },
      byteLength: 5_000_000,
      longestLineLength: 100,
      patch: [
        "diff --git a/src/huge.ts b/src/huge.ts",
        "--- a/src/huge.ts",
        "+++ b/src/huge.ts",
        "@@ -1 +1 @@",
        "-old",
        "+new",
      ].join("\n"),
    };
    await act(async () => renderPane());

    expect(h.parserCalls.length).toBeGreaterThan(0);
    expect(
      container.querySelector<HTMLElement>('[data-testid="staging-gutter"]')?.dataset
        .gutterDisabled,
    ).toBe("true");
  });

  it("renders a settled unavailable message instead of loading forever when an older server keeps returning large-text", async () => {
    h.diff = {
      _tag: "large-text",
      generation: 1,
      source: { _tag: "working-tree", path: "src/huge.ts", staged: false },
      byteLength: 5_000_000,
      longestLineLength: 100,
    };
    const renderPane = () =>
      root?.render(
        <GitManagerDiffPane
          availableAreas={["unstaged"]}
          mutationBusy={false}
          openFileDisabledReason="Configure an editor in Settings."
          partialStagingDisabledReason={null}
          path="src/huge.ts"
          projectRef={projectRef}
          scope={scope}
          onOpenFile={vi.fn()}
        />,
      );
    await act(async () => renderPane());

    const showBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
      btn.textContent?.includes("Show diff anyway"),
    );
    expect(showBtn).toBeDefined();

    h.diffPending = true;
    await act(async () => {
      showBtn?.click();
    });
    expect(container.textContent).toContain("Loading full diff…");

    h.diffPending = false;
    await act(async () => renderPane());
    expect(container.textContent).not.toContain("Loading full diff…");
    expect(container.textContent).toContain(
      "This server does not support loading large diffs on demand. Open the file in your editor to inspect it.",
    );
  });
});
