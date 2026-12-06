// @vitest-environment happy-dom

import type { GitManagerOperationEvent } from "@bibcode/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { GitManagerOperationBanner } from "./GitManagerOperationBanner";

let container: HTMLDivElement;
let root: Root | null;

async function emit(
  operation: GitManagerOperationEvent | null,
  onCancel = () => undefined,
  onDismiss?: () => void,
) {
  await act(async () =>
    root?.render(
      <GitManagerOperationBanner
        operation={operation}
        onCancel={onCancel}
        {...(onDismiss === undefined ? {} : { onDismiss })}
      />,
    ),
  );
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  container.remove();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
});

const REMOTE_PUSH_GUIDANCE =
  "Push ran on the remote server example-server. In a terminal on example-server, open this repository as the user that runs BiBCode and run `git push` to sign in to Git. Then retry the push in BiBCode.";
const GIT_USERNAME_LINE =
  "fatal: could not read Username for 'https://gitlab.example.test': terminal prompts disabled";
const REMOTE_PUSH_FAILURE = `${REMOTE_PUSH_GUIDANCE}\n\n${GIT_USERNAME_LINE}`;

/** The element showing the failure keeps both paragraphs on their own lines. */
function expectMultiLineFailure(root: ParentNode): void {
  const shown = [...root.querySelectorAll("p")].find((element) =>
    element.textContent?.includes(REMOTE_PUSH_GUIDANCE),
  );
  expect(shown?.textContent).toContain(REMOTE_PUSH_FAILURE);
  expect(shown?.classList).toContain("whitespace-pre-line");
  expect(shown?.classList).toContain("select-text");
}

describe("GitManagerOperationBanner", () => {
  it("a failed push shows a multi-line message with its lines kept", async () => {
    await emit({
      _tag: "failed",
      operation: "push",
      code: "authentication",
      message: REMOTE_PUSH_FAILURE,
      blocked: null,
    });
    expectMultiLineFailure(document);
  });

  it("tracks started, chunked output, finished and failed events", async () => {
    await emit({ _tag: "started", operation: "fetch" });
    expect(document.querySelector('[role="status"]')?.textContent).toContain("fetch");

    await emit({ _tag: "output", operation: "fetch", stream: "stdout", text: "chunk one\n" });
    const toggle = document.querySelector('button[aria-expanded="false"]');
    expect(toggle).toBeInstanceOf(HTMLButtonElement);
    expect(document.querySelector("[data-operation-output]")?.hasAttribute("hidden")).toBe(true);
    await act(async () => (toggle as HTMLButtonElement).click());
    expect(document.querySelector("[data-operation-output]")?.textContent).toContain("chunk one");

    await emit({ _tag: "finished", operation: "fetch", message: "Fetched." });
    expect(document.querySelector('[role="status"]')).toBeNull();

    await emit({
      _tag: "failed",
      operation: "push",
      code: "non-fast-forward",
      message: "The remote rejected this push.",
      blocked: null,
    });
    expect(document.querySelector('[role="status"]')?.textContent).toContain(
      "The remote rejected this push.",
    );
    expect(document.body.textContent).toContain("non-fast-forward");
  });

  it("invokes the abort path from Cancel", async () => {
    const onCancel = vi.fn();
    await emit({ _tag: "started", operation: "pull" }, onCancel);

    const cancel = [...document.querySelectorAll("button")].find(
      (button) => button.textContent === "Cancel",
    );
    expect(cancel).toBeInstanceOf(HTMLButtonElement);
    await act(async () => cancel?.click());
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("keeps output collapsed by default and expands it from the keyboard", async () => {
    await emit({ _tag: "started", operation: "fetch" });
    await emit({ _tag: "output", operation: "fetch", stream: "stderr", text: "chunk\n" });
    const toggle = document.querySelector('button[aria-expanded="false"]');
    expect(toggle).toBeInstanceOf(HTMLButtonElement);

    await act(async () => {
      toggle?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      toggle?.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true }));
      (toggle as HTMLButtonElement).click();
    });

    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
  });

  it("lets the user dismiss a failed banner and shows the next started operation (#483)", async () => {
    await emit({
      _tag: "failed",
      operation: "checkout",
      code: "worktree-checked-out",
      message: "Branch main is checked out in another worktree.",
      blocked: null,
    });

    const banner = document.querySelector('[role="status"]');
    expect(banner?.textContent).toContain("checkout failed");
    expect(banner?.textContent).toContain("Branch main is checked out in another worktree.");
    expect(banner?.querySelector("p")?.classList.contains("select-text")).toBe(true);

    const dismiss = banner?.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]');
    expect(dismiss).toBeInstanceOf(HTMLButtonElement);

    await act(async () => dismiss?.click());
    expect(document.querySelector('[role="status"]')).toBeNull();

    await emit({ _tag: "started", operation: "fetch" });
    const nextBanner = document.querySelector('[role="status"]');
    expect(nextBanner?.textContent).toContain("Running fetch");
    expect(nextBanner?.querySelector('button[aria-label="Dismiss"]')).toBeNull();
  });

  it("hides the banner when operation is cleared back to null (#483)", async () => {
    await emit({ _tag: "started", operation: "rebase" });
    expect(document.querySelector('[role="status"]')).not.toBeNull();

    await emit(null);
    expect(document.querySelector('[role="status"]')).toBeNull();
  });

  it("invokes onDismiss so parent state clears and remounting does not replay the dismissed failure (#483)", async () => {
    let parentEvent: GitManagerOperationEvent | null = {
      _tag: "failed",
      operation: "push",
      code: "non-fast-forward",
      message: "Push rejected.",
      blocked: null,
    };
    const onDismiss = vi.fn(() => {
      parentEvent = null;
    });
    await emit(parentEvent, () => undefined, onDismiss);
    const dismiss = document.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]');
    expect(dismiss).toBeInstanceOf(HTMLButtonElement);
    await act(async () => dismiss?.click());
    expect(onDismiss).toHaveBeenCalledOnce();
    expect(parentEvent).toBeNull();

    // Unmount and remount with the cleared parent state: failure does not reappear.
    await act(async () => root?.unmount());
    root = createRoot(container);
    await emit(parentEvent, () => undefined, onDismiss);
    expect(document.querySelector('[role="status"]')).toBeNull();
  });
});
