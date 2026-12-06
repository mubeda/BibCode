import type { ResolvedKeybindingsConfig } from "@bibcode/contracts";
import { type RefObject, useEffect, useRef } from "react";

import { readTextFromClipboard, writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { resolveShortcutCommand } from "../../keybindings";
import { isTerminalFocused } from "../../lib/terminalFocus";

import { isLinuxPlatform } from "../../lib/utils";

/** The undo and redo the Files toolbar buttons run. */
export interface FilesEditHistory {
  undo(): void;
  redo(): void;
}

/** Terminal clipboard callbacks invoked when Edit menu Copy/Paste runs while xterm holds focus (#486). */
export interface TerminalEditActions {
  copySelection(): Promise<void> | void;
  pasteText(text: string): void;
}

/** Menu actions the desktop host sends for Edit menu items. */
export type EditMenuAction =
  | "edit-undo"
  | "edit-redo"
  | "edit-cut"
  | "edit-copy"
  | "edit-paste"
  | "edit-select-all";

export function isEditMenuAction(action: string): action is EditMenuAction {
  return (
    action === "edit-undo" ||
    action === "edit-redo" ||
    action === "edit-cut" ||
    action === "edit-copy" ||
    action === "edit-paste" ||
    action === "edit-select-all"
  );
}

const regions = new Map<Element, FilesEditHistory>();
const terminalRegions = new Map<Element, TerminalEditActions>();

/** Registers a Files editing region with its history; the returned function removes it. */
export function registerFilesEditRegion(region: Element, history: FilesEditHistory): () => void {
  regions.set(region, history);
  return () => {
    if (regions.get(region) === history) regions.delete(region);
  };
}

/** Registers a terminal container's clipboard actions for Edit menu dispatch (#486). */
export function registerTerminalEditActions(
  container: Element,
  actions: TerminalEditActions,
): () => void {
  terminalRegions.set(container, actions);
  return () => {
    if (terminalRegions.get(container) === actions) terminalRegions.delete(container);
  };
}

function deepActiveElement(doc: Document): Element | null {
  let active = doc.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active;
}

/**
 * The history of the Files region holding focus, when focus is on editable text: the source
 * editor's content element or the rendered editor, across shadow roots. A text field inside the
 * region, such as the inline comment textarea, is not editable text and keeps its own undo.
 */
export function focusedFilesEditHistory(doc: Document = document): FilesEditHistory | null {
  const active = deepActiveElement(doc);
  if (!(active instanceof HTMLElement) || !active.isContentEditable) return null;
  const region = filesRegionOf(active);
  return region ? (regions.get(region) ?? null) : null;
}

/** The registered Files region holding `start`, a text node included, across shadow roots. */
function filesRegionOf(start: Node | null): Element | null {
  for (let node = start; node;) {
    if (node instanceof Element && regions.has(node)) return node;
    node = node.parentNode instanceof ShadowRoot ? node.parentNode.host : node.parentNode;
  }
  return null;
}

function terminalActionsOf(start: Node | null): TerminalEditActions | null {
  for (let node = start; node;) {
    if (node instanceof Element) {
      const registered = terminalRegions.get(node);
      if (registered) return registered;
    }
    node = node.parentNode instanceof ShadowRoot ? node.parentNode.host : node.parentNode;
  }
  return null;
}

function isSelectableTextInput(
  element: Element | null,
): element is HTMLInputElement | HTMLTextAreaElement {
  if (element instanceof HTMLTextAreaElement) return true;
  return element instanceof HTMLInputElement && textInputTypes.has(element.type);
}

function createSyntheticDataTransfer(initialText?: string): DataTransfer | null {
  if (typeof DataTransfer !== "undefined") {
    try {
      const transfer = new DataTransfer();
      if (initialText !== undefined) {
        transfer.setData("text/plain", initialText);
      }
      return transfer;
    } catch {
      // Fall through to a plain shim in environments where DataTransfer cannot be constructed.
    }
  }
  const store = new Map<string, string>();
  if (initialText !== undefined) store.set("text/plain", initialText);
  return {
    getData: (type: string) => store.get(type) ?? "",
    setData: (type: string, data: string) => {
      store.set(type, data);
    },
    clearData: (type?: string) => {
      if (type === undefined) store.clear();
      else store.delete(type);
    },
  } as unknown as DataTransfer;
}

function dispatchSyntheticClipboardEvent(
  target: Element,
  type: "copy" | "cut" | "paste",
  transfer: DataTransfer | null,
): boolean {
  let event: Event;
  if (typeof ClipboardEvent !== "undefined") {
    try {
      event = new ClipboardEvent(type, {
        bubbles: true,
        cancelable: true,
        clipboardData: transfer,
      });
    } catch {
      event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: transfer });
    }
  } else {
    event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: transfer });
  }
  // Some test environments (e.g. happy-dom) ignore ClipboardEventInit.clipboardData; ensure it is set.
  if ((event as ClipboardEvent).clipboardData == null && transfer !== null) {
    Object.defineProperty(event, "clipboardData", { value: transfer });
  }
  target.dispatchEvent(event);
  return event.defaultPrevented;
}

function readSelectionText(active: Element | null, doc: Document): string {
  const root = active?.getRootNode?.();
  if (root instanceof ShadowRoot && "getSelection" in root) {
    const shadowSel = (
      root as ShadowRoot & { getSelection?: () => Selection | null }
    ).getSelection?.();
    const shadowText = shadowSel?.toString() ?? "";
    if (shadowText.length > 0) return shadowText;
  }
  return doc.getSelection()?.toString() ?? "";
}

interface ContentEditableSelectionSnapshot {
  readonly range: Range | null;
  readonly text: string;
}

function captureContentEditableSelection(
  target: HTMLElement,
  doc: Document,
): ContentEditableSelectionSnapshot {
  const selection = doc.getSelection?.() ?? null;
  const range = selection && selection.rangeCount > 0 ? selection.getRangeAt(0).cloneRange() : null;
  return {
    range,
    text: readSelectionText(target, doc),
  };
}

function contentEditableSelectionMatches(
  target: HTMLElement,
  doc: Document,
  snapshot: ContentEditableSelectionSnapshot,
): boolean {
  if (deepActiveElement(doc) !== target || !target.isContentEditable) {
    return false;
  }
  const selection = doc.getSelection?.() ?? null;
  if (snapshot.range === null) {
    return !selection || selection.rangeCount === 0;
  }
  if (!selection || selection.rangeCount === 0) {
    return false;
  }
  const current = selection.getRangeAt(0);
  return (
    current.startContainer === snapshot.range.startContainer &&
    current.startOffset === snapshot.range.startOffset &&
    current.endContainer === snapshot.range.endContainer &&
    current.endOffset === snapshot.range.endOffset
  );
}

async function runClipboardOrSelectionEditMenuAction(
  action: "edit-cut" | "edit-copy" | "edit-paste" | "edit-select-all",
  doc: Document,
): Promise<void> {
  const active = deepActiveElement(doc);

  // 1. xterm terminal: delegate strictly to registered terminal actions; never fall back to DOM.
  if (isTerminalFocused() || (active instanceof Element && active.closest(".xterm") !== null)) {
    const actions = terminalActionsOf(active);
    if (!actions) return;
    if (action === "edit-copy" || action === "edit-cut") {
      await actions.copySelection();
      return;
    }
    if (action === "edit-paste") {
      const text = await readTextFromClipboard().catch(() => "");
      if (text.length > 0 && (isTerminalFocused() || deepActiveElement(doc) === active)) {
        actions.pasteText(text);
      }
      return;
    }
    // edit-select-all: no DOM fallback on xterm.
    return;
  }

  // 2. Native <input> / <textarea>.
  if (isSelectableTextInput(active)) {
    const mutable = !active.readOnly && !active.disabled;
    if (action === "edit-select-all") {
      active.select();
      return;
    }
    if (action === "edit-copy" || action === "edit-cut") {
      if (action === "edit-cut" && !mutable) return;
      const start = active.selectionStart ?? 0;
      const end = active.selectionEnd ?? 0;
      if (end <= start) return;
      const selected = active.value.slice(start, end);
      try {
        await writeTextToClipboard(selected, "selection");
      } catch (error) {
        console.error(error);
        return;
      }
      if (
        action === "edit-cut" &&
        deepActiveElement(doc) === active &&
        !active.readOnly &&
        !active.disabled &&
        active.selectionStart === start &&
        active.selectionEnd === end
      ) {
        doc.execCommand("delete");
      }
      return;
    }
    if (action === "edit-paste") {
      if (!mutable) return;
      const start = active.selectionStart;
      const end = active.selectionEnd;
      const text = await readTextFromClipboard().catch((error) => {
        console.error(error);
        return "";
      });
      if (
        text.length > 0 &&
        deepActiveElement(doc) === active &&
        !active.readOnly &&
        !active.disabled &&
        active.selectionStart === start &&
        active.selectionEnd === end
      ) {
        doc.execCommand("insertText", false, text);
      }
      return;
    }
  }

  // 3. contenteditable editors (Lexical composer, TipTap, Pierre).
  if (active instanceof HTMLElement && active.isContentEditable) {
    if (action === "edit-select-all") {
      doc.execCommand("selectAll");
      return;
    }
    if (action === "edit-copy") {
      const transfer = createSyntheticDataTransfer();
      const canceled = dispatchSyntheticClipboardEvent(active, "copy", transfer);
      const text = canceled
        ? (transfer?.getData("text/plain") ?? "")
        : readSelectionText(active, doc);
      if (text.length > 0) {
        await writeTextToClipboard(text, "selection").catch((error) => {
          console.error(error);
        });
      }
      return;
    }
    if (action === "edit-cut") {
      const selectionBefore = captureContentEditableSelection(active, doc);
      // Capture serialized text via a non-destructive copy event first when available so a
      // failed clipboard write never deletes user content (#486).
      const probeTransfer = createSyntheticDataTransfer();
      const probeCanceled = dispatchSyntheticClipboardEvent(active, "copy", probeTransfer);
      const text = probeCanceled
        ? (probeTransfer?.getData("text/plain") ?? "")
        : selectionBefore.text;
      if (text.length === 0) return;
      try {
        await writeTextToClipboard(text, "selection");
      } catch (error) {
        console.error(error);
        return;
      }
      if (!contentEditableSelectionMatches(active, doc, selectionBefore)) {
        return;
      }
      const cutTransfer = createSyntheticDataTransfer();
      const canceled = dispatchSyntheticClipboardEvent(active, "cut", cutTransfer);
      if (!canceled) {
        doc.execCommand("delete");
      }
      return;
    }
    if (action === "edit-paste") {
      const selectionBefore = captureContentEditableSelection(active, doc);
      const text = await readTextFromClipboard().catch((error) => {
        console.error(error);
        return "";
      });
      if (text.length === 0) return;
      if (!contentEditableSelectionMatches(active, doc, selectionBefore)) {
        return;
      }
      const transfer = createSyntheticDataTransfer(text);
      const canceled = dispatchSyntheticClipboardEvent(active, "paste", transfer);
      if (!canceled) {
        doc.execCommand("insertText", false, text);
      }
      return;
    }
  }

  // 4. Read-only surface selection (including shadow roots).
  if (action === "edit-copy" || action === "edit-cut") {
    const text = readSelectionText(active, doc);
    if (text.length > 0) {
      await writeTextToClipboard(text, "selection").catch((error) => {
        console.error(error);
      });
    }
    return;
  }
  if (action === "edit-select-all") {
    const surface = active?.closest?.("[data-text-surface], [data-files-editor-surface]");
    if (surface && doc.getSelection) {
      const range = doc.createRange();
      range.selectNodeContents(surface);
      const selection = doc.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      return;
    }
    doc.execCommand("selectAll");
  }
}

/**
 * Runs Edit menu actions: Undo/Redo route to the focused Files history or browser undo;
 * Cut/Copy/Paste/Select All (sent on Linux/Wayland where muda's libxdo items no-op) use the
 * native DesktopBridge clipboard and dispatch editor-aware DOM/terminal actions (#486).
 */
export function runEditMenuAction(
  action: EditMenuAction,
  composing: boolean,
  doc: Document = document,
): void | Promise<void> {
  if (action === "edit-undo" || action === "edit-redo") {
    const history = composing ? null : focusedFilesEditHistory(doc);
    if (history) {
      if (action === "edit-undo") history.undo();
      else history.redo();
      return;
    }
    doc.execCommand(action === "edit-undo" ? "undo" : "redo");
    return;
  }
  return runClipboardOrSelectionEditMenuAction(action, doc);
}

/**
 * The native history command for an uncancelled Ctrl+Z, Shift+Ctrl+Z or Ctrl+Y in an `input` or
 * `textarea`. WebKitGTK gives those fields no undo key of its own (#408); editors and the
 * terminal cancel their chords before this runs, and editable text is left to its editor.
 */
export function textFieldHistoryChord(event: KeyboardEvent): "undo" | "redo" | null {
  if (event.defaultPrevented || !event.ctrlKey || event.altKey || event.metaKey) return null;
  // An input method owns the keys while it composes.
  if (event.isComposing || event.keyCode === 229) return null;
  if (!isEditableTextField(event.composedPath()[0])) return null;
  const key = event.key.toLowerCase();
  if (key === "z") return event.shiftKey ? "redo" : "undo";
  return key === "y" && !event.shiftKey ? "redo" : null;
}

const textInputTypes = new Set(["", "text", "search", "url", "tel", "email", "password", "number"]);

function isEditableTextField(target: EventTarget | undefined): boolean {
  // The terminal's input textarea passes the chords it leaves alone to the shell.
  if (target instanceof Element && target.closest(".xterm")) return false;
  if (target instanceof HTMLTextAreaElement) return !target.readOnly && !target.disabled;
  return (
    target instanceof HTMLInputElement &&
    textInputTypes.has(target.type) &&
    !target.readOnly &&
    !target.disabled
  );
}

/**
 * Runs the native history command at once, during dispatch, unless an app shortcut is bound to the
 * chord: the app resolves its bindings the same way, so it keeps the key. Cancelling the key stops
 * the native default action, such as the paste a GTK Emacs key theme binds to Ctrl+Y.
 */
function runTextFieldHistoryChord(
  event: KeyboardEvent,
  keybindings: ResolvedKeybindingsConfig,
): void {
  const command = textFieldHistoryChord(event);
  if (!command) return;
  const context = { terminalFocus: isTerminalFocused() };
  if (resolveShortcutCommand(event, keybindings, { context }) !== null) return;
  event.preventDefault();
  document.execCommand(command);
}

/** Listens for the desktop Edit menu actions on every route of the app. */
export function useEditMenuActions(keybindings: ResolvedKeybindingsConfig): void {
  // Read at each key, so a changed binding applies without re-subscribing.
  const keybindingsRef = useRef(keybindings);
  useEffect(() => {
    keybindingsRef.current = keybindings;
  }, [keybindings]);
  useEffect(() => {
    const onMenuAction = window.desktopBridge?.onMenuAction;
    if (typeof onMenuAction !== "function") return;
    // The Files region a composition started in, whatever node inside it the input method
    // targeted. It counts only while that region is in the page and still holds focus: an editor
    // removed mid-composition never delivers compositionend to the document.
    // The editing host is kept, not the target: an editor may replace its text nodes meanwhile.
    let composingIn: Element | null = null;
    let composingHost: Element | null = null;
    const start = (event: Event) => {
      const target = event.composedPath()[0];
      let host =
        target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
      while (host?.parentElement instanceof HTMLElement && host.parentElement.isContentEditable) {
        host = host.parentElement;
      }
      composingHost = host;
      composingIn = filesRegionOf(host);
    };
    const end = () => {
      composingIn = null;
      composingHost = null;
    };
    const composing = () =>
      composingIn !== null &&
      composingHost !== null &&
      composingHost.isConnected &&
      composingHost.contains(deepActiveElement(document)) &&
      filesRegionOf(deepActiveElement(document)) === composingIn;
    document.addEventListener("compositionstart", start, true);
    document.addEventListener("compositionend", end, true);
    // The Linux desktop has no Edit menu Undo to bind the text fields' chords.
    const linux = isLinuxPlatform(navigator.platform);
    const onKeyDown = (event: KeyboardEvent) =>
      runTextFieldHistoryChord(event, keybindingsRef.current);
    if (linux) document.addEventListener("keydown", onKeyDown);
    const unsubscribe = onMenuAction((action) => {
      if (isEditMenuAction(action)) void runEditMenuAction(action, composing());
    });
    return () => {
      document.removeEventListener("compositionstart", start, true);
      document.removeEventListener("compositionend", end, true);
      if (linux) document.removeEventListener("keydown", onKeyDown);
      unsubscribe?.();
    };
  }, []);
}

/** Registers `regionRef`'s element as a Files editing region while `history` exists. */
export function useFilesEditRegion(
  regionRef: RefObject<HTMLElement | null>,
  history: FilesEditHistory | null,
): void {
  useEffect(() => {
    const region = regionRef.current;
    if (!region || !history) return;
    return registerFilesEditRegion(region, history);
  }, [regionRef, history]);
}
