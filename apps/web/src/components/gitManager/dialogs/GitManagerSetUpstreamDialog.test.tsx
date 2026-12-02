// @vitest-environment happy-dom

import type { GitManagerRefEntry } from "@bibcode/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { textSizesBelowTextXs } from "~/test/uiTypography";

import { GitManagerSetUpstreamDialog } from "./GitManagerSetUpstreamDialog";

function makeBranch(name: string, overrides: Partial<GitManagerRefEntry> = {}): GitManagerRefEntry {
  return {
    name,
    tipSha: "a".repeat(40),
    upstream: null,
    ahead: 0,
    behind: 0,
    current: false,
    isDefault: false,
    worktreePath: null,
    blocked: [],
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root | null;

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

function button(text: string): HTMLButtonElement {
  const match = [...document.querySelectorAll<HTMLButtonElement>("button")].find((candidate) =>
    candidate.textContent?.includes(text),
  );
  if (!match) throw new Error(`Missing button: ${text}`);
  return match;
}

describe("GitManagerSetUpstreamDialog", () => {
  const localBranch = makeBranch("feature/upstream");
  const remoteBranches = [makeBranch("origin/main"), makeBranch("origin/feature/upstream")];

  it("links an existing remote ref locally via onLinkRemote without publishing", async () => {
    const onLinkRemote = vi.fn().mockResolvedValue(undefined);
    const onPublishBranch = vi.fn().mockResolvedValue(undefined);

    await act(async () =>
      root?.render(
        <GitManagerSetUpstreamDialog
          open
          branch={localBranch}
          branchSyncDisabledReason={null}
          busy={false}
          errorMessage={null}
          remoteBranches={remoteBranches}
          remotes={["origin"]}
          setUpstreamDisabledReason={null}
          onClose={vi.fn()}
          onLinkRemote={onLinkRemote}
          onPublishBranch={onPublishBranch}
        />,
      ),
    );

    expect(textSizesBelowTextXs(document.body.innerHTML)).toEqual([]);
    await act(async () => {
      button("Set upstream").click();
    });
    expect(onLinkRemote).toHaveBeenCalledWith("feature/upstream", "origin/feature/upstream");
    expect(onPublishBranch).not.toHaveBeenCalled();
  });

  it("requires explicit confirmation before running network publish-branch", async () => {
    const onLinkRemote = vi.fn().mockResolvedValue(undefined);
    const onPublishBranch = vi.fn().mockResolvedValue(undefined);

    await act(async () =>
      root?.render(
        <GitManagerSetUpstreamDialog
          open
          branch={localBranch}
          branchSyncDisabledReason={null}
          busy={false}
          errorMessage={null}
          remoteBranches={remoteBranches}
          remotes={["origin"]}
          setUpstreamDisabledReason={null}
          onClose={vi.fn()}
          onLinkRemote={onLinkRemote}
          onPublishBranch={onPublishBranch}
        />,
      ),
    );

    await act(async () => {
      button("Publish to remote").click();
    });

    const publishButton = button("Confirm and publish");
    expect(publishButton.disabled).toBe(true);
    expect(onPublishBranch).not.toHaveBeenCalled();

    const confirmCheckbox = document.querySelector<HTMLElement>(
      'input[type="checkbox"][data-publish-confirm="true"], [role="checkbox"][data-publish-confirm="true"]',
    );
    expect(confirmCheckbox).not.toBeNull();
    await act(async () => {
      (confirmCheckbox?.closest("label") ?? confirmCheckbox)?.click();
    });
    expect(button("Confirm and publish").disabled).toBe(false);
    await act(async () => {
      button("Confirm and publish").click();
    });
    expect(onPublishBranch).toHaveBeenCalledWith({
      remote: "origin",
      localBranch: "feature/upstream",
      remoteBranch: "feature/upstream",
    });
    expect(onLinkRemote).not.toHaveBeenCalled();
  });

  it("disables linking when setUpstreamDisabledReason is set while keeping network publish available", async () => {
    const onLinkRemote = vi.fn().mockResolvedValue(undefined);
    const onPublishBranch = vi.fn().mockResolvedValue(undefined);

    await act(async () =>
      root?.render(
        <GitManagerSetUpstreamDialog
          open
          branch={localBranch}
          branchSyncDisabledReason={null}
          busy={false}
          errorMessage={null}
          remoteBranches={remoteBranches}
          remotes={["origin"]}
          setUpstreamDisabledReason="Requires a newer BiBCode server"
          onClose={vi.fn()}
          onLinkRemote={onLinkRemote}
          onPublishBranch={onPublishBranch}
        />,
      ),
    );

    expect(document.body.textContent).toContain("Requires a newer BiBCode server");
    expect(button("Set upstream").disabled).toBe(true);
  });

  it("resets publish confirmation whenever the remote or remote branch name changes", async () => {
    await act(async () =>
      root?.render(
        <GitManagerSetUpstreamDialog
          open
          branch={localBranch}
          branchSyncDisabledReason={null}
          busy={false}
          errorMessage={null}
          remoteBranches={remoteBranches}
          remotes={["origin", "fork"]}
          setUpstreamDisabledReason={null}
          onClose={vi.fn()}
          onLinkRemote={vi.fn().mockResolvedValue(undefined)}
          onPublishBranch={vi.fn().mockResolvedValue(undefined)}
        />,
      ),
    );

    await act(async () => {
      button("Publish to remote").click();
    });
    const checkbox = () =>
      document.querySelector<HTMLElement>(
        'input[type="checkbox"][data-publish-confirm="true"], [role="checkbox"][data-publish-confirm="true"]',
      );
    await act(async () => {
      (checkbox()?.closest("label") ?? checkbox())?.click();
    });
    expect(button("Confirm and publish").disabled).toBe(false);

    // Editing the destination branch name must invalidate confirmation.
    const branchInput = document.querySelector<HTMLInputElement>('input[value="feature/upstream"]');
    expect(branchInput).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
        branchInput,
        "review/topic",
      );
      branchInput?.dispatchEvent(new Event("input", { bubbles: true }));
      branchInput?.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(button("Confirm and publish").disabled).toBe(true);

    // Re-confirming for the edited branch enables publish, and changing remote invalidates again.
    await act(async () => {
      (checkbox()?.closest("label") ?? checkbox())?.click();
    });
    expect(button("Confirm and publish").disabled).toBe(false);
    const remoteSelect = document.querySelector<HTMLSelectElement>('select[aria-label="Remote"]');
    expect(remoteSelect).not.toBeNull();
    await act(async () => {
      if (remoteSelect) {
        remoteSelect.value = "fork";
        remoteSelect.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });
    expect(button("Confirm and publish").disabled).toBe(true);
  });

  it("enforces server block reasons and avoids low-contrast bg-primary on dialog primary actions", async () => {
    const blockedMsg = "Blocked: a merge is in progress; resolve or abort it first.";
    const blockedBranch = makeBranch("feature/upstream", {
      blocked: [
        { operation: "set-upstream", code: "merge-in-progress", message: blockedMsg },
        { operation: "publish-branch", code: "merge-in-progress", message: blockedMsg },
      ],
    });

    await act(async () =>
      root?.render(
        <GitManagerSetUpstreamDialog
          open
          branch={localBranch}
          branchSyncDisabledReason={null}
          busy={false}
          errorMessage={null}
          remoteBranches={remoteBranches}
          remotes={["origin"]}
          setUpstreamDisabledReason={null}
          onClose={vi.fn()}
          onLinkRemote={vi.fn().mockResolvedValue(undefined)}
          onPublishBranch={vi.fn().mockResolvedValue(undefined)}
        />,
      ),
    );
    expect(button("Set upstream").className).not.toContain("bg-primary");
    expect(button("Set upstream").className).toContain("bg-foreground");
    expect(button("Set upstream").className).toContain("text-background");

    await act(async () =>
      root?.render(
        <GitManagerSetUpstreamDialog
          open
          branch={blockedBranch}
          branchSyncDisabledReason={null}
          busy={false}
          errorMessage={null}
          remoteBranches={remoteBranches}
          remotes={["origin"]}
          setUpstreamDisabledReason={null}
          onClose={vi.fn()}
          onLinkRemote={vi.fn().mockResolvedValue(undefined)}
          onPublishBranch={vi.fn().mockResolvedValue(undefined)}
        />,
      ),
    );
    expect(document.body.textContent).toContain(blockedMsg);
    expect(button("Set upstream").disabled).toBe(true);

    await act(async () => {
      button("Publish to remote").click();
    });
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="Remote"]')?.disabled).toBe(
      true,
    );
    expect(button("Confirm and publish").disabled).toBe(true);
    expect(button("Confirm and publish").className).not.toContain("bg-primary");
    expect(button("Confirm and publish").className).toContain("bg-foreground");
  });

  it("keeps primary action and active tab buttons free of secondary and ghost hover overrides", async () => {
    await act(async () =>
      root?.render(
        <GitManagerSetUpstreamDialog
          open
          branch={localBranch}
          branchSyncDisabledReason={null}
          busy={false}
          errorMessage={null}
          remoteBranches={remoteBranches}
          remotes={["origin"]}
          setUpstreamDisabledReason={null}
          onClose={vi.fn()}
          onLinkRemote={vi.fn().mockResolvedValue(undefined)}
          onPublishBranch={vi.fn().mockResolvedValue(undefined)}
        />,
      ),
    );
    const linkTab = button("Link existing");
    const linkSubmit = button("Set upstream");
    for (const activeBtn of [linkTab, linkSubmit]) {
      expect(activeBtn.className).toContain("bg-foreground");
      expect(activeBtn.className).toContain("text-background");
      expect(activeBtn.className).toContain("[:hover,[data-pressed]]:bg-foreground/90");
      expect(activeBtn.className).toContain("[:hover,[data-pressed]]:text-background");
      expect(activeBtn.className).toContain("[:active,[data-pressed]]:bg-foreground/80");
      expect(activeBtn.className).not.toContain("bg-accent");
      expect(activeBtn.className).not.toContain("data-pressed:bg-accent");
      expect(activeBtn.className).not.toContain("[:hover,[data-pressed]]:bg-accent");
      expect(activeBtn.className).not.toContain("bg-secondary");
      expect(activeBtn.className).not.toContain("[:hover,[data-pressed]]:bg-secondary/90");
      expect(activeBtn.className).not.toContain("[:active,[data-pressed]]:bg-secondary/80");
    }

    await act(async () => {
      button("Publish to remote").click();
    });
    const publishTab = button("Publish to remote");
    const publishBtn = button("Publish");
    for (const activeBtn of [publishTab, publishBtn]) {
      expect(activeBtn.className).toContain("bg-foreground");
      expect(activeBtn.className).toContain("text-background");
      expect(activeBtn.className).toContain("[:hover,[data-pressed]]:bg-foreground/90");
      expect(activeBtn.className).toContain("[:active,[data-pressed]]:bg-foreground/80");
      expect(activeBtn.className).not.toContain("bg-accent");
      expect(activeBtn.className).not.toContain("bg-secondary");
    }
  });
});
