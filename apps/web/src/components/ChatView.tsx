import { attachmentAdmissionOwner } from "../state/attachmentAdmissions";
import { CENTER_PANEL_RESIZE_END_EVENT } from "~/centerPanelResize";
import {
  type AgentSessionOpenMode,
  type ApprovalRequestId,
  type CheckpointRevertMode,
  type DefaultAgentSelection,
  DEFAULT_MODEL,
  defaultInstanceIdForDriver,
  type EnvironmentId,
  type MessageId,
  type ModelSelection,
  type ProjectScript,
  type ProjectId,
  type PendingRequestDisposition,
  type ProviderApprovalDecision,
  ProviderInstanceId,
  type PullRequestsProviderKind,
  type ServerProvider,
  type SourceControlProviderKind,
  type ResolvedKeybindingsConfig,
  type ScopedThreadRef,
  type SendRequest,
  type ThreadId,
  type TurnId,
  type KeybindingCommand,
  type OrchestrationReasoning,
  OrchestrationThreadActivity,
  ProviderInteractionMode,
  CODEX_AUTO_MODEL,
  ProviderDriverKind,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  RuntimeMode,
  UploadError,
  RpcResponseTooLargeError,
} from "@bibcode/contracts";
import {
  describeUnavailableEnvironment,
  selectQueuedMessages,
  deriveQueuedCardStatus,
  deliveryOffersRetry,
  deliveryProviderLabel,
  findBlockingDelivery,
  waitsBehind,
  shouldEnqueueOnSend,
  composerPhaseWhileCompacting,
  isQueuedTimelineMessage,
} from "./ChatView.logic";
import { queuedMessageCache } from "./chat/queuedMessageCache";
import { mergeQueuedMessageIntoDraft } from "./chat/restoreQueuedMessage";
import { PanelDiffPendingState } from "./chat/PanelDiffPendingState";
import { ComposerContextStrip, deriveComposerContextStripState } from "./chat/ComposerContextStrip";
import { RightPanelThreadContext } from "./chat/rightPanelThread";
import {
  attachmentUploadFailureCopy,
  type PendingAttachmentUpload,
} from "./chat/AttachmentUploadNotice";
import {
  UploadClientError,
  type StartThreadTurnInput,
  type AttachmentAdmissionAuthority,
} from "@bibcode/client-runtime/operations";
import { RpcClientError } from "effect/rpc";
import { EnvironmentRpcUnavailableError } from "@bibcode/client-runtime/rpc";
import {
  prepareTurnAttachments,
  mergeInterruptedComposerContent,
  reusableStagedAttachmentAttempt,
} from "./ChatView.logic";
import {
  type EnvironmentConnectionPresentation,
  isConnectionUnavailable,
} from "@bibcode/client-runtime/connection";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@bibcode/client-runtime/environment";
import {
  applyClaudePromptEffortPrefix,
  replacedRetiredCodexModel,
  retiredCodexSessionDefault,
  resolvePromptInjectedEffort,
} from "@bibcode/shared/model";
import { canonicalizeLegacyComposerFileReferences } from "@bibcode/shared/composerReferences";
import { resolveProviderSessionDefault } from "@bibcode/shared/providerSessionDefaults";
import { CHAT_LIST_ANCHOR_OFFSET } from "@bibcode/shared/chatList";
import { projectScriptCwd, projectScriptRuntimeEnv } from "@bibcode/shared/projectScripts";
import { truncate } from "@bibcode/shared/String";
import { resolveTerminalSessionLabel } from "@bibcode/shared/terminalLabels";
import { Debouncer } from "@tanstack/react-pacer";
import { useAtomValue } from "@effect/atom-react";
import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
  type ReactNode,
  useSyncExternalStore,
} from "react";
import {
  CLIPBOARD_COPY_FAILED_DESCRIPTION,
  isClipboardTextWriteSupported,
  writeTextToClipboard,
} from "../hooks/useCopyToClipboard";
import { useNavigate } from "@tanstack/react-router";
import {
  isAtomCommandInterrupted,
  mapAtomCommandResult,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@bibcode/client-runtime/state/runtime";
import { threadHasMessages } from "@bibcode/client-runtime/state/thread-history";
import {
  selectWorktreeCatalogCapabilityPolicy,
  selectWorktreeWorkspaceActionsAvailable,
} from "@bibcode/client-runtime/state/worktrees";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { isDesktopHost } from "../env";
import { readLocalApi } from "../localApi";
import { useDiffPanelStore } from "../diffPanelStore";
import {
  parseComposerSideChatCommand,
  parseStandaloneComposerBiBCodeAction,
} from "../composer-logic";
import { resolveSideChatAvailability } from "../sideChatAvailability";
import { composeSideChatBringBack } from "../sideChatBringBack";
import { SideChatBringBack } from "./chat/SideChatBringBack";
import { buildPanelMenuModel, PROVIDER_NOT_READY_REASON } from "./chat/ChatHeaderPanelMenu.logic";
import {
  derivePendingApprovals,
  derivePendingUserInputs,
  derivePhase,
  deriveTimelineEntries,
  deriveActiveWorkStartedAt,
  deriveActivePlanState,
  findSidebarProposedPlan,
  findLatestProposedPlan,
  deriveReasoningWorkEntries,
  deriveWorkLogEntries,
  hasActionableProposedPlan,
  isLatestTurnSettled,
  isSessionErrorShownInline,
} from "../session-logic";
import { type LegendListRef } from "@legendapp/list/react";
import {
  getAnchoredTurnMetrics,
  getSentRowLandingDelta,
  bindTimelineTakeoverListeners,
  type TimelineListPosition,
  type TimelineTakeoverInput,
  getTimelinePageScrollOffset,
  listMovedAwayFromEnd,
  rowToggleNeedsEndReveal,
  timelineScrollAnimates,
  type TimelineScrollMode,
} from "./chat/timelineScrollAnchoring";
import {
  buildPartialPendingUserInputSubmission,
  buildPendingUserInputAnswers,
  clearPendingUserInputDraft,
  derivePendingUserInputProgress,
  findFirstUnansweredPendingUserInputQuestionIndex,
  loadPendingUserInputDraft,
  migrateLegacyPendingUserInputDraftsForThread,
  pendingUserInputDraftKey,
  pendingUserInputOpeningId,
  pendingUserInputStateKey,
  providerSupportsPendingUserInputCancel,
  prunePendingUserInputDraftsForThread,
  savePendingUserInputDraft,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "../pendingUserInput";
import { useUiStateStore } from "../uiStateStore";
import {
  buildPlanImplementationThreadTitle,
  buildPlanImplementationPrompt,
  resolvePlanFollowUpSubmission,
} from "../proposedPlan";
import {
  DEFAULT_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  MAX_TERMINALS_PER_GROUP,
  type ChatMessage,
  type SessionPhase,
  type Thread,
  type TurnDeliveryResolutionAction,
  type TurnDiffSummary,
} from "../types";
import type { UserInputResponseDisposition } from "@bibcode/contracts";
import { useTheme } from "../hooks/useTheme";
import { slotTheme } from "../themes/customThemes";
import {
  mergeTerminalSpawnEnv,
  resolveTerminalPalette,
  resolveTerminalThemeMode,
  usesPersistentWindowsConsoleTheme,
  type TerminalThemeMode,
} from "./terminalTheme";
import { useTurnDiffSummaries } from "../hooks/useTurnDiffSummaries";
import { isCommandPaletteOpen } from "../commandPaletteContext";
import { buildTemporaryWorktreeBranchName } from "@bibcode/shared/git";
import { useLatestHandler } from "../hooks/useLatestHandler";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { resolveProviderSessionSelectionForInstance } from "../providerSessionSelection";
import { formatProviderSlugLabel } from "../providerModels";
import {
  ACTIVITY_DOCK_COMPACT_MEDIA_QUERY,
  RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY,
} from "../rightPanelLayout";
import {
  isDynamicRightPanelSurface,
  readPersistedRightPanelOverflowCheck,
  resolveFallbackSingletonKind,
  selectActiveRightPanel,
  selectActiveRightPanelSurface,
  selectThreadRightPanelState,
  type EmbeddedPipelineViewState,
  type FallbackSingletonKind,
  type RightPanelSurface,
  useRightPanelStore,
} from "../rightPanelStore";
import {
  type CenterSurface,
  type CenterTerminalPlacement,
  HOST_SURFACE_ID,
  selectFocusedCenterSurface,
  selectFocusedCenterPanelGroup,
  selectThreadCenterPanelState,
  type ThreadCenterPanelState,
  type OpenTerminalPanelOptions,
  revealTerminalSurface,
  useCenterPanelStore,
} from "../centerPanelStore";
import {
  findCenterPanelGroupEdges,
  type CenterPanelDropRequest,
  type CenterPanelLayoutPath,
} from "../centerPanelLayout";
import {
  CODE_REVIEW_SEND_FAILED_TITLE,
  type PromptedPanelResult,
  takeComposerFocusRequest,
  useCenterPanelActions,
} from "../centerPanelActions";
import { markChatPanelSent } from "../centerPanelClose";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
  providerDriverLabel,
  type ProviderInstanceEntry,
} from "../providerInstances";
import {
  CenterPanelWorkspace,
  type CenterPanelWorkspaceHandle,
  type CenterPanelWorkspaceProps,
} from "./CenterPanelWorkspace";
import {
  createCenterTerminal,
  type CenterTerminalCreationResult,
  type CenterTerminalLaunch,
  type CenterTerminalSessionCommandResult,
} from "../centerTerminalActions";
import { reserveTerminalId, type TerminalIdReservation } from "../terminalIdReservations";
import { retireTerminalSession, type TerminalRetirementTarget } from "../terminalRetirement";
import type { CenterPanelSurfaceRenderContext } from "./CenterPanelSurfaceHosts";
import { CenterTerminalPanel } from "./CenterTerminalPanel";
import {
  isPreviewSupportedInRuntime,
  setActivePreviewTab,
  useThreadPreviewState,
} from "../previewStateStore";
import { addBrowserSurface } from "./preview/addBrowserSurface";
import { closePreviewSession } from "./preview/closePreviewSession";
import { subscribePreviewAction } from "./preview/previewActionBus";
import { getConfiguredPreviewUrls } from "./preview/previewEmptyStateLogic";
import { RightPanelTabs } from "./RightPanelTabs";
import { useDevicePreviewsAvailability } from "./device/deviceAvailability";
import { DiffWorkerPoolProvider } from "./DiffWorkerPoolProvider";
import {
  resolveShortcutCommand,
  shortcutLabelForCommand,
  shouldOpenChatFind,
  shouldStartCodeReview,
} from "../keybindings";
import PlanSidebar from "./PlanSidebar";
import ThreadTerminalPanel, {
  enqueueTerminalInput,
  releaseTerminalUiResources,
} from "./ThreadTerminalPanel";
import { ChevronDownIcon, TriangleAlertIcon, WifiOffIcon } from "lucide-react";
import { cn, randomHex, randomUUID } from "~/lib/utils";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { decodeProjectScriptKeybindingRule } from "~/lib/projectScriptKeybindings";
import { type NewProjectScriptInput } from "./ProjectScriptsControl";
import {
  commandForProjectScript,
  nextProjectScriptId,
  projectScriptIdFromCommand,
} from "~/projectScripts";
import { newCommandId, newDraftId, newMessageId, newThreadId } from "~/lib/utils";
import { getProviderModelCapabilities, resolveSelectableProvider } from "../providerModels";
import {
  readEnvironmentServerSettings,
  useEnvironmentSettings,
  useUpdateEnvironmentSettings,
} from "../hooks/useSettings";
import { readTerminalFittedSize } from "./terminalSizing";
import { worktreeEnvironment } from "../state/worktrees";
import { resolveAppModelSelectionForInstance } from "../modelSelection";
import { resolveThreadProviderBinding } from "../threadProviderBinding";
import { getTerminalFocusOwner } from "../lib/terminalFocus";
import { DesktopPreviewTabHosts } from "../browser/DesktopPreviewTabHosts";
import {
  deriveLogicalProjectKeyFromSettings,
  projectDraftFallbackKeys,
  selectProjectGroupingSettings,
} from "../logicalProject";
import { buildDraftThreadRouteParams, buildThreadRouteParams } from "../threadRoutes";
import {
  type ComposerAttachment,
  type DraftThreadEnvMode,
  composerTargetsShareDraft,
  resolveComposerRestoreTarget,
  useComposerDraftStore,
  type DraftId,
} from "../composerDraftStore";
import {
  appendTerminalContextsToPrompt,
  formatTerminalContextLabel,
  type TerminalContextDraft,
  type TerminalContextSelection,
} from "../lib/terminalContext";
import {
  appendElementContextsToPrompt,
  type ElementContextDraft,
  formatElementContextLabel,
} from "../lib/elementContext";
import { appendPreviewAnnotationPrompt } from "../lib/previewAnnotation";
import { appendReviewCommentsToPrompt, type ReviewCommentContext } from "../reviewCommentContext";
import { environmentCatalog } from "../connection/catalog";
import { readCurrentEnvironmentPresentationPolicy } from "../connection/currentEnvironmentPresentation";
import { environmentConnectionActions } from "../connection/environmentPresentationPolicy";
import { useKnownTerminalSessions, useThreadRunningTerminalIds } from "../state/terminalSessions";
import { projectEnvironment } from "../state/projects";
import { useEnvironmentQuery } from "../state/query";
import { useProviderCapabilities } from "../state/providerCapabilities";
import {
  primaryServerAvailableEditorsAtom,
  primaryServerKeybindingsAtom,
  serverEnvironment,
} from "../state/server";
import { terminalEnvironment } from "../state/terminal";
import { runOlderHistoryLoad } from "../state/olderHistoryLoad";
import { threadEnvironment, useThreadFindLoadState, useThreadOlderHistory } from "../state/threads";
import { orchestrationEnvironment } from "../state/orchestration";
import { RevertCheckpointDialog } from "./chat/RevertCheckpointDialog";
import {
  buildRevertCheckpointDialog,
  isSameRevertTarget,
  type PendingRevert,
  pendingRevertFor,
  type RevertTarget,
} from "./chat/RevertCheckpointDialog.logic";
import { vcsEnvironment } from "../state/vcs";
import { useEnvironments, usePrimaryEnvironment } from "../state/environments";
import { readThreadShell, useProject, useThread, useThreadProposedPlans } from "../state/entities";
import {
  useCancelSendRequest,
  useDismissSendRequest,
  useGetHandoffText,
  useGetTerminalOutput,
  useSendRequest,
  useSendRequests,
} from "../state/sendRequests";
import { ChatSendToAgentControl } from "./sendToAgent/ChatSendToAgentControl";
import {
  TerminalSendToAgentContext,
  type TerminalSendToAgentServices,
} from "./sendToAgent/TerminalSendComposer";
import {
  isAiTerminal,
  makeTerminalOutputLoader,
  shouldActivateSendPanel,
} from "./sendToAgent/terminalSource.logic";
import {
  describeRowActionFailure,
  selectRowsForThread,
  SendRequestRows,
} from "./sendToAgent/SendRequestRow";
import { AnswerNotice } from "./sendToAgent/AnswerNotice";
import type { OpenSendTarget } from "./sendToAgent/useSendTargetOpener";
import { buildSecondOpinionContent } from "./sendToAgent/attachments.logic";
import {
  buildHandOffContent,
  buildTakeOverContent,
  type HandoffLoader,
} from "./sendToAgent/handoff.logic";
import { buildReviewPreviewContent } from "./sendToAgent/ReviewScopePicker";
import {
  buildReviewContent,
  buildReviewScopeOptions,
  reviewPanelProviders,
  type StartNewPanelReviewInput,
} from "./sendToAgent/review.logic";
import {
  sendChoiceKey,
  type NewPanelProvider,
  type PreviewContent,
  type SendChoice,
} from "./sendToAgent/sendToAgent.logic";
import { environmentShell } from "../state/shell";
import { ChatComposer, type ChatComposerHandle } from "./chat/ChatComposer";
import { ComposerHistoryMenu, type ImportedSessionThread } from "./chat/ComposerHistoryMenu";
import { historyUnavailableReason } from "./chat/ComposerHistoryMenu.logic";
import { useOpenInPreferredEditor } from "../editorPreferences";
import { joinWorkspacePath } from "./files/FileTreeContextMenu.logic";
import type { GitManagerReviewLauncher } from "./gitManager/branches/GitManagerBranchContextMenu";
import { ExpandedImageDialog } from "./chat/ExpandedImageDialog";
import { PullRequestThreadDialog } from "./PullRequestThreadDialog";
import { MessagesTimeline, type TimelineOlderHistory } from "./chat/MessagesTimeline";
import { ChatHeaderActions } from "./chat/ChatHeaderActions";
import {
  type ProviderTerminalAction,
  describeInstructionsRefusal,
  resolveProviderReviewTerminalAction,
} from "./chat/providerTerminalActions";
import { buildProviderAgentActions } from "./chat/providerAgentActions";
import {
  CODE_REVIEW_DRAFT_REASON,
  CODE_REVIEW_SERVER_UPDATE_REASON,
  CODE_REVIEW_UNLISTED_REASON,
  buildCodeReviewMenuReviewers,
  codeReviewGuardLine,
  resolveCodeReviewChatModes,
  resolveCodeReviewModelSelection,
  resolveCodeReviewPrompt,
  resolveSavedCodeReviewer,
} from "../codeReview";
import {
  type CodeReviewScope,
  resolveCodeReviewButtonState,
  resolveCodeReviewScope,
} from "./SourceControlPanel.logic";
import { PanelLayoutControls, RightPanelMaximizeControl } from "./chat/PanelLayoutControls";
import { type ExpandedImagePreview } from "./chat/ExpandedImagePreview";
import { ChatPanelOpeningState, NoActiveThreadState } from "./NoActiveThreadState";
import { resolveEffectiveEnvMode } from "./BranchToolbar.logic";
import { ProviderStatusBanner } from "./chat/ProviderStatusBanner";
import { ThreadErrorBanner, type ThreadErrorAction } from "./chat/ThreadErrorBanner";
import { openThreadFindForTarget } from "./chat/threadFind/useThreadFind";
import { ComposerBannerStack, type ComposerBannerStackItem } from "./chat/ComposerBannerStack";
import {
  buildExpiredTerminalContextToastCopy,
  buildLocalDraftThread,
  buildThreadTurnInterruptInput,
  collectUserMessageBlobPreviewUrls,
  createLocalDispatchSnapshot,
  deriveComposerSendState,
  findActiveDeliveryMessage,
  findLastCancellableDeliveryMessage,
  hasServerAcknowledgedLocalDispatch,
  getStartedThreadModelChangeBlockReason,
  LAST_INVOKED_SCRIPT_BY_PROJECT_KEY,
  LastInvokedScriptByProjectSchema,
  type LocalDispatchSnapshot,
  PullRequestDialogState,
  cloneComposerAttachmentForRetry,
  resolveCenterPanelLaunchContext,
  isAgentActivityScopeEnabled,
  resolveActivityScope,
  resolveSendEnvMode,
  revokeBlobPreviewUrl,
  revokeUserMessagePreviewUrls,
  formatSessionLastError,
  threadErrorAttribution,
  threadErrorCompactAction,
  COMPACT_CONVERSATION_COMMAND,
  isChatSurfaceFocus,
  waitForStartedServerThread,
} from "./ChatView.logic";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useComposerHandleContext } from "../composerHandleContext";
import { sanitizeThreadErrorMessage } from "~/rpc/transportError";
import { RightPanelSheet } from "./RightPanelSheet";
import { ActivityPane } from "./activity/ActivityPane";
import type { ActivityStateTarget } from "./activity/ActivityPaneBinding";
import { previewEnvironment } from "../state/preview";
import { useAtomCommand } from "../state/use-atom-command";
import { Button } from "./ui/button";
import {
  buildVersionMismatchDismissalKey,
  dismissVersionMismatch,
  isVersionMismatchDismissed,
  resolveServerConfigVersionMismatch,
} from "../versionSkew";
import { useAssetUrls } from "../assets/assetUrls";
import type { FileCommentAnnotationGroup } from "./files/fileCommentAnnotations";
import type { FileEditingSession } from "./files/fileEditingSession";
import { FileEditingSessionRegistry } from "./files/fileEditingSessionRegistry";
import { ProjectFilesPreloader } from "./files/ProjectFilesPreloader";

const ATTACHMENT_ONLY_BOOTSTRAP_PROMPT =
  "[User attached one or more files without additional text. Respond using the conversation context and the attachments.]";
const EMPTY_ACTIVITIES: OrchestrationThreadActivity[] = [];
const EMPTY_REASONING: ReadonlyArray<OrchestrationReasoning> = [];
const EMPTY_PROVIDERS: ServerProvider[] = [];
const EMPTY_PROVIDER_SKILLS: ServerProvider["skills"] = [];
const EMPTY_PENDING_USER_INPUT_ANSWERS: Record<string, PendingUserInputDraftAnswer> = {};
const PreviewPanel = lazy(() =>
  import("./preview/PreviewPanel").then((module) => ({ default: module.PreviewPanel })),
);
const DiffPanel = lazy(() => import("./DiffPanel"));
const SourceControlPanel = lazy(() => import("./SourceControlPanel"));
/** Hosts with a terminal review being opened, so a double click opens one (#293). */
const pendingTerminalReviewHosts = new Set<string>();
const EMPTY_SEND_CONTENT: PreviewContent = { leadIn: "", attachments: [] };
const PANEL_NOT_OPENED: PromptedPanelResult = {
  threadId: null,
  created: false,
  messageId: null,
  sent: "not-sent",
};
const FilePreviewPanel = lazy(() => import("./files/FilePreviewPanel"));
const DevicePanel = lazy(() =>
  import("./device/DevicePanel").then((module) => ({ default: module.DevicePanel })),
);
const PullRequestPanelSurface = lazy(() =>
  import("./pullRequests/PullRequestPanelSurface").then((module) => ({
    default: module.PullRequestPanelSurface,
  })),
);
const GitManagerPanel = lazy(() =>
  import("./gitManager/GitManagerPanel").then((module) => ({
    default: module.GitManagerPanel,
  })),
);
const PipelinesPanel = lazy(() =>
  import("./pipelines/PipelinesPanel").then((module) => ({
    default: module.PipelinesPanel,
  })),
);
const EMPTY_PENDING_FILE_SURFACE_IDS: ReadonlySet<string> = new Set();

/** Adds or removes one file surface id in a project's set, keeping identities when unchanged. */
function setProjectFileSurfaceFlag(
  currentByProject: ReadonlyMap<string, ReadonlySet<string>>,
  projectKey: string,
  relativePath: string,
  flagged: boolean,
): ReadonlyMap<string, ReadonlySet<string>> {
  const current = currentByProject.get(projectKey) ?? EMPTY_PENDING_FILE_SURFACE_IDS;
  const surfaceId = `file:${relativePath}`;
  if (current.has(surfaceId) === flagged) return currentByProject;
  const next = new Set(current);
  if (flagged) next.add(surfaceId);
  else next.delete(surfaceId);
  const nextByProject = new Map(currentByProject);
  if (next.size === 0) nextByProject.delete(projectKey);
  else nextByProject.set(projectKey, next);
  return nextByProject;
}
/**
 * How many times, two frames apart, a follow toward an anchored turn's end looks again when
 * LegendList clamped it to a content height it had not laid out yet.
 */
const TIMELINE_END_FOLLOW_RECHECKS = 6;
/**
 * How long a sent row's landing may keep measuring once its glide stops, how many landings it
 * may ask for in that time, and how long each may wait: LegendList holds a scroll up to 800 ms
 * while rows settle and finishes it 100 ms later.
 */
const SENT_ROW_LANDING_MAX_MS = 2_000;
const SENT_ROW_LANDING_ATTEMPTS = 20;
const SENT_ROW_LANDING_ATTEMPT_MS = 1_000;
/**
 * The sent row's glide eases toward the row's offset: each frame covers the share of the remaining
 * distance that time constant gives the time since the last frame, and at least the minimum step.
 * It settles where it is after the longest glide, as the native glide did on its 750 ms timer,
 * however few frames a busy webview paints, or after the most frames when frames come at once.
 */
const SENT_ROW_GLIDE_TIME_CONSTANT_MS = 90;
const SENT_ROW_GLIDE_MIN_STEP = 0.2;
const SENT_ROW_GLIDE_MAX_MS = 500;
const SENT_ROW_GLIDE_MAX_FRAMES = 60;
/**
 * How long after a scroll key LegendList keeps no content position, so its own scrolls do not
 * cancel the key's native scroll: WebKit started that scroll up to 816 ms after the keydown on
 * the macOS x64 runners (#207).
 */
const TIMELINE_NATIVE_SCROLL_PENDING_MS = 1_200;

/** The patched LegendList method that withdraws its scroll requests (see the patch). */
interface CancellableTimelineList {
  readonly cancelScrollRequests?: () => void;
}

/**
 * How far the timeline must scroll for the sent row to rest at its offset: measured on screen once
 * the row is mounted, and from LegendList's position for its row until then.
 */
function measureSentRowGlide(
  list: LegendListRef,
  scrollNode: HTMLElement,
  messageId: MessageId,
  anchorIndex: number,
): number | null {
  const measured = measureSentRowLanding(scrollNode, messageId);
  if (measured !== undefined) {
    return measured ?? 0;
  }
  const top = list.getState().positionAtIndex(anchorIndex);
  return typeof top === "number" && Number.isFinite(top)
    ? top - CHAT_LIST_ANCHOR_OFFSET - scrollNode.scrollTop
    : null;
}
/**
 * How far the timeline must scroll for the sent row `messageId` to rest at its offset, measured
 * on screen: null within a pixel of it, undefined when the row is not mounted.
 */
function measureSentRowLanding(
  scrollNode: HTMLElement | null | undefined,
  messageId: MessageId,
): number | null | undefined {
  if (!scrollNode || typeof scrollNode.querySelectorAll !== "function") {
    return undefined;
  }
  const row = [...scrollNode.querySelectorAll<HTMLElement>("[data-message-id]")].find(
    (element) => element.getAttribute("data-message-id") === messageId,
  );
  if (!row) {
    return undefined;
  }
  return getSentRowLandingDelta({
    rowTop: row.getBoundingClientRect().top,
    viewportTop: scrollNode.getBoundingClientRect().top,
    anchorOffset: CHAT_LIST_ANCHOR_OFFSET,
  });
}
const TYPE_TO_FOCUS_EDITABLE_SELECTOR = [
  "input",
  "textarea",
  "select",
  '[contenteditable="true"]',
  '[contenteditable="plaintext-only"]',
  '[role="textbox"]',
].join(",");
const TYPE_TO_FOCUS_INTERACTIVE_SELECTOR = [
  "button",
  "a[href]",
  "summary",
  '[role="button"]',
  '[role="checkbox"]',
  '[role="menuitem"]',
  '[role="option"]',
  '[role="radio"]',
  '[role="switch"]',
  '[role="tab"]',
].join(",");
const TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR = [
  '[data-slot="dialog"]',
  '[data-slot="menu-popup"]',
  '[data-slot="select-popup"]',
  '[data-slot="popover-popup"]',
  '[data-slot="combobox-popup"]',
  '[data-slot="autocomplete-popup"]',
].join(",");

const isUploadClientError = Schema.is(UploadClientError);
const isUploadEnvironmentUnavailableError = Schema.is(EnvironmentRpcUnavailableError);
const isUploadError = Schema.is(UploadError);
const isAdmissionRpcClientError = Schema.is(RpcClientError.RpcClientError);
const isAdmissionResponseTooLarge = Schema.is(RpcResponseTooLargeError);
function admissionOutcomeIsAmbiguous(cause: Cause.Cause<unknown>): boolean {
  return cause.reasons.some(
    (reason) =>
      Cause.isInterruptReason(reason) ||
      Cause.isDieReason(reason) ||
      (Cause.isFailReason(reason) &&
        (isAdmissionRpcClientError(reason.error) || isAdmissionResponseTooLarge(reason.error))),
  );
}

type EnvironmentUnavailableState = {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connection: EnvironmentConnectionPresentation;
};

const WORKSPACE_UNAVAILABLE_REASON =
  "Workspace unavailable. Retry detection or remove it from BiBCode.";

/**
 * Where a thread error is shown: a server thread's errors by its environment-scoped key, a
 * draft's by its draft id (or thread id).
 */
type ThreadErrorTarget = { readonly store: "server" | "draft"; readonly key: string };

type ThreadPlanCatalogEntry = Pick<Thread, "id" | "proposedPlans">;

export function eventPathContainsSelector(event: Event, selector: string): boolean {
  const path = event.composedPath();
  if (path.length === 0 && event.target) {
    path.push(event.target);
  }
  return path.some((target) => target instanceof Element && target.closest(selector));
}

export function shouldTypeToFocusComposer(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.isComposing) return false;
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  if (event.key.length !== 1) return false;

  if (eventPathContainsSelector(event, TYPE_TO_FOCUS_EDITABLE_SELECTOR)) return false;
  if (eventPathContainsSelector(event, TYPE_TO_FOCUS_INTERACTIVE_SELECTOR)) return false;
  if (document.querySelector(TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR)) return false;

  return true;
}

function formatOutgoingPrompt(params: {
  provider: ProviderDriverKind;
  model: string | null;
  models: ReadonlyArray<ServerProvider["models"][number]>;
  effort: string | null;
  text: string;
}): string {
  const caps = getProviderModelCapabilities(params.models, params.model, params.provider);
  const promptEffort = resolvePromptInjectedEffort(caps, params.effort);
  return applyClaudePromptEffortPrefix(params.text, promptEffort);
}

type ChatViewRouteProps =
  | {
      environmentId: EnvironmentId;
      threadId: ThreadId;
      onDiffPanelOpen?: () => void;
      reserveTitleBarControlInset?: boolean;
      routeKind: "server";
      draftId?: never;
    }
  | {
      environmentId: EnvironmentId;
      threadId: ThreadId;
      onDiffPanelOpen?: () => void;
      reserveTitleBarControlInset?: boolean;
      routeKind: "draft";
      draftId: DraftId;
    };

// A center "panel" surface renders this same component for a sibling server
// thread (multipanel). The panel thread is ALWAYS a server thread; its identity
// comes from `panelThreadRef`, and singleton chrome/effects are gated off via
// `isPanel` so multiple instances can mount beside the host without corrupting
// route/title/keybinding state.
type ChatViewPanelProps = {
  variant: "panel";
  panelThreadRef: ScopedThreadRef;
  /** The host thread whose center layout holds this panel, which keys its Activity state. */
  activityPaneHostRef?: ScopedThreadRef;
  workspaceUnavailable: string | null;
  environmentId?: never;
  threadId?: never;
  routeKind?: never;
  draftId?: never;
  onDiffPanelOpen?: never;
  reserveTitleBarControlInset?: never;
};

type ChatViewProps =
  | (ChatViewRouteProps & {
      variant?: "host";
      panelThreadRef?: never;
      activityPaneHostRef?: never;
    })
  | ChatViewPanelProps;

interface PersistentTerminalLaunchContext {
  cwd: string;
  worktreePath: string | null;
}

function resetRestoredComposerCursor(
  composer: RefObject<ChatComposerHandle | null>,
  prompt: string,
) {
  composer.current?.resetCursorState({ cursor: prompt.length, prompt, detectTrigger: true });
}

// The composer handle can come from context, which React Compiler cannot see is
// a ref; reading it here keeps callbacks keyed on the ref, not its contents.
function readComposerHandle(composer: RefObject<ChatComposerHandle | null>) {
  return composer.current;
}

// Snapshot read of the composer draft store for render-time fallbacks that
// deliberately do not subscribe to it.
function readComposerDraftStore() {
  return useComposerDraftStore.getState();
}

function useLocalDispatchState(input: {
  activeThread: Thread | undefined;
  activeLatestTurn: Thread["latestTurn"] | null;
  phase: SessionPhase;
  activePendingApproval: ApprovalRequestId | null;
  activePendingUserInput: ApprovalRequestId | null;
  localError: string | null | undefined;
}) {
  const [localDispatch, setLocalDispatch] = useState<LocalDispatchSnapshot | null>(null);

  const resetLocalDispatch = useCallback(() => {
    setLocalDispatch(null);
  }, []);

  const localDispatchDeliveryState = (() => {
    if (
      !localDispatch ||
      !input.activeThread ||
      localDispatch.threadId !== input.activeThread.id ||
      !localDispatch.messageId
    ) {
      return null;
    }
    const messageId = localDispatch.messageId;
    return (
      input.activeThread.messages.find((message) => message.id === messageId)?.delivery?.state ??
      null
    );
  })();
  const serverAcknowledgedLocalDispatch = useMemo(
    () =>
      hasServerAcknowledgedLocalDispatch({
        localDispatch,
        phase: input.phase,
        latestTurn: input.activeLatestTurn,
        session: input.activeThread?.session ?? null,
        hasPendingApproval: input.activePendingApproval !== null,
        hasPendingUserInput: input.activePendingUserInput !== null,
        threadError: input.localError,
        deliveryState: localDispatchDeliveryState,
      }),
    [
      input.activeLatestTurn,
      input.activePendingApproval,
      input.activePendingUserInput,
      input.activeThread?.session,
      input.phase,
      input.localError,
      localDispatchDeliveryState,
      localDispatch,
    ],
  );
  const activeLocalDispatch = serverAcknowledgedLocalDispatch ? null : localDispatch;
  const cancellableDelivery = input.activeThread
    ? findLastCancellableDeliveryMessage(input.activeThread.messages)
    : null;
  const activeDelivery = input.activeThread
    ? findActiveDeliveryMessage(input.activeThread.messages)
    : null;
  const beginLocalDispatch = useCallback(
    (options?: { preparingWorktree?: boolean; threadId?: ThreadId; messageId?: MessageId }) => {
      const preparingWorktree = Boolean(options?.preparingWorktree);
      setLocalDispatch((current) => {
        const active = serverAcknowledgedLocalDispatch ? null : current;
        if (active) {
          return active.preparingWorktree === preparingWorktree
            ? active
            : { ...active, preparingWorktree };
        }
        return createLocalDispatchSnapshot(input.activeThread, {
          ...options,
          threadError: input.localError ?? null,
        });
      });
    },
    [input.activeThread, input.localError, serverAcknowledgedLocalDispatch],
  );

  return {
    beginLocalDispatch,
    resetLocalDispatch,
    localDispatchStartedAt: activeLocalDispatch?.startedAt ?? null,
    activeDeliveryStartedAt: activeDelivery?.createdAt ?? null,
    cancellableDeliveryThreadId: cancellableDelivery ? (input.activeThread?.id ?? null) : null,
    cancellableDeliveryMessageId: cancellableDelivery?.id ?? null,
    canCancelPendingSend: cancellableDelivery !== null,
    isPreparingWorktree: activeLocalDispatch?.preparingWorktree ?? false,
    isSendBusy: activeLocalDispatch !== null || cancellableDelivery !== null,
    isSendActivelyWorking: activeLocalDispatch !== null || activeDelivery !== null,
  };
}

interface PersistentThreadTerminalPanelProps {
  threadRef: ScopedThreadRef;
  surface: Extract<RightPanelSurface, { kind: "terminal" }>;
  launchContext: PersistentTerminalLaunchContext | null;
  focusRequestId: number;
  keybindings: ResolvedKeybindingsConfig;
  onAddTerminalContext: (selection: TerminalContextSelection) => void;
  onSplitTerminal: () => void;
  onSplitTerminalVertical: () => void;
  onNewTerminal: () => void;
  onActiveTerminalChange: (terminalId: string) => void;
  onCloseTerminal: (terminalId: string) => void;
  splitShortcutLabel?: string | undefined;
  splitVerticalShortcutLabel?: string | undefined;
  newShortcutLabel?: string | undefined;
  closeShortcutLabel?: string | undefined;
  workspaceUnavailable: string | null;
}

const PersistentThreadTerminalPanel = memo(function PersistentThreadTerminalPanel({
  threadRef,
  surface,
  launchContext,
  focusRequestId,
  keybindings,
  onAddTerminalContext,
  onSplitTerminal,
  onSplitTerminalVertical,
  onNewTerminal,
  onActiveTerminalChange,
  onCloseTerminal,
  splitShortcutLabel,
  splitVerticalShortcutLabel,
  newShortcutLabel,
  closeShortcutLabel,
  workspaceUnavailable,
}: PersistentThreadTerminalPanelProps) {
  const serverThread = useThread(threadRef);
  const draftThread = useComposerDraftStore((store) => store.getDraftThreadByRef(threadRef));
  const projectRef = serverThread
    ? scopeProjectRef(serverThread.environmentId, serverThread.projectId)
    : draftThread
      ? scopeProjectRef(draftThread.environmentId, draftThread.projectId)
      : null;
  const project = useProject(projectRef);
  const knownTerminalSessions = useKnownTerminalSessions({
    environmentId: threadRef.environmentId,
    threadId: threadRef.threadId,
  });
  const threadWorktreePath = serverThread?.worktreePath ?? draftThread?.worktreePath ?? null;
  const activeSummary =
    knownTerminalSessions.find((session) => session.target.terminalId === surface.activeTerminalId)
      ?.state.summary ?? null;
  const worktreePath =
    launchContext?.worktreePath ?? activeSummary?.worktreePath ?? threadWorktreePath;
  const cwd = useMemo(
    () =>
      launchContext?.cwd ??
      activeSummary?.cwd ??
      (project
        ? projectScriptCwd({
            project: { cwd: project.workspaceRoot },
            worktreePath,
          })
        : null),
    [activeSummary?.cwd, launchContext?.cwd, project, worktreePath],
  );
  const runtimeEnv = useMemo(
    () =>
      project
        ? projectScriptRuntimeEnv({
            project: { cwd: project.workspaceRoot },
            worktreePath,
          })
        : {},
    [project, worktreePath],
  );
  const terminalLabelsById = useMemo(() => {
    const labels = new Map<string, string>();
    for (const terminalId of surface.terminalIds) {
      const summary =
        knownTerminalSessions.find((session) => session.target.terminalId === terminalId)?.state
          .summary ?? null;
      labels.set(terminalId, resolveTerminalSessionLabel(terminalId, summary));
    }
    return labels;
  }, [knownTerminalSessions, surface.terminalIds]);
  const terminalLaunchLocationsById = useMemo(() => {
    const locations = new Map<
      string,
      {
        readonly cwd: string;
        readonly worktreePath: string | null;
        readonly runtimeEnv: Record<string, string>;
      }
    >();
    for (const terminalId of surface.terminalIds) {
      const summary =
        knownTerminalSessions.find((session) => session.target.terminalId === terminalId)?.state
          .summary ?? null;
      const terminalWorktreePath =
        launchContext?.worktreePath ?? summary?.worktreePath ?? threadWorktreePath;
      const terminalCwd =
        launchContext?.cwd ??
        summary?.cwd ??
        (project
          ? projectScriptCwd({
              project: { cwd: project.workspaceRoot },
              worktreePath: terminalWorktreePath,
            })
          : null);
      if (!terminalCwd || !project) continue;
      locations.set(terminalId, {
        cwd: terminalCwd,
        worktreePath: terminalWorktreePath,
        runtimeEnv: projectScriptRuntimeEnv({
          project: { cwd: project.workspaceRoot },
          worktreePath: terminalWorktreePath,
        }),
      });
    }
    return locations;
  }, [
    knownTerminalSessions,
    launchContext?.cwd,
    launchContext?.worktreePath,
    project,
    surface.terminalIds,
    threadWorktreePath,
  ]);

  const aiTerminalIds = useMemo(
    () =>
      new Set(
        knownTerminalSessions
          .filter((session) => isAiTerminal(session.state.summary))
          .map((session) => session.target.terminalId),
      ),
    [knownTerminalSessions],
  );
  const { terminalDriverKindsById, pendingDriverKindTerminalIds } = useMemo(() => {
    const kinds = new Map<
      string,
      NonNullable<
        NonNullable<
          NonNullable<(typeof knownTerminalSessions)[number]["state"]["summary"]>["command"]
        >["activity"]
      >["driverKind"]
    >();
    const knownIds = new Set<string>();
    for (const session of knownTerminalSessions) {
      if (session.state.summary !== null) {
        knownIds.add(session.target.terminalId);
      }
      const driverKind = session.state.summary?.command?.activity?.driverKind;
      if (driverKind) kinds.set(session.target.terminalId, driverKind);
    }
    const pending = new Set<string>();
    for (const terminalId of surface.terminalIds) {
      if (!knownIds.has(terminalId)) pending.add(terminalId);
    }
    return {
      terminalDriverKindsById: kinds.size > 0 ? kinds : undefined,
      pendingDriverKindTerminalIds: pending.size > 0 ? pending : undefined,
    };
  }, [knownTerminalSessions, surface.terminalIds]);

  if (!project || !cwd) return null;

  return (
    <ThreadTerminalPanel
      owner="right-panel"
      threadRef={threadRef}
      threadId={threadRef.threadId}
      cwd={cwd}
      worktreePath={worktreePath}
      runtimeEnv={runtimeEnv}
      terminalIds={surface.terminalIds}
      activeTerminalId={surface.activeTerminalId}
      terminalGroups={[
        {
          id: surface.id,
          terminalIds: surface.terminalIds,
          ...(surface.splitDirection === "vertical" ? { splitDirection: "vertical" as const } : {}),
        },
      ]}
      activeTerminalGroupId={surface.id}
      focusRequestId={focusRequestId}
      onSplitTerminal={onSplitTerminal}
      onSplitTerminalVertical={onSplitTerminalVertical}
      onNewTerminal={onNewTerminal}
      splitShortcutLabel={splitShortcutLabel}
      splitVerticalShortcutLabel={splitVerticalShortcutLabel}
      newShortcutLabel={newShortcutLabel}
      closeShortcutLabel={closeShortcutLabel}
      workspaceUnavailable={workspaceUnavailable}
      onActiveTerminalChange={onActiveTerminalChange}
      onCloseTerminal={onCloseTerminal}
      onAddTerminalContext={onAddTerminalContext}
      terminalLabelsById={terminalLabelsById}
      terminalLaunchLocationsById={terminalLaunchLocationsById}
      {...(terminalDriverKindsById ? { terminalDriverKindsById } : {})}
      {...(pendingDriverKindTerminalIds ? { pendingDriverKindTerminalIds } : {})}
      aiTerminalIds={aiTerminalIds}
      keybindings={keybindings}
    />
  );
});

interface LiveCenterPanelWorkspaceProps {
  readonly workspaceRef: RefObject<CenterPanelWorkspaceHandle | null>;
  readonly state: ThreadCenterPanelState;
  readonly hostLabel: string;
  readonly terminalLabelsById: ReadonlyMap<string, string>;
  readonly renderFocusedActions: CenterPanelWorkspaceProps["renderFocusedActions"];
  readonly hostChatSurfaceBody: ReactNode;
  readonly hostThreadRef: ScopedThreadRef;
  readonly centerTerminalLaunchContext: {
    readonly cwd: string;
    readonly worktreePath: string | null;
    readonly runtimeEnv: Record<string, string>;
  } | null;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly terminalFocusRequestId: number;
  readonly onAddTerminalContext: (selection: TerminalContextSelection) => void;
  readonly onFocusGroup: CenterPanelWorkspaceProps["onFocusGroup"];
  readonly onActivate: CenterPanelWorkspaceProps["onActivate"];
  readonly onCloseSurface: CenterPanelWorkspaceProps["onCloseSurface"];
  readonly onCloseOtherSurfaces: CenterPanelWorkspaceProps["onCloseOtherSurfaces"];
  readonly onCloseSurfacesToRight: CenterPanelWorkspaceProps["onCloseSurfacesToRight"];
  readonly onCloseAllSurfaces: CenterPanelWorkspaceProps["onCloseAllSurfaces"];
  readonly onDropSurface: CenterPanelWorkspaceProps["onDropSurface"];
  readonly onMergeGroup: CenterPanelWorkspaceProps["onMergeGroup"];
  readonly onSetSplitRatio: CenterPanelWorkspaceProps["onSetSplitRatio"];
  readonly workspaceUnavailable: string | null;
}

const LiveCenterPanelWorkspace = memo(function LiveCenterPanelWorkspace({
  workspaceRef,
  state,
  hostLabel,
  terminalLabelsById,
  renderFocusedActions,
  hostChatSurfaceBody,
  hostThreadRef,
  centerTerminalLaunchContext,
  keybindings,
  terminalFocusRequestId,
  onAddTerminalContext,
  onFocusGroup,
  onActivate,
  onCloseSurface,
  onCloseOtherSurfaces,
  onCloseSurfacesToRight,
  onCloseAllSurfaces,
  onDropSurface,
  onMergeGroup,
  onSetSplitRatio,
  workspaceUnavailable,
}: LiveCenterPanelWorkspaceProps) {
  const renderCenterSurface = useCallback(
    (surface: CenterSurface, context: CenterPanelSurfaceRenderContext) => {
      switch (surface.kind) {
        case "chat-host":
          return hostChatSurfaceBody;
        case "chat":
          return (
            <ChatView
              variant="panel"
              panelThreadRef={scopeThreadRef(hostThreadRef.environmentId, surface.threadId)}
              activityPaneHostRef={hostThreadRef}
              workspaceUnavailable={workspaceUnavailable}
            />
          );
        case "terminal":
          return (
            <CenterTerminalPanel
              threadRef={hostThreadRef}
              surface={surface}
              launchContext={centerTerminalLaunchContext}
              keybindings={keybindings}
              focusRequestId={terminalFocusRequestId}
              focusEligible={context.focused}
              onAddTerminalContext={onAddTerminalContext}
              onClose={() => onCloseSurface(context.groupId, surface)}
              workspaceUnavailable={workspaceUnavailable}
            />
          );
      }
    },
    [
      centerTerminalLaunchContext,
      hostChatSurfaceBody,
      hostThreadRef,
      keybindings,
      onAddTerminalContext,
      onCloseSurface,
      terminalFocusRequestId,
      workspaceUnavailable,
    ],
  );

  return (
    <CenterPanelWorkspace
      ref={workspaceRef}
      state={state}
      hostLabel={hostLabel}
      terminalLabelsById={terminalLabelsById}
      renderFocusedActions={renderFocusedActions}
      renderSurface={renderCenterSurface}
      onFocusGroup={onFocusGroup}
      onActivate={onActivate}
      onCloseSurface={onCloseSurface}
      onCloseOtherSurfaces={onCloseOtherSurfaces}
      onCloseSurfacesToRight={onCloseSurfacesToRight}
      onCloseAllSurfaces={onCloseAllSurfaces}
      onDropSurface={onDropSurface}
      onMergeGroup={onMergeGroup}
      onSetSplitRatio={onSetSplitRatio}
    />
  );
});

function readPendingRequestDisposition(error: unknown): PendingRequestDisposition | undefined {
  if (!error || typeof error !== "object") {
    return undefined;
  }
  const value = (error as { pendingRequestDisposition?: unknown }).pendingRequestDisposition;
  return value === "staleRequestSettled" || value === "responseInFlight" ? value : undefined;
}

function ChatViewContent(props: ChatViewProps) {
  // In "panel" variant, thread identity comes from panelThreadRef (always a
  // server thread) instead of the route. Resolving environmentId/threadId here
  // makes routeThreadRef and every downstream derivation target the panel
  // thread automatically. `isPanel` additionally gates singleton chrome/effects.
  const isPanel = props.variant === "panel";
  const centerPanelWorkspaceRef = useRef<CenterPanelWorkspaceHandle | null>(null);
  const centerTerminalRouteBindingRef = useRef<{
    readonly threadKey: string | null;
    readonly revision: number;
  }>({ threadKey: null, revision: 0 });
  const environmentId =
    props.variant === "panel" ? props.panelThreadRef.environmentId : props.environmentId;
  const threadId = props.variant === "panel" ? props.panelThreadRef.threadId : props.threadId;
  const routeKind: "server" | "draft" = props.variant === "panel" ? "server" : props.routeKind;
  const onDiffPanelOpen = props.variant === "panel" ? undefined : props.onDiffPanelOpen;
  const draftId = props.variant !== "panel" && props.routeKind === "draft" ? props.draftId : null;
  const routeThreadRef = useMemo(
    () => scopeThreadRef(environmentId, threadId),
    [environmentId, threadId],
  );
  const routeThreadKey = useMemo(() => scopedThreadKey(routeThreadRef), [routeThreadRef]);
  const updateProject = useAtomCommand(projectEnvironment.update, { reportFailure: false });
  const upsertKeybinding = useAtomCommand(serverEnvironment.upsertKeybinding, {
    reportFailure: false,
  });
  const openTerminal = useAtomCommand(terminalEnvironment.open, "terminal open");
  const writeTerminal = useAtomCommand(terminalEnvironment.write, "terminal write");
  const closeTerminalMutation = useAtomCommand(terminalEnvironment.close, "terminal close");
  const createPanelThread = useAtomCommand(worktreeEnvironment.createPanel, {
    reportFailure: false,
  });
  const createManagedWorktree = useAtomCommand(worktreeEnvironment.createManaged, {
    reportFailure: false,
  });
  const deleteThread = useAtomCommand(threadEnvironment.delete, { reportFailure: false });
  const updateThreadMetadata = useAtomCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const commitComposerModelSelection = useCallback(
    async (selection: ModelSelection) => {
      if (routeKind !== "server") return;
      const result = await updateThreadMetadata({
        environmentId,
        input: { threadId, modelSelection: selection },
      });
      if (result._tag === "Failure") {
        throw squashAtomCommandFailure(result);
      }
    },
    [environmentId, routeKind, threadId, updateThreadMetadata],
  );
  const setThreadRuntimeMode = useAtomCommand(threadEnvironment.setRuntimeMode, {
    reportFailure: false,
  });
  const setThreadInteractionMode = useAtomCommand(threadEnvironment.setInteractionMode, {
    reportFailure: false,
  });
  const startThreadTurnCommand = useAtomCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  // Every send is noted first, so closing an unused side chat while it goes out archives it.
  const startThreadTurn = useCallback<typeof startThreadTurnCommand>(
    (value, runOptions) => {
      markChatPanelSent(scopeThreadRef(value.environmentId, value.input.threadId));
      return startThreadTurnCommand(value, runOptions);
    },
    [startThreadTurnCommand],
  );
  const stageAttachments = useAtomCommand(threadEnvironment.stageAttachments, {
    reportFailure: false,
  });
  const readAttachmentAdmissionAuthority = useAtomCommand(
    threadEnvironment.attachmentAdmissionAuthority,
    { reportFailure: false },
  );
  const releaseStagedAttachments = useAtomCommand(threadEnvironment.releaseStagedAttachments, {
    reportFailure: false,
  });
  const keepStagedAttachmentsAlive = useAtomCommand(threadEnvironment.keepStagedAttachmentsAlive, {
    reportFailure: false,
    reportDefect: false,
  });
  const steerThreadTurn = useAtomCommand(threadEnvironment.steerTurn, { reportFailure: false });
  const promoteThreadTurn = useAtomCommand(threadEnvironment.promoteTurn, { reportFailure: false });
  const interruptThreadTurn = useAtomCommand(threadEnvironment.interruptTurn, {
    reportFailure: false,
  });
  const resolveTurnDelivery = useAtomCommand(threadEnvironment.resolveDelivery, {
    reportFailure: false,
  });
  const respondToThreadApproval = useAtomCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const respondToThreadUserInput = useAtomCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const revertThreadCheckpoint = useAtomCommand(threadEnvironment.revertCheckpoint, {
    reportFailure: false,
  });
  const previewCheckpointRevert = useAtomCommand(orchestrationEnvironment.previewCheckpointRevert, {
    reportFailure: false,
  });
  const compactThread = useAtomCommand(threadEnvironment.compact, { reportFailure: false });
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const closePreview = useAtomCommand(previewEnvironment.close, "preview close");
  const { environments } = useEnvironments();
  const presentation = useMemo(() => readCurrentEnvironmentPresentationPolicy(), []);
  const primaryEnvironment = usePrimaryEnvironment();
  const retryEnvironment = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });
  const environmentById = useMemo(
    () => new Map(environments.map((environment) => [environment.environmentId, environment])),
    [environments],
  );
  const composerDraftTarget: ScopedThreadRef | DraftId =
    props.variant === "panel" || props.routeKind === "server" ? routeThreadRef : props.draftId;
  const serverThread = useThread(routeKind === "server" ? routeThreadRef : null);
  const markThreadVisited = useUiStateStore((store) => store.markThreadVisited);
  const activeThreadLastVisitedAt = useUiStateStore((store) =>
    routeKind === "server" ? store.threadLastVisitedAtById[routeThreadKey] : undefined,
  );
  const settings = useEnvironmentSettings(environmentId);
  const updateEnvironmentSettings = useUpdateEnvironmentSettings(environmentId);
  const enableChatAgentActivity = settings.enableChatAgentActivity;
  const enableTerminalAgentActivity = settings.enableTerminalAgentActivity;
  const setStickyComposerModelSelection = useComposerDraftStore(
    (store) => store.setStickyModelSelection,
  );
  const timestampFormat = settings.timestampFormat;
  const autoOpenPlanSidebar = settings.autoOpenPlanSidebar;
  const navigate = useNavigate();
  const { resolvedTheme } = useTheme();
  // Granular store selectors — avoid subscribing to prompt changes.
  const composerRuntimeMode = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.runtimeMode ?? null,
  );
  const composerInteractionMode = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.interactionMode ?? null,
  );
  const composerActiveProvider = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.activeProvider ?? null,
  );
  const setComposerDraftModelSelection = useComposerDraftStore((store) => store.setModelSelection);
  const setComposerDraftRuntimeMode = useComposerDraftStore((store) => store.setRuntimeMode);
  const setComposerDraftInteractionMode = useComposerDraftStore(
    (store) => store.setInteractionMode,
  );
  const clearComposerDraftContent = useComposerDraftStore((store) => store.clearComposerContent);
  const discardComposerDraftContent = useComposerDraftStore(
    (store) => store.discardComposerContent,
  );
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  const getDraftSessionByLogicalProjectKey = useComposerDraftStore(
    (store) => store.getDraftSessionByLogicalProjectKey,
  );
  const getDraftSession = useComposerDraftStore((store) => store.getDraftSession);
  const setLogicalProjectDraftThreadId = useComposerDraftStore(
    (store) => store.setLogicalProjectDraftThreadId,
  );
  const draftThread = useComposerDraftStore((store) =>
    routeKind === "server"
      ? store.getDraftSessionByRef(routeThreadRef)
      : draftId
        ? store.getDraftSession(draftId)
        : null,
  );
  const promptRef = useRef("");
  const composerAttachmentsRef = useRef<ComposerAttachment[]>([]);
  const composerTerminalContextsRef = useRef<TerminalContextDraft[]>([]);
  const composerElementContextsRef = useRef<ElementContextDraft[]>([]);
  const localComposerRef = useRef<ChatComposerHandle | null>(null);
  const sharedComposerHandle = useComposerHandleContext();
  // The shared composer handle (command palette + global keybindings) is
  // app-level and host-owned. A panel must use its OWN local handle so mounting
  // it beside the host does not clobber the ref that host shortcuts drive.
  const composerRef = isPanel ? localComposerRef : (sharedComposerHandle ?? localComposerRef);
  // The thread the scroll-to-bottom pill was shown on: it shows only there, so a thread switch
  // hides it without a reset, and a show scheduled before the switch lands on the old thread.
  const [scrollPillThreadId, setScrollPillThreadId] = useState<ThreadId | null>(null);
  const [expandedImage, setExpandedImage] = useState<ExpandedImagePreview | null>(null);
  const [optimisticUserMessages, setOptimisticUserMessages] = useState<ChatMessage[]>([]);
  const [attachmentUploads, setAttachmentUploads] = useState<
    Record<string, PendingAttachmentUpload & { readonly threadKey: string }>
  >({});
  const activeAttachmentUploads = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(attachmentUploads).filter(
          ([, progress]) => progress.threadKey === routeThreadKey,
        ),
      ),
    [attachmentUploads, routeThreadKey],
  );
  const hasActiveAttachmentUpload = Object.keys(activeAttachmentUploads).length > 0;
  const attachmentSendControllers = useRef(
    new Map<
      MessageId,
      {
        readonly threadKey: string;
        readonly controller: AbortController;
        readonly restore: () => void;
        phase: "staging" | "admitting";
      }
    >(),
  );
  const stagedAttachmentAttempts = attachmentAdmissionOwner;
  const applicationSendBusy = useSyncExternalStore(
    useCallback(
      (listener) => attachmentAdmissionOwner.subscribe(routeThreadRef, listener),
      [routeThreadRef],
    ),
    useCallback(() => attachmentAdmissionOwner.isBusy(routeThreadRef), [routeThreadRef]),
    () => false,
  );
  const onCancelAttachmentUpload = useCallback(
    (messageId: MessageId) => {
      const attempt = attachmentSendControllers.current.get(messageId);
      if (
        !attempt ||
        attempt.phase !== "staging" ||
        attempt.threadKey !== routeThreadKey ||
        attempt.controller.signal.aborted
      )
        return;
      attempt.controller.abort();
      attempt.restore();
    },
    [routeThreadKey],
  );
  const optimisticUserMessagesRef = useRef(optimisticUserMessages);
  useLayoutEffect(() => {
    optimisticUserMessagesRef.current = optimisticUserMessages;
  }, [optimisticUserMessages]);
  const [localDraftErrorsByDraftId, setLocalDraftErrorsByDraftId] = useState<
    Record<string, string | null>
  >({});
  const [localServerErrorsByThreadKey, setLocalServerErrorsByThreadKey] = useState<
    Record<string, string | null>
  >({});
  const [isConnecting, _setIsConnecting] = useState(false);
  const [isRevertingCheckpoint, setIsRevertingCheckpoint] = useState(false);
  /** The open revert dialog, bound to the thread and turn it reverts (#279). */
  const [pendingRevert, setPendingRevert] = useState<PendingRevert | null>(null);
  const [maximizedRightPanelThreadKey, setMaximizedRightPanelThreadKey] = useState<string | null>(
    null,
  );
  const [respondingRequestIds, setRespondingRequestIds] = useState<ApprovalRequestId[]>([]);
  const [respondingUserInputRequestIds, setRespondingUserInputRequestIds] = useState<
    ApprovalRequestId[]
  >([]);
  const [pendingUserInputAnswersByRequestId, setPendingUserInputAnswersByRequestId] = useState<
    Record<string, Record<string, PendingUserInputDraftAnswer>>
  >({});
  const [pendingUserInputQuestionIndexByRequestId, setPendingUserInputQuestionIndexByRequestId] =
    useState<Record<string, number>>({});
  const [pendingUserInputCollapsedByRequestId, setPendingUserInputCollapsedByRequestId] = useState<
    Record<string, boolean>
  >({});
  const shouldUsePlanSidebarSheet = useMediaQuery(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY);
  const shouldUseCompactActivityDock = useMediaQuery(ACTIVITY_DOCK_COMPACT_MEDIA_QUERY);
  // Tracks whether the user explicitly dismissed the sidebar for the active turn.
  const planSidebarDismissedForTurnRef = useRef<string | null>(null);
  // When set, the thread-change reset effect will open the sidebar instead of closing it.
  // Used by "Implement in a new thread" to carry the sidebar-open intent across navigation.
  const planSidebarOpenOnNextThreadRef = useRef(false);
  const [terminalFocusRequestId, setTerminalFocusRequestId] = useState(0);
  const [pullRequestDialogState, setPullRequestDialogState] =
    useState<PullRequestDialogState | null>(null);
  const [attachmentPreviewHandoffByMessageId, setAttachmentPreviewHandoffByMessageId] = useState<
    Record<string, string[]>
  >({});
  const [pendingServerThreadEnvMode] = useState<DraftThreadEnvMode | null>(null);
  const [pendingServerThreadBranch] = useState<string | null>();
  const [pendingServerThreadStartFromOriginByThreadId] = useState<Record<string, boolean>>({});
  const [lastInvokedScriptByProjectId, setLastInvokedScriptByProjectId] = useLocalStorage(
    LAST_INVOKED_SCRIPT_BY_PROJECT_KEY,
    {},
    LastInvokedScriptByProjectSchema,
  );
  const legendListRef = useRef<LegendListRef | null>(null);
  const [composerOverlayElement, setComposerOverlayElement] = useState<HTMLDivElement | null>(null);
  const [composerOverlayHeight, setComposerOverlayHeight] = useState(0);
  // The overlay's latest measured height, written where it is measured, for the timeline
  // geometry helpers. Read through this, they keep one identity (a helper recreated with the
  // height chained old ChatView renders, #204), and a LegendList measurement in a child layout
  // effect still reads the height being committed: the measurement runs before that render, so
  // a mirror written in this component's own layout effect would lag by one render there.
  const composerOverlayHeightRef = useRef(0);
  // The chat column, so Mod+F inside it opens this chat's find rather than the host's.
  const [chatSurfaceElement, setChatSurfaceElement] = useState<HTMLDivElement | null>(null);
  const isAtEndRef = useRef(true);
  const attachmentPreviewHandoffByMessageIdRef = useRef<Record<string, string[]>>({});
  const attachmentPreviewPromotionInFlightByMessageIdRef = useRef<Record<string, true>>({});
  const sendInFlightRef = useRef(false);
  const measureComposerOverlayRef = useRef<() => void>(() => undefined);
  const reportComposerOverlayLayout = useCallback(() => measureComposerOverlayRef.current(), []);

  useLayoutEffect(() => {
    if (!composerOverlayElement) return;

    const updateHeight = () => {
      const nextHeight = Math.ceil(composerOverlayElement.getBoundingClientRect().height);
      if (nextHeight <= 0) return;
      composerOverlayHeightRef.current = nextHeight;
      setComposerOverlayHeight((currentHeight) =>
        currentHeight === nextHeight ? currentHeight : nextHeight,
      );
    };

    measureComposerOverlayRef.current = updateHeight;
    updateHeight();
    if (typeof ResizeObserver === "undefined") {
      return () => {
        measureComposerOverlayRef.current = () => undefined;
      };
    }

    const observer = new ResizeObserver(updateHeight);
    observer.observe(composerOverlayElement);
    return () => {
      observer.disconnect();
      measureComposerOverlayRef.current = () => undefined;
    };
  }, [composerOverlayElement]);

  const fallbackDraftProjectRef = draftThread
    ? scopeProjectRef(draftThread.environmentId, draftThread.projectId)
    : null;
  const fallbackDraftProject = useProject(fallbackDraftProjectRef);
  const fallbackDraftResolution = useMemo(() => {
    if (!draftThread) return null;
    const targetInstanceId =
      fallbackDraftProject?.defaultModelSelection?.instanceId ??
      readComposerDraftStore().stickyActiveProvider ??
      defaultInstanceIdForDriver(ProviderDriverKind.make("codex"));
    const providers = environmentById.get(draftThread.environmentId)?.serverConfig?.providers ?? [];
    return resolveProviderSessionSelectionForInstance({
      instanceId: targetInstanceId,
      providers,
      settings,
      projectSelection: fallbackDraftProject?.defaultModelSelection ?? null,
    });
  }, [draftThread, environmentById, fallbackDraftProject?.defaultModelSelection, settings]);
  const fallbackDraftModelSelection = fallbackDraftResolution?.modelSelection ?? null;
  const legacyDraftMissingStoredModelSelection = useMemo(() => {
    if (!draftThread) return false;
    const composerDraft = readComposerDraftStore().getComposerDraft(composerDraftTarget);
    return Object.keys(composerDraft?.modelSelectionByProvider ?? {}).length === 0;
  }, [composerDraftTarget, draftThread]);
  const warnedLegacyDraftFallbacksRef = useRef(new Set<string>());
  const localDraftError =
    routeKind === "server" && serverThread
      ? null
      : ((draftId ? localDraftErrorsByDraftId[draftId] : null) ?? null);
  const localServerError = localServerErrorsByThreadKey[routeThreadKey] ?? null;
  const localDraftThread = useMemo(
    () =>
      draftThread
        ? buildLocalDraftThread(
            threadId,
            draftThread,
            fallbackDraftModelSelection ?? {
              instanceId: ProviderInstanceId.make("codex"),
              model: DEFAULT_MODEL,
            },
          )
        : undefined,
    [draftThread, fallbackDraftModelSelection, threadId],
  );
  const isServerThread = routeKind === "server" && serverThread !== null;
  const activeThread = isServerThread ? serverThread : localDraftThread;
  const runtimeMode = composerRuntimeMode ?? activeThread?.runtimeMode ?? DEFAULT_RUNTIME_MODE;
  const interactionMode =
    composerInteractionMode ?? activeThread?.interactionMode ?? DEFAULT_INTERACTION_MODE;
  const isLocalDraftThread = !isServerThread && localDraftThread !== undefined;
  const activeThreadId = activeThread?.id ?? null;
  const runningTerminalIds = useThreadRunningTerminalIds({
    environmentId: activeThread?.environmentId ?? null,
    threadId: activeThreadId,
  });
  const activeThreadKnownSessionsRaw = useKnownTerminalSessions({
    environmentId: activeThread?.environmentId ?? null,
    threadId: activeThreadId,
  });
  const activeThreadKnownSessions = useMemo(() => {
    if (activeThreadId === null) {
      return [];
    }
    return activeThreadKnownSessionsRaw.filter(
      (session) => session.target.threadId === activeThreadId,
    );
  }, [activeThreadId, activeThreadKnownSessionsRaw]);
  const activeKnownTerminalIds = useMemo(
    () => activeThreadKnownSessions.map((session) => session.target.terminalId),
    [activeThreadKnownSessions],
  );
  const activeTerminalLabelsById = useMemo(() => {
    const labels = new Map<string, string>();
    for (const session of activeThreadKnownSessions) {
      labels.set(
        session.target.terminalId,
        resolveTerminalSessionLabel(session.target.terminalId, session.state.summary),
      );
    }
    return labels;
  }, [activeThreadKnownSessions]);
  const activeThreadIdentityEnvironmentId = activeThread?.environmentId;
  const activeThreadIdentityId = activeThread?.id;
  const activeThreadRef = useMemo(
    () =>
      activeThreadIdentityEnvironmentId === undefined || activeThreadIdentityId === undefined
        ? null
        : scopeThreadRef(activeThreadIdentityEnvironmentId, activeThreadIdentityId),
    [activeThreadIdentityEnvironmentId, activeThreadIdentityId],
  );
  const activeThreadKey = activeThreadRef ? scopedThreadKey(activeThreadRef) : null;
  useLayoutEffect(() => {
    const binding = {
      threadKey: activeThreadKey,
      revision: centerTerminalRouteBindingRef.current.revision + 1,
    };
    centerTerminalRouteBindingRef.current = binding;
    return () => {
      if (centerTerminalRouteBindingRef.current === binding) {
        centerTerminalRouteBindingRef.current = {
          threadKey: null,
          revision: binding.revision + 1,
        };
      }
    };
  }, [activeThreadKey]);
  // Center multipanel state (host variant only; a panel instance never hosts
  // its own sub-panels). The host chat surface is always present at index 0.
  const centerPanelByThreadKey = useCenterPanelStore((state) => state.byThreadKey);
  const retireTerminalResource = useCallback(
    (target: TerminalRetirementTarget) =>
      retireTerminalSession(target, {
        closeSession: closeTerminalMutation,
        writeExit: ({ environmentId, threadId, terminalId, data }) => {
          enqueueTerminalInput({
            environmentId,
            threadId,
            terminalId,
            data,
            fallbackError: "Terminal exit fallback failed",
            write: (nextData, origin, encoding) =>
              writeTerminal({
                environmentId,
                input: {
                  threadId,
                  terminalId,
                  data: nextData,
                  ...(origin === undefined ? {} : { userInputClaim: origin }),
                  ...(encoding === "base64" ? { encoding } : {}),
                },
              }),
          });
        },
        releaseInput: ({ environmentId, threadId, terminalId }) => {
          releaseTerminalUiResources(environmentId, threadId, terminalId);
        },
      }),
    [closeTerminalMutation, writeTerminal],
  );
  const closeCenterTerminalResource = useCallback(
    (hostRef: ScopedThreadRef, surface: Extract<CenterSurface, { kind: "terminal" }>) => {
      void retireTerminalResource({
        environmentId: hostRef.environmentId,
        threadId: hostRef.threadId,
        terminalId: surface.terminalId,
      });
    },
    [retireTerminalResource],
  );
  const centerPanelActions = useCenterPanelActions({
    onCloseTerminal: closeCenterTerminalResource,
  });
  const centerPanelState = selectThreadCenterPanelState(
    centerPanelByThreadKey,
    isPanel ? null : activeThreadRef,
  );
  const closeCenterPanelSurface = useCallback(
    (groupId: string, surface: CenterSurface) => {
      if (!activeThreadRef) return;
      centerPanelActions.closeSurface(activeThreadRef, groupId, surface);
    },
    [activeThreadRef, centerPanelActions],
  );
  const closeOtherCenterPanelSurfaces = useCallback(
    (groupId: string, surface: CenterSurface) => {
      if (!activeThreadRef) return;
      centerPanelActions.closeOtherSurfaces(activeThreadRef, groupId, surface);
    },
    [activeThreadRef, centerPanelActions],
  );
  const closeCenterPanelSurfacesToRight = useCallback(
    (groupId: string, surface: CenterSurface) => {
      if (!activeThreadRef) return;
      centerPanelActions.closeSurfacesToRight(activeThreadRef, groupId, surface);
    },
    [activeThreadRef, centerPanelActions],
  );
  const closeAllCenterPanelSurfaces = useCallback(
    (groupId: string) => {
      if (!activeThreadRef) return;
      centerPanelActions.closeAllSurfaces(activeThreadRef, groupId);
    },
    [activeThreadRef, centerPanelActions],
  );
  const focusCenterPanelGroup = useCallback(
    (groupId: string) => {
      if (!activeThreadRef) return;
      useCenterPanelStore.getState().focusGroup(activeThreadRef, groupId);
    },
    [activeThreadRef],
  );
  const activateCenterPanelSurface = useCallback(
    (groupId: string, surface: CenterSurface) => {
      if (!activeThreadRef) return;
      centerPanelActions.activateSurface(activeThreadRef, groupId, surface.id);
    },
    [activeThreadRef, centerPanelActions],
  );
  const dropCenterPanelSurface = useCallback(
    (surfaceId: string, target: CenterPanelDropRequest) => {
      if (!activeThreadRef) return;
      useCenterPanelStore.getState().dropSurface(activeThreadRef, surfaceId, target);
    },
    [activeThreadRef],
  );
  const mergeCenterPanelGroup = useCallback(
    (groupId: string) => {
      if (!activeThreadRef) return;
      useCenterPanelStore.getState().mergeGroup(activeThreadRef, groupId);
    },
    [activeThreadRef],
  );
  const setCenterPanelSplitRatio = useCallback(
    (path: CenterPanelLayoutPath, ratio: number) => {
      if (!activeThreadRef) return;
      useCenterPanelStore.getState().setSplitRatio(activeThreadRef, path, ratio);
    },
    [activeThreadRef],
  );
  const [timelineAnchor, setTimelineAnchor] = useState<{
    readonly threadKey: string | null;
    readonly messageId: MessageId | null;
  }>({ threadKey: activeThreadKey, messageId: null });
  if (timelineAnchor.threadKey !== activeThreadKey) {
    setTimelineAnchor({ threadKey: activeThreadKey, messageId: null });
  }
  const timelineAnchorMessageId = timelineAnchor.messageId;
  const activeRightPanelKind = useRightPanelStore((state) =>
    selectActiveRightPanel(state.byThreadKey, activeThreadRef),
  );
  const diffOpen = activeRightPanelKind === "diff";
  const rightPanelState = useRightPanelStore((state) =>
    selectThreadRightPanelState(state.byThreadKey, activeThreadRef),
  );
  const activeRightPanelSurface = useRightPanelStore((state) =>
    selectActiveRightPanelSurface(state.byThreadKey, activeThreadRef),
  );
  // A Diff surface can show a chat panel's thread, which has no right panel of its own.
  const diffSurfaceThreadId =
    activeRightPanelSurface?.kind === "diff" ? activeRightPanelSurface.threadId : undefined;
  const diffSurfaceThreadRef = useMemo(
    () =>
      diffSurfaceThreadId !== undefined && activeThreadRef !== null
        ? scopeThreadRef(activeThreadRef.environmentId, diffSurfaceThreadId)
        : null,
    [activeThreadRef, diffSurfaceThreadId],
  );
  const diffSurfaceThread = useThread(diffSurfaceThreadRef);
  const diffSurfaceLoad = useThreadFindLoadState(diffSurfaceThreadRef);
  const diffSurfaceFailed = diffSurfaceLoad.status === "deleted" || diffSurfaceLoad.error !== null;
  // Each chat pane shows its own thread's Activity, inline above its composer.
  const activityScope = useMemo(
    () => resolveActivityScope(activeThreadRef, { _tag: "thread" }),
    [activeThreadRef],
  );
  const activityScopeEnabled =
    activityScope !== null &&
    isAgentActivityScopeEnabled(activityScope, {
      enableChatAgentActivity,
      enableTerminalAgentActivity,
    });
  // A host tabbed away behind another pane mounts no Activity: it neither reads nor announces it.
  // Boolean() tells React Compiler this is a primitive rather than a value that
  // may alias the center panel state.
  const hostChatSurfaceVisible = Boolean(
    isPanel || centerPanelState.groups.some((group) => group.activeSurfaceId === HOST_SURFACE_ID),
  );
  const activityStateTarget = useMemo<ActivityStateTarget | null>(
    () =>
      activityScopeEnabled &&
      activeThreadRef !== null &&
      activityScope !== null &&
      hostChatSurfaceVisible
        ? { environmentId: activeThreadRef.environmentId, input: activityScope }
        : null,
    [activeThreadRef, activityScope, activityScopeEnabled, hostChatSurfaceVisible],
  );
  // Pane Activity state lives under the host thread's center layout, so a
  // panel chat keys its own under the host that shows it. A panel shown with
  // no host layout keys its state the way a host does.
  const activityPaneHostRef =
    props.variant === "panel" ? (props.activityPaneHostRef ?? null) : null;
  const activityPaneOwnerRef = activityPaneHostRef ?? activeThreadRef;
  const activityPaneId =
    activityPaneHostRef !== null && activeThreadRef !== null
      ? `chat:${activeThreadRef.threadId}`
      : HOST_SURFACE_ID;
  const rightPanelSurfaceEligible = !isPanel;
  const renderedRightPanelSurfaces = rightPanelState.surfaces;
  const activeFileSurface =
    activeRightPanelSurface?.kind === "file" ? activeRightPanelSurface : null;
  const activePreviewState = useThreadPreviewState(activeThreadRef);
  const panelTerminalIds = useMemo(
    () =>
      new Set(
        rightPanelState.surfaces.flatMap((surface) =>
          surface.kind === "terminal" ? surface.terminalIds : [],
        ),
      ),
    [rightPanelState.surfaces],
  );
  // Boolean() tells React Compiler this is a primitive rather than a value that
  // may alias the center panel state.
  const hasTerminalSurface = Boolean(
    centerPanelState.surfaces.some((surface) => surface.kind === "terminal") ||
    panelTerminalIds.size > 0,
  );
  const previewPanelOpen = activeRightPanelKind === "preview" && isPreviewSupportedInRuntime();
  const rightPanelOpen = rightPanelState.isOpen;
  const effectiveRightPanelOpen = rightPanelOpen && rightPanelSurfaceEligible;
  const canMaximizeRightPanel = effectiveRightPanelOpen && !shouldUsePlanSidebarSheet;
  const rightPanelMaximized =
    canMaximizeRightPanel && maximizedRightPanelThreadKey === routeThreadKey;

  const planSidebarOpen = activeRightPanelKind === "plan";

  const activeLatestTurn = activeThread?.latestTurn ?? null;
  const sourcePlanThreadRef = useMemo(() => {
    const sourceThreadId = activeLatestTurn?.sourceProposedPlan?.threadId;
    if (!activeThread || !sourceThreadId || sourceThreadId === activeThread.id) {
      return null;
    }
    return scopeThreadRef(activeThread.environmentId, sourceThreadId);
  }, [activeLatestTurn?.sourceProposedPlan?.threadId, activeThread]);
  const sourceThreadProposedPlans = useThreadProposedPlans(sourcePlanThreadRef);
  const threadPlanCatalog = useMemo<ThreadPlanCatalogEntry[]>(() => {
    if (!activeThread) {
      return [];
    }
    const entries: ThreadPlanCatalogEntry[] = [
      { id: activeThread.id, proposedPlans: activeThread.proposedPlans },
    ];
    if (sourcePlanThreadRef) {
      entries.push({
        id: sourcePlanThreadRef.threadId,
        proposedPlans: sourceThreadProposedPlans,
      });
    }
    return entries;
  }, [activeThread, sourcePlanThreadRef, sourceThreadProposedPlans]);
  const latestTurnSettled = isLatestTurnSettled(activeLatestTurn, activeThread?.session ?? null);
  const activeProjectRef = activeThread
    ? scopeProjectRef(activeThread.environmentId, activeThread.projectId)
    : null;
  const activeProject = useProject(activeProjectRef);
  const activeEnvironmentDescriptor =
    activeThread === undefined
      ? undefined
      : environmentById.get(activeThread.environmentId)?.serverConfig?.environment;
  const activeEnvironmentSupportsWorktreeCatalog =
    activeEnvironmentDescriptor !== undefined &&
    selectWorktreeCatalogCapabilityPolicy(activeEnvironmentDescriptor).catalogRpc === "enabled";
  const activeWorktreeCatalog = useEnvironmentQuery(
    !isPanel &&
      activeThread?.worktreePath &&
      activeProject &&
      activeEnvironmentSupportsWorktreeCatalog
      ? worktreeEnvironment.catalog({
          environmentId: activeThread.environmentId,
          input: { projectId: activeProject.id },
        })
      : null,
  );
  const activeAdoptedWorkspace =
    activeThread === undefined
      ? null
      : (activeWorktreeCatalog.data?.adoptedWorkspaces.find(
          (workspace) => workspace.threadId === activeThread.id,
        ) ?? null);
  const workspaceUnavailable = isPanel
    ? props.workspaceUnavailable
    : selectWorktreeWorkspaceActionsAvailable(activeAdoptedWorkspace)
      ? null
      : WORKSPACE_UNAVAILABLE_REASON;
  const workspaceUnavailableRef = useRef(workspaceUnavailable);
  useLayoutEffect(() => {
    workspaceUnavailableRef.current = workspaceUnavailable;
  }, [workspaceUnavailable]);
  const readWorkspaceUnavailable = useCallback(() => workspaceUnavailableRef.current, []);
  const activeEnvironmentShell = useEnvironmentQuery(
    activeThread ? environmentShell.stateAtom(activeThread.environmentId) : null,
  );
  const activeEnvironmentBootstrapComplete = activeEnvironmentShell.data?.snapshot._tag === "Some";
  const activeProjectKey = activeProject
    ? JSON.stringify([
        activeProject.environmentId,
        activeProject.id,
        activeThread?.worktreePath ?? activeProject.workspaceRoot,
      ])
    : null;
  // Each project workspace gets its own registry, replaced while rendering when
  // the workspace changes.
  const [fileEditingSessionsByProject, setFileEditingSessionsByProject] = useState(() => ({
    projectKey: activeProjectKey,
    registry: new FileEditingSessionRegistry<FileEditingSession<FileCommentAnnotationGroup>>(),
  }));
  if (fileEditingSessionsByProject.projectKey !== activeProjectKey) {
    setFileEditingSessionsByProject({
      projectKey: activeProjectKey,
      registry: new FileEditingSessionRegistry<FileEditingSession<FileCommentAnnotationGroup>>(),
    });
  }
  const fileEditingSessions = fileEditingSessionsByProject.registry;
  const openFileRelativePaths = useMemo(
    () =>
      rightPanelState.surfaces.flatMap((surface) =>
        surface.kind === "file" ? [surface.relativePath] : [],
      ),
    [rightPanelState.surfaces],
  );
  const activeFileRelativePath =
    effectiveRightPanelOpen && activeRightPanelSurface?.kind === "file"
      ? activeRightPanelSurface.relativePath
      : null;

  useEffect(() => {
    void fileEditingSessions.reconcile(openFileRelativePaths);
  }, [fileEditingSessions, openFileRelativePaths]);

  useEffect(() => {
    fileEditingSessions.setSavingEnabled(workspaceUnavailable === null);
    fileEditingSessions.setActivePath(activeFileRelativePath);
  }, [activeFileRelativePath, fileEditingSessions, workspaceUnavailable]);

  useEffect(() => fileEditingSessions.acquireOwnership(), [fileEditingSessions]);
  const [pendingFileSurfaceIdsByProject, setPendingFileSurfaceIdsByProject] = useState<
    ReadonlyMap<string, ReadonlySet<string>>
  >(() => new Map());
  const pendingFileSurfaceIds = activeProjectKey
    ? (pendingFileSurfaceIdsByProject.get(activeProjectKey) ?? EMPTY_PENDING_FILE_SURFACE_IDS)
    : EMPTY_PENDING_FILE_SURFACE_IDS;
  const handleFilePendingChange = useCallback(
    (relativePath: string, pending: boolean) => {
      if (!activeProjectKey) return;
      setPendingFileSurfaceIdsByProject((currentByProject) =>
        setProjectFileSurfaceFlag(currentByProject, activeProjectKey, relativePath, pending),
      );
    },
    [activeProjectKey],
  );
  // File tabs whose edits conflict with a newer state on disk, marked even in the background.
  const [conflictFileSurfaceIdsByProject, setConflictFileSurfaceIdsByProject] = useState<
    ReadonlyMap<string, ReadonlySet<string>>
  >(() => new Map());
  const conflictFileSurfaceIds = activeProjectKey
    ? (conflictFileSurfaceIdsByProject.get(activeProjectKey) ?? EMPTY_PENDING_FILE_SURFACE_IDS)
    : EMPTY_PENDING_FILE_SURFACE_IDS;
  const handleFileConflictChange = useCallback(
    (relativePath: string, conflicted: boolean) => {
      if (!activeProjectKey) return;
      setConflictFileSurfaceIdsByProject((currentByProject) =>
        setProjectFileSurfaceFlag(currentByProject, activeProjectKey, relativePath, conflicted),
      );
    },
    [activeProjectKey],
  );
  // A settled turn often edited files: check the shown file's disk version at once.
  const fileDiskCheckSignal = latestTurnSettled ? (activeLatestTurn?.turnId ?? null) : null;
  const configuredPreviewUrls = useMemo(
    () => getConfiguredPreviewUrls(activeProject?.scripts),
    [activeProject?.scripts],
  );

  useEffect(() => {
    if (!activeThreadRef || !activeEnvironmentBootstrapComplete) return;
    useRightPanelStore.getState().reconcileFileSurfaces(activeThreadRef, activeProject !== null);
  }, [activeEnvironmentBootstrapComplete, activeProject, activeThreadRef]);

  const activeEnvironment =
    activeThread == null ? null : (environmentById.get(activeThread.environmentId) ?? null);
  const activeEnvironmentUnavailable =
    activeEnvironment !== null && isConnectionUnavailable(activeEnvironment.connection);
  const activeEnvironmentUnavailableLabel = activeEnvironment?.label ?? null;
  const activeEnvironmentUnavailableState = useMemo<EnvironmentUnavailableState | null>(() => {
    if (!activeEnvironmentUnavailable || !activeEnvironmentUnavailableLabel || !activeEnvironment) {
      return null;
    }

    return {
      environmentId: activeEnvironment.environmentId,
      label: activeEnvironmentUnavailableLabel,
      connection: activeEnvironment.connection,
    };
  }, [activeEnvironment, activeEnvironmentUnavailable, activeEnvironmentUnavailableLabel]);
  // The refusal describes this thread's unavailable environment in its current state; it is
  // keyed by both, so it goes when the environment is back or its state changes, when another
  // thread is shown, and when the view unmounts.
  const environmentRefusalKey = activeEnvironmentUnavailableState
    ? `${routeThreadKey}\u0000${describeUnavailableEnvironment(activeEnvironmentUnavailableState).title}`
    : null;
  const environmentRefusalToastRef = useRef<{ readonly id: string; readonly key: string } | null>(
    null,
  );
  /**
   * Refuses an action that needs the server while the environment is not connected, stating
   * what the composer banner shows. Returns true when it refused. Nothing is queued: the
   * draft, the question and its answers stay as they are for the person to resend (#199).
   */
  // A latest handler: it and onCompactConversation, recreated at different renders, held each
  // other's older ChatView renders across every changed reconnect (#204).
  const refuseWhileEnvironmentUnavailable = useLatestHandler((): boolean => {
    if (!activeEnvironmentUnavailableState || environmentRefusalKey === null) return false;
    // A repeat while the refusal is still on screen (key repeat, a second click) adds nothing.
    if (environmentRefusalToastRef.current !== null) return true;
    const copy = describeUnavailableEnvironment(activeEnvironmentUnavailableState);
    const toastId = toastManager.add({
      ...stackedThreadToast({ type: "warning", title: copy.title, description: copy.description }),
      onClose: () => {
        if (environmentRefusalToastRef.current?.id === toastId) {
          environmentRefusalToastRef.current = null;
        }
      },
    });
    environmentRefusalToastRef.current = { id: toastId, key: environmentRefusalKey };
    return true;
  });
  useEffect(() => {
    const open = environmentRefusalToastRef.current;
    if (open === null || open.key === environmentRefusalKey) return;
    environmentRefusalToastRef.current = null;
    toastManager.close(open.id);
  }, [environmentRefusalKey]);
  useEffect(
    () => () => {
      const open = environmentRefusalToastRef.current;
      if (open === null) return;
      environmentRefusalToastRef.current = null;
      toastManager.close(open.id);
    },
    [],
  );
  const handleReconnectActiveEnvironment = useCallback(
    async (environmentId: EnvironmentId) => {
      const result = await retryEnvironment(environmentId);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not reconnect environment",
            description: error instanceof Error ? error.message : "Failed to reconnect.",
          }),
        );
      }
    },
    [retryEnvironment],
  );
  const projectGroupingSettings = selectProjectGroupingSettings(settings);

  const closePullRequestDialog = useCallback(() => {
    setPullRequestDialogState(null);
  }, []);

  const openOrReuseProjectDraftThread = useCallback(
    async (input: { branch: string; worktreePath: string | null; envMode: DraftThreadEnvMode }) => {
      if (!activeProject) {
        throw new Error("No active project is available for this pull request.");
      }
      const activeProjectRef = scopeProjectRef(activeProject.environmentId, activeProject.id);
      const logicalProjectKey = deriveLogicalProjectKeyFromSettings(
        activeProject,
        projectGroupingSettings,
      );
      const storedDraftSession = getDraftSessionByLogicalProjectKey(
        logicalProjectKey,
        projectDraftFallbackKeys(activeProject, logicalProjectKey),
        activeProjectRef,
      );
      if (storedDraftSession) {
        setDraftThreadContext(storedDraftSession.draftId, input);
        setLogicalProjectDraftThreadId(
          logicalProjectKey,
          activeProjectRef,
          storedDraftSession.draftId,
          {
            threadId: storedDraftSession.threadId,
            ...input,
          },
        );
        if (routeKind !== "draft" || draftId !== storedDraftSession.draftId) {
          await navigate({
            to: "/draft/$draftId",
            params: buildDraftThreadRouteParams(storedDraftSession.draftId),
          });
        }
        return storedDraftSession.threadId;
      }

      const activeDraftSession = routeKind === "draft" && draftId ? getDraftSession(draftId) : null;
      if (
        !isServerThread &&
        activeDraftSession?.logicalProjectKey === logicalProjectKey &&
        draftId
      ) {
        setDraftThreadContext(draftId, input);
        setLogicalProjectDraftThreadId(logicalProjectKey, activeProjectRef, draftId, {
          threadId: activeDraftSession.threadId,
          createdAt: activeDraftSession.createdAt,
          runtimeMode: activeDraftSession.runtimeMode,
          interactionMode: activeDraftSession.interactionMode,
          ...input,
        });
        return activeDraftSession.threadId;
      }

      const nextDraftId = newDraftId();
      const nextThreadId = newThreadId();
      const targetInstanceId =
        activeProject.defaultModelSelection?.instanceId ??
        useComposerDraftStore.getState().stickyActiveProvider ??
        defaultInstanceIdForDriver(ProviderDriverKind.make("codex"));
      const resolution = resolveProviderSessionSelectionForInstance({
        instanceId: targetInstanceId,
        providers: activeEnvironment?.serverConfig?.providers ?? [],
        settings: {
          providerInstances: settings.providerInstances,
          providerSessionDefaults: settings.providerSessionDefaults,
        },
        projectSelection: activeProject.defaultModelSelection,
      });
      setLogicalProjectDraftThreadId(logicalProjectKey, activeProjectRef, nextDraftId, {
        threadId: nextThreadId,
        createdAt: new Date().toISOString(),
        runtimeMode: DEFAULT_RUNTIME_MODE,
        interactionMode: DEFAULT_INTERACTION_MODE,
        ...input,
      });
      setComposerDraftModelSelection(nextDraftId, resolution.modelSelection);
      if (resolution.fallback) {
        console.warn("Provider session default fallback", resolution.fallback);
      }
      await navigate({
        to: "/draft/$draftId",
        params: buildDraftThreadRouteParams(nextDraftId),
      });
      return nextThreadId;
    },
    [
      activeProject,
      activeEnvironment?.serverConfig?.providers,
      draftId,
      getDraftSession,
      getDraftSessionByLogicalProjectKey,
      isServerThread,
      navigate,
      projectGroupingSettings,
      routeKind,
      setComposerDraftModelSelection,
      setDraftThreadContext,
      setLogicalProjectDraftThreadId,
      settings.providerInstances,
      settings.providerSessionDefaults,
    ],
  );

  const handlePreparedPullRequestThread = useCallback(
    async (input: { branch: string; mode: "local" | "worktree" }) => {
      if (input.mode === "local") {
        await openOrReuseProjectDraftThread({
          branch: input.branch,
          worktreePath: null,
          envMode: "local",
        });
        return;
      }
      if (!activeProject) {
        throw new Error("No active project is available for this pull request.");
      }
      const nextThreadId = newThreadId();
      const targetInstanceId =
        activeProject.defaultModelSelection?.instanceId ??
        useComposerDraftStore.getState().stickyActiveProvider ??
        defaultInstanceIdForDriver(ProviderDriverKind.make("codex"));
      const resolution = resolveProviderSessionSelectionForInstance({
        instanceId: targetInstanceId,
        providers: activeEnvironment?.serverConfig?.providers ?? [],
        settings,
        projectSelection: activeProject.defaultModelSelection,
      });
      const result = await createManagedWorktree({
        environmentId: activeProject.environmentId,
        input: {
          commandId: newCommandId(),
          projectId: activeProject.id,
          threadId: nextThreadId,
          title: input.branch,
          refName: input.branch,
          newRefName: null,
          baseRefName: null,
          threadDefaults: {
            modelSelection: resolution.modelSelection,
            runtimeMode: DEFAULT_RUNTIME_MODE,
            interactionMode: DEFAULT_INTERACTION_MODE,
          },
        },
      });
      if (result._tag === "Failure") {
        throw squashAtomCommandFailure(result);
      }
      if (resolution.fallback) {
        console.warn("Provider session default fallback", resolution.fallback);
      }
      await navigate({
        to: "/$environmentId/$threadId",
        params: {
          environmentId: activeProject.environmentId,
          threadId: nextThreadId,
        },
      });
    },
    [
      activeEnvironment?.serverConfig?.providers,
      activeProject,
      createManagedWorktree,
      navigate,
      openOrReuseProjectDraftThread,
      settings,
    ],
  );

  useEffect(() => {
    // Panel variant: sidebar visited-state is host-owned; a panel must not touch it.
    if (isPanel) return;
    if (!serverThread?.id) return;
    const threadUpdatedAt = Date.parse(serverThread.updatedAt);
    if (Number.isNaN(threadUpdatedAt)) return;
    const lastVisitedAt = activeThreadLastVisitedAt ? Date.parse(activeThreadLastVisitedAt) : NaN;
    if (!Number.isNaN(lastVisitedAt) && lastVisitedAt >= threadUpdatedAt) return;

    markThreadVisited(
      scopedThreadKey(scopeThreadRef(serverThread.environmentId, serverThread.id)),
      serverThread.updatedAt,
    );
  }, [
    isPanel,
    activeThreadLastVisitedAt,
    markThreadVisited,
    serverThread?.environmentId,
    serverThread?.id,
    serverThread?.updatedAt,
  ]);

  const selectedProviderByThreadId = composerActiveProvider ?? null;
  // Once a thread selects an environment, never substitute the primary
  // environment's config while the selected environment is still loading.
  const serverConfig = activeThread
    ? (activeEnvironment?.serverConfig ?? null)
    : (primaryEnvironment?.serverConfig ?? null);
  const providerStatuses = serverConfig?.providers ?? EMPTY_PROVIDERS;
  const providerInstanceEntries = useMemo(
    () => applyProviderInstanceSettings(deriveProviderInstanceEntries(providerStatuses), settings),
    [providerStatuses, settings],
  );
  const instanceLabels = useMemo<ReadonlyMap<ProviderInstanceId, string>>(
    () => new Map(providerInstanceEntries.map((entry) => [entry.instanceId, entry.displayName])),
    [providerInstanceEntries],
  );
  const providerBinding = resolveThreadProviderBinding({
    thread: activeThread,
    projectDefaultModelSelection: activeProject?.defaultModelSelection,
    selectedProviderInstanceId: selectedProviderByThreadId,
    providers: providerStatuses,
    providerChosen: isServerThread,
  });
  const providerBindingConflictReason = providerBinding.conflict?.reason ?? null;
  // A chat keeps its provider when that provider is disabled or removed: name it and refuse
  // Send instead of submitting an instance the server rejects (#347).
  const boundProviderEntry = providerInstanceEntries.find(
    (entry) => entry.instanceId === providerBinding.instanceId,
  );
  const boundInstanceSettings = settings.providerInstances?.[providerBinding.instanceId];
  // An instance the server has not reported but settings still configure is only not known yet.
  const boundProviderUnavailable = boundProviderEntry
    ? !boundProviderEntry.enabled || !boundProviderEntry.isAvailable
    : boundInstanceSettings
      ? boundInstanceSettings.enabled === false
      : providerStatuses.length > 0;
  const unavailableProviderName =
    isServerThread &&
    serverConfig !== null &&
    activeEnvironmentUnavailableState === null &&
    providerBinding.conflict === null &&
    boundProviderUnavailable
      ? (boundProviderEntry?.displayName ?? formatProviderSlugLabel(providerBinding.instanceId))
      : null;
  const unavailableProviderReason =
    unavailableProviderName === null ? null : `${unavailableProviderName} is not available`;
  const unavailableProviderNeedsSetup = boundProviderEntry?.enabled === true;
  const unavailableProviderOnPrimary =
    activeThread !== undefined && activeThread.environmentId === primaryEnvironment?.environmentId;
  const versionMismatch = resolveServerConfigVersionMismatch(serverConfig);
  const versionMismatchDismissKey =
    versionMismatch && activeThread
      ? buildVersionMismatchDismissalKey(activeThread.environmentId, versionMismatch)
      : null;
  const [dismissedVersionMismatchKey, setDismissedVersionMismatchKey] = useState<string | null>(
    null,
  );
  const [resolvingTurnDeliveryMessageId, setResolvingTurnDeliveryMessageId] =
    useState<MessageId | null>(null);
  const versionMismatchDismissed =
    versionMismatchDismissKey === dismissedVersionMismatchKey ||
    isVersionMismatchDismissed(versionMismatchDismissKey);
  const showVersionMismatchBanner =
    versionMismatch !== null && versionMismatchDismissKey !== null && !versionMismatchDismissed;
  const hasMultipleRegisteredEnvironments = environments.length > 1;
  const versionMismatchServerLabel =
    hasMultipleRegisteredEnvironments && activeThread
      ? `${environmentById.get(activeThread.environmentId)?.label ?? serverConfig?.environment.label ?? activeThread.environmentId} server`
      : "server";
  const composerBannerItems = useMemo<ComposerBannerStackItem[]>(() => {
    const items: ComposerBannerStackItem[] = [];
    if (activeEnvironmentUnavailableState) {
      const connection = activeEnvironmentUnavailableState.connection;
      const target = environmentById.get(activeEnvironmentUnavailableState.environmentId)?.entry
        ?.target;
      const connectionActions = environmentConnectionActions(presentation, target);
      const permitsReconnect = connectionActions.reconnect;
      const showConnections = presentation.showRemoteDeviceControls;
      const isReconnecting =
        connection.phase === "connecting" || connection.phase === "reconnecting";
      items.push({
        id: `environment-unavailable:${activeEnvironmentUnavailableState.environmentId}`,
        variant: connection.phase === "error" ? "error" : "warning",
        icon: <WifiOffIcon />,
        ...describeUnavailableEnvironment(activeEnvironmentUnavailableState),
        actions:
          permitsReconnect || connectionActions.openRemoteServers || showConnections ? (
            <>
              {connectionActions.openRemoteServers ? (
                <Button size="xs" onClick={() => void navigate({ to: "/settings/remote-servers" })}>
                  Open Remote Servers
                </Button>
              ) : null}
              {permitsReconnect ? (
                <Button
                  size="xs"
                  disabled={isReconnecting}
                  onClick={() =>
                    void handleReconnectActiveEnvironment(
                      activeEnvironmentUnavailableState.environmentId,
                    )
                  }
                >
                  {isReconnecting ? "Reconnecting..." : "Reconnect"}
                </Button>
              ) : null}
              {showConnections ? (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => void navigate({ to: "/settings/remote-servers" })}
                >
                  Remote Servers
                </Button>
              ) : null}
            </>
          ) : undefined,
      });
    }
    if (workspaceUnavailable) {
      items.push({
        id: `workspace-unavailable:${activeThread?.id ?? "unknown"}`,
        variant: "warning",
        icon: <TriangleAlertIcon />,
        title: "Workspace unavailable",
        description: workspaceUnavailable,
      });
    }
    if (providerBinding.conflict) {
      items.push({
        id: `provider-binding-conflict:${providerBinding.conflict.instanceId}`,
        variant: "warning",
        icon: <TriangleAlertIcon />,
        title: "Provider session conflict",
        description: providerBinding.conflict.reason,
      });
    }
    if (unavailableProviderReason) {
      items.push({
        id: `provider-unavailable:${providerBinding.instanceId}`,
        variant: "warning",
        icon: <TriangleAlertIcon />,
        title: unavailableProviderReason,
        // An agent that is enabled but not usable (not installed, not signed in) needs its setup
        // checked, not enabling.
        description: unavailableProviderOnPrimary
          ? unavailableProviderNeedsSetup
            ? "This chat stays on it. Check its install and sign-in in Settings → Providers, or add a chat with another agent from the + menu."
            : "This chat stays on it. Enable it in Settings → Providers, or add a chat with another agent from the + menu."
          : unavailableProviderNeedsSetup
            ? "This chat stays on it. Check its install and sign-in on this chat's server, or add a chat with another agent from the + menu."
            : "This chat stays on it. Enable it on this chat's server, or add a chat with another agent from the + menu.",
        ...(unavailableProviderOnPrimary
          ? {
              actions: (
                <Button size="xs" onClick={() => void navigate({ to: "/settings/providers" })}>
                  Open Providers
                </Button>
              ),
            }
          : {}),
      });
    }
    if (showVersionMismatchBanner && versionMismatch && versionMismatchDismissKey) {
      items.push({
        id: `version-mismatch:${versionMismatchDismissKey}`,
        variant: "warning",
        icon: <TriangleAlertIcon />,
        title: "Client and server versions differ",
        description: (
          <>
            Client {versionMismatch.clientVersion} is connected to {versionMismatchServerLabel}{" "}
            {versionMismatch.serverVersion}. Sync them if RPC calls or reconnects fail.
          </>
        ),
        dismissLabel: "Dismiss version mismatch warning",
        onDismiss: () => {
          dismissVersionMismatch(versionMismatchDismissKey);
          setDismissedVersionMismatchKey(versionMismatchDismissKey);
        },
      });
    }
    return items;
  }, [
    activeEnvironmentUnavailableState,
    activeThread?.id,
    handleReconnectActiveEnvironment,
    environmentById,
    navigate,
    presentation,
    providerBinding.conflict,
    providerBinding.instanceId,
    unavailableProviderNeedsSetup,
    unavailableProviderOnPrimary,
    unavailableProviderReason,
    setDismissedVersionMismatchKey,
    showVersionMismatchBanner,
    versionMismatch,
    versionMismatchDismissKey,
    versionMismatchServerLabel,
    workspaceUnavailable,
  ]);
  const { lockedProvider, lockedProviderInstanceId } = providerBinding;
  const lockProviderPickerToActiveInstance = isPanel || lockedProviderInstanceId !== null;
  const unlockedSelectedProvider = resolveSelectableProvider(
    providerStatuses,
    providerBinding.instanceId,
  );
  const selectedProvider: ProviderDriverKind =
    lockedProvider ?? providerBinding.driver ?? unlockedSelectedProvider;
  const phase = derivePhase(activeThread?.session ?? null);
  const threadActivities = activeThread?.activities ?? EMPTY_ACTIVITIES;
  const threadReasoning = activeThread?.reasoning ?? EMPTY_REASONING;
  // Thoughts sort among tool calls by the time each began (#173).
  const workLogEntries = useMemo(
    () => [
      ...deriveWorkLogEntries(threadActivities),
      ...deriveReasoningWorkEntries(threadReasoning),
    ],
    [threadActivities, threadReasoning],
  );
  const [settledPendingRequestTokens, setSettledPendingRequestTokens] = useState<
    ReadonlyArray<string>
  >([]);
  const settledPendingRequestTokenSet = useMemo(
    () => new Set(settledPendingRequestTokens),
    [settledPendingRequestTokens],
  );
  const markPendingRequestSettled = useCallback(
    (threadKey: string, requestId: ApprovalRequestId, openingId: string) => {
      const token = pendingUserInputStateKey(threadKey, requestId, openingId);
      setSettledPendingRequestTokens((existing) =>
        existing.includes(token) ? existing : [...existing, token],
      );
    },
    [],
  );
  const rawPendingApprovals = useMemo(
    () => derivePendingApprovals(threadActivities),
    [threadActivities],
  );
  const rawPendingUserInputs = useMemo(
    () => derivePendingUserInputs(threadActivities),
    [threadActivities],
  );
  const pendingApprovals = useMemo(
    () =>
      rawPendingApprovals.filter(
        (entry) =>
          !settledPendingRequestTokenSet.has(
            pendingUserInputStateKey(
              routeThreadKey,
              entry.requestId,
              pendingUserInputOpeningId(entry),
            ),
          ),
      ),
    [rawPendingApprovals, routeThreadKey, settledPendingRequestTokenSet],
  );
  const pendingUserInputs = useMemo(
    () =>
      rawPendingUserInputs.filter(
        (entry) =>
          !settledPendingRequestTokenSet.has(
            pendingUserInputStateKey(
              routeThreadKey,
              entry.requestId,
              pendingUserInputOpeningId(entry),
            ),
          ),
      ),
    [rawPendingUserInputs, routeThreadKey, settledPendingRequestTokenSet],
  );
  const activePendingUserInput = pendingUserInputs[0] ?? null;
  const activePendingOpeningId = activePendingUserInput
    ? pendingUserInputOpeningId(activePendingUserInput)
    : undefined;
  const activePendingStateKey =
    activePendingUserInput && activePendingOpeningId
      ? pendingUserInputStateKey(
          routeThreadKey,
          activePendingUserInput.requestId,
          activePendingOpeningId,
        )
      : null;
  const activePendingQuestionIds = useMemo(() => {
    const ids = new Set<string>();
    if (!activePendingUserInput) {
      return ids;
    }
    for (const question of activePendingUserInput.questions) {
      ids.add(question.id);
    }
    return ids;
  }, [activePendingUserInput]);
  const activePendingSecretQuestionIds = useMemo(() => {
    const ids = new Set<string>();
    if (!activePendingUserInput) {
      return ids;
    }
    for (const question of activePendingUserInput.questions) {
      if (question.isSecret) {
        ids.add(question.id);
      }
    }
    return ids;
  }, [activePendingUserInput]);
  const reopenedUserInputRequestIds = useMemo(() => {
    const requestCounts = new Map<string, number>();
    const settledBefore = new Set<string>();
    for (const activity of threadActivities) {
      const payload =
        activity.payload && typeof activity.payload === "object"
          ? (activity.payload as Record<string, unknown>)
          : null;
      const reqId = payload && typeof payload.requestId === "string" ? payload.requestId : null;
      if (!reqId) continue;
      if (activity.kind === "user-input.requested") {
        requestCounts.set(reqId, (requestCounts.get(reqId) ?? 0) + 1);
      } else if (
        activity.kind === "user-input.resolved" ||
        activity.kind === "user-input.expired"
      ) {
        settledBefore.add(reqId);
      }
    }
    const reopened = new Set<string>();
    for (const [reqId, count] of requestCounts) {
      if (count > 1 || settledBefore.has(reqId)) {
        reopened.add(reqId);
      }
    }
    return reopened;
  }, [threadActivities]);
  const activePendingAllowLegacyFallback = activePendingUserInput
    ? !reopenedUserInputRequestIds.has(activePendingUserInput.requestId)
    : false;
  const activePendingDraftAnswers = useMemo(() => {
    if (!activePendingUserInput || !activePendingStateKey) {
      return EMPTY_PENDING_USER_INPUT_ANSWERS;
    }
    return (
      pendingUserInputAnswersByRequestId[activePendingStateKey] ??
      loadPendingUserInputDraft(
        routeThreadKey,
        activePendingUserInput.requestId,
        activePendingOpeningId,
        activePendingSecretQuestionIds,
        activePendingQuestionIds,
        {
          allowLegacyFallback: activePendingAllowLegacyFallback,
          openingCreatedAt: activePendingUserInput.createdAt,
        },
      ) ??
      EMPTY_PENDING_USER_INPUT_ANSWERS
    );
  }, [
    activePendingAllowLegacyFallback,
    activePendingOpeningId,
    activePendingQuestionIds,
    activePendingSecretQuestionIds,
    activePendingStateKey,
    activePendingUserInput,
    pendingUserInputAnswersByRequestId,
    routeThreadKey,
  ]);
  const activePendingRequestId = activePendingUserInput?.requestId ?? null;
  const activePendingCreatedAt = activePendingUserInput?.createdAt;
  const activePendingQuestions = activePendingUserInput?.questions ?? null;
  // Compute the initial first-unanswered index only when a request opens or restores;
  // live edits lock the index in `pendingUserInputQuestionIndexByRequestId` so typing or
  // toggling multi-select options never jumps between questions mid-answer.
  const initialPendingQuestionIndex = useMemo(() => {
    if (!activePendingRequestId || !activePendingQuestions) {
      return 0;
    }
    const restoredDraft =
      loadPendingUserInputDraft(
        routeThreadKey,
        activePendingRequestId,
        activePendingOpeningId,
        activePendingSecretQuestionIds,
        activePendingQuestionIds,
        {
          allowLegacyFallback: activePendingAllowLegacyFallback,
          openingCreatedAt: activePendingCreatedAt,
        },
      ) ?? EMPTY_PENDING_USER_INPUT_ANSWERS;
    return findFirstUnansweredPendingUserInputQuestionIndex(activePendingQuestions, restoredDraft);
  }, [
    activePendingAllowLegacyFallback,
    activePendingCreatedAt,
    activePendingOpeningId,
    activePendingQuestionIds,
    activePendingQuestions,
    activePendingRequestId,
    activePendingSecretQuestionIds,
    routeThreadKey,
  ]);
  const activePendingQuestionIndex = activePendingStateKey
    ? (pendingUserInputQuestionIndexByRequestId[activePendingStateKey] ??
      initialPendingQuestionIndex)
    : 0;
  const activePendingCollapsed = activePendingStateKey
    ? Boolean(pendingUserInputCollapsedByRequestId[activePendingStateKey])
    : false;
  const supportsUserInputDisposition =
    providerBinding.status?.supportsUserInputDisposition === true;
  const activePendingUserInputCanCancel =
    supportsUserInputDisposition &&
    providerSupportsPendingUserInputCancel(activeThread?.session?.providerName ?? selectedProvider);
  const activePendingUserInputCanSkipAll = supportsUserInputDisposition;
  const activeThreadLoadState = useThreadFindLoadState(
    routeKind === "server" ? routeThreadRef : null,
  );
  const activeThreadIsLive =
    routeKind !== "server" ||
    (activeThreadLoadState.status === "live" &&
      activeThreadLoadState.hasData &&
      serverThread !== null);
  useEffect(() => {
    // Only prune drafts against a live thread snapshot, never a stale cached snapshot
    // that could predate a newer pending question, and never clear a request currently
    // open in `pendingUserInputs` (e.g. reopened after an earlier expiry in history).
    if (!activeThreadIsLive) {
      return;
    }
    migrateLegacyPendingUserInputDraftsForThread(
      routeThreadKey,
      pendingUserInputs.map((entry) => ({
        requestId: entry.requestId,
        openingId: pendingUserInputOpeningId(entry),
        openingCreatedAt: entry.createdAt,
        allowLegacyMigration: !reopenedUserInputRequestIds.has(entry.requestId),
        questionIds: new Set(entry.questions.map((question) => question.id)),
        secretQuestionIds: new Set(
          entry.questions.filter((question) => question.isSecret).map((question) => question.id),
        ),
      })),
    );
    const openDraftKeys = new Set(
      pendingUserInputs.map((entry) =>
        pendingUserInputDraftKey(entry.requestId, pendingUserInputOpeningId(entry)),
      ),
    );
    prunePendingUserInputDraftsForThread(routeThreadKey, openDraftKeys);
  }, [activeThreadIsLive, pendingUserInputs, reopenedUserInputRequestIds, routeThreadKey]);
  const activePendingProgress = useMemo(
    () =>
      activePendingUserInput
        ? derivePendingUserInputProgress(
            activePendingUserInput.questions,
            activePendingDraftAnswers,
            activePendingQuestionIndex,
          )
        : null,
    [activePendingDraftAnswers, activePendingQuestionIndex, activePendingUserInput],
  );
  const activePendingResolvedAnswers = useMemo(
    () =>
      activePendingUserInput
        ? buildPendingUserInputAnswers(activePendingUserInput.questions, activePendingDraftAnswers)
        : null,
    [activePendingDraftAnswers, activePendingUserInput],
  );
  const activePendingIsResponding = activePendingUserInput
    ? respondingUserInputRequestIds.includes(activePendingUserInput.requestId)
    : false;
  const activeProposedPlan = useMemo(() => {
    if (!latestTurnSettled) {
      return null;
    }
    return findLatestProposedPlan(
      activeThread?.proposedPlans ?? [],
      activeLatestTurn?.turnId ?? null,
    );
  }, [activeLatestTurn?.turnId, activeThread?.proposedPlans, latestTurnSettled]);
  const sidebarProposedPlan = useMemo(
    () =>
      findSidebarProposedPlan({
        threads: threadPlanCatalog,
        latestTurn: activeLatestTurn,
        latestTurnSettled,
        threadId: activeThread?.id ?? null,
      }),
    [activeLatestTurn, activeThread?.id, latestTurnSettled, threadPlanCatalog],
  );
  const activePlan = useMemo(
    () => deriveActivePlanState(threadActivities, activeLatestTurn?.turnId ?? undefined),
    [activeLatestTurn?.turnId, threadActivities],
  );
  // A review panel reports findings; implementing them is not a review's job (D42).
  const isCodeReviewThread = activeThread?.codeReview === true;
  const planSidebarLabel =
    isCodeReviewThread && sidebarProposedPlan
      ? "Review findings"
      : sidebarProposedPlan || interactionMode === "plan"
        ? "Plan"
        : "Tasks";
  const showPlanFollowUpPrompt =
    !isCodeReviewThread &&
    pendingUserInputs.length === 0 &&
    interactionMode === "plan" &&
    latestTurnSettled &&
    hasActionableProposedPlan(activeProposedPlan);
  const activePendingApproval = pendingApprovals[0] ?? null;
  const {
    beginLocalDispatch,
    resetLocalDispatch,
    localDispatchStartedAt,
    activeDeliveryStartedAt,
    cancellableDeliveryThreadId,
    cancellableDeliveryMessageId,
    canCancelPendingSend,
    isPreparingWorktree,
    isSendBusy,
    isSendActivelyWorking,
  } = useLocalDispatchState({
    activeThread,
    activeLatestTurn,
    phase,
    activePendingApproval: activePendingApproval?.requestId ?? null,
    activePendingUserInput: activePendingUserInput?.requestId ?? null,
    localError: isServerThread ? localServerError : localDraftError,
  });
  const queuedMessages = useMemo(
    () => selectQueuedMessages(activeThread?.messages ?? []),
    [activeThread?.messages],
  );
  const blocker = useMemo(
    () => findBlockingDelivery(activeThread?.messages ?? []),
    [activeThread?.messages],
  );
  const sessionLastErrorClass = serverThread?.session?.lastErrorClass ?? null;
  const sessionLastErrorReason = serverThread?.session?.lastErrorReason ?? null;
  const sessionLastError = formatSessionLastError({
    lastError: serverThread?.session?.lastError,
    lastErrorClass: sessionLastErrorClass,
    lastErrorReason: sessionLastErrorReason,
  });
  const sessionLastErrorShownInline = useMemo(
    () =>
      isServerThread &&
      localServerError === null &&
      isSessionErrorShownInline({
        sessionLastError,
        sessionLastErrorClass,
        blockingDeliveryDetail: blocker?.delivery?.detail ?? null,
        workLogEntries,
        activities: threadActivities,
        latestTurnId: activeLatestTurn?.turnId ?? null,
      }),
    [
      activeLatestTurn?.turnId,
      blocker?.delivery?.detail,
      isServerThread,
      localServerError,
      sessionLastError,
      sessionLastErrorClass,
      threadActivities,
      workLogEntries,
    ],
  );
  const threadError = isServerThread
    ? (localServerError ?? (sessionLastErrorShownInline ? null : sessionLastError))
    : localDraftError;
  // Attribute the banner. `session.lastError` is mixed-provenance and
  // `localServerError` is a BiBCode command that failed, so rendering them
  // identically made a provider outage read as a BiBCode defect.
  const threadErrorAttributionText =
    threadError === null || !isServerThread
      ? null
      : threadErrorAttribution({
          isBiBCodeAction: localServerError !== null,
          errorClass: sessionLastErrorClass,
          errorReason: sessionLastErrorReason,
          providerName: serverThread?.session?.providerName ?? null,
        });
  const blockingId = blocker?.id ?? null;
  const blockingCreatedAt = blocker?.createdAt ?? null;
  const blockingOffersRetry = blocker?.delivery ? deliveryOffersRetry(blocker.delivery) : true;
  const blockingDelivery = useMemo(
    () =>
      blockingId !== null && blockingCreatedAt !== null
        ? { id: blockingId, createdAt: blockingCreatedAt, offersRetry: blockingOffersRetry }
        : null,
    [blockingId, blockingCreatedAt, blockingOffersRetry],
  );
  const supportsTurnSteer = providerBinding.status?.supportsTurnSteer === true;
  const supportsCompaction = providerBinding.status?.supportsCompaction === true;
  const compaction = activeThread?.compaction;
  const compactionFailedMessageId = compaction?.failedMessageId ?? null;
  const composerPhase = composerPhaseWhileCompacting(phase, compaction !== undefined);
  const hasPendingApproval = activePendingApproval !== null;
  const hasPendingUserInput = pendingUserInputs.some((entry) => entry.isBlocking !== false);
  const queueSessionStatus = activeThread?.session?.status ?? null;
  const queuedStatuses = useMemo(() => {
    return queuedMessages.map((message, index) =>
      deriveQueuedCardStatus({
        index,
        phase,
        sessionStatus: queueSessionStatus,
        supportsTurnSteer,
        delivery: message.delivery!,
        hasPendingApproval,
        hasPendingUserInput,
        waitingBehind:
          blockingDelivery !== null && waitsBehind(message, blockingDelivery)
            ? { offersRetry: blockingDelivery.offersRetry }
            : null,
      }),
    );
  }, [
    queuedMessages,
    phase,
    queueSessionStatus,
    supportsTurnSteer,
    hasPendingApproval,
    hasPendingUserInput,
    blockingDelivery,
  ]);
  const [resolvingQueuedMessageId, setResolvingQueuedMessageId] = useState<MessageId | null>(null);
  const [queuedMessageErrors, setQueuedMessageErrors] = useState<Record<string, string>>({});
  const queuedActionsInFlightRef = useRef(new Set<MessageId>());
  const stoppingQueueRef = useRef(false);
  const currentQueueThreadKeyRef = useRef<string | null>(routeThreadKey);
  useLayoutEffect(() => {
    currentQueueThreadKeyRef.current = routeThreadKey;
    return () => {
      currentQueueThreadKeyRef.current = null;
    };
  }, [routeThreadKey]);
  useEffect(
    () => () => {
      for (const attempt of attachmentSendControllers.current.values()) {
        if (attempt.threadKey !== routeThreadKey) continue;
        if (attempt.phase === "staging") {
          attempt.controller.abort();
          attempt.restore();
        }
      }
      const retained = stagedAttachmentAttempts.get(routeThreadRef);
      const admitting = [...attachmentSendControllers.current.values()].some(
        (attempt) => attempt.threadKey === routeThreadKey && attempt.phase === "admitting",
      );
      if (
        retained &&
        !retained.ambiguousAdmission &&
        !admitting &&
        !stagedAttachmentAttempts.isBusy(routeThreadRef)
      ) {
        stagedAttachmentAttempts.delete(routeThreadRef);
        void releaseStagedAttachments({ environmentId, input: retained.attachments });
      }
    },
    [environmentId, releaseStagedAttachments, routeThreadKey, routeThreadRef],
  );
  const previousQueueMessagesRef = useRef({ threadKey: routeThreadKey, messages: queuedMessages });
  useEffect(() => {
    const previous = previousQueueMessagesRef.current;
    if (previous.threadKey === routeThreadKey) {
      const currentIds = new Set(queuedMessages.map((message) => message.id));
      for (const message of previous.messages) {
        if (!currentIds.has(message.id)) queuedMessageCache.forget(message.id);
      }
    }
    for (const message of activeThread?.messages ?? []) {
      if (message.delivery?.state === "delivered" || message.delivery?.state === "dismissed") {
        queuedMessageCache.forget(message.id);
      }
    }
    previousQueueMessagesRef.current = { threadKey: routeThreadKey, messages: queuedMessages };
  }, [activeThread?.messages, queuedMessages, routeThreadKey]);
  const isWorking =
    phase === "running" ||
    (isSendActivelyWorking && !hasActiveAttachmentUpload) ||
    isConnecting ||
    isRevertingCheckpoint;
  const sendStartedAt = localDispatchStartedAt ?? activeDeliveryStartedAt;
  const activeWorkStartedAt =
    phase !== "running" && sendStartedAt !== null
      ? sendStartedAt
      : deriveActiveWorkStartedAt(activeLatestTurn, activeThread?.session ?? null, sendStartedAt);
  useEffect(() => {
    attachmentPreviewHandoffByMessageIdRef.current = attachmentPreviewHandoffByMessageId;
  }, [attachmentPreviewHandoffByMessageId]);
  const clearAttachmentPreviewHandoff = useCallback(
    (messageId: MessageId, previewUrls?: ReadonlyArray<string>) => {
      delete attachmentPreviewPromotionInFlightByMessageIdRef.current[messageId];
      const currentPreviewUrls =
        previewUrls ?? attachmentPreviewHandoffByMessageIdRef.current[messageId] ?? [];
      setAttachmentPreviewHandoffByMessageId((existing) => {
        if (!(messageId in existing)) {
          return existing;
        }
        const next = { ...existing };
        delete next[messageId];
        attachmentPreviewHandoffByMessageIdRef.current = next;
        return next;
      });
      for (const previewUrl of currentPreviewUrls) {
        revokeBlobPreviewUrl(previewUrl);
      }
    },
    [],
  );
  const clearAttachmentPreviewHandoffs = useCallback(() => {
    attachmentPreviewPromotionInFlightByMessageIdRef.current = {};
    for (const previewUrls of Object.values(attachmentPreviewHandoffByMessageIdRef.current)) {
      for (const previewUrl of previewUrls) {
        revokeBlobPreviewUrl(previewUrl);
      }
    }
    attachmentPreviewHandoffByMessageIdRef.current = {};
    setAttachmentPreviewHandoffByMessageId({});
  }, []);
  useEffect(() => {
    return () => {
      clearAttachmentPreviewHandoffs();
      for (const message of optimisticUserMessagesRef.current) {
        revokeUserMessagePreviewUrls(message);
      }
    };
  }, [clearAttachmentPreviewHandoffs]);
  const handoffAttachmentPreviews = useCallback((messageId: MessageId, previewUrls: string[]) => {
    if (previewUrls.length === 0) return;

    const previousPreviewUrls = attachmentPreviewHandoffByMessageIdRef.current[messageId] ?? [];
    const nextPreviewUrlSet = new Set(previewUrls);
    for (const previewUrl of previousPreviewUrls) {
      if (!nextPreviewUrlSet.has(previewUrl)) {
        revokeBlobPreviewUrl(previewUrl);
      }
    }
    setAttachmentPreviewHandoffByMessageId((existing) => {
      const next = {
        ...existing,
        [messageId]: previewUrls,
      };
      attachmentPreviewHandoffByMessageIdRef.current = next;
      return next;
    });
  }, []);
  const serverMessages = activeThread?.messages;
  const serverImageAttachmentIds = useMemo(() => {
    const attachmentIds = new Set<string>();
    for (const message of serverMessages ?? []) {
      for (const attachment of message.attachments ?? []) {
        if (attachment.type !== "image") continue;
        attachmentIds.add(attachment.id);
      }
    }
    return [...attachmentIds];
  }, [serverMessages]);
  const serverAttachmentResources = useMemo(
    () =>
      serverImageAttachmentIds.map((attachmentId) => ({
        _tag: "attachment" as const,
        attachmentId,
      })),
    [serverImageAttachmentIds],
  );
  const serverAttachmentUrls = useAssetUrls(environmentId, serverAttachmentResources);
  const serverAttachmentUrlById = useMemo(
    () =>
      new Map(
        serverImageAttachmentIds.flatMap((attachmentId, index) => {
          const url = serverAttachmentUrls[index];
          return url ? [[attachmentId, url] as const] : [];
        }),
      ),
    [serverImageAttachmentIds, serverAttachmentUrls],
  );
  const displayServerMessages = useMemo<ReadonlyArray<ChatMessage>>(() => {
    if (!serverMessages) return [];
    return serverMessages.map((message) => {
      if (!message.attachments || message.attachments.length === 0) {
        return message;
      }
      return {
        ...message,
        attachments: message.attachments.map((attachment) => {
          if (attachment.type !== "image") return attachment;
          const previewUrl = serverAttachmentUrlById.get(attachment.id);
          return previewUrl ? { ...attachment, previewUrl } : attachment;
        }),
      };
    });
  }, [serverAttachmentUrlById, serverMessages]);
  useEffect(() => {
    if (typeof Image === "undefined" || displayServerMessages.length === 0) {
      return;
    }

    const cleanups: Array<() => void> = [];
    const userMessagesById = new Map<string, ChatMessage>(
      displayServerMessages
        .filter((message) => message.role === "user")
        .map((message) => [String(message.id), message] as const),
    );

    for (const [messageId, handoffPreviewUrls] of Object.entries(
      attachmentPreviewHandoffByMessageId,
    )) {
      if (attachmentPreviewPromotionInFlightByMessageIdRef.current[messageId]) {
        continue;
      }

      const serverMessage = userMessagesById.get(messageId);
      if (!serverMessage?.attachments || serverMessage.attachments.length === 0) {
        continue;
      }

      const serverPreviewUrls = serverMessage.attachments.flatMap((attachment) =>
        attachment.type === "image" && attachment.previewUrl ? [attachment.previewUrl] : [],
      );
      if (
        serverPreviewUrls.length === 0 ||
        serverPreviewUrls.length !== handoffPreviewUrls.length ||
        serverPreviewUrls.some((previewUrl) => previewUrl.startsWith("blob:"))
      ) {
        continue;
      }

      attachmentPreviewPromotionInFlightByMessageIdRef.current[messageId] = true;

      let cancelled = false;
      const imageInstances: HTMLImageElement[] = [];

      const preloadServerPreviews = Promise.all(
        serverPreviewUrls.map(
          (previewUrl) =>
            new Promise<void>((resolve, reject) => {
              const image = new Image();
              imageInstances.push(image);
              const handleLoad = () => resolve();
              const handleError = () =>
                reject(new Error(`Failed to load server preview for ${messageId}.`));
              image.addEventListener("load", handleLoad, { once: true });
              image.addEventListener("error", handleError, { once: true });
              image.src = previewUrl;
            }),
        ),
      );

      void preloadServerPreviews
        .then(() => {
          if (cancelled) {
            return;
          }
          clearAttachmentPreviewHandoff(messageId as MessageId, handoffPreviewUrls);
        })
        .catch(() => {
          if (!cancelled) {
            delete attachmentPreviewPromotionInFlightByMessageIdRef.current[messageId];
          }
        });

      cleanups.push(() => {
        cancelled = true;
        delete attachmentPreviewPromotionInFlightByMessageIdRef.current[messageId];
        for (const image of imageInstances) {
          image.src = "";
        }
      });
    }

    return () => {
      for (const cleanup of cleanups) {
        cleanup();
      }
    };
  }, [attachmentPreviewHandoffByMessageId, clearAttachmentPreviewHandoff, displayServerMessages]);
  const timelineMessages = useMemo(() => {
    const messages = displayServerMessages;
    const serverMessagesWithPreviewHandoff =
      Object.keys(attachmentPreviewHandoffByMessageId).length === 0
        ? messages
        : // Spread only fires for the few messages that actually changed;
          // unchanged ones early-return their original reference.
          // In-place mutation would break React's immutable state contract.
          messages.map((message) => {
            if (
              message.role !== "user" ||
              !message.attachments ||
              message.attachments.length === 0
            ) {
              return message;
            }
            const handoffPreviewUrls = attachmentPreviewHandoffByMessageId[message.id];
            if (!handoffPreviewUrls || handoffPreviewUrls.length === 0) {
              return message;
            }

            let changed = false;
            let imageIndex = 0;
            const attachments = message.attachments.map((attachment) => {
              if (attachment.type !== "image") {
                return attachment;
              }
              const handoffPreviewUrl = handoffPreviewUrls[imageIndex];
              imageIndex += 1;
              if (!handoffPreviewUrl || attachment.previewUrl === handoffPreviewUrl) {
                return attachment;
              }
              changed = true;
              return {
                ...attachment,
                previewUrl: handoffPreviewUrl,
              };
            });

            return changed ? { ...message, attachments } : message;
          });

    if (optimisticUserMessages.length === 0) {
      return serverMessagesWithPreviewHandoff;
    }
    const serverIds = new Set(serverMessagesWithPreviewHandoff.map((message) => message.id));
    const pendingMessages = optimisticUserMessages.filter((message) => !serverIds.has(message.id));
    if (pendingMessages.length === 0) {
      return serverMessagesWithPreviewHandoff;
    }
    return [...serverMessagesWithPreviewHandoff, ...pendingMessages];
  }, [attachmentPreviewHandoffByMessageId, displayServerMessages, optimisticUserMessages]);
  const timelineEntries = useMemo(
    () =>
      deriveTimelineEntries(
        timelineMessages.filter((message) => !isQueuedTimelineMessage(message)),
        activeThread?.proposedPlans ?? [],
        workLogEntries,
        activeThread?.history,
      ),
    [activeThread?.history, activeThread?.proposedPlans, timelineMessages, workLogEntries],
  );
  // Older history still on the server (#226): the timeline's top row and scroll load its pages.
  const olderHistoryLoading = useThreadOlderHistory(routeKind === "server" ? routeThreadRef : null);
  const onLoadOlderHistory = useCallback(() => {
    if (olderHistoryLoading) runOlderHistoryLoad(olderHistoryLoading.loadOlder);
  }, [olderHistoryLoading]);
  const hasOlderHistory = activeThread?.history?.hasOlder === true;
  const olderHistoryRows = activeThread?.history?.olderRows ?? 0;
  const timelineOlderHistory = useMemo<TimelineOlderHistory | null>(
    () =>
      hasOlderHistory && olderHistoryLoading
        ? {
            olderRows: olderHistoryRows,
            status: olderHistoryLoading.status,
            onLoadOlder: onLoadOlderHistory,
          }
        : null,
    [hasOlderHistory, olderHistoryLoading, olderHistoryRows, onLoadOlderHistory],
  );
  const { turnDiffSummaries, inferredCheckpointTurnCountByTurnId } =
    useTurnDiffSummaries(activeThread);
  const turnDiffSummaryByAssistantMessageId = useMemo(() => {
    const byMessageId = new Map<MessageId, TurnDiffSummary>();
    for (const summary of turnDiffSummaries) {
      if (!summary.assistantMessageId) continue;
      byMessageId.set(summary.assistantMessageId, summary);
    }
    return byMessageId;
  }, [turnDiffSummaries]);
  const isSideChat = activeThread?.sideChat === true;
  const sideChatHostThreadId = isSideChat ? (activeThread?.hostThreadId ?? null) : null;
  const sideChatEnvironmentId = activeThread?.environmentId ?? null;
  const sideChatHostRef = useMemo(
    () =>
      sideChatEnvironmentId !== null && sideChatHostThreadId !== null
        ? scopeThreadRef(sideChatEnvironmentId, sideChatHostThreadId)
        : null,
    [sideChatEnvironmentId, sideChatHostThreadId],
  );
  const bringBackSummary = useMemo(
    () => (isSideChat ? composeSideChatBringBack(activeThread?.messages ?? []) : null),
    [activeThread?.messages, isSideChat],
  );
  const revertTurnCountByUserMessageId = useMemo(() => {
    const byUserMessageId = new Map<MessageId, number>();
    // A side chat shares its host's checkout and cannot restore files (the server refuses).
    if (isSideChat) return byUserMessageId;
    for (let index = 0; index < timelineEntries.length; index += 1) {
      const entry = timelineEntries[index];
      if (!entry || entry.kind !== "message" || entry.message.role !== "user") {
        continue;
      }

      for (let nextIndex = index + 1; nextIndex < timelineEntries.length; nextIndex += 1) {
        const nextEntry = timelineEntries[nextIndex];
        if (!nextEntry || nextEntry.kind !== "message") {
          continue;
        }
        if (nextEntry.message.role === "user") {
          break;
        }
        const summary = turnDiffSummaryByAssistantMessageId.get(nextEntry.message.id);
        if (!summary) {
          continue;
        }
        const turnCount =
          summary.checkpointTurnCount ?? inferredCheckpointTurnCountByTurnId[summary.turnId];
        if (typeof turnCount !== "number") {
          break;
        }
        byUserMessageId.set(entry.message.id, Math.max(0, turnCount - 1));
        break;
      }
    }

    return byUserMessageId;
  }, [
    inferredCheckpointTurnCountByTurnId,
    isSideChat,
    timelineEntries,
    turnDiffSummaryByAssistantMessageId,
  ]);

  const gitCwd = activeProject
    ? projectScriptCwd({
        project: { cwd: activeProject.workspaceRoot },
        worktreePath: activeThread?.worktreePath ?? null,
      })
    : null;
  const gitStatusQuery = useEnvironmentQuery(
    gitCwd === null || workspaceUnavailable !== null
      ? null
      : vcsEnvironment.status({
          environmentId,
          input: { cwd: gitCwd },
        }),
  );
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const availableEditors = useAtomValue(primaryServerAvailableEditorsAtom);
  const activeProviderStatus = providerBinding.status;
  const timelineProviderCapabilities = useProviderCapabilities({
    environmentId,
    instanceId: providerBinding.instanceId,
    cwd: gitCwd,
  });
  const timelineSkills = useMemo<ServerProvider["skills"]>(() => {
    const checkoutSkills = timelineProviderCapabilities.data?.skills;
    const globalSkills = activeProviderStatus?.skills ?? EMPTY_PROVIDER_SKILLS;
    if (!checkoutSkills || checkoutSkills.length === 0) {
      return globalSkills;
    }
    if (globalSkills.length === 0) {
      return checkoutSkills;
    }
    const seen = new Set(checkoutSkills.map((skill) => skill.name));
    return [...checkoutSkills, ...globalSkills.filter((skill) => !seen.has(skill.name))];
  }, [activeProviderStatus?.skills, timelineProviderCapabilities.data?.skills]);
  const centerHostLabel = activeProviderStatus
    ? activeProviderStatus.displayName?.trim() || providerDriverLabel(activeProviderStatus.driver)
    : lockedProviderInstanceId
      ? formatProviderSlugLabel(lockedProviderInstanceId)
      : providerDriverLabel(providerBinding.driver ?? selectedProvider);
  const activeProjectCwd = activeProject?.workspaceRoot ?? null;
  const activeThreadWorktreePath = activeThread?.worktreePath ?? null;
  const activeWorkspaceRoot = activeThreadWorktreePath ?? activeProjectCwd ?? undefined;
  const filePreviewViewKey =
    activeProject && activeWorkspaceRoot
      ? JSON.stringify([
          activeProject.environmentId,
          activeWorkspaceRoot,
          typeof composerDraftTarget === "string" ? "draft" : "thread",
          typeof composerDraftTarget === "string"
            ? composerDraftTarget
            : scopedThreadKey(composerDraftTarget),
        ])
      : null;
  // Default true while loading to avoid toolbar flicker.
  const isGitRepo = gitStatusQuery.data?.isRepo ?? true;
  const gitRightPanelAvailable = activeProject !== null && isGitRepo;
  const terminalRightPanelAvailable = activeProject !== null && workspaceUnavailable === null;
  const pipelinesSettingEnabled = settings.pipelinesEnabled !== false;
  const pullRequestsSettingEnabled = settings.pullRequestsEnabled !== false;
  const serverCapabilities = serverConfig?.environment.capabilities ?? null;
  const pipelinesSupportedByServer = serverCapabilities?.pipelinesReads === true;
  const pullRequestsSupportedByServer = serverCapabilities?.pullRequestsReads === true;
  const pipelinesRightPanelAvailable =
    gitRightPanelAvailable && pipelinesSettingEnabled && pipelinesSupportedByServer;
  const pullRequestRightPanelAvailable =
    gitRightPanelAvailable && pullRequestsSettingEnabled && pullRequestsSupportedByServer;
  const pipelinesRightPanelDisabledReason = !pipelinesSettingEnabled
    ? "Pipelines are turned off in Settings → Source Control."
    : serverCapabilities === null
      ? "Waiting for Pipelines capabilities."
      : !pipelinesSupportedByServer
        ? "Update this environment's server to use Pipelines."
        : undefined;
  const pullRequestRightPanelDisabledReason = !pullRequestsSettingEnabled
    ? "Pull requests are turned off in Settings → Source Control."
    : serverCapabilities === null
      ? "Waiting for Pull Requests capabilities."
      : !pullRequestsSupportedByServer
        ? "This environment does not support Pull Requests."
        : undefined;
  const composerContextEnvironmentLabel =
    activeEnvironment?.label ??
    environmentById.get(environmentId)?.label ??
    serverConfig?.environment.label ??
    null;
  const composerContextStripState = useMemo(
    () =>
      deriveComposerContextStripState({
        environmentLabel: composerContextEnvironmentLabel,
        projectCwd: activeProjectCwd,
        worktreePath: activeThreadWorktreePath,
        fallbackBranch: activeThread?.branch ?? null,
        vcsStatus:
          gitCwd === null || workspaceUnavailable !== null
            ? null
            : {
                data: gitStatusQuery.data,
                isPending: gitStatusQuery.isPending,
                error: gitStatusQuery.error,
              },
      }),
    [
      activeProjectCwd,
      activeThread?.branch,
      activeThreadWorktreePath,
      composerContextEnvironmentLabel,
      gitCwd,
      gitStatusQuery.data,
      gitStatusQuery.error,
      gitStatusQuery.isPending,
      workspaceUnavailable,
    ],
  );
  const terminalShortcutLabelOptions = useMemo(
    () => ({
      context: {
        terminalFocus: true,
        terminalOpen: hasTerminalSurface,
      },
    }),
    [hasTerminalSurface],
  );
  const splitTerminalShortcutLabel = useMemo(
    () => shortcutLabelForCommand(keybindings, "terminal.split", terminalShortcutLabelOptions),
    [keybindings, terminalShortcutLabelOptions],
  );
  const splitTerminalVerticalShortcutLabel = useMemo(
    () =>
      shortcutLabelForCommand(keybindings, "terminal.splitVertical", terminalShortcutLabelOptions),
    [keybindings, terminalShortcutLabelOptions],
  );
  const newTerminalShortcutLabel = useMemo(
    () => shortcutLabelForCommand(keybindings, "terminal.new", terminalShortcutLabelOptions),
    [keybindings, terminalShortcutLabelOptions],
  );
  const closeTerminalShortcutLabel = useMemo(
    () => shortcutLabelForCommand(keybindings, "terminal.close", terminalShortcutLabelOptions),
    [keybindings, terminalShortcutLabelOptions],
  );
  const onToggleDiff = useCallback(() => {
    if (!isServerThread) {
      return;
    }
    if (!diffOpen) {
      onDiffPanelOpen?.();
    }
    if (activeThreadRef) {
      useRightPanelStore.getState().toggle(activeThreadRef, "diff");
    }
  }, [activeThreadRef, diffOpen, isServerThread, onDiffPanelOpen]);

  const envLocked = Boolean(
    activeThread &&
    (threadHasMessages(activeThread) ||
      (activeThread.session !== null && activeThread.session.status !== "stopped")),
  );

  // Thread errors go through latest handlers (#204): a memoized setter recreated with the route
  // chained old ChatView renders through every callback that held it. The route decides where
  // an error is shown, so an operation that awaits resolves its target before the first await
  // and writes there; a thread switch or reconnect meanwhile cannot redirect its error.
  const resolveThreadErrorTarget = useLatestHandler(
    (targetThreadId: ThreadId | null): ThreadErrorTarget | null => {
      if (!targetThreadId) return null;
      if (
        serverThread &&
        targetThreadId === routeThreadRef.threadId &&
        serverThread.environmentId === routeThreadRef.environmentId &&
        serverThread.id === targetThreadId
      ) {
        return { store: "server", key: routeThreadKey };
      }
      return { store: "draft", key: draftId ?? targetThreadId };
    },
  );
  const writeThreadError = useLatestHandler(
    (target: ThreadErrorTarget | null, error: string | null) => {
      if (target === null) return;
      const nextError = sanitizeThreadErrorMessage(error);
      const setErrors =
        target.store === "server" ? setLocalServerErrorsByThreadKey : setLocalDraftErrorsByDraftId;
      setErrors((existing) => {
        if ((existing[target.key] ?? null) === nextError) {
          return existing;
        }
        return {
          ...existing,
          [target.key]: nextError,
        };
      });
    },
  );
  /** Sets a thread's error where the current route shows it; for synchronous callers. */
  const setThreadError = useLatestHandler(
    (targetThreadId: ThreadId | null, error: string | null) => {
      writeThreadError(resolveThreadErrorTarget(targetThreadId), error);
    },
  );

  const focusComposer = useCallback(() => {
    readComposerHandle(composerRef)?.focusAtEnd();
  }, [composerRef]);
  const scheduleComposerFocus = useCallback(() => {
    window.requestAnimationFrame(() => {
      focusComposer();
    });
  }, [focusComposer]);
  // An empty side chat opened from `:btw` or the menu is ready to type in once it shows.
  const panelThreadShown = isPanel && activeThread !== undefined;
  useEffect(() => {
    if (panelThreadShown && takeComposerFocusRequest(routeThreadRef)) scheduleComposerFocus();
  }, [panelThreadShown, routeThreadRef, scheduleComposerFocus]);
  const addTerminalContextToDraft = useCallback(
    (selection: TerminalContextSelection) => {
      readComposerHandle(composerRef)?.addTerminalContext(selection);
    },
    [composerRef],
  );
  const persistProjectScripts = useCallback(
    async (input: {
      projectId: ProjectId;
      projectCwd: string;
      previousScripts: ReadonlyArray<ProjectScript>;
      nextScripts: ReadonlyArray<ProjectScript>;
      keybinding?: string | null;
      keybindingCommand: KeybindingCommand;
    }): Promise<AtomCommandResult<void, unknown>> => {
      const updateResult = mapAtomCommandResult(
        await updateProject({
          environmentId,
          input: {
            projectId: input.projectId,
            scripts: input.nextScripts,
          },
        }),
        () => undefined,
      );
      if (updateResult._tag === "Failure") {
        return updateResult;
      }

      const keybindingRule = decodeProjectScriptKeybindingRule({
        keybinding: input.keybinding,
        command: input.keybindingCommand,
      });

      if (isDesktopHost && keybindingRule) {
        return mapAtomCommandResult(
          await upsertKeybinding({
            environmentId,
            input: keybindingRule,
          }),
          () => undefined,
        );
      }
      return updateResult;
    },
    [environmentId, updateProject, upsertKeybinding],
  );
  const saveProjectScript = useCallback(
    async (input: NewProjectScriptInput): Promise<AtomCommandResult<void, unknown>> => {
      if (!activeProject) {
        return AsyncResult.success(undefined);
      }
      const nextId = nextProjectScriptId(
        input.name,
        activeProject.scripts.map((script) => script.id),
      );
      const nextScript: ProjectScript = {
        id: nextId,
        name: input.name,
        command: input.command,
        icon: input.icon,
        runOnWorktreeCreate: input.runOnWorktreeCreate,
      };
      const nextScripts = input.runOnWorktreeCreate
        ? [
            ...activeProject.scripts.map((script) =>
              script.runOnWorktreeCreate ? { ...script, runOnWorktreeCreate: false } : script,
            ),
            nextScript,
          ]
        : [...activeProject.scripts, nextScript];

      return persistProjectScripts({
        projectId: activeProject.id,
        projectCwd: activeProject.workspaceRoot,
        previousScripts: activeProject.scripts,
        nextScripts,
        keybinding: input.keybinding,
        keybindingCommand: commandForProjectScript(nextId),
      });
    },
    [activeProject, persistProjectScripts],
  );
  const updateProjectScript = useCallback(
    async (
      scriptId: string,
      input: NewProjectScriptInput,
    ): Promise<AtomCommandResult<void, unknown>> => {
      if (!activeProject) {
        return AsyncResult.success(undefined);
      }
      const existingScript = activeProject.scripts.find((script) => script.id === scriptId);
      if (!existingScript) {
        return AsyncResult.failure(Cause.fail(new Error("Script not found.")));
      }

      const updatedScript: ProjectScript = {
        ...existingScript,
        name: input.name,
        command: input.command,
        icon: input.icon,
        runOnWorktreeCreate: input.runOnWorktreeCreate,
      };
      const nextScripts = activeProject.scripts.map((script) =>
        script.id === scriptId
          ? updatedScript
          : input.runOnWorktreeCreate
            ? { ...script, runOnWorktreeCreate: false }
            : script,
      );

      return persistProjectScripts({
        projectId: activeProject.id,
        projectCwd: activeProject.workspaceRoot,
        previousScripts: activeProject.scripts,
        nextScripts,
        keybinding: input.keybinding,
        keybindingCommand: commandForProjectScript(scriptId),
      });
    },
    [activeProject, persistProjectScripts],
  );
  const deleteProjectScript = useCallback(
    async (scriptId: string): Promise<AtomCommandResult<void, unknown>> => {
      if (!activeProject) {
        return AsyncResult.success(undefined);
      }
      const nextScripts = activeProject.scripts.filter((script) => script.id !== scriptId);

      const deletedName = activeProject.scripts.find((s) => s.id === scriptId)?.name;

      const result = await persistProjectScripts({
        projectId: activeProject.id,
        projectCwd: activeProject.workspaceRoot,
        previousScripts: activeProject.scripts,
        nextScripts,
        keybinding: null,
        keybindingCommand: commandForProjectScript(scriptId),
      });
      if (result._tag === "Success") {
        toastManager.add({
          type: "success",
          title: `Deleted action "${deletedName ?? "Unknown"}"`,
        });
      } else if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not delete action",
            description: error instanceof Error ? error.message : "An unexpected error occurred.",
          }),
        );
      }
      return result;
    },
    [activeProject, persistProjectScripts],
  );

  const handleRuntimeModeChange = useCallback(
    (mode: RuntimeMode) => {
      if (mode === runtimeMode) return;
      setComposerDraftRuntimeMode(composerDraftTarget, mode);
      if (isLocalDraftThread) {
        setDraftThreadContext(composerDraftTarget, { runtimeMode: mode });
      }
      scheduleComposerFocus();
    },
    [
      isLocalDraftThread,
      runtimeMode,
      scheduleComposerFocus,
      composerDraftTarget,
      setComposerDraftRuntimeMode,
      setDraftThreadContext,
    ],
  );

  const handleInteractionModeChange = useCallback(
    (mode: ProviderInteractionMode) => {
      if (mode === interactionMode) return;
      setComposerDraftInteractionMode(composerDraftTarget, mode);
      if (isLocalDraftThread) {
        setDraftThreadContext(composerDraftTarget, { interactionMode: mode });
      }
      scheduleComposerFocus();
    },
    [
      interactionMode,
      isLocalDraftThread,
      scheduleComposerFocus,
      composerDraftTarget,
      setComposerDraftInteractionMode,
      setDraftThreadContext,
    ],
  );
  const toggleInteractionMode = useCallback(() => {
    handleInteractionModeChange(interactionMode === "plan" ? "default" : "plan");
  }, [handleInteractionModeChange, interactionMode]);
  const dismissPlanSidebarForCurrentTurn = useCallback(() => {
    planSidebarDismissedForTurnRef.current =
      activePlan?.turnId ?? sidebarProposedPlan?.turnId ?? "__dismissed__";
  }, [activePlan?.turnId, sidebarProposedPlan?.turnId]);
  const togglePlanSidebar = useCallback(() => {
    if (!activeThreadRef) return;
    if (planSidebarOpen) {
      dismissPlanSidebarForCurrentTurn();
    } else {
      planSidebarDismissedForTurnRef.current = null;
    }
    useRightPanelStore.getState().toggle(activeThreadRef, "plan");
  }, [activeThreadRef, dismissPlanSidebarForCurrentTurn, planSidebarOpen]);
  const closePlanSidebar = useCallback(() => {
    if (!activeThreadRef) return;
    setMaximizedRightPanelThreadKey(null);
    useRightPanelStore.getState().close(activeThreadRef);
    dismissPlanSidebarForCurrentTurn();
  }, [activeThreadRef, dismissPlanSidebarForCurrentTurn]);
  const createBrowserSurface = useCallback(() => {
    if (!activeThreadRef) return;
    void addBrowserSurface({ threadRef: activeThreadRef, openPreview });
  }, [activeThreadRef, openPreview]);
  const addDiffSurface = useCallback(() => {
    if (!activeThreadRef || !gitRightPanelAvailable) return;
    const store = useRightPanelStore.getState();
    const existingDiff = selectThreadRightPanelState(
      store.byThreadKey,
      activeThreadRef,
    ).surfaces.find((surface) => surface.kind === "diff");
    if (existingDiff) {
      store.activateSurface(activeThreadRef, existingDiff.id);
    } else {
      store.open(activeThreadRef, "diff");
    }
    onDiffPanelOpen?.();
  }, [activeThreadRef, gitRightPanelAvailable, onDiffPanelOpen]);
  const addSourceControlSurface = useCallback(() => {
    if (!activeThreadRef || !gitRightPanelAvailable) return;
    useRightPanelStore.getState().open(activeThreadRef, "sourceControl");
  }, [activeThreadRef, gitRightPanelAvailable]);
  const addFilesSurface = useCallback(() => {
    if (!activeThreadRef || !activeProject) return;
    useRightPanelStore.getState().open(activeThreadRef, "files");
  }, [activeProject, activeThreadRef]);
  const addGitManagerSurface = useCallback(() => {
    if (!activeThreadRef || !gitRightPanelAvailable) return;
    useRightPanelStore.getState().open(activeThreadRef, "gitManager");
  }, [activeThreadRef, gitRightPanelAvailable]);
  const addPipelinesSurface = useCallback(() => {
    if (!activeThreadRef || !pipelinesRightPanelAvailable) return;
    useRightPanelStore.getState().open(activeThreadRef, "pipelines");
  }, [activeThreadRef, pipelinesRightPanelAvailable]);
  const addPullRequestSurface = useCallback(() => {
    if (!activeThreadRef || !pullRequestRightPanelAvailable) return;
    useRightPanelStore.getState().open(activeThreadRef, "pullRequest");
  }, [activeThreadRef, pullRequestRightPanelAvailable]);
  const openEmbeddedMergeRequest = useCallback(
    (target: {
      readonly number: number;
      readonly provider: PullRequestsProviderKind;
      readonly cwd?: string;
    }) => {
      if (!activeThreadRef) return;
      useRightPanelStore
        .getState()
        .openPullRequest(activeThreadRef, target, undefined, { returnTo: "pipelines" });
    },
    [activeThreadRef],
  );
  const openEmbeddedGitManagerPullRequest = useCallback(
    (target: {
      readonly number: number;
      readonly provider: SourceControlProviderKind;
      readonly cwd: string;
    }) => {
      if (!activeThreadRef) return;
      useRightPanelStore.getState().openPullRequest(activeThreadRef, target);
    },
    [activeThreadRef],
  );
  const embeddedPipelineState = useRightPanelStore((state) =>
    activeThreadRef
      ? (state.embeddedPipelineByThreadKey[scopedThreadKey(activeThreadRef)] ?? null)
      : null,
  );
  const handleEmbeddedPipelineStateChange = useCallback(
    (next: EmbeddedPipelineViewState | null) => {
      if (!activeThreadRef) return;
      useRightPanelStore.getState().setEmbeddedPipeline(activeThreadRef, next);
    },
    [activeThreadRef],
  );
  const deviceAvailability = useDevicePreviewsAvailability(activeThreadRef?.environmentId ?? null);
  const addDeviceSurface = useCallback(() => {
    if (!activeThreadRef) return;
    useRightPanelStore.getState().open(activeThreadRef, "device");
  }, [activeThreadRef]);
  // Hidden, not disabled, while the setting is off: Settings is the way in.
  const onAddDevice = deviceAvailability.enabled ? addDeviceSurface : undefined;
  const availableFallbackSingletons = useMemo<ReadonlySet<FallbackSingletonKind>>(() => {
    const available = new Set<FallbackSingletonKind>();
    if (activeProject !== null) available.add("files");
    if (terminalRightPanelAvailable) available.add("terminal");
    if (gitRightPanelAvailable) {
      available.add("sourceControl");
      available.add("diff");
      available.add("gitManager");
    }
    if (pipelinesRightPanelAvailable) available.add("pipelines");
    if (pullRequestRightPanelAvailable) available.add("pullRequest");
    if (onAddDevice !== undefined) available.add("device");
    return available;
  }, [
    activeProject,
    gitRightPanelAvailable,
    onAddDevice,
    pipelinesRightPanelAvailable,
    pullRequestRightPanelAvailable,
    terminalRightPanelAvailable,
  ]);
  useEffect(() => {
    if (!activeThreadRef) return;
    useRightPanelStore
      .getState()
      .reconcileBrowserSurfaces(activeThreadRef, Object.keys(activePreviewState.sessions), {
        availableSingletons: availableFallbackSingletons,
      });
  }, [activePreviewState.sessions, activeThreadRef, availableFallbackSingletons]);
  const openFileSurface = useCallback(
    (relativePath: string) => {
      if (!activeThreadRef || !activeProject) return;
      useRightPanelStore.getState().openFile(activeThreadRef, relativePath);
    },
    [activeProject, activeThreadRef],
  );
  const openInPreferredEditor = useOpenInPreferredEditor(
    activeThreadRef?.environmentId ?? null,
    availableEditors,
  );
  const openGitManagerCheckoutFile = useCallback(
    (checkoutCwd: string, relativePath: string) => {
      if (checkoutCwd === gitCwd) {
        openFileSurface(relativePath);
        return;
      }
      if (availableEditors.length === 0) return;
      void openInPreferredEditor(joinWorkspacePath(checkoutCwd, relativePath));
    },
    [availableEditors.length, gitCwd, openFileSurface, openInPreferredEditor],
  );
  const gitManagerOpenCheckoutFileDisabledReason = useCallback(
    (checkoutCwd: string): string | null =>
      checkoutCwd === gitCwd || availableEditors.length > 0
        ? null
        : "Configure an editor in Settings to open files from another checkout.",
    [availableEditors.length, gitCwd],
  );
  const togglePreviewPanel = useCallback(() => {
    if (!activeThreadRef || !isPreviewSupportedInRuntime()) return;
    if (previewPanelOpen) {
      useRightPanelStore.getState().close(activeThreadRef);
      return;
    }
    const activeTabId = activePreviewState.activeTabId;
    if (activeTabId) {
      useRightPanelStore.getState().openBrowser(activeThreadRef, activeTabId);
    } else {
      createBrowserSurface();
    }
  }, [activePreviewState.activeTabId, activeThreadRef, createBrowserSurface, previewPanelOpen]);
  const closePreviewPanel = useCallback(() => {
    if (activeThreadRef) {
      setMaximizedRightPanelThreadKey(null);
      useRightPanelStore.getState().close(activeThreadRef);
    }
  }, [activeThreadRef]);
  const reserveActiveTerminalId = useCallback((): TerminalIdReservation | null => {
    if (!activeThreadRef) return null;
    const centerTerminalIds = selectThreadCenterPanelState(
      useCenterPanelStore.getState().byThreadKey,
      activeThreadRef,
    ).surfaces.flatMap((surface) => (surface.kind === "terminal" ? [surface.terminalId] : []));
    const rightTerminalIds = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      activeThreadRef,
    ).surfaces.flatMap((surface) => (surface.kind === "terminal" ? surface.terminalIds : []));
    const pendingOverflowIds =
      useRightPanelStore.getState().migratedOverflowTerminalIdsByThreadKey[
        scopedThreadKey(activeThreadRef)
      ] ?? [];
    return reserveTerminalId(activeThreadRef, [
      ...activeKnownTerminalIds,
      ...centerTerminalIds,
      ...rightTerminalIds,
      ...pendingOverflowIds,
    ]);
  }, [activeKnownTerminalIds, activeThreadRef]);
  const openReservedRightPanelTerminal = useCallback(
    (reservation: TerminalIdReservation, cwd: string) => {
      if (!activeThreadRef || !activeThreadId || !activeProject) {
        reservation.release();
        return;
      }
      void (async () => {
        await openTerminal({
          environmentId: activeThreadRef.environmentId,
          input: {
            threadId: activeThreadId,
            terminalId: reservation.terminalId,
            cwd,
            ...(activeThreadWorktreePath != null ? { worktreePath: activeThreadWorktreePath } : {}),
            env: projectScriptRuntimeEnv({
              project: { cwd: activeProject.workspaceRoot },
              worktreePath: activeThreadWorktreePath,
            }),
          },
        });
      })().finally(() => {
        reservation.release();
      });
    },
    [activeProject, activeThreadId, activeThreadRef, activeThreadWorktreePath, openTerminal],
  );
  const addTerminalSurface = useCallback(() => {
    if (!activeThreadRef || !activeThreadId || !activeProject || workspaceUnavailable) return;
    const store = useRightPanelStore.getState();
    const existingTerminal = selectThreadRightPanelState(
      store.byThreadKey,
      activeThreadRef,
    ).surfaces.find((surface) => surface.kind === "terminal");
    if (existingTerminal && existingTerminal.terminalIds.length >= MAX_TERMINALS_PER_GROUP) {
      store.activateSurface(activeThreadRef, existingTerminal.id);
      setTerminalFocusRequestId((value) => value + 1);
      return;
    }
    const cwd = gitCwd ?? activeProject.workspaceRoot;
    const reservation = reserveActiveTerminalId();
    if (!reservation) return;
    const terminalId = reservation.terminalId;
    if (existingTerminal) {
      const didSplit = store.splitTerminal(
        activeThreadRef,
        existingTerminal.id,
        terminalId,
        "horizontal",
      );
      if (!didSplit) {
        reservation.release();
        return;
      }
    } else {
      store.openTerminal(activeThreadRef, terminalId);
    }
    setTerminalFocusRequestId((value) => value + 1);
    openReservedRightPanelTerminal(reservation, cwd);
  }, [
    activeProject,
    activeThreadId,
    activeThreadRef,
    gitCwd,
    openReservedRightPanelTerminal,
    reserveActiveTerminalId,
    workspaceUnavailable,
  ]);
  const selectTerminalSurface = useCallback(() => {
    if (!activeThreadRef || !activeThreadId || !activeProject || workspaceUnavailable) return;
    const store = useRightPanelStore.getState();
    const existingTerminal = selectThreadRightPanelState(
      store.byThreadKey,
      activeThreadRef,
    ).surfaces.find((surface) => surface.kind === "terminal");
    if (existingTerminal) {
      store.activateSurface(activeThreadRef, existingTerminal.id);
      setTerminalFocusRequestId((value) => value + 1);
      return;
    }
    addTerminalSurface();
  }, [activeProject, activeThreadId, activeThreadRef, addTerminalSurface, workspaceUnavailable]);
  const pendingMigratedOverflowTerminalIds = useRightPanelStore((state) =>
    activeThreadRef
      ? (state.migratedOverflowTerminalIdsByThreadKey[scopedThreadKey(activeThreadRef)] ?? null)
      : null,
  );
  const retiringOverflowTerminalKeysRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (
      !activeThreadRef ||
      !pendingMigratedOverflowTerminalIds ||
      pendingMigratedOverflowTerminalIds.length === 0
    ) {
      return;
    }
    const threadKey = scopedThreadKey(activeThreadRef);
    const centerTerminalIds = new Set(
      selectThreadCenterPanelState(
        useCenterPanelStore.getState().byThreadKey,
        activeThreadRef,
      ).surfaces.flatMap((surface) => (surface.kind === "terminal" ? [surface.terminalId] : [])),
    );
    const rightTerminalIds = new Set(
      selectThreadRightPanelState(
        useRightPanelStore.getState().byThreadKey,
        activeThreadRef,
      ).surfaces.flatMap((surface) => (surface.kind === "terminal" ? surface.terminalIds : [])),
    );
    const persistedCheck = readPersistedRightPanelOverflowCheck(activeThreadRef);
    const staleOverflowIds: string[] = [];
    for (const terminalId of pendingMigratedOverflowTerminalIds) {
      const retireKey = `${threadKey}:${terminalId}`;
      if (retiringOverflowTerminalKeysRef.current.has(retireKey)) continue;
      // Never retire an ID that is already live in this window, referenced in persisted
      // surfaces by another window, or already acknowledged in shared storage by another window.
      const alreadyRetiredOrReused =
        centerTerminalIds.has(terminalId) ||
        rightTerminalIds.has(terminalId) ||
        (persistedCheck.hasPersistedState &&
          (!persistedCheck.pendingOverflowIds.has(terminalId) ||
            persistedCheck.activeTerminalIds.has(terminalId)));
      if (alreadyRetiredOrReused) {
        staleOverflowIds.push(terminalId);
        continue;
      }
      retiringOverflowTerminalKeysRef.current.add(retireKey);
      void retireTerminalResource({
        environmentId: activeThreadRef.environmentId,
        threadId: activeThreadRef.threadId,
        terminalId,
      })
        .then((result) => {
          if (result === "closed") {
            useRightPanelStore
              .getState()
              .acknowledgeMigratedOverflowTerminalIds(activeThreadRef, [terminalId]);
          }
        })
        .finally(() => {
          retiringOverflowTerminalKeysRef.current.delete(retireKey);
        });
    }
    if (staleOverflowIds.length > 0) {
      useRightPanelStore
        .getState()
        .acknowledgeMigratedOverflowTerminalIds(activeThreadRef, staleOverflowIds);
    }
  }, [activeThreadRef, pendingMigratedOverflowTerminalIds, retireTerminalResource]);
  const splitPanelTerminal = useCallback(
    (direction: "horizontal" | "vertical" = "horizontal") => {
      if (
        !activeThreadRef ||
        !activeThreadId ||
        !activeProject ||
        workspaceUnavailable !== null ||
        activeRightPanelSurface?.kind !== "terminal" ||
        activeRightPanelSurface.terminalIds.length >= MAX_TERMINALS_PER_GROUP
      ) {
        return;
      }
      const cwd = gitCwd ?? activeProject.workspaceRoot;
      const reservation = reserveActiveTerminalId();
      if (!reservation) return;
      const terminalId = reservation.terminalId;
      const didSplit = useRightPanelStore
        .getState()
        .splitTerminal(activeThreadRef, activeRightPanelSurface.id, terminalId, direction);
      if (!didSplit) {
        reservation.release();
        return;
      }
      setTerminalFocusRequestId((value) => value + 1);
      openReservedRightPanelTerminal(reservation, cwd);
    },
    [
      activeProject,
      activeRightPanelSurface,
      activeThreadId,
      activeThreadRef,
      gitCwd,
      openReservedRightPanelTerminal,
      reserveActiveTerminalId,
      workspaceUnavailable,
    ],
  );
  const splitPanelTerminalVertical = useCallback(() => {
    splitPanelTerminal("vertical");
  }, [splitPanelTerminal]);
  const activatePanelTerminal = useCallback(
    (terminalId: string) => {
      if (!activeThreadRef || activeRightPanelSurface?.kind !== "terminal") return;
      useRightPanelStore
        .getState()
        .activateTerminal(activeThreadRef, activeRightPanelSurface.id, terminalId);
      setTerminalFocusRequestId((value) => value + 1);
    },
    [activeRightPanelSurface, activeThreadRef],
  );
  const closePanelTerminal = useCallback(
    (terminalId: string) => {
      if (!activeThreadRef || activeRightPanelSurface?.kind !== "terminal") return;
      const closePromise = retireTerminalResource({
        environmentId: activeThreadRef.environmentId,
        threadId: activeThreadRef.threadId,
        terminalId,
      });
      useRightPanelStore
        .getState()
        .closeTerminal(activeThreadRef, activeRightPanelSurface.id, terminalId);
      setTerminalFocusRequestId((value) => value + 1);
      return closePromise;
    },
    [activeRightPanelSurface, activeThreadRef, retireTerminalResource],
  );
  const activateRightPanelSurface = useCallback(
    (surface: RightPanelSurface) => {
      if (!activeThreadRef) return;
      if (surface.kind === "plan") {
        planSidebarDismissedForTurnRef.current = null;
      } else if (planSidebarOpen) {
        dismissPlanSidebarForCurrentTurn();
      }
      useRightPanelStore.getState().activateSurface(activeThreadRef, surface.id);
      if (surface.kind === "preview" && surface.resourceId) {
        setActivePreviewTab(activeThreadRef, surface.resourceId);
      }
      if (surface.kind === "terminal") {
        setTerminalFocusRequestId((value) => value + 1);
      }
      if (surface.kind === "diff" && !diffOpen) {
        onDiffPanelOpen?.();
      }
    },
    [activeThreadRef, diffOpen, dismissPlanSidebarForCurrentTurn, onDiffPanelOpen, planSidebarOpen],
  );
  const toggleRightPanel = useCallback(() => {
    if (!activeThreadRef) return;
    if (effectiveRightPanelOpen) {
      if (planSidebarOpen) {
        closePlanSidebar();
      } else {
        closePreviewPanel();
      }
      return;
    }
    useRightPanelStore.getState().toggleVisibility(activeThreadRef);
  }, [
    activeThreadRef,
    closePlanSidebar,
    closePreviewPanel,
    effectiveRightPanelOpen,
    planSidebarOpen,
  ]);
  const toggleRightPanelMaximized = useCallback(() => {
    if (!canMaximizeRightPanel) return;
    setMaximizedRightPanelThreadKey((threadKey) =>
      threadKey === routeThreadKey ? null : routeThreadKey,
    );
  }, [canMaximizeRightPanel, routeThreadKey]);
  const cleanupRightPanelSurfaces = useCallback(
    (surfaces: readonly RightPanelSurface[]) => {
      if (!activeThreadRef) return;
      if (surfaces.some((surface) => surface.kind === "plan")) {
        dismissPlanSidebarForCurrentTurn();
      }

      for (const surface of surfaces) {
        if (surface.kind === "preview" && surface.resourceId) {
          void closePreviewSession({
            closePreview,
            snapshot: activePreviewState.sessions[surface.resourceId] ?? null,
            tabId: surface.resourceId,
            threadRef: activeThreadRef,
          });
        }
        if (surface.kind === "terminal") {
          for (const terminalId of surface.terminalIds) {
            void retireTerminalResource({
              environmentId: activeThreadRef.environmentId,
              threadId: activeThreadRef.threadId,
              terminalId,
            });
          }
        }
      }
    },
    [
      activeThreadRef,
      activePreviewState.sessions,
      closePreview,
      dismissPlanSidebarForCurrentTurn,
      retireTerminalResource,
    ],
  );
  const syncActivePreviewSurface = useCallback(() => {
    if (!activeThreadRef) return;
    const state = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      activeThreadRef,
    );
    if (
      state.isOpen &&
      state.activeSurfaceId === null &&
      resolveFallbackSingletonKind(availableFallbackSingletons) === "terminal"
    ) {
      selectTerminalSurface();
      return;
    }
    const nextActiveSurface = selectActiveRightPanelSurface(
      useRightPanelStore.getState().byThreadKey,
      activeThreadRef,
    );
    if (nextActiveSurface?.kind === "preview" && nextActiveSurface.resourceId) {
      setActivePreviewTab(activeThreadRef, nextActiveSurface.resourceId);
    }
  }, [activeThreadRef, availableFallbackSingletons, selectTerminalSurface]);
  const closeRightPanelSurface = useCallback(
    (surface: RightPanelSurface) => {
      if (!activeThreadRef) return;
      cleanupRightPanelSurfaces([surface]);
      useRightPanelStore.getState().closeSurface(activeThreadRef, surface.id, {
        availableSingletons: availableFallbackSingletons,
      });
      syncActivePreviewSurface();
    },
    [
      activeThreadRef,
      availableFallbackSingletons,
      cleanupRightPanelSurfaces,
      syncActivePreviewSurface,
    ],
  );
  const closeOtherRightPanelSurfaces = useCallback(
    (surface: RightPanelSurface) => {
      if (!activeThreadRef) return;
      const dynamicToClose = rightPanelState.surfaces.filter(
        (entry) => isDynamicRightPanelSurface(entry) && entry.id !== surface.id,
      );
      if (dynamicToClose.length === 0) return;
      cleanupRightPanelSurfaces(dynamicToClose);
      useRightPanelStore.getState().closeSurfaces(
        activeThreadRef,
        dynamicToClose.map((entry) => entry.id),
        { availableSingletons: availableFallbackSingletons },
      );
      syncActivePreviewSurface();
    },
    [
      activeThreadRef,
      availableFallbackSingletons,
      cleanupRightPanelSurfaces,
      rightPanelState.surfaces,
      syncActivePreviewSurface,
    ],
  );
  const closeRightPanelSurfacesToRight = useCallback(
    (surface: RightPanelSurface) => {
      if (!activeThreadRef) return;
      const dynamicSurfaces = rightPanelState.surfaces.filter(isDynamicRightPanelSurface);
      const surfaceIndex = dynamicSurfaces.findIndex((entry) => entry.id === surface.id);
      if (surfaceIndex < 0) return;
      const dynamicToClose = dynamicSurfaces.slice(surfaceIndex + 1);
      if (dynamicToClose.length === 0) return;
      cleanupRightPanelSurfaces(dynamicToClose);
      useRightPanelStore.getState().closeSurfaces(
        activeThreadRef,
        dynamicToClose.map((entry) => entry.id),
        { availableSingletons: availableFallbackSingletons },
      );
      syncActivePreviewSurface();
    },
    [
      activeThreadRef,
      availableFallbackSingletons,
      cleanupRightPanelSurfaces,
      rightPanelState.surfaces,
      syncActivePreviewSurface,
    ],
  );
  const closeAllRightPanelSurfaces = useCallback(() => {
    if (!activeThreadRef) return;
    const dynamicToClose = rightPanelState.surfaces.filter(isDynamicRightPanelSurface);
    if (dynamicToClose.length === 0) return;
    cleanupRightPanelSurfaces(dynamicToClose);
    useRightPanelStore.getState().closeSurfaces(
      activeThreadRef,
      dynamicToClose.map((entry) => entry.id),
      { availableSingletons: availableFallbackSingletons },
    );
    syncActivePreviewSurface();
  }, [
    activeThreadRef,
    availableFallbackSingletons,
    cleanupRightPanelSurfaces,
    rightPanelState.surfaces,
    syncActivePreviewSurface,
  ]);
  // Only the host renders the right panel; a panel chat never shows one.
  const closeDisplayedRightPanelSurface = closeRightPanelSurface;
  const closeOtherDisplayedRightPanelSurfaces = closeOtherRightPanelSurfaces;
  const closeDisplayedRightPanelSurfacesToRight = closeRightPanelSurfacesToRight;
  const closeAllDisplayedRightPanelSurfaces = closeAllRightPanelSurfaces;
  const copyRightPanelFilePath = useCallback((relativePath: string) => {
    if (!isClipboardTextWriteSupported()) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Failed to copy path",
          description: CLIPBOARD_COPY_FAILED_DESCRIPTION,
        }),
      );
      return;
    }

    void writeTextToClipboard(relativePath, "path").then(
      () => {
        toastManager.add({
          type: "success",
          title: "Path copied",
          description: relativePath,
        });
      },
      (error) => {
        console.error(error);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Failed to copy path",
            description: CLIPBOARD_COPY_FAILED_DESCRIPTION,
          }),
        );
      },
    );
  }, []);
  useEffect(
    () =>
      subscribePreviewAction((action) => {
        if (action === "toggle-panel") togglePreviewPanel();
      }),
    [togglePreviewPanel],
  );
  const persistThreadSettingsForNextTurn = useCallback(
    async (input: {
      threadId: ThreadId;
      createdAt: string;
      modelSelection?: ModelSelection;
      runtimeMode: RuntimeMode;
      interactionMode: ProviderInteractionMode;
    }): Promise<AtomCommandResult<void, unknown>> => {
      if (!serverThread) {
        return AsyncResult.success(undefined);
      }

      let result: AtomCommandResult<void, unknown> = AsyncResult.success(undefined);
      if (
        input.modelSelection !== undefined &&
        (input.modelSelection.model !== serverThread.modelSelection.model ||
          input.modelSelection.instanceId !== serverThread.modelSelection.instanceId ||
          JSON.stringify(input.modelSelection.options ?? null) !==
            JSON.stringify(serverThread.modelSelection.options ?? null))
      ) {
        result = mapAtomCommandResult(
          await updateThreadMetadata({
            environmentId,
            input: {
              threadId: input.threadId,
              modelSelection: input.modelSelection,
            },
          }),
          () => undefined,
        );
        if (result._tag === "Failure") {
          return result;
        }
      }

      if (input.runtimeMode !== serverThread.runtimeMode) {
        result = mapAtomCommandResult(
          await setThreadRuntimeMode({
            environmentId,
            input: {
              threadId: input.threadId,
              runtimeMode: input.runtimeMode,
              createdAt: input.createdAt,
            },
          }),
          () => undefined,
        );
        if (result._tag === "Failure") {
          return result;
        }
      }

      if (input.interactionMode !== serverThread.interactionMode) {
        result = mapAtomCommandResult(
          await setThreadInteractionMode({
            environmentId,
            input: {
              threadId: input.threadId,
              interactionMode: input.interactionMode,
              createdAt: input.createdAt,
            },
          }),
          () => undefined,
        );
      }
      return result;
    },
    [
      environmentId,
      serverThread,
      setThreadInteractionMode,
      setThreadRuntimeMode,
      updateThreadMetadata,
    ],
  );

  // Debounce *showing* the scroll-to-bottom pill so it doesn't flash during
  // thread switches. LegendList fires scroll events with isAtEnd=false while
  // initialScrollAtEnd is settling; hiding is always immediate.
  const scrollPillThreadIdRef = useRef(activeThreadId);
  useLayoutEffect(() => {
    scrollPillThreadIdRef.current = activeThreadId;
  }, [activeThreadId]);
  const showScrollDebouncer = useRef(
    new Debouncer((threadId: ThreadId | null) => setScrollPillThreadId(threadId), {
      wait: 150,
    }),
  );
  const showScrollToBottom = scrollPillThreadId !== null && scrollPillThreadId === activeThreadId;
  const timelineScrollModeRef = useRef<TimelineScrollMode>("following-end");
  const pendingTimelineAnchorRef = useRef<MessageId | null>(null);
  const positionedTimelineAnchorRef = useRef<MessageId | null>(null);
  const settledTimelineAnchorRef = useRef<MessageId | null>(null);
  const activeTimelineAnchorIndexRef = useRef<number | null>(null);
  const anchorUserScrollGenerationRef = useRef(0);
  const liveFollowUserScrollGenerationRef = useRef<number | null>(0);
  const pendingAnchorScrollRestoreRef = useRef<{
    readonly messageId: MessageId;
    readonly offset: number;
    readonly userScrollGeneration: number;
  } | null>(null);
  const anchorScrollRestoreFrameRef = useRef<number | null>(null);
  const timelineGlideFrameRef = useRef<number | null>(null);
  const followTimelineLiveEndRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    const workspace = chatSurfaceElement?.closest("[data-center-panel-workspace]");
    if (!workspace) return;
    let frame: number | null = null;
    const settle = () => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = null;
        followTimelineLiveEndRef.current();
      });
    };
    workspace.addEventListener(CENTER_PANEL_RESIZE_END_EVENT, settle);
    return () => {
      workspace.removeEventListener(CENTER_PANEL_RESIZE_END_EVENT, settle);
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [chatSurfaceElement]);
  // Whether the timeline follows its end, as state so LegendList stops keeping the list at its
  // end once the reader scrolls away: otherwise a change in the bottom region's height (the
  // composer growing, the Activity card opening) moves a list near its end, or a thread
  // shorter than the view, back to the end and takes the reader's line away.
  const [timelineFollowsEnd, setTimelineFollowsEnd] = useState(true);
  // Whether a scroll key's native scroll may still be about to start (#207).
  const [timelineNativeScrollPending, setTimelineNativeScrollPending] = useState(false);
  const timelineNativeScrollTimerRef = useRef<number | null>(null);
  // The sent row the reader scrolled away from. LegendList reports it ready again whenever the
  // anchored end space changes size, as each delivery does, and positioning it then would take
  // the reader's place away, so it stays released until the next send or thread (#190).
  const releasedTimelineAnchorRef = useRef<MessageId | null>(null);
  const cancelTimelineLiveFollowForUserNavigation = useCallback((input?: TimelineTakeoverInput) => {
    // A send names its row pending before the previous one stops being positioned, so the
    // newest send is the one released.
    releasedTimelineAnchorRef.current =
      pendingTimelineAnchorRef.current ??
      positionedTimelineAnchorRef.current ??
      releasedTimelineAnchorRef.current;
    // LegendList can hold a scroll ChatView asked for while rows settle, or be about to keep the
    // list at its end after a row grew; either would run over the reader, so withdraw both. The
    // method changes nothing when neither is under way.
    (legendListRef.current as CancellableTimelineList | null)?.cancelScrollRequests?.();
    anchorUserScrollGenerationRef.current += 1;
    timelineScrollModeRef.current = "free-scrolling";
    liveFollowUserScrollGenerationRef.current = null;
    setTimelineFollowsEnd(false);
    pendingTimelineAnchorRef.current = null;
    positionedTimelineAnchorRef.current = null;
    settledTimelineAnchorRef.current = null;
    activeTimelineAnchorIndexRef.current = null;
    pendingAnchorScrollRestoreRef.current = null;
    if (anchorScrollRestoreFrameRef.current !== null) {
      cancelAnimationFrame(anchorScrollRestoreFrameRef.current);
      anchorScrollRestoreFrameRef.current = null;
    }
    // The glide stops where it is, and nothing scrolls the timeline after the reader's own input.
    if (timelineGlideFrameRef.current !== null) {
      cancelAnimationFrame(timelineGlideFrameRef.current);
      timelineGlideFrameRef.current = null;
    }
    // The browser scrolls for a key only after the keydown, and a scroll LegendList makes before
    // then, such as holding the row below a streamed reply in place as it grows, cancels the
    // key's scroll. The wheel and touch scroll at once, and end a key's hold: held, the list
    // keeps no content position, so growth above the view would move their line. A press scrolls
    // nothing, so a key's scroll may still be about to start, and the hold goes on.
    if (input === "press") {
      return;
    }
    if (timelineNativeScrollTimerRef.current !== null) {
      window.clearTimeout(timelineNativeScrollTimerRef.current);
      timelineNativeScrollTimerRef.current = null;
    }
    if (input === "keyboard") {
      setTimelineNativeScrollPending(true);
      timelineNativeScrollTimerRef.current = window.setTimeout(() => {
        timelineNativeScrollTimerRef.current = null;
        setTimelineNativeScrollPending(false);
      }, TIMELINE_NATIVE_SCROLL_PENDING_MS);
    } else {
      setTimelineNativeScrollPending(false);
    }
  }, []);
  const cancelTimelineLiveFollowForUserNavigationRef = useRef(
    cancelTimelineLiveFollowForUserNavigation,
  );
  useEffect(() => {
    cancelTimelineLiveFollowForUserNavigationRef.current =
      cancelTimelineLiveFollowForUserNavigation;
  }, [cancelTimelineLiveFollowForUserNavigation]);
  const getActiveTimelineTurnMetrics = useCallback((list?: LegendListRef | null) => {
    const resolvedList = list ?? legendListRef.current;
    const anchorIndex = activeTimelineAnchorIndexRef.current;
    const state = resolvedList?.getState();
    if (!resolvedList || !state || anchorIndex === null) {
      return null;
    }

    return getAnchoredTurnMetrics({
      state,
      anchorIndex,
      composerOverlayHeight: composerOverlayHeightRef.current,
      anchorOffset: CHAT_LIST_ANCHOR_OFFSET,
    });
  }, []);
  const timelineRealContentOverflowsViewport = useCallback((list?: LegendListRef | null) => {
    const resolvedList = list ?? legendListRef.current;
    const state = resolvedList?.getState();
    if (!resolvedList || !state || state.data.length === 0) {
      return false;
    }

    const lastRowIndex = state.data.length - 1;
    const lastRowTop = state.positionAtIndex(lastRowIndex);
    const lastRowHeight = state.sizeAtIndex(lastRowIndex);
    if (
      typeof lastRowTop !== "number" ||
      typeof lastRowHeight !== "number" ||
      !Number.isFinite(lastRowTop) ||
      !Number.isFinite(lastRowHeight)
    ) {
      return false;
    }

    const realContentBottom = lastRowTop + Math.max(1, lastRowHeight);
    const visibleScrollLength = Math.max(
      0,
      (state.scrollLength ?? 0) - composerOverlayHeightRef.current - CHAT_LIST_ANCHOR_OFFSET,
    );
    return realContentBottom > visibleScrollLength;
  }, []);

  // Live-follow stays active after send/thread-open until an actual list scroll
  // gesture opts out.
  const scrollToEnd = useCallback((animated = false) => {
    isAtEndRef.current = true;
    timelineScrollModeRef.current = "following-end";
    setTimelineFollowsEnd(true);
    liveFollowUserScrollGenerationRef.current = anchorUserScrollGenerationRef.current;
    pendingTimelineAnchorRef.current = null;
    activeTimelineAnchorIndexRef.current = null;
    showScrollDebouncer.current.cancel();
    setScrollPillThreadId(null);
    void legendListRef.current?.scrollToEnd?.({ animated });
  }, []);
  const pageTimeline = useCallback(
    (key: "PageUp" | "PageDown", repeat: boolean) => {
      const list = legendListRef.current;
      const state = list?.getState();
      if (!list || !state) {
        return;
      }
      const offset = getTimelinePageScrollOffset({
        state,
        composerOverlayHeight: composerOverlayHeightRef.current,
        direction: key === "PageUp" ? -1 : 1,
      });
      // Already at that end: nothing moves, and following the live end must not stop.
      if (Math.abs(offset - state.scroll) < 1) {
        return;
      }
      cancelTimelineLiveFollowForUserNavigation();
      // A held key repeats faster than a glide finishes, so repeats jump.
      void list.scrollToOffset({ offset, animated: !repeat && timelineScrollAnimates() });
    },
    [cancelTimelineLiveFollowForUserNavigation],
  );
  // Binds the reader's takeover listeners to the timeline's list while it is mounted. The list
  // remounts per thread (it is keyed by thread), and a thread with no rows shows an empty state
  // instead, so a new thread's list mounts, and binds, with its first turn.
  const timelineTakeoverCleanupRef = useRef<(() => void) | null>(null);
  // Where the list was at its last at-end report; another thread's list starts afresh.
  const lastTimelineListPositionRef = useRef<TimelineListPosition | null>(null);
  const onTimelineListMount = useCallback((list: LegendListRef | null) => {
    lastTimelineListPositionRef.current = null;
    timelineTakeoverCleanupRef.current?.();
    timelineTakeoverCleanupRef.current = null;
    const scrollNode = list?.getScrollableNode();
    if (!scrollNode) {
      return;
    }
    timelineTakeoverCleanupRef.current = bindTimelineTakeoverListeners(
      scrollNode,
      scrollNode.ownerDocument ?? document,
      (input) => cancelTimelineLiveFollowForUserNavigationRef.current(input),
    );
  }, []);

  // Settles a sent row once its glide stops, on scrollend or a timer that can catch a slow
  // webview's glide still moving or not yet begun (#191). A turn taller than the view is pinned
  // where it is, since following then reveals its end. A turn that fits lands its row at its
  // offset as measured on screen, and stays unsettled, with following waiting, until the row is
  // within a pixel of it: each landing LegendList finishes, or clamps to content it has not laid
  // out yet, is measured again once layout has caught up, for up to two seconds. A reader who
  // takes over, a later send or another thread ends the landing, and the takeover withdraws the
  // landing LegendList may still hold.
  const settleSentTimelineRow = useCallback(
    (messageId: MessageId) => {
      const generation = anchorUserScrollGenerationRef.current;
      const startedAt = performance.now();
      const landing = () =>
        positionedTimelineAnchorRef.current === messageId &&
        settledTimelineAnchorRef.current !== messageId &&
        anchorUserScrollGenerationRef.current === generation &&
        liveFollowUserScrollGenerationRef.current === generation;
      const settle = () => {
        if (!landing()) {
          return;
        }
        settledTimelineAnchorRef.current = messageId;
        // Replies that arrived during the glide were not followed; follow them now rather
        // than on the next one, which a reply that has finished never sends.
        requestAnimationFrame(() => {
          requestAnimationFrame(() => followTimelineLiveEndRef.current());
        });
      };
      const land = (attempt: number) => {
        const list = legendListRef.current;
        if (!landing() || !list) {
          settle();
          return;
        }
        const scrollNode = list.getScrollableNode();
        const turn = getActiveTimelineTurnMetrics(list);
        const delta =
          turn && !turn.overflowsUsableViewport
            ? measureSentRowLanding(scrollNode, messageId)
            : undefined;
        const outOfTime =
          attempt > SENT_ROW_LANDING_ATTEMPTS ||
          performance.now() - startedAt > SENT_ROW_LANDING_MAX_MS;
        if (delta === undefined || delta === null || outOfTime) {
          if (attempt === 1) {
            // Stop the glide where it is; it would otherwise go on under the follow.
            void list.scrollToOffset({
              offset: delta === null ? scrollNode.scrollTop : list.getState().scroll,
              animated: false,
            });
          }
          settle();
          return;
        }
        const request = list.scrollToOffset({
          offset: scrollNode.scrollTop + delta,
          animated: false,
        });
        let next = false;
        const measureAgain = () => {
          if (next) {
            return;
          }
          next = true;
          window.clearTimeout(attemptTimer);
          // Measure once the list has laid out what the landing scrolled to.
          requestAnimationFrame(() => {
            requestAnimationFrame(() => land(attempt + 1));
          });
        };
        const attemptTimer = window.setTimeout(measureAgain, SENT_ROW_LANDING_ATTEMPT_MS);
        void Promise.resolve(request).then(measureAgain, measureAgain);
      };
      land(1);
    },
    [getActiveTimelineTurnMetrics],
  );
  const settleSentTimelineRowRef = useRef(settleSentTimelineRow);
  useLayoutEffect(() => {
    settleSentTimelineRowRef.current = settleSentTimelineRow;
  }, [settleSentTimelineRow]);

  const onTimelineAnchorReady = useCallback((messageId: MessageId, anchorIndex: number) => {
    if (pendingTimelineAnchorRef.current === messageId) {
      pendingTimelineAnchorRef.current = null;
    }
    activeTimelineAnchorIndexRef.current = anchorIndex;
    if (positionedTimelineAnchorRef.current === messageId) {
      return;
    }
    positionedTimelineAnchorRef.current = messageId;
    if (releasedTimelineAnchorRef.current === messageId) {
      // Nothing moves; the row only goes on holding the reader's place as the tail changes.
      settledTimelineAnchorRef.current = messageId;
      return;
    }
    settledTimelineAnchorRef.current = null;
    const positionAnchor = (remainingAttempts: number) => {
      requestAnimationFrame(() => {
        if (positionedTimelineAnchorRef.current !== messageId) {
          return;
        }
        const list = legendListRef.current;
        if (!list) {
          if (remainingAttempts > 0) {
            positionAnchor(remainingAttempts - 1);
          }
          return;
        }
        // The glide is ChatView's own, one instant scroll per frame toward the row's offset,
        // measured again each frame. A browser's smooth scroll runs off the page's thread, where
        // a scroll key's takeover cannot stop it: WebKit finished it over the stop, and on macOS
        // arm64 that also cancelled the key's own scroll. LegendList also held the growth of a
        // row above as an offset for an animated scroll, which a later scroll left behind (#214).
        // A scroll the list still holds, such as an earlier row's landing waiting for rows to
        // settle, would otherwise run over the glide.
        (list as CancellableTimelineList).cancelScrollRequests?.();
        const scrollNode = list.getScrollableNode();
        const animates = timelineScrollAnimates();
        const startedAt = performance.now();
        let lastFrameAt = startedAt;
        const glide = (frame: number) => {
          timelineGlideFrameRef.current = null;
          if (positionedTimelineAnchorRef.current !== messageId || legendListRef.current !== list) {
            return;
          }
          const delta = measureSentRowGlide(list, scrollNode, messageId, anchorIndex);
          const now = performance.now();
          const step = animates
            ? Math.max(
                SENT_ROW_GLIDE_MIN_STEP,
                1 - Math.exp(-(now - lastFrameAt) / SENT_ROW_GLIDE_TIME_CONSTANT_MS),
              )
            : 1;
          lastFrameAt = now;
          if (
            delta !== null &&
            Math.abs(delta) > 1 &&
            frame < SENT_ROW_GLIDE_MAX_FRAMES &&
            now - startedAt < SENT_ROW_GLIDE_MAX_MS
          ) {
            // Content the scroll cannot reach yet, such as end space the list has still to lay
            // out, clamps it; the next frame tries again from where it got to.
            const move = Math.abs(delta * step) < 1 ? delta : delta * step;
            scrollNode.scrollTop = Math.max(0, Math.round(scrollNode.scrollTop + move));
            timelineGlideFrameRef.current = requestAnimationFrame(() => glide(frame + 1));
            return;
          }
          settleSentTimelineRowRef.current(messageId);
        };
        glide(0);
      });
    };
    requestAnimationFrame(() => positionAnchor(12));
  }, []);
  const onTimelineAnchorSizeChanged = useCallback((messageId: MessageId) => {
    if (settledTimelineAnchorRef.current !== messageId) {
      return;
    }
    if (liveFollowUserScrollGenerationRef.current === anchorUserScrollGenerationRef.current) {
      if (
        positionedTimelineAnchorRef.current !== messageId ||
        pendingTimelineAnchorRef.current !== null
      ) {
        return;
      }
      // The anchored end space can shrink after the first landing. WebView2 may then move the
      // scroller even when its total height stays fixed, so measure the sent row again once
      // that layout has painted. A reader takeover, another send or another thread's list
      // cancels this pass.
      settledTimelineAnchorRef.current = null;
      const generation = anchorUserScrollGenerationRef.current;
      const list = legendListRef.current;
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (
            legendListRef.current === list &&
            positionedTimelineAnchorRef.current === messageId &&
            pendingTimelineAnchorRef.current === null &&
            releasedTimelineAnchorRef.current !== messageId &&
            anchorUserScrollGenerationRef.current === generation &&
            liveFollowUserScrollGenerationRef.current === generation
          ) {
            settleSentTimelineRowRef.current(messageId);
          }
        });
      });
      return;
    }
    const scrollOffset = legendListRef.current?.getState().scroll;
    if (scrollOffset === undefined) {
      return;
    }
    if (pendingAnchorScrollRestoreRef.current === null) {
      pendingAnchorScrollRestoreRef.current = {
        messageId,
        offset: scrollOffset,
        userScrollGeneration: anchorUserScrollGenerationRef.current,
      };
    }
    if (anchorScrollRestoreFrameRef.current !== null) {
      return;
    }
    anchorScrollRestoreFrameRef.current = requestAnimationFrame(() => {
      anchorScrollRestoreFrameRef.current = null;
      const pending = pendingAnchorScrollRestoreRef.current;
      pendingAnchorScrollRestoreRef.current = null;
      if (
        pending &&
        settledTimelineAnchorRef.current === pending.messageId &&
        pending.userScrollGeneration === anchorUserScrollGenerationRef.current
      ) {
        const list = legendListRef.current;
        const currentScrollOffset = list?.getState().scroll;
        if (
          typeof currentScrollOffset === "number" &&
          Math.abs(currentScrollOffset - pending.offset) <= 2
        ) {
          void list?.scrollToOffset({ offset: pending.offset, animated: false });
        }
      }
    });
  }, []);

  const onIsAtEndChange = useCallback((isAtEnd: boolean) => {
    const state = legendListRef.current?.getState();
    const previous = lastTimelineListPositionRef.current;
    const position =
      state && typeof state.contentLength === "number"
        ? { scroll: state.scroll, contentLength: state.contentLength }
        : null;
    lastTimelineListPositionRef.current = position;
    // Following ignores the end leaving view, which growth below it does too, but not a scroll
    // up through the content that no gesture made, such as `scrollIntoView` (#351): following
    // on from there would throw the reader back to the end. A sent row still being positioned
    // is the timeline's own scroll.
    const leftEnd =
      !isAtEnd &&
      previous !== null &&
      position !== null &&
      listMovedAwayFromEnd(previous, position) &&
      pendingTimelineAnchorRef.current === null &&
      settledTimelineAnchorRef.current === positionedTimelineAnchorRef.current;
    if (
      !isAtEnd &&
      !leftEnd &&
      liveFollowUserScrollGenerationRef.current === anchorUserScrollGenerationRef.current
    ) {
      showScrollDebouncer.current.cancel();
      setScrollPillThreadId(null);
      return;
    }
    if (isAtEndRef.current === isAtEnd && !leftEnd) return;
    isAtEndRef.current = isAtEnd;
    if (isAtEnd) {
      timelineScrollModeRef.current = "following-end";
      liveFollowUserScrollGenerationRef.current = anchorUserScrollGenerationRef.current;
      setTimelineFollowsEnd(true);
      showScrollDebouncer.current.cancel();
      setScrollPillThreadId(null);
    } else {
      timelineScrollModeRef.current = "free-scrolling";
      liveFollowUserScrollGenerationRef.current = null;
      setTimelineFollowsEnd(false);
      showScrollDebouncer.current.maybeExecute(scrollPillThreadIdRef.current);
    }
  }, []);

  // A Thinking row toggled at the end of an anchored turn changes layout but not
  // `timelineEntries`, so the follow effect below never sees it (#173). One pass reveals the
  // end again once the row re-measured; the other modes keep their own place. A thought with
  // later work steps after it is not at the turn's end, whatever is in view (#351).
  const onReasoningRowToggle = useCallback(
    (newestStep: boolean) => {
      if (!newestStep) {
        return;
      }
      // The toggle has not rendered yet, so this is where the turn's end sat before it.
      const before = legendListRef.current
        ? getActiveTimelineTurnMetrics(legendListRef.current)
        : null;
      if (
        !rowToggleNeedsEndReveal({
          mode: timelineScrollModeRef.current,
          scrollDeltaToRevealEnd: before?.scrollDeltaToRevealEnd ?? null,
        }) ||
        liveFollowUserScrollGenerationRef.current !== anchorUserScrollGenerationRef.current
      ) {
        return;
      }
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const list = legendListRef.current;
          const metrics = list ? getActiveTimelineTurnMetrics(list) : null;
          if (!list || !metrics || metrics.scrollDeltaToRevealEnd <= 1) {
            return;
          }
          void list.scrollToOffset({
            offset: list.getState().scroll + metrics.scrollDeltaToRevealEnd,
            animated: false,
          });
        });
      });
    },
    [getActiveTimelineTurnMetrics],
  );

  // One pass of live following: reveals an anchored turn's end, or keeps the end in view. It
  // waits while a sent row is still being positioned, which then runs it once it settles.
  const followTimelineLiveEnd = useCallback(() => {
    if (liveFollowUserScrollGenerationRef.current !== anchorUserScrollGenerationRef.current) {
      return;
    }
    if (pendingTimelineAnchorRef.current !== null) {
      return;
    }
    if (
      positionedTimelineAnchorRef.current !== null &&
      settledTimelineAnchorRef.current !== positionedTimelineAnchorRef.current
    ) {
      return;
    }
    const list = legendListRef.current;
    if (!list) {
      return;
    }

    if (timelineScrollModeRef.current === "anchoring-new-turn") {
      const metrics = getActiveTimelineTurnMetrics(list);
      if (!metrics) {
        return;
      }
      if (metrics.scrollDeltaToRevealEnd <= 1) {
        return;
      }

      const nextOffset = list.getState().scroll + metrics.scrollDeltaToRevealEnd;
      void list.scrollToOffset({ offset: nextOffset, animated: false });
      // LegendList clamps a scroll to the content height it has laid out, which can lag the
      // rows it has measured. A clamped scroll leaves the end hidden until the next delivery,
      // so look again once layout has caught up, a few times at most, and stop if the reader
      // takes over or a later send positions its own row.
      const generation = anchorUserScrollGenerationRef.current;
      const anchor = positionedTimelineAnchorRef.current;
      const recheck = (remaining: number) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            if (
              anchorUserScrollGenerationRef.current !== generation ||
              liveFollowUserScrollGenerationRef.current !== generation ||
              timelineScrollModeRef.current !== "anchoring-new-turn" ||
              pendingTimelineAnchorRef.current !== null ||
              positionedTimelineAnchorRef.current !== anchor ||
              (anchor !== null && settledTimelineAnchorRef.current !== anchor)
            ) {
              return;
            }
            const current = legendListRef.current;
            const target = current ? getActiveTimelineTurnMetrics(current) : null;
            if (!current || !target) {
              return;
            }
            const scrollTop = current.getScrollableNode()?.scrollTop;
            const reached = typeof scrollTop === "number" ? scrollTop : current.getState().scroll;
            if (reached >= target.targetScrollToRevealEnd - 1) {
              return;
            }
            void current.scrollToOffset({
              offset: target.targetScrollToRevealEnd,
              animated: false,
            });
            if (remaining > 1) {
              recheck(remaining - 1);
            }
          });
        });
      };
      recheck(TIMELINE_END_FOLLOW_RECHECKS);
      return;
    }

    if (timelineScrollModeRef.current !== "following-end") {
      return;
    }
    if (!timelineRealContentOverflowsViewport(list)) {
      return;
    }

    void list.scrollToEnd?.({ animated: false });
  }, [getActiveTimelineTurnMetrics, timelineRealContentOverflowsViewport]);
  useLayoutEffect(() => {
    followTimelineLiveEndRef.current = followTimelineLiveEnd;
  }, [followTimelineLiveEnd]);

  // Follows the end after new timeline entries render; an empty timeline has nothing to follow.
  // A composer height change follows again too, as it did when the geometry helpers were
  // recreated with the height (#204).
  useEffect(() => {
    // The overlay height is never negative: comparing it makes the height an input, so a new
    // height follows again, as it did when the helpers were recreated with it. A `void` read is
    // compiled away and leaves the dependency "unnecessary", which stops the compiler.
    if (!activeThread?.id || timelineEntries.length === 0 || composerOverlayHeight < 0) {
      return;
    }
    if (liveFollowUserScrollGenerationRef.current !== anchorUserScrollGenerationRef.current) {
      return;
    }

    let secondFrame: number | null = null;
    const frame = requestAnimationFrame(() => {
      secondFrame = requestAnimationFrame(followTimelineLiveEnd);
    });

    return () => {
      cancelAnimationFrame(frame);
      if (secondFrame !== null) {
        cancelAnimationFrame(secondFrame);
      }
    };
  }, [activeThread?.id, timelineEntries, followTimelineLiveEnd, composerOverlayHeight]);

  // A turn that settles changes its rows with no new entry: its "Worked for" row arrives above
  // the answer and the rows below it go. The list then keeps no row in place, since the rows it
  // held were the ones that went, and the answer's end can drop out of view (#208). Follow as a
  // new entry does, once the list has laid the new rows out.
  const onTimelineTurnSettled = useCallback(() => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => followTimelineLiveEndRef.current());
    });
  }, []);

  // A row that grows without a new entry, such as a diagram drawing in a reply taller than the
  // timeline, changes layout the effect above never sees. That includes rows above the anchored
  // turn, such as an earlier reply whose diagrams draw again as it remounts: the list holds the
  // row on screen in place for growth above it, but not always (#193), and the turn's end then
  // drops out of view until the next delivery. When the turn's end was in view before the
  // growth, one pass reveals it again; a row expanded away from the end keeps the reader's place.
  const pendingTurnGrowthRef = useRef<{ growth: number; scrollTop: number } | null>(null);
  const followGrownTurn = useCallback(
    (grown: { readonly growth: number; readonly scrollTop: number }) => {
      pendingTurnGrowthRef.current = null;
      const list = legendListRef.current;
      const metrics = list ? getActiveTimelineTurnMetrics(list) : null;
      if (!list || !metrics) {
        return;
      }
      const held = (list.getScrollableNode()?.scrollTop ?? grown.scrollTop) - grown.scrollTop;
      if (metrics.scrollDeltaToRevealEnd - (grown.growth - held) > 1) {
        return;
      }
      followTimelineLiveEndRef.current();
    },
    [getActiveTimelineTurnMetrics],
  );
  const onTimelineRowSizeChanged = useCallback(
    (info: { readonly index: number; readonly previous: number; readonly size: number }) => {
      const anchorIndex = activeTimelineAnchorIndexRef.current;
      if (
        timelineScrollModeRef.current !== "anchoring-new-turn" ||
        anchorIndex === null ||
        info.size <= info.previous
      ) {
        return;
      }
      const pending = pendingTurnGrowthRef.current;
      if (pending) {
        pending.growth += info.size - info.previous;
        return;
      }
      const next = {
        growth: info.size - info.previous,
        scrollTop: legendListRef.current?.getScrollableNode()?.scrollTop ?? 0,
      };
      pendingTurnGrowthRef.current = next;
      // LegendList lays the rows out again after it reports their sizes, and scrolls by the
      // growth of rows above the one it holds in place, which leaves the end where it was. That
      // scroll can wait for a frame of LegendList's own, so look two frames on.
      requestAnimationFrame(() => {
        requestAnimationFrame(() => followGrownTurn(next));
      });
    },
    [followGrownTurn],
  );

  // Per-thread view state resets while rendering the newly active thread.
  const [viewStateThreadId, setViewStateThreadId] = useState(activeThreadId);
  if (viewStateThreadId !== activeThreadId) {
    setViewStateThreadId(activeThreadId);
    setPullRequestDialogState(null);
    setScrollPillThreadId(null);
    setTimelineFollowsEnd(true);
    setTimelineNativeScrollPending(false);
    setIsRevertingCheckpoint(false);
  }

  useEffect(() => {
    isAtEndRef.current = true;
    timelineScrollModeRef.current = "following-end";
    liveFollowUserScrollGenerationRef.current = anchorUserScrollGenerationRef.current;
    pendingTimelineAnchorRef.current = null;
    positionedTimelineAnchorRef.current = null;
    settledTimelineAnchorRef.current = null;
    releasedTimelineAnchorRef.current = null;
    activeTimelineAnchorIndexRef.current = null;
    showScrollDebouncer.current.cancel();
    if (planSidebarOpenOnNextThreadRef.current) {
      planSidebarOpenOnNextThreadRef.current = false;
      if (activeThreadRef) {
        useRightPanelStore.getState().open(activeThreadRef, "plan");
      }
    }
    planSidebarDismissedForTurnRef.current = null;
  }, [activeThreadRef]);

  // Auto-open the plan sidebar when plan/todo steps arrive for the current turn.
  // Don't auto-open for plans carried over from a previous turn (the user can open manually).
  // Leaving the panel for any other surface dismisses it for the turn, as closing it does, so
  // View diff or a file link is not taken straight back to the tasks (#275).
  const planSidebarShownForThreadKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const leftPlanSidebar =
      !planSidebarOpen && planSidebarShownForThreadKeyRef.current === activeThreadKey;
    planSidebarShownForThreadKeyRef.current = planSidebarOpen ? activeThreadKey : null;
    if (leftPlanSidebar) {
      dismissPlanSidebarForCurrentTurn();
      return;
    }
    if (!autoOpenPlanSidebar) return;
    if (!activePlan) return;
    if (planSidebarOpen) return;
    const latestTurnId = activeLatestTurn?.turnId ?? null;
    if (latestTurnId && activePlan.turnId !== latestTurnId) return;
    const turnKey = activePlan.turnId ?? sidebarProposedPlan?.turnId ?? "__dismissed__";
    if (planSidebarDismissedForTurnRef.current === turnKey) return;
    if (activeThreadRef) {
      useRightPanelStore.getState().open(activeThreadRef, "plan");
    }
  }, [
    activePlan,
    activeLatestTurn?.turnId,
    activeThreadKey,
    activeThreadRef,
    autoOpenPlanSidebar,
    dismissPlanSidebarForCurrentTurn,
    planSidebarOpen,
    sidebarProposedPlan?.turnId,
  ]);

  useEffect(() => {
    if (!activeThread?.id) return;
    if (activeThread.messages.length === 0) {
      return;
    }
    const serverIds = new Set(activeThread.messages.map((message) => message.id));
    const removedMessages = optimisticUserMessages.filter((message) => serverIds.has(message.id));
    if (removedMessages.length === 0) {
      return;
    }
    const timer = window.setTimeout(() => {
      setOptimisticUserMessages((existing) =>
        existing.filter((message) => !serverIds.has(message.id)),
      );
    }, 0);
    for (const removedMessage of removedMessages) {
      const previewUrls = collectUserMessageBlobPreviewUrls(removedMessage);
      if (previewUrls.length > 0) {
        handoffAttachmentPreviews(removedMessage.id, previewUrls);
        continue;
      }
      revokeUserMessagePreviewUrls(removedMessage);
    }
    return () => {
      window.clearTimeout(timer);
    };
  }, [activeThread?.id, activeThread?.messages, handoffAttachmentPreviews, optimisticUserMessages]);

  // Route-scoped send state resets while rendering the new route.
  const [sendStateRoute, setSendStateRoute] = useState({ draftId, threadId });
  if (sendStateRoute.draftId !== draftId || sendStateRoute.threadId !== threadId) {
    setSendStateRoute({ draftId, threadId });
    setOptimisticUserMessages([]);
    resetLocalDispatch();
    setExpandedImage(null);
  }
  // The previous route's previews are released once the new route commits: a route switch
  // whose render is discarded must leave the still-visible thread's images intact.
  const committedOptimisticRef = useRef({ draftId, threadId, messages: optimisticUserMessages });
  useEffect(() => {
    const previous = committedOptimisticRef.current;
    if (previous.draftId !== draftId || previous.threadId !== threadId) {
      for (const message of previous.messages) {
        revokeUserMessagePreviewUrls(message);
      }
    }
    committedOptimisticRef.current = { draftId, threadId, messages: optimisticUserMessages };
  }, [draftId, optimisticUserMessages, threadId]);

  const closeExpandedImage = useCallback(() => {
    setExpandedImage(null);
  }, []);

  const activeWorktreePath = activeThread?.worktreePath ?? null;
  const derivedEnvMode: DraftThreadEnvMode = resolveEffectiveEnvMode({
    activeWorktreePath,
    hasServerThread: isServerThread,
    draftThreadEnvMode: isLocalDraftThread ? draftThread?.envMode : undefined,
  });
  const canOverrideServerThreadEnvMode = Boolean(
    isServerThread &&
    activeThread &&
    !threadHasMessages(activeThread) &&
    activeThread.worktreePath === null &&
    !envLocked,
  );
  const envMode: DraftThreadEnvMode = canOverrideServerThreadEnvMode
    ? (pendingServerThreadEnvMode ?? draftThread?.envMode ?? derivedEnvMode)
    : derivedEnvMode;
  const centerPanelLaunchContext = useMemo(
    () =>
      resolveCenterPanelLaunchContext({
        hasServerThread: isServerThread,
        envMode,
        projectCwd: activeProjectCwd,
        worktreePath: activeThreadWorktreePath,
      }),
    [activeProjectCwd, activeThreadWorktreePath, envMode, isServerThread],
  );
  const centerTerminalLaunchContext = useMemo(
    () =>
      centerPanelLaunchContext && activeProject
        ? {
            ...centerPanelLaunchContext,
            runtimeEnv: projectScriptRuntimeEnv({
              project: { cwd: activeProject.workspaceRoot },
              worktreePath: centerPanelLaunchContext.worktreePath,
            }),
          }
        : null,
    [activeProject, centerPanelLaunchContext],
  );
  // Chat-header "+" panel menu → create a sibling chat panel / open a center
  // terminal, both sharing the live host thread's resolved effective cwd.
  const handleCreateChatPanel = useCallback(
    (entry: ProviderInstanceEntry) => {
      if (!activeThread || !activeThreadRef || !centerPanelLaunchContext || workspaceUnavailable)
        return;
      const configuredDefault = settings.providerSessionDefaults[entry.driverKind];
      const projectDefaultModelSelection = activeProject?.defaultModelSelection;
      const projectSelection =
        projectDefaultModelSelection?.instanceId === entry.instanceId
          ? projectDefaultModelSelection
          : null;
      const resolution = resolveProviderSessionDefault({
        driver: entry.driverKind,
        instanceId: entry.instanceId,
        models: entry.models,
        ...(configuredDefault === undefined ? {} : { configuredDefault }),
        ...(projectSelection === null ? {} : { projectSelection }),
      });
      if (resolution.fallback) {
        console.warn("Provider session default fallback", resolution.fallback);
      }
      void centerPanelActions.createChatPanel({
        hostRef: activeThreadRef,
        projectId: activeThread.projectId,
        worktreePath: centerPanelLaunchContext.worktreePath,
        branch: activeThread.branch ?? null,
        modelSelection: resolution.modelSelection,
        providerLabel: entry.displayName,
      });
    },
    [
      activeProject?.defaultModelSelection,
      activeThread,
      activeThreadRef,
      centerPanelActions,
      centerPanelLaunchContext,
      settings.providerSessionDefaults,
      workspaceUnavailable,
    ],
  );
  // A side chat runs on the host's provider and model; the composer's `:btw` and the menu's
  // **Side chat** share one availability, so both say the same thing when they can't.
  const hostInstanceId = activeThread?.modelSelection.instanceId ?? null;
  const hostProviderItem = useMemo(
    () =>
      hostInstanceId === null
        ? undefined
        : buildPanelMenuModel(providerInstanceEntries).find(
            (item) => item.entry.instanceId === hostInstanceId,
          ),
    [hostInstanceId, providerInstanceEntries],
  );
  const sideChatUnavailableReason = resolveSideChatAvailability({
    capabilities: serverConfig?.environment.capabilities ?? null,
    isPanel,
    canCreatePanel: centerPanelLaunchContext !== null,
    workspaceUnavailableReason: workspaceUnavailable,
    hostProviderReason: hostProviderItem
      ? (hostProviderItem.disabledReason ?? null)
      : PROVIDER_NOT_READY_REASON,
  });
  // A latest handler: the thread changes on every streamed update, the composer and menu
  // keep one callback.
  const handleOpenSideChat = useLatestHandler((question: string, submittedText?: string) => {
    if (!activeThread || !activeThreadRef || !hostProviderItem) return;
    if (sideChatUnavailableReason !== null) return;
    void centerPanelActions.createSideChat({
      hostRef: activeThreadRef,
      projectId: activeThread.projectId,
      worktreePath: centerPanelLaunchContext?.worktreePath ?? null,
      branch: activeThread.branch ?? null,
      modelSelection: activeThread.modelSelection,
      providerLabel: hostProviderItem.entry.displayName,
      question,
      ...(submittedText === undefined ? {} : { submittedText }),
    });
  });
  const handleCreateSideChatFromMenu = useCallback(
    () => handleOpenSideChat(""),
    [handleOpenSideChat],
  );
  const reopenCenterChatPanel = centerPanelActions.reopenChatPanel;
  const handleReopenChatPanel = useCallback(
    (threadId: ThreadId, providerLabel: string) => {
      if (!activeThreadRef) return;
      void reopenCenterChatPanel(activeThreadRef, threadId, providerLabel);
    },
    [activeThreadRef, reopenCenterChatPanel],
  );
  // History acts for the host thread, also from a chat panel's composer.
  const historyHostThreadId = isPanel
    ? (activeThread?.hostThreadId ?? null)
    : isServerThread
      ? (activeThread?.id ?? null)
      : null;
  const historyEnvironmentId = activeThread?.environmentId ?? environmentId;
  const historyHostRef = useMemo(
    () =>
      historyHostThreadId === null
        ? null
        : scopeThreadRef(historyEnvironmentId, historyHostThreadId),
    [historyEnvironmentId, historyHostThreadId],
  );
  const openCenterPanelThread = centerPanelActions.openPanelThread;
  const openCenterSessionPanel = centerPanelActions.openSessionPanel;
  const reopenHistoryChat = useCallback(
    (threadId: ThreadId, label: string) => {
      if (!historyHostRef) return;
      void reopenCenterChatPanel(historyHostRef, threadId, label);
    },
    [historyHostRef, reopenCenterChatPanel],
  );
  // A session's thread opens where it lives: a panel of this host, another host's panel (which
  // that host's view activates), or a sidebar thread.
  const showSessionThread = useCallback(
    async (thread: ImportedSessionThread, title: string) => {
      if (!historyHostRef) return;
      if (thread.hostThreadId === null) {
        await navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(
            scopeThreadRef(historyHostRef.environmentId, thread.threadId),
          ),
        });
        return;
      }
      const hostRef = scopeThreadRef(historyHostRef.environmentId, thread.hostThreadId);
      await openCenterPanelThread(hostRef, thread.threadId, title, thread.archived);
      if (thread.hostThreadId !== historyHostRef.threadId) {
        await navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(hostRef),
        });
      }
    },
    [historyHostRef, navigate, openCenterPanelThread],
  );
  const openHistorySessionThread = useCallback(
    (thread: ImportedSessionThread, title: string) => {
      void showSessionThread(thread, title);
    },
    [showSessionThread],
  );
  const continueTerminalSession = useCallback(
    async (sessionId: string, mode: AgentSessionOpenMode, title: string) => {
      if (!historyHostRef) return false;
      const opened = await openCenterSessionPanel(historyHostRef, { sessionId, mode, title });
      if (opened === null) return false;
      if (opened.hostThreadId !== historyHostRef.threadId) {
        await showSessionThread(
          { threadId: opened.threadId, hostThreadId: opened.hostThreadId },
          title,
        );
      }
      return true;
    },
    [historyHostRef, openCenterSessionPanel, showSessionThread],
  );
  const historyUnavailable = historyUnavailableReason({
    started: historyHostRef !== null,
    unavailableEnvironmentLabel: activeEnvironmentUnavailableState?.label ?? null,
    workspaceUnavailable,
  });
  const historyEnvironmentLabel = activeEnvironment?.label ?? "the server";
  // A slot element, so the memoized composer footer keeps stable props.
  const historyMenu = useMemo(
    () => (
      <ComposerHistoryMenu
        environmentId={historyEnvironmentId}
        hostThreadId={historyHostRef?.threadId ?? null}
        unavailableReason={historyUnavailable}
        environmentLabel={historyEnvironmentLabel}
        onReopenChat={reopenHistoryChat}
        onOpenImported={openHistorySessionThread}
        onContinueSession={continueTerminalSession}
      />
    ),
    [
      continueTerminalSession,
      historyEnvironmentId,
      historyEnvironmentLabel,
      historyHostRef,
      historyUnavailable,
      openHistorySessionThread,
      reopenHistoryChat,
    ],
  );
  const openCenterTerminal = useCallback(
    async (
      placement: CenterTerminalPlacement,
      options?: OpenTerminalPanelOptions,
      launchOverride?: CenterTerminalLaunch,
    ): Promise<CenterTerminalCreationResult> => {
      if (!activeThreadRef || workspaceUnavailable) {
        const result = {
          status: "rejected" as const,
          reason: workspaceUnavailable ?? "Terminal launch context is unavailable.",
        };
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: "Could not open terminal",
            description: result.reason,
          }),
        );
        return result;
      }
      const reservation = reserveActiveTerminalId();
      if (!reservation) {
        return {
          status: "rejected",
          reason: "Terminal launch context is unavailable.",
        };
      }
      const terminalId = reservation.terminalId;
      const originRouteBinding = centerTerminalRouteBindingRef.current;
      const originWorkspace = centerPanelWorkspaceRef.current;
      const isOriginCurrent = () =>
        centerTerminalRouteBindingRef.current === originRouteBinding &&
        centerPanelWorkspaceRef.current === originWorkspace;
      const terminalTheme = resolveTerminalThemeMode(
        settings.terminalThemePreference,
        (resolvedTheme === "dark" ? "dark" : "light") as TerminalThemeMode,
      );
      const defaultLaunch: CenterTerminalLaunch | null = centerTerminalLaunchContext
        ? {
            cwd: centerTerminalLaunchContext.cwd,
            worktreePath: centerTerminalLaunchContext.worktreePath,
            env: centerTerminalLaunchContext.runtimeEnv,
          }
        : null;
      const baseLaunch = launchOverride ?? defaultLaunch;
      const launchCommand = options?.command ?? baseLaunch?.command;
      const launch = baseLaunch
        ? {
            ...baseLaunch,
            env: mergeTerminalSpawnEnv({
              runtimeEnv: baseLaunch.env,
              commandEnv: launchCommand?.env,
              resolvedTheme: terminalTheme,
              palette: resolveTerminalPalette(
                settings.terminalThemePreference,
                slotTheme(resolvedTheme === "dark" ? "dark" : "light"),
              ),
              windowsConsoleTheme: usesPersistentWindowsConsoleTheme(launchCommand),
            }),
            ...(options?.label !== undefined ? { label: options.label } : {}),
            ...(options?.command !== undefined ? { command: options.command } : {}),
          }
        : null;
      return (async () => {
        const result = await createCenterTerminal(
          {
            threadRef: activeThreadRef,
            terminalId,
            placement,
            launch,
          },
          {
            validatePlacement: (candidate) =>
              useCenterPanelStore
                .getState()
                .validateTerminalPanelPlacement(activeThreadRef, candidate),
            canSplit: (groupId, direction) =>
              isOriginCurrent() && (originWorkspace?.canSplitGroup(groupId, direction) ?? false),
            openSession: async (input): Promise<CenterTerminalSessionCommandResult> => {
              const dimensions = readTerminalFittedSize(
                activeThreadRef.environmentId,
                input.threadId,
                input.terminalId,
              );
              const openResult = await openTerminal({
                environmentId: activeThreadRef.environmentId,
                input: { ...input, ...dimensions },
              });
              if (openResult._tag === "Success") {
                return { ok: true };
              }
              if (isAtomCommandInterrupted(openResult)) {
                return { ok: false, reason: "Terminal open was interrupted.", interrupted: true };
              }
              const error = squashAtomCommandFailure(openResult);
              return {
                ok: false,
                reason: error instanceof Error ? error.message : "Failed to open terminal.",
              };
            },
            place: (nextTerminalId, candidate, nextOptions) =>
              isOriginCurrent() &&
              useCenterPanelStore
                .getState()
                .placeTerminalPanel(activeThreadRef, nextTerminalId, candidate, nextOptions),
            closeSession: async (input): Promise<CenterTerminalSessionCommandResult> => {
              const closeResult = await closeTerminalMutation({
                environmentId: activeThreadRef.environmentId,
                input,
              });
              if (closeResult._tag === "Success") {
                releaseTerminalUiResources(
                  activeThreadRef.environmentId,
                  input.threadId,
                  input.terminalId ?? terminalId,
                );
                return { ok: true };
              }
              if (isAtomCommandInterrupted(closeResult)) {
                return {
                  ok: false,
                  reason: "Terminal cleanup was interrupted.",
                  interrupted: true,
                };
              }
              const error = squashAtomCommandFailure(closeResult);
              return {
                ok: false,
                reason:
                  error instanceof Error ? error.message : "Failed to close spawned terminal.",
              };
            },
          },
        );
        if (result.status === "opened") {
          if (isOriginCurrent()) {
            setTerminalFocusRequestId((value) => value + 1);
          }
        } else if (!(result.status === "failed" && result.interrupted === true)) {
          toastManager.add(
            stackedThreadToast({
              type: result.status === "rejected" ? "warning" : "error",
              title: "Could not open terminal",
              description: result.reason,
              ...(result.status === "failed" && result.cleanupFailed === true
                ? { timeout: 0 }
                : {}),
            }),
          );
        }
        return result;
      })().finally(() => {
        reservation.release();
      });
    },
    [
      activeThreadRef,
      centerTerminalLaunchContext,
      closeTerminalMutation,
      openTerminal,
      reserveActiveTerminalId,
      resolvedTheme,
      settings.terminalThemePreference,
      workspaceUnavailable,
    ],
  );
  const handleOpenTerminalPanel = useCallback(() => {
    const focusedGroup = selectFocusedCenterPanelGroup(
      selectThreadCenterPanelState(useCenterPanelStore.getState().byThreadKey, activeThreadRef),
    );
    void openCenterTerminal({ type: "tab", groupId: focusedGroup.id });
  }, [activeThreadRef, openCenterTerminal]);
  // A latest handler: it and getActiveTimelineTurnMetrics, recreated at different renders, held
  // each other's older ChatView renders across every changed reconnect (#204).
  const handleOpenProviderTerminalPanel = useLatestHandler((action: ProviderTerminalAction) => {
    const focusedGroup = selectFocusedCenterPanelGroup(
      selectThreadCenterPanelState(useCenterPanelStore.getState().byThreadKey, activeThreadRef),
    );
    return openCenterTerminal(
      { type: "tab", groupId: focusedGroup.id },
      { label: action.label, command: action.command },
    );
  });
  // Review changes (#293): the saved reviewer exactly as saved (D48), with this environment's
  // settings (D49). The prompt and the launch are resolved only on click.
  const codeReviewAgentActions = useMemo(
    () => buildProviderAgentActions(providerStatuses, settings),
    [providerStatuses, settings],
  );
  const savedCodeReviewer = useMemo(
    () =>
      resolveSavedCodeReviewer(
        codeReviewAgentActions,
        settings.codeReviewAgent,
        providerInstanceEntries,
      ),
    [codeReviewAgentActions, providerInstanceEntries, settings.codeReviewAgent],
  );
  const codeReviewPlatformOs = serverConfig?.environment.platform.os ?? null;
  const codeReviewsSupported = serverConfig?.environment.capabilities?.codeReviews === true;
  const readOnlyCodexReviews =
    serverConfig?.environment.capabilities?.readOnlyCodexReviews === true;
  const hasCodeReviewLaunchContext = isServerThread && centerPanelLaunchContext !== null;
  // Reasons that hold for every reviewer on this thread and environment.
  const codeReviewEnvironmentReason = !codeReviewsSupported
    ? CODE_REVIEW_SERVER_UPDATE_REASON
    : (workspaceUnavailable ??
      // A draft has no panel host and no terminal launch context (D40).
      (hasCodeReviewLaunchContext ? null : CODE_REVIEW_DRAFT_REASON));
  // A resolved reviewer's own reason; a terminal also takes this environment's terminal reason.
  const codeReviewerReason = useCallback(
    (resolved: ReturnType<typeof resolveSavedCodeReviewer>): string | null => {
      if (resolved.reason !== null) return resolved.reason;
      const reviewer = resolved.action;
      if (reviewer.kind !== "terminal") return null;
      const terminal = resolveProviderReviewTerminalAction(reviewer.entry, settings, {
        prompt: "",
        platformOs: codeReviewPlatformOs,
        modelSelection: null,
      });
      return terminal === null ? CODE_REVIEW_UNLISTED_REASON : terminal.disabledReason;
    },
    [codeReviewPlatformOs, settings],
  );
  const codeReviewUnavailableReason = useMemo(
    () => codeReviewEnvironmentReason ?? codeReviewerReason(savedCodeReviewer),
    [codeReviewEnvironmentReason, codeReviewerReason, savedCodeReviewer],
  );
  // The one-off reviewers of the review menu (R103), each with its own reason.
  const codeReviewMenuReviewers = useMemo(
    () =>
      buildCodeReviewMenuReviewers(
        codeReviewAgentActions,
        // A menu item names its own reason, not the saved reviewer's "change it in Settings".
        (action) =>
          codeReviewEnvironmentReason ??
          (action.disabled
            ? (action.disabledReason ?? `${action.label} is not available.`)
            : codeReviewerReason({ action, reason: null })),
        readOnlyCodexReviews,
      ),
    [codeReviewAgentActions, codeReviewEnvironmentReason, codeReviewerReason, readOnlyCodexReviews],
  );
  const codeReviewGuard = savedCodeReviewer.action
    ? codeReviewGuardLine({
        kind: savedCodeReviewer.action.kind,
        driver: savedCodeReviewer.action.entry.driverKind,
        readOnlyCodexReviews,
      })
    : null;
  // `selection` is a one-off reviewer from the menu; the saved reviewer stays as saved (R103).
  // `instructions` are added to this review only, in both the chat and the terminal (R105).
  const handleStartCodeReview = useLatestHandler(
    (
      scope: CodeReviewScope,
      selection?: DefaultAgentSelection,
      instructions?: string,
    ): string | null => {
      const resolved =
        selection === undefined
          ? savedCodeReviewer
          : resolveSavedCodeReviewer(codeReviewAgentActions, selection, providerInstanceEntries);
      const reviewer = resolved.action;
      if (reviewer === null) return null;
      if ((codeReviewEnvironmentReason ?? codeReviewerReason(resolved)) !== null) return null;
      if (!activeThread || !centerPanelLaunchContext) return null;
      const { entry } = reviewer;
      const prompt = resolveCodeReviewPrompt({
        project: activeProject?.codeReviewPrompt ?? "",
        user: settings.codeReviewPrompt,
        scope,
        ...(instructions === undefined ? {} : { extra: instructions }),
      });
      const modelSelection = resolveCodeReviewModelSelection(
        settings.codeReviewModelSelection,
        entry.instanceId,
      );
      if (reviewer.kind === "terminal") {
        const action = resolveProviderReviewTerminalAction(entry, settings, {
          prompt,
          platformOs: codeReviewPlatformOs,
          modelSelection,
        });
        if (action === null || action.command === null) {
          const reason = action?.disabledReason ?? CODE_REVIEW_UNLISTED_REASON;
          if (instructions !== undefined) {
            // Give the reason back to the instructions dialog, which stays open with the text,
            // instead of closing it on a toast. When the prompt is refused even without the
            // instructions, the reason is the saved prompt's and still points at Settings.
            const withoutInstructions = resolveProviderReviewTerminalAction(entry, settings, {
              prompt: resolveCodeReviewPrompt({
                project: activeProject?.codeReviewPrompt ?? "",
                user: settings.codeReviewPrompt,
                scope,
              }),
              platformOs: codeReviewPlatformOs,
              modelSelection,
            });
            return withoutInstructions?.command ? describeInstructionsRefusal(reason) : reason;
          }
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: CODE_REVIEW_SEND_FAILED_TITLE,
              description: reason,
            }),
          );
          return null;
        }
        // Terminal ids are distinct per open, so only this guard stops a double click (as chat
        // reviews are guarded in centerPanelActions); it is released however the open settles.
        const hostKey = `${activeThread.environmentId}:${activeThread.hostThreadId ?? activeThread.id}`;
        if (pendingTerminalReviewHosts.has(hostKey)) return null;
        pendingTerminalReviewHosts.add(hostKey);
        void handleOpenProviderTerminalPanel(action).finally(() =>
          pendingTerminalReviewHosts.delete(hostKey),
        );
        return null;
      }
      const resolution = resolveProviderSessionDefault({
        driver: entry.driverKind,
        instanceId: entry.instanceId,
        models: entry.models,
        configuredDefault: settings.providerSessionDefaults[entry.driverKind] ?? null,
        explicitSelection: modelSelection,
      });
      void centerPanelActions.createPromptedChatPanel({
        // A panel cannot host a panel: a review from one is hosted by its host.
        hostRef: scopeThreadRef(
          activeThread.environmentId,
          activeThread.hostThreadId ?? activeThread.id,
        ),
        projectId: activeThread.projectId,
        worktreePath: centerPanelLaunchContext.worktreePath,
        branch: activeThread.branch ?? null,
        modelSelection: resolution.modelSelection,
        providerLabel: entry.displayName,
        label: `Code review · ${entry.displayName}`,
        prompt,
        ...resolveCodeReviewChatModes(entry.driverKind),
        codeReview: true,
      });
      return null;
    },
  );
  // The shortcut does what the button would do now, from the status the header already reads
  // for the same checkout (R102).
  const handleCodeReviewShortcut = useLatestHandler(() => {
    const status = gitStatusQuery.data ?? null;
    const scope = resolveCodeReviewScope(status);
    const button = resolveCodeReviewButtonState({
      status,
      scope,
      unavailableReason: codeReviewUnavailableReason,
    });
    if (!button.disabled && scope) handleStartCodeReview(scope);
  });
  const sourceControlCodeReview = useMemo(
    () => ({
      unavailableReason: codeReviewUnavailableReason,
      guardLine: codeReviewGuard,
      onStart: handleStartCodeReview,
      reviewers: codeReviewMenuReviewers,
      projectId: activeProject?.id ?? null,
      projectPrompt: activeProject?.codeReviewPrompt ?? "",
      userPrompt: settings.codeReviewPrompt,
    }),
    [
      activeProject?.codeReviewPrompt,
      activeProject?.id,
      codeReviewGuard,
      codeReviewMenuReviewers,
      codeReviewUnavailableReason,
      handleStartCodeReview,
      settings.codeReviewPrompt,
    ],
  );
  const gitManagerReviewLauncher = useMemo<GitManagerReviewLauncher | undefined>(
    () =>
      activeThreadRef && gitCwd
        ? {
            threadId: activeThreadRef.threadId,
            threadCwd: gitCwd,
            disabledReason: codeReviewUnavailableReason,
            onStartReview: () => {
              if (codeReviewUnavailableReason !== null) return;
              const status = gitStatusQuery.data ?? null;
              const scope = resolveCodeReviewScope(status) ?? {
                kind: "uncommitted",
                base: status?.defaultRefName ? `origin/${status.defaultRefName}` : null,
              };
              handleStartCodeReview(scope);
            },
          }
        : undefined,
    [
      activeThreadRef,
      codeReviewUnavailableReason,
      gitCwd,
      gitStatusQuery.data,
      handleStartCodeReview,
    ],
  );
  // Send to agent (R101 to R106, R119): a person's request to another agent. The older servers
  // do not know its methods, so nothing subscribes or sends without the capability.
  const sendRequestsSupported = serverConfig?.environment.capabilities?.sendRequests === true;
  const sendNewPanelProviders = useMemo<ReadonlyArray<NewPanelProvider>>(
    () =>
      codeReviewAgentActions.flatMap((action) =>
        action.kind === "chat"
          ? [
              {
                value: action.value,
                selection: action.selection,
                label: action.label,
                disabledReason: action.disabled
                  ? (action.disabledReason ?? `${action.label} is not available.`)
                  : null,
              },
            ]
          : [],
      ),
    [codeReviewAgentActions],
  );
  const createSendPanel = useLatestHandler(
    async (
      selection: DefaultAgentSelection,
      options?: { readonly sourceUnmountsOnActivate: boolean },
    ): Promise<ThreadId | null> => {
      const entry = codeReviewAgentActions.find(
        (action) => action.kind === "chat" && action.entry.instanceId === selection.instanceId,
      )?.entry;
      if (entry === undefined || !activeThread || !centerPanelLaunchContext) return null;
      const resolution = resolveProviderSessionDefault({
        driver: entry.driverKind,
        instanceId: entry.instanceId,
        models: entry.models,
        configuredDefault: settings.providerSessionDefaults[entry.driverKind] ?? null,
      });
      return centerPanelActions.createChatPanel({
        // A panel cannot host a panel: the new one is hosted by this panel's host.
        hostRef: scopeThreadRef(
          activeThread.environmentId,
          activeThread.hostThreadId ?? activeThread.id,
        ),
        projectId: activeThread.projectId,
        worktreePath: centerPanelLaunchContext.worktreePath,
        branch: activeThread.branch ?? null,
        modelSelection: resolution.modelSelection,
        providerLabel: entry.displayName,
        // A send from a panel other than the host, or from a center terminal, keeps its own
        // surface active until the send succeeds (`revealSendPanel`): activating another panel
        // unmounts the source and its preview with it.
        activate: shouldActivateSendPanel({
          hostThreadId: activeThread.hostThreadId ?? null,
          sourceUnmountsOnActivate: options?.sourceUnmountsOnActivate ?? false,
        }),
      });
    },
  );
  const revealSendPanel = useLatestHandler((panelThreadId: ThreadId) => {
    if (!activeThread) return;
    void centerPanelActions.openPanelThread(
      scopeThreadRef(activeThread.environmentId, activeThread.hostThreadId ?? activeThread.id),
      panelThreadId,
      // A panel's title is its tab label.
      readThreadShell(scopeThreadRef(activeThread.environmentId, panelThreadId))?.title ?? "",
      false,
    );
  });
  const sendReviewProviders = useMemo(
    () => reviewPanelProviders(codeReviewMenuReviewers),
    [codeReviewMenuReviewers],
  );
  const sendNewPanelProvidersFor = useCallback(
    (action: SendChoice["action"]) =>
      action === "review" ? sendReviewProviders : sendNewPanelProviders,
    [sendNewPanelProviders, sendReviewProviders],
  );
  const sendReview = useSendRequest(environmentId);
  const getHandoffText = useGetHandoffText(environmentId);
  const getTerminalOutput = useGetTerminalOutput(environmentId);
  // A Review to a new panel: the panel starts with the review's modes and guard like the Code
  // review button's, but its first message is the tracked request, not a bare turn.
  const startNewPanelReview = useLatestHandler(
    async (input: StartNewPanelReviewInput): Promise<PromptedPanelResult> => {
      const reviewer = resolveSavedCodeReviewer(
        codeReviewAgentActions,
        input.selection,
        providerInstanceEntries,
      ).action;
      if (reviewer === null || !activeThread || !centerPanelLaunchContext) return PANEL_NOT_OPENED;
      const { entry } = reviewer;
      const resolution = resolveProviderSessionDefault({
        driver: entry.driverKind,
        instanceId: entry.instanceId,
        models: entry.models,
        configuredDefault: settings.providerSessionDefaults[entry.driverKind] ?? null,
        explicitSelection: resolveCodeReviewModelSelection(
          settings.codeReviewModelSelection,
          entry.instanceId,
        ),
      });
      return centerPanelActions.createPromptedChatPanel({
        // A panel cannot host a panel: a review from one is hosted by its host.
        hostRef: scopeThreadRef(
          activeThread.environmentId,
          activeThread.hostThreadId ?? activeThread.id,
        ),
        projectId: activeThread.projectId,
        worktreePath: centerPanelLaunchContext.worktreePath,
        branch: activeThread.branch ?? null,
        modelSelection: resolution.modelSelection,
        providerLabel: entry.displayName,
        // A review from a panel other than the host keeps its own tab active until the send
        // succeeds: an inactive chat panel unmounts, and its preview with it.
        activate: !activeThread.hostThreadId,
        label: `Code review · ${entry.displayName}`,
        prompt: "",
        ...resolveCodeReviewChatModes(entry.driverKind),
        codeReview: true,
        sendFirstMessage: async (panelThreadId) => {
          const outcome = await input.send(panelThreadId);
          return {
            messageId: null,
            outcome:
              outcome.kind === "sent"
                ? "sent"
                : outcome.reason === "unknown_outcome"
                  ? "unknown"
                  : "failed",
          };
        },
      });
    },
  );
  // What the Send to agent preview shows for each action; an action without content opens no
  // preview. Stable, so an open preview keeps its content while the git status refreshes.
  const sendPreviewContentFor = useLatestHandler((choice: SendChoice): PreviewContent | null => {
    if (choice.action === "message") return EMPTY_SEND_CONTENT;
    if (choice.action === "second-opinion")
      return buildSecondOpinionContent(choice.source.messages);
    // Hand off and Take over from only read stored messages: no agent's session is touched.
    const loadHandoff: HandoffLoader = (threadId) =>
      getHandoffText({ sourceThreadId: choice.source.threadId, threadId });
    if (choice.action === "hand-off") {
      return buildHandOffContent({ source: choice.source, loadHandoff });
    }
    if (choice.action === "take-over") {
      return choice.target.kind === "agent"
        ? buildTakeOverContent({
            source: choice.source,
            picked: choice.target.row,
            loadHandoff,
            loadTerminalOutput: makeTerminalOutputLoader(getTerminalOutput, choice.source.threadId),
          })
        : null;
    }
    const pickKey = sendChoiceKey(choice);
    const { target } = choice;
    const guardLine =
      target.kind === "new-panel"
        ? (codeReviewMenuReviewers.find(
            (reviewer) =>
              reviewer.selection.kind === target.selection.kind &&
              reviewer.selection.instanceId === target.selection.instanceId,
          )?.guardLine ?? null)
        : null;
    return buildReviewPreviewContent({
      options: buildReviewScopeOptions(gitStatusQuery.data ?? null),
      pickKey,
      contentFor: (scope) =>
        buildReviewContent({
          scope,
          projectPrompt: activeProject?.codeReviewPrompt ?? "",
          userPrompt: settings.codeReviewPrompt,
          target,
          guardLine,
          sourceKey: pickKey,
          source: choice.source,
          send: sendReview,
          newId: randomUUID,
          startNewPanelReview,
          revealPanel: (panelThreadId) => {
            if (!activeThread?.hostThreadId) return;
            void centerPanelActions.openPanelThread(
              scopeThreadRef(activeThread.environmentId, activeThread.hostThreadId),
              panelThreadId,
              "Code review",
              false,
            );
          },
        }),
    });
  });
  const sendToAgentControl = useMemo(
    () =>
      isServerThread && activeThreadRef !== null ? (
        <ChatSendToAgentControl
          threadRef={activeThreadRef}
          serverSupported={sendRequestsSupported}
          newPanelProvidersFor={sendNewPanelProvidersFor}
          createPanel={createSendPanel}
          revealPanel={revealSendPanel}
          previewContentFor={sendPreviewContentFor}
        />
      ) : null,
    [
      activeThreadRef,
      createSendPanel,
      revealSendPanel,
      isServerThread,
      sendNewPanelProvidersFor,
      sendPreviewContentFor,
      sendRequestsSupported,
    ],
  );
  const sendRequests = useSendRequests(
    isServerThread && sendRequestsSupported ? environmentId : null,
  );
  const threadSendRequests = useMemo(
    () => selectRowsForThread(sendRequests, threadId),
    [sendRequests, threadId],
  );
  const cancelSendRequest = useCancelSendRequest(environmentId);
  const dismissSendRequest = useDismissSendRequest(environmentId);
  const handleCancelSendRequest = useCallback(
    async (requestId: string) => {
      const outcome = await cancelSendRequest(requestId);
      if (outcome.kind === "failed") {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Couldn't cancel the request",
            description: describeRowActionFailure(outcome),
          }),
        );
      }
    },
    [cancelSendRequest],
  );
  const handleDismissSendRequest = useCallback(
    async (requestId: string) => {
      const outcome = await dismissSendRequest(requestId);
      if (outcome.kind === "failed") {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Couldn't dismiss the request",
            description: describeRowActionFailure(outcome),
          }),
        );
      }
    },
    [dismissSendRequest],
  );
  // A request's target opens where it lives: an AI Terminal's tab, a panel of its host, else its
  // own thread.
  const handleOpenSendTarget = useCallback<OpenSendTarget>(
    (target, terminalId) => {
      if (terminalId !== null) {
        revealTerminalSurface(target, terminalId);
        void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(target) });
        return;
      }
      const shell = readThreadShell(target);
      const hostThreadId = shell?.hostThreadId ?? null;
      const hostRef =
        hostThreadId === null ? target : scopeThreadRef(target.environmentId, hostThreadId);
      if (hostThreadId !== null) {
        void centerPanelActions.openPanelThread(
          hostRef,
          target.threadId,
          shell?.title ?? "",
          false,
        );
      }
      void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(hostRef) });
    },
    [centerPanelActions, navigate],
  );
  // What every AI Terminal control under this chat needs; null outside a stored thread.
  const terminalSendServices = useMemo<TerminalSendToAgentServices | null>(
    () =>
      isServerThread
        ? {
            serverSupported: sendRequestsSupported,
            newPanelProvidersFor: sendNewPanelProvidersFor,
            createPanel: createSendPanel,
            revealPanel: revealSendPanel,
            previewContentFor: sendPreviewContentFor,
            openSendTarget: handleOpenSendTarget,
            cancelSendRequest: handleCancelSendRequest,
            dismissSendRequest: handleDismissSendRequest,
          }
        : null,
    [
      createSendPanel,
      handleCancelSendRequest,
      handleDismissSendRequest,
      handleOpenSendTarget,
      isServerThread,
      revealSendPanel,
      sendNewPanelProvidersFor,
      sendPreviewContentFor,
      sendRequestsSupported,
    ],
  );
  // A Review or Second opinion that is answered, or not, gets the notice with Bring back; the
  // other actions keep the plain row.
  const renderSendAnswer = useCallback(
    (request: SendRequest) =>
      activeThreadRef !== null &&
      (request.action === "review" || request.action === "second-opinion") ? (
        <AnswerNotice
          request={request}
          hostRef={activeThreadRef}
          onOpen={handleOpenSendTarget}
          onDismiss={handleDismissSendRequest}
        />
      ) : null,
    [activeThreadRef, handleDismissSendRequest, handleOpenSendTarget],
  );
  const runProjectScript = useCallback(
    async (
      script: ProjectScript,
      options?: {
        cwd?: string;
        env?: Record<string, string>;
        worktreePath?: string | null;
        preferNewTerminal?: boolean;
        rememberAsLastInvoked?: boolean;
      },
    ) => {
      if (
        !activeThreadId ||
        !activeThreadRef ||
        !activeProject ||
        !activeThread ||
        readWorkspaceUnavailable()
      )
        return;
      // Resolved before the first await: a failure lands on the thread it was for.
      const errorTarget = resolveThreadErrorTarget(activeThreadId);
      if (options?.rememberAsLastInvoked !== false) {
        setLastInvokedScriptByProjectId((current) => {
          if (current[activeProject.id] === script.id) return current;
          return { ...current, [activeProject.id]: script.id };
        });
      }
      const targetCwd = options?.cwd ?? gitCwd ?? activeProject.workspaceRoot;
      const targetWorktreePath =
        options?.worktreePath !== undefined
          ? options.worktreePath
          : (activeThread.worktreePath ?? null);
      const runtimeEnv = projectScriptRuntimeEnv({
        project: { cwd: activeProject.workspaceRoot },
        worktreePath: targetWorktreePath,
        ...(options?.env ? { extraEnv: options.env } : {}),
      });
      const currentCenterState = selectThreadCenterPanelState(
        useCenterPanelStore.getState().byThreadKey,
        activeThreadRef,
      );
      const focusedGroup = selectFocusedCenterPanelGroup(currentCenterState);
      const focusedSurface = selectFocusedCenterSurface(currentCenterState);
      const reusableTerminal =
        options?.preferNewTerminal !== true &&
        focusedSurface?.kind === "terminal" &&
        !runningTerminalIds.includes(focusedSurface.terminalId)
          ? focusedSurface
          : null;

      let targetTerminalId: string;
      if (reusableTerminal) {
        const scriptTerminalTheme = resolveTerminalThemeMode(
          settings.terminalThemePreference,
          (resolvedTheme === "dark" ? "dark" : "light") as TerminalThemeMode,
        );
        const scriptSpawnEnv = mergeTerminalSpawnEnv({
          runtimeEnv,
          resolvedTheme: scriptTerminalTheme,
          palette: resolveTerminalPalette(
            settings.terminalThemePreference,
            slotTheme(resolvedTheme === "dark" ? "dark" : "light"),
          ),
          windowsConsoleTheme: false,
        });
        const dimensions = readTerminalFittedSize(
          environmentId,
          activeThreadId,
          reusableTerminal.terminalId,
        );
        const openResult = await openTerminal({
          environmentId,
          input: {
            threadId: activeThreadId,
            terminalId: reusableTerminal.terminalId,
            ...dimensions,
            cwd: targetCwd,
            worktreePath: targetWorktreePath,
            env: scriptSpawnEnv,
          },
        });
        if (openResult._tag === "Failure") {
          if (!isAtomCommandInterrupted(openResult)) {
            const error = squashAtomCommandFailure(openResult);
            writeThreadError(
              errorTarget,
              error instanceof Error ? error.message : `Failed to run script "${script.name}".`,
            );
          }
          return;
        }
        if (readWorkspaceUnavailable()) return;
        centerPanelActions.activateSurface(activeThreadRef, focusedGroup.id, reusableTerminal.id);
        setTerminalFocusRequestId((value) => value + 1);
        targetTerminalId = reusableTerminal.terminalId;
      } else {
        const creationResult = await openCenterTerminal(
          { type: "tab", groupId: focusedGroup.id },
          { label: script.name },
          {
            cwd: targetCwd,
            worktreePath: targetWorktreePath,
            env: runtimeEnv,
            label: script.name,
          },
        );
        if (creationResult.status !== "opened") {
          if (!(creationResult.status === "failed" && creationResult.interrupted === true)) {
            writeThreadError(errorTarget, creationResult.reason);
          }
          return;
        }
        if (readWorkspaceUnavailable()) return;
        targetTerminalId = creationResult.terminalId;
      }

      if (readWorkspaceUnavailable()) return;
      enqueueTerminalInput({
        environmentId,
        threadId: activeThreadId,
        terminalId: targetTerminalId,
        data: `${script.command}\r`,
        fallbackError: `Failed to run script "${script.name}".`,
        write: (data, origin, encoding) =>
          writeTerminal({
            environmentId,
            input: {
              threadId: activeThreadId,
              terminalId: targetTerminalId,
              data,
              ...(origin === undefined ? {} : { userInputClaim: origin }),
              ...(encoding === "base64" ? { encoding } : {}),
            },
          }),
        onWriteError: (error) => {
          writeThreadError(
            errorTarget,
            error instanceof Error ? error.message : `Failed to run script "${script.name}".`,
          );
        },
      });
    },
    [
      activeProject,
      activeThread,
      activeThreadId,
      activeThreadRef,
      centerPanelActions,
      environmentId,
      gitCwd,
      openCenterTerminal,
      openTerminal,
      readWorkspaceUnavailable,
      runningTerminalIds,
      setLastInvokedScriptByProjectId,
      resolveThreadErrorTarget,
      writeThreadError,
      resolvedTheme,
      settings.terminalThemePreference,
      writeTerminal,
    ],
  );
  const activeThreadBranch =
    canOverrideServerThreadEnvMode && pendingServerThreadBranch !== undefined
      ? pendingServerThreadBranch
      : (activeThread?.branch ?? null);
  const startFromOrigin = isLocalDraftThread
    ? (draftThread?.startFromOrigin ?? false)
    : canOverrideServerThreadEnvMode
      ? (pendingServerThreadStartFromOriginByThreadId[activeThread?.id ?? ""] ??
        settings.newWorktreesStartFromOrigin)
      : false;
  const sendEnvMode = resolveSendEnvMode({
    requestedEnvMode: envMode,
    isGitRepo,
  });

  useEffect(() => {
    const handler = (event: globalThis.KeyboardEvent) => {
      if (!activeThreadId || isCommandPaletteOpen()) {
        return;
      }
      const terminalFocusOwner = getTerminalFocusOwner();
      if (event.defaultPrevented && terminalFocusOwner === null) {
        return;
      }
      const shortcutContext = {
        terminalFocus: terminalFocusOwner !== null,
        terminalOpen: hasTerminalSurface,
        modelPickerOpen: composerRef.current?.isModelPickerOpen() ?? false,
        chatFocus: isChatSurfaceFocus(event.target, document.activeElement, document.body),
      };

      if (
        !shortcutContext.terminalFocus &&
        !shortcutContext.modelPickerOpen &&
        shouldTypeToFocusComposer(event)
      ) {
        if (composerRef.current?.insertTextAtEnd(event.key)) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
      }

      const command = resolveShortcutCommand(event, keybindings, {
        context: shortcutContext,
      });
      // A rule naming chat.find, or the built-in Mod+F inside a chat when no rule claims it.
      // Find opens in the chat surface that holds the target, or the host chat.
      if (shouldOpenChatFind(command, event, keybindings, shortcutContext)) {
        event.preventDefault();
        event.stopPropagation();
        openThreadFindForTarget(event.target);
        return;
      }
      if (shouldStartCodeReview(command, event, keybindings, shortcutContext)) {
        event.preventDefault();
        event.stopPropagation();
        handleCodeReviewShortcut();
        return;
      }
      if (!command) return;

      if (command === "terminal.newCenter") {
        event.preventDefault();
        event.stopPropagation();
        const currentCenterState = selectThreadCenterPanelState(
          useCenterPanelStore.getState().byThreadKey,
          activeThreadRef,
        );
        const focusedGroup = selectFocusedCenterPanelGroup(currentCenterState);
        void openCenterTerminal({ type: "tab", groupId: focusedGroup.id });
        return;
      }

      if (command === "rightPanel.toggle") {
        event.preventDefault();
        event.stopPropagation();
        toggleRightPanel();
        return;
      }

      if (command === "terminal.split") {
        event.preventDefault();
        event.stopPropagation();
        if (terminalFocusOwner === "right-panel") {
          splitPanelTerminal();
          return;
        }
        if (terminalFocusOwner === "center-panel") {
          const currentCenterState = selectThreadCenterPanelState(
            useCenterPanelStore.getState().byThreadKey,
            activeThreadRef,
          );
          const focusedGroup = selectFocusedCenterPanelGroup(currentCenterState);
          void openCenterTerminal({
            type: "split",
            groupId: focusedGroup.id,
            direction: "right",
          });
        }
        return;
      }

      if (command === "terminal.splitVertical") {
        event.preventDefault();
        event.stopPropagation();
        if (terminalFocusOwner === "right-panel") {
          splitPanelTerminal("vertical");
          return;
        }
        if (terminalFocusOwner === "center-panel") {
          const currentCenterState = selectThreadCenterPanelState(
            useCenterPanelStore.getState().byThreadKey,
            activeThreadRef,
          );
          const focusedGroup = selectFocusedCenterPanelGroup(currentCenterState);
          void openCenterTerminal({
            type: "split",
            groupId: focusedGroup.id,
            direction: "down",
          });
        }
        return;
      }

      if (command === "terminal.close") {
        event.preventDefault();
        event.stopPropagation();
        if (terminalFocusOwner === "right-panel" && activeRightPanelSurface?.kind === "terminal") {
          closePanelTerminal(activeRightPanelSurface.activeTerminalId);
          return;
        }
        if (terminalFocusOwner === "center-panel") {
          const currentCenterState = selectThreadCenterPanelState(
            useCenterPanelStore.getState().byThreadKey,
            activeThreadRef,
          );
          const focusedGroup = selectFocusedCenterPanelGroup(currentCenterState);
          const focusedSurface = selectFocusedCenterSurface(currentCenterState);
          if (focusedSurface?.kind === "terminal") {
            closeCenterPanelSurface(focusedGroup.id, focusedSurface);
            setTerminalFocusRequestId((value) => value + 1);
          }
        }
        return;
      }

      if (command === "terminal.new") {
        event.preventDefault();
        event.stopPropagation();
        if (terminalFocusOwner === "right-panel") {
          addTerminalSurface();
          return;
        }
        if (terminalFocusOwner === "center-panel") {
          const currentCenterState = selectThreadCenterPanelState(
            useCenterPanelStore.getState().byThreadKey,
            activeThreadRef,
          );
          const focusedGroup = selectFocusedCenterPanelGroup(currentCenterState);
          void openCenterTerminal({ type: "tab", groupId: focusedGroup.id });
        }
        return;
      }

      if (command === "diff.toggle") {
        event.preventDefault();
        event.stopPropagation();
        onToggleDiff();
        return;
      }

      if (command === "modelPicker.toggle") {
        event.preventDefault();
        event.stopPropagation();
        composerRef.current?.toggleModelPicker();
        return;
      }

      const scriptId = projectScriptIdFromCommand(command);
      if (!scriptId || !activeProject) return;
      const script = activeProject.scripts.find((entry) => entry.id === scriptId);
      if (!script) return;
      event.preventDefault();
      event.stopPropagation();
      void runProjectScript(script);
    };
    // Panel variant: global keybindings are host-owned; N panels must not each
    // register a document-level keydown handler (commands would fire N times).
    if (isPanel) return;
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [
    isPanel,
    activeProject,
    activeRightPanelSurface,
    activeThreadRef,
    addTerminalSurface,
    activeThreadId,
    closeCenterPanelSurface,
    closePanelTerminal,
    handleCodeReviewShortcut,
    hasTerminalSurface,
    openCenterTerminal,
    runProjectScript,
    splitPanelTerminal,
    keybindings,
    onToggleDiff,
    toggleRightPanel,
    composerRef,
  ]);

  // The thread on screen, read after the preview's await: a preview for a thread the person
  // has since left is dropped.
  const activeRevertTarget = useMemo<RevertTarget | null>(
    () => (activeThread ? { environmentId, threadId: activeThread.id } : null),
    [activeThread, environmentId],
  );
  const activeRevertTargetRef = useRef(activeRevertTarget);
  useLayoutEffect(() => {
    activeRevertTargetRef.current = activeRevertTarget;
  }, [activeRevertTarget]);
  const visiblePendingRevert = pendingRevertFor(pendingRevert, activeRevertTarget);

  const onRevertToTurnCount = useCallback(
    async (turnCount: number) => {
      const localApi = readLocalApi();
      if (!localApi || !activeThread || isRevertingCheckpoint) return;
      const target: RevertTarget = { environmentId, threadId: activeThread.id };
      // Resolved before the first await: a failure lands on the thread it was for.
      const errorTarget = resolveThreadErrorTarget(activeThread.id);

      if (activeEnvironmentUnavailable && activeEnvironmentUnavailableLabel) {
        writeThreadError(
          errorTarget,
          `Reconnect ${activeEnvironmentUnavailableLabel} before reverting checkpoints.`,
        );
        return;
      }
      if (phase === "running" || isSendBusy || isConnecting) {
        writeThreadError(errorTarget, "Interrupt the current turn before reverting checkpoints.");
        return;
      }
      // A server with the shared-checkout guard says first what other chats are doing and
      // changed; an older one gets today's choices (#279).
      let preview = null;
      if (activeEnvironmentDescriptor?.capabilities.conversationOnlyRewind === true) {
        // The preview runs Git on the server; the revert controls show it working meanwhile.
        setIsRevertingCheckpoint(true);
        const previewed = await previewCheckpointRevert({
          environmentId,
          input: { threadId: activeThread.id, turnCount },
        });
        setIsRevertingCheckpoint(false);
        if (!isSameRevertTarget(target, activeRevertTargetRef.current)) {
          return;
        }
        if (previewed._tag === "Success") {
          preview = previewed.value;
        } else if (!isAtomCommandInterrupted(previewed)) {
          const error = squashAtomCommandFailure(previewed);
          writeThreadError(
            errorTarget,
            error instanceof Error ? error.message : "Couldn't check this checkpoint.",
          );
          return;
        } else {
          return;
        }
      }
      setPendingRevert({
        ...target,
        turnCount,
        model: buildRevertCheckpointDialog({
          turnCount,
          provider: activeProviderStatus,
          preview,
        }),
      });
    },
    [
      activeThread,
      activeEnvironmentDescriptor,
      activeEnvironmentUnavailable,
      activeEnvironmentUnavailableLabel,
      activeProviderStatus,
      environmentId,
      isConnecting,
      isRevertingCheckpoint,
      isSendBusy,
      phase,
      previewCheckpointRevert,
      resolveThreadErrorTarget,
      writeThreadError,
    ],
  );

  const onChooseRevert = useCallback(
    async (mode: CheckpointRevertMode) => {
      // Only the dialog of the thread on screen can be chosen, and it reverts that thread.
      const pending = pendingRevertFor(pendingRevert, activeRevertTargetRef.current);
      setPendingRevert(null);
      if (!pending) return;
      const { turnCount, model } = pending;
      const errorTarget = resolveThreadErrorTarget(pending.threadId);
      setIsRevertingCheckpoint(true);
      writeThreadError(errorTarget, null);
      const result = await revertThreadCheckpoint({
        environmentId: pending.environmentId,
        input: {
          threadId: pending.threadId,
          turnCount,
          // Sent only when needed, so an older server reads the command it knows.
          ...(mode === "conversationOnly" ? { mode } : {}),
          ...(model.siblingChangesToken === null
            ? {}
            : { siblingChangesToken: model.siblingChangesToken }),
        },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        writeThreadError(
          errorTarget,
          error instanceof Error ? error.message : "Failed to revert thread state.",
        );
      }
      setIsRevertingCheckpoint(false);
    },
    [pendingRevert, resolveThreadErrorTarget, revertThreadCheckpoint, writeThreadError],
  );
  const onDismissRevert = useCallback(() => setPendingRevert(null), []);

  const onResolveTurnDelivery = useCallback(
    async (messageId: MessageId, action: TurnDeliveryResolutionAction) => {
      if (!activeThread || resolvingTurnDeliveryMessageId === messageId) return;
      // Resolved before the first await: a failure lands on the thread it was for.
      const errorTarget = resolveThreadErrorTarget(activeThread.id);
      const delivery = activeThread.messages.find((message) => message.id === messageId)?.delivery;
      if (!delivery || (delivery.state !== "uncertain" && delivery.state !== "failed")) return;

      if (action === "retry" && delivery.state === "uncertain") {
        const localApi = readLocalApi();
        if (!localApi) return;
        const provider = deliveryProviderLabel(delivery, instanceLabels);
        const confirmed = await localApi.dialogs.confirm(
          [
            "Retry this message?",
            `${provider} may receive a duplicate if it received the original message.`,
            "Only retry if sending the message twice is safe.",
          ].join("\n"),
        );
        if (!confirmed) return;
      }

      setResolvingTurnDeliveryMessageId(messageId);
      writeThreadError(errorTarget, null);
      const result = await resolveTurnDelivery({
        environmentId,
        input: { threadId: activeThread.id, messageId, action },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        writeThreadError(
          errorTarget,
          error instanceof Error ? error.message : "Failed to resolve message delivery.",
        );
      }
      setResolvingTurnDeliveryMessageId((current) => (current === messageId ? null : current));
    },
    [
      activeThread,
      environmentId,
      resolveTurnDelivery,
      resolvingTurnDeliveryMessageId,
      instanceLabels,
      setResolvingTurnDeliveryMessageId,
      resolveThreadErrorTarget,
      writeThreadError,
    ],
  );

  const restoreQueuedMessageToComposer = useCallback(
    (message: ChatMessage, cachedAttachments?: ReadonlyArray<ComposerAttachment>) => {
      const store = useComposerDraftStore.getState();
      const storedDraft = store.getComposerDraft(composerDraftTarget);
      const isCurrentComposer = currentQueueThreadKeyRef.current === routeThreadKey;
      const draft = {
        prompt: isCurrentComposer ? promptRef.current : (storedDraft?.prompt ?? ""),
        attachments: storedDraft?.attachments ?? [],
      };
      const restored = mergeQueuedMessageIntoDraft(
        draft,
        { ...message, cachedAttachments },
        {
          maxAttachments: PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
        },
      );
      const attachmentsToAdd = restored.draft.attachments
        .slice(draft.attachments.length)
        .map(cloneComposerAttachmentForRetry);
      store.setPrompt(composerDraftTarget, restored.draft.prompt);
      store.addAttachments(composerDraftTarget, attachmentsToAdd, {
        maxAttachments: PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
      });
      if (isCurrentComposer) {
        promptRef.current = restored.draft.prompt;
        composerAttachmentsRef.current =
          store.getComposerDraft(composerDraftTarget)?.attachments ?? [];
        resetRestoredComposerCursor(composerRef, restored.draft.prompt);
      }
      if (restored.droppedAttachmentCount > 0) {
        const count = restored.droppedAttachmentCount;
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: `${count} ${count === 1 ? "attachment" : "attachments"} not restored`,
            description:
              "The composer attachment limit was reached. Reattach the remaining files after sending this draft.",
          }),
        );
      }
      if (restored.unrestoredAttachmentCount > 0) {
        const count = restored.unrestoredAttachmentCount;
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: `${count} ${count === 1 ? "attachment" : "attachments"} not restored`,
            description:
              "These files were queued in another client or before a reload. Your text was restored; attach the files again.",
          }),
        );
      }
    },
    [composerDraftTarget, composerRef, routeThreadKey],
  );

  const setQueuedMessageError = useCallback(
    (messageId: MessageId, error: string | null) => {
      const key = `${routeThreadKey}:${messageId}`;
      setQueuedMessageErrors((current) => {
        const next = { ...current };
        if (error === null) delete next[key];
        else next[key] = error;
        return next;
      });
    },
    [routeThreadKey],
  );
  const queuedCancellationsRef = useRef(new Map<MessageId, Promise<void>>());
  const onCancelQueuedMessage = useCallback(
    async (messageId: MessageId) => {
      const existing = queuedCancellationsRef.current.get(messageId);
      if (existing) return existing;
      const message = queuedMessages.find((message) => message.id === messageId);
      if (
        !activeThread ||
        message?.delivery?.state !== "queued" ||
        queuedActionsInFlightRef.current.has(messageId)
      )
        return;
      const cancel = async () => {
        queuedActionsInFlightRef.current.add(messageId);
        setResolvingQueuedMessageId(messageId);
        setQueuedMessageError(messageId, null);
        // Retain Files across the withdrawal snapshot arriving before the command receipt.
        const cached = queuedMessageCache.take(messageId);
        try {
          const result = await resolveTurnDelivery({
            environmentId,
            input: { threadId: activeThread.id, messageId, action: "cancel" },
          });
          if (result._tag === "Failure") throw squashAtomCommandFailure(result);
          restoreQueuedMessageToComposer(message, cached?.attachments);
        } catch (error) {
          if (cached) queuedMessageCache.remember(messageId, cached);
          setQueuedMessageError(
            messageId,
            `Could not cancel. ${error instanceof Error ? error.message : "The request failed."} Try again.`,
          );
        } finally {
          queuedActionsInFlightRef.current.delete(messageId);
          setResolvingQueuedMessageId((current) => (current === messageId ? null : current));
        }
      };
      const pending = cancel();
      queuedCancellationsRef.current.set(messageId, pending);
      try {
        await pending;
      } finally {
        queuedCancellationsRef.current.delete(messageId);
      }
    },
    [
      activeThread,
      environmentId,
      queuedMessages,
      resolveTurnDelivery,
      restoreQueuedMessageToComposer,
      setQueuedMessageError,
    ],
  );

  const runQueuedHeadAction = useCallback(
    async (messageId: MessageId, action: "steer" | "send-now") => {
      if (
        !activeThread ||
        queuedMessages[0]?.id !== messageId ||
        stoppingQueueRef.current ||
        queuedActionsInFlightRef.current.has(messageId)
      )
        return;
      const status = queuedStatuses[0];
      if (action === "steer" ? !status?.canSteer : !status?.canSendNow) return;
      if (refuseWhileEnvironmentUnavailable()) return;
      queuedActionsInFlightRef.current.add(messageId);
      setResolvingQueuedMessageId(messageId);
      setQueuedMessageError(messageId, null);
      try {
        const command = action === "steer" ? steerThreadTurn : promoteThreadTurn;
        const result = await command({
          environmentId,
          input: { threadId: activeThread.id, messageId },
        });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      } catch (error) {
        const rawDetail = error instanceof Error ? error.message : "The request failed.";
        const wasDeterministicInvariant =
          /^orchestration command (?:invariant|validation) failed \([^)]+\):\s*/i.test(rawDetail);
        const cleanedDetail = rawDetail
          .replace(/^orchestration command (?:invariant|validation) failed \([^)]+\):\s*/i, "")
          .trim();
        const detail = cleanedDetail.length > 0 ? cleanedDetail : "The request failed.";
        const punctuatedDetail = /[.!?]$/.test(detail) ? detail : `${detail}.`;
        const suffix =
          wasDeterministicInvariant || /\btry again[.!?]?$/i.test(punctuatedDetail)
            ? ""
            : " Try again.";
        setQueuedMessageError(
          messageId,
          `Could not ${action === "steer" ? "steer" : "send"} this message. ${punctuatedDetail}${suffix}`,
        );
      } finally {
        queuedActionsInFlightRef.current.delete(messageId);
        setResolvingQueuedMessageId((current) => (current === messageId ? null : current));
      }
    },
    [
      activeThread,
      environmentId,
      promoteThreadTurn,
      queuedMessages,
      queuedStatuses,
      refuseWhileEnvironmentUnavailable,
      setQueuedMessageError,
      steerThreadTurn,
    ],
  );
  const onSteerQueuedMessage = useCallback(
    (messageId: MessageId) => runQueuedHeadAction(messageId, "steer"),
    [runQueuedHeadAction],
  );
  const onSendNowQueuedMessage = useCallback(
    (messageId: MessageId) => runQueuedHeadAction(messageId, "send-now"),
    [runQueuedHeadAction],
  );
  const onSteerHeadQueuedMessage = useCallback(async () => {
    const head = queuedMessages[0];
    if (head) await onSteerQueuedMessage(head.id);
  }, [onSteerQueuedMessage, queuedMessages]);

  // The draft the composer shows now. A send that began on a new chat's draft keeps that
  // draft's id while the composer may have switched to the thread's own draft.
  const liveComposerDraftTargetRef = useRef(composerDraftTarget);
  useLayoutEffect(() => {
    liveComposerDraftTargetRef.current = composerDraftTarget;
  }, [composerDraftTarget]);

  /** Whether a Send now would deliver anything: content, a plan follow-up, or a retained replay. */
  const composerWouldSend = (): boolean => {
    if (showPlanFollowUpPrompt && activeProposedPlan) return true;
    if (stagedAttachmentAttempts.get(routeThreadRef) !== undefined) return true;
    const sendContext = composerRef.current?.getSendContext();
    const prompt = promptRef.current;
    if (parseStandaloneComposerBiBCodeAction(prompt.trim())) return false;
    // A side chat question opens a side chat (the composer routes it); it is never sent here.
    if (parseComposerSideChatCommand(prompt) !== null) return false;
    return deriveComposerSendState({
      prompt,
      imageCount: sendContext?.attachments.length ?? composerAttachmentsRef.current.length,
      terminalContexts: sendContext?.terminalContexts ?? [],
      elementContextCount:
        (sendContext?.elementContexts.length ?? 0) +
        (sendContext?.previewAnnotations.length ?? 0) +
        (sendContext?.reviewComments.length ?? 0),
    }).hasSendableContent;
  };

  const onSend = async (e?: { preventDefault: () => void }) => {
    e?.preventDefault();
    const enqueue = shouldEnqueueOnSend({
      phase,
      sessionStatus: activeThread?.session?.status ?? null,
      hasPendingDelivery: canCancelPendingSend,
      compacting: compaction !== undefined,
    });
    if (!activeThread) return;
    // Resolved before the first await: a failure lands on the thread it was for.
    const errorTarget = resolveThreadErrorTarget(activeThread.id);
    // Enter and the mobile Send reach here without a disabled button to explain the refusal.
    // Clarifying-question answers live inside the question card (D9), so normal composer
    // Send/Enter never submits or advances a pending question.
    if (activeEnvironmentUnavailableState !== null) {
      if (providerBinding.conflict === null && composerWouldSend()) {
        refuseWhileEnvironmentUnavailable();
      }
      return;
    }
    if (
      (isSendBusy && !enqueue) ||
      isConnecting ||
      workspaceUnavailable !== null ||
      providerBinding.conflict !== null ||
      unavailableProviderReason !== null ||
      stoppingQueueRef.current ||
      sendInFlightRef.current
    )
      return;
    const sendLease = attachmentAdmissionOwner.claim(routeThreadRef);
    if (sendLease === null) return;
    try {
      let attachmentAuthority: AttachmentAdmissionAuthority | undefined;
      let attachmentAuthorityChecked = false;
      const authorizeAttempt = async () => {
        const result = await readAttachmentAdmissionAuthority({ environmentId, input: undefined });
        if (result._tag === "Failure") {
          writeThreadError(
            errorTarget,
            "Reconnect to the original environment before confirming this send. Your draft was kept.",
          );
          return false;
        }
        if (result.value === null) {
          if (stagedAttachmentAttempts.get(routeThreadRef) === undefined) {
            attachmentAuthorityChecked = true;
            return true;
          }
          writeThreadError(
            errorTarget,
            "The original server cannot identify its data store. Update it before confirming this send; your draft was kept.",
          );
          return false;
        }
        if (!attachmentAdmissionOwner.authorize(routeThreadRef, sendLease, result.value)) {
          writeThreadError(
            errorTarget,
            "An earlier send belongs to another host or data store. Reconnect to the original environment before sending another copy.",
          );
          return false;
        }
        attachmentAuthority = result.value;
        attachmentAuthorityChecked = true;
        return true;
      };
      if (stagedAttachmentAttempts.get(routeThreadRef) !== undefined && !(await authorizeAttempt()))
        return;
      const ambiguous = stagedAttachmentAttempts.get(routeThreadRef)?.ambiguousAdmission;
      if (ambiguous) {
        sendInFlightRef.current = true;
        const keeperController = new AbortController();
        const retained = stagedAttachmentAttempts.get(routeThreadRef)!;
        const replayMessageId = ambiguous.input.message.messageId;
        attachmentSendControllers.current.set(replayMessageId, {
          threadKey: routeThreadKey,
          controller: keeperController,
          restore: () => {},
          phase: "admitting",
        });
        const keeper = keepStagedAttachmentsAlive(
          { environmentId, input: retained.attachments },
          { signal: keeperController.signal },
        );
        try {
          // Replay the original receipt hash before any get/restage: acceptance consumes IDs.
          const result = await startThreadTurn({
            environmentId,
            input: { ...ambiguous.input, attachmentAuthority: attachmentAuthority! },
          });
          if (result._tag === "Success") {
            stagedAttachmentAttempts.delete(routeThreadRef, sendLease);
            if (currentQueueThreadKeyRef.current === routeThreadKey) {
              const currentDraft = useComposerDraftStore
                .getState()
                .getComposerDraft(composerDraftTarget);
              if (
                currentDraft === ambiguous.restoredDraft &&
                promptRef.current === (currentDraft?.prompt ?? "")
              ) {
                promptRef.current = "";
                clearComposerDraftContent(composerDraftTarget);
                composerAttachmentsRef.current = [];
                composerTerminalContextsRef.current = [];
                composerElementContextsRef.current = [];
                composerRef.current?.resetCursorState();
              } else {
                toastManager.add(
                  stackedThreadToast({
                    type: "info",
                    title: "Earlier send confirmed",
                    description:
                      "Your current draft was kept. Review it before sending another message.",
                  }),
                );
              }
              writeThreadError(errorTarget, null);
            }
          } else {
            const error = squashAtomCommandFailure(result);
            if (isUploadError(error) && error.reason === "not_found") {
              stagedAttachmentAttempts.delete(routeThreadRef, sendLease);
              void releaseStagedAttachments({ environmentId, input: retained.attachments });
            }
            if (currentQueueThreadKeyRef.current === routeThreadKey)
              writeThreadError(
                errorTarget,
                isUploadError(error) && error.reason === "not_found"
                  ? "The earlier send was not accepted and its upload is no longer available. Your draft is unchanged; send it again."
                  : "Could not confirm the earlier send. Your draft is unchanged; reconnect and send again to check it before uploading another copy.",
              );
          }
        } finally {
          keeperController.abort();
          await keeper;
          attachmentSendControllers.current.delete(replayMessageId);
          sendInFlightRef.current = false;
        }
        return;
      }
      // Authorize attachments before the snapshot: the send clears the composer right after
      // it, so anything typed or attached during this round trip must be part of the snapshot.
      const attachmentsAtAuthorityCheck = composerAttachmentsRef.current;
      if (attachmentsAtAuthorityCheck.length > 0 && !attachmentAuthorityChecked) {
        if (!(await authorizeAttempt())) return;
        if (currentQueueThreadKeyRef.current !== routeThreadKey) return;
      }
      const sendCtx = composerRef.current?.getSendContext();
      if (!sendCtx) return;
      const {
        attachments: composerAttachments,
        terminalContexts: composerTerminalContexts,
        elementContexts: composerElementContexts,
        previewAnnotations: composerPreviewAnnotations,
        reviewComments: composerReviewComments,
        selectedProvider: ctxSelectedProvider,
        selectedModel: ctxSelectedModel,
        selectedProviderModels: ctxSelectedProviderModels,
        selectedPromptEffort: ctxSelectedPromptEffort,
        selectedModelSelection: ctxSelectedModelSelection,
      } = sendCtx;
      const promptAtSnapshot = promptRef.current;
      const promptForSend = canonicalizeLegacyComposerFileReferences(promptAtSnapshot);
      const {
        trimmedPrompt: trimmed,
        sendableTerminalContexts: sendableComposerTerminalContexts,
        expiredTerminalContextCount,
        hasSendableContent,
      } = deriveComposerSendState({
        prompt: promptForSend,
        imageCount: composerAttachments.length,
        terminalContexts: composerTerminalContexts,
        elementContextCount:
          composerElementContexts.length +
          composerPreviewAnnotations.length +
          composerReviewComments.length,
      });
      // `:btw` and `:side` open a side chat through the composer; nothing reaches this thread.
      if (parseComposerSideChatCommand(trimmed) !== null) return;
      const standaloneColonAction = parseStandaloneComposerBiBCodeAction(trimmed);
      if (standaloneColonAction === "plan" || standaloneColonAction === "default") {
        handleInteractionModeChange(standaloneColonAction);
        promptRef.current = "";
        discardComposerDraftContent(composerDraftTarget);
        composerRef.current?.resetCursorState();
        return;
      }
      if (showPlanFollowUpPrompt && activeProposedPlan) {
        const followUp = resolvePlanFollowUpSubmission({
          draftText: trimmed,
          planMarkdown: activeProposedPlan.planMarkdown,
        });
        // Clear without revoking previews: a follow-up that fails (a connection that drops
        // during its awaits, say) puts this content back, merged with anything typed since.
        const draftStore = useComposerDraftStore.getState();
        const followUpDraft = draftStore.getComposerDraft(composerDraftTarget);
        promptRef.current = "";
        clearComposerDraftContent(composerDraftTarget);
        composerRef.current?.resetCursorState();
        const sent = await onSubmitPlanFollowUp({
          text: followUp.text,
          interactionMode: followUp.interactionMode,
        });
        if (sent) {
          for (const attachment of followUpDraft?.attachments ?? []) {
            if (attachment.type === "image") revokeBlobPreviewUrl(attachment.previewUrl);
          }
        } else if (followUpDraft) {
          const store = useComposerDraftStore.getState();
          const current = store.getComposerDraft(composerDraftTarget);
          const restored = mergeInterruptedComposerContent(
            {
              prompt: current?.prompt ?? "",
              attachments: current?.attachments ?? [],
              terminalContexts: current?.terminalContexts ?? [],
              elementContexts: current?.elementContexts ?? [],
              previewAnnotations: current?.previewAnnotations ?? [],
              reviewComments: current?.reviewComments ?? [],
            },
            followUpDraft,
          );
          store.setPrompt(composerDraftTarget, restored.prompt);
          store.addAttachments(composerDraftTarget, restored.attachments);
          store.setTerminalContexts(composerDraftTarget, restored.terminalContexts);
          store.setElementContexts(composerDraftTarget, restored.elementContexts);
          store.setPreviewAnnotations(composerDraftTarget, restored.previewAnnotations);
          store.setReviewComments(composerDraftTarget, restored.reviewComments);
          if (liveComposerDraftTargetRef.current === composerDraftTarget) {
            promptRef.current = restored.prompt;
          }
        }
        return;
      }
      if (!hasSendableContent) {
        if (expiredTerminalContextCount > 0) {
          const toastCopy = buildExpiredTerminalContextToastCopy(
            expiredTerminalContextCount,
            "empty",
          );
          toastManager.add(
            stackedThreadToast({
              type: "warning",
              title: toastCopy.title,
              description: toastCopy.description,
            }),
          );
        }
        return;
      }
      if (!activeProject) return;
      if (composerAttachments.length > 0 && !attachmentAuthorityChecked) {
        // The check above did not see these attachments. The clear below would delete
        // anything entered during this wait, so the send goes ahead only if nothing was;
        // otherwise the composer stays as it is for the next Send.
        if (!(await authorizeAttempt())) return;
        if (
          promptRef.current !== promptAtSnapshot ||
          composerAttachmentsRef.current !== attachmentsAtAuthorityCheck
        )
          return;
      }
      if (currentQueueThreadKeyRef.current !== routeThreadKey) return;
      const threadIdForSend = activeThread.id;
      const isFirstMessage = !isServerThread || !threadHasMessages(activeThread);
      const baseBranchForWorktree =
        isFirstMessage && sendEnvMode === "worktree" && !activeThread.worktreePath
          ? activeThreadBranch
          : null;

      // In worktree mode, require an explicit base branch so we don't silently
      // fall back to local execution when branch selection is missing.
      const shouldCreateWorktree =
        isFirstMessage && sendEnvMode === "worktree" && !activeThread.worktreePath;
      if (shouldCreateWorktree && !activeThreadBranch) {
        writeThreadError(errorTarget, "Select a base branch before sending in New worktree mode.");
        return;
      }

      const messageIdForSend = newMessageId();
      sendInFlightRef.current = true;
      if (!enqueue && composerAttachments.length === 0)
        beginLocalDispatch({
          preparingWorktree: Boolean(baseBranchForWorktree),
          threadId: threadIdForSend,
          messageId: messageIdForSend,
        });

      const composerAttachmentsSnapshot = [...composerAttachments];
      const composerTerminalContextsSnapshot = [...sendableComposerTerminalContexts];
      const composerElementContextsSnapshot = [...composerElementContexts];
      const composerPreviewAnnotationsSnapshot = [...composerPreviewAnnotations];
      const composerReviewCommentsSnapshot: ReviewCommentContext[] = [...composerReviewComments];
      const messageTextWithContexts = appendElementContextsToPrompt(
        appendTerminalContextsToPrompt(promptForSend, composerTerminalContextsSnapshot),
        composerElementContextsSnapshot,
      );
      const messageTextWithPreviewAnnotations = composerPreviewAnnotationsSnapshot.reduce(
        (text, annotation) => appendPreviewAnnotationPrompt(text, annotation),
        messageTextWithContexts,
      );
      const messageTextForSend = appendReviewCommentsToPrompt(
        messageTextWithPreviewAnnotations,
        composerReviewCommentsSnapshot,
      );
      const messageCreatedAt = new Date().toISOString();
      const outgoingMessageText = formatOutgoingPrompt({
        provider: ctxSelectedProvider,
        model: ctxSelectedModel,
        models: ctxSelectedProviderModels,
        effort: ctxSelectedPromptEffort,
        text: messageTextForSend || ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
      });
      const uploadController = new AbortController();
      let uploadFileName = composerAttachmentsSnapshot[0]?.name ?? "attachment";
      let outgoingRestored = false;
      const restoreOutgoing = () => {
        if (outgoingRestored) return;
        outgoingRestored = true;
        const store = useComposerDraftStore.getState();
        // A late reply can arrive after the new chat's draft was promoted and finalized;
        // its content then belongs to the thread the draft became (#189).
        const restoreTarget = resolveComposerRestoreTarget(composerDraftTarget);
        const current = store.getComposerDraft(restoreTarget);
        const isCurrent = currentQueueThreadKeyRef.current === routeThreadKey;
        // The live prompt belongs to the draft on screen; merge into it only when that is
        // the draft being restored, or another draft's text would be copied into this one.
        const showsRestoreTarget =
          isCurrent && composerTargetsShareDraft(restoreTarget, liveComposerDraftTargetRef.current);
        const restored = mergeInterruptedComposerContent(
          {
            prompt: showsRestoreTarget ? promptRef.current : (current?.prompt ?? ""),
            attachments: current?.attachments ?? [],
            terminalContexts: current?.terminalContexts ?? [],
            elementContexts: current?.elementContexts ?? [],
            previewAnnotations: current?.previewAnnotations ?? [],
            reviewComments: current?.reviewComments ?? [],
          },
          {
            prompt: promptForSend,
            attachments: composerAttachmentsSnapshot.map((attachment) =>
              current?.attachments.some((existing) => existing.id === attachment.id)
                ? attachment
                : cloneComposerAttachmentForRetry(attachment),
            ),
            terminalContexts: composerTerminalContextsSnapshot,
            elementContexts: composerElementContextsSnapshot,
            previewAnnotations: composerPreviewAnnotationsSnapshot,
            reviewComments: composerReviewCommentsSnapshot,
          },
        );
        store.setPrompt(restoreTarget, restored.prompt);
        store.addAttachments(restoreTarget, restored.attachments);
        store.setTerminalContexts(restoreTarget, restored.terminalContexts);
        store.setElementContexts(restoreTarget, restored.elementContexts);
        store.setPreviewAnnotations(restoreTarget, restored.previewAnnotations);
        store.setReviewComments(restoreTarget, restored.reviewComments);
        if (showsRestoreTarget) {
          const restoredDraft = store.getComposerDraft(restoreTarget);
          promptRef.current = restoredDraft?.prompt ?? restored.prompt;
          composerAttachmentsRef.current = restoredDraft?.attachments ?? [];
          composerTerminalContextsRef.current = restored.terminalContexts;
          composerElementContextsRef.current = restored.elementContexts;
          resetRestoredComposerCursor(composerRef, promptRef.current);
        }
        if (isCurrent) {
          setOptimisticUserMessages((existing) => {
            for (const message of existing)
              if (message.id === messageIdForSend) revokeUserMessagePreviewUrls(message);
            return existing.filter((message) => message.id !== messageIdForSend);
          });
        }
        setAttachmentUploads((existing) => {
          if (!(messageIdForSend in existing)) return existing;
          const next = { ...existing };
          delete next[messageIdForSend];
          return next;
        });
      };
      attachmentSendControllers.current.set(messageIdForSend, {
        threadKey: routeThreadKey,
        controller: uploadController,
        restore: restoreOutgoing,
        phase: "staging",
      });
      const oldAttempt = stagedAttachmentAttempts.get(routeThreadRef);
      const reusable = reusableStagedAttachmentAttempt(
        oldAttempt,
        routeThreadKey,
        composerAttachmentsSnapshot,
        Date.now(),
      );
      if (oldAttempt && !reusable) {
        stagedAttachmentAttempts.delete(routeThreadRef, sendLease);
        void releaseStagedAttachments({ environmentId, input: oldAttempt.attachments });
      }
      const turnAttachmentsPromise = prepareTurnAttachments({
        sources: composerAttachmentsSnapshot,
        stage: async () => {
          if (composerAttachmentsSnapshot.length === 0)
            return AsyncResult.success({ _tag: "inline" } as const);
          const result = await stageAttachments(
            {
              environmentId,
              input: {
                attachments: composerAttachmentsSnapshot,
                ...(reusable ? { reusable } : {}),
                onProgress: (progress) => {
                  uploadFileName = progress.fileName;
                  if (
                    uploadController.signal.aborted ||
                    currentQueueThreadKeyRef.current !== routeThreadKey ||
                    !attachmentSendControllers.current.has(messageIdForSend)
                  )
                    return;
                  setAttachmentUploads((existing) => ({
                    ...existing,
                    [messageIdForSend]: {
                      ...progress,
                      attachmentCount: composerAttachmentsSnapshot.length,
                      threadKey: routeThreadKey,
                    },
                  }));
                },
              },
            },
            { signal: uploadController.signal },
          );
          if (
            result._tag === "Success" &&
            result.value._tag === "staged" &&
            !uploadController.signal.aborted &&
            currentQueueThreadKeyRef.current === routeThreadKey
          ) {
            stagedAttachmentAttempts.set(routeThreadRef, sendLease, {
              threadKey: routeThreadKey,
              createdAt: Date.now(),
              sources: composerAttachmentsSnapshot,
              attachments: result.value.attachments,
            });
          }
          return result;
        },
      });
      const optimisticAttachments = composerAttachmentsSnapshot.map((attachment) =>
        attachment.type === "image"
          ? {
              type: "image" as const,
              id: attachment.id,
              name: attachment.name,
              mimeType: attachment.mimeType,
              sizeBytes: attachment.sizeBytes,
              previewUrl: attachment.previewUrl,
            }
          : {
              type: "file" as const,
              id: attachment.id,
              name: attachment.name,
              mimeType: attachment.mimeType,
              sizeBytes: attachment.sizeBytes,
            },
      );
      if (enqueue) {
        queuedMessageCache.remember(messageIdForSend, { attachments: composerAttachmentsSnapshot });
        isAtEndRef.current = true;
        timelineScrollModeRef.current = "following-end";
        setTimelineFollowsEnd(true);
        void legendListRef.current?.scrollToEnd?.({ animated: false });
      }
      if (!enqueue || composerAttachmentsSnapshot.length > 0) {
        // Sending always returns to the live edge. The new row becomes the
        // anchored end-space target so it lands near the top while the response
        // streams into the reserved space below it.
        isAtEndRef.current = true;
        timelineScrollModeRef.current = "anchoring-new-turn";
        liveFollowUserScrollGenerationRef.current = anchorUserScrollGenerationRef.current;
        pendingTimelineAnchorRef.current = messageIdForSend;
        releasedTimelineAnchorRef.current = null;
        setTimelineFollowsEnd(true);
        activeTimelineAnchorIndexRef.current = null;
        showScrollDebouncer.current.cancel();
        setScrollPillThreadId(null);
        setTimelineAnchor({
          threadKey: scopedThreadKey(scopeThreadRef(activeThread.environmentId, threadIdForSend)),
          messageId: messageIdForSend,
        });
        setOptimisticUserMessages((existing) => [
          ...existing,
          {
            id: messageIdForSend,
            role: "user",
            text: outgoingMessageText,
            ...(optimisticAttachments.length > 0 ? { attachments: optimisticAttachments } : {}),
            turnId: null,
            createdAt: messageCreatedAt,
            updatedAt: messageCreatedAt,
            streaming: false,
          },
        ]);
      }
      writeThreadError(errorTarget, null);
      if (expiredTerminalContextCount > 0) {
        const toastCopy = buildExpiredTerminalContextToastCopy(
          expiredTerminalContextCount,
          "omitted",
        );
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: toastCopy.title,
            description: toastCopy.description,
          }),
        );
      }
      promptRef.current = "";
      clearComposerDraftContent(composerDraftTarget);
      composerRef.current?.resetCursorState();

      let firstComposerAttachment: ComposerAttachment | null = null;
      if (composerAttachmentsSnapshot.length > 0) {
        const firstAttachment = composerAttachmentsSnapshot[0];
        if (firstAttachment) {
          firstComposerAttachment = firstAttachment;
        }
      }
      let titleSeed = trimmed;
      if (!titleSeed) {
        if (firstComposerAttachment) {
          titleSeed = `${firstComposerAttachment.type === "image" ? "Image" : "File"}: ${firstComposerAttachment.name}`;
        } else if (composerTerminalContextsSnapshot.length > 0) {
          titleSeed = formatTerminalContextLabel(composerTerminalContextsSnapshot[0]!);
        } else if (composerElementContextsSnapshot.length > 0) {
          titleSeed = formatElementContextLabel(composerElementContextsSnapshot[0]!);
        } else {
          titleSeed = "New thread";
        }
      }
      const title = truncate(titleSeed);
      const threadCreateModelSelection = ctxSelectedModelSelection;

      let failure: AtomCommandResult<unknown, unknown> | null = null;
      // Auto-title from first message
      if (isFirstMessage && isServerThread) {
        const titleResult = await updateThreadMetadata({
          environmentId,
          input: {
            threadId: threadIdForSend,
            title,
          },
        });
        if (titleResult._tag === "Failure") {
          failure = titleResult;
        }
      }

      let retiredThreadModel: string | null = null;
      if (failure === null && isServerThread) {
        const settingsResult = await persistThreadSettingsForNextTurn({
          threadId: threadIdForSend,
          createdAt: messageCreatedAt,
          ...(ctxSelectedModel ? { modelSelection: ctxSelectedModelSelection } : {}),
          runtimeMode,
          interactionMode,
        });
        if (settingsResult._tag === "Failure") {
          failure = settingsResult;
        } else {
          // #380: the thread stored a model Codex retired, and this send replaced it with
          // Codex's default. The thread now stores that choice, so this shows once.
          retiredThreadModel = ctxSelectedModel
            ? replacedRetiredCodexModel({
                driver: ctxSelectedProvider,
                stored: activeThread?.modelSelection,
                sent: ctxSelectedModelSelection,
                offered: ctxSelectedProviderModels,
              })
            : null;
        }
      }

      // #380 R4: a saved default that names the retired model is cleared when it is used,
      // a new chat's first send included.
      if (failure === null) {
        const announceRetired = (models: ReadonlyArray<string | null>, description: string) =>
          toastManager.add(
            stackedThreadToast({
              type: "warning",
              title: `Codex retired ${[...new Set(models.filter(Boolean))].join(" and ")}`,
              description,
            }),
          );
        const threadNotice = "This thread now uses Codex's default model.";
        // Read now, not from the render: another window may have saved a default meanwhile.
        const savedDefaults = readEnvironmentServerSettings(environmentId).providerSessionDefaults;
        const savedCodexDefault = savedDefaults[ctxSelectedProvider];
        const retiredDefault =
          ctxSelectedProvider === ProviderDriverKind.make("codex")
            ? retiredCodexSessionDefault({
                saved: savedCodexDefault,
                offered: ctxSelectedProviderModels,
              })
            : null;
        if (retiredDefault !== null && savedCodexDefault) {
          // The notice says the default was saved, so it waits for the save; one notice
          // covers the thread too.
          // Owning only this provider's default keeps one another window saved meanwhile; an
          // older server ignores the option and replaces the map, as before.
          void updateEnvironmentSettings(
            {
              providerSessionDefaults: {
                ...savedDefaults,
                [ctxSelectedProvider]: { ...savedCodexDefault, model: CODEX_AUTO_MODEL },
              },
            },
            { ownedProviderSessionDefaults: [ctxSelectedProvider] },
          ).then((result) => {
            if (result._tag !== "Success") {
              if (retiredThreadModel !== null) announceRetired([retiredThreadModel], threadNotice);
              return;
            }
            announceRetired(
              [retiredThreadModel, retiredDefault],
              retiredThreadModel !== null
                ? "This thread and your saved Codex default now use Codex's default model."
                : "Your saved Codex default now uses Codex's default model.",
            );
          });
        } else if (retiredThreadModel !== null) {
          announceRetired([retiredThreadModel], threadNotice);
        }
      }

      const cancelledBeforeAdmission = uploadController.signal.aborted;
      if (failure !== null) uploadController.abort();
      const preparedAttachments = await turnAttachmentsPromise;
      const turnAttachmentsResult = uploadController.signal.aborted
        ? AsyncResult.failure(Cause.interrupt())
        : preparedAttachments;
      const stagingFailed = preparedAttachments._tag === "Failure";
      if (cancelledBeforeAdmission) failure = AsyncResult.failure(Cause.interrupt());
      if (failure === null && turnAttachmentsResult._tag === "Failure") {
        failure = turnAttachmentsResult;
      }

      let turnStartSucceeded = false;
      let turnStartAttempted = false;
      if (failure === null && turnAttachmentsResult._tag === "Success") {
        const bootstrap =
          isLocalDraftThread || baseBranchForWorktree
            ? {
                ...(isLocalDraftThread
                  ? {
                      createThread: {
                        projectId: activeProject.id,
                        title,
                        modelSelection: threadCreateModelSelection,
                        runtimeMode,
                        interactionMode,
                        branch: activeThreadBranch,
                        worktreePath: activeThread.worktreePath,
                        createdAt: activeThread.createdAt,
                      },
                    }
                  : {}),
                ...(baseBranchForWorktree
                  ? {
                      prepareWorktree: {
                        projectCwd: activeProject.workspaceRoot,
                        baseBranch: baseBranchForWorktree,
                        branch: buildTemporaryWorktreeBranchName(randomHex),
                        ...(startFromOrigin ? { startFromOrigin: true } : {}),
                      },
                      runSetupScript: true,
                    }
                  : {}),
              }
            : undefined;
        if (!enqueue)
          beginLocalDispatch({
            preparingWorktree: false,
            threadId: threadIdForSend,
            messageId: messageIdForSend,
          });
        const legacyDraftFallback = fallbackDraftResolution?.fallback ?? null;
        const warningKey = routeThreadKey;
        if (
          isLocalDraftThread &&
          legacyDraftMissingStoredModelSelection &&
          fallbackDraftResolution !== null &&
          legacyDraftFallback &&
          ctxSelectedModelSelection.instanceId ===
            fallbackDraftResolution.modelSelection.instanceId &&
          ctxSelectedModelSelection.model === fallbackDraftResolution.modelSelection.model &&
          !warnedLegacyDraftFallbacksRef.current.has(warningKey)
        ) {
          warnedLegacyDraftFallbacksRef.current.add(warningKey);
          console.warn("Provider session default fallback", legacyDraftFallback);
        }
        turnStartAttempted = true;
        const uploading = attachmentSendControllers.current.get(messageIdForSend);
        if (uploading) uploading.phase = "admitting";
        setAttachmentUploads((existing) => {
          if (!(messageIdForSend in existing)) return existing;
          const next = { ...existing };
          delete next[messageIdForSend];
          return next;
        });
        const admissionKeeper = new AbortController();
        const stagesForAdmission = stagedAttachmentAttempts.get(routeThreadRef)?.attachments ?? [];
        const keeper =
          stagesForAdmission.length > 0
            ? keepStagedAttachmentsAlive(
                { environmentId, input: stagesForAdmission },
                { signal: admissionKeeper.signal },
              )
            : null;
        const inputForAdmission: StartThreadTurnInput = {
          commandId: newCommandId(),
          threadId: threadIdForSend,
          message: {
            messageId: messageIdForSend,
            role: "user",
            text: outgoingMessageText,
            attachments: turnAttachmentsResult.value,
          },
          modelSelection: ctxSelectedModelSelection,
          ...(enqueue ? { queued: true } : {}),
          titleSeed: title,
          runtimeMode,
          interactionMode,
          ...(bootstrap ? { bootstrap } : {}),
          createdAt: messageCreatedAt,
        };
        const admissionInput =
          stagesForAdmission.length > 0 ? structuredClone(inputForAdmission) : inputForAdmission;
        let startResult;
        try {
          startResult = await startThreadTurn({
            environmentId,
            input: attachmentAuthority
              ? { ...admissionInput, attachmentAuthority }
              : admissionInput,
          });
        } finally {
          admissionKeeper.abort();
          if (keeper) await keeper;
        }
        if (startResult._tag === "Failure") {
          failure = startResult;
          const retained = stagedAttachmentAttempts.get(routeThreadRef);
          if (retained && admissionOutcomeIsAmbiguous(startResult.cause))
            stagedAttachmentAttempts.set(routeThreadRef, sendLease, {
              ...retained,
              ambiguousAdmission: { input: admissionInput, restoredDraft: null },
            });
        } else {
          turnStartSucceeded = true;
        }
      }

      attachmentSendControllers.current.delete(messageIdForSend);
      if (currentQueueThreadKeyRef.current === routeThreadKey) {
        setAttachmentUploads((existing) => {
          const next = { ...existing };
          delete next[messageIdForSend];
          return next;
        });
      }
      if (failure !== null) {
        if (enqueue) queuedMessageCache.take(messageIdForSend);
        restoreOutgoing();
        const uncertain = stagedAttachmentAttempts.get(routeThreadRef);
        if (uncertain?.ambiguousAdmission)
          stagedAttachmentAttempts.set(routeThreadRef, sendLease, {
            ...uncertain,
            ambiguousAdmission: {
              ...uncertain.ambiguousAdmission,
              restoredDraft: useComposerDraftStore
                .getState()
                .getComposerDraft(resolveComposerRestoreTarget(composerDraftTarget)),
            },
          });
        if (
          !isAtomCommandInterrupted(failure) &&
          currentQueueThreadKeyRef.current === routeThreadKey
        ) {
          const error = squashAtomCommandFailure(failure);
          const safeCause =
            isUploadError(error) ||
            isUploadClientError(error) ||
            isUploadEnvironmentUnavailableError(error)
              ? error.message.replace(/\.$/u, "")
              : null;
          writeThreadError(
            errorTarget,
            stagingFailed
              ? attachmentUploadFailureCopy(uploadFileName, safeCause)
              : error instanceof Error
                ? error.message
                : "Failed to send message.",
          );
        }
      }
      const retained = stagedAttachmentAttempts.get(routeThreadRef);
      if (turnStartSucceeded) {
        stagedAttachmentAttempts.delete(routeThreadRef, sendLease);
      } else if (
        retained &&
        !retained.ambiguousAdmission &&
        (!turnStartAttempted ||
          uploadController.signal.aborted ||
          currentQueueThreadKeyRef.current !== routeThreadKey)
      ) {
        stagedAttachmentAttempts.delete(routeThreadRef, sendLease);
        void releaseStagedAttachments({ environmentId, input: retained.attachments });
      }
      if (
        enqueue &&
        composerAttachmentsSnapshot.length > 0 &&
        currentQueueThreadKeyRef.current === routeThreadKey
      ) {
        setOptimisticUserMessages((existing) =>
          existing.filter((message) => message.id !== messageIdForSend),
        );
      }
      if (enqueue && turnStartSucceeded) {
        for (const attachment of composerAttachmentsSnapshot) {
          if (attachment.type === "image") revokeBlobPreviewUrl(attachment.previewUrl);
        }
      }
      sendInFlightRef.current = false;
      if (!turnStartSucceeded && !enqueue) {
        resetLocalDispatch();
      }
    } finally {
      sendInFlightRef.current = false;
      attachmentAdmissionOwner.finish(routeThreadRef, sendLease);
    }
  };

  const onInterrupt = async () => {
    if (!activeThread || stoppingQueueRef.current) return;
    // Resolved before the first await: a failure lands on the thread it was for.
    const errorTarget = resolveThreadErrorTarget(activeThread.id);
    const deliveryErrorTarget = resolveThreadErrorTarget(cancellableDeliveryThreadId);
    stoppingQueueRef.current = true;
    try {
      for (const message of queuedMessages) {
        if (message.delivery?.state === "queued") await onCancelQueuedMessage(message.id);
      }

      if (
        compaction === undefined &&
        phase !== "running" &&
        cancellableDeliveryThreadId &&
        cancellableDeliveryMessageId
      ) {
        const result = await resolveTurnDelivery({
          environmentId,
          input: {
            threadId: cancellableDeliveryThreadId,
            messageId: cancellableDeliveryMessageId,
            action: "dismiss",
          },
        });
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          writeThreadError(
            deliveryErrorTarget,
            error instanceof Error ? error.message : "Failed to cancel message delivery.",
          );
        } else {
          resetLocalDispatch();
        }
        return;
      }
      const result = await interruptThreadTurn({
        environmentId,
        input: buildThreadTurnInterruptInput(activeThread),
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        const disposition = readPendingRequestDisposition(error);
        if (disposition === "staleRequestSettled") {
          for (const approval of pendingApprovals) {
            markPendingRequestSettled(
              routeThreadKey,
              approval.requestId,
              pendingUserInputOpeningId(approval),
            );
          }
          for (const input of pendingUserInputs) {
            const openingId = pendingUserInputOpeningId(input);
            markPendingRequestSettled(routeThreadKey, input.requestId, openingId);
            clearPendingUserInputDraft(routeThreadKey, input.requestId, openingId);
          }
          writeThreadError(errorTarget, null);
          resetLocalDispatch();
        } else {
          writeThreadError(
            errorTarget,
            error instanceof Error ? error.message : "Failed to interrupt the current turn.",
          );
        }
      }
    } finally {
      stoppingQueueRef.current = false;
    }
  };

  const onRespondToApproval = useCallback(
    async (requestId: ApprovalRequestId, decision: ProviderApprovalDecision) => {
      if (!activeThreadId) return;
      // The request stays on screen to answer once the environment is back.
      if (refuseWhileEnvironmentUnavailable()) return;
      // Resolved before the first await: a failure lands on the thread it was for.
      const errorTarget = resolveThreadErrorTarget(activeThreadId);
      const draftThreadKey = routeThreadKey;
      const targetApproval =
        pendingApprovals.find((entry) => entry.requestId === requestId) ?? null;

      setRespondingRequestIds((existing) =>
        existing.includes(requestId) ? existing : [...existing, requestId],
      );
      const result =
        decision === "cancel" && activeThread
          ? await interruptThreadTurn({
              environmentId,
              input: buildThreadTurnInterruptInput(activeThread),
            })
          : await respondToThreadApproval({
              environmentId,
              input: {
                threadId: activeThreadId,
                requestId,
                ...(targetApproval?.activityId
                  ? { openingActivityId: targetApproval.activityId }
                  : {}),
                decision,
              },
            });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        const disposition = readPendingRequestDisposition(error);
        if (disposition === "staleRequestSettled") {
          if (decision === "cancel") {
            for (const approval of pendingApprovals) {
              markPendingRequestSettled(
                draftThreadKey,
                approval.requestId,
                pendingUserInputOpeningId(approval),
              );
            }
            for (const input of pendingUserInputs) {
              const openingId = pendingUserInputOpeningId(input);
              markPendingRequestSettled(draftThreadKey, input.requestId, openingId);
              clearPendingUserInputDraft(draftThreadKey, input.requestId, openingId);
            }
            resetLocalDispatch();
          } else if (targetApproval) {
            markPendingRequestSettled(
              draftThreadKey,
              requestId,
              pendingUserInputOpeningId(targetApproval),
            );
          }
          writeThreadError(errorTarget, null);
        } else if (disposition === "responseInFlight") {
          writeThreadError(errorTarget, "Your previous response is still being sent.");
        } else {
          writeThreadError(
            errorTarget,
            error instanceof Error
              ? error.message
              : decision === "cancel"
                ? "Failed to cancel the current turn."
                : "Failed to submit approval decision.",
          );
        }
      }
      setRespondingRequestIds((existing) => existing.filter((id) => id !== requestId));
      return result;
    },
    [
      activeThread,
      activeThreadId,
      environmentId,
      interruptThreadTurn,
      markPendingRequestSettled,
      pendingApprovals,
      pendingUserInputs,
      refuseWhileEnvironmentUnavailable,
      resetLocalDispatch,
      respondToThreadApproval,
      resolveThreadErrorTarget,
      routeThreadKey,
      writeThreadError,
    ],
  );

  const onRespondToUserInput = useCallback(
    async (
      requestId: ApprovalRequestId,
      answers: Record<string, unknown>,
      disposition?: UserInputResponseDisposition,
    ) => {
      if (!activeThreadId) return;
      // Also reached by the option's timed advance: the question and its answers stay put.
      if (refuseWhileEnvironmentUnavailable()) return;
      // Resolved before the first await: a failure lands on the thread it was for.
      const errorTarget = resolveThreadErrorTarget(activeThreadId);
      const draftThreadKey = routeThreadKey;
      const targetUserInput =
        pendingUserInputs.find((entry) => entry.requestId === requestId) ?? null;

      setRespondingUserInputRequestIds((existing) =>
        existing.includes(requestId) ? existing : [...existing, requestId],
      );
      const result = await respondToThreadUserInput({
        environmentId,
        input: {
          threadId: activeThreadId,
          requestId,
          ...(targetUserInput?.activityId ? { openingActivityId: targetUserInput.activityId } : {}),
          answers,
          ...(disposition ? { disposition } : {}),
        },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        const wireDisposition = readPendingRequestDisposition(error);
        const targetOpeningId = targetUserInput
          ? pendingUserInputOpeningId(targetUserInput)
          : undefined;
        if (wireDisposition === "staleRequestSettled") {
          if (targetOpeningId) {
            markPendingRequestSettled(draftThreadKey, requestId, targetOpeningId);
          }
          clearPendingUserInputDraft(draftThreadKey, requestId, targetOpeningId);
          writeThreadError(errorTarget, null);
        } else if (wireDisposition === "responseInFlight") {
          writeThreadError(errorTarget, "Your previous response is still being sent.");
        } else {
          writeThreadError(
            errorTarget,
            error instanceof Error ? error.message : "Failed to submit user input.",
          );
        }
      } else if (result._tag === "Success") {
        clearPendingUserInputDraft(
          draftThreadKey,
          requestId,
          targetUserInput ? pendingUserInputOpeningId(targetUserInput) : undefined,
        );
      }
      setRespondingUserInputRequestIds((existing) => existing.filter((id) => id !== requestId));
      return result;
    },
    [
      activeThreadId,
      environmentId,
      markPendingRequestSettled,
      pendingUserInputs,
      refuseWhileEnvironmentUnavailable,
      respondToThreadUserInput,
      resolveThreadErrorTarget,
      routeThreadKey,
      writeThreadError,
    ],
  );

  const setActivePendingUserInputQuestionIndex = useCallback(
    (nextQuestionIndex: number) => {
      if (!activePendingUserInput || !activePendingStateKey) {
        return;
      }
      setPendingUserInputQuestionIndexByRequestId((existing) => ({
        ...existing,
        [activePendingStateKey]: nextQuestionIndex,
      }));
    },
    [activePendingStateKey, activePendingUserInput],
  );

  const onSelectActivePendingUserInputOption = useCallback(
    (questionId: string, optionLabel: string) => {
      if (!activePendingUserInput || !activePendingOpeningId || !activePendingStateKey) {
        return;
      }
      const activeQuestion = activePendingProgress?.activeQuestion;
      const requestId = activePendingUserInput.requestId;
      const openingId = activePendingOpeningId;
      const stateKey = activePendingStateKey;
      setPendingUserInputQuestionIndexByRequestId((existing) =>
        existing[stateKey] !== undefined
          ? existing
          : { ...existing, [stateKey]: activePendingQuestionIndex },
      );
      setPendingUserInputAnswersByRequestId((existing) => {
        const question =
          (activeQuestion?.id === questionId ? activeQuestion : undefined) ??
          activePendingUserInput.questions.find((entry) => entry.id === questionId);
        if (!question) {
          return existing;
        }
        const baseAnswers =
          existing[stateKey] ??
          loadPendingUserInputDraft(
            routeThreadKey,
            requestId,
            openingId,
            activePendingSecretQuestionIds,
            activePendingQuestionIds,
            {
              allowLegacyFallback: activePendingAllowLegacyFallback,
              openingCreatedAt: activePendingUserInput.createdAt,
            },
          ) ??
          {};
        const nextForRequest = {
          ...baseAnswers,
          [questionId]: togglePendingUserInputOptionSelection(
            question,
            baseAnswers[questionId],
            optionLabel,
          ),
        };
        savePendingUserInputDraft(
          routeThreadKey,
          requestId,
          nextForRequest,
          activePendingSecretQuestionIds,
          openingId,
          activePendingQuestionIds,
        );
        return {
          ...existing,
          [stateKey]: nextForRequest,
        };
      });
    },
    [
      activePendingAllowLegacyFallback,
      activePendingOpeningId,
      activePendingProgress?.activeQuestion,
      activePendingQuestionIds,
      activePendingQuestionIndex,
      activePendingSecretQuestionIds,
      activePendingStateKey,
      activePendingUserInput,
      routeThreadKey,
    ],
  );

  const onChangeActivePendingUserInputCardCustomAnswer = useCallback(
    (questionId: string, value: string) => {
      if (!activePendingUserInput || !activePendingOpeningId || !activePendingStateKey) {
        return;
      }
      const requestId = activePendingUserInput.requestId;
      const openingId = activePendingOpeningId;
      const stateKey = activePendingStateKey;
      setPendingUserInputQuestionIndexByRequestId((existing) =>
        existing[stateKey] !== undefined
          ? existing
          : { ...existing, [stateKey]: activePendingQuestionIndex },
      );
      setPendingUserInputAnswersByRequestId((existing) => {
        const baseAnswers =
          existing[stateKey] ??
          loadPendingUserInputDraft(
            routeThreadKey,
            requestId,
            openingId,
            activePendingSecretQuestionIds,
            activePendingQuestionIds,
            {
              allowLegacyFallback: activePendingAllowLegacyFallback,
              openingCreatedAt: activePendingUserInput.createdAt,
            },
          ) ??
          {};
        const targetPrompt =
          pendingUserInputs.find((item) => item.requestId === requestId) ?? activePendingUserInput;
        const targetQuestion = targetPrompt.questions.find((q) => q.id === questionId);
        const nextForRequest = {
          ...baseAnswers,
          [questionId]: setPendingUserInputCustomAnswer(baseAnswers[questionId], value, {
            multiSelect: targetQuestion?.multiSelect === true,
          }),
        };
        savePendingUserInputDraft(
          routeThreadKey,
          requestId,
          nextForRequest,
          activePendingSecretQuestionIds,
          openingId,
          activePendingQuestionIds,
        );
        return {
          ...existing,
          [stateKey]: nextForRequest,
        };
      });
    },
    [
      activePendingAllowLegacyFallback,
      activePendingOpeningId,
      activePendingQuestionIds,
      activePendingQuestionIndex,
      activePendingSecretQuestionIds,
      activePendingStateKey,
      activePendingUserInput,
      pendingUserInputs,
      routeThreadKey,
    ],
  );

  const onChangeActivePendingUserInputCustomAnswer = useCallback(
    (
      questionId: string,
      value: string,
      _nextCursor: number,
      _expandedCursor: number,
      _cursorAdjacentToMention: boolean,
    ) => {
      onChangeActivePendingUserInputCardCustomAnswer(questionId, value);
    },
    [onChangeActivePendingUserInputCardCustomAnswer],
  );

  const onAdvanceActivePendingUserInput = useCallback(() => {
    if (!activePendingUserInput || !activePendingProgress) {
      return;
    }
    if (activePendingProgress.isLastQuestion) {
      if (activePendingResolvedAnswers) {
        void onRespondToUserInput(
          activePendingUserInput.requestId,
          activePendingResolvedAnswers,
          "answered",
        );
      }
      return;
    }
    setActivePendingUserInputQuestionIndex(activePendingProgress.questionIndex + 1);
  }, [
    activePendingProgress,
    activePendingResolvedAnswers,
    activePendingUserInput,
    onRespondToUserInput,
    setActivePendingUserInputQuestionIndex,
  ]);

  const onSkipAndSubmitActivePendingUserInput = useCallback(() => {
    if (!activePendingUserInput) {
      return;
    }
    const submission = buildPartialPendingUserInputSubmission(
      activePendingUserInput.questions,
      activePendingDraftAnswers,
      "skip",
    );
    void onRespondToUserInput(
      activePendingUserInput.requestId,
      submission.answers,
      submission.disposition,
    );
  }, [activePendingDraftAnswers, activePendingUserInput, onRespondToUserInput]);

  const onStopTurnForPendingUserInput = useCallback(async () => {
    if (!activeThread || !activeThreadId) return;
    if (refuseWhileEnvironmentUnavailable()) return;
    const errorTarget = resolveThreadErrorTarget(activeThreadId);
    const draftThreadKey = routeThreadKey;
    const result = await interruptThreadTurn({
      environmentId,
      input: buildThreadTurnInterruptInput(activeThread),
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      const disposition = readPendingRequestDisposition(error);
      if (disposition === "staleRequestSettled") {
        for (const approval of pendingApprovals) {
          markPendingRequestSettled(
            draftThreadKey,
            approval.requestId,
            pendingUserInputOpeningId(approval),
          );
        }
        for (const input of pendingUserInputs) {
          const openingId = pendingUserInputOpeningId(input);
          markPendingRequestSettled(draftThreadKey, input.requestId, openingId);
          clearPendingUserInputDraft(draftThreadKey, input.requestId, openingId);
        }
        writeThreadError(errorTarget, null);
        resetLocalDispatch();
      } else {
        writeThreadError(
          errorTarget,
          error instanceof Error ? error.message : "Failed to interrupt the current turn.",
        );
      }
    }
  }, [
    activeThread,
    activeThreadId,
    environmentId,
    interruptThreadTurn,
    markPendingRequestSettled,
    pendingApprovals,
    pendingUserInputs,
    refuseWhileEnvironmentUnavailable,
    resetLocalDispatch,
    resolveThreadErrorTarget,
    routeThreadKey,
    writeThreadError,
  ]);

  const onCancelActivePendingUserInput = useCallback(() => {
    if (!activePendingUserInput) {
      return;
    }
    if (activePendingUserInputCanCancel) {
      void onRespondToUserInput(activePendingUserInput.requestId, {}, "cancelled");
      return;
    }
    if (activePendingUserInputCanSkipAll) {
      void onRespondToUserInput(activePendingUserInput.requestId, {}, "skipped");
      return;
    }
    if (!activePendingStateKey) {
      return;
    }
    setPendingUserInputCollapsedByRequestId((existing) => ({
      ...existing,
      [activePendingStateKey]: true,
    }));
  }, [
    activePendingStateKey,
    activePendingUserInput,
    activePendingUserInputCanCancel,
    activePendingUserInputCanSkipAll,
    onRespondToUserInput,
  ]);

  const onToggleActivePendingUserInputCollapsed = useCallback(() => {
    if (!activePendingUserInput || !activePendingStateKey) {
      return;
    }
    setPendingUserInputCollapsedByRequestId((existing) => ({
      ...existing,
      [activePendingStateKey]: !existing[activePendingStateKey],
    }));
  }, [activePendingStateKey, activePendingUserInput]);

  const onPreviousActivePendingUserInputQuestion = useCallback(() => {
    if (!activePendingProgress) {
      return;
    }
    setActivePendingUserInputQuestionIndex(Math.max(activePendingProgress.questionIndex - 1, 0));
  }, [activePendingProgress, setActivePendingUserInputQuestionIndex]);

  const onSubmitPlanFollowUp = useCallback(
    async ({
      text,
      interactionMode: nextInteractionMode,
    }: {
      text: string;
      interactionMode: "default" | "plan";
    }): Promise<boolean> => {
      if (
        !activeThread ||
        !isServerThread ||
        isSendBusy ||
        isConnecting ||
        sendInFlightRef.current
      ) {
        return false;
      }

      const trimmed = text.trim();
      if (!trimmed) {
        return false;
      }

      const sendCtx = composerRef.current?.getSendContext();
      if (!sendCtx) {
        return false;
      }
      const {
        selectedProvider: ctxSelectedProvider,
        selectedModel: ctxSelectedModel,
        selectedProviderModels: ctxSelectedProviderModels,
        selectedPromptEffort: ctxSelectedPromptEffort,
        selectedModelSelection: ctxSelectedModelSelection,
      } = sendCtx;

      const threadIdForSend = activeThread.id;
      // Resolved before the first await: a failure lands on the thread it was for.
      const errorTarget = resolveThreadErrorTarget(threadIdForSend);
      // Implement switches the draft to default mode before its turn starts; a follow-up that
      // does not start puts the mode back, so the plan's Implement and Refine are offered again.
      const interactionModeBeforeFollowUp = interactionMode;
      const messageIdForSend = newMessageId();
      const messageCreatedAt = new Date().toISOString();
      const outgoingMessageText = formatOutgoingPrompt({
        provider: ctxSelectedProvider,
        model: ctxSelectedModel,
        models: ctxSelectedProviderModels,
        effort: ctxSelectedPromptEffort,
        text: trimmed,
      });

      sendInFlightRef.current = true;
      beginLocalDispatch({
        preparingWorktree: false,
        threadId: threadIdForSend,
        messageId: messageIdForSend,
      });
      writeThreadError(errorTarget, null);

      // Position this sent row once LegendList has measured the anchored tail.
      isAtEndRef.current = true;
      timelineScrollModeRef.current = "anchoring-new-turn";
      liveFollowUserScrollGenerationRef.current = anchorUserScrollGenerationRef.current;
      pendingTimelineAnchorRef.current = messageIdForSend;
      releasedTimelineAnchorRef.current = null;
      setTimelineFollowsEnd(true);
      activeTimelineAnchorIndexRef.current = null;
      showScrollDebouncer.current.cancel();
      setScrollPillThreadId(null);
      setTimelineAnchor({
        threadKey: scopedThreadKey(scopeThreadRef(activeThread.environmentId, threadIdForSend)),
        messageId: messageIdForSend,
      });

      setOptimisticUserMessages((existing) => [
        ...existing,
        {
          id: messageIdForSend,
          role: "user",
          text: outgoingMessageText,
          turnId: null,
          createdAt: messageCreatedAt,
          updatedAt: messageCreatedAt,
          streaming: false,
        },
      ]);

      const settingsResult = await persistThreadSettingsForNextTurn({
        threadId: threadIdForSend,
        createdAt: messageCreatedAt,
        modelSelection: ctxSelectedModelSelection,
        runtimeMode,
        interactionMode: nextInteractionMode,
      });
      let failure: AtomCommandResult<unknown, unknown> | null =
        settingsResult._tag === "Failure" ? settingsResult : null;

      if (failure === null) {
        // Keep the mode toggle and plan-follow-up banner in sync immediately
        // while the same-thread implementation turn is starting.
        setComposerDraftInteractionMode(
          scopeThreadRef(activeThread.environmentId, threadIdForSend),
          nextInteractionMode,
        );

        const startResult = await startThreadTurn({
          environmentId,
          input: {
            threadId: threadIdForSend,
            message: {
              messageId: messageIdForSend,
              role: "user",
              text: outgoingMessageText,
              attachments: [],
            },
            modelSelection: ctxSelectedModelSelection,
            titleSeed: activeThread.title,
            runtimeMode,
            interactionMode: nextInteractionMode,
            ...(nextInteractionMode === "default" && activeProposedPlan
              ? {
                  sourceProposedPlan: {
                    threadId: activeThread.id,
                    planId: activeProposedPlan.id,
                  },
                }
              : {}),
            createdAt: messageCreatedAt,
          },
        });
        failure = startResult._tag === "Failure" ? startResult : null;
      }

      if (failure === null) {
        // Optimistically open the plan sidebar when implementing (not refining).
        // "default" mode here means the agent is executing the plan, which produces
        // step-tracking activities that the sidebar will display.
        if (nextInteractionMode === "default" && autoOpenPlanSidebar) {
          planSidebarDismissedForTurnRef.current = null;
          if (activeThreadRef) {
            useRightPanelStore.getState().open(activeThreadRef, "plan");
          }
        }
        sendInFlightRef.current = false;
        return true;
      }

      setOptimisticUserMessages((existing) =>
        existing.filter((message) => message.id !== messageIdForSend),
      );
      if (nextInteractionMode !== interactionModeBeforeFollowUp) {
        setComposerDraftInteractionMode(
          scopeThreadRef(activeThread.environmentId, threadIdForSend),
          interactionModeBeforeFollowUp,
        );
      }
      if (!isAtomCommandInterrupted(failure)) {
        const error = squashAtomCommandFailure(failure);
        writeThreadError(
          errorTarget,
          error instanceof Error ? error.message : "Failed to send plan follow-up.",
        );
      }
      sendInFlightRef.current = false;
      resetLocalDispatch();
      return false;
    },
    [
      activeThread,
      activeThreadRef,
      activeProposedPlan,
      beginLocalDispatch,
      interactionMode,
      isConnecting,
      isSendBusy,
      isServerThread,
      persistThreadSettingsForNextTurn,
      resetLocalDispatch,
      runtimeMode,
      setComposerDraftInteractionMode,
      resolveThreadErrorTarget,
      writeThreadError,
      startThreadTurn,
      autoOpenPlanSidebar,
      environmentId,
      composerRef,
    ],
  );

  // The context-limit error's recovery. A provider the server can compact gets `thread.compact`,
  // which compacts the conversation the next message continues and shows its step. Otherwise
  // (an older server, or a provider without the capability) it sends the provider's compaction
  // command to the same session as an ordinary message, delivered, queued and confirmed like any
  // other. Neither resends the failed message; the user does that once the compaction finishes.
  const onCompactConversation = useLatestHandler(async () => {
    if (!activeThread || !isServerThread || isSendBusy || isConnecting || sendInFlightRef.current) {
      return;
    }
    // Resolved before the first await: a failure lands on the thread it was for.
    const errorTarget = resolveThreadErrorTarget(activeThread.id);
    if (supportsCompaction) {
      const threadIdForCompaction = activeThread.id;
      writeThreadError(errorTarget, null);
      const result = await compactThread({
        environmentId,
        input: { threadId: threadIdForCompaction },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        writeThreadError(
          errorTarget,
          error instanceof Error ? error.message : "BiBCode could not compact the conversation.",
        );
      }
      return;
    }
    const sendCtx = composerRef.current?.getSendContext();
    if (!sendCtx) {
      return;
    }
    const threadIdForSend = activeThread.id;
    const messageIdForSend = newMessageId();
    const messageCreatedAt = new Date().toISOString();
    sendInFlightRef.current = true;
    beginLocalDispatch({
      preparingWorktree: false,
      threadId: threadIdForSend,
      messageId: messageIdForSend,
    });
    writeThreadError(errorTarget, null);
    setOptimisticUserMessages((existing) => [
      ...existing,
      {
        id: messageIdForSend,
        role: "user",
        text: COMPACT_CONVERSATION_COMMAND,
        turnId: null,
        createdAt: messageCreatedAt,
        updatedAt: messageCreatedAt,
        streaming: false,
      },
    ]);
    const startResult = await startThreadTurn({
      environmentId,
      input: {
        threadId: threadIdForSend,
        message: {
          messageId: messageIdForSend,
          role: "user",
          text: COMPACT_CONVERSATION_COMMAND,
          attachments: [],
        },
        modelSelection: sendCtx.selectedModelSelection,
        titleSeed: activeThread.title,
        runtimeMode,
        interactionMode,
        createdAt: messageCreatedAt,
      },
    });
    sendInFlightRef.current = false;
    if (startResult._tag !== "Failure") {
      return;
    }
    setOptimisticUserMessages((existing) =>
      existing.filter((message) => message.id !== messageIdForSend),
    );
    if (!isAtomCommandInterrupted(startResult)) {
      const error = squashAtomCommandFailure(startResult);
      writeThreadError(
        errorTarget,
        error instanceof Error ? error.message : "BiBCode could not send /compact.",
      );
    }
    resetLocalDispatch();
  });
  const threadErrorCompact =
    threadError === null || !isServerThread
      ? null
      : threadErrorCompactAction({
          isBiBCodeAction: localServerError !== null,
          errorClass: serverThread?.session?.lastErrorClass ?? null,
          busy: phase === "running" || isSendBusy || isConnecting,
          providerDriver: providerBinding.driver,
          supportsCompaction: providerBinding.status?.supportsCompaction,
          compaction: serverThread?.compaction,
        });
  // `threadErrorCompact` is a fresh object each render; its presence and reason are the inputs.
  const offersCompact = threadErrorCompact !== null;
  const compactDisabledReason = threadErrorCompact?.disabledReason ?? null;
  const threadErrorActionValue = useMemo<ThreadErrorAction | null>(
    () =>
      offersCompact
        ? {
            label: "Compact conversation",
            onClick: () => void onCompactConversation(),
            disabledReason: compactDisabledReason,
          }
        : null,
    [offersCompact, compactDisabledReason, onCompactConversation],
  );

  const onImplementPlanInNewThread = useCallback(async () => {
    if (
      !activeThread ||
      !activeProject ||
      !activeProposedPlan ||
      !isServerThread ||
      isSendBusy ||
      isConnecting ||
      activeEnvironmentUnavailable ||
      workspaceUnavailable !== null ||
      sendInFlightRef.current
    ) {
      return;
    }

    const sendCtx = composerRef.current?.getSendContext();
    if (!sendCtx) {
      return;
    }
    const {
      selectedProvider: ctxSelectedProvider,
      selectedModel: ctxSelectedModel,
      selectedProviderModels: ctxSelectedProviderModels,
      selectedPromptEffort: ctxSelectedPromptEffort,
      selectedModelSelection: ctxSelectedModelSelection,
    } = sendCtx;

    const createdAt = new Date().toISOString();
    const nextThreadId = newThreadId();
    const nextMessageId = newMessageId();
    const planMarkdown = activeProposedPlan.planMarkdown;
    const implementationPrompt = buildPlanImplementationPrompt(planMarkdown);
    const outgoingImplementationPrompt = formatOutgoingPrompt({
      provider: ctxSelectedProvider,
      model: ctxSelectedModel,
      models: ctxSelectedProviderModels,
      effort: ctxSelectedPromptEffort,
      text: implementationPrompt,
    });
    const nextThreadTitle = truncate(buildPlanImplementationThreadTitle(planMarkdown));
    const nextThreadModelSelection: ModelSelection = ctxSelectedModelSelection;

    sendInFlightRef.current = true;
    beginLocalDispatch({
      preparingWorktree: false,
      threadId: nextThreadId,
      messageId: nextMessageId,
    });
    const finish = () => {
      sendInFlightRef.current = false;
      resetLocalDispatch();
    };

    const createResult = await createPanelThread({
      environmentId,
      input: {
        commandId: newCommandId(),
        hostThreadId: activeThread.id,
        threadId: nextThreadId,
        title: nextThreadTitle,
        threadDefaults: {
          modelSelection: nextThreadModelSelection,
          runtimeMode,
          interactionMode: "default",
        },
      },
    });
    let failure: AtomCommandResult<unknown, unknown> | null =
      createResult._tag === "Failure" ? createResult : null;

    if (failure === null) {
      const startResult = await startThreadTurn({
        environmentId,
        input: {
          threadId: nextThreadId,
          message: {
            messageId: nextMessageId,
            role: "user",
            text: outgoingImplementationPrompt,
            attachments: [],
          },
          modelSelection: ctxSelectedModelSelection,
          titleSeed: nextThreadTitle,
          runtimeMode,
          interactionMode: "default",
          sourceProposedPlan: {
            threadId: activeThread.id,
            planId: activeProposedPlan.id,
          },
          createdAt,
        },
      });
      failure = startResult._tag === "Failure" ? startResult : null;
    }

    if (failure === null) {
      const startedResult = await settlePromise(() =>
        waitForStartedServerThread(scopeThreadRef(activeThread.environmentId, nextThreadId)),
      );
      failure = startedResult._tag === "Failure" ? startedResult : null;
    }

    if (failure === null) {
      // Signal that the plan sidebar should open on the new thread when enabled.
      planSidebarOpenOnNextThreadRef.current = autoOpenPlanSidebar;
      const navigateResult = await settlePromise(() =>
        navigate({
          to: "/$environmentId/$threadId",
          params: {
            environmentId: activeThread.environmentId,
            threadId: nextThreadId,
          },
        }),
      );
      failure = navigateResult._tag === "Failure" ? navigateResult : null;
    }

    if (failure !== null) {
      const cleanupResult = await deleteThread({
        environmentId,
        input: {
          threadId: nextThreadId,
        },
      });
      if (cleanupResult._tag === "Failure" && !isAtomCommandInterrupted(cleanupResult)) {
        console.warn(
          "Failed to clean up implementation thread after start failure.",
          squashAtomCommandFailure(cleanupResult),
        );
      }
      if (!isAtomCommandInterrupted(failure)) {
        const error = squashAtomCommandFailure(failure);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not start implementation thread",
            description:
              error instanceof Error
                ? error.message
                : "An error occurred while creating the new thread.",
          }),
        );
      }
    }
    finish();
  }, [
    activeProject,
    activeProposedPlan,
    activeThread,
    beginLocalDispatch,
    activeEnvironmentUnavailable,
    workspaceUnavailable,
    createPanelThread,
    deleteThread,
    isConnecting,
    isSendBusy,
    isServerThread,
    navigate,
    resetLocalDispatch,
    runtimeMode,
    startThreadTurn,
    autoOpenPlanSidebar,
    environmentId,
    composerRef,
  ]);

  const getModelDisabledReason = useCallback(
    (instanceId: ProviderInstanceId, model: string): string | null => {
      if (!activeThread) {
        return null;
      }
      const reason = getStartedThreadModelChangeBlockReason({
        providers: providerStatuses,
        hasStartedSession: activeThread.session !== null,
        currentModelSelection: activeThread.modelSelection,
        currentProviderInstanceId: activeThread.session?.providerInstanceId ?? null,
        nextModelSelection: { instanceId, model },
      });
      return reason ? `${reason.description} Start a new thread to use this model.` : null;
    },
    [activeThread, providerStatuses],
  );

  const onProviderModelSelect = useCallback(
    (instanceId: ProviderInstanceId, model: string) => {
      if (!activeThread) return;
      if (providerBinding.conflict !== null) {
        scheduleComposerFocus();
        return;
      }
      if (lockedProviderInstanceId && instanceId !== lockedProviderInstanceId) {
        scheduleComposerFocus();
        return;
      }
      // Look up the configured instance so model normalization and custom
      // model lookup stay scoped to that exact instance. Unknown instance ids
      // are rejected by returning early; the server remains authoritative too.
      const entry = providerStatuses.find((snapshot) => snapshot.instanceId === instanceId);
      const resolvedDriverKind = entry?.driver ?? null;
      if (
        lockedProvider !== null &&
        resolvedDriverKind !== null &&
        resolvedDriverKind !== lockedProvider
      ) {
        scheduleComposerFocus();
        return;
      }
      if (lockedProvider !== null && activeThread.session?.providerInstanceId) {
        const currentEntry = providerStatuses.find(
          (snapshot) => snapshot.instanceId === activeThread.session?.providerInstanceId,
        );
        if (
          currentEntry?.continuation?.groupKey &&
          entry?.continuation?.groupKey &&
          currentEntry.continuation.groupKey !== entry.continuation.groupKey
        ) {
          scheduleComposerFocus();
          return;
        }
      }
      const resolvedModel = resolveAppModelSelectionForInstance(
        instanceId,
        settings,
        providerStatuses,
        model,
      );
      if (!resolvedModel) {
        scheduleComposerFocus();
        return;
      }
      const nextModelSelection: ModelSelection = {
        instanceId,
        model: resolvedModel,
      };
      const modelChangeBlockReason = getStartedThreadModelChangeBlockReason({
        providers: providerStatuses,
        hasStartedSession: activeThread.session !== null,
        currentModelSelection: activeThread.modelSelection,
        currentProviderInstanceId: activeThread.session?.providerInstanceId ?? null,
        nextModelSelection,
      });
      if (modelChangeBlockReason) {
        toastManager.add({
          type: "warning",
          title: modelChangeBlockReason.title,
          description: modelChangeBlockReason.description,
        });
        scheduleComposerFocus();
        return;
      }
      setComposerDraftModelSelection(
        scopeThreadRef(activeThread.environmentId, activeThread.id),
        nextModelSelection,
      );
      setStickyComposerModelSelection(nextModelSelection);
      scheduleComposerFocus();
    },
    [
      activeThread,
      lockedProvider,
      lockedProviderInstanceId,
      scheduleComposerFocus,
      setComposerDraftModelSelection,
      setStickyComposerModelSelection,
      providerStatuses,
      providerBinding.conflict,
      settings,
    ],
  );
  const onExpandTimelineImage = useCallback((preview: ExpandedImagePreview) => {
    setExpandedImage(preview);
  }, []);
  const onOpenTurnDiff = useCallback(
    (turnId: TurnId, filePath?: string) => {
      if (!isServerThread || !activeThreadRef) return;
      useDiffPanelStore.getState().selectTurn(activeThreadRef, turnId, filePath);
      // A chat panel renders no right panel: its host's shows this thread's diff.
      useRightPanelStore
        .getState()
        .openDiff(activityPaneHostRef ?? activeThreadRef, activeThreadRef.threadId);
      onDiffPanelOpen?.();
    },
    [activeThreadRef, activityPaneHostRef, isServerThread, onDiffPanelOpen],
  );
  // Both the Map and the revert handler are read from refs at call-time so
  // the callback reference is fully stable and never busts context identity.
  const revertTurnCountRef = useRef(revertTurnCountByUserMessageId);
  const onRevertToTurnCountRef = useRef(onRevertToTurnCount);
  useLayoutEffect(() => {
    revertTurnCountRef.current = revertTurnCountByUserMessageId;
    onRevertToTurnCountRef.current = onRevertToTurnCount;
  }, [onRevertToTurnCount, revertTurnCountByUserMessageId]);
  const onRevertUserMessage = useCallback((messageId: MessageId) => {
    const targetTurnCount = revertTurnCountRef.current.get(messageId);
    if (typeof targetTurnCount !== "number") {
      return;
    }
    void onRevertToTurnCountRef.current(targetTurnCount);
  }, []);

  // Empty state: no active thread
  if (!activeThread) {
    return isPanel ? <ChatPanelOpeningState /> : <NoActiveThreadState />;
  }

  const panelToggleControls = (
    <PanelLayoutControls
      rightPanelAvailable={activeProject !== null}
      rightPanelOpen={effectiveRightPanelOpen}
      rightPanelShortcutLabel={shortcutLabelForCommand(keybindings, "rightPanel.toggle")}
      onToggleRightPanel={toggleRightPanel}
    />
  );
  const panelLayoutControls = (
    <div className="workspace-titlebar-controls z-50 gap-1 [-webkit-app-region:no-drag]">
      {effectiveRightPanelOpen && !shouldUsePlanSidebarSheet ? (
        <RightPanelMaximizeControl
          maximized={rightPanelMaximized}
          onToggle={toggleRightPanelMaximized}
        />
      ) : null}
      {panelToggleControls}
    </div>
  );
  const rightPanelContent = activeThreadRef ? (
    activeRightPanelSurface?.kind === "preview" ? (
      <Suspense fallback={null}>
        <PreviewPanel
          mode="embedded"
          threadRef={activeThreadRef}
          tabId={activeRightPanelSurface.resourceId}
          configuredUrls={configuredPreviewUrls}
          visible
        />
      </Suspense>
    ) : activeRightPanelSurface?.kind === "terminal" ? (
      <TerminalSendToAgentContext.Provider value={terminalSendServices}>
        <PersistentThreadTerminalPanel
          threadRef={activeThreadRef}
          surface={activeRightPanelSurface}
          launchContext={null}
          focusRequestId={terminalFocusRequestId}
          keybindings={keybindings}
          onAddTerminalContext={addTerminalContextToDraft}
          onSplitTerminal={splitPanelTerminal}
          onSplitTerminalVertical={splitPanelTerminalVertical}
          onNewTerminal={addTerminalSurface}
          onActiveTerminalChange={activatePanelTerminal}
          onCloseTerminal={closePanelTerminal}
          splitShortcutLabel={splitTerminalShortcutLabel ?? undefined}
          splitVerticalShortcutLabel={splitTerminalVerticalShortcutLabel ?? undefined}
          newShortcutLabel={newTerminalShortcutLabel ?? undefined}
          closeShortcutLabel={closeTerminalShortcutLabel ?? undefined}
          workspaceUnavailable={workspaceUnavailable}
        />
      </TerminalSendToAgentContext.Provider>
    ) : activeRightPanelSurface?.kind === "diff" ? (
      diffSurfaceThreadRef !== null && diffSurfaceThread === null ? (
        <PanelDiffPendingState
          failed={diffSurfaceFailed}
          onShowOwnDiff={() => useRightPanelStore.getState().open(activeThreadRef, "diff")}
        />
      ) : (
        <Suspense fallback={null}>
          <DiffPanel
            mode="embedded"
            composerDraftTarget={diffSurfaceThreadRef ?? composerDraftTarget}
            thread={diffSurfaceThread ?? activeThread}
            workspaceUnavailable={workspaceUnavailable}
          />
        </Suspense>
      )
    ) : activeRightPanelSurface?.kind === "sourceControl" ? (
      <Suspense fallback={null}>
        <SourceControlPanel
          key={scopedThreadKey(activeThreadRef)}
          mode="embedded"
          threadRef={activeThreadRef}
          gitCwd={gitCwd}
          projectRef={activeProjectRef}
          workspaceUnavailable={workspaceUnavailable}
          codeReview={sourceControlCodeReview}
        />
      </Suspense>
    ) : activeRightPanelSurface?.kind === "device" ? (
      <Suspense fallback={null}>
        {/* A chat panel's devices are its host's, so the pane works for the root thread. */}
        <DevicePanel
          threadRef={activeThreadRef}
          rootThreadId={activeThread?.hostThreadId ?? activeThreadRef.threadId}
        />
      </Suspense>
    ) : activeRightPanelSurface?.kind === "gitManager" && activeProjectRef ? (
      <Suspense fallback={null}>
        <GitManagerPanel
          projectRef={activeProjectRef}
          reviewLauncher={gitManagerReviewLauncher}
          openCheckoutFileDisabledReason={gitManagerOpenCheckoutFileDisabledReason}
          onOpenCheckoutFile={openGitManagerCheckoutFile}
          onOpenProject={(targetProjectRef) => {
            void navigate({
              to: "/project/$environmentId/$projectId/git",
              params: {
                environmentId: targetProjectRef.environmentId,
                projectId: targetProjectRef.projectId,
              },
            });
          }}
          onOpenPullRequest={openEmbeddedGitManagerPullRequest}
          onOpenPullRequestsSurface={(targetProjectRef) => {
            void navigate({
              to: "/project/$environmentId/$projectId/pull-requests",
              params: {
                environmentId: targetProjectRef.environmentId,
                projectId: targetProjectRef.projectId,
              },
            });
          }}
          onOpenThread={(targetThreadRef) => {
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(targetThreadRef),
            });
          }}
        />
      </Suspense>
    ) : activeRightPanelSurface?.kind === "pipelines" && activeProjectRef ? (
      <Suspense fallback={null}>
        <PipelinesPanel
          projectRef={activeProjectRef}
          mode="embedded"
          embeddedState={embeddedPipelineState}
          onEmbeddedStateChange={handleEmbeddedPipelineStateChange}
          onOpenMergeRequest={openEmbeddedMergeRequest}
        />
      </Suspense>
    ) : activeRightPanelSurface?.kind === "pullRequest" ? (
      <Suspense fallback={null}>
        <PullRequestPanelSurface
          key={`${scopedThreadKey(activeThreadRef)}:${activeRightPanelSurface.id}`}
          threadRef={activeThreadRef}
          projectRef={activeProjectRef}
          gitCwd={gitCwd}
          workspaceUnavailable={workspaceUnavailable}
          surface={activeRightPanelSurface}
        />
      </Suspense>
    ) : activeRightPanelSurface?.kind === "plan" ? (
      <PlanSidebar
        activePlan={activePlan}
        activeProposedPlan={sidebarProposedPlan}
        label={planSidebarLabel}
        environmentId={environmentId}
        threadRef={activeThreadRef}
        markdownCwd={gitCwd ?? undefined}
        workspaceRoot={activeWorkspaceRoot}
        timestampFormat={timestampFormat}
        mode="embedded"
      />
    ) : (activeRightPanelSurface?.kind === "files" || activeRightPanelSurface?.kind === "file") &&
      activeProject &&
      activeWorkspaceRoot ? (
      <Suspense fallback={null}>
        <FilePreviewPanel
          key={filePreviewViewKey}
          environmentId={activeProject.environmentId}
          cwd={activeWorkspaceRoot}
          projectName={activeProject.title}
          threadRef={activeThreadRef}
          composerDraftTarget={composerDraftTarget}
          keybindings={keybindings}
          availableEditors={availableEditors}
          relativePath={
            activeRightPanelSurface.kind === "file" ? activeRightPanelSurface.relativePath : null
          }
          revealLine={activeFileSurface?.revealLine ?? null}
          revealRequestId={activeFileSurface?.revealRequestId ?? 0}
          onOpenFile={openFileSurface}
          onPendingChange={handleFilePendingChange}
          onConflictChange={handleFileConflictChange}
          editingSessions={fileEditingSessions}
          workspaceUnavailable={workspaceUnavailable}
          diskCheckSignal={fileDiskCheckSignal}
        />
      </Suspense>
    ) : null
  ) : null;

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background">
      {activeThreadRef && activeProject && activeWorkspaceRoot ? (
        <ProjectFilesPreloader
          environmentId={activeProject.environmentId}
          cwd={activeWorkspaceRoot}
        />
      ) : null}
      {!isPanel && activeThreadRef ? (
        <DesktopPreviewTabHosts
          threadRef={activeThreadRef}
          surfaces={rightPanelState.surfaces}
          sessions={activePreviewState.sessions}
          activeSurfaceId={
            effectiveRightPanelOpen ? (rightPanelState.activeSurfaceId ?? null) : null
          }
        />
      ) : null}
      {!isPanel ? panelLayoutControls : null}
      <div
        className={cn(
          "flex min-h-0 min-w-0 flex-col overflow-x-hidden",
          rightPanelMaximized ? "w-0 flex-none" : "flex-1",
        )}
        data-chat-column-maximized-away={rightPanelMaximized ? "true" : "false"}
      >
        {(() => {
          const focusedGroupEdges = findCenterPanelGroupEdges(
            centerPanelState.layout,
            centerPanelState.focusedGroupId,
          );
          const reserveCenterTitlebarControls =
            !effectiveRightPanelOpen && focusedGroupEdges?.top === true && focusedGroupEdges.right;
          const hostChatSurfaceBody = (
            <>
              <ProviderStatusBanner status={activeProviderStatus} />
              <ThreadErrorBanner
                error={threadError}
                attribution={threadErrorAttributionText}
                action={threadErrorActionValue}
                diagnosticsEnvironmentId={environmentId}
                onDismiss={() => setThreadError(activeThread.id, null)}
              />
              <div className="flex min-h-0 min-w-0 flex-1">
                {/* Chat column */}
                <div
                  ref={setChatSurfaceElement}
                  className="relative flex min-h-0 min-w-0 flex-1 flex-col"
                  data-chat-surface=""
                >
                  {/* Messages Wrapper */}
                  <div
                    data-chat-timeline-viewport
                    className="relative flex min-h-0 flex-1 flex-col"
                    style={{ clipPath: `inset(0 0 ${composerOverlayHeight}px 0)` }}
                  >
                    {/* Messages — LegendList handles virtualization and scrolling internally */}
                    <MessagesTimeline
                      // Scoped, so the same thread id in another environment starts over,
                      // find state included.
                      key={routeThreadKey}
                      isWorking={isWorking}
                      activeTurnInProgress={isWorking || !latestTurnSettled}
                      activeTurnStartedAt={activeWorkStartedAt}
                      listRef={legendListRef}
                      onListMount={onTimelineListMount}
                      followsEnd={timelineFollowsEnd}
                      nativeScrollPending={timelineNativeScrollPending}
                      timelineEntries={timelineEntries}
                      queuedMessages={queuedMessages}
                      queuedStatuses={queuedStatuses}
                      onSteerQueuedMessage={onSteerQueuedMessage}
                      onSendNowQueuedMessage={onSendNowQueuedMessage}
                      onCancelQueuedMessage={onCancelQueuedMessage}
                      resolvingQueuedMessageId={resolvingQueuedMessageId}
                      queuedMessageErrors={queuedMessageErrors}
                      attachmentUploads={activeAttachmentUploads}
                      onCancelAttachmentUpload={onCancelAttachmentUpload}
                      latestTurn={activeLatestTurn}
                      runningTurnId={
                        activeThread.session?.status === "running"
                          ? activeThread.session.activeTurnId
                          : null
                      }
                      turnDiffSummaryByAssistantMessageId={turnDiffSummaryByAssistantMessageId}
                      activeThreadEnvironmentId={activeThread.environmentId}
                      routeThreadKey={routeThreadKey}
                      routeThreadRef={routeThreadRef}
                      onOpenTurnDiff={onOpenTurnDiff}
                      revertTurnCountByUserMessageId={revertTurnCountByUserMessageId}
                      onRevertUserMessage={onRevertUserMessage}
                      onResolveTurnDelivery={onResolveTurnDelivery}
                      resolvingTurnDeliveryMessageId={resolvingTurnDeliveryMessageId}
                      blockingDelivery={blockingDelivery}
                      compactionFailedMessageId={compactionFailedMessageId}
                      instanceLabels={instanceLabels}
                      isRevertingCheckpoint={isRevertingCheckpoint}
                      onImageExpand={onExpandTimelineImage}
                      markdownCwd={gitCwd ?? undefined}
                      resolvedTheme={resolvedTheme}
                      timestampFormat={timestampFormat}
                      verboseChat={settings.verboseChat}
                      workspaceRoot={activeWorkspaceRoot}
                      skills={timelineSkills}
                      isCodeReview={isCodeReviewThread}
                      anchorMessageId={timelineAnchorMessageId}
                      onAnchorReady={onTimelineAnchorReady}
                      onAnchorSizeChanged={onTimelineAnchorSizeChanged}
                      onRowSizeChanged={onTimelineRowSizeChanged}
                      onTurnSettled={onTimelineTurnSettled}
                      contentInsetEndAdjustment={composerOverlayHeight}
                      onIsAtEndChange={onIsAtEndChange}
                      onManualNavigation={cancelTimelineLiveFollowForUserNavigation}
                      findThreadRef={routeKind === "server" ? routeThreadRef : null}
                      findSurfaceRoot={chatSurfaceElement}
                      isHostFindSurface={!isPanel}
                      onFindFocusComposer={focusComposer}
                      onReasoningRowToggle={onReasoningRowToggle}
                      olderHistory={timelineOlderHistory}
                    />

                    {/* scroll to end pill — shown when user has scrolled away from the live edge */}
                    {showScrollToBottom && (
                      <div
                        className="pointer-events-none absolute left-1/2 z-30 flex -translate-x-1/2 justify-center py-1.5"
                        style={{ bottom: composerOverlayHeight + 4 }}
                      >
                        <button
                          type="button"
                          aria-label="Scroll to end"
                          title="Scroll to end"
                          onClick={() => scrollToEnd(true)}
                          className="pointer-events-auto flex items-center gap-1.5 rounded-full border border-border/60 bg-card px-3 py-1 text-muted-foreground text-xs shadow-sm transition-colors hover:border-border hover:text-foreground hover:cursor-pointer"
                        >
                          <ChevronDownIcon className="size-3.5" />
                          Scroll to end
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Input bar */}
                  <div
                    ref={setComposerOverlayElement}
                    data-chat-composer-overlay="true"
                    className="pointer-events-none absolute inset-x-0 bottom-0 z-20 pt-1.5 sm:pt-2"
                  >
                    <div
                      aria-hidden="true"
                      className="chat-composer-horizontal-inset pointer-events-none absolute inset-x-0 top-1.5 bottom-0 z-0 sm:top-2"
                    >
                      <div className="relative mx-auto h-full w-full max-w-3xl overflow-clip rounded-t-[20px]">
                        <div className="chat-composer-shared-blur absolute -inset-8" />
                      </div>
                    </div>
                    <div className="chat-composer-horizontal-inset">
                      <div className="pointer-events-auto relative z-10 isolate">
                        {/* Inside the measured composer overlay: opening the panel grows the
                            timeline's end inset the way a taller composer does, and LegendList
                            keeps the reading position. */}
                        {activityStateTarget !== null &&
                        activityPaneOwnerRef !== null &&
                        activeThread !== null ? (
                          <div className="mx-auto mb-1.5 w-full max-w-3xl empty:hidden">
                            <ActivityPane
                              target={activityStateTarget}
                              paneOwnerRef={activityPaneOwnerRef}
                              paneId={activityPaneId}
                              compact={shouldUseCompactActivityDock}
                              alwaysVisible={settings.activityDockAlwaysVisible}
                              paneElement={chatSurfaceElement}
                              onLayoutChange={reportComposerOverlayLayout}
                            />
                          </div>
                        ) : null}
                        {sideChatHostRef !== null ? (
                          <SideChatBringBack hostRef={sideChatHostRef} summary={bringBackSummary} />
                        ) : null}
                        {isServerThread && sendRequestsSupported ? (
                          // Always mounted, so its status region exists before a state changes.
                          <SendRequestRows
                            environmentId={environmentId}
                            requests={threadSendRequests}
                            onOpen={handleOpenSendTarget}
                            onCancel={handleCancelSendRequest}
                            onDismiss={handleDismissSendRequest}
                            renderAnswer={renderSendAnswer}
                          />
                        ) : null}
                        <ComposerBannerStack className="relative z-0" items={composerBannerItems} />
                        <div className="relative z-10">
                          <ChatComposer
                            composerRef={composerRef}
                            composerDraftTarget={composerDraftTarget}
                            environmentId={environmentId}
                            routeKind={routeKind}
                            routeThreadRef={routeThreadRef}
                            draftId={draftId}
                            activeThreadId={activeThreadId}
                            activeThreadEnvironmentId={activeThread?.environmentId}
                            activeThread={activeThread}
                            isServerThread={isServerThread}
                            isLocalDraftThread={isLocalDraftThread}
                            phase={composerPhase}
                            isConnecting={isConnecting}
                            isSendBusy={
                              isSendBusy || hasActiveAttachmentUpload || applicationSendBusy
                            }
                            canCancelPendingSend={canCancelPendingSend}
                            isPreparingWorktree={isPreparingWorktree}
                            environmentUnavailable={activeEnvironmentUnavailableState}
                            activePendingApproval={activePendingApproval}
                            pendingApprovals={pendingApprovals}
                            pendingUserInputs={pendingUserInputs}
                            activePendingProgress={activePendingProgress}
                            activePendingResolvedAnswers={activePendingResolvedAnswers}
                            activePendingIsResponding={activePendingIsResponding}
                            activePendingDraftAnswers={activePendingDraftAnswers}
                            activePendingQuestionIndex={activePendingQuestionIndex}
                            activePendingCollapsed={activePendingCollapsed}
                            activePendingUserInputCanCancel={activePendingUserInputCanCancel}
                            activePendingUserInputCanSkipAll={activePendingUserInputCanSkipAll}
                            activePendingUserInputShortcutsEnabled={
                              !isPanel && hostChatSurfaceVisible && !rightPanelMaximized
                            }
                            respondingRequestIds={respondingRequestIds}
                            respondingUserInputRequestIds={respondingUserInputRequestIds}
                            showPlanFollowUpPrompt={showPlanFollowUpPrompt}
                            activeProposedPlan={activeProposedPlan}
                            activePlan={activePlan as { turnId?: TurnId } | null}
                            sidebarProposedPlan={sidebarProposedPlan as { turnId?: TurnId } | null}
                            planSidebarLabel={planSidebarLabel}
                            planSidebarOpen={planSidebarOpen}
                            runtimeMode={runtimeMode}
                            interactionMode={interactionMode}
                            readOnlyCodexReviews={readOnlyCodexReviews}
                            lockedProvider={lockedProvider}
                            providerBindingInstanceId={providerBinding.instanceId}
                            lockProviderPickerToActiveInstance={lockProviderPickerToActiveInstance}
                            providerBindingConflictReason={
                              workspaceUnavailable ??
                              providerBindingConflictReason ??
                              unavailableProviderReason
                            }
                            providerStatuses={providerStatuses as ServerProvider[]}
                            activeProjectDefaultModelSelection={
                              activeProject?.defaultModelSelection
                            }
                            activeThreadModelSelection={activeThread?.modelSelection}
                            {...(routeKind === "server"
                              ? { onCommitModelSelection: commitComposerModelSelection }
                              : {})}
                            activeThreadActivities={activeThread?.activities}
                            resolvedTheme={resolvedTheme}
                            settings={settings}
                            keybindings={keybindings}
                            gitCwd={gitCwd}
                            promptRef={promptRef}
                            composerAttachmentsRef={composerAttachmentsRef}
                            composerTerminalContextsRef={composerTerminalContextsRef}
                            composerElementContextsRef={composerElementContextsRef}
                            onSend={onSend}
                            onOpenSideChat={handleOpenSideChat}
                            sideChatUnavailableReason={sideChatUnavailableReason}
                            onInterrupt={onInterrupt}
                            onSteerQueuedMessage={onSteerHeadQueuedMessage}
                            onImplementPlanInNewThread={onImplementPlanInNewThread}
                            onRespondToApproval={onRespondToApproval}
                            onSelectActivePendingUserInputOption={
                              onSelectActivePendingUserInputOption
                            }
                            onAdvanceActivePendingUserInput={onAdvanceActivePendingUserInput}
                            onPreviousActivePendingUserInputQuestion={
                              onPreviousActivePendingUserInputQuestion
                            }
                            onSelectActivePendingUserInputQuestionIndex={
                              setActivePendingUserInputQuestionIndex
                            }
                            onChangeActivePendingUserInputCardCustomAnswer={
                              onChangeActivePendingUserInputCardCustomAnswer
                            }
                            onSkipAndSubmitActivePendingUserInput={
                              onSkipAndSubmitActivePendingUserInput
                            }
                            onToggleActivePendingUserInputCollapsed={
                              onToggleActivePendingUserInputCollapsed
                            }
                            onCancelActivePendingUserInput={onCancelActivePendingUserInput}
                            onStopTurnForPendingUserInput={onStopTurnForPendingUserInput}
                            onChangeActivePendingUserInputCustomAnswer={
                              onChangeActivePendingUserInputCustomAnswer
                            }
                            onProviderModelSelect={onProviderModelSelect}
                            getModelDisabledReason={getModelDisabledReason}
                            toggleInteractionMode={toggleInteractionMode}
                            handleRuntimeModeChange={handleRuntimeModeChange}
                            handleInteractionModeChange={handleInteractionModeChange}
                            togglePlanSidebar={togglePlanSidebar}
                            focusComposer={focusComposer}
                            scheduleComposerFocus={scheduleComposerFocus}
                            setThreadError={setThreadError}
                            onExpandImage={onExpandTimelineImage}
                            onPageTimeline={pageTimeline}
                            historyMenu={historyMenu}
                            sendToAgentControl={sendToAgentControl}
                          />
                        </div>
                      </div>
                    </div>
                    <div
                      className={cn(
                        "chat-composer-horizontal-inset relative z-10",
                        "pb-[calc(env(safe-area-inset-bottom)+0.5rem)] sm:pb-[calc(env(safe-area-inset-bottom)+0.625rem)]",
                      )}
                    >
                      <div
                        aria-hidden="true"
                        className="chat-composer-lower-chrome pointer-events-none absolute inset-0"
                      />
                      <div className="relative z-10">
                        <ComposerContextStrip {...composerContextStripState} />
                      </div>
                    </div>
                  </div>

                  {pullRequestDialogState ? (
                    <PullRequestThreadDialog
                      key={pullRequestDialogState.key}
                      open
                      environmentId={activeThread.environmentId}
                      cwd={activeProject?.workspaceRoot ?? null}
                      initialReference={pullRequestDialogState.initialReference}
                      onOpenChange={(open) => {
                        if (!open) {
                          closePullRequestDialog();
                        }
                      }}
                      onPrepared={handlePreparedPullRequestThread}
                    />
                  ) : null}
                </div>
                {/* end chat column */}
              </div>
              {/* end horizontal flex container */}
            </>
          );

          return !isPanel && activeThreadRef ? (
            <TerminalSendToAgentContext.Provider value={terminalSendServices}>
              <LiveCenterPanelWorkspace
                workspaceRef={centerPanelWorkspaceRef}
                state={centerPanelState}
                hostLabel={centerHostLabel}
                terminalLabelsById={activeTerminalLabelsById}
                renderFocusedActions={(density) => (
                  <ChatHeaderActions
                    density={density}
                    activeThreadEnvironmentId={activeThread.environmentId}
                    activeThreadId={activeThread.id}
                    {...(routeKind === "draft" && draftId ? { draftId } : {})}
                    activeProjectName={activeProject?.title}
                    openInCwd={gitCwd}
                    activeProjectScripts={activeProject?.scripts}
                    preferredScriptId={
                      activeProject
                        ? (lastInvokedScriptByProjectId[activeProject.id] ?? null)
                        : null
                    }
                    keybindings={keybindings}
                    availableEditors={availableEditors}
                    reserveTitlebarControls={reserveCenterTitlebarControls}
                    gitCwd={gitCwd}
                    providerStatuses={providerStatuses as ServerProvider[]}
                    settings={settings}
                    canCreatePanel={centerPanelLaunchContext !== null}
                    onCreateChatPanel={handleCreateChatPanel}
                    onCreateSideChat={handleCreateSideChatFromMenu}
                    sideChatUnavailableReason={sideChatUnavailableReason}
                    onReopenChatPanel={handleReopenChatPanel}
                    onOpenTerminalPanel={handleOpenTerminalPanel}
                    onOpenProviderTerminalPanel={handleOpenProviderTerminalPanel}
                    onRunProjectScript={runProjectScript}
                    onAddProjectScript={saveProjectScript}
                    onUpdateProjectScript={updateProjectScript}
                    onDeleteProjectScript={deleteProjectScript}
                    workspaceUnavailable={workspaceUnavailable}
                  />
                )}
                hostChatSurfaceBody={hostChatSurfaceBody}
                hostThreadRef={activeThreadRef}
                centerTerminalLaunchContext={centerTerminalLaunchContext}
                keybindings={keybindings}
                terminalFocusRequestId={terminalFocusRequestId}
                onAddTerminalContext={addTerminalContextToDraft}
                onFocusGroup={focusCenterPanelGroup}
                onActivate={activateCenterPanelSurface}
                onCloseSurface={closeCenterPanelSurface}
                onCloseOtherSurfaces={closeOtherCenterPanelSurfaces}
                onCloseSurfacesToRight={closeCenterPanelSurfacesToRight}
                onCloseAllSurfaces={closeAllCenterPanelSurfaces}
                onDropSurface={dropCenterPanelSurface}
                onMergeGroup={mergeCenterPanelGroup}
                onSetSplitRatio={setCenterPanelSplitRatio}
                workspaceUnavailable={workspaceUnavailable}
              />
            </TerminalSendToAgentContext.Provider>
          ) : (
            hostChatSurfaceBody
          );
        })()}
      </div>

      {effectiveRightPanelOpen && !shouldUsePlanSidebarSheet && activeThreadRef ? (
        <RightPanelTabs
          mode="inline"
          maximized={rightPanelMaximized}
          allowAddSurfaces={!isPanel}
          surfaces={renderedRightPanelSurfaces}
          activeSurfaceId={activeRightPanelSurface?.id ?? null}
          pendingSurfaceIds={pendingFileSurfaceIds}
          conflictSurfaceIds={conflictFileSurfaceIds}
          previewSessions={activePreviewState.sessions}
          previewDesktopByTabId={activePreviewState.desktopByTabId}
          terminalLabelsById={activeTerminalLabelsById}
          onActivate={activateRightPanelSurface}
          onCloseSurface={closeDisplayedRightPanelSurface}
          onCloseOtherSurfaces={closeOtherDisplayedRightPanelSurfaces}
          onCloseSurfacesToRight={closeDisplayedRightPanelSurfacesToRight}
          onCloseAllSurfaces={closeAllDisplayedRightPanelSurfaces}
          onCopyFilePath={copyRightPanelFilePath}
          onSelectBrowser={createBrowserSurface}
          onSelectTerminal={selectTerminalSurface}
          onSelectDiff={addDiffSurface}
          onSelectSourceControl={addSourceControlSurface}
          onSelectFiles={addFilesSurface}
          onSelectDevice={onAddDevice}
          onSelectGitManager={addGitManagerSurface}
          onSelectPipelines={addPipelinesSurface}
          onSelectPullRequest={addPullRequestSurface}
          browserAvailable={isPreviewSupportedInRuntime()}
          terminalAvailable={terminalRightPanelAvailable}
          diffAvailable={gitRightPanelAvailable}
          sourceControlAvailable={gitRightPanelAvailable}
          filesAvailable={activeProject !== null}
          gitManagerAvailable={gitRightPanelAvailable}
          pipelinesAvailable={pipelinesRightPanelAvailable}
          pullRequestAvailable={pullRequestRightPanelAvailable}
          {...(pipelinesRightPanelDisabledReason
            ? { pipelinesDisabledReason: pipelinesRightPanelDisabledReason }
            : {})}
          {...(pullRequestRightPanelDisabledReason
            ? { pullRequestDisabledReason: pullRequestRightPanelDisabledReason }
            : {})}
        >
          {rightPanelContent}
        </RightPanelTabs>
      ) : null}
      {effectiveRightPanelOpen && shouldUsePlanSidebarSheet && activeThreadRef ? (
        <RightPanelSheet open onClose={planSidebarOpen ? closePlanSidebar : closePreviewPanel}>
          <RightPanelTabs
            mode="sheet"
            {...(!isPanel ? { layoutControls: panelToggleControls } : {})}
            allowAddSurfaces={!isPanel}
            surfaces={renderedRightPanelSurfaces}
            activeSurfaceId={activeRightPanelSurface?.id ?? null}
            pendingSurfaceIds={pendingFileSurfaceIds}
            conflictSurfaceIds={conflictFileSurfaceIds}
            previewSessions={activePreviewState.sessions}
            previewDesktopByTabId={activePreviewState.desktopByTabId}
            terminalLabelsById={activeTerminalLabelsById}
            onActivate={activateRightPanelSurface}
            onCloseSurface={closeDisplayedRightPanelSurface}
            onCloseOtherSurfaces={closeOtherDisplayedRightPanelSurfaces}
            onCloseSurfacesToRight={closeDisplayedRightPanelSurfacesToRight}
            onCloseAllSurfaces={closeAllDisplayedRightPanelSurfaces}
            onCopyFilePath={copyRightPanelFilePath}
            onSelectBrowser={createBrowserSurface}
            onSelectTerminal={selectTerminalSurface}
            onSelectDiff={addDiffSurface}
            onSelectSourceControl={addSourceControlSurface}
            onSelectFiles={addFilesSurface}
            onSelectDevice={onAddDevice}
            onSelectGitManager={addGitManagerSurface}
            onSelectPipelines={addPipelinesSurface}
            onSelectPullRequest={addPullRequestSurface}
            browserAvailable={isPreviewSupportedInRuntime()}
            terminalAvailable={terminalRightPanelAvailable}
            diffAvailable={gitRightPanelAvailable}
            sourceControlAvailable={gitRightPanelAvailable}
            filesAvailable={activeProject !== null}
            gitManagerAvailable={gitRightPanelAvailable}
            pipelinesAvailable={pipelinesRightPanelAvailable}
            pullRequestAvailable={pullRequestRightPanelAvailable}
            {...(pipelinesRightPanelDisabledReason
              ? { pipelinesDisabledReason: pipelinesRightPanelDisabledReason }
              : {})}
            {...(pullRequestRightPanelDisabledReason
              ? { pullRequestDisabledReason: pullRequestRightPanelDisabledReason }
              : {})}
          >
            {rightPanelContent}
          </RightPanelTabs>
        </RightPanelSheet>
      ) : null}

      {expandedImage && (
        <ExpandedImageDialog
          key={`${expandedImage.images[expandedImage.index]?.src ?? "image"}:${expandedImage.index}`}
          preview={expandedImage}
          onClose={closeExpandedImage}
        />
      )}
      <RevertCheckpointDialog
        model={visiblePendingRevert?.model ?? null}
        onChoose={onChooseRevert}
        onDismiss={onDismissRevert}
      />
    </div>
  );
}

export default function ChatView(props: ChatViewProps) {
  return (
    <DiffWorkerPoolProvider>
      {/* A chat panel renders no right panel: what its chat opens goes to its host's. */}
      <RightPanelThreadContext value={props.activityPaneHostRef ?? null}>
        <ChatViewContent {...props} />
      </RightPanelThreadContext>
    </DiffWorkerPoolProvider>
  );
}
