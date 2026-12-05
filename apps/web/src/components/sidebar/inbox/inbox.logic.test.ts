import { scopedThreadKey, scopeThreadRef } from "@bibcode/client-runtime/environment";
import type { EnvironmentShellSummary } from "@bibcode/client-runtime/state/shell";
import { EnvironmentId, ThreadId } from "@bibcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { HOST_SURFACE_ID } from "../../../centerPanelStore";
import { buildAgentRows, type AgentGroupId } from "../agentsSection.logic";
import {
  INBOX_CATEGORIES,
  countInboxCategories,
  describeInboxPartialReason,
  type InboxAgentRowFields,
  inboxTargetSurfaceId,
  resolveInboxPartialReason,
  isInboxRowCurrent,
  resolveInboxDataState,
  resolveInboxOpenTarget,
  resolveInboxSelection,
  selectInboxRows,
  selectInboxUnknownRows,
  summarizeInboxUnknownRows,
} from "./inbox.logic";

const ENV = EnvironmentId.make("env-1");
const REMOTE = EnvironmentId.make("env-2");

function row(
  id: string,
  group: AgentGroupId,
  overrides: Partial<InboxAgentRowFields> & { updatedAt?: string } = {},
): InboxAgentRowFields {
  const ref = overrides.ref ?? scopeThreadRef(ENV, ThreadId.make(id));
  return {
    key: overrides.key ?? scopedThreadKey(ref),
    ref,
    group,
    unknownReason: overrides.unknownReason ?? null,
    terminalId: overrides.terminalId ?? null,
    shell: overrides.shell ?? {
      kind: "workspace",
      title: id,
      updatedAt: overrides.updatedAt ?? "2026-10-27T10:00:00.000Z",
    },
  };
}

function summary(overrides: Partial<EnvironmentShellSummary> = {}): EnvironmentShellSummary {
  return {
    catalogHealth: { status: "ready" },
    catalogReady: true,
    desiredEnvironmentCount: 1,
    statuses: [{ environmentId: ENV, status: "live", hasSnapshot: true, error: null }],
    canShowEmptyProjects: true,
    hasSnapshot: true,
    hasSynchronizingShell: false,
    hasCachedShell: false,
    hasLiveShell: true,
    firstError: null,
    latestSnapshotUpdatedAt: null,
    ...overrides,
  };
}

describe("inbox category mapping", () => {
  const rows = [
    row("working", "working"),
    row("blocked", "blocked"),
    row("waiting", "waiting"),
    row("done", "done"),
    row("unknown", "unknown"),
  ];

  it("lists the four tiles in order with their labels", () => {
    expect(INBOX_CATEGORIES.map(({ id, label }) => [id, label])).toEqual([
      ["all", "All Agents"],
      ["attention", "Needs Attention"],
      ["working", "Working"],
      ["done", "Done"],
    ]);
  });

  it("counts blocked and waiting as attention and unknown only in All Agents", () => {
    expect(countInboxCategories(rows)).toEqual({ all: 5, attention: 2, working: 1, done: 1 });
  });

  it("filters each tile to its groups", () => {
    const keys = (category: Parameters<typeof selectInboxRows>[1]) =>
      selectInboxRows(rows, category).map((entry) => entry.shell.title);
    expect(keys("attention").toSorted()).toEqual(["blocked", "waiting"]);
    expect(keys("working")).toEqual(["working"]);
    expect(keys("done")).toEqual(["done"]);
    expect(keys("all")).toHaveLength(5);
  });

  it("orders a tile by most recent activity, then key", () => {
    const ordered = selectInboxRows(
      [
        row("old", "done", { updatedAt: "2026-10-27T09:00:00.000Z" }),
        row("b", "done", { updatedAt: "2026-10-27T11:00:00.000Z" }),
        row("a", "done", { updatedAt: "2026-10-27T11:00:00.000Z" }),
      ],
      "done",
    );
    expect(ordered.map((entry) => entry.shell.title)).toEqual(["a", "b", "old"]);
  });

  it("reconciles 20 agents (18 Done, 1 Offline cached working, 1 stale No update) via the Unknown summary", () => {
    const doneRows = Array.from({ length: 18 }, (_, index) => row(`done-${index}`, "done"));
    const offlineWorking = row("offline-worker", "unknown", {
      unknownReason: "offline",
      shell: {
        kind: "workspace",
        title: "Offline Worker",
        updatedAt: "2026-10-27T10:05:00.000Z",
        session: { status: "running" },
      },
    });
    const staleRow = row("stale-worker", "unknown", {
      unknownReason: "stale",
      updatedAt: "2026-10-27T09:00:00.000Z",
    });
    const allRows = [...doneRows, offlineWorking, staleRow];

    const counts = countInboxCategories(allRows);
    const unknown = summarizeInboxUnknownRows(allRows);
    expect(counts).toEqual({ all: 20, attention: 0, working: 0, done: 18 });
    expect(unknown).not.toBeNull();
    expect(counts.attention + counts.working + counts.done + unknown!.total).toBe(counts.all);
    expect(unknown).toEqual({
      total: 2,
      offline: 1,
      offlineLastWorking: 1,
      stale: 1,
      unavailable: 0,
      message: "2 agents have unknown status (1 offline, last known: working; 1 no update)",
    });
    expect(selectInboxUnknownRows(allRows).map((entry) => entry.shell.title)).toEqual([
      "Offline Worker",
      "stale-worker",
    ]);
  });

  it("keeps live remote running agents in Working while another environment is storage-changed", () => {
    const remoteWorking1 = row("remote-1", "working", {
      ref: scopeThreadRef(REMOTE, ThreadId.make("remote-1")),
    });
    const remoteWorking2 = row("remote-2", "working", {
      ref: scopeThreadRef(REMOTE, ThreadId.make("remote-2")),
    });
    const rows = [remoteWorking1, remoteWorking2];
    expect(countInboxCategories(rows)).toEqual({ all: 2, attention: 0, working: 2, done: 0 });
    expect(selectInboxRows(rows, "working").map((entry) => entry.shell.title)).toEqual([
      "remote-1",
      "remote-2",
    ]);
  });
});

describe("inbox data readiness", () => {
  it("is failed, not loading, when the connection runtime could not start", () => {
    const failed = summary({ catalogReady: false, catalogFailed: true });
    expect(resolveInboxDataState(failed)).toBe("failed");
    expect(
      resolveInboxSelection({
        persisted: null,
        counts: { all: 0, attention: 0, working: 0, done: 0 },
        dataState: "failed",
      }),
    ).toEqual({ category: "all", settle: null });
  });

  it("is loading until the catalog and a snapshot arrive", () => {
    expect(resolveInboxDataState(summary({ catalogReady: false }))).toBe("loading");
    expect(
      resolveInboxDataState(
        summary({
          statuses: [
            { environmentId: ENV, status: "synchronizing", hasSnapshot: false, error: null },
          ],
          hasSnapshot: false,
          canShowEmptyProjects: false,
        }),
      ),
    ).toBe("loading");
  });

  it("is complete only when every environment is live with a snapshot", () => {
    expect(resolveInboxDataState(summary())).toBe("complete");
  });

  it("is partial while any environment is offline, reconnecting, or the catalog is unhealthy", () => {
    const remote = (status: "unavailable" | "synchronizing", hasSnapshot: boolean) =>
      summary({
        desiredEnvironmentCount: 2,
        canShowEmptyProjects: false,
        statuses: [
          { environmentId: ENV, status: "live", hasSnapshot: true, error: null },
          { environmentId: REMOTE, status, hasSnapshot, error: null },
        ],
      });
    expect(resolveInboxDataState(remote("unavailable", false))).toBe("partial");
    expect(resolveInboxDataState(remote("synchronizing", true))).toBe("partial");
    expect(
      resolveInboxDataState(
        summary({
          catalogHealth: { status: "recovery-required", message: "Saved servers unreadable" },
          canShowEmptyProjects: false,
        }),
      ),
    ).toBe("partial");
  });
});

describe("inbox partial-data reason", () => {
  const environments = new Map([
    [ENV, { label: "Local", remote: false }],
    [REMOTE, { label: "Remote Box", remote: true }],
  ]);
  const withRemote = (
    status: EnvironmentShellSummary["statuses"][number]["status"],
    hasSnapshot: boolean,
  ): EnvironmentShellSummary =>
    summary({
      desiredEnvironmentCount: 2,
      canShowEmptyProjects: false,
      statuses: [
        { environmentId: ENV, status: "live", hasSnapshot: true, error: null },
        { environmentId: REMOTE, status, hasSnapshot, error: null },
      ],
    });

  it("names an unreadable saved-server catalog even when every listed server is live", () => {
    const reason = resolveInboxPartialReason(
      summary({
        catalogHealth: { status: "recovery-required", message: "Saved servers unreadable" },
        canShowEmptyProjects: false,
      }),
      environments,
    );
    expect(reason).toEqual({ kind: "catalog" });
    expect(describeInboxPartialReason(reason!)).toEqual({
      message: "Saved servers couldn't be read, so their agents aren't listed.",
      action: { to: "diagnostics", label: "Diagnostics" },
    });
  });

  it("names a disconnected remote and offers Remote Servers", () => {
    const reason = resolveInboxPartialReason(withRemote("unavailable", false), environments);
    expect(reason).toEqual({ kind: "offline", labels: ["Remote Box"], allRemote: true });
    expect(describeInboxPartialReason(reason!)).toEqual({
      message: "Remote Box is not connected, so its agents may be missing or out of date.",
      action: { to: "remote-servers", label: "Open Remote Servers" },
    });
  });

  it("calls only an unavailable environment not connected", () => {
    for (const status of [
      "degraded",
      "storage-changed",
      "recovery-required",
      "configuration-error",
    ] as const) {
      const reason = resolveInboxPartialReason(withRemote(status, true), environments);
      expect(reason, status).toEqual({
        kind: "needs-attention",
        labels: ["Remote Box"],
        environmentId: REMOTE,
      });
      expect(describeInboxPartialReason(reason!), status).toEqual({
        message: "Remote Box needs attention, so its agents may be missing or out of date.",
        action: { to: "environment", environmentId: REMOTE, label: "Show in Environments" },
      });
    }
    expect(resolveInboxPartialReason(withRemote("unavailable", true), environments)?.kind).toBe(
      "offline",
    );
  });

  it("classifies transport-disconnected degraded as offline, reconnecting degraded as reconnecting, and sync-error degraded as needs-attention", () => {
    const disconnected = summary({
      desiredEnvironmentCount: 2,
      canShowEmptyProjects: false,
      statuses: [
        { environmentId: ENV, status: "live", hasSnapshot: true, error: null },
        {
          environmentId: REMOTE,
          status: "degraded",
          degradedCause: "disconnected",
          hasSnapshot: true,
          error: null,
        },
      ],
    });
    const disconnectedReason = resolveInboxPartialReason(disconnected, environments);
    expect(disconnectedReason).toEqual({
      kind: "offline",
      labels: ["Remote Box"],
      allRemote: true,
    });
    expect(describeInboxPartialReason(disconnectedReason!)).toEqual({
      message: "Remote Box is not connected, so its agents may be missing or out of date.",
      action: { to: "remote-servers", label: "Open Remote Servers" },
    });

    const reconnecting = summary({
      desiredEnvironmentCount: 2,
      canShowEmptyProjects: false,
      statuses: [
        { environmentId: ENV, status: "live", hasSnapshot: true, error: null },
        {
          environmentId: REMOTE,
          status: "degraded",
          degradedCause: "reconnecting",
          hasSnapshot: true,
          error: null,
        },
      ],
    });
    expect(resolveInboxPartialReason(reconnecting, environments)).toEqual({
      kind: "reconnecting",
      labels: ["Remote Box"],
    });

    const syncError = summary({
      desiredEnvironmentCount: 2,
      canShowEmptyProjects: false,
      statuses: [
        { environmentId: ENV, status: "live", hasSnapshot: true, error: null },
        {
          environmentId: REMOTE,
          status: "degraded",
          degradedCause: "sync-error",
          hasSnapshot: true,
          error: "Could not synchronize environment data.",
        },
      ],
    });
    const syncErrorReason = resolveInboxPartialReason(syncError, environments);
    expect(syncErrorReason).toEqual({
      kind: "needs-attention",
      labels: ["Remote Box"],
      environmentId: REMOTE,
    });
    expect(describeInboxPartialReason(syncErrorReason!)).toEqual({
      message: "Remote Box needs attention, so its agents may be missing or out of date.",
      action: { to: "environment", environmentId: REMOTE, label: "Show in Environments" },
    });

    // Connected server whose first shell subscription failed (no prior snapshot -> status: unavailable, degradedCause: sync-error).
    const firstSyncError = summary({
      desiredEnvironmentCount: 2,
      canShowEmptyProjects: false,
      statuses: [
        { environmentId: ENV, status: "live", hasSnapshot: true, error: null },
        {
          environmentId: REMOTE,
          status: "unavailable",
          degradedCause: "sync-error",
          hasSnapshot: false,
          error: "Could not synchronize environment data.",
        },
      ],
    });
    expect(resolveInboxPartialReason(firstSyncError, environments)).toEqual({
      kind: "needs-attention",
      labels: ["Remote Box"],
      environmentId: REMOTE,
    });
  });

  it("attributes offline last-known working to each agent's own status rather than the host chat", () => {
    const projectId = "proj-1" as Parameters<
      typeof buildAgentRows
    >[0]["shells"][number]["projectId"];
    const baseThread = {
      environmentId: REMOTE,
      projectId,
      kind: "workspace" as const,
      hostThreadId: null,
      archivedAt: null,
      branch: null,
      updatedAt: "2026-10-27T10:00:00.000Z",
      lastActivityAt: "2026-10-27T10:00:00.000Z",
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      hasActionableProposedPlan: false,
      interactionMode: "default" as const,
      latestTurn: null,
      conversationPreview: null,
      codeReview: false,
    };
    const rows = buildAgentRows({
      shells: [
        // 1. Running chat hosting a finished AI terminal: chat is working, terminal is done (NOT working).
        {
          ...baseThread,
          id: ThreadId.make("chat-running"),
          title: "Running chat",
          session: { status: "running", providerName: "codex" } as never,
        } as never,
        // 2. Starting chat: counts as last known working.
        {
          ...baseThread,
          id: ThreadId.make("chat-starting"),
          title: "Starting chat",
          session: { status: "starting", providerName: "codex" } as never,
        } as never,
        // 3. Running chat awaiting approval: pending approval takes precedence, NOT working.
        {
          ...baseThread,
          id: ThreadId.make("chat-approval"),
          title: "Approval chat",
          hasPendingApprovals: true,
          session: { status: "running", providerName: "codex" } as never,
        } as never,
      ],
      terminals: [
        {
          environmentId: REMOTE,
          rows: [
            {
              threadId: "chat-running",
              terminalId: "term-done",
              label: "Codex CLI",
              command: { label: "codex", activity: { driverKind: "codex" } },
              agentStatus: {
                state: "done",
                observedAt: "2026-10-27T10:00:00.000Z",
                ageMs: 1_000,
              },
            } as never,
          ],
        },
      ],
      projectTitleById: new Map([[projectId, "Repo"]]),
      environmentLabelById: new Map([[REMOTE, "Remote Box"]]),
      availabilityByEnvironmentId: new Map([[REMOTE, "degraded"]]),
      freshness: {
        now: Date.parse("2026-10-27T10:05:00.000Z"),
        evidenceAt: () => Date.parse("2026-10-27T10:00:00.000Z"),
      },
    });
    expect(rows).toHaveLength(4);
    expect(rows.find((entry) => entry.terminalId === "term-done")?.lastKnownGroup).toBe("done");
    expect(rows.find((entry) => entry.shell.id === "chat-approval")?.lastKnownGroup).toBe(
      "blocked",
    );
    expect(rows.find((entry) => entry.shell.id === "chat-starting")?.lastKnownGroup).toBe(
      "working",
    );
    expect(
      rows.find((entry) => entry.shell.id === "chat-running" && entry.terminalId === null)
        ?.lastKnownGroup,
    ).toBe("working");

    const unknown = summarizeInboxUnknownRows(rows);
    expect(unknown).toMatchObject({
      total: 4,
      offline: 4,
      offlineLastWorking: 2,
      message: "4 agents have unknown status (4 offline (2 last known: working))",
    });

    // A connected environment experiencing a shell sync error labels cached rows "unavailable"
    // ("status unavailable"), never "offline", so the Inbox banner and unknown summary agree.
    const syncErrorRows = buildAgentRows({
      shells: [
        {
          ...baseThread,
          id: ThreadId.make("chat-sync-error"),
          title: "Sync error chat",
          session: { status: "running", providerName: "codex" } as never,
        } as never,
      ],
      projectTitleById: new Map([[projectId, "Repo"]]),
      environmentLabelById: new Map([[REMOTE, "Remote Box"]]),
      availabilityByEnvironmentId: new Map([[REMOTE, "degraded"]]),
      degradedCauseByEnvironmentId: new Map([[REMOTE, "sync-error"]]),
      freshness: {
        now: Date.parse("2026-10-27T10:05:00.000Z"),
        evidenceAt: () => Date.parse("2026-10-27T10:00:00.000Z"),
      },
    });
    expect(syncErrorRows[0]?.unknownReason).toBe("unavailable");
    expect(summarizeInboxUnknownRows(syncErrorRows)).toMatchObject({
      total: 1,
      offline: 0,
      unavailable: 1,
      message: "1 agent has unknown status (1 status unavailable)",
    });
  });

  it("includes every non-live environment across needs-attention, offline, and reconnecting while keeping the highest-priority action", () => {
    const STAGING = EnvironmentId.make("env-3");
    const allEnvs = new Map([
      [ENV, { label: "Local", remote: false }],
      [REMOTE, { label: "Remote Box", remote: true }],
      [STAGING, { label: "Staging", remote: true }],
    ]);
    const reason = resolveInboxPartialReason(
      summary({
        desiredEnvironmentCount: 3,
        canShowEmptyProjects: false,
        statuses: [
          { environmentId: ENV, status: "unavailable", hasSnapshot: false, error: null },
          { environmentId: REMOTE, status: "storage-changed", hasSnapshot: true, error: null },
          { environmentId: STAGING, status: "synchronizing", hasSnapshot: true, error: null },
        ],
      }),
      allEnvs,
    );
    expect(reason).toEqual({
      kind: "needs-attention",
      labels: ["Remote Box"],
      environmentId: REMOTE,
      offlineLabels: ["Local"],
      reconnectingLabels: ["Staging"],
    });
    const notice = describeInboxPartialReason(reason!);
    expect(notice.action).toEqual({
      to: "environment",
      environmentId: REMOTE,
      label: "Show in Environments",
    });
    expect(notice.message).toContain("Remote Box");
    expect(notice.message).toContain("Local");
    expect(notice.message).toContain("Staging");
  });

  it("puts an environment that needs attention before a disconnected one and names every affected server", () => {
    const reason = resolveInboxPartialReason(
      summary({
        desiredEnvironmentCount: 2,
        canShowEmptyProjects: false,
        statuses: [
          { environmentId: ENV, status: "unavailable", hasSnapshot: false, error: null },
          { environmentId: REMOTE, status: "recovery-required", hasSnapshot: true, error: null },
        ],
      }),
      environments,
    );
    expect(reason?.kind).toBe("needs-attention");
    expect(reason?.kind === "needs-attention" ? reason.offlineLabels : undefined).toEqual([
      "Local",
    ]);
    expect(
      describeInboxPartialReason({
        kind: "needs-attention",
        labels: ["Local", "Remote Box"],
        environmentId: ENV,
      }).message,
    ).toBe("Local and Remote Box need attention, so their agents may be missing or out of date.");
  });

  it("sends an offline local environment to Diagnostics and names several servers", () => {
    expect(
      describeInboxPartialReason({ kind: "offline", labels: ["Local", "WSL"], allRemote: false }),
    ).toEqual({
      message: "Local and WSL are not connected, so their agents may be missing or out of date.",
      action: { to: "diagnostics", label: "Diagnostics" },
    });
  });

  it("reports a reconnecting remote without an action", () => {
    for (const [status, hasSnapshot] of [
      ["synchronizing", true],
      ["live", false],
    ] as const) {
      const reason = resolveInboxPartialReason(withRemote(status, hasSnapshot), environments);
      expect(reason).toEqual({ kind: "reconnecting", labels: ["Remote Box"] });
      expect(describeInboxPartialReason(reason!)).toEqual({
        message: "Remote Box is reconnecting, so its agents may be out of date.",
        action: null,
      });
    }
  });

  it("has no reason for complete data", () => {
    expect(resolveInboxPartialReason(summary(), environments)).toBeNull();
  });
});

describe("inbox tile selection", () => {
  const none = { all: 1, attention: 0, working: 1, done: 0 };
  const some = { all: 2, attention: 1, working: 1, done: 0 };

  it("keeps a persisted tile and settles nothing", () => {
    expect(
      resolveInboxSelection({ persisted: "done", counts: some, dataState: "complete" }),
    ).toEqual({ category: "done", settle: null });
  });

  it("shows Needs Attention while an agent needs attention, saving it only on complete data", () => {
    expect(resolveInboxSelection({ persisted: null, counts: some, dataState: "partial" })).toEqual({
      category: "attention",
      settle: null,
    });
    expect(resolveInboxSelection({ persisted: null, counts: some, dataState: "complete" })).toEqual(
      { category: "attention", settle: "attention" },
    );
  });

  it("settles All Agents only on complete data", () => {
    expect(resolveInboxSelection({ persisted: null, counts: none, dataState: "complete" })).toEqual(
      { category: "all", settle: "all" },
    );
    for (const dataState of ["loading", "partial"] as const) {
      expect(resolveInboxSelection({ persisted: null, counts: none, dataState })).toEqual({
        category: "all",
        settle: null,
      });
    }
  });

  it("does not settle from loading data even with attention agents", () => {
    expect(resolveInboxSelection({ persisted: null, counts: some, dataState: "loading" })).toEqual({
      category: "all",
      settle: null,
    });
  });
});

describe("opening an inbox agent", () => {
  it("opens a chat row's host chat on its own route", () => {
    const target = resolveInboxOpenTarget(row("chat", "done"));
    expect(target).toEqual({
      hostRef: scopeThreadRef(ENV, ThreadId.make("chat")),
      surface: { kind: "host" },
    });
    expect(inboxTargetSurfaceId(target)).toBe(HOST_SURFACE_ID);
  });

  it("opens a chat panel thread on its host thread", () => {
    const panel = row("panel-1", "working", {
      shell: {
        kind: "panel",
        hostThreadId: ThreadId.make("host-1"),
        title: "Panel — Codex",
        updatedAt: "2026-10-27T10:00:00.000Z",
      },
    });
    const target = resolveInboxOpenTarget(panel);
    expect(target).toEqual({
      hostRef: scopeThreadRef(ENV, ThreadId.make("host-1")),
      surface: { kind: "panel", threadId: ThreadId.make("panel-1"), label: "Codex" },
    });
    expect(inboxTargetSurfaceId(target)).toBe("chat:panel-1");
  });

  it("opens a terminal row's AI terminal by its id", () => {
    const hostRef = scopeThreadRef(ENV, ThreadId.make("host-2"));
    const terminal = row("host-2", "unknown", {
      ref: hostRef,
      key: `${scopedThreadKey(hostRef)}#terminal:term-7`,
      terminalId: "term-7",
    });
    const target = resolveInboxOpenTarget(terminal);
    expect(target).toEqual({ hostRef, surface: { kind: "terminal", terminalId: "term-7" } });
    expect(inboxTargetSurfaceId(target)).toBe("terminal:term-7");
  });

  it("marks the row current only when its host is routed and its surface focused", () => {
    const target = resolveInboxOpenTarget(row("chat", "done"));
    const hostKey = scopedThreadKey(target.hostRef);
    expect(isInboxRowCurrent(target, hostKey, HOST_SURFACE_ID)).toBe(true);
    expect(isInboxRowCurrent(target, hostKey, "terminal:term-1")).toBe(false);
    expect(isInboxRowCurrent(target, "env-1:other", HOST_SURFACE_ID)).toBe(false);
    expect(isInboxRowCurrent(target, null, null)).toBe(false);
  });
});
