// @vitest-environment happy-dom

import { scopeThreadRef } from "@bibcode/client-runtime/environment";
import {
  createTerminalTranscriptRuntime,
  decodeBinaryTerminalInputBase64,
  type TerminalTranscriptRuntime,
} from "@bibcode/client-runtime/state/terminal";
import {
  EnvironmentId,
  ThreadId,
  type ResolvedKeybindingsConfig,
  type TerminalAttachStreamEvent,
  type TerminalResizeResult,
  type TerminalSize,
} from "@bibcode/contracts";
import type { TerminalFontPreference, TerminalThemePreference } from "@bibcode/contracts/settings";
import { Terminal } from "@xterm/xterm";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { TerminalThemeMode } from "./terminalTheme";

const harnessState = vi.hoisted(() => ({
  proposed: { cols: 120, rows: 30 } as { cols: number; rows: number } | null,
  writeCalls: [] as Array<{
    readonly data: string;
    readonly encoding?: string;
    readonly userInputClaim?: string | null;
  }>,
  resizeCalls: [] as Array<{
    readonly cols: number;
    readonly rows: number;
    readonly sizeClaim?: string;
  }>,
  resizeHold: null as ((result: TerminalResizeResult) => void) | null,
  holdResize: false,
  holdWrites: false,
  writeHolds: [] as Array<() => void>,
  transcriptRuntime: null as TerminalTranscriptRuntime | null,
}));

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class FitAddon {
    activate() {}
    fit() {}
    proposeDimensions() {
      return harnessState.proposed ?? undefined;
    }
    dispose() {}
  },
}));

vi.mock("./terminalWebgl", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./terminalWebgl")>()),
  loadTerminalWebglAddon: async () => {
    throw new Error("webgl disabled in test");
  },
}));

const STABLE_SERVER_CONFIG = {
  availableEditors: [],
  environment: {
    platform: { os: "darwin" },
    capabilities: {
      terminalOrderedInput: true,
      terminalSizeOwnership: true,
      terminalUserInputClaim: true,
      terminalSizeHandOver: true,
      terminalBinaryInput: true,
    },
  },
};

const STABLE_PRIMARY_SETTINGS = {
  terminal: { webglEnabled: false },
  terminalFontPreference: { mode: "bundled" } as TerminalFontPreference,
  terminalThemePreference: "app" as TerminalThemePreference,
};

const STABLE_THEME = { resolvedTheme: "light" as TerminalThemeMode, resolvedThemeId: "light" };
const STABLE_EMPTY_SESSIONS: never[] = [];
const STABLE_REATTACH = vi.fn();

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => (atom === "server-config" ? STABLE_SERVER_CONFIG : null),
}));

vi.mock("../state/activity", () => ({
  environmentActivity: { stateValueAtom: () => null },
}));

vi.mock("./activity/ActivityPaneBinding", () => ({
  ActivityPanelBinding: () => null,
}));

vi.mock("../state/server", () => ({
  serverEnvironment: { configValueAtom: () => "server-config" },
}));

vi.mock("../state/preview", () => ({
  previewEnvironment: { open: "preview-open" },
}));

vi.mock("../state/terminal", () => ({
  terminalEnvironment: {
    write: "terminal-write",
    prepareInput: "terminal-prepare-input",
    resetInput: "terminal-reset-input",
    resize: "terminal-resize",
    readSize: "terminal-read-size",
    restart: "terminal-restart",
    stageImagePaste: "terminal-stage-image-paste",
  },
}));

const STABLE_WRITE_CMD = async (request: {
  readonly input: {
    readonly data: string;
    readonly encoding?: string;
    readonly userInputClaim?: string | null;
  };
}) => {
  harnessState.writeCalls.push({
    data: request.input.data,
    ...(request.input.encoding ? { encoding: request.input.encoding } : {}),
    ...("userInputClaim" in request.input ? { userInputClaim: request.input.userInputClaim } : {}),
  });
  if (harnessState.holdWrites) {
    await new Promise<void>((resolve) => {
      harnessState.writeHolds.push(resolve);
    });
  }
  return AsyncResult.success(undefined);
};
const STABLE_RESIZE_CMD = async (request: {
  readonly input: { readonly cols: number; readonly rows: number; readonly sizeClaim?: string };
}) => {
  harnessState.resizeCalls.push(request.input);
  if (harnessState.holdResize) {
    const result = await new Promise<TerminalResizeResult>((resolve) => {
      harnessState.resizeHold = resolve;
    });
    return AsyncResult.success(result);
  }
  return AsyncResult.success({
    outcome: "applied",
    size: {
      cols: request.input.cols,
      rows: request.input.rows,
      sizeClaim: request.input.sizeClaim ?? null,
    },
    generation: { boot: "boot-1", process: 1 },
    sequence: 99,
  } satisfies TerminalResizeResult);
};
const STABLE_NOOP_CMD = async () => AsyncResult.success(undefined);

vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: (command: string) => {
    if (command === "terminal-write") return STABLE_WRITE_CMD;
    if (command === "terminal-resize") return STABLE_RESIZE_CMD;
    return STABLE_NOOP_CMD;
  },
}));

vi.mock("../state/terminalSessions", () => ({
  useAttachedTerminalSession: () => ({
    buffer: "",
    error: null,
    status: "running",
    version: 1,
    generation: 1,
    consoleTheme: null,
    transcriptRuntime: harnessState.transcriptRuntime,
    reattach: STABLE_REATTACH,
  }),
  useKnownTerminalSessions: () => STABLE_EMPTY_SESSIONS,
}));

vi.mock("../hooks/useSettings", () => ({
  useEnvironmentSettings: (
    _env: string,
    selector: (s: { enableTerminalAgentActivity: boolean }) => unknown,
  ) => selector({ enableTerminalAgentActivity: false }),
  usePrimarySettings: (selector: (s: typeof STABLE_PRIMARY_SETTINGS) => unknown) =>
    selector(STABLE_PRIMARY_SETTINGS),
}));

vi.mock("../hooks/useTheme", () => ({
  useTheme: () => STABLE_THEME,
}));

vi.mock("../editorPreferences", () => ({
  useOpenInPreferredEditor: () => vi.fn(),
}));

vi.mock("../localApi", () => ({ readLocalApi: () => undefined }));
vi.mock("../state/session", () => ({
  readPreparedConnection: () => Option.none(),
}));
vi.mock("../state/assets", () => ({
  assetEnvironment: { createAssetUrl: vi.fn() },
}));
vi.mock("../state/use-atom-query-runner", () => ({
  useAtomQueryRunner: () => vi.fn(),
}));
vi.mock("../lib/terminalFont", () => ({
  ensureBundledTerminalFontLoaded: () => Promise.resolve(),
  resolveTerminalFontFamily: () => "monospace",
}));
vi.mock("../centerPanelResize", () => ({
  CENTER_PANEL_RESIZE_END_EVENT: "center-panel-resize-end",
  isCenterPanelResizing: () => false,
}));

// Keep real Terminal while capturing the mounted instance for inspection.
const mountedTerminals: Terminal[] = [];
const RealTerminal = Terminal;
vi.mock("@xterm/xterm", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@xterm/xterm")>();
  class TrackedTerminal extends actual.Terminal {
    constructor(options?: ConstructorParameters<typeof actual.Terminal>[0]) {
      super(options);
      mountedTerminals.push(this);
    }
  }
  return { ...actual, Terminal: TrackedTerminal };
});

import ThreadTerminalPanel, {
  enqueueTerminalInput,
  releaseTerminalUiResources,
} from "./ThreadTerminalPanel";

const ENV_ID = EnvironmentId.make("env-wheel");
const THREAD_ID = ThreadId.make("thread-wheel");
const TERMINAL_ID = "term-wheel";
const THREAD_REF = scopeThreadRef(ENV_ID, THREAD_ID);

const offsetWidthDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth")!;
const offsetHeightDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight")!;
const CELL_W = 8;
const CELL_H = 16;

const flushMicrotasks = async () => {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
};

function decodeBase64Bytes(b64: string): number[] {
  const latin1 = decodeBinaryTerminalInputBase64(b64);
  expect(latin1).not.toBeNull();
  return Array.from(latin1!, (ch) => ch.charCodeAt(0));
}

function makeWheelEvent(init: {
  readonly deltaY: number;
  readonly deltaMode?: number;
  readonly clientX?: number;
  readonly clientY?: number;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly shiftKey?: boolean;
}): WheelEvent {
  const event = new WheelEvent("wheel", {
    deltaY: init.deltaY,
    deltaMode: init.deltaMode ?? WheelEvent.DOM_DELTA_PIXEL,
    bubbles: true,
    cancelable: true,
  });
  // happy-dom's WheelEvent constructor does not copy MouseEventInit properties onto the instance.
  Object.defineProperties(event, {
    clientX: { configurable: true, value: init.clientX ?? 0 },
    clientY: { configurable: true, value: init.clientY ?? 0 },
    pageX: { configurable: true, value: init.clientX ?? 0 },
    pageY: { configurable: true, value: init.clientY ?? 0 },
    ctrlKey: { configurable: true, value: init.ctrlKey ?? false },
    altKey: { configurable: true, value: init.altKey ?? false },
    shiftKey: { configurable: true, value: init.shiftKey ?? false },
  });
  return event;
}

describe("ThreadTerminalPanel scaled mirror wheel routing (real xterm 6.0.0, #461)", () => {
  let container: HTMLDivElement;
  let root: Root;
  let runtime: TerminalTranscriptRuntime;
  let nextSeq: number;

  const pushEvent = async (event: TerminalAttachStreamEvent) => {
    await act(async () => {
      runtime.ingest(event);
      await flushMicrotasks();
    });
  };

  const flushXterm = async (terminal: Terminal) => {
    await act(async () => {
      await new Promise<void>((resolve) => terminal.write("", resolve));
      await flushMicrotasks();
    });
  };

  const writeTerminal = async (terminal: Terminal, data: string) => {
    await pushEvent({
      type: "output",
      threadId: THREAD_ID,
      terminalId: TERMINAL_ID,
      sequence: nextSeq++,
      data,
    });
    await flushXterm(terminal);
  };

  const applyOwnerSize = async (
    cols: number,
    rows: number,
    sizeClaim: string | null = "other-window",
  ) => {
    const size: TerminalSize = { cols, rows, sizeClaim };
    await pushEvent({
      type: "resized",
      threadId: THREAD_ID,
      terminalId: TERMINAL_ID,
      sequence: nextSeq++,
      size,
    });
  };

  const mountMirror = async (
    owner: { cols: number; rows: number },
    viewer: { cols: number; rows: number },
  ) => {
    harnessState.proposed = viewer;
    runtime = createTerminalTranscriptRuntime();
    harnessState.transcriptRuntime = runtime;
    nextSeq = 1;
    // Start with a snapshot owned by another window so this renderer enters mirror scale.
    runtime.ingest({
      type: "snapshot",
      snapshot: {
        threadId: THREAD_ID,
        terminalId: TERMINAL_ID,
        cwd: "/repo",
        worktreePath: null,
        label: "",
        status: "running",
        pid: 4242,
        history: "",
        exitCode: null,
        exitSignal: null,
        updatedAt: "2026-12-04T00:00:00.000Z",
        size: { cols: owner.cols, rows: owner.rows, sizeClaim: "other-window" },
        generation: { boot: "boot-1", process: 1 },
        oscColorResponderActive: false,
        firstAttachmentGrant: false,
      },
    });

    await act(async () => {
      root.render(
        <ThreadTerminalPanel
          owner="right-panel"
          threadRef={THREAD_REF}
          threadId={THREAD_ID}
          cwd="/repo"
          terminalIds={[TERMINAL_ID]}
          activeTerminalId={TERMINAL_ID}
          terminalGroups={[{ id: "group-1", terminalIds: [TERMINAL_ID] }]}
          activeTerminalGroupId="group-1"
          focusRequestId={0}
          keybindings={[] as unknown as ResolvedKeybindingsConfig}
          onCloseTerminal={vi.fn()}
          onActiveTerminalChange={vi.fn()}
          onNewTerminal={vi.fn()}
          onSplitTerminal={vi.fn()}
          onSplitTerminalVertical={vi.fn()}
          onAddTerminalContext={vi.fn()}
        />,
      );
      await flushMicrotasks();
    });

    const terminal = mountedTerminals.at(-1)!;
    expect(terminal).toBeInstanceOf(RealTerminal);
    await flushXterm(terminal);
    const mount = container.querySelector<HTMLElement>("[data-terminal-xterm-mount]")!;
    expect(mount).not.toBeNull();
    harnessState.writeCalls.length = 0;
    harnessState.resizeCalls.length = 0;
    return { terminal, mount };
  };

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    mountedTerminals.length = 0;
    harnessState.writeCalls.length = 0;
    harnessState.resizeCalls.length = 0;
    harnessState.holdResize = false;
    harnessState.resizeHold = null;
    harnessState.holdWrites = false;
    harnessState.writeHolds.length = 0;
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList.contains("xterm-char-measure-element")
          ? CELL_W * 32
          : offsetWidthDesc.get!.call(this);
      },
    });
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList.contains("xterm-char-measure-element")
          ? CELL_H
          : offsetHeightDesc.get!.call(this);
      },
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    releaseTerminalUiResources(ENV_ID, THREAD_ID, TERMINAL_ID);
    container.remove();
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", offsetWidthDesc);
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", offsetHeightDesc);
    vi.restoreAllMocks();
  });

  it("routes VT200 wheel at col 100 on a 0.6 scaled mirror through onBinary -> base64 raw byte 0x84 ordered with adjacent keystrokes", async () => {
    harnessState.holdResize = true;
    const { terminal, mount } = await mountMirror({ cols: 120, rows: 50 }, { cols: 120, rows: 30 });
    expect(terminal.element!.style.transform).toBe("scale(0.6)");

    // Enable VT200 default mouse encoding (no SGR) where col 100 encodes as 100 + 32 = 132 = 0x84.
    await writeTerminal(terminal, "\u001b[?1000h");
    expect(terminal.modes.mouseTrackingMode).toBe("vt200");

    const screen =
      terminal.element!.querySelector<HTMLElement>(".xterm-screen") ?? terminal.element!;
    const scaledWidth = 120 * CELL_W * 0.6;
    const scaledHeight = 50 * CELL_H * 0.6;
    vi.spyOn(screen, "getBoundingClientRect").mockReturnValue({
      left: 10,
      top: 20,
      width: scaledWidth,
      height: scaledHeight,
      right: 10 + scaledWidth,
      bottom: 20 + scaledHeight,
      x: 10,
      y: 20,
      toJSON: () => ({}),
    });

    // Col 100 (1-indexed) => 0-indexed col 99 => unscaled x = 99 * CELL_W + 2, scaled clientX = 10 + x * 0.6.
    const clientX = 10 + (99 * CELL_W + 2) * 0.6;
    const clientY = 20 + (2 * CELL_H + 2) * 0.6;

    const core = (
      terminal as unknown as {
        _core: { coreService: { triggerDataEvent: (d: string, u: boolean) => void } };
      }
    )._core;
    await act(async () => {
      core.coreService.triggerDataEvent("a", true);
      const wheel = makeWheelEvent({
        deltaY: -120,
        deltaMode: WheelEvent.DOM_DELTA_PIXEL,
        clientX,
        clientY,
      });
      mount.dispatchEvent(wheel);
      expect(wheel.defaultPrevented).toBe(true);
      core.coreService.triggerDataEvent("b", true);
      await flushMicrotasks();
    });

    expect(harnessState.writeCalls.map((c) => ({ data: c.data, encoding: c.encoding }))).toEqual([
      { data: "a", encoding: undefined },
      { data: "G1tNYIQj", encoding: "base64" },
      { data: "b", encoding: undefined },
    ]);
    expect(decodeBase64Bytes(harnessState.writeCalls[1]!.data)).toEqual([
      0x1b, 0x5b, 0x4d, 0x60, 0x84, 0x23,
    ]);
    expect(harnessState.resizeCalls.length).toBeGreaterThanOrEqual(1);
  });

  it("delivers SGR cell (?1006h) and SGR pixel (?1016h) wheel gestures exactly once while claim awaits ack and ignores 1px sub-threshold ticks", async () => {
    harnessState.holdResize = true;
    const { terminal, mount } = await mountMirror({ cols: 120, rows: 50 }, { cols: 120, rows: 30 });
    const screen =
      terminal.element!.querySelector<HTMLElement>(".xterm-screen") ?? terminal.element!;
    vi.spyOn(screen, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 120 * CELL_W * 0.6,
      height: 50 * CELL_H * 0.6,
      right: 120 * CELL_W * 0.6,
      bottom: 50 * CELL_H * 0.6,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    // SGR cell mode (?1000h + ?1006h)
    await writeTerminal(terminal, "\u001b[?1000h\u001b[?1006h");

    // 1px sub-threshold tick emits zero reports and does not claim size.
    await act(async () => {
      mount.dispatchEvent(
        makeWheelEvent({
          deltaY: -1,
          deltaMode: WheelEvent.DOM_DELTA_PIXEL,
          clientX: 40,
          clientY: 40,
        }),
      );
      await flushMicrotasks();
    });
    expect(harnessState.writeCalls).toHaveLength(0);
    expect(harnessState.resizeCalls).toHaveLength(0);

    // Accepted wheel tick emits exactly one SGR cell report while claim awaits ack.
    await act(async () => {
      mount.dispatchEvent(
        makeWheelEvent({
          deltaY: -120,
          deltaMode: WheelEvent.DOM_DELTA_PIXEL,
          clientX: 9 * CELL_W * 0.6 + 1,
          clientY: 4 * CELL_H * 0.6 + 1,
        }),
      );
      await flushMicrotasks();
    });
    expect(harnessState.writeCalls).toHaveLength(1);
    expect(harnessState.writeCalls[0]!.data).toBe("\u001b[<64;10;5M");
    expect(harnessState.resizeCalls).toHaveLength(1);

    // Switch to SGR pixel mode (?1016h) while claim still awaits ack.
    harnessState.writeCalls.length = 0;
    await writeTerminal(terminal, "\u001b[?1016h");
    await act(async () => {
      mount.dispatchEvent(
        makeWheelEvent({
          deltaY: 120,
          deltaMode: WheelEvent.DOM_DELTA_PIXEL,
          clientX: 60, // unscaled x = 100
          clientY: 48, // unscaled y = 80
        }),
      );
      await flushMicrotasks();
    });
    expect(harnessState.writeCalls).toHaveLength(1);
    expect(harnessState.writeCalls[0]!.data).toBe("\u001b[<65;100;80M");
  });

  it("under X10 in alternate buffer emits zero mouse reports and delivers one cursor-up key sequence", async () => {
    const { terminal, mount } = await mountMirror({ cols: 120, rows: 50 }, { cols: 120, rows: 30 });
    await writeTerminal(terminal, "\u001b[?1049h\u001b[?9h");
    expect(terminal.buffer.active.type).toBe("alternate");
    expect(terminal.modes.mouseTrackingMode).toBe("x10");

    await act(async () => {
      const wheel = new WheelEvent("wheel", {
        deltaY: -120,
        deltaMode: WheelEvent.DOM_DELTA_PIXEL,
        bubbles: true,
        cancelable: true,
      });
      mount.dispatchEvent(wheel);
      expect(wheel.defaultPrevented).toBe(true);
      await flushMicrotasks();
    });
    expect(harnessState.writeCalls.map((call) => call.data)).toEqual(["\u001b[A"]);

    // Enable DECCKM (application cursor keys) -> delivers \x1bOA.
    harnessState.writeCalls.length = 0;
    await writeTerminal(terminal, "\u001b[?1h");
    await act(async () => {
      mount.dispatchEvent(
        new WheelEvent("wheel", {
          deltaY: -120,
          deltaMode: WheelEvent.DOM_DELTA_PIXEL,
          bubbles: true,
          cancelable: true,
        }),
      );
      await flushMicrotasks();
    });
    expect(harnessState.writeCalls.map((call) => call.data)).toEqual(["\u001bOA"]);
  });

  it("scrolls normal buffer without size claim, hands boundary wheel to overflowing mount at 0.5 floor, and preserves user mount scroll across relayout", async () => {
    const { terminal, mount } = await mountMirror(
      { cols: 100, rows: 100 },
      { cols: 100, rows: 30 },
    );
    expect(terminal.element!.style.transform).toBe("scale(0.5)");
    expect(mount.style.overflow).toBe("auto");

    // Simulate overflowing mount dimensions (100 rows * 16px * 0.5 = 800px > 480px viewport).
    Object.defineProperty(mount, "scrollHeight", { configurable: true, value: 800 });
    Object.defineProperty(mount, "clientHeight", { configurable: true, value: 480 });
    mount.scrollTop = 320;

    // 1. With zero scrollback (baseY === 0), wheel MUST NOT call preventDefault() so native mount
    // scrolling can reach row 1 and row 100.
    expect(terminal.buffer.active.baseY).toBe(0);
    await act(async () => {
      const wheel = new WheelEvent("wheel", {
        deltaY: -120,
        deltaMode: WheelEvent.DOM_DELTA_PIXEL,
        bubbles: true,
        cancelable: true,
      });
      mount.dispatchEvent(wheel);
      expect(wheel.defaultPrevented).toBe(false);
    });
    expect(harnessState.resizeCalls).toHaveLength(0);

    // 2. Simulate user scrolling mount up, then trigger another relayout while still overflowing:
    // applyMirrorScale must NOT reset mount.scrollTop back to scrollHeight!
    mount.scrollTop = 40;
    await applyOwnerSize(100, 100, "other-window");
    expect(mount.scrollTop).toBe(40);

    // 3. With scrollback present (baseY > 0), even sub-line trackpad pixel deltas claim the wheel
    // gesture (defaultPrevented === true) so the outer mount does not scroll prematurely, and
    // accumulate until scrolling xterm locally without claiming size.
    await writeTerminal(terminal, Array.from({ length: 140 }, (_, i) => `line-${i}\r\n`).join(""));
    expect(terminal.buffer.active.baseY).toBeGreaterThan(0);
    const beforeSubLineY = terminal.buffer.active.viewportY;
    await act(async () => {
      const subLineWheel = makeWheelEvent({
        deltaY: -4,
        deltaMode: WheelEvent.DOM_DELTA_PIXEL,
      });
      mount.dispatchEvent(subLineWheel);
      expect(subLineWheel.defaultPrevented).toBe(true);
    });
    expect(terminal.buffer.active.viewportY).toBe(beforeSubLineY);
    expect(harnessState.resizeCalls).toHaveLength(0);

    const beforeY = terminal.buffer.active.viewportY;
    await act(async () => {
      const wheel = new WheelEvent("wheel", {
        deltaY: -3,
        deltaMode: WheelEvent.DOM_DELTA_LINE,
        bubbles: true,
        cancelable: true,
      });
      mount.dispatchEvent(wheel);
      expect(wheel.defaultPrevented).toBe(true);
    });
    expect(terminal.buffer.active.viewportY).toBeLessThan(beforeY);
    expect(harnessState.resizeCalls).toHaveLength(0);
  });

  it("maps fractional CSS cell widths to the exact cell column without premature x flooring", async () => {
    const { terminal, mount } = await mountMirror({ cols: 80, rows: 40 }, { cols: 80, rows: 20 });
    expect(terminal.element!.style.transform).toBe("scale(0.5)");

    // Enable SGR mouse reporting so we can read the exact 1-indexed column.
    await writeTerminal(terminal, "\u001b[?1000h\u001b[?1006h");

    const fractionalCellW = 8.5;
    const fractionalCellH = 16.5;
    const core = (
      terminal as unknown as {
        _core: {
          _renderService: {
            dimensions: {
              css: {
                cell: { width: number; height: number };
                canvas: { width: number; height: number };
              };
            };
          };
        };
      }
    )._core;
    core._renderService.dimensions.css.cell.width = fractionalCellW;
    core._renderService.dimensions.css.cell.height = fractionalCellH;
    core._renderService.dimensions.css.canvas.width = 80 * fractionalCellW;
    core._renderService.dimensions.css.canvas.height = 40 * fractionalCellH;

    const screen =
      terminal.element!.querySelector<HTMLElement>(".xterm-screen") ?? terminal.element!;
    vi.spyOn(screen, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 80 * fractionalCellW * 0.5,
      height: 40 * fractionalCellH * 0.5,
      right: 80 * fractionalCellW * 0.5,
      bottom: 40 * fractionalCellH * 0.5,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    // Unscaled x = 8.75 (scaled clientX = 4.375) is inside 0-indexed col 1 (1-indexed col 2)
    // for an 8.5px cell. Flooring x to 8 before dividing by 8.5 would misreport col 1.
    await act(async () => {
      const wheel = makeWheelEvent({
        deltaY: -120,
        deltaMode: WheelEvent.DOM_DELTA_PIXEL,
        clientX: 8.75 * 0.5,
        clientY: 16.75 * 0.5,
      });
      mount.dispatchEvent(wheel);
      expect(wheel.defaultPrevented).toBe(true);
      await flushMicrotasks();
    });

    // SGR wheel up at col 2, row 2 => \x1b[<64;2;2M
    expect(harnessState.writeCalls.map((call) => call.data)).toContain("\u001b[<64;2;2M");
  });

  it("delivers exactly one native scroll or SGR mouse report after takeover to unscaled (scale === 1)", async () => {
    // Start as a scaled mirror (120x50 in 120x30), then complete takeover to unscaled 120x30.
    const { terminal, mount } = await mountMirror({ cols: 120, rows: 50 }, { cols: 120, rows: 30 });
    expect(terminal.element!.style.transform).toBe("scale(0.6)");

    await writeTerminal(terminal, Array.from({ length: 80 }, (_, i) => `row-${i}\r\n`).join(""));

    // Click to trigger takeover; STABLE_RESIZE_CMD resolves applied at sequence 99 -> echo settles claim.
    await act(async () => {
      mount.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
      await flushMicrotasks();
    });
    expect(harnessState.resizeCalls.length).toBeGreaterThanOrEqual(1);
    const claimed = harnessState.resizeCalls.at(-1)!;
    nextSeq = 99;
    await applyOwnerSize(claimed.cols, claimed.rows, claimed.sizeClaim ?? null);
    await flushXterm(terminal);
    expect(terminal.element!.style.transform).toBe("");

    // 1. Alternate buffer without mouse tracking: wheel on xterm's screen element bubbles through
    // `.xterm` (xterm's own native wheel listener) into `mount` and emits EXACTLY ONE cursor-up
    // sequence (proving native xterm delivery works and mount's mirror handler does not double it).
    const xtermTarget =
      terminal.element!.querySelector<HTMLElement>(".xterm-screen") ?? terminal.element!;
    await writeTerminal(terminal, "\u001b[?1049h\u001b[?1h");
    harnessState.writeCalls.length = 0;
    await act(async () => {
      xtermTarget.dispatchEvent(
        makeWheelEvent({
          deltaY: -120,
          deltaMode: WheelEvent.DOM_DELTA_PIXEL,
        }),
      );
      await flushMicrotasks();
    });
    expect(harnessState.writeCalls.map((c) => c.data)).toEqual(["\u001bOA"]);

    // 2. SGR mouse tracking: wheel on xterm's screen element (bubbles through `.xterm` to `mount`)
    // emits EXACTLY ONE native xterm SGR report (no double report from mount's mirror handler).
    await writeTerminal(terminal, "\u001b[?1000h\u001b[?1006h");
    harnessState.writeCalls.length = 0;
    const rectW = 120 * CELL_W;
    const rectH = 30 * CELL_H;
    const takeoverCore = (
      terminal as unknown as {
        _core: {
          _renderService: {
            dimensions: {
              css: {
                cell: { width: number; height: number };
                canvas: { width: number; height: number };
              };
            };
          };
        };
      }
    )._core;
    takeoverCore._renderService.dimensions.css.cell.width = CELL_W;
    takeoverCore._renderService.dimensions.css.cell.height = CELL_H;
    takeoverCore._renderService.dimensions.css.canvas.width = rectW;
    takeoverCore._renderService.dimensions.css.canvas.height = rectH;
    xtermTarget.style.paddingLeft = "0px";
    xtermTarget.style.paddingTop = "0px";
    vi.spyOn(xtermTarget, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: rectW,
      height: rectH,
      right: rectW,
      bottom: rectH,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    await act(async () => {
      xtermTarget.dispatchEvent(
        makeWheelEvent({
          deltaY: -120,
          deltaMode: WheelEvent.DOM_DELTA_PIXEL,
          clientX: 2 * CELL_W + 1,
          clientY: 3 * CELL_H + 1,
        }),
      );
      await flushMicrotasks();
    });
    expect(harnessState.writeCalls.map((c) => c.data)).toEqual(["\u001b[<64;3;4M"]);

    // 3. Direct wheel on the unscaled mount exercises `if (mirrorScale >= 1) return;` (zero extra writes).
    harnessState.writeCalls.length = 0;
    await act(async () => {
      mount.dispatchEvent(
        makeWheelEvent({
          deltaY: -120,
          deltaMode: WheelEvent.DOM_DELTA_PIXEL,
          clientX: 2 * CELL_W + 1,
          clientY: 3 * CELL_H + 1,
        }),
      );
      await flushMicrotasks();
    });
    expect(harnessState.writeCalls).toHaveLength(0);
  });

  it("preserves binary encoding and origin when a queued mouse report flushes through a detached writer after unmount (#461)", async () => {
    harnessState.holdResize = true;
    harnessState.holdWrites = true;
    const { terminal, mount } = await mountMirror({ cols: 120, rows: 50 }, { cols: 120, rows: 30 });
    await writeTerminal(terminal, "\u001b[?1000h");

    const screen =
      terminal.element!.querySelector<HTMLElement>(".xterm-screen") ?? terminal.element!;
    const scaledWidth = 120 * CELL_W * 0.6;
    const scaledHeight = 50 * CELL_H * 0.6;
    vi.spyOn(screen, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: scaledWidth,
      height: scaledHeight,
      right: scaledWidth,
      bottom: scaledHeight,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    // 1. Fill all 16 in-flight ordered scheduler slots with 16 non-coalescing binary reports, then
    // queue a 17th VT200 col-100 mouse report behind them so it remains pending when unmounting.
    await act(async () => {
      for (let i = 0; i < 16; i += 1) {
        mount.dispatchEvent(
          makeWheelEvent({
            deltaY: -120,
            deltaMode: WheelEvent.DOM_DELTA_PIXEL,
            clientX: (1 * CELL_W + 2) * 0.6,
            clientY: (2 * CELL_H + 2) * 0.6,
          }),
        );
      }
      mount.dispatchEvent(
        makeWheelEvent({
          deltaY: -120,
          deltaMode: WheelEvent.DOM_DELTA_PIXEL,
          clientX: (99 * CELL_W + 2) * 0.6,
          clientY: (2 * CELL_H + 2) * 0.6,
        }),
      );
      await flushMicrotasks();
    });
    expect(harnessState.writeCalls).toHaveLength(16);
    expect(
      harnessState.writeCalls.some(
        (c) => c.encoding === "base64" && decodeBase64Bytes(c.data)[4] === 0x84,
      ),
    ).toBe(false);

    // 2. Unmount the renderer while the VT200 report is still queued, then enqueue programmatic input
    // which installs a detached writer on the retained binding.
    await act(async () => {
      root.unmount();
    });
    const detachedCalls: Array<{
      readonly data: string;
      readonly origin: string | null | undefined;
      readonly encoding: string | undefined;
    }> = [];
    enqueueTerminalInput({
      environmentId: ENV_ID,
      threadId: THREAD_ID,
      terminalId: TERMINAL_ID,
      data: "exit\r",
      fallbackError: "failed",
      write: async (data, origin, encoding) => {
        detachedCalls.push({ data, origin, encoding });
        return AsyncResult.success(undefined);
      },
    });

    // 3. Release the held in-flight write so the scheduler flushes both the queued VT200 report and "exit\r".
    harnessState.holdWrites = false;
    while (harnessState.writeHolds.length > 0) {
      harnessState.writeHolds.shift()!();
    }
    await flushMicrotasks();

    expect(detachedCalls).toHaveLength(2);
    expect(detachedCalls[0]!.encoding).toBe("base64");
    expect(typeof detachedCalls[0]!.origin).toBe("string");
    expect(detachedCalls[0]!.origin!.length).toBeGreaterThan(0);
    expect(decodeBase64Bytes(detachedCalls[0]!.data)).toEqual([0x1b, 0x5b, 0x4d, 0x60, 0x84, 0x23]);
    expect(detachedCalls[1]).toEqual({ data: "exit\r", origin: undefined, encoding: "utf8" });
  });
});
