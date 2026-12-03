import { request, runStream } from "@bibcode/client-runtime/rpc";
import { createGitManagerEnvironmentAtoms } from "@bibcode/client-runtime/state/git-manager";
import {
  runInEnvironment,
  runStreamInEnvironment,
  type AtomCommandResult,
} from "@bibcode/client-runtime/state/runtime";
import {
  WS_METHODS,
  type EnvironmentId,
  type GitManagerGetProjectOverviewInput,
  type GitManagerOperationEvent,
  type GitManagerOperationRequest,
  type GitManagerProjectOverview,
  type GitManagerRefsSnapshot,
  type GitSignInInput,
  type GitSignInResult,
} from "@bibcode/contracts";
import { RegistryContext } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { type Atom, type AtomRegistry } from "effect/reactivity";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Stream from "effect/Stream";
import { useCallback, useContext } from "react";

import { connectionAtomRuntime } from "../connection/runtime";

export const gitManagerEnvironment = createGitManagerEnvironmentAtoms(connectionAtomRuntime);

export interface GitManagerOperationHandle {
  readonly result: Promise<AtomCommandResult<GitManagerOperationEvent, unknown>>;
  /** Resolves only after the underlying RPC stream fiber actually terminates. */
  readonly settled?: Promise<void> | undefined;
  readonly cancel: () => void;
}

/**
 * Runs the operation stream through the environment runtime while exposing an explicit
 * cancellation handle. The RPC stream emits one output chunk per completed Git command.
 */
export function runGitManagerOperation(
  registry: AtomRegistry.AtomRegistry,
  target: {
    readonly environmentId: EnvironmentId;
    readonly input: GitManagerOperationRequest;
  },
  onEvent: (event: GitManagerOperationEvent) => void,
): GitManagerOperationHandle {
  const { tracked, settled, markUnstartedIfNotStarted } = trackStreamCompletion(
    runStreamInEnvironment(
      target.environmentId,
      runStream(WS_METHODS.gitManagerRunOperation, target.input),
    ),
  );
  return runAtomUntilSettled(
    registry,
    connectionAtomRuntime.atom(tracked),
    settled,
    markUnstartedIfNotStarted,
    onEvent,
  );
}

export interface GitSignInHandle {
  readonly result: Promise<AtomCommandResult<GitSignInResult, unknown>>;
  /**
   * Resolves only after the underlying sign-in Effect fiber (and its RPC interruption
   * finalizer) actually terminates. Unlike `result`, `cancel()` does not resolve `settled`
   * before server-side interruption finishes.
   */
  readonly settled?: Promise<void> | undefined;
  /** Interrupts the request; the server kills the sign-in's Git process and GCM. */
  readonly cancel: () => void;
}

/**
 * Runs `git.signIn` (#325) with an explicit cancellation handle. It sets no client timeout:
 * the server caps a sign-in at 10 minutes.
 */
export function runGitSignIn(
  registry: AtomRegistry.AtomRegistry,
  target: { readonly environmentId: EnvironmentId; readonly input: GitSignInInput },
): GitSignInHandle {
  const { tracked, settled, markUnstartedIfNotStarted } = trackEffectCompletion(
    runInEnvironment(target.environmentId, request(WS_METHODS.gitSignIn, target.input)),
  );
  return runAtomUntilSettled(
    registry,
    connectionAtomRuntime.atom(tracked),
    settled,
    markUnstartedIfNotStarted,
  );
}

export interface GitManagerReadHandle<T> {
  readonly result: Promise<AtomCommandResult<T, unknown>>;
  /** Resolves only after the underlying read Effect fiber actually terminates. */
  readonly settled?: Promise<void> | undefined;
  readonly cancel: () => void;
}

/** Runs one on-demand `gitManager.getProjectOverview` read with explicit cancellation. */
export function readGitManagerProjectOverview(
  registry: AtomRegistry.AtomRegistry,
  target: {
    readonly environmentId: EnvironmentId;
    readonly input: GitManagerGetProjectOverviewInput;
  },
): GitManagerReadHandle<GitManagerProjectOverview> {
  const { tracked, settled, markUnstartedIfNotStarted } = trackEffectCompletion(
    runInEnvironment(
      target.environmentId,
      request(WS_METHODS.gitManagerGetProjectOverview, target.input),
    ),
  );
  return runAtomUntilSettled(
    registry,
    connectionAtomRuntime.atom(tracked),
    settled,
    markUnstartedIfNotStarted,
  );
}

/** Runs one on-demand `gitManager.getRefs` read (used by Repo Overview row branch dropdowns). */
export function readGitManagerRefs(
  registry: AtomRegistry.AtomRegistry,
  target: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly cwd: string };
  },
): GitManagerReadHandle<GitManagerRefsSnapshot> {
  const { tracked, settled, markUnstartedIfNotStarted } = trackEffectCompletion(
    runInEnvironment(target.environmentId, request(WS_METHODS.gitManagerGetRefs, target.input)),
  );
  return runAtomUntilSettled(
    registry,
    connectionAtomRuntime.atom(tracked),
    settled,
    markUnstartedIfNotStarted,
  );
}

function trackEffectCompletion<A, E, R>(
  effect: Effect.Effect<A, E, R>,
): {
  readonly tracked: Effect.Effect<A, E, R>;
  readonly settled: Promise<void>;
  readonly markUnstartedIfNotStarted: () => void;
} {
  let started = false;
  let finished = false;
  let resolveSettled!: () => void;
  const settled = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });
  const markFinished = () => {
    if (finished) return;
    finished = true;
    resolveSettled();
  };
  const tracked = Effect.suspend(() => {
    started = true;
    return effect;
  }).pipe(Effect.ensuring(Effect.sync(markFinished)));
  return {
    tracked,
    settled,
    markUnstartedIfNotStarted: () => {
      if (!started) {
        markFinished();
      }
    },
  };
}

function trackStreamCompletion<A, E, R>(
  stream: Stream.Stream<A, E, R>,
): {
  readonly tracked: Stream.Stream<A, E, R>;
  readonly settled: Promise<void>;
  readonly markUnstartedIfNotStarted: () => void;
} {
  let started = false;
  let finished = false;
  let resolveSettled!: () => void;
  const settled = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });
  const markFinished = () => {
    if (finished) return;
    finished = true;
    resolveSettled();
  };
  const tracked = Stream.suspend(() => {
    started = true;
    return stream;
  }).pipe(Stream.ensuring(Effect.sync(markFinished)));
  return {
    tracked,
    settled,
    markUnstartedIfNotStarted: () => {
      if (!started) {
        markFinished();
      }
    },
  };
}

/** Mounts `atom` until its effect settles, reporting each new success value to `onValue`. */
function runAtomUntilSettled<A>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, unknown>>,
  settledPromise: Promise<void>,
  markUnstartedIfNotStarted: () => void,
  onValue?: (value: A) => void,
): {
  readonly result: Promise<AtomCommandResult<A, unknown>>;
  readonly settled: Promise<void>;
  readonly cancel: () => void;
} {
  let resultSettled = false;
  let unmount: () => void = () => {};
  let unsubscribe: () => void = () => {};
  let settleResult: ((result: AtomCommandResult<A, unknown>) => void) | null = null;
  let lastValue: A | null = null;
  const settle = (result: AtomCommandResult<A, unknown>) => {
    if (resultSettled) return;
    resultSettled = true;
    unsubscribe();
    unmount();
    markUnstartedIfNotStarted();
    settleResult?.(result);
  };
  const result = new Promise<AtomCommandResult<A, unknown>>((resolve) => {
    settleResult = resolve;
    try {
      unmount = registry.mount(atom);
      unsubscribe = registry.subscribe(
        atom,
        (emission) => {
          if (emission._tag === "Success" && emission.value !== lastValue) {
            lastValue = emission.value;
            try {
              onValue?.(emission.value);
            } catch {
              // Presentation observers cannot fail or cancel the Git operation.
            }
          }
          if (emission._tag !== "Initial" && !emission.waiting) {
            settle(emission as AtomCommandResult<A, unknown>);
          }
        },
        { immediate: true },
      );
    } catch (defect) {
      settle(AsyncResult.failure(Cause.die(defect)));
    }
  });

  return {
    result,
    settled: settledPromise,
    cancel: () => settle(AsyncResult.failure(Cause.interrupt())),
  };
}

/** `runGitManagerOperation` bound to the current atom registry. */
export function useRunGitManagerOperation() {
  const registry = useContext(RegistryContext);
  return useCallback(
    (
      target: {
        readonly environmentId: EnvironmentId;
        readonly input: GitManagerOperationRequest;
      },
      onEvent: (event: GitManagerOperationEvent) => void,
    ) => runGitManagerOperation(registry, target, onEvent),
    [registry],
  );
}
