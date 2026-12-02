import type { GitManagerCoAuthor } from "@bibcode/contracts";
import { useCallback, useEffect, useMemo } from "react";

import { selectCwdSourceControlDraft, useSourceControlPanelStore } from "./sourceControlPanelStore";

const EMPTY_CO_AUTHORS: ReadonlyArray<GitManagerCoAuthor> = Object.freeze([]);

interface SourceControlDraftScope {
  readonly environmentId: string;
  readonly cwd: string;
  readonly legacyThreadKey?: string;
}

export function formatCommitDraftMessage(summary: string, description: string): string {
  return description.length > 0 ? `${summary}\n\n${description}` : summary;
}

export function sourceControlDraftKey({ environmentId, cwd }: SourceControlDraftScope): string {
  const normalizedCwd = cwd.length > 1 ? cwd.replace(/[\\/]$/, "") : cwd;
  return `${environmentId}::${normalizedCwd}`;
}

export interface SourceControlDraftBinding {
  readonly message: string;
  readonly setMessage: (message: string) => void;
  readonly coAuthors: ReadonlyArray<GitManagerCoAuthor>;
  readonly setCoAuthors: (coAuthors: ReadonlyArray<GitManagerCoAuthor>) => void;
  readonly restoreUndo: (message: string, coAuthors: ReadonlyArray<GitManagerCoAuthor>) => void;
  /** A commit of `submitted` landed: clears the message unless it changed since. */
  readonly clear: (submitted: string) => void;
}

export function useSourceControlDraft(scope: SourceControlDraftScope): SourceControlDraftBinding {
  const cwdKey = sourceControlDraftKey(scope);
  const selectMessage = useCallback(
    (state: ReturnType<typeof useSourceControlPanelStore.getState>) =>
      selectCwdSourceControlDraft(state.byCwdKey, cwdKey).message,
    [cwdKey],
  );
  const selectCoAuthors = useCallback(
    (state: ReturnType<typeof useSourceControlPanelStore.getState>) =>
      selectCwdSourceControlDraft(state.byCwdKey, cwdKey).coAuthors ?? EMPTY_CO_AUTHORS,
    [cwdKey],
  );
  const message = useSourceControlPanelStore(selectMessage);
  const coAuthors = useSourceControlPanelStore(selectCoAuthors);
  const setCwdMessage = useSourceControlPanelStore((state) => state.setCwdMessage);
  const setCwdCoAuthors = useSourceControlPanelStore((state) => state.setCwdCoAuthors);
  const restoreCwdUndoDraft = useSourceControlPanelStore((state) => state.restoreCwdUndoDraft);
  const clearCwdDraft = useSourceControlPanelStore((state) => state.clearCwdDraft);
  const promoteThreadDraft = useSourceControlPanelStore((state) => state.promoteThreadDraft);
  const setMessage = useCallback(
    (nextMessage: string) => setCwdMessage(cwdKey, nextMessage),
    [cwdKey, setCwdMessage],
  );
  const setCoAuthors = useCallback(
    (nextCoAuthors: ReadonlyArray<GitManagerCoAuthor>) => setCwdCoAuthors(cwdKey, nextCoAuthors),
    [cwdKey, setCwdCoAuthors],
  );
  const restoreUndo = useCallback(
    (nextMessage: string, nextCoAuthors: ReadonlyArray<GitManagerCoAuthor>) =>
      restoreCwdUndoDraft(cwdKey, nextMessage, nextCoAuthors),
    [cwdKey, restoreCwdUndoDraft],
  );
  const clear = useCallback(
    (submitted: string) => clearCwdDraft(cwdKey, submitted),
    [clearCwdDraft, cwdKey],
  );
  const legacyThreadKey = scope.legacyThreadKey;
  useEffect(() => {
    if (legacyThreadKey !== undefined) promoteThreadDraft(legacyThreadKey, cwdKey);
  }, [cwdKey, legacyThreadKey, promoteThreadDraft]);

  return useMemo(
    () => ({ message, setMessage, coAuthors, setCoAuthors, restoreUndo, clear }),
    [clear, coAuthors, message, restoreUndo, setCoAuthors, setMessage],
  );
}
