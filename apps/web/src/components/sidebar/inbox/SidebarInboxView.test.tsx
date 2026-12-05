// @vitest-environment happy-dom

import { EnvironmentId, ThreadId } from "@bibcode/contracts";
import { scopeThreadRef, scopedThreadKey } from "@bibcode/client-runtime/environment";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { AgentRow } from "../agentsSection.logic";

const mockInboxState: {
  rows: ReadonlyArray<AgentRow>;
  dataState: "loading" | "failed" | "partial" | "complete";
  partialReason: ReturnType<typeof import("./inbox.logic").resolveInboxPartialReason>;
} = {
  rows: [],
  dataState: "failed",
  partialReason: null,
};

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
  useParams: () => null,
}));
vi.mock("../../../centerPanelActions", () => ({
  usePanelThreadOpener: () => ({ openPanelThread: vi.fn() }),
}));
vi.mock("../../ui/sidebar", () => ({
  SidebarContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SidebarGroup: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SidebarMenu: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SidebarMenuItem: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SidebarMenuButton: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) => (
    <button type="button" onClick={onClick}>
      {children}
    </button>
  ),
  SidebarMenuAction: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  useSidebar: () => ({ isMobile: false, setOpenMobile: vi.fn() }),
}));
vi.mock("./useInboxAgentRows", () => ({
  useInboxAgentRows: () => mockInboxState,
}));

import { SidebarInboxView } from "./SidebarInboxView";

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe("SidebarInboxView when the connection runtime failed", () => {
  it("shows the failure with a Reload that calls its handler instead of loading agents", async () => {
    mockInboxState.rows = [];
    mockInboxState.dataState = "failed";
    mockInboxState.partialReason = null;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const onReload = vi.fn();
    await act(async () => root!.render(<SidebarInboxView onReload={onReload} />));

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Connections could not start",
    );
    expect(container.textContent).not.toContain("Loading agents");
    // Beside the error, no tile may announce itself as loading or claim a count.
    expect(container.querySelector('[data-testid^="inbox-tile-"]')).toBeNull();
    const reload = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Reload",
    );
    expect(reload, "the Reload button").toBeDefined();
    await act(async () => reload!.click());
    expect(onReload).toHaveBeenCalledOnce();
  });

  it("renders the unknown-status summary row and filters to unknown agents when toggled", async () => {
    const envId = EnvironmentId.make("env-1");
    const makeRow = (
      id: string,
      group: AgentRow["group"],
      unknownReason: AgentRow["unknownReason"],
      sessionStatus: "running" | "ready" = "ready",
    ): AgentRow => {
      const ref = scopeThreadRef(envId, ThreadId.make(id));
      return {
        key: scopedThreadKey(ref),
        ref,
        shell: {
          environmentId: envId,
          id: ThreadId.make(id),
          projectId: "proj-1" as AgentRow["shell"]["projectId"],
          title: id,
          kind: "workspace",
          archivedAt: null,
          updatedAt: "2026-10-27T10:00:00.000Z",
          session: { status: sessionStatus } as AgentRow["shell"]["session"],
        } as AgentRow["shell"],
        branch: null,
        group,
        pill: null,
        unknownReason,
        terminalId: null,
        environmentLabel: "Remote Box",
        environmentLive: unknownReason !== "offline",
        environmentStatus: unknownReason === "offline" ? "degraded" : "live",
        projectTitle: "Repo",
        providerDriverKind: null,
        providerLabel: null,
        previewLine: null,
        searchText: id,
      };
    };
    mockInboxState.rows = [
      makeRow("done-agent", "done", null),
      makeRow("offline-worker", "unknown", "offline", "running"),
      makeRow("stale-worker", "unknown", "stale", "running"),
    ];
    mockInboxState.dataState = "partial";
    mockInboxState.partialReason = null;

    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(<SidebarInboxView />));

    const summary = container.querySelector('[data-testid="inbox-unknown-summary"]');
    expect(summary?.textContent).toContain(
      "2 agents have unknown status (1 offline, last known: working; 1 no update)",
    );
    expect(container.textContent).toContain("done-agent");

    const filterBtn = container.querySelector(
      '[data-testid="inbox-unknown-filter"]',
    ) as HTMLButtonElement | null;
    expect(filterBtn).not.toBeNull();
    // Switch to Done first, then toggle Unknown view: Done tile must deselect, Show older hides,
    // and clicking "Show all" returns to the All Agents category rather than Done.
    const doneTile = container.querySelector(
      '[data-testid="inbox-tile-done"]',
    ) as HTMLButtonElement;
    await act(async () => doneTile.click());
    expect(doneTile.getAttribute("aria-pressed")).toBe("true");

    await act(async () => filterBtn!.click());

    expect(container.textContent).not.toContain("done-agent");
    expect(container.textContent).toContain("offline-worker");
    expect(container.textContent).toContain("stale-worker");
    expect(doneTile.getAttribute("aria-pressed")).toBe("false");
    expect(
      container.querySelector('[data-testid="inbox-tile-all"]')?.getAttribute("aria-pressed"),
    ).toBe("false");
    expect(filterBtn!.textContent).toBe("Show all");

    await act(async () => filterBtn!.click());
    expect(
      container.querySelector('[data-testid="inbox-tile-all"]')?.getAttribute("aria-pressed"),
    ).toBe("true");
    expect(container.textContent).toContain("done-agent");
    expect(container.textContent).toContain("offline-worker");
  });
});
