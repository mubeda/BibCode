// @effect-diagnostics nodeBuiltinImport:off
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";

import * as NodeSocket from "@effect/platform-node/NodeSocket";
import { EnvironmentId, WS_METHODS } from "@bibcode/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";

import { EnvironmentRegistry } from "../src/connection/registry.ts";
import { EnvironmentSupervisor } from "../src/connection/supervisor.ts";
import { makeWsRpcProtocolClient } from "../src/rpc/protocol.ts";
import type { RpcSession } from "../src/rpc/session.ts";
import { isAtomCommandInterrupted, runAtomCommand } from "../src/state/runtime.ts";
import { createVcsEnvironmentAtoms } from "../src/state/vcs.ts";

const socketUrl = process.argv[2];
const repoPath = process.argv[3];
const readyFile = process.argv[4];
const abortedFile = process.argv[5];
const doneFile = process.argv[6];
if (!socketUrl || !repoPath || !readyFile || !abortedFile || !doneFile) {
  throw new Error(
    "Expected <socketUrl> <repoPath> <readyFile> <abortedFile> <doneFile> arguments.",
  );
}

const environmentId = EnvironmentId.make("env-connected-stop");
const protocolLayer = RpcClient.layerProtocolSocket().pipe(
  Layer.provide(
    Socket.layerWebSocket(socketUrl).pipe(Layer.provide(NodeSocket.layerWebSocketConstructorWS)),
  ),
  Layer.provide(RpcSerialization.layerJson),
);

await makeWsRpcProtocolClient.pipe(
  Effect.flatMap((client) =>
    Effect.gen(function* () {
      const session: RpcSession = {
        client,
        initialConfig: Effect.never,
        ready: Effect.void,
        probe: Effect.void,
        closed: Effect.never,
        e2eeAuthenticated: Effect.succeed(null),
      };
      const sessionRef = yield* SubscriptionRef.make<Option.Option<RpcSession>>(
        Option.some(session),
      );
      const supervisor = EnvironmentSupervisor.of({
        target: { environmentId, label: "Connected Stop Fixture" },
        session: sessionRef,
      } as never);
      const environmentRegistry = EnvironmentRegistry.of({
        run: <A, E, R>(
          _environmentId: EnvironmentId,
          effect: Effect.Effect<A, E, R | EnvironmentSupervisor>,
        ) => Effect.provideService(effect, EnvironmentSupervisor, supervisor),
      } as never);
      const vcs = createVcsEnvironmentAtoms(
        Atom.runtime(Layer.succeed(EnvironmentRegistry, environmentRegistry)),
      );
      const registry = AtomRegistry.make();
      const controller = new AbortController();
      let draft = "User manual commit draft";

      const commandPromise = runAtomCommand(
        registry,
        vcs.generateCommitMessage,
        {
          environmentId,
          input: { cwd: repoPath, filePaths: ["a.ts"] },
        },
        { signal: controller.signal, reportFailure: false },
      );

      let settledEarly: unknown = undefined;
      void commandPromise.then((res) => {
        if (!controller.signal.aborted) {
          settledEarly = res;
        }
      });

      // Wait until the authenticated Rust server confirms the fake `agy` child is live and
      // registered in ProcessAttributionRegistry, then trigger Stop via AbortSignal.
      const deadline = (yield* Clock.currentTimeMillis) + 25_000;
      while ((yield* Clock.currentTimeMillis) < deadline) {
        if (NodeFS.existsSync(readyFile) || settledEarly !== undefined) {
          break;
        }
        yield* Effect.sleep("20 millis");
      }
      NodeAssert.ok(
        NodeFS.existsSync(readyFile),
        "expected authenticated server to confirm live attributed child before abort",
      );

      // Trigger Stop cancellation via the production AbortSignal path, then KEEP THE WEBSOCKET
      // OPEN while writing `abortedFile` and waiting for `doneFile`, so the Rust server proves
      // that the wire `Interrupt` frame (NOT socket closure!) reaped the child and cleared
      // ProcessAttributionRegistry.
      controller.abort();
      const result = yield* Effect.promise(() => commandPromise);
      if (result._tag === "Success") {
        draft = result.value.message;
      }
      NodeAssert.strictEqual(isAtomCommandInterrupted(result), true);
      NodeAssert.strictEqual(draft, "User manual commit draft");
      NodeFS.writeFileSync(abortedFile, "aborted", "utf8");

      const doneDeadline = (yield* Clock.currentTimeMillis) + 20_000;
      while ((yield* Clock.currentTimeMillis) < doneDeadline) {
        if (NodeFS.existsSync(doneFile)) {
          break;
        }
        yield* Effect.sleep("20 millis");
      }
      NodeAssert.ok(
        NodeFS.existsSync(doneFile),
        "expected Rust server to confirm child reap and attribution cleanup while socket stayed open",
      );

      // Prove the EXACT SAME WebSocket connection is still open and serving RPCs after server-side
      // child reaping and attribution cleanup (ruling out disconnect-induced cancellation!).
      const livenessError = yield* Effect.flip(
        client[WS_METHODS.vcsGeneratePullRequestContent]({
          cwd: repoPath,
          baseBranch: "main",
          headBranch: "main",
        }),
      );
      NodeAssert.strictEqual(livenessError._tag, "GitCommandError");
      NodeAssert.match(livenessError.detail, /No branch commits or selected changes/i);
      registry.dispose();
    }),
  ),
  Effect.provide(protocolLayer),
  Effect.scoped,
  Effect.runPromise,
);
