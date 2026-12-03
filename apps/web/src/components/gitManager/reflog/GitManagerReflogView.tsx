import type { GitManagerReflogEntry, GitManagerReflogSnapshot } from "@bibcode/contracts";
import { GitBranchPlusIcon, HistoryIcon, RefreshCwIcon, RotateCcwIcon } from "lucide-react";
import { memo } from "react";

import { Button } from "~/components/ui/button";
import { formatRelativeTimeLabel } from "~/timestampFormat";
import { GitManagerDisabledReasonButton } from "../GitManagerDisabledReasonButton";

function reflogKindLabel(kind: GitManagerReflogEntry["kind"]): string {
  switch (kind) {
    case "cherry-pick":
      return "cherry-pick";
    default:
      return kind;
  }
}

function reflogKindClass(kind: GitManagerReflogEntry["kind"]): string {
  switch (kind) {
    case "reset":
    case "revert":
      return "border-warning/40 bg-warning/15 text-foreground";
    case "merge":
    case "rebase":
    case "cherry-pick":
      return "border-primary/40 bg-primary/15 text-foreground";
    case "commit":
      return "border-success/40 bg-success/15 text-foreground";
    default:
      return "border-border bg-secondary text-secondary-foreground";
  }
}

function formatReflogTimestamp(timestampMs: number): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return "";
  return formatRelativeTimeLabel(new Date(timestampMs).toISOString());
}

export interface GitManagerReflogViewProps {
  readonly snapshot: GitManagerReflogSnapshot | null;
  readonly isPending: boolean;
  readonly error: string | null;
  readonly reflogDisabledReason: string | null;
  readonly branchCreateDisabledReason: string | null;
  readonly resetDisabledReason: string | null;
  readonly operationRunning: boolean;
  readonly onBranchHere: (sha: string) => void;
  readonly onResetHere: (entry: GitManagerReflogEntry, headSha: string | null) => void;
  readonly onRefresh: () => void;
}

export const GitManagerReflogView = memo(function GitManagerReflogView({
  snapshot,
  isPending,
  error,
  reflogDisabledReason,
  branchCreateDisabledReason,
  resetDisabledReason,
  operationRunning,
  onBranchHere,
  onResetHere,
  onRefresh,
}: GitManagerReflogViewProps) {
  const entries = snapshot?.entries ?? [];
  const headSha = snapshot?.headSha ?? null;
  const effectiveBranchDisabled = operationRunning
    ? "Wait for the current Git operation to finish."
    : branchCreateDisabledReason;
  const effectiveResetDisabled = operationRunning
    ? "Wait for the current Git operation to finish."
    : resetDisabledReason;

  return (
    <section
      aria-label="Reflog"
      className="flex min-h-0 flex-1 flex-col rounded-lg border border-border bg-card/20"
      data-text-surface="background"
    >
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-panel-separator px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <HistoryIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
          <h2 className="text-xs font-semibold text-foreground">Reflog ({entries.length})</h2>
          {isPending ? (
            <span className="text-xs text-muted-foreground">Loading reflog…</span>
          ) : null}
        </div>
        <Button
          aria-label="Refresh reflog"
          disabled={reflogDisabledReason !== null || operationRunning}
          size="xs"
          variant="outline"
          onClick={onRefresh}
        >
          <RefreshCwIcon aria-hidden="true" className="size-3.5" />
          <span>Refresh</span>
        </Button>
      </div>

      {reflogDisabledReason !== null ? (
        <div className="flex flex-1 flex-col items-center justify-center p-6 text-center">
          <p className="text-sm font-medium text-foreground">Reflog unavailable</p>
          <p className="mt-1 text-xs text-muted-foreground">{reflogDisabledReason}</p>
        </div>
      ) : error !== null && entries.length === 0 ? (
        <div
          className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center"
          role="alert"
        >
          <p className="text-sm font-medium text-foreground">Could not load reflog</p>
          <p className="text-xs text-destructive">{error}</p>
          <Button size="xs" variant="outline" onClick={onRefresh}>
            Retry
          </Button>
        </div>
      ) : entries.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center p-6 text-center">
          <p className="text-sm font-medium text-foreground">
            {isPending
              ? "Loading reflog…"
              : headSha === null
                ? "No commits yet"
                : "No reflog entries"}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {isPending
              ? "Reading recent HEAD movements for this checkout."
              : headSha === null
                ? "Create a commit first to record HEAD history."
                : "No reflog entries are recorded for this checkout yet."}
          </p>
        </div>
      ) : (
        <div
          className="flex min-h-0 flex-1 flex-col divide-y divide-border overflow-y-auto"
          data-text-surface="background"
          role="list"
        >
          {entries.map((entry) => {
            const age = formatReflogTimestamp(entry.timestamp);
            return (
              <div
                key={`${entry.selector}:${entry.sha}`}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
                data-reflog-selector={entry.selector}
                role="listitem"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono text-xs font-medium text-foreground">
                      {entry.shortSha}
                    </span>
                    <span
                      className={`rounded border px-1.5 py-0.5 text-xs font-medium ${reflogKindClass(entry.kind)}`}
                    >
                      {reflogKindLabel(entry.kind)}
                    </span>
                    <span className="font-mono text-xs text-muted-foreground">
                      {entry.selector}
                    </span>
                    {age ? (
                      <time
                        className="text-xs text-muted-foreground"
                        dateTime={new Date(entry.timestamp).toISOString()}
                      >
                        {age}
                      </time>
                    ) : null}
                    {entry.rewindsPushed === true ? (
                      <span className="rounded border border-destructive/40 bg-destructive/15 px-1.5 py-0.5 text-xs text-foreground">
                        Rewinds pushed
                      </span>
                    ) : null}
                  </div>
                  <p className="truncate text-xs text-foreground" title={entry.message}>
                    {entry.message}
                  </p>
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  <GitManagerDisabledReasonButton
                    aria-label={`Branch from ${entry.selector}`}
                    disabledReason={effectiveBranchDisabled}
                    size="xs"
                    variant="outline"
                    onClick={() => onBranchHere(entry.sha)}
                  >
                    <GitBranchPlusIcon aria-hidden="true" className="size-3.5" />
                    <span>Branch here</span>
                  </GitManagerDisabledReasonButton>
                  <GitManagerDisabledReasonButton
                    aria-label={`Reset to ${entry.selector}`}
                    disabledReason={effectiveResetDisabled}
                    size="xs"
                    variant="secondary"
                    onClick={() => onResetHere(entry, headSha)}
                  >
                    <RotateCcwIcon aria-hidden="true" className="size-3.5" />
                    <span>Reset here</span>
                  </GitManagerDisabledReasonButton>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
});
