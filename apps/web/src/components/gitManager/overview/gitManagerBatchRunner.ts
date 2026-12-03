import type {
  EnvironmentId,
  GitManagerOperationEvent,
  GitManagerOperationRequest,
  GitManagerProjectOverview,
  ProjectId,
} from "@bibcode/contracts";

import { SIGN_IN_REPEATED_MESSAGE } from "../../gitSignIn/gitSignIn.logic";

export const MAX_OVERVIEW_CONCURRENCY = 4;

function clampConcurrency(limit: number): number {
  if (!Number.isFinite(limit)) return MAX_OVERVIEW_CONCURRENCY;
  return Math.min(MAX_OVERVIEW_CONCURRENCY, Math.max(1, Math.floor(limit)));
}

export type BatchGitSyncAction = "fetch" | "pull" | "push";

export interface BatchGitSyncRowInput {
  readonly projectId: ProjectId;
  readonly projectName: string;
  readonly cwd: string;
  readonly overview: GitManagerProjectOverview | null;
  readonly readError?: string | null | undefined;
  readonly checked: boolean;
}

export type BatchGitSyncRowStatus =
  | "queued"
  | "running"
  | "waiting-sign-in"
  | "succeeded"
  | "skipped"
  | "failed"
  | "cancelled";

export interface BatchGitSyncRowOutcome {
  readonly projectId: ProjectId;
  readonly projectName: string;
  readonly status: BatchGitSyncRowStatus;
  readonly message: string;
}

export type BatchGitSignInOffer = NonNullable<
  Extract<GitManagerOperationEvent, { readonly _tag: "failed" }>["signIn"]
>;

export interface BatchSignInOfferContext {
  readonly projectId: ProjectId;
  readonly projectName: string;
  readonly cwd: string;
  readonly offer: BatchGitSignInOffer;
}

export type BatchSignInResolution =
  | { readonly outcome: "signed-in" }
  | { readonly outcome: "declined"; readonly message: string }
  | { readonly outcome: "cancelled"; readonly message: string }
  | { readonly outcome: "failed"; readonly message: string };

export type BatchOperationResult =
  | { readonly ok: true; readonly message: string }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly signIn?: BatchGitSignInOffer | undefined;
    };

export interface BatchSignInGate {
  readonly runSerialized: <T>(
    rowKey: string,
    task: () => Promise<T>,
    signal?: AbortSignal,
  ) => Promise<T>;
}

interface PendingGateWaiter {
  readonly rowKey: string;
  readonly resolve: () => void;
  readonly reject: (reason: unknown) => void;
  readonly cleanupAbort: () => void;
}

function abortError(message = "Operation aborted."): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

/**
 * Single-slot FIFO mutex protecting the server's single interactive Git Credential Manager
 * sign-in slot so concurrent batch sync rows never collide with "Another sign-in is open".
 */
export function createBatchSignInGate(): BatchSignInGate {
  let held = false;
  const queue: PendingGateWaiter[] = [];

  const release = () => {
    const next = queue.shift();
    if (next === undefined) {
      held = false;
      return;
    }
    next.cleanupAbort();
    next.resolve();
  };

  const acquire = (rowKey: string, signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) {
      return Promise.reject(abortError("Sign-in cancelled."));
    }
    if (!held) {
      held = true;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const index = queue.indexOf(waiter);
        if (index >= 0) {
          queue.splice(index, 1);
          reject(abortError("Sign-in cancelled."));
        }
      };
      const waiter: PendingGateWaiter = {
        rowKey,
        resolve,
        reject,
        cleanupAbort: () => {
          signal?.removeEventListener("abort", onAbort);
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      queue.push(waiter);
    });
  };

  return {
    async runSerialized<T>(rowKey: string, task: () => Promise<T>, signal?: AbortSignal) {
      await acquire(rowKey, signal);
      try {
        if (signal?.aborted) {
          throw abortError("Sign-in cancelled.");
        }
        return await task();
      } finally {
        release();
      }
    },
  };
}

const environmentSignInGates = new Map<string, BatchSignInGate>();

/**
 * Returns the environment-scoped shared sign-in mutex so multiple mounted views in the
 * same environment never collide on the server's single interactive sign-in slot.
 */
export function getEnvironmentBatchSignInGate(environmentId: EnvironmentId): BatchSignInGate {
  const existing = environmentSignInGates.get(environmentId);
  if (existing !== undefined) return existing;
  const created = createBatchSignInGate();
  environmentSignInGates.set(environmentId, created);
  return created;
}

/** Test-only helper to isolate environment-scoped sign-in gates between test cases. */
export function resetEnvironmentBatchSignInGatesForTest(): void {
  environmentSignInGates.clear();
}

export interface BoundedReadScheduler {
  readonly schedule: <R>(
    task: (signal?: AbortSignal) => Promise<R>,
    signal?: AbortSignal,
  ) => Promise<R>;
}

interface PendingScheduledRead {
  readonly run: () => void;
  readonly cleanupAbort: () => void;
}

/**
 * Shared capped FIFO read scheduler (strictly clamped to `[1, 4]`) so initial load,
 * Refresh all, and single-row Refresh share one concurrency budget.
 */
export function createBoundedReadScheduler(
  maxConcurrent = MAX_OVERVIEW_CONCURRENCY,
): BoundedReadScheduler {
  const cap = clampConcurrency(maxConcurrent);
  let active = 0;
  const queue: PendingScheduledRead[] = [];

  const pump = () => {
    while (active < cap && queue.length > 0) {
      const next = queue.shift();
      if (next === undefined) break;
      next.cleanupAbort();
      active += 1;
      next.run();
    }
  };

  return {
    schedule<R>(task: (signal?: AbortSignal) => Promise<R>, signal?: AbortSignal): Promise<R> {
      if (signal?.aborted) {
        return Promise.reject(abortError("Read cancelled."));
      }
      return new Promise<R>((resolve, reject) => {
        let outerSettled = false;
        const resolveOuter = (value: R) => {
          if (outerSettled) return;
          outerSettled = true;
          resolve(value);
        };
        const rejectOuter = (reason: unknown) => {
          if (outerSettled) return;
          outerSettled = true;
          reject(reason);
        };

        const execute = () => {
          if (signal?.aborted) {
            active -= 1;
            pump();
            rejectOuter(abortError("Read cancelled."));
            return;
          }
          const onRunningAbort = () => {
            // Immediately discard any eventual stale result for the caller, while keeping this
            // concurrency slot occupied (`active`) until the underlying `task()` settles.
            rejectOuter(abortError("Read cancelled."));
          };
          signal?.addEventListener("abort", onRunningAbort, { once: true });

          let taskPromise: Promise<R>;
          try {
            taskPromise = Promise.resolve(task(signal));
          } catch (syncError) {
            signal?.removeEventListener("abort", onRunningAbort);
            active -= 1;
            pump();
            rejectOuter(signal?.aborted ? abortError("Read cancelled.") : syncError);
            return;
          }

          void taskPromise.then(
            (value) => {
              signal?.removeEventListener("abort", onRunningAbort);
              active -= 1;
              pump();
              if (signal?.aborted) {
                rejectOuter(abortError("Read cancelled."));
              } else {
                resolveOuter(value);
              }
            },
            (reason: unknown) => {
              signal?.removeEventListener("abort", onRunningAbort);
              active -= 1;
              pump();
              rejectOuter(signal?.aborted ? abortError("Read cancelled.") : reason);
            },
          );
        };

        if (active < cap) {
          active += 1;
          execute();
          return;
        }

        const onAbort = () => {
          const index = queue.indexOf(entry);
          if (index >= 0) {
            queue.splice(index, 1);
            rejectOuter(abortError("Read cancelled."));
          }
        };
        const entry: PendingScheduledRead = {
          run: execute,
          cleanupAbort: () => {
            signal?.removeEventListener("abort", onAbort);
          },
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        queue.push(entry);
      });
    },
  };
}

/**
 * Runs per-project read functions with strictly bounded concurrency (clamped to `[1, 4]`) and
 * preserves input ordering while respecting `AbortSignal` before starting unstarted items.
 */
export async function runBoundedProjectReads<T, R>(
  items: ReadonlyArray<T>,
  readFn: (item: T, signal?: AbortSignal) => Promise<R>,
  limit = MAX_OVERVIEW_CONCURRENCY,
  signal?: AbortSignal,
  onItemSettled?: (item: T, index: number, result: PromiseSettledResult<R>) => void,
): Promise<Array<PromiseSettledResult<R>>> {
  const count = items.length;
  if (count === 0) return [];
  const results = Array.from<PromiseSettledResult<R>>({ length: count });
  const workerCount = Math.min(clampConcurrency(limit), count);
  let nextIndex = 0;

  const worker = async () => {
    while (nextIndex < count) {
      const index = nextIndex;
      nextIndex += 1;
      const item = items[index]!;
      let settled: PromiseSettledResult<R>;
      if (signal?.aborted) {
        settled = { status: "rejected", reason: abortError("Read cancelled.") };
      } else {
        try {
          const value = await readFn(item, signal);
          settled = signal?.aborted
            ? { status: "rejected", reason: abortError("Read cancelled.") }
            : { status: "fulfilled", value };
        } catch (reason) {
          settled = {
            status: "rejected",
            reason: signal?.aborted ? abortError("Read cancelled.") : reason,
          };
        }
      }
      results[index] = settled;
      onItemSettled?.(item, index, settled);
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

export type BatchRowEvaluation =
  | { readonly eligible: false; readonly skipReason: string }
  | { readonly eligible: true; readonly request: GitManagerOperationRequest };

function resolvePushRemoteBranch(overview: GitManagerProjectOverview): string | null {
  if (
    overview.upstreamRemoteBranch !== undefined &&
    overview.upstreamRemoteBranch !== null &&
    overview.upstreamRemoteBranch.length > 0
  ) {
    return overview.upstreamRemoteBranch;
  }
  if (overview.upstream !== null && overview.remoteName !== null) {
    const prefix = `${overview.remoteName}/`;
    if (overview.upstream.startsWith(prefix) && overview.upstream.length > prefix.length) {
      return overview.upstream.slice(prefix.length);
    }
  }
  return null;
}

/**
 * Evaluates whether a ticked project row is eligible for a batch Fetch, Pull, or Push using
 * its authoritative `GitManagerProjectOverview` (without requiring any row dropdown open).
 */
export function evaluateBatchSyncRow(
  row: BatchGitSyncRowInput,
  action: BatchGitSyncAction,
): BatchRowEvaluation {
  if (row.readError !== undefined && row.readError !== null && row.readError.length > 0) {
    return { eligible: false, skipReason: row.readError };
  }
  const { overview } = row;
  if (overview === null) {
    return { eligible: false, skipReason: "Overview has not loaded yet." };
  }
  if (!overview.isRepo) {
    return { eligible: false, skipReason: overview.errorMessage ?? "Not a Git repository." };
  }
  if (overview.health === "needs-fixing") {
    if (overview.hasConflicts) {
      return { eligible: false, skipReason: "Resolve merge conflicts first." };
    }
    if (overview.inProgressKind !== null) {
      return {
        eligible: false,
        skipReason: `Finish or abort the in-progress ${overview.inProgressKind} first.`,
      };
    }
    return {
      eligible: false,
      skipReason: overview.errorMessage ?? "Repository needs fixing before syncing.",
    };
  }

  if (action === "fetch") {
    if (overview.remoteName === null) {
      return { eligible: false, skipReason: "No remote configured for this repository." };
    }
    return {
      eligible: true,
      request: {
        _tag: "fetch",
        cwd: row.cwd,
        projectId: row.projectId,
        remote: overview.remoteName,
      },
    };
  }

  if (overview.detached || overview.branch === null) {
    return {
      eligible: false,
      skipReason:
        action === "pull"
          ? "Detached HEAD: check out a branch before pulling."
          : "Detached HEAD: check out a branch before pushing.",
    };
  }

  if (action === "pull" && overview.isDirty) {
    return {
      eligible: false,
      skipReason: "Working tree has uncommitted changes. Commit or stash before pulling.",
    };
  }

  if (overview.remoteName === null) {
    return { eligible: false, skipReason: "No remote configured for this repository." };
  }
  const remoteBranch = resolvePushRemoteBranch(overview);
  if (overview.upstream === null || remoteBranch === null) {
    return { eligible: false, skipReason: "No remote upstream configured." };
  }

  if (action === "pull") {
    return {
      eligible: true,
      request: {
        _tag: "pull",
        cwd: row.cwd,
        projectId: row.projectId,
        remote: overview.remoteName,
        expectedBranch: overview.branch,
        expectedUpstream: overview.upstream,
        expectedRemoteBranch: remoteBranch,
        requireClean: true,
      },
    };
  }

  return {
    eligible: true,
    request: {
      _tag: "push",
      cwd: row.cwd,
      projectId: row.projectId,
      remote: overview.remoteName,
      localBranch: overview.branch,
      remoteBranch,
      expectedBranch: overview.branch,
      expectedUpstream: overview.upstream,
      expectedRemoteBranch: remoteBranch,
    },
  };
}

export interface RunBatchGitSyncOptions {
  readonly rows: ReadonlyArray<BatchGitSyncRowInput>;
  readonly action: BatchGitSyncAction;
  readonly maxConcurrent?: number | undefined;
  readonly signInGate: BatchSignInGate;
  readonly signal?: AbortSignal | undefined;
  readonly executeOperation: (
    request: GitManagerOperationRequest,
    signal?: AbortSignal,
  ) => Promise<BatchOperationResult>;
  readonly requestSignIn: (
    context: BatchSignInOfferContext,
    signal?: AbortSignal,
  ) => Promise<BatchSignInResolution>;
  readonly onRowUpdate?: ((outcome: BatchGitSyncRowOutcome) => void) | undefined;
}

/**
 * Executes batch Fetch, Pull, or Push over ticked rows only with bounded concurrency (default 4)
 * and a strict single-slot row-bound sign-in mutex.
 */
export async function runBatchGitSync({
  rows,
  action,
  maxConcurrent = 4,
  signInGate,
  signal,
  executeOperation,
  requestSignIn,
  onRowUpdate,
}: RunBatchGitSyncOptions): Promise<Array<BatchGitSyncRowOutcome>> {
  const checkedRows = rows.filter((row) => row.checked);
  if (checkedRows.length === 0) return [];

  const outcomes = Array.from<BatchGitSyncRowOutcome>({ length: checkedRows.length });
  const eligibleWork: Array<{
    readonly index: number;
    readonly row: BatchGitSyncRowInput;
    readonly request: GitManagerOperationRequest;
  }> = [];

  const emit = (index: number, outcome: BatchGitSyncRowOutcome) => {
    outcomes[index] = outcome;
    onRowUpdate?.(outcome);
  };

  for (let index = 0; index < checkedRows.length; index += 1) {
    const row = checkedRows[index]!;
    const evaluation = evaluateBatchSyncRow(row, action);
    if (!evaluation.eligible) {
      emit(index, {
        projectId: row.projectId,
        projectName: row.projectName,
        status: "skipped",
        message: evaluation.skipReason,
      });
    } else {
      emit(index, {
        projectId: row.projectId,
        projectName: row.projectName,
        status: "queued",
        message: "Queued.",
      });
      eligibleWork.push({ index, row, request: evaluation.request });
    }
  }

  if (eligibleWork.length === 0) {
    return outcomes;
  }

  const workerCount = Math.min(clampConcurrency(maxConcurrent), eligibleWork.length);
  let nextWorkIndex = 0;

  const runRow = async (work: (typeof eligibleWork)[number]) => {
    const { index, row, request } = work;
    if (signal?.aborted) {
      emit(index, {
        projectId: row.projectId,
        projectName: row.projectName,
        status: "cancelled",
        message: "Cancelled before starting.",
      });
      return;
    }

    emit(index, {
      projectId: row.projectId,
      projectName: row.projectName,
      status: "running",
      message: `Running ${action}...`,
    });

    let result: BatchOperationResult;
    try {
      result = await executeOperation(request, signal);
    } catch (error) {
      if (signal?.aborted) {
        emit(index, {
          projectId: row.projectId,
          projectName: row.projectName,
          status: "cancelled",
          message: "Cancelled.",
        });
        return;
      }
      emit(index, {
        projectId: row.projectId,
        projectName: row.projectName,
        status: "failed",
        message:
          error instanceof Error && error.message !== "" ? error.message : "Operation failed.",
      });
      return;
    }

    if (signal?.aborted) {
      emit(index, {
        projectId: row.projectId,
        projectName: row.projectName,
        status: "cancelled",
        message: "Cancelled.",
      });
      return;
    }

    if (result.ok) {
      emit(index, {
        projectId: row.projectId,
        projectName: row.projectName,
        status: "succeeded",
        message: result.message,
      });
      return;
    }

    if (result.signIn === undefined) {
      emit(index, {
        projectId: row.projectId,
        projectName: row.projectName,
        status: "failed",
        message: result.message,
      });
      return;
    }

    const offer = result.signIn;
    emit(index, {
      projectId: row.projectId,
      projectName: row.projectName,
      status: "waiting-sign-in",
      message: `Waiting to sign in for ${row.projectName}.`,
    });

    let resolution: BatchSignInResolution;
    try {
      resolution = await signInGate.runSerialized(
        row.projectId,
        () =>
          requestSignIn(
            {
              projectId: row.projectId,
              projectName: row.projectName,
              cwd: row.cwd,
              offer,
            },
            signal,
          ),
        signal,
      );
    } catch {
      emit(index, {
        projectId: row.projectId,
        projectName: row.projectName,
        status: "cancelled",
        message: "Sign-in cancelled.",
      });
      return;
    }

    if (signal?.aborted || resolution.outcome === "cancelled") {
      emit(index, {
        projectId: row.projectId,
        projectName: row.projectName,
        status: "cancelled",
        message: resolution.outcome === "cancelled" ? resolution.message : "Sign-in cancelled.",
      });
      return;
    }

    if (resolution.outcome !== "signed-in") {
      emit(index, {
        projectId: row.projectId,
        projectName: row.projectName,
        status: "failed",
        message: resolution.message,
      });
      return;
    }

    emit(index, {
      projectId: row.projectId,
      projectName: row.projectName,
      status: "running",
      message: `Resuming ${action}...`,
    });

    try {
      const resumed = await executeOperation(offer.resume, signal);
      if (signal?.aborted) {
        emit(index, {
          projectId: row.projectId,
          projectName: row.projectName,
          status: "cancelled",
          message: "Cancelled.",
        });
        return;
      }
      if (resumed.ok) {
        emit(index, {
          projectId: row.projectId,
          projectName: row.projectName,
          status: "succeeded",
          message: resumed.message,
        });
        return;
      }
      emit(index, {
        projectId: row.projectId,
        projectName: row.projectName,
        status: "failed",
        message: resumed.signIn !== undefined ? SIGN_IN_REPEATED_MESSAGE : resumed.message,
      });
    } catch (error) {
      emit(index, {
        projectId: row.projectId,
        projectName: row.projectName,
        status: signal?.aborted ? "cancelled" : "failed",
        message: signal?.aborted
          ? "Cancelled."
          : error instanceof Error && error.message !== ""
            ? error.message
            : "Operation failed after sign-in.",
      });
    }
  };

  const worker = async () => {
    while (nextWorkIndex < eligibleWork.length) {
      const work = eligibleWork[nextWorkIndex]!;
      nextWorkIndex += 1;
      await runRow(work);
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return outcomes;
}
