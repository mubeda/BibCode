import { squashAtomCommandFailure } from "@bibcode/client-runtime/state/runtime";
import {
  WorktreeRemovalError,
  type AdoptedWorktreeAvailability,
  type EnvironmentId,
  type GitManagerWorktreeEntry,
  type ProjectId,
  type ScopedThreadRef,
  type ThreadId,
  type VcsAdoptedWorktreeStatus,
  type VcsWorktreeAdoptionState,
  type VcsWorktreeDescriptor,
  type VcsWorktreeRegistrationState,
  type WorktreeRemovalResult,
} from "@bibcode/contracts";
import * as Schema from "effect/Schema";
import {
  CheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  EyeIcon,
  FolderGit2Icon,
  LockIcon,
  MoreHorizontalIcon,
  RefreshCwIcon,
  Trash2Icon,
  UnlockIcon,
} from "lucide-react";
import { memo, useCallback, useId, useMemo, useState, type FormEvent } from "react";

import {
  WorktreeRemovalDialog,
  type WorktreeRemovalTarget,
} from "~/components/WorktreeRemovalDialog";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";
import { cn } from "~/lib/utils";
import { useAtomCommand } from "~/state/use-atom-command";
import { worktreeEnvironment } from "~/state/worktrees";
import { GitManagerDisabledReasonButton } from "../GitManagerDisabledReasonButton";

const isWorktreeRemovalError = Schema.is(WorktreeRemovalError);
const EMPTY_ADOPTED_STATUSES: ReadonlyArray<VcsAdoptedWorktreeStatus> = Object.freeze([]);
// Built-in theme contrast (from themes/baseTokenValues.ts):
// Light (#ffffff on #c10007): rest 6.42:1, hover (/90) 5.85:1, active (/85) 5.56:1
// Dark (#161616 on #ff6467): rest 6.27:1, hover (/90) 5.31:1, active (/85) 4.88:1
const HIGH_CONTRAST_DESTRUCTIVE_BUTTON_CLASS =
  "border-destructive-foreground bg-destructive-foreground text-background shadow-xs [:hover,[data-pressed]]:border-destructive-foreground/90 [:hover,[data-pressed]]:bg-destructive-foreground/90 [:active,[data-pressed]]:bg-destructive-foreground/85";

function normalizeWorktreePath(path: string): string {
  const trimmed = path.trim();
  if (trimmed.length <= 1) return trimmed;
  return trimmed.replace(/[\\/]+$/, "");
}

export interface JoinedGitManagerWorktree {
  readonly path: string;
  readonly normalizedPath: string;
  readonly branch: string | null;
  readonly headSha: string | null;
  readonly isPrimary: boolean;
  readonly isBare: boolean;
  readonly isDetached: boolean;
  readonly locked: boolean;
  readonly lockReason: string | null;
  readonly prunable: boolean;
  readonly registrationState: VcsWorktreeRegistrationState | null;
  readonly adoptionState: VcsWorktreeAdoptionState;
  readonly adoptedThreadId: ThreadId | null;
  readonly adoptedAvailability: AdoptedWorktreeAvailability;
}

export function joinWorktreeEntries(
  refsWorktrees: ReadonlyArray<GitManagerWorktreeEntry>,
  catalogWorktrees: ReadonlyArray<VcsWorktreeDescriptor>,
  adoptedStatuses: ReadonlyArray<VcsAdoptedWorktreeStatus>,
  mainCheckoutCwd: string,
): ReadonlyArray<JoinedGitManagerWorktree> {
  const normalizedMain = normalizeWorktreePath(mainCheckoutCwd);
  const catalogByPath = new Map<string, VcsWorktreeDescriptor>();
  for (const descriptor of catalogWorktrees) {
    catalogByPath.set(normalizeWorktreePath(descriptor.path), descriptor);
  }
  const statusByThreadId = new Map<ThreadId, VcsAdoptedWorktreeStatus>();
  for (const status of adoptedStatuses) {
    statusByThreadId.set(status.threadId, status);
  }

  const seen = new Set<string>();
  const joined: JoinedGitManagerWorktree[] = [];

  for (const entry of refsWorktrees) {
    const normalizedPath = normalizeWorktreePath(entry.path);
    seen.add(normalizedPath);
    const descriptor = catalogByPath.get(normalizedPath);
    const adoptedThreadId = descriptor?.adoptedThreadId ?? null;
    const adoptedStatus =
      adoptedThreadId === null ? undefined : statusByThreadId.get(adoptedThreadId);
    const isPrimary =
      entry.isPrimary || descriptor?.isPrimary === true || normalizedPath === normalizedMain;
    joined.push({
      path: entry.path,
      normalizedPath,
      branch: entry.branch ?? descriptor?.branch ?? null,
      headSha: entry.headSha || descriptor?.head || null,
      isPrimary,
      isBare: entry.isBare || descriptor?.isBare === true,
      isDetached: entry.isDetached,
      locked: entry.locked || descriptor?.locked === true,
      lockReason: entry.lockReason ?? descriptor?.lockReason ?? null,
      prunable: entry.prunable || descriptor?.registrationState === "prunable",
      registrationState:
        descriptor?.registrationState ?? (entry.prunable ? "prunable" : "registered"),
      adoptionState: descriptor?.adoptionState ?? "none",
      adoptedThreadId,
      adoptedAvailability: adoptedStatus?.availability ?? "present",
    });
  }

  for (const descriptor of catalogWorktrees) {
    const normalizedPath = normalizeWorktreePath(descriptor.path);
    if (seen.has(normalizedPath)) continue;
    seen.add(normalizedPath);
    const adoptedThreadId = descriptor.adoptedThreadId ?? null;
    const adoptedStatus =
      adoptedThreadId === null ? undefined : statusByThreadId.get(adoptedThreadId);
    const isPrimary = descriptor.isPrimary || normalizedPath === normalizedMain;
    joined.push({
      path: descriptor.path,
      normalizedPath,
      branch: descriptor.branch,
      headSha: descriptor.head,
      isPrimary,
      isBare: descriptor.isBare,
      isDetached: descriptor.branch === null && !descriptor.isBare,
      locked: descriptor.locked,
      lockReason: descriptor.lockReason ?? null,
      prunable: descriptor.registrationState === "prunable",
      registrationState: descriptor.registrationState,
      adoptionState: descriptor.adoptionState,
      adoptedThreadId,
      adoptedAvailability: adoptedStatus?.availability ?? "present",
    });
  }

  return joined.toSorted((left, right) => {
    if (left.isPrimary !== right.isPrimary) return left.isPrimary ? -1 : 1;
    return (left.branch ?? left.path).localeCompare(right.branch ?? right.path);
  });
}

function worktreeLabel(card: JoinedGitManagerWorktree): string {
  if (card.isBare) return "Bare repository";
  if (card.branch !== null) return card.branch;
  if (card.headSha !== null) return `Detached at ${card.headSha.slice(0, 7)}`;
  return "Detached HEAD";
}

function formatUnadoptedRemovalError(cause: unknown): string {
  const error = squashAtomCommandFailure(cause as never);
  if (isWorktreeRemovalError(error)) {
    switch (error.reason) {
      case "dirty-confirmation-required":
        return "This worktree has uncommitted or untracked changes. Clean, commit, or stash them before removing it.";
      case "locked":
        return "This worktree is locked. Unlock it first before removing it.";
      case "prunable":
        return "This worktree folder is missing on disk. Prune stale worktree registrations with git worktree prune.";
      case "adopted-worktree":
        return "This worktree belongs to a BiBCode thread. Refresh and remove it through the workspace removal dialog.";
      case "protected-target":
        return "The main checkout cannot be removed.";
      case "not-registered":
        return "This path is no longer registered as a Git worktree. Refresh the list.";
      case "session-running":
        return "An operation is still active in this worktree. Wait for it to finish and try again.";
      default:
        return error.message;
    }
  }
  return error instanceof Error && error.message.trim().length > 0
    ? error.message
    : "Could not remove this worktree.";
}

export interface GitManagerWorktreesViewProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly mainCheckoutCwd: string;
  readonly selectedWorktreeCwd: string;
  readonly refsWorktrees: ReadonlyArray<GitManagerWorktreeEntry>;
  readonly catalogWorktrees: ReadonlyArray<VcsWorktreeDescriptor>;
  readonly adoptedStatuses?: ReadonlyArray<VcsAdoptedWorktreeStatus>;
  readonly catalogPending: boolean;
  readonly catalogError: string | null;
  readonly worktreeLifecycleDisabledReason: string | null;
  readonly operationRunning: boolean;
  readonly onViewHere: (path: string) => void;
  readonly onOpenThread?: ((threadRef: ScopedThreadRef) => void) | undefined;
  readonly onOpenInEditor: (path: string) => void;
  readonly openInEditorDisabledReason: string | null;
  readonly onLockWorktree: (path: string, reason?: string) => Promise<void> | void;
  readonly onUnlockWorktree: (path: string) => Promise<void> | void;
  readonly onQuiescePath: (path: string | null) => Promise<void> | void;
  readonly onWorktreeRemoved: (path: string) => void;
  readonly onRefresh: () => void;
}

export const GitManagerWorktreesView = memo(function GitManagerWorktreesView({
  environmentId,
  projectId,
  mainCheckoutCwd,
  selectedWorktreeCwd,
  refsWorktrees,
  catalogWorktrees,
  adoptedStatuses = EMPTY_ADOPTED_STATUSES,
  catalogPending,
  catalogError,
  worktreeLifecycleDisabledReason,
  operationRunning,
  onViewHere,
  onOpenThread,
  onOpenInEditor,
  openInEditorDisabledReason,
  onLockWorktree,
  onUnlockWorktree,
  onQuiescePath,
  onWorktreeRemoved,
  onRefresh,
}: GitManagerWorktreesViewProps) {
  const removeUnadopted = useAtomCommand(worktreeEnvironment.removeUnadopted, {
    label: "git-manager:worktree-remove-unadopted",
    reportFailure: false,
  });
  const lockReasonInputId = useId();
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<{
    readonly ok: boolean;
    readonly message: string;
  } | null>(null);
  const [lockTarget, setLockTarget] = useState<JoinedGitManagerWorktree | null>(null);
  const [lockReasonDraft, setLockReasonDraft] = useState("");
  const [adoptedRemovalTarget, setAdoptedRemovalTarget] = useState<WorktreeRemovalTarget | null>(
    null,
  );
  const [unadoptedRemovalTarget, setUnadoptedRemovalTarget] =
    useState<JoinedGitManagerWorktree | null>(null);
  const [unadoptedRemoving, setUnadoptedRemoving] = useState(false);
  const [unadoptedRemovalError, setUnadoptedRemovalError] = useState<string | null>(null);

  const normalizedSelected = normalizeWorktreePath(selectedWorktreeCwd);
  const cards = useMemo(
    () => joinWorktreeEntries(refsWorktrees, catalogWorktrees, adoptedStatuses, mainCheckoutCwd),
    [adoptedStatuses, catalogWorktrees, mainCheckoutCwd, refsWorktrees],
  );

  const handleCopyPath = useCallback(async (path: string) => {
    const writeText =
      typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function"
        ? navigator.clipboard.writeText.bind(navigator.clipboard)
        : null;
    if (writeText === null) {
      setCopiedPath(null);
      setStatusNotice({
        ok: false,
        message: "Could not copy worktree path: clipboard access is unavailable.",
      });
      return;
    }
    try {
      await writeText(path);
      setCopiedPath(path);
      setStatusNotice({
        ok: true,
        message: `Copied worktree path: ${path}`,
      });
    } catch {
      setCopiedPath(null);
      setStatusNotice({
        ok: false,
        message: "Could not copy worktree path: clipboard write failed.",
      });
    }
  }, []);

  const handleOpenLockDialog = useCallback((card: JoinedGitManagerWorktree) => {
    setLockTarget(card);
    setLockReasonDraft("");
  }, []);

  const handleLockSubmit = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (lockTarget === null) return;
      const trimmed = lockReasonDraft.trim();
      const targetPath = lockTarget.path;
      setLockTarget(null);
      setLockReasonDraft("");
      await onLockWorktree(targetPath, trimmed.length > 0 ? trimmed : undefined);
    },
    [lockReasonDraft, lockTarget, onLockWorktree],
  );

  const handleRequestRemove = useCallback(
    (card: JoinedGitManagerWorktree) => {
      if (card.isPrimary) return;
      if (card.adoptedThreadId !== null) {
        setAdoptedRemovalTarget({
          environmentId,
          projectId,
          threadId: card.adoptedThreadId,
          title: worktreeLabel(card),
          path: card.path,
          branch: card.branch,
          availability: card.adoptedAvailability,
          registrationState: card.registrationState,
          locked: card.locked,
          ...(card.lockReason !== null ? { lockReason: card.lockReason } : {}),
        });
        return;
      }
      setUnadoptedRemovalError(null);
      setUnadoptedRemovalTarget(card);
    },
    [environmentId, projectId],
  );

  const handleAdoptedRemoved = useCallback(
    (target: WorktreeRemovalTarget, _result: WorktreeRemovalResult) => {
      setAdoptedRemovalTarget(null);
      onWorktreeRemoved(target.path);
    },
    [onWorktreeRemoved],
  );

  const handleConfirmUnadoptedRemoval = async () => {
    if (unadoptedRemovalTarget === null || unadoptedRemoving) return;
    const targetPath = unadoptedRemovalTarget.path;
    setUnadoptedRemoving(true);
    setUnadoptedRemovalError(null);
    try {
      await onQuiescePath(targetPath);
      const outcome = await removeUnadopted({
        environmentId,
        input: { projectId, path: targetPath },
      });
      if (outcome._tag === "Failure") {
        setUnadoptedRemovalError(formatUnadoptedRemovalError(outcome));
        return;
      }
      setUnadoptedRemovalTarget(null);
      onWorktreeRemoved(targetPath);
    } finally {
      await onQuiescePath(null);
      setUnadoptedRemoving(false);
    }
  };

  const worktreeStatusText = catalogError ?? (catalogPending ? "Loading worktrees…" : null);

  return (
    <section
      aria-label="Worktrees"
      className="flex min-h-0 flex-1 flex-col rounded-lg border border-border bg-card/20"
      data-text-surface="background"
    >
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-panel-separator px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <FolderGit2Icon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
          <h2 className="text-xs font-semibold text-foreground">Worktrees ({cards.length})</h2>
          {worktreeStatusText === null ? null : (
            <span
              className={cn(
                "text-xs",
                catalogError !== null ? "text-destructive-foreground" : "text-muted-foreground",
              )}
              id="git-manager-worktree-status"
            >
              {worktreeStatusText}
            </span>
          )}
        </div>
        <Button
          aria-label="Refresh worktrees"
          disabled={operationRunning || unadoptedRemoving}
          size="xs"
          variant="outline"
          onClick={onRefresh}
        >
          <RefreshCwIcon aria-hidden="true" className="size-3.5" />
          <span>Refresh</span>
        </Button>
      </div>

      {statusNotice === null ? null : (
        <div
          aria-live="polite"
          className={cn(
            "flex items-center gap-1.5 border-b border-border bg-muted/40 px-3 py-1.5 text-xs",
            statusNotice.ok ? "text-foreground" : "text-destructive-foreground",
          )}
          role="status"
        >
          {statusNotice.ok ? (
            <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-success" />
          ) : null}
          <span className="truncate">{statusNotice.message}</span>
        </div>
      )}

      <div
        className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3"
        data-text-surface="background"
      >
        {cards.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center rounded-md border border-border bg-background/60 p-6 text-center">
            <p className="text-sm font-medium text-foreground">No worktrees found</p>
            <p className="mt-1 text-xs text-muted-foreground">
              {catalogPending
                ? "Loading repository worktrees…"
                : "Refresh to check for Git worktrees linked to this repository."}
            </p>
          </div>
        ) : (
          cards.map((card) => {
            const label = worktreeLabel(card);
            const isViewing = card.normalizedPath === normalizedSelected;
            const isAdopted = card.adoptedThreadId !== null;
            const viewHereDisabledReason = isViewing
              ? "Already viewing this worktree."
              : card.prunable
                ? "This worktree folder is missing on disk."
                : null;
            const openDisabledReason = isAdopted
              ? onOpenThread === undefined
                ? openInEditorDisabledReason
                : null
              : openInEditorDisabledReason;
            const lockDisabledReason = card.isPrimary
              ? "The main checkout cannot be locked."
              : card.prunable
                ? "Prunable worktrees cannot be locked."
                : operationRunning
                  ? "Wait for the current Git operation to finish."
                  : worktreeLifecycleDisabledReason;
            const unlockDisabledReason = operationRunning
              ? "Wait for the current Git operation to finish."
              : worktreeLifecycleDisabledReason;
            const removeDisabledReason = card.isPrimary
              ? "The main checkout cannot be removed."
              : isAdopted
                ? null
                : (worktreeLifecycleDisabledReason ??
                  (card.locked
                    ? "Unlock this worktree before removing it."
                    : card.prunable
                      ? "Prunable worktrees cannot be removed here. Run git worktree prune instead."
                      : operationRunning || unadoptedRemoving
                        ? "Wait for the current Git operation to finish."
                        : null));

            return (
              <article
                key={card.normalizedPath}
                aria-label={`Worktree ${label}`}
                className={cn(
                  "flex flex-col gap-2 rounded-lg border bg-card p-3",
                  isViewing ? "border-panel-separator" : "border-border",
                )}
                data-worktree-path={card.path}
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-sm font-medium text-foreground">{label}</span>
                      {card.isPrimary ? (
                        <span className="rounded bg-secondary px-1.5 py-0.5 text-xs font-medium text-secondary-foreground">
                          Main
                        </span>
                      ) : null}
                      {isViewing ? (
                        <span className="rounded bg-accent px-1.5 py-0.5 text-xs font-medium text-accent-foreground">
                          Viewing
                        </span>
                      ) : null}
                      {isAdopted ? (
                        <span className="rounded border border-border bg-background px-1.5 py-0.5 text-xs text-foreground">
                          {card.adoptionState === "archived" ? "Archived thread" : "Adopted"}
                        </span>
                      ) : !card.isPrimary ? (
                        <span className="rounded border border-border bg-background px-1.5 py-0.5 text-xs text-muted-foreground">
                          Unadopted
                        </span>
                      ) : null}
                      {card.locked ? (
                        <span className="inline-flex items-center gap-1 rounded border border-warning/40 bg-warning/15 px-1.5 py-0.5 text-xs text-foreground">
                          <LockIcon aria-hidden="true" className="size-3" />
                          <span>Locked</span>
                        </span>
                      ) : null}
                      {card.prunable ? (
                        <span className="rounded border border-destructive/40 bg-destructive/15 px-1.5 py-0.5 text-xs text-foreground">
                          Prunable
                        </span>
                      ) : null}
                    </div>
                    <p className="break-all font-mono text-xs text-muted-foreground">{card.path}</p>
                    {card.locked && card.lockReason !== null ? (
                      <p className="text-xs text-muted-foreground">
                        Lock reason: {card.lockReason}
                      </p>
                    ) : null}
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    <GitManagerDisabledReasonButton
                      aria-label={isAdopted ? `Open ${label} thread` : `Open ${label} in editor`}
                      disabledReason={openDisabledReason}
                      size="xs"
                      variant="outline"
                      onClick={() => {
                        if (
                          isAdopted &&
                          card.adoptedThreadId !== null &&
                          onOpenThread !== undefined
                        ) {
                          onOpenThread({ environmentId, threadId: card.adoptedThreadId });
                          return;
                        }
                        onOpenInEditor(card.path);
                      }}
                    >
                      <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
                      <span>Open</span>
                    </GitManagerDisabledReasonButton>
                    <GitManagerDisabledReasonButton
                      aria-label={`View ${label} here`}
                      disabledReason={viewHereDisabledReason}
                      size="xs"
                      variant="secondary"
                      onClick={() => onViewHere(card.path)}
                    >
                      <EyeIcon aria-hidden="true" className="size-3.5" />
                      <span>{isViewing ? "Viewing" : "View here"}</span>
                    </GitManagerDisabledReasonButton>
                    <Menu modal={false}>
                      <MenuTrigger
                        render={
                          <Button
                            aria-label={`More actions for ${label}`}
                            size="xs"
                            variant="outline"
                          >
                            <MoreHorizontalIcon aria-hidden="true" className="size-3.5" />
                          </Button>
                        }
                      />
                      <MenuPopup align="end">
                        <MenuItem onClick={() => void handleCopyPath(card.path)}>
                          {copiedPath === card.path ? (
                            <CheckIcon aria-hidden="true" className="size-3.5" />
                          ) : (
                            <CopyIcon aria-hidden="true" className="size-3.5" />
                          )}
                          <span>Copy path</span>
                        </MenuItem>
                        <MenuSeparator />
                        {card.locked ? (
                          <MenuItem
                            disabled={unlockDisabledReason !== null}
                            title={unlockDisabledReason ?? undefined}
                            onClick={() => {
                              if (unlockDisabledReason !== null) return;
                              void onUnlockWorktree(card.path);
                            }}
                          >
                            <UnlockIcon aria-hidden="true" className="size-3.5" />
                            <span className="flex flex-col">
                              <span>Unlock</span>
                              {unlockDisabledReason === null ? null : (
                                <span className="text-xs text-muted-foreground">
                                  {unlockDisabledReason}
                                </span>
                              )}
                            </span>
                          </MenuItem>
                        ) : (
                          <MenuItem
                            disabled={lockDisabledReason !== null}
                            title={lockDisabledReason ?? undefined}
                            onClick={() => {
                              if (lockDisabledReason !== null) return;
                              handleOpenLockDialog(card);
                            }}
                          >
                            <LockIcon aria-hidden="true" className="size-3.5" />
                            <span className="flex flex-col">
                              <span>Lock…</span>
                              {lockDisabledReason === null ? null : (
                                <span className="text-xs text-muted-foreground">
                                  {lockDisabledReason}
                                </span>
                              )}
                            </span>
                          </MenuItem>
                        )}
                        <MenuSeparator />
                        <MenuItem
                          disabled={removeDisabledReason !== null}
                          title={removeDisabledReason ?? undefined}
                          variant={removeDisabledReason === null ? "destructive" : "default"}
                          onClick={() => {
                            if (removeDisabledReason !== null) return;
                            handleRequestRemove(card);
                          }}
                        >
                          <Trash2Icon aria-hidden="true" className="size-3.5" />
                          <span className="flex flex-col">
                            <span>Remove</span>
                            {removeDisabledReason === null ? null : (
                              <span className="text-xs text-muted-foreground">
                                {removeDisabledReason}
                              </span>
                            )}
                          </span>
                        </MenuItem>
                      </MenuPopup>
                    </Menu>
                  </div>
                </div>
              </article>
            );
          })
        )}
      </div>

      <Dialog
        open={lockTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            setLockTarget(null);
            setLockReasonDraft("");
          }
        }}
      >
        <DialogPopup>
          <form onSubmit={(event) => void handleLockSubmit(event)}>
            <DialogHeader>
              <DialogTitle>Lock worktree?</DialogTitle>
              <DialogDescription>
                Prevent Git from pruning or removing{" "}
                {lockTarget ? worktreeLabel(lockTarget) : "this worktree"}.
              </DialogDescription>
            </DialogHeader>
            <DialogPanel className="space-y-2">
              <label
                className="block text-xs font-medium text-foreground"
                htmlFor={lockReasonInputId}
              >
                Reason (optional)
              </label>
              <Input
                id={lockReasonInputId}
                placeholder="Keep checked out while testing"
                value={lockReasonDraft}
                onChange={(event) => setLockReasonDraft(event.target.value)}
              />
            </DialogPanel>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setLockTarget(null);
                  setLockReasonDraft("");
                }}
              >
                Cancel
              </Button>
              <Button type="submit" variant="secondary">
                Lock Worktree
              </Button>
            </DialogFooter>
          </form>
        </DialogPopup>
      </Dialog>

      {adoptedRemovalTarget === null ? null : (
        <WorktreeRemovalDialog
          open
          target={adoptedRemovalTarget}
          onOpenChange={(open) => {
            if (!open) setAdoptedRemovalTarget(null);
          }}
          onRemoved={handleAdoptedRemoved}
        />
      )}

      <Dialog
        open={unadoptedRemovalTarget !== null}
        onOpenChange={(open) => {
          if (!open && !unadoptedRemoving) {
            setUnadoptedRemovalTarget(null);
            setUnadoptedRemovalError(null);
          }
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>Remove unadopted worktree?</DialogTitle>
            <DialogDescription>
              Remove{" "}
              {unadoptedRemovalTarget ? worktreeLabel(unadoptedRemovalTarget) : "this worktree"}{" "}
              from disk and Git. Uncommitted changes are never force-deleted.
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="space-y-2">
            {unadoptedRemovalTarget === null ? null : (
              <p className="break-all rounded border border-border bg-muted/40 px-2.5 py-2 font-mono text-xs text-foreground">
                {unadoptedRemovalTarget.path}
              </p>
            )}
            {unadoptedRemovalError === null ? null : (
              <p className="text-xs text-destructive-foreground" role="alert">
                {unadoptedRemovalError}
              </p>
            )}
          </DialogPanel>
          <DialogFooter>
            <Button
              disabled={unadoptedRemoving}
              type="button"
              variant="outline"
              onClick={() => {
                setUnadoptedRemovalTarget(null);
                setUnadoptedRemovalError(null);
              }}
            >
              Cancel
            </Button>
            <Button
              className={HIGH_CONTRAST_DESTRUCTIVE_BUTTON_CLASS}
              disabled={unadoptedRemoving}
              type="button"
              variant="destructive"
              onClick={() => void handleConfirmUnadoptedRemoval()}
            >
              {unadoptedRemoving ? "Removing…" : "Remove Worktree"}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </section>
  );
});
