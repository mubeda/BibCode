export const MAX_FILE_FIND_MATCHES = 20_000;

export const FILE_FIND_HIGHLIGHT_NAME = "bibcode-file-find";
export const FILE_FIND_ACTIVE_HIGHLIGHT_NAME = "bibcode-file-find-active";

function foldCodePointsPreservingLength(text: string): string {
  let folded = "";
  for (const ch of text) {
    const lower = ch.toLowerCase();
    folded += lower.length === ch.length ? lower : ch;
  }
  return folded;
}

/**
 * Case-folds text while strictly preserving UTF-16 code-unit offsets (handling characters like
 * Turkish dotted `İ` whose `toLowerCase()` expands 1 code unit to 2).
 */
export function foldFileFindText(text: string): string {
  const lower = text.toLowerCase();
  return lower.length === text.length ? lower : foldCodePointsPreservingLength(text);
}

export interface SourceFindMatch {
  readonly index: number;
  /** 1-based line number matching Pierre's `getLinePosition(line)`. */
  readonly line: number;
  /** 0-based inclusive UTF-16 column offset within the line. */
  readonly startCol: number;
  /** 0-based exclusive UTF-16 column offset within the line. */
  readonly endCol: number;
  /** 0-based inclusive UTF-16 offset in the full source string. */
  readonly startOffset: number;
  /** 0-based exclusive UTF-16 offset in the full source string. */
  readonly endOffset: number;
}

/**
 * Scans the entire loaded source text for case-insensitive non-overlapping matches, returning
 * 1-based line numbers and 0-based column ranges even for lines outside Pierre's mounted viewport.
 */
export function findSourceMatches(contents: string, rawQuery: string): readonly SourceFindMatch[] {
  if (rawQuery.length === 0 || contents.length === 0) {
    return [];
  }

  const foldedQuery = foldFileFindText(rawQuery);
  const queryLen = foldedQuery.length;
  const matches: SourceFindMatch[] = [];

  let lineNumber = 1;
  let lineStartOffset = 0;
  let index = 0;

  while (lineStartOffset <= contents.length && matches.length < MAX_FILE_FIND_MATCHES) {
    const newlineOffset = contents.indexOf("\n", lineStartOffset);
    const rawLineEnd = newlineOffset === -1 ? contents.length : newlineOffset;
    const lineEnd =
      rawLineEnd > lineStartOffset && contents.charCodeAt(rawLineEnd - 1) === 13
        ? rawLineEnd - 1
        : rawLineEnd;
    const lineText = contents.slice(lineStartOffset, lineEnd);

    if (lineText.length >= queryLen) {
      const foldedLine = foldFileFindText(lineText);
      let searchFrom = 0;
      while (searchFrom <= foldedLine.length - queryLen && matches.length < MAX_FILE_FIND_MATCHES) {
        const hit = foldedLine.indexOf(foldedQuery, searchFrom);
        if (hit === -1) break;
        matches.push({
          index,
          line: lineNumber,
          startCol: hit,
          endCol: hit + queryLen,
          startOffset: lineStartOffset + hit,
          endOffset: lineStartOffset + hit + queryLen,
        });
        index += 1;
        searchFrom = hit + queryLen;
      }
    }

    if (newlineOffset === -1) break;
    lineStartOffset = newlineOffset + 1;
    lineNumber += 1;
  }

  return matches;
}

interface CustomHighlightRegistry {
  set(name: string, highlight: unknown): void;
  delete(name: string): void;
}

function readHighlightRegistry(): CustomHighlightRegistry | null {
  const css = (globalThis as { CSS?: { highlights?: CustomHighlightRegistry } }).CSS;
  const HighlightCtor = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown })
    .Highlight;
  if (!css?.highlights || typeof HighlightCtor !== "function") {
    return null;
  }
  return css.highlights;
}

function createRangeForLineColumns(
  lineElement: Element,
  startCol: number,
  endCol: number,
): Range | null {
  const ownerDocument = lineElement.ownerDocument;
  if (!ownerDocument || typeof ownerDocument.createRange !== "function") {
    return null;
  }
  const walker = ownerDocument.createTreeWalker(lineElement, NodeFilter.SHOW_TEXT);
  let offset = 0;
  let startNode: Text | null = null;
  let startNodeOffset = 0;
  let endNode: Text | null = null;
  let endNodeOffset = 0;

  let current = walker.nextNode();
  while (current !== null) {
    const textNode = current as Text;
    const len = textNode.data.length;
    const nodeEnd = offset + len;
    if (startNode === null && startCol < nodeEnd) {
      startNode = textNode;
      startNodeOffset = Math.max(0, startCol - offset);
    }
    if (startNode !== null && endCol <= nodeEnd) {
      endNode = textNode;
      endNodeOffset = Math.max(0, endCol - offset);
      break;
    }
    offset = nodeEnd;
    current = walker.nextNode();
  }

  if (!startNode || !endNode) {
    return null;
  }
  const range = ownerDocument.createRange();
  range.setStart(startNode, startNodeOffset);
  range.setEnd(endNode, endNodeOffset);
  return range;
}

function readMountedLineNumber(element: Element): number | null {
  const attr =
    element.getAttribute("data-line") ??
    element.getAttribute("data-line-number") ??
    element.getAttribute("data-code-line");
  if (!attr) return null;
  const parsed = Number.parseInt(attr, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export function clearPierreSourceHighlights(root: ParentNode | null): void {
  const registry = readHighlightRegistry();
  registry?.delete(FILE_FIND_HIGHLIGHT_NAME);
  registry?.delete(FILE_FIND_ACTIVE_HIGHLIGHT_NAME);
  if (!root) return;
  for (const el of root.querySelectorAll(
    "[data-file-find-match], [data-file-find-active-line], [data-file-find-active-range]",
  )) {
    el.removeAttribute("data-file-find-match");
    el.removeAttribute("data-file-find-active-line");
    el.removeAttribute("data-file-find-active-range");
  }
}

export interface PierreHighlightResult {
  readonly paintedRanges: number;
  readonly activeRange: Range | null;
  readonly activeLineElement: Element | null;
}

/**
 * Highlights all mounted Pierre source matches inside `root` (typically a shadow root) at their
 * exact `[startCol, endCol]` column ranges using `CSS.highlights`, and sets deterministic fallback
 * data attributes on matched/active line elements when `CSS.highlights` is unavailable (or for
 * deterministic visual fallback styling).
 */
export function highlightPierreSourceMatches(
  root: ParentNode | null,
  matches: readonly SourceFindMatch[],
  activeIndex: number,
): PierreHighlightResult {
  clearPierreSourceHighlights(root);
  if (!root || matches.length === 0) {
    return { paintedRanges: 0, activeRange: null, activeLineElement: null };
  }

  const matchesByLine = new Map<number, SourceFindMatch[]>();
  for (const match of matches) {
    let list = matchesByLine.get(match.line);
    if (!list) {
      list = [];
      matchesByLine.set(match.line, list);
    }
    list.push(match);
  }

  const allRanges: Range[] = [];
  let activeRange: Range | null = null;
  let activeLineElement: Element | null = null;

  const lineElements = root.querySelectorAll("[data-line], [data-line-number], [data-code-line]");
  for (const lineElement of lineElements) {
    const lineNumber = readMountedLineNumber(lineElement);
    if (lineNumber === null) continue;
    const lineMatches = matchesByLine.get(lineNumber);
    if (!lineMatches || lineMatches.length === 0) continue;

    // Prefer the code content container inside the line element when present so gutter line-number
    // text does not shift column offsets.
    const textHost =
      lineElement.querySelector("[data-column-content], [data-line-content], .line-content") ??
      lineElement;

    lineElement.setAttribute("data-file-find-match", "true");
    for (const match of lineMatches) {
      const range = createRangeForLineColumns(textHost, match.startCol, match.endCol);
      if (match.index === activeIndex) {
        activeLineElement = lineElement;
        lineElement.setAttribute("data-file-find-active-line", "true");
        lineElement.setAttribute(
          "data-file-find-active-range",
          `${match.startCol}:${match.endCol}`,
        );
        if (range) {
          activeRange = range;
        }
      } else if (range) {
        allRanges.push(range);
      }
    }
  }

  const registry = readHighlightRegistry();
  const HighlightCtor = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown })
    .Highlight;
  if (registry && typeof HighlightCtor === "function") {
    if (allRanges.length > 0) {
      registry.set(FILE_FIND_HIGHLIGHT_NAME, new HighlightCtor(...allRanges));
    }
    if (activeRange) {
      registry.set(FILE_FIND_ACTIVE_HIGHLIGHT_NAME, new HighlightCtor(activeRange));
    }
  }

  return {
    paintedRanges: allRanges.length + (activeRange ? 1 : 0),
    activeRange,
    activeLineElement,
  };
}
