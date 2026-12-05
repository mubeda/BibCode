// @vitest-environment jsdom
import { describe, expect, it } from "vite-plus/test";

import {
  applyRenderedMarkdownFindHighlights,
  clearRenderedMarkdownFindHighlights,
  findRenderedMarkdownMatches,
} from "./fileFindDom";

describe("fileFindDom", () => {
  it("counts nested blockquote paragraph (> build **failed**) as 1 of 1, not 2", () => {
    const container = document.createElement("div");
    container.innerHTML = `
      <blockquote>
        <p>build <strong>failed</strong></p>
      </blockquote>
    `;

    const matches = findRenderedMarkdownMatches(container, "build failed");
    expect(matches).toHaveLength(1);
    expect(matches[0]?.blockElement.localName).toBe("p");
  });

  it("counts top-level <details><summary data-markdown-details-summary> as 1 of 1", () => {
    const container = document.createElement("div");
    container.innerHTML = `
      <details>
        <summary data-markdown-details-summary="true">Release notes</summary>
        <p>Details body text</p>
      </details>
    `;

    const matches = findRenderedMarkdownMatches(container, "release notes");
    expect(matches).toHaveLength(1);
    expect(matches[0]?.blockElement.hasAttribute("data-markdown-details-summary")).toBe(true);
  });

  it("does not bleed matches across adjacent summary and body blocks or skipped elements", () => {
    const container = document.createElement("div");
    container.innerHTML = `
      <details>
        <summary data-markdown-details-summary="true">alpha</summary>
        <p>beta</p>
      </details>
      <svg><text>alpha</text></svg>
      <div data-find-ignore="true"><p>alpha</p></div>
    `;

    expect(findRenderedMarkdownMatches(container, "alphabeta")).toHaveLength(0);
    expect(findRenderedMarkdownMatches(container, "alpha")).toHaveLength(1);
  });

  it("splits non-contiguous outer block runs around nested blocks and preserves offsets after İ", () => {
    const container = document.createElement("div");
    container.innerHTML = `
      <ul>
        <li>before<p>intervening</p>after</li>
      </ul>
      <p>İ foo</p>
    `;

    expect(findRenderedMarkdownMatches(container, "beforeafter")).toHaveLength(0);
    const fooMatches = findRenderedMarkdownMatches(container, "foo");
    expect(fooMatches).toHaveLength(1);
    expect(fooMatches[0]?.startOffset).toBe(2);
    expect(fooMatches[0]?.endOffset).toBe(5);
  });

  it("marks active and matched blocks cleanly and clears them on reset", () => {
    const container = document.createElement("div");
    container.innerHTML = `
      <p>First target</p>
      <p>Second target</p>
    `;

    const matches = findRenderedMarkdownMatches(container, "target");
    expect(matches).toHaveLength(2);

    applyRenderedMarkdownFindHighlights(container, matches, 1);
    const paragraphs = container.querySelectorAll("p");
    expect(paragraphs[0]?.getAttribute("data-file-find-match")).toBe("true");
    expect(paragraphs[0]?.hasAttribute("data-file-find-active-block")).toBe(false);
    expect(paragraphs[1]?.getAttribute("data-file-find-active-block")).toBe("true");

    clearRenderedMarkdownFindHighlights(container);
    expect(container.querySelector("[data-file-find-match]")).toBeNull();
    expect(container.querySelector("[data-file-find-active-block]")).toBeNull();
  });
});
