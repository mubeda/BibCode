import { memo, useId, useState } from "react";

import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { GitManagerDisabledReasonButton } from "../GitManagerDisabledReasonButton";

// Built-in theme contrast (from themes/baseTokenValues.ts):
// Light (#ffffff on #c10007): rest 6.42:1, hover (/90) 5.85:1, active (/85) 5.56:1
// Dark (#161616 on #ff6467): rest 6.27:1, hover (/90) 5.31:1, active (/85) 4.88:1
const HIGH_CONTRAST_DESTRUCTIVE_BUTTON_CLASS =
  "border-destructive-foreground bg-destructive-foreground text-background shadow-xs [:hover,[data-pressed]]:border-destructive-foreground/90 [:hover,[data-pressed]]:bg-destructive-foreground/90 [:active,[data-pressed]]:bg-destructive-foreground/85";

interface ResetConfirmState {
  readonly bindingKey: string | null;
  readonly allowDirty: boolean;
  readonly allowPushed: boolean;
}

const EMPTY_CONFIRM_STATE: ResetConfirmState = {
  bindingKey: null,
  allowDirty: false,
  allowPushed: false,
};

interface ResetDiscoveredGuards {
  readonly bindingKey: string | null;
  readonly dirty: boolean;
  readonly pushed: boolean;
}

const EMPTY_DISCOVERED_GUARDS: ResetDiscoveredGuards = {
  bindingKey: null,
  dirty: false,
  pushed: false,
};

export type GitManagerResetMode = "hard" | "mixed" | "soft";

export interface GitManagerResetConfirmOptions {
  readonly expectedHeadSha?: string;
  readonly allowDirty?: boolean;
  readonly allowPushed?: boolean;
}

export interface GitManagerResetDialogProps {
  readonly sha: string | null;
  readonly scopeKey?: string | undefined;
  readonly sessionToken?: number | string | undefined;
  readonly expectedHeadSha?: string | null | undefined;
  readonly isDirty?: boolean | undefined;
  readonly rewindsPushed?: boolean | null | undefined;
  readonly disabledReason?: string | null | undefined;
  readonly busy?: boolean | undefined;
  readonly errorCode?: string | null | undefined;
  readonly errorMessage?: string | null | undefined;
  readonly onClose: () => void;
  readonly onConfirm: (mode: GitManagerResetMode, options: GitManagerResetConfirmOptions) => void;
}

export const GitManagerResetDialog = memo(function GitManagerResetDialog({
  sha,
  scopeKey,
  sessionToken,
  expectedHeadSha = null,
  isDirty,
  rewindsPushed,
  disabledReason = null,
  busy = false,
  errorCode = null,
  errorMessage = null,
  onClose,
  onConfirm,
}: GitManagerResetDialogProps) {
  const dirtyCheckboxId = useId();
  const pushedCheckboxId = useId();
  const isOpen = sha !== null;
  const [wasOpen, setWasOpen] = useState(isOpen);
  const [openGeneration, setOpenGeneration] = useState(0);
  const [confirmState, setConfirmState] = useState<ResetConfirmState>(EMPTY_CONFIRM_STATE);
  const [discoveredGuards, setDiscoveredGuards] =
    useState<ResetDiscoveredGuards>(EMPTY_DISCOVERED_GUARDS);

  if (isOpen !== wasOpen) {
    setWasOpen(isOpen);
    setConfirmState(EMPTY_CONFIRM_STATE);
    setDiscoveredGuards(EMPTY_DISCOVERED_GUARDS);
    if (isOpen) {
      setOpenGeneration((current) => current + 1);
    }
  }

  const bindingKey =
    sha === null
      ? null
      : `${scopeKey ?? ""}:${sessionToken ?? ""}:${openGeneration}:${sha}:${expectedHeadSha ?? ""}`;
  const dirtyConfirmed = confirmState.bindingKey === bindingKey && confirmState.allowDirty;
  const pushedConfirmed = confirmState.bindingKey === bindingKey && confirmState.allowPushed;

  const currentDiscoveredDirty =
    discoveredGuards.bindingKey === bindingKey && discoveredGuards.dirty;
  const currentDiscoveredPushed =
    discoveredGuards.bindingKey === bindingKey && discoveredGuards.pushed;
  const discoveredDirty = currentDiscoveredDirty || errorCode === "dirty-worktree-reset-blocked";
  const discoveredPushed = currentDiscoveredPushed || errorCode === "pushed-history-reset-blocked";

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

  const headMoved = errorCode === "head-moved";
  const dirtyGuardRequired = isDirty === true || discoveredDirty;
  const pushedGuardRequired = rewindsPushed === true || discoveredPushed;
  const upstreamUnknownCaution = !pushedGuardRequired && rewindsPushed === null;

  const actionDisabledReason =
    disabledReason ??
    (busy
      ? "Resetting…"
      : headMoved
        ? "HEAD moved before reset started. Close this dialog, refresh, and try again."
        : dirtyGuardRequired && !dirtyConfirmed
          ? "Confirm handling uncommitted changes before resetting."
          : pushedGuardRequired && !pushedConfirmed
            ? "Confirm rewinding pushed history before resetting."
            : null);

  const handleClose = () => {
    setConfirmState(EMPTY_CONFIRM_STATE);
    setDiscoveredGuards(EMPTY_DISCOVERED_GUARDS);
    onClose();
  };

  const buildOptions = (): GitManagerResetConfirmOptions => {
    const options: {
      expectedHeadSha?: string;
      allowDirty: boolean;
      allowPushed: boolean;
    } = {
      allowDirty: dirtyGuardRequired ? dirtyConfirmed : false,
      allowPushed: pushedGuardRequired ? pushedConfirmed : false,
    };
    if (expectedHeadSha !== null) {
      options.expectedHeadSha = expectedHeadSha;
    }
    return options;
  };

  const resetSoft = () => onConfirm("soft", buildOptions());
  const resetMixed = () => onConfirm("mixed", buildOptions());
  const resetHard = () => onConfirm("hard", buildOptions());

  const resolvedErrorText =
    errorCode === "head-moved"
      ? (errorMessage ??
        "HEAD moved before reset started. Close this dialog, refresh, and review the updated history.")
      : errorCode === "dirty-worktree-reset-blocked"
        ? (errorMessage ??
          "Working tree has uncommitted changes. Check the confirmation box below to reset anyway.")
        : errorCode === "pushed-history-reset-blocked"
          ? (errorMessage ??
            "Resetting to this commit rewinds history already pushed to upstream. Check the confirmation box below to continue.")
          : errorMessage;

  return (
    <Dialog open={isOpen} onOpenChange={(open) => (open || busy ? undefined : handleClose())}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>Reset to {sha?.slice(0, 7)}?</DialogTitle>
          <DialogDescription>
            Move the current branch to this commit. Choose whether to keep or discard later changes.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3 px-6 pb-4 text-xs text-muted-foreground">
          {resolvedErrorText === null ? null : (
            <div
              className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive-foreground"
              role="alert"
            >
              {resolvedErrorText}
            </div>
          )}

          {dirtyGuardRequired ? (
            <div className="space-y-1.5 rounded-md border border-warning/40 bg-warning/15 px-3 py-2 text-xs text-foreground">
              <p className="font-medium">Uncommitted changes in working tree</p>
              <p className="text-muted-foreground">
                This checkout has uncommitted changes. Hard reset permanently discards them.
              </p>
              <label
                className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-foreground"
                htmlFor={dirtyCheckboxId}
              >
                <input
                  checked={dirtyConfirmed}
                  className="size-3.5 accent-primary"
                  disabled={busy || headMoved}
                  id={dirtyCheckboxId}
                  type="checkbox"
                  onChange={(event) =>
                    setConfirmState({
                      bindingKey,
                      allowDirty: event.target.checked,
                      allowPushed: pushedConfirmed,
                    })
                  }
                />
                <span>Allow reset with uncommitted changes</span>
              </label>
            </div>
          ) : null}

          {pushedGuardRequired ? (
            <div className="space-y-1.5 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-foreground">
              <p className="font-medium">Rewinds already-pushed history</p>
              <p className="text-muted-foreground">
                This commit is behind commits already pushed to the upstream branch. Updating the
                remote later requires a force push.
              </p>
              <label
                className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-foreground"
                htmlFor={pushedCheckboxId}
              >
                <input
                  checked={pushedConfirmed}
                  className="size-3.5 accent-primary"
                  disabled={busy || headMoved}
                  id={pushedCheckboxId}
                  type="checkbox"
                  onChange={(event) =>
                    setConfirmState({
                      bindingKey,
                      allowDirty: dirtyConfirmed,
                      allowPushed: event.target.checked,
                    })
                  }
                />
                <span>Confirm rewinding pushed history</span>
              </label>
            </div>
          ) : null}

          {upstreamUnknownCaution ? (
            <div className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-foreground">
              Upstream tracking status is unknown (no upstream branch configured or detached HEAD).
              Verify this commit is not shared before resetting.
            </div>
          ) : null}

          <div className="space-y-1.5 text-sm">
            <p>
              <strong className="text-foreground">Keep all changes</strong> leaves later changes
              staged.
            </p>
            {disabledReason === null ? null : <p>{disabledReason}</p>}
            <p>
              <strong className="text-foreground">Keep changes unstaged</strong> preserves the files
              but clears their staging state.
            </p>
            <p>
              <strong className="text-foreground">Discard changes and reset</strong> permanently
              removes later commits and local file changes.
            </p>
          </div>
        </div>
        <DialogFooter className="flex-wrap">
          <Button disabled={busy} variant="outline" onClick={handleClose}>
            Cancel
          </Button>
          <GitManagerDisabledReasonButton
            disabledReason={actionDisabledReason}
            variant="outline"
            onClick={resetSoft}
          >
            Keep All Changes
          </GitManagerDisabledReasonButton>
          <GitManagerDisabledReasonButton
            disabledReason={actionDisabledReason}
            variant="outline"
            onClick={resetMixed}
          >
            Keep Changes Unstaged
          </GitManagerDisabledReasonButton>
          <GitManagerDisabledReasonButton
            className={HIGH_CONTRAST_DESTRUCTIVE_BUTTON_CLASS}
            disabledReason={actionDisabledReason}
            variant="destructive"
            onClick={resetHard}
          >
            Discard Changes and Reset
          </GitManagerDisabledReasonButton>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
});
