import {
  resolveChangeRequestPresentationForKind,
  formatChangeRequestNumber,
} from "@bibcode/shared/sourceControl";
import { useAtomRefresh } from "@effect/atom-react";
import { environmentRpcKey, squashAtomCommandFailure } from "@bibcode/client-runtime/state/runtime";
import { projectKey } from "@bibcode/client-runtime/state/entities";
import {
  PullRequestsOperationError,
  type EnvironmentId,
  type PullRequestsChecks as PullRequestsChecksData,
  type PullRequestsCommits as PullRequestsCommitsData,
  type PullRequestsContext,
  type PullRequestsDetail,
  type PullRequestsFiles as PullRequestsFilesData,
  type PullRequestsPipelineCopy,
  type PullRequestsTimeline,
  type ScopedProjectRef,
} from "@bibcode/contracts";
import {
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import { PullRequestsActionProvider } from "../usePullRequestsAction";
import { usePullRequestsStore, type PullRequestsDetailTab } from "../../../pullRequestsStore";
import { pullRequestsEnvironment } from "../../../state/pullRequests";
import { useEnvironmentQuery, type EnvironmentQueryView } from "../../../state/query";
import { Tabs, TabsList, TabsPanel, TabsTab } from "../../ui/tabs";
import { Button } from "../../ui/button";
import { usePullRequestsQuery } from "../shared/usePullRequestsQuery";
import { prefetchedWithin } from "../hoverPrefetch.logic";
import { useDocumentVisible } from "../useDocumentVisible";
import { useVisibleModuleRefresh } from "../../repositoryModule/useVisibleModuleRefresh";
import {
  buildListInput,
  selectListFilters,
  selectListSort,
  selectListTab,
} from "../list/pullRequestsList.logic";
import {
  keepNewestCopy,
  newerObservedAt,
  type KeptCopy,
} from "../../repositoryModule/snapshotDisplay.logic";
import { PullRequestsQueryState } from "./PullRequestsQueryState";
import { RefreshRegion } from "../../ui/loading-state";
import { PullRequestsHeader } from "./PullRequestsHeader";
import { PullRequestsConversation } from "./PullRequestsConversation";
import { PullRequestsSideColumn } from "./PullRequestsSideColumn";
import { PullRequestsCommits } from "./PullRequestsCommits";
import { PullRequestsChecks } from "./PullRequestsChecks";
import { usePullRequestsNavigation } from "./pullRequestsNavigation";
import { useResourceRefusal } from "../../repositoryModule/resourceRefusal";
import * as Schema from "effect/Schema";
const isPullRequestsOperationError = Schema.is(PullRequestsOperationError);
const PullRequestsFiles = lazy(() =>
  import("./PullRequestsFiles").then((module) => ({ default: module.PullRequestsFiles })),
);
export interface PullRequestsDetailViewProps {
  scope: { environmentId: EnvironmentId; cwd: string };
  projectRef: ScopedProjectRef;
  context: Extract<PullRequestsContext, { status: "available" }>;
  number: number;
  tab: PullRequestsDetailTab;
  mutationsDisabledReason?: string | null;
  /** Extra actions in the top row, given the loaded detail (the panel's "Open full page"). */
  headerActions?: ((detail: PullRequestsDetail) => ReactNode) | undefined;
}
export function PullRequestsDetailView({
  scope,
  projectRef,
  context,
  number,
  tab,
  mutationsDisabledReason = null,
  headerActions,
}: PullRequestsDetailViewProps) {
  const navigation = usePullRequestsNavigation();
  const request = useMemo(
    () => ({ environmentId: scope.environmentId, input: { cwd: scope.cwd, number } }),
    [number, scope.cwd, scope.environmentId],
  );
  // A hover prefetch that answered within FRESH_MS is shown as is on open.
  const [prefetched] = useState(() => ({
    detail: prefetchedWithin("get", request, Date.now()),
    timeline: prefetchedWithin("getTimeline", request, Date.now()),
  }));
  const detailQuery = usePullRequestsQuery(
    useMemo(() => pullRequestsEnvironment.get(request), [request]),
    { freshOnOpen: prefetched.detail },
  );
  const timelineAtom = useMemo(() => pullRequestsEnvironment.getTimeline(request), [request]);
  const commitsAtom = useMemo(() => pullRequestsEnvironment.getCommits(request), [request]);
  const filesAtom = useMemo(() => pullRequestsEnvironment.getFiles(request), [request]);
  const checksAtom = useMemo(() => pullRequestsEnvironment.getChecks(request), [request]);
  const timelineQuery = usePullRequestsQuery(
    tab === "conversation" || tab === "files" ? timelineAtom : null,
    { freshOnOpen: prefetched.timeline },
  );
  const commitsQuery = usePullRequestsQuery(tab === "commits" ? commitsAtom : null);
  const checksQuery = usePullRequestsQuery(tab === "checks" ? checksAtom : null);
  const filesQuery = usePullRequestsQuery(tab === "files" ? filesAtom : null);
  // Refreshing an inactive atom invalidates its cache without mounting another query.
  const refreshTimelineAtom = useAtomRefresh(timelineAtom);
  const refreshCommitsAtom = useAtomRefresh(commitsAtom);
  const refreshFilesAtom = useAtomRefresh(filesAtom);
  const refreshChecksAtom = useAtomRefresh(checksAtom);
  const navigateAfterAction = useCallback(
    (target: number | null) => {
      if (target === null) navigation.requestGone();
      else navigation.openRequest(target);
    },
    [navigation],
  );
  // Action receipts re-read automatically, so they keep an exhausted cut-off latched;
  // a latched query keeps its own failure card with an explicit Retry.
  const actionRefresh = useMemo(
    () => ({
      get: detailQuery.revalidate,
      timeline:
        tab === "conversation" || tab === "files" ? timelineQuery.revalidate : refreshTimelineAtom,
      files: tab === "files" ? filesQuery.revalidate : refreshFilesAtom,
      commits: tab === "commits" ? commitsQuery.revalidate : refreshCommitsAtom,
      checks: tab === "checks" ? checksQuery.revalidate : refreshChecksAtom,
      navigate: navigateAfterAction,
      discardDeleted: navigation.discardDeleted ?? undefined,
    }),
    [
      detailQuery.revalidate,
      tab,
      timelineQuery.revalidate,
      filesQuery.revalidate,
      commitsQuery.revalidate,
      refreshTimelineAtom,
      refreshFilesAtom,
      refreshCommitsAtom,
      checksQuery.revalidate,
      refreshChecksAtom,
      navigateAfterAction,
      navigation.discardDeleted,
    ],
  );
  const activeQuery = {
    conversation: timelineQuery,
    commits: commitsQuery,
    checks: checksQuery,
    files: filesQuery,
  }[tab];
  const isGitlab = context.provider === "gitlab";
  // The same list the project's list view would show, so this detail's poller
  // joins that list's background-sync group instead of starting another one.
  const key = projectKey(projectRef);
  const listFilters = usePullRequestsStore((state) => selectListFilters(state.byProjectKey[key]));
  const listTab = usePullRequestsStore((state) => selectListTab(state.byProjectKey[key]));
  const listSort = usePullRequestsStore((state) => selectListSort(state.byProjectKey[key]));
  const listInput = useMemo(
    () => buildListInput({ filters: listFilters, listTab, sort: listSort }, scope.cwd),
    [listFilters, listTab, listSort, scope.cwd],
  );
  const snapshotTarget = useMemo(
    () => ({ environmentId: scope.environmentId, input: { ...listInput, number, tab } }),
    [listInput, number, scope.environmentId, tab],
  );
  // Both hosts paint stored copies; only GitLab subscribes to changes.
  const snapshotAtom = useMemo(
    () => pullRequestsEnvironment.readSnapshot(snapshotTarget),
    [snapshotTarget],
  );
  const snapshotQuery = useEnvironmentQuery(snapshotAtom);
  // A `pipeline` change waiting for the stored row it names, and the newest
  // pipeline row revision seen for this request.
  const pipelineChangePending = useRef(false);
  const seenPipelineRevision = useRef<{ key: unknown; revision: number } | null>(null);
  const visible = useDocumentVisible();
  const subscribeAtom = useMemo(
    () => (isGitlab && visible ? pullRequestsEnvironment.subscribe(snapshotTarget) : null),
    [isGitlab, snapshotTarget, visible],
  );
  const subscribeQuery = useEnvironmentQuery(subscribeAtom);
  // A success on the push stream, even the initial all-false connected event,
  // means the server is actively watching this request; the client's own
  // timer stands down until the stream drops back to waiting or fails.
  const paused = isGitlab && subscribeQuery.emission._tag === "Success";
  const [paintedDetail, setPaintedDetail] = useState<{
    payload: PullRequestsDetail;
    observedAt: number;
  } | null>(null);
  const snapshotDetail = snapshotQuery.data?.detail ?? null;
  if (
    snapshotDetail !== null &&
    newerObservedAt(paintedDetail?.observedAt ?? null, snapshotDetail.observedAt)
  ) {
    setPaintedDetail(snapshotDetail);
  }
  const [paintedTab, setPaintedTab] = useState<{
    tab: PullRequestsDetailTab;
    payload:
      | PullRequestsTimeline
      | PullRequestsCommitsData
      | PullRequestsChecksData
      | PullRequestsFilesData;
    observedAt: number;
  } | null>(null);
  const snapshotTab = snapshotQuery.data?.tab ?? null;
  if (
    snapshotTab !== null &&
    (paintedTab === null ||
      paintedTab.tab !== snapshotTab.kind ||
      newerObservedAt(paintedTab.observedAt, snapshotTab.observedAt))
  ) {
    setPaintedTab({
      tab: snapshotTab.kind,
      payload: snapshotTab.payload,
      observedAt: snapshotTab.observedAt,
    });
  }
  const applySubscribedChange = useEffectEvent(
    (changed: NonNullable<typeof subscribeQuery.data>) => {
      if (changed.detail) detailQuery.revalidate();
      if (changed.timeline)
        (tab === "conversation" || tab === "files"
          ? timelineQuery.revalidate
          : refreshTimelineAtom)();
      if (changed.commits) (tab === "commits" ? commitsQuery.revalidate : refreshCommitsAtom)();
      // The poller's pipeline row already holds the new header, stages and jobs:
      // paint it from storage instead of reading the jobs from the host again.
      // A row with the header only is answered once it arrives (below).
      if (changed.pipeline) {
        pipelineChangePending.current = true;
        snapshotQuery.revalidate();
      } else if (changed.checks) (tab === "checks" ? checksQuery.revalidate : refreshChecksAtom)();
      if (changed.files) (tab === "files" ? filesQuery.revalidate : refreshFilesAtom)();
    },
  );
  useEffect(() => {
    if (subscribeQuery.data) applySubscribedChange(subscribeQuery.data);
  }, [subscribeQuery.data]);
  // A number past the poller's three-number pipeline read cap gets rows with
  // the header only (`checks: null`). After a `pipeline` change, the Pipelines
  // tab re-reads the jobs once for each such row's revision, so the job list
  // follows the header. Rows that carry jobs are shown as they are.
  const storedPipeline = snapshotQuery.data?.pipeline?.payload ?? null;
  const rereadJobsForHeaderOnlyRow = useEffectEvent((row: PullRequestsPipelineCopy | null) => {
    if (row === null) return;
    const seen = seenPipelineRevision.current;
    if (seen !== null && seen.key === request && row.revision <= seen.revision) return;
    seenPipelineRevision.current = { key: request, revision: row.revision };
    if (!pipelineChangePending.current) return;
    pipelineChangePending.current = false;
    if (tab !== "checks" || row.checks !== null) return;
    if ((checksQuery.data?.revision ?? -1) >= row.revision) return;
    checksQuery.revalidate();
  });
  // Declared after the change handler, so an event's flag is set first.
  useEffect(() => {
    rereadJobsForHeaderOnlyRow(storedPipeline);
  }, [storedPipeline]);
  const detailSucceeded =
    detailQuery.data !== null && detailQuery.error === null && !detailQuery.isPending;
  // Action controls (merge, review, side column, header) act only on this live
  // detail, never a snapshot. Unlike `detailSucceeded` above (which gates the
  // visible-refresh timer), this stays set through a revalidate's `isPending`
  // window: the atom still holds its own live value then, just a stale one.
  const liveDetail =
    detailQuery.data !== null && detailQuery.error === null ? detailQuery.data : null;
  // A refusal hides every copy of this request, live, stored and painted, until a later
  // read of it succeeds: the same rule as the pipeline detail.
  const detailFailure =
    detailQuery.emission._tag === "Failure" ? squashAtomCommandFailure(detailQuery.emission) : null;
  const refusal = useResourceRefusal(
    `pullRequests.get:${context.host}/${context.repository}:${environmentRpcKey(request)}`,
    detailQuery,
    isPullRequestsOperationError(detailFailure) &&
      (detailFailure.code === "forbidden" || detailFailure.code === "not_found")
      ? detailFailure.code
      : null,
  );
  const refused = refusal !== null;
  const requestName = resolveChangeRequestPresentationForKind(context.provider).longName;
  const displayedDetailData = refused ? null : (detailQuery.data ?? paintedDetail?.payload ?? null);
  const displayedDetailQuery: EnvironmentQueryView<PullRequestsDetail> = refused
    ? {
        ...detailQuery,
        data: null,
        // A refusal held from an earlier read still says why nothing is shown.
        error:
          detailQuery.error ??
          (refusal === "forbidden"
            ? `You can't view this ${requestName}.`
            : `This ${requestName} no longer exists.`),
      }
    : detailQuery.data !== null || paintedDetail === null
      ? detailQuery
      : { ...detailQuery, data: paintedDetail.payload, isPending: false };
  const paintedActivePayload = paintedTab?.tab === tab ? paintedTab.payload : null;
  const displayedTimeline =
    timelineQuery.data ??
    (tab === "conversation" && paintedActivePayload
      ? (paintedActivePayload as PullRequestsTimeline)
      : null);
  const displayedCommits =
    commitsQuery.data ??
    (tab === "commits" && paintedActivePayload
      ? (paintedActivePayload as PullRequestsCommitsData)
      : null);
  // One pipeline copy is shown: the highest revision across the live detail,
  // its stored copy and the poller's row, so the screen never moves back
  // whichever answers last. Without revisions (an older server) the live
  // value wins, as before.
  // The newest copy shown so far is kept per request too: a tab switch re-keys
  // the snapshot read, and until it answers (or when it fails) the poller's
  // row is missing from the candidates.
  const [keptPipeline, setKeptPipeline] = useState<KeptCopy<PullRequestsPipelineCopy> | null>(null);
  const pipelineChoice = keepNewestCopy(keptPipeline, request, [
    detailQuery.data?.pipeline,
    paintedDetail?.payload.pipeline,
    storedPipeline,
  ]);
  if (pipelineChoice.kept !== keptPipeline) setKeptPipeline(pipelineChoice.kept);
  const shownPipeline = pipelineChoice.shown;
  const [keptChecks, setKeptChecks] = useState<KeptCopy<PullRequestsChecksData> | null>(null);
  const checksChoice =
    tab === "checks"
      ? keepNewestCopy(keptChecks, request, [
          checksQuery.data,
          paintedActivePayload ? (paintedActivePayload as PullRequestsChecksData) : null,
          storedPipeline?.checks,
        ])
      : null;
  if (checksChoice !== null && checksChoice.kept !== keptChecks) setKeptChecks(checksChoice.kept);
  const displayedChecks = checksChoice?.shown ?? null;
  const displayedFiles =
    filesQuery.data ??
    (tab === "files" && paintedActivePayload
      ? (paintedActivePayload as PullRequestsFilesData)
      : null);
  const displayedActiveData = {
    conversation: displayedTimeline,
    commits: displayedCommits,
    checks: displayedChecks,
    files: displayedFiles,
  }[tab];
  const displayedActiveQuery =
    activeQuery.data !== null || displayedActiveData === null
      ? activeQuery
      : { ...activeQuery, data: displayedActiveData, isPending: false };
  useVisibleModuleRefresh({
    enabled: isGitlab,
    succeeded: detailSucceeded,
    paused,
    revalidate: detailQuery.revalidate,
  });
  useVisibleModuleRefresh({
    enabled: isGitlab && activeQuery.data !== null,
    succeeded: activeQuery.data !== null && activeQuery.error === null && !activeQuery.isPending,
    paused,
    revalidate: activeQuery.revalidate,
  });
  useEffect(() => {
    usePullRequestsStore.getState().setLastNumber(projectRef, number);
  }, [number, projectRef]);
  const vocabulary = context.capabilities.vocabulary;
  const presentation = resolveChangeRequestPresentationForKind(context.provider);
  const labels = {
    conversation: "Conversation",
    commits: "Commits",
    checks: vocabulary.checks,
    files: vocabulary.filesChanged,
  };
  const detail = displayedDetailData;
  // Every read that updates what is shown: the Files tab also waits on its review threads.
  // A tab with nothing on screen yet announces its own first load instead.
  const refreshing =
    detailQuery.isPending ||
    // A pipeline-change event updates the shown copy through the stored read. Opening a
    // cold tab also starts that read, and the tab's own first load names it.
    (snapshotQuery.isPending && detail !== null && displayedActiveData !== null) ||
    (activeQuery.isPending && displayedActiveData !== null) ||
    (tab === "files" && timelineQuery.isPending && displayedTimeline !== null);
  const refreshDetail = detailQuery.refresh;
  const refreshTab = activeQuery.refresh;
  const refreshTimeline = timelineQuery.refresh;
  const refresh = useCallback(() => {
    refreshDetail();
    refreshTab();
    if (tab === "files") refreshTimeline();
  }, [refreshDetail, refreshTab, tab, refreshTimeline]);
  return (
    <PullRequestsActionProvider
      key={JSON.stringify([scope.environmentId, scope.cwd, number])}
      scope={scope}
      number={number}
      requestKind={presentation.longName}
      refresh={actionRefresh}
      disabledReason={mutationsDisabledReason}
    >
      <div
        className="@container/pull-request flex min-h-0 min-w-0 flex-1 flex-col"
        data-text-surface="background"
      >
        {navigation.back !== null || (headerActions && detail) ? (
          <div className="flex shrink-0 items-center justify-between gap-2 px-4 pt-2">
            {navigation.back !== null ? (
              <Button size="sm" variant="link" onClick={navigation.back}>
                {navigation.backLabel ?? `Back to ${presentation.pluralLongName}`}
              </Button>
            ) : (
              <span />
            )}
            {headerActions && detail ? headerActions(detail) : null}
          </div>
        ) : null}
        <PullRequestsQueryState
          query={displayedDetailQuery}
          label={`${presentation.longName} ${formatChangeRequestNumber(context.provider, number)}`}
        >
          {detail ? (
            <>
              {/* One status names the reread; the header, the shown tab and the side column
                  are its busy regions, and a tab still loading announces itself instead. */}
              <RefreshRegion
                refreshing={refreshing}
                status={`Refreshing ${presentation.longName} ${formatChangeRequestNumber(context.provider, number)}…`}
              >
                <PullRequestsHeader
                  scope={scope}
                  projectRef={projectRef}
                  detail={detail}
                  live={liveDetail}
                  context={context}
                  onRefresh={refresh}
                  refreshing={refreshing}
                />
              </RefreshRegion>
              <Tabs
                value={tab}
                className="min-h-0 flex-1 gap-0"
                onValueChange={(value) => {
                  if (
                    value === "conversation" ||
                    value === "commits" ||
                    value === "checks" ||
                    value === "files"
                  )
                    navigation.selectTab(value);
                }}
              >
                <TabsList
                  aria-label={`${presentation.longName} sections`}
                  className="mx-4 max-w-full shrink-0 overflow-x-auto"
                >
                  {(Object.keys(labels) as PullRequestsDetailTab[]).map((value) => (
                    <TabsTab key={value} value={value}>
                      {labels[value]}
                      {detail.tabCounts[value] === null ? "" : ` ${detail.tabCounts[value]}`}
                    </TabsTab>
                  ))}
                </TabsList>
                <div className="flex min-h-0 flex-1">
                  <TabsPanel value={tab} className="min-h-0 flex-1 gap-0">
                    <PullRequestsQueryState
                      key={tab}
                      query={displayedActiveQuery}
                      label={labels[tab]}
                      // Files marks its review threads busy instead, below its own first load.
                      busy={tab === "files" ? undefined : refreshing}
                    >
                      {tab === "conversation" && displayedTimeline ? (
                        <PullRequestsConversation
                          scope={scope}
                          detail={detail}
                          context={context}
                          projectRef={projectRef}
                          timeline={displayedTimeline}
                          detailsRefreshing={detailQuery.isPending}
                          liveDetail={liveDetail}
                          pipeline={shownPipeline}
                        />
                      ) : tab === "commits" && displayedCommits ? (
                        <PullRequestsCommits commits={displayedCommits} />
                      ) : tab === "checks" && displayedChecks ? (
                        <PullRequestsChecks
                          checks={displayedChecks}
                          context={context}
                          pipeline={shownPipeline?.pipeline ?? null}
                          branch={detail.headBranch}
                          settled={liveDetail !== null}
                        />
                      ) : tab === "files" && displayedFiles ? (
                        <Suspense
                          fallback={
                            <p role="status" className="p-4 text-sm">
                              Preparing diffs…
                            </p>
                          }
                        >
                          <PullRequestsQueryState
                            query={timelineQuery}
                            label="Review threads"
                            busy={refreshing}
                          >
                            {displayedTimeline ? (
                              <PullRequestsFiles
                                timeline={displayedTimeline}
                                files={displayedFiles}
                                detail={detail}
                                live={liveDetail}
                                projectRef={projectRef}
                                context={context}
                              />
                            ) : null}
                          </PullRequestsQueryState>
                        </Suspense>
                      ) : null}
                    </PullRequestsQueryState>
                  </TabsPanel>
                  <div
                    data-pull-request-side-column="wide"
                    className="hidden w-64 shrink-0 overflow-auto border-l border-border @3xl/pull-request:block"
                  >
                    <RefreshRegion refreshing={refreshing}>
                      <PullRequestsSideColumn
                        detail={detail}
                        live={liveDetail}
                        context={context}
                        scope={scope}
                        projectRef={projectRef}
                        detailsRefreshing={detailQuery.isPending}
                      />
                    </RefreshRegion>
                  </div>
                </div>
              </Tabs>
            </>
          ) : null}
        </PullRequestsQueryState>
      </div>
    </PullRequestsActionProvider>
  );
}
