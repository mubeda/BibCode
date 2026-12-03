import type {
  GitManagerChangedFile,
  GitManagerCommitEntry,
  ScopedProjectRef,
} from "@bibcode/contracts";
import { LegendList } from "@legendapp/list/react";
import { FileDiff } from "@pierre/diffs/react";
import { ArrowLeftIcon, GitCompareArrowsIcon, RefreshCwIcon } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { useTheme } from "../../../hooks/useTheme";
import { getRenderablePatch, resolveDiffThemeName } from "../../../lib/diffRendering";
import { gitManagerEnvironment } from "../../../state/gitManager";
import { useEnvironmentQuery } from "../../../state/query";
import { DiffWorkerPoolProvider } from "../../DiffWorkerPoolProvider";
import { GitManagerDiffToolbar, useGitManagerDiffPreferences } from "../diff/GitManagerDiffToolbar";
import { classifyDiffPayload } from "./diffLadder";

export interface GitManagerBranchCompareViewProps {
  readonly scope: {
    readonly environmentId: ScopedProjectRef["environmentId"];
    readonly cwd: string;
  };
  readonly projectRef: ScopedProjectRef;
  readonly baseBranch: string | null;
  readonly baseBranchRef?: string | null | undefined;
  readonly targetBranch: string;
  readonly targetBranchRef?: string | undefined;
  readonly branchCompareDisabledReason: string | null;
  readonly refreshEpoch?: number | undefined;
  readonly openFileDisabledReason?: string | null | undefined;
  readonly onClose: () => void;
  readonly onOpenCheckoutFile?: ((cwd: string, path: string) => void) | undefined;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  if (bytes >= 1_000) return `${(bytes / 1_000).toFixed(1)} KB`;
  return `${bytes} B`;
}

function statusBadge(status: GitManagerChangedFile["status"]): string {
  switch (status) {
    case "added":
      return "A";
    case "deleted":
      return "D";
    case "renamed":
      return "R";
    case "copied":
      return "C";
    case "untracked":
      return "U";
    case "unmerged":
      return "!";
    case "modified":
      return "M";
  }
}

export const GitManagerBranchCompareView = memo(function GitManagerBranchCompareView({
  scope,
  projectRef,
  baseBranch,
  baseBranchRef,
  targetBranch,
  targetBranchRef,
  branchCompareDisabledReason,
  refreshEpoch,
  openFileDisabledReason = null,
  onClose,
  onOpenCheckoutFile,
}: GitManagerBranchCompareViewProps) {
  const { resolvedTheme } = useTheme();
  const { diffStyle, diffWrap, setDiffStyle, setDiffWrap } =
    useGitManagerDiffPreferences(projectRef);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [largeDiffOverrideKey, setLargeDiffOverrideKey] = useState<string | null>(null);

  const effectiveBaseRef = baseBranchRef ?? baseBranch;
  const effectiveTargetRef = targetBranchRef ?? targetBranch;
  const canQueryCompare =
    branchCompareDisabledReason === null &&
    effectiveBaseRef !== null &&
    effectiveTargetRef.trim().length > 0;

  const compareAtom = useMemo(
    () =>
      !canQueryCompare || effectiveBaseRef === null
        ? null
        : gitManagerEnvironment.compareBranch({
            environmentId: scope.environmentId,
            input: {
              cwd: scope.cwd,
              baseBranch: effectiveBaseRef,
              targetBranch: effectiveTargetRef,
              commitLimit: 200,
            },
          }),
    [canQueryCompare, effectiveBaseRef, effectiveTargetRef, scope.cwd, scope.environmentId],
  );
  const compareQuery = useEnvironmentQuery(compareAtom);
  const compareResult = compareQuery.data;

  const files = useMemo(
    () => (compareResult?.status === "ok" ? compareResult.files : []),
    [compareResult],
  );
  const effectiveSelectedFile = useMemo(() => {
    if (selectedPath !== null) {
      const match = files.find((file) => file.path === selectedPath);
      if (match) return match;
    }
    return files[0] ?? null;
  }, [files, selectedPath]);
  const effectiveSelectedPath = effectiveSelectedFile?.path ?? null;
  const diffBaseRef =
    compareResult?.status === "ok" ? (compareResult.baseTipSha ?? effectiveBaseRef) : null;
  const diffHeadRef =
    compareResult?.status === "ok" ? (compareResult.headTipSha ?? effectiveTargetRef) : null;
  const largeDiffScopeKey =
    effectiveSelectedFile === null || diffBaseRef === null || diffHeadRef === null
      ? null
      : `${diffBaseRef}\u0000${diffHeadRef}\u0000${effectiveSelectedFile.path}`;
  const largeDiffAllowed = largeDiffScopeKey !== null && largeDiffOverrideKey === largeDiffScopeKey;

  const diffAtom = useMemo(
    () =>
      !canQueryCompare ||
      diffBaseRef === null ||
      diffHeadRef === null ||
      effectiveSelectedFile === null
        ? null
        : gitManagerEnvironment.getDiff({
            environmentId: scope.environmentId,
            input: {
              cwd: scope.cwd,
              source: {
                _tag: "range",
                baseRef: diffBaseRef,
                headRef: diffHeadRef,
                path: effectiveSelectedFile.path,
                ...(effectiveSelectedFile.oldPath
                  ? { oldPath: effectiveSelectedFile.oldPath }
                  : {}),
              },
              ...(largeDiffAllowed ? { allowLargeText: true } : {}),
            },
          }),
    [
      canQueryCompare,
      diffBaseRef,
      diffHeadRef,
      effectiveSelectedFile,
      largeDiffAllowed,
      scope.cwd,
      scope.environmentId,
    ],
  );
  const diffQuery = useEnvironmentQuery(diffAtom);
  const revalidateCompare = compareQuery.revalidate;
  const revalidateDiff = diffQuery.revalidate;
  const refreshCompare = compareQuery.refresh;
  const refreshDiff = diffQuery.refresh;
  const previousRefreshEpochRef = useRef(refreshEpoch);
  useEffect(() => {
    if (refreshEpoch === undefined) return;
    if (previousRefreshEpochRef.current === refreshEpoch) return;
    previousRefreshEpochRef.current = refreshEpoch;
    revalidateCompare();
    revalidateDiff();
  }, [refreshEpoch, revalidateCompare, revalidateDiff]);
  const handleManualRefresh = useCallback(() => {
    refreshCompare();
    refreshDiff();
  }, [refreshCompare, refreshDiff]);

  const diff = diffQuery.data;
  const diffTag = diff?._tag ?? null;
  const diffByteLength = diff?.byteLength ?? 0;
  const diffLongestLineLength = diff?.longestLineLength ?? 0;
  const diffPatch = diff?._tag === "patch" ? diff.patch : null;

  const diffClassification = useMemo(() => {
    if (diff === null) return null;
    if (diffTag === "unrenderable") return "unrenderable" as const;
    if (diffTag === "large-text") return "large-text" as const;
    return classifyDiffPayload({
      byteLength: diffByteLength,
      longestLineLength: diffLongestLineLength,
      ...(diffTag === "image" ? { kind: "image" as const } : {}),
    });
  }, [diff, diffByteLength, diffLongestLineLength, diffTag]);

  const renderablePatch = useMemo(() => {
    if (
      diffPatch === null ||
      diffClassification === "unrenderable" ||
      (diffClassification === "large-text" && !largeDiffAllowed)
    ) {
      return null;
    }
    return getRenderablePatch(
      diffPatch,
      `git-manager-compare:${resolvedTheme}:${effectiveSelectedPath ?? ""}`,
    );
  }, [diffClassification, diffPatch, effectiveSelectedPath, largeDiffAllowed, resolvedTheme]);

  const fileDiffOptions = useMemo(
    () => ({
      collapsed: false,
      diffStyle,
      overflow: diffWrap ? ("wrap" as const) : ("scroll" as const),
      theme: resolveDiffThemeName(resolvedTheme),
    }),
    [diffStyle, diffWrap, resolvedTheme],
  );

  const showLargeDiff = useCallback(() => {
    if (largeDiffScopeKey !== null) setLargeDiffOverrideKey(largeDiffScopeKey);
  }, [largeDiffScopeKey]);

  const renderCommitRow = useCallback(
    ({ item }: { item: GitManagerCommitEntry }) => (
      <div className="flex items-baseline justify-between gap-2 border-b border-border/60 px-3 py-1.5 text-xs">
        <span className="min-w-0 truncate text-foreground">{item.subject || "(no subject)"}</span>
        <span className="shrink-0 font-mono text-xs text-muted-foreground">{item.shortSha}</span>
      </div>
    ),
    [],
  );

  const renderFileRow = useCallback(
    ({ item }: { item: GitManagerChangedFile }) => {
      const selected = item.path === effectiveSelectedPath;
      return (
        <button
          aria-pressed={selected}
          className={`flex w-full items-center justify-between gap-2 border-b border-border/60 px-3 py-1.5 text-left text-xs transition-colors ${
            selected ? "bg-accent text-accent-foreground" : "text-foreground hover:bg-muted/50"
          }`}
          type="button"
          onClick={() => setSelectedPath(item.path)}
        >
          <span className="flex min-w-0 items-center gap-2">
            <span className="w-4 shrink-0 font-mono text-xs text-muted-foreground">
              {statusBadge(item.status)}
            </span>
            <span className="truncate font-mono text-xs">{item.path}</span>
          </span>
          <span className="shrink-0 font-mono text-xs text-muted-foreground">
            +{item.insertions} -{item.deletions}
          </span>
        </button>
      );
    },
    [effectiveSelectedPath],
  );

  return (
    <section
      aria-label={`Compare ${targetBranch} with default`}
      className="flex min-h-0 flex-1 flex-col bg-background"
    >
      <header className="panel-separator flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <Button size="sm" type="button" variant="ghost" onClick={onClose}>
            <ArrowLeftIcon className="size-3.5" />
            <span>Back to graph</span>
          </Button>
          <GitCompareArrowsIcon className="size-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0 text-xs">
            <span className="font-medium text-foreground">{targetBranch}</span>
            <span className="mx-1.5 text-muted-foreground">vs</span>
            <span className="font-medium text-foreground">{baseBranch ?? "No default branch"}</span>
          </div>
        </div>
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          {compareResult?.status === "ok" ? (
            <>
              <span className="font-mono">
                +{compareResult.aheadCount} ahead / -{compareResult.behindCount} behind
              </span>
              {compareResult.aheadTruncated || compareResult.behindTruncated ? (
                <span className="rounded border border-border px-1.5 py-0.5 text-xs text-foreground">
                  Capped at 200 commits per side
                </span>
              ) : null}
            </>
          ) : null}
          {canQueryCompare ? (
            <Button
              aria-label="Refresh comparison"
              size="xs"
              type="button"
              variant="outline"
              onClick={handleManualRefresh}
            >
              <RefreshCwIcon aria-hidden="true" className="size-3.5" />
              <span>Refresh</span>
            </Button>
          ) : null}
        </div>
      </header>

      {branchCompareDisabledReason !== null ? (
        <div className="p-4 text-xs text-muted-foreground">{branchCompareDisabledReason}</div>
      ) : baseBranch === null ? (
        <div className="p-4 text-xs text-foreground">
          No default branch is configured for this repository. Set a default branch or compare two
          commits directly.
        </div>
      ) : compareQuery.error ? (
        <div className="p-4 text-xs text-destructive-foreground" role="alert">
          {String(compareQuery.error)}
        </div>
      ) : compareQuery.isPending && !compareResult ? (
        <div className="p-4 text-xs text-muted-foreground">Comparing {targetBranch}...</div>
      ) : compareResult?.status === "no-merge-base" ? (
        <div className="p-4 text-xs text-foreground">
          No common ancestor exists between {baseBranch} and {targetBranch}. These branches have
          unrelated commit histories.
        </div>
      ) : compareResult?.status === "ok" ? (
        <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[minmax(16rem,22rem)_1fr]">
          <div className="flex min-h-0 flex-col border-b border-border lg:border-r lg:border-b-0">
            <div className="border-b border-border px-3 py-1.5 text-xs font-medium text-foreground">
              Ahead commits ({compareResult.aheadCommits.length})
            </div>
            <div className="max-h-40 min-h-0 overflow-y-auto">
              {compareResult.aheadCommits.length === 0 ? (
                <p className="px-3 py-2 text-xs text-muted-foreground">No commits ahead.</p>
              ) : (
                <LegendList
                  data={compareResult.aheadCommits}
                  estimatedItemSize={32}
                  keyExtractor={(item) => item.sha}
                  renderItem={renderCommitRow}
                />
              )}
            </div>

            <div className="border-y border-border px-3 py-1.5 text-xs font-medium text-foreground">
              Behind commits ({compareResult.behindCommits.length})
            </div>
            <div className="max-h-36 min-h-0 overflow-y-auto">
              {compareResult.behindCommits.length === 0 ? (
                <p className="px-3 py-2 text-xs text-muted-foreground">No commits behind.</p>
              ) : (
                <LegendList
                  data={compareResult.behindCommits}
                  estimatedItemSize={32}
                  keyExtractor={(item) => item.sha}
                  renderItem={renderCommitRow}
                />
              )}
            </div>

            <div className="border-y border-border px-3 py-1.5 text-xs font-medium text-foreground">
              Changed files ({files.length})
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto">
              {files.length === 0 ? (
                <p className="px-3 py-2 text-xs text-muted-foreground">
                  No file changes relative to {baseBranch}.
                </p>
              ) : (
                <LegendList
                  data={files}
                  estimatedItemSize={32}
                  keyExtractor={(item) => item.path}
                  renderItem={renderFileRow}
                />
              )}
            </div>
          </div>

          <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-text-surface="true">
            <GitManagerDiffToolbar
              diffStyle={diffStyle}
              diffWrap={diffWrap}
              openFileDisabledReason={
                effectiveSelectedPath === null
                  ? "Select a changed file first."
                  : openFileDisabledReason
              }
              onDiffStyleChange={setDiffStyle}
              onDiffWrapChange={setDiffWrap}
              {...(onOpenCheckoutFile !== undefined
                ? {
                    onOpenFile: () => {
                      if (effectiveSelectedPath !== null) {
                        onOpenCheckoutFile(scope.cwd, effectiveSelectedPath);
                      }
                    },
                  }
                : {})}
            />
            {effectiveSelectedPath === null ? (
              <div className="p-4 text-xs text-muted-foreground">
                Select a changed file to inspect its three-dot branch diff.
              </div>
            ) : diffQuery.error ? (
              <div className="p-4 text-xs text-destructive-foreground" role="alert">
                {String(diffQuery.error)}
              </div>
            ) : diffQuery.isPending && !diff ? (
              <div className="p-4 text-xs text-muted-foreground">
                Loading diff for {effectiveSelectedPath}...
              </div>
            ) : diffClassification === "unrenderable" ? (
              <div className="p-4 text-xs text-foreground">
                This diff exceeds the maximum inline diff size and cannot be rendered here. Open the
                file in your editor to inspect it.
              </div>
            ) : diffClassification === "large-text" && !largeDiffAllowed ? (
              <div className="space-y-2 p-4 text-xs text-foreground">
                <p>
                  Diff for {effectiveSelectedPath} ({formatBytes(diffByteLength)}) is too large for
                  automatic inline syntax highlighting.
                </p>
                <Button size="sm" type="button" variant="outline" onClick={showLargeDiff}>
                  Show diff anyway
                </Button>
              </div>
            ) : diffTag === "large-text" && largeDiffAllowed ? (
              diffQuery.isPending ? (
                <div className="p-4 text-xs text-muted-foreground" role="status">
                  Loading full diff for {effectiveSelectedPath}...
                </div>
              ) : (
                <p className="p-4 text-xs text-muted-foreground">
                  This server does not support loading large diffs on demand. Open the file in your
                  editor to inspect it.
                </p>
              )
            ) : diff?._tag === "image" ? (
              <div className="p-4 text-xs text-muted-foreground">
                Image file change ({diff.after.mimeType ?? diff.before.mimeType ?? "image"},{" "}
                {formatBytes(diff.byteLength)}).
              </div>
            ) : renderablePatch?.kind === "files" && renderablePatch.files[0] ? (
              <div className="min-h-0 flex-1 overflow-auto p-2">
                <DiffWorkerPoolProvider>
                  <FileDiff fileDiff={renderablePatch.files[0]} options={fileDiffOptions} />
                </DiffWorkerPoolProvider>
              </div>
            ) : renderablePatch?.kind === "raw" ? (
              <pre className="min-h-0 flex-1 overflow-auto p-3 font-mono text-xs text-foreground">
                {renderablePatch.text}
              </pre>
            ) : (
              <div className="p-4 text-xs text-muted-foreground">No diff content available.</div>
            )}
          </div>
        </div>
      ) : null}
    </section>
  );
});
