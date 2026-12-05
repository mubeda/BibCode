import type { ContextMenuEntry } from "@bibcode/contracts";

import { isNetworkPath, splitPathAndPosition } from "~/terminal-links";

const RASTER_IMAGE_EXTENSION_PATTERN = /\.(?:png|jpe?g|gif|webp|avif|ico)$/i;
const BROWSER_PREVIEW_EXTENSION_PATTERN = /\.(?:html?|pdf)$/i;

function isPreviewableFilePath(path: string): boolean {
  return BROWSER_PREVIEW_EXTENSION_PATTERN.test(path.split(/[?#]/, 1)[0] ?? "");
}

export type WorkspaceFileContextMenuItemId =
  | "copy-selection"
  | "open"
  | "view-diff"
  | "open-preview"
  | "open-external-editor"
  | "open-in-file-manager"
  | "reveal-in-files"
  | "download"
  | "copy-image"
  | "copy-relative-path"
  | "copy-path";

export interface WorkspaceFileContextMenuTarget {
  /** Absolute or displayable full path used for external open, file manager, and Copy path. */
  readonly fullPath: string;
  /** Workspace-relative forward-slash path when inside the workspace; null when outside or no workspace. */
  readonly relativePath: string | null;
  /** Optional 1-based line number for editor navigation. */
  readonly line?: number;
  /** Optional 1-based column number for editor navigation. */
  readonly column?: number;
  /** Explicit network/UNC flag (also checked defensively via `isNetworkPath(fullPath)`). */
  readonly isNetworkPath?: boolean;
}

export interface BuildWorkspaceFileContextMenuInput {
  readonly target: WorkspaceFileContextMenuTarget;
  /** True only when the surface belongs to a real project workspace (false for standalone ServerTerminalPanel). */
  readonly hasWorkspace: boolean;
  /** True only when the environment is the primary local environment. */
  readonly isPrimaryEnvironment: boolean;
  /** True when the desktop host can reveal a local path in the OS file manager. */
  readonly canOpenInFileManager: boolean;
  /** True when integrated browser preview is available in this runtime. */
  readonly canOpenPreview: boolean;
  /** True when a thread/workspace asset route can fetch image bytes for this target. */
  readonly canFetchAsset: boolean;
  /** Include "View diff" (ChangedFilesTree rows only). */
  readonly includeViewDiff?: boolean;
  /** Include "Copy selection" (Terminal when a text selection coexists with a path link). */
  readonly includeCopySelection?: boolean;
  /** Optional custom label for the primary-env external editor item. */
  readonly externalEditorLabel?: string;
}

export function isRasterImagePath(rawPath: string): boolean {
  const { path } = splitPathAndPosition(rawPath.trim());
  const withoutQueryOrHash = path.split(/[?#]/, 1)[0] ?? "";
  return RASTER_IMAGE_EXTENSION_PATTERN.test(withoutQueryOrHash);
}

function normalizePosixSegments(input: string): string[] | null {
  const rawSegments = input.split("/");
  const resolved: string[] = [];
  for (const segment of rawSegments) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      if (resolved.length === 0) {
        return null;
      }
      resolved.pop();
      continue;
    }
    resolved.push(segment);
  }
  return resolved;
}

function normalizeDrivePrefix(path: string): string {
  return /^\/[A-Za-z]:\//.test(path) ? path.slice(1) : path;
}

/**
 * Computes a clean, traversal-free workspace-relative path (`src/a.ts`) if `rawPath` lies inside
 * `workspaceRoot`, or `null` when it is outside the workspace, a UNC/network path, or empty.
 */
export function resolveWorkspaceRelativeFilePath(
  rawPath: string,
  workspaceRoot: string | undefined,
): string | null {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || !workspaceRoot || workspaceRoot.trim().length === 0) {
    return null;
  }
  const { path: barePath } = splitPathAndPosition(trimmed);
  if (isNetworkPath(barePath)) {
    return null;
  }

  const normalizedRoot = normalizeDrivePrefix(workspaceRoot.trim().replaceAll("\\", "/")).replace(
    /\/+$/,
    "",
  );
  const normalizedInput = normalizeDrivePrefix(barePath.replaceAll("\\", "/"));

  const isAbsoluteInput = normalizedInput.startsWith("/") || /^[A-Za-z]:\//.test(normalizedInput);

  if (!isAbsoluteInput) {
    const segments = normalizePosixSegments(normalizedInput);
    if (!segments || segments.length === 0) {
      return null;
    }
    return segments.join("/");
  }

  // Canonicalize absolute path segments while preserving leading `/` or `C:`.
  const driveMatch = normalizedInput.match(/^([A-Za-z]:)\/(.*)$/);
  const rootDriveMatch = normalizedRoot.match(/^([A-Za-z]:)(?:\/(.*))?$/);
  if (driveMatch || rootDriveMatch) {
    if (!driveMatch || !rootDriveMatch) {
      return null;
    }
    if (driveMatch[1]!.toLowerCase() !== rootDriveMatch[1]!.toLowerCase()) {
      return null;
    }
    const inputSegs = normalizePosixSegments(driveMatch[2] ?? "");
    const rootSegs = normalizePosixSegments(rootDriveMatch[2] ?? "");
    if (!inputSegs || !rootSegs || inputSegs.length <= rootSegs.length) {
      return null;
    }
    for (let i = 0; i < rootSegs.length; i += 1) {
      if (inputSegs[i]!.toLowerCase() !== rootSegs[i]!.toLowerCase()) {
        return null;
      }
    }
    return inputSegs.slice(rootSegs.length).join("/");
  }

  const inputSegs = normalizePosixSegments(normalizedInput);
  const rootSegs = normalizePosixSegments(normalizedRoot);
  if (!inputSegs || !rootSegs || inputSegs.length <= rootSegs.length) {
    return null;
  }
  for (let i = 0; i < rootSegs.length; i += 1) {
    if (inputSegs[i] !== rootSegs[i]) {
      return null;
    }
  }
  return inputSegs.slice(rootSegs.length).join("/");
}

/**
 * Pure menu model shared by Chat (`ChangedFilesTree`, `ChatMarkdown`) and Terminal
 * (`ThreadTerminalPanel`, `ServerTerminalPanel`).
 */
export function buildWorkspaceFileContextMenu(
  input: BuildWorkspaceFileContextMenuInput,
): ContextMenuEntry<WorkspaceFileContextMenuItemId>[] {
  const fullPath = input.target.fullPath.trim();
  const isBlockedNetworkPath = input.target.isNetworkPath === true || isNetworkPath(fullPath);

  const groups: ContextMenuEntry<WorkspaceFileContextMenuItemId>[][] = [];

  if (input.includeCopySelection) {
    groups.push([{ id: "copy-selection", label: "Copy selection" }]);
  }

  if (isBlockedNetworkPath) {
    if (fullPath.length > 0) {
      groups.push([{ id: "copy-path", label: "Copy path" }]);
    }
    return flattenGroupsWithSeparators(groups);
  }

  const relativePath =
    input.hasWorkspace && input.target.relativePath && input.target.relativePath.trim().length > 0
      ? input.target.relativePath.trim()
      : null;
  const isInWorkspace = relativePath !== null;

  const openGroup: ContextMenuEntry<WorkspaceFileContextMenuItemId>[] = [];
  if (isInWorkspace) {
    openGroup.push({ id: "open", label: "Open" });
  }
  if (input.includeViewDiff) {
    openGroup.push({ id: "view-diff", label: "View diff" });
  }
  if (isInWorkspace && input.canOpenPreview && isPreviewableFilePath(relativePath)) {
    openGroup.push({ id: "open-preview", label: "Open in Preview" });
  }
  if (input.isPrimaryEnvironment && fullPath.length > 0) {
    openGroup.push({
      id: "open-external-editor",
      label: input.externalEditorLabel ?? "Open in External Editor",
    });
    if (input.canOpenInFileManager) {
      openGroup.push({ id: "open-in-file-manager", label: "Open in File Manager" });
    }
  }
  if (isInWorkspace) {
    openGroup.push({ id: "reveal-in-files", label: "Reveal in Files" });
  }
  if (openGroup.length > 0) {
    groups.push(openGroup);
  }

  const transferGroup: ContextMenuEntry<WorkspaceFileContextMenuItemId>[] = [];
  if (isInWorkspace) {
    transferGroup.push({ id: "download", label: "Download" });
    if (input.canFetchAsset && isRasterImagePath(relativePath)) {
      transferGroup.push({ id: "copy-image", label: "Copy image" });
    }
  }
  if (transferGroup.length > 0) {
    groups.push(transferGroup);
  }

  const copyGroup: ContextMenuEntry<WorkspaceFileContextMenuItemId>[] = [];
  if (isInWorkspace) {
    copyGroup.push({ id: "copy-relative-path", label: "Copy relative path" });
  }
  if (fullPath.length > 0) {
    copyGroup.push({ id: "copy-path", label: "Copy path" });
  }
  if (copyGroup.length > 0) {
    groups.push(copyGroup);
  }

  return flattenGroupsWithSeparators(groups);
}

function flattenGroupsWithSeparators<T extends string>(
  groups: ReadonlyArray<ReadonlyArray<ContextMenuEntry<T>>>,
): ContextMenuEntry<T>[] {
  const entries: ContextMenuEntry<T>[] = [];
  for (const group of groups) {
    if (group.length === 0) continue;
    if (entries.length > 0) {
      entries.push({ separator: true });
    }
    entries.push(...group);
  }
  return entries;
}
