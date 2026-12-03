import type { GitManagerCoAuthor } from "@bibcode/contracts";
import { useCallback, useEffect, useMemo } from "react";

import { selectCwdSourceControlDraft, useSourceControlPanelStore } from "./sourceControlPanelStore";

const EMPTY_CO_AUTHORS: ReadonlyArray<GitManagerCoAuthor> = Object.freeze([]);

interface SourceControlDraftScope {
  readonly environmentId: string;
  readonly cwd: string;
  readonly legacyThreadKey?: string;
}

const CO_AUTHOR_TRAILER_RE = /^co-authored-by:\s*[^<>]*<([^<>]+)>$/i;
const TRAILER_LINE_RE = /^[A-Za-z0-9-]+:\s*\S/;

export function formatCommitDraftMessage(summary: string, description: string): string {
  return description.length > 0 ? `${summary}\n\n${description}` : summary;
}

export function formatCoAuthorTrailers(coAuthors: ReadonlyArray<GitManagerCoAuthor>): string {
  const seenEmails = new Set<string>();
  const trailers: string[] = [];
  for (const coAuthor of coAuthors) {
    const name = coAuthor.name.trim();
    const email = coAuthor.email.trim();
    if (name.length === 0 || email.length === 0) continue;
    const emailKey = email.toLowerCase();
    if (seenEmails.has(emailKey)) continue;
    seenEmails.add(emailKey);
    trailers.push(`Co-Authored-By: ${name} <${email}>`);
  }
  return trailers.join("\n");
}

function endsWithTrailerParagraph(message: string): boolean {
  const lines = message.split(/\r?\n/);
  let lastNonEmpty = lines.length - 1;
  while (lastNonEmpty >= 0 && lines[lastNonEmpty]!.trim().length === 0) {
    lastNonEmpty -= 1;
  }
  if (lastNonEmpty < 0) return false;
  let paragraphStart = lastNonEmpty;
  while (paragraphStart > 0 && lines[paragraphStart - 1]!.trim().length > 0) {
    paragraphStart -= 1;
  }
  // A single-line message is a subject line, never a trailer paragraph.
  if (paragraphStart === 0) return false;
  for (let index = paragraphStart; index <= lastNonEmpty; index += 1) {
    if (!TRAILER_LINE_RE.test(lines[index]!.trim())) return false;
  }
  return true;
}

export function appendCoAuthorTrailers(
  message: string,
  coAuthors: ReadonlyArray<GitManagerCoAuthor>,
): string {
  const trimmed = message.trim();
  if (trimmed.length === 0 || coAuthors.length === 0) return trimmed;
  const existingEmails = new Set<string>();
  for (const line of trimmed.split(/\r?\n/)) {
    const match = CO_AUTHOR_TRAILER_RE.exec(line.trim());
    if (match !== null) {
      existingEmails.add(match[1]!.trim().toLowerCase());
    }
  }
  const missing = coAuthors.filter((coAuthor) => {
    const email = coAuthor.email.trim().toLowerCase();
    return coAuthor.name.trim().length > 0 && email.length > 0 && !existingEmails.has(email);
  });
  const trailers = formatCoAuthorTrailers(missing);
  if (trailers.length === 0) return trimmed;
  const separator = endsWithTrailerParagraph(trimmed) ? "\n" : "\n\n";
  return `${trimmed}${separator}${trailers}`;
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
  /** A commit of `submitted` (and optional `submittedCoAuthors`) landed: clears the draft unless it changed since. */
  readonly clear: (
    submitted: string,
    submittedCoAuthors?: ReadonlyArray<GitManagerCoAuthor>,
  ) => void;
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
    (submitted: string, submittedCoAuthors?: ReadonlyArray<GitManagerCoAuthor>) =>
      clearCwdDraft(cwdKey, submitted, submittedCoAuthors),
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
