import {
  FILE_FIND_ACTIVE_HIGHLIGHT_NAME,
  FILE_FIND_HIGHLIGHT_NAME,
  foldFileFindText,
  MAX_FILE_FIND_MATCHES,
} from "./fileFindSource";

export const RENDERED_MARKDOWN_BLOCK_SELECTOR =
  "p, li, h1, h2, h3, h4, h5, h6, td, th, blockquote, pre, [data-markdown-details-summary]";

const SKIPPED_DOM_TAGS: ReadonlySet<string> = new Set(["svg", "script", "style", "template"]);

export interface RenderedMarkdownDomMatch {
  readonly index: number;
  readonly blockElement: Element;
  readonly startNode: Text;
  readonly startOffset: number;
  readonly endNode: Text;
  readonly endOffset: number;
}

function isSkippedElement(element: Element, stopAt: Element): boolean {
  let current: Element | null = element;
  while (current !== null && current !== stopAt) {
    if (
      SKIPPED_DOM_TAGS.has(current.localName) ||
      current.hasAttribute("data-find-ignore") ||
      current.hasAttribute("hidden") ||
      (current as HTMLElement).style?.display === "none"
    ) {
      return true;
    }
    current = current.parentElement;
  }
  return false;
}

function findNearestSearchBlock(textNode: Text, container: Element): Element {
  const parent = textNode.parentElement;
  if (!parent || parent === container) {
    return container;
  }
  const nearest = parent.closest(RENDERED_MARKDOWN_BLOCK_SELECTOR);
  if (nearest && container.contains(nearest)) {
    return nearest;
  }
  return container;
}

/**
 * Single-pass DOM `TreeWalker` search that assigns every text node strictly to its SINGLE nearest
 * enclosing block (`RENDERED_MARKDOWN_BLOCK_SELECTOR`, including `[data-markdown-details-summary]`).
 * Nested blocks such as `> build **failed**` (`<blockquote><p>build <strong>failed</strong></p></blockquote>`)
 * therefore count as 1 match (owned by `<p>`), not 2, while still matching across inline formatting
 * tags (`<strong>`, `<em>`, `<code>`).
 */
export function findRenderedMarkdownMatches(
  container: Element | null,
  rawQuery: string,
): readonly RenderedMarkdownDomMatch[] {
  if (!container || rawQuery.length === 0) {
    return [];
  }

  const ownerDocument = container.ownerDocument;
  if (!ownerDocument) {
    return [];
  }

  const foldedQuery = foldFileFindText(rawQuery);
  const queryLen = foldedQuery.length;

  // Group contiguous text nodes by their single nearest enclosing block so traversing into a
  // nested block (e.g. `<li>before<p>inner</p>after</li>`) ends the outer run instead of merging
  // "before" and "after" across the nested block.
  const runs: Array<{ readonly blockElement: Element; readonly nodes: Text[] }> = [];
  const walker = ownerDocument.createTreeWalker(container, NodeFilter.SHOW_TEXT);

  let current = walker.nextNode();
  while (current !== null) {
    const textNode = current as Text;
    if (textNode.data.length > 0) {
      const parent = textNode.parentElement;
      if (!parent || !isSkippedElement(parent, container)) {
        const block = findNearestSearchBlock(textNode, container);
        const lastRun = runs[runs.length - 1];
        if (lastRun && lastRun.blockElement === block) {
          lastRun.nodes.push(textNode);
        } else {
          runs.push({ blockElement: block, nodes: [textNode] });
        }
      }
    }
    current = walker.nextNode();
  }

  const matches: RenderedMarkdownDomMatch[] = [];
  let matchIndex = 0;

  for (const { blockElement, nodes } of runs) {
    if (matches.length >= MAX_FILE_FIND_MATCHES) break;

    let blockText = "";
    const pieces: Array<{ readonly node: Text; readonly start: number; readonly end: number }> = [];
    for (const node of nodes) {
      const start = blockText.length;
      blockText += node.data;
      pieces.push({ node, start, end: blockText.length });
    }

    if (blockText.length < queryLen) continue;
    const foldedBlock = foldFileFindText(blockText);
    let searchFrom = 0;
    let startPieceIdx = 0;
    let endPieceIdx = 0;

    while (searchFrom <= foldedBlock.length - queryLen && matches.length < MAX_FILE_FIND_MATCHES) {
      const hitStart = foldedBlock.indexOf(foldedQuery, searchFrom);
      if (hitStart === -1) break;
      const hitEnd = hitStart + queryLen;

      while (startPieceIdx < pieces.length && pieces[startPieceIdx]!.end <= hitStart) {
        startPieceIdx += 1;
      }
      if (endPieceIdx < startPieceIdx) {
        endPieceIdx = startPieceIdx;
      }
      while (endPieceIdx < pieces.length && pieces[endPieceIdx]!.end < hitEnd) {
        endPieceIdx += 1;
      }
      const startPiece = pieces[startPieceIdx];
      const endPiece = pieces[endPieceIdx];
      if (startPiece && endPiece) {
        matches.push({
          index: matchIndex,
          blockElement,
          startNode: startPiece.node,
          startOffset: Math.max(0, hitStart - startPiece.start),
          endNode: endPiece.node,
          endOffset: Math.min(endPiece.node.data.length, hitEnd - endPiece.start),
        });
        matchIndex += 1;
      }
      searchFrom = hitEnd;
    }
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

export function clearRenderedMarkdownFindHighlights(container: Element | null): void {
  const registry = readHighlightRegistry();
  registry?.delete(FILE_FIND_HIGHLIGHT_NAME);
  registry?.delete(FILE_FIND_ACTIVE_HIGHLIGHT_NAME);
  if (!container) return;
  for (const el of container.querySelectorAll(
    "[data-file-find-match], [data-file-find-active-block]",
  )) {
    el.removeAttribute("data-file-find-match");
    el.removeAttribute("data-file-find-active-block");
  }
}

export function applyRenderedMarkdownFindHighlights(
  container: Element | null,
  matches: readonly RenderedMarkdownDomMatch[],
  activeIndex: number,
  options?: { readonly scrollActive?: boolean },
): void {
  clearRenderedMarkdownFindHighlights(container);
  if (!container || matches.length === 0) return;

  const ownerDocument = container.ownerDocument;
  const allRanges: Range[] = [];
  let activeRange: Range | null = null;
  let activeBlock: Element | null = null;

  for (const match of matches) {
    match.blockElement.setAttribute("data-file-find-match", "true");
    let range: Range | null = null;
    if (ownerDocument && typeof ownerDocument.createRange === "function") {
      try {
        range = ownerDocument.createRange();
        range.setStart(match.startNode, match.startOffset);
        range.setEnd(match.endNode, match.endOffset);
      } catch {
        range = null;
      }
    }
    if (match.index === activeIndex) {
      activeBlock = match.blockElement;
      match.blockElement.setAttribute("data-file-find-active-block", "true");
      if (range) {
        activeRange = range;
      }
    } else if (range) {
      allRanges.push(range);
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

  if (options?.scrollActive) {
    const rect =
      activeRange && typeof activeRange.getBoundingClientRect === "function"
        ? activeRange.getBoundingClientRect()
        : null;
    if (
      rect &&
      (rect.width > 0 || rect.height > 0) &&
      scrollRectIntoNearestContainer(activeBlock, rect)
    ) {
      return;
    }
    if (activeBlock && typeof activeBlock.scrollIntoView === "function") {
      activeBlock.scrollIntoView({ block: "center", inline: "nearest" });
    }
  }
}

function scrollRectIntoNearestContainer(target: Element | null, rect: DOMRect): boolean {
  let ancestor: Element | null = target;
  let scrolledY = false;
  let scrolledX = false;
  while (ancestor !== null && (!scrolledY || !scrolledX)) {
    const canScrollY = !scrolledY && ancestor.scrollHeight > ancestor.clientHeight + 1;
    const canScrollX = !scrolledX && ancestor.scrollWidth > ancestor.clientWidth + 1;
    if (canScrollY || canScrollX) {
      const containerRect = ancestor.getBoundingClientRect();
      if (canScrollY) {
        const offsetTop = ancestor.scrollTop + (rect.top - containerRect.top);
        const centeredTop = Math.max(
          0,
          offsetTop - Math.max(0, (ancestor.clientHeight - rect.height) / 2),
        );
        ancestor.scrollTop = Math.min(centeredTop, ancestor.scrollHeight - ancestor.clientHeight);
        scrolledY = true;
      }
      if (canScrollX && (rect.left < containerRect.left || rect.right > containerRect.right)) {
        const offsetLeft = ancestor.scrollLeft + (rect.left - containerRect.left);
        const centeredLeft = Math.max(
          0,
          offsetLeft - Math.max(0, (ancestor.clientWidth - rect.width) / 2),
        );
        ancestor.scrollLeft = Math.min(centeredLeft, ancestor.scrollWidth - ancestor.clientWidth);
        scrolledX = true;
      }
    }
    ancestor = ancestor.parentElement;
  }
  return scrolledY || scrolledX;
}
