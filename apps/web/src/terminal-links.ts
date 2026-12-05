// The find projection worker imports this module, so it keeps to dependency-free imports.
import { isMacPlatform } from "./lib/platform";

export type TerminalLinkKind = "url" | "path";

export interface TerminalLinkMatch {
  kind: TerminalLinkKind;
  text: string;
  start: number;
  end: number;
  /** The path to open when it differs from `text` (a quoted path whose `:line` follows the quote). */
  target?: string;
}

export interface TerminalLinkBufferPosition {
  x: number;
  y: number;
}

export interface TerminalLinkBufferRange {
  start: TerminalLinkBufferPosition;
  end: TerminalLinkBufferPosition;
}

export interface TerminalBufferCellLike {
  getWidth(): number;
  getChars(): string;
}

export interface TerminalBufferLineLike {
  readonly isWrapped?: boolean;
  readonly length?: number;
  translateToString(trimRight?: boolean, startColumn?: number, endColumn?: number): string;
  getCell?(x: number): TerminalBufferCellLike | undefined;
}

export interface TerminalPathLinkCellHit {
  readonly match: TerminalLinkMatch;
  /** Unresolved local path or raw URL if blocked. */
  readonly rawPath: string;
  /** Resolved path (including `:line[:col]` when present). */
  readonly fullPath: string;
  /** Resolved file path without `:line[:col]`. */
  readonly filePath: string;
  readonly line?: number;
  readonly column?: number;
  readonly isNetworkPath: boolean;
}

export interface WrappedTerminalLinkLineSegment {
  bufferLineNumber: number;
  text: string;
  startIndex: number;
  endIndex: number;
}

export interface WrappedTerminalLinkLine {
  text: string;
  segments: ReadonlyArray<WrappedTerminalLinkLineSegment>;
}

const URL_PATTERN = /https?:\/\/[^\s"'`<>]+/g;
const FILE_PATH_PATTERN =
  /(?:~[\\/]|\.{1,2}[\\/]|\/|[A-Za-z]:[\\/]|\\\\)[^\s"'`<>]+|[A-Za-z0-9._-]+(?:[\\/][A-Za-z0-9._-]+)+(?::\d+){0,2}/g;
// A path between matching quotes keeps its spaces and wins over the partial unquoted token. A
// `:line[:col]` suffix may sit inside the quotes or right after the closing one; in the latter case
// the match text includes that quote (`"a b.ts":3`, the text must stay contiguous) and `target`
// carries the path without it. A quoted path with no `./`, `~/` or drive prefix must end in a
// file extension, so quoted prose like "see a/b c" stays unlinked.
const QUOTED_FILE_PATH_PATTERN =
  /(?<q>["'`])(?<link>(?:~[\\/]|\.{1,2}[\\/]|\/|[A-Za-z]:[\\/]|\\\\)(?:(?!\k<q>)[^<>\r\n])+|[A-Za-z0-9._-][A-Za-z0-9._ -]*[\\/](?:(?!\k<q>)[^<>\r\n])*\.[A-Za-z][A-Za-z0-9]*(?::\d+){0,2})(?:(?<suffix>\k<q>(?::\d+){1,2})|\k<q>)/g;
const FILE_URL_PATTERN = /file:\/\/[^\s"'`<>]+/g;
// Whole delimiter-bounded tokens only: a prefix or suffix of a longer name would open a different
// file. The leading delimiter is consumed (not a lookbehind, which older macOS WebKit rejects) and
// the `link` group carries the match.
const PREVIEW_FILENAME_PATTERN =
  /(?:^|[\s"'`<>([{])(?<link>[A-Za-z0-9._-]+\.(?:html?|pdf)(?::\d+){0,2})(?=[.,;!?:)\]}]*(?:[\s"'`<>]|$))/gi;
const TRAILING_PUNCTUATION_PATTERN = /[.,;!?]+$/;

// ConPTY full-screen repaints can mark an entire alt-screen TUI frame as one
// wrapped logical line, so the hover-time walk must stay bounded: an unbounded
// walk assembles the whole scrollback per mouse event and exhausts the V8 heap.
const MAX_WRAPPED_LINK_LOOKBEHIND_SEGMENTS = 50;
const MAX_WRAPPED_LINK_SEGMENTS = 100;

function trimClosingDelimiters(value: string): string {
  let output = value.replace(TRAILING_PUNCTUATION_PATTERN, "");
  if (output.length === 0) return output;

  const trimUnbalanced = (open: string, close: string) => {
    let opens = 0;
    let closes = 0;
    for (const character of output) {
      if (character === open) opens += 1;
      else if (character === close) closes += 1;
    }
    let end = output.length;
    while (end > 0 && output[end - 1] === close && closes > opens) {
      end -= 1;
      closes -= 1;
    }
    if (end < output.length) output = output.slice(0, end);
  };

  trimUnbalanced("(", ")");
  trimUnbalanced("[", "]");
  trimUnbalanced("{", "}");
  return output;
}

function overlaps(a: { start: number; end: number }, b: { start: number; end: number }): boolean {
  return a.start < b.end && b.start < a.end;
}

function collectMatches(
  line: string,
  kind: TerminalLinkKind,
  pattern: RegExp,
  existing: TerminalLinkMatch[],
  trimTrailing = true,
): TerminalLinkMatch[] {
  const matches: TerminalLinkMatch[] = [];
  pattern.lastIndex = 0;

  for (const rawMatch of line.matchAll(pattern)) {
    const raw = (rawMatch.groups?.link ?? rawMatch[0]) + (rawMatch.groups?.suffix ?? "");
    const start = rawMatch.index === undefined ? -1 : rawMatch.index + rawMatch[0].indexOf(raw);
    if (start < 0 || raw.length === 0) continue;

    // Inside quotes the closing quote already bounds the path, so `!`, `.` and `)` belong to it.
    const trimmed = trimTrailing ? trimClosingDelimiters(raw) : raw;
    if (trimmed.length === 0) continue;
    if (kind === "path" && /^https?:\/\//i.test(trimmed)) continue;

    const candidate: TerminalLinkMatch = {
      kind,
      text: trimmed,
      start,
      end: start + trimmed.length,
    };
    const suffix = rawMatch.groups?.suffix;
    if (suffix) candidate.target = (rawMatch.groups?.link ?? "") + suffix.slice(1);

    const collides =
      existing.some((other) => overlaps(candidate, other)) ||
      matches.some((other) => overlaps(candidate, other));
    if (collides) continue;

    matches.push(candidate);
  }

  return matches;
}

function isWindowsAbsolutePath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\");
}

function isAbsolutePath(value: string): boolean {
  return value.startsWith("/") || isWindowsAbsolutePath(value);
}

function isWindowsPathStyle(value: string): boolean {
  return isWindowsAbsolutePath(value) || /[A-Za-z]:\\/.test(value);
}

function joinPath(base: string, next: string, separator: "/" | "\\"): string {
  const cleanBase = base.replace(/[\\/]+$/, "");
  if (separator === "\\") {
    return `${cleanBase}\\${next.replaceAll("/", "\\")}`;
  }
  return `${cleanBase}/${next.replace(/^\/+/, "")}`;
}

function inferHomeFromCwd(cwd: string): string | undefined {
  const posixUser = cwd.match(/^\/Users\/([^/]+)/);
  if (posixUser?.[1]) {
    return `/Users/${posixUser[1]}`;
  }

  const posixHome = cwd.match(/^\/home\/([^/]+)/);
  if (posixHome?.[1]) {
    return `/home/${posixHome[1]}`;
  }

  const windowsUser = cwd.match(/^([A-Za-z]:[\\/]Users[\\/][^\\/]+)/i);
  if (windowsUser?.[1]) {
    return windowsUser[1];
  }

  return undefined;
}

export function splitPathAndPosition(value: string): {
  path: string;
  line: string | undefined;
  column: string | undefined;
} {
  let path = value;
  let column: string | undefined;
  let line: string | undefined;

  const columnMatch = path.match(/:(\d+)$/);
  if (!columnMatch?.[1]) {
    return { path, line: undefined, column: undefined };
  }

  column = columnMatch[1];
  path = path.slice(0, -columnMatch[0].length);

  const lineMatch = path.match(/:(\d+)$/);
  if (lineMatch?.[1]) {
    line = lineMatch[1];
    path = path.slice(0, -lineMatch[0].length);
  } else {
    line = column;
    column = undefined;
  }

  return { path, line, column };
}

export function fileUrlToPath(raw: string): string | null {
  if (!raw.startsWith("file://")) return null;
  let url: URL;
  let pathname: string;
  try {
    url = new URL(raw);
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
  // A host (after WHATWG normalisation drops `localhost`) means a network share: opening it
  // makes the host connect over SMB, which can leak credentials to whoever printed the link.
  if (url.host.length > 0) return null;
  const drive = /^\/([A-Za-z]:)(\/.*)?$/.exec(pathname);
  if (drive) return `${drive[1]}${(drive[2] ?? "\\").replaceAll("/", "\\")}`;
  return pathname;
}

/**
 * Network or device paths: any two leading separators, mixed or not. That covers UNC shares
 * (`\\server\share`, `//server/share`) and also `\\?\` and `\\.\` paths, where Win32 resolves
 * `..` (`\\.\C:\..\UNC\host\share`) into an SMB target. Check the path as printed, not one
 * resolved against the cwd: relative paths under a UNC cwd (e.g. WSL) can't name a new host.
 */
export function isNetworkPath(path: string): boolean {
  return /^[\\/]{2}/.test(path);
}

// A label must stand alone: `evil.test` linked inside `evil.test.trusted.example` must not pass.
const LINK_LABEL_BOUNDARY = /^[\s"'`<>()[\]{},;]?$/;

/**
 * Whether an OSC 8 link's label (the clicked cells, read by xterm cell column so wide characters
 * can't shift it) is its URI, with or without scheme and trailing slash, and stands alone, so the
 * link can open without confirmation. xterm reports one range per row, so a label that continues
 * onto another row is not trusted and gets confirmed instead.
 */
export function terminalLinkLabelShowsUri(
  range: TerminalLinkBufferRange,
  uri: string,
  getLine: (bufferLineIndex: number) => TerminalBufferLineLike | null | undefined,
): boolean {
  if (range.start.y !== range.end.y) return false;
  const y = range.start.y;
  const line = getLine(y - 1);
  if (!line) return false;
  const label = line.translateToString(true, range.start.x - 1, range.end.x).trim();
  const withoutScheme = uri.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  const shownForms = [uri, withoutScheme].flatMap((form) => [form, form.replace(/\/$/, "")]);
  if (label.length === 0 || !shownForms.includes(label)) return false;

  const before =
    range.start.x > 1
      ? line.translateToString(false, 0, range.start.x - 1).slice(-1)
      : line.isWrapped
        ? (getLine(y - 2)
            ?.translateToString(false)
            .slice(-1) ?? "")
        : "";
  const nextLine = getLine(y);
  const rest = line.translateToString(false, range.end.x);
  const after =
    rest.length > 0
      ? rest.charAt(0)
      : nextLine?.isWrapped
        ? nextLine.translateToString(false, 0, 1)
        : "";
  return LINK_LABEL_BOUNDARY.test(before) && LINK_LABEL_BOUNDARY.test(after);
}

export function terminalPreviewFilePath(rawPath: string, cwd: string): string | null {
  const localPath = rawPath.startsWith("file://") ? fileUrlToPath(rawPath) : rawPath;
  if (localPath === null) return null;
  const { path } = splitPathAndPosition(localPath);
  if (!/\.(?:html?|pdf)$/i.test(path)) return null;
  return resolvePathLinkTarget(path, cwd);
}

export function extractTerminalLinks(line: string): TerminalLinkMatch[] {
  const urlMatches = collectMatches(line, "url", URL_PATTERN, []);
  // File URLs go first so the Windows-drive path alternative can't match inside `file:`.
  const fileUrlMatches = collectMatches(line, "path", FILE_URL_PATTERN, urlMatches);
  const taken = [...urlMatches, ...fileUrlMatches];
  const quotedMatches = collectMatches(line, "path", QUOTED_FILE_PATH_PATTERN, taken, false);
  const pathMatches = collectMatches(line, "path", FILE_PATH_PATTERN, [...taken, ...quotedMatches]);
  const filenameMatches = collectMatches(line, "path", PREVIEW_FILENAME_PATTERN, [
    ...taken,
    ...quotedMatches,
    ...pathMatches,
  ]);
  return [...taken, ...quotedMatches, ...pathMatches, ...filenameMatches].toSorted(
    (a, b) => a.start - b.start,
  );
}

export function collectWrappedTerminalLinkLine(
  bufferLineNumber: number,
  getLine: (bufferLineIndex: number) => TerminalBufferLineLike | null | undefined,
): WrappedTerminalLinkLine | null {
  const anchorLine = getLine(bufferLineNumber - 1);
  if (!anchorLine) return null;

  let startBufferLineNumber = bufferLineNumber;
  let startLine = anchorLine;

  // Walk back at most a bounded number of wrapped rows. Starting the window
  // mid-logical-line only costs detection of links that span past the window.
  while (
    startBufferLineNumber > 1 &&
    startLine.isWrapped &&
    bufferLineNumber - startBufferLineNumber < MAX_WRAPPED_LINK_LOOKBEHIND_SEGMENTS
  ) {
    const previousLine = getLine(startBufferLineNumber - 2);
    if (!previousLine) return null;
    startBufferLineNumber -= 1;
    startLine = previousLine;
  }

  const segments: WrappedTerminalLinkLineSegment[] = [];
  let nextStartIndex = 0;
  let currentBufferLineNumber = startBufferLineNumber;

  while (segments.length < MAX_WRAPPED_LINK_SEGMENTS) {
    const currentLine = getLine(currentBufferLineNumber - 1);
    if (!currentLine) break;

    const nextLine = getLine(currentBufferLineNumber);
    const hasWrappedContinuation = nextLine?.isWrapped === true;
    const text = currentLine.translateToString(!hasWrappedContinuation);

    segments.push({
      bufferLineNumber: currentBufferLineNumber,
      text,
      startIndex: nextStartIndex,
      endIndex: nextStartIndex + text.length,
    });
    nextStartIndex += text.length;

    if (!hasWrappedContinuation) break;
    currentBufferLineNumber += 1;
  }

  return {
    text: segments.map((segment) => segment.text).join(""),
    segments,
  };
}

function resolveCharacterPosition(
  segments: ReadonlyArray<WrappedTerminalLinkLineSegment>,
  characterIndex: number,
): TerminalLinkBufferPosition {
  for (const segment of segments) {
    if (characterIndex < segment.endIndex) {
      return {
        x: characterIndex - segment.startIndex + 1,
        y: segment.bufferLineNumber,
      };
    }
  }

  const lastSegment = segments[segments.length - 1];
  return {
    x: Math.max(lastSegment?.text.length ?? 0, 1),
    y: lastSegment?.bufferLineNumber ?? 1,
  };
}

export function resolveWrappedTerminalLinkRange(
  wrappedLine: WrappedTerminalLinkLine,
  match: Pick<TerminalLinkMatch, "start" | "end">,
): TerminalLinkBufferRange {
  return {
    start: resolveCharacterPosition(wrappedLine.segments, match.start),
    end: resolveCharacterPosition(wrappedLine.segments, match.end - 1),
  };
}

export function wrappedTerminalLinkRangeIntersectsBufferLine(
  range: TerminalLinkBufferRange,
  bufferLineNumber: number,
): boolean {
  return range.start.y <= bufferLineNumber && bufferLineNumber <= range.end.y;
}

export function isTerminalLinkActivation(
  event: Pick<MouseEvent, "metaKey" | "ctrlKey">,
  platform = typeof navigator === "undefined" ? "" : navigator.platform,
): boolean {
  if (platform.length === 0) return false;
  return isMacPlatform(platform)
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
}

export function resolvePathLinkTarget(rawPath: string, cwd: string): string {
  const { path, line, column } = splitPathAndPosition(rawPath);

  let resolvedPath = path;
  if (/^~[\\/]/.test(path)) {
    const home = inferHomeFromCwd(cwd);
    // `~\` is a Windows spelling; against a POSIX home it stays unexpanded.
    if (home && (path[1] === "/" || isWindowsAbsolutePath(home))) {
      // Keep the home's own separator (`C:/Users/Jane` stays forward-slashed).
      const separator: "/" | "\\" = home.includes("\\") ? "\\" : "/";
      const rest = path.slice(2);
      // A backslash in a POSIX home's filename is part of the name, not a separator.
      resolvedPath = joinPath(
        home,
        isWindowsAbsolutePath(home) ? rest.replaceAll("\\", separator) : rest,
        separator,
      );
    }
  } else if (!isAbsolutePath(path)) {
    const separator: "/" | "\\" = isWindowsPathStyle(cwd) ? "\\" : "/";
    resolvedPath = joinPath(cwd, path, separator);
  }

  if (!line) return resolvedPath;
  return `${resolvedPath}:${line}${column ? `:${column}` : ""}`;
}

/**
 * Pure Unicode display-column width helper (0 for combining/zero-width marks, 2 for East Asian
 * Wide/Fullwidth and pictographic emoji ranges, 1 otherwise). Used as fallback when a buffer line
 * does not expose `IBufferLine.getCell(col)`.
 */
export function terminalCharDisplayWidth(codePoint: number): number {
  if (
    codePoint === 0 ||
    codePoint === 0x200d ||
    (codePoint >= 0x0300 && codePoint <= 0x036f) ||
    (codePoint >= 0x1ab0 && codePoint <= 0x1aff) ||
    (codePoint >= 0x1dc0 && codePoint <= 0x1dff) ||
    (codePoint >= 0x20d0 && codePoint <= 0x20ff) ||
    (codePoint >= 0xfe00 && codePoint <= 0xfe0f) ||
    (codePoint >= 0xfe20 && codePoint <= 0xfe2f) ||
    (codePoint >= 0xe0100 && codePoint <= 0xe01ef)
  ) {
    return 0;
  }
  if (
    codePoint >= 0x1100 &&
    (codePoint <= 0x115f ||
      codePoint === 0x2329 ||
      codePoint === 0x232a ||
      (codePoint >= 0x2e80 && codePoint <= 0x3247 && codePoint !== 0x303f) ||
      (codePoint >= 0x3250 && codePoint <= 0x4dbf) ||
      (codePoint >= 0x4e00 && codePoint <= 0xa4c6) ||
      (codePoint >= 0xa960 && codePoint <= 0xa97c) ||
      (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
      (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
      (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
      (codePoint >= 0xfe30 && codePoint <= 0xfe6b) ||
      (codePoint >= 0xff01 && codePoint <= 0xff60) ||
      (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
      (codePoint >= 0x1f300 && codePoint <= 0x1f64f) ||
      (codePoint >= 0x1f680 && codePoint <= 0x1f6ff) ||
      (codePoint >= 0x1f900 && codePoint <= 0x1f9ff) ||
      (codePoint >= 0x1fa70 && codePoint <= 0x1faff) ||
      (codePoint >= 0x20000 && codePoint <= 0x3fffd))
  ) {
    return 2;
  }
  return 1;
}

interface SegmentUtf16ColumnMap {
  readonly startColByOffset: ReadonlyArray<number>;
  readonly endColByOffset: ReadonlyArray<number>;
}

function mapSegmentUtf16OffsetsToDisplayColumns(
  segmentText: string,
  bufferLine: TerminalBufferLineLike | null | undefined,
): SegmentUtf16ColumnMap {
  const startColByOffset: number[] = Array.from({ length: segmentText.length }, () => 1);
  const endColByOffset: number[] = Array.from({ length: segmentText.length }, () => 1);

  if (bufferLine?.getCell && typeof bufferLine.length === "number" && bufferLine.length > 0) {
    let utf16Offset = 0;
    for (let col = 0; col < bufferLine.length && utf16Offset < segmentText.length; col += 1) {
      const cell = bufferLine.getCell(col);
      if (!cell) continue;
      const width = cell.getWidth();
      const rawChars = cell.getChars();
      // Skip width-0 continuation cells emitted after wide characters.
      if (width === 0 && rawChars.length === 0) {
        continue;
      }
      const chars = rawChars.length > 0 ? rawChars : " ";
      const span = Math.max(1, width);
      const startCol = col + 1;
      const endCol = col + span;
      for (let i = 0; i < chars.length && utf16Offset < segmentText.length; i += 1) {
        startColByOffset[utf16Offset] = startCol;
        endColByOffset[utf16Offset] = endCol;
        utf16Offset += 1;
      }
    }
    if (utf16Offset >= segmentText.length) {
      return { startColByOffset, endColByOffset };
    }
  }

  let currentCol = 1;
  let offset = 0;
  while (offset < segmentText.length) {
    const codePoint = segmentText.codePointAt(offset) ?? 0;
    const units = codePoint > 0xffff ? 2 : 1;
    const width = terminalCharDisplayWidth(codePoint);
    const startCol = width === 0 ? Math.max(1, currentCol - 1) : currentCol;
    const endCol = width === 0 ? startCol : currentCol + width - 1;
    for (let i = 0; i < units && offset + i < segmentText.length; i += 1) {
      startColByOffset[offset + i] = startCol;
      endColByOffset[offset + i] = endCol;
    }
    currentCol += width;
    offset += units;
  }

  return { startColByOffset, endColByOffset };
}

/**
 * Finds the detected terminal file-path link occupying 1-based display cell `(col, row)`,
 * accurately mapping wide characters (CJK/emoji) to display columns via `IBufferLine.getCell`
 * (or pure Unicode display widths when `getCell` is unavailable).
 */
export function findTerminalPathLinkAtCell(input: {
  readonly col: number;
  readonly row: number;
  readonly getLine: (bufferLineIndex: number) => TerminalBufferLineLike | null | undefined;
  readonly cwd: string;
}): TerminalPathLinkCellHit | null {
  const { col, row, getLine, cwd } = input;
  if (col < 1 || row < 1) return null;

  const wrappedLine = collectWrappedTerminalLinkLine(row, getLine);
  if (!wrappedLine) return null;

  const targetSegment = wrappedLine.segments.find((segment) => segment.bufferLineNumber === row);
  if (!targetSegment || targetSegment.text.length === 0) return null;

  const columnMap = mapSegmentUtf16OffsetsToDisplayColumns(targetSegment.text, getLine(row - 1));
  const pathMatches = extractTerminalLinks(wrappedLine.text).filter(
    (match) => match.kind === "path",
  );

  for (const match of pathMatches) {
    const overlapStart = Math.max(match.start, targetSegment.startIndex);
    const overlapEnd = Math.min(match.end, targetSegment.endIndex);
    if (overlapStart >= overlapEnd) continue;

    const firstLocalOffset = overlapStart - targetSegment.startIndex;
    const lastLocalOffset = overlapEnd - 1 - targetSegment.startIndex;
    const matchStartCol = columnMap.startColByOffset[firstLocalOffset] ?? 1;
    const matchEndCol = columnMap.endColByOffset[lastLocalOffset] ?? matchStartCol;

    if (col < matchStartCol || col > matchEndCol) {
      continue;
    }

    const isFileUrl = match.text.startsWith("file://");
    const localPath = isFileUrl ? fileUrlToPath(match.text) : (match.target ?? match.text);
    if (localPath === null) {
      return {
        match,
        rawPath: match.text,
        fullPath: match.text,
        filePath: match.text,
        isNetworkPath: true,
      };
    }

    if (isNetworkPath(localPath)) {
      return {
        match,
        rawPath: localPath,
        fullPath: localPath,
        filePath: localPath,
        isNetworkPath: true,
      };
    }

    const fullPath = resolvePathLinkTarget(localPath, cwd);
    const { path: filePath, line: lineStr, column: colStr } = splitPathAndPosition(fullPath);
    const parsedLine = lineStr ? Number.parseInt(lineStr, 10) : Number.NaN;
    const parsedColumn = colStr ? Number.parseInt(colStr, 10) : Number.NaN;

    return {
      match,
      rawPath: localPath,
      fullPath,
      filePath,
      ...(Number.isFinite(parsedLine) ? { line: parsedLine } : {}),
      ...(Number.isFinite(parsedColumn) ? { column: parsedColumn } : {}),
      isNetworkPath: false,
    };
  }

  return null;
}
