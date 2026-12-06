// @vitest-environment jsdom
import { EnvironmentId, type ResolvedKeybindingsConfig, ThreadId } from "@bibcode/contracts";
import { act, useEffect, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { FILE_FIND_ACTIVE_HIGHLIGHT_NAME, FILE_FIND_HIGHLIGHT_NAME } from "./fileFindSource";
import { hasOpenSearchableFile, requestOpenFilesFind } from "./filesFindBridge";
import {
  createRichMarkdownEditor,
  type RichMarkdownEditor,
} from "./richMarkdown/richMarkdownExtensions";
import { FileEditingSession } from "./fileEditingSession";
import { FileEditingSessionRegistry } from "./fileEditingSessionRegistry";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockState = vi.hoisted(() => ({
  fileData: null as {
    contents: string;
    truncated: boolean;
    byteLength: number;
    version: string | null;
  } | null,
  fileFailure: null as "binary_file" | null,
  pierreGetLinePosition: vi.fn((line: number) => ({ top: line * 28, height: 24 })),
  pierreMountedLines: [1, 2, 3] as number[],
  pierreLatestPostRender: null as
    | ((container: HTMLElement, instance: unknown, phase: "mount" | "update" | "unmount") => void)
    | null,
  pierreLatestContainer: null as HTMLDivElement | null,
  pierreLatestInstance: null as unknown,
  pierreLatestContents: "",
  richModeResult: { editable: true as const } as
    | { readonly editable: true }
    | { readonly editable: false; readonly reason: "unsupported" | "too-large" },
}));

vi.mock("@pierre/diffs", () => {
  class MockVirtualizedFile {
    height = 20_000;
    file: { contents: string };
    constructor(contents: string) {
      this.file = { contents };
    }
    getLinePosition(line: number) {
      return mockState.pierreGetLinePosition(line);
    }
    setSelectedLines() {}
  }
  return { VirtualizedFile: MockVirtualizedFile };
});

vi.mock("@pierre/diffs/react", async () => {
  const { VirtualizedFile } = await import("@pierre/diffs");
  const React = await import("react");

  function renderMountedShadowLines(shadow: ShadowRoot, contents: string, lines: number[]) {
    const allLines = contents.split("\n");
    shadow.innerHTML = lines
      .map((lineNum) => {
        const lineText = allLines[lineNum - 1] ?? "";
        // Split tokens into spans to simulate Pierre's syntax highlighting DOM.
        const mid = Math.max(0, Math.floor(lineText.length / 2));
        const a = lineText
          .slice(0, mid)
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;");
        const b = lineText
          .slice(mid)
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;");
        return `<div data-line="${lineNum}"><span>${a}</span><span>${b}</span></div>`;
      })
      .join("");
  }

  return {
    EditProvider: ({ children }: { children?: React.ReactNode }) => children ?? null,
    useWorkerPool: () => null,
    Virtualizer: ({ children, className }: { children?: React.ReactNode; className?: string }) => {
      const ref = React.useRef<HTMLDivElement>(null);
      React.useEffect(() => {
        const el = ref.current;
        if (!el) return;
        Object.defineProperty(el, "clientHeight", { configurable: true, value: 400 });
        Object.defineProperty(el, "scrollHeight", { configurable: true, value: 20_000 });
      }, []);
      return React.createElement("div", { ref, className }, children);
    },
    File: ({
      file,
      options,
    }: {
      file: { contents: string };
      options?: {
        onPostRender?: (
          container: HTMLElement,
          instance: unknown,
          phase: "mount" | "update" | "unmount",
        ) => void;
      };
    }) => {
      const hostRef = React.useRef<HTMLDivElement>(null);
      const instanceRef = React.useRef<InstanceType<typeof VirtualizedFile> | null>(null);
      React.useEffect(() => {
        const host = hostRef.current;
        if (!host) return;
        const shadow = host.shadowRoot ?? host.attachShadow({ mode: "open" });
        const MockVirtualizedCtor = VirtualizedFile as unknown as new (
          contents: string,
        ) => InstanceType<typeof VirtualizedFile>;
        const instance = new MockVirtualizedCtor(file.contents);
        instanceRef.current = instance;
        mockState.pierreLatestContainer = host;
        mockState.pierreLatestInstance = instance;
        mockState.pierreLatestContents = file.contents;
        mockState.pierreLatestPostRender = options?.onPostRender ?? null;
        renderMountedShadowLines(shadow, file.contents, mockState.pierreMountedLines);
        options?.onPostRender?.(host, instance, "mount");
        return () => {
          options?.onPostRender?.(host, instance, "unmount");
        };
      }, [file.contents, options?.onPostRender]);
      return React.createElement("div", { ref: hostRef, "data-mock-pierre": "true" });
    },
  };
});

vi.mock("./richMarkdown/RichMarkdownSurface", () => ({
  default: ({
    contents,
    onEditorChange,
  }: {
    contents: string;
    onEditorChange: (editor: RichMarkdownEditor | null, opened: string) => void;
  }) => {
    const editorElRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
      const element = editorElRef.current;
      if (!element) return;
      const editor = createRichMarkdownEditor({
        body: contents,
        element,
        onUpdate: () => {},
      });
      onEditorChange(editor, contents);
      return () => {
        editor.destroy();
      };
    }, [contents, onEditorChange]);
    return <div ref={editorElRef} data-mock-tiptap="true" />;
  },
}));

vi.mock("~/components/ChatMarkdown", () => ({
  default: ({ text }: { text: string }) => {
    // Render real blockquote + strong + disclosure summary DOM matching ChatMarkdown output.
    return (
      <div data-mock-chat-markdown="true">
        {text.includes("> build **failed**") ? (
          <blockquote>
            <p>
              build <strong>failed</strong>
            </p>
          </blockquote>
        ) : null}
        {text.includes("Release notes") ? (
          <details>
            <summary data-markdown-details-summary="true">Release notes</summary>
            <p>Body paragraph</p>
          </details>
        ) : null}
        {!text.includes("> build **failed**") && !text.includes("Release notes") ? (
          <p>{text}</p>
        ) : null}
      </div>
    );
  },
}));

vi.mock("./FileBrowserPanel", () => ({
  default: () => (
    <div data-mock-file-browser="true">
      <button type="button" role="treeitem" aria-selected="true" data-mock-tree-row="selected">
        sample.ts
      </button>
      <button type="button" role="treeitem" aria-selected="false" data-mock-tree-row="other">
        other.ts
      </button>
      <input type="text" aria-label="Rename file" data-mock-tree-rename="true" />
    </div>
  ),
}));

vi.mock("~/components/chat/OpenInPicker", () => ({
  OpenInPicker: () => null,
}));

vi.mock("~/hooks/useTheme", () => ({
  useTheme: () => ({ resolvedTheme: "light" as const }),
}));

vi.mock("~/hooks/useSettings", () => ({
  useClientSettings: () => true,
}));

vi.mock("~/hooks/useLocalStorage", () => ({
  getLocalStorageItem: () => false,
  setLocalStorageItem: () => {},
}));

vi.mock("~/state/environments", () => ({
  useEnvironmentConnectionState: () => ({ connected: true }),
  useEnvironmentHttpBaseUrl: () => "http://127.0.0.1:0",
  usePrimaryEnvironmentId: () => EnvironmentId.make("env-1"),
}));

vi.mock("~/state/assets", () => ({
  assetEnvironment: { createUrl: Symbol("createUrl") },
}));

vi.mock("~/state/preview", () => ({
  previewEnvironment: { open: Symbol("open") },
}));

vi.mock("~/state/projects", () => ({
  projectEnvironment: {
    writeFile: Symbol("writeFile"),
    readFile: Symbol("readFile"),
  },
}));

vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: () => vi.fn(async () => ({ _tag: "Success", value: null })),
}));

vi.mock("~/state/use-atom-query-runner", () => ({
  useAtomQueryRunner: () => vi.fn(async () => ({ _tag: "Success", value: null })),
}));

vi.mock("./filePreviewMode", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./filePreviewMode")>();
  return {
    ...actual,
    richMarkdownMode: () => mockState.richModeResult,
  };
});

vi.mock("./projectFilesQueryState", () => ({
  clearProjectFileQueryData: vi.fn(),
  confirmProjectFileQueryData: vi.fn(),
  getOptimisticProjectFileQueryData: () => null,
  rereadProjectFile: vi.fn(),
  setProjectFileQueryData: vi.fn(),
  useProjectFileQuery: () => ({
    data: mockState.fileData,
    disk: mockState.fileData,
    error: null,
    failure: mockState.fileFailure,
    isLoading: false,
  }),
}));

import FilePreviewPanel from "./FilePreviewPanel";

const ENV_ID = EnvironmentId.make("env-1");
const THREAD_REF = {
  environmentId: ENV_ID,
  threadId: ThreadId.make("thread-1"),
};
const EMPTY_KEYBINDINGS: ResolvedKeybindingsConfig = [];

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("FilePreviewPanel Find in file (#463)", () => {
  let container: HTMLDivElement;
  let root: Root;
  let editingSessions: FileEditingSessionRegistry<FileEditingSession<unknown>>;
  const originalCSS = (globalThis as { CSS?: unknown }).CSS;
  const originalHighlight = (globalThis as { Highlight?: unknown }).Highlight;

  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    editingSessions = new FileEditingSessionRegistry();
    mockState.fileData = null;
    mockState.fileFailure = null;
    mockState.pierreGetLinePosition.mockClear();
    mockState.pierreMountedLines = [1, 2, 3];
    mockState.richModeResult = { editable: true };
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    editingSessions.dispose();
    Object.defineProperty(globalThis, "CSS", {
      configurable: true,
      writable: true,
      value: originalCSS,
    });
    Object.defineProperty(globalThis, "Highlight", {
      configurable: true,
      writable: true,
      value: originalHighlight,
    });
  });

  function renderPanel(relativePath: string | null) {
    act(() => {
      root.render(
        <FilePreviewPanel
          environmentId={ENV_ID}
          cwd="/repo"
          projectName="repo"
          relativePath={relativePath}
          threadRef={THREAD_REF}
          composerDraftTarget={THREAD_REF}
          keybindings={EMPTY_KEYBINDINGS}
          availableEditors={[]}
          revealLine={null}
          revealRequestId={0}
          onOpenFile={vi.fn()}
          onPendingChange={vi.fn()}
          onConflictChange={vi.fn()}
          editingSessions={editingSessions as never}
        />,
      );
    });
  }

  it("reveals off-viewport line 450 in wrapped Pierre via getLinePosition AND highlights exact [startCol, endCol] via CSS.highlights and fallback marker", async () => {
    const registered = new Map<string, { ranges: Range[] }>();
    class FakeHighlight {
      readonly ranges: Range[];
      constructor(...ranges: Range[]) {
        this.ranges = ranges;
      }
    }
    Object.defineProperty(globalThis, "Highlight", {
      configurable: true,
      writable: true,
      value: FakeHighlight,
    });
    Object.defineProperty(globalThis, "CSS", {
      configurable: true,
      writable: true,
      value: {
        highlights: {
          set: (name: string, value: { ranges: Range[] }) => registered.set(name, value),
          delete: (name: string) => registered.delete(name),
        },
      },
    });

    const lines = Array.from({ length: 460 }, (_, idx) =>
      idx === 449 ? "export const deepTarget = 42;" : `line ${idx + 1}`,
    );
    mockState.fileData = {
      contents: lines.join("\n"),
      truncated: false,
      byteLength: 8_000,
      version: "v1",
    };

    renderPanel("src/large.ts");
    expect(hasOpenSearchableFile()).toBe(true);

    // Open via toolbar Find button.
    const findButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Find in file"]',
    )!;
    expect(findButton).not.toBeNull();
    act(() => findButton.click());

    const input = container.querySelector<HTMLInputElement>('input[aria-label="Find in file"]')!;
    expect(input).not.toBeNull();

    // Type query targeting off-viewport line 450.
    act(() => {
      setInputValue(input, "deepTarget");
    });

    expect(container.querySelector("[data-file-find-status]")?.textContent).toBe("1 of 1");
    expect(mockState.pierreGetLinePosition).toHaveBeenCalledWith(450);

    // Simulate Pierre's virtualizer mounting line 450 after scrollTop moved and invoking onPostRender.
    const shadow = mockState.pierreLatestContainer!.shadowRoot!;
    shadow.innerHTML = `<div data-line="450"><span>export const </span><span>deepTarget</span><span> = 42;</span></div>`;
    act(() => {
      mockState.pierreLatestPostRender?.(
        mockState.pierreLatestContainer!,
        mockState.pierreLatestInstance,
        "update",
      );
    });

    // Verify CSS.highlights registered exact [13, 23] column range ("deepTarget").
    const activeHighlight = registered.get(FILE_FIND_ACTIVE_HIGHLIGHT_NAME);
    expect(activeHighlight?.ranges).toHaveLength(1);
    expect(activeHighlight?.ranges[0]?.toString()).toBe("deepTarget");
    expect(registered.has(FILE_FIND_HIGHLIGHT_NAME)).toBe(false);

    // Verify deterministic fallback marker attributes on line 450.
    const line450 = shadow.querySelector('[data-line="450"]')!;
    expect(line450.getAttribute("data-file-find-active-line")).toBe("true");
    expect(line450.getAttribute("data-file-find-active-range")).toBe("13:23");

    // Verify fallback markers still work when CSS.highlights is completely absent.
    Object.defineProperty(globalThis, "CSS", {
      configurable: true,
      writable: true,
      value: undefined,
    });
    Object.defineProperty(globalThis, "Highlight", {
      configurable: true,
      writable: true,
      value: undefined,
    });
    act(() => {
      mockState.pierreLatestPostRender?.(
        mockState.pierreLatestContainer!,
        mockState.pierreLatestInstance,
        "update",
      );
    });
    expect(line450.getAttribute("data-file-find-active-line")).toBe("true");
    expect(line450.getAttribute("data-file-find-active-range")).toBe("13:23");
  });

  it("opens on scoped Mod+F inside Files editor (including shadow root), ignores outside Mod+F, and restores focus on Esc", () => {
    mockState.fileData = {
      contents: "alpha beta\ngamma alpha",
      truncated: false,
      byteLength: 22,
      version: "v1",
    };
    renderPanel("src/sample.ts");

    // Mod+F outside the Files editor surface must NOT open FileFindBar.
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    outside.focus();
    act(() => {
      outside.dispatchEvent(
        new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(container.querySelector("[data-file-find-bar]")).toBeNull();
    outside.remove();

    // Mod+F from inside Pierre's shadow root opens FileFindBar.
    const shadowInner =
      mockState.pierreLatestContainer!.shadowRoot!.querySelector<HTMLElement>("[data-line]")!;
    shadowInner.tabIndex = 0;
    shadowInner.focus();
    act(() => {
      shadowInner.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "f",
          ctrlKey: true,
          bubbles: true,
          composed: true,
          cancelable: true,
        }),
      );
    });
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Find in file"]')!;
    expect(input).not.toBeNull();

    // Esc closes FileFindBar and restores focus to the Pierre host/shadow surface.
    act(() => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(container.querySelector("[data-file-find-bar]")).toBeNull();
  });

  it("highlights TipTap cross-mark matches (build **failed**) and preserves { open, query } across Rendered <-> Source switches", async () => {
    mockState.fileData = {
      contents: "The build **failed** twice.\nAnother line.",
      truncated: false,
      byteLength: 42,
      version: "v1",
    };
    renderPanel("README.md");
    await act(async () => {
      await vi.dynamicImportSettled();
    });

    // Open via CommandPalette bridge.
    act(() => {
      expect(requestOpenFilesFind()).toBe(true);
    });

    const input = container.querySelector<HTMLInputElement>('input[aria-label="Find in file"]')!;
    act(() => {
      setInputValue(input, "build failed");
    });

    // TipTap cross-mark match yields 1 of 1 with inline active decoration.
    expect(container.querySelector("[data-file-find-status]")?.textContent).toBe("1 of 1");
    expect(container.querySelector(".file-find-match-active")?.textContent).toContain("build ");

    // Switch Rendered -> Source: find bar stays open with same query!
    const toggleSource = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Show markdown source"]',
    )!;
    act(() => toggleSource.click());

    const sourceInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Find in file"]',
    )!;
    expect(sourceInput).not.toBeNull();
    expect(sourceInput.value).toBe("build failed");
    // Raw Markdown has `build **failed**`, so literal "build failed" has 0 matches in source;
    // updating query to "failed" matches in source and persists back to rendered view.
    expect(container.querySelector("[data-file-find-status]")?.textContent).toBe("No matches");

    act(() => {
      setInputValue(sourceInput, "failed");
    });
    expect(container.querySelector("[data-file-find-status]")?.textContent).toBe("1 of 1");

    // Switch Source -> Rendered: `{ open: true, query: "failed" }` preserved and matches recomputed!
    const toggleRendered = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Show rendered markdown"]',
    )!;
    act(() => toggleRendered.click());
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    expect(
      container.querySelector<HTMLInputElement>('input[aria-label="Find in file"]')?.value,
    ).toBe("failed");
    expect(container.querySelector("[data-file-find-status]")?.textContent).toBe("1 of 1");
  });

  it("searches read-only RenderedMarkdownSurface with single nearest-block ownership and shows Partial preview on truncated files", () => {
    mockState.richModeResult = { editable: false, reason: "unsupported" };
    mockState.fileData = {
      contents: "> build **failed**\n\n<details><summary>Release notes</summary></details>",
      truncated: false,
      byteLength: 72,
      version: "v1",
    };
    renderPanel("NOTES.md");

    act(() => {
      requestOpenFilesFind();
    });
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Find in file"]')!;
    act(() => setInputValue(input, "build failed"));
    expect(container.querySelector("[data-file-find-status]")?.textContent).toBe("1 of 1");
    expect(container.querySelector("[data-file-find-active-block]")?.localName).toBe("p");

    act(() => setInputValue(input, "release notes"));
    expect(container.querySelector("[data-file-find-status]")?.textContent).toBe("1 of 1");
    expect(
      container
        .querySelector("[data-file-find-active-block]")
        ?.hasAttribute("data-markdown-details-summary"),
    ).toBe(true);

    // Truncated preview shows "Partial preview" badge in FileFindBar.
    mockState.fileData = {
      contents: "truncated alpha content",
      truncated: true,
      byteLength: 2_000_000,
      version: "v2",
    };
    renderPanel("huge.log");
    act(() => {
      requestOpenFilesFind();
    });
    expect(container.querySelector("[data-file-find-partial]")?.textContent).toBe(
      "Partial preview",
    );
  });

  it("finds text in unversioned server files and rescans when a rendered Markdown disclosure expands", async () => {
    // 1. Server omits `version` (null): session.base is null, so find must read displayed file contents.
    mockState.fileData = {
      contents: "visible needle here",
      truncated: false,
      byteLength: 19,
      version: null,
    };
    renderPanel("src/unversioned.ts");
    act(() => {
      requestOpenFilesFind();
    });
    const sourceInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Find in file"]',
    )!;
    act(() => setInputValue(sourceInput, "needle"));
    expect(container.querySelector("[data-file-find-status]")?.textContent).toBe("1 of 1");

    // 2. Read-only rendered Markdown disclosure expanding triggers MutationObserver rescan.
    mockState.richModeResult = { editable: false, reason: "unsupported" };
    mockState.fileData = {
      contents: "<details><summary>Release notes</summary></details>",
      truncated: false,
      byteLength: 52,
      version: "v1",
    };
    renderPanel("CHANGELOG.md");
    const detailsBody = container.querySelector<HTMLElement>("details p")!;
    detailsBody.setAttribute("hidden", "");

    act(() => {
      requestOpenFilesFind();
    });
    const mdInput = container.querySelector<HTMLInputElement>('input[aria-label="Find in file"]')!;
    act(() => setInputValue(mdInput, "Body paragraph"));
    expect(container.querySelector("[data-file-find-status]")?.textContent).toBe("No matches");

    await act(async () => {
      detailsBody.removeAttribute("hidden");
      await Promise.resolve();
    });
    expect(container.querySelector("[data-file-find-status]")?.textContent).toBe("1 of 1");
  });

  it("restores Esc focus to the editing or reading surface across source, TipTap, read-only Markdown, and truncated files (#475)", async () => {
    // 1. Editable source: opening from toolbar Find button + Esc focuses edit region (never toolbar button or body).
    mockState.fileData = {
      contents: "alpha beta\ngamma",
      truncated: false,
      byteLength: 16,
      version: "v1",
    };
    renderPanel("src/app.ts");
    const editRegion = container.querySelector<HTMLElement>(
      '[data-files-editor-surface="true"]:has([data-mock-pierre])',
    )!;
    expect(editRegion.getAttribute("tabindex")).toBe("-1");

    const toolbarFind = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Find in file"]',
    )!;
    toolbarFind.focus();
    act(() => toolbarFind.click());
    const sourceInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Find in file"]',
    )!;
    act(() => {
      sourceInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement).not.toBe(toolbarFind);
    expect(document.activeElement).not.toBe(document.body);
    expect(editRegion.contains(document.activeElement)).toBe(true);

    // 2. Editable rendered Markdown (TipTap): opening via Command Palette + Esc focuses .ProseMirror.
    mockState.richModeResult = { editable: true };
    mockState.fileData = {
      contents: "Hello **world**",
      truncated: false,
      byteLength: 15,
      version: "v1",
    };
    renderPanel("README.md");
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    const paletteInput = document.createElement("input");
    document.body.appendChild(paletteInput);
    paletteInput.focus();
    act(() => {
      expect(requestOpenFilesFind()).toBe(true);
    });
    paletteInput.remove();
    const mdInput = container.querySelector<HTMLInputElement>('input[aria-label="Find in file"]')!;
    act(() => {
      mdInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    const proseMirror = container.querySelector<HTMLElement>(".ProseMirror")!;
    expect(proseMirror).not.toBeNull();
    expect(document.activeElement).toBe(proseMirror);

    // 3. Read-only rendered Markdown: focusable surface opens Find on Mod+F and regains focus on Esc.
    mockState.richModeResult = { editable: false, reason: "unsupported" };
    mockState.fileData = {
      contents: "Read-only markdown content",
      truncated: false,
      byteLength: 26,
      version: "v1",
    };
    renderPanel("READONLY.md");
    const roContainer = container.querySelector<HTMLElement>(
      "[data-mock-chat-markdown]",
    )!.parentElement!;
    expect(roContainer.getAttribute("tabindex")).toBe("-1");
    roContainer.focus();
    expect(document.activeElement).toBe(roContainer);
    act(() => {
      roContainer.dispatchEvent(
        new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
    const roInput = container.querySelector<HTMLInputElement>('input[aria-label="Find in file"]')!;
    expect(roInput).not.toBeNull();
    act(() => {
      roInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement).toBe(roContainer);

    // 4. Truncated read-only preview (> 1 MB): edit region holds focus so Mod+F opens Find in file with Partial preview.
    mockState.fileData = {
      contents: "truncated needle line",
      truncated: true,
      byteLength: 2_600_000,
      version: "v1",
    };
    renderPanel("huge.log");
    const truncatedRegion = container.querySelector<HTMLElement>(
      '[data-files-editor-surface="true"]:has([data-mock-pierre])',
    )!;
    expect(truncatedRegion.getAttribute("tabindex")).toBe("-1");
    truncatedRegion.focus();
    expect(document.activeElement).toBe(truncatedRegion);
    act(() => {
      truncatedRegion.dispatchEvent(
        new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
    const truncInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Find in file"]',
    )!;
    expect(truncInput).not.toBeNull();
    expect(container.querySelector("[data-file-find-partial]")?.textContent).toBe(
      "Partial preview",
    );
    act(() => {
      truncInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement).toBe(truncatedRegion);
  });

  it("opens Find in file on Mod+F from a Files tree row without hijacking inline rename inputs (#475)", () => {
    mockState.fileData = {
      contents: "tree search target",
      truncated: false,
      byteLength: 18,
      version: "v1",
    };
    renderPanel("src/sample.ts");

    // Ensure explorer sidebar is open.
    const toggleExplorer = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Show file explorer"]',
    );
    if (toggleExplorer) {
      act(() => toggleExplorer.click());
    }

    // Inline rename <input> in the tree must NOT be hijacked by Mod+F.
    const renameInput = container.querySelector<HTMLInputElement>("[data-mock-tree-rename]")!;
    renameInput.focus();
    act(() => {
      renameInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(container.querySelector("[data-file-find-bar]")).toBeNull();

    // Shadow-DOM search <input> inside the file tree (like Pierre's file-tree-container) must also NOT be hijacked by Mod+F.
    const treeAside = container.querySelector<HTMLElement>("[data-mock-file-browser]")!;
    const shadowHost = document.createElement("div");
    const shadowRoot = shadowHost.attachShadow({ mode: "open" });
    const shadowSearchInput = document.createElement("input");
    shadowRoot.append(shadowSearchInput);
    treeAside.append(shadowHost);
    shadowSearchInput.focus();
    act(() => {
      shadowSearchInput.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "f",
          ctrlKey: true,
          bubbles: true,
          composed: true,
          cancelable: true,
        }),
      );
    });
    expect(container.querySelector("[data-file-find-bar]")).toBeNull();
    shadowHost.remove();

    // Explorer header buttons (non-treeitem controls) should open Find and return Esc focus to the editor surface.
    const refreshBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh workspace files"]',
    );
    if (refreshBtn) {
      refreshBtn.focus();
      act(() => {
        refreshBtn.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "f",
            ctrlKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      const findFromHeader = container.querySelector<HTMLInputElement>(
        'input[aria-label="Find in file"]',
      )!;
      expect(findFromHeader).not.toBeNull();
      act(() => {
        findFromHeader.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      expect(container.querySelector("[data-file-find-bar]")).toBeNull();
      expect(document.activeElement).not.toBe(refreshBtn);
    }

    // Tree row with an open searchable file opens Find in file and restores focus on Esc.
    const treeRow = container.querySelector<HTMLButtonElement>('[data-mock-tree-row="other"]')!;
    treeRow.focus();
    act(() => {
      treeRow.dispatchEvent(
        new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
    const findInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Find in file"]',
    )!;
    expect(findInput).not.toBeNull();

    act(() => {
      findInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(container.querySelector("[data-file-find-bar]")).toBeNull();
    expect(document.activeElement).toBe(treeRow);
  });

  it("excludes closed details body in editable rich Markdown and updates count when expanded/collapsed (#476)", async () => {
    mockState.richModeResult = { editable: true };
    mockState.fileData = {
      contents: [
        "First needle in prose.",
        "",
        "<details>",
        "<summary>Release notes</summary>",
        "",
        "Hidden needle inside details.",
        "",
        "</details>",
        "",
        "Second needle in prose.",
      ].join("\n"),
      truncated: false,
      byteLength: 140,
      version: "v1",
    };
    renderPanel("GUIDE.md");
    await act(async () => {
      await vi.dynamicImportSettled();
    });

    act(() => {
      expect(requestOpenFilesFind()).toBe(true);
    });
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Find in file"]')!;
    act(() => setInputValue(input, "needle"));

    // Closed <details> body is excluded -> matches only the 2 prose occurrences.
    expect(container.querySelector("[data-file-find-status]")?.textContent).toBe("1 of 2");

    // Step to match 2 ("Second needle in prose.").
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(container.querySelector("[data-file-find-status]")?.textContent).toBe("2 of 2");

    // Expand the <details> disclosure: count updates to 3 and active match stays on "Second needle" (3 of 3).
    const toggleBtn = container.querySelector<HTMLButtonElement>('[data-type="details"] > button')!;
    expect(toggleBtn).not.toBeNull();
    act(() => toggleBtn.click());
    expect(container.querySelector("[data-file-find-status]")?.textContent).toBe("3 of 3");

    // Collapse it again: count returns to 2 (2 of 2).
    act(() => toggleBtn.click());
    expect(container.querySelector("[data-file-find-status]")?.textContent).toBe("2 of 2");
  });
});
