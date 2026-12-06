import type { GitManagerCommitEntry } from "@bibcode/contracts";
import { LegendList, type LegendListRef, type OnViewableItemsChanged } from "@legendapp/list/react";
import { GitBranchIcon, GlobeIcon, TagIcon } from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useInsertionEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from "react";

import { cn } from "../../../lib/utils";
import {
  GitManagerCommitDndContext,
  GitManagerCommitInsertionTarget,
  type GitManagerCommitDropResolution,
  useGitManagerCommitDragSource,
} from "../rewrite/gitManagerCommitDrag";
import { deriveAuthorIdentity } from "./authorIdentity";
import {
  NEXT_PAGE_REQUEST_INTERVAL_MS,
  NEXT_PAGE_ROW_THRESHOLD,
  shouldLoadNextPage,
} from "./commitPaging";
import {
  computeCommitLaneLayout,
  parseCommitDecoration,
  type CommitLaneRow,
  type LaneSegment,
  type ParsedCommitDecoration,
} from "./gitManagerLaneGraph";

export type GitManagerHistoryScope = "branch" | "all" | "head";

const COMMIT_ROW_HEIGHT = 50;
const LANE_COL_WIDTH = 14;
const MAX_VISIBLE_LANE_TRACK_WIDTH = 64;
const LANE_ROW_CENTER_Y = COMMIT_ROW_HEIGHT / 2;
const getCommitRowSize = () => COMMIT_ROW_HEIGHT;
const getCommitKey = (commit: GitManagerCommitEntry) => commit.sha;
const MAINTAIN_VISIBLE_COMMIT_POSITION = Object.freeze({ data: true });
const commitDateFormatter = new Intl.DateTimeFormat(undefined, {
  dateStyle: "short",
});

function laneX(col: number): number {
  return col * LANE_COL_WIDTH + LANE_COL_WIDTH / 2 + 2;
}

function laneSegmentPath(seg: LaneSegment, startY: number, endY: number): string {
  const x1 = laneX(seg.fromCol);
  const x2 = laneX(seg.toCol);
  if (x1 === x2) {
    return `M ${x1} ${startY} L ${x2} ${endY}`;
  }
  const midY = (startY + endY) / 2;
  return `M ${x1} ${startY} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${endY}`;
}

function decorationsEqual(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function segmentsEqual(
  left: ReadonlyArray<LaneSegment>,
  right: ReadonlyArray<LaneSegment>,
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (a.fromCol !== b.fromCol || a.toCol !== b.toCol || a.colorIndex !== b.colorIndex) {
      return false;
    }
  }
  return true;
}

function laneRowEqual(previous: CommitLaneRow | null, next: CommitLaneRow | null): boolean {
  if (previous === next) return true;
  if (previous === null || next === null) return false;
  return (
    previous.lane === next.lane &&
    previous.colorIndex === next.colorIndex &&
    segmentsEqual(previous.incomingSegments, next.incomingSegments) &&
    segmentsEqual(previous.outgoingSegments, next.outgoingSegments)
  );
}

function decorationPillClasses(kind: ParsedCommitDecoration["kind"]): string {
  switch (kind) {
    case "current":
      return "border-primary/45 bg-primary/15 text-foreground font-medium";
    case "tag":
      return "border-warning/45 bg-warning/15 text-foreground";
    case "remote":
      return "border-info/45 bg-info/15 text-foreground";
    case "local":
      return "border-border bg-muted text-foreground";
  }
}

function DecorationIcon({ kind }: { readonly kind: ParsedCommitDecoration["kind"] }) {
  switch (kind) {
    case "tag":
      return <TagIcon aria-hidden="true" className="size-3 shrink-0" />;
    case "remote":
      return <GlobeIcon aria-hidden="true" className="size-3 shrink-0" />;
    case "current":
    case "local":
      return <GitBranchIcon aria-hidden="true" className="size-3 shrink-0" />;
  }
}

export interface GitManagerCommitListProps {
  readonly commits: ReadonlyArray<GitManagerCommitEntry>;
  readonly selectedSha: string | null;
  readonly onSelect: (sha: string) => void;
  readonly onReachEnd: () => void;
  readonly isLoadingMore: boolean;
  readonly onContextMenu?: (sha: string, event: MouseEvent<HTMLButtonElement>) => void;
  readonly multiCommitSelection?: ReadonlyArray<string>;
  readonly onMultiSelect?: (sha: string, mode: "range" | "toggle") => void;
  readonly onCommitDrop?: (resolution: GitManagerCommitDropResolution) => void;
  readonly rewriteDisabledReason?: string | null;
  readonly dragRewriteDisabledReason?: string | null;
  readonly historyScope?: GitManagerHistoryScope;
  readonly isSearchActive?: boolean;
  readonly showLaneGraph?: boolean;
  readonly remoteNames?: ReadonlyArray<string>;
}

interface GitManagerCommitRowProps {
  readonly commit: GitManagerCommitEntry;
  readonly laneRow: CommitLaneRow | null;
  readonly maxLanes: number;
  readonly laneScrollLeft: number;
  readonly remoteNames?: ReadonlyArray<string>;
  readonly selected: boolean;
  readonly tabbable: boolean;
  readonly onSelect: (sha: string) => void;
  readonly onContextMenu?: (sha: string, event: MouseEvent<HTMLButtonElement>) => void;
  readonly onMultiSelect?: (sha: string, mode: "range" | "toggle") => void;
  readonly rewriteDisabledReason: string | null;
}

function commitRowPropsEqual(
  previous: GitManagerCommitRowProps,
  next: GitManagerCommitRowProps,
): boolean {
  return (
    previous.commit.sha === next.commit.sha &&
    previous.commit.shortSha === next.commit.shortSha &&
    previous.commit.subject === next.commit.subject &&
    previous.commit.authorName === next.commit.authorName &&
    previous.commit.authorEmail === next.commit.authorEmail &&
    previous.commit.committedAtMs === next.commit.committedAtMs &&
    decorationsEqual(previous.commit.decorations, next.commit.decorations) &&
    laneRowEqual(previous.laneRow, next.laneRow) &&
    previous.maxLanes === next.maxLanes &&
    previous.laneScrollLeft === next.laneScrollLeft &&
    previous.remoteNames === next.remoteNames &&
    previous.selected === next.selected &&
    previous.tabbable === next.tabbable &&
    previous.onSelect === next.onSelect &&
    previous.onContextMenu === next.onContextMenu &&
    previous.onMultiSelect === next.onMultiSelect &&
    previous.rewriteDisabledReason === next.rewriteDisabledReason
  );
}

const GitManagerCommitRow = memo(function GitManagerCommitRow({
  commit,
  laneRow,
  maxLanes,
  laneScrollLeft,
  remoteNames,
  selected,
  tabbable,
  onSelect,
  onContextMenu,
  onMultiSelect,
  rewriteDisabledReason,
}: GitManagerCommitRowProps) {
  const author = deriveAuthorIdentity({ name: commit.authorName, email: commit.authorEmail });
  const { attributes, isDragging, listeners, setNodeRef, transform } =
    useGitManagerCommitDragSource(commit.sha, rewriteDisabledReason !== null);
  const select = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      if (event.shiftKey && onMultiSelect !== undefined) {
        onMultiSelect(commit.sha, "range");
        return;
      }
      if ((event.metaKey || event.ctrlKey) && onMultiSelect !== undefined) {
        onMultiSelect(commit.sha, "toggle");
        return;
      }
      onSelect(commit.sha);
    },
    [commit.sha, onMultiSelect, onSelect],
  );
  const laneTrackWidth = laneRow === null ? 0 : Math.max(1, maxLanes) * LANE_COL_WIDTH + 6;
  const parsedDecorations = commit.decorations.map((raw) =>
    parseCommitDecoration(raw, remoteNames),
  );
  return (
    <button
      ref={setNodeRef}
      {...attributes}
      {...listeners}
      type="button"
      aria-describedby={
        rewriteDisabledReason === null ? undefined : "git-manager-history-rewrite-disabled-reason"
      }
      aria-label={`${commit.shortSha} ${commit.subject}`}
      aria-selected={selected}
      className={cn(
        "flex h-[50px] w-full min-w-0 touch-manipulation items-center gap-2 border-b border-border/60 px-3 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring",
        selected ? "bg-selected text-selected-foreground" : "hover:bg-muted/45",
        isDragging && "select-none opacity-40",
      )}
      data-commit-drag-source={rewriteDisabledReason === null ? commit.sha : undefined}
      data-commit-sha={commit.sha}
      role="option"
      style={{ transform }}
      tabIndex={tabbable ? 0 : -1}
      title={rewriteDisabledReason ?? undefined}
      onClick={select}
      onContextMenu={(event) => onContextMenu?.(commit.sha, event)}
    >
      {laneRow === null ? (
        <span
          aria-hidden="true"
          className="flex size-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold text-white"
          style={{ backgroundColor: `hsl(${author.hue} 55% 42%)` }}
        >
          {author.initials}
        </span>
      ) : (
        <span
          className="inline-flex h-[50px] max-w-[64px] shrink-0 items-center overflow-hidden"
          data-commit-lane-track=""
          style={{ width: Math.min(laneTrackWidth, MAX_VISIBLE_LANE_TRACK_WIDTH) }}
        >
          <svg
            aria-hidden="true"
            className="shrink-0"
            data-commit-lane={laneRow.lane}
            data-commit-lane-color={laneRow.colorIndex}
            height={COMMIT_ROW_HEIGHT}
            style={{ transform: `translateX(-${laneScrollLeft}px)` }}
            viewBox={`0 0 ${laneTrackWidth} ${COMMIT_ROW_HEIGHT}`}
            width={laneTrackWidth}
          >
            {laneRow.incomingSegments.map((seg) => (
              <path
                key={`in-${seg.fromCol}-${seg.toCol}-${seg.colorIndex}`}
                d={laneSegmentPath(seg, 0, LANE_ROW_CENTER_Y)}
                fill="none"
                stroke={`var(--git-lane-${seg.colorIndex})`}
                strokeLinecap="round"
                strokeWidth={2}
              />
            ))}
            {laneRow.outgoingSegments.map((seg) => (
              <path
                key={`out-${seg.fromCol}-${seg.toCol}-${seg.colorIndex}`}
                d={laneSegmentPath(seg, LANE_ROW_CENTER_Y, COMMIT_ROW_HEIGHT)}
                fill="none"
                stroke={`var(--git-lane-${seg.colorIndex})`}
                strokeLinecap="round"
                strokeWidth={2}
              />
            ))}
            <circle
              cx={laneX(laneRow.lane)}
              cy={LANE_ROW_CENTER_Y}
              fill={`var(--git-lane-${laneRow.colorIndex})`}
              r={4}
              stroke="var(--background)"
              strokeWidth={1.5}
            />
          </svg>
        </span>
      )}
      <span className="min-w-[120px] flex-1" data-commit-subject="">
        <span className="block truncate text-xs font-medium">
          {commit.subject || "(no subject)"}
        </span>
        <span className="block truncate text-xs text-muted-foreground" title={author.title}>
          {commit.authorName.trim() || commit.authorEmail.trim() || "Unknown author"} ·{" "}
          {commitDateFormatter.format(commit.committedAtMs)}
        </span>
      </span>
      {parsedDecorations.length > 0 ? (
        <span
          className="flex max-w-[38%] min-w-0 shrink items-center gap-1 overflow-hidden"
          data-commit-ref-pills=""
        >
          {(() => {
            const primary = parsedDecorations[0]!;
            const hidden = parsedDecorations.slice(1);
            const allRefsLabel = parsedDecorations.map((decoration) => decoration.raw).join(", ");
            const hiddenLabel = hidden.map((decoration) => decoration.raw).join(", ");
            return (
              <>
                <span
                  className="inline-flex @[22rem]:hidden shrink-0 items-center rounded-full border border-border/70 bg-muted/60 px-1.5 py-0.5 font-mono text-xs tabular-nums text-muted-foreground"
                  data-commit-ref-compact=""
                  title={allRefsLabel}
                  translate="no"
                >
                  +{parsedDecorations.length}
                  <span className="sr-only"> ({allRefsLabel})</span>
                </span>
                <span
                  className={cn(
                    "hidden @[22rem]:inline-flex min-w-12 max-w-28 items-center gap-1 overflow-hidden rounded-full border px-1.5 py-0.5 text-xs whitespace-nowrap",
                    decorationPillClasses(primary.kind),
                  )}
                  title={primary.raw}
                  translate="no"
                >
                  <DecorationIcon kind={primary.kind} />
                  <span className="min-w-0 truncate">{primary.raw}</span>
                </span>
                {hidden.length > 0 ? (
                  <span
                    className="hidden @[22rem]:inline-flex shrink-0 rounded-full border border-border/70 bg-muted/60 px-1.5 py-0.5 font-mono text-xs tabular-nums text-muted-foreground"
                    data-commit-ref-overflow=""
                    title={hiddenLabel}
                    translate="no"
                  >
                    +{hidden.length}
                    <span className="sr-only"> ({hiddenLabel})</span>
                  </span>
                ) : null}
              </>
            );
          })()}
        </span>
      ) : null}
      <span className="shrink-0 font-mono text-xs text-muted-foreground" translate="no">
        {commit.shortSha}
      </span>
    </button>
  );
}, commitRowPropsEqual);

export const GitManagerCommitList = memo(function GitManagerCommitList({
  commits,
  selectedSha,
  onSelect,
  onReachEnd,
  isLoadingMore,
  onContextMenu,
  multiCommitSelection,
  onMultiSelect,
  onCommitDrop,
  rewriteDisabledReason = null,
  dragRewriteDisabledReason = null,
  historyScope = "branch",
  isSearchActive = false,
  showLaneGraph = true,
  remoteNames,
}: GitManagerCommitListProps) {
  const effectiveRewriteDisabledReason =
    rewriteDisabledReason ??
    (isSearchActive
      ? "History rewriting is disabled while commit search is active."
      : historyScope === "all"
        ? "History rewriting is disabled in All branches view."
        : dragRewriteDisabledReason);
  const renderLanes = showLaneGraph && !isSearchActive;
  const laneLayout = useMemo(
    () => (renderLanes ? computeCommitLaneLayout(commits) : null),
    [commits, renderLanes],
  );
  const maxLaneTrackWidth =
    laneLayout === null ? 0 : Math.max(1, laneLayout.maxLanes) * LANE_COL_WIDTH + 6;
  const visibleLaneTrackWidth = Math.min(maxLaneTrackWidth, MAX_VISIBLE_LANE_TRACK_WIDTH);
  const maxLaneScrollLeft = Math.max(0, maxLaneTrackWidth - visibleLaneTrackWidth);
  const [laneScrollLeft, setLaneScrollLeft] = useState(0);
  const clampedLaneScrollLeft = Math.min(laneScrollLeft, maxLaneScrollLeft);
  const laneScrollStripRef = useRef<HTMLDivElement | null>(null);
  const updateLaneScrollLeft = useCallback(
    (next: number) => {
      const clamped = Math.min(maxLaneScrollLeft, Math.max(0, next));
      setLaneScrollLeft(clamped);
      if (laneScrollStripRef.current && laneScrollStripRef.current.scrollLeft !== clamped) {
        laneScrollStripRef.current.scrollLeft = clamped;
      }
    },
    [maxLaneScrollLeft],
  );
  const listRef = useRef<LegendListRef | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const commitsRef = useRef(commits);
  const onReachEndRef = useRef(onReachEnd);
  const isLoadingMoreRef = useRef(isLoadingMore);
  const lastRequestAtMsRef = useRef(Number.NEGATIVE_INFINITY);
  // LegendList reports viewability from its own layout effects, which run before
  // this component's, so the paging gate's inputs update in the insertion phase.
  useInsertionEffect(() => {
    commitsRef.current = commits;
    onReachEndRef.current = onReachEnd;
    isLoadingMoreRef.current = isLoadingMore;
  }, [commits, isLoadingMore, onReachEnd]);
  const commitShas = useMemo(() => commits.map((commit) => commit.sha), [commits]);
  const commitShaSet = useMemo(() => new Set(commitShas), [commitShas]);
  const hasSelectedCommit = selectedSha !== null && commitShaSet.has(selectedSha);

  const renderCommit = useCallback(
    ({ item, index }: { item: GitManagerCommitEntry; index: number }) => (
      <div className="relative h-[50px]" data-commit-list-item={item.sha}>
        <GitManagerCommitInsertionTarget beforeSha={item.sha} />
        <GitManagerCommitRow
          commit={item}
          laneRow={laneLayout?.rows[index] ?? null}
          laneScrollLeft={clampedLaneScrollLeft}
          maxLanes={laneLayout?.maxLanes ?? 0}
          selected={item.sha === selectedSha || multiCommitSelection?.includes(item.sha) === true}
          tabbable={hasSelectedCommit ? item.sha === selectedSha : index === 0}
          onSelect={onSelect}
          rewriteDisabledReason={effectiveRewriteDisabledReason}
          {...(remoteNames === undefined ? {} : { remoteNames })}
          {...(onContextMenu === undefined ? {} : { onContextMenu })}
          {...(onMultiSelect === undefined ? {} : { onMultiSelect })}
        />
      </div>
    ),
    [
      clampedLaneScrollLeft,
      effectiveRewriteDisabledReason,
      hasSelectedCommit,
      laneLayout,
      multiCommitSelection,
      onContextMenu,
      onMultiSelect,
      onSelect,
      remoteNames,
      selectedSha,
    ],
  );
  const initialScrollIndex = Math.max(
    0,
    commits.findIndex((commit) => commit.sha === selectedSha),
  );

  // The one paging gate for both triggers; reports whether it asked for the next page.
  const requestNextPage = useCallback((renderedIndex: number): boolean => {
    const nowMs = Date.now();
    if (
      !shouldLoadNextPage({
        renderedIndex,
        totalRows: commitsRef.current.length,
        isLoading: isLoadingMoreRef.current,
        lastRequestAtMs: lastRequestAtMsRef.current,
        nowMs,
      })
    ) {
      return false;
    }
    lastRequestAtMsRef.current = nowMs;
    onReachEndRef.current();
    return true;
  }, []);
  const handleViewableItemsChanged = useCallback<
    NonNullable<OnViewableItemsChanged<GitManagerCommitEntry>>
  >(
    ({ end }) => {
      requestNextPage(end);
    },
    [requestNextPage],
  );

  // History pages stop near 1 MiB, so a page of a few large commits can fit the list,
  // and then no scroll or viewability change ever asks for more. While the rows end
  // within the threshold of the viewport, ask through the same gate. One automatic
  // request per rows array: a failed, latched or exhausted page adds no rows, so it
  // cannot loop.
  const autoRequestedCommitsRef = useRef<ReadonlyArray<GitManagerCommitEntry> | null>(null);
  const requestMoreIfUnfilled = useCallback(() => {
    const rows = commitsRef.current;
    if (rows === autoRequestedCommitsRef.current) return;
    const scrollElement = listRef.current?.getScrollableNode?.();
    if (!(scrollElement instanceof HTMLElement) || scrollElement.clientHeight === 0) return;
    const distanceFromBottom =
      scrollElement.scrollHeight - scrollElement.scrollTop - scrollElement.clientHeight;
    if (distanceFromBottom > COMMIT_ROW_HEIGHT * NEXT_PAGE_ROW_THRESHOLD) return;
    if (requestNextPage(rows.length - 1)) autoRequestedCommitsRef.current = rows;
  }, [requestNextPage]);
  useEffect(() => {
    // Re-check when rows arrive or a load ends; a page that lands inside the request
    // interval is checked once the interval ends.
    if (commits.length === 0 || isLoadingMore) return;
    const waitMs = lastRequestAtMsRef.current + NEXT_PAGE_REQUEST_INTERVAL_MS - Date.now();
    if (waitMs <= 0) {
      requestMoreIfUnfilled();
      return;
    }
    const timer = globalThis.setTimeout(requestMoreIfUnfilled, waitMs);
    return () => globalThis.clearTimeout(timer);
  }, [commits, isLoadingMore, requestMoreIfUnfilled]);

  const focusCommit = useCallback((sha: string) => {
    const buttons = containerRef.current?.querySelectorAll<HTMLButtonElement>("[data-commit-sha]");
    for (const button of buttons ?? []) {
      if (button.dataset.commitSha === sha) {
        button.focus();
        break;
      }
    }
  }, []);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-commit-sha]");
      const currentSha = button?.dataset.commitSha;
      if (!currentSha) return;
      const currentIndex = commits.findIndex((commit) => commit.sha === currentSha);
      const nextIndex = currentIndex + (event.key === "ArrowDown" ? 1 : -1);
      const nextCommit = commits[nextIndex];
      if (!nextCommit) return;

      event.preventDefault();
      onSelect(nextCommit.sha);
      const scroll = listRef.current?.scrollToIndex({
        index: nextIndex,
        animated: false,
        viewPosition: 0.5,
      });
      void Promise.resolve(scroll).then(
        () => focusCommit(nextCommit.sha),
        () => undefined,
      );
    },
    [commits, focusCommit, onSelect],
  );

  return (
    <div
      ref={containerRef}
      aria-label="Commit history"
      aria-multiselectable={onMultiSelect === undefined ? undefined : true}
      className="@container flex min-h-0 flex-1 flex-col overflow-hidden border-r border-panel-separator"
      data-text-surface="background"
      role="listbox"
      onKeyDown={handleKeyDown}
    >
      <GitManagerCommitDndContext
        commitShas={commitShas}
        {...(multiCommitSelection === undefined ? {} : { multiCommitSelection })}
        {...(onCommitDrop === undefined || effectiveRewriteDisabledReason !== null
          ? {}
          : { onCommitDrop })}
      >
        <LegendList<GitManagerCommitEntry>
          ref={listRef}
          className="min-h-0 flex-1 overflow-x-hidden overscroll-y-contain"
          data={commits}
          estimatedItemSize={COMMIT_ROW_HEIGHT}
          getFixedItemSize={getCommitRowSize}
          initialScrollIndex={initialScrollIndex}
          keyExtractor={getCommitKey}
          maintainVisibleContentPosition={MAINTAIN_VISIBLE_COMMIT_POSITION}
          renderItem={renderCommit}
          onViewableItemsChanged={handleViewableItemsChanged}
          onLayout={requestMoreIfUnfilled}
        />
      </GitManagerCommitDndContext>
      {effectiveRewriteDisabledReason === null ? null : (
        <span className="sr-only" id="git-manager-history-rewrite-disabled-reason">
          {effectiveRewriteDisabledReason}
        </span>
      )}
      {maxLaneTrackWidth > MAX_VISIBLE_LANE_TRACK_WIDTH ? (
        <div className="flex shrink-0 items-center border-t border-border/60 px-3 py-1">
          <div
            ref={laneScrollStripRef}
            aria-label="Scroll commit lanes horizontally"
            className="h-3 overflow-x-auto overflow-y-hidden focus-visible:outline-2 focus-visible:outline-ring"
            data-lane-scroll-strip=""
            style={{ width: visibleLaneTrackWidth }}
            tabIndex={0}
            onKeyDown={(event) => {
              if (event.key === "ArrowRight") {
                event.preventDefault();
                updateLaneScrollLeft(clampedLaneScrollLeft + LANE_COL_WIDTH);
              } else if (event.key === "ArrowLeft") {
                event.preventDefault();
                updateLaneScrollLeft(clampedLaneScrollLeft - LANE_COL_WIDTH);
              }
            }}
            onScroll={(event) => {
              const next = Math.min(maxLaneScrollLeft, Math.max(0, event.currentTarget.scrollLeft));
              setLaneScrollLeft(next);
            }}
          >
            <div style={{ height: 1, width: maxLaneTrackWidth }} />
          </div>
        </div>
      ) : null}
      {isLoadingMore ? (
        <p aria-live="polite" className="shrink-0 px-3 py-2 text-xs text-muted-foreground">
          Loading more commits…
        </p>
      ) : null}
    </div>
  );
});
