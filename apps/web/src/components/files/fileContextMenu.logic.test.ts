import type { ContextMenuEntry } from "@bibcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildWorkspaceFileContextMenu,
  isRasterImagePath,
  resolveWorkspaceRelativeFilePath,
  type WorkspaceFileContextMenuItemId,
} from "./fileContextMenu.logic";

function itemIds(
  entries: readonly ContextMenuEntry<WorkspaceFileContextMenuItemId>[],
): Array<WorkspaceFileContextMenuItemId | "---"> {
  return entries.map((entry) => ("separator" in entry ? "---" : entry.id));
}

describe("fileContextMenu.logic", () => {
  it("identifies raster image extensions while ignoring queries, hashes, and line suffixes", () => {
    expect(isRasterImagePath("assets/photo.JPG")).toBe(true);
    expect(isRasterImagePath("assets/screen.png:12:4")).toBe(true);
    expect(isRasterImagePath("assets/icon.webp?v=1")).toBe(true);
    expect(isRasterImagePath("assets/vector.svg")).toBe(false);
    expect(isRasterImagePath("src/index.ts")).toBe(false);
  });

  it("computes traversal-free workspace-relative paths and rejects escapes or UNC paths", () => {
    expect(resolveWorkspaceRelativeFilePath("/repo/src/a.ts:10:2", "/repo")).toBe("src/a.ts");
    expect(resolveWorkspaceRelativeFilePath("src/a.ts", "/repo")).toBe("src/a.ts");
    expect(resolveWorkspaceRelativeFilePath("C:\\Repo\\images\\cat.jpg", "C:\\repo")).toBe(
      "images/cat.jpg",
    );
    expect(resolveWorkspaceRelativeFilePath("/repo/../secret.png", "/repo")).toBeNull();
    expect(resolveWorkspaceRelativeFilePath("/other/file.ts", "/repo")).toBeNull();
    expect(resolveWorkspaceRelativeFilePath("\\\\server\\share\\file.png", "/repo")).toBeNull();
  });

  it("includes primary-only actions, View diff, preview, download, and copy image when eligible", () => {
    const htmlMenu = buildWorkspaceFileContextMenu({
      target: { fullPath: "/repo/docs/index.html", relativePath: "docs/index.html" },
      hasWorkspace: true,
      isPrimaryEnvironment: true,
      canOpenInFileManager: true,
      canOpenPreview: true,
      canFetchAsset: true,
      includeViewDiff: true,
    });
    expect(itemIds(htmlMenu)).toEqual([
      "open",
      "view-diff",
      "open-preview",
      "open-external-editor",
      "open-in-file-manager",
      "reveal-in-files",
      "---",
      "download",
      "---",
      "copy-relative-path",
      "copy-path",
    ]);

    const remoteJpegMenu = buildWorkspaceFileContextMenu({
      target: { fullPath: "/remote/repo/photo.jpeg", relativePath: "photo.jpeg" },
      hasWorkspace: true,
      isPrimaryEnvironment: false,
      canOpenInFileManager: true,
      canOpenPreview: true,
      canFetchAsset: true,
    });
    expect(itemIds(remoteJpegMenu)).toEqual([
      "open",
      "reveal-in-files",
      "---",
      "download",
      "copy-image",
      "---",
      "copy-relative-path",
      "copy-path",
    ]);
  });

  it("omits workspace-bound actions when hasWorkspace is false (standalone ServerTerminalPanel)", () => {
    const entries = buildWorkspaceFileContextMenu({
      target: { fullPath: "/home/test-user/notes/photo.png", relativePath: "notes/photo.png" },
      hasWorkspace: false,
      isPrimaryEnvironment: true,
      canOpenInFileManager: true,
      canOpenPreview: true,
      canFetchAsset: true,
    });
    expect(itemIds(entries)).toEqual([
      "open-external-editor",
      "open-in-file-manager",
      "---",
      "copy-path",
    ]);
  });

  it("blocks UNC/network paths from Open, External Editor, File Manager, Download, and Copy image", () => {
    const entries = buildWorkspaceFileContextMenu({
      target: {
        fullPath: "\\\\fileserver\\share\\diagram.png",
        relativePath: "diagram.png",
      },
      hasWorkspace: true,
      isPrimaryEnvironment: true,
      canOpenInFileManager: true,
      canOpenPreview: true,
      canFetchAsset: true,
      includeCopySelection: true,
    });
    expect(itemIds(entries)).toEqual(["copy-selection", "---", "copy-path"]);
  });
});
