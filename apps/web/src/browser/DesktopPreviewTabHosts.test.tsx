import { EnvironmentId, ThreadId } from "@bibcode/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const h = vi.hoisted(() => ({
  effects: [] as Array<() => void | (() => void)>,
  finishResolve: (_value: unknown) => undefined as void,
  resolveCalls: [] as unknown[],
  navigateCalls: [] as string[],
  releasedTabs: [] as string[],
  retainedTabs: [] as string[],
  reports: [] as unknown[],
  localFailures: [] as unknown[],
  readyRejection: null as unknown,
  navigateRejection: null as unknown,
  previewState: { sessions: {}, desktopByTabId: {} } as Record<string, unknown>,
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useEffect: (effect: () => void | (() => void)) => {
      h.effects.push(effect);
    },
  };
});
vi.mock("~/components/preview/usePreviewBridge", () => ({ usePreviewBridge: () => undefined }));
vi.mock("~/previewStateStore", () => ({
  readThreadPreviewState: () => h.previewState,
  setPreviewLocalFailure: (...args: unknown[]) => h.localFailures.push(args),
}));
vi.mock("~/state/preview", () => ({
  previewEnvironment: { gatewayOpen: { label: "gatewayOpen" }, reportStatus: { label: "report" } },
}));
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (command: { label: string }) => (input: unknown) => {
    if (command.label === "report") h.reports.push(input);
    return Promise.resolve(undefined);
  },
}));
vi.mock("./desktopTabLifetime", () => ({
  acquireDesktopTab: () => ({
    ready: h.readyRejection !== null ? Promise.reject(h.readyRejection) : Promise.resolve(),
    navigate: async (url: string, shouldNavigate: () => boolean) => {
      if (h.navigateRejection !== null) throw h.navigateRejection;
      if (h.readyRejection !== null) throw h.readyRejection;
      if (shouldNavigate()) h.navigateCalls.push(url);
    },
    release: () => undefined,
  }),
}));
vi.mock("./previewGateway", () => ({
  resolveForNavigation: (input: unknown) => {
    h.resolveCalls.push(input);
    return new Promise((resolve) => (h.finishResolve = resolve));
  },
  releasePreviewTabAfterGrace: (_environmentId: unknown, tabId: string) =>
    h.releasedTabs.push(tabId),
  retainPreviewTab: (tabId: string) => h.retainedTabs.push(tabId),
}));

import { NativePreviewTabHost } from "./DesktopPreviewTabHosts";

const threadRef = {
  environmentId: EnvironmentId.make("environment-1"),
  threadId: ThreadId.make("thread-1"),
};
const initialUrl = "http://localhost:5173/";
const gatewayUrl = "http://127.0.0.1:50000/__bibcode/bootstrap?cap=C&to=%2F";

function mount(url: string | null = initialUrl): () => void {
  renderToStaticMarkup(
    <NativePreviewTabHost threadRef={threadRef} tabId="tab-1" initialUrl={url} />,
  );
  const cleanup = h.effects.at(-1)!();
  return typeof cleanup === "function" ? cleanup : () => undefined;
}

const flush = async () => {
  for (let i = 0; i < 4; i += 1) await Promise.resolve();
};

beforeEach(() => {
  h.effects.length = 0;
  h.resolveCalls.length = 0;
  h.navigateCalls.length = 0;
  h.releasedTabs.length = 0;
  h.retainedTabs.length = 0;
  h.reports.length = 0;
  h.localFailures.length = 0;
  h.readyRejection = null;
  h.navigateRejection = null;
  h.previewState = {
    sessions: { "tab-1": { navStatus: { _tag: "Success", url: initialUrl, title: "" } } },
    desktopByTabId: {},
  };
});

describe("NativePreviewTabHost", () => {
  it("resolves the canonical initial URL for this client before navigating", async () => {
    mount();
    expect(h.resolveCalls).toMatchObject([{ canonicalUrl: initialUrl, tabId: "tab-1" }]);
    h.finishResolve({ kind: "ok", url: gatewayUrl });
    await flush();
    expect(h.navigateCalls).toEqual([gatewayUrl]);
  });

  it("does not drag the tab back when it moved on while resolving", async () => {
    mount();
    h.previewState = {
      sessions: {
        "tab-1": { navStatus: { _tag: "Loading", url: "http://localhost:3000/", title: "" } },
      },
      desktopByTabId: {},
    };
    h.finishResolve({ kind: "ok", url: gatewayUrl });
    await flush();
    expect(h.navigateCalls).toEqual([]);
  });

  it("fails a refused initial URL with its reason and releases forwards after a grace period", async () => {
    const cleanup = mount();
    expect(h.retainedTabs).toEqual(["tab-1"]);
    h.finishResolve({
      kind: "unreachable",
      message: "Nothing is listening.",
      refusedByServer: true,
    });
    await flush();
    expect(h.navigateCalls).toEqual([]);
    expect(h.reports).toEqual([
      {
        environmentId: threadRef.environmentId,
        input: {
          threadId: threadRef.threadId,
          tabId: "tab-1",
          canGoBack: false,
          canGoForward: false,
          navStatus: {
            _tag: "LoadFailed",
            url: initialUrl,
            title: "",
            code: 0,
            description: "Nothing is listening.",
          },
        },
      },
    ]);
    // The server's reason replaces any earlier failure of this client's own reach.
    expect(h.localFailures).toEqual([[threadRef, "tab-1", null]]);
    cleanup();
    expect(h.releasedTabs).toEqual(["tab-1"]);
  });

  it("drops a late failure once the tab loaded meanwhile, even the same URL", async () => {
    mount();
    // A Reload resolved and loaded the initial URL while the first resolution was pending.
    h.previewState = { ...h.previewState, desktopByTabId: { "tab-1": { url: initialUrl } } };
    h.finishResolve({ kind: "unreachable", message: "Build box isn't connected." });
    await flush();
    expect(h.localFailures).toEqual([]);
    expect(h.reports).toEqual([]);
  });

  it("still fails the tab when its remounted native view only reset to Idle", async () => {
    h.previewState = {
      ...h.previewState,
      desktopByTabId: { "tab-1": { url: "http://localhost:5173/old" } },
    };
    mount();
    h.previewState = { ...h.previewState, desktopByTabId: { "tab-1": { url: null } } };
    h.finishResolve({ kind: "unreachable", message: "Build box isn't connected." });
    await flush();
    expect(h.localFailures).toEqual([
      [threadRef, "tab-1", { url: initialUrl, code: 0, description: "Build box isn't connected." }],
    ]);
  });

  it("fails the tab on this client only when the failure is on this client's side", async () => {
    mount();
    h.finishResolve({ kind: "unreachable", message: "Build box isn't connected." });
    await flush();
    expect(h.reports).toEqual([]);
    expect(h.localFailures).toEqual([
      [threadRef, "tab-1", { url: initialUrl, code: 0, description: "Build box isn't connected." }],
    ]);
  });

  it("surfaces a rejected desktop_preview_create_tab as a failed state and logs a warning (#485)", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    h.readyRejection = new Error("failed to resolve preview profile directory: unknown path");
    mount();
    h.finishResolve({ kind: "ok", url: initialUrl });
    await flush();

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(h.localFailures).toEqual([
      [
        threadRef,
        "tab-1",
        {
          url: initialUrl,
          code: 0,
          description: "failed to resolve preview profile directory: unknown path",
        },
      ],
    ]);
    warnSpy.mockRestore();
  });

  it("surfaces a rejected desktop_preview_create_tab even when initialUrl is null (#485)", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    h.readyRejection = "failed to resolve preview profile directory: unknown path";
    mount(null);
    await flush();

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(h.localFailures).toEqual([
      [
        threadRef,
        "tab-1",
        {
          url: "",
          code: 0,
          description: "failed to resolve preview profile directory: unknown path",
        },
      ],
    ]);
    warnSpy.mockRestore();
  });
});
