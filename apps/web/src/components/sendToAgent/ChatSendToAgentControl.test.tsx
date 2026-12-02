// @vitest-environment happy-dom

import { EnvironmentId, ProjectId, ThreadId } from "@bibcode/contracts";
import * as DateTime from "effect/DateTime";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  __resetProviderUsageFallbackConsentForTests,
  setFallbackUsageAccess,
} from "../../state/providerUsageFallbackConsent";

const h = vi.hoisted(() => ({
  shell: null as Record<string, unknown> | null,
  messages: [] as unknown[],
  buttonProps: [] as Array<Record<string, unknown>>,
  liveHints: null as ((row: unknown) => unknown) | null,
  usageData: null as unknown,
  usageQueryRefresh: vi.fn(),
  usageQueryRevalidate: vi.fn(),
  environment: null as {
    serverConfig: {
      environment: { capabilities: { usageAccess: boolean } };
      settings: {
        usageAccess: { claude: "ask" | "allow" | "deny"; codex: "ask" | "allow" | "deny" };
      };
    } | null;
  } | null,
  send: vi.fn(),
  messageReads: 0,
  rowReads: 0,
  menuOpen: false,
}));

vi.mock("~/state/entities", () => ({
  useThreadShell: () => h.shell,
  useThreadMessages: () => {
    h.messageReads += 1;
    return h.messages;
  },
  useProjects: () => [{ id: "project-a", workspaceRoot: "/repo/a" }],
}));
vi.mock("~/state/environments", () => ({
  useEnvironment: () => h.environment,
}));
vi.mock("~/state/query", () => ({
  useEnvironmentQuery: () => ({
    data: h.usageData,
    refresh: h.usageQueryRefresh,
    revalidate: h.usageQueryRevalidate,
  }),
}));
vi.mock("~/state/server", () => ({
  serverEnvironment: { providerUsage: () => null },
}));
vi.mock("~/state/sendRequests", () => ({ useSendRequest: () => h.send }));
vi.mock("../agents/useAgentRows", () => ({
  useAgentRows: () => {
    h.rowReads += 1;
    return [];
  },
}));
vi.mock("./SendToAgentButton", () => ({
  SendToAgentButton: (props: Record<string, unknown>) => {
    h.buttonProps.push(props);
    const renderLive = props["renderLive"] as
      | undefined
      | ((
          render: (live: {
            source: { messages: unknown[] };
            hintFor: (row: unknown) => unknown;
          }) => ReactNode,
        ) => ReactNode);
    return (
      <span data-send-to-agent>
        {h.menuOpen
          ? renderLive?.((live) => {
              h.liveHints = live.hintFor;
              return <b data-live>{live.source.messages.length}</b>;
            })
          : null}
      </span>
    );
  },
}));

import { ChatSendToAgentControl } from "./ChatSendToAgentControl";

const threadRef = {
  environmentId: EnvironmentId.make("environment-a"),
  threadId: ThreadId.make("panel-1"),
};
const createPanel = vi.fn();
const previewContentFor = vi.fn();

let root: Root;
let container: HTMLDivElement;

function render(serverSupported = true) {
  act(() =>
    root.render(
      <ChatSendToAgentControl
        threadRef={threadRef}
        serverSupported={serverSupported}
        newPanelProvidersFor={() => []}
        createPanel={createPanel}
        revealPanel={() => undefined}
        previewContentFor={previewContentFor}
      />,
    ),
  );
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  if (typeof localStorage !== "undefined" && typeof localStorage.clear === "function") {
    localStorage.clear();
  }
  __resetProviderUsageFallbackConsentForTests();
  h.buttonProps.length = 0;
  h.liveHints = null;
  h.usageData = null;
  h.usageQueryRefresh.mockReset();
  h.usageQueryRevalidate.mockReset();
  h.environment = null;
  h.messageReads = 0;
  h.rowReads = 0;
  h.menuOpen = false;
  h.shell = {
    projectId: ProjectId.make("project-a"),
    title: "API refactor",
    worktreePath: null,
  };
  h.messages = [{ id: "m1", role: "assistant", text: "Done.", streaming: false }];
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("ChatSendToAgentControl", () => {
  it("builds the source from the panel's shell and messages and hands the sender on", () => {
    render();
    const props = h.buttonProps.at(-1)!;
    expect(props["source"]).toMatchObject({
      environmentId: "environment-a",
      threadId: "panel-1",
      terminalId: null,
      projectId: "project-a",
      title: "API refactor",
      checkout: "/repo/a",
      terminalHasText: false,
    });
    expect(props["send"]).toBe(h.send);
    expect(props["createPanel"]).toBe(createPanel);
    expect(props["serverSupported"]).toBe(true);
  });

  it("uses the panel's worktree as its checkout", () => {
    h.shell = { ...h.shell, worktreePath: "/repo/a-worktree" };
    render();
    expect(h.buttonProps.at(-1)!["source"]).toMatchObject({ checkout: "/repo/a-worktree" });
  });

  it("renders nothing until the panel's shell is known", () => {
    h.shell = null;
    render();
    expect(container.querySelector("[data-send-to-agent]")).toBeNull();
  });

  it("passes the missing capability on, so the button can say why it is off", () => {
    render(false);
    expect(h.buttonProps.at(-1)!["serverSupported"]).toBe(false);
  });

  it("reads neither the messages nor the agent list while the menu is closed", () => {
    render();
    h.messages = [...h.messages, { id: "m2", role: "assistant", text: "More.", streaming: true }];
    render();
    expect(h.messageReads).toBe(0);
    expect(h.rowReads).toBe(0);
    expect(container.querySelector("[data-live]")).toBeNull();
  });

  it("reads them once the menu opens, and hands the menu the panel's messages", () => {
    h.menuOpen = true;
    render();
    expect(h.messageReads).toBeGreaterThan(0);
    expect(h.rowReads).toBeGreaterThan(0);
    expect(container.querySelector("[data-live]")?.textContent).toBe("1");
  });

  it("drops cached 100% Claude usage hint immediately while menu is open when consent leaves allow", () => {
    const now = DateTime.makeUnsafe(new Date());
    h.usageData = {
      readAt: now,
      isFetching: false,
      providers: [
        {
          provider: "claude",
          status: "ok",
          session: { usedPercent: 100, windowMinutes: 300, resetsAt: null, resetDescription: null },
          weekly: null,
          fableWeekly: null,
          windowGroups: [],
          planType: null,
          rateLimitResetCredits: null,
          updatedAt: now,
          error: null,
          metadata: {},
        },
      ],
    };
    h.environment = {
      serverConfig: {
        environment: { capabilities: { usageAccess: true } },
        settings: { usageAccess: { claude: "allow", codex: "ask" } },
      },
    };
    const claudeRow = {
      key: "claude-1",
      terminalId: null,
      providerDriverKind: "claudeAgent",
      shell: { session: { status: "ready", lastErrorClass: null } },
    };

    h.menuOpen = true;
    render();
    expect(h.liveHints?.(claudeRow)).toMatchObject({ kind: "usage-limit", text: "Out of usage" });
    expect(h.usageQueryRefresh).not.toHaveBeenCalled();

    // Capable server consent switched away from allow while menu stays open and cached snapshot stays 100%.
    h.environment = {
      serverConfig: {
        environment: { capabilities: { usageAccess: true } },
        settings: { usageAccess: { claude: "deny", codex: "ask" } },
      },
    };
    render();
    expect(h.liveHints?.(claudeRow)).toBeNull();
    expect(h.usageQueryRevalidate).toHaveBeenCalledTimes(1);
    expect(h.usageQueryRefresh).not.toHaveBeenCalled();

    // Older server fallback consent: once a fresh read settles, allow -> ask immediately clears hint and revalidates cache too.
    h.usageQueryRevalidate.mockClear();
    const refreshedAt = DateTime.makeUnsafe(Date.now() + 1_000);
    h.usageData = {
      ...(h.usageData as Record<string, unknown>),
      readAt: refreshedAt,
      providers: [
        {
          ...(h.usageData as { providers: Array<Record<string, unknown>> }).providers[0]!,
          updatedAt: refreshedAt,
        },
      ],
    };
    h.environment = {
      serverConfig: {
        environment: { capabilities: { usageAccess: false } },
        settings: { usageAccess: { claude: "allow", codex: "allow" } },
      },
    };
    act(() => {
      setFallbackUsageAccess(threadRef.environmentId, "claude", "allow");
    });
    render();
    expect(h.liveHints?.(claudeRow)).toMatchObject({ kind: "usage-limit", text: "Out of usage" });

    act(() => {
      setFallbackUsageAccess(threadRef.environmentId, "claude", "ask");
    });
    expect(h.liveHints?.(claudeRow)).toBeNull();
    expect(h.usageQueryRevalidate).toHaveBeenCalledTimes(1);
    expect(h.usageQueryRefresh).not.toHaveBeenCalled();
  });

  it("suppresses stale 100% Claude hint across rapid allow -> deny -> allow while revalidation still returns pre-revocation readAt", () => {
    const nowMs = Date.now();
    const t1 = DateTime.makeUnsafe(nowMs - 60_000);
    const t2 = DateTime.makeUnsafe(nowMs);
    const claudeSnapshot = {
      provider: "claude",
      status: "ok",
      session: { usedPercent: 100, windowMinutes: 300, resetsAt: null, resetDescription: null },
      weekly: null,
      fableWeekly: null,
      windowGroups: [],
      planType: null,
      rateLimitResetCredits: null,
      updatedAt: t1,
      error: null,
      metadata: {},
    };
    h.usageData = {
      readAt: t1,
      isFetching: false,
      providers: [claudeSnapshot],
    };
    h.environment = {
      serverConfig: {
        environment: { capabilities: { usageAccess: true } },
        settings: { usageAccess: { claude: "allow", codex: "ask" } },
      },
    };
    const claudeRow = {
      key: "claude-1",
      terminalId: null,
      providerDriverKind: "claudeAgent",
      shell: { session: { status: "ready", lastErrorClass: null } },
    };

    h.menuOpen = true;
    render();
    expect(h.liveHints?.(claudeRow)).toMatchObject({ kind: "usage-limit", text: "Out of usage" });

    // Revoke allow -> deny, then rapidly flip back deny -> allow while shared query still holds T1.
    h.environment = {
      serverConfig: {
        environment: { capabilities: { usageAccess: true } },
        settings: { usageAccess: { claude: "deny", codex: "ask" } },
      },
    };
    render();
    expect(h.liveHints?.(claudeRow)).toBeNull();

    h.environment = {
      serverConfig: {
        environment: { capabilities: { usageAccess: true } },
        settings: { usageAccess: { claude: "allow", codex: "ask" } },
      },
    };
    render();
    expect(h.liveHints?.(claudeRow)).toBeNull();

    // Once a fresh snapshot (T2) settles, the watermark clears and fresh data drives the hint.
    h.usageData = {
      readAt: t2,
      isFetching: false,
      providers: [{ ...claudeSnapshot, updatedAt: t2 }],
    };
    render();
    expect(h.liveHints?.(claudeRow)).toMatchObject({ kind: "usage-limit", text: "Out of usage" });
  });

  it("keeps 100% Claude Out-of-usage hint suppressed on older servers across revoke -> cache reread with newer readAt and same updatedAt -> re-allow", () => {
    const nowMs = Date.now();
    const u1 = DateTime.makeUnsafe(nowMs - 120_000);
    const t1 = DateTime.makeUnsafe(nowMs - 60_000);
    const t2 = DateTime.makeUnsafe(nowMs - 30_000);
    const u2 = DateTime.makeUnsafe(nowMs);
    const claudeSnapshot = {
      provider: "claude",
      status: "ok",
      session: { usedPercent: 100, windowMinutes: 300, resetsAt: null, resetDescription: null },
      weekly: null,
      fableWeekly: null,
      windowGroups: [],
      planType: null,
      rateLimitResetCredits: null,
      updatedAt: u1,
      error: null,
      metadata: {},
    };
    h.usageData = {
      readAt: t1,
      isFetching: false,
      providers: [claudeSnapshot],
    };
    h.environment = {
      serverConfig: {
        environment: { capabilities: { usageAccess: false } },
        settings: { usageAccess: { claude: "allow", codex: "allow" } },
      },
    };
    act(() => {
      setFallbackUsageAccess(threadRef.environmentId, "claude", "allow");
    });
    const claudeRow = {
      key: "claude-1",
      terminalId: null,
      providerDriverKind: "claudeAgent",
      shell: { session: { status: "ready", lastErrorClass: null } },
    };

    h.menuOpen = true;
    render();
    expect(h.liveHints?.(claudeRow)).toMatchObject({ kind: "usage-limit", text: "Out of usage" });

    // Revoke consent, then older server returns a cache reread with newer readAt T2 but SAME updatedAt U1.
    act(() => {
      setFallbackUsageAccess(threadRef.environmentId, "claude", "deny");
    });
    h.usageData = {
      readAt: t2,
      isFetching: false,
      providers: [claudeSnapshot],
    };
    render();

    // Re-allow consent while fresh provider fetch is still pending -> hint must STAY suppressed.
    act(() => {
      setFallbackUsageAccess(threadRef.environmentId, "claude", "allow");
    });
    expect(h.liveHints?.(claudeRow)).toBeNull();

    // Fresh snapshot with newer updatedAt U2 restores fresh hint.
    h.usageData = {
      readAt: u2,
      isFetching: false,
      providers: [{ ...claudeSnapshot, updatedAt: u2 }],
    };
    render();
    expect(h.liveHints?.(claudeRow)).toMatchObject({ kind: "usage-limit", text: "Out of usage" });
  });
});
