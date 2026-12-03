import type {
  EnvironmentId,
  ScopedProjectRef,
  GitManagerCheckEntry,
  GitManagerPullRequestEntry,
  GitManagerPullRequestsResult,
  GitManagerRefsSnapshot,
  SourceControlProviderInfo,
  SourceControlProviderKind,
} from "@bibcode/contracts";
import { formatChangeRequestNumber } from "@bibcode/shared/sourceControl";
import { Link } from "@tanstack/react-router";
import { capitalize } from "effect/String";
import { CheckCircle2Icon, GitPullRequestIcon, RefreshCwIcon } from "lucide-react";
import { memo, useCallback, useMemo, useState } from "react";

import { usePullRequestsStore } from "../../../pullRequestsStore";
import { gitManagerEnvironment } from "../../../state/gitManager";
import { useEnvironmentQuery } from "../../../state/query";
import { GitManagerCreatePullRequestDialog } from "./GitManagerCreatePullRequestDialog";
import {
  resolveProviderPanePresentation,
  resolveStatusChangeRequestPresentation,
} from "./GitManagerPullRequestPanel.logic";
import { GitManagerDisabledReasonButton } from "../GitManagerDisabledReasonButton";

const EMPTY_PULL_REQUESTS: ReadonlyArray<GitManagerPullRequestEntry> = Object.freeze([]);
const EMPTY_CHECKS: ReadonlyArray<GitManagerCheckEntry> = Object.freeze([]);

function safeExternalUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

interface PullRequestRowProps {
  readonly pullRequest: GitManagerPullRequestEntry;
  readonly providerKind: SourceControlProviderKind | null;
  readonly cwd: string;
  readonly projectRef?: ScopedProjectRef;
}

const PullRequestRow = memo(function PullRequestRow({
  pullRequest,
  providerKind,
  cwd,
  projectRef,
  onOpenPullRequest,
}: PullRequestRowProps & {
  readonly onOpenPullRequest?:
    | ((target: {
        readonly number: number;
        readonly provider: SourceControlProviderKind;
        readonly cwd: string;
      }) => void)
    | undefined;
}) {
  const url = safeExternalUrl(pullRequest.url);
  return (
    <li className="rounded-md border border-border p-3">
      <div className="flex min-w-0 items-start gap-2">
        <GitPullRequestIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
        <div className="min-w-0 flex-1">
          {url === null ? (
            <span className="block truncate text-sm font-medium">{pullRequest.title}</span>
          ) : (
            <a
              className="block truncate text-sm font-medium underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-ring"
              href={url}
              rel="noreferrer"
              target="_blank"
            >
              {pullRequest.title}
            </a>
          )}
          <p className="mt-1 text-xs text-muted-foreground">
            {formatChangeRequestNumber(providerKind, pullRequest.number)} · {pullRequest.headBranch}{" "}
            → {pullRequest.baseBranch} ·{` `}
            {pullRequest.state}
          </p>
          {projectRef ? (
            onOpenPullRequest ? (
              <button
                type="button"
                className="mt-1 inline-block text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                onClick={() =>
                  onOpenPullRequest({
                    number: pullRequest.number,
                    provider: providerKind ?? "unknown",
                    cwd,
                  })
                }
              >
                Open in Pull Requests
              </button>
            ) : (
              <Link
                className="mt-1 inline-block text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
                to="/project/$environmentId/$projectId/pull-requests/$number"
                params={{ ...projectRef, number: String(pullRequest.number) }}
                search={{ tab: "conversation" }}
                onClick={() => usePullRequestsStore.getState().setCheckoutCwd(projectRef, cwd)}
              >
                Open in Pull Requests
              </Link>
            )
          ) : null}
        </div>
      </div>
    </li>
  );
});

interface CheckRowProps {
  readonly check: GitManagerCheckEntry;
}

const CheckRow = memo(function CheckRow({ check }: CheckRowProps) {
  const url = check.link === null ? null : safeExternalUrl(check.link);
  const content = (
    <>
      <CheckCircle2Icon aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="min-w-0 flex-1 truncate">{check.name}</span>
      {check.workflow === null ? null : (
        <span className="truncate text-muted-foreground">{check.workflow}</span>
      )}
      <span className="font-mono text-xs">{check.state}</span>
    </>
  );
  return (
    <li className="flex min-w-0 items-center gap-2 rounded-md border border-border px-2.5 py-2 text-xs">
      {url === null ? (
        content
      ) : (
        <a
          className="flex min-w-0 flex-1 items-center gap-2 underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-ring"
          href={url}
          rel="noreferrer"
          target="_blank"
        >
          {content}
        </a>
      )}
    </li>
  );
});

export interface GitManagerPullRequestPanelProps {
  readonly projectRef?: ScopedProjectRef;
  readonly provider?: SourceControlProviderInfo | null;
  /**
   * Whether status has answered. Until it has, a missing `provider` says nothing
   * about the host, and the pane uses the neutral pre-status nouns.
   */
  readonly statusLoaded: boolean;
  readonly scope: { readonly environmentId: EnvironmentId; readonly cwd: string };
  readonly disabledReason?: string | null;
  readonly sharedRefsSnapshot?: GitManagerRefsSnapshot | null | undefined;
  readonly onRefresh: () => void;
  readonly onOpenPullRequest?:
    | ((target: {
        readonly number: number;
        readonly provider: SourceControlProviderKind;
        readonly cwd: string;
      }) => void)
    | undefined;
}

export const GitManagerPullRequestPanel = memo(function GitManagerPullRequestPanel({
  scope,
  projectRef,
  provider = null,
  statusLoaded,
  disabledReason = null,
  sharedRefsSnapshot,
  onRefresh,
  onOpenPullRequest,
}: GitManagerPullRequestPanelProps) {
  const [requested, setRequested] = useState(false);
  const queryAtom = useMemo(
    () =>
      requested && disabledReason === null
        ? gitManagerEnvironment.listPullRequests({
            environmentId: scope.environmentId,
            input: { cwd: scope.cwd },
          })
        : null,
    [disabledReason, requested, scope.cwd, scope.environmentId],
  );
  const query = useEnvironmentQuery(queryAtom);
  const refreshQuery = query.refresh;
  const result: GitManagerPullRequestsResult | null = query.data ?? null;
  const providerKind = provider?.kind ?? null;
  const changeRequest = resolveStatusChangeRequestPresentation(provider, statusLoaded);
  const presentation = resolveProviderPanePresentation({
    changeRequest,
    requested,
    pending: query.isPending,
    error: query.error,
    result,
  });
  const heading = `${capitalize(changeRequest.pluralLongName)} and checks`;
  const pullRequests = result?.pullRequests ?? EMPTY_PULL_REQUESTS;
  const checks = result?.checks ?? EMPTY_CHECKS;
  const [createDialogOpen, setCreateDialogOpen] = useState(false);

  const refresh = useCallback(() => {
    if (disabledReason !== null) return;
    onRefresh();
    if (requested) {
      refreshQuery();
    } else {
      setRequested(true);
    }
  }, [disabledReason, onRefresh, refreshQuery, requested]);
  // Opening the review surface publishes nothing; the dialog owns the action.
  const create = useCallback(() => {
    if (disabledReason !== null) return;
    setCreateDialogOpen(true);
  }, [disabledReason]);

  return (
    <section aria-label={heading} className="flex min-h-0 flex-col gap-3 p-3">
      <header className="flex items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold">{heading}</h2>
          <p className="text-xs text-muted-foreground">Provider data refreshes only on demand.</p>
        </div>
        <div className="flex gap-2">
          <GitManagerDisabledReasonButton
            aria-haspopup="dialog"
            disabledReason={disabledReason}
            size="xs"
            variant="outline"
            onClick={create}
          >
            <GitPullRequestIcon aria-hidden="true" />
            Create {changeRequest.longName}
          </GitManagerDisabledReasonButton>
          <GitManagerDisabledReasonButton
            disabled={query.isPending}
            disabledReason={disabledReason}
            size="xs"
            variant="outline"
            onClick={refresh}
          >
            <RefreshCwIcon aria-hidden="true" />
            Refresh
          </GitManagerDisabledReasonButton>
        </div>
      </header>
      <p
        aria-live="polite"
        className={
          presentation.kind === "error"
            ? "text-xs text-destructive"
            : "text-xs text-muted-foreground"
        }
        role={presentation.kind === "loading" ? "status" : undefined}
      >
        {disabledReason ?? presentation.message}
      </p>
      {requested && pullRequests.length > 0 ? (
        <div className="space-y-2">
          <h3 className="text-xs font-semibold">Current {changeRequest.longName}</h3>
          <ul className="space-y-2">
            {pullRequests.map((pullRequest) => (
              <PullRequestRow
                key={pullRequest.number}
                pullRequest={pullRequest}
                providerKind={providerKind}
                cwd={scope.cwd}
                {...(projectRef ? { projectRef } : {})}
                onOpenPullRequest={onOpenPullRequest}
              />
            ))}
          </ul>
        </div>
      ) : null}
      {requested && checks.length > 0 ? (
        <div className="space-y-2">
          <h3 className="text-xs font-semibold">Checks</h3>
          <ul className="space-y-1.5">
            {checks.map((check) => (
              <CheckRow key={`${check.workflow ?? ""}\u0000${check.name}`} check={check} />
            ))}
          </ul>
        </div>
      ) : null}
      {createDialogOpen ? (
        <GitManagerCreatePullRequestDialog
          open
          scope={scope}
          sharedRefsSnapshot={sharedRefsSnapshot}
          onOpenChange={setCreateDialogOpen}
          onSettled={refresh}
        />
      ) : null}
    </section>
  );
});
