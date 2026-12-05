import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  ProviderUsageAccess,
  ServerProviderUsageProvider,
  ServerProviderUsageResult,
} from "@bibcode/contracts";
import type {
  ClientSettings,
  StatusBarUsageMode,
  UsagePercentageDisplay,
} from "@bibcode/contracts/settings";
import { useNavigate } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { RefreshCwIcon } from "lucide-react";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { useClientSettings, useClientSettingsHydrated } from "../../hooks/useSettings";
import { useHasSlowRpcAckRequests } from "../../rpc/requestLatencyState";
import { useActiveEnvironmentId } from "../../state/entities";
import { useEnvironment, usePrimaryLocalEnvironmentForSelected } from "../../state/environments";
import {
  consumePendingForcedProviderUsageRefresh,
  filterRevokedProviderUsage,
  resolveEffectiveUsageAccess,
  setFallbackUsageAccess,
  useFallbackUsageAccess,
  useInvalidateUsageOnConsentRevoke,
  type UsageConsentProvider,
} from "../../state/providerUsageFallbackConsent";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useKnownTerminalSessions } from "../../state/terminalSessions";
import { useAtomCommand } from "../../state/use-atom-command";
import { AntigravityIcon, ClaudeAI, OpenAI } from "../Icons";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { ProviderUsageControl } from "./ProviderUsageControl";
import { McpAgentIndicator } from "./McpAgentIndicator";
import { ProfilerRecordingSegment } from "./ProfilerRecordingSegment";
import { ResourceUsageSegment } from "./ResourceUsageSegment";
import { SlowRequestsIndicator } from "./SlowRequestsIndicator";
import {
  environmentNotConnectedReason,
  type ResourceDiagnosticsQueryState,
} from "./statusBarPresentation";
import {
  buildProviderUsageViewModels,
  providerUsageLabel,
  providerUsageRelativeLabelKey,
  type ProviderUsageViewModel,
} from "./providerUsagePresentation";

export const STATUS_BAR_USAGE_REFRESH_INTERVAL_MS = 30_000;
export const STATUS_BAR_ANTIGRAVITY_USAGE_REFRESH_INTERVAL_MS = 5 * 60_000;
const STATUS_BAR_ANTIGRAVITY_CLIENT_JITTER_BUFFER_MS = 2_000;
export const STATUS_BAR_RESOURCE_REFRESH_INTERVAL_MS = 2_000;
export const STATUS_BAR_USAGE_ICON_ONLY_BREAKPOINT_PX = 820;

// The bar's own look, shared by the full status bar and the hosted app's slow-request bar.
const STATUS_BAR_CLASS_NAME =
  "relative z-20 flex h-6 min-h-6 shrink-0 items-center gap-3 border-t border-panel-separator bg-background px-3 text-xs";

const STATUS_BAR_TABBABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
  "[contenteditable='true']",
].join(", ");
const STATUS_BAR_UNFOCUSABLE_ANCESTOR_SELECTOR =
  "[inert], [hidden], [aria-hidden='true'], [data-base-ui-focus-guard]";

type StatusBarUsageRefresh = () => void | Promise<unknown>;
type ProviderUsageQueryEmission = AsyncResult.AsyncResult<ServerProviderUsageResult, unknown>;

interface ProviderUsageResetOverlay {
  readonly usage: ServerProviderUsageResult;
  readonly queryEmission: ProviderUsageQueryEmission;
}

interface ProviderUsagePresentation {
  readonly snapshots: ServerProviderUsageResult["providers"];
  readonly percentageDisplay: UsagePercentageDisplay;
  readonly showClaudeUsage: boolean;
  readonly showCodexUsage: boolean;
  readonly showAntigravityUsage: boolean;
  readonly claudeUsageAccess: ProviderUsageAccess;
  readonly codexUsageAccess: ProviderUsageAccess;
  readonly antigravityUsageAccess: ProviderUsageAccess;
  readonly antigravityUsageSupported: boolean;
  readonly relativeLabelKey: string;
  readonly providers: ReadonlyArray<ProviderUsageViewModel>;
}

interface StatusBarClientSettings {
  readonly showClaudeUsage: boolean;
  readonly showCodexUsage: boolean;
  readonly showAntigravityUsage: boolean;
  readonly showResourceUsage: boolean;
  readonly statusBarUsageMode: StatusBarUsageMode;
  readonly usagePercentageDisplay: UsagePercentageDisplay;
}

const EMPTY_PROVIDER_USAGE_CACHE_ATOM = Atom.make<ProviderUsageResetOverlay | null>(null);
const providerUsageResetCacheAtom = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make<ProviderUsageResetOverlay | null>(null),
);

function providerGrantKey(environmentId: EnvironmentId, provider: UsageConsentProvider): string {
  return `${environmentId}:${provider}`;
}

const selectStatusBarClientSettings = (settings: ClientSettings): StatusBarClientSettings => ({
  showClaudeUsage: settings.statusBarItems.includes("claude"),
  showCodexUsage: settings.statusBarItems.includes("codex"),
  showAntigravityUsage: settings.statusBarItems.includes("antigravity"),
  showResourceUsage: settings.statusBarItems.includes("resource-usage"),
  statusBarUsageMode: settings.statusBarUsageMode,
  usagePercentageDisplay: settings.usagePercentageDisplay,
});
const equalStatusBarClientSettings = (
  previous: StatusBarClientSettings,
  next: StatusBarClientSettings,
): boolean =>
  previous.showClaudeUsage === next.showClaudeUsage &&
  previous.showCodexUsage === next.showCodexUsage &&
  previous.showAntigravityUsage === next.showAntigravityUsage &&
  previous.showResourceUsage === next.showResourceUsage &&
  previous.statusBarUsageMode === next.statusBarUsageMode &&
  previous.usagePercentageDisplay === next.usagePercentageDisplay;
const NOOP_OPEN_PROVIDER_SETTINGS = (): void => {};
// The clock has no subscription: the bar samples it whenever it renders, as each poll does.
const NOOP_CLOCK_SUBSCRIBE = (): (() => void) => () => {};
const EMPTY_PROVIDER_USAGE_SNAPSHOTS: ServerProviderUsageResult["providers"] = [];

function visibleProviderUsage(
  queried: ServerProviderUsageResult | null,
  queryEmission: ProviderUsageQueryEmission,
  reset: ProviderUsageResetOverlay | null,
): ServerProviderUsageResult | null {
  return reset !== null && isProviderUsageResetCurrent(reset, queryEmission)
    ? reset.usage
    : queried;
}

function buildProviderUsagePresentation(
  input: Omit<ProviderUsagePresentation, "providers">,
  presentationNow: DateTime.Utc | undefined,
): ProviderUsagePresentation {
  const now = presentationNow ?? DateTime.nowUnsafe();
  const derived = buildProviderUsageViewModels(input.snapshots, {
    now,
    percentageDisplay: input.percentageDisplay,
  });
  const byProvider = new Map(derived.map((provider) => [provider.provider, provider]));
  return {
    ...input,
    providers: (["claude", "codex", "antigravity"] as const).flatMap((provider) => {
      if (provider === "antigravity") {
        if (!input.showAntigravityUsage) return [];
        if (!input.antigravityUsageSupported) {
          return [
            {
              provider: "antigravity",
              status: "unavailable",
              windows: [],
              detailedWindows: [],
              compactWindows: [],
              groups: [],
              plan: null,
              credits: null,
              updatedAt: now,
              error:
                "Antigravity usage is unavailable on this server. Update the server to enable it.",
            },
          ];
        }
        if (input.antigravityUsageAccess !== "allow") return [];
        const viewModel = byProvider.get("antigravity");
        return viewModel !== undefined ? [viewModel] : [];
      }
      const visible = {
        claude: input.showClaudeUsage && input.claudeUsageAccess === "allow",
        codex: input.showCodexUsage && input.codexUsageAccess === "allow",
      }[provider];
      if (!visible) return [];
      const viewModel = byProvider.get(provider);
      return viewModel !== undefined ? [viewModel] : [];
    }),
  };
}

function isProviderUsageResetCurrent(
  reset: ProviderUsageResetOverlay,
  emission: ProviderUsageQueryEmission,
): boolean {
  if (reset.queryEmission === emission) return true;
  // SWR waiting and failure-with-previous emissions are transitional: neither
  // is an authoritative replacement for the command result. A settled success
  // supersedes the overlay, while Initial/failure-without-previous invalidate it.
  return (
    (emission._tag === "Success" && emission.waiting) ||
    (emission._tag === "Failure" && Option.isSome(emission.previousSuccess))
  );
}

/** Only the user's forced refresh may clear an exhausted cut-off (`refresh`); timers revalidate. */
function rereadFor<Reread>({
  force,
  refresh,
  revalidate,
}: {
  readonly force: boolean;
  readonly refresh: Reread;
  readonly revalidate: Reread;
}): Reread {
  return force ? refresh : revalidate;
}

function runStatusBarUsageRefresh(refresh: StatusBarUsageRefresh): void {
  void Promise.resolve(refresh()).catch(() => {
    // Manual refresh already reports through the command layer; background refresh
    // should not create an unhandled rejection if the environment disconnects.
  });
}

/** The page whose focus and visibility gate the status bar's polling. */
export interface StatusBarWindowActivity {
  readonly window: Pick<EventTarget, "addEventListener" | "removeEventListener">;
  readonly document: Pick<EventTarget, "addEventListener" | "removeEventListener"> &
    Pick<Document, "visibilityState" | "hasFocus">;
}

function pageWindowActivity(): StatusBarWindowActivity | null {
  return typeof window === "undefined" || typeof document === "undefined"
    ? null
    : { window, document };
}

function isStatusBarWindowActive(
  activity: StatusBarWindowActivity | null = pageWindowActivity(),
): boolean {
  return (
    activity === null ||
    (activity.document.visibilityState === "visible" && activity.document.hasFocus())
  );
}

/**
 * Refreshes now and then every `intervalMs` while the window is visible and focused. A
 * hidden or unfocused window polls nothing (#168); it refreshes once when it is used again.
 */
export function startStatusBarUsageAutoRefresh({
  refresh,
  intervalMs = STATUS_BAR_USAGE_REFRESH_INTERVAL_MS,
  activity = pageWindowActivity(),
  refreshOnStart = true,
  minRefreshIntervalMs,
  requireActiveOnStart = false,
  initialLastRefreshAtMs = null,
  onRefreshTriggered,
}: {
  readonly refresh: StatusBarUsageRefresh;
  readonly intervalMs?: number;
  /** `null` polls regardless, where there is no page to watch. */
  readonly activity?: StatusBarWindowActivity | null;
  readonly refreshOnStart?: boolean;
  /**
   * When set, enforces a minimum elapsed time between refreshes across both timer ticks and
   * blur/refocus events so rapid window switches never bypass the provider's cadence.
   */
  readonly minRefreshIntervalMs?: number;
  /** When true, never issues a start refresh while the window is hidden or unfocused. */
  readonly requireActiveOnStart?: boolean;
  readonly initialLastRefreshAtMs?: number | null;
  readonly onRefreshTriggered?: (timestampMs: number) => void;
}): () => void {
  const isActive = () => isStatusBarWindowActive(activity);

  if (minRefreshIntervalMs !== undefined) {
    let lastRefreshAtMs: number | null = initialLastRefreshAtMs;
    let timeoutId: ReturnType<typeof globalThis.setTimeout> | null = null;

    const pause = () => {
      if (timeoutId === null) return;
      globalThis.clearTimeout(timeoutId);
      timeoutId = null;
    };

    const scheduleAfter = (delayMs: number) => {
      pause();
      if (!isActive()) return;
      timeoutId = globalThis.setTimeout(() => {
        timeoutId = null;
        if (!isActive()) return;
        trigger();
      }, delayMs);
    };

    const trigger = () => {
      const now = Date.now();
      lastRefreshAtMs = now;
      onRefreshTriggered?.(now);
      runStatusBarUsageRefresh(refresh);
      scheduleAfter(minRefreshIntervalMs);
    };

    const follow = () => {
      if (!isActive()) {
        pause();
        return;
      }
      if (timeoutId !== null) return;
      if (lastRefreshAtMs === null) {
        trigger();
        return;
      }
      const elapsed = Date.now() - lastRefreshAtMs;
      if (elapsed >= minRefreshIntervalMs) {
        trigger();
      } else {
        scheduleAfter(Math.max(0, minRefreshIntervalMs - elapsed));
      }
    };

    if (isActive()) {
      if (refreshOnStart) {
        follow();
      } else {
        const remaining =
          lastRefreshAtMs === null
            ? minRefreshIntervalMs
            : Math.max(0, minRefreshIntervalMs - (Date.now() - lastRefreshAtMs));
        scheduleAfter(remaining);
      }
    } else if (refreshOnStart && !requireActiveOnStart) {
      const now = Date.now();
      lastRefreshAtMs = now;
      onRefreshTriggered?.(now);
      runStatusBarUsageRefresh(refresh);
    }

    activity?.window.addEventListener("focus", follow);
    activity?.window.addEventListener("blur", follow);
    activity?.document.addEventListener("visibilitychange", follow);
    return () => {
      activity?.window.removeEventListener("focus", follow);
      activity?.window.removeEventListener("blur", follow);
      activity?.document.removeEventListener("visibilitychange", follow);
      pause();
    };
  }

  let intervalId: ReturnType<typeof globalThis.setInterval> | null = null;
  const poll = () => {
    if (intervalId !== null) return;
    intervalId = globalThis.setInterval(() => {
      runStatusBarUsageRefresh(refresh);
    }, intervalMs);
  };
  const pause = () => {
    if (intervalId === null) return;
    globalThis.clearInterval(intervalId);
    intervalId = null;
  };
  // Every event rechecks both conditions: focus can return while the page is hidden.
  const follow = () => {
    if (!isActive()) {
      pause();
    } else if (intervalId === null) {
      runStatusBarUsageRefresh(refresh);
      poll();
    }
  };

  // One read even in a background window, so the bar is not empty when it is first seen.
  if (refreshOnStart && (!requireActiveOnStart || isActive())) runStatusBarUsageRefresh(refresh);
  if (isActive()) poll();
  activity?.window.addEventListener("focus", follow);
  activity?.window.addEventListener("blur", follow);
  activity?.document.addEventListener("visibilitychange", follow);
  return () => {
    activity?.window.removeEventListener("focus", follow);
    activity?.window.removeEventListener("blur", follow);
    activity?.document.removeEventListener("visibilitychange", follow);
    pause();
  };
}

export function createStatusBarRefreshHandler(input: {
  readonly environmentId: EnvironmentId | null;
  readonly providers?: readonly ServerProviderUsageProvider[];
  readonly refreshProviderUsage: (value: {
    readonly environmentId: EnvironmentId;
    readonly input: {
      readonly providers: readonly ServerProviderUsageProvider[];
      readonly force: boolean;
    };
  }) => Promise<unknown>;
  readonly refreshUsageQuery: () => void;
  readonly refreshProcessDiagnostics: () => void;
  readonly refreshLocalProcessDiagnostics: (() => void) | null;
}) {
  const providers = input.providers ?? (["claude", "codex"] as const);
  return async (force: boolean) => {
    if (input.environmentId === null) return;
    const providerRefresh =
      providers.length > 0
        ? input.refreshProviderUsage({
            environmentId: input.environmentId,
            input: { providers, force },
          })
        : null;
    input.refreshProcessDiagnostics();
    input.refreshLocalProcessDiagnostics?.();
    if (providerRefresh === null) return;
    try {
      await providerRefresh;
    } finally {
      // Read only after the native fetch commits its snapshots. Reading before
      // this await leaves provider usage one refresh cycle behind.
      input.refreshUsageQuery();
    }
  };
}

/** Joins the refresh already running for an environment, or starts one. */
function joinRefreshFlight(
  flights: Map<EnvironmentId, Promise<void>>,
  environmentId: EnvironmentId,
  start: () => Promise<void>,
): Promise<void> {
  const existing = flights.get(environmentId);
  if (existing !== undefined) return existing;
  const flight = start();
  flights.set(environmentId, flight);
  const finish = () => {
    if (flights.get(environmentId) === flight) flights.delete(environmentId);
  };
  void flight.then(finish, finish);
  return flight;
}

export function createStatusBarResourceRefreshHandler(input: {
  readonly environmentId: EnvironmentId | null;
  readonly refreshProcessDiagnostics: () => void;
  readonly refreshLocalProcessDiagnostics: (() => void) | null;
}) {
  return () => {
    if (input.environmentId === null) return;
    input.refreshProcessDiagnostics();
    input.refreshLocalProcessDiagnostics?.();
  };
}

function ConsentProviderIcon({ provider }: { readonly provider: UsageConsentProvider }) {
  switch (provider) {
    case "claude":
      return <ClaudeAI aria-hidden className="size-3 shrink-0" data-provider-icon="claude" />;
    case "codex":
      return (
        <OpenAI
          aria-hidden
          className="size-3 shrink-0 text-foreground"
          data-provider-icon="codex"
        />
      );
    case "antigravity":
      return (
        <AntigravityIcon aria-hidden className="size-3 shrink-0" data-provider-icon="antigravity" />
      );
  }
}

function ProviderUsageConsentControl({
  provider,
  environmentLabel,
  iconOnly,
  onDecide,
  onRestoreFocus,
}: {
  readonly provider: UsageConsentProvider;
  readonly environmentLabel: string | null;
  readonly iconOnly: boolean;
  readonly onDecide: (
    provider: UsageConsentProvider,
    decision: "allow" | "deny",
  ) => Promise<boolean>;
  readonly onRestoreFocus?:
    | ((
        provider: UsageConsentProvider,
        decision: "allow" | "deny",
        candidates: readonly HTMLElement[],
      ) => void)
    | undefined;
}) {
  const [open, setOpen] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const pendingDecisionRef = useRef<{
    readonly decision: "allow" | "deny";
    readonly hadFocus: boolean;
    readonly candidates: readonly HTMLElement[];
  } | null>(null);
  const providerName = providerUsageLabel(provider) ?? provider;
  const triggerLabel = `Allow ${providerName}?`;

  useLayoutEffect(
    () => () => {
      const pending = pendingDecisionRef.current;
      if (pending === null) return;
      const trigger = triggerRef.current;
      const popup = popupRef.current;
      const ownerDoc = trigger?.ownerDocument ?? popup?.ownerDocument;
      const activeElement = ownerDoc?.activeElement ?? null;
      const isLeaving =
        activeElement !== null &&
        ((trigger?.contains(activeElement) ?? false) || (popup?.contains(activeElement) ?? false));
      if (
        isLeaving ||
        (pending.hadFocus && (activeElement === null || activeElement === ownerDoc?.body))
      ) {
        pendingDecisionRef.current = null;
        onRestoreFocus?.(provider, pending.decision, pending.candidates);
      }
    },
    [onRestoreFocus, provider],
  );

  const handleDecision = async (decision: "allow" | "deny") => {
    if (isSubmitting) return;
    const trigger = triggerRef.current;
    const popup = popupRef.current;
    const ownerDoc = trigger?.ownerDocument ?? popup?.ownerDocument;
    const activeElement = ownerDoc?.activeElement ?? null;
    const hadFocus =
      activeElement !== null &&
      ((trigger?.contains(activeElement) ?? false) || (popup?.contains(activeElement) ?? false));
    const statusBar = trigger?.closest("[data-status-bar]") ?? null;
    const tabbable = statusBar
      ? Array.from(statusBar.querySelectorAll<HTMLElement>(STATUS_BAR_TABBABLE_SELECTOR))
      : [];
    const triggerIndex = trigger === null ? -1 : tabbable.indexOf(trigger);
    const candidates =
      triggerIndex < 0
        ? tabbable.filter((element) => element !== trigger)
        : [
            ...tabbable.slice(triggerIndex + 1).filter((element) => element !== trigger),
            ...tabbable
              .slice(0, triggerIndex)
              .filter((element) => element !== trigger)
              .toReversed(),
          ];
    pendingDecisionRef.current = { decision, hadFocus, candidates };
    setIsSubmitting(true);
    setError(null);
    try {
      const ok = await onDecide(provider, decision);
      if (ok) {
        setOpen(false);
        const pending = pendingDecisionRef.current;
        if (pending !== null && pending.hadFocus) {
          if (!(triggerRef.current?.isConnected ?? false)) {
            pendingDecisionRef.current = null;
            onRestoreFocus?.(provider, decision, candidates);
          } else if (
            triggerRef.current !== null &&
            ownerDoc !== undefined &&
            (ownerDoc.activeElement === null ||
              ownerDoc.activeElement === ownerDoc.body ||
              (popupRef.current?.contains(ownerDoc.activeElement) ?? false))
          ) {
            triggerRef.current.focus({ preventScroll: true });
          }
        }
      } else {
        pendingDecisionRef.current = null;
        setError("Could not save usage access setting. Try again.");
      }
    } catch {
      pendingDecisionRef.current = null;
      setError("Could not save usage access setting. Try again.");
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        if (!isSubmitting) {
          setOpen(nextOpen);
          if (nextOpen) {
            pendingDecisionRef.current = null;
          } else {
            setError(null);
          }
        }
      }}
    >
      <PopoverTrigger
        aria-label={iconOnly ? `Allow ${providerName} usage` : undefined}
        className="inline-flex h-5 shrink-0 items-center gap-1 rounded border-0 bg-transparent px-1 text-xs text-muted-foreground outline-none hover:bg-accent/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        ref={triggerRef}
        title={`${providerName} usage permission`}
      >
        <ConsentProviderIcon provider={provider} />
        {iconOnly ? (
          <span aria-hidden className="size-1.5 rounded-full bg-muted-foreground" />
        ) : (
          <span>{triggerLabel}</span>
        )}
      </PopoverTrigger>
      <PopoverPopup
        align="start"
        aria-label={`${providerName} usage permission`}
        className="w-[min(20rem,calc(100vw-1rem))] max-w-[calc(100vw-1rem)]"
        ref={popupRef}
        side="top"
        viewportClassName="p-3"
      >
        <div className="space-y-2.5 text-xs" data-text-surface="popover">
          <div>
            <h2 className="font-medium text-popover-foreground text-sm">
              Allow {providerName} usage?
            </h2>
            <p className="mt-1 text-popover-foreground">
              {provider === "antigravity"
                ? `Run Antigravity CLI (/usage) on ${environmentLabel ?? "this environment"} to show usage in the status bar.`
                : `Read ${providerName} sign-in on ${environmentLabel ?? "this environment"} to show usage in the status bar.`}
            </p>
          </div>
          {error !== null ? (
            <p
              className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-foreground text-xs"
              role="alert"
            >
              {error}
            </p>
          ) : null}
          <div className="flex items-center justify-end gap-2">
            <Button
              disabled={isSubmitting}
              size="xs"
              variant="outline"
              onClick={() => void handleDecision("deny")}
            >
              Don&apos;t allow
            </Button>
            <Button
              aria-busy={isSubmitting}
              className="border-foreground bg-foreground text-background [:hover,[data-pressed]]:bg-foreground/90 [:active,[data-pressed]]:bg-foreground/80"
              disabled={isSubmitting}
              size="xs"
              variant="secondary"
              onClick={() => void handleDecision("allow")}
            >
              Allow
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

export function AppStatusBarView({
  usage,
  diagnostics,
  localDiagnostics,
  terminalCount,
  isRefreshing = false,
  isRefreshDisabled = isRefreshing,
  iconOnly = false,
  showClaudeUsage = true,
  showCodexUsage = true,
  showAntigravityUsage = false,
  claudeUsageAccess = "allow",
  codexUsageAccess = "allow",
  antigravityUsageAccess = "allow",
  antigravityUsageSupported = true,
  hasRefreshableProviders,
  canPromptUsageConsent = false,
  consentEnvironmentLabel = null,
  showResourceUsage = true,
  statusBarUsageMode = "detailed",
  usagePercentageDisplay = "remaining",
  presentationNow,
  providerStateKey,
  onRefresh,
  onUsageConsentDecision,
  onRestoreUsageConsentFocus,
  onOpenProviderSettings = NOOP_OPEN_PROVIDER_SETTINGS,
  onConsumeCodexRateLimitReset,
}: {
  readonly usage: ServerProviderUsageResult | null;
  readonly diagnostics: ResourceDiagnosticsQueryState;
  readonly localDiagnostics: ResourceDiagnosticsQueryState | null;
  readonly terminalCount: number;
  /** A usage request is running: the button spins. */
  readonly isRefreshing?: boolean;
  /** Every visible usage request is running: another click would do nothing. */
  readonly isRefreshDisabled?: boolean;
  readonly iconOnly?: boolean;
  readonly showClaudeUsage?: boolean;
  readonly showCodexUsage?: boolean;
  readonly showAntigravityUsage?: boolean;
  readonly claudeUsageAccess?: ProviderUsageAccess;
  readonly codexUsageAccess?: ProviderUsageAccess;
  readonly antigravityUsageAccess?: ProviderUsageAccess;
  readonly antigravityUsageSupported?: boolean;
  readonly hasRefreshableProviders?: boolean;
  readonly canPromptUsageConsent?: boolean;
  readonly consentEnvironmentLabel?: string | null;
  readonly showResourceUsage?: boolean;
  readonly statusBarUsageMode?: StatusBarUsageMode;
  readonly usagePercentageDisplay?: UsagePercentageDisplay;
  readonly presentationNow?: DateTime.Utc;
  readonly providerStateKey?: string;
  readonly onRefresh: () => void;
  readonly onUsageConsentDecision?:
    | ((provider: UsageConsentProvider, decision: "allow" | "deny") => Promise<boolean>)
    | undefined;
  readonly onRestoreUsageConsentFocus?:
    | ((
        provider: UsageConsentProvider,
        decision: "allow" | "deny",
        candidates: readonly HTMLElement[],
      ) => void)
    | undefined;
  readonly onOpenProviderSettings?: () => void;
  readonly onConsumeCodexRateLimitReset?: React.ComponentProps<
    typeof ProviderUsageControl
  >["onConsumeCodexRateLimitReset"];
}) {
  const snapshots = usage?.providers ?? EMPTY_PROVIDER_USAGE_SNAPSHOTS;
  const readRelativeLabelKey = () =>
    providerUsageRelativeLabelKey(snapshots, presentationNow ?? DateTime.nowUnsafe());
  const relativeLabelKey = useSyncExternalStore(
    NOOP_CLOCK_SUBSCRIBE,
    readRelativeLabelKey,
    readRelativeLabelKey,
  );
  const presentationInput = {
    snapshots,
    percentageDisplay: usagePercentageDisplay,
    showClaudeUsage,
    showCodexUsage,
    showAntigravityUsage,
    claudeUsageAccess,
    codexUsageAccess,
    antigravityUsageAccess,
    antigravityUsageSupported,
    relativeLabelKey,
  };
  // Rederive only when an input or a countdown label bucket changes, not on every clock tick.
  const [cachedPresentation, setCachedPresentation] = useState(() =>
    buildProviderUsagePresentation(presentationInput, presentationNow),
  );
  let presentation = cachedPresentation;
  if (
    presentation.snapshots !== snapshots ||
    presentation.percentageDisplay !== usagePercentageDisplay ||
    presentation.showClaudeUsage !== showClaudeUsage ||
    presentation.showCodexUsage !== showCodexUsage ||
    presentation.showAntigravityUsage !== showAntigravityUsage ||
    presentation.claudeUsageAccess !== claudeUsageAccess ||
    presentation.codexUsageAccess !== codexUsageAccess ||
    presentation.antigravityUsageAccess !== antigravityUsageAccess ||
    presentation.antigravityUsageSupported !== antigravityUsageSupported ||
    presentation.relativeLabelKey !== relativeLabelKey
  ) {
    presentation = buildProviderUsagePresentation(presentationInput, presentationNow);
    setCachedPresentation(presentation);
  }
  const providers = presentation.providers;
  const providersByKind = new Map(providers.map((viewModel) => [viewModel.provider, viewModel]));
  const visibilityByProvider = {
    claude: showClaudeUsage,
    codex: showCodexUsage,
    antigravity: showAntigravityUsage,
  } as const;
  const accessByProvider = {
    claude: claudeUsageAccess,
    codex: codexUsageAccess,
    antigravity: antigravityUsageAccess,
  } as const;
  const showRefreshButton = hasRefreshableProviders ?? providers.length > 0;
  return (
    <div
      className={`${STATUS_BAR_CLASS_NAME} justify-between outline-none`}
      data-status-bar=""
      data-testid="app-status-bar"
      tabIndex={-1}
    >
      <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
        {(["claude", "codex", "antigravity"] as const).map((provider) => {
          if (!visibilityByProvider[provider]) return null;
          if (provider === "antigravity" && !antigravityUsageSupported) {
            const viewModel = providersByKind.get("antigravity");
            return viewModel === undefined ? null : (
              <ProviderUsageControl
                iconOnly={iconOnly}
                key={`${providerStateKey ?? "provider-usage"}:antigravity`}
                statusBarUsageMode={statusBarUsageMode}
                viewModel={viewModel}
                onConsumeCodexRateLimitReset={onConsumeCodexRateLimitReset}
                onOpenProviderSettings={onOpenProviderSettings}
              />
            );
          }
          const access = accessByProvider[provider];
          if (access === "allow") {
            const viewModel = providersByKind.get(provider);
            return viewModel === undefined ? null : (
              <ProviderUsageControl
                iconOnly={iconOnly}
                key={`${providerStateKey ?? "provider-usage"}:${provider}`}
                statusBarUsageMode={statusBarUsageMode}
                viewModel={viewModel}
                onConsumeCodexRateLimitReset={onConsumeCodexRateLimitReset}
                onOpenProviderSettings={onOpenProviderSettings}
              />
            );
          }
          if (access === "ask" && canPromptUsageConsent && onUsageConsentDecision !== undefined) {
            return (
              <ProviderUsageConsentControl
                environmentLabel={consentEnvironmentLabel}
                iconOnly={iconOnly}
                key={`${providerStateKey ?? "provider-usage"}:${provider}:consent`}
                provider={provider}
                onDecide={onUsageConsentDecision}
                onRestoreFocus={onRestoreUsageConsentFocus}
              />
            );
          }
          return null;
        })}
        {showRefreshButton ? (
          <button
            aria-busy={isRefreshing}
            aria-label="Refresh provider usage"
            className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground outline-none hover:bg-accent/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-60"
            disabled={isRefreshDisabled}
            title={isRefreshing ? "Refreshing provider usage" : "Refresh provider usage"}
            type="button"
            onClick={onRefresh}
          >
            <RefreshCwIcon aria-hidden className={`size-3 ${isRefreshing ? "animate-spin" : ""}`} />
          </button>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <SlowRequestsIndicator />
        <McpAgentIndicator />
        <ProfilerRecordingSegment />
        {showResourceUsage ? (
          <ResourceUsageSegment
            diagnostics={diagnostics}
            localDiagnostics={localDiagnostics}
            terminalCount={terminalCount}
            iconOnly={iconOnly}
          />
        ) : null}
      </div>
    </div>
  );
}

/**
 * The hosted web app's status bar. With no primary environment there is nothing else
 * to show, so it carries only the slow-request indicator and takes no space until a
 * request is slow. The element stays mounted while collapsed so the indicator's live
 * region can announce the first slow request.
 */
export function SlowRequestsStatusBar() {
  const hasSlowRequests = useHasSlowRpcAckRequests();
  return (
    <div
      className={`${STATUS_BAR_CLASS_NAME} justify-end data-collapsed:h-0 data-collapsed:min-h-0 data-collapsed:overflow-hidden data-collapsed:border-t-0`}
      data-collapsed={hasSlowRequests ? undefined : ""}
      data-status-bar=""
      data-testid="slow-requests-status-bar"
    >
      <SlowRequestsIndicator />
    </div>
  );
}

export function AppStatusBar() {
  const atomRegistry = useContext(RegistryContext);
  const navigate = useNavigate();
  const environmentId = useActiveEnvironmentId();
  const environment = useEnvironment(environmentId);
  // The bar reads only the selected environment; when that one is down, say so rather
  // than leave its readout silently empty.
  const notConnectedReason = environmentNotConnectedReason(environment);
  const primaryLocalEnvironment = usePrimaryLocalEnvironmentForSelected(environmentId);
  const primaryLocalEnvironmentId = primaryLocalEnvironment?.environmentId ?? null;
  const fallbackConsent = useFallbackUsageAccess(environmentId);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const refreshRef = useRef<() => Promise<unknown>>(async () => undefined);
  const resourceRefreshRef = useRef<() => void>(() => undefined);
  const autoRefreshCleanupRef = useRef<(() => void) | null>(null);
  const autoRefreshEnvironmentRef = useRef<EnvironmentId | null>(null);
  const resourceAutoRefreshCleanupRef = useRef<(() => void) | null>(null);
  const resourceAutoRefreshEnvironmentRef = useRef<EnvironmentId | null>(null);
  const antigravityRefreshRef = useRef<() => Promise<unknown>>(async () => undefined);
  const antigravityAutoRefreshCleanupRef = useRef<(() => void) | null>(null);
  const antigravityAutoRefreshEnvironmentRef = useRef<EnvironmentId | null>(null);
  const antigravityLastRefreshAtByEnvRef = useRef(new Map<EnvironmentId, number>());
  const antigravityRefreshFlightsRef = useRef(new Map<EnvironmentId, Promise<void>>());
  const refreshFlightsRef = useRef(new Map<EnvironmentId, Promise<void>>());
  const manualRefreshPendingRef = useRef(new Set<EnvironmentId>());
  const skipImmediateAutoRefreshProvidersRef = useRef(new Set<string>());
  const pendingAllowProvidersRef = useRef(new Set<string>());
  const consentRefreshedProvidersRef = useRef(new Set<string>());
  const previousAutoRefreshStateRef = useRef<{
    readonly environmentId: EnvironmentId;
    readonly providers: Set<UsageConsentProvider>;
    readonly access: Record<"claude" | "codex", ProviderUsageAccess>;
  } | null>(null);
  const polledProvidersRef = useRef<readonly UsageConsentProvider[]>([]);
  const restoreFocusFrameRef = useRef<number | null>(null);
  const [iconOnly, setIconOnly] = useState(false);
  const [manualRefreshPending, setManualRefreshPending] = useState<ReadonlySet<EnvironmentId>>(
    () => new Set(),
  );
  const clientSettingsHydrated = useClientSettingsHydrated();
  const {
    showClaudeUsage,
    showCodexUsage,
    showAntigravityUsage,
    showResourceUsage,
    statusBarUsageMode,
    usagePercentageDisplay,
  } = useClientSettings(selectStatusBarClientSettings, equalStatusBarClientSettings);
  const effectiveShowClaudeUsage = clientSettingsHydrated && showClaudeUsage;
  const effectiveShowCodexUsage = clientSettingsHydrated && showCodexUsage;
  const effectiveShowAntigravityUsage = clientSettingsHydrated && showAntigravityUsage;
  const capabilities = environment?.serverConfig?.environment.capabilities;
  const serverSettings = environment?.serverConfig?.settings;
  const supportsAntigravityUsageAccess = capabilities?.antigravityUsageAccess === true;
  const antigravityUsageSupported =
    environment?.serverConfig == null ? true : supportsAntigravityUsageAccess;
  const claudeUsageAccess = resolveEffectiveUsageAccess(
    environmentId,
    "claude",
    capabilities,
    serverSettings,
    fallbackConsent,
  );
  const codexUsageAccess = resolveEffectiveUsageAccess(
    environmentId,
    "codex",
    capabilities,
    serverSettings,
    fallbackConsent,
  );
  const antigravityUsageAccess = resolveEffectiveUsageAccess(
    environmentId,
    "antigravity",
    capabilities,
    serverSettings,
    fallbackConsent,
  );
  const requestAntigravityUsage = effectiveShowAntigravityUsage && supportsAntigravityUsageAccess;
  const polledLegacyProviders = useMemo<readonly ("claude" | "codex")[]>(() => {
    const providers: ("claude" | "codex")[] = [];
    if (effectiveShowClaudeUsage && claudeUsageAccess === "allow") providers.push("claude");
    if (effectiveShowCodexUsage && codexUsageAccess === "allow") providers.push("codex");
    return providers;
  }, [claudeUsageAccess, codexUsageAccess, effectiveShowClaudeUsage, effectiveShowCodexUsage]);
  const antigravityPolled = requestAntigravityUsage && antigravityUsageAccess === "allow";
  const polledProviders = useMemo<readonly UsageConsentProvider[]>(
    () => (antigravityPolled ? [...polledLegacyProviders, "antigravity"] : polledLegacyProviders),
    [antigravityPolled, polledLegacyProviders],
  );
  const usageAtom =
    environmentId === null
      ? null
      : serverEnvironment.providerUsage({
          environmentId,
          input: requestAntigravityUsage ? { providers: ["claude", "codex", "antigravity"] } : {},
        });
  const usage = useEnvironmentQuery(usageAtom);
  const resetUsageAtom =
    environmentId === null
      ? EMPTY_PROVIDER_USAGE_CACHE_ATOM
      : providerUsageResetCacheAtom(environmentId);
  const resetUsage = useAtomValue(resetUsageAtom);
  const diagnostics = useEnvironmentQuery(
    environmentId === null
      ? null
      : serverEnvironment.processDiagnostics({ environmentId, input: {} }),
  );
  const localDiagnostics = useEnvironmentQuery(
    primaryLocalEnvironmentId === null
      ? null
      : serverEnvironment.processDiagnostics({
          environmentId: primaryLocalEnvironmentId,
          input: {},
        }),
  );
  const terminalSessions = useKnownTerminalSessions({ environmentId, threadId: null });
  const refreshProviderUsage = useAtomCommand(serverEnvironment.refreshProviderUsage, {
    reportFailure: false,
  });
  const consumeCodexRateLimitReset = useAtomCommand(serverEnvironment.consumeCodexRateLimitReset, {
    reportFailure: false,
  });
  const updateEnvironmentSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  const performRefresh = useCallback(
    (force: boolean, targetProviders: readonly UsageConsentProvider[] = polledLegacyProviders) => {
      const providers =
        environmentId === null
          ? []
          : targetProviders.filter(
              (provider) =>
                !pendingAllowProvidersRef.current.has(providerGrantKey(environmentId, provider)),
            );
      if (environmentId !== null && providers.includes("antigravity")) {
        antigravityLastRefreshAtByEnvRef.current.set(environmentId, Date.now());
      }
      return createStatusBarRefreshHandler({
        environmentId,
        providers,
        refreshProviderUsage,
        refreshUsageQuery: rereadFor({
          force,
          refresh: usage.refresh,
          revalidate: usage.revalidate,
        }),
        refreshProcessDiagnostics: rereadFor({
          force,
          refresh: diagnostics.refresh,
          revalidate: diagnostics.revalidate,
        }),
        refreshLocalProcessDiagnostics:
          primaryLocalEnvironmentId === null
            ? null
            : rereadFor({
                force,
                refresh: localDiagnostics.refresh,
                revalidate: localDiagnostics.revalidate,
              }),
      })(force);
    },
    [
      diagnostics.refresh,
      diagnostics.revalidate,
      environmentId,
      localDiagnostics.refresh,
      localDiagnostics.revalidate,
      polledLegacyProviders,
      primaryLocalEnvironmentId,
      refreshProviderUsage,
      usage.refresh,
      usage.revalidate,
    ],
  );
  const refresh = useCallback((): Promise<void> => {
    if (environmentId === null) return Promise.resolve();
    return joinRefreshFlight(refreshFlightsRef.current, environmentId, () =>
      performRefresh(false, polledLegacyProviders),
    );
  }, [environmentId, performRefresh, polledLegacyProviders]);
  const refreshAntigravity = useCallback(
    (force = false): Promise<void> => {
      if (environmentId === null || !antigravityPolled) return Promise.resolve();
      if (pendingAllowProvidersRef.current.has(providerGrantKey(environmentId, "antigravity"))) {
        return Promise.resolve();
      }
      return joinRefreshFlight(antigravityRefreshFlightsRef.current, environmentId, () =>
        refreshProviderUsage({
          environmentId,
          input: { providers: ["antigravity"], force },
        })
          .finally(() => {
            rereadFor({
              force,
              refresh: usage.refresh,
              revalidate: usage.revalidate,
            })();
          })
          .then(() => undefined),
      );
    },
    [antigravityPolled, environmentId, refreshProviderUsage, usage.refresh, usage.revalidate],
  );
  const handleRefresh = useCallback(() => {
    if (environmentId === null || polledProviders.length === 0) return;
    if (manualRefreshPendingRef.current.has(environmentId)) return;

    manualRefreshPendingRef.current.add(environmentId);
    setManualRefreshPending(new Set(manualRefreshPendingRef.current));
    const flight = performRefresh(true, polledProviders);
    const finish = () => {
      if (!manualRefreshPendingRef.current.delete(environmentId)) return;
      setManualRefreshPending(new Set(manualRefreshPendingRef.current));
    };
    void flight.then(finish, finish);
  }, [environmentId, performRefresh, polledProviders]);
  const supportsUsageAccess =
    environment?.serverConfig?.environment.capabilities.usageAccess === true;
  const refreshUsageQuery = usage.refresh;
  const revalidateUsageQuery = usage.revalidate;
  const handleUsageConsentDecision = async (
    provider: UsageConsentProvider,
    decision: "allow" | "deny",
  ): Promise<boolean> => {
    if (environmentId === null) return false;
    if (provider === "antigravity" && !supportsAntigravityUsageAccess) {
      return false;
    }
    const grantKey = providerGrantKey(environmentId, provider);
    if (decision === "allow") {
      pendingAllowProvidersRef.current.add(grantKey);
      if (provider !== "antigravity" && autoRefreshEnvironmentRef.current !== environmentId) {
        skipImmediateAutoRefreshProvidersRef.current.add(grantKey);
      }
    }
    try {
      if (provider === "antigravity" || supportsUsageAccess) {
        const result = await updateEnvironmentSettings({
          environmentId,
          input: {
            patch: {
              usageAccess: { [provider]: decision },
            },
          },
        });
        if (result._tag === "Failure") {
          skipImmediateAutoRefreshProvidersRef.current.delete(grantKey);
          return false;
        }
      } else {
        setFallbackUsageAccess(environmentId, provider, decision);
      }

      if (decision === "allow") {
        if (provider === "antigravity") {
          antigravityLastRefreshAtByEnvRef.current.set(environmentId, Date.now());
        } else if (
          autoRefreshEnvironmentRef.current === environmentId &&
          previousAutoRefreshStateRef.current?.environmentId === environmentId &&
          polledProvidersRef.current.includes(provider)
        ) {
          previousAutoRefreshStateRef.current.providers.add(provider);
          previousAutoRefreshStateRef.current.access[provider] = "allow";
          skipImmediateAutoRefreshProvidersRef.current.delete(grantKey);
        } else if (autoRefreshEnvironmentRef.current === environmentId) {
          consentRefreshedProvidersRef.current.add(grantKey);
          skipImmediateAutoRefreshProvidersRef.current.delete(grantKey);
        } else {
          consentRefreshedProvidersRef.current.add(grantKey);
        }
        consumePendingForcedProviderUsageRefresh(environmentId, provider);

        let refreshPromise: Promise<unknown> | undefined;
        try {
          refreshPromise = refreshProviderUsage({
            environmentId,
            input: { providers: [provider], force: true },
          });
        } finally {
          pendingAllowProvidersRef.current.delete(grantKey);
        }
        try {
          await refreshPromise;
        } finally {
          refreshUsageQuery();
        }
      } else {
        revalidateUsageQuery();
      }
      return true;
    } catch (error) {
      skipImmediateAutoRefreshProvidersRef.current.delete(grantKey);
      throw error;
    } finally {
      if (decision === "allow") {
        pendingAllowProvidersRef.current.delete(grantKey);
      }
    }
  };
  const resourceRefresh = useMemo(
    () =>
      createStatusBarResourceRefreshHandler({
        environmentId,
        refreshProcessDiagnostics: diagnostics.revalidate,
        refreshLocalProcessDiagnostics:
          primaryLocalEnvironmentId === null ? null : localDiagnostics.revalidate,
      }),
    [diagnostics.revalidate, environmentId, localDiagnostics.revalidate, primaryLocalEnvironmentId],
  );
  const handleOpenProviderSettings = useCallback(() => {
    void navigate({ to: "/settings/providers" });
  }, [navigate]);
  const handleConsumeCodexRateLimitReset = useCallback(
    async (requestId: string) => {
      if (environmentId === null) {
        throw new Error("No environment is selected.");
      }
      const result = await consumeCodexRateLimitReset({
        environmentId,
        input: { requestId },
      });
      if (result._tag === "Success") {
        // Bind the response to the exact query emission current when the
        // command completed. Any emission observed during redemption is older
        // than this result; only a subsequent emission may supersede it.
        const queryEmission = usageAtom === null ? usage.emission : atomRegistry.get(usageAtom);
        atomRegistry.set(providerUsageResetCacheAtom(environmentId), {
          usage: result.value.usage,
          queryEmission,
        });
      }
      return result;
    },
    [atomRegistry, consumeCodexRateLimitReset, environmentId, usage.emission, usageAtom],
  );

  useEffect(() => {
    refreshRef.current = refresh;
  }, [refresh]);

  useEffect(() => {
    resourceRefreshRef.current = resourceRefresh;
  }, [resourceRefresh]);

  useEffect(
    () => () => {
      autoRefreshCleanupRef.current?.();
      autoRefreshCleanupRef.current = null;
      autoRefreshEnvironmentRef.current = null;
      antigravityAutoRefreshCleanupRef.current?.();
      antigravityAutoRefreshCleanupRef.current = null;
      antigravityAutoRefreshEnvironmentRef.current = null;
      antigravityRefreshFlightsRef.current.clear();
      antigravityLastRefreshAtByEnvRef.current.clear();
      resourceAutoRefreshCleanupRef.current?.();
      resourceAutoRefreshCleanupRef.current = null;
      resourceAutoRefreshEnvironmentRef.current = null;
      refreshFlightsRef.current.clear();
      manualRefreshPendingRef.current.clear();
      skipImmediateAutoRefreshProvidersRef.current.clear();
      pendingAllowProvidersRef.current.clear();
      consentRefreshedProvidersRef.current.clear();
      previousAutoRefreshStateRef.current = null;
      if (restoreFocusFrameRef.current !== null && typeof window !== "undefined") {
        window.cancelAnimationFrame(restoreFocusFrameRef.current);
        restoreFocusFrameRef.current = null;
      }
    },
    [],
  );

  const shouldAutoRefreshUsage =
    environmentId !== null && usage.data !== null && polledLegacyProviders.length > 0;
  useEffect(() => {
    const dispatchAddedRefresh = (
      targetEnvironmentId: EnvironmentId,
      providers: readonly UsageConsentProvider[],
      force: boolean,
    ) => {
      if (providers.length === 0) return;
      void Promise.resolve(
        refreshProviderUsage({
          environmentId: targetEnvironmentId,
          input: { providers, force },
        }),
      )
        .catch(() => {
          // Background refreshes report through the query layer once committed.
        })
        .finally(() => {
          revalidateUsageQuery();
        });
    };

    if (!shouldAutoRefreshUsage || environmentId === null) {
      autoRefreshCleanupRef.current?.();
      autoRefreshCleanupRef.current = null;
      autoRefreshEnvironmentRef.current = null;
      previousAutoRefreshStateRef.current = null;
      for (const key of Array.from(skipImmediateAutoRefreshProvidersRef.current)) {
        const keepKey =
          environmentId !== null &&
          key.startsWith(`${environmentId}:`) &&
          (pendingAllowProvidersRef.current.has(key) ||
            consentRefreshedProvidersRef.current.has(key));
        if (!keepKey) {
          skipImmediateAutoRefreshProvidersRef.current.delete(key);
        }
      }
      return;
    }

    const nonPendingProviders = polledLegacyProviders.filter(
      (provider) =>
        !pendingAllowProvidersRef.current.has(providerGrantKey(environmentId, provider)),
    );

    if (autoRefreshEnvironmentRef.current === environmentId) {
      for (const provider of nonPendingProviders) {
        skipImmediateAutoRefreshProvidersRef.current.delete(
          providerGrantKey(environmentId, provider),
        );
      }
      const prevState = previousAutoRefreshStateRef.current;
      if (prevState !== null && prevState.environmentId === environmentId) {
        for (const provider of ["claude", "codex"] as const) {
          if (!polledLegacyProviders.includes(provider)) {
            consentRefreshedProvidersRef.current.delete(providerGrantKey(environmentId, provider));
          }
        }
        const forcedAdded: UsageConsentProvider[] = [];
        const softAdded: UsageConsentProvider[] = [];
        for (const provider of nonPendingProviders) {
          if (prevState.providers.has(provider)) continue;
          const key = providerGrantKey(environmentId, provider);
          const alreadyRefreshed = consentRefreshedProvidersRef.current.delete(key);
          const requestedForced = consumePendingForcedProviderUsageRefresh(environmentId, provider);
          if (alreadyRefreshed) continue;
          if (requestedForced) {
            forcedAdded.push(provider);
          } else {
            softAdded.push(provider);
          }
        }
        dispatchAddedRefresh(environmentId, forcedAdded, true);
        if (isStatusBarWindowActive()) {
          dispatchAddedRefresh(environmentId, softAdded, false);
        }
      }
      previousAutoRefreshStateRef.current = {
        environmentId,
        providers: new Set(nonPendingProviders),
        access: { claude: claudeUsageAccess, codex: codexUsageAccess },
      };
      return;
    }

    autoRefreshCleanupRef.current?.();
    autoRefreshEnvironmentRef.current = environmentId;
    for (const provider of nonPendingProviders) {
      consentRefreshedProvidersRef.current.delete(providerGrantKey(environmentId, provider));
    }
    const skippedProviders: UsageConsentProvider[] = [];
    const immediateProviders: UsageConsentProvider[] = [];
    for (const provider of nonPendingProviders) {
      const key = providerGrantKey(environmentId, provider);
      if (skipImmediateAutoRefreshProvidersRef.current.delete(key)) {
        skippedProviders.push(provider);
      } else {
        immediateProviders.push(provider);
      }
    }
    const forcedOnStart: UsageConsentProvider[] = [];
    const softOnStart: UsageConsentProvider[] = [];
    for (const provider of immediateProviders) {
      if (consumePendingForcedProviderUsageRefresh(environmentId, provider)) {
        forcedOnStart.push(provider);
      } else {
        softOnStart.push(provider);
      }
    }
    const hasImmediateStart = immediateProviders.length > 0;
    const useSplitStartRefresh =
      hasImmediateStart && (forcedOnStart.length > 0 || skippedProviders.length > 0);
    if (useSplitStartRefresh) {
      dispatchAddedRefresh(environmentId, forcedOnStart, true);
      dispatchAddedRefresh(environmentId, softOnStart, false);
    }
    previousAutoRefreshStateRef.current = {
      environmentId,
      providers: new Set(nonPendingProviders),
      access: { claude: claudeUsageAccess, codex: codexUsageAccess },
    };
    autoRefreshCleanupRef.current = startStatusBarUsageAutoRefresh({
      refresh: () => refreshRef.current(),
      refreshOnStart: hasImmediateStart && !useSplitStartRefresh,
    });
  }, [
    claudeUsageAccess,
    codexUsageAccess,
    environmentId,
    polledLegacyProviders,
    refreshProviderUsage,
    revalidateUsageQuery,
    shouldAutoRefreshUsage,
  ]);

  useEffect(() => {
    if (environmentId === null) {
      resourceAutoRefreshCleanupRef.current?.();
      resourceAutoRefreshCleanupRef.current = null;
      resourceAutoRefreshEnvironmentRef.current = null;
      return;
    }
    if (resourceAutoRefreshEnvironmentRef.current === environmentId) return;
    resourceAutoRefreshCleanupRef.current?.();
    resourceAutoRefreshEnvironmentRef.current = environmentId;
    resourceAutoRefreshCleanupRef.current = startStatusBarUsageAutoRefresh({
      refresh: () => resourceRefreshRef.current(),
      intervalMs: STATUS_BAR_RESOURCE_REFRESH_INTERVAL_MS,
    });
  }, [environmentId]);

  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      setIconOnly(
        (entry?.contentRect.width ?? element.clientWidth) <
          STATUS_BAR_USAGE_ICON_ONLY_BREAKPOINT_PX,
      );
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    antigravityRefreshRef.current = () => refreshAntigravity(false);
  }, [refreshAntigravity]);

  const shouldAutoRefreshAntigravity =
    environmentId !== null && usage.data !== null && antigravityPolled;
  useEffect(() => {
    if (!shouldAutoRefreshAntigravity || environmentId === null) {
      antigravityAutoRefreshCleanupRef.current?.();
      antigravityAutoRefreshCleanupRef.current = null;
      antigravityAutoRefreshEnvironmentRef.current = null;
      return;
    }
    if (antigravityAutoRefreshEnvironmentRef.current === environmentId) {
      return;
    }
    antigravityAutoRefreshCleanupRef.current?.();
    antigravityAutoRefreshEnvironmentRef.current = environmentId;
    const requestedForced = consumePendingForcedProviderUsageRefresh(environmentId, "antigravity");
    if (requestedForced) {
      antigravityLastRefreshAtByEnvRef.current.delete(environmentId);
    }
    const initialLastRefreshAtMs =
      antigravityLastRefreshAtByEnvRef.current.get(environmentId) ?? null;
    if (requestedForced && isStatusBarWindowActive()) {
      antigravityLastRefreshAtByEnvRef.current.set(environmentId, Date.now());
      void refreshAntigravity(true).catch(() => {});
    }
    const antigravityClientCadenceMs =
      STATUS_BAR_ANTIGRAVITY_USAGE_REFRESH_INTERVAL_MS +
      STATUS_BAR_ANTIGRAVITY_CLIENT_JITTER_BUFFER_MS;
    antigravityAutoRefreshCleanupRef.current = startStatusBarUsageAutoRefresh({
      refresh: () => antigravityRefreshRef.current(),
      intervalMs: antigravityClientCadenceMs,
      minRefreshIntervalMs: antigravityClientCadenceMs,
      requireActiveOnStart: true,
      initialLastRefreshAtMs: requestedForced
        ? (antigravityLastRefreshAtByEnvRef.current.get(environmentId) ?? null)
        : initialLastRefreshAtMs,
      onRefreshTriggered: (timestampMs) => {
        antigravityLastRefreshAtByEnvRef.current.set(environmentId, timestampMs);
      },
    });
  }, [environmentId, refreshAntigravity, shouldAutoRefreshAntigravity]);

  useEffect(() => {
    if (
      environmentId === null ||
      resetUsage === null ||
      (codexUsageAccess === "allow" && isProviderUsageResetCurrent(resetUsage, usage.emission))
    ) {
      return;
    }
    if (atomRegistry.get(resetUsageAtom) === resetUsage) {
      atomRegistry.set(resetUsageAtom, null);
    }
  }, [atomRegistry, codexUsageAccess, environmentId, resetUsage, resetUsageAtom, usage.emission]);

  useEffect(() => {
    polledProvidersRef.current = polledProviders;
  }, [polledProviders]);

  const rawUsage = visibleProviderUsage(usage.data, usage.emission, resetUsage);
  const effectiveUsageAccess = useMemo(
    () => ({
      claude: claudeUsageAccess,
      codex: codexUsageAccess,
      antigravity: antigravityUsageAccess,
    }),
    [antigravityUsageAccess, claudeUsageAccess, codexUsageAccess],
  );
  const watermarkVersion = useInvalidateUsageOnConsentRevoke(
    environmentId,
    effectiveUsageAccess,
    revalidateUsageQuery,
    rawUsage,
  );
  const displayedUsage = filterRevokedProviderUsage(environmentId, rawUsage, watermarkVersion);

  const scheduleConsentFocusRestore = useCallback(
    (
      provider: UsageConsentProvider,
      decision: "allow" | "deny",
      candidates: readonly HTMLElement[],
    ) => {
      if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
        return;
      }
      if (restoreFocusFrameRef.current !== null) {
        window.cancelAnimationFrame(restoreFocusFrameRef.current);
      }
      restoreFocusFrameRef.current = window.requestAnimationFrame(() => {
        restoreFocusFrameRef.current = null;
        const statusBar =
          containerRef.current?.querySelector<HTMLElement>("[data-status-bar]") ?? null;
        if (statusBar === null) return;
        const ownerDoc = statusBar.ownerDocument;
        if (
          ownerDoc.activeElement !== null &&
          ownerDoc.activeElement !== ownerDoc.body &&
          ownerDoc.activeElement.isConnected
        ) {
          return;
        }
        if (decision === "allow") {
          const replacement = statusBar.querySelector<HTMLElement>(
            `[data-provider-usage-trigger="${provider}"]`,
          );
          if (
            replacement !== null &&
            replacement.isConnected &&
            replacement.closest(STATUS_BAR_UNFOCUSABLE_ANCESTOR_SELECTOR) === null
          ) {
            replacement.focus({ preventScroll: true });
            if (ownerDoc.activeElement === replacement) return;
          }
        }
        const fallbackPool = [
          ...candidates,
          ...Array.from(statusBar.querySelectorAll<HTMLElement>(STATUS_BAR_TABBABLE_SELECTOR)),
        ];
        for (const candidate of fallbackPool) {
          if (
            !candidate.isConnected ||
            !statusBar.contains(candidate) ||
            candidate.closest(STATUS_BAR_UNFOCUSABLE_ANCESTOR_SELECTOR) !== null
          ) {
            continue;
          }
          candidate.focus({ preventScroll: true });
          if (ownerDoc.activeElement === candidate) return;
        }
        if (statusBar.closest(STATUS_BAR_UNFOCUSABLE_ANCESTOR_SELECTOR) === null) {
          statusBar.focus({ preventScroll: true });
        }
      });
    },
    [],
  );

  const isUsageRefreshing =
    polledProviders.length > 0 &&
    (usage.isPending || (environmentId !== null && manualRefreshPending.has(environmentId)));
  const canPromptUsageConsent =
    environmentId !== null &&
    (environment === null ? usage.data !== null : environment.connection.phase === "connected");

  return (
    <div ref={containerRef}>
      <AppStatusBarView
        usage={displayedUsage}
        diagnostics={{
          diagnostics: diagnostics.data,
          queryError: notConnectedReason ?? diagnostics.error,
        }}
        localDiagnostics={
          primaryLocalEnvironmentId === null
            ? null
            : {
                diagnostics: localDiagnostics.data,
                queryError: localDiagnostics.error,
              }
        }
        terminalCount={terminalSessions.length}
        isRefreshing={isUsageRefreshing}
        isRefreshDisabled={isUsageRefreshing}
        iconOnly={iconOnly}
        showClaudeUsage={effectiveShowClaudeUsage}
        showCodexUsage={effectiveShowCodexUsage}
        showAntigravityUsage={effectiveShowAntigravityUsage}
        claudeUsageAccess={claudeUsageAccess}
        codexUsageAccess={codexUsageAccess}
        antigravityUsageAccess={antigravityUsageAccess}
        antigravityUsageSupported={antigravityUsageSupported}
        hasRefreshableProviders={polledProviders.length > 0}
        canPromptUsageConsent={canPromptUsageConsent}
        consentEnvironmentLabel={environment?.label ?? null}
        showResourceUsage={showResourceUsage}
        providerStateKey={environmentId ?? "no-environment"}
        statusBarUsageMode={statusBarUsageMode}
        usagePercentageDisplay={usagePercentageDisplay}
        onConsumeCodexRateLimitReset={
          environmentId === null ? undefined : handleConsumeCodexRateLimitReset
        }
        onOpenProviderSettings={handleOpenProviderSettings}
        onRefresh={handleRefresh}
        onRestoreUsageConsentFocus={scheduleConsentFocusRestore}
        onUsageConsentDecision={environmentId === null ? undefined : handleUsageConsentDecision}
      />
    </div>
  );
}
