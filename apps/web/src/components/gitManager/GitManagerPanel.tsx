import { projectKey } from "@bibcode/client-runtime/state/entities";
import {
  isQueryTransportCutoff,
  squashAtomCommandFailure,
} from "@bibcode/client-runtime/state/runtime";
import {
  type EditorId,
  GitManagerOperationError,
  type GitManagerInProgressOperation,
  type GitManagerConflictState,
  type GitManagerOperationEvent,
  type GitManagerOperationRequest,
  type GitManagerRefEntry,
  type GitManagerReflogEntry,
  type GitManagerRefsSnapshot,
  type GitManagerStashEntry,
  type GitManagerUndoCommitResult,
  type GitManagerWorktreeEntry,
  type ScopedProjectRef,
  type ScopedThreadRef,
  type SourceControlProviderKind,
  type VcsAdoptedWorktreeStatus,
  type VcsWorktreeDescriptor,
} from "@bibcode/contracts";
import * as Cause from "effect/Cause";
import {
  CLIPBOARD_COPY_FAILED_DESCRIPTION,
  writeTextToClipboard,
} from "~/hooks/useCopyToClipboard";
import { toastManager } from "~/components/ui/toast";
import * as Schema from "effect/Schema";
import { GitBranchIcon } from "lucide-react";
import {
  memo,
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";

import {
  DEFAULT_GIT_MANAGER_VIEW_STATE,
  type GitManagerTab,
  useGitManagerStore,
} from "../../gitManagerStore";
import { formatCommitDraftMessage, sourceControlDraftKey } from "../../sourceControlDraft";
import { useSourceControlPanelStore } from "../../sourceControlPanelStore";
import { useProject, useServerConfigs } from "../../state/entities";
import { useOpenInPreferredEditor } from "~/editorPreferences";
import { useResizableWidth } from "~/hooks/useResizableWidth";
import { joinWorkspacePath } from "../files/FileTreeContextMenu.logic";
import { useEnvironment, useEnvironmentConnectionState } from "../../state/environments";
import { gitManagerEnvironment } from "../../state/gitManager";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { vcsEnvironment } from "../../state/vcs";
import { worktreeEnvironment } from "../../state/worktrees";
import { Tabs, TabsList, TabsPanel, TabsTab } from "../ui/tabs";
import {
  resolveGitManagerTabTransition,
  resolveGitManagerTabTransitionBaseline,
  resolveGitManagerWorkingTree,
  type GitManagerTabTransitionInputs,
} from "./gitManagerTabTransition";
import { GitManagerInProgressStrip } from "./GitManagerInProgressStrip";
import {
  GitManagerBranchDialogs,
  type GitManagerBranchDialog,
  type GitManagerBranchDialogSubmission,
} from "./dialogs/GitManagerBranchDialogs";
import { GitManagerSwitchWithChangesDialog } from "./dialogs/GitManagerSwitchWithChangesDialog";
import { LoadingState } from "~/components/ui/loading-state";
import type { RefLike } from "../CreateWorktreeDialog.logic";
import { GitManagerBranchesSidebar } from "./branches/GitManagerBranchesSidebar";
import { GitManagerReflogView } from "./reflog/GitManagerReflogView";
import {
  type BranchMenuActionId,
  type GitManagerBranchMenuContext,
  GitManagerBranchWorktreeDialog,
  type GitManagerReviewLauncher,
} from "./branches/GitManagerBranchContextMenu";
import { GUARD_BRANCH_CREATE, GUARD_MERGE } from "./gitManagerGuardOperations";
import { GitManagerSetUpstreamDialog } from "./dialogs/GitManagerSetUpstreamDialog";
import { GitManagerCreatePullRequestDialog } from "./provider/GitManagerCreatePullRequestDialog";
import { GitManagerMergeDialog } from "./merge/GitManagerMergeDialog";
import { newBranchDialog } from "./toolbar/branchCreateBase";
import {
  resolveRemoteBranchName,
  resolveUpstreamRemote,
  splitRemoteBranchRef,
} from "./toolbar/remoteBranchRef";
import { hasMergeSource } from "./merge/GitManagerMergeDialog.logic";
import { resolveStashIndex } from "./stash/GitManagerStashList.logic";
import { GitManagerStashView, type GitManagerStashCreateInput } from "./stash/GitManagerStashView";
import {
  resolveGitManagerAvailability,
  resolveGitManagerCapabilityDisabledReasons,
  type GitManagerAvailability,
} from "./gitManagerAvailability";
import { GitManagerChangesView } from "./changes/GitManagerChangesView";
import { GitManagerImageDiffModeProvider } from "./diff/GitManagerImageDiffModeContext";
import {
  type GitManagerBranchRefTarget,
  GitManagerHistoryView,
  type GitManagerHistoryAction,
  type GitManagerHistoryScope,
} from "./history/GitManagerHistoryView";
import { GitManagerPullRequestPanel } from "./provider/GitManagerPullRequestPanel";
import { resolveStatusChangeRequestPresentation } from "./provider/GitManagerPullRequestPanel.logic";
import { GitManagerToolbar } from "./GitManagerToolbar";
import { GitManagerMultiCommitOperationDialog } from "./rewrite/GitManagerMultiCommitOperationDialog";
import {
  GitManagerResetDialog,
  type GitManagerResetConfirmOptions,
  type GitManagerResetMode,
} from "./rewrite/GitManagerResetDialog";
import {
  advanceMultiCommitOperation,
  type GitManagerMultiCommitEvent,
  type GitManagerMultiCommitKind,
  type GitManagerMultiCommitState,
} from "./rewrite/gitManagerMultiCommitOperation.logic";
import { GitManagerTagDialog } from "./tags/GitManagerTagDialog";
import { GitManagerTagsView, type GitManagerTagRowAction } from "./tags/GitManagerTagsView";
import { GitManagerOperationBanner } from "./toolbar/GitManagerOperationBanner";
import { GitSignInPrompt } from "../gitSignIn/GitSignInPrompt";
import { useCheckoutStatusRereads } from "./useCheckoutStatusRereads";
import { useGitManagerOperationRunner } from "./useGitManagerOperationRunner";
import { GitManagerRepositoryUnavailable } from "./GitManagerRepositoryUnavailable";
import { GitManagerRepoOverviewView } from "./overview/GitManagerRepoOverviewView";
import { GitManagerWorktreesView } from "./worktrees/GitManagerWorktreesView";
import {
  GitManagerCommandSearch,
  type GitManagerCommandAction,
} from "./command/GitManagerCommandSearch";
import { resolveSyncState, type SyncState } from "./toolbar/syncButton.logic";
import { GitManagerUndoDialog, type GitManagerUndoResetMode } from "./undo/GitManagerUndoDialog";
import {
  gitManagerRepositoryUnavailableCopy,
  resolveGitManagerRepositoryUnavailable,
  type RepositoryUnavailable,
} from "./gitManagerRepositoryAvailability";

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

const EMPTY_WORKTREES: ReadonlyArray<VcsWorktreeDescriptor> = Object.freeze([]);
const EMPTY_ADOPTED_STATUSES: ReadonlyArray<VcsAdoptedWorktreeStatus> = Object.freeze([]);
const EMPTY_REFS_WORKTREES: ReadonlyArray<GitManagerWorktreeEntry> = Object.freeze([]);
const EMPTY_REFS: ReadonlyArray<GitManagerRefEntry> = Object.freeze([]);
const EMPTY_STASHES: ReadonlyArray<GitManagerStashEntry> = Object.freeze([]);
const EMPTY_CONFLICT_PATHS: ReadonlyArray<string> = Object.freeze([]);
const EMPTY_TAG_NAMES: ReadonlyArray<string> = Object.freeze([]);
const EMPTY_TAGS: ReadonlyArray<GitManagerRefEntry> = Object.freeze([]);
const EMPTY_REMOTES: ReadonlyArray<string> = Object.freeze([]);
const EMPTY_EDITORS: ReadonlyArray<EditorId> = Object.freeze([]);
const BRANCHES_SIDEBAR_WIDTH_KEY = "bibcode:git-manager-branches-width";
const BRANCHES_SIDEBAR_DEFAULT_WIDTH = 240;
const BRANCHES_SIDEBAR_MIN_WIDTH = 180;
const BRANCHES_SIDEBAR_MAX_WIDTH = 480;
const BRANCHES_SIDEBAR_MAIN_RESERVED_WIDTH = 320;
const BRANCHES_SIDEBAR_KEYBOARD_STEP = 16;
const MANUAL_REFRESH_PULSE_MS = 450;

interface GitManagerInlineBranchesPaneProps {
  readonly branchesSidebarMaxWidth: number;
  readonly branchDisabledReason: string | null;
  readonly branchMenuContext: GitManagerBranchMenuContext;
  readonly localBranches: ReadonlyArray<GitManagerRefEntry>;
  readonly refsPending: boolean;
  readonly remoteBranches: ReadonlyArray<GitManagerRefEntry>;
  readonly selectedWorktreeCwd: string;
  readonly onBranchMenuAction: (
    action: BranchMenuActionId,
    branch: GitManagerRefEntry,
    isRemote: boolean,
  ) => void;
  readonly onCreateBranch: () => void;
  readonly onDeleteBranch: (ref: GitManagerRefEntry) => void;
  readonly onDeleteRemoteBranch: (ref: GitManagerRefEntry) => void;
  readonly onSelectBranch: (ref: GitManagerRefEntry, isRemote: boolean) => void;
  readonly onSwitchWorktree: (cwd: string) => void;
  readonly onToggleOpen: () => void;
}

/**
 * Owns `useResizableWidth` for the inline branches sidebar so hiding the sidebar or entering
 * narrow overlay mode unmounts the hook and runs its pointer/body-style cleanup automatically.
 */
const GitManagerInlineBranchesPane = memo(function GitManagerInlineBranchesPane({
  branchesSidebarMaxWidth,
  branchDisabledReason,
  branchMenuContext,
  localBranches,
  refsPending,
  remoteBranches,
  selectedWorktreeCwd,
  onBranchMenuAction,
  onCreateBranch,
  onDeleteBranch,
  onDeleteRemoteBranch,
  onSelectBranch,
  onSwitchWorktree,
  onToggleOpen,
}: GitManagerInlineBranchesPaneProps) {
  const branchesSidebarId = useId();
  const { width, handlers, commitWidth } = useResizableWidth({
    storageKey: BRANCHES_SIDEBAR_WIDTH_KEY,
    defaultWidth: BRANCHES_SIDEBAR_DEFAULT_WIDTH,
    minWidth: BRANCHES_SIDEBAR_MIN_WIDTH,
    maxWidth: branchesSidebarMaxWidth,
    edge: "right",
  });
  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const next =
        event.key === "ArrowLeft"
          ? width - BRANCHES_SIDEBAR_KEYBOARD_STEP
          : event.key === "ArrowRight"
            ? width + BRANCHES_SIDEBAR_KEYBOARD_STEP
            : event.key === "Home"
              ? BRANCHES_SIDEBAR_MIN_WIDTH
              : event.key === "End"
                ? branchesSidebarMaxWidth
                : null;
      if (next === null) return;
      event.preventDefault();
      commitWidth(next);
    },
    [branchesSidebarMaxWidth, commitWidth, width],
  );
  const handleReset = useCallback(() => {
    commitWidth(BRANCHES_SIDEBAR_DEFAULT_WIDTH);
  }, [commitWidth]);

  return (
    <>
      <GitManagerBranchesSidebar
        branchDisabledReason={branchDisabledReason}
        branchMenuContext={branchMenuContext}
        id={branchesSidebarId}
        localBranches={localBranches}
        open
        overlay={false}
        refsPending={refsPending}
        remoteBranches={remoteBranches}
        selectedWorktreeCwd={selectedWorktreeCwd}
        width={width}
        onBranchMenuAction={onBranchMenuAction}
        onCreateBranch={onCreateBranch}
        onDeleteBranch={onDeleteBranch}
        onDeleteRemoteBranch={onDeleteRemoteBranch}
        onSelectBranch={onSelectBranch}
        onSwitchWorktree={onSwitchWorktree}
        onToggleOpen={onToggleOpen}
      />
      <div
        role="separator"
        tabIndex={0}
        aria-controls={branchesSidebarId}
        aria-label="Resize branches sidebar"
        aria-orientation="vertical"
        aria-valuemin={BRANCHES_SIDEBAR_MIN_WIDTH}
        aria-valuemax={branchesSidebarMaxWidth}
        aria-valuenow={width}
        title="Drag to resize. Double-click to reset."
        className="group/separator relative z-10 -mx-1 w-2 shrink-0 cursor-col-resize touch-none select-none outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
        {...handlers}
        onKeyDown={handleKeyDown}
        onDoubleClick={handleReset}
      >
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 transition-colors group-hover/separator:bg-ring group-focus-visible/separator:bg-ring group-active/separator:bg-ring"
        />
      </div>
    </>
  );
});
const STASH_MUTATION_OPERATIONS = new Set(["stash-apply", "stash-pop", "stash-drop"]);
const isGitManagerOperationError = Schema.is(GitManagerOperationError);

type ResumableInProgressOperation = Omit<GitManagerInProgressOperation, "kind"> & {
  readonly kind: "merge" | "rebase" | "cherry-pick" | "revert";
};

function asResumableOperation(
  operation: GitManagerInProgressOperation | null,
): ResumableInProgressOperation | null {
  if (operation === null || operation.kind === "squash") return null;
  return { ...operation, kind: operation.kind };
}

function asMultiCommitKind(
  operation: GitManagerInProgressOperation | null,
): GitManagerMultiCommitKind | null {
  if (operation === null || operation.kind === "revert") return null;
  return operation.kind;
}

function createMultiCommitState(
  kind: GitManagerMultiCommitKind,
  step: GitManagerMultiCommitState["step"],
  selectedShas: ReadonlyArray<string>,
): GitManagerMultiCommitState {
  return {
    step,
    kind,
    selectedShas,
    selectedBranch: null,
    conflicts: [],
    continueBlocked: null,
    originalBranchTip: null,
    operationEvent: null,
    operationStartedExternally: false,
    abortRequested: false,
  };
}

interface PendingRebaseTarget {
  readonly base: string | null;
  readonly targetBranch: string | null;
  readonly targetTipSha: string | null;
  readonly checkoutCwd: string;
}

interface SetUpstreamTarget {
  readonly name: string;
  readonly fullName?: string | undefined;
  readonly checkoutCwd: string;
  readonly fallbackBranch: GitManagerRefEntry;
}

function resolveStaleRebaseConfirmationReason(
  target: PendingRebaseTarget | null,
  live: {
    readonly cwd: string;
    readonly currentBranchName: string | null;
    readonly liveHeadSha: string | null;
  },
): string | null {
  if (target === null) return null;
  if (live.cwd !== target.checkoutCwd) {
    return "Active worktree changed while the rebase confirmation was open. Cancel and restart rebase from the current worktree.";
  }
  if (live.currentBranchName !== target.targetBranch) {
    return target.targetBranch !== null
      ? `Checked-out branch changed from ${target.targetBranch} while the rebase confirmation was open. Cancel and restart rebase if you still intend to rewrite ${target.targetBranch}.`
      : "Checked-out branch changed while the rebase confirmation was open. Cancel and restart rebase.";
  }
  if (live.liveHeadSha !== target.targetTipSha) {
    return "Branch tip changed while the rebase confirmation was open. Cancel and review the latest commits before rebasing.";
  }
  return null;
}

export interface GitManagerPanelProps {
  readonly projectRef: ScopedProjectRef;
  readonly reviewLauncher?: GitManagerReviewLauncher | undefined;
  readonly onOpenCheckoutFile?: ((checkoutCwd: string, relativePath: string) => void) | undefined;
  readonly openCheckoutFileDisabledReason?: ((checkoutCwd: string) => string | null) | undefined;
  readonly onOpenThread?: ((threadRef: ScopedThreadRef) => void) | undefined;
  readonly onOpenProject?: ((projectRef: ScopedProjectRef) => void) | undefined;
  readonly onOpenPullRequestsSurface?: ((projectRef: ScopedProjectRef) => void) | undefined;
  readonly onOpenPullRequest?:
    | ((target: {
        readonly number: number;
        readonly provider: SourceControlProviderKind;
        readonly cwd: string;
      }) => void)
    | undefined;
}

interface GitManagerUnavailableStateProps {
  readonly reason: string;
}

const GitManagerUnavailableState = memo(function GitManagerUnavailableState({
  reason,
}: GitManagerUnavailableStateProps) {
  return (
    <section
      aria-live="polite"
      className="flex min-h-0 flex-1 items-center justify-center p-6"
      data-testid="git-manager-unavailable"
    >
      <div className="max-w-md rounded-xl border border-border/70 bg-card/30 px-5 py-4 text-center">
        <GitBranchIcon aria-hidden="true" className="mx-auto mb-3 size-5 text-muted-foreground" />
        <h1 className="text-balance text-sm font-medium text-foreground">
          Git Manager Unavailable
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">{reason}</p>
      </div>
    </section>
  );
});

function unavailableReason(
  availability: Exclude<GitManagerAvailability, { readonly kind: "ready" }>,
): string {
  return availability.kind === "unsupported"
    ? `This environment does not support the Git Manager. Missing capability: ${availability.missingCapability}.`
    : availability.reason;
}

function selectedCheckoutCwd(
  storedCwd: string | null,
  mainCheckoutCwd: string,
  worktrees: ReadonlyArray<VcsWorktreeDescriptor>,
  catalogLoaded: boolean,
): string {
  if (storedCwd === null || storedCwd === mainCheckoutCwd) return mainCheckoutCwd;
  if (!catalogLoaded) return storedCwd;
  return worktrees.some((worktree) => worktree.path === storedCwd) ? storedCwd : mainCheckoutCwd;
}

interface GitManagerTabTransitionBaseline {
  readonly checkout: string;
  readonly inputs: GitManagerTabTransitionInputs;
}

interface GitManagerRepositorySurfacesProps {
  readonly repositoryUnavailable: RepositoryUnavailable;
  readonly mainCheckoutCwd: string;
  readonly worktrees: ReadonlyArray<VcsWorktreeDescriptor>;
  readonly adoptedStatuses: ReadonlyArray<VcsAdoptedWorktreeStatus>;
  readonly catalogPending: boolean;
  readonly catalogError: string | null;
  readonly onRefreshCatalog: () => void;
  readonly onQuiesceRemovalPath: (path: string | null) => Promise<void>;
  readonly scope: {
    readonly environmentId: ScopedProjectRef["environmentId"];
    readonly cwd: string;
  };
  readonly projectRef: ScopedProjectRef;
  readonly signalGeneration: number | null;
  /** True while the live signal is expected but has not delivered its first generation. */
  readonly signalPending: boolean;
  readonly commitOperationsDisabledReason: string | null;
  readonly branchSyncDisabledReason: string | null;
  readonly stashMergeDisabledReason: string | null;
  readonly overviewBranchSyncDisabledReason: string | null;
  readonly overviewStashMergeDisabledReason: string | null;
  /** The environment can merge into a branch that is not checked out. */
  readonly mergeIntoDisabledReason: string | null;
  readonly rewriteDisabledReason: string | null;
  readonly tagDisabledReason: string | null;
  readonly pullRequestsDisabledReason: string | null;
  readonly liveSignalDisabledReason: string | null;
  readonly commitSearchDisabledReason: string | null;
  readonly setUpstreamDisabledReason: string | null;
  readonly branchCompareDisabledReason: string | null;
  readonly worktreeLifecycleDisabledReason: string | null;
  readonly stashKeepIndexDisabledReason: string | null;
  readonly reflogDisabledReason: string | null;
  readonly reflogCapabilityAvailable: boolean;
  readonly repoOverviewDisabledReason: string | null;
  readonly codeReviewDisabledReason: string | null;
  readonly reviewLauncher: GitManagerReviewLauncher | null;
  readonly activeTab: GitManagerTab;
  readonly tabTransitionBaselineRef: RefObject<GitManagerTabTransitionBaseline | null>;
  readonly onSelectedWorktreeChange: (cwd: string) => void;
  readonly onTabChange: (value: string | number | null) => void;
  readonly onOpenCheckoutFile?: ((checkoutCwd: string, relativePath: string) => void) | undefined;
  readonly openCheckoutFileDisabledReason: string | null;
  readonly onOpenWorktreeInEditor: (path: string) => void;
  readonly openWorktreeInEditorDisabledReason: string | null;
  readonly onOpenThread?: ((threadRef: ScopedThreadRef) => void) | undefined;
  readonly onOpenProject?: ((projectRef: ScopedProjectRef) => void) | undefined;
  readonly onOpenPullRequestsSurface?: ((projectRef: ScopedProjectRef) => void) | undefined;
  readonly onOpenPullRequest?:
    | ((target: {
        readonly number: number;
        readonly provider: SourceControlProviderKind;
        readonly cwd: string;
      }) => void)
    | undefined;
}

const GitManagerRepositorySurfaces = memo(function GitManagerRepositorySurfaces({
  mainCheckoutCwd,
  worktrees,
  adoptedStatuses,
  catalogPending,
  catalogError,
  onRefreshCatalog,
  onQuiesceRemovalPath,
  scope,
  projectRef,
  repositoryUnavailable,
  signalGeneration,
  signalPending,
  commitOperationsDisabledReason,
  branchSyncDisabledReason,
  stashMergeDisabledReason,
  overviewBranchSyncDisabledReason,
  overviewStashMergeDisabledReason,
  mergeIntoDisabledReason,
  rewriteDisabledReason,
  tagDisabledReason,
  pullRequestsDisabledReason,
  liveSignalDisabledReason,
  commitSearchDisabledReason,
  setUpstreamDisabledReason,
  branchCompareDisabledReason,
  worktreeLifecycleDisabledReason,
  stashKeepIndexDisabledReason,
  reflogDisabledReason,
  reflogCapabilityAvailable,
  repoOverviewDisabledReason,
  codeReviewDisabledReason,
  reviewLauncher,
  activeTab,
  tabTransitionBaselineRef,
  onSelectedWorktreeChange,
  onTabChange,
  onOpenCheckoutFile,
  openCheckoutFileDisabledReason,
  onOpenWorktreeInEditor,
  openWorktreeInEditorDisabledReason,
  onOpenThread,
  onOpenProject,
  onOpenPullRequestsSurface,
  onOpenPullRequest,
}: GitManagerRepositorySurfacesProps) {
  const { environmentId, cwd } = scope;
  const { retrying, onRetry } = useCheckoutStatusRereads(scope);
  const { projectId } = projectRef;
  const storeKey = projectKey(projectRef);
  const selectSelectedStashSha = useCallback(
    (state: ReturnType<typeof useGitManagerStore.getState>) =>
      state.byProjectKey[storeKey]?.selectedStashSha ??
      DEFAULT_GIT_MANAGER_VIEW_STATE.selectedStashSha,
    [storeKey],
  );
  const selectCollapsedTagSections = useCallback(
    (state: ReturnType<typeof useGitManagerStore.getState>) =>
      state.byProjectKey[storeKey]?.collapsedTagSections ??
      DEFAULT_GIT_MANAGER_VIEW_STATE.collapsedTagSections,
    [storeKey],
  );
  const selectSelectedFilePath = useCallback(
    (state: ReturnType<typeof useGitManagerStore.getState>) =>
      state.byProjectKey[storeKey]?.selectedFilePath ??
      DEFAULT_GIT_MANAGER_VIEW_STATE.selectedFilePath,
    [storeKey],
  );
  const selectProviderPaneOpen = useCallback(
    (state: ReturnType<typeof useGitManagerStore.getState>) =>
      state.byProjectKey[storeKey]?.providerPaneOpen ??
      DEFAULT_GIT_MANAGER_VIEW_STATE.providerPaneOpen,
    [storeKey],
  );
  const selectRecentRef = useCallback(
    (state: ReturnType<typeof useGitManagerStore.getState>) =>
      state.byProjectKey[storeKey]?.selectedRef ?? DEFAULT_GIT_MANAGER_VIEW_STATE.selectedRef,
    [storeKey],
  );
  const selectedStashSha = useGitManagerStore(selectSelectedStashSha);
  const collapsedTagSections = useGitManagerStore(selectCollapsedTagSections);
  const setTagSectionCollapsed = useGitManagerStore((state) => state.setTagSectionCollapsed);
  const handleTagSectionCollapsedChange = useCallback(
    (section: string, collapsed: boolean) => setTagSectionCollapsed(projectRef, section, collapsed),
    [projectRef, setTagSectionCollapsed],
  );
  const selectedFilePath = useGitManagerStore(selectSelectedFilePath);
  const providerPaneOpen = useGitManagerStore(selectProviderPaneOpen);
  const recentRef = useGitManagerStore(selectRecentRef);
  const setSelectedStash = useGitManagerStore((state) => state.setSelectedStash);
  const setSelectedFile = useGitManagerStore((state) => state.setSelectedFile);
  const setProviderPaneOpen = useGitManagerStore((state) => state.setProviderPaneOpen);
  const setSelectedRef = useGitManagerStore((state) => state.setSelectedRef);
  const panelRef = useRef<HTMLDivElement>(null);
  const toolbarHeaderRef = useRef<HTMLElement>(null);
  const [commandSearchOpen, setCommandSearchOpen] = useState(false);
  const undoSessionCounterRef = useRef(0);
  const [undoDialogSession, setUndoDialogSession] = useState<{
    readonly sessionToken: number;
    readonly scopeKey: string;
    readonly cwd: string;
    readonly branch: string | null;
    readonly headSha: string | null;
  } | null>(null);
  const [undoAttemptSessionToken, setUndoAttemptSessionToken] = useState<number | null>(null);
  const [undoResetError, setUndoResetError] = useState<{
    readonly sessionToken: number;
    readonly code: string | null;
    readonly message: string;
  } | null>(null);
  const [panelWidth, setPanelWidth] = useState<number | null>(null);
  useLayoutEffect(() => {
    const element = panelRef.current;
    if (element === null) return;
    const measure = () => {
      const width = element.clientWidth;
      if (width > 0) {
        setPanelWidth((current) => (current === width ? current : width));
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const isNarrow = panelWidth !== null && panelWidth > 0 && panelWidth < 640;
  const [branchesSidebarOverride, setBranchesSidebarOverride] = useState<boolean | null>(null);
  const branchesSidebarOpen = branchesSidebarOverride ?? !isNarrow;
  const branchesSidebarMaxWidth =
    panelWidth !== null && panelWidth > 0
      ? Math.max(
          BRANCHES_SIDEBAR_MIN_WIDTH,
          Math.min(
            BRANCHES_SIDEBAR_MAX_WIDTH,
            Math.floor(panelWidth) - BRANCHES_SIDEBAR_MAIN_RESERVED_WIDTH,
          ),
        )
      : BRANCHES_SIDEBAR_MAX_WIDTH;
  const [historyRefreshEpoch, setHistoryRefreshEpoch] = useState(0);
  const [manualRefreshPulse, setManualRefreshPulse] = useState(false);
  const manualRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (manualRefreshTimerRef.current !== null) {
        clearTimeout(manualRefreshTimerRef.current);
      }
    };
  }, []);
  const [switchTarget, setSwitchTarget] = useState<{
    readonly branch: GitManagerRefEntry;
    readonly isRemote: boolean;
  } | null>(null);
  const [historySelectedBranch, setHistorySelectedBranch] =
    useState<GitManagerBranchRefTarget | null>(null);
  const [compareTargetBranch, setCompareTargetBranch] = useState<GitManagerBranchRefTarget | null>(
    null,
  );
  const [compareRefreshEpoch, setCompareRefreshEpoch] = useState(0);
  const [historyScope, setHistoryScope] = useState<GitManagerHistoryScope>("branch");
  const [worktreeDialogBranchRef, setWorktreeDialogBranchRef] = useState<RefLike | null>(null);
  const [setUpstreamTarget, setSetUpstreamTarget] = useState<SetUpstreamTarget | null>(null);
  const [mergeRequestOpen, setMergeRequestOpen] = useState(false);
  const [mergeRequestSourceBranch, setMergeRequestSourceBranch] = useState<string | null>(null);
  const lastNonOverviewTabRef = useRef<Exclude<GitManagerTab, "overview">>("history");
  useLayoutEffect(() => {
    if (activeTab !== "overview") {
      lastNonOverviewTabRef.current = activeTab;
    }
  }, [activeTab]);
  const handleToggleRepoOverview = useCallback(() => {
    if (activeTab === "overview") {
      onTabChange(lastNonOverviewTabRef.current);
    } else {
      onTabChange("overview");
    }
  }, [activeTab, onTabChange]);
  const handleCloseRepoOverview = useCallback(() => {
    onTabChange(lastNonOverviewTabRef.current);
  }, [onTabChange]);
  const handleOpenProjectFromOverview = useCallback(
    (targetRef: ScopedProjectRef) => {
      onTabChange(lastNonOverviewTabRef.current);
      onOpenProject?.(targetRef);
    },
    [onOpenProject, onTabChange],
  );
  const handleOpenPullRequestsFromOverview = useCallback(() => {
    if (onOpenPullRequestsSurface !== undefined) {
      onOpenPullRequestsSurface(projectRef);
      return;
    }
    setProviderPaneOpen(projectRef, true);
    onTabChange(lastNonOverviewTabRef.current);
  }, [onOpenPullRequestsSurface, onTabChange, projectRef, setProviderPaneOpen]);

  const stashTabActive = activeTab === "stash";
  const reflogTabActive = activeTab === "reflog";
  const refsAtom = useMemo(
    () =>
      gitManagerEnvironment.getRefs?.({
        environmentId,
        input: { cwd },
      }) ?? null,
    [cwd, environmentId],
  );
  const statusAtom = useMemo(
    () => vcsEnvironment.status({ environmentId, input: { cwd } }),
    [cwd, environmentId],
  );
  // The stash list costs one reflog read plus one `git stash show` per entry,
  // so it is read only while the Stash tab is active.
  const stashesAtom = useMemo(
    () =>
      !stashTabActive || stashMergeDisabledReason !== null
        ? null
        : (gitManagerEnvironment.getStashes?.({
            environmentId,
            input: { cwd },
          }) ?? null),
    [cwd, environmentId, stashMergeDisabledReason, stashTabActive],
  );
  const reflogAtom = useMemo(
    () =>
      !reflogTabActive || reflogDisabledReason !== null || repositoryUnavailable !== null
        ? null
        : (gitManagerEnvironment.getReflog?.({
            environmentId,
            input: { cwd },
          }) ?? null),
    [cwd, environmentId, reflogDisabledReason, reflogTabActive, repositoryUnavailable],
  );
  const refsQuery = useEnvironmentQuery(refsAtom);
  const statusQuery = useEnvironmentQuery(statusAtom);
  const undoCommit = useAtomCommand(gitManagerEnvironment.undoCommit, { reportFailure: false });
  // The toggle and the provider pane name requests from this one answer: neutral
  // until status names the host (a failed read without an earlier answer included).
  const statusLoaded = statusQuery.data !== null;
  const sourceControlProvider = statusQuery.data?.sourceControlProvider ?? null;
  const changeRequest = resolveStatusChangeRequestPresentation(sourceControlProvider, statusLoaded);
  const stashesQuery = useEnvironmentQuery(stashesAtom);
  const reflogQuery = useEnvironmentQuery(reflogAtom);
  // Manual Refresh/Retry use refresh; automatic reads (signals, finished operations) revalidate.
  const refreshRefs = refsQuery.refresh;
  const revalidateRefs = refsQuery.revalidate;
  const refsPending = refsQuery.isPending;
  const revalidateStashes = stashesQuery.revalidate;
  const revalidateReflog = reflogQuery.revalidate;
  const refreshStatus = statusQuery.refresh;
  const revalidateStatus = statusQuery.revalidate;
  const checkout = `${environmentId}\u0000${cwd}`;
  const repositoryReadable = statusQuery.error === null && statusQuery.data?.isRepo === true;
  const refsFailure = refsQuery.emission?._tag === "Failure" ? refsQuery.emission.cause : null;
  const [unavailableRefsFailure, setUnavailableRefsFailure] = useState<{
    readonly checkout: string;
    readonly cause: Cause.Cause<unknown>;
  } | null>(null);
  if (
    repositoryUnavailable !== null &&
    refsFailure !== null &&
    (unavailableRefsFailure?.checkout !== checkout || unavailableRefsFailure.cause !== refsFailure)
  ) {
    setUnavailableRefsFailure({ checkout, cause: refsFailure });
  }
  // Keep the failed observation above the tabs so entering Changes mid-recovery cannot
  // present it as current. Transport cut-offs still need their explicit Retry.
  const refsRecovering =
    repositoryReadable &&
    refsFailure !== null &&
    !refsQuery.requiresRetry &&
    !Cause.hasInterruptsOnly(refsFailure) &&
    !isQueryTransportCutoff(Cause.squash(refsFailure)) &&
    unavailableRefsFailure?.checkout === checkout &&
    unavailableRefsFailure.cause === refsFailure;
  // This is the sole owner of signal/recovery-driven refs revalidation. The first generation
  // per checkout/subscription re-reads only idle refs; an in-flight read covers it.
  // Every later step, including 0 -> 1, re-reads refs so History sees changed commits.
  const refsSignalGenerationRef = useRef<{
    readonly environmentId: typeof environmentId;
    readonly cwd: string;
    readonly generation: number | null;
    readonly unavailable: boolean;
  } | null>(null);
  useEffect(() => {
    const baseline = refsSignalGenerationRef.current;
    const previous =
      baseline?.cwd === cwd && baseline.environmentId === environmentId ? baseline : null;
    const recovered = previous?.unavailable === true && repositoryReadable;
    refsSignalGenerationRef.current = {
      environmentId,
      cwd,
      generation: signalGeneration,
      unavailable:
        repositoryUnavailable !== null || (previous?.unavailable === true && !repositoryReadable),
    };
    if (repositoryUnavailable !== null) return;
    const signalChanged =
      signalGeneration !== null &&
      (previous?.generation == null ? !refsPending : signalGeneration !== previous.generation);
    // A repair and its signal may arrive together; one read covers both.
    if (recovered || signalChanged) revalidateRefs();
  }, [
    cwd,
    environmentId,
    refsPending,
    repositoryReadable,
    repositoryUnavailable,
    revalidateRefs,
    signalGeneration,
  ]);

  // Mounting (including recovery) reads the list. Only later signal steps while
  // this checkout's query is mounted need an additional read.
  const stashesEnabled = stashTabActive && stashMergeDisabledReason === null;
  const stashSignalGenerationRef = useRef<{
    readonly checkout: string;
    readonly generation: number | null;
  } | null>(null);
  useEffect(() => {
    const baseline = stashSignalGenerationRef.current;
    const previous = baseline?.checkout === checkout ? baseline.generation : null;
    stashSignalGenerationRef.current = {
      checkout,
      generation: stashesEnabled ? signalGeneration : null,
    };
    if (!stashesEnabled || previous === null || signalGeneration === null) return;
    if (signalGeneration !== previous) revalidateStashes();
  }, [checkout, revalidateStashes, signalGeneration, stashesEnabled]);

  const reflogEnabled =
    reflogTabActive && reflogDisabledReason === null && repositoryUnavailable === null;
  const reflogSignalGenerationRef = useRef<{
    readonly checkout: string;
    readonly generation: number | null;
  } | null>(null);
  useEffect(() => {
    const baseline = reflogSignalGenerationRef.current;
    const previous = baseline?.checkout === checkout ? baseline.generation : null;
    reflogSignalGenerationRef.current = {
      checkout,
      generation: reflogEnabled ? signalGeneration : null,
    };
    if (!reflogEnabled || previous === null || signalGeneration === null) return;
    if (signalGeneration !== previous) revalidateReflog();
  }, [checkout, reflogEnabled, revalidateReflog, signalGeneration]);

  const snapshot: GitManagerRefsSnapshot | null = refsQuery.data ?? null;
  const localBranches = snapshot?.localBranches ?? EMPTY_REFS;
  const currentBranch = localBranches.find((branch) => branch.current) ?? null;
  const currentBranchName = currentBranch?.name ?? null;
  const liveHeadSha = currentBranch?.tipSha ?? snapshot?.detachedSha ?? null;
  const rebaseBlockedReason =
    currentBranch?.blocked.find((reason) => reason.operation === "rebase") ?? null;
  const liveSetUpstreamBranch = useMemo(() => {
    if (setUpstreamTarget === null || cwd !== setUpstreamTarget.checkoutCwd) return null;
    return (
      localBranches.find((branch) =>
        setUpstreamTarget.fullName !== undefined
          ? (branch.fullName ?? `refs/heads/${branch.name}`) === setUpstreamTarget.fullName
          : branch.name === setUpstreamTarget.name,
      ) ?? null
    );
  }, [cwd, localBranches, setUpstreamTarget]);
  const setUpstreamBranch =
    setUpstreamTarget === null ? null : (liveSetUpstreamBranch ?? setUpstreamTarget.fallbackBranch);
  const setUpstreamUnavailableReason =
    setUpstreamTarget === null
      ? null
      : cwd !== setUpstreamTarget.checkoutCwd
        ? "Active worktree changed while the upstream dialog was open. Close and reopen the dialog from the current worktree."
        : snapshot !== null && liveSetUpstreamBranch === null
          ? `Branch ${setUpstreamTarget.name} is no longer available.`
          : null;
  const stashes = stashesQuery.data ?? EMPTY_STASHES;
  const repositoryBlockedReasons = useMemo(
    () => localBranches.flatMap((branch) => branch.blocked),
    [localBranches],
  );
  const stashBlockedReasons = useMemo(
    () =>
      repositoryBlockedReasons.filter((reason) => STASH_MUTATION_OPERATIONS.has(reason.operation)),
    [repositoryBlockedReasons],
  );
  const inProgressBlocked =
    repositoryBlockedReasons.find((reason) => reason.code === "merge-in-progress") ?? null;
  const continueBlocked =
    repositoryBlockedReasons.find((reason) => reason.operation === "continue") ?? null;
  const inProgressOperation = snapshot?.inProgressOperation ?? null;
  const mergePending = snapshot === null ? null : inProgressOperation?.kind === "merge";
  const workingTree = resolveGitManagerWorkingTree(statusQuery.data);
  const statusDataRef = useRef(statusQuery.data);
  const suppressCleanTabTransitionRef = useRef<{
    readonly checkout: string;
    readonly baselineStatus: typeof statusQuery.data;
  } | null>(null);
  const clearUndoCleanTabSuppression = useCallback(() => {
    suppressCleanTabTransitionRef.current = null;
  }, []);
  const previousActiveTabRef = useRef(activeTab);
  useEffect(() => {
    if (previousActiveTabRef.current !== activeTab) {
      previousActiveTabRef.current = activeTab;
      suppressCleanTabTransitionRef.current = null;
    }
  }, [activeTab]);
  useLayoutEffect(() => {
    statusDataRef.current = statusQuery.data;
  }, [statusQuery.data]);
  // The tab moves only on a transition of these inputs (see resolveGitManagerTabTransition):
  // a checkout that becomes clean moves to History, and a merge that appears moves to
  // Changes. Another project or checkout starts a new baseline, like opening the panel. The
  // selected tab is read from the store when a transition happens instead of being a
  // dependency, so a manual pick never triggers a move; a Git failure and its recovery never
  // move it either. (useEffectEvent would do, but react-dom 19.2 never refreshes an Effect
  // Event declared in a memo component, so it would read a stale tab.)
  useEffect(() => {
    const checkout = `${storeKey}\u0000${cwd}`;
    const baseline = tabTransitionBaselineRef.current;
    const previous = baseline?.checkout === checkout ? baseline.inputs : null;
    const next = resolveGitManagerTabTransitionBaseline(previous, { mergePending, workingTree });
    tabTransitionBaselineRef.current = { checkout, inputs: next };
    const currentTab = useGitManagerStore.getState().selectViewState(projectRef).activeTab;
    const tab = resolveGitManagerTabTransition(previous, next, currentTab);

    const pendingSuppress = suppressCleanTabTransitionRef.current;
    if (pendingSuppress !== null) {
      if (pendingSuppress.checkout !== checkout || currentTab !== "changes") {
        suppressCleanTabTransitionRef.current = null;
      } else if (
        workingTree === "clean" &&
        (tab === "history" || statusQuery.data !== pendingSuppress.baselineStatus)
      ) {
        suppressCleanTabTransitionRef.current = null;
        if (tab === "history") return;
      } else if (tab === "history") {
        suppressCleanTabTransitionRef.current = null;
        return;
      }
    }

    if (tab !== null && tab !== currentTab) onTabChange(tab);
  }, [
    cwd,
    mergePending,
    onTabChange,
    projectRef,
    statusQuery.data,
    storeKey,
    tabTransitionBaselineRef,
    workingTree,
  ]);
  const resumableOperation = asResumableOperation(inProgressOperation);
  const resumableOperationDisabledReason =
    resumableOperation?.kind === "merge" ? stashMergeDisabledReason : rewriteDisabledReason;
  const externalMultiCommitKind = asMultiCommitKind(inProgressOperation);
  const conflictedPaths = snapshot?.conflictedPaths ?? EMPTY_CONFLICT_PATHS;
  const conflicts: ReadonlyArray<GitManagerConflictState> = conflictedPaths.map((path) => ({
    path,
    kind: "binary",
    markerCount: 1,
    resolution: null,
  }));
  const recentNames = useMemo(() => (recentRef === null ? [] : [recentRef]), [recentRef]);

  const [mergeDialogOpen, setMergeDialogOpen] = useState(false);
  // The branch the dialog merges from when opened by "Merge <branch> into…"; null for Merge….
  const [mergeFromBranch, setMergeFromBranch] = useState<string | null>(null);
  const [mergeDialogKey, setMergeDialogKey] = useState(0);
  const [mergeRunning, setMergeRunning] = useState(false);
  const [multiCommitState, setMultiCommitState] = useState<GitManagerMultiCommitState | null>(null);
  const [historyBranchDialog, setHistoryBranchDialog] = useState<GitManagerBranchDialog | null>(
    null,
  );
  const [tagDialog, setTagDialog] = useState<{
    readonly action: "create" | GitManagerTagRowAction;
    readonly tag: string | null;
    readonly targetSha: string | null;
  } | null>(null);
  const resetSessionCounterRef = useRef(0);
  const resetScopeKey = `${environmentId}:${cwd}`;
  const [resetTarget, setResetTarget] = useState<{
    readonly sessionToken: number;
    readonly scopeKey: string;
    readonly sha: string;
    readonly expectedHeadSha: string | null;
    readonly isDirty: boolean | undefined;
    readonly rewindsPushed: boolean | null | undefined;
  } | null>(null);
  const [resetAttemptSessionToken, setResetAttemptSessionToken] = useState<number | null>(null);
  const [resetError, setResetError] = useState<{
    readonly sessionToken: number;
    readonly code: string | null;
    readonly message: string;
  } | null>(null);
  const [resetDiscoveredGuards, setResetDiscoveredGuards] = useState<{
    readonly sessionToken: number;
    readonly scopeKey: string;
    readonly dirty: boolean;
    readonly pushed: boolean;
  } | null>(null);
  const [historyActionMessage, setHistoryActionMessage] = useState<string | null>(null);
  const [trackedCheckout, setTrackedCheckout] = useState(checkout);
  if (trackedCheckout !== checkout) {
    setTrackedCheckout(checkout);
    setCompareTargetBranch(null);
    setHistorySelectedBranch(null);
    setSwitchTarget(null);
    setWorktreeDialogBranchRef(null);
    setHistoryActionMessage(null);
  }
  const [pendingRewriteRequest, setPendingRewriteRequest] =
    useState<GitManagerOperationRequest | null>(null);
  const [pendingRebaseTarget, setPendingRebaseTarget] = useState<PendingRebaseTarget | null>(null);
  const revalidateRepositoryReads = useCallback(() => {
    revalidateRefs();
    if (stashTabActive) revalidateStashes();
    if (reflogTabActive) revalidateReflog();
  }, [reflogTabActive, revalidateReflog, revalidateRefs, revalidateStashes, stashTabActive]);
  const historyBranchDialogOwnsSignInRef = useRef(false);
  const operationRunner = useGitManagerOperationRunner({
    environmentId,
    onOperationSettled: revalidateRepositoryReads,
    onSignInResumed: (request, succeeded) => {
      if (request._tag === "branch-delete" || request._tag === "remote-branch-delete") {
        historyBranchDialogOwnsSignInRef.current = false;
        if (succeeded) setHistoryBranchDialog(null);
      }
    },
  });
  const {
    operationEvent,
    operationError,
    operationRunning,
    signIn,
    lastFailureCode,
    offeredResumeTag,
    setOperationError,
    clearOperationEvent,
    executeOperation: rawExecuteOperation,
    cancelOperation,
  } = operationRunner;
  const executeOperation = useCallback<typeof rawExecuteOperation>(
    (request, onEvent) => {
      suppressCleanTabTransitionRef.current = null;
      return rawExecuteOperation(request, onEvent);
    },
    [rawExecuteOperation],
  );
  const hasConflicts = conflicts.length > 0;
  // Memoized: built inline, this object stops the React Compiler preserving the callbacks below.
  const externalMultiCommitState = useMemo(
    () =>
      externalMultiCommitKind === null || !hasConflicts
        ? null
        : {
            ...createMultiCommitState(externalMultiCommitKind, "show-conflicts", []),
            operationStartedExternally: true,
          },
    [externalMultiCommitKind, hasConflicts],
  );
  const baseMultiCommitState = multiCommitState ?? externalMultiCommitState;
  const presentedMultiCommitState =
    baseMultiCommitState === null
      ? null
      : {
          ...baseMultiCommitState,
          conflicts,
          continueBlocked,
          inProgressOperation,
          refs: localBranches,
          recentNames,
        };
  const presentedMultiCommitStateRef = useRef(presentedMultiCommitState);
  const pendingRewriteRequestRef = useRef(pendingRewriteRequest);
  const pendingRebaseTargetRef = useRef(pendingRebaseTarget);
  const liveRebaseContextRef = useRef({ cwd, currentBranchName, liveHeadSha });
  useLayoutEffect(() => {
    presentedMultiCommitStateRef.current = presentedMultiCommitState;
    pendingRewriteRequestRef.current = pendingRewriteRequest;
    pendingRebaseTargetRef.current = pendingRebaseTarget;
    liveRebaseContextRef.current = { cwd, currentBranchName, liveHeadSha };
  });
  const observeMultiCommitEvent = useCallback((event: GitManagerOperationEvent) => {
    setMultiCommitState((current) => {
      if (current === null) return null;
      const next = advanceMultiCommitOperation(current, event);
      return next.step === null ? null : next;
    });
  }, []);
  const runMultiCommitOperation = useCallback(
    (state: GitManagerMultiCommitState, input: GitManagerOperationRequest) => {
      setHistoryActionMessage(null);
      setPendingRewriteRequest(null);
      setPendingRebaseTarget(null);
      setMultiCommitState(state);
      void executeOperation(input, observeMultiCommitEvent);
    },
    [executeOperation, observeMultiCommitEvent],
  );
  const rewriteNeedsForceWarning =
    currentBranch?.upstream !== null && currentBranch?.upstream !== undefined;
  const startHistoryRewrite = useCallback(
    (
      kind: "squash" | "reorder",
      shas: ReadonlyArray<string>,
      request: GitManagerOperationRequest,
    ) => {
      const state = {
        ...createMultiCommitState(
          kind,
          rewriteNeedsForceWarning ? "warn-force-push" : "show-progress",
          shas,
        ),
        commitsArePushed: rewriteNeedsForceWarning,
      };
      if (rewriteNeedsForceWarning) {
        setPendingRewriteRequest(request);
        setMultiCommitState(state);
        return;
      }
      runMultiCommitOperation(state, request);
    },
    [rewriteNeedsForceWarning, runMultiCommitOperation],
  );
  const handleHistoryAction = useCallback(
    (action: GitManagerHistoryAction) => {
      const operationBase = { cwd, projectId };
      switch (action._tag) {
        case "reset":
          if (rewriteDisabledReason !== null) {
            setHistoryActionMessage(rewriteDisabledReason);
            return;
          }
          resetSessionCounterRef.current += 1;
          setResetAttemptSessionToken(null);
          setResetError(null);
          setResetDiscoveredGuards(null);
          setResetTarget({
            sessionToken: resetSessionCounterRef.current,
            scopeKey: resetScopeKey,
            sha: action.sha,
            expectedHeadSha: liveHeadSha,
            isDirty: snapshot?.isDirty,
            rewindsPushed: undefined,
          });
          return;
        case "revert":
          if (rewriteDisabledReason !== null) {
            setHistoryActionMessage(rewriteDisabledReason);
            return;
          }
          setHistoryActionMessage(null);
          void executeOperation({ _tag: "revert", ...operationBase, sha: action.sha });
          return;
        case "cherry-pick":
          if (rewriteDisabledReason !== null) {
            setHistoryActionMessage(rewriteDisabledReason);
            return;
          }
          runMultiCommitOperation(
            createMultiCommitState("cherry-pick", "show-progress", action.shas),
            { _tag: "cherry-pick", ...operationBase, shas: action.shas as [string, ...string[]] },
          );
          return;
        case "squash":
          if (rewriteDisabledReason !== null) {
            setHistoryActionMessage(rewriteDisabledReason);
            return;
          }
          if (action.shas.length < 2) {
            setHistoryActionMessage("Select at least two commits to squash.");
            return;
          }
          startHistoryRewrite("squash", action.shas, {
            _tag: "squash",
            ...operationBase,
            shas: action.shas as [string, ...string[]],
            message: action.message,
          });
          return;
        case "reorder":
          if (rewriteDisabledReason !== null) {
            setHistoryActionMessage(rewriteDisabledReason);
            return;
          }
          startHistoryRewrite("reorder", action.shas, {
            _tag: "reorder",
            ...operationBase,
            shas: action.shas as [string, ...string[]],
            insertBeforeSha: action.insertBeforeSha,
          });
          return;
        case "prepare-reorder":
          if (rewriteDisabledReason !== null) {
            setHistoryActionMessage(rewriteDisabledReason);
            return;
          }
          setHistoryActionMessage(
            "Drag the selected commit to an insertion line, then drop it to reorder history.",
          );
          return;
        case "create-branch":
          if (branchSyncDisabledReason !== null) {
            setHistoryActionMessage(branchSyncDisabledReason);
            return;
          }
          setHistoryBranchDialog({ kind: "create", baseBranch: null, baseCommit: action.sha });
          return;
        case "create-tag":
          if (tagDisabledReason !== null) {
            setHistoryActionMessage(tagDisabledReason);
            return;
          }
          setTagDialog({ action: "create", tag: null, targetSha: action.sha });
      }
    },
    [
      branchSyncDisabledReason,
      cwd,
      executeOperation,
      liveHeadSha,
      projectId,
      resetScopeKey,
      rewriteDisabledReason,
      runMultiCommitOperation,
      snapshot?.isDirty,
      startHistoryRewrite,
      tagDisabledReason,
    ],
  );
  const openRebaseDialog = useCallback(() => {
    setHistoryActionMessage(null);
    if (rewriteDisabledReason !== null) {
      setHistoryActionMessage(rewriteDisabledReason);
      return;
    }
    setPendingRewriteRequest(null);
    setPendingRebaseTarget({
      base: null,
      targetBranch: currentBranchName,
      targetTipSha: liveHeadSha,
      checkoutCwd: cwd,
    });
    setMultiCommitState({
      ...createMultiCommitState("rebase", "choose-branch", []),
      commitsArePushed: currentBranch?.upstream !== null && currentBranch?.upstream !== undefined,
    });
  }, [currentBranch?.upstream, currentBranchName, cwd, liveHeadSha, rewriteDisabledReason]);
  const cancelMultiCommitOperation = useCallback(() => {
    cancelOperation();
    setPendingRewriteRequest(null);
    setPendingRebaseTarget(null);
    setMultiCommitState((current) =>
      current === null ? null : advanceMultiCommitOperation(current, { _tag: "cancelled" }),
    );
  }, [cancelOperation]);
  const runRebase = useCallback(
    (state: GitManagerMultiCommitState, targetSnapshot?: PendingRebaseTarget | null) => {
      if (rewriteDisabledReason !== null) {
        setHistoryActionMessage(rewriteDisabledReason);
        return;
      }
      const captured = targetSnapshot ?? null;
      const staleReason =
        captured !== null
          ? resolveStaleRebaseConfirmationReason(captured, liveRebaseContextRef.current)
          : null;
      if (staleReason !== null) {
        setHistoryActionMessage(staleReason);
        return;
      }
      const targetBranch = captured?.targetBranch ?? currentBranchName;
      const targetTipSha = captured !== null ? captured.targetTipSha : liveHeadSha;
      const targetCwd = captured?.checkoutCwd ?? cwd;
      if (state.selectedBranch === null || targetBranch === null) return;
      runMultiCommitOperation(state, {
        _tag: "rebase",
        cwd: targetCwd,
        projectId,
        base: state.selectedBranch,
        target: targetBranch,
        expectedBranch: targetBranch,
        ...(targetTipSha !== null ? { expectedHeadSha: targetTipSha } : {}),
      });
    },
    [
      currentBranchName,
      cwd,
      liveHeadSha,
      projectId,
      rewriteDisabledReason,
      runMultiCommitOperation,
    ],
  );
  const advanceMultiCommit = useCallback(
    (event: GitManagerMultiCommitEvent) => {
      const current = presentedMultiCommitStateRef.current;
      if (current === null) return;
      switch (event._tag) {
        case "branch-chosen": {
          if (current.kind === "rebase") {
            const staleReason =
              rewriteDisabledReason ??
              resolveStaleRebaseConfirmationReason(
                pendingRebaseTargetRef.current,
                liveRebaseContextRef.current,
              ) ??
              rebaseBlockedReason?.message ??
              null;
            if (staleReason !== null) return;
            const liveContext = liveRebaseContextRef.current;
            const chosenTarget: PendingRebaseTarget = {
              base: event.branch,
              targetBranch:
                pendingRebaseTargetRef.current?.targetBranch ?? liveContext.currentBranchName,
              targetTipSha:
                pendingRebaseTargetRef.current !== null
                  ? pendingRebaseTargetRef.current.targetTipSha
                  : liveContext.liveHeadSha,
              checkoutCwd: pendingRebaseTargetRef.current?.checkoutCwd ?? liveContext.cwd,
            };
            const next = advanceMultiCommitOperation(current, event);
            if (next.step === "show-progress") {
              runRebase(next, chosenTarget);
            } else {
              setPendingRebaseTarget(chosenTarget);
              setMultiCommitState(next);
            }
            return;
          }
          const next = advanceMultiCommitOperation(current, event);
          setMultiCommitState(next);
          if (next.step === "show-progress") runRebase(next);
          return;
        }
        case "force-push-confirmed": {
          const next = advanceMultiCommitOperation(current, event);
          const pendingRequest = pendingRewriteRequestRef.current;
          if (pendingRequest === null) {
            if (current.kind === "rebase") {
              const captured = pendingRebaseTargetRef.current;
              const staleReason =
                rewriteDisabledReason ??
                resolveStaleRebaseConfirmationReason(captured, liveRebaseContextRef.current) ??
                rebaseBlockedReason?.message ??
                null;
              if (staleReason !== null) return;
              runRebase(next, captured);
              return;
            }
            setMultiCommitState(next);
            runRebase(next);
          } else {
            setMultiCommitState(next);
            runMultiCommitOperation(next, pendingRequest);
          }
          return;
        }
        case "continue-requested": {
          const next = advanceMultiCommitOperation(current, event);
          if (next === current) return;
          setMultiCommitState(next);
          const operation =
            current.kind === "merge" || current.kind === "rebase" || current.kind === "cherry-pick"
              ? current.kind
              : null;
          if (operation !== null) {
            runMultiCommitOperation(next, {
              _tag: "continue",
              cwd,
              projectId,
              operation,
            });
          }
          return;
        }
        case "resolve-conflict-requested":
          void executeOperation({
            _tag: "resolve-conflict",
            cwd,
            projectId,
            path: event.path,
            side: event.side,
          });
          return;
        case "undo-conflict-resolution-requested":
          setHistoryActionMessage(
            `Edit ${event.path} again to change its resolution before continuing.`,
          );
          return;
        default:
          setMultiCommitState(advanceMultiCommitOperation(current, event));
      }
    },
    [
      cwd,
      executeOperation,
      projectId,
      rebaseBlockedReason?.message,
      rewriteDisabledReason,
      runMultiCommitOperation,
      runRebase,
    ],
  );
  const confirmMultiCommitAbort = useCallback(() => {
    const current = presentedMultiCommitStateRef.current;
    if (current === null) return;
    const next = advanceMultiCommitOperation(current, { _tag: "abort-confirmed" });
    setMultiCommitState(next);
    const operation =
      current.kind === "merge" || current.kind === "rebase" || current.kind === "cherry-pick"
        ? current.kind
        : null;
    if (operation !== null) {
      runMultiCommitOperation(next, { _tag: "abort", cwd, projectId, operation });
    }
  }, [cwd, projectId, runMultiCommitOperation]);
  const runStashMutation = useCallback(
    async (kind: "stash-apply" | "stash-pop" | "stash-drop", sha: string) => {
      if (stashMergeDisabledReason !== null) {
        setHistoryActionMessage(stashMergeDisabledReason);
        return;
      }
      const index = resolveStashIndex(stashes, sha);
      if (index === null) {
        revalidateStashes();
        return;
      }
      await executeOperation({ _tag: kind, cwd, projectId, index });
    },
    [cwd, executeOperation, projectId, revalidateStashes, stashes, stashMergeDisabledReason],
  );
  const runStashApply = useCallback(
    (sha: string) => runStashMutation("stash-apply", sha),
    [runStashMutation],
  );
  const runStashPop = useCallback(
    (sha: string) => runStashMutation("stash-pop", sha),
    [runStashMutation],
  );
  const runStashDrop = useCallback(
    (sha: string) => runStashMutation("stash-drop", sha),
    [runStashMutation],
  );
  const selectStash = useCallback(
    (sha: string) => setSelectedStash(projectRef, sha),
    [projectRef, setSelectedStash],
  );
  const selectStashFile = useCallback(
    (path: string) => setSelectedFile(projectRef, path),
    [projectRef, setSelectedFile],
  );
  const toggleBranchesSidebar = useCallback(() => {
    setBranchesSidebarOverride((current) => !(current ?? !isNarrow));
  }, [isNarrow]);
  const openStashTab = useCallback(() => onTabChange("stash"), [onTabChange]);
  const toggleProviderPane = useCallback(
    () => setProviderPaneOpen(projectRef, !providerPaneOpen),
    [projectRef, providerPaneOpen, setProviderPaneOpen],
  );
  const openMergeDialog = useCallback(() => {
    if (stashMergeDisabledReason !== null) {
      setHistoryActionMessage(stashMergeDisabledReason);
      return;
    }
    // Remount only when the entry mode changes, so an ordinary reopen keeps the user's
    // choices; never while a merge runs, because a remount would cancel it.
    if (!mergeRunning && mergeFromBranch !== null) {
      setMergeFromBranch(null);
      setMergeDialogKey((key) => key + 1);
    }
    setMergeDialogOpen(true);
  }, [mergeFromBranch, mergeRunning, stashMergeDisabledReason]);
  const openMergeFromSelected = useCallback(() => {
    // Every idle open starts without a target, so Merge cannot enable on an earlier choice.
    if (!mergeRunning) {
      setMergeFromBranch(currentBranchName);
      setMergeDialogKey((key) => key + 1);
    }
    setMergeDialogOpen(true);
  }, [currentBranchName, mergeRunning]);
  const openNewBranchDialog = useCallback(() => {
    setHistoryActionMessage(null);
    setHistoryBranchDialog(newBranchDialog(snapshot));
  }, [snapshot]);
  const openDeleteLocalBranchDialog = useCallback(
    (branch: GitManagerRefEntry) => {
      setOperationError(null);
      setHistoryBranchDialog({ kind: "delete", branch, existsUpstream: branch.upstream !== null });
    },
    [setOperationError],
  );
  const remotes = snapshot?.remotes ?? EMPTY_REMOTES;
  const openDeleteRemoteBranchDialog = useCallback(
    (branch: GitManagerRefEntry) => {
      const split = splitRemoteBranchRef(branch.name, remotes);
      if (split === null || split === "ambiguous") return;
      setOperationError(null);
      setHistoryBranchDialog({
        kind: "delete-remote",
        branch,
        remote: split.remote,
        remoteBranch: split.branch,
      });
    },
    [remotes, setOperationError],
  );
  const checkoutSidebarBranch = useCallback(
    async (
      branch: GitManagerRefEntry,
      isRemote: boolean,
      strategy: "stash" | "bring" | null,
    ): Promise<boolean> => {
      if (branchSyncDisabledReason !== null) {
        setOperationError(branchSyncDisabledReason);
        return false;
      }
      if (strategy === "stash") {
        if (stashMergeDisabledReason !== null) {
          setOperationError(stashMergeDisabledReason);
          return false;
        }
        const stashed = await executeOperation({
          _tag: "stash-push",
          cwd,
          projectId,
          message: `WIP before switching to ${branch.name}`,
          paths: [],
          includeUntracked: true,
        });
        if (!stashed) return false;
      }
      const succeeded = await executeOperation({
        _tag: "branch-checkout",
        cwd,
        projectId,
        name: `refs/${isRemote ? "remotes" : "heads"}/${branch.name}`,
        strategy: strategy === "stash" ? null : strategy,
      });
      if (succeeded) {
        setSelectedRef(
          projectRef,
          isRemote ? branch.name.slice(branch.name.indexOf("/") + 1) : branch.name,
        );
      }
      return succeeded;
    },
    [
      branchSyncDisabledReason,
      cwd,
      executeOperation,
      projectId,
      projectRef,
      setOperationError,
      setSelectedRef,
      stashMergeDisabledReason,
    ],
  );
  const handleSelectSidebarBranch = useCallback(
    (branch: GitManagerRefEntry, isRemote: boolean) => {
      setOperationError(null);
      if (snapshot?.isDirty) {
        setSwitchTarget({ branch, isRemote });
        return;
      }
      void checkoutSidebarBranch(branch, isRemote, null);
    },
    [checkoutSidebarBranch, setOperationError, snapshot?.isDirty],
  );
  const handleChangeSwitchOpen = useCallback((open: boolean) => {
    if (!open) setSwitchTarget(null);
  }, []);
  const handleResolveSwitch = useCallback(
    async ({ strategy }: { readonly strategy: "stash" | "bring" }) => {
      const target = switchTarget;
      if (target === null) return;
      if (await checkoutSidebarBranch(target.branch, target.isRemote, strategy)) {
        setSwitchTarget(null);
      }
    },
    [checkoutSidebarBranch, switchTarget],
  );
  const handleCreateStash = useCallback(
    async (input: GitManagerStashCreateInput): Promise<boolean> => {
      if (stashMergeDisabledReason !== null) {
        setHistoryActionMessage(stashMergeDisabledReason);
        return false;
      }
      const trimmed = input.message.trim();
      if (trimmed.length === 0) return false;
      const keepIndexAllowed = stashKeepIndexDisabledReason === null && input.keepIndex === true;
      const succeeded = await executeOperation({
        _tag: "stash-push",
        cwd,
        projectId,
        message: trimmed,
        paths: [],
        includeUntracked: input.includeUntracked,
        ...(keepIndexAllowed ? { keepIndex: true } : {}),
      });
      if (succeeded) {
        revalidateStashes();
        revalidateStatus();
      }
      return succeeded;
    },
    [
      cwd,
      executeOperation,
      projectId,
      revalidateStashes,
      revalidateStatus,
      stashKeepIndexDisabledReason,
      stashMergeDisabledReason,
    ],
  );
  const handleRefreshRepository = useCallback(() => {
    refreshRefs();
    refreshStatus();
    if (activeTab === "worktrees") onRefreshCatalog();
    if (compareTargetBranch !== null) {
      setCompareRefreshEpoch((current) => current + 1);
    } else if (activeTab === "history") {
      setHistoryRefreshEpoch((current) => current + 1);
    }
    if (stashTabActive) stashesQuery.refresh();
    if (reflogTabActive) reflogQuery.refresh();
    setManualRefreshPulse(true);
    if (manualRefreshTimerRef.current !== null) {
      clearTimeout(manualRefreshTimerRef.current);
    }
    manualRefreshTimerRef.current = setTimeout(() => {
      manualRefreshTimerRef.current = null;
      setManualRefreshPulse(false);
    }, MANUAL_REFRESH_PULSE_MS);
  }, [
    activeTab,
    compareTargetBranch,
    onRefreshCatalog,
    reflogQuery,
    reflogTabActive,
    refreshRefs,
    refreshStatus,
    stashTabActive,
    stashesQuery,
  ]);
  // Note: `statusQuery` is a live subscription whose `isPending` remains true between emissions;
  // only include the manual pulse and one-shot / initial-load queries here.
  const isToolbarRefreshing =
    manualRefreshPulse ||
    (refsQuery.isPending && snapshot !== null) ||
    (stashTabActive && stashesQuery.isPending) ||
    (reflogTabActive && reflogQuery.isPending) ||
    (activeTab === "worktrees" && catalogPending);
  const liveBranch = snapshot?.headRef ?? currentBranchName;
  const liveUndoContextRef = useRef({ cwd, branch: liveBranch, headSha: liveHeadSha });
  useLayoutEffect(() => {
    liveUndoContextRef.current = { cwd, branch: liveBranch, headSha: liveHeadSha };
  }, [cwd, liveBranch, liveHeadSha]);
  const liveCheckoutLabel =
    cwd === mainCheckoutCwd
      ? "Main Checkout"
      : (worktrees.find((worktree) => worktree.path === cwd)?.branch ?? cwd);
  const activeUndoSession =
    undoDialogSession !== null &&
    reflogCapabilityAvailable &&
    repositoryUnavailable === null &&
    undoDialogSession.scopeKey === resetScopeKey &&
    undoDialogSession.cwd === cwd &&
    undoDialogSession.branch === liveBranch
      ? undoDialogSession
      : null;
  if (undoDialogSession !== null && activeUndoSession === null) {
    setUndoDialogSession(null);
    setUndoAttemptSessionToken(null);
    setUndoResetError(null);
  }
  const performUndoCommit = useCallback(
    async (
      expected?: {
        readonly cwd: string;
        readonly branch: string | null;
        readonly headSha: string | null;
      },
      options?: { readonly restoreDraft?: boolean },
    ): Promise<
      | { readonly ok: true; readonly value: GitManagerUndoCommitResult }
      | { readonly ok: false; readonly error: string; readonly code?: string | null | undefined }
    > => {
      const live = liveUndoContextRef.current;
      if (expected !== undefined) {
        if (expected.cwd !== live.cwd) {
          return {
            ok: false,
            code: "head-moved",
            error:
              "The selected worktree changed before Undo ran. Refresh reflog to review updated entries.",
          };
        }
        if (expected.branch !== live.branch) {
          return {
            ok: false,
            code: "head-moved",
            error:
              "The checked-out branch changed before Undo ran. Refresh reflog to review updated entries.",
          };
        }
        if (expected.headSha !== live.headSha) {
          return {
            ok: false,
            code: "head-moved",
            error:
              "The repository HEAD changed before Undo ran. Refresh reflog to review updated entries.",
          };
        }
      }
      if (commitOperationsDisabledReason !== null) {
        return { ok: false, error: commitOperationsDisabledReason };
      }
      const targetCwd = expected?.cwd ?? live.cwd;
      suppressCleanTabTransitionRef.current =
        useGitManagerStore.getState().selectViewState(projectRef).activeTab === "changes"
          ? {
              checkout: `${storeKey}\u0000${targetCwd}`,
              baselineStatus: statusDataRef.current,
            }
          : null;
      const result = await undoCommit({ environmentId, input: { cwd: targetCwd } });
      if (result._tag === "Failure") {
        suppressCleanTabTransitionRef.current = null;
        const failure = squashAtomCommandFailure(result);
        const message = isGitManagerOperationError(failure)
          ? (failure.blocked?.message ?? failure.message)
          : failure instanceof Error && failure.message.trim().length > 0
            ? failure.message
            : "Could not undo the latest commit.";
        return { ok: false, error: message };
      }
      if (options?.restoreDraft !== false) {
        useSourceControlPanelStore
          .getState()
          .restoreCwdUndoDraft(
            sourceControlDraftKey({ environmentId, cwd: targetCwd }),
            formatCommitDraftMessage(result.value.summary, result.value.description),
            result.value.coAuthors,
          );
      }
      revalidateRepositoryReads();
      revalidateStatus();
      return { ok: true, value: result.value };
    },
    [
      commitOperationsDisabledReason,
      environmentId,
      projectRef,
      revalidateRepositoryReads,
      revalidateStatus,
      storeKey,
      undoCommit,
    ],
  );
  const handleUndoDialogCommit = useCallback(
    async (expected: {
      readonly cwd: string;
      readonly branch: string | null;
      readonly headSha: string | null;
    }) => {
      const outcome = await performUndoCommit(expected, { restoreDraft: false });
      if (!outcome.ok) {
        setOperationError(outcome.error);
        return outcome;
      }
      setOperationError(null);
      setHistoryActionMessage(null);
      return outcome;
    },
    [performUndoCommit, setOperationError],
  );
  const closeUndoDialog = useCallback(() => {
    setUndoDialogSession(null);
    setUndoAttemptSessionToken(null);
    setUndoResetError(null);
  }, []);
  const clearUndoResetError = useCallback(() => {
    setUndoAttemptSessionToken(null);
    setUndoResetError(null);
  }, []);
  const handleUndoDialogReset = useCallback(
    async (
      targetSha: string,
      mode: GitManagerUndoResetMode,
      options: GitManagerResetConfirmOptions,
    ): Promise<boolean> => {
      if (rewriteDisabledReason !== null) {
        setHistoryActionMessage(rewriteDisabledReason);
        return false;
      }
      if (activeUndoSession === null) return false;
      const live = liveUndoContextRef.current;
      const staleReason =
        activeUndoSession.cwd !== live.cwd
          ? "The selected worktree changed before Undo ran. Refresh reflog to review updated entries."
          : activeUndoSession.branch !== live.branch
            ? "The checked-out branch changed before Undo ran. Refresh reflog to review updated entries."
            : (options.expectedHeadSha !== undefined &&
                  live.headSha !== null &&
                  options.expectedHeadSha !== live.headSha) ||
                (options.expectedHeadSha === undefined &&
                  activeUndoSession.headSha !== live.headSha)
              ? "The repository HEAD changed before Undo ran. Refresh reflog to review updated entries."
              : null;
      if (staleReason !== null) {
        setUndoAttemptSessionToken(activeUndoSession.sessionToken);
        setUndoResetError({
          sessionToken: activeUndoSession.sessionToken,
          code: "head-moved",
          message: staleReason,
        });
        return false;
      }
      setUndoAttemptSessionToken(activeUndoSession.sessionToken);
      setUndoResetError(null);
      suppressCleanTabTransitionRef.current =
        useGitManagerStore.getState().selectViewState(projectRef).activeTab === "changes"
          ? {
              checkout: `${storeKey}\u0000${live.cwd}`,
              baselineStatus: statusDataRef.current,
            }
          : null;
      const succeeded = await rawExecuteOperation({
        _tag: "reset",
        cwd: live.cwd,
        projectId,
        sha: targetSha,
        mode,
        ...(options.expectedHeadSha !== undefined
          ? { expectedHeadSha: options.expectedHeadSha }
          : {}),
        ...(options.allowDirty !== undefined ? { allowDirty: options.allowDirty } : {}),
        ...(options.allowPushed !== undefined ? { allowPushed: options.allowPushed } : {}),
      });
      if (succeeded) {
        setUndoAttemptSessionToken(null);
        setUndoResetError(null);
        revalidateRefs();
        revalidateStatus();
        if (reflogTabActive) revalidateReflog();
        return true;
      }
      suppressCleanTabTransitionRef.current = null;
      return false;
    },
    [
      activeUndoSession,
      projectId,
      projectRef,
      rawExecuteOperation,
      reflogTabActive,
      revalidateReflog,
      revalidateRefs,
      revalidateStatus,
      rewriteDisabledReason,
      storeKey,
    ],
  );
  const handleUndoCommit = useCallback(async (): Promise<GitManagerUndoCommitResult | null> => {
    const outcome = await performUndoCommit();
    if (!outcome.ok) {
      setOperationError(outcome.error);
      setHistoryActionMessage(outcome.error);
      return null;
    }
    return outcome.value;
  }, [performUndoCommit, setOperationError]);
  const handleToolbarUndoCommit = useCallback(
    async (expected?: {
      readonly cwd: string;
      readonly branch: string | null;
      readonly headSha: string | null;
    }): Promise<boolean | string> => {
      const outcome = await performUndoCommit(expected);
      if (!outcome.ok) {
        setOperationError(outcome.error);
        return outcome.error;
      }
      setOperationError(null);
      setHistoryActionMessage(null);
      return true;
    },
    [performUndoCommit, setOperationError],
  );
  const handleMergeFinished = useCallback(() => revalidateRefs(), [revalidateRefs]);
  const signInPhase = signIn.state?.phase ?? null;
  const signInPending = signInPhase !== null;
  const { cancel: cancelSignIn, decline: declineSignIn } = signIn;
  const closeHistoryBranchDialog = useCallback(() => {
    if (operationRunning) return;
    // A sign-in offered for this dialog's deletion ends with it so later sign-in completion
    // cannot resend an unconfirmed delete.
    if (
      historyBranchDialogOwnsSignInRef.current &&
      (offeredResumeTag() === "branch-delete" || offeredResumeTag() === "remote-branch-delete")
    ) {
      if (signInPhase === "waiting") cancelSignIn();
      else if (signInPhase === "approval") declineSignIn();
    }
    historyBranchDialogOwnsSignInRef.current = false;
    setHistoryBranchDialog(null);
  }, [cancelSignIn, declineSignIn, offeredResumeTag, operationRunning, signInPhase]);
  const submitHistoryBranchDialog = useCallback(
    async (submission: GitManagerBranchDialogSubmission) => {
      if (branchSyncDisabledReason !== null) {
        setHistoryActionMessage(branchSyncDisabledReason);
        return;
      }
      if (signInPending) return;
      let request: GitManagerOperationRequest;
      switch (submission.kind) {
        case "create":
          request = {
            _tag: "branch-create",
            cwd,
            projectId,
            name: submission.name,
            startPoint: submission.startPoint,
            checkout: submission.checkout,
          };
          break;
        case "rename":
          request = {
            _tag: "branch-rename",
            cwd,
            projectId,
            name: submission.name,
            newName: submission.newName,
          };
          break;
        case "delete":
          request = {
            _tag: "branch-delete",
            cwd,
            projectId,
            name: submission.name,
            force: true,
            deleteRemote: submission.deleteRemote,
          };
          break;
        case "delete-remote":
          request = {
            _tag: "remote-branch-delete",
            cwd,
            projectId,
            remote: submission.remote,
            branch: submission.branch,
          };
          break;
      }
      const isDeleteRequest =
        request._tag === "branch-delete" || request._tag === "remote-branch-delete";
      historyBranchDialogOwnsSignInRef.current = isDeleteRequest;
      const succeeded = await executeOperation(request);
      if (succeeded) {
        historyBranchDialogOwnsSignInRef.current = false;
        setHistoryBranchDialog(null);
      } else if (lastFailureCode() !== "sign-in-required") {
        historyBranchDialogOwnsSignInRef.current = false;
      }
    },
    [branchSyncDisabledReason, cwd, executeOperation, lastFailureCode, projectId, signInPending],
  );
  const handleTagRowAction = useCallback(
    (action: GitManagerTagRowAction, tag: string) => {
      if (tagDisabledReason !== null) {
        setHistoryActionMessage(tagDisabledReason);
        return;
      }
      setTagDialog({ action, tag, targetSha: null });
    },
    [tagDisabledReason],
  );
  const openCreateTagFromTagsTab = useCallback(() => {
    if (tagDisabledReason !== null) {
      setHistoryActionMessage(tagDisabledReason);
      return;
    }
    const targetSha = currentBranch?.tipSha ?? snapshot?.detachedSha ?? null;
    if (targetSha === null) {
      setHistoryActionMessage("Create a commit before creating a tag.");
      return;
    }
    setTagDialog({ action: "create", tag: null, targetSha });
  }, [currentBranch?.tipSha, snapshot?.detachedSha, tagDisabledReason]);
  const closeHistoryTagDialog = useCallback((open: boolean) => {
    if (!open) setTagDialog(null);
  }, []);
  const closeResetDialog = useCallback(() => {
    setResetTarget(null);
    setResetAttemptSessionToken(null);
    setResetError(null);
    setResetDiscoveredGuards(null);
  }, []);
  const handleReflogBranchHere = useCallback(
    (sha: string) => {
      if (branchSyncDisabledReason !== null) {
        setHistoryActionMessage(branchSyncDisabledReason);
        return;
      }
      setHistoryBranchDialog({ kind: "create", baseBranch: null, baseCommit: sha });
    },
    [branchSyncDisabledReason],
  );
  const handleReflogResetHere = useCallback(
    (entry: GitManagerReflogEntry, headSha: string | null) => {
      if (rewriteDisabledReason !== null) {
        setHistoryActionMessage(rewriteDisabledReason);
        return;
      }
      resetSessionCounterRef.current += 1;
      setResetAttemptSessionToken(null);
      setResetError(null);
      setResetDiscoveredGuards(null);
      setResetTarget({
        sessionToken: resetSessionCounterRef.current,
        scopeKey: resetScopeKey,
        sha: entry.sha,
        expectedHeadSha: headSha ?? liveHeadSha,
        isDirty: snapshot?.isDirty,
        rewindsPushed: entry.rewindsPushed,
      });
    },
    [liveHeadSha, resetScopeKey, rewriteDisabledReason, snapshot?.isDirty],
  );
  const activeResetTarget =
    resetTarget !== null && resetTarget.scopeKey === resetScopeKey ? resetTarget : null;
  const confirmReset = useCallback(
    async (mode: GitManagerResetMode, options: GitManagerResetConfirmOptions) => {
      if (rewriteDisabledReason !== null) {
        setHistoryActionMessage(rewriteDisabledReason);
        return;
      }
      if (activeResetTarget === null) return;
      setResetAttemptSessionToken(activeResetTarget.sessionToken);
      setResetError(null);
      const succeeded = await executeOperation({
        _tag: "reset",
        cwd,
        projectId,
        sha: activeResetTarget.sha,
        mode,
        ...(options.expectedHeadSha !== undefined
          ? { expectedHeadSha: options.expectedHeadSha }
          : {}),
        ...(options.allowDirty !== undefined ? { allowDirty: options.allowDirty } : {}),
        ...(options.allowPushed !== undefined ? { allowPushed: options.allowPushed } : {}),
      });
      if (succeeded) {
        setResetTarget(null);
        setResetAttemptSessionToken(null);
        setResetError(null);
        setResetDiscoveredGuards(null);
        revalidateRefs();
        revalidateStatus();
        if (reflogTabActive) revalidateReflog();
      }
    },
    [
      activeResetTarget,
      cwd,
      executeOperation,
      projectId,
      reflogTabActive,
      revalidateReflog,
      revalidateRefs,
      revalidateStatus,
      rewriteDisabledReason,
    ],
  );
  const continueInProgress = useCallback(() => {
    if (resumableOperation === null) return;
    if (resumableOperationDisabledReason !== null) {
      setHistoryActionMessage(resumableOperationDisabledReason);
      return;
    }
    void executeOperation({
      _tag: "continue",
      cwd,
      projectId,
      operation: resumableOperation.kind,
    });
  }, [cwd, executeOperation, projectId, resumableOperation, resumableOperationDisabledReason]);
  const abortInProgress = useCallback(() => {
    if (resumableOperation === null) return;
    if (resumableOperationDisabledReason !== null) {
      setHistoryActionMessage(resumableOperationDisabledReason);
      return;
    }
    void executeOperation({
      _tag: "abort",
      cwd,
      projectId,
      operation: resumableOperation.kind,
    });
  }, [cwd, executeOperation, projectId, resumableOperation, resumableOperationDisabledReason]);
  const mergeDisabledReason =
    stashMergeDisabledReason ??
    (refsQuery.isPending || snapshot === null
      ? "Loading branches."
      : !hasMergeSource(localBranches, snapshot?.remoteBranches ?? EMPTY_REFS)
        ? "No source branch is available."
        : null);
  const newBranchDisabledReason =
    branchSyncDisabledReason ??
    (refsQuery.isPending || snapshot === null ? "Loading branches." : null);
  const mergeFromSelectedDisabledReason =
    stashMergeDisabledReason ??
    (refsQuery.isPending || snapshot === null
      ? "Loading branches."
      : currentBranch === null
        ? "Check out a branch before merging."
        : (mergeIntoDisabledReason ??
          (localBranches.every((branch) => branch.current)
            ? "No other local branch to merge into."
            : null)));
  const rebaseDisabledReason =
    rewriteDisabledReason ??
    (refsQuery.isPending || snapshot === null
      ? "Loading branches."
      : currentBranch === null
        ? "Check out a branch before rebasing."
        : localBranches.every((branch) => branch.current)
          ? "No base branch is available."
          : (rebaseBlockedReason?.message ?? null));
  const createTagDisabledReason =
    tagDisabledReason ??
    (refsQuery.isPending || snapshot === null
      ? "Loading tags."
      : (currentBranch?.tipSha ?? snapshot?.detachedSha ?? null) === null
        ? "Create a commit before creating a tag."
        : null);
  const undoCapabilityDisabledReason = reflogCapabilityAvailable
    ? rewriteDisabledReason
    : commitOperationsDisabledReason;
  const undoDisabledReason =
    undoCapabilityDisabledReason ??
    (inProgressOperation !== null
      ? "Finish or abort the in-progress Git operation before undoing a commit."
      : snapshot !== null && snapshot.detachedSha === null && currentBranch === null
        ? "Create a commit before undoing one."
        : null);
  const openReflogUndoDialog = useCallback(() => {
    if (
      !reflogCapabilityAvailable ||
      repositoryUnavailable !== null ||
      undoDisabledReason !== null
    ) {
      return;
    }
    undoSessionCounterRef.current += 1;
    setUndoAttemptSessionToken(null);
    setUndoResetError(null);
    setUndoDialogSession({
      sessionToken: undoSessionCounterRef.current,
      scopeKey: resetScopeKey,
      cwd,
      branch: liveBranch,
      headSha: liveHeadSha,
    });
  }, [
    cwd,
    liveBranch,
    liveHeadSha,
    reflogCapabilityAvailable,
    repositoryUnavailable,
    resetScopeKey,
    undoDisabledReason,
  ]);
  const undoErrorApplies =
    activeUndoSession !== null && undoAttemptSessionToken === activeUndoSession.sessionToken;
  const scopedUndoResetError =
    activeUndoSession !== null && undoResetError?.sessionToken === activeUndoSession.sessionToken
      ? undoResetError
      : null;
  const activeUndoResetErrorCode =
    undoErrorApplies && operationEvent?._tag === "failed" && operationEvent.operation === "reset"
      ? operationEvent.code
      : (scopedUndoResetError?.code ?? null);
  const activeUndoResetErrorMessage =
    undoErrorApplies && operationEvent?._tag === "failed" && operationEvent.operation === "reset"
      ? (operationEvent.blocked?.message ?? operationEvent.message)
      : (scopedUndoResetError?.message ?? (undoErrorApplies ? operationError : null));
  const sharedToolbarRefs = useMemo(
    () => ({
      data: snapshot,
      isPending: refsQuery.isPending,
      revalidate: revalidateRefs,
    }),
    [refsQuery.isPending, revalidateRefs, snapshot],
  );
  const historyOperationError =
    operationError ??
    (operationEvent?._tag === "failed"
      ? (operationEvent.blocked?.message ?? operationEvent.message)
      : null);
  const historyTagScope = useMemo(() => ({ environmentId, cwd }), [cwd, environmentId]);
  const historyTagNames = snapshot?.tags.map((tag) => tag.name) ?? EMPTY_TAG_NAMES;
  const historyTagRemote = resolveUpstreamRemote(currentBranch, snapshot?.remotes ?? EMPTY_REMOTES);
  const resetErrorApplies =
    activeResetTarget !== null && resetAttemptSessionToken === activeResetTarget.sessionToken;
  const scopedResetError =
    activeResetTarget !== null && resetError?.sessionToken === activeResetTarget.sessionToken
      ? resetError
      : null;
  const activeResetErrorCode =
    resetErrorApplies && operationEvent?._tag === "failed" && operationEvent.operation === "reset"
      ? operationEvent.code
      : (scopedResetError?.code ?? null);
  const activeResetErrorMessage =
    resetErrorApplies && operationEvent?._tag === "failed" && operationEvent.operation === "reset"
      ? (operationEvent.blocked?.message ?? operationEvent.message)
      : (scopedResetError?.message ?? (resetErrorApplies ? operationError : null));
  const scopedDiscoveredResetGuards =
    activeResetTarget !== null &&
    resetDiscoveredGuards !== null &&
    resetDiscoveredGuards.sessionToken === activeResetTarget.sessionToken &&
    resetDiscoveredGuards.scopeKey === activeResetTarget.scopeKey
      ? resetDiscoveredGuards
      : null;
  const discoveredResetDirty =
    (scopedDiscoveredResetGuards?.dirty ?? false) ||
    activeResetErrorCode === "dirty-worktree-reset-blocked";
  const discoveredResetPushed =
    (scopedDiscoveredResetGuards?.pushed ?? false) ||
    activeResetErrorCode === "pushed-history-reset-blocked";
  if (
    activeResetTarget !== null &&
    (discoveredResetDirty || discoveredResetPushed) &&
    (scopedDiscoveredResetGuards === null ||
      discoveredResetDirty !== scopedDiscoveredResetGuards.dirty ||
      discoveredResetPushed !== scopedDiscoveredResetGuards.pushed)
  ) {
    setResetDiscoveredGuards({
      sessionToken: activeResetTarget.sessionToken,
      scopeKey: activeResetTarget.scopeKey,
      dirty: discoveredResetDirty,
      pushed: discoveredResetPushed,
    });
  }
  const sharedChangesRefs = useMemo(
    () => ({
      data: refsQuery.data,
      error: refsQuery.error,
      isPending: refsQuery.isPending,
      emission: refsQuery.emission,
      refresh: refsQuery.refresh,
      revalidate: refsQuery.revalidate,
    }),
    [
      refsQuery.data,
      refsQuery.emission,
      refsQuery.error,
      refsQuery.isPending,
      refsQuery.refresh,
      refsQuery.revalidate,
    ],
  );
  const changedFileCount = statusQuery.data?.workingTree.files.length ?? 0;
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

  const inProgressBlockedReason =
    repositoryBlockedReasons.find(
      (reason) => reason.code === "merge-in-progress" || reason.code === "operation-in-flight",
    )?.message ??
    (inProgressOperation !== null
      ? `Finish or abort the in-progress ${inProgressOperation.kind} before running branch operations.`
      : null);
  const rebaseWarningOpen =
    presentedMultiCommitState?.kind === "rebase" &&
    (presentedMultiCommitState.step === "choose-branch" ||
      presentedMultiCommitState.step === "warn-force-push");
  const rebaseConfirmationInvalidReason = rebaseWarningOpen
    ? resolveStaleRebaseConfirmationReason(pendingRebaseTarget, {
        cwd,
        currentBranchName,
        liveHeadSha,
      })
    : null;
  const multiCommitDisabledReason = rebaseWarningOpen
    ? (rewriteDisabledReason ??
      rebaseConfirmationInvalidReason ??
      rebaseBlockedReason?.message ??
      null)
    : rewriteDisabledReason;
  const mergeBlockedReason =
    currentBranch?.blocked.find((reason) => reason.operation === GUARD_MERGE)?.message ??
    repositoryBlockedReasons.find((reason) => reason.operation === GUARD_MERGE)?.message ??
    null;
  const branchCreateBlockedReason =
    currentBranch?.blocked.find((reason) => reason.operation === GUARD_BRANCH_CREATE)?.message ??
    repositoryBlockedReasons.find((reason) => reason.operation === GUARD_BRANCH_CREATE)?.message ??
    null;

  const branchMenuContext = useMemo<GitManagerBranchMenuContext>(
    () => ({
      currentBranchName,
      defaultBranchName: snapshot?.defaultBranch ?? null,
      remotes,
      branchSyncDisabledReason,
      stashMergeDisabledReason,
      rewriteDisabledReason,
      setUpstreamDisabledReason,
      branchCompareDisabledReason,
      pullRequestsDisabledReason,
      codeReviewDisabledReason,
      reviewLauncher,
      inProgressBlockedReason,
      mergeBlockedReason,
      rebaseBlockedReason: rebaseBlockedReason?.message ?? null,
      branchCreateBlockedReason,
      sourceControlProvider,
    }),
    [
      branchCompareDisabledReason,
      branchCreateBlockedReason,
      branchSyncDisabledReason,
      codeReviewDisabledReason,
      currentBranchName,
      inProgressBlockedReason,
      mergeBlockedReason,
      pullRequestsDisabledReason,
      rebaseBlockedReason?.message,
      remotes,
      reviewLauncher,
      rewriteDisabledReason,
      setUpstreamDisabledReason,
      snapshot?.defaultBranch,
      sourceControlProvider,
      stashMergeDisabledReason,
    ],
  );
  const handleBranchMenuAction = useCallback(
    (action: BranchMenuActionId, branch: GitManagerRefEntry, isRemote: boolean) => {
      setHistoryActionMessage(null);
      setOperationError(null);
      switch (action) {
        case "checkout":
          handleSelectSidebarBranch(branch, isRemote);
          return;
        case "merge-into-current":
          if (stashMergeDisabledReason !== null) {
            setHistoryActionMessage(stashMergeDisabledReason);
            return;
          }
          void executeOperation({
            _tag: "merge",
            cwd,
            projectId,
            source: isRemote ? (branch.fullName ?? `refs/remotes/${branch.name}`) : branch.name,
            noVerify: false,
          });
          return;
        case "rebase": {
          if (rewriteDisabledReason !== null) {
            setHistoryActionMessage(rewriteDisabledReason);
            return;
          }
          if (rebaseBlockedReason !== null) {
            setHistoryActionMessage(rebaseBlockedReason.message);
            return;
          }
          if (currentBranchName === null) return;
          const baseRef = isRemote
            ? (branch.fullName ?? `refs/remotes/${branch.name}`)
            : branch.name;
          const targetSnapshot: PendingRebaseTarget = {
            base: baseRef,
            targetBranch: currentBranchName,
            targetTipSha: liveHeadSha,
            checkoutCwd: cwd,
          };
          const next = advanceMultiCommitOperation(
            {
              ...createMultiCommitState("rebase", "choose-branch", []),
              commitsArePushed: rewriteNeedsForceWarning,
            },
            {
              _tag: "branch-chosen",
              branch: baseRef,
              commitsArePushed: rewriteNeedsForceWarning,
            },
          );
          if (next.step === "show-progress") {
            runRebase(next, targetSnapshot);
          } else {
            setPendingRewriteRequest(null);
            setPendingRebaseTarget(targetSnapshot);
            setMultiCommitState(next);
          }
          return;
        }
        case "new-branch":
          setHistoryBranchDialog({
            kind: "create",
            baseBranch: isRemote ? null : branch.name,
            baseCommit: isRemote ? branch.tipSha : null,
            unborn: false,
          });
          return;
        case "new-worktree": {
          const split = isRemote ? splitRemoteBranchRef(branch.name, remotes) : null;
          const remoteName = typeof split === "object" && split !== null ? split.remote : undefined;
          setWorktreeDialogBranchRef({
            name: branch.name,
            fullName: branch.fullName ?? `refs/${isRemote ? "remotes" : "heads"}/${branch.name}`,
            isRemote,
            ...(remoteName !== undefined ? { remoteName } : {}),
            current: branch.current,
            isDefault: branch.isDefault,
            worktreePath: branch.worktreePath,
          });
          return;
        }
        case "show-history":
          setCompareTargetBranch(null);
          setHistoryScope("branch");
          setHistorySelectedBranch({
            name: branch.name,
            fullName: branch.fullName ?? `refs/${isRemote ? "remotes" : "heads"}/${branch.name}`,
            isRemote,
          });
          onTabChange("history");
          return;
        case "compare-with-default":
          if (branchCompareDisabledReason !== null) {
            setHistoryActionMessage(branchCompareDisabledReason);
            return;
          }
          setCompareTargetBranch({
            name: branch.name,
            fullName: branch.fullName ?? `refs/${isRemote ? "remotes" : "heads"}/${branch.name}`,
            isRemote,
          });
          onTabChange("history");
          return;
        case "push": {
          if (branchSyncDisabledReason !== null) {
            setHistoryActionMessage(branchSyncDisabledReason);
            return;
          }
          const upstreamRemote =
            branch.upstream !== null ? resolveUpstreamRemote(branch, remotes) : null;
          if (upstreamRemote === null) {
            setSetUpstreamTarget({
              name: branch.name,
              fullName: branch.fullName,
              checkoutCwd: cwd,
              fallbackBranch: branch,
            });
            return;
          }
          void executeOperation({
            _tag: "push",
            cwd,
            projectId,
            remote: upstreamRemote,
            localBranch: branch.name,
            remoteBranch: resolveRemoteBranchName(branch, upstreamRemote),
          });
          return;
        }
        case "set-upstream":
          setSetUpstreamTarget({
            name: branch.name,
            fullName: branch.fullName,
            checkoutCwd: cwd,
            fallbackBranch: branch,
          });
          return;
        case "rename":
          setHistoryBranchDialog({ kind: "rename", branch });
          return;
        case "copy-name": {
          void writeTextToClipboard(branch.name, "branch name").catch(() => {
            toastManager.add({
              type: "error",
              title: "Couldn't copy branch name",
              description: CLIPBOARD_COPY_FAILED_DESCRIPTION,
            });
          });
          return;
        }
        case "delete":
          if (isRemote) openDeleteRemoteBranchDialog(branch);
          else openDeleteLocalBranchDialog(branch);
          return;
        case "merge-request":
          if (pullRequestsDisabledReason !== null) {
            setHistoryActionMessage(pullRequestsDisabledReason);
            return;
          }
          setMergeRequestSourceBranch(isRemote ? null : branch.name);
          setMergeRequestOpen(true);
          return;
        case "review-with-ai":
          if (codeReviewDisabledReason !== null) {
            setHistoryActionMessage(codeReviewDisabledReason);
            return;
          }
          if (
            reviewLauncher !== null &&
            reviewLauncher.disabledReason == null &&
            reviewLauncher.threadCwd === cwd &&
            !isRemote &&
            branch.current
          ) {
            reviewLauncher.onStartReview();
          }
      }
    },
    [
      branchCompareDisabledReason,
      branchSyncDisabledReason,
      codeReviewDisabledReason,
      currentBranchName,
      cwd,
      executeOperation,
      handleSelectSidebarBranch,
      liveHeadSha,
      onTabChange,
      openDeleteLocalBranchDialog,
      openDeleteRemoteBranchDialog,
      projectId,
      pullRequestsDisabledReason,
      rebaseBlockedReason,
      remotes,
      reviewLauncher,
      rewriteDisabledReason,
      rewriteNeedsForceWarning,
      runRebase,
      setOperationError,
      stashMergeDisabledReason,
    ],
  );
  const handleSetUpstreamLink = useCallback(
    async (branchName: string, upstreamRef: string) => {
      if (inProgressBlockedReason !== null || setUpstreamUnavailableReason !== null) return;
      const succeeded = await executeOperation({
        _tag: "set-upstream",
        cwd,
        projectId,
        branch: branchName,
        upstream: upstreamRef,
      });
      if (succeeded) setSetUpstreamTarget(null);
    },
    [cwd, executeOperation, inProgressBlockedReason, projectId, setUpstreamUnavailableReason],
  );
  const handleSetUpstreamPublish = useCallback(
    async (input: {
      readonly remote: string;
      readonly localBranch: string;
      readonly remoteBranch: string;
      readonly pushTags: boolean;
    }) => {
      if (inProgressBlockedReason !== null || setUpstreamUnavailableReason !== null) return;
      const succeeded = await executeOperation({
        _tag: "publish-branch",
        cwd,
        projectId,
        remote: input.remote,
        localBranch: input.localBranch,
        remoteBranch: input.remoteBranch,
        pushTags: input.pushTags,
      });
      if (succeeded) setSetUpstreamTarget(null);
    },
    [cwd, executeOperation, inProgressBlockedReason, projectId, setUpstreamUnavailableReason],
  );
  const handleSelectedWorktreeChangeFromSurface = useCallback(
    (nextCwd: string) => {
      setCompareTargetBranch(null);
      setHistorySelectedBranch(null);
      onSelectedWorktreeChange(nextCwd);
    },
    [onSelectedWorktreeChange],
  );

  const openCommandSearch = useCallback(() => setCommandSearchOpen(true), []);
  const handlePanelKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (commandSearchOpen) return;
      if (isEditableKeyboardTarget(event.target)) return;
      if (event.target instanceof Element && event.target.closest('[role="dialog"]') !== null) {
        return;
      }
      if (
        activeUndoSession !== null ||
        activeResetTarget !== null ||
        mergeDialogOpen ||
        tagDialog !== null ||
        historyBranchDialog !== null ||
        switchTarget !== null ||
        worktreeDialogBranchRef !== null ||
        setUpstreamBranch !== null ||
        mergeRequestOpen ||
        presentedMultiCommitState !== null
      ) {
        return;
      }
      const isSlash = event.key === "/" && !event.metaKey && !event.ctrlKey && !event.altKey;
      const isModK =
        event.key.toLowerCase() === "k" &&
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey;
      if (!isSlash && !isModK) return;
      event.preventDefault();
      setCommandSearchOpen(true);
    },
    [
      activeResetTarget,
      activeUndoSession,
      commandSearchOpen,
      historyBranchDialog,
      mergeDialogOpen,
      mergeRequestOpen,
      presentedMultiCommitState,
      setUpstreamBranch,
      switchTarget,
      tagDialog,
      worktreeDialogBranchRef,
    ],
  );

  const isUnbornRepo = snapshot !== null && snapshot.detachedSha === null && currentBranch === null;
  const isDetachedHead = snapshot?.detachedSha != null;
  const currentHasUpstream =
    currentBranch?.upstream !== null && currentBranch?.upstream !== undefined;
  const currentAhead = currentBranch?.ahead ?? 0;
  const currentBehind = currentBranch?.behind ?? 0;
  const commandRemote = resolveUpstreamRemote(currentBranch, remotes) ?? "origin";
  const commandSyncState = useMemo<SyncState>(
    () =>
      snapshot === null && repositoryUnavailable === null
        ? {
            kind: "running",
            label: "Loading repository state…",
            ahead: 0,
            behind: 0,
            disabledReason: "Loading repository state.",
          }
        : resolveSyncState({
            repositoryUnavailableReason:
              repositoryUnavailable === null ? null : branchSyncDisabledReason,
            isOperationRunning: operationRunning,
            hasRemote: remotes.length > 0,
            isUnborn: isUnbornRepo,
            isDetached: isDetachedHead,
            aheadBehind: currentHasUpstream ? { ahead: currentAhead, behind: currentBehind } : null,
            forcePushRecommended: currentHasUpstream && currentAhead > 0 && currentBehind > 0,
            remote: commandRemote,
          }),
    [
      branchSyncDisabledReason,
      commandRemote,
      currentAhead,
      currentBehind,
      currentHasUpstream,
      isDetachedHead,
      isUnbornRepo,
      operationRunning,
      remotes.length,
      repositoryUnavailable,
      snapshot,
    ],
  );
  const commandSyncSharedUnavailable =
    branchSyncDisabledReason ??
    (commandSyncState.kind === "unavailable" ||
    commandSyncState.kind === "running" ||
    commandSyncState.kind === "no-remote"
      ? commandSyncState.disabledReason
      : null);
  const resolveCommandSyncGuardReason = (operation: string): string | null =>
    currentBranch?.blocked.find((reason) => reason.operation === operation)?.message ??
    repositoryBlockedReasons.find(
      (reason) =>
        reason.operation === operation &&
        (reason.code === "merge-in-progress" ||
          reason.code === "operation-in-flight" ||
          reason.code === "no-remote"),
    )?.message ??
    inProgressBlockedReason;
  const commandFetchDisabled =
    commandSyncSharedUnavailable ?? resolveCommandSyncGuardReason("fetch");
  const commandPullDisabled =
    commandSyncSharedUnavailable ??
    resolveCommandSyncGuardReason("pull") ??
    (commandSyncState.kind === "detached"
      ? commandSyncState.disabledReason
      : commandSyncState.kind === "fetch-unborn"
        ? "Create a commit before pulling."
        : commandSyncState.kind === "publish-branch"
          ? `Publish this branch before pulling from ${commandRemote}.`
          : null);
  const commandPushKind =
    commandSyncState.kind === "publish-branch"
      ? "publish-branch"
      : commandSyncState.kind === "force-push"
        ? "force-push"
        : "push";
  const commandPushLabel =
    commandPushKind === "publish-branch"
      ? "Publish branch"
      : commandPushKind === "force-push"
        ? "Force push"
        : "Push";
  const commandPushDisabled =
    commandSyncSharedUnavailable ??
    resolveCommandSyncGuardReason(commandPushKind) ??
    (commandSyncState.kind === "detached"
      ? commandSyncState.disabledReason
      : commandSyncState.kind === "fetch-unborn"
        ? "Create a commit before pushing."
        : null);
  const commandSetUpstreamDisabled =
    setUpstreamDisabledReason ??
    inProgressBlockedReason ??
    (remotes.length === 0 ? "This repository has no configured remote." : null) ??
    (currentBranch === null
      ? isUnbornRepo
        ? "Create a commit before setting an upstream branch."
        : "Check out a branch before setting an upstream."
      : (currentBranch.blocked.find((reason) => reason.operation === "set-upstream")?.message ??
        null));
  const commandUndoDisabled =
    repositoryUnavailable !== null ? branchSyncDisabledReason : undoDisabledReason;
  const commandRefreshDisabled = repositoryUnavailable !== null ? branchSyncDisabledReason : null;

  const commandActions = useMemo<ReadonlyArray<GitManagerCommandAction>>(
    () => [
      {
        id: "nav-graph",
        label: "Graph",
        category: "Navigation",
        keywords: ["history", "commits", "log", "lanes"],
        disabledReason: null,
        onSelect: () => onTabChange("history"),
      },
      {
        id: "nav-commit",
        label: "Commit",
        category: "Navigation",
        keywords: ["changes", "stage", "diff", "working tree"],
        disabledReason: null,
        onSelect: () => onTabChange("changes"),
      },
      {
        id: "nav-worktrees",
        label: "Worktrees",
        category: "Navigation",
        keywords: ["checkout", "linked"],
        disabledReason: null,
        onSelect: () => onTabChange("worktrees"),
      },
      {
        id: "nav-stash",
        label: "Stash",
        category: "Navigation",
        keywords: ["save", "wip", "shelve"],
        disabledReason: null,
        onSelect: openStashTab,
      },
      {
        id: "nav-reflog",
        label: "Reflog",
        category: "Navigation",
        keywords: ["recovery", "head"],
        disabledReason: reflogDisabledReason,
        onSelect: () => onTabChange("reflog"),
      },
      {
        id: "nav-tags",
        label: "Tags",
        category: "Navigation",
        keywords: ["release", "version"],
        disabledReason: null,
        onSelect: () => onTabChange("tags"),
      },
      {
        id: "nav-overview",
        label: "Repo Overview",
        category: "Navigation",
        keywords: ["projects", "health", "batch", "summary"],
        disabledReason: repoOverviewDisabledReason,
        onSelect: handleToggleRepoOverview,
      },
      {
        id: "toggle-branches-sidebar",
        label: branchesSidebarOpen ? "Hide Branches sidebar" : "Show Branches sidebar",
        category: "Navigation",
        keywords: ["branches", "sidebar"],
        disabledReason: null,
        onSelect: toggleBranchesSidebar,
      },
      {
        id: "action-fetch",
        label: `Fetch ${commandRemote}`,
        category: "Sync",
        keywords: ["fetch", "remote", "sync"],
        disabledReason: commandFetchDisabled,
        onSelect: () => {
          if (commandFetchDisabled !== null) return;
          void executeOperation({
            _tag: "fetch",
            cwd,
            projectId,
            remote: commandRemote,
          });
        },
      },
      {
        id: "action-pull",
        label: `Pull ${commandRemote}`,
        category: "Sync",
        keywords: ["pull", "remote", "sync"],
        disabledReason: commandPullDisabled,
        onSelect: () => {
          if (commandPullDisabled !== null) return;
          void executeOperation({
            _tag: "pull",
            cwd,
            projectId,
            remote: commandRemote,
          });
        },
      },
      {
        id: "action-push",
        label: commandPushLabel,
        category: "Sync",
        keywords: ["push", "publish", "force push", "remote"],
        disabledReason: commandPushDisabled,
        onSelect: () => {
          const pushButton = toolbarHeaderRef.current?.querySelector<HTMLButtonElement>(
            '[aria-label="Remote sync"] button:nth-of-type(3)',
          );
          pushButton?.click();
        },
      },
      {
        id: "action-refresh",
        label: "Refresh repository",
        category: "Sync",
        keywords: ["reload", "status", "refs"],
        disabledReason: commandRefreshDisabled,
        onSelect: handleRefreshRepository,
      },
      {
        id: "action-undo",
        label: "Undo",
        category: "Actions",
        keywords: ["reflog", "revert", "rewind", "commit"],
        disabledReason: commandUndoDisabled,
        onSelect: () => {
          if (reflogCapabilityAvailable) {
            openReflogUndoDialog();
          } else {
            const undoButton = toolbarHeaderRef.current?.querySelector<HTMLButtonElement>(
              'button[aria-label="Undo"]',
            );
            undoButton?.click();
          }
        },
      },
      {
        id: "action-create-branch",
        label: "Create branch",
        category: "Actions",
        keywords: ["new branch", "checkout"],
        disabledReason:
          newBranchDisabledReason ?? branchCreateBlockedReason ?? inProgressBlockedReason,
        onSelect: openNewBranchDialog,
      },
      {
        id: "action-create-tag",
        label: "Create tag",
        category: "Actions",
        keywords: ["new tag", "release", "version"],
        disabledReason: createTagDisabledReason,
        onSelect: openCreateTagFromTagsTab,
      },
      {
        id: "action-merge",
        label: "Merge…",
        category: "Actions",
        keywords: ["branch", "combine"],
        disabledReason: mergeDisabledReason ?? mergeBlockedReason ?? inProgressBlockedReason,
        onSelect: openMergeDialog,
      },
      {
        id: "action-merge-into",
        label: `Merge ${currentBranchName ?? "current branch"} into…`,
        category: "Actions",
        keywords: ["merge into", "target"],
        disabledReason:
          mergeFromSelectedDisabledReason ?? mergeBlockedReason ?? inProgressBlockedReason,
        onSelect: openMergeFromSelected,
      },
      {
        id: "action-rebase",
        label: "Rebase…",
        category: "Actions",
        keywords: ["rewrite", "onto"],
        disabledReason: rebaseDisabledReason ?? inProgressBlockedReason,
        onSelect: openRebaseDialog,
      },
      {
        id: "action-set-upstream",
        label: "Set upstream",
        category: "Sync",
        keywords: ["tracking", "remote", "publish"],
        disabledReason: commandSetUpstreamDisabled,
        onSelect: () => {
          if (currentBranch === null) return;
          setSetUpstreamTarget({
            name: currentBranch.name,
            fullName: currentBranch.fullName,
            checkoutCwd: cwd,
            fallbackBranch: currentBranch,
          });
        },
      },
      {
        id: "action-toggle-pull-requests",
        label: `${providerPaneOpen ? "Hide" : "Show"} ${changeRequest.pluralLongName}`,
        category: "Actions",
        keywords: ["pull requests", "merge requests", "open pull requests", "pr"],
        disabledReason: pullRequestsDisabledReason,
        onSelect: toggleProviderPane,
      },
    ],
    [
      branchCreateBlockedReason,
      branchesSidebarOpen,
      changeRequest.pluralLongName,
      commandFetchDisabled,
      commandPullDisabled,
      commandPushDisabled,
      commandPushLabel,
      commandRefreshDisabled,
      commandRemote,
      commandSetUpstreamDisabled,
      commandUndoDisabled,
      createTagDisabledReason,
      currentBranch,
      currentBranchName,
      cwd,
      executeOperation,
      handleRefreshRepository,
      handleToggleRepoOverview,
      inProgressBlockedReason,
      mergeBlockedReason,
      mergeDisabledReason,
      mergeFromSelectedDisabledReason,
      newBranchDisabledReason,
      onTabChange,
      openCreateTagFromTagsTab,
      openMergeDialog,
      openMergeFromSelected,
      openNewBranchDialog,
      openRebaseDialog,
      openReflogUndoDialog,
      openStashTab,
      projectId,
      providerPaneOpen,
      pullRequestsDisabledReason,
      rebaseDisabledReason,
      reflogCapabilityAvailable,
      reflogDisabledReason,
      repoOverviewDisabledReason,
      toggleBranchesSidebar,
      toggleProviderPane,
    ],
  );

  return (
    <div
      ref={panelRef}
      className="@container relative flex min-h-0 min-w-0 flex-1 flex-col"
      onKeyDown={handlePanelKeyDown}
    >
      <GitManagerToolbar
        branchMenuContext={branchMenuContext}
        branchSyncDisabledReason={branchSyncDisabledReason}
        branchesSidebarOpen={branchesSidebarOpen}
        catalogError={catalogError}
        catalogPending={catalogPending}
        headerRef={toolbarHeaderRef}
        mainCheckoutCwd={mainCheckoutCwd}
        mergeCurrentIntoDisabledReason={mergeFromSelectedDisabledReason}
        mergeDisabledReason={mergeDisabledReason}
        newBranchDisabledReason={newBranchDisabledReason}
        operationRunner={operationRunner}
        projectRef={projectRef}
        rebaseDisabledReason={rebaseDisabledReason}
        refreshing={isToolbarRefreshing}
        repoOverviewDisabledReason={repoOverviewDisabledReason}
        repoOverviewOpen={activeTab === "overview"}
        repositoryUnavailable={repositoryUnavailable}
        selectedWorktreeCwd={cwd}
        sharedRefs={sharedToolbarRefs}
        stashMergeDisabledReason={stashMergeDisabledReason}
        tagDisabledReason={tagDisabledReason}
        undoDisabledReason={undoDisabledReason}
        worktrees={worktrees}
        onBranchMenuAction={handleBranchMenuAction}
        onMergeCurrentIntoBranch={openMergeFromSelected}
        onNewBranch={openNewBranchDialog}
        onOpenCommandSearch={openCommandSearch}
        onOpenMergeDialog={openMergeDialog}
        onOpenRebaseDialog={openRebaseDialog}
        onOpenStashTab={openStashTab}
        onOpenUndoDialog={reflogCapabilityAvailable ? openReflogUndoDialog : undefined}
        onRefresh={handleRefreshRepository}
        onSelectedWorktreeChange={handleSelectedWorktreeChangeFromSurface}
        onToggleBranchesSidebar={toggleBranchesSidebar}
        onToggleRepoOverview={handleToggleRepoOverview}
        onUndoCommit={handleToolbarUndoCommit}
      />
      {liveSignalDisabledReason === null ? null : (
        <p className="border-b border-border px-3 py-2 text-xs text-muted-foreground" role="status">
          {liveSignalDisabledReason}
        </p>
      )}
      {presentedMultiCommitState !== null ? null : signInPrompt !== null &&
        historyBranchDialog === null ? (
        signInPrompt
      ) : (
        <GitManagerOperationBanner
          operation={operationEvent}
          onCancel={cancelOperation}
          onDismiss={clearOperationEvent}
        />
      )}
      {resumableOperation === null ? null : (
        <GitManagerInProgressStrip
          blocked={inProgressBlocked}
          disabledReason={resumableOperationDisabledReason}
          operation={resumableOperation}
          onAbort={abortInProgress}
          onContinue={continueInProgress}
        />
      )}
      {historyActionMessage === null ? null : (
        <p
          aria-live="polite"
          className="border-b border-border px-3 py-2 text-xs text-muted-foreground"
        >
          {historyActionMessage}
        </p>
      )}
      {providerPaneOpen ? (
        <div className="h-80 min-h-0 overflow-auto border-b border-panel-separator">
          <GitManagerPullRequestPanel
            projectRef={projectRef}
            provider={sourceControlProvider}
            statusLoaded={statusLoaded}
            disabledReason={pullRequestsDisabledReason}
            scope={scope}
            sharedRefsSnapshot={snapshot}
            onRefresh={refreshRefs}
            onOpenPullRequest={onOpenPullRequest}
          />
        </div>
      ) : null}
      {activeTab === "overview" ? (
        <GitManagerRepoOverviewView
          branchSyncDisabledReason={overviewBranchSyncDisabledReason}
          connected
          environmentId={environmentId}
          repoOverviewDisabledReason={repoOverviewDisabledReason}
          stashMergeDisabledReason={overviewStashMergeDisabledReason}
          onClose={handleCloseRepoOverview}
          onOpenProject={handleOpenProjectFromOverview}
          onOpenPullRequests={handleOpenPullRequestsFromOverview}
        />
      ) : (
        <div className="relative flex min-h-0 flex-1">
          {branchesSidebarOpen && !isNarrow ? (
            <GitManagerInlineBranchesPane
              branchDisabledReason={branchSyncDisabledReason}
              branchMenuContext={branchMenuContext}
              branchesSidebarMaxWidth={branchesSidebarMaxWidth}
              localBranches={localBranches}
              refsPending={refsPending && snapshot === null}
              remoteBranches={snapshot?.remoteBranches ?? EMPTY_REFS}
              selectedWorktreeCwd={cwd}
              onBranchMenuAction={handleBranchMenuAction}
              onCreateBranch={openNewBranchDialog}
              onDeleteBranch={openDeleteLocalBranchDialog}
              onDeleteRemoteBranch={openDeleteRemoteBranchDialog}
              onSelectBranch={handleSelectSidebarBranch}
              onSwitchWorktree={handleSelectedWorktreeChangeFromSurface}
              onToggleOpen={toggleBranchesSidebar}
            />
          ) : (
            <GitManagerBranchesSidebar
              branchDisabledReason={branchSyncDisabledReason}
              branchMenuContext={branchMenuContext}
              localBranches={localBranches}
              open={branchesSidebarOpen}
              overlay={isNarrow}
              refsPending={refsPending && snapshot === null}
              remoteBranches={snapshot?.remoteBranches ?? EMPTY_REFS}
              selectedWorktreeCwd={cwd}
              onBranchMenuAction={handleBranchMenuAction}
              onCreateBranch={openNewBranchDialog}
              onDeleteBranch={openDeleteLocalBranchDialog}
              onDeleteRemoteBranch={openDeleteRemoteBranchDialog}
              onSelectBranch={handleSelectSidebarBranch}
              onSwitchWorktree={handleSelectedWorktreeChangeFromSurface}
              onToggleOpen={toggleBranchesSidebar}
            />
          )}
          <Tabs
            className="flex min-h-0 min-w-0 flex-1 flex-col gap-0"
            value={activeTab}
            onValueChange={onTabChange}
          >
            <div className="min-w-0 overflow-x-auto border-b border-panel-separator px-4 py-2">
              <TabsList className="w-fit shrink-0 gap-1 rounded-lg bg-muted/60 p-1">
                <TabsTab
                  className="shrink-0 whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-medium data-active:bg-background data-active:text-foreground data-active:shadow-xs"
                  value="history"
                >
                  Graph
                </TabsTab>
                <TabsTab
                  className="shrink-0 whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-medium data-active:bg-background data-active:text-foreground data-active:shadow-xs"
                  value="changes"
                >
                  <span>Commit</span>
                  {changedFileCount > 0 ? (
                    <span className="ml-1.5 rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">
                      {changedFileCount}
                    </span>
                  ) : null}
                </TabsTab>
                <TabsTab
                  className="shrink-0 whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-medium data-active:bg-background data-active:text-foreground data-active:shadow-xs"
                  value="worktrees"
                >
                  Worktrees
                </TabsTab>
                <TabsTab
                  className="shrink-0 whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-medium data-active:bg-background data-active:text-foreground data-active:shadow-xs"
                  value="stash"
                >
                  Stash
                </TabsTab>
                <TabsTab
                  className="shrink-0 whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-medium data-active:bg-background data-active:text-foreground data-active:shadow-xs"
                  value="reflog"
                >
                  Reflog
                </TabsTab>
                <TabsTab
                  className="shrink-0 whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-medium data-active:bg-background data-active:text-foreground data-active:shadow-xs"
                  value="tags"
                >
                  Tags
                </TabsTab>
              </TabsList>
            </div>
            <TabsPanel className="min-h-0 flex-1 gap-0 p-4" value="changes">
              <GitManagerChangesView
                codeReviewDisabledReason={codeReviewDisabledReason}
                openCheckoutFileDisabledReason={openCheckoutFileDisabledReason}
                repositoryUnavailable={repositoryUnavailable}
                refsRecovering={refsRecovering}
                retrying={retrying}
                reviewLauncher={reviewLauncher}
                scope={scope}
                projectRef={projectRef}
                sharedRefs={sharedChangesRefs}
                onOpenCheckoutFile={onOpenCheckoutFile}
                onRetry={onRetry}
                onUndoCommit={handleUndoCommit}
                onWorkingTreeMutationStarted={clearUndoCleanTabSuppression}
              />
            </TabsPanel>
            <TabsPanel className="min-h-0 flex-1 gap-0 p-4" value="history">
              {repositoryUnavailable !== null ? (
                <GitManagerRepositoryUnavailable
                  title="Could not load history"
                  reason={repositoryUnavailable}
                  cwd={cwd}
                  retrying={retrying}
                  onRetry={onRetry}
                />
              ) : activeTab === "history" ? (
                <GitManagerHistoryView
                  blockedReasons={repositoryBlockedReasons}
                  branchCompareDisabledReason={branchCompareDisabledReason}
                  branchSyncDisabledReason={branchSyncDisabledReason}
                  commitSearchDisabledReason={commitSearchDisabledReason}
                  compareRefreshEpoch={compareRefreshEpoch}
                  compareTargetBranch={compareTargetBranch}
                  externalRefreshEpoch={historyRefreshEpoch}
                  historyScope={historyScope}
                  openCheckoutFileDisabledReason={openCheckoutFileDisabledReason}
                  refsSnapshot={snapshot}
                  repositoryGeneration={snapshot?.generation ?? null}
                  selectedBranchName={historySelectedBranch}
                  signalGeneration={signalGeneration}
                  signalPending={signalPending}
                  projectRef={projectRef}
                  rewriteDisabledReason={rewriteDisabledReason}
                  scope={scope}
                  tagDisabledReason={tagDisabledReason}
                  onAction={handleHistoryAction}
                  onCloseCompare={() => setCompareTargetBranch(null)}
                  onHistoryScopeChange={setHistoryScope}
                  onOpenCheckoutFile={onOpenCheckoutFile}
                  onRefreshRefs={refreshRefs}
                />
              ) : null}
            </TabsPanel>
            <TabsPanel className="flex min-h-0 flex-1 flex-col gap-0 p-4" value="worktrees">
              {activeTab === "worktrees" ? (
                <GitManagerWorktreesView
                  adoptedStatuses={adoptedStatuses}
                  catalogError={catalogError}
                  catalogPending={catalogPending}
                  catalogWorktrees={worktrees}
                  environmentId={environmentId}
                  mainCheckoutCwd={mainCheckoutCwd}
                  openInEditorDisabledReason={openWorktreeInEditorDisabledReason}
                  operationRunning={operationRunning}
                  projectId={projectId}
                  refsWorktrees={snapshot?.worktrees ?? EMPTY_REFS_WORKTREES}
                  selectedWorktreeCwd={cwd}
                  worktreeLifecycleDisabledReason={worktreeLifecycleDisabledReason}
                  onLockWorktree={async (path, reason) => {
                    await executeOperation({
                      _tag: "worktree-lock",
                      cwd,
                      projectId,
                      path,
                      ...(reason !== undefined ? { reason } : {}),
                    });
                    onRefreshCatalog();
                  }}
                  onOpenInEditor={onOpenWorktreeInEditor}
                  onOpenThread={onOpenThread}
                  onQuiescePath={onQuiesceRemovalPath}
                  onRefresh={() => {
                    refreshRefs();
                    onRefreshCatalog();
                  }}
                  onUnlockWorktree={async (path) => {
                    await executeOperation({
                      _tag: "worktree-unlock",
                      cwd,
                      projectId,
                      path,
                    });
                    onRefreshCatalog();
                  }}
                  onViewHere={handleSelectedWorktreeChangeFromSurface}
                  onWorktreeRemoved={(removedPath) => {
                    if (removedPath === cwd) {
                      handleSelectedWorktreeChangeFromSurface(mainCheckoutCwd);
                    }
                    refreshRefs();
                    onRefreshCatalog();
                  }}
                />
              ) : null}
            </TabsPanel>
            <TabsPanel className="flex min-h-0 flex-1 flex-col gap-3 p-4" value="stash">
              {repositoryUnavailable !== null ? (
                <GitManagerRepositoryUnavailable
                  title="Could not load stashes"
                  reason={repositoryUnavailable}
                  cwd={cwd}
                  retrying={retrying}
                  onRetry={onRetry}
                />
              ) : activeTab === "stash" ? (
                <GitManagerStashView
                  blockedReasons={stashBlockedReasons}
                  entries={stashes}
                  isNarrow={isNarrow}
                  openCheckoutFileDisabledReason={openCheckoutFileDisabledReason}
                  operationRunning={operationRunning}
                  projectRef={projectRef}
                  scope={scope}
                  selectedFilePath={selectedFilePath}
                  selectedStashSha={selectedStashSha}
                  stashKeepIndexDisabledReason={stashKeepIndexDisabledReason}
                  stashMergeDisabledReason={stashMergeDisabledReason}
                  stashesError={stashesQuery.error}
                  stashesPending={stashesQuery.isPending}
                  onApply={runStashApply}
                  onCreateStash={handleCreateStash}
                  onDrop={runStashDrop}
                  onOpenCheckoutFile={onOpenCheckoutFile}
                  onPop={runStashPop}
                  onRefreshStashes={revalidateStashes}
                  onSelectFile={selectStashFile}
                  onSelectStash={selectStash}
                />
              ) : null}
            </TabsPanel>
            <TabsPanel className="flex min-h-0 flex-1 flex-col gap-0 p-4" value="reflog">
              {repositoryUnavailable !== null ? (
                <GitManagerRepositoryUnavailable
                  title="Could not load reflog"
                  reason={repositoryUnavailable}
                  cwd={cwd}
                  retrying={retrying}
                  onRetry={onRetry}
                />
              ) : activeTab === "reflog" ? (
                <GitManagerReflogView
                  branchCreateDisabledReason={branchSyncDisabledReason}
                  error={reflogQuery.error}
                  isPending={reflogQuery.isPending}
                  operationRunning={operationRunning}
                  reflogDisabledReason={reflogDisabledReason}
                  resetDisabledReason={rewriteDisabledReason}
                  snapshot={reflogQuery.data ?? null}
                  onBranchHere={handleReflogBranchHere}
                  onRefresh={() => reflogQuery.refresh()}
                  onResetHere={handleReflogResetHere}
                />
              ) : null}
            </TabsPanel>
            <TabsPanel className="min-h-0 flex-1 gap-0 p-4" value="tags">
              {repositoryUnavailable !== null ? (
                <GitManagerRepositoryUnavailable
                  title="Could not load tags"
                  reason={repositoryUnavailable}
                  cwd={cwd}
                  retrying={retrying}
                  onRetry={onRetry}
                />
              ) : activeTab === "tags" ? (
                <GitManagerTagsView
                  collapsedSections={collapsedTagSections}
                  createTagDisabledReason={createTagDisabledReason}
                  refsPending={snapshot === null && refsQuery.error === null}
                  refsError={refsQuery.error}
                  refsLoaded={snapshot !== null}
                  refsRefreshing={refsQuery.isPending}
                  onCreateTag={openCreateTagFromTagsTab}
                  onRetryRefs={refreshRefs}
                  remotes={snapshot?.remotes ?? EMPTY_REMOTES}
                  scope={historyTagScope}
                  tagDisabledReason={tagDisabledReason}
                  tags={snapshot?.tags ?? EMPTY_TAGS}
                  onSectionCollapsedChange={handleTagSectionCollapsedChange}
                  onTagAction={handleTagRowAction}
                />
              ) : null}
            </TabsPanel>
          </Tabs>
        </div>
      )}
      {presentedMultiCommitState === null ? null : (
        <GitManagerMultiCommitOperationDialog
          disabledReason={multiCommitDisabledReason}
          state={presentedMultiCommitState}
          onAdvance={advanceMultiCommit}
          onCancel={cancelMultiCommitOperation}
          onConfirmAbort={confirmMultiCommitAbort}
        />
      )}
      <GitManagerBranchDialogs
        busy={operationRunning}
        dialog={historyBranchDialog}
        disabledReason={
          branchSyncDisabledReason ?? (signInPending ? "Finish or cancel the sign-in first." : null)
        }
        errorMessage={historyOperationError}
        signInPrompt={signInPrompt}
        refs={localBranches}
        remoteRefs={snapshot?.remoteBranches ?? EMPTY_REFS}
        onClose={closeHistoryBranchDialog}
        onSubmit={submitHistoryBranchDialog}
      />
      <GitManagerSwitchWithChangesDialog
        branchDisabledReason={branchSyncDisabledReason}
        branchName={switchTarget?.branch.name ?? "branch"}
        busy={operationRunning}
        errorMessage={historyOperationError}
        open={switchTarget !== null}
        stashDisabledReason={stashMergeDisabledReason}
        onOpenChange={handleChangeSwitchOpen}
        onResolve={handleResolveSwitch}
      />
      <GitManagerTagDialog
        action={tagDialog?.action ?? "create"}
        disabledReason={tagDisabledReason}
        existingTags={historyTagNames}
        open={tagDialog !== null}
        projectRef={projectRef}
        remote={historyTagRemote}
        scope={historyTagScope}
        tag={tagDialog?.tag ?? null}
        targetSha={tagDialog?.targetSha ?? null}
        onFinished={revalidateRefs}
        onOpenChange={closeHistoryTagDialog}
      />
      <GitManagerResetDialog
        busy={operationRunning}
        disabledReason={rewriteDisabledReason}
        errorCode={activeResetErrorCode}
        errorMessage={activeResetErrorMessage}
        expectedHeadSha={activeResetTarget?.expectedHeadSha ?? null}
        isDirty={
          activeResetTarget === null
            ? undefined
            : discoveredResetDirty
              ? true
              : activeResetTarget.isDirty
        }
        rewindsPushed={
          activeResetTarget === null
            ? undefined
            : discoveredResetPushed
              ? true
              : activeResetTarget.rewindsPushed
        }
        scopeKey={activeResetTarget?.scopeKey}
        sessionToken={activeResetTarget?.sessionToken}
        sha={activeResetTarget?.sha ?? null}
        onClose={closeResetDialog}
        onConfirm={(mode, options) => void confirmReset(mode, options)}
      />
      <GitManagerMergeDialog
        disabledReason={stashMergeDisabledReason}
        mergeIntoAvailable={mergeIntoDisabledReason === null}
        sourceBranch={mergeFromBranch}
        key={mergeDialogKey}
        open={mergeDialogOpen}
        projectRef={projectRef}
        recentNames={recentNames}
        refs={localBranches}
        remoteRefs={snapshot?.remoteBranches ?? EMPTY_REFS}
        scope={scope}
        onFinished={handleMergeFinished}
        onOpenChange={setMergeDialogOpen}
        onRunningChange={setMergeRunning}
      />
      <GitManagerBranchWorktreeDialog
        branchName={worktreeDialogBranchRef?.name ?? null}
        branchRef={worktreeDialogBranchRef}
        projectRef={projectRef}
        onClose={() => setWorktreeDialogBranchRef(null)}
      />
      {setUpstreamBranch !== null ? (
        <GitManagerSetUpstreamDialog
          open
          branch={setUpstreamBranch}
          branchSyncDisabledReason={
            branchSyncDisabledReason ?? inProgressBlockedReason ?? setUpstreamUnavailableReason
          }
          busy={operationRunning}
          errorMessage={historyOperationError}
          remoteBranches={snapshot?.remoteBranches ?? EMPTY_REFS}
          remotes={remotes}
          setUpstreamDisabledReason={
            setUpstreamDisabledReason ?? inProgressBlockedReason ?? setUpstreamUnavailableReason
          }
          signInPrompt={signInPrompt}
          onClose={() => {
            if (!operationRunning) setSetUpstreamTarget(null);
          }}
          onLinkRemote={handleSetUpstreamLink}
          onPublishBranch={handleSetUpstreamPublish}
        />
      ) : null}
      {mergeRequestOpen ? (
        <GitManagerCreatePullRequestDialog
          open
          initialSourceBranch={mergeRequestSourceBranch}
          scope={scope}
          sharedRefsSnapshot={snapshot}
          onOpenChange={(nextOpen) => {
            setMergeRequestOpen(nextOpen);
            if (!nextOpen) setMergeRequestSourceBranch(null);
          }}
          onSettled={refreshRefs}
        />
      ) : null}
      {reflogCapabilityAvailable ? (
        <GitManagerUndoDialog
          ahead={currentAhead}
          branch={liveBranch}
          busy={operationRunning}
          checkoutLabel={liveCheckoutLabel}
          disabledReason={undoDisabledReason}
          undoCommitDisabledReason={commitOperationsDisabledReason}
          hasUpstream={currentHasUpstream}
          isDetached={isDetachedHead}
          isDirty={snapshot?.isDirty}
          liveHeadSha={liveHeadSha}
          open={activeUndoSession !== null}
          reflogDisabledReason={reflogDisabledReason}
          resetErrorCode={activeUndoResetErrorCode}
          resetErrorMessage={activeUndoResetErrorMessage}
          scope={scope}
          scopeKey={activeUndoSession?.scopeKey ?? resetScopeKey}
          sessionToken={activeUndoSession?.sessionToken ?? 0}
          tags={snapshot?.tags ?? EMPTY_TAGS}
          onClearResetError={clearUndoResetError}
          onClose={closeUndoDialog}
          onReset={handleUndoDialogReset}
          onUndoCommit={handleUndoDialogCommit}
        />
      ) : null}
      <GitManagerCommandSearch
        actions={commandActions}
        open={commandSearchOpen}
        onOpenChange={setCommandSearchOpen}
      />
    </div>
  );
});

const VALID_GIT_MANAGER_TABS = new Set<GitManagerTab>([
  "history",
  "changes",
  "worktrees",
  "stash",
  "reflog",
  "tags",
  "overview",
]);

export const GitManagerPanel = memo(function GitManagerPanel({
  projectRef,
  reviewLauncher,
  onOpenCheckoutFile,
  openCheckoutFileDisabledReason: openCheckoutFileDisabledReasonProp,
  onOpenThread,
  onOpenProject,
  onOpenPullRequestsSurface,
  onOpenPullRequest,
}: GitManagerPanelProps) {
  // Reconnecting unmounts the surfaces, not the route: keep their transition memory here
  // so only a real panel opening or checkout change starts a fresh baseline.
  const tabTransitionBaselineRef = useRef<GitManagerTabTransitionBaseline | null>(null);
  const { environmentId, projectId } = projectRef;
  const stableProjectRef = useMemo(
    () => ({ environmentId, projectId }) as ScopedProjectRef,
    [environmentId, projectId],
  );
  const project = useProject(stableProjectRef);
  const connection = useEnvironmentConnectionState(environmentId);
  const environmentLabel = useEnvironment(environmentId)?.label ?? "this environment";
  const serverConfig = useServerConfigs().get(environmentId) ?? null;
  const availableEditors = serverConfig?.availableEditors ?? EMPTY_EDITORS;
  const hasAvailableEditors = availableEditors.length > 0;
  const openInPreferredEditor = useOpenInPreferredEditor(environmentId, availableEditors);
  const handleOpenCheckoutFile = useCallback(
    (targetCwd: string, relativePath: string) => {
      if (
        openCheckoutFileDisabledReasonProp !== undefined &&
        openCheckoutFileDisabledReasonProp(targetCwd) !== null
      ) {
        return;
      }
      if (onOpenCheckoutFile !== undefined) {
        onOpenCheckoutFile(targetCwd, relativePath);
        return;
      }
      if (!hasAvailableEditors) return;
      void openInPreferredEditor(joinWorkspacePath(targetCwd, relativePath));
    },
    [
      hasAvailableEditors,
      onOpenCheckoutFile,
      openCheckoutFileDisabledReasonProp,
      openInPreferredEditor,
    ],
  );
  const handleOpenWorktreeInEditor = useCallback(
    (worktreePath: string) => {
      if (!hasAvailableEditors) return;
      void openInPreferredEditor(worktreePath);
    },
    [hasAvailableEditors, openInPreferredEditor],
  );
  const openWorktreeInEditorDisabledReason = hasAvailableEditors
    ? null
    : "Configure an editor in Settings to open worktrees in your editor.";
  const availability = resolveGitManagerAvailability(
    connection.data,
    serverConfig,
    environmentLabel,
  );
  const capabilityDisabledReasons = resolveGitManagerCapabilityDisabledReasons(serverConfig);
  const catalogProjectId = project?.id ?? null;
  const storeKey = projectKey(stableProjectRef);
  const [selectionOwnerKey, setSelectionOwnerKey] = useState<string | null>(null);
  const [quiescedRemovalPath, setQuiescedRemovalPath] = useState<string | null>(null);
  const selectViewState = useCallback(
    (state: ReturnType<typeof useGitManagerStore.getState>) =>
      state.byProjectKey[storeKey] ?? DEFAULT_GIT_MANAGER_VIEW_STATE,
    [storeKey],
  );
  const viewState = useGitManagerStore(selectViewState);
  const touchProject = useGitManagerStore((state) => state.touchProject);
  const setActiveTab = useGitManagerStore((state) => state.setActiveTab);
  const setSelectedWorktree = useGitManagerStore((state) => state.setSelectedWorktree);

  useEffect(() => {
    touchProject({ environmentId, projectId } as ScopedProjectRef);
  }, [environmentId, projectId, touchProject]);

  const mainCheckoutCwd = project?.workspaceRoot ?? null;
  const sessionSelectedWorktreeCwd =
    selectionOwnerKey === storeKey ? viewState.selectedWorktreeCwd : null;
  const shouldReadCatalog =
    availability.kind === "ready" &&
    catalogProjectId !== null &&
    viewState.activeTab === "worktrees";
  const catalogAtom = useMemo(
    () =>
      shouldReadCatalog
        ? worktreeEnvironment.catalog({
            environmentId,
            input: { projectId: catalogProjectId },
          })
        : null,
    [catalogProjectId, environmentId, shouldReadCatalog],
  );
  const catalog = useEnvironmentQuery(catalogAtom);
  const worktrees = catalog.data?.worktrees ?? EMPTY_WORKTREES;
  const adoptedStatuses = catalog.data?.adoptedWorkspaces ?? EMPTY_ADOPTED_STATUSES;
  const activeCwd =
    mainCheckoutCwd === null
      ? null
      : selectedCheckoutCwd(
          sessionSelectedWorktreeCwd,
          mainCheckoutCwd,
          worktrees,
          catalog.data !== null,
        );
  const catalogRejectedSelection =
    shouldReadCatalog &&
    catalog.data !== null &&
    mainCheckoutCwd !== null &&
    sessionSelectedWorktreeCwd !== null &&
    sessionSelectedWorktreeCwd !== mainCheckoutCwd &&
    !worktrees.some((worktree) => worktree.path === sessionSelectedWorktreeCwd);
  useEffect(() => {
    if (!catalogRejectedSelection) return;
    setSelectedWorktree(stableProjectRef, null);
  }, [catalogRejectedSelection, setSelectedWorktree, stableProjectRef]);
  const activeScope = useMemo(
    () => ({ environmentId, cwd: activeCwd ?? "" }),
    [activeCwd, environmentId],
  );
  const openCheckoutFileDisabledReason = useMemo(() => {
    if (openCheckoutFileDisabledReasonProp !== undefined) {
      return openCheckoutFileDisabledReasonProp(activeScope.cwd);
    }
    if (onOpenCheckoutFile !== undefined) return null;
    return hasAvailableEditors
      ? null
      : "Configure an editor in Settings to open files in your editor.";
  }, [
    activeScope.cwd,
    hasAvailableEditors,
    onOpenCheckoutFile,
    openCheckoutFileDisabledReasonProp,
  ]);
  const environmentReady = availability.kind === "ready";
  const statusAtom = useMemo(
    () =>
      environmentReady && activeCwd !== null
        ? vcsEnvironment.status({ environmentId, input: { cwd: activeCwd } })
        : null,
    [activeCwd, environmentId, environmentReady],
  );
  const statusQuery = useEnvironmentQuery(statusAtom);
  const repositoryUnavailable = resolveGitManagerRepositoryUnavailable(
    statusQuery.error === null ? statusQuery.data : null,
  );
  const repositoryDisabledReason =
    repositoryUnavailable === null
      ? null
      : gitManagerRepositoryUnavailableCopy(repositoryUnavailable, activeScope.cwd).message;
  const effectiveDisabledReasons = {
    commitOperations: repositoryDisabledReason ?? capabilityDisabledReasons.commitOperations,
    branchSync: repositoryDisabledReason ?? capabilityDisabledReasons.branchSync,
    stashMerge: repositoryDisabledReason ?? capabilityDisabledReasons.stashMerge,
    rewrite: repositoryDisabledReason ?? capabilityDisabledReasons.rewrite,
    tag: repositoryDisabledReason ?? capabilityDisabledReasons.tag,
    setUpstream: repositoryDisabledReason ?? capabilityDisabledReasons.setUpstream,
    branchCompare: repositoryDisabledReason ?? capabilityDisabledReasons.branchCompare,
    worktreeLifecycle: repositoryDisabledReason ?? capabilityDisabledReasons.worktreeLifecycle,
    stashKeepIndex: repositoryDisabledReason ?? capabilityDisabledReasons.stashKeepIndex,
    reflog: repositoryDisabledReason ?? capabilityDisabledReasons.reflog,
    codeReview:
      serverConfig?.environment.capabilities?.codeReviews === true
        ? null
        : "Requires a newer BiBCode server.",
  };
  const signalQuiescedForActive =
    quiescedRemovalPath !== null && activeCwd !== null && quiescedRemovalPath === activeCwd;
  const signalAtom = useMemo(
    () =>
      availability.kind === "ready" &&
      activeCwd !== null &&
      !signalQuiescedForActive &&
      capabilityDisabledReasons.liveSignal === null
        ? gitManagerEnvironment.signalWithDegradedFocusRefresh({
            environmentId,
            input: { cwd: activeCwd },
          })
        : null,
    [
      activeCwd,
      availability.kind,
      capabilityDisabledReasons.liveSignal,
      environmentId,
      signalQuiescedForActive,
    ],
  );
  const signalQuery = useEnvironmentQuery(signalAtom);
  const signalGeneration = signalQuery.data?.generation ?? null;
  // A failed subscription is not pending: History then reads without a signal.
  const signalPending =
    signalAtom !== null && signalQuery.data === null && signalQuery.error === null;
  const committedSignalStateRef = useRef<{
    readonly activeCwd: string | null;
    readonly quiescedRemovalPath: string | null;
    readonly signalActiveForCwd: string | null;
  }>({
    activeCwd,
    quiescedRemovalPath,
    signalActiveForCwd: signalAtom !== null ? activeCwd : null,
  });
  const pendingQuiesceResolversRef = useRef<
    Array<{ readonly path: string | null; readonly resolve: () => void }>
  >([]);

  useEffect(() => {
    const signalActiveForCwd = signalAtom !== null ? activeCwd : null;
    committedSignalStateRef.current = {
      activeCwd,
      quiescedRemovalPath,
      signalActiveForCwd,
    };
    const pending = pendingQuiesceResolversRef.current;
    if (pending.length === 0) return;
    const remaining: Array<{ readonly path: string | null; readonly resolve: () => void }> = [];
    for (const waiter of pending) {
      const satisfied =
        quiescedRemovalPath === waiter.path &&
        (waiter.path === null ||
          (signalActiveForCwd !== waiter.path &&
            (mainCheckoutCwd === null || activeCwd !== waiter.path)));
      if (satisfied) {
        waiter.resolve();
      } else {
        remaining.push(waiter);
      }
    }
    pendingQuiesceResolversRef.current = remaining;
  }, [activeCwd, mainCheckoutCwd, quiescedRemovalPath, signalAtom]);

  useEffect(
    () => () => {
      const pending = pendingQuiesceResolversRef.current;
      pendingQuiesceResolversRef.current = [];
      for (const waiter of pending) {
        waiter.resolve();
      }
    },
    [],
  );

  const handleTabChange = useCallback(
    (value: string | number | null) => {
      if (typeof value === "string" && VALID_GIT_MANAGER_TABS.has(value as GitManagerTab)) {
        setActiveTab(stableProjectRef, value as GitManagerTab);
      }
    },
    [setActiveTab, stableProjectRef],
  );
  const handleWorktreeChange = useCallback(
    (cwd: string) => {
      setSelectionOwnerKey(storeKey);
      setSelectedWorktree(stableProjectRef, cwd);
    },
    [setSelectedWorktree, stableProjectRef, storeKey],
  );
  const handleQuiesceRemovalPath = useCallback(
    async (path: string | null) => {
      const committed = committedSignalStateRef.current;
      const alreadySatisfied =
        committed.quiescedRemovalPath === path &&
        (path === null ||
          (committed.signalActiveForCwd !== path &&
            (mainCheckoutCwd === null || committed.activeCwd !== path)));
      if (alreadySatisfied) {
        return;
      }
      await new Promise<void>((resolve) => {
        pendingQuiesceResolversRef.current.push({ path, resolve });
        setQuiescedRemovalPath(path);
        if (path !== null && activeCwd === path && mainCheckoutCwd !== null) {
          setSelectionOwnerKey(storeKey);
          setSelectedWorktree(stableProjectRef, mainCheckoutCwd);
        }
      });
    },
    [activeCwd, mainCheckoutCwd, setSelectedWorktree, stableProjectRef, storeKey],
  );
  const handleRefreshCatalog = useCallback(() => {
    catalog.refresh();
  }, [catalog]);

  if (availability.kind !== "ready") {
    // Pending is a transient wait, not a failure: say what is awaited without the error card.
    return availability.kind === "pending" ? (
      <LoadingState label={unavailableReason(availability)} />
    ) : (
      <GitManagerUnavailableState reason={unavailableReason(availability)} />
    );
  }
  if (project === null || mainCheckoutCwd === null || activeCwd === null) {
    return <GitManagerUnavailableState reason="Waiting for project data." />;
  }

  return (
    <GitManagerImageDiffModeProvider projectRef={stableProjectRef}>
      <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background">
        <GitManagerRepositorySurfaces
          activeTab={viewState.activeTab}
          adoptedStatuses={adoptedStatuses}
          branchCompareDisabledReason={effectiveDisabledReasons.branchCompare}
          branchSyncDisabledReason={effectiveDisabledReasons.branchSync}
          commitOperationsDisabledReason={effectiveDisabledReasons.commitOperations}
          catalogError={
            catalog.error !== null && repositoryUnavailable !== null
              ? repositoryDisabledReason
              : catalog.error
          }
          catalogPending={catalog.isPending && catalog.data === null}
          codeReviewDisabledReason={effectiveDisabledReasons.codeReview}
          commitSearchDisabledReason={capabilityDisabledReasons.commitSearch}
          liveSignalDisabledReason={capabilityDisabledReasons.liveSignal}
          mainCheckoutCwd={mainCheckoutCwd}
          mergeIntoDisabledReason={capabilityDisabledReasons.mergeInto}
          onOpenCheckoutFile={handleOpenCheckoutFile}
          onOpenProject={onOpenProject}
          onOpenPullRequest={onOpenPullRequest}
          onOpenPullRequestsSurface={onOpenPullRequestsSurface}
          onOpenThread={onOpenThread}
          onOpenWorktreeInEditor={handleOpenWorktreeInEditor}
          onQuiesceRemovalPath={handleQuiesceRemovalPath}
          onRefreshCatalog={handleRefreshCatalog}
          onSelectedWorktreeChange={handleWorktreeChange}
          onTabChange={handleTabChange}
          openCheckoutFileDisabledReason={openCheckoutFileDisabledReason}
          openWorktreeInEditorDisabledReason={openWorktreeInEditorDisabledReason}
          overviewBranchSyncDisabledReason={capabilityDisabledReasons.branchSync}
          overviewStashMergeDisabledReason={capabilityDisabledReasons.stashMerge}
          projectRef={stableProjectRef}
          pullRequestsDisabledReason={capabilityDisabledReasons.pullRequests}
          reflogCapabilityAvailable={capabilityDisabledReasons.reflog === null}
          reflogDisabledReason={effectiveDisabledReasons.reflog}
          repoOverviewDisabledReason={capabilityDisabledReasons.repoOverview}
          repositoryUnavailable={repositoryUnavailable}
          reviewLauncher={reviewLauncher ?? null}
          rewriteDisabledReason={effectiveDisabledReasons.rewrite}
          scope={activeScope}
          setUpstreamDisabledReason={effectiveDisabledReasons.setUpstream}
          signalGeneration={signalGeneration}
          signalPending={signalPending}
          stashKeepIndexDisabledReason={effectiveDisabledReasons.stashKeepIndex}
          stashMergeDisabledReason={effectiveDisabledReasons.stashMerge}
          tabTransitionBaselineRef={tabTransitionBaselineRef}
          tagDisabledReason={effectiveDisabledReasons.tag}
          worktreeLifecycleDisabledReason={effectiveDisabledReasons.worktreeLifecycle}
          worktrees={worktrees}
        />
      </div>
    </GitManagerImageDiffModeProvider>
  );
});
