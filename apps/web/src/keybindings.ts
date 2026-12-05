import {
  type KeybindingCommand,
  type KeybindingShortcut,
  type KeybindingWhenNode,
  MODEL_PICKER_JUMP_KEYBINDING_COMMANDS,
  type ResolvedKeybindingsConfig,
  THREAD_JUMP_KEYBINDING_COMMANDS,
  type ModelPickerJumpKeybindingCommand,
  type ThreadJumpKeybindingCommand,
} from "@bibcode/contracts";
import { isMacPlatform } from "./lib/utils";

export interface ShortcutEventLike {
  type?: string;
  code?: string;
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

export interface ShortcutModifierStateLike {
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

export interface ShortcutMatchContext {
  terminalFocus: boolean;
  terminalOpen: boolean;
  previewFocus: boolean;
  previewOpen: boolean;
  /** Focus is in a chat surface (its timeline, composer or find bar), or nowhere. */
  chatFocus: boolean;
  [key: string]: boolean;
}

interface ShortcutMatchOptions {
  platform?: string;
  context?: Partial<ShortcutMatchContext>;
}

interface ResolvedShortcutLabelOptions extends ShortcutMatchOptions {
  platform?: string;
}

const TERMINAL_WORD_BACKWARD = "\u001bb";
const TERMINAL_WORD_FORWARD = "\u001bf";
const TERMINAL_LINE_START = "\u0001";
const TERMINAL_LINE_END = "\u0005";
const TERMINAL_DELETE_TO_LINE_START = "\u0015";
// ESC CR is what xterm already emits for Alt+Enter, what Claude Code's /terminal-setup binds
// Shift+Enter to, and what Codex maps to insert_newline. CLI prompts treat it as a soft newline.
const TERMINAL_SOFT_NEWLINE = "\u001b\r";
const EVENT_CODE_KEY_ALIASES: Readonly<Record<string, readonly string[]>> = {
  BracketLeft: ["["],
  BracketRight: ["]"],
  Digit0: ["0"],
  Digit1: ["1"],
  Digit2: ["2"],
  Digit3: ["3"],
  Digit4: ["4"],
  Digit5: ["5"],
  Digit6: ["6"],
  Digit7: ["7"],
  Digit8: ["8"],
  Digit9: ["9"],
};

function normalizeEventKey(key: string): string {
  const normalized = key.toLowerCase();
  if (normalized === "esc") return "escape";
  return normalized;
}

function resolveEventKeys(event: ShortcutEventLike): Set<string> {
  const keys = new Set([normalizeEventKey(event.key)]);
  const letterCode = event.code?.match(/^Key([A-Z])$/)?.[1];
  if (letterCode) {
    keys.add(letterCode.toLowerCase());
  }
  const aliases = event.code ? EVENT_CODE_KEY_ALIASES[event.code] : undefined;
  if (!aliases) return keys;

  for (const alias of aliases) {
    keys.add(alias);
  }
  return keys;
}

function matchesShortcutModifiers(
  event: ShortcutModifierStateLike,
  shortcut: KeybindingShortcut,
  platform = navigator.platform,
): boolean {
  const useMetaForMod = isMacPlatform(platform);
  const expectedMeta = shortcut.metaKey || (shortcut.modKey && useMetaForMod);
  const expectedCtrl = shortcut.ctrlKey || (shortcut.modKey && !useMetaForMod);
  return (
    event.metaKey === expectedMeta &&
    event.ctrlKey === expectedCtrl &&
    event.shiftKey === shortcut.shiftKey &&
    event.altKey === shortcut.altKey
  );
}

function matchesShortcut(
  event: ShortcutEventLike,
  shortcut: KeybindingShortcut,
  platform = navigator.platform,
): boolean {
  if (!matchesShortcutModifiers(event, shortcut, platform)) return false;
  return resolveEventKeys(event).has(shortcut.key);
}

function resolvePlatform(options: ShortcutMatchOptions | undefined): string {
  return options?.platform ?? navigator.platform;
}

function resolveContext(options: ShortcutMatchOptions | undefined): ShortcutMatchContext {
  return {
    terminalFocus: false,
    terminalOpen: false,
    previewFocus: false,
    previewOpen: false,
    chatFocus: false,
    ...options?.context,
  };
}

function evaluateWhenNode(node: KeybindingWhenNode, context: ShortcutMatchContext): boolean {
  switch (node.type) {
    case "identifier":
      if (node.name === "true") return true;
      if (node.name === "false") return false;
      return Boolean(context[node.name]);
    case "not":
      return !evaluateWhenNode(node.node, context);
    case "and":
      return evaluateWhenNode(node.left, context) && evaluateWhenNode(node.right, context);
    case "or":
      return evaluateWhenNode(node.left, context) || evaluateWhenNode(node.right, context);
  }
}

function matchesWhenClause(
  whenAst: KeybindingWhenNode | undefined,
  context: ShortcutMatchContext,
): boolean {
  if (!whenAst) return true;
  return evaluateWhenNode(whenAst, context);
}

function shortcutConflictKey(shortcut: KeybindingShortcut, platform = navigator.platform): string {
  const useMetaForMod = isMacPlatform(platform);
  const metaKey = shortcut.metaKey || (shortcut.modKey && useMetaForMod);
  const ctrlKey = shortcut.ctrlKey || (shortcut.modKey && !useMetaForMod);

  return [
    shortcut.key,
    metaKey ? "meta" : "",
    ctrlKey ? "ctrl" : "",
    shortcut.shiftKey ? "shift" : "",
    shortcut.altKey ? "alt" : "",
  ].join("|");
}

function findEffectiveShortcutForCommand(
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand,
  options?: ShortcutMatchOptions,
): KeybindingShortcut | null {
  const platform = resolvePlatform(options);
  const context = resolveContext(options);
  const claimedShortcuts = new Set<string>();

  for (let index = keybindings.length - 1; index >= 0; index -= 1) {
    const binding = keybindings[index];
    if (!binding) continue;
    if (!matchesWhenClause(binding.whenAst, context)) continue;

    const conflictKey = shortcutConflictKey(binding.shortcut, platform);
    if (claimedShortcuts.has(conflictKey)) {
      continue;
    }

    claimedShortcuts.add(conflictKey);
    if (binding.command === command) {
      return binding.shortcut;
    }
  }

  return null;
}

function matchesCommandShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand,
  options?: ShortcutMatchOptions,
): boolean {
  return resolveShortcutCommand(event, keybindings, options) === command;
}

export function resolveShortcutCommand(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): KeybindingCommand | null {
  const platform = resolvePlatform(options);
  const context = resolveContext(options);

  for (let index = keybindings.length - 1; index >= 0; index -= 1) {
    const binding = keybindings[index];
    if (!binding) continue;
    if (!matchesWhenClause(binding.whenAst, context)) continue;
    if (!matchesShortcut(event, binding.shortcut, platform)) continue;
    return binding.command;
  }
  return null;
}

function formatShortcutKeyLabel(key: string): string {
  if (key === " ") return "Space";
  if (key.length === 1) return key.toUpperCase();
  if (key === "escape") return "Esc";
  if (key === "arrowup") return "Up";
  if (key === "arrowdown") return "Down";
  if (key === "arrowleft") return "Left";
  if (key === "arrowright") return "Right";
  return key.slice(0, 1).toUpperCase() + key.slice(1);
}

export function formatShortcutLabel(
  shortcut: KeybindingShortcut,
  platform = navigator.platform,
): string {
  const keyLabel = formatShortcutKeyLabel(shortcut.key);
  const useMetaForMod = isMacPlatform(platform);
  const showMeta = shortcut.metaKey || (shortcut.modKey && useMetaForMod);
  const showCtrl = shortcut.ctrlKey || (shortcut.modKey && !useMetaForMod);
  const showAlt = shortcut.altKey;
  const showShift = shortcut.shiftKey;

  if (useMetaForMod) {
    return `${showCtrl ? "\u2303" : ""}${showAlt ? "\u2325" : ""}${showShift ? "\u21e7" : ""}${showMeta ? "\u2318" : ""}${keyLabel}`;
  }

  const parts: string[] = [];
  if (showCtrl) parts.push("Ctrl");
  if (showAlt) parts.push("Alt");
  if (showShift) parts.push("Shift");
  if (showMeta) parts.push("Meta");
  parts.push(keyLabel);
  return parts.join("+");
}

export function shortcutLabelForCommand(
  keybindings: ResolvedKeybindingsConfig,
  command: KeybindingCommand,
  options?: string | ResolvedShortcutLabelOptions,
): string | null {
  const resolvedOptions =
    typeof options === "string"
      ? ({ platform: options } satisfies ResolvedShortcutLabelOptions)
      : options;
  const platform = resolvePlatform(resolvedOptions);
  const shortcut = findEffectiveShortcutForCommand(keybindings, command, resolvedOptions);
  return shortcut ? formatShortcutLabel(shortcut, platform) : null;
}

/**
 * Find in thread's built-in key. It is not a shipped rule: an older client cannot decode a
 * command it does not know, and users who saved a keybinding never receive new defaults.
 */
const CHAT_FIND_FALLBACK_SHORTCUT: KeybindingShortcut = {
  key: "f",
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  modKey: true,
};

/** Mod+F with no other modifier. */
export function isChatFindFallbackShortcut(
  event: ShortcutEventLike,
  platform = navigator.platform,
): boolean {
  return matchesShortcut(event, CHAT_FIND_FALLBACK_SHORTCUT, platform);
}

function keybindingsNameChatFind(keybindings: ResolvedKeybindingsConfig): boolean {
  return keybindings.some((binding) => binding.command === "chat.find");
}

/**
 * Whether a keydown opens Find in thread: a rule that resolves to `chat.find`, or the built-in
 * Mod+F inside a chat surface when no rule claimed the key and none names `chat.find`.
 */
export function shouldOpenChatFind(
  command: KeybindingCommand | null,
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  context: Pick<ShortcutMatchContext, "chatFocus">,
  platform = navigator.platform,
): boolean {
  if (command === "chat.find") return true;
  if (command !== null) return false;
  return (
    context.chatFocus &&
    !keybindingsNameChatFind(keybindings) &&
    isChatFindFallbackShortcut(event, platform)
  );
}

/** The key that opens Find in thread: a rule's, or the built-in Mod+F. */
export function chatFindShortcutLabel(
  keybindings: ResolvedKeybindingsConfig,
  platform = navigator.platform,
): string | null {
  if (keybindingsNameChatFind(keybindings)) {
    return shortcutLabelForCommand(keybindings, "chat.find", {
      platform,
      context: { chatFocus: true },
    });
  }
  return formatShortcutLabel(CHAT_FIND_FALLBACK_SHORTCUT, platform);
}

/** Marks the Files editor wrapper (toolbar, find bar, and rendered/source surfaces) for Mod+F routing. */
export const FILES_EDITOR_SURFACE_ATTRIBUTE = "data-files-editor-surface";

interface NodeLike {
  readonly closest?: (selector: string) => Element | null;
  readonly hasAttribute?: (name: string) => boolean;
  readonly getRootNode?: () => unknown;
  readonly parentNode?: unknown;
}

function asNodeLike(value: unknown): NodeLike | null {
  return typeof value === "object" && value !== null ? (value as NodeLike) : null;
}

function elementWithinFilesEditorSurface(node: unknown): boolean {
  let current = asNodeLike(node);
  let hops = 0;
  while (current !== null && hops < 128) {
    hops += 1;
    if (
      typeof current.closest === "function" &&
      current.closest(`[${FILES_EDITOR_SURFACE_ATTRIBUTE}]`) !== null
    ) {
      return true;
    }
    if (
      typeof current.hasAttribute === "function" &&
      current.hasAttribute(FILES_EDITOR_SURFACE_ATTRIBUTE)
    ) {
      return true;
    }
    const root = typeof current.getRootNode === "function" ? current.getRootNode() : null;
    if (typeof root === "object" && root !== null && "host" in root) {
      const host = asNodeLike((root as { readonly host?: unknown }).host);
      if (host !== null && host !== current) {
        current = host;
        continue;
      }
    }
    current = asNodeLike(current.parentNode);
  }
  return false;
}

/**
 * Whether focus or an event target lies inside `[data-files-editor-surface]`, crossing shadow roots
 * (such as Pierre's virtualized file editor).
 */
export function isFilesEditorFocus(
  target: EventTarget | null,
  activeElement: Element | null = typeof document === "undefined" ? null : document.activeElement,
  event?: Pick<Event, "composedPath">,
): boolean {
  if (typeof event?.composedPath === "function") {
    for (const entry of event.composedPath()) {
      const node = asNodeLike(entry);
      if (
        node !== null &&
        typeof node.hasAttribute === "function" &&
        node.hasAttribute(FILES_EDITOR_SURFACE_ATTRIBUTE)
      ) {
        return true;
      }
    }
  }
  if (elementWithinFilesEditorSurface(target)) {
    return true;
  }
  return elementWithinFilesEditorSurface(activeElement);
}

function keybindingsNameFilesFind(keybindings: ResolvedKeybindingsConfig): boolean {
  return keybindings.some((binding) => binding.command === "files.find");
}

/**
 * Whether a keydown opens Find in file: a rule that resolves to `files.find`, or the built-in
 * Mod+F inside `[data-files-editor-surface]` when no rule claimed the key and none names
 * `files.find`.
 */
export function shouldOpenFilesFind(
  command: KeybindingCommand | null,
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  context: { readonly filesEditorFocus: boolean },
  platform = navigator.platform,
): boolean {
  if (command === "files.find") return true;
  if (command !== null) return false;
  return (
    context.filesEditorFocus &&
    !keybindingsNameFilesFind(keybindings) &&
    isChatFindFallbackShortcut(event, platform)
  );
}

/** The key that opens Find in file: a custom `files.find` rule's shortcut, or built-in Mod+F. */
export function filesFindShortcutLabel(
  keybindings: ResolvedKeybindingsConfig,
  platform = navigator.platform,
): string | null {
  if (keybindingsNameFilesFind(keybindings)) {
    return shortcutLabelForCommand(keybindings, "files.find", {
      platform,
    });
  }
  return formatShortcutLabel(CHAT_FIND_FALLBACK_SHORTCUT, platform);
}

/**
 * Review changes' built-in key (D46). Not a shipped rule, for the reasons Mod+F is not one.
 * Mod+Shift+R stays the browser's hard reload.
 */
const CODE_REVIEW_FALLBACK_SHORTCUT: KeybindingShortcut = {
  key: "r",
  metaKey: false,
  ctrlKey: false,
  shiftKey: true,
  altKey: true,
  modKey: true,
};

/**
 * Whether a keydown starts a code review: a rule that resolves to `sourceControl.review`, or the
 * built-in Mod+Alt+Shift+R outside a terminal when no rule claimed the key and none names the
 * command.
 */
export function shouldStartCodeReview(
  command: KeybindingCommand | null,
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  context: Pick<ShortcutMatchContext, "terminalFocus">,
  platform = navigator.platform,
): boolean {
  if (command === "sourceControl.review") return true;
  if (command !== null) return false;
  return (
    !context.terminalFocus &&
    !keybindings.some((binding) => binding.command === "sourceControl.review") &&
    matchesShortcut(event, CODE_REVIEW_FALLBACK_SHORTCUT, platform)
  );
}

/** The context of a keydown inside a diff view: Compare, or the Git Manager's Changes diff. */
export const DIFF_FOCUS_CONTEXT = {
  diffFocus: true,
  terminalFocus: false,
  terminalOpen: false,
  previewFocus: false,
  previewOpen: false,
} as const;

type DiffChangeCommand = "diff.nextChange" | "diff.previousChange";

/**
 * Built-in F7 and Shift+F7 for Compare's change steps, for the same reason as Mod+F: a shipped
 * default naming these commands would stop an older client from decoding the server's rules.
 */
const DIFF_CHANGE_FALLBACK_SHORTCUTS: Record<DiffChangeCommand, KeybindingShortcut> = {
  "diff.nextChange": {
    key: "f7",
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    modKey: false,
  },
  "diff.previousChange": {
    key: "f7",
    metaKey: false,
    ctrlKey: false,
    shiftKey: true,
    altKey: false,
    modKey: false,
  },
};

function keybindingsName(keybindings: ResolvedKeybindingsConfig, command: KeybindingCommand) {
  return keybindings.some((binding) => binding.command === command);
}

/**
 * The Compare change step a keydown asks for: a rule's step, or the built-in key of a step no
 * rule names, when no rule claimed the key for another command.
 */
export function diffChangeCommandForEvent(
  command: KeybindingCommand | null,
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  platform = navigator.platform,
): DiffChangeCommand | null {
  if (command === "diff.nextChange" || command === "diff.previousChange") return command;
  if (command !== null) return null;
  for (const step of ["diff.nextChange", "diff.previousChange"] as const) {
    if (
      !keybindingsName(keybindings, step) &&
      matchesShortcut(event, DIFF_CHANGE_FALLBACK_SHORTCUTS[step], platform)
    ) {
      return step;
    }
  }
  return null;
}

/** The key for a Compare change step: a rule's, or the built-in F7 or Shift+F7. */
export function diffChangeShortcutLabel(
  keybindings: ResolvedKeybindingsConfig,
  command: DiffChangeCommand,
  platform = navigator.platform,
): string | null {
  if (keybindingsName(keybindings, command)) {
    return shortcutLabelForCommand(keybindings, command, {
      platform,
      context: { diffFocus: true },
    });
  }
  return formatShortcutLabel(DIFF_CHANGE_FALLBACK_SHORTCUTS[command], platform);
}

export function threadJumpCommandForIndex(index: number): ThreadJumpKeybindingCommand | null {
  return THREAD_JUMP_KEYBINDING_COMMANDS[index] ?? null;
}

export function threadJumpIndexFromCommand(command: string): number | null {
  const index = THREAD_JUMP_KEYBINDING_COMMANDS.indexOf(command as ThreadJumpKeybindingCommand);
  return index === -1 ? null : index;
}

export function threadTraversalDirectionFromCommand(
  command: string | null,
): "previous" | "next" | null {
  if (command === "thread.previous") return "previous";
  if (command === "thread.next") return "next";
  return null;
}

export function shouldShowThreadJumpHints(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  return shouldShowThreadJumpHintsForModifiers(event, keybindings, options);
}

export function shouldShowThreadJumpHintsForModifiers(
  modifiers: ShortcutModifierStateLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  const platform = resolvePlatform(options);

  for (const command of THREAD_JUMP_KEYBINDING_COMMANDS) {
    const shortcut = findEffectiveShortcutForCommand(keybindings, command, options);
    if (!shortcut) continue;
    if (matchesShortcutModifiers(modifiers, shortcut, platform)) {
      return true;
    }
  }

  return false;
}

export function modelPickerJumpCommandForIndex(
  index: number,
): ModelPickerJumpKeybindingCommand | null {
  return MODEL_PICKER_JUMP_KEYBINDING_COMMANDS[index] ?? null;
}

export function modelPickerJumpIndexFromCommand(command: string): number | null {
  const index = MODEL_PICKER_JUMP_KEYBINDING_COMMANDS.indexOf(
    command as ModelPickerJumpKeybindingCommand,
  );
  return index === -1 ? null : index;
}

export function shouldShowModelPickerJumpHints(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  return shouldShowModelPickerJumpHintsForModifiers(event, keybindings, options);
}

export function shouldShowModelPickerJumpHintsForModifiers(
  modifiers: ShortcutModifierStateLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  const platform = resolvePlatform(options);

  for (const command of MODEL_PICKER_JUMP_KEYBINDING_COMMANDS) {
    const shortcut = findEffectiveShortcutForCommand(keybindings, command, options);
    if (!shortcut) continue;
    if (matchesShortcutModifiers(modifiers, shortcut, platform)) {
      return true;
    }
  }

  return false;
}

export function isTerminalNewCenterShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  return matchesCommandShortcut(event, keybindings, "terminal.newCenter", options);
}

export function isTerminalSplitShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  return matchesCommandShortcut(event, keybindings, "terminal.split", options);
}

export function isTerminalSplitVerticalShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  return matchesCommandShortcut(event, keybindings, "terminal.splitVertical", options);
}

export function isTerminalNewShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  return matchesCommandShortcut(event, keybindings, "terminal.new", options);
}

export function isTerminalCloseShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  return matchesCommandShortcut(event, keybindings, "terminal.close", options);
}

export function isDiffToggleShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  return matchesCommandShortcut(event, keybindings, "diff.toggle", options);
}

export function isPreviewToggleShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  return matchesCommandShortcut(event, keybindings, "preview.toggle", options);
}

export function isPreviewRefreshShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  return matchesCommandShortcut(event, keybindings, "preview.refresh", options);
}

export function isPreviewFocusUrlShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  return matchesCommandShortcut(event, keybindings, "preview.focusUrl", options);
}

export function isChatNewShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  return matchesCommandShortcut(event, keybindings, "chat.new", options);
}

export function isSteerQueuedMessageShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  return matchesCommandShortcut(event, keybindings, "thread.steerQueuedMessage", options);
}

export function isChatNewLocalShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  return matchesCommandShortcut(event, keybindings, "chat.newLocal", options);
}

export function isOpenFavoriteEditorShortcut(
  event: ShortcutEventLike,
  keybindings: ResolvedKeybindingsConfig,
  options?: ShortcutMatchOptions,
): boolean {
  return matchesCommandShortcut(event, keybindings, "editor.openFavorite", options);
}

export function isTerminalClearShortcut(
  event: ShortcutEventLike,
  platform = navigator.platform,
): boolean {
  if (event.type !== undefined && event.type !== "keydown") {
    return false;
  }

  const key = event.key.toLowerCase();

  if (key === "l" && event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
    return true;
  }

  return (
    isMacPlatform(platform) &&
    key === "k" &&
    event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.shiftKey
  );
}

export type TerminalClipboardAction = "copy" | "paste";

/**
 * Classifies a keydown as a terminal clipboard shortcut, or returns null.
 *
 * Copy/paste use the platform's primary modifier (Cmd on macOS, Ctrl
 * elsewhere). Paste and the explicit Shift-copy variant always apply; a bare
 * Ctrl+C must remain SIGINT unless text is selected, which the caller enforces
 * via `onlyWithSelection`.
 */
export function terminalClipboardShortcut(
  event: ShortcutEventLike,
  platform = navigator.platform,
): { action: TerminalClipboardAction; onlyWithSelection: boolean } | null {
  if (event.type !== undefined && event.type !== "keydown") {
    return null;
  }
  if (event.altKey) {
    return null;
  }

  const mac = isMacPlatform(platform);
  const primary = mac ? event.metaKey : event.ctrlKey;
  if (!primary) {
    return null;
  }
  // On macOS the primary modifier is Cmd, so a stray Ctrl must not also match.
  if (mac && event.ctrlKey) {
    return null;
  }

  const key = event.key.toLowerCase();
  if (key === "v") {
    return { action: "paste", onlyWithSelection: false };
  }
  if (key === "c") {
    const explicitCopy = mac || event.shiftKey;
    return { action: "copy", onlyWithSelection: !explicitCopy };
  }
  return null;
}

export function terminalDeleteShortcutData(
  event: ShortcutEventLike,
  platform = navigator.platform,
): string | null {
  if (event.type !== undefined && event.type !== "keydown") {
    return null;
  }

  if (!isMacPlatform(platform)) {
    return null;
  }

  const key = normalizeEventKey(event.key);
  if (key !== "backspace") {
    return null;
  }

  return event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
    ? TERMINAL_DELETE_TO_LINE_START
    : null;
}

export function terminalNavigationShortcutData(
  event: ShortcutEventLike,
  platform = navigator.platform,
): string | null {
  if (event.type !== undefined && event.type !== "keydown") {
    return null;
  }

  if (event.shiftKey) return null;

  const key = normalizeEventKey(event.key);
  if (key !== "arrowleft" && key !== "arrowright") {
    return null;
  }

  const moveWord = key === "arrowleft" ? TERMINAL_WORD_BACKWARD : TERMINAL_WORD_FORWARD;
  const moveLine = key === "arrowleft" ? TERMINAL_LINE_START : TERMINAL_LINE_END;

  if (isMacPlatform(platform)) {
    if (event.altKey && !event.metaKey && !event.ctrlKey) {
      return moveWord;
    }
    if (event.metaKey && !event.altKey && !event.ctrlKey) {
      return moveLine;
    }
    return null;
  }

  if (event.ctrlKey && !event.metaKey && !event.altKey) {
    return moveWord;
  }

  if (event.altKey && !event.metaKey && !event.ctrlKey) {
    return moveWord;
  }

  return null;
}

/**
 * Maps Shift+Enter to the soft-newline sequence CLI prompts (Codex, Claude Code) accept, or
 * returns null so xterm encodes the key itself.
 */
export function terminalNewlineShortcutData(event: ShortcutEventLike): string | null {
  if (event.type !== undefined && event.type !== "keydown") {
    return null;
  }
  if (normalizeEventKey(event.key) !== "enter") {
    return null;
  }
  if (!event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) {
    return null;
  }
  return TERMINAL_SOFT_NEWLINE;
}
