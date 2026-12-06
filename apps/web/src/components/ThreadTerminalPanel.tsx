import { useAtomValue } from "@effect/atom-react";
import { FitAddon } from "@xterm/addon-fit";
import { CENTER_PANEL_RESIZE_END_EVENT, isCenterPanelResizing } from "~/centerPanelResize";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@bibcode/client-runtime/state/runtime";
import {
  createTerminalInputScheduler,
  createTerminalInputSchedulerRegistry,
  encodeBinaryTerminalInputBase64,
  type TerminalInputScheduler,
  type TerminalInputSchedulerOrigin,
  type TerminalInputSendResult,
  type TerminalRenderSignal,
  type TerminalSizePosition,
  terminalInputKey,
} from "@bibcode/client-runtime/state/terminal";
import {
  Plus,
  SquareSplitHorizontal,
  SquareSplitVertical,
  TerminalSquare,
  XIcon,
} from "lucide-react";
import {
  type ProviderDriverKind,
  type ResolvedKeybindingsConfig,
  type ScopedThreadRef,
  TerminalImagePasteMimeType,
  type TerminalInputEncoding,
  type TerminalLaunchCommand,
  type TerminalSize,
  type TerminalResizeInput,
  type TerminalResizeResult,
  type ThreadId,
} from "@bibcode/contracts";
import { getTerminalLabel } from "@bibcode/shared/terminalLabels";
import * as Schema from "effect/Schema";
import { Terminal, type ITheme } from "@xterm/xterm";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { Button } from "~/components/ui/button";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { type TerminalContextSelection } from "~/lib/terminalContext";
import { isMacPlatform, randomUUID } from "~/lib/utils";
import { useOpenInPreferredEditor } from "../editorPreferences";
import {
  collectWrappedTerminalLinkLine,
  extractTerminalLinks,
  fileUrlToPath,
  findTerminalPathLinkAtCell,
  isNetworkPath,
  isTerminalLinkActivation,
  resolvePathLinkTarget,
  resolveWrappedTerminalLinkRange,
  type TerminalPathLinkCellHit,
  terminalLinkLabelShowsUri,
  terminalPreviewFilePath,
  wrappedTerminalLinkRangeIntersectsBufferLine,
} from "../terminal-links";
import { resolveWorkspaceRelativeFilePath } from "./files/fileContextMenu.logic";
import {
  isContextMenuKeyboardShortcut,
  useWorkspaceFileContextMenu,
} from "./files/useWorkspaceFileContextMenu";
import {
  isDiffToggleShortcut,
  isTerminalClearShortcut,
  isTerminalCloseShortcut,
  isTerminalNewShortcut,
  isTerminalSplitShortcut,
  isTerminalSplitVerticalShortcut,
  isTerminalNewCenterShortcut,
  terminalClipboardShortcut,
  terminalDeleteShortcutData,
  terminalNavigationShortcutData,
  terminalNewlineShortcutData,
} from "../keybindings";
import { MAX_TERMINALS_PER_GROUP, type ThreadTerminalGroup } from "../types";
import { registerTerminalEditActions } from "./files/editMenuHistory";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { readLocalApi } from "~/localApi";
import { useAttachedTerminalSession } from "../state/terminalSessions";
import { serverEnvironment } from "../state/server";
import { usePrimaryEnvironmentId } from "../state/environments";
import { previewEnvironment } from "../state/preview";
import { terminalEnvironment } from "../state/terminal";
import { assetEnvironment } from "../state/assets";
import { readPreparedConnection } from "../state/session";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";
import { openLink } from "~/browser/openLink";
import { showFileOutsideWorkspaceNotice, showPreviewFailedNotice } from "~/browser/linkNotices";
import { openFileInPreview } from "~/browser/openFileInPreview";
import { canPreviewAnyUrlInRuntime } from "~/previewStateStore";
import { createTerminalOutputSink } from "./terminalOutputSink";
import {
  createTerminalFollowOutput,
  observeTerminalDrawing,
  observeTerminalUserScroll,
  syncXtermScrollArea,
} from "./terminalFollowOutput";
import { installTerminalReplyGuard } from "./terminalReplyGuard";
import {
  isTerminalSizingMinimum,
  proposeTerminalDimensions,
  registerTerminalSizeReader,
  remeasureTerminalCharSize,
  terminalHostHasArea,
} from "./terminalSizing";
import { activateTerminalUnicode, TERMINAL_BASE_OPTIONS } from "./terminalUnicode";
import {
  readTerminalSizeDiagnostics,
  recordTerminalSizeDiagnostic,
  setTerminalSizeDiagnosticsEnabled,
  terminalSizeDiagnosticsEnabled,
  type TerminalSizeDiagnosticRecord,
  type TerminalSizeDiagnosticTrigger,
} from "./terminalSizeDiagnostics";
import {
  answersTerminalQueries,
  isUnownedUntilUsed,
  shouldClaimTerminalSize,
  terminalDimensionsEqual,
  terminalSizesEqual,
  hasForeignTerminalSizeOwner,
  shouldShowTerminalSizeNotice,
  terminalMirrorScale,
  type TerminalDimensions,
  type TerminalSizeTrigger,
} from "./terminalSizePolicy";
import { observeCanvasDevicePixelSize } from "./terminalDevicePixelCorrection";
import {
  loadTerminalWebglAddon,
  resizeWebglCanvasBackingStore,
  webglCanvasFrom,
  webglContextFrom,
  type WebglAddonInstance,
} from "./terminalWebgl";
import { useAtomCommand } from "../state/use-atom-command";
import { useEnvironmentSettings, usePrimarySettings } from "../hooks/useSettings";
import { useTheme } from "../hooks/useTheme";
import { useThemeLibrary } from "../themes/customThemes";
import { ensureBundledTerminalFontLoaded, resolveTerminalFontFamily } from "../lib/terminalFont";
import {
  mergeTerminalSpawnEnv,
  resolveTerminalThemeMode,
  isBuiltinTerminalPalette,
  resolveTerminalPalette,
  retainTerminalLaunchTheme,
  terminalAnsiColors,
  terminalExtendedAnsiPalette,
  usesPersistentWindowsConsoleTheme,
  type TerminalLaunchThemeState,
  type TerminalPalette,
  type TerminalThemeMode,
} from "./terminalTheme";
import { ProviderTerminalActivityDock } from "./activity/ProviderTerminalActivityDock";
import { TerminalSendComposer } from "./sendToAgent/TerminalSendComposer";
import { terminalBufferText, type TerminalOutputText } from "./sendToAgent/terminalSource.logic";

const terminalInputRegistry = createTerminalInputSchedulerRegistry();
const terminalInputBindings = new Map<string, TerminalInputBinding>();
// Retain dismissal across renderer/component remounts; terminal retirement
// releases it alongside the retained input resources below.
const dismissedTerminalSizes = new Map<string, TerminalSize>();
const TERMINAL_WRITE_INTERRUPTED = Symbol("terminal-write-interrupted");
type WebglFailureStage =
  | "context lost"
  | "import failed"
  | "addon creation failed"
  | "addon load failed";
// A developer turns the size record on and reads it from the console (#348).
if (import.meta.env.DEV && typeof window !== "undefined") {
  (window as { __bibcodeTerminalSizeDiagnostics?: unknown }).__bibcodeTerminalSizeDiagnostics = {
    enable: setTerminalSizeDiagnosticsEnabled,
    read: readTerminalSizeDiagnostics,
  };
}

interface TerminalInputBinding {
  renderer: {
    readonly owner: object;
    readonly terminal: Terminal;
    readonly onInputError: (message: string | null) => void;
  } | null;
  write:
    | ((
        data: string,
        fallbackError: string,
        origin: TerminalInputSchedulerOrigin,
        encoding?: TerminalInputEncoding,
      ) => Promise<TerminalInputSendResult>)
    | null;
  ordered: boolean;
  generation: number;
  attachment: { readonly runtime: object; readonly generation: number } | null;
  error: string | null;
  resetInput: (() => void) | null;
  readonly pendingFallbacks: Array<{
    remaining: number;
    message: string;
    notified?: boolean;
    onWriteError?: ((error: unknown) => void) | undefined;
  }>;
}

interface WebglContextLossDisposable {
  dispose(): void;
}

interface WebglLifecycle {
  readonly terminal: Terminal;
  readonly disposed: boolean;
  setContextLossDisposable(disposable: WebglContextLossDisposable): void;
  setDevicePixelDisposable(disposable: WebglContextLossDisposable): void;
  dispose(): void;
}

interface WebglLoseContextExtension {
  loseContext(): void;
}

function createWebglLifecycle(addon: WebglAddonInstance, terminal: Terminal): WebglLifecycle {
  let disposed = false;
  let contextLossDisposable: WebglContextLossDisposable | null = null;
  let devicePixelDisposable: WebglContextLossDisposable | null = null;

  return {
    terminal,
    get disposed() {
      return disposed;
    },
    setContextLossDisposable(disposable) {
      if (disposed) {
        try {
          disposable.dispose();
        } catch {
          // Best-effort listener cleanup must not make the terminal unusable.
        }
        return;
      }
      contextLossDisposable = disposable;
    },
    setDevicePixelDisposable(disposable) {
      if (disposed) {
        try {
          disposable.dispose();
        } catch {
          // Best-effort listener cleanup must not make the terminal unusable.
        }
        return;
      }
      devicePixelDisposable = disposable;
    },
    dispose() {
      if (disposed) return;
      disposed = true;

      const context = webglContextFrom(addon);

      try {
        devicePixelDisposable?.dispose();
      } catch {
        // Our own observer; never block the addon's teardown on it.
      }
      devicePixelDisposable = null;

      try {
        contextLossDisposable?.dispose();
      } catch {
        // The addon owns this registration too; continue with renderer cleanup.
      }
      contextLossDisposable = null;

      try {
        addon.dispose();
      } catch {
        // Falling back must remain safe even if a partially activated addon throws.
      }

      try {
        (
          context?.getExtension("WEBGL_lose_context") as WebglLoseContextExtension | null
        )?.loseContext();
      } catch {
        // Context release is best effort because this is an implementation detail.
      }
    },
  };
}

/** Retire the retained input binding and size-notice dismissal together. */
export function releaseTerminalUiResources(
  environmentId: string,
  threadId: string,
  terminalId: string,
): void {
  const key = terminalInputKey(environmentId, threadId, terminalId);
  const binding = terminalInputBindings.get(key);
  terminalInputRegistry.release(key);
  if (binding) {
    binding.renderer = null;
    binding.write = null;
    binding.pendingFallbacks.length = 0;
  }
  terminalInputBindings.delete(key);
  dismissedTerminalSizes.delete(key);
}

function atomCommandTerminalInputResult(
  result: AtomCommandResult<unknown, unknown>,
  fallbackError: string,
): TerminalInputSendResult {
  if (result._tag === "Success") {
    return { ok: true };
  }
  if (isAtomCommandInterrupted(result)) {
    return { ok: false, error: TERMINAL_WRITE_INTERRUPTED };
  }
  const error = squashAtomCommandFailure(result);
  return {
    ok: false,
    error: error instanceof Error ? error : new Error(fallbackError),
  };
}

function createTerminalInputWriter<A, E>(input: {
  readonly environmentId: ScopedThreadRef["environmentId"];
  readonly threadId: ThreadId;
  readonly terminalId: string;
  readonly run: (request: {
    readonly environmentId: ScopedThreadRef["environmentId"];
    readonly input: {
      readonly threadId: ThreadId;
      readonly terminalId: string;
      readonly data: string;
      readonly userInputClaim?: string | null;
      readonly encoding?: TerminalInputEncoding;
    };
  }) => Promise<AtomCommandResult<A, E>>;
}): NonNullable<TerminalInputBinding["write"]> {
  const { environmentId, threadId, terminalId, run } = input;
  return async (data, fallbackError, origin, encoding) => {
    const result = await run({
      environmentId,
      input: {
        threadId,
        terminalId,
        data,
        ...(origin === undefined ? {} : { userInputClaim: origin }),
        ...(encoding === "base64" ? { encoding } : {}),
      },
    });
    return atomCommandTerminalInputResult(result, fallbackError);
  };
}

export function enqueueTerminalInput<A, E>(input: {
  readonly environmentId: string;
  readonly threadId: string;
  readonly terminalId: string;
  readonly data: string;
  readonly fallbackError: string;
  readonly write: (
    data: string,
    origin?: string | null,
    encoding?: TerminalInputEncoding,
  ) => Promise<AtomCommandResult<A, E>>;
  readonly onWriteError?: ((error: unknown) => void) | undefined;
}): void {
  if (input.data.length === 0) return;
  const inputKey = terminalInputKey(input.environmentId, input.threadId, input.terminalId);
  const { binding, scheduler } = acquireTerminalInputBinding(inputKey);
  if (binding.ordered && binding.error !== null) {
    try {
      input.onWriteError?.(new Error(binding.error));
    } catch {
      // Failure observers are isolated from input admission.
    }
    return;
  }
  // A mounted renderer's writer keeps marking who produced its input (#348).
  // When detached, preserve queued frames' origin and binary encoding so an unmounted
  // renderer's queued mouse report is never flushed as literal base64 text (#461).
  if (binding.renderer === null) {
    binding.write = async (data, fallbackError, origin, encoding) =>
      atomCommandTerminalInputResult(await input.write(data, origin, encoding), fallbackError);
  }
  binding.pendingFallbacks.push({
    remaining: input.data.length,
    message: input.fallbackError,
    onWriteError: input.onWriteError,
  });
  scheduler.enqueue(input.data);
}

const isTerminalImagePasteMimeType = Schema.is(TerminalImagePasteMimeType);

/**
 * Escapes a server path so a CLI that tokenizes pasted text (Codex, Claude Code)
 * sees one path: backslash escapes on POSIX hosts, quotes on Windows.
 */
export function quoteTerminalPastePath(path: string, os: string | undefined): string {
  if ((os === "windows" ? /^[\w./:\\-]+$/ : /^[\w./:-]+$/).test(path)) return path;
  return os === "windows" ? `"${path}"` : path.replace(/[^\w./-]/g, "\\$&");
}

const LINK_TARGET_LABEL_LENGTH = 80;
// The fallback context menu right-truncates near 24rem, so the host's owning domain (its end)
// must land early in the label.
const LINK_TARGET_HOST_LENGTH = 32;

/**
 * Origin and path of a link target for a confirmation label, about 80 characters. A long host
 * keeps its end, which names the domain's owner; the path is shortened to fit.
 */
function describeLinkTarget(uri: string): string {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return uri.length > LINK_TARGET_LABEL_LENGTH
      ? `${uri.slice(0, LINK_TARGET_LABEL_LENGTH - 1)}…`
      : uri;
  }
  const host =
    url.host.length > LINK_TARGET_HOST_LENGTH
      ? `…${url.host.slice(-(LINK_TARGET_HOST_LENGTH - 1))}`
      : url.host;
  const origin = `${url.protocol}//${host}`;
  const pathRoom = LINK_TARGET_LABEL_LENGTH - origin.length;
  const path = url.pathname;
  return path.length <= pathRoom
    ? origin + path
    : `${origin}${path.slice(0, Math.max(0, pathRoom - 1))}…`;
}

function writeSystemMessage(terminal: Terminal, message: string): void {
  terminal.write(`\r\n[terminal] ${message}\r\n`);
}

/**
 * Copies with execCommand, which WebKit runs only on a DOM selection; xterm
 * uses this same textarea for its native right-click copy handling. Pending
 * textarea input is restored afterwards.
 */
function copyThroughTextarea(terminal: Terminal, text: string): boolean {
  const textarea = terminal.textarea;
  if (!textarea) return false;
  const { value, selectionStart, selectionEnd, selectionDirection } = textarea;
  try {
    textarea.value = text;
    textarea.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.value = value;
    textarea.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
  }
}

/**
 * The native menu resolves after the click's user activation may have lapsed, so a missing or
 * rejected clipboard write falls back to execCommand; a final failure prints the link to copy.
 */
async function copyLinkText(
  terminal: Terminal,
  uri: string,
  isCurrent: () => boolean,
): Promise<void> {
  try {
    await writeTextToClipboard(uri, "link");
    return;
  } catch (error) {
    console.error(error);
    // A closed or retargeted viewport must not steal focus for a stale copy.
    if (!isCurrent() || copyThroughDetachedTextarea(uri)) return;
  }
  writeSystemMessage(terminal, `Couldn't copy the link: ${uri}`);
}

/**
 * execCommand copy from a textarea outside the terminal: xterm's own `copy` listener would
 * replace the payload with its selection if the terminal's textarea were used.
 */
function copyThroughDetachedTextarea(text: string): boolean {
  // Focus may have moved to another pane while the menu or clipboard was pending; give it back.
  const previousFocus = document.activeElement;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.readOnly = true;
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.append(textarea);
  try {
    textarea.focus();
    textarea.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.remove();
    if (previousFocus instanceof HTMLElement) previousFocus.focus();
  }
}

function acquireTerminalInputBinding(inputKey: string): {
  readonly binding: TerminalInputBinding;
  readonly scheduler: TerminalInputScheduler;
} {
  let binding = terminalInputBindings.get(inputKey);
  if (!binding) {
    binding = {
      renderer: null,
      write: null,
      ordered: false,
      generation: 0,
      attachment: null,
      error: null,
      resetInput: null,
      pendingFallbacks: [],
    };
    terminalInputBindings.set(inputKey, binding);
  }

  const keyedBinding = binding;
  const scheduler = terminalInputRegistry.acquire(inputKey, () => {
    const rawScheduler = createTerminalInputScheduler({
      maxInFlight: () => (keyedBinding.ordered ? 16 : 1),
      maxFrameBytes: 16 * 1024,
      maxPendingBytes: 1024 * 1024,
      stopOnError: () => keyedBinding.ordered,
      onReset: () => keyedBinding.resetInput?.(),
      send: async (data, origin, encoding) => {
        const generation = keyedBinding.generation;
        let remaining = data.length;
        let fallbackError = "Terminal write failed";
        let hasFallback = false;
        const consumedFallbacks = new Set<(typeof keyedBinding.pendingFallbacks)[number]>();
        const notifyFallbackFailures = (error: unknown) => {
          if (error === TERMINAL_WRITE_INTERRUPTED || generation !== keyedBinding.generation)
            return;
          const affectedFallbacks = new Set([
            ...consumedFallbacks,
            ...keyedBinding.pendingFallbacks,
          ]);
          for (const fallback of affectedFallbacks) {
            if (fallback.notified) continue;
            fallback.notified = true;
            try {
              fallback.onWriteError?.(error);
            } catch {
              // Failure observers must not break scheduler cleanup.
            }
          }
        };
        while (remaining > 0 && keyedBinding.pendingFallbacks.length > 0) {
          const pendingFallback = keyedBinding.pendingFallbacks[0]!;
          consumedFallbacks.add(pendingFallback);
          if (!hasFallback) {
            fallbackError = pendingFallback.message;
            hasFallback = true;
          }
          const consumed = Math.min(remaining, pendingFallback.remaining);
          pendingFallback.remaining -= consumed;
          remaining -= consumed;
          if (pendingFallback.remaining === 0) {
            keyedBinding.pendingFallbacks.shift();
          }
        }

        const write = keyedBinding.write;
        if (!write) {
          const error = new Error(fallbackError);
          notifyFallbackFailures(error);
          return { ok: false, error };
        }
        let result: TerminalInputSendResult;
        try {
          result = await write(data, fallbackError, origin, encoding);
        } catch (error) {
          notifyFallbackFailures(error);
          throw error;
        }
        if (!result.ok) {
          notifyFallbackFailures(result.error);
        }
        return result;
      },
      onWriteError: (error) => {
        for (const fallback of keyedBinding.pendingFallbacks) {
          if (fallback.notified || error === TERMINAL_WRITE_INTERRUPTED) continue;
          fallback.notified = true;
          try {
            fallback.onWriteError?.(error);
          } catch {
            // Failure observers must not break scheduler cleanup.
          }
        }
        keyedBinding.pendingFallbacks.length = 0;
        if (keyedBinding.ordered) {
          keyedBinding.error =
            error instanceof Error ? error.message : "Terminal input was interrupted.";
          keyedBinding.renderer?.onInputError(keyedBinding.error);
        }
        if (error === TERMINAL_WRITE_INTERRUPTED) return;
        const active = keyedBinding.renderer?.terminal;
        if (!active) return;
        writeSystemMessage(
          active,
          error instanceof Error ? error.message : "Terminal write failed",
        );
      },
    });

    return {
      enqueue: (data, origin, encoding) => rawScheduler.enqueue(data, origin, encoding),
      reserve: (origin) => rawScheduler.reserve(origin),
      reset: () => {
        keyedBinding.generation += 1;
        keyedBinding.error = null;
        keyedBinding.renderer?.onInputError(null);
        keyedBinding.pendingFallbacks.length = 0;
        rawScheduler.reset();
      },
      pendingLength: () => rawScheduler.pendingLength(),
      isDraining: () => rawScheduler.isDraining(),
    };
  });

  return { binding: keyedBinding, scheduler };
}

/** Events on a terminal's mount that only a user produces; their input counts as use (#348). */
const TERMINAL_USER_INPUT_EVENTS = [
  "keydown",
  "paste",
  "compositionstart",
  "compositionupdate",
  "compositionend",
  "input",
  "pointerdown",
  "pointerup",
  "wheel",
] as const;
/** How long after a user event the terminal's input still counts as that user's. */
const TERMINAL_USER_INPUT_WINDOW_MS = 500;
const TERMINAL_FOCUS_IN_REPORT = "\u001b[I";
const TERMINAL_FOCUS_OUT_REPORT = "\u001b[O";
const BRACKETED_PASTE_START = "\u001b[200~";
const BRACKETED_PASTE_END = "\u001b[201~";

/**
 * Linear O(n) stack sanitizer that removes every occurrence of `\x1b[201~`, including newly
 * formed delimiters created when removing an inner `\x1b[201~` joins adjacent text
 * (e.g. `\x1b[20\x1b[201~1~`). Guarantees the returned string contains zero `\x1b[201~`.
 */
function stripBracketedPasteEnd(text: string): string {
  if (!text.includes(BRACKETED_PASTE_END)) return text;
  const endLen = BRACKETED_PASTE_END.length;
  const out: string[] = [];
  for (let index = 0; index < text.length; index += 1) {
    out.push(text[index]!);
    if (out.length >= endLen && out[out.length - 1] === "~") {
      let matches = true;
      for (let offset = 0; offset < endLen; offset += 1) {
        if (out[out.length - endLen + offset] !== BRACKETED_PASTE_END[offset]) {
          matches = false;
          break;
        }
      }
      if (matches) {
        out.length -= endLen;
      }
    }
  }
  return out.join("");
}

/**
 * Prepares a plain-text clipboard paste for an Antigravity AI Terminal (#431).
 *
 * Strips embedded `\x1b[201~` sequences (including nested/join-forming sequences) before either
 * wrapping path so clipboard text cannot prematurely close a bracketed-paste envelope (xterm.js's
 * built-in Clipboard handler does not strip `\x1b[201~`). When `bracketedPasteMode` is off and the
 * paste is multi-line, normalizes line endings to `\r` and wraps in a single `\x1b[200~...\x1b[201~`
 * envelope. Returns `null` when xterm's default paste handler should run untouched.
 */
export function prepareAntigravityTextPaste(
  text: string,
  bracketedPasteMode: boolean,
): string | null {
  const hasEmbeddedEnd = text.includes(BRACKETED_PASTE_END);
  const isMultiLine = text.includes("\n") || text.includes("\r");
  if (!hasEmbeddedEnd && (bracketedPasteMode || !isMultiLine)) {
    return null;
  }
  const sanitized = hasEmbeddedEnd ? stripBracketedPasteEnd(text) : text;
  if (sanitized.length === 0) {
    return "";
  }
  const normalized = sanitized.replace(/\r\n|\n/g, "\r");
  if (bracketedPasteMode || isMultiLine) {
    return `${BRACKETED_PASTE_START}${normalized}${BRACKETED_PASTE_END}`;
  }
  return normalized;
}

/**
 * How long a mount must hold its size before an automatic size claim (layout, attach) is
 * sent. A panel opening, collapsing or being dragged passes through a few pixels on the way,
 * which would size the program to 2 columns; a small panel that holds still is claimed (#348).
 */
export const TERMINAL_AUTOMATIC_CLAIM_SETTLE_MS = 100;
/**
 * The longest an automatic claim waits for a mount that keeps changing size. An owner is not
 * scaled, so its box cuts off the rows it no longer fits until a claim lands (#348).
 */
export const TERMINAL_AUTOMATIC_CLAIM_MAX_WAIT_MS = 500;

/** Backoff for retrying a failed final resize; bounded so a dead link cannot spin. */
const TERMINAL_RESIZE_RETRY_DELAYS_MS = [250, 1_000, 4_000] as const;

/** A claim the server applied or already held, waiting for its ordered `resized` (#348). */
interface TerminalClaimAcknowledgement {
  readonly request: TerminalSize;
  readonly sequence: number;
  readonly generation: TerminalResizeResult["generation"];
}

/**
 * Whether an applied size is the acknowledgement, or later: the server publishes it at the
 * answer's sequence, behind the output queued before it. A size of another process ends the
 * wait, as does one without a position, which an older server sends.
 */
function sizePositionReaches(
  position: TerminalSizePosition,
  acknowledgement: TerminalClaimAcknowledgement,
): boolean {
  if (position.sequence === undefined) return true;
  const { generation } = acknowledgement;
  if (
    generation !== null &&
    position.generation !== undefined &&
    (generation.boot !== position.generation.boot ||
      generation.process !== position.generation.process)
  ) {
    return true;
  }
  return position.sequence >= acknowledgement.sequence;
}

export function fitTerminalSafely(fitAddon: FitAddon): boolean {
  try {
    fitAddon.fit();
    return true;
  } catch {
    return false;
  }
}

export function runtimeEnvSignature(runtimeEnv: Record<string, string> | undefined): string {
  if (!runtimeEnv) return "";
  return JSON.stringify(
    Object.entries(runtimeEnv)
      .filter(([key, value]) => key.length > 0 && typeof value === "string")
      .sort(([leftKey], [rightKey]) => leftKey.localeCompare(rightKey)),
  );
}

export function resolveTerminalDocumentVisibility(
  visibilityState: DocumentVisibilityState,
  desktopUiAutomation: boolean,
): boolean {
  return desktopUiAutomation || visibilityState === "visible";
}

function isDocumentVisible(): boolean {
  return (
    typeof document === "undefined" ||
    resolveTerminalDocumentVisibility(
      document.visibilityState,
      import.meta.env.VITE_BIBCODE_DESKTOP_E2E === "1",
    )
  );
}

export function normalizeComputedColor(value: string | null | undefined, fallback: string): string {
  const normalizedValue = value?.trim().toLowerCase();
  if (
    !normalizedValue ||
    normalizedValue === "transparent" ||
    normalizedValue === "rgba(0, 0, 0, 0)" ||
    normalizedValue === "rgba(0 0 0 / 0)"
  ) {
    return fallback;
  }
  return value ?? fallback;
}

function terminalThemesEqual(left: ITheme, right: ITheme): boolean {
  const keys = new Set([...Object.keys(left), ...Object.keys(right)] as Array<keyof ITheme>);
  for (const key of keys) {
    // `extendedAnsi` is a freshly built array on every theme compose, so an
    // identity check would report a change on each call and rebuild the glyph
    // atlas for nothing. Compare it by value.
    if (key === "extendedAnsi") {
      const leftPalette = left.extendedAnsi;
      const rightPalette = right.extendedAnsi;
      if (leftPalette === rightPalette) continue;
      if (
        leftPalette === undefined ||
        rightPalette === undefined ||
        leftPalette.length !== rightPalette.length ||
        leftPalette.some((color, index) => color !== rightPalette[index])
      ) {
        return false;
      }
      continue;
    }
    if (left[key] !== right[key]) return false;
  }
  return true;
}

function repaintTerminalTheme(
  terminal: Terminal,
  resolvedTheme: TerminalThemeMode,
  mountElement: HTMLElement | null,
  palette: TerminalPalette | undefined,
  appThemeIsBuiltin: boolean,
): void {
  const nextTheme = terminalThemeFromApp(resolvedTheme, mountElement, palette, appThemeIsBuiltin);
  const currentTheme = terminal.options.theme;
  if (currentTheme && terminalThemesEqual(currentTheme, nextTheme)) return;
  terminal.options.theme = nextTheme;
  terminal.refresh(0, terminal.rows - 1);
}

/**
 * `appThemeIsBuiltin` is true while the app shows built-in Light or Dark. Only then does a
 * built-in palette take the app's panel surfaces, as it always has; under a custom app theme it
 * keeps the built-in colors the shell is told about (R51).
 */
export function terminalThemeFromApp(
  resolvedTheme: TerminalThemeMode,
  mountElement: HTMLElement | null | undefined,
  palette: TerminalPalette | undefined,
  appThemeIsBuiltin: boolean,
): ITheme {
  // A theme's own terminal colors (preference "Follow app theme"), as the session launched them.
  // A running session keeps them in their own mode whatever the app shows now (R51).
  if (palette && !isBuiltinTerminalPalette(palette)) {
    const paletteDark = palette.mode === "dark";
    return {
      background: palette.background,
      foreground: palette.foreground,
      extendedAnsi: terminalExtendedAnsiPalette(palette.mode),
      cursor: palette.cursor,
      selectionBackground: palette.selectionBackground,
      selectionForeground: palette.selectionForeground,
      scrollbarSliderBackground: paletteDark ? "rgba(255, 255, 255, 0.1)" : "rgba(0, 0, 0, 0.15)",
      scrollbarSliderHoverBackground: paletteDark
        ? "rgba(255, 255, 255, 0.18)"
        : "rgba(0, 0, 0, 0.25)",
      scrollbarSliderActiveBackground: paletteDark
        ? "rgba(255, 255, 255, 0.22)"
        : "rgba(0, 0, 0, 0.3)",
      ...palette.ansi,
    };
  }
  const isDark = resolvedTheme === "dark";
  const fallbackBackground = isDark ? "rgb(14, 18, 24)" : "rgb(255, 255, 255)";
  const fallbackForeground = isDark ? "rgb(237, 241, 247)" : "rgb(28, 33, 41)";
  const panelSurface =
    mountElement?.closest(".thread-terminal-panel") ??
    document.querySelector(".thread-terminal-panel") ??
    document.body;
  const panelStyles = getComputedStyle(panelSurface);
  const bodyStyles = getComputedStyle(document.body);
  const requestedThemeMatchesDocument =
    appThemeIsBuiltin && document.documentElement.classList.contains("dark") === isDark;
  const background = requestedThemeMatchesDocument
    ? normalizeComputedColor(
        panelStyles.backgroundColor,
        normalizeComputedColor(bodyStyles.backgroundColor, fallbackBackground),
      )
    : fallbackBackground;
  const foreground = requestedThemeMatchesDocument
    ? normalizeComputedColor(
        panelStyles.color,
        normalizeComputedColor(bodyStyles.color, fallbackForeground),
      )
    : fallbackForeground;

  if (isDark) {
    return {
      background,
      foreground,
      extendedAnsi: terminalExtendedAnsiPalette("dark"),
      cursor: "rgb(180, 203, 255)",
      selectionBackground: "rgba(180, 203, 255, 0.25)",
      scrollbarSliderBackground: "rgba(255, 255, 255, 0.1)",
      scrollbarSliderHoverBackground: "rgba(255, 255, 255, 0.18)",
      scrollbarSliderActiveBackground: "rgba(255, 255, 255, 0.22)",
      ...terminalAnsiColors("dark"),
    };
  }

  return {
    background,
    foreground,
    extendedAnsi: terminalExtendedAnsiPalette("light"),
    cursor: "rgb(38, 56, 78)",
    selectionBackground: "rgba(37, 63, 99, 0.2)",
    scrollbarSliderBackground: "rgba(0, 0, 0, 0.15)",
    scrollbarSliderHoverBackground: "rgba(0, 0, 0, 0.25)",
    scrollbarSliderActiveBackground: "rgba(0, 0, 0, 0.3)",
    ...terminalAnsiColors("light"),
  };
}

export function getTerminalSelectionRect(mountElement: HTMLElement): DOMRect | null {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
    return null;
  }

  const range = selection.getRangeAt(0);
  const commonAncestor = range.commonAncestorContainer;
  const selectionRoot =
    commonAncestor instanceof Element ? commonAncestor : commonAncestor.parentElement;
  if (!(selectionRoot instanceof Element) || !mountElement.contains(selectionRoot)) {
    return null;
  }

  const rects = Array.from(range.getClientRects()).filter(
    (rect) => rect.width > 0 || rect.height > 0,
  );
  if (rects.length > 0) {
    return rects[rects.length - 1] ?? null;
  }

  const boundingRect = range.getBoundingClientRect();
  return boundingRect.width > 0 || boundingRect.height > 0 ? boundingRect : null;
}

export function resolveTerminalSelectionActionPosition(options: {
  bounds: { left: number; top: number; width: number; height: number };
  selectionRect: { right: number; bottom: number } | null;
  pointer: { x: number; y: number } | null;
  viewport?: { width: number; height: number } | null;
}): { x: number; y: number } {
  const { bounds, selectionRect, pointer, viewport } = options;
  const viewportWidth =
    viewport?.width ??
    (typeof window === "undefined" ? bounds.left + bounds.width + 8 : window.innerWidth);
  const viewportHeight =
    viewport?.height ??
    (typeof window === "undefined" ? bounds.top + bounds.height + 8 : window.innerHeight);
  const panelLeft = Math.round(bounds.left);
  const panelTop = Math.round(bounds.top);
  const panelRight = Math.round(bounds.left + bounds.width);
  const panelBottom = Math.round(bounds.top + bounds.height);
  const preferredX =
    selectionRect !== null
      ? Math.round(selectionRect.right)
      : pointer === null
        ? Math.round(bounds.left + bounds.width - 140)
        : Math.max(panelLeft, Math.min(Math.round(pointer.x), panelRight));
  const preferredY =
    selectionRect !== null
      ? Math.round(selectionRect.bottom + 4)
      : pointer === null
        ? Math.round(bounds.top + 12)
        : Math.max(panelTop, Math.min(Math.round(pointer.y), panelBottom));
  return {
    x: Math.max(8, Math.min(preferredX, Math.max(viewportWidth - 8, 8))),
    y: Math.max(8, Math.min(preferredY, Math.max(viewportHeight - 8, 8))),
  };
}

interface TerminalViewportProps {
  threadRef: ScopedThreadRef;
  threadId: ThreadId;
  terminalId: string;
  terminalLabel: string;
  cwd: string;
  worktreePath?: string | null;
  runtimeEnv?: Record<string, string>;
  command?: TerminalLaunchCommand;
  /** Live summary fallback for provider terminals revealed by ID without a launch descriptor (#431). */
  driverKind?: ProviderDriverKind | null;
  /** True while an ID-only reveal is still waiting for its live summary metadata (#431). */
  driverKindPending?: boolean;
  /** Marks the session as a host thread's center panel so other clients adopt it. */
  centerPanel?: boolean;
  visible: boolean;
  onSessionExited: () => void;
  onAddTerminalContext: (selection: TerminalContextSelection) => void;
  /** False when no chat owns the terminal: no Add to chat, and links open without one. */
  chatThread?: boolean;
  /** False when the terminal has no project workspace (e.g. standalone ServerTerminalPanel). */
  hasWorkspace?: boolean;
  /** The session exists already: attach to it and never start one (no working directory). */
  attachOnly?: boolean;
  focusRequestId: number;
  autoFocus: boolean;
  keybindings: ResolvedKeybindingsConfig;
  workspaceUnavailable?: string | null;
  /** Reports how to read this terminal's current selection, and null when it goes away. */
  onSelectionReaderChange?: (terminalId: string, read: (() => string) | null) => void;
  /** Reports how to read this terminal's rendered text, and null when it goes away. */
  onBufferReaderChange?: (
    terminalId: string,
    read: (() => TerminalOutputText | null) | null,
  ) => void;
  /** Reports the element that holds this terminal's focus, and null when it goes away. */
  onFocusTargetChange?: (terminalId: string, target: (() => HTMLElement | null) | null) => void;
}

interface TerminalLaunchLocation {
  readonly cwd: string;
  readonly worktreePath?: string | null;
  readonly runtimeEnv?: Record<string, string>;
}

interface CodexThemeRestartRequest {
  readonly id: number;
  readonly sourceGeneration: number;
  readonly targetTheme: TerminalThemeMode;
  readonly phase: "submitting" | "awaiting-generation";
}

interface CodexThemeRestartError {
  readonly generation: number;
  readonly targetTheme: TerminalThemeMode;
  readonly message: string;
}

export function TerminalViewport({
  threadRef,
  threadId,
  terminalId,
  terminalLabel,
  cwd,
  worktreePath,
  runtimeEnv,
  command,
  driverKind = null,
  driverKindPending = false,
  centerPanel = false,
  visible,
  onSessionExited,
  onAddTerminalContext,
  chatThread = true,
  hasWorkspace = chatThread,
  attachOnly = false,
  focusRequestId,
  autoFocus,
  keybindings,
  workspaceUnavailable = null,
  onSelectionReaderChange,
  onBufferReaderChange,
  onFocusTargetChange,
}: TerminalViewportProps) {
  const { resolvedTheme: appTheme, resolvedThemeId } = useTheme();
  const terminalThemePreference = usePrimarySettings(
    (settings) => settings.terminalThemePreference,
  );
  // The terminal surface owns its theme. Provider TUIs paint their own dark
  // panels with hardcoded 256-colour indices and never ask the terminal what
  // colours it uses, so a light terminal renders those panels as dark blocks.
  // Everything downstream — the xterm theme and the OSC colours the PTY reports
  // to providers — is derived from this, never from the app theme directly.
  const resolvedTheme = resolveTerminalThemeMode(terminalThemePreference, appTheme);
  // The library snapshot changes when a theme with the same id is saved with new colors.
  const { themes } = useThemeLibrary();
  const activeTheme =
    themes.find((theme) => theme.id === resolvedThemeId) ??
    themes.find((theme) => theme.id === appTheme)!;
  const terminalPalette = useMemo(
    () => resolveTerminalPalette(terminalThemePreference, activeTheme),
    [activeTheme, terminalThemePreference],
  );
  const containerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const environmentId = threadRef.environmentId;
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const orderedInput = serverConfig?.environment.capabilities?.terminalOrderedInput === true;
  const sizeOwnership = serverConfig?.environment.capabilities?.terminalSizeOwnership === true;
  // The server tells a user's input from the terminal's own replies (#348).
  const userInputClaim =
    sizeOwnership && serverConfig?.environment.capabilities?.terminalUserInputClaim === true;
  // A released size waits for a window to be used only on a server that says it hands over.
  const sizeHandOver =
    sizeOwnership && serverConfig?.environment.capabilities?.terminalSizeHandOver === true;
  const terminalTargetKey = terminalInputKey(environmentId, threadId, terminalId);
  // One claim for this viewport's renderers: a renderer recreated when the window is hidden
  // and shown is the same window to the server, which gives a returning owner its size back.
  // Another viewport of the terminal in this window has its own claim (#348).
  const [viewportSizeClaim] = useState(randomUUID);
  const [rendererAttachmentInput, setRendererAttachmentInput] = useState<{
    readonly target: string;
    readonly sizeClaim: string;
    readonly sizeOwnership: boolean;
    readonly dimensions: TerminalDimensions | null;
  } | null>(null);
  const readyRenderer =
    rendererAttachmentInput?.target === terminalTargetKey &&
    rendererAttachmentInput.sizeOwnership === sizeOwnership
      ? rendererAttachmentInput
      : null;
  // The size notice's scale (1 when the owner's grid fits unscaled), or null while hidden.
  const [mirroringSize, setMirroringSize] = useState<number | null>(null);
  // Fit to this window sent nothing: the server already kept this size (#348).
  const [fitKept, setFitKept] = useState(false);
  const rendererRef = useRef<{
    readonly sizeClaim: string;
    dismissSizeNotice(): void;
    /** Records a decision made outside the renderer; callers check diagnostics are on. */
    diagnose(
      trigger: TerminalSizeDiagnosticTrigger,
      repaint: TerminalSizeDiagnosticRecord["repaint"],
    ): void;
    fit(): void;
    /** The cell was measured again: automatic claims wait for it to settle. */
    cellChanged(): void;
    render(signal: TerminalRenderSignal, claimOnAttach: boolean, exited: boolean): void;
    size(trigger: TerminalSizeTrigger): void;
  } | null>(null);
  const [inputError, setInputError] = useState<string | null>(null);
  const [inputReattaching, setInputReattaching] = useState(false);
  // Send to agent reads the selection when the person chooses, without a re-render per change.
  useEffect(() => {
    if (!onSelectionReaderChange) return;
    onSelectionReaderChange(terminalId, () =>
      (terminalRef.current?.getSelection() ?? "").replace(/\r\n/g, "\n").replace(/^\n+|\n+$/g, ""),
    );
    return () => onSelectionReaderChange(terminalId, null);
  }, [onSelectionReaderChange, terminalId]);
  // Send to agent reads what the terminal shows, not the raw byte stream a repainting app garbles.
  useEffect(() => {
    if (!onBufferReaderChange) return;
    onBufferReaderChange(terminalId, () => {
      const terminal = terminalRef.current;
      return terminal === null || terminal === undefined
        ? null
        : terminalBufferText(terminal.buffer.active, {
            capacity: (terminal.options.scrollback ?? 0) + terminal.rows,
          });
    });
    return () => onBufferReaderChange(terminalId, null);
  }, [onBufferReaderChange, terminalId]);
  // Send to agent returns focus here when its preview closes. Focusing xterm's own textarea
  // writes nothing to the terminal.
  useEffect(() => {
    if (!onFocusTargetChange) return;
    onFocusTargetChange(terminalId, () => terminalRef.current?.textarea ?? null);
    return () => onFocusTargetChange(terminalId, null);
  }, [onFocusTargetChange, terminalId]);
  const [imagePastesPending, setImagePastesPending] = useState(0);
  const cancelImagePastesRef = useRef<() => void>(() => undefined);
  const openInPreferredEditor = useOpenInPreferredEditor(
    environmentId,
    serverConfig?.availableEditors ?? [],
  );
  const openTerminalPath = useEffectEvent((target: string) => openInPreferredEditor(target));
  const readWorkspaceUnavailable = useEffectEvent(() => workspaceUnavailable);
  const readHasThread = useEffectEvent(() => chatThread && threadRef.threadId.length > 0);
  const readChatThread = useEffectEvent(() => chatThread);
  const readHasWorkspace = useEffectEvent(() => hasWorkspace && workspaceUnavailable === null);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const isPrimaryEnvironment =
    typeof primaryEnvironmentId === "string" && primaryEnvironmentId === environmentId;
  const canUsePrimaryExternalActions = isPrimaryEnvironment && workspaceUnavailable === null;
  const readIsPrimaryEnvironment = useEffectEvent(() => canUsePrimaryExternalActions);
  const {
    showWorkspaceFileContextMenu,
    openFromKeyboard: openWorkspaceFileContextMenuFromKeyboard,
  } = useWorkspaceFileContextMenu({
    environmentId,
    threadRef: chatThread ? threadRef : null,
    workspaceRoot: hasWorkspace && workspaceUnavailable === null ? cwd : null,
    hasWorkspace: hasWorkspace && workspaceUnavailable === null,
    isPrimaryEnvironment: canUsePrimaryExternalActions,
    availableEditors: serverConfig?.availableEditors ?? [],
  });
  const runTerminalFileContextMenu = useEffectEvent(showWorkspaceFileContextMenu);
  const runTerminalFileContextMenuFromKeyboard = useEffectEvent(
    openWorkspaceFileContextMenuFromKeyboard,
  );
  const openPreview = useAtomCommand(previewEnvironment.open, {
    reportFailure: false,
  });
  const createAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
  });
  const openPreviewFile = useEffectEvent(async (absolutePath: string) => {
    const connection = readPreparedConnection(environmentId);
    if (!connection) return { ok: false as const, outside: false };
    const result = await openFileInPreview({
      threadRef,
      filePath: absolutePath,
      httpBaseUrl: connection.httpBaseUrl,
      createAssetUrl,
      openPreview,
    });
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return { ok: true as const };
    const error = squashAtomCommandFailure(result) as { readonly _tag?: string } | undefined;
    return { ok: false as const, outside: error?._tag === "AssetWorkspacePathValidationError" };
  });
  const routeTerminalUrl = useEffectEvent((url: string, invert: boolean) => {
    const outcome = openLink({
      url,
      threadRef: readHasThread() ? threadRef : null,
      environmentId,
      invert,
      openPreview,
      onError: (cause) => {
        const t = terminalRef.current;
        if (t)
          writeSystemMessage(t, cause instanceof Error ? cause.message : "Unable to open link");
      },
    });
    if (outcome !== "unavailable") return;
    const t = terminalRef.current;
    if (t) writeSystemMessage(t, "Opening links is unavailable in this browser.");
  });
  const openEditorPath = useEffectEvent((target: string) => {
    void (async () => {
      const result = await openTerminalPath(target);
      if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      const t = terminalRef.current;
      if (t) writeSystemMessage(t, error instanceof Error ? error.message : "Unable to open path");
    })();
  });
  const runTerminalWrite = useAtomCommand(terminalEnvironment.write, {
    reportFailure: false,
  });
  const runPrepareInput = useAtomCommand(terminalEnvironment.prepareInput, {
    reportFailure: false,
  });
  const runResetInput = useAtomCommand(terminalEnvironment.resetInput, { reportFailure: false });
  const runTerminalResize = useAtomCommand(terminalEnvironment.resize, {
    reportFailure: false,
  });
  const runReadTerminalSize = useAtomCommand(terminalEnvironment.readSize, {
    reportFailure: false,
  });
  const runTerminalRestart = useAtomCommand(terminalEnvironment.restart, {
    reportFailure: false,
  });
  const runStageImagePaste = useAtomCommand(terminalEnvironment.stageImagePaste, {
    reportFailure: false,
  });
  const stageImagePaste = useEffectEvent(
    (image: File, mimeType: TerminalImagePasteMimeType, signal: AbortSignal) =>
      serverConfig?.environment.capabilities?.terminalImagePaste === true
        ? runStageImagePaste(
            {
              environmentId,
              input: { file: image, name: image.name || "pasted-image", mimeType },
            },
            { signal },
          )
        : null,
  );
  const hasHandledExitRef = useRef(false);
  const selectionPointerRef = useRef<{ x: number; y: number } | null>(null);
  const selectionActionRequestIdRef = useRef(0);
  const selectionActionOpenRef = useRef(false);
  const keybindingsRef = useRef(keybindings);
  const inputSchedulerRef = useRef<TerminalInputScheduler | null>(null);
  const focusGenerationRef = useRef(0);
  const fulfilledFocusRequestIdRef = useRef<number | null>(null);
  const resizeRendererGenerationRef = useRef(0);
  const lastRequestedSizeRef = useRef<{
    readonly generation: number;
    readonly dimensions: TerminalDimensions;
  } | null>(null);
  const webglGenerationRef = useRef(0);
  const webglLifecycleRef = useRef<WebglLifecycle | null>(null);
  const webglFailedRef = useRef(false);
  const webglDiagnosticRecordedRef = useRef(false);
  // Terminal creation precedes attach. The committed renderer epoch lets the
  // transcript and WebGL effects attach once to the same current instance.
  const rendererEpochRef = useRef(0);
  const [rendererEpoch, setRendererEpoch] = useState(0);
  const [documentVisible, setDocumentVisible] = useState(isDocumentVisible);
  const [paneElement, setPaneElement] = useState<HTMLDivElement | null>(null);
  const shouldRender = visible && isDocumentVisible() && documentVisible;
  const enableTerminalAgentActivity = useEnvironmentSettings(
    environmentId,
    (settings) => settings.enableTerminalAgentActivity,
  );
  const webglEnabled = usePrimarySettings((settings) => settings.terminal.webglEnabled);
  const terminalFontPreference = usePrimarySettings((settings) => settings.terminalFontPreference);
  const terminalFontFamily = useMemo(
    () => resolveTerminalFontFamily(terminalFontPreference),
    [terminalFontPreference],
  );
  const readTerminalFontFamily = useEffectEvent(() => terminalFontFamily);
  const runtimeEnvKey = useMemo(() => runtimeEnvSignature(runtimeEnv), [runtimeEnv]);
  // One xterm instance per launch: a new cwd, worktree, command or runtime env recreates it.
  const terminalLaunch = useMemo(
    () => ({ cwd, worktreePath, command, runtimeEnvKey }),
    [cwd, worktreePath, command, runtimeEnvKey],
  );
  // The stage and the error's type name only: raw error text can hold paths (#348).
  const recordWebglDiagnosticOnce = useCallback((stage: WebglFailureStage, error?: unknown) => {
    if (webglDiagnosticRecordedRef.current) return;
    webglDiagnosticRecordedRef.current = true;
    console.warn("[terminal] WebGL renderer unavailable; using the standard renderer.", {
      cause: stage,
      error: error instanceof Error ? error.name : error === undefined ? undefined : typeof error,
    });
  }, []);
  const handleAddTerminalContext = useEffectEvent((selection: TerminalContextSelection) => {
    onAddTerminalContext(selection);
  });
  const readTerminalLabel = useEffectEvent(() => terminalLabel);
  const resolvedDriverKind = command?.activity?.driverKind ?? driverKind ?? null;
  const resolvedDriverKindPending =
    command === undefined && resolvedDriverKind === null && driverKindPending;
  const readDriverKind = useEffectEvent(() => resolvedDriverKind);
  const readDriverKindPending = useEffectEvent(() => resolvedDriverKindPending);
  const pendingDriverKindPastesRef = useRef<
    Array<{
      readonly resolve: (driver: ProviderDriverKind | null) => void;
      readonly cancel: () => void;
    }>
  >([]);
  useEffect(() => {
    if (resolvedDriverKindPending) return;
    const queued = pendingDriverKindPastesRef.current;
    if (queued.length === 0) return;
    pendingDriverKindPastesRef.current = [];
    for (const entry of queued) {
      entry.resolve(resolvedDriverKind);
    }
  }, [resolvedDriverKind, resolvedDriverKindPending]);
  const hasAuthoritativeHostConfig = serverConfig !== null;
  const hasPersistentWindowsConsoleTheme = usesPersistentWindowsConsoleTheme(command);
  const canAttachTerminal = command === undefined || hasAuthoritativeHostConfig;
  const shouldPinAttachmentTheme = shouldRender && canAttachTerminal;
  const [attachmentLaunchThemeState, setAttachmentLaunchThemeState] = useState<{
    readonly targetKey: string;
    readonly theme: TerminalThemeMode;
    readonly palette: TerminalPalette;
    readonly pinned: boolean;
  }>(() => ({
    targetKey: terminalTargetKey,
    theme: resolvedTheme,
    palette: terminalPalette,
    pinned: shouldPinAttachmentTheme,
  }));
  let attachmentLaunchThemeEntry = attachmentLaunchThemeState;
  if (
    attachmentLaunchThemeEntry.targetKey !== terminalTargetKey ||
    !attachmentLaunchThemeEntry.pinned
  ) {
    attachmentLaunchThemeEntry = {
      targetKey: terminalTargetKey,
      theme: resolvedTheme,
      palette: terminalPalette,
      pinned: shouldPinAttachmentTheme,
    };
  }
  const attachmentLaunchTheme = attachmentLaunchThemeEntry.theme;
  const attachmentLaunchPalette = attachmentLaunchThemeEntry.palette;
  // Launch-command env supplies provider defaults and the thread's runtime env
  // wins ordinary conflicts. Theme colors and the Codex-only Windows console
  // theme are authoritative because the PTY consumes them during spawn.
  const spawnEnv = useMemo(() => {
    const merged = mergeTerminalSpawnEnv({
      commandEnv: command?.env,
      runtimeEnv,
      resolvedTheme: attachmentLaunchTheme,
      palette: attachmentLaunchPalette,
      windowsConsoleTheme: hasPersistentWindowsConsoleTheme,
    });
    return Object.keys(merged).length > 0 ? merged : undefined;
  }, [
    attachmentLaunchPalette,
    attachmentLaunchTheme,
    command,
    hasPersistentWindowsConsoleTheme,
    runtimeEnv,
  ]);
  const terminalSession = useAttachedTerminalSession({
    environmentId,
    terminal: {
      threadId,
      terminalId,
      ...readyRenderer?.dimensions,
      ...(sizeOwnership && readyRenderer ? { sizeClaim: readyRenderer.sizeClaim } : {}),
      // Without a working directory the server attaches only: a missing session stays missing.
      ...(attachOnly
        ? {}
        : {
            cwd,
            ...(worktreePath !== undefined ? { worktreePath } : {}),
            ...(spawnEnv ? { env: spawnEnv } : {}),
            ...(command ? { command } : {}),
          }),
      ...(centerPanel ? { centerPanel } : {}),
    },
    attach: shouldRender && canAttachTerminal && readyRenderer !== null,
  });
  const terminalError = terminalSession.error;
  const terminalStatus = terminalSession.status;
  const terminalGeneration = terminalSession.generation;
  const readTerminalGeneration = useEffectEvent(() => terminalGeneration);
  const readServerOs = useEffectEvent(() => serverConfig?.environment.platform.os);
  const transcriptRuntime = terminalSession.transcriptRuntime;
  const handleSessionExited = useEffectEvent(() => {
    onSessionExited();
  });
  const [observedTerminalError, setObservedTerminalError] = useState(terminalError);
  if (terminalError !== observedTerminalError) {
    setObservedTerminalError(terminalError);
    if (terminalError !== null) setInputReattaching(false);
  }
  const themeRestartRequestIdRef = useRef(0);
  const themeRestartRequestRef = useRef<CodexThemeRestartRequest | null>(null);
  const [themeRestartRequest, setThemeRestartRequest] = useState<CodexThemeRestartRequest | null>(
    null,
  );
  const [themeRestartError, setThemeRestartError] = useState<CodexThemeRestartError | null>(null);
  const launchThemeInput = {
    persistentConsoleTheme: hasPersistentWindowsConsoleTheme,
    generation: terminalGeneration,
    resolvedTheme: hasPersistentWindowsConsoleTheme ? attachmentLaunchTheme : resolvedTheme,
    authoritativeTheme: terminalSession.consoleTheme,
    restartRequest: themeRestartRequest,
    palette: terminalPalette,
  };
  const [launchThemeState, setLaunchThemeState] = useState<TerminalLaunchThemeState>(() =>
    retainTerminalLaunchTheme(null, launchThemeInput),
  );
  const launchTheme = retainTerminalLaunchTheme(launchThemeState, launchThemeInput);
  if (
    launchTheme.generation !== launchThemeState.generation ||
    launchTheme.theme !== launchThemeState.theme ||
    launchTheme.palette !== launchThemeState.palette
  ) {
    setLaunchThemeState(launchTheme);
  }
  if (
    hasPersistentWindowsConsoleTheme &&
    themeRestartRequest !== null &&
    terminalGeneration > themeRestartRequest.sourceGeneration &&
    attachmentLaunchThemeEntry.theme !== themeRestartRequest.targetTheme
  ) {
    attachmentLaunchThemeEntry = {
      ...attachmentLaunchThemeEntry,
      theme: themeRestartRequest.targetTheme,
      pinned: true,
    };
  }
  if (
    attachmentLaunchThemeEntry.targetKey !== attachmentLaunchThemeState.targetKey ||
    attachmentLaunchThemeEntry.theme !== attachmentLaunchThemeState.theme ||
    attachmentLaunchThemeEntry.palette.key !== attachmentLaunchThemeState.palette.key ||
    attachmentLaunchThemeEntry.pinned !== attachmentLaunchThemeState.pinned
  ) {
    setAttachmentLaunchThemeState(attachmentLaunchThemeEntry);
  }
  const effectiveTerminalTheme = hasPersistentWindowsConsoleTheme
    ? launchTheme.theme
    : resolvedTheme;
  const readEffectiveTerminalTheme = useEffectEvent(() => effectiveTerminalTheme);
  const readLaunchPalette = useEffectEvent(() => launchTheme.palette);
  const readAppThemeIsBuiltin = useEffectEvent(
    () => resolvedThemeId === "light" || resolvedThemeId === "dark",
  );
  const nativeThemeMismatch =
    hasPersistentWindowsConsoleTheme &&
    terminalStatus === "running" &&
    effectiveTerminalTheme !== resolvedTheme;
  const [dismissedThemeNotice, setDismissedThemeNotice] = useState<{
    readonly generation: number;
    readonly targetTheme: TerminalThemeMode;
  } | null>(null);
  const showCodexThemeNotice =
    nativeThemeMismatch &&
    (dismissedThemeNotice === null ||
      dismissedThemeNotice.generation !== terminalGeneration ||
      dismissedThemeNotice.targetTheme !== resolvedTheme);
  const themeRestartPending = themeRestartRequest !== null;
  const visibleThemeRestartError =
    themeRestartError !== null &&
    themeRestartError.generation === terminalGeneration &&
    themeRestartError.targetTheme === resolvedTheme
      ? themeRestartError.message
      : null;
  const hasAuthoritativeTerminalState = transcriptRuntime !== null;
  const previousMetadataRef = useRef({
    error: null as string | null,
    status: "closed" as typeof terminalStatus,
  });

  const restartForTheme = useCallback(() => {
    const terminal = terminalRef.current;
    if (
      workspaceUnavailable ||
      !terminal ||
      !hasPersistentWindowsConsoleTheme ||
      themeRestartRequestRef.current !== null
    )
      return;

    const targetSpawnEnv = mergeTerminalSpawnEnv({
      commandEnv: command?.env,
      runtimeEnv,
      resolvedTheme,
      windowsConsoleTheme: true,
    });

    const request: CodexThemeRestartRequest = {
      id: themeRestartRequestIdRef.current + 1,
      sourceGeneration: terminalGeneration,
      targetTheme: resolvedTheme,
      phase: "submitting",
    };
    themeRestartRequestIdRef.current = request.id;
    themeRestartRequestRef.current = request;
    setThemeRestartRequest(request);
    setThemeRestartError(null);
    void (async () => {
      try {
        const result = await runTerminalRestart({
          environmentId,
          input: {
            threadId,
            terminalId,
            cwd,
            ...(worktreePath !== undefined ? { worktreePath } : {}),
            cols: terminal.cols,
            rows: terminal.rows,
            ...(Object.keys(targetSpawnEnv).length > 0 ? { env: targetSpawnEnv } : {}),
            ...(command ? { command } : {}),
          },
        });
        if (themeRestartRequestRef.current?.id !== request.id) return;
        if (result._tag === "Success") {
          const awaitingGeneration: CodexThemeRestartRequest = {
            ...request,
            phase: "awaiting-generation",
          };
          themeRestartRequestRef.current = awaitingGeneration;
          setThemeRestartRequest((current) =>
            current?.id === request.id ? awaitingGeneration : current,
          );
          return;
        }

        themeRestartRequestRef.current = null;
        setThemeRestartRequest((current) => (current?.id === request.id ? null : current));
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          setThemeRestartError({
            generation: request.sourceGeneration,
            targetTheme: request.targetTheme,
            message: error instanceof Error ? error.message : "Unable to restart terminal",
          });
        }
      } catch (cause: unknown) {
        if (themeRestartRequestRef.current?.id !== request.id) return;
        themeRestartRequestRef.current = null;
        setThemeRestartRequest((current) => (current?.id === request.id ? null : current));
        setThemeRestartError({
          generation: request.sourceGeneration,
          targetTheme: request.targetTheme,
          message: cause instanceof Error ? cause.message : "Unable to restart terminal",
        });
      }
    })();
  }, [
    command,
    cwd,
    environmentId,
    hasPersistentWindowsConsoleTheme,
    runTerminalRestart,
    resolvedTheme,
    runtimeEnv,
    terminalGeneration,
    terminalId,
    threadId,
    worktreePath,
    workspaceUnavailable,
  ]);

  useEffect(() => {
    const request = themeRestartRequestRef.current;
    if (request !== null && terminalGeneration > request.sourceGeneration) {
      themeRestartRequestRef.current = null;
      setThemeRestartRequest((current) => (current?.id === request.id ? null : current));
    }
    setThemeRestartError((current) =>
      current !== null && current.generation !== terminalGeneration ? null : current,
    );
  }, [terminalGeneration]);

  useEffect(() => {
    if (!visible) return;

    const updateDocumentVisibility = () => {
      setDocumentVisible(isDocumentVisible());
    };
    updateDocumentVisibility();
    document.addEventListener("visibilitychange", updateDocumentVisibility);
    return () => {
      document.removeEventListener("visibilitychange", updateDocumentVisibility);
    };
  }, [visible]);

  useEffect(() => {
    keybindingsRef.current = keybindings;
  }, [keybindings]);

  useEffect(() => {
    const mount = containerRef.current;
    if (!mount || !shouldRender || !canAttachTerminal) return;

    const localApi = readLocalApi();
    // Mouse-tracking gestures flip the force-selection modifier (Shift off macOS) on the
    // events xterm later activates links with; Shift-click routing needs the physical key.
    const physicalShiftKeys = new WeakMap<MouseEvent, boolean>();
    const physicalShiftKey = (event: MouseEvent) => physicalShiftKeys.get(event) ?? event.shiftKey;
    let linkConfirmOpen = false;

    const fitAddon = new FitAddon();
    const terminal = new Terminal({
      ...TERMINAL_BASE_OPTIONS,
      fontFamily: readTerminalFontFamily(),
      theme: terminalThemeFromApp(
        readEffectiveTerminalTheme(),
        mount,
        readLaunchPalette(),
        readAppThemeIsBuiltin(),
      ),
      // OSC 8 activations bypass the link provider, so apply the same activation guard here.
      linkHandler: {
        activate: (event, uri, range) => {
          if (!isTerminalLinkActivation(event)) return;
          const activeTerminal = terminalRef.current;
          if (!activeTerminal) return;
          const invert = physicalShiftKey(event);
          const getLine = (index: number) => activeTerminal.buffer.active.getLine(index);
          if (terminalLinkLabelShowsUri(range, uri, getLine)) {
            routeTerminalUrl(uri, invert);
            return;
          }
          // OSC 8 text can disguise its target, so confirm it, as xterm's default handler did.
          if (!localApi) {
            writeSystemMessage(activeTerminal, "Opening links is unavailable in this browser.");
            return;
          }
          // Rapid Ctrl-clicks must not stack confirmation menus.
          if (linkConfirmOpen) return;
          linkConfirmOpen = true;
          void localApi.contextMenu
            .show(
              [
                { id: "open", label: `Open ${describeLinkTarget(uri)}` },
                { id: "copy", label: "Copy link" },
              ],
              { x: event.clientX, y: event.clientY },
            )
            .then((choice) => {
              // A retargeted or closed viewport must not open this link against its new thread.
              if (terminalRef.current !== activeTerminal) return;
              if (choice === "open") routeTerminalUrl(uri, invert);
              if (choice === "copy") {
                void copyLinkText(
                  activeTerminal,
                  uri,
                  () => terminalRef.current === activeTerminal,
                );
              }
            })
            .catch(() => {
              if (terminalRef.current === activeTerminal) {
                writeSystemMessage(activeTerminal, "Unable to open link");
              }
            })
            .finally(() => {
              linkConfirmOpen = false;
            });
        },
        allowNonHttpProtocols: false,
      },
    });
    terminal.loadAddon(fitAddon);
    activateTerminalUnicode(terminal);
    terminal.open(mount);
    if (terminalHostHasArea(mount)) fitTerminalSafely(fitAddon);
    // A paused renderer can move the view by itself; the position it had when drawing
    // stopped decides whether a resize keeps following the output (#348).
    const followScreen = mount.querySelector(".xterm-screen");
    const followOutput = followScreen
      ? createTerminalFollowOutput(terminal, {
          observeDrawing: observeTerminalDrawing(followScreen),
          syncScrollArea: () => syncXtermScrollArea(terminal),
          observeUserScroll: observeTerminalUserScroll(mount),
        })
      : null;
    const followsOutput = () =>
      followOutput?.atBottom() ?? terminal.buffer.active.viewportY >= terminal.buffer.active.baseY;
    const sizeClaim = viewportSizeClaim;
    let fittedDimensions = proposeTerminalDimensions(fitAddon, mount);
    const updateFittedDimensions = () =>
      (fittedDimensions = proposeTerminalDimensions(fitAddon, mount));
    setRendererAttachmentInput({
      target: terminalTargetKey,
      sizeClaim,
      sizeOwnership,
      dimensions: fittedDimensions,
    });
    let mirroringSizeVisible: number | null = null;
    const updateMirroringSize = (next: number | null) => {
      if (mirroringSizeVisible === next) return;
      mirroringSizeVisible = next;
      setMirroringSize(next);
    };
    let mirrorScale = 1;
    let mirrorOverflows = false;
    // A mirror never clips the owner's grid: it scales the whole xterm element down, which
    // keeps the grid's cells and both renderers intact. A negative bottom margin gives the
    // element its scaled height for scrolling, so below the floor the box scrolls from the
    // bottom rows. xterm maps the mouse to cells at full size, so a scaled mirror takes no
    // pointer input itself: a click reaches the mount, whose pointerdown takes the size.
    const applyMirrorScale = (fitted: TerminalDimensions | null) => {
      const element = terminal.element;
      if (!element) return;
      const scale = sizeOwnership
        ? terminalMirrorScale(sizeClaim, appliedSize, fitted, unownedUntilUsed)
        : 1;
      if (scale === 1 && mirrorScale === 1) return;
      const overflows =
        scale < 1 &&
        appliedSize !== null &&
        fitted !== null &&
        (appliedSize.rows * scale > fitted.rows || appliedSize.cols * scale > fitted.cols);
      const wasOverflowing = mirrorOverflows;
      mirrorScale = scale;
      mirrorOverflows = overflows;
      element.style.transformOrigin = scale < 1 ? "0 0" : "";
      element.style.transform = scale < 1 ? `scale(${scale})` : "";
      element.style.marginBottom = scale < 1 ? `${(scale - 1) * element.offsetHeight}px` : "";
      element.style.pointerEvents = scale < 1 ? "none" : "";
      mount.style.overflow = overflows ? "auto" : "";
      // Only pin the bottom rows when first entering overflow, never clobbering user scroll.
      if (overflows && !wasOverflowing) mount.scrollTop = mount.scrollHeight;
    };
    let appliedSize: TerminalSize | null = null;
    // A server that hands the size over published it un-owned: it waits for use (#348).
    let unownedUntilUsed = false;
    let claimInFlight: TerminalSize | null = null;
    let layoutChangedWhileClaimPending = false;
    // Hides the notice only while a claim is pending or waits for its acknowledgement.
    let claimNoticeSuppressed = false;
    // Automatic claims wait for the mount to hold its size, from its first measurement: a
    // panel opening creates its terminal mid-transition, and its stream can attach before
    // the size changes again.
    let settledMountSize = { width: mount.clientWidth, height: mount.clientHeight };
    let mountSizeChangedAt = performance.now();
    // When the mount started changing without a claim since; null while settled.
    let mountUnsettledSince: number | null = mountSizeChangedAt;
    let deferredClaimTimer: number | null = null;
    // An attach claim may take another window's size; a later layout change keeps it pending.
    let deferredTrigger: "layout" | "attach" | null = null;
    const mountSettleRemaining = () => {
      const width = mount.clientWidth;
      const height = mount.clientHeight;
      const now = performance.now();
      if (width !== settledMountSize.width || height !== settledMountSize.height) {
        settledMountSize = { width, height };
        mountSizeChangedAt = now;
        mountUnsettledSince ??= now;
      }
      if (mountUnsettledSince === null) return 0;
      const quiet = mountSizeChangedAt + TERMINAL_AUTOMATIC_CLAIM_SETTLE_MS - now;
      let remaining = Math.min(
        quiet,
        mountUnsettledSince + TERMINAL_AUTOMATIC_CLAIM_MAX_WAIT_MS - now,
      );
      // The maximum wait never claims the sizing minimum; only holding still does.
      if (remaining <= 0 && quiet > 0) {
        const fitted = proposeTerminalDimensions(fitAddon, mount);
        if (fitted === null || isTerminalSizingMinimum(fitted)) remaining = quiet;
      }
      if (remaining <= 0) mountUnsettledSince = null;
      return remaining;
    };
    let keypressMeasureFrame: number | null = null;
    // Geometry changes only through ordered size events; the answer names the one to wait for.
    let awaitedAcknowledgement: TerminalClaimAcknowledgement | null = null;
    let appliedPosition: TerminalSizePosition = {};
    // Geometry the server declined, or an older server answered without an acknowledgement,
    // is not sent again until its state changes.
    let declinedRequest: TerminalSize | null = null;
    // The geometry whose held size an older server was last asked for; a published size since
    // makes the read stale and allows another.
    let legacyRead: TerminalSize | null = null;
    let oscColorResponderActive = false;
    let disposed = false;
    let resizeRetryTimer: number | null = null;
    let resizeRetries = 0;
    // A failed final resize would otherwise wait for another layout or input
    // event, leaving the PTY at its old size (#348).
    const retryFailedResize = () => {
      if (disposed || resizeRetryTimer !== null) return;
      const delay = TERMINAL_RESIZE_RETRY_DELAYS_MS[resizeRetries];
      if (delay === undefined) return;
      resizeRetries += 1;
      resizeRetryTimer = window.setTimeout(() => {
        resizeRetryTimer = null;
        // Re-measures, so a newer size replaces the failed one, and the ownership
        // policy decides whether this renderer may still claim.
        handleSizeTrigger("layout");
      }, delay);
    };
    // An older server ignores `structuredResult` and answers null, which `completeClaim` handles.
    const resizeTerminal = (size: Pick<TerminalResizeInput, "cols" | "rows" | "sizeClaim">) =>
      runTerminalResize({
        environmentId,
        input: { threadId, terminalId, ...size, structuredResult: true },
      });
    // A development-only record of size decisions (#348): numbers and enums, never content.
    const diagnose = (
      trigger: TerminalSizeDiagnosticTrigger,
      fitted: TerminalDimensions | null,
      request: TerminalSizeDiagnosticRecord["request"] = null,
      repaint: TerminalSizeDiagnosticRecord["repaint"] = "none",
    ) =>
      recordTerminalSizeDiagnostic({
        trigger,
        rendererGeneration: resizeRendererGeneration,
        mountWidth: mount.clientWidth,
        mountHeight: mount.clientHeight,
        fitted,
        applied: !sizeOwnership
          ? { cols: terminal.cols, rows: terminal.rows }
          : appliedSize && { cols: appliedSize.cols, rows: appliedSize.rows },
        role: !sizeOwnership ? "legacy" : appliedSize?.sizeClaim === sizeClaim ? "owner" : "mirror",
        devicePixelRatio: globalThis.devicePixelRatio,
        fontStatus: document.fonts?.status ?? "unavailable",
        renderer: webglLifecycleRef.current !== null ? "webgl" : "standard",
        request,
        repaint,
      });
    const requestTerminalResize = (
      rendererGeneration: number,
      dimensions: TerminalDimensions,
    ): boolean => {
      if (resizeRendererGenerationRef.current !== rendererGeneration) return false;
      const current = lastRequestedSizeRef.current;
      if (
        current?.generation === rendererGeneration &&
        terminalDimensionsEqual(current.dimensions, dimensions)
      )
        return false;
      const request = { generation: rendererGeneration, dimensions };
      lastRequestedSizeRef.current = request;
      void resizeTerminal(dimensions).then((result) => {
        if (
          resizeRendererGenerationRef.current !== rendererGeneration ||
          lastRequestedSizeRef.current !== request
        )
          return;
        if (terminalSizeDiagnosticsEnabled())
          diagnose("resize-answer", null, {
            ...dimensions,
            outcome: result._tag === "Success" ? "applied" : "failed",
          });
        if (result._tag === "Success") {
          resizeRetries = 0;
          return;
        }
        lastRequestedSizeRef.current = null;
        retryFailedResize();
      });
      return true;
    };

    const resizeRendererGeneration = resizeRendererGenerationRef.current + 1;
    resizeRendererGenerationRef.current = resizeRendererGeneration;
    lastRequestedSizeRef.current = null;
    terminalRef.current = terminal;
    fitAddonRef.current = fitAddon;
    rendererEpochRef.current += 1;
    setRendererEpoch(rendererEpochRef.current);
    // A new terminal tries WebGL again, and reports its own failure (#348).
    webglFailedRef.current = false;
    webglDiagnosticRecordedRef.current = false;
    const rendererOwner = {};
    const { binding: inputBinding, scheduler: inputScheduler } =
      acquireTerminalInputBinding(terminalTargetKey);
    inputSchedulerRef.current = inputScheduler;
    inputBinding.renderer = { owner: rendererOwner, terminal, onInputError: setInputError };
    const unregisterSizeReader = registerTerminalSizeReader(
      terminalTargetKey,
      updateFittedDimensions,
    );
    inputBinding.ordered = orderedInput;
    inputBinding.resetInput = () => {
      void runResetInput({ environmentId, input: { threadId, terminalId } });
    };
    setInputError(inputBinding.error);
    inputBinding.write = createTerminalInputWriter({
      environmentId,
      threadId,
      terminalId,
      run: runTerminalWrite,
    });
    const createOutputSink = () =>
      createTerminalOutputSink({
        write: (data, onParsed) => terminal.write(data, onParsed),
      });
    let outputSink = createOutputSink();
    // xterm answers a query inside the parse that read it; nothing a user does runs there.
    let replying = false;
    const replyGuard = installTerminalReplyGuard(
      terminal,
      () => !sizeOwnership || answersTerminalQueries(appliedSize, sizeClaim),
      () => oscColorResponderActive,
      () => {
        if (replying) return;
        replying = true;
        queueMicrotask(() => {
          replying = false;
        });
      },
    );
    const updateSizeNotice = (fitted = updateFittedDimensions()) => {
      applyMirrorScale(fitted);
      updateMirroringSize(
        !dismissedTerminalSizes.has(terminalTargetKey) &&
          !claimNoticeSuppressed &&
          deferredTrigger !== "attach" &&
          sizeOwnership &&
          shouldShowTerminalSizeNotice({
            sizeClaim,
            applied: appliedSize,
            fitted,
            claimInFlight: claimInFlight !== null,
            unownedUntilUsed,
          })
          ? mirrorScale
          : null,
      );
    };
    // The answer says what the server holds. An applied or unchanged claim is acknowledged
    // by a `resized` on this renderer's stream, behind the output printed before it, and the
    // ordered size path applies it, so a stale applied size is repaired without a timer
    // (#348). Any other outcome changed nothing, so xterm keeps the size it has.
    const completeClaim = (request: TerminalSize, result: TerminalResizeResult | null) => {
      const accepted = result?.outcome === "applied" || result?.outcome === "unchanged";
      if (accepted && result.sequence !== null) {
        // The server kept another size: its PTY refused this one on every retry. The same
        // geometry is not sent again until the server's state changes (#348).
        if (result.size !== null && !terminalDimensionsEqual(result.size, request))
          declinedRequest = request;
        const acknowledgement = {
          request,
          sequence: result.sequence,
          generation: result.generation,
        };
        if (sizePositionReaches(appliedPosition, acknowledgement)) claimNoticeSuppressed = false;
        else awaitedAcknowledgement = acknowledgement;
        return;
      }
      // Not sent again until the server's state changes. An unregistered claim (a remount
      // claiming before its stream attached, or a stream reconnecting) is claimed again when
      // this renderer's stream attaches; a missing session or an ended process is shown by
      // its own events.
      declinedRequest = request;
      // An older server answers null and acknowledges nothing: the size it publishes next
      // settles the claim. It publishes nothing for an owner's claim of the size it already
      // holds, nor for a claim it ignored, so one read of the size it holds settles those.
      if ((result === null || accepted) && !terminalSizesEqual(appliedSize, request)) {
        reconcileLegacyClaim(request, appliedSize?.sizeClaim === sizeClaim);
        return;
      }
      claimNoticeSuppressed = false;
    };
    const endLegacyClaim = () => {
      claimNoticeSuppressed = false;
      updateSizeNotice();
    };
    const reconcileLegacyClaim = (request: TerminalSize, owned: boolean) => {
      if (terminalDimensionsEqual(legacyRead, request)) {
        endLegacyClaim();
        return;
      }
      const read = request;
      legacyRead = read;
      void runReadTerminalSize({ environmentId, input: { threadId, terminalId } }).then(
        (result) => {
          if (disposed || legacyRead !== read) return;
          const held = result._tag === "Success" ? result.value : null;
          outputSink.barrier(() => {
            if (disposed || legacyRead !== read) return;
            // A takeover the server applied publishes its owner change, which settles it.
            if (held?.sizeClaim === sizeClaim && !owned) return;
            if (held !== null && owned) {
              applySize(held);
              // The read's own size does not allow another read of the same geometry.
              legacyRead = read;
            } else endLegacyClaim();
          });
        },
      );
    };
    const handleSizeTrigger = (requestedTrigger: TerminalSizeTrigger) => {
      let trigger = requestedTrigger;
      if (disposed || resizeRendererGenerationRef.current !== resizeRendererGeneration) return;
      if (trigger === "layout" && isCenterPanelResizing(mount)) return;
      // An automatic claim of a mount still changing size waits until it holds still, then
      // runs once; the mirror scale still follows every change.
      const settleRemaining =
        trigger === "layout" || trigger === "attach" ? mountSettleRemaining() : 0;
      if ((trigger === "layout" || trigger === "attach") && settleRemaining > 0) {
        deferredTrigger = deferredTrigger === "attach" ? "attach" : trigger;
        if (deferredClaimTimer !== null) window.clearTimeout(deferredClaimTimer);
        deferredClaimTimer = window.setTimeout(() => {
          const pending = deferredTrigger ?? "layout";
          deferredClaimTimer = null;
          deferredTrigger = null;
          handleSizeTrigger(pending);
        }, settleRemaining);
        if (sizeOwnership) updateSizeNotice();
        if (terminalSizeDiagnosticsEnabled()) diagnose(trigger, fittedDimensions);
        return;
      }
      // A settled automatic trigger runs a deferred one now; an attach claim keeps its rule.
      if ((trigger === "layout" || trigger === "attach") && deferredClaimTimer !== null) {
        window.clearTimeout(deferredClaimTimer);
        deferredClaimTimer = null;
        if (deferredTrigger === "attach") trigger = "attach";
        deferredTrigger = null;
      }
      if (!sizeOwnership) {
        if (trigger !== "layout" || !terminalHostHasArea(mount)) return;
        const wasAtBottom = followsOutput();
        fitTerminalSafely(fitAddon);
        if (wasAtBottom) terminal.scrollToBottom();
        const fittedGrid = { cols: terminal.cols, rows: terminal.rows };
        const sent = requestTerminalResize(resizeRendererGeneration, fittedGrid);
        if (terminalSizeDiagnosticsEnabled())
          diagnose(trigger, fittedGrid, sent ? { ...fittedGrid, outcome: "pending" } : null);
        return;
      }
      // A claim already answered for this geometry waits for its acknowledgement; sending it
      // again would only restart that wait.
      const shouldClaim = (fitted: TerminalDimensions | null) =>
        shouldClaimTerminalSize({
          sizeClaim,
          applied: appliedSize,
          fitted,
          unownedUntilUsed,
          trigger,
          documentFocused: document.hasFocus(),
          // Engines without the API keep the earlier focus-only rule.
          userActive: navigator.userActivation?.isActive ?? true,
          claimInFlight:
            claimInFlight !== null ||
            terminalDimensionsEqual(declinedRequest, fitted) ||
            (awaitedAcknowledgement !== null &&
              terminalDimensionsEqual(awaitedAcknowledgement.request, fitted)),
        });
      // Typing measures at most once per frame; other keydowns in that frame reuse the fit.
      let fitted: TerminalDimensions | null;
      if (trigger === "keypress" && keypressMeasureFrame !== null) fitted = fittedDimensions;
      else {
        if (trigger === "keypress") {
          keypressMeasureFrame = window.requestAnimationFrame(() => {
            keypressMeasureFrame = null;
          });
        }
        fitted = updateFittedDimensions();
      }
      if (
        trigger === "layout" &&
        claimInFlight !== null &&
        fitted !== null &&
        !terminalDimensionsEqual(claimInFlight, fitted)
      ) {
        layoutChangedWhileClaimPending = true;
      }
      let sentClaim: TerminalSize | null = null;
      if (fitted && shouldClaim(fitted)) {
        const request = { ...fitted, sizeClaim };
        sentClaim = request;
        claimInFlight = request;
        setFitKept(false);
        awaitedAcknowledgement = null;
        claimNoticeSuppressed = true;
        const finishClaim = (succeeded: boolean, result: TerminalResizeResult | null = null) => {
          if (
            disposed ||
            resizeRendererGenerationRef.current !== resizeRendererGeneration ||
            claimInFlight !== request
          )
            return;
          claimInFlight = null;
          if (terminalSizeDiagnosticsEnabled())
            diagnose("resize-answer", fittedDimensions, {
              cols: request.cols,
              rows: request.rows,
              // An older server answers null for a claim it took.
              outcome: succeeded ? (result?.outcome ?? "applied") : "failed",
            });
          if (succeeded) {
            resizeRetries = 0;
            completeClaim(request, result);
          } else claimNoticeSuppressed = false;
          const refit = layoutChangedWhileClaimPending;
          layoutChangedWhileClaimPending = false;
          if (refit) handleSizeTrigger("layout");
          else {
            updateSizeNotice();
            // A claim taken from another window's size is not retried.
            if (!succeeded && !hasForeignTerminalSizeOwner(appliedSize, sizeClaim)) {
              retryFailedResize();
            }
          }
        };
        void resizeTerminal(request).then(
          (result) =>
            result._tag === "Success"
              ? finishClaim(true, result.value ?? null)
              : finishClaim(false),
          () => finishClaim(false),
        );
      }
      updateSizeNotice(fitted);
      if (terminalSizeDiagnosticsEnabled())
        diagnose(
          trigger,
          fitted,
          sentClaim && { cols: sentClaim.cols, rows: sentClaim.rows, outcome: "pending" },
        );
    };
    const applySize = (
      size: TerminalSize | undefined,
      claimOnAttach = false,
      position: TerminalSizePosition = {},
    ) => {
      if (disposed) return;
      appliedPosition = position;
      declinedRequest = null;
      legacyRead = null;
      if (awaitedAcknowledgement !== null && sizePositionReaches(position, awaitedAcknowledgement))
        awaitedAcknowledgement = null;
      // A claim's outcome is its acknowledgement: an older publication parsed after the answer
      // keeps the notice suppressed (#348).
      if (claimInFlight === null && awaitedAcknowledgement === null) claimNoticeSuppressed = false;
      const dismissed = dismissedTerminalSizes.get(terminalTargetKey);
      if (size && dismissed && !terminalSizesEqual(dismissed, size))
        dismissedTerminalSizes.delete(terminalTargetKey);
      if (!terminalSizesEqual(appliedSize, size)) setFitKept(false);
      appliedSize = size ?? null;
      if (size?.sizeClaim != null) unownedUntilUsed = false;
      // A window attaching to a size the server left un-owned waits to be used as well.
      else if (sizeHandOver && isUnownedUntilUsed(size)) unownedUntilUsed = true;
      if (size && !terminalDimensionsEqual(terminal, size)) {
        const wasAtBottom = followsOutput();
        terminal.resize(size.cols, size.rows);
        if (wasAtBottom) terminal.scrollToBottom();
      }
      if (size?.sizeClaim === null) handleSizeTrigger(unownedUntilUsed ? "layout" : "attach");
      else if (claimOnAttach)
        handleSizeTrigger(size?.sizeClaim === sizeClaim ? "layout" : "attach");
      else if (size?.sizeClaim === sizeClaim) handleSizeTrigger("layout");
      else updateSizeNotice();
    };
    const render = (signal: TerminalRenderSignal, claimOnAttach: boolean, exited: boolean) => {
      if (disposed) return;
      if (signal.type === "delta") {
        outputSink.push(signal.data);
        return;
      }
      if (signal.type === "resized") {
        if (sizeOwnership) {
          outputSink.barrier(() => {
            // An older server leaves every released size un-owned; one that hands it over does
            // so only when no remaining window is known to be in use.
            unownedUntilUsed = sizeHandOver && signal.size.sizeClaim === null;
            applySize(signal.size, false, signal);
          });
        }
        return;
      }
      if (signal.type === "attached") {
        // This renderer's own stream attached: its claim is registered, so it may claim now.
        if (sizeOwnership) {
          outputSink.barrier(() => {
            claimInFlight = null;
            awaitedAcknowledgement = null;
            declinedRequest = null;
            layoutChangedWhileClaimPending = false;
            applySize(signal.size, true, signal);
          });
        }
        return;
      }

      // Reset is authoritative. Drop any old-generation delta still queued for
      // a frame before replacing xterm's display with the bounded snapshot.
      outputSink.dispose();
      outputSink = createOutputSink();
      outputSink.barrier(() => {
        // A new attachment/process generation supersedes its old claim request.
        // Its late RPC completion is ignored by the request-identity guard.
        if (claimOnAttach) {
          claimInFlight = null;
          awaitedAcknowledgement = null;
          declinedRequest = null;
          layoutChangedWhileClaimPending = false;
          claimNoticeSuppressed = false;
          // A restart ends a pending hand-over: the size the event carries says who owns it now.
          unownedUntilUsed = false;
        }
        oscColorResponderActive = signal.oscColorResponderActive ?? false;
        if (sizeOwnership) applySize(signal.size, claimOnAttach, signal);
        else {
          lastRequestedSizeRef.current = null;
          handleSizeTrigger("layout");
        }
      });
      replyGuard.replay(
        signal.snapshot,
        sizeOwnership &&
          signal.firstAttachmentGrant === true &&
          signal.size?.sizeClaim === sizeClaim,
        exited,
      );
      terminal.clearSelection();
    };
    const renderer = {
      sizeClaim,
      render,
      size: handleSizeTrigger,
      fit() {
        const pending = claimInFlight;
        handleSizeTrigger("fit");
        setFitKept(claimInFlight === pending);
        // The sent claim hides the notice and its button, so focus moves where the keys go.
        if (claimInFlight !== null && claimInFlight !== pending) terminal.focus();
      },
      dismissSizeNotice() {
        if (appliedSize) dismissedTerminalSizes.set(terminalTargetKey, appliedSize);
        updateSizeNotice();
      },
      diagnose(
        trigger: TerminalSizeDiagnosticTrigger,
        repaint: TerminalSizeDiagnosticRecord["repaint"],
      ) {
        diagnose(trigger, fittedDimensions, null, repaint);
      },
      cellChanged() {
        // New cell metrics change the fit as a box change does, so the claim waits as well:
        // a dock opening next must not follow a claim it reverts (#348).
        mountSizeChangedAt = performance.now();
        mountUnsettledSince ??= mountSizeChangedAt;
      },
    };
    rendererRef.current = renderer;

    const clearSelectionAction = () => {
      selectionActionRequestIdRef.current += 1;
    };

    const readSelectionAction = (): {
      position: { x: number; y: number };
      selection: TerminalContextSelection;
    } | null => {
      const activeTerminal = terminalRef.current;
      const mountElement = containerRef.current;
      if (!activeTerminal || !mountElement || !activeTerminal.hasSelection()) {
        return null;
      }
      const selectionText = activeTerminal.getSelection();
      const selectionPosition = activeTerminal.getSelectionPosition();
      const normalizedText = selectionText.replace(/\r\n/g, "\n").replace(/^\n+|\n+$/g, "");
      if (!selectionPosition || normalizedText.length === 0) {
        return null;
      }
      const lineStart = selectionPosition.start.y + 1;
      const lineCount = normalizedText.split("\n").length;
      const lineEnd = Math.max(lineStart, lineStart + lineCount - 1);
      const bounds = mountElement.getBoundingClientRect();
      const selectionRect = getTerminalSelectionRect(mountElement);
      const position = resolveTerminalSelectionActionPosition({
        bounds,
        selectionRect:
          selectionRect === null
            ? null
            : { right: selectionRect.right, bottom: selectionRect.bottom },
        pointer: selectionPointerRef.current,
      });
      return {
        position,
        selection: {
          terminalId,
          terminalLabel: readTerminalLabel(),
          lineStart,
          lineEnd,
          text: normalizedText,
        },
      };
    };

    // The native menu resolves after the click's user activation may have
    // lapsed, so a rejected clipboard write falls back to execCommand.
    const copySelectionText = async (text: string, isCurrent: () => boolean) => {
      try {
        await writeTextToClipboard(text, "selection");
        return;
      } catch (error) {
        console.error(error);
        if (!isCurrent() || copyThroughTextarea(terminal, text)) return;
      }
      writeSystemMessage(
        terminal,
        `Copy failed. Try ${isMacPlatform(navigator.platform) ? "Cmd" : "Ctrl"}+C.`,
      );
    };

    const showSelectionAction = async () => {
      if (!localApi) {
        clearSelectionAction();
        return;
      }
      if (selectionActionOpenRef.current) {
        return;
      }
      const nextAction = readSelectionAction();
      if (!nextAction) {
        clearSelectionAction();
        return;
      }
      // Copy matches keyboard copy; only Add to chat trims the selection.
      const copyText = terminalRef.current?.getSelection() ?? "";
      const requestId = ++selectionActionRequestIdRef.current;
      selectionActionOpenRef.current = true;
      try {
        const clicked = await localApi.contextMenu.show(
          [
            { id: "copy", label: "Copy" },
            ...(readChatThread() ? [{ id: "add-to-chat", label: "Add to chat" }] : []),
          ],
          nextAction.position,
        );
        if (requestId !== selectionActionRequestIdRef.current) return;
        if (clicked === "copy") {
          // A rebuilt or retargeted viewport supersedes the request mid-write.
          const isCurrent = () => requestId === selectionActionRequestIdRef.current;
          await copySelectionText(copyText, isCurrent);
          if (isCurrent()) terminal.focus();
          return;
        }
        if (clicked !== "add-to-chat") return;
        handleAddTerminalContext(nextAction.selection);
        terminalRef.current?.clearSelection();
        terminalRef.current?.focus();
      } finally {
        selectionActionOpenRef.current = false;
      }
    };

    const inputBlocked = () =>
      Boolean(readWorkspaceUnavailable()) ||
      (inputBinding.ordered && inputBinding.error !== null) ||
      inputBinding.renderer?.owner !== rendererOwner;
    // Input a user produced here carries this renderer's claim and the terminal's own replies
    // carry null, so an idle window answering a program is not a window in use (#348). xterm's
    // onData does not say which is which: a query answer is marked by the reply guard, and
    // other input is the user's only within a moment of a user event on this mount (composed
    // text arrives from a timer after compositionend, a mouse report on release), so a focus
    // report from a window losing focus is not.
    let lastUserInputAt = Number.NEGATIVE_INFINITY;
    const noteUserInput = () => {
      lastUserInputAt = performance.now();
    };
    const inputOrigin = (data?: string): TerminalInputSchedulerOrigin => {
      if (!userInputClaim) return undefined;
      // xterm reports focus changes, and answers enabling the reports, through onData.
      if (data === TERMINAL_FOCUS_IN_REPORT || data === TERMINAL_FOCUS_OUT_REPORT) return null;
      return !replying && performance.now() - lastUserInputAt <= TERMINAL_USER_INPUT_WINDOW_MS
        ? sizeClaim
        : null;
    };
    const sendTerminalInput = (
      data: string,
      fallbackError: string,
      encoding?: TerminalInputEncoding,
    ) => {
      if (!replyGuard.acceptInput()) return;
      if (inputBlocked() || data.length === 0) return;
      inputBinding.pendingFallbacks.push({ remaining: data.length, message: fallbackError });
      inputScheduler.enqueue(data, inputOrigin(encoding === "base64" ? undefined : data), encoding);
    };

    terminal.attachCustomKeyEventHandler((event) => {
      if (event.type === "keydown") handleSizeTrigger("keypress");
      const currentKeybindings = keybindingsRef.current;
      const options = { context: { terminalFocus: true, terminalOpen: true } };
      if (
        isTerminalNewCenterShortcut(event, currentKeybindings, options) ||
        isTerminalSplitShortcut(event, currentKeybindings, options) ||
        isTerminalSplitVerticalShortcut(event, currentKeybindings, options) ||
        isTerminalNewShortcut(event, currentKeybindings, options) ||
        isTerminalCloseShortcut(event, currentKeybindings, options) ||
        isDiffToggleShortcut(event, currentKeybindings, options)
      ) {
        return false;
      }

      const clipboard = terminalClipboardShortcut(event);
      if (clipboard !== null) {
        if (clipboard.onlyWithSelection && !terminal.hasSelection()) return true;
        if (clipboard.action === "copy" && event.shiftKey) {
          event.preventDefault();
          event.stopPropagation();
          if (terminal.hasSelection() && !copyThroughTextarea(terminal, terminal.getSelection())) {
            writeSystemMessage(terminal, `Copy failed. Try ${event.metaKey ? "Cmd" : "Ctrl"}+C.`);
          }
        }
        // Let the browser dispatch trusted clipboard events to xterm's own
        // handlers, including bracketed paste. Returning false only stops
        // xterm turning the shortcut into terminal input.
        return false;
      }

      const navigationData = terminalNavigationShortcutData(event);
      if (navigationData !== null) {
        event.preventDefault();
        event.stopPropagation();
        sendTerminalInput(navigationData, "Failed to move cursor");
        return false;
      }

      const deleteData = terminalDeleteShortcutData(event);
      if (deleteData !== null) {
        event.preventDefault();
        event.stopPropagation();
        sendTerminalInput(deleteData, "Failed to delete terminal input");
        return false;
      }

      const newlineData = terminalNewlineShortcutData(event);
      if (newlineData !== null) {
        event.preventDefault();
        event.stopPropagation();
        sendTerminalInput(newlineData, "Failed to insert newline");
        return false;
      }

      if (!isTerminalClearShortcut(event)) return true;
      event.preventDefault();
      event.stopPropagation();
      sendTerminalInput("\u000c", "Failed to clear terminal");
      return false;
    });

    const terminalLinksDisposable = terminal.registerLinkProvider({
      provideLinks: (bufferLineNumber, callback) => {
        const activeTerminal = terminalRef.current;
        if (!activeTerminal) {
          callback(undefined);
          return;
        }

        const wrappedLine = collectWrappedTerminalLinkLine(bufferLineNumber, (bufferLineIndex) =>
          activeTerminal.buffer.active.getLine(bufferLineIndex),
        );
        if (!wrappedLine) {
          callback(undefined);
          return;
        }

        const links = extractTerminalLinks(wrappedLine.text)
          .map((match) => ({
            match,
            range: resolveWrappedTerminalLinkRange(wrappedLine, match),
          }))
          .filter(({ range }) =>
            wrappedTerminalLinkRangeIntersectsBufferLine(range, bufferLineNumber),
          );
        if (links.length === 0) {
          callback(undefined);
          return;
        }

        callback(
          links.map(({ match, range }) => ({
            text: match.text,
            range,
            activate: (event: MouseEvent) => {
              if (!isTerminalLinkActivation(event)) return;

              const latestTerminal = terminalRef.current;
              if (!latestTerminal) return;

              if (match.kind === "url") {
                routeTerminalUrl(match.text, physicalShiftKey(event));
                return;
              }
              const unavailableReason = readWorkspaceUnavailable();
              if (unavailableReason !== null) {
                writeSystemMessage(latestTerminal, unavailableReason);
                return;
              }
              const localPath = match.text.startsWith("file://")
                ? fileUrlToPath(match.text)
                : (match.target ?? match.text);
              if (localPath === null) {
                writeSystemMessage(latestTerminal, "Unable to open this file link.");
                return;
              }
              if (isNetworkPath(localPath)) {
                writeSystemMessage(
                  latestTerminal,
                  "Network paths can't be opened from the terminal.",
                );
                return;
              }
              const editorTarget = resolvePathLinkTarget(localPath, terminalLaunch.cwd);
              const previewFile = terminalPreviewFilePath(localPath, terminalLaunch.cwd);
              if (
                previewFile !== null &&
                readHasThread() &&
                canPreviewAnyUrlInRuntime() &&
                !physicalShiftKey(event)
              ) {
                void (async () => {
                  const outcome = await openPreviewFile(previewFile);
                  if (outcome.ok) return;
                  const onOpenInEditor = () => openEditorPath(editorTarget);
                  if (outcome.outside) showFileOutsideWorkspaceNotice({ onOpenInEditor });
                  else showPreviewFailedNotice({ onOpenInEditor });
                })();
                return;
              }
              openEditorPath(editorTarget);
            },
          })),
        );
      },
    });

    const inputDisposable = terminal.onData((data) => {
      sendTerminalInput(data, "Terminal write failed");
    });

    const binaryInputDisposable = terminal.onBinary((data) => {
      sendTerminalInput(encodeBinaryTerminalInputBase64(data), "Terminal write failed", "base64");
    });

    const selectionDisposable = terminal.onSelectionChange(() => {
      if (terminalRef.current?.hasSelection()) {
        return;
      }
      clearSelectionAction();
    });

    const lastHoveredViewportCellRef: { current: { col: number; viewportRow: number } | null } = {
      current: null,
    };
    const clearHoveredViewportCell = () => {
      lastHoveredViewportCellRef.current = null;
    };
    const hoverScrollDisposable =
      typeof terminal.onScroll === "function" ? terminal.onScroll(clearHoveredViewportCell) : null;

    const readTerminalScreenCellMetrics = (): {
      readonly rect: DOMRect;
      readonly cellWidth: number;
      readonly cellHeight: number;
    } | null => {
      const screen =
        mount.querySelector<HTMLElement>(".xterm-screen") ??
        (terminal.element as HTMLElement | null) ??
        mount;
      const rect = screen.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0 || terminal.cols <= 0 || terminal.rows <= 0) {
        return null;
      }
      const xtermCore = (
        terminal as unknown as {
          _core?: {
            _renderService?: {
              dimensions?: {
                css?: { cell?: { width?: number; height?: number } };
              };
            };
          };
        }
      )._core;
      // On a scaled mirror (`mirrorScale < 1`), `screen.getBoundingClientRect()` is already
      // CSS-transformed while `_renderService.dimensions.css.cell` holds unscaled cell dimensions.
      const useMeasuredCssCell = mirrorScale >= 1;
      const cellWidth =
        useMeasuredCssCell &&
        xtermCore?._renderService?.dimensions?.css?.cell?.width &&
        xtermCore._renderService.dimensions.css.cell.width > 0
          ? xtermCore._renderService.dimensions.css.cell.width
          : rect.width / terminal.cols;
      const cellHeight =
        useMeasuredCssCell &&
        xtermCore?._renderService?.dimensions?.css?.cell?.height &&
        xtermCore._renderService.dimensions.css.cell.height > 0
          ? xtermCore._renderService.dimensions.css.cell.height
          : rect.height / terminal.rows;
      return { rect, cellWidth, cellHeight };
    };

    const pointerToViewportCell = (
      event: MouseEvent,
    ): { col: number; viewportRow: number } | null => {
      const metrics = readTerminalScreenCellMetrics();
      if (!metrics) return null;
      const { rect, cellWidth, cellHeight } = metrics;
      const relX = event.clientX - rect.left;
      const relY = event.clientY - rect.top;
      if (relX < 0 || relY < 0 || relX > rect.width || relY > rect.height) {
        return null;
      }
      const col = Math.max(1, Math.min(terminal.cols, Math.floor(relX / cellWidth) + 1));
      const viewportRow = Math.max(0, Math.min(terminal.rows - 1, Math.floor(relY / cellHeight)));
      return { col, viewportRow };
    };

    const viewportCellToAnchor = (
      col: number,
      viewportRow: number,
    ): Pick<Element, "getBoundingClientRect"> | null => {
      if (viewportRow < 0 || viewportRow >= terminal.rows) return null;
      const metrics = readTerminalScreenCellMetrics();
      if (!metrics) return null;
      const { rect, cellWidth, cellHeight } = metrics;
      const clampedCol = Math.max(1, Math.min(terminal.cols, col));
      const left = Math.min(
        rect.right,
        Math.max(rect.left, rect.left + (clampedCol - 1) * cellWidth),
      );
      const top = Math.min(rect.bottom, Math.max(rect.top, rect.top + viewportRow * cellHeight));
      const width = Math.min(cellWidth, Math.max(0, rect.right - left));
      const height = Math.min(cellHeight, Math.max(0, rect.bottom - top));
      const cellRect = {
        left,
        top,
        right: left + width,
        bottom: top + height,
        width,
        height,
        x: left,
        y: top,
        toJSON: () => ({}),
      } as DOMRect;
      return { getBoundingClientRect: () => cellRect };
    };

    const viewportCellToBufferRow = (viewportRow: number): number =>
      terminal.buffer.active.viewportY + viewportRow + 1;

    const findPathLinkAtCell = (col: number, row: number): TerminalPathLinkCellHit | null =>
      findTerminalPathLinkAtCell({
        col,
        row,
        cwd: terminalLaunch.cwd,
        getLine: (bufferLineIndex) => terminal.buffer.active.getLine(bufferLineIndex),
      });

    const buildTerminalPathMenuRequest = (hitLink: TerminalPathLinkCellHit) => {
      const workspaceAllowed = readHasWorkspace();
      const relativePath =
        workspaceAllowed && !hitLink.isNetworkPath
          ? resolveWorkspaceRelativeFilePath(hitLink.filePath, terminalLaunch.cwd)
          : null;
      const previewFile =
        workspaceAllowed && !hitLink.isNetworkPath
          ? terminalPreviewFilePath(hitLink.rawPath, terminalLaunch.cwd)
          : null;
      const hasSelection = terminal.hasSelection();
      const selectionText = hasSelection ? terminal.getSelection() : "";
      const requestId = ++selectionActionRequestIdRef.current;

      return {
        target: {
          fullPath: hitLink.fullPath,
          relativePath,
          ...(hitLink.line !== undefined ? { line: hitLink.line } : {}),
          ...(hitLink.column !== undefined ? { column: hitLink.column } : {}),
          isNetworkPath: hitLink.isNetworkPath,
        },
        includeCopySelection: hasSelection && selectionText.length > 0,
        onCopySelection: () => {
          const isCurrent = () => requestId === selectionActionRequestIdRef.current;
          void copySelectionText(selectionText, isCurrent).then(() => {
            if (isCurrent()) terminal.focus();
          });
        },
        onOpenExternalEditor: () => {
          if (readWorkspaceUnavailable() !== null || !readIsPrimaryEnvironment()) return;
          openEditorPath(hitLink.fullPath);
        },
        ...(previewFile !== null && readHasThread() && canPreviewAnyUrlInRuntime()
          ? {
              onOpenPreview: () => {
                if (readWorkspaceUnavailable() !== null) return;
                void (async () => {
                  const outcome = await openPreviewFile(previewFile);
                  if (outcome.ok) return;
                  if (readIsPrimaryEnvironment()) {
                    const onOpenInEditor = () => openEditorPath(hitLink.fullPath);
                    if (outcome.outside) showFileOutsideWorkspaceNotice({ onOpenInEditor });
                    else showPreviewFailedNotice({ onOpenInEditor });
                  } else {
                    toastManager.add(
                      stackedThreadToast({
                        type: "warning",
                        title: outcome.outside
                          ? "This file is outside the workspace"
                          : "Couldn't preview this file",
                        description: outcome.outside
                          ? "Only files inside the thread's workspace can open in the browser."
                          : "Preview failed for this remote file.",
                      }),
                    );
                  }
                })();
              },
            }
          : {}),
      };
    };

    const handleContextMenu = (event: MouseEvent) => {
      if (!localApi) return;
      const viewportCell = pointerToViewportCell(event);
      const hitLink = viewportCell
        ? findPathLinkAtCell(viewportCell.col, viewportCellToBufferRow(viewportCell.viewportRow))
        : null;
      if (hitLink !== null) {
        event.preventDefault();
        event.stopPropagation();
        lastHoveredViewportCellRef.current = viewportCell;
        void runTerminalFileContextMenu({
          ...buildTerminalPathMenuRequest(hitLink),
          position: { x: event.clientX, y: event.clientY },
        });
        return;
      }
      if (!terminal.hasSelection()) return;
      event.preventDefault();
      event.stopPropagation();
      selectionPointerRef.current = { x: event.clientX, y: event.clientY };
      void showSelectionAction();
    };

    const handleContextMenuKeyDown = (event: KeyboardEvent) => {
      if (!localApi || !isContextMenuKeyboardShortcut(event)) return;
      const cursorRow = terminal.buffer.active.baseY + terminal.buffer.active.cursorY + 1;
      const cursorCol = terminal.buffer.active.cursorX + 1;
      const cursorViewportRow =
        terminal.buffer.active.baseY +
        terminal.buffer.active.cursorY -
        terminal.buffer.active.viewportY;
      const cursorInViewport = cursorViewportRow >= 0 && cursorViewportRow < terminal.rows;
      const hovered = lastHoveredViewportCellRef.current;
      // Only fall back to the text cursor in the normal buffer without active mouse tracking
      // and only when the cursor row is visible in the viewport (#487), so full-screen TUIs
      // (vim, tmux, etc.) and scrolled-back history do not open a misanchored menu.
      const allowCursorFallback =
        terminal.buffer.active.type !== "alternate" && terminal.modes.mouseTrackingMode === "none";
      const hoveredHit = hovered
        ? findPathLinkAtCell(hovered.col, viewportCellToBufferRow(hovered.viewportRow))
        : null;
      const cursorHit =
        hoveredHit === null && allowCursorFallback && cursorInViewport
          ? findPathLinkAtCell(cursorCol, cursorRow)
          : null;
      const hitLink = hoveredHit ?? cursorHit;
      if (!hitLink) return;
      const anchorCell =
        hoveredHit !== null && hovered !== null
          ? { col: hovered.col, viewportRow: hovered.viewportRow }
          : {
              col: cursorCol,
              viewportRow: cursorViewportRow,
            };
      const anchor = viewportCellToAnchor(anchorCell.col, anchorCell.viewportRow) ?? mount;
      event.preventDefault();
      event.stopPropagation();
      void runTerminalFileContextMenuFromKeyboard(anchor, buildTerminalPathMenuRequest(hitLink));
    };
    const handlePointerDown = () => {
      handleSizeTrigger("pointer");
      clearSelectionAction();
      terminal.focus();
    };
    let mirrorWheelLineAccumulator = 0;
    const handleWheel = (event: WheelEvent) => {
      // Unscaled terminals let xterm handle wheel events natively without double-scrolling.
      if (mirrorScale >= 1 || event.deltaY === 0) return;

      const xtermCore = (
        terminal as unknown as {
          _core?: {
            coreMouseService?: {
              consumeWheelEvent?: (
                wheelEvent: WheelEvent,
                cellHeight: number | undefined,
                dpr: number | undefined,
              ) => number;
              triggerMouseEvent?: (mouseEvent: {
                col: number;
                row: number;
                x: number;
                y: number;
                button: number;
                action: number;
                ctrl: boolean;
                alt: boolean;
                shift: boolean;
              }) => boolean;
            };
            coreService?: {
              triggerDataEvent?: (data: string, wasUserInput?: boolean) => void;
            };
            _renderService?: {
              dimensions?: {
                css?: {
                  cell?: { width?: number; height?: number };
                  canvas?: { width?: number; height?: number };
                };
                device?: {
                  cell?: { height?: number };
                };
              };
            };
            _coreBrowserService?: { dpr?: number };
          };
        }
      )._core;

      const cssDims = xtermCore?._renderService?.dimensions?.css;
      const dpr = xtermCore?._coreBrowserService?.dpr ?? window.devicePixelRatio ?? 1;
      const cssCellHeight = cssDims?.cell?.height;
      const deviceCellHeight =
        xtermCore?._renderService?.dimensions?.device?.cell?.height ??
        (cssCellHeight && cssCellHeight > 0 ? cssCellHeight * dpr : 17 * dpr);

      const mouseMode = terminal.modes.mouseTrackingMode;
      // Matches xterm CoreMouseService: VT200, drag, and any handle wheel events; none and X10 do not.
      const mouseHandlesWheel =
        mouseMode === "vt200" || mouseMode === "drag" || mouseMode === "any";
      if (mouseHandlesWheel) {
        event.preventDefault();
        event.stopPropagation();
        noteUserInput();

        const coreMouseService = xtermCore?.coreMouseService;
        if (!coreMouseService?.consumeWheelEvent || !coreMouseService.triggerMouseEvent) {
          handleSizeTrigger("pointer");
          return;
        }
        const consumed = coreMouseService.consumeWheelEvent(event, deviceCellHeight, dpr);
        if (consumed === 0) return;

        const screenEl =
          terminal.element?.querySelector<HTMLElement>(".xterm-screen") ?? terminal.element;
        const rect = screenEl?.getBoundingClientRect();
        const rawX = rect ? (event.clientX - rect.left) / mirrorScale : 0;
        const rawY = rect ? (event.clientY - rect.top) / mirrorScale : 0;
        const safeRawX = Number.isFinite(rawX) ? rawX : 0;
        const safeRawY = Number.isFinite(rawY) ? rawY : 0;
        const cssCellWidth = cssDims?.cell?.width ?? 0;
        const cssCellH = cssDims?.cell?.height ?? 0;
        let x = 0;
        let y = 0;
        let col = 0;
        let row = 0;
        if (
          Number.isFinite(cssCellWidth) &&
          cssCellWidth > 0 &&
          Number.isFinite(cssCellH) &&
          cssCellH > 0
        ) {
          const rawCanvasW = cssDims?.canvas?.width;
          const rawCanvasH = cssDims?.canvas?.height;
          const canvasW =
            rawCanvasW !== undefined && Number.isFinite(rawCanvasW) && rawCanvasW > 0
              ? rawCanvasW
              : cssCellWidth * terminal.cols;
          const canvasH =
            rawCanvasH !== undefined && Number.isFinite(rawCanvasH) && rawCanvasH > 0
              ? rawCanvasH
              : cssCellH * terminal.rows;
          const clampedX = Math.min(Math.max(safeRawX, 0), Math.max(0, canvasW - 1));
          const clampedY = Math.min(Math.max(safeRawY, 0), Math.max(0, canvasH - 1));
          col = Math.min(
            Math.max(Math.floor(clampedX / cssCellWidth), 0),
            Math.max(0, terminal.cols - 1),
          );
          row = Math.min(
            Math.max(Math.floor(clampedY / cssCellH), 0),
            Math.max(0, terminal.rows - 1),
          );
          x = Math.floor(clampedX);
          y = Math.floor(clampedY);
        } else if (
          rect &&
          Number.isFinite(rect.width) &&
          rect.width > 0 &&
          Number.isFinite(rect.height) &&
          rect.height > 0
        ) {
          const unscaledW = rect.width / mirrorScale;
          const unscaledH = rect.height / mirrorScale;
          const clampedX = Math.min(Math.max(safeRawX, 0), Math.max(0, unscaledW - 1));
          const clampedY = Math.min(Math.max(safeRawY, 0), Math.max(0, unscaledH - 1));
          col = Math.min(
            Math.max(Math.floor((clampedX / unscaledW) * terminal.cols), 0),
            Math.max(0, terminal.cols - 1),
          );
          row = Math.min(
            Math.max(Math.floor((clampedY / unscaledH) * terminal.rows), 0),
            Math.max(0, terminal.rows - 1),
          );
          x = Math.floor(clampedX);
          y = Math.floor(clampedY);
        }
        coreMouseService.triggerMouseEvent({
          col,
          row,
          x,
          y,
          button: 4,
          action: event.deltaY < 0 ? 0 : 1,
          ctrl: event.ctrlKey,
          alt: event.altKey,
          shift: event.shiftKey,
        });
        handleSizeTrigger("pointer");
        return;
      }

      // Priority 2: Alternate buffer where mouse tracking does not handle wheel (none / X10):
      // match xterm CoreBrowserTerminal's wheel-to-cursor-key fallback.
      if (terminal.buffer.active.type === "alternate") {
        event.preventDefault();
        event.stopPropagation();
        noteUserInput();
        const consumed = xtermCore?.coreMouseService?.consumeWheelEvent
          ? xtermCore.coreMouseService.consumeWheelEvent(event, deviceCellHeight, dpr)
          : event.deltaMode === WheelEvent.DOM_DELTA_PIXEL
            ? Math.abs(event.deltaY) >= (cssCellHeight && cssCellHeight > 0 ? cssCellHeight : 17)
              ? Math.sign(event.deltaY)
              : 0
            : Math.sign(event.deltaY);
        if (consumed === 0) return;
        const cursorSeq = `\u001b${terminal.modes.applicationCursorKeysMode ? "O" : "["}${event.deltaY < 0 ? "A" : "B"}`;
        if (xtermCore?.coreService?.triggerDataEvent) {
          xtermCore.coreService.triggerDataEvent(cursorSeq, true);
        } else {
          sendTerminalInput(cursorSeq, "Terminal write failed");
        }
        return;
      }

      // Priority 3: Normal buffer — scroll xterm's scrollback without claiming size, and when
      // already at xterm's scrollback boundary on an overflowing mirror (0.5 readability floor),
      // let the browser scroll `mount` natively so both row 1 and the last row remain reachable.
      const activeBuffer = terminal.buffer.active;
      const bufferCanAdvance =
        (event.deltaY < 0 && activeBuffer.viewportY > 0) ||
        (event.deltaY > 0 && activeBuffer.viewportY < activeBuffer.baseY);
      if (!bufferCanAdvance) {
        // Already at xterm's scrollback boundary in this direction: reset fractional delta and
        // leave defaultPrevented === false so an overflowing mount scrolls natively.
        mirrorWheelLineAccumulator = 0;
        return;
      }
      // Buffer still has scrollback in this direction: claim the wheel gesture even for sub-line
      // trackpad deltas so the outer mount does not scroll prematurely.
      event.preventDefault();
      event.stopPropagation();

      const sensitivity =
        typeof terminal.options.scrollSensitivity === "number" &&
        Number.isFinite(terminal.options.scrollSensitivity)
          ? terminal.options.scrollSensitivity
          : 1;
      let linesDelta: number;
      if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) {
        mirrorWheelLineAccumulator = 0;
        linesDelta = Math.trunc(event.deltaY * sensitivity);
        if (linesDelta === 0) linesDelta = Math.sign(event.deltaY);
      } else if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) {
        mirrorWheelLineAccumulator = 0;
        linesDelta = Math.trunc(event.deltaY * terminal.rows * sensitivity);
        if (linesDelta === 0) linesDelta = Math.sign(event.deltaY) * terminal.rows;
      } else {
        const lineHeight = cssCellHeight && cssCellHeight > 0 ? cssCellHeight : 17;
        const scaled = (event.deltaY * sensitivity) / lineHeight;
        if (
          mirrorWheelLineAccumulator !== 0 &&
          Math.sign(mirrorWheelLineAccumulator) !== Math.sign(scaled)
        ) {
          mirrorWheelLineAccumulator = 0;
        }
        mirrorWheelLineAccumulator += scaled;
        linesDelta = Math.trunc(mirrorWheelLineAccumulator);
        mirrorWheelLineAccumulator -= linesDelta;
      }

      if (linesDelta !== 0) {
        terminal.scrollLines(linesDelta);
      }
    };
    // Mouse-capturing CLIs (Codex, opencode) would receive a plain drag and
    // leave nothing for Ctrl+C to copy. Invert xterm's force-selection
    // modifier: a plain drag selects, Shift (Option on macOS) + drag reaches
    // the app. A gesture sent to the app keeps the inversion through its drag
    // and release, which xterm reports from document listeners. A selection
    // gesture inverts only its mousedown: a synthesized Option on release would
    // trigger xterm's Option-click cursor movement on macOS.
    // xterm also clears its selection on every report it sends the app, so
    // while a selection exists a right-click is kept from the app (the copy
    // menu opens instead) and, under any-motion tracking, so is hover. Hover
    // stops at `.xterm-screen` (xterm's stable screen element), after xterm's
    // link detection there and before the report listener on `.xterm`.
    const forceSelectionKey = isMacPlatform(navigator.platform) ? "altKey" : "shiftKey";
    const invertForceSelectionKey = (event: MouseEvent) => {
      if (!physicalShiftKeys.has(event)) physicalShiftKeys.set(event, event.shiftKey);
      Object.defineProperty(event, forceSelectionKey, { value: !event[forceSelectionKey] });
    };
    let invertingGesture = false;
    const handleMouseDown = (event: MouseEvent) => {
      // A click outside xterm's element (a scaled mirror takes no pointer input) lands on the
      // unfocusable mount, whose default would take back the focus pointerdown gave xterm.
      if (!(event.target instanceof Node && terminal.element?.contains(event.target)))
        event.preventDefault();
      const tracking = terminal.modes.mouseTrackingMode !== "none";
      if (tracking && event.button === 2) {
        const viewportCell = pointerToViewportCell(event);
        const hitLink = viewportCell
          ? findPathLinkAtCell(viewportCell.col, viewportCellToBufferRow(viewportCell.viewportRow))
          : null;
        if (hitLink !== null) {
          // Intercept before xterm forwards button 2 to a mouse-tracking TUI.
          event.preventDefault();
          event.stopPropagation();
          lastHoveredViewportCellRef.current = viewportCell;
          return;
        }
        if (terminal.hasSelection()) {
          Object.defineProperty(event, forceSelectionKey, { value: true });
          return;
        }
      }
      if (event.button !== 0 || !tracking) {
        invertingGesture = false;
        return;
      }
      invertingGesture = event[forceSelectionKey];
      invertForceSelectionKey(event);
    };
    const handleHover = (event: MouseEvent) => {
      if (event.buttons === 0) {
        lastHoveredViewportCellRef.current = pointerToViewportCell(event);
      }
      if (
        event.buttons === 0 &&
        terminal.modes.mouseTrackingMode === "any" &&
        terminal.hasSelection()
      ) {
        event.stopPropagation();
      }
    };
    const handleGestureMouse = (event: MouseEvent) => {
      if (!invertingGesture) return;
      invertForceSelectionKey(event);
      if (event.type === "mouseup" && event.button === 0) invertingGesture = false;
    };
    // The program reads its own host's clipboard, never this client's, so a
    // pasted image is uploaded and the path of its server copy is pasted.
    const pasteAborts = new Set<AbortController>();
    const pendingIdentityPasteTimers = new Set<number>();
    cancelImagePastesRef.current = () => {
      for (const abort of pasteAborts) abort.abort();
      const pendingPastes = pendingDriverKindPastesRef.current;
      pendingDriverKindPastesRef.current = [];
      for (const entry of pendingPastes) entry.cancel();
      for (const timer of pendingIdentityPasteTimers) window.clearTimeout(timer);
      pendingIdentityPasteTimers.clear();
    };
    const pasteTerminalText = (text: string, fromDomPasteEvent: boolean): boolean => {
      if (text === "") return false;
      const driver = readDriverKind();
      if (driver === "antigravity") {
        const prepared = prepareAntigravityTextPaste(text, terminal.modes.bracketedPasteMode);
        if (prepared !== null) {
          if (inputBlocked()) return true;
          terminal.clearSelection();
          terminal.scrollToBottom();
          if (prepared.length > 0) {
            sendTerminalInput(prepared, "Failed to paste into terminal");
          }
          return true;
        }
        if (!fromDomPasteEvent && !inputBlocked()) {
          terminal.paste(text);
        }
        return !fromDomPasteEvent;
      }
      // On an ID-only reveal whose live summary has not arrived yet, reserve the paste's
      // queue slot until summary metadata confirms whether this is an Antigravity terminal
      // so an immediate multiline paste (or one containing `\x1b[201~`) cannot bypass
      // bracketed-paste protection or delimiter sanitization (#431).
      if (
        readDriverKindPending() &&
        (text.includes("\n") || text.includes("\r") || text.includes(BRACKETED_PASTE_END))
      ) {
        if (!replyGuard.acceptInput() || inputBlocked()) return true;
        terminal.clearSelection();
        terminal.scrollToBottom();
        const generation = readTerminalGeneration();
        const fallback = { remaining: 0, message: "Failed to paste into terminal" };
        inputBinding.pendingFallbacks.push(fallback);
        const removeFallback = () => {
          const index = inputBinding.pendingFallbacks.indexOf(fallback);
          if (index !== -1) {
            inputBinding.pendingFallbacks.splice(index, 1);
          }
        };
        const fill = inputScheduler.reserve(inputOrigin(text));
        let settled = false;
        let pendingEntry: {
          resolve: (kind: ProviderDriverKind | null) => void;
          cancel: () => void;
        } | null = null;
        const removePendingEntry = () => {
          if (!pendingEntry) return;
          const index = pendingDriverKindPastesRef.current.indexOf(pendingEntry);
          if (index !== -1) {
            pendingDriverKindPastesRef.current.splice(index, 1);
          }
          pendingEntry = null;
        };
        const finish = (resolved: ProviderDriverKind | null) => {
          if (settled) return;
          settled = true;
          removePendingEntry();
          window.clearTimeout(timer);
          pendingIdentityPasteTimers.delete(timer);
          if (disposed || inputBlocked() || readTerminalGeneration() !== generation) {
            removeFallback();
            fill(null);
            return;
          }
          const bracketed = terminal.modes.bracketedPasteMode;
          let payload: string;
          if (resolved === "antigravity") {
            payload =
              prepareAntigravityTextPaste(text, bracketed) ??
              (bracketed
                ? `${BRACKETED_PASTE_START}${text.replace(/\r\n|\n/g, "\r")}${BRACKETED_PASTE_END}`
                : text.replace(/\r\n|\n/g, "\r"));
          } else {
            const normalized = text.replace(/\r\n|\n/g, "\r");
            payload = bracketed
              ? `${BRACKETED_PASTE_START}${normalized}${BRACKETED_PASTE_END}`
              : normalized;
          }
          if (payload.length > 0) {
            fallback.remaining = payload.length;
            fill(payload);
          } else {
            removeFallback();
            fill(null);
          }
        };
        const cancel = () => {
          if (settled) return;
          settled = true;
          removePendingEntry();
          removeFallback();
          window.clearTimeout(timer);
          pendingIdentityPasteTimers.delete(timer);
          fill(null);
        };
        const timer = window.setTimeout(() => {
          if (readDriverKindPending()) {
            cancel();
            if (!disposed) {
              writeSystemMessage(
                terminal,
                "Paste cancelled because terminal identity did not arrive in time. Retry pasting.",
              );
            }
            return;
          }
          finish(readDriverKind());
        }, 1500);
        pendingIdentityPasteTimers.add(timer);
        pendingEntry = { resolve: finish, cancel };
        pendingDriverKindPastesRef.current.push(pendingEntry);
        return true;
      }
      if (!fromDomPasteEvent && !inputBlocked()) {
        terminal.paste(text);
        return true;
      }
      return false;
    };

    const unregisterTerminalEditActions = registerTerminalEditActions(mount, {
      copySelection: async () => {
        const selected = terminal.getSelection();
        if (selected.length > 0) {
          await copySelectionText(selected, () => terminalRef.current === terminal);
        }
      },
      pasteText: (text) => {
        pasteTerminalText(text, false);
      },
    });

    const handlePaste = (event: ClipboardEvent) => {
      const data = event.clipboardData;
      if (!data) return;
      const text = data.getData("text/plain");
      if (text !== "") {
        if (pasteTerminalText(text, true)) {
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }
      const image = Array.from(data.files).find((file) => file.type.startsWith("image/"));
      if (!image) return;
      event.preventDefault();
      event.stopPropagation();
      if (inputBlocked()) return;
      if (!isTerminalImagePasteMimeType(image.type)) {
        writeSystemMessage(terminal, "Image paste supports PNG, JPEG, GIF and WebP images.");
        return;
      }
      const abort = new AbortController();
      const staging = stageImagePaste(image, image.type, abort.signal);
      if (staging === null) {
        writeSystemMessage(
          terminal,
          "Image paste needs a newer BiBCode server on this environment.",
        );
        return;
      }
      // Input typed during the upload waits behind the path in the terminal's
      // persistent input queue, so Enter cannot submit the prompt early.
      const generation = readTerminalGeneration();
      const bracketedAtPaste = terminal.modes.bracketedPasteMode;
      const fallback = { remaining: 0, message: "Terminal write failed" };
      inputBinding.pendingFallbacks.push(fallback);
      const fill = inputScheduler.reserve(inputOrigin());
      pasteAborts.add(abort);
      setImagePastesPending((count) => count + 1);
      void staging.then((result) => {
        pasteAborts.delete(abort);
        setImagePastesPending((count) => count - 1);
        let path: string | null = null;
        if (result._tag === "Success") {
          if (readTerminalGeneration() === generation) path = result.value;
          else if (!disposed) {
            writeSystemMessage(terminal, "Image paste dropped: the terminal restarted.");
          }
        } else if (!disposed && !isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          writeSystemMessage(
            terminal,
            `Image paste failed: ${error instanceof Error ? error.message : "upload error"}`,
          );
        }
        if (inputBlocked()) path = null;
        const quoted = path === null ? null : quoteTerminalPastePath(path, readServerOs());
        // The program may toggle bracketed paste while the image uploads.
        const bracketed = disposed ? bracketedAtPaste : terminal.modes.bracketedPasteMode;
        const text = quoted === null ? null : bracketed ? `\x1b[200~${quoted}\x1b[201~` : quoted;
        if (text !== null) {
          fallback.remaining = text.length;
          fallback.message = "Image paste failed";
        }
        fill(text);
      });
    };
    const ownerDocument = mount.ownerDocument;
    for (const type of TERMINAL_USER_INPUT_EVENTS)
      mount.addEventListener(type, noteUserInput, { capture: true, passive: true });
    mount.addEventListener("paste", handlePaste, true);
    mount.addEventListener("mousedown", handleMouseDown, true);
    const screenElement = mount.querySelector<HTMLElement>(".xterm-screen");
    screenElement?.addEventListener("mousemove", handleHover);
    screenElement?.addEventListener("mouseleave", clearHoveredViewportCell);
    mount.addEventListener("mouseleave", clearHoveredViewportCell);
    ownerDocument.addEventListener("mousemove", handleGestureMouse, true);
    ownerDocument.addEventListener("mouseup", handleGestureMouse, true);
    mount.addEventListener("contextmenu", handleContextMenu, true);
    mount.addEventListener("keydown", handleContextMenuKeyDown, true);
    mount.addEventListener("pointerdown", handlePointerDown);
    mount.addEventListener("wheel", handleWheel, { passive: false });
    const handleFocus = () => handleSizeTrigger("focus");
    const handleWindowFocus = () => {
      if (mount.contains(document.activeElement)) handleFocus();
    };
    mount.addEventListener("focusin", handleFocus);
    window.addEventListener("focus", handleWindowFocus);

    const themeObserver = new MutationObserver(() => {
      const activeTerminal = terminalRef.current;
      if (!activeTerminal) return;
      // <html> class/style churn (tooltips, scroll locks) fires this observer
      // far more often than the theme changes; a repaint rebuilds the glyph
      // atlas, so skip it unless the resolved theme actually differs.
      repaintTerminalTheme(
        activeTerminal,
        readEffectiveTerminalTheme(),
        containerRef.current,
        readLaunchPalette(),
        readAppThemeIsBuiltin(),
      );
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style"],
    });

    const fitTimer = window.setTimeout(() => {
      const activeTerminal = terminalRef.current;
      const activeFitAddon = fitAddonRef.current;
      if (!activeTerminal || !activeFitAddon) return;
      handleSizeTrigger("layout");
    }, 30);

    return () => {
      if (disposed) return;
      disposed = true;
      updateMirroringSize(null);
      setFitKept(false);

      resizeRendererGenerationRef.current += 1;
      lastRequestedSizeRef.current = null;
      window.clearTimeout(fitTimer);
      if (resizeRetryTimer !== null) window.clearTimeout(resizeRetryTimer);
      if (deferredClaimTimer !== null) window.clearTimeout(deferredClaimTimer);
      if (keypressMeasureFrame !== null) window.cancelAnimationFrame(keypressMeasureFrame);
      outputSink.dispose();
      replyGuard.dispose();
      if (rendererRef.current === renderer) rendererRef.current = null;
      setRendererAttachmentInput(null);
      unregisterSizeReader();
      inputDisposable.dispose();
      binaryInputDisposable.dispose();
      selectionDisposable.dispose();
      hoverScrollDisposable?.dispose();
      terminalLinksDisposable.dispose();
      clearSelectionAction();
      cancelImagePastesRef.current();
      cancelImagePastesRef.current = () => undefined;
      for (const type of TERMINAL_USER_INPUT_EVENTS)
        mount.removeEventListener(type, noteUserInput, true);
      mount.removeEventListener("paste", handlePaste, true);
      mount.removeEventListener("mousedown", handleMouseDown, true);
      screenElement?.removeEventListener("mousemove", handleHover);
      screenElement?.removeEventListener("mouseleave", clearHoveredViewportCell);
      mount.removeEventListener("mouseleave", clearHoveredViewportCell);
      ownerDocument.removeEventListener("mousemove", handleGestureMouse, true);
      ownerDocument.removeEventListener("mouseup", handleGestureMouse, true);
      mount.removeEventListener("contextmenu", handleContextMenu, true);
      mount.removeEventListener("keydown", handleContextMenuKeyDown, true);
      mount.removeEventListener("pointerdown", handlePointerDown);
      unregisterTerminalEditActions();
      mount.removeEventListener("wheel", handleWheel);
      mount.removeEventListener("focusin", handleFocus);
      window.removeEventListener("focus", handleWindowFocus);
      themeObserver.disconnect();
      followOutput?.dispose();
      if (inputBinding.renderer?.owner === rendererOwner) {
        inputBinding.renderer = null;
      }
      if (inputSchedulerRef.current === inputScheduler) {
        inputSchedulerRef.current = null;
      }
      if (terminalRef.current === terminal) {
        terminalRef.current = null;
      }
      if (fitAddonRef.current === fitAddon) {
        fitAddonRef.current = null;
      }
      webglGenerationRef.current += 1;
      const activeWebglLifecycle = webglLifecycleRef.current;
      if (activeWebglLifecycle?.terminal === terminal) {
        activeWebglLifecycle.dispose();
        if (webglLifecycleRef.current === activeWebglLifecycle) {
          webglLifecycleRef.current = null;
        }
      }
      terminal.dispose();
    };
    // Focus is handled by a separate activation effect so it never tears down this renderer.
  }, [
    terminalTargetKey,
    runTerminalResize,
    runReadTerminalSize,
    runResetInput,
    runTerminalWrite,
    canAttachTerminal,
    terminalLaunch,
    environmentId,
    shouldRender,
    terminalId,
    threadId,
    sizeOwnership,
    orderedInput,
    userInputClaim,
    sizeHandOver,
    viewportSizeClaim,
  ]);

  useEffect(() => {
    const renderer = rendererRef.current;
    if (
      !shouldRender ||
      !renderer ||
      transcriptRuntime === null ||
      rendererEpoch !== rendererEpochRef.current
    )
      return;
    let generation: number | null = null;
    const attachment = transcriptRuntime.attachRenderer((signal) => {
      const metadata = transcriptRuntime.metadata();
      const claimOnAttach = signal.type === "reset" && generation !== metadata.generation;
      generation = metadata.generation;
      // A reset is published after its snapshot's status, so this is the replayed session's.
      renderer.render(signal, claimOnAttach, metadata.status === "exited");
    }, renderer.sizeClaim);
    return () => attachment.detach();
  }, [shouldRender, transcriptRuntime, rendererEpoch]);

  useEffect(() => {
    const activeTerminal = terminalRef.current;
    if (!activeTerminal) return;
    repaintTerminalTheme(
      activeTerminal,
      effectiveTerminalTheme,
      containerRef.current,
      readLaunchPalette(),
      readAppThemeIsBuiltin(),
    );
  }, [effectiveTerminalTheme]);

  useEffect(() => {
    const terminal = terminalRef.current;
    const fitAddon = fitAddonRef.current;
    // A renderer created after this effect last ran is repainted once its epoch commits.
    if (
      !shouldRender ||
      terminal === null ||
      fitAddon === null ||
      rendererEpoch !== rendererEpochRef.current
    )
      return;

    terminal.options.fontFamily = terminalFontFamily;
    const rendererGeneration = resizeRendererGenerationRef.current;
    let cancelled = false;

    void ensureBundledTerminalFontLoaded().then(() => {
      if (
        cancelled ||
        resizeRendererGenerationRef.current !== rendererGeneration ||
        terminalRef.current !== terminal ||
        fitAddonRef.current !== fitAddon
      ) {
        return;
      }

      // xterm measured the cell before the font loaded, or not at all for an equal family.
      if (remeasureTerminalCharSize(terminal)) rendererRef.current?.cellChanged();
      terminal.clearTextureAtlas();
      rendererRef.current?.size("layout");
      terminal.refresh(0, terminal.rows - 1);
      if (terminalSizeDiagnosticsEnabled()) rendererRef.current?.diagnose("font", "done");
    });

    return () => {
      cancelled = true;
    };
  }, [shouldRender, terminalFontFamily, rendererEpoch]);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (
      !shouldRender ||
      !webglEnabled ||
      !hasAuthoritativeTerminalState ||
      terminal === null ||
      webglFailedRef.current
    ) {
      return;
    }
    // A stale render's epoch means a fresh terminal was just created and this
    // effect will re-run once the epoch state commits — attaching now would
    // create a second context for the same terminal.
    if (rendererEpoch !== rendererEpochRef.current) {
      return;
    }

    const generation = webglGenerationRef.current + 1;
    webglGenerationRef.current = generation;
    let cleanedUp = false;
    let lifecycle: WebglLifecycle | null = null;
    const isCurrent = () =>
      !cleanedUp && webglGenerationRef.current === generation && terminalRef.current === terminal;

    let stage: WebglFailureStage = "import failed";
    void (async () => {
      try {
        const { WebglAddon } = await loadTerminalWebglAddon();
        if (!isCurrent()) return;

        stage = "addon creation failed";
        const addon = new WebglAddon();
        lifecycle = createWebglLifecycle(addon, terminal);
        stage = "addon load failed";
        terminal.loadAddon(addon);
        if (!isCurrent()) {
          lifecycle.dispose();
          return;
        }

        // WebKit never reports a canvas's exact device-pixel box, and the addon
        // responds by disconnecting its own observer for good, so the backing
        // store keeps a rounded size and the compositor rescales every glyph.
        const webglCanvas = webglCanvasFrom(addon);
        if (webglCanvas) {
          lifecycle.setDevicePixelDisposable(
            observeCanvasDevicePixelSize(webglCanvas, (width, height) => {
              if (terminalRef.current !== terminal) return;
              if (!resizeWebglCanvasBackingStore(addon, width, height)) return;
              terminal.refresh(0, terminal.rows - 1);
            }),
          );
        }

        const contextLossDisposable = addon.onContextLoss(() => {
          const activeLifecycle = lifecycle;
          if (activeLifecycle === null || activeLifecycle.disposed) return;
          webglFailedRef.current = true;
          activeLifecycle.dispose();
          if (webglLifecycleRef.current === activeLifecycle) {
            webglLifecycleRef.current = null;
          }
          recordWebglDiagnosticOnce("context lost");
        });
        lifecycle.setContextLossDisposable(contextLossDisposable);
        if (!isCurrent() || lifecycle.disposed) {
          lifecycle.dispose();
          return;
        }

        webglLifecycleRef.current = lifecycle;
      } catch (error) {
        lifecycle?.dispose();
        if (!isCurrent()) return;

        webglFailedRef.current = true;
        if (webglLifecycleRef.current === lifecycle) {
          webglLifecycleRef.current = null;
        }
        recordWebglDiagnosticOnce(stage, error);
      }
    })();

    return () => {
      cleanedUp = true;
      if (webglGenerationRef.current === generation) {
        webglGenerationRef.current += 1;
      }
      lifecycle?.dispose();
      if (webglLifecycleRef.current === lifecycle) {
        webglLifecycleRef.current = null;
      }
    };
  }, [
    recordWebglDiagnosticOnce,
    shouldRender,
    hasAuthoritativeTerminalState,
    webglEnabled,
    rendererEpoch,
  ]);

  useEffect(() => {
    if (!shouldRender || !hasAuthoritativeTerminalState) return;

    const previous = previousMetadataRef.current;
    const suppressThemeRestartExit =
      themeRestartPending && (terminalStatus === "closed" || terminalStatus === "exited");
    previousMetadataRef.current = {
      error: terminalError,
      status: suppressThemeRestartExit ? previous.status : terminalStatus,
    };
    const terminal = terminalRef.current;

    if (terminal !== null && terminalError !== null && terminalError !== previous.error) {
      writeSystemMessage(terminal, terminalError);
    }

    if (suppressThemeRestartExit) {
      return;
    }
    if (terminalStatus === "running") {
      hasHandledExitRef.current = false;
    } else if (
      (terminalStatus === "closed" || terminalStatus === "exited") &&
      terminalStatus !== previous.status &&
      !hasHandledExitRef.current
    ) {
      hasHandledExitRef.current = true;
      if (terminal !== null) {
        writeSystemMessage(
          terminal,
          terminalStatus === "closed" ? "Terminal closed" : "Process exited",
        );
      }
      handleSessionExited();
    }
  }, [
    hasAuthoritativeTerminalState,
    shouldRender,
    terminalError,
    terminalStatus,
    themeRestartPending,
  ]);

  useEffect(() => {
    if (!shouldRender || transcriptRuntime === null) return;
    const binding = terminalInputBindings.get(
      terminalInputKey(environmentId, threadId, terminalId),
    );
    if (!binding || binding.renderer?.terminal !== terminalRef.current) return;
    // Prepared input follows the server's ordering mode, so a capability flip prepares again.
    binding.ordered = orderedInput;
    const previous = binding.attachment;
    if (
      previous !== null &&
      (previous.runtime !== transcriptRuntime || previous.generation !== terminalGeneration)
    ) {
      inputSchedulerRef.current?.reset();
    }
    binding.attachment = { runtime: transcriptRuntime, generation: terminalGeneration };
    setInputReattaching(false);
    const generation = binding.generation;
    void runPrepareInput({ environmentId, input: { threadId, terminalId } }).then((result) => {
      if (
        generation !== binding.generation ||
        result._tag === "Success" ||
        isAtomCommandInterrupted(result)
      )
        return;
      const error = squashAtomCommandFailure(result);
      binding.error = error instanceof Error ? error.message : "Terminal input could not connect.";
      binding.renderer?.onInputError(binding.error);
    });
  }, [
    environmentId,
    orderedInput,
    runPrepareInput,
    shouldRender,
    terminalGeneration,
    terminalId,
    threadId,
    transcriptRuntime,
  ]);

  useEffect(() => {
    const generation = focusGenerationRef.current + 1;
    focusGenerationRef.current = generation;
    if (
      !autoFocus ||
      !shouldRender ||
      transcriptRuntime === null ||
      fulfilledFocusRequestIdRef.current === focusRequestId
    ) {
      return;
    }
    const terminal = terminalRef.current;
    const fitAddon = fitAddonRef.current;
    if (!terminal || !fitAddon) return;
    const frame = window.requestAnimationFrame(() => {
      if (
        focusGenerationRef.current !== generation ||
        terminalRef.current !== terminal ||
        fitAddonRef.current !== fitAddon
      ) {
        return;
      }
      fulfilledFocusRequestIdRef.current = focusRequestId;
      // Focusing the pane by using its own Activity panel must not pull focus
      // back into the terminal: the panel keeps it, so Escape still collapses it.
      const activityHost = containerRef.current?.parentElement?.querySelector(
        "[data-provider-terminal-activity-host]",
      );
      if (activityHost?.contains(document.activeElement)) return;
      terminal.focus();
    });
    return () => {
      focusGenerationRef.current += 1;
      window.cancelAnimationFrame(frame);
    };
  }, [autoFocus, focusRequestId, shouldRender, transcriptRuntime]);

  useEffect(() => {
    const container = containerRef.current;
    if (!shouldRender || !container) return;

    let frame: number | null = null;
    let refreshTimer: number | null = null;
    const scheduleResize = () => {
      if (frame !== null) {
        window.cancelAnimationFrame(frame);
        frame = null;
      }
      if (refreshTimer !== null) {
        window.clearTimeout(refreshTimer);
        refreshTimer = null;
      }
      if (isCenterPanelResizing(container)) return;
      const terminal = terminalRef.current;
      const fitAddon = fitAddonRef.current;
      if (!terminal || !fitAddon) return;
      const resizeRendererGeneration = resizeRendererGenerationRef.current;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        if (isCenterPanelResizing(container)) return;
        if (terminalRef.current !== terminal || fitAddonRef.current !== fitAddon) return;
        rendererRef.current?.size("layout");
        refreshTimer = window.setTimeout(() => {
          refreshTimer = null;
          if (isCenterPanelResizing(container)) return;
          if (
            resizeRendererGenerationRef.current !== resizeRendererGeneration ||
            terminalRef.current !== terminal ||
            fitAddonRef.current !== fitAddon
          ) {
            return;
          }
          terminal.clearTextureAtlas();
          terminal.refresh(0, terminal.rows - 1);
          if (terminalSizeDiagnosticsEnabled()) rendererRef.current?.diagnose("repaint", "done");
        }, 50);
        if (terminalSizeDiagnosticsEnabled()) rendererRef.current?.diagnose("repaint", "scheduled");
      });
    };
    const observer = new ResizeObserver(scheduleResize);
    observer.observe(container);
    const workspace = container.closest("[data-center-panel-workspace]");
    workspace?.addEventListener(CENTER_PANEL_RESIZE_END_EVENT, scheduleResize);
    // xterm rounds row heights in device pixels, so a display scale change alters
    // how many rows fit an unchanged box, which the ResizeObserver never reports.
    let pixelRatioQuery: MediaQueryList | null = null;
    const watchPixelRatio = () => {
      pixelRatioQuery?.removeEventListener("change", handlePixelRatioChange);
      pixelRatioQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      pixelRatioQuery.addEventListener("change", handlePixelRatioChange);
    };
    function handlePixelRatioChange() {
      watchPixelRatio();
      if (terminalSizeDiagnosticsEnabled()) rendererRef.current?.diagnose("pixel-ratio", "none");
      // Rounded rows change the fit as a box change does, so the claim waits as well (#348).
      rendererRef.current?.cellChanged();
      scheduleResize();
    }
    watchPixelRatio();
    // A font that loads later changes the cell without changing the box (#348).
    const fonts = typeof document.fonts?.addEventListener === "function" ? document.fonts : null;
    const handleFontLoadingDone = () => {
      const terminal = terminalRef.current;
      if (terminal && remeasureTerminalCharSize(terminal)) rendererRef.current?.cellChanged();
      scheduleResize();
    };
    fonts?.addEventListener("loadingdone", handleFontLoadingDone);

    return () => {
      fonts?.removeEventListener("loadingdone", handleFontLoadingDone);
      pixelRatioQuery?.removeEventListener("change", handlePixelRatioChange);
      observer.disconnect();
      workspace?.removeEventListener(CENTER_PANEL_RESIZE_END_EVENT, scheduleResize);
      if (frame !== null) {
        window.cancelAnimationFrame(frame);
      }
      if (refreshTimer !== null) {
        window.clearTimeout(refreshTimer);
      }
    };
  }, [shouldRender]);

  useEffect(() => {
    const terminal = terminalRef.current;
    const fitAddon = fitAddonRef.current;
    if (!shouldRender || !terminal || !fitAddon || rendererEpoch !== rendererEpochRef.current)
      return;
    const resizeRendererGeneration = resizeRendererGenerationRef.current;
    const frame = window.requestAnimationFrame(() => {
      if (
        resizeRendererGenerationRef.current !== resizeRendererGeneration ||
        terminalRef.current !== terminal
      )
        return;
      rendererRef.current?.size("layout");
    });
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [rendererEpoch, shouldRender]);
  return (
    <div
      ref={setPaneElement}
      className="relative flex h-full w-full flex-col overflow-hidden rounded-[4px] bg-background"
    >
      <div
        ref={containerRef}
        className="min-h-0 w-full flex-1 overflow-hidden"
        data-terminal-xterm-mount={terminalId}
      />
      {shouldRender && sizeOwnership && mirroringSize !== null ? (
        <div
          role="status"
          className="absolute inset-x-2 top-10 z-20 flex max-w-sm flex-wrap items-center gap-2 rounded-md border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-md"
        >
          <span>
            Sized for another window.
            {mirroringSize < 1 ? ` Shown at ${Math.floor(mirroringSize * 100)}%.` : ""}
            {fitKept ? " The server kept this size." : ""}
          </span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => rendererRef.current?.fit()}
          >
            Fit to this window
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Dismiss terminal size notice"
            onClick={() => rendererRef.current?.dismissSizeNotice()}
          >
            <XIcon className="size-3.5" />
          </Button>
        </div>
      ) : null}
      {enableTerminalAgentActivity && shouldRender && command?.activity !== undefined ? (
        // In the pane's own layout: an open panel takes rows from the terminal,
        // which refits and resizes its PTY, and collapsing gives them back.
        <div
          className="shrink-0 px-2 pt-1.5 pb-2 empty:hidden"
          data-provider-terminal-activity-host={terminalId}
        >
          <ProviderTerminalActivityDock
            threadRef={threadRef}
            terminalId={terminalId}
            activity={command.activity}
            visible={shouldRender}
            compact={false}
            paneElement={paneElement}
          />
        </div>
      ) : null}
      {shouldRender && transcriptRuntime === null && terminalError !== null ? (
        <div
          role="alert"
          className="absolute inset-0 flex items-center justify-center px-4 text-center text-xs text-destructive"
        >
          {terminalError}
        </div>
      ) : null}
      {shouldRender && imagePastesPending > 0 ? (
        <div
          role="status"
          className="absolute top-2 left-2 z-20 flex items-center gap-3 rounded-md border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-md"
        >
          <span>Uploading pasted image… Typing continues after it.</span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => cancelImagePastesRef.current()}
          >
            Cancel
          </Button>
        </div>
      ) : null}
      {shouldRender && orderedInput && inputError !== null ? (
        <div
          role="alert"
          className="absolute inset-x-2 bottom-2 z-20 flex items-center gap-3 rounded-md border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-md"
        >
          <span className="min-w-0 flex-1">{inputError}</span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={inputReattaching}
            onClick={() => {
              setInputReattaching(true);
              terminalSession.reattach();
            }}
          >
            {inputReattaching ? "Reconnecting…" : "Reconnect input"}
          </Button>
        </div>
      ) : null}
      {showCodexThemeNotice ? (
        <div className="absolute top-2 right-2 z-10 flex max-w-sm items-center gap-2 rounded-md border bg-popover px-2.5 py-2 text-xs text-popover-foreground shadow-md">
          <span>This terminal cached the previous theme.</span>
          <Button
            type="button"
            size="xs"
            disabled={themeRestartPending || workspaceUnavailable !== null}
            title={workspaceUnavailable ?? undefined}
            aria-label={`Restart ${terminalLabel} to apply ${resolvedTheme === "light" ? "Light" : "Dark"} theme`}
            onClick={restartForTheme}
          >
            {themeRestartPending ? "Restarting…" : "Restart to apply"}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Dismiss terminal theme notice"
            disabled={themeRestartPending}
            onClick={() =>
              setDismissedThemeNotice({
                generation: terminalGeneration,
                targetTheme: resolvedTheme,
              })
            }
          >
            <XIcon className="size-3.5" />
          </Button>
          {visibleThemeRestartError ? (
            <span role="alert" className="text-destructive">
              {visibleThemeRestartError}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export type TerminalPanelOwner = "center-panel" | "right-panel";

interface ThreadTerminalPanelProps {
  readonly owner: TerminalPanelOwner;
  threadRef: ScopedThreadRef;
  threadId: ThreadId;
  cwd: string;
  worktreePath?: string | null;
  runtimeEnv?: Record<string, string>;
  terminalIds: string[];
  activeTerminalId: string;
  terminalGroups: ThreadTerminalGroup[];
  activeTerminalGroupId: string;
  focusRequestId: number;
  focusEligible?: boolean;
  onSplitTerminal?: (() => void) | undefined;
  onSplitTerminalVertical?: (() => void) | undefined;
  onNewTerminal?: (() => void) | undefined;
  splitShortcutLabel?: string | undefined;
  splitVerticalShortcutLabel?: string | undefined;
  newShortcutLabel?: string | undefined;
  closeShortcutLabel?: string | undefined;
  onActiveTerminalChange: (terminalId: string) => void;
  onCloseTerminal: (terminalId: string) => void;
  onAddTerminalContext: (selection: TerminalContextSelection) => void;
  /** False when no chat owns the terminal; see `TerminalViewport`. */
  chatThread?: boolean;
  /** False when the terminal has no project workspace (e.g. standalone ServerTerminalPanel). */
  hasWorkspace?: boolean;
  /** See `TerminalViewport`. */
  attachOnly?: boolean;
  keybindings: ResolvedKeybindingsConfig;
  /** Prefer server-provided tab titles when present (e.g. active subprocess name). */
  terminalLabelsById?: ReadonlyMap<string, string>;
  /** Structured launch commands for provider terminals that have not started yet. */
  terminalCommandsById?: ReadonlyMap<string, TerminalLaunchCommand>;
  /** Resolved provider driver kinds per terminal id (including ID-only reveals from live summaries). */
  terminalDriverKindsById?: ReadonlyMap<string, ProviderDriverKind>;
  /** Terminal ids revealed by ID whose live summary metadata has not arrived yet (#431). */
  pendingDriverKindTerminalIds?: ReadonlySet<string>;
  /** Prefer per-session launch locations when the server already knows a terminal. */
  terminalLaunchLocationsById?: ReadonlyMap<string, TerminalLaunchLocation>;
  workspaceUnavailable?: string | null;
  /** The AI Terminals among `terminalIds`; only these show Send to agent. */
  aiTerminalIds?: ReadonlySet<string>;
}

// The control keeps its composer size (28px target, 16px icon), so the toolbars grow to hold it.
const TOOLBAR_SEND_CLASS = "inline-flex items-center gap-0.5 p-0.5";

interface TerminalActionButtonProps {
  label: string;
  className: string;
  onClick: () => void;
  children: ReactNode;
  disabledReason?: string | null;
}

function TerminalActionButton({
  label,
  className,
  onClick,
  children,
  disabledReason = null,
}: TerminalActionButtonProps) {
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        render={
          <button
            type="button"
            className={className}
            onClick={onClick}
            aria-label={label}
            disabled={disabledReason !== null}
            title={disabledReason ?? undefined}
          />
        }
      >
        {children}
      </PopoverTrigger>
      <PopoverPopup
        tooltipStyle
        side="bottom"
        sideOffset={6}
        align="center"
        className="pointer-events-none select-none"
      >
        {disabledReason ?? label}
      </PopoverPopup>
    </Popover>
  );
}

export default function ThreadTerminalPanel({
  owner,
  threadRef,
  threadId,
  cwd,
  worktreePath,
  runtimeEnv,
  terminalIds,
  activeTerminalId,
  terminalGroups,
  activeTerminalGroupId,
  focusRequestId,
  focusEligible = true,
  onSplitTerminal,
  onSplitTerminalVertical,
  onNewTerminal,
  splitShortcutLabel,
  splitVerticalShortcutLabel,
  newShortcutLabel,
  closeShortcutLabel,
  onActiveTerminalChange,
  onCloseTerminal,
  onAddTerminalContext,
  chatThread = true,
  hasWorkspace = chatThread,
  attachOnly = false,
  keybindings,
  terminalLabelsById,
  terminalCommandsById,
  terminalDriverKindsById,
  pendingDriverKindTerminalIds,
  terminalLaunchLocationsById,
  workspaceUnavailable = null,
  aiTerminalIds,
}: ThreadTerminalPanelProps) {
  const normalizedTerminalIds = useMemo(() => {
    const normalizedIds: string[] = [];
    const seen = new Set<string>();
    for (const id of terminalIds) {
      const trimmedId = id.trim();
      if (trimmedId.length === 0 || seen.has(trimmedId)) continue;
      seen.add(trimmedId);
      normalizedIds.push(trimmedId);
    }
    return normalizedIds;
  }, [terminalIds]);

  const resolvedActiveTerminalId =
    normalizedTerminalIds.length === 0
      ? ""
      : normalizedTerminalIds.includes(activeTerminalId)
        ? activeTerminalId
        : (normalizedTerminalIds[0] ?? "");

  const resolvedTerminalGroups = useMemo(() => {
    if (normalizedTerminalIds.length === 0) {
      return [];
    }
    const validTerminalIdSet = new Set(normalizedTerminalIds);
    const assignedTerminalIds = new Set<string>();
    const usedGroupIds = new Set<string>();
    const nextGroups: ThreadTerminalGroup[] = [];

    const assignUniqueGroupId = (groupId: string): string => {
      if (!usedGroupIds.has(groupId)) {
        usedGroupIds.add(groupId);
        return groupId;
      }
      let suffix = 2;
      while (usedGroupIds.has(`${groupId}-${suffix}`)) {
        suffix += 1;
      }
      const uniqueGroupId = `${groupId}-${suffix}`;
      usedGroupIds.add(uniqueGroupId);
      return uniqueGroupId;
    };

    for (const terminalGroup of terminalGroups) {
      const nextTerminalIds: string[] = [];
      const seenGroupTerminalIds = new Set<string>();
      for (const id of terminalGroup.terminalIds) {
        const terminalId = id.trim();
        if (terminalId.length === 0) continue;
        if (seenGroupTerminalIds.has(terminalId)) continue;
        seenGroupTerminalIds.add(terminalId);
        if (!validTerminalIdSet.has(terminalId)) continue;
        if (assignedTerminalIds.has(terminalId)) continue;
        nextTerminalIds.push(terminalId);
      }
      if (nextTerminalIds.length === 0) continue;

      for (const terminalId of nextTerminalIds) {
        assignedTerminalIds.add(terminalId);
      }

      const baseGroupId =
        terminalGroup.id.trim().length > 0
          ? terminalGroup.id.trim()
          : `group-${nextTerminalIds[0] ?? normalizedTerminalIds[0] ?? ""}`;
      nextGroups.push({
        id: assignUniqueGroupId(baseGroupId),
        terminalIds: nextTerminalIds,
        ...(terminalGroup.splitDirection === "vertical"
          ? { splitDirection: "vertical" as const }
          : {}),
      });
    }

    for (const terminalId of normalizedTerminalIds) {
      if (assignedTerminalIds.has(terminalId)) continue;
      nextGroups.push({
        id: assignUniqueGroupId(`group-${terminalId}`),
        terminalIds: [terminalId],
      });
    }

    const terminalOrderIndex = new Map(
      normalizedTerminalIds.map((id, index) => [id, index] as const),
    );
    nextGroups.sort((left, right) => {
      const rank = (ids: readonly string[]) =>
        Math.min(...ids.map((id) => terminalOrderIndex.get(id) ?? Number.POSITIVE_INFINITY));
      return rank(left.terminalIds) - rank(right.terminalIds);
    });

    return nextGroups;
  }, [normalizedTerminalIds, terminalGroups]);

  const resolvedActiveGroupIndex = useMemo(() => {
    const indexById = resolvedTerminalGroups.findIndex(
      (terminalGroup) => terminalGroup.id === activeTerminalGroupId,
    );
    if (indexById >= 0) return indexById;
    const indexByTerminal = resolvedTerminalGroups.findIndex((terminalGroup) =>
      terminalGroup.terminalIds.includes(resolvedActiveTerminalId),
    );
    return indexByTerminal >= 0 ? indexByTerminal : 0;
  }, [activeTerminalGroupId, resolvedActiveTerminalId, resolvedTerminalGroups]);

  const visibleTerminalIds =
    resolvedTerminalGroups[resolvedActiveGroupIndex]?.terminalIds ??
    (normalizedTerminalIds.length > 0 ? [resolvedActiveTerminalId] : []);
  const splitDirection =
    resolvedTerminalGroups[resolvedActiveGroupIndex]?.splitDirection ?? "horizontal";
  const hasTerminalSidebar = normalizedTerminalIds.length > 1;
  const isSplitView = visibleTerminalIds.length > 1;
  const showGroupHeaders =
    resolvedTerminalGroups.length > 1 ||
    resolvedTerminalGroups.some((terminalGroup) => terminalGroup.terminalIds.length > 1);
  const hasReachedSplitLimit = visibleTerminalIds.length >= MAX_TERMINALS_PER_GROUP;
  const terminalLabelById = useMemo(() => {
    const next = new Map<string, string>();
    for (const terminalId of normalizedTerminalIds) {
      next.set(terminalId, terminalLabelsById?.get(terminalId) ?? getTerminalLabel(terminalId));
    }
    return next;
  }, [normalizedTerminalIds, terminalLabelsById]);
  const resolveTerminalLaunchLocation = useCallback(
    (terminalId: string): TerminalLaunchLocation => {
      return (
        terminalLaunchLocationsById?.get(terminalId) ?? {
          cwd,
          ...(worktreePath !== undefined ? { worktreePath } : {}),
          ...(runtimeEnv ? { runtimeEnv } : {}),
        }
      );
    },
    [cwd, runtimeEnv, terminalLaunchLocationsById, worktreePath],
  );
  const splitTerminalActionLabel = hasReachedSplitLimit
    ? `Split Terminal Horizontally (max ${MAX_TERMINALS_PER_GROUP} per group)`
    : splitShortcutLabel
      ? `Split Terminal Horizontally (${splitShortcutLabel})`
      : "Split Terminal Horizontally";
  const splitTerminalVerticalActionLabel = hasReachedSplitLimit
    ? `Split Terminal Vertically (max ${MAX_TERMINALS_PER_GROUP} per group)`
    : splitVerticalShortcutLabel
      ? `Split Terminal Vertically (${splitVerticalShortcutLabel})`
      : "Split Terminal Vertically";
  const newTerminalActionLabel = newShortcutLabel
    ? `New Terminal (${newShortcutLabel})`
    : "New Terminal";
  const hasTerminalToolbarActions = Boolean(
    onSplitTerminal || onSplitTerminalVertical || onNewTerminal,
  );
  const selectionReadersRef = useRef(new Map<string, () => string>());
  const onSelectionReaderChange = useCallback((terminalId: string, read: (() => string) | null) => {
    if (read === null) selectionReadersRef.current.delete(terminalId);
    else selectionReadersRef.current.set(terminalId, read);
  }, []);
  const bufferReadersRef = useRef(new Map<string, () => TerminalOutputText | null>());
  const onBufferReaderChange = useCallback(
    (terminalId: string, read: (() => TerminalOutputText | null) | null) => {
      if (read === null) bufferReadersRef.current.delete(terminalId);
      else bufferReadersRef.current.set(terminalId, read);
    },
    [],
  );
  const readActiveBuffer = useCallback(
    () => bufferReadersRef.current.get(resolvedActiveTerminalId)?.() ?? null,
    [resolvedActiveTerminalId],
  );
  const focusTargetsRef = useRef(new Map<string, () => HTMLElement | null>());
  const onFocusTargetChange = useCallback(
    (terminalId: string, target: (() => HTMLElement | null) | null) => {
      if (target === null) focusTargetsRef.current.delete(terminalId);
      else focusTargetsRef.current.set(terminalId, target);
    },
    [],
  );
  const activeViewportFocusTarget = useCallback(
    () => focusTargetsRef.current.get(resolvedActiveTerminalId)?.() ?? null,
    [resolvedActiveTerminalId],
  );
  const readActiveSelection = useCallback(
    () => selectionReadersRef.current.get(resolvedActiveTerminalId)?.() ?? "",
    [resolvedActiveTerminalId],
  );
  const sendToAgentControl = aiTerminalIds?.has(resolvedActiveTerminalId) ? (
    <TerminalSendComposer
      threadRef={threadRef}
      terminalId={resolvedActiveTerminalId}
      terminalLabel={terminalLabelById.get(resolvedActiveTerminalId) ?? "Terminal"}
      readSelection={readActiveSelection}
      readBufferText={readActiveBuffer}
      viewportFocusTarget={activeViewportFocusTarget}
      inCenterPanel={owner === "center-panel"}
    />
  ) : null;
  const hasToolbar = hasTerminalToolbarActions || sendToAgentControl !== null;
  const onSplitTerminalAction = useCallback(() => {
    if (workspaceUnavailable || hasReachedSplitLimit || !onSplitTerminal) return;
    onSplitTerminal();
  }, [hasReachedSplitLimit, onSplitTerminal, workspaceUnavailable]);
  const onSplitTerminalVerticalAction = useCallback(() => {
    if (workspaceUnavailable || hasReachedSplitLimit || !onSplitTerminalVertical) return;
    onSplitTerminalVertical();
  }, [hasReachedSplitLimit, onSplitTerminalVertical, workspaceUnavailable]);
  const onNewTerminalAction = useCallback(() => {
    if (!workspaceUnavailable && !hasReachedSplitLimit) onNewTerminal?.();
  }, [hasReachedSplitLimit, onNewTerminal, workspaceUnavailable]);

  if (normalizedTerminalIds.length === 0) {
    return (
      <aside
        data-terminal-owner={owner}
        className="thread-terminal-panel relative flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-background"
      >
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-4 py-6 text-center text-sm text-muted-foreground">
          <p>No terminal sessions for this thread yet.</p>
          {onNewTerminal ? (
            <button
              type="button"
              className="rounded-md border border-border/80 bg-background px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
              onClick={onNewTerminalAction}
              disabled={workspaceUnavailable !== null}
              title={workspaceUnavailable ?? undefined}
            >
              {newTerminalActionLabel}
            </button>
          ) : null}
        </div>
      </aside>
    );
  }

  const activeTerminalLaunchLocation = resolveTerminalLaunchLocation(resolvedActiveTerminalId);

  return (
    <aside
      data-terminal-owner={owner}
      className="thread-terminal-panel relative flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-background"
    >
      {!hasTerminalSidebar && hasToolbar ? (
        <div className="pointer-events-none absolute right-2 top-2 z-20">
          <div
            data-terminal-toolbar="floating"
            className="pointer-events-auto inline-flex items-center overflow-hidden rounded-md border border-border/80 bg-background/70"
          >
            {sendToAgentControl ? (
              <>
                <div className={TOOLBAR_SEND_CLASS}>{sendToAgentControl}</div>
                {hasTerminalToolbarActions ? (
                  <div data-terminal-toolbar-separator className="h-4 w-px bg-border/80" />
                ) : null}
              </>
            ) : null}
            {onSplitTerminal ? (
              <>
                <TerminalActionButton
                  className={`p-1 text-foreground/90 transition-colors ${
                    hasReachedSplitLimit
                      ? "cursor-not-allowed opacity-45 hover:bg-transparent"
                      : "hover:bg-accent"
                  }`}
                  onClick={onSplitTerminalAction}
                  label={splitTerminalActionLabel}
                  disabledReason={workspaceUnavailable}
                >
                  <SquareSplitHorizontal className="size-3.25" />
                </TerminalActionButton>
                {onSplitTerminalVertical || onNewTerminal ? (
                  <div data-terminal-toolbar-separator className="h-4 w-px bg-border/80" />
                ) : null}
              </>
            ) : null}
            {onSplitTerminalVertical ? (
              <>
                <TerminalActionButton
                  className={`p-1 text-foreground/90 transition-colors ${
                    hasReachedSplitLimit
                      ? "cursor-not-allowed opacity-45 hover:bg-transparent"
                      : "hover:bg-accent"
                  }`}
                  onClick={onSplitTerminalVerticalAction}
                  label={splitTerminalVerticalActionLabel}
                  disabledReason={workspaceUnavailable}
                >
                  <SquareSplitVertical className="size-3.25" />
                </TerminalActionButton>
                {onNewTerminal ? (
                  <div data-terminal-toolbar-separator className="h-4 w-px bg-border/80" />
                ) : null}
              </>
            ) : null}
            {onNewTerminal ? (
              <TerminalActionButton
                className={`p-1 text-foreground/90 transition-colors ${
                  hasReachedSplitLimit
                    ? "cursor-not-allowed opacity-45 hover:bg-transparent"
                    : "hover:bg-accent"
                }`}
                onClick={onNewTerminalAction}
                label={newTerminalActionLabel}
                disabledReason={
                  workspaceUnavailable ??
                  (hasReachedSplitLimit
                    ? `Maximum ${MAX_TERMINALS_PER_GROUP} terminal panes open.`
                    : null)
                }
              >
                <Plus className="size-3.25" />
              </TerminalActionButton>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="min-h-0 w-full flex-1">
        <div className={`flex h-full min-h-0 ${hasTerminalSidebar ? "gap-1.5" : ""}`}>
          <div className="min-w-0 flex-1">
            {isSplitView ? (
              <div
                className="grid h-full w-full min-w-0 gap-0 overflow-hidden"
                style={
                  splitDirection === "vertical"
                    ? {
                        gridTemplateRows: `repeat(${visibleTerminalIds.length}, minmax(0, 1fr))`,
                      }
                    : {
                        gridTemplateColumns: `repeat(${visibleTerminalIds.length}, minmax(0, 1fr))`,
                      }
                }
              >
                {visibleTerminalIds.map((terminalId) => {
                  const terminalLaunchLocation = resolveTerminalLaunchLocation(terminalId);
                  return (
                    <div
                      key={terminalId}
                      className={`min-h-0 min-w-0 ${
                        splitDirection === "vertical"
                          ? "border-t first:border-t-0"
                          : "border-l first:border-l-0"
                      } ${
                        terminalId === resolvedActiveTerminalId
                          ? "border-border"
                          : "border-border/70"
                      }`}
                      onMouseDown={() => {
                        if (terminalId !== resolvedActiveTerminalId) {
                          onActiveTerminalChange(terminalId);
                        }
                      }}
                    >
                      <div className="h-full p-1">
                        <TerminalViewport
                          threadRef={threadRef}
                          threadId={threadId}
                          terminalId={terminalId}
                          terminalLabel={terminalLabelById.get(terminalId) ?? "Terminal"}
                          cwd={terminalLaunchLocation.cwd}
                          {...(terminalLaunchLocation.worktreePath !== undefined
                            ? { worktreePath: terminalLaunchLocation.worktreePath }
                            : {})}
                          {...(terminalLaunchLocation.runtimeEnv
                            ? { runtimeEnv: terminalLaunchLocation.runtimeEnv }
                            : {})}
                          {...(terminalCommandsById?.get(terminalId)
                            ? { command: terminalCommandsById.get(terminalId)! }
                            : {})}
                          driverKind={terminalDriverKindsById?.get(terminalId) ?? null}
                          driverKindPending={pendingDriverKindTerminalIds?.has(terminalId) ?? false}
                          centerPanel={owner === "center-panel"}
                          visible
                          onSessionExited={() => onCloseTerminal(terminalId)}
                          onAddTerminalContext={onAddTerminalContext}
                          chatThread={chatThread}
                          hasWorkspace={hasWorkspace}
                          attachOnly={attachOnly}
                          focusRequestId={focusRequestId}
                          autoFocus={focusEligible && terminalId === resolvedActiveTerminalId}
                          keybindings={keybindings}
                          workspaceUnavailable={workspaceUnavailable}
                          onSelectionReaderChange={onSelectionReaderChange}
                          onBufferReaderChange={onBufferReaderChange}
                          onFocusTargetChange={onFocusTargetChange}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="h-full p-1">
                <TerminalViewport
                  key={resolvedActiveTerminalId}
                  threadRef={threadRef}
                  threadId={threadId}
                  terminalId={resolvedActiveTerminalId}
                  terminalLabel={terminalLabelById.get(resolvedActiveTerminalId) ?? "Terminal"}
                  cwd={activeTerminalLaunchLocation.cwd}
                  {...(activeTerminalLaunchLocation.worktreePath !== undefined
                    ? { worktreePath: activeTerminalLaunchLocation.worktreePath }
                    : {})}
                  {...(activeTerminalLaunchLocation.runtimeEnv
                    ? { runtimeEnv: activeTerminalLaunchLocation.runtimeEnv }
                    : {})}
                  {...(terminalCommandsById?.get(resolvedActiveTerminalId)
                    ? { command: terminalCommandsById.get(resolvedActiveTerminalId)! }
                    : {})}
                  driverKind={terminalDriverKindsById?.get(resolvedActiveTerminalId) ?? null}
                  driverKindPending={
                    pendingDriverKindTerminalIds?.has(resolvedActiveTerminalId) ?? false
                  }
                  centerPanel={owner === "center-panel"}
                  visible
                  onSessionExited={() => onCloseTerminal(resolvedActiveTerminalId)}
                  onAddTerminalContext={onAddTerminalContext}
                  chatThread={chatThread}
                  hasWorkspace={hasWorkspace}
                  attachOnly={attachOnly}
                  focusRequestId={focusRequestId}
                  autoFocus={focusEligible}
                  keybindings={keybindings}
                  workspaceUnavailable={workspaceUnavailable}
                  onSelectionReaderChange={onSelectionReaderChange}
                  onBufferReaderChange={onBufferReaderChange}
                  onFocusTargetChange={onFocusTargetChange}
                />
              </div>
            )}
          </div>

          {hasTerminalSidebar && (
            <aside className="flex w-36 min-w-36 flex-col border border-border/70 bg-muted/10">
              {hasToolbar ? (
                <div
                  data-terminal-toolbar="sidebar"
                  className={`flex items-stretch justify-end border-b border-panel-separator ${
                    sendToAgentControl ? "min-h-8" : "h-[22px]"
                  }`}
                >
                  <div className="inline-flex h-full items-stretch">
                    {sendToAgentControl ? (
                      <div className={TOOLBAR_SEND_CLASS}>{sendToAgentControl}</div>
                    ) : null}
                    {onSplitTerminal ? (
                      <TerminalActionButton
                        className={`inline-flex h-full items-center px-1 text-foreground/90 transition-colors ${
                          hasReachedSplitLimit
                            ? "cursor-not-allowed opacity-45 hover:bg-transparent"
                            : "hover:bg-accent/70"
                        }`}
                        onClick={onSplitTerminalAction}
                        label={splitTerminalActionLabel}
                        disabledReason={workspaceUnavailable}
                      >
                        <SquareSplitHorizontal className="size-3.25" />
                      </TerminalActionButton>
                    ) : null}
                    {onSplitTerminalVertical ? (
                      <TerminalActionButton
                        className={`inline-flex h-full items-center px-1 text-foreground/90 transition-colors ${
                          onSplitTerminal ? "border-l border-border/70" : ""
                        } ${
                          hasReachedSplitLimit
                            ? "cursor-not-allowed opacity-45 hover:bg-transparent"
                            : "hover:bg-accent/70"
                        }`}
                        onClick={onSplitTerminalVerticalAction}
                        label={splitTerminalVerticalActionLabel}
                        disabledReason={workspaceUnavailable}
                      >
                        <SquareSplitVertical className="size-3.25" />
                      </TerminalActionButton>
                    ) : null}
                    {onNewTerminal ? (
                      <TerminalActionButton
                        className={`inline-flex h-full items-center px-1 text-foreground/90 transition-colors ${
                          onSplitTerminal || onSplitTerminalVertical
                            ? "border-l border-border/70"
                            : ""
                        } ${
                          hasReachedSplitLimit
                            ? "cursor-not-allowed opacity-45 hover:bg-transparent"
                            : "hover:bg-accent/70"
                        }`}
                        onClick={onNewTerminalAction}
                        label={newTerminalActionLabel}
                        disabledReason={
                          workspaceUnavailable ??
                          (hasReachedSplitLimit
                            ? `Maximum ${MAX_TERMINALS_PER_GROUP} terminal panes open.`
                            : null)
                        }
                      >
                        <Plus className="size-3.25" />
                      </TerminalActionButton>
                    ) : null}
                  </div>
                </div>
              ) : null}

              <div className="min-h-0 flex-1 overflow-y-auto px-1 py-1">
                {resolvedTerminalGroups.map((terminalGroup, groupIndex) => {
                  const isGroupActive =
                    terminalGroup.terminalIds.includes(resolvedActiveTerminalId);
                  const groupActiveTerminalId = isGroupActive
                    ? resolvedActiveTerminalId
                    : (terminalGroup.terminalIds[0] ?? resolvedActiveTerminalId);

                  return (
                    <div key={terminalGroup.id} className="pb-0.5">
                      {showGroupHeaders && (
                        <button
                          type="button"
                          className={`flex w-full items-center rounded px-1 py-0.5 text-xs uppercase tracking-[0.08em] ${
                            isGroupActive
                              ? "bg-selected/70 text-selected-foreground"
                              : "text-muted-foreground hover:bg-accent/50 hover:text-foreground"
                          }`}
                          onClick={() => onActiveTerminalChange(groupActiveTerminalId)}
                        >
                          Group {groupIndex + 1}
                        </button>
                      )}

                      <div
                        className={showGroupHeaders ? "ml-1 border-l border-border/60 pl-1.5" : ""}
                      >
                        {terminalGroup.terminalIds.map((terminalId) => {
                          const isActive = terminalId === resolvedActiveTerminalId;
                          const closeTerminalLabel = `Close ${
                            terminalLabelById.get(terminalId) ?? "terminal"
                          }${isActive && closeShortcutLabel ? ` (${closeShortcutLabel})` : ""}`;
                          return (
                            <div
                              key={terminalId}
                              className={`group flex items-center gap-1 rounded px-1 py-0.5 text-xs ${
                                isActive
                                  ? "bg-selected text-selected-foreground"
                                  : "text-muted-foreground hover:bg-accent/50 hover:text-foreground"
                              }`}
                            >
                              {showGroupHeaders && (
                                <span className="text-xs text-muted-foreground">└</span>
                              )}
                              <button
                                type="button"
                                className="flex min-w-0 flex-1 items-center gap-1 text-left"
                                onClick={() => onActiveTerminalChange(terminalId)}
                              >
                                <TerminalSquare className="size-3 shrink-0" />
                                <span className="truncate">
                                  {terminalLabelById.get(terminalId) ?? "Terminal"}
                                </span>
                              </button>
                              {normalizedTerminalIds.length > 1 && (
                                <Popover>
                                  <PopoverTrigger
                                    openOnHover
                                    render={
                                      <button
                                        type="button"
                                        className="inline-flex size-3.5 items-center justify-center rounded text-xs font-medium leading-none text-muted-foreground opacity-0 transition hover:bg-accent hover:text-foreground group-hover:opacity-100"
                                        onClick={() => onCloseTerminal(terminalId)}
                                        aria-label={closeTerminalLabel}
                                      />
                                    }
                                  >
                                    <XIcon className="size-2.5" />
                                  </PopoverTrigger>
                                  <PopoverPopup
                                    tooltipStyle
                                    side="bottom"
                                    sideOffset={6}
                                    align="center"
                                    className="pointer-events-none select-none"
                                  >
                                    {closeTerminalLabel}
                                  </PopoverPopup>
                                </Popover>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </aside>
          )}
        </div>
      </div>
    </aside>
  );
}
