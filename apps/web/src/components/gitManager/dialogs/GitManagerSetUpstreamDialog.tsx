import type { GitManagerRefEntry } from "@bibcode/contracts";
import { type ReactNode, useMemo, useState } from "react";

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
import { Input } from "~/components/ui/input";
import { GUARD_PUBLISH_BRANCH, GUARD_PUSH, GUARD_SET_UPSTREAM } from "../gitManagerGuardOperations";
import { GitManagerDisabledReasonButton } from "../GitManagerDisabledReasonButton";

const ACCESSIBLE_PRIMARY_BUTTON_CLASS =
  "border-foreground bg-foreground text-background [:hover,[data-pressed]]:bg-foreground/90 [:hover,[data-pressed]]:text-background [:active,[data-pressed]]:bg-foreground/80 [&_svg:not([class*='text-'])]:text-background";

export interface GitManagerSetUpstreamDialogProps {
  readonly open: boolean;
  readonly branch: GitManagerRefEntry | null;
  readonly remoteBranches: ReadonlyArray<GitManagerRefEntry>;
  readonly remotes: ReadonlyArray<string>;
  readonly busy: boolean;
  readonly errorMessage: string | null;
  readonly setUpstreamDisabledReason: string | null;
  readonly branchSyncDisabledReason: string | null;
  readonly signInPrompt?: ReactNode;
  readonly onClose: () => void;
  readonly onLinkRemote: (branchName: string, upstreamRef: string) => Promise<void>;
  readonly onPublishBranch: (input: {
    readonly remote: string;
    readonly localBranch: string;
    readonly remoteBranch: string;
    readonly pushTags: boolean;
  }) => Promise<void>;
}

function defaultUpstreamSelection(
  branch: GitManagerRefEntry | null,
  remoteBranches: ReadonlyArray<GitManagerRefEntry>,
  remotes: ReadonlyArray<string>,
): string {
  if (!branch) return remoteBranches[0]?.name ?? "";
  if (branch.upstream && remoteBranches.some((ref) => ref.name === branch.upstream)) {
    return branch.upstream;
  }
  const preferredRemote = remotes[0] ?? "origin";
  const matchingName = `${preferredRemote}/${branch.name}`;
  if (remoteBranches.some((ref) => ref.name === matchingName)) {
    return matchingName;
  }
  return remoteBranches[0]?.name ?? "";
}

export function GitManagerSetUpstreamDialog({
  open,
  branch,
  remoteBranches,
  remotes,
  busy,
  errorMessage,
  setUpstreamDisabledReason,
  branchSyncDisabledReason,
  signInPrompt,
  onClose,
  onLinkRemote,
  onPublishBranch,
}: GitManagerSetUpstreamDialogProps) {
  const defaultUpstream = useMemo(
    () => defaultUpstreamSelection(branch, remoteBranches, remotes),
    [branch, remoteBranches, remotes],
  );
  const branchKey = branch === null ? null : (branch.fullName ?? `refs/heads/${branch.name}`);
  const sessionKey = open && branchKey !== null ? branchKey : null;
  const [activeSessionKey, setActiveSessionKey] = useState<string | null>(sessionKey);
  const [mode, setMode] = useState<"link" | "publish">("link");
  const [selectedUpstream, setSelectedUpstream] = useState(defaultUpstream);
  const [selectedRemote, setSelectedRemote] = useState(remotes[0] ?? "");
  const [remoteBranchName, setRemoteBranchName] = useState(branch?.name ?? "");
  const [confirmedDestination, setConfirmedDestination] = useState<string | null>(null);
  const [pushTags, setPushTags] = useState(false);

  if (sessionKey !== activeSessionKey) {
    setActiveSessionKey(sessionKey);
    if (sessionKey !== null && branch !== null) {
      setMode("link");
      setSelectedUpstream(defaultUpstream);
      setSelectedRemote(remotes[0] ?? "");
      setRemoteBranchName(branch.name);
      setConfirmedDestination(null);
      setPushTags(false);
    }
  }

  const effectiveSelectedUpstream = remoteBranches.some((ref) => ref.name === selectedUpstream)
    ? selectedUpstream
    : defaultUpstream;
  const effectiveSelectedRemote = remotes.includes(selectedRemote)
    ? selectedRemote
    : (remotes[0] ?? "");
  const effectiveOpen = open && branch !== null;
  const serverSetUpstreamGuard =
    branch?.blocked.find((entry) => entry.operation === GUARD_SET_UPSTREAM)?.message ?? null;
  const serverPublishGuard =
    branch?.blocked.find(
      (entry) =>
        entry.operation === GUARD_PUBLISH_BRANCH ||
        (entry.operation === GUARD_PUSH && entry.code !== "no-upstream"),
    )?.message ?? null;
  const effectiveSetUpstreamReason = serverSetUpstreamGuard ?? setUpstreamDisabledReason;
  const effectivePublishSyncReason = serverPublishGuard ?? branchSyncDisabledReason;
  const linkDisabledReason =
    effectiveSetUpstreamReason ??
    (remoteBranches.length === 0
      ? "No fetched remote-tracking branches are available to link."
      : null);
  const publishDisabledReason =
    effectivePublishSyncReason ??
    (remotes.length === 0 ? "Add a Git remote before publishing." : null);
  const currentPublishDestination = `${effectiveSelectedRemote}:${remoteBranchName.trim()}`;
  const publishConfirmed = confirmedDestination === currentPublishDestination;

  const handleLinkSubmit = async () => {
    if (!branch || !effectiveSelectedUpstream || busy || linkDisabledReason !== null) return;
    await onLinkRemote(branch.name, effectiveSelectedUpstream);
  };

  const handlePublishSubmit = async () => {
    const trimmedRemoteBranch = remoteBranchName.trim();
    if (
      !branch ||
      !effectiveSelectedRemote ||
      !trimmedRemoteBranch ||
      !publishConfirmed ||
      busy ||
      publishDisabledReason !== null
    ) {
      return;
    }
    await onPublishBranch({
      remote: effectiveSelectedRemote,
      localBranch: branch.name,
      remoteBranch: trimmedRemoteBranch,
      pushTags,
    });
  };

  return (
    <Dialog
      open={effectiveOpen}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !busy) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle className="text-base font-medium">
            Set upstream for {branch?.name ?? ""}
          </DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">
            Link an existing remote-tracking branch locally without touching the network, or
            explicitly confirm publishing this branch to a remote.
          </DialogDescription>
        </DialogHeader>

        <div className="mt-3 flex gap-1.5">
          <Button
            aria-pressed={mode === "link"}
            className={mode === "link" ? ACCESSIBLE_PRIMARY_BUTTON_CLASS : undefined}
            size="sm"
            type="button"
            variant={mode === "link" ? "secondary" : "outline"}
            onClick={() => {
              setMode("link");
              setConfirmedDestination(null);
              setPushTags(false);
            }}
          >
            Link existing remote
          </Button>
          <Button
            aria-pressed={mode === "publish"}
            className={mode === "publish" ? ACCESSIBLE_PRIMARY_BUTTON_CLASS : undefined}
            size="sm"
            type="button"
            variant={mode === "publish" ? "secondary" : "outline"}
            onClick={() => {
              setMode("publish");
              setPushTags(false);
            }}
          >
            Publish to remote
          </Button>
        </div>

        {mode === "link" ? (
          <div className="mt-3 grid gap-2.5">
            {effectiveSetUpstreamReason !== null ? (
              <p className="rounded-md border border-border bg-muted/40 px-2.5 py-2 text-xs text-foreground">
                {effectiveSetUpstreamReason}
              </p>
            ) : null}
            <label className="grid gap-1">
              <span className="text-xs font-medium text-foreground">Remote-tracking branch</span>
              <select
                aria-label="Remote-tracking branch"
                className="h-8 rounded-md border border-input bg-background px-2.5 text-xs text-foreground"
                disabled={
                  busy || remoteBranches.length === 0 || effectiveSetUpstreamReason !== null
                }
                value={effectiveSelectedUpstream}
                onChange={(event) => setSelectedUpstream(event.target.value)}
              >
                {remoteBranches.length === 0 ? (
                  <option value="">No remote-tracking branches available</option>
                ) : (
                  remoteBranches.map((ref) => (
                    <option key={ref.name} value={ref.name}>
                      {ref.name}
                    </option>
                  ))
                )}
              </select>
            </label>
          </div>
        ) : (
          <div className="mt-3 grid gap-2.5">
            {publishDisabledReason !== null ? (
              <p className="rounded-md border border-border bg-muted/40 px-2.5 py-2 text-xs text-foreground">
                {publishDisabledReason}
              </p>
            ) : null}
            <label className="grid gap-1">
              <span className="text-xs font-medium text-foreground">Remote</span>
              <select
                aria-label="Remote"
                className="h-8 rounded-md border border-input bg-background px-2.5 text-xs text-foreground"
                disabled={busy || remotes.length === 0 || publishDisabledReason !== null}
                value={effectiveSelectedRemote}
                onChange={(event) => {
                  setSelectedRemote(event.target.value);
                  setConfirmedDestination(null);
                }}
              >
                {remotes.length === 0 ? (
                  <option value="">No remotes configured</option>
                ) : (
                  remotes.map((remote) => (
                    <option key={remote} value={remote}>
                      {remote}
                    </option>
                  ))
                )}
              </select>
            </label>
            <label className="grid gap-1">
              <span className="text-xs font-medium text-foreground">Remote branch name</span>
              <Input
                disabled={busy || publishDisabledReason !== null}
                value={remoteBranchName}
                onChange={(event) => {
                  setRemoteBranchName(event.target.value);
                  setConfirmedDestination(null);
                }}
              />
            </label>
            <label className="flex items-start gap-2 rounded-md border border-border bg-muted/30 px-2.5 py-2 text-xs text-foreground">
              <Checkbox
                aria-label="Also push tags"
                checked={pushTags}
                className="mt-0.5"
                disabled={busy || publishDisabledReason !== null}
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
            <label className="flex items-start gap-2 rounded-md border border-border bg-muted/30 px-2.5 py-2 text-xs text-foreground">
              <Checkbox
                checked={publishConfirmed}
                data-publish-confirm="true"
                disabled={busy || publishDisabledReason !== null}
                onCheckedChange={(checked) =>
                  setConfirmedDestination(checked === true ? currentPublishDestination : null)
                }
              />
              <span>
                Confirm network push to {effectiveSelectedRemote || "remote"}/
                {remoteBranchName.trim() || branch?.name || "branch"} and set it as upstream.
              </span>
            </label>
          </div>
        )}

        {signInPrompt ? <div className="mt-3">{signInPrompt}</div> : null}

        {errorMessage !== null ? (
          <p
            className="mt-3 rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-xs text-foreground"
            role="alert"
          >
            {errorMessage}
          </p>
        ) : null}

        <DialogFooter className="mt-4">
          <Button disabled={busy} size="sm" type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          {mode === "link" ? (
            <GitManagerDisabledReasonButton
              className={ACCESSIBLE_PRIMARY_BUTTON_CLASS}
              disabled={busy || linkDisabledReason !== null || !effectiveSelectedUpstream}
              disabledReason={linkDisabledReason}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => void handleLinkSubmit()}
            >
              {busy ? "Setting upstream..." : "Set upstream"}
            </GitManagerDisabledReasonButton>
          ) : (
            <GitManagerDisabledReasonButton
              className={ACCESSIBLE_PRIMARY_BUTTON_CLASS}
              disabled={
                busy ||
                publishDisabledReason !== null ||
                !effectiveSelectedRemote ||
                !remoteBranchName.trim() ||
                !publishConfirmed
              }
              disabledReason={
                publishDisabledReason ??
                (!publishConfirmed
                  ? "Confirm the network push checkbox above before publishing."
                  : null)
              }
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => void handlePublishSubmit()}
            >
              {busy ? "Publishing..." : "Confirm and publish"}
            </GitManagerDisabledReasonButton>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
