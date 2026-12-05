import { ChevronDownIcon, ChevronUpIcon, SearchIcon, XIcon } from "lucide-react";
import {
  type ChangeEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useEffect,
  useState,
} from "react";

import { isMacPlatform } from "~/lib/platform";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

import { MAX_FILE_FIND_MATCHES } from "./fileFindSource";

const MAX_FILE_FIND_QUERY_LENGTH = 500;
const ANNOUNCEMENT_DELAY_MS = 350;

function isModKey(event: ReactKeyboardEvent): boolean {
  return isMacPlatform(navigator.platform) ? event.metaKey : event.ctrlKey;
}

export interface FileFindBarProps {
  readonly query: string;
  readonly matchCount: number;
  /** 0-based index of the active match when `matchCount > 0`. */
  readonly activeIndex: number;
  /** True when the open file is truncated to the first 1 MB preview prefix. */
  readonly isTruncated?: boolean;
  readonly inputRef?: RefObject<HTMLInputElement | null>;
  readonly onQueryChange: (query: string) => void;
  readonly onNext: () => void;
  readonly onPrevious: () => void;
  readonly onClose: () => void;
}

export function formatFileFindStatus(
  query: string,
  matchCount: number,
  activeIndex: number,
): { readonly label: string | null; readonly announcement: string } {
  if (query.length === 0) {
    return { label: null, announcement: "" };
  }
  if (matchCount === 0) {
    return { label: "No matches", announcement: "No matches" };
  }
  const position = Math.min(Math.max(0, activeIndex), matchCount - 1) + 1;
  const totalText =
    matchCount >= MAX_FILE_FIND_MATCHES ? `${matchCount.toLocaleString()}+` : `${matchCount}`;
  const text = `${position} of ${totalText}`;
  return { label: text, announcement: `${text} matches` };
}

function useThrottledAnnouncement(text: string): string {
  const [announced, setAnnounced] = useState(text);
  useEffect(() => {
    const timer = setTimeout(() => setAnnounced(text), ANNOUNCEMENT_DELAY_MS);
    return () => clearTimeout(timer);
  }, [text]);
  return announced;
}

export function FileFindBar({
  query,
  matchCount,
  activeIndex,
  isTruncated = false,
  inputRef,
  onQueryChange,
  onNext,
  onPrevious,
  onClose,
}: FileFindBarProps) {
  const { label, announcement } = formatFileFindStatus(query, matchCount, activeIndex);
  const announced = useThrottledAnnouncement(announcement);
  const canStep = matchCount > 0;
  const mac = isMacPlatform(navigator.platform);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    const isPrev = event.shiftKey;
    if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
      event.preventDefault();
      event.stopPropagation();
      if (canStep) {
        if (isPrev) onPrevious();
        else onNext();
      }
      return;
    }
    if (
      event.key === "F3" ||
      (event.key.toLowerCase() === "g" && isModKey(event) && !event.altKey)
    ) {
      event.preventDefault();
      event.stopPropagation();
      if (canStep) {
        if (isPrev) onPrevious();
        else onNext();
      }
    }
  };

  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    onQueryChange(event.target.value);
  };

  return (
    <div
      role="search"
      aria-label="Find in file"
      className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-panel-separator bg-background px-3 py-1.5"
      data-file-find-bar=""
      onKeyDown={handleKeyDown}
    >
      <div className="flex min-w-44 flex-1 items-center gap-1.5 rounded-md border border-input bg-popover px-2 py-0.5 focus-within:border-ring/70">
        <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <input
          ref={inputRef}
          type="text"
          value={query}
          maxLength={MAX_FILE_FIND_QUERY_LENGTH}
          placeholder="Find in file"
          aria-label="Find in file"
          autoComplete="off"
          spellCheck={false}
          enterKeyHint="search"
          className="h-6 min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
          onChange={handleChange}
        />
        {label ? (
          <span
            className="shrink-0 text-xs tabular-nums text-muted-foreground"
            data-file-find-status
            aria-hidden
          >
            {label}
          </span>
        ) : null}
      </div>
      {isTruncated ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <span
                className="shrink-0 rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-300"
                data-file-find-partial
              >
                Partial preview
              </span>
            }
          />
          <TooltipPopup side="bottom">Searching the loaded 1 MB preview only.</TooltipPopup>
        </Tooltip>
      ) : null}
      <span className="sr-only" aria-live="polite">
        {announced}
      </span>
      <div className="flex items-center gap-0.5">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label="Previous match"
                disabled={!canStep}
                onClick={onPrevious}
              >
                <ChevronUpIcon />
              </Button>
            }
          />
          <TooltipPopup side="bottom">
            Previous match{" "}
            <span className="text-muted-foreground">
              {mac ? "⇧↩ or ⇧⌘G" : "Shift+Enter or Shift+F3"}
            </span>
          </TooltipPopup>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label="Next match"
                disabled={!canStep}
                onClick={onNext}
              >
                <ChevronDownIcon />
              </Button>
            }
          />
          <TooltipPopup side="bottom">
            Next match{" "}
            <span className="text-muted-foreground">{mac ? "↩ or ⌘G" : "Enter or F3"}</span>
          </TooltipPopup>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label="Close find"
                onClick={onClose}
              >
                <XIcon />
              </Button>
            }
          />
          <TooltipPopup side="bottom">
            Close <span className="text-muted-foreground">Esc</span>
          </TooltipPopup>
        </Tooltip>
      </div>
    </div>
  );
}
