import {
  EnvironmentAuthorizationError,
  EnvironmentId,
  type ExecutionEnvironmentDescriptor,
  type RemotePairingCodePayload,
  WS_METHODS,
} from "@bibcode/contracts";
import { classifyPairingEndpoint } from "@bibcode/shared/advertisedEndpoint";
import {
  PairingCodeParseError,
  PairingCodeUnsupportedVersionError,
  parsePairingCode,
} from "@bibcode/shared/pairingCode";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { RpcClientError } from "effect/rpc";

import { e2eeSocketUrl } from "../authorization/remote.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";
import { deriveWsBaseUrl, normalizeHttpBaseUrl } from "../environment/endpoint.ts";
import * as Persistence from "../platform/persistence.ts";
import * as RpcSession from "../rpc/session.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
} from "./catalog.ts";
import { computeCompatVerdict } from "./compat.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import { mapRemoteEnvironmentError } from "./errors.ts";
import {
  BearerConnectionTarget,
  type ConnectionAttemptError,
  type PreparedConnection,
} from "./model.ts";
import { isDesktopLocalConnectionId } from "./presentation.ts";
import * as EnvironmentRegistry from "./registry.ts";
import { remoteEnvironmentId } from "./remoteIdentity.ts";
import { storageIdentityTargetKey } from "./storageIdentity.ts";

export type PairingAddFailureReason =
  | "unreachable"
  | "host-identity-mismatch"
  | "pairing-rejected"
  | "incompatible"
  | "duplicate-storage-identity"
  | "local-persistence-failed";

export class PairingAddError extends Schema.TaggedError<PairingAddError>()("PairingAddError", {
  reason: Schema.Literals([
    "unreachable",
    "host-identity-mismatch",
    "pairing-rejected",
    "incompatible",
    "duplicate-storage-identity",
    "local-persistence-failed",
  ]),
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

export class PairingLoopbackAcknowledgementRequiredError extends Schema.TaggedError<PairingLoopbackAcknowledgementRequiredError>()(
  "PairingLoopbackAcknowledgementRequiredError",
  { endpoint: Schema.String },
) {
  override get message(): string {
    return "This pairing code points at the host itself. Confirm you reach it through a tunnel (e.g. SSH port forwarding), then try again.";
  }
}

export class PairingIdentityChangeConfirmationRequiredError extends Schema.TaggedError<PairingIdentityChangeConfirmationRequiredError>()(
  "PairingIdentityChangeConfirmationRequiredError",
  {
    targetEnvironmentId: EnvironmentId,
    label: Schema.String,
    reason: Schema.Literals(["host-key-changed", "legacy-identity-unpinned"]),
    previousHostKey: Schema.NullOr(Schema.String),
    nextHostKey: Schema.String,
    previousStorageInstanceId: Schema.NullOr(Schema.String),
    nextStorageInstanceId: Schema.String,
  },
) {
  override get message(): string {
    return this.reason === "host-key-changed"
      ? `${this.label} is presenting a different host key than the one previously saved. Confirm before replacing it.`
      : `${this.label} has no pinned host identity yet. Confirm before pinning this host identity and key.`;
  }
}

export class PairingRePairUnsupportedTargetError extends Schema.TaggedError<PairingRePairUnsupportedTargetError>()(
  "PairingRePairUnsupportedTargetError",
  {
    environmentId: EnvironmentId,
    reason: Schema.Literals(["not-found", "not-bearer"]),
  },
) {
  override get message(): string {
    return this.reason === "not-found"
      ? "This saved remote server is no longer available."
      : "Only saved remote servers paired with a pairing code can be paired again.";
  }
}

export interface VerifyPairingCodeInput {
  readonly code: string;
  readonly label?: string;
  readonly allowLoopbackTunnel?: boolean;
}

export interface RePairSavedBearerServerOptions {
  readonly confirmIdentityChange?: boolean;
  readonly allowLoopbackTunnel?: boolean;
}

const POST_BOOTSTRAP_IDENTITY_MISMATCH_DETAIL =
  "The server behind this endpoint does not match the pairing code.";
const postBootstrapPersistenceError = (target: string): PairingAddError =>
  new PairingAddError({
    reason: "local-persistence-failed",
    detail: `The device credential was created, but ${target} could not be saved locally.`,
  });
const isPairingCodeParseError = Schema.is(PairingCodeParseError);
const isPairingCodeUnsupportedVersionError = Schema.is(PairingCodeUnsupportedVersionError);
const isPairingAddError = Schema.is(PairingAddError);
const isRpcClientError = Schema.is(RpcClientError.RpcClientError);
const isEnvironmentAuthorizationError = Schema.is(EnvironmentAuthorizationError);
const LEGACY_CONFIRMATION_UNSUPPORTED_DEFECT = `Unknown request tag: ${WS_METHODS.authConfirmPairing}`;

type PairingConfirmationFailureDisposition = "rollback" | "verify-authority";

const classifyPairingConfirmationFailure = (
  cause: Cause.Cause<unknown>,
  pairingConfirmationRequired: boolean,
  loopbackEndpoint: boolean,
): PairingConfirmationFailureDisposition => {
  if (cause.reasons.length !== 1) return "verify-authority";
  const reason = cause.reasons[0]!;
  if (Cause.isInterruptReason(reason)) return "verify-authority";
  if (Cause.isFailReason(reason)) {
    // On-host grants are already active and carry no pending-confirmation
    // capability. A scope denial does not invalidate that delivered credential;
    // verify it through the supervisor without broadening server permissions.
    if (
      loopbackEndpoint &&
      !pairingConfirmationRequired &&
      isEnvironmentAuthorizationError(reason.error) &&
      reason.error.requiredScope === "access:write"
    ) {
      return "verify-authority";
    }
    return isRpcClientError(reason.error) ? "verify-authority" : "rollback";
  }
  if (Cause.isDieReason(reason) && reason.defect === LEGACY_CONFIRMATION_UNSUPPORTED_DEFECT) {
    return pairingConfirmationRequired ? "rollback" : "verify-authority";
  }
  return "verify-authority";
};

const pairingConfirmationFailure = (cause: Cause.Cause<unknown>): PairingAddError => {
  const failure = Cause.squash(cause);
  return new PairingAddError({
    reason: "local-persistence-failed",
    detail: `The local connection was saved, but the server could not confirm pairing: ${failure instanceof Error ? failure.message : String(failure)}`,
  });
};

const PAIRING_BEARER_PROOF_TIMEOUT_MS = 30_000;

type PairingBearerProof = "authenticated" | "rejected" | "inconclusive";

/** Blocked reasons that conclusively refute the saved credential. */
const CONCLUSIVE_BEARER_REJECTIONS: ReadonlySet<string> = new Set([
  "authentication",
  "host-identity",
  "storage-changed",
]);

/**
 * The freshly registered supervisor connects with the saved credential, so
 * its state is the bearer proof — pairing opens no additional verification
 * socket. Bounded and interruptible.
 */
const pairingBearerProof = (
  registry: EnvironmentRegistry.EnvironmentRegistry["Service"],
  environmentId: EnvironmentId,
): Effect.Effect<PairingBearerProof> =>
  registry.stateChanges(environmentId).pipe(
    Stream.filterMap((state) => {
      if (state.phase === "connected") {
        return Result.succeed("authenticated" as const);
      }
      if (
        state.phase === "blocked" &&
        state.lastFailure !== null &&
        state.lastFailure._tag === "ConnectionBlockedError" &&
        CONCLUSIVE_BEARER_REJECTIONS.has(state.lastFailure.reason)
      ) {
        return Result.succeed("rejected" as const);
      }
      return Result.failVoid;
    }),
    Stream.runHead,
    Effect.timeoutOption(Duration.millis(PAIRING_BEARER_PROOF_TIMEOUT_MS)),
    Effect.map((outcome): PairingBearerProof =>
      Option.isSome(outcome) && Option.isSome(outcome.value) ? outcome.value.value : "inconclusive",
    ),
    Effect.orElseSucceed((): PairingBearerProof => "inconclusive"),
  );

const classifyAttemptError = (error: ConnectionAttemptError): PairingAddError => {
  if (error._tag === "ConnectionBlockedError" && error.reason === "host-identity") {
    return new PairingAddError({ reason: "host-identity-mismatch", detail: error.detail });
  }
  if (
    error._tag === "ConnectionBlockedError" &&
    (error.reason === "authentication" || error.reason === "permission")
  ) {
    return new PairingAddError({ reason: "pairing-rejected", detail: error.detail });
  }
  return new PairingAddError({ reason: "unreachable", detail: error.detail });
};

const parsePayload = (
  code: string,
): Effect.Effect<
  RemotePairingCodePayload,
  PairingCodeParseError | PairingCodeUnsupportedVersionError
> =>
  Effect.try({
    try: () => parsePairingCode(code),
    catch: (cause) =>
      isPairingCodeUnsupportedVersionError(cause)
        ? cause
        : isPairingCodeParseError(cause)
          ? cause
          : new PairingCodeParseError({ detail: String(cause) }),
  });

const isPairingIdentityChangeConfirmationRequiredError = Schema.is(
  PairingIdentityChangeConfirmationRequiredError,
);
const isPairingRePairUnsupportedTargetError = Schema.is(PairingRePairUnsupportedTargetError);

const parsePairingCodeAndEndpoint = Effect.fn(
  "clientRuntime.connection.pairingAdd.parsePairingCodeAndEndpoint",
)(function* (code: string, allowLoopbackTunnel: boolean | undefined) {
  const payload = yield* parsePayload(code);
  switch (classifyPairingEndpoint(payload.endpoint)) {
    case "unconnectable":
      return yield* new PairingAddError({
        reason: "unreachable",
        detail: `The pairing endpoint ${payload.endpoint} is not a connectable address.`,
      });
    case "loopback":
      if (allowLoopbackTunnel !== true) {
        return yield* new PairingLoopbackAcknowledgementRequiredError({
          endpoint: payload.endpoint,
        });
      }
      break;
    case "private-network":
    case "public":
      break;
  }
  const httpBaseUrl = yield* Effect.try({
    try: () => normalizeHttpBaseUrl(payload.endpoint),
    catch: () =>
      new PairingAddError({
        reason: "unreachable",
        detail: `The pairing endpoint ${payload.endpoint} is not a valid HTTP URL.`,
      }),
  });
  return { payload, httpBaseUrl };
});

const fetchCompatibleDescriptor = Effect.fn(
  "clientRuntime.connection.pairingAdd.fetchCompatibleDescriptor",
)(function* (httpBaseUrl: string) {
  const descriptor = yield* fetchRemoteEnvironmentDescriptor({ httpBaseUrl }).pipe(
    Effect.mapError((error) => {
      const mapped = mapRemoteEnvironmentError(error);
      return new PairingAddError({ reason: "unreachable", detail: mapped.message });
    }),
  );
  const verdict = computeCompatVerdict(descriptor);
  if (verdict.kind === "server-too-old" || verdict.kind === "client-too-old") {
    return yield* new PairingAddError({
      reason: "incompatible",
      detail:
        verdict.kind === "server-too-old"
          ? `${descriptor.label} runs a protocol older than this app supports. Update the server.`
          : `${descriptor.label} requires a newer app. Update this app.`,
    });
  }
  return descriptor;
});

const verifyPairingSession = Effect.fn("clientRuntime.connection.pairingAdd.verifyPairingSession")(
  function* (options: {
    readonly session: RpcSession.RpcSession;
    readonly descriptor: ExecutionEnvironmentDescriptor;
    readonly expectedStorageInstanceId: string;
    readonly environmentId: EnvironmentId;
  }) {
    yield* options.session.ready;
    const authenticated = yield* options.session.e2eeAuthenticated;
    if (authenticated === null || authenticated.credential === undefined) {
      return yield* new PairingAddError({
        reason: "pairing-rejected",
        detail: "The host did not return a device credential.",
      });
    }
    if (
      authenticated.storageInstanceId !== options.expectedStorageInstanceId ||
      (authenticated.environmentId !== undefined &&
        authenticated.environmentId !== options.descriptor.environmentId)
    ) {
      return yield* new PairingAddError({
        reason: "host-identity-mismatch",
        detail: POST_BOOTSTRAP_IDENTITY_MISMATCH_DETAIL,
      });
    }
    const config = yield* options.session.initialConfig;
    if (
      config.environment.environmentId !== options.descriptor.environmentId ||
      config.environment.storageInstanceId !== options.expectedStorageInstanceId
    ) {
      return yield* new PairingAddError({
        reason: "host-identity-mismatch",
        detail: POST_BOOTSTRAP_IDENTITY_MISMATCH_DETAIL,
      });
    }
    return {
      credential: authenticated.credential,
      expiresAt: authenticated.expiresAt ?? null,
      environmentId: options.environmentId,
      storageInstanceId: authenticated.storageInstanceId,
      pairingConfirmationRequired: authenticated.pairingConfirmationRequired === true,
    };
  },
);

const confirmPairingStep = Effect.fn("clientRuntime.connection.pairingAdd.confirmPairingStep")(
  function* (options: {
    readonly session: RpcSession.RpcSession;
    readonly registry: EnvironmentRegistry.EnvironmentRegistry["Service"];
    readonly environmentId: EnvironmentId;
    readonly endpoint: string;
    readonly pairingConfirmationRequired: boolean;
    readonly markAuthorityOwned: () => void;
    readonly rollbackLocalWrites: () => Effect.Effect<ReadonlyArray<string>>;
  }) {
    const confirmed = yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const confirmation = yield* restore(
          options.session.client[WS_METHODS.authConfirmPairing]({}),
        ).pipe(Effect.exit);
        if (confirmation._tag === "Failure") {
          const disposition = classifyPairingConfirmationFailure(
            confirmation.cause,
            options.pairingConfirmationRequired,
            classifyPairingEndpoint(options.endpoint) === "loopback",
          );
          if (disposition === "rollback") {
            return yield* pairingConfirmationFailure(confirmation.cause);
          }
          // Ambiguous: the confirmation may have committed server-side,
          // so removing/reverting the durable local credential is no longer safe.
          // Wake the supervisor inside this uninterruptible section so an
          // interrupt cannot leave a re-paired environment stuck at desired=false.
          options.markAuthorityOwned();
          yield* options.registry.retryNow(options.environmentId);
          return false;
        }
        options.markAuthorityOwned();
        yield* options.registry.retryNow(options.environmentId);
        return true;
      }),
    );

    // Interruptible from here on. The supervisor connecting with the saved
    // credential is the bearer proof, so pairing opens no extra socket.
    if (!confirmed) {
      const proof = yield* pairingBearerProof(options.registry, options.environmentId);
      if (proof === "rejected") {
        const cleanupFailures = yield* options.rollbackLocalWrites();
        const cleanupDetail =
          cleanupFailures.length === 0
            ? ""
            : ` Local cleanup also failed: ${cleanupFailures.join("; ")}.`;
        return yield* new PairingAddError({
          reason: "pairing-rejected",
          detail: `The server rejected the paired credential before confirmation completed; the one-time code was consumed, so generate a new pairing code and pair again.${cleanupDetail}`,
        });
      }
    }
  },
);

export const verifyAndAddPairingCode = Effect.fn(
  "clientRuntime.connection.pairingAdd.verifyAndAddPairingCode",
)(function* (input: VerifyPairingCodeInput) {
  const { payload, httpBaseUrl } = yield* parsePairingCodeAndEndpoint(
    input.code,
    input.allowLoopbackTunnel,
  );
  const label = input.label?.trim() || payload.name;

  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const identities = yield* Persistence.AcceptedStorageIdentityStore;
  const entries = yield* SubscriptionRef.get(registry.entries);
  // Keyed by the host's storage instance id, never by the environment id it
  // declares: every server calls itself "local", so that id collides with the
  // client's own Local environment and with every other saved remote.
  const environmentId = remoteEnvironmentId(payload.storageInstanceId);
  for (const entry of entries.values()) {
    const accepted = yield* identities.get(storageIdentityTargetKey(entry.target));
    if (Option.isSome(accepted) && accepted.value === payload.storageInstanceId) {
      return yield* new PairingAddError({
        reason: "duplicate-storage-identity",
        detail: `${entry.target.label} already uses this server's storage identity.`,
      });
    }
  }

  const descriptor = yield* fetchCompatibleDescriptor(httpBaseUrl);

  const saved = entries.get(environmentId);
  if (saved !== undefined) {
    return yield* new PairingAddError({
      reason: "duplicate-storage-identity",
      detail: `${saved.target.label} is already saved.`,
    });
  }

  const sessions = yield* RpcSession.RpcSessionFactory;
  const connectionId = `bearer:${environmentId}`;
  const target = new BearerConnectionTarget({
    environmentId,
    label,
    connectionId,
    serverEnvironmentId: descriptor.environmentId,
  });
  const prepared: PreparedConnection = {
    environmentId,
    label,
    descriptor,
    httpBaseUrl,
    socketUrl: e2eeSocketUrl(deriveWsBaseUrl(httpBaseUrl)),
    httpAuthorization: null,
    e2ee: {
      hostKey: payload.hostKey,
      auth: { kind: "pairing", token: payload.token },
    },
    target,
  };
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const session = yield* sessions.connect(prepared);
      const verified = yield* verifyPairingSession({
        session,
        descriptor,
        expectedStorageInstanceId: payload.storageInstanceId,
        environmentId,
      });
      const registration = new BearerConnectionRegistration({
        target,
        profile: new BearerConnectionProfile({
          connectionId,
          environmentId: verified.environmentId,
          label,
          httpBaseUrl,
          wsBaseUrl: deriveWsBaseUrl(httpBaseUrl),
          hostKey: payload.hostKey,
          expiresAt: verified.expiresAt,
        }),
        credential: new BearerConnectionCredential({
          token: verified.credential,
          expiresAt: verified.expiresAt,
        }),
      });
      const identity = {
        targetKey: storageIdentityTargetKey(target),
        storageInstanceId: verified.storageInstanceId,
      };
      let registrationWritten = false;
      let identityWritten = false;
      let previousStorageInstanceId: string | null = null;
      let authorityOwned = false;
      let cleanupCompleted = false;

      const rollbackLocalWrites = () =>
        Effect.gen(function* () {
          const cleanupFailures: string[] = [];
          if (identityWritten) {
            const failure = yield* identities
              .rollbackAcceptance(identity, previousStorageInstanceId)
              .pipe(
                Effect.match({
                  onFailure: (cause) => `identity cleanup failed: ${cause.message}`,
                  onSuccess: () => null,
                }),
              );
            if (failure !== null) cleanupFailures.push(failure);
          }
          if (registrationWritten) {
            const failure = yield* registry.rollbackRegistration(registration).pipe(
              Effect.match({
                onFailure: (cause) => `registration cleanup failed: ${cause.message}`,
                onSuccess: () => null,
              }),
            );
            if (failure !== null) cleanupFailures.push(failure);
          }
          cleanupCompleted = true;
          return cleanupFailures;
        });

      const persistAndConfirm = Effect.gen(function* () {
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            yield* registry
              .register(registration)
              .pipe(Effect.mapError(() => postBootstrapPersistenceError("the server connection")));
            registrationWritten = true;
          }),
        );
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            previousStorageInstanceId = yield* identities
              .transition(identity.targetKey, (currentStorageInstanceId) => ({
                result: currentStorageInstanceId,
                mutation: {
                  _tag: "Set" as const,
                  storageInstanceId: identity.storageInstanceId,
                },
              }))
              .pipe(Effect.mapError(() => postBootstrapPersistenceError("the server identity")));
            identityWritten = true;
          }),
        );
        yield* confirmPairingStep({
          session,
          registry,
          environmentId: verified.environmentId,
          endpoint: payload.endpoint,
          pairingConfirmationRequired: verified.pairingConfirmationRequired,
          markAuthorityOwned: () => {
            authorityOwned = true;
          },
          rollbackLocalWrites,
        });
        return registration.target.environmentId as EnvironmentId;
      });

      return yield* persistAndConfirm.pipe(
        Effect.catch((error) =>
          authorityOwned
            ? Effect.fail(error)
            : Effect.gen(function* () {
                const cleanupFailures = yield* rollbackLocalWrites();
                const cleanupDetail =
                  cleanupFailures.length === 0
                    ? " No partial local writes from this attempt remain."
                    : ` Local cleanup also failed: ${cleanupFailures.join("; ")}.`;
                return yield* new PairingAddError({
                  reason: "local-persistence-failed",
                  detail: `${error.detail}${cleanupDetail}`,
                });
              }),
        ),
        Effect.ensuring(
          Effect.suspend(() =>
            authorityOwned || cleanupCompleted
              ? Effect.void
              : rollbackLocalWrites().pipe(Effect.ignore),
          ),
        ),
      );
    }),
  ).pipe(
    Effect.mapError((error) => (isPairingAddError(error) ? error : classifyAttemptError(error))),
  );
});

export const rePairSavedBearerServer = Effect.fn(
  "clientRuntime.connection.pairingAdd.rePairSavedBearerServer",
)(function* (
  targetEnvironmentId: EnvironmentId,
  pairingCode: string,
  options?: RePairSavedBearerServerOptions,
) {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const identities = yield* Persistence.AcceptedStorageIdentityStore;
  const entries = yield* SubscriptionRef.get(registry.entries);
  const existingEntry = entries.get(targetEnvironmentId);
  if (existingEntry === undefined) {
    return yield* new PairingRePairUnsupportedTargetError({
      environmentId: targetEnvironmentId,
      reason: "not-found",
    });
  }
  if (
    existingEntry.target._tag !== "BearerConnectionTarget" ||
    isDesktopLocalConnectionId(existingEntry.target.connectionId) ||
    Option.isNone(existingEntry.profile) ||
    existingEntry.profile.value._tag !== "BearerConnectionProfile"
  ) {
    return yield* new PairingRePairUnsupportedTargetError({
      environmentId: targetEnvironmentId,
      reason: "not-bearer",
    });
  }
  const existingTarget = existingEntry.target;
  const existingProfile = existingEntry.profile.value;
  const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
  const existingCredentialOption = yield* credentials.get(existingTarget.connectionId).pipe(
    Effect.mapError(
      (error) =>
        new PairingAddError({
          reason: "local-persistence-failed",
          detail: error.detail,
        }),
    ),
  );
  const expectedCredentialToken =
    Option.isSome(existingCredentialOption) &&
    existingCredentialOption.value._tag === "BearerConnectionCredential"
      ? existingCredentialOption.value.token
      : undefined;

  const { payload, httpBaseUrl } = yield* parsePairingCodeAndEndpoint(
    pairingCode,
    options?.allowLoopbackTunnel,
  );

  const targetKey = storageIdentityTargetKey(existingTarget);
  const acceptedOption = yield* identities.get(targetKey);
  const previousAccepted = Option.getOrNull(acceptedOption);
  if (previousAccepted !== null && previousAccepted !== payload.storageInstanceId) {
    return yield* new PairingAddError({
      reason: "host-identity-mismatch",
      detail: "This pairing code belongs to a different host.",
    });
  }
  if (previousAccepted === null) {
    for (const otherEntry of entries.values()) {
      if (otherEntry.target.environmentId === targetEnvironmentId) continue;
      const otherAccepted = yield* identities.get(storageIdentityTargetKey(otherEntry.target));
      if (
        (Option.isSome(otherAccepted) && otherAccepted.value === payload.storageInstanceId) ||
        otherEntry.target.environmentId === remoteEnvironmentId(payload.storageInstanceId)
      ) {
        return yield* new PairingAddError({
          reason: "duplicate-storage-identity",
          detail: `${otherEntry.target.label} already uses this server's storage identity.`,
        });
      }
    }
  }

  const previousHostKey = existingProfile.hostKey;
  if (options?.confirmIdentityChange !== true) {
    if (previousAccepted === null || previousHostKey === null) {
      return yield* new PairingIdentityChangeConfirmationRequiredError({
        targetEnvironmentId,
        label: existingTarget.label,
        reason: "legacy-identity-unpinned",
        previousHostKey,
        nextHostKey: payload.hostKey,
        previousStorageInstanceId: previousAccepted,
        nextStorageInstanceId: payload.storageInstanceId,
      });
    }
    if (previousHostKey !== payload.hostKey) {
      return yield* new PairingIdentityChangeConfirmationRequiredError({
        targetEnvironmentId,
        label: existingTarget.label,
        reason: "host-key-changed",
        previousHostKey,
        nextHostKey: payload.hostKey,
        previousStorageInstanceId: previousAccepted,
        nextStorageInstanceId: payload.storageInstanceId,
      });
    }
  }

  const descriptor = yield* fetchCompatibleDescriptor(httpBaseUrl);
  const sessions = yield* RpcSession.RpcSessionFactory;
  const prepared: PreparedConnection = {
    environmentId: targetEnvironmentId,
    label: existingTarget.label,
    descriptor,
    httpBaseUrl,
    socketUrl: e2eeSocketUrl(deriveWsBaseUrl(httpBaseUrl)),
    httpAuthorization: null,
    e2ee: {
      hostKey: payload.hostKey,
      auth: { kind: "pairing", token: payload.token },
    },
    target: new BearerConnectionTarget({
      ...existingTarget,
      serverEnvironmentId: descriptor.environmentId,
    }),
  };

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const session = yield* sessions.connect(prepared);
      const verified = yield* verifyPairingSession({
        session,
        descriptor,
        expectedStorageInstanceId: payload.storageInstanceId,
        environmentId: targetEnvironmentId,
      });
      const identity = {
        targetKey,
        storageInstanceId: verified.storageInstanceId,
      };
      let previousSnapshot: Persistence.ConnectionReplacementResult["previous"] = null;
      let previousDesired: boolean | undefined = undefined;
      let replacedWritten = false;
      let identityWritten = false;
      let identityAppliedAtomically = false;
      let previousStorageInstanceId: string | null = previousAccepted;
      let authorityOwned = false;
      let cleanupCompleted = false;

      // Safe compensation restores the prior saved entry conditionally via
      // `replaceBearerConnection` (never deleting the saved entry with add-flow
      // `rollbackRegistration`, preserving concurrent renames, and respecting
      // concurrent deletions or newer replacements).
      const restorePreviousSavedServer = () =>
        Effect.gen(function* () {
          const cleanupFailures: string[] = [];
          if (identityWritten && !identityAppliedAtomically) {
            const failure = yield* identities
              .rollbackAcceptance(identity, previousStorageInstanceId)
              .pipe(
                Effect.match({
                  onFailure: (cause) => `identity cleanup failed: ${cause.message}`,
                  onSuccess: () => null,
                }),
              );
            if (failure !== null) cleanupFailures.push(failure);
          }
          if (replacedWritten && previousSnapshot !== null) {
            const snapshot = previousSnapshot;
            const failure = yield* registry
              .replaceBearerConnection(
                {
                  environmentId: targetEnvironmentId,
                  expectedConnectionId: snapshot.target.connectionId,
                  serverEnvironmentId: snapshot.target.serverEnvironmentId,
                  httpBaseUrl: snapshot.profile.httpBaseUrl,
                  wsBaseUrl: snapshot.profile.wsBaseUrl,
                  hostKey: snapshot.profile.hostKey,
                  expiresAt: snapshot.profile.expiresAt,
                  credential: snapshot.credential,
                  expectedHostKey: payload.hostKey,
                  expectedCredentialToken: verified.credential,
                  ...(identityAppliedAtomically && previousAccepted !== identity.storageInstanceId
                    ? {
                        nextAcceptedIdentity: {
                          targetKey,
                          expectedStorageInstanceId: identity.storageInstanceId,
                          storageInstanceId: previousStorageInstanceId,
                        },
                      }
                    : {}),
                },
                previousDesired !== undefined ? { desired: previousDesired } : undefined,
              )
              .pipe(
                Effect.match({
                  onFailure: (cause) => `saved server restore failed: ${cause.message}`,
                  onSuccess: () => null,
                }),
              );
            if (failure !== null) cleanupFailures.push(failure);
          }
          cleanupCompleted = true;
          return cleanupFailures;
        });

      const persistAndConfirm = Effect.gen(function* () {
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const result = yield* registry
              .replaceBearerConnection(
                {
                  environmentId: targetEnvironmentId,
                  expectedConnectionId: existingTarget.connectionId,
                  expectedHostKey: previousHostKey,
                  ...(expectedCredentialToken !== undefined ? { expectedCredentialToken } : {}),
                  expectedAcceptedIdentity: {
                    targetKey,
                    storageInstanceId: previousAccepted,
                  },
                  ...(previousAccepted !== identity.storageInstanceId
                    ? {
                        nextAcceptedIdentity: {
                          targetKey,
                          expectedStorageInstanceId: previousAccepted,
                          storageInstanceId: identity.storageInstanceId,
                        },
                      }
                    : {}),
                  serverEnvironmentId: descriptor.environmentId,
                  httpBaseUrl,
                  wsBaseUrl: deriveWsBaseUrl(httpBaseUrl),
                  hostKey: payload.hostKey,
                  expiresAt: verified.expiresAt,
                  credential: new BearerConnectionCredential({
                    token: verified.credential,
                    expiresAt: verified.expiresAt,
                  }),
                },
                { desired: false },
              )
              .pipe(Effect.mapError(() => postBootstrapPersistenceError("the server connection")));
            if (!result.replaced || result.previous === null) {
              return yield* new PairingAddError({
                reason: "local-persistence-failed",
                detail:
                  "The saved server was removed or modified concurrently before pairing could update it.",
              });
            }
            previousSnapshot = result.previous;
            previousDesired = result.previousDesired;
            replacedWritten = true;
            if (result.acceptedIdentityUpdated === true) {
              identityAppliedAtomically = true;
              identityWritten = previousAccepted !== identity.storageInstanceId;
            }
          }),
        );
        if (previousAccepted !== identity.storageInstanceId && !identityAppliedAtomically) {
          yield* Effect.uninterruptible(
            Effect.gen(function* () {
              type IdentityTransitionOutcome =
                | { readonly accepted: true; readonly previous: string | null }
                | { readonly accepted: false; readonly current: string | null };
              const transition = yield* identities
                .transition<IdentityTransitionOutcome>(
                  identity.targetKey,
                  (currentStorageInstanceId) =>
                    currentStorageInstanceId === previousAccepted
                      ? {
                          result: {
                            accepted: true as const,
                            previous: currentStorageInstanceId,
                          },
                          mutation: {
                            _tag: "Set" as const,
                            storageInstanceId: identity.storageInstanceId,
                          },
                        }
                      : {
                          result: {
                            accepted: false as const,
                            current: currentStorageInstanceId,
                          },
                          mutation: { _tag: "Keep" as const },
                        },
                )
                .pipe(Effect.mapError(() => postBootstrapPersistenceError("the server identity")));
              if (!transition.accepted) {
                return yield* new PairingAddError({
                  reason: "local-persistence-failed",
                  detail:
                    "This server's host identity changed concurrently before pairing could save it. Start Pair again with fresh confirmation.",
                });
              }
              previousStorageInstanceId = transition.previous;
              identityWritten = true;
            }),
          );
        }
        yield* confirmPairingStep({
          session,
          registry,
          environmentId: targetEnvironmentId,
          endpoint: payload.endpoint,
          pairingConfirmationRequired: verified.pairingConfirmationRequired,
          markAuthorityOwned: () => {
            authorityOwned = true;
          },
          rollbackLocalWrites: restorePreviousSavedServer,
        });
        return targetEnvironmentId;
      });

      return yield* persistAndConfirm.pipe(
        Effect.catch((error) =>
          authorityOwned
            ? Effect.fail(error)
            : Effect.gen(function* () {
                const cleanupFailures = yield* restorePreviousSavedServer();
                const cleanupDetail =
                  cleanupFailures.length === 0
                    ? " Your saved server entry was kept intact."
                    : ` Local cleanup also failed: ${cleanupFailures.join("; ")}.`;
                return yield* new PairingAddError({
                  reason: "local-persistence-failed",
                  detail: `${error.detail}${cleanupDetail}`,
                });
              }),
        ),
        Effect.ensuring(
          Effect.suspend(() =>
            authorityOwned || cleanupCompleted
              ? Effect.void
              : restorePreviousSavedServer().pipe(Effect.ignore),
          ),
        ),
      );
    }),
  ).pipe(
    Effect.mapError((error) =>
      isPairingAddError(error) ||
      isPairingIdentityChangeConfirmationRequiredError(error) ||
      isPairingRePairUnsupportedTargetError(error)
        ? error
        : classifyAttemptError(error),
    ),
  );
});
