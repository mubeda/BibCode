// @vitest-environment happy-dom

import {
  GitManagerOperationError,
  type GitManagerCommitEntry,
  type GitManagerCommitPage,
  type GitManagerRefsSnapshot,
  type GitManagerSearchCommitsResult,
  type ScopedProjectRef,
} from "@bibcode/contracts";
import * as Cause from "effect/Cause";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useGitManagerStore } from "~/gitManagerStore";
import { textSizesBelowTextXs } from "~/test/uiTypography";

interface NextPageRequest {
  readonly offset: number;
  readonly attempt: number;
}

interface NextPageResult {
  readonly data: GitManagerCommitPage | null;
  readonly error: string | null;
  readonly failure?: GitManagerOperationError;
}

const PENDING_NEXT_PAGE: NextPageResult = { data: null, error: null };

const h = vi.hoisted(() => ({
  listProps: null as Record<string, unknown> | null,
  commitPage: null as {
    generation: number;
    pinnedTips: ReadonlyArray<string>;
    commits: ReadonlyArray<GitManagerCommitEntry>;
    nextOffset: number | null;
    exhausted: boolean;
    degradedToAllPaging: boolean;
  } | null,
  retainedPages: null as ReadonlyArray<GitManagerCommitPage> | null,
  retainedInputs: [] as unknown[],
  firstPageInputs: [] as Array<{
    input: {
      refreshCacheKey: string;
      historyScope?: string;
      pinnedTips?: ReadonlyArray<string>;
    };
  }>,
  nextPageInputs: [] as Array<{
    input: {
      offset: number;
      pinnedTips?: ReadonlyArray<string>;
      fitFirstCommit?: boolean;
    };
  }>,
  searchInputs: [] as Array<{
    input: {
      cwd: string;
      query: string;
      pinnedTips?: ReadonlyArray<string>;
      cursor?: string | null;
      limit?: number;
    };
  }>,
  firstPageResolver: null as
    | ((input: {
        historyScope?: string;
        pinnedTips?: ReadonlyArray<string>;
      }) => GitManagerCommitPage | null)
    | null,
  searchResult: null as GitManagerSearchCommitsResult | null,
  searchResolver: null as
    | ((input: {
        query: string;
        pinnedTips?: ReadonlyArray<string>;
        cursor?: string | null;
      }) => GitManagerSearchCommitsResult | null)
    | null,
  searchPending: false,
  searchError: null as string | null,
  searchFailure: null as GitManagerOperationError | null,
  retrySearch: vi.fn(),
  firstPageWaiting: false,
  firstPagePending: false,
  firstPageError: null as string | null,
  retainedError: null as string | null,
  retainedWaiting: false,
  retryRetained: vi.fn(),
  contextMenuShow: vi.fn(),
  dndProps: null as Record<string, unknown> | null,
  refreshCommits: vi.fn(),
  revalidateFirstPage: vi.fn(),
  scrollNode: null as HTMLElement | null,
  nextPageRequests: [] as number[],
  nextPageFitFlags: [] as Array<boolean | undefined>,
  nextPageResult: (_request: NextPageRequest): NextPageResult => PENDING_NEXT_PAGE,
  retryNextPage: vi.fn(),
}));

vi.mock("@legendapp/list/react", async () => {
  const React = await import("react");
  return {
    LegendList: (props: {
      data: ReadonlyArray<GitManagerCommitEntry>;
      keyExtractor: (commit: GitManagerCommitEntry) => string;
      renderItem: (input: { item: GitManagerCommitEntry; index: number }) => React.ReactNode;
      ref?: React.Ref<unknown>;
    }) => {
      h.listProps = props as unknown as Record<string, unknown>;
      // Only tests that measure the scroll node get a list handle.
      React.useImperativeHandle(props.ref, () =>
        h.scrollNode === null ? null : { getScrollableNode: () => h.scrollNode },
      );
      return (
        <div>
          {props.data.map((item, index) => (
            <div key={props.keyExtractor(item)}>{props.renderItem({ item, index })}</div>
          ))}
        </div>
      );
    },
  };
});

vi.mock("../../../localApi", () => ({
  readLocalApi: () => ({ contextMenu: { show: h.contextMenuShow } }),
}));

vi.mock("../../../state/gitManager", () => ({
  gitManagerEnvironment: {
    getCommits: vi.fn(
      (request: {
        input: { offset: number; pinnedTips?: ReadonlyArray<string>; fitFirstCommit?: boolean };
      }) => {
        const offset = request.input.offset;
        h.nextPageInputs.push(request);
        h.nextPageRequests.push(offset);
        h.nextPageFitFlags.push(request.input.fitFirstCommit);
        const attempt = h.nextPageRequests.filter((requested) => requested === offset).length;
        return { kind: "next", offset, attempt };
      },
    ),
    getHistoryFirstPage: vi.fn(
      (input: {
        input: {
          refreshCacheKey: string;
          historyScope?: string;
          pinnedTips?: ReadonlyArray<string>;
        };
      }) => {
        h.firstPageInputs.push(input);
        return {
          kind: "commits",
          historyScope: input.input.historyScope,
          pinnedTips: input.input.pinnedTips,
        };
      },
    ),
    getRetainedCommitPages: vi.fn((input: unknown) => {
      h.retainedInputs.push(input);
      return { kind: "retained" };
    }),
    searchCommits: vi.fn(
      (input: {
        input: {
          cwd: string;
          query: string;
          pinnedTips?: ReadonlyArray<string>;
          cursor?: string | null;
          limit?: number;
        };
      }) => {
        h.searchInputs.push(input);
        return {
          kind: "search",
          query: input.input.query,
          pinnedTips: input.input.pinnedTips,
          cursor: input.input.cursor,
        };
      },
    ),
  },
}));

vi.mock("../../../state/query", () => ({
  useEnvironmentQuery: (
    atom:
      | ({
          kind: string;
          historyScope?: string;
          pinnedTips?: ReadonlyArray<string>;
          query?: string;
          cursor?: string | null;
        } & Partial<NextPageRequest>)
      | null,
  ) => {
    const next =
      atom?.kind === "next"
        ? h.nextPageResult({ offset: atom.offset ?? 0, attempt: atom.attempt ?? 0 })
        : null;
    const commitsData =
      atom?.kind === "commits"
        ? h.firstPageResolver !== null
          ? h.firstPageResolver({
              ...(atom.historyScope === undefined ? {} : { historyScope: atom.historyScope }),
              ...(atom.pinnedTips === undefined ? {} : { pinnedTips: atom.pinnedTips }),
            })
          : h.commitPage
        : null;
    const searchData =
      atom?.kind === "search"
        ? h.searchResolver !== null
          ? h.searchResolver({
              query: atom.query ?? "",
              ...(atom.pinnedTips === undefined ? {} : { pinnedTips: atom.pinnedTips }),
              ...(atom.cursor === undefined ? {} : { cursor: atom.cursor }),
            })
          : h.searchResult
        : null;
    return {
      data:
        atom?.kind === "commits"
          ? commitsData
          : atom?.kind === "retained"
            ? h.retainedPages
            : atom?.kind === "search"
              ? searchData
              : (next?.data ?? null),
      emission:
        atom?.kind === "search" && h.searchFailure !== null
          ? { _tag: "Failure", cause: Cause.fail(h.searchFailure), waiting: h.searchPending }
          : next?.failure === undefined
            ? {
                _tag: "Initial",
                waiting:
                  atom?.kind === "commits"
                    ? h.firstPageWaiting
                    : atom?.kind === "retained"
                      ? h.retainedWaiting
                      : atom?.kind === "search"
                        ? h.searchPending
                        : false,
              }
            : { _tag: "Failure", cause: Cause.fail(next.failure), waiting: false },
      error:
        atom?.kind === "retained"
          ? h.retainedError
          : atom?.kind === "commits"
            ? h.firstPageError
            : atom?.kind === "search"
              ? h.searchError
              : (next?.error ?? null),
      isPending:
        atom?.kind === "commits"
          ? h.firstPagePending
          : atom?.kind === "retained"
            ? h.retainedWaiting
            : atom?.kind === "search"
              ? h.searchPending
              : false,
      refresh:
        atom?.kind === "commits"
          ? h.refreshCommits
          : atom?.kind === "next"
            ? h.retryNextPage
            : atom?.kind === "search"
              ? h.retrySearch
              : h.retryRetained,
      revalidate: atom?.kind === "commits" ? h.revalidateFirstPage : vi.fn(),
      requiresRetry: false,
    };
  },
}));

vi.mock("../rewrite/gitManagerCommitDrag", () => ({
  GitManagerCommitDndContext: (props: Record<string, unknown>) => {
    h.dndProps = props;
    return <>{props.children as React.ReactNode}</>;
  },
  GitManagerCommitInsertionTarget: () => null,
  useGitManagerCommitDragSource: () => ({
    attributes: {},
    listeners: {},
    setNodeRef: () => undefined,
    isDragging: false,
    transform: undefined,
  }),
}));

import { GitManagerCommitList } from "./GitManagerCommitList";
import { GitManagerHistoryView } from "./GitManagerHistoryView";
import { expectLoadingModel } from "../../ui/loading-state.testing";

let container: HTMLDivElement;
let root: Root | null;

function commit(index: number): GitManagerCommitEntry {
  const sha = index.toString(16).padStart(40, "0");
  return {
    sha,
    shortSha: sha.slice(0, 7),
    parents: [],
    decorations: [],
    subject: `Commit ${index}`,
    body: "",
    authorName: "Local Author",
    authorEmail: "local@example.test",
    authoredAtMs: index,
    committerName: "Local Author",
    committerEmail: "local@example.test",
    committedAtMs: index,
    changedFiles: [],
  };
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  h.listProps = null;
  h.scrollNode = null;
  h.commitPage = null;
  h.retainedPages = null;
  h.retainedInputs.length = 0;
  h.firstPageInputs.length = 0;
  h.nextPageInputs.length = 0;
  h.searchInputs.length = 0;
  h.firstPageResolver = null;
  h.searchResult = null;
  h.searchResolver = null;
  h.searchPending = false;
  h.searchError = null;
  h.searchFailure = null;
  h.retrySearch.mockReset();
  h.firstPageWaiting = false;
  h.firstPagePending = false;
  h.firstPageError = null;
  h.retainedError = null;
  h.retainedWaiting = false;
  h.retryRetained.mockReset();
  h.contextMenuShow.mockReset();
  h.dndProps = null;
  h.refreshCommits.mockReset();
  h.revalidateFirstPage.mockReset();
  h.nextPageRequests.length = 0;
  h.nextPageFitFlags.length = 0;
  h.nextPageResult = () => PENDING_NEXT_PAGE;
  h.retryNextPage.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await act(async () => root?.unmount());
  root = null;
  container.remove();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
});

describe("GitManagerCommitList", () => {
  it("sets every row's text at 12 px or larger (UI.md typography)", async () => {
    const decorated = { ...commit(1), decorations: ["main"] };
    await act(async () =>
      root?.render(
        <GitManagerCommitList
          commits={[decorated, commit(2)]}
          selectedSha={null}
          onSelect={() => undefined}
          onReachEnd={() => undefined}
          isLoadingMore={false}
        />,
      ),
    );
    const markup = container.innerHTML;
    expect(markup).toContain(decorated.shortSha);
    expect(markup).toContain(">main<");
    expect(textSizesBelowTextXs(markup)).toEqual([]);
  });

  it("requests one next page when the tenth-from-last row becomes visible", async () => {
    const commits = Array.from({ length: 100 }, (_, index) => commit(index));
    const onReachEnd = vi.fn();
    vi.spyOn(Date, "now").mockReturnValue(1_000);

    await act(async () =>
      root?.render(
        <GitManagerCommitList
          commits={commits}
          selectedSha={null}
          onSelect={() => undefined}
          onReachEnd={onReachEnd}
          isLoadingMore={false}
        />,
      ),
    );

    const onViewableItemsChanged = h.listProps?.onViewableItemsChanged as
      | ((input: { end: number }) => void)
      | undefined;
    expect(onViewableItemsChanged).toBeTypeOf("function");
    act(() => {
      onViewableItemsChanged?.({ end: 90 });
      onViewableItemsChanged?.({ end: 90 });
    });

    expect(onReachEnd).toHaveBeenCalledTimes(1);
    expect(h.listProps?.estimatedItemSize).toBe(50);
    expect((h.listProps?.getFixedItemSize as (() => number) | undefined)?.()).toBe(50);
  });

  function scrollNode(scrollHeight: number, clientHeight: number): HTMLElement {
    const node = document.createElement("div");
    Object.defineProperty(node, "scrollHeight", { configurable: true, value: scrollHeight });
    Object.defineProperty(node, "clientHeight", { configurable: true, value: clientHeight });
    return node;
  }

  it("asks for the next page when a short page does not fill the list", async () => {
    // A byte-capped History page can hold a few large commits that fit the viewport.
    h.scrollNode = scrollNode(600, 700);
    const onReachEnd = vi.fn();
    vi.spyOn(Date, "now").mockReturnValue(1_000);
    await act(async () =>
      root?.render(
        <GitManagerCommitList
          commits={Array.from({ length: 12 }, (_, index) => commit(index))}
          selectedSha={null}
          onSelect={() => undefined}
          onReachEnd={onReachEnd}
          isLoadingMore={false}
        />,
      ),
    );
    expect(onReachEnd).toHaveBeenCalledTimes(1);
    // Layout reports again within the throttle window: still one request.
    act(() => (h.listProps?.onLayout as (() => void) | undefined)?.());
    expect(onReachEnd).toHaveBeenCalledTimes(1);
  });

  function renderList(
    commits: ReadonlyArray<GitManagerCommitEntry>,
    isLoadingMore: boolean,
    onReachEnd: () => void,
  ) {
    return act(async () =>
      root?.render(
        <GitManagerCommitList
          commits={commits}
          selectedSha={null}
          onSelect={() => undefined}
          onReachEnd={onReachEnd}
          isLoadingMore={isLoadingMore}
        />,
      ),
    );
  }

  it("keeps paging while the loaded pages still do not fill the list", async () => {
    vi.useFakeTimers({ now: 1_000 });
    try {
      h.scrollNode = scrollNode(600, 700);
      const onReachEnd = vi.fn();
      const firstPage = Array.from({ length: 12 }, (_, index) => commit(index));
      await renderList(firstPage, false, onReachEnd);
      expect(onReachEnd).toHaveBeenCalledTimes(1);
      await renderList(firstPage, true, onReachEnd);
      // The second short page lands 100 ms later, inside the request interval.
      vi.advanceTimersByTime(100);
      h.scrollNode = scrollNode(1_200, 700);
      const twoPages = Array.from({ length: 24 }, (_, index) => commit(index));
      await renderList(twoPages, false, onReachEnd);
      expect(onReachEnd).toHaveBeenCalledTimes(1);
      await act(async () => {
        vi.advanceTimersByTime(400);
      });
      expect(onReachEnd).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not ask again after a page that added no rows (failed, latched or exhausted)", async () => {
    vi.useFakeTimers({ now: 1_000 });
    try {
      h.scrollNode = scrollNode(600, 700);
      const onReachEnd = vi.fn();
      const firstPage = Array.from({ length: 12 }, (_, index) => commit(index));
      await renderList(firstPage, false, onReachEnd);
      await renderList(firstPage, true, onReachEnd);
      await act(async () => {
        vi.advanceTimersByTime(5_000);
      });
      // The request settled without new rows: loading ends, the same rows remain.
      await renderList(firstPage, false, onReachEnd);
      act(() => (h.listProps?.onLayout as (() => void) | undefined)?.());
      await act(async () => {
        vi.advanceTimersByTime(5_000);
      });
      expect(onReachEnd).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not ask while the rows fill the list or before it is laid out", async () => {
    const onReachEnd = vi.fn();
    vi.spyOn(Date, "now").mockReturnValue(1_000);
    for (const node of [scrollNode(5_000, 700), scrollNode(600, 0)]) {
      h.scrollNode = node;
      await act(async () =>
        root?.render(
          <GitManagerCommitList
            commits={Array.from({ length: 100 }, (_, index) => commit(index))}
            selectedSha={null}
            onSelect={() => undefined}
            onReachEnd={onReachEnd}
            isLoadingMore={false}
          />,
        ),
      );
      act(() => (h.listProps?.onLayout as (() => void) | undefined)?.());
    }
    expect(onReachEnd).not.toHaveBeenCalled();
  });

  it("moves selection with the arrow keys and exposes a useful row name", async () => {
    const commits = [commit(0), commit(1), commit(2)];
    const onSelect = vi.fn();

    await act(async () =>
      root?.render(
        <GitManagerCommitList
          commits={commits}
          selectedSha={commits[0]!.sha}
          onSelect={onSelect}
          onReachEnd={() => undefined}
          isLoadingMore={false}
        />,
      ),
    );

    const firstRow = container.querySelector<HTMLButtonElement>(
      `button[aria-label="${commits[0]!.shortSha} ${commits[0]!.subject}"]`,
    );
    expect(firstRow).not.toBeNull();
    act(() => {
      firstRow?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });

    expect(onSelect).toHaveBeenCalledWith(commits[1]!.sha);
  });
});

describe("GitManagerHistoryView rewrite reachability", () => {
  it("opens the existing commit menu from the list and forwards the chosen operation", async () => {
    const selectedCommit = commit(7);
    h.commitPage = {
      generation: 1,
      pinnedTips: [selectedCommit.sha],
      commits: [selectedCommit],
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };
    h.contextMenuShow.mockResolvedValue("cherry-pick");
    const onAction = vi.fn();

    await act(async () =>
      root?.render(
        <GitManagerHistoryView
          branchSyncDisabledReason={null}
          blockedReasons={[
            {
              operation: "reset",
              code: "operation-in-flight",
              message: "Server says the repository mutation lane is occupied.",
            },
          ]}
          repositoryGeneration={null}
          signalGeneration={null}
          signalPending={false}
          projectRef={{ environmentId: "environment-1", projectId: "project-1" } as never}
          rewriteDisabledReason={null}
          scope={{ environmentId: "environment-1" as never, cwd: "/opaque/repository" }}
          tagDisabledReason={null}
          onAction={onAction}
        />,
      ),
    );

    const row = container.querySelector<HTMLButtonElement>(
      `button[data-commit-sha="${selectedCommit.sha}"]`,
    );
    expect(row).not.toBeNull();
    await act(async () => {
      row?.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          clientX: 17,
          clientY: 29,
        }),
      );
      await Promise.resolve();
    });

    expect(h.contextMenuShow).toHaveBeenCalledOnce();
    const [items, position] = h.contextMenuShow.mock.calls[0] ?? [];
    expect(position).toEqual({ x: 17, y: 29 });
    expect(items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "cherry-pick", label: "Cherry-Pick", disabled: false }),
        expect.objectContaining({
          id: "reset",
          disabled: true,
          label: expect.stringContaining("Server says the repository mutation lane is occupied."),
        }),
      ]),
    );
    expect(onAction).toHaveBeenCalledWith({
      _tag: "cherry-pick",
      shas: [selectedCommit.sha],
    });
  });

  it("forwards commit-list drag reorder results through the history parent", async () => {
    const selectedCommit = commit(8);
    h.commitPage = {
      generation: 1,
      pinnedTips: [selectedCommit.sha],
      commits: [selectedCommit],
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };
    const onAction = vi.fn();

    await act(async () =>
      root?.render(
        <GitManagerHistoryView
          branchSyncDisabledReason={null}
          blockedReasons={[]}
          repositoryGeneration={null}
          signalGeneration={null}
          signalPending={false}
          projectRef={{ environmentId: "environment-1", projectId: "project-1" } as never}
          rewriteDisabledReason={null}
          scope={{ environmentId: "environment-1" as never, cwd: "/opaque/repository" }}
          tagDisabledReason={null}
          onAction={onAction}
        />,
      ),
    );

    const onCommitDrop = h.dndProps?.onCommitDrop;
    expect(onCommitDrop).toBeTypeOf("function");
    await act(async () =>
      (onCommitDrop as (resolution: unknown) => void)({
        _tag: "reorder",
        shas: [selectedCommit.sha],
        insertBeforeSha: null,
      }),
    );

    expect(onAction).toHaveBeenCalledWith({
      _tag: "reorder",
      shas: [selectedCommit.sha],
      insertBeforeSha: null,
    });
  });

  it("makes contiguous multi-commit actions reachable with standard range selection", async () => {
    const commits = [commit(10), commit(11), commit(12)];
    h.commitPage = {
      generation: 1,
      pinnedTips: commits.map((entry) => entry.sha),
      commits,
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };
    h.contextMenuShow.mockResolvedValue(null);

    await act(async () =>
      root?.render(
        <GitManagerHistoryView
          branchSyncDisabledReason={null}
          blockedReasons={[]}
          repositoryGeneration={null}
          signalGeneration={null}
          signalPending={false}
          projectRef={{ environmentId: "environment-1", projectId: "project-1" } as never}
          rewriteDisabledReason={null}
          scope={{ environmentId: "environment-1" as never, cwd: "/opaque/repository" }}
          tagDisabledReason={null}
          onAction={vi.fn()}
        />,
      ),
    );
    const rows = commits.map((entry) =>
      container.querySelector<HTMLButtonElement>(`button[data-commit-sha="${entry.sha}"]`),
    );
    await act(async () => rows[0]?.click());
    await act(async () =>
      rows[2]?.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true })),
    );
    await act(async () => {
      rows[2]?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
      await Promise.resolve();
    });

    const [items] = h.contextMenuShow.mock.calls[0] ?? [];
    expect(items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "squash", label: "Squash 3", disabled: false }),
        expect.objectContaining({ id: "reorder", label: "Reorder 3", disabled: false }),
      ]),
    );
    expect(h.dndProps?.multiCommitSelection).toEqual(commits.map((entry) => entry.sha));
  });

  it("keeps rewrite entries disabled with their reason while branch, tag, and copy remain available", async () => {
    const selectedCommit = commit(13);
    const reason = "This environment does not support Git Manager rewrite operations.";
    h.commitPage = {
      generation: 1,
      pinnedTips: [selectedCommit.sha],
      commits: [selectedCommit],
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };
    h.contextMenuShow.mockResolvedValue(null);

    await act(async () =>
      root?.render(
        <GitManagerHistoryView
          branchSyncDisabledReason={null}
          blockedReasons={[]}
          repositoryGeneration={null}
          signalGeneration={null}
          signalPending={false}
          projectRef={{ environmentId: "environment-1", projectId: "project-1" } as never}
          rewriteDisabledReason={reason}
          scope={{ environmentId: "environment-1" as never, cwd: "/opaque/repository" }}
          tagDisabledReason={null}
          onAction={vi.fn()}
        />,
      ),
    );
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(`button[data-commit-sha="${selectedCommit.sha}"]`)
        ?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
      await Promise.resolve();
    });

    const [items] = h.contextMenuShow.mock.calls[0] ?? [];
    expect(items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "reset",
          disabled: true,
          label: expect.stringContaining(reason),
        }),
        expect.objectContaining({
          id: "cherry-pick",
          disabled: true,
          label: expect.stringContaining(reason),
        }),
        expect.objectContaining({ id: "create-branch", disabled: false }),
        expect.objectContaining({ id: "create-tag", disabled: false }),
        expect.objectContaining({ id: "copy-sha", disabled: false }),
      ]),
    );
    expect(container.textContent).toContain(reason);
  });

  it("keeps explicit history refresh available without a repository generation", async () => {
    const selectedCommit = commit(14);
    h.commitPage = {
      generation: 1,
      pinnedTips: [selectedCommit.sha],
      commits: [selectedCommit],
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };

    await act(async () =>
      root?.render(
        <GitManagerHistoryView
          branchSyncDisabledReason={null}
          blockedReasons={[]}
          repositoryGeneration={null}
          signalGeneration={null}
          signalPending={false}
          projectRef={{ environmentId: "environment-1", projectId: "project-1" } as never}
          rewriteDisabledReason={null}
          scope={{ environmentId: "environment-1" as never, cwd: "/opaque/repository" }}
          tagDisabledReason={null}
          onAction={vi.fn()}
        />,
      ),
    );

    expect(h.refreshCommits).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Commit 14");
    expect(
      container.querySelector<HTMLButtonElement>('[aria-label="Refresh history"]'),
    ).not.toBeNull();
  });
});

describe("GitManagerHistoryView repository generation tracking", () => {
  function renderHistory(
    repositoryGeneration: number | null,
    signalGeneration: number | null = null,
    signalPending = false,
  ) {
    return act(async () =>
      root?.render(
        <GitManagerHistoryView
          branchSyncDisabledReason={null}
          blockedReasons={[]}
          repositoryGeneration={repositoryGeneration}
          signalGeneration={signalGeneration}
          signalPending={signalPending}
          projectRef={{ environmentId: "environment-1", projectId: "project-1" } as never}
          rewriteDisabledReason={null}
          scope={{ environmentId: "environment-1" as never, cwd: "/opaque/repository" }}
          tagDisabledReason={null}
          onAction={vi.fn()}
        />,
      ),
    );
  }

  function page(generation: number, commits: ReadonlyArray<GitManagerCommitEntry>) {
    return {
      generation,
      pinnedTips: commits.length === 0 ? [] : [commits[0]!.sha],
      commits,
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };
  }

  /** Every first-page read so far; each must use a cache key never used before. */
  function firstPageReads(): ReadonlyArray<string> {
    const keys = h.firstPageInputs.map((target) => target.input.refreshCacheKey);
    expect(new Set(keys).size).toBe(keys.length);
    return keys;
  }

  function renderedShas(): ReadonlyArray<string | undefined> {
    return [...container.querySelectorAll<HTMLButtonElement>("button[data-commit-sha]")].map(
      (row) => row.dataset.commitSha,
    );
  }

  it("moves HEAD decorations on retained rows after an external commit", async () => {
    const oldTip = { ...commit(10), decorations: ["HEAD -> main"] };
    const oldRows = [oldTip, { ...commit(9), decorations: ["tag: removed"] }];
    h.commitPage = {
      generation: 1,
      pinnedTips: [oldTip.sha],
      commits: oldRows,
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };
    await renderHistory(1);
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(`button[data-commit-sha="${oldTip.sha}"]`)
        ?.click(),
    );
    const newTip = { ...commit(11), decorations: ["HEAD -> main"] };
    h.commitPage = {
      generation: 2,
      pinnedTips: [newTip.sha],
      commits: [newTip],
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };
    h.retainedPages = [
      {
        generation: 2,
        pinnedTips: [oldTip.sha],
        commits: oldRows.map((entry) => ({ ...entry, decorations: [] })),
        nextOffset: null,
        exhausted: true,
        degradedToAllPaging: false,
      },
    ];
    await renderHistory(2, 2);
    const rows = [...container.querySelectorAll<HTMLButtonElement>("button[data-commit-sha]")];
    expect(rows.map((row) => row.dataset.commitSha)).toEqual([
      newTip.sha,
      ...oldRows.map((entry) => entry.sha),
    ]);
    expect(rows.filter((row) => row.textContent?.includes("HEAD -> main"))).toHaveLength(1);
    expect(rows[0]?.textContent).toContain("HEAD -> main");
    expect(rows[1]?.textContent).not.toContain("HEAD ->");
    expect(rows[1]?.getAttribute("aria-selected")).toBe("true");
    expect(rows[2]?.textContent).not.toContain("tag: removed");
    expect(h.retainedInputs).toHaveLength(1);
    expect(firstPageReads()).toHaveLength(2);
    // The refs snapshot catching up to the signal read's generation is the
    // same change: no second first-page or retained read.
    await renderHistory(2, 2);
    expect(firstPageReads()).toHaveLength(2);
    expect(h.retainedInputs).toHaveLength(1);
  });

  it("refreshes after an in-app operation advances the repository generation without a signal change", async () => {
    // A degraded watcher reports no signal change for History's own
    // operations; the refs refresh after the operation still advances the
    // repository generation.
    const tip = { ...commit(40), decorations: ["HEAD -> main"] };
    h.commitPage = page(2, [tip, commit(39)]);
    await renderHistory(2, 7);
    expect(firstPageReads()).toHaveLength(1);

    await renderHistory(3, 7);
    expect(firstPageReads()).toHaveLength(2);
    // The new read returns the revert.
    const revert = { ...commit(41), decorations: ["HEAD -> main"] };
    h.commitPage = page(3, [revert, { ...tip, decorations: [] }, commit(39)]);
    await renderHistory(3, 7);
    expect(firstPageReads()).toHaveLength(2);
    expect(renderedShas()).toEqual([revert.sha, tip.sha, commit(39).sha]);
    expect(container.textContent).toContain("3 commits loaded");

    await renderHistory(3, 7);
    expect(firstPageReads()).toHaveLength(2);
  });

  it("labels the first load, then keeps the commits beside a refresh label", async () => {
    h.firstPagePending = true;
    await renderHistory(null, null, true);
    expectLoadingModel(container, ["Loading commit history…"]);
    h.commitPage = page(4, [commit(50)]);
    h.firstPagePending = false;
    await renderHistory(4, 1);
    expect(container.querySelector('[role="status"]')).toBeNull();
    h.firstPagePending = true;
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Refresh history"]')?.click(),
    );
    expect(h.refreshCommits).toHaveBeenCalledOnce();
    await renderHistory(4, 1);
    expect(renderedShas()).toEqual([commit(50).sha]);
    expectLoadingModel(container, ["Refreshing history…"]);
  });

  it("keeps a settled empty history on screen while Refresh rereads it", async () => {
    h.commitPage = page(4, []);
    await renderHistory(4, 1);
    expect(container.textContent).toContain("This repository has no commits yet.");
    h.firstPagePending = true;
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Refresh history"]')?.click(),
    );
    await renderHistory(4, 1);
    expect(container.textContent).toContain("This repository has no commits yet.");
    expect(container.querySelector('[aria-label="Refresh history"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Loading commit history…");
    expectLoadingModel(container, ["Refreshing history…"]);
  });

  it("waits for an in-flight first-page read instead of starting another", async () => {
    h.commitPage = page(4, [commit(50)]);
    await renderHistory(4, 1);
    h.firstPageWaiting = true;
    await renderHistory(4, 2);
    expect(firstPageReads()).toHaveLength(2);
    // The signal read is still in flight when the refs snapshot advances.
    await renderHistory(5, 2);
    expect(firstPageReads()).toHaveLength(2);
    // It returns that generation, so the advance needs no read of its own.
    h.commitPage = page(5, [commit(51), commit(50)]);
    h.firstPageWaiting = false;
    await renderHistory(5, 2);
    expect(firstPageReads()).toHaveLength(2);
    expect(renderedShas()).toEqual([commit(51).sha, commit(50).sha]);
  });

  it("reads again once an in-flight read returns behind the repository generation", async () => {
    h.commitPage = page(4, [commit(60)]);
    await renderHistory(4, 1);
    h.firstPageWaiting = true;
    await renderHistory(4, 2);
    await renderHistory(5, 2);
    expect(firstPageReads()).toHaveLength(2);
    // The in-flight read observed the repository before the operation landed.
    h.firstPageWaiting = false;
    await renderHistory(5, 2);
    expect(firstPageReads()).toHaveLength(3);
    // One read per repository generation, even if it answers behind again.
    await renderHistory(5, 2);
    expect(firstPageReads()).toHaveLength(3);
  });

  it("treats the watcher echo of a repository-triggered read as the same change", async () => {
    h.commitPage = page(1, [commit(70)]);
    await renderHistory(1, 10);
    expect(firstPageReads()).toHaveLength(1);
    // The refs refresh after an in-app operation arrives before the watcher's
    // signal for that same operation.
    await renderHistory(2, 10);
    expect(firstPageReads()).toHaveLength(2);
    h.commitPage = page(2, [commit(71), commit(70)]);
    await renderHistory(2, 10);
    await renderHistory(2, 11);
    expect(firstPageReads()).toHaveLength(2);
    // A later signal is a new change and reads immediately.
    await renderHistory(2, 12);
    expect(firstPageReads()).toHaveLength(3);
  });

  it("refreshes retained server decorations when a signal changes without a page generation change", async () => {
    const old = {
      ...commit(15),
      decorations: ["HEAD -> main", "tag: v1", "origin/main", "origin/HEAD", "feature"],
    };
    h.commitPage = {
      generation: 1,
      pinnedTips: [old.sha],
      commits: [old],
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };
    await renderHistory(1, 10);
    h.commitPage = {
      ...h.commitPage,
      commits: [
        {
          ...old,
          decorations: ["HEAD -> main", "tag: v2", "origin/main", "origin/HEAD", "renamed"],
        },
      ],
    };
    await renderHistory(1, 11);
    const data = h.listProps?.data as ReadonlyArray<GitManagerCommitEntry>;
    expect(data[0]?.decorations).toEqual([
      "HEAD -> main",
      "tag: v2",
      "origin/main",
      "origin/HEAD",
      "renamed",
    ]);
    expect(h.retainedInputs).toEqual([]); // No duplicate pinned offset-zero read.
    expect(firstPageReads()).toHaveLength(2);
    expect(h.refreshCommits).not.toHaveBeenCalled();
  });

  it("makes one first-page read when History mounts before refs and the signal load", async () => {
    const tip = commit(20);
    h.commitPage = page(3, [tip, commit(19)]);

    await renderHistory(null, null, true);
    expect(firstPageReads()).toHaveLength(0);
    expect(container.textContent).toContain("Loading commit history…");
    await renderHistory(3, null, true);
    expect(firstPageReads()).toHaveLength(0);
    await renderHistory(3, 9);
    expect(firstPageReads()).toHaveLength(1);
    expect(container.textContent).toContain("Commit 20");
    await renderHistory(3, 9);
    expect(firstPageReads()).toHaveLength(1);
  });

  it("does not read again for the server's first signature after generation 0", async () => {
    // A repository's first subscriber sees generation 0 until the server
    // computes its baseline signature; that bump is not a repository change.
    h.commitPage = page(3, [commit(21), commit(20)]);
    await renderHistory(null, null, true);
    await renderHistory(3, 0);
    expect(firstPageReads()).toHaveLength(1);
    await renderHistory(3, 1);
    expect(firstPageReads()).toHaveLength(1);
    // A real change hidden in that bump still arrives through the refs the
    // panel re-reads on every signal change.
    await renderHistory(4, 1);
    expect(firstPageReads()).toHaveLength(2);
    await renderHistory(4, 2);
    await renderHistory(4, 3);
    expect(firstPageReads()).toHaveLength(3);
  });

  it("reads without waiting when the environment has no signal", async () => {
    const tip = commit(20);
    h.commitPage = page(1, [tip, commit(19), commit(18), commit(17)]);

    await renderHistory(null);
    expect(firstPageReads()).toHaveLength(1);
    await renderHistory(2);
    expect(firstPageReads()).toHaveLength(2);
    expect(container.textContent).toContain("Commit 20");
  });

  it("refreshes once per newer generation and splices the new tip without losing rows", async () => {
    const commits = [commit(23), commit(22), commit(21)];
    h.commitPage = {
      generation: 4,
      pinnedTips: [commits[0]!.sha],
      commits,
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };

    await renderHistory(4);
    expect(h.refreshCommits).not.toHaveBeenCalled();
    expect(firstPageReads()).toHaveLength(1);

    await renderHistory(5);
    expect(firstPageReads()).toHaveLength(2);
    await renderHistory(5);
    expect(firstPageReads()).toHaveLength(2);

    const newTip = commit(24);
    h.commitPage = {
      generation: 5,
      pinnedTips: [newTip.sha],
      commits: [newTip, ...commits],
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };
    await renderHistory(5);

    expect(firstPageReads()).toHaveLength(2);
    expect(renderedShas()).toEqual([newTip.sha, ...commits.map((entry) => entry.sha)]);

    await renderHistory(5);
    expect(firstPageReads()).toHaveLength(2);
  });

  it("does not read when the repository generation goes backwards without a signal", async () => {
    const commits = [commit(26), commit(25)];
    h.commitPage = page(5, commits);
    await renderHistory(5);
    expect(firstPageReads()).toHaveLength(1);

    await renderHistory(3);
    expect(firstPageReads()).toHaveLength(1);
    await renderHistory(5);
    expect(firstPageReads()).toHaveLength(1);
    expect(renderedShas()).toEqual(commits.map((entry) => entry.sha));
  });

  it("shows the committed tip after remount without an explicit refresh click", async () => {
    // History was loaded at generation 1, the user committed from Changes while
    // History was unmounted, and the panel's refs snapshot now reports 2.
    const preCommit = [{ ...commit(31), decorations: ["HEAD -> main"] }, commit(30)];
    h.commitPage = {
      generation: 1,
      pinnedTips: [preCommit[0]!.sha],
      commits: preCommit,
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };
    // The first-page atom has zero idle TTL and reads the current server page.
    {
      const committed = { ...commit(32), decorations: ["HEAD -> main"] };
      h.commitPage = {
        generation: 2,
        pinnedTips: [committed.sha],
        commits: [committed, ...preCommit.map((entry) => ({ ...entry, decorations: [] }))],
        nextOffset: null,
        exhausted: true,
        degradedToAllPaging: false,
      };
    }

    await renderHistory(2);
    expect(firstPageReads()).toHaveLength(1);
    await renderHistory(2);

    expect(renderedShas()).toEqual([commit(32).sha, ...preCommit.map((entry) => entry.sha)]);
    expect(container.textContent).toContain("3 commits loaded");
    const decoratedRows = [
      ...container.querySelectorAll<HTMLButtonElement>("button[data-commit-sha]"),
    ];
    expect(decoratedRows.filter((row) => row.textContent?.includes("HEAD -> main"))).toHaveLength(
      1,
    );
    expect(decoratedRows[0]?.textContent).toContain("HEAD -> main");
    expect(firstPageReads()).toHaveLength(1);
  });

  it("ignores a stale first page that resolves behind the loaded generation", async () => {
    const newTip = commit(44);
    const older = [commit(43), commit(42)];
    h.commitPage = {
      generation: 6,
      pinnedTips: [newTip.sha],
      commits: [newTip, ...older],
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };
    await renderHistory(6);
    expect(container.textContent).toContain("3 commits loaded");

    // An older in-flight read completing late must not restore pre-commit history
    // or trigger another refresh cycle.
    h.commitPage = {
      generation: 5,
      pinnedTips: [older[0]!.sha],
      commits: older,
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };
    await renderHistory(6);

    expect(renderedShas()).toEqual([newTip.sha, ...older.map((entry) => entry.sha)]);
    expect(container.textContent).toContain("3 commits loaded");
    expect(h.refreshCommits).not.toHaveBeenCalled();
    expect(firstPageReads()).toHaveLength(1);
  });

  /** Loads a page, then a signal read whose first page misses the old rows, capturing a retained batch. */
  async function loadWithRetainedBatch() {
    const oldTip = { ...commit(90), decorations: ["HEAD -> main"] };
    const older = commit(89);
    h.commitPage = page(1, [oldTip, older]);
    await renderHistory(1, 1);
    const newTip = { ...commit(91), decorations: ["HEAD -> main"] };
    h.commitPage = page(2, [newTip]);
    h.retainedPages = [{ ...page(2, [{ ...oldTip, decorations: [] }, older]) }];
    await renderHistory(2, 2);
    expect(h.retainedInputs).toHaveLength(1);
  }

  function retryButton(): HTMLButtonElement | undefined {
    return [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
      button.textContent?.startsWith("Retry"),
    );
  }

  it("explains a failed background refresh, shows the retry in progress, and clears on success", async () => {
    h.commitPage = page(1, [commit(80)]);
    await renderHistory(1, 1);
    h.firstPageError = "The environment request failed.";
    await renderHistory(1, 1);
    expect(container.textContent).toContain(
      "Couldn’t refresh history: The environment request failed. Your loaded commits are still available.",
    );
    expect(retryButton()?.textContent).toBe("Retry");
    expect(retryButton()?.getAttribute("aria-disabled")).toBeNull();
    await act(async () => retryButton()?.click());
    expect(h.refreshCommits).toHaveBeenCalledOnce();

    h.firstPageWaiting = true;
    await renderHistory(1, 1);
    expect(retryButton()?.textContent).toBe("Retrying…");
    expect(retryButton()?.getAttribute("aria-disabled")).toBe("true");
    expect(container.textContent).toContain("Commit 80");

    h.firstPageWaiting = false;
    h.firstPageError = null;
    await renderHistory(1, 1);
    expect(container.textContent).not.toContain("Couldn’t refresh history");
    expect(retryButton()).toBeUndefined();
    expect(firstPageReads()).toHaveLength(1);
  });

  it("retries a failed retained batch with its cause and progress", async () => {
    await loadWithRetainedBatch();
    h.retainedError = "Git returned malformed commit history.";
    await renderHistory(2, 2);
    expect(container.textContent).toContain(
      "Couldn’t refresh history: Git returned malformed commit history. Your loaded commits are still available.",
    );
    await act(async () => retryButton()?.click());
    expect(h.retryRetained).toHaveBeenCalledOnce();
    expect(h.refreshCommits).not.toHaveBeenCalled();
    h.retainedWaiting = true;
    await renderHistory(2, 2);
    expect(retryButton()?.textContent).toBe("Retrying…");
    h.retainedWaiting = false;
    h.retainedError = null;
    await renderHistory(2, 2);
    expect(retryButton()).toBeUndefined();
  });

  it("keeps the refresh line while the retained pages reread after the first page settled", async () => {
    await loadWithRetainedBatch();
    h.retainedWaiting = true;
    await renderHistory(2, 2);
    expectLoadingModel(container, ["Refreshing history…"]);
    h.retainedWaiting = false;
    await renderHistory(2, 2);
    expect(container.querySelector('[role="status"]')).toBeNull();
  });

  it("ends a cause without final punctuation before the banner's next sentence", async () => {
    h.commitPage = page(1, [commit(80)]);
    await renderHistory(1, 1);
    h.firstPageError = "connection reset by peer";
    await renderHistory(1, 1);
    expect(container.textContent).toContain(
      "Couldn’t refresh history: connection reset by peer. Your loaded commits are still available.",
    );
  });

  it("retries a failed first page ahead of a failed retained batch", async () => {
    await loadWithRetainedBatch();
    h.retainedError = "Git returned malformed commit history.";
    h.firstPageError = "The environment request failed.";
    await renderHistory(2, 2);
    expect(container.textContent).toContain(
      "Couldn’t refresh history: The environment request failed.",
    );
    await act(async () => retryButton()?.click());
    expect(h.refreshCommits).toHaveBeenCalledOnce();
    expect(h.retryRetained).not.toHaveBeenCalled();
  });

  it("names the cause when history cannot load at all", async () => {
    h.firstPageError = "Git returned malformed commit history.";
    await renderHistory(1);
    expect(container.textContent).toContain(
      "Couldn’t load history: Git returned malformed commit history.",
    );
    const retry = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Retry",
    );
    expect(retry).toBeDefined();
    await act(async () => retry?.click());
    expect(h.refreshCommits).toHaveBeenCalledOnce();
  });

  it("requests history only for the scoped repository", async () => {
    const getCommits = vi.mocked(
      (await import("../../../state/gitManager")).gitManagerEnvironment.getHistoryFirstPage,
    );
    getCommits.mockClear();
    h.commitPage = {
      generation: 1,
      pinnedTips: [],
      commits: [],
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };

    await act(async () =>
      root?.render(
        <GitManagerHistoryView
          branchSyncDisabledReason={null}
          blockedReasons={[]}
          repositoryGeneration={1}
          signalGeneration={null}
          signalPending={false}
          projectRef={{ environmentId: "environment-1", projectId: "project-a" } as never}
          rewriteDisabledReason={null}
          scope={{ environmentId: "environment-1" as never, cwd: "/repositories/a" }}
          tagDisabledReason={null}
          onAction={vi.fn()}
        />,
      ),
    );

    const requestedTargets = getCommits.mock.calls.map(
      (call) => call[0] as { environmentId: string; input: { cwd: string } },
    );
    expect(requestedTargets.length).toBeGreaterThan(0);
    for (const target of requestedTargets) {
      expect(target.environmentId).toBe("environment-1");
      expect(target.input.cwd).toBe("/repositories/a");
    }
  });
});

describe("GitManagerHistoryView paging", () => {
  const pagingProjectRef = {
    environmentId: "environment-1",
    projectId: "project-paging",
  } as unknown as ScopedProjectRef;

  afterEach(() => {
    useGitManagerStore.getState().setLoadedPageCursors(pagingProjectRef, []);
    useGitManagerStore.getState().setLoadedPageCount(pagingProjectRef, 0);
  });

  function historyPage(
    commits: ReadonlyArray<GitManagerCommitEntry>,
    nextOffset: number | null,
  ): GitManagerCommitPage {
    return {
      generation: 1,
      pinnedTips: [commit(1).sha],
      commits,
      nextOffset,
      exhausted: nextOffset === null,
      degradedToAllPaging: false,
    };
  }

  function renderPagedHistory() {
    return act(async () =>
      root?.render(
        <GitManagerHistoryView
          branchSyncDisabledReason={null}
          blockedReasons={[]}
          repositoryGeneration={null}
          signalGeneration={null}
          signalPending={false}
          projectRef={pagingProjectRef}
          rewriteDisabledReason={null}
          scope={{ environmentId: "environment-1" as never, cwd: "/opaque/repository" }}
          tagDisabledReason={null}
          onAction={vi.fn()}
        />,
      ),
    );
  }

  function reachListEnd() {
    const onViewableItemsChanged = h.listProps?.onViewableItemsChanged as
      | ((info: { end: number }) => void)
      | undefined;
    const rows = (h.listProps?.data as ReadonlyArray<GitManagerCommitEntry> | undefined) ?? [];
    return act(async () => onViewableItemsChanged?.({ end: rows.length - 1 }));
  }

  function loadedCursors() {
    return useGitManagerStore.getState().selectViewState(pagingProjectRef).loadedPageCursors;
  }

  it("attempts a persisted next page that keeps failing once and asks again only when the user does", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_000);
    h.commitPage = historyPage([commit(1), commit(2), commit(3)], 3);
    // Each request's failure stays cached. A later request succeeds, so a
    // re-request loop shows up as extra requests instead of hanging the test,
    // and a render loop that never settles fails fast.
    let reads = 0;
    h.nextPageResult = ({ attempt }) => {
      reads += 1;
      if (reads > 200) throw new Error("History kept re-rendering the failed page.");
      return attempt <= 5
        ? { data: null, error: "The next page could not load." }
        : { data: historyPage([commit(4)], null), error: null };
    };
    useGitManagerStore.getState().setLoadedPageCursors(pagingProjectRef, [0, 3]);

    await renderPagedHistory();

    expect(h.nextPageRequests).toEqual([3]);
    expect(container.textContent).toContain("The next page could not load.");
    expect(container.textContent).not.toContain("Loading more commits…");

    await renderPagedHistory();
    expect(h.nextPageRequests).toEqual([3]);
    expect(h.retryNextPage).not.toHaveBeenCalled();

    await reachListEnd();
    expect(h.retryNextPage).toHaveBeenCalledOnce();
    expect(h.nextPageRequests).toEqual([3]);
  });

  it("clears a failed page's error when the user refreshes history", async () => {
    h.commitPage = historyPage([commit(1), commit(2), commit(3)], 3);
    h.nextPageResult = () => ({ data: null, error: "The next page could not load." });
    useGitManagerStore.getState().setLoadedPageCursors(pagingProjectRef, [0, 3]);

    await renderPagedHistory();
    expect(container.textContent).toContain("The next page could not load.");

    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Refresh history"]')?.click(),
    );

    expect(h.refreshCommits).toHaveBeenCalledOnce();
    // The read is still out: the loaded pages and their cursors stay until it succeeds.
    h.firstPagePending = true;
    await renderPagedHistory();
    expect(container.textContent).toContain("The next page could not load.");
    expect(loadedCursors()).toEqual([0, 3]);
    h.firstPagePending = false;
    h.commitPage = historyPage([commit(1), commit(2), commit(3)], 3);
    await renderPagedHistory();
    expect(container.textContent).not.toContain("The next page could not load.");
    expect(container.textContent).toContain("3 commits loaded");
    expect(h.nextPageRequests).toEqual([3]);
    expect(loadedCursors()).toEqual([0]);
  });

  it("loads persisted pages one after another and keeps their cursors", async () => {
    h.commitPage = historyPage([commit(1), commit(2), commit(3)], 3);
    const second = historyPage([commit(4), commit(5), commit(6)], 6);
    const third = historyPage([commit(7)], null);
    h.nextPageResult = ({ offset }) => ({
      data: offset === 3 ? second : offset === 6 ? third : null,
      error: null,
    });
    useGitManagerStore.getState().setLoadedPageCursors(pagingProjectRef, [0, 3, 6]);

    await renderPagedHistory();

    expect(h.nextPageRequests).toEqual([3, 6]);
    // The commit detail shows changedFilesOmitted, so every page asks for a fitted first commit.
    expect(h.nextPageFitFlags).toEqual([true, true]);
    expect(container.textContent).toContain("7 commits loaded");
    expect(container.textContent).not.toContain("Loading more commits…");
    expect(loadedCursors()).toEqual([0, 3, 6]);
  });

  it("loads the next page when the user reaches the end and records its cursor", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_000);
    h.commitPage = historyPage([commit(1), commit(2), commit(3)], 3);
    let resolved = false;
    h.nextPageResult = () => ({
      data: resolved ? historyPage([commit(4)], null) : null,
      error: null,
    });

    await renderPagedHistory();
    expect(h.nextPageRequests).toEqual([]);

    await reachListEnd();
    expect(h.nextPageRequests).toEqual([3]);
    expect(container.textContent).toContain("Loading more commits…");

    resolved = true;
    await renderPagedHistory();
    expect(container.textContent).toContain("4 commits loaded");
    expect(container.textContent).not.toContain("Loading more commits…");
    expect(loadedCursors()).toEqual([0, 3]);
  });

  it("re-reads history from the first page when a next page's pinned tips no longer resolve", async () => {
    h.commitPage = historyPage([commit(1), commit(2), commit(3)], 3);
    h.nextPageResult = () => ({
      data: null,
      error: "The pinned history tips no longer resolve.",
      failure: new GitManagerOperationError({
        operation: "history",
        code: "history-tips-unresolvable",
        message: "The pinned history tips no longer resolve.",
        blocked: null,
      }),
    });
    useGitManagerStore.getState().setLoadedPageCursors(pagingProjectRef, [0, 3]);

    await renderPagedHistory();

    expect(h.nextPageRequests).toEqual([3]);
    expect(h.revalidateFirstPage).toHaveBeenCalledOnce();
    expect(container.textContent).toContain("3 commits loaded");
    expect(container.textContent).not.toContain("no longer resolve");
    expect(loadedCursors()).toEqual([0]);
  });
});

describe("GitManagerHistoryView lane graph, scopes, search, and drag guards", () => {
  const scopeProjectRef = {
    environmentId: "environment-1",
    projectId: "project-scope",
  } as unknown as ScopedProjectRef;

  afterEach(() => {
    const store = useGitManagerStore.getState();
    store.setLoadedPageCursors(scopeProjectRef, []);
    store.setLoadedPageCount(scopeProjectRef, 0);
    store.setSelectedCommit(scopeProjectRef, null);
    store.setSelectedFile(scopeProjectRef, null);
    store.setMultiCommitSelection(scopeProjectRef, []);
    store.setScrollAnchor(scopeProjectRef, null);
  });

  function makeRefs(overrides: Partial<GitManagerRefsSnapshot> = {}): GitManagerRefsSnapshot {
    const mainTip = commit(10).sha;
    const upstreamTip = commit(11).sha;
    const featureTip = commit(12).sha;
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
          tipSha: mainTip,
          upstream: "origin/main",
          ahead: 1,
          behind: 0,
          current: true,
          isDefault: true,
          worktreePath: "/opaque/repository",
          blocked: [],
        },
        {
          name: "feature",
          tipSha: featureTip,
          upstream: null,
          ahead: 0,
          behind: 0,
          current: false,
          isDefault: false,
          worktreePath: null,
          blocked: [],
        },
      ],
      remoteBranches: [
        {
          name: "origin/main",
          tipSha: upstreamTip,
          upstream: null,
          ahead: 0,
          behind: 0,
          current: false,
          isDefault: false,
          worktreePath: null,
          blocked: [],
        },
      ],
      tags: [],
      worktrees: [],
      inProgressOperation: null,
      conflictedPaths: [],
      ...overrides,
    };
  }

  it("renders two SVG lanes with theme variables and all ref pills on the same commit row", async () => {
    const merge: GitManagerCommitEntry = {
      ...commit(20),
      parents: [commit(19).sha, commit(18).sha],
      decorations: ["HEAD -> main", "tag: v1.0", "origin/main", "feature"],
    };
    const mainCommit: GitManagerCommitEntry = {
      ...commit(19),
      parents: [commit(17).sha],
      decorations: [],
    };
    const featureCommit: GitManagerCommitEntry = {
      ...commit(18),
      parents: [commit(17).sha],
      decorations: ["feature"],
    };
    const baseCommit: GitManagerCommitEntry = {
      ...commit(17),
      parents: [],
      decorations: ["tag: base"],
    };

    h.commitPage = {
      generation: 1,
      pinnedTips: [merge.sha],
      commits: [merge, mainCommit, featureCommit, baseCommit],
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };

    await act(async () =>
      root?.render(
        <GitManagerHistoryView
          branchSyncDisabledReason={null}
          blockedReasons={[]}
          commitSearchDisabledReason={null}
          refsSnapshot={makeRefs()}
          repositoryGeneration={null}
          signalGeneration={null}
          signalPending={false}
          projectRef={scopeProjectRef}
          rewriteDisabledReason={null}
          scope={{ environmentId: "environment-1" as never, cwd: "/opaque/repository" }}
          tagDisabledReason={null}
          onAction={vi.fn()}
        />,
      ),
    );

    const mergeRow = container.querySelector(`button[data-commit-sha="${merge.sha}"]`);
    expect(mergeRow).not.toBeNull();
    expect(mergeRow?.textContent).toContain("HEAD -> main");
    expect(mergeRow?.textContent).toContain("tag: v1.0");
    expect(mergeRow?.textContent).toContain("origin/main");
    expect(mergeRow?.textContent).toContain("feature");

    const lanes = [...container.querySelectorAll("[data-commit-lane]")].map((node) =>
      node.getAttribute("data-commit-lane"),
    );
    expect(lanes).toEqual(["0", "0", "1", "0"]);
    expect(container.innerHTML).toContain("var(--git-lane-1)");
    expect(container.innerHTML).toContain("var(--git-lane-2)");
    expect(textSizesBelowTextXs(container.innerHTML)).toEqual([]);
  });

  it("wires This branch, HEAD, and All branches scopes through first/next/retained pinnedTips and ignores delayed stale responses", async () => {
    const mainTip = commit(10).sha;
    const upstreamTip = commit(11).sha;
    const refs = makeRefs();

    let deliverBranch = true;
    const branchCommits = [commit(10), commit(11), commit(1)];
    const headCommits = [commit(10), commit(1)];
    const allCommits = [commit(12), commit(10), commit(11), commit(1)];
    const branchPage: GitManagerCommitPage = {
      generation: 1,
      pinnedTips: [mainTip, upstreamTip],
      commits: branchCommits,
      nextOffset: 3,
      exhausted: false,
      degradedToAllPaging: false,
    };
    const headPage: GitManagerCommitPage = {
      generation: 1,
      pinnedTips: [mainTip],
      commits: headCommits,
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };
    const allPage: GitManagerCommitPage = {
      generation: 1,
      pinnedTips: [commit(12).sha, mainTip, upstreamTip],
      commits: allCommits,
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };

    h.firstPageResolver = ({ historyScope }) => {
      if (historyScope === "branch") {
        return deliverBranch ? branchPage : null;
      }
      if (historyScope === "head") {
        return headPage;
      }
      return allPage;
    };

    const renderScoped = () =>
      act(async () =>
        root?.render(
          <GitManagerHistoryView
            branchSyncDisabledReason={null}
            blockedReasons={[]}
            commitSearchDisabledReason={null}
            refsSnapshot={refs}
            repositoryGeneration={null}
            signalGeneration={null}
            signalPending={false}
            projectRef={scopeProjectRef}
            rewriteDisabledReason={null}
            scope={{ environmentId: "environment-1" as never, cwd: "/opaque/repository" }}
            tagDisabledReason={null}
            onAction={vi.fn()}
          />,
        ),
      );

    await renderScoped();

    expect(h.firstPageInputs.at(-1)?.input.historyScope).toBe("branch");
    expect(h.firstPageInputs.at(-1)?.input.pinnedTips).toEqual([mainTip, upstreamTip]);

    // Reach end on This branch to verify next-page pinnedTips carry both tips.
    const onViewableItemsChanged = h.listProps?.onViewableItemsChanged as
      | ((info: { end: number }) => void)
      | undefined;
    await act(async () => onViewableItemsChanged?.({ end: 2 }));
    expect(h.nextPageInputs.at(-1)?.input.pinnedTips).toEqual([mainTip, upstreamTip]);

    // Switch to HEAD scope -> passes only HEAD tip SHA.
    const headBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === "HEAD",
    );
    expect(headBtn).toBeDefined();
    await act(async () => headBtn?.click());
    expect(h.firstPageInputs.at(-1)?.input.historyScope).toBe("head");
    expect(h.firstPageInputs.at(-1)?.input.pinnedTips).toEqual([mainTip]);
    expect(container.textContent).toContain("2 commits loaded");

    // Switch to All branches -> omits pinnedTips.
    const allBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === "All branches",
    );
    expect(allBtn).toBeDefined();
    await act(async () => allBtn?.click());
    expect(h.firstPageInputs.at(-1)?.input.historyScope).toBe("all");
    expect(h.firstPageInputs.at(-1)?.input.pinnedTips).toBeUndefined();
    expect(container.textContent).toContain("4 commits loaded");

    // Delayed response from an earlier scope must never overwrite active scope commits.
    deliverBranch = true;
    await renderScoped();
    expect(container.textContent).toContain("4 commits loaded");
    expect(container.querySelector(`button[data-commit-sha="${commit(12).sha}"]`)).not.toBeNull();
  });

  it("disables drag-rewrite in All branches, non-HEAD branch scopes, and active search, while enabling it on pure HEAD", async () => {
    const mainTip = commit(10).sha;
    const upstreamTip = commit(11).sha;
    // Behind > 0 means This branch includes non-HEAD upstream commits.
    const divergedRefs = makeRefs({
      localBranches: [
        {
          name: "main",
          tipSha: mainTip,
          upstream: "origin/main",
          ahead: 1,
          behind: 1,
          current: true,
          isDefault: true,
          worktreePath: "/opaque/repository",
          blocked: [],
        },
      ],
    });

    h.commitPage = {
      generation: 1,
      pinnedTips: [mainTip, upstreamTip],
      commits: [commit(10), commit(11)],
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };

    await act(async () =>
      root?.render(
        <GitManagerHistoryView
          branchSyncDisabledReason={null}
          blockedReasons={[]}
          commitSearchDisabledReason={null}
          refsSnapshot={divergedRefs}
          repositoryGeneration={null}
          signalGeneration={null}
          signalPending={false}
          projectRef={scopeProjectRef}
          rewriteDisabledReason={null}
          scope={{ environmentId: "environment-1" as never, cwd: "/opaque/repository" }}
          tagDisabledReason={null}
          onAction={vi.fn()}
        />,
      ),
    );

    // This branch with behind > 0 disables drag-rewrite.
    expect(h.dndProps?.onCommitDrop).toBeUndefined();
    expect(container.querySelector("[data-commit-drag-source]")).toBeNull();

    // Switching to HEAD enables drag-rewrite.
    const headBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === "HEAD",
    );
    await act(async () => headBtn?.click());
    expect(h.dndProps?.onCommitDrop).toBeTypeOf("function");
    expect(container.querySelector("[data-commit-drag-source]")).not.toBeNull();

    // Switching to All branches disables drag-rewrite.
    const allBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === "All branches",
    );
    await act(async () => allBtn?.click());
    expect(h.dndProps?.onCommitDrop).toBeUndefined();
    expect(container.querySelector("[data-commit-drag-source]")).toBeNull();
  });

  it("uses gitManager.searchCommits in flat mode without lanes or drag-rewrite and degrades cleanly without capability", async () => {
    const refs = makeRefs();
    const searchMatch = commit(30);
    h.commitPage = {
      generation: 1,
      pinnedTips: [commit(10).sha],
      commits: [commit(10)],
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };
    h.searchResult = {
      commits: [searchMatch],
      nextCursor: null,
      exhausted: true,
    };

    const renderWithCapability = (disabledReason: string | null) =>
      act(async () =>
        root?.render(
          <GitManagerHistoryView
            branchSyncDisabledReason={null}
            blockedReasons={[]}
            commitSearchDisabledReason={disabledReason}
            refsSnapshot={refs}
            repositoryGeneration={null}
            signalGeneration={null}
            signalPending={false}
            projectRef={scopeProjectRef}
            rewriteDisabledReason={null}
            scope={{ environmentId: "environment-1" as never, cwd: "/opaque/repository" }}
            tagDisabledReason={null}
            onAction={vi.fn()}
          />,
        ),
      );

    // Without capability: search input is disabled with explanation while scopes & HEAD drag work.
    await renderWithCapability("Requires a newer BiBCode server");
    const disabledInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Search commits"]',
    );
    expect(disabledInput?.disabled).toBe(true);
    expect(container.textContent).toContain("Requires a newer BiBCode server");
    expect(h.searchInputs).toHaveLength(0);
    expect(h.dndProps?.onCommitDrop).toBeTypeOf("function");

    // With capability: submitting search calls searchCommits, suppresses lane graphics, disables drag.
    await renderWithCapability(null);
    const searchInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Search commits"]',
    );
    expect(searchInput?.disabled).toBe(false);
    const form = searchInput?.closest("form");
    expect(form).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(searchInput, "needle");
      searchInput?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(h.searchInputs.at(-1)?.input).toMatchObject({
      cwd: "/opaque/repository",
      query: "needle",
      pinnedTips: [commit(10).sha, commit(11).sha],
    });
    expect(container.querySelector(`button[data-commit-sha="${searchMatch.sha}"]`)).not.toBeNull();
    expect(container.querySelector("[data-commit-lane]")).toBeNull();
    expect(h.dndProps?.onCommitDrop).toBeUndefined();
    expect(textSizesBelowTextXs(container.innerHTML)).toEqual([]);
  });

  it("resets HEAD rows, offsets, and pinnedTips when switching to a diverged branch in the same worktree", async () => {
    const branchATip = commit(10).sha;
    const branchACommits = [commit(10), commit(9)];
    const branchAPageTwo = [commit(8)];
    const branchBTip = commit(20).sha;
    const branchBCommits = [commit(20), commit(19)];
    const branchBPageTwo = [commit(18)];

    const branchARefs = makeRefs({
      generation: 1,
      headRef: "branch-a",
      localBranches: [
        {
          name: "branch-a",
          tipSha: branchATip,
          upstream: null,
          ahead: 0,
          behind: 0,
          current: true,
          isDefault: false,
          worktreePath: "/opaque/repository",
          blocked: [],
        },
      ],
      remoteBranches: [],
    });
    const branchBRefs = makeRefs({
      generation: 2,
      headRef: "branch-b",
      localBranches: [
        {
          name: "branch-b",
          tipSha: branchBTip,
          upstream: null,
          ahead: 0,
          behind: 0,
          current: true,
          isDefault: false,
          worktreePath: "/opaque/repository",
          blocked: [],
        },
      ],
      remoteBranches: [],
    });

    const branchAPageOne: GitManagerCommitPage = {
      generation: 1,
      pinnedTips: [branchATip],
      commits: branchACommits,
      nextOffset: 2,
      exhausted: false,
      degradedToAllPaging: false,
    };
    const branchBPageOne: GitManagerCommitPage = {
      generation: 2,
      pinnedTips: [branchBTip],
      commits: branchBCommits,
      nextOffset: 2,
      exhausted: false,
      degradedToAllPaging: false,
    };
    const branchAPageTwoResult: NextPageResult = {
      data: {
        generation: 1,
        pinnedTips: [branchATip],
        commits: branchAPageTwo,
        nextOffset: null,
        exhausted: true,
        degradedToAllPaging: false,
      },
      error: null,
    };
    const branchBPageTwoResult: NextPageResult = {
      data: {
        generation: 2,
        pinnedTips: [branchBTip],
        commits: branchBPageTwo,
        nextOffset: null,
        exhausted: true,
        degradedToAllPaging: false,
      },
      error: null,
    };

    h.firstPageResolver = ({ pinnedTips }) => {
      if (pinnedTips?.[0] === branchATip) return branchAPageOne;
      if (pinnedTips?.[0] === branchBTip) return branchBPageOne;
      return null;
    };
    let deliverNextPage = true;
    h.nextPageResult = ({ offset }) => {
      if (!deliverNextPage) return PENDING_NEXT_PAGE;
      const activeTip = h.nextPageInputs.at(-1)?.input.pinnedTips?.[0];
      if (activeTip === branchATip && offset === 2) return branchAPageTwoResult;
      if (activeTip === branchBTip && offset === 2) return branchBPageTwoResult;
      return PENDING_NEXT_PAGE;
    };

    const renderBranch = (refs: GitManagerRefsSnapshot, repoGen: number) =>
      act(async () =>
        root?.render(
          <GitManagerHistoryView
            branchSyncDisabledReason={null}
            blockedReasons={[]}
            commitSearchDisabledReason={null}
            refsSnapshot={refs}
            repositoryGeneration={repoGen}
            signalGeneration={null}
            signalPending={false}
            projectRef={scopeProjectRef}
            rewriteDisabledReason={null}
            scope={{ environmentId: "environment-1" as never, cwd: "/opaque/repository" }}
            tagDisabledReason={null}
            onAction={vi.fn()}
          />,
        ),
      );

    await renderBranch(branchARefs, 1);
    const headBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === "HEAD",
    );
    await act(async () => headBtn?.click());
    expect(h.firstPageInputs.at(-1)?.input.pinnedTips).toEqual([branchATip]);

    const reachEnd = () => {
      const onViewableItemsChanged = h.listProps?.onViewableItemsChanged as
        | ((info: { end: number }) => void)
        | undefined;
      const rows = (h.listProps?.data as ReadonlyArray<GitManagerCommitEntry> | undefined) ?? [];
      return act(async () => onViewableItemsChanged?.({ end: rows.length - 1 }));
    };

    vi.spyOn(Date, "now").mockReturnValue(1_000);
    await reachEnd();
    expect(h.nextPageInputs.at(-1)?.input.pinnedTips).toEqual([branchATip]);
    expect(container.textContent).toContain("3 commits loaded");
    expect(
      useGitManagerStore.getState().selectViewState(scopeProjectRef).loadedPageCursors,
    ).toEqual([0, 2]);

    // Switch to diverged branch B in the same worktree while HEAD scope stays active.
    const nextCallsBeforeSwitch = h.nextPageInputs.length;
    deliverNextPage = false;
    await renderBranch(branchBRefs, 2);

    // Branch A rows and offsets must be gone; branch B's first page must not auto-request branch A's offset.
    expect(container.querySelector(`button[data-commit-sha="${branchATip}"]`)).toBeNull();
    expect(container.querySelector(`button[data-commit-sha="${commit(8).sha}"]`)).toBeNull();
    expect(container.querySelector(`button[data-commit-sha="${branchBTip}"]`)).not.toBeNull();
    expect(container.textContent).toContain("2 commits loaded");
    expect(h.nextPageInputs.length).toBe(nextCallsBeforeSwitch);
    expect(
      useGitManagerStore.getState().selectViewState(scopeProjectRef).loadedPageCursors,
    ).toEqual([0]);

    // Loading page 2 on branch B must use branch B's pinnedTips.
    deliverNextPage = true;
    vi.spyOn(Date, "now").mockReturnValue(2_000);
    await reachEnd();
    expect(h.nextPageInputs.at(-1)?.input.pinnedTips).toEqual([branchBTip]);
    expect(container.textContent).toContain("3 commits loaded");
    expect(container.querySelector(`button[data-commit-sha="${commit(18).sha}"]`)).not.toBeNull();
  });

  it("ranges shift-select and cherry-pick strictly over displayed search matches without hidden commits", async () => {
    const commitA = commit(100);
    const commitB = commit(101);
    const commitC = commit(102);
    const refs = makeRefs({
      localBranches: [
        {
          name: "main",
          tipSha: commitA.sha,
          upstream: null,
          ahead: 0,
          behind: 0,
          current: true,
          isDefault: true,
          worktreePath: "/opaque/repository",
          blocked: [],
        },
      ],
      remoteBranches: [],
    });
    h.commitPage = {
      generation: 1,
      pinnedTips: [commitA.sha],
      commits: [commitA, commitB, commitC],
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };
    h.searchResult = {
      commits: [commitA, commitC],
      nextCursor: null,
      exhausted: true,
    };
    h.contextMenuShow.mockResolvedValue("cherry-pick");
    const onAction = vi.fn();

    await act(async () =>
      root?.render(
        <GitManagerHistoryView
          branchSyncDisabledReason={null}
          blockedReasons={[]}
          commitSearchDisabledReason={null}
          refsSnapshot={refs}
          repositoryGeneration={null}
          signalGeneration={null}
          signalPending={false}
          projectRef={scopeProjectRef}
          rewriteDisabledReason={null}
          scope={{ environmentId: "environment-1" as never, cwd: "/opaque/repository" }}
          tagDisabledReason={null}
          onAction={onAction}
        />,
      ),
    );

    // Pre-existing range selection [A, B, C] from unfiltered history must prune hidden B on search.
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(`button[data-commit-sha="${commitA.sha}"]`)
        ?.click(),
    );
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(`button[data-commit-sha="${commitC.sha}"]`)
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true })),
    );
    expect(h.dndProps?.multiCommitSelection).toEqual([commitA.sha, commitB.sha, commitC.sha]);

    const searchInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Search commits"]',
    );
    const form = searchInput?.closest("form");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(searchInput, "match");
      searchInput?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    const rowA = container.querySelector<HTMLButtonElement>(
      `button[data-commit-sha="${commitA.sha}"]`,
    );
    const rowC = container.querySelector<HTMLButtonElement>(
      `button[data-commit-sha="${commitC.sha}"]`,
    );
    expect(container.querySelector(`button[data-commit-sha="${commitB.sha}"]`)).toBeNull();
    expect(h.dndProps?.multiCommitSelection).toEqual([commitA.sha, commitC.sha]);
    expect(rowA).not.toBeNull();
    expect(rowC).not.toBeNull();

    await act(async () => rowA?.click());
    await act(async () =>
      rowC?.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true })),
    );
    expect(h.dndProps?.multiCommitSelection).toEqual([commitA.sha, commitC.sha]);

    await act(async () => {
      rowC?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
      await Promise.resolve();
    });

    const [items] = h.contextMenuShow.mock.calls[0] ?? [];
    expect(items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "cherry-pick", label: "Cherry-Pick 2" }),
      ]),
    );
    expect(onAction).toHaveBeenCalledWith({
      _tag: "cherry-pick",
      shas: [commitA.sha, commitC.sha],
    });
  });

  it("shows empty history with zero all-refs requests on an unborn orphan branch while All branches shows main", async () => {
    const mainTip = commit(10).sha;
    const orphanRefs = makeRefs({
      headRef: "orphan",
      detachedSha: null,
      localBranches: [
        {
          name: "main",
          tipSha: mainTip,
          upstream: null,
          ahead: 0,
          behind: 0,
          current: false,
          isDefault: true,
          worktreePath: null,
          blocked: [],
        },
      ],
      remoteBranches: [],
    });
    const allPage: GitManagerCommitPage = {
      generation: 1,
      pinnedTips: [mainTip],
      commits: [commit(10)],
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };
    const emptyOrphanPage: GitManagerCommitPage = {
      generation: 1,
      pinnedTips: [],
      commits: [commit(10)],
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };
    h.firstPageResolver = ({ historyScope }) =>
      historyScope === "all" ? allPage : emptyOrphanPage;

    await act(async () =>
      root?.render(
        <GitManagerHistoryView
          branchSyncDisabledReason={null}
          blockedReasons={[]}
          commitSearchDisabledReason={null}
          refsSnapshot={orphanRefs}
          repositoryGeneration={1}
          signalGeneration={null}
          signalPending={false}
          projectRef={scopeProjectRef}
          rewriteDisabledReason={null}
          scope={{ environmentId: "environment-1" as never, cwd: "/opaque/repository" }}
          tagDisabledReason={null}
          onAction={vi.fn()}
        />,
      ),
    );

    // This branch on unborn orphan HEAD: empty history, zero getCommits calls, no main commits.
    expect(h.firstPageInputs).toHaveLength(0);
    expect(container.querySelector(`button[data-commit-sha="${mainTip}"]`)).toBeNull();
    expect(container.textContent).toContain("0 commits loaded");
    expect(container.querySelector("[data-commit-drag-source]")).toBeNull();

    // Switching to HEAD on unborn orphan HEAD: still empty and zero getCommits calls.
    const headBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === "HEAD",
    );
    await act(async () => headBtn?.click());
    expect(h.firstPageInputs).toHaveLength(0);
    expect(container.querySelector(`button[data-commit-sha="${mainTip}"]`)).toBeNull();
    expect(container.textContent).toContain("0 commits loaded");

    // Switching to All branches loads main cleanly.
    const allBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === "All branches",
    );
    await act(async () => allBtn?.click());
    expect(h.firstPageInputs).toHaveLength(1);
    expect(h.firstPageInputs[0]?.input.historyScope).toBe("all");
    expect(h.firstPageInputs[0]?.input.pinnedTips).toBeUndefined();
    expect(container.querySelector(`button[data-commit-sha="${mainTip}"]`)).not.toBeNull();
  });

  it("replaces displayed search results and cursor when Refresh is clicked during an active search", async () => {
    const refs = makeRefs();
    const match1 = commit(30);
    const match2 = commit(31);
    h.commitPage = {
      generation: 1,
      pinnedTips: [commit(10).sha],
      commits: [commit(10)],
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };
    const initialSearchResult: GitManagerSearchCommitsResult = {
      commits: [match1],
      nextCursor: "cursor-v1",
      exhausted: false,
    };
    const refreshedSearchResult: GitManagerSearchCommitsResult = {
      commits: [match1, match2],
      nextCursor: "cursor-v2",
      exhausted: false,
    };
    let refreshed = false;
    h.searchResolver = () => (refreshed ? refreshedSearchResult : initialSearchResult);

    const renderView = () =>
      act(async () =>
        root?.render(
          <GitManagerHistoryView
            branchSyncDisabledReason={null}
            blockedReasons={[]}
            commitSearchDisabledReason={null}
            refsSnapshot={refs}
            repositoryGeneration={null}
            signalGeneration={null}
            signalPending={false}
            projectRef={scopeProjectRef}
            rewriteDisabledReason={null}
            scope={{ environmentId: "environment-1" as never, cwd: "/opaque/repository" }}
            tagDisabledReason={null}
            onAction={vi.fn()}
          />,
        ),
      );

    await renderView();
    const searchInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Search commits"]',
    );
    const form = searchInput?.closest("form");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(searchInput, "needle");
      searchInput?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(container.textContent).toContain("1 matching commit");
    expect(container.querySelector(`button[data-commit-sha="${match1.sha}"]`)).not.toBeNull();

    // Update server results and click Refresh; keep old match visible while pending, then replace.
    refreshed = true;
    h.searchPending = true;
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Refresh history"]')?.click(),
    );
    expect(container.querySelector(`button[data-commit-sha="${match1.sha}"]`)).not.toBeNull();

    h.searchPending = false;
    await renderView();
    expect(container.textContent).toContain("2 matching commits");
    expect(container.querySelector(`button[data-commit-sha="${match2.sha}"]`)).not.toBeNull();

    const onViewableItemsChanged = h.listProps?.onViewableItemsChanged as
      | ((info: { end: number }) => void)
      | undefined;
    vi.spyOn(Date, "now").mockReturnValue(2_000);
    await act(async () => onViewableItemsChanged?.({ end: 1 }));
    expect(h.searchInputs.at(-1)?.input.cursor).toBe("cursor-v2");
  });

  it("moves tab stop and active selection to the first search match when prior selection is absent", async () => {
    const commitX = commit(200);
    const commitZ = commit(201);
    const commitY = commit(202);
    const refs = makeRefs({
      localBranches: [
        {
          name: "main",
          tipSha: commitX.sha,
          upstream: null,
          ahead: 0,
          behind: 0,
          current: true,
          isDefault: true,
          worktreePath: "/opaque/repository",
          blocked: [],
        },
      ],
      remoteBranches: [],
    });
    h.commitPage = {
      generation: 1,
      pinnedTips: [commitX.sha],
      commits: [commitX, commitZ],
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };
    h.searchResult = {
      commits: [commitY],
      nextCursor: null,
      exhausted: true,
    };

    await act(async () =>
      root?.render(
        <GitManagerHistoryView
          branchSyncDisabledReason={null}
          blockedReasons={[]}
          commitSearchDisabledReason={null}
          refsSnapshot={refs}
          repositoryGeneration={null}
          signalGeneration={null}
          signalPending={false}
          projectRef={scopeProjectRef}
          rewriteDisabledReason={null}
          scope={{ environmentId: "environment-1" as never, cwd: "/opaque/repository" }}
          tagDisabledReason={null}
          onAction={vi.fn()}
        />,
      ),
    );

    const rowX = container.querySelector<HTMLButtonElement>(
      `button[data-commit-sha="${commitX.sha}"]`,
    );
    await act(async () => rowX?.click());
    expect(rowX?.getAttribute("tabindex")).toBe("0");

    const searchInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Search commits"]',
    );
    const form = searchInput?.closest("form");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(searchInput, "only-y");
      searchInput?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    const rowY = container.querySelector<HTMLButtonElement>(
      `button[data-commit-sha="${commitY.sha}"]`,
    );
    expect(rowY).not.toBeNull();
    expect(rowY?.getAttribute("tabindex")).toBe("0");
    expect(rowY?.getAttribute("aria-selected")).toBe("true");
    expect(container.textContent).toContain(commitY.subject);
    expect(container.textContent).not.toContain(commitX.subject);
  });

  it("clamps wide 16-lane octopus merge tracks so commit metadata remains unclipped", async () => {
    const parents = Array.from({ length: 16 }, (_, idx) => commit(301 + idx));
    const octopus: GitManagerCommitEntry = {
      ...commit(300),
      subject: "Octopus merge across sixteen topics",
      parents: parents.map((entry) => entry.sha),
      decorations: ["HEAD -> main", "tag: octopus"],
    };

    await act(async () =>
      root?.render(
        <GitManagerCommitList
          commits={[octopus, ...parents]}
          isLoadingMore={false}
          selectedSha={octopus.sha}
          onReachEnd={() => undefined}
          onSelect={() => undefined}
        />,
      ),
    );

    const row = container.querySelector<HTMLButtonElement>(
      `button[data-commit-sha="${octopus.sha}"]`,
    );
    expect(row).not.toBeNull();
    const laneTrack = row?.querySelector<HTMLElement>("[data-commit-lane-track]");
    expect(laneTrack).not.toBeNull();
    const widthPx = Number.parseFloat(laneTrack?.style.width ?? "");
    expect(Number.isFinite(widthPx)).toBe(true);
    expect(widthPx).toBeLessThanOrEqual(120);
    expect(laneTrack?.className).toContain("overflow-hidden");
    expect(laneTrack?.className).not.toContain("overflow-x-auto");
    expect(row?.textContent).toContain("Octopus merge across sixteen topics");
    expect(row?.textContent).toContain("HEAD -> main");
    expect(row?.textContent).toContain(octopus.shortSha);
    expect(textSizesBelowTextXs(container.innerHTML)).toEqual([]);

    const scrollStrip = container.querySelector<HTMLElement>("[data-lane-scroll-strip]");
    expect(scrollStrip).not.toBeNull();
    const laneSvgs = [...container.querySelectorAll<SVGSVGElement>("[data-commit-lane-track] svg")];
    expect(laneSvgs.length).toBeGreaterThan(1);
    for (const svg of laneSvgs) {
      expect(svg.style.transform).toBe("translateX(-0px)");
    }

    await act(async () => {
      if (scrollStrip !== null) {
        scrollStrip.scrollLeft = 40;
        scrollStrip.dispatchEvent(new Event("scroll", { bubbles: true }));
      }
    });
    for (const svg of laneSvgs) {
      expect(svg.style.transform).toBe("translateX(-40px)");
    }
  });

  it("preserves loaded page 2 via generation splice when a new commit lands on the same branch", async () => {
    const c1 = commit(10);
    const c2 = commit(9);
    const c3 = commit(8);
    const cNew = commit(11);
    const initialRefs = makeRefs({
      generation: 1,
      headRef: "main",
      localBranches: [
        {
          name: "main",
          tipSha: c1.sha,
          upstream: null,
          ahead: 0,
          behind: 0,
          current: true,
          isDefault: true,
          worktreePath: "/opaque/repository",
          blocked: [],
        },
      ],
      remoteBranches: [],
    });
    const updatedRefs = makeRefs({
      generation: 2,
      headRef: "main",
      localBranches: [
        {
          name: "main",
          tipSha: cNew.sha,
          upstream: null,
          ahead: 0,
          behind: 0,
          current: true,
          isDefault: true,
          worktreePath: "/opaque/repository",
          blocked: [],
        },
      ],
      remoteBranches: [],
    });
    const page1: GitManagerCommitPage = {
      generation: 1,
      pinnedTips: [c1.sha],
      commits: [c1, c2],
      nextOffset: 2,
      exhausted: false,
      degradedToAllPaging: false,
    };
    const page2: GitManagerCommitPage = {
      generation: 1,
      pinnedTips: [c1.sha],
      commits: [c3],
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };
    const page1AfterCommit: GitManagerCommitPage = {
      generation: 2,
      pinnedTips: [cNew.sha],
      commits: [cNew, c1, c2],
      nextOffset: 3,
      exhausted: false,
      degradedToAllPaging: false,
    };

    h.firstPageResolver = ({ pinnedTips }) =>
      pinnedTips?.[0] === cNew.sha ? page1AfterCommit : page1;
    h.nextPageResult = ({ offset }) =>
      offset === 2 ? { data: page2, error: null } : PENDING_NEXT_PAGE;

    const renderMain = (refs: GitManagerRefsSnapshot, repoGen: number) =>
      act(async () =>
        root?.render(
          <GitManagerHistoryView
            branchSyncDisabledReason={null}
            blockedReasons={[]}
            commitSearchDisabledReason={null}
            refsSnapshot={refs}
            repositoryGeneration={repoGen}
            signalGeneration={null}
            signalPending={false}
            projectRef={scopeProjectRef}
            rewriteDisabledReason={null}
            scope={{ environmentId: "environment-1" as never, cwd: "/opaque/repository" }}
            tagDisabledReason={null}
            onAction={vi.fn()}
          />,
        ),
      );

    await renderMain(initialRefs, 1);
    const onViewableItemsChanged = h.listProps?.onViewableItemsChanged as
      | ((info: { end: number }) => void)
      | undefined;
    vi.spyOn(Date, "now").mockReturnValue(1_000);
    await act(async () => onViewableItemsChanged?.({ end: 1 }));

    expect(container.querySelector(`button[data-commit-sha="${c3.sha}"]`)).not.toBeNull();
    expect(
      useGitManagerStore.getState().selectViewState(scopeProjectRef).loadedPageCursors,
    ).toEqual([0, 2]);

    await renderMain(updatedRefs, 2);

    expect(container.querySelector(`button[data-commit-sha="${cNew.sha}"]`)).not.toBeNull();
    expect(container.querySelector(`button[data-commit-sha="${c3.sha}"]`)).not.toBeNull();
    expect(container.textContent).toContain("4 commits loaded");
    expect(
      useGitManagerStore.getState().selectViewState(scopeProjectRef).loadedPageCursors,
    ).toEqual([0, 2]);
  });

  it("preserves saved loadedPageCursors on cold remount from loading refs to resolved checkout", async () => {
    const c1 = commit(10);
    const c2 = commit(9);
    const c3 = commit(8);
    const refs = makeRefs({
      generation: 1,
      headRef: "main",
      localBranches: [
        {
          name: "main",
          tipSha: c1.sha,
          upstream: null,
          ahead: 0,
          behind: 0,
          current: true,
          isDefault: true,
          worktreePath: "/opaque/repository",
          blocked: [],
        },
      ],
      remoteBranches: [],
    });
    const page1: GitManagerCommitPage = {
      generation: 1,
      pinnedTips: [c1.sha],
      commits: [c1, c2],
      nextOffset: 2,
      exhausted: false,
      degradedToAllPaging: false,
    };
    const page2: GitManagerCommitPage = {
      generation: 1,
      pinnedTips: [c1.sha],
      commits: [c3],
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };
    h.commitPage = page1;
    h.nextPageResult = ({ offset }) =>
      offset === 2 ? { data: page2, error: null } : PENDING_NEXT_PAGE;
    useGitManagerStore.getState().setLoadedPageCursors(scopeProjectRef, [0, 2]);

    const renderWithRefs = (nextRefs: GitManagerRefsSnapshot | undefined) =>
      act(async () =>
        root?.render(
          <GitManagerHistoryView
            branchSyncDisabledReason={null}
            blockedReasons={[]}
            commitSearchDisabledReason={null}
            refsSnapshot={nextRefs}
            repositoryGeneration={nextRefs?.generation ?? null}
            signalGeneration={null}
            signalPending={false}
            projectRef={scopeProjectRef}
            rewriteDisabledReason={null}
            scope={{ environmentId: "environment-1" as never, cwd: "/opaque/repository" }}
            tagDisabledReason={null}
            onAction={vi.fn()}
          />,
        ),
      );

    await renderWithRefs(undefined);
    await renderWithRefs(refs);

    expect(
      useGitManagerStore.getState().selectViewState(scopeProjectRef).loadedPageCursors,
    ).toEqual([0, 2]);
    expect(container.querySelector(`button[data-commit-sha="${c3.sha}"]`)).not.toBeNull();
    expect(container.textContent).toContain("3 commits loaded");
  });

  it("restarts search from cursor undefined when retrying a search-cursor-expired error", async () => {
    const refs = makeRefs();
    const match1 = commit(30);
    const match2 = commit(31);
    h.commitPage = {
      generation: 1,
      pinnedTips: [commit(10).sha],
      commits: [commit(10)],
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };
    h.searchResolver = ({ cursor }) =>
      cursor == null
        ? { commits: [match1], nextCursor: "expired-cursor-1", exhausted: false }
        : { commits: [match2], nextCursor: null, exhausted: true };

    const renderSearch = () =>
      act(async () =>
        root?.render(
          <GitManagerHistoryView
            branchSyncDisabledReason={null}
            blockedReasons={[]}
            commitSearchDisabledReason={null}
            refsSnapshot={refs}
            repositoryGeneration={null}
            signalGeneration={null}
            signalPending={false}
            projectRef={scopeProjectRef}
            rewriteDisabledReason={null}
            scope={{ environmentId: "environment-1" as never, cwd: "/opaque/repository" }}
            tagDisabledReason={null}
            onAction={vi.fn()}
          />,
        ),
      );

    await renderSearch();
    const searchInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Search commits"]',
    );
    const form = searchInput?.closest("form");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(searchInput, "needle");
      searchInput?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    // Trigger page 2 with cursor, then surface search-cursor-expired.
    h.searchError = "Search cursor expired; run the search again.";
    h.searchFailure = new GitManagerOperationError({
      operation: "gitManager.searchCommits",
      code: "search-cursor-expired",
      message: "Search cursor expired; run the search again.",
      blocked: null,
    });
    const onViewableItemsChanged = h.listProps?.onViewableItemsChanged as
      | ((info: { end: number }) => void)
      | undefined;
    vi.spyOn(Date, "now").mockReturnValue(2_000);
    await act(async () => onViewableItemsChanged?.({ end: 0 }));

    expect(h.searchInputs.at(-1)?.input.cursor).toBe("expired-cursor-1");
    expect(container.textContent).toContain("Search cursor expired");

    // Clicking Retry must clear the expired cursor and start a fresh page 1 search.
    h.searchError = null;
    h.searchFailure = null;
    const retryBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === "Retry",
    );
    expect(retryBtn).toBeDefined();
    await act(async () => retryBtn?.click());

    expect(h.searchInputs.at(-1)?.input.cursor).toBeUndefined();
    expect(h.retrySearch).not.toHaveBeenCalled();
  });

  it("invokes onRefreshRefs when clicking Refresh on an empty unborn scope", async () => {
    const unbornRefs = makeRefs({
      headRef: "main",
      detachedSha: null,
      localBranches: [],
      remoteBranches: [],
    });
    const onRefreshRefs = vi.fn();

    await act(async () =>
      root?.render(
        <GitManagerHistoryView
          branchSyncDisabledReason={null}
          blockedReasons={[]}
          commitSearchDisabledReason={null}
          refsSnapshot={unbornRefs}
          repositoryGeneration={1}
          signalGeneration={null}
          signalPending={false}
          projectRef={scopeProjectRef}
          rewriteDisabledReason={null}
          scope={{ environmentId: "environment-1" as never, cwd: "/opaque/repository" }}
          tagDisabledReason={null}
          onRefreshRefs={onRefreshRefs}
          onAction={vi.fn()}
        />,
      ),
    );

    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Refresh history"]')?.click(),
    );

    expect(onRefreshRefs).toHaveBeenCalledOnce();
  });

  it("resets rows, offsets, and pinnedTips when detached HEAD switches to an unrelated commit not in loaded history", async () => {
    const detachedA = commit(50);
    const detachedParent = commit(49);
    const detachedB = commit(60);
    const refsA = makeRefs({
      generation: 1,
      headRef: null,
      detachedSha: detachedA.sha,
      localBranches: [],
      remoteBranches: [],
    });
    const refsB = makeRefs({
      generation: 2,
      headRef: null,
      detachedSha: detachedB.sha,
      localBranches: [],
      remoteBranches: [],
    });
    const pageA1: GitManagerCommitPage = {
      generation: 1,
      pinnedTips: [detachedA.sha],
      commits: [detachedA, detachedParent],
      nextOffset: 2,
      exhausted: false,
      degradedToAllPaging: false,
    };
    const pageA2: GitManagerCommitPage = {
      generation: 1,
      pinnedTips: [detachedA.sha],
      commits: [commit(48)],
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };
    const detachedBParent = commit(59);
    const pageB1: GitManagerCommitPage = {
      generation: 2,
      pinnedTips: [detachedB.sha],
      commits: [detachedB, detachedBParent],
      nextOffset: 2,
      exhausted: false,
      degradedToAllPaging: false,
    };
    const pageB2: GitManagerCommitPage = {
      generation: 2,
      pinnedTips: [detachedB.sha],
      commits: [commit(58)],
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };

    h.firstPageResolver = ({ pinnedTips }) =>
      pinnedTips?.[0] === detachedB.sha || pinnedTips?.[0] === detachedBParent.sha
        ? pageB1
        : pageA1;
    h.nextPageResult = ({ offset }) => {
      const activeTip = h.nextPageInputs.at(-1)?.input.pinnedTips?.[0];
      if (activeTip === detachedB.sha && offset === 2) return { data: pageB2, error: null };
      if (offset === 2) return { data: pageA2, error: null };
      return PENDING_NEXT_PAGE;
    };

    const renderDetached = (refs: GitManagerRefsSnapshot, repoGen: number) =>
      act(async () =>
        root?.render(
          <GitManagerHistoryView
            branchSyncDisabledReason={null}
            blockedReasons={[]}
            commitSearchDisabledReason={null}
            refsSnapshot={refs}
            repositoryGeneration={repoGen}
            signalGeneration={null}
            signalPending={false}
            projectRef={scopeProjectRef}
            rewriteDisabledReason={null}
            scope={{ environmentId: "environment-1" as never, cwd: "/opaque/repository" }}
            tagDisabledReason={null}
            onAction={vi.fn()}
          />,
        ),
      );

    await renderDetached(refsA, 1);
    const onViewableItemsChanged = h.listProps?.onViewableItemsChanged as
      | ((info: { end: number }) => void)
      | undefined;
    vi.spyOn(Date, "now").mockReturnValue(1_000);
    await act(async () => onViewableItemsChanged?.({ end: 1 }));
    expect(container.querySelector(`button[data-commit-sha="${commit(48).sha}"]`)).not.toBeNull();
    expect(
      useGitManagerStore.getState().selectViewState(scopeProjectRef).loadedPageCursors,
    ).toEqual([0, 2]);

    await renderDetached(refsB, 2);

    expect(container.querySelector(`button[data-commit-sha="${detachedA.sha}"]`)).toBeNull();
    expect(container.querySelector(`button[data-commit-sha="${commit(48).sha}"]`)).toBeNull();
    expect(container.querySelector(`button[data-commit-sha="${detachedB.sha}"]`)).not.toBeNull();
    expect(
      useGitManagerStore.getState().selectViewState(scopeProjectRef).loadedPageCursors,
    ).toEqual([0]);

    // Load page 2 on detached B, then check out detachedBParent which IS already in loaded history -> page 2 stays!
    vi.spyOn(Date, "now").mockReturnValue(2_000);
    await act(async () => onViewableItemsChanged?.({ end: 1 }));
    expect(container.querySelector(`button[data-commit-sha="${commit(58).sha}"]`)).not.toBeNull();
    const refsBParent = makeRefs({
      generation: 3,
      headRef: null,
      detachedSha: detachedBParent.sha,
      localBranches: [],
      remoteBranches: [],
    });
    await renderDetached(refsBParent, 3);
    expect(container.querySelector(`button[data-commit-sha="${commit(58).sha}"]`)).not.toBeNull();
    expect(
      useGitManagerStore.getState().selectViewState(scopeProjectRef).loadedPageCursors,
    ).toEqual([0, 2]);
  });

  it("omits horizontal lane scroll strip when lanes fit within 96px and retries transient search errors in place", async () => {
    const refs = makeRefs();
    const match1 = commit(30);
    h.commitPage = {
      generation: 1,
      pinnedTips: [commit(10).sha],
      commits: [commit(10), commit(11)],
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };
    h.searchResolver = ({ cursor }) =>
      cursor == null ? { commits: [match1], nextCursor: "cursor-page-2", exhausted: false } : null;

    await act(async () =>
      root?.render(
        <GitManagerHistoryView
          branchSyncDisabledReason={null}
          blockedReasons={[]}
          commitSearchDisabledReason={null}
          refsSnapshot={refs}
          repositoryGeneration={null}
          signalGeneration={null}
          signalPending={false}
          projectRef={scopeProjectRef}
          rewriteDisabledReason={null}
          scope={{ environmentId: "environment-1" as never, cwd: "/opaque/repository" }}
          tagDisabledReason={null}
          onAction={vi.fn()}
        />,
      ),
    );
    expect(container.querySelector("[data-lane-scroll-strip]")).toBeNull();

    const searchInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Search commits"]',
    );
    const form = searchInput?.closest("form");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(searchInput, "needle");
      searchInput?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    h.searchError = "Temporary transport error.";
    h.searchFailure = new GitManagerOperationError({
      operation: "gitManager.searchCommits",
      code: "git-command-failed",
      message: "Temporary transport error.",
      blocked: null,
    });
    const onViewableItemsChanged = h.listProps?.onViewableItemsChanged as
      | ((info: { end: number }) => void)
      | undefined;
    vi.spyOn(Date, "now").mockReturnValue(2_000);
    await act(async () => onViewableItemsChanged?.({ end: 0 }));

    const retryBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === "Retry",
    );
    await act(async () => retryBtn?.click());
    expect(h.retrySearch).toHaveBeenCalledOnce();
    expect(h.searchInputs.at(-1)?.input.cursor).toBe("cursor-page-2");
  });

  it("switches to branch scope for Show history and never falls back to a colliding local branch when the selected remote vanishes", async () => {
    const mainCommit = commit(10);
    const localTopicCommit = commit(20);
    const remoteTopicCommit = commit(21);
    const initialRefs = makeRefs({
      localBranches: [
        {
          name: "main",
          fullName: "refs/heads/main",
          tipSha: mainCommit.sha,
          upstream: null,
          upstreamRemote: null,
          ahead: 0,
          behind: 0,
          current: true,
          isDefault: true,
          worktreePath: "/opaque/repository",
          blocked: [],
          lastCommitAt: 1_700_000_000_000,
        },
        {
          name: "topic",
          fullName: "refs/heads/topic",
          tipSha: localTopicCommit.sha,
          upstream: null,
          upstreamRemote: null,
          ahead: 0,
          behind: 0,
          current: false,
          isDefault: false,
          worktreePath: null,
          blocked: [],
          lastCommitAt: 1_700_000_000_000,
        },
      ],
      remoteBranches: [
        {
          name: "origin/topic",
          fullName: "refs/remotes/origin/topic",
          tipSha: remoteTopicCommit.sha,
          upstream: null,
          upstreamRemote: null,
          ahead: 0,
          behind: 0,
          current: false,
          isDefault: false,
          worktreePath: null,
          blocked: [],
          lastCommitAt: 1_700_000_000_000,
        },
      ],
    });

    h.commitPage = {
      generation: 1,
      pinnedTips: [mainCommit.sha],
      commits: [mainCommit],
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };

    let currentScope: "branch" | "all" | "head" = "head";
    const renderScopeView = (
      refsSnapshot: GitManagerRefsSnapshot,
      historyScope: "branch" | "all" | "head",
      selectedBranchName: { name: string; fullName: string; isRemote: boolean } | null,
    ) =>
      root?.render(
        <GitManagerHistoryView
          branchSyncDisabledReason={null}
          blockedReasons={[]}
          commitSearchDisabledReason={null}
          historyScope={historyScope}
          refsSnapshot={refsSnapshot}
          repositoryGeneration={refsSnapshot.generation}
          selectedBranchName={selectedBranchName}
          signalGeneration={null}
          signalPending={false}
          projectRef={scopeProjectRef}
          rewriteDisabledReason={null}
          scope={{ environmentId: "environment-1" as never, cwd: "/opaque/repository" }}
          tagDisabledReason={null}
          onAction={vi.fn()}
          onHistoryScopeChange={(next) => {
            currentScope = next;
          }}
        />,
      );

    await act(async () => renderScopeView(initialRefs, currentScope, null));
    expect(h.firstPageInputs.at(-1)?.input.historyScope).toBe("head");

    h.firstPageInputs.length = 0;
    h.commitPage = {
      generation: 1,
      pinnedTips: [remoteTopicCommit.sha],
      commits: [remoteTopicCommit],
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };
    currentScope = "branch";
    const remoteTarget = {
      name: "origin/topic",
      fullName: "refs/remotes/origin/topic",
      isRemote: true,
    };
    await act(async () => renderScopeView(initialRefs, currentScope, remoteTarget));

    expect(h.firstPageInputs.at(-1)?.input.historyScope).toBe("branch");
    expect(h.firstPageInputs.at(-1)?.input.pinnedTips).toEqual([remoteTopicCommit.sha]);

    // Refresh refs with origin/topic gone while local topic remains -> must NOT query localTopicCommit.sha
    h.firstPageInputs.length = 0;
    const refsWithoutRemote = {
      ...initialRefs,
      generation: 2,
      remoteBranches: [],
    };
    await act(async () => renderScopeView(refsWithoutRemote, currentScope, remoteTarget));

    expect(h.firstPageInputs).toEqual([]);
    expect(container.textContent).toContain("Branch origin/topic is no longer available.");
  });

  it("treats deleted local branch named refs/heads/topic as missing instead of substituting topic", async () => {
    const mainCommit = commit(30);
    const prefixedCommit = commit(31);
    const plainTopicCommit = commit(32);
    const initialRefs = makeRefs({
      localBranches: [
        {
          name: "main",
          fullName: "refs/heads/main",
          tipSha: mainCommit.sha,
          upstream: null,
          upstreamRemote: null,
          ahead: 0,
          behind: 0,
          current: true,
          isDefault: true,
          worktreePath: "/opaque/repository",
          blocked: [],
          lastCommitAt: 1_700_000_000_000,
        },
        {
          name: "refs/heads/topic",
          fullName: "refs/heads/refs/heads/topic",
          tipSha: prefixedCommit.sha,
          upstream: null,
          upstreamRemote: null,
          ahead: 0,
          behind: 0,
          current: false,
          isDefault: false,
          worktreePath: null,
          blocked: [],
          lastCommitAt: 1_700_000_000_000,
        },
        {
          name: "topic",
          fullName: "refs/heads/topic",
          tipSha: plainTopicCommit.sha,
          upstream: null,
          upstreamRemote: null,
          ahead: 0,
          behind: 0,
          current: false,
          isDefault: false,
          worktreePath: null,
          blocked: [],
          lastCommitAt: 1_700_000_000_000,
        },
      ],
    });

    h.commitPage = {
      generation: 1,
      pinnedTips: [prefixedCommit.sha],
      commits: [prefixedCommit],
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };

    const selectedTarget = {
      name: "refs/heads/topic",
      fullName: "refs/heads/refs/heads/topic",
      isRemote: false,
    };
    const renderView = (refsSnapshot: GitManagerRefsSnapshot) =>
      root?.render(
        <GitManagerHistoryView
          branchSyncDisabledReason={null}
          blockedReasons={[]}
          commitSearchDisabledReason={null}
          historyScope="branch"
          refsSnapshot={refsSnapshot}
          repositoryGeneration={refsSnapshot.generation}
          selectedBranchName={selectedTarget}
          signalGeneration={null}
          signalPending={false}
          projectRef={scopeProjectRef}
          rewriteDisabledReason={null}
          scope={{ environmentId: "environment-1" as never, cwd: "/opaque/repository" }}
          tagDisabledReason={null}
          onAction={vi.fn()}
          onHistoryScopeChange={vi.fn()}
        />,
      );

    await act(async () => renderView(initialRefs));
    expect(h.firstPageInputs.at(-1)?.input.pinnedTips).toEqual([prefixedCommit.sha]);

    // Deleting refs/heads/topic (canonical refs/heads/refs/heads/topic) leaves local `topic`;
    // History must report it missing rather than stripping refs/heads/ and substituting `topic`.
    h.firstPageInputs.length = 0;
    const refsAfterDelete: GitManagerRefsSnapshot = {
      ...initialRefs,
      generation: 2,
      localBranches: initialRefs.localBranches.filter(
        (branch) => branch.fullName !== "refs/heads/refs/heads/topic",
      ),
    };
    await act(async () => renderView(refsAfterDelete));
    expect(h.firstPageInputs).toEqual([]);
    expect(container.textContent).toContain("Branch refs/heads/topic is no longer available.");

    // Also verify when an older server omits `fullName` on remaining `topic`.
    const refsLegacyAfterDelete: GitManagerRefsSnapshot = {
      ...refsAfterDelete,
      generation: 3,
      localBranches: refsAfterDelete.localBranches.map(({ fullName: _fullName, ...rest }) => rest),
    };
    await act(async () => renderView(refsLegacyAfterDelete));
    expect(h.firstPageInputs).toEqual([]);
    expect(container.textContent).toContain("Branch refs/heads/topic is no longer available.");
  });

  it("keeps Graph subjects readable, removes ref pill scrollbars, enforces a detail floor, and hides the native search cancel button (#472)", async () => {
    const decorated: GitManagerCommitEntry = {
      ...commit(70),
      subject: "Upstream commit with long readable subject line",
      decorations: ["HEAD -> main", "tag: v1.0.0", "origin/main", "wt-branch"],
    };
    h.commitPage = {
      generation: 1,
      pinnedTips: [decorated.sha],
      commits: [decorated],
      nextOffset: null,
      exhausted: true,
      degradedToAllPaging: false,
    };

    await act(async () =>
      root?.render(
        <GitManagerHistoryView
          branchSyncDisabledReason={null}
          blockedReasons={[]}
          commitSearchDisabledReason={null}
          refsSnapshot={makeRefs()}
          repositoryGeneration={null}
          signalGeneration={null}
          signalPending={false}
          projectRef={scopeProjectRef}
          rewriteDisabledReason={null}
          scope={{ environmentId: "environment-1" as never, cwd: "/opaque/repository" }}
          tagDisabledReason={null}
          onAction={vi.fn()}
        />,
      ),
    );

    const row = container.querySelector<HTMLButtonElement>(
      `button[data-commit-sha="${decorated.sha}"]`,
    )!;
    expect(row).not.toBeNull();

    // Subject keeps a readable floor and lane track is capped for narrow lists.
    const subjectWrapper = row.querySelector<HTMLElement>("[data-commit-subject]")!;
    expect(subjectWrapper?.className).toContain("min-w-[120px]");
    const laneTrack = row.querySelector<HTMLElement>("[data-commit-lane-track]")!;
    expect(laneTrack?.className).toContain("max-w-[64px]");

    // Ref pills never draw an overflow-x-auto scrollbar; extra refs collapse into +N with tooltip,
    // and narrow containers collapse into a single compact +total chip via @container queries.
    const commitListRoot = container.querySelector<HTMLElement>('[role="listbox"]')!;
    expect(commitListRoot.className).toContain("@container");
    const pillsContainer = row.querySelector<HTMLElement>("[data-commit-ref-pills]")!;
    expect(pillsContainer?.className).toContain("overflow-hidden");
    expect(pillsContainer?.className).not.toContain("overflow-x-auto");
    const compactChip = pillsContainer.querySelector<HTMLElement>("[data-commit-ref-compact]");
    expect(compactChip?.textContent).toContain("+4");
    expect(compactChip?.getAttribute("title")).toBe(
      "HEAD -> main, tag: v1.0.0, origin/main, wt-branch",
    );
    expect(compactChip?.className).toContain("@[22rem]:hidden");
    const overflowChip = pillsContainer.querySelector<HTMLElement>("[data-commit-ref-overflow]");
    expect(overflowChip?.textContent).toContain("+3");
    expect(overflowChip?.getAttribute("title")).toBe("tag: v1.0.0, origin/main, wt-branch");

    // History layout gives the detail column a real floor and stacks cleanly when narrow.
    const historyGrid = container.querySelector<HTMLElement>("[data-history-split]")!;
    expect(historyGrid?.className).toContain("minmax(240px,1fr)");
    expect(historyGrid?.className).toContain("minmax(280px,42%)");

    // Search input resets native WebKit/Chromium cancel buttons so only one clear button renders.
    const searchInput = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    expect(searchInput?.className).toContain("[&::-webkit-search-cancel-button]:appearance-none");
  });
});
