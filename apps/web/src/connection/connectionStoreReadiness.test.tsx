// @vitest-environment happy-dom

import { EnvironmentCacheStore } from "@bibcode/client-runtime/platform";
import type { EnvironmentCatalogState } from "@bibcode/client-runtime/state/connections";
import {
  EnvironmentId,
  type OrchestrationShellSnapshot,
  type OrchestrationThread,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@bibcode/contracts";
import { describe, expect, it } from "@effect/vitest";
import { RegistryContext } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { Atom, AtomRegistry } from "effect/reactivity";
import { act, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, vi } from "vite-plus/test";

import { toastManager } from "../components/ui/toast";
import {
  CONNECTION_STORE_ATTRIBUTE,
  useConnectionStoreReadinessAttribute,
} from "./connectionStoreReadiness";
import {
  CONNECTION_DATABASE_DEADLINE_MS,
  getConnectionDatabaseHealth,
  resetConnectionDatabaseHealthForTest,
  subscribeConnectionDatabaseHealth,
} from "./databaseHealth";
import { connectionStorageLayer, makeCatalogBackend } from "./storage";

class SilentTarget extends EventTarget {
  result: unknown = undefined;
  error: unknown = null;
  readonly abort = vi.fn();
  fire(type: string): void {
    this.dispatchEvent(new Event(type));
  }
}

const environmentId = EnvironmentId.make("environment-1");
const threadId = ThreadId.make("thread-1");
const projectId = ProjectId.make("project-1");
const now = "2026-03-29T00:00:00.000Z";

function shellSnapshot(): OrchestrationShellSnapshot {
  return { snapshotSequence: 0, projects: [], threads: [], updatedAt: now };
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
    createdAt: now,
    updatedAt: now,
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

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetConnectionDatabaseHealthForTest();
});

describe("connection store readiness attribute", () => {
  it("follows the catalog through pending, ready and failed", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const catalogAtom = Atom.make<EnvironmentCatalogState>({ isReady: false, entries: new Map() });
    const registry = AtomRegistry.make();
    function Probe({ timedOut }: { readonly timedOut: boolean }) {
      useConnectionStoreReadinessAttribute(timedOut, catalogAtom);
      return null;
    }
    const container = document.createElement("div");
    const root = createRoot(container);
    const render = (timedOut: boolean) =>
      act(async () =>
        root.render(
          <RegistryContext.Provider value={registry}>
            <Probe timedOut={timedOut} />
          </RegistryContext.Provider>,
        ),
      );
    const attribute = () => document.documentElement.getAttribute(CONNECTION_STORE_ATTRIBUTE);

    await render(false);
    expect(attribute()).toBe("pending");

    await act(async () => registry.set(catalogAtom, { isReady: true, entries: new Map() }));
    expect(attribute()).toBe("ready");

    await render(true);
    expect(attribute()).toBe("failed");

    await render(false);
    await act(async () =>
      registry.set(catalogAtom, { isReady: false, entries: new Map(), failed: true }),
    );
    expect(attribute()).toBe("failed");

    act(() => root.unmount());
    registry.dispose();
  });

  it.effect(
    "keeps data-connection-store ready with zero toasts when cache or quarantine operations time out",
    () =>
      Effect.gen(function* () {
        (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
        const toastAddSpy = vi.spyOn(toastManager, "add");
        const silentDb = {
          addEventListener: () => undefined,
          close: vi.fn(),
          objectStoreNames: { contains: () => true },
          createObjectStore: () => ({}),
          transaction: () => {
            const tx = new SilentTarget();
            const makeReq = () => new SilentTarget();
            return Object.assign(tx, {
              objectStore: () => ({
                get: makeReq,
                put: makeReq,
                delete: makeReq,
                openCursor: makeReq,
              }),
            });
          },
        } as unknown as IDBDatabase;
        vi.stubGlobal("indexedDB", {
          open: () => {
            const req = new SilentTarget();
            queueMicrotask(() => {
              req.result = silentDb;
              req.fire("success");
            });
            return req;
          },
        });
        vi.stubGlobal("IDBKeyRange", {
          bound: (lower: string, upper: string) => ({ lower, upper }),
        });

        const catalogAtom = Atom.make<EnvironmentCatalogState>({
          isReady: true,
          entries: new Map(),
        });
        const registry = AtomRegistry.make();
        function LiveReadinessProbe() {
          const health = useSyncExternalStore(
            subscribeConnectionDatabaseHealth,
            getConnectionDatabaseHealth,
            getConnectionDatabaseHealth,
          );
          useConnectionStoreReadinessAttribute(health.timedOut === true, catalogAtom);
          return null;
        }
        const container = document.createElement("div");
        const root = createRoot(container);
        yield* Effect.promise(() =>
          act(async () => {
            root.render(
              <RegistryContext.Provider value={registry}>
                <LiveReadinessProbe />
              </RegistryContext.Provider>,
            );
          }),
        );
        expect(document.documentElement.getAttribute(CONNECTION_STORE_ATTRIBUTE)).toBe("ready");

        // Run real cache-only and quarantine operations through connectionStorageLayer / makeCatalogBackend.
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
          const fiber = yield* Effect.forkDetach(op.pipe(Effect.provide(connectionStorageLayer)), {
            startImmediately: true,
          });
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(CONNECTION_DATABASE_DEADLINE_MS));
          const exit = yield* Fiber.await(fiber);
          expect(Exit.isFailure(exit)).toBe(true);
          yield* Effect.promise(() => act(async () => undefined));
          expect(getConnectionDatabaseHealth()).toEqual({ status: "ready", message: null });
          expect(document.documentElement.getAttribute(CONNECTION_STORE_ATTRIBUTE)).toBe("ready");
        }

        const quarantineFiber = yield* Effect.forkDetach(
          makeCatalogBackend(silentDb).quarantine!("raw"),
          { startImmediately: true },
        );
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(CONNECTION_DATABASE_DEADLINE_MS));
        const quarantineExit = yield* Fiber.await(quarantineFiber);
        expect(Exit.isFailure(quarantineExit)).toBe(true);
        yield* Effect.promise(() => act(async () => undefined));
        expect(getConnectionDatabaseHealth()).toEqual({ status: "ready", message: null });
        expect(document.documentElement.getAttribute(CONNECTION_STORE_ATTRIBUTE)).toBe("ready");
        expect(toastAddSpy).not.toHaveBeenCalled();

        act(() => root.unmount());
        registry.dispose();
      }),
  );
});
