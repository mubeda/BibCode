import { Code2, Eye, LoaderCircle, Redo2, Save, Search, Undo2 } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";

import { isMacPlatform } from "../../lib/platform";
import { Button } from "../ui/button";
import { Toggle } from "../ui/toggle";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

import type { FileSavePhase } from "./fileSaveCoordinator";

const SAVED_INDICATOR_DURATION_MS = 1_500;

/**
 * The Redo tooltip: every redo chord that works on the platform in the active view. Ctrl+Y works
 * only off macOS; on macOS the rendered editor also redoes with Cmd+Y and the source editor does not.
 */
export function redoShortcutLabel(isMac: boolean, rendered: boolean): string {
  if (!isMac) return "Redo (Shift+Ctrl+Z or Ctrl+Y)";
  return rendered ? "Redo (Shift+Cmd+Z or Cmd+Y)" : "Redo (Shift+Cmd+Z)";
}

/** A file shown either rendered (Markdown, SVG image) or as the source text in the editor. */
export interface FileEditorMarkdownView {
  readonly rendered: boolean;
  readonly onRenderedChange: (rendered: boolean) => void;
  /** Labels for the switch; Markdown's by default. */
  readonly showSourceLabel?: string;
  readonly showRenderedLabel?: string;
}

export interface FileEditorToolbarProps {
  readonly savePhase: FileSavePhase;
  readonly confirmedRevision: number;
  readonly canSave: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly cleanStatus: string | null;
  /**
   * Why no save may run now (the file changed on disk under these edits). Save is disabled with
   * this reason, and a refused save does not offer the generic retry.
   */
  readonly saveBlockedReason?: string | null;
  readonly markdownView?: FileEditorMarkdownView | undefined;
  /** Controls shown between Redo and the view toggle, such as the Markdown formatting group. */
  readonly formatting?: ReactNode;
  readonly onSave: () => void;
  readonly onUndo: () => void;
  readonly onRedo: () => void;
  readonly onFind?: (() => void) | undefined;
  readonly findShortcutLabel?: string | null | undefined;
  readonly findOpen?: boolean | undefined;
}

function ToolbarAction({
  label,
  tooltip,
  disabled,
  className,
  onClick,
  children,
}: {
  readonly label: string;
  readonly tooltip: string;
  readonly disabled: boolean;
  readonly className?: string;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            aria-label={disabled ? label : undefined}
            className="inline-flex shrink-0"
            tabIndex={disabled ? 0 : undefined}
          >
            <Button
              aria-label={label}
              className={className}
              disabled={disabled}
              size="icon-xs"
              variant="ghost"
              onClick={onClick}
            >
              {children}
            </Button>
          </span>
        }
      />
      <TooltipPopup>{tooltip}</TooltipPopup>
    </Tooltip>
  );
}

export function FileEditorToolbar({
  savePhase,
  confirmedRevision,
  canSave,
  canUndo,
  canRedo,
  cleanStatus,
  saveBlockedReason = null,
  markdownView,
  formatting,
  onSave,
  onUndo,
  onRedo,
  onFind,
  findShortcutLabel,
  findOpen = false,
}: FileEditorToolbarProps) {
  const [observedSave, setObservedSave] = useState({ confirmedRevision, savePhase });
  // The revision whose save the notice shows; each newer save restarts its countdown.
  const [savedRevision, setSavedRevision] = useState<number | null>(null);
  if (
    observedSave.confirmedRevision !== confirmedRevision ||
    observedSave.savePhase !== savePhase
  ) {
    setObservedSave({ confirmedRevision, savePhase });
    if (savePhase !== "clean") {
      setSavedRevision(null);
    } else if (confirmedRevision > observedSave.confirmedRevision) {
      setSavedRevision(confirmedRevision);
    }
  }

  useEffect(() => {
    if (savedRevision === null) return;
    const timeout = setTimeout(() => setSavedRevision(null), SAVED_INDICATOR_DURATION_MS);
    return () => clearTimeout(timeout);
  }, [savedRevision]);
  const showSaved = savedRevision !== null;

  const saveFailed = savePhase === "failed" && saveBlockedReason === null;
  const status =
    savePhase === "pending" || (savePhase === "failed" && !saveFailed)
      ? "Unsaved changes"
      : savePhase === "saving"
        ? "Saving…"
        : saveFailed
          ? "Save failed, retry"
          : showSaved
            ? "Saved"
            : cleanStatus;
  const statusClassName = saveFailed
    ? "ml-2 min-w-0 shrink truncate text-xs text-destructive empty:hidden"
    : "ml-2 min-w-0 shrink truncate text-xs text-muted-foreground empty:hidden";
  const viewLabel = markdownView?.rendered
    ? (markdownView.showSourceLabel ?? "Show markdown source")
    : (markdownView?.showRenderedLabel ?? "Show rendered markdown");
  const saveEnabled = canSave && saveBlockedReason === null;
  const saveActionClassName = saveFailed
    ? "text-destructive hover:text-destructive"
    : saveEnabled
      ? "text-foreground hover:text-foreground"
      : "text-muted-foreground hover:text-muted-foreground";

  const isMac = isMacPlatform(navigator.platform);
  const findTooltip = findShortcutLabel
    ? `Find in file (${findShortcutLabel})`
    : `Find in file (${isMac ? "Cmd+F" : "Ctrl+F"})`;

  return (
    <div
      className="flex h-9 min-h-9 min-w-0 shrink-0 items-center gap-1 overflow-hidden border-b border-panel-separator bg-background px-3"
      data-file-editor-toolbar
    >
      <div className="flex shrink-0 items-center gap-1">
        <ToolbarAction
          className={saveActionClassName}
          disabled={!saveEnabled}
          label="Save file"
          tooltip={saveBlockedReason ?? "Save file (Ctrl/Cmd+S)"}
          onClick={onSave}
        >
          {savePhase === "saving" ? (
            <LoaderCircle className="animate-spin text-current" />
          ) : (
            <Save className="text-current" />
          )}
        </ToolbarAction>
        <ToolbarAction
          className={
            canUndo
              ? "text-foreground hover:text-foreground"
              : "text-muted-foreground hover:text-muted-foreground"
          }
          disabled={!canUndo}
          label="Undo"
          tooltip="Undo (Ctrl/Cmd+Z)"
          onClick={onUndo}
        >
          <Undo2 className="text-current" />
        </ToolbarAction>
        <ToolbarAction
          className={
            canRedo
              ? "text-foreground hover:text-foreground"
              : "text-muted-foreground hover:text-muted-foreground"
          }
          disabled={!canRedo}
          label="Redo"
          tooltip={redoShortcutLabel(isMac, markdownView?.rendered ?? false)}
          onClick={onRedo}
        >
          <Redo2 className="text-current" />
        </ToolbarAction>
      </div>
      {formatting ? (
        <>
          <span
            aria-orientation="vertical"
            className="mx-1 h-4 w-px shrink-0 bg-border/60"
            role="separator"
          />
          <div
            className="min-w-0 shrink overflow-x-auto [scrollbar-width:thin]"
            data-file-editor-formatting-scroll=""
            onWheel={(event) => {
              const scroller = event.currentTarget;
              if (scroller.scrollWidth <= scroller.clientWidth) return;
              if (event.deltaY === 0 || event.deltaX !== 0) return;
              scroller.scrollLeft += event.deltaY;
              event.preventDefault();
            }}
          >
            <div className="flex w-max items-center gap-1">{formatting}</div>
          </div>
        </>
      ) : null}
      {markdownView || onFind ? (
        <div className="flex shrink-0 items-center gap-1" data-file-editor-trailing="">
          {markdownView ? (
            <>
              <span
                aria-orientation="vertical"
                className="mx-1 h-4 w-px shrink-0 bg-border/60"
                role="separator"
              />
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Toggle
                      aria-label={viewLabel}
                      pressed={markdownView.rendered}
                      size="xs"
                      variant="ghost"
                      onPressedChange={(rendered) => markdownView.onRenderedChange(rendered)}
                    >
                      {markdownView.rendered ? (
                        <Code2 className="size-3.5" />
                      ) : (
                        <Eye className="size-3.5" />
                      )}
                    </Toggle>
                  }
                />
                <TooltipPopup>{viewLabel}</TooltipPopup>
              </Tooltip>
            </>
          ) : null}
          {onFind ? (
            <>
              <span
                aria-orientation="vertical"
                className="mx-1 h-4 w-px shrink-0 bg-border/60"
                role="separator"
              />
              <ToolbarAction
                className={
                  findOpen
                    ? "bg-accent text-foreground hover:text-foreground"
                    : "text-foreground hover:text-foreground"
                }
                disabled={false}
                label="Find in file"
                tooltip={findTooltip}
                onClick={onFind}
              >
                <Search className="text-current" />
              </ToolbarAction>
            </>
          ) : null}
        </div>
      ) : null}
      <span className={statusClassName} aria-live="polite">
        {status}
      </span>
    </div>
  );
}
