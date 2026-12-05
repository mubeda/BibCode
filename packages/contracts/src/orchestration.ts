import { UploadId } from "./uploads.ts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Struct from "effect/Struct";
import { ProviderOptionSelections } from "./model.ts";
import { RepositoryIdentity } from "./environment.ts";
import { RuntimeErrorClass, UserInputResponseDisposition } from "./providerRuntime.ts";
import {
  ApprovalRequestId,
  CheckpointRef,
  CommandId,
  DiffContextLines,
  EventId,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  ProjectId,
  ProviderItemId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnId,
} from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { ProjectWorktreeDiscoveryPolicy } from "./worktree.ts";
import { PersonSend } from "./sendRequests.ts";
import { OrchestrationHostedAgentActor } from "./agentMessaging.ts";

/** Longest stored review prompt (user or project), in UTF-16 units (#293). */
export const CODE_REVIEW_PROMPT_MAX_LENGTH = 7_680;
const CodeReviewPrompt = Schema.String.check(Schema.isMaxLength(CODE_REVIEW_PROMPT_MAX_LENGTH));

export const ORCHESTRATION_WS_METHODS = {
  dispatchCommand: "orchestration.dispatchCommand",
  generateThreadTitle: "orchestration.generateThreadTitle",
  getTurnDiff: "orchestration.getTurnDiff",
  getFullThreadDiff: "orchestration.getFullThreadDiff",
  replayEvents: "orchestration.replayEvents",
  getThreadHistoryPage: "orchestration.getThreadHistoryPage",
  getArchivedShellSnapshot: "orchestration.getArchivedShellSnapshot",
  subscribeShell: "orchestration.subscribeShell",
  subscribeThread: "orchestration.subscribeThread",
  listOlderThreads: "orchestration.listOlderThreads",
  getThreadShells: "orchestration.getThreadShells",
  previewCheckpointRevert: "orchestration.previewCheckpointRevert",
} as const;

export const ProviderApprovalPolicy = Schema.Literals([
  "untrusted",
  "on-failure",
  "on-request",
  "never",
]);
export type ProviderApprovalPolicy = typeof ProviderApprovalPolicy.Type;
export const ProviderSandboxMode = Schema.Literals([
  "read-only",
  "workspace-write",
  "danger-full-access",
]);
export type ProviderSandboxMode = typeof ProviderSandboxMode.Type;

/**
 * `ModelSelection` — selection of a model on a configured provider instance.
 *
 * The routing key is `instanceId` (a user-defined slug identifying one
 * configured provider instance). Drivers, credentials, working-directory
 * bindings, and any other per-instance state are recovered from the
 * runtime registry via the instance id.
 *
 * Wire legacy: persisted selections produced before the driver/instance
 * split carried a `provider: <driver-id>` field instead. The schema absorbs
 * that shape via a pre-decoding transform — `{provider, model}` is promoted
 * to `{instanceId: defaultInstanceIdForDriver(provider), model}`. No
 * post-decode compatibility code lives in the runtime; the transform is the
 * only compat surface.
 */
const ModelSelectionWire = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
  options: Schema.optionalKey(ProviderOptionSelections),
});

// Source shape for persisted legacy payloads. Fields are typed as
// `Schema.Unknown` so malformed drafts still make it into the transform and
// fail validation through the target schema (with proper error messages)
// rather than at the source-struct layer where the error is less actionable.
const ModelSelectionSource = Schema.Struct({
  provider: Schema.optional(Schema.Unknown),
  instanceId: Schema.optional(Schema.Unknown),
  model: Schema.Unknown,
  options: Schema.optional(Schema.Unknown),
});

export const ModelSelection = ModelSelectionSource.pipe(
  Schema.decodeTo(
    ModelSelectionWire,
    SchemaTransformation.transformEffect({
      decode: (raw) => {
        // Resolve the routing key: prefer an explicit `instanceId`; fall
        // back to promoting the legacy `provider` slug (the canonical
        // `defaultInstanceIdForDriver` mapping) so persisted rollout-era
        // payloads decode without data loss. The target schema brands the
        // string as `ProviderInstanceId`.
        const instanceIdSource =
          raw.instanceId !== undefined
            ? raw.instanceId
            : typeof raw.provider === "string"
              ? raw.provider
              : undefined;
        const base: Record<string, unknown> = {
          instanceId: instanceIdSource,
          model: raw.model,
        };
        if (raw.options !== undefined) base.options = raw.options;
        return Effect.succeed(base as typeof ModelSelectionWire.Encoded);
      },
      encode: (value) => {
        const base: Record<string, unknown> = {
          model: value.model,
          instanceId: value.instanceId,
        };
        if (value.options !== undefined) base.options = value.options;
        return Effect.succeed(base as typeof ModelSelectionSource.Encoded);
      },
    }),
  ),
);
export type ModelSelection = typeof ModelSelection.Type;

export const RuntimeMode = Schema.Literals([
  "approval-required",
  "auto-accept-edits",
  "full-access",
]);
export type RuntimeMode = typeof RuntimeMode.Type;
export const DEFAULT_RUNTIME_MODE: RuntimeMode = "full-access";
export const ProviderInteractionMode = Schema.Literals(["default", "plan"]);
export type ProviderInteractionMode = typeof ProviderInteractionMode.Type;
export const DEFAULT_PROVIDER_INTERACTION_MODE: ProviderInteractionMode = "default";
/**
 * `"default"` marks the single, undeletable thread that represents a
 * project's primary checkout (no worktree). Absent/`"workspace"` is the
 * back-compat value for every other thread (worktree-backed or ad hoc).
 * `"panel"` marks a center-panel sibling thread that shares a host thread's
 * worktree/branch; it is hidden from the sidebar and deleted when its tab
 * closes (see .superpowers/multipanel/00-mp-plan.md).
 */
export const ThreadKind = Schema.Literals(["default", "workspace", "panel"]);
export type ThreadKind = typeof ThreadKind.Type;
export const DEFAULT_THREAD_KIND: ThreadKind = "workspace";
export const ProviderRequestKind = Schema.Literals(["command", "file-read", "file-change"]);
export type ProviderRequestKind = typeof ProviderRequestKind.Type;
export const AssistantDeliveryMode = Schema.Literals(["buffered", "streaming"]);
export type AssistantDeliveryMode = typeof AssistantDeliveryMode.Type;
export const ProviderApprovalDecision = Schema.Literals([
  "accept",
  "acceptForSession",
  "decline",
  "cancel",
]);
export type ProviderApprovalDecision = typeof ProviderApprovalDecision.Type;
export const ProviderUserInputAnswers = Schema.Record(Schema.String, Schema.Unknown);
export type ProviderUserInputAnswers = typeof ProviderUserInputAnswers.Type;

export const PROVIDER_SEND_TURN_MAX_INPUT_CHARS = 120_000;
export const PROVIDER_SEND_TURN_MAX_ATTACHMENTS = 8;
export const PROVIDER_SEND_TURN_MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
/** @deprecated Use PROVIDER_SEND_TURN_MAX_ATTACHMENT_BYTES. */
export const PROVIDER_SEND_TURN_MAX_IMAGE_BYTES = PROVIDER_SEND_TURN_MAX_ATTACHMENT_BYTES;
const PROVIDER_SEND_TURN_MAX_ATTACHMENT_DATA_URL_CHARS = 14_000_000;
const CHAT_ATTACHMENT_ID_MAX_CHARS = 128;
// Correlation id is command id by design in this model.
export const CorrelationId = CommandId;
export type CorrelationId = typeof CorrelationId.Type;

const ChatAttachmentId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(CHAT_ATTACHMENT_ID_MAX_CHARS),
  Schema.isPattern(/^[a-z0-9_-]+$/i),
);
export type ChatAttachmentId = typeof ChatAttachmentId.Type;

export const ChatImageAttachment = Schema.Struct({
  type: Schema.Literal("image"),
  id: ChatAttachmentId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  mimeType: TrimmedNonEmptyString.check(Schema.isMaxLength(100), Schema.isPattern(/^image\//i)),
  sizeBytes: NonNegativeInt.check(
    Schema.isLessThanOrEqualTo(PROVIDER_SEND_TURN_MAX_ATTACHMENT_BYTES),
  ),
});
export type ChatImageAttachment = typeof ChatImageAttachment.Type;

const NonImageMimeType = TrimmedNonEmptyString.check(
  Schema.isMaxLength(100),
  Schema.makeFilter(
    (mimeType) => !mimeType.toLowerCase().startsWith("image/") || "Expected a non-image MIME type.",
  ),
);

export const ChatFileAttachment = Schema.Struct({
  type: Schema.Literal("file"),
  id: ChatAttachmentId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  mimeType: NonImageMimeType,
  sizeBytes: NonNegativeInt.check(
    Schema.isLessThanOrEqualTo(PROVIDER_SEND_TURN_MAX_ATTACHMENT_BYTES),
  ),
});
export type ChatFileAttachment = typeof ChatFileAttachment.Type;

export const UploadChatImageAttachment = Schema.Struct({
  uploadId: Schema.optional(Schema.Never),
  type: Schema.Literal("image"),
  id: ChatAttachmentId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  mimeType: TrimmedNonEmptyString.check(Schema.isMaxLength(100), Schema.isPattern(/^image\//i)),
  sizeBytes: NonNegativeInt.check(
    Schema.isLessThanOrEqualTo(PROVIDER_SEND_TURN_MAX_ATTACHMENT_BYTES),
  ),
  dataUrl: TrimmedNonEmptyString.check(
    Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENT_DATA_URL_CHARS),
  ),
});
export type UploadChatImageAttachment = typeof UploadChatImageAttachment.Type;

export const UploadChatFileAttachment = Schema.Struct({
  uploadId: Schema.optional(Schema.Never),
  type: Schema.Literal("file"),
  id: ChatAttachmentId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  mimeType: NonImageMimeType,
  sizeBytes: NonNegativeInt.check(
    Schema.isLessThanOrEqualTo(PROVIDER_SEND_TURN_MAX_ATTACHMENT_BYTES),
  ),
  dataUrl: TrimmedNonEmptyString.check(
    Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENT_DATA_URL_CHARS),
  ),
});
export type UploadChatFileAttachment = typeof UploadChatFileAttachment.Type;

export const ChatAttachment = Schema.Union([ChatImageAttachment, ChatFileAttachment]);
export type ChatAttachment = typeof ChatAttachment.Type;
export const InlineUploadChatAttachment = Schema.Union([
  UploadChatImageAttachment,
  UploadChatFileAttachment,
]);
export type InlineUploadChatAttachment = typeof InlineUploadChatAttachment.Type;
export const StagedUploadChatImageAttachment = Schema.Struct({
  ...ChatImageAttachment.fields,
  uploadId: UploadId,
  dataUrl: Schema.optional(Schema.Never),
});
export type StagedUploadChatImageAttachment = typeof StagedUploadChatImageAttachment.Type;
export const StagedUploadChatFileAttachment = Schema.Struct({
  ...ChatFileAttachment.fields,
  uploadId: UploadId,
  dataUrl: Schema.optional(Schema.Never),
});
export type StagedUploadChatFileAttachment = typeof StagedUploadChatFileAttachment.Type;
export const StagedUploadChatAttachment = Schema.Union([
  StagedUploadChatImageAttachment,
  StagedUploadChatFileAttachment,
]);
export type StagedUploadChatAttachment = typeof StagedUploadChatAttachment.Type;
export const UploadChatAttachment = Schema.Union([
  InlineUploadChatAttachment,
  StagedUploadChatAttachment,
]);
export type UploadChatAttachment = typeof UploadChatAttachment.Type;

export const ProjectScriptIcon = Schema.Literals([
  "play",
  "test",
  "lint",
  "configure",
  "build",
  "debug",
]);
export type ProjectScriptIcon = typeof ProjectScriptIcon.Type;

export const ProjectScript = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  command: TrimmedNonEmptyString,
  icon: ProjectScriptIcon,
  runOnWorktreeCreate: Schema.Boolean,
  /**
   * URL to open in the in-app browser preview when this script runs (or
   * when the user explicitly requests a preview). Optional; only honored on
   * the desktop build.
   */
  previewUrl: Schema.optional(TrimmedNonEmptyString),
  /**
   * When true, automatically open the preview panel pointed at `previewUrl`
   * the moment this script starts. Ignored without `previewUrl` or on web.
   */
  autoOpenPreview: Schema.optional(Schema.Boolean),
});
export type ProjectScript = typeof ProjectScript.Type;

export const OrchestrationProject = Schema.Struct({
  id: ProjectId,
  title: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  repositoryIdentity: Schema.optional(Schema.NullOr(RepositoryIdentity)),
  defaultModelSelection: Schema.NullOr(ModelSelection),
  scripts: Schema.Array(ProjectScript),
  worktreeDiscovery: ProjectWorktreeDiscoveryPolicy.pipe(
    Schema.withDecodingDefault(
      Effect.succeed({
        visibility: "hidden" as const,
        initialPromptDismissedAt: null,
        baselinePaths: [],
      }),
    ),
  ),
  /** The project's review prompt; `""` falls through to the user's and the built-in one. */
  codeReviewPrompt: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  deletedAt: Schema.NullOr(IsoDateTime),
});
export type OrchestrationProject = typeof OrchestrationProject.Type;

export const OrchestrationMessageRole = Schema.Literals(["user", "assistant", "system"]);
export type OrchestrationMessageRole = typeof OrchestrationMessageRole.Type;

export const TurnDeliveryState = Schema.Literals([
  "queued",
  "pending",
  "sending",
  "delivered",
  "uncertain",
  "dismissed",
  "failed",
]);
export type TurnDeliveryState = typeof TurnDeliveryState.Type;

export const TurnDeliveryMode = Schema.Literals(["start", "steer"]);
export type TurnDeliveryMode = typeof TurnDeliveryMode.Type;

export const TurnDeliveryFailureReason = Schema.Literals([
  "modelSelectionRefused",
  "startedNewConversation",
]);
export type TurnDeliveryFailureReason = typeof TurnDeliveryFailureReason.Type;

export const TurnDelivery = Schema.Struct({
  state: TurnDeliveryState,
  provider: ProviderDriverKind,
  /** The provider instance the delivery is routed to; absent from older servers. */
  providerInstanceId: Schema.optionalKey(ProviderInstanceId),
  // An absent mode means "start" for deliveries from older servers.
  mode: Schema.optional(TurnDeliveryMode),
  held: Schema.optional(Schema.Boolean),
  detail: Schema.optional(TrimmedNonEmptyString),
  /**
   * modelSelectionRefused belongs to failed: the unchanged model/options were refused.
   * startedNewConversation belongs to delivered: retry recovered lost resume state.
   */
  reason: Schema.optionalKey(
    TurnDeliveryFailureReason.pipe(Schema.catchDecoding(() => Effect.succeedNone)),
  ),
});
export type TurnDelivery = typeof TurnDelivery.Type;

export const TurnDeliveryResolutionAction = Schema.Literals(["retry", "dismiss", "cancel"]);
export type TurnDeliveryResolutionAction = typeof TurnDeliveryResolutionAction.Type;

/**
 * Who sent a command (#139, slice X1): an outside agent over MCP, stamped by the server from
 * its authenticated session; no client sets it. `clientId` is the agent's session id and
 * `label` its Authorized clients label when it acted (untrusted text, rendered as text).
 */
export const OrchestrationActor = Schema.Struct({
  kind: Schema.Literal("mcp-client"),
  clientId: TrimmedNonEmptyString,
  label: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /** The named client (#280) whose run `clientId` is: its identity across runs. */
  namedClientId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type OrchestrationActor = typeof OrchestrationActor.Type;

/** Who sent a user message: an outside agent over MCP, or an agent BiBCode hosts. */
export const OrchestrationMessageActor = Schema.Union([
  OrchestrationActor,
  OrchestrationHostedAgentActor,
]);
export type OrchestrationMessageActor = typeof OrchestrationMessageActor.Type;

/** The agent behind a thread it created, and why (untrusted text, at most 200 characters). */
export const OrchestrationThreadRequester = Schema.Struct({
  actor: OrchestrationActor,
  purpose: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
});
export type OrchestrationThreadRequester = typeof OrchestrationThreadRequester.Type;

/** The longest `purpose` a created thread may carry. */
export const THREAD_PURPOSE_MAX_LENGTH = 200;

export const OrchestrationMessage = Schema.Struct({
  id: MessageId,
  role: OrchestrationMessageRole,
  text: Schema.String,
  attachments: Schema.optional(Schema.Array(ChatAttachment)),
  turnId: Schema.NullOr(TurnId),
  streaming: Schema.Boolean,
  delivery: Schema.optional(TurnDelivery),
  /**
   * The failed message this one sends again: the server's copy of a message whose turn hit the
   * context limit, admitted once the conversation was compacted. Absent from older servers.
   */
  resendOf: Schema.optional(MessageId),
  /** The agent that sent this user message; absent for a person's. */
  actor: Schema.optional(OrchestrationMessageActor),
  /** The thread this message came from (a chat panel's provenance, slice X4). */
  sourceThreadId: Schema.optional(ThreadId),
  /** A person's request to this agent (`sendRequests.send`); absent for any other message. */
  personSend: Schema.optional(PersonSend),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type OrchestrationMessage = typeof OrchestrationMessage.Type;

export const OrchestrationReasoningId = TrimmedNonEmptyString;
export type OrchestrationReasoningId = typeof OrchestrationReasoningId.Type;

/**
 * One block of provider reasoning: a Claude thinking block or a Codex reasoning summary.
 * It is never a message: no handoff, turn pointer or answer selection reads it.
 */
export const OrchestrationReasoning = Schema.Struct({
  id: OrchestrationReasoningId,
  turnId: Schema.NullOr(TurnId),
  text: Schema.String,
  streaming: Schema.Boolean,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type OrchestrationReasoning = typeof OrchestrationReasoning.Type;

export const OrchestrationProposedPlanId = TrimmedNonEmptyString;
export type OrchestrationProposedPlanId = typeof OrchestrationProposedPlanId.Type;

export const OrchestrationProposedPlan = Schema.Struct({
  id: OrchestrationProposedPlanId,
  turnId: Schema.NullOr(TurnId),
  planMarkdown: TrimmedNonEmptyString,
  implementedAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  implementationThreadId: Schema.NullOr(ThreadId).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type OrchestrationProposedPlan = typeof OrchestrationProposedPlan.Type;

const SourceProposedPlanReference = Schema.Struct({
  threadId: ThreadId,
  planId: OrchestrationProposedPlanId,
});

export const OrchestrationSessionStatus = Schema.Literals([
  "idle",
  "starting",
  "running",
  "ready",
  "interrupted",
  "stopped",
  "error",
]);
export type OrchestrationSessionStatus = typeof OrchestrationSessionStatus.Type;

export const OrchestrationSession = Schema.Struct({
  threadId: ThreadId,
  status: OrchestrationSessionStatus,
  providerName: Schema.NullOr(TrimmedNonEmptyString),
  providerInstanceId: Schema.optional(ProviderInstanceId),
  runtimeMode: RuntimeMode.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_RUNTIME_MODE))),
  activeTurnId: Schema.NullOr(TurnId),
  lastError: Schema.NullOr(TrimmedNonEmptyString),
  /**
   * Who reported `lastError`, or whether BiBCode deliberately stopped the session.
   * It carries both a provider's own failure and BiBCode's restart notice, so
   * this is what lets a surface attribute the error instead of guessing.
   */
  lastErrorClass: Schema.optional(Schema.NullOr(RuntimeErrorClass)),
  /**
   * Optional sanitized reason code explaining `lastError` within `lastErrorClass`
   * (for example `"line_too_long"` when an ACP stdout line exceeded BiBCode's limit).
   */
  lastErrorReason: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  updatedAt: IsoDateTime,
});
export type OrchestrationSession = typeof OrchestrationSession.Type;

export const OrchestrationCheckpointFile = Schema.Struct({
  path: TrimmedNonEmptyString,
  kind: TrimmedNonEmptyString,
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
});
export type OrchestrationCheckpointFile = typeof OrchestrationCheckpointFile.Type;

export const OrchestrationCheckpointStatus = Schema.Literals(["ready", "missing", "error"]);
export type OrchestrationCheckpointStatus = typeof OrchestrationCheckpointStatus.Type;

export const OrchestrationCheckpointSummary = Schema.Struct({
  turnId: TurnId,
  checkpointTurnCount: NonNegativeInt,
  checkpointRef: CheckpointRef,
  status: OrchestrationCheckpointStatus,
  files: Schema.Array(OrchestrationCheckpointFile),
  /**
   * How many files the checkpoint changed. The thread stream sends only the first 200 of
   * them, in path order, in `files` (#227); the turn diff has them all. An older server sends
   * every file and no total.
   */
  filesTotal: Schema.optional(NonNegativeInt),
  /** `false`: captured (a revert target) but the turn before's checkpoint is missing, so its
   *  changes cannot be shown. Absent means `true`; older clients ignore it. */
  diffAvailable: Schema.optional(Schema.Boolean),
  assistantMessageId: Schema.NullOr(MessageId),
  completedAt: IsoDateTime,
});
export type OrchestrationCheckpointSummary = typeof OrchestrationCheckpointSummary.Type;

export const OrchestrationThreadActivityTone = Schema.Literals([
  "info",
  "tool",
  "approval",
  /**
   * A provider reported something the user should see but that did not fail the
   * turn — an upstream retry, a rate limit, an auth warning on stderr. Without
   * this these arrived as `tool`, presenting a 429 as an ordinary tool call.
   */
  "warning",
  "error",
]);
export type OrchestrationThreadActivityTone = typeof OrchestrationThreadActivityTone.Type;

export const OrchestrationThreadActivity = Schema.Struct({
  id: EventId,
  tone: OrchestrationThreadActivityTone,
  kind: TrimmedNonEmptyString,
  summary: TrimmedNonEmptyString,
  payload: Schema.Unknown,
  turnId: Schema.NullOr(TurnId),
  sequence: Schema.optional(NonNegativeInt),
  createdAt: IsoDateTime,
});
export type OrchestrationThreadActivity = typeof OrchestrationThreadActivity.Type;

const OrchestrationLatestTurnState = Schema.Literals([
  "running",
  "interrupted",
  "completed",
  "error",
]);
export type OrchestrationLatestTurnState = typeof OrchestrationLatestTurnState.Type;

export const OrchestrationLatestTurn = Schema.Struct({
  turnId: TurnId,
  state: OrchestrationLatestTurnState,
  requestedAt: IsoDateTime,
  startedAt: Schema.NullOr(IsoDateTime),
  completedAt: Schema.NullOr(IsoDateTime),
  assistantMessageId: Schema.NullOr(MessageId),
  sourceProposedPlan: Schema.optional(SourceProposedPlanReference),
});
export type OrchestrationLatestTurn = typeof OrchestrationLatestTurn.Type;

/** Why a conversation compaction ran: the user asked, a context-limit failure, or the guard. */
export const ThreadCompactionTrigger = Schema.Literals(["manual", "contextRecovery", "guard"]);
export type ThreadCompactionTrigger = typeof ThreadCompactionTrigger.Type;

/** An unsettled compaction: asked for, its turn running, or its outcome not known yet. */
export const ThreadCompactionState = Schema.Literals(["requested", "running", "unresolved"]);
export type ThreadCompactionState = typeof ThreadCompactionState.Type;

export const ThreadCompactionOutcome = Schema.Literals(["completed", "failed", "interrupted"]);
export type ThreadCompactionOutcome = typeof ThreadCompactionOutcome.Type;

/**
 * The thread's unsettled conversation compaction. While it is set the server queues new messages
 * and sends nothing, so the composer asks for queued admission as it does while a turn runs.
 */
export const OrchestrationThreadCompaction = Schema.Struct({
  trigger: ThreadCompactionTrigger,
  state: ThreadCompactionState,
  /** The message a context-limit recovery sends again once the compaction succeeds. */
  failedMessageId: Schema.optional(MessageId),
});
export type OrchestrationThreadCompaction = typeof OrchestrationThreadCompaction.Type;

/**
 * A history row's place in the timeline (#226): `createdAt`, then its kind's rank (message 0,
 * activity 1, reasoning 2, proposed plan 3), then its id.
 */
export const OrchestrationThreadHistoryKey = Schema.Struct({
  createdAt: Schema.String,
  rank: NonNegativeInt,
  id: Schema.String,
});
export type OrchestrationThreadHistoryKey = typeof OrchestrationThreadHistoryKey.Type;

/**
 * A windowed thread's history (#226): the thread holds recent history, older rows load in pages
 * from `orchestration.getThreadHistoryPage`. Present only on a thread from a stream the client
 * asked for a window.
 */
export const OrchestrationThreadHistory = Schema.Struct({
  /** Opaque: the client stores it, echoes it on resubscribe and pages from it. */
  floor: TrimmedNonEmptyString,
  hasOlder: Schema.Boolean,
  /** History rows the window doesn't hold. */
  olderRows: NonNegativeInt,
  /**
   * State rows the window doesn't hold but current state needs: open requests, the effective
   * context-window and MCP status rows, the newest plan and the source plan of a running
   * implementation. State readers read them; the timeline doesn't show them.
   */
  carried: Schema.Struct({
    activities: Schema.Array(OrchestrationThreadActivity),
    proposedPlans: Schema.Array(OrchestrationProposedPlan),
  }),
  /**
   * Set by the client runtime on the thread it publishes, never by a server: where loaded
   * history starts, or `null` once nothing is older.
   */
  loadedFrom: Schema.optional(Schema.NullOr(OrchestrationThreadHistoryKey)),
});
export type OrchestrationThreadHistory = typeof OrchestrationThreadHistory.Type;

export const OrchestrationThread = Schema.Struct({
  id: ThreadId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  kind: Schema.optional(ThreadKind),
  /** Host thread of a `panel` thread; absent for other kinds and on older servers. */
  hostThreadId: Schema.optional(ThreadId),
  /** A `panel` that is a side chat of its host (#265); sent only when true. */
  sideChat: Schema.optional(Schema.Boolean),
  /** A `panel` started as a code review (#293): it offers no Implement; sent only when true. */
  codeReview: Schema.optional(Schema.Boolean),
  /** The outside agent that created the thread and why; absent for a person's thread. */
  requester: Schema.optional(OrchestrationThreadRequester),
  branch: Schema.NullOr(TrimmedNonEmptyString),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  latestTurn: Schema.NullOr(OrchestrationLatestTurn),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  archivedAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  deletedAt: Schema.NullOr(IsoDateTime),
  messages: Schema.Array(OrchestrationMessage),
  /** Provider reasoning, from the thread stream only; absent from older servers. */
  reasoning: Schema.Array(OrchestrationReasoning).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  proposedPlans: Schema.Array(OrchestrationProposedPlan).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  activities: Schema.Array(OrchestrationThreadActivity),
  checkpoints: Schema.Array(OrchestrationCheckpointSummary),
  session: Schema.NullOr(OrchestrationSession),
  /** Present while a conversation compaction is unsettled; absent from older servers. */
  compaction: Schema.optional(OrchestrationThreadCompaction),
  /** A windowed thread's history; absent from a whole thread and from older servers. */
  history: Schema.optional(OrchestrationThreadHistory),
});
export type OrchestrationThread = typeof OrchestrationThread.Type;

export const OrchestrationReadModel = Schema.Struct({
  snapshotSequence: NonNegativeInt,
  projects: Schema.Array(OrchestrationProject),
  threads: Schema.Array(OrchestrationThread),
  updatedAt: IsoDateTime,
});
export type OrchestrationReadModel = typeof OrchestrationReadModel.Type;

export const OrchestrationProjectShell = Schema.Struct({
  id: ProjectId,
  title: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  repositoryIdentity: Schema.optional(Schema.NullOr(RepositoryIdentity)),
  defaultModelSelection: Schema.NullOr(ModelSelection),
  scripts: Schema.Array(ProjectScript),
  worktreeDiscovery: ProjectWorktreeDiscoveryPolicy.pipe(
    Schema.withDecodingDefault(
      Effect.succeed({
        visibility: "hidden" as const,
        initialPromptDismissedAt: null,
        baselinePaths: [],
      }),
    ),
  ),
  /** The project's review prompt; `""` falls through to the user's and the built-in one. */
  codeReviewPrompt: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  /**
   * What a capped shell left out of this project (#223): its non-panel threads, and its chat
   * panels per checkout as the left panel groups them. Absent from an uncapped shell and from
   * older servers.
   */
  olderThreads: Schema.optional(
    Schema.Struct({
      count: NonNegativeInt,
      chats: Schema.Array(
        Schema.Struct({
          worktreePath: Schema.NullOr(TrimmedNonEmptyString),
          count: NonNegativeInt,
        }),
      ),
    }),
  ),
});
export type OrchestrationProjectShell = typeof OrchestrationProjectShell.Type;

export const OrchestrationConversationPreview = Schema.Struct({
  /** Newest user message text, truncated server-side to ≤ 200 chars. */
  prompt: Schema.NullOr(TrimmedNonEmptyString),
  /** Newest tool activity summary of the running latest turn, ≤ 160 chars. */
  tool: Schema.NullOr(TrimmedNonEmptyString),
  /** Newest assistant message text, truncated server-side to ≤ 320 chars. */
  assistantMessage: Schema.NullOr(TrimmedNonEmptyString),
});
export type OrchestrationConversationPreview = typeof OrchestrationConversationPreview.Type;

export const OrchestrationThreadShell = Schema.Struct({
  id: ThreadId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  kind: Schema.optional(ThreadKind),
  /** Host thread of a `panel` thread; absent for other kinds and on older servers. */
  hostThreadId: Schema.optional(ThreadId),
  /** A `panel` that is a side chat of its host (#265); sent only when true. */
  sideChat: Schema.optional(Schema.Boolean),
  /** A `panel` started as a code review (#293): it offers no Implement; sent only when true. */
  codeReview: Schema.optional(Schema.Boolean),
  /** The outside agent that created the thread and why; absent for a person's thread. */
  requester: Schema.optional(OrchestrationThreadRequester),
  branch: Schema.NullOr(TrimmedNonEmptyString),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  latestTurn: Schema.NullOr(OrchestrationLatestTurn),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  archivedAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  session: Schema.NullOr(OrchestrationSession),
  latestUserMessageAt: Schema.NullOr(IsoDateTime),
  hasPendingApprovals: Schema.Boolean,
  hasPendingUserInput: Schema.Boolean,
  hasActionableProposedPlan: Schema.Boolean,
  /**
   * The newest delivery on this thread the user still has to resolve — one the
   * provider refused (`failed`) or whose fate is unknown (`uncertain`). Derived
   * from the delivery outbox on every delivery transition, so it clears itself on
   * retry, dismissal or success. Present so surfaces outside the open chat — the
   * sidebar in particular — can show that a send did not land.
   */
  unresolvedDelivery: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        state: Schema.Literals(["failed", "uncertain"]),
        detail: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
      }),
    ),
  ),
  conversationPreview: Schema.optional(Schema.NullOr(OrchestrationConversationPreview)),
  /** Present while a conversation compaction is unsettled; absent from older servers. */
  compaction: Schema.optional(OrchestrationThreadCompaction),
  /**
   * When the provider last showed progress on this thread (one of its events, or its session
   * entering `starting` or `running`). The left panel ages a Working status from it. Absent
   * before the first provider event and from older servers.
   */
  lastActivityAt: Schema.optional(IsoDateTime),
  /**
   * How old `lastActivityAt` was, on the server's clock, when the server built this shell. A
   * client ages the status from its own receipt of that value, so server clock skew neither
   * stretches nor shrinks it.
   */
  lastActivityAgeMs: Schema.optional(NonNegativeInt),
});
export type OrchestrationThreadShell = typeof OrchestrationThreadShell.Type;

export const OrchestrationShellSnapshot = Schema.Struct({
  snapshotSequence: NonNegativeInt,
  projects: Schema.Array(OrchestrationProjectShell),
  threads: Schema.Array(OrchestrationThreadShell),
  updatedAt: IsoDateTime,
  /**
   * The server left finished threads out (#223): a thread missing here may still exist. Absent
   * from an uncapped shell and from older servers, whose list stays authoritative.
   */
  capped: Schema.optional(Schema.Boolean),
  /** The revision of this shell, kept by the client to resume; never sent inside a snapshot. */
  revision: Schema.optional(TrimmedNonEmptyString),
  /**
   * The engine's sequence when `snapshotSequence` ran past it (#223): kept by the client from
   * an item that carries one, never sent inside a snapshot.
   */
  engineSequence: Schema.optional(NonNegativeInt),
});
export type OrchestrationShellSnapshot = typeof OrchestrationShellSnapshot.Type;

/**
 * A delta item. `sequence` only orders items for the client's reducer; when an update has more
 * items than events (a terminal's agent started working, say), it runs past the engine's
 * sequence, and the items past it carry that sequence as `engineSequence`.
 */
export const OrchestrationShellStreamEvent = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("project-upserted"),
    sequence: NonNegativeInt,
    revision: Schema.optional(TrimmedNonEmptyString),
    engineSequence: Schema.optional(NonNegativeInt),
    project: OrchestrationProjectShell,
  }),
  Schema.Struct({
    kind: Schema.Literal("project-removed"),
    sequence: NonNegativeInt,
    revision: Schema.optional(TrimmedNonEmptyString),
    engineSequence: Schema.optional(NonNegativeInt),
    projectId: ProjectId,
  }),
  Schema.Struct({
    kind: Schema.Literal("thread-upserted"),
    sequence: NonNegativeInt,
    revision: Schema.optional(TrimmedNonEmptyString),
    engineSequence: Schema.optional(NonNegativeInt),
    thread: OrchestrationThreadShell,
  }),
  Schema.Struct({
    kind: Schema.Literal("thread-removed"),
    sequence: NonNegativeInt,
    revision: Schema.optional(TrimmedNonEmptyString),
    engineSequence: Schema.optional(NonNegativeInt),
    threadId: ThreadId,
  }),
]);
export type OrchestrationShellStreamEvent = typeof OrchestrationShellStreamEvent.Type;

/**
 * The first item is a `snapshot`; later items are the projects and threads that changed or
 * left, or another `snapshot` when the server cannot vouch for a delta. The events are listed
 * flat so each one has its own wire fixture; the encoding is the same as a nested union.
 */
export const OrchestrationShellStreamItem = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("snapshot"),
    snapshot: OrchestrationShellSnapshot,
    /** The shell's revision, for a client that opted into the cap or resume. */
    revision: Schema.optional(TrimmedNonEmptyString),
  }),
  ...OrchestrationShellStreamEvent.members,
  /**
   * The shell the client resumed from is current. `activityAges` re-ages each kept thread's
   * provider progress, which a cached shell cannot age itself.
   */
  Schema.Struct({
    kind: Schema.Literal("unchanged"),
    snapshotSequence: NonNegativeInt,
    revision: TrimmedNonEmptyString,
    activityAges: Schema.Record(ThreadId, NonNegativeInt),
  }),
]);
export type OrchestrationShellStreamItem = typeof OrchestrationShellStreamItem.Type;

export const OrchestrationSubscribeShellInput = Schema.Struct({
  /** Leave finished threads out, keeping these too; older servers ignore it. */
  cap: Schema.optional(
    Schema.Struct({
      include: Schema.optional(Schema.Array(ThreadId)),
    }),
  ),
  /** The revision and sequence of the cached shell; older servers ignore it. */
  resume: Schema.optional(
    Schema.Struct({
      revision: TrimmedNonEmptyString,
      snapshotSequence: NonNegativeInt,
    }),
  ),
});
export type OrchestrationSubscribeShellInput = typeof OrchestrationSubscribeShellInput.Type;

export const OrchestrationOlderThreadsScope = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("project"), projectId: ProjectId }),
  Schema.Struct({
    kind: Schema.Literal("checkout"),
    projectId: ProjectId,
    worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  }),
  Schema.Struct({ kind: Schema.Literal("agents") }),
  Schema.Struct({ kind: Schema.Literal("search") }),
]);
export type OrchestrationOlderThreadsScope = typeof OrchestrationOlderThreadsScope.Type;

export const OrchestrationListOlderThreadsInput = Schema.Struct({
  scope: OrchestrationOlderThreadsScope,
  /** A title substring, case-insensitive; required by the `search` scope. */
  query: Schema.optional(TrimmedNonEmptyString),
  cursor: Schema.optional(TrimmedNonEmptyString),
  limit: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100)),
  ),
});
export type OrchestrationListOlderThreadsInput = typeof OrchestrationListOlderThreadsInput.Type;

export const OrchestrationListOlderThreadsResult = Schema.Struct({
  threads: Schema.Array(OrchestrationThreadShell),
  /** Null when nothing older remains. */
  cursor: Schema.NullOr(TrimmedNonEmptyString),
});
export type OrchestrationListOlderThreadsResult = typeof OrchestrationListOlderThreadsResult.Type;

export const OrchestrationGetThreadShellsInput = Schema.Struct({
  threadIds: Schema.Array(ThreadId).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
});
export type OrchestrationGetThreadShellsInput = typeof OrchestrationGetThreadShellsInput.Type;

export const OrchestrationGetThreadShellsResult = Schema.Struct({
  /** Live or archived (`archivedAt` set). */
  threads: Schema.Array(OrchestrationThreadShell),
  /** Deleted, or never existed: the only evidence that a thread is gone. */
  missing: Schema.Array(ThreadId),
});
export type OrchestrationGetThreadShellsResult = typeof OrchestrationGetThreadShellsResult.Type;

export const OrchestrationSubscribeThreadInput = Schema.Struct({
  threadId: ThreadId,
  /** The client applies `patch` items; older servers ignore this and send snapshots. */
  patches: Schema.optional(Schema.Boolean),
  /**
   * The last revision the client applied, with that item's sequence. The server answers
   * `unchanged` when the thread still has that revision and sends a snapshot otherwise; older
   * servers ignore it.
   */
  resume: Schema.optional(
    Schema.Struct({
      revision: TrimmedNonEmptyString,
      snapshotSequence: NonNegativeInt,
    }),
  ),
  /**
   * Open a history window (#226): recent history, with older rows in pages. A client that
   * holds a window echoes its `floor`. Older servers ignore it and send the whole thread.
   */
  history: Schema.optional(
    Schema.Struct({
      floor: Schema.optional(TrimmedNonEmptyString),
    }),
  ),
});
export type OrchestrationSubscribeThreadInput = typeof OrchestrationSubscribeThreadInput.Type;

export const OrchestrationThreadDetailSnapshot = Schema.Struct({
  snapshotSequence: NonNegativeInt,
  thread: OrchestrationThread,
});
export type OrchestrationThreadDetailSnapshot = typeof OrchestrationThreadDetailSnapshot.Type;

export const ProjectCreateCommand = Schema.Struct({
  type: Schema.Literal("project.create"),
  commandId: CommandId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  createWorkspaceRootIfMissing: Schema.optional(Schema.Boolean),
  initializeGit: Schema.optional(Schema.Boolean),
  defaultModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  createdAt: IsoDateTime,
});

const ProjectMetaUpdateCommand = Schema.Struct({
  type: Schema.Literal("project.meta.update"),
  commandId: CommandId,
  projectId: ProjectId,
  title: Schema.optional(TrimmedNonEmptyString),
  workspaceRoot: Schema.optional(TrimmedNonEmptyString),
  defaultModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  scripts: Schema.optional(Schema.Array(ProjectScript)),
  worktreeDiscovery: Schema.optional(ProjectWorktreeDiscoveryPolicy),
  codeReviewPrompt: Schema.optional(CodeReviewPrompt),
});

const ClientProjectMetaUpdateCommand = Schema.Struct({
  type: Schema.Literal("project.meta.update"),
  commandId: CommandId,
  projectId: ProjectId,
  title: Schema.optional(TrimmedNonEmptyString),
  workspaceRoot: Schema.optional(TrimmedNonEmptyString),
  defaultModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  scripts: Schema.optional(Schema.Array(ProjectScript)),
  codeReviewPrompt: Schema.optional(CodeReviewPrompt),
});

const ProjectDeleteCommand = Schema.Struct({
  type: Schema.Literal("project.delete"),
  commandId: CommandId,
  projectId: ProjectId,
  force: Schema.optional(Schema.Boolean),
});

const ThreadCreateCommand = Schema.Struct({
  type: Schema.Literal("thread.create"),
  commandId: CommandId,
  threadId: ThreadId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  kind: Schema.optional(ThreadKind),
  /** Why an outside agent creates the thread; shown with its actor, never logged. */
  purpose: Schema.optional(Schema.String.check(Schema.isMaxLength(THREAD_PURPOSE_MAX_LENGTH))),
  branch: Schema.NullOr(TrimmedNonEmptyString),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
});

const ClientThreadCreateCommand = Schema.Struct({
  type: Schema.Literal("thread.create"),
  commandId: CommandId,
  threadId: ThreadId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  branch: Schema.NullOr(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
});

const ThreadDeleteCommand = Schema.Struct({
  type: Schema.Literal("thread.delete"),
  commandId: CommandId,
  threadId: ThreadId,
  /**
   * Refused with `OrchestrationThreadInUseError` when a thread it would delete has any message
   * or turn (#265). Only for a server that advertises `threadDeleteOnlyIfUnused`: an older one
   * ignores the field and deletes.
   */
  onlyIfUnused: Schema.optional(Schema.Boolean),
});

const ThreadArchiveCommand = Schema.Struct({
  type: Schema.Literal("thread.archive"),
  commandId: CommandId,
  threadId: ThreadId,
});

const ThreadUnarchiveCommand = Schema.Struct({
  type: Schema.Literal("thread.unarchive"),
  commandId: CommandId,
  threadId: ThreadId,
});

const ThreadMetaUpdateCommand = Schema.Struct({
  type: Schema.Literal("thread.meta.update"),
  commandId: CommandId,
  threadId: ThreadId,
  title: Schema.optional(TrimmedNonEmptyString),
  modelSelection: Schema.optional(ModelSelection),
  branch: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  worktreePath: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
});

const ClientThreadMetaUpdateCommand = Schema.Struct({
  type: Schema.Literal("thread.meta.update"),
  commandId: CommandId,
  threadId: ThreadId,
  title: Schema.optional(TrimmedNonEmptyString),
  modelSelection: Schema.optional(ModelSelection),
  branch: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
});

const ThreadRuntimeModeSetCommand = Schema.Struct({
  type: Schema.Literal("thread.runtime-mode.set"),
  commandId: CommandId,
  threadId: ThreadId,
  runtimeMode: RuntimeMode,
  createdAt: IsoDateTime,
});

const ThreadInteractionModeSetCommand = Schema.Struct({
  type: Schema.Literal("thread.interaction-mode.set"),
  commandId: CommandId,
  threadId: ThreadId,
  interactionMode: ProviderInteractionMode,
  createdAt: IsoDateTime,
});

const ThreadTurnStartBootstrapCreateThread = Schema.Struct({
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  branch: Schema.NullOr(TrimmedNonEmptyString),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
  /** Why an outside agent creates the thread, as on `thread.create`. */
  purpose: Schema.optional(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(THREAD_PURPOSE_MAX_LENGTH))),
  ),
});

const ThreadTurnStartBootstrapPrepareWorktree = Schema.Struct({
  projectCwd: TrimmedNonEmptyString,
  baseBranch: TrimmedNonEmptyString,
  branch: Schema.optional(TrimmedNonEmptyString),
  startFromOrigin: Schema.optional(Schema.Boolean),
});

const ThreadTurnStartBootstrap = Schema.Struct({
  createThread: Schema.optional(ThreadTurnStartBootstrapCreateThread),
  prepareWorktree: Schema.optional(ThreadTurnStartBootstrapPrepareWorktree),
  runSetupScript: Schema.optional(Schema.Boolean),
});

export type ThreadTurnStartBootstrap = typeof ThreadTurnStartBootstrap.Type;

const ClientThreadTurnStartBootstrapCreateThread = Schema.Struct({
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  branch: Schema.NullOr(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
});

const ClientThreadTurnStartBootstrapPrepareWorktree = Schema.Struct({
  baseBranch: TrimmedNonEmptyString,
  branch: Schema.optional(TrimmedNonEmptyString),
  startFromOrigin: Schema.optional(Schema.Boolean),
});

const ClientThreadTurnStartBootstrap = Schema.Struct({
  createThread: Schema.optional(ClientThreadTurnStartBootstrapCreateThread),
  prepareWorktree: Schema.optional(ClientThreadTurnStartBootstrapPrepareWorktree),
  runSetupScript: Schema.optional(Schema.Boolean),
});

export const ThreadTurnStartCommand = Schema.Struct({
  type: Schema.Literal("thread.turn.start"),
  commandId: CommandId,
  threadId: ThreadId,
  message: Schema.Struct({
    messageId: MessageId,
    role: Schema.Literal("user"),
    text: Schema.String,
    attachments: Schema.Array(ChatAttachment).check(
      Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS),
    ),
    /** The live thread of the same project this message came from (slice X4). */
    sourceThreadId: Schema.optional(ThreadId),
    /** Set only by the server's `sendRequests.send`; public dispatch refuses it. */
    personSend: Schema.optional(PersonSend),
  }),
  modelSelection: Schema.optional(ModelSelection),
  titleSeed: Schema.optional(TrimmedNonEmptyString),
  runtimeMode: RuntimeMode.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_RUNTIME_MODE))),
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  bootstrap: Schema.optional(ThreadTurnStartBootstrap),
  sourceProposedPlan: Schema.optional(SourceProposedPlanReference),
  queued: Schema.optional(Schema.Boolean),
  createdAt: IsoDateTime,
});

const ClientThreadTurnStartCommand = Schema.Struct({
  type: Schema.Literal("thread.turn.start"),
  commandId: CommandId,
  threadId: ThreadId,
  message: Schema.Struct({
    messageId: MessageId,
    role: Schema.Literal("user"),
    text: Schema.String,
    attachments: Schema.Array(UploadChatAttachment).check(
      Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS),
    ),
  }),
  modelSelection: Schema.optional(ModelSelection),
  titleSeed: Schema.optional(TrimmedNonEmptyString),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  bootstrap: Schema.optional(ClientThreadTurnStartBootstrap),
  sourceProposedPlan: Schema.optional(SourceProposedPlanReference),
  queued: Schema.optional(Schema.Boolean),
  createdAt: IsoDateTime,
});

const ThreadTurnSteerCommand = Schema.Struct({
  type: Schema.Literal("thread.turn.steer"),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  createdAt: IsoDateTime,
});

const ThreadTurnPromoteCommand = Schema.Struct({
  type: Schema.Literal("thread.turn.promote"),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  createdAt: IsoDateTime,
});

const ThreadTurnInterruptCommand = Schema.Struct({
  type: Schema.Literal("thread.turn.interrupt"),
  commandId: CommandId,
  threadId: ThreadId,
  turnId: Schema.optional(TurnId),
  createdAt: IsoDateTime,
});

const ThreadTurnDeliveryResolveCommand = Schema.Struct({
  type: Schema.Literal("thread.turn-delivery.resolve"),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  action: TurnDeliveryResolutionAction,
  createdAt: IsoDateTime,
});

const ThreadApprovalRespondCommand = Schema.Struct({
  type: Schema.Literal("thread.approval.respond"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: ApprovalRequestId,
  openingActivityId: Schema.optionalKey(Schema.String),
  decision: ProviderApprovalDecision,
  createdAt: IsoDateTime,
});

const ThreadUserInputRespondCommand = Schema.Struct({
  type: Schema.Literal("thread.user-input.respond"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: ApprovalRequestId,
  openingActivityId: Schema.optionalKey(Schema.String),
  answers: ProviderUserInputAnswers,
  disposition: Schema.optionalKey(UserInputResponseDisposition),
  createdAt: IsoDateTime,
});

/**
 * What a checkpoint revert restores (#279): files and conversation (`full`, the default), or
 * the conversation only, which leaves the working tree as it is.
 */
export const CheckpointRevertMode = Schema.Literals(["full", "conversationOnly"]);
export type CheckpointRevertMode = typeof CheckpointRevertMode.Type;

const ThreadCheckpointRevertCommand = Schema.Struct({
  type: Schema.Literal("thread.checkpoint.revert"),
  commandId: CommandId,
  threadId: ThreadId,
  turnCount: NonNegativeInt,
  mode: Schema.optionalKey(CheckpointRevertMode),
  /** `previewCheckpointRevert`'s token, acknowledging what other chats changed. */
  siblingChangesToken: Schema.optionalKey(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
});

const ThreadSessionStopCommand = Schema.Struct({
  type: Schema.Literal("thread.session.stop"),
  commandId: CommandId,
  threadId: ThreadId,
  createdAt: IsoDateTime,
});

/** Compacts the conversation the thread's next message would continue. */
const ThreadCompactCommand = Schema.Struct({
  type: Schema.Literal("thread.compact"),
  commandId: CommandId,
  threadId: ThreadId,
  createdAt: IsoDateTime,
});

const DispatchableClientOrchestrationCommand = Schema.Union([
  ProjectCreateCommand,
  ClientProjectMetaUpdateCommand,
  ProjectDeleteCommand,
  ClientThreadCreateCommand,
  ThreadDeleteCommand,
  ThreadArchiveCommand,
  ThreadUnarchiveCommand,
  ClientThreadMetaUpdateCommand,
  ThreadRuntimeModeSetCommand,
  ThreadInteractionModeSetCommand,
  ThreadTurnStartCommand,
  ThreadTurnSteerCommand,
  ThreadTurnPromoteCommand,
  ThreadTurnInterruptCommand,
  ThreadTurnDeliveryResolveCommand,
  ThreadApprovalRespondCommand,
  ThreadUserInputRespondCommand,
  ThreadCheckpointRevertCommand,
  ThreadSessionStopCommand,
  ThreadCompactCommand,
]);
export type DispatchableClientOrchestrationCommand =
  typeof DispatchableClientOrchestrationCommand.Type;

export const ClientOrchestrationCommand = Schema.Union([
  ProjectCreateCommand,
  ClientProjectMetaUpdateCommand,
  ProjectDeleteCommand,
  ClientThreadCreateCommand,
  ThreadDeleteCommand,
  ThreadArchiveCommand,
  ThreadUnarchiveCommand,
  ClientThreadMetaUpdateCommand,
  ThreadRuntimeModeSetCommand,
  ThreadInteractionModeSetCommand,
  ClientThreadTurnStartCommand,
  ThreadTurnSteerCommand,
  ThreadTurnPromoteCommand,
  ThreadTurnInterruptCommand,
  ThreadTurnDeliveryResolveCommand,
  ThreadApprovalRespondCommand,
  ThreadUserInputRespondCommand,
  ThreadCheckpointRevertCommand,
  ThreadSessionStopCommand,
  ThreadCompactCommand,
]);
export type ClientOrchestrationCommand = typeof ClientOrchestrationCommand.Type;

/** What the provider reported about a turn it failed at the context limit. */
const ThreadContextLimitFacts = Schema.Struct({
  turnId: TurnId,
  /** The provider refused the turn's input before any assistant text, tool call or compaction. */
  beforeOutput: Schema.optional(Schema.Boolean),
  /** `false` when the provider said compacting cannot help. */
  compactable: Schema.optional(Schema.Boolean),
});

const ThreadSessionSetCommand = Schema.Struct({
  type: Schema.Literal("thread.session.set"),
  commandId: CommandId,
  threadId: ThreadId,
  session: OrchestrationSession,
  /** The compaction a running update's turn belongs to; that turn takes no message's marker. */
  compactionId: Schema.optional(TrimmedNonEmptyString),
  /** A failed turn's context-limit facts, which decide an automatic recovery. */
  contextLimit: Schema.optional(ThreadContextLimitFacts),
  createdAt: IsoDateTime,
});

/** Settles a conversation compaction once its outcome is known. */
const ThreadCompactionSettleCommand = Schema.Struct({
  type: Schema.Literal("thread.compaction.settle"),
  commandId: CommandId,
  threadId: ThreadId,
  compactionId: TrimmedNonEmptyString,
  outcome: ThreadCompactionOutcome,
  detail: Schema.optional(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
});

const ThreadMessageAssistantDeltaCommand = Schema.Struct({
  type: Schema.Literal("thread.message.assistant.delta"),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  delta: Schema.String,
  turnId: Schema.optional(TurnId),
  createdAt: IsoDateTime,
});

const ThreadMessageAssistantCompleteCommand = Schema.Struct({
  type: Schema.Literal("thread.message.assistant.complete"),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  turnId: Schema.optional(TurnId),
  createdAt: IsoDateTime,
});

const ThreadReasoningDeltaCommand = Schema.Struct({
  type: Schema.Literal("thread.reasoning.delta"),
  commandId: CommandId,
  threadId: ThreadId,
  reasoningId: OrchestrationReasoningId,
  delta: Schema.String,
  turnId: Schema.optional(TurnId),
  createdAt: IsoDateTime,
});

/** With `text`, the text replaces what streamed; without it, only a streaming entry settles. */
const ThreadReasoningCompleteCommand = Schema.Struct({
  type: Schema.Literal("thread.reasoning.complete"),
  commandId: CommandId,
  threadId: ThreadId,
  reasoningId: OrchestrationReasoningId,
  text: Schema.optional(Schema.String),
  turnId: Schema.optional(TurnId),
  createdAt: IsoDateTime,
});

const ThreadProposedPlanUpsertCommand = Schema.Struct({
  type: Schema.Literal("thread.proposed-plan.upsert"),
  commandId: CommandId,
  threadId: ThreadId,
  proposedPlan: OrchestrationProposedPlan,
  createdAt: IsoDateTime,
});

const ThreadTurnDiffCompleteCommand = Schema.Struct({
  type: Schema.Literal("thread.turn.diff.complete"),
  commandId: CommandId,
  threadId: ThreadId,
  turnId: TurnId,
  completedAt: IsoDateTime,
  checkpointRef: CheckpointRef,
  status: OrchestrationCheckpointStatus,
  files: Schema.Array(OrchestrationCheckpointFile),
  diffAvailable: Schema.optional(Schema.Boolean),
  assistantMessageId: Schema.optional(MessageId),
  checkpointTurnCount: NonNegativeInt,
  createdAt: IsoDateTime,
});

const ThreadActivityAppendCommand = Schema.Struct({
  type: Schema.Literal("thread.activity.append"),
  commandId: CommandId,
  threadId: ThreadId,
  activity: OrchestrationThreadActivity,
  createdAt: IsoDateTime,
});

const ThreadRevertCompleteCommand = Schema.Struct({
  type: Schema.Literal("thread.revert.complete"),
  commandId: CommandId,
  threadId: ThreadId,
  turnCount: NonNegativeInt,
  createdAt: IsoDateTime,
});

const InternalOrchestrationCommand = Schema.Union([
  ThreadTurnPromoteCommand,
  ThreadSessionSetCommand,
  ThreadMessageAssistantDeltaCommand,
  ThreadMessageAssistantCompleteCommand,
  ThreadReasoningDeltaCommand,
  ThreadReasoningCompleteCommand,
  ThreadProposedPlanUpsertCommand,
  ThreadTurnDiffCompleteCommand,
  ThreadActivityAppendCommand,
  ThreadRevertCompleteCommand,
  ThreadCompactionSettleCommand,
]);
export type InternalOrchestrationCommand = typeof InternalOrchestrationCommand.Type;

export const OrchestrationCommand = Schema.Union([
  ProjectCreateCommand,
  ProjectMetaUpdateCommand,
  ProjectDeleteCommand,
  ThreadCreateCommand,
  ThreadDeleteCommand,
  ThreadArchiveCommand,
  ThreadUnarchiveCommand,
  ThreadMetaUpdateCommand,
  ThreadRuntimeModeSetCommand,
  ThreadInteractionModeSetCommand,
  ThreadTurnStartCommand,
  ThreadTurnSteerCommand,
  ThreadTurnInterruptCommand,
  ThreadTurnDeliveryResolveCommand,
  ThreadApprovalRespondCommand,
  ThreadUserInputRespondCommand,
  ThreadCheckpointRevertCommand,
  ThreadSessionStopCommand,
  ThreadCompactCommand,
  InternalOrchestrationCommand,
]);
export type OrchestrationCommand = typeof OrchestrationCommand.Type;

export const OrchestrationEventType = Schema.Literals([
  "project.created",
  "project.meta-updated",
  "project.deleted",
  "thread.created",
  "thread.deleted",
  "thread.archived",
  "thread.unarchived",
  "thread.meta-updated",
  "thread.runtime-mode-set",
  "thread.interaction-mode-set",
  "thread.message-sent",
  "thread.reasoning-sent",
  "thread.turn-start-requested",
  "thread.turn-steer-requested",
  "thread.turn-interrupt-requested",
  "thread.turn-delivery-updated",
  "thread.approval-response-requested",
  "thread.user-input-response-requested",
  "thread.checkpoint-revert-requested",
  "thread.reverted",
  "thread.session-stop-requested",
  "thread.session-set",
  "thread.proposed-plan-upserted",
  "thread.turn-diff-completed",
  "thread.activity-appended",
  "thread.compact-requested",
  "thread.compacted",
]);
export type OrchestrationEventType = typeof OrchestrationEventType.Type;

export const OrchestrationAggregateKind = Schema.Literals(["project", "thread"]);
export type OrchestrationAggregateKind = typeof OrchestrationAggregateKind.Type;
export const OrchestrationActorKind = Schema.Literals(["client", "server", "provider"]);

export const ProjectCreatedPayload = Schema.Struct({
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  repositoryIdentity: Schema.optional(Schema.NullOr(RepositoryIdentity)),
  defaultModelSelection: Schema.NullOr(ModelSelection),
  scripts: Schema.Array(ProjectScript),
  worktreeDiscovery: ProjectWorktreeDiscoveryPolicy.pipe(
    Schema.withDecodingDefault(
      Effect.succeed({
        visibility: "hidden" as const,
        initialPromptDismissedAt: null,
        baselinePaths: [],
      }),
    ),
  ),
  /** The project's review prompt; `""` falls through to the user's and the built-in one. */
  codeReviewPrompt: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});

export const ProjectMetaUpdatedPayload = Schema.Struct({
  projectId: ProjectId,
  title: Schema.optional(TrimmedNonEmptyString),
  workspaceRoot: Schema.optional(TrimmedNonEmptyString),
  repositoryIdentity: Schema.optional(Schema.NullOr(RepositoryIdentity)),
  defaultModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  scripts: Schema.optional(Schema.Array(ProjectScript)),
  worktreeDiscovery: Schema.optional(ProjectWorktreeDiscoveryPolicy),
  codeReviewPrompt: Schema.optional(CodeReviewPrompt),
  updatedAt: IsoDateTime,
});

export const ProjectDeletedPayload = Schema.Struct({
  projectId: ProjectId,
  deletedAt: IsoDateTime,
});

export const ThreadCreatedPayload = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_RUNTIME_MODE))),
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  kind: Schema.optional(ThreadKind),
  hostThreadId: Schema.optional(ThreadId),
  /** A `panel` that is a side chat of its host (#265); sent only when true. */
  sideChat: Schema.optional(Schema.Boolean),
  /** A `panel` started as a code review (#293); sent only when true. */
  codeReview: Schema.optional(Schema.Boolean),
  /** Why an outside agent created the thread; its actor is in the event's metadata. */
  purpose: Schema.optional(Schema.String),
  branch: Schema.NullOr(TrimmedNonEmptyString),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});

export const ThreadDeletedPayload = Schema.Struct({
  threadId: ThreadId,
  deletedAt: IsoDateTime,
});

export const ThreadArchivedPayload = Schema.Struct({
  threadId: ThreadId,
  archivedAt: IsoDateTime,
  updatedAt: IsoDateTime,
});

export const ThreadUnarchivedPayload = Schema.Struct({
  threadId: ThreadId,
  updatedAt: IsoDateTime,
});

export const ThreadMetaUpdatedPayload = Schema.Struct({
  threadId: ThreadId,
  title: Schema.optional(TrimmedNonEmptyString),
  modelSelection: Schema.optional(ModelSelection),
  branch: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  worktreePath: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  updatedAt: IsoDateTime,
});

export const ThreadRuntimeModeSetPayload = Schema.Struct({
  threadId: ThreadId,
  runtimeMode: RuntimeMode,
  updatedAt: IsoDateTime,
});

export const ThreadInteractionModeSetPayload = Schema.Struct({
  threadId: ThreadId,
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  updatedAt: IsoDateTime,
});

export const ThreadMessageSentPayload = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
  role: OrchestrationMessageRole,
  text: Schema.String,
  attachments: Schema.optional(Schema.Array(ChatAttachment)),
  turnId: Schema.NullOr(TurnId),
  streaming: Schema.Boolean,
  resendOf: Schema.optional(MessageId),
  sourceThreadId: Schema.optional(ThreadId),
  personSend: Schema.optional(PersonSend),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});

export const ThreadReasoningSentPayload = Schema.Struct({
  threadId: ThreadId,
  reasoningId: OrchestrationReasoningId,
  text: Schema.String,
  turnId: Schema.NullOr(TurnId),
  streaming: Schema.Boolean,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});

export const ThreadTurnStartRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
  modelSelection: Schema.optional(ModelSelection),
  titleSeed: Schema.optional(TrimmedNonEmptyString),
  runtimeMode: RuntimeMode.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_RUNTIME_MODE))),
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  sourceProposedPlan: Schema.optional(SourceProposedPlanReference),
  createdAt: IsoDateTime,
});

export const ThreadTurnSteerRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
  turnId: TurnId,
  createdAt: IsoDateTime,
});

export const ThreadTurnInterruptRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  turnId: Schema.optional(TurnId),
  createdAt: IsoDateTime,
});

export const ThreadTurnDeliveryUpdatedPayload = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
  delivery: TurnDelivery,
  withdrawn: Schema.optional(Schema.Boolean),
  turnId: Schema.optional(TurnId),
  held: Schema.optional(Schema.Boolean),
  mode: Schema.optional(TurnDeliveryMode),
  updatedAt: IsoDateTime,
});

export const ThreadApprovalResponseRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  requestId: ApprovalRequestId,
  decision: ProviderApprovalDecision,
  createdAt: IsoDateTime,
});

const ThreadUserInputResponseRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  requestId: ApprovalRequestId,
  answers: ProviderUserInputAnswers,
  disposition: Schema.optionalKey(UserInputResponseDisposition),
  createdAt: IsoDateTime,
});

export const ThreadCheckpointRevertRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  turnCount: NonNegativeInt,
  mode: CheckpointRevertMode.pipe(Schema.withDecodingDefault(Effect.succeed("full" as const))),
  siblingChangesToken: Schema.optionalKey(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
});

export const ThreadRevertedPayload = Schema.Struct({
  threadId: ThreadId,
  turnCount: NonNegativeInt,
});

export const ThreadSessionStopRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  createdAt: IsoDateTime,
});

export const ThreadSessionSetPayload = Schema.Struct({
  threadId: ThreadId,
  session: OrchestrationSession,
  /** Set when the running turn is a conversation compaction BiBCode asked for. */
  compactionId: Schema.optional(TrimmedNonEmptyString),
});

export const ThreadProposedPlanUpsertedPayload = Schema.Struct({
  threadId: ThreadId,
  proposedPlan: OrchestrationProposedPlan,
});

export const ThreadTurnDiffCompletedPayload = Schema.Struct({
  threadId: ThreadId,
  turnId: TurnId,
  checkpointTurnCount: NonNegativeInt,
  checkpointRef: CheckpointRef,
  status: OrchestrationCheckpointStatus,
  files: Schema.Array(OrchestrationCheckpointFile),
  diffAvailable: Schema.optional(Schema.Boolean),
  assistantMessageId: Schema.NullOr(MessageId),
  completedAt: IsoDateTime,
});

export const ThreadActivityAppendedPayload = Schema.Struct({
  threadId: ThreadId,
  activity: OrchestrationThreadActivity,
});

export const ThreadCompactRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  compactionId: TrimmedNonEmptyString,
  trigger: ThreadCompactionTrigger,
  failedMessageId: Schema.optional(MessageId),
  createdAt: IsoDateTime,
});

export const ThreadCompactedPayload = Schema.Struct({
  threadId: ThreadId,
  compactionId: TrimmedNonEmptyString,
  outcome: ThreadCompactionOutcome,
  detail: Schema.optional(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
});

export const OrchestrationEventMetadata = Schema.Struct({
  providerTurnId: Schema.optional(TrimmedNonEmptyString),
  providerItemId: Schema.optional(ProviderItemId),
  adapterKey: Schema.optional(TrimmedNonEmptyString),
  requestId: Schema.optional(ApprovalRequestId),
  ingestedAt: Schema.optional(IsoDateTime),
  /** The agent whose command planned this event (slice X1); absent for a person's. */
  actor: Schema.optional(OrchestrationMessageActor),
});
export type OrchestrationEventMetadata = typeof OrchestrationEventMetadata.Type;

const EventBaseFields = {
  sequence: NonNegativeInt,
  eventId: EventId,
  aggregateKind: OrchestrationAggregateKind,
  aggregateId: Schema.Union([ProjectId, ThreadId]),
  occurredAt: IsoDateTime,
  commandId: Schema.NullOr(CommandId),
  causationEventId: Schema.NullOr(EventId),
  correlationId: Schema.NullOr(CommandId),
  metadata: OrchestrationEventMetadata,
} as const;

export const OrchestrationEvent = Schema.Union([
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("project.created"),
    payload: ProjectCreatedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("project.meta-updated"),
    payload: ProjectMetaUpdatedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("project.deleted"),
    payload: ProjectDeletedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.created"),
    payload: ThreadCreatedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.deleted"),
    payload: ThreadDeletedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.archived"),
    payload: ThreadArchivedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.unarchived"),
    payload: ThreadUnarchivedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.meta-updated"),
    payload: ThreadMetaUpdatedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.runtime-mode-set"),
    payload: ThreadRuntimeModeSetPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.interaction-mode-set"),
    payload: ThreadInteractionModeSetPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.message-sent"),
    payload: ThreadMessageSentPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.reasoning-sent"),
    payload: ThreadReasoningSentPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.turn-start-requested"),
    payload: ThreadTurnStartRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.turn-steer-requested"),
    payload: ThreadTurnSteerRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.turn-interrupt-requested"),
    payload: ThreadTurnInterruptRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.turn-delivery-updated"),
    payload: ThreadTurnDeliveryUpdatedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.approval-response-requested"),
    payload: ThreadApprovalResponseRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.user-input-response-requested"),
    payload: ThreadUserInputResponseRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.checkpoint-revert-requested"),
    payload: ThreadCheckpointRevertRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.reverted"),
    payload: ThreadRevertedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.session-stop-requested"),
    payload: ThreadSessionStopRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.session-set"),
    payload: ThreadSessionSetPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.proposed-plan-upserted"),
    payload: ThreadProposedPlanUpsertedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.turn-diff-completed"),
    payload: ThreadTurnDiffCompletedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.activity-appended"),
    payload: ThreadActivityAppendedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.compact-requested"),
    payload: ThreadCompactRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.compacted"),
    payload: ThreadCompactedPayload,
  }),
]);
export type OrchestrationEvent = typeof OrchestrationEvent.Type;

/**
 * The change from the snapshot a subscriber holds to the next one, on the
 * thread's wire (JSON) shape: `set` replaces fields, `unset` removes them, and
 * each `arrays` entry gives the array's new `length` and the `[index, item]`
 * entries that differ. Values stay undecoded here; the client decodes them with
 * the thread's field schemas.
 */
export const OrchestrationThreadPatch = Schema.Struct({
  set: Schema.Record(Schema.String, Schema.Unknown),
  unset: Schema.Array(Schema.String),
  arrays: Schema.Record(
    Schema.String,
    Schema.Struct({
      length: NonNegativeInt,
      changes: Schema.Array(Schema.Tuple([NonNegativeInt, Schema.Unknown])),
    }),
  ),
});
export type OrchestrationThreadPatch = typeof OrchestrationThreadPatch.Type;

/**
 * The server's digest of a thread after a stream item. Opaque to the client, which echoes the last
 * one it applied to resume; it means nothing to another server process.
 */
export const OrchestrationThreadRevision = TrimmedNonEmptyString;
export type OrchestrationThreadRevision = typeof OrchestrationThreadRevision.Type;

export const OrchestrationThreadStreamItem = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("snapshot"),
    snapshot: OrchestrationThreadDetailSnapshot,
    /** Sent to clients that apply patches; older servers omit it. */
    revision: Schema.optional(OrchestrationThreadRevision),
  }),
  Schema.Struct({
    kind: Schema.Literal("event"),
    event: OrchestrationEvent,
  }),
  Schema.Struct({
    kind: Schema.Literal("patch"),
    snapshotSequence: NonNegativeInt,
    patch: OrchestrationThreadPatch,
    revision: Schema.optional(OrchestrationThreadRevision),
  }),
  /** Answers a `resume` whose revision is still current: the client keeps the thread it holds. */
  Schema.Struct({
    kind: Schema.Literal("unchanged"),
    snapshotSequence: NonNegativeInt,
    revision: OrchestrationThreadRevision,
  }),
]);
export type OrchestrationThreadStreamItem = typeof OrchestrationThreadStreamItem.Type;

export const OrchestrationCommandReceiptStatus = Schema.Literals(["accepted", "rejected"]);
export type OrchestrationCommandReceiptStatus = typeof OrchestrationCommandReceiptStatus.Type;

export const TurnCountRange = Schema.Struct({
  fromTurnCount: NonNegativeInt,
  toTurnCount: NonNegativeInt,
}).check(
  Schema.makeFilter(
    (input) =>
      input.fromTurnCount <= input.toTurnCount ||
      new SchemaIssue.InvalidValue(
        { message: "fromTurnCount must be less than or equal to toTurnCount" },
        input.fromTurnCount,
      ),
    { identifier: "OrchestrationTurnDiffRange" },
  ),
);

export const ThreadTurnDiff = TurnCountRange.mapFields(
  Struct.assign({
    threadId: ThreadId,
    diff: Schema.String,
    /** Later files were dropped at the patch cap. An older server omits it: `false`. */
    truncated: Schema.optionalKey(Schema.Boolean),
    /** The `contextLines` Git applied; omitted for Git's default or a stored patch. */
    contextLines: Schema.optionalKey(DiffContextLines),
  }),
  { unsafePreserveChecks: true },
);

export const ProviderSessionRuntimeStatus = Schema.Literals([
  "starting",
  "running",
  "stopped",
  "error",
]);
export type ProviderSessionRuntimeStatus = typeof ProviderSessionRuntimeStatus.Type;

const ProjectionThreadTurnStatus = Schema.Literals([
  "running",
  "completed",
  "interrupted",
  "error",
]);
export type ProjectionThreadTurnStatus = typeof ProjectionThreadTurnStatus.Type;

const ProjectionCheckpointRow = Schema.Struct({
  threadId: ThreadId,
  turnId: TurnId,
  checkpointTurnCount: NonNegativeInt,
  checkpointRef: CheckpointRef,
  status: OrchestrationCheckpointStatus,
  files: Schema.Array(OrchestrationCheckpointFile),
  assistantMessageId: Schema.NullOr(MessageId),
  completedAt: IsoDateTime,
});
export type ProjectionCheckpointRow = typeof ProjectionCheckpointRow.Type;

export const ProjectionPendingApprovalStatus = Schema.Literals(["pending", "resolved"]);
export type ProjectionPendingApprovalStatus = typeof ProjectionPendingApprovalStatus.Type;

export const ProjectionPendingApprovalDecision = Schema.NullOr(ProviderApprovalDecision);
export type ProjectionPendingApprovalDecision = typeof ProjectionPendingApprovalDecision.Type;

export const DispatchResult = Schema.Struct({
  sequence: NonNegativeInt,
  projectId: Schema.optional(ProjectId),
  threadId: Schema.optional(ThreadId),
});
export type DispatchResult = typeof DispatchResult.Type;

export const OrchestrationGetTurnDiffInput = TurnCountRange.mapFields(
  Struct.assign({
    threadId: ThreadId,
    ignoreWhitespace: Schema.optionalKey(Schema.Boolean),
    contextLines: Schema.optionalKey(DiffContextLines),
  }),
  { unsafePreserveChecks: true },
);
export type OrchestrationGetTurnDiffInput = typeof OrchestrationGetTurnDiffInput.Type;

export const OrchestrationGetTurnDiffResult = ThreadTurnDiff;
export type OrchestrationGetTurnDiffResult = typeof OrchestrationGetTurnDiffResult.Type;

export const OrchestrationGetFullThreadDiffInput = Schema.Struct({
  threadId: ThreadId,
  toTurnCount: NonNegativeInt,
  ignoreWhitespace: Schema.optionalKey(Schema.Boolean),
  contextLines: Schema.optionalKey(DiffContextLines),
});
export type OrchestrationGetFullThreadDiffInput = typeof OrchestrationGetFullThreadDiffInput.Type;

export const OrchestrationGetFullThreadDiffResult = ThreadTurnDiff;
export type OrchestrationGetFullThreadDiffResult = typeof OrchestrationGetFullThreadDiffResult.Type;

export const OrchestrationPreviewCheckpointRevertInput = Schema.Struct({
  threadId: ThreadId,
  turnCount: NonNegativeInt,
});
export type OrchestrationPreviewCheckpointRevertInput =
  typeof OrchestrationPreviewCheckpointRevertInput.Type;

/** Why another chat in the checkout keeps a file restore from running now. */
export const CheckpointRevertWritingReason = Schema.Literals([
  "turn",
  "startingTurn",
  "backgroundWork",
  "checkpointPending",
  "unobservable",
  "unmanagedServer",
  "startingSession",
  "unresolvableCheckout",
]);
export type CheckpointRevertWritingReason = typeof CheckpointRevertWritingReason.Type;

/**
 * What a revert would do (#279). Advisory: the server checks everything again under the
 * checkout's lock before it changes anything.
 */
export const OrchestrationPreviewCheckpointRevertResult = Schema.Struct({
  writingSiblings: Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      title: Schema.String,
      reason: CheckpointRevertWritingReason,
    }),
  ),
  /** Every path a file restore rewrites or deletes; empty when no other chat shares the checkout. */
  restoredPaths: Schema.Array(Schema.String),
  siblingChanges: Schema.Struct({
    /** Changed since this chat's last turn, so by someone else. */
    paths: Schema.Array(Schema.String),
    turns: Schema.Array(
      Schema.Struct({
        threadId: ThreadId,
        title: Schema.String,
        turns: NonNegativeInt,
        /** `null` when the turn reported no files (a side chat). */
        files: Schema.NullOr(Schema.Array(Schema.String)),
      }),
    ),
  }),
  /** `null` only when no other chat shares the checkout. */
  siblingChangesToken: Schema.NullOr(Schema.String),
  conversationRewind: Schema.Literals(["available", "filesOnlyProvider", "rewindRestoresFiles"]),
  headFallbackRefused: Schema.Boolean,
});
export type OrchestrationPreviewCheckpointRevertResult =
  typeof OrchestrationPreviewCheckpointRevertResult.Type;

export const OrchestrationReplayEventsInput = Schema.Struct({
  fromSequenceExclusive: NonNegativeInt,
  paged: Schema.optionalKey(Schema.Literal(true)),
});
export type OrchestrationReplayEventsInput = typeof OrchestrationReplayEventsInput.Type;

export const OrchestrationReplayEventsPage = Schema.Struct({
  events: Schema.Array(OrchestrationEvent),
  exhausted: Schema.Boolean,
});
export type OrchestrationReplayEventsPage = typeof OrchestrationReplayEventsPage.Type;

/** A paged request gets a page; an old server ignoring `paged` returns an array,
 * which the caller treats as one exhausted page. */
const OrchestrationReplayEventsResult = Schema.Union([
  Schema.Array(OrchestrationEvent),
  OrchestrationReplayEventsPage,
]);
export type OrchestrationReplayEventsResult = typeof OrchestrationReplayEventsResult.Type;

export const OrchestrationGetThreadHistoryPageInput = Schema.Struct({
  threadId: ThreadId,
  cursor: TrimmedNonEmptyString,
});
export type OrchestrationGetThreadHistoryPageInput =
  typeof OrchestrationGetThreadHistoryPageInput.Type;

/** History rows older than the cursor, newest first, with the full checkpoints of their turns. */
export const OrchestrationThreadHistoryPage = Schema.Struct({
  messages: Schema.Array(OrchestrationMessage),
  activities: Schema.Array(OrchestrationThreadActivity),
  reasoning: Schema.Array(OrchestrationReasoning),
  proposedPlans: Schema.Array(OrchestrationProposedPlan),
  checkpoints: Schema.Array(OrchestrationCheckpointSummary),
  /** The next page's cursor; `null` when nothing is older. */
  cursor: Schema.NullOr(TrimmedNonEmptyString),
  /** History rows still older than this page. */
  olderRows: NonNegativeInt,
});
export type OrchestrationThreadHistoryPage = typeof OrchestrationThreadHistoryPage.Type;

export const OrchestrationGenerateThreadTitleInput = Schema.Struct({
  threadId: ThreadId,
});
export type OrchestrationGenerateThreadTitleInput =
  typeof OrchestrationGenerateThreadTitleInput.Type;

export const OrchestrationGenerateThreadTitleResult = Schema.Struct({
  title: Schema.String,
});
export type OrchestrationGenerateThreadTitleResult =
  typeof OrchestrationGenerateThreadTitleResult.Type;

export const OrchestrationRpcSchemas = {
  dispatchCommand: {
    input: ClientOrchestrationCommand,
    output: DispatchResult,
  },
  generateThreadTitle: {
    input: OrchestrationGenerateThreadTitleInput,
    output: OrchestrationGenerateThreadTitleResult,
  },
  getTurnDiff: {
    input: OrchestrationGetTurnDiffInput,
    output: OrchestrationGetTurnDiffResult,
  },
  getFullThreadDiff: {
    input: OrchestrationGetFullThreadDiffInput,
    output: OrchestrationGetFullThreadDiffResult,
  },
  replayEvents: {
    input: OrchestrationReplayEventsInput,
    output: OrchestrationReplayEventsResult,
  },
  getThreadHistoryPage: {
    input: OrchestrationGetThreadHistoryPageInput,
    output: OrchestrationThreadHistoryPage,
  },
  getArchivedShellSnapshot: {
    input: Schema.Struct({}),
    output: OrchestrationShellSnapshot,
  },
  subscribeThread: {
    input: OrchestrationSubscribeThreadInput,
    output: OrchestrationThreadStreamItem,
  },
  subscribeShell: {
    input: OrchestrationSubscribeShellInput,
    output: OrchestrationShellStreamItem,
  },
  listOlderThreads: {
    input: OrchestrationListOlderThreadsInput,
    output: OrchestrationListOlderThreadsResult,
  },
  getThreadShells: {
    input: OrchestrationGetThreadShellsInput,
    output: OrchestrationGetThreadShellsResult,
  },
  previewCheckpointRevert: {
    input: OrchestrationPreviewCheckpointRevertInput,
    output: OrchestrationPreviewCheckpointRevertResult,
  },
} as const;

export class OrchestrationGetSnapshotError extends Schema.TaggedError<OrchestrationGetSnapshotError>()(
  "OrchestrationGetSnapshotError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationListOlderThreadsError extends Schema.TaggedError<OrchestrationListOlderThreadsError>()(
  "OrchestrationListOlderThreadsError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const PendingRequestDisposition = Schema.Literals([
  "staleRequestSettled",
  "responseInFlight",
]);
export type PendingRequestDisposition = typeof PendingRequestDisposition.Type;

export class OrchestrationDispatchCommandError extends Schema.TaggedError<OrchestrationDispatchCommandError>()(
  "OrchestrationDispatchCommandError",
  {
    message: TrimmedNonEmptyString,
    pendingRequestDisposition: Schema.optional(PendingRequestDisposition),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/** `thread.delete` with `onlyIfUnused` found a message or turn; nothing was deleted. */
export class OrchestrationThreadInUseError extends Schema.TaggedError<OrchestrationThreadInUseError>()(
  "OrchestrationThreadInUseError",
  {
    message: TrimmedNonEmptyString,
    threadId: ThreadId,
  },
) {}

export class OrchestrationGetTurnDiffError extends Schema.TaggedError<OrchestrationGetTurnDiffError>()(
  "OrchestrationGetTurnDiffError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationPreviewCheckpointRevertError extends Schema.TaggedError<OrchestrationPreviewCheckpointRevertError>()(
  "OrchestrationPreviewCheckpointRevertError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationGetFullThreadDiffError extends Schema.TaggedError<OrchestrationGetFullThreadDiffError>()(
  "OrchestrationGetFullThreadDiffError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/** The page cursor is from before a revert of the thread: the window must be opened again. */
export class OrchestrationThreadHistoryStaleError extends Schema.TaggedError<OrchestrationThreadHistoryStaleError>()(
  "OrchestrationThreadHistoryStaleError",
  {
    message: TrimmedNonEmptyString,
  },
) {}

/** A malformed cursor, or a thread that can't be read. */
export class OrchestrationGetThreadHistoryPageError extends Schema.TaggedError<OrchestrationGetThreadHistoryPageError>()(
  "OrchestrationGetThreadHistoryPageError",
  {
    message: TrimmedNonEmptyString,
  },
) {}

export class OrchestrationReplayEventsError extends Schema.TaggedError<OrchestrationReplayEventsError>()(
  "OrchestrationReplayEventsError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
