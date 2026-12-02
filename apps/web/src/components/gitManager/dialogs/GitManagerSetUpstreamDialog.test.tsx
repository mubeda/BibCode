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
});
