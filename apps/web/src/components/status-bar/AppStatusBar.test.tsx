// @vitest-environment happy-dom

import type { ServerProcessDiagnosticsResult, ServerProviderUsageResult } from "@bibcode/contracts";
import { EnvironmentId, PRIMARY_LOCAL_ENVIRONMENT_ID } from "@bibcode/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import * as environmentSelectors from "../../state/environments";
import {
  __resetProviderUsageFallbackConsentForTests,
  fallbackUsageAccessStorageKey,
  getFallbackUsageAccess,
  markPendingForcedProviderUsageRefresh,
  resolveEffectiveUsageAccess,
  setFallbackUsageAccess,
} from "../../state/providerUsageFallbackConsent";
import { BASE_TOKEN_VALUES } from "../../themes/baseTokenValues";
import { contrastRatio } from "../../themes/themeColor";
import {
  AppStatusBar,
  AppStatusBarView,
  STATUS_BAR_RESOURCE_REFRESH_INTERVAL_MS,
  STATUS_BAR_USAGE_REFRESH_INTERVAL_MS,
  createStatusBarRefreshHandler,
  createStatusBarResourceRefreshHandler,
  startStatusBarUsageAutoRefresh,
} from "./AppStatusBar";

const profilerEnvironments = vi.hoisted(() => ({ list: [] as unknown[] }));
const mountedHarness = vi.hoisted(() => ({
  environmentId: null as EnvironmentId | null,
  environment: null as {
    environmentId: EnvironmentId;
    label: string;
    connection: { phase: string; error: string | null; traceId: null };
    serverConfig: {
      environment: { capabilities: { usageAccess: boolean } };
      settings: { usageAccess: { claude: string; codex: string } };
    } | null;
  } | null,
  clientSettingsHydrated: true,
  clientSettings: {
    statusBarItems: ["claude", "codex", "resource-usage"] as string[],
    statusBarUsageMode: "detailed" as const,
    usagePercentageDisplay: "remaining" as const,
  },
  usageQuery: {
    data: null as ServerProviderUsageResult | null,
    emission: { _tag: "Initial" } as unknown,
    error: null as string | null,
    isPending: false,
    refresh: vi.fn(),
    revalidate: vi.fn(),
    requiresRetry: false,
  },
  refreshProviderUsage: vi.fn(),
  consumeCodexRateLimitReset: vi.fn(),
  updateSettings: vi.fn(),
}));

vi.mock("../../state/entities", () => ({
  useActiveEnvironmentId: () => mountedHarness.environmentId,
}));

vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  useEnvironments: () => ({ environments: profilerEnvironments.list }),
  useEnvironment: (id: EnvironmentId | null) => (id === null ? null : mountedHarness.environment),
  usePrimaryLocalEnvironmentForSelected: () => null,
}));

vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (input: { kind?: string } | null) =>
    input?.kind === "usage"
      ? mountedHarness.usageQuery
      : {
          data: null,
          emission: { _tag: "Initial" },
          error: null,
          isPending: false,
          refresh: vi.fn(),
          revalidate: vi.fn(),
          requiresRetry: false,
        },
}));

vi.mock("../../state/server", () => ({
  serverEnvironment: {
    providerUsage: (input: unknown) => ({ kind: "usage", input }),
    processDiagnostics: (input: unknown) => ({ kind: "diagnostics", input }),
    refreshProviderUsage: { label: "refreshProviderUsage" },
    consumeCodexRateLimitReset: { label: "consumeCodexRateLimitReset" },
    updateSettings: { label: "updateSettings" },
  },
}));

vi.mock("../../state/terminalSessions", () => ({
  useKnownTerminalSessions: () => [],
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: { label: string }) => {
    if (command.label === "consumeCodexRateLimitReset") {
      return mountedHarness.consumeCodexRateLimitReset;
    }
    if (command.label === "updateSettings") {
      return mountedHarness.updateSettings;
    }
    return mountedHarness.refreshProviderUsage;
  },
}));

vi.mock("../../hooks/useSettings", () => ({
  useClientSettings: (selector: (settings: typeof mountedHarness.clientSettings) => unknown) =>
    selector(mountedHarness.clientSettings),
  useClientSettingsHydrated: () => mountedHarness.clientSettingsHydrated,
}));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
// The agent indicator reads the primary session; these tests are about the bar itself.
vi.mock("./McpAgentIndicator", () => ({ McpAgentIndicator: () => null }));

vi.mock("../ui/popover", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  const PopoverContext = React.createContext<{
    open: boolean | undefined;
    onOpenChange: ((open: boolean) => void) | undefined;
  }>({ open: undefined, onOpenChange: undefined });

  return {
    Popover: ({
      children,
      open,
      onOpenChange,
    }: {
      children: React.ReactNode;
      open?: boolean;
      onOpenChange?: (open: boolean) => void;
    }) => {
      const value = React.useMemo(() => ({ open, onOpenChange }), [open, onOpenChange]);
      return <PopoverContext.Provider value={value}>{children}</PopoverContext.Provider>;
    },
    PopoverTrigger: ({
      children,
      onClick,
      ...props
    }: React.ComponentProps<"button"> & { children: React.ReactNode }) => {
      const ctx = React.useContext(PopoverContext);
      return (
        <button
          type="button"
          {...props}
          aria-expanded={ctx.open}
          onClick={(event) => {
            onClick?.(event);
            if (ctx.open !== undefined) ctx.onOpenChange?.(!ctx.open);
          }}
        >
          {children}
        </button>
      );
    },
    PopoverPopup: ({
      children,
      viewportClassName: _viewportClassName,
      side: _side,
      sideOffset: _sideOffset,
      align: _align,
      ...props
    }: React.ComponentProps<"div"> & {
      viewportClassName?: string;
      side?: string;
      sideOffset?: number;
      align?: string;
    }) => {
      const ctx = React.useContext(PopoverContext);
      if (ctx.open === false) return null;
      return <div {...props}>{children}</div>;
    },
    PopoverContent: ({
      children,
      side: _side,
      sideOffset: _sideOffset,
      align: _align,
      ...props
    }: React.ComponentProps<"div"> & {
      side?: string;
      sideOffset?: number;
      align?: string;
    }) => <div {...props}>{children}</div>,
    PopoverClose: ({
      render,
      children,
      ...props
    }: React.ComponentProps<"button"> & { render?: React.ReactElement }) =>
      render ? (
        render
      ) : (
        <button type="button" {...props}>
          {children}
        </button>
      ),
  };
});

const readAt = DateTime.makeUnsafe("2026-07-07T18:00:00.000Z");

const usage: ServerProviderUsageResult = {
  readAt,
  isFetching: false,
  providers: [
    {
      provider: "claude",
      status: "ok",
      session: {
        usedPercent: 0,
        windowMinutes: 300,
        resetsAt: null,
        resetDescription: null,
      },
      weekly: {
        usedPercent: 56,
        windowMinutes: 10080,
        resetsAt: null,
        resetDescription: null,
      },
      fableWeekly: null,
      windowGroups: [],
      planType: null,
      rateLimitResetCredits: null,
      updatedAt: readAt,
      error: null,
      metadata: {},
    },
    {
      provider: "codex",
      status: "ok",
      session: {
        usedPercent: 11,
        windowMinutes: 300,
        resetsAt: null,
        resetDescription: null,
      },
      weekly: {
        usedPercent: 83,
        windowMinutes: 10080,
        resetsAt: null,
        resetDescription: null,
      },
      fableWeekly: null,
      windowGroups: [],
      planType: null,
      rateLimitResetCredits: null,
      updatedAt: readAt,
      error: null,
      metadata: {},
    },
  ],
};

const diagnostics: ServerProcessDiagnosticsResult = {
  serverPid: 100,
  readAt,
  totals: {
    combined: { processCount: 2, rssBytes: 736_300_000, cpuPercent: 4.2 },
    core: { processCount: 1, rssBytes: 700_000_000, cpuPercent: 3.2 },
    external: { processCount: 1, rssBytes: 36_300_000, cpuPercent: 1 },
  },
  uiCoverage: { status: "notApplicable", message: Option.none() },
  processes: [
    {
      processKey: "100:1",
      pid: 100,
      ppid: 1,
      pgid: Option.none(),
      status: "Run",
      cpuPercent: 3.2,
      rssBytes: 700_000_000,
      elapsed: "00:00:01",
      command: "bibcode server",
      depth: 0,
      childPids: [],
      scope: "core",
      kind: "server",
      label: "BiBCode Server",
      confidence: "exact",
    },
    {
      processKey: "200:1",
      pid: 200,
      ppid: 100,
      pgid: Option.none(),
      status: "Run",
      cpuPercent: 1,
      rssBytes: 36_300_000,
      elapsed: "00:00:01",
      command: "codex app-server",
      depth: 1,
      childPids: [],
      scope: "external",
      kind: "provider",
      label: "Codex",
      confidence: "exact",
    },
  ],
  error: Option.none(),
};

describe("AppStatusBarView", () => {
  it("renders the combined headline, parallel scope cards, consumers, and local Core separately", () => {
    const markup = renderToStaticMarkup(
      <AppStatusBarView
        usage={usage}
        diagnostics={{ diagnostics, queryError: null }}
        localDiagnostics={{
          diagnostics: {
            ...diagnostics,
            totals: {
              combined: { processCount: 2, rssBytes: 141_157_600, cpuPercent: 1.5 },
              core: { processCount: 1, rssBytes: 104_857_600, cpuPercent: 0.5 },
              external: { processCount: 1, rssBytes: 36_300_000, cpuPercent: 1 },
            },
            uiCoverage: {
              status: "partial",
              message: Option.some("One local UI process could not be sampled."),
            },
          },
          queryError: null,
        }}
        terminalCount={11}
        onRefresh={() => {}}
      />,
    );

    expect(markup).toContain("Claude");
    expect(markup).toContain("Session: 100% remaining");
    expect(markup).toContain("Weekly: 44% remaining");
    expect(markup).toContain("Codex");
    expect(markup).toContain("Session: 89% remaining");
    expect(markup).toContain("Weekly: 17% remaining");
    expect(markup).toContain("702.2 MB");
    expect(markup).toContain("11");
    expect(markup).toContain('aria-label="Combined monitored resources');
    expect(markup).toContain('title="Combined monitored resources');
    expect(markup).toContain("4.2% CPU");
    expect(markup).toContain("2 processes");
    expect(markup).toContain("BiBCode Core");
    expect(markup).toContain("External Tooling");
    expect(markup).toContain("Highest consumers");
    expect(markup).toContain("BiBCode Server");
    expect(markup).toContain("bibcode server");
    expect(markup).toContain("Core");
    expect(markup).toContain("Codex");
    expect(markup).toContain("codex app-server");
    expect(markup).toContain("External");
    expect(markup).toContain("This device");
    expect(markup).toContain("100.0 MB");
    expect(markup).toContain("UI coverage partial");
    expect(markup).toContain("grid-cols-2");

    expect(markup.indexOf("BiBCode Core")).toBeLessThan(markup.indexOf("Highest consumers"));
    expect(markup.indexOf("Highest consumers")).toBeLessThan(markup.indexOf("This device"));
  });

  it("shows the profiler marker only while an environment records", () => {
    const view = (
      <AppStatusBarView
        usage={null}
        diagnostics={{ diagnostics: null, queryError: null }}
        localDiagnostics={null}
        terminalCount={0}
        onRefresh={() => {}}
      />
    );
    expect(renderToStaticMarkup(view)).not.toContain("Profiler");

    profilerEnvironments.list = [
      {
        environmentId: "primary",
        label: "Local",
        connection: { phase: "connected" },
        serverConfig: {
          environment: { capabilities: { profiler: true } },
          settings: { enableProfiler: true },
        },
      },
    ];
    try {
      expect(renderToStaticMarkup(view)).toContain(
        'aria-label="Profiler recording, open diagnostics settings"',
      );
    } finally {
      profilerEnvironments.list = [];
    }
  });

  it("renders unavailable marks instead of healthy zeroes without a sample", () => {
    const markup = renderToStaticMarkup(
      <AppStatusBarView
        usage={null}
        diagnostics={{ diagnostics: null, queryError: null }}
        localDiagnostics={null}
        terminalCount={0}
        onRefresh={() => {}}
      />,
    );

    expect(markup).toContain("Combined monitored resources unavailable");
    expect(markup).toContain("Unavailable");
    expect(markup).not.toContain("0 B");
    expect(markup).not.toContain("0.0%");
  });

  it("adds selected stale state to the trigger title and accessible label", () => {
    const markup = renderToStaticMarkup(
      <AppStatusBarView
        usage={null}
        diagnostics={{
          diagnostics,
          queryError: "Selected diagnostics connection was lost.",
        }}
        localDiagnostics={null}
        terminalCount={0}
        onRefresh={() => {}}
      />,
    );

    expect(markup).toContain(
      'aria-label="Combined monitored resources: 702.2 MB memory, 4.2% CPU, 2 processes; 0 terminals; Showing stale resource data"',
    );
    expect(markup).toContain(
      'title="Combined monitored resources: 702.2 MB memory · 4.2% CPU · 2 processes · Showing stale resource data"',
    );
  });

  it("marks a not-connected selected server as unavailable and names it", () => {
    const markup = renderToStaticMarkup(
      <AppStatusBarView
        usage={null}
        diagnostics={{ diagnostics: null, queryError: "macBook-16 is not connected." }}
        localDiagnostics={null}
        terminalCount={0}
        onRefresh={() => {}}
      />,
    );

    expect(markup).toContain(
      'aria-label="Combined monitored resources unavailable; 0 terminals; Resource data unavailable"',
    );
    expect(markup).toContain(
      'title="Combined monitored resources unavailable · Resource data unavailable"',
    );
    expect(markup).toContain("macBook-16 is not connected.");
  });

  it("keeps local-only warning copy out of the selected trigger", () => {
    const markup = renderToStaticMarkup(
      <AppStatusBarView
        usage={null}
        diagnostics={{ diagnostics, queryError: null }}
        localDiagnostics={{
          diagnostics: null,
          queryError: "This device diagnostics request failed.",
        }}
        terminalCount={0}
        onRefresh={() => {}}
      />,
    );

    const trigger = markup.slice(markup.indexOf("<button"), markup.indexOf("</button>"));
    expect(trigger).not.toContain("This device diagnostics request failed.");
    expect(trigger).not.toContain("Resource data unavailable");
    expect(markup).toContain("This device");
    expect(markup).toContain("Unavailable");
    expect(markup).toContain("This device diagnostics request failed.");
  });

  it("refreshes provider usage and selected/local live diagnostics", async () => {
    const refreshProviderUsage = vi.fn().mockResolvedValue({ _tag: "Success" });
    const refreshUsageQuery = vi.fn();
    const refreshProcessDiagnostics = vi.fn();
    const refreshLocalProcessDiagnostics = vi.fn();
    const refreshResourceHistory = vi.fn();
    const environmentId = EnvironmentId.make("environment-test");
    const input = {
      environmentId,
      refreshProviderUsage,
      refreshUsageQuery,
      refreshProcessDiagnostics,
      refreshLocalProcessDiagnostics,
      refreshResourceHistory,
    };
    const handler = createStatusBarRefreshHandler(input);

    await handler(true);
    await handler(false);

    expect(refreshProviderUsage).toHaveBeenNthCalledWith(1, {
      environmentId,
      input: { providers: ["claude", "codex"], force: true },
    });
    expect(refreshProviderUsage).toHaveBeenNthCalledWith(2, {
      environmentId,
      input: { providers: ["claude", "codex"], force: false },
    });
    expect(refreshUsageQuery).toHaveBeenCalledTimes(2);
    expect(refreshProcessDiagnostics).toHaveBeenCalledTimes(2);
    expect(refreshLocalProcessDiagnostics).toHaveBeenCalledTimes(2);
    expect(refreshResourceHistory).not.toHaveBeenCalled();
  });

  it("reads provider usage after the native refresh finishes", async () => {
    let finishProviderRefresh: () => void = () => {
      throw new Error("Provider refresh resolver was not initialized.");
    };
    const refreshProviderUsage = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishProviderRefresh = resolve;
        }),
    );
    const refreshUsageQuery = vi.fn();
    const input = {
      environmentId: EnvironmentId.make("environment-test"),
      refreshProviderUsage,
      refreshUsageQuery,
      refreshProcessDiagnostics: vi.fn(),
      refreshLocalProcessDiagnostics: null,
      refreshResourceHistory: vi.fn(),
    };
    const handler = createStatusBarRefreshHandler(input);

    const pending = handler(false);
    expect(refreshProviderUsage).toHaveBeenCalledTimes(1);
    expect(refreshUsageQuery).not.toHaveBeenCalled();

    finishProviderRefresh();
    await pending;
    expect(refreshUsageQuery).toHaveBeenCalledTimes(1);
  });

  it("refreshes resource queries even when provider refresh fails", async () => {
    const refreshUsageQuery = vi.fn();
    const refreshProcessDiagnostics = vi.fn();
    const refreshLocalProcessDiagnostics = vi.fn();
    const refreshResourceHistory = vi.fn();
    const input = {
      environmentId: EnvironmentId.make("environment-test"),
      refreshProviderUsage: vi.fn().mockRejectedValue(new Error("provider unavailable")),
      refreshUsageQuery,
      refreshProcessDiagnostics,
      refreshLocalProcessDiagnostics,
      refreshResourceHistory,
    };
    const handler = createStatusBarRefreshHandler(input);

    await expect(handler(false)).rejects.toThrow("provider unavailable");
    expect(refreshUsageQuery).toHaveBeenCalledTimes(1);
    expect(refreshProcessDiagnostics).toHaveBeenCalledTimes(1);
    expect(refreshLocalProcessDiagnostics).toHaveBeenCalledTimes(1);
    expect(refreshResourceHistory).not.toHaveBeenCalled();
  });

  it("builds an environment-scoped live-resource refresh handler", () => {
    const refreshProcessDiagnostics = vi.fn();
    const refreshLocalProcessDiagnostics = vi.fn();
    const refreshResourceHistory = vi.fn();
    const input = {
      environmentId: EnvironmentId.make("environment-test"),
      refreshProcessDiagnostics,
      refreshLocalProcessDiagnostics,
      refreshResourceHistory,
    };
    const handler = createStatusBarResourceRefreshHandler(input);

    handler();

    expect(refreshProcessDiagnostics).toHaveBeenCalledTimes(1);
    expect(refreshLocalProcessDiagnostics).toHaveBeenCalledTimes(1);
    expect(refreshResourceHistory).not.toHaveBeenCalled();
  });
});

describe("selectPrimaryLocalEnvironmentId", () => {
  it("selects the desktop primary local environment only for a different selected host", () => {
    const selector = (
      environmentSelectors as typeof environmentSelectors & {
        selectPrimaryLocalEnvironmentId?: (input: {
          readonly client: "desktop" | "web";
          readonly selectedEnvironmentId: EnvironmentId | null;
        }) => EnvironmentId | null;
      }
    ).selectPrimaryLocalEnvironmentId;
    expect(selector).toBeTypeOf("function");
    if (!selector) return;

    const primaryLocalId = EnvironmentId.make(PRIMARY_LOCAL_ENVIRONMENT_ID);
    const remoteId = EnvironmentId.make("remote");
    expect(selector({ client: "desktop", selectedEnvironmentId: remoteId })).toBe(primaryLocalId);
    expect(selector({ client: "desktop", selectedEnvironmentId: primaryLocalId })).toBeNull();
    expect(selector({ client: "desktop", selectedEnvironmentId: null })).toBeNull();
    expect(selector({ client: "web", selectedEnvironmentId: remoteId })).toBeNull();
  });
});

describe("startStatusBarUsageAutoRefresh", () => {
  it("refreshes immediately and every 30 seconds until cleanup", () => {
    vi.useFakeTimers();
    try {
      const refresh = vi.fn();
      const cleanup = startStatusBarUsageAutoRefresh({ refresh });

      expect(refresh).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(STATUS_BAR_USAGE_REFRESH_INTERVAL_MS - 1);
      expect(refresh).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(1);
      expect(refresh).toHaveBeenCalledTimes(2);

      vi.advanceTimersByTime(STATUS_BAR_USAGE_REFRESH_INTERVAL_MS);
      expect(refresh).toHaveBeenCalledTimes(3);

      cleanup();
      vi.advanceTimersByTime(STATUS_BAR_USAGE_REFRESH_INTERVAL_MS);
      expect(refresh).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  describe("while the window is hidden or unfocused (#168)", () => {
    function fakeWindowActivity(initial: { visible: boolean; focused: boolean }) {
      const state = { ...initial };
      const windowTarget = new EventTarget();
      const documentTarget = new EventTarget();
      const doc = Object.assign(documentTarget, {
        get visibilityState(): DocumentVisibilityState {
          return state.visible ? "visible" : "hidden";
        },
        hasFocus: () => state.focused,
      });
      return {
        activity: { window: windowTarget, document: doc },
        blur() {
          state.focused = false;
          windowTarget.dispatchEvent(new Event("blur"));
        },
        focus() {
          state.focused = true;
          windowTarget.dispatchEvent(new Event("focus"));
        },
        hide() {
          state.visible = false;
          documentTarget.dispatchEvent(new Event("visibilitychange"));
        },
        show() {
          state.visible = true;
          documentTarget.dispatchEvent(new Event("visibilitychange"));
        },
      };
    }

    it("pauses while unfocused and refreshes once when focus returns", () => {
      vi.useFakeTimers();
      try {
        const page = fakeWindowActivity({ visible: true, focused: true });
        const refresh = vi.fn();
        const cleanup = startStatusBarUsageAutoRefresh({
          refresh,
          intervalMs: STATUS_BAR_RESOURCE_REFRESH_INTERVAL_MS,
          activity: page.activity,
        });
        expect(refresh).toHaveBeenCalledTimes(1);

        page.blur();
        vi.advanceTimersByTime(STATUS_BAR_RESOURCE_REFRESH_INTERVAL_MS * 10);
        expect(refresh).toHaveBeenCalledTimes(1);

        page.focus();
        expect(refresh).toHaveBeenCalledTimes(2);
        vi.advanceTimersByTime(STATUS_BAR_RESOURCE_REFRESH_INTERVAL_MS);
        expect(refresh).toHaveBeenCalledTimes(3);

        cleanup();
        page.blur();
        page.focus();
        vi.advanceTimersByTime(STATUS_BAR_RESOURCE_REFRESH_INTERVAL_MS * 10);
        expect(refresh).toHaveBeenCalledTimes(3);
      } finally {
        vi.useRealTimers();
      }
    });

    it("pauses while hidden and does not refresh twice for one return", () => {
      vi.useFakeTimers();
      try {
        const page = fakeWindowActivity({ visible: true, focused: true });
        const refresh = vi.fn();
        const cleanup = startStatusBarUsageAutoRefresh({ refresh, activity: page.activity });
        expect(refresh).toHaveBeenCalledTimes(1);

        page.blur();
        page.hide();
        vi.advanceTimersByTime(STATUS_BAR_USAGE_REFRESH_INTERVAL_MS * 10);
        expect(refresh).toHaveBeenCalledTimes(1);

        // Shown but still unfocused: nobody is using the window yet.
        page.show();
        vi.advanceTimersByTime(STATUS_BAR_USAGE_REFRESH_INTERVAL_MS * 2);
        expect(refresh).toHaveBeenCalledTimes(1);

        page.focus();
        page.focus();
        expect(refresh).toHaveBeenCalledTimes(2);
        vi.advanceTimersByTime(STATUS_BAR_USAGE_REFRESH_INTERVAL_MS);
        expect(refresh).toHaveBeenCalledTimes(3);
        cleanup();
      } finally {
        vi.useRealTimers();
      }
    });

    it("reads once but does not poll when it starts in an unfocused window", () => {
      vi.useFakeTimers();
      try {
        const page = fakeWindowActivity({ visible: true, focused: false });
        const refresh = vi.fn();
        const cleanup = startStatusBarUsageAutoRefresh({ refresh, activity: page.activity });
        expect(refresh).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(STATUS_BAR_USAGE_REFRESH_INTERVAL_MS * 4);
        expect(refresh).toHaveBeenCalledTimes(1);

        page.focus();
        expect(refresh).toHaveBeenCalledTimes(2);
        cleanup();
      } finally {
        vi.useRealTimers();
      }
    });

    it("uses the page's window and document by default", () => {
      vi.useFakeTimers();
      const page = fakeWindowActivity({ visible: true, focused: true });
      vi.stubGlobal("window", page.activity.window);
      vi.stubGlobal("document", page.activity.document);
      try {
        const refresh = vi.fn();
        const cleanup = startStatusBarUsageAutoRefresh({ refresh });
        page.blur();
        vi.advanceTimersByTime(STATUS_BAR_USAGE_REFRESH_INTERVAL_MS * 4);
        expect(refresh).toHaveBeenCalledTimes(1);
        page.focus();
        expect(refresh).toHaveBeenCalledTimes(2);
        cleanup();
      } finally {
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    });
  });

  it("supports the two-second resource refresh cadence", () => {
    vi.useFakeTimers();
    try {
      const refresh = vi.fn();
      const cleanup = startStatusBarUsageAutoRefresh({
        refresh,
        intervalMs: STATUS_BAR_RESOURCE_REFRESH_INTERVAL_MS,
      });

      expect(refresh).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(STATUS_BAR_RESOURCE_REFRESH_INTERVAL_MS);
      expect(refresh).toHaveBeenCalledTimes(2);

      cleanup();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("AppStatusBar usage consent and visibility filtering", () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  function setupEnvironment(
    options: {
      readonly id?: string;
      readonly usageAccessSupported?: boolean;
      readonly claude?: "ask" | "allow" | "deny";
      readonly codex?: "ask" | "allow" | "deny";
      readonly statusBarItems?: string[];
    } = {},
  ) {
    const id = EnvironmentId.make(options.id ?? "env-consent");
    mountedHarness.environmentId = id;
    mountedHarness.environment = {
      environmentId: id,
      label: "Remote Host",
      connection: { phase: "connected", error: null, traceId: null },
      serverConfig:
        options.usageAccessSupported === false
          ? {
              environment: { capabilities: { usageAccess: false } },
              settings: { usageAccess: { claude: "ask", codex: "ask" } },
            }
          : {
              environment: { capabilities: { usageAccess: true } },
              settings: {
                usageAccess: {
                  claude: options.claude ?? "ask",
                  codex: options.codex ?? "ask",
                },
              },
            },
    };
    mountedHarness.clientSettings = {
      statusBarItems: options.statusBarItems ?? ["claude", "codex", "resource-usage"],
      statusBarUsageMode: "detailed",
      usagePercentageDisplay: "remaining",
    };
    mountedHarness.usageQuery = {
      data: usage,
      emission: { _tag: "Success", waiting: false },
      error: null,
      isPending: false,
      refresh: vi.fn(),
      revalidate: vi.fn(),
      requiresRetry: false,
    };
    return id;
  }

  async function mountStatusBar() {
    if (container === null) {
      container = document.createElement("div");
      document.body.append(container);
      root = createRoot(container);
    }
    await act(async () => {
      root?.render(<AppStatusBar />);
    });
    return container;
  }

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    __resetProviderUsageFallbackConsentForTests();
    mountedHarness.environmentId = null;
    mountedHarness.environment = null;
    mountedHarness.clientSettingsHydrated = true;
    mountedHarness.refreshProviderUsage.mockReset().mockResolvedValue({ _tag: "Success" });
    mountedHarness.consumeCodexRateLimitReset.mockReset();
    mountedHarness.updateSettings.mockReset().mockResolvedValue({ _tag: "Success" });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
  });

  afterEach(async () => {
    if (root !== null) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container?.remove();
    container = null;
    localStorage.clear();
    __resetProviderUsageFallbackConsentForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  });

  it("stops and tears down the 30s usage interval when both Claude and Codex are hidden", async () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");

    setupEnvironment({
      claude: "allow",
      codex: "allow",
      statusBarItems: ["resource-usage"],
    });
    await mountStatusBar();

    const usageIntervalsWhenHidden = setIntervalSpy.mock.calls.filter(
      ([, ms]) => ms === STATUS_BAR_USAGE_REFRESH_INTERVAL_MS,
    );
    expect(usageIntervalsWhenHidden).toHaveLength(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(STATUS_BAR_USAGE_REFRESH_INTERVAL_MS * 2);
    });
    expect(mountedHarness.refreshProviderUsage).not.toHaveBeenCalled();

    setIntervalSpy.mockClear();
    clearIntervalSpy.mockClear();
    mountedHarness.clientSettings = {
      ...mountedHarness.clientSettings,
      statusBarItems: ["claude", "resource-usage"],
    };
    await mountStatusBar();

    const startedUsageIntervals = setIntervalSpy.mock.calls.filter(
      ([, ms]) => ms === STATUS_BAR_USAGE_REFRESH_INTERVAL_MS,
    );
    expect(startedUsageIntervals).toHaveLength(1);
    const usageIntervalHandle =
      setIntervalSpy.mock.results[
        setIntervalSpy.mock.calls.findIndex(([, ms]) => ms === STATUS_BAR_USAGE_REFRESH_INTERVAL_MS)
      ]?.value;
    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledTimes(1);
    mountedHarness.refreshProviderUsage.mockClear();

    mountedHarness.clientSettings = {
      ...mountedHarness.clientSettings,
      statusBarItems: ["resource-usage"],
    };
    await mountStatusBar();

    expect(clearIntervalSpy).toHaveBeenCalledWith(usageIntervalHandle);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(STATUS_BAR_USAGE_REFRESH_INTERVAL_MS * 2);
    });
    expect(mountedHarness.refreshProviderUsage).not.toHaveBeenCalled();
  });

  it("polls and manually refreshes only the visible allowed provider", async () => {
    vi.useFakeTimers();
    const environmentId = setupEnvironment({
      claude: "allow",
      codex: "allow",
      statusBarItems: ["claude", "resource-usage"],
    });
    const host = await mountStatusBar();

    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledTimes(1);
    expect(mountedHarness.refreshProviderUsage).toHaveBeenNthCalledWith(1, {
      environmentId,
      input: { providers: ["claude"], force: false },
    });

    await vi.advanceTimersByTimeAsync(STATUS_BAR_USAGE_REFRESH_INTERVAL_MS);
    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledTimes(2);
    expect(mountedHarness.refreshProviderUsage).toHaveBeenNthCalledWith(2, {
      environmentId,
      input: { providers: ["claude"], force: false },
    });

    const refreshButton = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh provider usage"]',
    );
    expect(refreshButton).not.toBeNull();
    await act(async () => {
      refreshButton?.click();
    });

    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledTimes(3);
    expect(mountedHarness.refreshProviderUsage).toHaveBeenNthCalledWith(3, {
      environmentId,
      input: { providers: ["claude"], force: true },
    });
  });

  it("renders non-modal Allow/Don't allow when ask, awaits Allow, and fires exactly one immediate force refresh before arming 30s poll", async () => {
    vi.useFakeTimers();
    const environmentId = setupEnvironment({
      claude: "ask",
      codex: "ask",
      statusBarItems: ["claude", "codex", "resource-usage"],
    });
    const host = await mountStatusBar();

    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(mountedHarness.refreshProviderUsage).not.toHaveBeenCalled();

    const claudeTrigger = Array.from(host.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Allow Claude?"),
    );
    expect(claudeTrigger).toBeDefined();
    expect(host.textContent).not.toContain("Don't allow");

    await act(async () => {
      claudeTrigger?.click();
    });

    const allowButton = Array.from(host.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Allow",
    );
    const dontAllowButton = Array.from(host.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Don't allow",
    );
    expect(allowButton).toBeDefined();
    expect(dontAllowButton).toBeDefined();

    let resolveWrite!: (value: unknown) => void;
    mountedHarness.updateSettings.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveWrite = resolve;
        }),
    );

    await act(async () => {
      allowButton?.click();
    });

    expect(mountedHarness.updateSettings).toHaveBeenCalledWith({
      environmentId,
      input: { patch: { usageAccess: { claude: "allow" } } },
    });
    expect(mountedHarness.refreshProviderUsage).not.toHaveBeenCalled();

    // Simulate server settingsUpdated arriving as the write resolves.
    mountedHarness.environment = {
      ...mountedHarness.environment!,
      serverConfig: {
        environment: { capabilities: { usageAccess: true } },
        settings: { usageAccess: { claude: "allow", codex: "ask" } },
      },
    };
    await act(async () => {
      resolveWrite({ _tag: "Success", value: {} });
      await Promise.resolve();
    });
    await mountStatusBar();

    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledTimes(1);
    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledWith({
      environmentId,
      input: { providers: ["claude"], force: true },
    });

    await vi.advanceTimersByTimeAsync(STATUS_BAR_USAGE_REFRESH_INTERVAL_MS);
    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledTimes(2);
    expect(mountedHarness.refreshProviderUsage).toHaveBeenNthCalledWith(2, {
      environmentId,
      input: { providers: ["claude"], force: false },
    });
  });

  it("hides chip cleanly on Don't allow and preserves deny across visibility toggles", async () => {
    const environmentId = setupEnvironment({
      claude: "ask",
      codex: "ask",
      statusBarItems: ["codex", "resource-usage"],
    });
    const host = await mountStatusBar();

    const codexTrigger = Array.from(host.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Allow Codex?"),
    );
    expect(codexTrigger).toBeDefined();
    await act(async () => {
      codexTrigger?.click();
    });

    const dontAllowButton = Array.from(host.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Don't allow",
    );
    mountedHarness.updateSettings.mockImplementation(async () => {
      mountedHarness.environment = {
        ...mountedHarness.environment!,
        serverConfig: {
          environment: { capabilities: { usageAccess: true } },
          settings: { usageAccess: { claude: "ask", codex: "deny" } },
        },
      };
      return { _tag: "Success", value: {} };
    });

    await act(async () => {
      dontAllowButton?.click();
      await Promise.resolve();
    });
    await mountStatusBar();

    expect(mountedHarness.updateSettings).toHaveBeenCalledWith({
      environmentId,
      input: { patch: { usageAccess: { codex: "deny" } } },
    });
    expect(host.querySelector('[data-provider="codex"]')).toBeNull();
    expect(host.textContent).not.toContain("Allow Codex?");
    expect(mountedHarness.refreshProviderUsage).not.toHaveBeenCalled();

    mountedHarness.clientSettings = {
      ...mountedHarness.clientSettings,
      statusBarItems: ["resource-usage"],
    };
    await mountStatusBar();
    mountedHarness.clientSettings = {
      ...mountedHarness.clientSettings,
      statusBarItems: ["codex", "resource-usage"],
    };
    await mountStatusBar();

    expect(host.querySelector('[data-provider="codex"]')).toBeNull();
    expect(host.textContent).not.toContain("Allow Codex?");
    expect(mountedHarness.refreshProviderUsage).not.toHaveBeenCalled();
  });

  it("persists local consent for older servers lacking usageAccess across reload and storage events, degrades when storage throws, and filters hidden providers", async () => {
    vi.useFakeTimers();
    const environmentId = setupEnvironment({
      id: "env-legacy",
      usageAccessSupported: false,
      statusBarItems: ["claude", "codex", "resource-usage"],
    });

    expect(getFallbackUsageAccess(environmentId)).toEqual({ claude: "ask", codex: "ask" });
    expect(
      resolveEffectiveUsageAccess(
        environmentId,
        "claude",
        { usageAccess: false },
        { usageAccess: { claude: "allow", codex: "allow" } },
        getFallbackUsageAccess(environmentId),
      ),
    ).toBe("ask");

    const host = await mountStatusBar();
    expect(mountedHarness.refreshProviderUsage).not.toHaveBeenCalled();

    const claudeTrigger = Array.from(host.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Allow Claude?"),
    );
    await act(async () => {
      claudeTrigger?.click();
    });
    const allowButton = Array.from(host.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Allow",
    );
    await act(async () => {
      allowButton?.click();
      await Promise.resolve();
    });

    const storageKey = fallbackUsageAccessStorageKey(environmentId);
    expect(JSON.parse(localStorage.getItem(storageKey) ?? "{}")).toEqual({
      claude: "allow",
      codex: "ask",
    });
    expect(mountedHarness.updateSettings).not.toHaveBeenCalled();
    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledTimes(1);
    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledWith({
      environmentId,
      input: { providers: ["claude"], force: true },
    });

    // Simulate reload: clear in-memory cache (keep localStorage), unmount & remount.
    await act(async () => {
      root?.unmount();
    });
    root = null;
    container?.remove();
    container = null;
    __resetProviderUsageFallbackConsentForTests();
    mountedHarness.refreshProviderUsage.mockClear();

    // Hide Claude before reload to verify hidden providers are never polled even after local Allow.
    mountedHarness.clientSettings = {
      ...mountedHarness.clientSettings,
      statusBarItems: ["codex", "resource-usage"],
    };
    await mountStatusBar();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(STATUS_BAR_USAGE_REFRESH_INTERVAL_MS * 2);
    });
    expect(mountedHarness.refreshProviderUsage).not.toHaveBeenCalled();

    // Cross-window storage event grants Codex in another tab/window.
    const nextValue = JSON.stringify({ claude: "allow", codex: "allow" });
    localStorage.setItem(storageKey, nextValue);
    await act(async () => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: storageKey,
          newValue: nextValue,
          storageArea: localStorage,
        }),
      );
    });
    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledWith({
      environmentId,
      input: { providers: ["codex"], force: false },
    });

    // Degrades safely if localStorage throws.
    const getItemSpy = vi.spyOn(localStorage, "getItem").mockImplementation(() => {
      throw new Error("storage blocked");
    });
    const setItemSpy = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new Error("quota exceeded");
    });
    try {
      act(() => {
        expect(() => setFallbackUsageAccess(environmentId, "claude", "deny")).not.toThrow();
      });
      expect(getFallbackUsageAccess(environmentId).claude).toBe("deny");
    } finally {
      getItemSpy.mockRestore();
      setItemSpy.mockRestore();
    }
  });

  it("does not poll hidden providers before client settings hydrate", async () => {
    vi.useFakeTimers();
    const environmentId = setupEnvironment({
      claude: "allow",
      codex: "allow",
      statusBarItems: ["claude", "codex", "resource-usage"],
    });
    mountedHarness.clientSettingsHydrated = false;

    const host = await mountStatusBar();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(STATUS_BAR_USAGE_REFRESH_INTERVAL_MS * 2);
    });
    expect(mountedHarness.refreshProviderUsage).not.toHaveBeenCalled();
    expect(host.querySelector('[data-provider="claude"]')).toBeNull();

    // Hydrate with Claude hidden and Codex visible: only Codex may poll.
    mountedHarness.clientSettingsHydrated = true;
    mountedHarness.clientSettings = {
      ...mountedHarness.clientSettings,
      statusBarItems: ["resource-usage"],
    };
    await mountStatusBar();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(STATUS_BAR_USAGE_REFRESH_INTERVAL_MS);
    });
    expect(mountedHarness.refreshProviderUsage).not.toHaveBeenCalled();

    // When a hydrated visible allowed provider appears, startup polling begins for that provider only.
    mountedHarness.clientSettings = {
      ...mountedHarness.clientSettings,
      statusBarItems: ["codex", "resource-usage"],
    };
    await mountStatusBar();
    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledTimes(1);
    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledWith({
      environmentId,
      input: { providers: ["codex"], force: false },
    });
  });

  it("excludes pending Allow provider from 30s interval ticks until explicit force refresh dispatches", async () => {
    vi.useFakeTimers();
    const environmentId = setupEnvironment({
      claude: "ask",
      codex: "allow",
      statusBarItems: ["claude", "codex", "resource-usage"],
    });
    const host = await mountStatusBar();

    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledTimes(1);
    expect(mountedHarness.refreshProviderUsage).toHaveBeenNthCalledWith(1, {
      environmentId,
      input: { providers: ["codex"], force: false },
    });
    mountedHarness.refreshProviderUsage.mockClear();

    const claudeTrigger = Array.from(host.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Allow Claude?"),
    );
    await act(async () => {
      claudeTrigger?.click();
    });
    const allowButton = Array.from(host.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Allow",
    );

    let resolveWrite!: (value: unknown) => void;
    mountedHarness.updateSettings.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveWrite = resolve;
        }),
    );

    await act(async () => {
      allowButton?.click();
    });

    // Deliver settingsUpdated while updateSettings is still pending across a 30s tick.
    mountedHarness.environment = {
      ...mountedHarness.environment!,
      serverConfig: {
        environment: { capabilities: { usageAccess: true } },
        settings: { usageAccess: { claude: "allow", codex: "allow" } },
      },
    };
    await mountStatusBar();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(STATUS_BAR_USAGE_REFRESH_INTERVAL_MS);
    });

    // The 30s tick must refresh only Codex, not the pending Claude grant.
    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledTimes(1);
    expect(mountedHarness.refreshProviderUsage).toHaveBeenNthCalledWith(1, {
      environmentId,
      input: { providers: ["codex"], force: false },
    });
    mountedHarness.refreshProviderUsage.mockClear();

    await act(async () => {
      resolveWrite({ _tag: "Success", value: {} });
      await Promise.resolve();
    });
    await mountStatusBar();

    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledTimes(1);
    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledWith({
      environmentId,
      input: { providers: ["claude"], force: true },
    });
  });

  it("does not leave skipImmediateAutoRefresh latched when granting a second provider while polling", async () => {
    vi.useFakeTimers();
    const environmentId = setupEnvironment({
      claude: "allow",
      codex: "ask",
      statusBarItems: ["claude", "codex", "resource-usage"],
    });
    const host = await mountStatusBar();
    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledTimes(1);
    mountedHarness.refreshProviderUsage.mockClear();

    const codexTrigger = Array.from(host.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Allow Codex?"),
    );
    await act(async () => {
      codexTrigger?.click();
    });
    const allowButton = Array.from(host.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Allow",
    );
    mountedHarness.updateSettings.mockImplementation(async () => {
      mountedHarness.environment = {
        ...mountedHarness.environment!,
        serverConfig: {
          environment: { capabilities: { usageAccess: true } },
          settings: { usageAccess: { claude: "allow", codex: "allow" } },
        },
      };
      return { _tag: "Success", value: {} };
    });
    await act(async () => {
      allowButton?.click();
      await Promise.resolve();
    });
    await mountStatusBar();
    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledTimes(1);
    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledWith({
      environmentId,
      input: { providers: ["codex"], force: true },
    });
    mountedHarness.refreshProviderUsage.mockClear();

    // Hide both meters so the interval tears down, then show Claude again.
    mountedHarness.clientSettings = {
      ...mountedHarness.clientSettings,
      statusBarItems: ["resource-usage"],
    };
    await mountStatusBar();
    mountedHarness.clientSettings = {
      ...mountedHarness.clientSettings,
      statusBarItems: ["claude", "resource-usage"],
    };
    await mountStatusBar();

    // Startup refresh for Claude must fire immediately instead of being skipped.
    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledTimes(1);
    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledWith({
      environmentId,
      input: { providers: ["claude"], force: false },
    });
  });

  it("refreshes a newly added allowed provider immediately when an interval is already running", async () => {
    vi.useFakeTimers();
    const environmentId = setupEnvironment({
      claude: "allow",
      codex: "allow",
      statusBarItems: ["claude", "resource-usage"],
    });
    await mountStatusBar();
    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledTimes(1);
    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledWith({
      environmentId,
      input: { providers: ["claude"], force: false },
    });
    mountedHarness.refreshProviderUsage.mockClear();

    // Re-showing an already allowed Codex meter triggers an immediate Codex-only refresh and revalidates without clearing cut-off.
    mountedHarness.usageQuery.refresh.mockClear();
    mountedHarness.usageQuery.revalidate.mockClear();
    mountedHarness.clientSettings = {
      ...mountedHarness.clientSettings,
      statusBarItems: ["claude", "codex", "resource-usage"],
    };
    await mountStatusBar();
    await act(async () => {
      await Promise.resolve();
    });
    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledTimes(1);
    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledWith({
      environmentId,
      input: { providers: ["codex"], force: false },
    });
    expect(mountedHarness.usageQuery.revalidate).toHaveBeenCalledTimes(1);
    expect(mountedHarness.usageQuery.refresh).not.toHaveBeenCalled();
    mountedHarness.refreshProviderUsage.mockClear();

    // Hiding Codex and re-granting it externally from ask -> allow while Claude polls fires a soft Codex refresh in a visible focused window.
    mountedHarness.environment = {
      ...mountedHarness.environment!,
      serverConfig: {
        environment: { capabilities: { usageAccess: true } },
        settings: { usageAccess: { claude: "allow", codex: "ask" } },
      },
    };
    await mountStatusBar();
    mountedHarness.refreshProviderUsage.mockClear();

    mountedHarness.environment = {
      ...mountedHarness.environment!,
      serverConfig: {
        environment: { capabilities: { usageAccess: true } },
        settings: { usageAccess: { claude: "allow", codex: "allow" } },
      },
    };
    await mountStatusBar();
    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledTimes(1);
    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledWith({
      environmentId,
      input: { providers: ["codex"], force: false },
    });
    mountedHarness.refreshProviderUsage.mockClear();

    // When this window initiated the grant in settings (marked pending forced refresh), it uses force: true.
    mountedHarness.environment = {
      ...mountedHarness.environment!,
      serverConfig: {
        environment: { capabilities: { usageAccess: true } },
        settings: { usageAccess: { claude: "allow", codex: "ask" } },
      },
    };
    await mountStatusBar();
    mountedHarness.refreshProviderUsage.mockClear();

    markPendingForcedProviderUsageRefresh(environmentId, "codex");
    mountedHarness.environment = {
      ...mountedHarness.environment!,
      serverConfig: {
        environment: { capabilities: { usageAccess: true } },
        settings: { usageAccess: { claude: "allow", codex: "allow" } },
      },
    };
    await mountStatusBar();
    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledTimes(1);
    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledWith({
      environmentId,
      input: { providers: ["codex"], force: true },
    });
  });

  it("revalidates cached providerUsage immediately without clearing retry latch when consent is revoked externally", async () => {
    const environmentId = setupEnvironment({
      claude: "allow",
      codex: "allow",
      statusBarItems: ["claude", "codex", "resource-usage"],
    });
    await mountStatusBar();
    mountedHarness.usageQuery.refresh.mockClear();
    mountedHarness.usageQuery.revalidate.mockClear();

    // Another client revokes Claude via settingsUpdated (without clicking StatusBarSettingsSection).
    mountedHarness.environment = {
      ...mountedHarness.environment!,
      serverConfig: {
        environment: { capabilities: { usageAccess: true } },
        settings: { usageAccess: { claude: "deny", codex: "allow" } },
      },
    };
    await mountStatusBar();
    expect(mountedHarness.usageQuery.revalidate).toHaveBeenCalledTimes(1);
    expect(mountedHarness.usageQuery.refresh).not.toHaveBeenCalled();

    // Switching to another environment with deny must not count as a revocation.
    mountedHarness.usageQuery.refresh.mockClear();
    mountedHarness.usageQuery.revalidate.mockClear();
    setupEnvironment({
      id: "env-other-deny",
      claude: "deny",
      codex: "deny",
      statusBarItems: ["claude", "codex", "resource-usage"],
    });
    await mountStatusBar();
    expect(mountedHarness.usageQuery.revalidate).not.toHaveBeenCalled();
    expect(mountedHarness.usageQuery.refresh).not.toHaveBeenCalled();

    // Switching to an older environment with Claude allowed starts polling; once settled,
    // a cross-window storage event revoking Claude revalidates immediately.
    setupEnvironment({
      id: "env-other-legacy",
      usageAccessSupported: false,
      statusBarItems: ["claude", "codex", "resource-usage"],
    });
    const legacyId = mountedHarness.environmentId!;
    const storageKey = fallbackUsageAccessStorageKey(legacyId);
    const allowPayload = JSON.stringify({ claude: "allow", codex: "ask" });
    localStorage.setItem(storageKey, allowPayload);
    setFallbackUsageAccess(legacyId, "claude", "allow");
    await mountStatusBar();
    await act(async () => {
      await Promise.resolve();
    });
    mountedHarness.usageQuery.refresh.mockClear();
    mountedHarness.usageQuery.revalidate.mockClear();

    const askPayload = JSON.stringify({ claude: "ask", codex: "ask" });
    localStorage.setItem(storageKey, askPayload);
    await act(async () => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: storageKey,
          newValue: askPayload,
          storageArea: localStorage,
        }),
      );
    });
    expect(mountedHarness.usageQuery.revalidate).toHaveBeenCalledTimes(1);
    expect(mountedHarness.usageQuery.refresh).not.toHaveBeenCalled();
    expect(environmentId).not.toBe(legacyId);
  });

  it("uses >= 4.5:1 WCAG AA semantic contrast tokens for consent popover copy and Allow button", async () => {
    setupEnvironment({
      claude: "ask",
      codex: "ask",
      statusBarItems: ["claude", "resource-usage"],
    });
    const host = await mountStatusBar();

    const trigger = Array.from(host.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Allow Claude?"),
    );
    await act(async () => {
      trigger?.click();
    });

    const explanation = Array.from(host.querySelectorAll("p")).find((paragraph) =>
      paragraph.textContent?.includes("Read Claude sign-in"),
    );
    expect(explanation).toBeDefined();
    expect(explanation?.className).not.toContain("text-muted-foreground");
    const explanationUsesPopoverToken =
      explanation?.className.includes("text-popover-foreground") ||
      explanation?.className.includes("text-foreground");
    expect(explanationUsesPopoverToken).toBe(true);

    const allowButton = Array.from(host.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Allow",
    );
    expect(allowButton).toBeDefined();
    expect(allowButton?.className).not.toContain("bg-primary");
    expect(allowButton?.className).toContain("bg-foreground");
    expect(allowButton?.className).toContain("text-background");

    for (const theme of [BASE_TOKEN_VALUES.light, BASE_TOKEN_VALUES.dark]) {
      const popoverForeground = theme["popover-foreground"] ?? "";
      const popover = theme.popover ?? "";
      const background = theme.background ?? "";
      const foreground = theme.foreground ?? "";
      expect(popoverForeground).not.toBe("");
      expect(popover).not.toBe("");
      expect(background).not.toBe("");
      expect(foreground).not.toBe("");
      expect(contrastRatio(popoverForeground, popover)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(background, foreground)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("restores keyboard focus to the replacement chip on Allow and to a surviving footer control on Don't allow", async () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      rafCallbacks.push(callback);
      return rafCallbacks.length;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

    setupEnvironment({
      claude: "ask",
      codex: "ask",
      statusBarItems: ["claude", "codex", "resource-usage"],
    });
    const host = await mountStatusBar();

    // 1. Allow Claude -> focus moves to the replacement Claude usage chip button.
    const claudeTrigger = Array.from(host.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Allow Claude?"),
    );
    await act(async () => {
      claudeTrigger?.click();
    });
    const allowButton = Array.from(host.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Allow",
    );
    expect(allowButton).toBeDefined();
    allowButton?.focus();
    expect(document.activeElement).toBe(allowButton);

    mountedHarness.updateSettings.mockImplementation(async () => {
      mountedHarness.environment = {
        ...mountedHarness.environment!,
        serverConfig: {
          environment: { capabilities: { usageAccess: true } },
          settings: { usageAccess: { claude: "allow", codex: "ask" } },
        },
      };
      return { _tag: "Success", value: {} };
    });

    await act(async () => {
      allowButton?.click();
      await Promise.resolve();
    });
    await mountStatusBar();
    await act(async () => {
      while (rafCallbacks.length > 0) {
        rafCallbacks.shift()?.(16);
      }
    });

    const claudeChipButton = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Claude usage"]',
    );
    expect(claudeChipButton).not.toBeNull();
    expect(document.activeElement).toBe(claudeChipButton);

    // 2. Don't allow Codex -> focus moves to a surviving footer button instead of document.body.
    const codexTrigger = Array.from(host.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Allow Codex?"),
    );
    await act(async () => {
      codexTrigger?.click();
    });
    const dontAllowButton = Array.from(host.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Don't allow",
    );
    expect(dontAllowButton).toBeDefined();
    dontAllowButton?.focus();
    expect(document.activeElement).toBe(dontAllowButton);

    mountedHarness.updateSettings.mockImplementation(async () => {
      mountedHarness.environment = {
        ...mountedHarness.environment!,
        serverConfig: {
          environment: { capabilities: { usageAccess: true } },
          settings: { usageAccess: { claude: "allow", codex: "deny" } },
        },
      };
      return { _tag: "Success", value: {} };
    });

    await act(async () => {
      dontAllowButton?.click();
      await Promise.resolve();
    });
    await mountStatusBar();
    await act(async () => {
      while (rafCallbacks.length > 0) {
        rafCallbacks.shift()?.(32);
      }
    });

    const statusBar = host.querySelector('[data-testid="app-status-bar"]');
    expect(document.activeElement).not.toBe(document.body);
    expect(statusBar?.contains(document.activeElement)).toBe(true);
  });

  it("suppresses stale pre-revocation provider snapshot across rapid allow -> deny -> allow until fresh readAt arrives", async () => {
    const t1 = DateTime.makeUnsafe("2026-07-07T18:00:00.000Z");
    const t2 = DateTime.makeUnsafe("2026-07-07T18:01:00.000Z");
    setupEnvironment({
      claude: "allow",
      codex: "allow",
      statusBarItems: ["claude", "codex", "resource-usage"],
    });
    mountedHarness.usageQuery.data = {
      ...usage,
      readAt: t1,
      providers: [
        {
          ...usage.providers[0]!,
          session: { usedPercent: 100, windowMinutes: 300, resetsAt: null, resetDescription: null },
          updatedAt: t1,
        },
        {
          ...usage.providers[1]!,
          updatedAt: t1,
        },
      ],
    };

    const host = await mountStatusBar();
    expect(host.querySelector('[data-provider="claude"]')).not.toBeNull();
    expect(host.querySelector('[data-provider="codex"]')).not.toBeNull();

    // Revoke Claude allow -> deny while shared query still holds pre-revocation T1.
    mountedHarness.environment = {
      ...mountedHarness.environment!,
      serverConfig: {
        environment: { capabilities: { usageAccess: true } },
        settings: { usageAccess: { claude: "deny", codex: "allow" } },
      },
    };
    await mountStatusBar();
    expect(host.querySelector('[data-provider="claude"]')).toBeNull();
    expect(host.querySelector('[data-provider="codex"]')).not.toBeNull();

    // Re-allow rapidly while revalidation query is still pending and returning T1.
    mountedHarness.environment = {
      ...mountedHarness.environment!,
      serverConfig: {
        environment: { capabilities: { usageAccess: true } },
        settings: { usageAccess: { claude: "allow", codex: "allow" } },
      },
    };
    await mountStatusBar();
    expect(host.querySelector('[data-provider="claude"]')).toBeNull();
    expect(host.querySelector('[data-provider="codex"]')).not.toBeNull();

    // Once fresh snapshot T2 settles, Claude reappears with the fresh reading.
    mountedHarness.usageQuery.data = {
      ...usage,
      readAt: t2,
      providers: [
        { ...usage.providers[0]!, updatedAt: t2 },
        { ...usage.providers[1]!, updatedAt: t2 },
      ],
    };
    await mountStatusBar();
    expect(host.querySelector('[data-provider="claude"]')).not.toBeNull();
    expect(host.querySelector('[data-provider="codex"]')).not.toBeNull();
  });

  it("does not dispatch force: true or duplicate refreshes in an unfocused or hidden background window on external settingsUpdated grant", async () => {
    const visibilitySpy = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const focusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(false);

    setupEnvironment({
      claude: "allow",
      codex: "ask",
      statusBarItems: ["claude", "codex", "resource-usage"],
    });
    await mountStatusBar();
    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledTimes(1);
    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledWith({
      environmentId: mountedHarness.environmentId,
      input: { providers: ["claude"], force: false },
    });
    mountedHarness.refreshProviderUsage.mockClear();

    // Another window grants Codex access; this background hidden/unfocused window receives settingsUpdated.
    mountedHarness.environment = {
      ...mountedHarness.environment!,
      serverConfig: {
        environment: { capabilities: { usageAccess: true } },
        settings: { usageAccess: { claude: "allow", codex: "allow" } },
      },
    };
    await mountStatusBar();
    expect(mountedHarness.refreshProviderUsage).not.toHaveBeenCalled();

    // Also verify visible-but-unfocused background window dispatches 0 force: true or duplicate refreshes.
    visibilitySpy.mockReturnValue("visible");
    focusSpy.mockReturnValue(false);
    mountedHarness.environment = {
      ...mountedHarness.environment!,
      serverConfig: {
        environment: { capabilities: { usageAccess: true } },
        settings: { usageAccess: { claude: "allow", codex: "ask" } },
      },
    };
    await mountStatusBar();
    mountedHarness.refreshProviderUsage.mockClear();
    mountedHarness.environment = {
      ...mountedHarness.environment!,
      serverConfig: {
        environment: { capabilities: { usageAccess: true } },
        settings: { usageAccess: { claude: "allow", codex: "allow" } },
      },
    };
    await mountStatusBar();
    expect(mountedHarness.refreshProviderUsage).not.toHaveBeenCalled();

    // When this window becomes active & focused again, soft polling resumes with force: false.
    focusSpy.mockReturnValue(true);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledTimes(1);
    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledWith({
      environmentId: mountedHarness.environmentId,
      input: { providers: ["claude", "codex"], force: false },
    });
  });

  it("refreshes a newly visible allowed sibling provider immediately while another provider's Allow save is pending", async () => {
    vi.useFakeTimers();
    const environmentId = setupEnvironment({
      claude: "ask",
      codex: "allow",
      statusBarItems: ["claude", "resource-usage"],
    });
    const host = await mountStatusBar();
    expect(mountedHarness.refreshProviderUsage).not.toHaveBeenCalled();

    const claudeTrigger = Array.from(host.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Allow Claude?"),
    );
    await act(async () => {
      claudeTrigger?.click();
    });
    const allowButton = Array.from(host.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Allow",
    );

    let resolveWrite!: (value: unknown) => void;
    mountedHarness.updateSettings.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveWrite = resolve;
        }),
    );

    await act(async () => {
      allowButton?.click();
    });

    // While Claude's Allow save is pending, show already-allowed Codex without advancing 30s timers.
    mountedHarness.clientSettings = {
      ...mountedHarness.clientSettings,
      statusBarItems: ["claude", "codex", "resource-usage"],
    };
    await mountStatusBar();

    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledTimes(1);
    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledWith({
      environmentId,
      input: { providers: ["codex"], force: false },
    });
    mountedHarness.refreshProviderUsage.mockClear();

    // Resolve Claude's Allow save -> fires Claude's forced refresh once.
    mountedHarness.environment = {
      ...mountedHarness.environment!,
      serverConfig: {
        environment: { capabilities: { usageAccess: true } },
        settings: { usageAccess: { claude: "allow", codex: "allow" } },
      },
    };
    await act(async () => {
      resolveWrite({ _tag: "Success", value: {} });
      await Promise.resolve();
    });
    await mountStatusBar();

    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledTimes(1);
    expect(mountedHarness.refreshProviderUsage).toHaveBeenCalledWith({
      environmentId,
      input: { providers: ["claude"], force: true },
    });
  });

  it("keeps focus restoration armed when Don't allow resolves before the deny config push unmounts the trigger", async () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      rafCallbacks.push(callback);
      return rafCallbacks.length;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

    setupEnvironment({
      claude: "ask",
      codex: "allow",
      statusBarItems: ["claude", "codex", "resource-usage"],
    });
    const host = await mountStatusBar();

    const claudeTrigger = Array.from(host.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Allow Claude?"),
    );
    await act(async () => {
      claudeTrigger?.click();
    });
    const dontAllowButton = Array.from(host.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Don't allow",
    );
    expect(dontAllowButton).toBeDefined();
    dontAllowButton?.focus();
    expect(document.activeElement).toBe(dontAllowButton);

    // Resolve updateSettings without changing environment yet; Base UI returns focus to the
    // still-mounted trigger when the popover closes before the server settingsUpdated push arrives.
    mountedHarness.updateSettings.mockResolvedValue({ _tag: "Success", value: {} });
    await act(async () => {
      dontAllowButton?.click();
      await Promise.resolve();
    });
    claudeTrigger?.focus();
    expect(document.activeElement).toBe(claudeTrigger);
    await act(async () => {
      while (rafCallbacks.length > 0) {
        rafCallbacks.shift()?.(16);
      }
    });

    // Now deliver the deny config update and re-render, unmounting the trigger.
    mountedHarness.environment = {
      ...mountedHarness.environment!,
      serverConfig: {
        environment: { capabilities: { usageAccess: true } },
        settings: { usageAccess: { claude: "deny", codex: "allow" } },
      },
    };
    await mountStatusBar();
    await act(async () => {
      while (rafCallbacks.length > 0) {
        rafCallbacks.shift()?.(32);
      }
    });

    const statusBar = host.querySelector('[data-testid="app-status-bar"]');
    expect(document.activeElement).not.toBe(document.body);
    expect(statusBar?.contains(document.activeElement)).toBe(true);
  });

  it("moves focus to the status bar footer element when Don't allow removes the only focusable footer control", async () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      rafCallbacks.push(callback);
      return rafCallbacks.length;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

    setupEnvironment({
      claude: "ask",
      codex: "deny",
      statusBarItems: ["claude"],
    });
    const host = await mountStatusBar();

    const claudeTrigger = Array.from(host.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Allow Claude?"),
    );
    expect(claudeTrigger).toBeDefined();
    await act(async () => {
      claudeTrigger?.click();
    });
    const dontAllowButton = Array.from(host.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Don't allow",
    );
    expect(dontAllowButton).toBeDefined();
    dontAllowButton?.focus();
    expect(document.activeElement).toBe(dontAllowButton);

    mountedHarness.updateSettings.mockImplementation(async () => {
      mountedHarness.environment = {
        ...mountedHarness.environment!,
        serverConfig: {
          environment: { capabilities: { usageAccess: true } },
          settings: { usageAccess: { claude: "deny", codex: "deny" } },
        },
      };
      return { _tag: "Success", value: {} };
    });

    await act(async () => {
      dontAllowButton?.click();
      await Promise.resolve();
    });
    await mountStatusBar();
    await act(async () => {
      while (rafCallbacks.length > 0) {
        rafCallbacks.shift()?.(16);
      }
    });

    const statusBar = host.querySelector('[data-testid="app-status-bar"]');
    expect(statusBar).not.toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(statusBar);
  });
});
