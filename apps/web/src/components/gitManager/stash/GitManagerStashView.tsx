import type {
  EnvironmentId,
  GitManagerBlockedReason,
  GitManagerStashEntry,
  ScopedProjectRef,
} from "@bibcode/contracts";
import { memo, useId, useState, type FormEvent } from "react";

import { Input } from "~/components/ui/input";
import { GitManagerDisabledReasonButton } from "../GitManagerDisabledReasonButton";
import { GitManagerStashDiff } from "./GitManagerStashDiff";
import { GitManagerStashList } from "./GitManagerStashList";

export interface GitManagerStashCreateInput {
  readonly message: string;
  readonly includeUntracked: boolean;
  readonly keepIndex?: boolean;
}

export interface GitManagerStashViewProps {
  readonly projectRef: ScopedProjectRef;
  readonly scope: { readonly environmentId: EnvironmentId; readonly cwd: string };
  readonly isNarrow: boolean;
  readonly entries: ReadonlyArray<GitManagerStashEntry>;
  readonly stashesPending: boolean;
  readonly stashesError: string | null;
  readonly blockedReasons: ReadonlyArray<GitManagerBlockedReason>;
  readonly selectedStashSha: string | null;
  readonly selectedFilePath: string | null;
  readonly operationRunning: boolean;
  readonly stashMergeDisabledReason: string | null;
  readonly stashKeepIndexDisabledReason: string | null;
  readonly openCheckoutFileDisabledReason: string | null;
  readonly onCreateStash: (input: GitManagerStashCreateInput) => Promise<boolean>;
  readonly onApply: (sha: string) => void | Promise<void>;
  readonly onPop: (sha: string) => void | Promise<void>;
  readonly onDrop: (sha: string) => void | Promise<void>;
  readonly onSelectStash: (sha: string) => void;
  readonly onSelectFile: (path: string) => void;
  readonly onRefreshStashes: () => void;
  readonly onOpenCheckoutFile?: ((checkoutCwd: string, relativePath: string) => void) | undefined;
}

export const GitManagerStashView = memo(function GitManagerStashView({
  projectRef,
  scope,
  isNarrow,
  entries,
  stashesPending,
  stashesError,
  blockedReasons,
  selectedStashSha,
  selectedFilePath,
  operationRunning,
  stashMergeDisabledReason,
  stashKeepIndexDisabledReason,
  openCheckoutFileDisabledReason,
  onCreateStash,
  onApply,
  onPop,
  onDrop,
  onSelectStash,
  onSelectFile,
  onRefreshStashes,
  onOpenCheckoutFile,
}: GitManagerStashViewProps) {
  const stashInputId = useId();
  const stashRequirementId = useId();
  const includeUntrackedId = useId();
  const keepIndexId = useId();
  const keepIndexReasonId = useId();
  const [message, setMessage] = useState("");
  const [includeUntracked, setIncludeUntracked] = useState(true);
  const [keepIndex, setKeepIndex] = useState(false);

  const trimmedMessage = message.trim();
  const stashMessageEmpty = trimmedMessage.length === 0;
  const keepIndexSupported = stashKeepIndexDisabledReason === null;
  const keepIndexEffective = keepIndexSupported && keepIndex;
  const submitDisabledReason = operationRunning
    ? "Wait for the current Git operation to finish."
    : (stashMergeDisabledReason ?? (stashMessageEmpty ? "Enter a message to save a stash." : null));

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitDisabledReason !== null) return;
    const payload: GitManagerStashCreateInput = keepIndexEffective
      ? { message: trimmedMessage, includeUntracked, keepIndex: true }
      : { message: trimmedMessage, includeUntracked };
    const succeeded = await onCreateStash(payload);
    if (succeeded) {
      setMessage("");
    }
  };

  return (
    <section
      aria-label="Repository stash browser"
      className="flex min-h-0 flex-1 flex-col rounded-lg border border-border bg-card/20"
      data-text-surface="background"
    >
      {stashMergeDisabledReason !== null ? (
        <p className="p-3 text-xs text-muted-foreground">{stashMergeDisabledReason}</p>
      ) : (
        <>
          <form
            aria-label="Create stash"
            className="flex shrink-0 flex-col gap-2 border-b border-panel-separator px-3 py-2"
            onSubmit={(event) => void handleSubmit(event)}
          >
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <label
                className="shrink-0 text-xs font-medium text-foreground"
                htmlFor={stashInputId}
              >
                Stash message
              </label>
              <Input
                aria-describedby={stashMessageEmpty ? stashRequirementId : undefined}
                aria-label="Stash message"
                className="h-7 min-w-36 flex-1 text-xs"
                disabled={operationRunning}
                id={stashInputId}
                placeholder="Stash message…"
                required
                value={message}
                onChange={(event) => setMessage(event.target.value)}
              />
              <GitManagerDisabledReasonButton
                disabledReason={submitDisabledReason}
                enabledTitle={
                  includeUntracked ? "Stash tracked and untracked changes" : "Stash tracked changes"
                }
                size="xs"
                type="submit"
                variant="outline"
              >
                Stash changes
              </GitManagerDisabledReasonButton>
            </div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <label
                className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-foreground"
                htmlFor={includeUntrackedId}
              >
                <input
                  checked={includeUntracked}
                  className="size-3.5 accent-primary"
                  disabled={operationRunning}
                  id={includeUntrackedId}
                  type="checkbox"
                  onChange={(event) => setIncludeUntracked(event.target.checked)}
                />
                <span>Include untracked</span>
              </label>
              <div className="inline-flex flex-wrap items-center gap-1.5">
                <label
                  className={
                    keepIndexSupported
                      ? "inline-flex cursor-pointer items-center gap-1.5 text-xs text-foreground"
                      : "inline-flex cursor-not-allowed items-center gap-1.5 text-xs text-muted-foreground"
                  }
                  htmlFor={keepIndexId}
                  title={stashKeepIndexDisabledReason ?? undefined}
                >
                  <input
                    aria-describedby={keepIndexSupported ? undefined : keepIndexReasonId}
                    checked={keepIndexEffective}
                    className="size-3.5 accent-primary"
                    disabled={operationRunning || !keepIndexSupported}
                    id={keepIndexId}
                    type="checkbox"
                    onChange={(event) => setKeepIndex(event.target.checked)}
                  />
                  <span>Keep staged</span>
                </label>
                {keepIndexSupported ? null : (
                  <span className="text-xs text-muted-foreground" id={keepIndexReasonId}>
                    ({stashKeepIndexDisabledReason})
                  </span>
                )}
              </div>
            </div>
            {stashMessageEmpty ? (
              <p className="text-xs text-muted-foreground" id={stashRequirementId}>
                Enter a message to save a stash.
              </p>
            ) : null}
          </form>
          <div
            className={
              isNarrow
                ? "flex min-h-0 flex-1 flex-col"
                : "flex min-h-0 flex-1 flex-col @[640px]:grid @[640px]:grid-cols-[minmax(14rem,32%)_minmax(0,1fr)]"
            }
            data-testid="git-manager-stash-split"
          >
            <div
              className={
                isNarrow
                  ? "flex min-h-36 max-h-52 shrink-0 flex-col border-b border-panel-separator"
                  : "flex min-h-36 max-h-52 shrink-0 flex-col border-b border-panel-separator @[640px]:min-h-0 @[640px]:max-h-none @[640px]:border-r @[640px]:border-b-0"
              }
            >
              {stashesError !== null && entries.length === 0 ? (
                <p className="p-3 text-xs text-destructive">{stashesError}</p>
              ) : (
                <GitManagerStashList
                  blockedReasons={blockedReasons}
                  disabledReason={stashMergeDisabledReason}
                  entries={entries}
                  operationInFlight={operationRunning}
                  projectRef={projectRef}
                  scope={scope}
                  selectedSha={selectedStashSha}
                  onApply={onApply}
                  onDrop={onDrop}
                  onPop={onPop}
                  onSelectStash={onSelectStash}
                />
              )}
            </div>
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              <GitManagerStashDiff
                entries={entries}
                openFileDisabledReason={openCheckoutFileDisabledReason}
                projectRef={projectRef}
                scope={scope}
                selectedPath={selectedFilePath}
                selectedStashSha={selectedStashSha}
                stacked={isNarrow}
                stashesPending={stashesPending}
                onOpenCheckoutFile={onOpenCheckoutFile}
                onRefreshStashes={onRefreshStashes}
                onSelectPath={onSelectFile}
              />
            </div>
          </div>
        </>
      )}
    </section>
  );
});
