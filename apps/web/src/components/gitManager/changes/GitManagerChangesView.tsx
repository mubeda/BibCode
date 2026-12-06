import { projectKey } from "@bibcode/client-runtime/state/entities";
import { EnvironmentRpcUnavailableError } from "@bibcode/client-runtime/rpc";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@bibcode/client-runtime/state/runtime";
import {
  type ContextMenuItem,
  GitManagerOperationError,
  type EditorId,
  type EnvironmentId,
  type GitManagerKeptInStaging,
  type GitManagerRefsSnapshot,
  type GitManagerUndoCommitResult,
  type ScopedProjectRef,
  type VcsStatusResult,
} from "@bibcode/contracts";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useAtomValue } from "@effect/atom-react";
import { SearchIcon, XIcon } from "lucide-react";
import {
  type KeyboardEvent,
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { Button } from "~/components/ui/button";
import { LoadingState, RefreshRegion } from "~/components/ui/loading-state";
import { RetryButton, type RetryButtonProps } from "~/components/ui/retry-button";
import { Checkbox } from "~/components/ui/checkbox";
import { useOpenInPreferredEditor } from "~/editorPreferences";
import {
  DIFF_FOCUS_CONTEXT,
  diffChangeCommandForEvent,
  resolveShortcutCommand,
} from "~/keybindings";
import {
  CLIPBOARD_COPY_FAILED_DESCRIPTION,
  writeTextToClipboard,
} from "~/hooks/useCopyToClipboard";
import { toastManager } from "~/components/ui/toast";
import { readLocalApi } from "~/localApi";

import {
  discardRecoveryKey,
  NO_DISCARD_RECOVERY_NOTICES,
  useGitDiscardRecoveryStore,
} from "../../../gitDiscardRecoveryStore";
import { DEFAULT_GIT_MANAGER_VIEW_STATE, useGitManagerStore } from "../../../gitManagerStore";
import { useProject, useServerConfigs } from "../../../state/entities";
import { gitManagerEnvironment } from "../../../state/gitManager";
import { useEnvironmentQuery } from "../../../state/query";
import { primaryServerKeybindingsAtom } from "../../../state/server";
import { shellEnvironment } from "../../../state/shell";
import { useAtomCommand } from "../../../state/use-atom-command";
import { vcsEnvironment } from "../../../state/vcs";
import { GitManagerRepositoryUnavailable } from "../GitManagerRepositoryUnavailable";
import type { RepositoryUnavailable } from "../gitManagerRepositoryAvailability";
import { joinWorkspacePath, parentRelativePath } from "../../files/FileTreeContextMenu.logic";
import { GitManagerAgentActivity } from "./GitManagerAgentActivity";
import type { GitManagerReviewLauncher } from "../branches/GitManagerBranchContextMenu";
import { GitManagerChangesSplit, GitManagerCommitPane } from "./GitManagerChangesPanes";
import { GitManagerCommitBox, type GitManagerCommitSubmission } from "./GitManagerCommitBox";
import { GitManagerDiscardDialog } from "./GitManagerDiscardDialog";
import {
  GitManagerDiffPane,
  type GitManagerDiffPaneHandle,
  type GitManagerPartialArea,
} from "./GitManagerDiffPane";
import { GitManagerChangesList } from "./GitManagerChangesList";
import {
  buildChangeRows,
  changeRowsHeader,
  DEFAULT_CHANGE_FILTERS,
  type ChangeFilters,
  type ChangeRow,
} from "./changesList.logic";
import { GitManagerDisabledReasonButton } from "../GitManagerDisabledReasonButton";

export interface GitManagerSharedRefsQuery {
  readonly data: GitManagerRefsSnapshot | null;
  readonly error: string | null;
  readonly isPending: boolean;
  readonly emission: AsyncResult.AsyncResult<GitManagerRefsSnapshot, unknown>;
  readonly refresh: () => void;
  readonly revalidate: () => void;
}

export interface GitManagerChangesViewProps {
  readonly scope: { readonly environmentId: EnvironmentId; readonly cwd: string };
  readonly projectRef: ScopedProjectRef;
  readonly repositoryUnavailable: RepositoryUnavailable;
  /** The persistent surfaces owner is replacing the refs failure observed during the break. */
  readonly refsRecovering: boolean;
  readonly retrying: boolean;
  readonly onRetry: () => void;
  /** Shared `getRefs` state owned by `GitManagerPanel` to avoid duplicate subscriptions. */
  readonly sharedRefs?: GitManagerSharedRefsQuery;
  /** Shared header-aware undo handler owned by `GitManagerPanel`. */
  readonly onUndoCommit?: () => Promise<GitManagerUndoCommitResult | null>;
  readonly codeReviewDisabledReason?: string | null | undefined;
  readonly reviewLauncher?: GitManagerReviewLauncher | null | undefined;
  readonly onOpenCheckoutFile?: ((cwd: string, path: string) => void) | undefined;
  readonly openCheckoutFileDisabledReason?: string | null | undefined;
  readonly onWorkingTreeMutationStarted?: (() => void) | undefined;
}

type ChangeContextAction =
  | "ignore-file"
  | "ignore-folder"
  | "ignore-extension"
  | "discard"
  | "toggle-inclusion"
  | "copy-path"
  | "copy-relative-path"
  | "reveal"
  | "open-editor";

const REFRESH_STATUS = "Refreshing changes…";
const EMPTY_PATHS: ReadonlyArray<string> = Object.freeze([]);
const EMPTY_EDITORS: ReadonlyArray<EditorId> = Object.freeze([]);
const EMPTY_FILES: VcsStatusResult["workingTree"]["files"] = Object.freeze([]);
const FILTER_NAMES: ReadonlyArray<keyof ChangeFilters> = Object.freeze([
  "included",
  "excluded",
  "new",
  "modified",
  "deleted",
]);
const isEnvironmentRpcUnavailableError = Schema.is(EnvironmentRpcUnavailableError);
const isGitManagerOperationError = Schema.is(GitManagerOperationError);

interface PendingDiscard {
  readonly paths: ReadonlyArray<string>;
  readonly disposition: "trash" | "permanent";
}

// Sets the busy flag for the length of one mutation. The React Compiler skips the
// body of a `try` without a `catch` when it infers a callback's dependencies, so
// callbacks keep that `try` here.
async function runWhileBusy<T>(
  setBusy: (busy: boolean) => void,
  run: () => Promise<T>,
): Promise<T> {
  setBusy(true);
  try {
    return await run();
  } finally {
    setBusy(false);
  }
}

function isEnvironmentUnavailable(
  emission: AsyncResult.AsyncResult<unknown, unknown> | undefined,
): boolean {
  return (
    emission?._tag === "Failure" && isEnvironmentRpcUnavailableError(Cause.squash(emission.cause))
  );
}

function fileExtension(path: string): string | null {
  const separator = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const dot = path.lastIndexOf(".");
  return dot > separator && dot < path.length - 1 ? path.slice(dot) : null;
}

function contextMenuItems(
  row: ChangeRow,
  editorAvailable: boolean,
  revealAvailable: boolean,
  commitOperationsAvailable: boolean,
): ContextMenuItem<ChangeContextAction>[] {
  const extension = fileExtension(row.path);
  const ignoreExtensionItems: ContextMenuItem<ChangeContextAction>[] =
    extension === null
      ? []
      : (
          [
            {
              id: "ignore-extension",
              label: `Ignore all ${extension}`,
              disabled: true,
            },
          ] satisfies ContextMenuItem<ChangeContextAction>[]
        ).slice(0, 5);
  const inclusionDisabled = row.conflicted || row.disabledReason !== null;
  return [
    { id: "ignore-file", label: "Ignore file", disabled: true },
    {
      id: "ignore-folder",
      label: "Ignore folder",
      disabled: true,
    },
    ...ignoreExtensionItems,
    {
      id: "toggle-inclusion",
      label: row.inclusion === "none" ? "Include selected" : "Exclude selected",
      disabled: inclusionDisabled,
    },
    { id: "discard", label: "Discard changes", disabled: !commitOperationsAvailable },
    { id: "copy-path", label: "Copy path", icon: "copy" },
    { id: "copy-relative-path", label: "Copy relative path", icon: "copy" },
    { id: "reveal", label: "Reveal", disabled: !revealAvailable },
    { id: "open-editor", label: "Open in editor", disabled: !editorAvailable },
  ];
}

function errorPanel(title: string, message: string, retry: RetryButtonProps) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-6" role="alert">
      <div className="max-w-md text-center">
        <p className="font-medium text-sm text-foreground">{title}</p>
        <p className="mt-1 text-sm text-muted-foreground">{message}</p>
        <RetryButton className="mt-3" {...retry} />
      </div>
    </div>
  );
}

const MAX_KEPT_PATHS_NAMED = 3;

/** What a permanent discard left in place (an ignored file, or one in a linked folder). */
function keptAfterPermanentDiscard(paths: ReadonlyArray<string>): string {
  const named = paths.slice(0, MAX_KEPT_PATHS_NAMED).join(", ");
  const more =
    paths.length > MAX_KEPT_PATHS_NAMED ? ` and ${paths.length - MAX_KEPT_PATHS_NAMED} more` : "";
  const pronoun = paths.length === 1 ? "it" : "them";
  return `Kept ${named}${more}: ignored files and files in linked folders can't be discarded here. Remove ${pronoun} in your file manager.`;
}

/** Entries the Trash refused whose name was taken meanwhile: not in the working tree any more. */
function keptInStagingMessage(kept: ReadonlyArray<GitManagerKeptInStaging>): string {
  const [first] = kept;
  if (kept.length === 1 && first !== undefined) {
    return `${first.path} isn't in your working tree. The Trash refused it and something new took its name, so it's kept in the Git directory at ${first.stagedAt}. Once the name is free, any discard here moves it back, or move it back yourself.`;
  }
  const named = kept
    .slice(0, MAX_KEPT_PATHS_NAMED)
    .map((entry) => `${entry.path} at ${entry.stagedAt}`)
    .join("; ");
  const more =
    kept.length > MAX_KEPT_PATHS_NAMED ? ` and ${kept.length - MAX_KEPT_PATHS_NAMED} more` : "";
  return `${kept.length} files aren't in your working tree. The Trash refused them and something new took their names, so they're kept in the Git directory: ${named}${more}. Once the names are free, any discard here moves them back, or move them back yourself.`;
}

function gitManagerMutationErrorMessage(error: unknown): string {
  if (isGitManagerOperationError(error)) {
    return error.blocked?.message ?? error.message;
  }
  return error instanceof Error && error.message.trim().length > 0
    ? error.message
    : "Git could not complete the requested operation.";
}

export const GitManagerChangesView = memo(function GitManagerChangesView({
  scope,
  projectRef,
  repositoryUnavailable,
  refsRecovering,
  retrying,
  onRetry,
  sharedRefs,
  onUndoCommit,
  codeReviewDisabledReason = null,
  reviewLauncher = null,
  onOpenCheckoutFile,
  openCheckoutFileDisabledReason,
  onWorkingTreeMutationStarted,
}: GitManagerChangesViewProps) {
  const { environmentId, cwd } = scope;
  const { projectId } = projectRef;
  const stableProjectRef = useMemo(
    () => ({ environmentId, projectId }) as ScopedProjectRef,
    [environmentId, projectId],
  );
  const storeKey = projectKey(stableProjectRef);
  const selectFilterText = useCallback(
    (state: ReturnType<typeof useGitManagerStore.getState>) =>
      (state.byProjectKey[storeKey] ?? DEFAULT_GIT_MANAGER_VIEW_STATE).filterText,
    [storeKey],
  );
  const selectSelectedPath = useCallback(
    (state: ReturnType<typeof useGitManagerStore.getState>) =>
      (state.byProjectKey[storeKey] ?? DEFAULT_GIT_MANAGER_VIEW_STATE).selectedFilePath,
    [storeKey],
  );
  const filterText = useGitManagerStore(selectFilterText);
  const deferredFilterText = useDeferredValue(filterText);
  const selectedPath = useGitManagerStore(selectSelectedPath);
  const setFilterText = useGitManagerStore((state) => state.setFilterText);
  const setSelectedFile = useGitManagerStore((state) => state.setSelectedFile);
  const [filters, setFilters] = useState<ChangeFilters>(() => DEFAULT_CHANGE_FILTERS);
  const [inclusionOverrides, setInclusionOverrides] = useState<ReadonlyMap<string, "all" | "none">>(
    () => new Map(),
  );
  const [mutationBusy, setMutationBusy] = useState(false);
  const [mutationError, setMutationError] = useState<string | null>(null);
  // Where discarded files were kept. Held in a store, apart from `mutationError` (which every
  // action clears), so it survives the permanent-discard confirmation and leaving the tab.
  const recoveryKey = discardRecoveryKey(environmentId, cwd);
  const recoveryNotices = useGitDiscardRecoveryStore(
    (state) => state.noticesByCheckout[recoveryKey] ?? NO_DISCARD_RECOVERY_NOTICES,
  );
  const addRecoveryNotice = useGitDiscardRecoveryStore((state) => state.addNotice);
  const dismissRecoveryNotices = useGitDiscardRecoveryStore((state) => state.dismissNotices);
  const [pendingDiscard, setPendingDiscard] = useState<PendingDiscard | null>(null);
  const readsAvailable =
    sharedRefs !== undefined || typeof gitManagerEnvironment.getRefs === "function";
  const project = useProject(stableProjectRef);
  const serverConfig = useServerConfigs().get(environmentId) ?? null;

  const statusAtom = useMemo(
    () => (readsAvailable ? vcsEnvironment.status({ environmentId, input: { cwd } }) : null),
    [cwd, environmentId, readsAvailable],
  );
  const refsAtom = useMemo(() => {
    if (sharedRefs !== undefined) return null;
    const getRefs = gitManagerEnvironment.getRefs;
    return typeof getRefs === "function" ? getRefs({ environmentId, input: { cwd } }) : null;
  }, [cwd, environmentId, sharedRefs]);
  const latestCommitAtom = useMemo(() => {
    const getCommits = gitManagerEnvironment.getCommits;
    return typeof getCommits === "function"
      ? getCommits({ environmentId, input: { cwd, offset: 0, limit: 1 } })
      : null;
  }, [cwd, environmentId]);
  const statusQuery = useEnvironmentQuery(statusAtom);
  const ownRefsQuery = useEnvironmentQuery(refsAtom);
  const refsQuery = sharedRefs ?? ownRefsQuery;
  const latestCommitQuery = useEnvironmentQuery(latestCommitAtom);
  // Finished mutations revalidate without clearing a transport cut-off.
  const revalidateRefs = refsQuery.revalidate;
  const revalidateLatestCommit = latestCommitQuery.revalidate;
  const repositoryReadable =
    repositoryUnavailable === null &&
    statusQuery.error === null &&
    statusQuery.data?.isRepo === true;
  const latestCommitFailed = latestCommitQuery.emission?._tag === "Failure";
  const latestCommitPending = latestCommitQuery.isPending;
  const retriedLatestCommitRef = useRef(false);
  useEffect(() => {
    // Allow one automatic retry per mount or recovery, even if that retry also fails.
    if (repositoryUnavailable !== null) {
      retriedLatestCommitRef.current = false;
      return;
    }
    if (
      !repositoryReadable ||
      !latestCommitFailed ||
      latestCommitPending ||
      retriedLatestCommitRef.current
    )
      return;
    retriedLatestCommitRef.current = true;
    revalidateLatestCommit();
  }, [
    latestCommitFailed,
    latestCommitPending,
    repositoryReadable,
    repositoryUnavailable,
    revalidateLatestCommit,
  ]);

  const availableEditors = serverConfig?.availableEditors ?? EMPTY_EDITORS;
  const openInPreferredEditor = useOpenInPreferredEditor(environmentId, availableEditors);
  const revealInFileManager = useAtomCommand(shellEnvironment.openInEditor, {
    reportFailure: false,
  });
  const refreshStatus = useAtomCommand(vcsEnvironment.refreshStatus, { reportFailure: false });
  const stageFiles = useAtomCommand(vcsEnvironment.stageFiles, { reportFailure: false });
  const unstageFiles = useAtomCommand(vcsEnvironment.unstageFiles, { reportFailure: false });
  const generateCommitMessage = useAtomCommand(
    vcsEnvironment.generateCommitMessage ?? vcsEnvironment.refreshStatus,
    { label: "generateCommitMessage", reportFailure: false },
  );
  const commit = useAtomCommand(gitManagerEnvironment.commit, { reportFailure: false });
  const undoCommit = useAtomCommand(gitManagerEnvironment.undoCommit, { reportFailure: false });
  const discard = useAtomCommand(gitManagerEnvironment.discard, { reportFailure: false });

  const files = statusQuery.data?.workingTree.files ?? EMPTY_FILES;
  const conflictedPaths = refsQuery.data?.conflictedPaths ?? EMPTY_PATHS;
  const partiallyStagedPaths = useMemo(() => {
    const staged = new Set<string>();
    const unstaged = new Set<string>();
    for (const file of files) {
      if (file.area === "staged") staged.add(file.path);
      else if (file.area !== undefined) unstaged.add(file.path);
    }
    const partial = new Set<string>();
    for (const path of staged) {
      if (unstaged.has(path)) partial.add(path);
    }
    return partial;
  }, [files]);
  const partiallyStagedKey = useMemo(
    () => [...partiallyStagedPaths].toSorted().join("\0"),
    [partiallyStagedPaths],
  );
  const [observedPartialKey, setObservedPartialKey] = useState(partiallyStagedKey);
  if (observedPartialKey !== partiallyStagedKey) {
    setObservedPartialKey(partiallyStagedKey);
    if (inclusionOverrides.size > 0) {
      let changed = false;
      const next = new Map(inclusionOverrides);
      for (const [path, override] of inclusionOverrides) {
        if (override === "all" && !partiallyStagedPaths.has(path)) {
          next.delete(path);
          changed = true;
        }
      }
      if (changed) setInclusionOverrides(next);
    }
  }
  const excludedPaths = useMemo(() => {
    const excluded = new Set<string>();
    for (const [path, override] of inclusionOverrides) {
      if (override === "none") excluded.add(path);
    }
    return excluded;
  }, [inclusionOverrides]);
  const activeIncludedPartialPaths = useMemo(() => {
    const active = new Set<string>();
    for (const [path, override] of inclusionOverrides) {
      if (override === "all" && partiallyStagedPaths.has(path)) active.add(path);
    }
    return active;
  }, [inclusionOverrides, partiallyStagedPaths]);
  const rows = useMemo(
    () =>
      buildChangeRows({
        files,
        conflictedPaths,
        submodulePaths: EMPTY_PATHS,
        filterText: deferredFilterText,
        filters,
        excludedPaths,
        includedPartialPaths: activeIncludedPartialPaths,
      }),
    [
      activeIncludedPartialPaths,
      conflictedPaths,
      deferredFilterText,
      excludedPaths,
      files,
      filters,
    ],
  );
  const rowsRef = useRef(rows);
  useLayoutEffect(() => {
    rowsRef.current = rows;
  }, [rows]);
  const header = useMemo(() => changeRowsHeader(rows), [rows]);
  const includedPaths = useMemo(() => {
    const conflicted = new Set(conflictedPaths);
    const included = new Set<string>();
    for (const file of files) {
      if (!excludedPaths.has(file.path) && !conflicted.has(file.path)) included.add(file.path);
    }
    return [...included];
  }, [conflictedPaths, excludedPaths, files]);
  const allChangedPaths = useMemo(() => [...new Set(files.map((file) => file.path))], [files]);
  const latestCommit = latestCommitQuery.data?.commits[0] ?? null;
  const localBranches = refsQuery.data?.localBranches ?? [];
  const currentBranch = localBranches.find((branch) => branch.current) ?? null;
  const currentBranchHasLocalCommit =
    currentBranch !== null && (currentBranch.upstream === null || currentBranch.ahead > 0);
  const latestCommittedAtMs = latestCommit?.committedAtMs ?? null;
  const latestCommitParentCount = latestCommit?.parents.length ?? 0;
  const latestLocalCommit = useMemo(
    () =>
      currentBranchHasLocalCommit && latestCommittedAtMs !== null
        ? { committedAtMs: latestCommittedAtMs, isMerge: latestCommitParentCount > 1 }
        : null,
    [currentBranchHasLocalCommit, latestCommitParentCount, latestCommittedAtMs],
  );
  const branch = refsQuery.data?.headRef ?? statusQuery.data?.refName ?? "HEAD";
  const commitOperationsAvailable =
    serverConfig?.environment?.capabilities.gitManagerCommitOperations === true;
  const commitDisabledReason = commitOperationsAvailable
    ? null
    : "This environment does not support Git Manager commit operations.";
  const partialStagingAvailable =
    serverConfig?.environment?.capabilities.gitManagerPartialStaging === true;
  const partialStagingDisabledReason = partialStagingAvailable
    ? null
    : "This environment does not support partial staging.";
  const selectedRow = useMemo(
    () => rows.find((row) => row.path === selectedPath) ?? null,
    [rows, selectedPath],
  );
  const selectedAreas = useMemo<ReadonlyArray<GitManagerPartialArea>>(() => {
    if (selectedRow?.area === "staged") return ["staged"];
    if (selectedRow?.area === "unstaged") return ["unstaged"];
    return ["unstaged", "staged"];
  }, [selectedRow?.area]);

  const [arrival, setArrival] = useState<{
    readonly path: string;
    readonly edge: "first" | "last";
  } | null>(null);
  const handleSelect = useCallback(
    (path: string) => {
      setArrival(null);
      setSelectedFile(stableProjectRef, path);
    },
    [setSelectedFile, stableProjectRef],
  );
  // Next and Previous change walk the changes of the selected file, then enter the next or
  // previous file of the list at its first or last change.
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const diffPaneRef = useRef<GitManagerDiffPaneHandle>(null);
  const selectedIndex = rows.findIndex((row) => row.path === selectedRow?.path);
  const stepFile = (direction: 1 | -1) => {
    const target = rows[selectedIndex + direction];
    if (target === undefined) {
      setArrival(null);
      return;
    }
    setArrival({ path: target.path, edge: direction === 1 ? "first" : "last" });
    setSelectedFile(stableProjectRef, target.path);
  };
  const handleNavigationKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = diffChangeCommandForEvent(
      resolveShortcutCommand(event, keybindings, { context: DIFF_FOCUS_CONTEXT }),
      event,
      keybindings,
    );
    if (step === null) return;
    event.preventDefault();
    const direction = step === "diff.nextChange" ? 1 : -1;
    if (diffPaneRef.current !== null) {
      diffPaneRef.current.goToChange(direction);
      return;
    }
    // Nothing is selected yet: start from the first (or last) file.
    const start = direction === 1 ? rows[0] : rows.at(-1);
    if (start === undefined) return;
    setArrival({ path: start.path, edge: direction === 1 ? "first" : "last" });
    setSelectedFile(stableProjectRef, start.path);
  };
  const handleToggle = useCallback((path: string) => {
    setInclusionOverrides((current) => {
      const next = new Map(current);
      if (current.get(path) === "none") next.set(path, "all");
      else next.set(path, "none");
      return next;
    });
  }, []);
  const hasExcludedVisible = useMemo(
    () =>
      rows.some(
        (row) => !row.conflicted && row.disabledReason === null && row.inclusion === "none",
      ),
    [rows],
  );
  const handleToggleAll = useCallback(() => {
    setInclusionOverrides((current) => {
      const next = new Map(current);
      for (const row of rows) {
        if (row.conflicted || row.disabledReason !== null) continue;
        if (hasExcludedVisible) {
          if (partiallyStagedPaths.has(row.path)) {
            // Preserve partial staging on bulk Select All (#488); only toggling the row opts into whole-file staging.
            next.delete(row.path);
          } else {
            next.set(row.path, "all");
          }
        } else {
          next.set(row.path, "none");
        }
      }
      return next;
    });
  }, [hasExcludedVisible, partiallyStagedPaths, rows]);
  const toggleFilter = useCallback((name: keyof ChangeFilters) => {
    setFilters((current) => ({ ...current, [name]: !current[name] }));
  }, []);
  const clearFilters = useCallback(() => {
    setFilterText(stableProjectRef, "");
    setFilters(DEFAULT_CHANGE_FILTERS);
  }, [setFilterText, stableProjectRef]);
  const handleCommit = useCallback(
    (input: GitManagerCommitSubmission) => {
      const selectedAtInvocation = new Set(includedPaths);
      const includeWholePartialAtInvocation = new Set(activeIncludedPartialPaths);
      const partialAtInvocation = new Set(
        includedPaths.filter(
          (path) => partiallyStagedPaths.has(path) && !includeWholePartialAtInvocation.has(path),
        ),
      );
      return runWhileBusy(setMutationBusy, async () => {
        setMutationError(null);
        onWorkingTreeMutationStarted?.();
        const freshStatus = await refreshStatus({ environmentId, input: { cwd } });
        if (freshStatus._tag === "Failure") {
          const message = gitManagerMutationErrorMessage(squashAtomCommandFailure(freshStatus));
          setMutationError(message);
          throw new Error(message);
        }

        const freshPaths = new Set(freshStatus.value.workingTree.files.map((file) => file.path));
        const freshStagedPaths = new Set<string>();
        for (const file of freshStatus.value.workingTree.files) {
          if (file.area === "staged") freshStagedPaths.add(file.path);
        }
        // If a partially staged path lost its staged changes externally before Commit ran,
        // abort instead of silently staging the whole working-tree file (#488).
        for (const path of partialAtInvocation) {
          if (freshPaths.has(path) && !freshStagedPaths.has(path)) {
            const message =
              "Staged changes changed before commit. Review the refreshed status before committing.";
            setMutationError(message);
            throw new Error(message);
          }
        }
        const pathsToStage = new Set<string>();
        const pathsToUnstage = new Set<string>();
        for (const file of freshStatus.value.workingTree.files) {
          if (selectedAtInvocation.has(file.path)) {
            const keepPartialStaging =
              freshStagedPaths.has(file.path) && !includeWholePartialAtInvocation.has(file.path);
            if (file.area !== "staged" && !keepPartialStaging) pathsToStage.add(file.path);
          } else if (file.area === "staged") {
            pathsToUnstage.add(file.path);
          }
        }
        if (selectedAtInvocation.size > 0 && pathsToStage.size === 0) {
          if (![...selectedAtInvocation].some((path) => freshPaths.has(path))) {
            const message =
              "The selected changes are no longer present. Review the refreshed status before committing.";
            setMutationError(message);
            throw new Error(message);
          }
        }
        if (pathsToUnstage.size > 0) {
          const result = await unstageFiles({
            environmentId,
            input: { cwd, filePaths: [...pathsToUnstage] },
          });
          if (result._tag === "Failure") {
            const message = gitManagerMutationErrorMessage(squashAtomCommandFailure(result));
            setMutationError(message);
            throw new Error(message);
          }
        }
        if (pathsToStage.size > 0) {
          const result = await stageFiles({
            environmentId,
            input: { cwd, filePaths: [...pathsToStage] },
          });
          if (result._tag === "Failure") {
            const message = gitManagerMutationErrorMessage(squashAtomCommandFailure(result));
            setMutationError(message);
            throw new Error(message);
          }
        }
        const result = await commit({
          environmentId,
          input: {
            cwd,
            summary: input.summary,
            description: input.description,
            amend: input.amend,
            noVerify: input.noVerify,
            signoff: input.signoff,
            allowEmpty: input.allowEmpty,
            coAuthors: [...input.coAuthors],
          },
        });
        if (result._tag === "Failure") {
          const message = gitManagerMutationErrorMessage(squashAtomCommandFailure(result));
          setMutationError(message);
          throw new Error(message);
        }
        setInclusionOverrides((current) => {
          if (current.size === 0) return current;
          const next = new Map(current);
          for (const [path, override] of current) {
            if (override === "all") next.delete(path);
          }
          return next;
        });
        revalidateRefs();
        revalidateLatestCommit();
      });
    },
    [
      activeIncludedPartialPaths,
      commit,
      cwd,
      environmentId,
      includedPaths,
      onWorkingTreeMutationStarted,
      partiallyStagedPaths,
      revalidateLatestCommit,
      revalidateRefs,
      refreshStatus,
      stageFiles,
      unstageFiles,
    ],
  );
  const handleUndo = useCallback(
    () =>
      runWhileBusy(setMutationBusy, async (): Promise<GitManagerUndoCommitResult | null> => {
        setMutationError(null);
        if (onUndoCommit !== undefined) {
          const restored = await onUndoCommit();
          if (restored === null) return null;
          revalidateRefs();
          revalidateLatestCommit();
          return restored;
        }
        const result = await undoCommit({ environmentId, input: { cwd } });
        if (result._tag === "Failure") {
          setMutationError(gitManagerMutationErrorMessage(squashAtomCommandFailure(result)));
          return null;
        }
        revalidateRefs();
        revalidateLatestCommit();
        return result.value;
      }),
    [cwd, environmentId, onUndoCommit, revalidateLatestCommit, revalidateRefs, undoCommit],
  );
  const requestDiscardAll = useCallback(() => {
    if (allChangedPaths.length > 0) {
      setPendingDiscard({ paths: allChangedPaths, disposition: "trash" });
    }
  }, [allChangedPaths]);
  const handleDiscardOpenChange = useCallback((open: boolean) => {
    if (!open) setPendingDiscard(null);
  }, []);
  const confirmDiscard = useCallback(async (): Promise<"keep-open" | void> => {
    const requested = pendingDiscard;
    if (requested === null) return;
    return runWhileBusy(setMutationBusy, async (): Promise<"keep-open" | void> => {
      setMutationError(null);
      onWorkingTreeMutationStarted?.();
      const result = await discard({
        environmentId,
        input: {
          cwd,
          paths: [...requested.paths] as [string, ...string[]],
          permitPermanent: requested.disposition === "permanent",
        },
      });
      if (result._tag === "Failure") {
        const message = gitManagerMutationErrorMessage(squashAtomCommandFailure(result));
        setMutationError(message);
        throw new Error(message);
      }
      if (result.value.keptInStaging.length > 0) {
        const notice = keptInStagingMessage(result.value.keptInStaging);
        addRecoveryNotice(recoveryKey, notice);
      }
      if (requested.disposition === "trash" && result.value.trashUnavailable.length > 0) {
        setPendingDiscard({
          paths: result.value.trashUnavailable,
          disposition: "permanent",
        });
        return "keep-open";
      }
      if (result.value.trashUnavailable.length > 0) {
        setMutationError(keptAfterPermanentDiscard(result.value.trashUnavailable));
      }
    });
  }, [
    addRecoveryNotice,
    cwd,
    discard,
    environmentId,
    onWorkingTreeMutationStarted,
    pendingDiscard,
    recoveryKey,
  ]);
  const handleGenerateCommitMessage = useCallback(
    async (options?: { signal?: AbortSignal }): Promise<string | null> => {
      if (vcsEnvironment.generateCommitMessage === undefined || includedPaths.length === 0) {
        return null;
      }
      const result = await generateCommitMessage(
        {
          environmentId,
          input: {
            cwd,
            filePaths: includedPaths,
          },
        },
        options?.signal === undefined ? undefined : { signal: options.signal },
      );
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) return null;
        throw new Error(gitManagerMutationErrorMessage(squashAtomCommandFailure(result)));
      }
      const generated = result.value;
      if (
        generated !== null &&
        typeof generated === "object" &&
        "message" in generated &&
        typeof generated.message === "string"
      ) {
        return generated.message;
      }
      return null;
    },
    [cwd, environmentId, generateCommitMessage, includedPaths],
  );
  const generateCommitMessageDisabledReason =
    files.length === 0
      ? "Modify or stage files before generating a commit message."
      : includedPaths.length === 0
        ? "Select at least one changed file to generate a commit message."
        : vcsEnvironment.generateCommitMessage === undefined
          ? "Commit message generation is unavailable in this environment."
          : null;

  const resolvedOpenFileDisabledReason =
    openCheckoutFileDisabledReason !== undefined
      ? openCheckoutFileDisabledReason
      : onOpenCheckoutFile === undefined && availableEditors.length === 0
        ? "No configured editor."
        : null;
  const handleOpenExternal = useCallback(
    (path: string) => {
      if (resolvedOpenFileDisabledReason !== null) return;
      if (onOpenCheckoutFile !== undefined) {
        onOpenCheckoutFile(cwd, path);
        return;
      }
      if (availableEditors.length === 0) return;
      void openInPreferredEditor(joinWorkspacePath(cwd, path));
    },
    [
      availableEditors.length,
      cwd,
      onOpenCheckoutFile,
      openInPreferredEditor,
      resolvedOpenFileDisabledReason,
    ],
  );
  const handleContextMenu = useCallback(
    (path: string, position: { x: number; y: number }) => {
      const row = rowsRef.current.find((candidate) => candidate.path === path);
      const api = readLocalApi();
      if (row === undefined || api === undefined) return;
      const revealAvailable = availableEditors.includes("file-manager");
      void api.contextMenu
        .show(
          contextMenuItems(
            row,
            availableEditors.length > 0,
            revealAvailable,
            commitOperationsAvailable,
          ),
          position,
        )
        .then(async (action) => {
          switch (action) {
            case "toggle-inclusion":
              handleToggle(path);
              return;
            case "discard":
              setPendingDiscard({ paths: [path], disposition: "trash" });
              return;
            case "copy-path":
              await writeTextToClipboard(joinWorkspacePath(cwd, path), "path").catch(() => {
                toastManager.add({
                  type: "error",
                  title: "Couldn't copy path",
                  description: CLIPBOARD_COPY_FAILED_DESCRIPTION,
                });
              });
              return;
            case "copy-relative-path":
              await writeTextToClipboard(path, "relative path").catch(() => {
                toastManager.add({
                  type: "error",
                  title: "Couldn't copy relative path",
                  description: CLIPBOARD_COPY_FAILED_DESCRIPTION,
                });
              });
              return;
            case "open-editor":
              handleOpenExternal(path);
              return;
            case "reveal":
              await revealInFileManager({
                environmentId,
                input: {
                  cwd: joinWorkspacePath(cwd, parentRelativePath(path)),
                  editor: "file-manager",
                },
              });
              return;
            case "ignore-file":
            case "ignore-folder":
            case "ignore-extension":
            case null:
              return;
          }
        })
        .catch(() => undefined);
    },
    [
      availableEditors,
      commitOperationsAvailable,
      cwd,
      environmentId,
      handleOpenExternal,
      handleToggle,
      revealInFileManager,
    ],
  );

  const statusUnavailable = isEnvironmentUnavailable(statusQuery.emission);
  const refsUnavailable = isEnvironmentUnavailable(refsQuery.emission);
  // Changes owns this panel to preserve environment-error precedence; History and Tags unmount.
  if (repositoryUnavailable !== null && !refsUnavailable) {
    return (
      <GitManagerRepositoryUnavailable
        title="Could not load changes"
        reason={repositoryUnavailable}
        cwd={cwd}
        retrying={retrying}
        onRetry={onRetry}
      />
    );
  }
  if (
    statusQuery.error !== null ||
    (refsQuery.error !== null && (!refsRecovering || refsUnavailable))
  ) {
    const message = statusQuery.error ?? refsQuery.error ?? "The environment request failed.";
    // Retry reads again only what failed, through the explicit refresh that clears a cut-off.
    // Without a session no read can run; both resume by themselves once it is back.
    const retry: RetryButtonProps = {
      retrying:
        (statusQuery.error !== null && statusQuery.isPending) ||
        (refsQuery.error !== null && refsQuery.isPending),
      waitingForConnection: statusUnavailable || refsUnavailable,
      onRetry: () => {
        if (statusQuery.error !== null) statusQuery.refresh();
        if (refsQuery.error !== null) refsQuery.refresh();
      },
    };
    return statusUnavailable || refsUnavailable
      ? errorPanel("Environment unavailable", message, retry)
      : errorPanel("Could not load changes", message, retry);
  }
  if (statusQuery.data === null || refsQuery.data === null || refsRecovering) {
    return <LoadingState className="flex-1" label="Connecting to changes…" />;
  }

  const filterActive = rows.filterActive;
  const noLocalChanges = rows.totalCount === 0;
  const mainCheckoutCwd = project?.workspaceRoot ?? cwd;
  // Status is a stream that waits between emissions; only the refs read is a reread. It
  // names the changed files; the diff pane's own read keeps its own status.
  const refreshing = refsQuery.isPending;

  return (
    <section
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      aria-label="Changes"
    >
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-2 py-2">
        <div className="relative min-w-48 flex-1">
          <SearchIcon
            aria-hidden="true"
            className="absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground"
          />
          <input
            aria-label="Filter changed files"
            autoComplete="off"
            className="h-8 w-full rounded-md border border-input bg-background pr-8 pl-7 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
            name="git-manager-change-filter"
            placeholder="Filter changed files…"
            type="search"
            value={filterText}
            onChange={(event) => setFilterText(stableProjectRef, event.target.value)}
          />
          {filterText.length === 0 ? null : (
            <Button
              aria-label="Clear file filter"
              className="absolute top-1/2 right-1 -translate-y-1/2"
              size="icon-xs"
              title="Clear filter"
              variant="ghost"
              onClick={clearFilters}
            >
              <XIcon aria-hidden="true" className="size-3.5" />
            </Button>
          )}
        </div>
        <GitManagerAgentActivity
          projectRef={stableProjectRef}
          cwd={cwd}
          mainCheckoutCwd={mainCheckoutCwd}
        />
        <GitManagerDisabledReasonButton
          disabled={mutationBusy || allChangedPaths.length === 0}
          disabledReason={commitOperationsAvailable ? null : commitDisabledReason}
          size="sm"
          variant="destructive-outline"
          onClick={requestDiscardAll}
        >
          Discard All
        </GitManagerDisabledReasonButton>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border/70 px-2 py-1.5">
        {FILTER_NAMES.map((name) => (
          <label
            className="inline-flex items-center gap-1 text-xs capitalize text-muted-foreground"
            key={name}
          >
            <Checkbox
              aria-label={`Filter ${name} changed files`}
              checked={filters[name]}
              onCheckedChange={() => toggleFilter(name)}
            />
            {name}
          </label>
        ))}
      </div>
      {noLocalChanges ? (
        <RefreshRegion
          className="flex min-h-0 flex-1 items-center justify-center p-6 text-center"
          refreshing={refreshing}
          status={REFRESH_STATUS}
        >
          <p className="text-sm text-muted-foreground">No local changes</p>
        </RefreshRegion>
      ) : rows.length === 0 && filterActive ? (
        <RefreshRegion
          className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center"
          refreshing={refreshing}
          status={REFRESH_STATUS}
        >
          <p className="text-sm text-muted-foreground">No changed files match these filters.</p>
          <Button size="sm" variant="outline" onClick={clearFilters}>
            Clear filters
          </Button>
        </RefreshRegion>
      ) : (
        <>
          <div className="flex h-8 shrink-0 items-center gap-2 border-b border-border px-2 text-xs">
            <Checkbox
              aria-label={
                hasExcludedVisible ? "Include all visible changes" : "Exclude all visible changes"
              }
              checked={header.inclusion === "all"}
              indeterminate={header.inclusion === "partial"}
              onCheckedChange={handleToggleAll}
            />
            <span className="font-medium">{header.label}</span>
            {rows.hiddenIncludedCount > 0 ? (
              <span className="ml-auto text-warning">
                {rows.hiddenIncludedCount} hidden{" "}
                {rows.hiddenIncludedCount === 1 ? "change" : "changes"} will be committed
              </span>
            ) : null}
          </div>
          <GitManagerChangesSplit
            diff={
              selectedRow === null ? null : (
                <GitManagerDiffPane
                  availableAreas={selectedAreas}
                  key={selectedRow.path}
                  mutationBusy={mutationBusy}
                  navigation={{
                    fileIndex: selectedIndex,
                    fileCount: rows.length,
                    keybindings,
                    arrival: arrival?.path === selectedRow.path ? arrival.edge : null,
                    paneRef: diffPaneRef,
                    onStepFile: stepFile,
                  }}
                  partialStagingDisabledReason={partialStagingDisabledReason}
                  path={selectedRow.path}
                  projectRef={stableProjectRef}
                  scope={scope}
                  openFileDisabledReason={resolvedOpenFileDisabledReason}
                  onOpenFile={() => handleOpenExternal(selectedRow.path)}
                />
              )
            }
            list={
              <RefreshRegion
                className="flex min-h-0 flex-1 flex-col"
                refreshing={refreshing}
                status={REFRESH_STATUS}
              >
                <GitManagerChangesList
                  rows={rows}
                  selectedPath={selectedPath}
                  onContextMenu={handleContextMenu}
                  onOpenExternal={handleOpenExternal}
                  onSelect={handleSelect}
                  onToggle={handleToggle}
                />
              </RefreshRegion>
            }
            onKeyDown={handleNavigationKeyDown}
          />
        </>
      )}
      {mutationError === null ? null : (
        <p aria-live="polite" className="border-t border-border px-3 py-2 text-xs text-destructive">
          {mutationError}
        </p>
      )}
      {recoveryNotices.length === 0 ? null : (
        <div
          aria-live="polite"
          className="flex items-start gap-2 border-t border-border px-3 py-2 text-xs text-foreground"
          role="status"
        >
          <div className="min-w-0 flex-1 space-y-1">
            {recoveryNotices.map((notice) => (
              <p key={notice}>{notice}</p>
            ))}
          </div>
          <Button
            aria-label="Dismiss"
            size="icon-xs"
            title="Dismiss"
            variant="ghost"
            onClick={() => dismissRecoveryNotices(recoveryKey)}
          >
            <XIcon aria-hidden="true" className="size-3.5" />
          </Button>
        </div>
      )}
      <GitManagerCommitPane>
        <GitManagerCommitBox
          branch={branch}
          disabledReason={commitDisabledReason}
          generateCommitMessageDisabledReason={generateCommitMessageDisabledReason}
          includedPaths={includedPaths}
          isBusy={mutationBusy}
          latestCommit={latestLocalCommit}
          reviewDisabledReason={codeReviewDisabledReason}
          reviewLauncher={reviewLauncher}
          scope={scope}
          workingTreeDirty={refsQuery.data.isDirty === true}
          onCommit={handleCommit}
          onGenerateCommitMessage={handleGenerateCommitMessage}
          onUndo={handleUndo}
        />
      </GitManagerCommitPane>
      {pendingDiscard === null ? null : (
        <GitManagerDiscardDialog
          disposition={pendingDiscard.disposition}
          errorMessage={mutationError}
          putBackRestoresInPlace={serverConfig?.environment?.platform?.os === "windows"}
          isBusy={mutationBusy}
          open
          paths={pendingDiscard.paths}
          onConfirm={confirmDiscard}
          onOpenChange={handleDiscardOpenChange}
        />
      )}
    </section>
  );
});
