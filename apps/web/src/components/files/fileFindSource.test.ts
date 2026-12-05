// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  clearPierreSourceHighlights,
  FILE_FIND_ACTIVE_HIGHLIGHT_NAME,
  FILE_FIND_HIGHLIGHT_NAME,
  findSourceMatches,
  highlightPierreSourceMatches,
} from "./fileFindSource";

describe("fileFindSource", () => {
  const originalCSS = (globalThis as { CSS?: unknown }).CSS;
  const originalHighlight = (globalThis as { Highlight?: unknown }).Highlight;

  afterEach(() => {
    Object.defineProperty(globalThis, "CSS", {
      configurable: true,
      writable: true,
      value: originalCSS,
    });
    Object.defineProperty(globalThis, "Highlight", {
      configurable: true,
      writable: true,
      value: originalHighlight,
    });
  });

  it("finds all case-insensitive non-overlapping matches with 1-based line and 0-based column ranges", () => {
    const contents = ["Alpha alpha ALPHA", "no match here", "Line3: Alpha!", "line4\r\nALPHA"].join(
      "\n",
    );

    const matches = findSourceMatches(contents, "alpha");
    expect(matches.map((m) => ({ line: m.line, startCol: m.startCol, endCol: m.endCol }))).toEqual([
      { line: 1, startCol: 0, endCol: 5 },
      { line: 1, startCol: 6, endCol: 11 },
      { line: 1, startCol: 12, endCol: 17 },
      { line: 3, startCol: 7, endCol: 12 },
      { line: 5, startCol: 0, endCol: 5 },
    ]);
    expect(matches[0]?.startOffset).toBe(0);
    expect(matches[0]?.endOffset).toBe(5);
  });

  it("returns no matches for empty query or empty contents", () => {
    expect(findSourceMatches("hello world", "")).toEqual([]);
    expect(findSourceMatches("", "hello")).toEqual([]);
  });

  it("preserves UTF-16 column offsets after Turkish dotted İ", () => {
    const matches = findSourceMatches("İ foo", "foo");
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({ line: 1, startCol: 2, endCol: 5 });
  });

  it("highlights mounted Pierre lines with exact column ranges via CSS.highlights and fallback markers", () => {
    const registered = new Map<string, { ranges: Range[] }>();
    class FakeHighlight {
      readonly ranges: Range[];
      constructor(...ranges: Range[]) {
        this.ranges = ranges;
      }
    }
    Object.defineProperty(globalThis, "Highlight", {
      configurable: true,
      writable: true,
      value: FakeHighlight,
    });
    Object.defineProperty(globalThis, "CSS", {
      configurable: true,
      writable: true,
      value: {
        highlights: {
          set: (name: string, value: { ranges: Range[] }) => registered.set(name, value),
          delete: (name: string) => registered.delete(name),
        },
      },
    });

    const root = document.createElement("div");
    root.innerHTML = `
      <div data-line="450"><span>const </span><span>target</span><span> = 1; // target</span></div>
    `;

    const matches = findSourceMatches(`${"\n".repeat(449)}const target = 1; // target`, "target");
    expect(matches).toHaveLength(2);
    expect(matches[0]?.line).toBe(450);

    const result = highlightPierreSourceMatches(root, matches, 1);
    expect(result.paintedRanges).toBe(2);
    expect(result.activeRange?.toString()).toBe("target");
    expect(result.activeLineElement?.getAttribute("data-file-find-active-line")).toBe("true");
    expect(result.activeLineElement?.getAttribute("data-file-find-active-range")).toBe("21:27");

    const activeHighlight = registered.get(FILE_FIND_ACTIVE_HIGHLIGHT_NAME);
    const otherHighlight = registered.get(FILE_FIND_HIGHLIGHT_NAME);
    expect(activeHighlight?.ranges).toHaveLength(1);
    expect(activeHighlight?.ranges[0]?.toString()).toBe("target");
    expect(otherHighlight?.ranges).toHaveLength(1);
    expect(otherHighlight?.ranges[0]?.toString()).toBe("target");

    clearPierreSourceHighlights(root);
    expect(registered.size).toBe(0);
    expect(root.querySelector("[data-file-find-active-line]")).toBeNull();
  });

  it("still sets deterministic fallback markers when CSS.highlights is unavailable", () => {
    Object.defineProperty(globalThis, "CSS", {
      configurable: true,
      writable: true,
      value: undefined,
    });
    Object.defineProperty(globalThis, "Highlight", {
      configurable: true,
      writable: true,
      value: undefined,
    });

    const root = document.createElement("div");
    root.innerHTML = `<div data-line="450"><span>prefix </span><span>needle</span></div>`;

    const matches = findSourceMatches(`${"\n".repeat(449)}prefix needle`, "needle");
    const result = highlightPierreSourceMatches(root, matches, 0);

    expect(result.activeLineElement?.getAttribute("data-file-find-match")).toBe("true");
    expect(result.activeLineElement?.getAttribute("data-file-find-active-line")).toBe("true");
    expect(result.activeLineElement?.getAttribute("data-file-find-active-range")).toBe("7:13");
  });
});
