import type { GitManagerRefEntry } from "@bibcode/contracts";
import {
  CheckIcon,
  ChevronRightIcon,
  GitBranchIcon,
  MoreHorizontalIcon,
  PanelLeftCloseIcon,
  PlusIcon,
  Trash2Icon,
} from "lucide-react";
import { memo, useCallback, useState } from "react";

import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { formatRelativeTimeLabel } from "~/timestampFormat";

import { GitManagerDisabledReasonButton } from "../GitManagerDisabledReasonButton";
import { GUARD_CHECKOUT, GUARD_DELETE_BRANCH } from "../gitManagerGuardOperations";
import {
  type BranchMenuActionId,
  GitManagerBranchContextMenu,
  type GitManagerBranchMenuContext,
} from "./GitManagerBranchContextMenu";

export interface GitManagerBranchesSidebarProps {
  readonly id?: string | undefined;
  readonly open: boolean;
  readonly overlay?: boolean;
  readonly width?: number | undefined;
  readonly localBranches: ReadonlyArray<GitManagerRefEntry>;
  readonly remoteBranches: ReadonlyArray<GitManagerRefEntry>;
  readonly selectedWorktreeCwd: string;
  readonly branchDisabledReason: string | null;
  readonly mergeDisabledReason?: string | null;
  readonly branchMenuContext?: GitManagerBranchMenuContext | undefined;
  readonly refsPending?: boolean;
  readonly onToggleOpen: () => void;
  readonly onCreateBranch: () => void;
  readonly onSelectBranch: (ref: GitManagerRefEntry, isRemote: boolean) => void;
  readonly onSwitchWorktree: (worktreePath: string) => void;
  readonly onRenameBranch?: (ref: GitManagerRefEntry) => void;
  readonly onDeleteBranch: (ref: GitManagerRefEntry) => void;
  readonly onDeleteRemoteBranch?: (ref: GitManagerRefEntry) => void;
  readonly onMergeInto?: (ref: GitManagerRefEntry) => void;
  readonly onBranchMenuAction?:
    | ((action: BranchMenuActionId, branch: GitManagerRefEntry, isRemote: boolean) => void)
    | undefined;
}

function formatBranchAge(lastCommitAt: number | null | undefined): string | null {
  if (lastCommitAt === null || lastCommitAt === undefined || !Number.isFinite(lastCommitAt)) {
    return null;
  }
  const date = new Date(lastCommitAt);
  if (Number.isNaN(date.getTime())) return null;
  return formatRelativeTimeLabel(date.toISOString());
}

interface BranchSidebarRowProps {
  readonly branch: GitManagerRefEntry;
  readonly isRemote: boolean;
  readonly selectedWorktreeCwd: string;
  readonly branchDisabledReason: string | null;
  readonly branchMenuContext: GitManagerBranchMenuContext | undefined;
  readonly onSelectBranch: (ref: GitManagerRefEntry, isRemote: boolean) => void;
  readonly onSwitchWorktree: (worktreePath: string) => void;
  readonly onDeleteBranch: (ref: GitManagerRefEntry) => void;
  readonly onDeleteRemoteBranch: ((ref: GitManagerRefEntry) => void) | undefined;
  readonly onBranchMenuAction:
    | ((action: BranchMenuActionId, branch: GitManagerRefEntry, isRemote: boolean) => void)
    | undefined;
}

const BranchSidebarRow = memo(function BranchSidebarRow({
  branch,
  isRemote,
  selectedWorktreeCwd,
  branchDisabledReason,
  branchMenuContext,
  onSelectBranch,
  onSwitchWorktree,
  onDeleteBranch,
  onDeleteRemoteBranch,
  onBranchMenuAction,
}: BranchSidebarRowProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const redirectPath =
    !isRemote && branch.worktreePath !== null && branch.worktreePath !== selectedWorktreeCwd
      ? branch.worktreePath
      : null;
  const checkoutBlocked =
    redirectPath === null
      ? (branch.blocked.find(
          (reason) => reason.operation === GUARD_CHECKOUT && reason.code !== "dirty-working-tree",
        ) ?? null)
      : null;
  const selectDisabledReason =
    redirectPath === null ? (branchDisabledReason ?? checkoutBlocked?.message ?? null) : null;
  const deleteBlocked = branch.blocked.find((reason) => reason.operation === GUARD_DELETE_BRANCH);
  const deleteDisabledReason = isRemote
    ? branchDisabledReason
    : (branchDisabledReason ??
      deleteBlocked?.message ??
      (branch.current ? "Check out another branch before deleting this one." : null));
  const ageLabel = formatBranchAge(branch.lastCommitAt);

  const handleSelect = useCallback(() => {
    if (selectDisabledReason !== null) return;
    if (redirectPath !== null) {
      onSwitchWorktree(redirectPath);
      return;
    }
    onSelectBranch(branch, isRemote);
  }, [branch, isRemote, onSelectBranch, onSwitchWorktree, redirectPath, selectDisabledReason]);

  const handleDelete = useCallback(() => {
    if (isRemote) {
      onDeleteRemoteBranch?.(branch);
      return;
    }
    onDeleteBranch(branch);
  }, [branch, isRemote, onDeleteBranch, onDeleteRemoteBranch]);

  const hasRowActions =
    Boolean(branchMenuContext && onBranchMenuAction) ||
    !isRemote ||
    onDeleteRemoteBranch !== undefined;

  return (
    <li
      className={cn(
        "group/branch-row relative flex min-h-8 items-center rounded-md px-1.5 py-1 text-xs",
        branch.current ? "bg-selected text-selected-foreground" : "hover:bg-accent/55",
      )}
      onContextMenu={(event) => {
        if (!branchMenuContext || !onBranchMenuAction) return;
        event.preventDefault();
        setMenuOpen(true);
      }}
    >
      <button
        aria-label={isRemote ? `Check out remote branch ${branch.name}` : `Branch ${branch.name}`}
        className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
        disabled={selectDisabledReason !== null}
        title={
          selectDisabledReason ??
          (redirectPath === null ? branch.name : `${branch.name} (switch to ${redirectPath})`)
        }
        type="button"
        onClick={handleSelect}
      >
        <span className="inline-flex size-3.5 shrink-0 items-center justify-center">
          {branch.current ? (
            <CheckIcon aria-label="Current branch" className="size-3.5 text-primary" />
          ) : null}
        </span>
        <span
          className={cn(
            "min-w-20 flex-1 truncate font-mono text-xs",
            branch.current && "font-semibold",
          )}
          translate="no"
        >
          {branch.name}
        </span>
        {branch.ahead > 0 ? (
          <span
            aria-label={`${branch.ahead} ahead`}
            className="shrink-0 rounded bg-success/10 px-1 font-mono text-xs tabular-nums text-success-foreground dark:bg-success/20"
          >
            ↑{branch.ahead}
          </span>
        ) : null}
        {branch.behind > 0 ? (
          <span
            aria-label={`${branch.behind} behind`}
            className="shrink-0 rounded bg-warning/10 px-1 font-mono text-xs tabular-nums text-warning-foreground dark:bg-warning/20"
          >
            ↓{branch.behind}
          </span>
        ) : null}
        {ageLabel === null ? null : (
          <span className="shrink-0 text-xs text-muted-foreground">{ageLabel}</span>
        )}
      </button>
      {hasRowActions ? (
        <div
          className={cn(
            "pointer-events-none absolute inset-y-0 right-1 flex items-center gap-0.5 rounded-r-md pl-2 opacity-0 transition-opacity group-focus-within/branch-row:pointer-events-auto group-focus-within/branch-row:opacity-100 group-hover/branch-row:pointer-events-auto group-hover/branch-row:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100",
            branch.current
              ? "bg-selected text-selected-foreground"
              : "bg-background group-focus-within/branch-row:bg-accent group-hover/branch-row:bg-accent",
            menuOpen && "pointer-events-auto opacity-100",
          )}
          data-branch-row-actions=""
        >
          {branchMenuContext && onBranchMenuAction ? (
            <GitManagerBranchContextMenu
              branch={branch}
              context={branchMenuContext}
              isRemote={isRemote}
              open={menuOpen}
              selectedWorktreeCwd={selectedWorktreeCwd}
              onAction={(action, targetBranch) => {
                setMenuOpen(false);
                onBranchMenuAction(action, targetBranch, isRemote);
              }}
              onOpenChange={setMenuOpen}
            >
              <Button
                aria-label={`Branch actions for ${branch.name}`}
                className="shrink-0"
                size="icon-xs"
                type="button"
                variant="ghost"
              >
                <MoreHorizontalIcon aria-hidden="true" className="size-3.5" />
              </Button>
            </GitManagerBranchContextMenu>
          ) : null}
          {!isRemote || onDeleteRemoteBranch !== undefined ? (
            <GitManagerDisabledReasonButton
              aria-label={
                isRemote ? `Delete remote branch ${branch.name}` : `Delete branch ${branch.name}`
              }
              className="shrink-0 text-destructive"
              disabledReason={deleteDisabledReason}
              enabledTitle={
                isRemote ? `Delete remote branch ${branch.name}` : `Delete ${branch.name}`
              }
              size="icon-xs"
              variant="ghost"
              onClick={handleDelete}
            >
              <Trash2Icon aria-hidden="true" className="size-3.5" />
            </GitManagerDisabledReasonButton>
          ) : null}
        </div>
      ) : null}
    </li>
  );
});

export const GitManagerBranchesSidebar = memo(function GitManagerBranchesSidebar({
  id,
  open,
  overlay = false,
  width,
  localBranches,
  remoteBranches,
  selectedWorktreeCwd,
  branchDisabledReason,
  branchMenuContext,
  refsPending = false,
  onToggleOpen,
  onCreateBranch,
  onSelectBranch,
  onSwitchWorktree,
  onDeleteBranch,
  onDeleteRemoteBranch,
  onBranchMenuAction,
}: GitManagerBranchesSidebarProps) {
  const [remotesExpanded, setRemotesExpanded] = useState(false);

  if (!open) return null;

  return (
    <>
      {overlay ? (
        <div
          aria-hidden="true"
          className="absolute inset-0 z-10 bg-background/60"
          onClick={onToggleOpen}
        />
      ) : null}
      <aside
        aria-label="Branches"
        className={
          overlay
            ? "absolute inset-y-0 left-0 z-20 flex min-h-0 w-60 max-w-[calc(100%-2rem)] flex-col border-r border-panel-separator bg-background shadow-lg"
            : width !== undefined
              ? "flex min-h-0 max-w-full shrink-0 flex-col border-r border-panel-separator bg-background"
              : "flex min-h-0 w-56 max-w-full shrink-0 flex-col border-r border-panel-separator bg-background sm:w-60"
        }
        data-layout={overlay ? "overlay" : "inline"}
        id={id}
        style={!overlay && width !== undefined ? { width } : undefined}
      >
        <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-border px-2.5">
          <GitBranchIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="text-xs font-semibold text-foreground">Branches</span>
          <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
            {localBranches.length}
          </span>
          <div className="flex-1" />
          <GitManagerDisabledReasonButton
            aria-label="Create branch"
            disabledReason={branchDisabledReason}
            enabledTitle="Create branch"
            size="icon-xs"
            variant="ghost"
            onClick={onCreateBranch}
          >
            <PlusIcon aria-hidden="true" className="size-3.5" />
          </GitManagerDisabledReasonButton>
          <Button
            aria-label="Collapse branches sidebar"
            size="icon-xs"
            title="Hide branches sidebar"
            variant="ghost"
            onClick={onToggleOpen}
          >
            <PanelLeftCloseIcon aria-hidden="true" className="size-3.5" />
          </Button>
        </div>
        <div
          className="min-h-0 flex-1 space-y-3 overflow-y-auto p-2"
          data-text-surface="background"
        >
          <div>
            <p className="px-1.5 pb-1 text-xs font-medium text-muted-foreground">Local</p>
            {refsPending && localBranches.length === 0 ? (
              <p className="px-1.5 py-1 text-xs text-muted-foreground">Loading branches…</p>
            ) : localBranches.length === 0 ? (
              <p className="px-1.5 py-1 text-xs text-muted-foreground">No local branches.</p>
            ) : (
              <ul aria-label="Local branches" className="space-y-0.5">
                {localBranches.map((branch) => (
                  <BranchSidebarRow
                    key={branch.name}
                    branch={branch}
                    branchDisabledReason={branchDisabledReason}
                    branchMenuContext={branchMenuContext}
                    isRemote={false}
                    selectedWorktreeCwd={selectedWorktreeCwd}
                    onBranchMenuAction={onBranchMenuAction}
                    onDeleteBranch={onDeleteBranch}
                    onDeleteRemoteBranch={onDeleteRemoteBranch}
                    onSelectBranch={onSelectBranch}
                    onSwitchWorktree={onSwitchWorktree}
                  />
                ))}
              </ul>
            )}
          </div>
          {remoteBranches.length > 0 ? (
            <div className="border-t border-border pt-2">
              <button
                aria-expanded={remotesExpanded}
                className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-xs font-medium text-muted-foreground hover:bg-accent/55 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                type="button"
                onClick={() => setRemotesExpanded((current) => !current)}
              >
                <ChevronRightIcon
                  aria-hidden="true"
                  className={cn(
                    "size-3.5 shrink-0 transition-transform",
                    remotesExpanded && "rotate-90",
                  )}
                />
                <span>Remote</span>
                <span className="rounded bg-muted px-1.5 font-mono text-xs text-muted-foreground">
                  {remoteBranches.length}
                </span>
              </button>
              {remotesExpanded ? (
                <ul aria-label="Remote branches" className="mt-1 space-y-0.5">
                  {remoteBranches.map((branch) => (
                    <BranchSidebarRow
                      key={branch.name}
                      branch={branch}
                      branchDisabledReason={branchDisabledReason}
                      branchMenuContext={branchMenuContext}
                      isRemote
                      selectedWorktreeCwd={selectedWorktreeCwd}
                      onBranchMenuAction={onBranchMenuAction}
                      onDeleteBranch={onDeleteBranch}
                      onDeleteRemoteBranch={onDeleteRemoteBranch}
                      onSelectBranch={onSelectBranch}
                      onSwitchWorktree={onSwitchWorktree}
                    />
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
        </div>
      </aside>
    </>
  );
});
