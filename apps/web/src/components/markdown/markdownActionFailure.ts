export interface MarkdownActionFailureContext {
  readonly operation: string;
  readonly format?: "markdown" | "csv";
  readonly language?: string;
  readonly fenceTitle?: string;
  readonly copyTarget?: string;
  /** A failure's class, such as an Error constructor name or diagram error code; never paths, URLs, or source text. */
  readonly code?: string;
}

function classifyErrorCode(cause: unknown): string {
  if (cause instanceof Error && cause.name.trim().length > 0) {
    return cause.name.trim();
  }
  if (typeof cause === "object" && cause !== null) {
    if ("_tag" in cause && typeof (cause as { _tag?: unknown })._tag === "string") {
      return (cause as { _tag: string })._tag;
    }
    const ctorName = (cause as { constructor?: { name?: unknown } }).constructor?.name;
    if (typeof ctorName === "string" && ctorName.length > 0 && ctorName !== "Object") {
      return ctorName;
    }
  }
  return typeof cause === "string" ? "StringError" : "UnknownError";
}

/**
 * Logs a failed rendered-Markdown action without leaking file paths, URLs, user text, or raw error
 * messages that may embed paths or source text.
 */
const SAFE_LANGUAGE_TOKEN_PATTERN = /^[a-z0-9+#._-]{1,32}$/i;

export function reportMarkdownActionFailure(
  context: MarkdownActionFailureContext,
  cause?: unknown,
): void {
  const { fenceTitle: _omittedFenceTitle, language, ...rest } = context;
  const safeLanguage =
    language && SAFE_LANGUAGE_TOKEN_PATTERN.test(language) ? language : undefined;
  const baseContext: MarkdownActionFailureContext = {
    ...rest,
    ...(safeLanguage !== undefined ? { language: safeLanguage } : {}),
  };
  const safeContext: MarkdownActionFailureContext =
    cause !== undefined && baseContext.code === undefined
      ? { ...baseContext, code: classifyErrorCode(cause) }
      : baseContext;
  console.error("[chat-markdown] action failed", safeContext);
}
