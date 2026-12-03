import type { GitManagerBlockedReason } from "@bibcode/contracts";
import {
  CloudDownloadIcon,
  CloudUploadIcon,
  GitPullRequestArrowIcon,
  LoaderCircleIcon,
} from "lucide-react";
import { memo, useCallback, useId, useState } from "react";

import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";

import type { SyncState, SyncStateKind } from "./syncButton.logic";

export type SyncOperationKind = Exclude<
  SyncStateKind,
  "running" | "no-remote" | "detached" | "unavailable"
>;

/** Options confirmed in the push dialog; fetch and pull carry the defaults. */
export interface SyncOperationOptions {
  readonly pushTags: boolean;
}

export const DEFAULT_SYNC_OPERATION_OPTIONS: SyncOperationOptions = Object.freeze({
  pushTags: false,
});

type PushOperationKind = Extract<SyncOperationKind, "push" | "publish-branch" | "force-push">;

function isPushOperation(kind: SyncOperationKind): kind is PushOperationKind {
  return kind === "push" || kind === "publish-branch" || kind === "force-push";
}

function pushDialogCopy(
  kind: PushOperationKind,
  branch: string,
  remote: string,
): { readonly title: string; readonly description: string; readonly confirm: string } {
  switch (kind) {
    case "push":
      return {
        title: `Push ${branch} to ${remote}?`,
        description: `Uploads the local commits on ${branch} to ${remote}/${branch}.`,
        confirm: "Push",
      };
    case "publish-branch":
      return {
        title: `Publish ${branch} to ${remote}?`,
        description: `Creates ${remote}/${branch} and sets it as the upstream of ${branch}.`,
        confirm: "Publish branch",
      };
    case "force-push":
      return {
        title: `Force Push ${branch}?`,
        description: `This rewrites ${remote}/${branch} using --force-with-lease. Remote commits that are not present locally will be replaced, and the push stops if the remote changed since the last fetch.`,
        confirm: "Force push with lease",
      };
  }
}

export interface GitManagerSyncButtonProps {
  readonly state: SyncState;
  readonly currentBranchName: string | null;
  readonly remote: string;
  readonly blockedReason: GitManagerBlockedReason | null;
  readonly disabledReason: string | null;
  readonly onOperation: (kind: SyncOperationKind, options: SyncOperationOptions) => void;
}

function SyncIcon({
  kind,
  running,
  className,
}: {
  readonly kind: SyncOperationKind;
  readonly running: boolean;
  readonly className?: string | undefined;
}) {
  const iconClass =
    className === undefined ? "size-3.5 shrink-0" : `size-3.5 shrink-0 ${className}`;
  if (running) {
    return <LoaderCircleIcon aria-hidden="true" className={`${iconClass} animate-spin`} />;
  }
  if (isPushOperation(kind)) {
    return <CloudUploadIcon aria-hidden="true" className={iconClass} />;
  }
  if (kind === "pull") {
    return <GitPullRequestArrowIcon aria-hidden="true" className={iconClass} />;
  }
  return <CloudDownloadIcon aria-hidden="true" className={iconClass} />;
}

export const GitManagerSyncButton = memo(function GitManagerSyncButton({
  state,
  currentBranchName,
  remote,
  blockedReason,
  disabledReason: capabilityDisabledReason,
  onOperation,
}: GitManagerSyncButtonProps) {
  const [pendingPush, setPendingPush] = useState<PushOperationKind | null>(null);
  const [pushTags, setPushTags] = useState(false);
  const [activeOperation, setActiveOperation] = useState<SyncOperationKind | null>(null);
  const unavailableId = useId();
  const fetchId = useId();
  const pullId = useId();
  const pushId = useId();

  const sharedDisabledReason =
    capabilityDisabledReason ??
    blockedReason?.message ??
    (state.kind === "unavailable" || state.kind === "running" || state.kind === "no-remote"
      ? state.disabledReason
      : null);

  const fetchKind: SyncOperationKind = state.kind === "fetch-unborn" ? "fetch-unborn" : "fetch";
  const fetchDisabledReason = sharedDisabledReason;

  const pullDisabledReason =
    sharedDisabledReason ??
    (state.kind === "detached"
      ? state.disabledReason
      : state.kind === "fetch-unborn"
        ? `Create an initial commit before pulling from ${remote}.`
        : state.kind === "publish-branch"
          ? `Publish this branch before pulling from ${remote}.`
          : null);

  const pushKind: PushOperationKind =
    state.kind === "publish-branch"
      ? "publish-branch"
      : state.kind === "force-push"
        ? "force-push"
        : "push";
  const pushDisabledReason =
    sharedDisabledReason ??
    (state.kind === "detached"
      ? state.disabledReason
      : state.kind === "fetch-unborn"
        ? `Create an initial commit before pushing to ${remote}.`
        : null);

  const triggerFetch = useCallback(() => {
    if (fetchDisabledReason !== null) return;
    setActiveOperation(fetchKind);
    onOperation(fetchKind, DEFAULT_SYNC_OPERATION_OPTIONS);
  }, [fetchDisabledReason, fetchKind, onOperation]);

  const triggerPull = useCallback(() => {
    if (pullDisabledReason !== null) return;
    setActiveOperation("pull");
    onOperation("pull", DEFAULT_SYNC_OPERATION_OPTIONS);
  }, [onOperation, pullDisabledReason]);

  const triggerPush = useCallback(() => {
    if (pushDisabledReason !== null) return;
    // Every push kind confirms in one dialog so the tags choice is always
    // offered; force push keeps its destructive wording there.
    setPendingPush(pushKind);
  }, [pushDisabledReason, pushKind]);

  const closePushDialog = useCallback((open: boolean) => {
    if (!open) setPendingPush(null);
  }, []);
  const confirm = useCallback(() => {
    if (pendingPush === null) return;
    setPendingPush(null);
    setActiveOperation(pendingPush);
    onOperation(pendingPush, { pushTags });
  }, [onOperation, pendingPush, pushTags]);

  const pushCopy =
    pendingPush === null
      ? null
      : pushDialogCopy(pendingPush, currentBranchName ?? "the current branch", remote);
  const runningOp = state.kind === "running" ? (activeOperation ?? "fetch") : null;

  if (state.kind === "unavailable") {
    const unavailableReason =
      capabilityDisabledReason ?? blockedReason?.message ?? state.disabledReason;
    return (
      <>
        <button
          aria-describedby={unavailableReason ? unavailableId : undefined}
          className="inline-flex min-w-0 items-center gap-1.5 rounded-md border border-border/70 px-2 py-1 text-xs font-medium outline-none hover:bg-accent focus-visible:ring-2 disabled:opacity-60"
          disabled
          title={unavailableReason ?? undefined}
          type="button"
        >
          <CloudDownloadIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span>{state.label}</span>
        </button>
        {unavailableReason ? (
          <span className="sr-only" id={unavailableId}>
            {unavailableReason}
          </span>
        ) : null}
      </>
    );
  }

  const pushLabel =
    pushKind === "publish-branch" ? "Publish" : pushKind === "force-push" ? "Force push" : "Push";
  const pushSrSuffix = pushKind === "publish-branch" ? ` branch to ${remote}` : ` ${remote}`;

  return (
    <>
      <div
        aria-label="Remote sync"
        className="inline-flex shrink-0 items-center gap-1"
        role="group"
      >
        <button
          aria-describedby={fetchDisabledReason ? fetchId : undefined}
          className="inline-flex items-center gap-1.5 rounded-md border border-border/70 px-2 py-1 text-xs font-medium outline-none hover:bg-accent focus-visible:ring-2 disabled:opacity-60"
          disabled={fetchDisabledReason !== null}
          title={fetchDisabledReason ?? `Fetch ${remote}`}
          type="button"
          onClick={triggerFetch}
        >
          <SyncIcon
            kind={fetchKind}
            running={runningOp === "fetch" || runningOp === "fetch-unborn"}
          />
          <span>Fetch</span>
          <span className="sr-only"> {remote}</span>
        </button>
        {fetchDisabledReason ? (
          <span className="sr-only" id={fetchId}>
            {fetchDisabledReason}
          </span>
        ) : null}

        <button
          aria-describedby={pullDisabledReason ? pullId : undefined}
          className="inline-flex items-center gap-1.5 rounded-md border border-border/70 px-2 py-1 text-xs font-medium outline-none hover:bg-accent focus-visible:ring-2 disabled:opacity-60"
          disabled={pullDisabledReason !== null}
          title={pullDisabledReason ?? `Pull ${remote}`}
          type="button"
          onClick={triggerPull}
        >
          <SyncIcon kind="pull" running={runningOp === "pull"} />
          <span>Pull</span>
          <span className="sr-only"> {remote}</span>
          {state.behind > 0 ? (
            <span
              aria-label={`${state.behind} behind`}
              className="rounded bg-muted px-1 font-mono text-xs"
            >
              ↓{state.behind}
            </span>
          ) : null}
        </button>
        {pullDisabledReason ? (
          <span className="sr-only" id={pullId}>
            {pullDisabledReason}
          </span>
        ) : null}

        <button
          aria-describedby={pushDisabledReason ? pushId : undefined}
          className={
            pushKind === "force-push" && pushDisabledReason === null
              ? "inline-flex items-center gap-1.5 rounded-md border border-destructive/40 bg-destructive/5 px-2 py-1 text-xs font-medium text-foreground outline-none hover:bg-destructive/10 focus-visible:ring-2 disabled:opacity-60"
              : "inline-flex items-center gap-1.5 rounded-md border border-border/70 px-2 py-1 text-xs font-medium outline-none hover:bg-accent focus-visible:ring-2 disabled:opacity-60"
          }
          disabled={pushDisabledReason !== null}
          title={
            pushDisabledReason ??
            (pushKind === "force-push"
              ? `Force push ${remote} with lease`
              : `${pushLabel}${pushSrSuffix}`)
          }
          type="button"
          onClick={triggerPush}
        >
          <SyncIcon
            className={
              pushKind === "force-push" && pushDisabledReason === null
                ? "text-destructive"
                : undefined
            }
            kind={pushKind}
            running={
              runningOp === "push" || runningOp === "publish-branch" || runningOp === "force-push"
            }
          />
          <span className="truncate">{pushLabel}</span>
          <span className="sr-only">{pushSrSuffix}</span>
          {state.ahead > 0 ? (
            <span
              aria-label={`${state.ahead} ahead`}
              className="rounded bg-muted px-1 font-mono text-xs text-foreground"
            >
              ↑{state.ahead}
            </span>
          ) : null}
        </button>
        {pushDisabledReason ? (
          <span className="sr-only" id={pushId}>
            {pushDisabledReason}
          </span>
        ) : null}
      </div>

      <Dialog open={pendingPush !== null} onOpenChange={closePushDialog}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{pushCopy?.title}</DialogTitle>
            <DialogDescription>{pushCopy?.description}</DialogDescription>
          </DialogHeader>
          <div className="px-6 pb-4">
            <label className="flex items-start gap-2 text-xs">
              <Checkbox
                aria-label="Also push tags"
                checked={pushTags}
                className="mt-0.5"
                onCheckedChange={(checked) => setPushTags(checked === true)}
              />
              <span>
                <span className="font-medium">Also push tags</span>
                <span className="block text-muted-foreground">
                  Every local tag goes with the branch in one atomic push. A tag the remote rejects
                  cancels the whole push.
                </span>
              </span>
            </label>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPendingPush(null)}>
              Cancel
            </Button>
            <Button
              variant={pendingPush === "force-push" ? "destructive" : "default"}
              onClick={confirm}
            >
              {pushCopy?.confirm}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
});
