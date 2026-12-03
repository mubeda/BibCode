// @vitest-environment happy-dom

import type { GitManagerReflogEntry, GitManagerReflogSnapshot } from "@bibcode/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { textSizesBelowTextXs } from "~/test/uiTypography";
import {
  GitManagerResetDialog,
  type GitManagerResetDialogProps,
} from "../rewrite/GitManagerResetDialog";
import { GitManagerReflogView, type GitManagerReflogViewProps } from "./GitManagerReflogView";

let container: HTMLDivElement;
let root: Root;

const HEAD_SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const LOCAL_SHA = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const PUSHED_SHA = "cccccccccccccccccccccccccccccccccccccccc";

function sampleSnapshot(): GitManagerReflogSnapshot {
  return {
    headSha: HEAD_SHA,
    entries: [
      {
        sha: HEAD_SHA,
        shortSha: "aaaaaaa",
        previousHeadSha: LOCAL_SHA,
        selector: "HEAD@{0}",
        kind: "commit",
        message: "commit: add reflog view",
        timestamp: 1_700_000_200_000,
        rewindsPushed: false,
      },
      {
        sha: LOCAL_SHA,
        shortSha: "bbbbbbb",
        previousHeadSha: PUSHED_SHA,
        selector: "HEAD@{1}",
        kind: "checkout",
        message: "checkout: moving from main to feat",
        timestamp: 1_700_000_100_000,
        rewindsPushed: false,
      },
      {
        sha: PUSHED_SHA,
        shortSha: "ccccccc",
        previousHeadSha: null,
        selector: "HEAD@{2}",
        kind: "reset",
        message: "reset: moving to origin/main~1",
        timestamp: 1_700_000_000_000,
        rewindsPushed: true,
      },
    ],
  };
}

function defaultProps(
  overrides: Partial<GitManagerReflogViewProps> = {},
): GitManagerReflogViewProps {
  return {
    snapshot: sampleSnapshot(),
    isPending: false,
    error: null,
    reflogDisabledReason: null,
    branchCreateDisabledReason: null,
    resetDisabledReason: null,
    operationRunning: false,
    onBranchHere: vi.fn(),
    onResetHere: vi.fn(),
    onRefresh: vi.fn(),
    ...overrides,
  };
}

async function renderReflog(overrides: Partial<GitManagerReflogViewProps> = {}) {
  const props = defaultProps(overrides);
  await act(async () => {
    root.render(<GitManagerReflogView {...props} />);
  });
  return props;
}

async function renderResetDialog(overrides: Partial<GitManagerResetDialogProps> = {}) {
  const props: GitManagerResetDialogProps = {
    sha: PUSHED_SHA,
    expectedHeadSha: HEAD_SHA,
    isDirty: false,
    rewindsPushed: false,
    disabledReason: null,
    busy: false,
    errorCode: null,
    errorMessage: null,
    onClose: vi.fn(),
    onConfirm: vi.fn(),
    ...overrides,
  };
  await act(async () => {
    root.render(<GitManagerResetDialog {...props} />);
  });
  return props;
}

function findDialogButton(label: string): HTMLButtonElement {
  const button = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find(
    (btn) => btn.textContent?.trim() === label,
  );
  if (!button) throw new Error(`Missing dialog button: ${label}`);
  return button;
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
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
});

describe("GitManagerReflogView", () => {
  it("renders short SHA, kind pill, message, selector, Branch here, Reset here, and passes typography checks", async () => {
    const props = await renderReflog();

    expect(container.textContent).toContain("aaaaaaa");
    expect(container.textContent).toContain("commit");
    expect(container.textContent).toContain("commit: add reflog view");
    expect(container.textContent).toContain("HEAD@{0}");
    expect(container.textContent).toContain("checkout");
    expect(container.textContent).toContain("reset");
    expect(container.textContent).toContain("Rewinds pushed");
    expect(textSizesBelowTextXs(container.innerHTML)).toEqual([]);

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Branch from HEAD@{1}"]')
        ?.click();
    });
    expect(props.onBranchHere).toHaveBeenCalledWith(LOCAL_SHA);

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Reset to HEAD@{2}"]')?.click();
    });
    expect(props.onResetHere).toHaveBeenCalledWith(
      expect.objectContaining<Partial<GitManagerReflogEntry>>({
        sha: PUSHED_SHA,
        selector: "HEAD@{2}",
        rewindsPushed: true,
      }),
      HEAD_SHA,
    );
  });

  it("renders unborn and older-server states cleanly", async () => {
    await renderReflog({ snapshot: { headSha: null, entries: [] } });
    expect(container.textContent).toContain("No commits yet");

    await renderReflog({
      snapshot: null,
      reflogDisabledReason: "Requires a newer BiBCode server",
    });
    expect(container.textContent).toContain("Requires a newer BiBCode server");
  });
});

describe("GitManagerResetDialog confirmation-bound guards", () => {
  it("requires explicit dirty and pushed confirmations before confirming reset, and shows caution when upstream is unknown", async () => {
    const props = await renderResetDialog({
      isDirty: true,
      rewindsPushed: true,
    });

    expect(textSizesBelowTextXs(document.body.innerHTML)).toEqual([]);
    expect(document.body.textContent).toContain("Uncommitted changes in working tree");
    expect(document.body.textContent).toContain("Rewinds already-pushed history");

    const mixedBtn = findDialogButton("Keep Changes Unstaged");
    expect(mixedBtn.disabled).toBe(true);

    const checkboxes = [
      ...document.body.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    ];
    expect(checkboxes).toHaveLength(2);
    await act(async () => checkboxes[0]!.click());
    expect(mixedBtn.disabled).toBe(true);
    await act(async () => checkboxes[1]!.click());
    expect(mixedBtn.disabled).toBe(false);

    await act(async () => mixedBtn.click());
    expect(props.onConfirm).toHaveBeenCalledWith("mixed", {
      expectedHeadSha: HEAD_SHA,
      allowDirty: true,
      allowPushed: true,
    });

    // Upstream unknown (rewindsPushed === null) displays caution and STILL sends allowPushed: false
    // so the server revalidates under the mutation lock if upstream was configured concurrently.
    const unknownProps = await renderResetDialog({
      isDirty: false,
      rewindsPushed: null,
    });
    expect(document.body.textContent).toContain("Upstream tracking status is unknown");
    const softBtn = findDialogButton("Keep All Changes");
    expect(softBtn.disabled).toBe(false);
    await act(async () => softBtn.click());
    expect(unknownProps.onConfirm).toHaveBeenCalledWith("soft", {
      expectedHeadSha: HEAD_SHA,
      allowDirty: false,
      allowPushed: false,
    });

    // Unloaded dirty/upstream state (undefined) also sends explicit false guards.
    const unloadedProps = await renderResetDialog({
      isDirty: undefined,
      rewindsPushed: undefined,
    });
    await act(async () => findDialogButton("Keep Changes Unstaged").click());
    expect(unloadedProps.onConfirm).toHaveBeenCalledWith("mixed", {
      expectedHeadSha: HEAD_SHA,
      allowDirty: false,
      allowPushed: false,
    });
  });

  it("handles head-moved, dirty-worktree-reset-blocked, and pushed-history-reset-blocked refusals", async () => {
    await renderResetDialog({
      errorCode: "head-moved",
      errorMessage: "HEAD moved before reset started.",
    });
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(
      "HEAD moved before reset started.",
    );
    expect(findDialogButton("Keep All Changes").disabled).toBe(true);
    expect(findDialogButton("Discard Changes and Reset").disabled).toBe(true);

    await renderResetDialog({
      isDirty: false,
      errorCode: "dirty-worktree-reset-blocked",
      errorMessage: "Working tree has uncommitted changes.",
    });
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(
      "Working tree has uncommitted changes.",
    );
    expect(document.body.textContent).toContain("Allow reset with uncommitted changes");
    expect(findDialogButton("Keep Changes Unstaged").disabled).toBe(true);

    await renderResetDialog({
      rewindsPushed: false,
      errorCode: "pushed-history-reset-blocked",
      errorMessage: "Rewinds pushed history.",
    });
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(
      "Rewinds pushed history.",
    );
    expect(document.body.textContent).toContain("Confirm rewinding pushed history");
    expect(findDialogButton("Keep Changes Unstaged").disabled).toBe(true);
  });

  it("clears dirty and pushed consent when cancelled and reopened on the exact same target and HEAD", async () => {
    const onClose = vi.fn();
    await renderResetDialog({
      sha: PUSHED_SHA,
      expectedHeadSha: HEAD_SHA,
      scopeKey: "environment-1:/opaque/main",
      isDirty: true,
      rewindsPushed: true,
      onClose,
    });

    const initialCheckboxes = [
      ...document.body.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    ];
    expect(initialCheckboxes).toHaveLength(2);
    await act(async () => initialCheckboxes[0]!.click());
    await act(async () => initialCheckboxes[1]!.click());
    expect(initialCheckboxes[0]!.checked).toBe(true);
    expect(initialCheckboxes[1]!.checked).toBe(true);
    expect(findDialogButton("Keep Changes Unstaged").disabled).toBe(false);

    // Cancel and close the dialog (`sha: null`), then reopen on the exact same target + HEAD.
    await act(async () => findDialogButton("Cancel").click());
    expect(onClose).toHaveBeenCalledTimes(1);
    await renderResetDialog({
      sha: null,
      expectedHeadSha: null,
      scopeKey: "environment-1:/opaque/main",
      isDirty: true,
      rewindsPushed: true,
    });
    await renderResetDialog({
      sha: PUSHED_SHA,
      expectedHeadSha: HEAD_SHA,
      scopeKey: "environment-1:/opaque/main",
      isDirty: true,
      rewindsPushed: true,
    });

    const reopenedCheckboxes = [
      ...document.body.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    ];
    expect(reopenedCheckboxes).toHaveLength(2);
    expect(reopenedCheckboxes[0]!.checked).toBe(false);
    expect(reopenedCheckboxes[1]!.checked).toBe(false);
    expect(findDialogButton("Keep Changes Unstaged").disabled).toBe(true);
  });

  it("accumulates discovered dirty and pushed guards across retries and resets them on close/reopen", async () => {
    const onConfirm = vi.fn();
    const onClose = vi.fn();

    // 1. Open dialog assuming clean + unpushed checkout; initial submit sends both false.
    await renderResetDialog({
      sha: PUSHED_SHA,
      expectedHeadSha: HEAD_SHA,
      scopeKey: "environment-1:/opaque/main",
      sessionToken: 1,
      isDirty: false,
      rewindsPushed: false,
      errorCode: null,
      errorMessage: null,
      onConfirm,
      onClose,
    });
    await act(async () => findDialogButton("Keep Changes Unstaged").click());
    expect(onConfirm).toHaveBeenLastCalledWith("mixed", {
      expectedHeadSha: HEAD_SHA,
      allowDirty: false,
      allowPushed: false,
    });

    // 2. Server refuses with dirty-worktree-reset-blocked -> dirty warning appears, user confirms.
    await renderResetDialog({
      sha: PUSHED_SHA,
      expectedHeadSha: HEAD_SHA,
      scopeKey: "environment-1:/opaque/main",
      sessionToken: 1,
      isDirty: false,
      rewindsPushed: false,
      errorCode: "dirty-worktree-reset-blocked",
      errorMessage: "Working tree has uncommitted changes.",
      onConfirm,
      onClose,
    });
    expect(findDialogButton("Keep Changes Unstaged").disabled).toBe(true);
    const dirtyCheckboxes = [
      ...document.body.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    ];
    expect(dirtyCheckboxes).toHaveLength(1);
    await act(async () => dirtyCheckboxes[0]!.click());
    expect(findDialogButton("Keep Changes Unstaged").disabled).toBe(false);
    await act(async () => findDialogButton("Keep Changes Unstaged").click());
    expect(onConfirm).toHaveBeenLastCalledWith("mixed", {
      expectedHeadSha: HEAD_SHA,
      allowDirty: true,
      allowPushed: false,
    });

    // 3. Retry clears error transiently while in-flight, then server refuses with pushed-history-reset-blocked.
    await renderResetDialog({
      sha: PUSHED_SHA,
      expectedHeadSha: HEAD_SHA,
      scopeKey: "environment-1:/opaque/main",
      sessionToken: 1,
      isDirty: false,
      rewindsPushed: false,
      busy: true,
      errorCode: null,
      errorMessage: null,
      onConfirm,
      onClose,
    });
    await renderResetDialog({
      sha: PUSHED_SHA,
      expectedHeadSha: HEAD_SHA,
      scopeKey: "environment-1:/opaque/main",
      sessionToken: 1,
      isDirty: false,
      rewindsPushed: false,
      busy: false,
      errorCode: "pushed-history-reset-blocked",
      errorMessage: "Rewinds pushed history.",
      onConfirm,
      onClose,
    });

    // Both dirty AND pushed warnings remain visible; dirty consent stays checked; pushed must be checked.
    expect(document.body.textContent).toContain("Uncommitted changes in working tree");
    expect(document.body.textContent).toContain("Rewinds already-pushed history");
    const bothCheckboxes = [
      ...document.body.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    ];
    expect(bothCheckboxes).toHaveLength(2);
    expect(bothCheckboxes[0]!.checked).toBe(true);
    expect(bothCheckboxes[1]!.checked).toBe(false);
    expect(findDialogButton("Keep Changes Unstaged").disabled).toBe(true);

    // 4. Confirm pushed -> retry sends BOTH allowDirty: true and allowPushed: true.
    await act(async () => bothCheckboxes[1]!.click());
    expect(findDialogButton("Keep Changes Unstaged").disabled).toBe(false);
    await act(async () => findDialogButton("Keep Changes Unstaged").click());
    expect(onConfirm).toHaveBeenLastCalledWith("mixed", {
      expectedHeadSha: HEAD_SHA,
      allowDirty: true,
      allowPushed: true,
    });

    // 5. Closing and reopening resets both discovered guards and consent.
    await act(async () => findDialogButton("Cancel").click());
    await renderResetDialog({
      sha: null,
      expectedHeadSha: null,
      scopeKey: "environment-1:/opaque/main",
      sessionToken: 1,
      isDirty: false,
      rewindsPushed: false,
      errorCode: null,
      errorMessage: null,
      onConfirm,
      onClose,
    });
    await renderResetDialog({
      sha: PUSHED_SHA,
      expectedHeadSha: HEAD_SHA,
      scopeKey: "environment-1:/opaque/main",
      sessionToken: 2,
      isDirty: false,
      rewindsPushed: false,
      errorCode: null,
      errorMessage: null,
      onConfirm,
      onClose,
    });
    expect(document.body.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
    expect(findDialogButton("Keep Changes Unstaged").disabled).toBe(false);
  });

  it("renders the destructive reset button with AA high-contrast tokens", async () => {
    await renderResetDialog({
      isDirty: false,
      rewindsPushed: false,
    });
    const hardResetBtn = findDialogButton("Discard Changes and Reset");
    expect(hardResetBtn.className).toContain("bg-destructive-foreground");
    expect(hardResetBtn.className).toContain("text-background");
    expect(hardResetBtn.className).not.toContain("text-white");
  });
});
