import { projectKey } from "@bibcode/client-runtime/state/entities";
import type {
  GitManagerBlockedReason,
  GitManagerOperationRequest,
  GitManagerRefEntry,
  GitManagerRefsSnapshot,
  ScopedProjectRef,
  VcsWorktreeDescriptor,
} from "@bibcode/contracts";
import {
  ArchiveIcon,
  BarChart3Icon,
  CloudIcon,
  FolderGit2Icon,
  GitBranchPlusIcon,
  GitMergeIcon,
  GitPullRequestIcon,
  MonitorIcon,
  MoreHorizontalIcon,
  PanelLeftIcon,
  RefreshCwIcon,
  TriangleAlertIcon,
  Undo2Icon,
} from "lucide-react";
import {
  memo,
  type MouseEvent,
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { DEFAULT_GIT_MANAGER_VIEW_STATE, useGitManagerStore } from "../../gitManagerStore";
import { gitManagerEnvironment } from "../../state/gitManager";
import { useEnvironment, usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import type {
  BranchMenuActionId,
  GitManagerBranchMenuContext,
} from "./branches/GitManagerBranchContextMenu";
import {
  GitManagerBranchDialogs,
  type GitManagerBranchDialog,
  type GitManagerBranchDialogSubmission,
} from "./dialogs/GitManagerBranchDialogs";
import { GitManagerSwitchWithChangesDialog } from "./dialogs/GitManagerSwitchWithChangesDialog";
import { GitSignInPrompt } from "../gitSignIn/GitSignInPrompt";
import { newBranchDialog } from "./toolbar/branchCreateBase";
import { GitManagerBranchDropdown } from "./toolbar/GitManagerBranchDropdown";
import { GitManagerOperationBanner } from "./toolbar/GitManagerOperationBanner";
import { resolveUpstreamRemote, splitRemoteBranchRef } from "./toolbar/remoteBranchRef";
import {
  GitManagerSyncButton,
  type SyncOperationKind,
  type SyncOperationOptions,
} from "./toolbar/GitManagerSyncButton";
import { resolveSyncState, type SyncState } from "./toolbar/syncButton.logic";
import type { RepositoryUnavailable } from "./gitManagerRepositoryAvailability";
import {
  useGitManagerOperationRunner,
  type GitManagerOperationRunner,
} from "./useGitManagerOperationRunner";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../ui/select";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

interface WorktreeOption {
  readonly value: string;
  readonly label: string;
  readonly path: string;
}

interface BranchCheckoutTarget {
  readonly branch: GitManagerRefEntry;
  readonly isRemote: boolean;
}

interface PendingUndoTarget {
  readonly cwd: string;
  readonly checkoutLabel: string;
  readonly branch: string | null;
  readonly headSha: string | null;
  readonly subject: string | null;
}

/**
 * Leave my changes already stashed the work when the switch fails, so the
 * error says where it went before why the branch stayed put.
 */
function leaveChangesSwitchFailure(
  stashMessage: string,
  failureCode: string | null,
  failure: string | null,
): string {
  const saved = `Your changes are saved in the stash “${stashMessage}”`;
  if (failureCode === "dirty-working-tree") {
    return `${saved}, but some changes are still here (Git can't stash changes inside a submodule), so the branch was not switched.`;
  }
  return failure === null ? `${saved}.` : `${saved}. ${failure}`;
}

const EMPTY_BRANCHES: ReadonlyArray<GitManagerRefEntry> = Object.freeze([]);
const EMPTY_REMOTES: ReadonlyArray<string> = Object.freeze([]);

function preventDisabledClick(event: MouseEvent<HTMLButtonElement>) {
  event.preventDefault();
}

/** The only branch dialog requests that reach a remote, and so can need a sign-in. */
function isBranchDialogRequest(tag: string | null): boolean {
  return tag === "branch-delete" || tag === "remote-branch-delete";
}
const LOADING_SYNC_STATE: SyncState = Object.freeze({
  kind: "running",
  label: "Loading repository state…",
  ahead: 0,
  behind: 0,
  disabledReason: "Loading repository state.",
});

function undoContextKey(cwd: string, branch: string | null, headSha: string | null): string {
  return `${cwd}\u0000${branch ?? ""}\u0000${headSha ?? ""}`;
}

function remoteForBranch(
  branch: GitManagerRefEntry | null,
  remotes: ReadonlyArray<string>,
): string {
  return resolveUpstreamRemote(branch, remotes) ?? "origin";
}

function remoteBranchName(branch: GitManagerRefEntry, remote: string): string | null {
  if (branch.upstream === null) return null;
  const prefix = `${remote}/`;
  return branch.upstream.startsWith(prefix)
    ? branch.upstream.slice(prefix.length)
    : branch.upstream;
}

function guardedOperation(kind: SyncState["kind"]): string | null {
  switch (kind) {
    case "fetch-unborn":
    case "fetch":
      return "fetch";
    case "publish-branch":
    case "force-push":
    case "pull":
    case "push":
      return kind;
    case "running":
    case "no-remote":
    case "detached":
    case "unavailable":
      return null;
  }
}

export interface GitManagerSharedRefs {
  readonly data: GitManagerRefsSnapshot | null;
  readonly isPending: boolean;
  readonly revalidate: () => void;
}

export interface GitManagerToolbarProps {
  readonly projectRef: ScopedProjectRef;
  readonly mainCheckoutCwd: string;
  readonly selectedWorktreeCwd: string;
  readonly worktrees: ReadonlyArray<VcsWorktreeDescriptor>;
  readonly catalogPending: boolean;
  readonly catalogError: string | null;
  readonly repositoryUnavailable: RepositoryUnavailable;
  readonly branchSyncDisabledReason: string | null;
  readonly stashMergeDisabledReason: string | null;
  readonly tagDisabledReason: string | null;
  readonly onSelectedWorktreeChange: (cwd: string) => void;
  readonly sharedRefs?: GitManagerSharedRefs;
  readonly operationRunner?: GitManagerOperationRunner;
  readonly branchesSidebarOpen?: boolean;
  readonly onToggleBranchesSidebar?: () => void;
  readonly onOpenStashTab?: () => void;
  readonly onRefresh?: () => void;
  readonly onUndoCommit?: (expected?: {
    readonly cwd: string;
    readonly branch: string | null;
    readonly headSha: string | null;
  }) => Promise<boolean | string>;
  readonly undoDisabledReason?: string | null;
  readonly providerToggleLabel?: string;
  readonly providerToggleAriaLabel?: string;
  readonly pullRequestsDisabledReason?: string | null;
  readonly newBranchDisabledReason?: string | null;
  readonly onNewBranch?: () => void;
  readonly onToggleProviderPane?: () => void;
  readonly onMergeCurrentIntoBranch?: () => void;
  readonly mergeCurrentIntoDisabledReason?: string | null;
  readonly onOpenMergeDialog?: () => void;
  readonly mergeDisabledReason?: string | null;
  readonly onOpenRebaseDialog?: () => void;
  readonly rebaseDisabledReason?: string | null;
  readonly branchMenuContext?: GitManagerBranchMenuContext | undefined;
  readonly onBranchMenuAction?:
    | ((action: BranchMenuActionId, branch: GitManagerRefEntry, isRemote: boolean) => void)
    | undefined;
}

export const GitManagerToolbar = memo(function GitManagerToolbar({
  projectRef,
  mainCheckoutCwd,
  selectedWorktreeCwd,
  worktrees,
  catalogPending,
  catalogError,
  repositoryUnavailable,
  branchSyncDisabledReason,
  stashMergeDisabledReason,
  onSelectedWorktreeChange,
  sharedRefs,
  operationRunner: externalRunner,
  branchesSidebarOpen,
  onToggleBranchesSidebar,
  onOpenStashTab,
  onRefresh,
  onUndoCommit,
  undoDisabledReason,
  providerToggleLabel,
  providerToggleAriaLabel,
  pullRequestsDisabledReason,
  newBranchDisabledReason: newBranchDisabledReasonProp,
  onNewBranch,
  onToggleProviderPane,
  onMergeCurrentIntoBranch,
  mergeCurrentIntoDisabledReason,
  onOpenMergeDialog,
  mergeDisabledReason,
  onOpenRebaseDialog,
  rebaseDisabledReason,
  branchMenuContext,
  onBranchMenuAction,
}: GitManagerToolbarProps) {
  const { environmentId, projectId } = projectRef;
  const stableProjectRef = useMemo(
    () => ({ environmentId, projectId }) as ScopedProjectRef,
    [environmentId, projectId],
  );
  const storeKey = projectKey(stableProjectRef);
  const environment = useEnvironment(environmentId);
  const environmentIsLocal = usePrimaryEnvironmentId() === environmentId;
  const worktreeOptions = useMemo<ReadonlyArray<WorktreeOption>>(() => {
    const options: WorktreeOption[] = [
      { value: mainCheckoutCwd, label: "Main Checkout", path: mainCheckoutCwd },
    ];
    for (const worktree of worktrees) {
      if (worktree.isPrimary || worktree.path === mainCheckoutCwd) continue;
      options.push({
        value: worktree.path,
        label: worktree.branch ?? `Worktree ${options.length}`,
        path: worktree.path,
      });
    }
    return options;
  }, [mainCheckoutCwd, worktrees]);
  const handleWorktreeChange = useCallback(
    (value: string | null) => {
      if (value !== null) onSelectedWorktreeChange(value);
    },
    [onSelectedWorktreeChange],
  );
  const worktreeStatus = catalogError ?? (catalogPending ? "Loading worktrees…" : null);

  const refsAtom = useMemo(
    () =>
      sharedRefs !== undefined
        ? null
        : gitManagerEnvironment.getRefs({
            environmentId,
            input: { cwd: selectedWorktreeCwd },
          }),
    [environmentId, selectedWorktreeCwd, sharedRefs],
  );
  const refsQuery = useEnvironmentQuery(refsAtom);
  // Finished operations revalidate without clearing a transport cut-off.
  const revalidateRefs = sharedRefs !== undefined ? sharedRefs.revalidate : refsQuery.revalidate;

  const snapshot: GitManagerRefsSnapshot | null =
    repositoryUnavailable === null
      ? sharedRefs !== undefined
        ? sharedRefs.data
        : refsQuery.data
      : null;
  const localBranches = snapshot?.localBranches ?? EMPTY_BRANCHES;
  const currentBranch = useMemo(
    () => localBranches.find((branch) => branch.current) ?? null,
    [localBranches],
  );
  const currentBranchName = snapshot?.headRef ?? currentBranch?.name ?? null;
  const remote = remoteForBranch(currentBranch, snapshot?.remotes ?? []);
  // No commit behind HEAD: an unborn branch, or a HEAD naming no valid ref (an
  // interrupted clone's placeholder), which has no branch name to show either.
  const isUnborn = snapshot !== null && snapshot.detachedSha === null && currentBranch === null;
  const noBranchLabel =
    repositoryUnavailable !== null
      ? "No branch"
      : isUnborn && currentBranchName === null
        ? "No commits yet"
        : "Detached HEAD";
  const ahead = currentBranch?.ahead ?? 0;
  const behind = currentBranch?.behind ?? 0;
  const hasUpstream = currentBranch?.upstream !== null && currentBranch?.upstream !== undefined;

  const undoReasonId = useId();
  const repoOverviewReasonId = useId();
  const [branchDialogState, setBranchDialogState] = useState<{
    readonly dialog: GitManagerBranchDialog;
    readonly baselineEvent: unknown;
  } | null>(null);
  const [switchTarget, setSwitchTarget] = useState<BranchCheckoutTarget | null>(null);
  const [undoState, setUndoState] = useState<{
    readonly contextKey: string;
    readonly target: PendingUndoTarget;
    readonly error: string | null;
    readonly attemptFailed: boolean;
  } | null>(null);
  const [undoBusy, setUndoBusy] = useState(false);
  const undoBusyRef = useRef(false);
  const latestOperationEventRef = useRef<unknown>(null);

  const liveBranch = currentBranchName;
  const liveHeadSha = currentBranch?.tipSha ?? snapshot?.detachedSha ?? null;
  const liveCheckoutLabel =
    worktreeOptions.find((option) => option.value === selectedWorktreeCwd)?.label ??
    selectedWorktreeCwd;
  const liveUndoContextKey =
    repositoryUnavailable === null
      ? undoContextKey(selectedWorktreeCwd, liveBranch, liveHeadSha)
      : null;
  const undoTarget =
    undoState !== null && liveUndoContextKey !== null && undoState.contextKey === liveUndoContextKey
      ? undoState.target
      : null;
  if (undoState !== null && undoState.contextKey !== liveUndoContextKey) {
    setUndoState(null);
  }
  const undoTargetCommitsAtom = useMemo(() => {
    if (undoTarget === null || typeof gitManagerEnvironment.getCommits !== "function") {
      return null;
    }
    return gitManagerEnvironment.getCommits({
      environmentId,
      input: {
        cwd: undoTarget.cwd,
        ...(undoTarget.headSha === null ? {} : { pinnedTips: [undoTarget.headSha] }),
        offset: 0,
        limit: 1,
      },
    });
  }, [environmentId, undoTarget]);
  const undoTargetCommitsQuery = useEnvironmentQuery(undoTargetCommitsAtom);
  const undoHeadCommit = undoTargetCommitsQuery.data?.commits[0] ?? null;
  const activeUndoTarget = undoTarget;
  const undoError = activeUndoTarget === null ? null : (undoState?.error ?? null);
  const undoAttemptFailed = activeUndoTarget !== null && undoState?.attemptFailed === true;
  const liveCwdRef = useRef(selectedWorktreeCwd);
  const liveBranchRef = useRef(liveBranch);
  const liveHeadShaRef = useRef(liveHeadSha);
  const repositoryUnavailableRef = useRef(repositoryUnavailable);
  const undoTargetRef = useRef(activeUndoTarget);
  useLayoutEffect(() => {
    liveCwdRef.current = selectedWorktreeCwd;
    liveBranchRef.current = liveBranch;
    liveHeadShaRef.current = liveHeadSha;
    repositoryUnavailableRef.current = repositoryUnavailable;
    undoTargetRef.current = activeUndoTarget;
  }, [activeUndoTarget, liveBranch, liveHeadSha, repositoryUnavailable, selectedWorktreeCwd]);

  const setBranchDialog = useCallback((dialog: GitManagerBranchDialog | null) => {
    setBranchDialogState(
      dialog === null ? null : { dialog, baselineEvent: latestOperationEventRef.current },
    );
  }, []);

  const localRunner = useGitManagerOperationRunner({
    environmentId,
    onOperationSettled: revalidateRefs,
    onSignInResumed: (request, succeeded) => {
      if (succeeded && isBranchDialogRequest(request._tag)) {
        setBranchDialog(null);
      }
    },
  });
  const runner = externalRunner ?? localRunner;
  const {
    operationEvent,
    operationError,
    operationRunning: isOperationRunning,
    signIn,
    lastFailureCode,
    offeredResumeTag,
    setOperationError,
    executeOperation,
    cancelOperation,
  } = runner;
  useLayoutEffect(() => {
    latestOperationEventRef.current = operationEvent;
  }, [operationEvent]);

  const branchDialog =
    branchDialogState === null ||
    (operationEvent !== branchDialogState.baselineEvent &&
      operationEvent?._tag === "finished" &&
      isBranchDialogRequest(operationEvent.operation))
      ? null
      : branchDialogState.dialog;

  const syncState = useMemo(
    () =>
      snapshot === null && repositoryUnavailable === null
        ? LOADING_SYNC_STATE
        : resolveSyncState({
            repositoryUnavailableReason:
              repositoryUnavailable === null ? null : branchSyncDisabledReason,
            isOperationRunning,
            hasRemote: (snapshot?.remotes.length ?? 0) > 0,
            isUnborn,
            isDetached: snapshot?.detachedSha != null,
            aheadBehind: hasUpstream ? { ahead, behind } : null,
            forcePushRecommended: hasUpstream && ahead > 0 && behind > 0,
            remote,
          }),
    [
      ahead,
      behind,
      branchSyncDisabledReason,
      hasUpstream,
      isOperationRunning,
      isUnborn,
      remote,
      repositoryUnavailable,
      snapshot,
    ],
  );
  const syncGuardOperation = guardedOperation(syncState.kind);
  const syncBlockedReason: GitManagerBlockedReason | null =
    syncGuardOperation === null
      ? null
      : (currentBranch?.blocked.find((reason) => reason.operation === syncGuardOperation) ?? null);

  const selectRecentRef = useCallback(
    (state: ReturnType<typeof useGitManagerStore.getState>) =>
      (state.byProjectKey[storeKey] ?? DEFAULT_GIT_MANAGER_VIEW_STATE).selectedRef,
    [storeKey],
  );
  const selectedRecentRef = useGitManagerStore(selectRecentRef);
  const setSelectedRef = useGitManagerStore((state) => state.setSelectedRef);
  const recentNames = useMemo(
    () => (selectedRecentRef === null ? [] : [selectedRecentRef]),
    [selectedRecentRef],
  );

  const checkoutBranch = useCallback(
    async ({ branch, isRemote }: BranchCheckoutTarget, strategy: "stash" | "bring" | null) => {
      if (branchSyncDisabledReason !== null) {
        setOperationError(branchSyncDisabledReason);
        return false;
      }
      if (strategy === "stash" && stashMergeDisabledReason !== null) {
        setOperationError(stashMergeDisabledReason);
        return false;
      }
      const stashMessage = `WIP before switching to ${branch.name}`;
      if (strategy === "stash") {
        // New files are part of the user's changes; a stash without them leaves
        // the tree dirty and the switch blocked. Ignored files stay in place.
        const stashed = await executeOperation({
          _tag: "stash-push",
          cwd: selectedWorktreeCwd,
          projectId,
          message: stashMessage,
          paths: [],
          includeUntracked: true,
        });
        if (!stashed) return false;
      }
      const success = await executeOperation({
        _tag: "branch-checkout",
        cwd: selectedWorktreeCwd,
        projectId,
        name: `refs/${isRemote ? "remotes" : "heads"}/${branch.name}`,
        strategy: strategy === "stash" ? null : strategy,
      });
      if (success) {
        setSelectedRef(
          stableProjectRef,
          isRemote ? branch.name.slice(branch.name.indexOf("/") + 1) : branch.name,
        );
      } else if (strategy === "stash") {
        const failureCode = lastFailureCode();
        setOperationError((failure) =>
          leaveChangesSwitchFailure(stashMessage, failureCode, failure),
        );
      }
      return success;
    },
    [
      branchSyncDisabledReason,
      executeOperation,
      lastFailureCode,
      projectId,
      selectedWorktreeCwd,
      setOperationError,
      setSelectedRef,
      stableProjectRef,
      stashMergeDisabledReason,
    ],
  );
  const selectBranch = useCallback(
    (branch: GitManagerRefEntry, isRemote: boolean) => {
      setOperationError(null);
      const target = { branch, isRemote };
      if (snapshot?.isDirty) {
        setSwitchTarget(target);
        return;
      }
      void checkoutBranch(target, null);
    },
    [checkoutBranch, setOperationError, snapshot?.isDirty],
  );
  const createBranch = useCallback(
    () => setBranchDialog(newBranchDialog(snapshot)),
    [setBranchDialog, snapshot],
  );
  const renameBranch = useCallback(
    (branch: GitManagerRefEntry) => setBranchDialog({ kind: "rename", branch }),
    [setBranchDialog],
  );
  const deleteBranch = useCallback(
    (branch: GitManagerRefEntry) =>
      setBranchDialog({ kind: "delete", branch, existsUpstream: branch.upstream !== null }),
    [setBranchDialog],
  );
  const remotes = snapshot?.remotes ?? EMPTY_REMOTES;
  const deleteRemoteBranch = useCallback(
    (branch: GitManagerRefEntry) => {
      const split = splitRemoteBranchRef(branch.name, remotes);
      if (split === null || split === "ambiguous") return;
      setOperationError(null);
      setBranchDialog({
        kind: "delete-remote",
        branch,
        remote: split.remote,
        remoteBranch: split.branch,
      });
    },
    [remotes, setBranchDialog, setOperationError],
  );
  const mergeIntoCurrent = useCallback(
    (branch: GitManagerRefEntry) => {
      if (stashMergeDisabledReason !== null) {
        setOperationError(stashMergeDisabledReason);
        return;
      }
      void executeOperation({
        _tag: "merge",
        cwd: selectedWorktreeCwd,
        projectId,
        source: branch.name,
        noVerify: false,
      });
    },
    [executeOperation, projectId, selectedWorktreeCwd, setOperationError, stashMergeDisabledReason],
  );
  const signInPhase = signIn.state?.phase ?? null;
  const signInPending = signInPhase !== null;
  const { cancel: cancelSignIn, decline: declineSignIn } = signIn;
  const closeBranchDialog = useCallback(() => {
    if (isOperationRunning) return;
    // A sign-in offered for the dialog's request ends with it, so nothing resumes unconfirmed.
    // Only a branch delete raises one from a dialog; a sync sign-in stays the toolbar's.
    if (isBranchDialogRequest(offeredResumeTag())) {
      if (signInPhase === "waiting") cancelSignIn();
      else if (signInPhase === "approval") declineSignIn();
    }
    setBranchDialog(null);
  }, [
    cancelSignIn,
    declineSignIn,
    isOperationRunning,
    offeredResumeTag,
    setBranchDialog,
    signInPhase,
  ]);
  const submitBranchDialog = useCallback(
    async (submission: GitManagerBranchDialogSubmission) => {
      if (branchSyncDisabledReason !== null) {
        setOperationError(branchSyncDisabledReason);
        return;
      }
      // An offer belongs to the submission that raised it; a second one waits for its end.
      if (signInPending) return;
      let request: GitManagerOperationRequest;
      switch (submission.kind) {
        case "create":
          request = {
            _tag: "branch-create",
            cwd: selectedWorktreeCwd,
            projectId,
            name: submission.name,
            startPoint: submission.startPoint,
            checkout: submission.checkout,
          };
          break;
        case "rename":
          request = {
            _tag: "branch-rename",
            cwd: selectedWorktreeCwd,
            projectId,
            name: submission.name,
            newName: submission.newName,
          };
          break;
        case "delete":
          request = {
            _tag: "branch-delete",
            cwd: selectedWorktreeCwd,
            projectId,
            name: submission.name,
            force: true,
            deleteRemote: submission.deleteRemote,
          };
          break;
        case "delete-remote":
          request = {
            _tag: "remote-branch-delete",
            cwd: selectedWorktreeCwd,
            projectId,
            remote: submission.remote,
            branch: submission.branch,
          };
          break;
      }
      if (await executeOperation(request)) setBranchDialog(null);
    },
    [
      branchSyncDisabledReason,
      executeOperation,
      projectId,
      selectedWorktreeCwd,
      setBranchDialog,
      setOperationError,
      signInPending,
    ],
  );
  const resolveSwitchWithChanges = useCallback(
    async ({ strategy }: { readonly strategy: "stash" | "bring" }) => {
      const target = switchTarget;
      if (target === null) return;
      if (await checkoutBranch(target, strategy)) setSwitchTarget(null);
    },
    [checkoutBranch, switchTarget],
  );
  const changeSwitchDialogOpen = useCallback((open: boolean) => {
    if (!open) setSwitchTarget(null);
  }, []);
  const handleRefresh = useCallback(() => {
    if (onRefresh !== undefined) {
      onRefresh();
    } else {
      revalidateRefs();
    }
  }, [onRefresh, revalidateRefs]);
  const openUndoDialog = useCallback(() => {
    if (undoDisabledReason !== null && undoDisabledReason !== undefined) return;
    if (liveUndoContextKey === null) return;
    setUndoState({
      contextKey: liveUndoContextKey,
      target: {
        cwd: selectedWorktreeCwd,
        checkoutLabel: liveCheckoutLabel,
        branch: currentBranchName,
        headSha: liveHeadSha,
        subject:
          undoHeadCommit !== null && (liveHeadSha === null || undoHeadCommit.sha === liveHeadSha)
            ? undoHeadCommit.subject
            : null,
      },
      error: null,
      attemptFailed: false,
    });
  }, [
    currentBranchName,
    liveCheckoutLabel,
    liveHeadSha,
    liveUndoContextKey,
    selectedWorktreeCwd,
    undoDisabledReason,
    undoHeadCommit,
  ]);
  const closeUndoDialog = useCallback(() => {
    setUndoState(null);
  }, []);
  const handleUndoDialogOpenChange = useCallback(
    (open: boolean) => {
      if (!open) closeUndoDialog();
    },
    [closeUndoDialog],
  );
  const confirmUndoCommit = useCallback(async () => {
    const target = undoTargetRef.current;
    if (undoBusyRef.current || onUndoCommit === undefined || target === null) return;
    if (
      repositoryUnavailableRef.current !== null ||
      target.cwd !== liveCwdRef.current ||
      target.branch !== liveBranchRef.current ||
      target.headSha !== liveHeadShaRef.current
    ) {
      closeUndoDialog();
      return;
    }
    const targetContextKey = undoContextKey(target.cwd, target.branch, target.headSha);
    undoBusyRef.current = true;
    setUndoBusy(true);
    setUndoState((current) =>
      current === null || current.contextKey !== targetContextKey
        ? current
        : { ...current, error: null, attemptFailed: false },
    );
    try {
      const outcome = await onUndoCommit({
        cwd: target.cwd,
        branch: target.branch,
        headSha: target.headSha,
      });
      if (outcome === true) {
        setUndoState((current) =>
          current === null || current.contextKey !== targetContextKey ? current : null,
        );
      } else if (typeof outcome === "string") {
        setUndoState((current) =>
          current === null || current.contextKey !== targetContextKey
            ? current
            : { ...current, error: outcome, attemptFailed: false },
        );
      } else {
        setUndoState((current) =>
          current === null || current.contextKey !== targetContextKey
            ? current
            : { ...current, error: null, attemptFailed: true },
        );
      }
    } catch (error) {
      const message =
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : "Could not undo the latest commit.";
      setUndoState((current) =>
        current === null || current.contextKey !== targetContextKey
          ? current
          : { ...current, error: message, attemptFailed: false },
      );
    } finally {
      undoBusyRef.current = false;
      setUndoBusy(false);
    }
  }, [closeUndoDialog, onUndoCommit]);
  const runSyncOperation = useCallback(
    (kind: SyncOperationKind, options: SyncOperationOptions) => {
      if (branchSyncDisabledReason !== null) {
        setOperationError(branchSyncDisabledReason);
        return;
      }
      if (currentBranch === null && kind !== "fetch-unborn" && kind !== "fetch") return;
      const base = { cwd: selectedWorktreeCwd, projectId };
      if (kind === "fetch-unborn" || kind === "fetch") {
        void executeOperation({ _tag: "fetch", ...base, remote });
        return;
      }
      if (kind === "pull") {
        void executeOperation({ _tag: "pull", ...base, remote });
        return;
      }
      if (currentBranch === null) return;
      const pushBase = {
        ...base,
        remote,
        localBranch: currentBranch.name,
        remoteBranch: remoteBranchName(currentBranch, remote),
      };
      void executeOperation({
        _tag: kind,
        ...pushBase,
        remoteBranch: kind === "publish-branch" ? null : pushBase.remoteBranch,
        pushTags: options.pushTags,
      });
    },
    [
      branchSyncDisabledReason,
      currentBranch,
      executeOperation,
      projectId,
      remote,
      selectedWorktreeCwd,
      setOperationError,
    ],
  );
  // A modal branch dialog covers the toolbar, so the prompt for its request shows inside it.
  const signInPrompt =
    signIn.state === null ? null : (
      <GitSignInPrompt
        offer={signIn.state.offer}
        phase={signIn.state.phase}
        onCancel={signIn.cancel}
        onNotNow={signIn.decline}
        onSignIn={signIn.approve}
      />
    );

  const effectiveUndoDisabledReason =
    repositoryUnavailable !== null
      ? branchSyncDisabledReason
      : onUndoCommit === undefined
        ? "Undo is unavailable in this view."
        : (undoDisabledReason ?? null);
  const refreshDisabledReason = repositoryUnavailable !== null ? branchSyncDisabledReason : null;
  const repoOverviewDisabledReason = "Repo Overview arrives in Phase 5.";
  const newBranchDisabledReason = newBranchDisabledReasonProp ?? branchSyncDisabledReason;
  const effectiveMergeCurrentDisabledReason =
    mergeCurrentIntoDisabledReason ?? stashMergeDisabledReason;
  const effectiveMergeDisabledReason = mergeDisabledReason ?? stashMergeDisabledReason;
  const effectiveRebaseDisabledReason = rebaseDisabledReason ?? stashMergeDisabledReason;
  const effectivePullRequestsDisabledReason =
    pullRequestsDisabledReason ??
    (onToggleProviderPane === undefined
      ? "Pull request visibility is owned by the Git Manager panel."
      : null);
  const activeUndoSubject =
    activeUndoTarget === null
      ? null
      : (activeUndoTarget.subject ??
        (undoHeadCommit !== null &&
        (activeUndoTarget.headSha === null || undoHeadCommit.sha === activeUndoTarget.headSha)
          ? undoHeadCommit.subject
          : null));
  const displayedUndoError =
    undoError ??
    (undoAttemptFailed ? (operationError ?? "Could not undo the latest commit.") : null);

  return (
    <div className="min-w-0 shrink-0">
      <header
        className="flex min-h-[var(--workspace-topbar-height)] min-w-0 shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-panel-separator bg-card/20 px-2 py-1"
        data-environment-id={environmentId}
        data-project-id={projectId}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {onToggleBranchesSidebar === undefined ? null : (
            <Button
              aria-label={branchesSidebarOpen ? "Hide Branches sidebar" : "Show Branches sidebar"}
              aria-pressed={branchesSidebarOpen}
              size="xs"
              title={branchesSidebarOpen ? "Hide Branches sidebar" : "Show Branches sidebar"}
              variant="ghost"
              onClick={onToggleBranchesSidebar}
            >
              <PanelLeftIcon aria-hidden="true" className="size-3.5" />
            </Button>
          )}
          {environment === null ? null : (
            <span
              className="flex min-w-0 shrink items-center gap-1.5 rounded-md bg-accent/40 px-2 py-1 text-xs text-muted-foreground"
              data-testid="git-manager-environment"
              title={environment.displayUrl ?? undefined}
            >
              {environmentIsLocal ? (
                <MonitorIcon aria-hidden="true" className="size-3.5 shrink-0" />
              ) : (
                <CloudIcon aria-hidden="true" className="size-3.5 shrink-0" />
              )}
              <span className="truncate">{environment.label}</span>
            </span>
          )}
          <Select
            items={worktreeOptions}
            modal={false}
            value={selectedWorktreeCwd}
            onValueChange={handleWorktreeChange}
          >
            <SelectTrigger
              aria-describedby={worktreeStatus === null ? undefined : "git-manager-worktree-status"}
              aria-label="Worktree"
              className="min-w-0 max-w-44 border-0 bg-transparent shadow-none focus-visible:ring-2"
              size="sm"
              variant="ghost"
            >
              <FolderGit2Icon aria-hidden="true" className="size-4" />
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              <SelectGroup>
                <SelectGroupLabel>Worktree</SelectGroupLabel>
                {worktreeOptions.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    <span className="flex min-w-0 flex-col">
                      <span className="truncate">{option.label}</span>
                      <span className="truncate text-xs text-muted-foreground">{option.path}</span>
                    </span>
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectPopup>
          </Select>
          {worktreeStatus === null ? null : (
            <span className="sr-only" id="git-manager-worktree-status">
              {worktreeStatus}
            </span>
          )}
          <div className="min-w-0">
            <GitManagerBranchDropdown
              branchDisabledReason={branchSyncDisabledReason}
              branchMenuContext={branchMenuContext}
              currentBranchName={currentBranchName}
              mergeDisabledReason={stashMergeDisabledReason}
              noBranchLabel={noBranchLabel}
              triggerDisabledReason={
                repositoryUnavailable === null ? null : branchSyncDisabledReason
              }
              projectRef={stableProjectRef}
              recentNames={recentNames}
              refs={localBranches}
              remoteRefs={snapshot?.remoteBranches ?? EMPTY_BRANCHES}
              selectedWorktreeCwd={selectedWorktreeCwd}
              onBranchMenuAction={onBranchMenuAction}
              onCreateBranch={createBranch}
              remotes={remotes}
              onDeleteBranch={deleteBranch}
              onDeleteRemoteBranch={deleteRemoteBranch}
              onMergeInto={mergeIntoCurrent}
              onRenameBranch={renameBranch}
              onSelectBranch={selectBranch}
              onSwitchWorktree={onSelectedWorktreeChange}
            />
          </div>
        </div>

        <div className="flex min-w-0 flex-wrap items-center gap-1">
          <GitManagerSyncButton
            blockedReason={syncBlockedReason}
            currentBranchName={currentBranchName}
            disabledReason={branchSyncDisabledReason}
            remote={remote}
            state={syncState}
            onOperation={runSyncOperation}
          />
          <Button
            aria-label="Stash"
            disabled={onOpenStashTab === undefined}
            size="xs"
            title="Open Stash tab"
            variant="ghost"
            onClick={onOpenStashTab}
          >
            <ArchiveIcon aria-hidden="true" className="size-3.5" />
            <span>Stash</span>
          </Button>
          <Button
            aria-label="Refresh repository"
            disabled={refreshDisabledReason !== null}
            size="xs"
            title={refreshDisabledReason ?? "Refresh repository"}
            variant="ghost"
            onClick={handleRefresh}
          >
            <RefreshCwIcon aria-hidden="true" className="size-3.5" />
          </Button>
          <span className="inline-flex" title={effectiveUndoDisabledReason ?? undefined}>
            <Button
              aria-describedby={effectiveUndoDisabledReason === null ? undefined : undoReasonId}
              aria-label="Undo"
              disabled={effectiveUndoDisabledReason !== null}
              size="xs"
              title={
                effectiveUndoDisabledReason === null
                  ? "Undo latest commit into staged changes and commit draft"
                  : undefined
              }
              variant="ghost"
              onClick={openUndoDialog}
            >
              <Undo2Icon aria-hidden="true" className="size-3.5" />
              <span>Undo</span>
            </Button>
          </span>
          {effectiveUndoDisabledReason === null ? null : (
            <span className="sr-only" id={undoReasonId}>
              {effectiveUndoDisabledReason}
            </span>
          )}
          <Tooltip>
            {/* Stays focusable while disabled, so its tooltip and aria-describedby explain why. */}
            <TooltipTrigger
              render={
                <Button
                  aria-describedby={repoOverviewReasonId}
                  aria-disabled="true"
                  aria-label="Repo Overview"
                  className="cursor-not-allowed opacity-64"
                  size="xs"
                  variant="ghost"
                  onClick={preventDisabledClick}
                />
              }
            >
              <BarChart3Icon aria-hidden="true" className="size-3.5" />
              <span className="sr-only">Repo Overview</span>
            </TooltipTrigger>
            <TooltipPopup side="bottom">{repoOverviewDisabledReason}</TooltipPopup>
          </Tooltip>
          <span className="sr-only" id={repoOverviewReasonId}>
            {repoOverviewDisabledReason}
          </span>
          <Menu>
            <MenuTrigger
              aria-label="More Git actions"
              className="inline-flex h-6 items-center justify-center rounded-md px-1.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
              title="More Git actions"
            >
              <MoreHorizontalIcon aria-hidden="true" className="size-3.5" />
              <span className="sr-only">More Git actions</span>
            </MenuTrigger>
            <MenuPopup align="end" side="bottom" className="min-w-52">
              <MenuItem
                aria-label={providerToggleAriaLabel}
                disabled={effectivePullRequestsDisabledReason !== null}
                title={effectivePullRequestsDisabledReason ?? undefined}
                onClick={onToggleProviderPane}
              >
                <GitPullRequestIcon aria-hidden="true" className="size-3.5" />
                <span>{providerToggleLabel ?? "Show pull requests"}</span>
              </MenuItem>
              <MenuSeparator />
              <MenuItem
                disabled={newBranchDisabledReason !== null}
                title={newBranchDisabledReason ?? undefined}
                onClick={onNewBranch ?? createBranch}
              >
                <GitBranchPlusIcon aria-hidden="true" className="size-3.5" />
                <span>New branch</span>
              </MenuItem>
              <MenuItem
                disabled={
                  onMergeCurrentIntoBranch === undefined ||
                  effectiveMergeCurrentDisabledReason !== null
                }
                title={effectiveMergeCurrentDisabledReason ?? undefined}
                onClick={onMergeCurrentIntoBranch}
              >
                <GitMergeIcon aria-hidden="true" className="size-3.5" />
                <span>Merge {currentBranchName ?? "current branch"} into…</span>
              </MenuItem>
              <MenuItem
                disabled={onOpenMergeDialog === undefined || effectiveMergeDisabledReason !== null}
                title={effectiveMergeDisabledReason ?? undefined}
                onClick={onOpenMergeDialog}
              >
                <span>Merge…</span>
              </MenuItem>
              <MenuItem
                disabled={
                  onOpenRebaseDialog === undefined || effectiveRebaseDisabledReason !== null
                }
                title={effectiveRebaseDisabledReason ?? undefined}
                onClick={onOpenRebaseDialog}
              >
                <span>Rebase…</span>
              </MenuItem>
            </MenuPopup>
          </Menu>
        </div>
      </header>

      {externalRunner === undefined ? (
        signInPrompt !== null && branchDialog === null ? (
          signInPrompt
        ) : (
          <GitManagerOperationBanner operation={operationEvent} onCancel={cancelOperation} />
        )
      ) : null}
      <GitManagerBranchDialogs
        busy={isOperationRunning}
        dialog={branchDialog}
        disabledReason={
          branchSyncDisabledReason ?? (signInPending ? "Finish or cancel the sign-in first." : null)
        }
        errorMessage={operationError}
        signInPrompt={signInPrompt}
        refs={localBranches}
        remoteRefs={snapshot?.remoteBranches ?? EMPTY_BRANCHES}
        onClose={closeBranchDialog}
        onSubmit={submitBranchDialog}
      />
      <GitManagerSwitchWithChangesDialog
        branchDisabledReason={branchSyncDisabledReason}
        branchName={switchTarget?.branch.name ?? "branch"}
        busy={isOperationRunning}
        open={switchTarget !== null}
        errorMessage={operationError}
        stashDisabledReason={stashMergeDisabledReason}
        onOpenChange={changeSwitchDialogOpen}
        onResolve={resolveSwitchWithChanges}
      />
      <Dialog open={activeUndoTarget !== null} onOpenChange={handleUndoDialogOpenChange}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>Undo Latest Commit?</DialogTitle>
            <DialogDescription>
              This moves the latest commit&apos;s changes back into the working tree and restores
              its message and co-authors into your commit draft. No files are deleted.
            </DialogDescription>
          </DialogHeader>
          {activeUndoTarget === null ? null : (
            <div className="space-y-3 px-6 pb-4">
              <div className="space-y-1 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs">
                <p className="font-medium text-foreground">
                  {activeUndoTarget.checkoutLabel}
                  {activeUndoTarget.branch !== null &&
                  activeUndoTarget.branch !== activeUndoTarget.checkoutLabel
                    ? ` (${activeUndoTarget.branch})`
                    : ""}
                </p>
                <p
                  className="truncate font-mono text-xs text-muted-foreground"
                  title={activeUndoTarget.cwd}
                >
                  {activeUndoTarget.cwd}
                </p>
                {activeUndoTarget.headSha === null && activeUndoSubject === null ? null : (
                  <p className="text-xs text-foreground">
                    {activeUndoTarget.headSha === null ? null : (
                      <span className="font-mono text-muted-foreground">
                        {activeUndoTarget.headSha.slice(0, 7)}
                      </span>
                    )}
                    {activeUndoSubject === null ? null : (
                      <span>
                        {activeUndoTarget.headSha === null ? "" : " "}
                        {activeUndoSubject}
                      </span>
                    )}
                  </p>
                )}
              </div>
              {displayedUndoError === null ? null : (
                <div
                  className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-foreground"
                  role="alert"
                >
                  <TriangleAlertIcon
                    aria-hidden="true"
                    className="mt-0.5 size-4 shrink-0 text-destructive"
                  />
                  <span className="min-w-0 flex-1 whitespace-pre-line">{displayedUndoError}</span>
                </div>
              )}
            </div>
          )}
          <DialogFooter>
            <Button autoFocus disabled={undoBusy} variant="outline" onClick={closeUndoDialog}>
              Cancel
            </Button>
            <Button
              disabled={undoBusy}
              variant="destructive"
              onClick={() => void confirmUndoCommit()}
            >
              {undoBusy ? "Undoing…" : "Undo Commit"}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </div>
  );
});
