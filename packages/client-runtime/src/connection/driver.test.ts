import {
  AuthSessionRenewalError,
  EnvironmentId,
  ORCHESTRATION_WS_METHODS,
  WS_METHODS,
  type ServerConfig,
} from "@bibcode/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { RpcClientDefect, RpcClientError } from "effect/rpc/RpcClientError";
import { makeTestExecutionEnvironmentCapabilities } from "@bibcode/shared/testSupport";

import * as Persistence from "../platform/persistence.ts";
import type { EstablishingRpcSession } from "../rpc/session.ts";
import * as RpcSessionFactory from "../rpc/session.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  type ConnectionCatalogEntry,
  type ConnectionCredential,
  type ConnectionProfile,
} from "./catalog.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import * as ConnectionDriver from "./driver.ts";
import * as ConnectionProfileStore from "./profileStore.ts";
import {
  BearerConnectionTarget,
  ConnectionStorageChangedError,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  type ConnectionAttemptError,
  type PreparedConnection,
} from "./model.ts";
import * as ConnectionResolver from "./resolver.ts";

type IdentityMutation =
  | { readonly _tag: "Keep" }
  | { readonly _tag: "Set"; readonly storageInstanceId: string };

interface IdentityTransition<A> {
  readonly result: A;
  readonly mutation: IdentityMutation;
}

function target(suffix: string) {
  return new PrimaryConnectionTarget({
    environmentId: EnvironmentId.make(`environment-${suffix}`),
    label: `Environment ${suffix}`,
    httpBaseUrl: `https://${suffix}.example.test`,
    wsBaseUrl: `wss://${suffix}.example.test`,
  });
}

function prepared(
  connectionTarget: PrimaryConnectionTarget,
  storageInstanceId: string | null,
): PreparedConnection {
  return {
    environmentId: connectionTarget.environmentId,
    label: connectionTarget.label,
    descriptor: {
      environmentId: connectionTarget.environmentId,
      label: connectionTarget.label,
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0-test",
      storageInstanceId,
      bootId: null,
      remoteUpdateSupport: null,
      remoteProtocolVersion: 1,
      minCompatibleRemoteProtocol: 1,
      capabilities: makeTestExecutionEnvironmentCapabilities({ repositoryIdentity: true }),
    },
    httpBaseUrl: connectionTarget.httpBaseUrl,
    socketUrl: `${connectionTarget.wsBaseUrl}/ws`,
    httpAuthorization: null,
    e2ee: null,
    target: connectionTarget,
  };
}

function entry(connectionTarget: PrimaryConnectionTarget): ConnectionCatalogEntry {
  return { target: connectionTarget, profile: Option.none() };
}

function serverConfig(
  connection: PreparedConnection,
  storageInstanceId: string | null,
): ServerConfig {
  return {
    environment: { ...connection.descriptor, storageInstanceId },
  } as ServerConfig;
}

const makeBarrier = Effect.fn("TestConnectionDriver.makeBarrier")(function* (participants: number) {
  const arrivals = yield* Ref.make(0);
  const release = yield* Deferred.make<void>();
  return () =>
    Ref.updateAndGet(arrivals, (count) => count + 1).pipe(
      Effect.tap((count) =>
        count === participants ? Deferred.succeed(release, undefined) : Effect.void,
      ),
      Effect.andThen(Deferred.await(release)),
    );
});

const makeIdentityStore = Effect.fn("TestConnectionDriver.makeIdentityStore")(function* (
  initial: ReadonlyMap<string, string>,
  beforeReadOrTransition: Effect.Effect<void> = Effect.void,
  options?: { readonly failMutation?: boolean },
) {
  const accepted = yield* Ref.make(new Map(initial));
  const writes = yield* Ref.make<ReadonlyArray<Persistence.AcceptedStorageIdentity>>([]);
  const service = {
    get: (targetKey: string) =>
      Ref.get(accepted).pipe(
        Effect.map((current) => Option.fromUndefinedOr(current.get(targetKey))),
        Effect.flatMap((snapshot) => beforeReadOrTransition.pipe(Effect.as(snapshot))),
      ),
    accept: (identity: Persistence.AcceptedStorageIdentity) =>
      options?.failMutation === true
        ? Effect.fail(
            new Persistence.ConnectionPersistenceError({
              operation: "accept-storage-identity",
              message: "Catalog writer is unavailable.",
            }),
          )
        : Ref.update(accepted, (current) => {
            const next = new Map(current);
            next.set(identity.targetKey, identity.storageInstanceId);
            return next;
          }).pipe(Effect.andThen(Ref.update(writes, (current) => [...current, identity]))),
    rollbackAcceptance: (
      identity: Persistence.AcceptedStorageIdentity,
      previousStorageInstanceId: string | null,
    ) =>
      options?.failMutation === true
        ? Effect.fail(
            new Persistence.ConnectionPersistenceError({
              operation: "accept-storage-identity",
              message: "Catalog writer is unavailable.",
            }),
          )
        : Ref.modify(accepted, (current) => {
            if (current.get(identity.targetKey) !== identity.storageInstanceId) {
              return [false, current] as const;
            }
            const next = new Map(current);
            if (previousStorageInstanceId === null) next.delete(identity.targetKey);
            else next.set(identity.targetKey, previousStorageInstanceId);
            return [true, next] as const;
          }),
    transition: <A>(
      targetKey: string,
      decide: (acceptedStorageInstanceId: string | null) => IdentityTransition<A>,
    ) =>
      beforeReadOrTransition.pipe(
        Effect.andThen(
          options?.failMutation === true
            ? Ref.get(accepted).pipe(
                Effect.flatMap((current) => {
                  const transition = decide(current.get(targetKey) ?? null);
                  return transition.mutation._tag === "Keep"
                    ? Effect.succeed(transition.result)
                    : Effect.fail(
                        new Persistence.ConnectionPersistenceError({
                          operation: "accept-storage-identity",
                          message: "Catalog writer is unavailable.",
                        }),
                      );
                }),
              )
            : Ref.modify(accepted, (current) => {
                const transition = decide(current.get(targetKey) ?? null);
                if (transition.mutation._tag === "Keep") {
                  return [transition.result, current] as const;
                }
                const next = new Map(current);
                next.set(targetKey, transition.mutation.storageInstanceId);
                return [transition.result, next] as const;
              }),
        ),
      ),
  };
  return {
    accepted,
    identities: Persistence.AcceptedStorageIdentityStore.of(service),
    writes,
  };
});

const makeDriver = Effect.fn("TestConnectionDriver.make")(function* (
  reportedByEnvironment: ReadonlyMap<string, string | null>,
  sessionReportedByEnvironment: ReadonlyMap<string, string | null>,
  identities: Persistence.AcceptedStorageIdentityStore["Service"],
  options?: {
    readonly connected?: Effect.Effect<void, ConnectionAttemptError>;
    readonly ready?: Effect.Effect<void, ConnectionAttemptError>;
    readonly initialConfig?: Effect.Effect<ServerConfig, ConnectionAttemptError>;
  },
) {
  const sessionCount = yield* Ref.make(0);
  const sessionReleaseCount = yield* Ref.make(0);
  const resolver = ConnectionResolver.ConnectionResolver.of({
    prepare: (catalogEntry) =>
      Effect.succeed(
        prepared(
          catalogEntry.target as PrimaryConnectionTarget,
          reportedByEnvironment.get(catalogEntry.target.environmentId) ?? null,
        ),
      ),
  });
  const sessions = RpcSessionFactory.RpcSessionFactory.of({
    connect: (connection) =>
      Effect.acquireRelease(
        Ref.update(sessionCount, (count) => count + 1).pipe(
          Effect.as({
            client: {} as EstablishingRpcSession["client"],
            connected: options?.connected ?? Effect.void,
            initialConfig:
              options?.initialConfig ??
              Effect.succeed(
                serverConfig(
                  connection,
                  sessionReportedByEnvironment.get(connection.environmentId) ?? null,
                ),
              ),
            ready: options?.ready ?? Effect.void,
            probe: Effect.void,
            closed: Effect.never,
            e2eeAuthenticated: Effect.succeed(null),
            authenticatedSlot: Effect.succeed(null),
          } satisfies EstablishingRpcSession),
        ),
        () => Ref.update(sessionReleaseCount, (count) => count + 1),
      ),
  });
  const driver = yield* ConnectionDriver.make.pipe(
    Effect.provideService(ConnectionResolver.ConnectionResolver, resolver),
    Effect.provideService(RpcSessionFactory.RpcSessionFactory, sessions),
    Effect.provideService(Persistence.AcceptedStorageIdentityStore, identities),
  );
  return { driver, sessionCount, sessionReleaseCount };
});

describe("ConnectionDriver storage identity", () => {
  it.effect(
    "reports configuring only after connection and synchronizing only after verified config",
    () =>
      Effect.gen(function* () {
        const connectionTarget = target("progress");
        const store = yield* makeIdentityStore(new Map([["platform:primary", "store-a"]]));
        const connected = yield* Deferred.make<void>();
        const ready = yield* Deferred.make<void>();
        const initialConfig = yield* Deferred.make<ServerConfig>();
        const harness = yield* makeDriver(
          new Map([[connectionTarget.environmentId, "store-a"]]),
          new Map([[connectionTarget.environmentId, "store-a"]]),
          store.identities,
          {
            connected: Deferred.await(connected),
            ready: Deferred.await(ready),
            initialConfig: Deferred.await(initialConfig),
          },
        );
        const stages = yield* Ref.make<ReadonlyArray<string>>([]);
        const connecting = yield* harness.driver
          .connect(entry(connectionTarget), (progress) =>
            Ref.update(stages, (current) => [...current, progress.stage]),
          )
          .pipe(Effect.forkChild);

        yield* TestClock.adjust(0);
        expect(yield* Ref.get(stages)).toEqual(["preparing", "opening"]);
        yield* Deferred.succeed(connected, undefined);
        yield* TestClock.adjust(0);
        expect(yield* Ref.get(stages)).toEqual(["preparing", "opening", "configuring"]);
        yield* Deferred.succeed(ready, undefined);
        yield* TestClock.adjust(0);
        expect(yield* Ref.get(stages)).toEqual(["preparing", "opening", "configuring"]);
        yield* Deferred.succeed(
          initialConfig,
          serverConfig(prepared(connectionTarget, "store-a"), "store-a"),
        );
        yield* Fiber.join(connecting);
        expect(yield* Ref.get(stages)).toEqual([
          "preparing",
          "opening",
          "configuring",
          "synchronizing",
        ]);
      }),
  );

  it.effect("hands consumers the session at configuring and keeps it as the lease", () =>
    Effect.gen(function* () {
      const connectionTarget = target("early");
      const store = yield* makeIdentityStore(new Map([["platform:primary", "store-a"]]));
      const ready = yield* Deferred.make<void>();
      const harness = yield* makeDriver(
        new Map([[connectionTarget.environmentId, "store-a"]]),
        new Map([[connectionTarget.environmentId, "store-a"]]),
        store.identities,
        { ready: Deferred.await(ready) },
      );
      const early = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const connecting = yield* harness.driver
        .connect(entry(connectionTarget), (progress) =>
          progress.stage === "configuring" &&
          progress.session !== undefined &&
          progress.session !== null
            ? Ref.update(early, (current) => [...current, progress.session])
            : Effect.void,
        )
        .pipe(Effect.forkChild);

      yield* TestClock.adjust(0);
      // Consumers can subscribe before the config and identity check, a round trip sooner.
      expect(yield* Ref.get(early)).toHaveLength(1);
      yield* Deferred.succeed(ready, undefined);
      const lease = yield* Fiber.join(connecting);
      // The same object, so consumers do not subscribe a second time.
      expect(lease.session).toBe((yield* Ref.get(early))[0]);
    }),
  );

  it.effect("releases a failed connection without reporting configuring", () =>
    Effect.gen(function* () {
      const connectionTarget = target("failed-connect");
      const store = yield* makeIdentityStore(new Map([["platform:primary", "store-a"]]));
      const failure = new ConnectionTransientError({
        reason: "transport",
        detail: "Socket closed before opening.",
      });
      const harness = yield* makeDriver(
        new Map([[connectionTarget.environmentId, "store-a"]]),
        new Map([[connectionTarget.environmentId, "store-a"]]),
        store.identities,
        { connected: Effect.fail(failure) },
      );
      const stages = yield* Ref.make<ReadonlyArray<string>>([]);
      const result = yield* Effect.scoped(
        harness.driver
          .connect(entry(connectionTarget), (progress) =>
            Ref.update(stages, (current) => [...current, progress.stage]),
          )
          .pipe(Effect.result),
      );

      expect(result).toEqual(Result.fail(failure));
      expect(yield* Ref.get(stages)).toEqual(["preparing", "opening"]);
      expect(yield* Ref.get(harness.sessionReleaseCount)).toBe(1);
    }),
  );

  it.effect("allows only one concurrent bootstrap winner to open a session", () =>
    Effect.gen(function* () {
      const firstTarget = target("first");
      const secondTarget = target("second");
      const barrier = yield* makeBarrier(2);
      const store = yield* makeIdentityStore(new Map(), barrier());
      const harness = yield* makeDriver(
        new Map([
          [firstTarget.environmentId, "store-a"],
          [secondTarget.environmentId, "store-b"],
        ]),
        new Map([
          [firstTarget.environmentId, "store-a"],
          [secondTarget.environmentId, "store-b"],
        ]),
        store.identities,
      );

      const results = yield* Effect.scoped(
        Effect.all(
          [
            harness.driver.connect(entry(firstTarget), () => Effect.void).pipe(Effect.result),
            harness.driver.connect(entry(secondTarget), () => Effect.void).pipe(Effect.result),
          ],
          { concurrency: "unbounded" },
        ),
      );

      expect(results.filter(Result.isSuccess)).toHaveLength(1);
      expect(results.filter(Result.isFailure)).toHaveLength(1);
      const failure = results.find(Result.isFailure);
      expect(failure?.failure).toBeInstanceOf(ConnectionStorageChangedError);
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      expect([...(yield* Ref.get(store.accepted)).values()]).toHaveLength(1);
    }),
  );

  it.effect(
    "closes a session whose initial config reports a changed store before synchronization",
    () =>
      Effect.gen(function* () {
        const connectionTarget = target("toctou");
        const store = yield* makeIdentityStore(new Map([["platform:primary", "store-a"]]));
        const harness = yield* makeDriver(
          new Map([[connectionTarget.environmentId, "store-a"]]),
          new Map([[connectionTarget.environmentId, "store-b"]]),
          store.identities,
        );
        const stages = yield* Ref.make<ReadonlyArray<ConnectionDriver.ConnectionDriverProgress>>(
          [],
        );

        const result = yield* Effect.scoped(
          harness.driver
            .connect(entry(connectionTarget), (progress) =>
              Ref.update(stages, (current) => [...current, progress]),
            )
            .pipe(Effect.result),
        );

        expect(Result.isFailure(result)).toBe(true);
        if (Result.isFailure(result)) {
          expect(result.failure).toMatchObject({
            _tag: "ConnectionStorageChangedError",
            acceptedStorageInstanceId: "store-a",
            reportedStorageInstanceId: "store-b",
          });
        }
        expect((yield* Ref.get(stages)).map((progress) => progress.stage)).toEqual([
          "preparing",
          "opening",
          "configuring",
        ]);
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);
        expect(yield* Ref.get(harness.sessionReleaseCount)).toBe(1);
        expect(yield* Ref.get(store.accepted)).toEqual(new Map([["platform:primary", "store-a"]]));
        expect(yield* Ref.get(store.writes)).toEqual([]);
      }),
  );

  it.effect("publishes synchronization after a matching session config is ready", () =>
    Effect.gen(function* () {
      const connectionTarget = target("matching");
      const store = yield* makeIdentityStore(new Map([["platform:primary", "store-a"]]));
      const harness = yield* makeDriver(
        new Map([[connectionTarget.environmentId, "store-a"]]),
        new Map([[connectionTarget.environmentId, "store-a"]]),
        store.identities,
      );
      const stages = yield* Ref.make<ReadonlyArray<ConnectionDriver.ConnectionDriverProgress>>([]);

      const result = yield* Effect.scoped(
        harness.driver
          .connect(entry(connectionTarget), (progress) =>
            Ref.update(stages, (current) => [...current, progress]),
          )
          .pipe(Effect.result),
      );

      expect(Result.isSuccess(result)).toBe(true);
      expect((yield* Ref.get(stages)).map((progress) => progress.stage)).toEqual([
        "preparing",
        "opening",
        "configuring",
        "synchronizing",
      ]);
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      expect(yield* Ref.get(harness.sessionReleaseCount)).toBe(1);
    }),
  );

  it.effect("connects accepted and nullable stores when identity mutation is unavailable", () =>
    Effect.gen(function* () {
      const acceptedTarget = target("accepted-read-only");
      const nullableTarget = target("nullable-read-only");
      const store = yield* makeIdentityStore(
        new Map([["platform:primary", "store-a"]]),
        Effect.void,
        { failMutation: true },
      );

      const accepted = yield* makeDriver(
        new Map([[acceptedTarget.environmentId, "store-a"]]),
        new Map([[acceptedTarget.environmentId, "store-a"]]),
        store.identities,
      );
      const acceptedResult = yield* Effect.scoped(
        accepted.driver.connect(entry(acceptedTarget), () => Effect.void).pipe(Effect.result),
      );
      expect(Result.isSuccess(acceptedResult)).toBe(true);
      expect(yield* Ref.get(accepted.sessionCount)).toBe(1);

      const nullable = yield* makeDriver(
        new Map([[nullableTarget.environmentId, null]]),
        new Map([[nullableTarget.environmentId, null]]),
        store.identities,
      );
      const nullableResult = yield* Effect.scoped(
        nullable.driver.connect(entry(nullableTarget), () => Effect.void).pipe(Effect.result),
      );
      expect(Result.isSuccess(nullableResult)).toBe(true);
      expect(yield* Ref.get(nullable.sessionCount)).toBe(1);
      expect(yield* Ref.get(store.writes)).toEqual([]);
    }),
  );

  it.effect("keeps a changed-store error structured when identity mutation is unavailable", () =>
    Effect.gen(function* () {
      const connectionTarget = target("changed-read-only");
      const store = yield* makeIdentityStore(
        new Map([["platform:primary", "store-a"]]),
        Effect.void,
        { failMutation: true },
      );
      const harness = yield* makeDriver(
        new Map([[connectionTarget.environmentId, "store-b"]]),
        new Map([[connectionTarget.environmentId, "store-b"]]),
        store.identities,
      );

      const result = yield* Effect.scoped(
        harness.driver.connect(entry(connectionTarget), () => Effect.void).pipe(Effect.result),
      );

      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure).toMatchObject({
          _tag: "ConnectionStorageChangedError",
          acceptedStorageInstanceId: "store-a",
          reportedStorageInstanceId: "store-b",
        });
      }
      expect(yield* Ref.get(harness.sessionCount)).toBe(0);
      expect(yield* Ref.get(store.writes)).toEqual([]);
    }),
  );
});

describe("ConnectionDriver sliding renewal", () => {
  const bearerTarget = new BearerConnectionTarget({
    environmentId: EnvironmentId.make("remote-1"),
    label: "Remote 1",
    connectionId: "bearer:remote-1",
    serverEnvironmentId: EnvironmentId.make("local"),
  });

  const makeBearerHarness = Effect.fn("TestDriverRenewal.make")(function* (options: {
    readonly initialCredential: BearerConnectionCredential;
    readonly authReplyExpiresAt?: string;
    readonly sessionRenewalCapability: boolean;
    readonly usedStaged?: boolean;
    readonly onRenewSession?: () => Effect.Effect<
      {
        readonly replacementSessionId: string;
        readonly credential: string;
        readonly expiresAt: DateTime.Utc;
      },
      RpcClientError | AuthSessionRenewalError
    >;
    readonly onConfirmSessionRenewal?: (input: {
      readonly replacementSessionId: string;
    }) => Effect.Effect<Record<string, never>, RpcClientError | AuthSessionRenewalError>;
    readonly beforeStageCas?: () => Effect.Effect<void>;
    readonly beforeProfileWrite?: () => Effect.Effect<void>;
    readonly onSubscribeShell?: () => void;
    readonly authenticatedSlot?: "primary" | "fallback";
    readonly fallbackPreparedCredential?: {
      readonly staged: string;
      readonly fallback: string;
    };
    readonly ready?: Effect.Effect<void>;
    readonly sharedCredentialsMap?: Map<string, ConnectionCredential>;
  }) {
    const credentialsMap =
      options.sharedCredentialsMap ??
      new Map<string, ConnectionCredential>([
        [bearerTarget.connectionId, options.initialCredential],
      ]);
    const profilesMap = new Map<string, ConnectionProfile>([
      [
        bearerTarget.connectionId,
        new BearerConnectionProfile({
          connectionId: bearerTarget.connectionId,
          environmentId: bearerTarget.environmentId,
          label: bearerTarget.label,
          httpBaseUrl: "https://remote.example.test",
          wsBaseUrl: "wss://remote.example.test",
          hostKey: "pk-1",
          expiresAt: options.initialCredential.expiresAt,
        }),
      ],
    ]);
    const credentialStore = ConnectionCredentialStore.ConnectionCredentialStore.of({
      get: (connectionId) => Effect.succeed(Option.fromNullishOr(credentialsMap.get(connectionId))),
      put: (connectionId, credential) =>
        Effect.sync(() => void credentialsMap.set(connectionId, credential)),
      remove: (connectionId) => Effect.sync(() => void credentialsMap.delete(connectionId)),
      putIfSaved: (connectionId, credential) =>
        Effect.sync(() => {
          credentialsMap.set(connectionId, credential);
          return true;
        }),
      compareAndSwapCredential: (connectionId, predicate, next) =>
        Effect.sync(() => {
          const current = credentialsMap.get(connectionId);
          if (current === undefined || !predicate(current)) return false;
          credentialsMap.set(connectionId, typeof next === "function" ? next(current) : next);
          return true;
        }),
    });
    const profileStore = ConnectionProfileStore.ConnectionProfileStore.of({
      get: (connectionId) => Effect.succeed(Option.fromNullishOr(profilesMap.get(connectionId))),
      put: (profile) =>
        (options.beforeProfileWrite?.() ?? Effect.void).pipe(
          Effect.andThen(Effect.sync(() => void profilesMap.set(profile.connectionId, profile))),
        ),
      remove: (connectionId) => Effect.sync(() => void profilesMap.delete(connectionId)),
      compareAndSwapExpiresAt: (connectionId, expectedToken, expiresAt) =>
        (options.beforeProfileWrite?.() ?? Effect.void).pipe(
          Effect.andThen(
            Effect.sync(() => {
              const cred = credentialsMap.get(connectionId);
              if (
                cred === undefined ||
                cred._tag !== "BearerConnectionCredential" ||
                cred.token !== expectedToken
              ) {
                return false;
              }
              const current = profilesMap.get(connectionId);
              if (
                current === undefined ||
                current._tag !== "BearerConnectionProfile" ||
                current.expiresAt === expiresAt
              ) {
                return false;
              }
              profilesMap.set(
                connectionId,
                new BearerConnectionProfile({
                  ...current,
                  expiresAt,
                }),
              );
              return true;
            }),
          ),
        ),
    });
    const store = yield* makeIdentityStore(new Map([["bearer:bearer:remote-1", "store-a"]]));
    const resolver = ConnectionResolver.ConnectionResolver.of({
      prepare: () => {
        const cred = credentialsMap.get(bearerTarget.connectionId);
        const bearerCred = cred?._tag === "BearerConnectionCredential" ? cred : null;
        const useStaged = options.usedStaged ?? bearerCred?.stagedBearerToken !== undefined;
        return Effect.succeed({
          environmentId: bearerTarget.environmentId,
          label: bearerTarget.label,
          descriptor: {
            environmentId: EnvironmentId.make("local"),
            label: bearerTarget.label,
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0-test",
            storageInstanceId: "store-a",
            bootId: null,
            remoteUpdateSupport: null,
            remoteProtocolVersion: 1,
            minCompatibleRemoteProtocol: 1,
            capabilities: makeTestExecutionEnvironmentCapabilities({
              repositoryIdentity: true,
              sessionRenewal: options.sessionRenewalCapability,
            }),
          },
          httpBaseUrl: "https://remote.example.test",
          socketUrl: "wss://remote.example.test/ws-e2ee",
          httpAuthorization: null,
          e2ee: {
            hostKey: "pk-1",
            auth: {
              kind: "bearer",
              credential:
                options.fallbackPreparedCredential !== undefined
                  ? options.fallbackPreparedCredential.staged
                  : useStaged && bearerCred?.stagedBearerToken
                    ? bearerCred.stagedBearerToken
                    : (bearerCred?.token ?? "active"),
            },
            ...(options.fallbackPreparedCredential !== undefined
              ? { fallbackBearerCredential: options.fallbackPreparedCredential.fallback }
              : useStaged && bearerCred?.stagedBearerToken && bearerCred.token
                ? { fallbackBearerCredential: bearerCred.token }
                : {}),
          },
          target: bearerTarget,
        } satisfies PreparedConnection);
      },
    });
    const renewCalls = yield* Ref.make(0);
    const confirmCalls = yield* Ref.make<ReadonlyArray<string>>([]);
    const credentialStoreForDriver = ConnectionCredentialStore.ConnectionCredentialStore.of({
      ...credentialStore,
      compareAndSwapCredential: (connectionId, predicate, next) =>
        Ref.get(renewCalls).pipe(
          Effect.flatMap((calls) =>
            calls > 0 ? (options.beforeStageCas?.() ?? Effect.void) : Effect.void,
          ),
          Effect.andThen(credentialStore.compareAndSwapCredential(connectionId, predicate, next)),
        ),
    });
    const sessions = RpcSessionFactory.RpcSessionFactory.of({
      connect: (connection) =>
        Effect.succeed({
          client: {
            [WS_METHODS.authRenewSession]: () =>
              Ref.update(renewCalls, (n) => n + 1).pipe(
                Effect.andThen(
                  options.onRenewSession?.() ??
                    Effect.succeed({
                      replacementSessionId: "sess-new",
                      credential: "renewed-token",
                      expiresAt: DateTime.makeUnsafe("2027-01-30T00:00:00.000Z"),
                    }),
                ),
              ),
            [WS_METHODS.authConfirmSessionRenewal]: (input: {
              readonly replacementSessionId: string;
            }) =>
              Ref.update(confirmCalls, (items) => [...items, input.replacementSessionId]).pipe(
                Effect.andThen(options.onConfirmSessionRenewal?.(input) ?? Effect.succeed({})),
              ),
            [ORCHESTRATION_WS_METHODS.subscribeShell]: () =>
              Stream.fromEffect(
                Effect.sync(() => {
                  options.onSubscribeShell?.();
                  return {};
                }),
              ),
          } as unknown as EstablishingRpcSession["client"],
          connected: Effect.void,
          initialConfig: Effect.succeed({
            environment: connection.descriptor,
          } as ServerConfig),
          ready: options.ready ?? Effect.void,
          probe: Effect.void,
          closed: Effect.never,
          e2eeAuthenticated: Effect.succeed({
            type: "e2ee_authenticated",
            ...(options.authReplyExpiresAt !== undefined
              ? { expiresAt: options.authReplyExpiresAt }
              : {}),
          }),
          authenticatedSlot: Effect.succeed(options.authenticatedSlot ?? "primary"),
        } satisfies EstablishingRpcSession),
    });
    const driver = yield* ConnectionDriver.make.pipe(
      Effect.provideService(ConnectionResolver.ConnectionResolver, resolver),
      Effect.provideService(RpcSessionFactory.RpcSessionFactory, sessions),
      Effect.provideService(Persistence.AcceptedStorageIdentityStore, store.identities),
      Effect.provideService(
        ConnectionCredentialStore.ConnectionCredentialStore,
        credentialStoreForDriver,
      ),
      Effect.provideService(ConnectionProfileStore.ConnectionProfileStore, profileStore),
    );
    return {
      driver,
      credentialsMap,
      profilesMap,
      renewCalls,
      confirmCalls,
    };
  });

  const isoDaysFrom = (nowMs: number, days: number): string =>
    DateTime.formatIso(DateTime.makeUnsafe(nowMs + days * 24 * 60 * 60 * 1_000));

  it.effect(
    "renews inside pre-subscription gate when <15 days remain and triggers immediate reconnect",
    () =>
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const expiringSoon = isoDaysFrom(nowMs, 10);
        const renewedExpiry = isoDaysFrom(nowMs, 30);
        const harness = yield* makeBearerHarness({
          initialCredential: new BearerConnectionCredential({
            token: "active-1",
            expiresAt: expiringSoon,
          }),
          authReplyExpiresAt: expiringSoon,
          sessionRenewalCapability: true,
          onRenewSession: () =>
            Effect.succeed({
              replacementSessionId: "sess-2",
              credential: "staged-2",
              expiresAt: DateTime.makeUnsafe(renewedExpiry),
            }),
        });
        const stages: string[] = [];
        const configuringSessions: Array<unknown> = [];
        const exit = yield* Effect.scoped(
          harness.driver
            .connect({ target: bearerTarget, profile: Option.none() }, (progress) =>
              Effect.sync(() => {
                stages.push(progress.stage);
                if (progress.stage === "configuring") {
                  configuringSessions.push(progress.session);
                }
              }),
            )
            .pipe(Effect.flip),
        );
        if (exit._tag !== "ConnectionTransientError") {
          throw new Error(`Expected ConnectionTransientError, got ${exit._tag}`);
        }
        expect(exit.immediateReconnect).toBe(true);
        // Must enter configuring immediately (so supervisor starts the 120s settings deadline)
        // while withholding session (null) until renewal finishes and triggers reconnect.
        expect(stages).toEqual(["preparing", "opening", "configuring"]);
        expect(configuringSessions).toEqual([null]);
        expect(yield* Ref.get(harness.renewCalls)).toBe(1);
        expect(yield* Ref.get(harness.confirmCalls)).toEqual(["sess-2"]);
        const saved = harness.credentialsMap.get(bearerTarget.connectionId);
        expect(saved).toEqual(
          new BearerConnectionCredential({
            token: "active-1",
            expiresAt: expiringSoon,
            stagedBearerToken: "staged-2",
            stagedExpiresAt: renewedExpiry,
          }),
        );
      }),
  );

  it.effect(
    "aborts renewal without confirming on two-tab CAS race when credential changed before staging",
    () =>
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const expiringSoon = isoDaysFrom(nowMs, 10);
        let mutatedOnce = false;
        const harness = yield* makeBearerHarness({
          initialCredential: new BearerConnectionCredential({
            token: "active-1",
            expiresAt: expiringSoon,
          }),
          authReplyExpiresAt: expiringSoon,
          sessionRenewalCapability: true,
          beforeStageCas: () =>
            Effect.sync(() => {
              if (!mutatedOnce) {
                mutatedOnce = true;
                harness.credentialsMap.set(
                  bearerTarget.connectionId,
                  new BearerConnectionCredential({
                    token: "other-tab-promoted",
                    expiresAt: isoDaysFrom(nowMs, 30),
                  }),
                );
              }
            }),
        });
        const lease = yield* Effect.scoped(
          harness.driver.connect(
            { target: bearerTarget, profile: Option.none() },
            () => Effect.void,
          ),
        );
        expect(lease.prepared.environmentId).toBe(bearerTarget.environmentId);
        expect(yield* Ref.get(harness.renewCalls)).toBe(1);
        expect(yield* Ref.get(harness.confirmCalls)).toEqual([]);
      }),
  );

  it.effect(
    "promotes stagedBearerToken and syncs profile expiresAt upon successful staged auth",
    () =>
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const renewedExpiry = isoDaysFrom(nowMs, 30);
        const harness = yield* makeBearerHarness({
          initialCredential: new BearerConnectionCredential({
            token: "active-1",
            expiresAt: isoDaysFrom(nowMs, 5),
            stagedBearerToken: "staged-2",
            stagedExpiresAt: renewedExpiry,
          }),
          authReplyExpiresAt: renewedExpiry,
          sessionRenewalCapability: true,
          usedStaged: true,
        });
        yield* Effect.scoped(
          harness.driver.connect(
            { target: bearerTarget, profile: Option.none() },
            () => Effect.void,
          ),
        );
        expect(harness.credentialsMap.get(bearerTarget.connectionId)).toEqual(
          new BearerConnectionCredential({
            token: "staged-2",
            expiresAt: renewedExpiry,
          }),
        );
        const profile = harness.profilesMap.get(bearerTarget.connectionId);
        expect(profile?._tag === "BearerConnectionProfile" ? profile.expiresAt : null).toBe(
          renewedExpiry,
        );
        expect(yield* Ref.get(harness.renewCalls)).toBe(0);
      }),
  );

  it.effect(
    "does not overwrite newer endpoints or hostKey when expiry backfill races with concurrent Pair again",
    () =>
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const backfilledExpiry = isoDaysFrom(nowMs, 25);
        const pairedExpiry = isoDaysFrom(nowMs, 40);
        let racedOnce = false;
        const harness = yield* makeBearerHarness({
          initialCredential: new BearerConnectionCredential({
            token: "active-1",
            expiresAt: null,
          }),
          authReplyExpiresAt: backfilledExpiry,
          sessionRenewalCapability: false,
          beforeProfileWrite: () =>
            Effect.sync(() => {
              if (racedOnce) return;
              racedOnce = true;
              harness.profilesMap.set(
                bearerTarget.connectionId,
                new BearerConnectionProfile({
                  connectionId: bearerTarget.connectionId,
                  environmentId: bearerTarget.environmentId,
                  label: "Build Box",
                  httpBaseUrl: "https://paired-new.example.test",
                  wsBaseUrl: "wss://paired-new.example.test",
                  hostKey: "pk-new",
                  expiresAt: pairedExpiry,
                }),
              );
              harness.credentialsMap.set(
                bearerTarget.connectionId,
                new BearerConnectionCredential({
                  token: "paired-new-token",
                  expiresAt: pairedExpiry,
                }),
              );
            }),
        });

        yield* Effect.scoped(
          harness.driver.connect(
            { target: bearerTarget, profile: Option.none() },
            () => Effect.void,
          ),
        );

        const profile = harness.profilesMap.get(bearerTarget.connectionId);
        expect(profile?._tag).toBe("BearerConnectionProfile");
        if (profile?._tag === "BearerConnectionProfile") {
          expect(profile.httpBaseUrl).toBe("https://paired-new.example.test");
          expect(profile.hostKey).toBe("pk-new");
          expect(profile.expiresAt).toBe(pairedExpiry);
        }

        // When the token still matches, expiresAt backfill updates only expiresAt on the live profile
        // without restoring stale httpBaseUrl, hostKey, or label from an earlier prepared snapshot.
        let editedOnce = false;
        const sameTokenHarness = yield* makeBearerHarness({
          initialCredential: new BearerConnectionCredential({
            token: "active-1",
            expiresAt: null,
          }),
          authReplyExpiresAt: backfilledExpiry,
          sessionRenewalCapability: false,
          beforeProfileWrite: () =>
            Effect.sync(() => {
              if (editedOnce) return;
              editedOnce = true;
              sameTokenHarness.profilesMap.set(
                bearerTarget.connectionId,
                new BearerConnectionProfile({
                  connectionId: bearerTarget.connectionId,
                  environmentId: bearerTarget.environmentId,
                  label: "Renamed Live Box",
                  httpBaseUrl: "https://same-token-live.example.test",
                  wsBaseUrl: "wss://same-token-live.example.test",
                  hostKey: "pk-live",
                  expiresAt: null,
                }),
              );
            }),
        });

        yield* Effect.scoped(
          sameTokenHarness.driver.connect(
            { target: bearerTarget, profile: Option.none() },
            () => Effect.void,
          ),
        );

        const updated = sameTokenHarness.profilesMap.get(bearerTarget.connectionId);
        expect(updated?._tag).toBe("BearerConnectionProfile");
        if (updated?._tag === "BearerConnectionProfile") {
          expect(updated.label).toBe("Renamed Live Box");
          expect(updated.httpBaseUrl).toBe("https://same-token-live.example.test");
          expect(updated.hostKey).toBe("pk-live");
          expect(updated.expiresAt).toBe(backfilledExpiry);
        }
      }),
  );

  it.effect(
    "reports configuring with null session and does not send consumer subscriptions before sliding renewal completes reconnect",
    () =>
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const expiringSoon = isoDaysFrom(nowMs, 10);
        const renewedExpiry = isoDaysFrom(nowMs, 30);
        let subscribeShellCalls = 0;
        const harness = yield* makeBearerHarness({
          initialCredential: new BearerConnectionCredential({
            token: "active-1",
            expiresAt: expiringSoon,
          }),
          authReplyExpiresAt: expiringSoon,
          sessionRenewalCapability: true,
          onRenewSession: () =>
            Effect.succeed({
              replacementSessionId: "sess-2",
              credential: "staged-2",
              expiresAt: DateTime.makeUnsafe(renewedExpiry),
            }),
          onSubscribeShell: () => {
            subscribeShellCalls += 1;
          },
        });
        const stages: string[] = [];
        const exit = yield* Effect.scoped(
          harness.driver
            .connect({ target: bearerTarget, profile: Option.none() }, (progress) =>
              Effect.gen(function* () {
                stages.push(progress.stage);
                if (
                  progress.stage === "configuring" &&
                  progress.session !== undefined &&
                  progress.session !== null
                ) {
                  yield* Stream.runDrain(
                    progress.session.client[ORCHESTRATION_WS_METHODS.subscribeShell]({}),
                  ).pipe(Effect.ignore, Effect.forkChild);
                  yield* Effect.yieldNow;
                }
              }),
            )
            .pipe(Effect.flip),
        );
        expect(exit._tag).toBe("ConnectionTransientError");
        expect(subscribeShellCalls).toBe(0);
        expect(stages).toEqual(["preparing", "opening", "configuring"]);
        expect(yield* Ref.get(harness.renewCalls)).toBe(1);
        expect(yield* Ref.get(harness.confirmCalls)).toEqual(["sess-2"]);
      }),
  );

  it.effect(
    "still pipelines configuring on non-renewing >=15 day bearer connections and renews active fallback after staged discard",
    () =>
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const healthyExpiry = isoDaysFrom(nowMs, 30);
        const ready = yield* Deferred.make<void>();
        const earlySessions: unknown[] = [];
        const fastHarness = yield* makeBearerHarness({
          initialCredential: new BearerConnectionCredential({
            token: "active-1",
            expiresAt: healthyExpiry,
          }),
          authReplyExpiresAt: healthyExpiry,
          sessionRenewalCapability: true,
          ready: Deferred.await(ready),
        });
        const connecting = yield* fastHarness.driver
          .connect({ target: bearerTarget, profile: Option.none() }, (progress) =>
            Effect.sync(() => {
              if (
                progress.stage === "configuring" &&
                progress.session !== undefined &&
                progress.session !== null
              ) {
                earlySessions.push(progress.session);
              }
            }),
          )
          .pipe(Effect.forkChild);
        yield* TestClock.adjust(0);
        expect(earlySessions).toHaveLength(1);
        yield* Deferred.succeed(ready, undefined);
        const lease = yield* Fiber.join(connecting);
        expect(lease.session).toBe(earlySessions[0]);

        // Fallback active token (<15d) after staged token was discarded can still renew.
        const expiringSoon = isoDaysFrom(nowMs, 10);
        const fallbackHarness = yield* makeBearerHarness({
          initialCredential: new BearerConnectionCredential({
            token: "active-1",
            expiresAt: expiringSoon,
          }),
          authReplyExpiresAt: expiringSoon,
          sessionRenewalCapability: true,
          authenticatedSlot: "fallback",
          fallbackPreparedCredential: { staged: "discarded-staged", fallback: "active-1" },
        });
        // Simulate prepare() having prepared staged + fallback, then session discarded staged before fallback auth.
        const fallbackRes = yield* Effect.scoped(
          fallbackHarness.driver
            .connect({ target: bearerTarget, profile: Option.none() }, () => Effect.void)
            .pipe(Effect.flip),
        );
        expect(fallbackRes._tag).toBe("ConnectionTransientError");
        if (fallbackRes._tag === "ConnectionTransientError") {
          expect(fallbackRes.immediateReconnect).toBe(true);
        }
        expect(yield* Ref.get(fallbackHarness.renewCalls)).toBe(1);
      }),
  );

  it.effect(
    "marks connected lease with renewalFailed when renewSession or confirmSessionRenewal fails",
    () =>
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const expiringSoon = isoDaysFrom(nowMs, 3);

        const renewFailHarness = yield* makeBearerHarness({
          initialCredential: new BearerConnectionCredential({
            token: "active-1",
            expiresAt: expiringSoon,
          }),
          authReplyExpiresAt: expiringSoon,
          sessionRenewalCapability: true,
          onRenewSession: () =>
            Effect.fail(
              new AuthSessionRenewalError({
                reason: "store-error",
                message: "Cannot mint replacement.",
              }),
            ),
        });
        const renewFailLease = yield* Effect.scoped(
          renewFailHarness.driver.connect(
            { target: bearerTarget, profile: Option.none() },
            () => Effect.void,
          ),
        );
        expect(renewFailLease.renewalFailed).toBe(true);

        const confirmFailHarness = yield* makeBearerHarness({
          initialCredential: new BearerConnectionCredential({
            token: "active-1",
            expiresAt: expiringSoon,
          }),
          authReplyExpiresAt: expiringSoon,
          sessionRenewalCapability: true,
          onConfirmSessionRenewal: () =>
            Effect.fail(
              new AuthSessionRenewalError({
                reason: "invalid-replacement",
                message: "Confirm rejected.",
              }),
            ),
        });
        const confirmFailLease = yield* Effect.scoped(
          confirmFailHarness.driver.connect(
            { target: bearerTarget, profile: Option.none() },
            () => Effect.void,
          ),
        );
        expect(confirmFailLease.renewalFailed).toBe(true);
      }),
  );

  it.effect(
    "reports configuring immediately with session for null expiresAt and with null session for <15d bearer",
    () =>
      Effect.gen(function* () {
        const nullReady = yield* Deferred.make<void>();
        const nullProgress: Array<ConnectionDriver.ConnectionDriverProgress> = [];
        const nullHarness = yield* makeBearerHarness({
          initialCredential: new BearerConnectionCredential({
            token: "active-null",
            expiresAt: null,
          }),
          sessionRenewalCapability: true,
          ready: Deferred.await(nullReady),
        });
        const nullConnecting = yield* nullHarness.driver
          .connect({ target: bearerTarget, profile: Option.none() }, (progress) =>
            Effect.sync(() => {
              nullProgress.push(progress);
            }),
          )
          .pipe(Effect.forkChild);
        yield* TestClock.adjust(0);
        expect(nullProgress.map((p) => p.stage)).toEqual([
          "preparing",
          "opening",
          "configuring",
          "configuring",
        ]);
        const nullConfiguringEvents = nullProgress.filter((p) => p.stage === "configuring");
        const firstNullConfiguring = nullConfiguringEvents[0];
        const lastNullConfiguring = nullConfiguringEvents[nullConfiguringEvents.length - 1];
        expect(
          firstNullConfiguring && "session" in firstNullConfiguring
            ? firstNullConfiguring.session
            : undefined,
        ).toBeNull();
        expect(
          lastNullConfiguring && "session" in lastNullConfiguring
            ? lastNullConfiguring.session
            : null,
        ).not.toBeNull();
        expect(
          lastNullConfiguring && "session" in lastNullConfiguring
            ? lastNullConfiguring.session
            : undefined,
        ).toBeDefined();
        yield* Deferred.succeed(nullReady, undefined);
        const nullLease = yield* Fiber.join(nullConnecting);
        expect(nullLease.session).toBe(
          lastNullConfiguring && "session" in lastNullConfiguring
            ? lastNullConfiguring.session
            : null,
        );

        const nowMs = yield* Clock.currentTimeMillis;
        const expiringSoon = isoDaysFrom(nowMs, 3);
        const renewingReady = yield* Deferred.make<void>();
        const renewingProgress: Array<ConnectionDriver.ConnectionDriverProgress> = [];
        const renewingHarness = yield* makeBearerHarness({
          initialCredential: new BearerConnectionCredential({
            token: "active-soon",
            expiresAt: expiringSoon,
          }),
          authReplyExpiresAt: expiringSoon,
          sessionRenewalCapability: true,
          ready: Deferred.await(renewingReady),
        });
        const renewingConnecting = yield* renewingHarness.driver
          .connect({ target: bearerTarget, profile: Option.none() }, (progress) =>
            Effect.sync(() => {
              renewingProgress.push(progress);
            }),
          )
          .pipe(Effect.flip, Effect.forkChild);
        yield* TestClock.adjust(0);
        expect(renewingProgress.map((p) => p.stage)).toEqual([
          "preparing",
          "opening",
          "configuring",
        ]);
        const renewingConfiguring = renewingProgress.find((p) => p.stage === "configuring");
        expect(
          renewingConfiguring && "session" in renewingConfiguring
            ? renewingConfiguring.session
            : undefined,
        ).toBeNull();
        yield* Deferred.succeed(renewingReady, undefined);
        const err = yield* Fiber.join(renewingConnecting);
        expect(err._tag).toBe("ConnectionTransientError");
      }),
  );

  it.effect(
    "evaluates sliding renewal eligibility once before configuring so crossing <15d during initialConfig does not renew after publishing session",
    () =>
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const boundaryExpiry = DateTime.formatIso(
          DateTime.makeUnsafe(nowMs + 15 * 24 * 60 * 60 * 1_000 + 1_000),
        );
        const ready = yield* Deferred.make<void>();
        let subscribeShellCalls = 0;
        const harness = yield* makeBearerHarness({
          initialCredential: new BearerConnectionCredential({
            token: "active-boundary",
            expiresAt: boundaryExpiry,
          }),
          authReplyExpiresAt: boundaryExpiry,
          sessionRenewalCapability: true,
          ready: Deferred.await(ready),
          onSubscribeShell: () => {
            subscribeShellCalls += 1;
          },
        });

        const connecting = yield* harness.driver
          .connect({ target: bearerTarget, profile: Option.none() }, (progress) =>
            Effect.gen(function* () {
              if (
                progress.stage === "configuring" &&
                progress.session !== undefined &&
                progress.session !== null
              ) {
                yield* Stream.runDrain(
                  progress.session.client[ORCHESTRATION_WS_METHODS.subscribeShell]({}),
                ).pipe(Effect.ignore, Effect.forkChild);
                yield* Effect.yieldNow;
              }
            }),
          )
          .pipe(Effect.forkChild);

        yield* TestClock.adjust(0);
        for (let i = 0; i < 10; i += 1) yield* Effect.yieldNow;
        expect(subscribeShellCalls).toBe(1);

        // Cross the 15-day boundary while initialConfig is still loading.
        yield* TestClock.adjust("2 seconds");
        yield* Deferred.succeed(ready, undefined);

        const lease = yield* Fiber.join(connecting);
        expect(lease.prepared.environmentId).toBe(bearerTarget.environmentId);
        expect(yield* Ref.get(harness.renewCalls)).toBe(0);
        expect(yield* Ref.get(harness.confirmCalls)).toEqual([]);
      }),
  );

  it.effect(
    "CAS-clears stagedBearerToken on typed auth.confirmSessionRenewal failure while marking renewalFailed",
    () =>
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const expiringSoon = isoDaysFrom(nowMs, 3);
        const renewedExpiry = isoDaysFrom(nowMs, 30);
        const harness = yield* makeBearerHarness({
          initialCredential: new BearerConnectionCredential({
            token: "active-1",
            expiresAt: expiringSoon,
          }),
          authReplyExpiresAt: expiringSoon,
          sessionRenewalCapability: true,
          onRenewSession: () =>
            Effect.succeed({
              replacementSessionId: "sess-bad",
              credential: "staged-bad",
              expiresAt: DateTime.makeUnsafe(renewedExpiry),
            }),
          onConfirmSessionRenewal: () =>
            Effect.fail(
              new AuthSessionRenewalError({
                reason: "invalid-replacement",
                message: "Confirm rejected.",
              }),
            ),
        });

        const lease = yield* Effect.scoped(
          harness.driver.connect(
            { target: bearerTarget, profile: Option.none() },
            () => Effect.void,
          ),
        );
        expect(lease.renewalFailed).toBe(true);
        expect(harness.credentialsMap.get(bearerTarget.connectionId)).toEqual(
          new BearerConnectionCredential({
            token: "active-1",
            expiresAt: expiringSoon,
          }),
        );
      }),
  );

  it.effect(
    "retries idempotent renewal on fallback-authenticated connect when stagedBearerToken exists and marks renewalFailed if recovery fails",
    () =>
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const expiringSoon = isoDaysFrom(nowMs, 3);
        const renewedExpiry = isoDaysFrom(nowMs, 30);

        const recoverHarness = yield* makeBearerHarness({
          initialCredential: new BearerConnectionCredential({
            token: "active-1",
            expiresAt: expiringSoon,
            stagedBearerToken: "staged-pending",
            stagedExpiresAt: renewedExpiry,
          }),
          authReplyExpiresAt: expiringSoon,
          sessionRenewalCapability: true,
          authenticatedSlot: "fallback",
          fallbackPreparedCredential: { staged: "staged-pending", fallback: "active-1" },
          onRenewSession: () =>
            Effect.succeed({
              replacementSessionId: "sess-pending",
              credential: "staged-pending",
              expiresAt: DateTime.makeUnsafe(renewedExpiry),
            }),
        });

        const err = yield* Effect.scoped(
          recoverHarness.driver
            .connect({ target: bearerTarget, profile: Option.none() }, () => Effect.void)
            .pipe(Effect.flip),
        );
        expect(err._tag).toBe("ConnectionTransientError");
        if (err._tag === "ConnectionTransientError") {
          expect(err.immediateReconnect).toBe(true);
        }
        expect(yield* Ref.get(recoverHarness.renewCalls)).toBe(1);
        expect(yield* Ref.get(recoverHarness.confirmCalls)).toEqual(["sess-pending"]);

        const failRecoverHarness = yield* makeBearerHarness({
          initialCredential: new BearerConnectionCredential({
            token: "active-1",
            expiresAt: expiringSoon,
            stagedBearerToken: "staged-pending",
            stagedExpiresAt: renewedExpiry,
          }),
          authReplyExpiresAt: expiringSoon,
          sessionRenewalCapability: true,
          authenticatedSlot: "fallback",
          fallbackPreparedCredential: { staged: "staged-pending", fallback: "active-1" },
          onRenewSession: () =>
            Effect.fail(
              new AuthSessionRenewalError({
                reason: "store-error",
                message: "Cannot mint replacement.",
              }),
            ),
        });

        const failLease = yield* Effect.scoped(
          failRecoverHarness.driver.connect(
            { target: bearerTarget, profile: Option.none() },
            () => Effect.void,
          ),
        );
        expect(failLease.renewalFailed).toBe(true);
      }),
  );

  it.effect(
    "does not let a fallback-recovery tab failing confirm erase stagedBearerToken staged by another tab",
    () =>
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const expiringSoon = isoDaysFrom(nowMs, 3);
        const renewedExpiry = isoDaysFrom(nowMs, 30);

        for (const failureReason of ["invalid-replacement", "store-error"] as const) {
          const sharedCredentialsMap = new Map<string, ConnectionCredential>([
            [
              bearerTarget.connectionId,
              new BearerConnectionCredential({
                token: "active-1",
                expiresAt: expiringSoon,
              }),
            ],
          ]);
          const tabAConfirmStarted = yield* Deferred.make<void>();
          const releaseTabAConfirm = yield* Deferred.make<void>();

          const tabA = yield* makeBearerHarness({
            sharedCredentialsMap,
            initialCredential: new BearerConnectionCredential({
              token: "active-1",
              expiresAt: expiringSoon,
            }),
            authReplyExpiresAt: expiringSoon,
            sessionRenewalCapability: true,
            onRenewSession: () =>
              Effect.succeed({
                replacementSessionId: "sess-shared",
                credential: "staged-shared",
                expiresAt: DateTime.makeUnsafe(renewedExpiry),
              }),
            onConfirmSessionRenewal: () =>
              Deferred.succeed(tabAConfirmStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseTabAConfirm)),
                Effect.as({}),
              ),
          });
          const tabB = yield* makeBearerHarness({
            sharedCredentialsMap,
            initialCredential: new BearerConnectionCredential({
              token: "active-1",
              expiresAt: expiringSoon,
            }),
            authReplyExpiresAt: expiringSoon,
            sessionRenewalCapability: true,
            authenticatedSlot: "fallback",
            fallbackPreparedCredential: { staged: "staged-shared", fallback: "active-1" },
            onRenewSession: () =>
              Effect.succeed({
                replacementSessionId: "sess-shared",
                credential: "staged-shared",
                expiresAt: DateTime.makeUnsafe(renewedExpiry),
              }),
            onConfirmSessionRenewal: () =>
              Effect.fail(
                new AuthSessionRenewalError({
                  reason: failureReason,
                  message: `Confirm rejected (${failureReason}).`,
                }),
              ),
          });

          const tabAFiber = yield* Effect.scoped(
            tabA.driver
              .connect({ target: bearerTarget, profile: Option.none() }, () => Effect.void)
              .pipe(Effect.flip),
          ).pipe(Effect.forkChild);

          yield* Deferred.await(tabAConfirmStarted);

          const tabBLease = yield* Effect.scoped(
            tabB.driver.connect(
              { target: bearerTarget, profile: Option.none() },
              () => Effect.void,
            ),
          );
          expect(tabBLease.renewalFailed).toBe(true);
          expect(sharedCredentialsMap.get(bearerTarget.connectionId)).toEqual(
            new BearerConnectionCredential({
              token: "active-1",
              expiresAt: expiringSoon,
              stagedBearerToken: "staged-shared",
              stagedExpiresAt: renewedExpiry,
            }),
          );

          yield* Deferred.succeed(releaseTabAConfirm, undefined);
          const tabAErr = yield* Fiber.join(tabAFiber);
          expect(tabAErr._tag).toBe("ConnectionTransientError");
          if (tabAErr._tag === "ConnectionTransientError") {
            expect(tabAErr.immediateReconnect).toBe(true);
          }
          expect(sharedCredentialsMap.get(bearerTarget.connectionId)).toEqual(
            new BearerConnectionCredential({
              token: "active-1",
              expiresAt: expiringSoon,
              stagedBearerToken: "staged-shared",
              stagedExpiresAt: renewedExpiry,
            }),
          );
        }
      }),
  );

  it.effect(
    "preserves stagedBearerToken on initial store-error confirm while clearing on initial ineligible confirm",
    () =>
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const expiringSoon = isoDaysFrom(nowMs, 3);
        const renewedExpiry = isoDaysFrom(nowMs, 30);

        const storeErrorHarness = yield* makeBearerHarness({
          initialCredential: new BearerConnectionCredential({
            token: "active-1",
            expiresAt: expiringSoon,
          }),
          authReplyExpiresAt: expiringSoon,
          sessionRenewalCapability: true,
          onRenewSession: () =>
            Effect.succeed({
              replacementSessionId: "sess-store",
              credential: "staged-store",
              expiresAt: DateTime.makeUnsafe(renewedExpiry),
            }),
          onConfirmSessionRenewal: () =>
            Effect.fail(
              new AuthSessionRenewalError({
                reason: "store-error",
                message: "Transient store write failure.",
              }),
            ),
        });

        const storeErrorLease = yield* Effect.scoped(
          storeErrorHarness.driver.connect(
            { target: bearerTarget, profile: Option.none() },
            () => Effect.void,
          ),
        );
        expect(storeErrorLease.renewalFailed).toBe(true);
        expect(storeErrorHarness.credentialsMap.get(bearerTarget.connectionId)).toEqual(
          new BearerConnectionCredential({
            token: "active-1",
            expiresAt: expiringSoon,
            stagedBearerToken: "staged-store",
            stagedExpiresAt: renewedExpiry,
          }),
        );

        const ineligibleHarness = yield* makeBearerHarness({
          initialCredential: new BearerConnectionCredential({
            token: "active-1",
            expiresAt: expiringSoon,
          }),
          authReplyExpiresAt: expiringSoon,
          sessionRenewalCapability: true,
          onRenewSession: () =>
            Effect.succeed({
              replacementSessionId: "sess-ineligible",
              credential: "staged-ineligible",
              expiresAt: DateTime.makeUnsafe(renewedExpiry),
            }),
          onConfirmSessionRenewal: () =>
            Effect.fail(
              new AuthSessionRenewalError({
                reason: "ineligible",
                message: "Session ineligible for renewal.",
              }),
            ),
        });

        const ineligibleLease = yield* Effect.scoped(
          ineligibleHarness.driver.connect(
            { target: bearerTarget, profile: Option.none() },
            () => Effect.void,
          ),
        );
        expect(ineligibleLease.renewalFailed).toBe(true);
        expect(ineligibleHarness.credentialsMap.get(bearerTarget.connectionId)).toEqual(
          new BearerConnectionCredential({
            token: "active-1",
            expiresAt: expiringSoon,
          }),
        );
      }),
  );

  it.effect(
    "returns ConnectionTransientError without immediateReconnect when fallback-recovery confirm hits RpcClientError",
    () =>
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const expiringSoon = isoDaysFrom(nowMs, 3);
        const renewedExpiry = isoDaysFrom(nowMs, 30);

        const fallbackRpcHarness = yield* makeBearerHarness({
          initialCredential: new BearerConnectionCredential({
            token: "active-1",
            expiresAt: expiringSoon,
            stagedBearerToken: "staged-pending",
            stagedExpiresAt: renewedExpiry,
          }),
          authReplyExpiresAt: expiringSoon,
          sessionRenewalCapability: true,
          authenticatedSlot: "fallback",
          fallbackPreparedCredential: { staged: "staged-pending", fallback: "active-1" },
          onRenewSession: () =>
            Effect.succeed({
              replacementSessionId: "sess-pending",
              credential: "staged-pending",
              expiresAt: DateTime.makeUnsafe(renewedExpiry),
            }),
          onConfirmSessionRenewal: () =>
            Effect.fail(
              new RpcClientError({
                reason: new RpcClientDefect({
                  message: "Socket dropped during fallback confirm.",
                  cause: undefined,
                }),
              }),
            ),
        });

        const fallbackErr = yield* Effect.scoped(
          fallbackRpcHarness.driver
            .connect({ target: bearerTarget, profile: Option.none() }, () => Effect.void)
            .pipe(Effect.flip),
        );
        expect(fallbackErr._tag).toBe("ConnectionTransientError");
        if (fallbackErr._tag === "ConnectionTransientError") {
          expect(fallbackErr.immediateReconnect).toBeUndefined();
        }

        // Initial normal renewal confirm hitting RpcClientError still requests immediateReconnect.
        const initialRpcHarness = yield* makeBearerHarness({
          initialCredential: new BearerConnectionCredential({
            token: "active-1",
            expiresAt: expiringSoon,
          }),
          authReplyExpiresAt: expiringSoon,
          sessionRenewalCapability: true,
          onRenewSession: () =>
            Effect.succeed({
              replacementSessionId: "sess-initial",
              credential: "staged-initial",
              expiresAt: DateTime.makeUnsafe(renewedExpiry),
            }),
          onConfirmSessionRenewal: () =>
            Effect.fail(
              new RpcClientError({
                reason: new RpcClientDefect({
                  message: "Socket closed immediately after confirm.",
                  cause: undefined,
                }),
              }),
            ),
        });

        const initialErr = yield* Effect.scoped(
          initialRpcHarness.driver
            .connect({ target: bearerTarget, profile: Option.none() }, () => Effect.void)
            .pipe(Effect.flip),
        );
        expect(initialErr._tag).toBe("ConnectionTransientError");
        if (initialErr._tag === "ConnectionTransientError") {
          expect(initialErr.immediateReconnect).toBe(true);
        }
      }),
  );
});
