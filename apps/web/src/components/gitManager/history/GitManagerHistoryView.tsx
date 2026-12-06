import { projectKey } from "@bibcode/client-runtime/state/entities";
import type {
  ContextMenuItem,
  GitManagerBlockedReason,
  GitManagerCommitEntry,
  GitManagerCommitPage,
  GitManagerRefEntry,
  GitManagerRefsSnapshot,
  GitManagerSearchCommitsResult,
  ScopedProjectRef,
} from "@bibcode/contracts";
import { GitManagerOperationError } from "@bibcode/contracts";
import { isClipboardTextWriteSupported, writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { RefreshCwIcon, SearchIcon, XIcon } from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent,
} from "react";

import { DEFAULT_GIT_MANAGER_VIEW_STATE, useGitManagerStore } from "../../../gitManagerStore";
import { readLocalApi } from "../../../localApi";
import { gitManagerEnvironment } from "../../../state/gitManager";
import { useEnvironmentQuery } from "../../../state/query";
import {
  buildCommitMenuItems,
  type GitManagerCommitMenuItemId,
} from "../rewrite/GitManagerCommitContextMenu.logic";
import type { GitManagerCommitDropResolution } from "../rewrite/gitManagerCommitDrag";
import { createCommitLookup, spliceCommitGeneration, mergeCommitDecorations } from "./commitPaging";
import { GitManagerBranchCompareView } from "./GitManagerBranchCompareView";
import { GitManagerCommitDetail } from "./GitManagerCommitDetail";
import { GitManagerCommitList, type GitManagerHistoryScope } from "./GitManagerCommitList";
export type { GitManagerHistoryScope } from "./GitManagerCommitList";
import { Button } from "../../ui/button";
import { RetryButton } from "../../ui/retry-button";
import { LoadingState, RefreshRegion } from "../../ui/loading-state";
import { Skeleton } from "../../ui/skeleton";
import { cn } from "../../../lib/utils";

const HISTORY_PAGE_SIZE = 100;
const SEARCH_DEBOUNCE_MS = 200;
const REFRESH_STATUS = "Refreshing history…";
const COMMIT_LOOKUP_MAX_ENTRIES = 1_000;
const COMMIT_LOOKUP_MAX_MEMORY_BYTES = 32 * 1024 * 1024;
const EMPTY_COMMITS: ReadonlyArray<GitManagerCommitEntry> = Object.freeze([]);
const EMPTY_TIPS: ReadonlyArray<string> = Object.freeze([]);
const EMPTY_CURSORS: ReadonlyArray<string> = Object.freeze([]);
const HISTORY_SCOPE_OPTIONS: ReadonlyArray<{
  readonly value: GitManagerHistoryScope;
  readonly label: string;
}> = Object.freeze([
  { value: "branch", label: "This branch" },
  { value: "all", label: "All branches" },
  { value: "head", label: "HEAD" },
]);
const isGitManagerOperationError = Schema.is(GitManagerOperationError);

export type GitManagerHistoryAction =
  | { readonly _tag: "reset"; readonly sha: string }
  | { readonly _tag: "revert"; readonly sha: string }
  | { readonly _tag: "cherry-pick"; readonly shas: ReadonlyArray<string> }
  | {
      readonly _tag: "squash";
      readonly shas: ReadonlyArray<string>;
      readonly message: string;
    }
  | {
      readonly _tag: "reorder";
      readonly shas: ReadonlyArray<string>;
      readonly insertBeforeSha: string | null;
    }
  | { readonly _tag: "prepare-reorder"; readonly shas: ReadonlyArray<string> }
  | { readonly _tag: "create-branch"; readonly sha: string }
  | { readonly _tag: "create-tag"; readonly sha: string };

export interface GitManagerBranchRefTarget {
  readonly name: string;
  readonly fullName?: string | null | undefined;
  readonly isRemote?: boolean | undefined;
}

function normalizeBranchTarget(
  target: string | GitManagerBranchRefTarget | null | undefined,
): GitManagerBranchRefTarget | null {
  if (target === null || target === undefined) return null;
  return typeof target === "string" ? { name: target } : target;
}

function canonicalBranchFullName(branch: GitManagerRefEntry, isRemote: boolean): string {
  return branch.fullName ?? `refs/${isRemote ? "remotes" : "heads"}/${branch.name}`;
}

function findMatchingBranchEntry(
  refsSnapshot: GitManagerRefsSnapshot,
  target: GitManagerBranchRefTarget,
): { readonly branch: GitManagerRefEntry; readonly isRemote: boolean } | null {
  const expectedRemote =
    target.isRemote !== undefined
      ? target.isRemote
      : target.fullName?.startsWith("refs/remotes/")
        ? true
        : target.fullName?.startsWith("refs/heads/")
          ? false
          : target.name.startsWith("refs/remotes/")
            ? true
            : target.name.startsWith("refs/heads/")
              ? false
              : undefined;

  const targetFullName = target.fullName ?? null;
  if (
    targetFullName !== null &&
    (targetFullName.startsWith("refs/heads/") || targetFullName.startsWith("refs/remotes/"))
  ) {
    if (expectedRemote !== true) {
      const localByFull = refsSnapshot.localBranches.find(
        (branch) => canonicalBranchFullName(branch, false) === targetFullName,
      );
      if (localByFull) return { branch: localByFull, isRemote: false };
    }
    if (expectedRemote !== false) {
      const remoteByFull = refsSnapshot.remoteBranches.find(
        (branch) => canonicalBranchFullName(branch, true) === targetFullName,
      );
      if (remoteByFull) return { branch: remoteByFull, isRemote: true };
    }
    return null;
  }

  if (expectedRemote === true) {
    const remote =
      refsSnapshot.remoteBranches.find((branch) =>
        target.isRemote === undefined && target.name.startsWith("refs/remotes/")
          ? canonicalBranchFullName(branch, true) === target.name || branch.name === target.name
          : branch.name === target.name ||
            (targetFullName !== null && branch.fullName === targetFullName),
      ) ?? null;
    return remote !== null ? { branch: remote, isRemote: true } : null;
  }
  if (expectedRemote === false) {
    const local =
      refsSnapshot.localBranches.find((branch) =>
        target.isRemote === undefined && target.name.startsWith("refs/heads/")
          ? canonicalBranchFullName(branch, false) === target.name || branch.name === target.name
          : branch.name === target.name ||
            (targetFullName !== null && branch.fullName === targetFullName),
      ) ?? null;
    return local !== null ? { branch: local, isRemote: false } : null;
  }
  const byFull =
    refsSnapshot.localBranches.find(
      (branch) => canonicalBranchFullName(branch, false) === target.name,
    ) ?? null;
  if (byFull) return { branch: byFull, isRemote: false };
  const remoteByFull =
    refsSnapshot.remoteBranches.find(
      (branch) => canonicalBranchFullName(branch, true) === target.name,
    ) ?? null;
  if (remoteByFull) return { branch: remoteByFull, isRemote: true };
  const localByName =
    refsSnapshot.localBranches.find((branch) => branch.name === target.name) ?? null;
  if (localByName) return { branch: localByName, isRemote: false };
  const remoteByName =
    refsSnapshot.remoteBranches.find((branch) => branch.name === target.name) ?? null;
  if (remoteByName) return { branch: remoteByName, isRemote: true };
  return null;
}

interface GitManagerHistoryViewProps {
  readonly scope: {
    readonly environmentId: ScopedProjectRef["environmentId"];
    readonly cwd: string;
  };
  readonly projectRef: ScopedProjectRef;
  readonly blockedReasons: ReadonlyArray<GitManagerBlockedReason>;
  readonly branchSyncDisabledReason: string | null;
  readonly rewriteDisabledReason: string | null;
  readonly tagDisabledReason: string | null;
  readonly commitSearchDisabledReason?: string | null | undefined;
  readonly refsSnapshot?: GitManagerRefsSnapshot | null | undefined;
  readonly selectedBranchName?: string | GitManagerBranchRefTarget | null | undefined;
  readonly historyScope?: GitManagerHistoryScope | undefined;
  readonly onHistoryScopeChange?: ((scope: GitManagerHistoryScope) => void) | undefined;
  readonly compareTargetBranch?: string | GitManagerBranchRefTarget | null | undefined;
  readonly branchCompareDisabledReason?: string | null | undefined;
  readonly compareRefreshEpoch?: number | undefined;
  /** Incrementing this counter triggers a fresh history read (for toolbar Refresh). */
  readonly externalRefreshEpoch?: number | undefined;
  readonly openCheckoutFileDisabledReason?: string | null | undefined;
  readonly onCloseCompare?: (() => void) | undefined;
  readonly onOpenCheckoutFile?: ((cwd: string, path: string) => void) | undefined;
  /**
   * The repository generation the panel's refs snapshot last observed. History
   * pages share that counter, so a generation past the loaded pages means a
   * commit landed and, once no first-page read is in flight, the first page is
   * refreshed and spliced. This covers in-app operations while the watcher is
   * degraded and clients without a signal. The panel refreshes refs on every
   * signal change, so this value also reports a change carried by a signal
   * change that History deferred instead of reading.
   */
  readonly repositoryGeneration: number | null;
  /** The live signal generation, or null without a live signal. Each change refreshes the first page. */
  readonly signalGeneration: number | null;
  /**
   * True while a live signal is expected but its first generation has not
   * arrived. The first read waits for it, so one read serves both triggers.
   */
  readonly signalPending: boolean;
  readonly onRefreshRefs?: (() => void) | undefined;
  readonly onAction: (action: GitManagerHistoryAction) => void;
}

interface ResolvedHistoryScope {
  readonly kind: "loading" | "all" | "tips" | "empty";
  readonly pinnedTips: ReadonlyArray<string> | undefined;
  readonly includesNonHead: boolean;
  readonly headOid: string | null;
  readonly branchName: string | null;
  readonly branchIdentity: string | null;
}

function resolveHistoryScopeTips(
  scope: GitManagerHistoryScope,
  refsSnapshot: GitManagerRefsSnapshot | null | undefined,
  selectedBranchName: string | GitManagerBranchRefTarget | null | undefined,
): ResolvedHistoryScope {
  if (refsSnapshot == null) {
    return {
      kind: "loading",
      pinnedTips: undefined,
      includesNonHead: scope === "all",
      headOid: null,
      branchName: null,
      branchIdentity: null,
    };
  }
  if (scope === "all") {
    return {
      kind: "all",
      pinnedTips: undefined,
      includesNonHead: true,
      headOid: null,
      branchName: null,
      branchIdentity: null,
    };
  }
  const currentBranch = refsSnapshot.localBranches.find((branch) => branch.current) ?? null;
  const headSha = currentBranch?.tipSha ?? refsSnapshot.detachedSha ?? null;
  if (scope === "head") {
    return headSha === null
      ? {
          kind: "empty",
          pinnedTips: EMPTY_TIPS,
          includesNonHead: false,
          headOid: null,
          branchName: refsSnapshot.headRef,
          branchIdentity: refsSnapshot.headRef,
        }
      : {
          kind: "tips",
          pinnedTips: [headSha],
          includesNonHead: false,
          headOid: headSha,
          branchName: currentBranch?.name ?? null,
          branchIdentity: currentBranch?.fullName ?? currentBranch?.name ?? null,
        };
  }
  const normalizedTarget = normalizeBranchTarget(selectedBranchName);
  const matchedTarget =
    normalizedTarget !== null ? findMatchingBranchEntry(refsSnapshot, normalizedTarget) : null;
  if (normalizedTarget !== null && matchedTarget === null) {
    const missingIdentity =
      normalizedTarget.fullName ??
      `${normalizedTarget.isRemote === true ? "remote" : normalizedTarget.isRemote === false ? "local" : "branch"}:${normalizedTarget.name}`;
    return {
      kind: "empty",
      pinnedTips: EMPTY_TIPS,
      includesNonHead: false,
      headOid: null,
      branchName: normalizedTarget.name,
      branchIdentity: `missing:${missingIdentity}`,
    };
  }
  const targetBranch = matchedTarget?.branch ?? currentBranch;
  const targetIsRemote = matchedTarget?.isRemote ?? false;
  if (targetBranch === null) {
    return refsSnapshot.detachedSha === null
      ? {
          kind: "empty",
          pinnedTips: EMPTY_TIPS,
          includesNonHead: false,
          headOid: null,
          branchName: refsSnapshot.headRef,
          branchIdentity: refsSnapshot.headRef,
        }
      : {
          kind: "tips",
          pinnedTips: [refsSnapshot.detachedSha],
          includesNonHead: false,
          headOid: refsSnapshot.detachedSha,
          branchName: null,
          branchIdentity: null,
        };
  }
  const upstreamEntry =
    targetBranch.upstream === null
      ? null
      : (refsSnapshot.remoteBranches.find((branch) => branch.name === targetBranch.upstream) ??
        refsSnapshot.localBranches.find((branch) => branch.name === targetBranch.upstream) ??
        null);
  const pinnedTips =
    upstreamEntry !== null && upstreamEntry.tipSha !== targetBranch.tipSha
      ? [targetBranch.tipSha, upstreamEntry.tipSha]
      : [targetBranch.tipSha];
  const includesNonHead =
    targetIsRemote ||
    !targetBranch.current ||
    refsSnapshot.headRef === null ||
    targetBranch.behind > 0 ||
    (upstreamEntry !== null &&
      upstreamEntry.tipSha !== targetBranch.tipSha &&
      targetBranch.ahead === 0);
  return {
    kind: "tips",
    pinnedTips,
    includesNonHead,
    headOid: targetBranch.tipSha,
    branchName: targetBranch.name,
    branchIdentity:
      targetBranch.fullName ?? `${targetIsRemote ? "remote" : "local"}:${targetBranch.name}`,
  };
}

interface HistorySearchState {
  readonly sessionKey: string | null;
  readonly refreshVersion: number;
  readonly commits: ReadonlyArray<GitManagerCommitEntry>;
  readonly nextCursor: string | null;
  readonly exhausted: boolean;
  readonly processedCursors: ReadonlyArray<string>;
  readonly processedResult: GitManagerSearchCommitsResult | null;
}

function emptySearchState(): HistorySearchState {
  return {
    sessionKey: null,
    refreshVersion: 0,
    commits: EMPTY_COMMITS,
    nextCursor: null,
    exhausted: false,
    processedCursors: EMPTY_CURSORS,
    processedResult: null,
  };
}

/** What the current first-page read accounts for; advanced during render. */
interface FirstPageRefresh {
  /** Monotonic first-page read number, null until the first read is decided. */
  readonly sequence: number | null;
  /** The signal generation the current read accounts for. */
  readonly signalGeneration: number | null;
  /** The newest repository generation that requested a read. */
  readonly repositoryGeneration: number | null;
  /**
   * The next signal change is expected to repeat what the current read covers:
   * the watcher's echo of a repository-triggered read, or the server's first
   * signature after generation 0. It defers to the repository generation
   * instead of reading.
   */
  readonly deferNextSignal: boolean;
}

/**
 * Local query-cache identity for History reads: unique per mounted view and
 * never reused, so a refresh can never be answered from an earlier read.
 */
function historyRefreshCacheKey(viewId: string, sequence: number): string {
  return `${viewId}${sequence}`;
}

const SENTENCE_END = /[.!?…]$/;

/** Ends a failure cause as a sentence, so the banner's next sentence reads correctly. */
function asSentence(text: string): string {
  const trimmed = text.trimEnd();
  return SENTENCE_END.test(trimmed) ? trimmed : `${trimmed}.`;
}

interface HistoryPagesState {
  readonly generation: number | null;
  readonly pinnedTips: ReadonlyArray<string>;
  readonly commits: ReadonlyArray<GitManagerCommitEntry>;
  readonly nextOffset: number | null;
  readonly exhausted: boolean;
  readonly degradedToAllPaging: boolean;
  readonly processedFirstPage: GitManagerCommitPage | null;
  readonly retainedRefresh: {
    /** The first-page response that captured this batch; the batch runs only while it is current. */
    readonly firstPage: GitManagerCommitPage;
    readonly pinnedTips: ReadonlyArray<string>;
    readonly offsets: ReadonlyArray<number>;
    readonly refreshCacheKey: string;
  } | null;
}

function emptyHistoryPages(): HistoryPagesState {
  return {
    generation: null,
    pinnedTips: EMPTY_TIPS,
    commits: EMPTY_COMMITS,
    nextOffset: null,
    exhausted: false,
    degradedToAllPaging: false,
    processedFirstPage: null,
    retainedRefresh: null,
  };
}

function pageSignature(page: GitManagerCommitPage | null, requestOffset = 0): string | null {
  if (page === null) return null;
  return [
    requestOffset,
    page.generation,
    page.nextOffset ?? "end",
    page.exhausted ? 1 : 0,
    page.degradedToAllPaging ? 1 : 0,
    page.pinnedTips.join(","),
    page.commits.length,
    page.commits[0]?.sha ?? "empty",
    page.commits.at(-1)?.sha ?? "empty",
    JSON.stringify(page.commits.map((commit) => commit.decorations)),
  ].join(":");
}

function historyFromFirstPage(page: GitManagerCommitPage): HistoryPagesState {
  return {
    generation: page.generation,
    pinnedTips: page.pinnedTips,
    commits: page.commits,
    nextOffset: page.nextOffset,
    exhausted: page.exhausted,
    degradedToAllPaging: page.degradedToAllPaging,
    processedFirstPage: page,
    retainedRefresh: null,
  };
}

function appendUniqueCommits(
  loaded: ReadonlyArray<GitManagerCommitEntry>,
  incoming: ReadonlyArray<GitManagerCommitEntry>,
): ReadonlyArray<GitManagerCommitEntry> {
  const loadedShas = new Set(loaded.map((commit) => commit.sha));
  const additions = incoming.filter((commit) => {
    if (loadedShas.has(commit.sha)) return false;
    loadedShas.add(commit.sha);
    return true;
  });
  return additions.length === 0 ? loaded : [...loaded, ...additions];
}

function isGitManagerErrorCode(
  result: AsyncResult.AsyncResult<unknown, unknown>,
  code: string,
): boolean {
  if (result._tag !== "Failure") return false;
  const failure = Cause.squash(result.cause);
  return isGitManagerOperationError(failure) && failure.code === code;
}

function isTipsUnresolvableFailure(result: AsyncResult.AsyncResult<unknown, unknown>): boolean {
  return isGitManagerErrorCode(result, "history-tips-unresolvable");
}

function isSearchCursorExpiredFailure(result: AsyncResult.AsyncResult<unknown, unknown>): boolean {
  return isGitManagerErrorCode(result, "search-cursor-expired");
}

export const GitManagerHistoryView = memo(function GitManagerHistoryView({
  scope,
  projectRef,
  blockedReasons,
  branchSyncDisabledReason,
  rewriteDisabledReason,
  tagDisabledReason,
  commitSearchDisabledReason = null,
  refsSnapshot,
  selectedBranchName = null,
  historyScope: controlledHistoryScope,
  onHistoryScopeChange,
  compareTargetBranch = null,
  branchCompareDisabledReason = null,
  compareRefreshEpoch,
  externalRefreshEpoch = 0,
  openCheckoutFileDisabledReason = null,
  onCloseCompare,
  onOpenCheckoutFile,
  repositoryGeneration,
  signalGeneration,
  signalPending,
  onRefreshRefs,
  onAction,
}: GitManagerHistoryViewProps) {
  const { environmentId, cwd } = scope;
  const projectEnvironmentId = projectRef.environmentId;
  const projectId = projectRef.projectId;
  const storeKey = projectKey(projectRef);
  const viewId = useId();
  const searchInputId = useId();
  const searchDisabledHintId = useId();
  const [uncontrolledHistoryScope, setUncontrolledHistoryScope] =
    useState<GitManagerHistoryScope>("branch");
  const historyScope = controlledHistoryScope ?? uncontrolledHistoryScope;
  const updateHistoryScope = useCallback(
    (nextScope: GitManagerHistoryScope) => {
      setUncontrolledHistoryScope(nextScope);
      onHistoryScopeChange?.(nextScope);
    },
    [onHistoryScopeChange],
  );
  const [draftQuery, setDraftQuery] = useState("");
  const [committedQuery, setCommittedQuery] = useState("");
  const [searchCursor, setSearchCursor] = useState<string | null>(null);
  const [searchEpoch, setSearchEpoch] = useState(0);
  const [searchRefreshVersion, setSearchRefreshVersion] = useState(0);
  const [searchState, setSearchState] = useState<HistorySearchState>(emptySearchState);
  const searchStateRef = useRef(searchState);
  const [pages, setPages] = useState<HistoryPagesState>(emptyHistoryPages);
  // The page the user asked for; persisted cursors load without it.
  const [loadingOffset, setLoadingOffset] = useState<number | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [refreshEpoch, setRefreshEpoch] = useState(0);
  // The last next-page request whose pinned tips no longer resolved.
  const [tipsResetRequest, setTipsResetRequest] = useState<string | null>(null);
  const [refresh, setRefresh] = useState<FirstPageRefresh>(() => ({
    sequence: signalPending ? null : 0,
    signalGeneration,
    repositoryGeneration: null,
    deferNextSignal: signalGeneration === 0,
  }));
  // Every `setPages` writes this first, so callbacks and later effects in the
  // same flush read the latest pages.
  const pagesRef = useRef(pages);
  const processedNextPageSignatureRef = useRef<string | null>(null);
  // An explicit refresh is pending while `refreshEpoch` is ahead of this.
  const consumedRefreshEpochRef = useRef(0);
  const handledTipsResetRequestRef = useRef<string | null>(null);
  const retainedSequenceRef = useRef(0);
  const [commitLookup] = useState(() =>
    createCommitLookup<GitManagerCommitEntry>(
      COMMIT_LOOKUP_MAX_ENTRIES,
      COMMIT_LOOKUP_MAX_MEMORY_BYTES,
    ),
  );

  const selectSelectedCommitSha = useCallback(
    (state: ReturnType<typeof useGitManagerStore.getState>) =>
      state.byProjectKey[storeKey]?.selectedCommitSha ??
      DEFAULT_GIT_MANAGER_VIEW_STATE.selectedCommitSha,
    [storeKey],
  );
  const selectSelectedFilePath = useCallback(
    (state: ReturnType<typeof useGitManagerStore.getState>) =>
      state.byProjectKey[storeKey]?.selectedFilePath ??
      DEFAULT_GIT_MANAGER_VIEW_STATE.selectedFilePath,
    [storeKey],
  );
  const selectMultiCommitSelection = useCallback(
    (state: ReturnType<typeof useGitManagerStore.getState>) =>
      state.byProjectKey[storeKey]?.multiCommitSelection ??
      DEFAULT_GIT_MANAGER_VIEW_STATE.multiCommitSelection,
    [storeKey],
  );
  const selectLoadedPageCursors = useCallback(
    (state: ReturnType<typeof useGitManagerStore.getState>) =>
      state.byProjectKey[storeKey]?.loadedPageCursors ??
      DEFAULT_GIT_MANAGER_VIEW_STATE.loadedPageCursors,
    [storeKey],
  );
  const selectScrollAnchor = useCallback(
    (state: ReturnType<typeof useGitManagerStore.getState>) =>
      state.byProjectKey[storeKey]?.scrollAnchor ?? DEFAULT_GIT_MANAGER_VIEW_STATE.scrollAnchor,
    [storeKey],
  );
  const selectedCommitSha = useGitManagerStore(selectSelectedCommitSha);
  const selectedFilePath = useGitManagerStore(selectSelectedFilePath);
  const multiCommitSelection = useGitManagerStore(selectMultiCommitSelection);
  const loadedPageCursors = useGitManagerStore(selectLoadedPageCursors);
  const scrollAnchor = useGitManagerStore(selectScrollAnchor);
  const setSelectedCommit = useGitManagerStore((state) => state.setSelectedCommit);
  const setSelectedFile = useGitManagerStore((state) => state.setSelectedFile);
  const setMultiCommitSelection = useGitManagerStore((state) => state.setMultiCommitSelection);
  const setLoadedPageCount = useGitManagerStore((state) => state.setLoadedPageCount);
  const setLoadedPageCursors = useGitManagerStore((state) => state.setLoadedPageCursors);
  const setScrollAnchor = useGitManagerStore((state) => state.setScrollAnchor);
  const resolvedScope = useMemo(
    () => resolveHistoryScopeTips(historyScope, refsSnapshot, selectedBranchName),
    [historyScope, refsSnapshot, selectedBranchName],
  );
  const scopedPinnedTips = resolvedScope.pinnedTips;
  const pinnedTipsKey = scopedPinnedTips === undefined ? "all" : scopedPinnedTips.join(",");
  const selectedBranchKey =
    typeof selectedBranchName === "string"
      ? selectedBranchName
      : selectedBranchName
        ? (selectedBranchName.fullName ??
          `${selectedBranchName.isRemote ? "remote" : "local"}:${selectedBranchName.name}`)
        : "";
  const scopeBaseKey = `${cwd}\u0000${historyScope}\u0000${selectedBranchKey}`;
  const isDetachedScope = resolvedScope.kind === "tips" && resolvedScope.branchName === null;
  const [activeCheckout, setActiveCheckout] = useState<{
    readonly scopeGroupKey: string;
    readonly scopeBaseKey: string;
    readonly kind: ResolvedHistoryScope["kind"];
    readonly detachedAnchorOid: string | null;
  }>(() => {
    const initialDetachedAnchor = isDetachedScope ? resolvedScope.headOid : null;
    const initialIdentity =
      resolvedScope.kind === "loading"
        ? "loading"
        : resolvedScope.kind === "all"
          ? "all"
          : resolvedScope.kind === "empty"
            ? resolvedScope.branchIdentity?.startsWith("missing:")
              ? resolvedScope.branchIdentity
              : `unborn:${resolvedScope.branchName ?? ""}`
            : resolvedScope.branchIdentity !== null
              ? `branch:${resolvedScope.branchIdentity}`
              : `detached:${initialDetachedAnchor ?? ""}`;
    return {
      scopeGroupKey: `${scopeBaseKey}\u0000${initialIdentity}`,
      scopeBaseKey,
      kind: resolvedScope.kind,
      detachedAnchorOid: initialDetachedAnchor,
    };
  });
  const nextDetachedAnchor = !isDetachedScope
    ? null
    : resolvedScope.headOid !== null &&
        (resolvedScope.headOid === activeCheckout.detachedAnchorOid ||
          pages.commits.some((commit) => commit.sha === resolvedScope.headOid))
      ? activeCheckout.detachedAnchorOid
      : resolvedScope.headOid;
  const checkoutIdentity =
    resolvedScope.kind === "loading"
      ? "loading"
      : resolvedScope.kind === "all"
        ? "all"
        : resolvedScope.kind === "empty"
          ? resolvedScope.branchIdentity?.startsWith("missing:")
            ? resolvedScope.branchIdentity
            : `unborn:${resolvedScope.branchName ?? ""}`
          : resolvedScope.branchIdentity !== null
            ? `branch:${resolvedScope.branchIdentity}`
            : `detached:${nextDetachedAnchor ?? ""}`;
  const scopeGroupKey = `${scopeBaseKey}\u0000${checkoutIdentity}`;
  const activeScopeGroupKey = activeCheckout.scopeGroupKey;
  const isSearchActive = commitSearchDisabledReason === null && committedQuery.length > 0;
  const nonHeadDragDisabledReason =
    historyScope === "branch" && resolvedScope.includesNonHead
      ? "History rewriting is disabled because this scope includes non-HEAD commits. Switch to HEAD to rewrite commits."
      : null;
  const scopeDragDisabledReason =
    resolvedScope.kind === "empty"
      ? resolvedScope.branchIdentity?.startsWith("missing:")
        ? `History rewriting is disabled because branch ${resolvedScope.branchName ?? ""} is no longer available.`
        : "History rewriting is disabled because this branch has no commits yet."
      : nonHeadDragDisabledReason;
  const effectiveDragRewriteDisabledReason =
    rewriteDisabledReason ??
    (isSearchActive
      ? "History rewriting is disabled while commit search is active."
      : historyScope === "all"
        ? "History rewriting is disabled in All branches view."
        : scopeDragDisabledReason);

  const loadedPageCursorsRef = useRef(loadedPageCursors);
  useLayoutEffect(() => {
    loadedPageCursorsRef.current = loadedPageCursors;
  }, [loadedPageCursors]);

  // Advance the first-page read from the triggers during render (React's
  // "store information from previous renders" pattern), so a new read starts in
  // the same commit that observes the trigger. The first read waits until the
  // signal's availability is known; after that every signal change starts a
  // read unless it is deferred (see `deferNextSignal`). Deferring is safe: the
  // panel re-reads refs on every signal change, so a real change still arrives
  // as a repository generation past the loaded pages.
  let firstPageRefresh = refresh;
  if (scopeGroupKey !== activeScopeGroupKey) {
    setActiveCheckout({
      scopeGroupKey,
      scopeBaseKey,
      kind: resolvedScope.kind,
      detachedAnchorOid: nextDetachedAnchor,
    });
    const reset = emptyHistoryPages();
    setPages(reset);
    setLoadingOffset(null);
    setTipsResetRequest(null);
    commitLookup.clear();
    setSearchState(emptySearchState());
    setSearchCursor(null);
    setSearchEpoch((epoch) => epoch + 1);
    if (firstPageRefresh.sequence !== null) {
      firstPageRefresh = { ...firstPageRefresh, sequence: firstPageRefresh.sequence + 1 };
    }
  }
  const syncedCheckoutRef = useRef(activeCheckout);
  const resetCursorsAfterScopeChangeRef = useRef(false);
  useLayoutEffect(() => {
    if (syncedCheckoutRef.current.scopeGroupKey === activeCheckout.scopeGroupKey) return;
    const previousCheckout = syncedCheckoutRef.current;
    syncedCheckoutRef.current = activeCheckout;
    pagesRef.current = pages;
    processedNextPageSignatureRef.current = null;
    handledTipsResetRequestRef.current = null;
    searchStateRef.current = searchState;
    const fromLoadingOnly =
      previousCheckout.kind === "loading" &&
      activeCheckout.kind !== "empty" &&
      previousCheckout.scopeBaseKey === activeCheckout.scopeBaseKey;
    if (!fromLoadingOnly) {
      loadedPageCursorsRef.current = [];
      resetCursorsAfterScopeChangeRef.current = true;
      const currentProjectRef = {
        environmentId: projectEnvironmentId,
        projectId,
      } as ScopedProjectRef;
      setLoadedPageCursors(currentProjectRef, []);
      setLoadedPageCount(currentProjectRef, 0);
      setMultiCommitSelection(currentProjectRef, []);
    }
  }, [
    activeCheckout,
    pages,
    projectEnvironmentId,
    projectId,
    searchState,
    setLoadedPageCount,
    setLoadedPageCursors,
    setMultiCommitSelection,
  ]);
  if (firstPageRefresh.sequence === null) {
    if (!signalPending) {
      firstPageRefresh = {
        ...firstPageRefresh,
        sequence: 0,
        signalGeneration,
        deferNextSignal: signalGeneration === 0,
      };
    }
  } else if (signalGeneration !== null && signalGeneration !== firstPageRefresh.signalGeneration) {
    firstPageRefresh = firstPageRefresh.deferNextSignal
      ? { ...firstPageRefresh, signalGeneration, deferNextSignal: false }
      : { ...firstPageRefresh, sequence: firstPageRefresh.sequence + 1, signalGeneration };
  }
  if (firstPageRefresh !== refresh) setRefresh(firstPageRefresh);
  const firstPageSequence = firstPageRefresh.sequence;
  const firstPageRequestMeta = useMemo(
    () => ({
      scopeGroupKey,
      atom:
        firstPageSequence === null || resolvedScope.kind === "empty"
          ? null
          : gitManagerEnvironment.getHistoryFirstPage({
              environmentId,
              input: {
                cwd,
                ...(refsSnapshot == null
                  ? {}
                  : {
                      historyScope,
                      ...(scopedPinnedTips === undefined ? {} : { pinnedTips: scopedPinnedTips }),
                    }),
                limit: HISTORY_PAGE_SIZE,
                refreshCacheKey: historyRefreshCacheKey(viewId, firstPageSequence),
              },
            }),
    }),
    [
      cwd,
      environmentId,
      firstPageSequence,
      historyScope,
      refsSnapshot,
      resolvedScope.kind,
      scopeGroupKey,
      scopedPinnedTips,
      viewId,
    ],
  );
  const firstPageAtom = firstPageRequestMeta.atom;
  const firstPageQuery = useEnvironmentQuery(firstPageAtom);
  const refreshFirstPage = firstPageQuery.refresh;
  const revalidateFirstPage = firstPageQuery.revalidate;
  const firstPage = firstPageQuery.data;

  useEffect(() => {
    const trimmed = draftQuery.trim();
    if (trimmed.length === 0) return;
    const timer = globalThis.setTimeout(() => {
      setCommittedQuery((prev) => (prev === trimmed ? prev : trimmed));
      setSearchCursor(null);
    }, SEARCH_DEBOUNCE_MS);
    return () => globalThis.clearTimeout(timer);
  }, [draftQuery]);

  const searchSessionKey = isSearchActive
    ? `${scopeGroupKey}\u0000${pinnedTipsKey}\u0000${committedQuery}\u0000${searchEpoch}`
    : null;
  const searchRequestMeta = useMemo(
    () => ({
      sessionKey: searchSessionKey,
      refreshVersion: searchRefreshVersion,
      cursorKey: `${searchRefreshVersion}:${searchCursor ?? "__initial__"}`,
      atom:
        searchSessionKey === null || resolvedScope.kind === "empty"
          ? null
          : gitManagerEnvironment.searchCommits({
              environmentId,
              input: {
                cwd,
                query: committedQuery,
                ...(scopedPinnedTips === undefined ? {} : { pinnedTips: scopedPinnedTips }),
                ...(searchCursor === null ? {} : { cursor: searchCursor }),
                limit: HISTORY_PAGE_SIZE,
                refreshCacheKey: `${viewId}:s:${searchSessionKey}:${searchRefreshVersion}:${searchCursor ?? "0"}`,
              },
            }),
    }),
    [
      committedQuery,
      cwd,
      environmentId,
      resolvedScope.kind,
      scopedPinnedTips,
      searchCursor,
      searchRefreshVersion,
      searchSessionKey,
      viewId,
    ],
  );
  const searchQuery = useEnvironmentQuery(searchRequestMeta.atom);
  const searchData = searchQuery.data;
  useEffect(() => {
    if (
      searchData === null ||
      searchQuery.isPending ||
      searchRequestMeta.sessionKey === null ||
      searchRequestMeta.sessionKey !== searchSessionKey
    ) {
      return;
    }
    const current = searchStateRef.current;
    const isSameSession = current.sessionKey === searchSessionKey;
    const isFreshRefresh =
      isSameSession && current.refreshVersion !== searchRequestMeta.refreshVersion;
    if (
      isSameSession &&
      !isFreshRefresh &&
      current.processedCursors.includes(searchRequestMeta.cursorKey)
    ) {
      return;
    }
    for (const commit of searchData.commits) commitLookup.set(commit);
    const shouldAppend = isSameSession && !isFreshRefresh;
    const nextCommits = shouldAppend
      ? appendUniqueCommits(current.commits, searchData.commits)
      : searchData.commits;
    const nextState: HistorySearchState = {
      sessionKey: searchSessionKey,
      refreshVersion: searchRequestMeta.refreshVersion,
      commits: nextCommits,
      nextCursor: searchData.nextCursor,
      exhausted: searchData.exhausted,
      processedCursors: shouldAppend
        ? [...current.processedCursors, searchRequestMeta.cursorKey]
        : [searchRequestMeta.cursorKey],
      processedResult: searchData,
    };
    searchStateRef.current = nextState;
    setSearchState(nextState);
  }, [
    commitLookup,
    searchData,
    searchQuery.isPending,
    searchRequestMeta.cursorKey,
    searchRequestMeta.refreshVersion,
    searchRequestMeta.sessionKey,
    searchSessionKey,
  ]);
  // A repository generation past everything loaded or returned (the loaded
  // pages lag the latest response by one effect) refreshes once no first-page
  // read is in flight. Each repository generation requests at most one read.
  const loadedGeneration = Math.max(pages.generation ?? -1, firstPage?.generation ?? -1);
  if (
    firstPageSequence !== null &&
    !firstPageQuery.emission.waiting &&
    loadedGeneration >= 0 &&
    repositoryGeneration !== null &&
    repositoryGeneration > loadedGeneration &&
    repositoryGeneration !== firstPageRefresh.repositoryGeneration
  ) {
    setRefresh({
      ...firstPageRefresh,
      sequence: firstPageSequence + 1,
      repositoryGeneration,
      deferNextSignal: signalGeneration !== null,
    });
  }

  // Pages loaded before a remount reload one after another. A failed page stays
  // the current request, so its cached failure is shown instead of asked again.
  const persistedNextOffset =
    pages.nextOffset !== null && !pages.exhausted && loadedPageCursors.includes(pages.nextOffset)
      ? pages.nextOffset
      : null;
  const pageLoadOffset = loadingOffset ?? persistedNextOffset;
  const nextPageAtom = useMemo(() => {
    if (pageLoadOffset === null || resolvedScope.kind === "empty") return null;
    const pinnedTips = pages.pinnedTips.length > 0 ? pages.pinnedTips : scopedPinnedTips;
    return gitManagerEnvironment.getCommits({
      environmentId,
      input: {
        cwd,
        offset: pageLoadOffset,
        limit: HISTORY_PAGE_SIZE,
        // The commit detail shows changedFilesOmitted, so a huge first commit may be cut.
        fitFirstCommit: true,
        ...(pinnedTips !== undefined && pinnedTips.length > 0 ? { pinnedTips } : {}),
      },
    });
  }, [cwd, environmentId, pageLoadOffset, pages.pinnedTips, resolvedScope.kind, scopedPinnedTips]);
  const nextPageQuery = useEnvironmentQuery(nextPageAtom);
  const nextPage = nextPageQuery.data;
  const retryNextPage = nextPageQuery.refresh;
  const nextPageSignature = useMemo(
    () => pageSignature(nextPage, pageLoadOffset ?? 0),
    [nextPage, pageLoadOffset],
  );
  const nextPageTipsUnresolvable = isTipsUnresolvableFailure(nextPageQuery.emission);
  const nextPageFailed =
    pageLoadOffset !== null && nextPageQuery.error !== null && !nextPageQuery.emission.waiting;
  const isLoadingMore = pageLoadOffset !== null && !nextPageFailed;
  const loadMoreError = nextPageFailed && !nextPageTipsUnresolvable ? nextPageQuery.error : null;
  // Pinned tips that no longer resolve restart history from the first page,
  // once per failed request (adjusted while rendering).
  const nextPageRequest = `${pageLoadOffset}:${pages.pinnedTips.join(",")}`;
  if (nextPageFailed && nextPageTipsUnresolvable && tipsResetRequest !== nextPageRequest) {
    setTipsResetRequest(nextPageRequest);
    setRefreshEpoch(refreshEpoch + 1);
    setLoadingOffset(null);
  }

  const retainedRefresh = pages.retainedRefresh;
  const retainedAtom = useMemo(
    () =>
      retainedRefresh === null || retainedRefresh.firstPage !== firstPage
        ? null
        : gitManagerEnvironment.getRetainedCommitPages({
            environmentId,
            input: {
              cwd,
              pinnedTips: retainedRefresh.pinnedTips,
              offsets: retainedRefresh.offsets,
              limit: HISTORY_PAGE_SIZE,
              refreshCacheKey: retainedRefresh.refreshCacheKey,
            },
          }),
    [cwd, environmentId, firstPage, retainedRefresh],
  );
  const retainedQuery = useEnvironmentQuery(retainedAtom);
  const retainedPages = retainedQuery.data;
  useEffect(() => {
    if (retainedPages === null || retainedQuery.emission.waiting) return;
    const current = pagesRef.current;
    const commits = mergeCommitDecorations(
      current.commits,
      retainedPages.flatMap((page) =>
        current.generation === null || page.generation >= current.generation ? page.commits : [],
      ),
    );
    if (commits === current.commits) return;
    for (const commit of commits) commitLookup.set(commit);
    const next = { ...current, commits };
    pagesRef.current = next;
    setPages(next);
  }, [commitLookup, retainedPages, retainedQuery.emission.waiting]);

  // Runs before the first-page effect below, which consumes the refresh.
  useEffect(() => {
    if (tipsResetRequest === null || handledTipsResetRequestRef.current === tipsResetRequest) {
      return;
    }
    handledTipsResetRequestRef.current = tipsResetRequest;
    const currentProjectRef = {
      environmentId: projectEnvironmentId,
      projectId,
    } as ScopedProjectRef;
    setLoadedPageCursors(currentProjectRef, []);
    setLoadedPageCount(currentProjectRef, 0);
    revalidateFirstPage();
  }, [
    projectEnvironmentId,
    projectId,
    revalidateFirstPage,
    setLoadedPageCount,
    setLoadedPageCursors,
    tipsResetRequest,
  ]);

  useEffect(() => {
    const page = firstPage;
    if (page === null) return;
    if (firstPageRequestMeta.scopeGroupKey !== activeScopeGroupKey) return;
    const current = pagesRef.current;
    const explicitRefresh = refreshEpoch !== consumedRefreshEpochRef.current;
    if (current.processedFirstPage === page && !explicitRefresh) {
      return;
    }
    if (current.generation === null || page.generation >= current.generation) {
      for (const commit of page.commits) commitLookup.set(commit);
    }

    let next: HistoryPagesState;
    let resetCursors = false;
    let preserveStoredCursors = false;
    if (explicitRefresh || current.generation === null || current.commits.length === 0) {
      next = historyFromFirstPage(page);
      resetCursors = true;
      preserveStoredCursors =
        current.generation === null && !explicitRefresh && !resetCursorsAfterScopeChangeRef.current;
      resetCursorsAfterScopeChangeRef.current = false;
    } else if (page.generation < current.generation) {
      // A first page that resolved behind the loaded generation is a stale
      // in-flight response (an older read completing after a newer one).
      // Record it as seen without letting it regress the tip or the counter;
      // the newer page already holds the post-mutation history.
      next = { ...current, processedFirstPage: page };
    } else if (page.generation !== current.generation) {
      const spliced = spliceCommitGeneration({
        loaded: current.commits,
        incoming: page.commits,
        pinnedTips: current.pinnedTips,
      });
      if (current.degradedToAllPaging || page.degradedToAllPaging) {
        next = historyFromFirstPage(page);
        resetCursors = true;
      } else {
        next = {
          ...current,
          generation: page.generation,
          commits: spliced.commits,
          processedFirstPage: page,
        };
      }
    } else {
      next = {
        ...current,
        commits: mergeCommitDecorations(current.commits, page.commits),
        processedFirstPage: page,
      };
    }

    if (!resetCursors && current.generation !== null && page.generation >= current.generation) {
      const sameTips =
        page.pinnedTips.length === current.pinnedTips.length &&
        page.pinnedTips.every((tip, index) => tip === current.pinnedTips[index]);
      const refreshedShas = new Set(page.commits.map((commit) => commit.sha));
      const coversLoadedHistory = current.commits.every((commit) => refreshedShas.has(commit.sha));
      const offsets = coversLoadedHistory
        ? []
        : (loadedPageCursorsRef.current.length === 0 ? [0] : loadedPageCursorsRef.current).filter(
            (offset) => offset !== 0 || !sameTips,
          );
      // Capture the loaded pages when a fresh server response completes. This
      // snapshot stays fixed while the user loads more pages or refs catch up.
      let retained: HistoryPagesState["retainedRefresh"] = null;
      if (offsets.length > 0) {
        retainedSequenceRef.current += 1;
        retained = {
          firstPage: page,
          pinnedTips: current.pinnedTips,
          offsets,
          refreshCacheKey: historyRefreshCacheKey(viewId, retainedSequenceRef.current),
        };
      }
      next = { ...next, retainedRefresh: retained };
    }
    consumedRefreshEpochRef.current = refreshEpoch;
    pagesRef.current = next;
    setPages(next);
    if (resetCursors) {
      const currentProjectRef = {
        environmentId: projectEnvironmentId,
        projectId,
      } as ScopedProjectRef;
      const cursors =
        preserveStoredCursors && loadedPageCursorsRef.current.length > 0
          ? loadedPageCursorsRef.current
          : [0];
      setLoadedPageCursors(currentProjectRef, cursors);
      setLoadedPageCount(currentProjectRef, cursors.length);
    }
  }, [
    activeScopeGroupKey,
    commitLookup,
    firstPage,
    firstPageRequestMeta.scopeGroupKey,
    projectEnvironmentId,
    projectId,
    refreshEpoch,
    setLoadedPageCount,
    setLoadedPageCursors,
    viewId,
  ]);

  useEffect(() => {
    if (pageLoadOffset === null || nextPageSignature === null) return;
    if (processedNextPageSignatureRef.current === nextPageSignature) return;
    const page = nextPage;
    if (page === null) return;
    processedNextPageSignatureRef.current = nextPageSignature;
    for (const commit of page.commits) commitLookup.set(commit);

    const current = pagesRef.current;
    const next: HistoryPagesState = {
      ...current,
      commits: appendUniqueCommits(current.commits, page.commits),
      nextOffset: page.nextOffset,
      exhausted: page.exhausted,
      degradedToAllPaging: current.degradedToAllPaging || page.degradedToAllPaging,
    };
    pagesRef.current = next;
    setPages(next);
    setLoadingOffset(null);
    const currentCursors = loadedPageCursorsRef.current;
    const nextCursors = currentCursors.includes(pageLoadOffset)
      ? currentCursors
      : [...currentCursors, pageLoadOffset];
    const currentProjectRef = {
      environmentId: projectEnvironmentId,
      projectId,
    } as ScopedProjectRef;
    setLoadedPageCursors(currentProjectRef, nextCursors);
    setLoadedPageCount(currentProjectRef, nextCursors.length);
  }, [
    commitLookup,
    nextPage,
    nextPageSignature,
    pageLoadOffset,
    projectEnvironmentId,
    projectId,
    setLoadedPageCount,
    setLoadedPageCursors,
  ]);

  const activeCommits = isSearchActive
    ? searchState.sessionKey === searchSessionKey
      ? searchState.commits
      : EMPTY_COMMITS
    : pages.commits;
  const loadedCommitIndex = useMemo(
    () => new Map(activeCommits.map((commit) => [commit.sha, commit])),
    [activeCommits],
  );
  const visibleMultiCommitSelection = useMemo(
    () => multiCommitSelection.filter((sha) => loadedCommitIndex.has(sha)),
    [loadedCommitIndex, multiCommitSelection],
  );
  // A failed first page outranks a failed retained batch: its successful retry
  // captures a fresh batch. Retrying keeps the failure visible until it settles.
  const refreshFailure =
    pages.commits.length > 0 && firstPageQuery.error !== null
      ? {
          cause: firstPageQuery.error,
          retrying: firstPageQuery.emission.waiting,
          retry: refreshFirstPage,
        }
      : retainedQuery.error !== null
        ? {
            cause: retainedQuery.error,
            retrying: retainedQuery.emission.waiting,
            retry: retainedQuery.refresh,
          }
        : null;
  const selectedSha = selectedCommitSha ?? scrollAnchor;
  const selectedCommit =
    (selectedSha === null ? null : loadedCommitIndex.get(selectedSha)) ?? activeCommits[0] ?? null;
  const effectiveSelectedSha = selectedCommit?.sha ?? null;
  const effectiveSelectedFilePath =
    selectedCommit === null
      ? null
      : selectedFilePath !== null && selectedCommit.changedFiles.includes(selectedFilePath)
        ? selectedFilePath
        : (selectedCommit.changedFiles[0] ?? null);

  // The retained pages are reread too: the line stays until both reads settle.
  const rereading = isSearchActive
    ? searchQuery.isPending
    : firstPageQuery.isPending || retainedQuery.isPending;
  const displayedListSettled = isSearchActive
    ? !searchQuery.isPending && searchState.sessionKey === searchSessionKey
    : !firstPageQuery.isPending && !retainedQuery.isPending && pages.processedFirstPage !== null;

  useEffect(() => {
    if (!displayedListSettled) return;
    if (visibleMultiCommitSelection.length === multiCommitSelection.length) return;
    setMultiCommitSelection(
      {
        environmentId: projectEnvironmentId,
        projectId,
      } as ScopedProjectRef,
      visibleMultiCommitSelection,
    );
  }, [
    displayedListSettled,
    multiCommitSelection.length,
    projectEnvironmentId,
    projectId,
    setMultiCommitSelection,
    visibleMultiCommitSelection,
  ]);

  const handleSelectCommit = useCallback(
    (sha: string) => {
      const commit = loadedCommitIndex.get(sha) ?? commitLookup.get(sha);
      const currentProjectRef = {
        environmentId: projectEnvironmentId,
        projectId,
      } as ScopedProjectRef;
      setSelectedCommit(currentProjectRef, sha);
      setMultiCommitSelection(currentProjectRef, []);
      setSelectedFile(currentProjectRef, commit?.changedFiles[0] ?? null);
      setScrollAnchor(currentProjectRef, sha);
    },
    [
      commitLookup,
      loadedCommitIndex,
      projectEnvironmentId,
      projectId,
      setScrollAnchor,
      setMultiCommitSelection,
      setSelectedCommit,
      setSelectedFile,
    ],
  );
  const handleMultiSelect = useCallback(
    (sha: string, mode: "range" | "toggle") => {
      const currentProjectRef = {
        environmentId: projectEnvironmentId,
        projectId,
      } as ScopedProjectRef;
      let nextSelection: ReadonlyArray<string>;
      if (mode === "toggle") {
        nextSelection = visibleMultiCommitSelection.includes(sha)
          ? visibleMultiCommitSelection.filter((selectedSha) => selectedSha !== sha)
          : [...visibleMultiCommitSelection, sha];
      } else {
        const anchorSha =
          (selectedCommitSha !== null && loadedCommitIndex.has(selectedCommitSha)
            ? selectedCommitSha
            : null) ??
          effectiveSelectedSha ??
          activeCommits[0]?.sha ??
          sha;
        const anchorIndex = activeCommits.findIndex((commit) => commit.sha === anchorSha);
        const selectedIndex = activeCommits.findIndex((commit) => commit.sha === sha);
        if (anchorIndex < 0 || selectedIndex < 0) {
          nextSelection = [sha];
        } else {
          const start = Math.min(anchorIndex, selectedIndex);
          const end = Math.max(anchorIndex, selectedIndex);
          nextSelection = activeCommits.slice(start, end + 1).map((commit) => commit.sha);
        }
      }
      setMultiCommitSelection(currentProjectRef, nextSelection);
      setSelectedCommit(currentProjectRef, sha);
      setScrollAnchor(currentProjectRef, sha);
    },
    [
      activeCommits,
      effectiveSelectedSha,
      loadedCommitIndex,
      projectEnvironmentId,
      projectId,
      selectedCommitSha,
      setMultiCommitSelection,
      setScrollAnchor,
      setSelectedCommit,
      visibleMultiCommitSelection,
    ],
  );
  const orderedSelection = useCallback(
    (shas: ReadonlyArray<string>): ReadonlyArray<string> => {
      const selected = new Set(shas);
      return activeCommits.flatMap((commit) => (selected.has(commit.sha) ? [commit.sha] : []));
    },
    [activeCommits],
  );
  const squashMessage = useCallback(
    (shas: ReadonlyArray<string>): string => {
      const selected = new Set(shas);
      const subjects = activeCommits.flatMap((commit) => {
        const subject = commit.subject.trim();
        return selected.has(commit.sha) && subject.length > 0 ? [subject] : [];
      });
      return subjects.join("\n\n") || `Squash ${shas.length} commits`;
    },
    [activeCommits],
  );
  const emitMenuAction = useCallback(
    (id: GitManagerCommitMenuItemId, selection: ReadonlyArray<string>) => {
      const sha = selection[0];
      if (sha === undefined) return;
      switch (id) {
        case "reset":
          onAction({ _tag: "reset", sha });
          return;
        case "revert":
          onAction({ _tag: "revert", sha });
          return;
        case "cherry-pick":
          onAction({ _tag: "cherry-pick", shas: selection });
          return;
        case "squash":
          onAction({ _tag: "squash", shas: selection, message: squashMessage(selection) });
          return;
        case "reorder":
          onAction({ _tag: "prepare-reorder", shas: selection });
          return;
        case "create-branch":
          onAction({ _tag: "create-branch", sha });
          return;
        case "create-tag":
          onAction({ _tag: "create-tag", sha });
          return;
        case "copy-sha": {
          if (!isClipboardTextWriteSupported()) {
            setActionError("Could not copy the commit SHA. Copy it from the commit details.");
            return;
          }
          void writeTextToClipboard(selection.join("\n"), "commit SHA").catch(() => {
            setActionError("Could not copy the commit SHA. Copy it from the commit details.");
          });
        }
      }
    },
    [onAction, squashMessage],
  );
  const handleContextMenu = useCallback(
    (sha: string, event: MouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      const selection = visibleMultiCommitSelection.includes(sha)
        ? visibleMultiCommitSelection
        : [sha];
      if (!visibleMultiCommitSelection.includes(sha)) {
        setMultiCommitSelection(projectRef, selection);
      }
      const api = readLocalApi();
      if (api === undefined) {
        setActionError("The commit action menu is unavailable. Try reopening Git Manager.");
        return;
      }
      setActionError(null);
      const items: ReadonlyArray<ContextMenuItem<GitManagerCommitMenuItemId>> =
        buildCommitMenuItems(selection, {
          loadedCommits: activeCommits,
          blockedReasons,
          branchSyncDisabledReason,
          rewriteDisabledReason,
          tagDisabledReason,
        }).map((menuItem) => ({
          id: menuItem.id,
          label:
            menuItem.disabledReason === null
              ? menuItem.label
              : `${menuItem.label}: ${menuItem.disabledReason}`,
          disabled: !menuItem.enabled,
          destructive: menuItem.id === "reset",
        }));
      void api.contextMenu
        .show(items, { x: event.clientX, y: event.clientY })
        .then((action) => {
          if (action !== null) emitMenuAction(action, selection);
        })
        .catch(() => {
          setActionError("The commit action menu could not open. Try the action again.");
        });
    },
    [
      activeCommits,
      blockedReasons,
      branchSyncDisabledReason,
      emitMenuAction,
      projectRef,
      rewriteDisabledReason,
      setMultiCommitSelection,
      tagDisabledReason,
      visibleMultiCommitSelection,
    ],
  );
  const handleCommitDrop = useCallback(
    (resolution: GitManagerCommitDropResolution) => {
      setActionError(null);
      if (effectiveDragRewriteDisabledReason !== null) {
        setActionError(effectiveDragRewriteDisabledReason);
        return;
      }
      switch (resolution._tag) {
        case "blocked":
          setActionError(resolution.reason.message);
          return;
        case "cherry-pick":
          onAction({ _tag: "cherry-pick", shas: resolution.shas });
          return;
        case "reorder":
          onAction({
            _tag: "reorder",
            shas: resolution.shas,
            insertBeforeSha: resolution.insertBeforeSha,
          });
          return;
        case "squash": {
          const shas = orderedSelection([resolution.targetSha, ...resolution.shas]);
          onAction({ _tag: "squash", shas, message: squashMessage(shas) });
        }
      }
    },
    [effectiveDragRewriteDisabledReason, onAction, orderedSelection, squashMessage],
  );
  const handleSelectFile = useCallback(
    (path: string) =>
      setSelectedFile({ environmentId: projectEnvironmentId, projectId } as ScopedProjectRef, path),
    [projectEnvironmentId, projectId, setSelectedFile],
  );
  const handleReachEnd = useCallback(() => {
    if (isSearchActive) {
      const currentSearch = searchStateRef.current;
      if (
        searchQuery.isPending ||
        currentSearch.sessionKey !== searchSessionKey ||
        currentSearch.exhausted ||
        currentSearch.nextCursor === null
      ) {
        return;
      }
      setSearchCursor(currentSearch.nextCursor);
      return;
    }
    if (pageLoadOffset !== null) {
      // Reaching the end again is how the user retries a failed page.
      if (loadMoreError !== null) retryNextPage();
      return;
    }
    const current = pagesRef.current;
    if (current.exhausted || current.nextOffset === null) return;
    setLoadingOffset(current.nextOffset);
  }, [
    isSearchActive,
    loadMoreError,
    pageLoadOffset,
    retryNextPage,
    searchQuery.isPending,
    searchSessionKey,
  ]);
  const resetForRefresh = useCallback(() => {
    commitLookup.clear();
    const reset = emptyHistoryPages();
    pagesRef.current = reset;
    processedNextPageSignatureRef.current = null;
    handledTipsResetRequestRef.current = null;
    setPages(reset);
    setLoadingOffset(null);
    setTipsResetRequest(null);
    const currentProjectRef = {
      environmentId: projectEnvironmentId,
      projectId,
    } as ScopedProjectRef;
    setSelectedCommit(currentProjectRef, null);
    setSelectedFile(currentProjectRef, null);
    setScrollAnchor(currentProjectRef, null);
    setLoadedPageCursors(currentProjectRef, []);
    setLoadedPageCount(currentProjectRef, 0);
    setRefreshEpoch((epoch) => epoch + 1);
  }, [
    commitLookup,
    projectEnvironmentId,
    projectId,
    setLoadedPageCount,
    setLoadedPageCursors,
    setScrollAnchor,
    setSelectedCommit,
    setSelectedFile,
  ]);
  // A manual Refresh keeps the loaded commits, selection and scroll until its read
  // succeeds; a failed read leaves them, and the reset waits for the next success.
  const handleClearSearch = useCallback(() => {
    setDraftQuery("");
    setCommittedQuery("");
    setSearchCursor(null);
    const cleared = emptySearchState();
    searchStateRef.current = cleared;
    setSearchState(cleared);
  }, []);
  const handleSearchSubmit = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (commitSearchDisabledReason !== null) return;
      const trimmed = draftQuery.trim();
      setCommittedQuery(trimmed);
      setSearchCursor(null);
      if (trimmed.length === 0) {
        const cleared = emptySearchState();
        searchStateRef.current = cleared;
        setSearchState(cleared);
      } else {
        setSearchEpoch((epoch) => epoch + 1);
      }
    },
    [commitSearchDisabledReason, draftQuery],
  );
  const refreshFromRef = useRef<{ readonly page: unknown } | null>(null);
  const handleRefreshSearch = useCallback(() => {
    setSearchCursor(null);
    setSearchRefreshVersion((version) => version + 1);
  }, []);
  const handleRefresh = useCallback(() => {
    if (isSearchActive) {
      handleRefreshSearch();
      return;
    }
    if (resolvedScope.kind === "empty" || resolvedScope.kind === "loading") {
      onRefreshRefs?.();
      if (resolvedScope.kind === "empty") return;
    }
    refreshFromRef.current = { page: firstPage };
    refreshFirstPage();
  }, [
    firstPage,
    handleRefreshSearch,
    isSearchActive,
    onRefreshRefs,
    refreshFirstPage,
    resolvedScope.kind,
  ]);
  useEffect(() => {
    const from = refreshFromRef.current;
    if (from === null || firstPageQuery.isPending || firstPageQuery.error !== null) return;
    if (firstPage === from.page) return;
    refreshFromRef.current = null;
    resetForRefresh();
  }, [firstPage, firstPageQuery.error, firstPageQuery.isPending, resetForRefresh]);
  const lastExternalRefreshEpochRef = useRef(externalRefreshEpoch);
  useEffect(() => {
    if (externalRefreshEpoch === lastExternalRefreshEpochRef.current) return;
    lastExternalRefreshEpochRef.current = externalRefreshEpoch;
    handleRefresh();
  }, [externalRefreshEpoch, handleRefresh]);

  if (compareTargetBranch != null) {
    const compareTarget = normalizeBranchTarget(compareTargetBranch)!;
    const defaultBranchName = refsSnapshot?.defaultBranch ?? null;
    const defaultLocal =
      defaultBranchName !== null
        ? refsSnapshot?.localBranches.find(
            (branch) => branch.isDefault || branch.name === defaultBranchName,
          )
        : undefined;
    const compareTargetMatch =
      refsSnapshot != null ? findMatchingBranchEntry(refsSnapshot, compareTarget) : null;
    const resolvedTargetRef =
      compareTarget.fullName ?? compareTargetMatch?.branch.fullName ?? compareTarget.name;
    return (
      <GitManagerBranchCompareView
        baseBranch={defaultBranchName}
        baseBranchRef={defaultLocal?.fullName ?? defaultBranchName}
        branchCompareDisabledReason={branchCompareDisabledReason}
        openFileDisabledReason={openCheckoutFileDisabledReason}
        projectRef={projectRef}
        refreshEpoch={compareRefreshEpoch}
        scope={scope}
        targetBranch={compareTarget.name}
        targetBranchRef={resolvedTargetRef}
        onClose={() => onCloseCompare?.()}
        onOpenCheckoutFile={onOpenCheckoutFile}
      />
    );
  }

  // A settled empty history is a result, not a first load: Refresh keeps it on screen.
  const firstLoad = pages.commits.length === 0 && pages.processedFirstPage === null;
  const awaitingFirstPage =
    resolvedScope.kind !== "empty" && (firstPageAtom === null || firstPageQuery.isPending);
  if (!isSearchActive && awaitingFirstPage && firstLoad) {
    return (
      <LoadingState label="Loading commit history…">
        <Skeleton className="h-8 w-full" />
        <Skeleton className="h-8 w-full" />
        <Skeleton className="h-8 w-full" />
      </LoadingState>
    );
  }
  if (!isSearchActive && firstPageQuery.error !== null && pages.commits.length === 0) {
    return (
      <div className="space-y-2 p-4">
        <p className="text-sm text-destructive">Couldn’t load history: {firstPageQuery.error}</p>
        <Button size="xs" variant="outline" onClick={handleRefresh}>
          Retry
        </Button>
      </div>
    );
  }

  const searchLoadingMore = isSearchActive && activeCommits.length > 0 && searchQuery.isPending;
  const searchCursorExpired = isSearchActive && isSearchCursorExpiredFailure(searchQuery.emission);
  return (
    <section aria-label="Repository history" className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="min-w-0">
          <h1 className="text-balance text-xs font-semibold">History</h1>
          <p className="text-xs text-muted-foreground tabular-nums">
            {isSearchActive
              ? `${activeCommits.length} matching commit${activeCommits.length === 1 ? "" : "s"}`
              : `${pages.commits.length} commit${pages.commits.length === 1 ? "" : "s"} loaded`}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div
            aria-label="History scope"
            className="inline-flex items-center rounded-md border border-border bg-muted/50 p-0.5"
            role="group"
          >
            {HISTORY_SCOPE_OPTIONS.map((option) => {
              const active = historyScope === option.value;
              return (
                <button
                  key={option.value}
                  aria-pressed={active}
                  className={cn(
                    "rounded px-2 py-1 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring",
                    active
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  type="button"
                  onClick={() => updateHistoryScope(option.value)}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
          <form className="flex items-center gap-1" onSubmit={handleSearchSubmit}>
            <label className="sr-only" htmlFor={searchInputId}>
              Search commits
            </label>
            <div className="relative flex items-center">
              <SearchIcon
                aria-hidden="true"
                className="pointer-events-none absolute left-2 size-3.5 text-muted-foreground"
              />
              <input
                aria-describedby={
                  commitSearchDisabledReason === null ? undefined : searchDisabledHintId
                }
                aria-label="Search commits"
                className="h-7 w-48 rounded-md border border-input bg-background pr-7 pl-7 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-60 [&::-webkit-search-cancel-button]:appearance-none [&::-webkit-search-decoration]:appearance-none [&::-webkit-search-results-button]:appearance-none [&::-webkit-search-results-decoration]:appearance-none"
                disabled={commitSearchDisabledReason !== null}
                id={searchInputId}
                placeholder="Search commits…"
                title={commitSearchDisabledReason ?? undefined}
                type="search"
                value={draftQuery}
                onChange={(event) => {
                  const nextDraft = event.target.value;
                  setDraftQuery(nextDraft);
                  if (nextDraft.trim().length === 0) {
                    setCommittedQuery("");
                    setSearchCursor(null);
                    const cleared = emptySearchState();
                    searchStateRef.current = cleared;
                    setSearchState(cleared);
                  }
                }}
              />
              {draftQuery.length > 0 && commitSearchDisabledReason === null ? (
                <button
                  aria-label="Clear commit search"
                  className="absolute right-1 inline-flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                  type="button"
                  onClick={handleClearSearch}
                >
                  <XIcon aria-hidden="true" className="size-3" />
                </button>
              ) : null}
            </div>
          </form>
          <button
            type="button"
            aria-label="Refresh history"
            className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            onClick={handleRefresh}
          >
            <RefreshCwIcon
              aria-hidden="true"
              className={cn("size-3.5", rereading && "motion-safe:animate-spin")}
            />
          </button>
        </div>
      </div>
      {commitSearchDisabledReason === null ? null : (
        <p
          className="shrink-0 border-b border-border bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground"
          id={searchDisabledHintId}
        >
          Commit search unavailable: {commitSearchDisabledReason}
        </p>
      )}
      {!isSearchActive && pages.degradedToAllPaging ? (
        <p
          role="status"
          className="shrink-0 border-b border-warning/30 bg-warning/10 px-3 py-2 text-xs"
        >
          History may shift while new commits arrive because this repository exceeds the pinned-tip
          limit.
        </p>
      ) : null}
      {!isSearchActive && refreshFailure !== null ? (
        <div
          role="status"
          className="flex shrink-0 items-center gap-2 border-b border-destructive/30 px-3 py-2 text-xs text-destructive"
        >
          <span className="min-w-0 flex-1">
            Couldn’t refresh history: {asSentence(refreshFailure.cause)} Your loaded commits are
            still available.
          </span>
          <RetryButton retrying={refreshFailure.retrying} onRetry={refreshFailure.retry} />
        </div>
      ) : null}
      {isSearchActive && searchQuery.error !== null ? (
        <div
          role="status"
          className="flex shrink-0 items-center gap-2 border-b border-destructive/30 px-3 py-2 text-xs text-destructive"
        >
          <span className="min-w-0 flex-1">Couldn’t search commits: {searchQuery.error}</span>
          <RetryButton
            retrying={searchQuery.isPending}
            onRetry={searchCursorExpired ? handleRefreshSearch : searchQuery.refresh}
          />
        </div>
      ) : null}
      {!isSearchActive && loadMoreError !== null ? (
        <p
          role="status"
          className="shrink-0 border-b border-destructive/30 px-3 py-2 text-xs text-destructive"
        >
          {loadMoreError}
        </p>
      ) : null}
      {actionError === null ? null : (
        <p
          aria-live="polite"
          className="shrink-0 border-b border-destructive/30 px-3 py-2 text-xs text-destructive"
        >
          {actionError}
        </p>
      )}
      {isSearchActive && activeCommits.length === 0 && searchQuery.isPending ? (
        <LoadingState label="Searching commits…">
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
        </LoadingState>
      ) : isSearchActive && activeCommits.length === 0 ? (
        <div className="space-y-2 p-4">
          <p className="text-xs text-muted-foreground">
            No commits matched &ldquo;{committedQuery}&rdquo;. Try a message keyword, author, file
            path, SHA prefix, or ref name.
          </p>
          <Button size="xs" variant="outline" onClick={handleClearSearch}>
            Clear search
          </Button>
        </div>
      ) : activeCommits.length === 0 ? (
        <RefreshRegion refreshing={rereading} status={REFRESH_STATUS}>
          <p className="p-4 text-sm text-muted-foreground">
            {resolvedScope.kind === "empty"
              ? resolvedScope.branchIdentity?.startsWith("missing:")
                ? `Branch ${resolvedScope.branchName ?? ""} is no longer available.`
                : "This branch has no commits yet."
              : "This repository has no commits yet."}
          </p>
        </RefreshRegion>
      ) : (
        <div className="@container flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-border/70">
          <div
            className="grid min-h-0 flex-1 grid-cols-1 grid-rows-[minmax(180px,45%)_minmax(0,1fr)] overflow-hidden @[560px]:grid-cols-[minmax(280px,42%)_minmax(240px,1fr)] @[560px]:grid-rows-1"
            data-history-split=""
          >
            {/* The commit list is what the reread replaces; the detail pane has its own read. */}
            <div className="flex min-h-0 min-w-0 flex-col">
              <RefreshRegion
                className="flex min-h-0 flex-1 flex-col"
                refreshing={rereading}
                status={isSearchActive ? "Searching commits…" : REFRESH_STATUS}
              >
                <GitManagerCommitList
                  commits={activeCommits}
                  dragRewriteDisabledReason={scopeDragDisabledReason}
                  historyScope={historyScope}
                  isLoadingMore={isSearchActive ? searchLoadingMore : isLoadingMore}
                  isSearchActive={isSearchActive}
                  multiCommitSelection={visibleMultiCommitSelection}
                  rewriteDisabledReason={rewriteDisabledReason}
                  selectedSha={effectiveSelectedSha}
                  {...(refsSnapshot?.remotes === undefined
                    ? {}
                    : { remoteNames: refsSnapshot.remotes })}
                  onCommitDrop={handleCommitDrop}
                  onContextMenu={handleContextMenu}
                  onMultiSelect={handleMultiSelect}
                  onReachEnd={handleReachEnd}
                  onSelect={handleSelectCommit}
                />
              </RefreshRegion>
            </div>
            {selectedCommit === null ? (
              <p className="p-4 text-sm text-muted-foreground">Select a commit to inspect it.</p>
            ) : (
              <GitManagerCommitDetail
                environmentId={environmentId}
                cwd={cwd}
                projectRef={projectRef}
                commit={selectedCommit}
                openFileDisabledReason={openCheckoutFileDisabledReason}
                selectedFilePath={effectiveSelectedFilePath}
                onOpenCheckoutFile={onOpenCheckoutFile}
                onSelectFile={handleSelectFile}
              />
            )}
          </div>
        </div>
      )}
    </section>
  );
});
