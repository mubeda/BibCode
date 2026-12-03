// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { BASE_TOKEN_VALUES } from "../../../themes/baseTokenValues";
import { contrastRatio, mixColor } from "../../../themes/themeColor";
import { GitManagerSyncButton } from "./GitManagerSyncButton";
import { resolveSyncState } from "./syncButton.logic";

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

describe("GitManagerSyncButton", () => {
  it("keeps >= 4.5:1 contrast for the Force push label and ahead badge in both light and dark themes", async () => {
    await act(async () =>
      root?.render(
        <GitManagerSyncButton
          blockedReason={null}
          currentBranchName="main"
          disabledReason={null}
          remote="origin"
          state={{
            kind: "force-push",
            label: "Force push origin",
            ahead: 2,
            behind: 1,
            disabledReason: null,
          }}
          onOperation={vi.fn()}
        />,
      ),
    );

    const forcePushButton = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.includes("Force push"),
    );
    expect(forcePushButton).toBeDefined();
    expect(forcePushButton?.className).not.toMatch(/\btext-destructive\b/);
    expect(forcePushButton?.className).toContain("text-foreground");
    expect(forcePushButton?.className).toContain("bg-destructive/5");

    const badge = forcePushButton?.querySelector<HTMLElement>('[aria-label="2 ahead"]');
    expect(badge?.className).toContain("text-foreground");

    const icon = forcePushButton?.querySelector("svg");
    expect(icon?.getAttribute("class")).toContain("text-destructive");

    for (const [name, theme] of [
      ["light", BASE_TOKEN_VALUES.light],
      ["dark", BASE_TOKEN_VALUES.dark],
    ] as const) {
      const tintSurface = mixColor(theme.destructive!, "transparent", 5);
      expect(
        contrastRatio(theme.foreground!, tintSurface, theme.background!),
        `${name} force push label contrast`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(theme.foreground!, theme.muted!, theme.background!),
        `${name} force push badge contrast`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("keeps Fetch enabled while explicitly disabling Pull and Push on unborn branches", async () => {
    const onOperation = vi.fn();
    await act(async () =>
      root?.render(
        <GitManagerSyncButton
          blockedReason={null}
          currentBranchName={null}
          disabledReason={null}
          remote="origin"
          state={resolveSyncState({
            isOperationRunning: false,
            hasRemote: true,
            isUnborn: true,
            isDetached: false,
            aheadBehind: null,
            forcePushRecommended: false,
            remote: "origin",
          })}
          onOperation={onOperation}
        />,
      ),
    );

    const buttons = [...container.querySelectorAll<HTMLButtonElement>("button")];
    const fetchBtn = buttons.find((btn) => btn.textContent?.includes("Fetch"));
    const pullBtn = buttons.find((btn) => btn.textContent?.includes("Pull"));
    const pushBtn = buttons.find((btn) => btn.textContent?.includes("Push"));

    expect(fetchBtn?.disabled).toBe(false);
    expect(pullBtn?.disabled).toBe(true);
    expect(pullBtn?.title).toBe("Create an initial commit before pulling from origin.");
    expect(pushBtn?.disabled).toBe(true);
    expect(pushBtn?.title).toBe("Create an initial commit before pushing to origin.");

    await act(async () => {
      pullBtn?.click();
      pushBtn?.click();
    });
    expect(onOperation).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain("Also push tags");

    await act(async () => {
      fetchBtn?.click();
    });
    expect(onOperation).toHaveBeenCalledWith("fetch-unborn", { pushTags: false });
  });
});
