import { RegistryContext } from "@effect/atom-react";
import type {
  EnvironmentId,
  GitManagerOperationEvent,
  GitManagerOperationRequest,
} from "@bibcode/contracts";
import * as Cause from "effect/Cause";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";

import { runGitManagerOperation, type GitManagerOperationHandle } from "../../state/gitManager";
import type { GitSignInFlow } from "../gitSignIn/useGitSignInFlow";
import { useGitManagerSignIn } from "./useGitManagerSignIn";

export interface UseGitManagerOperationRunnerOptions {
  readonly environmentId: EnvironmentId;
  readonly onOperationSettled?: () => void;
  readonly onSignInResumed?: (request: GitManagerOperationRequest, succeeded: boolean) => void;
}

export interface GitManagerOperationRunner {
  readonly operationEvent: GitManagerOperationEvent | null;
  readonly operationError: string | null;
  readonly operationRunning: boolean;
  readonly signIn: GitSignInFlow;
  readonly lastFailureCode: () => string | null;
  readonly offeredResumeTag: () => GitManagerOperationRequest["_tag"] | null;
  readonly setOperationError: (
    value: string | null | ((current: string | null) => string | null),
  ) => void;
  readonly clearOperationEvent: () => void;
  readonly executeOperation: (
    input: GitManagerOperationRequest,
    onEvent?: (event: GitManagerOperationEvent) => void,
  ) => Promise<boolean>;
  readonly cancelOperation: () => void;
}

/**
 * Shared owner for streaming Git Manager operations, cancellation, stderr/blocked error
 * presentation, and #325 sign-in offers + automatic resume.
 */
export function useGitManagerOperationRunner({
  environmentId,
  onOperationSettled,
  onSignInResumed,
}: UseGitManagerOperationRunnerOptions): GitManagerOperationRunner {
  const registry = useContext(RegistryContext);
  const [operationEvent, setOperationEvent] = useState<GitManagerOperationEvent | null>(null);
  const [operationError, setOperationError] = useState<string | null>(null);
  const [operationRunning, setOperationRunning] = useState(false);

  const activeOperationRef = useRef<GitManagerOperationHandle | null>(null);
  const lastFailureCodeRef = useRef<string | null>(null);
  const offeredResumeTagRef = useRef<GitManagerOperationRequest["_tag"] | null>(null);
  const onOperationSettledRef = useRef(onOperationSettled);
  const onSignInResumedRef = useRef(onSignInResumed);
  const executeOperationRef = useRef<
    ((input: GitManagerOperationRequest) => Promise<boolean>) | null
  >(null);

  useEffect(() => {
    onOperationSettledRef.current = onOperationSettled;
    onSignInResumedRef.current = onSignInResumed;
  });

  useEffect(
    () => () => {
      activeOperationRef.current?.cancel();
    },
    [],
  );

  const { flow: signIn, present: presentOperationEvent } = useGitManagerSignIn(environmentId, {
    resume: async (request) => {
      const execute = executeOperationRef.current;
      const succeeded = execute === null ? false : await execute(request);
      onSignInResumedRef.current?.(request, succeeded);
      return succeeded;
    },
    onEnded: (failure) => {
      setOperationEvent(failure);
      setOperationError(failure.message);
    },
  });

  const executeOperation = useCallback(
    async (
      input: GitManagerOperationRequest,
      onEvent?: (event: GitManagerOperationEvent) => void,
    ): Promise<boolean> => {
      lastFailureCodeRef.current = null;
      offeredResumeTagRef.current = null;
      if (activeOperationRef.current !== null) return false;
      setOperationError(null);
      setOperationRunning(true);
      const startedEvent: GitManagerOperationEvent = { _tag: "started", operation: input._tag };
      setOperationEvent(startedEvent);
      onEvent?.(startedEvent);

      let stderr = "";
      const handle = runGitManagerOperation(registry, { environmentId, input }, (received) => {
        if (received._tag === "output" && received.stream === "stderr") {
          stderr += received.text;
        }
        if (received._tag === "failed" && received.signIn !== undefined) {
          offeredResumeTagRef.current = received.signIn.resume._tag;
        }
        const event = presentOperationEvent(received);
        setOperationEvent(event);
        onEvent?.(event);
        if (event._tag === "failed") {
          lastFailureCodeRef.current = event.code;
          const gitError = stderr.trim();
          setOperationError(
            event.blocked?.message ??
              (gitError === "" ? event.message : `${event.message}\n${gitError}`),
          );
          setOperationRunning(false);
        } else if (event._tag === "finished") {
          setOperationRunning(false);
        }
      });
      activeOperationRef.current = handle;
      const result = await handle.result;
      if (activeOperationRef.current === handle) activeOperationRef.current = null;
      setOperationRunning(false);
      onOperationSettledRef.current?.();
      if (result._tag === "Failure") {
        if (Cause.hasInterruptsOnly(result.cause)) return false;
        const error = Cause.squash(result.cause);
        const message = error instanceof Error ? error.message : "The Git operation failed.";
        const failedEvent: GitManagerOperationEvent = {
          _tag: "failed",
          operation: input._tag,
          code: "transport-error",
          message,
          blocked: null,
        };
        setOperationError(message);
        setOperationEvent(failedEvent);
        onEvent?.(failedEvent);
        return false;
      }
      return result.value._tag === "finished";
    },
    [environmentId, presentOperationEvent, registry],
  );

  useEffect(() => {
    executeOperationRef.current = executeOperation;
  }, [executeOperation]);

  const cancelOperation = useCallback(() => {
    const active = activeOperationRef.current;
    if (active === null) return;
    active.cancel();
    activeOperationRef.current = null;
    setOperationRunning(false);
    setOperationEvent({
      _tag: "failed",
      operation: "cancelled",
      code: "cancelled",
      message: "The Git operation was cancelled.",
      blocked: null,
    });
  }, []);

  const clearOperationEvent = useCallback(() => {
    setOperationEvent(null);
  }, []);

  const lastFailureCode = useCallback(() => lastFailureCodeRef.current, []);
  const offeredResumeTag = useCallback(() => offeredResumeTagRef.current, []);

  return useMemo(
    () => ({
      operationEvent,
      operationError,
      operationRunning,
      signIn,
      lastFailureCode,
      offeredResumeTag,
      setOperationError,
      clearOperationEvent,
      executeOperation,
      cancelOperation,
    }),
    [
      cancelOperation,
      clearOperationEvent,
      executeOperation,
      lastFailureCode,
      offeredResumeTag,
      operationError,
      operationEvent,
      operationRunning,
      signIn,
    ],
  );
}
