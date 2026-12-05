import {
  ORCHESTRATION_WS_METHODS,
  type EnvironmentId,
  type OrchestrationShellSnapshot,
  type OrchestrationShellStreamItem,
  type OrchestrationSubscribeShellInput,
  type ServerConfig,
  type ThreadId,
} from "@bibcode/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom } from "effect/reactivity";

import { EnvironmentRegistry } from "../connection/registry.ts";
import type { SupervisorConnectionState } from "../connection/model.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import {
  type ConnectionCatalogHealth,
  ConnectionCatalogHealthStore,
  EnvironmentCacheStore,
} from "../platform/persistence.ts";
import { subscribeInSession } from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import { observeThreadActivity } from "./models.ts";
import { offShellThreads } from "./offShellThreads.ts";
import { applyShellStreamEvent } from "./shellReducer.ts";
import type { EnvironmentCatalogState } from "./connections.ts";
import { followStreamInEnvironment } from "./runtime.ts";

export type EnvironmentAvailabilityStatus =
  | "starting"
  | "synchronizing"
  | "live"
  | "degraded"
  | "storage-changed"
  | "recovery-required"
  | "unavailable"
  | "configuration-error";

export type EnvironmentDegradedCause = "disconnected" | "reconnecting" | "sync-error";

export interface EnvironmentShellState {
  readonly snapshot: Option.Option<OrchestrationShellSnapshot>;
  readonly status: EnvironmentAvailabilityStatus;
  readonly degradedCause?: EnvironmentDegradedCause | null;
  readonly error: Option.Option<string>;
}

const EMPTY_SHELL_STATE: EnvironmentShellState = {
  snapshot: Option.none(),
  status: "starting",
  degradedCause: null,
  error: Option.none(),
};

function cachedAvailabilityStatus(
  snapshot: Option.Option<OrchestrationShellSnapshot>,
): "degraded" | "unavailable" {
  return Option.isSome(snapshot) ? "degraded" : "unavailable";
}

export function resolveEnvironmentAvailabilityStatus(input: {
  readonly connection: SupervisorConnectionState;
  readonly snapshot: Option.Option<OrchestrationShellSnapshot>;
  readonly currentStatus: EnvironmentAvailabilityStatus;
}): EnvironmentAvailabilityStatus {
  const { connection, currentStatus, snapshot } = input;
  switch (connection.phase) {
    case "connecting":
      if (connection.stage === "synchronizing") {
        return "synchronizing";
      }
      return Option.isSome(snapshot) ? "degraded" : "starting";
    case "connected":
      return currentStatus === "live" ? "live" : "synchronizing";
    case "blocked":
      if (connection.lastFailure?._tag === "ConnectionStorageChangedError") {
        return "storage-changed";
      }
      if (connection.lastFailure?.reason === "recovery-required") {
        return "recovery-required";
      }
      return "configuration-error";
    case "available":
    case "offline":
    case "backoff":
      return cachedAvailabilityStatus(snapshot);
  }
}

export function resolveEnvironmentDegradedCause(input: {
  readonly connection: SupervisorConnectionState;
  readonly snapshot: Option.Option<OrchestrationShellSnapshot>;
  readonly status: EnvironmentAvailabilityStatus;
}): EnvironmentDegradedCause | null {
  if (input.status === "unavailable" && input.connection.phase === "connected") {
    return "sync-error";
  }
  if (input.status !== "degraded" || Option.isNone(input.snapshot)) {
    return null;
  }
  switch (input.connection.phase) {
    case "connecting":
      return "reconnecting";
    case "connected":
      return "sync-error";
    case "available":
    case "offline":
    case "backoff":
      return "disconnected";
    case "blocked":
      return null;
  }
}

const SHELL_SYNCHRONIZATION_ERROR_MESSAGE = "Could not synchronize environment data.";

let shellIncludeHints: (environmentId: EnvironmentId) => ReadonlyArray<ThreadId> = () => [];

/**
 * Names the threads a capped shell must keep for this client (#223): its pinned and unread
 * threads, the routed thread and the hosts of its open chat panels. Read once per subscription.
 */
export function setShellIncludeHints(
  hints: (environmentId: EnvironmentId) => ReadonlyArray<ThreadId>,
): void {
  shellIncludeHints = hints;
}

/** The subscribe input: the cap with its include set, and the cached shell to resume from. */
export function shellSubscribeInput(
  environmentId: EnvironmentId,
  cached: OrchestrationShellSnapshot | null,
): OrchestrationSubscribeShellInput {
  const include = shellIncludeHints(environmentId).slice(0, SHELL_INCLUDE_LIMIT);
  return {
    cap: { include },
    ...(cached?.revision === undefined
      ? {}
      : {
          resume: {
            revision: cached.revision,
            snapshotSequence: cached.engineSequence ?? cached.snapshotSequence,
          },
        }),
  };
}

/** The server keeps at most this many named threads. */
const SHELL_INCLUDE_LIMIT = 256;

function withShellRevision(
  snapshot: OrchestrationShellSnapshot,
  revision: string | undefined,
): OrchestrationShellSnapshot {
  if (snapshot.revision === revision) return snapshot;
  if (revision !== undefined) return { ...snapshot, revision };
  const { revision: _cleared, ...rest } = snapshot;
  return rest;
}

/** Keeps the engine's sequence an item carries, which the server sends only past it (#223). */
function withEngineSequence(
  snapshot: OrchestrationShellSnapshot,
  engineSequence: number | undefined,
): OrchestrationShellSnapshot {
  if (snapshot.engineSequence === engineSequence) return snapshot;
  if (engineSequence !== undefined) return { ...snapshot, engineSequence };
  const { engineSequence: _cleared, ...rest } = snapshot;
  return rest;
}

/** Re-ages the threads an `unchanged` answer names, pinned to this client's receipt. */
function withActivityAges(
  snapshot: OrchestrationShellSnapshot,
  ages: Readonly<Record<ThreadId, number>>,
  receivedAt: number,
): OrchestrationShellSnapshot {
  return {
    ...snapshot,
    threads: snapshot.threads.map((thread) => {
      const age = ages[thread.id];
      return age === undefined
        ? thread
        : observeThreadActivity({ ...thread, lastActivityAgeMs: age }, receivedAt);
    }),
  };
}

export const makeEnvironmentShellState = Effect.fn("EnvironmentShellState.make")(function* () {
  const supervisor = yield* EnvironmentSupervisor;
  const cache = yield* EnvironmentCacheStore;
  const environmentId = supervisor.target.environmentId;
  const cachedSnapshot = yield* cache.loadShell(environmentId).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not load cached environment shell.").pipe(
        Effect.annotateLogs({
          environmentId,
          ...safeErrorLogAttributes(error),
        }),
        Effect.as(Option.none<OrchestrationShellSnapshot>()),
      ),
    ),
  );
  const state = yield* SubscriptionRef.make<EnvironmentShellState>({
    snapshot: cachedSnapshot,
    status: Option.isSome(cachedSnapshot) ? "degraded" : "starting",
    degradedCause: Option.isSome(cachedSnapshot) ? "disconnected" : null,
    error: Option.none(),
  });
  const stateLock = yield* Semaphore.make(1);
  const authority = yield* Ref.make<{
    readonly session: RpcSession;
    readonly generation: number;
  } | null>(null);
  const streamErrorSession = yield* Ref.make<{
    readonly session: RpcSession;
    readonly generation: number;
  } | null>(null);
  const observedSession = yield* Ref.make<RpcSession | null>(
    Option.getOrNull(yield* SubscriptionRef.get(supervisor.session)),
  );
  const persistence = yield* Queue.sliding<OrchestrationShellSnapshot>(1);

  const persist = Effect.fn("EnvironmentShellState.persist")(function* (
    snapshot: OrchestrationShellSnapshot,
  ) {
    yield* cache.saveShell(environmentId, snapshot).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not persist environment shell cache.").pipe(
          Effect.annotateLogs({
            environmentId,
            ...safeErrorLogAttributes(error),
          }),
        ),
      ),
    );
  });

  yield* Stream.fromQueue(persistence).pipe(
    Stream.debounce("500 millis"),
    Stream.runForEach(persist),
    Effect.forkScoped,
  );

  const projectConnectionStateLocked = Effect.fn(
    "EnvironmentShellState.projectConnectionStateLocked",
  )(function* (connection: SupervisorConnectionState) {
    const activeSession = Option.getOrNull(yield* SubscriptionRef.get(supervisor.session));
    const currentAuthority = yield* Ref.get(authority);
    const authorityIsCurrent =
      connection.phase === "connected" &&
      activeSession !== null &&
      currentAuthority?.session === activeSession &&
      currentAuthority.generation === connection.generation;
    if (!authorityIsCurrent) {
      yield* Ref.set(authority, null);
    }
    const currentStreamError = yield* Ref.get(streamErrorSession);
    const streamErrorIsCurrent =
      connection.phase === "connected" &&
      activeSession !== null &&
      currentStreamError?.session === activeSession &&
      currentStreamError.generation === connection.generation;
    if (!streamErrorIsCurrent) {
      yield* Ref.set(streamErrorSession, null);
    }
    yield* SubscriptionRef.update(state, (current) => {
      if (streamErrorIsCurrent) {
        const status = cachedAvailabilityStatus(current.snapshot);
        const degradedCause = "sync-error" as const;
        const error = Option.some(SHELL_SYNCHRONIZATION_ERROR_MESSAGE);
        return current.status === status &&
          (current.degradedCause ?? null) === degradedCause &&
          Option.getOrNull(current.error) === Option.getOrNull(error)
          ? current
          : { ...current, status, degradedCause, error };
      }
      const status = resolveEnvironmentAvailabilityStatus({
        connection,
        snapshot: current.snapshot,
        currentStatus:
          authorityIsCurrent || current.status !== "live" ? current.status : "synchronizing",
      });
      const degradedCause = resolveEnvironmentDegradedCause({
        connection,
        snapshot: current.snapshot,
        status,
      });
      const error =
        connection.phase === "blocked" && connection.lastFailure !== null
          ? Option.some(connection.lastFailure.message)
          : Option.none<string>();
      return current.status === status &&
        (current.degradedCause ?? null) === degradedCause &&
        Option.getOrNull(current.error) === Option.getOrNull(error)
        ? current
        : { ...current, status, degradedCause, error };
    });
  });
  const setStreamError = (generation: number, session: RpcSession, error: unknown) =>
    Effect.logWarning("Could not synchronize the environment shell.").pipe(
      Effect.annotateLogs({
        environmentId,
        ...safeErrorLogAttributes(error),
      }),
      Effect.andThen(
        stateLock.withPermits(1)(
          Effect.gen(function* () {
            const connection = yield* SubscriptionRef.get(supervisor.state);
            const activeSession = Option.getOrNull(yield* SubscriptionRef.get(supervisor.session));
            if (
              connection.phase !== "connected" ||
              connection.generation !== generation ||
              activeSession !== session
            ) {
              return;
            }
            yield* Ref.set(authority, null);
            yield* Ref.set(streamErrorSession, { session, generation });
            yield* SubscriptionRef.update(state, (current) => {
              const status = cachedAvailabilityStatus(current.snapshot);
              return {
                ...current,
                status,
                degradedCause: "sync-error" as const,
                error: Option.some(SHELL_SYNCHRONIZATION_ERROR_MESSAGE),
              };
            });
          }),
        ),
      ),
    );

  const applyItemLocked = Effect.fn("EnvironmentShellState.applyItemLocked")(function* (
    generation: number,
    session: RpcSession,
    item: OrchestrationShellStreamItem,
  ) {
    const connection = yield* SubscriptionRef.get(supervisor.state);
    const activeSession = Option.getOrNull(yield* SubscriptionRef.get(supervisor.session));
    if (
      connection.phase !== "connected" ||
      connection.generation !== generation ||
      activeSession !== session
    ) {
      return;
    }
    const current = yield* SubscriptionRef.get(state);
    const receivedAt = yield* Clock.currentTimeMillis;
    let nextSnapshot: OrchestrationShellSnapshot | null = null;
    if (item.kind === "snapshot") {
      const threads = item.snapshot.threads.map((thread) =>
        observeThreadActivity(thread, receivedAt),
      );
      nextSnapshot = withShellRevision(
        threads.every((thread, index) => thread === item.snapshot.threads[index])
          ? item.snapshot
          : { ...item.snapshot, threads },
        item.revision,
      );
    } else if (item.kind === "unchanged") {
      // The cached shell is current; only the server can age what it no longer sends.
      if (Option.isNone(current.snapshot)) {
        return;
      }
      nextSnapshot = withActivityAges(
        withEngineSequence(
          {
            ...current.snapshot.value,
            snapshotSequence: item.snapshotSequence,
            revision: item.revision,
          },
          undefined,
        ),
        item.activityAges,
        receivedAt,
      );
    } else {
      const currentAuthority = yield* Ref.get(authority);
      if (
        current.status !== "live" ||
        currentAuthority?.session !== session ||
        currentAuthority.generation !== generation ||
        Option.isNone(current.snapshot) ||
        item.sequence <= current.snapshot.value.snapshotSequence
      ) {
        return;
      }
      nextSnapshot = applyShellStreamEvent(
        current.snapshot.value,
        item.kind === "thread-upserted"
          ? { ...item, thread: observeThreadActivity(item.thread, receivedAt) }
          : item,
      );
      if (nextSnapshot === current.snapshot.value) {
        return;
      }
      // Only an item that carries a revision vouches for the shell it leaves.
      nextSnapshot = withEngineSequence(
        withShellRevision(nextSnapshot, item.revision),
        item.engineSequence,
      );
    }
    if (nextSnapshot === null) {
      return;
    }
    offShellThreads.onShellItem(environmentId, item);

    yield* Ref.set(authority, { session, generation });
    yield* Ref.set(streamErrorSession, null);
    yield* SubscriptionRef.set(state, {
      snapshot: Option.some(nextSnapshot),
      status: "live",
      degradedCause: null,
      error: Option.none(),
    });
    yield* Queue.offer(persistence, nextSnapshot);
  });

  // The shell subscribes from `configuring` on (see `subscriptionSession`), a round trip
  // sooner; its data waits until the connection is verified and connected.
  const subscriptionSession = supervisor.subscriptionSession ?? supervisor.session;
  const connectionOrSessionChanges = SubscriptionRef.changes(supervisor.state).pipe(
    Stream.map(() => "connection" as const),
    Stream.merge(
      SubscriptionRef.changes(subscriptionSession).pipe(Stream.map(() => "session" as const)),
    ),
  );
  yield* connectionOrSessionChanges.pipe(
    Stream.mapEffect((trigger) =>
      stateLock.withPermits(1)(
        Effect.gen(function* () {
          const connection = yield* SubscriptionRef.get(supervisor.state);
          const session = Option.getOrNull(yield* SubscriptionRef.get(subscriptionSession));
          const previousSession = yield* Ref.get(observedSession);
          yield* Ref.set(observedSession, session);
          // Nothing loaded off the shell in another session is trusted, `missing` included.
          if (session !== null && session !== previousSession) {
            offShellThreads.reset(environmentId);
          }
          yield* projectConnectionStateLocked(connection);
          return {
            connection,
            session,
            subscribable:
              session !== null &&
              (connection.phase === "connected" || connection.phase === "connecting"),
            maySubscribe:
              trigger === "connection" || previousSession === null || previousSession === session,
          };
        }),
      ),
    ),
    Stream.changesWith(
      (previous, current) =>
        previous.subscribable === current.subscribable &&
        previous.connection.generation === current.connection.generation &&
        previous.session === current.session &&
        previous.maySubscribe === current.maySubscribe,
    ),
    Stream.switchMap(({ connection, session, subscribable, maySubscribe }) => {
      if (!subscribable || session === null || !maySubscribe) {
        return Stream.empty;
      }
      return Stream.unwrap(
        SubscriptionRef.get(state).pipe(
          Effect.map((current) =>
            subscribeInSession(
              session,
              environmentId,
              ORCHESTRATION_WS_METHODS.subscribeShell,
              shellSubscribeInput(environmentId, Option.getOrNull(current.snapshot)),
              {
                onExpectedFailure: (cause) =>
                  setStreamError(connection.generation, session, Cause.squash(cause)),
              },
            ),
          ),
        ),
      ).pipe(
        Stream.map((item) => ({
          generation: connection.generation,
          session,
          item,
        })),
      );
    }),
    Stream.runForEach(({ generation, session, item }) =>
      stateLock.withPermits(1)(applyItemLocked(generation, session, item)),
    ),
    Effect.forkScoped,
  );

  return state;
});

export function shellStateChanges(environmentId: EnvironmentId) {
  return followStreamInEnvironment(
    environmentId,
    Stream.unwrap(makeEnvironmentShellState().pipe(Effect.map(SubscriptionRef.changes))),
  );
}

export interface EnvironmentShellSummary {
  readonly catalogHealth: ConnectionCatalogHealth;
  readonly catalogReady: boolean;
  /** The connection runtime failed to build, so the catalog never becomes ready. */
  readonly catalogFailed?: boolean;
  readonly desiredEnvironmentCount: number;
  readonly statuses: ReadonlyArray<EnvironmentShellAvailability>;
  readonly canShowEmptyProjects: boolean;
  readonly hasSnapshot: boolean;
  readonly hasSynchronizingShell: boolean;
  readonly hasCachedShell: boolean;
  readonly hasLiveShell: boolean;
  readonly firstError: string | null;
  readonly latestSnapshotUpdatedAt: string | null;
}

export interface EnvironmentShellAvailability {
  readonly environmentId: EnvironmentId;
  readonly status: EnvironmentAvailabilityStatus;
  readonly degradedCause?: EnvironmentDegradedCause | null;
  readonly hasSnapshot: boolean;
  readonly error: string | null;
}

const EMPTY_ENVIRONMENT_SHELL_SUMMARY: EnvironmentShellSummary = Object.freeze({
  catalogHealth: Object.freeze({ status: "ready" }),
  catalogReady: false,
  desiredEnvironmentCount: 0,
  statuses: Object.freeze([]),
  canShowEmptyProjects: false,
  hasSnapshot: false,
  hasSynchronizingShell: false,
  hasCachedShell: false,
  hasLiveShell: false,
  firstError: null,
  latestSnapshotUpdatedAt: null,
});

const EMPTY_SERVER_CONFIGS: ReadonlyMap<EnvironmentId, ServerConfig> = new Map();

function shellSummariesEqual(
  left: EnvironmentShellSummary,
  right: EnvironmentShellSummary,
): boolean {
  return (
    left.catalogHealth.status === right.catalogHealth.status &&
    (left.catalogHealth.status === "ready" ||
      (right.catalogHealth.status === "recovery-required" &&
        left.catalogHealth.message === right.catalogHealth.message)) &&
    left.catalogReady === right.catalogReady &&
    left.catalogFailed === right.catalogFailed &&
    left.desiredEnvironmentCount === right.desiredEnvironmentCount &&
    left.canShowEmptyProjects === right.canShowEmptyProjects &&
    left.statuses.length === right.statuses.length &&
    left.statuses.every((status, index) => {
      const candidate = right.statuses[index];
      return (
        candidate !== undefined &&
        status.environmentId === candidate.environmentId &&
        status.status === candidate.status &&
        (status.degradedCause ?? null) === (candidate.degradedCause ?? null) &&
        status.hasSnapshot === candidate.hasSnapshot &&
        status.error === candidate.error
      );
    }) &&
    left.hasSnapshot === right.hasSnapshot &&
    left.hasSynchronizingShell === right.hasSynchronizingShell &&
    left.hasCachedShell === right.hasCachedShell &&
    left.hasLiveShell === right.hasLiveShell &&
    left.firstError === right.firstError &&
    left.latestSnapshotUpdatedAt === right.latestSnapshotUpdatedAt
  );
}

function mapsEqual<K, V>(left: ReadonlyMap<K, V>, right: ReadonlyMap<K, V>): boolean {
  if (left.size !== right.size) {
    return false;
  }
  for (const [key, value] of left) {
    if (right.get(key) !== value) {
      return false;
    }
  }
  return true;
}

export function createEnvironmentShellSummaryAtom(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly catalogHealthAtom?: Atom.Atom<ConnectionCatalogHealth>;
  readonly shellStateValueAtom: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellState>;
}) {
  let previousSummary = EMPTY_ENVIRONMENT_SHELL_SUMMARY;
  return Atom.make((get) => {
    const catalog = get(input.catalogValueAtom);
    const catalogHealth =
      input.catalogHealthAtom === undefined
        ? ({ status: "ready" } as const)
        : get(input.catalogHealthAtom);
    const statuses: EnvironmentShellAvailability[] = [];
    let hasSnapshot = false;
    let hasSynchronizingShell = false;
    let hasCachedShell = false;
    let hasLiveShell = false;
    let firstError: string | null = null;
    let latestSnapshotUpdatedAt: string | null = null;

    for (const environmentId of catalog.entries.keys()) {
      const state = get(input.shellStateValueAtom(environmentId));
      hasSynchronizingShell ||= state.status === "synchronizing";
      hasCachedShell ||= Option.isSome(state.snapshot) && state.status !== "live";
      hasLiveShell ||= state.status === "live";
      statuses.push({
        environmentId,
        status: state.status,
        ...(state.degradedCause !== undefined && state.degradedCause !== null
          ? { degradedCause: state.degradedCause }
          : {}),
        hasSnapshot: Option.isSome(state.snapshot),
        error: Option.getOrNull(state.error),
      });
      if (firstError === null) {
        firstError = Option.getOrNull(state.error);
      }
      if (Option.isNone(state.snapshot)) {
        continue;
      }
      hasSnapshot = true;
      const updatedAt = state.snapshot.value.updatedAt;
      if (latestSnapshotUpdatedAt === null || updatedAt > latestSnapshotUpdatedAt) {
        latestSnapshotUpdatedAt = updatedAt;
      }
    }

    const next: EnvironmentShellSummary = {
      catalogHealth,
      catalogReady: catalog.isReady,
      catalogFailed: catalog.failed === true,
      desiredEnvironmentCount: catalog.entries.size,
      statuses,
      canShowEmptyProjects:
        catalogHealth.status === "ready" &&
        catalog.isReady &&
        statuses.length > 0 &&
        statuses.every((status) => status.status === "live" && status.hasSnapshot),
      hasSnapshot,
      hasSynchronizingShell,
      hasCachedShell,
      hasLiveShell,
      firstError,
      latestSnapshotUpdatedAt,
    };
    if (shellSummariesEqual(previousSummary, next)) {
      return previousSummary;
    }
    previousSummary = next;
    return previousSummary;
  }).pipe(Atom.withLabel("environment-shell-summary"));
}

export function createConnectionCatalogHealthAtom<R, E>(
  runtime: Atom.AtomRuntime<ConnectionCatalogHealthStore | R, E>,
) {
  const healthAtom = runtime.atom(
    Stream.unwrap(
      ConnectionCatalogHealthStore.pipe(
        Effect.map((store) => SubscriptionRef.changes(store.state)),
      ),
    ),
    { initialValue: { status: "ready" } as ConnectionCatalogHealth },
  );
  return Atom.make((get) =>
    Option.getOrElse(AsyncResult.value(get(healthAtom)), () => ({ status: "ready" }) as const),
  ).pipe(Atom.withLabel("connection-catalog-health-value"));
}

export function createEnvironmentServerConfigsAtom(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly serverConfigValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
}) {
  let previousServerConfigs = EMPTY_SERVER_CONFIGS;
  return Atom.make((get) => {
    const next = new Map<EnvironmentId, ServerConfig>();
    for (const environmentId of get(input.catalogValueAtom).entries.keys()) {
      const config = get(input.serverConfigValueAtom(environmentId));
      if (config !== null) {
        next.set(environmentId, config);
      }
    }
    if (mapsEqual(previousServerConfigs, next)) {
      return previousServerConfigs;
    }
    previousServerConfigs = next;
    return previousServerConfigs;
  }).pipe(Atom.withLabel("environment-server-configs"));
}

export function createEnvironmentShellAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | EnvironmentCacheStore | R, E>,
) {
  const stateAtom = Atom.family((environmentId: EnvironmentId) =>
    runtime.atom(shellStateChanges(environmentId), {
      initialValue: EMPTY_SHELL_STATE,
    }),
  );

  const stateValueAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      Option.getOrElse(AsyncResult.value(get(stateAtom(environmentId))), () => EMPTY_SHELL_STATE),
    ).pipe(Atom.withLabel(`environment-shell-state-value:${environmentId}`)),
  );

  return {
    stateAtom,
    stateValueAtom,
  };
}

export * from "./models.ts";
export * from "./shellCommands.ts";
export * from "./shellReducer.ts";
export * from "./snapshots.ts";
