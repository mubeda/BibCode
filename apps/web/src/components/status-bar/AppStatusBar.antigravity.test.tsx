// @vitest-environment happy-dom

import type {
  ServerProviderUsageProvider,
  ServerProviderUsageResult,
  ServerProviderUsageSnapshot,
} from "@bibcode/contracts";
import { EnvironmentId } from "@bibcode/contracts";
import * as DateTime from "effect/DateTime";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  __resetProviderUsageFallbackConsentForTests,
  fallbackUsageAccessStorageKey,
} from "../../state/providerUsageFallbackConsent";
import {
  AppStatusBar,
  AppStatusBarView,
  STATUS_BAR_ANTIGRAVITY_USAGE_REFRESH_INTERVAL_MS,
  createStatusBarRefreshHandler,
  startStatusBarUsageAutoRefresh,
  type StatusBarWindowActivity,
} from "./AppStatusBar";
import { ProviderUsageControl } from "./ProviderUsageControl";

const harness = vi.hoisted(() => ({
  environmentId: null as EnvironmentId | null,
  environment: null as {
    environmentId: EnvironmentId;
    label: string;
    connection: { phase: string; error: string | null; traceId: null };
    serverConfig: {
      environment: {
        capabilities: {
          usageAccess: boolean;
          antigravityUsageAccess?: boolean;
        };
      };
      settings: {
        usageAccess: {
          claude: "ask" | "allow" | "deny";
          codex: "ask" | "allow" | "deny";
          antigravity?: "ask" | "allow" | "deny";
        };
      };
    } | null;
  } | null,
  clientSettings: {
    statusBarItems: ["claude", "codex", "resource-usage"] as string[],
    statusBarUsageMode: "detailed" as const,
    usagePercentageDisplay: "remaining" as const,
  },
  providerUsageInputs: [] as unknown[],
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
  updateSettings: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("./McpAgentIndicator", () => ({ McpAgentIndicator: () => null }));
vi.mock("./SlowRequestsIndicator", () => ({ SlowRequestsIndicator: () => null }));
vi.mock("./ProfilerRecordingSegment", () => ({ ProfilerRecordingSegment: () => null }));
vi.mock("./ResourceUsageSegment", () => ({ ResourceUsageSegment: () => null }));
vi.mock("../../rpc/requestLatencyState", () => ({ useHasSlowRpcAckRequests: () => false }));
vi.mock("../../state/terminalSessions", () => ({ useKnownTerminalSessions: () => [] }));
vi.mock("../../hooks/useSettings", () => ({
  useClientSettingsHydrated: () => true,
  useClientSettings: (selector: (settings: typeof harness.clientSettings) => unknown) =>
    selector(harness.clientSettings),
}));
vi.mock("../../state/entities", () => ({
  useActiveEnvironmentId: () => harness.environmentId,
}));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: harness.environment ? [harness.environment] : [] }),
  useEnvironment: () => harness.environment,
  usePrimaryLocalEnvironmentForSelected: () => null,
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (input: { kind?: string } | null) =>
    input?.kind === "usage"
      ? harness.usageQuery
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
    providerUsage: (args: { environmentId: EnvironmentId; input: unknown }) => {
      harness.providerUsageInputs.push(args.input);
      return { kind: "usage", args };
    },
    processDiagnostics: (args: unknown) => ({ kind: "diagnostics", args }),
    refreshProviderUsage: { label: "refreshProviderUsage" },
    consumeCodexRateLimitReset: { label: "consumeCodexRateLimitReset" },
    updateSettings: { label: "updateSettings" },
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: { label?: string }) => {
    if (command.label === "refreshProviderUsage") return harness.refreshProviderUsage;
    if (command.label === "updateSettings") return harness.updateSettings;
    return vi.fn().mockResolvedValue({ _tag: "Success", value: undefined });
  },
}));
vi.mock("../ui/popover", () => ({
  Popover: ({
    children,
    open,
  }: {
    children: React.ReactNode;
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
  }) => <div data-popover-open={open ? "true" : "false"}>{children}</div>,
  PopoverTrigger: ({
    children,
    ...props
  }: React.ComponentProps<"button"> & { children: React.ReactNode }) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
  PopoverPopup: ({
    children,
    viewportClassName: _viewportClassName,
    ...props
  }: React.ComponentProps<"div"> & { viewportClassName?: string }) => (
    <div {...props}>{children}</div>
  ),
}));

const readAt = DateTime.makeUnsafe("2026-11-21T18:00:00.000Z");
const usageWindow = (usedPercent: number, windowMinutes: number) => ({
  usedPercent,
  windowMinutes,
  resetsAt: DateTime.makeUnsafe("2026-11-22T02:28:19.000Z"),
  resetDescription: null,
});

function snapshot(
  provider: ServerProviderUsageProvider,
  patch: Partial<ServerProviderUsageSnapshot> = {},
): ServerProviderUsageSnapshot {
  return {
    provider,
    status: "ok",
    session: usageWindow(20, 300),
    weekly: usageWindow(45, 10_080),
    fableWeekly: null,
    windowGroups: [],
    planType: null,
    rateLimitResetCredits: null,
    updatedAt: readAt,
    error: null,
    metadata: {},
    ...patch,
  };
}

const antigravitySnapshot = (): ServerProviderUsageSnapshot =>
  snapshot("antigravity", {
    session: null,
    weekly: null,
    windowGroups: [
      {
        id: "gemini",
        label: "Gemini models",
        session: usageWindow(50, 300),
        weekly: usageWindow(1, 10_080),
      },
    ],
  });

const result = (...providers: ServerProviderUsageSnapshot[]): ServerProviderUsageResult => ({
  readAt,
  isFetching: false,
  providers,
});

const diagnostics = {
  diagnostics: null,
  queryError: null,
};

function createFakeActivity(initial: { visible: boolean; focused: boolean }): {
  activity: StatusBarWindowActivity;
  setVisible: (visible: boolean) => void;
  setFocused: (focused: boolean) => void;
} {
  let visible = initial.visible;
  let focused = initial.focused;
  const windowTarget = new EventTarget();
  const documentTarget = new EventTarget();
  const activity: StatusBarWindowActivity = {
    window: windowTarget,
    document: Object.assign(documentTarget, {
      get visibilityState(): DocumentVisibilityState {
        return visible ? "visible" : "hidden";
      },
      hasFocus: () => focused,
    }),
  };
  return {
    activity,
    setVisible(next) {
      visible = next;
      documentTarget.dispatchEvent(new Event("visibilitychange"));
    },
    setFocused(next) {
      focused = next;
      windowTarget.dispatchEvent(new Event(next ? "focus" : "blur"));
    },
  };
}

let mountedRoot: Root | null = null;
let mountedContainer: HTMLDivElement | null = null;

async function mountStatusBar(): Promise<void> {
  if (mountedContainer === null) {
    mountedContainer = document.createElement("div");
    document.body.append(mountedContainer);
    mountedRoot = createRoot(mountedContainer);
  }
  await act(async () => {
    mountedRoot?.render(<AppStatusBar />);
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  __resetProviderUsageFallbackConsentForTests();
  harness.environmentId = EnvironmentId.make("environment-1");
  harness.environment = {
    environmentId: EnvironmentId.make("environment-1"),
    label: "Local",
    connection: { phase: "connected", error: null, traceId: null },
    serverConfig: {
      environment: {
        capabilities: { usageAccess: true, antigravityUsageAccess: true },
      },
      settings: {
        usageAccess: { claude: "ask", codex: "ask", antigravity: "ask" },
      },
    },
  };
  harness.clientSettings = {
    statusBarItems: ["claude", "codex", "resource-usage"],
    statusBarUsageMode: "detailed",
    usagePercentageDisplay: "remaining",
  };
  harness.providerUsageInputs.length = 0;
  harness.usageQuery = {
    data: result(snapshot("claude"), snapshot("codex")),
    emission: { _tag: "Success", waiting: false },
    error: null,
    isPending: false,
    refresh: vi.fn(),
    revalidate: vi.fn(),
    requiresRetry: false,
  };
  harness.refreshProviderUsage.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  harness.updateSettings.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
});

afterEach(async () => {
  if (mountedRoot !== null) {
    await act(async () => {
      mountedRoot?.unmount();
    });
    mountedRoot = null;
  }
  mountedContainer?.remove();
  mountedContainer = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
  __resetProviderUsageFallbackConsentForTests();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
});

describe("Antigravity opt-in status-bar usage meter (#452)", () => {
  it("stays hidden by default (toggle OFF) and issues zero Antigravity refresh RPCs", async () => {
    const markup = renderToStaticMarkup(
      <AppStatusBarView
        usage={result(snapshot("claude"), snapshot("codex"), antigravitySnapshot())}
        diagnostics={diagnostics}
        localDiagnostics={null}
        terminalCount={0}
        showClaudeUsage
        showCodexUsage
        showResourceUsage={false}
        presentationNow={readAt}
        onRefresh={() => undefined}
      />,
    );

    expect(markup).toContain('data-provider="claude"');
    expect(markup).toContain('data-provider="codex"');
    expect(markup).not.toContain('data-provider="antigravity"');

    await mountStatusBar();
    expect(harness.refreshProviderUsage).not.toHaveBeenCalled();
    expect(harness.providerUsageInputs.at(-1)).toEqual({});
  });

  it("supports fresh-user consent flow: renders consent prompt when enabled, saves allow, requests antigravity, and renders quota", async () => {
    harness.clientSettings.statusBarItems = ["antigravity"];
    harness.usageQuery.data = result(snapshot("claude"), snapshot("codex"));

    await mountStatusBar();

    // Named providerUsage read requests Antigravity once enabled on capable server.
    expect(harness.providerUsageInputs.at(-1)).toEqual({
      providers: ["claude", "codex", "antigravity"],
    });
    // Consent control renders for Antigravity when usageAccess.antigravity === "ask".
    expect(mountedContainer?.textContent).toContain("Allow Antigravity?");
    expect(harness.refreshProviderUsage).not.toHaveBeenCalled();

    // Grant access through the consent button.
    const allowButton = Array.from(mountedContainer?.querySelectorAll("button") ?? []).find(
      (btn) => btn.textContent?.trim() === "Allow",
    );
    expect(allowButton).toBeDefined();

    await act(async () => {
      allowButton?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(harness.updateSettings).toHaveBeenCalledWith({
      environmentId: EnvironmentId.make("environment-1"),
      input: { patch: { usageAccess: { antigravity: "allow" } } },
    });
    expect(harness.refreshProviderUsage).toHaveBeenCalledWith({
      environmentId: EnvironmentId.make("environment-1"),
      input: { providers: ["antigravity"], force: true },
    });

    // After server persists consent and returns Antigravity usage snapshot, meter renders quota.
    harness.environment!.serverConfig!.settings.usageAccess.antigravity = "allow";
    harness.usageQuery.data = result(snapshot("claude"), snapshot("codex"), antigravitySnapshot());
    await mountStatusBar();

    expect(mountedContainer?.innerHTML).toContain('data-provider="antigravity"');
    expect(mountedContainer?.textContent).toContain("Gemini models");
  });

  it("enforces 5-minute Antigravity client poll cadence across blur/refocus and sends zero RPCs while hidden or unfocused", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-04T12:00:00.000Z"));

    // 1) Hidden/unfocused window emits ZERO RPCs across 10 minutes.
    const hidden = createFakeActivity({ visible: false, focused: false });
    const hiddenRefresh = vi.fn();
    const stopHidden = startStatusBarUsageAutoRefresh({
      refresh: hiddenRefresh,
      intervalMs: STATUS_BAR_ANTIGRAVITY_USAGE_REFRESH_INTERVAL_MS,
      minRefreshIntervalMs: STATUS_BAR_ANTIGRAVITY_USAGE_REFRESH_INTERVAL_MS,
      requireActiveOnStart: true,
      activity: hidden.activity,
    });
    vi.advanceTimersByTime(10 * 60_000);
    expect(hiddenRefresh).toHaveBeenCalledTimes(0);
    stopHidden();

    // 2) Focused start + two immediate blur/refocus cycles -> ONE initial call, ZERO early
    // refocus calls before 300s, and a SECOND call only once 300s elapse while focused.
    const focused = createFakeActivity({ visible: true, focused: true });
    const focusedRefresh = vi.fn();
    const stopFocused = startStatusBarUsageAutoRefresh({
      refresh: focusedRefresh,
      intervalMs: STATUS_BAR_ANTIGRAVITY_USAGE_REFRESH_INTERVAL_MS,
      minRefreshIntervalMs: STATUS_BAR_ANTIGRAVITY_USAGE_REFRESH_INTERVAL_MS,
      requireActiveOnStart: true,
      activity: focused.activity,
    });
    expect(focusedRefresh).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1_000);
    focused.setFocused(false);
    vi.advanceTimersByTime(1_000);
    focused.setFocused(true);
    expect(focusedRefresh).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(10_000);
    focused.setFocused(false);
    vi.advanceTimersByTime(5_000);
    focused.setFocused(true);
    expect(focusedRefresh).toHaveBeenCalledTimes(1);

    // 299s total elapsed -> still only 1 call.
    vi.advanceTimersByTime(282_000);
    expect(focusedRefresh).toHaveBeenCalledTimes(1);

    // 300s total elapsed while focused -> 2nd call fires.
    vi.advanceTimersByTime(1_000);
    expect(focusedRefresh).toHaveBeenCalledTimes(2);
    stopFocused();
  });

  it("renders unavailable with no consent prompt and issues zero Antigravity refresh RPCs on older servers lacking antigravityUsageAccess even if local consent says allow", async () => {
    const legacyId = EnvironmentId.make("legacy-env");
    harness.environmentId = legacyId;
    harness.clientSettings.statusBarItems = ["antigravity"];
    localStorage.setItem(
      fallbackUsageAccessStorageKey(legacyId),
      JSON.stringify({ claude: "allow", codex: "allow", antigravity: "allow" }),
    );
    harness.environment = {
      environmentId: legacyId,
      label: "Older Host",
      connection: { phase: "connected", error: null, traceId: null },
      serverConfig: {
        environment: {
          capabilities: { usageAccess: true, antigravityUsageAccess: false },
        },
        settings: {
          usageAccess: { claude: "allow", codex: "allow", antigravity: "allow" },
        },
      },
    };

    await mountStatusBar();

    expect(mountedContainer?.innerHTML).toContain('data-provider="antigravity"');
    expect(mountedContainer?.textContent).toContain(
      "Antigravity usage is unavailable on this server. Update the server to enable it.",
    );
    expect(mountedContainer?.textContent).not.toContain("Allow Antigravity?");
    expect(harness.refreshProviderUsage).not.toHaveBeenCalled();
    expect(harness.providerUsageInputs.at(-1)).toEqual({});
  });

  it("an unknown provider renders nothing, never another provider", () => {
    const unknown = snapshot("mystery" as ServerProviderUsageProvider);
    const markup = renderToStaticMarkup(
      <ProviderUsageControl
        iconOnly={false}
        statusBarUsageMode="detailed"
        viewModel={{
          provider: unknown.provider,
          status: "ok",
          windows: [],
          detailedWindows: [],
          compactWindows: [],
          groups: [],
          plan: null,
          credits: null,
          updatedAt: readAt,
          error: null,
        }}
        onOpenProviderSettings={() => undefined}
      />,
    );
    expect(markup).toBe("");
  });

  it("default refresh handler refreshes Claude and Codex unless providers explicitly includes antigravity", async () => {
    const refreshProviderUsage = vi.fn().mockResolvedValue(undefined);
    await createStatusBarRefreshHandler({
      environmentId: EnvironmentId.make("environment-1"),
      refreshProviderUsage,
      refreshUsageQuery: vi.fn(),
      refreshProcessDiagnostics: vi.fn(),
      refreshLocalProcessDiagnostics: null,
    })(true);

    expect(refreshProviderUsage).toHaveBeenCalledTimes(1);
    expect(refreshProviderUsage.mock.calls[0]?.[0].input).toEqual({
      providers: ["claude", "codex"],
      force: true,
    });
  });
});
