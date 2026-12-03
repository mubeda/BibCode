import { LockIcon, SearchIcon } from "lucide-react";
import {
  memo,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";

export interface GitManagerCommandAction {
  readonly id: string;
  readonly label: string;
  readonly category: "Navigation" | "Sync" | "Actions";
  readonly keywords?: ReadonlyArray<string> | undefined;
  readonly description?: string | undefined;
  readonly disabledReason: string | null;
  readonly onSelect: () => void;
}

export interface GitManagerCommandSearchProps {
  readonly open: boolean;
  readonly actions: ReadonlyArray<GitManagerCommandAction>;
  readonly onOpenChange: (open: boolean) => void;
}

function matchesAction(action: GitManagerCommandAction, normalizedQuery: string): boolean {
  if (normalizedQuery.length === 0) return true;
  if (action.label.toLowerCase().includes(normalizedQuery)) return true;
  if (action.category.toLowerCase().includes(normalizedQuery)) return true;
  if (action.description?.toLowerCase().includes(normalizedQuery) === true) return true;
  if (action.disabledReason?.toLowerCase().includes(normalizedQuery) === true) return true;
  return (
    action.keywords?.some((keyword) => keyword.toLowerCase().includes(normalizedQuery)) ?? false
  );
}

export const GitManagerCommandSearch = memo(function GitManagerCommandSearch({
  open,
  actions,
  onOpenChange,
}: GitManagerCommandSearchProps) {
  const inputId = useId();
  const listboxId = useId();
  const [wasOpen, setWasOpen] = useState(open);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [scrollRevealTick, setScrollRevealTick] = useState(0);
  const [blockedAnnouncement, setBlockedAnnouncement] = useState("");
  const optionElementsRef = useRef(new Map<string, HTMLDivElement>());
  const scrollIntoViewPendingRef = useRef(false);

  if (open !== wasOpen) {
    setWasOpen(open);
    setQuery("");
    setActiveIndex(0);
    setBlockedAnnouncement("");
  }

  const normalizedQuery = query.trim().toLowerCase();
  const filteredActions = useMemo(
    () => actions.filter((action) => matchesAction(action, normalizedQuery)),
    [actions, normalizedQuery],
  );

  const boundedActiveIndex =
    filteredActions.length === 0 ? -1 : Math.min(activeIndex, filteredActions.length - 1);
  const activeAction =
    boundedActiveIndex >= 0 ? (filteredActions[boundedActiveIndex] ?? null) : null;
  const activeOptionId =
    activeAction === null ? undefined : `${listboxId}-option-${activeAction.id}`;

  useEffect(() => {
    if (!open) {
      scrollIntoViewPendingRef.current = false;
      return;
    }
    if (
      scrollRevealTick === 0 ||
      !scrollIntoViewPendingRef.current ||
      activeOptionId === undefined
    ) {
      return;
    }
    scrollIntoViewPendingRef.current = false;
    optionElementsRef.current.get(activeOptionId)?.scrollIntoView?.({ block: "nearest" });
  }, [activeOptionId, open, scrollRevealTick]);

  const executeAction = useCallback(
    (action: GitManagerCommandAction) => {
      if (action.disabledReason !== null) {
        setBlockedAnnouncement(`${action.label} is unavailable: ${action.disabledReason}`);
        return;
      }
      onOpenChange(false);
      action.onSelect();
    },
    [onOpenChange],
  );

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onOpenChange(false);
        return;
      }
      if (filteredActions.length === 0) return;
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setBlockedAnnouncement("");
        scrollIntoViewPendingRef.current = true;
        setActiveIndex((current) => (current + 1) % filteredActions.length);
        setScrollRevealTick((current) => current + 1);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setBlockedAnnouncement("");
        scrollIntoViewPendingRef.current = true;
        setActiveIndex(
          (current) => (current - 1 + filteredActions.length) % filteredActions.length,
        );
        setScrollRevealTick((current) => current + 1);
        return;
      }
      if (event.key === "Home") {
        event.preventDefault();
        setBlockedAnnouncement("");
        scrollIntoViewPendingRef.current = true;
        setActiveIndex(0);
        setScrollRevealTick((current) => current + 1);
        return;
      }
      if (event.key === "End") {
        event.preventDefault();
        setBlockedAnnouncement("");
        scrollIntoViewPendingRef.current = true;
        setActiveIndex(filteredActions.length - 1);
        setScrollRevealTick((current) => current + 1);
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        if (activeAction !== null) {
          executeAction(activeAction);
        }
      }
    },
    [activeAction, executeAction, filteredActions.length, onOpenChange],
  );

  const statusText =
    blockedAnnouncement.length > 0
      ? blockedAnnouncement
      : filteredActions.length === 0
        ? "No matching Git actions."
        : `${filteredActions.length} Git ${filteredActions.length === 1 ? "action" : "actions"} available.`;

  return (
    <Dialog disablePointerDismissal={false} open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-lg overflow-hidden p-0">
        <DialogHeader className="border-b border-panel-separator px-4 py-3">
          <DialogTitle className="text-sm">Git Manager Actions</DialogTitle>
          <DialogDescription className="text-xs text-foreground">
            Search and run actions for this checkout. Blocked actions show why they are unavailable.
          </DialogDescription>
        </DialogHeader>

        <div className="border-b border-border px-4 py-2.5">
          <label className="sr-only" htmlFor={inputId}>
            Search Git Manager actions
          </label>
          <div className="flex items-center gap-2 rounded-md border border-input bg-background px-2.5 py-1.5 focus-within:ring-2 focus-within:ring-ring">
            <SearchIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            <input
              aria-activedescendant={activeOptionId}
              aria-autocomplete="list"
              aria-controls={listboxId}
              aria-expanded={open}
              aria-label="Search Git Manager actions"
              autoComplete="off"
              autoFocus
              className="w-full min-w-0 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
              id={inputId}
              placeholder="Filter Git Manager actions…"
              role="combobox"
              type="text"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setActiveIndex(0);
                setBlockedAnnouncement("");
                scrollIntoViewPendingRef.current = true;
                setScrollRevealTick((current) => current + 1);
              }}
              onKeyDown={handleKeyDown}
            />
          </div>
        </div>

        <p aria-live="polite" className="sr-only" role="status">
          {statusText}
        </p>

        <div
          aria-label="Git Manager actions"
          className="max-h-72 overflow-y-auto p-2"
          data-text-surface="background"
          id={listboxId}
          role="listbox"
        >
          {filteredActions.length === 0 ? (
            <div className="px-3 py-6 text-center text-xs text-foreground/90">
              No matching Git actions
            </div>
          ) : (
            <div className="space-y-1">
              {filteredActions.map((action, index) => {
                const isActive = index === boundedActiveIndex;
                const isBlocked = action.disabledReason !== null;
                const optionId = `${listboxId}-option-${action.id}`;
                // Contrast verified against baseTokenValues.ts (WCAG AA >= 4.5:1):
                // Enabled active: bg-foreground text-background (Light 15.13:1, Dark 16.60:1)
                // Blocked active: border-foreground bg-muted text-foreground (Light 13.86:1, Dark 14.37:1)
                // Inactive: bg-popover text-foreground hover:bg-accent (Light 15.13/13.86:1, Dark 15.80/14.37:1)
                const rowClass = isActive
                  ? isBlocked
                    ? "border border-foreground bg-muted text-foreground"
                    : "border border-foreground bg-foreground text-background"
                  : "border border-transparent bg-popover text-foreground hover:bg-accent";
                const badgeClass =
                  isActive && !isBlocked
                    ? "rounded border border-background/30 px-1.5 py-0.5 text-xs font-medium text-background"
                    : "rounded border border-border bg-background px-1.5 py-0.5 text-xs font-medium text-foreground";

                return (
                  <div
                    aria-disabled={isBlocked ? "true" : undefined}
                    aria-selected={isActive}
                    className={`flex cursor-pointer flex-col gap-1 rounded-md px-3 py-2 text-xs ${rowClass} ${isBlocked ? "cursor-not-allowed" : ""}`}
                    data-command-id={action.id}
                    id={optionId}
                    key={action.id}
                    ref={(node) => {
                      if (node === null) {
                        optionElementsRef.current.delete(optionId);
                      } else {
                        optionElementsRef.current.set(optionId, node);
                      }
                    }}
                    role="option"
                    onClick={(event) => {
                      if (isBlocked) {
                        event.preventDefault();
                      }
                      executeAction(action);
                    }}
                    onMouseEnter={() => setActiveIndex(index)}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex min-w-0 items-center gap-1.5 font-medium">
                        {isBlocked ? (
                          <LockIcon aria-hidden="true" className="size-3.5 shrink-0" />
                        ) : null}
                        <span className="truncate">{action.label}</span>
                      </span>
                      <span className={badgeClass}>{action.category}</span>
                    </div>
                    {isBlocked ? (
                      <p className="text-xs font-normal">{action.disabledReason}</p>
                    ) : action.description !== undefined ? (
                      <p className="text-xs font-normal">{action.description}</p>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </DialogPopup>
    </Dialog>
  );
});
