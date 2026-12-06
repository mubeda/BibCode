// @vitest-environment happy-dom

import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { ResolvedKeybindingsConfig } from "@bibcode/contracts";

import {
  type EditMenuAction,
  type FilesEditHistory,
  isEditMenuAction,
  registerFilesEditRegion,
  registerTerminalEditActions,
  runEditMenuAction,
  textFieldHistoryChord,
  useEditMenuActions,
  useFilesEditRegion,
} from "./editMenuHistory";

function history() {
  return { undo: vi.fn<() => void>(), redo: vi.fn<() => void>() };
}

function editable(parent: Node): HTMLDivElement {
  const element = document.createElement("div");
  element.contentEditable = "true";
  element.tabIndex = 0;
  parent.appendChild(element);
  return element;
}

describe("runEditMenuAction", () => {
  let execCommand: ReturnType<typeof vi.fn<(command: string) => boolean>>;
  const cleanups: (() => void)[] = [];

  beforeEach(() => {
    execCommand = vi.fn<(command: string) => boolean>(() => true);
    document.execCommand = execCommand as unknown as Document["execCommand"];
  });

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
    document.body.replaceChildren();
  });

  function region(target: FilesEditHistory): HTMLDivElement {
    const element = document.createElement("div");
    document.body.append(element);
    cleanups.push(registerFilesEditRegion(element, target));
    return element;
  }

  it("moves only the focused Files history, one step, with no native undo", () => {
    const first = history();
    const second = history();
    editable(region(first));
    editable(region(second)).focus();

    runEditMenuAction("edit-undo", false);

    expect(second.undo).toHaveBeenCalledTimes(1);
    expect(first.undo).not.toHaveBeenCalled();
    expect(execCommand).not.toHaveBeenCalled();
  });

  it("redoes the focused Files history", () => {
    const files = history();
    editable(region(files)).focus();

    runEditMenuAction("edit-redo", false);

    expect(files.redo).toHaveBeenCalledTimes(1);
    expect(files.undo).not.toHaveBeenCalled();
    expect(execCommand).not.toHaveBeenCalled();
  });

  it("reaches the source editor's content inside a shadow root", () => {
    const files = history();
    const host = document.createElement("div");
    region(files).append(host);
    const content = editable(host.attachShadow({ mode: "open" }));
    content.focus();

    runEditMenuAction("edit-undo", false);

    expect(files.undo).toHaveBeenCalledTimes(1);
  });

  it("reaches a focusable node nested in the rendered editor, such as a table cell", () => {
    const files = history();
    const cell = document.createElement("td");
    cell.tabIndex = 0;
    editable(region(files)).append(cell);
    cell.focus();

    runEditMenuAction("edit-undo", false);

    expect(files.undo).toHaveBeenCalledTimes(1);
  });

  it("leaves a text field inside Files, like the comment textarea, to its native undo", () => {
    const files = history();
    const comment = document.createElement("textarea");
    region(files).append(comment);
    comment.focus();

    runEditMenuAction("edit-undo", false);

    expect(files.undo).not.toHaveBeenCalled();
    expect(execCommand).toHaveBeenCalledWith("undo");
  });

  it("leaves editable text outside Files, like the composer, to its native undo and redo", () => {
    region(history());
    editable(document.body).focus();

    runEditMenuAction("edit-undo", false);
    runEditMenuAction("edit-redo", false);

    expect(execCommand.mock.calls).toEqual([["undo"], ["redo"]]);
  });

  it("keeps the native path during a composition in Files", () => {
    const files = history();
    editable(region(files)).focus();

    runEditMenuAction("edit-undo", true);

    expect(files.undo).not.toHaveBeenCalled();
    expect(execCommand).toHaveBeenCalledWith("undo");
  });

  it("forgets a region once it is unregistered", () => {
    const files = history();
    const element = document.createElement("div");
    document.body.append(element);
    const unregister = registerFilesEditRegion(element, files);
    editable(element).focus();
    unregister();

    runEditMenuAction("edit-undo", false);

    expect(files.undo).not.toHaveBeenCalled();
    expect(execCommand).toHaveBeenCalledWith("undo");
  });
});

describe("useEditMenuActions and useFilesEditRegion", () => {
  afterEach(() => {
    delete (window as { desktopBridge?: unknown }).desktopBridge;
    document.body.replaceChildren();
  });

  it("runs the menu actions while mounted, ignores other actions, and stops after unmount", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const execCommand = vi.fn<(command: string) => boolean>(() => true);
    document.execCommand = execCommand as unknown as Document["execCommand"];
    let listener: ((action: string) => void) | null = null;
    const unsubscribe = vi.fn(() => {
      listener = null;
    });
    Object.assign(window, {
      desktopBridge: {
        onMenuAction: (next: (action: string) => void) => {
          listener = next;
          return unsubscribe;
        },
      },
    });
    const files = history();
    function Probe() {
      useEditMenuActions([]);
      const region = useRef<HTMLDivElement>(null);
      useFilesEditRegion(region, files);
      return (
        <div ref={region}>
          <div contentEditable suppressContentEditableWarning tabIndex={0} data-testid="text" />
        </div>
      );
    }
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<Probe />));
    container.querySelector<HTMLElement>('[data-testid="text"]')!.focus();
    const send = (action: string) => (listener as ((action: string) => void) | null)?.(action);

    send("edit-undo");
    send("open-settings");
    expect(files.undo).toHaveBeenCalledTimes(1);
    expect(execCommand).not.toHaveBeenCalled();

    await act(async () => root.unmount());
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    send("edit-undo");
    expect(files.undo).toHaveBeenCalledTimes(1);
  });

  it("forgets a composition whose editor went away before it ended", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const execCommand = vi.fn<(command: string) => boolean>(() => true);
    document.execCommand = execCommand as unknown as Document["execCommand"];
    let listener: ((action: string) => void) | null = null;
    Object.assign(window, {
      desktopBridge: {
        onMenuAction: (next: (action: string) => void) => {
          listener = next;
          return () => {};
        },
      },
    });
    function Listener() {
      useEditMenuActions([]);
      return null;
    }
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<Listener />));
    const files = history();
    const regionElement = document.createElement("div");
    document.body.append(regionElement);
    const unregister = registerFilesEditRegion(regionElement, files);
    const first = editable(regionElement);
    first.focus();
    first.dispatchEvent(
      new CompositionEvent("compositionstart", { bubbles: true, composed: true }),
    );
    first.remove();
    editable(regionElement).focus();

    (listener as ((action: string) => void) | null)?.("edit-undo");

    expect(files.undo).toHaveBeenCalledTimes(1);
    expect(execCommand).not.toHaveBeenCalled();
    unregister();
    await act(async () => root.unmount());
  });

  // WebKit may start a composition on the text node or child element holding the caret, or on the
  // editing host while a focusable descendant such as a table cell has focus.
  it("ignores a composition in a text field of the region once focus is in the editor", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const execCommand = vi.fn<(command: string) => boolean>(() => true);
    document.execCommand = execCommand as unknown as Document["execCommand"];
    let listener: ((action: string) => void) | null = null;
    Object.assign(window, {
      desktopBridge: {
        onMenuAction: (next: (action: string) => void) => {
          listener = next;
          return () => {};
        },
      },
    });
    function Listener() {
      useEditMenuActions([]);
      return null;
    }
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<Listener />));
    const files = history();
    const regionElement = document.createElement("div");
    document.body.append(regionElement);
    const unregister = registerFilesEditRegion(regionElement, files);
    const comment = document.createElement("textarea");
    regionElement.append(comment);
    comment.dispatchEvent(
      new CompositionEvent("compositionstart", { bubbles: true, composed: true }),
    );
    // Its compositionend was lost; the comment form stays open.
    editable(regionElement).focus();

    (listener as ((action: string) => void) | null)?.("edit-undo");

    expect(files.undo).toHaveBeenCalledTimes(1);
    expect(execCommand).not.toHaveBeenCalled();
    unregister();
    await act(async () => root.unmount());
  });

  for (const [name, arrange] of [
    [
      "a text node inside the editor",
      (host: HTMLElement) => {
        const paragraph = document.createElement("p");
        paragraph.append("marked");
        host.append(paragraph);
        host.focus();
        return paragraph.firstChild!;
      },
    ],
    [
      "a child element of the editor",
      (host: HTMLElement) => {
        const paragraph = document.createElement("p");
        host.append(paragraph);
        host.focus();
        return paragraph;
      },
    ],
    [
      "the editor while a table cell inside it has focus",
      (host: HTMLElement) => {
        const cell = document.createElement("td");
        cell.tabIndex = 0;
        host.append(cell);
        cell.focus();
        return host;
      },
    ],
  ] as const) {
    it(`keeps the native path during a composition started on ${name}`, async () => {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
      const execCommand = vi.fn<(command: string) => boolean>(() => true);
      document.execCommand = execCommand as unknown as Document["execCommand"];
      let listener: ((action: string) => void) | null = null;
      Object.assign(window, {
        desktopBridge: {
          onMenuAction: (next: (action: string) => void) => {
            listener = next;
            return () => {};
          },
        },
      });
      function Listener() {
        useEditMenuActions([]);
        return null;
      }
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      await act(async () => root.render(<Listener />));
      const files = history();
      const regionElement = document.createElement("div");
      document.body.append(regionElement);
      const unregister = registerFilesEditRegion(regionElement, files);
      const target = arrange(editable(regionElement));
      target.dispatchEvent(
        new CompositionEvent("compositionstart", { bubbles: true, composed: true }),
      );

      (listener as ((action: string) => void) | null)?.("edit-undo");

      expect(files.undo).not.toHaveBeenCalled();
      expect(execCommand).toHaveBeenCalledWith("undo");
      unregister();
      await act(async () => root.unmount());
    });
  }
});

describe("Linux text-field undo chords (#408)", () => {
  function keydown(target: EventTarget, init: KeyboardEventInit & { key: string }): KeyboardEvent {
    const event = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      composed: true,
      ...init,
    });
    target.dispatchEvent(event);
    return event;
  }

  it("maps Ctrl+Z, Shift+Ctrl+Z and Ctrl+Y in an input or a textarea", () => {
    const area = document.createElement("textarea");
    const input = document.createElement("input");
    document.body.append(area, input);
    const seen: (string | null)[] = [];
    const record = (event: Event) => seen.push(textFieldHistoryChord(event as KeyboardEvent));
    document.addEventListener("keydown", record);

    keydown(area, { key: "z", ctrlKey: true });
    keydown(area, { key: "Z", ctrlKey: true, shiftKey: true });
    keydown(input, { key: "y", ctrlKey: true });

    document.removeEventListener("keydown", record);
    expect(seen).toEqual(["undo", "redo", "redo"]);
  });

  it("leaves editable text, cancelled chords and other modifiers alone", () => {
    const area = document.createElement("textarea");
    const text = document.createElement("div");
    text.contentEditable = "true";
    document.body.append(area, text);
    const seen: (string | null)[] = [];
    const record = (event: Event) => seen.push(textFieldHistoryChord(event as KeyboardEvent));
    area.addEventListener("keydown", (event) => {
      if (event.key === "y") event.preventDefault();
    });
    document.addEventListener("keydown", record);

    keydown(text, { key: "z", ctrlKey: true });
    keydown(area, { key: "y", ctrlKey: true });
    keydown(area, { key: "z", metaKey: true });
    keydown(area, { key: "z", ctrlKey: true, altKey: true });
    keydown(area, { key: "z" });

    document.removeEventListener("keydown", record);
    expect(seen).toEqual([null, null, null, null, null]);
  });

  it("leaves composing keystrokes and controls that hold no editable text alone", () => {
    const area = document.createElement("textarea");
    const url = document.createElement("input");
    url.type = "url";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    const button = document.createElement("input");
    button.type = "button";
    const readOnly = document.createElement("input");
    readOnly.readOnly = true;
    const disabled = document.createElement("textarea");
    disabled.disabled = true;
    document.body.append(area, url, checkbox, button, readOnly, disabled);
    const seen: (string | null)[] = [];
    const record = (event: Event) => seen.push(textFieldHistoryChord(event as KeyboardEvent));
    document.addEventListener("keydown", record);

    keydown(area, { key: "z", ctrlKey: true, isComposing: true });
    keydown(area, { key: "z", ctrlKey: true, keyCode: 229 });
    keydown(url, { key: "z", ctrlKey: true });
    const padded = document.createElement("input");
    padded.setAttribute("type", " Text ");
    document.body.append(padded);
    keydown(padded, { key: "z", ctrlKey: true });
    keydown(checkbox, { key: "z", ctrlKey: true });
    keydown(button, { key: "z", ctrlKey: true });
    keydown(readOnly, { key: "z", ctrlKey: true });
    keydown(disabled, { key: "z", ctrlKey: true });
    // The terminal's own input textarea: xterm leaves Shift+Ctrl+Z uncancelled, for the shell.
    const terminal = document.createElement("div");
    terminal.className = "xterm";
    const terminalInput = document.createElement("textarea");
    terminalInput.className = "xterm-helper-textarea";
    terminal.append(terminalInput);
    document.body.append(terminal);
    keydown(terminalInput, { key: "Z", ctrlKey: true, shiftKey: true });

    document.removeEventListener("keydown", record);
    expect(seen).toEqual([null, null, "undo", "undo", null, null, null, null, null]);
  });

  // Mounts the listener on a given platform with a textarea, and returns it with its cleanup.
  async function mountLinuxListener(
    platformName: string,
    keybindings: ResolvedKeybindingsConfig = [],
  ): Promise<{ field: HTMLTextAreaElement; unmount: () => Promise<void> }> {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    Object.assign(window, { desktopBridge: { onMenuAction: () => () => {} } });
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue(platformName);
    function Probe() {
      useEditMenuActions(keybindings);
      return <textarea data-testid="field" />;
    }
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<Probe />));
    const field = container.querySelector("textarea")!;
    field.focus();
    return {
      field,
      unmount: async () => {
        await act(async () => root.unmount());
        platform.mockRestore();
      },
    };
  }

  it("runs the native undo at once and cancels the key, on the Linux desktop only", async () => {
    const execCommand = vi.fn<(command: string) => boolean>(() => true);
    document.execCommand = execCommand as unknown as Document["execCommand"];
    const seen: [string, boolean, number][] = [];
    for (const value of ["Linux x86_64", "Win32"]) {
      const { field, unmount } = await mountLinuxListener(value);
      const event = keydown(field, { key: "z", ctrlKey: true });
      // Decided during dispatch: nothing is left to run once the handler has returned.
      seen.push([value, event.defaultPrevented, execCommand.mock.calls.length]);
      await unmount();
    }

    expect(seen).toEqual([
      ["Linux x86_64", true, 1],
      ["Win32", false, 1],
    ]);
    expect(execCommand.mock.calls).toEqual([["undo"]]);
  });

  it("cancels Ctrl+Y, which a GTK Emacs key theme binds to paste", async () => {
    const execCommand = vi.fn<(command: string) => boolean>(() => true);
    document.execCommand = execCommand as unknown as Document["execCommand"];
    const { field, unmount } = await mountLinuxListener("Linux x86_64");
    const event = keydown(field, { key: "y", ctrlKey: true });
    await unmount();

    expect(event.defaultPrevented).toBe(true);
    expect(execCommand.mock.calls).toEqual([["redo"]]);
  });

  it("lets an app shortcut bound to the chord take it", async () => {
    const execCommand = vi.fn<(command: string) => boolean>(() => true);
    document.execCommand = execCommand as unknown as Document["execCommand"];
    const keybindings: ResolvedKeybindingsConfig = [
      {
        command: "commandPalette.toggle",
        shortcut: {
          key: "z",
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
          modKey: true,
        },
      },
    ];
    const { field, unmount } = await mountLinuxListener("Linux x86_64", keybindings);
    const event = keydown(field, { key: "z", ctrlKey: true });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    await unmount();

    expect(event.defaultPrevented).toBe(false);
    expect(execCommand).not.toHaveBeenCalled();
  });
});

describe("Edit menu clipboard and selection actions (#486)", () => {
  let execCommand: ReturnType<
    typeof vi.fn<(command: string, ui?: boolean, value?: string) => boolean>
  >;
  let writeClipboardText: ReturnType<typeof vi.fn<(text: string) => Promise<void>>>;
  let readClipboardText: ReturnType<typeof vi.fn<() => Promise<string>>>;

  beforeEach(() => {
    execCommand = vi.fn(() => true);
    document.execCommand = execCommand as unknown as Document["execCommand"];
    writeClipboardText = vi.fn(async () => undefined);
    readClipboardText = vi.fn(async () => "pasted text");
    (window as { desktopBridge?: unknown }).desktopBridge = {
      writeClipboardText,
      readClipboardText,
    };
  });

  afterEach(() => {
    document.body.replaceChildren();
    delete (window as { desktopBridge?: unknown }).desktopBridge;
  });

  it("recognizes edit-cut, edit-copy, edit-paste, and edit-select-all menu actions", () => {
    for (const action of ["edit-cut", "edit-copy", "edit-paste", "edit-select-all"]) {
      expect(isEditMenuAction(action)).toBe(true);
    }
  });

  it("handles copy, cut, paste, and select-all on input/textarea fields", async () => {
    const input = document.createElement("input");
    input.value = "hello world";
    document.body.append(input);
    input.focus();
    input.setSelectionRange(0, 5);

    await runEditMenuAction("edit-copy" as EditMenuAction, false);
    expect(writeClipboardText).toHaveBeenCalledWith("hello");
    expect(execCommand).not.toHaveBeenCalledWith("delete");

    await runEditMenuAction("edit-cut" as EditMenuAction, false);
    expect(writeClipboardText).toHaveBeenLastCalledWith("hello");
    expect(execCommand).toHaveBeenCalledWith("delete");

    await runEditMenuAction("edit-paste" as EditMenuAction, false);
    expect(readClipboardText).toHaveBeenCalledTimes(1);
    expect(execCommand).toHaveBeenCalledWith("insertText", false, "pasted text");

    const selectSpy = vi.spyOn(input, "select");
    await runEditMenuAction("edit-select-all" as EditMenuAction, false);
    expect(selectSpy).toHaveBeenCalledTimes(1);
  });

  it("does not delete or paste into a read-only input", async () => {
    const input = document.createElement("input");
    input.value = "readonly";
    input.readOnly = true;
    document.body.append(input);
    input.focus();
    input.setSelectionRange(0, 4);

    await runEditMenuAction("edit-cut" as EditMenuAction, false);
    expect(writeClipboardText).not.toHaveBeenCalled();
    expect(execCommand).not.toHaveBeenCalled();

    await runEditMenuAction("edit-paste" as EditMenuAction, false);
    expect(readClipboardText).not.toHaveBeenCalled();
    expect(execCommand).not.toHaveBeenCalled();
  });

  it("dispatches synthetic ClipboardEvent on contenteditable and falls back when uncanceled", async () => {
    const editor = editable(document.body);
    editor.textContent = "composer body";
    editor.focus();

    let sawPasteText: string | null = null;
    editor.addEventListener("paste", (event) => {
      event.preventDefault();
      sawPasteText = (event as ClipboardEvent).clipboardData?.getData("text/plain") ?? null;
    });

    await runEditMenuAction("edit-paste" as EditMenuAction, false);
    expect(sawPasteText).toBe("pasted text");
    expect(execCommand).not.toHaveBeenCalledWith("insertText", false, "pasted text");

    editor.addEventListener("copy", (event) => {
      event.preventDefault();
      (event as ClipboardEvent).clipboardData?.setData("text/plain", "editor-serialized");
    });

    await runEditMenuAction("edit-copy" as EditMenuAction, false);
    expect(writeClipboardText).toHaveBeenCalledWith("editor-serialized");

    await runEditMenuAction("edit-select-all" as EditMenuAction, false);
    expect(execCommand).toHaveBeenCalledWith("selectAll");
  });

  it("skips DOM paste fallback when xterm holds focus without registered actions", async () => {
    const owner = document.createElement("div");
    owner.dataset.terminalOwner = "right-panel";
    const xterm = document.createElement("div");
    xterm.className = "xterm";
    const hiddenTextarea = document.createElement("textarea");
    xterm.append(hiddenTextarea);
    owner.append(xterm);
    document.body.append(owner);
    hiddenTextarea.focus();

    await runEditMenuAction("edit-paste" as EditMenuAction, false);
    await runEditMenuAction("edit-select-all" as EditMenuAction, false);
    expect(execCommand).not.toHaveBeenCalled();
  });

  it("delegates copy and paste to registered xterm terminal actions", async () => {
    const owner = document.createElement("div");
    owner.dataset.terminalOwner = "right-panel";
    const xterm = document.createElement("div");
    xterm.className = "xterm";
    const hiddenTextarea = document.createElement("textarea");
    xterm.append(hiddenTextarea);
    owner.append(xterm);
    document.body.append(owner);
    hiddenTextarea.focus();

    const copySelection = vi.fn();
    const pasteText = vi.fn();
    const unregister = registerTerminalEditActions(owner, { copySelection, pasteText });

    await runEditMenuAction("edit-copy", false);
    expect(copySelection).toHaveBeenCalledTimes(1);

    await runEditMenuAction("edit-paste", false);
    expect(pasteText).toHaveBeenCalledWith("pasted text");

    await runEditMenuAction("edit-select-all", false);
    expect(execCommand).not.toHaveBeenCalled();
    unregister();
  });

  it("copies selected text from a read-only surface and selects only that surface on Select All", async () => {
    const surface = document.createElement("div");
    surface.setAttribute("data-text-surface", "true");
    surface.tabIndex = -1;
    surface.textContent = "read-only prose";
    document.body.append(surface);
    surface.focus();

    const range = document.createRange();
    range.selectNodeContents(surface);
    const selection = document.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);

    await runEditMenuAction("edit-copy", false);
    expect(writeClipboardText).toHaveBeenCalledWith("read-only prose");

    selection?.removeAllRanges();
    await runEditMenuAction("edit-select-all", false);
    expect(document.getSelection()?.toString()).toBe("read-only prose");
  });

  it("does not delete text on Cut when the clipboard write fails (#486)", async () => {
    writeClipboardText.mockRejectedValueOnce(new Error("clipboard write denied"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const input = document.createElement("input");
      input.value = "keep me";
      document.body.append(input);
      input.focus();
      input.setSelectionRange(0, 4);

      await runEditMenuAction("edit-cut", false);
      expect(writeClipboardText).toHaveBeenCalledWith("keep");
      expect(execCommand).not.toHaveBeenCalledWith("delete");

      const editor = editable(document.body);
      editor.textContent = "keep editable";
      editor.focus();
      const range = document.createRange();
      range.selectNodeContents(editor);
      const sel = document.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);

      writeClipboardText.mockRejectedValueOnce(new Error("clipboard write denied"));
      const cutListener = vi.fn();
      editor.addEventListener("cut", cutListener);

      await runEditMenuAction("edit-cut", false);
      expect(cutListener).not.toHaveBeenCalled();
      expect(execCommand).not.toHaveBeenCalledWith("delete");
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("aborts Paste and Cut mutation if focus moves while awaiting clipboard IPC (#486)", async () => {
    const first = document.createElement("input");
    first.value = "first value";
    const second = document.createElement("input");
    second.value = "second value";
    document.body.append(first, second);

    // 1. Focus moves during Paste
    let resolveRead: ((value: string) => void) | undefined;
    readClipboardText.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolveRead = resolve;
        }),
    );
    first.focus();
    first.setSelectionRange(0, 0);
    const pastePromise = runEditMenuAction("edit-paste", false);
    second.focus();
    resolveRead?.("late paste");
    await pastePromise;
    expect(execCommand).not.toHaveBeenCalledWith("insertText", false, "late paste");

    // 2. Focus moves during Cut
    let resolveWrite: (() => void) | undefined;
    writeClipboardText.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveWrite = resolve;
        }),
    );
    first.focus();
    first.setSelectionRange(0, 5);
    const cutPromise = runEditMenuAction("edit-cut", false);
    second.focus();
    resolveWrite?.();
    await cutPromise;
    expect(execCommand).not.toHaveBeenCalledWith("delete");
  });
});
