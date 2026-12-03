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
        previousHeadSha: PREV_SHA,
        selector: "HEAD@{1}",
        kind: "rebase",
        message: "rebase (finish): returning to refs/heads/feature",
        timestamp: 1_700_000_200_000,
        rewindsPushed: null,
      },
      {
        sha: PREV_SHA,
        shortSha: "2222222",
        previousHeadSha: OLDER_SHA,
        selector: "HEAD@{2}",
        kind: "rebase",
        message: "rebase (start): checkout main",
        timestamp: 1_700_000_150_000,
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

  it("collapses a completed multi-entry Git rebase block into one undoable entry targeting pre-rebase HEAD and suppresses no-op rebase rows", async () => {
    const preRebaseSha = "6".repeat(40);
    const noopSha = "7".repeat(40);
    h.reflogSnapshot = sampleSnapshot([
      {
        sha: HEAD_SHA,
        shortSha: "1111111",
        previousHeadSha: HEAD_SHA,
        selector: "HEAD@{0}",
        kind: "rebase",
        message: "rebase (finish): returning to refs/heads/feature",
        timestamp: 1_700_000_400_000,
        rewindsPushed: false,
      },
      {
        sha: HEAD_SHA,
        shortSha: "1111111",
        previousHeadSha: PREV_SHA,
        selector: "HEAD@{1}",
        kind: "rebase",
        message: "rebase (pick): second commit",
        timestamp: 1_700_000_350_000,
        rewindsPushed: false,
      },
      {
        sha: PREV_SHA,
        shortSha: "2222222",
        previousHeadSha: preRebaseSha,
        selector: "HEAD@{2}",
        kind: "rebase",
        message: "rebase (start): checkout main",
        timestamp: 1_700_000_300_000,
        rewindsPushed: false,
      },
      {
        sha: preRebaseSha,
        shortSha: "6666666",
        previousHeadSha: OLDER_SHA,
        selector: "HEAD@{3}",
        kind: "commit",
        message: "commit: pre-rebase tip",
        timestamp: 1_700_000_200_000,
        rewindsPushed: false,
      },
      {
        sha: noopSha,
        shortSha: "7777777",
        previousHeadSha: noopSha,
        selector: "HEAD@{4}",
        kind: "rebase",
        message: "rebase (finish): already up to date",
        timestamp: 1_700_000_100_000,
        rewindsPushed: false,
      },
      {
        sha: noopSha,
        shortSha: "7777777",
        previousHeadSha: noopSha,
        selector: "HEAD@{5}",
        kind: "rebase",
        message: "rebase (start): checkout main",
        timestamp: 1_700_000_090_000,
        rewindsPushed: false,
      },
    ]);

    const onReset = vi.fn(async () => true);
    const onUndoCommit = vi.fn();
    await renderDialog({ onReset, onUndoCommit });

    const options = [
      ...document.body.querySelectorAll<HTMLButtonElement>("button[data-undo-selector]"),
    ];
    expect(options.map((el) => el.getAttribute("data-undo-selector"))).toEqual([
      "HEAD@{0}",
      "HEAD@{3}",
    ]);
    expect(document.body.textContent).toContain("6666666");

    const confirmBtn = findDialogButton("Undo to 6666666");
    expect(confirmBtn.disabled).toBe(false);
    await act(async () => confirmBtn.click());

    expect(onUndoCommit).not.toHaveBeenCalled();
    expect(onReset).toHaveBeenCalledWith(preRebaseSha, "mixed", {
      expectedHeadSha: HEAD_SHA,
      allowDirty: false,
      allowPushed: false,
    });
  });

  it("propagates conservative rewindsPushed across a collapsed rebase block", async () => {
    const preRebaseSha = "6".repeat(40);
    h.reflogSnapshot = sampleSnapshot([
      {
        sha: HEAD_SHA,
        shortSha: "1111111",
        previousHeadSha: HEAD_SHA,
        selector: "HEAD@{0}",
        kind: "rebase",
        message: "rebase (finish): returning to refs/heads/feature",
        timestamp: 1_700_000_400_000,
        rewindsPushed: false,
      },
      {
        sha: HEAD_SHA,
        shortSha: "1111111",
        previousHeadSha: preRebaseSha,
        selector: "HEAD@{1}",
        kind: "rebase",
        message: "rebase (start): checkout main",
        timestamp: 1_700_000_300_000,
        rewindsPushed: true,
      },
    ]);

    const onReset = vi.fn(async () => true);
    await renderDialog({ onReset });

    expect(document.body.textContent).toContain("Rewinds already-pushed history");
    expect(findDialogButton("Undo to 6666666").disabled).toBe(true);
    const checkbox = document.body.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await act(async () => checkbox.click());
    await act(async () => findDialogButton("Undo to 6666666").click());
    expect(onReset).toHaveBeenCalledWith(preRebaseSha, "mixed", {
      expectedHeadSha: HEAD_SHA,
      allowDirty: false,
      allowPushed: true,
    });
  });

  it("routes commit (amend) at HEAD@{0} through guarded reset to previousHeadSha rather than undoCommit", async () => {
    h.reflogSnapshot = sampleSnapshot([
      {
        sha: HEAD_SHA,
        shortSha: "1111111",
        previousHeadSha: PREV_SHA,
        selector: "HEAD@{0}",
        kind: "commit",
        message: "commit (amend): refine commit message",
        timestamp: 1_700_000_300_000,
        rewindsPushed: false,
      },
    ]);

    const onUndoCommit = vi.fn();
    const onReset = vi.fn(async () => true);
    await renderDialog({ onUndoCommit, onReset });

    expect(document.body.textContent).toContain("Restore pre-amend commit 2222222");
    const confirmBtn = findDialogButton("Undo to 2222222");
    expect(confirmBtn.disabled).toBe(false);
    await act(async () => confirmBtn.click());

    expect(onUndoCommit).not.toHaveBeenCalled();
    expect(onReset).toHaveBeenCalledWith(PREV_SHA, "mixed", {
      expectedHeadSha: HEAD_SHA,
      allowDirty: false,
      allowPushed: false,
    });
  });

  it("keeps confirmation locked across entry switches and pending Refresh Reflog after head-moved until a fresh reflog arrives", async () => {
    const freshHeadSha = "9".repeat(40);
    const freshPrevSha = "8".repeat(40);
    const staleSnapshot = sampleSnapshot([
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
      {
        sha: PREV_SHA,
        shortSha: "2222222",
        previousHeadSha: OLDER_SHA,
        selector: "HEAD@{1}",
        kind: "merge",
        message: "merge feature",
        timestamp: 1_700_000_200_000,
        rewindsPushed: false,
      },
    ]);
    h.reflogSnapshot = staleSnapshot;

    const onReset = vi.fn(async () => true);
    const onClearResetError = vi.fn();
    await renderDialog({
      onReset,
      onClearResetError,
      resetErrorCode: "head-moved",
      resetErrorMessage: "HEAD moved before reset started.",
    });

    expect(findDialogButton("Undo to 2222222").disabled).toBe(true);

    // Selecting another entry on the SAME stale snapshot MUST NOT unlock confirmation.
    await act(async () => selectReflogOption("HEAD@{1}").click());
    expect(findDialogButton("Undo to 3333333").disabled).toBe(true);
    expect(onClearResetError).not.toHaveBeenCalled();

    // Clicking Refresh Reflog with a delayed/pending response MUST stay locked even after resetErrorCode clears.
    h.refreshReflog.mockImplementation(() => {
      h.reflogPending = true;
    });
    await act(async () => findDialogButton("Refresh Reflog").click());
    expect(h.refreshReflog).toHaveBeenCalledOnce();

    await renderDialog({
      onReset,
      onClearResetError,
      resetErrorCode: null,
      resetErrorMessage: null,
    });
    expect(findDialogButton("Undo to 3333333").disabled).toBe(true);
    expect(document.body.textContent).toContain("Refreshing reflog");

    // Resolve fresh reflog snapshot with a pushed entry -> unlocks ONLY after checking the fresh checkbox!
    h.reflogPending = false;
    h.reflogSnapshot = sampleSnapshot(
      [
        {
          sha: freshHeadSha,
          shortSha: "9999999",
          previousHeadSha: freshPrevSha,
          selector: "HEAD@{0}",
          kind: "merge",
          message: "merge origin/main",
          timestamp: 1_700_000_500_000,
          rewindsPushed: true,
        },
      ],
      freshHeadSha,
    );
    await renderDialog({
      onReset,
      onClearResetError,
      resetErrorCode: null,
      resetErrorMessage: null,
    });
    expect(findDialogButton("Undo to 8888888").disabled).toBe(true);
    const freshCheckbox = document.body.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(freshCheckbox.checked).toBe(false);
    expect(freshCheckbox.disabled).toBe(false);

    await act(async () => freshCheckbox.click());
    expect(findDialogButton("Undo to 8888888").disabled).toBe(false);
    await act(async () => findDialogButton("Undo to 8888888").click());
    expect(onReset).toHaveBeenCalledWith(freshPrevSha, "mixed", {
      expectedHeadSha: freshHeadSha,
      allowDirty: false,
      allowPushed: true,
    });
  });

  it("uses WCAG AA foreground description tokens and secondary-variant active:hover overrides for both primary and pushed Undo confirm buttons", async () => {
    await renderDialog();

    const description = document.body.querySelector<HTMLElement>(
      '[data-slot="dialog-description"]',
    );
    expect(description).not.toBeNull();
    expect(description?.className).toContain("text-foreground");
    expect(description?.className).not.toContain("text-muted-foreground");

    const primaryBtn = findDialogButton("Undo Commit");
    expect(primaryBtn.className).toContain("bg-foreground");
    expect(primaryBtn.className).toContain("text-background");
    expect(primaryBtn.className).toContain("[:active:hover,[data-pressed]]:bg-foreground/85");
    expect(primaryBtn.className).toContain("[:active:hover,[data-pressed]]:text-background");
    expect(primaryBtn.className).not.toContain("bg-primary-active");

    // Select pushed entry to verify destructive confirm button uses the same secondary-variant active:hover overrides.
    await act(async () => selectReflogOption("HEAD@{3}").click());
    const destructiveBtn = findDialogButton("Undo to 5555555");
    expect(destructiveBtn.className).toContain("bg-destructive-foreground");
    expect(destructiveBtn.className).toContain("text-background");
    expect(destructiveBtn.className).toContain(
      "[:active:hover,[data-pressed]]:bg-destructive-foreground/85",
    );
    expect(destructiveBtn.className).toContain("[:active:hover,[data-pressed]]:text-background");
    expect(destructiveBtn.className).not.toContain("bg-primary-active");
    expect(destructiveBtn.className).not.toMatch(/\bbg-destructive\b(?!-)/);
  });

  it("refuses to dispatch undo when liveHeadSha or branch drifts before confirm and prompts Refresh Reflog", async () => {
    const onUndoCommit = vi.fn();
    const onReset = vi.fn();
    await renderDialog({
      branch: "main",
      liveHeadSha: HEAD_SHA,
      onUndoCommit,
      onReset,
    });

    // External commit updates liveHeadSha before the user confirms.
    await renderDialog({
      branch: "main",
      liveHeadSha: "9".repeat(40),
      onUndoCommit,
      onReset,
    });

    await act(async () => findDialogButton("Undo Commit").click());
    expect(onUndoCommit).not.toHaveBeenCalled();
    expect(onReset).not.toHaveBeenCalled();
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain("Refresh reflog");
    expect(findDialogButton("Undo Commit").disabled).toBe(true);

    // Reopen on main and verify external branch switch also aborts guarded reset before dispatch.
    await renderDialog({
      open: false,
      branch: "main",
      liveHeadSha: HEAD_SHA,
      onUndoCommit,
      onReset,
    });
    await renderDialog({
      open: true,
      branch: "main",
      liveHeadSha: HEAD_SHA,
      onUndoCommit,
      onReset,
    });
    await act(async () => selectReflogOption("HEAD@{1}").click());
    await renderDialog({
      open: true,
      branch: "feature",
      liveHeadSha: HEAD_SHA,
      onUndoCommit,
      onReset,
    });
    await act(async () => findDialogButton("Undo to 3333333").click());
    expect(onReset).not.toHaveBeenCalled();
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(
      "checked-out branch changed",
    );
    expect(findDialogButton("Undo to 3333333").disabled).toBe(true);
  });

  it("collapses an interactive rebase across intermediate commit (amend) edits to rebase (start).previousHeadSha", async () => {
    const preRebaseSha = "6".repeat(40);
    const editedSha = "7".repeat(40);
    const pick1Sha = "8".repeat(40);
    h.reflogSnapshot = sampleSnapshot([
      {
        sha: HEAD_SHA,
        shortSha: "1111111",
        previousHeadSha: HEAD_SHA,
        selector: "HEAD@{0}",
        kind: "rebase",
        message: "rebase (finish): returning to refs/heads/feature",
        timestamp: 1_700_000_500_000,
        rewindsPushed: false,
      },
      {
        sha: HEAD_SHA,
        shortSha: "1111111",
        previousHeadSha: editedSha,
        selector: "HEAD@{1}",
        kind: "rebase",
        message: "rebase (pick): second commit",
        timestamp: 1_700_000_450_000,
        rewindsPushed: false,
      },
      {
        sha: editedSha,
        shortSha: "7777777",
        previousHeadSha: pick1Sha,
        selector: "HEAD@{2}",
        kind: "commit",
        message: "commit (amend): refine commit during rebase edit pause",
        timestamp: 1_700_000_400_000,
        rewindsPushed: false,
      },
      {
        sha: pick1Sha,
        shortSha: "8888888",
        previousHeadSha: PREV_SHA,
        selector: "HEAD@{3}",
        kind: "rebase",
        message: "rebase (pick): first commit",
        timestamp: 1_700_000_350_000,
        rewindsPushed: false,
      },
      {
        sha: PREV_SHA,
        shortSha: "2222222",
        previousHeadSha: preRebaseSha,
        selector: "HEAD@{4}",
        kind: "rebase",
        message: "rebase (start): checkout main",
        timestamp: 1_700_000_300_000,
        rewindsPushed: false,
      },
      {
        sha: preRebaseSha,
        shortSha: "6666666",
        previousHeadSha: OLDER_SHA,
        selector: "HEAD@{5}",
        kind: "commit",
        message: "commit: pre-rebase tip",
        timestamp: 1_700_000_200_000,
        rewindsPushed: false,
      },
    ]);

    const onReset = vi.fn(async () => true);
    const onUndoCommit = vi.fn();
    await renderDialog({ onReset, onUndoCommit });

    const options = [
      ...document.body.querySelectorAll<HTMLButtonElement>("button[data-undo-selector]"),
    ];
    expect(options.map((el) => el.getAttribute("data-undo-selector"))).toEqual([
      "HEAD@{0}",
      "HEAD@{5}",
    ]);

    const confirmBtn = findDialogButton("Undo to 6666666");
    expect(confirmBtn.disabled).toBe(false);
    await act(async () => confirmBtn.click());

    expect(onUndoCommit).not.toHaveBeenCalled();
    expect(onReset).toHaveBeenCalledWith(preRebaseSha, "mixed", {
      expectedHeadSha: HEAD_SHA,
      allowDirty: false,
      allowPushed: false,
    });
  });

  it("disables rebase Undo cleanly when rebase (start) is missing from a truncated reflog window instead of targeting an intermediate commit", async () => {
    const intermediateSha = "8".repeat(40);
    h.reflogSnapshot = sampleSnapshot([
      {
        sha: HEAD_SHA,
        shortSha: "1111111",
        previousHeadSha: HEAD_SHA,
        selector: "HEAD@{0}",
        kind: "rebase",
        message: "rebase (finish): returning to refs/heads/feature",
        timestamp: 1_700_000_400_000,
        rewindsPushed: false,
      },
      {
        sha: HEAD_SHA,
        shortSha: "1111111",
        previousHeadSha: intermediateSha,
        selector: "HEAD@{1}",
        kind: "rebase",
        message: "rebase (pick): second commit",
        timestamp: 1_700_000_350_000,
        rewindsPushed: false,
      },
      {
        sha: intermediateSha,
        shortSha: "8888888",
        previousHeadSha: PREV_SHA,
        selector: "HEAD@{2}",
        kind: "commit",
        message: "commit (amend): edit pause commit",
        timestamp: 1_700_000_300_000,
        rewindsPushed: false,
      },
    ]);

    const onReset = vi.fn(async () => true);
    await renderDialog({ onReset });

    const options = [
      ...document.body.querySelectorAll<HTMLButtonElement>("button[data-undo-selector]"),
    ];
    expect(options.map((el) => el.getAttribute("data-undo-selector"))).toEqual(["HEAD@{0}"]);
    expect(document.body.textContent).toContain(
      "Pre-rebase boundary is outside the loaded reflog window.",
    );
    expect(document.body.textContent).not.toContain("Undo to 2222222");
    expect(document.body.textContent).not.toContain("Undo to 8888888");

    const confirmBtn = findDialogButton("Undo Action");
    expect(confirmBtn.disabled).toBe(true);
    await act(async () => confirmBtn.click());
    expect(onReset).not.toHaveBeenCalled();
  });

  it("disables commit (amend) Undo when a tag points at HEAD and refuses to reset past the tag", async () => {
    h.reflogSnapshot = sampleSnapshot([
      {
        sha: HEAD_SHA,
        shortSha: "1111111",
        previousHeadSha: PREV_SHA,
        selector: "HEAD@{0}",
        kind: "commit",
        message: "commit (amend): refine release notes",
        timestamp: 1_700_000_300_000,
        rewindsPushed: false,
      },
    ]);

    const onUndoCommit = vi.fn();
    const onReset = vi.fn(async () => true);
    await renderDialog({
      liveHeadSha: HEAD_SHA,
      tags: [{ name: "v1.0.0", tipSha: HEAD_SHA }],
      onUndoCommit,
      onReset,
    });

    expect(document.body.textContent).toContain("v1.0.0");
    const confirmBtn = findDialogButton("Undo to 2222222");
    expect(confirmBtn.disabled).toBe(true);
    await act(async () => confirmBtn.click());

    expect(onUndoCommit).not.toHaveBeenCalled();
    expect(onReset).not.toHaveBeenCalled();
  });

  it("routes an ordinary local unpushed HEAD commit at HEAD@{2} (after branch checkout-and-back) through undoCommit with draft + co-author restoration, and refuses cleanly when tagged", async () => {
    const otherBranchSha = "7".repeat(40);
    h.reflogSnapshot = sampleSnapshot([
      {
        sha: HEAD_SHA,
        shortSha: "1111111",
        previousHeadSha: otherBranchSha,
        selector: "HEAD@{0}",
        kind: "checkout",
        message: "checkout: moving from other to main",
        timestamp: 1_700_000_500_000,
        rewindsPushed: false,
      },
      {
        sha: otherBranchSha,
        shortSha: "7777777",
        previousHeadSha: HEAD_SHA,
        selector: "HEAD@{1}",
        kind: "checkout",
        message: "checkout: moving from main to other",
        timestamp: 1_700_000_400_000,
        rewindsPushed: false,
      },
      {
        sha: HEAD_SHA,
        shortSha: "1111111",
        previousHeadSha: PREV_SHA,
        selector: "HEAD@{2}",
        kind: "commit",
        message: "commit: local work before switching branches",
        timestamp: 1_700_000_300_000,
        rewindsPushed: false,
      },
    ]);

    const draftKey = sourceControlDraftKey(SCOPE);
    const props = await renderDialog({ liveHeadSha: HEAD_SHA });

    // Checkout entries are filtered out; the local commit at HEAD@{2} is selected and uses undoCommit.
    const undoCommitBtn = findDialogButton("Undo Commit");
    expect(undoCommitBtn.disabled).toBe(false);
    await act(async () => undoCommitBtn.click());

    expect(props.onUndoCommit).toHaveBeenCalledOnce();
    expect(props.onReset).not.toHaveBeenCalled();
    expect(props.onClose).toHaveBeenCalledOnce();

    const storedDraft = useSourceControlPanelStore.getState().byCwdKey[draftKey];
    expect(storedDraft?.message).toBe("Restored summary from Graph undo\n\nRestored body details");
    expect(storedDraft?.coAuthors).toEqual([
      { name: "Ada Lovelace", email: "ada@example.test" },
      { name: "Grace Hopper", email: "grace@example.test" },
    ]);

    // When a tag points at that HEAD commit at HEAD@{2}, live tags guard refuses up front.
    const taggedOnUndoCommit = vi.fn();
    const taggedOnReset = vi.fn();
    await renderDialog({ open: false });
    await renderDialog({
      open: true,
      liveHeadSha: HEAD_SHA,
      tags: [{ name: "v2.0.0", tipSha: HEAD_SHA }],
      onUndoCommit: taggedOnUndoCommit,
      onReset: taggedOnReset,
    });
    expect(document.body.textContent).toContain("v2.0.0");
    const taggedBtn = findDialogButton("Undo Commit");
    expect(taggedBtn.disabled).toBe(true);
    await act(async () => taggedBtn.click());
    expect(taggedOnUndoCommit).not.toHaveBeenCalled();
    expect(taggedOnReset).not.toHaveBeenCalled();
  });

  it("gates the undoCommit path on undoCommitDisabledReason while keeping guarded reset entries available", async () => {
    const onUndoCommit = vi.fn();
    const onReset = vi.fn(async () => true);
    const reason = "This environment does not support Git Manager commit operations.";

    await renderDialog({
      undoCommitDisabledReason: reason,
      onUndoCommit,
      onReset,
    });

    const undoCommitBtn = findDialogButton("Undo Commit");
    expect(undoCommitBtn.disabled).toBe(true);
    expect(document.body.textContent).toContain(reason);
    await act(async () => undoCommitBtn.click());
    expect(onUndoCommit).not.toHaveBeenCalled();

    // Selecting a reset entry (HEAD@{1}) uses guarded reset and stays enabled.
    await act(async () => selectReflogOption("HEAD@{1}").click());
    const resetBtn = findDialogButton("Undo to 3333333");
    expect(resetBtn.disabled).toBe(false);
    await act(async () => resetBtn.click());
    expect(onReset).toHaveBeenCalledWith(OLDER_SHA, "mixed", {
      expectedHeadSha: HEAD_SHA,
      allowDirty: false,
      allowPushed: false,
    });
  });
});
