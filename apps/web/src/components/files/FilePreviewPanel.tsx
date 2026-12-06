import type {
  EditorId,
  EnvironmentId,
  ResolvedKeybindingsConfig,
  ScopedThreadRef,
} from "@bibcode/contracts";
import { VirtualizedFile, type SelectedLineRange } from "@pierre/diffs";
import {
  EditProvider,
  File,
  type FileOptions,
  Virtualizer,
  useWorkerPool,
} from "@pierre/diffs/react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@bibcode/client-runtime/state/runtime";
import { FolderSearch, FolderTree, Globe2, LoaderCircle } from "lucide-react";
import * as Schema from "effect/Schema";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { isBrowserPreviewFile, openFileInPreview } from "~/browser/openFileInPreview";
import ChatMarkdown from "~/components/ChatMarkdown";
import { isChatSurfaceFocus } from "~/components/ChatView.logic";
import { OpenInPicker } from "~/components/chat/OpenInPicker";
import { useCenterPanelStore } from "~/centerPanelStore";
import { useClientSettings } from "~/hooks/useSettings";
import { useRightPanelStore } from "~/rightPanelStore";
import { selectThreadHasTerminalSurface } from "~/terminalSurfaceState";
import { useTheme } from "~/hooks/useTheme";
import { getLocalStorageItem, setLocalStorageItem } from "~/hooks/useLocalStorage";
import { resolveDiffThemeName } from "~/lib/diffRendering";
import { isTerminalFocused } from "~/lib/terminalFocus";
import { cn } from "~/lib/utils";
import { canPreviewAnyUrlInRuntime } from "~/previewStateStore";
import { resolvePathLinkTarget } from "~/terminal-links";
import {
  FILES_EDITOR_SURFACE_ATTRIBUTE,
  filesFindShortcutLabel,
  isFilesEditorFocus,
  resolveShortcutCommand,
  shouldOpenFilesFind,
} from "~/keybindings";
import { ScrollArea } from "~/components/ui/scroll-area";
import { Button } from "~/components/ui/button";
import { Toggle } from "~/components/ui/toggle";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { buildFileReviewComment } from "~/reviewCommentContext";
import { assetEnvironment } from "~/state/assets";
import {
  useEnvironmentConnectionState,
  useEnvironmentHttpBaseUrl,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { previewEnvironment } from "~/state/preview";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";

import FileBreadcrumbTrail from "./FileBreadcrumbTrail";
import FileBrowserPanel from "./FileBrowserPanel";
import {
  type FileCommentAnnotationEntry,
  type FileCommentAnnotationGroup,
  type FileCommentLineAnnotation,
  formatFileCommentRange,
  nextFileCommentId,
  normalizeFileCommentRange,
  remapFileCommentAnnotations,
} from "./fileCommentAnnotations";
import { FileDiskConflictBar, fileDiskConflictSaveReason } from "./FileDiskConflictBar";
import { FileDiskWatcher } from "./fileDiskWatcher";
import { installFileEditorDismissal } from "./fileEditorDismissal";
import { FileEditorToolbar } from "./FileEditorToolbar";
import { FileFindBar } from "./FileFindBar";
import {
  applyRenderedMarkdownFindHighlights,
  clearRenderedMarkdownFindHighlights,
  findRenderedMarkdownMatches,
} from "./fileFindDom";
import {
  clearPierreSourceHighlights,
  findSourceMatches,
  highlightPierreSourceMatches,
  type SourceFindMatch,
} from "./fileFindSource";
import { registerSearchableFileFind } from "./filesFindBridge";
import { FileEditingSession, type FileEditingSessionSnapshot } from "./fileEditingSession";
import { FileEditingSessionRegistry } from "./fileEditingSessionRegistry";
import { LocalCommentAnnotation } from "./LocalCommentAnnotation";
import { projectFileCacheKey } from "./fileContentRevision";
import { fileBreadcrumbs } from "./filePath";
import { RichMarkdownFormatGroup } from "./richMarkdown/RichMarkdownFormatGroup";
import { RichMarkdownLinkPopover } from "./richMarkdown/RichMarkdownLinkPopover";
import { useInsertImage } from "./richMarkdown/useInsertImage";
import type { RichMarkdownEditor } from "./richMarkdown/richMarkdownExtensions";
import { FileMediaPreview } from "./FileMediaPreview";
import { preloadRichMarkdownSurface, RichMarkdownView } from "./RichMarkdownView";
import { type FilesEditHistory, useFilesEditRegion } from "./editMenuHistory";
import { explainUndeliveredEdit, saveFile, useFileSaveShortcut } from "./useFileSaveShortcut";
import {
  filePreviewKind,
  isMarkdownPreviewFile,
  richMarkdownMode,
  setMarkdownTaskChecked,
} from "./filePreviewMode";
import {
  clearProjectFileQueryData,
  confirmProjectFileQueryData,
  getOptimisticProjectFileQueryData,
  rereadProjectFile,
  setProjectFileQueryData,
  useProjectFileQuery,
} from "./projectFilesQueryState";

interface FilePreviewPanelProps {
  environmentId: EnvironmentId;
  cwd: string;
  projectName: string;
  relativePath: string | null;
  threadRef: ScopedThreadRef;
  composerDraftTarget: ScopedThreadRef | DraftId;
  keybindings: ResolvedKeybindingsConfig;
  availableEditors: ReadonlyArray<EditorId>;
  revealLine: number | null;
  revealRequestId: number;
  onOpenFile: (relativePath: string) => void;
  onPendingChange: (relativePath: string, pending: boolean) => void;
  /** A file's edits conflict with a newer state on disk, or no longer do. */
  onConflictChange?: (relativePath: string, conflicted: boolean) => void;
  editingSessions: FileEditingSessionRegistry<FileEditingSession<FileCommentAnnotationGroup>>;
  workspaceUnavailable?: string | null;
  /** Changes when the thread's turn ends, which often means its agent edited files. */
  diskCheckSignal?: string | null;
}

const FILE_EXPLORER_STORAGE_KEY = "bibcode.fileExplorerOpen";
const FILE_SAVE_DEBOUNCE_MS = 500;
const FILE_LINK_REVEAL_ATTRIBUTE = "data-file-link-reveal";
const UNAVAILABLE_SESSION_SNAPSHOT: FileEditingSessionSnapshot = {
  save: { phase: "clean", canSave: false, confirmedRevision: 0 },
  canUndo: false,
  canRedo: false,
  conflict: null,
  deletedOnDisk: false,
  editPending: false,
};

const subscribeUnavailable = (): (() => void) => () => {};
const readUnavailable = (): FileEditingSessionSnapshot => UNAVAILABLE_SESSION_SNAPSHOT;
const FILE_LINK_REVEAL_UNSAFE_CSS = `
  [${FILE_LINK_REVEAL_ATTRIBUTE}][data-line] {
    background-color: light-dark(
      color-mix(
        in lab,
        var(--diffs-computed-diff-line-bg) 82%,
        var(--diffs-bg-selection-override, var(--diffs-selection-base))
      ),
      color-mix(
        in lab,
        var(--diffs-computed-diff-line-bg) 75%,
        var(--diffs-bg-selection-override, var(--diffs-selection-base))
      )
    ) !important;
  }

  [${FILE_LINK_REVEAL_ATTRIBUTE}][data-column-number] {
    background-color: light-dark(
      color-mix(
        in lab,
        var(--diffs-computed-diff-line-bg) 75%,
        var(--diffs-bg-selection-number-override, var(--diffs-selection-base))
      ),
      color-mix(
        in lab,
        var(--diffs-computed-diff-line-bg) 60%,
        var(--diffs-bg-selection-number-override, var(--diffs-selection-base))
      )
    ) !important;
    color: var(--diffs-selection-number-fg) !important;
  }

  ::highlight(bibcode-file-find) {
    background-color: var(--find-match, rgba(250, 204, 21, 0.35));
    color: var(--find-match-foreground, inherit);
  }

  ::highlight(bibcode-file-find-active) {
    background-color: var(--find-match-active, rgba(249, 115, 22, 0.55));
    color: var(--find-match-active-foreground, inherit);
  }

  [data-file-find-match][data-line] {
    background-color: color-mix(
      in lab,
      var(--diffs-computed-diff-line-bg) 88%,
      var(--find-match, rgba(250, 204, 21, 0.35))
    );
  }

  [data-file-find-active-line][data-line] {
    background-color: color-mix(
      in lab,
      var(--diffs-computed-diff-line-bg) 78%,
      var(--find-match-active, rgba(249, 115, 22, 0.55))
    ) !important;
  }
`;
type FilePostRender = NonNullable<FileOptions<unknown>["onPostRender"]>;

function clampFileLine(contents: string, requestedLine: number): number {
  let lineCount = 1;
  for (let index = 0; index < contents.length; index += 1) {
    const character = contents.charCodeAt(index);
    if (character === 10) {
      lineCount += 1;
    } else if (character === 13) {
      lineCount += 1;
      if (contents.charCodeAt(index + 1) === 10) index += 1;
    }
  }
  return Math.min(Math.max(1, requestedLine), lineCount);
}

function updateFileLinkReveal(fileContainer: HTMLElement, line: number | null): void {
  const root = fileContainer.shadowRoot ?? fileContainer;
  for (const element of root.querySelectorAll<HTMLElement>(`[${FILE_LINK_REVEAL_ATTRIBUTE}]`)) {
    element.removeAttribute(FILE_LINK_REVEAL_ATTRIBUTE);
  }
  if (line === null) return;

  root
    .querySelector<HTMLElement>(`[data-line="${line}"]`)
    ?.setAttribute(FILE_LINK_REVEAL_ATTRIBUTE, "");
  root
    .querySelector<HTMLElement>(`[data-column-number="${line}"]`)
    ?.setAttribute(FILE_LINK_REVEAL_ATTRIBUTE, "");
}

function useFileLineReveal(
  relativePath: string | null,
  revealLine: number | null,
  revealRequestId: number,
): FilePostRender {
  const [handledRequestIdsByPath] = useState(() => new Map<string, number>());
  const [latestRequestIdsByPath] = useState(() => new Map<string, number>());
  const [pendingFramesByPath] = useState(() => new Map<string, number>());

  return useCallback<FilePostRender>(
    (fileContainer, instance, phase) => {
      if (relativePath === null) return;

      const cancelPendingReveal = () => {
        const frameId = pendingFramesByPath.get(relativePath);
        if (frameId !== undefined) {
          cancelAnimationFrame(frameId);
          pendingFramesByPath.delete(relativePath);
        }
      };

      if (phase === "unmount") {
        cancelPendingReveal();
        return;
      }

      const targetLine =
        revealLine === null ? null : clampFileLine(instance.file?.contents ?? "", revealLine);
      updateFileLinkReveal(fileContainer, targetLine);

      if (!(instance instanceof VirtualizedFile)) return;

      if (latestRequestIdsByPath.get(relativePath) !== revealRequestId) {
        cancelPendingReveal();
        latestRequestIdsByPath.set(relativePath, revealRequestId);
      }

      if (targetLine === null) {
        fileContainer.style.minHeight = "";
        return;
      }

      const scrollContainer = fileContainer.closest<HTMLElement>(".file-preview-virtualizer");
      if (!scrollContainer) return;
      fileContainer.style.minHeight = `${Math.ceil(
        Math.max(instance.height, scrollContainer.clientHeight),
      )}px`;

      if (
        handledRequestIdsByPath.get(relativePath) === revealRequestId ||
        pendingFramesByPath.has(relativePath)
      ) {
        return;
      }

      const reveal = () => {
        pendingFramesByPath.delete(relativePath);
        if (
          latestRequestIdsByPath.get(relativePath) !== revealRequestId ||
          !fileContainer.isConnected
        ) {
          return;
        }

        const linePosition = instance.getLinePosition(targetLine);
        if (!linePosition) return;

        const fileTop =
          scrollContainer.scrollTop +
          fileContainer.getBoundingClientRect().top -
          scrollContainer.getBoundingClientRect().top;
        const centeredTop = Math.max(
          0,
          fileTop +
            linePosition.top -
            Math.max(0, (scrollContainer.clientHeight - linePosition.height) / 2),
        );
        const maxScrollTop = Math.max(
          0,
          scrollContainer.scrollHeight - scrollContainer.clientHeight,
        );

        scrollContainer.scrollTop = Math.min(centeredTop, maxScrollTop);
        handledRequestIdsByPath.set(relativePath, revealRequestId);
      };

      pendingFramesByPath.set(relativePath, requestAnimationFrame(reveal));
    },
    [
      handledRequestIdsByPath,
      latestRequestIdsByPath,
      pendingFramesByPath,
      relativePath,
      revealLine,
      revealRequestId,
    ],
  );
}

interface EditableFileSurfaceProps {
  session: FileEditingSession<FileCommentAnnotationGroup>;
  composerDraftTarget: ScopedThreadRef | DraftId;
  contents: string;
  resolvedTheme: "light" | "dark";
  revealRequestId: number;
  wordWrap: boolean;
  onPostRender: FilePostRender;
  onContentsChange?: () => void;
}

interface FileSelectionOverride {
  revealRequestId: number;
  range: SelectedLineRange | null;
}

function useFileEditingSession({
  editingSessions,
  environmentId,
  cwd,
  relativePath,
  file,
  onPendingChange,
  onConflictChange,
  enabled,
}: {
  editingSessions: FilePreviewPanelProps["editingSessions"];
  environmentId: EnvironmentId;
  cwd: string;
  relativePath: string | null;
  file: ReturnType<typeof useProjectFileQuery>;
  onPendingChange: FilePreviewPanelProps["onPendingChange"];
  onConflictChange: FilePreviewPanelProps["onConflictChange"];
  enabled: boolean;
}): FileEditingSession<FileCommentAnnotationGroup> | null {
  const writeFile = useAtomCommand(projectEnvironment.writeFile);
  const writeFileIfUnchanged = useAtomCommand(projectEnvironment.writeFileIfUnchanged);
  return useMemo(() => {
    if (!enabled || !relativePath || !file.data) return null;
    // Only a server read (or a guarded save's committed version) says what is on disk and whether
    // the server guards saves: an optimistic draft has no version and would turn both off.
    const disk = file.disk;
    if (file.data.truncated || disk === null || disk.truncated) {
      // Nothing new starts here; a session that already holds the file's text keeps it. When
      // the file grew past the read limit, only a guarded session stays, so its edits and its
      // Overwrite disk choice remain on screen and an unguarded save cannot write old text.
      const existing = editingSessions.get(relativePath);
      if (existing === undefined || (file.data.truncated && !existing.watchesDisk)) return null;
      return editingSessions.getOrCreate(relativePath, () => existing);
    }
    const base = { version: disk.version, contents: disk.contents };
    return editingSessions.getOrCreate(
      relativePath,
      () =>
        new FileEditingSession<FileCommentAnnotationGroup>({
          cwd,
          relativePath,
          debounceMs: FILE_SAVE_DEBOUNCE_MS,
          base,
          // A server that returned no version has no guarded write either: save as before.
          persist: (savePath, contents, precondition) =>
            precondition === null
              ? writeFile({ environmentId, input: { cwd, relativePath: savePath, contents } })
              : writeFileIfUnchanged({
                  environmentId,
                  input: { cwd, relativePath: savePath, contents, precondition },
                }),
          onPendingChange: (savePath, pending) => onPendingChange(savePath, pending),
          onConfirmed: (savePath, contents, version) => {
            setProjectFileQueryData(environmentId, cwd, savePath, contents, version);
            confirmProjectFileQueryData(environmentId, cwd, savePath, contents);
          },
          onConflictChange: (savePath, conflicted) => onConflictChange?.(savePath, conflicted),
        }),
    );
  }, [
    cwd,
    editingSessions,
    enabled,
    environmentId,
    file.data,
    file.disk,
    onConflictChange,
    onPendingChange,
    relativePath,
    writeFile,
    writeFileIfUnchanged,
  ]);
}

/**
 * Watches the shown file's disk version while it is shown: a clean file reloads, an edited one
 * shows the conflict bar. Only the visible session is watched; a background one meets the disk
 * at its next save, which the server refuses if the file changed.
 */
function useFileDiskWatch({
  session,
  environmentId,
  cwd,
  diskCheckSignal,
}: {
  session: FileEditingSession<FileCommentAnnotationGroup> | null;
  environmentId: EnvironmentId;
  cwd: string;
  diskCheckSignal: string | null;
}): void {
  const getFileVersion = useAtomCommand(projectEnvironment.getFileVersion, {
    reportFailure: false,
  });
  const connection = useEnvironmentConnectionState(environmentId).data;
  // A new connection generation: the file may have changed while the environment was away.
  const reconnectSignal = connection?.phase === "connected" ? connection.generation : null;
  useEffect(() => {
    if (!session?.watchesDisk) return;
    const watcher = new FileDiskWatcher({
      session,
      getVersion: async (relativePath) => {
        const result = await getFileVersion({ environmentId, input: { cwd, relativePath } });
        return result._tag === "Success" ? result.value : null;
      },
      readFile: (relativePath) => rereadProjectFile(environmentId, cwd, relativePath),
    });
    watcher.start();
    return () => watcher.dispose();
  }, [cwd, environmentId, getFileVersion, session]);
  useEffect(() => {
    if (diskCheckSignal !== null || reconnectSignal !== null) session?.requestDiskCheck();
  }, [diskCheckSignal, reconnectSignal, session]);
}

/**
 * Drops the worker pool's highlighted lines for a session's `cacheKey` when its editable surface
 * goes away. Pierre caches those lines by `cacheKey` alone, and a highlight still in the worker
 * when the first edit lands is stored after the edit cleared the entry. The next surface for the
 * session would paint those pre-edit lines over the edited document, whose text and undo history
 * are intact. The cleanup runs before Pierre detaches the File, which cancels its pending
 * highlights, so no older text can be stored under the key afterwards.
 */
function useWorkerHighlightRelease(cacheKey: string): void {
  const workerPool = useWorkerPool();
  useLayoutEffect(() => {
    if (!workerPool) return;
    return () => {
      workerPool.evictFileFromCache(cacheKey);
    };
  }, [cacheKey, workerPool]);
}

function EditableFileSurface({
  session,
  composerDraftTarget,
  contents,
  resolvedTheme,
  revealRequestId,
  wordWrap,
  onPostRender,
  onContentsChange,
}: EditableFileSurfaceProps) {
  const relativePath = session.relativePath;
  const addReviewComment = useComposerDraftStore((store) => store.addReviewComment);
  const removeReviewComment = useComposerDraftStore((store) => store.removeReviewComment);
  const [lineAnnotations, setLineAnnotations] = useState<FileCommentLineAnnotation[]>([]);
  const [selectionOverride, setSelectionOverride] = useState<FileSelectionOverride | null>(null);
  const selectedRange =
    selectionOverride?.revealRequestId === revealRequestId ? selectionOverride.range : null;
  const setSelectedRange = useCallback(
    (range: SelectedLineRange | null) => {
      setSelectionOverride({ revealRequestId, range });
    },
    [revealRequestId],
  );
  const surfaceRef = useRef<HTMLDivElement>(null);
  const selectionFrameRef = useRef<number | null>(null);
  useFileSaveShortcut(surfaceRef, session);
  useWorkerHighlightRelease(session.cacheKey);
  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface) return;
    // Composition events cross Pierre's shadow root; a disk reload waits for the IME to finish.
    const start = () => session.setComposing(true);
    const end = () => session.setComposing(false);
    surface.addEventListener("compositionstart", start);
    surface.addEventListener("compositionend", end);
    return () => {
      surface.removeEventListener("compositionstart", start);
      surface.removeEventListener("compositionend", end);
      session.setComposing(false);
    };
  }, [session]);
  useEffect(() => {
    session.setEditorChangeHandler((nextFile, nextLineAnnotations) => {
      onContentsChange?.();
      if (!nextLineAnnotations) return;
      const remapped = remapFileCommentAnnotations(
        nextLineAnnotations as FileCommentLineAnnotation[],
      );
      setLineAnnotations(remapped);
      for (const annotation of remapped) {
        for (const entry of annotation.metadata.entries) {
          if (entry.kind !== "comment") continue;
          addReviewComment(
            composerDraftTarget,
            buildFileReviewComment({
              id: entry.id,
              filePath: session.relativePath,
              startLine: entry.startLine,
              endLine: entry.endLine,
              text: entry.text,
              contents: nextFile.contents,
            }),
          );
        }
      }
    });
    return () => session.setEditorChangeHandler(null);
  }, [addReviewComment, composerDraftTarget, onContentsChange, session]);

  const removeAnnotationEntry = useCallback(
    (entryId: string) => {
      setSelectedRange(null);
      removeReviewComment(composerDraftTarget, entryId);
      setLineAnnotations((current) => {
        return current.flatMap((annotation) => {
          const entries = annotation.metadata.entries.filter((entry) => entry.id !== entryId);
          return entries.length > 0 ? [{ ...annotation, metadata: { entries } }] : [];
        });
      });
    },
    [composerDraftTarget, removeReviewComment, setSelectedRange],
  );

  const submitAnnotationEntry = useCallback(
    (entryId: string, text: string) => {
      setSelectedRange(null);
      const entry = lineAnnotations
        .flatMap((annotation) => annotation.metadata.entries)
        .find((candidate) => candidate.id === entryId);
      if (entry) {
        addReviewComment(
          composerDraftTarget,
          buildFileReviewComment({
            id: entry.id,
            filePath: relativePath,
            startLine: entry.startLine,
            endLine: entry.endLine,
            text,
            contents,
          }),
        );
      }
      setLineAnnotations((current) =>
        current.map((annotation) => ({
          ...annotation,
          metadata: {
            entries: annotation.metadata.entries.map((annotationEntry) =>
              annotationEntry.id === entryId
                ? { ...annotationEntry, kind: "comment", text }
                : annotationEntry,
            ),
          },
        })),
      );
    },
    [
      addReviewComment,
      composerDraftTarget,
      contents,
      lineAnnotations,
      relativePath,
      setSelectedRange,
    ],
  );

  const beginComment = useCallback((range: SelectedLineRange) => {
    const { startLine, endLine } = normalizeFileCommentRange(range);
    const draftEntry: FileCommentAnnotationEntry = {
      id: nextFileCommentId(),
      kind: "draft",
      startLine,
      endLine,
      text: "",
    };
    setLineAnnotations((current) => {
      const withoutDraft = current.flatMap((annotation) => {
        const entries = annotation.metadata.entries.filter((entry) => entry.kind !== "draft");
        return entries.length > 0 ? [{ ...annotation, metadata: { entries } }] : [];
      });
      const existingIndex = withoutDraft.findIndex(
        (annotation) => annotation.lineNumber === endLine,
      );
      if (existingIndex < 0) {
        return [
          ...withoutDraft,
          {
            lineNumber: endLine,
            metadata: { entries: [draftEntry] },
          },
        ];
      }
      return withoutDraft.map((annotation, index) =>
        index === existingIndex
          ? {
              ...annotation,
              metadata: { entries: [...annotation.metadata.entries, draftEntry] },
            }
          : annotation,
      );
    });
  }, []);
  const hasOpenCommentForm = lineAnnotations.some((annotation) =>
    annotation.metadata.entries.some((entry) => entry.kind === "draft"),
  );
  useEffect(() => {
    const root = surfaceRef.current;
    if (!root) return;
    return installFileEditorDismissal({
      root,
      editor: session.editor,
      isBlocked: () => hasOpenCommentForm,
      onDismiss: () => setSelectedRange(null),
    });
  }, [hasOpenCommentForm, session, setSelectedRange]);
  const handleLineSelectionEnd = useCallback(
    (range: SelectedLineRange | null) => {
      setSelectedRange(range);
      if (range) {
        beginComment(range);
      }
    },
    [beginComment, setSelectedRange],
  );

  const handlePostRender = useCallback<FilePostRender>(
    (fileContainer, instance, phase) => {
      onPostRender(fileContainer, instance, phase);

      if (selectionFrameRef.current !== null) {
        cancelAnimationFrame(selectionFrameRef.current);
        selectionFrameRef.current = null;
      }
      if (phase === "unmount") return;

      selectionFrameRef.current = requestAnimationFrame(() => {
        selectionFrameRef.current = null;
        if (!fileContainer.isConnected) return;
        instance.setSelectedLines(selectedRange, { notify: false });
      });
    },
    [onPostRender, selectedRange],
  );

  return (
    <EditProvider createEditor={() => session.editor}>
      <div ref={surfaceRef} className="flex min-h-0 flex-1">
        <Virtualizer
          className="file-preview-virtualizer min-h-0 flex-1 overflow-auto"
          config={{
            overscrollSize: 600,
            intersectionObserverMargin: 1200,
          }}
        >
          <File<FileCommentAnnotationGroup>
            file={{
              name: relativePath,
              contents,
              cacheKey: session.cacheKey,
            }}
            options={{
              disableFileHeader: true,
              enableGutterUtility: !hasOpenCommentForm,
              enableLineSelection: !hasOpenCommentForm,
              onGutterUtilityClick: setSelectedRange,
              onLineSelectionChange: setSelectedRange,
              onLineSelectionEnd: handleLineSelectionEnd,
              overflow: wordWrap ? "wrap" : "scroll",
              theme: resolveDiffThemeName(resolvedTheme),
              themeType: resolvedTheme,
              unsafeCSS: FILE_LINK_REVEAL_UNSAFE_CSS,
              onPostRender: handlePostRender,
            }}
            selectedLines={selectedRange}
            lineAnnotations={lineAnnotations}
            renderAnnotation={(annotation) => (
              <div className="py-1">
                {annotation.metadata.entries.map((entry) => (
                  <LocalCommentAnnotation
                    key={entry.id}
                    kind={entry.kind}
                    rangeLabel={formatFileCommentRange(entry.startLine, entry.endLine)}
                    text={entry.text}
                    onCancel={() => removeAnnotationEntry(entry.id)}
                    onComment={(text) => submitAnnotationEntry(entry.id, text)}
                    onDelete={() => removeAnnotationEntry(entry.id)}
                  />
                ))}
              </div>
            )}
            className="min-h-full"
            edit
          />
        </Virtualizer>
      </div>
    </EditProvider>
  );
}

/** The formatting group with its image picker, which needs the file's folder. */
function RichMarkdownFormatting({
  cwd,
  environmentId,
  markdownPath,
  editor,
  onLink,
}: {
  cwd: string;
  environmentId: EnvironmentId;
  markdownPath: string;
  editor: RichMarkdownEditor | null;
  onLink: () => void;
}) {
  const insertImage = useInsertImage({ cwd, environmentId, markdownPath, editor });
  return (
    <>
      <RichMarkdownFormatGroup editor={editor} onLink={onLink} onImage={insertImage.pick} />
      <input {...insertImage.inputProps} />
    </>
  );
}

const READ_ONLY_MARKDOWN_NOTICE =
  "This file uses Markdown that the editor cannot change safely. Edit it in source view.";
function isDescendantCrossingShadow(ancestor: Element | null, candidate: Element | null): boolean {
  if (!ancestor || !candidate) return false;
  let current: Node | null = candidate;
  let hops = 0;
  while (current !== null && hops < 128) {
    hops += 1;
    if (current === ancestor) return true;
    if (current.parentNode) {
      current = current.parentNode;
      continue;
    }
    const root: Node | null =
      typeof current.getRootNode === "function" ? current.getRootNode() : null;
    if (root && "host" in root && (root as ShadowRoot).host) {
      current = (root as ShadowRoot).host;
      continue;
    }
    break;
  }
  return false;
}

function deepActiveElementIn(doc: Document): Element | null {
  let active: Element | null = doc.activeElement;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  return active;
}

function isTreeTextEntryElement(element: unknown, treeAside: HTMLElement | null): boolean {
  if (!treeAside || !(element instanceof Element)) return false;
  if (!isDescendantCrossingShadow(treeAside, element)) return false;
  const tag = element.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA") return true;
  if (element instanceof HTMLElement && element.isContentEditable) return true;
  return element.closest("[contenteditable='true'], [contenteditable='']") !== null;
}

function isEventInTreeTextEntry(
  event: KeyboardEvent,
  treeAside: HTMLElement | null,
  doc: Document,
): boolean {
  if (!treeAside) return false;
  if (isTreeTextEntryElement(event.target, treeAside)) return true;
  if (isTreeTextEntryElement(deepActiveElementIn(doc), treeAside)) return true;
  if (typeof event.composedPath === "function") {
    for (const node of event.composedPath()) {
      if (isTreeTextEntryElement(node, treeAside)) return true;
    }
  }
  return false;
}

const TOO_LARGE_MARKDOWN_NOTICE =
  "This file is too large to edit in rendered view. Edit it in source view.";

function RenderedMarkdownSurface({
  session,
  environmentId,
  cwd,
  contents,
  threadRef,
  notice = null,
  onContainerChange,
}: {
  session: FileEditingSession<FileCommentAnnotationGroup>;
  environmentId: EnvironmentId;
  cwd: string;
  contents: string;
  threadRef: ScopedThreadRef;
  notice?: string | null;
  onContainerChange?: (element: HTMLDivElement | null) => void;
}) {
  const relativePath = session.relativePath;
  const surfaceRef = useRef<HTMLDivElement>(null);
  useFileSaveShortcut(surfaceRef, session);
  // A line link opens source view without the toggle, so a ticked checkbox closes its visit here.
  useEffect(() => () => session.commitRichEdits(), [session]);

  // Unsaved source edits win over the file; once saved, the file wins, so a
  // change made on disk after the save shows here and a task toggle keeps it.
  return (
    <ScrollArea ref={surfaceRef} className="min-h-0 flex-1">
      {notice ? (
        <p
          className="mx-auto max-w-4xl px-6 pt-4 text-xs text-muted-foreground"
          data-read-only-markdown-notice
        >
          {notice}
        </p>
      ) : null}
      <div ref={onContainerChange} tabIndex={-1} className="outline-none">
        <ChatMarkdown
          text={session.unsavedContents ?? contents}
          cwd={cwd}
          threadRef={threadRef}
          markdownPath={relativePath}
          className="mx-auto max-w-4xl px-6 py-5"
          onTaskListChange={({ markerOffset, checked }) => {
            const currentContents =
              session.unsavedContents ??
              getOptimisticProjectFileQueryData(environmentId, cwd, relativePath)?.contents ??
              contents;
            const nextContents = setMarkdownTaskChecked(currentContents, markerOffset, checked);
            if (nextContents === currentContents) return;
            setProjectFileQueryData(environmentId, cwd, relativePath, nextContents);
            session.changeFromRichEditor(nextContents);
          }}
        />
      </div>
    </ScrollArea>
  );
}

function initialExplorerOpen(): boolean {
  try {
    return getLocalStorageItem(FILE_EXPLORER_STORAGE_KEY, Schema.Boolean) ?? true;
  } catch (error) {
    console.error(error);
    return true;
  }
}

export default function FilePreviewPanel({
  environmentId,
  cwd,
  projectName,
  relativePath,
  threadRef,
  composerDraftTarget,
  keybindings,
  availableEditors,
  revealLine,
  revealRequestId,
  onOpenFile,
  onPendingChange,
  onConflictChange,
  editingSessions,
  workspaceUnavailable = null,
  diskCheckSignal = null,
}: FilePreviewPanelProps) {
  const { resolvedTheme } = useTheme();
  const wordWrap = useClientSettings((settings) => settings.wordWrap);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environmentHttpBaseUrl = useEnvironmentHttpBaseUrl(environmentId);
  const createAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
  });
  const openPreview = useAtomCommand(previewEnvironment.open, {
    reportFailure: false,
  });
  // Which file the user switched to its source text (Markdown or SVG), as the editor shows it.
  const [sourceView, setSourceView] = useState<{
    path: string | null;
    revealRequestId: number | null;
  }>({ path: null, revealRequestId: null });
  const previewKind = relativePath ? filePreviewKind(relativePath) : "text";
  // An SVG is shown as an image unless the user asked for its source or a link points at a line.
  // A choice made since the latest link (same reveal request) wins over that link.
  const svgSource =
    previewKind === "svg" &&
    (sourceView.path === relativePath ||
      (revealLine !== null && sourceView.revealRequestId !== revealRequestId));
  const mediaKind = previewKind === "text" || svgSource ? null : previewKind;
  // Media is fetched from the asset route, so the text read (which refuses binary files) is skipped.
  const file = useProjectFileQuery(environmentId, cwd, mediaKind === null ? relativePath : null);
  const session = useFileEditingSession({
    editingSessions,
    environmentId,
    cwd,
    relativePath,
    file,
    onPendingChange,
    onConflictChange,
    enabled: workspaceUnavailable === null,
  });
  useFileDiskWatch({ session, environmentId, cwd, diskCheckSignal });
  const [explorerOpen, setExplorerOpen] = useState(initialExplorerOpen);
  const breadcrumbRef = useRef<HTMLDivElement>(null);
  const isMarkdown = relativePath ? isMarkdownPreviewFile(relativePath) : false;
  // Loads the editor when the panel opens, ahead of the first Markdown file; reading the file
  // alone is too short a head start. A failed load reaches the view's error boundary.
  useEffect(() => {
    preloadRichMarkdownSurface().catch(() => undefined);
  }, []);
  const renderMarkdownSource =
    isMarkdown && (sourceView.path === relativePath || revealLine !== null);
  const renderMarkdown = isMarkdown && !renderMarkdownSource && !file.data?.truncated;
  // A truncated read is shown read-only unless a guarded session kept the file's text.
  const truncatedPreview = file.data?.truncated === true && session === null;
  if (session && file.data && !renderMarkdown) {
    void session.editor;
  }
  const sessionSnapshot = useSyncExternalStore(
    session?.subscribe ?? subscribeUnavailable,
    session?.getSnapshot ?? readUnavailable,
    session?.getSnapshot ?? readUnavailable,
  );
  const renderedText =
    renderMarkdown && session && file.data ? (session.unsavedContents ?? file.data.contents) : null;
  // Decided when the rendered view opens a document; the rich editor's own saves do not reopen it.
  const richMode = useMemo(
    () =>
      relativePath && renderedText !== null ? richMarkdownMode(relativePath, renderedText) : null,
    // oxlint-disable-next-line react-hooks/exhaustive-deps
    [relativePath, session?.cacheKey, renderedText === null],
  );
  // What the rich surface reported for this document: its editor, or null when it cannot edit
  // the text it opened.
  const [richEditorState, setRichEditorState] = useState<{
    key: string | null;
    editor: RichMarkdownEditor | null;
    opened: string | null;
  }>({ key: null, editor: null, opened: null });
  const richEditorKey = session?.cacheKey ?? "";
  // A refusal holds only for the text it was made on, so a source edit that repairs the file
  // reopens it editable however rendered view returns (the toggle or a cleared line link).
  const richEditor =
    richEditorState.key === richEditorKey &&
    (richEditorState.editor !== null || richEditorState.opened === renderedText)
      ? richEditorState.editor
      : undefined;
  const onRichEditorChange = useCallback(
    (editor: RichMarkdownEditor | null, opened: string) =>
      setRichEditorState({ key: richEditorKey, editor, opened }),
    [richEditorKey],
  );
  const richEditable = richMode?.editable === true && richEditor !== null;
  const activeRichEditor = renderMarkdown && richEditable ? (richEditor ?? null) : null;
  const [linkDialogOpen, setLinkDialogOpen] = useState(false);
  // One history for the toolbar buttons and the desktop Edit menu.
  const editHistory = useMemo<FilesEditHistory | null>(() => {
    if (activeRichEditor) {
      return { undo: () => activeRichEditor.undo(), redo: () => activeRichEditor.redo() };
    }
    return session ? { undo: () => session.undo(), redo: () => session.redo() } : null;
  }, [activeRichEditor, session]);
  const editRegionRef = useRef<HTMLDivElement>(null);
  useFilesEditRegion(editRegionRef, editHistory);
  const richMarkdownWorkspace = useMemo(
    () => ({
      environmentId,
      threadId: threadRef.threadId,
      cwd,
      markdownPath: relativePath ?? "",
    }),
    [cwd, environmentId, relativePath, threadRef.threadId],
  );

  useSyncExternalStore(
    activeRichEditor?.subscribe ?? subscribeUnavailable,
    () => (activeRichEditor ? `${activeRichEditor.canUndo}:${activeRichEditor.canRedo}` : ""),
    () => "",
  );
  const diskConflict = sessionSnapshot.conflict;
  const deletedOnDisk = sessionSnapshot.deletedOnDisk;
  const canOpenInBrowser =
    relativePath !== null && canPreviewAnyUrlInRuntime() && isBrowserPreviewFile(relativePath);
  const absolutePath = relativePath ? resolvePathLinkTarget(relativePath, cwd) : null;
  // The header's Open in menu only exists for the local environment.
  const canOpenElsewhere = absolutePath !== null && environmentId === primaryEnvironmentId;
  const breadcrumbs = useMemo(
    () => (relativePath ? fileBreadcrumbs(projectName, relativePath) : []),
    [projectName, relativePath],
  );
  const showInFiles = useCallback(
    (path: string) => useRightPanelStore.getState().revealInFiles(threadRef, path),
    [threadRef],
  );
  const onFileLineReveal = useFileLineReveal(relativePath, revealLine, revealRequestId);

  const isSearchableFile =
    relativePath !== null &&
    mediaKind === null &&
    !deletedOnDisk &&
    file.failure !== "binary_file" &&
    file.data !== null;
  const [findState, setFindState] = useState<{
    open: boolean;
    query: string;
    activeIndex: number;
    stepSeq: number;
    sourceEditRev: number;
    nonSourceMatchCount: number;
    path: string | null;
    renderedMarkdownEl: HTMLDivElement | null;
  }>({
    open: false,
    query: "",
    activeIndex: 0,
    stepSeq: 0,
    sourceEditRev: 0,
    nonSourceMatchCount: 0,
    path: relativePath,
    renderedMarkdownEl: null,
  });
  const findOpen = findState.open;
  const findQuery = findState.query;
  const findActiveIndex = findState.activeIndex;
  const findStepSeq = findState.stepSeq;
  const sourceEditRev = findState.sourceEditRev;
  const nonSourceMatchCount = findState.nonSourceMatchCount;
  const renderedMarkdownEl = findState.renderedMarkdownEl;
  const setRenderedMarkdownEl = useCallback((el: HTMLDivElement | null) => {
    setFindState((prev) =>
      prev.renderedMarkdownEl === el ? prev : { ...prev, renderedMarkdownEl: el },
    );
  }, []);
  const setNonSourceMatchCount = useCallback((count: number) => {
    setFindState((prev) =>
      prev.nonSourceMatchCount === count ? prev : { ...prev, nonSourceMatchCount: count },
    );
  }, []);
  const [findHandles] = useState(() => ({
    inputRef: { current: null as HTMLInputElement | null },
    explorerAsideRef: { current: null as HTMLElement | null },
    previousFocus: null as Element | null,
    previousFocusOrigin: null as "editor" | "tree" | null,
    pierreContainer: null as HTMLElement | null,
    pierreInstance: null as VirtualizedFile<unknown> | null,
    lastScrolledStepSeq: -1,
    pierreFind: {
      active: false,
      matches: [] as readonly SourceFindMatch[],
      activeIndex: 0,
    },
  }));

  const showsRenderedMarkdown = isMarkdown && renderMarkdown && session !== null;
  const activeFindSurface: "none" | "tiptap" | "rendered-dom" | "source" = !isSearchableFile
    ? "none"
    : showsRenderedMarkdown && activeRichEditor
      ? "tiptap"
      : showsRenderedMarkdown
        ? "rendered-dom"
        : "source";

  // Close the find bar when the open file changes or becomes non-searchable (binary/media/deleted).
  if (findState.path !== relativePath) {
    setFindState((prev) => ({
      ...prev,
      path: relativePath,
      open: false,
      activeIndex: 0,
    }));
  }
  const showFindBar = findOpen && isSearchableFile;

  // Read the exact source string displayed by Pierre (including unversioned servers and cached reads).
  const sourceContents =
    activeFindSurface === "source"
      ? truncatedPreview
        ? (file.data?.contents ?? "")
        : session
          ? (session.retainedContents ??
            (file.data?.truncated ? session.documentContents : (file.data?.contents ?? "")))
          : (file.data?.contents ?? "")
      : "";
  const sourceMatches = useMemo<readonly SourceFindMatch[]>(
    () =>
      showFindBar && activeFindSurface === "source"
        ? findSourceMatches(sourceContents, findQuery)
        : [],
    // sessionSnapshot + sourceEditRev refresh counts on consecutive in-place source edits.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
    [activeFindSurface, findQuery, sessionSnapshot, showFindBar, sourceContents, sourceEditRev],
  );
  const handleSourceContentsChange = useCallback(() => {
    if (!findHandles.pierreFind.active) return;
    setFindState((prev) => ({ ...prev, sourceEditRev: prev.sourceEditRev + 1 }));
  }, [findHandles]);
  const findMatchCount =
    activeFindSurface === "source" ? sourceMatches.length : nonSourceMatchCount;
  const clampedFindActiveIndex =
    findMatchCount > 0 ? ((findActiveIndex % findMatchCount) + findMatchCount) % findMatchCount : 0;

  useLayoutEffect(() => {
    findHandles.pierreFind = {
      active: showFindBar && activeFindSurface === "source",
      matches: sourceMatches,
      activeIndex: clampedFindActiveIndex,
    };
  }, [activeFindSurface, clampedFindActiveIndex, findHandles, showFindBar, sourceMatches]);

  const onFilePostRender = useCallback<FilePostRender>(
    (fileContainer, instance, phase) => {
      onFileLineReveal(fileContainer, instance, phase);
      if (phase === "unmount") {
        clearPierreSourceHighlights(fileContainer.shadowRoot ?? fileContainer);
        if (findHandles.pierreContainer === fileContainer) {
          findHandles.pierreContainer = null;
          findHandles.pierreInstance = null;
        }
        return;
      }
      findHandles.pierreContainer = fileContainer;
      findHandles.pierreInstance =
        instance instanceof VirtualizedFile ? (instance as VirtualizedFile<unknown>) : null;
      const current = findHandles.pierreFind;
      if (current.active && current.matches.length > 0) {
        highlightPierreSourceMatches(
          fileContainer.shadowRoot ?? fileContainer,
          current.matches,
          current.activeIndex,
        );
      } else {
        clearPierreSourceHighlights(fileContainer.shadowRoot ?? fileContainer);
      }
    },
    [findHandles, onFileLineReveal],
  );

  const focusFindInput = useCallback(() => {
    const focusNow = () => {
      const input = findHandles.inputRef.current;
      if (!input) return;
      input.focus();
      input.select();
    };
    if (findHandles.inputRef.current) {
      focusNow();
    } else {
      requestAnimationFrame(focusNow);
    }
  }, [findHandles]);

  const openFind = useCallback(() => {
    if (!isSearchableFile) return;
    setFindState((prev) => {
      if (!prev.open) {
        let currentActive: Element | null =
          typeof document === "undefined" ? null : document.activeElement;
        while (currentActive?.shadowRoot?.activeElement) {
          currentActive = currentActive.shadowRoot.activeElement;
        }
        if (
          currentActive &&
          !currentActive.closest?.("[data-file-find-bar]") &&
          isDescendantCrossingShadow(editRegionRef.current, currentActive)
        ) {
          findHandles.previousFocus = currentActive;
          findHandles.previousFocusOrigin = "editor";
        } else if (
          currentActive &&
          isDescendantCrossingShadow(findHandles.explorerAsideRef.current, currentActive) &&
          !isTreeTextEntryElement(currentActive, findHandles.explorerAsideRef.current) &&
          currentActive.closest?.('[role="treeitem"]') !== null
        ) {
          findHandles.previousFocus = currentActive;
          findHandles.previousFocusOrigin = "tree";
        } else {
          findHandles.previousFocus = null;
          findHandles.previousFocusOrigin = null;
        }
        return { ...prev, open: true };
      }
      return prev;
    });
    focusFindInput();
  }, [findHandles, focusFindInput, isSearchableFile]);

  const closeFind = useCallback(() => {
    setFindState((prev) => (prev.open ? { ...prev, open: false } : prev));
    const previous = findHandles.previousFocus;
    const origin = findHandles.previousFocusOrigin;
    findHandles.previousFocus = null;
    findHandles.previousFocusOrigin = null;
    if (
      previous &&
      origin !== null &&
      typeof HTMLElement !== "undefined" &&
      previous instanceof HTMLElement &&
      previous.isConnected &&
      typeof previous.focus === "function"
    ) {
      previous.focus();
      return;
    }
    if (origin === "tree") {
      const selectedTreeRow =
        findHandles.explorerAsideRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
      if (selectedTreeRow && selectedTreeRow.isConnected) {
        selectedTreeRow.focus();
        return;
      }
    }
    const richEditableEl = editRegionRef.current?.querySelector<HTMLElement>(
      ".ProseMirror, [contenteditable='true']",
    );
    if (richEditableEl && richEditableEl.isConnected) {
      richEditableEl.focus();
      return;
    }
    const pierreEditable = findHandles.pierreContainer?.shadowRoot?.querySelector<HTMLElement>(
      "[contenteditable], [role='textbox']",
    );
    if (pierreEditable && pierreEditable.isConnected) {
      pierreEditable.focus();
      return;
    }
    if (renderedMarkdownEl && renderedMarkdownEl.isConnected) {
      renderedMarkdownEl.focus();
      return;
    }
    editRegionRef.current?.focus?.();
  }, [findHandles, renderedMarkdownEl]);

  const handleFindQueryChange = useCallback((nextQuery: string) => {
    setFindState((prev) => ({
      ...prev,
      query: nextQuery,
      activeIndex: 0,
      stepSeq: prev.stepSeq + 1,
    }));
  }, []);

  const stepFind = useCallback(
    (delta: 1 | -1) => {
      if (findMatchCount <= 0) return;
      setFindState((prev) => {
        const normalized = ((prev.activeIndex % findMatchCount) + findMatchCount) % findMatchCount;
        return {
          ...prev,
          activeIndex: (normalized + delta + findMatchCount) % findMatchCount,
          stepSeq: prev.stepSeq + 1,
        };
      });
    },
    [findMatchCount],
  );

  // Register this open searchable file for CommandPalette ("Find in file").
  useEffect(() => {
    if (!isSearchableFile) return;
    return registerSearchableFileFind({ open: openFind, focus: focusFindInput });
  }, [focusFindInput, isSearchableFile, openFind]);

  // Scoped Mod+F / custom `files.find` routing while focus is inside `[data-files-editor-surface]`.
  useEffect(() => {
    if (!isSearchableFile || typeof window === "undefined") return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const inTreeTextEntry = isEventInTreeTextEntry(
        event,
        findHandles.explorerAsideRef.current,
        document,
      );
      const filesEditorFocus =
        !inTreeTextEntry && isFilesEditorFocus(event.target, document.activeElement, event);
      const terminalFocus = isTerminalFocused();
      const terminalOpen = selectThreadHasTerminalSurface(
        useCenterPanelStore.getState().byThreadKey,
        useRightPanelStore.getState().byThreadKey,
        threadRef,
      );
      const chatFocus = isChatSurfaceFocus(event.target, document.activeElement, document.body);
      const command = resolveShortcutCommand(event, keybindings, {
        context: { terminalFocus, terminalOpen, chatFocus },
      });
      if (!shouldOpenFilesFind(command, event, keybindings, { filesEditorFocus })) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      openFind();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [isSearchableFile, keybindings, openFind, threadRef]);

  // Surface 1: TipTap ProseMirror cross-mark search & inline decorations.
  useEffect(() => {
    if (activeFindSurface !== "tiptap" || !activeRichEditor) return;
    if (!showFindBar || findQuery.length === 0) {
      activeRichEditor.setFind?.("", 0);
      setNonSourceMatchCount(0);
      return;
    }
    const existing = activeRichEditor.getFindState?.();
    const needsSync =
      !existing ||
      existing.query !== findQuery ||
      existing.activeIndex !== findActiveIndex ||
      findHandles.lastScrolledStepSeq !== findStepSeq;
    if (needsSync) {
      const result = activeRichEditor.setFind?.(findQuery, findActiveIndex);
      const count = result?.count ?? 0;
      const nextActive = result?.activeIndex ?? 0;
      setFindState((prev) =>
        prev.nonSourceMatchCount === count && prev.activeIndex === nextActive
          ? prev
          : { ...prev, nonSourceMatchCount: count, activeIndex: nextActive },
      );
      if (result && result.count > 0 && findHandles.lastScrolledStepSeq !== findStepSeq) {
        findHandles.lastScrolledStepSeq = findStepSeq;
        activeRichEditor.scrollToFindMatch?.(result.activeIndex);
      }
    }
    const unsubscribe = activeRichEditor.subscribe(() => {
      const latest = activeRichEditor.getFindState?.() ?? {
        query: findQuery,
        count: activeRichEditor.getFindCount?.() ?? 0,
        activeIndex: findActiveIndex,
      };
      setFindState((prev) =>
        prev.nonSourceMatchCount === latest.count && prev.activeIndex === latest.activeIndex
          ? prev
          : {
              ...prev,
              nonSourceMatchCount: latest.count,
              activeIndex: latest.activeIndex,
            },
      );
    });
    return () => {
      unsubscribe();
    };
  }, [
    activeFindSurface,
    activeRichEditor,
    findActiveIndex,
    findHandles,
    findQuery,
    findStepSeq,
    setNonSourceMatchCount,
    showFindBar,
  ]);

  useEffect(() => {
    if (!activeRichEditor) return;
    return () => {
      activeRichEditor.setFind?.("", 0);
    };
  }, [activeRichEditor]);

  // Surface 2: Read-only RenderedMarkdownSurface DOM nearest-block search & CSS highlights.
  useEffect(() => {
    if (activeFindSurface !== "rendered-dom" || !renderedMarkdownEl) return;
    if (!showFindBar || findQuery.length === 0) {
      clearRenderedMarkdownFindHighlights(renderedMarkdownEl);
      setNonSourceMatchCount(0);
      return;
    }
    const scan = (scrollActive: boolean) => {
      const matches = findRenderedMarkdownMatches(renderedMarkdownEl, findQuery);
      setNonSourceMatchCount(matches.length);
      const normalized =
        matches.length > 0
          ? ((findActiveIndex % matches.length) + matches.length) % matches.length
          : 0;
      applyRenderedMarkdownFindHighlights(renderedMarkdownEl, matches, normalized, {
        scrollActive,
      });
    };
    scan(true);
    let observer: MutationObserver | null = null;
    if (typeof MutationObserver === "function") {
      observer = new MutationObserver((records) => {
        const relevant = records.some(
          (record) =>
            record.type !== "attributes" ||
            !(record.attributeName?.startsWith("data-file-find-") ?? false),
        );
        if (relevant) {
          scan(false);
        }
      });
      observer.observe(renderedMarkdownEl, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["hidden", "open", "style", "data-markdown-details-open"],
      });
    }
    return () => {
      observer?.disconnect();
      clearRenderedMarkdownFindHighlights(renderedMarkdownEl);
    };
  }, [
    activeFindSurface,
    file.data?.contents,
    findActiveIndex,
    findQuery,
    findStepSeq,
    renderedMarkdownEl,
    sessionSnapshot,
    setNonSourceMatchCount,
    showFindBar,
  ]);

  // Surface 3: Virtualized Pierre source measured getLinePosition reveal + shadow-root highlights.
  useEffect(() => {
    if (activeFindSurface !== "source") return;
    const container = findHandles.pierreContainer;
    if (!showFindBar || sourceMatches.length === 0) {
      if (container) {
        clearPierreSourceHighlights(container.shadowRoot ?? container);
      }
      return;
    }
    const activeMatch = sourceMatches[clampedFindActiveIndex];
    if (!container || !activeMatch) return;

    const scrollHorizontalIfNeeded = (targetContainer: HTMLElement, range: Range | null) => {
      if (wordWrap || !range || typeof range.getBoundingClientRect !== "function") return;
      const scrollContainer =
        targetContainer.shadowRoot?.querySelector<HTMLElement>("[data-code]") ??
        targetContainer.closest<HTMLElement>(".file-preview-virtualizer");
      if (!scrollContainer) return;
      const rect = range.getBoundingClientRect();
      if (rect.width <= 0 && rect.height <= 0) return;
      const containerRect = scrollContainer.getBoundingClientRect();
      if (rect.left < containerRect.left || rect.right > containerRect.right) {
        const offsetLeft = scrollContainer.scrollLeft + (rect.left - containerRect.left);
        const centeredLeft = Math.max(
          0,
          offsetLeft - Math.max(0, (scrollContainer.clientWidth - rect.width) / 2),
        );
        scrollContainer.scrollLeft = Math.min(
          centeredLeft,
          Math.max(0, scrollContainer.scrollWidth - scrollContainer.clientWidth),
        );
      }
    };

    const shouldScroll = findHandles.lastScrolledStepSeq !== findStepSeq;
    findHandles.lastScrolledStepSeq = findStepSeq;

    const instance = findHandles.pierreInstance;
    if (shouldScroll && container.isConnected && instance) {
      const scrollContainer = container.closest<HTMLElement>(".file-preview-virtualizer");
      const linePosition = instance.getLinePosition(activeMatch.line);
      if (scrollContainer && linePosition) {
        container.style.minHeight = `${Math.ceil(
          Math.max(instance.height, scrollContainer.clientHeight),
        )}px`;
        const fileTop =
          scrollContainer.scrollTop +
          container.getBoundingClientRect().top -
          scrollContainer.getBoundingClientRect().top;
        const centeredTop = Math.max(
          0,
          fileTop +
            linePosition.top -
            Math.max(0, (scrollContainer.clientHeight - linePosition.height) / 2),
        );
        const maxScrollTop = Math.max(
          0,
          scrollContainer.scrollHeight - scrollContainer.clientHeight,
        );
        scrollContainer.scrollTop = Math.min(centeredTop, maxScrollTop);
      }
    }

    const immediate = highlightPierreSourceMatches(
      container.shadowRoot ?? container,
      sourceMatches,
      clampedFindActiveIndex,
    );
    if (shouldScroll) {
      scrollHorizontalIfNeeded(container, immediate.activeRange);
    }

    const frameId = requestAnimationFrame(() => {
      const latestContainer = findHandles.pierreContainer;
      if (!latestContainer || !latestContainer.isConnected) return;
      const painted = highlightPierreSourceMatches(
        latestContainer.shadowRoot ?? latestContainer,
        sourceMatches,
        clampedFindActiveIndex,
      );
      if (shouldScroll) {
        scrollHorizontalIfNeeded(latestContainer, painted.activeRange);
      }
    });
    return () => cancelAnimationFrame(frameId);
  }, [
    activeFindSurface,
    clampedFindActiveIndex,
    findHandles,
    findStepSeq,
    showFindBar,
    sourceMatches,
    wordWrap,
  ]);

  const findShortcut = useMemo(() => filesFindShortcutLabel(keybindings), [keybindings]);

  useEffect(() => {
    if (!relativePath) return;
    const currentCrumb = breadcrumbRef.current?.querySelector<HTMLElement>(
      "[data-current-file-crumb='true']",
    );
    currentCrumb?.scrollIntoView({ block: "nearest", inline: "end" });
  }, [relativePath]);

  const toggleExplorer = () => {
    setExplorerOpen((current) => {
      const next = !current;
      try {
        setLocalStorageItem(FILE_EXPLORER_STORAGE_KEY, next, Schema.Boolean);
      } catch (error) {
        console.error(error);
      }
      return next;
    });
  };

  const handleOpenInBrowser = useCallback(() => {
    if (!absolutePath || !environmentHttpBaseUrl) return;
    void (async () => {
      const result = await openFileInPreview({
        threadRef,
        filePath: absolutePath,
        httpBaseUrl: environmentHttpBaseUrl,
        createAssetUrl,
        openPreview,
      });
      if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
        return;
      }
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Unable to open file in browser",
          description: error instanceof Error ? error.message : "An error occurred.",
        }),
      );
    })();
  }, [absolutePath, createAssetUrl, environmentHttpBaseUrl, openPreview, threadRef]);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
      {relativePath ? (
        <div className="surface-subheader gap-2 px-3" data-surface-subheader>
          <ScrollArea
            ref={breadcrumbRef}
            hideScrollbars
            scrollFade
            className="min-w-0 flex-1 rounded-none"
            data-file-breadcrumbs
          >
            <FileBreadcrumbTrail
              breadcrumbs={breadcrumbs}
              projectName={projectName}
              onReveal={showInFiles}
            />
          </ScrollArea>
          {absolutePath && environmentId === primaryEnvironmentId ? (
            <OpenInPicker
              environmentId={environmentId}
              keybindings={keybindings}
              availableEditors={availableEditors}
              openInCwd={absolutePath}
              compact
              enableShortcut={false}
            />
          ) : null}
          {canOpenInBrowser ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Toggle
                    className="shrink-0"
                    pressed={false}
                    onPressedChange={handleOpenInBrowser}
                    aria-label="Open file in preview browser"
                    variant="ghost"
                    size="sm"
                  >
                    <Globe2 className="size-3.5" />
                  </Toggle>
                }
              />
              <TooltipPopup>Open file in preview browser</TooltipPopup>
            </Tooltip>
          ) : null}
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  className="shrink-0"
                  onClick={() => showInFiles(relativePath)}
                  aria-label="Show in Files"
                  variant="ghost"
                  size="icon-sm"
                >
                  <FolderSearch className="size-3.5" />
                </Button>
              }
            />
            <TooltipPopup>Show in Files</TooltipPopup>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <Toggle
                  className="shrink-0"
                  pressed={explorerOpen}
                  onPressedChange={toggleExplorer}
                  aria-label={explorerOpen ? "Hide file explorer" : "Show file explorer"}
                  variant="ghost"
                  size="sm"
                >
                  <FolderTree className="size-3.5" />
                </Toggle>
              }
            />
            <TooltipPopup>
              {explorerOpen ? "Hide file explorer" : "Show file explorer"}
            </TooltipPopup>
          </Tooltip>
        </div>
      ) : null}
      {relativePath !== null && mediaKind === null ? (
        <div {...{ [FILES_EDITOR_SURFACE_ATTRIBUTE]: "true" }}>
          <FileEditorToolbar
            savePhase={
              sessionSnapshot.editPending && sessionSnapshot.save.phase === "clean"
                ? "pending"
                : sessionSnapshot.save.phase
            }
            confirmedRevision={sessionSnapshot.save.confirmedRevision}
            canSave={sessionSnapshot.save.canSave || sessionSnapshot.editPending}
            canUndo={
              !deletedOnDisk &&
              (renderMarkdown ? (activeRichEditor?.canUndo ?? false) : sessionSnapshot.canUndo)
            }
            canRedo={
              !deletedOnDisk &&
              (renderMarkdown ? (activeRichEditor?.canRedo ?? false) : sessionSnapshot.canRedo)
            }
            cleanStatus={
              truncatedPreview || (file.error && file.data === null)
                ? "Editing unavailable"
                : workspaceUnavailable
            }
            saveBlockedReason={diskConflict ? fileDiskConflictSaveReason(diskConflict) : null}
            formatting={
              isMarkdown ? (
                <RichMarkdownFormatting
                  cwd={cwd}
                  environmentId={environmentId}
                  markdownPath={relativePath}
                  editor={activeRichEditor}
                  onLink={() => setLinkDialogOpen(true)}
                />
              ) : undefined
            }
            markdownView={
              isMarkdown
                ? {
                    rendered: renderMarkdown,
                    onRenderedChange: (rendered) => {
                      // The rendered visit reaches the source editor's history as one step.
                      if (!rendered) session?.commitRichEdits();
                      setSourceView({
                        path: rendered ? null : relativePath,
                        revealRequestId: rendered ? null : revealRequestId,
                      });
                    },
                  }
                : previewKind === "svg"
                  ? {
                      rendered: false,
                      // The image reads the file from disk, so wait for edits to be saved; if the
                      // save fails, stay on the source with the edits (the toolbar says so).
                      onRenderedChange: () => {
                        void (async () => {
                          if ((await session?.settle()) === "failed") return;
                          setSourceView({ path: null, revealRequestId });
                        })();
                      },
                      showSourceLabel: "Show SVG source",
                      showRenderedLabel: "Show SVG as image",
                    }
                  : undefined
            }
            onSave={() => {
              if (session) saveFile(session);
            }}
            onUndo={() => editHistory?.undo()}
            onRedo={() => editHistory?.redo()}
            onFind={isSearchableFile ? openFind : undefined}
            findShortcutLabel={findShortcut}
            findOpen={showFindBar}
          />
          {showFindBar ? (
            <FileFindBar
              query={findQuery}
              matchCount={findMatchCount}
              activeIndex={clampedFindActiveIndex}
              isTruncated={truncatedPreview}
              inputRef={findHandles.inputRef}
              onQueryChange={handleFindQueryChange}
              onNext={() => stepFind(1)}
              onPrevious={() => stepFind(-1)}
              onClose={closeFind}
            />
          ) : null}
        </div>
      ) : null}
      {activeRichEditor && linkDialogOpen ? (
        <RichMarkdownLinkPopover editor={activeRichEditor} open onOpenChange={setLinkDialogOpen} />
      ) : null}
      {session && diskConflict ? (
        <FileDiskConflictBar
          conflict={diskConflict}
          confirmReload={renderMarkdown || diskConflict.reason === "deleted"}
          onReload={() => {
            // A task ticked during the conflict left an overlay the views would prefer over the
            // disk text the conflict's read put in the query.
            clearProjectFileQueryData(environmentId, cwd, session.relativePath);
            session.reloadFromDisk();
            explainUndeliveredEdit(session);
          }}
          onOverwrite={() => {
            session.overwriteDisk();
            explainUndeliveredEdit(session);
          }}
        />
      ) : null}
      {relativePath && file.data && truncatedPreview ? (
        <div className="shrink-0 border-b border-amber-500/20 bg-amber-500/8 px-3 py-1.5 text-xs text-amber-700 dark:text-amber-300">
          Preview limited to the first 1 MB of a {file.data.byteLength.toLocaleString()} byte file.
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div
          ref={editRegionRef}
          tabIndex={isSearchableFile ? -1 : undefined}
          {...(isSearchableFile ? { [FILES_EDITOR_SURFACE_ATTRIBUTE]: "true" } : {})}
          className={cn(
            "min-w-0 flex-1 flex-col overflow-hidden outline-none",
            relativePath ? "flex" : "hidden",
          )}
        >
          {relativePath && mediaKind !== null ? (
            <FileMediaPreview
              kind={mediaKind}
              environmentId={environmentId}
              threadId={threadRef.threadId}
              absolutePath={absolutePath}
              httpBaseUrl={environmentHttpBaseUrl}
              fileName={relativePath.slice(relativePath.lastIndexOf("/") + 1)}
              canOpenElsewhere={canOpenElsewhere}
              onViewSource={
                mediaKind === "svg"
                  ? () => setSourceView({ path: relativePath, revealRequestId })
                  : undefined
              }
            />
          ) : relativePath && deletedOnDisk ? (
            <div
              className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-xs leading-relaxed text-muted-foreground"
              data-file-deleted-on-disk
            >
              Deleted on disk. It reopens here if the file comes back.
            </div>
          ) : relativePath && file.failure === "binary_file" ? (
            <div
              className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1 px-6 text-center"
              data-file-binary-notice
            >
              <p className="text-sm font-medium text-foreground">No preview for this file type</p>
              <p className="max-w-sm text-xs leading-relaxed text-muted-foreground">
                {canOpenElsewhere
                  ? "It isn't text, an image, a PDF or audio. Use Open in above to open it in another app."
                  : "It isn't text, an image, a PDF or audio. Open it from the machine this environment runs on."}
              </p>
            </div>
          ) : relativePath && file.error && file.data === null ? (
            <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-xs leading-relaxed text-destructive">
              {file.error}
            </div>
          ) : relativePath && file.data === null ? (
            <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
              <LoaderCircle className="size-5 animate-spin" />
            </div>
          ) : relativePath && file.data ? (
            isMarkdown && renderMarkdown && session ? (
              richEditable ? (
                <RichMarkdownView
                  key={session.cacheKey}
                  session={session}
                  contents={session.unsavedContents ?? file.data.contents}
                  onEditorChange={onRichEditorChange}
                  workspace={richMarkdownWorkspace}
                  fallback={
                    <RenderedMarkdownSurface
                      session={session}
                      environmentId={environmentId}
                      cwd={cwd}
                      threadRef={threadRef}
                      contents={file.data.contents}
                      onContainerChange={setRenderedMarkdownEl}
                    />
                  }
                />
              ) : (
                <RenderedMarkdownSurface
                  session={session}
                  environmentId={environmentId}
                  cwd={cwd}
                  threadRef={threadRef}
                  contents={file.data.contents}
                  onContainerChange={setRenderedMarkdownEl}
                  notice={
                    richMode?.editable === false && richMode.reason === "too-large"
                      ? TOO_LARGE_MARKDOWN_NOTICE
                      : READ_ONLY_MARKDOWN_NOTICE
                  }
                />
              )
            ) : truncatedPreview ? (
              <Virtualizer
                key={`${relativePath}:${resolvedTheme}:${file.data.byteLength}`}
                className="file-preview-virtualizer min-h-0 flex-1 overflow-auto"
                config={{
                  overscrollSize: 600,
                  intersectionObserverMargin: 1200,
                }}
              >
                <File
                  file={{
                    name: relativePath,
                    contents: file.data.contents,
                    cacheKey: projectFileCacheKey(cwd, relativePath, file.data.contents),
                  }}
                  options={{
                    disableFileHeader: true,
                    overflow: wordWrap ? "wrap" : "scroll",
                    theme: resolveDiffThemeName(resolvedTheme),
                    themeType: resolvedTheme,
                    unsafeCSS: FILE_LINK_REVEAL_UNSAFE_CSS,
                    onPostRender: onFilePostRender,
                  }}
                  className="min-h-full"
                />
              </Virtualizer>
            ) : session ? (
              <EditableFileSurface
                key={`${relativePath}:${resolvedTheme}`}
                session={session}
                composerDraftTarget={composerDraftTarget}
                contents={
                  session.retainedContents ??
                  (file.data.truncated ? session.documentContents : file.data.contents)
                }
                resolvedTheme={resolvedTheme}
                revealRequestId={revealRequestId}
                wordWrap={wordWrap}
                onPostRender={onFilePostRender}
                onContentsChange={handleSourceContentsChange}
              />
            ) : (
              <Virtualizer className="file-preview-virtualizer min-h-0 flex-1 overflow-auto">
                <File
                  file={{
                    name: relativePath,
                    contents: file.data.contents,
                    cacheKey: projectFileCacheKey(cwd, relativePath, file.data.contents),
                  }}
                  options={{
                    disableFileHeader: true,
                    overflow: wordWrap ? "wrap" : "scroll",
                    theme: resolveDiffThemeName(resolvedTheme),
                    themeType: resolvedTheme,
                    unsafeCSS: FILE_LINK_REVEAL_UNSAFE_CSS,
                    onPostRender: onFilePostRender,
                  }}
                  className="min-h-full"
                />
              </Virtualizer>
            )
          ) : null}
        </div>
        {explorerOpen || relativePath === null ? (
          <aside
            ref={findHandles.explorerAsideRef}
            {...(isSearchableFile && relativePath !== null
              ? { [FILES_EDITOR_SURFACE_ATTRIBUTE]: "true" }
              : {})}
            className={cn(
              "flex min-h-0 shrink-0 bg-background",
              relativePath
                ? "w-[min(22rem,46%)] min-w-64 border-l border-panel-separator"
                : "min-w-0 flex-1",
            )}
          >
            <FileBrowserPanel
              key={`${environmentId}:${cwd}`}
              environmentId={environmentId}
              cwd={cwd}
              projectName={projectName}
              threadRef={threadRef}
              availableEditors={availableEditors}
              onOpenFile={onOpenFile}
              onBeginPathMutation={(request) => editingSessions.beginPathMutation(request)}
              workspaceUnavailable={workspaceUnavailable}
            />
          </aside>
        ) : null}
      </div>
    </div>
  );
}
