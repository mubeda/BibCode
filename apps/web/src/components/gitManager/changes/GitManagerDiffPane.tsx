import { squashAtomCommandFailure } from "@bibcode/client-runtime/state/runtime";
import { projectKey } from "@bibcode/client-runtime/state/entities";
import type {
  EnvironmentId,
  ResolvedKeybindingsConfig,
  ScopedProjectRef,
} from "@bibcode/contracts";
import type { FileDiffMetadata, SelectedLineRange } from "@pierre/diffs";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import {
  lazy,
  memo,
  type Ref,
  Suspense,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { Button } from "~/components/ui/button";
import { DraftId } from "~/composerDraftStore";
import { useTheme } from "~/hooks/useTheme";
import { diffChangeShortcutLabel } from "~/keybindings";
import { listChangeTargets } from "~/lib/diffCompareModel";
import {
  buildFileDiffRenderKey,
  getRenderablePatch,
  resolveDiffThemeName,
  resolveFileDiffPath,
} from "~/lib/diffRendering";
import { gitManagerEnvironment } from "~/state/gitManager";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";

import {
  DEFAULT_GIT_MANAGER_VIEW_STATE,
  type SerializedGitManagerLineSelection,
  useGitManagerStore,
} from "../../../gitManagerStore";
import {
  AnnotatableCodeView,
  type AnnotatableCodeViewHandle,
} from "../../diffs/AnnotatableCodeView";
import { ChangeNavigationButton } from "../../diffs/ChangeNavigationButton";
import { GitManagerDiffToolbar, useGitManagerDiffPreferences } from "../diff/GitManagerDiffToolbar";
import { classifyDiffPayload } from "../history/diffLadder";
import { type ChangeStep, resolveChangeStep } from "./changeNavigation.logic";
import { GitManagerPartialDiscardDialog } from "../staging/GitManagerPartialDiscardDialog";
import { GitManagerStagingGutter } from "../staging/GitManagerStagingGutter";
import { groupContiguousRuns, resolveSelectedRangeIndices } from "../staging/gitManagerHunkModel";
import {
  createLineSelection,
  type GitManagerLineSelection,
  type GitManagerWireSelection,
  resolveSelectionMutationFailure,
  toWireSelection,
  withLineSelection,
  withRangeSelection,
} from "../staging/gitManagerLineSelection";

const DiffWorkerPoolProvider = lazy(async () => {
  const module = await import("../../DiffWorkerPoolProvider");
  return { default: module.DiffWorkerPoolProvider };
});

const DIFF_PREPARING_FALLBACK = (
  <p className="p-3 text-xs text-muted-foreground" role="status">
    Preparing working-tree diff…
  </p>
);
const renderHeaderPrefix = () => null;

// Sets the busy flag for the length of one mutation. The React Compiler skips the
// body of a `try` without a `catch` when it infers a callback's dependencies, so
// callbacks keep that `try` here.
async function runWhileBusy<T>(
  setBusy: (busy: boolean) => void,
  run: () => Promise<T>,
): Promise<T> {
  setBusy(true);
  try {
    return await run();
  } finally {
    setBusy(false);
  }
}

export type GitManagerPartialArea = "staged" | "unstaged";

export function selectPartialStagingCommand<T>(
  area: GitManagerPartialArea,
  commands: { readonly stagePartial: T; readonly unstagePartial: T },
): T {
  return area === "staged" ? commands.unstagePartial : commands.stagePartial;
}

export function readCurrentWireSelection(
  readSelection: () => GitManagerLineSelection,
  path: string,
  generation: number,
): { readonly selection: GitManagerLineSelection; readonly wire: GitManagerWireSelection } {
  const selection = readSelection();
  return { selection, wire: toWireSelection(selection, path, generation) };
}

function serializeSelection(
  selection: GitManagerLineSelection,
  area: GitManagerPartialArea,
  generation: number,
): SerializedGitManagerLineSelection {
  return {
    type: selection.type,
    basis: selection.basis,
    diverging: [...selection.diverging].toSorted((left, right) => left - right),
    selectable:
      selection.selectable === null
        ? null
        : [...selection.selectable].toSorted((left, right) => left - right),
    area,
    generation,
  };
}

function restoreSelection(
  serialized: SerializedGitManagerLineSelection | undefined,
  area: GitManagerPartialArea,
  generation: number,
  selectable: ReadonlyArray<number>,
): GitManagerLineSelection {
  if (
    serialized === undefined ||
    serialized.area !== area ||
    serialized.generation !== generation
  ) {
    return createLineSelection("none", selectable);
  }
  let selection = createLineSelection(serialized.basis, selectable);
  const defaultSelected = serialized.basis === "all";
  for (const index of serialized.diverging) {
    selection = withLineSelection(selection, index, !defaultSelected);
  }
  return selection;
}

/** Moves the diff to the next (+1) or previous (-1) change, continuing into the adjacent file. */
export interface GitManagerDiffPaneHandle {
  readonly goToChange: (direction: 1 | -1) => void;
}

/** What the pane needs to step through the changes of a list of files, not just its own. */
export interface GitManagerDiffNavigation {
  /** The file's place among the files the list shows. */
  readonly fileIndex: number;
  readonly fileCount: number;
  readonly keybindings: ResolvedKeybindingsConfig;
  /** Set while this file was entered by a step from a neighbour: it lands on that edge. */
  readonly arrival: "first" | "last" | null;
  readonly paneRef: Ref<GitManagerDiffPaneHandle>;
  /** Asks for the next (+1) or previous (-1) file of the list, to be entered at its edge. */
  readonly onStepFile: (direction: 1 | -1) => void;
}

export interface GitManagerDiffPaneProps {
  readonly scope: { readonly environmentId: EnvironmentId; readonly cwd: string };
  readonly projectRef: ScopedProjectRef;
  readonly path: string;
  readonly availableAreas: ReadonlyArray<GitManagerPartialArea>;
  readonly mutationBusy: boolean;
  readonly partialStagingDisabledReason: string | null;
  readonly whitespaceHidden?: boolean;
  readonly navigation?: GitManagerDiffNavigation;
  readonly onOpenFile?: (() => void) | undefined;
  readonly openFileDisabledReason?: string | null | undefined;
}

export const GitManagerDiffPane = memo(function GitManagerDiffPane({
  scope,
  projectRef,
  path,
  availableAreas,
  mutationBusy,
  partialStagingDisabledReason,
  whitespaceHidden = false,
  navigation,
  onOpenFile,
  openFileDisabledReason = null,
}: GitManagerDiffPaneProps) {
  const { environmentId, cwd } = scope;
  const { resolvedTheme } = useTheme();
  const { diffStyle, diffWrap, setDiffStyle, setDiffWrap } =
    useGitManagerDiffPreferences(projectRef);
  const [preferredArea, setPreferredArea] = useState<GitManagerPartialArea>(
    () => availableAreas[0] ?? "unstaged",
  );
  const activeArea = availableAreas.includes(preferredArea)
    ? preferredArea
    : (availableAreas[0] ?? "unstaged");
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [rendererSelection, setRendererSelection] = useState<{
    readonly id: string;
    readonly range: SelectedLineRange;
  } | null>(null);
  const [partialBusy, setPartialBusy] = useState(false);
  const partialBusyRef = useRef(false);
  const [pendingDiscard, setPendingDiscard] = useState<{
    readonly selection: GitManagerLineSelection;
    readonly generation: number;
  } | null>(null);
  const setLineSelection = useGitManagerStore((state) => state.setLineSelection);
  const storeKey = projectKey(projectRef);
  const storedSelection = useGitManagerStore(
    useCallback(
      (state) =>
        (state.byProjectKey[storeKey] ?? DEFAULT_GIT_MANAGER_VIEW_STATE).lineSelectionByPath[path],
      [path, storeKey],
    ),
  );

  const [largeDiffOptInKey, setLargeDiffOptInKey] = useState<string | null>(null);
  const requestScopeKey = `${cwd}\u0000${activeArea}\u0000${path}`;
  const largeDiffAllowed = largeDiffOptInKey === requestScopeKey;

  const diffAtom = useMemo(
    () =>
      gitManagerEnvironment.getDiff?.({
        environmentId,
        input: {
          cwd,
          source: { _tag: "working-tree", path, staged: activeArea === "staged" },
          ...(largeDiffAllowed ? { allowLargeText: true } : {}),
        },
      }) ?? null,
    [activeArea, cwd, environmentId, largeDiffAllowed, path],
  );
  const diffQuery = useEnvironmentQuery(diffAtom);
  // Stale selections and finished partial mutations re-read automatically; no explicit Retry here.
  const revalidateDiff = diffQuery.revalidate;
  const diff = diffQuery.data;
  const patch = diff?._tag === "patch" ? diff.patch : null;
  const diffClassification = useMemo(() => {
    if (diff === null) return null;
    if (diff._tag === "unrenderable") return "unrenderable" as const;
    if (diff._tag === "large-text") return "large-text" as const;
    return classifyDiffPayload({
      byteLength: diff.byteLength,
      longestLineLength: diff.longestLineLength,
      ...(diff._tag === "image" ? { kind: "image" as const } : {}),
    });
  }, [diff]);
  const renderablePatch = useMemo(() => {
    if (
      patch === null ||
      diffClassification === "unrenderable" ||
      (diffClassification === "large-text" && !largeDiffAllowed)
    ) {
      return null;
    }
    return getRenderablePatch(patch, "git-manager-staging", {
      compactPartialHunkOffsets: true,
    });
  }, [diffClassification, largeDiffAllowed, patch]);
  const showLargeDiff = useCallback(() => {
    setLargeDiffOptInKey(requestScopeKey);
  }, [requestScopeKey]);
  const fileDiff = renderablePatch?.kind === "files" ? (renderablePatch.files[0] ?? null) : null;
  const selectable = useMemo(
    () =>
      fileDiff === null ? [] : groupContiguousRuns(fileDiff).flatMap((run) => [...run.indices]),
    [fileDiff],
  );
  const generation = diff?.generation ?? 0;
  const selection = useMemo(
    () => restoreSelection(storedSelection, activeArea, generation, selectable),
    [activeArea, generation, selectable, storedSelection],
  );
  const selectionRef = useRef(selection);
  useLayoutEffect(() => {
    selectionRef.current = selection;
  }, [selection]);
  const codeViewFiles = useMemo(
    () =>
      fileDiff === null
        ? []
        : [
            {
              fileDiff,
              filePath: resolveFileDiffPath(fileDiff),
              fileKey: buildFileDiffRenderKey(fileDiff),
              collapsed: false,
            },
          ],
    [fileDiff],
  );
  // Where Next and Previous change go. The position belongs to one patch: a rebuilt diff
  // (another area, a staged line) starts again before its first change, or at the edge a step
  // from the neighbouring file entered at.
  const changeTargets = useMemo(
    () => (fileDiff === null ? [] : listChangeTargets(fileDiff)),
    [fileDiff],
  );
  const arrival = navigation?.arrival ?? null;
  const [visit, setVisit] = useState<{
    readonly fileDiff: FileDiffMetadata | null;
    readonly index: number;
  }>({ fileDiff: null, index: -1 });
  const changeIndex =
    visit.fileDiff === fileDiff
      ? visit.index
      : arrival === null || changeTargets.length === 0
        ? -1
        : arrival === "first"
          ? 0
          : changeTargets.length - 1;
  const [viewer, setViewer] = useState<AnnotatableCodeViewHandle | null>(null);
  // The query keeps the last data while it refreshes or after a failed read, so readiness
  // is the current request's status, not whether there is data. A patch is ready to step
  // through once its renderer (loaded lazily) is there to scroll; a scroll before that is lost.
  const diffSettled = !diffQuery.isPending && (fileDiff === null || viewer !== null);
  const scrollToChange = (index: number) => {
    const target = changeTargets[index];
    if (target === undefined) return;
    viewer?.scrollTo({
      type: "line",
      id: codeViewFiles[0]?.fileKey ?? path,
      lineNumber: target.lineNumber,
      side: target.side,
      align: "center",
    });
  };
  const stepFor = (direction: 1 | -1): ChangeStep =>
    navigation === undefined
      ? { kind: "stop" }
      : resolveChangeStep({
          fileIndex: navigation.fileIndex,
          fileCount: navigation.fileCount,
          changeIndex,
          changeCount: changeTargets.length,
          direction,
        });
  const stepChange = (direction: 1 | -1) => {
    // A diff still loading has no blocks to count yet: stepping now would pass the file over.
    if (!diffSettled) return;
    const step = stepFor(direction);
    if (step.kind === "change") {
      setVisit({ fileDiff, index: step.index });
      scrollToChange(step.index);
    } else if (step.kind === "file") {
      navigation?.onStepFile(direction);
    }
  };
  useImperativeHandle(navigation?.paneRef, () => ({ goToChange: stepChange }));
  // A step into this file lands on its first or last change once the diff is on screen, once.
  // A file with no block to land on (binary, too large) passes the step on; a failed read stops.
  const onStepFile = navigation?.onStepFile;
  const arrivedRef = useRef(false);
  const sectionRef = useRef<HTMLElement>(null);
  // The pane is keyed by path, so a step across files unmounts the control that had focus and
  // focus falls to the page. Take it back here, never from something else that holds it.
  const reclaimFocus = () => {
    if (document.activeElement === null || document.activeElement === document.body) {
      sectionRef.current?.focus({ preventScroll: true });
    }
  };
  useEffect(() => {
    if (arrival === null || !diffSettled || arrivedRef.current || !onStepFile) return;
    if (diffQuery.error !== null) {
      // The read failed: stop here, where the error is shown, rather than hide it.
      arrivedRef.current = true;
      reclaimFocus();
    } else if (changeTargets.length > 0) {
      if (viewer === null) return;
      arrivedRef.current = true;
      scrollToChange(changeIndex);
      reclaimFocus();
    } else {
      // Confirmed content with no blocks to step through (binary, too large): pass it over,
      // or, with no file beyond it, stay and keep focus here.
      arrivedRef.current = true;
      const direction = arrival === "first" ? 1 : -1;
      if (stepFor(direction).kind === "stop") reclaimFocus();
      onStepFile(direction);
    }
  });
  const codeViewOptions = useMemo(
    () => ({
      collapsed: false,
      diffStyle,
      lineDiffType: "none" as const,
      overflow: diffWrap ? ("wrap" as const) : ("scroll" as const),
      theme: resolveDiffThemeName(resolvedTheme),
      themeType: resolvedTheme,
      stickyHeaders: true,
    }),
    [diffStyle, diffWrap, resolvedTheme],
  );
  const composerDraftTarget = useMemo(
    () => DraftId.make(`git-manager-staging:${environmentId}:${projectRef.projectId}`),
    [environmentId, projectRef.projectId],
  );
  const stagePartial = useAtomCommand(gitManagerEnvironment.stagePartial, { reportFailure: false });
  const unstagePartial = useAtomCommand(gitManagerEnvironment.unstagePartial, {
    reportFailure: false,
  });
  const handleSelectionChange = useCallback(
    (next: GitManagerLineSelection) => {
      selectionRef.current = next;
      setLineSelection(projectRef, path, serializeSelection(next, activeArea, generation));
    },
    [activeArea, generation, path, projectRef, setLineSelection],
  );
  const handleApplySelection = useCallback(async () => {
    const { selection: snapshot, wire } = readCurrentWireSelection(
      () => {
        const currentState = useGitManagerStore.getState();
        const latestStored = currentState.selectViewState(projectRef).lineSelectionByPath[path];
        return restoreSelection(latestStored, activeArea, generation, selectable);
      },
      path,
      generation,
    );
    const [firstLine, ...remainingLines] = wire.selectedLines;
    if (firstLine === undefined || partialBusyRef.current) return;
    const setBusy = (busy: boolean) => {
      partialBusyRef.current = busy;
      setPartialBusy(busy);
    };
    await runWhileBusy(setBusy, async () => {
      setMutationError(null);
      const command = selectPartialStagingCommand(activeArea, { stagePartial, unstagePartial });
      const result = await command({
        environmentId,
        input: {
          cwd,
          projectId: projectRef.projectId,
          path: wire.path,
          selectedLines: [firstLine, ...remainingLines],
          baseGeneration: wire.baseGeneration,
        },
      });
      if (result._tag === "Failure") {
        const resolution = resolveSelectionMutationFailure(
          snapshot,
          squashAtomCommandFailure(result),
        );
        setMutationError(resolution.message);
        if (resolution.stale) revalidateDiff();
        return;
      }
      setLineSelection(projectRef, path, null);
      revalidateDiff();
    });
  }, [
    activeArea,
    cwd,
    environmentId,
    generation,
    path,
    projectRef,
    revalidateDiff,
    selectable,
    setLineSelection,
    stagePartial,
    unstagePartial,
  ]);
  const handleDiscardOpenChange = useCallback((open: boolean) => {
    if (!open) setPendingDiscard(null);
  }, []);
  const handleDiscardCompleted = useCallback(() => {
    setLineSelection(projectRef, path, null);
    revalidateDiff();
  }, [path, projectRef, revalidateDiff, setLineSelection]);
  const splitModeDisabledReason =
    diffStyle === "split" ? "Switch to Unified view to stage lines or hunks" : null;
  const disabledReason = mutationBusy
    ? "A commit is in progress."
    : partialBusy
      ? "Applying the selected lines."
      : whitespaceHidden
        ? "Show whitespace to select individual lines."
        : diffClassification === "large-text"
          ? "This diff is too large for partial staging; use whole-file staging."
          : (partialStagingDisabledReason ?? splitModeDisabledReason);
  const handleRendererSelectionEnd = useCallback(
    (range: SelectedLineRange | null) => {
      if (range === null || fileDiff === null || disabledReason !== null) return;
      const indices = resolveSelectedRangeIndices(fileDiff, range);
      if (indices === null) return;
      handleSelectionChange(withRangeSelection(selectionRef.current, indices[0], indices[1], true));
      setRendererSelection(null);
    },
    [disabledReason, fileDiff, handleSelectionChange],
  );
  const selectStaged = useCallback(() => {
    setRendererSelection(null);
    setPreferredArea("staged");
  }, []);
  const selectUnstaged = useCallback(() => {
    setRendererSelection(null);
    setPreferredArea("unstaged");
  }, []);
  const openDiscard = useCallback(
    () => setPendingDiscard({ selection: selectionRef.current, generation }),
    [generation],
  );

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      aria-label={`Diff for ${path}`}
      className="flex min-h-0 flex-1 flex-col border-t border-panel-separator outline-none"
    >
      <div className="flex h-8 shrink-0 items-center gap-1 border-b border-border px-2">
        <span className="min-w-0 flex-1 truncate font-mono text-xs">{path}</span>
        {navigation === undefined ? null : (
          <>
            <ChangeNavigationButton
              disabled={!diffSettled || stepFor(-1).kind === "stop"}
              disabledReason={
                diffSettled ? "This is the first change in the list." : "Loading this diff…"
              }
              label="Previous change"
              shortcut={diffChangeShortcutLabel(navigation.keybindings, "diff.previousChange")}
              onClick={() => stepChange(-1)}
            >
              <ChevronUpIcon aria-hidden="true" className="size-3.5" />
            </ChangeNavigationButton>
            <ChangeNavigationButton
              disabled={!diffSettled || stepFor(1).kind === "stop"}
              disabledReason={
                diffSettled ? "This is the last change in the list." : "Loading this diff…"
              }
              label="Next change"
              shortcut={diffChangeShortcutLabel(navigation.keybindings, "diff.nextChange")}
              onClick={() => stepChange(1)}
            >
              <ChevronDownIcon aria-hidden="true" className="size-3.5" />
            </ChangeNavigationButton>
          </>
        )}
        {availableAreas.includes("unstaged") ? (
          <button
            aria-pressed={activeArea === "unstaged"}
            className="rounded px-2 py-0.5 text-xs aria-pressed:bg-accent"
            type="button"
            onClick={selectUnstaged}
          >
            Unstaged
          </button>
        ) : null}
        {availableAreas.includes("staged") ? (
          <button
            aria-pressed={activeArea === "staged"}
            className="rounded px-2 py-0.5 text-xs aria-pressed:bg-accent"
            type="button"
            onClick={selectStaged}
          >
            Staged
          </button>
        ) : null}
      </div>
      <GitManagerDiffToolbar
        diffStyle={diffStyle}
        diffWrap={diffWrap}
        openFileDisabledReason={openFileDisabledReason}
        stagingModeHint={splitModeDisabledReason}
        onDiffStyleChange={setDiffStyle}
        onDiffWrapChange={setDiffWrap}
        onOpenFile={onOpenFile}
      />
      {diffQuery.error === null || diff === null ? null : (
        <p className="border-b border-border px-2 py-1 text-xs text-destructive" role="alert">
          {diffQuery.error}
        </p>
      )}
      {mutationError === null ? null : (
        <p aria-live="polite" className="border-b border-border px-2 py-1 text-xs text-destructive">
          {mutationError}
        </p>
      )}
      <div className="flex min-h-0 min-w-0 flex-1">
        {diffQuery.isPending && diff === null ? (
          <p className="p-3 text-xs text-muted-foreground" role="status">
            Loading diff…
          </p>
        ) : diffQuery.error !== null && diff === null ? (
          <p className="p-3 text-xs text-destructive">{diffQuery.error}</p>
        ) : diffClassification === "large-text" && !largeDiffAllowed ? (
          <div className="space-y-2 p-3">
            <p className="text-xs text-muted-foreground">
              This diff is too large for partial staging; use whole-file staging.
            </p>
            <Button size="sm" type="button" variant="outline" onClick={showLargeDiff}>
              Show diff anyway
            </Button>
          </div>
        ) : diff?._tag === "large-text" && largeDiffAllowed ? (
          diffQuery.isPending ? (
            <p className="p-3 text-xs text-muted-foreground" role="status">
              Loading full diff…
            </p>
          ) : diffQuery.error !== null ? (
            <p className="p-3 text-xs text-destructive">{diffQuery.error}</p>
          ) : (
            <p className="p-3 text-xs text-muted-foreground">
              This server does not support loading large diffs on demand. Open the file in your
              editor to inspect it.
            </p>
          )
        ) : diffClassification === "unrenderable" ? (
          <p className="p-3 text-xs text-muted-foreground">This diff cannot be rendered safely.</p>
        ) : diff?._tag === "image" ? (
          <p className="p-3 text-xs text-muted-foreground">
            Binary and image files support whole-file staging only.
          </p>
        ) : fileDiff !== null ? (
          <>
            <GitManagerStagingGutter
              {...(diff?._tag === "patch"
                ? {
                    payload: {
                      byteLength: diff.byteLength,
                      longestLineLength: diff.longestLineLength,
                    },
                  }
                : {})}
              {...(activeArea === "unstaged" ? { onRequestDiscard: openDiscard } : {})}
              area={activeArea}
              disabledReason={disabledReason}
              fileDiff={fileDiff}
              selection={selection}
              onApplySelection={handleApplySelection}
              onSelectionChange={handleSelectionChange}
            />
            <div className="min-h-0 min-w-0 flex-1 overflow-auto p-2">
              <Suspense fallback={DIFF_PREPARING_FALLBACK}>
                <DiffWorkerPoolProvider>
                  <AnnotatableCodeView
                    className="diff-render-surface h-full min-h-0 overflow-auto"
                    composerDraftTarget={composerDraftTarget}
                    enableGutterUtility={false}
                    enableLineSelection={disabledReason === null}
                    files={codeViewFiles}
                    options={codeViewOptions}
                    renderHeaderPrefix={renderHeaderPrefix}
                    sectionId={`git-manager-staging:${activeArea}:${path}`}
                    sectionTitle={`${activeArea === "staged" ? "Staged" : "Unstaged"} ${path}`}
                    viewerRef={setViewer}
                    selectedLines={disabledReason === null ? rendererSelection : null}
                    onLineSelectionEnd={handleRendererSelectionEnd}
                    onSelectedLinesChange={setRendererSelection}
                  />
                </DiffWorkerPoolProvider>
              </Suspense>
            </div>
          </>
        ) : renderablePatch?.kind === "raw" ? (
          <div className="min-w-0 flex-1 space-y-2 overflow-auto p-2">
            <p className="text-xs text-muted-foreground">{renderablePatch.reason}</p>
            <pre className="whitespace-pre-wrap rounded border border-border bg-muted/25 p-2 font-mono text-xs">
              {renderablePatch.text}
            </pre>
          </div>
        ) : (
          <p className="p-3 text-xs text-muted-foreground">No selectable diff is available.</p>
        )}
      </div>
      {pendingDiscard === null ? null : (
        <GitManagerPartialDiscardDialog
          generation={pendingDiscard.generation}
          open
          path={path}
          projectRef={projectRef}
          scope={scope}
          selection={pendingDiscard.selection}
          onCompleted={handleDiscardCompleted}
          onOpenChange={handleDiscardOpenChange}
          onStale={revalidateDiff}
        />
      )}
    </section>
  );
});
