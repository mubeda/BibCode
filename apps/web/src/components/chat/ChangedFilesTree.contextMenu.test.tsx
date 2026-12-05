// @vitest-environment jsdom
import { scopeThreadRef } from "@bibcode/client-runtime/environment";
import { EnvironmentId, ThreadId, TurnId, type ContextMenuEntry } from "@bibcode/contracts";
import { AsyncResult } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ChangedFilesTree } from "./ChangedFilesTree";

const mocks = vi.hoisted(() => ({
  primaryEnvironmentId: "env-primary" as EnvironmentId,
  httpBaseUrl: "http://127.0.0.1:4200",
  contextMenuShow: vi.fn(),
  createDownloadUrl: vi.fn(),
  createAssetUrl: vi.fn(),
  openFile: vi.fn(),
  revealInFiles: vi.fn(),
  toastAdd: vi.fn(),
}));

vi.mock("~/state/environments", () => ({
  usePrimaryEnvironmentId: () => mocks.primaryEnvironmentId,
}));

vi.mock("~/state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/session")>()),
  readPreparedConnection: () => ({ httpBaseUrl: mocks.httpBaseUrl }),
}));

vi.mock("~/state/assets", () => ({ assetEnvironment: { createUrl: "asset-create-url" } }));
vi.mock("~/state/projects", () => ({
  projectEnvironment: { createDownloadUrl: "project-create-download-url" },
}));
vi.mock("~/state/preview", () => ({ previewEnvironment: { open: "preview-open" } }));
vi.mock("~/state/shell", () => ({ shellEnvironment: { openInEditor: "shell-open-in-editor" } }));

vi.mock("~/state/use-atom-query-runner", () => ({
  useAtomQueryRunner: (key: unknown) =>
    key === "asset-create-url" ? mocks.createAssetUrl : vi.fn(),
}));

vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (key: unknown) =>
    key === "project-create-download-url" ? mocks.createDownloadUrl : vi.fn(),
}));

vi.mock("~/localApi", () => ({
  readLocalApi: () => ({
    contextMenu: { show: mocks.contextMenuShow },
  }),
}));

vi.mock("~/rightPanelStore", () => ({
  useRightPanelStore: {
    getState: () => ({
      openFile: mocks.openFile,
      revealInFiles: mocks.revealInFiles,
    }),
  },
}));

vi.mock("~/components/ui/toast", () => ({
  toastManager: { add: (...args: unknown[]) => mocks.toastAdd(...args) },
  stackedThreadToast: (value: unknown) => value,
}));

describe("ChangedFilesTree context menu (#464)", () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    document.body.innerHTML = "";
    delete (window as { desktopBridge?: unknown }).desktopBridge;
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("carries remote environmentId for Download, hides primary-only actions, keeps View diff + left-click, and ignores directory rows", async () => {
    const remoteEnvId = EnvironmentId.make("env-remote-ssh");
    const threadRef = scopeThreadRef(remoteEnvId, ThreadId.make("thread-remote"));
    const turnId = TurnId.make("turn-remote-1");
    const onOpenTurnDiff = vi.fn();

    mocks.createDownloadUrl.mockResolvedValueOnce(
      AsyncResult.success({
        relativeUrl: "/api/transfers/dl-remote-token",
        fileName: "photo.jpg",
      }),
    );

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <ChangedFilesTree
          turnId={turnId}
          files={[{ path: "assets/photo.jpg", kind: "added", additions: 1, deletions: 0 }]}
          allDirectoriesExpanded={true}
          resolvedTheme="dark"
          onOpenTurnDiff={onOpenTurnDiff}
          environmentId={remoteEnvId}
          threadRef={threadRef}
          workspaceRoot="/remote/repo"
        />,
      );
    });

    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>("button"));
    const dirButton = buttons.find((b) => b.textContent?.includes("assets"));
    const fileButton = buttons.find((b) => b.textContent?.includes("photo.jpg"));
    expect(dirButton).toBeTruthy();
    expect(fileButton).toBeTruthy();

    // Directory row right-click must NOT open file context menu.
    await act(async () => {
      dirButton!.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }),
      );
    });
    expect(mocks.contextMenuShow).not.toHaveBeenCalled();

    // Left-click on file row still calls onOpenTurnDiff.
    await act(async () => {
      fileButton!.click();
    });
    expect(onOpenTurnDiff).toHaveBeenCalledWith(turnId, "assets/photo.jpg");

    // Right-click on remote JPEG file row -> choose Download -> verifies exact remote environmentId.
    mocks.contextMenuShow.mockResolvedValueOnce("download");
    await act(async () => {
      fileButton!.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 12,
          clientY: 24,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mocks.contextMenuShow).toHaveBeenCalledTimes(1);
    const entries = mocks.contextMenuShow.mock.calls[0]![0] as readonly ContextMenuEntry<string>[];
    const ids = entries.flatMap((e) => ("separator" in e ? [] : [e.id]));
    expect(ids).toContain("open");
    expect(ids).toContain("view-diff");
    expect(ids).toContain("reveal-in-files");
    expect(ids).toContain("download");
    expect(ids).toContain("copy-image");
    expect(ids).not.toContain("open-external-editor");
    expect(ids).not.toContain("open-in-file-manager");

    expect(mocks.createDownloadUrl).toHaveBeenCalledWith({
      environmentId: remoteEnvId,
      input: {
        cwd: "/remote/workspace".replace("workspace", "repo"),
        relativePath: "assets/photo.jpg",
      },
    });

    // Keyboard Shift+F10 on file row opens menu and View diff calls onOpenTurnDiff.
    mocks.contextMenuShow.mockResolvedValueOnce("view-diff");
    await act(async () => {
      fileButton!.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "F10",
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      await Promise.resolve();
    });
    expect(mocks.contextMenuShow).toHaveBeenCalledTimes(2);
    expect(onOpenTurnDiff).toHaveBeenCalledTimes(2);

    await act(async () => root.unmount());
  });
});
