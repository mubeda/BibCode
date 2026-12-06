import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";

import { foldFileFindText, MAX_FILE_FIND_MATCHES } from "./fileFindSource";

export interface ProseMirrorFindMatch {
  readonly index: number;
  readonly from: number;
  readonly to: number;
}

export interface FileFindProseMirrorState {
  readonly query: string;
  readonly activeIndex: number;
  readonly matches: readonly ProseMirrorFindMatch[];
  readonly decorations: DecorationSet;
}

interface FileFindMeta {
  readonly query: string;
  readonly activeIndex: number;
}

export const FILE_FIND_PROSEMIRROR_PLUGIN_KEY = new PluginKey<FileFindProseMirrorState>(
  "bibcodeFileFind",
);

/**
 * Walks each ProseMirror textblock (`node.isTextblock`) building a concatenated visible string with
 * an exact `offset -> pmPos` table across inline marks (`build **failed**`), runs case-insensitive
 * matching, and maps every hit back to exact `[from, to]` document positions.
 */
export function collectProseMirrorMatches(
  doc: ProseMirrorNode,
  rawQuery: string,
): readonly ProseMirrorFindMatch[] {
  if (rawQuery.length === 0) {
    return [];
  }

  const foldedQuery = foldFileFindText(rawQuery);
  const queryLen = foldedQuery.length;
  const matches: ProseMirrorFindMatch[] = [];
  let index = 0;

  doc.descendants((node, pos, parent) => {
    if (matches.length >= MAX_FILE_FIND_MATCHES) {
      return false;
    }
    if (
      node.type.name === "detailsContent" &&
      parent?.type.name === "details" &&
      parent.attrs["open"] !== true
    ) {
      return false;
    }
    if (!node.isTextblock) {
      return true;
    }

    let blockText = "";
    const posByOffset: number[] = [];

    node.forEach((child, childOffset) => {
      if (child.isText && child.text) {
        const childStartPos = pos + 1 + childOffset;
        for (let i = 0; i < child.text.length; i += 1) {
          posByOffset.push(childStartPos + i);
        }
        blockText += child.text;
      } else if (child.isLeaf && child.type.name === "hardBreak") {
        // Hard break separates words without merging adjacent inline text across lines.
        posByOffset.push(pos + 1 + childOffset);
        blockText += "\n";
      }
    });

    if (blockText.length >= queryLen) {
      const foldedBlock = foldFileFindText(blockText);
      let searchFrom = 0;
      while (
        searchFrom <= foldedBlock.length - queryLen &&
        matches.length < MAX_FILE_FIND_MATCHES
      ) {
        const hit = foldedBlock.indexOf(foldedQuery, searchFrom);
        if (hit === -1) break;
        const from = posByOffset[hit];
        const lastCharPos = posByOffset[hit + queryLen - 1];
        if (from !== undefined && lastCharPos !== undefined) {
          matches.push({
            index,
            from,
            to: lastCharPos + 1,
          });
          index += 1;
        }
        searchFrom = hit + queryLen;
      }
    }

    // Textblocks do not contain nested textblocks.
    return false;
  });

  return matches;
}

function buildDecorations(
  doc: ProseMirrorNode,
  matches: readonly ProseMirrorFindMatch[],
  activeIndex: number,
): DecorationSet {
  if (matches.length === 0) {
    return DecorationSet.empty;
  }
  const decorations = matches.map((match) => {
    const isActive = match.index === activeIndex;
    return Decoration.inline(match.from, match.to, {
      class: isActive ? "file-find-match file-find-match-active" : "file-find-match",
      "data-file-find-match": isActive ? "active" : "match",
    });
  });
  return DecorationSet.create(doc, decorations);
}

function normalizeActiveIndex(activeIndex: number, total: number): number {
  if (total <= 0) return 0;
  return ((activeIndex % total) + total) % total;
}

export function createFileFindProseMirrorPlugin(): Plugin<FileFindProseMirrorState> {
  return new Plugin<FileFindProseMirrorState>({
    key: FILE_FIND_PROSEMIRROR_PLUGIN_KEY,
    state: {
      init: () => ({
        query: "",
        activeIndex: 0,
        matches: [],
        decorations: DecorationSet.empty,
      }),
      apply(tr: Transaction, prev: FileFindProseMirrorState): FileFindProseMirrorState {
        const meta = tr.getMeta(FILE_FIND_PROSEMIRROR_PLUGIN_KEY) as FileFindMeta | undefined;
        if (meta === undefined && !tr.docChanged) {
          return prev;
        }
        const query = meta !== undefined ? meta.query : prev.query;
        const requestedActive = meta !== undefined ? meta.activeIndex : prev.activeIndex;
        if (query.length === 0) {
          if (prev.query.length === 0 && prev.matches.length === 0) {
            return prev;
          }
          return {
            query: "",
            activeIndex: 0,
            matches: [],
            decorations: DecorationSet.empty,
          };
        }
        const matches =
          tr.docChanged || query !== prev.query
            ? collectProseMirrorMatches(tr.doc, query)
            : prev.matches;
        let activeIndex: number;
        if (meta === undefined && tr.docChanged && matches.length > 0) {
          const prevActive = prev.matches[prev.activeIndex];
          if (prevActive !== undefined) {
            const mappedFrom = tr.mapping.map(prevActive.from);
            const mappedTo = tr.mapping.map(prevActive.to);
            const exact = matches.findIndex(
              (match) => match.from === mappedFrom && match.to === mappedTo,
            );
            if (exact !== -1) {
              activeIndex = exact;
            } else {
              const nextVisible = matches.findIndex((match) => match.from >= mappedFrom);
              activeIndex = nextVisible !== -1 ? nextVisible : 0;
            }
          } else {
            activeIndex = normalizeActiveIndex(requestedActive, matches.length);
          }
        } else {
          activeIndex = normalizeActiveIndex(requestedActive, matches.length);
        }
        return {
          query,
          activeIndex,
          matches,
          decorations: buildDecorations(tr.doc, matches, activeIndex),
        };
      },
    },
    props: {
      decorations(state) {
        return FILE_FIND_PROSEMIRROR_PLUGIN_KEY.getState(state)?.decorations ?? DecorationSet.empty;
      },
    },
  });
}

export function setProseMirrorFindState(
  view: EditorView,
  query: string,
  activeIndex: number,
): FileFindProseMirrorState {
  const tr = view.state.tr.setMeta(FILE_FIND_PROSEMIRROR_PLUGIN_KEY, {
    query,
    activeIndex,
  } satisfies FileFindMeta);
  view.dispatch(tr);
  return (
    FILE_FIND_PROSEMIRROR_PLUGIN_KEY.getState(view.state) ?? {
      query: "",
      activeIndex: 0,
      matches: [],
      decorations: DecorationSet.empty,
    }
  );
}

export function scrollProseMirrorFindMatchIntoView(
  view: EditorView,
  match: ProseMirrorFindMatch | undefined,
): void {
  if (!match) return;
  try {
    const activeDecoration = view.dom?.querySelector?.<HTMLElement>(
      '[data-file-find-match="active"]',
    );
    if (activeDecoration && typeof activeDecoration.scrollIntoView === "function") {
      activeDecoration.scrollIntoView({ block: "center", inline: "nearest" });
      return;
    }
    const domAt = view.domAtPos(match.from);
    const target = domAt.node instanceof Element ? domAt.node : domAt.node.parentElement;
    if (target && typeof target.scrollIntoView === "function") {
      target.scrollIntoView({ block: "center", inline: "nearest" });
    }
  } catch {
    // Detached or unmounted view in headless tests; ignore safely.
  }
}
