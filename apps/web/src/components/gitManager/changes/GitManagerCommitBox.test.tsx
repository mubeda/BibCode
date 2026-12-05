// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useSourceControlPanelStore } from "../../../sourceControlPanelStore";
import { GitManagerCommitBox } from "./GitManagerCommitBox";
import { GitManagerUndoCommitStrip } from "./GitManagerUndoCommitStrip";

let container: HTMLDivElement;
let root: Root | null;

async function renderCommitBox(
  overrides: Partial<React.ComponentProps<typeof GitManagerCommitBox>> = {},
) {
  const onCommit = vi.fn(() => Promise.resolve());
  await act(async () =>
    root?.render(
      <GitManagerCommitBox
        branch="main"
        disabledReason={null}
        includedPaths={[]}
        isBusy={false}
        scope={{ environmentId: "environment-1" as never, cwd: "/repo" }}
        onCommit={onCommit}
        {...overrides}
      />,
    ),
  );
  return { onCommit };
}

async function changeInput(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function buttonWithText(text: string): HTMLButtonElement {
  const button = [...document.querySelectorAll("button")].find(
    (candidate) =>
      (candidate.textContent?.includes(text) ?? false) ||
      candidate.getAttribute("aria-label") === text,
  );
  if (!(button instanceof HTMLButtonElement)) throw new Error(`Missing button: ${text}`);
  return button;
}

function checkboxLabelWithText(text: string): HTMLLabelElement {
  const label = [...document.querySelectorAll("label")].find((candidate) =>
    candidate.textContent?.includes(text),
  );
  if (!(label instanceof HTMLLabelElement)) throw new Error(`Missing checkbox label: ${text}`);
  return label;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  useSourceControlPanelStore.setState({ byThreadKey: {}, byCwdKey: {} });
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

describe("GitManagerCommitBox", () => {
  it("disables commit without a summary or included file", async () => {
    await renderCommitBox();

    const commit = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Commit 0 files to main"),
    );
    expect(commit?.disabled).toBe(true);
  });

  it("enables commit with the single-file placeholder summary", async () => {
    await renderCommitBox({ includedPaths: ["src/panel.tsx"] });

    expect(buttonWithText("Commit 1 files to main").disabled).toBe(false);
    expect(container.querySelector<HTMLInputElement>("#git-manager-summary")?.placeholder).toBe(
      "Update panel.tsx",
    );
  });

  it("shows a hint after the summary exceeds 50 characters", async () => {
    await renderCommitBox({ includedPaths: ["src/panel.tsx"] });
    const summary = container.querySelector<HTMLInputElement>("#git-manager-summary")!;

    await changeInput(summary, "x".repeat(51));

    expect(container.textContent).toContain("over the ideal 50-character length");
  });

  it("passes all commit option flags to the action payload", async () => {
    const { onCommit } = await renderCommitBox({ includedPaths: ["src/panel.tsx"] });
    await changeInput(
      container.querySelector<HTMLInputElement>("#git-manager-summary")!,
      "Add commit UI",
    );

    await act(async () => buttonWithText("Commit Options").click());
    for (const label of ["Bypass Commit Hooks", "Signed-off-by", "Allow Empty"]) {
      await act(async () => checkboxLabelWithText(label).click());
    }
    await act(async () => buttonWithText("Commit 1 files to main").click());

    await vi.waitFor(() =>
      expect(onCommit).toHaveBeenCalledWith(
        expect.objectContaining({
          noVerify: true,
          signoff: true,
          allowEmpty: true,
          amend: false,
        }),
      ),
    );
  });

  it("hides the undo strip while amend mode is active", async () => {
    await renderCommitBox({
      includedPaths: ["src/panel.tsx"],
      latestCommit: { committedAtMs: Date.now(), isMerge: false },
      onUndo: vi.fn(() => Promise.resolve(null)),
    });
    expect(container.textContent).toContain("Undo");

    await act(async () => buttonWithText("Amend Last Commit").click());

    expect(container.textContent).not.toContain("Undo");
    expect(container.textContent).toContain("Stop Amending");
  });

  it("restores undo fields without appending or parsing co-author trailers", async () => {
    await renderCommitBox({
      latestCommit: { committedAtMs: Date.now(), isMerge: false },
      onUndo: vi.fn(() =>
        Promise.resolve({
          summary: "Restore summary",
          description: "Restore description verbatim",
          coAuthors: [{ name: "Ada Lovelace", email: "ada@example.test" }],
        }),
      ),
    });

    await act(async () => buttonWithText("Undo").click());
    await act(async () => buttonWithText("Undo Commit").click());

    await vi.waitFor(() =>
      expect(useSourceControlPanelStore.getState().byCwdKey["environment-1::/repo"]?.message).toBe(
        "Restore summary\n\nRestore description verbatim",
      ),
    );
    expect(container.textContent).toContain("Ada Lovelace <ada@example.test>");
    expect(
      useSourceControlPanelStore.getState().byCwdKey["environment-1::/repo"]?.message,
    ).not.toContain("Co-Authored-By");
  });

  it("populates the shared draft from AI commit message generation and gates Review with AI", async () => {
    const onGenerateCommitMessage = vi.fn(async () => "feat: generated message\n\nBody text");
    const onStartReview = vi.fn();

    await renderCommitBox({
      includedPaths: ["src/panel.tsx"],
      onGenerateCommitMessage,
      generateCommitMessageDisabledReason: null,
      reviewDisabledReason: null,
      reviewLauncher: { threadId: "t-1", threadCwd: "/repo", onStartReview },
    });

    await act(async () => buttonWithText("Generate commit message").click());
    await vi.waitFor(() => expect(onGenerateCommitMessage).toHaveBeenCalledOnce());
    expect(useSourceControlPanelStore.getState().byCwdKey["environment-1::/repo"]?.message).toBe(
      "feat: generated message\n\nBody text",
    );

    const reviewBtn = buttonWithText("Review with AI");
    expect(reviewBtn.disabled).toBe(false);
    await act(async () => reviewBtn.click());
    expect(onStartReview).toHaveBeenCalledOnce();

    // Worktree cwd mismatch disables Review with AI with an explicit explanation
    await renderCommitBox({
      includedPaths: ["src/panel.tsx"],
      reviewDisabledReason: null,
      reviewLauncher: { threadId: "t-1", threadCwd: "/repo/other-worktree", onStartReview },
    });
    expect(buttonWithText("Review with AI").disabled).toBe(true);
    expect(container.textContent).toContain("/repo/other-worktree");
  });

  it("uses an accurate generate tooltip, ignores stale async completions after user edits, and honors reviewLauncher.disabledReason", async () => {
    let resolveGenerate: ((value: string | null) => void) | undefined;
    const onGenerateCommitMessage = vi.fn(
      () =>
        new Promise<string | null>((resolve) => {
          resolveGenerate = resolve;
        }),
    );
    const onStartReview = vi.fn();

    await renderCommitBox({
      includedPaths: ["src/panel.tsx"],
      onGenerateCommitMessage,
      generateCommitMessageDisabledReason: null,
      reviewDisabledReason: null,
      reviewLauncher: {
        threadId: "t-1",
        threadCwd: "/repo",
        disabledReason: "Save or send a message before starting a code review.",
        onStartReview,
      },
    });

    const generateButton = buttonWithText("Generate commit message");
    expect(generateButton.title).toBe("Generate commit message");
    expect(buttonWithText("Review with AI").disabled).toBe(true);
    await act(async () => buttonWithText("Review with AI").click());
    expect(onStartReview).not.toHaveBeenCalled();

    // Start commit message generation and type edits while the async request is in flight.
    await act(async () => generateButton.click());
    const summaryInput = container.querySelector<HTMLInputElement>("#git-manager-summary")!;
    await changeInput(summaryInput, "wip: user typed summary");

    await act(async () => {
      resolveGenerate?.("feat: stale generated message");
      await Promise.resolve();
    });

    expect(summaryInput.value).toBe("wip: user typed summary");
    expect(useSourceControlPanelStore.getState().byCwdKey["environment-1::/repo"]?.message).toBe(
      "wip: user typed summary",
    );
  });

  it("preserves newer draft message and co-authors edited while a Git Manager commit is in flight", async () => {
    const cwdKey = "environment-1::/repo";
    const alice = { name: "Alice Example", email: "alice@example.test" };
    const bob = { name: "Bob Example", email: "bob@example.test" };
    useSourceControlPanelStore.getState().setCwdMessage(cwdKey, "Initial summary");
    useSourceControlPanelStore.getState().setCwdCoAuthors(cwdKey, [alice]);

    let resolveCommit: (() => void) | null = null;
    const onCommit = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCommit = resolve;
        }),
    );

    await renderCommitBox({
      includedPaths: ["src/app.ts"],
      onCommit,
    });

    await act(async () => buttonWithText("Commit 1 files to main").click());
    await vi.waitFor(() => expect(onCommit).toHaveBeenCalledOnce());

    // Simulate another window updating the shared draft + co-authors while the commit is in flight.
    await act(async () => {
      useSourceControlPanelStore.getState().setCwdMessage(cwdKey, "Follow-up summary");
      useSourceControlPanelStore.getState().setCwdCoAuthors(cwdKey, [bob]);
    });

    await act(async () => {
      resolveCommit?.();
      await Promise.resolve();
    });

    expect(useSourceControlPanelStore.getState().byCwdKey[cwdKey]).toEqual(
      expect.objectContaining({
        message: "Follow-up summary",
        coAuthors: [bob],
      }),
    );
  });

  it("offers Stop while generating, aborts the signal, preserves the draft, and discards late responses", async () => {
    let capturedSignal: AbortSignal | undefined;
    let resolveGenerate: (value: string | null) => void = () => undefined;
    const onGenerateCommitMessage = vi.fn((options?: { signal?: AbortSignal }) => {
      capturedSignal = options?.signal;
      return new Promise<string | null>((resolve) => {
        resolveGenerate = resolve;
      });
    });

    await act(async () =>
      root?.render(
        <GitManagerCommitBox
          branch="main"
          disabledReason={null}
          includedPaths={["src/a.ts"]}
          isBusy={false}
          scope={{ environmentId: "environment-1" as never, cwd: "/repo/stop-test" }}
          onCommit={vi.fn(() => Promise.resolve())}
          onGenerateCommitMessage={onGenerateCommitMessage}
        />,
      ),
    );

    const summaryInput = container.querySelector<HTMLInputElement>("#git-manager-summary")!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(summaryInput, "My existing draft");
      summaryInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await act(async () => buttonWithText("Generate commit message").click());
    expect(onGenerateCommitMessage).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) });
    expect(capturedSignal?.aborted).toBe(false);

    const stopButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Stop generating commit message"]',
    );
    expect(stopButton).not.toBeNull();
    await act(async () => stopButton!.click());
    expect(capturedSignal?.aborted).toBe(true);

    resolveGenerate("Late AI subject");
    await act(async () => Promise.resolve());
    expect(summaryInput.value).toBe("My existing draft");
  });
});

describe("GitManagerUndoCommitStrip", () => {
  it("is hidden while amending or while an operation is in flight", async () => {
    const onUndo = vi.fn(() => Promise.resolve());
    await act(async () =>
      root?.render(
        <GitManagerUndoCommitStrip
          committedAtMs={Date.now()}
          isAmending
          isBusy={false}
          isMerge={false}
          workingTreeDirty={false}
          onUndo={onUndo}
        />,
      ),
    );
    expect(container.textContent).toBe("");

    await act(async () =>
      root?.render(
        <GitManagerUndoCommitStrip
          committedAtMs={Date.now()}
          isAmending={false}
          isBusy
          isMerge={false}
          workingTreeDirty={false}
          onUndo={onUndo}
        />,
      ),
    );
    expect(container.textContent).toBe("");
  });

  it("requires explicit confirmation before undoing", async () => {
    const onUndo = vi.fn(() => Promise.resolve());
    await act(async () =>
      root?.render(
        <GitManagerUndoCommitStrip
          committedAtMs={Date.now()}
          isAmending={false}
          isBusy={false}
          isMerge
          workingTreeDirty
          onUndo={onUndo}
        />,
      ),
    );

    await act(async () => buttonWithText("Undo").click());
    expect(onUndo).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("reset to its first parent");
    expect(document.body.textContent).toContain("current working tree changes will remain");

    await act(async () => buttonWithText("Undo Commit").click());
    await vi.waitFor(() => expect(onUndo).toHaveBeenCalledOnce());
  });
});
