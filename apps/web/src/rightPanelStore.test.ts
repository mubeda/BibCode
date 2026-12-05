import { scopeThreadRef } from "@bibcode/client-runtime/environment";
import { type EnvironmentId, ThreadId } from "@bibcode/contracts";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { createJSONStorage } from "zustand/middleware";

import {
  FALLBACK_SINGLETON_ORDER,
  migratePersistedRightPanelState,
  migratePersistedRightPanelStateWithOverflow,
  RIGHT_PANEL_KINDS,
  selectActiveRightPanel,
  selectActiveRightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "./rightPanelStore";

const refA = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-A"));
const refB = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-B"));

beforeEach(() => {
  useRightPanelStore.setState({ byThreadKey: {}, filesReveal: {} });
});

describe("rightPanelStore", () => {
  it("drops the legacy singleton terminal surface during migration", () => {
    expect(
      migratePersistedRightPanelState({
        byThreadKey: {
          "env-1:thread-A": {
            activeSurfaceId: "terminal",
            surfaces: [
              { id: "browser:tab-a", kind: "preview", resourceId: "tab-a" },
              { id: "terminal", kind: "terminal" },
            ],
          },
        },
      }),
    ).toEqual({
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: false,
          activeSurfaceId: null,
          surfaces: [{ id: "browser:tab-a", kind: "preview", resourceId: "tab-a" }],
        },
      },
    });
  });

  it("upgrades saved single-session terminal surfaces to singleton split-capable surfaces", () => {
    expect(
      migratePersistedRightPanelState({
        byThreadKey: {
          "env-1:thread-A": {
            isOpen: true,
            activeSurfaceId: "terminal:term-1",
            surfaces: [{ id: "terminal:term-1", kind: "terminal", resourceId: "term-1" }],
          },
        },
      }),
    ).toEqual({
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: true,
          activeSurfaceId: "terminal",
          surfaces: [
            {
              id: "terminal",
              kind: "terminal",
              resourceId: "term-1",
              terminalIds: ["term-1"],
              activeTerminalId: "term-1",
            },
          ],
        },
      },
    });
  });

  it("upgrades saved file surfaces with neutral reveal state", () => {
    expect(
      migratePersistedRightPanelState({
        byThreadKey: {
          "env-1:thread-A": {
            isOpen: true,
            activeSurfaceId: "file:src/index.ts",
            surfaces: [{ id: "file:src/index.ts", kind: "file", relativePath: "src/index.ts" }],
          },
        },
      }),
    ).toEqual({
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: true,
          activeSurfaceId: "file:src/index.ts",
          surfaces: [
            {
              id: "file:src/index.ts",
              kind: "file",
              relativePath: "src/index.ts",
              revealLine: null,
              revealRequestId: 0,
            },
          ],
        },
      },
    });
  });

  it("shows a chat panel's diff in its host's Diff surface, across a reload", () => {
    const store = useRightPanelStore.getState();
    store.openDiff(refA, refB.threadId);
    const diff = { id: "diff", kind: "diff", threadId: refB.threadId };
    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)).toEqual(
      diff,
    );
    expect(
      migratePersistedRightPanelState({
        byThreadKey: { "env-1:thread-A": { activeSurfaceId: "diff", surfaces: [diff] } },
      }).byThreadKey["env-1:thread-A"]?.surfaces,
    ).toEqual([diff]);

    // The host's own Diff (or its own thread) shows the host's diff again.
    store.open(refA, "diff");
    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      id: "diff",
      kind: "diff",
    });
    store.openDiff(refA, refB.threadId);
    store.openDiff(refA, refA.threadId);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces,
    ).toEqual([{ id: "diff", kind: "diff" }]);
  });

  it("drops a host's Diff on a thread when that thread is removed", () => {
    const refC = scopeThreadRef("env-2" as EnvironmentId, refB.threadId);
    const store = useRightPanelStore.getState();
    store.openDiff(refA, refB.threadId);
    store.openDiff(refC, ThreadId.make("thread-C"));
    store.open(refB, "files");

    store.removeThread(refB);

    const byThreadKey = useRightPanelStore.getState().byThreadKey;
    expect(selectActiveRightPanelSurface(byThreadKey, refA)).toEqual({ id: "diff", kind: "diff" });
    expect(selectThreadRightPanelState(byThreadKey, refB).surfaces).toEqual([]);
    // Another environment's thread with the same id is a different thread.
    expect(selectActiveRightPanelSurface(byThreadKey, refC)).toEqual({
      id: "diff",
      kind: "diff",
      threadId: ThreadId.make("thread-C"),
    });
  });

  it("open sets the active panel for a thread", () => {
    useRightPanelStore.getState().open(refA, "preview");
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBe("preview");
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refB)).toBeNull();
  });

  it("opens a singleton source control surface", () => {
    useRightPanelStore.getState().open(refA, "sourceControl");
    const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(state.surfaces).toContainEqual({ id: "sourceControl", kind: "sourceControl" });
    expect(state.activeSurfaceId).toBe("sourceControl");
    expect(state.isOpen).toBe(true);
  });

  it("has no Activity surface to open or toggle", () => {
    const genericActivityCallsMustFail = () => {
      // @ts-expect-error Activity opens inline in its chat or terminal pane.
      useRightPanelStore.getState().open(refA, "activity");
      // @ts-expect-error Activity opens inline in its chat or terminal pane.
      useRightPanelStore.getState().toggle(refA, "activity");
    };
    void genericActivityCallsMustFail;
    expect(true).toBe(true);
  });

  it("opening a different kind keeps both surfaces and activates the new one", () => {
    useRightPanelStore.getState().open(refA, "plan");
    useRightPanelStore.getState().open(refA, "preview");
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBe("preview");
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces,
    ).toHaveLength(2);
  });

  it("keeps files as a singleton surface", () => {
    useRightPanelStore.getState().open(refA, "files");
    useRightPanelStore.getState().open(refA, "files");
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "files",
      surfaces: [{ id: "files", kind: "files" }],
    });
  });

  it("keeps the Files surface beside peer file surfaces", () => {
    useRightPanelStore.getState().open(refA, "files");
    useRightPanelStore.getState().openFile(refA, "src/index.ts");
    useRightPanelStore.getState().openFile(refA, "src/index.ts");
    useRightPanelStore.getState().openFile(refA, "README.md");

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "file:README.md",
      surfaces: [
        { id: "files", kind: "files" },
        {
          id: "file:src/index.ts",
          kind: "file",
          relativePath: "src/index.ts",
          revealLine: null,
          revealRequestId: 2,
        },
        {
          id: "file:README.md",
          kind: "file",
          relativePath: "README.md",
          revealLine: null,
          revealRequestId: 1,
        },
      ],
    });
  });

  it("reopening a file keeps the Files surface and only bumps the reveal request", () => {
    useRightPanelStore.getState().open(refA, "files");
    useRightPanelStore.getState().openFile(refA, "a");
    const before = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    useRightPanelStore.getState().open(refA, "files");
    useRightPanelStore.getState().openFile(refA, "a");
    const after = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(after.surfaces.map((s) => s.id)).toEqual(["files", "file:a"]);
    expect(after.activeSurfaceId).toBe("file:a");
    expect(before.surfaces).toHaveLength(2);
  });

  it("updates line reveal requests when reopening a file surface", () => {
    useRightPanelStore.getState().openFile(refA, "src/index.ts", 42);
    useRightPanelStore.getState().openFile(refA, "src/index.ts", 87);

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "file:src/index.ts",
      surfaces: [
        {
          id: "file:src/index.ts",
          kind: "file",
          relativePath: "src/index.ts",
          revealLine: 87,
          revealRequestId: 2,
        },
      ],
    });

    useRightPanelStore.getState().openFile(refA, "src/index.ts");

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "file:src/index.ts",
      surfaces: [
        {
          id: "file:src/index.ts",
          kind: "file",
          relativePath: "src/index.ts",
          revealLine: null,
          revealRequestId: 3,
        },
      ],
    });
  });

  it("removes persisted file surfaces when their workspace no longer exists", () => {
    useRightPanelStore.getState().openFile(refA, "src/index.ts");
    useRightPanelStore.getState().open(refA, "plan");
    useRightPanelStore.getState().openFile(refA, "README.md");

    useRightPanelStore.getState().reconcileFileSurfaces(refA, false);

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "plan",
      surfaces: [{ id: "plan", kind: "plan" }],
    });

    useRightPanelStore.getState().openFile(refB, "conductor.json");
    useRightPanelStore.getState().reconcileFileSurfaces(refB, false);
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refB)).toEqual({
      isOpen: false,
      activeSurfaceId: null,
      surfaces: [],
    });
  });

  it("close hides the panel without clearing its selected surface", () => {
    useRightPanelStore.getState().open(refA, "plan");
    useRightPanelStore.getState().close(refA);
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBeNull();
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: false,
      activeSurfaceId: "plan",
      surfaces: [{ id: "plan", kind: "plan" }],
    });
  });

  it("toggles empty panel visibility without creating a surface", () => {
    useRightPanelStore.getState().toggleVisibility(refA);
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: null,
      surfaces: [],
    });

    useRightPanelStore.getState().toggleVisibility(refA);
    expect(useRightPanelStore.getState().byThreadKey).toEqual({});
  });

  it("toggle hides the panel without discarding the active surface", () => {
    useRightPanelStore.getState().toggle(refA, "diff");
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBe("diff");
    useRightPanelStore.getState().toggle(refA, "diff");
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBeNull();
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: false,
      activeSurfaceId: "diff",
      surfaces: [{ id: "diff", kind: "diff" }],
    });
  });

  it("toggle to a different kind switches active", () => {
    useRightPanelStore.getState().toggle(refA, "preview");
    useRightPanelStore.getState().toggle(refA, "plan");
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBe("plan");
  });

  it("removeThread clears persisted state", () => {
    useRightPanelStore.getState().open(refA, "plan");
    useRightPanelStore.getState().removeThread(refA);
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBeNull();
  });

  it("close on never-opened thread is a no-op", () => {
    useRightPanelStore.getState().close(refA);
    expect(useRightPanelStore.getState().byThreadKey).toEqual({});
  });

  it("tracks one surface per browser session", () => {
    useRightPanelStore.getState().openBrowser(refA, "tab-a");
    useRightPanelStore.getState().openBrowser(refA, "tab-b");

    const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(state.surfaces.map((surface) => surface.id)).toEqual(["browser:tab-a", "browser:tab-b"]);
    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      id: "browser:tab-b",
      kind: "preview",
      resourceId: "tab-b",
    });
  });

  it("keeps one singleton terminal surface and adds sessions as split panes", () => {
    useRightPanelStore.getState().openTerminal(refA, "term-1");
    useRightPanelStore.getState().openTerminal(refA, "term-2");

    const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(state.surfaces).toEqual([
      {
        id: "terminal",
        kind: "terminal",
        resourceId: "term-1",
        terminalIds: ["term-1", "term-2"],
        activeTerminalId: "term-2",
      },
    ]);
    expect(state.activeSurfaceId).toBe("terminal");
  });

  it("tracks split panes and the active pane within a terminal surface", () => {
    useRightPanelStore.getState().openTerminal(refA, "term-1");
    useRightPanelStore.getState().splitTerminal(refA, "terminal", "term-2");

    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      id: "terminal",
      kind: "terminal",
      resourceId: "term-1",
      terminalIds: ["term-1", "term-2"],
      activeTerminalId: "term-2",
    });

    useRightPanelStore.getState().activateTerminal(refA, "terminal", "term-1");
    useRightPanelStore.getState().closeTerminal(refA, "terminal", "term-1");
    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      id: "terminal",
      kind: "terminal",
      resourceId: "term-2",
      terminalIds: ["term-2"],
      activeTerminalId: "term-2",
    });
  });

  it("tracks vertical layout for a terminal surface", () => {
    useRightPanelStore.getState().openTerminal(refA, "term-1");
    useRightPanelStore.getState().splitTerminal(refA, "terminal", "term-2", "vertical");

    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      id: "terminal",
      kind: "terminal",
      resourceId: "term-1",
      terminalIds: ["term-1", "term-2"],
      activeTerminalId: "term-2",
      splitDirection: "vertical",
    });
  });

  it("closing the final terminal pane removes its surface and closes the panel", () => {
    useRightPanelStore.getState().openTerminal(refA, "term-1");
    useRightPanelStore.getState().closeTerminal(refA, "terminal", "term-1");

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: false,
      activeSurfaceId: null,
      surfaces: [],
    });
  });

  it("closing the active surface activates a neighboring surface", () => {
    useRightPanelStore.getState().openBrowser(refA, "tab-a");
    useRightPanelStore.getState().openTerminal(refA, "term-1");
    useRightPanelStore.getState().closeSurface(refA, "terminal");

    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id).toBe(
      "browser:tab-a",
    );
  });

  it("closing the final surface closes the panel", () => {
    useRightPanelStore.getState().openTerminal(refA, "term-1");
    useRightPanelStore.getState().closeSurface(refA, "terminal");

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: false,
      activeSurfaceId: null,
      surfaces: [],
    });
  });

  it("closing other surfaces keeps the selected surface active", () => {
    useRightPanelStore.getState().openBrowser(refA, "tab-a");
    useRightPanelStore.getState().openFile(refA, "src/index.ts");
    useRightPanelStore.getState().openTerminal(refA, "term-1");

    useRightPanelStore.getState().closeOtherSurfaces(refA, "file:src/index.ts");

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "file:src/index.ts",
      surfaces: [
        {
          id: "file:src/index.ts",
          kind: "file",
          relativePath: "src/index.ts",
          revealLine: null,
          revealRequestId: 1,
        },
      ],
    });
  });

  it("closing surfaces to the right activates the selected surface when active was removed", () => {
    useRightPanelStore.getState().openBrowser(refA, "tab-a");
    useRightPanelStore.getState().openFile(refA, "src/index.ts");
    useRightPanelStore.getState().openTerminal(refA, "term-1");

    useRightPanelStore.getState().closeSurfacesToRight(refA, "browser:tab-a");

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "browser:tab-a",
      surfaces: [{ id: "browser:tab-a", kind: "preview", resourceId: "tab-a" }],
    });
  });

  it("closing all surfaces closes the panel", () => {
    useRightPanelStore.getState().openBrowser(refA, "tab-a");
    useRightPanelStore.getState().openFile(refA, "src/index.ts");

    useRightPanelStore.getState().closeAllSurfaces(refA);

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: false,
      activeSurfaceId: null,
      surfaces: [],
    });
  });

  it("reconciles browser surfaces without deleting other surface kinds", () => {
    useRightPanelStore.getState().openTerminal(refA, "term-1");
    useRightPanelStore.getState().openBrowser(refA, "tab-a");
    useRightPanelStore.getState().openBrowser(refA, "tab-b");
    useRightPanelStore.getState().reconcileBrowserSurfaces(refA, ["tab-b", "tab-c"]);

    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces.map(
        (surface) => surface.id,
      ),
    ).toEqual(["terminal", "browser:tab-b", "browser:tab-c"]);
  });

  it("remaps a renamed file surface, preserving its reveal state and active selection", () => {
    useRightPanelStore.getState().openFile(refA, "src/old.ts", 12);
    useRightPanelStore.getState().remapFileSurfaces(refA, "src/old.ts", "src/new.ts");
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "file:src/new.ts",
      surfaces: [
        {
          id: "file:src/new.ts",
          kind: "file",
          relativePath: "src/new.ts",
          revealLine: 12,
          revealRequestId: 1,
        },
      ],
    });
  });

  it("remaps every descendant surface when a directory is renamed", () => {
    useRightPanelStore.getState().openFile(refA, "src/a.ts");
    useRightPanelStore.getState().openFile(refA, "src/nested/b.ts");
    useRightPanelStore.getState().open(refA, "plan");
    useRightPanelStore.getState().remapFileSurfaces(refA, "src", "lib");

    const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(state.surfaces.map((surface) => surface.id)).toEqual([
      "file:lib/a.ts",
      "file:lib/nested/b.ts",
      "plan",
    ]);
    expect(state.activeSurfaceId).toBe("plan");
  });

  it("rewrites the active surface id when a renamed directory contained it", () => {
    useRightPanelStore.getState().openFile(refA, "src/nested/b.ts");
    useRightPanelStore.getState().remapFileSurfaces(refA, "src", "lib");
    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id).toBe(
      "file:lib/nested/b.ts",
    );
  });

  it("leaves sibling surfaces that merely share a name prefix untouched when renaming", () => {
    useRightPanelStore.getState().openFile(refA, "src/index.ts");
    useRightPanelStore.getState().openFile(refA, "srcfoo/x.ts");
    useRightPanelStore.getState().remapFileSurfaces(refA, "src", "lib");
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces.map(
        (surface) => surface.id,
      ),
    ).toEqual(["file:lib/index.ts", "file:srcfoo/x.ts"]);
  });

  it("remap is a no-op when no file surface matches", () => {
    useRightPanelStore.getState().open(refA, "plan");
    useRightPanelStore.getState().remapFileSurfaces(refA, "src/index.ts", "src/renamed.ts");
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "plan",
      surfaces: [{ id: "plan", kind: "plan" }],
    });
  });

  it("closes the exact file surface and falls back to a neighbor", () => {
    useRightPanelStore.getState().openBrowser(refA, "tab-a");
    useRightPanelStore.getState().openFile(refA, "src/index.ts");
    useRightPanelStore.getState().closeFileSurfacesUnder(refA, "src/index.ts");

    const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(state.surfaces.map((surface) => surface.id)).toEqual(["browser:tab-a"]);
    expect(state.activeSurfaceId).toBe("browser:tab-a");
  });

  it("closes every descendant surface when a directory is deleted", () => {
    useRightPanelStore.getState().openFile(refA, "src/a.ts");
    useRightPanelStore.getState().openFile(refA, "src/nested/b.ts");
    useRightPanelStore.getState().open(refA, "plan");
    useRightPanelStore.getState().closeFileSurfacesUnder(refA, "src");

    const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(state.surfaces.map((surface) => surface.id)).toEqual(["plan"]);
    expect(state.activeSurfaceId).toBe("plan");
  });

  it("leaves sibling surfaces sharing a prefix when deleting a directory", () => {
    useRightPanelStore.getState().openFile(refA, "src/index.ts");
    useRightPanelStore.getState().openFile(refA, "srcfoo/x.ts");
    useRightPanelStore.getState().closeFileSurfacesUnder(refA, "src");
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces.map(
        (surface) => surface.id,
      ),
    ).toEqual(["file:srcfoo/x.ts"]);
  });

  it("closes the panel when deleting removes the last surface", () => {
    useRightPanelStore.getState().openFile(refA, "src/index.ts");
    useRightPanelStore.getState().closeFileSurfacesUnder(refA, "src");
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: false,
      activeSurfaceId: null,
      surfaces: [],
    });
  });

  it("normalizes malformed and partially upgraded persisted state", () => {
    expect(migratePersistedRightPanelState(null)).toEqual({ byThreadKey: {} });
    expect(migratePersistedRightPanelState({})).toEqual({ byThreadKey: {} });
    expect(
      migratePersistedRightPanelState({
        byThreadKey: {
          invalid: null,
          files: {
            activeSurfaceId: "missing",
            surfaces: [
              {
                id: "file:a.ts",
                kind: "file",
                relativePath: "a.ts",
                revealLine: -4.8,
                revealRequestId: 3,
              },
              {
                id: "terminal:bad-id",
                kind: "terminal",
                resourceId: "other",
              },
              {
                id: "terminal:term-1",
                kind: "terminal",
                resourceId: "term-1",
                terminalIds: ["term-1", "term-1", 42],
                activeTerminalId: "missing",
              },
              {
                id: "terminal:term-2",
                kind: "terminal",
                resourceId: "term-2",
                terminalIds: [],
                activeTerminalId: "term-2",
              },
            ],
          },
        },
      }),
    ).toEqual({
      byThreadKey: {
        invalid: { isOpen: false, activeSurfaceId: null, surfaces: [] },
        files: {
          isOpen: false,
          activeSurfaceId: null,
          surfaces: [
            {
              id: "file:a.ts",
              kind: "file",
              relativePath: "a.ts",
              revealLine: 1,
              revealRequestId: 3,
            },
            {
              id: "terminal",
              kind: "terminal",
              resourceId: "term-1",
              terminalIds: ["term-1", "term-2"],
              activeTerminalId: "term-1",
            },
          ],
        },
      },
    });
  });

  it("migrates valid v8 surfaces to v12 singleton terminal surface", () => {
    const surfaces = [
      { id: "plan", kind: "plan" },
      { id: "browser:tab-a", kind: "preview", resourceId: "tab-a" },
      {
        id: "terminal:term-1",
        kind: "terminal",
        resourceId: "term-1",
        terminalIds: ["term-1"],
        activeTerminalId: "term-1",
        splitDirection: "horizontal",
      },
    ];
    expect(
      migratePersistedRightPanelState({
        byThreadKey: {
          "env-1:thread-A": {
            isOpen: true,
            activeSurfaceId: "browser:tab-a",
            surfaces,
          },
        },
      }),
    ).toEqual({
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: true,
          activeSurfaceId: "browser:tab-a",
          surfaces: [
            { id: "plan", kind: "plan" },
            { id: "browser:tab-a", kind: "preview", resourceId: "tab-a" },
            {
              id: "terminal",
              kind: "terminal",
              resourceId: "term-1",
              terminalIds: ["term-1"],
              activeTerminalId: "term-1",
              splitDirection: "horizontal",
            },
          ],
        },
      },
    });
  });

  it("drops the retired Activity surface and keeps a panel that showed it closed", () => {
    const activitySurface = {
      id: "activity",
      kind: "activity",
      scope: { _tag: "thread" },
      section: "subagents",
      selectedRecordKind: null,
      selectedRecordId: null,
    };
    expect(
      migratePersistedRightPanelState({
        byThreadKey: {
          onlyActivity: { isOpen: true, activeSurfaceId: "activity", surfaces: [activitySurface] },
          activeAmongOthers: {
            isOpen: true,
            activeSurfaceId: "activity",
            surfaces: [{ id: "diff", kind: "diff" }, activitySurface, { id: "plan", kind: "plan" }],
          },
          inactiveAmongOthers: {
            isOpen: true,
            activeSurfaceId: "plan",
            surfaces: [activitySurface, { id: "plan", kind: "plan" }],
          },
        },
      }),
    ).toEqual({
      byThreadKey: {
        onlyActivity: { isOpen: false, activeSurfaceId: null, surfaces: [] },
        activeAmongOthers: {
          isOpen: false,
          activeSurfaceId: "diff",
          surfaces: [
            { id: "diff", kind: "diff" },
            { id: "plan", kind: "plan" },
          ],
        },
        inactiveAmongOthers: {
          isOpen: true,
          activeSurfaceId: "plan",
          surfaces: [{ id: "plan", kind: "plan" }],
        },
      },
    });
  });

  it("sanitizes same-version v9 state through the real persistence hydration path", async () => {
    const oversizedId = "x".repeat(257);
    const persistedState = {
      injectedTopLevel: { mustNotHydrate: true },
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: true,
          activeSurfaceId: "activity",
          surfaces: [
            {
              id: "diff",
              kind: "activity",
              scope: { _tag: "thread" },
              section: "subagents",
              selectedRecordKind: null,
              selectedRecordId: null,
            },
            { id: "activity", kind: "diff" },
            { id: "unknown", kind: "unknown" },
            { id: "plan", kind: "plan" },
            { id: "plan", kind: "plan" },
            {
              id: "terminal:term-1",
              kind: "terminal",
              resourceId: "term-1",
              terminalIds: ["term-1", "term-2"],
              activeTerminalId: "term-2",
              splitDirection: "vertical",
            },
          ],
        },
        "env-1:thread-B": {
          isOpen: true,
          activeSurfaceId: "activity",
          surfaces: [
            {
              id: "activity",
              kind: "activity",
              scope: { _tag: "thread", threadId: "must-not-hydrate" },
              section: "backgroundTasks",
              selectedRecordKind: "actor",
              selectedRecordId: oversizedId,
            },
          ],
        },
        "env-1:thread-C": {
          isOpen: true,
          activeSurfaceId: "activity",
          surfaces: [
            {
              id: "activity",
              kind: "activity",
              scope: { _tag: "terminal", terminalId: oversizedId, injected: true },
              section: "subagents",
              selectedRecordKind: "actor",
              selectedRecordId: "actor-1",
            },
          ],
        },
        "env-1:thread-D": {
          isOpen: true,
          activeSurfaceId: "activity",
          surfaces: [
            { id: "activity", kind: "diff" },
            { id: "unknown", kind: "unknown" },
          ],
        },
      },
    };
    const originalStorage = useRightPanelStore.persist.getOptions().storage;
    expect(originalStorage).toBeDefined();
    const serializedStorage = new Map([
      ["bibcode:right-panel-state:v2", JSON.stringify({ state: persistedState, version: 9 })],
    ]);
    const hydrationStorage = createJSONStorage(() => ({
      getItem: (name: string) => serializedStorage.get(name) ?? null,
      setItem: (name: string, value: string) => {
        serializedStorage.set(name, value);
      },
      removeItem: (name: string) => {
        serializedStorage.delete(name);
      },
    }));
    expect(hydrationStorage).toBeDefined();

    try {
      useRightPanelStore.persist.setOptions({
        storage: hydrationStorage as NonNullable<typeof originalStorage>,
      });
      await useRightPanelStore.persist.rehydrate();

      const hydrated = useRightPanelStore.getState();
      expect(hydrated).not.toHaveProperty("injectedTopLevel");
      expect(typeof hydrated.open).toBe("function");
      // Every thread last showing Activity hydrates closed: Activity now
      // lives inline in each pane, and the right panel never reopens for it.
      expect(hydrated.byThreadKey).toEqual({
        "env-1:thread-A": {
          isOpen: false,
          activeSurfaceId: "plan",
          surfaces: [
            { id: "plan", kind: "plan" },
            {
              id: "terminal",
              kind: "terminal",
              resourceId: "term-1",
              terminalIds: ["term-1", "term-2"],
              activeTerminalId: "term-2",
              splitDirection: "vertical",
            },
          ],
        },
        "env-1:thread-B": { isOpen: false, activeSurfaceId: null, surfaces: [] },
        "env-1:thread-C": { isOpen: false, activeSurfaceId: null, surfaces: [] },
        "env-1:thread-D": {
          isOpen: false,
          activeSurfaceId: null,
          surfaces: [],
        },
      });

      const sanitized = migratePersistedRightPanelState(persistedState);
      expect(hydrated.byThreadKey).toEqual(sanitized.byThreadKey);
      expect(migratePersistedRightPanelState(sanitized)).toEqual(sanitized);
    } finally {
      if (originalStorage) {
        useRightPanelStore.persist.setOptions({ storage: originalStorage });
      }
    }
  });

  it("reuses preview placeholders and normalizes file reveal lines", () => {
    useRightPanelStore.getState().open(refA, "preview");
    useRightPanelStore.getState().open(refA, "preview");
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces,
    ).toHaveLength(1);

    useRightPanelStore.getState().openBrowser(refA, null);
    useRightPanelStore.getState().openBrowser(refA, "tab-a");
    useRightPanelStore.getState().openFile(refA, "src/a.ts", Number.NaN);
    expect(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA),
    ).toMatchObject({ revealLine: null });
    useRightPanelStore.getState().openFile(refA, "src/a.ts", -2.9);
    expect(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA),
    ).toMatchObject({ revealLine: 1, revealRequestId: 2 });
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces.some(
        (surface) => surface.id === "browser:new",
      ),
    ).toBe(false);
  });

  it("ignores invalid terminal operations and preserves non-active panes", () => {
    useRightPanelStore.getState().openTerminal(refA, "term-1");
    expect(
      useRightPanelStore.getState().splitTerminal(refA, "terminal", "term-2", "vertical"),
    ).toBe(true);
    expect(useRightPanelStore.getState().splitTerminal(refA, "terminal", "term-2")).toBe(false);
    expect(useRightPanelStore.getState().splitTerminal(refA, "missing", "term-3")).toBe(false);
    useRightPanelStore.getState().activateTerminal(refA, "terminal", "missing");
    useRightPanelStore.getState().closeTerminal(refA, "missing", "term-1");
    useRightPanelStore.getState().activateTerminal(refA, "terminal", "term-1");
    useRightPanelStore.getState().closeTerminal(refA, "terminal", "term-2");

    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      id: "terminal",
      kind: "terminal",
      resourceId: "term-1",
      terminalIds: ["term-1"],
      activeTerminalId: "term-1",
      splitDirection: "vertical",
    });
  });

  it("treats invalid or already-satisfied surface closing operations as no-ops", () => {
    useRightPanelStore.getState().openBrowser(refA, "tab-a");
    useRightPanelStore.getState().openFile(refA, "a.ts");
    useRightPanelStore.getState().activateSurface(refA, "missing");
    useRightPanelStore.getState().closeSurface(refA, "missing");
    useRightPanelStore.getState().closeSurface(refA, "browser:tab-a");
    useRightPanelStore.getState().closeOtherSurfaces(refA, "missing");
    useRightPanelStore.getState().closeOtherSurfaces(refA, "file:a.ts");
    useRightPanelStore.getState().closeSurfacesToRight(refA, "missing");
    useRightPanelStore.getState().closeSurfacesToRight(refA, "file:a.ts");
    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id).toBe(
      "file:a.ts",
    );
    useRightPanelStore.getState().closeAllSurfaces(refB);
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refB)).toEqual({
      isOpen: false,
      activeSurfaceId: null,
      surfaces: [],
    });
  });

  it("reconciles empty browser and workspace states with deterministic fallbacks", () => {
    useRightPanelStore.getState().open(refA, "plan");
    useRightPanelStore.getState().openBrowser(refA, "tab-a");
    useRightPanelStore.getState().reconcileBrowserSurfaces(refA, []);
    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id).toBe(
      "plan",
    );
    useRightPanelStore.getState().reconcileBrowserSurfaces(refA, ["tab-b"]);
    useRightPanelStore.getState().openFile(refA, "a.ts");
    useRightPanelStore.getState().reconcileFileSurfaces(refA, true);
    useRightPanelStore.getState().activateSurface(refA, "browser:tab-b");
    useRightPanelStore.getState().reconcileFileSurfaces(refA, false);
    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id).toBe(
      "browser:tab-b",
    );
    useRightPanelStore.getState().reconcileFileSurfaces(refB, false);
  });

  it("handles file collisions, missing deletes, and non-active directory deletes", () => {
    useRightPanelStore.getState().openFile(refA, "new/a.ts");
    useRightPanelStore.getState().openFile(refA, "old/a.ts");
    useRightPanelStore.getState().open(refA, "plan");
    useRightPanelStore.getState().remapFileSurfaces(refA, "old", "new");
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces.map(
        (surface) => surface.id,
      ),
    ).toEqual(["file:new/a.ts", "plan"]);
    useRightPanelStore.getState().closeFileSurfacesUnder(refA, "missing");
    useRightPanelStore.getState().closeFileSurfacesUnder(refA, "new");
    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id).toBe(
      "plan",
    );
  });

  it("covers visibility no-ops, preview toggles, missing removal, and selectors", () => {
    useRightPanelStore.getState().show(refA);
    useRightPanelStore.getState().show(refA);
    useRightPanelStore.getState().close(refA);
    useRightPanelStore.getState().close(refA);
    useRightPanelStore.getState().openBrowser(refA, "tab-a");
    useRightPanelStore.getState().toggle(refA, "preview");
    useRightPanelStore.getState().toggle(refA, "preview");
    useRightPanelStore.getState().removeThread(refB);

    const byThreadKey = useRightPanelStore.getState().byThreadKey;
    expect(selectThreadRightPanelState(byThreadKey, null).surfaces).toEqual([]);
    expect(selectActiveRightPanel(byThreadKey, null)).toBeNull();
    expect(selectActiveRightPanelSurface(byThreadKey, null)).toBeNull();
    const threadKey = Object.keys(byThreadKey)[0]!;
    expect(
      selectActiveRightPanel(
        {
          [threadKey]: { isOpen: true, activeSurfaceId: "missing", surfaces: [] },
        },
        refA,
      ),
    ).toBeNull();
  });

  it("covers active migration and terminal, reconciliation, and selector fallbacks", () => {
    expect(
      migratePersistedRightPanelState({
        byThreadKey: {
          saved: {
            activeSurfaceId: "terminal:term-1",
            surfaces: [
              {
                id: "terminal:term-1",
                kind: "terminal",
                resourceId: "term-1",
                terminalIds: ["term-1", "term-2"],
                activeTerminalId: "term-2",
              },
            ],
          },
        },
      }),
    ).toMatchObject({
      byThreadKey: {
        saved: {
          isOpen: true,
          activeSurfaceId: "terminal",
          surfaces: [{ id: "terminal", activeTerminalId: "term-2" }],
        },
      },
    });

    useRightPanelStore.getState().openTerminal(refA, "term-1");
    useRightPanelStore.getState().splitTerminal(refA, "terminal", "term-2");
    useRightPanelStore.getState().open(refA, "plan");
    useRightPanelStore.getState().closeTerminal(refA, "terminal", "term-2");
    useRightPanelStore.getState().closeTerminal(refA, "terminal", "term-1");
    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id).toBe(
      "plan",
    );

    useRightPanelStore.getState().openBrowser(refA, "tab-a");
    useRightPanelStore.getState().openFile(refA, "a.ts");
    useRightPanelStore.getState().activateSurface(refA, "plan");
    useRightPanelStore.getState().closeSurfacesToRight(refA, "browser:tab-a");
    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id).toBe(
      "plan",
    );

    useRightPanelStore.setState({ byThreadKey: {} });
    useRightPanelStore.getState().open(refA, "preview");
    useRightPanelStore.getState().reconcileBrowserSurfaces(refA, ["tab-b"]);
    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id).toBe(
      "browser:tab-b",
    );
    useRightPanelStore.getState().reconcileBrowserSurfaces(refA, []);
    expect(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA),
    ).toBeNull();

    const threadKey = Object.keys(useRightPanelStore.getState().byThreadKey)[0]!;
    useRightPanelStore.setState({
      byThreadKey: {
        [threadKey]: {
          isOpen: true,
          activeSurfaceId: null,
          surfaces: [
            {
              id: "file:old.ts",
              kind: "file",
              relativePath: "old.ts",
              revealLine: null,
              revealRequestId: 0,
            },
          ],
        },
      },
    });
    useRightPanelStore.getState().remapFileSurfaces(refA, "old.ts", "new.ts");
    expect(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA),
    ).toBeNull();
  });

  it("opens a singleton pull request surface and keeps its tab on reopen", () => {
    const store = useRightPanelStore.getState();
    store.open(refA, "sourceControl");
    store.openPullRequest(refA, { number: 89, provider: "gitlab" });
    store.setPullRequestTab(refA, 89, "checks");
    store.openPullRequest(refA, { number: 89, provider: "gitlab" });
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "pullRequest",
      surfaces: [
        { id: "sourceControl", kind: "sourceControl" },
        {
          id: "pullRequest",
          kind: "pullRequest",
          selection: { number: 89, provider: "gitlab", tab: "checks" },
        },
      ],
    });
  });

  it("shows a closed panel when a request opens, keeping the open tab and its section", () => {
    const store = useRightPanelStore.getState();
    store.openPullRequest(refA, { number: 89, provider: "gitlab" });
    store.setPullRequestTab(refA, 89, "files");
    store.close(refA);
    store.openPullRequest(refA, { number: 89, provider: "gitlab" });
    const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(state.isOpen).toBe(true);
    expect(state.activeSurfaceId).toBe("pullRequest");
    expect(state.surfaces).toEqual([
      {
        id: "pullRequest",
        kind: "pullRequest",
        selection: { number: 89, provider: "gitlab", tab: "files" },
      },
    ]);
  });

  it("switches the singleton pull request selection and honours an explicit tab", () => {
    const store = useRightPanelStore.getState();
    store.openPullRequest(refA, { number: 89, provider: "gitlab" });
    store.openPullRequest(refA, { number: 90, provider: "gitlab" }, "files");
    store.openPullRequest(refA, { number: 89, provider: "gitlab" }, "commits");
    const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(state.activeSurfaceId).toBe("pullRequest");
    expect(state.surfaces).toEqual([
      {
        id: "pullRequest",
        kind: "pullRequest",
        selection: { number: 89, provider: "gitlab", tab: "commits" },
      },
    ]);
  });

  it("ignores a tab change for a request that is not open", () => {
    useRightPanelStore.getState().setPullRequestTab(refA, 7, "files");
    expect(useRightPanelStore.getState().byThreadKey).toEqual({});
  });

  it("migrates valid legacy pull request surfaces to the active singleton and drops corrupted ones on load", () => {
    expect(
      migratePersistedRightPanelState({
        byThreadKey: {
          "env-1:thread-A": {
            isOpen: true,
            activeSurfaceId: "pullRequest:89",
            surfaces: [
              {
                id: "pullRequest:89",
                kind: "pullRequest",
                number: 89,
                provider: "gitlab",
                tab: "files",
              },
              {
                id: "pullRequest:5",
                kind: "pullRequest",
                number: 5,
                provider: "github",
                tab: "nope",
              },
              {
                id: "pullRequest:6",
                kind: "pullRequest",
                number: 7,
                provider: "github",
                tab: "files",
              },
              {
                id: "pullRequest:0",
                kind: "pullRequest",
                number: 0,
                provider: "github",
                tab: "files",
              },
              {
                id: "pullRequest:8",
                kind: "pullRequest",
                number: 8,
                provider: "svn",
                tab: "files",
              },
              { id: "diff", kind: "diff" },
            ],
          },
        },
      }),
    ).toEqual({
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: true,
          activeSurfaceId: "pullRequest",
          surfaces: [
            {
              id: "pullRequest",
              kind: "pullRequest",
              selection: { number: 89, provider: "gitlab", tab: "files" },
            },
            { id: "diff", kind: "diff" },
          ],
        },
      },
    });
  });

  it("opens the singleton pullRequest list surface through generic open", () => {
    useRightPanelStore.getState().open(refA, "pullRequest");
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "pullRequest",
      surfaces: [{ id: "pullRequest", kind: "pullRequest" }],
    });
  });
});

describe("rightPanelStore device surface", () => {
  async function hydrate(persisted: { state: unknown; version: number }) {
    const originalStorage = useRightPanelStore.persist.getOptions().storage;
    const serialized = new Map([["bibcode:right-panel-state:v2", JSON.stringify(persisted)]]);
    const storage = createJSONStorage(() => ({
      getItem: (name: string) => serialized.get(name) ?? null,
      setItem: (name: string, value: string) => {
        serialized.set(name, value);
      },
      removeItem: (name: string) => {
        serialized.delete(name);
      },
    }));
    try {
      useRightPanelStore.persist.setOptions({
        storage: storage as NonNullable<typeof originalStorage>,
      });
      await useRightPanelStore.persist.rehydrate();
      return { byThreadKey: useRightPanelStore.getState().byThreadKey, serialized };
    } finally {
      if (originalStorage) useRightPanelStore.persist.setOptions({ storage: originalStorage });
    }
  }

  it("migrates a v9 state to v12 singleton terminal surface", async () => {
    const byThreadKey = {
      "env-1:thread-A": {
        isOpen: true,
        activeSurfaceId: "browser:tab-a",
        surfaces: [
          { id: "plan", kind: "plan" },
          { id: "browser:tab-a", kind: "preview", resourceId: "tab-a" },
          {
            id: "terminal:term-1",
            kind: "terminal",
            resourceId: "term-1",
            terminalIds: ["term-1"],
            activeTerminalId: "term-1",
          },
        ],
      },
    };
    const { byThreadKey: hydrated } = await hydrate({ state: { byThreadKey }, version: 9 });
    expect(hydrated).toEqual({
      "env-1:thread-A": {
        isOpen: true,
        activeSurfaceId: "browser:tab-a",
        surfaces: [
          { id: "plan", kind: "plan" },
          { id: "browser:tab-a", kind: "preview", resourceId: "tab-a" },
          {
            id: "terminal",
            kind: "terminal",
            resourceId: "term-1",
            terminalIds: ["term-1"],
            activeTerminalId: "term-1",
          },
        ],
      },
    });
  });

  it("round-trips the device surface at v10", async () => {
    useRightPanelStore.getState().open(refA, "device");
    useRightPanelStore.getState().open(refA, "device");
    const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(state).toEqual({
      isOpen: true,
      activeSurfaceId: "device",
      surfaces: [{ id: "device", kind: "device" }],
    });
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBe("device");

    const persisted = { byThreadKey: useRightPanelStore.getState().byThreadKey };
    useRightPanelStore.setState({ byThreadKey: {} });
    const { byThreadKey: hydrated } = await hydrate({ state: persisted, version: 10 });
    expect(hydrated).toEqual(persisted.byThreadKey);
  });

  it("remembers each thread's picked image on its device surface (#170)", async () => {
    const store = useRightPanelStore.getState();
    store.open(refA, "device");
    store.open(refB, "device");
    store.setDeviceImage(refA, { platform: "ios", imageId: "UDID-1" });
    const surfaceOf = (ref: typeof refA) =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref).surfaces[0];
    expect(surfaceOf(refA)).toEqual({
      id: "device",
      kind: "device",
      image: { platform: "ios", imageId: "UDID-1" },
    });
    expect(surfaceOf(refB)).toEqual({ id: "device", kind: "device" });
    // The same pick again leaves the state as it was.
    const before = useRightPanelStore.getState().byThreadKey;
    store.setDeviceImage(refA, { platform: "ios", imageId: "UDID-1" });
    expect(useRightPanelStore.getState().byThreadKey).toBe(before);

    const persisted = { byThreadKey: useRightPanelStore.getState().byThreadKey };
    useRightPanelStore.setState({ byThreadKey: {} });
    const { byThreadKey: hydrated } = await hydrate({ state: persisted, version: 10 });
    expect(hydrated).toEqual(persisted.byThreadKey);
  });

  it("keeps no pick for a thread without a device surface, and drops it with the tab", () => {
    const store = useRightPanelStore.getState();
    store.setDeviceImage(refA, { platform: "android", imageId: "Pixel_8" });
    expect(useRightPanelStore.getState().byThreadKey).toEqual({});
    store.open(refA, "device");
    store.setDeviceImage(refA, { platform: "android", imageId: "Pixel_8" });
    store.closeSurface(refA, "device");
    store.open(refA, "device");
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces,
    ).toEqual([{ id: "device", kind: "device" }]);
  });

  it("keeps a well-formed picked image and drops a malformed one", () => {
    const sanitized = (image: unknown) =>
      migratePersistedRightPanelState({
        byThreadKey: {
          "env-1:thread-A": {
            isOpen: true,
            activeSurfaceId: "device",
            surfaces: [{ id: "device", kind: "device", image }],
          },
        },
      }).byThreadKey["env-1:thread-A"]!.surfaces[0];
    expect(sanitized({ platform: "android", imageId: "Pixel_8" })).toEqual({
      id: "device",
      kind: "device",
      image: { platform: "android", imageId: "Pixel_8" },
    });
    for (const image of [
      { platform: "windows", imageId: "Pixel_8" },
      { platform: "ios", imageId: "" },
      { platform: "ios" },
      { platform: "ios", imageId: "UDID-1", deviceId: "d-1" },
      "android:Pixel_8",
      null,
    ]) {
      const surface = sanitized(image);
      expect(surface).toEqual(
        // Extra fields are dropped, not the pick; anything else loses the pick only.
        typeof image === "object" && image !== null && "deviceId" in image
          ? { id: "device", kind: "device", image: { platform: "ios", imageId: "UDID-1" } }
          : { id: "device", kind: "device" },
      );
    }
  });

  it("drops unknown kinds and a device surface with the wrong id", () => {
    expect(
      migratePersistedRightPanelState({
        byThreadKey: {
          "env-1:thread-A": {
            isOpen: true,
            activeSurfaceId: "device",
            surfaces: [
              { id: "device", kind: "device" },
              { id: "device:1", kind: "device" },
              { id: "phone", kind: "phone" },
            ],
          },
        },
      }),
    ).toEqual({
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: true,
          activeSurfaceId: "device",
          surfaces: [{ id: "device", kind: "device" }],
        },
      },
    });
  });
});

describe("rightPanelStore revealInFiles", () => {
  it("reopens a closed Files tab, activates it and records the reveal", () => {
    const store = useRightPanelStore.getState();
    store.open(refA, "files");
    store.openFile(refA, "src/a.ts");
    store.closeSurface(refA, "files");
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces.map(
        (s) => s.id,
      ),
    ).toEqual(["file:src/a.ts"]);

    useRightPanelStore.getState().revealInFiles(refA, "src");

    const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(state.surfaces.map((s) => s.id)).toEqual(["file:src/a.ts", "files"]);
    expect(state.activeSurfaceId).toBe("files");
    expect(state.isOpen).toBe(true);
    expect(Object.values(useRightPanelStore.getState().filesReveal)).toEqual([
      { path: "src", requestId: 1 },
    ]);
  });

  it("numbers repeated requests and clears only the handled one", () => {
    useRightPanelStore.getState().revealInFiles(refA, "src/");
    const key = Object.keys(useRightPanelStore.getState().filesReveal)[0]!;
    const first = useRightPanelStore.getState().filesReveal[key]!.requestId;
    useRightPanelStore.getState().revealInFiles(refA, "src");
    const second = useRightPanelStore.getState().filesReveal[key]!.requestId;
    expect(useRightPanelStore.getState().filesReveal[key]?.path).toBe("src");
    expect(second).toBeGreaterThan(first);

    useRightPanelStore.getState().clearFilesReveal(refA, first);
    expect(useRightPanelStore.getState().filesReveal[key]?.requestId).toBe(second);
    useRightPanelStore.getState().clearFilesReveal(refA, second);
    expect(useRightPanelStore.getState().filesReveal).toEqual({});

    // A request after the clear gets a new ID; the mounted tree may remember the last one.
    useRightPanelStore.getState().revealInFiles(refA, "docs");
    expect(useRightPanelStore.getState().filesReveal[key]!.requestId).toBeGreaterThan(second);
  });

  it("never persists the request", () => {
    useRightPanelStore.getState().revealInFiles(refA, "src");
    const persisted = useRightPanelStore.persist
      .getOptions()
      .partialize?.(useRightPanelStore.getState());
    expect(Object.keys(persisted ?? {})).toEqual(["byThreadKey"]);
  });
});

describe("rightPanelStore v12 fixed icon bar surface model (#426)", () => {
  async function hydrate(persisted: { state: unknown; version: number }) {
    const originalStorage = useRightPanelStore.persist.getOptions().storage;
    const serialized = new Map([["bibcode:right-panel-state:v2", JSON.stringify(persisted)]]);
    const storage = createJSONStorage(() => ({
      getItem: (name: string) => serialized.get(name) ?? null,
      setItem: (name: string, value: string) => {
        serialized.set(name, value);
      },
      removeItem: (name: string) => {
        serialized.delete(name);
      },
    }));
    try {
      useRightPanelStore.persist.setOptions({
        storage: storage as NonNullable<typeof originalStorage>,
      });
      await useRightPanelStore.persist.rehydrate();
      return {
        byThreadKey: useRightPanelStore.getState().byThreadKey,
        overflow: useRightPanelStore.getState().migratedOverflowTerminalIdsByThreadKey,
      };
    } finally {
      if (originalStorage) useRightPanelStore.persist.setOptions({ storage: originalStorage });
    }
  }

  it("includes gitManager and pipelines in RIGHT_PANEL_KINDS and keeps empty threads lazy", () => {
    expect(RIGHT_PANEL_KINDS).toContain("gitManager");
    expect(RIGHT_PANEL_KINDS).toContain("pipelines");
    expect(FALLBACK_SINGLETON_ORDER).toEqual([
      "files",
      "terminal",
      "sourceControl",
      "diff",
      "gitManager",
      "pipelines",
      "pullRequest",
      "device",
    ]);

    const store = useRightPanelStore.getState();
    store.show(refA);
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: null,
      surfaces: [],
    });
  });

  it("enforces singletons for terminal, pullRequest, gitManager, pipelines, files, diff, sourceControl, and device", () => {
    const store = useRightPanelStore.getState();
    store.open(refA, "gitManager");
    store.open(refA, "gitManager");
    store.open(refA, "pipelines");
    store.open(refA, "pipelines");
    store.open(refA, "pullRequest");
    store.openPullRequest(refA, { number: 12, provider: "github" });
    store.openPullRequest(refA, { number: 89, provider: "gitlab" }, "files");
    store.openTerminal(refA, "term-1");
    store.openTerminal(refA, "term-2");
    store.openTerminal(refA, "term-3");
    store.openTerminal(refA, "term-4");
    // 5th terminal must respect MAX_TERMINALS_PER_GROUP = 4 and never create a duplicate surface.
    store.openTerminal(refA, "term-5");

    const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(state.surfaces.map((s) => s.id)).toEqual([
      "gitManager",
      "pipelines",
      "pullRequest",
      "terminal",
    ]);
    expect(state.surfaces.find((s) => s.id === "pullRequest")).toEqual({
      id: "pullRequest",
      kind: "pullRequest",
      selection: { number: 89, provider: "gitlab", tab: "files" },
    });
    expect(state.surfaces.find((s) => s.id === "terminal")).toEqual({
      id: "terminal",
      kind: "terminal",
      resourceId: "term-1",
      terminalIds: ["term-1", "term-2", "term-3", "term-4"],
      activeTerminalId: "term-4",
    });

    // Clearing PR selection returns to the embedded list view inside the same singleton surface.
    store.clearPullRequestSelection(refA);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces.find(
        (s) => s.id === "pullRequest",
      ),
    ).toEqual({
      id: "pullRequest",
      kind: "pullRequest",
    });
  });

  it("keeps multi-instance closable file and browser tabs and falls back to a singleton when closing the last dynamic tab (D6)", () => {
    const store = useRightPanelStore.getState();
    store.openBrowser(refA, "tab-a");
    store.openBrowser(refA, "tab-b");
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces.map(
        (s) => s.id,
      ),
    ).toEqual(["browser:tab-a", "browser:tab-b"]);

    // Closing active browser tab activates the remaining browser tab.
    store.closeSurface(refA, "browser:tab-b");
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "browser:tab-a",
      surfaces: [{ id: "browser:tab-a", kind: "preview", resourceId: "tab-a" }],
    });

    // Closing the last browser tab falls back to the first available singleton (files by default)
    // instead of leaving a blank activeSurfaceId: null.
    store.closeSurface(refA, "browser:tab-a");
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "files",
      surfaces: [{ id: "files", kind: "files" }],
    });

    // Respects caller-supplied availability order when files is unavailable.
    store.closeAllSurfaces(refA);
    store.openFile(refA, "src/app.ts");
    store.closeSurface(refA, "file:src/app.ts", {
      availableSingletons: new Set(["sourceControl", "diff"]),
    });
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "sourceControl",
      surfaces: [{ id: "sourceControl", kind: "sourceControl" }],
    });

    // When another surface was previously active, closing the dynamic tab returns to that surface.
    store.open(refA, "pipelines");
    store.openFile(refA, "src/index.ts");
    store.closeSurface(refA, "file:src/index.ts");
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).activeSurfaceId,
    ).toBe("pipelines");
  });

  it("migrates legacy v11 state idempotently across double hydration, preserving active non-first terminal/PR and surfacing overflow terminal IDs", async () => {
    const legacyV11 = {
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: true,
          activeSurfaceId: "terminal:term-4",
          surfaces: [
            {
              id: "terminal:term-1",
              kind: "terminal",
              resourceId: "term-1",
              terminalIds: ["term-1", "term-2", "term-3"],
              activeTerminalId: "term-1",
            },
            {
              id: "terminal:term-4",
              kind: "terminal",
              resourceId: "term-4",
              terminalIds: ["term-4", "term-5"],
              activeTerminalId: "term-5",
              splitDirection: "vertical",
            },
          ],
        },
        "env-1:thread-B": {
          isOpen: true,
          activeSurfaceId: "pullRequest:89",
          surfaces: [
            {
              id: "pullRequest:12",
              kind: "pullRequest",
              number: 12,
              provider: "github",
              tab: "conversation",
            },
            {
              id: "pullRequest:89",
              kind: "pullRequest",
              number: 89,
              provider: "gitlab",
              tab: "files",
            },
          ],
        },
      },
    };

    const firstPass = migratePersistedRightPanelStateWithOverflow(legacyV11);
    expect(firstPass.byThreadKey["env-1:thread-A"]).toEqual({
      isOpen: true,
      activeSurfaceId: "terminal",
      surfaces: [
        {
          id: "terminal",
          kind: "terminal",
          resourceId: "term-1",
          terminalIds: ["term-1", "term-2", "term-3", "term-5"],
          activeTerminalId: "term-5",
          splitDirection: "vertical",
        },
      ],
    });
    expect(firstPass.overflowTerminalIdsByThreadKey["env-1:thread-A"]).toEqual(["term-4"]);
    expect(firstPass.byThreadKey["env-1:thread-B"]).toEqual({
      isOpen: true,
      activeSurfaceId: "pullRequest",
      surfaces: [
        {
          id: "pullRequest",
          kind: "pullRequest",
          selection: { number: 89, provider: "gitlab", tab: "files" },
        },
      ],
    });

    // Double hydration is idempotent and yields zero overflow on the second pass.
    const secondPass = migratePersistedRightPanelStateWithOverflow(firstPass);
    expect(secondPass.byThreadKey).toEqual(firstPass.byThreadKey);
    expect(secondPass.overflowTerminalIdsByThreadKey).toEqual({});

    // Real persist hydration path also populates and consumes migrated overflow terminal IDs.
    const firstHydrated = await hydrate({ state: legacyV11, version: 11 });
    expect(firstHydrated.byThreadKey).toEqual(firstPass.byThreadKey);
    expect(firstHydrated.overflow["env-1:thread-A"]).toEqual(["term-4"]);
    expect(useRightPanelStore.getState().consumeMigratedOverflowTerminalIds(refA)).toEqual([
      "term-4",
    ]);
    expect(useRightPanelStore.getState().consumeMigratedOverflowTerminalIds(refA)).toEqual([]);

    const secondHydrated = await hydrate({
      state: { byThreadKey: firstHydrated.byThreadKey },
      version: 12,
    });
    expect(secondHydrated.byThreadKey).toEqual(firstPass.byThreadKey);
    expect(secondHydrated.overflow).toEqual({});
  });

  it("preserves overflow terminal cleanup across double hydration, renames MRU entries, reconciles browser/file removals with D6 fallback, and preserves focus on late PR deletion", async () => {
    const legacyV11 = {
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: true,
          activeSurfaceId: "terminal:term-5",
          surfaces: [
            { id: "terminal:term-1", kind: "terminal", resourceId: "term-1" },
            { id: "terminal:term-2", kind: "terminal", resourceId: "term-2" },
            { id: "terminal:term-3", kind: "terminal", resourceId: "term-3" },
            { id: "terminal:term-4", kind: "terminal", resourceId: "term-4" },
            { id: "terminal:term-5", kind: "terminal", resourceId: "term-5" },
          ],
        },
      },
    };
    const firstHydrated = await hydrate({ state: legacyV11, version: 11 });
    expect(firstHydrated.overflow["env-1:thread-A"]).toEqual(["term-4"]);
    // Re-hydrating before acknowledgment must preserve pending overflow IDs.
    const secondHydrated = await hydrate({
      state: {
        byThreadKey: firstHydrated.byThreadKey,
        migratedOverflowTerminalIdsByThreadKey: firstHydrated.overflow,
      },
      version: 12,
    });
    expect(secondHydrated.overflow["env-1:thread-A"]).toEqual(["term-4"]);
    useRightPanelStore.getState().acknowledgeMigratedOverflowTerminalIds(refA, ["term-4"]);
    expect(
      useRightPanelStore.getState().migratedOverflowTerminalIdsByThreadKey["env-1:thread-A"],
    ).toBeUndefined();

    // Renaming a background file preserves its MRU position.
    useRightPanelStore.setState({ byThreadKey: {}, recentActiveSurfaceIdsByThreadKey: {} });
    useRightPanelStore.getState().open(refA, "files");
    useRightPanelStore.getState().openFile(refA, "src/a.ts");
    useRightPanelStore.getState().openFile(refA, "src/c.ts");
    useRightPanelStore.getState().remapFileSurfaces(refA, "src/a.ts", "src/b.ts");
    useRightPanelStore.getState().closeSurface(refA, "file:src/c.ts");
    expect(useRightPanelStore.getState().byThreadKey["env-1:thread-A"]?.activeSurfaceId).toBe(
      "file:src/b.ts",
    );

    // Reconciling the last Browser session falls back to an available singleton instead of null.
    useRightPanelStore.setState({ byThreadKey: {}, recentActiveSurfaceIdsByThreadKey: {} });
    useRightPanelStore.getState().openBrowser(refA, "tab-1");
    useRightPanelStore.getState().reconcileBrowserSurfaces(refA, [], {
      availableSingletons: new Set(["files"]),
    });
    expect(useRightPanelStore.getState().byThreadKey["env-1:thread-A"]).toEqual({
      isOpen: true,
      activeSurfaceId: "files",
      surfaces: [{ id: "files", kind: "files" }],
    });

    // Late PR deletion with preserveFocus clears selection without stealing focus or reopening.
    useRightPanelStore.setState({ byThreadKey: {}, recentActiveSurfaceIdsByThreadKey: {} });
    useRightPanelStore.getState().openPullRequest(refA, {
      number: 77,
      provider: "gitlab",
      cwd: "/repo/worktree-a",
    });
    useRightPanelStore.getState().openTerminal(refA, "term-live");
    useRightPanelStore.getState().close(refA);
    useRightPanelStore.getState().clearPullRequestSelection(refA, { preserveFocus: true });
    expect(useRightPanelStore.getState().byThreadKey["env-1:thread-A"]?.isOpen).toBe(false);
    expect(useRightPanelStore.getState().byThreadKey["env-1:thread-A"]?.activeSurfaceId).toBe(
      "terminal",
    );
    expect(
      useRightPanelStore
        .getState()
        .byThreadKey["env-1:thread-A"]?.surfaces.find((s) => s.kind === "pullRequest"),
    ).toEqual({ id: "pullRequest", kind: "pullRequest" });
  });

  it("lifts pending Create MR/PR state into the Pull Request tab with sourceControl return target", async () => {
    const store = useRightPanelStore.getState();
    store.open(refA, "sourceControl");
    store.openCreatePullRequest(refA, {
      scope: { environmentId: refA.environmentId, cwd: "/repo/worktree" },
      commitInput: { commitStagedIndexAsIs: true, commitMessage: "feat: lift create" },
      submittedDraft: "feat: lift create",
      submittedCoAuthors: [{ name: "Test User", email: "user@example.test" }],
      returnTo: "sourceControl",
    });

    const state = useRightPanelStore.getState();
    expect(selectActiveRightPanel(state.byThreadKey, refA)).toBe("pullRequest");
    expect(selectThreadRightPanelState(state.byThreadKey, refA).surfaces).toContainEqual({
      id: "pullRequest",
      kind: "pullRequest",
    });
    expect(state.pendingCreatePullRequestByThreadKey["env-1:thread-A"]).toMatchObject({
      scope: { environmentId: refA.environmentId, cwd: "/repo/worktree" },
      commitInput: { commitStagedIndexAsIs: true, commitMessage: "feat: lift create" },
      submittedDraft: "feat: lift create",
      submittedCoAuthors: [{ name: "Test User", email: "user@example.test" }],
      returnTo: "sourceControl",
    });
    expect(state.pullRequestReturnSurfaceByThreadKey["env-1:thread-A"]).toBe("sourceControl");

    // Draft edits survive switching to another right-panel tab and returning.
    store.updatePendingCreatePullRequest(refA, (draft) => ({
      ...draft,
      editedTitle: "Custom MR title",
      editedBody: "Custom MR description",
      baseBranch: "main",
    }));
    store.open(refA, "diff");
    store.open(refA, "pullRequest");
    expect(
      useRightPanelStore.getState().pendingCreatePullRequestByThreadKey["env-1:thread-A"]?.draft,
    ).toMatchObject({
      editedTitle: "Custom MR title",
      editedBody: "Custom MR description",
      baseBranch: "main",
    });

    // Switching to Source Control and reopening Create for the same checkout resumes the draft.
    store.open(refA, "sourceControl");
    store.openCreatePullRequest(refA, {
      scope: { environmentId: refA.environmentId, cwd: "/repo/worktree" },
      commitInput: { commitStagedIndexAsIs: true, commitMessage: "feat: lift create" },
      submittedDraft: "feat: lift create",
      submittedCoAuthors: [{ name: "Test User", email: "user@example.test" }],
      returnTo: "sourceControl",
    });
    expect(
      useRightPanelStore.getState().pendingCreatePullRequestByThreadKey["env-1:thread-A"]?.draft,
    ).toMatchObject({
      editedTitle: "Custom MR title",
      editedBody: "Custom MR description",
      baseBranch: "main",
    });

    // Verify persistence: real layout edits write to shared storage, transient draft edits skip
    // writing (preserving another window's newer layout), and v11 migration still writes v12.
    const storageName = useRightPanelStore.persist.getOptions().name!;
    const storageVersion = useRightPanelStore.persist.getOptions().version!;
    const otherWindowPayload = JSON.stringify({
      state: {
        byThreadKey: {
          "env-1:thread-B": {
            isOpen: true,
            activeSurfaceId: "files",
            surfaces: [{ id: "files", kind: "files" }],
          },
        },
      },
      version: storageVersion,
    });
    const fakeStorage = new Map<string, string>();
    let writes = 0;
    const origWindow = (globalThis as { window?: unknown }).window;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        localStorage: {
          getItem: (k: string) => fakeStorage.get(k) ?? null,
          setItem: (k: string, v: string) => {
            writes += 1;
            fakeStorage.set(k, v);
          },
          removeItem: (k: string) => fakeStorage.delete(k),
        },
      },
    });
    try {
      // 1. A real layout edit reaches the backing storage.
      store.open(refA, "diff");
      store.open(refA, "pullRequest");
      expect(writes).toBeGreaterThanOrEqual(2);
      const writesAfterLayout = writes;

      // 2. Another window saves a newer layout; transient draft keystrokes must NOT overwrite it.
      fakeStorage.set(storageName, otherWindowPayload);
      store.updatePendingCreatePullRequest(refA, (draft) => ({
        ...draft,
        editedTitle: "Edited without touching storage",
      }));
      expect(writes).toBe(writesAfterLayout);
      expect(fakeStorage.get(storageName)).toBe(otherWindowPayload);

      // 3. Hydrating a legacy v11 payload writes the migrated v12 payload back to disk.
      fakeStorage.set(
        storageName,
        JSON.stringify({
          state: {
            byThreadKey: {
              "env-1:thread-A": {
                isOpen: true,
                activeSurfaceId: "pullRequest:12",
                surfaces: [
                  {
                    id: "pullRequest:12",
                    kind: "pullRequest",
                    number: 12,
                    provider: "github",
                    tab: "conversation",
                  },
                ],
              },
            },
          },
          version: 11,
        }),
      );
      const writesBeforeMigration = writes;
      await useRightPanelStore.persist.rehydrate();
      expect(writes).toBeGreaterThan(writesBeforeMigration);
      const persistedAfterMigration = JSON.parse(fakeStorage.get(storageName)!) as {
        version: number;
      };
      expect(persistedAfterMigration.version).toBe(storageVersion);

      // 4. If a migration write fails (e.g. QuotaExceededError), a subsequent update retries and writes v12.
      const legacyV11Payload = JSON.stringify({
        state: {
          byThreadKey: {
            "env-1:thread-A": {
              isOpen: true,
              activeSurfaceId: "pullRequest:15",
              surfaces: [
                {
                  id: "pullRequest:15",
                  kind: "pullRequest",
                  number: 15,
                  provider: "github",
                  tab: "conversation",
                },
              ],
            },
          },
        },
        version: 11,
      });
      fakeStorage.set(storageName, legacyV11Payload);
      let failNextWrite = true;
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: {
          localStorage: {
            getItem: (k: string) => fakeStorage.get(k) ?? null,
            setItem: (k: string, v: string) => {
              writes += 1;
              if (failNextWrite) {
                failNextWrite = false;
                throw new DOMException("Quota exceeded", "QuotaExceededError");
              }
              fakeStorage.set(k, v);
            },
            removeItem: (k: string) => fakeStorage.delete(k),
          },
        },
      });
      await useRightPanelStore.persist.rehydrate();
      expect(failNextWrite).toBe(false);
      expect(JSON.parse(fakeStorage.get(storageName)!).version).toBe(11);
      // Now writable again with v11 still on disk: a transient draft edit flushes the v12 migration.
      store.updatePendingCreatePullRequest(refA, (draft) => ({
        ...draft,
        editedTitle: "Triggers pending migration retry",
      }));
      expect(JSON.parse(fakeStorage.get(storageName)!).version).toBe(storageVersion);

      // 4b. If a migration write fails AND another window saves a newer v12 layout meanwhile,
      // Window A's transient draft edit must NOT overwrite Window B's newer layout on disk.
      fakeStorage.set(storageName, legacyV11Payload);
      failNextWrite = true;
      await useRightPanelStore.persist.rehydrate();
      expect(failNextWrite).toBe(false);
      expect(JSON.parse(fakeStorage.get(storageName)!).version).toBe(11);
      // Window B writes a newer v12 layout.
      fakeStorage.set(storageName, otherWindowPayload);
      const writesBeforeStaleRetry = writes;
      store.updatePendingCreatePullRequest(refA, (draft) => ({
        ...draft,
        editedTitle: "Must not clobber Window B",
      }));
      expect(writes).toBe(writesBeforeStaleRetry);
      expect(fakeStorage.get(storageName)).toBe(otherWindowPayload);

      // 5. Denied storage access (window.localStorage getter throws SecurityError) falls back to memory without throwing.
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: {
          get localStorage(): never {
            throw new DOMException("Access denied", "SecurityError");
          },
        },
      });
      expect(() => store.open(refA, "sourceControl")).not.toThrow();
      expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBe(
        "sourceControl",
      );
    } finally {
      Object.defineProperty(globalThis, "window", { configurable: true, value: origWindow });
    }

    // Stale async callbacks from an earlier attempt cannot settle or mutate a replacement draft.
    store.openCreatePullRequest(refA, {
      scope: { environmentId: refA.environmentId, cwd: "/repo/worktree" },
      returnTo: "sourceControl",
    });
    const firstAttemptId =
      useRightPanelStore.getState().pendingCreatePullRequestByThreadKey["env-1:thread-A"]
        ?.attemptId;
    expect(firstAttemptId).toBeTruthy();
    store.clearPullRequestSelection(refA);
    store.openCreatePullRequest(refA, {
      scope: { environmentId: refA.environmentId, cwd: "/repo/worktree" },
      returnTo: "sourceControl",
    });
    const secondAttemptId =
      useRightPanelStore.getState().pendingCreatePullRequestByThreadKey["env-1:thread-A"]
        ?.attemptId;
    expect(secondAttemptId).toBeTruthy();
    expect(secondAttemptId).not.toBe(firstAttemptId);
    store.updatePendingCreatePullRequest(
      refA,
      (draft) => ({
        ...draft,
        progress: {
          kind: "created",
          number: 999,
          url: "https://gitlab.example.test/mr/999",
        },
      }),
      firstAttemptId,
    );
    expect(
      useRightPanelStore.getState().pendingCreatePullRequestByThreadKey["env-1:thread-A"]?.draft
        ?.progress,
    ).toEqual({ kind: "review" });

    // Explicit clearPullRequestSelection (e.g. project PR list route) clears BOTH pending Create and returnSurface.
    store.clearPullRequestSelection(refA);
    expect(
      useRightPanelStore.getState().pendingCreatePullRequestByThreadKey["env-1:thread-A"],
    ).toBeUndefined();
    expect(
      useRightPanelStore.getState().pullRequestReturnSurfaceByThreadKey["env-1:thread-A"],
    ).toBeUndefined();

    // Opening a PR from Source Control and clearing selection with preserveReturnSurface keeps Back to Source Control.
    store.openPullRequest(
      refA,
      { number: 91, provider: "gitlab", cwd: "/repo/worktree" },
      undefined,
      { returnTo: "sourceControl" },
    );
    store.clearPullRequestSelection(refA, { preserveReturnSurface: true });
    expect(
      useRightPanelStore.getState().pullRequestReturnSurfaceByThreadKey["env-1:thread-A"],
    ).toBe("sourceControl");
    expect(store.consumePullRequestReturnSurface(refA)).toBe("sourceControl");
    expect(store.consumePullRequestReturnSurface(refA)).toBeNull();

    // A running pending create survives openPullRequest / clearPullRequestSelection until it settles.
    store.openCreatePullRequest(refA, {
      scope: { environmentId: refA.environmentId, cwd: "/repo/worktree" },
      returnTo: "sourceControl",
    });
    store.updatePendingCreatePullRequest(refA, (draft) => ({
      ...draft,
      progress: { kind: "running", phase: "pr", pushed: true },
    }));
    store.openPullRequest(refA, { number: 77, provider: "gitlab", cwd: "/repo/worktree" });
    expect(
      useRightPanelStore.getState().pendingCreatePullRequestByThreadKey["env-1:thread-A"]?.draft
        ?.progress.kind,
    ).toBe("running");
    store.clearPullRequestSelection(refA);
    expect(
      useRightPanelStore.getState().pendingCreatePullRequestByThreadKey["env-1:thread-A"]?.draft
        ?.progress.kind,
    ).toBe("running");
    store.updatePendingCreatePullRequest(refA, (draft) => ({
      ...draft,
      progress: { kind: "created", url: "https://gitlab.example.test/mr/77", number: 77 },
    }));
    store.openPullRequest(refA, { number: 77, provider: "gitlab", cwd: "/repo/worktree" });
    expect(
      useRightPanelStore.getState().pendingCreatePullRequestByThreadKey["env-1:thread-A"],
    ).toBeUndefined();

    // Clearing pending create or removing the thread drops the transient entry cleanly.
    store.openCreatePullRequest(refA, {
      scope: { environmentId: refA.environmentId, cwd: "/repo/worktree" },
      returnTo: "sourceControl",
    });
    store.clearPendingCreatePullRequest(refA);
    expect(
      useRightPanelStore.getState().pendingCreatePullRequestByThreadKey["env-1:thread-A"],
    ).toBeUndefined();

    store.openCreatePullRequest(refA, {
      scope: { environmentId: refA.environmentId, cwd: "/repo/worktree" },
      returnTo: "sourceControl",
    });
    store.removeThread(refA);
    expect(
      useRightPanelStore.getState().pendingCreatePullRequestByThreadKey["env-1:thread-A"],
    ).toBeUndefined();
    expect(
      useRightPanelStore.getState().pullRequestReturnSurfaceByThreadKey["env-1:thread-A"],
    ).toBeUndefined();
  });
});
