// @vitest-environment happy-dom

import type {
  EnvironmentId,
  GitManagerReflogEntry,
  GitManagerReflogSnapshot,
} from "@bibcode/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { sourceControlDraftKey } from "../../../sourceControlDraft";
import { useSourceControlPanelStore } from "../../../sourceControlPanelStore";
import { textSizesBelowTextXs } from "../../../test/uiTypography";
import { GitManagerCommitBox } from "../changes/GitManagerCommitBox";

const h = vi.hoisted(() => ({
  getReflogCalls: 0,
  reflogSnapshot: null as GitManagerReflogSnapshot | null,
  reflogPending: false,
  reflogError: null as string | null,
  refreshReflog: vi.fn(),
}));

vi.mock("../../../state/gitManager", () => ({
  gitManagerEnvironment: {
    getReflog: (args: unknown) => {
      h.getReflogCalls += 1;
      return { kind: "reflog", args };
    },
  },
}));

vi.mock("../../../state/query", () => ({
  useEnvironmentQuery: (atom: { kind?: string } | null) => ({
    data: atom?.kind === "reflog" ? h.reflogSnapshot : null,
    error: atom?.kind === "reflog" ? h.reflogError : null,
    isPending: atom?.kind === "reflog" ? h.reflogPending : false,
    refresh: h.refreshReflog,
    revalidate: h.refreshReflog,
    requiresRetry: false,
  }),
}));

import {
  GitManagerUndoDialog,
  type GitManagerUndoDialogProps,
  type GitManagerUndoCommitOutcome,
} from "./GitManagerUndoDialog";

const ENV_ID = "environment-1" as EnvironmentId;
const CWD = "/opaque/main";
const SCOPE = { environmentId: ENV_ID, cwd: CWD } as const;
const HEAD_SHA = "1".repeat(40);
const PREV_SHA = "2".repeat(40);
const OLDER_SHA = "3".repeat(40);
const PUSHED_SHA = "4".repeat(40);

let container: HTMLDivElement;
let root: Root;

function sampleSnapshot(
  entries: ReadonlyArray<GitManagerReflogEntry>,
  headSha: string | null = HEAD_SHA,
): GitManagerReflogSnapshot {
  return { headSha, entries };
}

function defaultEntries(): ReadonlyArray<GitManagerReflogEntry> {
  return [
    {
      sha: HEAD_SHA,
      shortSha: "1111111",
      previousHeadSha: PREV_SHA,
      selector: "HEAD@{0}",
      kind: "commit",
      message: "commit: add undo dialog",
      timestamp: 1_700_000_300_000,
      rewindsPushed: false,
    },
    {
      sha: PREV_SHA,
      shortSha: "2222222",
      previousHeadSha: OLDER_SHA,
      selector: "HEAD@{1}",
      kind: "reset",
      message: "reset: moving to feature~1",
      timestamp: 1_700_000_200_000,
      rewindsPushed: false,
    },
    {
      sha: OLDER_SHA,
      shortSha: "3333333",
      previousHeadSha: PUSHED_SHA,
      selector: "HEAD@{2}",
      kind: "checkout",
      message: "checkout: moving from main to feature",
      timestamp: 1_700_000_150_000,
      rewindsPushed: false,
    },
    {
      sha: PUSHED_SHA,
      shortSha: "4444444",
      previousHeadSha: "5".repeat(40),
      selector: "HEAD@{3}",
      kind: "merge",
      message: "merge origin/main: Fast-forward",
      timestamp: 1_700_000_100_000,
      rewindsPushed: true,
    },
  ];
}

function makeProps(overrides: Partial<GitManagerUndoDialogProps> = {}): GitManagerUndoDialogProps {
  return {
    open: true,
    scope: SCOPE,
    scopeKey: `${ENV_ID}:${CWD}`,
    sessionToken: 1,
    checkoutLabel: "Main Checkout",
    branch: "main",
    isDetached: false,
    hasUpstream: true,
    ahead: 1,
    isDirty: false,
    busy: false,
    disabledReason: null,
    resetErrorCode: null,
    resetErrorMessage: null,
    onClose: vi.fn(),
    onUndoCommit: vi.fn(async (): Promise<GitManagerUndoCommitOutcome> => ({
      ok: true,
      value: {
        summary: "Restored summary from Graph undo",
        description: "Restored body details",
        coAuthors: [
          { name: "Ada Lovelace", email: "ada@example.test" },
          { name: "Grace Hopper", email: "grace@example.test" },
        ],
      },
    })),
    onReset: vi.fn(async () => true),
    onClearResetError: vi.fn(),
    ...overrides,
  };
}

async function renderDialog(overrides: Partial<GitManagerUndoDialogProps> = {}) {
  const props = makeProps(overrides);
  await act(async () => {
    root.render(<GitManagerUndoDialog {...props} />);
  });
  return props;
}

function findDialogButton(label: string): HTMLButtonElement {
  const btn = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find(
    (candidate) =>
      candidate.textContent?.trim() === label || candidate.getAttribute("aria-label") === label,
  );
  if (!btn) {
    throw new Error(`Missing dialog button: ${label}`);
  }
  return btn;
}

function selectReflogOption(selector: string): HTMLButtonElement {
  const btn = document.body.querySelector<HTMLButtonElement>(
    `button[data-undo-selector="${selector}"]`,
  );
  if (!btn) {
    throw new Error(`Missing undo entry button for ${selector}`);
  }
  return btn;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  useSourceControlPanelStore.setState({ byThreadKey: {}, byCwdKey: {} });
  h.getReflogCalls = 0;
  h.reflogSnapshot = sampleSnapshot(defaultEntries());
  h.reflogPending = false;
  h.reflogError = null;
  h.refreshReflog.mockReset();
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

describe("GitManagerUndoDialog", () => {
  it("fetches reflog ONLY while open and performs zero reads while closed", async () => {
    await renderDialog({ open: false });
    expect(h.getReflogCalls).toBe(0);

    await renderDialog({ open: true });
    expect(h.getReflogCalls).toBe(1);
  });

  it("routes local unpushed HEAD@{0} commit undo through undoCommit, persists summary + description + co-authors while Commit Box is unmounted, and submits them after switching to Commit", async () => {
    // Seed an existing draft so we also verify displaced draft safety in sourceControlPanelStore.
    const draftKey = sourceControlDraftKey(SCOPE);
    useSourceControlPanelStore.getState().setCwdMessage(draftKey, "Previous draft text");

    const props = await renderDialog();

    // Commit box is unmounted (simulating Graph tab active).
    expect(container.querySelector('form[aria-label="Commit Changes"]')).toBeNull();
    // Lists commit, reset, merge (filters out checkout).
    expect(document.body.textContent).toContain("HEAD@{0}");
    expect(document.body.textContent).toContain("HEAD@{1}");
    expect(document.body.textContent).toContain("HEAD@{3}");
    expect(document.body.textContent).not.toContain("HEAD@{2}");
    expect(document.body.textContent).toContain("2222222");

    const undoCommitBtn = findDialogButton("Undo Commit");
    expect(undoCommitBtn.disabled).toBe(false);
    expect(undoCommitBtn.className).toContain("bg-foreground");
    expect(undoCommitBtn.className).toContain("text-background");
    expect(textSizesBelowTextXs(document.body.innerHTML)).toEqual([]);

    await act(async () => undoCommitBtn.click());

    expect(props.onUndoCommit).toHaveBeenCalledOnce();
    expect(props.onReset).not.toHaveBeenCalled();
    expect(props.onClose).toHaveBeenCalledOnce();

    // Verify checkout-keyed draft store holds summary, description, co-authors, and displaced alternate.
    const storedDraft = useSourceControlPanelStore.getState().byCwdKey[draftKey];
    expect(storedDraft?.message).toBe("Restored summary from Graph undo\n\nRestored body details");
    expect(storedDraft?.coAuthors).toEqual([
      { name: "Ada Lovelace", email: "ada@example.test" },
      { name: "Grace Hopper", email: "grace@example.test" },
    ]);
    expect(storedDraft?.alternateDrafts?.some((alt) => alt.message === "Previous draft text")).toBe(
      true,
    );

    // Mount GitManagerCommitBox (simulating switching to Commit tab) and submit the restored draft.
    const onCommit = vi.fn(async () => undefined);
    await act(async () => {
      root.render(
        <GitManagerCommitBox
          branch="main"
          disabledReason={null}
          includedPaths={["src/app.ts"]}
          isBusy={false}
          scope={SCOPE}
          onCommit={onCommit}
        />,
      );
    });

    const summaryInput = container.querySelector<HTMLInputElement>("#git-manager-summary");
    const descriptionInput = container.querySelector<HTMLTextAreaElement>(
      "#git-manager-description",
    );
    expect(summaryInput?.value).toBe("Restored summary from Graph undo");
    expect(descriptionInput?.value).toBe("Restored body details");
    expect(container.textContent).toContain("Ada Lovelace <ada@example.test>");
    expect(container.textContent).toContain("Grace Hopper <grace@example.test>");

    await act(async () => {
      container
        .querySelector<HTMLFormElement>('form[aria-label="Commit Changes"]')
        ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(onCommit).toHaveBeenCalledWith(
      expect.objectContaining({
        summary: "Restored summary from Graph undo",
        description: "Restored body details",
        coAuthors: [
          { name: "Ada Lovelace", email: "ada@example.test" },
          { name: "Grace Hopper", email: "grace@example.test" },
        ],
      }),
    );
  });

  it("preserves server refusal on tagged HEAD commit inside role=alert without closing", async () => {
    const onUndoCommit = vi.fn(async (): Promise<GitManagerUndoCommitOutcome> => ({
      ok: false,
      error: "Undo is blocked: the HEAD commit has a tag.",
    }));
    const props = await renderDialog({ onUndoCommit });

    await act(async () => findDialogButton("Undo Commit").click());

    expect(onUndoCommit).toHaveBeenCalledOnce();
    expect(props.onClose).not.toHaveBeenCalled();
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(
      "Undo is blocked: the HEAD commit has a tag.",
    );
  });

  it("previews previousHeadSha for HEAD@{1} reset and dispatches confirmation-bound reset with expectedHeadSha/allowDirty/allowPushed", async () => {
    const props = await renderDialog();

    await act(async () => selectReflogOption("HEAD@{1}").click());
    expect(document.body.textContent).toContain("3333333");

    const confirmBtn = findDialogButton("Undo to 3333333");
    expect(confirmBtn.disabled).toBe(false);
    await act(async () => confirmBtn.click());

    expect(props.onUndoCommit).not.toHaveBeenCalled();
    expect(props.onReset).toHaveBeenCalledWith(OLDER_SHA, "mixed", {
      expectedHeadSha: HEAD_SHA,
      allowDirty: false,
      allowPushed: false,
    });
    expect(props.onClose).toHaveBeenCalledOnce();
  });

  it("disables undo cleanly when selected reflog entry has previousHeadSha === null", async () => {
    h.reflogSnapshot = sampleSnapshot([
      {
        sha: HEAD_SHA,
        shortSha: "1111111",
        previousHeadSha: null,
        selector: "HEAD@{0}",
        kind: "reset",
        message: "reset: moving to root",
        timestamp: 1_700_000_300_000,
        rewindsPushed: false,
      },
    ]);
    await renderDialog();

    expect(document.body.textContent).toContain("no earlier HEAD");
    const confirmBtn = findDialogButton("Undo Action");
    expect(confirmBtn.disabled).toBe(true);
  });

  it("blocks pushed (rewindsPushed === true) and unknown-upstream (rewindsPushed === null) rewinds until explicit extra confirmation, and resets consent across entry changes and reopen", async () => {
    h.reflogSnapshot = sampleSnapshot([
      {
        sha: HEAD_SHA,
        shortSha: "1111111",
        previousHeadSha: PREV_SHA,
        selector: "HEAD@{0}",
        kind: "merge",
        message: "merge origin/main",
        timestamp: 1_700_000_300_000,
        rewindsPushed: true,
      },
      {
        sha: PREV_SHA,
        shortSha: "2222222",
        previousHeadSha: OLDER_SHA,
        selector: "HEAD@{1}",
        kind: "rebase",
        message: "rebase (finish)",
        timestamp: 1_700_000_200_000,
        rewindsPushed: null,
      },
    ]);

    const onReset = vi.fn(async () => true);
    const props = await renderDialog({ onReset });

    // Pushed entry HEAD@{0}: blocked until explicit pushed checkbox is checked.
    const pushedConfirmBtn = () => findDialogButton("Undo to 2222222");
    expect(pushedConfirmBtn().disabled).toBe(true);
    expect(pushedConfirmBtn().className).toContain("bg-destructive-foreground");
    expect(pushedConfirmBtn().className).toContain("text-background");
    expect(document.body.textContent).toContain("Rewinds already-pushed history");

    const pushedCheckbox = document.body.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(pushedCheckbox).not.toBeNull();
    await act(async () => pushedCheckbox!.click());
    expect(pushedConfirmBtn().disabled).toBe(false);

    // Switching to HEAD@{1} (rewindsPushed === null) MUST reset consent and require unknown-upstream confirmation!
    await act(async () => selectReflogOption("HEAD@{1}").click());
    expect(document.body.textContent).toContain("Upstream tracking status is unknown");
    const unknownConfirmBtn = () => findDialogButton("Undo to 3333333");
    expect(unknownConfirmBtn().disabled).toBe(true);

    const unknownCheckbox = document.body.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(unknownCheckbox).not.toBeNull();
    expect(unknownCheckbox!.checked).toBe(false);
    await act(async () => unknownCheckbox!.click());
    expect(unknownConfirmBtn().disabled).toBe(false);

    // Unknown-upstream still sends allowPushed: false so server revalidates under mutation lock.
    await act(async () => unknownConfirmBtn().click());
    expect(onReset).toHaveBeenLastCalledWith(OLDER_SHA, "mixed", {
      expectedHeadSha: HEAD_SHA,
      allowDirty: false,
      allowPushed: false,
    });

    // Closing and reopening clears consent even for the same entry.
    await renderDialog({ ...props, open: false, onReset });
    await renderDialog({ ...props, open: true, onReset });
    const reopenedCheckbox =
      document.body.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(reopenedCheckbox?.checked).toBe(false);
    expect(findDialogButton("Undo to 2222222").disabled).toBe(true);
    await act(async () => reopenedCheckbox!.click());
    await act(async () => findDialogButton("Undo to 2222222").click());
    expect(onReset).toHaveBeenLastCalledWith(PREV_SHA, "mixed", {
      expectedHeadSha: HEAD_SHA,
      allowDirty: false,
      allowPushed: true,
    });
  });

  it("accumulates dirty-worktree-reset-blocked and pushed-history-reset-blocked refusals across retries without ping-ponging, and surfaces head-moved with Refresh Reflog", async () => {
    h.reflogSnapshot = sampleSnapshot([
      {
        sha: HEAD_SHA,
        shortSha: "1111111",
        previousHeadSha: PREV_SHA,
        selector: "HEAD@{0}",
        kind: "reset",
        message: "reset: moving to HEAD~1",
        timestamp: 1_700_000_300_000,
        rewindsPushed: false,
      },
    ]);
    const onReset = vi.fn(async () => false);
    const onClearResetError = vi.fn();

    // 1. Initial attempt sends allowDirty: false, allowPushed: false.
    await renderDialog({
      isDirty: false,
      onReset,
      onClearResetError,
      resetErrorCode: null,
      resetErrorMessage: null,
    });
    await act(async () => findDialogButton("Undo to 2222222").click());
    expect(onReset).toHaveBeenLastCalledWith(PREV_SHA, "mixed", {
      expectedHeadSha: HEAD_SHA,
      allowDirty: false,
      allowPushed: false,
    });

    // 2. Server refuses with dirty-worktree-reset-blocked -> dirty warning appears, user checks it.
    await renderDialog({
      isDirty: false,
      onReset,
      onClearResetError,
      resetErrorCode: "dirty-worktree-reset-blocked",
      resetErrorMessage: "Working tree has uncommitted changes.",
    });
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(
      "Working tree has uncommitted changes.",
    );
    expect(findDialogButton("Undo to 2222222").disabled).toBe(true);
    const dirtyBoxes = [
      ...document.body.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    ];
    expect(dirtyBoxes).toHaveLength(1);
    await act(async () => dirtyBoxes[0]!.click());
    expect(findDialogButton("Undo to 2222222").disabled).toBe(false);
    await act(async () => findDialogButton("Undo to 2222222").click());
    expect(onReset).toHaveBeenLastCalledWith(PREV_SHA, "mixed", {
      expectedHeadSha: HEAD_SHA,
      allowDirty: true,
      allowPushed: false,
    });

    // 3. Server refuses next retry with pushed-history-reset-blocked -> BOTH warnings stay visible, dirty stays checked!
    await renderDialog({
      isDirty: false,
      onReset,
      onClearResetError,
      resetErrorCode: "pushed-history-reset-blocked",
      resetErrorMessage: "Resetting rewinds pushed history.",
    });
    const bothBoxes = [
      ...document.body.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    ];
    expect(bothBoxes).toHaveLength(2);
    expect(bothBoxes[0]!.checked).toBe(true);
    expect(bothBoxes[1]!.checked).toBe(false);
    expect(findDialogButton("Undo to 2222222").disabled).toBe(true);

    await act(async () => bothBoxes[1]!.click());
    expect(findDialogButton("Undo to 2222222").disabled).toBe(false);
    await act(async () => findDialogButton("Undo to 2222222").click());
    expect(onReset).toHaveBeenLastCalledWith(PREV_SHA, "mixed", {
      expectedHeadSha: HEAD_SHA,
      allowDirty: true,
      allowPushed: true,
    });

    // 4. Server refuses with head-moved -> alert shown, confirm disabled, Refresh Reflog refreshes and clears error.
    await renderDialog({
      isDirty: false,
      onReset,
      onClearResetError,
      resetErrorCode: "head-moved",
      resetErrorMessage: "HEAD moved before reset started.",
    });
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(
      "HEAD moved before reset started.",
    );
    expect(findDialogButton("Undo to 2222222").disabled).toBe(true);

    const refreshBtn = findDialogButton("Refresh Reflog");
    await act(async () => refreshBtn.click());
    expect(h.refreshReflog).toHaveBeenCalledOnce();
    expect(onClearResetError).toHaveBeenCalledOnce();
  });
});
