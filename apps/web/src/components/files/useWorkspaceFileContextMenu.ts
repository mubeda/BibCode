import {
  EDITORS,
  EditorId,
  type DesktopBridge,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@bibcode/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@bibcode/client-runtime/state/runtime";
import { use, useCallback } from "react";

import { resolveAssetUrl } from "~/assets/assetUrls";
import { openFileInPreview } from "~/browser/openFileInPreview";
import { RightPanelThreadContext } from "~/components/chat/rightPanelThread";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { markKeyboardContextMenuOpened } from "~/contextMenuKeyboard";
import { getLocalStorageItem } from "~/hooks/useLocalStorage";
import {
  CLIPBOARD_COPY_FAILED_DESCRIPTION,
  isClipboardTextWriteSupported,
  writeTextToClipboard,
} from "~/hooks/useCopyToClipboard";
import { readLocalApi } from "~/localApi";
import { canPreviewAnyUrlInRuntime } from "~/previewStateStore";
import { useRightPanelStore } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { assetEnvironment } from "~/state/assets";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { previewEnvironment } from "~/state/preview";
import { projectEnvironment } from "~/state/projects";
import { serverEnvironment } from "~/state/server";
import { readPreparedConnection } from "~/state/session";
import { shellEnvironment } from "~/state/shell";
import { useAtomCommand } from "~/state/use-atom-command";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";
import { isNetworkPath, splitPathAndPosition } from "~/terminal-links";
import {
  buildWorkspaceFileContextMenu,
  type WorkspaceFileContextMenuItemId,
  type WorkspaceFileContextMenuTarget,
} from "./fileContextMenu.logic";
import { entryName } from "./FileTreeContextMenu.logic";
import { downloadWithBridge, resolveTransferUrl, triggerBrowserDownload } from "./fileTransfers";

const DEFAULT_AVAILABLE_EDITORS: readonly EditorId[] = [];
const MAX_CLIENT_CLIPBOARD_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_CLIENT_CLIPBOARD_IMAGE_DIMENSION = 16_384;
const MAX_CLIENT_CLIPBOARD_IMAGE_PIXELS = 64_000_000;

export interface OpenWorkspaceFileContextMenuRequest {
  readonly target: WorkspaceFileContextMenuTarget;
  readonly position: { readonly x: number; readonly y: number };
  readonly includeViewDiff?: boolean;
  readonly onViewDiff?: () => void;
  readonly includeCopySelection?: boolean;
  readonly onCopySelection?: () => void;
  readonly onOpenExternalEditor?: () => void;
  readonly onOpenPreview?: () => void;
  readonly externalEditorLabel?: string;
}

export interface UseWorkspaceFileContextMenuOptions {
  readonly environmentId: EnvironmentId | null;
  readonly threadRef?: ScopedThreadRef | null;
  readonly workspaceRoot?: string | null;
  readonly hasWorkspace: boolean;
  readonly isPrimaryEnvironment?: boolean;
  readonly httpBaseUrl?: string | null;
  readonly availableEditors?: readonly EditorId[];
}

export function isContextMenuKeyboardShortcut(event: {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly altKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
}): boolean {
  if (event.key === "ContextMenu") {
    return true;
  }
  return event.key === "F10" && event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey;
}

export function anchorPositionForElement(element: Pick<Element, "getBoundingClientRect">): {
  x: number;
  y: number;
} {
  const rect = element.getBoundingClientRect();
  return {
    x: Math.round(rect.left + Math.min(24, rect.width / 2)),
    y: Math.round(rect.bottom),
  };
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export async function convertImageBlobToPng(blob: Blob): Promise<Blob> {
  if (blob.type.toLowerCase() === "image/png") {
    return blob;
  }
  if (typeof createImageBitmap !== "function") {
    throw new Error("This browser cannot convert non-PNG images for clipboard copy.");
  }
  const bitmap = await createImageBitmap(blob);
  try {
    if (
      bitmap.width === 0 ||
      bitmap.height === 0 ||
      bitmap.width > MAX_CLIENT_CLIPBOARD_IMAGE_DIMENSION ||
      bitmap.height > MAX_CLIENT_CLIPBOARD_IMAGE_DIMENSION ||
      bitmap.width * bitmap.height > MAX_CLIENT_CLIPBOARD_IMAGE_PIXELS
    ) {
      throw new Error("Image exceeds the maximum supported clipboard resolution.");
    }
    if (typeof OffscreenCanvas !== "undefined") {
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        throw new Error("Could not acquire 2D canvas context to convert image.");
      }
      ctx.drawImage(bitmap, 0, 0);
      return await canvas.convertToBlob({ type: "image/png" });
    }
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Could not acquire 2D canvas context to convert image.");
    }
    ctx.drawImage(bitmap, 0, 0);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((converted) => {
        if (converted) {
          resolve(converted);
        } else {
          reject(new Error("Could not encode image as PNG for clipboard copy."));
        }
      }, "image/png");
    });
  } finally {
    bitmap.close();
  }
}

export function useWorkspaceFileContextMenu(options: UseWorkspaceFileContextMenuOptions) {
  const {
    environmentId,
    threadRef = null,
    workspaceRoot = null,
    hasWorkspace,
    isPrimaryEnvironment: explicitPrimaryEnvironment,
    httpBaseUrl: explicitHttpBaseUrl,
    availableEditors = DEFAULT_AVAILABLE_EDITORS,
  } = options;

  const rightPanelHostThreadRef = use(RightPanelThreadContext);
  const panelThreadRef = rightPanelHostThreadRef ?? threadRef;
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const isPrimaryEnvironment =
    explicitPrimaryEnvironment ??
    (environmentId !== null &&
      typeof primaryEnvironmentId === "string" &&
      primaryEnvironmentId === environmentId);
  const resolveHttpBaseUrl = useCallback((): string | null => {
    if (explicitHttpBaseUrl) return explicitHttpBaseUrl;
    if (!environmentId || typeof readPreparedConnection !== "function") return null;
    return readPreparedConnection(environmentId)?.httpBaseUrl ?? null;
  }, [environmentId, explicitHttpBaseUrl]);

  const createAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, { reportFailure: false });
  const createDownloadUrl = useAtomCommand(projectEnvironment.createDownloadUrl, {
    reportFailure: false,
  });
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor, { reportFailure: false });

  const fetchWorkspaceImageBlob = useCallback(
    async (relativePath: string): Promise<Blob> => {
      const httpBaseUrl = resolveHttpBaseUrl();
      if (!environmentId || !threadRef || !httpBaseUrl) {
        throw new Error("Workspace asset service is unavailable.");
      }
      const minted = await createAssetUrl({
        environmentId,
        input: {
          resource: {
            _tag: "workspace-file",
            threadId: threadRef.threadId,
            path: relativePath,
          },
        },
      });
      if (minted._tag === "Failure") {
        const failure = squashAtomCommandFailure(minted);
        throw failure instanceof Error ? failure : new Error("Could not create image asset URL.");
      }
      const resolvedUrl = resolveAssetUrl(httpBaseUrl, minted.value.relativeUrl);
      if (resolvedUrl === null) {
        throw new Error("The environment returned an invalid asset URL.");
      }
      const response = await fetch(resolvedUrl, { credentials: "omit" });
      if (!response.ok) {
        throw new Error(`Could not load image (${response.status}).`);
      }
      const blob = await response.blob();
      if (blob.size === 0) {
        throw new Error("Image file is empty.");
      }
      if (blob.size > MAX_CLIENT_CLIPBOARD_IMAGE_BYTES) {
        throw new Error("Image exceeds the 20 MiB clipboard copy limit.");
      }
      return blob;
    },
    [createAssetUrl, environmentId, resolveHttpBaseUrl, threadRef],
  );

  const copyImageInDesktop = useCallback(
    async (
      relativePath: string,
      writeClipboardImage: NonNullable<DesktopBridge["writeClipboardImage"]>,
    ) => {
      try {
        const fetchedBlob = await fetchWorkspaceImageBlob(relativePath);
        // Rust's image crate decodes PNG/JPEG/GIF/WebP/ICO natively; convert AVIF to PNG in the
        // webview before invoking the desktop bridge so AVIF images copy reliably without pulling
        // in native C/dav1d decoders.
        const isAvif =
          fetchedBlob.type.toLowerCase() === "image/avif" || /\.avif$/i.test(relativePath);
        const blob = isAvif ? await convertImageBlobToPng(fetchedBlob) : fetchedBlob;
        if (blob.size === 0 || blob.size > MAX_CLIENT_CLIPBOARD_IMAGE_BYTES) {
          throw new Error("Image exceeds the 20 MiB clipboard copy limit.");
        }
        const rawBytes = new Uint8Array(await blob.arrayBuffer());
        await writeClipboardImage({
          dataBase64: uint8ArrayToBase64(rawBytes),
          ...(blob.type ? { mimeType: blob.type } : {}),
        });
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: "Image copied",
            description: entryName(relativePath),
          }),
        );
      } catch (error) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Unable to copy image",
            description:
              error instanceof Error ? error.message : "Could not write image to the clipboard.",
          }),
        );
      }
    },
    [fetchWorkspaceImageBlob],
  );

  const copyImageInBrowserFromGesture = useCallback(
    (relativePath: string) => {
      if (
        typeof navigator === "undefined" ||
        typeof navigator.clipboard?.write !== "function" ||
        typeof ClipboardItem === "undefined"
      ) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Unable to copy image",
            description: "Clipboard image API is unavailable in this browser.",
          }),
        );
        return;
      }

      // Start `navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlobPromise })])`
      // synchronously inside the pointer/keyboard activation gesture so WebKit/Safari never
      // expires transient user activation while awaiting network fetch or PNG conversion.
      const pngBlobPromise = fetchWorkspaceImageBlob(relativePath).then((blob) =>
        convertImageBlobToPng(blob),
      );
      let writePromise: Promise<void>;
      try {
        writePromise = navigator.clipboard.write([
          new ClipboardItem({ "image/png": pngBlobPromise }),
        ]);
      } catch (error) {
        // Attach rejection handler so an aborted fetch never triggers an unhandled rejection.
        void pngBlobPromise.catch(() => {});
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Unable to copy image",
            description:
              error instanceof Error ? error.message : "Could not write image to the clipboard.",
          }),
        );
        return;
      }

      void writePromise.then(
        () => {
          toastManager.add(
            stackedThreadToast({
              type: "success",
              title: "Image copied",
              description: entryName(relativePath),
            }),
          );
        },
        (error) => {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Unable to copy image",
              description:
                error instanceof Error
                  ? error.message
                  : "Clipboard permission was denied or expired.",
            }),
          );
        },
      );
    },
    [fetchWorkspaceImageBlob],
  );

  const downloadWorkspaceFile = useCallback(
    (relativePath: string) => {
      const name = entryName(relativePath);
      const httpBaseUrl = resolveHttpBaseUrl();
      if (!environmentId || !workspaceRoot || !httpBaseUrl) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: `Can’t download "${name}"`,
            description: "The environment is not connected to a workspace.",
          }),
        );
        return;
      }
      void (async () => {
        try {
          const outcome = await downloadWithBridge({
            bridge: typeof window === "undefined" ? undefined : window.desktopBridge,
            prepare: async () => {
              const minted = await createDownloadUrl({
                environmentId,
                input: { cwd: workspaceRoot, relativePath },
              });
              if (minted._tag === "Failure") {
                if (!isAtomCommandInterrupted(minted)) {
                  const failure = squashAtomCommandFailure(minted);
                  toastManager.add(
                    stackedThreadToast({
                      type: "error",
                      title: `Failed to prepare a download for "${name}"`,
                      description:
                        failure instanceof Error ? failure.message : "Could not prepare download.",
                    }),
                  );
                }
                return null;
              }
              const url = resolveTransferUrl(httpBaseUrl, minted.value.relativeUrl);
              if (url === null) {
                toastManager.add(
                  stackedThreadToast({
                    type: "error",
                    title: `Can’t download "${name}"`,
                    description: "The server did not return a usable download URL.",
                  }),
                );
                return null;
              }
              return { url, fileName: minted.value.fileName };
            },
          });
          if (outcome._tag === "BrowserDownload") {
            triggerBrowserDownload(outcome.url, outcome.fileName);
          } else if (outcome._tag === "Saved") {
            toastManager.add(
              stackedThreadToast({
                type: "success",
                title: "Download saved",
                description: outcome.path,
              }),
            );
          }
        } catch (error) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: `Failed to download "${name}"`,
              description: error instanceof Error ? error.message : "Download failed.",
            }),
          );
        }
      })();
    },
    [createDownloadUrl, environmentId, resolveHttpBaseUrl, workspaceRoot],
  );

  const copyTextViaTextareaFallback = useCallback((value: string): boolean => {
    if (typeof document === "undefined" || typeof document.execCommand !== "function") {
      return false;
    }
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const textarea = document.createElement("textarea");
    textarea.value = value;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.left = "-9999px";
    textarea.style.top = "0";
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    let copied = false;
    try {
      copied = document.execCommand("copy");
    } catch {
      copied = false;
    } finally {
      textarea.remove();
      previousFocus?.focus({ preventScroll: true });
    }
    return copied;
  }, []);

  const copyText = useCallback(
    (value: string, label: string) => {
      const reportCopied = () => {
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: `${label} copied`,
            description: value,
          }),
        );
      };
      if (!isClipboardTextWriteSupported()) {
        if (copyTextViaTextareaFallback(value)) {
          reportCopied();
          return;
        }
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: `Failed to copy ${label.toLowerCase()}`,
            description: CLIPBOARD_COPY_FAILED_DESCRIPTION,
          }),
        );
        return;
      }
      void writeTextToClipboard(value, label.toLowerCase()).then(reportCopied, (error) => {
        console.error(error);
        // After a native OS context menu closes in browser mode, transient user activation may
        // have expired; fall back to a synchronous textarea execCommand("copy") before reporting.
        if (copyTextViaTextareaFallback(value)) {
          reportCopied();
          return;
        }
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: `Failed to copy ${label.toLowerCase()}`,
            description: CLIPBOARD_COPY_FAILED_DESCRIPTION,
          }),
        );
      });
    },
    [copyTextViaTextareaFallback],
  );

  const showWorkspaceFileContextMenu = useCallback(
    async (
      request: OpenWorkspaceFileContextMenuRequest,
    ): Promise<WorkspaceFileContextMenuItemId | null> => {
      const api = readLocalApi();
      if (!api) return null;

      const httpBaseUrl = resolveHttpBaseUrl();
      const desktopBridge = typeof window === "undefined" ? undefined : window.desktopBridge;
      const canOpenInFileManager = typeof desktopBridge?.openInFileManager === "function";
      const canFetchAsset = Boolean(hasWorkspace && threadRef && httpBaseUrl);
      const canOpenPreview = Boolean(
        hasWorkspace &&
        threadRef &&
        httpBaseUrl &&
        (request.onOpenPreview || canPreviewAnyUrlInRuntime()),
      );

      const items = buildWorkspaceFileContextMenu({
        target: request.target,
        hasWorkspace,
        isPrimaryEnvironment,
        canOpenInFileManager,
        canOpenPreview,
        canFetchAsset,
        ...(request.includeViewDiff ? { includeViewDiff: true } : {}),
        ...(request.includeCopySelection ? { includeCopySelection: true } : {}),
        ...(request.externalEditorLabel
          ? { externalEditorLabel: request.externalEditorLabel }
          : {}),
      });
      if (items.length === 0) return null;

      const relativePath = request.target.relativePath?.trim() || null;
      const writeClipboardImage = desktopBridge?.writeClipboardImage;
      let handledCopyImageSynchronously = false;

      const selected = await api.contextMenu.show(items, request.position, {
        onSelect: (id) => {
          // Only trigger synchronous browser ClipboardItem write when the desktop native image
          // clipboard bridge is NOT present.
          if (id === "copy-image" && !writeClipboardImage && relativePath) {
            handledCopyImageSynchronously = true;
            copyImageInBrowserFromGesture(relativePath);
          }
        },
      });

      if (!selected) {
        return null;
      }

      if (selected === "copy-selection") {
        request.onCopySelection?.();
        return selected;
      }

      const fullPath = request.target.fullPath.trim();
      const isBlockedNetworkPath = request.target.isNetworkPath === true || isNetworkPath(fullPath);

      if (selected === "copy-path") {
        if (fullPath.length > 0) {
          copyText(fullPath, "Path");
        }
        return selected;
      }

      if (selected === "copy-relative-path") {
        if (relativePath) {
          copyText(relativePath, "Relative path");
        }
        return selected;
      }

      if (isBlockedNetworkPath) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Network path blocked",
            description: "Opening or downloading network/UNC paths is disabled for safety.",
          }),
        );
        return selected;
      }

      switch (selected) {
        case "open": {
          if (panelThreadRef && relativePath) {
            useRightPanelStore
              .getState()
              .openFile(panelThreadRef, relativePath, request.target.line);
          }
          return selected;
        }
        case "view-diff": {
          request.onViewDiff?.();
          return selected;
        }
        case "open-preview": {
          if (request.onOpenPreview) {
            request.onOpenPreview();
            return selected;
          }
          if (threadRef && relativePath && httpBaseUrl) {
            void openFileInPreview({
              threadRef,
              filePath: relativePath,
              httpBaseUrl,
              createAssetUrl,
              openPreview,
            }).then((result) => {
              if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
                const failure = squashAtomCommandFailure(result);
                toastManager.add(
                  stackedThreadToast({
                    type: "error",
                    title: "Unable to open file in Preview",
                    description:
                      failure instanceof Error ? failure.message : "Could not open preview.",
                  }),
                );
              }
            });
          }
          return selected;
        }
        case "open-external-editor": {
          if (!isPrimaryEnvironment) {
            return selected;
          }
          if (request.onOpenExternalEditor) {
            request.onOpenExternalEditor();
            return selected;
          }
          if (!environmentId) {
            return selected;
          }
          const advertisedEditors: readonly EditorId[] =
            availableEditors.length > 0
              ? availableEditors
              : (appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId))
                  ?.availableEditors ?? []);
          const storedEditor = getLocalStorageItem("bibcode:last-editor", EditorId);
          const resolvedEditor =
            (storedEditor &&
            (advertisedEditors.length === 0 || advertisedEditors.includes(storedEditor))
              ? storedEditor
              : (EDITORS.find((candidate) => advertisedEditors.includes(candidate.id))?.id ??
                advertisedEditors[0])) ??
            EDITORS[0]?.id ??
            "vscode";
          void openInEditor({
            environmentId,
            input: { cwd: fullPath, editor: resolvedEditor },
          }).then((result) => {
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const failure = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: "Unable to open file in external editor",
                  description:
                    failure instanceof Error
                      ? failure.message
                      : "Could not launch external editor.",
                }),
              );
            }
          });
          return selected;
        }
        case "open-in-file-manager": {
          if (!isPrimaryEnvironment || !desktopBridge?.openInFileManager) {
            return selected;
          }
          const { path: bareFilePath } = splitPathAndPosition(fullPath);
          void desktopBridge.openInFileManager(bareFilePath, false).catch((error: unknown) => {
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: "Unable to open in file manager",
                description:
                  error instanceof Error ? error.message : "Could not open file manager.",
              }),
            );
          });
          return selected;
        }
        case "reveal-in-files": {
          if (panelThreadRef && relativePath) {
            useRightPanelStore.getState().revealInFiles(panelThreadRef, relativePath);
          }
          return selected;
        }
        case "download": {
          if (relativePath) {
            downloadWorkspaceFile(relativePath);
          }
          return selected;
        }
        case "copy-image": {
          if (!relativePath || handledCopyImageSynchronously) {
            return selected;
          }
          if (writeClipboardImage) {
            void copyImageInDesktop(relativePath, writeClipboardImage);
          } else {
            copyImageInBrowserFromGesture(relativePath);
          }
          return selected;
        }
      }
    },
    [
      availableEditors,
      copyImageInBrowserFromGesture,
      copyImageInDesktop,
      copyText,
      createAssetUrl,
      downloadWorkspaceFile,
      environmentId,
      hasWorkspace,
      isPrimaryEnvironment,
      openInEditor,
      openPreview,
      panelThreadRef,
      resolveHttpBaseUrl,
      threadRef,
    ],
  );

  const openFromKeyboard = useCallback(
    (
      element: Pick<Element, "getBoundingClientRect">,
      request: Omit<OpenWorkspaceFileContextMenuRequest, "position">,
    ) => {
      markKeyboardContextMenuOpened();
      return showWorkspaceFileContextMenu({
        ...request,
        position: anchorPositionForElement(element),
      });
    },
    [showWorkspaceFileContextMenu],
  );

  return {
    showWorkspaceFileContextMenu,
    openFromKeyboard,
  };
}
