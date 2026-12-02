// @vitest-environment happy-dom

import type { EnvironmentId, GitManagerCommitEntry, GitManagerDiff } from "@bibcode/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const h = vi.hoisted(() => ({
  diff: null as GitManagerDiff | null,
  diffError: null as string | null,
  diffPending: false,
  parser: vi.fn(() => ({ kind: "raw" as const, text: "parsed", reason: "test" })),
}));

vi.mock("@legendapp/list/react", () => ({
  LegendList: (props: {
    data: ReadonlyArray<string>;
    keyExtractor: (path: string) => string;
    renderItem: (input: { item: string; index: number }) => React.ReactNode;
  }) => (
    <div>
      {props.data.map((item, index) => (
        <div key={props.keyExtractor(item)}>{props.renderItem({ item, index })}</div>
      ))}
    </div>
  ),
}));

vi.mock("../../../state/gitManager", () => ({
  gitManagerEnvironment: { getDiff: vi.fn(() => ({ id: "diff-atom" })) },
}));

vi.mock("../../../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: h.diff,
    emission: { _tag: "Success" },
    error: h.diffError,
    isPending: h.diffPending,
    refresh: () => undefined,
  }),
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

import { gitManagerEnvironment } from "../../../state/gitManager";
import { GitManagerCommitDetail } from "./GitManagerCommitDetail";
import { useGitManagerStore } from "../../../gitManagerStore";

let container: HTMLDivElement;
let root: Root | null;

const commit: GitManagerCommitEntry = {
  sha: "a".repeat(40),
  shortSha: "aaaaaaa",
  parents: [],
  decorations: ["HEAD -> main"],
  subject: "Large change",
  body: "Details",
  authorName: "Local Author",
  authorEmail: "author@example.test",
  authoredAtMs: 1,
  committerName: "Local Committer",
  committerEmail: "committer@example.test",
  committedAtMs: 2,
  changedFiles: ["src/large.ts"],
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  h.diff = {
    _tag: "patch",
    generation: 1,
    source: { _tag: "commit", sha: commit.sha, path: "src/large.ts" },
    byteLength: 4_375_000,
    longestLineLength: 10,
    patch: "diff --git a/src/large.ts b/src/large.ts",
  };
  h.diffError = null;
  h.diffPending = false;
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

describe("GitManagerCommitDetail", () => {
  it("does not parse a large-text diff until the user explicitly asks", async () => {
    await act(async () =>
      root?.render(
        <GitManagerCommitDetail
          environmentId={"env-a" as EnvironmentId}
          cwd="/repo"
          commit={commit}
          selectedFilePath="src/large.ts"
          onSelectFile={() => undefined}
        />,
      ),
    );

    expect(h.parser).not.toHaveBeenCalled();
    const showButton = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Show diff anyway",
    );
    expect(showButton).toBeDefined();

    await act(async () => showButton?.click());

    expect(h.parser).toHaveBeenCalledTimes(1);
    expect(h.parser).toHaveBeenCalledWith(
      "diff --git a/src/large.ts b/src/large.ts",
      "git-manager-history:dark",
    );
  });

  it("renders the selected image payload without issuing an external request", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    h.diff = {
      _tag: "image",
      generation: 2,
      source: { _tag: "commit", sha: commit.sha, path: "src/large.ts" },
      byteLength: 128,
      longestLineLength: 0,
      before: { contentBase64: "YmVmb3Jl", mimeType: "image/png" },
      after: { contentBase64: "YWZ0ZXI=", mimeType: "image/png" },
    };

    await act(async () =>
      root?.render(
        <GitManagerCommitDetail
          environmentId={"env-a" as EnvironmentId}
          cwd="/repo"
          commit={commit}
          selectedFilePath="src/large.ts"
          onSelectFile={() => undefined}
        />,
      ),
    );

    expect(container.querySelector('[aria-label="Image diff"]')).not.toBeNull();
    expect(container.querySelectorAll("img")).toHaveLength(2);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("says how many changed files the server left out of a huge commit", async () => {
    await act(async () =>
      root?.render(
        <GitManagerCommitDetail
          environmentId={"env-a" as EnvironmentId}
          cwd="/repo"
          commit={{ ...commit, changedFilesOmitted: 4_321 }}
          selectedFilePath="src/large.ts"
          onSelectFile={() => undefined}
        />,
      ),
    );

    expect(container.textContent).toContain("4,321 more files not listed");
    // The note sits outside the listbox, so it is not read as a file.
    expect(container.querySelector('[role="listbox"]')?.textContent).not.toContain("more files");
  });

  it("shows no omitted-files note for a commit that lists every file", async () => {
    await act(async () =>
      root?.render(
        <GitManagerCommitDetail
          environmentId={"env-a" as EnvironmentId}
          cwd="/repo"
          commit={commit}
          selectedFilePath="src/large.ts"
          onSelectFile={() => undefined}
        />,
      ),
    );

    expect(container.textContent).not.toContain("more files");
  });

  it("integrates Unified/Split/Wrap diff toolbar and checkout-correct Open file without bypassing size ladder", async () => {
    useGitManagerStore.setState({ byProjectKey: {}, toolbarByProjectKey: {} });
    const onOpenCheckoutFile = vi.fn();
    await act(async () =>
      root?.render(
        <GitManagerCommitDetail
          environmentId={"env-a" as EnvironmentId}
          cwd="/repo/wt"
          commit={commit}
          selectedFilePath="src/large.ts"
          onOpenCheckoutFile={onOpenCheckoutFile}
          onSelectFile={() => undefined}
        />,
      ),
    );

    const splitBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Split"),
    );
    const wrapBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Wrap"),
    );
    const openBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Open file"),
    );
    expect(splitBtn).toBeDefined();
    expect(wrapBtn).toBeDefined();
    expect(openBtn).toBeDefined();

    await act(async () => splitBtn?.click());
    await act(async () => wrapBtn?.click());
    expect(h.parser).not.toHaveBeenCalled();

    await act(async () => openBtn?.click());
    expect(onOpenCheckoutFile).toHaveBeenCalledWith("/repo/wt", "src/large.ts");
  });

  it("requests allowLargeText when Show diff anyway is clicked on a server large-text response and respects openFileDisabledReason", async () => {
    const getDiffMock = vi.mocked(gitManagerEnvironment.getDiff);
    getDiffMock.mockClear();
    const onOpenCheckoutFile = vi.fn();
    h.diff = {
      _tag: "large-text",
      generation: 9,
      source: { _tag: "commit", sha: commit.sha, path: "src/large.ts" },
      byteLength: 5_000_000,
      longestLineLength: 120,
    };

    const renderDetail = () =>
      root?.render(
        <GitManagerCommitDetail
          environmentId={"env-a" as EnvironmentId}
          cwd="/repo/wt"
          commit={commit}
          openFileDisabledReason="No configured editor."
          selectedFilePath="src/large.ts"
          onOpenCheckoutFile={onOpenCheckoutFile}
          onSelectFile={() => undefined}
        />,
      );

    await act(async () => renderDetail());
    const openBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Open file"),
    );
    expect(openBtn?.disabled).toBe(true);
    expect(h.parser).not.toHaveBeenCalled();

    const showBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Show diff anyway",
    );
    expect(showBtn).toBeDefined();
    await act(async () => showBtn?.click());

    expect(getDiffMock).toHaveBeenLastCalledWith({
      environmentId: "env-a",
      input: {
        cwd: "/repo/wt",
        source: { _tag: "commit", sha: commit.sha, path: "src/large.ts" },
        allowLargeText: true,
      },
    });

    h.diff = {
      _tag: "patch",
      generation: 9,
      source: { _tag: "commit", sha: commit.sha, path: "src/large.ts" },
      byteLength: 5_000_000,
      longestLineLength: 120,
      patch: "diff --git a/src/large.ts b/src/large.ts",
    };
    await act(async () => renderDetail());
    expect(h.parser).toHaveBeenCalledTimes(1);
  });

  it("renders a settled unavailable message when an older server keeps returning large-text after Show diff anyway", async () => {
    h.diff = {
      _tag: "large-text",
      generation: 9,
      source: { _tag: "commit", sha: commit.sha, path: "src/large.ts" },
      byteLength: 5_000_000,
      longestLineLength: 120,
    };
    const renderDetail = () =>
      root?.render(
        <GitManagerCommitDetail
          environmentId={"env-a" as EnvironmentId}
          cwd="/repo/wt"
          commit={commit}
          openFileDisabledReason={null}
          selectedFilePath="src/large.ts"
          onSelectFile={() => undefined}
        />,
      );
    await act(async () => renderDetail());

    const showBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
      btn.textContent?.includes("Show diff anyway"),
    );
    expect(showBtn).toBeDefined();

    h.diffPending = true;
    await act(async () => showBtn?.click());
    expect(container.textContent).toContain("Loading full diff…");

    h.diffPending = false;
    await act(async () => renderDetail());
    expect(container.textContent).not.toContain("Loading full diff…");
    expect(container.textContent).toContain(
      "This server does not support loading large diffs on demand. Open the file in your editor to inspect it.",
    );
  });
});
