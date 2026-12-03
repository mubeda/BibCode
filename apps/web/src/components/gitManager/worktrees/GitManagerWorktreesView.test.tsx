// @vitest-environment happy-dom

import {
  WorktreeRemovalError,
  type EnvironmentId,
  type GitManagerWorktreeEntry,
  type ProjectId,
  type ThreadId,
  type VcsWorktreeDescriptor,
} from "@bibcode/contracts";
import * as Cause from "effect/Cause";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { textSizesBelowTextXs } from "~/test/uiTypography";

const h = vi.hoisted(() => ({
  removeUnadopted: vi.fn(),
  removalDialogProps: [] as Array<{ open: boolean; target: Record<string, unknown> | null }>,
  writeText: vi.fn(),
}));

vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: () => h.removeUnadopted,
}));

vi.mock("~/state/worktrees", () => ({
  worktreeEnvironment: {
    removeUnadopted: { label: "test:remove-unadopted" },
  },
}));

vi.mock("~/components/WorktreeRemovalDialog", () => ({
  WorktreeRemovalDialog: (props: { open: boolean; target: Record<string, unknown> | null }) => {
    h.removalDialogProps.push({ open: props.open, target: props.target });
    return props.open ? (
      <div data-testid="adopted-removal-dialog">{String(props.target?.path ?? "")}</div>
    ) : null;
  },
}));

import {
  GitManagerWorktreesView,
  type GitManagerWorktreesViewProps,
} from "./GitManagerWorktreesView";

const ENV_ID = "environment-1" as EnvironmentId;
const PROJECT_ID = "project-1" as ProjectId;
const THREAD_ID = "thread-adopted-1" as ThreadId;

let container: HTMLDivElement;
let root: Root;

function makeRefsWorktrees(): ReadonlyArray<GitManagerWorktreeEntry> {
  return [
    {
      path: "/opaque/main",
      headSha: "1111111111111111111111111111111111111111",
      branch: "main",
      isPrimary: true,
      isBare: false,
      isDetached: false,
      locked: false,
      lockReason: null,
      prunable: false,
    },
    {
      path: "/opaque/adopted",
      headSha: "2222222222222222222222222222222222222222",
      branch: "feat/adopted",
      isPrimary: false,
      isBare: false,
      isDetached: false,
      locked: false,
      lockReason: null,
      prunable: false,
    },
    {
      path: "/opaque/unadopted",
      headSha: "3333333333333333333333333333333333333333",
      branch: "topic/clean",
      isPrimary: false,
      isBare: false,
      isDetached: false,
      locked: false,
      lockReason: null,
      prunable: false,
    },
    {
      path: "/opaque/locked",
      headSha: "4444444444444444444444444444444444444444",
      branch: "topic/locked",
      isPrimary: false,
      isBare: false,
      isDetached: false,
      locked: true,
      lockReason: "pinned for release",
      prunable: false,
    },
    {
      path: "/opaque/prunable",
      headSha: "5555555555555555555555555555555555555555",
      branch: "topic/gone",
      isPrimary: false,
      isBare: false,
      isDetached: false,
      locked: false,
      lockReason: null,
      prunable: true,
    },
  ];
}

function makeCatalogWorktrees(): ReadonlyArray<VcsWorktreeDescriptor> {
  return [
    {
      worktreeKey: "wt-main" as never,
      path: "/opaque/main" as never,
      branch: "main",
      head: "1111111111111111111111111111111111111111",
      isPrimary: true,
      isBare: false,
      locked: false,
      registrationState: "registered",
      directoryState: "present",
      adoptionState: "none",
      eligibleForAdoption: false,
    },
    {
      worktreeKey: "wt-adopted" as never,
      path: "/opaque/adopted" as never,
      branch: "feat/adopted",
      head: "2222222222222222222222222222222222222222",
      isPrimary: false,
      isBare: false,
      locked: false,
      registrationState: "registered",
      directoryState: "present",
      adoptionState: "active",
      adoptedThreadId: THREAD_ID,
      eligibleForAdoption: false,
    },
    {
      worktreeKey: "wt-unadopted" as never,
      path: "/opaque/unadopted" as never,
      branch: "topic/clean",
      head: "3333333333333333333333333333333333333333",
      isPrimary: false,
      isBare: false,
      locked: false,
      registrationState: "registered",
      directoryState: "present",
      adoptionState: "none",
      eligibleForAdoption: true,
    },
  ];
}

function defaultProps(
  overrides: Partial<GitManagerWorktreesViewProps> = {},
): GitManagerWorktreesViewProps {
  return {
    environmentId: ENV_ID,
    projectId: PROJECT_ID,
    mainCheckoutCwd: "/opaque/main",
    selectedWorktreeCwd: "/opaque/main",
    refsWorktrees: makeRefsWorktrees(),
    catalogWorktrees: makeCatalogWorktrees(),
    catalogPending: false,
    catalogError: null,
    worktreeLifecycleDisabledReason: null,
    operationRunning: false,
    onViewHere: vi.fn(),
    onOpenThread: vi.fn(),
    onOpenInEditor: vi.fn(),
    openInEditorDisabledReason: null,
    onLockWorktree: vi.fn(),
    onUnlockWorktree: vi.fn(),
    onQuiescePath: vi.fn(async () => undefined),
    onWorktreeRemoved: vi.fn(),
    onRefresh: vi.fn(),
    ...overrides,
  };
}

async function renderView(overrides: Partial<GitManagerWorktreesViewProps> = {}) {
  const props = defaultProps(overrides);
  await act(async () => {
    root.render(<GitManagerWorktreesView {...props} />);
  });
  return props;
}

function findMenuItem(label: string): HTMLElement {
  const item = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
    el.textContent?.includes(label),
  );
  if (!item) throw new Error(`Missing menuitem: ${label}`);
  return item;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  h.removalDialogProps.length = 0;
  h.removeUnadopted.mockResolvedValue({
    _tag: "Success",
    value: { threadRemoved: false, gitOutcome: "removed", orphanCleanupPending: false },
  });
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: h.writeText.mockResolvedValue(undefined) },
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
});

describe("GitManagerWorktreesView", () => {
  it("joins refs and catalog worktrees, routes Open/View here/Copy path, and passes typography checks", async () => {
    const props = await renderView();

    expect(container.textContent).toContain("main");
    expect(container.textContent).toContain("feat/adopted");
    expect(container.textContent).toContain("Adopted");
    expect(container.textContent).toContain("topic/clean");
    expect(container.textContent).toContain("Unadopted");
    expect(container.textContent).toContain("Locked");
    expect(container.textContent).toContain("pinned for release");
    expect(container.textContent).toContain("Prunable");
    expect(textSizesBelowTextXs(container.innerHTML)).toEqual([]);

    // Open adopted -> thread; Open unadopted -> preferred editor.
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Open feat/adopted thread"]')
        ?.click();
    });
    expect(props.onOpenThread).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      threadId: THREAD_ID,
    });

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Open topic/clean in editor"]')
        ?.click();
    });
    expect(props.onOpenInEditor).toHaveBeenCalledWith("/opaque/unadopted");

    // View here switches scope.
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="View topic/clean here"]')
        ?.click();
    });
    expect(props.onViewHere).toHaveBeenCalledWith("/opaque/unadopted");

    // Copy path in overflow menu copies path and announces accessible confirmation.
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="More actions for topic/clean"]')
        ?.click();
    });
    await act(async () => {
      findMenuItem("Copy path").click();
    });
    expect(h.writeText).toHaveBeenCalledWith("/opaque/unadopted");
    expect(container.querySelector('[role="status"]')?.textContent).toContain("/opaque/unadopted");
  });

  it("keeps View here enabled on older servers while disabling Lock, Unlock, and unadopted Remove individually", async () => {
    const props = await renderView({
      worktreeLifecycleDisabledReason: "Requires a newer BiBCode server",
    });

    const viewHereBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="View topic/clean here"]',
    );
    expect(viewHereBtn).not.toBeNull();
    expect(viewHereBtn?.disabled).toBe(false);
    await act(async () => viewHereBtn?.click());
    expect(props.onViewHere).toHaveBeenCalledWith("/opaque/unadopted");

    // Unadopted overflow menu disables Lock and Remove with capability reason, while Copy path stays enabled.
    const cleanTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="More actions for topic/clean"]',
    );
    await act(async () => cleanTrigger?.click());
    const lockItem = findMenuItem("Lock…");
    expect(lockItem.getAttribute("aria-disabled")).toBe("true");
    expect(lockItem.textContent).toContain("Requires a newer BiBCode server");
    const removeItem = findMenuItem("Remove");
    expect(removeItem.getAttribute("aria-disabled")).toBe("true");
    expect(removeItem.textContent).toContain("Requires a newer BiBCode server");
    await act(async () => cleanTrigger?.click());

    // Adopted Remove still opens WorktreeRemovalDialog on older servers.
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="More actions for feat/adopted"]')
        ?.click();
    });
    const adoptedRemove = findMenuItem("Remove");
    expect(adoptedRemove.getAttribute("aria-disabled")).not.toBe("true");
    await act(async () => adoptedRemove.click());
    expect(
      container.querySelector('[data-testid="adopted-removal-dialog"]')?.textContent,
    ).toContain("/opaque/adopted");
  });

  it("disables main checkout Remove, quiesces signals before unadopted removal, and surfaces server refusals", async () => {
    const order: string[] = [];
    const onQuiescePath = vi.fn(async (path: string | null) => {
      order.push(`quiesce:${path ?? "clear"}`);
    });
    h.removeUnadopted.mockImplementation(async () => {
      order.push("rpc:removeUnadopted");
      return {
        _tag: "Success",
        value: { threadRemoved: false, gitOutcome: "removed", orphanCleanupPending: false },
      };
    });
    const props = await renderView({ onQuiescePath });

    // Main checkout Remove is disabled with an explanation.
    const mainTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="More actions for main"]',
    );
    await act(async () => mainTrigger?.click());
    const mainRemove = findMenuItem("Remove");
    expect(mainRemove.getAttribute("aria-disabled")).toBe("true");
    expect(mainRemove.textContent).toContain("main checkout cannot be removed");
    await act(async () => mainTrigger?.click());

    // Unadopted clean Remove quiesces panel signals before calling worktree.removeUnadopted.
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="More actions for topic/clean"]')
        ?.click();
    });
    await act(async () => findMenuItem("Remove").click());
    const confirmBtn = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === "Remove Worktree",
    );
    expect(confirmBtn).toBeDefined();
    await act(async () => confirmBtn?.click());

    expect(order).toEqual(["quiesce:/opaque/unadopted", "rpc:removeUnadopted", "quiesce:clear"]);
    expect(props.onWorktreeRemoved).toHaveBeenCalledWith("/opaque/unadopted");

    // Server dirty refusal shows actionable guidance inside the confirmation dialog.
    h.removeUnadopted.mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.fail(
        new WorktreeRemovalError({
          reason: "dirty-confirmation-required",
          message: "Uncommitted changes present",
        }),
      ),
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="More actions for topic/clean"]')
        ?.click();
    });
    await act(async () => findMenuItem("Remove").click());
    const retryConfirm = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === "Remove Worktree",
    );
    await act(async () => retryConfirm?.click());
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(
      "uncommitted or untracked changes",
    );
  });

  it("supports Lock with optional reason and Unlock actions", async () => {
    const props = await renderView();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="More actions for topic/clean"]')
        ?.click();
    });
    await act(async () => findMenuItem("Lock…").click());
    const reasonInput = document.body.querySelector<HTMLInputElement>(
      'input[placeholder="Keep checked out while testing"]',
    );
    expect(reasonInput).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(reasonInput!, "hold branch");
      reasonInput!.dispatchEvent(new Event("input", { bubbles: true }));
      reasonInput!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const lockConfirm = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === "Lock Worktree",
    );
    await act(async () => lockConfirm?.click());
    expect(props.onLockWorktree).toHaveBeenCalledWith("/opaque/unadopted", "hold branch");

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="More actions for topic/locked"]')
        ?.click();
    });
    await act(async () => findMenuItem("Unlock").click());
    expect(props.onUnlockWorktree).toHaveBeenCalledWith("/opaque/locked");
  });

  it("renders the unadopted Remove Worktree button with AA high-contrast tokens", async () => {
    await renderView();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="More actions for topic/clean"]')
        ?.click();
    });
    await act(async () => findMenuItem("Remove").click());
    const confirmBtn = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === "Remove Worktree",
    );
    expect(confirmBtn).toBeDefined();
    expect(confirmBtn!.className).toContain("bg-destructive-foreground");
    expect(confirmBtn!.className).toContain("text-background");
    expect(confirmBtn!.className).not.toContain("text-white");
  });

  it("announces failure instead of success when clipboard is missing or writeText rejects", async () => {
    await renderView();

    // 1. Missing navigator.clipboard must NOT announce "Copied worktree path".
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: undefined,
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="More actions for topic/clean"]')
        ?.click();
    });
    await act(async () => findMenuItem("Copy path").click());
    const unavailableStatus = container.querySelector('[role="status"]')?.textContent ?? "";
    expect(unavailableStatus).toContain("Could not copy worktree path");
    expect(unavailableStatus).not.toContain("Copied worktree path");

    // 2. Rejected navigator.clipboard.writeText must also announce failure, never success.
    const rejectedWrite = vi.fn().mockRejectedValue(new Error("clipboard denied"));
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: rejectedWrite },
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="More actions for topic/clean"]')
        ?.click();
    });
    await act(async () => findMenuItem("Copy path").click());
    expect(rejectedWrite).toHaveBeenCalledWith("/opaque/unadopted");
    const rejectedStatus = container.querySelector('[role="status"]')?.textContent ?? "";
    expect(rejectedStatus).toContain("Could not copy worktree path");
    expect(rejectedStatus).not.toContain("Copied worktree path");
  });
});
