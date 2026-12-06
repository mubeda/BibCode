import type { EnvironmentProject } from "@bibcode/client-runtime/state/shell";
import type {
  EnvironmentId,
  GitManagerOperationEvent,
  GitManagerOperationRequest,
  GitManagerProjectOverview,
  GitManagerProjectOverviewHealth,
  GitManagerRefsSnapshot,
  ProjectId,
  ScopedProjectRef,
} from "@bibcode/contracts";
import { RegistryContext } from "@effect/atom-react";
import {
  CLIPBOARD_COPY_FAILED_DESCRIPTION,
  writeTextToClipboard,
} from "~/hooks/useCopyToClipboard";
import { toastManager } from "~/components/ui/toast";
import * as Cause from "effect/Cause";
import type { AtomRegistry } from "effect/reactivity";
import {
  AlertTriangleIcon,
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowUpIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  CopyIcon,
  ExternalLinkIcon,
  FolderGit2Icon,
  GitBranchIcon,
  GitPullRequestIcon,
  Loader2Icon,
  MoreHorizontalIcon,
  RefreshCwIcon,
  TagIcon,
  XIcon,
} from "lucide-react";
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { useProjects } from "../../../state/entities";
import {
  readGitManagerProjectOverview,
  readGitManagerRefs,
  runGitManagerOperation,
  runGitSignIn,
  type GitSignInHandle,
} from "../../../state/gitManager";
import { GitSignInPrompt } from "../../gitSignIn/GitSignInPrompt";
import {
  SIGN_IN_CANCELLED_MESSAGE,
  SIGN_IN_DECLINED_MESSAGE,
} from "../../gitSignIn/gitSignIn.logic";
import { Button } from "../../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../../ui/menu";
import { GitManagerSwitchWithChangesDialog } from "../dialogs/GitManagerSwitchWithChangesDialog";
import {
  type BatchGitSyncAction,
  type BatchGitSyncRowInput,
  type BatchGitSyncRowOutcome,
  type BatchOperationResult,
  type BatchSignInOfferContext,
  type BatchSignInResolution,
  createBoundedReadScheduler,
  getEnvironmentBatchSignInGate,
  MAX_OVERVIEW_CONCURRENCY,
  runBatchGitSync,
} from "./gitManagerBatchRunner";

type OverviewFilterId = "all" | "attention" | "changes" | "pull" | "push";

interface RowOverviewState {
  readonly status: "idle" | "loading" | "loaded" | "error";
  readonly data: GitManagerProjectOverview | null;
  readonly error: string | null;
  readonly isRefreshing: boolean;
}

interface RowBranchDropdownState {
  readonly projectId: ProjectId;
  readonly loading: boolean;
  readonly refs: GitManagerRefsSnapshot | null;
  readonly error: string | null;
}

interface PendingRowBranchSwitch {
  readonly projectId: ProjectId;
  readonly projectName: string;
  readonly cwd: string;
  readonly branchName: string;
  readonly errorMessage: string | null;
}

interface ActiveBatchSignIn {
  readonly context: BatchSignInOfferContext;
  readonly phase: "approval" | "waiting";
}

interface ActiveSignInAttempt {
  readonly context: BatchSignInOfferContext;
  readonly resolve: (resolution: BatchSignInResolution) => void;
  handle: GitSignInHandle | null;
  pendingCancelOutcome: BatchSignInResolution | null;
  cancelRequested: boolean;
  settled: boolean;
}

function effectiveRowHealth(
  state: RowOverviewState | undefined,
): GitManagerProjectOverviewHealth | null {
  if (state === undefined) return null;
  if (state.status === "error" || state.error !== null) return "needs-fixing";
  return state.data?.health ?? null;
}

function beginRowRefreshState(existing: RowOverviewState | undefined): RowOverviewState {
  if (existing === undefined || existing.status === "idle") {
    return { status: "loading", data: null, error: null, isRefreshing: true };
  }
  return {
    status: existing.status,
    data: existing.data,
    error: existing.error,
    isRefreshing: true,
  };
}

export interface GitManagerRepoOverviewViewProps {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  readonly repoOverviewDisabledReason: string | null;
  readonly branchSyncDisabledReason: string | null;
  readonly stashMergeDisabledReason: string | null;
  readonly onClose: () => void;
  readonly onOpenProject: (projectRef: ScopedProjectRef) => void;
  readonly onOpenPullRequests: () => void;
}

function errorMessageFromCause(cause: Cause.Cause<unknown>, fallback: string): string {
  const squashed = Cause.squash(cause);
  return squashed instanceof Error && squashed.message.trim().length > 0
    ? squashed.message
    : fallback;
}

function healthLabel(overview: GitManagerProjectOverview): string {
  if (!overview.isRepo) return "Not a Git repo";
  if (overview.health === "needs-fixing") {
    if (overview.hasConflicts) return "Conflicts";
    if (overview.inProgressKind !== null) return `In-progress ${overview.inProgressKind}`;
    return "Needs fixing";
  }
  if (overview.health === "something-to-do") {
    if (overview.detached) return "Detached HEAD";
    if (overview.isDirty) {
      return `${overview.changedCount} ${overview.changedCount === 1 ? "change" : "changes"}`;
    }
    return "Pending sync";
  }
  return "Clean";
}

function healthDotClass(overview: GitManagerProjectOverview): string {
  switch (overview.health) {
    case "needs-fixing":
      return "bg-destructive";
    case "something-to-do":
      return "bg-warning";
    case "clean":
      return "bg-success";
  }
}

function readSingleOverview(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  projectId: ProjectId,
  signal?: AbortSignal,
): Promise<GitManagerProjectOverview> {
  if (signal?.aborted) {
    return Promise.reject(new Error("Overview read cancelled."));
  }
  const handle = readGitManagerProjectOverview(registry, {
    environmentId,
    input: { projectId },
  });
  const onAbort = () => {
    handle.cancel();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const waitForServerRelease = () => (handle.settled ?? Promise.resolve()).catch(() => undefined);
  return handle.result.then(
    async (result) => {
      await waitForServerRelease();
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) {
        throw new Error("Overview read cancelled.");
      }
      if (result._tag === "Success") {
        return result.value;
      }
      throw new Error(
        errorMessageFromCause(result.cause, "Could not inspect repository overview."),
      );
    },
    async (error: unknown) => {
      await waitForServerRelease();
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) {
        throw new Error("Overview read cancelled.");
      }
      throw error instanceof Error ? error : new Error("Could not inspect repository overview.");
    },
  );
}

function executeSingleOperation(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  request: GitManagerOperationRequest,
  signal?: AbortSignal,
): Promise<BatchOperationResult> {
  if (signal?.aborted) {
    return Promise.resolve({ ok: false, code: "cancelled", message: "Cancelled." });
  }
  let terminalEvent: GitManagerOperationEvent | null = null;
  const handle = runGitManagerOperation(registry, { environmentId, input: request }, (event) => {
    if (event._tag === "finished" || event._tag === "failed") {
      terminalEvent = event;
    }
  });
  const onAbort = () => {
    handle.cancel();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  return handle.result.then((result) => {
    signal?.removeEventListener("abort", onAbort);
    const event = terminalEvent;
    if (event !== null) {
      if (event._tag === "finished") {
        return { ok: true, message: event.message };
      }
      if (event._tag === "failed") {
        return {
          ok: false,
          code: event.code,
          message: event.message,
          signIn: event.signIn,
        };
      }
    }
    if (result._tag === "Success") {
      return { ok: true, message: "Completed." };
    }
    if (Cause.hasInterruptsOnly(result.cause)) {
      return { ok: false, code: "cancelled", message: "Cancelled." };
    }
    return {
      ok: false,
      code: "operation-failed",
      message: errorMessageFromCause(result.cause, "Git operation failed."),
    };
  });
}

export const GitManagerRepoOverviewView = memo(function GitManagerRepoOverviewView({
  environmentId,
  connected,
  repoOverviewDisabledReason,
  branchSyncDisabledReason,
  stashMergeDisabledReason,
  onClose,
  onOpenProject,
  onOpenPullRequests,
}: GitManagerRepoOverviewViewProps) {
  const registry = useContext(RegistryContext);
  const allProjects = useProjects();
  const currentEnvProjects = useMemo(
    () => allProjects.filter((project) => project.environmentId === environmentId),
    [allProjects, environmentId],
  );
  const projectsRef = useRef<ReadonlyArray<EnvironmentProject>>(currentEnvProjects);
  useLayoutEffect(() => {
    projectsRef.current = currentEnvProjects;
  }, [currentEnvProjects]);
  const projectIdsKey = useMemo(
    () => currentEnvProjects.map((project) => project.id).join("\0"),
    [currentEnvProjects],
  );

  const [rowStates, setRowStates] = useState<Record<string, RowOverviewState>>({});
  const [refreshing, setRefreshing] = useState(false);
  const [activeFilter, setActiveFilter] = useState<OverviewFilterId>("all");
  const [checkedIds, setCheckedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [batchRunning, setBatchRunning] = useState<BatchGitSyncAction | null>(null);
  const [batchOutcomes, setBatchOutcomes] = useState<Record<string, BatchGitSyncRowOutcome>>({});
  const [batchAnnouncement, setBatchAnnouncement] = useState<string | null>(null);
  const [branchDropdown, setBranchDropdown] = useState<RowBranchDropdownState | null>(null);
  const [pendingSwitch, setPendingSwitch] = useState<PendingRowBranchSwitch | null>(null);
  const [switchBusy, setSwitchBusy] = useState(false);
  const [activeSignIn, setActiveSignIn] = useState<ActiveBatchSignIn | null>(null);

  const mountedRef = useRef(true);
  const readSchedulerRef = useRef(createBoundedReadScheduler(MAX_OVERVIEW_CONCURRENCY));
  const nextReadGenRef = useRef(0);
  const rowGenerationRef = useRef(new Map<string, number>());
  const envGenerationRef = useRef(0);
  const refreshAllTokenRef = useRef(0);
  const rowAbortRefs = useRef(new Map<string, AbortController>());
  const batchAbortRef = useRef<AbortController | null>(null);
  const refsCancelRef = useRef<(() => void) | null>(null);
  const activeSignInAttemptRef = useRef<ActiveSignInAttempt | null>(null);

  const abortAllOverviewReads = useCallback(() => {
    envGenerationRef.current += 1;
    refreshAllTokenRef.current += 1;
    for (const controller of rowAbortRefs.current.values()) {
      controller.abort();
    }
    rowAbortRefs.current.clear();
    if (mountedRef.current) {
      setRefreshing(false);
      setRowStates((previous) => {
        let changed = false;
        const next: Record<string, RowOverviewState> = {};
        for (const [projectId, state] of Object.entries(previous)) {
          if (state.isRefreshing) {
            changed = true;
            next[projectId] = { ...state, isRefreshing: false };
          } else {
            next[projectId] = state;
          }
        }
        return changed ? next : previous;
      });
    }
  }, []);

  const settleSignInAttempt = useCallback(
    (attempt: ActiveSignInAttempt, resolution: BatchSignInResolution) => {
      if (attempt.settled) return;
      attempt.settled = true;
      if (activeSignInAttemptRef.current === attempt) {
        activeSignInAttemptRef.current = null;
      }
      if (mountedRef.current) {
        setActiveSignIn((current) => (current?.context === attempt.context ? null : current));
      }
      attempt.resolve(resolution);
    },
    [],
  );

  const cancelSignInAttempt = useCallback(
    (attempt: ActiveSignInAttempt, outcome: "cancelled" | "declined", message: string) => {
      if (attempt.settled) return;
      if (mountedRef.current) {
        setActiveSignIn((current) => (current?.context === attempt.context ? null : current));
      }
      if (attempt.handle === null) {
        settleSignInAttempt(attempt, { outcome, message });
        return;
      }
      // Keep the environment-scoped sign-in gate held until the server cancel RPC settles.
      attempt.pendingCancelOutcome = { outcome, message };
      if (!attempt.cancelRequested) {
        attempt.cancelRequested = true;
        attempt.handle.cancel();
      }
    },
    [settleSignInAttempt],
  );

  const cancelActiveSignIn = useCallback(
    (message: string) => {
      const current = activeSignInAttemptRef.current;
      if (current !== null) {
        cancelSignInAttempt(current, "cancelled", message);
      }
    },
    [cancelSignInAttempt],
  );

  const runOverviewBatch = useCallback(
    (
      projectsToLoad: ReadonlyArray<EnvironmentProject>,
      markLoadingImmediately: boolean,
      trackHeaderRefresh = false,
    ): Promise<void> => {
      if (repoOverviewDisabledReason !== null || !connected) return Promise.resolve();
      const capturedEnvGen = envGenerationRef.current;
      const refreshToken = trackHeaderRefresh ? (refreshAllTokenRef.current += 1) : null;

      if (trackHeaderRefresh) {
        setRefreshing(true);
      }
      if (markLoadingImmediately) {
        setRowStates((previous) => {
          const next: Record<string, RowOverviewState> = { ...previous };
          for (const project of projectsToLoad) {
            next[project.id] = beginRowRefreshState(previous[project.id]);
          }
          return next;
        });
      }

      const tasks = projectsToLoad.map((project) => {
        // Supersede ONLY this row's in-flight read; unrelated sibling rows stay untouched.
        rowAbortRefs.current.get(project.id)?.abort();
        const controller = new AbortController();
        rowAbortRefs.current.set(project.id, controller);
        const generation = (nextReadGenRef.current += 1);
        rowGenerationRef.current.set(project.id, generation);
        return readSchedulerRef.current
          .schedule(
            (signal) => readSingleOverview(registry, environmentId, project.id, signal),
            controller.signal,
          )
          .then(
            (data) => {
              if (
                controller.signal.aborted ||
                !mountedRef.current ||
                envGenerationRef.current !== capturedEnvGen ||
                rowGenerationRef.current.get(project.id) !== generation
              ) {
                return;
              }
              setRowStates((previous) => ({
                ...previous,
                [project.id]: { status: "loaded", data, error: null, isRefreshing: false },
              }));
            },
            (reason: unknown) => {
              if (
                controller.signal.aborted ||
                !mountedRef.current ||
                envGenerationRef.current !== capturedEnvGen ||
                rowGenerationRef.current.get(project.id) !== generation
              ) {
                return;
              }
              setRowStates((previous) => ({
                ...previous,
                [project.id]: {
                  status: "error",
                  data: previous[project.id]?.data ?? null,
                  error:
                    reason instanceof Error
                      ? reason.message
                      : "Could not inspect repository overview.",
                  isRefreshing: false,
                },
              }));
            },
          )
          .finally(() => {
            if (rowAbortRefs.current.get(project.id) === controller) {
              rowAbortRefs.current.delete(project.id);
            }
          });
      });

      return Promise.all(tasks)
        .then(() => undefined)
        .finally(() => {
          if (
            refreshToken !== null &&
            refreshAllTokenRef.current === refreshToken &&
            mountedRef.current
          ) {
            setRefreshing(false);
          }
        });
    },
    [connected, environmentId, registry, repoOverviewDisabledReason],
  );

  // On-demand load on opening Repo Overview (or project roster change while open). Zero polling!
  useEffect(() => {
    if (repoOverviewDisabledReason !== null || !connected) {
      abortAllOverviewReads();
      batchAbortRef.current?.abort();
      batchAbortRef.current = null;
      refsCancelRef.current?.();
      refsCancelRef.current = null;
      cancelActiveSignIn(SIGN_IN_CANCELLED_MESSAGE);
      return;
    }
    if (projectIdsKey.length === 0) return;
    void runOverviewBatch(projectsRef.current, false);
    return () => {
      abortAllOverviewReads();
    };
  }, [
    abortAllOverviewReads,
    cancelActiveSignIn,
    connected,
    projectIdsKey,
    repoOverviewDisabledReason,
    runOverviewBatch,
  ]);

  // Cancel everything cleanly when Repo Overview closes/unmounts.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortAllOverviewReads();
      batchAbortRef.current?.abort();
      batchAbortRef.current = null;
      refsCancelRef.current?.();
      refsCancelRef.current = null;
      cancelActiveSignIn(SIGN_IN_CANCELLED_MESSAGE);
    };
  }, [abortAllOverviewReads, cancelActiveSignIn]);

  const handleRefreshAll = useCallback(() => {
    void runOverviewBatch(projectsRef.current, true, true);
  }, [runOverviewBatch]);

  const handleRefreshSingleProject = useCallback(
    (project: EnvironmentProject) => {
      void runOverviewBatch([project], true, false);
    },
    [runOverviewBatch],
  );

  const requestBatchSignIn = useCallback(
    (context: BatchSignInOfferContext, signal?: AbortSignal): Promise<BatchSignInResolution> => {
      if (signal?.aborted) {
        return Promise.resolve({ outcome: "cancelled", message: SIGN_IN_CANCELLED_MESSAGE });
      }
      return new Promise<BatchSignInResolution>((resolve) => {
        const onAbort = () => {
          cancelSignInAttempt(attempt, "cancelled", SIGN_IN_CANCELLED_MESSAGE);
        };
        const finish = (resolution: BatchSignInResolution) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(resolution);
        };
        const attempt: ActiveSignInAttempt = {
          context,
          resolve: finish,
          handle: null,
          pendingCancelOutcome: null,
          cancelRequested: false,
          settled: false,
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        activeSignInAttemptRef.current = attempt;
        if (mountedRef.current) {
          setActiveSignIn({ context, phase: "approval" });
        }
      });
    },
    [cancelSignInAttempt],
  );

  const handleApproveSignIn = useCallback(() => {
    const attempt = activeSignInAttemptRef.current;
    if (attempt === null || attempt.settled || attempt.handle !== null) return;
    if (mountedRef.current) {
      setActiveSignIn((current) =>
        current !== null && current.context === attempt.context
          ? { ...current, phase: "waiting" }
          : current,
      );
    }
    const handle = runGitSignIn(registry, {
      environmentId,
      input: {
        projectId: attempt.context.projectId,
        cwd: attempt.context.cwd,
        remote: attempt.context.offer.remote,
        direction: attempt.context.offer.direction,
        destination: attempt.context.offer.destination,
      },
    });
    attempt.handle = handle;
    const waitForServerRelease = () => (handle.settled ?? Promise.resolve()).catch(() => undefined);
    void handle.result.then(
      async (result) => {
        await waitForServerRelease();
        if (attempt.pendingCancelOutcome !== null) {
          settleSignInAttempt(attempt, attempt.pendingCancelOutcome);
          return;
        }
        if (result._tag === "Success") {
          if (result.value.outcome === "signedIn") {
            settleSignInAttempt(attempt, { outcome: "signed-in" });
            return;
          }
          if (result.value.outcome === "cancelled") {
            settleSignInAttempt(attempt, {
              outcome: "cancelled",
              message: result.value.message,
            });
            return;
          }
          settleSignInAttempt(attempt, { outcome: "failed", message: result.value.message });
          return;
        }
        if (Cause.hasInterruptsOnly(result.cause)) {
          settleSignInAttempt(attempt, {
            outcome: "cancelled",
            message: SIGN_IN_CANCELLED_MESSAGE,
          });
          return;
        }
        settleSignInAttempt(attempt, {
          outcome: "failed",
          message: errorMessageFromCause(result.cause, "Sign-in failed."),
        });
      },
      async (error: unknown) => {
        await waitForServerRelease();
        if (attempt.pendingCancelOutcome !== null) {
          settleSignInAttempt(attempt, attempt.pendingCancelOutcome);
          return;
        }
        settleSignInAttempt(attempt, {
          outcome: "failed",
          message:
            error instanceof Error && error.message !== "" ? error.message : "Sign-in failed.",
        });
      },
    );
  }, [environmentId, registry, settleSignInAttempt]);

  const handleDeclineSignIn = useCallback(() => {
    const attempt = activeSignInAttemptRef.current;
    if (attempt === null) return;
    cancelSignInAttempt(attempt, "declined", SIGN_IN_DECLINED_MESSAGE);
  }, [cancelSignInAttempt]);

  const handleCancelSignIn = useCallback(() => {
    cancelActiveSignIn(SIGN_IN_CANCELLED_MESSAGE);
  }, [cancelActiveSignIn]);

  const stats = useMemo(() => {
    let needsFixing = 0;
    let somethingToDo = 0;
    let clean = 0;
    let withChanges = 0;
    let toPull = 0;
    let toPush = 0;
    for (const project of currentEnvProjects) {
      const state = rowStates[project.id];
      const health = effectiveRowHealth(state);
      if (health === "needs-fixing") needsFixing += 1;
      else if (health === "something-to-do") somethingToDo += 1;
      else if (health === "clean") clean += 1;
      const data = state?.data ?? null;
      if (data === null) continue;
      if (data.isDirty) withChanges += 1;
      if (data.behind > 0) toPull += 1;
      if (data.ahead > 0) toPush += 1;
    }
    return {
      total: currentEnvProjects.length,
      needsFixing,
      somethingToDo,
      clean,
      needAttention: needsFixing + somethingToDo,
      withChanges,
      toPull,
      toPush,
    };
  }, [currentEnvProjects, rowStates]);

  const filteredProjects = useMemo(() => {
    if (activeFilter === "all") return currentEnvProjects;
    return currentEnvProjects.filter((project) => {
      const state = rowStates[project.id];
      if (activeFilter === "attention") {
        const health = effectiveRowHealth(state);
        return health === "needs-fixing" || health === "something-to-do";
      }
      const data = state?.data ?? null;
      if (data === null) return false;
      switch (activeFilter) {
        case "changes":
          return data.isDirty;
        case "pull":
          return data.behind > 0;
        case "push":
          return data.ahead > 0;
      }
    });
  }, [activeFilter, currentEnvProjects, rowStates]);

  const selectedCount = useMemo(() => {
    let count = 0;
    for (const project of currentEnvProjects) {
      if (checkedIds.has(project.id)) count += 1;
    }
    return count;
  }, [checkedIds, currentEnvProjects]);

  const allVisibleChecked =
    filteredProjects.length > 0 && filteredProjects.every((project) => checkedIds.has(project.id));

  const toggleProjectChecked = useCallback((projectId: string) => {
    setCheckedIds((previous) => {
      const next = new Set(previous);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  }, []);

  const toggleAllVisibleChecked = useCallback(() => {
    setCheckedIds((previous) => {
      const next = new Set(previous);
      if (allVisibleChecked) {
        for (const project of filteredProjects) {
          next.delete(project.id);
        }
      } else {
        for (const project of filteredProjects) {
          next.add(project.id);
        }
      }
      return next;
    });
  }, [allVisibleChecked, filteredProjects]);

  const handleRunBatch = useCallback(
    (action: BatchGitSyncAction): void => {
      if (batchRunning !== null || branchSyncDisabledReason !== null || !connected) return;
      const rows: BatchGitSyncRowInput[] = currentEnvProjects.map((project) => {
        const state = rowStates[project.id];
        return {
          projectId: project.id,
          projectName: project.title,
          cwd: project.workspaceRoot,
          overview: state?.data ?? null,
          readError:
            state?.error ??
            (state?.status === "error" ? "Could not inspect repository overview." : null),
          checked: checkedIds.has(project.id),
        };
      });
      const tickedCount = rows.filter((row) => row.checked).length;
      if (tickedCount === 0) return;

      const controller = new AbortController();
      batchAbortRef.current = controller;
      setBatchRunning(action);
      setBatchAnnouncement(
        `Running batch ${action} on ${tickedCount} ${tickedCount === 1 ? "project" : "projects"}.`,
      );
      void runBatchGitSync({
        rows,
        action,
        maxConcurrent: MAX_OVERVIEW_CONCURRENCY,
        signInGate: getEnvironmentBatchSignInGate(environmentId),
        signal: controller.signal,
        executeOperation: (request, signal) =>
          executeSingleOperation(registry, environmentId, request, signal),
        requestSignIn: requestBatchSignIn,
        onRowUpdate: (outcome) => {
          setBatchOutcomes((previous) => ({ ...previous, [outcome.projectId]: outcome }));
        },
      })
        .then((outcomes) => {
          const succeeded = outcomes.filter((item) => item.status === "succeeded").length;
          const skipped = outcomes.filter((item) => item.status === "skipped").length;
          const failed = outcomes.filter((item) => item.status === "failed").length;
          const cancelled = outcomes.filter((item) => item.status === "cancelled").length;
          setBatchAnnouncement(
            `Batch ${action} finished: ${succeeded} succeeded, ${skipped} skipped, ${failed} failed${cancelled > 0 ? `, ${cancelled} cancelled` : ""}.`,
          );
          const refreshedProjects = currentEnvProjects.filter((project) =>
            outcomes.some(
              (outcome) => outcome.projectId === project.id && outcome.status === "succeeded",
            ),
          );
          if (refreshedProjects.length > 0 && !controller.signal.aborted) {
            void runOverviewBatch(refreshedProjects, true, false);
          }
        })
        .finally(() => {
          if (batchAbortRef.current === controller) {
            batchAbortRef.current = null;
          }
          setBatchRunning(null);
        });
    },
    [
      batchRunning,
      branchSyncDisabledReason,
      checkedIds,
      connected,
      currentEnvProjects,
      environmentId,
      registry,
      requestBatchSignIn,
      rowStates,
      runOverviewBatch,
    ],
  );

  const handleCancelBatch = useCallback(() => {
    batchAbortRef.current?.abort();
    cancelActiveSignIn(SIGN_IN_CANCELLED_MESSAGE);
    setBatchAnnouncement("Batch sync cancelled.");
  }, [cancelActiveSignIn]);

  const handleBranchDropdownOpenChange = useCallback(
    (project: EnvironmentProject, open: boolean) => {
      if (!open) {
        if (branchDropdown?.projectId === project.id) {
          refsCancelRef.current?.();
          refsCancelRef.current = null;
          setBranchDropdown(null);
        }
        return;
      }
      refsCancelRef.current?.();
      setBranchDropdown({
        projectId: project.id,
        loading: true,
        refs: null,
        error: null,
      });
      const handle = readGitManagerRefs(registry, {
        environmentId,
        input: { cwd: project.workspaceRoot },
      });
      refsCancelRef.current = handle.cancel;
      void handle.result.then((result) => {
        if (refsCancelRef.current !== handle.cancel) return;
        refsCancelRef.current = null;
        if (result._tag === "Success") {
          setBranchDropdown({
            projectId: project.id,
            loading: false,
            refs: result.value,
            error: null,
          });
          return;
        }
        setBranchDropdown({
          projectId: project.id,
          loading: false,
          refs: null,
          error: errorMessageFromCause(result.cause, "Could not load branches."),
        });
      });
    },
    [branchDropdown?.projectId, environmentId, registry],
  );

  const executeRowBranchCheckout = useCallback(
    (
      project: EnvironmentProject,
      branchName: string,
      strategy: "stash" | "bring" | null,
    ): Promise<string | null> => {
      setSwitchBusy(true);
      return executeSingleOperation(registry, environmentId, {
        _tag: "branch-checkout",
        cwd: project.workspaceRoot,
        projectId: project.id,
        name: branchName,
        strategy,
      })
        .then((result) => {
          if (!result.ok) {
            return result.message;
          }
          setBranchDropdown(null);
          setPendingSwitch(null);
          handleRefreshSingleProject(project);
          return null;
        })
        .finally(() => {
          setSwitchBusy(false);
        });
    },
    [environmentId, handleRefreshSingleProject, registry],
  );

  const handleSelectRowBranch = useCallback(
    (project: EnvironmentProject, branchName: string) => {
      const overview = rowStates[project.id]?.data ?? null;
      const isDirty = overview?.isDirty === true || branchDropdown?.refs?.isDirty === true;
      if (isDirty) {
        setBranchDropdown(null);
        setPendingSwitch({
          projectId: project.id,
          projectName: project.title,
          cwd: project.workspaceRoot,
          branchName,
          errorMessage: null,
        });
        return;
      }
      void executeRowBranchCheckout(project, branchName, null).then((errorMessage) => {
        if (errorMessage !== null) {
          setBatchOutcomes((previous) => ({
            ...previous,
            [project.id]: {
              projectId: project.id,
              projectName: project.title,
              status: "failed",
              message: errorMessage,
            },
          }));
        }
      });
    },
    [branchDropdown?.refs?.isDirty, executeRowBranchCheckout, rowStates],
  );

  const handleResolveDirtySwitch = useCallback(
    async ({ strategy }: { readonly strategy: "stash" | "bring" }) => {
      if (pendingSwitch === null) return;
      const targetProject = currentEnvProjects.find(
        (candidate) => candidate.id === pendingSwitch.projectId,
      );
      if (targetProject === undefined) return;
      const errorMessage = await executeRowBranchCheckout(
        targetProject,
        pendingSwitch.branchName,
        strategy,
      );
      if (errorMessage !== null) {
        setPendingSwitch((previous) => (previous === null ? null : { ...previous, errorMessage }));
      }
    },
    [currentEnvProjects, executeRowBranchCheckout, pendingSwitch],
  );

  const handleCopyPath = useCallback((workspaceRoot: string) => {
    void writeTextToClipboard(workspaceRoot, "workspace path").catch(() => {
      toastManager.add({
        type: "error",
        title: "Couldn't copy path",
        description: CLIPBOARD_COPY_FAILED_DESCRIPTION,
      });
    });
  }, []);

  if (repoOverviewDisabledReason !== null) {
    return (
      <section
        aria-label="Repo Overview"
        className="flex min-h-0 flex-1 flex-col bg-background"
        data-testid="git-manager-repo-overview"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-panel-separator px-4 py-2">
          <div className="flex items-center gap-2">
            <Button size="xs" variant="ghost" onClick={onClose}>
              <ArrowLeftIcon aria-hidden="true" className="size-3.5" />
              <span>Back</span>
            </Button>
            <h2 className="text-sm font-medium text-foreground">Repo Overview</h2>
          </div>
          <Button
            data-testid="overview-pull-requests-link"
            size="xs"
            variant="outline"
            onClick={onOpenPullRequests}
          >
            <GitPullRequestIcon aria-hidden="true" className="size-3.5" />
            <span>Pull Requests</span>
          </Button>
        </div>
        <div className="flex flex-1 items-center justify-center p-6">
          <div className="max-w-md rounded-xl border border-border bg-card px-5 py-4 text-center">
            <FolderGit2Icon
              aria-hidden="true"
              className="mx-auto mb-2 size-5 text-muted-foreground"
            />
            <p className="text-sm font-medium text-foreground">{repoOverviewDisabledReason}</p>
            <p className="mt-1 text-xs text-foreground">
              Upgrade this environment&apos;s BiBCode server to inspect and batch-sync repositories
              in Repo Overview.
            </p>
          </div>
        </div>
      </section>
    );
  }

  const healthDenominator = Math.max(1, stats.needsFixing + stats.somethingToDo + stats.clean);
  const needsFixingPct = Math.round((stats.needsFixing / healthDenominator) * 100);
  const somethingToDoPct = Math.round((stats.somethingToDo / healthDenominator) * 100);
  const cleanPct = Math.max(0, 100 - needsFixingPct - somethingToDoPct);
  const batchDisabledReason =
    branchSyncDisabledReason ??
    (!connected
      ? "Connect to this environment to sync repositories."
      : selectedCount === 0
        ? "Select one or more projects to run batch sync."
        : batchRunning !== null
          ? "A batch sync is already running."
          : null);

  const statTiles: ReadonlyArray<{
    readonly id: OverviewFilterId;
    readonly label: string;
    readonly count: number;
  }> = [
    { id: "all", label: "projects", count: stats.total },
    { id: "attention", label: "need attention", count: stats.needAttention },
    { id: "changes", label: "with changes", count: stats.withChanges },
    { id: "pull", label: "to pull", count: stats.toPull },
    { id: "push", label: "to push", count: stats.toPush },
  ];

  return (
    <section
      aria-label="Repo Overview"
      className="flex min-h-0 flex-1 flex-col bg-background"
      data-testid="git-manager-repo-overview"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-panel-separator px-4 py-2">
        <div className="flex items-center gap-2">
          <Button size="xs" variant="ghost" onClick={onClose}>
            <ArrowLeftIcon aria-hidden="true" className="size-3.5" />
            <span>Back</span>
          </Button>
          <h2 className="text-sm font-medium text-foreground">Repo Overview</h2>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            data-testid="overview-pull-requests-link"
            size="xs"
            variant="outline"
            onClick={onOpenPullRequests}
          >
            <GitPullRequestIcon aria-hidden="true" className="size-3.5" />
            <span>Pull Requests</span>
          </Button>
          <Button
            aria-label="Refresh overview"
            disabled={refreshing || !connected}
            size="xs"
            variant="outline"
            onClick={handleRefreshAll}
          >
            <RefreshCwIcon
              aria-hidden="true"
              className={refreshing ? "size-3.5 animate-spin" : "size-3.5"}
            />
            <span>Refresh</span>
          </Button>
        </div>
      </div>

      <div className="space-y-3 border-b border-border px-4 py-3">
        <div
          className="grid grid-cols-2 gap-2 sm:grid-cols-5"
          role="group"
          aria-label="Filter repositories"
        >
          {statTiles.map((tile) => {
            const pressed = activeFilter === tile.id;
            return (
              <button
                key={tile.id}
                aria-pressed={pressed}
                className={
                  pressed
                    ? "flex flex-col items-start rounded-lg border border-primary bg-accent px-3 py-2 text-left text-foreground ring-1 ring-primary transition-colors"
                    : "flex flex-col items-start rounded-lg border border-border bg-card px-3 py-2 text-left text-foreground transition-colors hover:bg-muted"
                }
                data-testid={`overview-tile-${tile.id}`}
                type="button"
                onClick={() =>
                  setActiveFilter((current) =>
                    current === tile.id && tile.id !== "all" ? "all" : tile.id,
                  )
                }
              >
                <span className="font-mono text-base font-semibold leading-tight text-foreground">
                  {tile.count}
                </span>
                <span className="text-xs text-foreground">{tile.label}</span>
              </button>
            );
          })}
        </div>

        <div className="space-y-1.5" data-testid="overview-health-bar">
          <div
            aria-label={`Repository health: ${stats.needsFixing} needs fixing, ${stats.somethingToDo} something to do, ${stats.clean} clean`}
            className="flex h-2 w-full overflow-hidden rounded-full bg-muted"
            role="img"
          >
            {stats.needsFixing > 0 ? (
              <div
                className="h-full bg-destructive"
                data-testid="overview-health-needs-fixing"
                style={{ width: `${needsFixingPct}%` }}
              />
            ) : null}
            {stats.somethingToDo > 0 ? (
              <div
                className="h-full bg-warning"
                data-testid="overview-health-something-to-do"
                style={{ width: `${somethingToDoPct}%` }}
              />
            ) : null}
            {stats.clean > 0 ? (
              <div
                className="h-full bg-success"
                data-testid="overview-health-clean"
                style={{ width: `${cleanPct}%` }}
              />
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-4 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <span aria-hidden="true" className="size-2 rounded-full bg-destructive" />
              <span>Needs fixing: {stats.needsFixing}</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span aria-hidden="true" className="size-2 rounded-full bg-warning" />
              <span>Something to do: {stats.somethingToDo}</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span aria-hidden="true" className="size-2 rounded-full bg-success" />
              <span>Clean: {stats.clean}</span>
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-foreground">
            <input
              aria-label="Select all visible projects for batch sync"
              checked={allVisibleChecked}
              className="size-3.5 rounded border-border accent-primary"
              type="checkbox"
              onChange={toggleAllVisibleChecked}
            />
            <span>
              {selectedCount > 0 ? `${selectedCount} selected` : "Select projects to sync"}
            </span>
          </label>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              data-testid="overview-batch-fetch"
              disabled={batchDisabledReason !== null}
              size="xs"
              title={batchDisabledReason ?? "Fetch selected repositories"}
              variant="outline"
              onClick={() => void handleRunBatch("fetch")}
            >
              <RefreshCwIcon aria-hidden="true" className="size-3.5" />
              <span>Fetch</span>
            </Button>
            <Button
              data-testid="overview-batch-pull"
              disabled={batchDisabledReason !== null}
              size="xs"
              title={batchDisabledReason ?? "Pull selected repositories"}
              variant="outline"
              onClick={() => void handleRunBatch("pull")}
            >
              <ArrowDownIcon aria-hidden="true" className="size-3.5" />
              <span>Pull</span>
            </Button>
            <Button
              data-testid="overview-batch-push"
              disabled={batchDisabledReason !== null}
              size="xs"
              title={batchDisabledReason ?? "Push selected repositories"}
              variant="outline"
              onClick={() => void handleRunBatch("push")}
            >
              <ArrowUpIcon aria-hidden="true" className="size-3.5" />
              <span>Push</span>
            </Button>
            {batchRunning === null ? null : (
              <Button
                className="border-destructive-foreground bg-destructive-foreground text-background [:hover,[data-pressed]]:bg-destructive-foreground/90 [:active,[data-pressed]]:bg-destructive-foreground/85"
                data-testid="overview-batch-cancel"
                size="xs"
                variant="destructive"
                onClick={handleCancelBatch}
              >
                <XIcon aria-hidden="true" className="size-3.5" />
                <span>Cancel</span>
              </Button>
            )}
          </div>
        </div>
      </div>

      {activeSignIn === null ? null : (
        <div
          className="border-b border-border bg-card px-4 py-2"
          data-testid="overview-batch-sign-in"
        >
          <p className="mb-1 text-xs font-medium text-foreground">
            Sign in required for {activeSignIn.context.projectName}
          </p>
          <GitSignInPrompt
            offer={activeSignIn.context.offer}
            phase={activeSignIn.phase}
            onCancel={handleCancelSignIn}
            onNotNow={handleDeclineSignIn}
            onSignIn={handleApproveSignIn}
          />
        </div>
      )}

      {batchAnnouncement === null ? null : (
        <p
          aria-live="polite"
          className="border-b border-border bg-muted/40 px-4 py-1.5 text-xs text-foreground"
          role="status"
        >
          {batchAnnouncement}
        </p>
      )}

      <div className="min-h-0 flex-1 overflow-auto p-4" data-text-surface>
        {filteredProjects.length === 0 ? (
          <div className="rounded-lg border border-border bg-card px-4 py-6 text-center text-xs text-foreground">
            {currentEnvProjects.length === 0
              ? "No projects in this environment yet."
              : "No projects match the active filter."}
          </div>
        ) : (
          <ul className="divide-y divide-border rounded-lg border border-border bg-card">
            {filteredProjects.map((project) => {
              const rowState = rowStates[project.id];
              const data = rowState?.data ?? null;
              const loading =
                connected &&
                repoOverviewDisabledReason === null &&
                (rowState === undefined || (rowState.status === "loading" && data === null));
              const outcome = batchOutcomes[project.id] ?? null;
              const dropdownOpen = branchDropdown?.projectId === project.id;
              const branchLabel =
                data === null
                  ? loading
                    ? "Loading..."
                    : "Unavailable"
                  : !data.isRepo
                    ? "Not a repo"
                    : data.detached
                      ? "Detached HEAD"
                      : (data.branch ?? "No commits yet");

              return (
                <li
                  key={project.id}
                  className="flex flex-col gap-2 px-3 py-2.5"
                  data-testid={`overview-row-${project.id}`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2.5">
                      <input
                        aria-label={`Select ${project.title} for batch sync`}
                        checked={checkedIds.has(project.id)}
                        className="size-3.5 shrink-0 rounded border-border accent-primary"
                        type="checkbox"
                        onChange={() => toggleProjectChecked(project.id)}
                      />
                      <span className="truncate text-[13px] font-medium text-foreground">
                        {project.title}
                      </span>

                      <Menu
                        modal={false}
                        open={dropdownOpen}
                        onOpenChange={(open) => handleBranchDropdownOpenChange(project, open)}
                      >
                        <MenuTrigger
                          disabled={
                            data === null ||
                            !data.isRepo ||
                            rowState?.status === "error" ||
                            branchSyncDisabledReason !== null ||
                            switchBusy
                          }
                          render={
                            <Button
                              aria-label={`Switch branch for ${project.title}`}
                              size="xs"
                              variant="outline"
                            >
                              <GitBranchIcon aria-hidden="true" className="size-3.5" />
                              <span className="max-w-36 truncate">{branchLabel}</span>
                              <ChevronDownIcon aria-hidden="true" className="size-3.5" />
                            </Button>
                          }
                        />
                        <MenuPopup align="start" className="w-60" side="bottom">
                          {branchDropdown?.projectId === project.id && branchDropdown.loading ? (
                            <div className="flex items-center gap-2 px-2 py-1.5 text-xs text-foreground">
                              <Loader2Icon aria-hidden="true" className="size-3.5 animate-spin" />
                              <span>Loading branches...</span>
                            </div>
                          ) : branchDropdown?.projectId === project.id &&
                            branchDropdown.error !== null ? (
                            <p className="px-2 py-1.5 text-xs text-destructive-foreground">
                              {branchDropdown.error}
                            </p>
                          ) : branchDropdown?.projectId === project.id &&
                            (branchDropdown.refs?.localBranches.length ?? 0) === 0 ? (
                            <p className="px-2 py-1.5 text-xs text-foreground">
                              No local branches found.
                            </p>
                          ) : (
                            (branchDropdown?.projectId === project.id
                              ? (branchDropdown.refs?.localBranches ?? [])
                              : []
                            ).map((branch) => (
                              <MenuItem
                                key={branch.name}
                                className="justify-between text-xs"
                                disabled={branch.current || switchBusy}
                                onClick={() => handleSelectRowBranch(project, branch.name)}
                              >
                                <span className="truncate">{branch.name}</span>
                                {branch.current ? (
                                  <span className="text-xs text-foreground">current</span>
                                ) : null}
                              </MenuItem>
                            ))
                          )}
                        </MenuPopup>
                      </Menu>

                      {rowState?.status === "error" ? (
                        <span
                          className="inline-flex items-center gap-1 rounded-md border border-border bg-muted px-2 py-0.5 text-xs text-foreground"
                          data-testid={`overview-row-error-${project.id}`}
                        >
                          <AlertTriangleIcon
                            aria-hidden="true"
                            className="size-3.5 text-destructive-foreground"
                          />
                          <span>Needs fixing</span>
                        </span>
                      ) : data !== null ? (
                        <span className="inline-flex items-center gap-1.5 rounded-md border border-border bg-muted px-2 py-0.5 text-xs text-foreground">
                          <span
                            aria-hidden="true"
                            className={`size-2 rounded-full ${healthDotClass(data)}`}
                          />
                          <span>{healthLabel(data)}</span>
                        </span>
                      ) : null}

                      {data !== null && data.behind > 0 ? (
                        <span className="inline-flex items-center gap-0.5 rounded-md border border-border bg-card px-1.5 py-0.5 font-mono text-xs text-foreground">
                          <ArrowDownIcon aria-hidden="true" className="size-3" />
                          <span>{data.behind}</span>
                        </span>
                      ) : null}
                      {data !== null && data.ahead > 0 ? (
                        <span className="inline-flex items-center gap-0.5 rounded-md border border-border bg-card px-1.5 py-0.5 font-mono text-xs text-foreground">
                          <ArrowUpIcon aria-hidden="true" className="size-3" />
                          <span>{data.ahead}</span>
                        </span>
                      ) : null}

                      {data?.latestTag !== null && data?.latestTag !== undefined ? (
                        <span className="inline-flex items-center gap-1 rounded-md border border-border bg-muted px-2 py-0.5 font-mono text-xs text-foreground">
                          <TagIcon aria-hidden="true" className="size-3 text-muted-foreground" />
                          <span>{data.latestTag}</span>
                        </span>
                      ) : null}
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        aria-label={`Open ${project.title} in Git Manager`}
                        size="xs"
                        variant="outline"
                        onClick={() =>
                          onOpenProject({
                            environmentId,
                            projectId: project.id,
                          } as ScopedProjectRef)
                        }
                      >
                        <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
                        <span>Open</span>
                      </Button>
                      <Menu>
                        <MenuTrigger
                          aria-label={`More actions for ${project.title}`}
                          className="inline-flex h-6 items-center justify-center rounded-md px-1.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                        >
                          <MoreHorizontalIcon aria-hidden="true" className="size-3.5" />
                          <span className="sr-only">More actions for {project.title}</span>
                        </MenuTrigger>
                        <MenuPopup align="end" side="bottom" className="min-w-44">
                          <MenuItem
                            onClick={() =>
                              onOpenProject({
                                environmentId,
                                projectId: project.id,
                              } as ScopedProjectRef)
                            }
                          >
                            <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
                            <span>Open in Git Manager</span>
                          </MenuItem>
                          <MenuItem onClick={() => handleRefreshSingleProject(project)}>
                            <RefreshCwIcon aria-hidden="true" className="size-3.5" />
                            <span>Refresh project</span>
                          </MenuItem>
                          <MenuItem onClick={() => handleCopyPath(project.workspaceRoot)}>
                            <CopyIcon aria-hidden="true" className="size-3.5" />
                            <span>Copy path</span>
                          </MenuItem>
                        </MenuPopup>
                      </Menu>
                    </div>
                  </div>

                  {rowState?.status === "error" && rowState.error !== null ? (
                    <div className="flex flex-wrap items-center gap-2 pl-6">
                      <p
                        className="text-xs text-destructive-foreground"
                        data-testid={`overview-row-error-message-${project.id}`}
                      >
                        {rowState.error}
                      </p>
                      <Button
                        aria-label={`Retry ${project.title}`}
                        data-testid={`overview-row-retry-${project.id}`}
                        disabled={rowState.isRefreshing || !connected}
                        size="xs"
                        variant="outline"
                        onClick={() => handleRefreshSingleProject(project)}
                      >
                        <RefreshCwIcon
                          aria-hidden="true"
                          className={rowState.isRefreshing ? "size-3 animate-spin" : "size-3"}
                        />
                        <span>{rowState.isRefreshing ? "Retrying..." : "Retry"}</span>
                      </Button>
                    </div>
                  ) : data?.errorMessage !== null && data?.errorMessage !== undefined ? (
                    <p className="pl-6 text-xs text-foreground">{data.errorMessage}</p>
                  ) : null}

                  {outcome === null ? null : (
                    <div
                      className="flex items-center gap-1.5 pl-6 text-xs text-foreground"
                      data-testid={`overview-row-outcome-${project.id}`}
                    >
                      {outcome.status === "succeeded" ? (
                        <CheckCircle2Icon aria-hidden="true" className="size-3.5 text-success" />
                      ) : outcome.status === "running" || outcome.status === "waiting-sign-in" ? (
                        <Loader2Icon
                          aria-hidden="true"
                          className="size-3.5 animate-spin text-muted-foreground"
                        />
                      ) : (
                        <AlertTriangleIcon aria-hidden="true" className="size-3.5 text-warning" />
                      )}
                      <span className="capitalize">{outcome.status.replace("-", " ")}:</span>
                      <span className="text-foreground">{outcome.message}</span>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <GitManagerSwitchWithChangesDialog
        branchDisabledReason={branchSyncDisabledReason}
        branchName={pendingSwitch?.branchName ?? "branch"}
        busy={switchBusy}
        errorMessage={pendingSwitch?.errorMessage ?? null}
        open={pendingSwitch !== null}
        stashDisabledReason={stashMergeDisabledReason}
        onOpenChange={(open) => {
          if (!open && !switchBusy) setPendingSwitch(null);
        }}
        onResolve={handleResolveDirtySwitch}
      />
    </section>
  );
});
