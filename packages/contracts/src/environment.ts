import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { RemoteUpdateSupport } from "./remoteUpdate.ts";

export const ExecutionEnvironmentPlatformOs = Schema.Literals([
  "darwin",
  "linux",
  "windows",
  "unknown",
]);
export type ExecutionEnvironmentPlatformOs = typeof ExecutionEnvironmentPlatformOs.Type;

export const ExecutionEnvironmentPlatformArch = Schema.Literals(["arm64", "x64", "other"]);
export type ExecutionEnvironmentPlatformArch = typeof ExecutionEnvironmentPlatformArch.Type;

export const ExecutionEnvironmentPlatform = Schema.Struct({
  os: ExecutionEnvironmentPlatformOs,
  arch: ExecutionEnvironmentPlatformArch,
});
export type ExecutionEnvironmentPlatform = typeof ExecutionEnvironmentPlatform.Type;

export const ExecutionEnvironmentCapabilities = Schema.Struct({
  attachmentStaging: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  repositoryIdentity: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  worktreeCatalog: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  worktreeCatalogRefreshReason: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  vcsStatusSummary: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  gitManagerReads: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  gitManagerCommitSearch: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  gitManagerSetUpstream: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  gitManagerBranchCompare: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  gitManagerCommitOperations: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  gitManagerBranchSyncOperations: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  gitManagerStashMergeOperations: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  gitManagerMergeIntoOperations: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  gitManagerPartialStaging: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  gitManagerRewriteOperations: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  gitManagerTagOperations: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  gitManagerWorktreeLifecycle: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  gitManagerStashKeepIndex: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  gitManagerReflog: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  gitManagerRepoOverview: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  gitManagerLiveSignal: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  gitManagerPullRequests: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Stacked request actions honor reviewed target and source branches before publication. */
  gitPullRequestBranchSelection: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  pullRequestsReads: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  pullRequestsMutations: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Every Pipelines read: list, get, getJob, getJobLog, readSnapshot and subscribe. */
  pipelinesReads: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** `pipelines.runAction`. */
  pipelinesMutations: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  activityProtocolVersion: Schema.NullOr(Schema.Literal(2)).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  remoteUpdateControl: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** The server reports update progress, `bootId` and `updater.activeWork`. */
  remoteUpdateProgress: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  terminalOrderedInput: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** `terminal.writeInput` accepts optional `pasteStage` (`"chunk"` | `"commit"`) to assemble multi-frame bracketed pastes atomically before writing to the PTY (#431). */
  terminalPasteAssembly: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** `terminal.write` and `terminal.writeInput` accept optional `encoding: "base64"` for raw byte-preserving binary PTY input (#461). */
  terminalBinaryInput: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  terminalSizeOwnership: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Terminal writes and input frames accept `userInputClaim` (#348). */
  terminalUserInputClaim: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /**
   * A released size waits, un-owned, for a window to be used, and `replyClaim` names the window
   * that answers queries meanwhile (#348).
   */
  terminalSizeHandOver: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** `terminal.stageImagePaste` turns a pasted clipboard image into a server file path. */
  terminalImagePaste: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** `git.runStackedAction` accepts `pullRequestOptions` and reports `pr.warning`. */
  pullRequestCreateOptions: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  vcsCloneReattach: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** `server.getProfilerStatus` and `server.reportProfilerClientBatch`, and `enableProfiler`. */
  profiler: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** `server.downloadDiagnosticLogs`: the diagnostic bundle over RPC (#194). */
  diagnosticLogs: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** `diagnostics.reportStorageTimeout`: content-free browser IndexedDB deadline diagnostics (#448). */
  storageTimeoutDiagnostics: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** `device.*` methods, the device media socket, and `enableDevicePreviews`. */
  devicePreviews: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** `device.refreshCatalog` reruns device discovery past its cache (#169). */
  deviceCatalogRefresh: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** `agentSessions.listForThread` and `agentSessions.openInPanel`: History's terminal sessions (#141). */
  cliSessionHistory: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** `preview.tunnelOpen`, `preview.tunnelWrite` and `preview.tunnelClose` (#69). */
  previewTunnels: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** `thread.checkpoint.revert` takes `mode` and `siblingChangesToken`, and `orchestration.previewCheckpointRevert` exists (#279). */
  conversationOnlyRewind: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** `review.listDiffTools` and `review.openDiffTool`: the Diff panel's **Open with**. */
  reviewDiffTools: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Webhooks offer `input.requested` and `input.resolved` (the Questions events). */
  webhookQuestionEvents: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** `webhooks.upsert` takes `bearerToken`, and `webhooks.list` reports `bearerTokenSet`. */
  webhookBearerToken: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** `webhooks.upsert` takes `statusKinds`, and `webhooks.list` reports it. */
  webhookStatusKinds: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** `worktree.createPanel` takes `sideChat`: a panel seeded with its host's messages (#265). */
  sideChats: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** `worktree.createPanel` takes `codeReview`: a review panel that offers no Implement (#293). */
  codeReviews: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** A Codex code review panel never asks and runs in Codex's read-only sandbox (#376). */
  readOnlyCodexReviews: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** `thread.delete` takes `onlyIfUnused` and refuses a used thread (#265). */
  threadDeleteOnlyIfUnused: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** The `agentMessaging.enabled` setting and the agent messaging tools exist. */
  agentMessaging: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** `server.subscribeHostMetrics`: the host's CPU, memory and volumes (#292). */
  hostMetrics: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** `sendRequests.*`: a person's request to a specific agent. */
  sendRequests: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** `auth.renewSession` and `auth.confirmSessionRenewal`: two-phase sliding renewal for E2EE paired sessions. */
  sessionRenewal: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Per-environment consent setting controlling whether host provider usage metrics are readable (`server.getProviderUsage`). */
  usageAccess: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Server supports opt-in Antigravity usage access with forced `--settings` slash-command override and 5-minute server floor (#452). */
  antigravityUsageAccess: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
});
export type ExecutionEnvironmentCapabilities = typeof ExecutionEnvironmentCapabilities.Type;

export const REMOTE_PROTOCOL_VERSION = 1;
export const MIN_COMPATIBLE_REMOTE_PROTOCOL = 1;

export const ExecutionEnvironmentDescriptor = Schema.Struct({
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
  platform: ExecutionEnvironmentPlatform,
  serverVersion: TrimmedNonEmptyString,
  storageInstanceId: Schema.NullOr(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** Random for each server start; never persisted and never a storage identity. */
  bootId: Schema.NullOr(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  remoteUpdateSupport: Schema.NullOr(RemoteUpdateSupport).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  remoteProtocolVersion: NonNegativeInt.pipe(Schema.withDecodingDefault(Effect.succeed(0))),
  minCompatibleRemoteProtocol: NonNegativeInt.pipe(Schema.withDecodingDefault(Effect.succeed(0))),
  capabilities: ExecutionEnvironmentCapabilities,
});
export type ExecutionEnvironmentDescriptor = typeof ExecutionEnvironmentDescriptor.Type;

export const EnvironmentConnectionState = Schema.Literals([
  "connecting",
  "connected",
  "disconnected",
  "error",
]);
export type EnvironmentConnectionState = typeof EnvironmentConnectionState.Type;

export const RepositoryIdentityLocator = Schema.Struct({
  source: Schema.Literal("git-remote"),
  remoteName: TrimmedNonEmptyString,
  remoteUrl: TrimmedNonEmptyString,
});
export type RepositoryIdentityLocator = typeof RepositoryIdentityLocator.Type;

export const RepositoryIdentity = Schema.Struct({
  canonicalKey: TrimmedNonEmptyString,
  locator: RepositoryIdentityLocator,
  rootPath: Schema.optionalKey(TrimmedNonEmptyString),
  displayName: Schema.optionalKey(TrimmedNonEmptyString),
  provider: Schema.optionalKey(TrimmedNonEmptyString),
  owner: Schema.optionalKey(TrimmedNonEmptyString),
  name: Schema.optionalKey(TrimmedNonEmptyString),
});
export type RepositoryIdentity = typeof RepositoryIdentity.Type;

export const ScopedProjectRef = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
});
export type ScopedProjectRef = typeof ScopedProjectRef.Type;

export const ScopedThreadRef = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
});
export type ScopedThreadRef = typeof ScopedThreadRef.Type;

export const ScopedThreadSessionRef = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
});
export type ScopedThreadSessionRef = typeof ScopedThreadSessionRef.Type;
