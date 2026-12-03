import { EnvironmentCacheStore } from "@bibcode/client-runtime/platform";
import {
  type DiagnosticsReportStorageTimeoutInput,
  EnvironmentId,
  type OrchestrationShellSnapshot,
  type OrchestrationThread,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@bibcode/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { afterEach, beforeEach, vi } from "vite-plus/test";

import {
  CONNECTION_DATABASE_HIDDEN_MAX_MS,
  deleteIncompatibleConnectionDatabase,
  getConnectionDatabaseHealth,
  monitorConnectionDatabaseOpenRequest,
  resetConnectionDatabaseHealthForTest,
} from "./databaseHealth";
import { connectionStorageLayer, makeCatalogBackend } from "./storage";
import {
  STORAGE_TIMEOUT_FLUSH_INTERVAL_MS,
  STORAGE_TIMEOUT_LATE_WINDOW_MS,
  storageTimeoutDiagnostics,
} from "./storageTimeoutDiagnostics";

const DEADLINE_MS = 10_000;
const environmentId = EnvironmentId.make("environment-1");
const threadId = ThreadId.make("thread-1");
const projectId = ProjectId.make("project-1");
const nowIso = "2026-03-29T00:00:00.000Z";

function shellSnapshot(): OrchestrationShellSnapshot {
  return { snapshotSequence: 0, projects: [], threads: [], updatedAt: nowIso };
}

function orchestrationThread(): OrchestrationThread {
  return {
    id: threadId,
    projectId,
    title: "Demo Thread",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    latestTurn: null,
    createdAt: nowIso,
    updatedAt: nowIso,
    archivedAt: null,
    deletedAt: null,
    messages: [],
    reasoning: [],
    proposedPlans: [],
    activities: [],
    checkpoints: [],
    session: null,
  } as OrchestrationThread;
}

class FakeVisibilityDocument extends EventTarget {
  visibilityState: DocumentVisibilityState;
  private activeVisibilityListeners = 0;

  constructor(initial: DocumentVisibilityState = "visible") {
    super();
    this.visibilityState = initial;
  }

  override addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void {
    if (type === "visibilitychange" && listener !== null) {
      this.activeVisibilityListeners += 1;
    }
    super.addEventListener(type, listener, options);
  }

  override removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ): void {
    if (type === "visibilitychange" && listener !== null) {
      this.activeVisibilityListeners = Math.max(0, this.activeVisibilityListeners - 1);
    }
    super.removeEventListener(type, listener, options);
  }

  setVisibility(next: DocumentVisibilityState): void {
    this.visibilityState = next;
    this.dispatchEvent(new Event("visibilitychange"));
  }

  get visibilityListenerCount(): number {
    return this.activeVisibilityListeners;
  }
}

/** An IndexedDB request or transaction that fires only what the test fires. */
class SilentTarget extends EventTarget {
  result: unknown = undefined;
  error: unknown = null;
  readonly abort = vi.fn();
  fire(type: string): void {
    this.dispatchEvent(new Event(type));
  }
}

/** A database whose transactions and requests settle only when the test settles them. */
function silentDatabase() {
  const transactions: SilentTarget[] = [];
  const requests: SilentTarget[] = [];
  const close = vi.fn();
  const request = () => {
    const created = new SilentTarget();
    requests.push(created);
    return created;
  };
  const database = {
    addEventListener: () => undefined,
    close,
    objectStoreNames: { contains: () => true },
    createObjectStore: () => ({}),
    transaction: () => {
      const transaction = new SilentTarget();
      transactions.push(transaction);
      return Object.assign(transaction, {
        objectStore: () => ({
          get: request,
          put: request,
          delete: request,
          openCursor: request,
        }),
      });
    },
  } as unknown as IDBDatabase;
  return { database, transactions, requests, close };
}

function installOpenDatabase(database: IDBDatabase) {
  vi.stubGlobal("indexedDB", {
    open: () => {
      const request = new SilentTarget();
      queueMicrotask(() => {
        request.result = database;
        request.fire("success");
      });
      return request;
    },
  });
  vi.stubGlobal("IDBKeyRange", {
    bound: (lower: string, upper: string) => ({ lower, upper }),
  });
}

/** An `indexedDB` whose open request never fires an event on its own. */
function installSilentOpen() {
  const requests: SilentTarget[] = [];
  vi.stubGlobal("indexedDB", {
    open: () => {
      const request = new SilentTarget();
      requests.push(request);
      return request;
    },
  });
  return requests;
}

const start = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.forkDetach(effect, { startImmediately: true });
const advance = (ms: number) => Effect.promise(() => vi.advanceTimersByTimeAsync(ms));

function failureText(fiber: Fiber.Fiber<unknown, unknown>): string {
  const exit = fiber.pollUnsafe();
  expect(exit, "the request was still waiting").toBeDefined();
  expect(Exit.isFailure(exit!)).toBe(true);
  return Exit.isFailure(exit!) ? String(exit.cause) : "";
}

const buildStorage = Effect.scoped(Layer.build(connectionStorageLayer));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  vi.stubGlobal("window", {});
});

afterEach(() => {
  storageTimeoutDiagnostics.resetForTest();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetConnectionDatabaseHealthForTest();
});

describe("connection storage deadlines", () => {
  it.effect("fails an open that fires no event and reports that the store did not answer", () =>
    Effect.gen(function* () {
      installSilentOpen();
      const build = yield* start(buildStorage);

      yield* advance(DEADLINE_MS - 1);
      expect(build.pollUnsafe()).toBeUndefined();
      yield* advance(1);

      expect(failureText(build)).toContain("did not answer");
      expect(getConnectionDatabaseHealth()).toMatchObject({
        status: "unavailable",
        timedOut: true,
      });
    }),
  );

  it.effect("fails a blocked open that then stays silent", () =>
    Effect.gen(function* () {
      const requests = installSilentOpen();
      const build = yield* start(buildStorage);
      yield* advance(0);
      requests[0]!.fire("blocked");
      expect(getConnectionDatabaseHealth().status).toBe("blocked");

      yield* advance(DEADLINE_MS);

      failureText(build);
      expect(getConnectionDatabaseHealth()).toMatchObject({
        status: "unavailable",
        timedOut: true,
      });
    }),
  );

  it.effect("closes an open that succeeds after its deadline and keeps the failure visible", () =>
    Effect.gen(function* () {
      const requests = installSilentOpen();
      const build = yield* start(buildStorage);
      yield* advance(DEADLINE_MS);
      failureText(build);

      const late = silentDatabase();
      requests[0]!.result = late.database;
      requests[0]!.fire("success");

      expect(late.close).toHaveBeenCalledOnce();
      expect(getConnectionDatabaseHealth()).toMatchObject({
        status: "unavailable",
        timedOut: true,
      });
    }),
  );

  it.effect("fails a read that never settles", () =>
    Effect.gen(function* () {
      const { database, transactions } = silentDatabase();
      const read = yield* start(makeCatalogBackend(database).read);

      yield* advance(DEADLINE_MS);

      expect(failureText(read)).toContain("did not answer");
      expect(transactions[0]!.abort).toHaveBeenCalledOnce();
      expect(getConnectionDatabaseHealth()).toMatchObject({
        status: "unavailable",
        timedOut: true,
      });
    }),
  );

  it.effect("fails a write that never settles as outcome unknown and ignores its late commit", () =>
    Effect.gen(function* () {
      const { database, requests, transactions } = silentDatabase();
      const write = yield* start(makeCatalogBackend(database).compareAndSet(null, "next"));
      yield* advance(0);
      // The read and the put both answer; only the transaction's commit is withheld.
      requests[0]!.result = undefined;
      requests[0]!.fire("success");
      expect(requests, "the compare-and-set reached its put").toHaveLength(2);
      requests[1]!.fire("success");

      yield* advance(DEADLINE_MS);
      const exit = write.pollUnsafe();
      expect(failureText(write)).toContain("outcome is unknown");

      transactions[0]!.fire("complete");
      yield* advance(0);

      expect(write.pollUnsafe()).toBe(exit);
      expect(getConnectionDatabaseHealth()).toMatchObject({
        status: "unavailable",
        timedOut: true,
      });
    }),
  );

  it.effect("fails an aborted write at once as not saved and keeps the store available", () =>
    Effect.gen(function* () {
      const { database, transactions } = silentDatabase();
      const write = yield* start(makeCatalogBackend(database).quarantine!("raw"));
      yield* advance(0);

      transactions[0]!.fire("abort");
      yield* advance(0);

      expect(failureText(write)).toContain("nothing was saved");
      expect(getConnectionDatabaseHealth().status).toBe("ready");
    }),
  );

  it.effect("leaves a store that answers in time unchanged", () =>
    Effect.gen(function* () {
      const { database, requests, transactions } = silentDatabase();
      const read = yield* start(makeCatalogBackend(database).read);
      yield* advance(DEADLINE_MS - 1);
      requests[0]!.result = "stored";
      requests[0]!.fire("success");
      yield* advance(DEADLINE_MS);

      expect(read.pollUnsafe()).toEqual(Exit.succeed("stored"));
      expect(transactions[0]!.abort).not.toHaveBeenCalled();
      expect(getConnectionDatabaseHealth().status).toBe("ready");
    }),
  );

  it.effect("fails a database deletion that fires no event", () =>
    Effect.gen(function* () {
      const request = new SilentTarget();
      vi.stubGlobal("indexedDB", { deleteDatabase: () => request });
      const deletion = deleteIncompatibleConnectionDatabase();
      const failure = expect(deletion).rejects.toThrow("did not answer");

      yield* advance(15_000);

      yield* Effect.promise(() => failure);
      expect(getConnectionDatabaseHealth()).toMatchObject({
        status: "unavailable",
        timedOut: true,
      });
      // A success after the deadline must not dismiss the dialog of a reset that failed.
      request.fire("success");
      expect(getConnectionDatabaseHealth()).toMatchObject({ timedOut: true });
    }),
  );

  it.effect(
    "fails cache-only shell, thread, and catalog quarantine timeouts locally without setting global timed-out health",
    () =>
      Effect.gen(function* () {
        const { database, transactions } = silentDatabase();
        installOpenDatabase(database);

        const cacheOps = [
          Effect.flatMap(EnvironmentCacheStore, (cache) =>
            cache.saveShell(environmentId, shellSnapshot()),
          ),
          Effect.flatMap(EnvironmentCacheStore, (cache) =>
            cache.saveThread(environmentId, { thread: orchestrationThread(), resumeFrom: null }),
          ),
          Effect.flatMap(EnvironmentCacheStore, (cache) => cache.loadShell(environmentId)),
          Effect.flatMap(EnvironmentCacheStore, (cache) =>
            cache.loadThread(environmentId, threadId),
          ),
          Effect.flatMap(EnvironmentCacheStore, (cache) =>
            cache.removeThread(environmentId, threadId),
          ),
          Effect.flatMap(EnvironmentCacheStore, (cache) => cache.clear(environmentId)),
        ] as const;

        for (const op of cacheOps) {
          const fiber = yield* start(op.pipe(Effect.provide(connectionStorageLayer)));
          yield* advance(DEADLINE_MS);
          expect(failureText(fiber)).toContain("did not answer");
          expect(getConnectionDatabaseHealth()).toEqual({ status: "ready", message: null });
        }

        const quarantine = yield* start(makeCatalogBackend(database).quarantine!("corrupt"));
        yield* advance(DEADLINE_MS);
        expect(failureText(quarantine)).toContain("outcome is unknown");
        expect(transactions.at(-1)!.abort).toHaveBeenCalledOnce();
        expect(getConnectionDatabaseHealth()).toEqual({ status: "ready", message: null });
      }),
  );

  it.effect("closes a late open callback even past 60 seconds and keeps open timeout active", () =>
    Effect.gen(function* () {
      const requests = installSilentOpen();
      const build = yield* start(buildStorage);
      yield* advance(DEADLINE_MS);
      failureText(build);
      expect(getConnectionDatabaseHealth()).toMatchObject({
        status: "unavailable",
        timedOut: true,
        timeoutSource: "open",
      });

      // Even 70 seconds after timeout (past the 60 s diagnostic window), late open still closes its handle.
      yield* advance(70_000);
      const late = silentDatabase();
      requests[0]!.result = late.database;
      requests[0]!.fire("success");

      expect(late.close).toHaveBeenCalledOnce();
      expect(getConnectionDatabaseHealth()).toMatchObject({
        status: "unavailable",
        timedOut: true,
        timeoutSource: "open",
      });
    }),
  );

  it.effect(
    "recovers catalog timeout only on a subsequent blocking catalog op on the open handle, ignoring stale, cache, and incompatible paths",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { database, requests, transactions } = silentDatabase();
          installOpenDatabase(database);
          const services = yield* Layer.build(connectionStorageLayer);
          const cacheStore = services.mapUnsafe.get(EnvironmentCacheStore.key) as
            | typeof EnvironmentCacheStore.Service
            | undefined;
          expect(cacheStore).toBeDefined();
          const backend = makeCatalogBackend(database);

          // Start a stale catalog read before the timeout occurs.
          const staleRead = yield* start(backend.read);
          const staleReq = requests[0]!;
          yield* advance(2_000);

          // Start another pre-timeout read at t=2s that will answer at t=10s (within its own deadline).
          const preTimeoutRead = yield* start(backend.read);
          const preTimeoutReq = requests[1]!;

          yield* advance(8_000);
          failureText(staleRead);
          expect(getConnectionDatabaseHealth()).toMatchObject({
            status: "unavailable",
            timedOut: true,
            timeoutSource: "catalog",
          });

          // preTimeoutRead started BEFORE the timeout and answers within its own deadline: must NOT recover!
          preTimeoutReq.result = "stale-value";
          preTimeoutReq.fire("success");
          yield* advance(0);
          expect(preTimeoutRead.pollUnsafe()).toEqual(Exit.succeed("stale-value"));
          expect(getConnectionDatabaseHealth()).toMatchObject({
            status: "unavailable",
            timedOut: true,
            timeoutSource: "catalog",
          });

          // A best-effort quarantine write completing after the timeout must NOT recover!
          const quarantine = yield* start(backend.quarantine!("raw"));
          yield* advance(0);
          transactions.at(-1)!.fire("complete");
          yield* advance(0);
          expect(Exit.isSuccess(quarantine.pollUnsafe()!)).toBe(true);
          expect(getConnectionDatabaseHealth()).toMatchObject({
            status: "unavailable",
            timedOut: true,
            timeoutSource: "catalog",
          });

          // A shell cache read completing on the same open handle after the timeout must NOT recover!
          const cacheRead = yield* start(cacheStore!.loadShell(environmentId));
          yield* advance(0);
          requests.at(-1)!.result = undefined;
          requests.at(-1)!.fire("success");
          yield* advance(0);
          expect(Exit.isSuccess(cacheRead.pollUnsafe()!)).toBe(true);
          expect(getConnectionDatabaseHealth()).toMatchObject({
            status: "unavailable",
            timedOut: true,
            timeoutSource: "catalog",
          });

          // A subsequent blocking catalog op started AFTER the timeout DOES recover to ready.
          const freshRead = yield* start(backend.read);
          yield* advance(0);
          requests.at(-1)!.result = "recovered";
          requests.at(-1)!.fire("success");
          yield* advance(0);
          expect(freshRead.pollUnsafe()).toEqual(Exit.succeed("recovered"));
          expect(getConnectionDatabaseHealth()).toEqual({ status: "ready", message: null });

          // Incompatible state must NEVER be recovered by a subsequent catalog read.
          const incompatibleOpen = new SilentTarget();
          incompatibleOpen.error = new DOMException("newer", "VersionError");
          monitorConnectionDatabaseOpenRequest(incompatibleOpen as unknown as IDBOpenDBRequest);
          incompatibleOpen.fire("error");
          expect(getConnectionDatabaseHealth().status).toBe("incompatible");

          const postIncompatibleRead = yield* start(backend.read);
          yield* advance(0);
          requests.at(-1)!.result = "ignored";
          requests.at(-1)!.fire("success");
          yield* advance(0);
          expect(postIncompatibleRead.pollUnsafe()).toEqual(Exit.succeed("ignored"));
          expect(getConnectionDatabaseHealth().status).toBe("incompatible");
          expect(staleReq).toBeDefined();
        }),
      ),
  );

  it.effect(
    "pauses the 10-second deadline while hidden, enforces 10 visible seconds and the 5-minute wall-clock cap, and removes visibilitychange listeners",
    () =>
      Effect.gen(function* () {
        const fakeDoc = new FakeVisibilityDocument("visible");
        vi.stubGlobal("document", fakeDoc);

        // (1) 2 s visible -> 20 s hidden -> visible -> finishes 1 s later => succeeds, 0 leaked listeners.
        const { database, requests } = silentDatabase();
        const backend = makeCatalogBackend(database);
        const pausedRead = yield* start(backend.read);
        expect(fakeDoc.visibilityListenerCount).toBe(1);

        yield* advance(2_000);
        fakeDoc.setVisibility("hidden");
        yield* advance(20_000);
        expect(pausedRead.pollUnsafe()).toBeUndefined();

        fakeDoc.setVisibility("visible");
        yield* advance(1_000);
        requests[0]!.result = "after-hidden";
        requests[0]!.fire("success");
        yield* advance(0);
        expect(pausedRead.pollUnsafe()).toEqual(Exit.succeed("after-hidden"));
        expect(fakeDoc.visibilityListenerCount).toBe(0);
        expect(getConnectionDatabaseHealth()).toEqual({ status: "ready", message: null });

        // (2) 2 s visible -> 20 s hidden -> 8 s visible (= 10 s total visible) => fires deadline, 0 leaked listeners.
        const cumulativeRead = yield* start(backend.read);
        expect(fakeDoc.visibilityListenerCount).toBe(1);
        yield* advance(2_000);
        fakeDoc.setVisibility("hidden");
        yield* advance(20_000);
        fakeDoc.setVisibility("visible");
        yield* advance(7_999);
        expect(cumulativeRead.pollUnsafe()).toBeUndefined();
        yield* advance(1);
        expect(failureText(cumulativeRead)).toContain("did not answer");
        expect(fakeDoc.visibilityListenerCount).toBe(0);
        resetConnectionDatabaseHealthForTest();

        // (3) Staying hidden past 5 minutes from request start triggers the safety cap, 0 leaked listeners.
        fakeDoc.setVisibility("visible");
        const cappedRead = yield* start(backend.read);
        expect(fakeDoc.visibilityListenerCount).toBe(1);
        yield* advance(2_000);
        fakeDoc.setVisibility("hidden");
        yield* advance(CONNECTION_DATABASE_HIDDEN_MAX_MS - 2_001);
        expect(cappedRead.pollUnsafe()).toBeUndefined();
        yield* advance(1);
        expect(failureText(cappedRead)).toContain("did not answer within 300 seconds");
        expect(getConnectionDatabaseHealth().message).toContain("300 seconds");
        expect(fakeDoc.visibilityListenerCount).toBe(0);
      }),
  );

  it.effect(
    "enforces the 5-minute hidden cap if a delayed timer lets an IndexedDB answer arrive late, detaches diagnostic listeners at 60 s, and aborts interrupted clear transactions",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fakeDoc = new FakeVisibilityDocument("hidden");
          vi.stubGlobal("document", fakeDoc);

          // (1) Delayed timer past 5-minute cap: callback arriving at 301 s before capTimer runs
          // must still trip the hidden cap rather than succeeding.
          const { database, requests } = silentDatabase();
          const backend = makeCatalogBackend(database);
          const delayedRead = yield* start(backend.read);
          const perfSpy = vi
            .spyOn(performance, "now")
            .mockReturnValue(performance.now() + CONNECTION_DATABASE_HIDDEN_MAX_MS + 1_000);
          requests[0]!.result = "too-late";
          requests[0]!.fire("success");
          perfSpy.mockRestore();
          yield* advance(0);
          expect(failureText(delayedRead)).toContain("300 seconds");
          expect(getConnectionDatabaseHealth()).toMatchObject({
            status: "unavailable",
            timedOut: true,
            timeoutSource: "catalog",
          });
          resetConnectionDatabaseHealthForTest();

          // (2) After 60 s late-answer window expires, diagnostic listeners are detached from the request.
          fakeDoc.setVisibility("visible");
          const trackedListeners = new Map<string, number>();
          const trackedReq = new SilentTarget();
          const origAdd = trackedReq.addEventListener.bind(trackedReq);
          const origRemove = trackedReq.removeEventListener.bind(trackedReq);
          trackedReq.addEventListener = (type, listener, options) => {
            trackedListeners.set(type, (trackedListeners.get(type) ?? 0) + 1);
            origAdd(type, listener, options);
          };
          trackedReq.removeEventListener = (type, listener, options) => {
            trackedListeners.set(type, Math.max(0, (trackedListeners.get(type) ?? 0) - 1));
            origRemove(type, listener, options);
          };
          const trackedDb = {
            addEventListener: () => undefined,
            close: vi.fn(),
            transaction: () =>
              Object.assign(new SilentTarget(), {
                objectStore: () => ({ get: () => trackedReq }),
              }),
          } as unknown as IDBDatabase;
          const leakyRead = yield* start(makeCatalogBackend(trackedDb).read);
          yield* advance(DEADLINE_MS);
          failureText(leakyRead);
          expect(
            (trackedListeners.get("success") ?? 0) + (trackedListeners.get("error") ?? 0),
          ).toBe(2);
          yield* advance(STORAGE_TIMEOUT_LATE_WINDOW_MS);
          expect(
            (trackedListeners.get("success") ?? 0) + (trackedListeners.get("error") ?? 0),
          ).toBe(0);
          resetConnectionDatabaseHealthForTest();

          // (3) Interruption during clear() aborts sibling transaction and prevents late cursor deletes.
          const clearDb = silentDatabase();
          installOpenDatabase(clearDb.database);
          const services = yield* Layer.build(connectionStorageLayer);
          const cacheStore = services.mapUnsafe.get(EnvironmentCacheStore.key) as
            | typeof EnvironmentCacheStore.Service
            | undefined;
          const clearFiber = yield* start(cacheStore!.clear(environmentId));
          yield* advance(0);
          expect(clearDb.transactions).toHaveLength(2);
          const cursorReq = clearDb.requests[1]!;
          const cursorDelete = vi.fn();
          const cursorContinue = vi.fn();
          // Fail the shell removal immediately so Effect interrupts the sibling thread range removal.
          clearDb.transactions[0]!.error = new Error("shell-boom");
          clearDb.transactions[0]!.fire("error");
          yield* advance(0);
          failureText(clearFiber);
          expect(clearDb.transactions[1]!.abort).toHaveBeenCalledOnce();
          // A late cursor event after interruption must NOT delete anything.
          cursorReq.result = { delete: cursorDelete, continue: cursorContinue };
          cursorReq.fire("success");
          expect(cursorDelete).not.toHaveBeenCalled();
          expect(cursorContinue).not.toHaveBeenCalled();
        }),
      ),
  );

  it.effect(
    "falls back to plain 10-second wall-clock deadline when document is undefined (SSR)",
    () =>
      Effect.gen(function* () {
        vi.stubGlobal("document", undefined);
        const { database } = silentDatabase();
        const read = yield* start(makeCatalogBackend(database).read);

        yield* advance(DEADLINE_MS - 1);
        expect(read.pollUnsafe()).toBeUndefined();
        yield* advance(1);

        expect(failureText(read)).toContain("did not answer");
        expect(getConnectionDatabaseHealth()).toMatchObject({
          status: "unavailable",
          timedOut: true,
          timeoutSource: "catalog",
        });
      }),
  );

  it.effect(
    "drives storageTimeoutDiagnostics with exact lateAnswer event kinds, 16-hex reportId correlation, and 60 s listener detach while late open still closes past 60 s",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fakeDoc = new FakeVisibilityDocument("visible");
          vi.stubGlobal("document", fakeDoc);

          const sent: DiagnosticsReportStorageTimeoutInput[] = [];
          storageTimeoutDiagnostics.setSender(async (_envId, input) => {
            sent.push(input);
            return { accepted: true, rateLimited: false };
          });
          storageTimeoutDiagnostics.setTargetEnvironmentId(environmentId);

          // (1) Aborted write on thread store -> initial "none" then late "abort" correlated by same 16-hex reportId.
          const { database, requests, transactions } = silentDatabase();
          installOpenDatabase(database);
          const services = yield* Layer.build(connectionStorageLayer);
          const cacheStore = services.mapUnsafe.get(EnvironmentCacheStore.key) as
            | typeof EnvironmentCacheStore.Service
            | undefined;

          const writeFiber = yield* start(
            cacheStore!.saveThread(environmentId, {
              thread: orchestrationThread(),
              resumeFrom: null,
            }),
          );
          yield* advance(DEADLINE_MS);
          failureText(writeFiber);
          yield* advance(1);
          expect(sent).toHaveLength(1);
          const writeInitial = sent[0]!;
          expect(writeInitial.reportId).toMatch(/^[0-9a-f]{16}$/);
          expect(writeInitial.operation).toBe("write");
          expect(writeInitial.store).toBe("thread");
          expect(writeInitial.valueBytes).toBeGreaterThan(0);
          expect(writeInitial.visibilityState).toBe("visible");
          expect(writeInitial.lateAnswer).toBe("none");
          expect(writeInitial.lateElapsedMs).toBeNull();

          yield* advance(1_999);
          transactions.at(-1)!.fire("abort");
          yield* advance(STORAGE_TIMEOUT_FLUSH_INTERVAL_MS);
          expect(sent).toHaveLength(2);
          expect(sent[1]!.reportId).toBe(writeInitial.reportId);
          expect(sent[1]!.lateAnswer).toBe("abort");
          expect(sent[1]!.lateElapsedMs).toBe(12_000);

          // (2) Late read success within 60 s correlates with same reportId and lateAnswer: "success".
          const readFiber = yield* start(cacheStore!.loadShell(environmentId));
          yield* advance(DEADLINE_MS);
          failureText(readFiber);
          yield* advance(STORAGE_TIMEOUT_FLUSH_INTERVAL_MS);
          const readInitial = sent[sent.length - 1]!;
          expect(readInitial.operation).toBe("read");
          expect(readInitial.store).toBe("shell");
          expect(readInitial.valueBytes).toBeNull();
          expect(readInitial.lateAnswer).toBe("none");

          yield* advance(1_500);
          requests.at(-1)!.result = undefined;
          requests.at(-1)!.fire("success");
          yield* advance(STORAGE_TIMEOUT_FLUSH_INTERVAL_MS);
          const readFollowUp = sent[sent.length - 1]!;
          expect(readFollowUp.reportId).toBe(readInitial.reportId);
          expect(readFollowUp.lateAnswer).toBe("success");

          // (3) Late open past 60 s detaches diagnostic tracking (no follow-up sent) while STILL closing its handle.
          const openRequests = installSilentOpen();
          const openFiber = yield* start(buildStorage);
          yield* advance(DEADLINE_MS);
          failureText(openFiber);
          yield* advance(STORAGE_TIMEOUT_FLUSH_INTERVAL_MS);
          const countAfterOpenInitial = sent.length;
          expect(sent[countAfterOpenInitial - 1]!.store).toBe("open");
          expect(sent[countAfterOpenInitial - 1]!.lateAnswer).toBe("none");

          yield* advance(STORAGE_TIMEOUT_LATE_WINDOW_MS + 5_000);
          const lateOpenDb = silentDatabase();
          openRequests[0]!.result = lateOpenDb.database;
          openRequests[0]!.fire("success");
          yield* advance(STORAGE_TIMEOUT_FLUSH_INTERVAL_MS);

          expect(lateOpenDb.close).toHaveBeenCalledOnce();
          expect(sent).toHaveLength(countAfterOpenInitial);
        }),
      ),
  );

  it.effect(
    "still initializes required object stores when a blocked upgradeneeded fires past the 60-second late-answer window",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fakeDoc = new FakeVisibilityDocument("visible");
          vi.stubGlobal("document", fakeDoc);

          const openRequests = installSilentOpen();
          const openFiber = yield* start(buildStorage);
          yield* advance(DEADLINE_MS);
          failureText(openFiber);

          // Advance past the 60-second diagnostic late-answer window so `closeLateWindow()` runs.
          yield* advance(STORAGE_TIMEOUT_LATE_WINDOW_MS + 5_000);

          const createdStores = new Set<string>();
          const close = vi.fn();
          const delayedUpgradeDb = {
            addEventListener: () => undefined,
            close,
            objectStoreNames: { contains: (name: string) => createdStores.has(name) },
            createObjectStore: (name: string) => {
              createdStores.add(name);
              return {};
            },
          } as unknown as IDBDatabase;

          openRequests[0]!.result = delayedUpgradeDb;
          openRequests[0]!.fire("upgradeneeded");
          openRequests[0]!.fire("success");

          expect([...createdStores].sort()).toEqual(["catalog", "shell", "thread"]);
          expect(close).toHaveBeenCalledOnce();
        }),
      ),
  );
});
