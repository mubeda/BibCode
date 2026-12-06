// @effect-diagnostics nodeBuiltinImport:off - Guard test scans web source files for direct clipboard calls.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  ClipboardApiUnavailableError,
  ClipboardWriteError,
  writeTextToClipboard,
} from "./useCopyToClipboard";

describe("writeTextToClipboard", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reports unavailable clipboard support with structural context", async () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", {});

    const error = await writeTextToClipboard("plan contents", "plan").then(
      () => undefined,
      (cause: unknown) => cause,
    );

    expect(error).toBeInstanceOf(ClipboardApiUnavailableError);
    expect(error).toMatchObject({
      target: "plan",
    });
    expect((error as Error).message).not.toContain("plan contents");
  });

  it("preserves the exact clipboard failure without exposing copied contents", async () => {
    const cause = new Error("browser clipboard failure");
    const writeText = vi.fn().mockRejectedValue(cause);
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    const error = await writeTextToClipboard("secret clipboard contents", "error-message").then(
      () => undefined,
      (failure: unknown) => failure,
    );

    expect(writeText).toHaveBeenCalledWith("secret clipboard contents");
    expect(error).toBeInstanceOf(ClipboardWriteError);
    expect(error).toMatchObject({
      target: "error-message",
      cause,
    });
    expect((error as Error).message).not.toContain("secret clipboard contents");
  });

  it("keeps empty values as a no-op when clipboard support is available", async () => {
    const writeText = vi.fn();
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    await expect(writeTextToClipboard("", "plan")).resolves.toBe(false);
    expect(writeText).not.toHaveBeenCalled();
  });

  it("prefers window.desktopBridge.writeClipboardText over navigator.clipboard (#470)", async () => {
    const nativeWrite = vi.fn().mockResolvedValue(undefined);
    const browserWrite = vi.fn().mockRejectedValue(new Error("WebKit NotAllowedError"));
    vi.stubGlobal("window", { desktopBridge: { writeClipboardText: nativeWrite } });
    vi.stubGlobal("navigator", { clipboard: { writeText: browserWrite } });

    await expect(writeTextToClipboard("src/app.ts", "path")).resolves.toBe(true);
    expect(nativeWrite).toHaveBeenCalledWith("src/app.ts");
    expect(browserWrite).not.toHaveBeenCalled();
  });

  it("works via desktopBridge.writeClipboardText even when navigator.clipboard is unavailable (#470)", async () => {
    const nativeWrite = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("window", { desktopBridge: { writeClipboardText: nativeWrite } });
    vi.stubGlobal("navigator", {});

    await expect(writeTextToClipboard("copied text", "selection")).resolves.toBe(true);
    expect(nativeWrite).toHaveBeenCalledWith("copied text");
  });

  it("routes every production clipboard text write through useCopyToClipboard.ts (#470)", () => {
    const webSrc = NodePath.resolve(import.meta.dirname, "..");
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
        const full = NodePath.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!/\.(ts|tsx)$/.test(entry.name) || /\.test\.(ts|tsx)$/.test(entry.name)) {
          continue;
        }
        const rel = NodePath.relative(webSrc, full).replaceAll("\\", "/");
        if (rel === "hooks/useCopyToClipboard.ts") {
          continue;
        }
        const source = NodeFS.readFileSync(full, "utf8");
        if (/\bclipboard\??\.[\s\n]*writeText\b/.test(source)) {
          offenders.push(rel);
        }
      }
    };
    walk(webSrc);
    expect(offenders).toEqual([]);
  });
});
