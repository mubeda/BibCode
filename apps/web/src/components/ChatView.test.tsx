import { attachmentAdmissionOwner } from "../state/attachmentAdmissions";
// @vitest-environment happy-dom

/**
 * Render-level tests for ChatView.
 *
 * ChatView is a very large route component; these tests render it through
 * `renderToStaticMarkup` (no DOM, per web test conventions) with the heavy
 * state/atom modules and child components replaced by prop-capturing mocks.
 * Real zustand stores (composer drafts and right/center panels) are
 * seeded directly so the component's derivation pipeline runs against
 * realistic state. Handler props captured from mocked children are then
 * invoked to exercise the send/interrupt/approval command flows. The View diff
 * regression renders the real timeline to exercise its Changed files button.
 */
import {
  act,
  isValidElement,
  StrictMode,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
  type RefObject,
  use,
  useEffect,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from "react";
import {
  type ConnectionTarget,
  PrimaryConnectionTarget,
  SshConnectionTarget,
} from "@bibcode/client-runtime/connection";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  CheckpointRef,
  ApprovalRequestId,
  ActivityError,
  EventId,
  type ActivityActorSummary,
  type ActivityEntry,
  ActivityRecordId,
  type ActivityScopeRef,
  type ActivitySnapshot,
  EnvironmentId,
  MessageId,
  type ModelSelection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ScopedThreadRef,
  type ServerProvider,
  ThreadId,
  TurnId,
  UploadError,
} from "@bibcode/contracts";
import { DEFAULT_SERVER_SETTINGS } from "@bibcode/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@bibcode/contracts/settings";
import { AsyncResult } from "effect/reactivity";
import * as Cause from "effect/Cause";
import { RpcClientError } from "effect/rpc";
import * as Option from "effect/Option";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@bibcode/client-runtime/environment";

const h = vi.hoisted(() => {
  return {
    openThreadFindTargets: [] as Array<EventTarget | null>,
    captured: {} as Record<string, unknown>,
    /** Renders the real ChatComposer and ThreadErrorBanner behind their capturing mocks. */
    realChildren: false,
    /** With `realChildren`, also renders the real model picker instead of its stub. */
    realModelPicker: false,
    /** With `realChildren`, also renders the real provider status banner and composer banners. */
    realStatusBanners: false,
    realTimeline: false,
    /** The list the mocked timeline hands ChatView through `listRef`, as LegendList does. */
    timelineList: null as unknown,
    atomValuesByKey: new Map<string, unknown>(),
    atomListeners: new Set<() => void>(),
    commandCalls: [] as Array<{ key: string; input: unknown }>,
    commandHandlers: new Map<string, (input: unknown) => Promise<unknown>>(),
    commandOptions: [] as Array<{ key: string; options: unknown }>,
    commandResults: {} as Record<string, (input: unknown) => unknown>,
    defaultCommandResult: (() => undefined) as (input?: unknown) => unknown,
    environments: [] as unknown[],
    primaryEnvironment: null as unknown,
    threadsByKey: new Map<string, unknown>(),
    threadLoadStatesByKey: new Map<string, unknown>(),
    projectsByKey: new Map<string, unknown>(),
    allProjects: [] as unknown[],
    threadRefs: [] as unknown[],
    knownSessions: [] as unknown[],
    runningTerminalIds: [] as string[],
    queryDataByKey: new Map<string, unknown>(),
    queryEmissionsByKey: new Map<string, unknown>(),
    queryRefreshCalls: [] as string[],
    queryRevalidationCalls: [] as string[],
    queryRetryCalls: [] as string[],
    queryAwaitingRetry: new Set<string>(),
    querySubscriptionStarts: [] as string[],
    querySubscriptionStops: [] as string[],
    activeQuerySubscriptions: new Map<string, number>(),
    chatComposerProps: [] as Array<Record<string, unknown>>,
    assetUrls: [] as string[],
    previewSupported: false,
    previewState: {} as Record<string, unknown>,
    settings: {} as Record<string, unknown>,
    navigateCalls: [] as unknown[],
    presentationSurface: {
      surface: "browser" as "browser" | "desktop",
      platform: "linux" as "macos" | "windows" | "linux" | "unknown",
    },
    releasedTerminalInputs: [] as Array<{
      environmentId: string;
      threadId: string;
      terminalId: string;
    }>,
    filePreviewRevealEvents: [] as Array<{
      relativePath: unknown;
      revealRequestId: unknown;
    }>,
    filePreviewCommentActions: [] as Array<{
      kind: "submit" | "remove";
      composerDraftTarget: unknown;
      entryId: string;
    }>,
    compactDesktop: false,
    compactActivityDock: false,
    activityStateTargets: [] as unknown[],
    activityAtomTargets: [] as Array<{ kind: string; target: unknown }>,
    atomRefreshCalls: [] as string[],
    activityDockRenderProps: [] as unknown[],
    activityPanelRenderProps: [] as unknown[],
    environmentSettingsById: new Map<string, Record<string, unknown>>(),
    settingsListeners: new Set<() => void>(),
    centerHeaderDensityByGroupId: new Map<string, "expanded" | "compact">(),
    chatHeaderActionsInstanceCount: 0,
    messagesTimelineInstanceCount: 0,
  };
});

// ── Heavy state/atom modules ─────────────────────────────────────────

vi.mock("../connection/currentEnvironmentPresentation", async () => {
  const { createEnvironmentPresentationPolicy } =
    await import("../connection/environmentPresentationPolicy");
  return {
    readCurrentEnvironmentPresentationPolicy: () =>
      createEnvironmentPresentationPolicy(h.presentationSurface),
  };
});

vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: (command: { key?: string } | null | undefined, options?: unknown) => {
    const key = command && typeof command.key === "string" ? command.key : "unknown-command";
    h.commandOptions.push({ key, options });
    let handler = h.commandHandlers.get(key);
    if (!handler) {
      handler = (input: unknown) => {
        h.commandCalls.push({ key, input });
        const respond = h.commandResults[key] ?? h.defaultCommandResult;
        return Promise.resolve(respond(input));
      };
      h.commandHandlers.set(key, handler);
    }
    return handler;
  },
}));

vi.mock("../state/threads", () => ({
  useThreadOlderHistory: () => null,
  useThreadFindLoadState: (ref: { environmentId: string; threadId: string } | null) =>
    (ref ? h.threadLoadStatesByKey.get(`${ref.environmentId}:${ref.threadId}`) : undefined) ?? {
      status: "live",
      hasData: true,
      error: null,
    },
  threadEnvironment: {
    create: { key: "thread.create" },
    delete: { key: "thread.delete" },
    updateMetadata: { key: "thread.updateMetadata" },
    setRuntimeMode: { key: "thread.setRuntimeMode" },
    setInteractionMode: { key: "thread.setInteractionMode" },
    startTurn: { key: "thread.startTurn" },
    attachmentAdmissionAuthority: { key: "thread.attachmentAdmissionAuthority" },
    stageAttachments: { key: "thread.stageAttachments" },
    releaseStagedAttachments: { key: "thread.releaseStagedAttachments" },
    keepStagedAttachmentsAlive: { key: "thread.keepStagedAttachmentsAlive" },
    steerTurn: { key: "thread.steerTurn" },
    promoteTurn: { key: "thread.promoteTurn" },
    interruptTurn: { key: "thread.interruptTurn" },
    resolveDelivery: { key: "thread.resolveDelivery" },
    respondToApproval: { key: "thread.respondToApproval" },
    respondToUserInput: { key: "thread.respondToUserInput" },
    revertCheckpoint: { key: "thread.revertCheckpoint" },
    compact: { key: "thread.compact" },
  },
}));

// Only the real ChatHeaderPanelMenu reads closed chats; the menu test needs none.
vi.mock("../lib/archivedThreadsState", () => ({
  useArchivedThreadSnapshots: () => ({
    snapshots: [],
    isLoading: false,
    error: null,
    refresh: () => undefined,
  }),
}));

vi.mock("../state/terminal", () => ({
  terminalEnvironment: {
    open: { key: "terminal.open" },
    write: { key: "terminal.write" },
    close: { key: "terminal.close" },
  },
}));

vi.mock("../state/projects", () => ({
  projectEnvironment: {
    update: { key: "project.update" },
  },
}));

vi.mock("../state/preview", () => ({
  previewEnvironment: {
    open: { key: "preview.open" },
    close: { key: "preview.close" },
  },
}));

vi.mock("../state/vcs", () => ({
  vcsEnvironment: {
    status: (_args: unknown) => ({ key: "vcs.status" }),
  },
}));

vi.mock("../state/worktrees", () => ({
  worktreeEnvironment: {
    catalog: () => ({ key: "worktree.catalog" }),
    createManaged: { key: "worktree.createManaged" },
    createPanel: { key: "worktree.createPanel" },
  },
}));

vi.mock("../state/shell", () => ({
  environmentShell: {
    stateAtom: (environmentId: string) => ({ key: `shell:${environmentId}` }),
  },
  shellEnvironment: {
    openInEditor: { key: "shell.openInEditor" },
  },
}));

vi.mock("./device/deviceAvailability", () => ({
  useDevicePreviewsAvailability: () => ({ known: true, supported: true, enabled: false }),
}));

// What the real ChatComposer reads when `h.realChildren` renders it; ChatView reads none of it.
vi.mock("./chat/ProviderModelPicker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chat/ProviderModelPicker")>();
  const RealPicker = actual.ProviderModelPicker as unknown as (props: object) => ReactNode;
  return {
    ProviderModelPicker: (props: Record<string, unknown>) =>
      h.realModelPicker ? <RealPicker {...props} /> : <div data-mock="provider-model-picker" />,
  };
});
vi.mock("../state/providerCapabilities", () => ({
  useProviderCapabilities: () => ({
    data: { slashCommands: [], skills: [], agents: [], issues: [] },
    error: null,
    isPending: false,
    refresh: () => undefined,
    revalidateIfStale: () => undefined,
  }),
}));
vi.mock("../lib/composerPathSearchState", () => ({
  useComposerPathSearch: () => ({ entries: [], error: null, isPending: false }),
}));

vi.mock("../state/server", () => ({
  serverEnvironment: {
    upsertKeybinding: { key: "server.upsertKeybinding" },
  },
  primaryServerKeybindingsAtom: { key: "atom:keybindings" },
  primaryServerAvailableEditorsAtom: { key: "atom:editors" },
}));

vi.mock("../connection/catalog", () => ({
  environmentCatalog: {
    retryNow: { key: "environment.retryNow" },
  },
}));

vi.mock("../state/query", async () => {
  const AsyncResultModule = await import("effect/reactivity");
  const CauseModule = await import("effect/Cause");
  const ReactModule = await import("react");
  return {
    useEnvironmentQuery: (atom: { key?: string } | null) => {
      const key = atom && typeof atom.key === "string" ? atom.key : null;
      ReactModule.useEffect(() => {
        if (key === null) return;
        h.querySubscriptionStarts.push(key);
        h.activeQuerySubscriptions.set(key, (h.activeQuerySubscriptions.get(key) ?? 0) + 1);
        return () => {
          h.querySubscriptionStops.push(key);
          const remaining = (h.activeQuerySubscriptions.get(key) ?? 1) - 1;
          if (remaining === 0) h.activeQuerySubscriptions.delete(key);
          else h.activeQuerySubscriptions.set(key, remaining);
        };
      }, [key]);
      const emission = key === null ? undefined : h.queryEmissionsByKey.get(key);
      const result = emission as
        | {
            _tag?: string;
            value?: unknown;
            cause?: unknown;
          }
        | undefined;
      const data =
        result?._tag === "Success"
          ? result.value
          : key === null
            ? null
            : (h.queryDataByKey.get(key) ?? null);
      const error =
        result?._tag === "Failure" && result.cause
          ? String(CauseModule.squash(result.cause as Cause.Cause<unknown>))
          : null;
      return {
        data,
        emission: emission ?? AsyncResultModule.AsyncResult.initial(false),
        error,
        isPending: result?._tag === "Initial",
        refresh: () => {
          if (key === null) return;
          h.queryRetryCalls.push(key);
          h.queryAwaitingRetry.delete(key);
          h.queryRefreshCalls.push(key);
        },
        revalidate: () => {
          if (key === null) return;
          h.queryRevalidationCalls.push(key);
          h.queryRefreshCalls.push(key);
        },
        requiresRetry: key !== null && h.queryAwaitingRetry.has(key),
      };
    },
  };
});

vi.mock("../state/activity", () => {
  const key = (kind: string, target: unknown) => `${kind}:${JSON.stringify(target)}`;
  const atom = (kind: string, target: unknown) => {
    h.activityAtomTargets.push({ kind, target });
    return { key: key(kind, target) };
  };
  return {
    environmentActivity: {
      stateValueAtom: (target: unknown) => {
        h.activityStateTargets.push(target);
        return atom("activity-state", target);
      },
      stateAtom: (target: unknown) => atom("activity-state-source", target),
      roster: (target: unknown) => atom("activity-roster", target),
      detail: (target: unknown) => atom("activity-detail", target),
      cancelSubtree: { key: "activity.cancelSubtree" },
      retrySubtreeCancellation: { key: "activity.retrySubtreeCancellation" },
    },
  };
});

vi.mock("../state/entities", () => ({
  useProject: (ref: { environmentId: string; projectId: string } | null) =>
    ref ? (h.projectsByKey.get(`${ref.environmentId}:${ref.projectId}`) ?? null) : null,
  useProjects: () => h.allProjects,
  useThread: (ref: { environmentId: string; threadId: string } | null) =>
    ref ? (h.threadsByKey.get(`${ref.environmentId}:${ref.threadId}`) ?? null) : null,
  useThreadRefs: () => h.threadRefs,
  useThreadProposedPlans: () => [],
  readThreadShell: () => null,
}));

// The Send to agent control reads the agent list, which this file does not mock;
// ChatSendToAgentControl.test.tsx covers the control.
vi.mock("./sendToAgent/ChatSendToAgentControl", () => ({
  ChatSendToAgentControl: () => null,
}));

vi.mock("../state/environments", () => ({
  useEnvironments: () => ({
    isReady: true,
    networkStatus: "online",
    environments: h.environments,
  }),
  usePrimaryEnvironment: () => h.primaryEnvironment,
  // Only the real composer's history menu reads it; null keeps it off the primary-session store.
  usePrimaryEnvironmentId: () => null,
}));

vi.mock("../state/terminalSessions", () => ({
  useKnownTerminalSessions: () => h.knownSessions,
  useThreadRunningTerminalIds: () => h.runningTerminalIds,
}));

const updateEnvironmentSettingsMock = vi.hoisted(() =>
  vi.fn(async (_patch: unknown) => ({ _tag: "Success" as const })),
);
vi.mock("../hooks/useSettings", () => ({
  useUpdateEnvironmentSettings: () => updateEnvironmentSettingsMock,
  readEnvironmentServerSettings: (environmentId: string) =>
    h.environmentSettingsById.get(environmentId) ?? h.settings,
  useEnvironmentSettings: (
    environmentId: string,
    selector?: (settings: Record<string, unknown>) => unknown,
  ) => {
    const settings = useSyncExternalStore(
      (listener) => {
        h.settingsListeners.add(listener);
        return () => h.settingsListeners.delete(listener);
      },
      () => h.environmentSettingsById.get(environmentId) ?? h.settings,
      () => h.environmentSettingsById.get(environmentId) ?? h.settings,
    ) as Record<string, unknown>;
    return selector ? selector(settings) : settings;
  },
  // Read by the real composer's model picker when `h.realChildren` renders it.
  useClientSettings: (selector?: (settings: Record<string, unknown>) => unknown) =>
    selector ? selector(h.settings) : h.settings,
  useUpdateClientSettings: () => () => undefined,
}));

vi.mock("../assets/assetUrls", () => ({
  useAssetUrls: () => h.assetUrls,
}));

vi.mock("../hooks/useTheme", () => ({
  useTheme: () => ({
    theme: "system" as const,
    resolvedTheme: "dark" as const,
    setTheme: () => undefined,
  }),
}));

vi.mock("../hooks/useMediaQuery", () => ({
  useMediaQuery: (query: string) =>
    query === "(max-width: 1199px)" ? h.compactActivityDock : h.compactDesktop,
  usePrefersReducedMotion: () => false,
}));

vi.mock("~/hooks/useLocalStorage", () => ({
  useLocalStorage: (_key: string, initialValue: unknown) => [initialValue, () => undefined],
  getLocalStorageItem: () => null,
  setLocalStorageItem: () => undefined,
}));

vi.mock("../previewStateStore", () => ({
  isPreviewSupportedInRuntime: () => h.previewSupported,
  canPreviewAnyUrlInRuntime: () => h.previewSupported,
  setActivePreviewTab: () => undefined,
  useThreadPreviewState: () => h.previewState,
}));

vi.mock("./preview/addBrowserSurface", () => ({
  addBrowserSurface: () => undefined,
}));

vi.mock("./preview/closePreviewSession", () => ({
  closePreviewSession: () => Promise.resolve(),
}));

vi.mock("./preview/previewActionBus", () => ({
  subscribePreviewAction: () => () => undefined,
}));

vi.mock("./preview/previewEmptyStateLogic", () => ({
  getConfiguredPreviewUrls: () => [],
}));

vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  const { useSyncExternalStore: useExternalStore } = await import("react");
  return {
    ...actual,
    // Subscribes like the real hook, so a component that reads an atom
    // re-renders when `publishAtomValues` reports a seeded change.
    useAtomValue: (atom: unknown) => {
      const key = (atom as { key?: string } | null | undefined)?.key;
      const read = () => (typeof key === "string" ? h.atomValuesByKey.get(key) : undefined);
      return useExternalStore(
        (listener) => {
          h.atomListeners.add(listener);
          return () => h.atomListeners.delete(listener);
        },
        read,
        read,
      );
    },
    useAtomRefresh: (atom: unknown) => () => {
      const key = (atom as { key?: string } | null | undefined)?.key;
      if (typeof key === "string") h.atomRefreshCalls.push(key);
    },
  };
});

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    // The real ThreadErrorBanner's Diagnostics link renders outside a router here.
    Link: ({ to: _to, search: _search, children, ...rest }: Record<string, unknown>) => (
      <a {...rest}>{children as ReactNode}</a>
    ),
    useNavigate: () => (options: unknown) => {
      h.navigateCalls.push(options);
      return Promise.resolve();
    },
  };
});

// ── Child components ─────────────────────────────────────────────────

vi.mock("./NoActiveThreadState", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./NoActiveThreadState")>()),
  NoActiveThreadState: () => <div data-mock="no-active-thread" />,
}));

vi.mock("./DiffWorkerPoolProvider", () => ({
  DiffWorkerPoolProvider: ({ children }: { children?: ReactNode }) => (
    <div data-mock="diff-worker-pool">{children}</div>
  ),
}));

vi.mock("./chat/ChatComposer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chat/ChatComposer")>();
  const RealChatComposer = actual.ChatComposer as unknown as (props: object) => ReactNode;
  return {
    ChatComposer: (props: Record<string, unknown>) => {
      h.captured["chatComposer"] = props;
      h.chatComposerProps.push(props);
      return h.realChildren ? <RealChatComposer {...props} /> : <div data-mock="chat-composer" />;
    },
  };
});

vi.mock("./chat/threadFind/useThreadFind", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./chat/threadFind/useThreadFind")>()),
  openThreadFindForTarget: (target: EventTarget | null) => {
    h.openThreadFindTargets.push(target);
    return true;
  },
}));

// Render all timeline rows without relying on browser layout measurements.
vi.mock("@legendapp/list/react", () => ({
  LegendList: ({
    data,
    renderItem,
  }: {
    data: Array<{ id: string }>;
    renderItem: (args: { item: { id: string }; index: number }) => ReactNode;
  }) => data.map((item, index) => <div key={item.id}>{renderItem({ item, index })}</div>),
}));

vi.mock("./ChatMarkdown", () => ({
  default: ({ text }: { text: string }) => <div>{text}</div>,
}));

vi.mock("./chat/MessagesTimeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chat/MessagesTimeline")>();
  const { RightPanelThreadContext } = await import("./chat/rightPanelThread");
  return {
    MessagesTimeline: (props: ComponentProps<typeof actual.MessagesTimeline>) => {
      h.captured["messagesTimeline"] = props;
      h.captured["rightPanelThread"] = use(RightPanelThreadContext);
      // A new instance is a new find session: its query and selection start over.
      useState(() => ++h.messagesTimelineInstanceCount);
      if (h.timelineList !== null) {
        (props["listRef"] as { current: unknown }).current = h.timelineList;
      }
      // The list reports that it mounted, as LegendList's ref does.
      const onListMount = props["onListMount"] as ((list: unknown) => void) | undefined;
      useLayoutEffect(() => {
        if (h.timelineList === null) return undefined;
        onListMount?.(h.timelineList);
        return () => onListMount?.(null);
      }, [onListMount]);
      if (h.realTimeline) return <actual.MessagesTimeline {...props} />;
      return (
        <div
          data-mock="messages-timeline"
          data-entry-count={String((props["timelineEntries"] as readonly unknown[]).length)}
        />
      );
    },
  };
});

vi.mock("./chat/ChatHeaderActions", () => ({
  ChatHeaderActions: (props: Record<string, unknown>) => {
    const [instanceId] = useState(() => ++h.chatHeaderActionsInstanceCount);
    h.captured["chatHeaderActions"] = props;
    return (
      <div
        data-mock="chat-header-actions"
        data-density={String(props["density"])}
        data-instance-id={instanceId}
      />
    );
  },
}));

vi.mock("./chat/ExpandedImageDialog", () => ({
  ExpandedImageDialog: () => <div data-mock="expanded-image-dialog" />,
}));

vi.mock("./chat/PanelLayoutControls", () => ({
  PanelLayoutControls: (props: Record<string, unknown>) => {
    h.captured["panelLayoutControls"] = props;
    return <div data-mock="panel-layout-controls" />;
  },
  RightPanelMaximizeControl: (props: Record<string, unknown>) => {
    h.captured["rightPanelMaximizeControl"] = props;
    return <div data-mock="right-panel-maximize" />;
  },
}));

vi.mock("./chat/ProviderStatusBanner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chat/ProviderStatusBanner")>();
  const RealBanner = actual.ProviderStatusBanner as unknown as (props: object) => ReactNode;
  return {
    ProviderStatusBanner: (props: Record<string, unknown>) => {
      h.captured["providerStatusBanner"] = props;
      return h.realStatusBanners ? (
        <RealBanner {...props} />
      ) : (
        <div data-mock="provider-status-banner" />
      );
    },
  };
});

vi.mock("./chat/ThreadErrorBanner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chat/ThreadErrorBanner")>();
  const RealThreadErrorBanner = actual.ThreadErrorBanner as unknown as (props: object) => ReactNode;
  return {
    ThreadErrorBanner: (props: Record<string, unknown>) => {
      h.captured["threadErrorBanner"] = props;
      if (h.realChildren) return <RealThreadErrorBanner {...props} />;
      return (
        <div data-mock="thread-error-banner">
          {typeof props["error"] === "string" ? props["error"] : ""}
        </div>
      );
    },
  };
});

vi.mock("./chat/ComposerBannerStack", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chat/ComposerBannerStack")>();
  const RealStack = actual.ComposerBannerStack as unknown as (props: object) => ReactNode;
  return {
    ComposerBannerStack: (props: Record<string, unknown>) => {
      h.captured["composerBannerStack"] = props;
      return h.realStatusBanners ? (
        <RealStack {...props} />
      ) : (
        <div data-mock="composer-banner-stack" />
      );
    },
  };
});

vi.mock("./PullRequestThreadDialog", () => ({
  PullRequestThreadDialog: (props: Record<string, unknown>) => {
    h.captured["pullRequestThreadDialog"] = props;
    return <div data-mock="pull-request-thread-dialog" />;
  },
}));

vi.mock("./PlanSidebar", () => ({
  default: (props: Record<string, unknown>) => {
    h.captured["planSidebar"] = props;
    return <div data-mock="plan-sidebar" />;
  },
}));

vi.mock("./ThreadTerminalPanel", () => ({
  default: (props: Record<string, unknown>) => {
    h.captured["threadTerminalPanel"] = props;
    return <div data-mock="thread-terminal-panel" data-owner={String(props["owner"] ?? "")} />;
  },
  enqueueTerminalInput: (input: {
    data: string;
    write: (data: string) => Promise<{ _tag: string; cause?: unknown }>;
    onWriteError?: (error: unknown) => void;
  }) => {
    void input.write(input.data).then((result) => {
      if (result._tag === "Failure") {
        input.onWriteError?.(result.cause);
      }
    });
  },
  releaseTerminalUiResources: (environmentId: string, threadId: string, terminalId: string) => {
    h.releasedTerminalInputs.push({ environmentId, threadId, terminalId });
  },
}));

vi.mock("./CenterPanelWorkspace", () => ({
  CenterPanelWorkspace: (props: Record<string, unknown>) => {
    h.captured["centerWorkspace"] = props;
    const state = props["state"] as {
      surfaces: Array<{ id: string }>;
      groups: Array<{ id: string; activeSurfaceId: string | null; surfaceIds: string[] }>;
      focusedGroupId: string;
    };
    const renderSurface = props["renderSurface"] as (
      surface: { id: string },
      context: { groupId: string; visible: boolean; focused: boolean },
    ) => ReactNode;
    const membership = new Map(
      state.groups.flatMap((group) => group.surfaceIds.map((surfaceId) => [surfaceId, group.id])),
    );
    const visibleIds = new Set(state.groups.flatMap((group) => group.activeSurfaceId ?? []));
    return (
      <div data-mock="center-panel-workspace" data-center-panel-workspace>
        {state.groups.map((group) => (
          <div key={group.id} data-mock-center-header={group.id}>
            {group.id === state.focusedGroupId
              ? (props["renderFocusedActions"] as (density: "expanded" | "compact") => ReactNode)(
                  h.centerHeaderDensityByGroupId.get(group.id) ?? "compact",
                )
              : null}
          </div>
        ))}
        {state.surfaces
          .filter((surface) => surface.id === "chat:host" || visibleIds.has(surface.id))
          .map((surface) => {
            const groupId = membership.get(surface.id)!;
            return (
              <div
                key={surface.id}
                data-mock-center-surface={surface.id}
                data-visible={String(visibleIds.has(surface.id))}
                className={visibleIds.has(surface.id) ? undefined : "hidden"}
              >
                {renderSurface(surface, {
                  groupId,
                  visible: visibleIds.has(surface.id),
                  focused: groupId === state.focusedGroupId,
                })}
              </div>
            );
          })}
      </div>
    );
  },
}));

vi.mock("./CenterTerminalPanel", () => ({
  CenterTerminalPanel: (props: Record<string, unknown>) => {
    h.captured["centerTerminalPanel"] = props;
    return <div data-mock="center-terminal-panel" />;
  },
}));

vi.mock("./RightPanelTabs", () => ({
  RightPanelTabs: (props: Record<string, unknown> & { children?: ReactNode }) => {
    h.captured["rightPanelTabs"] = props;
    return <div data-mock="right-panel-tabs">{props.children}</div>;
  },
}));

vi.mock("../browser/DesktopPreviewTabHosts", () => ({
  DesktopPreviewTabHosts: (props: Record<string, unknown>) => {
    h.captured["desktopPreviewTabHosts"] = props;
    return <div data-mock="desktop-preview-tab-hosts" />;
  },
}));

vi.mock("./RightPanelSheet", () => ({
  RightPanelSheet: (props: Record<string, unknown> & { children?: ReactNode }) => {
    h.captured["rightPanelSheet"] = props;
    return <div data-mock="right-panel-sheet">{props.children}</div>;
  },
}));

// Lazy-loaded panels: keep the imports trivial so Suspense fallbacks stay inert.
vi.mock("./preview/PreviewPanel", () => ({
  PreviewPanel: () => <div data-mock="preview-panel" />,
}));
vi.mock("./DiffPanel", () => ({
  default: (props: Record<string, unknown>) => {
    h.captured["diffPanel"] = props;
    return <div data-mock="diff-panel" />;
  },
}));
vi.mock("./SourceControlPanel", () => ({
  default: (props: Record<string, unknown>) => {
    h.captured["sourceControlPanel"] = props;
    return <div data-mock="source-control-panel" />;
  },
}));
vi.mock("./gitManager/GitManagerPanel", () => ({
  GitManagerPanel: (props: Record<string, unknown>) => {
    h.captured["gitManagerPanel"] = props;
    return <div data-mock="git-manager-panel" />;
  },
}));
vi.mock("./files/FilePreviewPanel", () => {
  let nextInstanceId = 0;
  return {
    default: (props: Record<string, unknown>) => {
      const [instanceId] = useState(() => {
        nextInstanceId += 1;
        return nextInstanceId;
      });
      const [viewState, setViewState] = useState<{
        annotationEntryIds: string[];
        selectedRange: { start: number; end: number } | null;
      }>(() => ({ annotationEntryIds: [], selectedRange: null }));

      useEffect(() => {
        h.filePreviewRevealEvents.push({
          relativePath: props["relativePath"],
          revealRequestId: props["revealRequestId"],
        });
      }, [props["relativePath"], props["revealRequestId"]]);

      const recordCommentAction = (kind: "submit" | "remove", entryId: string): void => {
        if (!viewState.annotationEntryIds.includes(entryId)) return;
        h.filePreviewCommentActions.push({
          kind,
          composerDraftTarget: props["composerDraftTarget"],
          entryId,
        });
      };

      h.captured["filePreviewPanel"] = {
        ...props,
        mockView: {
          instanceId,
          viewState,
          setViewState,
          submitAnnotation: (entryId: string) => recordCommentAction("submit", entryId),
          removeAnnotation: (entryId: string) => recordCommentAction("remove", entryId),
        },
      };
      return <div data-mock="file-preview-panel" />;
    },
  };
});
vi.mock("./files/ProjectFilesPreloader", () => ({ ProjectFilesPreloader: () => null }));

vi.mock("./activity/ActivityDock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./activity/ActivityDock")>();
  return {
    ...actual,
    ActivityDock: (props: ComponentProps<typeof actual.ActivityDock>) => {
      h.activityDockRenderProps.push(props);
      return <actual.ActivityDock {...props} />;
    },
  };
});

vi.mock("./activity/ActivityPanel", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./activity/ActivityPanel")>();
  return {
    ...actual,
    ActivityPanel: (props: ComponentProps<typeof actual.ActivityPanel>) => {
      h.activityPanelRenderProps.push(props);
      return <actual.ActivityPanel {...props} />;
    },
  };
});

import ChatView from "./ChatView";
import { ActivityPanelBinding } from "./activity/ActivityPaneBinding";
import type { Project, Thread } from "../types";
import { useComposerDraftStore } from "../composerDraftStore";
import { useRightPanelStore } from "../rightPanelStore";
import { HOST_SURFACE_ID, useCenterPanelStore } from "../centerPanelStore";

/** Tells every mounted atom reader that seeded atom values changed. */
function publishAtomValues(): void {
  for (const listener of h.atomListeners) listener();
}

/** Opens a chat's inline Activity panel the way its Activity button does. */
function openActivityPane(
  ref: ScopedThreadRef,
  section: "subagents" | "backgroundTasks",
  paneId: string = HOST_SURFACE_ID,
): void {
  useCenterPanelStore.getState().setActivityPaneExpanded(ref, paneId, true, section);
}
import { useUiStateStore } from "../uiStateStore";
import { useDiffPanelStore } from "../diffPanelStore";
import { newDraftId } from "../lib/utils";
import type { ProviderInstanceEntry } from "../providerInstances";
import type { ChatComposerHandle } from "./chat/ChatComposer";
import type { ComposerBannerStackItem } from "./chat/ComposerBannerStack";
import { ChatHeaderPanelMenu } from "./chat/ChatHeaderPanelMenu";
import { FileEditingSessionRegistry } from "./files/fileEditingSessionRegistry";
import { toastManager } from "./ui/toast";
import type {
  ActivityDetailPageData,
  ActivityPanelProps,
  ActivityRosterPageData,
} from "./activity/ActivityPanel";

const environmentId = EnvironmentId.make("environment-local");
const projectId = ProjectId.make("project-1");
const threadId = ThreadId.make("thread-1");
const now = "2026-03-29T00:00:00.000Z";
const threadRef = scopeThreadRef(environmentId, threadId);
const codexInstanceId = ProviderInstanceId.make("codex");

const codexProvider: ServerProvider = {
  instanceId: codexInstanceId,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: now,
  models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
  agents: [],
};

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: projectId,
    environmentId,
    title: "Demo Project",
    workspaceRoot: "X:/demo",
    repositoryIdentity: null,
    defaultModelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
    scripts: [],
    codeReviewPrompt: "",
    worktreeDiscovery: { visibility: "hidden", initialPromptDismissedAt: null, baselinePaths: [] },
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: threadId,
    environmentId,
    projectId,
    title: "Demo Thread",
    modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    session: null,
    messages: [],
    reasoning: [],
    proposedPlans: [],
    activities: [],
    checkpoints: [],
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    latestTurn: null,
    branch: null,
    worktreePath: null,
    ...overrides,
  };
}

interface TestConnectionPresentation {
  readonly phase: "available" | "offline" | "connecting" | "reconnecting" | "connected" | "error";
  readonly error: string | null;
  readonly traceId: string | null;
}

interface TestEnvironmentPresentation {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly entry?: { readonly target: ConnectionTarget };
  readonly displayUrl: string | null;
  readonly relayManaged: boolean;
  readonly connection: TestConnectionPresentation;
  readonly serverConfig: {
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly environment: {
      readonly label: string;
      readonly serverVersion?: string;
      readonly platform?: { readonly os: "linux"; readonly arch: "x64" };
      readonly capabilities?: {
        readonly activityProtocolVersion: 2 | null;
        readonly worktreeCatalog?: boolean;
      };
    };
  } | null;
}

function makeEnvironmentPresentation(
  overrides: Partial<TestEnvironmentPresentation> = {},
): TestEnvironmentPresentation {
  const defaultServerConfig = {
    providers: [codexProvider],
    environment: {
      label: "Local",
      platform: { os: "linux" as const, arch: "x64" as const },
      capabilities: {
        activityProtocolVersion: 2 as const,
        worktreeCatalog: true,
        pipelinesReads: true,
        pullRequestsReads: true,
      },
    },
  };
  return {
    environmentId,
    label: "Local",
    displayUrl: null,
    relayManaged: false,
    connection: { phase: "connected", error: null, traceId: null },
    ...overrides,
    serverConfig:
      overrides.serverConfig === undefined
        ? defaultServerConfig
        : overrides.serverConfig === null
          ? null
          : {
              ...overrides.serverConfig,
              environment: {
                platform: defaultServerConfig.environment.platform,
                ...overrides.serverConfig.environment,
              },
            },
  };
}

/** The first element in `node`'s tree whose children are exactly `text`. */
function findElementByText(node: ReactNode, text: string): ReactElement | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElementByText(child, text);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const children = (node.props as { children?: ReactNode }).children;
  if (children === text) return node;
  return findElementByText(children, text);
}

function seedEnvironment(presentation: TestEnvironmentPresentation): void {
  h.environments = [presentation];
  h.primaryEnvironment = presentation;
}

function seedProject(project: Project): void {
  h.projectsByKey.set(`${project.environmentId}:${project.id}`, project);
  h.allProjects = [project];
}

function seedServerThread(thread: Thread): void {
  h.threadsByKey.set(`${thread.environmentId}:${thread.id}`, thread);
  h.threadRefs = [scopeThreadRef(thread.environmentId, thread.id)];
}

function seedGitStatus(isRepo: boolean): void {
  h.queryDataByKey.set("vcs.status", { isRepo });
}

function renderServerRoute(): string {
  return renderToStaticMarkup(
    <ChatView
      environmentId={environmentId}
      threadId={threadId}
      routeKind="server"
      reserveTitleBarControlInset
    />,
  );
}

function capturedProps<T>(name: string): T {
  const props = h.captured[name];
  expect(props, `expected captured props for ${name}`).toBeDefined();
  return props as T;
}

function deferredResult<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function fakeEditingSession(relativePath: string) {
  return {
    relativePath,
    editor: { history: [] as string[] },
    flush: vi.fn(async () => "saved" as const),
    settle: vi.fn<() => Promise<"saved" | "failed">>(async () => "saved"),
    setAutosaveEnabled: vi.fn(),
    pauseSaving: vi.fn(),
    resumeSaving: vi.fn(),
    discardPendingSave: vi.fn(),
    rename: vi.fn(function rename(this: { relativePath: string }, next: string) {
      this.relativePath = next;
    }),
    dispose: vi.fn(),
  };
}

interface ResettableStore {
  getState: () => object;
  getInitialState: () => object;
  setState: (state: object, replace: true) => void;
}

const resettableStores: ReadonlyArray<{ store: ResettableStore; pristine: object }> = [
  useComposerDraftStore,
  useRightPanelStore,
  useCenterPanelStore,
  useUiStateStore,
  useDiffPanelStore,
].map((store) => ({
  store: store as unknown as ResettableStore,
  pristine: { ...(store as unknown as ResettableStore).getInitialState() },
}));

/**
 * renderToStaticMarkup reads zustand state through `getInitialState()` (the
 * server snapshot), so seeded state written with regular actions must be
 * copied into the initial-state object before rendering.
 */
function publishSeededStoreState(store: unknown): void {
  const resettable = store as ResettableStore;
  Object.assign(resettable.getInitialState(), resettable.getState());
}

beforeEach(() => {
  attachmentAdmissionOwner.dispose();
  h.openThreadFindTargets.length = 0;
  h.captured = {};
  h.realChildren = false;
  h.realModelPicker = false;
  h.realStatusBanners = false;
  h.timelineList = null;
  h.atomValuesByKey.clear();
  h.atomValuesByKey.set("atom:keybindings", []);
  h.atomValuesByKey.set("atom:editors", []);
  h.commandCalls.length = 0;
  h.commandHandlers.clear();
  h.commandOptions.length = 0;
  h.commandResults = {
    "thread.stageAttachments": () => AsyncResult.success({ _tag: "inline" }),
    "thread.attachmentAdmissionAuthority": () =>
      AsyncResult.success({ storageInstanceId: "test-store", hostIdentity: "test-host" }),
  };
  h.defaultCommandResult = () => AsyncResult.success(undefined);
  h.environments = [];
  h.primaryEnvironment = null;
  h.threadsByKey.clear();
  h.threadLoadStatesByKey.clear();
  h.projectsByKey.clear();
  h.allProjects = [];
  h.threadRefs = [];
  h.knownSessions = [];
  h.runningTerminalIds = [];
  h.queryDataByKey.clear();
  h.queryEmissionsByKey.clear();
  h.queryRefreshCalls = [];
  h.queryRevalidationCalls = [];
  h.queryRetryCalls = [];
  h.queryAwaitingRetry.clear();
  h.querySubscriptionStarts = [];
  h.querySubscriptionStops = [];
  h.activeQuerySubscriptions.clear();
  h.chatComposerProps = [];
  h.assetUrls = [];
  h.previewSupported = false;
  h.previewState = {
    snapshot: null,
    sessions: {},
    suppressedTabIds: new Set<string>(),
    activeTabId: null,
    desktopOverlay: null,
    desktopByTabId: {},
    recentlySeenUrls: [],
  };
  h.settings = { ...DEFAULT_SERVER_SETTINGS, ...DEFAULT_CLIENT_SETTINGS };
  h.navigateCalls = [];
  h.presentationSurface = { surface: "browser", platform: "linux" };
  h.releasedTerminalInputs = [];
  h.filePreviewRevealEvents = [];
  h.filePreviewCommentActions = [];
  h.compactDesktop = false;
  h.compactActivityDock = false;
  h.activityStateTargets = [];
  h.activityAtomTargets = [];
  h.atomRefreshCalls = [];
  h.activityDockRenderProps = [];
  h.activityPanelRenderProps = [];
  h.environmentSettingsById.clear();
  h.settingsListeners.clear();
  h.centerHeaderDensityByGroupId.clear();
  h.chatHeaderActionsInstanceCount = 0;
  h.messagesTimelineInstanceCount = 0;
  h.realTimeline = false;

  for (const { store, pristine } of resettableStores) {
    store.setState({ ...pristine }, true);
    Object.assign(store.getInitialState(), pristine);
  }

  vi.stubGlobal("window", {
    requestAnimationFrame: (callback: (time: number) => void) => {
      callback(0);
      return 0;
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => true,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
});

describe("ChatView", () => {
  describe("when: current-chat activity is available", () => {
    const actor = (
      id: string,
      name = id,
      overrides: Partial<ActivityActorSummary> = {},
    ): ActivityActorSummary =>
      ({
        _tag: "actor",
        id,
        name,
        status: "running",
        summary: `Summary for ${name}`,
        startedAt: "2026-07-22T20:00:00.000Z",
        updatedAt: "2026-07-22T20:10:00.000Z",
        terminalAt: null,
        parentActorId: null,
        role: "reviewer",
        providerType: "codex",
        ...overrides,
      }) as unknown as ActivityActorSummary;

    const activitySnapshot = (
      scope: ActivityScopeRef,
      actors: readonly ActivityActorSummary[],
      overrides: Partial<ActivitySnapshot> = {},
    ): ActivitySnapshot =>
      ({
        protocolVersion: 2,
        scopeId: `scope-${scope.threadId}`,
        scope,
        revision: 1,
        provider: "codex",
        providerInstanceId: null,
        capabilities: {
          actors: true,
          attributedActivity: true,
          backgroundWork: true,
          historyRecovery: "full",
          terminalObservation: false,
          targetedActorCancellation: false,
        },
        observationState: "live",
        sections: {
          subagents: { state: "live", message: null, retryable: false },
          backgroundTasks: { state: "live", message: null, retryable: false },
        },
        counts: {
          subagents: { active: actors.length, done: 0 },
          backgroundTasks: { active: 0, done: 0 },
        },
        actors,
        workItems: [],
        actorsHasMore: false,
        workItemsHasMore: false,
        control: {
          scopeId: `scope-${scope.threadId}`,
          revision: 0,
          actors: [],
          operations: [],
        },
        updatedAt: "2026-07-22T20:10:00.000Z",
        ...overrides,
      }) as unknown as ActivitySnapshot;

    const activityKey = (kind: string, target: unknown): string =>
      `${kind}:${JSON.stringify(target)}`;

    const seedActivityState = (
      nextEnvironmentId: EnvironmentId,
      scope: ActivityScopeRef,
      snapshot: ActivitySnapshot | null,
      status: "empty" | "synchronizing" | "live" | "stale" = "live",
      error: string | null = null,
      recentEntries: ReadonlyMap<ActivityRecordId, ReadonlyArray<ActivityEntry>> = new Map(),
    ): void => {
      h.atomValuesByKey.set(
        activityKey("activity-state", { environmentId: nextEnvironmentId, input: scope }),
        {
          snapshot: snapshot === null ? Option.none() : Option.some(snapshot),
          status,
          error: error === null ? Option.none() : Option.some(error),
          recentEntries,
        },
      );
    };

    const seedRoster = (
      nextEnvironmentId: EnvironmentId,
      snapshot: ActivitySnapshot,
      section: "subagents" | "backgroundTasks",
      bucket: "active" | "done",
      records: ActivityRosterPageData["records"],
      nextCursor: string | null = null,
      cursor?: string,
      actorControls: ActivityRosterPageData["actorControls"] = [],
    ): void => {
      h.queryDataByKey.set(
        activityKey("activity-roster", {
          environmentId: nextEnvironmentId,
          input: {
            scope: snapshot.scope,
            scopeId: snapshot.scopeId,
            section,
            bucket,
            ...(cursor === undefined ? {} : { cursor }),
            limit: 200,
          },
        }),
        { records, actorControls, nextCursor } satisfies ActivityRosterPageData,
      );
    };

    const seedDetail = (
      nextEnvironmentId: EnvironmentId,
      snapshot: ActivitySnapshot,
      record: ActivityActorSummary,
      nextCursor: string | null = null,
      cursor?: string,
    ): void => {
      h.queryDataByKey.set(
        activityKey("activity-detail", {
          environmentId: nextEnvironmentId,
          input: {
            scope: snapshot.scope,
            scopeId: snapshot.scopeId,
            recordKind: "actor",
            recordId: record.id,
            ...(cursor === undefined ? {} : { cursor }),
            limit: 200,
          },
        }),
        {
          record,
          entries: [
            {
              id: `entry-${record.id}`,
              ownerKind: "actor",
              ownerId: record.id,
              kind: "commentary",
              title: `Detail for ${record.name}`,
              detail: "Working independently.",
              tone: "info",
              createdAt: "2026-07-22T20:05:00.000Z",
            },
          ],
          nextCursor,
        } as unknown as ActivityDetailPageData,
      );
    };

    const seedActivityQueries = (
      nextEnvironmentId: EnvironmentId,
      snapshot: ActivitySnapshot,
      actors: readonly ActivityActorSummary[],
    ): void => {
      seedRoster(nextEnvironmentId, snapshot, "subagents", "active", actors);
      seedRoster(nextEnvironmentId, snapshot, "subagents", "done", []);
      for (const currentActor of actors) {
        seedDetail(nextEnvironmentId, snapshot, currentActor);
      }
    };

    const click = async (target: Element): Promise<void> => {
      await act(async () => {
        target.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        await Promise.resolve();
      });
    };

    const publishSettingsUpdated = async (
      nextEnvironmentId: EnvironmentId,
      patch: {
        readonly enableChatAgentActivity?: boolean;
        readonly enableTerminalAgentActivity?: boolean;
      },
    ): Promise<void> => {
      const current =
        h.environmentSettingsById.get(nextEnvironmentId) ?? (h.settings as Record<string, unknown>);
      h.environmentSettingsById.set(nextEnvironmentId, {
        ...current,
        ...patch,
      });
      await act(async () => {
        for (const listener of h.settingsListeners) listener();
        await Promise.resolve();
      });
    };

    const mountActivityRoute = async (
      nextThreadId: ThreadId = threadId,
    ): Promise<{ container: HTMLDivElement; root: Root }> => {
      vi.unstubAllGlobals();
      Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
      Object.defineProperty(Element.prototype, "getAnimations", {
        configurable: true,
        value: () => [],
      });
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      await act(async () => {
        root.render(
          <ChatView
            environmentId={environmentId}
            threadId={nextThreadId}
            routeKind="server"
            reserveTitleBarControlInset
          />,
        );
        await Promise.resolve();
      });
      return { container, root };
    };

    const mountActivityPanel = async (
      panelThreadRef: ReturnType<typeof scopeThreadRef> = threadRef,
    ): Promise<{ container: HTMLDivElement; root: Root }> => {
      vi.unstubAllGlobals();
      Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
      Object.defineProperty(Element.prototype, "getAnimations", {
        configurable: true,
        value: () => [],
      });
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      await act(async () => {
        root.render(
          <ChatView variant="panel" panelThreadRef={panelThreadRef} workspaceUnavailable={null} />,
        );
        await Promise.resolve();
      });
      return { container, root };
    };

    const openSubagents = async (container: HTMLDivElement): Promise<void> => {
      const pill = container.querySelector<HTMLButtonElement>(
        'button[aria-label^="Activity: Subagents"]',
      );
      expect(pill).not.toBeNull();
      await click(pill!);
      await vi.waitFor(() => {
        expect(container.querySelector("[data-activity-panel]")).not.toBeNull();
      });
    };

    const latestActivityPanelProps = (): ActivityPanelProps => {
      const props = h.activityPanelRenderProps.at(-1);
      expect(props).toBeDefined();
      return props as ActivityPanelProps;
    };

    it("offers no Stop in a terminal pane's panel, even when the provider claims cancellation", async () => {
      const terminalScope: ActivityScopeRef = {
        _tag: "terminal",
        threadId,
        terminalId: "terminal-activity-1",
      };
      const child = actor("terminal-actor", "Terminal observer");
      const snapshot = activitySnapshot(terminalScope, [child], {
        capabilities: {
          actors: true,
          attributedActivity: true,
          backgroundWork: true,
          historyRecovery: "bounded",
          terminalObservation: true,
          targetedActorCancellation: true,
        },
      });
      seedActivityState(environmentId, terminalScope, snapshot);
      seedActivityQueries(environmentId, snapshot, [child]);
      vi.unstubAllGlobals();
      Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            <ActivityPanelBinding
              target={{ environmentId, input: terminalScope }}
              snapshot={snapshot}
              route={{ section: "subagents", selectedRecordKind: null, selectedRecordId: null }}
              timestampFormat="locale"
              onNavigate={() => undefined}
              focusRequested={false}
              onFocusRequestHandled={() => undefined}
            />,
          );
          await Promise.resolve();
        });
        await vi.waitFor(() =>
          expect(container.querySelector("[data-activity-panel]")).not.toBeNull(),
        );
        expect(latestActivityPanelProps().onCancelActor).toBeUndefined();
        expect(latestActivityPanelProps().onRetryCancellation).toBeUndefined();
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    });

    it("binds server-fenced cancel and residual retry commands without reporting raw failures", async () => {
      const child = actor("actor-cancellable", "Cancellable reviewer");
      const snapshot = activitySnapshot({ _tag: "thread", threadId }, [child], {
        capabilities: {
          actors: true,
          attributedActivity: true,
          backgroundWork: true,
          historyRecovery: "full",
          terminalObservation: false,
          targetedActorCancellation: true,
        },
        control: {
          scopeId: `scope-${threadId}` as ActivitySnapshot["scopeId"],
          revision: 19,
          actors: [
            {
              actorId: child.id,
              state: "available",
              controlRevision: 11,
              activeDescendantCount: 2,
            },
          ],
          operations: [
            {
              rootActorId: child.id,
              state: "partial",
              residualCount: 2,
              message: "Some agents are still running.",
              operationRevision: 17,
            },
          ],
        },
      });
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      seedActivityState(environmentId, snapshot.scope, snapshot);
      seedRoster(environmentId, snapshot, "subagents", "active", [child], null, undefined, [
        snapshot.control.actors[0]!,
      ]);
      seedRoster(environmentId, snapshot, "subagents", "done", []);

      const { container, root } = await mountActivityRoute();
      try {
        await openSubagents(container);
        const panel = latestActivityPanelProps();
        await act(async () => panel.onCancelActor?.(child.id, 11));
        await act(async () => panel.onRetryCancellation?.(child.id, 17));

        expect(h.commandCalls.filter((call) => call.key.startsWith("activity."))).toEqual([
          {
            key: "activity.cancelSubtree",
            input: {
              environmentId,
              input: {
                scope: snapshot.scope,
                scopeId: snapshot.scopeId,
                actorId: child.id,
                expectedControlRevision: 11,
              },
            },
          },
          {
            key: "activity.retrySubtreeCancellation",
            input: {
              environmentId,
              input: {
                scope: snapshot.scope,
                scopeId: snapshot.scopeId,
                rootActorId: child.id,
                expectedOperationRevision: 17,
              },
            },
          },
        ]);
        expect(h.commandOptions.filter((entry) => entry.key.startsWith("activity."))).toEqual(
          expect.arrayContaining([
            { key: "activity.cancelSubtree", options: { reportFailure: false } },
            {
              key: "activity.retrySubtreeCancellation",
              options: { reportFailure: false },
            },
          ]),
        );
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    });

    it("maps typed cancellation failures to bounded copy without leaking native payloads", async () => {
      const child = actor("actor-provider-down", "Provider-down reviewer");
      const snapshot = activitySnapshot({ _tag: "thread", threadId }, [child], {
        capabilities: {
          actors: true,
          attributedActivity: true,
          backgroundWork: true,
          historyRecovery: "full",
          terminalObservation: false,
          targetedActorCancellation: true,
        },
      });
      const nativePayload = "claude-task-id=secret-native-42 provider socket exploded";
      h.commandResults["activity.cancelSubtree"] = () =>
        AsyncResult.failure(
          Cause.fail(new ActivityError({ reason: "providerUnavailable", message: nativePayload })),
        );
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      seedActivityState(environmentId, snapshot.scope, snapshot);
      seedActivityQueries(environmentId, snapshot, [child]);

      const { container, root } = await mountActivityRoute();
      try {
        await openSubagents(container);
        await act(async () => latestActivityPanelProps().onCancelActor?.(child.id, 5));
        await vi.waitFor(() => {
          expect(latestActivityPanelProps().cancellationError).toBe(
            "The provider is unavailable. Try again when it reconnects.",
          );
        });
        expect(container.textContent).not.toContain(nativePayload);
        expect(container.textContent).not.toContain("secret-native-42");
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    });

    it("ignores a late cancellation failure after the Activity target changes environments", async () => {
      const child = actor("actor-old-target", "Old target reviewer");
      const oldSnapshot = activitySnapshot({ _tag: "thread", threadId }, [child], {
        scopeId: "colliding-scope" as ActivitySnapshot["scopeId"],
        capabilities: {
          actors: true,
          attributedActivity: true,
          backgroundWork: true,
          historyRecovery: "full",
          terminalObservation: false,
          targetedActorCancellation: true,
        },
      });
      const oldFailure = deferredResult<ReturnType<typeof AsyncResult.failure>>();
      h.commandResults["activity.cancelSubtree"] = () => oldFailure.promise;
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      seedActivityState(environmentId, oldSnapshot.scope, oldSnapshot);
      seedActivityQueries(environmentId, oldSnapshot, [child]);

      const { container, root } = await mountActivityRoute();
      try {
        await openSubagents(container);
        void latestActivityPanelProps().onCancelActor?.(child.id, 5);

        const nextEnvironmentId = EnvironmentId.make("environment-remote");
        const nextThreadRef = scopeThreadRef(nextEnvironmentId, threadId);
        const nextChild = actor("actor-new-target", "New target reviewer");
        const nextSnapshot = activitySnapshot({ _tag: "thread", threadId }, [nextChild], {
          scopeId: "colliding-scope" as ActivitySnapshot["scopeId"],
          capabilities: oldSnapshot.capabilities,
        });
        seedEnvironment(makeEnvironmentPresentation({ environmentId: nextEnvironmentId }));
        seedProject(makeProject({ environmentId: nextEnvironmentId }));
        seedServerThread(makeThread({ environmentId: nextEnvironmentId }));
        seedActivityState(nextEnvironmentId, nextSnapshot.scope, nextSnapshot);
        seedActivityQueries(nextEnvironmentId, nextSnapshot, [nextChild]);
        openActivityPane(nextThreadRef, "subagents");
        await act(async () => {
          root.render(
            <ChatView
              environmentId={nextEnvironmentId}
              threadId={threadId}
              routeKind="server"
              reserveTitleBarControlInset
            />,
          );
          await Promise.resolve();
        });
        await vi.waitFor(() =>
          expect((latestActivityPanelProps().snapshot as ActivitySnapshot).scopeId).toBe(
            nextSnapshot.scopeId,
          ),
        );

        await act(async () => {
          oldFailure.resolve(
            AsyncResult.failure(
              Cause.fail(
                new ActivityError({
                  reason: "providerUnavailable",
                  message: "secret old environment payload",
                }),
              ),
            ),
          );
          await Promise.resolve();
        });
        expect(latestActivityPanelProps().cancellationError).toBeNull();
        expect(container.textContent).not.toContain("secret old environment payload");
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    });

    it("does not resurrect a rendered cancellation failure after leaving and returning to its target", async () => {
      const child = actor("actor-return-target", "Returning reviewer");
      const snapshot = activitySnapshot({ _tag: "thread", threadId }, [child], {
        scopeId: "reused-scope" as ActivitySnapshot["scopeId"],
        capabilities: {
          actors: true,
          attributedActivity: true,
          backgroundWork: true,
          historyRecovery: "full",
          terminalObservation: false,
          targetedActorCancellation: true,
        },
      });
      h.commandResults["activity.cancelSubtree"] = () =>
        AsyncResult.failure(
          Cause.fail(
            new ActivityError({
              reason: "providerUnavailable",
              message: "secret returning-target payload",
            }),
          ),
        );
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      seedActivityState(environmentId, snapshot.scope, snapshot);
      seedActivityQueries(environmentId, snapshot, [child]);

      const { container, root } = await mountActivityRoute();
      try {
        await openSubagents(container);
        await act(async () => latestActivityPanelProps().onCancelActor?.(child.id, 5));
        await vi.waitFor(() =>
          expect(latestActivityPanelProps().cancellationError).toBe(
            "The provider is unavailable. Try again when it reconnects.",
          ),
        );
        expect(container.textContent).not.toContain("secret returning-target payload");

        const nextEnvironmentId = EnvironmentId.make("environment-away");
        const nextThreadRef = scopeThreadRef(nextEnvironmentId, threadId);
        const nextChild = actor("actor-away-target", "Away reviewer");
        const nextSnapshot = activitySnapshot({ _tag: "thread", threadId }, [nextChild], {
          scopeId: snapshot.scopeId,
          capabilities: snapshot.capabilities,
          control: {
            ...snapshot.control,
            actors: [
              {
                actorId: nextChild.id,
                state: "available",
                controlRevision: 5,
                activeDescendantCount: 0,
              },
            ],
          },
        });
        seedEnvironment(makeEnvironmentPresentation({ environmentId: nextEnvironmentId }));
        seedProject(makeProject({ environmentId: nextEnvironmentId }));
        seedServerThread(makeThread({ environmentId: nextEnvironmentId }));
        seedActivityState(nextEnvironmentId, nextSnapshot.scope, nextSnapshot);
        seedActivityQueries(nextEnvironmentId, nextSnapshot, [nextChild]);
        openActivityPane(nextThreadRef, "subagents");
        await act(async () => {
          root.render(
            <ChatView
              environmentId={nextEnvironmentId}
              threadId={threadId}
              routeKind="server"
              reserveTitleBarControlInset
            />,
          );
          await Promise.resolve();
        });
        await vi.waitFor(() =>
          expect((latestActivityPanelProps().snapshot as ActivitySnapshot).actors[0]?.id).toBe(
            nextChild.id,
          ),
        );
        expect(latestActivityPanelProps().cancellationError).toBeNull();

        openActivityPane(threadRef, "subagents");
        await act(async () => {
          root.render(
            <ChatView
              environmentId={environmentId}
              threadId={threadId}
              routeKind="server"
              reserveTitleBarControlInset
            />,
          );
          await Promise.resolve();
        });
        await vi.waitFor(() =>
          expect((latestActivityPanelProps().snapshot as ActivitySnapshot).actors[0]?.id).toBe(
            child.id,
          ),
        );

        expect(latestActivityPanelProps().snapshot.control.revision).toBe(
          snapshot.control.revision,
        );
        expect(latestActivityPanelProps().cancellationError).toBeNull();
        expect(container.textContent).not.toContain("secret returning-target payload");
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    });

    it("lets the latest cancel or retry success or failure exclusively own the single banner", async () => {
      const child = actor("actor-command-order", "Ordered reviewer");
      const snapshot = activitySnapshot({ _tag: "thread", threadId }, [child], {
        capabilities: {
          actors: true,
          attributedActivity: true,
          backgroundWork: true,
          historyRecovery: "full",
          terminalObservation: false,
          targetedActorCancellation: true,
        },
      });
      const olderCancel = deferredResult<ReturnType<typeof AsyncResult.failure>>();
      const newerRetry = deferredResult<ReturnType<typeof AsyncResult.failure>>();
      h.commandResults["activity.cancelSubtree"] = () => olderCancel.promise;
      h.commandResults["activity.retrySubtreeCancellation"] = () => newerRetry.promise;
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      seedActivityState(environmentId, snapshot.scope, snapshot);
      seedActivityQueries(environmentId, snapshot, [child]);

      const { container, root } = await mountActivityRoute();
      try {
        await openSubagents(container);
        void latestActivityPanelProps().onCancelActor?.(child.id, 5);
        void latestActivityPanelProps().onRetryCancellation?.(child.id, 7);

        await act(async () => {
          newerRetry.resolve(
            AsyncResult.failure(
              Cause.fail(
                new ActivityError({
                  reason: "providerUnavailable",
                  message: "new secret payload",
                }),
              ),
            ),
          );
          await Promise.resolve();
        });
        await vi.waitFor(() =>
          expect(latestActivityPanelProps().cancellationError).toBe(
            "The provider is unavailable. Try again when it reconnects.",
          ),
        );

        await act(async () => {
          olderCancel.resolve(
            AsyncResult.failure(
              Cause.fail(
                new ActivityError({ reason: "dispatchTimeout", message: "old secret payload" }),
              ),
            ),
          );
          await Promise.resolve();
        });
        expect(latestActivityPanelProps().cancellationError).toBe(
          "The provider is unavailable. Try again when it reconnects.",
        );
        expect(container.textContent).not.toContain("new secret payload");
        expect(container.textContent).not.toContain("old secret payload");

        const secondOlderCancel = deferredResult<ReturnType<typeof AsyncResult.failure>>();
        const latestRetrySuccess = deferredResult<ReturnType<typeof AsyncResult.success>>();
        h.commandResults["activity.cancelSubtree"] = () => secondOlderCancel.promise;
        h.commandResults["activity.retrySubtreeCancellation"] = () => latestRetrySuccess.promise;
        void latestActivityPanelProps().onCancelActor?.(child.id, 5);
        void latestActivityPanelProps().onRetryCancellation?.(child.id, 7);
        await act(async () => {
          latestRetrySuccess.resolve(AsyncResult.success(undefined));
          await Promise.resolve();
        });
        await act(async () => {
          secondOlderCancel.resolve(
            AsyncResult.failure(
              Cause.fail(
                new ActivityError({
                  reason: "dispatchTimeout",
                  message: "superseded failure payload",
                }),
              ),
            ),
          );
          await Promise.resolve();
        });
        expect(latestActivityPanelProps().cancellationError).toBeNull();
        expect(container.textContent).not.toContain("superseded failure payload");
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    });

    it.each(["requested", "partial"] as const)(
      "invalidates a pending failure when authoritative control state advances to %s",
      async (operationState) => {
        const child = actor("actor-authoritative", "Authoritative reviewer");
        const snapshot = activitySnapshot({ _tag: "thread", threadId }, [child], {
          capabilities: {
            actors: true,
            attributedActivity: true,
            backgroundWork: true,
            historyRecovery: "full",
            terminalObservation: false,
            targetedActorCancellation: true,
          },
          control: {
            scopeId: `scope-${threadId}` as ActivitySnapshot["scopeId"],
            revision: 3,
            actors: [
              {
                actorId: child.id,
                state: "available",
                controlRevision: 3,
                activeDescendantCount: 0,
              },
            ],
            operations: [],
          },
        });
        const pending = deferredResult<ReturnType<typeof AsyncResult.failure>>();
        h.commandResults["activity.cancelSubtree"] = () => pending.promise;
        seedEnvironment(makeEnvironmentPresentation());
        seedProject(makeProject());
        seedServerThread(makeThread());
        seedGitStatus(true);
        seedActivityState(environmentId, snapshot.scope, snapshot);
        seedActivityQueries(environmentId, snapshot, [child]);

        const { container, root } = await mountActivityRoute();
        try {
          await openSubagents(container);
          void latestActivityPanelProps().onCancelActor?.(child.id, 3);
          const authoritative = activitySnapshot(snapshot.scope, [child], {
            scopeId: snapshot.scopeId,
            revision: snapshot.revision,
            capabilities: snapshot.capabilities,
            control: {
              scopeId: snapshot.scopeId,
              revision: 4,
              actors: [
                {
                  actorId: child.id,
                  state: operationState === "requested" ? "requested" : "available",
                  controlRevision: 4,
                  activeDescendantCount: 0,
                },
              ],
              operations: [
                {
                  rootActorId: child.id,
                  state: operationState,
                  residualCount: 1,
                  message: null,
                  operationRevision: 4,
                },
              ],
            },
          });
          seedActivityState(environmentId, authoritative.scope, authoritative);
          await act(async () => {
            publishAtomValues();
            useCenterPanelStore.getState().navigateActivityPane(threadRef, HOST_SURFACE_ID, {
              section: "subagents",
              selectedRecordKind: "actor",
              selectedRecordId: child.id,
            });
            await Promise.resolve();
          });

          await act(async () => {
            pending.resolve(
              AsyncResult.failure(
                Cause.fail(
                  new ActivityError({ reason: "dispatchTimeout", message: "late secret payload" }),
                ),
              ),
            );
            await Promise.resolve();
          });
          expect(latestActivityPanelProps().snapshot.control.revision).toBe(4);
          expect(latestActivityPanelProps().cancellationError).toBeNull();
          expect(container.textContent).not.toContain("late secret payload");
        } finally {
          await act(async () => root.unmount());
          container.remove();
        }
      },
    );

    it("removes activity UI and its persisted surface on settingsUpdated, then restores the dock", async () => {
      const child = actor("actor-settings-toggle", "Settings toggle reviewer");
      const snapshot = activitySnapshot({ _tag: "thread", threadId }, [child]);
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      seedActivityState(environmentId, snapshot.scope, snapshot);
      seedActivityQueries(environmentId, snapshot, [child]);

      const { container, root } = await mountActivityRoute();
      try {
        await openSubagents(container);
        const chatTimeline = container.querySelector('[data-mock="messages-timeline"]');
        expect(chatTimeline).not.toBeNull();
        expect(container.querySelector('[data-testid="activity-dock"]')).not.toBeNull();
        expect(container.querySelector("[data-activity-panel]")).not.toBeNull();

        await publishSettingsUpdated(environmentId, { enableChatAgentActivity: false });

        await vi.waitFor(() => {
          expect(container.querySelector('[data-testid="activity-dock"]')).toBeNull();
          expect(container.querySelector("[data-activity-panel]")).toBeNull();
          expect(container.querySelector('[data-mock="messages-timeline"]')).toBe(chatTimeline);
        });

        await publishSettingsUpdated(environmentId, { enableChatAgentActivity: true });

        await vi.waitFor(() => {
          expect(container.querySelector('[data-testid="activity-dock"]')).not.toBeNull();
          expect(container.querySelector('[data-mock="messages-timeline"]')).toBe(chatTimeline);
        });
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    });

    // The panel sits in the measured composer overlay, so opening it grows the
    // timeline's end inset exactly as a taller composer does. LegendList keeps
    // the reading position for an inset change by itself; ChatView must only pass
    // the new inset on and never scroll the list for it, whatever the list is doing.
    it.each([
      { mode: "reading mid-history", scroll: 400, anchored: false },
      { mode: "following the end", scroll: 2_200, anchored: false },
      { mode: "holding a just-sent turn anchored", scroll: 1_000, anchored: true },
    ])(
      "opens and closes the panel without scrolling the timeline while $mode",
      async ({ scroll, anchored }) => {
        const child = actor("actor-scroll", "Scroll reviewer");
        const snapshot = activitySnapshot({ _tag: "thread", threadId }, [child]);
        seedEnvironment(makeEnvironmentPresentation());
        seedProject(makeProject());
        seedServerThread(makeThread());
        seedGitStatus(true);
        seedActivityState(environmentId, snapshot.scope, snapshot);
        seedActivityQueries(environmentId, snapshot, [child]);
        const scrollNode = document.createElement("div");
        const listScroll = {
          scrollToEnd: vi.fn(),
          scrollToIndex: vi.fn(),
          scrollToOffset: vi.fn(),
        };
        h.timelineList = {
          getScrollableNode: () => scrollNode,
          getState: () => ({
            scroll,
            scrollLength: 800,
            contentLength: 3_000,
            data: [{}, {}],
            positionAtIndex: (index: number) => index * 1_000,
            // A just-sent turn is anchored before its reply arrives: the sent row is the whole
            // turn and ends inside the view, so a follow has no end to reveal. With a tall reply
            // below the fold, ChatView does follow the end when the inset grows (#204).
            sizeAtIndex: (index: number) => (anchored && index === 1 ? 120 : 1_000),
          }),
          ...listScroll,
        };

        const { container, root } = await mountActivityRoute();
        const resizeCallbacks: Array<() => void> = [];
        vi.stubGlobal(
          "ResizeObserver",
          class {
            constructor(callback: () => void) {
              resizeCallbacks.push(callback);
            }
            observe() {}
            unobserve() {}
            disconnect() {}
          },
        );
        const overlayHeight = () =>
          container.querySelector("[data-chat-composer-overlay] [data-activity-panel]") === null
            ? 140
            : 492;
        const nativeRect = Element.prototype.getBoundingClientRect;
        const rectSpy = vi.spyOn(Element.prototype, "getBoundingClientRect");
        rectSpy.mockImplementation(function (this: Element) {
          return this.matches("[data-chat-composer-overlay]")
            ? ({ height: overlayHeight(), width: 800, top: 0, left: 0 } as DOMRect)
            : nativeRect.call(this);
        });
        const reportResize = async () =>
          act(async () => {
            for (const callback of resizeCallbacks) callback();
            await Promise.resolve();
          });
        const inset = () =>
          capturedProps<Record<string, unknown>>("messagesTimeline")["contentInsetEndAdjustment"];
        try {
          // Remount so the overlay is measured by the stubbed observer.
          await act(async () => {
            root.render(
              <ChatView
                key="measured"
                environmentId={environmentId}
                threadId={threadId}
                routeKind="server"
                reserveTitleBarControlInset
              />,
            );
            await Promise.resolve();
          });
          await reportResize();
          expect(inset()).toBe(140);
          expect(
            container.querySelector<HTMLElement>("[data-chat-timeline-viewport]")?.style.clipPath,
          ).toBe("inset(0 0 140px 0)");
          if (anchored) {
            const composer = capturedProps<Record<string, unknown>>("chatComposer");
            (composer["composerRef"] as RefObject<ChatComposerHandle | null>).current = {
              focusAtEnd: () => undefined,
              resetCursorState: () => undefined,
              addTerminalContext: () => false,
              getSendContext: () => ({
                prompt: "hold this turn",
                attachments: [],
                terminalContexts: [],
                elementContexts: [],
                previewAnnotations: [],
                reviewComments: [],
                selectedProvider: ProviderDriverKind.make("codex"),
                selectedModel: "gpt-5.4",
                selectedProviderModels: codexProvider.models,
                selectedPromptEffort: null,
                selectedModelOptionsForDispatch: undefined,
                selectedModelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
              }),
            } as Partial<ChatComposerHandle> as ChatComposerHandle;
            (composer["promptRef"] as RefObject<string>).current = "hold this turn";
            await act(async () => (composer["onSend"] as () => Promise<void>)());
            const sent = h.commandCalls.find((call) => call.key === "thread.startTurn")!.input as {
              input: { message: { messageId: MessageId } };
            };
            await act(async () =>
              (
                capturedProps<Record<string, unknown>>("messagesTimeline")["onAnchorReady"] as (
                  id: MessageId,
                  index: number,
                ) => void
              )(sent.input.message.messageId, 1),
            );
          }
          // The send's own anchoring scrolls the list for a while: a glide, then landings a few
          // frames apart, then a follow. Wait until it has begun and has stayed quiet for longer
          // than its longest gap, counted in frames, so how long the host takes per frame cannot
          // end the wait early and let a late landing count as the panel's scroll.
          if (anchored) {
            await vi.waitFor(() => expect(listScroll.scrollToOffset).toHaveBeenCalled(), {
              timeout: 10_000,
            });
          }
          await act(
            () =>
              new Promise<void>((resolve) => {
                const scrolls = () =>
                  Object.values(listScroll).reduce((sum, spy) => sum + spy.mock.calls.length, 0);
                let last = scrolls();
                let quietFrames = 0;
                const step = () => {
                  const now = scrolls();
                  quietFrames = now === last ? quietFrames + 1 : 0;
                  last = now;
                  if (quietFrames >= 12) resolve();
                  else requestAnimationFrame(step);
                };
                requestAnimationFrame(step);
              }),
          );
          for (const spy of Object.values(listScroll)) spy.mockClear();

          await openSubagents(container);
          await reportResize();
          expect(inset()).toBe(492);
          expect(
            container.querySelector<HTMLElement>("[data-chat-timeline-viewport]")?.style.clipPath,
          ).toBe("inset(0 0 492px 0)");

          const pill = container.querySelector<HTMLButtonElement>(
            '[data-testid="activity-dock"] button',
          )!;
          await click(pill);
          await reportResize();
          expect(container.querySelector("[data-activity-panel]")).toBeNull();
          expect(inset()).toBe(140);

          expect(listScroll.scrollToEnd).not.toHaveBeenCalled();
          expect(listScroll.scrollToIndex).not.toHaveBeenCalled();
          expect(listScroll.scrollToOffset).not.toHaveBeenCalled();
        } finally {
          rectSpy.mockRestore();
          await act(async () => root.unmount());
          container.remove();
        }
      },
    );

    it.each([false, true])(
      "settles the timeline after split resize respecting reader takeover (%s)",
      async (readerTookOver) => {
        seedEnvironment(makeEnvironmentPresentation());
        seedProject(makeProject());
        seedServerThread(makeThread());
        seedGitStatus(true);
        const scrollToEnd = vi.fn();
        const scrollNode = document.createElement("div");
        h.timelineList = {
          getScrollableNode: () => scrollNode,
          getState: () => ({
            scroll: 1000,
            scrollLength: 800,
            contentLength: 3000,
            data: [{}, {}],
            positionAtIndex: (index: number) => index * 1000,
            sizeAtIndex: () => 1000,
          }),
          scrollToEnd,
        };
        const { container, root } = await mountActivityRoute();
        try {
          await act(
            () =>
              new Promise<void>((resolve) =>
                requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
              ),
          );
          if (readerTookOver) {
            await act(async () =>
              (
                capturedProps<Record<string, unknown>>("messagesTimeline")[
                  "onManualNavigation"
                ] as () => void
              )(),
            );
          }
          scrollToEnd.mockClear();
          container
            .querySelector("[data-center-panel-workspace]")!
            .dispatchEvent(new Event("bibcode:center-panel-resize-end"));
          await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
          if (readerTookOver) expect(scrollToEnd).not.toHaveBeenCalled();
          else expect(scrollToEnd).toHaveBeenCalledWith({ animated: false });
        } finally {
          await act(async () => root.unmount());
          container.remove();
        }
      },
    );

    it("keeps a saved open panel hidden at disabled startup without creating an activity RPC consumer", async () => {
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      h.environmentSettingsById.set(environmentId, {
        ...(h.settings as Record<string, unknown>),
        enableChatAgentActivity: false,
      });
      openActivityPane(threadRef, "subagents");

      const { container, root } = await mountActivityRoute();
      try {
        expect(container.querySelector('[data-testid="activity-dock"]')).toBeNull();
        expect(container.querySelector("[data-activity-panel]")).toBeNull();
        expect(h.activityStateTargets).toEqual([]);
        expect(h.activityAtomTargets).toEqual([]);
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    });

    it.each([
      {
        name: "removes a chat's open panel when only chat activity is disabled",
        nextSettings: { enableChatAgentActivity: false, enableTerminalAgentActivity: true },
        expectedOpen: false,
      },
      {
        name: "keeps a chat's open panel when only terminal activity is disabled",
        nextSettings: { enableChatAgentActivity: true, enableTerminalAgentActivity: false },
        expectedOpen: true,
      },
    ])("$name", async ({ nextSettings, expectedOpen }) => {
      const snapshotScope: ActivityScopeRef = { _tag: "thread", threadId };
      const snapshot = activitySnapshot(snapshotScope, []);
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      seedActivityState(environmentId, snapshotScope, snapshot);
      seedActivityQueries(environmentId, snapshot, []);
      h.environmentSettingsById.set(environmentId, {
        ...(h.settings as Record<string, unknown>),
        enableChatAgentActivity: true,
        enableTerminalAgentActivity: true,
      });
      openActivityPane(threadRef, "subagents");

      const { container, root } = await mountActivityRoute();
      try {
        await vi.waitFor(() => {
          expect(container.querySelector("[data-activity-panel]")).not.toBeNull();
        });

        await publishSettingsUpdated(environmentId, nextSettings);

        await vi.waitFor(() => {
          expect(container.querySelector("[data-activity-panel]") !== null).toBe(expectedOpen);
        });
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    });

    it("does not render a dock for a regular unsupported provider chat", () => {
      const unsupported = activitySnapshot({ _tag: "thread", threadId }, [], {
        provider: ProviderDriverKind.make("unsupported"),
        capabilities: {
          actors: false,
          attributedActivity: false,
          backgroundWork: false,
          historyRecovery: "none",
          terminalObservation: false,
          targetedActorCancellation: false,
        },
        sections: {
          subagents: {
            state: "unsupported",
            message: "This provider does not expose subagent activity.",
            retryable: false,
          },
          backgroundTasks: {
            state: "unsupported",
            message: "This provider does not expose background activity.",
            retryable: false,
          },
        },
        counts: {
          subagents: { active: 0, done: 0 },
          backgroundTasks: { active: 0, done: 0 },
        },
      });
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      seedActivityState(environmentId, unsupported.scope, unsupported);

      expect(renderServerRoute()).not.toContain('data-testid="activity-dock"');
      expect(
        Option.isSome(
          (
            h.atomValuesByKey.get(
              activityKey("activity-state", {
                environmentId,
                input: unsupported.scope,
              }),
            ) as { snapshot: Option.Option<ActivitySnapshot> }
          ).snapshot,
        ),
      ).toBe(true);
    });

    it("enables an incremental Codex fixture from snapshot capabilities without provider-name gating", () => {
      const codex = activitySnapshot({ _tag: "thread", threadId }, [actor("actor-codex")], {
        provider: ProviderDriverKind.make("codex"),
        capabilities: {
          actors: true,
          attributedActivity: true,
          backgroundWork: false,
          historyRecovery: "full",
          terminalObservation: false,
          targetedActorCancellation: false,
        },
        sections: {
          subagents: { state: "live", message: null, retryable: false },
          backgroundTasks: { state: "unsupported", message: null, retryable: false },
        },
      });
      const unsupportedFor = (provider: "claude" | "opencode"): ActivitySnapshot =>
        activitySnapshot({ _tag: "thread", threadId }, [], {
          provider: ProviderDriverKind.make(provider),
          capabilities: {
            actors: false,
            attributedActivity: false,
            backgroundWork: false,
            historyRecovery: "none",
            terminalObservation: false,
            targetedActorCancellation: false,
          },
          sections: {
            subagents: { state: "unsupported", message: null, retryable: false },
            backgroundTasks: { state: "unsupported", message: null, retryable: false },
          },
          counts: {
            subagents: { active: 0, done: 0 },
            backgroundTasks: { active: 0, done: 0 },
          },
        });
      seedEnvironment(
        makeEnvironmentPresentation({
          serverConfig: {
            providers: [codexProvider],
            environment: {
              label: "Local",
              capabilities: { activityProtocolVersion: 2 },
            },
          },
        }),
      );
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);

      seedActivityState(environmentId, codex.scope, codex);
      expect(renderServerRoute()).toContain('data-testid="activity-dock"');
      expect(
        (h.activityDockRenderProps.at(-1) as { snapshot: ActivitySnapshot }).snapshot.capabilities
          .terminalObservation,
      ).toBe(false);

      for (const provider of ["claude", "opencode"] as const) {
        const unsupported = unsupportedFor(provider);
        seedActivityState(environmentId, unsupported.scope, unsupported);
        expect(renderServerRoute()).not.toContain('data-testid="activity-dock"');
      }
    });

    it("marks only Background Tasks stale when its section fails independently", () => {
      const child = actor("actor-live", "Live reviewer");
      const snapshot = activitySnapshot({ _tag: "thread", threadId }, [child], {
        observationState: "live",
        sections: {
          subagents: { state: "live", message: null, retryable: false },
          backgroundTasks: {
            state: "stale",
            message: "Background observation failed.",
            retryable: true,
          },
        },
        counts: {
          subagents: { active: 1, done: 0 },
          backgroundTasks: { active: 1, done: 0 },
        },
        workItems: [
          {
            _tag: "workItem",
            id: ActivityRecordId.make("work-background"),
            name: "Background indexing",
            status: "running",
            summary: "Indexing",
            startedAt: "2026-07-22T20:00:00.000Z",
            updatedAt: "2026-07-22T20:10:00.000Z",
            terminalAt: null,
            ownerActorId: null,
            workKind: "index",
            command: null,
            cwd: null,
          },
        ],
      });
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      seedActivityState(environmentId, snapshot.scope, snapshot);

      const markup = renderServerRoute();

      expect(markup.match(/data-activity-status="stale"/g)).toHaveLength(1);
      expect(markup).toContain(
        'aria-label="Activity: Subagents 1 active, 0 done; Background tasks 1 active, 0 done. Status: stale"',
      );
    });

    it("shows the idle Activity button before any record unless the setting is off", () => {
      const snapshot = activitySnapshot({ _tag: "thread", threadId }, [], {
        counts: {
          subagents: { active: 0, done: 0 },
          backgroundTasks: { active: 0, done: 0 },
        },
      });
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      seedActivityState(environmentId, snapshot.scope, snapshot);

      const markup = renderServerRoute();
      expect(markup).toContain('data-testid="activity-dock"');
      expect(markup).toContain('data-activity-idle="true"');
      expect((h.activityDockRenderProps.at(-1) as { alwaysVisible: boolean }).alwaysVisible).toBe(
        true,
      );

      h.settings = { ...h.settings, activityDockAlwaysVisible: false };
      expect(renderServerRoute()).not.toContain('data-testid="activity-dock"');
    });

    it("retains a failed snapshot and retries the source state atom", async () => {
      const child = actor("actor-error", "Retained reviewer");
      const snapshot = activitySnapshot({ _tag: "thread", threadId }, [child]);
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      seedActivityState(
        environmentId,
        snapshot.scope,
        snapshot,
        "stale",
        "Activity synchronization failed.",
      );
      seedActivityQueries(environmentId, snapshot, [child]);

      const { container, root } = await mountActivityRoute();
      try {
        await openSubagents(container);
        await vi.waitFor(() => {
          expect(container.textContent).toContain(
            "Activity updates failed. Showing the last known activity.",
          );
          expect(container.textContent).toContain("Retained reviewer");
        });
        const retry = [...container.querySelectorAll("button")].find(
          (button) => button.textContent === "Retry",
        );
        expect(retry).toBeDefined();
        await click(retry!);
        expect(h.atomRefreshCalls).toContain(
          activityKey("activity-state-source", {
            environmentId,
            input: snapshot.scope,
          }),
        );
        expect(h.atomRefreshCalls).not.toContain(
          activityKey("activity-state", {
            environmentId,
            input: snapshot.scope,
          }),
        );
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    });

    it("opens the inline roster and detail without changing the chat route or the right panel, then collapses", async () => {
      const child = actor("actor-child", "Child reviewer");
      const snapshot = activitySnapshot({ _tag: "thread", threadId }, [child]);
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      seedActivityState(environmentId, snapshot.scope, snapshot);
      seedActivityQueries(environmentId, snapshot, [child]);

      const { container, root } = await mountActivityRoute();
      try {
        expect(container.querySelector('[data-testid="activity-dock"]')).not.toBeNull();
        const rightPanelBefore = useRightPanelStore.getState().byThreadKey;
        await openSubagents(container);
        await vi.waitFor(() => expect(container.textContent).toContain("Child reviewer"));
        expect(useRightPanelStore.getState().byThreadKey).toBe(rightPanelBefore);
        expect(
          container.querySelector("[data-chat-composer-overlay] [data-activity-panel]"),
        ).not.toBeNull();

        const rosterItem = [...container.querySelectorAll("button")].find((button) =>
          button.textContent?.includes("Child reviewer"),
        );
        expect(rosterItem).toBeDefined();
        await click(rosterItem!);
        await vi.waitFor(() => {
          expect(container.querySelector("[data-activity-detail-heading]")?.textContent).toBe(
            "Child reviewer",
          );
        });
        expect(h.navigateCalls).toEqual([]);
        const detailFirstPageKey = activityKey("activity-detail", {
          environmentId,
          input: {
            scope: snapshot.scope,
            scopeId: snapshot.scopeId,
            recordKind: "actor",
            recordId: child.id,
            limit: 200,
          },
        });
        await vi.waitFor(() => expect(h.queryRefreshCalls).toContain(detailFirstPageKey));
        h.queryRefreshCalls = [];

        const back = container.querySelector<HTMLButtonElement>(
          'button[aria-label="Back to Subagents"]',
        );
        expect(back).not.toBeNull();
        await click(back!);
        const updatedSnapshot = activitySnapshot(snapshot.scope, [child], {
          revision: 2,
          updatedAt: "2026-07-22T20:12:00.000Z",
        });
        seedActivityState(environmentId, snapshot.scope, updatedSnapshot);
        await act(async () => {
          openActivityPane(scopeThreadRef(environmentId, threadId), "subagents");
          publishAtomValues();
          await Promise.resolve();
        });
        await vi.waitFor(() => expect(h.queryRefreshCalls.length).toBeGreaterThan(0));
        h.queryRefreshCalls = [];
        const reselectedRosterItem = [...container.querySelectorAll("button")].find((button) =>
          button.textContent?.includes("Child reviewer"),
        );
        expect(reselectedRosterItem).toBeDefined();
        await click(reselectedRosterItem!);
        await vi.waitFor(() => expect(h.queryRefreshCalls).toContain(detailFirstPageKey));

        h.queryRefreshCalls = [];
        await act(async () =>
          latestActivityPanelProps().onNavigate({
            section: "backgroundTasks",
            selectedRecordKind: null,
            selectedRecordId: null,
          }),
        );
        const backgroundFirstPageKey = activityKey("activity-roster", {
          environmentId,
          input: {
            scope: snapshot.scope,
            scopeId: snapshot.scopeId,
            section: "backgroundTasks",
            bucket: "active",
            limit: 200,
          },
        });
        await vi.waitFor(() => expect(h.queryRefreshCalls).toContain(backgroundFirstPageKey));

        const dockButton = container.querySelector<HTMLButtonElement>(
          '[data-testid="activity-dock"] button',
        );
        expect(dockButton?.getAttribute("aria-expanded")).toBe("true");
        await click(dockButton!);
        expect(container.querySelector("[data-activity-panel]")).toBeNull();
        expect(dockButton?.getAttribute("aria-expanded")).toBe("false");
        expect(useRightPanelStore.getState().byThreadKey).toBe(rightPanelBefore);
        expect(container.querySelector('[data-testid="activity-dock"]')).not.toBeNull();
        expect(h.activityStateTargets.at(-1)).toEqual({
          environmentId,
          input: { _tag: "thread", threadId },
        });
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    });

    it("refreshes failed active and done roster cursors without discarding loaded records", async () => {
      const activeActor = actor("actor-active", "Active reviewer");
      const doneActor = actor("actor-done", "Done reviewer", {
        status: "completed",
        terminalAt: "2026-07-22T20:09:00.000Z",
      });
      const snapshot = activitySnapshot({ _tag: "thread", threadId }, [activeActor, doneActor], {
        counts: {
          subagents: { active: 1, done: 1 },
          backgroundTasks: { active: 0, done: 0 },
        },
      });
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      seedActivityState(environmentId, snapshot.scope, snapshot);
      seedRoster(environmentId, snapshot, "subagents", "active", [activeActor], "active-2");
      seedRoster(environmentId, snapshot, "subagents", "done", [doneActor], "done-2");

      const failure = (message: string) =>
        AsyncResult.failure(Cause.fail(new ActivityError({ reason: "invalidCursor", message })));
      const activeCursorKey = activityKey("activity-roster", {
        environmentId,
        input: {
          scope: snapshot.scope,
          scopeId: snapshot.scopeId,
          section: "subagents",
          bucket: "active",
          cursor: "active-2",
          limit: 200,
        },
      });
      const doneCursorKey = activityKey("activity-roster", {
        environmentId,
        input: {
          scope: snapshot.scope,
          scopeId: snapshot.scopeId,
          section: "subagents",
          bucket: "done",
          cursor: "done-2",
          limit: 200,
        },
      });
      h.queryEmissionsByKey.set(activeCursorKey, failure("Active page failed."));
      h.queryEmissionsByKey.set(doneCursorKey, failure("Done page failed."));

      const { container, root } = await mountActivityRoute();
      try {
        await openSubagents(container);
        await vi.waitFor(() => {
          expect(container.textContent).toContain("Active reviewer");
          expect(container.textContent).toContain("Done reviewer");
        });
        await vi.waitFor(() => {
          expect(h.queryRefreshCalls).toContain(
            activityKey("activity-roster", {
              environmentId,
              input: {
                scope: snapshot.scope,
                scopeId: snapshot.scopeId,
                section: "subagents",
                bucket: "active",
                limit: 200,
              },
            }),
          );
          expect(h.queryRefreshCalls).toContain(
            activityKey("activity-roster", {
              environmentId,
              input: {
                scope: snapshot.scope,
                scopeId: snapshot.scopeId,
                section: "subagents",
                bucket: "done",
                limit: 200,
              },
            }),
          );
        });
        h.queryRefreshCalls = [];

        await act(async () => {
          latestActivityPanelProps().onLoadMoreRoster("active");
          await Promise.resolve();
        });
        await vi.waitFor(() => expect(container.textContent).toContain("Active page failed."));
        expect(container.textContent).toContain("Active reviewer");
        await act(async () => latestActivityPanelProps().onLoadMoreRoster("active"));
        expect(h.queryRefreshCalls).toContain(activeCursorKey);

        await act(async () => {
          latestActivityPanelProps().onLoadMoreRoster("done");
          await Promise.resolve();
        });
        await vi.waitFor(() => expect(container.textContent).toContain("Done page failed."));
        expect(container.textContent).toContain("Done reviewer");
        await act(async () => latestActivityPanelProps().onLoadMoreRoster("done"));
        expect(h.queryRefreshCalls).toContain(doneCursorKey);
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    });

    it("refreshes a failed detail cursor and retains the loaded detail", async () => {
      const child = actor("actor-detail", "Detailed reviewer");
      const snapshot = activitySnapshot({ _tag: "thread", threadId }, [child]);
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      seedActivityState(environmentId, snapshot.scope, snapshot);
      seedActivityQueries(environmentId, snapshot, [child]);
      seedDetail(environmentId, snapshot, child, "detail-2");
      const detailCursorKey = activityKey("activity-detail", {
        environmentId,
        input: {
          scope: snapshot.scope,
          scopeId: snapshot.scopeId,
          recordKind: "actor",
          recordId: child.id,
          cursor: "detail-2",
          limit: 200,
        },
      });
      h.queryEmissionsByKey.set(
        detailCursorKey,
        AsyncResult.failure(Cause.fail(new Error("Detail page failed."))),
      );

      const { container, root } = await mountActivityRoute();
      try {
        await openSubagents(container);
        const rosterItem = [...container.querySelectorAll("button")].find((button) =>
          button.textContent?.includes("Detailed reviewer"),
        );
        expect(rosterItem).toBeDefined();
        await click(rosterItem!);
        await vi.waitFor(() => {
          expect(container.querySelector("[data-activity-detail-heading]")?.textContent).toBe(
            "Detailed reviewer",
          );
        });

        await act(async () => {
          latestActivityPanelProps().onLoadMoreDetail();
          await Promise.resolve();
        });
        await vi.waitFor(() => expect(container.textContent).toContain("Detail page failed."));
        expect(container.textContent).toContain("Detailed reviewer");
        expect(container.textContent).toContain("The last loaded entries remain available.");
        await act(async () => latestActivityPanelProps().onLoadMoreDetail());
        expect(h.queryRefreshCalls).toContain(detailCursorKey);
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    });

    it("treats a typed not-found detail failure as record removal", async () => {
      const child = actor("actor-removed", "Removed reviewer");
      const snapshot = activitySnapshot({ _tag: "thread", threadId }, [child]);
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      seedActivityState(environmentId, snapshot.scope, snapshot);
      seedRoster(environmentId, snapshot, "subagents", "active", [child]);
      seedRoster(environmentId, snapshot, "subagents", "done", []);
      h.queryEmissionsByKey.set(
        activityKey("activity-detail", {
          environmentId,
          input: {
            scope: snapshot.scope,
            scopeId: snapshot.scopeId,
            recordKind: "actor",
            recordId: child.id,
            limit: 200,
          },
        }),
        AsyncResult.failure(
          Cause.fail(
            new ActivityError({
              reason: "notFound",
              message: "The selected record was removed.",
            }),
          ),
        ),
      );

      const { container, root } = await mountActivityRoute();
      try {
        await openSubagents(container);
        const rosterItem = [...container.querySelectorAll("button")].find((button) =>
          button.textContent?.includes("Removed reviewer"),
        );
        expect(rosterItem).toBeDefined();
        await click(rosterItem!);
        await vi.waitFor(() => {
          expect(container.textContent).toContain("This activity record is no longer available.");
        });
        expect(container.querySelector("[data-activity-detail-heading]")).toBeNull();
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    });

    it("switches the durable subscription and never leaks the previous thread roster", async () => {
      const secondThreadId = ThreadId.make("thread-2");
      const firstActor = actor("actor-first", "First thread actor");
      const secondActor = actor("actor-second", "Second thread actor");
      const firstSnapshot = activitySnapshot({ _tag: "thread", threadId }, [firstActor]);
      const secondSnapshot = activitySnapshot({ _tag: "thread", threadId: secondThreadId }, [
        secondActor,
      ]);
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedServerThread(makeThread({ id: secondThreadId }));
      seedGitStatus(true);
      seedActivityState(environmentId, firstSnapshot.scope, firstSnapshot);
      seedActivityState(environmentId, secondSnapshot.scope, secondSnapshot);
      seedActivityQueries(environmentId, firstSnapshot, [firstActor]);
      seedActivityQueries(environmentId, secondSnapshot, [secondActor]);

      const { container, root } = await mountActivityRoute();
      try {
        await openSubagents(container);
        await vi.waitFor(() => expect(container.textContent).toContain("First thread actor"));

        await act(async () => {
          root.render(
            <ChatView
              environmentId={environmentId}
              threadId={secondThreadId}
              routeKind="server"
              reserveTitleBarControlInset
            />,
          );
          await Promise.resolve();
        });
        expect(container.textContent).not.toContain("First thread actor");
        await openSubagents(container);
        await vi.waitFor(() => expect(container.textContent).toContain("Second thread actor"));
        expect(container.textContent).not.toContain("First thread actor");
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    });

    it("retains stale activity through reconnect inline in a compact window, with Back", async () => {
      const child = actor("actor-compact", "Compact reviewer");
      const snapshot = activitySnapshot({ _tag: "thread", threadId }, [child]);
      seedEnvironment(
        makeEnvironmentPresentation({
          connection: { phase: "reconnecting", error: null, traceId: null },
        }),
      );
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      seedActivityState(environmentId, snapshot.scope, snapshot, "stale");
      seedActivityQueries(environmentId, snapshot, [child]);
      h.compactDesktop = true;
      h.compactActivityDock = true;

      const { container, root } = await mountActivityRoute();
      try {
        expect(container.querySelector('[data-activity-status="stale"]')).not.toBeNull();
        await openSubagents(container);
        expect(container.querySelector('[data-mock="right-panel-sheet"]')).toBeNull();
        expect(
          container.querySelector("[data-chat-composer-overlay] [data-activity-panel]"),
        ).not.toBeNull();
        await vi.waitFor(() => expect(container.textContent).toContain("Compact reviewer"));

        const rosterItem = [...container.querySelectorAll("button")].find((button) =>
          button.textContent?.includes("Compact reviewer"),
        );
        await click(rosterItem!);
        await vi.waitFor(() => {
          expect(container.querySelector("[data-activity-detail-heading]")).not.toBeNull();
        });
        const back = container.querySelector<HTMLButtonElement>(
          'button[aria-label="Back to Subagents"]',
        );
        expect(back).not.toBeNull();
        await click(back!);
        await vi.waitFor(() => {
          expect(container.querySelector("[data-activity-detail-heading]")).toBeNull();
          expect(container.textContent).toContain("Compact reviewer");
        });
        expect(container.querySelector('[data-mock="right-panel-sheet"]')).toBeNull();
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    });

    it("keeps an open panel's records, focus, and scroll while its snapshot drops away", async () => {
      const child = actor("actor-held", "Held reviewer");
      const snapshot = activitySnapshot({ _tag: "thread", threadId }, [child]);
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      seedActivityState(environmentId, snapshot.scope, snapshot);
      seedActivityQueries(environmentId, snapshot, [child]);

      const { container, root } = await mountActivityRoute();
      try {
        await openSubagents(container);
        await vi.waitFor(() => expect(container.textContent).toContain("Held reviewer"));
        const panel = container.querySelector<HTMLElement>(
          "[data-chat-composer-overlay] [data-activity-panel]",
        );
        expect(panel).not.toBeNull();
        const row = [...panel!.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
          button.textContent?.includes("Held reviewer"),
        );
        expect(row).toBeDefined();
        act(() => row!.focus());
        const scroller = [panel!, ...panel!.querySelectorAll<HTMLElement>("*")].find(
          (element) => element.scrollHeight >= element.clientHeight,
        )!;
        scroller.scrollTop = 40;
        const scrollTop = scroller.scrollTop;

        // A reconnect: the state atom briefly has no snapshot at all.
        seedActivityState(environmentId, snapshot.scope, null, "synchronizing");
        await act(async () => {
          publishAtomValues();
          await Promise.resolve();
        });

        expect(container.querySelector("[data-activity-panel]")).toBe(panel);
        expect(panel!.textContent).toContain("Held reviewer");
        expect(row!.isConnected).toBe(true);
        expect(document.activeElement).toBe(row);
        expect(scroller.scrollTop).toBe(scrollTop);
        expect(container.querySelector('[data-testid="activity-dock"]')).not.toBeNull();

        seedActivityState(environmentId, snapshot.scope, snapshot);
        await act(async () => {
          publishAtomValues();
          await Promise.resolve();
        });
        expect(container.querySelector("[data-activity-panel]")).toBe(panel);
        expect(document.activeElement).toBe(row);
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    });

    it("keeps activity bindings stable while the active thread streams new messages", async () => {
      const child = actor("actor-stable", "Stable reviewer");
      const snapshot = activitySnapshot({ _tag: "thread", threadId }, [child]);
      const initialThread = makeThread();
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(initialThread);
      seedGitStatus(true);
      seedActivityState(environmentId, snapshot.scope, snapshot);
      seedActivityQueries(environmentId, snapshot, [child]);

      const { container, root } = await mountActivityRoute();
      try {
        await openSubagents(container);
        await vi.waitFor(() => expect(container.textContent).toContain("Stable reviewer"));
        const dockCount = h.activityDockRenderProps.length;
        const panelCount = h.activityPanelRenderProps.length;
        const atomTargetCount = h.activityAtomTargets.length;
        const stateTargetCount = h.activityStateTargets.length;
        h.threadsByKey.set(`${environmentId}:${threadId}`, {
          ...initialThread,
          messages: [
            {
              id: MessageId.make("message-streaming"),
              role: "assistant",
              text: "Streaming update",
              turnId: null,
              createdAt: now,
              updatedAt: "2026-07-22T20:11:00.000Z",
              streaming: true,
            },
          ],
          updatedAt: "2026-07-22T20:11:00.000Z",
        });

        await act(async () => {
          root.render(
            <ChatView
              environmentId={environmentId}
              threadId={threadId}
              routeKind="server"
              reserveTitleBarControlInset
            />,
          );
          await Promise.resolve();
        });

        // Render counts differ by lane: the web package compiles ChatView with the React
        // Compiler, which skips the dock and panel when their props are unchanged, while the
        // root runner re-renders them. The binding property is that every prop keeps its
        // identity, so any render after the stream starts receives the same values.
        const expectPropsUnchanged = (renders: readonly unknown[], count: number) => {
          const baseline = renders[count - 1] as Record<string, unknown>;
          for (const props of renders.slice(count) as Array<Record<string, unknown>>) {
            expect(Object.keys(props).toSorted()).toEqual(Object.keys(baseline).toSorted());
            for (const key of Object.keys(baseline)) {
              expect(props[key], `prop ${key}`).toBe(baseline[key]);
            }
          }
        };
        expectPropsUnchanged(h.activityDockRenderProps, dockCount);
        expectPropsUnchanged(h.activityPanelRenderProps, panelCount);
        expect(h.activityAtomTargets).toHaveLength(atomTargetCount);
        expect(h.activityStateTargets).toHaveLength(stateTargetCount);
        expect(
          capturedProps<{ activeThread: Thread }>("chatComposer").activeThread.messages,
        ).toHaveLength(1);
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    });

    it("refreshes open activity queries from the first page when the snapshot revision advances", async () => {
      const child = actor("actor-live-inspector", "Live inspector");
      const snapshot = activitySnapshot({ _tag: "thread", threadId }, [child]);
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      seedActivityState(environmentId, snapshot.scope, snapshot);
      seedActivityQueries(environmentId, snapshot, [child]);

      const { container, root } = await mountActivityRoute();
      try {
        await openSubagents(container);
        await vi.waitFor(() =>
          expect(container.querySelector(`[data-activity-row="${child.id}"]`)).not.toBeNull(),
        );
        await click(container.querySelector(`[data-activity-row="${child.id}"]`)!);
        await vi.waitFor(() => expect(h.queryRefreshCalls.length).toBeGreaterThan(0));
        h.queryRefreshCalls = [];

        const completed = actor(child.id, child.name, {
          status: "completed",
          terminalAt: "2026-07-22T20:12:00.000Z",
          updatedAt: "2026-07-22T20:12:00.000Z",
        });
        const updatedSnapshot = activitySnapshot(snapshot.scope, [completed], {
          revision: 2,
          counts: {
            subagents: { active: 0, done: 1 },
            backgroundTasks: { active: 0, done: 0 },
          },
          updatedAt: "2026-07-22T20:12:00.000Z",
        });
        seedActivityState(environmentId, snapshot.scope, updatedSnapshot);
        seedRoster(environmentId, updatedSnapshot, "subagents", "active", []);
        seedRoster(environmentId, updatedSnapshot, "subagents", "done", [completed]);
        seedDetail(environmentId, updatedSnapshot, completed);

        await act(async () => {
          openActivityPane(scopeThreadRef(environmentId, threadId), "subagents");
          publishAtomValues();
          root.render(
            <ChatView
              environmentId={environmentId}
              threadId={threadId}
              routeKind="server"
              reserveTitleBarControlInset
            />,
          );
          await Promise.resolve();
        });

        const activeFirstPageKey = activityKey("activity-roster", {
          environmentId,
          input: {
            scope: snapshot.scope,
            scopeId: snapshot.scopeId,
            section: "subagents",
            bucket: "active",
            limit: 200,
          },
        });
        const doneFirstPageKey = activityKey("activity-roster", {
          environmentId,
          input: {
            scope: snapshot.scope,
            scopeId: snapshot.scopeId,
            section: "subagents",
            bucket: "done",
            limit: 200,
          },
        });
        const detailFirstPageKey = activityKey("activity-detail", {
          environmentId,
          input: {
            scope: snapshot.scope,
            scopeId: snapshot.scopeId,
            recordKind: "actor",
            recordId: child.id,
            limit: 200,
          },
        });
        await vi.waitFor(() => {
          expect(h.queryRefreshCalls).toContain(activeFirstPageKey);
          expect(h.queryRefreshCalls).toContain(doneFirstPageKey);
          expect(h.queryRefreshCalls).toContain(detailFirstPageKey);
        });
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    });

    it("keeps exhausted roster and detail queries latched across snapshot timers", async () => {
      const child = actor("actor-liveness", "Liveness inspector");
      const snapshot = activitySnapshot({ _tag: "thread", threadId }, [child]);
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      seedActivityState(environmentId, snapshot.scope, snapshot);
      seedActivityQueries(environmentId, snapshot, [child]);
      const { container, root } = await mountActivityRoute();
      try {
        await openSubagents(container);
        await vi.waitFor(() =>
          expect(container.querySelector(`[data-activity-row="${child.id}"]`)).not.toBeNull(),
        );
        await click(container.querySelector(`[data-activity-row="${child.id}"]`)!);
        await vi.waitFor(() => expect(h.queryRefreshCalls.length).toBeGreaterThan(0));
        const keys = [...h.activeQuerySubscriptions.keys()].filter(
          (key) => key.startsWith("activity-roster:") || key.startsWith("activity-detail:"),
        );
        expect(keys.some((key) => key.startsWith("activity-detail:"))).toBe(true);
        expect(keys.filter((key) => key.startsWith("activity-roster:"))).toHaveLength(2);
        for (const key of keys) {
          h.queryAwaitingRetry.add(key);
          h.queryEmissionsByKey.set(
            key,
            AsyncResult.failure(
              Cause.fail(new Error("The connection dropped before the result arrived.")),
            ),
          );
        }
        h.queryRetryCalls = [];
        h.queryRevalidationCalls = [];
        vi.useFakeTimers();
        for (const revision of [2, 3, 4]) {
          seedActivityState(
            environmentId,
            snapshot.scope,
            activitySnapshot(snapshot.scope, [child], { revision }),
          );
          await act(async () => {
            // As in the snapshot-revision test above, the store update re-renders the binding.
            openActivityPane(scopeThreadRef(environmentId, threadId), "subagents");
            publishAtomValues();
            root.render(
              <ChatView
                environmentId={environmentId}
                threadId={threadId}
                routeKind="server"
                reserveTitleBarControlInset
              />,
            );
          });
          await act(async () => {
            await vi.advanceTimersByTimeAsync(100);
          });
        }
        for (const key of keys) {
          expect(h.queryRevalidationCalls).toContain(key);
          expect(h.queryAwaitingRetry.has(key)).toBe(true);
        }
        expect(h.queryRetryCalls).toEqual([]);
        // The failed-detail Retry handler is an explicit user action.
        await act(async () => {
          latestActivityPanelProps().onLoadMoreDetail();
        });
        expect(h.queryRetryCalls.some((key) => key.startsWith("activity-detail:"))).toBe(true);
      } finally {
        await act(async () => root.unmount());
        container.remove();
        vi.useRealTimers();
      }
    });

    it("revalidates the newest roster page after paginating beyond the bounded window", async () => {
      const firstPage = Array.from({ length: 190 }, (_, index) =>
        actor(`actor-newer-${index}`, `Newer ${index}`),
      );
      const olderPage = Array.from({ length: 20 }, (_, index) =>
        actor(`actor-older-${index}`, `Older ${index}`),
      );
      const newArrival = actor("actor-new-arrival", "New arrival");
      const snapshot = activitySnapshot({ _tag: "thread", threadId }, firstPage, {
        counts: {
          subagents: { active: 210, done: 0 },
          backgroundTasks: { active: 0, done: 0 },
        },
      });
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      seedActivityState(environmentId, snapshot.scope, snapshot);
      seedRoster(environmentId, snapshot, "subagents", "active", firstPage, "active-older");
      seedRoster(environmentId, snapshot, "subagents", "active", olderPage, null, "active-older");
      seedRoster(environmentId, snapshot, "subagents", "done", []);

      const { container, root } = await mountActivityRoute();
      try {
        await openSubagents(container);
        await vi.waitFor(() =>
          expect(
            latestActivityPanelProps().roster.active.pages.flatMap((page) => page.records),
          ).toHaveLength(190),
        );
        await act(async () => {
          latestActivityPanelProps().onLoadMoreRoster("active");
          await Promise.resolve();
        });
        await vi.waitFor(() => {
          const records = latestActivityPanelProps().roster.active.pages.flatMap(
            (page) => page.records,
          );
          expect(records).toHaveLength(200);
          expect(records.some((record) => record.id === olderPage[0]?.id)).toBe(true);
        });
        h.queryRefreshCalls = [];

        const refreshedFirstPage = [...firstPage.slice(0, -1), newArrival];
        seedRoster(
          environmentId,
          snapshot,
          "subagents",
          "active",
          refreshedFirstPage,
          "active-older",
        );
        const updatedSnapshot = activitySnapshot(snapshot.scope, [newArrival], {
          revision: 2,
          counts: {
            subagents: { active: 210, done: 0 },
            backgroundTasks: { active: 0, done: 0 },
          },
          updatedAt: "2026-07-22T20:12:00.000Z",
        });
        seedActivityState(environmentId, snapshot.scope, updatedSnapshot);
        await act(async () => {
          openActivityPane(scopeThreadRef(environmentId, threadId), "subagents");
          publishAtomValues();
          root.render(
            <ChatView
              environmentId={environmentId}
              threadId={threadId}
              routeKind="server"
              reserveTitleBarControlInset
            />,
          );
          await Promise.resolve();
        });

        const activeFirstPageKey = activityKey("activity-roster", {
          environmentId,
          input: {
            scope: snapshot.scope,
            scopeId: snapshot.scopeId,
            section: "subagents",
            bucket: "active",
            limit: 200,
          },
        });
        await vi.waitFor(() => expect(h.queryRefreshCalls).toContain(activeFirstPageKey));
        await vi.waitFor(() => {
          const records = latestActivityPanelProps().roster.active.pages.flatMap(
            (page) => page.records,
          );
          expect(records).toHaveLength(200);
          expect(records.some((record) => record.id === newArrival.id)).toBe(true);
          expect(records.some((record) => record.id === olderPage[0]?.id)).toBe(true);
        });
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    });

    it("revalidates cached roster pages when the inspector reopens after a closed-panel delta", async () => {
      const child = actor("actor-reopened-inspector", "Reopened inspector");
      const snapshot = activitySnapshot({ _tag: "thread", threadId }, [child]);
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      seedActivityState(environmentId, snapshot.scope, snapshot);
      seedActivityQueries(environmentId, snapshot, [child]);

      const { container, root } = await mountActivityRoute();
      try {
        await openSubagents(container);
        await vi.waitFor(() => expect(h.queryRefreshCalls.length).toBeGreaterThan(0));
        h.queryRefreshCalls = [];
        await act(async () => {
          useRightPanelStore
            .getState()
            .closeSurface(scopeThreadRef(environmentId, threadId), "activity");
          await Promise.resolve();
        });

        const updatedSnapshot = activitySnapshot(snapshot.scope, [], {
          revision: 2,
          counts: {
            subagents: { active: 0, done: 0 },
            backgroundTasks: { active: 0, done: 0 },
          },
          updatedAt: "2026-07-22T20:12:00.000Z",
        });
        seedActivityState(environmentId, snapshot.scope, updatedSnapshot);
        seedRoster(environmentId, updatedSnapshot, "subagents", "active", []);
        seedRoster(environmentId, updatedSnapshot, "subagents", "done", []);

        await act(async () => {
          openActivityPane(scopeThreadRef(environmentId, threadId), "subagents");
          publishAtomValues();
          await Promise.resolve();
        });

        const activeFirstPageKey = activityKey("activity-roster", {
          environmentId,
          input: {
            scope: snapshot.scope,
            scopeId: snapshot.scopeId,
            section: "subagents",
            bucket: "active",
            limit: 200,
          },
        });
        await vi.waitFor(() => expect(h.queryRefreshCalls).toContain(activeFirstPageKey));
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    });

    it("binds a panel chat to its own thread and opens its activity inspector inline", async () => {
      const panelThreadId = ThreadId.make("thread-panel");
      const panelThreadRef = scopeThreadRef(environmentId, panelThreadId);
      const child = actor("actor-panel", "Panel reviewer");
      const snapshot = activitySnapshot({ _tag: "thread", threadId: panelThreadId }, [child]);
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread({ id: panelThreadId, title: "Panel thread" }));
      seedGitStatus(true);
      seedActivityState(environmentId, snapshot.scope, snapshot);
      seedActivityQueries(environmentId, snapshot, [child]);

      const { container, root } = await mountActivityPanel(panelThreadRef);
      try {
        expect(container.querySelectorAll('[data-testid="activity-dock"]')).toHaveLength(1);
        expect(h.activityStateTargets).toEqual([
          {
            environmentId,
            input: { _tag: "thread", threadId: panelThreadId },
          },
        ]);
        await openSubagents(container);
        await vi.waitFor(() => expect(container.textContent).toContain("Panel reviewer"));
        // A panel chat's Activity opens in its own pane; it never renders a right panel.
        expect(container.querySelector('[data-mock="right-panel-tabs"]')).toBeNull();
        expect(container.querySelector('[data-mock="right-panel-sheet"]')).toBeNull();
        expect(
          container.querySelector("[data-chat-composer-overlay] [data-activity-panel]"),
        ).not.toBeNull();
        expect(h.captured["chatHeaderActions"]).toBeUndefined();
        expect(h.captured["panelLayoutControls"]).toBeUndefined();
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    });

    it("keys a split panel chat's Activity under its host, independent of the host pane", async () => {
      const panelThreadId = ThreadId.make("thread-panel-split");
      const panelThreadRef = scopeThreadRef(environmentId, panelThreadId);
      const child = actor("actor-split", "Split reviewer");
      const snapshot = activitySnapshot({ _tag: "thread", threadId: panelThreadId }, [child]);
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread({ id: panelThreadId, title: "Split thread" }));
      seedGitStatus(true);
      seedActivityState(environmentId, snapshot.scope, snapshot);
      seedActivityQueries(environmentId, snapshot, [child]);
      useCenterPanelStore.getState().openChatPanel(threadRef, panelThreadId);
      // The host pane is open; the panel beside it must not inherit that.
      openActivityPane(threadRef, "subagents");

      vi.unstubAllGlobals();
      Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      await act(async () => {
        root.render(
          <ChatView
            variant="panel"
            panelThreadRef={panelThreadRef}
            activityPaneHostRef={threadRef}
            workspaceUnavailable={null}
          />,
        );
        await Promise.resolve();
      });
      try {
        const pill = container.querySelector<HTMLButtonElement>(
          '[data-testid="activity-dock"] button',
        )!;
        expect(pill.getAttribute("aria-expanded")).toBe("false");
        expect(container.querySelector("[data-activity-panel]")).toBeNull();

        await click(pill);

        await vi.waitFor(() => expect(container.textContent).toContain("Split reviewer"));
        const panes = useCenterPanelStore.getState().activityPanes[scopedThreadKey(threadRef)];
        expect(panes?.[`chat:${panelThreadId}`]?.expanded).toBe(true);
        expect(panes?.[HOST_SURFACE_ID]?.expanded).toBe(true);
        expect(
          useCenterPanelStore.getState().activityPanes[scopedThreadKey(panelThreadRef)],
        ).toBeUndefined();
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    });

    it("collapses from its button, then reopens with focus at the top of its section", async () => {
      const panelThreadId = ThreadId.make("thread-panel-refocus");
      const panelThreadRef = scopeThreadRef(environmentId, panelThreadId);
      const child = actor("actor-refocus", "Refocus reviewer");
      const snapshot = activitySnapshot({ _tag: "thread", threadId: panelThreadId }, [child]);
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread({ id: panelThreadId, title: "Refocus thread" }));
      seedGitStatus(true);
      seedActivityState(environmentId, snapshot.scope, snapshot);
      seedActivityQueries(environmentId, snapshot, [child]);

      const { container, root } = await mountActivityPanel(panelThreadRef);
      try {
        await openSubagents(container);
        const panel = container.querySelector<HTMLElement>("[data-activity-panel]")!;
        await vi.waitFor(() => expect(panel.contains(document.activeElement)).toBe(true));
        const pill = container.querySelector<HTMLButtonElement>(
          'button[aria-label^="Activity: Subagents"]',
        )!;
        pill.focus();

        await click(pill);

        expect(container.querySelector("[data-activity-panel]")).toBeNull();
        expect(pill.getAttribute("aria-expanded")).toBe("false");
        expect(document.activeElement).toBe(pill);

        await click(pill);

        const reopened = container.querySelector<HTMLElement>("[data-activity-panel]")!;
        await vi.waitFor(() => expect(reopened.contains(document.activeElement)).toBe(true));
        const viewport = reopened.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
        expect(viewport.scrollTop).toBe(0);
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    });

    it("subscribes only the visible sibling chat when the host center surface is hidden", () => {
      const siblingThreadId = ThreadId.make("thread-sibling-activity");
      const hostActor = actor("actor-host", "Hidden host reviewer");
      const siblingActor = actor("actor-sibling", "Visible sibling reviewer");
      const hostSnapshot = activitySnapshot({ _tag: "thread", threadId }, [hostActor]);
      const siblingSnapshot = activitySnapshot({ _tag: "thread", threadId: siblingThreadId }, [
        siblingActor,
      ]);
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedServerThread(makeThread({ id: siblingThreadId, title: "Visible sibling" }));
      seedGitStatus(true);
      seedActivityState(environmentId, hostSnapshot.scope, hostSnapshot);
      seedActivityState(environmentId, siblingSnapshot.scope, siblingSnapshot);
      useCenterPanelStore.getState().openChatPanel(threadRef, siblingThreadId, "Codex");
      publishSeededStoreState(useCenterPanelStore);

      const markup = renderServerRoute();

      expect(markup.match(/data-testid="activity-dock"/g)).toHaveLength(1);
      expect(h.activityStateTargets).toEqual([
        {
          environmentId,
          input: { _tag: "thread", threadId: siblingThreadId },
        },
      ]);
    });

    it("keeps the inactive host error mounted inside its hidden surface host", () => {
      const siblingThreadId = ThreadId.make("thread-sibling-without-host-error");
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(
        makeThread({
          session: {
            threadId,
            status: "error",
            providerName: "codex",
            providerInstanceId: codexInstanceId,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: "hidden host disconnected",
            updatedAt: now,
          },
        }),
      );
      seedServerThread(makeThread({ id: siblingThreadId, title: "Visible sibling" }));
      seedGitStatus(true);
      useCenterPanelStore.getState().openChatPanel(threadRef, siblingThreadId, "Codex");
      publishSeededStoreState(useCenterPanelStore);

      const markup = renderServerRoute();

      expect(markup).toContain(
        'data-mock-center-surface="chat:host" data-visible="false" class="hidden"',
      );
      expect(markup).toContain("hidden host disconnected");
    });
  });

  describe("when: no server thread and no draft session exist", () => {
    it("renders the no-active-thread empty state inside the diff worker pool", () => {
      seedEnvironment(makeEnvironmentPresentation());
      const markup = renderServerRoute();

      expect(markup).toContain('data-mock="diff-worker-pool"');
      expect(markup).toContain('data-mock="no-active-thread"');
      expect(markup).not.toContain('data-mock="chat-composer"');
    });
  });

  describe("when: a server thread exists on a connected environment", () => {
    it("renders header, timeline, and composer", () => {
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);

      const markup = renderServerRoute();

      expect(markup).toContain('data-mock="center-panel-workspace"');
      expect(markup).toContain('data-mock="chat-header-actions"');
      expect(markup).not.toContain("data-center-panel-header-row");
      expect(markup).toContain('data-mock="messages-timeline"');
      expect(markup).toContain('data-mock="chat-composer"');
      expect(markup).not.toContain('data-mock="no-active-thread"');

      const workspace = capturedProps<Record<string, unknown>>("centerWorkspace");
      expect(workspace["hostLabel"]).toBe("Codex");
      expect(workspace["renderFocusedActions"]).toBeTypeOf("function");
      expect(capturedProps<Record<string, unknown>>("chatHeaderActions")).not.toHaveProperty(
        "activeThreadTitle",
      );

      const composer = capturedProps<Record<string, unknown>>("chatComposer");
      expect(composer["isServerThread"]).toBe(true);
      expect(composer["isLocalDraftThread"]).toBe(false);
      expect(composer["routeKind"]).toBe("server");
      expect(composer["environmentUnavailable"]).toBeNull();
      expect(composer["providerStatuses"]).toEqual([codexProvider]);

      const activeThread = composer["activeThread"] as Thread;
      expect(activeThread.messages).toEqual([]);
      expect(activeThread.session).toBeNull();
      expect(activeThread.latestTurn).toBeNull();

      const header = capturedProps<Record<string, unknown>>("chatHeaderActions");
      expect(header["density"]).toBe("compact");
      expect(header["activeThreadId"]).toBe(threadId);
      expect(header["activeProjectName"]).toBe("Demo Project");
      expect(header["canCreatePanel"]).toBe(true);

      const panelControls = capturedProps<Record<string, unknown>>("panelLayoutControls");
      expect(panelControls).not.toHaveProperty("terminalAvailable");
      expect(panelControls).not.toHaveProperty("terminalOpen");
      expect(panelControls).not.toHaveProperty("onToggleTerminal");
      expect(panelControls["rightPanelAvailable"]).toBe(true);
      expect(panelControls["rightPanelOpen"]).toBe(false);
      expect(markup.match(/data-mock="panel-layout-controls"/g)).toHaveLength(1);
      expect(markup).not.toContain("panel-bottom");
      expect(workspace).not.toHaveProperty("panelLayoutControls");

      const bannerStack = capturedProps<{ items: ComposerBannerStackItem[] }>(
        "composerBannerStack",
      );
      expect(bannerStack.items).toEqual([]);
    });

    it("renders one focused header owner with the focused group's local density", async () => {
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      useCenterPanelStore.setState({
        byThreadKey: {
          [scopedThreadKey(threadRef)]: {
            surfaces: [
              { id: HOST_SURFACE_ID, kind: "chat-host" },
              { id: "terminal:term-right", kind: "terminal", terminalId: "term-right" },
            ],
            groups: [
              {
                id: "group-left",
                surfaceIds: [HOST_SURFACE_ID],
                activeSurfaceId: HOST_SURFACE_ID,
              },
              {
                id: "group-right",
                surfaceIds: ["terminal:term-right"],
                activeSurfaceId: "terminal:term-right",
              },
            ],
            layout: {
              type: "split",
              direction: "horizontal",
              ratio: 0.5,
              first: { type: "leaf", groupId: "group-left" },
              second: { type: "leaf", groupId: "group-right" },
            },
            focusedGroupId: "group-left",
          },
        },
      });
      h.centerHeaderDensityByGroupId.set("group-left", "expanded");
      h.centerHeaderDensityByGroupId.set("group-right", "compact");

      vi.unstubAllGlobals();
      Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
      Object.defineProperty(Element.prototype, "getAnimations", {
        configurable: true,
        value: () => [],
      });
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      const renderView = () => (
        <ChatView
          environmentId={environmentId}
          threadId={threadId}
          routeKind="server"
          reserveTitleBarControlInset
        />
      );

      try {
        await act(async () => {
          root.render(renderView());
          await Promise.resolve();
        });

        const leftHeader = container.querySelector('[data-mock-center-header="group-left"]');
        const rightHeader = container.querySelector('[data-mock-center-header="group-right"]');
        const expandedActions = leftHeader?.querySelector('[data-mock="chat-header-actions"]');
        expect(expandedActions?.getAttribute("data-density")).toBe("expanded");
        expect(rightHeader?.querySelector('[data-mock="chat-header-actions"]')).toBeNull();
        expect(container.querySelectorAll('[data-mock="chat-header-actions"]')).toHaveLength(1);
        expect(
          capturedProps<{ reserveTitlebarControls: boolean }>("chatHeaderActions")
            .reserveTitlebarControls,
        ).toBe(false);
        const expandedInstanceId = expandedActions?.getAttribute("data-instance-id");

        h.centerHeaderDensityByGroupId.set("group-left", "compact");
        await act(async () => {
          root.render(renderView());
          await Promise.resolve();
        });

        const compactActions = container.querySelector(
          '[data-mock-center-header="group-left"] [data-mock="chat-header-actions"]',
        );
        expect(compactActions?.getAttribute("data-density")).toBe("compact");
        expect(compactActions?.getAttribute("data-instance-id")).toBe(expandedInstanceId);
        expect(h.chatHeaderActionsInstanceCount).toBe(1);

        await act(async () => {
          useCenterPanelStore.getState().focusGroup(threadRef, "group-right");
          await Promise.resolve();
        });

        expect(
          container.querySelector(
            '[data-mock-center-header="group-left"] [data-mock="chat-header-actions"]',
          ),
        ).toBeNull();
        expect(
          container
            .querySelector(
              '[data-mock-center-header="group-right"] [data-mock="chat-header-actions"]',
            )
            ?.getAttribute("data-density"),
        ).toBe("compact");
        expect(container.querySelectorAll('[data-mock="chat-header-actions"]')).toHaveLength(1);
        expect(
          capturedProps<{ reserveTitlebarControls: boolean }>("chatHeaderActions")
            .reserveTitlebarControls,
        ).toBe(true);
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    });

    it("does not reserve titlebar controls for a focused left center group", () => {
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      useCenterPanelStore.setState({
        byThreadKey: {
          [scopedThreadKey(threadRef)]: {
            surfaces: [
              { id: HOST_SURFACE_ID, kind: "chat-host" },
              { id: "terminal:term-right", kind: "terminal", terminalId: "term-right" },
            ],
            groups: [
              {
                id: "group-left",
                surfaceIds: [HOST_SURFACE_ID],
                activeSurfaceId: HOST_SURFACE_ID,
              },
              {
                id: "group-right",
                surfaceIds: ["terminal:term-right"],
                activeSurfaceId: "terminal:term-right",
              },
            ],
            layout: {
              type: "split",
              direction: "horizontal",
              ratio: 0.5,
              first: { type: "leaf", groupId: "group-left" },
              second: { type: "leaf", groupId: "group-right" },
            },
            focusedGroupId: "group-left",
          },
        },
      });
      publishSeededStoreState(useCenterPanelStore);

      renderServerRoute();

      expect(
        capturedProps<{ reserveTitlebarControls: boolean }>("chatHeaderActions")
          .reserveTitlebarControls,
      ).toBe(false);
    });

    it("uses the selected provider display name for the host tab", () => {
      const namedProvider: ServerProvider = {
        ...codexProvider,
        displayName: "Codex Personal",
      };
      seedEnvironment(
        makeEnvironmentPresentation({
          serverConfig: { providers: [namedProvider], environment: { label: "Local" } },
        }),
      );
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);

      renderServerRoute();

      expect(capturedProps<Record<string, unknown>>("centerWorkspace")["hostLabel"]).toBe(
        "Codex Personal",
      );
    });

    it("falls back to the selected provider kind when its status is missing", () => {
      seedEnvironment(
        makeEnvironmentPresentation({
          serverConfig: { providers: [], environment: { label: "Local" } },
        }),
      );
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);

      renderServerRoute();

      expect(capturedProps<Record<string, unknown>>("centerWorkspace")["hostLabel"]).toBe("Codex");
    });

    it("keeps a never-started main chat on its provider when another provider is selected (#347)", () => {
      const claudeInstanceId = ProviderInstanceId.make("claude");
      const claudeProvider: ServerProvider = {
        ...codexProvider,
        instanceId: claudeInstanceId,
        driver: ProviderDriverKind.make("claude"),
        displayName: "Claude",
      };
      seedEnvironment(
        makeEnvironmentPresentation({
          serverConfig: {
            providers: [codexProvider, claudeProvider],
            environment: { label: "Local" },
          },
        }),
      );
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);

      renderServerRoute();
      expect(capturedProps<Record<string, unknown>>("centerWorkspace")["hostLabel"]).toBe("Codex");
      const initialComposer = capturedProps<Record<string, unknown>>("chatComposer");
      expect(initialComposer["lockProviderPickerToActiveInstance"]).toBe(true);
      const initialSurfaces =
        useCenterPanelStore.getState().byThreadKey[scopedThreadKey(threadRef)]?.surfaces;

      const selectProviderModel = initialComposer["onProviderModelSelect"] as (
        instanceId: ProviderInstanceId,
        model: string,
      ) => void;
      selectProviderModel(claudeInstanceId, "gpt-5.4");
      publishSeededStoreState(useComposerDraftStore);
      renderServerRoute();

      expect(capturedProps<Record<string, unknown>>("centerWorkspace")["hostLabel"]).toBe("Codex");
      expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.activeProvider).not.toBe(
        "claude",
      );
      expect(
        useCenterPanelStore.getState().byThreadKey[scopedThreadKey(threadRef)]?.surfaces,
      ).toEqual(initialSurfaces);

      seedServerThread(
        makeThread({
          session: {
            threadId,
            status: "ready",
            providerName: "codex",
            providerInstanceId: codexInstanceId,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        }),
      );
      renderServerRoute();

      const startedComposer = capturedProps<Record<string, unknown>>("chatComposer");
      expect(startedComposer["lockedProvider"]).toBe("codex");
      expect(startedComposer["providerBindingInstanceId"]).toBe("codex");
      expect(startedComposer["lockProviderPickerToActiveInstance"]).toBe(false);
      expect(capturedProps<Record<string, unknown>>("centerWorkspace")["hostLabel"]).toBe("Codex");

      const selectStartedProviderModel = startedComposer["onProviderModelSelect"] as (
        instanceId: ProviderInstanceId,
        model: string,
      ) => void;
      selectStartedProviderModel(codexInstanceId, "gpt-5.4");
      selectStartedProviderModel(claudeInstanceId, "gpt-5.4");
      expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.activeProvider).toBe(
        "codex",
      );
    });

    it("keeps a started host labeled from its bound provider despite stale composer selection", () => {
      const claudeInstanceId = ProviderInstanceId.make("claude");
      const claudeProvider: ServerProvider = {
        ...codexProvider,
        instanceId: claudeInstanceId,
        driver: ProviderDriverKind.make("claude"),
        displayName: "Claude",
      };
      seedEnvironment(
        makeEnvironmentPresentation({
          serverConfig: {
            providers: [codexProvider, claudeProvider],
            environment: { label: "Local" },
          },
        }),
      );
      seedProject(makeProject());
      seedServerThread(
        makeThread({
          session: {
            threadId,
            status: "ready",
            providerName: "codex",
            providerInstanceId: codexInstanceId,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        }),
      );
      useComposerDraftStore.getState().setModelSelection(threadRef, {
        instanceId: claudeInstanceId,
        model: "claude-sonnet",
      });
      publishSeededStoreState(useComposerDraftStore);
      seedGitStatus(true);

      renderServerRoute();

      expect(capturedProps<Record<string, unknown>>("centerWorkspace")["hostLabel"]).toBe("Codex");
    });

    it("uses the authoritative session driver when a legacy session has no instance id", () => {
      const claudeInstanceId = ProviderInstanceId.make("claude");
      const claudeProvider: ServerProvider = {
        ...codexProvider,
        instanceId: claudeInstanceId,
        driver: ProviderDriverKind.make("claude"),
        displayName: "Claude",
        models: [
          {
            slug: "claude-sonnet",
            name: "Claude Sonnet",
            isCustom: false,
            capabilities: null,
          },
        ],
      };
      seedEnvironment(
        makeEnvironmentPresentation({
          serverConfig: {
            providers: [codexProvider, claudeProvider],
            environment: { label: "Local" },
          },
        }),
      );
      seedProject(makeProject({ defaultModelSelection: null }));
      seedServerThread(
        makeThread({
          modelSelection: { instanceId: claudeInstanceId, model: "claude-sonnet" },
          session: {
            threadId,
            status: "ready",
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        }),
      );
      useComposerDraftStore.getState().setModelSelection(threadRef, {
        instanceId: claudeInstanceId,
        model: "claude-sonnet",
      });
      publishSeededStoreState(useComposerDraftStore);
      seedGitStatus(true);

      renderServerRoute();

      const composer = capturedProps<Record<string, unknown>>("chatComposer");
      expect(capturedProps<Record<string, unknown>>("centerWorkspace")["hostLabel"]).toBe("Codex");
      expect(composer["lockedProvider"]).toBe("codex");
      expect(composer["providerBindingInstanceId"]).toBe("codex");
    });

    it("locks a sessionless started custom instance to its provider family", () => {
      const customCodexInstanceId = ProviderInstanceId.make("codex_personal");
      const claudeInstanceId = ProviderInstanceId.make("claude");
      const customCodexProvider: ServerProvider = {
        ...codexProvider,
        instanceId: customCodexInstanceId,
        displayName: "Codex Personal",
      };
      const claudeProvider: ServerProvider = {
        ...codexProvider,
        instanceId: claudeInstanceId,
        driver: ProviderDriverKind.make("claude"),
        displayName: "Claude",
      };
      seedEnvironment(
        makeEnvironmentPresentation({
          serverConfig: {
            providers: [customCodexProvider, claudeProvider],
            environment: { label: "Local" },
          },
        }),
      );
      seedProject(makeProject());
      seedServerThread(
        makeThread({
          modelSelection: { instanceId: customCodexInstanceId, model: "gpt-5.4" },
          session: null,
          messages: [
            {
              id: MessageId.make("started-custom-instance"),
              role: "user",
              text: "Started",
              turnId: null,
              createdAt: now,
              updatedAt: now,
              streaming: false,
            },
          ],
        }),
      );
      useComposerDraftStore.getState().setModelSelection(threadRef, {
        instanceId: claudeInstanceId,
        model: "claude-sonnet",
      });
      publishSeededStoreState(useComposerDraftStore);
      seedGitStatus(true);

      renderServerRoute();

      expect(capturedProps<Record<string, unknown>>("centerWorkspace")["hostLabel"]).toBe(
        "Codex Personal",
      );
      expect(capturedProps<Record<string, unknown>>("chatComposer")["lockedProvider"]).toBe(
        "codex",
      );
    });

    it("uses the driver's name for a locked custom instance whose snapshot has no display name", () => {
      const customClaudeInstanceId = ProviderInstanceId.make("claudeAgent_work");
      seedEnvironment(
        makeEnvironmentPresentation({
          serverConfig: {
            providers: [
              {
                ...codexProvider,
                instanceId: customClaudeInstanceId,
                driver: ProviderDriverKind.make("claudeAgent"),
              },
            ],
            environment: { label: "Local" },
          },
        }),
      );
      seedProject(makeProject());
      seedServerThread(
        makeThread({
          modelSelection: { instanceId: customClaudeInstanceId, model: "claude-sonnet" },
          session: null,
          messages: [
            {
              id: MessageId.make("started-custom-instance-legacy-snapshot"),
              role: "user",
              text: "Started",
              turnId: null,
              createdAt: now,
              updatedAt: now,
              streaming: false,
            },
          ],
        }),
      );
      seedGitStatus(true);

      renderServerRoute();

      expect(capturedProps<Record<string, unknown>>("centerWorkspace")["hostLabel"]).toBe("Claude");
      expect(capturedProps<Record<string, unknown>>("chatComposer")["lockedProvider"]).toBe(
        "claudeAgent",
      );
    });

    it("keeps a sessionless started custom instance defensively locked while statuses load", () => {
      const customCodexInstanceId = ProviderInstanceId.make("codex_personal");
      const claudeInstanceId = ProviderInstanceId.make("claude");
      seedEnvironment(
        makeEnvironmentPresentation({
          serverConfig: { providers: [], environment: { label: "Local" } },
        }),
      );
      seedProject(makeProject());
      seedServerThread(
        makeThread({
          modelSelection: { instanceId: customCodexInstanceId, model: "gpt-5.4" },
          session: null,
          messages: [
            {
              id: MessageId.make("started-custom-instance-loading"),
              role: "user",
              text: "Started",
              turnId: null,
              createdAt: now,
              updatedAt: now,
              streaming: false,
            },
          ],
        }),
      );
      useComposerDraftStore.getState().setModelSelection(threadRef, {
        instanceId: claudeInstanceId,
        model: "claude-sonnet",
      });
      publishSeededStoreState(useComposerDraftStore);
      seedGitStatus(true);

      renderServerRoute();

      expect(capturedProps<Record<string, unknown>>("centerWorkspace")["hostLabel"]).toBe(
        "Codex Personal",
      );
      const composer = capturedProps<Record<string, unknown>>("chatComposer");
      expect(composer["lockedProvider"]).toBeNull();
      expect(composer["providerBindingInstanceId"]).toBe("codex_personal");
      expect(composer["lockProviderPickerToActiveInstance"]).toBe(true);
    });

    it("uses an exact instance lock when a live driver collides with a missing bound instance", () => {
      const boundInstanceId = ProviderInstanceId.make("codex_personal");
      const staleInstanceId = ProviderInstanceId.make("stale_selection");
      const collidingProvider: ServerProvider = {
        ...codexProvider,
        instanceId: staleInstanceId,
        driver: ProviderDriverKind.make("codex_personal"),
        displayName: "Colliding Provider",
      };
      seedEnvironment(
        makeEnvironmentPresentation({
          serverConfig: {
            providers: [collidingProvider],
            environment: { label: "Local" },
          },
        }),
      );
      seedProject(makeProject());
      seedServerThread(
        makeThread({
          modelSelection: { instanceId: boundInstanceId, model: "gpt-5.4" },
          session: null,
          messages: [
            {
              id: MessageId.make("started-colliding-instance"),
              role: "user",
              text: "Started",
              turnId: null,
              createdAt: now,
              updatedAt: now,
              streaming: false,
            },
          ],
        }),
      );
      useComposerDraftStore.getState().setModelSelection(threadRef, {
        instanceId: staleInstanceId,
        model: "collision-model",
      });
      publishSeededStoreState(useComposerDraftStore);
      seedGitStatus(true);

      renderServerRoute();

      const composer = capturedProps<Record<string, unknown>>("chatComposer");
      expect(composer["lockedProvider"]).toBeNull();
      expect(composer["providerBindingInstanceId"]).toBe("codex_personal");
      expect(capturedProps<Record<string, unknown>>("centerWorkspace")["hostLabel"]).toBe(
        "Codex Personal",
      );
    });

    it("prefers a partial session custom instance over stale model selection", () => {
      const customCodexInstanceId = ProviderInstanceId.make("codex_personal");
      const claudeInstanceId = ProviderInstanceId.make("claude");
      const customCodexProvider: ServerProvider = {
        ...codexProvider,
        instanceId: customCodexInstanceId,
        displayName: "Codex Personal",
      };
      const claudeProvider: ServerProvider = {
        ...codexProvider,
        instanceId: claudeInstanceId,
        driver: ProviderDriverKind.make("claude"),
        displayName: "Claude",
      };
      seedEnvironment(
        makeEnvironmentPresentation({
          serverConfig: {
            providers: [customCodexProvider, claudeProvider],
            environment: { label: "Local" },
          },
        }),
      );
      seedProject(makeProject());
      seedServerThread(
        makeThread({
          modelSelection: { instanceId: claudeInstanceId, model: "claude-sonnet" },
          session: {
            threadId,
            status: "ready",
            providerName: "" as never,
            providerInstanceId: customCodexInstanceId,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        }),
      );
      useComposerDraftStore.getState().setModelSelection(threadRef, {
        instanceId: claudeInstanceId,
        model: "claude-sonnet",
      });
      publishSeededStoreState(useComposerDraftStore);
      seedGitStatus(true);

      renderServerRoute();

      expect(capturedProps<Record<string, unknown>>("centerWorkspace")["hostLabel"]).toBe(
        "Codex Personal",
      );
      expect(capturedProps<Record<string, unknown>>("chatComposer")["lockedProvider"]).toBe(
        "codex",
      );
    });

    it("keeps header actions aligned when every center surface is closed", () => {
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      useCenterPanelStore.getState().closeAllSurfaces(threadRef, "center:root");
      publishSeededStoreState(useCenterPanelStore);

      const markup = renderServerRoute();

      expect(markup).toContain('data-mock="chat-header-actions"');
      expect(markup).toContain('data-mock="center-panel-workspace"');
      expect(
        capturedProps<Record<string, unknown>>("centerWorkspace")["renderFocusedActions"],
      ).toBeTypeOf("function");
    });

    it("keeps ordinary chat and terminal launches available after activity is downgraded", async () => {
      seedEnvironment(
        makeEnvironmentPresentation({
          serverConfig: {
            providers: [codexProvider],
            environment: {
              label: "Local",
              capabilities: { activityProtocolVersion: null },
            },
          },
        }),
      );
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);

      const markup = renderServerRoute();
      const header = capturedProps<{
        onCreateChatPanel: (entry: ProviderInstanceEntry) => void;
        onOpenTerminalPanel: () => void;
      }>("chatHeaderActions");

      header.onCreateChatPanel({
        instanceId: codexInstanceId,
        driverKind: ProviderDriverKind.make("codex"),
        displayName: "Codex",
        enabled: true,
        installed: true,
        status: "ready",
        isDefault: true,
        isAvailable: true,
        snapshot: codexProvider,
        models: codexProvider.models,
      });
      header.onOpenTerminalPanel();
      await vi.waitFor(() => {
        expect(h.commandCalls.some((call) => call.key === "worktree.createPanel")).toBe(true);
        const surfaces =
          useCenterPanelStore.getState().byThreadKey[scopedThreadKey(threadRef)]?.surfaces ?? [];
        expect(surfaces.some((surface) => surface.kind === "chat")).toBe(true);
        expect(surfaces.some((surface) => surface.kind === "terminal")).toBe(true);
      });

      const createPanel = h.commandCalls.find((call) => call.key === "worktree.createPanel");
      expect(createPanel).toBeDefined();
      expect(createPanel!.input).toMatchObject({
        environmentId,
        input: {
          commandId: expect.any(String),
          hostThreadId: threadId,
          title: "Panel: Codex",
          threadDefaults: {
            modelSelection: expect.objectContaining({ instanceId: codexInstanceId }),
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        },
      });
      const createPanelInput = (createPanel!.input as { input: object }).input;
      expect(createPanelInput).not.toHaveProperty("worktreePath");
      expect(createPanelInput).not.toHaveProperty("branch");
      expect(createPanelInput).not.toHaveProperty("kind");
      expect(createPanelInput).not.toHaveProperty("projectId");

      expect(markup).toContain('data-mock="messages-timeline"');
      expect(markup).toContain('data-mock="chat-composer"');
    });

    it("renders the composer when the workspace is not a git repository", () => {
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(false);

      const markup = renderServerRoute();

      expect(markup).toContain('data-mock="chat-composer"');
    });

    it("surfaces the session error through the thread error banner", () => {
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(
        makeThread({
          session: {
            threadId,
            status: "ready",
            providerName: "codex",
            providerInstanceId: codexInstanceId,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: "provider exploded",
            updatedAt: now,
          },
        }),
      );
      seedGitStatus(true);

      const markup = renderServerRoute();

      expect(markup).toContain("provider exploded");
      const banner = capturedProps<Record<string, unknown>>("threadErrorBanner");
      expect(banner["error"]).toBe("provider exploded");
    });
  });

  describe("when: the active environment is unavailable", () => {
    it("pushes an environment-unavailable banner with reconnect actions", () => {
      seedEnvironment(
        makeEnvironmentPresentation({
          connection: { phase: "error", error: "socket closed", traceId: null },
        }),
      );
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);

      renderServerRoute();

      const bannerStack = capturedProps<{ items: ComposerBannerStackItem[] }>(
        "composerBannerStack",
      );
      expect(bannerStack.items).toHaveLength(1);
      const item = bannerStack.items[0]!;
      expect(item.id).toBe(`environment-unavailable:${environmentId}`);
      expect(item.variant).toBe("error");
      expect(item.title).toBe("Local: Connection failed");
      expect(item.description).toBe("socket closed");

      const composer = capturedProps<Record<string, unknown>>("chatComposer");
      expect(composer["environmentUnavailable"]).toEqual({
        environmentId,
        label: "Local",
        connection: { phase: "error", error: "socket closed", traceId: null },
      });
    });
  });

  describe("when: an unavailable environment's connection is managed in Settings", () => {
    function unavailableBanner(target: ConnectionTarget): ComposerBannerStackItem {
      h.presentationSurface = { surface: "desktop", platform: "linux" };
      seedEnvironment(
        makeEnvironmentPresentation({
          connection: {
            phase: "error",
            error:
              "devbox rejected a new pairing credential. Connect again; if it keeps failing, remove the environment and add it again.",
            traceId: null,
          },
          entry: { target },
        }),
      );
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      renderServerRoute();
      return capturedProps<{ items: ComposerBannerStackItem[] }>("composerBannerStack").items[0]!;
    }

    it("offers Open Remote Servers for a remote target on desktop and states the reason once", () => {
      const item = unavailableBanner(
        new SshConnectionTarget({ connectionId: "ssh:devbox", environmentId, label: "Local" }),
      );

      expect(item.title).toBe("Local: Connection failed");
      expect(item.description).toBe(
        "devbox rejected a new pairing credential. Connect again; if it keeps failing, remove the environment and add it again.",
      );
      expect(findElementByText(item.actions, "Reconnect")).toBeNull();
      const open = findElementByText(item.actions, "Open Remote Servers");
      expect(open).not.toBeNull();
      (open!.props as { onClick: () => void }).onClick();
      expect(h.navigateCalls).toEqual([{ to: "/settings/remote-servers" }]);
    });

    it("keeps Reconnect, and no Open Remote Servers, where the desktop reconnects in place", () => {
      const item = unavailableBanner(
        new PrimaryConnectionTarget({
          environmentId,
          label: "Local",
          httpBaseUrl: "http://127.0.0.1:13935",
          wsBaseUrl: "ws://127.0.0.1:13935",
        }),
      );

      expect(findElementByText(item.actions, "Reconnect")).not.toBeNull();
      expect(findElementByText(item.actions, "Open Remote Servers")).toBeNull();
    });
  });

  describe("when: server and client versions differ", () => {
    it("pushes a version mismatch warning banner", () => {
      seedEnvironment(
        makeEnvironmentPresentation({
          serverConfig: {
            providers: [codexProvider],
            environment: { label: "Local", serverVersion: "0.0.0-version-skew-test" },
          },
        }),
      );
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);

      renderServerRoute();

      const bannerStack = capturedProps<{ items: ComposerBannerStackItem[] }>(
        "composerBannerStack",
      );
      expect(bannerStack.items).toHaveLength(1);
      expect(bannerStack.items[0]!.title).toBe("Client and server versions differ");
    });
  });

  describe("when: rendering a draft route with a seeded draft session", () => {
    it("builds a local draft thread and renders the full chat chrome", () => {
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedGitStatus(true);

      const draftId = newDraftId();
      useComposerDraftStore
        .getState()
        .setLogicalProjectDraftThreadId(
          "logical-project-1",
          scopeProjectRef(environmentId, projectId),
          draftId,
          { threadId, createdAt: now, envMode: "local" },
        );
      publishSeededStoreState(useComposerDraftStore);

      const markup = renderToStaticMarkup(
        <ChatView
          environmentId={environmentId}
          threadId={threadId}
          routeKind="draft"
          draftId={draftId}
        />,
      );

      expect(markup).toContain('data-mock="chat-composer"');
      expect(markup).toContain('data-mock="messages-timeline"');
      expect(markup).not.toContain('data-mock="no-active-thread"');

      const composer = capturedProps<Record<string, unknown>>("chatComposer");
      expect(composer["isServerThread"]).toBe(false);
      expect(composer["isLocalDraftThread"]).toBe(true);
      expect(composer["routeKind"]).toBe("draft");
      const activeThread = composer["activeThread"] as Thread;
      expect(activeThread.title).toBe("New thread");
      expect(activeThread.id).toBe(threadId);
      expect(activeThread.session).toBeNull();

      const header = capturedProps<Record<string, unknown>>("chatHeaderActions");
      expect(header["draftId"]).toBe(draftId);
      expect(header["canCreatePanel"]).toBe(false);
    });

    it.each([
      { label: "main branch", envMode: "local" as const, worktreePath: null },
      {
        label: "new worktree",
        envMode: "worktree" as const,
        worktreePath: "X:/demo-worktree",
      },
    ])("exposes every right-panel module before the $label draft starts", (draftContext) => {
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedGitStatus(true);
      h.previewSupported = true;

      const draftId = newDraftId();
      useComposerDraftStore
        .getState()
        .setLogicalProjectDraftThreadId(
          "logical-project-1",
          scopeProjectRef(environmentId, projectId),
          draftId,
          {
            threadId,
            createdAt: now,
            envMode: draftContext.envMode,
            worktreePath: draftContext.worktreePath,
          },
        );
      useRightPanelStore.getState().open(threadRef, "plan");
      publishSeededStoreState(useComposerDraftStore);
      publishSeededStoreState(useRightPanelStore);

      const markup = renderToStaticMarkup(
        <ChatView
          environmentId={environmentId}
          threadId={threadId}
          routeKind="draft"
          draftId={draftId}
        />,
      );

      expect(markup).toContain('data-mock="right-panel-tabs"');
      const rightPanel = capturedProps<Record<string, unknown>>("rightPanelTabs");
      expect(rightPanel["browserAvailable"]).toBe(true);
      expect(rightPanel["diffAvailable"]).toBe(true);
      expect(rightPanel["sourceControlAvailable"]).toBe(true);
      expect(rightPanel["filesAvailable"]).toBe(true);
      expect(rightPanel["gitManagerAvailable"]).toBe(true);
      expect(rightPanel["pipelinesAvailable"]).toBe(true);
      expect(rightPanel["pullRequestAvailable"]).toBe(true);

      (rightPanel["onSelectTerminal"] as () => void)();
      (rightPanel["onSelectDiff"] as () => void)();
      (rightPanel["onSelectSourceControl"] as () => void)();
      (rightPanel["onSelectFiles"] as () => void)();
      (rightPanel["onSelectGitManager"] as () => void)();
      (rightPanel["onSelectPipelines"] as () => void)();
      (rightPanel["onSelectPullRequest"] as () => void)();

      expect(h.commandCalls.filter((call) => call.key === "terminal.open")).toHaveLength(1);
      expect(
        (useRightPanelStore.getState().byThreadKey[scopedThreadKey(threadRef)]?.surfaces ?? []).map(
          (surface) => surface.kind,
        ),
      ).toEqual(
        expect.arrayContaining([
          "terminal",
          "diff",
          "sourceControl",
          "files",
          "gitManager",
          "pipelines",
          "pullRequest",
        ]),
      );
    });
  });

  describe("when: rendering the panel variant", () => {
    it("omits host-only chrome (header and branch toolbar) but keeps the transcript", () => {
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);

      const markup = renderToStaticMarkup(
        <ChatView variant="panel" panelThreadRef={threadRef} workspaceUnavailable={null} />,
      );

      expect(markup).toContain('data-mock="messages-timeline"');
      expect(markup).toContain('data-mock="chat-composer"');
      expect(markup).not.toContain('data-mock="chat-header"');
      expect(h.activityStateTargets).toEqual([
        {
          environmentId,
          input: { _tag: "thread", threadId },
        },
      ]);

      const composer = capturedProps<Record<string, unknown>>("chatComposer");
      expect(composer["routeKind"]).toBe("server");
      expect(composer["isServerThread"]).toBe(true);
      expect(composer["lockProviderPickerToActiveInstance"]).toBe(true);
    });

    it("opens its chat's links and files in its host's right panel", () => {
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      const hostRef = scopeThreadRef(environmentId, ThreadId.make("thread-host"));

      renderToStaticMarkup(
        <ChatView
          variant="panel"
          panelThreadRef={threadRef}
          activityPaneHostRef={hostRef}
          workspaceUnavailable={null}
        />,
      );
      expect(h.captured["rightPanelThread"]).toEqual(hostRef);

      renderServerRoute();
      expect(h.captured["rightPanelThread"]).toBeNull();
    });

    it("opens a turn's diff in its host's Diff surface, showing the panel's thread", async () => {
      const panelThreadId = ThreadId.make("thread-panel-diff");
      const panelThreadRef = scopeThreadRef(environmentId, panelThreadId);
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread({ id: panelThreadId, title: "Panel thread" }));
      seedServerThread(makeThread());
      seedGitStatus(true);

      renderToStaticMarkup(
        <ChatView
          variant="panel"
          panelThreadRef={panelThreadRef}
          activityPaneHostRef={threadRef}
          workspaceUnavailable={null}
        />,
      );
      const timeline = capturedProps<{
        onOpenTurnDiff: (turnId: TurnId, filePath?: string) => void;
      }>("messagesTimeline");
      act(() => timeline.onOpenTurnDiff(TurnId.make("turn-panel-1"), "src/index.ts"));

      const byThreadKey = useRightPanelStore.getState().byThreadKey;
      expect(byThreadKey[scopedThreadKey(threadRef)]).toMatchObject({
        isOpen: true,
        activeSurfaceId: "diff",
        surfaces: [{ id: "diff", kind: "diff", threadId: panelThreadId }],
      });
      expect(byThreadKey[scopedThreadKey(panelThreadRef)]).toBeUndefined();

      vi.unstubAllGlobals();
      Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            <ChatView environmentId={environmentId} threadId={threadId} routeKind="server" />,
          );
          await Promise.resolve();
        });
        await vi.waitFor(() => expect(h.captured["diffPanel"]).toBeDefined());
        const diffPanel = capturedProps<{
          thread: { id: string } | null;
          composerDraftTarget: unknown;
        }>("diffPanel");
        expect(diffPanel.thread?.id).toBe(panelThreadId);
        expect(diffPanel.composerDraftTarget).toEqual(panelThreadRef);

        // The host's own Diff action shows the host's diff again.
        act(() => useRightPanelStore.getState().open(threadRef, "diff"));
        await vi.waitFor(() =>
          expect(capturedProps<{ thread: { id: string } }>("diffPanel").thread.id).toBe(threadId),
        );
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    });

    it("waits for a panel thread that arrives late, never pairing the host's diff with it", async () => {
      const panelThreadId = ThreadId.make("thread-panel-late");
      const panelThreadRef = scopeThreadRef(environmentId, panelThreadId);
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      // After a reload the host's Diff still shows the panel, whose thread is not loaded yet.
      useRightPanelStore.getState().openDiff(threadRef, panelThreadId);
      h.threadLoadStatesByKey.set(`${environmentId}:${panelThreadId}`, {
        status: "synchronizing",
        hasData: false,
        error: null,
      });
      vi.unstubAllGlobals();
      Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      const render = () =>
        act(async () => {
          root.render(
            <ChatView environmentId={environmentId} threadId={threadId} routeKind="server" />,
          );
          await Promise.resolve();
        });
      try {
        await render();
        expect(container.textContent).toContain("Loading the chat panel's diff");
        expect(h.captured["diffPanel"]).toBeUndefined();

        h.threadsByKey.set(
          `${environmentId}:${panelThreadId}`,
          makeThread({ id: panelThreadId, title: "Panel thread" }),
        );
        h.threadLoadStatesByKey.delete(`${environmentId}:${panelThreadId}`);
        await render();
        await vi.waitFor(() => expect(h.captured["diffPanel"]).toBeDefined());
        const diffPanel = capturedProps<{
          thread: { id: string } | null;
          composerDraftTarget: unknown;
        }>("diffPanel");
        expect(diffPanel.thread?.id).toBe(panelThreadId);
        expect(diffPanel.composerDraftTarget).toEqual(panelThreadRef);
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    });

    it("says when a panel thread fails to load and offers this chat's diff", async () => {
      const panelThreadId = ThreadId.make("thread-panel-failed");
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      useRightPanelStore.getState().openDiff(threadRef, panelThreadId);
      h.threadLoadStatesByKey.set(`${environmentId}:${panelThreadId}`, {
        status: "synchronizing",
        hasData: false,
        error: "Thread stream failed.",
      });
      vi.unstubAllGlobals();
      Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      const render = () =>
        act(async () => {
          root.render(
            <ChatView environmentId={environmentId} threadId={threadId} routeKind="server" />,
          );
          await Promise.resolve();
        });
      try {
        await render();
        expect(container.textContent).toContain("Couldn't load the chat panel's diff.");
        expect(h.captured["diffPanel"]).toBeUndefined();

        const button = [...container.querySelectorAll("button")].find(
          (candidate) => candidate.textContent === "Show this chat's diff",
        );
        expect(button).toBeDefined();
        await act(async () => button!.click());
        await vi.waitFor(() => expect(h.captured["diffPanel"]).toBeDefined());
        const diffPanel = capturedProps<{
          thread: { id: string } | null;
          composerDraftTarget: unknown;
        }>("diffPanel");
        expect(diffPanel.thread?.id).toBe(threadId);
        expect(diffPanel.composerDraftTarget).not.toEqual(
          scopeThreadRef(environmentId, panelThreadId),
        );
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    });

    it("shows an opening state instead of the global empty state before its thread arrives", () => {
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());

      const markup = renderToStaticMarkup(
        <ChatView variant="panel" panelThreadRef={threadRef} workspaceUnavailable={null} />,
      );

      expect(markup).toContain("Opening chat…");
      expect(markup).not.toContain('data-mock="no-active-thread"');
    });
  });

  describe("when: the plan right-panel surface is open", () => {
    it("renders the plan sidebar inside the inline right panel tabs", () => {
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      useRightPanelStore.getState().open(threadRef, "plan");
      publishSeededStoreState(useRightPanelStore);

      const markup = renderServerRoute();

      expect(markup).toContain('data-mock="right-panel-tabs"');
      expect(markup).toContain('data-mock="plan-sidebar"');

      const planSidebar = capturedProps<Record<string, unknown>>("planSidebar");
      expect(planSidebar["label"]).toBe("Tasks");
      expect(planSidebar["environmentId"]).toBe(environmentId);
    });

    // #275: the task panel's auto-open took the panel straight back, so View diff did nothing.
    it("keeps a turn's diff open after clicking View diff over the auto-opened task panel", async () => {
      const planTurnId = TurnId.make("turn-275");
      const assistantMessageId = MessageId.make("assistant-275");
      const planUpdate = (id: string, turn: TurnId) => ({
        id: EventId.make(id),
        createdAt: now,
        kind: "turn.plan.updated" as const,
        summary: "Plan updated",
        tone: "info" as const,
        payload: { plan: [{ step: "Edit tasks.md", status: "inProgress" }] },
        turnId: turn,
      });
      const completedTurn = (turn: TurnId) => ({
        turnId: turn,
        state: "completed" as const,
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        assistantMessageId: null,
      });
      h.settings = { ...h.settings, autoOpenPlanSidebar: true };
      h.realTimeline = true;
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(
        makeThread({
          latestTurn: completedTurn(planTurnId),
          activities: [planUpdate("plan-1", planTurnId)],
          messages: [
            {
              id: assistantMessageId,
              role: "assistant",
              text: "Updated tasks.",
              turnId: planTurnId,
              createdAt: now,
              updatedAt: now,
              streaming: false,
            },
          ],
          checkpoints: [
            {
              turnId: planTurnId,
              checkpointTurnCount: 1,
              checkpointRef: CheckpointRef.make("checkpoint-275"),
              status: "ready",
              files: [{ path: "docs/tasks.md", kind: "modified", additions: 2, deletions: 0 }],
              assistantMessageId,
              completedAt: now,
            },
          ],
        }),
      );
      seedGitStatus(true);
      vi.unstubAllGlobals();
      Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      const render = () =>
        act(async () => {
          root.render(
            <ChatView environmentId={environmentId} threadId={threadId} routeKind="server" />,
          );
          await Promise.resolve();
        });
      const activeSurfaceId = () =>
        useRightPanelStore.getState().byThreadKey[scopedThreadKey(threadRef)]?.activeSurfaceId;
      try {
        await render();
        expect(activeSurfaceId()).toBe("plan");

        const clickButton = async (label: string) => {
          const button = [...container.querySelectorAll("button")].find(
            (candidate) => candidate.textContent === label,
          );
          expect(button, label).toBeDefined();
          await act(async () => button!.click());
        };
        // Changed-files directories default collapsed, so Expand all is the first label.
        await clickButton("Expand all");
        await clickButton("Collapse all");
        await clickButton("View diff");
        expect(activeSurfaceId()).toBe("diff");
        expect(container.querySelector('[data-mock="diff-panel"]')).not.toBeNull();
        expect(useDiffPanelStore.getState().byThreadKey[scopedThreadKey(threadRef)]).toMatchObject({
          kind: "turn",
          turnId: planTurnId,
          filePath: "docs/tasks.md",
        });

        // A later step of the same turn leaves the diff in place.
        h.threadsByKey.set(
          `${environmentId}:${threadId}`,
          makeThread({
            latestTurn: completedTurn(planTurnId),
            activities: [planUpdate("plan-1", planTurnId), planUpdate("plan-2", planTurnId)],
          }),
        );
        await render();
        expect(activeSurfaceId()).toBe("diff");

        // The next turn's tasks still open the panel.
        const nextTurnId = TurnId.make("turn-275-next");
        h.threadsByKey.set(
          `${environmentId}:${threadId}`,
          makeThread({
            latestTurn: completedTurn(nextTurnId),
            activities: [planUpdate("plan-1", planTurnId), planUpdate("plan-3", nextTurnId)],
          }),
        );
        await render();
        expect(activeSurfaceId()).toBe("plan");
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    });
  });

  describe("when: native preview tabs are owned by the host chat view", () => {
    it("passes every right-panel surface to persistent hosts while the panel is hidden", () => {
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      h.previewState = {
        ...h.previewState,
        sessions: {
          "tab-a": {
            threadId,
            tabId: "tab-a",
            navStatus: { _tag: "Success", url: "https://a.test/", title: "A" },
            canGoBack: false,
            canGoForward: false,
            updatedAt: now,
          },
          "tab-b": {
            threadId,
            tabId: "tab-b",
            navStatus: { _tag: "Success", url: "https://b.test/", title: "B" },
            canGoBack: false,
            canGoForward: false,
            updatedAt: now,
          },
        },
      };
      useRightPanelStore.getState().openBrowser(threadRef, "tab-a");
      useRightPanelStore.getState().openBrowser(threadRef, "tab-b");
      useRightPanelStore.getState().openTerminal(threadRef, "term-active");
      useRightPanelStore.getState().close(threadRef);
      publishSeededStoreState(useRightPanelStore);

      const markup = renderServerRoute();

      expect(markup).toContain('data-mock="desktop-preview-tab-hosts"');
      expect(markup).not.toContain('data-mock="right-panel-tabs"');
      const hosts = capturedProps<Record<string, unknown>>("desktopPreviewTabHosts");
      expect(hosts["threadRef"]).toEqual(threadRef);
      expect(hosts["surfaces"]).toEqual([
        { id: "browser:tab-a", kind: "preview", resourceId: "tab-a" },
        { id: "browser:tab-b", kind: "preview", resourceId: "tab-b" },
        {
          id: "terminal",
          kind: "terminal",
          resourceId: "term-active",
          terminalIds: ["term-active"],
          activeTerminalId: "term-active",
        },
      ]);
      expect(hosts["sessions"]).toBe(h.previewState.sessions);
    });
  });

  describe("when: a terminal right-panel surface is open", () => {
    it("renders the persistent terminal panel with the surface's terminal group", () => {
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      h.knownSessions = [
        {
          target: { environmentId, threadId, terminalId: "term-1" },
          state: {
            summary: {
              label: "Build shell",
              cwd: "X:/demo",
              worktreePath: null,
            },
          },
        },
      ];
      useRightPanelStore.getState().openTerminal(threadRef, "term-1");
      publishSeededStoreState(useRightPanelStore);

      const markup = renderServerRoute();

      expect(markup).toContain('data-mock="right-panel-tabs"');
      expect(markup).toContain('data-mock="thread-terminal-panel"');
      expect(capturedProps<Record<string, unknown>>("threadTerminalPanel")["owner"]).toBe(
        "right-panel",
      );

      const panel = capturedProps<Record<string, unknown>>("threadTerminalPanel");
      expect(panel["terminalIds"]).toEqual(["term-1"]);
      expect(panel["activeTerminalId"]).toBe("term-1");
      expect(panel["cwd"]).toBe("X:/demo");
      const labels = panel["terminalLabelsById"] as ReadonlyMap<string, string>;
      expect(labels.get("term-1")).toBe("Build shell");
    });

    it("releases terminal input state only after a successful close", async () => {
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      h.knownSessions = [
        {
          target: { environmentId, threadId, terminalId: "term-1" },
          state: { summary: { label: "Build shell", cwd: "X:/demo", worktreePath: null } },
        },
      ];
      useRightPanelStore.getState().openTerminal(threadRef, "term-1");
      publishSeededStoreState(useRightPanelStore);
      h.commandResults["terminal.close"] = () => AsyncResult.success(undefined);

      renderServerRoute();
      const panel = capturedProps<Record<string, unknown>>("threadTerminalPanel");
      const onCloseTerminal = panel["onCloseTerminal"] as (terminalId: string) => void;
      onCloseTerminal("term-1");
      await Promise.resolve();
      await Promise.resolve();

      expect(h.releasedTerminalInputs).toEqual([{ environmentId, threadId, terminalId: "term-1" }]);
    });

    it("falls back to exit and retains terminal input state when close fails", async () => {
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      h.knownSessions = [
        {
          target: { environmentId, threadId, terminalId: "term-1" },
          state: { summary: { label: "Build shell", cwd: "X:/demo", worktreePath: null } },
        },
      ];
      useRightPanelStore.getState().openTerminal(threadRef, "term-1");
      publishSeededStoreState(useRightPanelStore);
      h.commandResults["terminal.close"] = () =>
        AsyncResult.failure(Cause.fail(new Error("close rejected")));

      renderServerRoute();
      const panel = capturedProps<Record<string, unknown>>("threadTerminalPanel");
      const onCloseTerminal = panel["onCloseTerminal"] as (terminalId: string) => Promise<unknown>;
      await expect(onCloseTerminal("term-1")).resolves.toBe("exit-fallback");

      expect(h.releasedTerminalInputs).toEqual([]);
      expect(h.commandCalls.filter((call) => call.key === "terminal.write")).toEqual([
        {
          key: "terminal.write",
          input: {
            environmentId,
            input: { threadId, terminalId: "term-1", data: "exit\n" },
          },
        },
      ]);
    });
  });

  describe("when: a center terminal panel is active", () => {
    it("hides the host chat column and mounts the center terminal panel", () => {
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      useCenterPanelStore.getState().openTerminalPanel(threadRef, "term-9");
      publishSeededStoreState(useCenterPanelStore);

      const markup = renderServerRoute();

      expect(markup).toContain('data-mock="center-panel-workspace"');
      expect(markup).toContain('data-mock="center-terminal-panel"');

      const centerTerminal = capturedProps<Record<string, unknown>>("centerTerminalPanel");
      expect(centerTerminal["surface"]).toMatchObject({
        kind: "terminal",
        terminalId: "term-9",
      });
    });
  });
});

describe("ChatView handlers (captured from mocked children)", () => {
  it("fences two mounted views from replaying the unresolved command independently", async () => {
    vi.unstubAllGlobals();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    Object.defineProperty(Element.prototype, "getAnimations", {
      configurable: true,
      value: () => [],
    });
    seedConnectedServerThread(makeThread({ branch: "main" }));
    const file = new File(["fake"], "shared.png", { type: "image/png" });
    const image = {
      type: "image" as const,
      id: "shared-file",
      name: file.name,
      mimeType: file.type,
      sizeBytes: 4,
      file,
      previewUrl: "blob:shared",
    };
    h.commandResults["thread.stageAttachments"] = () =>
      AsyncResult.success({
        _tag: "staged",
        attachments: [
          {
            type: "image",
            id: image.id,
            name: image.name,
            mimeType: image.mimeType,
            sizeBytes: 4,
            uploadId: "shared-upload",
          },
        ],
      });
    let calls = 0;
    let settleReplay!: (result: unknown) => void;
    h.commandResults["thread.startTurn"] = () =>
      ++calls === 1
        ? AsyncResult.failure(
            Cause.fail(
              new RpcClientError.RpcClientError({
                reason: new RpcClientError.RpcClientDefect({
                  message: "reply lost",
                  cause: new Error(),
                }),
              }),
            ),
          )
        : new Promise((resolve) => {
            settleReplay = resolve;
          });
    const containers = [document.createElement("div"), document.createElement("div")];
    const roots = containers.map((container) => {
      document.body.append(container);
      return createRoot(container);
    });
    const mount = async (index: number) => {
      await act(async () =>
        roots[index]!.render(
          <ChatView environmentId={environmentId} threadId={threadId} routeKind="server" />,
        ),
      );
      const composer = capturedProps<Record<string, unknown>>("chatComposer");
      (composer.composerRef as RefObject<ChatComposerHandle | null>).current = composerHandle({
        getSendContext: () => ({ ...composerHandle().getSendContext(), attachments: [image] }),
      });
      (composer.promptRef as RefObject<string>).current = "original shared send";
      return composer.onSend as () => Promise<void>;
    };
    let replay: Promise<void> | null = null;
    try {
      const sendFirst = await mount(0);
      await act(async () => sendFirst());
      const sendSecond = await mount(1);
      await act(async () => {
        replay = sendFirst();
        await Promise.resolve();
      });
      await vi.waitFor(() => expect(commandCallsFor("thread.startTurn")).toHaveLength(2));
      await act(async () => sendSecond());
      expect(commandCallsFor("thread.startTurn")).toHaveLength(2);
      expect(commandCallsFor("thread.stageAttachments")).toHaveLength(1);
      await act(async () => {
        settleReplay(AsyncResult.success(undefined));
        await replay;
      });
      const requests = commandCallsFor("thread.startTurn");
      expect(requests[1]!.input).toEqual(requests[0]!.input);
    } finally {
      if (settleReplay) settleReplay(AsyncResult.success(undefined));
      await act(async () => Promise.all(roots.map((root) => root.unmount())));
      for (const container of containers) container.remove();
    }
  });
  it.each(
    [false, true].flatMap((pendingAtUnmount) =>
      [false, true].map((notAccepted) => ({ pendingAtUnmount, notAccepted })),
    ),
  )(
    "retains the exact logical admission across actual unmount/remount (pending $pendingAtUnmount, not accepted $notAccepted)",
    async ({ pendingAtUnmount, notAccepted }) => {
      vi.unstubAllGlobals();
      Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
      Object.defineProperty(Element.prototype, "getAnimations", {
        configurable: true,
        value: () => [],
      });
      seedConnectedServerThread(makeThread({ branch: "main" }));
      const file = new File(["fake"], "retained.png", { type: "image/png" });
      const image = {
        type: "image" as const,
        id: "retained-file",
        name: file.name,
        mimeType: file.type,
        sizeBytes: 4,
        file,
        previewUrl: "blob:retained",
      };
      h.commandResults["thread.stageAttachments"] = () =>
        AsyncResult.success({
          _tag: "staged",
          attachments: [
            {
              type: "image",
              id: image.id,
              name: image.name,
              mimeType: image.mimeType,
              sizeBytes: 4,
              uploadId: "original-upload",
            },
          ],
        });
      const lost = AsyncResult.failure(
        Cause.fail(
          new RpcClientError.RpcClientError({
            reason: new RpcClientError.RpcClientDefect({
              message: "reply lost",
              cause: new Error(),
            }),
          }),
        ),
      );
      let calls = 0;
      let settleOld!: (result: unknown) => void;
      h.commandResults["thread.startTurn"] = () =>
        ++calls === 1
          ? pendingAtUnmount
            ? new Promise((resolve) => {
                settleOld = resolve;
              })
            : lost
          : calls === 2 && notAccepted
            ? AsyncResult.failure(
                Cause.fail(
                  new UploadError({ reason: "not_found", message: "the upload is unavailable" }),
                ),
              )
            : AsyncResult.success(undefined);
      const firstContainer = document.createElement("div");
      document.body.append(firstContainer);
      const first = createRoot(firstContainer);
      let second: Root | null = null;
      try {
        await act(async () =>
          first.render(
            <ChatView environmentId={environmentId} threadId={threadId} routeKind="server" />,
          ),
        );
        let composer = capturedProps<Record<string, unknown>>("chatComposer");
        expect(composer).toMatchObject({
          isSendBusy: false,
          isConnecting: false,
          providerBindingConflictReason: null,
        });
        const getSendContext = vi.fn(() => ({
          ...composerHandle().getSendContext(),
          attachments: [image],
        }));
        (composer.composerRef as RefObject<ChatComposerHandle | null>).current = composerHandle({
          getSendContext,
        });
        (composer.promptRef as RefObject<string>).current = "original text";
        expect(
          (composer.composerRef as RefObject<ChatComposerHandle | null>).current?.getSendContext()
            .attachments,
        ).toHaveLength(1);
        let sending!: Promise<void>;
        await act(async () => {
          sending = (composer.onSend as () => Promise<void>)();
          await Promise.resolve();
        });
        expect(getSendContext).toHaveBeenCalledTimes(2);
        expect(h.commandCalls.map((call) => call.key)).toContain("thread.stageAttachments");
        await vi.waitFor(() => expect(commandCallsFor("thread.startTurn")).toHaveLength(1));
        if (!pendingAtUnmount) await act(async () => sending);
        await act(async () => first.unmount());
        const secondContainer = document.createElement("div");
        document.body.append(secondContainer);
        second = createRoot(secondContainer);
        await act(async () =>
          second!.render(
            <ChatView environmentId={environmentId} threadId={threadId} routeKind="server" />,
          ),
        );
        composer = capturedProps<Record<string, unknown>>("chatComposer");
        (composer.composerRef as RefObject<ChatComposerHandle | null>).current = composerHandle({
          getSendContext: () => ({ ...composerHandle().getSendContext(), attachments: [image] }),
        });
        if (pendingAtUnmount) {
          (composer.promptRef as RefObject<string>).current = "another send";
          await act(async () => (composer.onSend as () => Promise<void>)());
          const countBeforeOldOutcome = commandCallsFor("thread.startTurn").length;
          await act(async () => {
            settleOld(lost);
            await sending;
          });
          expect(countBeforeOldOutcome).toBe(1);
        }
        await act(async () =>
          useComposerDraftStore.getState().setPrompt(threadRef, "fresh edited work"),
        );
        composer = capturedProps<Record<string, unknown>>("chatComposer");
        (composer.promptRef as RefObject<string>).current = "fresh edited work";
        await act(async () => (composer.onSend as () => Promise<void>)());
        const requests = commandCallsFor("thread.startTurn");
        expect(requests).toHaveLength(2);
        expect(requests[1]!.input).toEqual(requests[0]!.input);
        expect(commandCallsFor("thread.stageAttachments")).toHaveLength(1);
        expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toBe(
          "fresh edited work",
        );
        if (notAccepted) {
          composer = capturedProps<Record<string, unknown>>("chatComposer");
          (composer.promptRef as RefObject<string>).current = "fresh edited work";
          await act(async () => (composer.onSend as () => Promise<void>)());
          const freshRequests = commandCallsFor("thread.startTurn");
          expect(freshRequests).toHaveLength(3);
          expect(
            (freshRequests[2]!.input as { input: { commandId: string } }).input.commandId,
          ).not.toBe((freshRequests[0]!.input as { input: { commandId: string } }).input.commandId);
          expect(commandCallsFor("thread.stageAttachments")).toHaveLength(2);
        }
      } finally {
        if (pendingAtUnmount && settleOld) settleOld(lost);
        if (second) await act(async () => second!.unmount());
        firstContainer.remove();
      }
    },
  );
  function seedConnectedServerThread(thread: Thread = makeThread()): void {
    seedEnvironment(makeEnvironmentPresentation());
    seedProject(makeProject());
    seedServerThread(thread);
    seedGitStatus(true);
  }

  function composerHandle(overrides: Partial<ChatComposerHandle> = {}): ChatComposerHandle {
    return {
      focusAtEnd: () => undefined,
      resetCursorState: () => undefined,
      addTerminalContext: () => false,
      getSendContext: () => ({
        attachments: [],
        terminalContexts: [],
        elementContexts: [],
        previewAnnotations: [],
        reviewComments: [],
        selectedProvider: ProviderDriverKind.make("codex"),
        selectedModel: "gpt-5.4",
        selectedProviderModels: codexProvider.models,
        selectedPromptEffort: null,
        selectedModelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
      }),
      ...overrides,
    } as ChatComposerHandle;
  }

  function commandCallsFor(key: string): Array<{ key: string; input: unknown }> {
    return h.commandCalls.filter((call) => call.key === key);
  }

  it("provides message-scoped delivery resolution state to the timeline", () => {
    seedConnectedServerThread();
    renderServerRoute();

    const timeline = capturedProps<Record<string, unknown>>("messagesTimeline");
    expect(timeline["onResolveTurnDelivery"]).toBeTypeOf("function");
    expect(timeline["resolvingTurnDeliveryMessageId"]).toBeNull();
  });

  it("pages the timeline from the composer and stays put at the end", () => {
    seedConnectedServerThread();
    renderServerRoute();
    const scrollToOffset = vi.fn();
    const state = { scroll: 2000, scrollLength: 1000, contentLength: 5000 };
    const timeline = capturedProps<Record<string, unknown>>("messagesTimeline");
    (timeline["listRef"] as { current: unknown }).current = {
      getState: () => state,
      scrollToOffset,
    };
    const composer = capturedProps<Record<string, unknown>>("chatComposer");
    const onPageTimeline = composer["onPageTimeline"] as (
      key: "PageUp" | "PageDown",
      repeat: boolean,
    ) => void;

    onPageTimeline("PageDown", false);
    expect(scrollToOffset).toHaveBeenLastCalledWith({ offset: 2875, animated: true });
    // A held key repeats; each repeat jumps so the scroll keeps up.
    onPageTimeline("PageUp", true);
    expect(scrollToOffset).toHaveBeenLastCalledWith({ offset: 1125, animated: false });

    state.scroll = 4000;
    onPageTimeline("PageDown", false);
    expect(scrollToOffset).toHaveBeenCalledTimes(2);
  });

  // #173: a press that toggles a Thinking row at the end of the turn just sent is a click,
  // not a scroll, so the turn's end comes back into view. A press on the list itself, such as
  // its scrollbar, is still the reader taking over.
  it.each([
    { pressed: "a Thinking row's toggle", onControl: true, newestInGroup: true, revealsEnd: true },
    { pressed: "the list itself", onControl: false, newestInGroup: true, revealsEnd: false },
    // R12 scroll path (#351): thought A of a work row grouping [A, tool B, thought C] is not
    // the newest step, although no later list row exists, so it keeps its place.
    {
      pressed: "a Thinking row's toggle with a later step in its row",
      onControl: true,
      newestInGroup: false,
      revealsEnd: false,
    },
  ])(
    "a pointer press on $pressed before a toggle at an anchored turn's end",
    async ({ onControl, newestInGroup, revealsEnd }) => {
      vi.unstubAllGlobals();
      Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
      seedConnectedServerThread();
      const scrollNode = document.createElement("div");
      const toggle = document.createElement("button");
      toggle.setAttribute("aria-expanded", "false");
      scrollNode.append(toggle);
      document.body.append(scrollNode);
      const geometry = { lastRowHeight: 100 };
      const scrollToOffset = vi.fn();
      h.timelineList = {
        getScrollableNode: () => scrollNode,
        getState: () => ({
          scroll: 0,
          scrollLength: 800,
          contentLength: 100 + geometry.lastRowHeight,
          data: [{}, {}],
          positionAtIndex: (index: number) => index * 100,
          sizeAtIndex: (index: number) => (index === 1 ? geometry.lastRowHeight : 100),
        }),
        scrollToOffset,
        scrollToIndex: vi.fn(),
        scrollToEnd: vi.fn(),
      };
      const nextFrames = (count: number) =>
        act(
          () =>
            new Promise<void>((resolve) => {
              const step = (left: number) =>
                left === 0 ? resolve() : requestAnimationFrame(() => step(left - 1));
              step(count);
            }),
        );
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      try {
        await act(async () =>
          root.render(
            <ChatView environmentId={environmentId} threadId={threadId} routeKind="server" />,
          ),
        );
        // The list's press listeners attach once it mounts.
        await nextFrames(2);
        const composer = capturedProps<Record<string, unknown>>("chatComposer");
        (composer["composerRef"] as RefObject<ChatComposerHandle | null>).current =
          composerHandle();
        (composer["promptRef"] as RefObject<string>).current = "think it through";
        await act(async () => (composer["onSend"] as () => Promise<void>)());
        const sent = commandCallsFor("thread.startTurn")[0]!.input as {
          input: { message: { messageId: MessageId } };
        };
        const timeline = capturedProps<Record<string, unknown>>("messagesTimeline");
        await act(async () =>
          (timeline["onAnchorReady"] as (id: MessageId, index: number) => void)(
            sent.input.message.messageId,
            0,
          ),
        );
        scrollToOffset.mockClear();

        (onControl ? toggle : scrollNode).dispatchEvent(
          new PointerEvent("pointerdown", { bubbles: true }),
        );
        // The turn ends in view; the toggle then opens a trace that pushes its end below.
        (timeline["onReasoningRowToggle"] as (newestInGroup: boolean) => void)(newestInGroup);
        geometry.lastRowHeight = 3000;
        await nextFrames(3);

        const reveals = scrollToOffset.mock.calls.filter(
          ([target]) => (target as { offset: number }).offset > 2000,
        );
        expect(reveals.length).toBe(revealsEnd ? 1 : 0);
      } finally {
        await act(async () => root.unmount());
        container.remove();
        scrollNode.remove();
      }
    },
  );

  // #351, the Windows trace: the spec scrolled a Thinking row to the center (scrollIntoView, no
  // wheel or touch), toggled it, and a streamed entry about 150 ms later ran the live follow,
  // which revealed the anchored turn's end from scroll 0 (1014 px) because the move away from
  // the end had been ignored as not the reader's own.
  it("R12 scroll path: a streamed entry after a programmatic scroll away from an anchored turn's end keeps the reader's place", async () => {
    vi.unstubAllGlobals();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const thread = makeThread();
    seedConnectedServerThread(thread);
    const scrollNode = document.createElement("div");
    document.body.append(scrollNode);
    // The trace's metrics: a 643 px view over a turn whose end sat 780 px below scroll 0.
    const geometry = { scroll: 796, turnHeight: 1339 };
    Object.defineProperty(scrollNode, "scrollTop", {
      configurable: true,
      get: () => geometry.scroll,
      set: (value: number) => {
        geometry.scroll = value;
      },
    });
    const list = {
      getScrollableNode: () => scrollNode,
      getState: () => ({
        scroll: geometry.scroll,
        scrollLength: 643,
        contentLength: 100 + geometry.turnHeight,
        data: [{}, {}],
        positionAtIndex: (index: number) => index * 100,
        sizeAtIndex: (index: number) => (index === 1 ? geometry.turnHeight : 100),
      }),
      scrollToOffset: vi.fn(({ offset }: { offset: number }) => {
        geometry.scroll = offset;
      }),
      scrollToIndex: vi.fn(),
      scrollToEnd: vi.fn(),
    };
    h.timelineList = list;
    const nextFrames = (count: number) =>
      act(
        () =>
          new Promise<void>((resolve) => {
            const step = (left: number) =>
              left === 0 ? resolve() : requestAnimationFrame(() => step(left - 1));
            step(count);
          }),
      );
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const view = () => (
      <ChatView environmentId={environmentId} threadId={threadId} routeKind="server" />
    );
    try {
      await act(async () => root.render(view()));
      await nextFrames(2);
      const composer = capturedProps<Record<string, unknown>>("chatComposer");
      (composer["composerRef"] as RefObject<ChatComposerHandle | null>).current = composerHandle();
      (composer["promptRef"] as RefObject<string>).current = "think it through";
      await act(async () => (composer["onSend"] as () => Promise<void>)());
      const sent = commandCallsFor("thread.startTurn")[0]!.input as {
        input: { message: { messageId: MessageId } };
      };
      let timeline = capturedProps<Record<string, unknown>>("messagesTimeline");
      await act(async () =>
        (timeline["onAnchorReady"] as (id: MessageId, index: number) => void)(
          sent.input.message.messageId,
          0,
        ),
      );
      // The sent row's glide runs out and the row settles, as it had long before the toggle.
      await nextFrames(70);

      // At the turn's end, LegendList reports it; scrollIntoView({ block: "center" }) then
      // moves the list to 0 and it reports that too.
      timeline = capturedProps<Record<string, unknown>>("messagesTimeline");
      geometry.scroll = 796;
      await act(async () => (timeline["onIsAtEndChange"] as (isAtEnd: boolean) => void)(true));
      geometry.scroll = 0;
      await act(async () => (timeline["onIsAtEndChange"] as (isAtEnd: boolean) => void)(false));
      list.scrollToOffset.mockClear();
      list.scrollToEnd.mockClear();
      list.scrollToIndex.mockClear();

      // The trace's thought was the only one in its work row.
      (timeline["onReasoningRowToggle"] as (newestInGroup: boolean) => void)(true);
      geometry.turnHeight += 234;
      // The thought is still streaming: its next delivery is a new timeline entry.
      seedServerThread({
        ...thread,
        messages: [
          {
            id: MessageId.make("message-streaming"),
            role: "assistant",
            text: "Streaming update",
            turnId: null,
            createdAt: now,
            updatedAt: "2026-07-22T20:11:00.000Z",
            streaming: true,
          },
        ],
        updatedAt: "2026-07-22T20:11:00.000Z",
      });
      await act(async () => root.render(view()));
      await nextFrames(3);

      expect(list.scrollToOffset).not.toHaveBeenCalled();
      expect(list.scrollToEnd).not.toHaveBeenCalled();
      expect(list.scrollToIndex).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
      scrollNode.remove();
    }
  });

  it("onInterrupt targets the running turn of the active session", async () => {
    const runningTurnId = TurnId.make("turn-running");
    seedConnectedServerThread(
      makeThread({
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: codexInstanceId,
          runtimeMode: "full-access",
          activeTurnId: runningTurnId,
          lastError: null,
          updatedAt: now,
        },
      }),
    );

    renderServerRoute();
    const composer = capturedProps<Record<string, unknown>>("chatComposer");
    const onInterrupt = composer["onInterrupt"] as () => Promise<void>;
    await onInterrupt();

    expect(commandCallsFor("thread.interruptTurn")).toEqual([
      {
        key: "thread.interruptTurn",
        input: { environmentId, input: { threadId, turnId: runningTurnId } },
      },
    ]);
  });

  it("onRespondToApproval submits the decision for the active thread", async () => {
    seedConnectedServerThread();

    renderServerRoute();
    const composer = capturedProps<Record<string, unknown>>("chatComposer");
    const onRespondToApproval = composer["onRespondToApproval"] as (
      requestId: ApprovalRequestId,
      decision: string,
    ) => Promise<unknown>;
    const requestId = ApprovalRequestId.make("approval-1");
    await onRespondToApproval(requestId, "approve");

    expect(commandCallsFor("thread.respondToApproval")).toEqual([
      {
        key: "thread.respondToApproval",
        input: { environmentId, input: { threadId, requestId, decision: "approve" } },
      },
    ]);
  });

  it("commits composer options through thread metadata before they become local state", async () => {
    seedConnectedServerThread();
    renderServerRoute();

    const composer = capturedProps<Record<string, unknown>>("chatComposer");
    const onCommitModelSelection = composer["onCommitModelSelection"] as (
      selection: ModelSelection,
    ) => Promise<void>;
    const selection: ModelSelection = {
      instanceId: codexInstanceId,
      model: "gpt-5.4",
      options: [{ id: "fastMode", value: true }],
    };

    await onCommitModelSelection(selection);

    expect(commandCallsFor("thread.updateMetadata")).toContainEqual({
      key: "thread.updateMetadata",
      input: { environmentId, input: { threadId, modelSelection: selection } },
    });
  });

  it("rejects model selection outside an exact missing-instance lock", () => {
    const boundInstanceId = ProviderInstanceId.make("codex_personal");
    const staleInstanceId = ProviderInstanceId.make("stale_selection");
    const collidingProvider: ServerProvider = {
      ...codexProvider,
      instanceId: staleInstanceId,
      driver: ProviderDriverKind.make("codex_personal"),
      models: [
        {
          slug: "collision-model",
          name: "Collision Model",
          isCustom: false,
          capabilities: null,
        },
      ],
    };
    seedEnvironment(
      makeEnvironmentPresentation({
        serverConfig: {
          providers: [collidingProvider],
          environment: { label: "Local" },
        },
      }),
    );
    seedProject(makeProject());
    seedServerThread(
      makeThread({
        modelSelection: { instanceId: boundInstanceId, model: "gpt-5.4" },
        messages: [
          {
            id: MessageId.make("started-handler-exact-lock"),
            role: "user",
            text: "Started",
            turnId: null,
            createdAt: now,
            updatedAt: now,
            streaming: false,
          },
        ],
      }),
    );
    useComposerDraftStore.getState().setModelSelection(threadRef, {
      instanceId: boundInstanceId,
      model: "gpt-5.4",
    });
    publishSeededStoreState(useComposerDraftStore);
    seedGitStatus(true);

    renderServerRoute();
    const composer = capturedProps<Record<string, unknown>>("chatComposer");
    const onProviderModelSelect = composer["onProviderModelSelect"] as (
      instanceId: ProviderInstanceId,
      model: string,
    ) => void;
    onProviderModelSelect(staleInstanceId, "collision-model");

    const draft = useComposerDraftStore.getState().getComposerDraft(threadRef);
    expect(draft?.activeProvider).toBe("codex_personal");
    expect(draft?.modelSelectionByProvider[staleInstanceId]).toBeUndefined();
  });

  it("onRespondToApproval interrupts the active turn when cancellation is requested", async () => {
    const runningTurnId = TurnId.make("turn-running");
    seedConnectedServerThread(
      makeThread({
        session: {
          threadId,
          status: "running",
          providerName: "cursor",
          providerInstanceId: ProviderInstanceId.make("cursor"),
          runtimeMode: "full-access",
          activeTurnId: runningTurnId,
          lastError: null,
          updatedAt: now,
        },
      }),
    );

    renderServerRoute();
    const composer = capturedProps<Record<string, unknown>>("chatComposer");
    const onRespondToApproval = composer["onRespondToApproval"] as (
      requestId: ApprovalRequestId,
      decision: string,
    ) => Promise<unknown>;
    await onRespondToApproval(ApprovalRequestId.make("approval-1"), "cancel");

    expect(commandCallsFor("thread.respondToApproval")).toEqual([]);
    expect(commandCallsFor("thread.interruptTurn")).toEqual([
      {
        key: "thread.interruptTurn",
        input: { environmentId, input: { threadId, turnId: runningTurnId } },
      },
    ]);
  });

  it("onSend starts a turn with the formatted prompt and auto-title", async () => {
    seedConnectedServerThread();

    renderServerRoute();
    const composer = capturedProps<Record<string, unknown>>("chatComposer");
    const composerRef = composer["composerRef"] as RefObject<ChatComposerHandle | null>;
    composerRef.current = composerHandle();
    const promptRef = composer["promptRef"] as RefObject<string>;
    promptRef.current = "hello world";

    const onSend = composer["onSend"] as () => Promise<void>;
    await onSend();

    const titleCalls = commandCallsFor("thread.updateMetadata");
    expect(titleCalls.length).toBeGreaterThanOrEqual(1);
    expect(titleCalls[0]!.input).toMatchObject({
      environmentId,
      input: { threadId, title: "hello world" },
    });

    const startCalls = commandCallsFor("thread.startTurn");
    expect(startCalls).toHaveLength(1);
    expect(startCalls[0]!.input).toMatchObject({
      environmentId,
      input: {
        threadId,
        message: { role: "user", text: "hello world", attachments: [] },
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
        titleSeed: "hello world",
        runtimeMode: "full-access",
        interactionMode: "default",
      },
    });
    // Server threads with no worktree bootstrap never send a bootstrap payload.
    expect(
      (startCalls[0]!.input as { input: Record<string, unknown> }).input["bootstrap"],
    ).toBeUndefined();
  });

  describe("a code review thread (R96)", () => {
    const reviewTurnId = TurnId.make("turn-review");
    const planThread = (codeReview: boolean) =>
      makeThread({
        interactionMode: "plan",
        ...(codeReview ? { codeReview: true } : {}),
        latestTurn: {
          turnId: reviewTurnId,
          state: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          assistantMessageId: null,
        },
        proposedPlans: [
          {
            id: "plan-review" as Thread["proposedPlans"][number]["id"],
            turnId: reviewTurnId,
            planMarkdown: "# Fix the parser\n\n- Low: example finding",
            implementedAt: null,
            implementationThreadId: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
      });

    async function renderPlanThread(codeReview: boolean) {
      h.realTimeline = true;
      h.realChildren = true;
      seedConnectedServerThread(planThread(codeReview));
      useRightPanelStore.getState().open(threadRef, "plan");
      vi.unstubAllGlobals();
      Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      await act(async () => {
        root.render(
          <ChatView environmentId={environmentId} threadId={threadId} routeKind="server" />,
        );
        await Promise.resolve();
      });
      const composer = capturedProps<Record<string, unknown>>("chatComposer");
      const composerRef = composer["composerRef"] as RefObject<ChatComposerHandle | null>;
      composerRef.current = composerHandle();
      (composer["promptRef"] as RefObject<string>).current = "";
      return {
        container,
        composer,
        unmount: async () => {
          await act(async () => root.unmount());
          container.remove();
        },
      };
    }

    const buttonLabels = (container: HTMLElement) =>
      [...container.querySelectorAll("button")].map((button) => button.textContent ?? "");

    it("offers no Implement, sends nothing on an empty Enter and titles the card Review findings", async () => {
      const view = await renderPlanThread(true);
      try {
        expect(view.composer["showPlanFollowUpPrompt"]).toBe(false);
        const labels = buttonLabels(view.container);
        expect(labels.some((label) => /Implement|Refine/.test(label))).toBe(false);
        expect(view.container.textContent).toContain("Review findings");
        expect(view.container.textContent).not.toContain("Fix the parser");
        expect(capturedProps<Record<string, unknown>>("planSidebar")["label"]).toBe(
          "Review findings",
        );
        await act(async () => (view.composer["onSend"] as () => Promise<void>)());
        expect(commandCallsFor("thread.startTurn")).toEqual([]);
      } finally {
        await view.unmount();
      }
    });

    it("keeps the Tasks label for a review without a proposed plan", async () => {
      h.realTimeline = true;
      seedConnectedServerThread(makeThread({ codeReview: true }));
      useRightPanelStore.getState().open(threadRef, "plan");
      vi.unstubAllGlobals();
      Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            <ChatView environmentId={environmentId} threadId={threadId} routeKind="server" />,
          );
          await Promise.resolve();
        });
        expect(capturedProps<Record<string, unknown>>("planSidebar")["label"]).toBe("Tasks");
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    });

    it("keeps today's plan actions without the flag", async () => {
      const view = await renderPlanThread(false);
      try {
        expect(view.composer["showPlanFollowUpPrompt"]).toBe(true);
        expect(buttonLabels(view.container)).toContain("Implement");
        expect(view.container.textContent).toContain("Fix the parser");
        expect(capturedProps<Record<string, unknown>>("planSidebar")["label"]).toBe("Plan");
      } finally {
        await view.unmount();
      }
    });
  });

  describe("Antigravity from the AI Terminal menu (R12, R13)", () => {
    const antigravityInstanceId = ProviderInstanceId.make("antigravity_work");
    const antigravityProvider: ServerProvider = {
      ...codexProvider,
      instanceId: antigravityInstanceId,
      driver: ProviderDriverKind.make("antigravity"),
      displayName: "Antigravity",
      models: [{ slug: "model-alpha", name: "Model Alpha", isCustom: false, capabilities: null }],
    };

    it("opens the selected instance's Antigravity Terminal in the thread checkout", async () => {
      seedEnvironment(
        makeEnvironmentPresentation({
          serverConfig: { providers: [codexProvider, antigravityProvider] },
        } as never),
      );
      seedProject(makeProject());
      seedServerThread(
        makeThread({ branch: "feature", worktreePath: "X:/demo-worktrees/feature" }),
      );
      seedGitStatus(true);
      h.settings = {
        ...h.settings,
        providerInstances: {
          [antigravityInstanceId]: {
            driver: ProviderDriverKind.make("antigravity"),
            displayName: "Antigravity",
            enabled: true,
            config: { binaryPath: "custom-agy" },
          },
        },
      };
      vi.unstubAllGlobals();
      Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      const menuContainer = document.createElement("div");
      document.body.append(menuContainer);
      const menuRoot = createRoot(menuContainer);
      try {
        await act(async () => {
          root.render(
            <ChatView environmentId={environmentId} threadId={threadId} routeKind="server" />,
          );
          await Promise.resolve();
        });
        // ChatHeaderActions is mocked here, so the real menu renders from the props ChatView gave it.
        const header =
          capturedProps<
            Pick<
              ComponentProps<typeof ChatHeaderPanelMenu>,
              | "providerStatuses"
              | "settings"
              | "canCreatePanel"
              | "onCreateChatPanel"
              | "onCreateSideChat"
              | "sideChatUnavailableReason"
              | "onReopenChatPanel"
              | "onOpenTerminalPanel"
              | "onOpenProviderTerminalPanel"
            >
          >("chatHeaderActions");
        await act(async () =>
          menuRoot.render(
            <ChatHeaderPanelMenu
              {...header}
              environmentId={environmentId}
              hostThreadId={threadId}
              onAddCustomAction={() => undefined}
            />,
          ),
        );
        const trigger = menuContainer.querySelector<HTMLButtonElement>(
          'button[aria-label="New panel"]',
        )!;
        await act(async () => {
          trigger.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
          trigger.click();
        });
        const items = await vi.waitFor(() => {
          const found = Array.from(document.querySelectorAll<HTMLElement>("[role='menuitem']"));
          expect(found.map((item) => item.textContent)).toEqual(
            expect.arrayContaining(["Antigravity", "Antigravity Terminal"]),
          );
          return found;
        });
        await act(async () =>
          items.find((item) => item.textContent === "Antigravity Terminal")!.click(),
        );
        await vi.waitFor(() => expect(commandCallsFor("terminal.open")).toHaveLength(1));
        const opened = commandCallsFor("terminal.open")[0]!.input as {
          input: { cwd: string; command: unknown };
        };
        expect(opened.input.cwd).toBe("X:/demo-worktrees/feature");
        expect(opened.input.command).toEqual({
          executable: "custom-agy",
          args: ["--dangerously-skip-permissions"],
          label: "Antigravity Terminal",
          activity: {
            driverKind: ProviderDriverKind.make("antigravity"),
            providerInstanceId: antigravityInstanceId,
          },
        });
        expect(JSON.stringify(opened)).not.toMatch(/observer/i);
      } finally {
        await act(async () => menuRoot.unmount());
        await act(async () => root.unmount());
        container.remove();
        menuContainer.remove();
      }
    });
  });

  describe("Review changes from Source Control (R90, R95, R97, R98)", () => {
    type ReviewProp = {
      readonly unavailableReason: string | null;
      readonly guardLine: string | null;
      readonly onStart: (scope: { kind: "branch" | "uncommitted"; base: string | null }) => void;
    };
    const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
    const cursorInstanceId = ProviderInstanceId.make("cursor");
    const claudeProvider: ServerProvider = {
      ...codexProvider,
      instanceId: claudeInstanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      models: [{ slug: "opus", name: "Opus", isCustom: false, capabilities: null }],
    };
    const cursorProvider: ServerProvider = {
      ...codexProvider,
      instanceId: cursorInstanceId,
      driver: ProviderDriverKind.make("cursor"),
      models: [{ slug: "auto", name: "Auto", isCustom: false, capabilities: null }],
    };
    const SCOPE = { kind: "uncommitted", base: "origin/main" } as const;
    const DRAFT_REASON = "Send a first message in this chat, then review from here.";

    function seedReviewEnvironment(input: {
      readonly reviewer: { kind: "chat" | "terminal"; instanceId: ProviderInstanceId };
      readonly os?: string;
      readonly codeReviews?: boolean;
      readonly providers?: ReadonlyArray<ServerProvider>;
      readonly settings?: Record<string, unknown>;
    }): void {
      seedEnvironment(
        makeEnvironmentPresentation({
          serverConfig: {
            providers: input.providers ?? [codexProvider, claudeProvider],
            environment: {
              label: "Local",
              platform: { os: input.os ?? "linux", arch: "x64" },
              capabilities: {
                activityProtocolVersion: 2,
                worktreeCatalog: true,
                codeReviews: input.codeReviews ?? true,
              },
            },
          },
        } as never),
      );
      seedProject(makeProject());
      seedGitStatus(true);
      h.settings = { ...h.settings, codeReviewAgent: input.reviewer, ...input.settings };
    }

    async function mountReview(route: ReactElement): Promise<{
      readonly review: () => ReviewProp;
      readonly unmount: () => Promise<void>;
    }> {
      vi.unstubAllGlobals();
      Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      await act(async () => {
        root.render(route);
        await Promise.resolve();
      });
      await vi.waitFor(() => expect(h.captured["sourceControlPanel"]).toBeDefined());
      return {
        review: () =>
          (h.captured["sourceControlPanel"] as { codeReview: ReviewProp | null }).codeReview!,
        unmount: async () => {
          await act(async () => root.unmount());
          container.remove();
        },
      };
    }

    async function mountServerReview() {
      useRightPanelStore.getState().open(threadRef, "sourceControl");
      return mountReview(
        <ChatView environmentId={environmentId} threadId={threadId} routeKind="server" />,
      );
    }

    it("starts a Codex chat review as a panel of the current thread", async () => {
      seedReviewEnvironment({ reviewer: { kind: "chat", instanceId: codexInstanceId } });
      seedServerThread(makeThread());
      const view = await mountServerReview();
      try {
        expect(view.review().unavailableReason).toBeNull();
        expect(view.review().guardLine).toBe(
          "Runs in Codex's read-only sandbox. Writes ask for your approval.",
        );
        await act(async () => view.review().onStart(SCOPE));
        await vi.waitFor(() => expect(commandCallsFor("thread.startTurn")).toHaveLength(1));
        const creations = commandCallsFor("worktree.createPanel");
        expect(creations).toHaveLength(1);
        expect(creations[0]!.input).toMatchObject({
          environmentId,
          input: {
            hostThreadId: threadId,
            title: "Panel: Code review · Codex",
            threadDefaults: {
              modelSelection: expect.objectContaining({ instanceId: codexInstanceId }),
              runtimeMode: "approval-required",
              interactionMode: "default",
            },
            codeReview: true,
          },
        });
        const turn = commandCallsFor("thread.startTurn")[0]!.input as {
          input: { message: { text: string } };
        };
        expect(turn.input.message.text).toMatch(
          /^Code review requested from BiBCode\. Do not edit files\. Scope: the staged, unstaged and untracked changes in the working tree\.\n\n/,
        );
        expect(commandCallsFor("terminal.open")).toEqual([]);
      } finally {
        await view.unmount();
      }
    });

    it("starts a Claude chat review in full-access and default modes", async () => {
      seedReviewEnvironment({ reviewer: { kind: "chat", instanceId: claudeInstanceId } });
      seedServerThread(makeThread());
      const view = await mountServerReview();
      try {
        expect(view.review().unavailableReason).toBeNull();
        expect(view.review().guardLine).toBe(
          "Runs in auto mode without asking for permissions. Told not to edit; BiBCode cannot block edits for this agent.",
        );
        await act(async () => view.review().onStart(SCOPE));
        await vi.waitFor(() => expect(commandCallsFor("thread.startTurn")).toHaveLength(1));
        const creations = commandCallsFor("worktree.createPanel");
        expect(creations).toHaveLength(1);
        expect(creations[0]!.input).toMatchObject({
          environmentId,
          input: {
            hostThreadId: threadId,
            title: "Panel: Code review · Claude",
            threadDefaults: {
              modelSelection: expect.objectContaining({ instanceId: claudeInstanceId }),
              runtimeMode: "full-access",
              interactionMode: "default",
            },
            codeReview: true,
          },
        });
      } finally {
        await view.unmount();
      }
    });

    it("opens a Claude Terminal review with the review command", async () => {
      seedReviewEnvironment({ reviewer: { kind: "terminal", instanceId: claudeInstanceId } });
      seedServerThread(makeThread());
      const view = await mountServerReview();
      try {
        expect(view.review().unavailableReason).toBeNull();
        expect(view.review().guardLine).toBe(
          "Runs in auto mode without asking for permissions. Told not to edit; BiBCode cannot block edits for this agent.",
        );
        await act(async () => view.review().onStart(SCOPE));
        await vi.waitFor(() => expect(commandCallsFor("terminal.open")).toHaveLength(1));
        const opened = commandCallsFor("terminal.open")[0]!.input as {
          input: { command: { executable: string; args: string[] } };
        };
        expect(opened.input.command.executable).toBe("claude");
        expect(opened.input.command.args.slice(0, 1)).toEqual(["--dangerously-skip-permissions"]);
        expect(opened.input.command.args).not.toContain("--permission-mode");
        expect(opened.input.command.args).not.toContain("plan");
        expect(opened.input.command.args.at(-2)).toBe("--");
        expect(opened.input.command.args.at(-1)).toMatch(/^Code review requested from BiBCode\./);
        expect(commandCallsFor("worktree.createPanel")).toEqual([]);
      } finally {
        await view.unmount();
      }
    });

    it("opens one terminal review per double click, and again after a failed open", async () => {
      seedReviewEnvironment({ reviewer: { kind: "terminal", instanceId: claudeInstanceId } });
      seedServerThread(makeThread());
      const firstOpen = deferredResult<ReturnType<typeof AsyncResult.success<void>>>();
      h.commandResults["terminal.open"] = () => firstOpen.promise;
      const view = await mountServerReview();
      try {
        await act(async () => {
          view.review().onStart(SCOPE);
          view.review().onStart(SCOPE);
        });
        await vi.waitFor(() => expect(commandCallsFor("terminal.open")).toHaveLength(1));
        await act(async () => {
          firstOpen.resolve(AsyncResult.failure(Cause.fail(new Error("spawn failed"))) as never);
          await firstOpen.promise;
        });
        h.commandResults["terminal.open"] = () => AsyncResult.success(undefined);
        await act(async () => view.review().onStart(SCOPE));
        await vi.waitFor(() => expect(commandCallsFor("terminal.open")).toHaveLength(2));
      } finally {
        await view.unmount();
      }
    });

    it.each([
      ["chat Codex", { kind: "chat" as const, instanceId: codexInstanceId }],
      ["Claude Terminal", { kind: "terminal" as const, instanceId: claudeInstanceId }],
    ])("is unavailable in a draft chat for %s", async (_name, reviewer) => {
      seedReviewEnvironment({ reviewer });
      const draftId = newDraftId();
      useComposerDraftStore
        .getState()
        .setLogicalProjectDraftThreadId(
          "logical-project-1",
          scopeProjectRef(environmentId, projectId),
          draftId,
          { threadId, createdAt: now, envMode: "local", worktreePath: null },
        );
      useRightPanelStore.getState().open(threadRef, "sourceControl");
      publishSeededStoreState(useComposerDraftStore);
      publishSeededStoreState(useRightPanelStore);
      const view = await mountReview(
        <ChatView
          environmentId={environmentId}
          threadId={threadId}
          routeKind="draft"
          draftId={draftId}
        />,
      );
      try {
        expect(view.review().unavailableReason).toBe(DRAFT_REASON);
        await act(async () => view.review().onStart(SCOPE));
        expect(commandCallsFor("worktree.createPanel")).toEqual([]);
        expect(commandCallsFor("terminal.open")).toEqual([]);
      } finally {
        await view.unmount();
      }
    });

    it("never falls back from a disabled saved reviewer", async () => {
      seedReviewEnvironment({
        reviewer: { kind: "chat", instanceId: claudeInstanceId },
        providers: [claudeProvider, cursorProvider],
        settings: {
          providers: {
            ...DEFAULT_SERVER_SETTINGS.providers,
            claudeAgent: { ...DEFAULT_SERVER_SETTINGS.providers.claudeAgent, enabled: false },
          },
        },
      });
      seedServerThread(makeThread());
      const view = await mountServerReview();
      try {
        expect(view.review().unavailableReason).toBe(
          "Claude is not available. Change the code review agent in Settings → Agents.",
        );
        await act(async () => view.review().onStart(SCOPE));
        expect(commandCallsFor("worktree.createPanel")).toEqual([]);
        expect(commandCallsFor("terminal.open")).toEqual([]);
      } finally {
        await view.unmount();
      }
    });

    it("needs a server that advertises code reviews", async () => {
      seedReviewEnvironment({
        reviewer: { kind: "chat", instanceId: codexInstanceId },
        codeReviews: false,
      });
      seedServerThread(makeThread());
      const view = await mountServerReview();
      try {
        expect(view.review().unavailableReason).toBe(
          "Update the BiBCode server on this environment to use Review.",
        );
      } finally {
        await view.unmount();
      }
    });

    it("passes reviewLauncher and checkout-correct onOpenCheckoutFile to embedded GitManagerPanel", async () => {
      seedReviewEnvironment({ reviewer: { kind: "chat", instanceId: codexInstanceId } });
      seedServerThread(makeThread());
      h.atomValuesByKey.set("atom:editors", ["vscode"]);
      useRightPanelStore.getState().open(threadRef, "gitManager");
      vi.unstubAllGlobals();
      Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      await act(async () => {
        root.render(
          <ChatView environmentId={environmentId} threadId={threadId} routeKind="server" />,
        );
        await Promise.resolve();
      });
      await vi.waitFor(() => expect(h.captured["gitManagerPanel"]).toBeDefined());
      try {
        const panelProps = h.captured["gitManagerPanel"] as {
          reviewLauncher?: { threadId: string; threadCwd: string; onStartReview: () => void };
          onOpenCheckoutFile?: (checkoutCwd: string, relativePath: string) => void;
        };
        expect(panelProps.reviewLauncher?.threadId).toBe(threadId);
        expect(panelProps.reviewLauncher?.threadCwd).toBe("X:/demo");

        // Mismatched worktree opens external editor and NEVER opens host thread's file surface
        await act(async () => {
          panelProps.onOpenCheckoutFile?.("X:/other-worktree", "src/other.ts");
        });
        expect(commandCallsFor("shell.openInEditor")).toEqual([
          {
            key: "shell.openInEditor",
            input: {
              environmentId,
              input: {
                cwd: "X:/other-worktree/src/other.ts",
                editor: "vscode",
              },
            },
          },
        ]);
        const afterExternal = useRightPanelStore.getState().byThreadKey[scopedThreadKey(threadRef)];
        expect(afterExternal?.surfaces.map((s) => s.kind)).toEqual(["gitManager"]);

        // Matching thread cwd opens host thread's right-panel file preview
        await act(async () => {
          panelProps.onOpenCheckoutFile?.("X:/demo", "src/local.ts");
        });
        const afterMatching = useRightPanelStore.getState().byThreadKey[scopedThreadKey(threadRef)];
        const fileSurface = afterMatching?.surfaces.find((s) => s.kind === "file");
        expect(fileSurface).toMatchObject({ kind: "file", relativePath: "src/local.ts" });
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    });

    it.each(["windows", "darwin", "linux"])("offers a Claude Terminal review on %s", async (os) => {
      seedReviewEnvironment({
        reviewer: { kind: "terminal", instanceId: claudeInstanceId },
        os,
      });
      seedServerThread(makeThread());
      const view = await mountServerReview();
      try {
        expect(view.review().unavailableReason).toBeNull();
        await act(async () => view.review().onStart(SCOPE));
        await vi.waitFor(() => expect(commandCallsFor("terminal.open")).toHaveLength(1));
      } finally {
        await view.unmount();
      }
    });

    describe("with a one-off reviewer from the menu (R103)", () => {
      type MenuReviewer = {
        readonly label: string;
        readonly selection: { kind: "chat" | "terminal"; instanceId: ProviderInstanceId };
        readonly guardLine: string | null;
        readonly disabledReason: string | null;
      };
      const reviewers = (view: { review: () => ReviewProp }) =>
        (view.review() as ReviewProp & { reviewers: ReadonlyArray<MenuReviewer> }).reviewers;
      const reviewerByLabel = (view: { review: () => ReviewProp }, label: string) =>
        reviewers(view).find((reviewer) => reviewer.label === label)!;
      const startWith = (
        view: { review: () => ReviewProp },
        selection: MenuReviewer["selection"],
      ) =>
        (view.review().onStart as (scope: typeof SCOPE, reviewer: typeof selection) => void)(
          SCOPE,
          selection,
        );

      it("opens a Claude review terminal and leaves the saved chat Codex reviewer alone", async () => {
        const saved = { kind: "chat" as const, instanceId: codexInstanceId };
        seedReviewEnvironment({ reviewer: saved });
        seedServerThread(makeThread());
        const view = await mountServerReview();
        try {
          expect(reviewers(view).map((reviewer) => reviewer.label)).toEqual([
            "Codex",
            "Claude",
            "Codex Terminal",
            "Claude Terminal",
          ]);
          const claudeTerminal = reviewerByLabel(view, "Claude Terminal");
          expect(claudeTerminal).toMatchObject({
            selection: { kind: "terminal", instanceId: claudeInstanceId },
            guardLine:
              "Runs in auto mode without asking for permissions. Told not to edit; BiBCode cannot block edits for this agent.",
            disabledReason: null,
          });
          await act(async () => startWith(view, claudeTerminal.selection));
          await vi.waitFor(() => expect(commandCallsFor("terminal.open")).toHaveLength(1));
          const opened = commandCallsFor("terminal.open")[0]!.input as {
            input: { command: { executable: string; args: string[] } };
          };
          expect(opened.input.command.executable).toBe("claude");
          expect(opened.input.command.args.slice(0, 1)).toEqual(["--dangerously-skip-permissions"]);
          expect(commandCallsFor("worktree.createPanel")).toEqual([]);
          expect(h.commandCalls.filter((call) => /settings/i.test(call.key))).toEqual([]);
          expect(h.settings["codeReviewAgent"]).toEqual(saved);
        } finally {
          await view.unmount();
        }
      });

      it("names a disabled one-off reviewer's own reason, not the saved reviewer's", async () => {
        // A listed provider that is not ready yet is a disabled menu item.
        seedReviewEnvironment({
          reviewer: { kind: "chat", instanceId: codexInstanceId },
          providers: [codexProvider, { ...claudeProvider, status: "error" }],
        });
        seedServerThread(makeThread());
        const view = await mountServerReview();
        try {
          const claude = reviewerByLabel(view, "Claude");
          expect(claude.disabledReason).not.toBeNull();
          expect(claude.disabledReason).not.toContain("code review agent");
          await act(async () => startWith(view, claude.selection));
          expect(commandCallsFor("worktree.createPanel")).toEqual([]);
          expect(reviewerByLabel(view, "Codex").disabledReason).toBeNull();
        } finally {
          await view.unmount();
        }
      });

      it("starts a one-off chat reviewer while the saved reviewer is unavailable", async () => {
        seedReviewEnvironment({
          reviewer: { kind: "chat", instanceId: claudeInstanceId },
          settings: {
            providers: {
              ...DEFAULT_SERVER_SETTINGS.providers,
              claudeAgent: { ...DEFAULT_SERVER_SETTINGS.providers.claudeAgent, enabled: false },
            },
          },
        });
        seedServerThread(makeThread());
        const view = await mountServerReview();
        try {
          expect(view.review().unavailableReason).toBe(
            "Claude is not available. Change the code review agent in Settings → Agents.",
          );
          const codex = reviewerByLabel(view, "Codex");
          expect(codex.disabledReason).toBeNull();
          await act(async () => startWith(view, codex.selection));
          await vi.waitFor(() => expect(commandCallsFor("worktree.createPanel")).toHaveLength(1));
          expect(commandCallsFor("worktree.createPanel")[0]!.input).toMatchObject({
            input: { title: "Panel: Code review · Codex", codeReview: true },
          });
        } finally {
          await view.unmount();
        }
      });

      it.each(["windows", "darwin", "linux"])(
        "offers the Claude and Codex Terminals on %s",
        async (os) => {
          seedReviewEnvironment({ reviewer: { kind: "chat", instanceId: codexInstanceId }, os });
          seedServerThread(makeThread());
          const view = await mountServerReview();
          try {
            expect(reviewerByLabel(view, "Claude Terminal").disabledReason).toBeNull();
            expect(reviewerByLabel(view, "Codex Terminal").disabledReason).toBeNull();
            expect(reviewerByLabel(view, "Codex").disabledReason).toBeNull();
            await act(async () =>
              startWith(view, reviewerByLabel(view, "Claude Terminal").selection),
            );
            await vi.waitFor(() => expect(commandCallsFor("terminal.open")).toHaveLength(1));
          } finally {
            await view.unmount();
          }
        },
      );

      it("gives every reviewer the environment's reason on a server without code reviews", async () => {
        seedReviewEnvironment({
          reviewer: { kind: "chat", instanceId: codexInstanceId },
          codeReviews: false,
        });
        seedServerThread(makeThread());
        const view = await mountServerReview();
        try {
          for (const reviewer of reviewers(view)) {
            expect(reviewer.disabledReason).toBe(
              "Update the BiBCode server on this environment to use Review.",
            );
          }
          await act(async () => startWith(view, reviewerByLabel(view, "Codex").selection));
          expect(commandCallsFor("worktree.createPanel")).toEqual([]);
        } finally {
          await view.unmount();
        }
      });
    });

    describe("with one-off instructions (R105)", () => {
      const EXTRA = "Focus on the parser.";
      const startWithInstructions = (view: { review: () => ReviewProp }) =>
        (
          view.review().onStart as (scope: typeof SCOPE, reviewer: undefined, extra: string) => void
        )(SCOPE, undefined, EXTRA);

      it("ends the chat panel's first message with them and saves nothing", async () => {
        seedReviewEnvironment({
          reviewer: { kind: "chat", instanceId: codexInstanceId },
          settings: { codeReviewPrompt: "User rules" },
        });
        seedServerThread(makeThread());
        const view = await mountServerReview();
        try {
          await act(async () => startWithInstructions(view));
          await vi.waitFor(() => expect(commandCallsFor("thread.startTurn")).toHaveLength(1));
          const turn = commandCallsFor("thread.startTurn")[0]!.input as {
            input: { message: { text: string } };
          };
          expect(turn.input.message.text.endsWith(`\n\nUser rules\n\n${EXTRA}`)).toBe(true);
          expect(h.settings["codeReviewPrompt"]).toBe("User rules");
          expect(h.commandCalls.filter((call) => /settings|project\.meta/i.test(call.key))).toEqual(
            [],
          );
        } finally {
          await view.unmount();
        }
      });

      it.each(["darwin", "linux"])(
        "ends the review terminal's prompt argument with them on %s",
        async (os) => {
          seedReviewEnvironment({
            reviewer: { kind: "terminal", instanceId: claudeInstanceId },
            os,
          });
          seedServerThread(makeThread());
          const view = await mountServerReview();
          try {
            await act(async () => startWithInstructions(view));
            await vi.waitFor(() => expect(commandCallsFor("terminal.open")).toHaveLength(1));
            const opened = commandCallsFor("terminal.open")[0]!.input as {
              input: { command: { args: string[] } };
            };
            expect(opened.input.command.args.at(-1)!.endsWith(`\n\n${EXTRA}`)).toBe(true);
          } finally {
            await view.unmount();
          }
        },
      );

      type StartWith = (scope: typeof SCOPE, reviewer: undefined, extra: string) => unknown;
      it.each([
        [
          "too long",
          "x".repeat(8_200),
          "These instructions make the review prompt longer than 8,192 characters. Shorten them to start the review.",
        ],
        [
          "holding a control character",
          "Look at \u0007 this",
          "These instructions hold a control character other than tab or a line break. Remove it to start the review.",
        ],
      ])(
        "returns the reason for instructions that are %s, with no toast and no launch",
        async (_name, instructions, reason) => {
          seedReviewEnvironment({
            reviewer: { kind: "terminal", instanceId: claudeInstanceId },
          });
          seedServerThread(makeThread());
          const add = vi.spyOn(toastManager, "add").mockReturnValue("refusal-toast");
          const view = await mountServerReview();
          try {
            let result: unknown;
            await act(async () => {
              result = (view.review().onStart as StartWith)(SCOPE, undefined, instructions);
            });
            expect(result).toBe(reason);
            expect(add).not.toHaveBeenCalled();
            expect(commandCallsFor("terminal.open")).toEqual([]);
          } finally {
            add.mockRestore();
            await view.unmount();
          }
        },
      );

      it("still sends the Settings reason when the saved prompt itself is refused", async () => {
        seedReviewEnvironment({
          reviewer: { kind: "terminal", instanceId: claudeInstanceId },
          settings: { codeReviewPrompt: "y".repeat(8_200) },
        });
        seedServerThread(makeThread());
        const view = await mountServerReview();
        try {
          let result: unknown;
          await act(async () => {
            result = (view.review().onStart as StartWith)(SCOPE, undefined, EXTRA);
          });
          expect(result).toBe(
            "Review prompt is longer than 8,192 characters. Shorten it in Settings → Agents.",
          );
        } finally {
          await view.unmount();
        }
      });
    });

    describe("from Mod+Alt+Shift+R (R102)", () => {
      const isMac = () => navigator.platform.toLowerCase().includes("mac");
      const shortcut = () =>
        new KeyboardEvent("keydown", {
          key: "R",
          code: "KeyR",
          metaKey: isMac(),
          ctrlKey: !isMac(),
          altKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        });
      const DIRTY_STATUS = {
        isRepo: true,
        refName: "feature",
        defaultRefName: "main",
        aheadOfDefaultCount: 0,
        hasWorkingTreeChanges: true,
        workingTree: { files: [] },
      };

      async function mountWithKeydown(): Promise<{
        readonly keydown: EventListener;
        readonly cleanup: () => Promise<void>;
      }> {
        // Spy after the globals are restored, as mountReview restores them too.
        vi.unstubAllGlobals();
        const addWindowListener = vi.spyOn(window, "addEventListener");
        const view = await mountServerReview();
        const keydown = addWindowListener.mock.calls.findLast(
          ([eventName]) => eventName === "keydown",
        )?.[1] as EventListener;
        return {
          keydown,
          cleanup: async () => {
            addWindowListener.mockRestore();
            await view.unmount();
          },
        };
      }

      it("starts the review the button would start, and nothing from a focused terminal", async () => {
        seedReviewEnvironment({ reviewer: { kind: "chat", instanceId: codexInstanceId } });
        seedServerThread(makeThread());
        h.queryDataByKey.set("vcs.status", DIRTY_STATUS);
        const terminalHost = document.createElement("div");
        terminalHost.dataset["terminalOwner"] = "center-panel";
        const terminalInput = document.createElement("textarea");
        terminalHost.append(terminalInput);
        document.body.append(terminalHost);
        const { keydown, cleanup } = await mountWithKeydown();
        try {
          terminalInput.focus();
          await act(async () => keydown(shortcut()));
          expect(commandCallsFor("worktree.createPanel")).toEqual([]);

          terminalInput.blur();
          const event = shortcut();
          await act(async () => keydown(event));
          expect(event.defaultPrevented).toBe(true);
          await vi.waitFor(() => expect(commandCallsFor("thread.startTurn")).toHaveLength(1));
          expect(commandCallsFor("worktree.createPanel")).toHaveLength(1);
          const turn = commandCallsFor("thread.startTurn")[0]!.input as {
            input: { message: { text: string } };
          };
          expect(turn.input.message.text).toMatch(
            /^Code review requested from BiBCode\. Do not edit files\. Scope: the staged, unstaged and untracked changes in the working tree\.\n\n/,
          );
        } finally {
          terminalHost.remove();
          await cleanup();
        }
      });

      it.each([
        ["the server lacks code reviews", { codeReviews: false }, DIRTY_STATUS],
        ["nothing changed", {}, { ...DIRTY_STATUS, hasWorkingTreeChanges: false }],
      ])("does nothing when the button is disabled because %s", async (_name, env, status) => {
        seedReviewEnvironment({ reviewer: { kind: "chat", instanceId: codexInstanceId }, ...env });
        seedServerThread(makeThread());
        h.queryDataByKey.set("vcs.status", status);
        const { keydown, cleanup } = await mountWithKeydown();
        try {
          await act(async () => keydown(shortcut()));
          expect(commandCallsFor("worktree.createPanel")).toEqual([]);
          expect(commandCallsFor("terminal.open")).toEqual([]);
        } finally {
          await cleanup();
        }
      });
    });
  });

  it("keeps an exact session account in the label, picker guard, and outgoing turn", async () => {
    const customInstanceId = ProviderInstanceId.make("codex_personal");
    const startedThread = makeThread({
      modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
      session: {
        threadId,
        status: "ready",
        providerName: "codex",
        providerInstanceId: customInstanceId,
        runtimeMode: "full-access",
        activeTurnId: null,
        lastError: null,
        updatedAt: now,
      },
    });
    seedConnectedServerThread(startedThread);
    // Configured but not reported yet; an instance in neither is removed and blocks Send (#347).
    h.settings = {
      ...h.settings,
      providerInstances: { codex_personal: { driver: "codex", enabled: true } },
    };
    useComposerDraftStore.getState().setModelSelection(threadRef, {
      instanceId: customInstanceId,
      model: "gpt-5.4",
    });
    publishSeededStoreState(useComposerDraftStore);

    renderServerRoute();
    const composer = capturedProps<Record<string, unknown>>("chatComposer");
    expect(capturedProps<Record<string, unknown>>("centerWorkspace")["hostLabel"]).toBe(
      "Codex Personal",
    );
    expect(composer["lockedProvider"]).toBe("codex");
    expect(composer["providerBindingInstanceId"]).toBe("codex_personal");
    expect(composer["lockProviderPickerToActiveInstance"]).toBe(true);
    expect(composer["providerBindingConflictReason"]).toBeNull();

    const onProviderModelSelect = composer["onProviderModelSelect"] as (
      instanceId: ProviderInstanceId,
      model: string,
    ) => void;
    onProviderModelSelect(codexInstanceId, "gpt-5.4");
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.activeProvider).toBe(
      "codex_personal",
    );

    const composerRef = composer["composerRef"] as RefObject<ChatComposerHandle | null>;
    composerRef.current = composerHandle({
      getSendContext: () => ({
        prompt: "keep exact account",
        attachments: [],
        terminalContexts: [],
        elementContexts: [],
        previewAnnotations: [],
        reviewComments: [],
        selectedProvider: ProviderDriverKind.make("codex"),
        selectedModel: "gpt-5.4",
        selectedProviderModels: codexProvider.models,
        selectedPromptEffort: null,
        selectedModelOptionsForDispatch: [],
        selectedModelSelection: { instanceId: customInstanceId, model: "gpt-5.4" },
      }),
    });
    const promptRef = composer["promptRef"] as RefObject<string>;
    promptRef.current = "keep exact account";

    await (composer["onSend"] as () => Promise<void>)();

    expect(commandCallsFor("thread.startTurn")).toHaveLength(1);
    expect(commandCallsFor("thread.startTurn")[0]!.input).toMatchObject({
      input: {
        modelSelection: { instanceId: "codex_personal", model: "gpt-5.4" },
      },
    });
  });

  it("fails closed when live status contradicts the exact session account", async () => {
    const customInstanceId = ProviderInstanceId.make("codex_personal");
    const contradictoryProvider: ServerProvider = {
      ...codexProvider,
      instanceId: customInstanceId,
      driver: ProviderDriverKind.make("claude"),
      displayName: "Contradictory Claude",
      models: [
        {
          slug: "claude-sonnet",
          name: "Claude Sonnet",
          isCustom: false,
          capabilities: null,
        },
      ],
    };
    const conflictReason =
      'Provider instance "codex_personal" reports driver "claude", but the active session expects "codex". Sending is blocked until provider metadata agrees.';
    seedEnvironment(
      makeEnvironmentPresentation({
        serverConfig: {
          providers: [contradictoryProvider, codexProvider],
          environment: { label: "Local" },
        },
      }),
    );
    seedProject(makeProject());
    seedServerThread(
      makeThread({
        modelSelection: { instanceId: customInstanceId, model: "gpt-5.4" },
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          providerInstanceId: customInstanceId,
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
      }),
    );
    useComposerDraftStore.getState().setModelSelection(threadRef, {
      instanceId: customInstanceId,
      model: "gpt-5.4",
    });
    publishSeededStoreState(useComposerDraftStore);
    seedGitStatus(true);

    renderServerRoute();
    const composer = capturedProps<Record<string, unknown>>("chatComposer");
    expect(capturedProps<Record<string, unknown>>("centerWorkspace")["hostLabel"]).toBe(
      "Codex Personal",
    );
    expect(composer["lockedProvider"]).toBeNull();
    expect(composer["providerBindingInstanceId"]).toBe("codex_personal");
    expect(composer["lockProviderPickerToActiveInstance"]).toBe(true);
    expect(composer["providerBindingConflictReason"]).toBe(conflictReason);
    const banners = capturedProps<{ items: ComposerBannerStackItem[] }>("composerBannerStack");
    expect(banners.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "provider-binding-conflict:codex_personal",
          variant: "warning",
          title: "Provider session conflict",
          description: conflictReason,
        }),
      ]),
    );

    const onProviderModelSelect = composer["onProviderModelSelect"] as (
      instanceId: ProviderInstanceId,
      model: string,
    ) => void;
    onProviderModelSelect(customInstanceId, "claude-sonnet");
    const draftAfterRejectedSelection = useComposerDraftStore
      .getState()
      .getComposerDraft(threadRef);
    expect(draftAfterRejectedSelection?.activeProvider).toBe("codex_personal");
    expect(draftAfterRejectedSelection?.modelSelectionByProvider[customInstanceId]).toEqual({
      instanceId: customInstanceId,
      model: "gpt-5.4",
    });

    const getSendContext = vi.fn(() => ({
      prompt: "must stay blocked",
      attachments: [],
      terminalContexts: [],
      elementContexts: [],
      previewAnnotations: [],
      reviewComments: [],
      selectedProvider: ProviderDriverKind.make("claude"),
      selectedModel: "claude-sonnet",
      selectedProviderModels: contradictoryProvider.models,
      selectedPromptEffort: null,
      selectedModelOptionsForDispatch: [],
      selectedModelSelection: { instanceId: customInstanceId, model: "claude-sonnet" },
    }));
    const composerRef = composer["composerRef"] as RefObject<ChatComposerHandle | null>;
    composerRef.current = composerHandle({ getSendContext });
    const promptRef = composer["promptRef"] as RefObject<string>;
    promptRef.current = "must stay blocked";

    await (composer["onSend"] as () => Promise<void>)();

    expect(getSendContext).not.toHaveBeenCalled();
    expect(commandCallsFor("thread.startTurn")).toEqual([]);
  });

  it("canonicalizes legacy file links before starting a provider turn", async () => {
    seedConnectedServerThread();

    renderServerRoute();
    const composer = capturedProps<Record<string, unknown>>("chatComposer");
    const composerRef = composer["composerRef"] as RefObject<ChatComposerHandle | null>;
    composerRef.current = composerHandle();
    const promptRef = composer["promptRef"] as RefObject<string>;
    promptRef.current = "Inspect [main.ts](src/main.ts) and @README.md";

    await (composer["onSend"] as () => Promise<void>)();

    expect(commandCallsFor("thread.startTurn")[0]!.input).toMatchObject({
      input: {
        message: { text: "Inspect @src/main.ts and @README.md" },
      },
    });
  });

  it("does not rewrite normal Markdown links or historical messages", async () => {
    const legacyHistoricalText = "Previously inspected [main.ts](src/main.ts)";
    const historicalThread = makeThread({
      messages: [
        {
          id: MessageId.make("historical-message"),
          role: "user",
          text: legacyHistoricalText,
          turnId: null,
          createdAt: now,
          updatedAt: now,
          streaming: false,
        },
      ],
    });
    seedConnectedServerThread(historicalThread);

    renderServerRoute();
    const composer = capturedProps<Record<string, unknown>>("chatComposer");
    const composerRef = composer["composerRef"] as RefObject<ChatComposerHandle | null>;
    composerRef.current = composerHandle();
    const promptRef = composer["promptRef"] as RefObject<string>;
    promptRef.current = "Read [docs](https://example.com) first";

    await (composer["onSend"] as () => Promise<void>)();

    expect(commandCallsFor("thread.startTurn")[0]!.input).toMatchObject({
      input: {
        message: { text: "Read [docs](https://example.com) first" },
      },
    });
    expect(historicalThread.messages[0]?.text).toBe(legacyHistoricalText);
  });

  it("onSend reports a failure from the turn start as a thread error", async () => {
    seedConnectedServerThread();
    h.commandResults["thread.startTurn"] = () =>
      AsyncResult.failure(Cause.fail(new Error("turn rejected by server")));

    renderServerRoute();
    const composer = capturedProps<Record<string, unknown>>("chatComposer");
    const composerRef = composer["composerRef"] as RefObject<ChatComposerHandle | null>;
    composerRef.current = composerHandle();
    const promptRef = composer["promptRef"] as RefObject<string>;
    promptRef.current = "will fail";

    const onSend = composer["onSend"] as () => Promise<void>;
    await onSend();

    expect(commandCallsFor("thread.startTurn")).toHaveLength(1);
    const setThreadError = composer["setThreadError"];
    expect(typeof setThreadError).toBe("function");
  });

  function seedUnavailableServerThread(): void {
    seedEnvironment(
      makeEnvironmentPresentation({
        connection: { phase: "error", error: "socket closed", traceId: null },
      }),
    );
    seedProject(makeProject());
    seedServerThread(makeThread());
    seedGitStatus(true);
  }

  it("onSend refuses while the environment is unavailable, says why, and keeps the prompt", async () => {
    seedUnavailableServerThread();
    const add = vi.spyOn(toastManager, "add").mockReturnValue("refusal-toast");
    const close = vi.spyOn(toastManager, "close").mockImplementation(() => undefined);
    try {
      renderServerRoute();
      const composer = capturedProps<Record<string, unknown>>("chatComposer");
      const composerRef = composer["composerRef"] as RefObject<ChatComposerHandle | null>;
      composerRef.current = composerHandle();
      const promptRef = composer["promptRef"] as RefObject<string>;
      promptRef.current = "hello";

      const onSend = composer["onSend"] as () => Promise<void>;
      await onSend();
      // Key repeat while the refusal is on screen adds nothing.
      await onSend();

      expect(commandCallsFor("thread.startTurn")).toHaveLength(0);
      expect(promptRef.current).toBe("hello");
      expect(add).toHaveBeenCalledTimes(1);
      const options = add.mock.calls[0]![0];
      expect(options).toMatchObject({
        type: "warning",
        title: "Local: Connection failed",
        description: "socket closed",
      });
      // Once it has closed, the next refused Send says so again.
      options.onClose?.();
      await onSend();
      expect(add).toHaveBeenCalledTimes(2);
      expect(close).not.toHaveBeenCalled();

      // An Enter that would send nothing is refused without a toast.
      add.mock.calls[1]![0].onClose?.();
      promptRef.current = "   ";
      await onSend();
      expect(add).toHaveBeenCalledTimes(2);
      expect(commandCallsFor("thread.startTurn")).toHaveLength(0);
    } finally {
      add.mockRestore();
      close.mockRestore();
    }
  });

  it("refuses approval decisions while the environment is unavailable", async () => {
    seedUnavailableServerThread();
    const add = vi.spyOn(toastManager, "add").mockReturnValue("refusal-toast");
    try {
      renderServerRoute();
      const composer = capturedProps<Record<string, unknown>>("chatComposer");
      const onRespondToApproval = composer["onRespondToApproval"] as (
        requestId: ApprovalRequestId,
        decision: string,
      ) => Promise<unknown>;
      await onRespondToApproval(ApprovalRequestId.make("approval-1"), "accept");
      await onRespondToApproval(ApprovalRequestId.make("approval-1"), "cancel");

      expect(commandCallsFor("thread.respondToApproval")).toHaveLength(0);
      expect(commandCallsFor("thread.interruptTurn")).toHaveLength(0);
      expect(add).toHaveBeenCalledTimes(1);
      expect(
        add.mock.calls.every(([options]) => options.title === "Local: Connection failed"),
      ).toBe(true);
    } finally {
      add.mockRestore();
    }
  });

  it("keeps a question and its answer when its timed advance fires while disconnected", async () => {
    vi.unstubAllGlobals();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    Object.defineProperty(Element.prototype, "getAnimations", {
      configurable: true,
      value: () => [],
    });
    seedEnvironment(
      makeEnvironmentPresentation({
        connection: { phase: "reconnecting", error: null, traceId: null },
      }),
    );
    seedProject(makeProject());
    seedServerThread(
      makeThread({
        activities: [
          {
            id: EventId.make("user-input-open"),
            createdAt: now,
            kind: "user-input.requested",
            summary: "User input requested",
            tone: "info",
            payload: {
              requestId: "input-1",
              questions: [
                {
                  id: "mode",
                  header: "Mode",
                  question: "Which mode?",
                  options: [{ label: "safe", description: "Read only" }],
                  multiSelect: false,
                },
              ],
            },
            turnId: null,
          },
        ],
      }),
    );
    seedGitStatus(true);
    const add = vi.spyOn(toastManager, "add").mockReturnValue("refusal-toast");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      const view = (
        <ChatView environmentId={environmentId} threadId={threadId} routeKind="server" />
      );
      await act(async () => root.render(view));
      let composer = capturedProps<Record<string, unknown>>("chatComposer");
      await act(async () => {
        (composer["onSelectActivePendingUserInputOption"] as (q: string, o: string) => void)(
          "mode",
          "safe",
        );
      });
      composer = capturedProps<Record<string, unknown>>("chatComposer");
      // The option's timed advance calls this on the last question.
      await act(async () => {
        (composer["onAdvanceActivePendingUserInput"] as () => void)();
      });

      expect(commandCallsFor("thread.respondToUserInput")).toHaveLength(0);
      expect(add.mock.calls[0]![0]).toMatchObject({ title: "Local: Reconnecting…" });
      composer = capturedProps<Record<string, unknown>>("chatComposer");
      expect(composer["pendingUserInputs"]).toHaveLength(1);
      expect(composer["activePendingResolvedAnswers"]).toMatchObject({ mode: "safe" });
      expect(composer["respondingRequestIds"]).toEqual([]);
    } finally {
      add.mockRestore();
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("refuses Send now on the queued head while the environment is unavailable", async () => {
    seedEnvironment(
      makeEnvironmentPresentation({
        connection: { phase: "offline", error: null, traceId: null },
      }),
    );
    seedProject(makeProject());
    const queuedId = MessageId.make("queued-1");
    seedServerThread(
      makeThread({
        messages: [
          {
            id: queuedId,
            role: "user",
            text: "queued while away",
            turnId: null,
            createdAt: now,
            updatedAt: now,
            streaming: false,
            delivery: { state: "queued", mode: "start", provider: "codex" },
          } as Thread["messages"][number],
        ],
      }),
    );
    seedGitStatus(true);
    const add = vi.spyOn(toastManager, "add").mockReturnValue("refusal-toast");
    try {
      renderServerRoute();
      const timeline = capturedProps<Record<string, unknown>>("messagesTimeline");
      const onSendNow = timeline["onSendNowQueuedMessage"] as
        | ((messageId: MessageId) => Promise<void>)
        | undefined;
      expect(onSendNow).toBeTypeOf("function");
      await onSendNow!(queuedId);

      expect(commandCallsFor("thread.promoteTurn")).toHaveLength(0);
      expect(add.mock.calls[0]![0]).toMatchObject({ title: "Local: Offline" });
    } finally {
      add.mockRestore();
    }
  });

  it("closes the refusal when the environment returns and when the view unmounts", async () => {
    vi.unstubAllGlobals();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    Object.defineProperty(Element.prototype, "getAnimations", {
      configurable: true,
      value: () => [],
    });
    seedUnavailableServerThread();
    let nextId = 0;
    const add = vi.spyOn(toastManager, "add").mockImplementation(() => `refusal-${++nextId}`);
    const close = vi.spyOn(toastManager, "close").mockImplementation(() => undefined);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      const view = () => (
        <ChatView environmentId={environmentId} threadId={threadId} routeKind="server" />
      );
      await act(async () => root.render(view()));
      const refuse = async () => {
        const composer = capturedProps<Record<string, unknown>>("chatComposer");
        (composer["composerRef"] as RefObject<ChatComposerHandle | null>).current =
          composerHandle();
        (composer["promptRef"] as RefObject<string>).current = "hello";
        await act(async () => (composer["onSend"] as () => Promise<void>)());
      };
      await refuse();
      expect(add).toHaveBeenCalledTimes(1);

      seedEnvironment(makeEnvironmentPresentation());
      await act(async () => root.render(view()));
      expect(close).toHaveBeenCalledWith("refusal-1");

      seedEnvironment(
        makeEnvironmentPresentation({
          connection: { phase: "offline", error: null, traceId: null },
        }),
      );
      await act(async () => root.render(view()));
      await refuse();
      expect(add).toHaveBeenCalledTimes(2);
      await act(async () => root.unmount());
      expect(close).toHaveBeenCalledWith("refusal-2");
    } finally {
      add.mockRestore();
      close.mockRestore();
      container.remove();
    }
  });

  it("leaves a provider binding conflict's refusal to the composer while also disconnected", async () => {
    const customInstanceId = ProviderInstanceId.make("codex_personal");
    const contradictoryProvider: ServerProvider = {
      ...codexProvider,
      instanceId: customInstanceId,
      driver: ProviderDriverKind.make("claude"),
      displayName: "Contradictory Claude",
    };
    seedEnvironment(
      makeEnvironmentPresentation({
        connection: { phase: "offline", error: null, traceId: null },
        serverConfig: {
          providers: [contradictoryProvider, codexProvider],
          environment: { label: "Local" },
        },
      }),
    );
    seedProject(makeProject());
    seedServerThread(
      makeThread({
        modelSelection: { instanceId: customInstanceId, model: "gpt-5.4" },
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          providerInstanceId: customInstanceId,
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
      }),
    );
    seedGitStatus(true);
    const add = vi.spyOn(toastManager, "add").mockReturnValue("refusal-toast");
    try {
      renderServerRoute();
      const composer = capturedProps<Record<string, unknown>>("chatComposer");
      expect(composer["providerBindingConflictReason"]).toEqual(expect.any(String));
      (composer["composerRef"] as RefObject<ChatComposerHandle | null>).current = composerHandle();
      (composer["promptRef"] as RefObject<string>).current = "blocked twice";
      await (composer["onSend"] as () => Promise<void>)();

      expect(commandCallsFor("thread.startTurn")).toHaveLength(0);
      expect(add).not.toHaveBeenCalled();
    } finally {
      add.mockRestore();
    }
  });

  it("refuses a send for the thread whose environment is down while another is connected", async () => {
    const remoteId = EnvironmentId.make("environment-remote");
    const local = makeEnvironmentPresentation({
      connection: { phase: "reconnecting", error: null, traceId: null },
    });
    const remote = makeEnvironmentPresentation({ environmentId: remoteId, label: "Remote" });
    h.environments = [local, remote];
    h.primaryEnvironment = remote;
    seedProject(makeProject());
    seedServerThread(makeThread());
    seedGitStatus(true);
    const add = vi.spyOn(toastManager, "add").mockReturnValue("refusal-toast");
    try {
      renderServerRoute();
      const composer = capturedProps<Record<string, unknown>>("chatComposer");
      expect(composer["environmentUnavailable"]).toMatchObject({
        environmentId,
        label: "Local",
      });
      (composer["composerRef"] as RefObject<ChatComposerHandle | null>).current = composerHandle();
      (composer["promptRef"] as RefObject<string>).current = "for local";
      await (composer["onSend"] as () => Promise<void>)();

      expect(commandCallsFor("thread.startTurn")).toHaveLength(0);
      expect(add.mock.calls[0]![0]).toMatchObject({ title: "Local: Reconnecting…" });
    } finally {
      add.mockRestore();
    }
  });

  it("refuses a new chat's first send on its draft route while the environment is down", async () => {
    seedEnvironment(
      makeEnvironmentPresentation({
        connection: { phase: "offline", error: null, traceId: null },
      }),
    );
    seedProject(makeProject());
    seedGitStatus(true);
    const draftId = newDraftId();
    useComposerDraftStore
      .getState()
      .setLogicalProjectDraftThreadId(
        "logical-project-1",
        scopeProjectRef(environmentId, projectId),
        draftId,
        { threadId, createdAt: now, envMode: "local" },
      );
    publishSeededStoreState(useComposerDraftStore);
    const add = vi.spyOn(toastManager, "add").mockReturnValue("refusal-toast");
    try {
      renderToStaticMarkup(
        <ChatView
          environmentId={environmentId}
          threadId={threadId}
          routeKind="draft"
          draftId={draftId}
        />,
      );
      const composer = capturedProps<Record<string, unknown>>("chatComposer");
      (composer["composerRef"] as RefObject<ChatComposerHandle | null>).current = composerHandle();
      const promptRef = composer["promptRef"] as RefObject<string>;
      promptRef.current = "first message";
      await (composer["onSend"] as () => Promise<void>)();

      expect(commandCallsFor("thread.startTurn")).toHaveLength(0);
      expect(promptRef.current).toBe("first message");
      expect(useComposerDraftStore.getState().getDraftSession(draftId)).not.toBeNull();
      expect(add.mock.calls[0]![0]).toMatchObject({ title: "Local: Offline" });
    } finally {
      add.mockRestore();
    }
  });

  it("onSend promotes a draft session by bootstrapping thread creation", async () => {
    seedEnvironment(makeEnvironmentPresentation());
    seedProject(makeProject());
    seedGitStatus(true);

    const draftId = newDraftId();
    useComposerDraftStore
      .getState()
      .setLogicalProjectDraftThreadId(
        "logical-project-1",
        scopeProjectRef(environmentId, projectId),
        draftId,
        { threadId, createdAt: now, envMode: "local" },
      );
    publishSeededStoreState(useComposerDraftStore);

    renderToStaticMarkup(
      <ChatView
        environmentId={environmentId}
        threadId={threadId}
        routeKind="draft"
        draftId={draftId}
      />,
    );

    const composer = capturedProps<Record<string, unknown>>("chatComposer");
    const composerRef = composer["composerRef"] as RefObject<ChatComposerHandle | null>;
    composerRef.current = composerHandle();
    const promptRef = composer["promptRef"] as RefObject<string>;
    promptRef.current = "kick off draft";

    const onSend = composer["onSend"] as () => Promise<void>;
    await onSend();

    // Draft sends never update metadata first; they bootstrap the thread.
    expect(commandCallsFor("thread.updateMetadata")).toHaveLength(0);
    const startCalls = commandCallsFor("thread.startTurn");
    expect(startCalls).toHaveLength(1);
    expect(startCalls[0]!.input).toMatchObject({
      environmentId,
      input: {
        threadId,
        titleSeed: "kick off draft",
        bootstrap: {
          createThread: {
            projectId,
            title: "kick off draft",
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdAt: now,
          },
        },
      },
    });
  });

  it("getModelDisabledReason blocks switching providers on a started restricted session", () => {
    const grokInstanceId = ProviderInstanceId.make("grok");
    const grokProvider: ServerProvider = {
      ...codexProvider,
      instanceId: grokInstanceId,
      driver: ProviderDriverKind.make("grok"),
      requiresNewThreadForModelChange: true,
      models: [{ slug: "grok-build", name: "Grok Build", isCustom: false, capabilities: null }],
    };
    seedEnvironment(
      makeEnvironmentPresentation({
        serverConfig: {
          providers: [codexProvider, grokProvider],
          environment: { label: "Local" },
        },
      }),
    );
    seedProject(makeProject());
    seedServerThread(
      makeThread({
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          providerInstanceId: codexInstanceId,
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
      }),
    );
    seedGitStatus(true);

    renderServerRoute();
    const composer = capturedProps<Record<string, unknown>>("chatComposer");
    const getModelDisabledReason = composer["getModelDisabledReason"] as (
      instanceId: ProviderInstanceId,
      model: string,
    ) => string | null;

    expect(getModelDisabledReason(codexInstanceId, "gpt-5.4")).toBeNull();
    expect(getModelDisabledReason(grokInstanceId, "grok-build")).toBe(
      "This provider does not allow switching models after a conversation has started. Start a new thread to use this model.",
    );
  });

  it("handleRuntimeModeChange stores the next runtime mode in the composer draft", () => {
    seedConnectedServerThread();

    renderServerRoute();
    const composer = capturedProps<Record<string, unknown>>("chatComposer");
    const handleRuntimeModeChange = composer["handleRuntimeModeChange"] as (
      mode: string,
    ) => unknown;
    handleRuntimeModeChange("approval-required");

    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.runtimeMode).toBe(
      "approval-required",
    );
    // Persisting to the server only happens on the next turn start.
    expect(commandCallsFor("thread.setRuntimeMode")).toHaveLength(0);
  });

  it("handleInteractionModeChange stores the next interaction mode in the composer draft", () => {
    seedConnectedServerThread();

    renderServerRoute();
    const composer = capturedProps<Record<string, unknown>>("chatComposer");
    const toggleInteractionMode = composer["toggleInteractionMode"] as () => unknown;
    toggleInteractionMode();

    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.interactionMode).toBe(
      "plan",
    );
  });
});

describe("ChatView file editing registry lifetime", () => {
  interface MockFilePreviewView {
    instanceId: number;
    viewState: {
      annotationEntryIds: string[];
      selectedRange: { start: number; end: number } | null;
    };
    setViewState: (state: {
      annotationEntryIds: string[];
      selectedRange: { start: number; end: number } | null;
    }) => void;
    submitAnnotation: (entryId: string) => void;
    removeAnnotation: (entryId: string) => void;
  }

  function prepareDomTest(): void {
    vi.unstubAllGlobals();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  }

  async function renderStrictChatView(
    root: Root,
    nextEnvironmentId: EnvironmentId,
    nextThreadId: ThreadId,
  ): Promise<FileEditingSessionRegistry<ReturnType<typeof fakeEditingSession>>> {
    delete h.captured["filePreviewPanel"];
    await act(async () => {
      root.render(
        <StrictMode>
          <ChatView environmentId={nextEnvironmentId} threadId={nextThreadId} routeKind="server" />
        </StrictMode>,
      );
      await vi.dynamicImportSettled();
      await Promise.resolve();
    });
    return capturedProps<{
      editingSessions: FileEditingSessionRegistry<ReturnType<typeof fakeEditingSession>>;
    }>("filePreviewPanel").editingSessions;
  }

  function seedProjectAndThread(project: Project, thread: Thread, surface: "file" | "files"): void {
    h.projectsByKey.set(`${project.environmentId}:${project.id}`, project);
    h.allProjects = [...h.allProjects, project];
    h.threadsByKey.set(`${thread.environmentId}:${thread.id}`, thread);
    h.threadRefs = [...h.threadRefs, scopeThreadRef(thread.environmentId, thread.id)];
    const nextThreadRef = scopeThreadRef(thread.environmentId, thread.id);
    if (surface === "file") {
      useRightPanelStore.getState().openFile(nextThreadRef, "src/app.ts");
    } else {
      useRightPanelStore.getState().open(nextThreadRef, "files");
    }
  }

  it("remounts thread-local file view state while reusing the project editing session", async () => {
    prepareDomTest();
    const secondThreadId = ThreadId.make("thread-2");
    const project = makeProject();
    const firstThread = makeThread();
    const secondThread = makeThread({ id: secondThreadId });
    h.environments = [makeEnvironmentPresentation()];
    h.primaryEnvironment = h.environments[0]!;
    seedProjectAndThread(project, firstThread, "file");
    seedProjectAndThread(project, secondThread, "file");
    seedGitStatus(true);

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      const firstRegistry = await renderStrictChatView(root, environmentId, threadId);
      const session = firstRegistry.getOrCreate("src/app.ts", () =>
        fakeEditingSession("src/app.ts"),
      );
      session.editor.history.push("thread-a edit");
      const firstView = capturedProps<{ mockView: MockFilePreviewView }>(
        "filePreviewPanel",
      ).mockView;
      await act(async () => {
        firstView.setViewState({
          annotationEntryIds: ["thread-a-comment"],
          selectedRange: { start: 3, end: 5 },
        });
      });
      const seededFirstView = capturedProps<{ mockView: MockFilePreviewView }>(
        "filePreviewPanel",
      ).mockView;
      expect(seededFirstView.viewState).toEqual({
        annotationEntryIds: ["thread-a-comment"],
        selectedRange: { start: 3, end: 5 },
      });
      const revealEventBeforeSwitch = h.filePreviewRevealEvents.at(-1);
      const revealCountBeforeSwitch = h.filePreviewRevealEvents.length;

      const secondRegistry = await renderStrictChatView(root, environmentId, secondThreadId);
      const secondPanel = capturedProps<{
        composerDraftTarget: unknown;
        mockView: MockFilePreviewView;
      }>("filePreviewPanel");

      expect(secondPanel.composerDraftTarget).toEqual(
        scopeThreadRef(environmentId, secondThreadId),
      );
      expect(secondPanel.mockView.instanceId).not.toBe(seededFirstView.instanceId);
      expect(secondPanel.mockView.viewState).toEqual({
        annotationEntryIds: [],
        selectedRange: null,
      });
      secondPanel.mockView.submitAnnotation("thread-a-comment");
      secondPanel.mockView.removeAnnotation("thread-a-comment");
      expect(h.filePreviewCommentActions).toEqual([]);
      expect(h.filePreviewRevealEvents.length).toBeGreaterThan(revealCountBeforeSwitch);
      expect(h.filePreviewRevealEvents.at(-1)).toEqual(revealEventBeforeSwitch);

      expect(secondRegistry).toBe(firstRegistry);
      expect(secondRegistry.get("src/app.ts")).toBe(session);
      expect(secondRegistry.get("src/app.ts")?.editor).toBe(session.editor);
      expect(session.editor.history).toEqual(["thread-a edit"]);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("reuses one registry across same-workspace project threads and replaces it for workspace, project, and environment changes", async () => {
    prepareDomTest();
    const secondThreadId = ThreadId.make("thread-2");
    const worktreeThreadId = ThreadId.make("thread-worktree");
    const secondProjectId = ProjectId.make("project-2");
    const secondEnvironmentId = EnvironmentId.make("environment-remote");
    const thirdThreadId = ThreadId.make("thread-3");
    const fourthThreadId = ThreadId.make("thread-4");
    const firstProject = makeProject();
    const secondProject = makeProject({
      id: secondProjectId,
      title: "Other project",
      workspaceRoot: firstProject.workspaceRoot,
    });
    const remoteProject = makeProject({
      environmentId: secondEnvironmentId,
      title: "Remote project",
    });
    const firstThread = makeThread();
    const sameProjectThread = makeThread({ id: secondThreadId });
    const worktreeThread = makeThread({
      id: worktreeThreadId,
      worktreePath: "X:/demo-worktree",
    });
    const otherProjectThread = makeThread({
      id: thirdThreadId,
      projectId: secondProjectId,
    });
    const remoteThread = makeThread({
      id: fourthThreadId,
      environmentId: secondEnvironmentId,
    });
    h.environments = [
      makeEnvironmentPresentation(),
      makeEnvironmentPresentation({ environmentId: secondEnvironmentId }),
    ];
    h.primaryEnvironment = h.environments[0]!;
    seedProjectAndThread(firstProject, firstThread, "file");
    seedProjectAndThread(firstProject, sameProjectThread, "file");
    seedProjectAndThread(firstProject, worktreeThread, "file");
    seedProjectAndThread(secondProject, otherProjectThread, "file");
    seedProjectAndThread(remoteProject, remoteThread, "file");
    seedGitStatus(true);

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      const firstRegistry = await renderStrictChatView(root, environmentId, threadId);
      const firstDispose = vi.spyOn(firstRegistry, "dispose");

      const sameProjectRegistry = await renderStrictChatView(root, environmentId, secondThreadId);
      expect(sameProjectRegistry).toBe(firstRegistry);
      expect(firstDispose).not.toHaveBeenCalled();

      const worktreeRegistry = await renderStrictChatView(root, environmentId, worktreeThreadId);
      await vi.waitFor(() => expect(firstDispose).toHaveBeenCalledOnce());
      expect(worktreeRegistry).not.toBe(firstRegistry);
      const worktreeDispose = vi.spyOn(worktreeRegistry, "dispose");

      const otherProjectRegistry = await renderStrictChatView(root, environmentId, thirdThreadId);
      await vi.waitFor(() => expect(worktreeDispose).toHaveBeenCalledOnce());
      expect(otherProjectRegistry).not.toBe(worktreeRegistry);
      const otherProjectDispose = vi.spyOn(otherProjectRegistry, "dispose");

      const remoteRegistry = await renderStrictChatView(root, secondEnvironmentId, fourthThreadId);
      await vi.waitFor(() => expect(otherProjectDispose).toHaveBeenCalledOnce());
      expect(remoteRegistry).not.toBe(otherProjectRegistry);
      const remoteDispose = vi.spyOn(remoteRegistry, "dispose");

      await act(async () => root.unmount());
      await vi.waitFor(() => expect(remoteDispose).toHaveBeenCalledOnce());
      container.remove();
    } finally {
      if (container.isConnected) {
        await act(async () => root.unmount());
        container.remove();
      }
    }
  });

  it.each([
    ["rename", "saved"],
    ["rename", "failed"],
    ["delete", "saved"],
    ["delete", "failed"],
  ] as const)(
    "keeps the outgoing session in the shared registry for an incoming %s after a %s close",
    async (operation, settleResult) => {
      prepareDomTest();
      const secondThreadId = ThreadId.make("thread-2");
      const project = makeProject();
      const firstThread = makeThread();
      const secondThread = makeThread({ id: secondThreadId });
      h.environments = [makeEnvironmentPresentation()];
      h.primaryEnvironment = h.environments[0]!;
      seedProjectAndThread(project, firstThread, "file");
      seedProjectAndThread(project, secondThread, "files");
      seedGitStatus(true);

      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      try {
        const outgoingRegistry = await renderStrictChatView(root, environmentId, threadId);
        const session = outgoingRegistry.getOrCreate("src/app.ts", () =>
          fakeEditingSession("src/app.ts"),
        );
        const settlement = deferredResult<"saved" | "failed">();
        session.settle.mockReturnValueOnce(settlement.promise);

        const incomingRegistry = await renderStrictChatView(root, environmentId, secondThreadId);
        let acquisitionCompleted = false;
        const acquisition = incomingRegistry
          .beginPathMutation(
            operation === "rename"
              ? {
                  kind: "rename",
                  fromRelativePath: "src/app.ts",
                  toRelativePath: "src/renamed.ts",
                }
              : { kind: "delete", relativePath: "src/app.ts" },
          )
          .then((lease) => {
            acquisitionCompleted = true;
            return lease;
          });
        await Promise.resolve();
        const waitedForOutgoingClose = !acquisitionCompleted;

        settlement.resolve(settleResult);
        const lease = await acquisition;

        expect(incomingRegistry).toBe(outgoingRegistry);
        expect(waitedForOutgoingClose).toBe(true);
        expect(session.settle).toHaveBeenCalledOnce();
        if (settleResult === "failed") {
          expect(lease).toBeNull();
          expect(incomingRegistry.get("src/app.ts")).toBe(session);
          expect(session.rename).not.toHaveBeenCalled();
          expect(session.discardPendingSave).not.toHaveBeenCalled();
          expect(session.dispose).not.toHaveBeenCalled();
          return;
        }

        expect(lease).not.toBeNull();
        if (operation === "rename") {
          lease!.commitRename("src/renamed.ts");
          expect(session.rename).toHaveBeenCalledWith("src/renamed.ts");
        } else {
          lease!.commitDelete();
          expect(session.discardPendingSave).toHaveBeenCalledOnce();
        }
        lease!.release();
        await vi.waitFor(() => expect(session.dispose).toHaveBeenCalledOnce());
        expect(incomingRegistry.get("src/app.ts")).toBeUndefined();
        expect(session.settle).toHaveBeenCalledOnce();
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    },
  );
});

type _AssertRouteProps = ComponentProps<typeof ChatView>;

describe("ChatView adopted workspace availability", () => {
  it("guards a stale script keybinding and a deferred terminal open with the latest host availability", async () => {
    const script = {
      id: "build",
      name: "Build",
      command: "vp build",
      icon: "build" as const,
      runOnWorktreeCreate: false,
    };
    seedEnvironment(makeEnvironmentPresentation());
    seedProject(makeProject({ scripts: [script] }));
    seedServerThread(makeThread({ worktreePath: "/external/repo-feature" }));
    seedGitStatus(true);
    h.atomValuesByKey.set("atom:keybindings", [
      {
        command: "script.build.run",
        shortcut: {
          key: "p",
          metaKey: false,
          ctrlKey: true,
          shiftKey: false,
          altKey: false,
          modKey: false,
        },
      },
    ]);
    const terminalOpen = deferredResult<ReturnType<typeof AsyncResult.success<void>>>();
    h.commandResults["terminal.open"] = () => terminalOpen.promise;
    const setAvailability = (availability: "present" | "missing-registered") => {
      h.queryDataByKey.set("worktree.catalog", {
        adoptedWorkspaces: [
          {
            threadId,
            path: "/external/repo-feature",
            branch: "feature/adopted",
            availability,
            registrationState: "registered",
            locked: false,
            lockReason: null,
          },
        ],
      });
    };
    setAvailability("present");

    vi.unstubAllGlobals();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    Object.defineProperty(Element.prototype, "getAnimations", {
      configurable: true,
      value: () => [],
    });
    const addWindowListener = vi.spyOn(window, "addEventListener");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const render = async () => {
      await act(async () => {
        root.render(
          <ChatView
            environmentId={environmentId}
            threadId={threadId}
            routeKind="server"
            reserveTitleBarControlInset
          />,
        );
        await Promise.resolve();
      });
    };

    try {
      await render();
      const staleKeydownHandler = addWindowListener.mock.calls.findLast(
        ([eventName]) => eventName === "keydown",
      )?.[1];
      expect(staleKeydownHandler).toBeTypeOf("function");
      const shortcut = () =>
        new KeyboardEvent("keydown", { key: "p", ctrlKey: true, bubbles: true });

      await act(async () => {
        (staleKeydownHandler as EventListener)(shortcut());
        await Promise.resolve();
      });
      expect(h.commandCalls.filter((call) => call.key === "terminal.open")).toHaveLength(1);

      setAvailability("missing-registered");
      await render();
      await act(async () => {
        (staleKeydownHandler as EventListener)(shortcut());
        await Promise.resolve();
      });
      expect(h.commandCalls.filter((call) => call.key === "terminal.open")).toHaveLength(1);

      await act(async () => terminalOpen.resolve(AsyncResult.success(undefined)));
      expect(h.commandCalls.filter((call) => call.key === "terminal.write")).toHaveLength(0);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      addWindowListener.mockRestore();
    }
  });

  it("owns one host subscription and propagates availability through sibling panels across rerenders", async () => {
    const siblingThreadId = ThreadId.make("thread-adopted-sibling");
    const siblingPath = "/external/repo-feature-sibling";
    seedEnvironment(makeEnvironmentPresentation());
    seedProject(makeProject());
    seedServerThread(makeThread({ worktreePath: "/external/repo-feature" }));
    seedServerThread(
      makeThread({ id: siblingThreadId, title: "Sibling", worktreePath: siblingPath }),
    );
    seedGitStatus(true);
    useCenterPanelStore.getState().openChatPanel(threadRef, siblingThreadId, "Codex");

    const setAvailability = (
      availability: "present" | "verification-unavailable" | "missing-registered" | "removing",
    ) => {
      h.queryDataByKey.set("worktree.catalog", {
        adoptedWorkspaces: [
          {
            threadId,
            path: "/external/repo-feature",
            branch: "feature/adopted",
            availability,
            registrationState: "registered",
            locked: false,
            lockReason: null,
          },
        ],
      });
    };
    const latestSiblingComposer = () =>
      h.chatComposerProps.findLast(
        (props) => (props["activeThread"] as Thread | undefined)?.id === siblingThreadId,
      );

    setAvailability("present");
    vi.unstubAllGlobals();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    Object.defineProperty(Element.prototype, "getAnimations", {
      configurable: true,
      value: () => [],
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const render = async () => {
      await act(async () => {
        root.render(
          <ChatView
            environmentId={environmentId}
            threadId={threadId}
            routeKind="server"
            reserveTitleBarControlInset
          />,
        );
        await Promise.resolve();
      });
    };

    try {
      await render();
      expect(h.querySubscriptionStarts.filter((key) => key === "worktree.catalog")).toHaveLength(1);
      expect(h.activeQuerySubscriptions.get("worktree.catalog")).toBe(1);
      expect(latestSiblingComposer()?.["providerBindingConflictReason"]).toBeNull();

      setAvailability("verification-unavailable");
      await render();
      expect(latestSiblingComposer()?.["providerBindingConflictReason"]).toBeNull();
      expect(
        capturedProps<Record<string, unknown>>("chatHeaderActions")["workspaceUnavailable"],
      ).toBeNull();
      expect(h.activeQuerySubscriptions.get("worktree.catalog")).toBe(1);

      for (const availability of ["missing-registered", "removing"] as const) {
        setAvailability(availability);
        await render();
        expect(latestSiblingComposer()?.["providerBindingConflictReason"]).toEqual(
          expect.stringContaining("Retry detection"),
        );
        expect(h.activeQuerySubscriptions.get("worktree.catalog")).toBe(1);
      }

      setAvailability("present");
      await render();
      expect(latestSiblingComposer()?.["providerBindingConflictReason"]).toBeNull();
      expect(h.querySubscriptionStarts.filter((key) => key === "worktree.catalog")).toHaveLength(1);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }

    expect(h.activeQuerySubscriptions.has("worktree.catalog")).toBe(false);
    expect(h.querySubscriptionStops.filter((key) => key === "worktree.catalog")).toHaveLength(1);
  });

  it("keeps legacy workspace threads active when the catalog capability is unsupported", () => {
    seedEnvironment(
      makeEnvironmentPresentation({
        serverConfig: {
          providers: [codexProvider],
          environment: {
            label: "Legacy",
            capabilities: { activityProtocolVersion: 2, worktreeCatalog: false },
          },
        },
      }),
    );
    seedProject(makeProject());
    seedServerThread(makeThread({ worktreePath: "/legacy/worktree" }));
    h.queryDataByKey.set("worktree.catalog", {
      adoptedWorkspaces: [{ threadId, availability: "missing-registered" }],
    });

    renderServerRoute();

    expect(capturedProps<Record<string, unknown>>("chatHeaderActions")).toMatchObject({
      workspaceUnavailable: null,
    });
    expect(capturedProps<Record<string, unknown>>("chatComposer")).toMatchObject({
      providerBindingConflictReason: null,
    });
    expect(h.querySubscriptionStarts.filter((key) => key === "worktree.catalog")).toHaveLength(0);
  });

  it("uses an adopted worktree path unchanged across the active chat surface", () => {
    seedEnvironment(makeEnvironmentPresentation());
    seedProject(makeProject());
    seedServerThread(makeThread({ worktreePath: "/external/repo-feature" }));
    seedGitStatus(true);
    h.queryDataByKey.set("worktree.catalog", {
      adoptedWorkspaces: [
        {
          threadId,
          path: "/external/repo-feature",
          branch: "feature/adopted",
          availability: "present",
          registrationState: "registered",
          locked: false,
          lockReason: null,
        },
      ],
    });

    renderServerRoute();

    expect(capturedProps<Record<string, unknown>>("chatHeaderActions")).toMatchObject({
      gitCwd: "/external/repo-feature",
      openInCwd: "/external/repo-feature",
      workspaceUnavailable: null,
    });
    expect(capturedProps<Record<string, unknown>>("chatComposer")).toMatchObject({
      providerBindingConflictReason: null,
    });
  });

  it.each(["missing-registered", "missing-unregistered", "removing"] as const)(
    "shares one actionable guard while retaining conversation history for %s",
    async (availability) => {
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(
        makeThread({
          worktreePath: "/external/repo-feature",
          messages: [
            {
              id: MessageId.make("message-history"),
              role: "user",
              text: "Retained history",
              turnId: null,
              createdAt: now,
              updatedAt: now,
              streaming: false,
            },
          ],
        }),
      );
      seedGitStatus(true);
      h.queryDataByKey.set("worktree.catalog", {
        adoptedWorkspaces: [
          {
            threadId,
            path: "/external/repo-feature",
            branch: "feature/adopted",
            availability,
            registrationState: availability === "missing-unregistered" ? null : "registered",
            locked: false,
            lockReason: null,
          },
        ],
      });

      renderServerRoute();
      const header = capturedProps<Record<string, unknown>>("chatHeaderActions");
      const composer = capturedProps<Record<string, unknown>>("chatComposer");
      const reason = header["workspaceUnavailable"];

      expect(reason).toEqual(expect.stringContaining("Retry detection"));
      expect(composer["providerBindingConflictReason"]).toBe(reason);
      expect(
        capturedProps<{ timelineEntries: Array<{ message?: { text?: string } }> }>(
          "messagesTimeline",
        ).timelineEntries,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: expect.objectContaining({ text: "Retained history" }),
          }),
        ]),
      );
      expect(
        capturedProps<{ items: ComposerBannerStackItem[] }>("composerBannerStack").items,
      ).toEqual(expect.arrayContaining([expect.objectContaining({ description: reason })]));

      await (composer["onSend"] as () => Promise<void>)();
      expect(h.commandCalls.some((call) => call.key === "thread.startTurn")).toBe(false);
    },
  );
});

describe("ChatView find in thread", () => {
  async function mountServerRoute() {
    vi.unstubAllGlobals();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    Object.defineProperty(Element.prototype, "getAnimations", {
      configurable: true,
      value: () => [],
    });
    const addWindowListener = vi.spyOn(window, "addEventListener");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <ChatView
          environmentId={environmentId}
          threadId={threadId}
          routeKind="server"
          reserveTitleBarControlInset
        />,
      );
      await Promise.resolve();
    });
    const keydown = addWindowListener.mock.calls.findLast(
      ([eventName]) => eventName === "keydown",
    )?.[1] as EventListener;
    return {
      keydown,
      cleanup: async () => {
        await act(async () => root.unmount());
        container.remove();
        addWindowListener.mockRestore();
      },
    };
  }

  const modF = () =>
    new KeyboardEvent("keydown", {
      key: "f",
      metaKey: navigator.platform.toLowerCase().includes("mac"),
      ctrlKey: !navigator.platform.toLowerCase().includes("mac"),
      bubbles: true,
      cancelable: true,
    });

  it("gives the timeline its chat surface and opens find on Mod+F", async () => {
    seedEnvironment(makeEnvironmentPresentation());
    seedProject(makeProject());
    seedServerThread(makeThread());
    seedGitStatus(true);
    const { keydown, cleanup } = await mountServerRoute();
    try {
      const timeline = capturedProps<Record<string, unknown>>("messagesTimeline");
      expect((timeline["findSurfaceRoot"] as HTMLElement).hasAttribute("data-chat-surface")).toBe(
        true,
      );
      expect(timeline["isHostFindSurface"]).toBe(true);
      expect(timeline["findThreadRef"]).toEqual({ environmentId, threadId });

      const event = modF();
      await act(async () => keydown(event));
      expect(h.openThreadFindTargets).toHaveLength(1);
      expect(event.defaultPrevented).toBe(true);
    } finally {
      await cleanup();
    }
  });

  it("starts a new timeline, and so a new find, for the same thread id in another environment", async () => {
    seedEnvironment(makeEnvironmentPresentation());
    seedProject(makeProject());
    seedServerThread(makeThread());
    seedGitStatus(true);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const renderIn = async (nextEnvironmentId: EnvironmentId) => {
      await act(async () => {
        root.render(
          <ChatView
            environmentId={nextEnvironmentId}
            threadId={threadId}
            routeKind="server"
            reserveTitleBarControlInset
          />,
        );
        await Promise.resolve();
      });
    };
    vi.unstubAllGlobals();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    Object.defineProperty(Element.prototype, "getAnimations", {
      configurable: true,
      value: () => [],
    });
    try {
      await renderIn(environmentId);
      expect(h.messagesTimelineInstanceCount).toBe(1);

      const nextEnvironmentId = EnvironmentId.make("environment-remote");
      seedEnvironment(makeEnvironmentPresentation({ environmentId: nextEnvironmentId }));
      seedProject(makeProject({ environmentId: nextEnvironmentId }));
      seedServerThread(makeThread({ environmentId: nextEnvironmentId }));
      await renderIn(nextEnvironmentId);

      expect(capturedProps<Record<string, unknown>>("messagesTimeline")["routeThreadKey"]).toBe(
        scopedThreadKey(scopeThreadRef(nextEnvironmentId, threadId)),
      );
      expect(h.messagesTimelineInstanceCount).toBe(2);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("leaves Mod+F to a user rule that binds it to another command", async () => {
    seedEnvironment(makeEnvironmentPresentation());
    seedProject(makeProject());
    seedServerThread(makeThread());
    seedGitStatus(true);
    h.atomValuesByKey.set("atom:keybindings", [
      {
        command: "sidebar.toggle",
        shortcut: {
          key: "f",
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
          modKey: true,
        },
      },
    ]);
    const { keydown, cleanup } = await mountServerRoute();
    try {
      await act(async () => keydown(modF()));
      expect(h.openThreadFindTargets).toHaveLength(0);
    } finally {
      await cleanup();
    }
  });
});

describe("ChatView send snapshot", () => {
  it("sends text typed while attachment authority is being read instead of clearing it", async () => {
    seedEnvironment(makeEnvironmentPresentation());
    seedProject(makeProject());
    seedServerThread(makeThread());
    seedGitStatus(true);
    const file = new File(["fake"], "shot.png", { type: "image/png" });
    const image = { type: "image" as const, id: "img-1", name: file.name, mimeType: file.type };
    const attachment = { ...image, sizeBytes: 4, file, previewUrl: "blob:shot" };
    h.commandResults["thread.stageAttachments"] = () =>
      AsyncResult.success({
        _tag: "staged",
        attachments: [{ ...image, sizeBytes: 4, uploadId: "upload-1" }],
      });
    let grantAuthority: (() => void) | undefined;
    h.commandResults["thread.attachmentAdmissionAuthority"] = () =>
      new Promise((resolve) => {
        grantAuthority = () =>
          resolve(
            AsyncResult.success({ storageInstanceId: "test-store", hostIdentity: "test-host" }),
          );
      });
    renderServerRoute();
    const composer = capturedProps<Record<string, unknown>>("chatComposer");
    (composer["composerAttachmentsRef"] as RefObject<unknown[]>).current = [attachment];
    (composer["composerRef"] as RefObject<ChatComposerHandle | null>).current = {
      focusAtEnd: () => undefined,
      resetCursorState: () => undefined,
      addTerminalContext: () => false,
      getSendContext: () => ({
        attachments: [attachment],
        terminalContexts: [],
        elementContexts: [],
        previewAnnotations: [],
        reviewComments: [],
        selectedProvider: ProviderDriverKind.make("codex"),
        selectedModel: "gpt-5.4",
        selectedProviderModels: codexProvider.models,
        selectedPromptEffort: null,
        selectedModelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
      }),
    } as unknown as ChatComposerHandle;
    const promptRef = composer["promptRef"] as RefObject<string>;
    promptRef.current = "look at";

    const sending = (composer["onSend"] as () => Promise<void>)();
    await vi.waitFor(() => expect(grantAuthority).toBeTypeOf("function"));
    // Typed during the authority round trip; the send clears the composer after its snapshot.
    promptRef.current = "look at this screenshot";
    grantAuthority!();
    await sending;

    const startCalls = h.commandCalls.filter((call) => call.key === "thread.startTurn");
    expect(startCalls).toHaveLength(1);
    expect(startCalls[0]!.input).toMatchObject({
      input: { message: { text: "look at this screenshot" } },
    });
  });

  it("saves Codex's default over a saved default that names a retired model (#380)", async () => {
    updateEnvironmentSettingsMock.mockClear();
    h.settings = {
      ...h.settings,
      providerSessionDefaults: { codex: { model: "gpt-5.4", options: [] } },
    };
    seedEnvironment(makeEnvironmentPresentation());
    seedProject(makeProject());
    seedServerThread(makeThread());
    seedGitStatus(true);
    const add = vi.spyOn(toastManager, "add").mockReturnValue("retired-toast");
    const send = async (offered: { slug: string }[]) => {
      renderServerRoute();
      const composer = capturedProps<Record<string, unknown>>("chatComposer");
      (composer["composerAttachmentsRef"] as RefObject<unknown[]>).current = [];
      (composer["composerRef"] as RefObject<ChatComposerHandle | null>).current = {
        focusAtEnd: () => undefined,
        resetCursorState: () => undefined,
        addTerminalContext: () => false,
        getSendContext: () => ({
          attachments: [],
          terminalContexts: [],
          elementContexts: [],
          previewAnnotations: [],
          reviewComments: [],
          selectedProvider: ProviderDriverKind.make("codex"),
          selectedModel: "auto",
          selectedProviderModels: offered,
          selectedPromptEffort: null,
          selectedModelSelection: { instanceId: codexInstanceId, model: "auto" },
        }),
      } as unknown as ChatComposerHandle;
      (composer["promptRef"] as RefObject<string>).current = "hello";
      await (composer["onSend"] as () => Promise<void>)();
    };

    // API-key sign-in: Codex still offers the model, so the saved default stays.
    await send([{ slug: "auto" }, { slug: "gpt-5.4" }]);
    expect(updateEnvironmentSettingsMock).not.toHaveBeenCalled();

    // ChatGPT sign-in: the list leaves it out, so the default is saved again, then announced.
    await send([{ slug: "auto" }, { slug: "gpt-6.2-sol" }]);
    expect(updateEnvironmentSettingsMock).toHaveBeenCalledWith(
      { providerSessionDefaults: { codex: { model: "auto", options: [] } } },
      { ownedProviderSessionDefaults: ["codex"] },
    );
    await vi.waitFor(() =>
      expect(add).toHaveBeenCalledWith(expect.objectContaining({ title: "Codex retired gpt-5.4" })),
    );
  });

  const sendCodexAuto = async () => {
    renderServerRoute();
    const composer = capturedProps<Record<string, unknown>>("chatComposer");
    (composer["composerAttachmentsRef"] as RefObject<unknown[]>).current = [];
    (composer["composerRef"] as RefObject<ChatComposerHandle | null>).current = {
      focusAtEnd: () => undefined,
      resetCursorState: () => undefined,
      addTerminalContext: () => false,
      getSendContext: () => ({
        attachments: [],
        terminalContexts: [],
        elementContexts: [],
        previewAnnotations: [],
        reviewComments: [],
        selectedProvider: ProviderDriverKind.make("codex"),
        selectedModel: "auto",
        selectedProviderModels: [{ slug: "auto" }, { slug: "gpt-6.2-sol" }],
        selectedPromptEffort: null,
        selectedModelSelection: { instanceId: codexInstanceId, model: "auto" },
      }),
    } as unknown as ChatComposerHandle;
    (composer["promptRef"] as RefObject<string>).current = "hello";
    await (composer["onSend"] as () => Promise<void>)();
  };

  it("keeps another window's saved default when a send clears a retired Codex default (#380)", async () => {
    updateEnvironmentSettingsMock.mockClear();
    h.settings = {
      ...h.settings,
      providerSessionDefaults: { codex: { model: "gpt-5.4", options: [] } },
    };
    seedEnvironment(makeEnvironmentPresentation());
    seedProject(makeProject());
    seedServerThread(makeThread());
    seedGitStatus(true);
    const claudeDefault = { model: "claude-sonnet-4-6", options: [] };
    // Another window saves a Claude default while this send is in flight.
    h.commandResults["thread.updateMetadata"] = (input) => {
      const defaults = h.settings["providerSessionDefaults"] as Record<string, unknown>;
      h.settings = {
        ...h.settings,
        providerSessionDefaults: { ...defaults, claudeAgent: claudeDefault },
      };
      return h.defaultCommandResult(input);
    };

    await sendCodexAuto();

    expect(updateEnvironmentSettingsMock).toHaveBeenCalledWith(
      {
        providerSessionDefaults: {
          codex: { model: "auto", options: [] },
          claudeAgent: claudeDefault,
        },
      },
      { ownedProviderSessionDefaults: ["codex"] },
    );
  });

  it("owns only the Codex default when another window's save has not reached this one (#380)", async () => {
    updateEnvironmentSettingsMock.mockClear();
    // Window B saved a Claude default on the server; its config event has not arrived here.
    h.settings = {
      ...h.settings,
      providerSessionDefaults: { codex: { model: "gpt-5.4", options: [] } },
    };
    seedEnvironment(makeEnvironmentPresentation());
    seedProject(makeProject());
    seedServerThread(makeThread());
    seedGitStatus(true);

    await sendCodexAuto();

    // The server merges an owned provider into its own map, so B's default survives.
    expect(updateEnvironmentSettingsMock).toHaveBeenCalledWith(
      { providerSessionDefaults: { codex: { model: "auto", options: [] } } },
      { ownedProviderSessionDefaults: ["codex"] },
    );
  });

  it("shows one notice when the thread and the saved default name the same retired model (#380)", async () => {
    updateEnvironmentSettingsMock.mockClear();
    h.settings = {
      ...h.settings,
      providerSessionDefaults: { codex: { model: "gpt-5.4", options: [] } },
    };
    seedEnvironment(makeEnvironmentPresentation());
    seedProject(makeProject());
    seedServerThread(makeThread());
    seedGitStatus(true);
    const add = vi.spyOn(toastManager, "add").mockReturnValue("retired-toast");
    add.mockClear();
    try {
      await sendCodexAuto();
      await vi.waitFor(() => expect(updateEnvironmentSettingsMock).toHaveBeenCalledTimes(1));
      await Promise.resolve();
      const notices = add.mock.calls.filter(([toast]) =>
        String(toast.title).startsWith("Codex retired"),
      );
      expect(notices).toHaveLength(1);
      expect(notices[0]![0]).toMatchObject({
        title: "Codex retired gpt-5.4",
        description: "This thread and your saved Codex default now use Codex's default model.",
      });
    } finally {
      add.mockRestore();
    }
  });

  it("saves Codex's default over a retired saved default on a new chat's first send (#380)", async () => {
    updateEnvironmentSettingsMock.mockClear();
    h.settings = {
      ...h.settings,
      providerSessionDefaults: { codex: { model: "gpt-5.4", options: [] } },
    };
    seedEnvironment(makeEnvironmentPresentation());
    seedProject(makeProject());
    seedGitStatus(true);
    const draftId = newDraftId();
    useComposerDraftStore
      .getState()
      .setLogicalProjectDraftThreadId(
        "logical-project-1",
        scopeProjectRef(environmentId, projectId),
        draftId,
        { threadId, createdAt: now, envMode: "local" },
      );
    publishSeededStoreState(useComposerDraftStore);
    const add = vi.spyOn(toastManager, "add").mockReturnValue("retired-toast");
    // An earlier case's spy may still hold its notices.
    add.mockClear();
    try {
      renderToStaticMarkup(
        <ChatView
          environmentId={environmentId}
          threadId={threadId}
          routeKind="draft"
          draftId={draftId}
        />,
      );
      const composer = capturedProps<Record<string, unknown>>("chatComposer");
      (composer["composerAttachmentsRef"] as RefObject<unknown[]>).current = [];
      (composer["composerRef"] as RefObject<ChatComposerHandle | null>).current = {
        focusAtEnd: () => undefined,
        resetCursorState: () => undefined,
        addTerminalContext: () => false,
        getSendContext: () => ({
          attachments: [],
          terminalContexts: [],
          elementContexts: [],
          previewAnnotations: [],
          reviewComments: [],
          selectedProvider: ProviderDriverKind.make("codex"),
          selectedModel: "auto",
          selectedProviderModels: [{ slug: "auto" }, { slug: "gpt-6.2-sol" }],
          selectedPromptEffort: null,
          selectedModelSelection: { instanceId: codexInstanceId, model: "auto" },
        }),
      } as unknown as ChatComposerHandle;
      (composer["promptRef"] as RefObject<string>).current = "hello";
      await (composer["onSend"] as () => Promise<void>)();

      expect(h.commandCalls.filter((call) => call.key === "thread.startTurn")).toHaveLength(1);
      expect(updateEnvironmentSettingsMock).toHaveBeenCalledTimes(1);
      expect(updateEnvironmentSettingsMock).toHaveBeenCalledWith(
        { providerSessionDefaults: { codex: { model: "auto", options: [] } } },
        { ownedProviderSessionDefaults: ["codex"] },
      );
      await vi.waitFor(() =>
        expect(
          add.mock.calls.filter(([toast]) => toast.title === "Codex retired gpt-5.4"),
        ).toHaveLength(1),
      );
    } finally {
      add.mockRestore();
    }
  });

  it("restores a send whose staging fails when the connection drops, and never resends it", async () => {
    seedEnvironment(makeEnvironmentPresentation());
    seedProject(makeProject());
    seedServerThread(makeThread());
    seedGitStatus(true);
    const file = new File(["fake"], "shot.png", { type: "image/png" });
    const image = { type: "image" as const, id: "img-1", name: file.name, mimeType: file.type };
    const attachment = { ...image, sizeBytes: 4, file, previewUrl: "blob:shot" };
    h.commandResults["thread.attachmentAdmissionAuthority"] = () =>
      AsyncResult.success({ storageInstanceId: "test-store", hostIdentity: "test-host" });
    let dropConnection: (() => void) | undefined;
    h.commandResults["thread.stageAttachments"] = () =>
      new Promise((resolve) => {
        dropConnection = () =>
          resolve(AsyncResult.failure(Cause.fail(new Error("The connection disconnected."))));
      });
    renderServerRoute();
    const composer = capturedProps<Record<string, unknown>>("chatComposer");
    (composer["composerAttachmentsRef"] as RefObject<unknown[]>).current = [attachment];
    (composer["composerRef"] as RefObject<ChatComposerHandle | null>).current = {
      focusAtEnd: () => undefined,
      resetCursorState: () => undefined,
      addTerminalContext: () => false,
      getSendContext: () => ({
        attachments: [attachment],
        terminalContexts: [],
        elementContexts: [],
        previewAnnotations: [],
        reviewComments: [],
        selectedProvider: ProviderDriverKind.make("codex"),
        selectedModel: "gpt-5.4",
        selectedProviderModels: codexProvider.models,
        selectedPromptEffort: null,
        selectedModelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
      }),
    } as unknown as ChatComposerHandle;
    (composer["promptRef"] as RefObject<string>).current = "look at this";

    const sending = (composer["onSend"] as () => Promise<void>)();
    await vi.waitFor(() => expect(dropConnection).toBeTypeOf("function"));
    dropConnection!();
    await sending;

    // The send cleared the composer before staging; the failure puts its content back.
    const restored = useComposerDraftStore.getState().getComposerDraft(threadRef);
    expect(restored?.prompt).toBe("look at this");
    expect(restored?.attachments.map((entry) => entry.name)).toEqual(["shot.png"]);
    expect(h.commandCalls.filter((call) => call.key === "thread.startTurn")).toHaveLength(0);

    // Reconnecting does not resume it: only an explicit Send would.
    seedEnvironment(makeEnvironmentPresentation());
    renderServerRoute();
    await Promise.resolve();
    expect(h.commandCalls.filter((call) => call.key === "thread.startTurn")).toHaveLength(0);
  });

  it("restores a failed first send into its draft without copying the thread draft on screen", async () => {
    vi.unstubAllGlobals();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    Object.defineProperty(Element.prototype, "getAnimations", {
      configurable: true,
      value: () => [],
    });
    seedEnvironment(makeEnvironmentPresentation());
    seedProject(makeProject());
    seedGitStatus(true);
    const store = useComposerDraftStore.getState();
    const threadRef = scopeThreadRef(environmentId, threadId);
    // The thread's own draft exists before the new chat's draft session does.
    store.setPrompt(threadRef, "typed on the thread");
    const draftId = newDraftId();
    store.setLogicalProjectDraftThreadId(
      "logical-project-1",
      scopeProjectRef(environmentId, projectId),
      draftId,
      { threadId, createdAt: now, envMode: "local" },
    );
    let loseReply: (() => void) | undefined;
    h.commandResults["thread.startTurn"] = () =>
      new Promise((resolve) => {
        loseReply = () => resolve(AsyncResult.failure(Cause.fail(new Error("reply lost"))));
      });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      const view = (routeKind: "draft" | "server") =>
        routeKind === "draft" ? (
          <ChatView
            environmentId={environmentId}
            threadId={threadId}
            routeKind="draft"
            draftId={draftId}
          />
        ) : (
          <ChatView environmentId={environmentId} threadId={threadId} routeKind="server" />
        );
      await act(async () => root.render(view("draft")));
      const composer = capturedProps<Record<string, unknown>>("chatComposer");
      (composer["composerRef"] as RefObject<ChatComposerHandle | null>).current = {
        focusAtEnd: () => undefined,
        resetCursorState: () => undefined,
        addTerminalContext: () => false,
        getSendContext: () => ({
          attachments: [],
          terminalContexts: [],
          elementContexts: [],
          previewAnnotations: [],
          reviewComments: [],
          selectedProvider: ProviderDriverKind.make("codex"),
          selectedModel: "gpt-5.4",
          selectedProviderModels: codexProvider.models,
          selectedPromptEffort: null,
          selectedModelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
        }),
      } as unknown as ChatComposerHandle;
      const promptRef = composer["promptRef"] as RefObject<string>;
      promptRef.current = "first message";
      let sending: Promise<void> | undefined;
      await act(async () => {
        sending = (composer["onSend"] as () => Promise<void>)();
      });
      await vi.waitFor(() => expect(loseReply).toBeTypeOf("function"));
      // The thread arrives: the draft route renders it, and the composer shows its draft.
      seedServerThread(makeThread());
      store.markDraftThreadPromoting(draftId, threadRef);
      await act(async () => root.render(view("server")));
      promptRef.current = "typed on the thread";
      await act(async () => {
        loseReply!();
        await sending;
      });
      store.finalizePromotedDraftThread(draftId);

      expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toBe(
        "first message\n\ntyped on the thread",
      );
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});

describe("ChatView long-lived handlers (#204)", () => {
  const remoteEnvironmentId = EnvironmentId.make("environment-remote");
  const otherThreadId = ThreadId.make("thread-2");
  const later = "2026-03-29T00:01:00.000Z";
  const compactingProvider: ServerProvider = { ...codexProvider, supportsCompaction: true };
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.unstubAllGlobals();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    Object.defineProperty(Element.prototype, "getAnimations", {
      configurable: true,
      value: () => [],
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  /** A thread whose last turn failed on the context limit, so the banner offers compaction. */
  function contextLimitThread(overrides: Partial<Thread> = {}): Thread {
    return makeThread({
      session: {
        threadId: overrides.id ?? threadId,
        status: "ready",
        providerName: "codex",
        providerInstanceId: codexInstanceId,
        runtimeMode: "full-access",
        activeTurnId: null,
        lastError: "The conversation is longer than the model's context window.",
        lastErrorClass: "context_limit",
        updatedAt: now,
      },
      ...overrides,
    });
  }

  function seedEnvironments(phase: TestConnectionPresentation["phase"] = "connected"): void {
    const serverConfig = {
      providers: [compactingProvider],
      environment: {
        label: "Local",
        capabilities: {
          activityProtocolVersion: 2 as const,
          worktreeCatalog: true,
          pipelinesReads: true,
          pullRequestsReads: true,
        },
      },
    };
    const local = makeEnvironmentPresentation({
      serverConfig,
      connection: { phase, error: null, traceId: null },
    });
    const remote = makeEnvironmentPresentation({
      environmentId: remoteEnvironmentId,
      label: "Remote",
      serverConfig: {
        ...serverConfig,
        environment: { ...serverConfig.environment, label: "Remote" },
      },
    });
    h.environments = [local, remote];
    h.primaryEnvironment = local;
  }

  function seedThreads(threads: ReadonlyArray<Thread>): void {
    for (const thread of threads) {
      h.threadsByKey.set(`${thread.environmentId}:${thread.id}`, thread);
      h.projectsByKey.set(
        `${thread.environmentId}:${projectId}`,
        makeProject({ environmentId: thread.environmentId }),
      );
    }
    h.allProjects = [makeProject()];
    h.threadRefs = threads.map((thread) => scopeThreadRef(thread.environmentId, thread.id));
    h.queryDataByKey.set("vcs.status", { isRepo: true });
  }

  const renderRoute = (routeEnvironmentId: EnvironmentId, routeThreadId: ThreadId) =>
    act(async () =>
      root.render(
        <ChatView environmentId={routeEnvironmentId} threadId={routeThreadId} routeKind="server" />,
      ),
    );

  const bannerError = () =>
    (capturedProps<Record<string, unknown>>("threadErrorBanner")["error"] as string | null) ?? null;

  const compactAction = () =>
    capturedProps<Record<string, unknown>>("threadErrorBanner")["action"] as {
      readonly onClick: () => void;
    } | null;

  /** Holds the next compaction until the returned function fails it with `message`. */
  function holdCompaction(message: string): () => Promise<void> {
    let fail!: () => void;
    h.commandResults["thread.compact"] = () =>
      new Promise((resolve) => {
        fail = () => resolve(AsyncResult.failure(Cause.fail(new Error(message))));
      });
    return async () => {
      await act(async () => {
        fail();
        await Promise.resolve();
      });
    };
  }

  it("keeps one setThreadError for the composer and writes where the latest route shows", async () => {
    seedEnvironments();
    seedThreads([makeThread()]);
    await renderRoute(environmentId, threadId);
    const first = capturedProps<Record<string, unknown>>("chatComposer")["setThreadError"];

    // What a changed reconnect gives ChatView: the connection drops and comes back with a new
    // thread object.
    seedEnvironments("reconnecting");
    await renderRoute(environmentId, threadId);
    seedEnvironments("connected");
    seedThreads([makeThread({ title: "Renamed while away", updatedAt: later })]);
    await renderRoute(environmentId, threadId);

    expect(new Set(h.chatComposerProps.map((props) => props["setThreadError"]))).toEqual(
      new Set([first]),
    );
    await act(async () => {
      (first as (id: ThreadId, error: string | null) => void)(threadId, "empty.txt is empty.");
    });
    expect(bannerError()).toBe("empty.txt is empty.");
  });

  it("keeps the compact action across a changed render and a failure on its thread after a route switch", async () => {
    seedEnvironments();
    seedThreads([contextLimitThread(), makeThread({ id: otherThreadId })]);
    const failCompaction = holdCompaction("Compaction refused.");
    await renderRoute(environmentId, threadId);
    const action = compactAction();
    expect(action).not.toBeNull();
    seedThreads([contextLimitThread({ updatedAt: later }), makeThread({ id: otherThreadId })]);
    await renderRoute(environmentId, threadId);
    expect(compactAction()).toBe(action);

    await act(async () => action!.onClick());
    expect(h.commandCalls.filter((call) => call.key === "thread.compact")).toEqual([
      { key: "thread.compact", input: { environmentId, input: { threadId } } },
    ]);
    await renderRoute(environmentId, otherThreadId);
    await failCompaction();

    expect(bannerError()).toBeNull();
    await renderRoute(environmentId, threadId);
    expect(bannerError()).toBe("Compaction refused.");
  });

  it("compacts from the real banner button and sends from the real composer form after a changed render", async () => {
    h.realChildren = true;
    seedEnvironments();
    seedThreads([contextLimitThread()]);
    useComposerDraftStore.getState().setPrompt(threadRef, "continue after compacting");
    publishSeededStoreState(useComposerDraftStore);
    await renderRoute(environmentId, threadId);
    seedEnvironments("reconnecting");
    await renderRoute(environmentId, threadId);
    seedEnvironments("connected");
    seedThreads([contextLimitThread({ updatedAt: later })]);
    await renderRoute(environmentId, threadId);

    const compactButton = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Compact conversation",
    );
    expect(compactButton).toBeDefined();
    await act(async () => compactButton!.click());
    expect(h.commandCalls.filter((call) => call.key === "thread.compact")).toEqual([
      { key: "thread.compact", input: { environmentId, input: { threadId } } },
    ]);

    const form = container.querySelector("form");
    expect(form).not.toBeNull();
    await act(async () => {
      form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() =>
      expect(h.commandCalls.filter((call) => call.key === "thread.startTurn")).toHaveLength(1),
    );
    const sent = h.commandCalls.find((call) => call.key === "thread.startTurn")!.input as {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly threadId: ThreadId; readonly message: { readonly text: string } };
    };
    expect(sent.environmentId).toBe(environmentId);
    expect(sent.input.threadId).toBe(threadId);
    expect(sent.input.message.text).toBe("continue after compacting");
  });

  it("keeps a compaction failure on its environment's thread after a switch to another environment", async () => {
    seedEnvironments();
    seedThreads([contextLimitThread(), makeThread({ environmentId: remoteEnvironmentId })]);
    const failCompaction = holdCompaction("Compaction refused.");
    await renderRoute(environmentId, threadId);
    await act(async () => compactAction()!.onClick());

    await renderRoute(remoteEnvironmentId, threadId);
    await failCompaction();

    expect(bannerError()).toBeNull();
    await renderRoute(environmentId, threadId);
    expect(bannerError()).toBe("Compaction refused.");
  });
});

describe("ChatView composer model picker provider scope (#347)", () => {
  const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
  const claudeProvider: ServerProvider = {
    ...codexProvider,
    instanceId: claudeInstanceId,
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    models: [
      { slug: "claude-opus-4-6", name: "Claude Opus 4.6", isCustom: false, capabilities: null },
      { slug: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", isCustom: false, capabilities: null },
    ],
  };
  // A second account of the Claude driver with its own catalog.
  const claudeWorkProvider: ServerProvider = {
    ...claudeProvider,
    instanceId: ProviderInstanceId.make("claude_work"),
    displayName: "Claude Work",
    models: [{ slug: "claude-work-only", name: "Work Only", isCustom: false, capabilities: null }],
  };
  const codexSelection = { instanceId: codexInstanceId, model: "gpt-5.4" };
  const claudeSelection = { instanceId: claudeInstanceId, model: "claude-opus-4-6" };

  function enableClaudeWorkInstance(): void {
    h.settings = {
      ...h.settings,
      providerInstances: { claude_work: { driver: "claudeAgent", enabled: true } },
    };
  }

  let mounted: { container: HTMLDivElement; root: Root } | null = null;

  afterEach(async () => {
    if (!mounted) return;
    const { container, root } = mounted;
    mounted = null;
    await act(async () => root.unmount());
    container.remove();
  });

  async function mount(element: ReactElement): Promise<HTMLDivElement> {
    vi.unstubAllGlobals();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    Object.defineProperty(Element.prototype, "getAnimations", {
      configurable: true,
      value: () => [],
    });
    h.realChildren = true;
    h.realModelPicker = true;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    mounted = { container, root };
    await act(async () => {
      root.render(element);
      await Promise.resolve();
    });
    return container;
  }

  /** Opens the real picker from its trigger and returns the instance of every listed model. */
  async function openPickerAndListInstances(container: HTMLElement): Promise<string[]> {
    const trigger = container.querySelector<HTMLButtonElement>(
      "[data-chat-provider-model-picker='true']",
    );
    expect(trigger, "model picker trigger").not.toBeNull();
    await act(async () => {
      trigger!.click();
      await Promise.resolve();
    });
    await vi.waitFor(() =>
      expect(document.querySelector("[data-model-picker-content]")).not.toBeNull(),
    );
    return [...document.querySelectorAll<HTMLElement>("[data-model-picker-instance-id]")].map(
      (row) => row.dataset.modelPickerInstanceId ?? "",
    );
  }

  function seedTwoReadyProviders(): void {
    seedEnvironment(
      makeEnvironmentPresentation({
        serverConfig: {
          providers: [codexProvider, claudeProvider],
          environment: { label: "Local" },
        },
      }),
    );
    seedGitStatus(true);
  }

  const serverRoute = (
    <ChatView
      environmentId={environmentId}
      threadId={threadId}
      routeKind="server"
      reserveTitleBarControlInset
    />
  );

  it.each([
    { label: "Claude", selection: claudeSelection, other: codexInstanceId },
    { label: "Codex", selection: codexSelection, other: claudeInstanceId },
  ])(
    "lists only $label models in a never-started main chat created with $label (A1, A2)",
    async ({ selection, other }) => {
      seedTwoReadyProviders();
      seedProject(makeProject());
      seedServerThread(makeThread({ modelSelection: selection }));

      const container = await mount(serverRoute);
      const listed = await openPickerAndListInstances(container);

      expect(listed.length).toBeGreaterThan(0);
      expect(listed).not.toContain(other);
      expect(new Set(listed)).toEqual(new Set([selection.instanceId]));
    },
  );

  it("leaves out a second account of the same driver in a never-started main chat (A5)", async () => {
    seedEnvironment(
      makeEnvironmentPresentation({
        serverConfig: {
          providers: [codexProvider, claudeProvider, claudeWorkProvider],
          environment: { label: "Local" },
        },
      }),
    );
    seedGitStatus(true);
    enableClaudeWorkInstance();
    seedProject(makeProject());
    seedServerThread(makeThread({ modelSelection: claudeSelection }));

    const container = await mount(serverRoute);

    expect(new Set(await openPickerAndListInstances(container))).toEqual(
      new Set([claudeInstanceId]),
    );
  });

  it("rejects a selection for another provider and keeps the chat, model and draft text (A4)", async () => {
    seedTwoReadyProviders();
    seedProject(makeProject());
    seedServerThread(makeThread({ modelSelection: claudeSelection }));
    useComposerDraftStore.getState().setPrompt(threadRef, "keep this text");
    publishSeededStoreState(useComposerDraftStore);
    await mount(serverRoute);

    const select = capturedProps<Record<string, unknown>>("chatComposer")[
      "onProviderModelSelect"
    ] as (instanceId: ProviderInstanceId, model: string) => void;
    await act(async () => select(codexInstanceId, "gpt-5.4"));

    const draft = useComposerDraftStore.getState().getComposerDraft(threadRef);
    expect(draft?.activeProvider ?? claudeInstanceId).toBe(claudeInstanceId);
    expect(draft?.modelSelectionByProvider?.[codexInstanceId]).toBeUndefined();
    expect(draft?.prompt).toBe("keep this text");

    await act(async () => select(claudeInstanceId, "claude-sonnet-4-6"));
    expect(
      useComposerDraftStore.getState().getComposerDraft(threadRef)?.modelSelectionByProvider?.[
        claudeInstanceId
      ]?.model,
    ).toBe("claude-sonnet-4-6");
  });

  const claudeSession = {
    threadId,
    status: "ready" as const,
    providerName: "claudeAgent",
    providerInstanceId: claudeInstanceId,
    runtimeMode: "full-access" as const,
    activeTurnId: null,
    lastError: null,
    updatedAt: now,
  };

  function disableClaudeInSettings(): void {
    const providerSettings = h.settings["providers"] as Record<string, object>;
    h.settings = {
      ...h.settings,
      providers: {
        ...providerSettings,
        claudeAgent: { ...providerSettings["claudeAgent"], enabled: false },
      },
    };
  }

  function sendButton(container: HTMLElement): HTMLButtonElement | undefined {
    return [...container.querySelectorAll<HTMLButtonElement>("button[type='submit']")].find(
      (button) => (button.getAttribute("aria-label") ?? button.textContent ?? "").includes("Send"),
    );
  }

  it("keeps a not-ready provider's chat on it and lets its status banner explain (A6)", async () => {
    seedEnvironment(
      makeEnvironmentPresentation({
        serverConfig: {
          providers: [codexProvider, { ...claudeProvider, status: "error" as const }],
          environment: { label: "Local" },
        },
      }),
    );
    seedGitStatus(true);
    seedProject(makeProject());
    seedServerThread(makeThread({ modelSelection: claudeSelection }));
    h.realStatusBanners = true;

    const container = await mount(serverRoute);

    expect(container.textContent).toContain("Claude provider is unavailable.");
    expect(
      container
        .querySelector("[data-chat-provider-model-picker='true']")
        ?.getAttribute("aria-label"),
    ).toBe("Claude · Claude Opus 4.6");
    expect(await openPickerAndListInstances(container)).toEqual([]);
  });

  it.each([
    { label: "a disabled provider in a never-started chat", started: false, removed: false },
    { label: "a removed provider in a never-started chat", started: false, removed: true },
    { label: "a disabled provider in a started chat", started: true, removed: false },
    { label: "a removed provider in a started chat", started: true, removed: true },
  ])("explains $label and blocks Send with that reason (A6)", async ({ started, removed }) => {
    seedEnvironment(
      makeEnvironmentPresentation({
        serverConfig: {
          providers: removed
            ? [codexProvider]
            : [codexProvider, { ...claudeProvider, enabled: false, status: "disabled" as const }],
          environment: { label: "Local" },
        },
      }),
    );
    seedGitStatus(true);
    if (!removed) disableClaudeInSettings();
    seedProject(makeProject());
    seedServerThread(
      makeThread({
        modelSelection: claudeSelection,
        ...(started ? { session: claudeSession } : {}),
      }),
    );
    useComposerDraftStore.getState().setPrompt(threadRef, "hello");
    publishSeededStoreState(useComposerDraftStore);
    h.realStatusBanners = true;

    const container = await mount(serverRoute);

    expect(container.textContent).toMatch(/is not available/);
    expect(container.textContent).toContain("Settings → Providers");
    expect(container.textContent).toContain("+");
    const send = sendButton(container);
    expect(send?.getAttribute("aria-label")).toMatch(/^Send unavailable\. .*is not available/);
    const form = container.querySelector("form");
    await act(async () => {
      form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(h.commandCalls.some((call) => call.key === "thread.startTurn")).toBe(false);
    expect(
      capturedProps<Record<string, unknown>>("chatComposer")["providerBindingInstanceId"],
    ).toBe(claudeInstanceId);
  });

  it("explains an enabled provider the server reports unavailable and blocks Send (#347)", async () => {
    seedEnvironment(
      makeEnvironmentPresentation({
        serverConfig: {
          providers: [codexProvider, { ...claudeProvider, availability: "unavailable" as const }],
          environment: { label: "Local" },
        },
      }),
    );
    seedGitStatus(true);
    seedProject(makeProject());
    seedServerThread(makeThread({ modelSelection: claudeSelection, session: claudeSession }));
    useComposerDraftStore.getState().setPrompt(threadRef, "hello");
    publishSeededStoreState(useComposerDraftStore);
    h.realStatusBanners = true;

    const container = await mount(serverRoute);

    expect(container.textContent).toMatch(/is not available/);
    // It is enabled, so the banner asks for its setup to be checked, not for enabling it.
    expect(container.textContent).toContain("Check its install and sign-in");
    expect(container.textContent).not.toContain("Enable it in Settings");
    const send = sendButton(container);
    expect(send?.getAttribute("aria-label")).toMatch(/^Send unavailable\. .*is not available/);
    const form = container.querySelector("form");
    await act(async () => {
      form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(h.commandCalls.some((call) => call.key === "thread.startTurn")).toBe(false);
  });

  it("still lists every ready provider in a blank new draft, where the picker chooses the provider", async () => {
    seedTwoReadyProviders();
    seedProject(makeProject());
    const draftId = newDraftId();
    useComposerDraftStore
      .getState()
      .setLogicalProjectDraftThreadId(
        "logical-project-1",
        scopeProjectRef(environmentId, projectId),
        draftId,
        { threadId, createdAt: now, envMode: "local" },
      );
    useComposerDraftStore.getState().setModelSelection(draftId, codexSelection);
    publishSeededStoreState(useComposerDraftStore);
    const container = await mount(
      <ChatView
        environmentId={environmentId}
        threadId={threadId}
        routeKind="draft"
        draftId={draftId}
      />,
    );

    expect(new Set(await openPickerAndListInstances(container))).toEqual(
      new Set([codexInstanceId, claudeInstanceId]),
    );
    const select = capturedProps<Record<string, unknown>>("chatComposer")[
      "onProviderModelSelect"
    ] as (instanceId: ProviderInstanceId, model: string) => void;
    await act(async () => select(claudeInstanceId, "claude-opus-4-6"));
    expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.activeProvider).toBe(
      claudeInstanceId,
    );
  });

  it("keeps a started chat on its driver, where its own accounts stay switchable", async () => {
    seedEnvironment(
      makeEnvironmentPresentation({
        serverConfig: {
          providers: [codexProvider, claudeProvider, claudeWorkProvider],
          environment: { label: "Local" },
        },
      }),
    );
    seedGitStatus(true);
    enableClaudeWorkInstance();
    seedProject(makeProject());
    seedServerThread(
      makeThread({
        modelSelection: claudeSelection,
        session: {
          threadId,
          status: "ready",
          providerName: "claudeAgent",
          providerInstanceId: claudeInstanceId,
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
      }),
    );

    const container = await mount(serverRoute);

    expect(new Set(await openPickerAndListInstances(container))).toEqual(
      new Set([claudeInstanceId, claudeWorkProvider.instanceId]),
    );
  });

  it("renders environment, folder, Main checkout, and live branch below ChatComposer for a primary checkout (#428)", async () => {
    seedEnvironment(makeEnvironmentPresentation({ label: "Local" }));
    h.queryDataByKey.set("vcs.status", { isRepo: true, refName: "main" });
    seedProject(makeProject({ workspaceRoot: "/workspace/bibcode" }));
    seedServerThread(makeThread({ branch: "stale-thread-branch", worktreePath: null }));

    const container = await mount(serverRoute);

    const strip = container.querySelector('[data-testid="composer-context-strip"]');
    expect(strip).not.toBeNull();
    expect(strip?.className).toContain("pointer-events-auto");
    expect(strip?.closest("[data-chat-composer-footer]")).toBeNull();
    expect(strip?.textContent).toContain("Local");
    const folder = container.querySelector('[data-testid="composer-context-folder"]');
    const branch = container.querySelector('[data-testid="composer-context-branch"]');
    expect(folder?.className).toContain("pointer-events-auto");
    expect(branch?.className).toContain("pointer-events-auto");
    expect(folder?.textContent).toBe("bibcode");
    expect(folder?.getAttribute("title")).toBe("/workspace/bibcode");
    expect(
      container.querySelector('[data-testid="composer-context-checkout-kind"]')?.textContent,
    ).toBe("Main checkout");
    expect(branch?.textContent).toBe("main");
  });

  it("derives Worktree for a linked worktree thread (#428)", async () => {
    seedEnvironment(makeEnvironmentPresentation({ label: "Local" }));
    h.queryDataByKey.set("vcs.status", { isRepo: true, refName: "feat/worktree-row" });
    seedProject(makeProject({ workspaceRoot: "/workspace/bibcode" }));
    seedServerThread(
      makeThread({
        branch: "feat/worktree-row",
        worktreePath: "/workspace/bibcode-worktrees/feat-row",
      }),
    );

    const container = await mount(serverRoute);

    expect(container.querySelector('[data-testid="composer-context-folder"]')?.textContent).toBe(
      "feat-row",
    );
    expect(
      container.querySelector('[data-testid="composer-context-checkout-kind"]')?.textContent,
    ).toBe("Worktree");
    expect(container.querySelector('[data-testid="composer-context-branch"]')?.textContent).toBe(
      "feat/worktree-row",
    );
  });

  it("omits the branch segment when completed vcs status is detached HEAD even with a stale thread branch (#428)", async () => {
    seedEnvironment(makeEnvironmentPresentation({ label: "Local" }));
    seedProject(makeProject({ workspaceRoot: "/workspace/bibcode" }));
    seedServerThread(makeThread({ branch: "historical-branch", worktreePath: null }));
    h.queryDataByKey.set("vcs.status", { isRepo: true, refName: null });

    const container = await mount(serverRoute);

    expect(container.querySelector('[data-testid="composer-context-branch"]')).toBeNull();
  });

  it("omits the branch segment when completed vcs status is non-repo even with a stale thread branch (#428)", async () => {
    seedEnvironment(makeEnvironmentPresentation({ label: "Local" }));
    seedProject(makeProject({ workspaceRoot: "/workspace/bibcode" }));
    seedServerThread(makeThread({ branch: "historical-branch", worktreePath: null }));
    h.queryDataByKey.set("vcs.status", { isRepo: false, refName: null });

    const container = await mount(serverRoute);

    expect(container.querySelector('[data-testid="composer-context-branch"]')).toBeNull();
  });

  it("renders exactly one visible Antigravity usage-limit notice for chunk completion, reset-time enrichment, and pre-update delivery rejection (#429)", async () => {
    const countOccurrences = (text: string, needle: string) => text.split(needle).length - 1;
    const notice = "Antigravity usage limit reached. Resets at 2026-11-27 20:30 UTC (in 2h 30m).";
    const initialNotice = "Antigravity usage limit reached. Try again later or switch models.";
    const turnId = TurnId.make("turn-quota-1");

    const mountFullChat = async (thread: ReturnType<typeof makeThread>) => {
      vi.unstubAllGlobals();
      Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
      h.realChildren = true;
      h.realTimeline = true;
      seedEnvironment(makeEnvironmentPresentation({ label: "Local" }));
      seedProject(makeProject({ workspaceRoot: "/workspace/bibcode" }));
      seedServerThread(thread);
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      await act(async () => {
        root.render(serverRoute);
        await Promise.resolve();
      });
      return {
        container,
        unmount: async () => {
          await act(async () => root.unmount());
          container.remove();
        },
      };
    };

    // Case 1: quota chunk published as runtime.warning (provider.warning) + turn.completed sets
    // session.lastError -> rendered ONCE in MessagesTimeline, NOT duplicated in ThreadErrorBanner.
    const view1 = await mountFullChat(
      makeThread({
        modelSelection: {
          instanceId: ProviderInstanceId.make("antigravity"),
          model: "auto",
        },
        latestTurn: {
          turnId,
          state: "error",
          requestedAt: "2026-11-27T18:00:00.000Z",
          startedAt: "2026-11-27T18:00:00.000Z",
          completedAt: "2026-11-27T18:00:01.000Z",
          assistantMessageId: null,
        },
        session: {
          threadId,
          providerName: "Antigravity",
          status: "error",
          runtimeMode: "full-access",
          activeTurnId: null,
          updatedAt: "2026-11-27T18:00:01.000Z",
          lastError: notice,
          lastErrorClass: "provider_error",
        },
        messages: [
          {
            id: MessageId.make("user-quota-1"),
            role: "user",
            text: "Continue refactoring",
            turnId: null,
            createdAt: "2026-11-27T18:00:00.000Z",
            updatedAt: "2026-11-27T18:00:00.000Z",
            streaming: false,
          },
        ],
        activities: [
          {
            id: EventId.make("evt-quota-1"),
            tone: "warning",
            kind: "provider.warning",
            summary: "Usage limit reached",
            payload: {
              usageLimit: true,
              message: notice,
              detail: notice,
              resetsAt: "2026-11-27T20:30:00Z",
              eventType: "runtime.warning",
            },
            turnId,
            sequence: 1,
            createdAt: "2026-11-27T18:00:00.500Z",
          },
        ],
      }),
    );
    try {
      const text = view1.container.textContent ?? "";
      expect(countOccurrences(text, notice)).toBe(1);
      expect(text).toContain("Usage limit reached");
      expect(capturedProps<Record<string, unknown>>("threadErrorBanner")["error"]).toBeNull();
    } finally {
      await view1.unmount();
    }

    // Case 2: chunk without reset time followed by enriched warning with reset time on same turn
    // collapses to ONE timeline notice carrying the reset time.
    const view2 = await mountFullChat(
      makeThread({
        modelSelection: {
          instanceId: ProviderInstanceId.make("antigravity"),
          model: "auto",
        },
        latestTurn: {
          turnId,
          state: "error",
          requestedAt: "2026-11-27T18:00:00.000Z",
          startedAt: "2026-11-27T18:00:00.000Z",
          completedAt: "2026-11-27T18:00:01.000Z",
          assistantMessageId: null,
        },
        session: {
          threadId,
          providerName: "Antigravity",
          status: "error",
          runtimeMode: "full-access",
          activeTurnId: null,
          updatedAt: "2026-11-27T18:00:01.000Z",
          lastError: notice,
          lastErrorClass: "provider_error",
        },
        messages: [
          {
            id: MessageId.make("user-quota-2"),
            role: "user",
            text: "Continue refactoring",
            turnId: null,
            createdAt: "2026-11-27T18:00:00.000Z",
            updatedAt: "2026-11-27T18:00:00.000Z",
            streaming: false,
          },
        ],
        activities: [
          {
            id: EventId.make("evt-quota-2a"),
            tone: "warning",
            kind: "provider.warning",
            summary: "Usage limit reached",
            payload: {
              usageLimit: true,
              message: initialNotice,
              detail: initialNotice,
              eventType: "runtime.warning",
            },
            turnId,
            sequence: 1,
            createdAt: "2026-11-27T18:00:00.400Z",
          },
          {
            id: EventId.make("evt-quota-2b"),
            tone: "warning",
            kind: "provider.warning",
            summary: "Usage limit reached",
            payload: {
              usageLimit: true,
              message: notice,
              detail: notice,
              resetsAt: "2026-11-27T20:30:00Z",
              eventType: "runtime.warning",
            },
            turnId,
            sequence: 2,
            createdAt: "2026-11-27T18:00:00.800Z",
          },
        ],
      }),
    );
    try {
      const text = view2.container.textContent ?? "";
      expect(countOccurrences(text, notice)).toBe(1);
      expect(text).not.toContain(initialNotice);
      expect(capturedProps<Record<string, unknown>>("threadErrorBanner")["error"]).toBeNull();
    } finally {
      await view2.unmount();
    }

    // Case 3: prompt rejected with quota error before first update -> rendered ONCE on the failed
    // delivery card with Retry and Dismiss recovery controls intact, NOT duplicated in the banner.
    const view3 = await mountFullChat(
      makeThread({
        modelSelection: {
          instanceId: ProviderInstanceId.make("antigravity"),
          model: "auto",
        },
        session: {
          threadId,
          providerName: "Antigravity",
          status: "error",
          runtimeMode: "full-access",
          activeTurnId: null,
          updatedAt: "2026-11-27T18:00:01.000Z",
          lastError: notice,
          lastErrorClass: "provider_error",
        },
        messages: [
          {
            id: MessageId.make("user-quota-3"),
            role: "user",
            text: "Continue refactoring",
            turnId: null,
            createdAt: "2026-11-27T18:00:00.000Z",
            updatedAt: "2026-11-27T18:00:00.000Z",
            streaming: false,
            delivery: {
              state: "failed",
              mode: "start",
              provider: ProviderDriverKind.make("antigravity"),
              providerInstanceId: ProviderInstanceId.make("antigravity"),
              detail: notice,
            },
          },
        ],
        activities: [],
      }),
    );
    try {
      const text = view3.container.textContent ?? "";
      expect(countOccurrences(text, notice)).toBe(1);
      expect(text).toContain("Delivery failed");
      const buttonLabels = [...view3.container.querySelectorAll("button")].map(
        (button) => button.textContent?.trim() ?? "",
      );
      expect(buttonLabels).toContain("Retry");
      expect(buttonLabels).toContain("Dismiss");
      expect(capturedProps<Record<string, unknown>>("threadErrorBanner")["error"]).toBeNull();
    } finally {
      await view3.unmount();
    }

    // Case 4: subsequent tool calls / session.exited rows never hide the quota notice inside
    // work-group overflow, AND verbose chat renders the notice ONCE (never duplicated in `<pre>`).
    const prevSettings = h.settings;
    for (const verboseChat of [false, true]) {
      h.settings = { ...prevSettings, verboseChat };
      const view4 = await mountFullChat(
        makeThread({
          modelSelection: {
            instanceId: ProviderInstanceId.make("antigravity"),
            model: "auto",
          },
          latestTurn: {
            turnId,
            state: "error",
            requestedAt: "2026-11-27T18:00:00.000Z",
            startedAt: "2026-11-27T18:00:00.000Z",
            completedAt: "2026-11-27T18:00:02.000Z",
            assistantMessageId: null,
          },
          session: {
            threadId,
            providerName: "Antigravity",
            status: "error",
            runtimeMode: "full-access",
            activeTurnId: null,
            updatedAt: "2026-11-27T18:00:02.000Z",
            lastError: notice,
            lastErrorClass: "provider_error",
          },
          messages: [
            {
              id: MessageId.make("user-quota-4"),
              role: "user",
              text: "Continue refactoring",
              turnId: null,
              createdAt: "2026-11-27T18:00:00.000Z",
              updatedAt: "2026-11-27T18:00:00.000Z",
              streaming: false,
            },
          ],
          activities: [
            {
              id: EventId.make("evt-quota-4-warning"),
              tone: "warning",
              kind: "provider.warning",
              summary: "Usage limit reached",
              payload: {
                usageLimit: true,
                message: notice,
                detail: notice,
                resetsAt: "2026-11-27T20:30:00Z",
                eventType: "runtime.warning",
              },
              turnId,
              sequence: 1,
              createdAt: "2026-11-27T18:00:00.500Z",
            },
            {
              id: EventId.make("evt-quota-4-tool"),
              tone: "tool",
              kind: "tool.completed",
              summary: "Shell completed",
              payload: {
                itemType: "command_execution",
                detail: "ls",
                status: "completed",
              },
              turnId,
              sequence: 2,
              createdAt: "2026-11-27T18:00:01.000Z",
            },
            {
              id: EventId.make("evt-quota-4-exit"),
              tone: "info",
              kind: "provider.session",
              summary: "Session ended",
              payload: {
                reason: "Antigravity session closed",
                eventType: "session.exited",
              },
              turnId: null,
              sequence: 3,
              createdAt: "2026-11-27T18:00:02.000Z",
            },
          ],
        }),
      );
      try {
        const text = view4.container.textContent ?? "";
        expect(countOccurrences(text, notice)).toBe(1);
        expect(capturedProps<Record<string, unknown>>("threadErrorBanner")["error"]).toBeNull();
      } finally {
        await view4.unmount();
      }
    }
    h.settings = prevSettings;
  });

  describe("right-panel fixed icon bar lazy mounting, terminal capacity, D6 fallback, and v11 overflow cleanup (#426)", () => {
    it("mounts zero inactive surface bodies and opens zero terminal or preview sessions when opened empty", () => {
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      useRightPanelStore.getState().toggleVisibility(threadRef);
      publishSeededStoreState(useRightPanelStore);

      const markup = renderServerRoute();

      expect(markup).toContain('data-mock="right-panel-tabs"');
      expect(markup).not.toContain('data-mock="thread-terminal-panel"');
      expect(markup).not.toContain('data-mock="diff-panel"');
      expect(markup).not.toContain('data-mock="source-control-panel"');
      expect(markup).not.toContain('data-mock="file-preview-panel"');
      expect(h.commandCalls.filter((call) => call.key === "terminal.open")).toHaveLength(0);
      expect(h.commandCalls.filter((call) => call.key === "preview.open")).toHaveLength(0);
      const rightPanel = capturedProps<Record<string, unknown>>("rightPanelTabs");
      expect(rightPanel["activeSurfaceId"]).toBeNull();
      expect(rightPanel["surfaces"]).toEqual([]);
    });

    it("reuses the singleton terminal on repeated Terminal icon clicks and enforces the 4-pane cap on New terminal", () => {
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      useRightPanelStore.getState().toggleVisibility(threadRef);
      publishSeededStoreState(useRightPanelStore);

      renderServerRoute();
      const rightPanel = capturedProps<Record<string, unknown>>("rightPanelTabs");
      const onSelectTerminal = rightPanel["onSelectTerminal"] as () => void;

      // First click opens one shell; repeated icon clicks never open extra shells.
      onSelectTerminal();
      onSelectTerminal();
      onSelectTerminal();
      expect(h.commandCalls.filter((call) => call.key === "terminal.open")).toHaveLength(1);
      const terminalSurfaces = (
        useRightPanelStore.getState().byThreadKey[scopedThreadKey(threadRef)]?.surfaces ?? []
      ).filter((surface) => surface.kind === "terminal");
      expect(terminalSurfaces).toHaveLength(1);
      expect(terminalSurfaces[0]?.id).toBe("terminal");

      // Re-render with terminal active to capture onNewTerminal from PersistentThreadTerminalPanel.
      publishSeededStoreState(useRightPanelStore);
      renderServerRoute();
      const terminalProps = capturedProps<Record<string, unknown>>("threadTerminalPanel");
      const onNewTerminal = terminalProps["onNewTerminal"] as () => void;

      // Split up to 4 panes, then verify a 5th call never opens an extra server session.
      onNewTerminal();
      onNewTerminal();
      onNewTerminal();
      onNewTerminal();
      onNewTerminal();
      expect(h.commandCalls.filter((call) => call.key === "terminal.open")).toHaveLength(4);
      const afterCap = useRightPanelStore
        .getState()
        .byThreadKey[scopedThreadKey(threadRef)]?.surfaces.find(
          (surface) => surface.kind === "terminal",
        );
      expect(afterCap?.kind === "terminal" ? afterCap.terminalIds : []).toHaveLength(4);
    });

    it("falls back to an available singleton with active id and body when closing the last Browser tab (D6)", async () => {
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      h.previewState = {
        ...h.previewState,
        activeTabId: "tab-only",
        sessions: {
          "tab-only": {
            threadId,
            tabId: "tab-only",
            navStatus: { _tag: "Success", url: "https://example.test/", title: "Preview" },
            canGoBack: false,
            canGoForward: false,
            updatedAt: "2026-11-27T18:00:00.000Z",
          },
        },
      };
      useRightPanelStore.getState().openBrowser(threadRef, "tab-only");
      publishSeededStoreState(useRightPanelStore);

      await mount(serverRoute);
      const rightPanel = capturedProps<Record<string, unknown>>("rightPanelTabs");
      const onCloseSurface = rightPanel["onCloseSurface"] as (surface: {
        id: string;
        kind: "preview";
        resourceId: string;
      }) => void;
      await act(async () => {
        onCloseSurface({ id: "browser:tab-only", kind: "preview", resourceId: "tab-only" });
        publishSeededStoreState(useRightPanelStore);
      });

      const nextState = useRightPanelStore.getState().byThreadKey[scopedThreadKey(threadRef)];
      expect(nextState?.isOpen).toBe(true);
      expect(nextState?.activeSurfaceId).toBe("files");
      const nextRightPanel = capturedProps<Record<string, unknown>>("rightPanelTabs");
      expect(nextRightPanel["activeSurfaceId"]).toBe("files");
      expect(nextRightPanel["children"]).not.toBeNull();
    });

    it("retires v11 migrated overflow terminal IDs on mount", async () => {
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      useRightPanelStore.setState({
        migratedOverflowTerminalIdsByThreadKey: {
          [scopedThreadKey(threadRef)]: ["term-overflow-1", "term-overflow-2"],
        },
      });
      publishSeededStoreState(useRightPanelStore);

      await mount(serverRoute);
      await act(async () => {
        await Promise.resolve();
      });
      const closedIds = h.commandCalls
        .filter((call) => call.key === "terminal.close")
        .map((call) => (call.input as { input: { terminalId: string } }).input.terminalId);
      expect(closedIds).toEqual(expect.arrayContaining(["term-overflow-1", "term-overflow-2"]));
      expect(useRightPanelStore.getState().consumeMigratedOverflowTerminalIds(threadRef)).toEqual(
        [],
      );
    });

    it("never retires a background Terminal when bulk-closing dynamic file tabs, and preserves child Diff on Diff icon click", async () => {
      seedEnvironment(makeEnvironmentPresentation());
      seedProject(makeProject());
      seedServerThread(makeThread());
      seedGitStatus(true);
      const childThreadId = ThreadId.make("child-thread-1");
      useRightPanelStore.getState().openFile(threadRef, "src/a.ts");
      useRightPanelStore.getState().openTerminal(threadRef, "term-keep-alive");
      useRightPanelStore.getState().openDiff(threadRef, childThreadId);
      useRightPanelStore.getState().openFile(threadRef, "src/b.ts");
      publishSeededStoreState(useRightPanelStore);

      await mount(serverRoute);
      const rightPanel = capturedProps<Record<string, unknown>>("rightPanelTabs");
      const onCloseToRight = rightPanel["onCloseSurfacesToRight"] as (surface: {
        id: string;
        kind: "file";
        relativePath: string;
        revealLine: null;
        revealRequestId: number;
      }) => void;
      await act(async () => {
        onCloseToRight({
          id: "file:src/a.ts",
          kind: "file",
          relativePath: "src/a.ts",
          revealLine: null,
          revealRequestId: 0,
        });
        publishSeededStoreState(useRightPanelStore);
      });

      expect(h.commandCalls.filter((call) => call.key === "terminal.close")).toHaveLength(0);
      const surfacesAfter =
        useRightPanelStore.getState().byThreadKey[scopedThreadKey(threadRef)]?.surfaces ?? [];
      expect(surfacesAfter.some((surface) => surface.kind === "terminal")).toBe(true);
      expect(surfacesAfter.some((surface) => surface.id === "file:src/b.ts")).toBe(false);

      const onSelectDiff = rightPanel["onSelectDiff"] as () => void;
      await act(async () => {
        onSelectDiff();
        publishSeededStoreState(useRightPanelStore);
      });
      const diffSurface = useRightPanelStore
        .getState()
        .byThreadKey[scopedThreadKey(threadRef)]?.surfaces.find(
          (surface) => surface.kind === "diff",
        );
      expect(diffSurface).toEqual({ id: "diff", kind: "diff", threadId: childThreadId });
    });

    it.each([
      ["antigravity", "Antigravity sent an update that was too large to display"],
      ["cursor", "Cursor sent an update that was too large to display"],
      ["grok", "Grok sent an update that was too large to display"],
    ] as const)(
      "renders oversized-update continuation copy from a server thread snapshot with lastErrorReason line_too_long (%s)",
      async (providerName, expectedAttribution) => {
        const expectedBody =
          "The agent sent a single update larger than BiBCode's 8 MiB limit, so this turn stopped. Send your next message to continue.";
        vi.unstubAllGlobals();
        Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
        h.realChildren = true;
        try {
          for (const rawLastError of [
            expectedBody,
            "Provider event stream ended unexpectedly: BiBCode lost its connection",
            null,
          ]) {
            seedEnvironment(makeEnvironmentPresentation({ label: "Local" }));
            seedProject(makeProject({ workspaceRoot: "/workspace/bibcode" }));
            seedServerThread(
              makeThread({
                modelSelection: {
                  instanceId: ProviderInstanceId.make(providerName),
                  model: "auto",
                },
                session: {
                  threadId: ThreadId.make("thread-1"),
                  providerName,
                  status: "error",
                  runtimeMode: "full-access",
                  activeTurnId: null,
                  updatedAt: "2026-11-30T18:00:02.000Z",
                  lastError: rawLastError,
                  lastErrorClass: "transport_error",
                  lastErrorReason: "line_too_long",
                },
              }),
            );
            const container = document.createElement("div");
            document.body.append(container);
            const root = createRoot(container);
            await act(async () => {
              root.render(serverRoute);
              await Promise.resolve();
            });
            try {
              const text = container.textContent ?? "";
              expect(text).toContain(expectedAttribution);
              expect(text).toContain(expectedBody);
              expect(text).not.toContain("lost its connection");
              expect(text).not.toContain("—");
            } finally {
              await act(async () => root.unmount());
              container.remove();
            }
          }
        } finally {
          h.realChildren = false;
        }
      },
    );

    it("keeps connection-lost banner copy for transport_error without lastErrorReason (older servers)", async () => {
      vi.unstubAllGlobals();
      Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
      h.realChildren = true;
      try {
        seedEnvironment(makeEnvironmentPresentation({ label: "Local" }));
        seedProject(makeProject({ workspaceRoot: "/workspace/bibcode" }));
        seedServerThread(
          makeThread({
            modelSelection: {
              instanceId: ProviderInstanceId.make("antigravity"),
              model: "auto",
            },
            session: {
              threadId: ThreadId.make("thread-1"),
              providerName: "antigravity",
              status: "error",
              runtimeMode: "full-access",
              activeTurnId: null,
              updatedAt: "2026-11-30T18:00:02.000Z",
              lastError: "Provider event stream ended unexpectedly.",
              lastErrorClass: "transport_error",
            },
          }),
        );
        const container = document.createElement("div");
        document.body.append(container);
        const root = createRoot(container);
        await act(async () => {
          root.render(serverRoute);
          await Promise.resolve();
        });
        try {
          const text = container.textContent ?? "";
          expect(text).toContain("BiBCode lost its connection to Antigravity");
          expect(text).toContain("Provider event stream ended unexpectedly.");
        } finally {
          await act(async () => root.unmount());
          container.remove();
        }
      } finally {
        h.realChildren = false;
      }
    });
  });
});
