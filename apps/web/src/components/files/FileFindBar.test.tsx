// @vitest-environment jsdom
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { FileFindBar } from "./FileFindBar";
import { MAX_FILE_FIND_MATCHES } from "./fileFindSource";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("FileFindBar", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("renders match count (3 of 12), No matches, and Partial preview badge", () => {
    act(() => {
      root.render(
        <FileFindBar
          query="needle"
          matchCount={12}
          activeIndex={2}
          isTruncated
          onQueryChange={vi.fn()}
          onNext={vi.fn()}
          onPrevious={vi.fn()}
          onClose={vi.fn()}
        />,
      );
    });

    expect(container.querySelector('[role="search"]')?.getAttribute("aria-label")).toBe(
      "Find in file",
    );
    expect(container.querySelector("[data-file-find-status]")?.textContent).toBe("3 of 12");
    expect(container.querySelector("[data-file-find-partial]")?.textContent).toBe(
      "Partial preview",
    );

    act(() => {
      root.render(
        <FileFindBar
          query="missing"
          matchCount={0}
          activeIndex={0}
          isTruncated={false}
          onQueryChange={vi.fn()}
          onNext={vi.fn()}
          onPrevious={vi.fn()}
          onClose={vi.fn()}
        />,
      );
    });

    expect(container.querySelector("[data-file-find-status]")?.textContent).toBe("No matches");
    expect(container.querySelector("[data-file-find-partial]")).toBeNull();
    expect(
      container.querySelector<HTMLButtonElement>('button[aria-label="Next match"]')?.disabled,
    ).toBe(true);
    expect(
      container.querySelector<HTMLButtonElement>('button[aria-label="Previous match"]')?.disabled,
    ).toBe(true);

    act(() => {
      root.render(
        <FileFindBar
          query="a"
          matchCount={MAX_FILE_FIND_MATCHES}
          activeIndex={0}
          onQueryChange={vi.fn()}
          onNext={vi.fn()}
          onPrevious={vi.fn()}
          onClose={vi.fn()}
        />,
      );
    });
    expect(container.querySelector("[data-file-find-status]")?.textContent).toBe("1 of 20,000+");
  });

  it("supports Enter, Shift+Enter, F3, Shift+F3, Mod+G, Shift+Mod+G, and Esc", () => {
    const onNext = vi.fn();
    const onPrevious = vi.fn();
    const onClose = vi.fn();
    const inputRef = createRef<HTMLInputElement>();

    act(() => {
      root.render(
        <FileFindBar
          query="foo"
          matchCount={4}
          activeIndex={0}
          inputRef={inputRef}
          onQueryChange={vi.fn()}
          onNext={onNext}
          onPrevious={onPrevious}
          onClose={onClose}
        />,
      );
    });

    const input = inputRef.current!;
    const dispatch = (init: KeyboardEventInit) => {
      act(() => {
        input.dispatchEvent(
          new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }),
        );
      });
    };

    dispatch({ key: "Enter" });
    dispatch({ key: "F3" });
    dispatch({ key: "g", metaKey: true, ctrlKey: true });
    expect(onNext).toHaveBeenCalledTimes(3);

    dispatch({ key: "Enter", shiftKey: true });
    dispatch({ key: "F3", shiftKey: true });
    dispatch({ key: "g", metaKey: true, ctrlKey: true, shiftKey: true });
    expect(onPrevious).toHaveBeenCalledTimes(3);

    dispatch({ key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
