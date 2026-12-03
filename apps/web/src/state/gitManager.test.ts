import type { EnvironmentId, GitSignInResult } from "@bibcode/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createBatchSignInGate } from "../components/gitManager/overview/gitManagerBatchRunner";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const h = vi.hoisted(() => ({
  requestImpl: vi.fn(),
}));

vi.mock("../connection/runtime", () => ({
  connectionAtomRuntime: Atom.runtime(Layer.empty),
}));

vi.mock("@bibcode/client-runtime/state/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@bibcode/client-runtime/state/runtime")>();
  return {
    ...actual,
    runInEnvironment: <A, E>(_envId: EnvironmentId, effect: Effect.Effect<A, E>) => effect,
    runStreamInEnvironment: <S>(_envId: EnvironmentId, stream: S) => stream,
  };
});

vi.mock("@bibcode/client-runtime/rpc", () => ({
  request: (method: string, input: unknown) => h.requestImpl(method, input),
  runStream: vi.fn(),
}));

import { runGitSignIn } from "./gitManager";

describe("runGitSignIn server-release settlement", () => {
  let registry: AtomRegistry.AtomRegistry;

  beforeEach(() => {
    registry = AtomRegistry.make();
    h.requestImpl.mockReset();
  });

  afterEach(() => {
    registry.dispose();
  });

  it("resolves result immediately on cancel while holding settled and the sign-in gate until the interrupted server fiber terminates", async () => {
    const firstServerCleanup = deferred<void>();
    const secondStarted = deferred<void>();
    let callIndex = 0;

    h.requestImpl.mockImplementation(() => {
      callIndex += 1;
      if (callIndex === 1) {
        return Effect.never.pipe(
          Effect.onInterrupt(() => Effect.promise(() => firstServerCleanup.promise)),
        );
      }
      secondStarted.resolve();
      return Effect.succeed({ outcome: "signedIn", message: "" } satisfies GitSignInResult);
    });

    const gate = createBatchSignInGate();
    const events: string[] = [];
    let firstHandle: ReturnType<typeof runGitSignIn> | null = null;

    const firstRow = gate.runSerialized("row-1", async () => {
      firstHandle = runGitSignIn(registry, {
        environmentId: "env-1" as EnvironmentId,
        input: {
          cwd: "/opaque/row-1",
          remote: "origin",
          direction: "push",
          destination: "https://git.example.test/row-1.git",
        },
      });
      const result = await firstHandle.result;
      events.push(
        result._tag === "Failure" && Cause.hasInterruptsOnly(result.cause)
          ? "first-result-cancelled"
          : "first-result-other",
      );
      await firstHandle.settled;
      events.push("first-server-settled");
      return "cancelled";
    });

    const secondRow = gate.runSerialized("row-2", async () => {
      events.push("second-acquired");
      const handle = runGitSignIn(registry, {
        environmentId: "env-1" as EnvironmentId,
        input: {
          cwd: "/opaque/row-2",
          remote: "origin",
          direction: "push",
          destination: "https://git.example.test/row-2.git",
        },
      });
      const result = await handle.result;
      await handle.settled;
      return result._tag === "Success" ? result.value.outcome : "failed";
    });

    // Give row-1 time to start its real Effect fiber.
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(firstHandle).not.toBeNull();
    expect(h.requestImpl).toHaveBeenCalledTimes(1);

    // Invoke cancel() -> client result resolves immediately, while server cleanup is still pending.
    firstHandle!.cancel();
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(events).toEqual(["first-result-cancelled"]);
    expect(h.requestImpl).toHaveBeenCalledTimes(1);

    // Release the first server interruption cleanup -> settled resolves -> row-2 now starts!
    firstServerCleanup.resolve();
    await secondStarted.promise;

    expect(await firstRow).toBe("cancelled");
    expect(await secondRow).toBe("signedIn");
    expect(events).toEqual(["first-result-cancelled", "first-server-settled", "second-acquired"]);
    expect(h.requestImpl).toHaveBeenCalledTimes(2);
  });
});
