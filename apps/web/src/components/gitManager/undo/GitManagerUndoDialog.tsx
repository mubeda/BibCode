import type {
  EnvironmentId,
  GitManagerReflogEntry,
  GitManagerReflogEntryKind,
  GitManagerReflogSnapshot,
  GitManagerUndoCommitResult,
} from "@bibcode/contracts";
import { RefreshCwIcon, TriangleAlertIcon, Undo2Icon } from "lucide-react";
import { memo, useCallback, useId, useMemo, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { formatCommitDraftMessage, sourceControlDraftKey } from "~/sourceControlDraft";
import { useSourceControlPanelStore } from "~/sourceControlPanelStore";
import { gitManagerEnvironment } from "~/state/gitManager";
import { useEnvironmentQuery } from "~/state/query";
import { formatRelativeTimeLabel } from "~/timestampFormat";
import { GitManagerDisabledReasonButton } from "../GitManagerDisabledReasonButton";
import type { GitManagerResetConfirmOptions } from "../rewrite/GitManagerResetDialog";

const UNDOABLE_REFLOG_KINDS = new Set<GitManagerReflogEntryKind>([
  "commit",
  "reset",
  "merge",
  "rebase",
]);

const REBASE_FINISH_RE = /^rebase(?:\s+-\S+)*\s*\(\s*finish\s*\)/i;
const REBASE_START_RE = /^rebase(?:\s+-\S+)*\s*\(\s*start\s*\)/i;
const REBASE_ABORT_RE = /^rebase(?:\s+-\S+)*\s*\(\s*abort\s*\)/i;
const COMMIT_AMEND_RE = /^commit\s*\(\s*amend\s*\)/i;

const UNRESOLVED_REBASE_BOUNDARY_REASON =
  "Pre-rebase boundary is outside the loaded reflog window.";

export interface GitManagerUndoTagRef {
  readonly name: string;
  readonly tipSha: string;
}

interface UndoableReflogEntry extends GitManagerReflogEntry {
  readonly unresolvedBoundaryReason?: string | undefined;
}

const EMPTY_REFLOG_ENTRIES: ReadonlyArray<GitManagerReflogEntry> = Object.freeze([]);
const EMPTY_TAGS: ReadonlyArray<GitManagerUndoTagRef> = Object.freeze([]);
const EMPTY_TAG_NAMES: ReadonlyArray<string> = Object.freeze([]);

// Built-in theme contrast (from themes/baseTokenValues.ts):
// Light (#ffffff on #262626): rest 15.13:1, hover (/90) 11.03:1, active (/85) 9.29:1
// Dark (#161616 on #f5f5f5): rest 16.60:1, hover (/90) 13.58:1, active (/85) 12.21:1
const HIGH_CONTRAST_PRIMARY_BUTTON_CLASS =
  "border-foreground bg-foreground text-background shadow-xs [:hover,[data-pressed]]:border-foreground/90 [:hover,[data-pressed]]:bg-foreground/90 [:hover,[data-pressed]]:text-background [:active,[data-pressed]]:bg-foreground/85 [:active:hover,[data-pressed]]:bg-foreground/85 [:active:hover,[data-pressed]]:text-background";

// Built-in theme contrast (from themes/baseTokenValues.ts):
// Light (#ffffff on #c10007): rest 6.42:1, hover (/90) 5.85:1, active (/85) 5.49:1
// Dark (#161616 on #ff6467): rest 6.27:1, hover (/90) 5.31:1, active (/85) 4.88:1
const HIGH_CONTRAST_DESTRUCTIVE_BUTTON_CLASS =
  "border-destructive-foreground bg-destructive-foreground text-background shadow-xs [:hover,[data-pressed]]:border-destructive-foreground/90 [:hover,[data-pressed]]:bg-destructive-foreground/90 [:hover,[data-pressed]]:text-background [:active,[data-pressed]]:bg-destructive-foreground/85 [:active:hover,[data-pressed]]:bg-destructive-foreground/85 [:active:hover,[data-pressed]]:text-background";

export type GitManagerUndoResetMode = "mixed" | "soft";

export type GitManagerUndoCommitOutcome =
  | { readonly ok: true; readonly value: GitManagerUndoCommitResult }
  | { readonly ok: false; readonly error: string; readonly code?: string | null | undefined };

interface UndoConfirmState {
  readonly bindingKey: string | null;
  readonly allowDirty: boolean;
  readonly allowPushed: boolean;
  readonly allowUnknownUpstream: boolean;
}

const EMPTY_CONFIRM_STATE: UndoConfirmState = {
  bindingKey: null,
  allowDirty: false,
  allowPushed: false,
  allowUnknownUpstream: false,
};

interface UndoDiscoveredGuards {
  readonly bindingKey: string | null;
  readonly dirty: boolean;
  readonly pushed: boolean;
}

const EMPTY_DISCOVERED_GUARDS: UndoDiscoveredGuards = {
  bindingKey: null,
  dirty: false,
  pushed: false,
};

interface UndoConfirmedBaseline {
  readonly checkoutCwd: string;
  readonly branchName: string | null;
  readonly headSha: string | null;
}

interface UndoStaleLock {
  readonly snapshot: GitManagerReflogSnapshot | null;
  readonly message: string;
}

interface UndoRefreshState {
  readonly baselineSnapshot: GitManagerReflogSnapshot | null;
  readonly sawPending: boolean;
}

function isAmendCommitEntry(entry: GitManagerReflogEntry): boolean {
  return entry.kind === "commit" && COMMIT_AMEND_RE.test(entry.message.trimStart());
}

function combineConservativeRewindsPushed(values: ReadonlyArray<boolean | null>): boolean | null {
  if (values.some((value) => value === true)) return true;
  if (values.some((value) => value === null)) return null;
  return false;
}

function buildUndoableReflogEntries(
  allEntries: ReadonlyArray<GitManagerReflogEntry>,
): ReadonlyArray<UndoableReflogEntry> {
  const result: UndoableReflogEntry[] = [];
  let index = 0;
  while (index < allEntries.length) {
    const entry = allEntries[index]!;
    if (!UNDOABLE_REFLOG_KINDS.has(entry.kind)) {
      index += 1;
      continue;
    }

    if (entry.kind === "rebase") {
      const trimmedMessage = entry.message.trimStart();
      if (REBASE_FINISH_RE.test(trimmedMessage)) {
        let scanIndex = index + 1;
        let matchedStartIndex: number | null = null;
        while (scanIndex < allEntries.length) {
          const candidate = allEntries[scanIndex]!;
          if (candidate.kind === "rebase") {
            const candidateMessage = candidate.message.trimStart();
            if (REBASE_FINISH_RE.test(candidateMessage) || REBASE_ABORT_RE.test(candidateMessage)) {
              break;
            }
            if (REBASE_START_RE.test(candidateMessage)) {
              matchedStartIndex = scanIndex;
              scanIndex += 1;
              break;
            }
            scanIndex += 1;
            continue;
          }
          if (candidate.kind === "commit") {
            scanIndex += 1;
            continue;
          }
          break;
        }
        const block = allEntries.slice(index, scanIndex);
        index = scanIndex;

        if (matchedStartIndex === null) {
          result.push({
            ...entry,
            previousHeadSha: null,
            rewindsPushed: combineConservativeRewindsPushed(
              block.map((item) => item.rewindsPushed),
            ),
            unresolvedBoundaryReason: UNRESOLVED_REBASE_BOUNDARY_REASON,
          });
          continue;
        }

        const resolvedPreviousHeadSha = allEntries[matchedStartIndex]!.previousHeadSha;
        if (resolvedPreviousHeadSha !== null && resolvedPreviousHeadSha === entry.sha) {
          continue;
        }
        const destinationEntry =
          resolvedPreviousHeadSha !== null
            ? allEntries.find((candidate) => candidate.sha === resolvedPreviousHeadSha)
            : undefined;
        const rewindsPushed = combineConservativeRewindsPushed([
          ...block.map((item) => item.rewindsPushed),
          ...(destinationEntry !== undefined ? [destinationEntry.rewindsPushed] : []),
        ]);
        result.push({
          ...entry,
          previousHeadSha: resolvedPreviousHeadSha,
          rewindsPushed,
        });
        continue;
      }

      index += 1;
      if (entry.previousHeadSha !== null && entry.previousHeadSha === entry.sha) {
        continue;
      }
      result.push(entry);
      continue;
    }

    index += 1;
    result.push(entry);
  }
  return result;
}

function reflogKindClass(kind: GitManagerReflogEntryKind): string {
  switch (kind) {
    case "reset":
      return "border-warning/40 bg-warning/15 text-foreground";
    case "merge":
    case "rebase":
      return "border-primary/40 bg-primary/15 text-foreground";
    case "commit":
      return "border-success/40 bg-success/15 text-foreground";
    default:
      return "border-border bg-secondary text-secondary-foreground";
  }
}

function formatUndoTimestamp(timestampMs: number): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return "";
  return formatRelativeTimeLabel(new Date(timestampMs).toISOString());
}

function entryKey(entry: GitManagerReflogEntry): string {
  return `${entry.selector}:${entry.sha}`;
}

export interface GitManagerUndoDialogProps {
  readonly open: boolean;
  readonly scope: { readonly environmentId: EnvironmentId; readonly cwd: string };
  readonly scopeKey: string;
  readonly sessionToken: number | string;
  readonly checkoutLabel: string;
  readonly branch: string | null;
  readonly liveHeadSha?: string | null | undefined;
  readonly tags?: ReadonlyArray<GitManagerUndoTagRef> | undefined;
  readonly isDetached?: boolean | undefined;
  readonly hasUpstream?: boolean | undefined;
  readonly ahead?: number | undefined;
  readonly isDirty?: boolean | undefined;
  readonly busy?: boolean | undefined;
  readonly disabledReason?: string | null | undefined;
  readonly undoCommitDisabledReason?: string | null | undefined;
  readonly reflogDisabledReason?: string | null | undefined;
  readonly resetErrorCode?: string | null | undefined;
  readonly resetErrorMessage?: string | null | undefined;
  readonly onClose: () => void;
  readonly onUndoCommit: (expected: {
    readonly cwd: string;
    readonly branch: string | null;
    readonly headSha: string | null;
  }) => Promise<GitManagerUndoCommitOutcome>;
  readonly onReset: (
    targetSha: string,
    mode: GitManagerUndoResetMode,
    options: GitManagerResetConfirmOptions,
  ) => Promise<boolean>;
  readonly onClearResetError?: (() => void) | undefined;
}

export const GitManagerUndoDialog = memo(function GitManagerUndoDialog({
  open,
  scope,
  scopeKey,
  sessionToken,
  checkoutLabel,
  branch,
  liveHeadSha,
  tags = EMPTY_TAGS,
  isDetached = false,
  hasUpstream,
  ahead,
  isDirty = false,
  busy = false,
  disabledReason = null,
  undoCommitDisabledReason = null,
  reflogDisabledReason = null,
  resetErrorCode = null,
  resetErrorMessage = null,
  onClose,
  onUndoCommit,
  onReset,
  onClearResetError,
}: GitManagerUndoDialogProps) {
  const dirtyCheckboxId = useId();
  const pushedCheckboxId = useId();
  const unknownUpstreamCheckboxId = useId();

  const [wasOpen, setWasOpen] = useState(open);
  const [openGeneration, setOpenGeneration] = useState(0);
  const [refreshGeneration, setRefreshGeneration] = useState(0);
  const [selectedEntryKey, setSelectedEntryKey] = useState<string | null>(null);
  const [resetMode, setResetMode] = useState<GitManagerUndoResetMode>("mixed");
  const [confirmState, setConfirmState] = useState<UndoConfirmState>(EMPTY_CONFIRM_STATE);
  const [discoveredGuards, setDiscoveredGuards] =
    useState<UndoDiscoveredGuards>(EMPTY_DISCOVERED_GUARDS);
  const [localError, setLocalError] = useState<string | null>(null);
  const [staleLock, setStaleLock] = useState<UndoStaleLock | null>(null);
  const [refreshState, setRefreshState] = useState<UndoRefreshState | null>(null);
  const [confirmedBaseline, setConfirmedBaseline] = useState<UndoConfirmedBaseline | null>(() =>
    open ? { checkoutCwd: scope.cwd, branchName: branch, headSha: liveHeadSha ?? null } : null,
  );
  const [isSubmitting, setIsSubmitting] = useState(false);
  const submittingRef = useRef(false);

  if (open !== wasOpen) {
    setWasOpen(open);
    setSelectedEntryKey(null);
    setResetMode("mixed");
    setConfirmState(EMPTY_CONFIRM_STATE);
    setDiscoveredGuards(EMPTY_DISCOVERED_GUARDS);
    setLocalError(null);
    setStaleLock(null);
    setRefreshState(null);
    if (open) {
      setOpenGeneration((current) => current + 1);
      setConfirmedBaseline({
        checkoutCwd: scope.cwd,
        branchName: branch,
        headSha: liveHeadSha ?? null,
      });
    } else {
      setConfirmedBaseline(null);
    }
  }

  // Fetch repository reflog ONLY while the dialog is open (zero background reads while closed).
  const reflogAtom = useMemo(
    () =>
      !open || reflogDisabledReason !== null
        ? null
        : (gitManagerEnvironment.getReflog?.({
            environmentId: scope.environmentId,
            input: { cwd: scope.cwd },
          }) ?? null),
    [open, reflogDisabledReason, scope.cwd, scope.environmentId],
  );
  const reflogQuery = useEnvironmentQuery(reflogAtom);
  const snapshot = open ? (reflogQuery.data ?? null) : null;
  const allEntries = snapshot?.entries ?? EMPTY_REFLOG_ENTRIES;
  const headSha = snapshot?.headSha ?? null;

  if (open) {
    if (
      confirmedBaseline !== null &&
      confirmedBaseline.headSha === null &&
      headSha !== null &&
      confirmedBaseline.checkoutCwd === scope.cwd &&
      confirmedBaseline.branchName === branch &&
      refreshState === null
    ) {
      setConfirmedBaseline({
        checkoutCwd: scope.cwd,
        branchName: branch,
        headSha,
      });
    }

    if (refreshState !== null) {
      if (reflogQuery.isPending && !refreshState.sawPending) {
        setRefreshState({
          baselineSnapshot: refreshState.baselineSnapshot,
          sawPending: true,
        });
      } else if (
        !reflogQuery.isPending &&
        (refreshState.sawPending || snapshot !== refreshState.baselineSnapshot)
      ) {
        setRefreshState(null);
        setRefreshGeneration((current) => current + 1);
        setConfirmState(EMPTY_CONFIRM_STATE);
        setDiscoveredGuards(EMPTY_DISCOVERED_GUARDS);
        if (reflogQuery.error === null) {
          setStaleLock(null);
          setLocalError(null);
          setConfirmedBaseline({
            checkoutCwd: scope.cwd,
            branchName: branch,
            headSha: snapshot?.headSha ?? liveHeadSha ?? null,
          });
        }
      }
    } else if (resetErrorCode === "head-moved" && staleLock === null) {
      setStaleLock({
        snapshot,
        message:
          resetErrorMessage ??
          "HEAD moved before undo started. Refresh reflog and review the updated entries.",
      });
    }
  }

  const undoableEntries = useMemo(() => buildUndoableReflogEntries(allEntries), [allEntries]);

  const selectedEntry = useMemo(() => {
    if (undoableEntries.length === 0) return null;
    if (selectedEntryKey !== null) {
      const matched = undoableEntries.find((entry) => entryKey(entry) === selectedEntryKey);
      if (matched !== undefined) return matched;
    }
    return undoableEntries[0] ?? null;
  }, [selectedEntryKey, undoableEntries]);

  const targetEntry = useMemo(() => {
    const previousSha = selectedEntry?.previousHeadSha ?? null;
    if (previousSha === null) return null;
    return allEntries.find((entry) => entry.sha === previousSha) ?? null;
  }, [allEntries, selectedEntry?.previousHeadSha]);

  const tagsBySha = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const tag of tags) {
      const existing = map.get(tag.tipSha);
      if (existing === undefined) {
        map.set(tag.tipSha, [tag.name]);
      } else {
        existing.push(tag.name);
      }
    }
    return map;
  }, [tags]);

  const selectedIsAmendCommit = selectedEntry !== null && isAmendCommitEntry(selectedEntry);
  const selectedEntryTargetsHead =
    selectedEntry !== null &&
    (selectedEntry.selector === "HEAD@{0}" ||
      (headSha !== null && selectedEntry.sha === headSha) ||
      (liveHeadSha !== null && liveHeadSha !== undefined && selectedEntry.sha === liveHeadSha));
  const usesUndoCommit =
    selectedEntry !== null &&
    selectedEntry.kind === "commit" &&
    !selectedIsAmendCommit &&
    headSha !== null &&
    selectedEntry.sha === headSha &&
    (selectedEntry.previousHeadSha === null ||
      selectedEntry.previousHeadSha !== selectedEntry.sha) &&
    !isDetached &&
    !(hasUpstream === true && ahead === 0) &&
    (selectedEntry.rewindsPushed === false ||
      (selectedEntry.rewindsPushed === null && hasUpstream === false));

  const taggedHeadNames =
    (selectedIsAmendCommit || usesUndoCommit) && selectedEntryTargetsHead && selectedEntry !== null
      ? (tagsBySha.get(selectedEntry.sha) ?? EMPTY_TAG_NAMES)
      : EMPTY_TAG_NAMES;
  const taggedHeadReason =
    taggedHeadNames.length === 0
      ? null
      : selectedIsAmendCommit
        ? taggedHeadNames.length === 1
          ? `Cannot undo amended HEAD commit because tag ${taggedHeadNames[0]} points to it. Delete or move the tag first.`
          : `Cannot undo amended HEAD commit because tags ${taggedHeadNames.join(", ")} point to it. Delete or move the tags first.`
        : taggedHeadNames.length === 1
          ? `Cannot undo HEAD commit because tag ${taggedHeadNames[0]} points to it. Delete or move the tag first.`
          : `Cannot undo HEAD commit because tags ${taggedHeadNames.join(", ")} point to it. Delete or move the tags first.`;

  const bindingKey =
    !open || selectedEntry === null
      ? null
      : `${scopeKey}:${sessionToken}:${openGeneration}:${refreshGeneration}:${selectedEntry.selector}:${selectedEntry.sha}:${selectedEntry.previousHeadSha ?? ""}:${headSha ?? ""}`;

  const dirtyConfirmed = confirmState.bindingKey === bindingKey && confirmState.allowDirty;
  const pushedConfirmed = confirmState.bindingKey === bindingKey && confirmState.allowPushed;
  const unknownUpstreamConfirmed =
    confirmState.bindingKey === bindingKey && confirmState.allowUnknownUpstream;

  const currentDiscoveredDirty =
    discoveredGuards.bindingKey === bindingKey && discoveredGuards.dirty;
  const currentDiscoveredPushed =
    discoveredGuards.bindingKey === bindingKey && discoveredGuards.pushed;
  const discoveredDirty =
    !usesUndoCommit &&
    (currentDiscoveredDirty || resetErrorCode === "dirty-worktree-reset-blocked");
  const discoveredPushed =
    !usesUndoCommit &&
    (currentDiscoveredPushed || resetErrorCode === "pushed-history-reset-blocked");

  if (
    bindingKey !== null &&
    (discoveredDirty || discoveredPushed) &&
    (discoveredGuards.bindingKey !== bindingKey ||
      discoveredDirty !== currentDiscoveredDirty ||
      discoveredPushed !== currentDiscoveredPushed)
  ) {
    setDiscoveredGuards({
      bindingKey,
      dirty: discoveredDirty,
      pushed: discoveredPushed,
    });
  }

  const isRefreshingReflog = refreshState !== null || (reflogQuery.isPending && snapshot !== null);
  const headMoved = staleLock !== null || (!usesUndoCommit && resetErrorCode === "head-moved");
  const dirtyGuardRequired = !usesUndoCommit && (isDirty === true || discoveredDirty);
  const isPushedRewind =
    !usesUndoCommit &&
    selectedEntry !== null &&
    (selectedEntry.rewindsPushed === true ||
      targetEntry?.rewindsPushed === true ||
      discoveredPushed);
  const isUnknownUpstreamRewind =
    !usesUndoCommit &&
    !isPushedRewind &&
    selectedEntry !== null &&
    selectedEntry.rewindsPushed === null;

  const missingPreviousHead = !usesUndoCommit && selectedEntry?.previousHeadSha === null;
  const effectiveBusy = busy || isSubmitting;

  const confirmDisabledReason =
    disabledReason ??
    (effectiveBusy
      ? "Undoing…"
      : isRefreshingReflog
        ? "Refreshing reflog…"
        : reflogQuery.isPending && snapshot === null
          ? "Loading recent Git actions…"
          : selectedEntry === null
            ? "No undoable Git actions are available."
            : headMoved
              ? "HEAD moved before undo started. Refresh reflog to review updated entries."
              : missingPreviousHead
                ? (selectedEntry?.unresolvedBoundaryReason ??
                  "Cannot undo this entry because no earlier HEAD commit is recorded.")
                : usesUndoCommit && undoCommitDisabledReason !== null
                  ? undoCommitDisabledReason
                  : taggedHeadReason !== null
                    ? taggedHeadReason
                    : dirtyGuardRequired && !dirtyConfirmed
                      ? "Confirm handling uncommitted changes before undoing."
                      : isPushedRewind && !pushedConfirmed
                        ? "Confirm rewinding pushed history before undoing."
                        : isUnknownUpstreamRewind && !unknownUpstreamConfirmed
                          ? "Confirm rewinding with unknown upstream status before undoing."
                          : null);

  const handleClose = useCallback(() => {
    if (effectiveBusy) return;
    setConfirmState(EMPTY_CONFIRM_STATE);
    setDiscoveredGuards(EMPTY_DISCOVERED_GUARDS);
    setLocalError(null);
    setStaleLock(null);
    setRefreshState(null);
    onClearResetError?.();
    onClose();
  }, [effectiveBusy, onClearResetError, onClose]);

  const handleRefreshReflog = useCallback(() => {
    setRefreshState({
      baselineSnapshot: snapshot,
      sawPending: reflogQuery.isPending,
    });
    setConfirmState(EMPTY_CONFIRM_STATE);
    setDiscoveredGuards(EMPTY_DISCOVERED_GUARDS);
    setLocalError(null);
    onClearResetError?.();
    reflogQuery.refresh();
  }, [onClearResetError, reflogQuery, snapshot]);

  const handleSelectEntry = useCallback(
    (entry: GitManagerReflogEntry) => {
      if (effectiveBusy) return;
      setSelectedEntryKey(entryKey(entry));
      setConfirmState(EMPTY_CONFIRM_STATE);
      if (headMoved || isRefreshingReflog) return;
      setDiscoveredGuards(EMPTY_DISCOVERED_GUARDS);
      setLocalError(null);
      onClearResetError?.();
    },
    [effectiveBusy, headMoved, isRefreshingReflog, onClearResetError],
  );

  const handleConfirm = useCallback(async () => {
    if (confirmDisabledReason !== null || selectedEntry === null || submittingRef.current) return;

    const staleDriftMessage =
      confirmedBaseline !== null && confirmedBaseline.checkoutCwd !== scope.cwd
        ? "The selected worktree changed before undo started. Refresh reflog to review updated entries."
        : confirmedBaseline !== null && confirmedBaseline.branchName !== branch
          ? "The checked-out branch changed before undo started. Refresh reflog to review updated entries."
          : (liveHeadSha !== undefined && headSha !== null && liveHeadSha !== headSha) ||
              (confirmedBaseline !== null &&
                confirmedBaseline.headSha !== null &&
                headSha !== null &&
                confirmedBaseline.headSha !== headSha)
            ? "HEAD moved before undo started. Refresh reflog to review updated entries."
            : null;
    if (staleDriftMessage !== null) {
      setStaleLock({ snapshot, message: staleDriftMessage });
      setLocalError(staleDriftMessage);
      setConfirmState(EMPTY_CONFIRM_STATE);
      return;
    }

    submittingRef.current = true;
    setIsSubmitting(true);
    setLocalError(null);
    try {
      if (usesUndoCommit) {
        const outcome = await onUndoCommit({
          cwd: confirmedBaseline?.checkoutCwd ?? scope.cwd,
          branch: confirmedBaseline?.branchName ?? branch,
          headSha,
        });
        if (!outcome.ok) {
          if (outcome.code === "head-moved") {
            setStaleLock({ snapshot, message: outcome.error });
            setConfirmState(EMPTY_CONFIRM_STATE);
          }
          setLocalError(outcome.error);
          return;
        }
        useSourceControlPanelStore
          .getState()
          .restoreCwdUndoDraft(
            sourceControlDraftKey(scope),
            formatCommitDraftMessage(outcome.value.summary, outcome.value.description),
            outcome.value.coAuthors,
          );
        onClose();
        return;
      }

      const targetSha = selectedEntry.previousHeadSha;
      if (targetSha === null) return;
      const options: {
        expectedHeadSha?: string;
        allowDirty: boolean;
        allowPushed: boolean;
      } = {
        allowDirty: dirtyGuardRequired ? dirtyConfirmed : false,
        allowPushed: isPushedRewind ? pushedConfirmed : false,
      };
      if (headSha !== null) {
        options.expectedHeadSha = headSha;
      }
      const succeeded = await onReset(targetSha, resetMode, options);
      if (succeeded) {
        onClose();
      }
    } catch (error) {
      setLocalError(
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : "Could not complete undo.",
      );
    } finally {
      submittingRef.current = false;
      setIsSubmitting(false);
    }
  }, [
    branch,
    confirmDisabledReason,
    confirmedBaseline,
    dirtyConfirmed,
    dirtyGuardRequired,
    headSha,
    isPushedRewind,
    liveHeadSha,
    onClose,
    onReset,
    onUndoCommit,
    pushedConfirmed,
    resetMode,
    scope,
    selectedEntry,
    snapshot,
    usesUndoCommit,
  ]);

  const resolvedErrorText =
    localError ??
    staleLock?.message ??
    (usesUndoCommit
      ? null
      : resetErrorCode === "head-moved"
        ? (resetErrorMessage ??
          "HEAD moved before undo started. Refresh reflog and review the updated entries.")
        : resetErrorCode === "dirty-worktree-reset-blocked"
          ? (resetErrorMessage ??
            "Working tree has uncommitted changes. Check the confirmation box below to continue.")
          : resetErrorCode === "pushed-history-reset-blocked"
            ? (resetErrorMessage ??
              "Undoing this action rewinds history already pushed to upstream. Check the confirmation box below to continue.")
            : resetErrorMessage);

  const confirmLabel = effectiveBusy
    ? "Undoing…"
    : usesUndoCommit
      ? "Undo Commit"
      : selectedEntry?.previousHeadSha != null
        ? `Undo to ${selectedEntry.previousHeadSha.slice(0, 7)}`
        : "Undo Action";

  const confirmButtonClass = isPushedRewind
    ? HIGH_CONTRAST_DESTRUCTIVE_BUTTON_CLASS
    : HIGH_CONTRAST_PRIMARY_BUTTON_CLASS;

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => (nextOpen || effectiveBusy ? undefined : handleClose())}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <Undo2Icon aria-hidden="true" className="size-4 shrink-0" />
            <span>Undo Recent Action</span>
          </DialogTitle>
          <DialogDescription className="text-xs text-foreground">
            Choose a recent local commit, reset, merge, or rebase to undo in {checkoutLabel}
            {branch !== null && branch !== checkoutLabel ? ` (${branch})` : ""}.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 px-6 pb-4 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs">
            <div className="min-w-0 flex-1">
              <p className="font-medium text-foreground">
                {checkoutLabel}
                {branch !== null && branch !== checkoutLabel ? ` (${branch})` : ""}
              </p>
              <p className="truncate font-mono text-xs text-foreground/90" title={scope.cwd}>
                {scope.cwd}
              </p>
            </div>
            <Button
              aria-label="Refresh Reflog"
              disabled={effectiveBusy || isRefreshingReflog}
              size="xs"
              variant="outline"
              onClick={handleRefreshReflog}
            >
              <RefreshCwIcon aria-hidden="true" className="size-3.5" />
              <span>Refresh Reflog</span>
            </Button>
          </div>

          {resolvedErrorText === null ? null : (
            <div
              className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-foreground"
              role="alert"
            >
              <TriangleAlertIcon
                aria-hidden="true"
                className="mt-0.5 size-4 shrink-0 text-destructive-foreground"
              />
              <span className="min-w-0 flex-1 whitespace-pre-line">{resolvedErrorText}</span>
            </div>
          )}

          {reflogQuery.isPending && snapshot === null ? (
            <p className="rounded-md border border-border px-3 py-4 text-center text-xs text-foreground/90">
              Loading recent Git actions…
            </p>
          ) : reflogQuery.error !== null && undoableEntries.length === 0 ? (
            <div
              className="space-y-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-3 text-center text-xs text-foreground"
              role="alert"
            >
              <p className="font-medium">Could not load repository reflog</p>
              <p>{reflogQuery.error}</p>
            </div>
          ) : undoableEntries.length === 0 ? (
            <div className="rounded-md border border-border px-3 py-4 text-center text-xs">
              <p className="font-medium text-foreground">
                {headSha === null ? "No commits yet" : "No undoable local actions found"}
              </p>
              <p className="mt-1 text-foreground/90">
                {headSha === null
                  ? "Create a commit first to record undoable Git history."
                  : "Recent commit, reset, merge, and rebase actions will appear here."}
              </p>
            </div>
          ) : (
            <div
              className="max-h-56 space-y-1.5 overflow-y-auto pr-1"
              data-text-surface="background"
              role="list"
              aria-label="Undoable reflog entries"
            >
              {undoableEntries.map((entry) => {
                const key = entryKey(entry);
                const isSelected = selectedEntry !== null && entryKey(selectedEntry) === key;
                const age = formatUndoTimestamp(entry.timestamp);
                const previewText =
                  entry.previousHeadSha !== null
                    ? isAmendCommitEntry(entry)
                      ? `Restore pre-amend commit ${entry.previousHeadSha.slice(0, 7)}`
                      : `Moves HEAD to ${entry.previousHeadSha.slice(0, 7)}`
                    : (entry.unresolvedBoundaryReason ?? "Root commit (no earlier HEAD)");
                return (
                  <div key={key} role="listitem">
                    <button
                      aria-pressed={isSelected}
                      className={
                        isSelected
                          ? "flex w-full flex-col gap-1 rounded-md border border-foreground bg-accent px-3 py-2 text-left text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          : "flex w-full flex-col gap-1 rounded-md border border-border bg-background px-3 py-2 text-left text-xs text-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                      }
                      data-undo-selector={entry.selector}
                      disabled={effectiveBusy}
                      type="button"
                      onClick={() => handleSelectEntry(entry)}
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-xs font-semibold text-foreground">
                          {entry.shortSha}
                        </span>
                        <span
                          className={`rounded border px-1.5 py-0.5 text-xs font-medium ${reflogKindClass(entry.kind)}`}
                        >
                          {entry.kind}
                        </span>
                        <span className="font-mono text-xs text-foreground">{entry.selector}</span>
                        {age ? (
                          <time
                            className="text-xs text-foreground"
                            dateTime={new Date(entry.timestamp).toISOString()}
                          >
                            {age}
                          </time>
                        ) : null}
                        {entry.rewindsPushed === true ? (
                          <span className="rounded border border-destructive/40 bg-destructive/15 px-1.5 py-0.5 text-xs font-medium text-foreground">
                            Rewinds pushed
                          </span>
                        ) : entry.rewindsPushed === null ? (
                          <span className="rounded border border-warning/40 bg-warning/15 px-1.5 py-0.5 text-xs font-medium text-foreground">
                            Upstream unknown
                          </span>
                        ) : null}
                      </div>
                      <p
                        className="truncate text-xs font-medium text-foreground"
                        title={entry.message}
                      >
                        {entry.message}
                      </p>
                      <p className="font-mono text-xs text-foreground">{previewText}</p>
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          {selectedEntry === null ? null : usesUndoCommit ? (
            undoCommitDisabledReason !== null ? (
              <div className="rounded-md border border-warning/40 bg-warning/15 px-3 py-2 text-xs text-foreground">
                {undoCommitDisabledReason}
              </div>
            ) : taggedHeadReason !== null ? (
              <div className="rounded-md border border-warning/40 bg-warning/15 px-3 py-2 text-xs text-foreground">
                {taggedHeadReason}
              </div>
            ) : (
              <div className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-foreground">
                Undoing this local commit moves its changes back into the working tree and restores
                its summary, description, and co-authors into your commit draft. No files are
                deleted.
              </div>
            )
          ) : (
            <div className="space-y-2.5">
              {selectedEntry.previousHeadSha === null ? (
                <div className="rounded-md border border-warning/40 bg-warning/15 px-3 py-2 text-xs text-foreground">
                  {selectedEntry.unresolvedBoundaryReason ??
                    "This is the initial commit and has no earlier HEAD to restore."}
                </div>
              ) : taggedHeadReason !== null ? (
                <div className="rounded-md border border-warning/40 bg-warning/15 px-3 py-2 text-xs text-foreground">
                  {taggedHeadReason}
                </div>
              ) : (
                <div className="space-y-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-foreground">
                  <p>
                    {selectedIsAmendCommit ? (
                      <>
                        Restore pre-amend commit{" "}
                        <span className="font-mono font-semibold">
                          {selectedEntry.previousHeadSha.slice(0, 7)}
                        </span>{" "}
                        via guarded reset.
                      </>
                    ) : (
                      <>
                        Moves <span className="font-mono font-medium">HEAD</span> to{" "}
                        <span className="font-mono font-semibold">
                          {selectedEntry.previousHeadSha.slice(0, 7)}
                        </span>{" "}
                        via guarded reset.
                      </>
                    )}
                  </p>
                  <div
                    className="flex flex-wrap items-center gap-1.5"
                    role="group"
                    aria-label="Reset mode"
                  >
                    <button
                      aria-pressed={resetMode === "mixed"}
                      className={
                        resetMode === "mixed"
                          ? "rounded-md border border-foreground bg-foreground px-2.5 py-1 text-xs font-medium text-background outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          : "rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                      }
                      disabled={effectiveBusy}
                      type="button"
                      onClick={() => setResetMode("mixed")}
                    >
                      Keep changes unstaged
                    </button>
                    <button
                      aria-pressed={resetMode === "soft"}
                      className={
                        resetMode === "soft"
                          ? "rounded-md border border-foreground bg-foreground px-2.5 py-1 text-xs font-medium text-background outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          : "rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                      }
                      disabled={effectiveBusy}
                      type="button"
                      onClick={() => setResetMode("soft")}
                    >
                      Keep changes staged
                    </button>
                  </div>
                </div>
              )}

              {!missingPreviousHead && taggedHeadReason === null && dirtyGuardRequired ? (
                <div className="space-y-1.5 rounded-md border border-warning/40 bg-warning/15 px-3 py-2 text-xs text-foreground">
                  <p className="font-medium">Uncommitted changes in working tree</p>
                  <p>
                    This checkout has uncommitted changes that will remain alongside the restored
                    tree.
                  </p>
                  <label
                    className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-foreground"
                    htmlFor={dirtyCheckboxId}
                  >
                    <input
                      checked={dirtyConfirmed}
                      className="size-3.5 accent-primary"
                      disabled={effectiveBusy || headMoved || isRefreshingReflog}
                      id={dirtyCheckboxId}
                      type="checkbox"
                      onChange={(event) =>
                        setConfirmState({
                          bindingKey,
                          allowDirty: event.target.checked,
                          allowPushed: pushedConfirmed,
                          allowUnknownUpstream: unknownUpstreamConfirmed,
                        })
                      }
                    />
                    <span>Allow undo reset with uncommitted changes</span>
                  </label>
                </div>
              ) : null}

              {!missingPreviousHead && taggedHeadReason === null && isPushedRewind ? (
                <div className="space-y-1.5 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-foreground">
                  <p className="font-medium">Rewinds already-pushed history</p>
                  <p>
                    Undoing this action moves HEAD behind commits already pushed to the upstream
                    branch. Updating the remote later requires a force push.
                  </p>
                  <label
                    className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-foreground"
                    htmlFor={pushedCheckboxId}
                  >
                    <input
                      checked={pushedConfirmed}
                      className="size-3.5 accent-primary"
                      disabled={effectiveBusy || headMoved || isRefreshingReflog}
                      id={pushedCheckboxId}
                      type="checkbox"
                      onChange={(event) =>
                        setConfirmState({
                          bindingKey,
                          allowDirty: dirtyConfirmed,
                          allowPushed: event.target.checked,
                          allowUnknownUpstream: unknownUpstreamConfirmed,
                        })
                      }
                    />
                    <span>Confirm rewinding pushed history</span>
                  </label>
                </div>
              ) : null}

              {!missingPreviousHead && taggedHeadReason === null && isUnknownUpstreamRewind ? (
                <div className="space-y-1.5 rounded-md border border-warning/40 bg-warning/15 px-3 py-2 text-xs text-foreground">
                  <p className="font-medium">Upstream tracking status is unknown</p>
                  <p>
                    No upstream branch is configured or HEAD is detached. Verify these commits are
                    not shared before rewinding.
                  </p>
                  <label
                    className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-foreground"
                    htmlFor={unknownUpstreamCheckboxId}
                  >
                    <input
                      checked={unknownUpstreamConfirmed}
                      className="size-3.5 accent-primary"
                      disabled={effectiveBusy || headMoved || isRefreshingReflog}
                      id={unknownUpstreamCheckboxId}
                      type="checkbox"
                      onChange={(event) =>
                        setConfirmState({
                          bindingKey,
                          allowDirty: dirtyConfirmed,
                          allowPushed: pushedConfirmed,
                          allowUnknownUpstream: event.target.checked,
                        })
                      }
                    />
                    <span>Confirm rewinding with unknown upstream status</span>
                  </label>
                </div>
              ) : null}
            </div>
          )}
        </div>

        <DialogFooter className="flex-wrap">
          <Button disabled={effectiveBusy} variant="outline" onClick={handleClose}>
            Cancel
          </Button>
          <GitManagerDisabledReasonButton
            className={confirmButtonClass}
            disabledReason={confirmDisabledReason}
            variant="secondary"
            onClick={() => void handleConfirm()}
          >
            {confirmLabel}
          </GitManagerDisabledReasonButton>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
});
