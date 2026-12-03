// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { textSizesBelowTextXs } from "../../../test/uiTypography";
import { GitManagerCommandSearch, type GitManagerCommandAction } from "./GitManagerCommandSearch";

let container: HTMLDivElement;
let root: Root;

function sampleActions(
  overrides: Partial<Record<string, Partial<GitManagerCommandAction>>> = {},
): ReadonlyArray<GitManagerCommandAction> {
  const base: GitManagerCommandAction[] = [
    {
      id: "nav-graph",
      label: "Graph",
      category: "Navigation",
      keywords: ["history", "commits"],
      disabledReason: null,
      onSelect: vi.fn(),
    },
    {
      id: "nav-commit",
      label: "Commit",
      category: "Navigation",
      keywords: ["changes", "stage"],
      disabledReason: null,
      onSelect: vi.fn(),
    },
    {
      id: "action-fetch",
      label: "Fetch",
      category: "Sync",
      keywords: ["remote", "sync"],
      disabledReason: null,
      onSelect: vi.fn(),
    },
    {
      id: "action-pull",
      label: "Pull",
      category: "Sync",
      keywords: ["remote", "sync"],
      disabledReason: "Sync is unavailable while HEAD is detached.",
      onSelect: vi.fn(),
    },
    {
      id: "action-rebase",
      label: "Rebase…",
      category: "Actions",
      keywords: ["rewrite", "branch"],
      disabledReason: "Finish or abort the in-progress rebase first.",
      onSelect: vi.fn(),
    },
    {
      id: "action-create-tag",
      label: "Create tag",
      category: "Actions",
      keywords: ["tag", "release"],
      disabledReason: "Create a commit before creating a tag.",
      onSelect: vi.fn(),
    },
    {
      id: "action-set-upstream",
      label: "Set upstream",
      category: "Sync",
      keywords: ["remote", "tracking"],
      disabledReason: "This repository has no configured remote.",
      onSelect: vi.fn(),
    },
  ];
  return base.map((item) => ({ ...item, ...overrides[item.id] }));
}

async function typeQuery(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function pressKey(target: HTMLElement, key: string): Promise<void> {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
});

describe("GitManagerCommandSearch", () => {
  it("implements combobox/listbox ARIA with Arrow/Home/End/Enter/Escape navigation and passes typography checks", async () => {
    const actions = sampleActions();
    const onOpenChange = vi.fn();
    await act(async () => {
      root.render(<GitManagerCommandSearch open actions={actions} onOpenChange={onOpenChange} />);
    });

    const combobox = document.body.querySelector<HTMLInputElement>('[role="combobox"]');
    const listbox = document.body.querySelector<HTMLElement>('[role="listbox"]');
    expect(combobox).not.toBeNull();
    expect(listbox).not.toBeNull();
    expect(combobox?.getAttribute("aria-expanded")).toBe("true");
    expect(combobox?.getAttribute("aria-controls")).toBe(listbox?.id);

    const options = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')];
    expect(options).toHaveLength(actions.length);
    expect(combobox?.getAttribute("aria-activedescendant")).toBe(options[0]!.id);
    expect(options[0]!.getAttribute("aria-selected")).toBe("true");
    expect(options[0]!.className).toContain("bg-foreground");
    expect(options[0]!.className).toContain("text-background");
    expect(textSizesBelowTextXs(document.body.innerHTML)).toEqual([]);

    // ArrowDown -> moves to second item (Commit)
    await pressKey(combobox!, "ArrowDown");
    expect(combobox?.getAttribute("aria-activedescendant")).toBe(options[1]!.id);
    expect(options[1]!.getAttribute("aria-selected")).toBe("true");

    // End -> jumps to last item
    await pressKey(combobox!, "End");
    expect(combobox?.getAttribute("aria-activedescendant")).toBe(options.at(-1)!.id);

    // Home -> jumps back to first item
    await pressKey(combobox!, "Home");
    expect(combobox?.getAttribute("aria-activedescendant")).toBe(options[0]!.id);

    // ArrowUp wraps to last item
    await pressKey(combobox!, "ArrowUp");
    expect(combobox?.getAttribute("aria-activedescendant")).toBe(options.at(-1)!.id);

    // Filter to Fetch and execute via Enter
    await typeQuery(combobox!, "fetch");
    const filtered = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')];
    expect(filtered).toHaveLength(1);
    expect(filtered[0]!.textContent).toContain("Fetch");

    await pressKey(combobox!, "Enter");
    expect(actions[2]!.onSelect).toHaveBeenCalledOnce();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("displays disabled reasons for blocked actions and never executes them on click or Enter", async () => {
    const actions = sampleActions();
    const onOpenChange = vi.fn();
    await act(async () => {
      root.render(<GitManagerCommandSearch open actions={actions} onOpenChange={onOpenChange} />);
    });

    const combobox = document.body.querySelector<HTMLInputElement>('[role="combobox"]')!;

    // Detached HEAD Pull
    await typeQuery(combobox, "Pull");
    const pullOption = document.body.querySelector<HTMLElement>('[role="option"]')!;
    expect(pullOption.getAttribute("aria-disabled")).toBe("true");
    expect(pullOption.textContent).toContain("Sync is unavailable while HEAD is detached.");

    // Enter must NOT execute or close
    await pressKey(combobox, "Enter");
    expect(actions[3]!.onSelect).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();

    // Click must NOT execute or close
    await act(async () => pullOption.click());
    expect(actions[3]!.onSelect).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();

    // In-progress rebase
    await typeQuery(combobox, "Rebase");
    const rebaseOption = document.body.querySelector<HTMLElement>('[role="option"]')!;
    expect(rebaseOption.getAttribute("aria-disabled")).toBe("true");
    expect(rebaseOption.textContent).toContain("Finish or abort the in-progress rebase first.");
    await pressKey(combobox, "Enter");
    expect(actions[4]!.onSelect).not.toHaveBeenCalled();

    // Unborn Create tag
    await typeQuery(combobox, "Create tag");
    const tagOption = document.body.querySelector<HTMLElement>('[role="option"]')!;
    expect(tagOption.getAttribute("aria-disabled")).toBe("true");
    expect(tagOption.textContent).toContain("Create a commit before creating a tag.");

    // Zero remotes Set upstream
    await typeQuery(combobox, "Set upstream");
    const upstreamOption = document.body.querySelector<HTMLElement>('[role="option"]')!;
    expect(upstreamOption.getAttribute("aria-disabled")).toBe("true");
    expect(upstreamOption.textContent).toContain("This repository has no configured remote.");

    // Escape closes cleanly
    await pressKey(combobox, "Escape");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("never lists excluded surfaces such as Pipelines, MR/PR tab, Settings, or repo selector", async () => {
    const actions = sampleActions();
    await act(async () => {
      root.render(<GitManagerCommandSearch open actions={actions} onOpenChange={vi.fn()} />);
    });

    const combobox = document.body.querySelector<HTMLInputElement>('[role="combobox"]')!;
    for (const forbidden of [
      "Pipelines",
      "MR / PR",
      "Settings",
      "Repository selector",
      "Language",
    ]) {
      await typeQuery(combobox, forbidden);
      expect(document.body.querySelectorAll('[role="option"]')).toHaveLength(0);
      expect(document.body.textContent).toContain("No matching Git actions");
    }
  });

  it("scrolls the active command option into view with block: nearest on keyboard navigation", async () => {
    const scrollTargets: Array<{ target: HTMLElement; arg: unknown }> = [];
    const scrollSpy = vi
      .spyOn(HTMLElement.prototype, "scrollIntoView")
      .mockImplementation(function (this: HTMLElement, arg?: boolean | ScrollIntoViewOptions) {
        scrollTargets.push({ target: this, arg });
      });

    const actions = sampleActions();
    await act(async () => {
      root.render(<GitManagerCommandSearch open actions={actions} onOpenChange={vi.fn()} />);
    });

    const combobox = document.body.querySelector<HTMLInputElement>('[role="combobox"]')!;
    const options = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')];
    expect(options.length).toBe(actions.length);

    await pressKey(combobox, "End");
    expect(scrollSpy).toHaveBeenCalled();
    expect(scrollTargets.at(-1)).toEqual({
      target: options.at(-1),
      arg: { block: "nearest" },
    });

    await pressKey(combobox, "Home");
    expect(scrollTargets.at(-1)).toEqual({
      target: options[0],
      arg: { block: "nearest" },
    });

    await pressKey(combobox, "ArrowDown");
    expect(scrollTargets.at(-1)).toEqual({
      target: options[1],
      arg: { block: "nearest" },
    });
  });

  it("scrolls the reset active option back into view after query edits including whitespace that leaves results unchanged", async () => {
    const scrollTargets: Array<{ target: HTMLElement; arg: unknown }> = [];
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (
      this: HTMLElement,
      arg?: boolean | ScrollIntoViewOptions,
    ) {
      scrollTargets.push({ target: this, arg });
    });

    const actions = sampleActions();
    await act(async () => {
      root.render(<GitManagerCommandSearch open actions={actions} onOpenChange={vi.fn()} />);
    });

    const combobox = document.body.querySelector<HTMLInputElement>('[role="combobox"]')!;
    const options = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')];
    expect(options.length).toBe(actions.length);

    await pressKey(combobox, "End");
    expect(scrollTargets.at(-1)).toEqual({
      target: options.at(-1),
      arg: { block: "nearest" },
    });

    scrollTargets.length = 0;
    await typeQuery(combobox, " ");
    const optionsAfterSpace = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')];
    expect(optionsAfterSpace).toHaveLength(actions.length);
    expect(combobox.getAttribute("aria-activedescendant")).toBe(optionsAfterSpace[0]!.id);
    expect(scrollTargets.at(-1)).toEqual({
      target: optionsAfterSpace[0],
      arg: { block: "nearest" },
    });
  });

  it("uses WCAG AA foreground text tokens on Command Search description and empty state", async () => {
    const actions = sampleActions();
    await act(async () => {
      root.render(<GitManagerCommandSearch open actions={actions} onOpenChange={vi.fn()} />);
    });

    const description = document.body.querySelector<HTMLElement>(
      '[data-slot="dialog-description"]',
    );
    expect(description).not.toBeNull();
    expect(description?.className).toContain("text-foreground");
    expect(description?.className).not.toContain("text-muted-foreground");

    const combobox = document.body.querySelector<HTMLInputElement>('[role="combobox"]')!;
    await typeQuery(combobox, "zzzz-no-match");
    const emptyState = document.body.querySelector<HTMLElement>('[role="listbox"] > div');
    expect(emptyState).not.toBeNull();
    expect(emptyState?.textContent?.trim()).toBe("No matching Git actions");
    expect(emptyState?.className).toContain("text-foreground");
    expect(emptyState?.className).not.toContain("text-muted-foreground");
  });
});
