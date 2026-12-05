import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

/**
 * Client-side id for the first shell opened on a thread. Ids are uniformly
 * `term-N`; there's no "default" intrinsic. Kept as a named constant so callers
 * that want "the primary shell" don't hardcode `"term-1"`.
 */
export const DEFAULT_TERMINAL_ID = "term-1";

export const TERMINAL_COLS_MIN = 1;
export const TERMINAL_COLS_MAX = 1000;
export const TERMINAL_ROWS_MIN = 1;
export const TERMINAL_ROWS_MAX = 500;
export const TERMINAL_SIZE_CLAIM_MAX_LENGTH = 128;

const TrimmedNonEmptyStringSchema = TrimmedNonEmptyString;
const TerminalColsSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(TERMINAL_COLS_MIN)).check(
  Schema.isLessThanOrEqualTo(TERMINAL_COLS_MAX),
);
const TerminalRowsSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(TERMINAL_ROWS_MIN)).check(
  Schema.isLessThanOrEqualTo(TERMINAL_ROWS_MAX),
);
const TerminalIdSchema = TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(128));
const TerminalSizeClaimSchema = TrimmedNonEmptyStringSchema.check(
  Schema.isMaxLength(TERMINAL_SIZE_CLAIM_MAX_LENGTH),
);

export const TerminalSize = Schema.Struct({
  cols: TerminalColsSchema,
  rows: TerminalRowsSchema,
  sizeClaim: Schema.NullOr(TerminalSizeClaimSchema),
  /**
   * Set while `sizeClaim` is null because the owner left several viewers and none has been
   * used since: the size stays un-owned until a window is used, and only this claim's viewer
   * answers the terminal's queries meanwhile. Absent from older servers: every viewer answers.
   */
  replyClaim: Schema.optional(TerminalSizeClaimSchema),
});
export type TerminalSize = typeof TerminalSize.Type;

/**
 * The process a terminal's state belongs to. `boot` names the server instance; `process`
 * grows with every process that instance starts and is never reused, so a client orders
 * two states of one terminal without trusting pids or per-process sequences.
 */
export const TerminalGeneration = Schema.Struct({
  boot: Schema.String.check(Schema.isNonEmpty()).check(Schema.isMaxLength(64)),
  process: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).check(
    Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
  ),
});
export type TerminalGeneration = typeof TerminalGeneration.Type;
const TerminalEnvKeySchema = Schema.String.check(
  Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/),
).check(Schema.isMaxLength(128));
const TerminalEnvValueSchema = Schema.String.check(Schema.isMaxLength(8_192));
const TerminalEnvSchema = Schema.Record(Schema.String, TerminalEnvValueSchema).check(
  Schema.isPropertyNames(TerminalEnvKeySchema),
  Schema.isMaxProperties(128),
);

export const TERMINAL_LAUNCH_EXECUTABLE_MAX_LENGTH = 4_096;
export const TERMINAL_LAUNCH_ARGUMENT_MAX_LENGTH = 8_192;
export const TERMINAL_LAUNCH_ARGUMENT_MAX_COUNT = 64;
export const TERMINAL_LAUNCH_LABEL_MAX_LENGTH = 128;

export const ProviderTerminalActivityLaunch = Schema.Struct({
  driverKind: ProviderDriverKind,
  providerInstanceId: ProviderInstanceId,
});
export type ProviderTerminalActivityLaunch = typeof ProviderTerminalActivityLaunch.Type;

export const TerminalLaunchCommand = Schema.Struct({
  executable: TrimmedNonEmptyStringSchema.check(
    Schema.isMaxLength(TERMINAL_LAUNCH_EXECUTABLE_MAX_LENGTH),
  ),
  args: Schema.Array(
    Schema.String.check(Schema.isMaxLength(TERMINAL_LAUNCH_ARGUMENT_MAX_LENGTH)),
  ).check(Schema.isMaxLength(TERMINAL_LAUNCH_ARGUMENT_MAX_COUNT)),
  label: Schema.optional(
    TrimmedNonEmptyStringSchema.check(Schema.isMaxLength(TERMINAL_LAUNCH_LABEL_MAX_LENGTH)),
  ),
  env: Schema.optional(TerminalEnvSchema),
  activity: Schema.optional(ProviderTerminalActivityLaunch),
});
export type TerminalLaunchCommand = typeof TerminalLaunchCommand.Type;

export const TerminalThreadInput = Schema.Struct({
  threadId: TrimmedNonEmptyStringSchema,
});
export type TerminalThreadInput = typeof TerminalThreadInput.Type;

/** Terminal ids are ALWAYS chosen by the client and sent explicitly — no server-side allocation. */
const TerminalSessionInput = Schema.Struct({
  ...TerminalThreadInput.fields,
  terminalId: TerminalIdSchema,
});
export type TerminalSessionInput = Schema.Codec.Encoded<typeof TerminalSessionInput>;

export const TerminalOpenInput = Schema.Struct({
  ...TerminalSessionInput.fields,
  cwd: TrimmedNonEmptyStringSchema,
  worktreePath: Schema.optional(Schema.NullOr(TrimmedNonEmptyStringSchema)),
  cols: Schema.optional(TerminalColsSchema),
  rows: Schema.optional(TerminalRowsSchema),
  env: Schema.optional(TerminalEnvSchema),
  command: Schema.optional(TerminalLaunchCommand),
  /** Marks a host thread's center panel so every client can adopt it; sticky once set. */
  centerPanel: Schema.optional(Schema.Boolean),
});
export type TerminalOpenInput = typeof TerminalOpenInput.Type;

export const TerminalAttachInput = Schema.Struct({
  ...TerminalSessionInput.fields,
  cwd: Schema.optional(TrimmedNonEmptyStringSchema),
  worktreePath: Schema.optional(Schema.NullOr(TrimmedNonEmptyStringSchema)),
  cols: Schema.optional(TerminalColsSchema),
  rows: Schema.optional(TerminalRowsSchema),
  env: Schema.optional(TerminalEnvSchema),
  command: Schema.optional(TerminalLaunchCommand),
  restartIfNotRunning: Schema.optional(Schema.Boolean),
  sizeClaim: Schema.optional(TerminalSizeClaimSchema),
  /** Same marker as `TerminalOpenInput.centerPanel`, for attaches that create the session. */
  centerPanel: Schema.optional(Schema.Boolean),
});
export type TerminalAttachInput = typeof TerminalAttachInput.Type;

/**
 * Who produced terminal input, for the rule that the window last used sizes the terminal
 * (#348): the size claim of the window a user typed, pasted or clicked in, or `null` for the
 * terminal's own replies to queries. Absent from older clients, whose input all counts as
 * use. Sent only to servers advertising `terminalUserInputClaim`.
 */
const TerminalUserInputClaim = Schema.optional(Schema.NullOr(TerminalSizeClaimSchema));

export const TerminalInputEncoding = Schema.Literals(["utf8", "base64"]);
export type TerminalInputEncoding = typeof TerminalInputEncoding.Type;

export const TerminalWriteInput = Schema.Struct({
  ...TerminalSessionInput.fields,
  data: Schema.String.check(Schema.isNonEmpty()).check(Schema.isMaxLength(65_536)),
  userInputClaim: TerminalUserInputClaim,
  /**
   * Optional payload encoding (`"utf8"` default, or `"base64"` for raw byte-preserving PTY
   * input such as xterm `onBinary` mouse reports). Sent only to servers advertising
   * `terminalBinaryInput` (#461).
   */
  encoding: Schema.optional(TerminalInputEncoding),
});
export type TerminalWriteInput = Schema.Codec.Encoded<typeof TerminalWriteInput>;

const TerminalInputSequence = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).check(
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
);

export const TerminalBeginInput = Schema.Struct({
  ...TerminalSessionInput.fields,
  attachmentSequence: TerminalInputSequence,
});
export type TerminalBeginInput = Schema.Codec.Encoded<typeof TerminalBeginInput>;

export const TerminalInputLease = Schema.Struct({ inputId: TrimmedNonEmptyStringSchema });
export type TerminalInputLease = typeof TerminalInputLease.Type;

export const TerminalPasteStage = Schema.Literals(["chunk", "commit"]);
export type TerminalPasteStage = typeof TerminalPasteStage.Type;

export const TerminalWriteInputFrame = Schema.Struct({
  ...TerminalSessionInput.fields,
  inputId: TrimmedNonEmptyStringSchema,
  sequence: TerminalInputSequence,
  data: Schema.String.check(Schema.isNonEmpty()).check(Schema.isMaxLength(16_384)),
  userInputClaim: TerminalUserInputClaim,
  /**
   * Optional multi-frame bracketed-paste staging marker sent only to servers advertising
   * `terminalPasteAssembly` (#431). `"chunk"` stages into the lease's bounded paste buffer;
   * `"commit"` writes the assembled paste atomically to the PTY.
   */
  pasteStage: Schema.optional(TerminalPasteStage),
  /**
   * Optional payload encoding (`"utf8"` default, or `"base64"` for raw byte-preserving PTY
   * input such as xterm `onBinary` mouse reports). Sent only to servers advertising
   * `terminalBinaryInput` (#461).
   */
  encoding: Schema.optional(TerminalInputEncoding),
});
export type TerminalWriteInputFrame = typeof TerminalWriteInputFrame.Type;

export const TerminalInputAcknowledgement = Schema.Struct({
  inputId: TrimmedNonEmptyStringSchema,
  sequence: TerminalInputSequence,
});
export type TerminalInputAcknowledgement = typeof TerminalInputAcknowledgement.Type;

export const TerminalCancelInput = Schema.Struct({
  ...TerminalSessionInput.fields,
  inputId: TrimmedNonEmptyStringSchema,
});
export type TerminalCancelInput = typeof TerminalCancelInput.Type;

export const TerminalResizeInput = Schema.Struct({
  ...TerminalSessionInput.fields,
  cols: TerminalColsSchema,
  rows: TerminalRowsSchema,
  sizeClaim: Schema.optional(TerminalSizeClaimSchema),
  /**
   * The caller decodes a `TerminalResizeResult`. Without it the server answers `null`: older
   * clients decode this method's result as void, which rejects anything else (#348).
   */
  structuredResult: Schema.optional(Schema.Boolean),
});
export type TerminalResizeInput = Schema.Codec.Encoded<typeof TerminalResizeInput>;

/**
 * What a resize request did. `applied` and `unchanged` are each answered by a `resized`
 * event at `sequence` on the requester's claimed attach stream, behind the output already
 * queued for it; the other outcomes changed nothing and publish nothing. An `unchanged`
 * answer carries another size than the request when the PTY refused that size on every
 * retry: then nothing new is published, and `sequence` names the size already published.
 */
const CanonicalTerminalResizeOutcome = Schema.Literals([
  "applied",
  "unchanged",
  "sessionMissing",
  "claimNotRegistered",
  "processAbsent",
  "generationInvalidated",
]);
const isCanonicalTerminalResizeOutcome = Schema.is(CanonicalTerminalResizeOutcome);
/**
 * A newer server's outcome decodes as `claimNotRegistered`: the request changed nothing, so
 * the client neither waits for an acknowledgement nor sends the same size again until the
 * server's state changes. Encoding stays strict.
 */
export const TerminalResizeOutcome = Schema.String.pipe(
  Schema.decodeTo(
    CanonicalTerminalResizeOutcome,
    SchemaTransformation.transformEffect({
      decode: (value) =>
        Effect.succeed(
          isCanonicalTerminalResizeOutcome(value) ? value : ("claimNotRegistered" as const),
        ),
      encode: (value) => Effect.succeed(value),
    }),
  ),
);
export type TerminalResizeOutcome = typeof TerminalResizeOutcome.Type;

/**
 * The size the server holds after a resize request that set `structuredResult`; older
 * servers answer `null`.
 */
export const TerminalResizeResult = Schema.Struct({
  outcome: TerminalResizeOutcome,
  /** Absent only when the session is missing. */
  size: Schema.NullOr(TerminalSize),
  generation: Schema.NullOr(TerminalGeneration),
  /** The sequence of the last size event published, the acknowledgement's when there is one. */
  sequence: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type TerminalResizeResult = typeof TerminalResizeResult.Type;

export const TerminalClearInput = TerminalSessionInput;
export type TerminalClearInput = Schema.Codec.Encoded<typeof TerminalClearInput>;

export const TerminalRestartInput = Schema.Struct({
  ...TerminalSessionInput.fields,
  cwd: TrimmedNonEmptyStringSchema,
  worktreePath: Schema.optional(Schema.NullOr(TrimmedNonEmptyStringSchema)),
  cols: TerminalColsSchema,
  rows: TerminalRowsSchema,
  env: Schema.optional(TerminalEnvSchema),
  command: Schema.optional(TerminalLaunchCommand),
});
export type TerminalRestartInput = typeof TerminalRestartInput.Type;

export const TerminalCloseInput = Schema.Struct({
  ...TerminalThreadInput.fields,
  terminalId: Schema.optional(TerminalIdSchema),
  deleteHistory: Schema.optional(Schema.Boolean),
});
export type TerminalCloseInput = typeof TerminalCloseInput.Type;

export const TerminalSessionStatus = Schema.Literals(["starting", "running", "exited", "error"]);
export type TerminalSessionStatus = typeof TerminalSessionStatus.Type;

export const TerminalConsoleTheme = Schema.Literals(["light", "dark"]);
export type TerminalConsoleTheme = typeof TerminalConsoleTheme.Type;

export const TerminalSessionSnapshot = Schema.Struct({
  threadId: Schema.String.check(Schema.isNonEmpty()),
  terminalId: Schema.String.check(Schema.isNonEmpty()),
  cwd: Schema.String.check(Schema.isNonEmpty()),
  worktreePath: Schema.NullOr(TrimmedNonEmptyStringSchema),
  status: TerminalSessionStatus,
  pid: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))),
  history: Schema.String,
  exitCode: Schema.NullOr(Schema.Int),
  exitSignal: Schema.NullOr(Schema.Int),
  /** Palette applied to a persistent native console when the PTY was spawned. */
  consoleTheme: Schema.optional(TerminalConsoleTheme),
  /** Server-computed display title (idle shell vs subprocess command). */
  label: Schema.String.check(Schema.isMaxLength(128)),
  updatedAt: Schema.String,
  sequence: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  /** Applied PTY size; absent on older servers. */
  size: Schema.optional(TerminalSize),
  /** The process this state belongs to, kept after it exits; absent on older servers. */
  generation: Schema.optional(TerminalGeneration),
  oscColorResponderActive: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** First-attachment grant: one startup-history reply pass, issued only before any claim, or a claimed stream surviving a restart, has consumed it. */
  firstAttachmentGrant: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
});
export type TerminalSessionSnapshot = typeof TerminalSessionSnapshot.Type;

/**
 * An AI Terminal agent's state as its observer last reported it, for the left panel.
 * `unavailable`: no observer reports this agent (an unsupported provider or platform, or one
 * that could not be prepared), so it is never shown as working or done.
 */
export const TerminalAgentStatusState = Schema.Literals([
  "working",
  "blocked",
  "waiting",
  "done",
  "unavailable",
]);
export type TerminalAgentStatusState = typeof TerminalAgentStatusState.Type;

export const TerminalAgentStatus = Schema.Struct({
  state: TerminalAgentStatusState,
  /** The turn that ended failed, or the agent exited with an error. */
  failed: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /**
   * How old the observation was on the server's clock when the summary was built; absent
   * before the observer reported anything. A client ages the status from its own receipt.
   */
  ageMs: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  /** When the observer reported it, on the server's clock: changes with every new report. */
  observedAt: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
  /**
   * The agent finished its turn and its CLI waits for a prompt: only a done state the observer
   * reported, never a fresh or exited agent. Absent means not ready.
   */
  readyForPrompt: Schema.optional(Schema.Boolean),
});
export type TerminalAgentStatus = typeof TerminalAgentStatus.Type;

export const TerminalSummary = Schema.Struct({
  threadId: Schema.String.check(Schema.isNonEmpty()),
  terminalId: Schema.String.check(Schema.isNonEmpty()),
  cwd: Schema.String.check(Schema.isNonEmpty()),
  worktreePath: Schema.NullOr(TrimmedNonEmptyStringSchema),
  status: TerminalSessionStatus,
  pid: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))),
  exitCode: Schema.NullOr(Schema.Int),
  exitSignal: Schema.NullOr(Schema.Int),
  /** Palette applied to a persistent native console when the PTY was spawned. */
  consoleTheme: Schema.optional(TerminalConsoleTheme),
  hasRunningSubprocess: Schema.Boolean,
  /** Server-computed display title (idle shell vs subprocess command). */
  label: Schema.String.check(Schema.isMaxLength(128)),
  updatedAt: Schema.String,
  /** True when the session is a host thread's center panel; false on older servers. */
  centerPanel: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Launch command the session was started with, when it was started with one. */
  command: Schema.optional(TerminalLaunchCommand),
  /** An AI Terminal's agent state; absent for a plain shell and on older servers. */
  agentStatus: Schema.optional(TerminalAgentStatus),
});
export type TerminalSummary = typeof TerminalSummary.Type;

const TerminalMetadataSnapshotEvent = Schema.Struct({
  type: Schema.Literal("snapshot"),
  terminals: Schema.Array(TerminalSummary),
});

const TerminalMetadataUpsertEvent = Schema.Struct({
  type: Schema.Literal("upsert"),
  terminal: TerminalSummary,
});

/** Only `closed` means a client closed the session; absent on older servers. */
export const TerminalRemovalReason = Schema.Literals(["closed", "restarted", "shutdown"]);
export type TerminalRemovalReason = typeof TerminalRemovalReason.Type;

const TerminalMetadataRemoveEvent = Schema.Struct({
  type: Schema.Literal("remove"),
  threadId: Schema.String.check(Schema.isNonEmpty()),
  terminalId: Schema.String.check(Schema.isNonEmpty()),
  reason: Schema.optional(TerminalRemovalReason),
});

export const TerminalMetadataStreamEvent = Schema.Union([
  TerminalMetadataSnapshotEvent,
  TerminalMetadataUpsertEvent,
  TerminalMetadataRemoveEvent,
]);
export type TerminalMetadataStreamEvent = typeof TerminalMetadataStreamEvent.Type;

const TerminalEventBaseSchema = Schema.Struct({
  threadId: Schema.String.check(Schema.isNonEmpty()),
  terminalId: Schema.String.check(Schema.isNonEmpty()),
  sequence: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});

const TerminalStartedEvent = Schema.Struct({
  ...TerminalEventBaseSchema.fields,
  type: Schema.Literal("started"),
  snapshot: TerminalSessionSnapshot,
});

const TerminalOutputEvent = Schema.Struct({
  ...TerminalEventBaseSchema.fields,
  type: Schema.Literal("output"),
  data: Schema.String,
});

const TerminalResizedEvent = Schema.Struct({
  ...TerminalEventBaseSchema.fields,
  size: TerminalSize,
  type: Schema.Literal("resized"),
});

const TerminalExitedEvent = Schema.Struct({
  ...TerminalEventBaseSchema.fields,
  type: Schema.Literal("exited"),
  exitCode: Schema.NullOr(Schema.Int),
  exitSignal: Schema.NullOr(Schema.Int),
  /** The process that exited; absent on older servers. */
  generation: Schema.optional(TerminalGeneration),
});

const TerminalClosedEvent = Schema.Struct({
  ...TerminalEventBaseSchema.fields,
  type: Schema.Literal("closed"),
  /**
   * At or above every process the closed session had. A close an attachment reports after
   * falling behind carries one too, so a client applies it by generation, not by sequence.
   * Absent on older servers.
   */
  generation: Schema.optional(TerminalGeneration),
});

const TerminalErrorEvent = Schema.Struct({
  ...TerminalEventBaseSchema.fields,
  type: Schema.Literal("error"),
  message: Schema.String.check(Schema.isNonEmpty()),
});

const TerminalClearedEvent = Schema.Struct({
  ...TerminalEventBaseSchema.fields,
  type: Schema.Literal("cleared"),
});

const TerminalRestartedEvent = Schema.Struct({
  ...TerminalEventBaseSchema.fields,
  type: Schema.Literal("restarted"),
  snapshot: TerminalSessionSnapshot,
});

const TerminalActivityEvent = Schema.Struct({
  ...TerminalEventBaseSchema.fields,
  type: Schema.Literal("activity"),
  hasRunningSubprocess: Schema.Boolean,
  label: Schema.String.check(Schema.isMaxLength(128)),
});

export const TerminalEvent = Schema.Union([
  TerminalStartedEvent,
  TerminalOutputEvent,
  TerminalExitedEvent,
  TerminalClosedEvent,
  TerminalErrorEvent,
  TerminalClearedEvent,
  TerminalRestartedEvent,
  TerminalActivityEvent,
]);
export type TerminalEvent = typeof TerminalEvent.Type;

const TerminalAttachSnapshotEvent = Schema.Struct({
  type: Schema.Literal("snapshot"),
  snapshot: TerminalSessionSnapshot,
  /**
   * The server's catch-up after its stream fell behind: the same attachment and process, so
   * only the transcript is replaced. Absent on the first snapshot of an attachment.
   */
  resync: Schema.optionalKey(Schema.Boolean),
});

export const TerminalAttachStreamEvent = Schema.Union([
  TerminalAttachSnapshotEvent,
  TerminalOutputEvent,
  TerminalExitedEvent,
  TerminalClosedEvent,
  TerminalErrorEvent,
  TerminalClearedEvent,
  TerminalRestartedEvent,
  TerminalActivityEvent,
  TerminalResizedEvent,
]);
export type TerminalAttachStreamEvent = typeof TerminalAttachStreamEvent.Type;

export class TerminalCwdNotFoundError extends Schema.TaggedError<TerminalCwdNotFoundError>()(
  "TerminalCwdNotFoundError",
  {
    cwd: Schema.String,
  },
) {
  override get message() {
    return `Terminal cwd does not exist: ${this.cwd}`;
  }
}

export class TerminalCwdNotDirectoryError extends Schema.TaggedError<TerminalCwdNotDirectoryError>()(
  "TerminalCwdNotDirectoryError",
  {
    cwd: Schema.String,
  },
) {
  override get message() {
    return `Terminal cwd is not a directory: ${this.cwd}`;
  }
}

export class TerminalCwdStatError extends Schema.TaggedError<TerminalCwdStatError>()(
  "TerminalCwdStatError",
  {
    cwd: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `Failed to access terminal cwd: ${this.cwd}`;
  }
}

export const TerminalCwdError = Schema.Union([
  TerminalCwdNotFoundError,
  TerminalCwdNotDirectoryError,
  TerminalCwdStatError,
]);
export type TerminalCwdError = typeof TerminalCwdError.Type;

export const TERMINAL_CLOSE_ERROR_REASON_MAX_LENGTH = 512;

export class TerminalCloseError extends Schema.TaggedError<TerminalCloseError>()(
  "TerminalCloseError",
  {
    reason: Schema.String.check(Schema.isNonEmpty()).check(
      Schema.isMaxLength(TERMINAL_CLOSE_ERROR_REASON_MAX_LENGTH),
    ),
  },
) {
  override get message() {
    return this.reason;
  }
}

export const TERMINAL_SPAWN_ERROR_REASON_MAX_LENGTH = 512;

export class TerminalSpawnError extends Schema.TaggedError<TerminalSpawnError>()(
  "TerminalSpawnError",
  {
    reason: Schema.String.check(Schema.isNonEmpty()).check(
      Schema.isMaxLength(TERMINAL_SPAWN_ERROR_REASON_MAX_LENGTH),
    ),
  },
) {
  override get message() {
    return this.reason;
  }
}

export class TerminalHistoryError extends Schema.TaggedError<TerminalHistoryError>()(
  "TerminalHistoryError",
  {
    operation: Schema.Literals(["read", "truncate", "migrate"]),
    threadId: Schema.String,
    terminalId: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return `Failed to ${this.operation} terminal history for thread: ${this.threadId}, terminal: ${this.terminalId}`;
  }
}

export class TerminalSessionLookupError extends Schema.TaggedError<TerminalSessionLookupError>()(
  "TerminalSessionLookupError",
  {
    threadId: Schema.String,
    terminalId: Schema.String,
  },
) {
  override get message() {
    return `Unknown terminal thread: ${this.threadId}, terminal: ${this.terminalId}`;
  }
}

export class TerminalNotRunningError extends Schema.TaggedError<TerminalNotRunningError>()(
  "TerminalNotRunningError",
  {
    threadId: Schema.String,
    terminalId: Schema.String,
  },
) {
  override get message() {
    return `Terminal is not running for thread: ${this.threadId}, terminal: ${this.terminalId}`;
  }
}

export class TerminalWriteError extends Schema.TaggedError<TerminalWriteError>()(
  "TerminalWriteError",
  {
    threadId: Schema.String,
    terminalId: Schema.String,
    terminalPid: Schema.Finite,
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `Failed to write to terminal for thread: ${this.threadId}, terminal: ${this.terminalId}, PID: ${this.terminalPid}`;
  }
}

export class TerminalResizeError extends Schema.TaggedError<TerminalResizeError>()(
  "TerminalResizeError",
  {
    threadId: Schema.String,
    terminalId: Schema.String,
    terminalPid: Schema.Finite,
    cols: TerminalColsSchema,
    rows: TerminalRowsSchema,
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `Failed to resize terminal for thread: ${this.threadId}, terminal: ${this.terminalId}, PID: ${this.terminalPid} to ${this.cols}x${this.rows}`;
  }
}

export class TerminalInputError extends Schema.TaggedError<TerminalInputError>()(
  "TerminalInputError",
  { code: Schema.Literals(["closed", "sequence", "capacity", "write"]), message: Schema.String },
) {}

export const TerminalError = Schema.Union([
  TerminalCwdError,
  TerminalCloseError,
  TerminalSpawnError,
  TerminalHistoryError,
  TerminalSessionLookupError,
  TerminalNotRunningError,
  TerminalWriteError,
  TerminalResizeError,
]);
export type TerminalError = typeof TerminalError.Type;
