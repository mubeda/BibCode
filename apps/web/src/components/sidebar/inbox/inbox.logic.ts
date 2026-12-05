import { scopedThreadKey, scopeThreadRef } from "@bibcode/client-runtime/environment";
import type { EnvironmentShellSummary } from "@bibcode/client-runtime/state/shell";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@bibcode/contracts";

import { panelProviderLabel } from "../../../centerPanelAdoption";
import { HOST_SURFACE_ID } from "../../../centerPanelStore";
import type { InboxCategory } from "../../../uiStateStore";
import type { AgentGroupId, AgentRow, AgentUnknownReason } from "../agentsSection.logic";

/** The fields of an `AgentRow` the Inbox's pure logic reads. */
export type InboxAgentRowFields = Pick<AgentRow, "key" | "ref" | "group" | "terminalId"> & {
  readonly unknownReason?: AgentUnknownReason | null;
  readonly lastKnownGroup?: AgentGroupId | null;
  readonly shell: Pick<AgentRow["shell"], "kind" | "hostThreadId" | "title" | "updatedAt"> & {
    readonly session?: { readonly status: string } | null;
    readonly hasPendingApprovals?: boolean;
    readonly hasPendingUserInput?: boolean;
  };
};

export interface InboxCategoryDefinition {
  readonly id: InboxCategory;
  readonly label: string;
  /** The status groups the tile lists; null lists every row, `unknown` included. */
  readonly groups: ReadonlyArray<AgentGroupId> | null;
}

/** The confirmed tile mapping (#186). `unknown` rows appear only under All Agents. */
export const INBOX_CATEGORIES = [
  { id: "all", label: "All Agents", groups: null },
  { id: "attention", label: "Needs Attention", groups: ["blocked", "waiting"] },
  { id: "working", label: "Working", groups: ["working"] },
  { id: "done", label: "Done", groups: ["done"] },
] as const satisfies ReadonlyArray<InboxCategoryDefinition>;

export type InboxCategoryCounts = Readonly<Record<InboxCategory, number>>;

function categoryOf(group: AgentGroupId): InboxCategory | null {
  switch (group) {
    case "blocked":
    case "waiting":
      return "attention";
    case "working":
      return "working";
    case "done":
      return "done";
    default:
      return null;
  }
}

export function countInboxCategories(
  rows: ReadonlyArray<Pick<InboxAgentRowFields, "group">>,
): InboxCategoryCounts {
  const counts = { all: rows.length, attention: 0, working: 0, done: 0 };
  for (const row of rows) {
    const category = categoryOf(row.group);
    if (category !== null) counts[category] += 1;
  }
  return counts;
}

function compareByRecentActivity(left: InboxAgentRowFields, right: InboxAgentRowFields): number {
  const order = Date.parse(right.shell.updatedAt) - Date.parse(left.shell.updatedAt);
  if (order !== 0) return order;
  return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
}

/** The rows a tile lists, most recent activity first. */
export function selectInboxRows<Row extends InboxAgentRowFields>(
  rows: ReadonlyArray<Row>,
  category: InboxCategory,
): ReadonlyArray<Row> {
  const selected =
    category === "all" ? [...rows] : rows.filter((row) => categoryOf(row.group) === category);
  return selected.sort(compareByRecentActivity);
}

/** The unknown-status rows, most recent activity first. */
export function selectInboxUnknownRows<Row extends InboxAgentRowFields>(
  rows: ReadonlyArray<Row>,
): ReadonlyArray<Row> {
  return rows.filter((row) => row.group === "unknown").sort(compareByRecentActivity);
}

export interface InboxUnknownSummary {
  readonly total: number;
  readonly offline: number;
  readonly offlineLastWorking: number;
  readonly stale: number;
  readonly unavailable: number;
  readonly message: string;
}

function isLastKnownWorking(row: InboxAgentRowFields): boolean {
  if (row.lastKnownGroup !== undefined) {
    return row.lastKnownGroup === "working";
  }
  if (row.terminalId !== null) return false;
  if (row.shell.hasPendingApprovals || row.shell.hasPendingUserInput) return false;
  const status = row.shell.session?.status;
  return status === "running" || status === "starting";
}

/**
 * Reconciles `All Agents` with `Needs Attention` + `Working` + `Done` by summarizing
 * every `unknown` row and why its live status is unverified (#449).
 */
export function summarizeInboxUnknownRows(
  rows: ReadonlyArray<InboxAgentRowFields>,
): InboxUnknownSummary | null {
  let total = 0;
  let offline = 0;
  let offlineLastWorking = 0;
  let stale = 0;
  let unavailable = 0;
  for (const row of rows) {
    if (row.group !== "unknown") continue;
    total += 1;
    if (row.unknownReason === "offline") {
      offline += 1;
      if (isLastKnownWorking(row)) offlineLastWorking += 1;
    } else if (row.unknownReason === "stale") {
      stale += 1;
    } else if (row.unknownReason === "unavailable") {
      unavailable += 1;
    }
  }
  if (total === 0) return null;

  const parts: string[] = [];
  if (offline > 0) {
    if (offlineLastWorking === offline) {
      parts.push(`${offline} offline, last known: working`);
    } else if (offlineLastWorking > 0) {
      parts.push(`${offline} offline (${offlineLastWorking} last known: working)`);
    } else {
      parts.push(`${offline} offline`);
    }
  }
  if (stale > 0) {
    parts.push(`${stale} no update`);
  }
  if (unavailable > 0) {
    parts.push(`${unavailable} status unavailable`);
  }
  const hasInlineComma = parts.some((part) => part.includes(","));
  const breakdown = parts.length > 0 ? ` (${parts.join(hasInlineComma ? "; " : ", ")})` : "";
  const subject = total === 1 ? "1 agent has" : `${total} agents have`;
  return {
    total,
    offline,
    offlineLastWorking,
    stale,
    unavailable,
    message: `${subject} unknown status${breakdown}`,
  };
}

/**
 * How far the agent lists can be trusted. `partial` covers an offline,
 * reconnecting or still-synchronizing environment (its rows may be missing or
 * stale) and an unreadable saved-server catalog. `failed` means the connection
 * runtime could not start, so the lists never load.
 */
export type InboxDataState = "loading" | "failed" | "partial" | "complete";

export function resolveInboxDataState(summary: EnvironmentShellSummary): InboxDataState {
  if (!summary.catalogReady) return summary.catalogFailed === true ? "failed" : "loading";
  if (!summary.hasSnapshot && summary.statuses.some(isTransientStatus)) return "loading";
  const complete =
    summary.catalogHealth.status === "ready" &&
    summary.statuses.every((status) => status.status === "live" && status.hasSnapshot);
  return complete ? "complete" : "partial";
}

function isTransientStatus(status: EnvironmentShellSummary["statuses"][number]): boolean {
  return status.status === "starting" || status.status === "synchronizing";
}

export interface InboxEnvironmentInfo {
  readonly label: string;
  /** A saved remote server, which Remote Servers settings can reconnect. */
  readonly remote: boolean;
}

/**
 * Environment states whose data needs the user (storage moved, recovery, or a
 * configuration error), as opposed to a lost connection. Cached `"degraded"`
 * states are classified by their explicit `degradedCause` when present.
 */
const NEEDS_ATTENTION_STATUSES: ReadonlySet<string> = new Set([
  "storage-changed",
  "recovery-required",
  "configuration-error",
]);

/** Why the lists are partial, most actionable first, naming every non-live environment (#449). */
export type InboxPartialReason =
  | { readonly kind: "catalog" }
  | {
      readonly kind: "needs-attention";
      readonly labels: ReadonlyArray<string>;
      /** The first such environment, which the action selects in Environments. */
      readonly environmentId: EnvironmentId;
      readonly offlineLabels?: ReadonlyArray<string>;
      readonly reconnectingLabels?: ReadonlyArray<string>;
    }
  | {
      readonly kind: "offline";
      readonly labels: ReadonlyArray<string>;
      readonly allRemote: boolean;
      readonly reconnectingLabels?: ReadonlyArray<string>;
    }
  | { readonly kind: "reconnecting"; readonly labels: ReadonlyArray<string> };

export function resolveInboxPartialReason(
  summary: EnvironmentShellSummary,
  environmentById: ReadonlyMap<string, InboxEnvironmentInfo>,
): InboxPartialReason | null {
  if (summary.catalogHealth.status !== "ready") return { kind: "catalog" };
  const needsAttention: Array<{ readonly environmentId: EnvironmentId; readonly label: string }> =
    [];
  const offline: InboxEnvironmentInfo[] = [];
  const reconnecting: InboxEnvironmentInfo[] = [];
  for (const status of summary.statuses) {
    if (status.status === "live" && status.hasSnapshot) continue;
    const info = environmentById.get(status.environmentId) ?? { label: "", remote: false };
    if (status.status === "degraded") {
      if (status.degradedCause === "disconnected") {
        offline.push(info);
      } else if (status.degradedCause === "reconnecting") {
        reconnecting.push(info);
      } else {
        needsAttention.push({ environmentId: status.environmentId, label: info.label });
      }
    } else if (NEEDS_ATTENTION_STATUSES.has(status.status)) {
      needsAttention.push({ environmentId: status.environmentId, label: info.label });
    } else if (status.status === "unavailable") {
      if (status.degradedCause === "sync-error") {
        needsAttention.push({ environmentId: status.environmentId, label: info.label });
      } else {
        offline.push(info);
      }
    } else {
      reconnecting.push(info);
    }
  }
  const offlineLabels = offline.map((info) => info.label);
  const reconnectingLabels = reconnecting.map((info) => info.label);
  const [firstNeedingAttention] = needsAttention;
  if (firstNeedingAttention !== undefined) {
    return {
      kind: "needs-attention",
      labels: needsAttention.map((entry) => entry.label),
      environmentId: firstNeedingAttention.environmentId,
      ...(offlineLabels.length > 0 ? { offlineLabels } : {}),
      ...(reconnectingLabels.length > 0 ? { reconnectingLabels } : {}),
    };
  }
  if (offline.length > 0) {
    return {
      kind: "offline",
      labels: offlineLabels,
      allRemote: offline.every((info) => info.remote),
      ...(reconnectingLabels.length > 0 ? { reconnectingLabels } : {}),
    };
  }
  if (reconnecting.length > 0) {
    return { kind: "reconnecting", labels: reconnectingLabels };
  }
  return null;
}

export type InboxPartialAction =
  | { readonly to: "remote-servers" | "diagnostics"; readonly label: string }
  /** Switches the panel to Environments with this environment selected on the rail. */
  | { readonly to: "environment"; readonly environmentId: EnvironmentId; readonly label: string };

export interface InboxPartialNotice {
  readonly message: string;
  /** Where the user can fix it; reconnecting needs no action. */
  readonly action: InboxPartialAction | null;
}

function formatServerList(labels: ReadonlyArray<string>): string {
  const named = labels.map((label) => label.trim()).filter((label) => label.length > 0);
  if (named.length === 0) {
    return labels.length === 1 ? "A server" : `${labels.length} servers`;
  }
  if (named.length === 1) return named[0]!;
  if (named.length === 2) return `${named[0]} and ${named[1]}`;
  return `${named.slice(0, -1).join(", ")}, and ${named[named.length - 1]}`;
}

function serverStateClause(labels: ReadonlyArray<string>, singularState: string): string {
  const subject = formatServerList(labels);
  const state =
    labels.length === 1
      ? singularState
      : singularState.replace(/^is /u, "are ").replace(/^needs /u, "need ");
  return `${subject} ${state}`;
}

function joinClauses(clauses: ReadonlyArray<string>): string {
  if (clauses.length <= 1) return clauses[0] ?? "";
  if (clauses.length === 2) return `${clauses[0]}, and ${clauses[1]}`;
  return `${clauses.slice(0, -1).join("; ")}; and ${clauses[clauses.length - 1]}`;
}

export function describeInboxPartialReason(reason: InboxPartialReason): InboxPartialNotice {
  switch (reason.kind) {
    case "catalog":
      return {
        message: "Saved servers couldn't be read, so their agents aren't listed.",
        action: { to: "diagnostics", label: "Diagnostics" },
      };
    case "needs-attention": {
      const clauses = [serverStateClause(reason.labels, "needs attention")];
      if (reason.offlineLabels && reason.offlineLabels.length > 0) {
        clauses.push(serverStateClause(reason.offlineLabels, "is not connected"));
      }
      if (reason.reconnectingLabels && reason.reconnectingLabels.length > 0) {
        clauses.push(serverStateClause(reason.reconnectingLabels, "is reconnecting"));
      }
      const totalServers =
        reason.labels.length +
        (reason.offlineLabels?.length ?? 0) +
        (reason.reconnectingLabels?.length ?? 0);
      const pronoun = totalServers === 1 ? "its" : "their";
      return {
        message: `${joinClauses(clauses)}, so ${pronoun} agents may be missing or out of date.`,
        action: {
          to: "environment",
          environmentId: reason.environmentId,
          label: "Show in Environments",
        },
      };
    }
    case "offline": {
      const clauses = [serverStateClause(reason.labels, "is not connected")];
      if (reason.reconnectingLabels && reason.reconnectingLabels.length > 0) {
        clauses.push(serverStateClause(reason.reconnectingLabels, "is reconnecting"));
      }
      const totalServers = reason.labels.length + (reason.reconnectingLabels?.length ?? 0);
      const pronoun = totalServers === 1 ? "its" : "their";
      return {
        message: `${joinClauses(clauses)}, so ${pronoun} agents may be missing or out of date.`,
        action: reason.allRemote
          ? { to: "remote-servers", label: "Open Remote Servers" }
          : { to: "diagnostics", label: "Diagnostics" },
      };
    }
    case "reconnecting": {
      const pronoun = reason.labels.length === 1 ? "its" : "their";
      return {
        message: `${serverStateClause(reason.labels, "is reconnecting")}, so ${pronoun} agents may be out of date.`,
        action: null,
      };
    }
  }
}

/**
 * The tile to show and, when the default has settled, the tile to persist.
 * With nothing persisted the Inbox shows Needs Attention while any agent needs
 * attention, else All Agents, and saves that default only from complete data:
 * a server that has not reported could change the answer.
 */
export function resolveInboxSelection(input: {
  readonly persisted: InboxCategory | null;
  readonly counts: InboxCategoryCounts;
  readonly dataState: InboxDataState;
}): { readonly category: InboxCategory; readonly settle: InboxCategory | null } {
  if (input.persisted !== null) return { category: input.persisted, settle: null };
  if (input.dataState === "loading" || input.dataState === "failed") {
    return { category: "all", settle: null };
  }
  const category = input.counts.attention > 0 ? "attention" : "all";
  return { category, settle: input.dataState === "complete" ? category : null };
}

export type InboxOpenSurface =
  | { readonly kind: "host" }
  | {
      readonly kind: "panel";
      readonly threadId: ThreadId;
      /** The tab label: the panel's provider when its title names one. */
      readonly label: string;
    }
  | { readonly kind: "terminal"; readonly terminalId: string };

export interface InboxOpenTarget {
  /** The thread whose route and center layout show the agent. */
  readonly hostRef: ScopedThreadRef;
  readonly surface: InboxOpenSurface;
}

export function resolveInboxOpenTarget(row: InboxAgentRowFields): InboxOpenTarget {
  if (row.terminalId !== null) {
    return { hostRef: row.ref, surface: { kind: "terminal", terminalId: row.terminalId } };
  }
  const hostThreadId = row.shell.hostThreadId;
  if (row.shell.kind === "panel" && hostThreadId !== undefined) {
    return {
      hostRef: scopeThreadRef(row.ref.environmentId, hostThreadId),
      surface: {
        kind: "panel",
        threadId: row.ref.threadId,
        label: panelProviderLabel(row.shell.title) ?? row.shell.title,
      },
    };
  }
  return { hostRef: row.ref, surface: { kind: "host" } };
}

export function inboxTargetSurfaceId(target: InboxOpenTarget): string {
  switch (target.surface.kind) {
    case "terminal":
      return `terminal:${target.surface.terminalId}`;
    case "panel":
      return `chat:${target.surface.threadId}`;
    case "host":
      return HOST_SURFACE_ID;
  }
}

/** Whether the main area shows this agent: its host is routed and its surface focused. */
export function isInboxRowCurrent(
  target: InboxOpenTarget,
  routeThreadKey: string | null,
  focusedSurfaceId: string | null,
): boolean {
  return (
    routeThreadKey === scopedThreadKey(target.hostRef) &&
    focusedSurfaceId === inboxTargetSurfaceId(target)
  );
}
