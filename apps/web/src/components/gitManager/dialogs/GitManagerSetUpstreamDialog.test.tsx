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
      pushTags: false,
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

  it("preserves in-progress Publish destination edits and Link selection when defaultUpstream changes on refs refresh", async () => {
    const onLinkRemote = vi.fn().mockResolvedValue(undefined);
    const onPublishBranch = vi.fn().mockResolvedValue(undefined);
    const branch = makeBranch("feature/upstream", {
      fullName: "refs/heads/feature/upstream",
      upstream: null,
    });
    const refreshedBranch = makeBranch("feature/upstream", {
      fullName: "refs/heads/feature/upstream",
      upstream: "origin/main",
    });

    await act(async () =>
      root?.render(
        <GitManagerSetUpstreamDialog
          open
          branch={branch}
          branchSyncDisabledReason={null}
          busy={false}
          errorMessage={null}
          remoteBranches={remoteBranches}
          remotes={["origin", "fork"]}
          setUpstreamDisabledReason={null}
          onClose={vi.fn()}
          onLinkRemote={onLinkRemote}
          onPublishBranch={onPublishBranch}
        />,
      ),
    );

    // Switch to Publish and customize destination + confirm.
    await act(async () => {
      button("Publish to remote").click();
    });
    const remoteSelect = document.querySelector<HTMLSelectElement>('select[aria-label="Remote"]');
    expect(remoteSelect).not.toBeNull();
    await act(async () => {
      if (remoteSelect) {
        remoteSelect.value = "fork";
        remoteSelect.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });
    const branchInput = document.querySelector<HTMLInputElement>('input[value="feature/upstream"]');
    expect(branchInput).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
        branchInput,
        "custom/release",
      );
      branchInput?.dispatchEvent(new Event("input", { bubbles: true }));
      branchInput?.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const confirmCheckbox = document.querySelector<HTMLElement>(
      'input[type="checkbox"][data-publish-confirm="true"], [role="checkbox"][data-publish-confirm="true"]',
    );
    await act(async () => {
      (confirmCheckbox?.closest("label") ?? confirmCheckbox)?.click();
    });
    expect(button("Confirm and publish").disabled).toBe(false);

    // Simulate a live refs refresh where upstream changed externally (changing defaultUpstream).
    await act(async () =>
      root?.render(
        <GitManagerSetUpstreamDialog
          open
          branch={refreshedBranch}
          branchSyncDisabledReason={null}
          busy={false}
          errorMessage={null}
          remoteBranches={[makeBranch("origin/main")]}
          remotes={["origin", "fork"]}
          setUpstreamDisabledReason={null}
          onClose={vi.fn()}
          onLinkRemote={onLinkRemote}
          onPublishBranch={onPublishBranch}
        />,
      ),
    );

    expect(button("Publish to remote").getAttribute("aria-pressed")).toBe("true");
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="Remote"]')?.value).toBe(
      "fork",
    );
    expect(document.querySelector<HTMLInputElement>('input[value="custom/release"]')?.value).toBe(
      "custom/release",
    );
    expect(button("Confirm and publish").disabled).toBe(false);

    await act(async () => {
      button("Confirm and publish").click();
    });
    expect(onPublishBranch).toHaveBeenCalledWith({
      remote: "fork",
      localBranch: "feature/upstream",
      remoteBranch: "custom/release",
      pushTags: false,
    });

    // Reopening for another session resets back to defaults, and Link selection also survives refresh.
    await act(async () =>
      root?.render(
        <GitManagerSetUpstreamDialog
          open={false}
          branch={refreshedBranch}
          branchSyncDisabledReason={null}
          busy={false}
          errorMessage={null}
          remoteBranches={remoteBranches}
          remotes={["origin", "fork"]}
          setUpstreamDisabledReason={null}
          onClose={vi.fn()}
          onLinkRemote={onLinkRemote}
          onPublishBranch={onPublishBranch}
        />,
      ),
    );
    await act(async () =>
      root?.render(
        <GitManagerSetUpstreamDialog
          open
          branch={branch}
          branchSyncDisabledReason={null}
          busy={false}
          errorMessage={null}
          remoteBranches={[...remoteBranches, makeBranch("origin/other")]}
          remotes={["origin", "fork"]}
          setUpstreamDisabledReason={null}
          onClose={vi.fn()}
          onLinkRemote={onLinkRemote}
          onPublishBranch={onPublishBranch}
        />,
      ),
    );
    expect(button("Link existing").getAttribute("aria-pressed")).toBe("true");
    const linkSelect = document.querySelector<HTMLSelectElement>(
      'select[aria-label="Remote-tracking branch"]',
    );
    expect(linkSelect).not.toBeNull();
    await act(async () => {
      if (linkSelect) {
        linkSelect.value = "origin/other";
        linkSelect.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });
    await act(async () =>
      root?.render(
        <GitManagerSetUpstreamDialog
          open
          branch={refreshedBranch}
          branchSyncDisabledReason={null}
          busy={false}
          errorMessage={null}
          remoteBranches={[makeBranch("origin/main"), makeBranch("origin/other")]}
          remotes={["origin", "fork"]}
          setUpstreamDisabledReason={null}
          onClose={vi.fn()}
          onLinkRemote={onLinkRemote}
          onPublishBranch={onPublishBranch}
        />,
      ),
    );
    expect(
      document.querySelector<HTMLSelectElement>('select[aria-label="Remote-tracking branch"]')
        ?.value,
    ).toBe("origin/other");
  });

  it("offers Also push tags (default false) on Publish to remote, forwards pushTags: true when checked, and resets on mode change or reopen", async () => {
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
          onLinkRemote={vi.fn().mockResolvedValue(undefined)}
          onPublishBranch={onPublishBranch}
        />,
      ),
    );

    await act(async () => {
      button("Publish to remote").click();
    });

    expect(document.body.textContent).toContain("Also push tags");
    const pushTagsCheckbox = () =>
      document.querySelector<HTMLElement>(
        'input[aria-label="Also push tags"], [role="checkbox"][aria-label="Also push tags"]',
      );
    expect(pushTagsCheckbox()).not.toBeNull();
    expect(pushTagsCheckbox()?.getAttribute("aria-checked")).not.toBe("true");

    // Check Also push tags, then switch back to Link and back to Publish -> must reset to false!
    await act(async () => {
      (pushTagsCheckbox()?.closest("label") ?? pushTagsCheckbox())?.click();
    });
    expect(pushTagsCheckbox()?.getAttribute("aria-checked")).toBe("true");

    await act(async () => {
      button("Link existing remote").click();
    });
    await act(async () => {
      button("Publish to remote").click();
    });
    expect(pushTagsCheckbox()?.getAttribute("aria-checked")).not.toBe("true");

    // Check both Also push tags and Confirm network push, then submit -> forwards pushTags: true.
    await act(async () => {
      (pushTagsCheckbox()?.closest("label") ?? pushTagsCheckbox())?.click();
    });
    const confirmCheckbox = document.querySelector<HTMLElement>(
      'input[type="checkbox"][data-publish-confirm="true"], [role="checkbox"][data-publish-confirm="true"]',
    );
    await act(async () => {
      (confirmCheckbox?.closest("label") ?? confirmCheckbox)?.click();
    });
    await act(async () => {
      button("Confirm and publish").click();
    });

    expect(onPublishBranch).toHaveBeenCalledWith({
      remote: "origin",
      localBranch: "feature/upstream",
      remoteBranch: "feature/upstream",
      pushTags: true,
    });
  });
});
