import { describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@bibcode/contracts";
import type { Thread } from "../types";
import {
  buildRootGroups,
  buildThreadActionItems,
  createOlderThreadSearch,
  filterCommandPaletteGroups,
  olderThreadSearchLines,
  OLDER_THREAD_SEARCH_DELAY_MS,
  filterBrowseEntries,
  type CommandPaletteActionItem,
  type CommandPaletteGroup,
} from "./CommandPalette.logic";

const LOCAL_ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const PROJECT_ID = ProjectId.make("project-1");

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: ThreadId.make("thread-1"),
    environmentId: LOCAL_ENVIRONMENT_ID,
    projectId: PROJECT_ID,
    title: "Thread",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    session: null,
    messages: [],
    reasoning: [],
    proposedPlans: [],
    createdAt: "2026-03-01T00:00:00.000Z",
    archivedAt: null,
    deletedAt: null,
    updatedAt: "2026-03-01T00:00:00.000Z",
    latestTurn: null,
    branch: null,
    worktreePath: null,
    checkpoints: [],
    activities: [],
    ...overrides,
  };
}

describe("buildThreadActionItems", () => {
  it("orders threads by most recent activity and formats timestamps from updatedAt", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-25T12:00:00.000Z"));

    try {
      const items = buildThreadActionItems({
        threads: [
          makeThread({
            id: ThreadId.make("thread-older"),
            title: "Older thread",
            updatedAt: "2026-03-24T12:00:00.000Z",
          }),
          makeThread({
            id: ThreadId.make("thread-newer"),
            title: "Newer thread",
            createdAt: "2026-03-20T00:00:00.000Z",
            updatedAt: "2026-03-20T00:00:00.000Z",
          }),
        ],
        projectTitleById: new Map([[PROJECT_ID, "Project"]]),
        sortOrder: "updated_at",
        icon: null,
        runThread: async (_thread) => undefined,
      });

      expect(items.map((item) => item.value)).toEqual([
        "thread:thread-older",
        "thread:thread-newer",
      ]);
      expect(items[0]?.timestamp).toBe("1d ago");
      expect(items[1]?.timestamp).toBe("5d ago");
    } finally {
      vi.useRealTimers();
    }
  });

  it("ranks thread title matches ahead of contextual project-name matches", () => {
    const threadItems = buildThreadActionItems({
      threads: [
        makeThread({
          id: ThreadId.make("thread-context-match"),
          title: "Fix navbar spacing",
          updatedAt: "2026-03-20T00:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("thread-title-match"),
          title: "Project kickoff notes",
          createdAt: "2026-03-02T00:00:00.000Z",
          updatedAt: "2026-03-19T00:00:00.000Z",
        }),
      ],
      projectTitleById: new Map([[PROJECT_ID, "Project"]]),
      sortOrder: "updated_at",
      icon: null,
      runThread: async (_thread) => undefined,
    });

    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query: "project",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: threadItems,
    });

    expect(groups).toHaveLength(1);
    expect(groups[0]?.value).toBe("threads-search");
    expect(groups[0]?.items.map((item) => item.value)).toEqual([
      "thread:thread-title-match",
      "thread:thread-context-match",
    ]);
  });

  it("preserves thread project-name matches when there is no stronger title match", () => {
    const group: CommandPaletteGroup = {
      value: "threads-search",
      label: "Threads",
      items: [
        {
          kind: "action",
          value: "thread:project-context-only",
          searchTerms: ["Fix navbar spacing", "Project"],
          title: "Fix navbar spacing",
          description: "Project",
          icon: null,
          run: async () => undefined,
        },
      ],
    };

    const groups = filterCommandPaletteGroups({
      activeGroups: [group],
      query: "project",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: [],
    });

    expect(groups).toHaveLength(1);
    expect(groups[0]?.items.map((item) => item.value)).toEqual(["thread:project-context-only"]);
  });

  it("filters archived threads out of thread search items", () => {
    const items = buildThreadActionItems({
      threads: [
        makeThread({
          id: ThreadId.make("thread-active"),
          title: "Active thread",
          createdAt: "2026-03-02T00:00:00.000Z",
          updatedAt: "2026-03-19T00:00:00.000Z",
        }),
        makeThread({
          id: ThreadId.make("thread-archived"),
          title: "Archived thread",
          archivedAt: "2026-03-20T00:00:00.000Z",
          updatedAt: "2026-03-20T00:00:00.000Z",
        }),
      ],
      projectTitleById: new Map([[PROJECT_ID, "Project"]]),
      sortOrder: "updated_at",
      icon: null,
      runThread: async (_thread) => undefined,
    });

    expect(items.map((item) => item.value)).toEqual(["thread:thread-active"]);
  });

  it("limits contextual items and falls back through optional thread metadata", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-25T12:00:00.000Z"));
    const runThread = vi.fn(async () => undefined);

    try {
      const items = buildThreadActionItems({
        threads: [
          makeThread({
            id: ThreadId.make("thread-context"),
            title: "Context thread",
            branch: "feature/context",
            updatedAt: undefined as never,
            createdAt: "2026-03-25T11:00:00.000Z",
          }),
          makeThread({ id: ThreadId.make("thread-hidden"), title: "Hidden by limit" }),
        ],
        activeThreadId: ThreadId.make("thread-context"),
        projectTitleById: new Map(),
        sortOrder: "created_at",
        icon: null,
        runThread,
        limit: 1,
      });

      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        searchTerms: ["Context thread", "", "feature/context"],
        description: "#feature/context · Current thread",
        timestamp: "1h ago",
      });
      await items[0]!.run();
      expect(runThread).toHaveBeenCalledWith(expect.objectContaining({ id: "thread-context" }));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("command palette defensive branches", () => {
  const action = (value: string, searchTerms: string[]) => ({
    kind: "action" as const,
    value,
    searchTerms,
    title: value,
    icon: null,
    run: async () => undefined,
  });

  it("returns null when a highlighted browse path is no longer filtered", () => {
    expect(
      filterBrowseEntries({
        browseEntries: [
          { name: "src", fullPath: "/repo/src" },
          { name: ".git", fullPath: "/repo/.git" },
        ],
        browseFilterQuery: "s",
        highlightedItemValue: "browse:/repo/missing",
      }),
    ).toEqual({
      filteredEntries: [{ name: "src", fullPath: "/repo/src" }],
      highlightedEntry: null,
      exactEntry: null,
    });
  });

  it("ranks prefix and substring matches and filters nonempty action queries", () => {
    const searchableGroup: CommandPaletteGroup = {
      value: "actions",
      label: "Actions",
      items: [action("prefix", ["Project setup"]), action("substring", ["My project notes"])],
    };

    expect(
      filterCommandPaletteGroups({
        activeGroups: [searchableGroup],
        query: "pro",
        isInSubmenu: true,
        projectSearchItems: [],
        threadSearchItems: [],
      })[0]?.items.map((item) => item.value),
    ).toEqual(["prefix", "substring"]);
    expect(
      filterCommandPaletteGroups({
        activeGroups: [searchableGroup],
        query: "oje",
        isInSubmenu: true,
        projectSearchItems: [],
        threadSearchItems: [],
      })[0]?.items.map((item) => item.value),
    ).toEqual(["prefix", "substring"]);
    expect(
      filterCommandPaletteGroups({
        activeGroups: [searchableGroup, { value: "threads", label: "Threads", items: [] }],
        query: ">project",
        isInSubmenu: false,
        projectSearchItems: [],
        threadSearchItems: [],
      }).map((group) => group.value),
    ).toEqual(["actions"]);
  });

  it("omits an empty actions group while retaining recent threads", () => {
    const groups = buildRootGroups({
      actionItems: [],
      recentThreadItems: [action("recent", ["recent"])],
    });
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      value: "recent-threads",
      label: "Recent Threads",
    });
    expect(groups[0]?.items.map((item) => item.value)).toEqual(["recent"]);
  });

  it("keeps thread and project search matching and ranking unchanged for multi-word queries (#477)", () => {
    const threadMatchByTitleAndProject: CommandPaletteActionItem = {
      kind: "action",
      value: "thread:release-in-main",
      searchTerms: ["Release", "Main", ""],
      title: "Release",
      icon: null,
      run: async () => undefined,
    };
    const threadMatchByTitleTokens: CommandPaletteActionItem = {
      kind: "action",
      value: "thread:main-release",
      searchTerms: ["Main release", "Other", ""],
      title: "Main release",
      icon: null,
      run: async () => undefined,
    };

    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query: "release main",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: [threadMatchByTitleAndProject, threadMatchByTitleTokens],
    });
    const threadGroup = groups.find((group) => group.value === "threads-search");
    expect(threadGroup?.items.map((item) => item.value)).toEqual(["thread:release-in-main"]);
  });

  it("matches full action labels, partial phrases, and multi-word queries in any order while preserving keyword rank (#477)", () => {
    const actionsGroup: CommandPaletteGroup = {
      value: "actions",
      label: "Actions",
      items: [
        {
          kind: "action",
          value: "action:find-in-thread",
          searchTerms: ["find", "search", "thread", "match", "text"],
          title: "Find in thread",
          icon: null,
          run: async () => undefined,
        },
        {
          kind: "action",
          value: "action:find-in-file",
          searchTerms: ["find", "search", "file", "editor", "match", "text"],
          title: "Find in file",
          icon: null,
          run: async () => undefined,
        },
        {
          kind: "action",
          value: "action:settings",
          searchTerms: ["settings", "preferences", "configuration", "keybindings"],
          title: "Open settings",
          icon: null,
          run: async () => undefined,
        },
      ],
    };

    const queryValues = (query: string) =>
      filterCommandPaletteGroups({
        activeGroups: [actionsGroup],
        query,
        isInSubmenu: false,
        projectSearchItems: [],
        threadSearchItems: [],
      })[0]?.items.map((item) => item.value) ?? [];

    expect(queryValues("Find in file")).toEqual(["action:find-in-file"]);
    expect(queryValues("Find in thread")).toEqual(["action:find-in-thread"]);
    expect(queryValues("find in")).toEqual(["action:find-in-thread", "action:find-in-file"]);
    expect(queryValues("Open settings")).toEqual(["action:settings"]);
    expect(queryValues("file find")).toEqual(["action:find-in-file"]);
    expect(queryValues("settings open")).toEqual(["action:settings"]);
    // Existing single-keyword ranking stays unchanged.
    expect(queryValues("find")).toEqual(["action:find-in-thread", "action:find-in-file"]);
    expect(queryValues("settings")).toEqual(["action:settings"]);
  });
});

describe("older threads in search (#223)", () => {
  const build = (threads: ReadonlyArray<Thread>) =>
    buildThreadActionItems({
      threads,
      projectTitleById: new Map([[PROJECT_ID, "Project"]]),
      sortOrder: "updated_at",
      icon: null,
      runThread: async () => undefined,
    });

  it("appends older matches after local ones", () => {
    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query: "deploy",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: build([makeThread({ id: ThreadId.make("loaded"), title: "Deploy now" })]),
      olderThreadSearchItems: build([
        makeThread({ id: ThreadId.make("older"), title: "Deploy last spring" }),
      ]),
    });
    expect(groups.map((group) => [group.value, group.label])).toEqual([
      ["threads-search", "Threads"],
      ["older-threads-search", "Older threads"],
    ]);
  });

  it("finds a left-out thread without a session", () => {
    const groups = filterCommandPaletteGroups({
      activeGroups: [],
      query: "notes",
      isInSubmenu: false,
      projectSearchItems: [],
      threadSearchItems: [],
      olderThreadSearchItems: build([
        makeThread({ id: ThreadId.make("silent"), title: "Release notes", session: null }),
      ]),
    });
    expect(groups[0]?.items.map((item) => item.value)).toEqual(["thread:silent"]);
  });

  it("cancels an older search when the query changes", () => {
    vi.useFakeTimers();
    try {
      const runs: Array<{ query: string; signal: AbortSignal }> = [];
      const search = createOlderThreadSearch((query, signal) => runs.push({ query, signal }), {
        set: (callback, delayMs) => setTimeout(callback, delayMs),
        clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      });
      search.update("d");
      search.update("de");
      vi.advanceTimersByTime(OLDER_THREAD_SEARCH_DELAY_MS - 1);
      search.update("dep");
      vi.advanceTimersByTime(OLDER_THREAD_SEARCH_DELAY_MS);
      expect(runs.map((run) => run.query)).toEqual(["dep"]);
      search.update("deploy");
      expect(runs[0]?.signal.aborted).toBe(true);
      search.update(">actions");
      vi.advanceTimersByTime(OLDER_THREAD_SEARCH_DELAY_MS);
      expect(runs).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("olderThreadSearchLines (#223)", () => {
  const live = { label: "Local", live: true };
  const offline = { label: "Build farm", live: false };

  it("says it is searching until this query's search answers, then nothing", () => {
    expect(olderThreadSearchLines({ query: "dep", environments: [live], search: null })).toEqual([
      { kind: "searching" },
    ]);
    expect(
      olderThreadSearchLines({
        query: "dep",
        environments: [live],
        search: { query: "de", phase: "done" },
      }),
    ).toEqual([{ kind: "searching" }]);
    expect(
      olderThreadSearchLines({
        query: " dep ",
        environments: [live],
        search: { query: "dep", phase: "done" },
      }),
    ).toEqual([]);
  });

  it("reports a failed search and every disconnected capped environment", () => {
    expect(
      olderThreadSearchLines({
        query: "dep",
        environments: [live, offline],
        search: { query: "dep", phase: "failed" },
      }),
    ).toEqual([{ kind: "failed" }, { kind: "offline", label: "Build farm" }]);
    expect(olderThreadSearchLines({ query: "dep", environments: [offline], search: null })).toEqual(
      [{ kind: "offline", label: "Build farm" }],
    );
  });

  it("shows nothing for a short query, an actions filter or an uncapped shell", () => {
    for (const query of ["d", ">deploy"]) {
      expect(olderThreadSearchLines({ query, environments: [live], search: null })).toEqual([]);
    }
    expect(olderThreadSearchLines({ query: "dep", environments: [], search: null })).toEqual([]);
  });
});
