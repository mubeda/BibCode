import { projectKey } from "@bibcode/client-runtime/state/entities";
import type { ScopedProjectRef } from "@bibcode/contracts";
import { Columns2Icon, ExternalLinkIcon, Rows3Icon, WrapTextIcon } from "lucide-react";
import { memo, type ReactNode, useCallback, useState } from "react";

import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { type GitManagerDiffStyle, useGitManagerStore } from "../../../gitManagerStore";
import { GitManagerDisabledReasonButton } from "../GitManagerDisabledReasonButton";

export function useGitManagerDiffPreferences(projectRef?: ScopedProjectRef | null) {
  const storeKey = projectRef ? projectKey(projectRef) : null;
  const [localDiffStyle, setLocalDiffStyle] = useState<GitManagerDiffStyle>("unified");
  const [localDiffWrap, setLocalDiffWrap] = useState(false);

  const selectDiffStyle = useCallback(
    (state: ReturnType<typeof useGitManagerStore.getState>) =>
      storeKey === null ? undefined : state.toolbarByProjectKey?.[storeKey]?.diffStyle,
    [storeKey],
  );
  const selectDiffWrap = useCallback(
    (state: ReturnType<typeof useGitManagerStore.getState>) =>
      storeKey === null ? undefined : state.toolbarByProjectKey?.[storeKey]?.diffWrap,
    [storeKey],
  );

  const storeDiffStyle = useGitManagerStore(selectDiffStyle);
  const storeDiffWrap = useGitManagerStore(selectDiffWrap);
  const setStoreDiffStyle = useGitManagerStore((state) => state.setDiffStyle);
  const setStoreDiffWrap = useGitManagerStore((state) => state.setDiffWrap);

  const setDiffStyle = useCallback(
    (nextStyle: GitManagerDiffStyle) => {
      if (projectRef && setStoreDiffStyle) {
        setStoreDiffStyle(projectRef, nextStyle);
      } else {
        setLocalDiffStyle(nextStyle);
      }
    },
    [projectRef, setStoreDiffStyle],
  );

  const setDiffWrap = useCallback(
    (nextWrap: boolean) => {
      if (projectRef && setStoreDiffWrap) {
        setStoreDiffWrap(projectRef, nextWrap);
      } else {
        setLocalDiffWrap(nextWrap);
      }
    },
    [projectRef, setStoreDiffWrap],
  );

  return {
    diffStyle: projectRef ? (storeDiffStyle ?? "unified") : localDiffStyle,
    diffWrap: projectRef ? (storeDiffWrap ?? false) : localDiffWrap,
    setDiffStyle,
    setDiffWrap,
  };
}

export interface GitManagerDiffToolbarProps {
  readonly diffStyle: GitManagerDiffStyle;
  readonly diffWrap: boolean;
  readonly onDiffStyleChange: (style: GitManagerDiffStyle) => void;
  readonly onDiffWrapChange: (wrap: boolean) => void;
  readonly onOpenFile?: (() => void) | undefined;
  readonly openFileDisabledReason?: string | null | undefined;
  readonly stagingModeHint?: string | null | undefined;
  readonly leadingSlot?: ReactNode;
  readonly trailingSlot?: ReactNode;
  readonly className?: string | undefined;
}

export const GitManagerDiffToolbar = memo(function GitManagerDiffToolbar({
  diffStyle,
  diffWrap,
  onDiffStyleChange,
  onDiffWrapChange,
  onOpenFile,
  openFileDisabledReason = null,
  stagingModeHint = null,
  leadingSlot,
  trailingSlot,
  className,
}: GitManagerDiffToolbarProps) {
  return (
    <div
      className={cn(
        "flex min-h-8 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-panel-separator bg-card/30 px-2 py-1 text-xs",
        className,
      )}
      data-testid="git-manager-diff-toolbar"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {leadingSlot}
        <div
          aria-label="Diff layout"
          className="inline-flex items-center rounded-md border border-border bg-background p-0.5"
          role="group"
        >
          <Button
            aria-pressed={diffStyle === "unified"}
            className={cn(
              "h-6 gap-1 px-2 text-xs sm:text-xs",
              diffStyle === "unified" && "bg-accent text-accent-foreground",
            )}
            data-diff-style-option="unified"
            size="xs"
            type="button"
            variant="ghost"
            onClick={() => onDiffStyleChange("unified")}
          >
            <Rows3Icon aria-hidden="true" className="size-3.5" />
            <span>Unified</span>
          </Button>
          <Button
            aria-pressed={diffStyle === "split"}
            className={cn(
              "h-6 gap-1 px-2 text-xs sm:text-xs",
              diffStyle === "split" && "bg-accent text-accent-foreground",
            )}
            data-diff-style-option="split"
            size="xs"
            type="button"
            variant="ghost"
            onClick={() => onDiffStyleChange("split")}
          >
            <Columns2Icon aria-hidden="true" className="size-3.5" />
            <span>Split</span>
          </Button>
        </div>
        <Button
          aria-pressed={diffWrap}
          className={cn(
            "h-6 gap-1 px-2 text-xs sm:text-xs",
            diffWrap && "bg-accent text-accent-foreground",
          )}
          data-diff-wrap-toggle="true"
          size="xs"
          type="button"
          variant="outline"
          onClick={() => onDiffWrapChange(!diffWrap)}
        >
          <WrapTextIcon aria-hidden="true" className="size-3.5" />
          <span>Wrap</span>
        </Button>
        {stagingModeHint !== null ? (
          <span className="text-xs text-muted-foreground" role="status">
            {stagingModeHint}
          </span>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {trailingSlot}
        {onOpenFile !== undefined ? (
          <GitManagerDisabledReasonButton
            className="h-6 gap-1 px-2 text-xs sm:text-xs"
            disabledReason={openFileDisabledReason}
            enabledTitle="Open file in checkout"
            size="xs"
            type="button"
            variant="outline"
            onClick={onOpenFile}
          >
            <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
            <span>Open file</span>
          </GitManagerDisabledReasonButton>
        ) : null}
      </div>
    </div>
  );
});
