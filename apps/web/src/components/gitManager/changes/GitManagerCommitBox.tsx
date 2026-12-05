import type {
  EnvironmentId,
  GitManagerCoAuthor,
  GitManagerUndoCommitResult,
} from "@bibcode/contracts";
import {
  BotIcon,
  Settings2Icon,
  SparklesIcon,
  SquareIcon,
  UserPlusIcon,
  XIcon,
} from "lucide-react";
import {
  memo,
  type ChangeEvent,
  type FormEvent,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Input } from "~/components/ui/input";
import { SourceControlDraftConflict } from "~/components/SourceControlDraftConflict";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { Textarea } from "~/components/ui/textarea";
import { formatCommitDraftMessage, useSourceControlDraft } from "~/sourceControlDraft";

import {
  buildCommitMessage,
  buildPlaceholderSummary,
  isCommitEnabled,
  isSummaryOverIdealLength,
} from "./commitBox.logic";
import { GitManagerUndoCommitStrip } from "./GitManagerUndoCommitStrip";
import { GitManagerDisabledReasonButton } from "../GitManagerDisabledReasonButton";
import type { GitManagerReviewLauncher } from "../branches/GitManagerBranchContextMenu";

export interface GitManagerCommitSubmission {
  readonly message: string;
  readonly summary: string;
  readonly description: string;
  readonly coAuthors: ReadonlyArray<GitManagerCoAuthor>;
  readonly noVerify: boolean;
  readonly signoff: boolean;
  readonly allowEmpty: boolean;
  readonly amend: boolean;
}

export interface GitManagerCommitBoxProps {
  readonly scope: { readonly environmentId: EnvironmentId; readonly cwd: string };
  readonly branch: string;
  readonly includedPaths: ReadonlyArray<string>;
  readonly isBusy: boolean;
  readonly disabledReason: string | null;
  readonly onCommit: (input: GitManagerCommitSubmission) => Promise<void>;
  readonly latestCommit?: {
    readonly committedAtMs: number;
    readonly isMerge: boolean;
  } | null;
  readonly workingTreeDirty?: boolean;
  readonly onUndo?: () => Promise<GitManagerUndoCommitResult | null>;
  readonly onGenerateCommitMessage?:
    | ((options?: { signal?: AbortSignal }) => Promise<string | null>)
    | undefined;
  readonly generateCommitMessageDisabledReason?: string | null | undefined;
  readonly reviewDisabledReason?: string | null | undefined;
  readonly reviewLauncher?: GitManagerReviewLauncher | null | undefined;
}

function splitDraftMessage(message: string): { summary: string; description: string } {
  const newline = message.indexOf("\n");
  if (newline < 0) return { summary: message, description: "" };
  const remainder = message.slice(newline + 1);
  return {
    summary: message.slice(0, newline),
    description: remainder.startsWith("\n") ? remainder.slice(1) : remainder,
  };
}

function parseCoAuthor(value: string): GitManagerCoAuthor | null {
  const match = /^(.+?)\s*<([^<>]+)>$/.exec(value.trim());
  if (match === null) return null;
  const name = match[1]!.trim();
  const email = match[2]!.trim();
  return name.length > 0 && email.length > 0 ? { name, email } : null;
}

export const GitManagerCommitBox = memo(function GitManagerCommitBox({
  scope,
  branch,
  includedPaths,
  isBusy,
  disabledReason,
  onCommit,
  latestCommit = null,
  workingTreeDirty = false,
  onUndo,
  onGenerateCommitMessage,
  generateCommitMessageDisabledReason = null,
  reviewDisabledReason = null,
  reviewLauncher,
}: GitManagerCommitBoxProps) {
  const {
    message,
    setMessage,
    coAuthors,
    setCoAuthors,
    restoreUndo,
    clear: clearDraft,
  } = useSourceControlDraft(scope);
  const [coAuthorInput, setCoAuthorInput] = useState("");
  const [coAuthorError, setCoAuthorError] = useState<string | null>(null);
  const [noVerify, setNoVerify] = useState(false);
  const [signoff, setSignoff] = useState(false);
  const [allowEmpty, setAllowEmpty] = useState(false);
  const [isAmending, setIsAmending] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const scopeKey = `${scope.environmentId}\u0000${scope.cwd}`;
  const generationScopeKey = `${scopeKey}\u0000${includedPaths.join("\u0000")}`;
  const [trackedScopeKey, setTrackedScopeKey] = useState(generationScopeKey);
  const [isGeneratingMessage, setIsGeneratingMessage] = useState(false);
  const [generateError, setGenerateError] = useState<string | null>(null);
  if (trackedScopeKey !== generationScopeKey) {
    setTrackedScopeKey(generationScopeKey);
    setIsGeneratingMessage(false);
    setGenerateError(null);
  }
  const submittingRef = useRef(false);
  const generateTokenRef = useRef(0);
  const generateAbortRef = useRef<AbortController | null>(null);
  const draftRevisionRef = useRef(0);
  const latestScopeKeyRef = useRef(generationScopeKey);
  const latestMessageRef = useRef(message);
  useLayoutEffect(() => {
    if (latestScopeKeyRef.current !== generationScopeKey) {
      generateTokenRef.current += 1;
      generateAbortRef.current?.abort();
      generateAbortRef.current = null;
    }
    latestScopeKeyRef.current = generationScopeKey;
    latestMessageRef.current = message;
  });
  useEffect(() => {
    return () => {
      generateTokenRef.current += 1;
      generateAbortRef.current?.abort();
      generateAbortRef.current = null;
    };
  }, []);
  const { summary, description } = splitDraftMessage(message);
  const placeholderSummary = buildPlaceholderSummary(includedPaths);
  const busy = isBusy || isSubmitting;
  const effectiveGenerateDisabledReason = busy
    ? "Wait for the current Git operation to finish."
    : isGeneratingMessage
      ? "Generating commit message…"
      : (generateCommitMessageDisabledReason ??
        (onGenerateCommitMessage === undefined
          ? "Commit message generation is unavailable."
          : null));
  const effectiveReviewDisabledReason =
    reviewDisabledReason ??
    (reviewLauncher === null || reviewLauncher === undefined
      ? "Open a project thread to run an AI review."
      : (reviewLauncher.disabledReason ??
        (reviewLauncher.threadCwd !== scope.cwd
          ? `Switch to the thread worktree (${reviewLauncher.threadCwd}) to review this checkout.`
          : null)));
  const enabled =
    disabledReason === null &&
    isCommitEnabled({
      summary,
      includedCount: includedPaths.length,
      allowEmpty,
      isAmending,
      isBusy: busy,
    });

  const handleSummaryChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      draftRevisionRef.current += 1;
      setMessage(formatCommitDraftMessage(event.target.value, description));
    },
    [description, setMessage],
  );
  const handleDescriptionChange = useCallback(
    (event: ChangeEvent<HTMLTextAreaElement>) => {
      draftRevisionRef.current += 1;
      setMessage(formatCommitDraftMessage(summary, event.target.value));
    },
    [setMessage, summary],
  );
  const handleCoAuthorInputChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setCoAuthorInput(event.target.value);
    setCoAuthorError(null);
  }, []);
  const addCoAuthor = useCallback(() => {
    const coAuthor = parseCoAuthor(coAuthorInput);
    if (coAuthor === null) {
      setCoAuthorError("Enter a co-author as Name <email>.");
      return;
    }
    const duplicate = coAuthors.some(
      (candidate) => candidate.email.toLowerCase() === coAuthor.email.toLowerCase(),
    );
    if (!duplicate) {
      setCoAuthors([...coAuthors, coAuthor]);
    }
    setCoAuthorInput("");
    setCoAuthorError(null);
  }, [coAuthorInput, coAuthors, setCoAuthors]);
  const removeCoAuthor = useCallback(
    (email: string) => {
      setCoAuthors(coAuthors.filter((coAuthor) => coAuthor.email !== email));
    },
    [coAuthors, setCoAuthors],
  );
  const toggleAmend = useCallback(() => setIsAmending((current) => !current), []);
  const submit = useCallback(async () => {
    if (!enabled || submittingRef.current) return;
    const effectiveSummary = summary.trim() || placeholderSummary || "Empty commit";
    submittingRef.current = true;
    setIsSubmitting(true);
    const submittedDraft = message;
    const submittedCoAuthors = coAuthors;
    try {
      await onCommit({
        message: buildCommitMessage({
          summary: effectiveSummary,
          description,
          coAuthors: submittedCoAuthors,
        }),
        summary: effectiveSummary,
        description,
        coAuthors: submittedCoAuthors,
        noVerify,
        signoff,
        allowEmpty,
        amend: isAmending,
      });
      clearDraft(submittedDraft, submittedCoAuthors);
      setCoAuthorInput("");
      setIsAmending(false);
    } catch {
      // The owner renders the command's typed failure verbatim. Preserve the draft.
    } finally {
      submittingRef.current = false;
      setIsSubmitting(false);
    }
  }, [
    allowEmpty,
    clearDraft,
    coAuthors,
    description,
    enabled,
    isAmending,
    message,
    noVerify,
    onCommit,
    placeholderSummary,
    signoff,
    summary,
  ]);
  const handleSubmit = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      void submit();
    },
    [submit],
  );
  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLFormElement>) => {
      if (event.key !== "Enter" || (!event.metaKey && !event.ctrlKey)) return;
      event.preventDefault();
      void submit();
    },
    [submit],
  );
  const handleUndo = useCallback(async () => {
    if (onUndo === undefined) return;
    const restored = await onUndo();
    if (restored === null) return;
    restoreUndo(
      formatCommitDraftMessage(restored.summary, restored.description),
      restored.coAuthors,
    );
  }, [onUndo, restoreUndo]);
  const handleStopGenerateCommitMessage = useCallback(() => {
    generateTokenRef.current += 1;
    generateAbortRef.current?.abort();
    generateAbortRef.current = null;
    setIsGeneratingMessage(false);
  }, []);
  const handleGenerateCommitMessage = useCallback(async () => {
    if (onGenerateCommitMessage === undefined || effectiveGenerateDisabledReason !== null) return;
    generateAbortRef.current?.abort();
    const controller = new AbortController();
    generateAbortRef.current = controller;
    const requestToken = generateTokenRef.current + 1;
    generateTokenRef.current = requestToken;
    const capturedScopeKey = latestScopeKeyRef.current;
    const draftSnapshot = latestMessageRef.current;
    const capturedDraftRevision = draftRevisionRef.current;
    setGenerateError(null);
    setIsGeneratingMessage(true);
    try {
      const generated = await onGenerateCommitMessage({ signal: controller.signal });
      if (
        requestToken !== generateTokenRef.current ||
        capturedScopeKey !== latestScopeKeyRef.current ||
        draftRevisionRef.current !== capturedDraftRevision ||
        latestMessageRef.current !== draftSnapshot
      ) {
        return;
      }
      if (generated !== null && generated.trim().length > 0) {
        setMessage(generated);
      }
    } catch (error) {
      if (
        controller.signal.aborted ||
        requestToken !== generateTokenRef.current ||
        capturedScopeKey !== latestScopeKeyRef.current
      ) {
        return;
      }
      setGenerateError(
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : "Could not generate a commit message.",
      );
    } finally {
      if (generateAbortRef.current === controller) {
        generateAbortRef.current = null;
      }
      if (
        requestToken === generateTokenRef.current &&
        capturedScopeKey === latestScopeKeyRef.current
      ) {
        setIsGeneratingMessage(false);
      }
    }
  }, [effectiveGenerateDisabledReason, onGenerateCommitMessage, setMessage]);
  const handleStartReview = useCallback(() => {
    if (effectiveReviewDisabledReason !== null || !reviewLauncher) return;
    reviewLauncher.onStartReview();
  }, [effectiveReviewDisabledReason, reviewLauncher]);

  return (
    <>
      <form
        aria-label="Commit Changes"
        className="shrink-0 space-y-2 border-t border-panel-separator bg-card/20 p-3"
        onKeyDown={handleKeyDown}
        onSubmit={handleSubmit}
      >
        {isAmending ? (
          <div className="flex items-center justify-between gap-3 rounded-md border border-warning/40 bg-warning/8 px-2 py-1.5 text-xs">
            <span>Amending the latest commit</span>
            <Button size="xs" variant="ghost" onClick={toggleAmend}>
              Stop Amending
            </Button>
          </div>
        ) : latestCommit !== null ? (
          <Button size="xs" variant="ghost" onClick={toggleAmend}>
            Amend Last Commit
          </Button>
        ) : null}

        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <label className="text-xs font-medium" htmlFor="git-manager-summary">
              Summary
            </label>
            {onGenerateCommitMessage !== undefined ? (
              isGeneratingMessage ? (
                <Button
                  aria-label="Stop generating commit message"
                  className="h-6 gap-1 px-2 text-xs sm:text-xs"
                  size="xs"
                  type="button"
                  variant="outline"
                  onClick={handleStopGenerateCommitMessage}
                >
                  <SquareIcon aria-hidden="true" className="size-3" />
                  <span>Stop</span>
                </Button>
              ) : (
                <GitManagerDisabledReasonButton
                  className="h-6 gap-1 px-2 text-xs sm:text-xs"
                  disabledReason={effectiveGenerateDisabledReason}
                  enabledTitle="Generate commit message"
                  size="xs"
                  type="button"
                  variant="outline"
                  onClick={() => void handleGenerateCommitMessage()}
                >
                  <SparklesIcon aria-hidden="true" className="size-3.5" />
                  <span>Generate commit message</span>
                </GitManagerDisabledReasonButton>
              )
            ) : null}
          </div>
          <Input
            autoComplete="off"
            id="git-manager-summary"
            name="git-manager-summary"
            placeholder={placeholderSummary || "Required summary…"}
            value={summary}
            onChange={handleSummaryChange}
          />
        </div>
        {generateError === null ? null : (
          <p aria-live="polite" className="text-xs text-destructive" role="alert">
            {generateError}
          </p>
        )}
        {isSummaryOverIdealLength(summary) ? (
          <p aria-live="polite" className="text-xs text-warning">
            Summary is over the ideal 50-character length.
          </p>
        ) : null}
        <label className="block space-y-1 text-xs font-medium" htmlFor="git-manager-description">
          Description
          <Textarea
            autoComplete="off"
            id="git-manager-description"
            name="git-manager-description"
            placeholder="Optional details…"
            size="sm"
            value={description}
            onChange={handleDescriptionChange}
          />
        </label>
        <SourceControlDraftConflict environmentId={scope.environmentId} cwd={scope.cwd} />

        <div className="space-y-1">
          <label className="block text-xs font-medium" htmlFor="git-manager-co-author">
            Co-author
          </label>
          <div className="flex gap-1.5">
            <Input
              aria-describedby={coAuthorError === null ? undefined : "git-manager-co-author-error"}
              autoComplete="off"
              id="git-manager-co-author"
              name="git-manager-co-author"
              placeholder="Name <email>…"
              value={coAuthorInput}
              onChange={handleCoAuthorInputChange}
            />
            <Button
              aria-label="Add Co-author"
              size="icon-sm"
              variant="outline"
              onClick={addCoAuthor}
            >
              <UserPlusIcon aria-hidden="true" />
            </Button>
          </div>
          {coAuthorError === null ? null : (
            <p
              aria-live="polite"
              className="text-xs text-destructive"
              id="git-manager-co-author-error"
            >
              {coAuthorError}
            </p>
          )}
          {coAuthors.length === 0 ? null : (
            <ul aria-label="Co-authors" className="space-y-1">
              {coAuthors.map((coAuthor) => (
                <li
                  className="flex min-w-0 items-center gap-2 text-xs"
                  key={coAuthor.email.toLowerCase()}
                >
                  <span className="min-w-0 flex-1 truncate">
                    {coAuthor.name} &lt;{coAuthor.email}&gt;
                  </span>
                  <Button
                    aria-label={`Remove ${coAuthor.name}`}
                    size="icon-xs"
                    variant="ghost"
                    onClick={() => removeCoAuthor(coAuthor.email)}
                  >
                    <XIcon aria-hidden="true" />
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="flex items-center gap-2">
          <Popover>
            <PopoverTrigger
              render={<Button aria-label="Commit Options" size="icon-sm" variant="outline" />}
            >
              <Settings2Icon aria-hidden="true" />
            </PopoverTrigger>
            <PopoverPopup align="start" className="w-64">
              <div className="space-y-2">
                <p className="text-sm font-medium">Commit Options</p>
                <label className="flex items-center gap-2 text-sm">
                  <Checkbox checked={noVerify} onCheckedChange={setNoVerify} />
                  Bypass Commit Hooks
                </label>
                <label className="flex items-center gap-2 text-sm">
                  <Checkbox checked={signoff} onCheckedChange={setSignoff} />
                  Signed-off-by
                </label>
                <label className="flex items-center gap-2 text-sm">
                  <Checkbox checked={allowEmpty} onCheckedChange={setAllowEmpty} />
                  Allow Empty
                </label>
              </div>
            </PopoverPopup>
          </Popover>
          <GitManagerDisabledReasonButton
            className="min-w-0 flex-1"
            disabled={!enabled}
            disabledReason={disabledReason}
            type="submit"
            wrapperClassName="flex min-w-0 flex-1"
          >
            {busy ? "Committing…" : `Commit ${includedPaths.length} files to ${branch}`}
          </GitManagerDisabledReasonButton>
          {reviewLauncher !== undefined ? (
            <GitManagerDisabledReasonButton
              className="gap-1.5 text-xs sm:text-xs"
              disabledReason={effectiveReviewDisabledReason}
              enabledTitle="Review changes in active thread with AI"
              size="sm"
              type="button"
              variant="outline"
              onClick={handleStartReview}
            >
              <BotIcon aria-hidden="true" className="size-3.5" />
              <span>Review with AI</span>
            </GitManagerDisabledReasonButton>
          ) : null}
        </div>
        {disabledReason === null ? null : (
          <p className="text-xs text-muted-foreground">{disabledReason}</p>
        )}
        {reviewLauncher !== undefined && effectiveReviewDisabledReason !== null ? (
          <p className="text-xs text-muted-foreground">{effectiveReviewDisabledReason}</p>
        ) : null}
      </form>
      {latestCommit === null || onUndo === undefined ? null : (
        <GitManagerUndoCommitStrip
          committedAtMs={latestCommit.committedAtMs}
          isAmending={isAmending}
          isBusy={busy}
          isMerge={latestCommit.isMerge}
          workingTreeDirty={workingTreeDirty}
          onUndo={handleUndo}
        />
      )}
    </>
  );
});
