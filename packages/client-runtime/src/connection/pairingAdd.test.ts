import {
  EnvironmentId,
  EnvironmentAuthorizationError,
  MIN_COMPATIBLE_REMOTE_PROTOCOL,
  REMOTE_PROTOCOL_VERSION,
  type ExecutionEnvironmentDescriptor,
  type RemotePairingCodePayload,
  type ServerConfig,
  WS_METHODS,
} from "@bibcode/contracts";
import {
  PairingCodeParseError,
  PairingCodeUnsupportedVersionError,
  encodePairingCode,
} from "@bibcode/shared/pairingCode";
import { makeTestExecutionEnvironmentCapabilities } from "@bibcode/shared/testSupport";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { RpcClientError } from "effect/rpc";
import * as Socket from "effect/socket/Socket";

import { remoteHttpClientLayer } from "../rpc/http.ts";
import * as RpcSession from "../rpc/session.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as Persistence from "../platform/persistence.ts";
import {
  type ConnectionCatalogDocument,
  EMPTY_CONNECTION_CATALOG_DOCUMENT,
  compareAndSwapProfileExpiresAtInCatalog,
  registerConnectionInCatalog,
  relabelConnectionInCatalog,
  removeCatalogValue,
  removeConnectionFromCatalog,
  removeConnectionRegistrationFromCatalog,
  replaceCatalogValue,
  replaceConnectionInCatalog,
  replaceSavedConnectionCredential,
} from "../platform/storageDocument.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  type BearerConnectionRegistration,
  type ConnectionCatalogEntry,
  type ConnectionRegistration,
  SshConnectionProfile,
} from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import * as ConnectionDriver from "./driver.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
  ConnectionTransientError,
  type ConnectionAttemptError,
  type PreparedConnection,
  type SupervisorConnectionPhase,
  type SupervisorConnectionState,
} from "./model.ts";
import {
  PairingAddError,
  PairingIdentityChangeConfirmationRequiredError,
  PairingLoopbackAcknowledgementRequiredError,
  PairingRePairUnsupportedTargetError,
  rePairSavedBearerServer,
  verifyAndAddPairingCode,
} from "./pairingAdd.ts";
import * as ConnectionProfileStore from "./profileStore.ts";
import * as EnvironmentRegistry from "./registry.ts";
import { EnvironmentSelection } from "./selection.ts";
import { storageIdentityTargetKey, verifyPreparedStorageIdentity } from "./storageIdentity.ts";
import * as ConnectionWakeups from "./wakeups.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-paired");
/** What the client keys the saved entry by: derived from the host's store. */
const SAVED_ENVIRONMENT_ID = EnvironmentId.make(`remote:3f2f6a52-6f5f-4f4e-9d38-0a1e2ac21d11`);
const STORAGE_IDENTITY = "3f2f6a52-6f5f-4f4e-9d38-0a1e2ac21d11";
const HOST_KEY = "HcMLXPPBHFNvcbHrCVMH-DMh49rd5AGCzSCqAVJ49hM";

const validPayload = (overrides?: Partial<RemotePairingCodePayload>): RemotePairingCodePayload => ({
  v: 1,
  endpoint: "http://192.168.1.20:3773",
  name: "AI-SERVER",
  token: "BCDFGHJKMNPQ",
  hostKey: HOST_KEY,
  reach: "another-device",
  storageInstanceId: STORAGE_IDENTITY,
  ...overrides,
});

const descriptor = (
  overrides?: Partial<ExecutionEnvironmentDescriptor>,
): ExecutionEnvironmentDescriptor => ({
  environmentId: ENVIRONMENT_ID,
  label: "Paired environment",
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.0.0-test",
  storageInstanceId: STORAGE_IDENTITY,
  bootId: null,
  remoteUpdateSupport: null,
  remoteProtocolVersion: REMOTE_PROTOCOL_VERSION,
  minCompatibleRemoteProtocol: MIN_COMPATIBLE_REMOTE_PROTOCOL,
  capabilities: makeTestExecutionEnvironmentCapabilities({ repositoryIdentity: true }),
  ...overrides,
});

interface HarnessOptions {
  readonly descriptor?: ExecutionEnvironmentDescriptor;
  readonly descriptorFailure?: boolean;
  readonly connectionFailures?: Array<ConnectionAttemptError>;
  readonly entries?: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
  readonly savedCredentials?: ReadonlyMap<string, BearerConnectionCredential>;
  readonly accepted?: ReadonlyMap<string, string>;
  readonly authenticatedStorageInstanceId?: string;
  readonly authenticatedEnvironmentId?: EnvironmentId;
  readonly authenticatedExpiresAt?: string;
  readonly pairingConfirmationRequired?: boolean;
  readonly configEnvironmentId?: EnvironmentId;
  readonly configStorageInstanceId?: string;
  readonly registrationPersistenceFailure?: boolean;
  readonly identityPersistenceFailure?: boolean;
  readonly registrationRemovalFailure?: boolean;
  readonly replacePersistenceFailure?: boolean;
  readonly identityRollbackFailure?: boolean;
  readonly identityRollbackInterruptOnce?: boolean;
  readonly confirmationFailure?: boolean;
  readonly confirmationDefect?: unknown;
  readonly confirmationRpcError?: RpcClientError.RpcClientError;
  readonly confirmationInterrupted?: boolean;
  readonly concurrentIdentityBeforeConfirmationFailure?: string;
  readonly concurrentRenameBeforeConfirmation?: string;
  readonly concurrentRemoveBeforeConfirmation?: boolean;
  readonly supervisorStates?: ReadonlyArray<SupervisorConnectionState>;
  readonly supervisorStatesHang?: boolean;
  readonly pauseAfterRegistrationCommit?: boolean;
  readonly pauseAfterIdentityCommit?: boolean;
  readonly descriptorForUrl?: (url: string) => ExecutionEnvironmentDescriptor;
  readonly beforeIdentityTransition?: (
    targetKey: string,
    accepted: Map<string, string>,
  ) => Effect.Effect<void>;
  readonly beforeSessionResult?: (
    prepared: PreparedConnection,
  ) => Effect.Effect<
    { readonly storageInstanceId: string; readonly credential: string } | undefined
  >;
}

const makeHarness = Effect.fn("TestPairingAdd.makeHarness")(function* (
  options: HarnessOptions = {},
) {
  const currentDescriptor = options.descriptor ?? descriptor();
  const httpCalls: string[] = [];
  const registrations: ConnectionRegistration[] = [];
  const acceptedIdentities: Persistence.AcceptedStorageIdentity[] = [];
  const preparedConnections: PreparedConnection[] = [];
  const entries = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
    options.entries ?? new Map(),
  );
  const savedCredentials = new Map(options.savedCredentials ?? []);
  const accepted = new Map(options.accepted ?? []);
  const failures = options.connectionFailures ?? [];
  const events: string[] = [];
  let closedSessions = 0;
  let rollbackRegistrationCalls = 0;
  let identityRollbackAttempts = 0;
  const registrationCommitted = yield* Deferred.make<void>();
  const releaseRegistration = yield* Deferred.make<void>();
  const identityCommitted = yield* Deferred.make<void>();
  const releaseIdentity = yield* Deferred.make<void>();
  const confirmationOutcome = (): Effect.Effect<
    {},
    EnvironmentAuthorizationError | RpcClientError.RpcClientError
  > => {
    if (options.confirmationInterrupted === true) return Effect.interrupt;
    if (options.confirmationDefect !== undefined) return Effect.die(options.confirmationDefect);
    if (options.confirmationRpcError !== undefined)
      return Effect.fail(options.confirmationRpcError);
    if (options.confirmationFailure === true) {
      return Effect.fail(
        new EnvironmentAuthorizationError({
          message: "confirmation rejected",
          requiredScope: "access:write",
        }),
      );
    }
    return Effect.succeed({});
  };

  const registry = EnvironmentRegistry.EnvironmentRegistry.of({
    entries,
    register: (registration: ConnectionRegistration) =>
      options.registrationPersistenceFailure === true
        ? Effect.fail(
            new Persistence.ConnectionPersistenceError({
              operation: "register-connection",
              message: "registration storage unavailable",
            }),
          )
        : Effect.uninterruptible(
            Effect.gen(function* () {
              events.push("register");
              registrations.push(registration);
              if (options.pauseAfterRegistrationCommit === true) {
                yield* Deferred.succeed(registrationCommitted, undefined);
                yield* Deferred.await(releaseRegistration);
              }
            }),
          ),
    rollbackRegistration: (registration: ConnectionRegistration) =>
      Effect.gen(function* () {
        rollbackRegistrationCalls += 1;
        if (options.registrationRemovalFailure === true) {
          return yield* new Persistence.ConnectionPersistenceError({
            operation: "remove-connection",
            message: "registration cleanup unavailable",
          });
        }
        const index = registrations.indexOf(registration);
        if (index === -1) return false;
        registrations.splice(index, 1);
        yield* SubscriptionRef.update(entries, (current) => {
          const next = new Map(current);
          next.delete(registration.target.environmentId);
          return next;
        });
        return true;
      }),
    replaceBearerConnection: (replacement: Persistence.ConnectionReplacement) =>
      options.replacePersistenceFailure === true
        ? Effect.fail(
            new Persistence.ConnectionPersistenceError({
              operation: "replace-connection",
              message: "replacement storage unavailable",
            }),
          )
        : Effect.gen(function* () {
            events.push("replace");
            const currentEntries = yield* SubscriptionRef.get(entries);
            const existing = currentEntries.get(replacement.environmentId);
            if (existing === undefined) {
              return { replaced: false, current: null, previous: null };
            }
            if (
              existing.target._tag !== "BearerConnectionTarget" ||
              existing.target.connectionId !== replacement.expectedConnectionId ||
              Option.isNone(existing.profile) ||
              existing.profile.value._tag !== "BearerConnectionProfile" ||
              (replacement.expectedHostKey !== undefined &&
                existing.profile.value.hostKey !== replacement.expectedHostKey)
            ) {
              return { replaced: false, current: existing, previous: null };
            }
            if (replacement.expectedAcceptedIdentity !== undefined) {
              const currentAccepted =
                accepted.get(replacement.expectedAcceptedIdentity.targetKey) ?? null;
              if (currentAccepted !== replacement.expectedAcceptedIdentity.storageInstanceId) {
                return { replaced: false, current: existing, previous: null };
              }
            }
            const currentCredential = savedCredentials.get(existing.target.connectionId) ?? null;
            if (
              replacement.expectedCredentialToken !== undefined &&
              (currentCredential === null ||
                currentCredential._tag !== "BearerConnectionCredential" ||
                currentCredential.token !== replacement.expectedCredentialToken)
            ) {
              return { replaced: false, current: existing, previous: null };
            }
            const nextTarget = new BearerConnectionTarget({
              ...existing.target,
              serverEnvironmentId:
                replacement.serverEnvironmentId !== undefined
                  ? replacement.serverEnvironmentId
                  : existing.target.serverEnvironmentId,
            });
            const nextProfile = new BearerConnectionProfile({
              ...existing.profile.value,
              label: existing.target.label,
              httpBaseUrl: replacement.httpBaseUrl,
              wsBaseUrl: replacement.wsBaseUrl,
              hostKey: replacement.hostKey,
              expiresAt: replacement.expiresAt,
            });
            const nextEntry: ConnectionCatalogEntry = {
              target: nextTarget,
              profile: Option.some(nextProfile),
            };
            yield* SubscriptionRef.update(entries, (current) => {
              const next = new Map(current);
              next.set(replacement.environmentId, nextEntry);
              return next;
            });
            if (replacement.credential !== null) {
              if (replacement.credential._tag !== "BearerConnectionCredential") {
                return { replaced: false, current: existing, previous: null };
              }
              savedCredentials.set(existing.target.connectionId, replacement.credential);
            } else {
              savedCredentials.delete(existing.target.connectionId);
            }
            return {
              replaced: true,
              current: nextEntry,
              previous: {
                target: existing.target,
                profile: existing.profile.value,
                credential: currentCredential,
              },
            };
          }),
    remove: () =>
      options.registrationRemovalFailure === true
        ? Effect.fail(
            new Persistence.ConnectionPersistenceError({
              operation: "remove-connection",
              message: "registration cleanup unavailable",
            }),
          )
        : Effect.sync(() => {
            registrations.splice(0, registrations.length);
          }),
    retryNow: () => Effect.sync(() => events.push("retry-supervisor")),
    stateChanges: () => {
      events.push("observe-supervisor");
      const states = Stream.fromIterable(options.supervisorStates ?? []);
      return options.supervisorStatesHang === true
        ? states.pipe(Stream.concat(Stream.never))
        : states;
    },
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const identities = Persistence.AcceptedStorageIdentityStore.of({
    get: (targetKey) => Effect.succeed(Option.fromUndefinedOr(accepted.get(targetKey))),
    accept: (identity) =>
      options.identityPersistenceFailure === true
        ? Effect.fail(
            new Persistence.ConnectionPersistenceError({
              operation: "accept-storage-identity",
              message: "identity storage unavailable",
            }),
          )
        : Effect.sync(() => {
            events.push("accept-identity");
            accepted.set(identity.targetKey, identity.storageInstanceId);
            acceptedIdentities.push(identity);
          }),
    rollbackAcceptance: (identity, previousStorageInstanceId) => {
      identityRollbackAttempts += 1;
      if (options.identityRollbackInterruptOnce === true && identityRollbackAttempts === 1) {
        return Effect.interrupt;
      }
      if (options.identityRollbackFailure === true) {
        return Effect.fail(
          new Persistence.ConnectionPersistenceError({
            operation: "accept-storage-identity",
            message: "identity cleanup unavailable",
          }),
        );
      }
      return Effect.sync(() => {
        if (accepted.get(identity.targetKey) !== identity.storageInstanceId) return false;
        if (previousStorageInstanceId === null) accepted.delete(identity.targetKey);
        else accepted.set(identity.targetKey, previousStorageInstanceId);
        const index = acceptedIdentities.findIndex(
          (candidate) =>
            candidate.targetKey === identity.targetKey &&
            candidate.storageInstanceId === identity.storageInstanceId,
        );
        if (index !== -1) acceptedIdentities.splice(index, 1);
        return true;
      });
    },
    transition: (targetKey, decide) =>
      options.identityPersistenceFailure === true
        ? Effect.fail(
            new Persistence.ConnectionPersistenceError({
              operation: "accept-storage-identity",
              message: "identity storage unavailable",
            }),
          )
        : Effect.uninterruptible(
            Effect.gen(function* () {
              yield* options.beforeIdentityTransition?.(targetKey, accepted) ?? Effect.void;
              const transition = decide(accepted.get(targetKey) ?? null);
              if (transition.mutation._tag === "Set") {
                events.push("accept-identity");
                accepted.set(targetKey, transition.mutation.storageInstanceId);
                acceptedIdentities.push({
                  targetKey,
                  storageInstanceId: transition.mutation.storageInstanceId,
                });
              }
              if (options.pauseAfterIdentityCommit === true) {
                yield* Deferred.succeed(identityCommitted, undefined);
                yield* Deferred.await(releaseIdentity);
              }
              return transition.result;
            }),
          ),
  });
  const sessions = RpcSession.RpcSessionFactory.of({
    connect: (prepared) => {
      preparedConnections.push(prepared);
      const failure = failures.shift();
      if (failure !== undefined) return Effect.fail(failure);
      const configDescriptor = descriptor({
        ...currentDescriptor,
        environmentId: options.configEnvironmentId ?? currentDescriptor.environmentId,
        storageInstanceId: options.configStorageInstanceId ?? currentDescriptor.storageInstanceId,
      });
      const emptyOverride: Effect.Effect<
        { readonly storageInstanceId: string; readonly credential: string } | undefined
      > = Effect.succeed(undefined);
      return Effect.acquireRelease(
        (options.beforeSessionResult?.(prepared) ?? emptyOverride).pipe(
          Effect.map((override) => {
            const storageId =
              override !== undefined
                ? override.storageInstanceId
                : (options.authenticatedStorageInstanceId ?? STORAGE_IDENTITY);
            const configStorageId =
              override !== undefined
                ? override.storageInstanceId
                : configDescriptor.storageInstanceId;
            const credential =
              override !== undefined ? override.credential : "minted-device-credential";
            return {
              client: {
                [WS_METHODS.authConfirmPairing]: () =>
                  Effect.gen(function* () {
                    events.push("confirm");
                    const latestIdentity = acceptedIdentities.at(-1);
                    if (
                      latestIdentity !== undefined &&
                      options.concurrentIdentityBeforeConfirmationFailure !== undefined
                    ) {
                      accepted.set(
                        latestIdentity.targetKey,
                        options.concurrentIdentityBeforeConfirmationFailure,
                      );
                    }
                    if (options.concurrentRenameBeforeConfirmation !== undefined) {
                      const newLabel = options.concurrentRenameBeforeConfirmation;
                      yield* SubscriptionRef.update(entries, (current) => {
                        const next = new Map(current);
                        for (const [envId, candidate] of next) {
                          if (candidate.target._tag === "BearerConnectionTarget") {
                            next.set(envId, {
                              target: new BearerConnectionTarget({
                                ...candidate.target,
                                label: newLabel,
                              }),
                              profile: Option.map(candidate.profile, (p) =>
                                p._tag === "BearerConnectionProfile"
                                  ? new BearerConnectionProfile({ ...p, label: newLabel })
                                  : p,
                              ),
                            });
                          }
                        }
                        return next;
                      });
                    }
                    if (options.concurrentRemoveBeforeConfirmation === true) {
                      yield* SubscriptionRef.update(entries, (current) => {
                        const next = new Map(current);
                        for (const [envId, candidate] of next) {
                          if (candidate.target._tag === "BearerConnectionTarget") {
                            next.delete(envId);
                            savedCredentials.delete(candidate.target.connectionId);
                          }
                        }
                        return next;
                      });
                    }
                  }).pipe(Effect.flatMap(confirmationOutcome)),
              } as unknown as RpcSession.RpcSession["client"],
              initialConfig: Effect.sync(() => {
                events.push("verify");
                return {
                  environment: {
                    ...configDescriptor,
                    storageInstanceId: configStorageId,
                  },
                } as ServerConfig;
              }),
              ready: Effect.void,
              connected: Effect.void,
              probe: Effect.void,
              closed: Effect.never,
              e2eeAuthenticated: Effect.succeed({
                type: "e2ee_authenticated" as const,
                credential,
                environmentId:
                  options.authenticatedEnvironmentId ?? currentDescriptor.environmentId,
                storageInstanceId: storageId,
                ...(options.authenticatedExpiresAt !== undefined
                  ? { expiresAt: options.authenticatedExpiresAt }
                  : {}),
                ...((options.pairingConfirmationRequired ?? true)
                  ? { pairingConfirmationRequired: true as const }
                  : {}),
              }),
              authenticatedSlot: Effect.succeed("primary" as const),
            };
          }),
        ),
        () => Effect.sync(() => void (closedSessions += 1)),
      );
    },
  });
  const fetchFn = ((input) => {
    const url = String(input);
    httpCalls.push(url);
    if (options.descriptorFailure === true) {
      return Promise.reject(new TypeError("network unavailable"));
    }
    if (!url.endsWith("/.well-known/bibcode/environment")) {
      return Promise.reject(new Error(`Unexpected plaintext request: ${url}`));
    }
    return Promise.resolve(
      Response.json(options.descriptorForUrl ? options.descriptorForUrl(url) : currentDescriptor),
    );
  }) satisfies typeof fetch;
  const credentialStore = ConnectionCredentialStore.ConnectionCredentialStore.of({
    get: (connectionId) => Effect.succeed(Option.fromNullishOr(savedCredentials.get(connectionId))),
    put: (connectionId, credential) =>
      Effect.sync(() => {
        if (credential._tag === "BearerConnectionCredential") {
          savedCredentials.set(connectionId, credential);
        }
      }),
    remove: (connectionId) => Effect.sync(() => void savedCredentials.delete(connectionId)),
    putIfSaved: (connectionId, credential) =>
      Effect.sync(() => {
        if (credential._tag === "BearerConnectionCredential") {
          savedCredentials.set(connectionId, credential);
        }
        return true;
      }),
    compareAndSwapCredential: () => Effect.succeed(false),
  });
  const layer = Layer.mergeAll(
    remoteHttpClientLayer(fetchFn),
    Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry),
    Layer.succeed(Persistence.AcceptedStorageIdentityStore, identities),
    Layer.succeed(RpcSession.RpcSessionFactory, sessions),
    Layer.succeed(ConnectionCredentialStore.ConnectionCredentialStore, credentialStore),
  );

  return {
    acceptedIdentities,
    acceptedIdentity: (targetKey: string) => accepted.get(targetKey),
    entries,
    events,
    httpCalls,
    preparedConnections,
    registrations,
    rollbackRegistrationCalls: () => rollbackRegistrationCalls,
    savedCredentials,
    closedSessions: () => closedSessions,
    registrationCommitted: Deferred.await(registrationCommitted),
    releaseRegistration: Deferred.succeed(releaseRegistration, undefined),
    identityCommitted: Deferred.await(identityCommitted),
    releaseIdentity: Deferred.succeed(releaseIdentity, undefined),
    run: (payload: RemotePairingCodePayload, allowLoopbackTunnel?: boolean, label?: string) =>
      verifyAndAddPairingCode({
        code: encodePairingCode(payload),
        ...(allowLoopbackTunnel === undefined ? {} : { allowLoopbackTunnel }),
        ...(label === undefined ? {} : { label }),
      }).pipe(Effect.provide(layer)),
    rePair: (
      targetEnvironmentId: EnvironmentId,
      payload: RemotePairingCodePayload,
      rePairOptions?: {
        readonly confirmIdentityChange?: boolean;
        readonly allowLoopbackTunnel?: boolean;
      },
    ) =>
      rePairSavedBearerServer(targetEnvironmentId, encodePairingCode(payload), rePairOptions).pipe(
        Effect.provide(layer),
      ),
  };
});

type PairingFailure =
  | PairingAddError
  | PairingLoopbackAcknowledgementRequiredError
  | PairingCodeParseError
  | PairingCodeUnsupportedVersionError
  | Persistence.ConnectionPersistenceError;

const failureReason = <R>(effect: Effect.Effect<unknown, PairingFailure, R>) =>
  effect.pipe(
    Effect.result,
    Effect.map((result) =>
      Result.isFailure(result) && result.failure._tag === "PairingAddError"
        ? result.failure.reason
        : undefined,
    ),
  );
const isPairingAddError = Schema.is(PairingAddError);

const supervisorState = (
  phase: SupervisorConnectionPhase,
  lastFailure: ConnectionAttemptError | null = null,
): SupervisorConnectionState => ({
  desired: true,
  network: "online",
  phase,
  stage: null,
  attempt: 1,
  generation: 1,
  lastFailure,
  retryAt: null,
});

describe("verifyAndAddPairingCode", () => {
  for (const [alias, label] of [
    ["  Linux workstation  ", "Linux workstation"],
    ["   ", "Local"],
  ] as const) {
    it.effect(`saves the display label ${label} for alias ${JSON.stringify(alias)}`, () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        expect(yield* harness.run(validPayload({ name: "Local" }), false, alias)).toBe(
          SAVED_ENVIRONMENT_ID,
        );
        expect(harness.registrations[0]).toMatchObject({
          target: {
            label,
            environmentId: SAVED_ENVIRONMENT_ID,
            serverEnvironmentId: ENVIRONMENT_ID,
          },
          profile: { label, environmentId: SAVED_ENVIRONMENT_ID },
        });
        expect(harness.preparedConnections[0]).toMatchObject({
          label,
          target: { label },
          descriptor: { label: "Paired environment" },
        });
      }),
    );
  }

  it.effect("requires explicit acknowledgement before dialing loopback codes", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const error = yield* harness
        .run(validPayload({ endpoint: "http://127.0.0.1:3773", reach: "custom" }))
        .pipe(Effect.flip);

      expect(error).toBeInstanceOf(PairingLoopbackAcknowledgementRequiredError);
      expect(harness.httpCalls).toEqual([]);
    }),
  );

  it.effect("proceeds through an acknowledged loopback tunnel", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      expect(yield* harness.run(validPayload({ endpoint: "http://127.0.0.1:3773" }), true)).toBe(
        SAVED_ENVIRONMENT_ID,
      );
      expect(harness.registrations[0]).toMatchObject({
        profile: { hostKey: HOST_KEY, label: "AI-SERVER" },
      });
    }),
  );

  it.effect("rejects wildcard endpoints before making a network call", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      expect(
        yield* failureReason(harness.run(validPayload({ endpoint: "http://0.0.0.0:3773" }))),
      ).toBe("unreachable");
      expect(harness.httpCalls).toEqual([]);
    }),
  );

  it.effect("classifies descriptor network failures as unreachable", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ descriptorFailure: true });
      expect(yield* failureReason(harness.run(validPayload()))).toBe("unreachable");
    }),
  );

  it.effect("blocks incompatible servers but allows legacy capability downgrade", () =>
    Effect.gen(function* () {
      const incompatible = yield* makeHarness({
        descriptor: descriptor({
          remoteProtocolVersion: MIN_COMPATIBLE_REMOTE_PROTOCOL - 1,
          minCompatibleRemoteProtocol: MIN_COMPATIBLE_REMOTE_PROTOCOL,
        }),
      });
      expect(yield* failureReason(incompatible.run(validPayload()))).toBe("incompatible");

      const legacy = yield* makeHarness({
        descriptor: descriptor({ remoteProtocolVersion: 0, minCompatibleRemoteProtocol: 0 }),
      });
      expect(yield* legacy.run(validPayload())).toBe(SAVED_ENVIRONMENT_ID);
    }),
  );

  it.effect("uses HTTP only for the unauthenticated descriptor hint", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.run(validPayload());
      expect(harness.httpCalls).toEqual([
        "http://192.168.1.20:3773/.well-known/bibcode/environment",
      ]);
    }),
  );

  it.effect("classifies in-channel authentication rejection", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        connectionFailures: [
          new ConnectionBlockedError({ reason: "authentication", detail: "expired pairing" }),
        ],
      });
      expect(yield* failureReason(harness.run(validPayload()))).toBe("pairing-rejected");
    }),
  );

  it.effect("classifies pinned host identity mismatch", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        connectionFailures: [
          new ConnectionBlockedError({ reason: "host-identity", detail: "wrong host" }),
        ],
      });
      expect(yield* failureReason(harness.run(validPayload()))).toBe("host-identity-mismatch");
    }),
  );

  it.effect("keeps a failed one-time token retryable without persisting partial state", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        connectionFailures: [
          new ConnectionTransientError({ reason: "transport", detail: "offline" }),
        ],
      });
      expect(yield* failureReason(harness.run(validPayload()))).toBe("unreachable");
      expect(harness.registrations).toEqual([]);
      expect(harness.acceptedIdentities).toEqual([]);
      expect(yield* harness.run(validPayload())).toBe(SAVED_ENVIRONMENT_ID);
    }),
  );

  it.effect("adds a server whose declared id matches the client's own local environment id", () =>
    Effect.gen(function* () {
      // Every BiBCode server declares the same environment id, so the client's
      // own local environment and a remote host both call themselves "local".
      // The saved entry is keyed by the host's storage instance id instead.
      const localEnvironmentId = EnvironmentId.make("local");
      const harness = yield* makeHarness({
        entries: new Map([
          [
            localEnvironmentId,
            {
              target: new PrimaryConnectionTarget({
                environmentId: localEnvironmentId,
                label: "Local",
                httpBaseUrl: "http://127.0.0.1:13773/",
                wsBaseUrl: "ws://127.0.0.1:13773/",
              }),
              profile: Option.none(),
            },
          ],
        ]),
        accepted: new Map([["platform:primary", "0f7b9d2c-2f1a-4d0e-9a44-1c5a7e6b8d90"]]),
        descriptor: descriptor({ environmentId: localEnvironmentId }),
        authenticatedEnvironmentId: localEnvironmentId,
      });
      expect(yield* harness.run(validPayload())).toBe(SAVED_ENVIRONMENT_ID);
      const registration = harness.registrations.at(0);
      expect(registration?.target.environmentId).toBe(SAVED_ENVIRONMENT_ID);
      expect(
        registration?.target._tag === "BearerConnectionTarget"
          ? registration.target.serverEnvironmentId
          : null,
      ).toBe(localEnvironmentId);
    }),
  );

  it.effect("refuses a server that is already saved and names the saved entry", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        entries: new Map([
          [
            SAVED_ENVIRONMENT_ID,
            {
              target: new BearerConnectionTarget({
                environmentId: SAVED_ENVIRONMENT_ID,
                label: "ai-server",
                connectionId: `bearer:${SAVED_ENVIRONMENT_ID}`,
                serverEnvironmentId: EnvironmentId.make("local"),
              }),
              profile: Option.none(),
            },
          ],
        ]),
      });
      const error = yield* harness.run(validPayload()).pipe(Effect.flip);
      if (!isPairingAddError(error)) throw new Error("expected PairingAddError");
      expect(error.reason).toBe("duplicate-storage-identity");
      expect(error.detail).toBe("ai-server is already saved.");
    }),
  );

  it.effect("rejects a storage identity already accepted by another target", () =>
    Effect.gen(function* () {
      const existingEnvironmentId = EnvironmentId.make("environment-existing");
      const target = new BearerConnectionTarget({
        environmentId: existingEnvironmentId,
        label: "Existing",
        connectionId: "existing",
        serverEnvironmentId: null,
      });
      const harness = yield* makeHarness({
        entries: new Map([[existingEnvironmentId, { target, profile: Option.none() }]]),
        accepted: new Map([["bearer:existing", STORAGE_IDENTITY]]),
      });
      expect(yield* failureReason(harness.run(validPayload()))).toBe("duplicate-storage-identity");
    }),
  );

  it.effect("requires authenticated storage identity to match the pairing payload", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ authenticatedStorageInstanceId: "different-store" });
      const error = yield* harness.run(validPayload()).pipe(Effect.flip);
      expect(error).toBeInstanceOf(PairingAddError);
      if (!isPairingAddError(error)) throw new Error("expected PairingAddError");
      expect(error).toMatchObject({ reason: "host-identity-mismatch" });
      expect(error.detail).toBe("The server behind this endpoint does not match the pairing code.");
      expect(harness.registrations).toEqual([]);
      expect(harness.closedSessions()).toBe(1);
    }),
  );

  it.effect("requires authenticated server config to match the descriptor hint", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        configEnvironmentId: EnvironmentId.make("environment-impostor"),
      });
      const error = yield* harness.run(validPayload()).pipe(Effect.flip);
      if (!isPairingAddError(error)) throw new Error("expected PairingAddError");
      expect(error.reason).toBe("host-identity-mismatch");
      expect(error.detail).toBe("The server behind this endpoint does not match the pairing code.");
      expect(harness.registrations).toEqual([]);
      expect(harness.closedSessions()).toBe(1);
    }),
  );

  it.effect("closes the bootstrap session when registration persistence fails", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ registrationPersistenceFailure: true });
      const error = yield* harness.run(validPayload()).pipe(Effect.flip);
      if (!isPairingAddError(error)) throw new Error("expected PairingAddError");
      expect(error.reason).toBe("local-persistence-failed");
      expect(error.detail).toContain("the server connection could not be saved locally");
      expect(error.detail).not.toContain("revoke it there");
      expect(harness.registrations).toEqual([]);
      expect(harness.acceptedIdentities).toEqual([]);
      expect(harness.closedSessions()).toBe(1);
    }),
  );

  it.effect("compensates registration when identity persistence fails", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ identityPersistenceFailure: true });
      const error = yield* harness.run(validPayload()).pipe(Effect.flip);
      if (!isPairingAddError(error)) throw new Error("expected PairingAddError");
      expect(error.reason).toBe("local-persistence-failed");
      expect(error.detail).toContain("No partial local writes from this attempt remain");
      expect(harness.registrations).toEqual([]);
      expect(harness.acceptedIdentities).toEqual([]);
      expect(harness.closedSessions()).toBe(1);
    }),
  );

  it.effect("reports local cleanup failure when identity persistence and compensation fail", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        identityPersistenceFailure: true,
        registrationRemovalFailure: true,
      });
      const error = yield* harness.run(validPayload()).pipe(Effect.flip);
      if (!isPairingAddError(error)) throw new Error("expected PairingAddError");
      expect(error.reason).toBe("local-persistence-failed");
      expect(error.detail).toContain("registration cleanup failed");
      expect(harness.registrations).toHaveLength(1);
      expect(harness.closedSessions()).toBe(1);
    }),
  );

  it.effect("persists only the identity and credential authenticated in channel", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      expect(yield* harness.run(validPayload())).toBe(SAVED_ENVIRONMENT_ID);

      expect(harness.preparedConnections[0]).toMatchObject({
        socketUrl: "ws://192.168.1.20:3773/ws-e2ee",
        httpAuthorization: null,
        e2ee: { hostKey: HOST_KEY, auth: { kind: "pairing", token: "BCDFGHJKMNPQ" } },
      });
      expect(harness.registrations[0]).toMatchObject({
        target: {
          _tag: "BearerConnectionTarget",
          environmentId: SAVED_ENVIRONMENT_ID,
          connectionId: `bearer:${SAVED_ENVIRONMENT_ID}`,
          label: "AI-SERVER",
        },
        profile: {
          httpBaseUrl: "http://192.168.1.20:3773/",
          wsBaseUrl: "ws://192.168.1.20:3773/",
          hostKey: HOST_KEY,
        },
        credential: { token: "minted-device-credential" },
      });
      expect(
        (harness.registrations[0] as BearerConnectionRegistration | undefined)?.profile,
      ).toBeInstanceOf(BearerConnectionProfile);
      expect(harness.acceptedIdentities).toEqual([
        {
          targetKey: `bearer:bearer:${SAVED_ENVIRONMENT_ID}`,
          storageInstanceId: STORAGE_IDENTITY,
        },
      ]);
      expect(harness.events).toEqual([
        "verify",
        "register",
        "accept-identity",
        "confirm",
        "retry-supervisor",
      ]);
      // Pairing opens exactly one socket: the supervisor connecting with the
      // saved credential is the bearer proof, not a dedicated verification
      // session.
      expect(harness.preparedConnections).toHaveLength(1);
      expect(harness.closedSessions()).toBe(1);
    }),
  );

  it.effect("wakes the registered supervisor immediately after the confirmed commit", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();

      expect(yield* harness.run(validPayload())).toBe(SAVED_ENVIRONMENT_ID);
      expect(harness.events.slice(-2)).toEqual(["confirm", "retry-supervisor"]);
    }),
  );

  it.effect("confirms a pending credential when the prior server omits the required flag", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ pairingConfirmationRequired: false });

      expect(yield* harness.run(validPayload())).toBe(SAVED_ENVIRONMENT_ID);
      expect(harness.events).toEqual([
        "verify",
        "register",
        "accept-identity",
        "confirm",
        "retry-supervisor",
      ]);
      expect(harness.registrations).toHaveLength(1);
      expect(harness.acceptedIdentities).toHaveLength(1);
      expect(harness.closedSessions()).toBe(1);
    }),
  );

  it.effect("keeps an already-active loopback credential after confirmation scope denial", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        pairingConfirmationRequired: false,
        confirmationFailure: true,
        supervisorStates: [supervisorState("connecting"), supervisorState("connected")],
      });
      expect(
        yield* harness.run(
          validPayload({ endpoint: "http://127.0.0.1:3773", reach: "this-computer" }),
          true,
          "Local tunnel",
        ),
      ).toBe(SAVED_ENVIRONMENT_ID);
      expect(harness.registrations[0]).toMatchObject({
        target: { label: "Local tunnel" },
        profile: { label: "Local tunnel" },
      });
      expect(harness.events).toContain("observe-supervisor");
    }),
  );

  it.effect("rejects a loopback credential when its confirmation fallback proof is rejected", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        pairingConfirmationRequired: false,
        confirmationFailure: true,
        supervisorStates: [
          supervisorState(
            "blocked",
            new ConnectionBlockedError({
              reason: "authentication",
              detail: "Credential rejected",
            }),
          ),
        ],
      });
      expect(
        yield* failureReason(
          harness.run(validPayload({ endpoint: "http://127.0.0.1:3773" }), true),
        ),
      ).toBe("pairing-rejected");
      expect(harness.registrations).toEqual([]);
      expect(harness.acceptedIdentities).toEqual([]);
    }),
  );

  it.effect("still rejects off-host confirmation scope denial without the pending flag", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        pairingConfirmationRequired: false,
        confirmationFailure: true,
        supervisorStates: [supervisorState("connected")],
      });
      expect(yield* failureReason(harness.run(validPayload()))).toBe("local-persistence-failed");
      expect(harness.registrations).toEqual([]);
      expect(harness.events).not.toContain("observe-supervisor");
    }),
  );

  it.effect("still requires confirmation for a pending loopback credential", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        pairingConfirmationRequired: true,
        confirmationFailure: true,
        supervisorStates: [supervisorState("connected")],
      });
      expect(
        yield* failureReason(
          harness.run(validPayload({ endpoint: "http://127.0.0.1:3773" }), true),
        ),
      ).toBe("local-persistence-failed");
      expect(harness.registrations).toEqual([]);
      expect(harness.events).not.toContain("observe-supervisor");
    }),
  );

  it.effect("keeps an active credential when a legacy server rejects the confirmation tag", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        pairingConfirmationRequired: false,
        confirmationDefect: "Unknown request tag: auth.confirmPairing",
        supervisorStates: [supervisorState("connecting"), supervisorState("connected")],
      });

      expect(yield* harness.run(validPayload())).toBe(SAVED_ENVIRONMENT_ID);
      expect(harness.events).toEqual([
        "verify",
        "register",
        "accept-identity",
        "confirm",
        "retry-supervisor",
        "observe-supervisor",
      ]);
      expect(harness.registrations).toHaveLength(1);
      expect(harness.acceptedIdentities).toHaveLength(1);
      expect(harness.closedSessions()).toBe(1);
    }),
  );

  it.effect("retains local authority across an ambiguous confirmation defect", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        pairingConfirmationRequired: false,
        confirmationDefect: "Unknown request tag: auth.confirmPairing ",
      });

      expect(yield* harness.run(validPayload())).toBe(SAVED_ENVIRONMENT_ID);
      expect(harness.events).toEqual([
        "verify",
        "register",
        "accept-identity",
        "confirm",
        "retry-supervisor",
        "observe-supervisor",
      ]);
      expect(harness.registrations).toHaveLength(1);
      expect(harness.acceptedIdentities).toHaveLength(1);
      expect(harness.closedSessions()).toBe(1);
    }),
  );

  it.effect("recovers a lost confirmation response by authenticating the minted bearer", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        pairingConfirmationRequired: false,
        confirmationRpcError: new RpcClientError.RpcClientError({
          reason: new Socket.SocketCloseError({
            code: 1006,
            closeReason: "network lost",
          }),
        }),
        supervisorStates: [supervisorState("connecting"), supervisorState("connected")],
      });

      expect(yield* harness.run(validPayload())).toBe(SAVED_ENVIRONMENT_ID);
      expect(harness.events).toEqual([
        "verify",
        "register",
        "accept-identity",
        "confirm",
        "retry-supervisor",
        "observe-supervisor",
      ]);
      expect(harness.registrations).toHaveLength(1);
      expect(harness.acceptedIdentities).toHaveLength(1);
      expect(harness.preparedConnections).toHaveLength(1);
      expect(harness.closedSessions()).toBe(1);
    }),
  );

  it.effect("rolls back and fails when the server conclusively refuses the credential", () =>
    Effect.gen(function* () {
      // The confirmation reply was lost, and the supervisor's bearer attempt
      // is refused outright: the pending session was revoked server-side.
      // Reporting success here would save a permanently dead entry with the
      // one-time code burned.
      const harness = yield* makeHarness({
        confirmationRpcError: new RpcClientError.RpcClientError({
          reason: new Socket.SocketCloseError({ code: 1006, closeReason: "revoked" }),
        }),
        supervisorStates: [
          supervisorState(
            "blocked",
            new ConnectionBlockedError({
              reason: "authentication",
              detail: "credential is not active",
            }),
          ),
        ],
      });

      const error = yield* harness.run(validPayload()).pipe(Effect.flip);
      expect(isPairingAddError(error) && error.reason).toBe("pairing-rejected");
      expect(harness.registrations).toEqual([]);
      expect(harness.acceptedIdentities).toEqual([]);
    }),
  );

  it.effect("retains authority when a lost confirmation response cannot be proven yet", () =>
    Effect.gen(function* () {
      // No proof arrives before the supervisor stream ends: the confirmation
      // may still have committed, so the entry is kept and recovery is left
      // to the supervisor, exactly like a lost confirmation reply.
      const harness = yield* makeHarness({
        confirmationRpcError: new RpcClientError.RpcClientError({
          reason: new Socket.SocketCloseError({ code: 1006, closeReason: "confirmation lost" }),
        }),
        supervisorStates: [supervisorState("connecting"), supervisorState("backoff")],
      });

      expect(yield* harness.run(validPayload())).toBe(SAVED_ENVIRONMENT_ID);
      expect(harness.preparedConnections).toHaveLength(1);
      expect(harness.registrations).toHaveLength(1);
      expect(harness.acceptedIdentities).toHaveLength(1);
      expect(harness.events.at(-1)).toBe("observe-supervisor");
      expect(harness.closedSessions()).toBe(1);
    }),
  );

  it.effect("retains confirmed authority without consulting the supervisor proof", () =>
    Effect.gen(function* () {
      // A successful confirmation is conclusive on its own; even a hostile
      // later supervisor state must not roll the pairing back.
      const harness = yield* makeHarness({
        supervisorStates: [
          supervisorState(
            "blocked",
            new ConnectionBlockedError({
              reason: "authentication",
              detail: "unrelated later failure",
            }),
          ),
        ],
      });

      expect(yield* harness.run(validPayload())).toBe(SAVED_ENVIRONMENT_ID);
      expect(harness.preparedConnections).toHaveLength(1);
      expect(harness.registrations).toHaveLength(1);
      expect(harness.acceptedIdentities).toHaveLength(1);
      expect(harness.events.slice(-2)).toEqual(["confirm", "retry-supervisor"]);
      expect(harness.closedSessions()).toBe(1);
    }),
  );

  it.effect("retains legacy active authority when its bearer probe is unavailable", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        pairingConfirmationRequired: false,
        confirmationDefect: "Unknown request tag: auth.confirmPairing",
        supervisorStates: [supervisorState("offline")],
      });

      expect(yield* harness.run(validPayload())).toBe(SAVED_ENVIRONMENT_ID);
      expect(harness.registrations).toHaveLength(1);
      expect(harness.acceptedIdentities).toHaveLength(1);
      expect(harness.events.at(-1)).toBe("observe-supervisor");
    }),
  );

  it.effect("rejects an unsupported confirmation tag when the server requires confirmation", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        confirmationDefect: "Unknown request tag: auth.confirmPairing",
      });

      const exit = yield* harness.run(validPayload()).pipe(Effect.exit);

      expect(exit._tag).toBe("Failure");
      expect(harness.events).toEqual(["verify", "register", "accept-identity", "confirm"]);
      expect(harness.registrations).toEqual([]);
      expect(harness.acceptedIdentities).toEqual([]);
      expect(harness.closedSessions()).toBe(1);
    }),
  );

  it.effect("rolls back local state when pairing confirmation fails", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ confirmationFailure: true });
      const error = yield* harness.run(validPayload()).pipe(Effect.flip);

      if (!isPairingAddError(error)) throw new Error("expected PairingAddError");
      expect(error.reason).toBe("local-persistence-failed");
      expect(error.detail).toContain("confirmation rejected");
      expect(error.detail).not.toContain("revoke it there");
      expect(harness.events).toEqual(["verify", "register", "accept-identity", "confirm"]);
      expect(harness.registrations).toEqual([]);
      expect(harness.acceptedIdentities).toEqual([]);
      expect(harness.closedSessions()).toBe(1);
    }),
  );

  it.effect("restores a pre-existing identity when pairing confirmation fails", () =>
    Effect.gen(function* () {
      const targetKey = storageIdentityTargetKey(
        new BearerConnectionTarget({
          environmentId: SAVED_ENVIRONMENT_ID,
          label: "AI-SERVER",
          connectionId: `bearer:${SAVED_ENVIRONMENT_ID}`,
          serverEnvironmentId: null,
        }),
      );
      const harness = yield* makeHarness({
        accepted: new Map([[targetKey, "pre-existing-store"]]),
        confirmationFailure: true,
      });
      yield* harness.run(validPayload()).pipe(Effect.exit);

      expect(harness.acceptedIdentity(targetKey)).toBe("pre-existing-store");
      expect(harness.registrations).toEqual([]);
      expect(harness.closedSessions()).toBe(1);
    }),
  );

  it.effect("preserves a concurrent identity replacement during confirmation rollback", () =>
    Effect.gen(function* () {
      const target = new BearerConnectionTarget({
        environmentId: SAVED_ENVIRONMENT_ID,
        label: "AI-SERVER",
        connectionId: `bearer:${SAVED_ENVIRONMENT_ID}`,
        serverEnvironmentId: null,
      });
      const targetKey = storageIdentityTargetKey(target);
      const harness = yield* makeHarness({
        accepted: new Map([[targetKey, "pre-existing-store"]]),
        confirmationFailure: true,
        concurrentIdentityBeforeConfirmationFailure: "concurrent-store",
      });
      yield* harness.run(validPayload()).pipe(Effect.exit);

      expect(harness.acceptedIdentity(targetKey)).toBe("concurrent-store");
      expect(harness.registrations).toEqual([]);
      expect(harness.closedSessions()).toBe(1);
    }),
  );

  it.effect("reports each local cleanup failure after confirmation rejection", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        confirmationFailure: true,
        registrationRemovalFailure: true,
        identityRollbackFailure: true,
      });
      const error = yield* harness.run(validPayload()).pipe(Effect.flip);

      if (!isPairingAddError(error)) throw new Error("expected PairingAddError");
      expect(error.detail).toContain("identity cleanup failed");
      expect(error.detail).toContain("registration cleanup failed");
      expect(harness.closedSessions()).toBe(1);
    }),
  );

  it.effect("finishes pairing through bearer proof when confirmation is interrupted", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        confirmationInterrupted: true,
        supervisorStates: [supervisorState("connected")],
      });
      expect(yield* harness.run(validPayload())).toBe(SAVED_ENVIRONMENT_ID);

      expect(harness.events).toEqual([
        "verify",
        "register",
        "accept-identity",
        "confirm",
        "retry-supervisor",
        "observe-supervisor",
      ]);
      expect(harness.registrations).toHaveLength(1);
      expect(harness.acceptedIdentities).toHaveLength(1);
      expect(harness.closedSessions()).toBe(1);
    }),
  );

  it.effect("keeps saved authority when cancelled during the bearer proof", () =>
    Effect.gen(function* () {
      // The proof wait is interruptible — the old flow held three fresh
      // handshakes inside an uninterruptible mask for up to 75 seconds. The
      // interrupt must resolve promptly with the persisted entry intact.
      const harness = yield* makeHarness({
        confirmationRpcError: new RpcClientError.RpcClientError({
          reason: new Socket.SocketCloseError({ code: 1006, closeReason: "confirmation lost" }),
        }),
        supervisorStatesHang: true,
      });
      const pairing = yield* Effect.forkChild(harness.run(validPayload()));
      for (
        let attempt = 0;
        attempt < 100 && !harness.events.includes("observe-supervisor");
        attempt += 1
      ) {
        yield* Effect.yieldNow;
      }
      expect(harness.events.includes("observe-supervisor")).toBe(true);
      yield* Fiber.interrupt(pairing);

      expect(harness.registrations).toHaveLength(1);
      expect(harness.acceptedIdentities).toHaveLength(1);
      expect(harness.closedSessions()).toBe(1);
    }),
  );

  it.effect("records registration ownership before observing an interrupt", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ pauseAfterRegistrationCommit: true });
      const pairing = yield* Effect.forkChild(harness.run(validPayload()));
      yield* harness.registrationCommitted;
      const interrupting = yield* Effect.forkChild(Fiber.interrupt(pairing));
      yield* Effect.yieldNow;
      yield* harness.releaseRegistration;
      yield* Fiber.await(pairing);
      yield* Fiber.await(interrupting);

      expect(harness.registrations).toEqual([]);
      expect(harness.acceptedIdentities).toEqual([]);
      expect(harness.closedSessions()).toBe(1);
    }),
  );

  it.effect("records identity ownership before observing an interrupt", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ pauseAfterIdentityCommit: true });
      const pairing = yield* Effect.forkChild(harness.run(validPayload()));
      yield* harness.identityCommitted;
      const interrupting = yield* Effect.forkChild(Fiber.interrupt(pairing));
      yield* Effect.yieldNow;
      yield* harness.releaseIdentity;
      yield* Fiber.await(pairing);
      yield* Fiber.await(interrupting);

      expect(harness.registrations).toEqual([]);
      expect(harness.acceptedIdentities).toEqual([]);
      expect(harness.closedSessions()).toBe(1);
    }),
  );

  it.effect("rolls back a legacy registration when interrupted after its commit", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        pairingConfirmationRequired: false,
        pauseAfterRegistrationCommit: true,
      });
      const pairing = yield* Effect.forkChild(harness.run(validPayload()));
      yield* harness.registrationCommitted;
      const interrupting = yield* Effect.forkChild(Fiber.interrupt(pairing));
      yield* Effect.yieldNow;
      yield* harness.releaseRegistration;
      yield* Fiber.await(pairing);
      yield* Fiber.await(interrupting);

      expect(harness.registrations).toEqual([]);
      expect(harness.acceptedIdentities).toEqual([]);
    }),
  );

  it.effect("rolls back legacy local writes when interrupted after identity commit", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        pairingConfirmationRequired: false,
        pauseAfterIdentityCommit: true,
      });
      const pairing = yield* Effect.forkChild(harness.run(validPayload()));
      yield* harness.identityCommitted;
      const interrupting = yield* Effect.forkChild(Fiber.interrupt(pairing));
      yield* Effect.yieldNow;
      yield* harness.releaseIdentity;
      yield* Fiber.await(pairing);
      yield* Fiber.await(interrupting);

      expect(harness.registrations).toEqual([]);
      expect(harness.acceptedIdentities).toEqual([]);
    }),
  );

  it.effect("retries rollback in the scope finalizer when cleanup is interrupted", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        confirmationFailure: true,
        identityRollbackInterruptOnce: true,
      });
      const exit = yield* harness.run(validPayload()).pipe(Effect.exit);

      expect(exit._tag).toBe("Failure");
      expect(harness.registrations).toEqual([]);
      expect(harness.acceptedIdentities).toEqual([]);
      expect(harness.closedSessions()).toBe(1);
    }),
  );
});

describe("rePairSavedBearerServer", () => {
  const savedEnvId = EnvironmentId.make("legacy-custom-env-id");
  const savedTarget = new BearerConnectionTarget({
    environmentId: savedEnvId,
    label: "Build Box",
    connectionId: "bearer:remote:saved-1",
    serverEnvironmentId: EnvironmentId.make("server-env-old"),
  });
  const savedProfile = new BearerConnectionProfile({
    connectionId: savedTarget.connectionId,
    environmentId: savedEnvId,
    label: "Build Box",
    httpBaseUrl: "http://192.168.1.10:3773",
    wsBaseUrl: "ws://192.168.1.10:3773",
    hostKey: HOST_KEY,
    expiresAt: "2026-12-02T00:00:00.000Z",
  });
  const savedCredential = new BearerConnectionCredential({
    token: "dead-old-token",
    expiresAt: "2026-12-02T00:00:00.000Z",
  });

  it.effect("refuses SSH, Relay, desktop-local, and unknown targets", () =>
    Effect.gen(function* () {
      const sshTarget = new SshConnectionTarget({
        environmentId: EnvironmentId.make("ssh-env"),
        label: "SSH Box",
        connectionId: "ssh:ssh-env",
      });
      const sshProfile = new SshConnectionProfile({
        connectionId: sshTarget.connectionId,
        environmentId: sshTarget.environmentId,
        label: sshTarget.label,
        target: {
          alias: "ssh-box",
          hostname: "ssh.example.test",
          username: "dev",
          port: 22,
        },
      });
      const relayTarget = new RelayConnectionTarget({
        environmentId: EnvironmentId.make("relay-env"),
        label: "Relay Box",
      });
      const desktopBearer = new BearerConnectionTarget({
        environmentId: EnvironmentId.make("local-wsl"),
        label: "Desktop Local",
        connectionId: "local:wsl:Ubuntu",
        serverEnvironmentId: null,
      });
      const harness = yield* makeHarness({
        entries: new Map<EnvironmentId, ConnectionCatalogEntry>([
          [sshTarget.environmentId, { target: sshTarget, profile: Option.some(sshProfile) }],
          [relayTarget.environmentId, { target: relayTarget, profile: Option.none() }],
          [
            desktopBearer.environmentId,
            {
              target: desktopBearer,
              profile: Option.some(
                new BearerConnectionProfile({
                  ...savedProfile,
                  connectionId: desktopBearer.connectionId,
                  environmentId: desktopBearer.environmentId,
                }),
              ),
            },
          ],
        ]),
      });

      for (const id of [
        sshTarget.environmentId,
        relayTarget.environmentId,
        desktopBearer.environmentId,
        EnvironmentId.make("missing-env"),
      ]) {
        const res = yield* harness.rePair(id, validPayload()).pipe(Effect.result);
        expect(Result.isFailure(res)).toBe(true);
        if (Result.isFailure(res)) {
          expect(res.failure).toBeInstanceOf(PairingRePairUnsupportedTargetError);
        }
      }
      expect(harness.preparedConnections).toEqual([]);
      expect(harness.httpCalls).toEqual([]);
    }),
  );

  it.effect(
    "matches accepted storageInstanceId (not environmentId) and rejects a mismatched host cleanly",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          entries: new Map([
            [savedEnvId, { target: savedTarget, profile: Option.some(savedProfile) }],
          ]),
          savedCredentials: new Map([[savedTarget.connectionId, savedCredential]]),
          accepted: new Map([[storageIdentityTargetKey(savedTarget), STORAGE_IDENTITY]]),
        });
        const wrongHostResult = yield* harness
          .rePair(
            savedEnvId,
            validPayload({
              storageInstanceId: "different-server-storage-id",
              endpoint: "http://192.168.1.99:3773",
            }),
          )
          .pipe(Effect.result);

        expect(Result.isFailure(wrongHostResult)).toBe(true);
        if (Result.isFailure(wrongHostResult)) {
          expect(wrongHostResult.failure).toBeInstanceOf(PairingAddError);
          if (wrongHostResult.failure._tag === "PairingAddError") {
            expect(wrongHostResult.failure.reason).toBe("host-identity-mismatch");
          }
        }
        // Did not touch network or overwrite original saved entry.
        expect(harness.httpCalls).toEqual([]);
        expect(harness.preparedConnections).toEqual([]);
        expect(harness.savedCredentials.get(savedTarget.connectionId)).toEqual(savedCredential);
      }),
  );

  it.effect(
    "requires confirmIdentityChange on rotated hostKey or legacy unpinned identity/key before mutating storage",
    () =>
      Effect.gen(function* () {
        const rotatedHarness = yield* makeHarness({
          entries: new Map([
            [savedEnvId, { target: savedTarget, profile: Option.some(savedProfile) }],
          ]),
          savedCredentials: new Map([[savedTarget.connectionId, savedCredential]]),
          accepted: new Map([[storageIdentityTargetKey(savedTarget), STORAGE_IDENTITY]]),
        });
        const rotatedKey = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        const firstTry = yield* rotatedHarness
          .rePair(savedEnvId, validPayload({ hostKey: rotatedKey }))
          .pipe(Effect.result);

        expect(Result.isFailure(firstTry)).toBe(true);
        if (Result.isFailure(firstTry)) {
          expect(firstTry.failure).toBeInstanceOf(PairingIdentityChangeConfirmationRequiredError);
          if (firstTry.failure._tag === "PairingIdentityChangeConfirmationRequiredError") {
            expect(firstTry.failure.reason).toBe("host-key-changed");
          }
        }
        expect(rotatedHarness.httpCalls).toEqual([]);
        expect(rotatedHarness.savedCredentials.get(savedTarget.connectionId)).toEqual(
          savedCredential,
        );

        const confirmedEnvId = yield* rotatedHarness.rePair(
          savedEnvId,
          validPayload({ hostKey: rotatedKey, endpoint: "http://192.168.1.44:3773" }),
          { confirmIdentityChange: true },
        );
        expect(confirmedEnvId).toBe(savedEnvId);
        const updated = (yield* SubscriptionRef.get(rotatedHarness.entries)).get(savedEnvId);
        expect(updated?.target.label).toBe("Build Box");
        expect(
          updated?.profile !== undefined &&
            Option.isSome(updated.profile) &&
            updated.profile.value._tag === "BearerConnectionProfile"
            ? updated.profile.value.hostKey
            : null,
        ).toBe(rotatedKey);

        // Legacy entry without pinned hostKey or accepted storage identity.
        const legacyProfile = new BearerConnectionProfile({
          ...savedProfile,
          hostKey: null,
        });
        const legacyHarness = yield* makeHarness({
          entries: new Map([
            [savedEnvId, { target: savedTarget, profile: Option.some(legacyProfile) }],
          ]),
          savedCredentials: new Map([[savedTarget.connectionId, savedCredential]]),
        });
        const legacyFirstTry = yield* legacyHarness
          .rePair(savedEnvId, validPayload())
          .pipe(Effect.result);
        expect(Result.isFailure(legacyFirstTry)).toBe(true);
        if (Result.isFailure(legacyFirstTry)) {
          expect(legacyFirstTry.failure).toBeInstanceOf(
            PairingIdentityChangeConfirmationRequiredError,
          );
          if (legacyFirstTry.failure._tag === "PairingIdentityChangeConfirmationRequiredError") {
            expect(legacyFirstTry.failure.reason).toBe("legacy-identity-unpinned");
          }
        }
        expect(
          legacyHarness.acceptedIdentity(storageIdentityTargetKey(savedTarget)),
        ).toBeUndefined();

        yield* legacyHarness.rePair(savedEnvId, validPayload(), { confirmIdentityChange: true });
        expect(legacyHarness.acceptedIdentity(storageIdentityTargetKey(savedTarget))).toBe(
          STORAGE_IDENTITY,
        );
      }),
  );

  it.effect(
    "preserves alias and updates credential, expiresAt, and URLs in place when storageInstanceId and hostKey match",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          entries: new Map([
            [savedEnvId, { target: savedTarget, profile: Option.some(savedProfile) }],
          ]),
          savedCredentials: new Map([[savedTarget.connectionId, savedCredential]]),
          accepted: new Map([[storageIdentityTargetKey(savedTarget), STORAGE_IDENTITY]]),
          authenticatedExpiresAt: "2026-12-30T12:00:00.000Z",
        });

        const returnedId = yield* harness.rePair(
          savedEnvId,
          validPayload({
            endpoint: "https://new-box.example.test:8443",
            name: "Host Proposed Name Should Not Override Alias",
          }),
        );

        expect(returnedId).toBe(savedEnvId);
        expect((yield* SubscriptionRef.get(harness.entries)).size).toBe(1);
        const updated = (yield* SubscriptionRef.get(harness.entries)).get(savedEnvId);
        expect(updated?.target.label).toBe("Build Box");
        expect(
          updated?.profile !== undefined &&
            Option.isSome(updated.profile) &&
            updated.profile.value._tag === "BearerConnectionProfile"
            ? {
                label: updated.profile.value.label,
                httpBaseUrl: updated.profile.value.httpBaseUrl,
                wsBaseUrl: updated.profile.value.wsBaseUrl,
                expiresAt: updated.profile.value.expiresAt,
              }
            : null,
        ).toEqual({
          label: "Build Box",
          httpBaseUrl: "https://new-box.example.test:8443/",
          wsBaseUrl: "wss://new-box.example.test:8443/",
          expiresAt: "2026-12-30T12:00:00.000Z",
        });
        expect(harness.savedCredentials.get(savedTarget.connectionId)).toEqual(
          new BearerConnectionCredential({
            token: "minted-device-credential",
            expiresAt: "2026-12-30T12:00:00.000Z",
          }),
        );
        expect(harness.events).toContain("retry-supervisor");
        expect(harness.rollbackRegistrationCalls()).toBe(0);
      }),
  );

  it.effect(
    "preserves the original saved server row intact on confirmation failure (never calling rollbackRegistration)",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          entries: new Map([
            [savedEnvId, { target: savedTarget, profile: Option.some(savedProfile) }],
          ]),
          savedCredentials: new Map([[savedTarget.connectionId, savedCredential]]),
          accepted: new Map([[storageIdentityTargetKey(savedTarget), STORAGE_IDENTITY]]),
          authenticatedExpiresAt: "2026-12-30T12:00:00.000Z",
          confirmationFailure: true,
        });

        const res = yield* harness
          .rePair(savedEnvId, validPayload({ endpoint: "https://new-box.example.test:8443" }))
          .pipe(Effect.result);

        expect(Result.isFailure(res)).toBe(true);
        expect(harness.rollbackRegistrationCalls()).toBe(0);
        const restored = (yield* SubscriptionRef.get(harness.entries)).get(savedEnvId);
        expect(restored).toEqual({ target: savedTarget, profile: Option.some(savedProfile) });
        expect(harness.savedCredentials.get(savedTarget.connectionId)).toEqual(savedCredential);
      }),
  );

  it.effect(
    "handles ambiguous confirmation rejection and concurrent rename/removal safely during compensation",
    () =>
      Effect.gen(function* () {
        const rpcErr = new RpcClientError.RpcClientError({
          reason: new Socket.SocketCloseError({
            code: 1006,
            closeReason: "socket closed mid-confirm",
          }),
        });
        const renamedHarness = yield* makeHarness({
          entries: new Map([
            [savedEnvId, { target: savedTarget, profile: Option.some(savedProfile) }],
          ]),
          savedCredentials: new Map([[savedTarget.connectionId, savedCredential]]),
          accepted: new Map([[storageIdentityTargetKey(savedTarget), STORAGE_IDENTITY]]),
          confirmationRpcError: rpcErr,
          concurrentRenameBeforeConfirmation: "Work Box",
          supervisorStates: [
            supervisorState(
              "blocked",
              new ConnectionBlockedError({
                reason: "authentication",
                detail: "Credential rejected.",
              }),
            ),
          ],
        });

        const renameRes = yield* renamedHarness
          .rePair(savedEnvId, validPayload({ endpoint: "https://new-box.example.test:8443" }))
          .pipe(Effect.result);
        expect(Result.isFailure(renameRes)).toBe(true);
        expect(renamedHarness.rollbackRegistrationCalls()).toBe(0);
        const afterRenameRestore = (yield* SubscriptionRef.get(renamedHarness.entries)).get(
          savedEnvId,
        );
        expect(afterRenameRestore?.target.label).toBe("Work Box");
        expect(
          afterRenameRestore?.profile !== undefined &&
            Option.isSome(afterRenameRestore.profile) &&
            afterRenameRestore.profile.value._tag === "BearerConnectionProfile"
            ? afterRenameRestore.profile.value.httpBaseUrl
            : null,
        ).toBe(savedProfile.httpBaseUrl);
        expect(renamedHarness.savedCredentials.get(savedTarget.connectionId)).toEqual(
          savedCredential,
        );

        const removedHarness = yield* makeHarness({
          entries: new Map([
            [savedEnvId, { target: savedTarget, profile: Option.some(savedProfile) }],
          ]),
          savedCredentials: new Map([[savedTarget.connectionId, savedCredential]]),
          accepted: new Map([[storageIdentityTargetKey(savedTarget), STORAGE_IDENTITY]]),
          confirmationFailure: true,
          concurrentRemoveBeforeConfirmation: true,
        });
        const removeRes = yield* removedHarness
          .rePair(savedEnvId, validPayload({ endpoint: "https://new-box.example.test:8443" }))
          .pipe(Effect.result);
        expect(Result.isFailure(removeRes)).toBe(true);
        expect(removedHarness.rollbackRegistrationCalls()).toBe(0);
        expect((yield* SubscriptionRef.get(removedHarness.entries)).has(savedEnvId)).toBe(false);
      }),
  );

  it.effect(
    "refuses a stale concurrent legacy Pair again without overwriting the winner's identity, host key, or endpoints",
    () =>
      Effect.gen(function* () {
        const hostKeyA = "HcMLXPPBHFNvcbHrCVMH-DMh49rd5AGCzSCqAVJ49hA"; // gitleaks:allow
        const hostKeyB = "HcMLXPPBHFNvcbHrCVMH-DMh49rd5AGCzSCqAVJ49hB"; // gitleaks:allow
        const storageA = "storage-host-a";
        const storageB = "storage-host-b";
        const legacyProfile = new BearerConnectionProfile({
          ...savedProfile,
          hostKey: null,
        });
        const bPaused = yield* Deferred.make<void>();
        const releaseB = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          entries: new Map([
            [savedEnvId, { target: savedTarget, profile: Option.some(legacyProfile) }],
          ]),
          savedCredentials: new Map([[savedTarget.connectionId, savedCredential]]),
          descriptorForUrl: (url) =>
            descriptor({
              storageInstanceId: url.includes("host-a") ? storageA : storageB,
            }),
          beforeSessionResult: (prepared) =>
            Effect.gen(function* () {
              if (prepared.httpBaseUrl.includes("host-b")) {
                yield* Deferred.succeed(bPaused, undefined);
                yield* Deferred.await(releaseB);
                return { storageInstanceId: storageB, credential: "cred-b" };
              }
              return { storageInstanceId: storageA, credential: "cred-a" };
            }),
        });

        const fiberB = yield* harness
          .rePair(
            savedEnvId,
            validPayload({
              endpoint: "http://host-b.example.test:3773",
              hostKey: hostKeyB,
              storageInstanceId: storageB,
            }),
            { confirmIdentityChange: true },
          )
          .pipe(Effect.result, Effect.forkChild);

        yield* Deferred.await(bPaused);

        const resultA = yield* harness.rePair(
          savedEnvId,
          validPayload({
            endpoint: "http://host-a.example.test:3773",
            hostKey: hostKeyA,
            storageInstanceId: storageA,
          }),
          { confirmIdentityChange: true },
        );
        expect(resultA).toBe(savedEnvId);

        yield* Deferred.succeed(releaseB, undefined);
        const resultB = yield* Fiber.join(fiberB);
        expect(Result.isFailure(resultB)).toBe(true);
        if (Result.isFailure(resultB)) {
          expect(resultB.failure).toBeInstanceOf(PairingAddError);
        }

        expect(harness.acceptedIdentity(storageIdentityTargetKey(savedTarget))).toBe(storageA);
        const entry = (yield* SubscriptionRef.get(harness.entries)).get(savedEnvId);
        expect(
          entry?.profile !== undefined &&
            Option.isSome(entry.profile) &&
            entry.profile.value._tag === "BearerConnectionProfile"
            ? {
                httpBaseUrl: entry.profile.value.httpBaseUrl,
                hostKey: entry.profile.value.hostKey,
              }
            : null,
        ).toEqual({
          httpBaseUrl: "http://host-a.example.test:3773/",
          hostKey: hostKeyA,
        });
        expect(harness.savedCredentials.get(savedTarget.connectionId)?.token).toBe("cred-a");
      }),
  );

  it.effect(
    "refuses Pair again and rolls back the entry when identities.transition sees a concurrent accepted identity change",
    () =>
      Effect.gen(function* () {
        const storageA = "storage-host-a";
        const storageB = "storage-host-b";
        const legacyProfile = new BearerConnectionProfile({
          ...savedProfile,
          hostKey: null,
        });
        let raced = false;
        const harness = yield* makeHarness({
          entries: new Map([
            [savedEnvId, { target: savedTarget, profile: Option.some(legacyProfile) }],
          ]),
          savedCredentials: new Map([[savedTarget.connectionId, savedCredential]]),
          descriptorForUrl: () => descriptor({ storageInstanceId: storageB }),
          authenticatedStorageInstanceId: storageB,
          configStorageInstanceId: storageB,
          beforeIdentityTransition: (key, accepted) =>
            Effect.sync(() => {
              if (!raced) {
                raced = true;
                accepted.set(key, storageA);
              }
            }),
        });

        const res = yield* harness
          .rePair(
            savedEnvId,
            validPayload({
              endpoint: "http://host-b.example.test:3773",
              hostKey: "HcMLXPPBHFNvcbHrCVMH-DMh49rd5AGCzSCqAVJ49hB", // gitleaks:allow
              storageInstanceId: storageB,
            }),
            { confirmIdentityChange: true },
          )
          .pipe(Effect.result);

        expect(Result.isFailure(res)).toBe(true);
        if (Result.isFailure(res)) {
          expect(res.failure).toBeInstanceOf(PairingAddError);
        }
        expect(harness.acceptedIdentity(storageIdentityTargetKey(savedTarget))).toBe(storageA);
        const restored = (yield* SubscriptionRef.get(harness.entries)).get(savedEnvId);
        expect(restored).toEqual({ target: savedTarget, profile: Option.some(legacyProfile) });
        expect(harness.savedCredentials.get(savedTarget.connectionId)).toEqual(savedCredential);
      }),
  );

  const makeCatalogRegistryRuntime = Effect.fn("TestPairingAdd.makeCatalogRegistryRuntime")(
    function* (options: {
      readonly catalogRef: Ref.Ref<ConnectionCatalogDocument>;
      readonly descriptorByUrl: (url: string) => ExecutionEnvironmentDescriptor;
      readonly sessionReplyByUrl: (
        url: string,
        prepared: PreparedConnection,
      ) => Effect.Effect<{
        readonly storageInstanceId: string;
        readonly credential: string;
      }>;
      readonly beforeIdentityTransition?: (
        targetKey: string,
        catalogRef: Ref.Ref<ConnectionCatalogDocument>,
        registry: EnvironmentRegistry.EnvironmentRegistry["Service"],
      ) => Effect.Effect<void>;
      readonly beforeReplaceConnection?: (
        catalogRef: Ref.Ref<ConnectionCatalogDocument>,
      ) => Effect.Effect<void>;
      readonly beforeRelabel?: () => Effect.Effect<void>;
      readonly onConfirmPairing?: (
        prepared: PreparedConnection,
        registry: EnvironmentRegistry.EnvironmentRegistry["Service"],
      ) => Effect.Effect<void, EnvironmentAuthorizationError>;
      readonly onReplaceConnectionResult?: (
        result: Persistence.ConnectionReplacementResult,
        doc: ConnectionCatalogDocument,
      ) => void;
      readonly onDriverConnect?: (entry: ConnectionCatalogEntry) => void;
    }) {
      let activeRegistry: EnvironmentRegistry.EnvironmentRegistry["Service"] | undefined;
      const targetStore = Persistence.ConnectionTargetStore.of({
        list: Ref.get(options.catalogRef).pipe(Effect.map((doc) => doc.targets)),
      });
      const registrationStore = Persistence.ConnectionRegistrationStore.of({
        register: (registration) =>
          Ref.update(options.catalogRef, (doc) => registerConnectionInCatalog(doc, registration)),
        replaceConnection: (replacement) =>
          (options.beforeReplaceConnection?.(options.catalogRef) ?? Effect.void).pipe(
            Effect.andThen(
              Ref.modify(options.catalogRef, (doc) => {
                const res = replaceConnectionInCatalog(doc, replacement);
                const nextDoc = res.replaced ? res.document : doc;
                const out: Persistence.ConnectionReplacementResult = {
                  replaced: res.replaced,
                  current: res.current,
                  previous: res.previous,
                  ...(res.acceptedIdentityUpdated === true
                    ? { acceptedIdentityUpdated: true }
                    : {}),
                };
                options.onReplaceConnectionResult?.(out, nextDoc);
                return [out, nextDoc] as const;
              }),
            ),
          ),
        removeIfMatching: (registration) =>
          Ref.modify(options.catalogRef, (doc) => {
            const res = removeConnectionRegistrationFromCatalog(doc, registration);
            return [
              { removed: res.removed, current: res.current },
              res.removed ? res.document : doc,
            ] as const;
          }),
        remove: (target) =>
          Ref.update(options.catalogRef, (doc) => removeConnectionFromCatalog(doc, target)),
        relabel: (environmentId, label) =>
          (options.beforeRelabel?.() ?? Effect.void).pipe(
            Effect.andThen(
              Ref.modify(options.catalogRef, (doc) => {
                const res = relabelConnectionInCatalog(doc, environmentId, label);
                return res === null
                  ? ([Option.none(), doc] as const)
                  : ([Option.some(res.target), res.document] as const);
              }),
            ),
          ),
      });
      const identityStore = Persistence.AcceptedStorageIdentityStore.of({
        get: (targetKey) =>
          Ref.get(options.catalogRef).pipe(
            Effect.map((doc) =>
              Option.fromUndefinedOr(
                doc.acceptedStorageIdentities.find((c) => c.targetKey === targetKey)
                  ?.storageInstanceId,
              ),
            ),
          ),
        accept: (identity) =>
          Ref.update(options.catalogRef, (doc) => ({
            ...doc,
            acceptedStorageIdentities: replaceCatalogValue(
              doc.acceptedStorageIdentities,
              (c) => c.targetKey,
              identity,
            ),
          })),
        rollbackAcceptance: (identity, previousStorageInstanceId) =>
          Ref.modify(options.catalogRef, (doc) => {
            const matches = doc.acceptedStorageIdentities.some(
              (c) =>
                c.targetKey === identity.targetKey &&
                c.storageInstanceId === identity.storageInstanceId,
            );
            if (!matches) return [false, doc] as const;
            const without = removeCatalogValue(
              doc.acceptedStorageIdentities,
              (c) => c.targetKey,
              identity.targetKey,
            );
            return [
              true,
              {
                ...doc,
                acceptedStorageIdentities:
                  previousStorageInstanceId === null
                    ? without
                    : replaceCatalogValue(without, (c) => c.targetKey, {
                        targetKey: identity.targetKey,
                        storageInstanceId: previousStorageInstanceId,
                      }),
              },
            ] as const;
          }),
        transition: (targetKey, decide) =>
          Effect.gen(function* () {
            if (options.beforeIdentityTransition !== undefined && activeRegistry !== undefined) {
              yield* options.beforeIdentityTransition(
                targetKey,
                options.catalogRef,
                activeRegistry,
              );
            }
            return yield* Ref.modify(options.catalogRef, (doc) => {
              const current =
                doc.acceptedStorageIdentities.find((c) => c.targetKey === targetKey)
                  ?.storageInstanceId ?? null;
              const res = decide(current);
              if (res.mutation._tag === "Keep") {
                return [res.result, doc] as const;
              }
              return [
                res.result,
                {
                  ...doc,
                  acceptedStorageIdentities: replaceCatalogValue(
                    doc.acceptedStorageIdentities,
                    (c) => c.targetKey,
                    {
                      targetKey,
                      storageInstanceId: res.mutation.storageInstanceId,
                    },
                  ),
                },
              ] as const;
            });
          }),
      });
      const profileStore = ConnectionProfileStore.ConnectionProfileStore.of({
        get: (connectionId) =>
          Ref.get(options.catalogRef).pipe(
            Effect.map((doc) =>
              Option.fromUndefinedOr(doc.profiles.find((p) => p.connectionId === connectionId)),
            ),
          ),
        put: (profile) =>
          Ref.update(options.catalogRef, (doc) => ({
            ...doc,
            profiles: replaceCatalogValue(doc.profiles, (p) => p.connectionId, profile),
          })),
        remove: (connectionId) =>
          Ref.update(options.catalogRef, (doc) => ({
            ...doc,
            profiles: removeCatalogValue(doc.profiles, (p) => p.connectionId, connectionId),
          })),
        compareAndSwapExpiresAt: (connectionId, expectedToken, expiresAt) =>
          Ref.modify(options.catalogRef, (doc) => {
            const res = compareAndSwapProfileExpiresAtInCatalog(
              doc,
              connectionId,
              expectedToken,
              expiresAt,
            );
            return [res.swapped, res.swapped ? res.document : doc] as const;
          }),
      });
      const credentialStore = ConnectionCredentialStore.ConnectionCredentialStore.of({
        get: (connectionId) =>
          Ref.get(options.catalogRef).pipe(
            Effect.map((doc) =>
              Option.fromUndefinedOr(
                doc.credentials.find((c) => c.connectionId === connectionId)?.credential,
              ),
            ),
          ),
        put: (connectionId, credential) =>
          Ref.update(options.catalogRef, (doc) => ({
            ...doc,
            credentials: replaceCatalogValue(doc.credentials, (c) => c.connectionId, {
              connectionId,
              credential,
            }),
          })),
        remove: (connectionId) =>
          Ref.update(options.catalogRef, (doc) => ({
            ...doc,
            credentials: removeCatalogValue(doc.credentials, (c) => c.connectionId, connectionId),
          })),
        putIfSaved: (connectionId, credential) =>
          Ref.modify(options.catalogRef, (doc) => {
            const next = replaceSavedConnectionCredential(doc, connectionId, credential);
            return next === null ? [false, doc] : [true, next];
          }),
        compareAndSwapCredential: (connectionId, predicate, next) =>
          Ref.modify(options.catalogRef, (doc) => {
            const current = doc.credentials.find(
              (c) => c.connectionId === connectionId,
            )?.credential;
            if (current === undefined || !predicate(current)) return [false, doc] as const;
            const resolvedNext = typeof next === "function" ? next(current) : next;
            const updated = replaceSavedConnectionCredential(doc, connectionId, resolvedNext);
            return updated === null ? [false, doc] : [true, updated];
          }),
      });
      const driver = ConnectionDriver.ConnectionDriver.of({
        connect: (entry, reportProgress) =>
          Effect.gen(function* () {
            options.onDriverConnect?.(entry);
            yield* reportProgress({ stage: "preparing" });
            const profile =
              Option.isSome(entry.profile) && entry.profile.value._tag === "BearerConnectionProfile"
                ? entry.profile.value
                : null;
            if (profile === null) {
              return yield* new ConnectionBlockedError({
                reason: "configuration",
                detail: "Missing profile",
              });
            }
            if (profile.hostKey === null) {
              return yield* new ConnectionBlockedError({
                reason: "authentication",
                detail: "Legacy token expired.",
              });
            }
            const desc = options.descriptorByUrl(profile.httpBaseUrl);
            const prepared: PreparedConnection = {
              environmentId: entry.target.environmentId,
              label: entry.target.label,
              descriptor: desc,
              httpBaseUrl: profile.httpBaseUrl,
              socketUrl: `${profile.wsBaseUrl}ws-e2ee`,
              httpAuthorization: null,
              e2ee: {
                hostKey: profile.hostKey,
                auth: { kind: "bearer", credential: "unused" },
              },
              target: entry.target,
            };
            // Real supervisor path verifies prepared storage identity before opening!
            yield* verifyPreparedStorageIdentity(prepared).pipe(
              Effect.provideService(Persistence.AcceptedStorageIdentityStore, identityStore),
            );
            yield* reportProgress({ stage: "opening", prepared });
            const session = {
              client: {} as RpcSession.RpcSession["client"],
              initialConfig: Effect.succeed({ environment: desc } as ServerConfig),
              ready: Effect.void,
              probe: Effect.void,
              closed: Effect.never,
              e2eeAuthenticated: Effect.succeed(null),
            } satisfies RpcSession.RpcSession;
            yield* reportProgress({ stage: "configuring", prepared, session });
            yield* reportProgress({ stage: "synchronizing", prepared, session });
            return { prepared, session, open: Effect.void };
          }),
      });
      const cacheStore = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeed(Option.none()),
        saveShell: () => Effect.void,
        loadThread: () => Effect.succeed(Option.none()),
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        clear: () => Effect.void,
      });
      const registry = yield* EnvironmentRegistry.make.pipe(
        Effect.provideService(Persistence.ConnectionTargetStore, targetStore),
        Effect.provideService(Persistence.ConnectionRegistrationStore, registrationStore),
        Effect.provideService(Persistence.AcceptedStorageIdentityStore, identityStore),
        Effect.provideService(Persistence.EnvironmentCacheStore, cacheStore),
        Effect.provideService(
          Persistence.EnvironmentOwnedDataCleanup,
          Persistence.EnvironmentOwnedDataCleanup.of({ clear: () => Effect.void }),
        ),
        Effect.provideService(ConnectionProfileStore.ConnectionProfileStore, profileStore),
        Effect.provideService(ConnectionCredentialStore.ConnectionCredentialStore, credentialStore),
        Effect.provideService(
          Connectivity.Connectivity,
          Connectivity.Connectivity.of({
            status: Effect.succeed("online"),
            changes: Stream.empty,
          }),
        ),
        Effect.provideService(ConnectionDriver.ConnectionDriver, driver),
        Effect.provideService(
          ConnectionWakeups.ConnectionWakeups,
          ConnectionWakeups.ConnectionWakeups.of({
            changes: Stream.empty,
            focusVisibility: Stream.empty,
          }),
        ),
        Effect.provideService(
          EnvironmentSelection,
          EnvironmentSelection.of({
            current: Effect.succeed(null),
            changes: Stream.empty,
          }),
        ),
        Effect.provideService(
          ClientCapabilities.SshEnvironmentGateway,
          ClientCapabilities.SshEnvironmentGateway.of({
            provision: () => Effect.die(new Error("unused")),
            ensureTunnel: () => Effect.die(new Error("unused")),
            mintBearer: () => Effect.die(new Error("unused")),
            disconnect: () => Effect.void,
          }),
        ),
        Effect.provideService(Random.Random, {
          nextDoubleUnsafe: () => 0.5,
          nextIntUnsafe: () => 0,
        }),
      );
      activeRegistry = registry;
      const httpLayer = remoteHttpClientLayer((input) =>
        Promise.resolve(Response.json(options.descriptorByUrl(String(input)))),
      );
      const sessions = RpcSession.RpcSessionFactory.of({
        connect: (prepared) =>
          Effect.gen(function* () {
            const reply = yield* options.sessionReplyByUrl(prepared.httpBaseUrl, prepared);
            const desc = options.descriptorByUrl(prepared.httpBaseUrl);
            return {
              client: {
                [WS_METHODS.authConfirmPairing]: () =>
                  (activeRegistry !== undefined
                    ? (options.onConfirmPairing?.(prepared, activeRegistry) ?? Effect.void)
                    : Effect.void
                  ).pipe(Effect.as({})),
              } as unknown as RpcSession.RpcSession["client"],
              connected: Effect.void,
              ready: Effect.void,
              initialConfig: Effect.succeed({
                environment: {
                  ...desc,
                  storageInstanceId: reply.storageInstanceId,
                },
              } as ServerConfig),
              probe: Effect.void,
              closed: Effect.never,
              e2eeAuthenticated: Effect.succeed({
                type: "e2ee_authenticated",
                storageInstanceId: reply.storageInstanceId,
                environmentId: desc.environmentId,
                credential: reply.credential,
                expiresAt: "2026-12-30T00:00:00.000Z",
                pairingConfirmationRequired: true,
              }),
              authenticatedSlot: Effect.succeed("primary"),
            } satisfies RpcSession.EstablishingRpcSession;
          }),
      });
      const runRePair = (
        envId: EnvironmentId,
        payload: RemotePairingCodePayload,
        rePairOptions?: { readonly confirmIdentityChange?: boolean },
      ) =>
        rePairSavedBearerServer(envId, encodePairingCode(payload), rePairOptions).pipe(
          Effect.provide(httpLayer),
          Effect.provideService(RpcSession.RpcSessionFactory, sessions),
          Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
          Effect.provideService(Persistence.AcceptedStorageIdentityStore, identityStore),
          Effect.provideService(
            ConnectionCredentialStore.ConnectionCredentialStore,
            credentialStore,
          ),
        );
      return { registry, runRePair };
    },
  );

  it.effect(
    "does not start supervisor before accepted storage identity is persisted on legacy Pair again, and rolls back cleanly on external identity race",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const legacyProfile = new BearerConnectionProfile({
            ...savedProfile,
            hostKey: null,
          });
          const catalogRef = yield* Ref.make<ConnectionCatalogDocument>({
            ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
            targets: [savedTarget],
            profiles: [legacyProfile],
            credentials: [{ connectionId: savedTarget.connectionId, credential: savedCredential }],
          });
          const newHostConnects: string[] = [];
          let desiredDuringTransition: boolean | null = null;
          let connectsDuringTransition = 0;

          const runtime = yield* makeCatalogRegistryRuntime({
            catalogRef,
            descriptorByUrl: () => descriptor({ storageInstanceId: STORAGE_IDENTITY }),
            sessionReplyByUrl: () =>
              Effect.succeed({
                storageInstanceId: STORAGE_IDENTITY,
                credential: "minted-new-cred",
              }),
            onDriverConnect: (entry) => {
              if (
                Option.isSome(entry.profile) &&
                entry.profile.value._tag === "BearerConnectionProfile" &&
                entry.profile.value.hostKey !== null
              ) {
                newHostConnects.push(entry.profile.value.hostKey);
              }
            },
            onConfirmPairing: (_prepared, reg) =>
              Effect.gen(function* () {
                // Yield to let any prematurely-started supervisor execute verifyPreparedStorageIdentity!
                for (let i = 0; i < 15; i += 1) yield* Effect.yieldNow;
                desiredDuringTransition = (yield* reg.state(savedEnvId).pipe(Effect.orDie)).desired;
                connectsDuringTransition = newHostConnects.length;
                expect((yield* Ref.get(catalogRef)).acceptedStorageIdentities).toEqual([
                  {
                    targetKey: storageIdentityTargetKey(savedTarget),
                    storageInstanceId: STORAGE_IDENTITY,
                  },
                ]);
              }),
          });

          yield* runtime.registry.start;
          for (let i = 0; i < 15; i += 1) yield* Effect.yieldNow;
          expect((yield* runtime.registry.state(savedEnvId)).phase).toBe("blocked");

          const result = yield* runtime.runRePair(savedEnvId, validPayload(), {
            confirmIdentityChange: true,
          });
          expect(result).toBe(savedEnvId);
          expect(desiredDuringTransition).toBe(false);
          expect(connectsDuringTransition).toBe(0);

          for (let i = 0; i < 20; i += 1) yield* Effect.yieldNow;
          expect((yield* runtime.registry.state(savedEnvId)).phase).toBe("connected");
          expect(newHostConnects).toEqual([HOST_KEY]);

          // External concurrent write during legacy Pair again must roll back cleanly without leaving the new storageInstanceId pinned.
          const raceCatalogRef = yield* Ref.make<ConnectionCatalogDocument>({
            ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
            targets: [savedTarget],
            profiles: [legacyProfile],
            credentials: [{ connectionId: savedTarget.connectionId, credential: savedCredential }],
          });
          let racedOnce = false;
          const raceRuntime = yield* makeCatalogRegistryRuntime({
            catalogRef: raceCatalogRef,
            descriptorByUrl: () => descriptor({ storageInstanceId: STORAGE_IDENTITY }),
            sessionReplyByUrl: () =>
              Effect.succeed({
                storageInstanceId: STORAGE_IDENTITY,
                credential: "minted-raced-cred",
              }),
            beforeReplaceConnection: (ref) =>
              Effect.gen(function* () {
                for (let i = 0; i < 10; i += 1) yield* Effect.yieldNow;
                if (!racedOnce) {
                  racedOnce = true;
                  yield* Ref.update(ref, (doc) => ({
                    ...doc,
                    acceptedStorageIdentities: replaceCatalogValue(
                      doc.acceptedStorageIdentities,
                      (c) => c.targetKey,
                      {
                        targetKey: storageIdentityTargetKey(savedTarget),
                        storageInstanceId: "external-winner-store",
                      },
                    ),
                  }));
                }
              }),
          });
          yield* raceRuntime.registry.start;
          for (let i = 0; i < 15; i += 1) yield* Effect.yieldNow;
          const racedRes = yield* raceRuntime
            .runRePair(savedEnvId, validPayload(), { confirmIdentityChange: true })
            .pipe(Effect.result);
          expect(Result.isFailure(racedRes)).toBe(true);
          const finalDoc = yield* Ref.get(raceCatalogRef);
          expect(finalDoc.acceptedStorageIdentities).toEqual([
            {
              targetKey: storageIdentityTargetKey(savedTarget),
              storageInstanceId: "external-winner-store",
            },
          ]);
          expect(finalDoc.profiles[0]).toEqual(legacyProfile);
          expect(finalDoc.credentials[0]?.credential).toEqual(savedCredential);
          expect((yield* raceRuntime.registry.state(savedEnvId)).desired).toBe(true);
        }),
      ),
  );

  it.effect(
    "serializes two concurrent tabs running legacy Pair again for Host A and Host B with zero corrupted pin",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const hostKeyA = "HcMLXPPBHFNvcbHrCVMH-DMh49rd5AGCzSCqAVJ49hA"; // gitleaks:allow
          const hostKeyB = "HcMLXPPBHFNvcbHrCVMH-DMh49rd5AGCzSCqAVJ49hB"; // gitleaks:allow
          const storageA = "storage-host-a";
          const storageB = "storage-host-b";
          const legacyProfile = new BearerConnectionProfile({
            ...savedProfile,
            hostKey: null,
          });
          const sharedCatalog = yield* Ref.make<ConnectionCatalogDocument>({
            ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
            targets: [savedTarget],
            profiles: [legacyProfile],
            credentials: [{ connectionId: savedTarget.connectionId, credential: savedCredential }],
          });
          const bPaused = yield* Deferred.make<void>();
          const releaseB = yield* Deferred.make<void>();
          const aBeforeIdentity = yield* Deferred.make<void>();
          const releaseAIdentity = yield* Deferred.make<void>();

          const aConnects: string[] = [];
          let aDesiredBeforeIdentity: boolean | null = null;
          let aConnectsBeforeIdentity = 0;

          const tabA = yield* makeCatalogRegistryRuntime({
            catalogRef: sharedCatalog,
            descriptorByUrl: (url) =>
              descriptor({ storageInstanceId: url.includes("host-a") ? storageA : storageB }),
            sessionReplyByUrl: () =>
              Effect.succeed({ storageInstanceId: storageA, credential: "cred-a" }),
            onDriverConnect: (entry) => {
              if (
                Option.isSome(entry.profile) &&
                entry.profile.value._tag === "BearerConnectionProfile" &&
                entry.profile.value.hostKey !== null
              ) {
                aConnects.push(entry.profile.value.hostKey);
              }
            },
            onConfirmPairing: (_prepared, reg) =>
              Effect.gen(function* () {
                for (let i = 0; i < 10; i += 1) yield* Effect.yieldNow;
                aDesiredBeforeIdentity = (yield* reg.state(savedEnvId).pipe(Effect.orDie)).desired;
                aConnectsBeforeIdentity = aConnects.length;
                yield* Deferred.succeed(aBeforeIdentity, undefined);
                yield* Deferred.await(releaseAIdentity);
              }),
          });
          const tabB = yield* makeCatalogRegistryRuntime({
            catalogRef: sharedCatalog,
            descriptorByUrl: (url) =>
              descriptor({ storageInstanceId: url.includes("host-a") ? storageA : storageB }),
            sessionReplyByUrl: () =>
              Deferred.succeed(bPaused, undefined).pipe(
                Effect.andThen(Deferred.await(releaseB)),
                Effect.as({ storageInstanceId: storageB, credential: "cred-b" }),
              ),
          });

          const fiberB = yield* tabB
            .runRePair(
              savedEnvId,
              validPayload({
                endpoint: "http://host-b.example.test:3773",
                hostKey: hostKeyB,
                storageInstanceId: storageB,
              }),
              { confirmIdentityChange: true },
            )
            .pipe(Effect.result, Effect.forkChild);
          yield* Deferred.await(bPaused);

          const fiberA = yield* tabA
            .runRePair(
              savedEnvId,
              validPayload({
                endpoint: "http://host-a.example.test:3773",
                hostKey: hostKeyA,
                storageInstanceId: storageA,
              }),
              { confirmIdentityChange: true },
            )
            .pipe(Effect.result, Effect.forkChild);

          // Pause Tab A right after replaceBearerConnection and before identities.transition,
          // then let Tab B try to write concurrently.
          yield* Deferred.await(aBeforeIdentity);
          yield* Deferred.succeed(releaseB, undefined);
          const resultB = yield* Fiber.join(fiberB);

          yield* Deferred.succeed(releaseAIdentity, undefined);
          const resultA = yield* Fiber.join(fiberA);
          expect(aDesiredBeforeIdentity).toBe(false);
          expect(aConnectsBeforeIdentity).toBe(0);
          expect(Result.isFailure(resultB)).toBe(true);
          expect(resultA).toEqual(Result.succeed(savedEnvId));

          const doc = yield* Ref.get(sharedCatalog);
          expect(doc.acceptedStorageIdentities).toEqual([
            { targetKey: storageIdentityTargetKey(savedTarget), storageInstanceId: storageA },
          ]);
          const prof = doc.profiles.find((p) => p.connectionId === savedTarget.connectionId);
          expect(prof?._tag === "BearerConnectionProfile" ? prof.hostKey : null).toBe(hostKeyA);
          expect(
            doc.credentials.find((c) => c.connectionId === savedTarget.connectionId)?.credential,
          ).toEqual(
            new BearerConnectionCredential({
              token: "cred-a",
              expiresAt: "2026-12-30T00:00:00.000Z",
            }),
          );
        }),
      ),
  );

  it.effect(
    "losing tab replaceBearerConnection sees winning tab committed storageInstanceId atomically with zero supervisor race",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const hostKeyA = "HcMLXPPBHFNvcbHrCVMH-DMh49rd5AGCzSCqAVJ49hA"; // gitleaks:allow
          const hostKeyB = "HcMLXPPBHFNvcbHrCVMH-DMh49rd5AGCzSCqAVJ49hB"; // gitleaks:allow
          const storageA = "storage-host-a";
          const storageB = "storage-host-b";
          const legacyProfile = new BearerConnectionProfile({
            ...savedProfile,
            hostKey: null,
          });
          const sharedCatalog = yield* Ref.make<ConnectionCatalogDocument>({
            ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
            targets: [savedTarget],
            profiles: [legacyProfile],
            credentials: [{ connectionId: savedTarget.connectionId, credential: savedCredential }],
          });
          const bPaused = yield* Deferred.make<void>();
          const releaseB = yield* Deferred.make<void>();
          const aReplaced = yield* Deferred.make<void>();
          const releaseAIdentity = yield* Deferred.make<void>();
          const releaseAConfirm = yield* Deferred.make<void>();

          let tabBLosingSnapshot: {
            readonly replaced: boolean;
            readonly currentHostKey: string | null;
            readonly acceptedIdentities: ConnectionCatalogDocument["acceptedStorageIdentities"];
          } | null = null;
          const tabBDriverConnects: Array<{
            readonly hostKey: string | null;
            readonly acceptedIdentities: ConnectionCatalogDocument["acceptedStorageIdentities"];
          }> = [];

          const tabA = yield* makeCatalogRegistryRuntime({
            catalogRef: sharedCatalog,
            descriptorByUrl: (url) =>
              descriptor({ storageInstanceId: url.includes("host-a") ? storageA : storageB }),
            sessionReplyByUrl: () =>
              Effect.succeed({ storageInstanceId: storageA, credential: "cred-a" }),
            beforeIdentityTransition: () =>
              Deferred.succeed(aReplaced, undefined).pipe(
                Effect.andThen(Deferred.await(releaseAIdentity)),
              ),
            onConfirmPairing: () =>
              Deferred.succeed(aReplaced, undefined).pipe(
                Effect.andThen(Deferred.await(releaseAConfirm)),
              ),
          });
          const tabB = yield* makeCatalogRegistryRuntime({
            catalogRef: sharedCatalog,
            descriptorByUrl: (url) =>
              descriptor({ storageInstanceId: url.includes("host-a") ? storageA : storageB }),
            sessionReplyByUrl: () =>
              Deferred.succeed(bPaused, undefined).pipe(
                Effect.andThen(Deferred.await(releaseB)),
                Effect.as({ storageInstanceId: storageB, credential: "cred-b" }),
              ),
            onReplaceConnectionResult: (result, doc) => {
              if (!result.replaced) {
                tabBLosingSnapshot = {
                  replaced: result.replaced,
                  currentHostKey:
                    result.current !== null &&
                    Option.isSome(result.current.profile) &&
                    result.current.profile.value._tag === "BearerConnectionProfile"
                      ? result.current.profile.value.hostKey
                      : null,
                  acceptedIdentities: doc.acceptedStorageIdentities,
                };
              }
            },
            onDriverConnect: (entry) => {
              const doc = Ref.getUnsafe(sharedCatalog);
              tabBDriverConnects.push({
                hostKey:
                  Option.isSome(entry.profile) &&
                  entry.profile.value._tag === "BearerConnectionProfile"
                    ? entry.profile.value.hostKey
                    : null,
                acceptedIdentities: doc.acceptedStorageIdentities,
              });
            },
          });

          const fiberB = yield* tabB
            .runRePair(
              savedEnvId,
              validPayload({
                endpoint: "http://host-b.example.test:3773",
                hostKey: hostKeyB,
                storageInstanceId: storageB,
              }),
              { confirmIdentityChange: true },
            )
            .pipe(Effect.result, Effect.forkChild);
          yield* Deferred.await(bPaused);

          // Tab A commits replacement and pauses right after replaceBearerConnection
          // (either before standalone identities.transition or inside authConfirmPairing).
          const fiberA = yield* tabA
            .runRePair(
              savedEnvId,
              validPayload({
                endpoint: "http://host-a.example.test:3773",
                hostKey: hostKeyA,
                storageInstanceId: storageA,
              }),
              { confirmIdentityChange: true },
            )
            .pipe(Effect.result, Effect.forkChild);
          yield* Deferred.await(aReplaced);

          // Release Tab B immediately after Tab A's replaceBearerConnection:
          // Tab B's losing replaceBearerConnection sees Tab A's committed entry AND must
          // already see Tab A's committed storageA atomically!
          yield* Deferred.succeed(releaseB, undefined);
          const resultB = yield* Fiber.join(fiberB);
          yield* Deferred.succeed(releaseAIdentity, undefined);
          yield* Deferred.succeed(releaseAConfirm, undefined);
          const resultA = yield* Fiber.join(fiberA);

          expect(Result.isFailure(resultB)).toBe(true);
          expect(tabBLosingSnapshot).toEqual({
            replaced: false,
            currentHostKey: hostKeyA,
            acceptedIdentities: [
              { targetKey: storageIdentityTargetKey(savedTarget), storageInstanceId: storageA },
            ],
          });
          // If Tab B's supervisor ran on the winning entry, storageA was already present (never uncommitted/hostKeyB).
          expect(tabBDriverConnects.every((c) => c.hostKey !== hostKeyB)).toBe(true);
          expect(
            tabBDriverConnects
              .filter((c) => c.hostKey === hostKeyA)
              .every((c) =>
                c.acceptedIdentities.some(
                  (id) =>
                    id.targetKey === storageIdentityTargetKey(savedTarget) &&
                    id.storageInstanceId === storageA,
                ),
              ),
          ).toBe(true);

          expect(resultA).toEqual(Result.succeed(savedEnvId));
        }),
      ),
  );

  it.effect(
    "interrupting rePairSavedBearerServer right after authConfirmPairing resolves before retryNow acquires lease lock leaves environment desired",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const legacyProfile = new BearerConnectionProfile({
            ...savedProfile,
            hostKey: null,
          });
          const catalogRef = yield* Ref.make<ConnectionCatalogDocument>({
            ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
            targets: [savedTarget],
            profiles: [legacyProfile],
            credentials: [{ connectionId: savedTarget.connectionId, credential: savedCredential }],
          });
          const confirmPaused = yield* Deferred.make<void>();
          const releaseConfirm = yield* Deferred.make<void>();
          const relabelHoldingLock = yield* Deferred.make<void>();
          const releaseRelabel = yield* Deferred.make<void>();

          const runtime = yield* makeCatalogRegistryRuntime({
            catalogRef,
            descriptorByUrl: () => descriptor({ storageInstanceId: STORAGE_IDENTITY }),
            sessionReplyByUrl: () =>
              Effect.succeed({
                storageInstanceId: STORAGE_IDENTITY,
                credential: "minted-interrupt-cred",
              }),
            onConfirmPairing: () =>
              Deferred.succeed(confirmPaused, undefined).pipe(
                Effect.andThen(Deferred.await(releaseConfirm)),
              ),
            beforeRelabel: () =>
              Deferred.succeed(relabelHoldingLock, undefined).pipe(
                Effect.andThen(Deferred.await(releaseRelabel)),
              ),
          });

          yield* runtime.registry.start;
          for (let i = 0; i < 10; i += 1) yield* Effect.yieldNow;

          const rePairFiber = yield* runtime
            .runRePair(savedEnvId, validPayload(), { confirmIdentityChange: true })
            .pipe(Effect.forkChild);

          yield* Deferred.await(confirmPaused);

          // Hold the environment lease lock via rename before authConfirmPairing resolves,
          // so registry.retryNow blocks waiting on withLeaseLock right after markAuthorityOwned().
          const renameFiber = yield* runtime.registry
            .rename(savedEnvId, "Renamed During RePair")
            .pipe(Effect.forkChild);
          yield* Deferred.await(relabelHoldingLock);

          // Resolve authConfirmPairing, let rePairFiber advance past markAuthorityOwned() into
          // retryNow (waiting on withLeaseLock), then interrupt rePairFiber before releasing lock.
          yield* Deferred.succeed(releaseConfirm, undefined);
          for (let i = 0; i < 15; i += 1) yield* Effect.yieldNow;

          const interrupting = yield* Effect.forkChild(Fiber.interrupt(rePairFiber));
          for (let i = 0; i < 5; i += 1) yield* Effect.yieldNow;
          yield* Deferred.succeed(releaseRelabel, undefined);

          yield* Fiber.join(renameFiber);
          yield* Fiber.await(rePairFiber);
          yield* Fiber.await(interrupting);

          for (let i = 0; i < 15; i += 1) yield* Effect.yieldNow;
          const finalState = yield* runtime.registry.state(savedEnvId);
          expect(finalState.desired).toBe(true);
          expect(finalState.phase).toBe("connected");
        }),
      ),
  );

  it.effect(
    "refuses a concurrent Pair again on the same healthy server when another attempt already replaced the credential, preserving original working credential on rollback",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const origCredential = new BearerConnectionCredential({
            token: "orig-working-cred",
            expiresAt: "2026-12-20T00:00:00.000Z",
          });
          const sharedCatalog = yield* Ref.make<ConnectionCatalogDocument>({
            ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
            targets: [savedTarget],
            profiles: [savedProfile],
            credentials: [{ connectionId: savedTarget.connectionId, credential: origCredential }],
            acceptedStorageIdentities: [
              {
                targetKey: storageIdentityTargetKey(savedTarget),
                storageInstanceId: STORAGE_IDENTITY,
              },
            ],
          });
          const attempt1InConfirm = yield* Deferred.make<void>();
          const releaseAttempt1Confirm = yield* Deferred.make<void>();
          const attempt2Paused = yield* Deferred.make<void>();
          const releaseAttempt2 = yield* Deferred.make<void>();
          const confirmCalls: string[] = [];

          const makeAttemptRuntime = (options: {
            readonly onAttemptConfirm: (
              prepared: PreparedConnection,
            ) => Effect.Effect<void, EnvironmentAuthorizationError>;
            readonly beforeAttempt2Session?: () => Effect.Effect<void>;
          }) =>
            makeCatalogRegistryRuntime({
              catalogRef: sharedCatalog,
              descriptorByUrl: () => descriptor({ storageInstanceId: STORAGE_IDENTITY }),
              sessionReplyByUrl: (_url, prepared) => {
                const pairingToken =
                  prepared.e2ee?.auth.kind === "pairing" ? prepared.e2ee.auth.token : "";
                return (options.beforeAttempt2Session?.() ?? Effect.void).pipe(
                  Effect.as({
                    storageInstanceId: STORAGE_IDENTITY,
                    credential: pairingToken === "BCDFGHJKMNP1" ? "cred-1" : "cred-2",
                  }),
                );
              },
              onConfirmPairing: (prepared) => options.onAttemptConfirm(prepared),
            });

          const tab1 = yield* makeAttemptRuntime({
            onAttemptConfirm: (prepared) =>
              Effect.gen(function* () {
                const token =
                  prepared.e2ee?.auth.kind === "pairing" ? prepared.e2ee.auth.token : "";
                confirmCalls.push(token);
                yield* Deferred.succeed(attempt1InConfirm, undefined);
                yield* Deferred.await(releaseAttempt1Confirm);
                return yield* new EnvironmentAuthorizationError({
                  message: "confirmation rejected for attempt 1",
                  requiredScope: "access:write",
                });
              }),
          });
          const tab2 = yield* makeAttemptRuntime({
            beforeAttempt2Session: () =>
              Deferred.succeed(attempt2Paused, undefined).pipe(
                Effect.andThen(Deferred.await(releaseAttempt2)),
              ),
            onAttemptConfirm: (prepared) =>
              Effect.gen(function* () {
                const token =
                  prepared.e2ee?.auth.kind === "pairing" ? prepared.e2ee.auth.token : "";
                confirmCalls.push(token);
                return yield* new EnvironmentAuthorizationError({
                  message: "confirmation rejected for attempt 2",
                  requiredScope: "access:write",
                });
              }),
          });

          const code1 = validPayload({
            endpoint: savedProfile.httpBaseUrl,
            token: "BCDFGHJKMNP1", // gitleaks:allow
          });
          const code2 = validPayload({
            endpoint: savedProfile.httpBaseUrl,
            token: "BCDFGHJKMNP2", // gitleaks:allow
          });

          const fiber2 = yield* tab2
            .runRePair(savedEnvId, code2)
            .pipe(Effect.result, Effect.forkChild);
          yield* Deferred.await(attempt2Paused);

          // Attempt 1 writes cred-1 and pauses in confirmation holding the slot.
          const fiber1 = yield* tab1
            .runRePair(savedEnvId, code1)
            .pipe(Effect.result, Effect.forkChild);
          yield* Deferred.await(attempt1InConfirm);

          // Release Attempt 2 while Attempt 1 holds the slot; Attempt 2 must fail cleanly at the
          // catalog CAS without overwriting cred-1 or reaching confirmation.
          yield* Deferred.succeed(releaseAttempt2, undefined);
          const result2 = yield* Fiber.join(fiber2);

          // Now fail Attempt 1's confirmation; Attempt 1 must restore orig-working-cred intact.
          yield* Deferred.succeed(releaseAttempt1Confirm, undefined);
          const result1 = yield* Fiber.join(fiber1);

          expect(Result.isFailure(result2)).toBe(true);
          if (Result.isFailure(result2)) {
            expect(result2.failure).toBeInstanceOf(PairingAddError);
            if (result2.failure._tag === "PairingAddError") {
              expect(result2.failure.reason).toBe("local-persistence-failed");
              expect(result2.failure.detail).toContain("removed or modified concurrently");
            }
          }
          expect(Result.isFailure(result1)).toBe(true);
          expect(confirmCalls).toEqual(["BCDFGHJKMNP1"]);

          const finalDoc = yield* Ref.get(sharedCatalog);
          expect(
            finalDoc.credentials.find((c) => c.connectionId === savedTarget.connectionId)
              ?.credential,
          ).toEqual(origCredential);
        }),
      ),
  );
});
