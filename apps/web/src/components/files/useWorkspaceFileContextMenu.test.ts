// @vitest-environment jsdom
import { EnvironmentId, ThreadId } from "@bibcode/contracts";
import { AsyncResult } from "effect/reactivity";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { showContextMenuFallback } from "~/contextMenuFallback";
import { __resetLocalApiForTests } from "~/localApi";
import { useWorkspaceFileContextMenu } from "./useWorkspaceFileContextMenu";

const mocks = vi.hoisted(() => ({
  primaryEnvironmentId: "env-primary" as EnvironmentId,
  httpBaseUrl: "http://127.0.0.1:4100",
  createAssetUrl: vi.fn(),
  createDownloadUrl: vi.fn(),
  openPreview: vi.fn(),
  openInEditor: vi.fn(),
  toastAdd: vi.fn(),
  openFile: vi.fn(),
  revealInFiles: vi.fn(),
}));

vi.mock("~/state/environments", () => ({
  usePrimaryEnvironmentId: () => mocks.primaryEnvironmentId,
}));

vi.mock("~/state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/session")>()),
  readPreparedConnection: () => ({ httpBaseUrl: mocks.httpBaseUrl }),
}));

vi.mock("~/state/assets", () => ({
  assetEnvironment: { createUrl: "asset-create-url" },
}));

vi.mock("~/state/projects", () => ({
  projectEnvironment: { createDownloadUrl: "project-create-download-url" },
}));

vi.mock("~/state/preview", () => ({
  previewEnvironment: { open: "preview-open" },
}));

vi.mock("~/state/shell", () => ({
  shellEnvironment: { openInEditor: "shell-open-in-editor" },
}));

vi.mock("~/state/use-atom-query-runner", () => ({
  useAtomQueryRunner: (key: unknown) => {
    if (key === "asset-create-url") return mocks.createAssetUrl;
    return vi.fn();
  },
}));

vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (key: unknown) => {
    if (key === "project-create-download-url") return mocks.createDownloadUrl;
    if (key === "preview-open") return mocks.openPreview;
    if (key === "shell-open-in-editor") return mocks.openInEditor;
    return vi.fn();
  },
}));

vi.mock("~/components/ui/toast", () => ({
  toastManager: { add: (...args: unknown[]) => mocks.toastAdd(...args) },
  stackedThreadToast: (toast: unknown) => toast,
}));

vi.mock("~/rightPanelStore", () => ({
  useRightPanelStore: {
    getState: () => ({
      openFile: mocks.openFile,
      revealInFiles: mocks.revealInFiles,
    }),
  },
}));

vi.mock("~/editorPreferences", () => ({
  usePreferredEditor: () => ["vscode", vi.fn()] as const,
}));

function mountHook<T>(callback: () => T): {
  readonly current: () => T;
  readonly unmount: () => void;
} {
  const container = document.createElement("div");
  document.body.appendChild(container);
  let latest!: T;
  function Probe() {
    latest = callback();
    return null;
  }
  const root: Root = createRoot(container);
  act(() => {
    root.render(createElement(Probe));
  });
  return {
    current: () => latest,
    unmount: () => {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
}

function makeClipboardItemShim() {
  return class FakeClipboardItem {
    readonly items: Record<string, Blob | Promise<Blob>>;
    constructor(items: Record<string, Blob | Promise<Blob>>) {
      this.items = items;
    }
  };
}

describe("useWorkspaceFileContextMenu", () => {
  const remoteEnvId = EnvironmentId.make("env-remote");
  const threadRef = {
    environmentId: remoteEnvId,
    threadId: ThreadId.make("thread-1"),
  };

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await __resetLocalApiForTests();
    vi.clearAllMocks();
    document.body.innerHTML = "";
    delete (window as { desktopBridge?: unknown }).desktopBridge;
    delete (window as { nativeApi?: unknown }).nativeApi;
    mocks.primaryEnvironmentId = EnvironmentId.make("env-primary");
    mocks.httpBaseUrl = "http://127.0.0.1:4100";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("invokes DesktopBridge.writeClipboardImage for a remote JPEG in desktop mode", async () => {
    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const writeClipboardImage = vi.fn(async () => undefined);
    const showContextMenu = vi.fn(async () => "copy-image");

    (window as { desktopBridge?: unknown }).desktopBridge = {
      showContextMenu,
      writeClipboardImage,
    };

    mocks.createAssetUrl.mockResolvedValueOnce(
      AsyncResult.success({ relativeUrl: "/api/assets/remote-jpeg-token" }),
    );

    const fetchMock = vi.fn(
      async () =>
        new Response(jpegBytes, {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const hook = mountHook(() =>
      useWorkspaceFileContextMenu({
        environmentId: remoteEnvId,
        threadRef,
        workspaceRoot: "/remote/repo",
        hasWorkspace: true,
        isPrimaryEnvironment: false,
      }),
    );

    await act(async () => {
      await hook.current().showWorkspaceFileContextMenu({
        target: { fullPath: "/remote/repo/assets/photo.jpg", relativePath: "assets/photo.jpg" },
        position: { x: 20, y: 30 },
      });
    });
    hook.unmount();

    expect(showContextMenu).toHaveBeenCalledTimes(1);
    expect(mocks.createAssetUrl).toHaveBeenCalledWith({
      environmentId: remoteEnvId,
      input: {
        resource: {
          _tag: "workspace-file",
          threadId: threadRef.threadId,
          path: "assets/photo.jpg",
        },
      },
    });
    expect(fetchMock).toHaveBeenCalledWith("http://127.0.0.1:4100/api/assets/remote-jpeg-token", {
      credentials: "omit",
    });
    expect(writeClipboardImage).toHaveBeenCalledTimes(1);
    expect(writeClipboardImage).toHaveBeenCalledWith({
      dataBase64: btoa(String.fromCharCode(...jpegBytes)),
      mimeType: "image/jpeg",
    });
  });

  for (const activationMode of ["pointer-click", "keyboard-enter", "keyboard-space"] as const) {
    it(`starts ClipboardItem image/png write synchronously inside ${activationMode} on the real fallback menu before fetch or menu promise resolves`, async () => {
      const order: string[] = [];
      let resolveFetch!: (response: Response) => void;
      const pendingFetch = new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });

      const FakeClipboardItem = makeClipboardItemShim();
      vi.stubGlobal("ClipboardItem", FakeClipboardItem);

      const clipboardWrite = vi.fn(
        async (items: Array<{ items: Record<string, Promise<Blob>> }>) => {
          order.push("clipboard.write");
          const pngPromise = items[0]?.items["image/png"];
          expect(pngPromise).toBeInstanceOf(Promise);
          const pngBlob = await pngPromise;
          expect(pngBlob?.type).toBe("image/png");
        },
      );
      vi.stubGlobal("navigator", {
        ...navigator,
        clipboard: { write: clipboardWrite, writeText: vi.fn() },
      });

      const closeBitmap = vi.fn();
      vi.stubGlobal(
        "createImageBitmap",
        vi.fn(async () => ({ width: 2, height: 2, close: closeBitmap })),
      );
      const drawImage = vi.fn();
      vi.stubGlobal(
        "OffscreenCanvas",
        class FakeOffscreenCanvas {
          getContext() {
            return { drawImage };
          }
          async convertToBlob(opts: { type: string }) {
            return new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: opts.type });
          }
        },
      );

      mocks.createAssetUrl.mockResolvedValueOnce(
        AsyncResult.success({ relativeUrl: "/api/assets/remote-jpeg-token" }),
      );
      vi.stubGlobal(
        "fetch",
        vi.fn(() => pendingFetch),
      );

      const hook = mountHook(() =>
        useWorkspaceFileContextMenu({
          environmentId: remoteEnvId,
          threadRef,
          workspaceRoot: "/remote/repo",
          hasWorkspace: true,
          isPrimaryEnvironment: false,
        }),
      );

      let menuResolved = false;
      const menuPromise = hook
        .current()
        .showWorkspaceFileContextMenu({
          target: { fullPath: "/remote/repo/photo.jpeg", relativePath: "photo.jpeg" },
          position: { x: 10, y: 15 },
        })
        .then((selected) => {
          menuResolved = true;
          order.push("menu.resolved");
          return selected;
        });

      const copyImageButton = Array.from(
        document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
      ).find((button) => button.textContent?.includes("Copy image"));
      expect(copyImageButton).toBeTruthy();

      // Activate Copy image via the real fallback menu event path.
      if (activationMode === "pointer-click") {
        copyImageButton!.click();
      } else {
        copyImageButton!.focus();
        document.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: activationMode === "keyboard-enter" ? "Enter" : " ",
            bubbles: true,
            cancelable: true,
          }),
        );
      }

      // Synchronous guarantee: navigator.clipboard.write MUST have already been invoked ONCE
      // BEFORE the menu Promise microtask resolves and BEFORE fetch resolves!
      expect(clipboardWrite).toHaveBeenCalledTimes(1);
      expect(menuResolved).toBe(false);
      expect(order).toEqual(["clipboard.write"]);

      resolveFetch(
        new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        }),
      );

      await act(async () => {
        const selected = await menuPromise;
        expect(selected).toBe("copy-image");
        await Promise.resolve();
      });

      // Must NOT double-invoke clipboard.write after the Promise resolves!
      expect(clipboardWrite).toHaveBeenCalledTimes(1);
      expect(order).toEqual(["clipboard.write", "menu.resolved"]);
      expect(drawImage).toHaveBeenCalledTimes(1);
      expect(closeBitmap).toHaveBeenCalledTimes(1);
      hook.unmount();
    });
  }

  it("verifies showContextMenuFallback invokes onSelect synchronously on pointer click and Enter/Space", async () => {
    const syncCalls: string[] = [];
    const p1 = showContextMenuFallback([{ id: "copy-image", label: "Copy image" }], undefined, {
      onSelect: (id) => syncCalls.push(`click:${id}`),
    });
    const btn1 = document.querySelector<HTMLButtonElement>('[role="menuitem"]')!;
    btn1.click();
    expect(syncCalls).toEqual(["click:copy-image"]);
    await expect(p1).resolves.toBe("copy-image");

    const p2 = showContextMenuFallback([{ id: "copy-image", label: "Copy image" }], undefined, {
      onSelect: (id) => syncCalls.push(`key:${id}`),
    });
    const btn2 = document.querySelector<HTMLButtonElement>('[role="menuitem"]')!;
    btn2.focus();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(syncCalls).toEqual(["click:copy-image", "key:copy-image"]);
    await expect(p2).resolves.toBe("copy-image");
  });

  it("falls back to textarea execCommand copy when clipboard.writeText rejects after native menu closes", async () => {
    const showContextMenu = vi.fn(async () => "copy-path");
    (window as { desktopBridge?: unknown }).desktopBridge = { showContextMenu };
    vi.stubGlobal("navigator", {
      ...navigator,
      clipboard: {
        writeText: vi.fn(async () => Promise.reject(new Error("user activation expired"))),
      },
    });
    const execCommand = vi.fn(() => true);
    document.execCommand = execCommand;

    const hook = mountHook(() =>
      useWorkspaceFileContextMenu({
        environmentId: remoteEnvId,
        threadRef,
        workspaceRoot: "/remote/repo",
        hasWorkspace: true,
        isPrimaryEnvironment: false,
      }),
    );

    await act(async () => {
      await hook.current().showWorkspaceFileContextMenu({
        target: { fullPath: "/remote/repo/src/a.ts", relativePath: "src/a.ts" },
        position: { x: 10, y: 10 },
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(mocks.toastAdd).toHaveBeenCalledWith(
      expect.objectContaining({ type: "success", title: "Path copied" }),
    );
    hook.unmount();
  });

  it("converts desktop AVIF images to PNG before invoking writeClipboardImage", async () => {
    const writeClipboardImage = vi.fn(async () => undefined);
    const showContextMenu = vi.fn(async () => "copy-image");
    (window as { desktopBridge?: unknown }).desktopBridge = {
      showContextMenu,
      writeClipboardImage,
    };

    mocks.createAssetUrl.mockResolvedValueOnce(
      AsyncResult.success({ relativeUrl: "/api/assets/avif-token" }),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(new Uint8Array([0x00, 0x00, 0x00, 0x1c]), {
            status: 200,
            headers: { "content-type": "image/avif" },
          }),
      ),
    );
    const closeBitmap = vi.fn();
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({ width: 2, height: 2, close: closeBitmap })),
    );
    const pngSignature = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    vi.stubGlobal(
      "OffscreenCanvas",
      class FakeOffscreenCanvas {
        getContext() {
          return { drawImage: vi.fn() };
        }
        async convertToBlob(opts: { type: string }) {
          return new Blob([pngSignature], { type: opts.type });
        }
      },
    );

    const hook = mountHook(() =>
      useWorkspaceFileContextMenu({
        environmentId: remoteEnvId,
        threadRef,
        workspaceRoot: "/remote/repo",
        hasWorkspace: true,
        isPrimaryEnvironment: false,
      }),
    );

    await act(async () => {
      await hook.current().showWorkspaceFileContextMenu({
        target: { fullPath: "/remote/repo/pic.avif", relativePath: "pic.avif" },
        position: { x: 5, y: 5 },
      });
    });

    expect(writeClipboardImage).toHaveBeenCalledWith({
      dataBase64: btoa(String.fromCharCode(...pngSignature)),
      mimeType: "image/png",
    });
    expect(closeBitmap).toHaveBeenCalledTimes(1);
    hook.unmount();
  });
});
