// @vitest-environment happy-dom

import type { EnvironmentId, ProjectId, ScopedProjectRef } from "@bibcode/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useGitManagerStore } from "../../../gitManagerStore";
import { textSizesBelowTextXs } from "../../../test/uiTypography";
import { GitManagerDiffToolbar, useGitManagerDiffPreferences } from "./GitManagerDiffToolbar";

const projectRef = {
  environmentId: "environment-1" as EnvironmentId,
  projectId: "project-1" as ProjectId,
} as ScopedProjectRef;

function Harness({
  openFileDisabledReason = null,
  stagingModeHint = null,
  onOpenFile,
}: {
  openFileDisabledReason?: string | null;
  stagingModeHint?: string | null;
  onOpenFile?: (() => void) | undefined;
}) {
  const { diffStyle, diffWrap, setDiffStyle, setDiffWrap } =
    useGitManagerDiffPreferences(projectRef);
  return (
    <div data-diff-style={diffStyle} data-diff-wrap={String(diffWrap)}>
      <GitManagerDiffToolbar
        diffStyle={diffStyle}
        diffWrap={diffWrap}
        openFileDisabledReason={openFileDisabledReason}
        stagingModeHint={stagingModeHint}
        onDiffStyleChange={setDiffStyle}
        onDiffWrapChange={setDiffWrap}
        onOpenFile={onOpenFile}
      />
    </div>
  );
}

let container: HTMLDivElement;
let root: Root | null;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  useGitManagerStore.setState({ byProjectKey: {}, toolbarByProjectKey: {} });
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
  const match = [...container.querySelectorAll("button")].find((candidate) =>
    candidate.textContent?.includes(text),
  );
  if (!match) throw new Error(`Missing button: ${text}`);
  return match;
}

describe("GitManagerDiffToolbar", () => {
  it("switches between Unified and Split modes, toggles Wrap, and invokes Open file", async () => {
    const onOpenFile = vi.fn();
    await act(async () => root?.render(<Harness onOpenFile={onOpenFile} />));

    const host = container.querySelector<HTMLElement>("[data-diff-style]");
    expect(host?.dataset.diffStyle).toBe("unified");
    expect(host?.dataset.diffWrap).toBe("false");
    expect(button("Unified").getAttribute("aria-pressed")).toBe("true");
    expect(button("Split").getAttribute("aria-pressed")).toBe("false");
    expect(textSizesBelowTextXs(container.innerHTML)).toEqual([]);

    await act(async () => button("Split").click());
    expect(host?.dataset.diffStyle).toBe("split");
    expect(button("Split").getAttribute("aria-pressed")).toBe("true");

    await act(async () => button("Wrap").click());
    expect(host?.dataset.diffWrap).toBe("true");
    expect(button("Wrap").getAttribute("aria-pressed")).toBe("true");

    await act(async () => button("Open file").click());
    expect(onOpenFile).toHaveBeenCalledOnce();
  });

  it("renders disabled Open file reason and Split staging hint when provided", async () => {
    await act(async () =>
      root?.render(
        <Harness
          openFileDisabledReason="No configured editor"
          stagingModeHint="Switch to Unified view to stage lines or hunks"
          onOpenFile={vi.fn()}
        />,
      ),
    );

    expect(button("Open file").disabled).toBe(true);
    expect(container.textContent).toContain("Switch to Unified view to stage lines or hunks");
  });
});
