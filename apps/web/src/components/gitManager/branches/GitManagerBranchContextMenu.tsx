import type {
  GitManagerRefEntry,
  ScopedProjectRef,
  SourceControlProviderInfo,
} from "@bibcode/contracts";
import { getChangeRequestTerminology } from "~/sourceControlPresentation";
import { Fragment, memo, type ReactElement, useMemo } from "react";

import { CreateWorktreeDialog } from "~/components/CreateWorktreeDialog";
import type { RefLike } from "~/components/CreateWorktreeDialog.logic";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";
import {
  GUARD_BRANCH_CREATE,
  GUARD_CHECKOUT,
  GUARD_DELETE_BRANCH,
  GUARD_MERGE,
  GUARD_PUBLISH_BRANCH,
  GUARD_PUSH,
  GUARD_REBASE,
  GUARD_RENAME_BRANCH,
  GUARD_SET_UPSTREAM,
} from "../gitManagerGuardOperations";
import { remoteDeleteBlockedReason, splitRemoteBranchRef } from "../toolbar/remoteBranchRef";

export const BRANCH_MENU_ACTION_IDS = [
  "checkout",
  "merge-into-current",
  "rebase",
  "new-branch",
  "new-worktree",
  "show-history",
  "compare-with-default",
  "push",
  "set-upstream",
  "rename",
  "copy-name",
  "delete",
  "merge-request",
  "review-with-ai",
] as const;

export type BranchMenuActionId = (typeof BRANCH_MENU_ACTION_IDS)[number];

export interface GitManagerReviewLauncher {
  readonly threadId: string;
  readonly threadCwd: string;
  readonly disabledReason?: string | null;
  readonly onStartReview: () => void;
}

export interface GitManagerBranchMenuContext {
  readonly currentBranchName: string | null;
  readonly defaultBranchName: string | null;
  readonly remotes: ReadonlyArray<string>;
  readonly branchSyncDisabledReason: string | null;
  readonly stashMergeDisabledReason: string | null;
  readonly rewriteDisabledReason: string | null;
  readonly setUpstreamDisabledReason: string | null;
  readonly branchCompareDisabledReason: string | null;
  readonly pullRequestsDisabledReason: string | null;
  readonly codeReviewDisabledReason: string | null;
  readonly reviewLauncher: GitManagerReviewLauncher | null;
  readonly checkoutDisabledReason?: string | null;
  readonly branchMutationDisabledReason?: string | null;
  readonly inProgressBlockedReason?: string | null;
  readonly mergeBlockedReason?: string | null;
  readonly rebaseBlockedReason?: string | null;
  readonly branchCreateBlockedReason?: string | null;
  readonly sourceControlProvider?: SourceControlProviderInfo | null;
}

export interface BranchMenuItemDescriptor {
  readonly id: BranchMenuActionId;
  readonly label: string;
  readonly disabledReason: string | null;
  readonly group: "branch" | "explore" | "sync" | "manage" | "review";
}

function blockedMessage(branch: GitManagerRefEntry, operation: string): string | null {
  return branch.blocked.find((entry) => entry.operation === operation)?.message ?? null;
}

function blockedPushMessage(branch: GitManagerRefEntry): string | null {
  return (
    branch.blocked.find((entry) => entry.operation === GUARD_PUSH && entry.code !== "no-upstream")
      ?.message ?? null
  );
}

/**
 * Rebase rewrites the current branch onto the selected base, so an occupied-worktree guard on the
 * selected base branch does not prevent rebasing onto it.
 */
function blockedRebaseMessage(branch: GitManagerRefEntry): string | null {
  return (
    branch.blocked.find(
      (entry) => entry.operation === GUARD_REBASE && entry.code !== "worktree-checked-out",
    )?.message ?? null
  );
}

function reviewWithAiDisabledReason(
  branch: GitManagerRefEntry,
  isRemote: boolean,
  selectedWorktreeCwd: string,
  context: GitManagerBranchMenuContext,
): string | null {
  if (context.codeReviewDisabledReason !== null) {
    return context.codeReviewDisabledReason;
  }
  if (context.reviewLauncher === null) {
    return "Open a project thread to run an AI review.";
  }
  if (context.reviewLauncher.disabledReason != null) {
    return context.reviewLauncher.disabledReason;
  }
  if (isRemote || !branch.current) {
    return "Check out this branch in the active worktree to run an AI review.";
  }
  if (context.reviewLauncher.threadCwd !== selectedWorktreeCwd) {
    return `Switch to the thread worktree (${context.reviewLauncher.threadCwd}) to review this branch.`;
  }
  return null;
}

export function buildBranchMenuItems({
  branch,
  isRemote,
  selectedWorktreeCwd,
  context,
}: {
  readonly branch: GitManagerRefEntry;
  readonly isRemote: boolean;
  readonly selectedWorktreeCwd: string;
  readonly context: GitManagerBranchMenuContext;
}): ReadonlyArray<BranchMenuItemDescriptor> {
  const checkoutReason =
    !isRemote && branch.current
      ? "Already checked out."
      : (blockedMessage(branch, GUARD_CHECKOUT) ??
        context.inProgressBlockedReason ??
        context.checkoutDisabledReason ??
        null);

  const mergeReason =
    !isRemote && branch.current
      ? "Already on the current branch."
      : context.currentBranchName === null
        ? "Check out a branch before merging."
        : (blockedMessage(branch, GUARD_MERGE) ??
          context.mergeBlockedReason ??
          context.inProgressBlockedReason ??
          context.stashMergeDisabledReason);

  const rebaseReason =
    !isRemote && branch.current
      ? "Already on this branch."
      : context.currentBranchName === null
        ? "Check out a branch before rebasing."
        : (context.rebaseBlockedReason ??
          blockedRebaseMessage(branch) ??
          context.inProgressBlockedReason ??
          context.rewriteDisabledReason);

  const newBranchReason =
    blockedMessage(branch, GUARD_BRANCH_CREATE) ??
    context.branchCreateBlockedReason ??
    context.inProgressBlockedReason ??
    context.branchMutationDisabledReason ??
    context.checkoutDisabledReason ??
    null;

  const compareReason =
    context.branchCompareDisabledReason ??
    (context.defaultBranchName === null
      ? "No default branch is available for this repository."
      : !isRemote && branch.name === context.defaultBranchName
        ? "This branch is already the default branch."
        : null);

  const pushReason = isRemote
    ? "Remote-tracking branches cannot be pushed directly."
    : (blockedPushMessage(branch) ??
      context.inProgressBlockedReason ??
      context.branchSyncDisabledReason ??
      (context.remotes.length === 0 ? "Add a Git remote before pushing." : null));

  const setUpstreamGuard =
    blockedMessage(branch, GUARD_SET_UPSTREAM) ??
    context.inProgressBlockedReason ??
    context.setUpstreamDisabledReason;
  const publishGuard =
    blockedMessage(branch, GUARD_PUBLISH_BRANCH) ??
    blockedPushMessage(branch) ??
    context.inProgressBlockedReason ??
    context.branchSyncDisabledReason;
  const setUpstreamReason = isRemote
    ? "Remote-tracking branches do not track an upstream."
    : context.remotes.length === 0
      ? "Add a Git remote first."
      : setUpstreamGuard !== null && publishGuard !== null
        ? setUpstreamGuard
        : null;

  const renameReason = isRemote
    ? "Remote-tracking branches cannot be renamed here."
    : (blockedMessage(branch, GUARD_RENAME_BRANCH) ??
      context.inProgressBlockedReason ??
      context.branchMutationDisabledReason ??
      context.checkoutDisabledReason ??
      null);

  const deleteReason =
    blockedMessage(branch, GUARD_DELETE_BRANCH) ??
    context.inProgressBlockedReason ??
    (isRemote
      ? (remoteDeleteBlockedReason(branch, splitRemoteBranchRef(branch.name, context.remotes)) ??
        context.branchSyncDisabledReason)
      : (context.branchMutationDisabledReason ?? context.checkoutDisabledReason ?? null));

  const changeRequestName = getChangeRequestTerminology(context.sourceControlProvider).singular;

  const mergeRequestReason = isRemote
    ? `Push or check out a local branch to open a ${changeRequestName}.`
    : context.pullRequestsDisabledReason;

  const reviewReason = reviewWithAiDisabledReason(branch, isRemote, selectedWorktreeCwd, context);

  return [
    { id: "checkout", label: "Check out", disabledReason: checkoutReason, group: "branch" },
    {
      id: "merge-into-current",
      label: "Merge into current",
      disabledReason: mergeReason,
      group: "branch",
    },
    {
      id: "rebase",
      label: "Rebase current onto this",
      disabledReason: rebaseReason,
      group: "branch",
    },
    {
      id: "new-branch",
      label: "New branch from here...",
      disabledReason: newBranchReason,
      group: "branch",
    },
    {
      id: "new-worktree",
      label: "New worktree...",
      disabledReason: null,
      group: "branch",
    },
    { id: "show-history", label: "Show history", disabledReason: null, group: "explore" },
    {
      id: "compare-with-default",
      label: "Compare with default",
      disabledReason: compareReason,
      group: "explore",
    },
    { id: "push", label: "Push", disabledReason: pushReason, group: "sync" },
    {
      id: "set-upstream",
      label: "Set upstream...",
      disabledReason: setUpstreamReason,
      group: "sync",
    },
    { id: "rename", label: "Rename...", disabledReason: renameReason, group: "manage" },
    { id: "copy-name", label: "Copy name", disabledReason: null, group: "manage" },
    { id: "delete", label: "Delete...", disabledReason: deleteReason, group: "manage" },
    {
      id: "merge-request",
      label: `Create ${changeRequestName}...`,
      disabledReason: mergeRequestReason,
      group: "review",
    },
    {
      id: "review-with-ai",
      label: "Review with AI",
      disabledReason: reviewReason,
      group: "review",
    },
  ];
}

export interface GitManagerBranchContextMenuProps {
  readonly branch: GitManagerRefEntry;
  readonly isRemote: boolean;
  readonly selectedWorktreeCwd: string;
  readonly context: GitManagerBranchMenuContext;
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  readonly onAction: (action: BranchMenuActionId, branch: GitManagerRefEntry) => void;
  readonly children: ReactElement;
}

export const GitManagerBranchContextMenu = memo(function GitManagerBranchContextMenu({
  branch,
  isRemote,
  selectedWorktreeCwd,
  context,
  open,
  onOpenChange,
  onAction,
  children,
}: GitManagerBranchContextMenuProps) {
  const items = useMemo(
    () => buildBranchMenuItems({ branch, isRemote, selectedWorktreeCwd, context }),
    [branch, isRemote, selectedWorktreeCwd, context],
  );

  return (
    <Menu
      {...(open === undefined ? {} : { open })}
      {...(onOpenChange === undefined ? {} : { onOpenChange })}
    >
      <MenuTrigger render={children} />
      <MenuPopup align="end" className="w-72" side="bottom">
        {items.map((item, index) => {
          const previousGroup = index > 0 ? items[index - 1]?.group : item.group;
          const showSeparator = index > 0 && previousGroup !== item.group;
          const disabled = item.disabledReason !== null;
          return (
            <Fragment key={item.id}>
              {showSeparator ? <MenuSeparator /> : null}
              <MenuItem
                className="flex-col items-start gap-0.5 py-1.5 text-xs sm:text-xs"
                data-branch-menu-action={item.id}
                {...(item.disabledReason !== null
                  ? { "data-disabled-reason": item.disabledReason }
                  : {})}
                disabled={disabled}
                variant={item.id === "delete" ? "destructive" : "default"}
                onClick={() => {
                  if (disabled) return;
                  onAction(item.id, branch);
                }}
              >
                <span className="text-xs font-medium">{item.label}</span>
                {item.disabledReason !== null ? (
                  <span className="whitespace-normal text-xs leading-snug text-muted-foreground">
                    {item.disabledReason}
                  </span>
                ) : null}
              </MenuItem>
            </Fragment>
          );
        })}
      </MenuPopup>
    </Menu>
  );
});

export interface GitManagerBranchWorktreeDialogProps {
  readonly branchName: string | null;
  readonly branchRef?: RefLike | null;
  readonly projectRef: ScopedProjectRef;
  readonly onClose: () => void;
}

export function GitManagerBranchWorktreeDialog({
  branchName,
  branchRef = null,
  projectRef,
  onClose,
}: GitManagerBranchWorktreeDialogProps) {
  const effectiveName = branchRef?.name ?? branchName;
  if (effectiveName === null) return null;
  return (
    <CreateWorktreeDialog
      open
      defaultProjectRef={projectRef}
      initialBranch={effectiveName}
      initialBranchRef={branchRef}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    />
  );
}
