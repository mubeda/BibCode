// @effect-diagnostics nodeBuiltinImport:off - Tests exercise Node filesystem/temp isolation for the Windows smoke script.
// @effect-diagnostics globalDate:off - Tests mock CDP waitFor timestamps.
// @effect-diagnostics globalTimers:off - Tests schedule bounded async signal and DOM transitions.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeNet from "node:net";
import * as NodeVM from "node:vm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  CdpPreDispatchError,
  SmokeInterruptedError,
  WindowsReleaseSmokeError,
  acquireSmokeAccountLock,
  assertNoRunningDesktopInstance,
  assertSafeIsolatedSmokePaths,
  connectBoundedCdpPage,
  discoverOwnedWebView2CdpTarget,
  killWindowsProcessTree,
  launchIsolatedShippedDesktop,
  normalizeWindowsEnv,
  parseWindowsReleaseSmokeArgs,
  queryWindowsEvent1000Crashes,
  requestCleanDesktopShutdown,
  reserveFreeLoopbackPort,
  resolveWindowsSideWslBinaryCandidates,
  resolveWindowsSmokeLockPath,
  runWhoamiGroupsDefault,
  runWindowsPowerShell,
  runWindowsReg,
  runWindowsReleaseSmoke,
  runWindowsReleaseSmokeCli,
  runWindowsReleaseSmokeMain,
  runWindowsReleaseSmokeScenarios,
  runWslDefault,
  sendWindowsWmClose,
  snapshotAndRestoreDeepLinkHandler,
  validateWindowsSmokePaths,
  verifyExecutableSha256,
  verifyLiveWslPrerequisites,
  type BoundedCdpDriver,
  type CommandExecResult,
  type SmokePathFs,
  type SpawnSyncRunner,
} from "./smoke-windows-release.ts";

const VALID_EXE = String.raw`C:\ci-build\target\release\bibcode-desktop.exe`;
const HOST_PATH_STYLE = NodePath.sep === "\\" ? "win32" : "posix";

function makeInMemorySmokeFs(
  options: {
    readonly existingPaths?: ReadonlySet<string>;
    readonly realpaths?: ReadonlyMap<string, string>;
  } = {},
): SmokePathFs {
  const createdDirs: string[] = [];
  const existing = options.existingPaths ?? new Set<string>();
  const realpaths = options.realpaths ?? new Map<string, string>();
  return {
    existsSync: (target) => existing.has(target) || createdDirs.includes(target),
    mkdirSync: (target) => {
      createdDirs.push(target);
    },
    rmSync: () => undefined,
    realpathSync: (target) => realpaths.get(target) ?? target,
  };
}

interface FakeDomNodeInit {
  tag?: string;
  text?: string;
  className?: string;
  attrs?: Record<string, string>;
  disabled?: boolean;
  value?: string;
  children?: FakeDomNode[];
  onClick?: ((self: FakeDomNode) => void) | undefined;
}

class FakeDomNode {
  tagName: string;
  ownText: string;
  className: string;
  attrs: Record<string, string>;
  disabled: boolean;
  _value: string;
  children: FakeDomNode[] = [];
  parentElement: FakeDomNode | null = null;
  onClick: ((self: FakeDomNode) => void) | undefined;
  private readonly onMutate: () => void;

  constructor(init: FakeDomNodeInit, onMutate: () => void) {
    this.tagName = (init.tag ?? "div").toUpperCase();
    this.ownText = init.text ?? "";
    this.className = init.className ?? "";
    this.attrs = { ...init.attrs };
    this.disabled = init.disabled ?? false;
    this._value = init.value ?? "";
    this.onClick = init.onClick;
    this.onMutate = onMutate;
    for (const child of init.children ?? []) {
      this.appendChild(child);
    }
  }

  get value(): string {
    return this._value;
  }

  set value(next: string) {
    this._value = next;
  }

  get options(): FakeDomNode[] {
    return this.children.filter((c) => c.tagName === "OPTION");
  }

  get textContent(): string {
    if (this.children.length === 0) return this.ownText;
    return [this.ownText, ...this.children.map((c) => c.textContent)].filter(Boolean).join(" ");
  }

  set textContent(next: string) {
    this.ownText = next;
    for (const prev of this.children) {
      prev.parentElement = null;
    }
    this.children = [];
    this.onMutate();
  }

  get innerText(): string {
    return this.textContent;
  }

  get hidden(): boolean {
    return Object.hasOwn(this.attrs, "hidden");
  }

  set hidden(next: boolean) {
    if (next) {
      this.attrs.hidden = "";
    } else {
      delete this.attrs.hidden;
    }
    this.onMutate();
  }

  get inert(): boolean {
    return Object.hasOwn(this.attrs, "inert");
  }

  set inert(next: boolean) {
    if (next) {
      this.attrs.inert = "";
    } else {
      delete this.attrs.inert;
    }
    this.onMutate();
  }

  appendChild(child: FakeDomNode): void {
    child.parentElement = this;
    this.children.push(child);
    this.onMutate();
  }

  replaceChildren(...next: FakeDomNode[]): void {
    for (const prev of this.children) {
      prev.parentElement = null;
    }
    this.children = [];
    for (const child of next) {
      child.parentElement = this;
      this.children.push(child);
    }
    this.onMutate();
  }

  click(): void {
    this.onClick?.(this);
  }

  get checked(): boolean {
    return Object.hasOwn(this.attrs, "checked") || this.attrs["aria-checked"] === "true";
  }

  getAttribute(name: string): string | null {
    return Object.hasOwn(this.attrs, name) ? (this.attrs[name] ?? null) : null;
  }

  hasAttribute(name: string): boolean {
    return Object.hasOwn(this.attrs, name);
  }

  dispatchEvent(_event: unknown): boolean {
    return true;
  }

  matchesSingle(part: string): boolean {
    const attrMatches = [...part.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/gu)];
    let remainder = part.replace(/\[[^\]]+\]/gu, "");
    const classMatches = [...remainder.matchAll(/\.([a-zA-Z0-9_-]+)/gu)].map((m) => m[1]!);
    remainder = remainder.replace(/\.[a-zA-Z0-9_-]+/gu, "").trim();
    if (remainder && this.tagName !== remainder.toUpperCase()) return false;
    for (const cls of classMatches) {
      const classes = this.className.split(/\s+/u).filter(Boolean);
      if (!classes.includes(cls)) return false;
    }
    for (const [, name, expected] of attrMatches) {
      if (expected === undefined) {
        if (!name || !Object.hasOwn(this.attrs, name)) return false;
      } else if (!name || this.attrs[name] !== expected) {
        return false;
      }
    }
    return true;
  }

  matches(selector: string): boolean {
    return selector
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .some((single) => {
        const parts = single.match(/(?:\[[^\]]*\]|\S)+/gu) ?? [];
        if (parts.length === 0) return false;
        if (parts.length === 1) return this.matchesSingle(parts[0]!);
        if (!this.matchesSingle(parts[parts.length - 1]!)) return false;
        let cursor = this.parentElement;
        let idx = parts.length - 2;
        while (cursor && idx >= 0) {
          if (cursor.matchesSingle(parts[idx]!)) idx -= 1;
          cursor = cursor.parentElement;
        }
        return idx < 0;
      });
  }

  querySelectorAll(selector: string): FakeDomNode[] {
    const hits: FakeDomNode[] = [];
    const walk = (node: FakeDomNode) => {
      for (const child of node.children) {
        if (child.matches(selector)) hits.push(child);
        walk(child);
      }
    };
    walk(this);
    return hits;
  }

  querySelector(selector: string): FakeDomNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  closest(selector: string): FakeDomNode | null {
    if (this.matches(selector)) return this;
    let cursor = this.parentElement;
    while (cursor) {
      if (cursor.matches(selector)) return cursor;
      cursor = cursor.parentElement;
    }
    return null;
  }
}

function createFakeDomHarness() {
  const observers = new Set<() => void>();
  const notify = () => {
    for (const cb of observers) cb();
  };
  const el = (init: FakeDomNodeInit) => new FakeDomNode(init, notify);
  const body = el({ tag: "body" });

  const FakeInput = { prototype: {} as Record<string, unknown> };
  Object.defineProperty(FakeInput.prototype, "value", {
    configurable: true,
    get(this: FakeDomNode) {
      return this._value;
    },
    set(this: FakeDomNode, v: string) {
      this._value = v;
      notify();
    },
  });

  class FakeEvent {
    readonly type: string;
    constructor(type: string) {
      this.type = type;
    }
  }

  class FakeMutationObserver {
    private readonly cb: () => void;
    constructor(cb: () => void) {
      this.cb = cb;
    }
    observe(): void {
      observers.add(this.cb);
    }
    disconnect(): void {
      observers.delete(this.cb);
    }
  }

  const document = {
    body,
    querySelector: (sel: string) => body.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
    dispatchEvent: () => true,
  };

  const evaluate = async <T = unknown>(expr: string): Promise<T> =>
    await (NodeVM.runInNewContext(expr, {
      document,
      HTMLInputElement: FakeInput,
      Event: FakeEvent,
      KeyboardEvent: FakeEvent,
      MutationObserver: FakeMutationObserver,
      Date,
      setTimeout,
      clearTimeout,
      Array,
      Object,
      Error,
    }) as Promise<T>);

  return { body, el, evaluate, notify };
}

function makeDomBackedDriver(
  evaluateFn: <T = unknown>(expr: string) => Promise<T>,
): BoundedCdpDriver {
  return {
    page: {} as never,
    send: vi.fn(),
    click: vi.fn(),
    typeCharacter: vi.fn(),
    pressKey: vi.fn(),
    close: vi.fn(),
    waitFor: vi.fn(),
    evaluate: evaluateFn as BoundedCdpDriver["evaluate"],
  };
}

describe("smoke-windows-release (Task 3.1 core safety & isolation)", () => {
  const tempRoots: string[] = [];

  function makeTempDir(prefix = "bibcode-smoke-test-"): string {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
    tempRoots.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop()!;
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("parseWindowsReleaseSmokeArgs", () => {
    it("parses required and optional flags with defaults", () => {
      expect(parseWindowsReleaseSmokeArgs(["--executable", VALID_EXE])).toEqual({
        executable: VALID_EXE,
        allowElevatedFirewall: false,
        allowLiveWsl: false,
        timeoutMs: 90_000,
      });

      const hash = "A".repeat(64);
      expect(
        parseWindowsReleaseSmokeArgs([
          `--executable=${VALID_EXE}`,
          "--expected-sha256",
          hash,
          "--bibcode-home",
          String.raw`C:\smoke-parent`,
          "--cdp-port",
          "9222",
          "--timeout-ms",
          "45000",
          "--allow-elevated-firewall",
          "--allow-live-wsl",
          "--json-out",
          String.raw`C:\smoke-parent\report.json`,
        ]),
      ).toEqual({
        executable: VALID_EXE,
        expectedSha256: hash.toLowerCase(),
        bibcodeHomeParent: String.raw`C:\smoke-parent`,
        cdpPort: 9222,
        timeoutMs: 45_000,
        allowElevatedFirewall: true,
        allowLiveWsl: true,
        jsonOut: String.raw`C:\smoke-parent\report.json`,
      });
    });

    it("rejects missing --executable, invalid sha256, invalid port, invalid timeout, and unknown args", () => {
      expect(() => parseWindowsReleaseSmokeArgs([])).toThrow(WindowsReleaseSmokeError);
      expect(() =>
        parseWindowsReleaseSmokeArgs(["--executable", VALID_EXE, "--expected-sha256", "not-hex"]),
      ).toThrow(/sha256/i);
      expect(() =>
        parseWindowsReleaseSmokeArgs(["--executable", VALID_EXE, "--cdp-port", "0"]),
      ).toThrow(/cdp-port/i);
      expect(() =>
        parseWindowsReleaseSmokeArgs(["--executable", VALID_EXE, "--timeout-ms", "-5"]),
      ).toThrow(/timeout-ms/i);
      expect(() => parseWindowsReleaseSmokeArgs(["--executable", VALID_EXE, "--bogus"])).toThrow();
    });
  });

  describe("acquireSmokeAccountLock", () => {
    it("acquires an exclusive O_CREAT|O_EXCL lock, blocks competing runs, and releases cleanly", () => {
      const lockDir = makeTempDir("bibcode-lock-");
      const lock1 = acquireSmokeAccountLock({ lockDir, accountKey: "test-user" });
      expect(NodeFS.existsSync(lock1.lockPath)).toBe(true);

      expect(() => acquireSmokeAccountLock({ lockDir, accountKey: "test-user" })).toThrow(/lock/i);

      lock1.release();
      lock1.release();
      expect(NodeFS.existsSync(lock1.lockPath)).toBe(false);

      const lock2 = acquireSmokeAccountLock({ lockDir, accountKey: "test-user" });
      expect(NodeFS.existsSync(lock2.lockPath)).toBe(true);
      lock2.release();
    });

    it("recovers a stale account lock left by a dead PID while rejecting an unparseable or active lock", () => {
      const lockDir = makeTempDir("bibcode-stale-lock-");
      const exited = NodeChildProcess.spawnSync(process.execPath, ["-e", ""], {
        stdio: "ignore",
      });
      const deadPid = exited.pid ?? 999_999;
      const staleLock = acquireSmokeAccountLock({
        lockDir,
        accountKey: "test-user",
        pid: deadPid,
      });
      expect(NodeFS.existsSync(staleLock.lockPath)).toBe(true);

      const recovered = acquireSmokeAccountLock({ lockDir, accountKey: "test-user" });
      expect(NodeFS.existsSync(recovered.lockPath)).toBe(true);
      recovered.release();

      // Active PID lock (even via injected liveness check) must fail closed.
      const activeLock = acquireSmokeAccountLock({
        lockDir,
        accountKey: "test-user",
        pid: 4242,
      });
      expect(() =>
        acquireSmokeAccountLock({
          lockDir,
          accountKey: "test-user",
          isPidAlive: () => true,
        }),
      ).toThrow(/lock/i);
      activeLock.release();

      // Unparseable lock file must fail closed instead of deleting a potentially active lock.
      const corruptPath = NodePath.join(lockDir, "bibcode-windows-release-smoke-corrupt.lock");
      NodeFS.writeFileSync(corruptPath, "{not-json", "utf8");
      expect(() =>
        acquireSmokeAccountLock({
          lockDir,
          accountKey: "corrupt",
          isPidAlive: () => false,
        }),
      ).toThrow(/lock/i);
    });
  });

  describe("assertSafeIsolatedSmokePaths", () => {
    const fakeEnv = {
      USERPROFILE: String.raw`C:\Users\test-user`,
      LOCALAPPDATA: String.raw`C:\Users\test-user\AppData\Local`,
      APPDATA: String.raw`C:\Users\test-user\AppData\Roaming`,
    };

    it("rejects installed executable locations including dot-segment and realpath/junction bypasses", () => {
      const memFs = makeInMemorySmokeFs();
      for (const badExe of [
        String.raw`C:\Program Files\BiBCode\bibcode-desktop.exe`,
        String.raw`C:\Program Files (x86)\BiBCode\bibcode-desktop.exe`,
        String.raw`C:\temp\..\Program Files\BiBCode\bibcode-desktop.exe`,
        String.raw`\\?\C:\temp\..\Program Files\BiBCode\bibcode-desktop.exe`,
        String.raw`C:\Users\test-user\AppData\Local\BiBCode\bibcode-desktop.exe`,
        String.raw`C:\Users\test-user\AppData\Local\Programs\BiBCode\bibcode-desktop.exe`,
        String.raw`C:\Users\test-user\AppData\Local\Temp\..\BiBCode\bibcode-desktop.exe`,
        String.raw`C:\Windows\System32\bibcode-desktop.exe`,
      ]) {
        expect(() =>
          assertSafeIsolatedSmokePaths(
            { executable: badExe, bibcodeHomeParent: String.raw`C:\smoke-parent` },
            { env: fakeEnv, homedir: fakeEnv.USERPROFILE, fs: memFs },
          ),
        ).toThrow(WindowsReleaseSmokeError);
      }

      // Symlink / NTFS junction pointing into Program Files must be rejected after canonicalization.
      const junctionExe = String.raw`C:\smoke-junction\app\bibcode-desktop.exe`;
      const junctionFs = makeInMemorySmokeFs({
        existingPaths: new Set([String.raw`C:\smoke-junction\app`]),
        realpaths: new Map([
          [String.raw`C:\smoke-junction\app`, String.raw`C:\Program Files\BiBCode`],
        ]),
      });
      expect(() =>
        assertSafeIsolatedSmokePaths(
          { executable: junctionExe, bibcodeHomeParent: String.raw`C:\smoke-parent` },
          { env: fakeEnv, homedir: fakeEnv.USERPROFILE, fs: junctionFs },
        ),
      ).toThrow(WindowsReleaseSmokeError);

      // POSIX paths must always be rejected under default win32 path validation (even when tests run on Ubuntu).
      expect(() =>
        assertSafeIsolatedSmokePaths(
          {
            executable: "/tmp/bibcode-desktop.exe",
            bibcodeHomeParent: String.raw`C:\smoke-parent`,
          },
          { env: fakeEnv, homedir: fakeEnv.USERPROFILE, fs: memFs },
        ),
      ).toThrow(/absolute Windows path/i);
      expect(() =>
        assertSafeIsolatedSmokePaths(
          { executable: VALID_EXE, bibcodeHomeParent: "/tmp/bibcode-home" },
          { env: fakeEnv, homedir: fakeEnv.USERPROFILE, fs: memFs },
        ),
      ).toThrow(/absolute Windows path/i);
    });

    it("rejects default user profile roots for --bibcode-home including dot-segment and realpath/junction bypasses", () => {
      const memFs = makeInMemorySmokeFs();
      for (const badHome of [
        String.raw`C:\Users\test-user\.bibcode`,
        String.raw`C:\Users\test-user\.bibcode\nested`,
        String.raw`C:\x\..\Users\test-user\.bibcode`,
        String.raw`C:\Users\test-user\AppData\Local\BiBCode`,
        String.raw`C:\Users\test-user\AppData\Roaming\BiBCode`,
        String.raw`C:\Users\test-user\AppData\Local\..\Roaming\BiBCode`,
      ]) {
        expect(() =>
          assertSafeIsolatedSmokePaths(
            { executable: VALID_EXE, bibcodeHomeParent: badHome },
            { env: fakeEnv, homedir: fakeEnv.USERPROFILE, fs: memFs },
          ),
        ).toThrow(WindowsReleaseSmokeError);
      }

      const homeJunctionFs = makeInMemorySmokeFs({
        existingPaths: new Set([String.raw`C:\smoke-home-link`]),
        realpaths: new Map([
          [String.raw`C:\smoke-home-link`, String.raw`C:\Users\test-user\.bibcode`],
        ]),
      });
      expect(() =>
        assertSafeIsolatedSmokePaths(
          { executable: VALID_EXE, bibcodeHomeParent: String.raw`C:\smoke-home-link\nested` },
          { env: fakeEnv, homedir: fakeEnv.USERPROFILE, fs: homeJunctionFs },
        ),
      ).toThrow(WindowsReleaseSmokeError);

      // Canonical resolved paths are returned to downstream callers (hash, launch, dirs).
      const canonicalFs = makeInMemorySmokeFs({
        existingPaths: new Set([String.raw`C:\alias-build\bibcode-desktop.exe`]),
        realpaths: new Map([
          [
            String.raw`C:\alias-build\bibcode-desktop.exe`,
            String.raw`D:\ci-real\release\bibcode-desktop.exe`,
          ],
        ]),
      });
      const validated = validateWindowsSmokePaths(
        {
          executable: String.raw`C:\alias-build\..\alias-build\bibcode-desktop.exe`,
          bibcodeHomeParent: String.raw`C:\smoke-parent\..\smoke-root`,
          runId: "canon-1",
        },
        { env: fakeEnv, homedir: fakeEnv.USERPROFILE, fs: canonicalFs },
      );
      expect(validated.executable).toBe(String.raw`D:\ci-real\release\bibcode-desktop.exe`);
      expect(validated.parentDir).toBe(String.raw`C:\smoke-root`);
      expect(validated.runRoot).toBe(String.raw`C:\smoke-root\bibcode-smoke-canon-1`);
    });

    it("creates a fresh invocation-owned child dir and deletes ONLY that child dir on teardown", () => {
      const parentDir = makeTempDir("bibcode-parent-");
      const siblingFile = NodePath.join(parentDir, "keep-me.txt");
      NodeFS.writeFileSync(siblingFile, "preserve");

      const hostEnv = HOST_PATH_STYLE === "win32" ? fakeEnv : { HOME: "/home/test-user" };
      const hostHome = HOST_PATH_STYLE === "win32" ? fakeEnv.USERPROFILE : "/home/test-user";
      const hostExe = HOST_PATH_STYLE === "win32" ? VALID_EXE : "/tmp/ci-build/bibcode-desktop.exe";
      const expectedParent =
        HOST_PATH_STYLE === "win32"
          ? NodeFS.realpathSync.native(parentDir)
          : NodeFS.realpathSync(parentDir);

      const isolated = assertSafeIsolatedSmokePaths(
        { executable: hostExe, bibcodeHomeParent: parentDir, runId: "run-123" },
        { env: hostEnv, homedir: hostHome, pathStyle: HOST_PATH_STYLE },
      );

      expect(isolated.runRoot).toBe(NodePath.join(expectedParent, "bibcode-smoke-run-123"));
      expect(isolated.bibcodeHome.startsWith(isolated.runRoot)).toBe(true);
      expect(isolated.webview2UserDataDir.startsWith(isolated.runRoot)).toBe(true);
      expect(NodeFS.existsSync(isolated.bibcodeHome)).toBe(true);
      expect(NodeFS.existsSync(isolated.webview2UserDataDir)).toBe(true);

      isolated.cleanup();
      expect(NodeFS.existsSync(isolated.runRoot)).toBe(false);
      expect(NodeFS.existsSync(siblingFile)).toBe(true);
      expect(NodeFS.existsSync(parentDir)).toBe(true);

      if (HOST_PATH_STYLE === "win32") {
        // Exercise real NTFS junction canonicalization on Windows without touching real profile dirs.
        const fakeLocalAppData = NodePath.join(parentDir, "FakeLocalAppData");
        const installedCopy = NodePath.join(fakeLocalAppData, "BiBCode");
        const junctionPath = NodePath.join(parentDir, "AppJunction");
        NodeFS.mkdirSync(installedCopy, { recursive: true });
        NodeFS.symlinkSync(installedCopy, junctionPath, "junction");
        expect(() =>
          assertSafeIsolatedSmokePaths(
            {
              executable: NodePath.join(junctionPath, "BiBCode.exe"),
              bibcodeHomeParent: parentDir,
            },
            {
              env: { ...fakeEnv, LOCALAPPDATA: fakeLocalAppData },
              homedir: fakeEnv.USERPROFILE,
              pathStyle: "win32",
            },
          ),
        ).toThrow(WindowsReleaseSmokeError);
      }

      // Verify portable posix test mode works consistently on any OS (simulating Ubuntu CI /tmp paths).
      const posixMemFs = makeInMemorySmokeFs();
      const posixPaths = assertSafeIsolatedSmokePaths(
        {
          executable: "/tmp/ci/bibcode-desktop.exe",
          bibcodeHomeParent: "/tmp/smoke-parent",
          runId: "posix-1",
        },
        {
          env: { HOME: "/home/test-user" },
          homedir: "/home/test-user",
          fs: posixMemFs,
          pathStyle: "posix",
        },
      );
      expect(posixPaths.runRoot).toBe("/tmp/smoke-parent/bibcode-smoke-posix-1");
      expect(() =>
        assertSafeIsolatedSmokePaths(
          {
            executable: "/tmp/ci/bibcode-desktop.exe",
            bibcodeHomeParent: "/home/test-user/.bibcode/sub",
          },
          {
            env: { HOME: "/home/test-user" },
            homedir: "/home/test-user",
            fs: posixMemFs,
            pathStyle: "posix",
          },
        ),
      ).toThrow(WindowsReleaseSmokeError);
    });
  });

  describe("verifyExecutableSha256", () => {
    it("verifies matching SHA-256 and fails closed on mismatch or missing file", () => {
      const dir = makeTempDir("bibcode-sha-");
      const exePath = NodePath.join(dir, "bibcode-desktop.exe");
      NodeFS.writeFileSync(exePath, "shipped-binary-bytes");
      const expected = NodeCrypto.createHash("sha256").update("shipped-binary-bytes").digest("hex");

      expect(verifyExecutableSha256(exePath, expected.toUpperCase())).toEqual({
        sha256: expected,
        verifiedAgainstExpected: true,
      });
      expect(verifyExecutableSha256(exePath)).toEqual({
        sha256: expected,
        verifiedAgainstExpected: false,
      });
      expect(() => verifyExecutableSha256(exePath, "0".repeat(64))).toThrow(/sha-?256/i);
      expect(() => verifyExecutableSha256(NodePath.join(dir, "missing.exe"))).toThrow();
    });
  });

  describe("assertNoRunningDesktopInstance", () => {
    it("passes when no bibcode-desktop.exe is active and refuses launch when one is running", () => {
      expect(() =>
        assertNoRunningDesktopInstance({
          powerShell: () => ({ status: 0, stdout: "[]", stderr: "" }),
        }),
      ).not.toThrow();

      expect(() =>
        assertNoRunningDesktopInstance({
          powerShell: () => ({
            status: 0,
            stdout: JSON.stringify([
              { ProcessId: 4242, Name: "bibcode-desktop.exe", ExecutablePath: VALID_EXE },
            ]),
            stderr: "",
          }),
        }),
      ).toThrow(/bibcode-desktop\.exe/i);

      expect(() =>
        assertNoRunningDesktopInstance({
          powerShell: () => ({ status: 1, stdout: "", stderr: "CIM failed" }),
        }),
      ).toThrow(WindowsReleaseSmokeError);

      expect(() =>
        assertNoRunningDesktopInstance({
          powerShell: () => ({
            status: 0,
            stdout: JSON.stringify([
              {
                ProcessId: 4243,
                Name: "BiBCode.exe",
                ExecutablePath: String.raw`C:\Program Files\BiBCode\BiBCode.exe`,
              },
            ]),
            stderr: "",
          }),
        }),
      ).toThrow(/BiBCode\.exe/i);

      let capturedNamesEnv = "";
      expect(() =>
        assertNoRunningDesktopInstance({
          executable: String.raw`C:\ci-build\CustomBiBCode.exe`,
          powerShell: (script, env = {}) => {
            expect(script).toContain("BIBCODE_DESKTOP_PROCESS_NAMES");
            capturedNamesEnv = env.BIBCODE_DESKTOP_PROCESS_NAMES ?? "";
            return {
              status: 0,
              stdout: JSON.stringify([
                {
                  ProcessId: 4244,
                  Name: "CustomBiBCode.exe",
                  ExecutablePath: String.raw`C:\ci-build\CustomBiBCode.exe`,
                },
              ]),
              stderr: "",
            };
          },
        }),
      ).toThrow(/CustomBiBCode\.exe/i);
      expect(capturedNamesEnv.split("|")).toEqual([
        "bibcode-desktop.exe",
        "BiBCode.exe",
        "CustomBiBCode.exe",
      ]);
    });
  });

  describe("bounded host command timeouts", () => {
    it("passes timeout and SIGKILL to all host spawnSync runners and throws WindowsReleaseSmokeError on ETIMEDOUT or signal", () => {
      const seenTimeouts: Array<{ cmd: string; timeout?: number; killSignal?: unknown }> = [];
      const timeoutError = Object.assign(new Error("spawnSync timed out"), { code: "ETIMEDOUT" });
      const makeTimeoutSpawnSync =
        (mode: "etimedout" | "sigkill"): SpawnSyncRunner =>
        (cmd, _args, opts) => {
          seenTimeouts.push({
            cmd,
            ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}),
            killSignal: opts.killSignal,
          });
          if (mode === "etimedout") {
            return {
              pid: 1,
              output: [],
              stdout: "",
              stderr: "",
              status: null,
              signal: "SIGKILL",
              error: timeoutError,
            };
          }
          return {
            pid: 1,
            output: [],
            stdout: "",
            stderr: "",
            status: null,
            signal: "SIGKILL",
          };
        };

      expect(() =>
        runWindowsPowerShell(
          "Write-Output ok",
          {},
          {
            timeoutMs: 1234,
            spawnSync: makeTimeoutSpawnSync("etimedout"),
          },
        ),
      ).toThrow(/timed out/i);
      expect(() =>
        runWindowsReg(["query", "HKCU\\Software"], {
          timeoutMs: 2345,
          spawnSync: makeTimeoutSpawnSync("sigkill"),
        }),
      ).toThrow(/timed out/i);
      expect(() =>
        runWhoamiGroupsDefault({
          timeoutMs: 3456,
          spawnSync: makeTimeoutSpawnSync("etimedout"),
        }),
      ).toThrow(/timed out/i);
      expect(() =>
        runWslDefault(["-l", "-v"], undefined, {
          timeoutMs: 4567,
          spawnSync: makeTimeoutSpawnSync("etimedout"),
        }),
      ).toThrow(/timed out/i);

      expect(seenTimeouts).toEqual([
        { cmd: "powershell.exe", timeout: 1234, killSignal: "SIGKILL" },
        { cmd: "reg.exe", timeout: 2345, killSignal: "SIGKILL" },
        { cmd: "whoami.exe", timeout: 3456, killSignal: "SIGKILL" },
        { cmd: "wsl.exe", timeout: 4567, killSignal: "SIGKILL" },
      ]);

      // ENOENT on wsl.exe still returns status 1 cleanly for capability gating.
      const enoentSpawn: SpawnSyncRunner = () => ({
        pid: 0,
        output: [],
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
        status: null,
        signal: null,
        error: Object.assign(new Error("spawn wsl.exe ENOENT"), { code: "ENOENT" }),
      });
      expect(runWslDefault(["-l", "-v"], undefined, { spawnSync: enoentSpawn }).status).toBe(1);
    });
  });

  describe("snapshotAndRestoreDeepLinkHandler", () => {
    it("snapshots an existing HKCU\\Software\\Classes\\bibcode key and restores it", () => {
      const dir = makeTempDir("bibcode-reg-");
      const snapshotPath = NodePath.join(dir, "bibcode-deeplink.reg");
      const calls: Array<ReadonlyArray<string>> = [];
      const powerShell = vi.fn(() => ({
        status: 0,
        stdout: '{"exists":true}',
        stderr: "",
      }));
      const runReg = vi.fn((args: ReadonlyArray<string>) => {
        calls.push(args);
        if (args[0] === "export") {
          NodeFS.writeFileSync(args[2]!, "Windows Registry Editor Version 5.00\r\n");
        }
        return { status: 0, stdout: "", stderr: "" };
      });

      const restore = snapshotAndRestoreDeepLinkHandler({ snapshotPath, runReg, powerShell });
      expect(powerShell).toHaveBeenCalledTimes(1);
      expect(calls[0]).toEqual([
        "export",
        String.raw`HKCU\Software\Classes\bibcode`,
        snapshotPath,
        "/y",
      ]);

      restore();
      expect(calls[1]).toEqual(["delete", String.raw`HKCU\Software\Classes\bibcode`, "/f"]);
      expect(calls[2]).toEqual(["import", snapshotPath]);
      expect(NodeFS.existsSync(snapshotPath)).toBe(false);
    });

    it("deletes any newly created handler on restore when the key was originally absent", () => {
      const dir = makeTempDir("bibcode-reg-absent-");
      const snapshotPath = NodePath.join(dir, "bibcode-deeplink.reg");
      const calls: Array<ReadonlyArray<string>> = [];
      const powerShell = vi.fn(() => ({
        status: 0,
        stdout: '{"exists":false}',
        stderr: "",
      }));
      const runReg = vi.fn((args: ReadonlyArray<string>) => {
        calls.push(args);
        return { status: 0, stdout: "", stderr: "" };
      });

      const restore = snapshotAndRestoreDeepLinkHandler({ snapshotPath, runReg, powerShell });
      restore();

      expect(calls).toEqual([["delete", String.raw`HKCU\Software\Classes\bibcode`, "/f"]]);
    });

    it("fails closed if registry existence check fails with an access error", () => {
      const dir = makeTempDir("bibcode-reg-err-");
      expect(() =>
        snapshotAndRestoreDeepLinkHandler({
          snapshotPath: NodePath.join(dir, "bibcode-deeplink.reg"),
          powerShell: () => ({
            status: 1,
            stdout: "",
            stderr: "Exception calling OpenSubKey: Requested registry access is not allowed.",
          }),
          runReg: () => ({ status: 0, stdout: "", stderr: "" }),
        }),
      ).toThrow(WindowsReleaseSmokeError);
    });

    it("preserves the registry snapshot on disk and allows retry when reg import fails after delete", () => {
      const dir = makeTempDir("bibcode-reg-preserve-");
      const snapshotPath = NodePath.join(dir, "bibcode-deeplink.reg");
      let failImport = true;
      const powerShell = vi.fn(() => ({
        status: 0,
        stdout: '{"exists":true}',
        stderr: "",
      }));
      const runReg = vi.fn((args: ReadonlyArray<string>) => {
        if (args[0] === "export") {
          NodeFS.writeFileSync(args[2]!, "Windows Registry Editor Version 5.00\r\n");
          return { status: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "import" && failImport) {
          return { status: 1, stdout: "", stderr: "ERROR: Error accessing the registry." };
        }
        return { status: 0, stdout: "", stderr: "" };
      });

      const restore = snapshotAndRestoreDeepLinkHandler({ snapshotPath, runReg, powerShell });
      expect(NodeFS.existsSync(snapshotPath)).toBe(true);

      expect(() => restore()).toThrow(snapshotPath);
      expect(NodeFS.existsSync(snapshotPath)).toBe(true);

      failImport = false;
      restore();
      expect(NodeFS.existsSync(snapshotPath)).toBe(false);
    });

    it("handles localized non-English missing-key messages without failing restore or initial check", () => {
      const dir = makeTempDir("bibcode-reg-locale-");
      const snapshotPath = NodePath.join(dir, "bibcode-deeplink.reg");
      const powerShell = vi.fn(() => ({
        status: 0,
        stdout: '{"exists":false}',
        stderr: "",
      }));
      const runReg = vi.fn((args: ReadonlyArray<string>) => {
        if (args[0] === "delete") {
          return {
            status: 1,
            stdout: "",
            stderr:
              "FEHLER: Der angegebene Registrierungsschlüssel bzw. Wert wurde nicht gefunden.",
          };
        }
        return { status: 0, stdout: "", stderr: "" };
      });

      const restore = snapshotAndRestoreDeepLinkHandler({ snapshotPath, runReg, powerShell });
      expect(() => restore()).not.toThrow();
      expect(powerShell).toHaveBeenCalledTimes(2);
    });
  });

  describe("discoverOwnedWebView2CdpTarget", () => {
    it("accepts a BiBCode page target owned by the launched process tree and DevToolsActivePort", async () => {
      const webviewDir = makeTempDir("bibcode-wv2-");
      const ebDir = NodePath.join(webviewDir, "EBWebView");
      NodeFS.mkdirSync(ebDir, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(ebDir, "DevToolsActivePort"),
        "9333\n/devtools/browser/abc\n",
      );

      const target = await discoverOwnedWebView2CdpTarget({
        launchedPid: 1000,
        cdpPort: 9333,
        webview2UserDataDir: webviewDir,
        timeoutMs: 1000,
        isChildExited: () => false,
        queryOwnership: () => ({
          listeningPids: [1002],
          processes: [
            { pid: 1000, ppid: 500, name: "bibcode-desktop.exe" },
            { pid: 1001, ppid: 1000, name: "msedgewebview2.exe" },
            { pid: 1002, ppid: 1001, name: "msedgewebview2.exe" },
          ],
        }),
        fetchTargets: async () => [
          {
            id: "foreign",
            type: "page",
            title: "Other App",
            url: "https://example.org/",
            webSocketDebuggerUrl: "ws://127.0.0.1:9333/devtools/page/foreign",
          },
          {
            id: "bibcode-main",
            type: "page",
            title: "BiBCode",
            url: "http://tauri.localhost/",
            webSocketDebuggerUrl: "ws://127.0.0.1:9333/devtools/page/bibcode-main",
          },
        ],
        sleep: async () => undefined,
      });

      expect(target.id).toBe("bibcode-main");
      expect(target.webSocketDebuggerUrl).toBe("ws://127.0.0.1:9333/devtools/page/bibcode-main");
    });

    it("rejects foreign page targets and unrelated listener PIDs with an actionable diagnostic", async () => {
      const webviewDir = makeTempDir("bibcode-wv2-foreign-");

      await expect(
        discoverOwnedWebView2CdpTarget({
          launchedPid: 1000,
          cdpPort: 9334,
          webview2UserDataDir: webviewDir,
          timeoutMs: 40,
          pollIntervalMs: 5,
          isChildExited: () => false,
          queryOwnership: () => ({
            listeningPids: [1001],
            processes: [
              { pid: 1000, ppid: 500, name: "bibcode-desktop.exe" },
              { pid: 1001, ppid: 1000, name: "msedgewebview2.exe" },
            ],
          }),
          fetchTargets: async () => [
            {
              id: "foreign-only",
              type: "page",
              title: "Foreign",
              url: "https://evil.example.test/",
              webSocketDebuggerUrl: "ws://127.0.0.1:9334/devtools/page/foreign-only",
            },
          ],
          sleep: async () => undefined,
        }),
      ).rejects.toThrow(/no BiBCode page target/i);

      await expect(
        discoverOwnedWebView2CdpTarget({
          launchedPid: 1000,
          cdpPort: 9334,
          webview2UserDataDir: webviewDir,
          timeoutMs: 40,
          pollIntervalMs: 5,
          isChildExited: () => false,
          queryOwnership: () => ({
            listeningPids: [],
            processes: [{ pid: 1000, ppid: 500, name: "bibcode-desktop.exe" }],
          }),
          fetchTargets: async () => [],
          sleep: async () => undefined,
        }),
      ).rejects.toThrow(/WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS/);

      await expect(
        discoverOwnedWebView2CdpTarget({
          launchedPid: 1000,
          cdpPort: 9334,
          webview2UserDataDir: webviewDir,
          timeoutMs: 40,
          pollIntervalMs: 5,
          isChildExited: () => false,
          queryOwnership: () => ({
            listeningPids: [9999],
            processes: [
              { pid: 1000, ppid: 500, name: "bibcode-desktop.exe" },
              { pid: 9999, ppid: 1, name: "msedgewebview2.exe" },
            ],
          }),
          fetchTargets: async () => [
            {
              id: "bibcode-main",
              type: "page",
              title: "BiBCode",
              url: "http://tauri.localhost/",
              webSocketDebuggerUrl: "ws://127.0.0.1:9334/devtools/page/bibcode-main",
            },
          ],
          sleep: async () => undefined,
        }),
      ).rejects.toThrow(/owned/i);
    });
  });

  describe("connectBoundedCdpPage", () => {
    class FakeHangingWebSocket extends EventTarget {
      static readonly OPEN = 1;
      static readonly CLOSED = 3;
      readyState = 0;
      closeCount = 0;
      readonly sent: Array<string> = [];
      private readonly behavior: "hang-open" | "hang-init" | "hang-eval" | "ok";

      constructor(_url: string, behavior: "hang-open" | "hang-init" | "hang-eval" | "ok" = "ok") {
        super();
        this.behavior = behavior;
        if (behavior !== "hang-open") {
          queueMicrotask(() => {
            this.readyState = FakeHangingWebSocket.OPEN;
            this.dispatchEvent(new Event("open"));
          });
        }
      }

      send(data: string): void {
        this.sent.push(data);
        const parsed = JSON.parse(data) as { id: number; method: string };
        const isInit =
          parsed.method === "Network.enable" ||
          parsed.method === "Page.enable" ||
          parsed.method === "Runtime.enable" ||
          parsed.method === "Emulation.setFocusEmulationEnabled";
        if (this.behavior === "hang-init" && parsed.method === "Page.enable") {
          return;
        }
        if (this.behavior === "hang-eval" && parsed.method === "Runtime.evaluate") {
          return;
        }
        if (isInit || this.behavior === "ok" || this.behavior === "hang-eval") {
          queueMicrotask(() => {
            this.dispatchEvent(
              new MessageEvent("message", {
                data: JSON.stringify({
                  id: parsed.id,
                  result:
                    parsed.method === "Runtime.evaluate" ? { result: { value: "ready" } } : {},
                }),
              }),
            );
          });
        }
      }

      close(): void {
        this.closeCount += 1;
        this.readyState = FakeHangingWebSocket.CLOSED;
        this.dispatchEvent(new Event("close"));
      }
    }

    it("closes the underlying WebSocket directly when socket open or CDP init hangs", async () => {
      const openSockets: FakeHangingWebSocket[] = [];
      const OpenHangWs = new Proxy(FakeHangingWebSocket, {
        construct(target, [url]) {
          const instance = Reflect.construct(target, [url, "hang-open"]) as FakeHangingWebSocket;
          openSockets.push(instance);
          return instance;
        },
      });

      await expect(
        connectBoundedCdpPage("ws://127.0.0.1:9333/devtools/page/1", {
          stepTimeoutMs: 25,
          overallTimeoutMs: 100,
          WebSocketImpl: OpenHangWs as unknown as typeof WebSocket,
        }),
      ).rejects.toThrow(/connect/i);
      expect(openSockets[0]?.closeCount).toBeGreaterThanOrEqual(1);

      const initSockets: FakeHangingWebSocket[] = [];
      const InitHangWs = new Proxy(FakeHangingWebSocket, {
        construct(target, [url]) {
          const instance = Reflect.construct(target, [url, "hang-init"]) as FakeHangingWebSocket;
          initSockets.push(instance);
          return instance;
        },
      });

      await expect(
        connectBoundedCdpPage("ws://127.0.0.1:9333/devtools/page/1", {
          stepTimeoutMs: 25,
          overallTimeoutMs: 100,
          WebSocketImpl: InitHangWs as unknown as typeof WebSocket,
        }),
      ).rejects.toThrow(/connect/i);
      expect(initSockets[0]?.closeCount).toBeGreaterThanOrEqual(1);
    });

    it("enforces per-step deadlines on evaluate/waitFor and closes the socket on hang", async () => {
      const evalSockets: FakeHangingWebSocket[] = [];
      const EvalHangWs = new Proxy(FakeHangingWebSocket, {
        construct(target, [url]) {
          const instance = Reflect.construct(target, [url, "hang-eval"]) as FakeHangingWebSocket;
          evalSockets.push(instance);
          return instance;
        },
      });

      const driver = await connectBoundedCdpPage("ws://127.0.0.1:9333/devtools/page/1", {
        stepTimeoutMs: 30,
        overallTimeoutMs: 500,
        WebSocketImpl: EvalHangWs as unknown as typeof WebSocket,
      });

      await expect(driver.evaluate("window.location.href")).rejects.toThrow(/timed out/i);
      expect(evalSockets[0]?.closeCount).toBeGreaterThanOrEqual(1);

      class OkWs extends FakeHangingWebSocket {
        constructor(url: string) {
          super(url, "ok");
        }
      }
      const okDriver = await connectBoundedCdpPage("ws://127.0.0.1:9333/devtools/page/1", {
        stepTimeoutMs: 200,
        overallTimeoutMs: 500,
        WebSocketImpl: OkWs as unknown as typeof WebSocket,
      });
      expect(await okDriver.evaluate<string>("'ok'")).toBe("ready");
      okDriver.close();
    });

    it("[R10 | claude #1] supports keepOpenOnTimeout and AbortSignal without closing the shared socket on soft per-call timeouts, while still closing on overall deadline expiry", async () => {
      let socketCloseCalls = 0;
      const dispatchedExprs: string[] = [];

      class SelectiveEvalWs extends EventTarget {
        static readonly OPEN = 1;
        static readonly CLOSED = 3;
        readyState = 0;
        constructor(_url: string) {
          super();
          queueMicrotask(() => {
            this.readyState = SelectiveEvalWs.OPEN;
            this.dispatchEvent(new Event("open"));
          });
        }
        send(data: string): void {
          const parsed = JSON.parse(data) as {
            id: number;
            method: string;
            params?: { expression?: string };
          };
          if (parsed.method === "Runtime.evaluate") {
            const expr = parsed.params?.expression ?? "";
            dispatchedExprs.push(expr);
            if (expr.includes("hang-forever")) {
              return;
            }
          }
          queueMicrotask(() => {
            if (this.readyState !== SelectiveEvalWs.OPEN) return;
            this.dispatchEvent(
              new MessageEvent("message", {
                data: JSON.stringify({
                  id: parsed.id,
                  result:
                    parsed.method === "Runtime.evaluate" ? { result: { value: "ok-after" } } : {},
                }),
              }),
            );
          });
        }
        close(): void {
          socketCloseCalls += 1;
          this.readyState = SelectiveEvalWs.CLOSED;
          this.dispatchEvent(new Event("close"));
        }
      }

      const unhandledRejections: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandledRejections.push(reason);
      };
      process.on("unhandledRejection", onUnhandled);

      const driver = await connectBoundedCdpPage("ws://127.0.0.1:9333/devtools/page/r10-unit", {
        stepTimeoutMs: 200,
        overallTimeoutMs: 2_000,
        WebSocketImpl: SelectiveEvalWs as unknown as typeof WebSocket,
      });

      try {
        // 1. Pre-aborted signal rejects without dispatching or closing socket.
        const preAborted = new AbortController();
        preAborted.abort(new Error("pre-aborted"));
        await expect(
          driver.evaluate("pre-aborted-expr", 100, {
            signal: preAborted.signal,
            keepOpenOnTimeout: true,
          }),
        ).rejects.toThrow("pre-aborted");
        expect(dispatchedExprs).not.toContain("pre-aborted-expr");
        expect(socketCloseCalls).toBe(0);

        // 2. Non-positive requestedTimeoutMs with keepOpenOnTimeout: true throws CdpPreDispatchError without closing socket.
        await expect(
          driver.evaluate("zero-timeout-expr", 0, { keepOpenOnTimeout: true }),
        ).rejects.toThrow(CdpPreDispatchError);
        expect(dispatchedExprs).not.toContain("zero-timeout-expr");
        expect(socketCloseCalls).toBe(0);

        // 3. Mid-flight AbortSignal rejects immediately and leaves socket open.
        const midAbort = new AbortController();
        setTimeout(() => midAbort.abort(new Error("mid-aborted")), 20);
        await expect(
          driver.evaluate("hang-forever-abort", 500, {
            signal: midAbort.signal,
            keepOpenOnTimeout: true,
          }),
        ).rejects.toThrow("mid-aborted");
        expect(socketCloseCalls).toBe(0);

        // 4. Soft per-call timeout with keepOpenOnTimeout: true keeps socket open and allows follow-up evaluate.
        await expect(
          driver.evaluate("hang-forever-soft", 30, { keepOpenOnTimeout: true }),
        ).rejects.toThrow(/timed out after 30 ms/i);
        expect(socketCloseCalls).toBe(0);
        expect(await driver.evaluate<string>("'follow-up'")).toBe("ok-after");
        expect(socketCloseCalls).toBe(0);
      } finally {
        driver.close();
        await new Promise((resolve) => setTimeout(resolve, 25));
        process.off("unhandledRejection", onUnhandled);
      }
      expect(unhandledRejections).toEqual([]);

      // 5. Overall deadline expiration STILL closes the socket even when keepOpenOnTimeout: true.
      const realNow = Date.now;
      let offsetMs = 0;
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offsetMs);
      try {
        socketCloseCalls = 0;
        const expiredDriver = await connectBoundedCdpPage(
          "ws://127.0.0.1:9333/devtools/page/r10-unit-exp",
          {
            stepTimeoutMs: 200,
            overallTimeoutMs: 100,
            WebSocketImpl: SelectiveEvalWs as unknown as typeof WebSocket,
          },
        );
        offsetMs = 500;
        await expect(
          expiredDriver.evaluate("expired-overall", 50, { keepOpenOnTimeout: true }),
        ).rejects.toThrow(CdpPreDispatchError);
        expect(socketCloseCalls).toBeGreaterThanOrEqual(1);
      } finally {
        nowSpy.mockRestore();
      }
    });
  });

  describe("requestCleanDesktopShutdown", () => {
    it("sends WM_CLOSE and succeeds only when the process exits cleanly with code 0", async () => {
      let closeRequested = false;
      let killed = false;
      const result = await requestCleanDesktopShutdown({
        pid: 5555,
        timeoutMs: 200,
        sendWmClose: () => {
          closeRequested = true;
          return true;
        },
        waitForExit: async () => ({ code: 0, signal: null }),
        killProcessTree: () => {
          killed = true;
        },
      });
      expect(closeRequested).toBe(true);
      expect(killed).toBe(false);
      expect(result.exitCode).toBe(0);
    });

    it("fails and force-kills the process tree when exit times out or returns non-zero", async () => {
      let killedTimeout = false;
      await expect(
        requestCleanDesktopShutdown({
          pid: 5556,
          timeoutMs: 20,
          sendWmClose: () => true,
          waitForExit: async () => new Promise(() => undefined),
          killProcessTree: () => {
            killedTimeout = true;
          },
        }),
      ).rejects.toThrow(/WM_CLOSE|clean shutdown/i);
      expect(killedTimeout).toBe(true);

      let killedNonZero = false;
      await expect(
        requestCleanDesktopShutdown({
          pid: 5557,
          timeoutMs: 200,
          sendWmClose: () => true,
          waitForExit: async () => ({ code: -1073741571, signal: null }),
          killProcessTree: () => {
            killedNonZero = true;
          },
        }),
      ).rejects.toThrow(/0xc00000fd|-1073741571|non-zero/i);
      expect(killedNonZero).toBe(true);
    });
  });

  describe("queryWindowsEvent1000Crashes", () => {
    it("treats NoMatchingEventsFound cleanly as [] and propagates real PowerShell errors", async () => {
      const empty = await queryWindowsEvent1000Crashes({
        executable: VALID_EXE,
        startedAtMs: 1_000,
        exitedAtMs: 2_000,
        graceMs: 0,
        powerShell: () => ({
          status: 1,
          stdout: "",
          stderr:
            "Get-WinEvent : No events were found.\r\nFullyQualifiedErrorId : NoMatchingEventsFound,Microsoft.PowerShell.Commands.GetWinEventCommand",
        }),
      });
      expect(empty).toEqual([]);

      await expect(
        queryWindowsEvent1000Crashes({
          executable: VALID_EXE,
          startedAtMs: 1_000,
          exitedAtMs: 2_000,
          graceMs: 0,
          powerShell: () => ({
            status: 1,
            stdout: "",
            stderr: "Get-WinEvent : Attempted to perform an unauthorized operation. AccessDenied",
          }),
        }),
      ).rejects.toThrow(WindowsReleaseSmokeError);

      await expect(
        queryWindowsEvent1000Crashes({
          executable: VALID_EXE,
          startedAtMs: 1_000,
          exitedAtMs: 2_000,
          graceMs: 0,
          powerShell: () => ({ status: 0, stdout: "{broken json", stderr: "" }),
        }),
      ).rejects.toThrow(WindowsReleaseSmokeError);
    });

    it("catches delayed post-exit canonical-path crashes and ignores installed or out-of-window crashes", async () => {
      const startedAtMs = Date.parse("2026-12-01T12:00:00.000Z");
      const exitedAtMs = Date.parse("2026-12-01T12:00:10.000Z");
      let pollCount = 0;

      const crashes = await queryWindowsEvent1000Crashes({
        executable: VALID_EXE,
        startedAtMs,
        exitedAtMs,
        graceMs: 2500,
        pollIntervalMs: 10,
        now: () => exitedAtMs + pollCount * 1000,
        sleep: async () => undefined,
        powerShell: () => {
          pollCount += 1;
          if (pollCount === 1) {
            return {
              status: 0,
              stderr: "",
              stdout: JSON.stringify([
                {
                  timeCreatedIso: "2026-12-01T12:00:05.000Z",
                  providerName: "Application Error",
                  exceptionCode: "0xc00000fd",
                  faultingProcessId: "0x1111",
                  faultingApplicationPath: String.raw`C:\Program Files\BiBCode\bibcode-desktop.exe`,
                  message: "Installed copy crash should be ignored",
                },
                {
                  timeCreatedIso: "2026-12-01T11:59:59.000Z",
                  providerName: "Application Error",
                  exceptionCode: "0xc00000fd",
                  faultingProcessId: "0x2222",
                  faultingApplicationPath: VALID_EXE,
                  message: "Pre-launch crash should be ignored",
                },
              ]),
            };
          }
          return {
            status: 0,
            stderr: "",
            stdout: JSON.stringify([
              {
                timeCreatedIso: "2026-12-01T12:00:11.500Z",
                providerName: "Application Error",
                exceptionCode: "0xc00000fd",
                faultingProcessId: "0x3333",
                faultingApplicationPath: `\\\\?\\${VALID_EXE.toUpperCase()}`,
                message: "Delayed post-exit stack overflow",
              },
            ]),
          };
        },
      });

      expect(pollCount).toBe(2);
      expect(crashes).toHaveLength(1);
      expect(crashes[0]!.exceptionCode).toBe("0xc00000fd");
    });
  });

  describe("launchIsolatedShippedDesktop", () => {
    it("rejects an already-occupied --cdp-port and sets isolated BIBCODE_HOME + WebView2 env vars", async () => {
      const server = NodeNet.createServer();
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const occupiedPort = (server.address() as NodeNet.AddressInfo).port;
      try {
        await expect(
          launchIsolatedShippedDesktop({
            executable: VALID_EXE,
            bibcodeHome: String.raw`C:\smoke\run-1\bibcode-home`,
            webview2UserDataDir: String.raw`C:\smoke\run-1\webview2`,
            cdpPort: occupiedPort,
            timeoutMs: 500,
          }),
        ).rejects.toThrow(/port/i);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }

      let capturedEnv: NodeJS.ProcessEnv | undefined;
      let killedTree = false;
      const fakeChild = new NodeEvents.EventEmitter() as NodeEvents.EventEmitter & {
        pid: number;
        exitCode: number | null;
        signalCode: NodeJS.Signals | null;
        stdout: null;
        stderr: null;
      };
      fakeChild.pid = 7777;
      fakeChild.exitCode = null;
      fakeChild.signalCode = null;
      fakeChild.stdout = null;
      fakeChild.stderr = null;
      const session = await launchIsolatedShippedDesktop(
        {
          executable: VALID_EXE,
          bibcodeHome: String.raw`C:\smoke\run-1\bibcode-home`,
          webview2UserDataDir: String.raw`C:\smoke\run-1\webview2`,
          timeoutMs: 500,
        },
        {
          spawn: (_exe, _args, spawnOpts) => {
            capturedEnv = spawnOpts.env;
            return fakeChild as unknown as ReturnType<typeof import("node:child_process").spawn>;
          },
          discoverTarget: async ({ cdpPort }) => ({
            id: "main",
            type: "page",
            title: "BiBCode",
            url: "http://tauri.localhost/",
            webSocketDebuggerUrl: `ws://127.0.0.1:${String(cdpPort)}/devtools/page/main`,
          }),
          connectCdp: async () => ({
            page: {} as never,
            send: vi.fn(),
            evaluate: vi.fn(),
            waitFor: vi.fn(),
            click: vi.fn(),
            typeCharacter: vi.fn(),
            pressKey: vi.fn(),
            close: vi.fn(),
          }),
          killProcessTree: () => {
            killedTree = true;
            fakeChild.exitCode = 0;
            fakeChild.emit("exit", 0, null);
          },
        },
      );

      expect(capturedEnv?.BIBCODE_HOME).toBe(String.raw`C:\smoke\run-1\bibcode-home`);
      expect(capturedEnv?.WEBVIEW2_USER_DATA_FOLDER).toBe(String.raw`C:\smoke\run-1\webview2`);
      expect(capturedEnv?.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS).toBe(
        `--remote-debugging-port=${String(session.cdpPort)}`,
      );
      await session.dispose();
      expect(killedTree).toBe(true);
    });
  });

  describe("Task 3.2 smoke scenarios and capability gating", () => {
    function makeScenarioCdpDriver(
      options: {
        readonly failAfterGenerate?: boolean;
        readonly onGenerate?: () => void;
        readonly onRevoke?: () => void;
        readonly onWslToggle?: (enabled: boolean) => void;
        readonly sshErrorMessage?: string;
        readonly wslAvailable?: boolean;
      } = {},
    ) {
      const actions: string[] = [];
      let wslEnabled = false;
      let offerGenerated = false;
      const wslAvailable = options.wslAvailable ?? true;

      const driver: BoundedCdpDriver = {
        page: {} as never,
        send: vi.fn(async <T = unknown>() => ({}) as T) as BoundedCdpDriver["send"],
        click: vi.fn(async (expr: string) => {
          actions.push(`click:${expr}`);
        }),
        typeCharacter: vi.fn(async () => undefined),
        pressKey: vi.fn(async (key: string) => {
          actions.push(`pressKey:${key}`);
        }),
        close: vi.fn(),
        waitFor: vi.fn(async (expr: string) => {
          actions.push(`waitFor:${expr}`);
          return Date.now();
        }),
        evaluate: vi.fn(async <T = unknown>(expr: string): Promise<T> => {
          actions.push(`eval:${expr}`);
          if (expr.includes("smokeStep")) {
            // Return structured results matching what the script's browser helpers inspect.
            if (expr.includes("openShareThisHost")) {
              return {
                settled: true,
                addressOptions: ["192.168.1.50"],
                exposureText: "Limited to this machine.",
              } as T;
            }
            if (expr.includes("submitManualSsh")) {
              return {
                errorText:
                  options.sshErrorMessage ??
                  "Failed to connect SSH host: Connection refused (os error 10061)",
                dialogClosed: false,
              } as T;
            }
            if (expr.includes("discoverSshHosts")) {
              return { settled: true, hostCount: 0 } as T;
            }
            if (expr.includes("generateWideOffer")) {
              options.onGenerate?.();
              offerGenerated = true;
              if (options.failAfterGenerate) {
                throw new Error("Simulated post-generate mint/UI verification failure");
              }
              return {
                pairingCode: "bibcode://pair?code=TEST1234",
                browserUrl: "http://192.168.1.50:3773/pair",
                exposureText: "Reachable at http://192.168.1.50:3773/",
              } as T;
            }
            if (expr.includes("revokeGeneratedOffer")) {
              options.onRevoke?.();
              offerGenerated = false;
              return { revoked: true, offerVisible: offerGenerated } as T;
            }
            if (expr.includes("inspectWslSettings")) {
              return {
                settled: true,
                available: wslAvailable,
                selectedValue: wslEnabled ? "Ubuntu" : "Off",
                statusText: wslAvailable ? "WSL backend" : "WSL backend unavailable",
              } as T;
            }
            if (expr.includes("toggleWslOn")) {
              wslEnabled = true;
              options.onWslToggle?.(true);
              return { enabled: true, distro: "Ubuntu" } as T;
            }
            if (expr.includes("toggleWslOff")) {
              wslEnabled = false;
              options.onWslToggle?.(false);
              return { enabled: false } as T;
            }
          }
          return true as T;
        }) as BoundedCdpDriver["evaluate"],
      };

      return { driver, actions };
    }

    it("runs core non-gated flows without clicking Generate or toggling WSL and marks gated flows unavailable", async () => {
      const { driver, actions } = makeScenarioCdpDriver();
      const powerShell = vi.fn<() => CommandExecResult>(() => ({
        status: 0,
        stdout: "[]",
        stderr: "",
      }));

      const result = await runWindowsReleaseSmokeScenarios(driver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: false,
        powerShell,
      });

      expect(result.hasFailures).toBe(false);
      const byId = Object.fromEntries(result.scenarios.map((s) => [s.id, s]));
      expect(byId["share-this-host"]?.status).toBe("passed");
      expect(byId["native-ssh-initiation"]?.status).toBe("passed");
      expect(byId["wsl-settings-inspect"]?.status).toBe("passed");
      expect(byId["elevated-generate-firewall"]?.status).toBe("unavailable");
      expect(byId["elevated-generate-firewall"]?.evidenceClass).toBe("unavailable");
      expect(byId["elevated-generate-firewall"]?.unavailableReason).toMatch(/unavailable/i);
      expect(byId["wsl-live-restart"]?.status).toBe("unavailable");
      expect(byId["wsl-live-restart"]?.evidenceClass).toBe("unavailable");
      expect(actions.some((entry) => entry.includes("generateWideOffer"))).toBe(false);
      expect(actions.some((entry) => entry.includes("toggleWslOn"))).toBe(false);
      expect(powerShell).not.toHaveBeenCalled();
    });

    it("fails closed when --allow-elevated-firewall is run without elevation or with pre-existing rule", async () => {
      const { driver } = makeScenarioCdpDriver();

      await expect(
        runWindowsReleaseSmokeScenarios(driver, {
          executable: VALID_EXE,
          executableSha256: "a".repeat(64),
          allowElevatedFirewall: true,
          allowLiveWsl: false,
          runWhoamiGroups: () => ({
            status: 0,
            stdout: "Mandatory Label\\Medium Mandatory Level  Label  S-1-16-8192",
            stderr: "",
          }),
        }),
      ).rejects.toThrow(/elevat/i);

      await expect(
        runWindowsReleaseSmokeScenarios(driver, {
          executable: VALID_EXE,
          executableSha256: "a".repeat(64),
          allowElevatedFirewall: true,
          allowLiveWsl: false,
          runWhoamiGroups: () => ({
            status: 0,
            stdout: "Mandatory Label\\High Mandatory Level  Label  S-1-16-12288",
            stderr: "",
          }),
          powerShell: () => ({
            status: 0,
            stdout: JSON.stringify([
              {
                name: "{existing-rule}",
                displayName: "BiBCode Remote Access",
                direction: "Inbound",
                action: "Allow",
                enabled: "True",
                profile: "Domain, Private",
                protocol: "TCP",
                program: String.raw`C:\Program Files\BiBCode\bibcode-desktop.exe`,
              },
            ]),
            stderr: "",
          }),
        }),
      ).rejects.toThrow(/already exists/i);
    });

    it("verifies elevated firewall Generate, rule fields, pre-revoke ownership, and scoped finally cleanup", async () => {
      let currentRules: Array<Record<string, unknown>> = [];
      const removedNames: string[] = [];
      const { driver } = makeScenarioCdpDriver({
        onGenerate: () => {
          currentRules = [
            {
              name: "{smoke-rule-1}",
              displayName: "BiBCode Remote Access",
              direction: "Inbound",
              action: "Allow",
              enabled: "True",
              profile: "Domain, Private",
              protocol: "TCP",
              program: VALID_EXE,
            },
          ];
        },
        onRevoke: () => {
          currentRules = [];
        },
      });

      const ps = vi.fn((script: string, env: Readonly<Record<string, string>> = {}) => {
        if (script.includes("Remove-NetFirewallRule")) {
          const targetNames = new Set((env.BIBCODE_FIREWALL_RULE_NAMES ?? "").split("|"));
          for (const name of targetNames) {
            if (name) removedNames.push(name);
          }
          currentRules = currentRules.filter((r) => !targetNames.has(String(r.name)));
          return { status: 0, stdout: "", stderr: "" };
        }
        return { status: 0, stdout: JSON.stringify(currentRules), stderr: "" };
      });

      const result = await runWindowsReleaseSmokeScenarios(driver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: true,
        allowLiveWsl: false,
        runWhoamiGroups: () => ({
          status: 0,
          stdout: "S-1-16-12288",
          stderr: "",
        }),
        powerShell: ps,
      });

      expect(result.hasFailures).toBe(false);
      expect(result.scenarios.find((s) => s.id === "elevated-generate-firewall")?.status).toBe(
        "passed",
      );

      // Now simulate rule ownership hijacking between Generate and Revoke: pre-revoke check MUST refuse!
      let hijackedRules: Array<Record<string, unknown>> = [];
      const hijackDriver = makeScenarioCdpDriver({
        onGenerate: () => {
          hijackedRules = [
            {
              name: "{smoke-rule-2}",
              displayName: "BiBCode Remote Access",
              direction: "Inbound",
              action: "Allow",
              enabled: "True",
              profile: "Domain, Private",
              protocol: "TCP",
              program: VALID_EXE,
            },
          ];
        },
      });
      let queryCalls = 0;
      const hijackPs = vi.fn((script: string) => {
        if (script.includes("Remove-NetFirewallRule")) {
          throw new Error("Must not remove hijacked rule owned by another executable");
        }
        queryCalls += 1;
        // Query 1: preflight absent; Query 2: pre-generate absent; Query 3: post-generate verify; Query 4: pre-revoke ownership check!
        if (queryCalls >= 4) {
          hijackedRules = [
            {
              name: "{other-owner}",
              displayName: "BiBCode Remote Access",
              direction: "Inbound",
              action: "Allow",
              enabled: "True",
              profile: "Domain, Private",
              protocol: "TCP",
              program: String.raw`C:\other-build\bibcode-desktop.exe`,
            },
          ];
        }
        return { status: 0, stdout: JSON.stringify(hijackedRules), stderr: "" };
      });

      const hijackResult = await runWindowsReleaseSmokeScenarios(hijackDriver.driver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: true,
        allowLiveWsl: false,
        runWhoamiGroups: () => ({ status: 0, stdout: "S-1-16-12288", stderr: "" }),
        powerShell: hijackPs,
      });
      expect(hijackResult.hasFailures).toBe(true);
      const hijackScenario = hijackResult.scenarios.find(
        (s) => s.id === "elevated-generate-firewall",
      );
      expect(hijackScenario?.status).toBe("failed");
      expect(hijackScenario?.error).toMatch(/ownership/i);

      // Now simulate failure immediately after Generate: finally removes ONLY our canonical executable rule!
      let postFailRules: Array<Record<string, unknown>> = [];
      const failCleanupRemoved: string[] = [];
      const failDriver = makeScenarioCdpDriver({
        failAfterGenerate: true,
        onGenerate: () => {
          postFailRules = [
            {
              name: "{our-rule}",
              displayName: "BiBCode Remote Access",
              direction: "Inbound",
              action: "Allow",
              enabled: "True",
              profile: "Domain, Private",
              protocol: "TCP",
              program: VALID_EXE,
            },
            {
              name: "{unrelated-rule}",
              displayName: "BiBCode Remote Access",
              direction: "Inbound",
              action: "Allow",
              enabled: "True",
              profile: "Domain, Private",
              protocol: "TCP",
              program: String.raw`C:\other-build\bibcode-desktop.exe`,
            },
          ];
        },
      });
      const failPs = vi.fn((script: string, env: Readonly<Record<string, string>> = {}) => {
        if (script.includes("Remove-NetFirewallRule")) {
          const names = new Set((env.BIBCODE_FIREWALL_RULE_NAMES ?? "").split("|"));
          for (const name of names) {
            if (name) failCleanupRemoved.push(name);
          }
          postFailRules = postFailRules.filter((r) => !names.has(String(r.name)));
          return { status: 0, stdout: "", stderr: "" };
        }
        return { status: 0, stdout: JSON.stringify(postFailRules), stderr: "" };
      });

      const failResult = await runWindowsReleaseSmokeScenarios(failDriver.driver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: true,
        allowLiveWsl: false,
        runWhoamiGroups: () => ({ status: 0, stdout: "S-1-16-12288", stderr: "" }),
        powerShell: failPs,
      });
      expect(failResult.hasFailures).toBe(true);
      const failScenario = failResult.scenarios.find((s) => s.id === "elevated-generate-firewall");
      expect(failScenario?.status).toBe("failed");
      expect(failScenario?.error).toMatch(/Simulated post-generate/);
      expect(failCleanupRemoved).toEqual(["{our-rule}"]);
      expect(postFailRules.map((r) => r.name)).toEqual(["{unrelated-rule}"]);
    });

    it("gates --allow-live-wsl on Windows-side Linux binary, wslpath, and isolated BIBCODE_HOME via wsl.exe -- env", async () => {
      const toggledStates: boolean[] = [];
      const missingBinaryDriver = makeScenarioCdpDriver({
        onWslToggle: (enabled) => toggledStates.push(enabled),
      });

      // Missing Linux binary: must record unavailable WITHOUT toggling WSL!
      const missingBinResult = await runWindowsReleaseSmokeScenarios(missingBinaryDriver.driver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: true,
        cwd: String.raw`C:\ci-build`,
        env: {},
        fileExists: () => false,
        wslRunner: () => ({ status: 0, stdout: "* Ubuntu  Running  2\n", stderr: "" }),
      });

      expect(missingBinResult.scenarios.find((s) => s.id === "wsl-live-restart")?.status).toBe(
        "unavailable",
      );
      expect(
        missingBinResult.scenarios.find((s) => s.id === "wsl-live-restart")?.unavailableReason,
      ).toMatch(/Linux bibcode/i);
      expect(toggledStates).toEqual([]);

      // Unisolated BIBCODE_HOME in wsl.exe -d <distro> -- env: must record unavailable WITHOUT toggling!
      const linuxBin = String.raw`C:\ci-build\target\x86_64-unknown-linux-gnu\release\bibcode`;
      const unisolatedEnvResult = await runWindowsReleaseSmokeScenarios(
        missingBinaryDriver.driver,
        {
          executable: VALID_EXE,
          executableSha256: "a".repeat(64),
          allowElevatedFirewall: false,
          allowLiveWsl: true,
          cwd: String.raw`C:\ci-build`,
          env: {},
          fileExists: (candidate) => candidate === linuxBin,
          wslRunner: (args) => {
            if (args[0] === "-l")
              return {
                status: 0,
                stdout: "  NAME STATE VERSION\n* Ubuntu Running 2\n",
                stderr: "",
              };
            if (args.includes("wslpath"))
              return {
                status: 0,
                stdout: "/mnt/c/ci-build/target/x86_64-unknown-linux-gnu/release/bibcode\n",
                stderr: "",
              };
            if (args.includes("test")) return { status: 0, stdout: "", stderr: "" };
            if (args.includes("env"))
              return { status: 0, stdout: "HOME=/home/test-user\n", stderr: "" };
            return { status: 1, stdout: "", stderr: "unexpected" };
          },
        },
      );
      expect(unisolatedEnvResult.scenarios.find((s) => s.id === "wsl-live-restart")?.status).toBe(
        "unavailable",
      );
      expect(
        unisolatedEnvResult.scenarios.find((s) => s.id === "wsl-live-restart")?.unavailableReason,
      ).toMatch(/BIBCODE_HOME/i);
      expect(toggledStates).toEqual([]);

      // All prerequisites hold: toggles WSL on then off cleanly!
      const liveDriver = makeScenarioCdpDriver({
        onWslToggle: (enabled) => toggledStates.push(enabled),
      });
      const liveResult = await runWindowsReleaseSmokeScenarios(liveDriver.driver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: true,
        backendPort: 45184,
        cwd: String.raw`C:\ci-build`,
        env: {},
        fileExists: (candidate) => candidate === linuxBin,
        powerShell: () => ({ status: 0, stdout: "[]", stderr: "" }),
        verifyWslPrimaryBackendReady: async () => undefined,
        wslRunner: (args) => {
          if (args[0] === "-l")
            return { status: 0, stdout: "  NAME STATE VERSION\n* Ubuntu Running 2\n", stderr: "" };
          if (args.includes("wslpath"))
            return {
              status: 0,
              stdout: "/mnt/c/ci-build/target/x86_64-unknown-linux-gnu/release/bibcode\n",
              stderr: "",
            };
          if (args.includes("test")) return { status: 0, stdout: "", stderr: "" };
          if (args.includes("env")) {
            return {
              status: 0,
              stdout: "HOME=/home/test-user\nBIBCODE_HOME=/tmp/bibcode-smoke-wsl-1\n",
              stderr: "",
            };
          }
          return { status: 1, stdout: "", stderr: "unexpected" };
        },
      });
      expect(liveResult.scenarios.find((s) => s.id === "wsl-live-restart")?.status).toBe("passed");
      expect(toggledStates).toEqual([true, false]);
    });

    it("orchestrates lock, isolation, clean shutdown, Event 1000 verification, and report output", async () => {
      const parentDir = makeTempDir("bibcode-e2e-parent-");
      const lockDir = makeTempDir("bibcode-e2e-lock-");
      const exePath = NodePath.join(parentDir, "bibcode-desktop.exe");
      NodeFS.writeFileSync(exePath, "release-exe-fixture");
      const sha = NodeCrypto.createHash("sha256").update("release-exe-fixture").digest("hex");
      const { driver } = makeScenarioCdpDriver();
      const jsonOut = NodePath.join(parentDir, "smoke-report.json");
      let regRestored = false;

      const report = await runWindowsReleaseSmoke(
        {
          executable: exePath,
          expectedSha256: sha,
          bibcodeHomeParent: parentDir,
          timeoutMs: 10_000,
          allowElevatedFirewall: false,
          allowLiveWsl: false,
          jsonOut,
        },
        {
          platform: "win32",
          pathStyle: HOST_PATH_STYLE,
          lockDir,
          accountKey: "test-user",
          assertNoRunning: () => undefined,
          snapshotDeepLink: () => () => {
            regRestored = true;
          },
          launchDesktop: async () => ({
            pid: 9001,
            cdpPort: 9444,
            startedAtMs: 1_000,
            target: {
              id: "main",
              type: "page",
              title: "BiBCode",
              url: "http://tauri.localhost/",
              webSocketDebuggerUrl: "ws://127.0.0.1:9444/devtools/page/main",
            },
            driver,
            getExitInfo: () => ({ exited: false, code: null, signal: null, exitedAtMs: null }),
            waitForExit: async () => ({ code: 0, signal: null, exitedAtMs: 2_000 }),
            shutdown: async () => ({ exitCode: 0, exitedAtMs: 2_000 }),
            dispose: async () => undefined,
          }),
          queryEvent1000: async () => [],
        },
      );

      expect(report.passed).toBe(true);
      expect(report.executableSha256).toBe(sha);
      expect(report.cleanShutdown.passed).toBe(true);
      expect(report.event1000CanonicalCrashCount).toBe(0);
      expect(regRestored).toBe(true);
      expect(NodeFS.existsSync(report.isolatedRunRoot)).toBe(false);
      expect(NodeFS.existsSync(jsonOut)).toBe(true);

      // Verify post-shutdown Event 1000 canonical-path crash fails the smoke run and still tears down cleanly.
      let crashRestored = false;
      const crashJsonOut = NodePath.join(parentDir, "smoke-crash-report.json");
      await expect(
        runWindowsReleaseSmoke(
          {
            executable: exePath,
            expectedSha256: sha,
            bibcodeHomeParent: parentDir,
            timeoutMs: 10_000,
            allowElevatedFirewall: false,
            allowLiveWsl: false,
            jsonOut: crashJsonOut,
          },
          {
            platform: "win32",
            pathStyle: HOST_PATH_STYLE,
            lockDir,
            accountKey: "test-user",
            assertNoRunning: () => undefined,
            snapshotDeepLink: () => () => {
              crashRestored = true;
            },
            launchDesktop: async () => ({
              pid: 9002,
              cdpPort: 9445,
              startedAtMs: 1_000,
              target: {
                id: "main",
                type: "page",
                title: "BiBCode",
                url: "http://tauri.localhost/",
                webSocketDebuggerUrl: "ws://127.0.0.1:9445/devtools/page/main",
              },
              driver,
              getExitInfo: () => ({ exited: false, code: null, signal: null, exitedAtMs: null }),
              waitForExit: async () => ({ code: 0, signal: null, exitedAtMs: 2_000 }),
              shutdown: async () => ({ exitCode: 0, exitedAtMs: 2_000 }),
              dispose: async () => undefined,
            }),
            queryEvent1000: async () => [
              {
                timeCreatedIso: "2026-12-01T12:00:02.100Z",
                timeCreatedMs: 2_100,
                providerName: "Application Error",
                exceptionCode: "0xc00000fd",
                faultingProcessId: "0x232a",
                faultingApplicationPath: exePath,
                message:
                  "Faulting application path: bibcode-desktop.exe, Exception code: 0xc00000fd",
              },
            ],
          },
        ),
      ).rejects.toThrow(/Event 1000 canonical crashes=1/);
      expect(crashRestored).toBe(true);
      const writtenCrashReport = JSON.parse(NodeFS.readFileSync(crashJsonOut, "utf8")) as {
        passed: boolean;
        event1000CanonicalCrashCount: number;
      };
      expect(writtenCrashReport.passed).toBe(false);
      expect(writtenCrashReport.event1000CanonicalCrashCount).toBe(1);
    });

    it("runs every teardown step even if dispose and restore throw, preserves primary error, and keeps registry backup outside runRoot", async () => {
      const parentDir = makeTempDir("bibcode-teardown-parent-");
      const lockDir = makeTempDir("bibcode-teardown-lock-");
      const exePath = NodePath.join(parentDir, "bibcode-desktop.exe");
      NodeFS.writeFileSync(exePath, "release-exe-fixture");
      const sha = NodeCrypto.createHash("sha256").update("release-exe-fixture").digest("hex");
      const { driver } = makeScenarioCdpDriver();

      let snapshotCreatedPath = "";
      let capturedRunRoot = "";
      await expect(
        runWindowsReleaseSmoke(
          {
            executable: exePath,
            expectedSha256: sha,
            bibcodeHomeParent: parentDir,
            timeoutMs: 10_000,
            allowElevatedFirewall: false,
            allowLiveWsl: false,
          },
          {
            platform: "win32",
            pathStyle: HOST_PATH_STYLE,
            lockDir,
            accountKey: "teardown-user",
            assertNoRunning: () => undefined,
            snapshotDeepLink: (snapshotPath) => {
              snapshotCreatedPath = snapshotPath;
              NodeFS.writeFileSync(snapshotPath, "Windows Registry Editor Version 5.00\r\n");
              return () => {
                throw new WindowsReleaseSmokeError(`reg import failed for ${snapshotPath}`);
              };
            },
            launchDesktop: async (paths) => {
              capturedRunRoot = paths.runRoot;
              return {
                pid: 9010,
                cdpPort: 9446,
                startedAtMs: 1_000,
                target: {
                  id: "main",
                  type: "page",
                  title: "BiBCode",
                  url: "http://tauri.localhost/",
                  webSocketDebuggerUrl: "ws://127.0.0.1:9446/devtools/page/main",
                },
                driver,
                getExitInfo: () => ({ exited: false, code: null, signal: null, exitedAtMs: null }),
                waitForExit: async () => ({ code: 0, signal: null, exitedAtMs: 2_000 }),
                shutdown: async () => ({ exitCode: 0, exitedAtMs: 2_000 }),
                dispose: async () => {
                  throw new Error("dispose failed");
                },
              };
            },
            queryEvent1000: async () => {
              throw new WindowsReleaseSmokeError("primary Event 1000 failure");
            },
          },
        ),
      ).rejects.toThrow(/primary Event 1000 failure/);

      // Lock MUST have been released even though dispose() and restoreDeepLink() threw.
      const reacquired = acquireSmokeAccountLock({ lockDir, accountKey: "teardown-user" });
      reacquired.release();

      // Registry snapshot backup must survive outside deleted runRoot.
      expect(NodeFS.existsSync(capturedRunRoot)).toBe(false);
      const preservedBackups = NodeFS.readdirSync(parentDir).filter((name) =>
        name.endsWith(".reg"),
      );
      expect(preservedBackups.length).toBeGreaterThanOrEqual(1);
      expect(snapshotCreatedPath).not.toBe("");
    });

    it("queries Event 1000 and writes --json-out even when a scenario or WM_CLOSE shutdown fails", async () => {
      const parentDir = makeTempDir("bibcode-crash-scenario-parent-");
      const lockDir = makeTempDir("bibcode-crash-scenario-lock-");
      const exePath = NodePath.join(parentDir, "bibcode-desktop.exe");
      NodeFS.writeFileSync(exePath, "release-exe-fixture");
      const sha = NodeCrypto.createHash("sha256").update("release-exe-fixture").digest("hex");

      const failingDriver: BoundedCdpDriver = {
        page: {} as never,
        send: vi.fn(),
        click: vi.fn(),
        typeCharacter: vi.fn(),
        pressKey: vi.fn(),
        close: vi.fn(),
        waitFor: vi.fn(),
        evaluate: vi.fn(async (expr: string) => {
          if (expr.includes("openShareThisHost")) {
            throw new Error("CDP connection closed during share-this-host");
          }
          return true as never;
        }),
      };

      const jsonOut1 = NodePath.join(parentDir, "scenario-crash-report.json");
      let event1000Called1 = false;
      await expect(
        runWindowsReleaseSmoke(
          {
            executable: exePath,
            expectedSha256: sha,
            bibcodeHomeParent: parentDir,
            timeoutMs: 10_000,
            allowElevatedFirewall: false,
            allowLiveWsl: false,
            jsonOut: jsonOut1,
          },
          {
            platform: "win32",
            pathStyle: HOST_PATH_STYLE,
            lockDir,
            accountKey: "scenario-crash",
            assertNoRunning: () => undefined,
            snapshotDeepLink: () => () => undefined,
            launchDesktop: async () => ({
              pid: 9011,
              cdpPort: 9447,
              startedAtMs: 1_000,
              target: {
                id: "main",
                type: "page",
                title: "BiBCode",
                url: "http://tauri.localhost/",
                webSocketDebuggerUrl: "ws://127.0.0.1:9447/devtools/page/main",
              },
              driver: failingDriver,
              getExitInfo: () => ({
                exited: true,
                code: -1073741819,
                signal: null,
                exitedAtMs: 1_800,
              }),
              waitForExit: async () => ({
                code: -1073741819,
                signal: null,
                exitedAtMs: 1_800,
              }),
              shutdown: async () => {
                throw new WindowsReleaseSmokeError("WM_CLOSE unavailable after crash");
              },
              dispose: async () => undefined,
            }),
            queryEvent1000: async () => {
              event1000Called1 = true;
              return [
                {
                  timeCreatedIso: "2026-12-01T12:00:01.850Z",
                  timeCreatedMs: 1_850,
                  providerName: "Application Error",
                  exceptionCode: "0xc0000005",
                  faultingProcessId: "0x2333",
                  faultingApplicationPath: exePath,
                  message: "Access violation",
                },
              ];
            },
          },
        ),
      ).rejects.toThrow(/share-this-host[\s\S]*0xc0000005|0xc0000005[\s\S]*share-this-host/);
      expect(event1000Called1).toBe(true);
      expect(NodeFS.existsSync(jsonOut1)).toBe(true);
      const report1 = JSON.parse(NodeFS.readFileSync(jsonOut1, "utf8")) as {
        passed: boolean;
        event1000CanonicalCrashCount: number;
        scenarios: ReadonlyArray<{ id: string; status: string }>;
      };
      expect(report1.passed).toBe(false);
      expect(report1.event1000CanonicalCrashCount).toBe(1);
      expect(report1.scenarios.find((s) => s.id === "share-this-host")?.status).toBe("failed");

      // Also verify WM_CLOSE crash (shutdown throwing non-zero) still queries Event 1000 and writes --json-out.
      const { driver: okDriver } = makeScenarioCdpDriver();
      const jsonOut2 = NodePath.join(parentDir, "shutdown-crash-report.json");
      let event1000Called2 = false;
      await expect(
        runWindowsReleaseSmoke(
          {
            executable: exePath,
            expectedSha256: sha,
            bibcodeHomeParent: parentDir,
            timeoutMs: 10_000,
            allowElevatedFirewall: false,
            allowLiveWsl: false,
            jsonOut: jsonOut2,
          },
          {
            platform: "win32",
            pathStyle: HOST_PATH_STYLE,
            lockDir,
            accountKey: "shutdown-crash",
            assertNoRunning: () => undefined,
            snapshotDeepLink: () => () => undefined,
            launchDesktop: async () => {
              let exited = false;
              return {
                pid: 9012,
                cdpPort: 9448,
                startedAtMs: 1_000,
                target: {
                  id: "main",
                  type: "page",
                  title: "BiBCode",
                  url: "http://tauri.localhost/",
                  webSocketDebuggerUrl: "ws://127.0.0.1:9448/devtools/page/main",
                },
                driver: okDriver,
                getExitInfo: () => ({
                  exited,
                  code: exited ? -1073741571 : null,
                  signal: null,
                  exitedAtMs: exited ? 2_000 : null,
                }),
                waitForExit: async () => ({
                  code: -1073741571,
                  signal: null,
                  exitedAtMs: 2_000,
                }),
                shutdown: async () => {
                  exited = true;
                  throw new WindowsReleaseSmokeError(
                    "Desktop exited non-zero during WM_CLOSE shutdown (code=-1073741571 / 0xc00000fd).",
                  );
                },
                dispose: async () => undefined,
              };
            },
            queryEvent1000: async () => {
              event1000Called2 = true;
              return [
                {
                  timeCreatedIso: "2026-12-01T12:00:02.100Z",
                  timeCreatedMs: 2_100,
                  providerName: "Application Error",
                  exceptionCode: "0xc00000fd",
                  faultingProcessId: "0x2334",
                  faultingApplicationPath: exePath,
                  message: "Stack overflow on WM_CLOSE",
                },
              ];
            },
          },
        ),
      ).rejects.toThrow(/0xc00000fd/);
      expect(event1000Called2).toBe(true);
      expect(NodeFS.existsSync(jsonOut2)).toBe(true);
      const report2 = JSON.parse(NodeFS.readFileSync(jsonOut2, "utf8")) as {
        passed: boolean;
        cleanShutdown: { passed: boolean };
        event1000CanonicalCrashCount: number;
      };
      expect(report2.passed).toBe(false);
      expect(report2.cleanShutdown.passed).toBe(false);
      expect(report2.event1000CanonicalCrashCount).toBe(1);
    });

    it("stops subsequent scenarios immediately when CDP or desktop process dies", async () => {
      const evaluatedSteps: string[] = [];
      const deadDriver: BoundedCdpDriver = {
        page: {} as never,
        send: vi.fn(),
        click: vi.fn(),
        typeCharacter: vi.fn(),
        pressKey: vi.fn(),
        close: vi.fn(),
        waitFor: vi.fn(),
        evaluate: vi.fn(async (expr: string) => {
          evaluatedSteps.push(expr);
          if (expr.includes("openShareThisHost")) {
            throw new Error("CDP connection closed");
          }
          return true as never;
        }),
      };

      const result = await runWindowsReleaseSmokeScenarios(deadDriver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: false,
      });

      expect(result.hasFailures).toBe(true);
      expect(result.scenarios).toHaveLength(1);
      expect(result.scenarios[0]?.id).toBe("share-this-host");
      expect(result.scenarios[0]?.status).toBe("failed");
      expect(evaluatedSteps).toHaveLength(1);
    });

    it("runs full teardown and releases lock on SIGINT or SIGTERM interruption", async () => {
      const parentDir = makeTempDir("bibcode-sig-parent-");
      const lockDir = makeTempDir("bibcode-sig-lock-");
      const exePath = NodePath.join(parentDir, "bibcode-desktop.exe");
      NodeFS.writeFileSync(exePath, "release-exe-fixture");
      const sha = NodeCrypto.createHash("sha256").update("release-exe-fixture").digest("hex");

      for (const sig of ["SIGINT", "SIGTERM"] as const) {
        const signals = new NodeEvents.EventEmitter();
        let disposed = false;
        let restored = false;
        let runRoot = "";

        const hangingDriver: BoundedCdpDriver = {
          page: {} as never,
          send: vi.fn(),
          click: vi.fn(),
          typeCharacter: vi.fn(),
          pressKey: vi.fn(),
          close: vi.fn(),
          waitFor: vi.fn(),
          evaluate: vi.fn(
            <T = unknown>() =>
              new Promise<T>(() => {
                setTimeout(() => signals.emit(sig), 15);
              }),
          ) as BoundedCdpDriver["evaluate"],
        };

        await expect(
          runWindowsReleaseSmoke(
            {
              executable: exePath,
              expectedSha256: sha,
              bibcodeHomeParent: parentDir,
              timeoutMs: 10_000,
              allowElevatedFirewall: false,
              allowLiveWsl: false,
            },
            {
              platform: "win32",
              pathStyle: HOST_PATH_STYLE,
              lockDir,
              accountKey: `sig-${sig.toLowerCase()}`,
              assertNoRunning: () => undefined,
              snapshotDeepLink: () => () => {
                restored = true;
              },
              signalSource: signals,
              launchDesktop: async (paths) => {
                runRoot = paths.runRoot;
                return {
                  pid: 9020,
                  cdpPort: 9449,
                  startedAtMs: 1_000,
                  target: {
                    id: "main",
                    type: "page",
                    title: "BiBCode",
                    url: "http://tauri.localhost/",
                    webSocketDebuggerUrl: "ws://127.0.0.1:9449/devtools/page/main",
                  },
                  driver: hangingDriver,
                  getExitInfo: () => ({
                    exited: false,
                    code: null,
                    signal: null,
                    exitedAtMs: null,
                  }),
                  waitForExit: async () => new Promise(() => undefined),
                  shutdown: async () => ({ exitCode: 0, exitedAtMs: 2_000 }),
                  dispose: async () => {
                    disposed = true;
                  },
                };
              },
            },
          ),
        ).rejects.toThrow(new RegExp(`interrupted by ${sig}`, "i"));

        expect(disposed).toBe(true);
        expect(restored).toBe(true);
        expect(NodeFS.existsSync(runRoot)).toBe(false);
        expect(signals.listenerCount(sig)).toBe(0);
        const relock = acquireSmokeAccountLock({
          lockDir,
          accountKey: `sig-${sig.toLowerCase()}`,
        });
        relock.release();
      }
    });

    it("enforces --allow-elevated-firewall elevation and rule-absence preflight BEFORE deep-link snapshot or desktop launch", async () => {
      const parentDir = makeTempDir("bibcode-preflight-parent-");
      const lockDir = makeTempDir("bibcode-preflight-lock-");
      const exePath = NodePath.join(parentDir, "bibcode-desktop.exe");
      NodeFS.writeFileSync(exePath, "release-exe-fixture");
      const sha = NodeCrypto.createHash("sha256").update("release-exe-fixture").digest("hex");

      const snapshotSpy = vi.fn(() => () => undefined);
      const launchSpy = vi.fn(async () => {
        throw new Error("launchDesktop must not be called when elevated preflight fails");
      });

      await expect(
        runWindowsReleaseSmoke(
          {
            executable: exePath,
            expectedSha256: sha,
            bibcodeHomeParent: parentDir,
            timeoutMs: 10_000,
            allowElevatedFirewall: true,
            allowLiveWsl: false,
          },
          {
            platform: "win32",
            pathStyle: HOST_PATH_STYLE,
            lockDir,
            accountKey: "preflight-unelevated",
            assertNoRunning: () => undefined,
            snapshotDeepLink: snapshotSpy,
            launchDesktop: launchSpy,
            runWhoamiGroups: () => ({
              status: 0,
              stdout: "Mandatory Label\\Medium Mandatory Level  Label  S-1-16-8192",
              stderr: "",
            }),
          },
        ),
      ).rejects.toThrow(/elevat/i);
      expect(snapshotSpy).not.toHaveBeenCalled();
      expect(launchSpy).not.toHaveBeenCalled();

      await expect(
        runWindowsReleaseSmoke(
          {
            executable: exePath,
            expectedSha256: sha,
            bibcodeHomeParent: parentDir,
            timeoutMs: 10_000,
            allowElevatedFirewall: true,
            allowLiveWsl: false,
          },
          {
            platform: "win32",
            pathStyle: HOST_PATH_STYLE,
            lockDir,
            accountKey: "preflight-existing-rule",
            assertNoRunning: () => undefined,
            snapshotDeepLink: snapshotSpy,
            launchDesktop: launchSpy,
            runWhoamiGroups: () => ({
              status: 0,
              stdout: "Mandatory Label\\High Mandatory Level  Label  S-1-16-12288",
              stderr: "",
            }),
            powerShell: () => ({
              status: 0,
              stdout: JSON.stringify([
                {
                  name: "{existing-rule}",
                  displayName: "BiBCode Remote Access",
                  direction: "Inbound",
                  action: "Allow",
                  enabled: "True",
                  profile: "Domain, Private",
                  protocol: "TCP",
                  program: String.raw`C:\Program Files\BiBCode\BiBCode.exe`,
                },
              ]),
              stderr: "",
            }),
          },
        ),
      ).rejects.toThrow(/already exists/i);
      expect(snapshotSpy).not.toHaveBeenCalled();
      expect(launchSpy).not.toHaveBeenCalled();
    });
  });

  describe("Batch 3 regression tests (WSL, SSH, Share, and Firewall verification)", () => {
    it("rejects trailing-slash or parent-relative /.bibcode paths, HOME aliases, and bad WSLENV propagation in verifyLiveWslPrerequisites", () => {
      const linuxBin = String.raw`C:\ci-build\target\x86_64-unknown-linux-gnu\release\bibcode`;
      const runWithEnvLine = (envStdout: string, env: Record<string, string | undefined> = {}) => {
        const seenEnvs: Array<Record<string, string | undefined> | undefined> = [];
        const res = verifyLiveWslPrerequisites({
          cwd: String.raw`C:\ci-build`,
          env,
          fileExists: (candidate) => candidate === linuxBin,
          wslRunner: ((
            args: ReadonlyArray<string>,
            passedEnv?: Readonly<Record<string, string | undefined>>,
          ) => {
            if (args[0] === "-l") {
              return {
                status: 0,
                stdout: "  NAME STATE VERSION\n* Ubuntu Running 2\n",
                stderr: "",
              };
            }
            if (args.includes("wslpath")) {
              const targetArg = args[args.length - 1] ?? "";
              if (targetArg === String.raw`C:\smoke\bibcode-home`) {
                return {
                  status: 0,
                  stdout: `${env.TEST_TRANSLATED_HOME ?? "/tmp/bibcode-smoke-wsl-1"}\n`,
                  stderr: "",
                };
              }
              return {
                status: 0,
                stdout: "/mnt/c/ci-build/target/x86_64-unknown-linux-gnu/release/bibcode\n",
                stderr: "",
              };
            }
            if (args.includes("test")) return { status: 0, stdout: "", stderr: "" };
            if (args.includes("env")) {
              seenEnvs.push(passedEnv);
              return { status: 0, stdout: envStdout, stderr: "" };
            }
            return { status: 1, stdout: "", stderr: "unexpected" };
          }) as unknown as (args: ReadonlyArray<string>) => CommandExecResult,
        });
        return { res, seenEnvs };
      };

      for (const badHome of [
        "HOME=/home/test-user\nBIBCODE_HOME=/home/test-user/.bibcode/\n",
        "HOME=/root\nBIBCODE_HOME=/root/.bibcode/\n",
        "HOME=/home/test-user\nBIBCODE_HOME=/home/test-user/.bibcode/nested\n",
        "HOME=/home/test-user\nBIBCODE_HOME=/tmp/../home/test-user/.bibcode\n",
        "HOME=/home/test-user\nBIBCODE_HOME=/home/test-user\n",
      ]) {
        expect(runWithEnvLine(badHome).res.ok).toBe(false);
      }

      // Passing explicit child env with untranslated WSLENV=BIBCODE_HOME (missing /p) must refuse!
      const badWslEnv = runWithEnvLine(
        "HOME=/home/test-user\nBIBCODE_HOME=/tmp/bibcode-smoke-wsl-1\n",
        {
          BIBCODE_HOME: String.raw`C:\smoke\bibcode-home`,
          WSLENV: "BIBCODE_HOME",
        },
      );
      expect(badWslEnv.res.ok).toBe(false);

      // Verify explicit child env is forwarded to wslRunner!
      const childEnv = {
        BIBCODE_HOME: String.raw`C:\smoke\bibcode-home`,
        WSLENV: "BIBCODE_HOME/p",
      };
      const good = runWithEnvLine(
        "HOME=/home/test-user\nBIBCODE_HOME=/tmp/bibcode-smoke-wsl-1\n",
        childEnv,
      );
      expect(good.res.ok).toBe(true);
      expect(good.seenEnvs[0]).toEqual(childEnv);

      // Matching WSLENV=BIBCODE_HOME/p + consistent wslpath -a translation succeeds; mismatch fails.
      const goodTranslated = runWithEnvLine(
        "HOME=/home/test-user\nBIBCODE_HOME=/tmp/bibcode-smoke-wsl-1\n",
        {
          BIBCODE_HOME: String.raw`C:\smoke\bibcode-home`,
          WSLENV: "BIBCODE_HOME/p",
          TEST_TRANSLATED_HOME: "/tmp/bibcode-smoke-wsl-1",
        },
      );
      expect(goodTranslated.res.ok).toBe(true);

      const mismatchedTranslated = runWithEnvLine(
        "HOME=/home/test-user\nBIBCODE_HOME=/tmp/bibcode-smoke-wsl-1\n",
        {
          BIBCODE_HOME: String.raw`C:\smoke\bibcode-home`,
          WSLENV: "BIBCODE_HOME/p",
          TEST_TRANSLATED_HOME: "/tmp/different-wsl-home",
        },
      );
      expect(mismatchedTranslated.res.ok).toBe(false);
    });

    it("refuses WSL selector substring fallback (Ubuntu matching Ubuntu-24.04) and leaves WSL untouched", async () => {
      const dom = createFakeDomHarness();
      const clickedOptions: string[] = [];
      const linuxBin = String.raw`C:\ci-build\target\x86_64-unknown-linux-gnu\release\bibcode`;

      const setupShareAndSsh = (expr: string): unknown | undefined => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          };
        }
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 };
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          };
        }
        if (expr.includes("inspectWslSettings")) {
          return {
            settled: true,
            available: true,
            selectedValue: "Off",
            statusText: "WSL backend",
            errorText: "",
          };
        }
        return undefined;
      };

      const trigger = dom.el({
        tag: "button",
        attrs: { "aria-label": "WSL backend" },
        text: "Off",
        onClick: () => {
          dom.body.appendChild(
            dom.el({
              tag: "div",
              attrs: { role: "option" },
              text: "Off",
              onClick: () => clickedOptions.push("Off"),
            }),
          );
          dom.body.appendChild(
            dom.el({
              tag: "div",
              attrs: { role: "option" },
              text: "Ubuntu-24.04",
              onClick: () => {
                clickedOptions.push("Ubuntu-24.04");
                dom.body.appendChild(
                  dom.el({
                    tag: "button",
                    text: "Use only WSL",
                    onClick: () => {
                      dom.body.appendChild(
                        dom.el({
                          tag: "span",
                          attrs: {
                            role: "switch",
                            "aria-label": "Run WSL only",
                            "aria-checked": "true",
                            "data-checked": "",
                          },
                        }),
                      );
                    },
                  }),
                );
              },
            }),
          );
        },
      });
      dom.body.appendChild(trigger);

      const driver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        const preset = setupShareAndSsh(expr);
        if (preset !== undefined) return preset as T;
        return await dom.evaluate<T>(expr);
      });

      const result = await runWindowsReleaseSmokeScenarios(driver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: true,
        backendPort: 45185,
        stepTimeoutMs: 250,
        cwd: String.raw`C:\ci-build`,
        env: {},
        fileExists: (candidate) => candidate === linuxBin,
        powerShell: () => ({ status: 0, stdout: "[]", stderr: "" }),
        wslRunner: (args) => {
          if (args[0] === "-l") {
            return { status: 0, stdout: "  NAME STATE VERSION\n* Ubuntu Running 2\n", stderr: "" };
          }
          if (args.includes("wslpath")) {
            return {
              status: 0,
              stdout: "/mnt/c/ci-build/target/x86_64-unknown-linux-gnu/release/bibcode\n",
              stderr: "",
            };
          }
          if (args.includes("test")) return { status: 0, stdout: "", stderr: "" };
          if (args.includes("env")) {
            return {
              status: 0,
              stdout: "HOME=/home/test-user\nBIBCODE_HOME=/tmp/bibcode-smoke-wsl-1\n",
              stderr: "",
            };
          }
          return { status: 1, stdout: "", stderr: "unexpected" };
        },
      });

      expect(clickedOptions).toEqual([]);
      const wslLive = result.scenarios.find((s) => s.id === "wsl-live-restart");
      expect(wslLive?.status).toBe("failed");
      expect(wslLive?.error).toMatch(/Ubuntu/i);
      expect(wslLive?.error).not.toContain("selector not found");

      // Exact "<distro> (default)" option is selected over an "Ubuntu-24.04" prefix match.
      const exactDom = createFakeDomHarness();
      const exactClicked: string[] = [];
      let wslSelectValue = "Off";
      const exactTrigger = exactDom.el({
        tag: "button",
        attrs: { "aria-label": "WSL backend" },
        text: "Off",
        onClick: () => {
          exactDom.body.appendChild(
            exactDom.el({
              tag: "div",
              attrs: { role: "option" },
              text: "Ubuntu-24.04",
              onClick: () => exactClicked.push("Ubuntu-24.04"),
            }),
          );
          exactDom.body.appendChild(
            exactDom.el({
              tag: "div",
              attrs: { role: "option" },
              text: "Ubuntu (default)",
              onClick: (opt) => {
                exactClicked.push(opt.textContent);
                wslSelectValue = "Ubuntu";
                exactTrigger.textContent = "Ubuntu";
                exactDom.body.appendChild(
                  exactDom.el({
                    tag: "button",
                    text: "Use only WSL",
                    onClick: () => {
                      exactDom.body.appendChild(
                        exactDom.el({
                          tag: "span",
                          attrs: {
                            role: "switch",
                            "aria-label": "Run WSL only",
                            "aria-checked": "true",
                            "data-checked": "",
                          },
                        }),
                      );
                    },
                  }),
                );
              },
            }),
          );
          exactDom.body.appendChild(
            exactDom.el({
              tag: "div",
              attrs: { role: "option" },
              text: "Off",
              onClick: () => {
                exactClicked.push("Off");
                wslSelectValue = "Off";
                exactTrigger.textContent = "Off";
                exactDom.body.replaceChildren(exactTrigger);
              },
            }),
          );
        },
      });
      exactDom.body.appendChild(exactTrigger);

      const forwardedChildEnvs: Array<Record<string, string | undefined> | undefined> = [];
      const exactDriver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("inspectWslSettings")) {
          return {
            settled: true,
            available: true,
            selectedValue: wslSelectValue,
            statusText: "WSL backend",
            errorText: "",
          } as T;
        }
        const preset = setupShareAndSsh(expr);
        if (preset !== undefined) return preset as T;
        return await exactDom.evaluate<T>(expr);
      });
      const exactParentDir = makeTempDir("bibcode-wsl-exact-parent-");
      const exactLockDir = makeTempDir("bibcode-wsl-exact-lock-");
      const exactExe = NodePath.join(exactParentDir, "bibcode-desktop.exe");
      NodeFS.writeFileSync(exactExe, "wsl-exact-fixture");
      const exactSha = NodeCrypto.createHash("sha256").update("wsl-exact-fixture").digest("hex");
      const exactReport = await runWindowsReleaseSmoke(
        {
          executable: exactExe,
          expectedSha256: exactSha,
          bibcodeHomeParent: exactParentDir,
          timeoutMs: 10_000,
          allowElevatedFirewall: false,
          allowLiveWsl: true,
        },
        {
          platform: "win32",
          pathStyle: HOST_PATH_STYLE,
          lockDir: exactLockDir,
          accountKey: "wsl-exact-user",
          assertNoRunning: () => undefined,
          snapshotDeepLink: () => () => undefined,
          powerShell: () => ({ status: 0, stdout: "[]", stderr: "" }),
          verifyWslPrimaryBackendReady: async () => undefined,
          launchDesktop: async (paths) => ({
            pid: 9040,
            cdpPort: 9455,
            backendPort: 45277,
            startedAtMs: 1_000,
            childEnv: {
              BIBCODE_HOME: paths.bibcodeHome,
              WSLENV: "BIBCODE_HOME/p",
              BIBCODE_WSL_SERVER_BINARY: linuxBin,
            },
            target: {
              id: "main",
              type: "page",
              title: "BiBCode",
              url: "http://tauri.localhost/",
              webSocketDebuggerUrl: "ws://127.0.0.1:9455/devtools/page/main",
            },
            driver: exactDriver,
            getExitInfo: () => ({ exited: false, code: null, signal: null, exitedAtMs: null }),
            waitForExit: async () => ({ code: 0, signal: null, exitedAtMs: 2_000 }),
            shutdown: async () => ({ exitCode: 0, exitedAtMs: 2_000 }),
            dispose: async () => undefined,
          }),
          queryEvent1000: async () => [],
          fileExists: (candidate) => candidate === linuxBin,
          wslRunner: (args, env) => {
            forwardedChildEnvs.push(env);
            if (args[0] === "-l") {
              return {
                status: 0,
                stdout: "  NAME STATE VERSION\n* Ubuntu Running 2\n",
                stderr: "",
              };
            }
            if (args.includes("wslpath")) {
              const targetArg = args[args.length - 1] ?? "";
              if (targetArg.includes("bibcode-home")) {
                return { status: 0, stdout: "/tmp/bibcode-smoke-wsl-exact\n", stderr: "" };
              }
              return {
                status: 0,
                stdout: "/mnt/c/ci-build/target/x86_64-unknown-linux-gnu/release/bibcode\n",
                stderr: "",
              };
            }
            if (args.includes("test")) return { status: 0, stdout: "", stderr: "" };
            if (args.includes("env")) {
              return {
                status: 0,
                stdout: "HOME=/home/test-user\nBIBCODE_HOME=/tmp/bibcode-smoke-wsl-exact\n",
                stderr: "",
              };
            }
            return { status: 1, stdout: "", stderr: "unexpected" };
          },
        },
      );
      expect(exactClicked).toEqual(["Ubuntu (default)", "Off"]);
      expect(exactReport.scenarios.find((s) => s.id === "wsl-live-restart")?.status).toBe("passed");
      expect(forwardedChildEnvs.some((env) => env?.WSLENV === "BIBCODE_HOME/p")).toBe(true);
    });

    it("fails closed on firewall query errors and rejects Profile including Public", async () => {
      const capturedScripts: string[] = [];
      const driver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          } as T;
        }
        if (expr.includes("generateWideOffer")) {
          return {
            pairingCode: "bibcode://pair?code=TEST1234",
            browserUrl: "http://192.168.1.50:3773/pair",
            exposureText: "Reachable at http://192.168.1.50:3773/",
          } as T;
        }
        if (expr.includes("revokeGeneratedOffer")) {
          return { revoked: true, offerVisible: false } as T;
        }
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        return {
          settled: true,
          available: false,
          selectedValue: "unavailable",
          statusText: "WSL is unavailable.",
          errorText: "",
        } as T;
      });

      let queryCount = 0;
      const badProfileResult = await runWindowsReleaseSmokeScenarios(driver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: true,
        allowLiveWsl: false,
        runWhoamiGroups: () => ({ status: 0, stdout: "S-1-16-12288", stderr: "" }),
        powerShell: (script) => {
          capturedScripts.push(script);
          if (script.includes("Remove-NetFirewallRule")) {
            return { status: 0, stdout: "", stderr: "" };
          }
          queryCount += 1;
          if (queryCount <= 2) return { status: 0, stdout: "[]", stderr: "" };
          return {
            status: 0,
            stdout: JSON.stringify([
              {
                name: "{bad-profile}",
                displayName: "BiBCode Remote Access",
                direction: "Inbound",
                action: "Allow",
                enabled: "True",
                profile: "Domain, Private, Public",
                protocol: "TCP",
                program: VALID_EXE,
              },
            ]),
            stderr: "",
          };
        },
      });

      const queryScripts = capturedScripts.filter((s) => s.includes("Get-NetFirewallRule"));
      expect(queryScripts.length).toBeGreaterThan(0);
      for (const script of queryScripts) {
        expect(script).not.toContain("-ErrorAction SilentlyContinue");
        expect(script).toContain("-ErrorAction Stop");
      }
      const elevated = badProfileResult.scenarios.find(
        (s) => s.id === "elevated-generate-firewall",
      );
      expect(elevated?.status).toBe("failed");
      expect(elevated?.error).toMatch(/profile/i);

      // Live firewall query failure (Access denied) fails closed at preflight and post-Generate without deleting rules.
      await expect(
        runWindowsReleaseSmokeScenarios(driver, {
          executable: VALID_EXE,
          executableSha256: "a".repeat(64),
          allowElevatedFirewall: true,
          allowLiveWsl: false,
          runWhoamiGroups: () => ({ status: 0, stdout: "S-1-16-12288", stderr: "" }),
          powerShell: () => ({
            status: 1,
            stdout: "",
            stderr: "Get-NetFirewallRule : Access is denied.",
          }),
        }),
      ).rejects.toThrow(/Access is denied/i);

      const accessDeniedCalls: string[] = [];
      let deniedQueryIdx = 0;
      const deniedRes = await runWindowsReleaseSmokeScenarios(driver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: true,
        allowLiveWsl: false,
        runWhoamiGroups: () => ({ status: 0, stdout: "S-1-16-12288", stderr: "" }),
        powerShell: (script) => {
          accessDeniedCalls.push(script);
          if (script.includes("Remove-NetFirewallRule")) {
            return { status: 0, stdout: "", stderr: "" };
          }
          deniedQueryIdx += 1;
          if (deniedQueryIdx <= 2) return { status: 0, stdout: "[]", stderr: "" };
          return {
            status: 1,
            stdout: "",
            stderr: "Get-NetFirewallRule : Access is denied.",
          };
        },
      });
      expect(deniedRes.scenarios.find((s) => s.id === "elevated-generate-firewall")?.status).toBe(
        "failed",
      );
      expect(deniedRes.scenarios.find((s) => s.id === "elevated-generate-firewall")?.error).toMatch(
        /Access is denied/i,
      );
      expect(accessDeniedCalls.some((s) => s.includes("Remove-NetFirewallRule"))).toBe(false);
    });

    it("rejects stale SSH discovery errors, async click race, and non-native SSH error text", async () => {
      // 1. Stale discovery error + async submit race in ConnectTab DOM
      const dom = createFakeDomHarness();
      const errBanner = dom.el({
        tag: "div",
        className: "text-destructive",
        text: "Failed to discover SSH hosts.",
      });
      const refreshBtn = dom.el({ tag: "button", text: "Refresh" });
      const hostInput = dom.el({ tag: "input" });
      const userInput = dom.el({ tag: "input" });
      const portInput = dom.el({ tag: "input" });
      let submitClicks = 0;
      const submitBtn = dom.el({
        tag: "button",
        className: "w-full",
        text: "Add environment",
        onClick: (btn) => {
          submitClicks += 1;
          setTimeout(() => {
            btn.disabled = true;
            btn.textContent = "Adding…";
            errBanner.textContent = "";
            setTimeout(() => {
              btn.disabled = false;
              btn.textContent = "Add environment";
              errBanner.textContent =
                "Could not prepare the SSH environment: SSH launch command failed with status exit code: 255: ssh: connect to host 127.0.0.1 port 54321: Connection refused";
            }, 25);
          }, 10);
        },
      });
      const dialog = dom.el({
        tag: "div",
        attrs: { role: "dialog" },
        children: [
          dom.el({ tag: "button", text: "SSH" }),
          refreshBtn,
          dom.el({ tag: "label", text: "SSH host or alias", children: [hostInput] }),
          dom.el({ tag: "label", text: "Username", children: [userInput] }),
          dom.el({ tag: "label", text: "Port", children: [portInput] }),
          errBanner,
          submitBtn,
        ],
      });
      dom.body.appendChild(dom.el({ tag: "button", attrs: { "aria-label": "Add Server" } }));
      dom.body.appendChild(dialog);

      const discoveryErrDriver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          } as T;
        }
        if (expr.includes("inspectWslSettings")) {
          return {
            settled: true,
            available: false,
            selectedValue: "unavailable",
            statusText: "WSL is unavailable.",
            errorText: "",
          } as T;
        }
        return await dom.evaluate<T>(expr);
      });

      const discoveryFailResult = await runWindowsReleaseSmokeScenarios(discoveryErrDriver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: false,
        stepTimeoutMs: 300,
        reserveRefusedPort: async () => 54321,
      });
      const sshDiscoveryFail = discoveryFailResult.scenarios.find(
        (s) => s.id === "native-ssh-initiation",
      );
      expect(sshDiscoveryFail?.status).toBe("failed");
      expect(sshDiscoveryFail?.error).toMatch(/discover/i);
      expect(submitClicks).toBe(0);

      // 1b. Async React submit race: stale .text-destructive exists at t=0, submit transitions through disabled="Adding..." then settles with native SSH error.
      const raceDom = createFakeDomHarness();
      const raceErr = raceDom.el({
        tag: "div",
        className: "text-destructive",
        text: "Desktop bridge unavailable",
      });
      const raceEmptyNotice = raceDom.el({
        tag: "p",
        text: "No new SSH hosts were discovered.",
      });
      const raceRefresh = raceDom.el({
        tag: "button",
        text: "Refresh",
        onClick: (btn) => {
          btn.disabled = true;
          raceErr.textContent = "";
          raceEmptyNotice.textContent = "";
          setTimeout(() => {
            btn.disabled = false;
            raceEmptyNotice.textContent = "No new SSH hosts were discovered.";
          }, 10);
        },
      });
      const raceHost = raceDom.el({ tag: "input" });
      const raceUser = raceDom.el({ tag: "input" });
      const racePort = raceDom.el({ tag: "input" });
      let raceClearedAfterRefresh = false;
      const raceSubmit = raceDom.el({
        tag: "button",
        className: "w-full",
        text: "Add environment",
        onClick: (btn) => {
          if (!raceClearedAfterRefresh) {
            raceErr.textContent = "Desktop bridge unavailable";
          }
          setTimeout(() => {
            btn.disabled = true;
            btn.textContent = "Adding…";
            raceErr.textContent = "";
            setTimeout(() => {
              btn.disabled = false;
              btn.textContent = "Add environment";
              raceErr.textContent =
                "Could not prepare the SSH environment: SSH launch command failed with status exit code: 255: ssh: connect to host 127.0.0.1 port 54323: Connection refused";
            }, 25);
          }, 10);
        },
      });
      raceDom.body.appendChild(
        raceDom.el({ tag: "button", attrs: { "aria-label": "Add Server" } }),
      );
      raceDom.body.appendChild(
        raceDom.el({
          tag: "div",
          attrs: { role: "dialog" },
          children: [
            raceDom.el({ tag: "button", text: "SSH" }),
            raceRefresh,
            raceEmptyNotice,
            raceDom.el({ tag: "label", text: "SSH host or alias", children: [raceHost] }),
            raceDom.el({ tag: "label", text: "Username", children: [raceUser] }),
            raceDom.el({ tag: "label", text: "Port", children: [racePort] }),
            raceErr,
            raceSubmit,
          ],
        }),
      );
      const raceDriver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          } as T;
        }
        if (expr.includes("discoverSshHosts")) {
          const out = await raceDom.evaluate<T>(expr);
          // Re-inject a stale error right before submit to prove submitManualSsh waits for click->Adding...->settled!
          raceClearedAfterRefresh = false;
          raceErr.textContent = "Desktop bridge unavailable";
          return out;
        }
        if (expr.includes("inspectWslSettings")) {
          return {
            settled: true,
            available: false,
            selectedValue: "unavailable",
            statusText: "WSL is unavailable.",
            errorText: "",
          } as T;
        }
        return await raceDom.evaluate<T>(expr);
      });
      const raceResult = await runWindowsReleaseSmokeScenarios(raceDriver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: false,
        stepTimeoutMs: 500,
        reserveRefusedPort: async () => 54323,
      });
      const raceSsh = raceResult.scenarios.find((s) => s.id === "native-ssh-initiation");
      expect(raceSsh?.status).toBe("passed");
      expect(raceSsh?.detail).toContain("127.0.0.1 port 54323");

      // 2. Non-native errors ("Desktop bridge unavailable", generic "Failed to connect SSH host.") must be rejected.
      for (const bogusErr of [
        "Desktop bridge unavailable",
        "Failed to discover SSH hosts.",
        "SSH environments are only available in the desktop app.",
        "Failed to connect SSH host.",
      ]) {
        const bogusDriver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
          if (expr.includes("openShareThisHost")) {
            return {
              settled: true,
              addressOptions: ["192.168.1.50"],
              exposureText: "Limited to this machine.",
            } as T;
          }
          if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
          if (expr.includes("submitManualSsh"))
            return { errorText: bogusErr, dialogClosed: true } as T;
          return {
            settled: true,
            available: false,
            selectedValue: "unavailable",
            statusText: "WSL is unavailable.",
            errorText: "",
          } as T;
        });
        const bogusResult = await runWindowsReleaseSmokeScenarios(bogusDriver, {
          executable: VALID_EXE,
          executableSha256: "a".repeat(64),
          allowElevatedFirewall: false,
          allowLiveWsl: false,
          reserveRefusedPort: async () => 54322,
        });
        expect(bogusResult.scenarios.find((s) => s.id === "native-ssh-initiation")?.status).toBe(
          "failed",
        );
      }
    });

    it("fails wsl-settings-inspect when Local environment shows a WSL state load or bridge error", async () => {
      const dom = createFakeDomHarness();
      dom.body.appendChild(dom.el({ tag: "button", text: "Local environment" }));
      dom.body.appendChild(
        dom.el({
          tag: "div",
          className: "border-t border-border/60 px-4",
          children: [
            dom.el({ tag: "h3", text: "WSL backend" }),
            dom.el({ tag: "p", text: "Couldn't load the WSL backend state." }),
            dom.el({
              tag: "span",
              className: "block text-destructive",
              text: "Bridge read timed out",
            }),
          ],
        }),
      );

      const driver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          } as T;
        }
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        return await dom.evaluate<T>(expr);
      });

      const result = await runWindowsReleaseSmokeScenarios(driver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: false,
        stepTimeoutMs: 250,
      });

      const wslInspect = result.scenarios.find((s) => s.id === "wsl-settings-inspect");
      expect(wslInspect?.status).toBe("failed");
      expect(wslInspect?.error).toMatch(
        /Bridge read timed out|Couldn't load the WSL backend state/i,
      );

      // Genuine unsupported host (no load error, explicit "WSL is unavailable." description + alert) passes as unsupported.
      const unsupportedDom = createFakeDomHarness();
      unsupportedDom.body.appendChild(
        unsupportedDom.el({ tag: "button", text: "Local environment" }),
      );
      unsupportedDom.body.appendChild(
        unsupportedDom.el({
          tag: "div",
          className: "border-t border-border/60 px-4",
          children: [
            unsupportedDom.el({ tag: "h3", text: "WSL backend" }),
            unsupportedDom.el({
              tag: "p",
              text: "WSL is unavailable. Install or enable WSL to run workspace processes inside a Linux distribution.",
            }),
            unsupportedDom.el({
              tag: "span",
              attrs: { role: "alert" },
              className: "block text-destructive",
              text: "WSL backend unavailable",
            }),
          ],
        }),
      );
      const unsupportedDriver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          } as T;
        }
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        return await unsupportedDom.evaluate<T>(expr);
      });
      const unsupportedResult = await runWindowsReleaseSmokeScenarios(unsupportedDriver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: false,
        stepTimeoutMs: 250,
      });
      expect(unsupportedResult.scenarios.find((s) => s.id === "wsl-settings-inspect")?.status).toBe(
        "passed",
      );
    });

    it("requires initial local-only exposure, non-loopback browserUrl, and network-reachable transition on elevated Generate", async () => {
      const makePsWithRules = (getRuleOnGenerate: () => Record<string, unknown> | null) => {
        let rules: Array<Record<string, unknown>> = [];
        return {
          generateRule: () => {
            const r = getRuleOnGenerate();
            if (r) rules = [r];
          },
          revokeRule: () => {
            rules = [];
          },
          powerShell: vi.fn((script: string, env: Readonly<Record<string, string>> = {}) => {
            if (script.includes("Remove-NetFirewallRule")) {
              const names = new Set((env.BIBCODE_FIREWALL_RULE_NAMES ?? "").split("|"));
              rules = rules.filter((r) => !names.has(String(r.name)));
              return { status: 0, stdout: "", stderr: "" };
            }
            return { status: 0, stdout: JSON.stringify(rules), stderr: "" };
          }),
        };
      };

      // 1. Initial exposure already network-reachable -> must fail!
      const ps1 = makePsWithRules(() => ({
        name: "{r1}",
        displayName: "BiBCode Remote Access",
        direction: "Inbound",
        action: "Allow",
        enabled: "True",
        profile: "Domain, Private",
        protocol: "TCP",
        program: VALID_EXE,
      }));
      const alreadyWideDriver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Reachable at http://192.168.1.50:3773/",
          } as T;
        }
        if (expr.includes("generateWideOffer")) {
          ps1.generateRule();
          return {
            pairingCode: "bibcode://pair?code=TEST1234",
            browserUrl: "http://192.168.1.50:3773/pair",
            exposureText: "Reachable at http://192.168.1.50:3773/",
          } as T;
        }
        if (expr.includes("revokeGeneratedOffer")) {
          ps1.revokeRule();
          return { revoked: true, offerVisible: false } as T;
        }
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        return {
          settled: true,
          available: false,
          selectedValue: "unavailable",
          statusText: "WSL is unavailable.",
          errorText: "",
        } as T;
      });
      const alreadyWideRes = await runWindowsReleaseSmokeScenarios(alreadyWideDriver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: true,
        allowLiveWsl: false,
        runWhoamiGroups: () => ({ status: 0, stdout: "S-1-16-12288", stderr: "" }),
        powerShell: ps1.powerShell,
      });
      expect(
        alreadyWideRes.scenarios.find((s) => s.id === "elevated-generate-firewall")?.status,
      ).toBe("failed");

      // 2. Post-Generate loopback browserUrl (127.0.0.1) -> must fail even with valid firewall rule!
      const ps2 = makePsWithRules(() => ({
        name: "{r2}",
        displayName: "BiBCode Remote Access",
        direction: "Inbound",
        action: "Allow",
        enabled: "True",
        profile: "Domain, Private",
        protocol: "TCP",
        program: VALID_EXE,
      }));
      const loopbackUrlDriver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          } as T;
        }
        if (expr.includes("generateWideOffer")) {
          ps2.generateRule();
          return {
            pairingCode: "bibcode://pair?code=TEST1234",
            browserUrl: "http://127.0.0.1:3773/pair",
            exposureText: "Reachable at http://192.168.1.50:3773/",
          } as T;
        }
        if (expr.includes("revokeGeneratedOffer")) {
          ps2.revokeRule();
          return { revoked: true, offerVisible: false } as T;
        }
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        return {
          settled: true,
          available: false,
          selectedValue: "unavailable",
          statusText: "WSL is unavailable.",
          errorText: "",
        } as T;
      });
      const loopbackUrlRes = await runWindowsReleaseSmokeScenarios(loopbackUrlDriver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: true,
        allowLiveWsl: false,
        runWhoamiGroups: () => ({ status: 0, stdout: "S-1-16-12288", stderr: "" }),
        powerShell: ps2.powerShell,
      });
      const elevatedLoopback = loopbackUrlRes.scenarios.find(
        (s) => s.id === "elevated-generate-firewall",
      );
      expect(elevatedLoopback?.status).toBe("failed");
      expect(elevatedLoopback?.error).toMatch(/loopback|browserUrl/i);

      // 3. Post-Generate exposure stays "Limited to this machine." -> must fail!
      const ps3 = makePsWithRules(() => ({
        name: "{r3}",
        displayName: "BiBCode Remote Access",
        direction: "Inbound",
        action: "Allow",
        enabled: "True",
        profile: "Domain, Private",
        protocol: "TCP",
        program: VALID_EXE,
      }));
      const stillLocalDriver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          } as T;
        }
        if (expr.includes("generateWideOffer")) {
          ps3.generateRule();
          return {
            pairingCode: "bibcode://pair?code=TEST1234",
            browserUrl: "http://192.168.1.50:3773/pair",
            exposureText: "Limited to this machine.",
          } as T;
        }
        if (expr.includes("revokeGeneratedOffer")) {
          ps3.revokeRule();
          return { revoked: true, offerVisible: false } as T;
        }
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        return {
          settled: true,
          available: false,
          selectedValue: "unavailable",
          statusText: "WSL is unavailable.",
          errorText: "",
        } as T;
      });
      const stillLocalRes = await runWindowsReleaseSmokeScenarios(stillLocalDriver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: true,
        allowLiveWsl: false,
        runWhoamiGroups: () => ({ status: 0, stdout: "S-1-16-12288", stderr: "" }),
        powerShell: ps3.powerShell,
      });
      expect(
        stillLocalRes.scenarios.find((s) => s.id === "elevated-generate-firewall")?.status,
      ).toBe("failed");
    });
  });

  describe("Fix Round 2 regression tests (Findings 1-16)", () => {
    it("[Finding 1] compiles every generated CDP evaluate expression across all 8 smoke steps with vm.Script and executes Share DOM steps", async () => {
      const compiledSteps: string[] = [];
      const linuxBin = String.raw`C:\ci-build\target\x86_64-unknown-linux-gnu\release\bibcode`;
      let currentRules: Array<Record<string, unknown>> = [];

      const compilerDriver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        // Every single CDP expression emitted MUST compile cleanly in V8 without SyntaxError!
        const compiled = new NodeVM.Script(expr);
        expect(compiled).toBeDefined();
        const stepMatch = /\/\*\s*smokeStep:([A-Za-z0-9_]+)\s*\*\//u.exec(expr);
        if (stepMatch?.[1]) {
          compiledSteps.push(stepMatch[1]);
        }
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          } as T;
        }
        if (expr.includes("generateWideOffer")) {
          currentRules = [
            {
              name: "{compile-rule}",
              displayName: "BiBCode Remote Access",
              direction: "Inbound",
              action: "Allow",
              enabled: "True",
              profile: "Domain, Private",
              protocol: "TCP",
              program: VALID_EXE,
            },
          ];
          return {
            pairingCode: "bibcode://pair?code=TEST1234",
            browserUrl: "http://192.168.1.50:3773/pair",
            exposureText: "Reachable at http://192.168.1.50:3773/",
          } as T;
        }
        if (expr.includes("revokeGeneratedOffer")) {
          currentRules = [];
          return { revoked: true, offerVisible: false } as T;
        }
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        if (expr.includes("inspectWslSettings")) {
          return {
            settled: true,
            available: true,
            selectedValue: "Off",
            statusText: "WSL backend",
            errorText: "",
          } as T;
        }
        if (expr.includes("toggleWslOn")) return { enabled: true, distro: "Ubuntu" } as T;
        if (expr.includes("toggleWslOff")) return { enabled: false } as T;
        return true as T;
      });

      const compileResult = await runWindowsReleaseSmokeScenarios(compilerDriver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: true,
        allowLiveWsl: true,
        backendPort: 45357,
        cwd: String.raw`C:\ci-build`,
        env: {},
        fileExists: (candidate) => candidate === linuxBin,
        verifyWslPrimaryBackendReady: async () => undefined,
        runWhoamiGroups: () => ({ status: 0, stdout: "S-1-16-12288", stderr: "" }),
        powerShell: (script, env = {}) => {
          if (script.includes("Remove-NetFirewallRule")) {
            const names = new Set((env.BIBCODE_FIREWALL_RULE_NAMES ?? "").split("|"));
            currentRules = currentRules.filter((r) => !names.has(String(r.name)));
            return { status: 0, stdout: "", stderr: "" };
          }
          return { status: 0, stdout: JSON.stringify(currentRules), stderr: "" };
        },
        wslRunner: (args) => {
          if (args[0] === "-l") {
            return { status: 0, stdout: "  NAME STATE VERSION\n* Ubuntu Running 2\n", stderr: "" };
          }
          if (args.includes("wslpath")) {
            return {
              status: 0,
              stdout: "/mnt/c/ci-build/target/x86_64-unknown-linux-gnu/release/bibcode\n",
              stderr: "",
            };
          }
          if (args.includes("test")) return { status: 0, stdout: "", stderr: "" };
          if (args.includes("env")) {
            return {
              status: 0,
              stdout: "HOME=/home/test-user\nBIBCODE_HOME=/tmp/bibcode-smoke-wsl-1\n",
              stderr: "",
            };
          }
          return { status: 1, stdout: "", stderr: "unexpected" };
        },
      });

      expect(compileResult.hasFailures).toBe(false);
      expect(compiledSteps).toEqual([
        "openShareThisHost",
        "generateWideOffer",
        "revokeGeneratedOffer",
        "discoverSshHosts",
        "submitManualSsh",
        "inspectWslSettings",
        "toggleWslOn",
        "toggleWslOff",
      ]);

      // Execute openShareThisHost, generateWideOffer, and revokeGeneratedOffer against realistic ShareThisHostTab DOM.
      const dom = createFakeDomHarness();
      const exposureSpan = dom.el({ tag: "span", text: "Limited to this machine." });
      const exposureSection = dom.el({
        tag: "div",
        children: [
          exposureSpan,
          dom.el({
            tag: "span",
            text: "\nManaged automatically for Another device pairings only.",
          }),
        ],
      });
      const addressSelect = dom.el({
        tag: "select",
        attrs: { "aria-label": "Share address" },
        children: [dom.el({ tag: "option", value: "lan-1", text: "192.168.1.50 (LAN)" })],
      });
      const refreshAddressesBtn = dom.el({
        tag: "button",
        attrs: { "aria-label": "Refresh addresses" },
        text: "Refresh",
      });
      const offerContainer = dom.el({ tag: "div" });
      const generateBtn = dom.el({
        tag: "button",
        text: "Generate pairing offer",
        onClick: () => {
          currentRules = [
            {
              name: "{dom-rule}",
              displayName: "BiBCode Remote Access",
              direction: "Inbound",
              action: "Allow",
              enabled: "True",
              profile: "Domain, Private",
              protocol: "TCP",
              program: VALID_EXE,
            },
          ];
          exposureSpan.textContent = "Reachable at http://192.168.1.50:3773/";
          offerContainer.replaceChildren(
            dom.el({ tag: "p", text: "Pairing code" }),
            dom.el({ tag: "code", text: "bibcode://pair?code=OFFER123" }),
            dom.el({ tag: "p", text: "BiBCode link" }),
            dom.el({ tag: "code", text: "bibcode://pair?code=OFFER123" }),
            dom.el({ tag: "p", text: "Open in browser" }),
            dom.el({ tag: "code", text: "http://192.168.1.50:3773/pair?code=OFFER123" }),
            dom.el({
              tag: "button",
              text: "Revoke",
              onClick: () => {
                currentRules = [];
                exposureSpan.textContent = "Limited to this machine.";
                offerContainer.replaceChildren();
              },
            }),
          );
        },
      });
      dom.body.appendChild(
        dom.el({
          tag: "div",
          children: [
            dom.el({ tag: "button", attrs: { role: "tab" }, text: "Share this host" }),
            dom.el({ tag: "input", attrs: { "aria-label": "Another device", type: "radio" } }),
            addressSelect,
            refreshAddressesBtn,
            generateBtn,
            offerContainer,
            exposureSection,
          ],
        }),
      );

      const domShareDriver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        if (expr.includes("inspectWslSettings")) {
          return {
            settled: true,
            available: false,
            selectedValue: "unavailable",
            statusText: "WSL is unavailable.",
            errorText: "",
          } as T;
        }
        return await dom.evaluate<T>(expr);
      });

      const domShareRes = await runWindowsReleaseSmokeScenarios(domShareDriver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: true,
        allowLiveWsl: false,
        stepTimeoutMs: 400,
        runWhoamiGroups: () => ({ status: 0, stdout: "S-1-16-12288", stderr: "" }),
        powerShell: (script, env = {}) => {
          if (script.includes("Remove-NetFirewallRule")) {
            const names = new Set((env.BIBCODE_FIREWALL_RULE_NAMES ?? "").split("|"));
            currentRules = currentRules.filter((r) => !names.has(String(r.name)));
            return { status: 0, stdout: "", stderr: "" };
          }
          return { status: 0, stdout: JSON.stringify(currentRules), stderr: "" };
        },
      });

      expect(domShareRes.scenarios.find((s) => s.id === "share-this-host")?.status).toBe("passed");
      expect(domShareRes.scenarios.find((s) => s.id === "elevated-generate-firewall")?.status).toBe(
        "passed",
      );
    });

    it("[Finding 2] prevents concurrent stale-lock recovery races and ensures old handle release never deletes new holder lock", () => {
      const lockDir = makeTempDir("bibcode-lock-race-");
      const deadPid = 999_991;
      const staleHandle = acquireSmokeAccountLock({
        lockDir,
        accountKey: "race-user",
        pid: deadPid,
      });
      expect(NodeFS.existsSync(staleHandle.lockPath)).toBe(true);

      let contender2Lock: ReturnType<typeof acquireSmokeAccountLock> | undefined;
      let contender2Error: unknown;
      let contender2Triggered = false;

      expect(() =>
        acquireSmokeAccountLock({
          lockDir,
          accountKey: "race-user",
          pid: 101,
          isPidAlive: (pid) => {
            if (!contender2Triggered) {
              contender2Triggered = true;
              try {
                contender2Lock = acquireSmokeAccountLock({
                  lockDir,
                  accountKey: "race-user",
                  pid: 202,
                  isPidAlive: (otherPid) => otherPid === 202,
                });
              } catch (err) {
                contender2Error = err;
              }
            }
            return pid !== deadPid;
          },
        }),
      ).toThrow(/holds lock/i);

      expect(contender2Error).toBeUndefined();
      expect(contender2Lock).toBeDefined();
      expect(NodeFS.existsSync(contender2Lock!.lockPath)).toBe(true);
      const lockContents = JSON.parse(NodeFS.readFileSync(contender2Lock!.lockPath, "utf8")) as {
        pid: number;
        token?: string;
      };
      expect(lockContents.pid).toBe(202);
      expect(typeof lockContents.token).toBe("string");

      // Releasing the earlier stale handle must NEVER delete contender 2's active lock.
      staleHandle.release();
      expect(NodeFS.existsSync(contender2Lock!.lockPath)).toBe(true);

      contender2Lock!.release();
      expect(NodeFS.existsSync(contender2Lock!.lockPath)).toBe(false);
    });

    it("[Finding 3] requires WSLENV path propagation when BIBCODE_HOME is set and adds BIBCODE_HOME/p on launch", async () => {
      const linuxBin = String.raw`C:\ci-build\target\x86_64-unknown-linux-gnu\release\bibcode`;
      const missingWslEnvResult = verifyLiveWslPrerequisites({
        cwd: String.raw`C:\ci-build`,
        env: {
          BIBCODE_HOME: String.raw`C:\smoke\bibcode-home`,
        },
        fileExists: (candidate) => candidate === linuxBin,
        wslRunner: (args) => {
          if (args[0] === "-l") {
            return { status: 0, stdout: "  NAME STATE VERSION\n* Ubuntu Running 2\n", stderr: "" };
          }
          if (args.includes("wslpath")) {
            return {
              status: 0,
              stdout: "/mnt/c/ci-build/target/x86_64-unknown-linux-gnu/release/bibcode\n",
              stderr: "",
            };
          }
          if (args.includes("test")) return { status: 0, stdout: "", stderr: "" };
          if (args.includes("env")) {
            return {
              status: 0,
              stdout: "HOME=/home/test-user\nBIBCODE_HOME=/home/test-user/current-data\n",
              stderr: "",
            };
          }
          return { status: 1, stdout: "", stderr: "unexpected" };
        },
      });
      expect(missingWslEnvResult.ok).toBe(false);
      if (!missingWslEnvResult.ok) {
        expect(missingWslEnvResult.reason).toMatch(/Unavailable evidence/i);
        expect(missingWslEnvResult.reason).toMatch(/WSLENV/i);
      }

      // Verify launchIsolatedShippedDesktop sets/appends BIBCODE_HOME/p in childEnv.WSLENV.
      for (const [baseWslEnv, expectedWslEnv] of [
        [undefined, "BIBCODE_HOME/p"],
        ["EXISTING_VAR/u", "EXISTING_VAR/u:BIBCODE_HOME/p"],
        ["OTHER/u:BIBCODE_HOME/p", "OTHER/u:BIBCODE_HOME/p"],
      ] as const) {
        let capturedEnv: NodeJS.ProcessEnv | undefined;
        const fakeChild = new NodeEvents.EventEmitter() as NodeEvents.EventEmitter & {
          pid: number;
          exitCode: number | null;
          signalCode: NodeJS.Signals | null;
          stdout: null;
          stderr: null;
        };
        fakeChild.pid = 7878;
        fakeChild.exitCode = null;
        fakeChild.signalCode = null;
        fakeChild.stdout = null;
        fakeChild.stderr = null;

        const session = await launchIsolatedShippedDesktop(
          {
            executable: VALID_EXE,
            bibcodeHome: String.raw`C:\smoke\run-wsl\bibcode-home`,
            webview2UserDataDir: String.raw`C:\smoke\run-wsl\webview2`,
            timeoutMs: 500,
          },
          {
            baseEnv: baseWslEnv ? { WSLENV: baseWslEnv } : {},
            spawn: (_exe, _args, spawnOpts) => {
              capturedEnv = spawnOpts.env;
              return fakeChild as unknown as ReturnType<typeof NodeChildProcess.spawn>;
            },
            discoverTarget: async ({ cdpPort }) => ({
              id: "main",
              type: "page",
              title: "BiBCode",
              url: "http://tauri.localhost/",
              webSocketDebuggerUrl: `ws://127.0.0.1:${String(cdpPort)}/devtools/page/main`,
            }),
            connectCdp: async () => ({
              page: {} as never,
              send: vi.fn(),
              evaluate: vi.fn(),
              waitFor: vi.fn(),
              click: vi.fn(),
              typeCharacter: vi.fn(),
              pressKey: vi.fn(),
              close: vi.fn(),
            }),
            killProcessTree: () => {
              fakeChild.exitCode = 0;
              fakeChild.emit("exit", 0, null);
            },
          },
        );
        expect(capturedEnv?.WSLENV).toBe(expectedWslEnv);
        expect(session.childEnv?.WSLENV).toBe(expectedWslEnv);
        await session.dispose();
      }
    });

    it("[Finding 4] completes Remove-NetFirewallRule before lock release when SIGINT interrupts elevated Generate", async () => {
      const parentDir = makeTempDir("bibcode-sig-fw-parent-");
      const lockDir = makeTempDir("bibcode-sig-fw-lock-");
      const exePath = NodePath.join(parentDir, "bibcode-desktop.exe");
      NodeFS.writeFileSync(exePath, "release-exe-fixture");
      const sha = NodeCrypto.createHash("sha256").update("release-exe-fixture").digest("hex");
      const lockPath = NodePath.join(lockDir, "bibcode-windows-release-smoke-sig-fw-user.lock");
      const signals = new NodeEvents.EventEmitter();

      const timeline: string[] = [];
      let lockExistedAtFirewallRemoval = false;
      let rules: Array<Record<string, unknown>> = [];

      const interruptDriver: BoundedCdpDriver = {
        page: {} as never,
        send: vi.fn(),
        click: vi.fn(),
        typeCharacter: vi.fn(),
        pressKey: vi.fn(),
        close: vi.fn(),
        waitFor: vi.fn(),
        evaluate: vi.fn(async <T = unknown>(expr: string): Promise<T> => {
          if (expr.includes("openShareThisHost")) {
            return {
              settled: true,
              addressOptions: ["192.168.1.50"],
              exposureText: "Limited to this machine.",
            } as T;
          }
          if (expr.includes("precheckGenerateWideOffer")) {
            return { ready: true } as T;
          }
          if (expr.includes("generateWideOffer")) {
            rules = [
              {
                name: "{sigint-rule}",
                displayName: "BiBCode Remote Access",
                direction: "Inbound",
                action: "Allow",
                enabled: "True",
                profile: "Domain, Private",
                protocol: "TCP",
                program: exePath,
              },
            ];
            timeline.push("generate-created-rule");
            return await new Promise<T>(() => {
              setTimeout(() => {
                timeline.push("emit-sigint");
                signals.emit("SIGINT");
              }, 10);
            });
          }
          timeline.push(`unexpected-step:${expr.slice(0, 40)}`);
          throw new Error("Unexpected step after SIGINT");
        }) as BoundedCdpDriver["evaluate"],
      };

      await expect(
        runWindowsReleaseSmoke(
          {
            executable: exePath,
            expectedSha256: sha,
            bibcodeHomeParent: parentDir,
            timeoutMs: 10_000,
            allowElevatedFirewall: true,
            allowLiveWsl: false,
          },
          {
            platform: "win32",
            pathStyle: HOST_PATH_STYLE,
            lockDir,
            accountKey: "sig-fw-user",
            assertNoRunning: () => undefined,
            snapshotDeepLink: () => () => {
              timeline.push("restore-deeplink");
            },
            signalSource: signals,
            runWhoamiGroups: () => ({ status: 0, stdout: "S-1-16-12288", stderr: "" }),
            powerShell: (script, env = {}) => {
              if (script.includes("Remove-NetFirewallRule")) {
                lockExistedAtFirewallRemoval = NodeFS.existsSync(lockPath);
                timeline.push("remove-firewall-rule");
                const names = new Set((env.BIBCODE_FIREWALL_RULE_NAMES ?? "").split("|"));
                rules = rules.filter((r) => !names.has(String(r.name)));
                return { status: 0, stdout: "", stderr: "" };
              }
              return { status: 0, stdout: JSON.stringify(rules), stderr: "" };
            },
            launchDesktop: async () => ({
              pid: 9031,
              cdpPort: 9461,
              startedAtMs: 1_000,
              target: {
                id: "main",
                type: "page",
                title: "BiBCode",
                url: "http://tauri.localhost/",
                webSocketDebuggerUrl: "ws://127.0.0.1:9461/devtools/page/main",
              },
              driver: interruptDriver,
              getExitInfo: () => ({ exited: false, code: null, signal: null, exitedAtMs: null }),
              waitForExit: async () => new Promise(() => undefined),
              shutdown: async () => ({ exitCode: 0, exitedAtMs: 2_000 }),
              dispose: async () => {
                timeline.push("session-dispose");
              },
            }),
          },
        ),
      ).rejects.toThrow(/interrupted by SIGINT/i);

      expect(rules).toEqual([]);
      expect(lockExistedAtFirewallRemoval).toBe(true);
      expect(NodeFS.existsSync(lockPath)).toBe(false);
      expect(timeline.indexOf("session-dispose")).toBeGreaterThan(-1);
      expect(timeline.indexOf("remove-firewall-rule")).toBeGreaterThan(
        timeline.indexOf("session-dispose"),
      );
      expect(timeline.some((e) => e.startsWith("unexpected-step:"))).toBe(false);
    });

    it("[Finding 5] gives firewall cleanup the full DEFAULT_HOST_COMMAND_TIMEOUT_MS budget even after deadlineMs expires", async () => {
      const parentDir = makeTempDir("bibcode-fw-timeout-parent-");
      const lockDir = makeTempDir("bibcode-fw-timeout-lock-");
      const exePath = NodePath.join(parentDir, "bibcode-desktop.exe");
      NodeFS.writeFileSync(exePath, "release-exe-fixture");
      const sha = NodeCrypto.createHash("sha256").update("release-exe-fixture").digest("hex");

      let rules: Array<Record<string, unknown>> = [];
      const psTimeouts: Array<{ phase: string; timeout?: number }> = [];

      const spawnSyncSpy: SpawnSyncRunner = (_cmd, args, opts) => {
        const encIdx = args.indexOf("-EncodedCommand");
        const script =
          encIdx >= 0
            ? Buffer.from(String(args[encIdx + 1] ?? ""), "base64").toString("utf16le")
            : String(args[args.length - 1] ?? "");
        const env = (opts.env ?? {}) as Record<string, string | undefined>;
        if (script.includes("Remove-NetFirewallRule")) {
          psTimeouts.push({
            phase: "remove",
            ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}),
          });
          const names = new Set((env.BIBCODE_FIREWALL_RULE_NAMES ?? "").split("|"));
          rules = rules.filter((r) => !names.has(String(r.name)));
          return { pid: 1, output: [], stdout: "", stderr: "", status: 0, signal: null };
        }
        psTimeouts.push({
          phase: rules.length > 0 ? "cleanup-query" : "preflight-query",
          ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}),
        });
        return {
          pid: 1,
          output: [],
          stdout: JSON.stringify(rules),
          stderr: "",
          status: 0,
          signal: null,
        };
      };

      const slowFailDriver: BoundedCdpDriver = {
        page: {} as never,
        send: vi.fn(),
        click: vi.fn(),
        typeCharacter: vi.fn(),
        pressKey: vi.fn(),
        close: vi.fn(),
        waitFor: vi.fn(),
        evaluate: vi.fn(async <T = unknown>(expr: string): Promise<T> => {
          if (expr.includes("openShareThisHost")) {
            return {
              settled: true,
              addressOptions: ["192.168.1.50"],
              exposureText: "Limited to this machine.",
            } as T;
          }
          if (expr.includes("precheckGenerateWideOffer")) {
            return { ready: true } as T;
          }
          if (expr.includes("generateWideOffer")) {
            rules = [
              {
                name: "{timeout-rule}",
                displayName: "BiBCode Remote Access",
                direction: "Inbound",
                action: "Allow",
                enabled: "True",
                profile: "Domain, Private",
                protocol: "TCP",
                program: exePath,
              },
            ];
            await new Promise((r) => setTimeout(r, 45));
            throw new Error("Simulated failure after foreground timeout elapsed");
          }
          if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
          if (expr.includes("submitManualSsh")) {
            return {
              errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
              dialogClosed: true,
            } as T;
          }
          return {
            settled: true,
            available: false,
            selectedValue: "unavailable",
            statusText: "WSL is unavailable.",
            errorText: "",
          } as T;
        }) as BoundedCdpDriver["evaluate"],
      };

      await expect(
        runWindowsReleaseSmoke(
          {
            executable: exePath,
            expectedSha256: sha,
            bibcodeHomeParent: parentDir,
            timeoutMs: 25,
            allowElevatedFirewall: true,
            allowLiveWsl: false,
          },
          {
            platform: "win32",
            pathStyle: HOST_PATH_STYLE,
            lockDir,
            accountKey: "fw-timeout-user",
            assertNoRunning: () => undefined,
            snapshotDeepLink: () => () => undefined,
            runWhoamiGroups: () => ({ status: 0, stdout: "S-1-16-12288", stderr: "" }),
            spawnSync: spawnSyncSpy,
            launchDesktop: async () => ({
              pid: 9032,
              cdpPort: 9462,
              startedAtMs: 1_000,
              target: {
                id: "main",
                type: "page",
                title: "BiBCode",
                url: "http://tauri.localhost/",
                webSocketDebuggerUrl: "ws://127.0.0.1:9462/devtools/page/main",
              },
              driver: slowFailDriver,
              getExitInfo: () => ({ exited: false, code: null, signal: null, exitedAtMs: null }),
              waitForExit: async () => ({ code: 0, signal: null, exitedAtMs: 2_000 }),
              shutdown: async () => ({ exitCode: 0, exitedAtMs: 2_000 }),
              dispose: async () => undefined,
            }),
            queryEvent1000: async () => [],
          },
        ),
      ).rejects.toThrow(/Simulated failure after foreground timeout elapsed/);

      const cleanupCalls = psTimeouts.filter(
        (entry) => entry.phase === "remove" || entry.phase === "cleanup-query",
      );
      expect(cleanupCalls.length).toBeGreaterThanOrEqual(2);
      for (const call of cleanupCalls) {
        expect(call.timeout).toBe(15_000);
      }
      expect(rules).toEqual([]);
    });

    it("[Finding 6] never leaks pairing credentials (?code=...) from browserUrl into errors or JSON reports", async () => {
      const parentDir = makeTempDir("bibcode-redact-parent-");
      const lockDir = makeTempDir("bibcode-redact-lock-");
      const exePath = NodePath.join(parentDir, "bibcode-desktop.exe");
      NodeFS.writeFileSync(exePath, "release-exe-fixture");
      const sha = NodeCrypto.createHash("sha256").update("release-exe-fixture").digest("hex");
      const jsonOut = NodePath.join(parentDir, "redacted-report.json");

      for (const badUrl of [
        "http://127.0.0.1:3773/pair?code=TEST-FIXTURE",
        "ftp://192.168.1.50:3773/pair?code=TEST-FIXTURE",
        "not-a-valid-url?code=TEST-FIXTURE",
      ]) {
        let rules: Array<Record<string, unknown>> = [];
        const leakDriver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
          if (expr.includes("openShareThisHost")) {
            return {
              settled: true,
              addressOptions: ["192.168.1.50"],
              exposureText: "Limited to this machine.",
            } as T;
          }
          if (expr.includes("precheckGenerateWideOffer")) {
            return { ready: true } as T;
          }
          if (expr.includes("generateWideOffer")) {
            rules = [
              {
                name: "{leak-rule}",
                displayName: "BiBCode Remote Access",
                direction: "Inbound",
                action: "Allow",
                enabled: "True",
                profile: "Domain, Private",
                protocol: "TCP",
                program: exePath,
              },
            ];
            return {
              pairingCode: "bibcode://pair?code=TEST-FIXTURE",
              browserUrl: badUrl,
              exposureText: "Reachable at http://192.168.1.50:3773/",
            } as T;
          }
          if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
          if (expr.includes("submitManualSsh")) {
            return {
              errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
              dialogClosed: true,
            } as T;
          }
          return {
            settled: true,
            available: false,
            selectedValue: "unavailable",
            statusText: "WSL is unavailable.",
            errorText: "",
          } as T;
        });

        let thrownMsg = "";
        try {
          await runWindowsReleaseSmoke(
            {
              executable: exePath,
              expectedSha256: sha,
              bibcodeHomeParent: parentDir,
              timeoutMs: 10_000,
              allowElevatedFirewall: true,
              allowLiveWsl: false,
              jsonOut,
            },
            {
              platform: "win32",
              pathStyle: HOST_PATH_STYLE,
              lockDir,
              accountKey: "redact-user",
              assertNoRunning: () => undefined,
              snapshotDeepLink: () => () => undefined,
              runWhoamiGroups: () => ({ status: 0, stdout: "S-1-16-12288", stderr: "" }),
              powerShell: (script, env = {}) => {
                if (script.includes("Remove-NetFirewallRule")) {
                  const names = new Set((env.BIBCODE_FIREWALL_RULE_NAMES ?? "").split("|"));
                  rules = rules.filter((r) => !names.has(String(r.name)));
                  return { status: 0, stdout: "", stderr: "" };
                }
                return { status: 0, stdout: JSON.stringify(rules), stderr: "" };
              },
              launchDesktop: async () => ({
                pid: 9033,
                cdpPort: 9463,
                startedAtMs: 1_000,
                target: {
                  id: "main",
                  type: "page",
                  title: "BiBCode",
                  url: "http://tauri.localhost/",
                  webSocketDebuggerUrl: "ws://127.0.0.1:9463/devtools/page/main",
                },
                driver: leakDriver,
                getExitInfo: () => ({ exited: false, code: null, signal: null, exitedAtMs: null }),
                waitForExit: async () => ({ code: 0, signal: null, exitedAtMs: 2_000 }),
                shutdown: async () => ({ exitCode: 0, exitedAtMs: 2_000 }),
                dispose: async () => undefined,
              }),
              queryEvent1000: async () => [],
            },
          );
        } catch (err) {
          thrownMsg = err instanceof Error ? err.message : String(err);
        }

        expect(thrownMsg).not.toBe("");
        expect(thrownMsg).not.toContain("TEST-FIXTURE");
        expect(NodeFS.readFileSync(jsonOut, "utf8")).not.toContain("TEST-FIXTURE");
      }
    });

    it("[Finding 7] propagates taskkill errors/timeouts, requires confirmed exit in dispose(), and skips runRoot cleanup if process remains alive", async () => {
      // 1. taskkill status 1 and ETIMEDOUT must throw WindowsReleaseSmokeError.
      expect(() =>
        killWindowsProcessTree(1234, {
          spawnSync: () => ({
            pid: 1,
            output: [],
            stdout: "",
            stderr: "ERROR: Access is denied.",
            status: 1,
            signal: null,
          }),
        }),
      ).toThrow(WindowsReleaseSmokeError);

      expect(() =>
        killWindowsProcessTree(1234, {
          spawnSync: () => ({
            pid: 1,
            output: [],
            stdout: "",
            stderr: "",
            status: null,
            signal: "SIGKILL",
            error: Object.assign(new Error("taskkill timed out"), { code: "ETIMEDOUT" }),
          }),
        }),
      ).toThrow(WindowsReleaseSmokeError);

      // Exit 128 ("not found") is allowed ONLY when verified exited.
      expect(() =>
        killWindowsProcessTree(1234, {
          isPidExited: () => true,
          spawnSync: () => ({
            pid: 1,
            output: [],
            stdout: "",
            stderr: 'ERROR: The process "1234" not found.',
            status: 128,
            signal: null,
          }),
        }),
      ).not.toThrow();
      expect(() =>
        killWindowsProcessTree(1234, {
          isPidExited: () => false,
          spawnSync: () => ({
            pid: 1,
            output: [],
            stdout: "",
            stderr: 'ERROR: The process "1234" not found.',
            status: 128,
            signal: null,
          }),
        }),
      ).toThrow(WindowsReleaseSmokeError);

      // 2. session.dispose() throws when child remains alive past disposeTimeoutMs.
      const immortalChild = new NodeEvents.EventEmitter() as NodeEvents.EventEmitter & {
        pid: number;
        exitCode: number | null;
        signalCode: NodeJS.Signals | null;
        stdout: null;
        stderr: null;
      };
      immortalChild.pid = 7979;
      immortalChild.exitCode = null;
      immortalChild.signalCode = null;
      immortalChild.stdout = null;
      immortalChild.stderr = null;

      const immortalSession = await launchIsolatedShippedDesktop(
        {
          executable: VALID_EXE,
          bibcodeHome: String.raw`C:\smoke\run-immortal\bibcode-home`,
          webview2UserDataDir: String.raw`C:\smoke\run-immortal\webview2`,
          timeoutMs: 500,
        },
        {
          disposeTimeoutMs: 30,
          spawn: () => immortalChild as unknown as ReturnType<typeof NodeChildProcess.spawn>,
          discoverTarget: async ({ cdpPort }) => ({
            id: "main",
            type: "page",
            title: "BiBCode",
            url: "http://tauri.localhost/",
            webSocketDebuggerUrl: `ws://127.0.0.1:${String(cdpPort)}/devtools/page/main`,
          }),
          connectCdp: async () => ({
            page: {} as never,
            send: vi.fn(),
            evaluate: vi.fn(),
            waitFor: vi.fn(),
            click: vi.fn(),
            typeCharacter: vi.fn(),
            pressKey: vi.fn(),
            close: vi.fn(),
          }),
          killProcessTree: () => undefined,
        } as Parameters<typeof launchIsolatedShippedDesktop>[1] & { disposeTimeoutMs?: number },
      );
      await expect(immortalSession.dispose()).rejects.toThrow(WindowsReleaseSmokeError);

      // 3. runWindowsReleaseSmoke records dispose error and preserves runRoot when desktop remains alive.
      const parentDir = makeTempDir("bibcode-immortal-parent-");
      const lockDir = makeTempDir("bibcode-immortal-lock-");
      const exePath = NodePath.join(parentDir, "bibcode-desktop.exe");
      NodeFS.writeFileSync(exePath, "release-exe-fixture");
      const sha = NodeCrypto.createHash("sha256").update("release-exe-fixture").digest("hex");
      const jsonOut = NodePath.join(parentDir, "immortal-report.json");
      let capturedRunRoot = "";
      const okDriver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          } as T;
        }
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        return {
          settled: true,
          available: false,
          selectedValue: "unavailable",
          statusText: "WSL is unavailable.",
          errorText: "",
        } as T;
      });

      await expect(
        runWindowsReleaseSmoke(
          {
            executable: exePath,
            expectedSha256: sha,
            bibcodeHomeParent: parentDir,
            timeoutMs: 10_000,
            allowElevatedFirewall: false,
            allowLiveWsl: false,
            jsonOut,
          },
          {
            platform: "win32",
            pathStyle: HOST_PATH_STYLE,
            lockDir,
            accountKey: "immortal-user",
            assertNoRunning: () => undefined,
            snapshotDeepLink: () => () => undefined,
            launchDesktop: async (paths) => {
              capturedRunRoot = paths.runRoot;
              return {
                pid: 9034,
                cdpPort: 9464,
                startedAtMs: 1_000,
                target: {
                  id: "main",
                  type: "page",
                  title: "BiBCode",
                  url: "http://tauri.localhost/",
                  webSocketDebuggerUrl: "ws://127.0.0.1:9464/devtools/page/main",
                },
                driver: okDriver,
                getExitInfo: () => ({ exited: false, code: null, signal: null, exitedAtMs: null }),
                waitForExit: async () => new Promise(() => undefined),
                shutdown: async () => {
                  throw new WindowsReleaseSmokeError("WM_CLOSE timed out");
                },
                dispose: async () => {
                  throw new WindowsReleaseSmokeError("Desktop process PID 9034 remained alive");
                },
              };
            },
            queryEvent1000: async () => [],
          },
        ),
      ).rejects.toThrow(/remained alive/i);

      expect(NodeFS.existsSync(capturedRunRoot)).toBe(true);
      const immortalReport = JSON.parse(NodeFS.readFileSync(jsonOut, "utf8")) as {
        passed: boolean;
        teardownErrors?: ReadonlyArray<string>;
      };
      expect(immortalReport.passed).toBe(false);
      expect(immortalReport.teardownErrors?.some((e) => e.includes("remained alive"))).toBe(true);
    });

    it("[Finding 8] writes --json-out AFTER teardown and fails passed when restoreDeepLink or teardown throws", async () => {
      const parentDir = makeTempDir("bibcode-post-teardown-parent-");
      const lockDir = makeTempDir("bibcode-post-teardown-lock-");
      const exePath = NodePath.join(parentDir, "bibcode-desktop.exe");
      NodeFS.writeFileSync(exePath, "release-exe-fixture");
      const sha = NodeCrypto.createHash("sha256").update("release-exe-fixture").digest("hex");

      const okDriver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          } as T;
        }
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        return {
          settled: true,
          available: false,
          selectedValue: "unavailable",
          statusText: "WSL is unavailable.",
          errorText: "",
        } as T;
      });

      const runFixture = (throwOnRestore: boolean, outPath: string) => {
        let exited = false;
        return runWindowsReleaseSmoke(
          {
            executable: exePath,
            expectedSha256: sha,
            bibcodeHomeParent: parentDir,
            timeoutMs: 10_000,
            allowElevatedFirewall: false,
            allowLiveWsl: false,
            jsonOut: outPath,
          },
          {
            platform: "win32",
            pathStyle: HOST_PATH_STYLE,
            lockDir,
            accountKey: "post-teardown-user",
            assertNoRunning: () => undefined,
            snapshotDeepLink: () => () => {
              if (throwOnRestore) {
                throw new WindowsReleaseSmokeError("reg import failed on restore");
              }
            },
            launchDesktop: async () => ({
              pid: 9035,
              cdpPort: 9465,
              startedAtMs: 1_000,
              target: {
                id: "main",
                type: "page",
                title: "BiBCode",
                url: "http://tauri.localhost/",
                webSocketDebuggerUrl: "ws://127.0.0.1:9465/devtools/page/main",
              },
              driver: okDriver,
              getExitInfo: () => ({
                exited,
                code: exited ? 0 : null,
                signal: null,
                exitedAtMs: exited ? 2_000 : null,
              }),
              waitForExit: async () => ({ code: 0, signal: null, exitedAtMs: 2_000 }),
              shutdown: async () => {
                exited = true;
                return { exitCode: 0, exitedAtMs: 2_000 };
              },
              dispose: async () => undefined,
            }),
            queryEvent1000: async () => [],
          },
        );
      };

      const okJsonOut = NodePath.join(parentDir, "post-teardown-ok-report.json");
      const okReport = await runFixture(false, okJsonOut);
      expect(okReport.passed).toBe(true);
      expect(okReport.cleanShutdown.passed).toBe(true);
      expect(okReport.teardownErrors).toEqual([]);

      const jsonOut = NodePath.join(parentDir, "post-teardown-report.json");
      await expect(runFixture(true, jsonOut)).rejects.toThrow(/reg import failed on restore/);

      expect(NodeFS.existsSync(jsonOut)).toBe(true);
      const parsed = JSON.parse(NodeFS.readFileSync(jsonOut, "utf8")) as {
        passed: boolean;
        cleanShutdown: { passed: boolean };
        teardownErrors?: ReadonlyArray<string>;
      };
      expect(parsed.passed).toBe(false);
      expect(parsed.cleanShutdown.passed).toBe(true);
      expect(Array.isArray(parsed.teardownErrors)).toBe(true);
      expect(parsed.teardownErrors?.some((e) => e.includes("reg import failed on restore"))).toBe(
        true,
      );
    });

    it("[Finding 9] queries Event 1000 and writes --json-out when desktop crashes early before exposing CDP", async () => {
      const parentDir = makeTempDir("bibcode-early-crash-parent-");
      const lockDir = makeTempDir("bibcode-early-crash-lock-");
      const exePath = NodePath.join(parentDir, "bibcode-desktop.exe");
      NodeFS.writeFileSync(exePath, "release-exe-fixture");
      const sha = NodeCrypto.createHash("sha256").update("release-exe-fixture").digest("hex");
      const jsonOut = NodePath.join(parentDir, "early-crash-report.json");
      let event1000Called = false;

      await expect(
        runWindowsReleaseSmoke(
          {
            executable: exePath,
            expectedSha256: sha,
            bibcodeHomeParent: parentDir,
            timeoutMs: 5_000,
            allowElevatedFirewall: false,
            allowLiveWsl: false,
            jsonOut,
          },
          {
            platform: "win32",
            pathStyle: HOST_PATH_STYLE,
            lockDir,
            accountKey: "early-crash-user",
            assertNoRunning: () => undefined,
            snapshotDeepLink: () => () => undefined,
            launchDesktop: async (paths, launchOpts) =>
              await launchIsolatedShippedDesktop(
                {
                  executable: paths.executable,
                  bibcodeHome: paths.bibcodeHome,
                  webview2UserDataDir: paths.webview2UserDataDir,
                  timeoutMs: 1_000,
                },
                {
                  ...(launchOpts?.signal ? { signal: launchOpts.signal } : {}),
                  ...launchOpts,
                  discoverTarget: (discoverOpts) =>
                    discoverOwnedWebView2CdpTarget({
                      ...discoverOpts,
                      pollIntervalMs: 5,
                      queryOwnership: () => ({ listeningPids: [], processes: [] }),
                    }),
                  spawn: () => {
                    const child = new NodeEvents.EventEmitter() as NodeEvents.EventEmitter & {
                      pid: number;
                      exitCode: number | null;
                      signalCode: NodeJS.Signals | null;
                      stdout: null;
                      stderr: null;
                    };
                    child.pid = 9036;
                    child.exitCode = null;
                    child.signalCode = null;
                    child.stdout = null;
                    child.stderr = null;
                    setTimeout(() => {
                      child.exitCode = -1073741819;
                      child.emit("exit", -1073741819, null);
                    }, 10);
                    return child as unknown as ReturnType<typeof NodeChildProcess.spawn>;
                  },
                },
              ),
            queryEvent1000: async () => {
              event1000Called = true;
              return [
                {
                  timeCreatedIso: "2026-12-01T12:00:00.500Z",
                  timeCreatedMs: Date.now(),
                  providerName: "Application Error",
                  exceptionCode: "0xc0000005",
                  faultingProcessId: "0x234c",
                  faultingApplicationPath: exePath,
                  message: "Startup access violation",
                },
              ];
            },
          },
        ),
      ).rejects.toThrow(/exited before exposing WebView2 CDP/i);

      expect(event1000Called).toBe(true);
      expect(NodeFS.existsSync(jsonOut)).toBe(true);
      const report = JSON.parse(NodeFS.readFileSync(jsonOut, "utf8")) as {
        passed: boolean;
        event1000CanonicalCrashCount: number;
        event1000Crashes: ReadonlyArray<{ exceptionCode: string }>;
      };
      expect(report.passed).toBe(false);
      expect(report.event1000CanonicalCrashCount).toBe(1);
      expect(report.event1000Crashes[0]?.exceptionCode).toBe("0xc0000005");
    });

    it("[Finding 10] rejects relocated default profile junctions such as .bibcode -> D:\\current-data", () => {
      const fakeEnv = {
        USERPROFILE: String.raw`C:\Users\test-user`,
        LOCALAPPDATA: String.raw`C:\Users\test-user\AppData\Local`,
        APPDATA: String.raw`C:\Users\test-user\AppData\Roaming`,
      };
      const relocatedFs = makeInMemorySmokeFs({
        existingPaths: new Set([
          String.raw`C:\Users\test-user\.bibcode`,
          String.raw`C:\Users\test-user\AppData\Local\BiBCode`,
          String.raw`C:\Users\test-user\AppData\Roaming\BiBCode`,
        ]),
        realpaths: new Map([
          [String.raw`C:\Users\test-user\.bibcode`, String.raw`D:\current-data`],
          [String.raw`C:\Users\test-user\AppData\Local\BiBCode`, String.raw`D:\local-bibcode`],
          [String.raw`C:\Users\test-user\AppData\Roaming\BiBCode`, String.raw`D:\roaming-bibcode`],
        ]),
      });

      for (const badHome of [
        String.raw`D:\current-data`,
        String.raw`D:\current-data\sub`,
        String.raw`D:\local-bibcode`,
        String.raw`D:\roaming-bibcode`,
      ]) {
        expect(() =>
          assertSafeIsolatedSmokePaths(
            { executable: VALID_EXE, bibcodeHomeParent: badHome },
            { env: fakeEnv, homedir: fakeEnv.USERPROFILE, fs: relocatedFs },
          ),
        ).toThrow(WindowsReleaseSmokeError);
      }
    });

    it("[Finding 11] fails on a no-op SSH Refresh button and passes with accurate hostCount on real discovery", async () => {
      const makeShareAndWslStub = (expr: string): unknown | undefined => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          };
        }
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          };
        }
        if (expr.includes("inspectWslSettings")) {
          return {
            settled: true,
            available: false,
            selectedValue: "unavailable",
            statusText: "WSL is unavailable.",
            errorText: "",
          };
        }
        return undefined;
      };

      // (a) No-op Refresh button (even with pre-existing empty state text) MUST FAIL!
      const noopDom = createFakeDomHarness();
      const noopRefresh = noopDom.el({ tag: "button", text: "Refresh" });
      noopDom.body.appendChild(
        noopDom.el({ tag: "button", attrs: { "aria-label": "Add Server" } }),
      );
      noopDom.body.appendChild(
        noopDom.el({
          tag: "div",
          attrs: { role: "dialog" },
          children: [
            noopDom.el({ tag: "button", text: "SSH" }),
            noopDom.el({
              tag: "div",
              className: "overflow-hidden",
              children: [
                noopDom.el({
                  tag: "div",
                  children: [noopDom.el({ tag: "p", text: "Suggested hosts" }), noopRefresh],
                }),
                noopDom.el({ tag: "p", text: "No new SSH hosts were discovered." }),
              ],
            }),
          ],
        }),
      );
      const noopDriver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        const stub = makeShareAndWslStub(expr);
        if (stub !== undefined) return stub as T;
        return await noopDom.evaluate<T>(expr);
      });
      const noopRes = await runWindowsReleaseSmokeScenarios(noopDriver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: false,
        stepTimeoutMs: 250,
        reserveRefusedPort: async () => 54331,
      });
      expect(noopRes.scenarios.find((s) => s.id === "native-ssh-initiation")?.status).toBe(
        "failed",
      );

      // (b) Real discovery transitioning loading -> 0 hosts ("No new SSH hosts were discovered.") MUST PASS with hostCount: 0!
      const zeroDom = createFakeDomHarness();
      const zeroListBody = zeroDom.el({ tag: "div" });
      const zeroSpinner = zeroDom.el({ tag: "span", className: "size-3" });
      const zeroRefresh = zeroDom.el({
        tag: "button",
        text: "Refresh",
        children: [zeroSpinner],
        onClick: (btn) => {
          btn.disabled = true;
          zeroSpinner.className = "size-3 animate-spin";
          zeroDom.notify();
          setTimeout(() => {
            btn.disabled = false;
            zeroSpinner.className = "size-3";
            zeroListBody.replaceChildren(
              zeroDom.el({ tag: "p", text: "No new SSH hosts were discovered." }),
            );
          }, 15);
        },
      });
      zeroDom.body.appendChild(
        zeroDom.el({ tag: "button", attrs: { "aria-label": "Add Server" } }),
      );
      zeroDom.body.appendChild(
        zeroDom.el({
          tag: "div",
          attrs: { role: "dialog" },
          children: [
            zeroDom.el({ tag: "button", text: "SSH" }),
            zeroDom.el({
              tag: "div",
              className: "overflow-hidden",
              children: [
                zeroDom.el({
                  tag: "div",
                  children: [zeroDom.el({ tag: "p", text: "Suggested hosts" }), zeroRefresh],
                }),
                zeroListBody,
              ],
            }),
          ],
        }),
      );
      let observedZeroDiscovery: { settled: boolean; hostCount: number } | undefined;
      const zeroDriver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        const stub = makeShareAndWslStub(expr);
        if (stub !== undefined) return stub as T;
        const out = await zeroDom.evaluate<T>(expr);
        if (expr.includes("discoverSshHosts")) {
          observedZeroDiscovery = out as { settled: boolean; hostCount: number };
        }
        return out;
      });
      const zeroRes = await runWindowsReleaseSmokeScenarios(zeroDriver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: false,
        stepTimeoutMs: 400,
        reserveRefusedPort: async () => 54332,
      });
      expect(zeroRes.scenarios.find((s) => s.id === "native-ssh-initiation")?.status).toBe(
        "passed",
      );
      expect(observedZeroDiscovery).toEqual({ settled: true, hostCount: 0 });

      // (c) Real discovery returning 2 hosts reports hostCount: 2 (excluding manual w-full button).
      const hostsDom = createFakeDomHarness();
      const hostsListBody = hostsDom.el({ tag: "div" });
      const hostsRefresh = hostsDom.el({
        tag: "button",
        text: "Refresh",
        onClick: (btn) => {
          btn.disabled = true;
          hostsDom.notify();
          setTimeout(() => {
            btn.disabled = false;
            hostsListBody.replaceChildren(
              hostsDom.el({
                tag: "div",
                children: [
                  hostsDom.el({ tag: "h3", text: "devbox-1" }),
                  hostsDom.el({ tag: "button", text: "Add environment" }),
                ],
              }),
              hostsDom.el({
                tag: "div",
                children: [
                  hostsDom.el({ tag: "h3", text: "devbox-2" }),
                  hostsDom.el({ tag: "button", text: "Add environment" }),
                ],
              }),
            );
          }, 15);
        },
      });
      hostsDom.body.appendChild(
        hostsDom.el({ tag: "button", attrs: { "aria-label": "Add Server" } }),
      );
      hostsDom.body.appendChild(
        hostsDom.el({
          tag: "div",
          attrs: { role: "dialog" },
          children: [
            hostsDom.el({ tag: "button", text: "SSH" }),
            hostsDom.el({ tag: "button", className: "w-full", text: "Add environment" }),
            hostsDom.el({
              tag: "div",
              className: "overflow-hidden",
              children: [
                hostsDom.el({
                  tag: "div",
                  children: [hostsDom.el({ tag: "p", text: "Suggested hosts" }), hostsRefresh],
                }),
                hostsListBody,
              ],
            }),
          ],
        }),
      );
      let observedTwoDiscovery: { settled: boolean; hostCount: number } | undefined;
      const hostsDriver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        const stub = makeShareAndWslStub(expr);
        if (stub !== undefined) return stub as T;
        const out = await hostsDom.evaluate<T>(expr);
        if (expr.includes("discoverSshHosts")) {
          observedTwoDiscovery = out as { settled: boolean; hostCount: number };
        }
        return out;
      });
      const hostsRes = await runWindowsReleaseSmokeScenarios(hostsDriver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: false,
        stepTimeoutMs: 400,
        reserveRefusedPort: async () => 54333,
      });
      expect(hostsRes.scenarios.find((s) => s.id === "native-ssh-initiation")?.status).toBe(
        "passed",
      );
      expect(observedTwoDiscovery).toEqual({ settled: true, hostCount: 2 });
    });

    it("[Finding 12] rejects generic IPC/transport timeout errors like 'Desktop IPC transport timed out' in assertNativeSshBridgeError", async () => {
      for (const nonSshErr of [
        "Desktop IPC transport timed out",
        "IPC channel closed",
        "Desktop IPC 127.0.0.1 channel closed",
        "127.0.0.1:54322 timed out",
        "invoke failed on desktop_bridge",
      ]) {
        const driver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
          if (expr.includes("openShareThisHost")) {
            return {
              settled: true,
              addressOptions: ["192.168.1.50"],
              exposureText: "Limited to this machine.",
            } as T;
          }
          if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
          if (expr.includes("submitManualSsh")) {
            return { errorText: nonSshErr, dialogClosed: true } as T;
          }
          return {
            settled: true,
            available: false,
            selectedValue: "unavailable",
            statusText: "WSL is unavailable.",
            errorText: "",
          } as T;
        });
        const res = await runWindowsReleaseSmokeScenarios(driver, {
          executable: VALID_EXE,
          executableSha256: "a".repeat(64),
          allowElevatedFirewall: false,
          allowLiveWsl: false,
          reserveRefusedPort: async () => 54322,
        });
        expect(res.scenarios.find((s) => s.id === "native-ssh-initiation")?.status).toBe("failed");
      }
    });

    it("[Finding 13] fails toggleWslOff when disabling WSL turns the settings row into a state-load error", async () => {
      const dom = createFakeDomHarness();
      const linuxBin = String.raw`C:\ci-build\target\x86_64-unknown-linux-gnu\release\bibcode`;
      const rowContent = dom.el({ tag: "div" });
      const wslRow = dom.el({
        tag: "div",
        className: "border-t border-border/60",
        children: [rowContent],
      });
      const trigger = dom.el({
        tag: "button",
        attrs: { "aria-label": "WSL backend" },
        text: "Off",
        onClick: () => {
          dom.body.appendChild(
            dom.el({
              tag: "div",
              attrs: { role: "option" },
              text: "Ubuntu (default)",
              onClick: () => {
                trigger.textContent = "Ubuntu";
                dom.body.appendChild(
                  dom.el({
                    tag: "button",
                    text: "Use only WSL",
                    onClick: () => {
                      rowContent.replaceChildren(
                        dom.el({ tag: "h3", text: "WSL backend" }),
                        trigger,
                        dom.el({
                          tag: "span",
                          attrs: {
                            role: "switch",
                            "aria-label": "Run WSL only",
                            "aria-checked": "true",
                            "data-checked": "",
                          },
                        }),
                      );
                    },
                  }),
                );
              },
            }),
          );
          dom.body.appendChild(
            dom.el({
              tag: "div",
              attrs: { role: "option" },
              text: "Off",
              onClick: () => {
                dom.body.appendChild(
                  dom.el({
                    tag: "button",
                    text: "Switch to Windows",
                    onClick: () => {
                      // Simulate failure: Run WSL only disappears, trigger disappears, and error state renders!
                      rowContent.replaceChildren(
                        dom.el({ tag: "h3", text: "WSL backend" }),
                        dom.el({ tag: "p", text: "Couldn't load the WSL backend state." }),
                        dom.el({
                          tag: "span",
                          attrs: { role: "alert" },
                          className: "block text-destructive",
                          text: "WSL backend state unavailable",
                        }),
                      );
                    },
                  }),
                );
              },
            }),
          );
        },
      });
      rowContent.replaceChildren(dom.el({ tag: "h3", text: "WSL backend" }), trigger);
      dom.body.appendChild(wslRow);

      const driver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          } as T;
        }
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        if (expr.includes("inspectWslSettings")) {
          return {
            settled: true,
            available: true,
            selectedValue: "Off",
            statusText: "WSL backend",
            errorText: "",
          } as T;
        }
        return await dom.evaluate<T>(expr);
      });

      const res = await runWindowsReleaseSmokeScenarios(driver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: true,
        backendPort: 45130,
        stepTimeoutMs: 300,
        cwd: String.raw`C:\ci-build`,
        env: {},
        fileExists: (candidate) => candidate === linuxBin,
        powerShell: () => ({ status: 0, stdout: "[]", stderr: "" }),
        verifyWslPrimaryBackendReady: async () => undefined,
        wslRunner: (args) => {
          if (args[0] === "-l") {
            return { status: 0, stdout: "  NAME STATE VERSION\n* Ubuntu Running 2\n", stderr: "" };
          }
          if (args.includes("wslpath")) {
            return {
              status: 0,
              stdout: "/mnt/c/ci-build/target/x86_64-unknown-linux-gnu/release/bibcode\n",
              stderr: "",
            };
          }
          if (args.includes("test")) return { status: 0, stdout: "", stderr: "" };
          if (args.includes("env")) {
            return {
              status: 0,
              stdout: "HOME=/home/test-user\nBIBCODE_HOME=/tmp/bibcode-smoke-wsl-1\n",
              stderr: "",
            };
          }
          return { status: 1, stdout: "", stderr: "unexpected" };
        },
      });
      const wslLive = res.scenarios.find((s) => s.id === "wsl-live-restart");
      expect(wslLive?.status).toBe("failed");
      expect(wslLive?.error).toMatch(/error|state/i);
    });

    it("[Finding 14] records wsl-live-restart as unavailable when wsl.exe prerequisite probe times out (ETIMEDOUT)", async () => {
      const linuxBin = String.raw`C:\ci-build\target\x86_64-unknown-linux-gnu\release\bibcode`;
      const driver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          } as T;
        }
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        return {
          settled: true,
          available: true,
          selectedValue: "Off",
          statusText: "WSL backend",
          errorText: "",
        } as T;
      });

      const res = await runWindowsReleaseSmokeScenarios(driver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: true,
        cwd: String.raw`C:\ci-build`,
        env: {},
        fileExists: (candidate) => candidate === linuxBin,
        wslRunner: () => {
          throw new WindowsReleaseSmokeError(
            "Host command wsl.exe -l -v timed out after 15000 ms (signal=SIGKILL).",
          );
        },
      });

      expect(res.hasFailures).toBe(false);
      const wslLive = res.scenarios.find((s) => s.id === "wsl-live-restart");
      expect(wslLive?.status).toBe("unavailable");
      expect(wslLive?.evidenceClass).toBe("unavailable");
      expect(wslLive?.unavailableReason).toMatch(/WSL prerequisite probe failed/i);
    });

    it("[Finding 15] rejects IPv4-mapped loopback, IPv6 unspecified, and *.localhost URLs in assertNonLoopbackHttpUrl", async () => {
      for (const badWideUrl of [
        "http://[::ffff:127.0.0.1]/pair",
        "http://[::ffff:7f00:1]/pair",
        "http://[::]/pair",
        "http://[0:0:0:0:0:0:0:0]/pair",
        "http://[0:0:0:0:0:0:0:1]/pair",
        "http://[::ffff:0.0.0.0]/pair",
        "http://[::ffff:0:1]/pair",
        "http://sub.localhost/pair",
        "http://0.0.0.0/pair",
      ]) {
        let rules: Array<Record<string, unknown>> = [];
        const badUrlDriver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
          if (expr.includes("openShareThisHost")) {
            return {
              settled: true,
              addressOptions: ["192.168.1.50"],
              exposureText: "Limited to this machine.",
            } as T;
          }
          if (expr.includes("precheckGenerateWideOffer")) {
            return { ready: true } as T;
          }
          if (expr.includes("generateWideOffer")) {
            rules = [
              {
                name: "{bad-ip-rule}",
                displayName: "BiBCode Remote Access",
                direction: "Inbound",
                action: "Allow",
                enabled: "True",
                profile: "Domain, Private",
                protocol: "TCP",
                program: VALID_EXE,
              },
            ];
            return {
              pairingCode: "bibcode://pair?code=TEST1234",
              browserUrl: badWideUrl,
              exposureText: "Reachable at http://192.168.1.50:3773/",
            } as T;
          }
          if (expr.includes("revokeGeneratedOffer")) {
            rules = [];
            return { revoked: true, offerVisible: false } as T;
          }
          if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
          if (expr.includes("submitManualSsh")) {
            return {
              errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
              dialogClosed: true,
            } as T;
          }
          return {
            settled: true,
            available: false,
            selectedValue: "unavailable",
            statusText: "WSL is unavailable.",
            errorText: "",
          } as T;
        });

        const res = await runWindowsReleaseSmokeScenarios(badUrlDriver, {
          executable: VALID_EXE,
          executableSha256: "a".repeat(64),
          allowElevatedFirewall: true,
          allowLiveWsl: false,
          runWhoamiGroups: () => ({ status: 0, stdout: "S-1-16-12288", stderr: "" }),
          powerShell: (script, env = {}) => {
            if (script.includes("Remove-NetFirewallRule")) {
              const names = new Set((env.BIBCODE_FIREWALL_RULE_NAMES ?? "").split("|"));
              rules = rules.filter((r) => !names.has(String(r.name)));
              return { status: 0, stdout: "", stderr: "" };
            }
            return { status: 0, stdout: JSON.stringify(rules), stderr: "" };
          },
        });
        const elevated = res.scenarios.find((s) => s.id === "elevated-generate-firewall");
        expect(elevated?.status).toBe("failed");
        expect(elevated?.error).toMatch(/non-loopback/i);
      }
    });

    it("[Finding 16] preserves SmokeInterruptedError and CLI exit code 130/143 when teardown also fails during interruption", async () => {
      const parentDir = makeTempDir("bibcode-sig-teardown-parent-");
      const lockDir = makeTempDir("bibcode-sig-teardown-lock-");
      const exePath = NodePath.join(parentDir, "bibcode-desktop.exe");
      NodeFS.writeFileSync(exePath, "release-exe-fixture");
      const sha = NodeCrypto.createHash("sha256").update("release-exe-fixture").digest("hex");

      for (const [sig, expectedCode] of [
        ["SIGINT", 130],
        ["SIGTERM", 143],
      ] as const) {
        const signals = new NodeEvents.EventEmitter();
        const hangingDriver = makeDomBackedDriver(
          <T = unknown>() =>
            new Promise<T>(() => {
              setTimeout(() => signals.emit(sig), 10);
            }),
        );

        let caughtError: unknown;
        try {
          await runWindowsReleaseSmoke(
            {
              executable: exePath,
              expectedSha256: sha,
              bibcodeHomeParent: parentDir,
              timeoutMs: 10_000,
              allowElevatedFirewall: false,
              allowLiveWsl: false,
            },
            {
              platform: "win32",
              pathStyle: HOST_PATH_STYLE,
              lockDir,
              accountKey: `sig-td-${sig.toLowerCase()}`,
              assertNoRunning: () => undefined,
              snapshotDeepLink: () => () => {
                throw new WindowsReleaseSmokeError("restore failed during signal");
              },
              signalSource: signals,
              launchDesktop: async () => ({
                pid: 9037,
                cdpPort: 9467,
                startedAtMs: 1_000,
                target: {
                  id: "main",
                  type: "page",
                  title: "BiBCode",
                  url: "http://tauri.localhost/",
                  webSocketDebuggerUrl: "ws://127.0.0.1:9467/devtools/page/main",
                },
                driver: hangingDriver,
                getExitInfo: () => ({ exited: false, code: null, signal: null, exitedAtMs: null }),
                waitForExit: async () => new Promise(() => undefined),
                shutdown: async () => ({ exitCode: 0, exitedAtMs: 2_000 }),
                dispose: async () => undefined,
              }),
            },
          );
        } catch (err) {
          caughtError = err;
        }

        expect(caughtError).toBeInstanceOf(SmokeInterruptedError);
        expect((caughtError as SmokeInterruptedError).signal).toBe(sig);
        expect((caughtError as Error).message).toContain("restore failed during signal");

        const prevExitCode = process.exitCode;
        try {
          process.exitCode = undefined;
          await runWindowsReleaseSmokeMain(true, ["--executable", VALID_EXE], {
            runSmoke: async () => {
              throw caughtError;
            },
          });
          expect(process.exitCode).toBe(expectedCode);
        } finally {
          process.exitCode = prevExitCode;
        }
      }
    });
  });

  describe("Phase 3 surgical pass regression tests (Fixes 1-9)", () => {
    it("[Fix 1] uses exclusive .recover guard so 3-contender interleaving leaves only one live holder", () => {
      const lockDir = makeTempDir("bibcode-fix1-lock-");
      const deadPid = 999_992;
      const stale = acquireSmokeAccountLock({
        lockDir,
        accountKey: "fix1-user",
        pid: deadPid,
      });
      const lockPath = stale.lockPath;
      const recoverPath = `${lockPath}.recover`;

      let contenderB: ReturnType<typeof acquireSmokeAccountLock> | undefined;
      let contenderBError: unknown;
      let contenderCError: unknown;
      let sawRecoverOnDiskDuringA = false;
      let aChecks = 0;

      expect(() =>
        acquireSmokeAccountLock({
          lockDir,
          accountKey: "fix1-user",
          pid: 101,
          isPidAlive: (pid) => {
            aChecks += 1;
            if (aChecks === 1) {
              // A pauses right after initial read of stale deadPid; B acquires cleanly.
              try {
                contenderB = acquireSmokeAccountLock({
                  lockDir,
                  accountKey: "fix1-user",
                  pid: 202,
                  isPidAlive: (otherPid) => otherPid !== deadPid,
                });
              } catch (err) {
                contenderBError = err;
              }
              return false;
            }
            if (aChecks === 2) {
              // A holds .recover while re-reading lockPath; C attempts during A's recovery.
              sawRecoverOnDiskDuringA = NodeFS.existsSync(recoverPath);
              try {
                acquireSmokeAccountLock({
                  lockDir,
                  accountKey: "fix1-user",
                  pid: 303,
                  isPidAlive: (otherPid) => otherPid === 101,
                });
                contenderCError = new Error("Contender C unexpectedly acquired lock");
              } catch (err) {
                contenderCError = err;
              }
              return pid !== deadPid;
            }
            return pid !== deadPid;
          },
        }),
      ).toThrow(/holds lock/i);

      expect(contenderBError).toBeUndefined();
      expect(contenderB).toBeDefined();
      expect(sawRecoverOnDiskDuringA).toBe(true);
      expect(contenderCError).toBeInstanceOf(WindowsReleaseSmokeError);
      expect(NodeFS.existsSync(recoverPath)).toBe(false);
      expect(NodeFS.existsSync(lockPath)).toBe(true);
      const holder = JSON.parse(NodeFS.readFileSync(lockPath, "utf8")) as { pid: number };
      expect(holder.pid).toBe(202);

      contenderB!.release();
      expect(NodeFS.existsSync(lockPath)).toBe(false);

      // Also verify that when A already holds .recover while lockPath still holds deadPid, C fails closed immediately.
      acquireSmokeAccountLock({ lockDir, accountKey: "fix1-recover-excl", pid: deadPid });
      let cDuringRecoverErr: unknown;
      let a2Checks = 0;
      const a2 = acquireSmokeAccountLock({
        lockDir,
        accountKey: "fix1-recover-excl",
        pid: 404,
        isPidAlive: () => {
          a2Checks += 1;
          if (a2Checks === 2) {
            try {
              acquireSmokeAccountLock({
                lockDir,
                accountKey: "fix1-recover-excl",
                pid: 505,
                isPidAlive: (otherPid) => otherPid !== deadPid,
              });
              cDuringRecoverErr = new Error("Contender C bypassed .recover lock");
            } catch (err) {
              cDuringRecoverErr = err;
            }
          }
          return false;
        },
      });
      expect(cDuringRecoverErr).toBeInstanceOf(WindowsReleaseSmokeError);
      expect((JSON.parse(NodeFS.readFileSync(a2.lockPath, "utf8")) as { pid: number }).pid).toBe(
        404,
      );
      expect(NodeFS.existsSync(`${a2.lockPath}.recover`)).toBe(false);
      a2.release();
    });

    it("[Fix 2] does not delete pre-existing same-executable firewall rule when second preflight refuses before elevated Generate", async () => {
      const parentDir = makeTempDir("bibcode-fix2-parent-");
      const lockDir = makeTempDir("bibcode-fix2-lock-");
      const exePath = NodePath.join(parentDir, "bibcode-desktop.exe");
      NodeFS.writeFileSync(exePath, "release-exe-fixture");
      const sha = NodeCrypto.createHash("sha256").update("release-exe-fixture").digest("hex");
      const canonicalExe =
        HOST_PATH_STYLE === "win32"
          ? NodeFS.realpathSync.native(exePath)
          : NodeFS.realpathSync(exePath);

      const driver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          } as T;
        }
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        return {
          settled: true,
          available: false,
          selectedValue: "unavailable",
          statusText: "WSL is unavailable.",
          errorText: "",
        } as T;
      });
      let queryCalls = 0;
      const removeCalls: string[] = [];
      let liveRules: Array<Record<string, unknown>> = [];

      await expect(
        runWindowsReleaseSmoke(
          {
            executable: exePath,
            expectedSha256: sha,
            bibcodeHomeParent: parentDir,
            timeoutMs: 10_000,
            allowElevatedFirewall: true,
            allowLiveWsl: false,
          },
          {
            platform: "win32",
            pathStyle: HOST_PATH_STYLE,
            lockDir,
            accountKey: "fix2-user",
            assertNoRunning: () => undefined,
            snapshotDeepLink: () => () => undefined,
            runWhoamiGroups: () => ({ status: 0, stdout: "S-1-16-12288", stderr: "" }),
            powerShell: (script, env = {}) => {
              if (script.includes("Remove-NetFirewallRule")) {
                const names = new Set((env.BIBCODE_FIREWALL_RULE_NAMES ?? "").split("|"));
                for (const name of names) {
                  if (name) removeCalls.push(name);
                }
                liveRules = liveRules.filter((r) => !names.has(String(r.name)));
                return { status: 0, stdout: "", stderr: "" };
              }
              queryCalls += 1;
              if (queryCalls === 2) {
                liveRules = [
                  {
                    name: "{preexisting-same-exe}",
                    displayName: "BiBCode Remote Access",
                    direction: "Inbound",
                    action: "Allow",
                    enabled: "True",
                    profile: "Domain, Private",
                    protocol: "TCP",
                    program: canonicalExe,
                  },
                ];
              }
              return {
                status: 0,
                stdout: JSON.stringify(liveRules),
                stderr: "",
              };
            },
            launchDesktop: async () => ({
              pid: 9102,
              cdpPort: 9472,
              startedAtMs: 1_000,
              target: {
                id: "main",
                type: "page",
                title: "BiBCode",
                url: "http://tauri.localhost/",
                webSocketDebuggerUrl: "ws://127.0.0.1:9472/devtools/page/main",
              },
              driver,
              getExitInfo: () => ({ exited: false, code: null, signal: null, exitedAtMs: null }),
              waitForExit: async () => ({ code: 0, signal: null, exitedAtMs: 2_000 }),
              shutdown: async () => ({ exitCode: 0, exitedAtMs: 2_000 }),
              dispose: async () => undefined,
            }),
            queryEvent1000: async () => [],
          },
        ),
      ).rejects.toThrow(/already exists/i);

      expect(queryCalls).toBe(3);
      expect(removeCalls).toEqual([]);
      expect(liveRules).toHaveLength(1);
    });

    it("[Fix 3] keeps SIGINT/SIGTERM listeners through teardown, finishes restoreDeepLink and lock release on teardown SIGINT, and exits 130", async () => {
      const parentDir = makeTempDir("bibcode-fix3-parent-");
      const lockDir = makeTempDir("bibcode-fix3-lock-");
      const exePath = NodePath.join(parentDir, "bibcode-desktop.exe");
      NodeFS.writeFileSync(exePath, "release-exe-fixture");
      const sha = NodeCrypto.createHash("sha256").update("release-exe-fixture").digest("hex");
      const signals = new NodeEvents.EventEmitter();
      const lockPath = NodePath.join(lockDir, "bibcode-windows-release-smoke-fix3-user.lock");

      let listenerCountDuringQuery = 0;
      let listenerCountDuringRestore = 0;
      let restoreFinished = false;
      let lockExistedDuringRestore = false;
      let caughtError: unknown;

      try {
        await runWindowsReleaseSmoke(
          {
            executable: exePath,
            expectedSha256: sha,
            bibcodeHomeParent: parentDir,
            timeoutMs: 5_000,
            allowElevatedFirewall: false,
            allowLiveWsl: false,
          },
          {
            platform: "win32",
            pathStyle: HOST_PATH_STYLE,
            lockDir,
            accountKey: "fix3-user",
            assertNoRunning: () => undefined,
            snapshotDeepLink: () => () => {
              listenerCountDuringRestore = signals.listenerCount("SIGINT");
              lockExistedDuringRestore = NodeFS.existsSync(lockPath);
              signals.emit("SIGINT");
              restoreFinished = true;
            },
            signalSource: signals,
            launchDesktop: async (paths, launchOpts) =>
              await launchIsolatedShippedDesktop(
                {
                  executable: paths.executable,
                  bibcodeHome: paths.bibcodeHome,
                  webview2UserDataDir: paths.webview2UserDataDir,
                  timeoutMs: 1_000,
                },
                {
                  ...launchOpts,
                  discoverTarget: (discoverOpts) =>
                    discoverOwnedWebView2CdpTarget({
                      ...discoverOpts,
                      pollIntervalMs: 5,
                      queryOwnership: () => ({ listeningPids: [], processes: [] }),
                    }),
                  spawn: () => {
                    const child = new NodeEvents.EventEmitter() as NodeEvents.EventEmitter & {
                      pid: number;
                      exitCode: number | null;
                      signalCode: NodeJS.Signals | null;
                      stdout: null;
                      stderr: null;
                    };
                    child.pid = 9103;
                    child.exitCode = null;
                    child.signalCode = null;
                    child.stdout = null;
                    child.stderr = null;
                    setTimeout(() => {
                      child.exitCode = -1073741571;
                      child.emit("exit", -1073741571, null);
                    }, 10);
                    return child as unknown as ReturnType<typeof NodeChildProcess.spawn>;
                  },
                },
              ),
            queryEvent1000: async () => {
              listenerCountDuringQuery = signals.listenerCount("SIGINT");
              return [];
            },
          },
        );
      } catch (err) {
        caughtError = err;
      }

      expect(listenerCountDuringQuery).toBeGreaterThan(0);
      expect(listenerCountDuringRestore).toBeGreaterThan(0);
      expect(lockExistedDuringRestore).toBe(true);
      expect(restoreFinished).toBe(true);
      expect(NodeFS.existsSync(lockPath)).toBe(false);
      expect(signals.listenerCount("SIGINT")).toBe(0);
      expect(signals.listenerCount("SIGTERM")).toBe(0);
      expect(caughtError).toBeInstanceOf(SmokeInterruptedError);
      expect((caughtError as SmokeInterruptedError).signal).toBe("SIGINT");

      const prevExitCode = process.exitCode;
      try {
        process.exitCode = undefined;
        await runWindowsReleaseSmokeMain(true, ["--executable", VALID_EXE], {
          runSmoke: async () => {
            throw caughtError;
          },
        });
        expect(process.exitCode).toBe(130);
      } finally {
        process.exitCode = prevExitCode;
      }
    });

    it("[Fix 4] canonicalizes UNC APPDATA/LOCALAPPDATA/USERPROFILE protected roots against mapped drives", () => {
      const uncEnv = {
        USERPROFILE: String.raw`\\fileserver\profiles\test-user`,
        LOCALAPPDATA: String.raw`\\fileserver\profiles\test-user\AppData\Local`,
        APPDATA: String.raw`\\fileserver\profiles\test-user\AppData\Roaming`,
      };
      const uncFs = makeInMemorySmokeFs({
        existingPaths: new Set([
          String.raw`\\fileserver\profiles\test-user\AppData\Roaming\BiBCode`,
          String.raw`\\fileserver\profiles\test-user\AppData\Local\BiBCode`,
          String.raw`\\fileserver\profiles\test-user\.bibcode`,
        ]),
        realpaths: new Map([
          [
            String.raw`\\fileserver\profiles\test-user\AppData\Roaming\BiBCode`,
            String.raw`Z:\current-data`,
          ],
          [
            String.raw`\\fileserver\profiles\test-user\AppData\Local\BiBCode`,
            String.raw`Z:\local-data`,
          ],
          [String.raw`\\fileserver\profiles\test-user\.bibcode`, String.raw`Z:\user-dot-bibcode`],
        ]),
      });

      for (const badHome of [
        String.raw`Z:\current-data`,
        String.raw`Z:\current-data\sub`,
        String.raw`Z:\local-data`,
        String.raw`Z:\user-dot-bibcode`,
      ]) {
        expect(() =>
          assertSafeIsolatedSmokePaths(
            { executable: VALID_EXE, bibcodeHomeParent: badHome },
            { env: uncEnv, homedir: uncEnv.USERPROFILE, fs: uncFs },
          ),
        ).toThrow(WindowsReleaseSmokeError);
      }

      expect(() =>
        assertSafeIsolatedSmokePaths(
          {
            executable: String.raw`Z:\local-data\bibcode-desktop.exe`,
            bibcodeHomeParent: String.raw`C:\smoke-parent`,
          },
          { env: uncEnv, homedir: uncEnv.USERPROFILE, fs: uncFs },
        ),
      ).toThrow(WindowsReleaseSmokeError);
    });

    it("[Fix 5] preserves SmokeInterruptedError and exits 130/143 when SIGINT or SIGTERM aborts connectCdp", async () => {
      const parentDir = makeTempDir("bibcode-fix5-parent-");
      const lockDir = makeTempDir("bibcode-fix5-lock-");
      const exePath = NodePath.join(parentDir, "bibcode-desktop.exe");
      NodeFS.writeFileSync(exePath, "release-exe-fixture");
      const sha = NodeCrypto.createHash("sha256").update("release-exe-fixture").digest("hex");

      for (const [sig, expectedCode] of [
        ["SIGINT", 130],
        ["SIGTERM", 143],
      ] as const) {
        const controller = new AbortController();
        let killedTree = false;
        let connectSignalAborted = false;

        let directChild:
          | (NodeEvents.EventEmitter & {
              pid: number;
              exitCode: number | null;
              signalCode: NodeJS.Signals | null;
              stdout: null;
              stderr: null;
            })
          | undefined;
        let caughtDirect: unknown;
        try {
          await launchIsolatedShippedDesktop(
            {
              executable: VALID_EXE,
              bibcodeHome: String.raw`C:\smoke\fix5\bibcode-home`,
              webview2UserDataDir: String.raw`C:\smoke\fix5\webview2`,
              timeoutMs: 5_000,
            },
            {
              signal: controller.signal,
              spawn: () => {
                const child = new NodeEvents.EventEmitter() as NodeEvents.EventEmitter & {
                  pid: number;
                  exitCode: number | null;
                  signalCode: NodeJS.Signals | null;
                  stdout: null;
                  stderr: null;
                };
                child.pid = 9105;
                child.exitCode = null;
                child.signalCode = null;
                child.stdout = null;
                child.stderr = null;
                directChild = child;
                return child as unknown as ReturnType<typeof NodeChildProcess.spawn>;
              },
              discoverTarget: async ({ cdpPort }) => ({
                id: "main",
                type: "page",
                title: "BiBCode",
                url: "http://tauri.localhost/",
                webSocketDebuggerUrl: `ws://127.0.0.1:${String(cdpPort)}/devtools/page/main`,
              }),
              connectCdp: async (_url, opts) =>
                await new Promise((_resolve, reject) => {
                  (opts as { signal?: AbortSignal } | undefined)?.signal?.addEventListener(
                    "abort",
                    () => {
                      connectSignalAborted = true;
                    },
                  );
                  setTimeout(() => {
                    controller.abort(new SmokeInterruptedError(sig));
                    reject(new Error("CDP connection closed"));
                  }, 10);
                }),
              killProcessTree: () => {
                killedTree = true;
                if (directChild && directChild.exitCode === null) {
                  directChild.exitCode = 0;
                  directChild.emit("exit", 0, null);
                }
              },
            },
          );
        } catch (err) {
          caughtDirect = err;
        }

        expect(caughtDirect).toBeInstanceOf(SmokeInterruptedError);
        expect((caughtDirect as SmokeInterruptedError).signal).toBe(sig);
        expect(killedTree).toBe(true);
        expect(connectSignalAborted).toBe(true);

        const signals = new NodeEvents.EventEmitter();
        let liveChild: typeof directChild;
        let caughtSmoke: unknown;
        try {
          await runWindowsReleaseSmoke(
            {
              executable: exePath,
              expectedSha256: sha,
              bibcodeHomeParent: parentDir,
              timeoutMs: 5_000,
              allowElevatedFirewall: false,
              allowLiveWsl: false,
            },
            {
              platform: "win32",
              pathStyle: HOST_PATH_STYLE,
              lockDir,
              accountKey: `fix5-${sig.toLowerCase()}`,
              assertNoRunning: () => undefined,
              snapshotDeepLink: () => () => undefined,
              signalSource: signals,
              launchDesktop: async (paths, launchOpts) =>
                await launchIsolatedShippedDesktop(
                  {
                    executable: paths.executable,
                    bibcodeHome: paths.bibcodeHome,
                    webview2UserDataDir: paths.webview2UserDataDir,
                    timeoutMs: 5_000,
                  },
                  {
                    ...launchOpts,
                    spawn: () => {
                      const child = new NodeEvents.EventEmitter() as NodeEvents.EventEmitter & {
                        pid: number;
                        exitCode: number | null;
                        signalCode: NodeJS.Signals | null;
                        stdout: null;
                        stderr: null;
                      };
                      child.pid = 9106;
                      child.exitCode = null;
                      child.signalCode = null;
                      child.stdout = null;
                      child.stderr = null;
                      liveChild = child;
                      return child as unknown as ReturnType<typeof NodeChildProcess.spawn>;
                    },
                    discoverTarget: async ({ cdpPort }) => ({
                      id: "main",
                      type: "page",
                      title: "BiBCode",
                      url: "http://tauri.localhost/",
                      webSocketDebuggerUrl: `ws://127.0.0.1:${String(cdpPort)}/devtools/page/main`,
                    }),
                    connectCdp: async () =>
                      await new Promise((_resolve, reject) => {
                        setTimeout(() => {
                          signals.emit(sig);
                          reject(new Error("CDP connection closed"));
                        }, 10);
                      }),
                    killProcessTree: () => {
                      if (liveChild && liveChild.exitCode === null) {
                        liveChild.exitCode = 0;
                        liveChild.emit("exit", 0, null);
                      }
                    },
                  },
                ),
            },
          );
        } catch (err) {
          caughtSmoke = err;
        }
        expect(caughtSmoke).toBeInstanceOf(SmokeInterruptedError);
        expect((caughtSmoke as SmokeInterruptedError).signal).toBe(sig);

        const prevExitCode = process.exitCode;
        try {
          process.exitCode = undefined;
          await runWindowsReleaseSmokeMain(true, ["--executable", VALID_EXE], {
            runSmoke: async () => {
              throw caughtSmoke;
            },
          });
          expect(process.exitCode).toBe(expectedCode);
        } finally {
          process.exitCode = prevExitCode;
        }
      }
    });

    it("[Fix 6] strips UI wrapper prefixes before checking native SSH failure details", async () => {
      for (const wrappedNonSpecificErr of [
        "Could not prepare the SSH environment: request timed out",
        "Failed to connect SSH host: request timed out",
      ]) {
        const driver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
          if (expr.includes("openShareThisHost")) {
            return {
              settled: true,
              addressOptions: ["192.168.1.50"],
              exposureText: "Limited to this machine.",
            } as T;
          }
          if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
          if (expr.includes("submitManualSsh")) {
            return { errorText: wrappedNonSpecificErr, dialogClosed: true } as T;
          }
          return {
            settled: true,
            available: false,
            selectedValue: "unavailable",
            statusText: "WSL is unavailable.",
            errorText: "",
          } as T;
        });

        const res = await runWindowsReleaseSmokeScenarios(driver, {
          executable: VALID_EXE,
          executableSha256: "a".repeat(64),
          allowElevatedFirewall: false,
          allowLiveWsl: false,
          reserveRefusedPort: async () => 54325,
        });
        expect(res.scenarios.find((s) => s.id === "native-ssh-initiation")?.status).toBe("failed");
      }
    });

    it("[Fix 7] records observed early-crash exitCode and explicit Event 1000 failure/null count in JSON report", async () => {
      const parentDir = makeTempDir("bibcode-fix7-parent-");
      const lockDir = makeTempDir("bibcode-fix7-lock-");
      const exePath = NodePath.join(parentDir, "bibcode-desktop.exe");
      NodeFS.writeFileSync(exePath, "release-exe-fixture");
      const sha = NodeCrypto.createHash("sha256").update("release-exe-fixture").digest("hex");
      const jsonOut = NodePath.join(parentDir, "fix7-early-crash-report.json");

      await expect(
        runWindowsReleaseSmoke(
          {
            executable: exePath,
            expectedSha256: sha,
            bibcodeHomeParent: parentDir,
            timeoutMs: 5_000,
            allowElevatedFirewall: false,
            allowLiveWsl: false,
            jsonOut,
          },
          {
            platform: "win32",
            pathStyle: HOST_PATH_STYLE,
            lockDir,
            accountKey: "fix7-user",
            assertNoRunning: () => undefined,
            snapshotDeepLink: () => () => undefined,
            launchDesktop: async (paths, launchOpts) =>
              await launchIsolatedShippedDesktop(
                {
                  executable: paths.executable,
                  bibcodeHome: paths.bibcodeHome,
                  webview2UserDataDir: paths.webview2UserDataDir,
                  timeoutMs: 1_000,
                },
                {
                  ...launchOpts,
                  discoverTarget: (discoverOpts) =>
                    discoverOwnedWebView2CdpTarget({
                      ...discoverOpts,
                      pollIntervalMs: 5,
                      queryOwnership: () => ({ listeningPids: [], processes: [] }),
                    }),
                  spawn: () => {
                    const child = new NodeEvents.EventEmitter() as NodeEvents.EventEmitter & {
                      pid: number;
                      exitCode: number | null;
                      signalCode: NodeJS.Signals | null;
                      stdout: null;
                      stderr: null;
                    };
                    child.pid = 9107;
                    child.exitCode = null;
                    child.signalCode = null;
                    child.stdout = null;
                    child.stderr = null;
                    setTimeout(() => {
                      child.exitCode = -1073741571;
                      child.emit("exit", -1073741571, null);
                    }, 10);
                    return child as unknown as ReturnType<typeof NodeChildProcess.spawn>;
                  },
                },
              ),
            queryEvent1000: async () => {
              throw new WindowsReleaseSmokeError("Get-WinEvent access denied");
            },
          },
        ),
      ).rejects.toThrow(/exited before exposing WebView2 CDP/i);

      expect(NodeFS.existsSync(jsonOut)).toBe(true);
      const report = JSON.parse(NodeFS.readFileSync(jsonOut, "utf8")) as {
        passed: boolean;
        cleanShutdown: {
          method: string;
          attempted?: boolean;
          exitCode: number | null;
          passed: boolean;
        };
        event1000QueryCompleted?: boolean;
        event1000QueryError?: string;
        event1000CanonicalCrashCount: number | null;
      };
      expect(report.passed).toBe(false);
      expect(report.cleanShutdown).toEqual({
        method: "WM_CLOSE",
        attempted: false,
        exitCode: -1073741571,
        passed: false,
      });
      expect(report.event1000QueryCompleted).toBe(false);
      expect(report.event1000CanonicalCrashCount).toBeNull();
      expect(report.event1000QueryError).toMatch(/Get-WinEvent access denied/);
    });

    it("[Fix 8] strips all inherited BIBCODE_HOME entries from WSLENV before appending BIBCODE_HOME/p", async () => {
      let capturedEnv: NodeJS.ProcessEnv | undefined;
      const fakeChild = new NodeEvents.EventEmitter() as NodeEvents.EventEmitter & {
        pid: number;
        exitCode: number | null;
        signalCode: NodeJS.Signals | null;
        stdout: null;
        stderr: null;
      };
      fakeChild.pid = 9108;
      fakeChild.exitCode = null;
      fakeChild.signalCode = null;
      fakeChild.stdout = null;
      fakeChild.stderr = null;

      const session = await launchIsolatedShippedDesktop(
        {
          executable: VALID_EXE,
          bibcodeHome: String.raw`C:\smoke\fix8\bibcode-home`,
          webview2UserDataDir: String.raw`C:\smoke\fix8\webview2`,
          timeoutMs: 500,
        },
        {
          baseEnv: { WSLENV: "FOO/u:BIBCODE_HOME:BIBCODE_HOME/p:BAR" },
          spawn: (_exe, _args, spawnOpts) => {
            capturedEnv = spawnOpts.env;
            return fakeChild as unknown as ReturnType<typeof NodeChildProcess.spawn>;
          },
          discoverTarget: async ({ cdpPort }) => ({
            id: "main",
            type: "page",
            title: "BiBCode",
            url: "http://tauri.localhost/",
            webSocketDebuggerUrl: `ws://127.0.0.1:${String(cdpPort)}/devtools/page/main`,
          }),
          connectCdp: async () => ({
            page: {} as never,
            send: vi.fn(),
            evaluate: vi.fn(),
            waitFor: vi.fn(),
            click: vi.fn(),
            typeCharacter: vi.fn(),
            pressKey: vi.fn(),
            close: vi.fn(),
          }),
          killProcessTree: () => {
            fakeChild.exitCode = 0;
            fakeChild.emit("exit", 0, null);
          },
        },
      );

      expect(capturedEnv?.WSLENV).toBe("FOO/u:BAR:BIBCODE_HOME/p");
      expect(session.childEnv?.WSLENV).toBe("FOO/u:BAR:BIBCODE_HOME/p");

      const linuxBin = String.raw`C:\ci-build\target\x86_64-unknown-linux-gnu\release\bibcode`;
      const prereq = verifyLiveWslPrerequisites({
        cwd: String.raw`C:\ci-build`,
        env: session.childEnv ?? {},
        fileExists: (candidate) => candidate === linuxBin,
        wslRunner: (args) => {
          if (args[0] === "-l") {
            return { status: 0, stdout: "  NAME STATE VERSION\n* Ubuntu Running 2\n", stderr: "" };
          }
          if (args.includes("wslpath")) {
            const targetArg = args[args.length - 1] ?? "";
            return {
              status: 0,
              stdout: targetArg.includes("fix8")
                ? "/mnt/c/smoke/fix8/bibcode-home\n"
                : "/mnt/c/ci-build/target/x86_64-unknown-linux-gnu/release/bibcode\n",
              stderr: "",
            };
          }
          if (args.includes("test")) return { status: 0, stdout: "", stderr: "" };
          if (args.includes("env")) {
            return {
              status: 0,
              stdout: "HOME=/home/test-user\nBIBCODE_HOME=/mnt/c/smoke/fix8/bibcode-home\n",
              stderr: "",
            };
          }
          return { status: 1, stdout: "", stderr: "unexpected" };
        },
      });
      expect(prereq.ok).toBe(true);
      await session.dispose();
    });

    it("[Fix 9] fails no-op SSH Refresh even when a discovered host alias contains 'Loading'", async () => {
      const dom = createFakeDomHarness();
      const noopRefresh = dom.el({ tag: "button", text: "Refresh" });
      dom.body.appendChild(dom.el({ tag: "button", attrs: { "aria-label": "Add Server" } }));
      dom.body.appendChild(
        dom.el({
          tag: "div",
          attrs: { role: "dialog" },
          children: [
            dom.el({ tag: "button", text: "SSH" }),
            dom.el({
              tag: "div",
              className: "overflow-hidden",
              children: [
                dom.el({
                  tag: "div",
                  children: [dom.el({ tag: "p", text: "Suggested hosts" }), noopRefresh],
                }),
                dom.el({
                  tag: "div",
                  children: [
                    dom.el({ tag: "h3", text: "LoadingStation" }),
                    dom.el({ tag: "button", text: "Add environment" }),
                  ],
                }),
              ],
            }),
          ],
        }),
      );

      const driver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          } as T;
        }
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        if (expr.includes("inspectWslSettings")) {
          return {
            settled: true,
            available: false,
            selectedValue: "unavailable",
            statusText: "WSL is unavailable.",
            errorText: "",
          } as T;
        }
        return await dom.evaluate<T>(expr);
      });

      const res = await runWindowsReleaseSmokeScenarios(driver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: false,
        stepTimeoutMs: 250,
        reserveRefusedPort: async () => 54334,
      });

      const sshScenario = res.scenarios.find((s) => s.id === "native-ssh-initiation");
      expect(sshScenario?.status).toBe("failed");
      expect(sshScenario?.error).toMatch(/Refresh/i);
    });
  });

  describe("R4 cross-vendor surgical pass regression tests (Findings 1-7)", () => {
    it("[R4 Finding 1] clears firewall cleanup authorization after Revoke and scopes fallback cleanup to observed rule name", async () => {
      const parentDir = makeTempDir("bibcode-r4-fw-parent-");
      const lockDir = makeTempDir("bibcode-r4-fw-lock-");
      const exePath = NodePath.join(parentDir, "bibcode-desktop.exe");
      NodeFS.writeFileSync(exePath, "release-exe-fixture");
      const sha = NodeCrypto.createHash("sha256").update("release-exe-fixture").digest("hex");

      // Part A: normal Revoke clears rule A; rule B appears later during submitManualSsh.
      // Outer teardown MUST NOT invoke Remove-NetFirewallRule on rule B, and MUST flag rule B in teardownErrors so passed=false.
      let liveRulesA: Array<Record<string, unknown>> = [];
      const removeCallsA: string[] = [];
      const jsonOutA = NodePath.join(parentDir, "r4-fw-part-a-report.json");
      const driverA = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          } as T;
        }
        if (expr.includes("generateWideOffer")) {
          liveRulesA = [
            {
              name: "{rule-a}",
              displayName: "BiBCode Remote Access",
              direction: "Inbound",
              action: "Allow",
              enabled: "True",
              profile: "Domain, Private",
              protocol: "TCP",
              program: exePath,
            },
          ];
          return {
            pairingCode: "bibcode://pair?code=TEST1234",
            browserUrl: "http://192.168.1.50:3773/pair",
            exposureText: "Reachable at http://192.168.1.50:3773/",
          } as T;
        }
        if (expr.includes("revokeGeneratedOffer")) {
          liveRulesA = [];
          return { revoked: true, offerVisible: false } as T;
        }
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
        if (expr.includes("submitManualSsh")) {
          liveRulesA.push({
            name: "{rule-b}",
            displayName: "BiBCode Remote Access",
            direction: "Inbound",
            action: "Allow",
            enabled: "True",
            profile: "Domain, Private",
            protocol: "TCP",
            program: exePath,
          });
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        return {
          settled: true,
          available: false,
          selectedValue: "unavailable",
          statusText: "WSL is unavailable.",
          errorText: "",
        } as T;
      });

      await expect(
        runWindowsReleaseSmoke(
          {
            executable: exePath,
            expectedSha256: sha,
            bibcodeHomeParent: parentDir,
            timeoutMs: 10_000,
            allowElevatedFirewall: true,
            allowLiveWsl: false,
            jsonOut: jsonOutA,
          },
          {
            platform: "win32",
            pathStyle: HOST_PATH_STYLE,
            lockDir,
            accountKey: "r4-fw-part-a",
            assertNoRunning: () => undefined,
            snapshotDeepLink: () => () => undefined,
            runWhoamiGroups: () => ({ status: 0, stdout: "S-1-16-12288", stderr: "" }),
            powerShell: (script, env = {}) => {
              if (script.includes("Remove-NetFirewallRule")) {
                const names = new Set((env.BIBCODE_FIREWALL_RULE_NAMES ?? "").split("|"));
                for (const name of names) {
                  if (name) removeCallsA.push(name);
                }
                liveRulesA = liveRulesA.filter((r) => !names.has(String(r.name)));
                return { status: 0, stdout: "", stderr: "" };
              }
              return { status: 0, stdout: JSON.stringify(liveRulesA), stderr: "" };
            },
            launchDesktop: async () => {
              let exited = false;
              return {
                pid: 9401,
                cdpPort: 9481,
                startedAtMs: 1_000,
                target: {
                  id: "main",
                  type: "page",
                  title: "BiBCode",
                  url: "http://tauri.localhost/",
                  webSocketDebuggerUrl: "ws://127.0.0.1:9481/devtools/page/main",
                },
                driver: driverA,
                getExitInfo: () => ({
                  exited,
                  code: exited ? 0 : null,
                  signal: null,
                  exitedAtMs: exited ? 2_000 : null,
                }),
                waitForExit: async () => ({ code: 0, signal: null, exitedAtMs: 2_000 }),
                shutdown: async () => {
                  exited = true;
                  return { exitCode: 0, exitedAtMs: 2_000 };
                },
                dispose: async () => undefined,
              };
            },
            queryEvent1000: async () => [],
          },
        ),
      ).rejects.toThrow(/Windows release smoke failed.*\{rule-b\}/i);

      const reportA = JSON.parse(NodeFS.readFileSync(jsonOutA, "utf8")) as {
        passed: boolean;
        teardownErrors: ReadonlyArray<string>;
      };
      expect(reportA.passed).toBe(false);
      expect(reportA.teardownErrors.some((entry) => entry.includes("{rule-b}"))).toBe(true);
      expect(removeCallsA).toEqual([]);
      expect(liveRulesA.map((r) => r.name)).toEqual(["{rule-b}"]);

      // Part B: Generate creates rule A and fails before Revoke while rule B also appears.
      // Cleanup MUST remove ONLY rule A and leave rule B untouched.
      let liveRulesB: Array<Record<string, unknown>> = [];
      let queryCallsB = 0;
      const removeCallsB: string[] = [];
      const driverB = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          } as T;
        }
        if (expr.includes("generateWideOffer")) {
          liveRulesB = [
            {
              name: "{rule-a}",
              displayName: "BiBCode Remote Access",
              direction: "Inbound",
              action: "Allow",
              enabled: "True",
              profile: "Domain, Private",
              protocol: "TCP",
              program: exePath,
            },
          ];
          return {
            pairingCode: "bibcode://pair?code=TEST1234",
            browserUrl: "http://192.168.1.50:3773/pair",
            exposureText: "Reachable at http://192.168.1.50:3773/",
          } as T;
        }
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        return {
          settled: true,
          available: false,
          selectedValue: "unavailable",
          statusText: "WSL is unavailable.",
          errorText: "",
        } as T;
      });

      await expect(
        runWindowsReleaseSmoke(
          {
            executable: exePath,
            expectedSha256: sha,
            bibcodeHomeParent: parentDir,
            timeoutMs: 10_000,
            allowElevatedFirewall: true,
            allowLiveWsl: false,
          },
          {
            platform: "win32",
            pathStyle: HOST_PATH_STYLE,
            lockDir,
            accountKey: "r4-fw-part-b",
            assertNoRunning: () => undefined,
            snapshotDeepLink: () => () => undefined,
            runWhoamiGroups: () => ({ status: 0, stdout: "S-1-16-12288", stderr: "" }),
            powerShell: (script, env = {}) => {
              if (script.includes("Remove-NetFirewallRule")) {
                const names = new Set((env.BIBCODE_FIREWALL_RULE_NAMES ?? "").split("|"));
                for (const name of names) {
                  if (name) removeCallsB.push(name);
                }
                liveRulesB = liveRulesB.filter((r) => !names.has(String(r.name)));
                return { status: 0, stdout: "", stderr: "" };
              }
              queryCallsB += 1;
              if (queryCallsB === 5) {
                liveRulesB.push({
                  name: "{rule-b}",
                  displayName: "BiBCode Remote Access",
                  direction: "Inbound",
                  action: "Allow",
                  enabled: "True",
                  profile: "Domain, Private",
                  protocol: "TCP",
                  program: exePath,
                });
              }
              return { status: 0, stdout: JSON.stringify(liveRulesB), stderr: "" };
            },
            launchDesktop: async () => {
              let exited = false;
              return {
                pid: 9402,
                cdpPort: 9482,
                startedAtMs: 1_000,
                target: {
                  id: "main",
                  type: "page",
                  title: "BiBCode",
                  url: "http://tauri.localhost/",
                  webSocketDebuggerUrl: "ws://127.0.0.1:9482/devtools/page/main",
                },
                driver: driverB,
                getExitInfo: () => ({
                  exited,
                  code: exited ? 0 : null,
                  signal: null,
                  exitedAtMs: exited ? 2_000 : null,
                }),
                waitForExit: async () => ({ code: 0, signal: null, exitedAtMs: 2_000 }),
                shutdown: async () => {
                  exited = true;
                  return { exitCode: 0, exitedAtMs: 2_000 };
                },
                dispose: async () => undefined,
              };
            },
            queryEvent1000: async () => [],
          },
        ),
      ).rejects.toThrow(/ownership/i);

      expect(removeCallsB).toEqual(["{rule-a}"]);
      expect(liveRulesB.map((r) => r.name)).toEqual(["{rule-b}"]);

      // Part C: inner finally firewall cleanup throws; outer finally still retries ONLY rule A and leaves rule B untouched.
      let liveRulesC: Array<Record<string, unknown>> = [];
      let queryCallsC = 0;
      let removeAttemptC = 0;
      const removeCallsC: string[] = [];
      const driverC = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          } as T;
        }
        if (expr.includes("generateWideOffer")) {
          liveRulesC = [
            {
              name: "{rule-a}",
              displayName: "BiBCode Remote Access",
              direction: "Inbound",
              action: "Allow",
              enabled: "True",
              profile: "Domain, Private",
              protocol: "TCP",
              program: exePath,
            },
          ];
          return {
            pairingCode: "bibcode://pair?code=TEST1234",
            browserUrl: "http://192.168.1.50:3773/pair",
            exposureText: "Reachable at http://192.168.1.50:3773/",
          } as T;
        }
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        return {
          settled: true,
          available: false,
          selectedValue: "unavailable",
          statusText: "WSL is unavailable.",
          errorText: "",
        } as T;
      });

      await expect(
        runWindowsReleaseSmoke(
          {
            executable: exePath,
            expectedSha256: sha,
            bibcodeHomeParent: parentDir,
            timeoutMs: 10_000,
            allowElevatedFirewall: true,
            allowLiveWsl: false,
          },
          {
            platform: "win32",
            pathStyle: HOST_PATH_STYLE,
            lockDir,
            accountKey: "r4-fw-part-c",
            assertNoRunning: () => undefined,
            snapshotDeepLink: () => () => undefined,
            runWhoamiGroups: () => ({ status: 0, stdout: "S-1-16-12288", stderr: "" }),
            powerShell: (script, env = {}) => {
              if (script.includes("Remove-NetFirewallRule")) {
                removeAttemptC += 1;
                const names = new Set((env.BIBCODE_FIREWALL_RULE_NAMES ?? "").split("|"));
                for (const name of names) {
                  if (name) removeCallsC.push(name);
                }
                if (removeAttemptC === 1) {
                  return { status: 1, stdout: "", stderr: "transient removal failure" };
                }
                liveRulesC = liveRulesC.filter((r) => !names.has(String(r.name)));
                return { status: 0, stdout: "", stderr: "" };
              }
              queryCallsC += 1;
              if (queryCallsC === 5) {
                liveRulesC.push({
                  name: "{rule-b}",
                  displayName: "BiBCode Remote Access",
                  direction: "Inbound",
                  action: "Allow",
                  enabled: "True",
                  profile: "Domain, Private",
                  protocol: "TCP",
                  program: exePath,
                });
              }
              return { status: 0, stdout: JSON.stringify(liveRulesC), stderr: "" };
            },
            launchDesktop: async () => {
              let exited = false;
              return {
                pid: 9409,
                cdpPort: 9489,
                startedAtMs: 1_000,
                target: {
                  id: "main",
                  type: "page",
                  title: "BiBCode",
                  url: "http://tauri.localhost/",
                  webSocketDebuggerUrl: "ws://127.0.0.1:9489/devtools/page/main",
                },
                driver: driverC,
                getExitInfo: () => ({
                  exited,
                  code: exited ? 0 : null,
                  signal: null,
                  exitedAtMs: exited ? 2_000 : null,
                }),
                waitForExit: async () => ({ code: 0, signal: null, exitedAtMs: 2_000 }),
                shutdown: async () => {
                  exited = true;
                  return { exitCode: 0, exitedAtMs: 2_000 };
                },
                dispose: async () => undefined,
              };
            },
            queryEvent1000: async () => [],
          },
        ),
      ).rejects.toThrow(/Windows release smoke failed/i);

      expect(removeAttemptC).toBe(2);
      expect(removeCallsC).toEqual(["{rule-a}", "{rule-a}"]);
      expect(liveRulesC.map((r) => r.name)).toEqual(["{rule-b}"]);
    });

    it("[R4 Finding 2] fails closed on ownerless empty .recover files while recovering dead-PID .recover files and blocking on live-PID .recover", () => {
      const lockDir = makeTempDir("bibcode-r4-lock-");
      const deadPid = 999_993;
      const deadRecoverPid = 999_994;

      // Case 1: Seed lockPath with valid dead holder and an empty 0-byte .recover file -> MUST fail closed without unlinking.
      const emptyLockPath = NodePath.join(lockDir, "bibcode-windows-release-smoke-r4-empty.lock");
      const emptyRecoverPath = `${emptyLockPath}.recover`;
      const emptyLockContent = `${JSON.stringify({ pid: deadPid, token: "dead-lock-token-1", createdAtMs: 1_000 })}\n`;
      NodeFS.writeFileSync(emptyLockPath, emptyLockContent, "utf8");
      NodeFS.writeFileSync(emptyRecoverPath, "", "utf8");

      let emptyRecoverErr: unknown;
      try {
        acquireSmokeAccountLock({
          lockDir,
          accountKey: "r4-empty",
          pid: 701,
          isPidAlive: () => false,
        });
      } catch (err) {
        emptyRecoverErr = err;
      }
      expect(emptyRecoverErr).toBeInstanceOf(WindowsReleaseSmokeError);
      expect((emptyRecoverErr as Error).message).toContain(emptyRecoverPath);
      expect((emptyRecoverErr as Error).message).toMatch(/exFAT|FAT32/i);
      expect((emptyRecoverErr as Error).message).toMatch(/remove .* manually/i);
      expect(NodeFS.existsSync(emptyRecoverPath)).toBe(true);
      expect(NodeFS.readFileSync(emptyRecoverPath, "utf8")).toBe("");
      expect(NodeFS.readFileSync(emptyLockPath, "utf8")).toBe(emptyLockContent);
      expect(
        NodeFS.readdirSync(lockDir).some((name) =>
          name.startsWith("bibcode-windows-release-smoke-r4-empty.lock.recover.clean."),
        ),
      ).toBe(false);

      // Case 2: Seed lockPath with valid dead holder and dead-PID JSON in .recover.
      const deadLockPath = NodePath.join(lockDir, "bibcode-windows-release-smoke-r4-dead.lock");
      const deadRecoverPath = `${deadLockPath}.recover`;
      NodeFS.writeFileSync(
        deadLockPath,
        `${JSON.stringify({ pid: deadPid, token: "dead-lock-token-2", createdAtMs: 1_000 })}\n`,
        "utf8",
      );
      NodeFS.writeFileSync(
        deadRecoverPath,
        `${JSON.stringify({ pid: deadRecoverPid, token: "dead-recover-token", createdAtMs: 1_500 })}\n`,
        "utf8",
      );

      const recoveredDead = acquireSmokeAccountLock({
        lockDir,
        accountKey: "r4-dead",
        pid: 702,
        isPidAlive: () => false,
      });
      expect(NodeFS.existsSync(deadRecoverPath)).toBe(false);
      expect(
        NodeFS.readdirSync(lockDir).some((name) =>
          name.startsWith("bibcode-windows-release-smoke-r4-dead.lock.recover.clean."),
        ),
      ).toBe(false);
      expect((JSON.parse(NodeFS.readFileSync(deadLockPath, "utf8")) as { pid: number }).pid).toBe(
        702,
      );
      recoveredDead.release();
      expect(NodeFS.existsSync(deadLockPath)).toBe(false);

      // Case 3: Seed lockPath with dead holder and .recover with LIVE PID -> throws naming recoverPath and leaves both files untouched.
      const liveLockPath = NodePath.join(lockDir, "bibcode-windows-release-smoke-r4-live.lock");
      const liveRecoverPath = `${liveLockPath}.recover`;
      const liveLockContent = `${JSON.stringify({ pid: deadPid, token: "dead-lock-token-3", createdAtMs: 1_000 })}\n`;
      const liveRecoverContent = `${JSON.stringify({ pid: 808, token: "live-recover-token", createdAtMs: 2_000 })}\n`;
      NodeFS.writeFileSync(liveLockPath, liveLockContent, "utf8");
      NodeFS.writeFileSync(liveRecoverPath, liveRecoverContent, "utf8");

      let liveErr: unknown;
      try {
        acquireSmokeAccountLock({
          lockDir,
          accountKey: "r4-live",
          pid: 703,
          isPidAlive: (pid) => pid === 808,
        });
      } catch (err) {
        liveErr = err;
      }
      expect(liveErr).toBeInstanceOf(WindowsReleaseSmokeError);
      expect((liveErr as Error).message).toContain(liveRecoverPath);
      expect(NodeFS.readFileSync(liveLockPath, "utf8")).toBe(liveLockContent);
      expect(NodeFS.readFileSync(liveRecoverPath, "utf8")).toBe(liveRecoverContent);

      // Case 4: Live .clean.<hash> guard blocks with recoverPath name; dead .clean.<hash> recovers once cleanly.
      const cleanBlockLockPath = NodePath.join(
        lockDir,
        "bibcode-windows-release-smoke-r4-clean-block.lock",
      );
      const cleanBlockRecoverPath = `${cleanBlockLockPath}.recover`;
      const deadRecoverPid4 = 999_995;
      const deadRecoverToken4 = "dead-recover-token-4";
      const cleanFingerprint4 = NodeCrypto.createHash("sha256")
        .update(`${String(deadRecoverPid4)}:${deadRecoverToken4}`)
        .digest("hex")
        .slice(0, 16);
      const cleanBlockCleanPath = `${cleanBlockRecoverPath}.clean.${cleanFingerprint4}`;
      NodeFS.writeFileSync(
        cleanBlockLockPath,
        `${JSON.stringify({ pid: deadPid, token: "dead-lock-token-4", createdAtMs: 1_000 })}\n`,
        "utf8",
      );
      NodeFS.writeFileSync(
        cleanBlockRecoverPath,
        `${JSON.stringify({ pid: deadRecoverPid4, token: deadRecoverToken4, createdAtMs: 1_500 })}\n`,
        "utf8",
      );
      NodeFS.writeFileSync(
        cleanBlockCleanPath,
        `${JSON.stringify({ pid: 809, token: "live-clean-token", createdAtMs: 2_000 })}\n`,
        "utf8",
      );
      let liveCleanErr: unknown;
      try {
        acquireSmokeAccountLock({
          lockDir,
          accountKey: "r4-clean-block",
          pid: 704,
          isPidAlive: (pid) => pid === 809,
        });
      } catch (err) {
        liveCleanErr = err;
      }
      expect(liveCleanErr).toBeInstanceOf(WindowsReleaseSmokeError);
      expect((liveCleanErr as Error).message).toContain(cleanBlockRecoverPath);
      expect(NodeFS.existsSync(cleanBlockCleanPath)).toBe(true);

      const recoveredDeadClean = acquireSmokeAccountLock({
        lockDir,
        accountKey: "r4-clean-block",
        pid: 705,
        isPidAlive: () => false,
      });
      expect(NodeFS.existsSync(cleanBlockRecoverPath)).toBe(false);
      expect(NodeFS.existsSync(cleanBlockCleanPath)).toBe(false);
      expect(
        (JSON.parse(NodeFS.readFileSync(cleanBlockLockPath, "utf8")) as { pid: number }).pid,
      ).toBe(705);
      recoveredDeadClean.release();
    });

    it("[R4 Finding 3] reserves explicit non-production BIBCODE_PORT distinct from 3773 and cdpPort", async () => {
      for (const baseEnv of [{}, { bibcode_port: "3773" }] as const) {
        let capturedEnv: NodeJS.ProcessEnv | undefined;
        const fakeChild = new NodeEvents.EventEmitter() as NodeEvents.EventEmitter & {
          pid: number;
          exitCode: number | null;
          signalCode: NodeJS.Signals | null;
          stdout: null;
          stderr: null;
        };
        fakeChild.pid = 9403;
        fakeChild.exitCode = null;
        fakeChild.signalCode = null;
        fakeChild.stdout = null;
        fakeChild.stderr = null;

        const session = await launchIsolatedShippedDesktop(
          {
            executable: VALID_EXE,
            bibcodeHome: String.raw`C:\smoke\r4-fix3\bibcode-home`,
            webview2UserDataDir: String.raw`C:\smoke\r4-fix3\webview2`,
            timeoutMs: 500,
          },
          {
            baseEnv,
            spawn: (_exe, _args, spawnOpts) => {
              capturedEnv = spawnOpts.env;
              return fakeChild as unknown as ReturnType<typeof NodeChildProcess.spawn>;
            },
            discoverTarget: async ({ cdpPort }) => ({
              id: "main",
              type: "page",
              title: "BiBCode",
              url: "http://tauri.localhost/",
              webSocketDebuggerUrl: `ws://127.0.0.1:${String(cdpPort)}/devtools/page/main`,
            }),
            connectCdp: async () => ({
              page: {} as never,
              send: vi.fn(),
              evaluate: vi.fn(),
              waitFor: vi.fn(),
              click: vi.fn(),
              typeCharacter: vi.fn(),
              pressKey: vi.fn(),
              close: vi.fn(),
            }),
            killProcessTree: () => {
              fakeChild.exitCode = 0;
              fakeChild.emit("exit", 0, null);
            },
          },
        );

        expect(capturedEnv?.BIBCODE_PORT).toMatch(/^\d+$/);
        const portNum = Number(capturedEnv?.BIBCODE_PORT);
        expect(Number.isSafeInteger(portNum)).toBe(true);
        expect(portNum).toBeGreaterThanOrEqual(1);
        expect(portNum).toBeLessThanOrEqual(65_535);
        expect(portNum).not.toBe(3773);
        expect(portNum).not.toBe(session.cdpPort);
        expect("bibcode_port" in (capturedEnv ?? {})).toBe(false);
        expect(session.backendPort).toBe(portNum);
        await session.dispose();
      }

      const cdpReservedPort = await reserveFreeLoopbackPort();
      for (const badBackendPort of [3773, cdpReservedPort]) {
        await expect(
          launchIsolatedShippedDesktop({
            executable: VALID_EXE,
            bibcodeHome: String.raw`C:\smoke\r4-fix3\bibcode-home`,
            webview2UserDataDir: String.raw`C:\smoke\r4-fix3\webview2`,
            cdpPort: cdpReservedPort,
            backendPort: badBackendPort,
            timeoutMs: 500,
          }),
        ).rejects.toThrow(WindowsReleaseSmokeError);
      }
    });

    it("[R4 Finding 4] derives event1000QueryCompleted and crash count from successful Event 1000 retry while keeping earlier error and passed=false", async () => {
      const parentDir = makeTempDir("bibcode-r4-ev1000-parent-");
      const lockDir = makeTempDir("bibcode-r4-ev1000-lock-");
      const exePath = NodePath.join(parentDir, "bibcode-desktop.exe");
      NodeFS.writeFileSync(exePath, "release-exe-fixture");
      const sha = NodeCrypto.createHash("sha256").update("release-exe-fixture").digest("hex");
      const jsonOut = NodePath.join(parentDir, "r4-ev1000-report.json");

      const okDriver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          } as T;
        }
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        return {
          settled: true,
          available: false,
          selectedValue: "unavailable",
          statusText: "WSL is unavailable.",
          errorText: "",
        } as T;
      });

      let queryCalls = 0;
      await expect(
        runWindowsReleaseSmoke(
          {
            executable: exePath,
            expectedSha256: sha,
            bibcodeHomeParent: parentDir,
            timeoutMs: 5_000,
            allowElevatedFirewall: false,
            allowLiveWsl: false,
            jsonOut,
          },
          {
            platform: "win32",
            pathStyle: HOST_PATH_STYLE,
            lockDir,
            accountKey: "r4-ev1000-user",
            assertNoRunning: () => undefined,
            snapshotDeepLink: () => () => undefined,
            launchDesktop: async () => {
              let exited = false;
              return {
                pid: 9404,
                cdpPort: 9484,
                startedAtMs: 1_000,
                target: {
                  id: "main",
                  type: "page",
                  title: "BiBCode",
                  url: "http://tauri.localhost/",
                  webSocketDebuggerUrl: "ws://127.0.0.1:9484/devtools/page/main",
                },
                driver: okDriver,
                getExitInfo: () => ({
                  exited,
                  code: exited ? 0 : null,
                  signal: null,
                  exitedAtMs: exited ? 2_000 : null,
                }),
                waitForExit: async () => ({ code: 0, signal: null, exitedAtMs: 2_000 }),
                shutdown: async () => {
                  exited = true;
                  return { exitCode: 0, exitedAtMs: 2_000 };
                },
                dispose: async () => undefined,
              };
            },
            queryEvent1000: async () => {
              queryCalls += 1;
              if (queryCalls === 1) {
                throw new WindowsReleaseSmokeError("transient EventLog RPC failure");
              }
              return [
                {
                  timeCreatedIso: "2026-12-01T12:00:01.000Z",
                  timeCreatedMs: 1_500,
                  providerName: "Application Error",
                  exceptionCode: "0xc00000fd",
                  faultingProcessId: "0x24bc",
                  faultingApplicationPath: exePath,
                  message: "Stack overflow on shutdown",
                },
              ];
            },
          },
        ),
      ).rejects.toThrow(/Windows release smoke failed/i);

      expect(queryCalls).toBe(2);
      const report = JSON.parse(NodeFS.readFileSync(jsonOut, "utf8")) as {
        passed: boolean;
        event1000QueryCompleted: boolean;
        event1000QueryError?: string;
        event1000CanonicalCrashCount: number | null;
        event1000Crashes: ReadonlyArray<{ exceptionCode: string }>;
      };
      expect(report.event1000QueryCompleted).toBe(true);
      expect(report.event1000CanonicalCrashCount).toBe(1);
      expect(report.event1000Crashes).toHaveLength(1);
      expect(report.event1000Crashes[0]?.exceptionCode).toBe("0xc00000fd");
      expect(report.event1000QueryError).toMatch(/transient EventLog RPC failure/);
      expect(report.passed).toBe(false);

      // Even when retry returns 0 crashes, earlier query error must still keep passed=false.
      const zeroJsonOut = NodePath.join(parentDir, "r4-ev1000-zero-report.json");
      let zeroCalls = 0;
      await expect(
        runWindowsReleaseSmoke(
          {
            executable: exePath,
            expectedSha256: sha,
            bibcodeHomeParent: parentDir,
            timeoutMs: 5_000,
            allowElevatedFirewall: false,
            allowLiveWsl: false,
            jsonOut: zeroJsonOut,
          },
          {
            platform: "win32",
            pathStyle: HOST_PATH_STYLE,
            lockDir,
            accountKey: "r4-ev1000-zero-user",
            assertNoRunning: () => undefined,
            snapshotDeepLink: () => () => undefined,
            launchDesktop: async () => {
              let exited = false;
              return {
                pid: 9414,
                cdpPort: 9494,
                startedAtMs: 1_000,
                target: {
                  id: "main",
                  type: "page",
                  title: "BiBCode",
                  url: "http://tauri.localhost/",
                  webSocketDebuggerUrl: "ws://127.0.0.1:9494/devtools/page/main",
                },
                driver: okDriver,
                getExitInfo: () => ({
                  exited,
                  code: exited ? 0 : null,
                  signal: null,
                  exitedAtMs: exited ? 2_000 : null,
                }),
                waitForExit: async () => ({ code: 0, signal: null, exitedAtMs: 2_000 }),
                shutdown: async () => {
                  exited = true;
                  return { exitCode: 0, exitedAtMs: 2_000 };
                },
                dispose: async () => undefined,
              };
            },
            queryEvent1000: async () => {
              zeroCalls += 1;
              if (zeroCalls === 1) {
                throw new WindowsReleaseSmokeError("initial EventLog read failed");
              }
              return [];
            },
          },
        ),
      ).rejects.toThrow(/Windows release smoke failed/i);

      const zeroReport = JSON.parse(NodeFS.readFileSync(zeroJsonOut, "utf8")) as {
        passed: boolean;
        event1000QueryCompleted: boolean;
        event1000QueryError?: string;
        event1000CanonicalCrashCount: number | null;
      };
      expect(zeroReport.event1000QueryCompleted).toBe(true);
      expect(zeroReport.event1000CanonicalCrashCount).toBe(0);
      expect(zeroReport.event1000QueryError).toMatch(/initial EventLog read failed/);
      expect(zeroReport.passed).toBe(false);
    });

    it("[R4 Finding 5] matches extended \\\\?\\UNC\\... paths in Event 1000 crash queries in both directions", async () => {
      const startedAtMs = Date.parse("2026-12-01T12:00:00.000Z");
      const exitedAtMs = Date.parse("2026-12-01T12:00:10.000Z");

      const uncExe = String.raw`\\server\share\bibcode-desktop.exe`;
      const extendedUncExe = String.raw`\\?\UNC\server\share\bibcode-desktop.exe`;

      const forwardCrashes = await queryWindowsEvent1000Crashes({
        executable: uncExe,
        startedAtMs,
        exitedAtMs,
        graceMs: 0,
        powerShell: () => ({
          status: 0,
          stderr: "",
          stdout: JSON.stringify([
            {
              timeCreatedIso: "2026-12-01T12:00:05.000Z",
              providerName: "Application Error",
              exceptionCode: "0xc00000fd",
              faultingProcessId: "0x4444",
              faultingApplicationPath: extendedUncExe,
              message: "Extended UNC crash",
            },
          ]),
        }),
      });
      expect(forwardCrashes).toHaveLength(1);
      expect(forwardCrashes[0]?.exceptionCode).toBe("0xc00000fd");

      const reverseCrashes = await queryWindowsEvent1000Crashes({
        executable: extendedUncExe,
        startedAtMs,
        exitedAtMs,
        graceMs: 0,
        powerShell: () => ({
          status: 0,
          stderr: "",
          stdout: JSON.stringify([
            {
              timeCreatedIso: "2026-12-01T12:00:05.000Z",
              providerName: "Application Error",
              exceptionCode: "0xc00000fd",
              faultingProcessId: "0x4445",
              faultingApplicationPath: uncExe,
              message: "Plain UNC crash",
            },
          ]),
        }),
      });
      expect(reverseCrashes).toHaveLength(1);
      expect(reverseCrashes[0]?.exceptionCode).toBe("0xc00000fd");
    });

    it("[R4 Finding 6] invokes killProcessTree exactly once across onAbort, catch, and dispose on async child exit", async () => {
      const controller = new AbortController();
      let killCount = 0;
      let directChild:
        | (NodeEvents.EventEmitter & {
            pid: number;
            exitCode: number | null;
            signalCode: NodeJS.Signals | null;
            stdout: null;
            stderr: null;
          })
        | undefined;

      let caught: unknown;
      try {
        await launchIsolatedShippedDesktop(
          {
            executable: VALID_EXE,
            bibcodeHome: String.raw`C:\smoke\r4-fix6\bibcode-home`,
            webview2UserDataDir: String.raw`C:\smoke\r4-fix6\webview2`,
            timeoutMs: 5_000,
          },
          {
            signal: controller.signal,
            spawn: () => {
              const child = new NodeEvents.EventEmitter() as NodeEvents.EventEmitter & {
                pid: number;
                exitCode: number | null;
                signalCode: NodeJS.Signals | null;
                stdout: null;
                stderr: null;
              };
              child.pid = 9406;
              child.exitCode = null;
              child.signalCode = null;
              child.stdout = null;
              child.stderr = null;
              directChild = child;
              return child as unknown as ReturnType<typeof NodeChildProcess.spawn>;
            },
            discoverTarget: async ({ cdpPort }) => ({
              id: "main",
              type: "page",
              title: "BiBCode",
              url: "http://tauri.localhost/",
              webSocketDebuggerUrl: `ws://127.0.0.1:${String(cdpPort)}/devtools/page/main`,
            }),
            connectCdp: async () =>
              await new Promise((_resolve, reject) => {
                setTimeout(() => {
                  controller.abort(new SmokeInterruptedError("SIGINT"));
                  reject(new Error("CDP connection closed"));
                }, 10);
              }),
            killProcessTree: () => {
              killCount += 1;
              setImmediate(() => {
                if (directChild && directChild.exitCode === null) {
                  directChild.exitCode = 1;
                  directChild.emit("exit", 1, null);
                }
              });
            },
          },
        );
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(SmokeInterruptedError);
      expect((caught as SmokeInterruptedError).signal).toBe("SIGINT");
      expect(killCount).toBe(1);

      // Also verify when killProcessTree throws synchronously during onAbort, dispose retries once and reports the failure.
      const errController = new AbortController();
      let syncErrKills = 0;
      let errCaught: unknown;
      try {
        await launchIsolatedShippedDesktop(
          {
            executable: VALID_EXE,
            bibcodeHome: String.raw`C:\smoke\r4-fix6-err\bibcode-home`,
            webview2UserDataDir: String.raw`C:\smoke\r4-fix6-err\webview2`,
            timeoutMs: 5_000,
          },
          {
            signal: errController.signal,
            spawn: () => {
              const child = new NodeEvents.EventEmitter() as NodeEvents.EventEmitter & {
                pid: number;
                exitCode: number | null;
                signalCode: NodeJS.Signals | null;
                stdout: null;
                stderr: null;
              };
              child.pid = 9416;
              child.exitCode = null;
              child.signalCode = null;
              child.stdout = null;
              child.stderr = null;
              return child as unknown as ReturnType<typeof NodeChildProcess.spawn>;
            },
            discoverTarget: async ({ cdpPort }) => ({
              id: "main",
              type: "page",
              title: "BiBCode",
              url: "http://tauri.localhost/",
              webSocketDebuggerUrl: `ws://127.0.0.1:${String(cdpPort)}/devtools/page/main`,
            }),
            connectCdp: async () =>
              await new Promise((_resolve, reject) => {
                setTimeout(() => {
                  errController.abort(new SmokeInterruptedError("SIGTERM"));
                  reject(new Error("CDP connection closed"));
                }, 10);
              }),
            killProcessTree: () => {
              syncErrKills += 1;
              throw new WindowsReleaseSmokeError("taskkill denied");
            },
          },
        );
      } catch (err) {
        errCaught = err;
      }
      expect(errCaught).toBeInstanceOf(SmokeInterruptedError);
      expect((errCaught as Error).message).toContain("taskkill denied");
      expect(syncErrKills).toBe(2);
    });

    it("[R4 Finding 7] merges mixed-case Windows environment keys case-insensitively on launch", async () => {
      let capturedEnv: NodeJS.ProcessEnv | undefined;
      const fakeChild = new NodeEvents.EventEmitter() as NodeEvents.EventEmitter & {
        pid: number;
        exitCode: number | null;
        signalCode: NodeJS.Signals | null;
        stdout: null;
        stderr: null;
      };
      fakeChild.pid = 9407;
      fakeChild.exitCode = null;
      fakeChild.signalCode = null;
      fakeChild.stdout = null;
      fakeChild.stderr = null;

      const session = await launchIsolatedShippedDesktop(
        {
          executable: VALID_EXE,
          bibcodeHome: String.raw`C:\smoke\r4-fix7\bibcode-home`,
          webview2UserDataDir: String.raw`C:\smoke\r4-fix7\webview2`,
          timeoutMs: 500,
        },
        {
          baseEnv: {
            WslEnv: "EXAMPLE/u:BIBCODE_HOME/w",
            Bibcode_Home: String.raw`C:\wrong\home`,
            Bibcode_Port: "3773",
            Webview2_User_Data_Folder: String.raw`C:\wrong\wv2`,
            Webview2_Additional_Browser_Arguments: "--remote-debugging-port=1",
          },
          spawn: (_exe, _args, spawnOpts) => {
            capturedEnv = spawnOpts.env;
            return fakeChild as unknown as ReturnType<typeof NodeChildProcess.spawn>;
          },
          discoverTarget: async ({ cdpPort }) => ({
            id: "main",
            type: "page",
            title: "BiBCode",
            url: "http://tauri.localhost/",
            webSocketDebuggerUrl: `ws://127.0.0.1:${String(cdpPort)}/devtools/page/main`,
          }),
          connectCdp: async () => ({
            page: {} as never,
            send: vi.fn(),
            evaluate: vi.fn(),
            waitFor: vi.fn(),
            click: vi.fn(),
            typeCharacter: vi.fn(),
            pressKey: vi.fn(),
            close: vi.fn(),
          }),
          killProcessTree: () => {
            fakeChild.exitCode = 0;
            fakeChild.emit("exit", 0, null);
          },
        },
      );

      expect(capturedEnv?.WSLENV).toBe("EXAMPLE/u:BIBCODE_HOME/p");
      expect(session.childEnv?.WSLENV).toBe("EXAMPLE/u:BIBCODE_HOME/p");
      expect("WslEnv" in (capturedEnv ?? {})).toBe(false);
      expect("Bibcode_Home" in (capturedEnv ?? {})).toBe(false);
      expect("Bibcode_Port" in (capturedEnv ?? {})).toBe(false);
      expect("Webview2_User_Data_Folder" in (capturedEnv ?? {})).toBe(false);
      expect("Webview2_Additional_Browser_Arguments" in (capturedEnv ?? {})).toBe(false);
      expect(capturedEnv?.BIBCODE_HOME).toBe(String.raw`C:\smoke\r4-fix7\bibcode-home`);
      expect(capturedEnv?.BIBCODE_PORT).not.toBe("3773");
      await session.dispose();
    });
  });

  describe("R5 cross-vendor wrap-up regression tests (Findings 1-10)", () => {
    it("[R5 Finding 1] requires non-empty observed rule name and matches both name and canonical program before Revoke", async () => {
      // Case A: whitespace-only rule name after Generate must fail without revoking.
      let emptyNameRevokeCalls = 0;
      const emptyNameDriver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          } as T;
        }
        if (expr.includes("generateWideOffer")) {
          return {
            pairingCode: "bibcode://pair?code=TEST1234",
            browserUrl: "http://192.168.1.50:3773/pair",
            exposureText: "Reachable at http://192.168.1.50:3773/",
          } as T;
        }
        if (expr.includes("revokeGeneratedOffer")) {
          emptyNameRevokeCalls += 1;
          return { revoked: true, offerVisible: false } as T;
        }
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        return {
          settled: true,
          available: false,
          selectedValue: "unavailable",
          statusText: "WSL is unavailable.",
          errorText: "",
        } as T;
      });

      let emptyQueryIdx = 0;
      const emptyRes = await runWindowsReleaseSmokeScenarios(emptyNameDriver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: true,
        allowLiveWsl: false,
        runWhoamiGroups: () => ({ status: 0, stdout: "S-1-16-12288", stderr: "" }),
        powerShell: (script) => {
          if (script.includes("Remove-NetFirewallRule")) {
            return { status: 0, stdout: "", stderr: "" };
          }
          emptyQueryIdx += 1;
          if (emptyQueryIdx <= 2) return { status: 0, stdout: "[]", stderr: "" };
          return {
            status: 0,
            stdout: JSON.stringify([
              {
                name: "   ",
                displayName: "BiBCode Remote Access",
                direction: "Inbound",
                action: "Allow",
                enabled: "True",
                profile: "Domain, Private",
                protocol: "TCP",
                program: VALID_EXE,
              },
            ]),
            stderr: "",
          };
        },
      });
      const emptyScenario = emptyRes.scenarios.find((s) => s.id === "elevated-generate-firewall");
      expect(emptyScenario?.status).toBe("failed");
      expect(emptyScenario?.error).toMatch(/empty rule name/i);
      expect(emptyNameRevokeCalls).toBe(0);

      // Case B: post-Generate observes rule A; pre-Revoke sees only rule B (different name, same program) -> refuses Revoke!
      let mismatchRevokeCalls = 0;
      const removeCallsMismatch: string[] = [];
      const mismatchDriver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          } as T;
        }
        if (expr.includes("generateWideOffer")) {
          return {
            pairingCode: "bibcode://pair?code=TEST1234",
            browserUrl: "http://192.168.1.50:3773/pair",
            exposureText: "Reachable at http://192.168.1.50:3773/",
          } as T;
        }
        if (expr.includes("revokeGeneratedOffer")) {
          mismatchRevokeCalls += 1;
          return { revoked: true, offerVisible: false } as T;
        }
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        return {
          settled: true,
          available: false,
          selectedValue: "unavailable",
          statusText: "WSL is unavailable.",
          errorText: "",
        } as T;
      });

      let mismatchQueryIdx = 0;
      const mismatchRes = await runWindowsReleaseSmokeScenarios(mismatchDriver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: true,
        allowLiveWsl: false,
        runWhoamiGroups: () => ({ status: 0, stdout: "S-1-16-12288", stderr: "" }),
        powerShell: (script, env = {}) => {
          if (script.includes("Remove-NetFirewallRule")) {
            for (const name of (env.BIBCODE_FIREWALL_RULE_NAMES ?? "").split("|")) {
              if (name) removeCallsMismatch.push(name);
            }
            return { status: 0, stdout: "", stderr: "" };
          }
          mismatchQueryIdx += 1;
          if (mismatchQueryIdx <= 2) return { status: 0, stdout: "[]", stderr: "" };
          if (mismatchQueryIdx === 3) {
            return {
              status: 0,
              stdout: JSON.stringify([
                {
                  name: "{rule-a}",
                  displayName: "BiBCode Remote Access",
                  direction: "Inbound",
                  action: "Allow",
                  enabled: "True",
                  profile: "Domain, Private",
                  protocol: "TCP",
                  program: VALID_EXE,
                },
              ]),
              stderr: "",
            };
          }
          return {
            status: 0,
            stdout: JSON.stringify([
              {
                name: "{rule-b}",
                displayName: "BiBCode Remote Access",
                direction: "Inbound",
                action: "Allow",
                enabled: "True",
                profile: "Domain, Private",
                protocol: "TCP",
                program: VALID_EXE,
              },
            ]),
            stderr: "",
          };
        },
      });
      const mismatchScenario = mismatchRes.scenarios.find(
        (s) => s.id === "elevated-generate-firewall",
      );
      expect(mismatchScenario?.status).toBe("failed");
      expect(mismatchScenario?.error).toMatch(/ownership/i);
      expect(mismatchRevokeCalls).toBe(0);
      expect(removeCallsMismatch).toEqual([]);
    });

    it("[R5 Finding 2] refuses ambiguous firewall cleanup with zero Remove-NetFirewallRule calls when multiple same-exe rules exist without observed rule name", async () => {
      let liveRules: Array<Record<string, unknown>> = [];
      const removeCalls: string[] = [];
      const driver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          } as T;
        }
        if (expr.includes("generateWideOffer")) {
          liveRules = [
            {
              name: "{rule-a}",
              displayName: "BiBCode Remote Access",
              direction: "Inbound",
              action: "Allow",
              enabled: "True",
              profile: "Domain, Private",
              protocol: "TCP",
              program: VALID_EXE,
            },
            {
              name: "{foreign-rule-b}",
              displayName: "BiBCode Remote Access",
              direction: "Inbound",
              action: "Allow",
              enabled: "True",
              profile: "Domain, Private",
              protocol: "TCP",
              program: VALID_EXE,
            },
          ];
          return {
            pairingCode: "bibcode://pair?code=TEST1234",
            browserUrl: "http://192.168.1.50:3773/pair",
            exposureText: "Reachable at http://192.168.1.50:3773/",
          } as T;
        }
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        return {
          settled: true,
          available: false,
          selectedValue: "unavailable",
          statusText: "WSL is unavailable.",
          errorText: "",
        } as T;
      });

      const res = await runWindowsReleaseSmokeScenarios(driver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: true,
        allowLiveWsl: false,
        runWhoamiGroups: () => ({ status: 0, stdout: "S-1-16-12288", stderr: "" }),
        powerShell: (script, env = {}) => {
          if (script.includes("Remove-NetFirewallRule")) {
            for (const name of (env.BIBCODE_FIREWALL_RULE_NAMES ?? "").split("|")) {
              if (name) removeCalls.push(name);
            }
            return { status: 0, stdout: "", stderr: "" };
          }
          return { status: 0, stdout: JSON.stringify(liveRules), stderr: "" };
        },
      });

      const scenario = res.scenarios.find((s) => s.id === "elevated-generate-firewall");
      expect(scenario?.status).toBe("failed");
      expect(scenario?.error).toMatch(/Refusing ambiguous firewall cleanup/i);
      expect(scenario?.error).toContain("{rule-a}");
      expect(scenario?.error).toContain("{foreign-rule-b}");
      expect(removeCalls).toEqual([]);
      expect(liveRules.map((r) => r.name)).toEqual(["{rule-a}", "{foreign-rule-b}"]);
    });

    it("[R5 Finding 3] keeps delayed-Generate firewall cleanup pending after empty inner cleanup and removes rule in outer teardown after desktop exits", async () => {
      const parentDir = makeTempDir("bibcode-r5-delay-parent-");
      const lockDir = makeTempDir("bibcode-r5-delay-lock-");
      const exePath = NodePath.join(parentDir, "bibcode-desktop.exe");
      NodeFS.writeFileSync(exePath, "release-exe-fixture");
      const sha = NodeCrypto.createHash("sha256").update("release-exe-fixture").digest("hex");
      const jsonOut = NodePath.join(parentDir, "r5-delay-report.json");

      let liveRules: Array<Record<string, unknown>> = [];
      const removeCalls: string[] = [];
      let desktopExited = false;
      const removeObservedExitStates: boolean[] = [];

      const driver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          } as T;
        }
        if (expr.includes("generateWideOffer")) {
          throw new Error(
            "Timed out waiting for generated pairing offer panel and network-reachable exposure.",
          );
        }
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
        if (expr.includes("submitManualSsh")) {
          // Delayed Generate finishes while desktop is still running during the next scenario!
          liveRules = [
            {
              name: "{delayed-rule-a}",
              displayName: "BiBCode Remote Access",
              direction: "Inbound",
              action: "Allow",
              enabled: "True",
              profile: "Domain, Private",
              protocol: "TCP",
              program: exePath,
            },
          ];
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        return {
          settled: true,
          available: false,
          selectedValue: "unavailable",
          statusText: "WSL is unavailable.",
          errorText: "",
        } as T;
      });

      await expect(
        runWindowsReleaseSmoke(
          {
            executable: exePath,
            expectedSha256: sha,
            bibcodeHomeParent: parentDir,
            timeoutMs: 10_000,
            allowElevatedFirewall: true,
            allowLiveWsl: false,
            jsonOut,
          },
          {
            platform: "win32",
            pathStyle: HOST_PATH_STYLE,
            lockDir,
            accountKey: "r5-delay-fw",
            assertNoRunning: () => undefined,
            snapshotDeepLink: () => () => undefined,
            runWhoamiGroups: () => ({ status: 0, stdout: "S-1-16-12288", stderr: "" }),
            powerShell: (script, env = {}) => {
              if (script.includes("Remove-NetFirewallRule")) {
                removeObservedExitStates.push(desktopExited);
                const names = new Set((env.BIBCODE_FIREWALL_RULE_NAMES ?? "").split("|"));
                for (const name of names) {
                  if (name) removeCalls.push(name);
                }
                liveRules = liveRules.filter((r) => !names.has(String(r.name)));
                return { status: 0, stdout: "", stderr: "" };
              }
              return { status: 0, stdout: JSON.stringify(liveRules), stderr: "" };
            },
            launchDesktop: async () => ({
              pid: 9503,
              cdpPort: 9583,
              startedAtMs: 1_000,
              target: {
                id: "main",
                type: "page",
                title: "BiBCode",
                url: "http://tauri.localhost/",
                webSocketDebuggerUrl: "ws://127.0.0.1:9583/devtools/page/main",
              },
              driver,
              getExitInfo: () => ({
                exited: desktopExited,
                code: desktopExited ? 0 : null,
                signal: null,
                exitedAtMs: desktopExited ? 2_000 : null,
              }),
              waitForExit: async () => ({ code: 0, signal: null, exitedAtMs: 2_000 }),
              shutdown: async () => {
                desktopExited = true;
                return { exitCode: 0, exitedAtMs: 2_000 };
              },
              dispose: async () => {
                desktopExited = true;
              },
            }),
            queryEvent1000: async () => [],
          },
        ),
      ).rejects.toThrow(/Windows release smoke failed/i);

      expect(removeCalls).toEqual(["{delayed-rule-a}"]);
      expect(removeObservedExitStates).toEqual([true]);
      expect(liveRules).toEqual([]);
      const report = JSON.parse(NodeFS.readFileSync(jsonOut, "utf8")) as {
        passed: boolean;
        teardownErrors: ReadonlyArray<string>;
      };
      expect(report.teardownErrors).toEqual([]);
      expect(report.passed).toBe(false);
    });

    it("[R5 Finding 4] runs read-only outer teardown check after normal Revoke and fails report without deleting unowned same-exe rule", async () => {
      const parentDir = makeTempDir("bibcode-r5-leftover-parent-");
      const lockDir = makeTempDir("bibcode-r5-leftover-lock-");
      const exePath = NodePath.join(parentDir, "bibcode-desktop.exe");
      NodeFS.writeFileSync(exePath, "release-exe-fixture");
      const sha = NodeCrypto.createHash("sha256").update("release-exe-fixture").digest("hex");
      const jsonOut = NodePath.join(parentDir, "r5-leftover-report.json");

      let liveRules: Array<Record<string, unknown>> = [];
      const removeCalls: string[] = [];
      const driver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          } as T;
        }
        if (expr.includes("generateWideOffer")) {
          liveRules = [
            {
              name: "{owned-rule-a}",
              displayName: "BiBCode Remote Access",
              direction: "Inbound",
              action: "Allow",
              enabled: "True",
              profile: "Domain, Private",
              protocol: "TCP",
              program: exePath,
            },
          ];
          return {
            pairingCode: "bibcode://pair?code=TEST1234",
            browserUrl: "http://192.168.1.50:3773/pair",
            exposureText: "Reachable at http://192.168.1.50:3773/",
          } as T;
        }
        if (expr.includes("revokeGeneratedOffer")) {
          liveRules = [];
          return { revoked: true, offerVisible: false } as T;
        }
        if (expr.includes("discoverSshHosts")) {
          liveRules = [
            {
              name: "{unowned-rule-b}",
              displayName: "BiBCode Remote Access",
              direction: "Inbound",
              action: "Allow",
              enabled: "True",
              profile: "Domain, Private",
              protocol: "TCP",
              program: exePath,
            },
          ];
          return { settled: true, hostCount: 0 } as T;
        }
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        return {
          settled: true,
          available: false,
          selectedValue: "unavailable",
          statusText: "WSL is unavailable.",
          errorText: "",
        } as T;
      });

      await expect(
        runWindowsReleaseSmoke(
          {
            executable: exePath,
            expectedSha256: sha,
            bibcodeHomeParent: parentDir,
            timeoutMs: 10_000,
            allowElevatedFirewall: true,
            allowLiveWsl: false,
            jsonOut,
          },
          {
            platform: "win32",
            pathStyle: HOST_PATH_STYLE,
            lockDir,
            accountKey: "r5-leftover-fw",
            assertNoRunning: () => undefined,
            snapshotDeepLink: () => () => undefined,
            runWhoamiGroups: () => ({ status: 0, stdout: "S-1-16-12288", stderr: "" }),
            powerShell: (script, env = {}) => {
              if (script.includes("Remove-NetFirewallRule")) {
                for (const name of (env.BIBCODE_FIREWALL_RULE_NAMES ?? "").split("|")) {
                  if (name) removeCalls.push(name);
                }
                return { status: 0, stdout: "", stderr: "" };
              }
              return { status: 0, stdout: JSON.stringify(liveRules), stderr: "" };
            },
            launchDesktop: async () => {
              let exited = false;
              return {
                pid: 9504,
                cdpPort: 9584,
                startedAtMs: 1_000,
                target: {
                  id: "main",
                  type: "page",
                  title: "BiBCode",
                  url: "http://tauri.localhost/",
                  webSocketDebuggerUrl: "ws://127.0.0.1:9584/devtools/page/main",
                },
                driver,
                getExitInfo: () => ({
                  exited,
                  code: exited ? 0 : null,
                  signal: null,
                  exitedAtMs: exited ? 2_000 : null,
                }),
                waitForExit: async () => ({ code: 0, signal: null, exitedAtMs: 2_000 }),
                shutdown: async () => {
                  exited = true;
                  return { exitCode: 0, exitedAtMs: 2_000 };
                },
                dispose: async () => undefined,
              };
            },
            queryEvent1000: async () => [],
          },
        ),
      ).rejects.toThrow(/Windows release smoke failed.*\{unowned-rule-b\}/i);

      expect(removeCalls).toEqual([]);
      expect(liveRules.map((r) => r.name)).toEqual(["{unowned-rule-b}"]);
      const report = JSON.parse(NodeFS.readFileSync(jsonOut, "utf8")) as {
        passed: boolean;
        teardownErrors: ReadonlyArray<string>;
      };
      expect(report.passed).toBe(false);
      expect(report.teardownErrors.some((entry) => entry.includes("{unowned-rule-b}"))).toBe(true);
    });

    it("[R5 Finding 5] selects Use only WSL (never Run both backends), confirms Switch to Windows, verifies Run WSL only active, and keeps isolated BIBCODE_PORT", async () => {
      const dom = createFakeDomHarness();
      const clickedButtons: string[] = [];
      let wslSelectValue = "Off";
      const rowContent = dom.el({ tag: "div" });
      const wslRow = dom.el({
        tag: "div",
        className: "border-t border-border/60",
        children: [rowContent],
      });
      const trigger = dom.el({
        tag: "button",
        attrs: { "aria-label": "WSL backend" },
        text: "Off",
        onClick: () => {
          dom.body.appendChild(
            dom.el({
              tag: "div",
              attrs: { role: "option" },
              text: "Ubuntu (default)",
              onClick: () => {
                wslSelectValue = "Ubuntu";
                trigger.textContent = "Ubuntu";
                dom.body.appendChild(
                  dom.el({
                    tag: "button",
                    text: "Use only WSL",
                    onClick: () => {
                      clickedButtons.push("Use only WSL");
                      rowContent.replaceChildren(
                        dom.el({ tag: "h3", text: "WSL backend" }),
                        trigger,
                        dom.el({
                          tag: "span",
                          attrs: {
                            role: "switch",
                            "aria-label": "Run WSL only",
                            "aria-checked": "true",
                            "data-checked": "",
                          },
                        }),
                      );
                    },
                  }),
                );
                dom.body.appendChild(
                  dom.el({
                    tag: "button",
                    text: "Run both backends",
                    onClick: () => {
                      clickedButtons.push("Run both backends");
                    },
                  }),
                );
              },
            }),
          );
          dom.body.appendChild(
            dom.el({
              tag: "div",
              attrs: { role: "option" },
              text: "Off",
              onClick: () => {
                dom.body.appendChild(
                  dom.el({
                    tag: "button",
                    text: "Switch to Windows",
                    onClick: () => {
                      clickedButtons.push("Switch to Windows");
                      wslSelectValue = "Off";
                      trigger.textContent = "Off";
                      rowContent.replaceChildren(
                        dom.el({ tag: "h3", text: "WSL backend" }),
                        trigger,
                      );
                    },
                  }),
                );
              },
            }),
          );
        },
      });
      rowContent.replaceChildren(dom.el({ tag: "h3", text: "WSL backend" }), trigger);
      dom.body.appendChild(wslRow);

      const linuxBin = String.raw`C:\ci-build\target\x86_64-unknown-linux-gnu\release\bibcode`;
      const fakeChild = new NodeEvents.EventEmitter() as NodeEvents.EventEmitter & {
        pid: number;
        exitCode: number | null;
        signalCode: NodeJS.Signals | null;
        stdout: null;
        stderr: null;
      };
      fakeChild.pid = 9505;
      fakeChild.exitCode = null;
      fakeChild.signalCode = null;
      fakeChild.stdout = null;
      fakeChild.stderr = null;

      const driver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          } as T;
        }
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        if (expr.includes("inspectWslSettings")) {
          return {
            settled: true,
            available: true,
            selectedValue: wslSelectValue,
            statusText: "WSL backend",
            errorText: "",
          } as T;
        }
        return await dom.evaluate<T>(expr);
      });

      const session = await launchIsolatedShippedDesktop(
        {
          executable: VALID_EXE,
          bibcodeHome: String.raw`C:\smoke\r5-wsl\bibcode-home`,
          webview2UserDataDir: String.raw`C:\smoke\r5-wsl\webview2`,
          timeoutMs: 1_000,
        },
        {
          spawn: () => fakeChild as unknown as ReturnType<typeof NodeChildProcess.spawn>,
          discoverTarget: async ({ cdpPort }) => ({
            id: "main",
            type: "page",
            title: "BiBCode",
            url: "http://tauri.localhost/",
            webSocketDebuggerUrl: `ws://127.0.0.1:${String(cdpPort)}/devtools/page/main`,
          }),
          connectCdp: async () => driver,
          killProcessTree: () => {
            fakeChild.exitCode = 0;
            fakeChild.emit("exit", 0, null);
          },
        },
      );

      expect(session.childEnv?.BIBCODE_PORT).toMatch(/^\d+$/u);
      expect(session.childEnv?.BIBCODE_PORT).not.toBe("3773");

      const scenarioRes = await runWindowsReleaseSmokeScenarios(session.driver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: true,
        stepTimeoutMs: 300,
        cwd: String.raw`C:\ci-build`,
        env: { ...session.childEnv, BIBCODE_WSL_SERVER_BINARY: linuxBin },
        fileExists: (candidate) => candidate === linuxBin,
        powerShell: () => ({ status: 0, stdout: "[]", stderr: "" }),
        verifyWslPrimaryBackendReady: async () => undefined,
        wslRunner: (args) => {
          if (args[0] === "-l") {
            return { status: 0, stdout: "  NAME STATE VERSION\n* Ubuntu Running 2\n", stderr: "" };
          }
          if (args.includes("wslpath")) {
            const targetArg = args[args.length - 1] ?? "";
            if (targetArg.includes("bibcode-home")) {
              return { status: 0, stdout: "/tmp/bibcode-smoke-wsl-r5\n", stderr: "" };
            }
            return {
              status: 0,
              stdout: "/mnt/c/ci-build/target/x86_64-unknown-linux-gnu/release/bibcode\n",
              stderr: "",
            };
          }
          if (args.includes("test")) return { status: 0, stdout: "", stderr: "" };
          if (args.includes("env")) {
            return {
              status: 0,
              stdout: "HOME=/home/test-user\nBIBCODE_HOME=/tmp/bibcode-smoke-wsl-r5\n",
              stderr: "",
            };
          }
          return { status: 1, stdout: "", stderr: "unexpected" };
        },
      });
      await session.dispose();

      expect(scenarioRes.scenarios.find((s) => s.id === "wsl-live-restart")?.status).toBe("passed");
      expect(clickedButtons).toEqual(["Use only WSL", "Switch to Windows"]);
      expect(clickedButtons).not.toContain("Run both backends");

      // Also fail if Run WSL only switch remains unchecked after clicking Use only WSL.
      const uncheckedDom = createFakeDomHarness();
      const uncheckedRow = uncheckedDom.el({ tag: "div", className: "border-t" });
      const uncheckedTrigger = uncheckedDom.el({
        tag: "button",
        attrs: { "aria-label": "WSL backend" },
        text: "Off",
        onClick: () => {
          uncheckedDom.body.appendChild(
            uncheckedDom.el({
              tag: "div",
              attrs: { role: "option" },
              text: "Ubuntu (default)",
              onClick: () => {
                uncheckedDom.body.appendChild(
                  uncheckedDom.el({
                    tag: "button",
                    text: "Use only WSL",
                    onClick: () => {
                      uncheckedRow.replaceChildren(
                        uncheckedDom.el({ tag: "h3", text: "WSL backend" }),
                        uncheckedTrigger,
                        uncheckedDom.el({
                          tag: "span",
                          attrs: {
                            role: "switch",
                            "aria-label": "Run WSL only",
                            "aria-checked": "false",
                            "data-unchecked": "",
                          },
                        }),
                      );
                    },
                  }),
                );
              },
            }),
          );
        },
      });
      uncheckedRow.replaceChildren(
        uncheckedDom.el({ tag: "h3", text: "WSL backend" }),
        uncheckedTrigger,
      );
      uncheckedDom.body.appendChild(uncheckedRow);

      const uncheckedDriver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          } as T;
        }
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        if (expr.includes("inspectWslSettings")) {
          return {
            settled: true,
            available: true,
            selectedValue: "Off",
            statusText: "WSL backend",
            errorText: "",
          } as T;
        }
        return await uncheckedDom.evaluate<T>(expr);
      });
      const uncheckedRes = await runWindowsReleaseSmokeScenarios(uncheckedDriver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: true,
        backendPort: 45186,
        stepTimeoutMs: 250,
        cwd: String.raw`C:\ci-build`,
        env: {},
        fileExists: (candidate) => candidate === linuxBin,
        powerShell: () => ({ status: 0, stdout: "[]", stderr: "" }),
        wslRunner: (args) => {
          if (args[0] === "-l") {
            return { status: 0, stdout: "  NAME STATE VERSION\n* Ubuntu Running 2\n", stderr: "" };
          }
          if (args.includes("wslpath")) {
            const targetArg = args[args.length - 1] ?? "";
            if (targetArg.includes("bibcode-home")) {
              return { status: 0, stdout: "/tmp/bibcode-smoke-wsl-r5\n", stderr: "" };
            }
            return {
              status: 0,
              stdout: "/mnt/c/ci-build/target/x86_64-unknown-linux-gnu/release/bibcode\n",
              stderr: "",
            };
          }
          if (args.includes("test")) return { status: 0, stdout: "", stderr: "" };
          if (args.includes("env")) {
            return {
              status: 0,
              stdout: "HOME=/home/test-user\nBIBCODE_HOME=/tmp/bibcode-smoke-wsl-r5\n",
              stderr: "",
            };
          }
          return { status: 1, stdout: "", stderr: "unexpected" };
        },
      });
      expect(uncheckedRes.scenarios.find((s) => s.id === "wsl-live-restart")?.status).toBe(
        "failed",
      );
    });

    it("[R5 Finding 6 & 7] deduplicates shutdown() fallback kill with dispose() and retries once in dispose() after earlier kill failure", async () => {
      // Case A (codex #6): failed WM_CLOSE + async setImmediate exit + dispose() calls killProcessTree exactly 1 time.
      let shutdownKillCount = 0;
      const shutdownChild = new NodeEvents.EventEmitter() as NodeEvents.EventEmitter & {
        pid: number;
        exitCode: number | null;
        signalCode: NodeJS.Signals | null;
        stdout: null;
        stderr: null;
      };
      shutdownChild.pid = 9506;
      shutdownChild.exitCode = null;
      shutdownChild.signalCode = null;
      shutdownChild.stdout = null;
      shutdownChild.stderr = null;

      const sessionA = await launchIsolatedShippedDesktop(
        {
          executable: VALID_EXE,
          bibcodeHome: String.raw`C:\smoke\r5-fix6\bibcode-home`,
          webview2UserDataDir: String.raw`C:\smoke\r5-fix6\webview2`,
          timeoutMs: 1_000,
        },
        {
          spawn: () => shutdownChild as unknown as ReturnType<typeof NodeChildProcess.spawn>,
          discoverTarget: async ({ cdpPort }) => ({
            id: "main",
            type: "page",
            title: "BiBCode",
            url: "http://tauri.localhost/",
            webSocketDebuggerUrl: `ws://127.0.0.1:${String(cdpPort)}/devtools/page/main`,
          }),
          connectCdp: async () => ({
            page: {} as never,
            send: vi.fn(),
            evaluate: vi.fn(),
            waitFor: vi.fn(),
            click: vi.fn(),
            typeCharacter: vi.fn(),
            pressKey: vi.fn(),
            close: vi.fn(),
          }),
          sendWmClose: () => false,
          killProcessTree: () => {
            shutdownKillCount += 1;
            setImmediate(() => {
              if (shutdownChild.exitCode === null) {
                shutdownChild.exitCode = 1;
                shutdownChild.emit("exit", 1, null);
              }
            });
          },
        },
      );

      await expect(sessionA.shutdown(50)).rejects.toThrow(/WM_CLOSE/i);
      await sessionA.dispose();
      expect(shutdownKillCount).toBe(1);

      // Case B (claude #3): onAbort kill throws on 1st attempt, succeeds (emitting exit) on 2nd attempt in dispose() -> total calls = 2 and succeeds cleanly.
      const retryController = new AbortController();
      let retryKillCount = 0;
      let retryChild:
        | (NodeEvents.EventEmitter & {
            pid: number;
            exitCode: number | null;
            signalCode: NodeJS.Signals | null;
            stdout: null;
            stderr: null;
          })
        | undefined;
      let retryCaught: unknown;
      try {
        await launchIsolatedShippedDesktop(
          {
            executable: VALID_EXE,
            bibcodeHome: String.raw`C:\smoke\r5-fix7-ok\bibcode-home`,
            webview2UserDataDir: String.raw`C:\smoke\r5-fix7-ok\webview2`,
            timeoutMs: 1_000,
          },
          {
            signal: retryController.signal,
            spawn: () => {
              const child = new NodeEvents.EventEmitter() as NodeEvents.EventEmitter & {
                pid: number;
                exitCode: number | null;
                signalCode: NodeJS.Signals | null;
                stdout: null;
                stderr: null;
              };
              child.pid = 9507;
              child.exitCode = null;
              child.signalCode = null;
              child.stdout = null;
              child.stderr = null;
              retryChild = child;
              return child as unknown as ReturnType<typeof NodeChildProcess.spawn>;
            },
            discoverTarget: async ({ cdpPort }) => ({
              id: "main",
              type: "page",
              title: "BiBCode",
              url: "http://tauri.localhost/",
              webSocketDebuggerUrl: `ws://127.0.0.1:${String(cdpPort)}/devtools/page/main`,
            }),
            connectCdp: async () =>
              await new Promise((_resolve, reject) => {
                setTimeout(() => {
                  retryController.abort(new SmokeInterruptedError("SIGINT"));
                  reject(new Error("CDP connection closed"));
                }, 10);
              }),
            killProcessTree: () => {
              retryKillCount += 1;
              if (retryKillCount === 1) {
                throw new WindowsReleaseSmokeError("first abort kill error");
              }
              setImmediate(() => {
                if (retryChild && retryChild.exitCode === null) {
                  retryChild.exitCode = 1;
                  retryChild.emit("exit", 1, null);
                }
              });
            },
          },
        );
      } catch (err) {
        retryCaught = err;
      }
      expect(retryCaught).toBeInstanceOf(SmokeInterruptedError);
      expect((retryCaught as Error).message).not.toContain("cleanup dispose failed");
      expect(retryKillCount).toBe(2);

      // Case C (claude #3): both 1st attempt and dispose() retry throw -> dispose() throws error reporting both failures.
      const failController = new AbortController();
      let failKillCount = 0;
      let failCaught: unknown;
      try {
        await launchIsolatedShippedDesktop(
          {
            executable: VALID_EXE,
            bibcodeHome: String.raw`C:\smoke\r5-fix7-fail\bibcode-home`,
            webview2UserDataDir: String.raw`C:\smoke\r5-fix7-fail\webview2`,
            timeoutMs: 1_000,
          },
          {
            signal: failController.signal,
            spawn: () => {
              const child = new NodeEvents.EventEmitter() as NodeEvents.EventEmitter & {
                pid: number;
                exitCode: number | null;
                signalCode: NodeJS.Signals | null;
                stdout: null;
                stderr: null;
              };
              child.pid = 9517;
              child.exitCode = null;
              child.signalCode = null;
              child.stdout = null;
              child.stderr = null;
              return child as unknown as ReturnType<typeof NodeChildProcess.spawn>;
            },
            discoverTarget: async ({ cdpPort }) => ({
              id: "main",
              type: "page",
              title: "BiBCode",
              url: "http://tauri.localhost/",
              webSocketDebuggerUrl: `ws://127.0.0.1:${String(cdpPort)}/devtools/page/main`,
            }),
            connectCdp: async () =>
              await new Promise((_resolve, reject) => {
                setTimeout(() => {
                  failController.abort(new SmokeInterruptedError("SIGTERM"));
                  reject(new Error("CDP connection closed"));
                }, 10);
              }),
            killProcessTree: () => {
              failKillCount += 1;
              throw new WindowsReleaseSmokeError(
                failKillCount === 1 ? "first kill error" : "second kill error",
              );
            },
          },
        );
      } catch (err) {
        failCaught = err;
      }
      expect(failCaught).toBeInstanceOf(SmokeInterruptedError);
      expect((failCaught as Error).message).toContain("first kill error");
      expect((failCaught as Error).message).toContain("second kill error");
      expect(failKillCount).toBe(2);
    });

    it("[R5 Finding 8] skips post-shutdown Event 1000 query and keeps event1000QueryCompleted=false when exit is never observed", async () => {
      const parentDir = makeTempDir("bibcode-r5-noexit-parent-");
      const lockDir = makeTempDir("bibcode-r5-noexit-lock-");
      const exePath = NodePath.join(parentDir, "bibcode-desktop.exe");
      NodeFS.writeFileSync(exePath, "release-exe-fixture");
      const sha = NodeCrypto.createHash("sha256").update("release-exe-fixture").digest("hex");
      const jsonOut = NodePath.join(parentDir, "r5-noexit-report.json");
      const driver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          } as T;
        }
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        return {
          settled: true,
          available: false,
          selectedValue: "unavailable",
          statusText: "WSL is unavailable.",
          errorText: "",
        } as T;
      });
      const queryEvent1000Spy = vi.fn(async () => []);

      await expect(
        runWindowsReleaseSmoke(
          {
            executable: exePath,
            expectedSha256: sha,
            bibcodeHomeParent: parentDir,
            timeoutMs: 5_000,
            allowElevatedFirewall: false,
            allowLiveWsl: false,
            jsonOut,
          },
          {
            platform: "win32",
            pathStyle: HOST_PATH_STYLE,
            lockDir,
            accountKey: "r5-noexit-user",
            assertNoRunning: () => undefined,
            snapshotDeepLink: () => () => undefined,
            launchDesktop: async () => ({
              pid: 9508,
              cdpPort: 9588,
              startedAtMs: 1_000,
              target: {
                id: "main",
                type: "page",
                title: "BiBCode",
                url: "http://tauri.localhost/",
                webSocketDebuggerUrl: "ws://127.0.0.1:9588/devtools/page/main",
              },
              driver,
              getExitInfo: () => ({ exited: false, code: null, signal: null, exitedAtMs: null }),
              waitForExit: async () => new Promise(() => undefined),
              shutdown: async () => {
                throw new WindowsReleaseSmokeError("WM_CLOSE timed out");
              },
              dispose: async () => {
                throw new WindowsReleaseSmokeError("taskkill denied");
              },
            }),
            queryEvent1000: queryEvent1000Spy,
          },
        ),
      ).rejects.toThrow(/Windows release smoke failed/i);

      expect(queryEvent1000Spy).not.toHaveBeenCalled();
      const report = JSON.parse(NodeFS.readFileSync(jsonOut, "utf8")) as {
        passed: boolean;
        event1000QueryCompleted: boolean;
        event1000QueryError?: string;
        event1000CanonicalCrashCount: number | null;
      };
      expect(report.event1000QueryCompleted).toBe(false);
      expect(report.event1000CanonicalCrashCount).toBeNull();
      expect(report.event1000QueryError).toMatch(/exit was never observed/i);
      expect(report.passed).toBe(false);
    });

    it("[R5 Finding 9] resolves BIBCODE_WSL_SERVER_BINARY case-insensitively in resolveWindowsSideWslBinaryCandidates", () => {
      const customBin = String.raw`C:\custom\wsl\bibcode`;
      const candidates = resolveWindowsSideWslBinaryCandidates(String.raw`C:\repo`, {
        Bibcode_Wsl_Server_Binary: customBin,
      });
      expect(candidates[0]).toBe(customBin);

      const shadowedUndefined = resolveWindowsSideWslBinaryCandidates(String.raw`C:\repo`, {
        BIBCODE_WSL_SERVER_BINARY: undefined,
        bIbCoDe_WsL_sErVeR_bInArY: String.raw`C:\custom\wsl\bibcode2`,
      });
      expect(shadowedUndefined[0]).toBe(String.raw`C:\custom\wsl\bibcode2`);

      const prereq = verifyLiveWslPrerequisites({
        cwd: String.raw`C:\repo`,
        env: {
          Bibcode_Wsl_Server_Binary: customBin,
        },
        fileExists: (candidate) => candidate === customBin,
        wslRunner: (args) => {
          if (args[0] === "-l") {
            return { status: 0, stdout: "  NAME STATE VERSION\n* Ubuntu Running 2\n", stderr: "" };
          }
          if (args.includes("wslpath")) {
            return { status: 0, stdout: "/mnt/c/custom/wsl/bibcode\n", stderr: "" };
          }
          if (args.includes("test")) return { status: 0, stdout: "", stderr: "" };
          if (args.includes("env")) {
            return {
              status: 0,
              stdout: "HOME=/home/test-user\nBIBCODE_HOME=/tmp/bibcode-smoke-wsl-env\n",
              stderr: "",
            };
          }
          return { status: 1, stdout: "", stderr: "unexpected" };
        },
      });
      expect(prereq.ok).toBe(true);
    });

    it("[R5 Finding 10] falls back from linkSync to O_CREAT|O_EXCL on hard-link-unsupported errors while keeping EEXIST contention blocking", () => {
      for (const code of ["ENOTSUP", "EPERM"] as const) {
        const lockDir = makeTempDir(`bibcode-r5-nolink-${code.toLowerCase()}-`);
        let linkCalls = 0;
        const linkSyncMock = () => {
          linkCalls += 1;
          throw Object.assign(new Error(`Hard link unsupported (${code})`), { code });
        };

        const acquired = acquireSmokeAccountLock({
          lockDir,
          accountKey: "exfat-user",
          pid: 4321,
          linkSync: linkSyncMock,
        });
        expect(linkCalls).toBeGreaterThan(0);
        expect(NodeFS.existsSync(acquired.lockPath)).toBe(true);
        const parsed = JSON.parse(NodeFS.readFileSync(acquired.lockPath, "utf8")) as {
          pid: number;
          token: string;
        };
        expect(parsed.pid).toBe(4321);
        expect(typeof parsed.token).toBe("string");
        expect(parsed.token.length).toBeGreaterThan(0);

        // Contested lock while linkSync continues throwing EPERM/ENOTSUP MUST still block via O_CREAT|O_EXCL EEXIST!
        expect(() =>
          acquireSmokeAccountLock({
            lockDir,
            accountKey: "exfat-user",
            pid: 9999,
            isPidAlive: () => true,
            linkSync: linkSyncMock,
          }),
        ).toThrow(/holds lock/i);

        // Existing holder's lock file remains intact.
        const stillParsed = JSON.parse(NodeFS.readFileSync(acquired.lockPath, "utf8")) as {
          pid: number;
          token: string;
        };
        expect(stillParsed.token).toBe(parsed.token);

        acquired.release();
        expect(NodeFS.existsSync(acquired.lockPath)).toBe(false);
      }
    });
  });

  describe("R6 cross-vendor safety polish regression tests (Findings 1-5)", () => {
    it("[R6 Finding 1] skips Use only WSL and records wsl-live-restart unavailable when BiBCode Remote Access rule exists or query throws even with allowElevatedFirewall=false", async () => {
      const linuxBin = String.raw`C:\ci-build\target\x86_64-unknown-linux-gnu\release\bibcode`;
      const makeWslDriver = () => {
        const clickedButtons: string[] = [];
        let toggleWslOnEvaluated = false;
        const dom = createFakeDomHarness();
        const rowContent = dom.el({ tag: "div" });
        const wslRow = dom.el({
          tag: "div",
          className: "border-t border-border/60",
          children: [rowContent],
        });
        const trigger = dom.el({
          tag: "button",
          attrs: { "aria-label": "WSL backend" },
          text: "Off",
          onClick: () => {
            dom.body.appendChild(
              dom.el({
                tag: "div",
                attrs: { role: "option" },
                text: "Ubuntu (default)",
                onClick: () => {
                  trigger.textContent = "Ubuntu";
                  dom.body.appendChild(
                    dom.el({
                      tag: "button",
                      text: "Use only WSL",
                      onClick: () => {
                        clickedButtons.push("Use only WSL");
                        rowContent.replaceChildren(
                          dom.el({ tag: "h3", text: "WSL backend" }),
                          trigger,
                          dom.el({
                            tag: "span",
                            attrs: {
                              role: "switch",
                              "aria-label": "Run WSL only",
                              "aria-checked": "true",
                              "data-checked": "",
                            },
                          }),
                        );
                      },
                    }),
                  );
                },
              }),
            );
            dom.body.appendChild(
              dom.el({
                tag: "div",
                attrs: { role: "option" },
                text: "Off",
                onClick: () => {
                  dom.body.appendChild(
                    dom.el({
                      tag: "button",
                      text: "Switch to Windows",
                      onClick: () => {
                        clickedButtons.push("Switch to Windows");
                        trigger.textContent = "Off";
                        rowContent.replaceChildren(
                          dom.el({ tag: "h3", text: "WSL backend" }),
                          trigger,
                        );
                      },
                    }),
                  );
                },
              }),
            );
          },
        });
        rowContent.replaceChildren(dom.el({ tag: "h3", text: "WSL backend" }), trigger);
        dom.body.appendChild(wslRow);

        const driver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
          if (expr.includes("openShareThisHost")) {
            return {
              settled: true,
              addressOptions: ["192.168.1.50"],
              exposureText: "Limited to this machine.",
            } as T;
          }
          if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
          if (expr.includes("submitManualSsh")) {
            return {
              errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
              dialogClosed: true,
            } as T;
          }
          if (expr.includes("inspectWslSettings")) {
            return {
              settled: true,
              available: true,
              selectedValue: "Off",
              statusText: "WSL backend",
              errorText: "",
            } as T;
          }
          if (expr.includes("toggleWslOn")) {
            toggleWslOnEvaluated = true;
          }
          return await dom.evaluate<T>(expr);
        });

        return {
          driver,
          clickedButtons,
          didEvaluateToggleOn: () => toggleWslOnEvaluated,
        };
      };

      const wslRunner = (args: ReadonlyArray<string>) => {
        if (args[0] === "-l") {
          return { status: 0, stdout: "  NAME STATE VERSION\n* Ubuntu Running 2\n", stderr: "" };
        }
        if (args.includes("wslpath")) {
          return {
            status: 0,
            stdout: "/mnt/c/ci-build/target/x86_64-unknown-linux-gnu/release/bibcode\n",
            stderr: "",
          };
        }
        if (args.includes("test")) return { status: 0, stdout: "", stderr: "" };
        if (args.includes("env")) {
          return {
            status: 0,
            stdout: "HOME=/home/test-user\nBIBCODE_HOME=/tmp/bibcode-smoke-wsl-r6\n",
            stderr: "",
          };
        }
        return { status: 1, stdout: "", stderr: "unexpected" };
      };

      // Case A: Existing "BiBCode Remote Access" rule for a different executable while allowElevatedFirewall=false.
      const foreignFixture = makeWslDriver();
      const removeCallsA: string[] = [];
      const resA = await runWindowsReleaseSmokeScenarios(foreignFixture.driver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: true,
        stepTimeoutMs: 300,
        cwd: String.raw`C:\ci-build`,
        env: {},
        fileExists: (candidate) => candidate === linuxBin,
        wslRunner,
        powerShell: (script, env = {}) => {
          if (script.includes("Remove-NetFirewallRule")) {
            removeCallsA.push(env.BIBCODE_FIREWALL_RULE_NAMES ?? "");
            return { status: 0, stdout: "", stderr: "" };
          }
          return {
            status: 0,
            stdout: JSON.stringify([
              {
                name: "{installed-copy-rule}",
                displayName: "BiBCode Remote Access",
                direction: "Inbound",
                action: "Allow",
                enabled: "True",
                profile: "Domain, Private",
                protocol: "TCP",
                program: String.raw`C:\Program Files\BiBCode\bibcode-desktop.exe`,
              },
            ]),
            stderr: "",
          };
        },
      });
      const scenarioA = resA.scenarios.find((s) => s.id === "wsl-live-restart");
      expect(resA.hasFailures).toBe(false);
      expect(scenarioA?.status).toBe("unavailable");
      expect(scenarioA?.evidenceClass).toBe("unavailable");
      expect(scenarioA?.unavailableReason).toMatch(/BiBCode Remote Access/i);
      expect(foreignFixture.clickedButtons).toEqual([]);
      expect(foreignFixture.didEvaluateToggleOn()).toBe(false);
      expect(removeCallsA).toEqual([]);

      // Case B: Firewall query fails/throws -> also records unavailable without clicking Use only WSL.
      const errorFixture = makeWslDriver();
      const removeCallsB: string[] = [];
      const resB = await runWindowsReleaseSmokeScenarios(errorFixture.driver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: true,
        stepTimeoutMs: 300,
        cwd: String.raw`C:\ci-build`,
        env: {},
        fileExists: (candidate) => candidate === linuxBin,
        wslRunner,
        powerShell: (script, env = {}) => {
          if (script.includes("Remove-NetFirewallRule")) {
            removeCallsB.push(env.BIBCODE_FIREWALL_RULE_NAMES ?? "");
            return { status: 0, stdout: "", stderr: "" };
          }
          return {
            status: 1,
            stdout: "",
            stderr: "Get-NetFirewallRule : Access is denied.",
          };
        },
      });
      const scenarioB = resB.scenarios.find((s) => s.id === "wsl-live-restart");
      expect(resB.hasFailures).toBe(false);
      expect(scenarioB?.status).toBe("unavailable");
      expect(scenarioB?.evidenceClass).toBe("unavailable");
      expect(scenarioB?.unavailableReason).toMatch(/BiBCode Remote Access|firewall/i);
      expect(errorFixture.clickedButtons).toEqual([]);
      expect(errorFixture.didEvaluateToggleOn()).toBe(false);
      expect(removeCallsB).toEqual([]);
    });

    it("[R6 Finding 2] fails closed on ownerless empty .recover and main lockPath regardless of age while recovering dead-PID .recover", () => {
      const lockDir = makeTempDir("bibcode-r6-empty-guard-");
      const deadPid = 999_991;

      // Case A: Empty .recover under ENOTSUP fallback MUST ALWAYS fail closed (even after elapsed time) and NOT unlink or steal guard.
      const guardAccount = "r6-fresh-recover";
      const guardLockPath = NodePath.join(
        lockDir,
        `bibcode-windows-release-smoke-${guardAccount}.lock`,
      );
      const guardRecoverPath = `${guardLockPath}.recover`;
      const deadLockPayload = `${JSON.stringify({ pid: deadPid, token: "dead-token-1", createdAtMs: 1_000 })}\n`;
      NodeFS.writeFileSync(guardLockPath, deadLockPayload, "utf8");
      NodeFS.writeFileSync(guardRecoverPath, "", "utf8");
      const recoverStatMtime = NodeFS.statSync(guardRecoverPath).mtimeMs;
      const enotsupLink = () => {
        throw Object.assign(new Error("ENOTSUP"), { code: "ENOTSUP" });
      };

      for (const simulatedNow of [undefined, () => recoverStatMtime + 60_000] as const) {
        let recoverErr: unknown;
        try {
          acquireSmokeAccountLock({
            lockDir,
            accountKey: guardAccount,
            pid: 6101,
            isPidAlive: () => false,
            linkSync: enotsupLink,
            ...(simulatedNow ? { nowMs: simulatedNow } : {}),
          });
        } catch (err) {
          recoverErr = err;
        }
        expect(recoverErr).toBeInstanceOf(WindowsReleaseSmokeError);
        expect((recoverErr as Error).message).toContain(guardRecoverPath);
        expect((recoverErr as Error).message).toMatch(/holds lock/i);
        expect((recoverErr as Error).message).toMatch(/exFAT|FAT32/i);
        expect(NodeFS.existsSync(guardRecoverPath)).toBe(true);
        expect(NodeFS.readFileSync(guardRecoverPath, "utf8")).toBe("");
        expect(NodeFS.readFileSync(guardLockPath, "utf8")).toBe(deadLockPayload);
        expect(NodeFS.readdirSync(lockDir).some((name) => name.includes(".recover.clean."))).toBe(
          false,
        );
      }

      // Dead-PID JSON in .recover under ENOTSUP still recovers cleanly.
      NodeFS.writeFileSync(
        guardRecoverPath,
        `${JSON.stringify({ pid: deadPid + 1, token: "dead-recover-r6", createdAtMs: 1_500 })}\n`,
        "utf8",
      );
      const recoveredDeadGuard = acquireSmokeAccountLock({
        lockDir,
        accountKey: guardAccount,
        pid: 6103,
        isPidAlive: () => false,
        linkSync: enotsupLink,
      });
      expect(NodeFS.existsSync(guardRecoverPath)).toBe(false);
      expect((JSON.parse(NodeFS.readFileSync(guardLockPath, "utf8")) as { pid: number }).pid).toBe(
        6103,
      );
      recoveredDeadGuard.release();
      expect(NodeFS.existsSync(guardLockPath)).toBe(false);

      // Case B: Empty main lockPath blocks fail-closed under EPERM even when mtime is old (>10s).
      const mainAccount = "r6-empty-main";
      const mainLockPath = NodePath.join(
        lockDir,
        `bibcode-windows-release-smoke-${mainAccount}.lock`,
      );
      NodeFS.writeFileSync(mainLockPath, "", "utf8");
      const staleDate = new Date(Date.now() - 10_000);
      NodeFS.utimesSync(mainLockPath, staleDate, staleDate);
      const epermLink = () => {
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      };

      let mainErr: unknown;
      try {
        acquireSmokeAccountLock({
          lockDir,
          accountKey: mainAccount,
          pid: 6104,
          isPidAlive: () => false,
          linkSync: epermLink,
        });
      } catch (err) {
        mainErr = err;
      }
      expect(mainErr).toBeInstanceOf(WindowsReleaseSmokeError);
      expect((mainErr as Error).message).toContain(mainLockPath);
      expect((mainErr as Error).message).toMatch(/holds lock/i);
      expect((mainErr as Error).message).toMatch(/exFAT|FAT32/i);
      expect(NodeFS.existsSync(mainLockPath)).toBe(true);
      expect(NodeFS.readFileSync(mainLockPath, "utf8")).toBe("");
    });

    it("[R6 Finding 3] keeps ambiguous firewall teardown read-only when rule A disappears and skips cleanup arming when Generate DOM is not ready", async () => {
      const parentDir = makeTempDir("bibcode-r6-fw-parent-");
      const lockDir = makeTempDir("bibcode-r6-fw-lock-");
      const exePath = NodePath.join(parentDir, "bibcode-desktop.exe");
      NodeFS.writeFileSync(exePath, "release-exe-fixture");
      const sha = NodeCrypto.createHash("sha256").update("release-exe-fixture").digest("hex");

      // Case A: Ambiguous rules A + B at post-Generate -> rule A disappears during SSH -> outer teardown MUST NOT delete foreign rule B.
      const jsonOutA = NodePath.join(parentDir, "r6-ambiguous-report.json");
      let liveRulesA: Array<Record<string, unknown>> = [];
      const removeCallsA: string[] = [];
      const driverA = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          } as T;
        }
        if (expr.includes("generateWideOffer")) {
          liveRulesA = [
            {
              name: "{smoke-rule-a}",
              displayName: "BiBCode Remote Access",
              direction: "Inbound",
              action: "Allow",
              enabled: "True",
              profile: "Domain, Private",
              protocol: "TCP",
              program: exePath,
            },
            {
              name: "{foreign-rule-b}",
              displayName: "BiBCode Remote Access",
              direction: "Inbound",
              action: "Allow",
              enabled: "True",
              profile: "Domain, Private",
              protocol: "TCP",
              program: exePath,
            },
          ];
          return {
            pairingCode: "bibcode://pair?code=TEST1234",
            browserUrl: "http://192.168.1.50:3773/pair",
            exposureText: "Reachable at http://192.168.1.50:3773/",
          } as T;
        }
        if (expr.includes("discoverSshHosts")) {
          // Rule A vanishes before shutdown, leaving only foreign rule B!
          liveRulesA = liveRulesA.filter((r) => r.name !== "{smoke-rule-a}");
          return { settled: true, hostCount: 0 } as T;
        }
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        if (expr.includes("inspectWslSettings")) {
          return {
            settled: true,
            available: false,
            selectedValue: "unavailable",
            statusText: "WSL is unavailable.",
            errorText: "",
          } as T;
        }
        return { ready: true } as T;
      });

      await expect(
        runWindowsReleaseSmoke(
          {
            executable: exePath,
            expectedSha256: sha,
            bibcodeHomeParent: parentDir,
            timeoutMs: 10_000,
            allowElevatedFirewall: true,
            allowLiveWsl: false,
            jsonOut: jsonOutA,
          },
          {
            platform: "win32",
            pathStyle: HOST_PATH_STYLE,
            lockDir,
            accountKey: "r6-ambig-a",
            assertNoRunning: () => undefined,
            snapshotDeepLink: () => () => undefined,
            runWhoamiGroups: () => ({ status: 0, stdout: "S-1-16-12288", stderr: "" }),
            powerShell: (script, env = {}) => {
              if (script.includes("Remove-NetFirewallRule")) {
                for (const name of (env.BIBCODE_FIREWALL_RULE_NAMES ?? "").split("|")) {
                  if (name) removeCallsA.push(name);
                }
                return { status: 0, stdout: "", stderr: "" };
              }
              return { status: 0, stdout: JSON.stringify(liveRulesA), stderr: "" };
            },
            launchDesktop: async () => {
              let exited = false;
              return {
                pid: 9601,
                cdpPort: 9681,
                backendPort: 46601,
                startedAtMs: 1_000,
                target: {
                  id: "main",
                  type: "page",
                  title: "BiBCode",
                  url: "http://tauri.localhost/",
                  webSocketDebuggerUrl: "ws://127.0.0.1:9681/devtools/page/main",
                },
                driver: driverA,
                getExitInfo: () => ({
                  exited,
                  code: exited ? 0 : null,
                  signal: null,
                  exitedAtMs: exited ? 2_000 : null,
                }),
                waitForExit: async () => ({ code: 0, signal: null, exitedAtMs: 2_000 }),
                shutdown: async () => {
                  exited = true;
                  return { exitCode: 0, exitedAtMs: 2_000 };
                },
                dispose: async () => undefined,
              };
            },
            queryEvent1000: async () => [],
          },
        ),
      ).rejects.toThrow(/Windows release smoke failed.*\{foreign-rule-b\}/i);

      expect(removeCallsA).toEqual([]);
      expect(liveRulesA.map((r) => r.name)).toEqual(["{foreign-rule-b}"]);
      const reportA = JSON.parse(NodeFS.readFileSync(jsonOutA, "utf8")) as {
        passed: boolean;
        teardownErrors: ReadonlyArray<string>;
      };
      expect(reportA.passed).toBe(false);
      expect(reportA.teardownErrors.some((entry) => entry.includes("{foreign-rule-b}"))).toBe(true);

      // Case B: Disabled Generate button before click -> fails scenario without arming outer firewall cleanup.
      const jsonOutB = NodePath.join(parentDir, "r6-precheck-report.json");
      let liveRulesB: Array<Record<string, unknown>> = [];
      const removeCallsB: string[] = [];
      let generateClickedB = false;

      const domB = createFakeDomHarness();
      domB.body.appendChild(
        domB.el({
          tag: "div",
          children: [
            domB.el({ tag: "button", attrs: { role: "tab" }, text: "Share this host" }),
            domB.el({ tag: "input", attrs: { "aria-label": "Another device", type: "radio" } }),
            domB.el({
              tag: "select",
              attrs: { "aria-label": "Share address" },
              children: [domB.el({ tag: "option", value: "lan-1", text: "192.168.1.50 (LAN)" })],
            }),
            domB.el({
              tag: "button",
              attrs: { "aria-label": "Refresh addresses" },
              text: "Refresh",
            }),
            domB.el({
              tag: "button",
              text: "Generate pairing offer",
              disabled: true,
              onClick: () => {
                generateClickedB = true;
              },
            }),
            domB.el({ tag: "span", text: "Limited to this machine." }),
          ],
        }),
      );

      const driverB = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("discoverSshHosts")) {
          liveRulesB = [
            {
              name: "{foreign-rule-c}",
              displayName: "BiBCode Remote Access",
              direction: "Inbound",
              action: "Allow",
              enabled: "True",
              profile: "Domain, Private",
              protocol: "TCP",
              program: exePath,
            },
          ];
          return { settled: true, hostCount: 0 } as T;
        }
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        if (expr.includes("inspectWslSettings")) {
          return {
            settled: true,
            available: false,
            selectedValue: "unavailable",
            statusText: "WSL is unavailable.",
            errorText: "",
          } as T;
        }
        return await domB.evaluate<T>(expr);
      });

      await expect(
        runWindowsReleaseSmoke(
          {
            executable: exePath,
            expectedSha256: sha,
            bibcodeHomeParent: parentDir,
            timeoutMs: 10_000,
            allowElevatedFirewall: true,
            allowLiveWsl: false,
            jsonOut: jsonOutB,
          },
          {
            platform: "win32",
            pathStyle: HOST_PATH_STYLE,
            lockDir,
            accountKey: "r6-precheck-b",
            assertNoRunning: () => undefined,
            snapshotDeepLink: () => () => undefined,
            runWhoamiGroups: () => ({ status: 0, stdout: "S-1-16-12288", stderr: "" }),
            powerShell: (script, env = {}) => {
              if (script.includes("Remove-NetFirewallRule")) {
                for (const name of (env.BIBCODE_FIREWALL_RULE_NAMES ?? "").split("|")) {
                  if (name) removeCallsB.push(name);
                }
                liveRulesB = liveRulesB.filter((r) => !removeCallsB.includes(String(r.name)));
                return { status: 0, stdout: "", stderr: "" };
              }
              return { status: 0, stdout: JSON.stringify(liveRulesB), stderr: "" };
            },
            launchDesktop: async () => {
              let exited = false;
              return {
                pid: 9602,
                cdpPort: 9682,
                backendPort: 46602,
                startedAtMs: 1_000,
                target: {
                  id: "main",
                  type: "page",
                  title: "BiBCode",
                  url: "http://tauri.localhost/",
                  webSocketDebuggerUrl: "ws://127.0.0.1:9682/devtools/page/main",
                },
                driver: driverB,
                getExitInfo: () => ({
                  exited,
                  code: exited ? 0 : null,
                  signal: null,
                  exitedAtMs: exited ? 2_000 : null,
                }),
                waitForExit: async () => ({ code: 0, signal: null, exitedAtMs: 2_000 }),
                shutdown: async () => {
                  exited = true;
                  return { exitCode: 0, exitedAtMs: 2_000 };
                },
                dispose: async () => undefined,
              };
            },
            queryEvent1000: async () => [],
          },
        ),
      ).rejects.toThrow(/Windows release smoke failed.*\{foreign-rule-c\}/i);

      expect(generateClickedB).toBe(false);
      expect(removeCallsB).toEqual([]);
      expect(liveRulesB.map((r) => r.name)).toEqual(["{foreign-rule-c}"]);
      const reportB = JSON.parse(NodeFS.readFileSync(jsonOutB, "utf8")) as {
        passed: boolean;
        scenarios: ReadonlyArray<{ id: string; status: string }>;
        teardownErrors: ReadonlyArray<string>;
      };
      expect(reportB.scenarios.find((s) => s.id === "elevated-generate-firewall")?.status).toBe(
        "failed",
      );
      expect(reportB.passed).toBe(false);
      expect(reportB.teardownErrors.some((entry) => entry.includes("{foreign-rule-c}"))).toBe(true);
    });

    it("[R6 Finding 4] verifies selected WSL distro trigger text and live isolated primary backend HTTP readiness before toggling WSL off", async () => {
      const linuxBin = String.raw`C:\ci-build\target\x86_64-unknown-linux-gnu\release\bibcode`;
      const wslRunner = (args: ReadonlyArray<string>) => {
        if (args[0] === "-l") {
          return { status: 0, stdout: "  NAME STATE VERSION\n* Ubuntu Running 2\n", stderr: "" };
        }
        if (args.includes("wslpath")) {
          return {
            status: 0,
            stdout: "/mnt/c/ci-build/target/x86_64-unknown-linux-gnu/release/bibcode\n",
            stderr: "",
          };
        }
        if (args.includes("test")) return { status: 0, stdout: "", stderr: "" };
        if (args.includes("env")) {
          return {
            status: 0,
            stdout: "HOME=/home/test-user\nBIBCODE_HOME=/tmp/bibcode-smoke-wsl-r6\n",
            stderr: "",
          };
        }
        return { status: 1, stdout: "", stderr: "unexpected" };
      };
      const emptyFirewallPs = () => ({ status: 0, stdout: "[]", stderr: "" });

      const buildWslUiDriver = (triggerTextAfterEnable: string) => {
        const clickedButtons: string[] = [];
        const dom = createFakeDomHarness();
        const rowContent = dom.el({ tag: "div" });
        const wslRow = dom.el({
          tag: "div",
          className: "border-t border-border/60",
          children: [rowContent],
        });
        const trigger = dom.el({
          tag: "button",
          attrs: { "aria-label": "WSL backend" },
          text: "Off",
          onClick: () => {
            dom.body.appendChild(
              dom.el({
                tag: "div",
                attrs: { role: "option" },
                text: "Ubuntu (default)",
                onClick: () => {
                  dom.body.appendChild(
                    dom.el({
                      tag: "button",
                      text: "Use only WSL",
                      onClick: () => {
                        clickedButtons.push("Use only WSL");
                        trigger.textContent = triggerTextAfterEnable;
                        rowContent.replaceChildren(
                          dom.el({ tag: "h3", text: "WSL backend" }),
                          trigger,
                          dom.el({
                            tag: "span",
                            attrs: {
                              role: "switch",
                              "aria-label": "Run WSL only",
                              "aria-checked": "true",
                              "data-checked": "",
                            },
                          }),
                        );
                      },
                    }),
                  );
                },
              }),
            );
            dom.body.appendChild(
              dom.el({
                tag: "div",
                attrs: { role: "option" },
                text: "Off",
                onClick: () => {
                  dom.body.appendChild(
                    dom.el({
                      tag: "button",
                      text: "Switch to Windows",
                      onClick: () => {
                        clickedButtons.push("Switch to Windows");
                        trigger.textContent = "Off";
                        rowContent.replaceChildren(
                          dom.el({ tag: "h3", text: "WSL backend" }),
                          trigger,
                        );
                      },
                    }),
                  );
                },
              }),
            );
          },
        });
        rowContent.replaceChildren(dom.el({ tag: "h3", text: "WSL backend" }), trigger);
        dom.body.appendChild(wslRow);

        const driver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
          if (expr.includes("openShareThisHost")) {
            return {
              settled: true,
              addressOptions: ["192.168.1.50"],
              exposureText: "Limited to this machine.",
            } as T;
          }
          if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
          if (expr.includes("submitManualSsh")) {
            return {
              errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
              dialogClosed: true,
            } as T;
          }
          if (expr.includes("inspectWslSettings")) {
            return {
              settled: true,
              available: true,
              selectedValue: "Off",
              statusText: "WSL backend",
              errorText: "",
            } as T;
          }
          return await dom.evaluate<T>(expr);
        });
        return { driver, clickedButtons };
      };

      // Case A: Wrong-distro trigger text ("DifferentDistro") with checked "Run WSL only" switch MUST fail.
      const wrongDistro = buildWslUiDriver("DifferentDistro");
      const wrongDistroRes = await runWindowsReleaseSmokeScenarios(wrongDistro.driver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: true,
        stepTimeoutMs: 250,
        cwd: String.raw`C:\ci-build`,
        env: { BIBCODE_PORT: "45123" },
        fileExists: (candidate) => candidate === linuxBin,
        powerShell: emptyFirewallPs,
        wslRunner,
        verifyWslPrimaryBackendReady: async () => undefined,
      });
      expect(wrongDistroRes.scenarios.find((s) => s.id === "wsl-live-restart")?.status).toBe(
        "failed",
      );
      expect(wrongDistro.clickedButtons).toEqual(["Use only WSL", "Switch to Windows"]);

      // Case B: Unreachable primary backend on isolated backendPort MUST fail default HTTP readiness check.
      const unreachablePort = await reserveFreeLoopbackPort();
      const unreachableUi = buildWslUiDriver("Ubuntu");
      const unreachableRes = await runWindowsReleaseSmokeScenarios(unreachableUi.driver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: true,
        stepTimeoutMs: 250,
        cwd: String.raw`C:\ci-build`,
        env: { BIBCODE_PORT: String(unreachablePort) },
        fileExists: (candidate) => candidate === linuxBin,
        powerShell: emptyFirewallPs,
        wslRunner,
      });
      const unreachableScenario = unreachableRes.scenarios.find((s) => s.id === "wsl-live-restart");
      expect(unreachableScenario?.status).toBe("failed");
      expect(unreachableScenario?.error).toMatch(/127\.0\.0\.1|backend|environment|ready/i);
      expect(unreachableUi.clickedButtons).toEqual(["Use only WSL", "Switch to Windows"]);

      // Case C: Matching distro text ("Ubuntu (default)") + healthy isolated backend HTTP endpoint passes.
      let envDescriptorHits = 0;
      const server = NodeHttp.createServer((req, res) => {
        if (req.url === "/.well-known/bibcode/environment") {
          envDescriptorHits += 1;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              environmentId: "wsl-smoke",
              platform: { os: "linux", arch: "x86_64" },
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end("Not Found");
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      try {
        const addr = server.address();
        const serverPort = typeof addr === "object" && addr ? addr.port : 0;
        expect(serverPort).toBeGreaterThan(0);
        expect(serverPort).not.toBe(3773);

        const healthyUi = buildWslUiDriver("Ubuntu (default)");
        const healthyRes = await runWindowsReleaseSmokeScenarios(healthyUi.driver, {
          executable: VALID_EXE,
          executableSha256: "a".repeat(64),
          allowElevatedFirewall: false,
          allowLiveWsl: true,
          stepTimeoutMs: 1_000,
          cwd: String.raw`C:\ci-build`,
          env: { BIBCODE_PORT: String(serverPort) },
          fileExists: (candidate) => candidate === linuxBin,
          powerShell: emptyFirewallPs,
          wslRunner,
        });
        expect(healthyRes.scenarios.find((s) => s.id === "wsl-live-restart")?.status).toBe(
          "passed",
        );
        expect(envDescriptorHits).toBeGreaterThanOrEqual(1);
        expect(healthyUi.clickedButtons).toEqual(["Use only WSL", "Switch to Windows"]);

        // Case D: Injectable verifyWslPrimaryBackendReady receives isolated backendPort, distro, and signal.
        const injectedUi = buildWslUiDriver("Ubuntu");
        const controllerD = new AbortController();
        const readyCallsD: Array<{
          readonly backendPort: number;
          readonly distro: string;
          readonly hasSignal: boolean;
        }> = [];
        const injectedRes = await runWindowsReleaseSmokeScenarios(injectedUi.driver, {
          executable: VALID_EXE,
          executableSha256: "a".repeat(64),
          allowElevatedFirewall: false,
          allowLiveWsl: true,
          backendPort: 45678,
          signal: controllerD.signal,
          stepTimeoutMs: 1_000,
          cwd: String.raw`C:\ci-build`,
          env: {},
          fileExists: (candidate) => candidate === linuxBin,
          powerShell: emptyFirewallPs,
          wslRunner,
          verifyWslPrimaryBackendReady: async ({ backendPort, distro, signal }) => {
            readyCallsD.push({
              backendPort,
              distro,
              hasSignal: signal === controllerD.signal,
            });
          },
        });
        expect(injectedRes.scenarios.find((s) => s.id === "wsl-live-restart")?.status).toBe(
          "passed",
        );
        expect(readyCallsD).toEqual([{ backendPort: 45678, distro: "Ubuntu", hasSignal: true }]);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it("[R6 Finding 5] normalizes duplicate case-variant Windows env keys once before launch so prerequisite probes and child spawn agree with zero duplicate keys", async () => {
      const parentDir = makeTempDir("bibcode-r6-env-parent-");
      const lockDir = makeTempDir("bibcode-r6-env-lock-");
      const exePath = NodePath.join(parentDir, "bibcode-desktop.exe");
      NodeFS.writeFileSync(exePath, "release-exe-fixture");
      const sha = NodeCrypto.createHash("sha256").update("release-exe-fixture").digest("hex");

      const firstBin = String.raw`C:\custom\wsl\first-bibcode`;
      const secondBin = String.raw`C:\custom\wsl\second-bibcode`;

      // Direct launchIsolatedShippedDesktop with duplicate case-variant keys MUST emit zero duplicate case keys.
      let directSpawnEnv: NodeJS.ProcessEnv | undefined;
      const directChild = new NodeEvents.EventEmitter() as NodeEvents.EventEmitter & {
        pid: number;
        exitCode: number | null;
        signalCode: NodeJS.Signals | null;
        stdout: null;
        stderr: null;
      };
      directChild.pid = 9605;
      directChild.exitCode = null;
      directChild.signalCode = null;
      directChild.stdout = null;
      directChild.stderr = null;

      const directSession = await launchIsolatedShippedDesktop(
        {
          executable: VALID_EXE,
          bibcodeHome: String.raw`C:\smoke\r6-env\bibcode-home`,
          webview2UserDataDir: String.raw`C:\smoke\r6-env\webview2`,
          timeoutMs: 500,
        },
        {
          baseEnv: {
            BIBCODE_WSL_SERVER_BINARY: firstBin,
            Bibcode_Wsl_Server_Binary: secondBin,
          },
          spawn: (_exe, _args, spawnOpts) => {
            directSpawnEnv = spawnOpts.env;
            return directChild as unknown as ReturnType<typeof NodeChildProcess.spawn>;
          },
          discoverTarget: async ({ cdpPort }) => ({
            id: "main",
            type: "page",
            title: "BiBCode",
            url: "http://tauri.localhost/",
            webSocketDebuggerUrl: `ws://127.0.0.1:${String(cdpPort)}/devtools/page/main`,
          }),
          connectCdp: async () => ({
            page: {} as never,
            send: vi.fn(),
            evaluate: vi.fn(),
            waitFor: vi.fn(),
            click: vi.fn(),
            typeCharacter: vi.fn(),
            pressKey: vi.fn(),
            close: vi.fn(),
          }),
          killProcessTree: () => {
            directChild.exitCode = 0;
            directChild.emit("exit", 0, null);
          },
        },
      );
      await directSession.dispose();

      const directUpperKeys = Object.keys(directSpawnEnv ?? {}).map((k) => k.toUpperCase());
      expect(new Set(directUpperKeys).size).toBe(directUpperKeys.length);
      expect(
        resolveWindowsSideWslBinaryCandidates(String.raw`C:\repo`, directSpawnEnv ?? {})[0],
      ).toBe(secondBin);

      // End-to-end runWindowsReleaseSmoke with both duplicate variants and uppercase undefined + mixed-case path.
      for (const rawBaseEnv of [
        {
          BIBCODE_WSL_SERVER_BINARY: firstBin,
          Bibcode_Wsl_Server_Binary: secondBin,
          WSLENV: "BIBCODE_HOME/p",
        },
        {
          BIBCODE_WSL_SERVER_BINARY: undefined,
          Bibcode_Wsl_Server_Binary: secondBin,
          WSLENV: "BIBCODE_HOME/p",
        },
      ] as const) {
        const wslpathTargets: string[] = [];
        const probeEnvs: Array<Readonly<Record<string, string | undefined>> | undefined> = [];
        const dom = createFakeDomHarness();
        const rowContent = dom.el({ tag: "div" });
        const wslRow = dom.el({
          tag: "div",
          className: "border-t border-border/60",
          children: [rowContent],
        });
        const trigger = dom.el({
          tag: "button",
          attrs: { "aria-label": "WSL backend" },
          text: "Off",
          onClick: () => {
            dom.body.appendChild(
              dom.el({
                tag: "div",
                attrs: { role: "option" },
                text: "Ubuntu (default)",
                onClick: () => {
                  trigger.textContent = "Ubuntu";
                  dom.body.appendChild(
                    dom.el({
                      tag: "button",
                      text: "Use only WSL",
                      onClick: () => {
                        rowContent.replaceChildren(
                          dom.el({ tag: "h3", text: "WSL backend" }),
                          trigger,
                          dom.el({
                            tag: "span",
                            attrs: {
                              role: "switch",
                              "aria-label": "Run WSL only",
                              "aria-checked": "true",
                              "data-checked": "",
                            },
                          }),
                        );
                      },
                    }),
                  );
                },
              }),
            );
            dom.body.appendChild(
              dom.el({
                tag: "div",
                attrs: { role: "option" },
                text: "Off",
                onClick: () => {
                  dom.body.appendChild(
                    dom.el({
                      tag: "button",
                      text: "Switch to Windows",
                      onClick: () => {
                        trigger.textContent = "Off";
                        rowContent.replaceChildren(
                          dom.el({ tag: "h3", text: "WSL backend" }),
                          trigger,
                        );
                      },
                    }),
                  );
                },
              }),
            );
          },
        });
        rowContent.replaceChildren(dom.el({ tag: "h3", text: "WSL backend" }), trigger);
        dom.body.appendChild(wslRow);

        const driver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
          if (expr.includes("openShareThisHost")) {
            return {
              settled: true,
              addressOptions: ["192.168.1.50"],
              exposureText: "Limited to this machine.",
            } as T;
          }
          if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
          if (expr.includes("submitManualSsh")) {
            return {
              errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
              dialogClosed: true,
            } as T;
          }
          if (expr.includes("inspectWslSettings")) {
            return {
              settled: true,
              available: true,
              selectedValue: "Off",
              statusText: "WSL backend",
              errorText: "",
            } as T;
          }
          return await dom.evaluate<T>(expr);
        });

        let spawnedChildEnv: NodeJS.ProcessEnv | undefined;
        let runLaunchedSession:
          | Awaited<ReturnType<typeof launchIsolatedShippedDesktop>>
          | undefined;
        const report = await runWindowsReleaseSmoke(
          {
            executable: exePath,
            expectedSha256: sha,
            bibcodeHomeParent: parentDir,
            timeoutMs: 10_000,
            allowElevatedFirewall: false,
            allowLiveWsl: true,
          },
          {
            platform: "win32",
            pathStyle: HOST_PATH_STYLE,
            lockDir,
            accountKey: "r6-env-smoke",
            baseEnv: rawBaseEnv,
            assertNoRunning: () => undefined,
            snapshotDeepLink: () => () => undefined,
            powerShell: () => ({ status: 0, stdout: "[]", stderr: "" }),
            fileExists: (candidate) => candidate === secondBin,
            verifyWslPrimaryBackendReady: async () => undefined,
            wslRunner: (args, env) => {
              probeEnvs.push(env);
              if (args[0] === "-l") {
                return {
                  status: 0,
                  stdout: "  NAME STATE VERSION\n* Ubuntu Running 2\n",
                  stderr: "",
                };
              }
              if (args.includes("wslpath")) {
                const targetArg = args[args.length - 1] ?? "";
                wslpathTargets.push(targetArg);
                if (targetArg.includes("bibcode-home")) {
                  return { status: 0, stdout: "/tmp/bibcode-smoke-wsl-r6\n", stderr: "" };
                }
                return { status: 0, stdout: "/mnt/c/custom/wsl/second-bibcode\n", stderr: "" };
              }
              if (args.includes("test")) return { status: 0, stdout: "", stderr: "" };
              if (args.includes("env")) {
                return {
                  status: 0,
                  stdout: "HOME=/home/test-user\nBIBCODE_HOME=/tmp/bibcode-smoke-wsl-r6\n",
                  stderr: "",
                };
              }
              return { status: 1, stdout: "", stderr: "unexpected" };
            },
            launchDesktop: async (paths, launchOpts) => {
              const fakeChild = new NodeEvents.EventEmitter() as NodeEvents.EventEmitter & {
                pid: number;
                exitCode: number | null;
                signalCode: NodeJS.Signals | null;
                stdout: null;
                stderr: null;
              };
              fakeChild.pid = 9606;
              fakeChild.exitCode = null;
              fakeChild.signalCode = null;
              fakeChild.stdout = null;
              fakeChild.stderr = null;

              runLaunchedSession = await launchIsolatedShippedDesktop(
                {
                  executable: paths.executable,
                  bibcodeHome: paths.bibcodeHome,
                  webview2UserDataDir: paths.webview2UserDataDir,
                  timeoutMs: 1_000,
                },
                {
                  ...(launchOpts?.baseEnv !== undefined ? { baseEnv: launchOpts.baseEnv } : {}),
                  spawn: (_exe, _args, spawnOpts) => {
                    spawnedChildEnv = spawnOpts.env;
                    return fakeChild as unknown as ReturnType<typeof NodeChildProcess.spawn>;
                  },
                  discoverTarget: async ({ cdpPort }) => ({
                    id: "main",
                    type: "page",
                    title: "BiBCode",
                    url: "http://tauri.localhost/",
                    webSocketDebuggerUrl: `ws://127.0.0.1:${String(cdpPort)}/devtools/page/main`,
                  }),
                  connectCdp: async () => driver,
                  sendWmClose: () => {
                    fakeChild.exitCode = 0;
                    fakeChild.emit("exit", 0, null);
                    return true;
                  },
                  killProcessTree: () => {
                    fakeChild.exitCode = 0;
                    fakeChild.emit("exit", 0, null);
                  },
                },
              );
              return runLaunchedSession;
            },
            queryEvent1000: async () => [],
          },
        );

        expect(report.passed).toBe(true);
        const childKeysUpper = Object.keys(spawnedChildEnv ?? {}).map((k) => k.toUpperCase());
        expect(new Set(childKeysUpper).size).toBe(childKeysUpper.length);
        expect(Object.values(spawnedChildEnv ?? {}).every((v) => v !== undefined)).toBe(true);
        expect(
          resolveWindowsSideWslBinaryCandidates(String.raw`C:\repo`, spawnedChildEnv ?? {})[0],
        ).toBe(secondBin);
        expect(wslpathTargets).toContain(secondBin);
        expect(wslpathTargets).not.toContain(firstBin);
        for (const probeEnv of probeEnvs) {
          const probeUpper = Object.keys(probeEnv ?? {}).map((k) => k.toUpperCase());
          expect(new Set(probeUpper).size).toBe(probeUpper.length);
        }
      }
    });
  });

  describe("R7 cross-vendor final fix pass regression tests (Findings 1-10)", () => {
    it("[R7 Group 1 | codex #1] fails closed on ownerless/empty lock files across paused O_CREAT|O_EXCL publisher interleaving and corrupt JSON", () => {
      for (const code of ["ENOTSUP", "EPERM"] as const) {
        const lockDir = makeTempDir(`bibcode-r7-exfat-${code.toLowerCase()}-`);
        const accountKey = `r7-paused-${code.toLowerCase()}`;
        const linkSyncErr = () => {
          throw Object.assign(new Error(`Hard link unsupported (${code})`), { code });
        };

        let contenderBErr: unknown;
        let sawZeroByteDuringPause = false;
        const lockA = acquireSmokeAccountLock({
          lockDir,
          accountKey,
          pid: 7101,
          linkSync: linkSyncErr,
          beforeFallbackWrite: (targetPath) => {
            sawZeroByteDuringPause =
              NodeFS.existsSync(targetPath) && NodeFS.readFileSync(targetPath, "utf8") === "";
            try {
              acquireSmokeAccountLock({
                lockDir,
                accountKey,
                pid: 7102,
                isPidAlive: () => false,
                linkSync: linkSyncErr,
                nowMs: () => Date.now() + 60_000,
              });
            } catch (err) {
              contenderBErr = err;
            }
          },
        });

        expect(sawZeroByteDuringPause).toBe(true);
        expect(contenderBErr).toBeInstanceOf(WindowsReleaseSmokeError);
        expect((contenderBErr as Error).message).toContain(lockA.lockPath);
        expect((contenderBErr as Error).message).toMatch(/exFAT|FAT32/i);
        expect((contenderBErr as Error).message).toMatch(/remove .* manually/i);

        const held = JSON.parse(NodeFS.readFileSync(lockA.lockPath, "utf8")) as {
          pid: number;
          token: string;
        };
        expect(held.pid).toBe(7101);
        expect(held.token.length).toBeGreaterThan(0);

        // Corrupt/unparseable JSON in main lock and .recover also fail closed naming exact file path.
        lockA.release();
        expect(NodeFS.existsSync(lockA.lockPath)).toBe(false);

        NodeFS.writeFileSync(lockA.lockPath, "{partial", "utf8");
        let corruptMainErr: unknown;
        try {
          acquireSmokeAccountLock({
            lockDir,
            accountKey,
            pid: 7103,
            isPidAlive: () => false,
            linkSync: linkSyncErr,
            nowMs: () => Date.now() + 60_000,
          });
        } catch (err) {
          corruptMainErr = err;
        }
        expect(corruptMainErr).toBeInstanceOf(WindowsReleaseSmokeError);
        expect((corruptMainErr as Error).message).toContain(lockA.lockPath);
        expect((corruptMainErr as Error).message).toMatch(/exFAT|FAT32/i);
        expect(NodeFS.readFileSync(lockA.lockPath, "utf8")).toBe("{partial");

        const deadMainPayload = `${JSON.stringify({ pid: 999_991, token: "dead-main", createdAtMs: 1_000 })}\n`;
        const recoverPath = `${lockA.lockPath}.recover`;
        NodeFS.writeFileSync(lockA.lockPath, deadMainPayload, "utf8");
        NodeFS.writeFileSync(recoverPath, "{partial-recover", "utf8");
        let corruptRecoverErr: unknown;
        try {
          acquireSmokeAccountLock({
            lockDir,
            accountKey,
            pid: 7104,
            isPidAlive: () => false,
            linkSync: linkSyncErr,
            nowMs: () => Date.now() + 60_000,
          });
        } catch (err) {
          corruptRecoverErr = err;
        }
        expect(corruptRecoverErr).toBeInstanceOf(WindowsReleaseSmokeError);
        expect((corruptRecoverErr as Error).message).toContain(recoverPath);
        expect((corruptRecoverErr as Error).message).toMatch(/exFAT|FAT32/i);
        expect(NodeFS.readFileSync(recoverPath, "utf8")).toBe("{partial-recover");
      }
    });

    it("[R7 Group 2 | codex #2 & claude #3] scopes firewall ambiguity to same-exe rules and skips inner+outer cleanup when ambiguous", async () => {
      const parentDir = makeTempDir("bibcode-r7-fw-parent-");
      const lockDir = makeTempDir("bibcode-r7-fw-lock-");
      const exePath = NodePath.join(parentDir, "bibcode-desktop.exe");
      NodeFS.writeFileSync(exePath, "release-exe-fixture");
      const sha = NodeCrypto.createHash("sha256").update("release-exe-fixture").digest("hex");

      // Case A (codex #2): preflight [], post-Generate [A, B] (both same exe), inner cleanup query sees [B] -> ZERO Remove-NetFirewallRule in BOTH inner and outer finally!
      const jsonOutA = NodePath.join(parentDir, "r7-codex2-report.json");
      let liveRulesA: Array<Record<string, unknown>> = [];
      let queryCountA = 0;
      const removeCallsA: string[] = [];
      const driverA = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          } as T;
        }
        if (expr.includes("generateWideOffer")) {
          liveRulesA = [
            {
              name: "{smoke-rule-a}",
              displayName: "BiBCode Remote Access",
              direction: "Inbound",
              action: "Allow",
              enabled: "True",
              profile: "Domain, Private",
              protocol: "TCP",
              program: exePath,
            },
            {
              name: "{foreign-rule-b}",
              displayName: "BiBCode Remote Access",
              direction: "Inbound",
              action: "Allow",
              enabled: "True",
              profile: "Domain, Private",
              protocol: "TCP",
              program: exePath,
            },
          ];
          return {
            pairingCode: "bibcode://pair?code=TEST1234",
            browserUrl: "http://192.168.1.50:3773/pair",
            exposureText: "Reachable at http://192.168.1.50:3773/",
          } as T;
        }
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        if (expr.includes("inspectWslSettings")) {
          return {
            settled: true,
            available: false,
            selectedValue: "unavailable",
            statusText: "WSL is unavailable.",
            errorText: "",
          } as T;
        }
        return { ready: true } as T;
      });

      await expect(
        runWindowsReleaseSmoke(
          {
            executable: exePath,
            expectedSha256: sha,
            bibcodeHomeParent: parentDir,
            timeoutMs: 10_000,
            allowElevatedFirewall: true,
            allowLiveWsl: false,
            jsonOut: jsonOutA,
          },
          {
            platform: "win32",
            pathStyle: HOST_PATH_STYLE,
            lockDir,
            accountKey: "r7-codex2",
            assertNoRunning: () => undefined,
            snapshotDeepLink: () => () => undefined,
            runWhoamiGroups: () => ({ status: 0, stdout: "S-1-16-12288", stderr: "" }),
            powerShell: (script, env = {}) => {
              if (script.includes("Remove-NetFirewallRule")) {
                for (const name of (env.BIBCODE_FIREWALL_RULE_NAMES ?? "").split("|")) {
                  if (name) removeCallsA.push(name);
                }
                liveRulesA = liveRulesA.filter((r) => !removeCallsA.includes(String(r.name)));
                return { status: 0, stdout: "", stderr: "" };
              }
              queryCountA += 1;
              if (queryCountA >= 5) {
                // Rule A vanished right before inner finally cleanup query, leaving only foreign rule B!
                liveRulesA = liveRulesA.filter((r) => r.name !== "{smoke-rule-a}");
              }
              return { status: 0, stdout: JSON.stringify(liveRulesA), stderr: "" };
            },
            launchDesktop: async () => {
              let exited = false;
              return {
                pid: 9701,
                cdpPort: 9781,
                backendPort: 46701,
                startedAtMs: 1_000,
                target: {
                  id: "main",
                  type: "page",
                  title: "BiBCode",
                  url: "http://tauri.localhost/",
                  webSocketDebuggerUrl: "ws://127.0.0.1:9781/devtools/page/main",
                },
                driver: driverA,
                getExitInfo: () => ({
                  exited,
                  code: exited ? 0 : null,
                  signal: null,
                  exitedAtMs: exited ? 2_000 : null,
                }),
                waitForExit: async () => ({ code: 0, signal: null, exitedAtMs: 2_000 }),
                shutdown: async () => {
                  exited = true;
                  return { exitCode: 0, exitedAtMs: 2_000 };
                },
                dispose: async () => undefined,
              };
            },
            queryEvent1000: async () => [],
          },
        ),
      ).rejects.toThrow(/Windows release smoke failed.*\{foreign-rule-b\}/i);

      expect(removeCallsA).toEqual([]);
      expect(liveRulesA.map((r) => r.name)).toEqual(["{foreign-rule-b}"]);
      const reportA = JSON.parse(NodeFS.readFileSync(jsonOutA, "utf8")) as {
        passed: boolean;
        teardownErrors: ReadonlyArray<string>;
      };
      expect(reportA.passed).toBe(false);
      expect(reportA.teardownErrors.some((e) => e.includes("{foreign-rule-b}"))).toBe(true);

      // Case B (claude #3): post-Generate [A (same exe), B (different exe)], first Remove-NetFirewallRule fails transiently, second succeeds -> outer teardown retries and removes ONLY A, leaving B untouched!
      const jsonOutB = NodePath.join(parentDir, "r7-claude3-report.json");
      const otherExe = String.raw`C:\other-install\BiBCode\bibcode-desktop.exe`;
      let liveRulesB: Array<Record<string, unknown>> = [];
      let removeAttemptsB = 0;
      const removeCallsB: string[] = [];
      const driverB = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          } as T;
        }
        if (expr.includes("generateWideOffer")) {
          liveRulesB = [
            {
              name: "{smoke-rule-a}",
              displayName: "BiBCode Remote Access",
              direction: "Inbound",
              action: "Allow",
              enabled: "True",
              profile: "Domain, Private",
              protocol: "TCP",
              program: exePath,
            },
            {
              name: "{foreign-other-exe-b}",
              displayName: "BiBCode Remote Access",
              direction: "Inbound",
              action: "Allow",
              enabled: "True",
              profile: "Domain, Private",
              protocol: "TCP",
              program: otherExe,
            },
          ];
          return {
            pairingCode: "bibcode://pair?code=TEST1234",
            browserUrl: "http://192.168.1.50:3773/pair",
            exposureText: "Reachable at http://192.168.1.50:3773/",
          } as T;
        }
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        if (expr.includes("inspectWslSettings")) {
          return {
            settled: true,
            available: false,
            selectedValue: "unavailable",
            statusText: "WSL is unavailable.",
            errorText: "",
          } as T;
        }
        return { ready: true } as T;
      });

      await expect(
        runWindowsReleaseSmoke(
          {
            executable: exePath,
            expectedSha256: sha,
            bibcodeHomeParent: parentDir,
            timeoutMs: 10_000,
            allowElevatedFirewall: true,
            allowLiveWsl: false,
            jsonOut: jsonOutB,
          },
          {
            platform: "win32",
            pathStyle: HOST_PATH_STYLE,
            lockDir,
            accountKey: "r7-claude3",
            assertNoRunning: () => undefined,
            snapshotDeepLink: () => () => undefined,
            runWhoamiGroups: () => ({ status: 0, stdout: "S-1-16-12288", stderr: "" }),
            powerShell: (script, env = {}) => {
              if (script.includes("Remove-NetFirewallRule")) {
                removeAttemptsB += 1;
                const names = (env.BIBCODE_FIREWALL_RULE_NAMES ?? "").split("|").filter(Boolean);
                removeCallsB.push(...names);
                if (removeAttemptsB === 1) {
                  return { status: 1, stdout: "", stderr: "transient failure on inner cleanup" };
                }
                liveRulesB = liveRulesB.filter((r) => !names.includes(String(r.name)));
                return { status: 0, stdout: "", stderr: "" };
              }
              return { status: 0, stdout: JSON.stringify(liveRulesB), stderr: "" };
            },
            launchDesktop: async () => {
              let exited = false;
              return {
                pid: 9702,
                cdpPort: 9782,
                backendPort: 46702,
                startedAtMs: 1_000,
                target: {
                  id: "main",
                  type: "page",
                  title: "BiBCode",
                  url: "http://tauri.localhost/",
                  webSocketDebuggerUrl: "ws://127.0.0.1:9782/devtools/page/main",
                },
                driver: driverB,
                getExitInfo: () => ({
                  exited,
                  code: exited ? 0 : null,
                  signal: null,
                  exitedAtMs: exited ? 2_000 : null,
                }),
                waitForExit: async () => ({ code: 0, signal: null, exitedAtMs: 2_000 }),
                shutdown: async () => {
                  exited = true;
                  return { exitCode: 0, exitedAtMs: 2_000 };
                },
                dispose: async () => undefined,
              };
            },
            queryEvent1000: async () => [],
          },
        ),
      ).rejects.toThrow(/Windows release smoke failed.*Expected 1 BiBCode Remote Access rule/i);

      expect(removeAttemptsB).toBe(2);
      expect(removeCallsB).toEqual(["{smoke-rule-a}", "{smoke-rule-a}"]);
      expect(liveRulesB.map((r) => r.name)).toEqual(["{foreign-other-exe-b}"]);
      const reportB = JSON.parse(NodeFS.readFileSync(jsonOutB, "utf8")) as {
        passed: boolean;
        teardownErrors: ReadonlyArray<string>;
      };
      expect(reportB.passed).toBe(false);
      expect(reportB.teardownErrors).toEqual([]);
    });

    it("[R7 Group 3 | codex #3] disarms firewall cleanup when generateWideOffer fails pre-click before genBtn.click()", async () => {
      const parentDir = makeTempDir("bibcode-r7-preclick-parent-");
      const lockDir = makeTempDir("bibcode-r7-preclick-lock-");
      const exePath = NodePath.join(parentDir, "bibcode-desktop.exe");
      NodeFS.writeFileSync(exePath, "release-exe-fixture");
      const sha = NodeCrypto.createHash("sha256").update("release-exe-fixture").digest("hex");

      for (const failureMode of ["disabled-button", "empty-select"] as const) {
        const jsonOut = NodePath.join(parentDir, `r7-preclick-${failureMode}.json`);
        const removeCalls: string[] = [];
        let genClicked = false;
        let liveRules: Array<Record<string, unknown>> = [];
        const dom = createFakeDomHarness();
        const selectEl = dom.el({
          tag: "select",
          attrs: { "aria-label": "Share address" },
          children: [dom.el({ tag: "option", value: "lan-1", text: "192.168.1.50 (LAN)" })],
        });
        const genBtn = dom.el({
          tag: "button",
          text: "Generate pairing offer",
          disabled: false,
          onClick: () => {
            genClicked = true;
          },
        });
        const anotherRadio = dom.el({
          tag: "input",
          attrs: { "aria-label": "Another device", type: "radio" },
          onClick: () => {
            // Clicking "Another device" disables the button or clears options right before genBtn.click().
            if (failureMode === "disabled-button") {
              genBtn.disabled = true;
            } else {
              selectEl.replaceChildren();
            }
          },
        });
        dom.body.appendChild(
          dom.el({
            tag: "div",
            children: [
              dom.el({ tag: "button", attrs: { role: "tab" }, text: "Share this host" }),
              anotherRadio,
              selectEl,
              dom.el({
                tag: "button",
                attrs: { "aria-label": "Refresh addresses" },
                text: "Refresh",
              }),
              genBtn,
              dom.el({ tag: "span", text: "Limited to this machine." }),
            ],
          }),
        );

        const driver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
          if (expr.includes("discoverSshHosts")) {
            // Foreign same-exe rule appears after scenario; since click never happened, cleanup MUST stay disarmed.
            liveRules = [
              {
                name: "{foreign-rule-preclick}",
                displayName: "BiBCode Remote Access",
                direction: "Inbound",
                action: "Allow",
                enabled: "True",
                profile: "Domain, Private",
                protocol: "TCP",
                program: exePath,
              },
            ];
            return { settled: true, hostCount: 0 } as T;
          }
          if (expr.includes("submitManualSsh")) {
            return {
              errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
              dialogClosed: true,
            } as T;
          }
          if (expr.includes("inspectWslSettings")) {
            return {
              settled: true,
              available: false,
              selectedValue: "unavailable",
              statusText: "WSL is unavailable.",
              errorText: "",
            } as T;
          }
          return await dom.evaluate<T>(expr);
        });

        await expect(
          runWindowsReleaseSmoke(
            {
              executable: exePath,
              expectedSha256: sha,
              bibcodeHomeParent: parentDir,
              timeoutMs: 10_000,
              allowElevatedFirewall: true,
              allowLiveWsl: false,
              jsonOut,
            },
            {
              platform: "win32",
              pathStyle: HOST_PATH_STYLE,
              lockDir,
              accountKey: `r7-preclick-${failureMode}`,
              assertNoRunning: () => undefined,
              snapshotDeepLink: () => () => undefined,
              runWhoamiGroups: () => ({ status: 0, stdout: "S-1-16-12288", stderr: "" }),
              powerShell: (script, env = {}) => {
                if (script.includes("Remove-NetFirewallRule")) {
                  for (const name of (env.BIBCODE_FIREWALL_RULE_NAMES ?? "").split("|")) {
                    if (name) removeCalls.push(name);
                  }
                  liveRules = liveRules.filter((r) => !removeCalls.includes(String(r.name)));
                  return { status: 0, stdout: "", stderr: "" };
                }
                return { status: 0, stdout: JSON.stringify(liveRules), stderr: "" };
              },
              launchDesktop: async () => {
                let exited = false;
                return {
                  pid: 9703,
                  cdpPort: 9783,
                  backendPort: 46703,
                  startedAtMs: 1_000,
                  target: {
                    id: "main",
                    type: "page",
                    title: "BiBCode",
                    url: "http://tauri.localhost/",
                    webSocketDebuggerUrl: "ws://127.0.0.1:9783/devtools/page/main",
                  },
                  driver,
                  getExitInfo: () => ({
                    exited,
                    code: exited ? 0 : null,
                    signal: null,
                    exitedAtMs: exited ? 2_000 : null,
                  }),
                  waitForExit: async () => ({ code: 0, signal: null, exitedAtMs: 2_000 }),
                  shutdown: async () => {
                    exited = true;
                    return { exitCode: 0, exitedAtMs: 2_000 };
                  },
                  dispose: async () => undefined,
                };
              },
              queryEvent1000: async () => [],
            },
          ),
        ).rejects.toThrow(/Windows release smoke failed.*\{foreign-rule-preclick\}/i);

        expect(genClicked).toBe(false);
        expect(removeCalls).toEqual([]);
        expect(liveRules.map((r) => r.name)).toEqual(["{foreign-rule-preclick}"]);
        const report = JSON.parse(NodeFS.readFileSync(jsonOut, "utf8")) as {
          scenarios: ReadonlyArray<{ id: string; status: string }>;
          teardownErrors: ReadonlyArray<string>;
        };
        expect(report.scenarios.find((s) => s.id === "elevated-generate-firewall")?.status).toBe(
          "failed",
        );
        expect(
          report.teardownErrors.some((entry) => entry.includes("{foreign-rule-preclick}")),
        ).toBe(true);
      }
    });

    it("[R7 Group 4 | codex #4] reads every Windows env key case-insensitively in validateWindowsSmokePaths", () => {
      const memFs = makeInMemorySmokeFs();
      const mixedEnv = normalizeWindowsEnv({
        LocalAppData: String.raw`D:\Redirected\Local`,
        AppData: String.raw`D:\Redirected\Roaming`,
        UserProfile: String.raw`D:\Redirected\User`,
        ProgramFiles: String.raw`D:\Redirected\ProgramFiles`,
        "ProgramFiles(x86)": String.raw`D:\Redirected\ProgramFiles86`,
        SystemRoot: String.raw`D:\Redirected\SystemRoot`,
        windir: String.raw`D:\Redirected\WinDir`,
      });

      for (const badExe of [
        String.raw`D:\Redirected\Local\Programs\BiBCode\bibcode-desktop.exe`,
        String.raw`D:\Redirected\Local\BiBCode\bibcode-desktop.exe`,
        String.raw`D:\Redirected\ProgramFiles\BiBCode\bibcode-desktop.exe`,
        String.raw`D:\Redirected\ProgramFiles86\BiBCode\bibcode-desktop.exe`,
        String.raw`D:\Redirected\SystemRoot\System32\bibcode-desktop.exe`,
        String.raw`D:\Redirected\WinDir\bibcode-desktop.exe`,
      ]) {
        expect(() =>
          validateWindowsSmokePaths(
            { executable: badExe, bibcodeHomeParent: String.raw`D:\SafeSmoke` },
            { env: mixedEnv, fs: memFs },
          ),
        ).toThrow(WindowsReleaseSmokeError);
      }

      for (const badHome of [
        String.raw`D:\Redirected\User\.bibcode`,
        String.raw`D:\Redirected\Local\BiBCode`,
        String.raw`D:\Redirected\Roaming\BiBCode`,
      ]) {
        expect(() =>
          validateWindowsSmokePaths(
            {
              executable: String.raw`D:\SafeBuilds\bibcode-desktop.exe`,
              bibcodeHomeParent: badHome,
            },
            { env: mixedEnv, fs: memFs },
          ),
        ).toThrow(WindowsReleaseSmokeError);
      }

      const safe = validateWindowsSmokePaths(
        {
          executable: String.raw`D:\SafeBuilds\bibcode-desktop.exe`,
          bibcodeHomeParent: String.raw`D:\SafeSmoke`,
          runId: "r7-env-ok",
        },
        { env: mixedEnv, fs: memFs },
      );
      expect(safe.executable).toBe(String.raw`D:\SafeBuilds\bibcode-desktop.exe`);
      expect(safe.runRoot).toBe(String.raw`D:\SafeSmoke\bibcode-smoke-r7-env-ok`);
    });

    it("[R7 Group 5 | codex #5 & codex #8] rejects non-array/blank firewall JSON and rechecks firewall rules between distro selection and Use only WSL confirm", async () => {
      const linuxBin = String.raw`C:\ci-build\target\x86_64-unknown-linux-gnu\release\bibcode`;
      const wslRunner = (args: ReadonlyArray<string>) => {
        if (args[0] === "-l") {
          return { status: 0, stdout: "  NAME STATE VERSION\n* Ubuntu Running 2\n", stderr: "" };
        }
        if (args.includes("wslpath")) {
          return {
            status: 0,
            stdout: "/mnt/c/ci-build/target/x86_64-unknown-linux-gnu/release/bibcode\n",
            stderr: "",
          };
        }
        if (args.includes("test")) return { status: 0, stdout: "", stderr: "" };
        if (args.includes("env")) {
          return {
            status: 0,
            stdout: "HOME=/home/test-user\nBIBCODE_HOME=/tmp/bibcode-smoke-wsl-r7\n",
            stderr: "",
          };
        }
        return { status: 1, stdout: "", stderr: "unexpected" };
      };

      const buildSplitWslDriver = () => {
        const clickedButtons: string[] = [];
        const dom = createFakeDomHarness();
        const rowContent = dom.el({ tag: "div" });
        const wslRow = dom.el({
          tag: "div",
          className: "border-t border-border/60",
          children: [rowContent],
        });
        const trigger = dom.el({
          tag: "button",
          attrs: { "aria-label": "WSL backend" },
          text: "Off",
          onClick: () => {
            dom.body.appendChild(
              dom.el({
                tag: "div",
                attrs: { role: "option" },
                text: "Ubuntu (default)",
                onClick: () => {
                  clickedButtons.push("option:Ubuntu (default)");
                  const dialogEl = dom.el({
                    tag: "div",
                    children: [
                      dom.el({
                        tag: "button",
                        text: "Cancel",
                        onClick: () => {
                          clickedButtons.push("Cancel");
                          dialogEl.replaceChildren();
                        },
                      }),
                      dom.el({
                        tag: "button",
                        text: "Use only WSL",
                        onClick: () => {
                          clickedButtons.push("Use only WSL");
                          trigger.textContent = "Ubuntu";
                          rowContent.replaceChildren(
                            dom.el({ tag: "h3", text: "WSL backend" }),
                            trigger,
                            dom.el({
                              tag: "span",
                              attrs: {
                                role: "switch",
                                "aria-label": "Run WSL only",
                                "aria-checked": "true",
                                "data-checked": "",
                              },
                            }),
                          );
                        },
                      }),
                    ],
                  });
                  dom.body.appendChild(dialogEl);
                },
              }),
            );
          },
        });
        rowContent.replaceChildren(dom.el({ tag: "h3", text: "WSL backend" }), trigger);
        dom.body.appendChild(wslRow);

        const driver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
          if (expr.includes("openShareThisHost")) {
            return {
              settled: true,
              addressOptions: ["192.168.1.50"],
              exposureText: "Limited to this machine.",
            } as T;
          }
          if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
          if (expr.includes("submitManualSsh")) {
            return {
              errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
              dialogClosed: true,
            } as T;
          }
          if (expr.includes("inspectWslSettings")) {
            return {
              settled: true,
              available: true,
              selectedValue: "Off",
              statusText: "WSL backend",
              errorText: "",
            } as T;
          }
          return await dom.evaluate<T>(expr);
        });
        return { driver, clickedButtons };
      };

      // Case A (codex #8): blank stdout, "null", "{}", and "[null]" all fail firewall query -> elevated preflight throws and live WSL becomes unavailable without clicking Use only WSL.
      for (const badStdout of ["", "null", "{}", "[null]"] as const) {
        const uiBad = buildSplitWslDriver();
        await expect(
          runWindowsReleaseSmokeScenarios(uiBad.driver, {
            executable: VALID_EXE,
            executableSha256: "a".repeat(64),
            allowElevatedFirewall: true,
            allowLiveWsl: false,
            runWhoamiGroups: () => ({ status: 0, stdout: "S-1-16-12288", stderr: "" }),
            powerShell: () => ({ status: 0, stdout: badStdout, stderr: "" }),
          }),
        ).rejects.toThrow(WindowsReleaseSmokeError);

        const wslBadRes = await runWindowsReleaseSmokeScenarios(uiBad.driver, {
          executable: VALID_EXE,
          executableSha256: "a".repeat(64),
          allowElevatedFirewall: false,
          allowLiveWsl: true,
          backendPort: 45701,
          stepTimeoutMs: 300,
          cwd: String.raw`C:\ci-build`,
          env: {},
          fileExists: (candidate) => candidate === linuxBin,
          wslRunner,
          powerShell: () => ({ status: 0, stdout: badStdout, stderr: "" }),
        });
        const wslBadScenario = wslBadRes.scenarios.find((s) => s.id === "wsl-live-restart");
        expect(wslBadRes.hasFailures).toBe(false);
        expect(wslBadScenario?.status).toBe("unavailable");
        expect(wslBadScenario?.evidenceClass).toBe("unavailable");
        expect(uiBad.clickedButtons).toEqual([]);
      }

      // Case B (codex #5): First firewall query returns [], distro is selected opening dialog, then second firewall query sees a newly added rule (or fails) -> cancels dialog, NEVER clicks "Use only WSL", records unavailable.
      for (const secondQueryMode of ["rule-appeared", "query-failed"] as const) {
        const uiSplit = buildSplitWslDriver();
        let queryIdx = 0;
        const splitRes = await runWindowsReleaseSmokeScenarios(uiSplit.driver, {
          executable: VALID_EXE,
          executableSha256: "a".repeat(64),
          allowElevatedFirewall: false,
          allowLiveWsl: true,
          backendPort: 45702,
          stepTimeoutMs: 300,
          cwd: String.raw`C:\ci-build`,
          env: {},
          fileExists: (candidate) => candidate === linuxBin,
          wslRunner,
          powerShell: () => {
            queryIdx += 1;
            if (queryIdx === 1) return { status: 0, stdout: "[]", stderr: "" };
            if (secondQueryMode === "query-failed") {
              return { status: 1, stdout: "", stderr: "Access denied on second firewall query" };
            }
            return {
              status: 0,
              stdout: JSON.stringify([
                {
                  name: "{late-foreign-rule}",
                  displayName: "BiBCode Remote Access",
                  direction: "Inbound",
                  action: "Allow",
                  enabled: "True",
                  profile: "Domain, Private",
                  protocol: "TCP",
                  program: String.raw`C:\Program Files\BiBCode\bibcode-desktop.exe`,
                },
              ]),
              stderr: "",
            };
          },
        });
        const splitScenario = splitRes.scenarios.find((s) => s.id === "wsl-live-restart");
        expect(splitRes.hasFailures).toBe(false);
        expect(splitScenario?.status).toBe("unavailable");
        expect(splitScenario?.evidenceClass).toBe("unavailable");
        expect(splitScenario?.unavailableReason).toMatch(/BiBCode Remote Access|firewall/i);
        expect(uiSplit.clickedButtons).toContain("option:Ubuntu (default)");
        expect(uiSplit.clickedButtons).toContain("Cancel");
        expect(uiSplit.clickedButtons).not.toContain("Use only WSL");
      }
    });

    it("[R7 Group 6 | claude #1, claude #2, codex #6, codex #7] enforces Linux OS check, active httpBaseUrl port check, pre-click backendPort check, stepTimeoutMs polling, and always runs toggleWslOff in finally", async () => {
      const linuxBin = String.raw`C:\ci-build\target\x86_64-unknown-linux-gnu\release\bibcode`;
      const wslRunner = (args: ReadonlyArray<string>) => {
        if (args[0] === "-l") {
          return { status: 0, stdout: "  NAME STATE VERSION\n* Ubuntu Running 2\n", stderr: "" };
        }
        if (args.includes("wslpath")) {
          return {
            status: 0,
            stdout: "/mnt/c/ci-build/target/x86_64-unknown-linux-gnu/release/bibcode\n",
            stderr: "",
          };
        }
        if (args.includes("test")) return { status: 0, stdout: "", stderr: "" };
        if (args.includes("env")) {
          return {
            status: 0,
            stdout: "HOME=/home/test-user\nBIBCODE_HOME=/tmp/bibcode-smoke-wsl-r7\n",
            stderr: "",
          };
        }
        return { status: 1, stdout: "", stderr: "unexpected" };
      };
      const emptyFirewallPs = () => ({ status: 0, stdout: "[]", stderr: "" });

      const buildWslUi = (
        options: {
          readonly failToggleOff?: boolean;
          readonly tauriBootstraps?: ReadonlyArray<Record<string, unknown>>;
        } = {},
      ) => {
        const clickedButtons: string[] = [];
        const dom = createFakeDomHarness();
        const rowContent = dom.el({ tag: "div" });
        const wslRow = dom.el({
          tag: "div",
          className: "border-t border-border/60",
          children: [rowContent],
        });
        const trigger = dom.el({
          tag: "button",
          attrs: { "aria-label": "WSL backend" },
          text: "Off",
          onClick: () => {
            dom.body.appendChild(
              dom.el({
                tag: "div",
                attrs: { role: "option" },
                text: "Ubuntu (default)",
                onClick: () => {
                  clickedButtons.push("option:Ubuntu (default)");
                  dom.body.appendChild(
                    dom.el({
                      tag: "button",
                      text: "Use only WSL",
                      onClick: () => {
                        clickedButtons.push("Use only WSL");
                        trigger.textContent = "Ubuntu";
                        rowContent.replaceChildren(
                          dom.el({ tag: "h3", text: "WSL backend" }),
                          trigger,
                          dom.el({
                            tag: "span",
                            attrs: {
                              role: "switch",
                              "aria-label": "Run WSL only",
                              "aria-checked": "true",
                              "data-checked": "",
                            },
                          }),
                        );
                      },
                    }),
                  );
                },
              }),
            );
            dom.body.appendChild(
              dom.el({
                tag: "div",
                attrs: { role: "option" },
                text: "Off",
                onClick: () => {
                  dom.body.appendChild(
                    dom.el({
                      tag: "button",
                      text: "Switch to Windows",
                      onClick: () => {
                        clickedButtons.push("Switch to Windows");
                        if (options.failToggleOff) {
                          rowContent.replaceChildren(
                            dom.el({ tag: "h3", text: "WSL backend" }),
                            dom.el({
                              tag: "span",
                              attrs: { role: "alert" },
                              className: "text-destructive",
                              text: "WSL backend state unavailable",
                            }),
                          );
                          return;
                        }
                        trigger.textContent = "Off";
                        rowContent.replaceChildren(
                          dom.el({ tag: "h3", text: "WSL backend" }),
                          trigger,
                        );
                      },
                    }),
                  );
                },
              }),
            );
          },
        });
        rowContent.replaceChildren(dom.el({ tag: "h3", text: "WSL backend" }), trigger);
        dom.body.appendChild(wslRow);

        const driver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
          if (expr.includes("openShareThisHost")) {
            return {
              settled: true,
              addressOptions: ["192.168.1.50"],
              exposureText: "Limited to this machine.",
            } as T;
          }
          if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
          if (expr.includes("submitManualSsh")) {
            return {
              errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
              dialogClosed: true,
            } as T;
          }
          if (expr.includes("inspectWslSettings")) {
            return {
              settled: true,
              available: true,
              selectedValue: "Off",
              statusText: "WSL backend",
              errorText: "",
            } as T;
          }
          if (
            options.tauriBootstraps &&
            expr.includes("desktop_bridge_get_local_environment_bootstraps")
          ) {
            const tauriWindow = {
              __TAURI_INTERNALS__: {
                invoke: async (cmd: string) =>
                  cmd === "desktop_bridge_get_local_environment_bootstraps"
                    ? options.tauriBootstraps
                    : null,
              },
            };
            return (await NodeVM.runInNewContext(expr, {
              window: tauriWindow,
              Array,
              Object,
            })) as T;
          }
          return await dom.evaluate<T>(expr);
        });
        return { driver, clickedButtons };
      };

      // Case A (claude #1, codex #6, claude #2): Windows descriptor, {}, and [] all FAIL readiness AND still click "Switch to Windows" in finally!
      for (const badDescriptor of [
        { environmentId: "primary", platform: { os: "windows", arch: "x64" } },
        {},
        [],
      ] as const) {
        const server = NodeHttp.createServer((req, res) => {
          if (req.url === "/.well-known/bibcode/environment") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify(badDescriptor));
            return;
          }
          res.writeHead(404);
          res.end();
        });
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", () => resolve());
        });
        try {
          const addr = server.address();
          const port = typeof addr === "object" && addr ? addr.port : 0;
          const ui = buildWslUi();
          const res = await runWindowsReleaseSmokeScenarios(ui.driver, {
            executable: VALID_EXE,
            executableSha256: "a".repeat(64),
            allowElevatedFirewall: false,
            allowLiveWsl: true,
            backendPort: port,
            stepTimeoutMs: 250,
            cwd: String.raw`C:\ci-build`,
            env: {},
            fileExists: (candidate) => candidate === linuxBin,
            powerShell: emptyFirewallPs,
            wslRunner,
          });
          const scenario = res.scenarios.find((s) => s.id === "wsl-live-restart");
          expect(scenario?.status).toBe("failed");
          expect(scenario?.error).toMatch(/linux|platform\.os/i);
          expect(ui.clickedButtons).toEqual([
            "option:Ubuntu (default)",
            "Use only WSL",
            "Switch to Windows",
          ]);
        } finally {
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      }

      // Case B (codex #6): window.__TAURI_INTERNALS__ non-127.0.0.1 WSL httpBaseUrl succeeds on matching port when Linux, and rejects mismatched port while still toggling WSL off.
      const wslHostPort = 45781;
      const tauriLinuxUi = buildWslUi({
        tauriBootstraps: [
          { id: "primary", httpBaseUrl: `http://127.0.0.2:${String(wslHostPort)}` },
        ],
      });
      const fetchedUrls: string[] = [];
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        fetchedUrls.push(url);
        return new Response(
          JSON.stringify({
            environmentId: "primary",
            platform: { os: "linux", arch: "x64" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });
      try {
        const wslHostRes = await runWindowsReleaseSmokeScenarios(tauriLinuxUi.driver, {
          executable: VALID_EXE,
          executableSha256: "a".repeat(64),
          allowElevatedFirewall: false,
          allowLiveWsl: true,
          backendPort: wslHostPort,
          stepTimeoutMs: 500,
          cwd: String.raw`C:\ci-build`,
          env: {},
          fileExists: (candidate) => candidate === linuxBin,
          powerShell: emptyFirewallPs,
          wslRunner,
        });
        expect(wslHostRes.scenarios.find((s) => s.id === "wsl-live-restart")?.status).toBe(
          "passed",
        );
        expect(fetchedUrls).toEqual([
          `http://127.0.0.2:${String(wslHostPort)}/.well-known/bibcode/environment`,
        ]);
        expect(tauriLinuxUi.clickedButtons).toEqual([
          "option:Ubuntu (default)",
          "Use only WSL",
          "Switch to Windows",
        ]);
      } finally {
        fetchSpy.mockRestore();
      }

      const wrongPortUi = buildWslUi({
        tauriBootstraps: [{ id: "primary", httpBaseUrl: "http://127.0.0.2:3773" }],
      });
      const wrongPortRes = await runWindowsReleaseSmokeScenarios(wrongPortUi.driver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: true,
        backendPort: wslHostPort,
        stepTimeoutMs: 300,
        cwd: String.raw`C:\ci-build`,
        env: {},
        fileExists: (candidate) => candidate === linuxBin,
        powerShell: emptyFirewallPs,
        wslRunner,
      });
      const wrongPortScenario = wrongPortRes.scenarios.find((s) => s.id === "wsl-live-restart");
      expect(wrongPortScenario?.status).toBe("failed");
      expect(wrongPortScenario?.error).toMatch(/3773|port/i);
      expect(wrongPortUi.clickedButtons).toEqual([
        "option:Ubuntu (default)",
        "Use only WSL",
        "Switch to Windows",
      ]);

      // Case C (claude #2): readiness failure + toggleWslOff failure combines BOTH errors cleanly.
      const unreachablePort = await reserveFreeLoopbackPort();
      const doubleFailUi = buildWslUi({ failToggleOff: true });
      const doubleFailRes = await runWindowsReleaseSmokeScenarios(doubleFailUi.driver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: true,
        backendPort: unreachablePort,
        stepTimeoutMs: 250,
        cwd: String.raw`C:\ci-build`,
        env: {},
        fileExists: (candidate) => candidate === linuxBin,
        powerShell: emptyFirewallPs,
        wslRunner,
      });
      const doubleFailScenario = doubleFailRes.scenarios.find((s) => s.id === "wsl-live-restart");
      expect(doubleFailScenario?.status).toBe("failed");
      expect(doubleFailScenario?.error).toMatch(/did not become ready/i);
      expect(doubleFailScenario?.error).toMatch(/WSL toggle-off error/i);
      expect(doubleFailUi.clickedButtons).toEqual([
        "option:Ubuntu (default)",
        "Use only WSL",
        "Switch to Windows",
      ]);

      // Case D: Missing or production (3773) backendPort fails BEFORE opening WSL selector or clicking Use only WSL!
      for (const badEnv of [{}, { BIBCODE_PORT: "3773" }] as const) {
        const preFailUi = buildWslUi();
        const preFailRes = await runWindowsReleaseSmokeScenarios(preFailUi.driver, {
          executable: VALID_EXE,
          executableSha256: "a".repeat(64),
          allowElevatedFirewall: false,
          allowLiveWsl: true,
          stepTimeoutMs: 250,
          cwd: String.raw`C:\ci-build`,
          env: badEnv,
          fileExists: (candidate) => candidate === linuxBin,
          powerShell: emptyFirewallPs,
          wslRunner,
        });
        const preFailScenario = preFailRes.scenarios.find((s) => s.id === "wsl-live-restart");
        expect(preFailScenario?.status).toBe("failed");
        expect(preFailScenario?.error).toMatch(/Isolated primary backendPort/i);
        expect(preFailUi.clickedButtons).toEqual([]);
      }

      // Case E (codex #7): Readiness timeout follows stepTimeoutMs (not capped at 5_000 ms) in both hook and default polling.
      const timeoutUi = buildWslUi();
      let seenTimeoutMs: number | undefined;
      const timeoutRes = await runWindowsReleaseSmokeScenarios(timeoutUi.driver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: true,
        backendPort: 45782,
        stepTimeoutMs: 12_000,
        cwd: String.raw`C:\ci-build`,
        env: {},
        fileExists: (candidate) => candidate === linuxBin,
        powerShell: emptyFirewallPs,
        wslRunner,
        verifyWslPrimaryBackendReady: async ({ timeoutMs }) => {
          seenTimeoutMs = timeoutMs;
        },
      });
      expect(timeoutRes.scenarios.find((s) => s.id === "wsl-live-restart")?.status).toBe("passed");
      expect(seenTimeoutMs).toBe(12_000);

      // Default polling retries past 6_000 ms when stepTimeoutMs is 12_000 ms (not capped at 5_000 ms).
      const realDateNow = Date.now;
      let virtualOffsetMs = 0;
      let defaultPollAttempts = 0;
      const dateNowSpy = vi
        .spyOn(Date, "now")
        .mockImplementation(() => realDateNow() + virtualOffsetMs);
      const pollFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        defaultPollAttempts += 1;
        if (defaultPollAttempts === 1) {
          virtualOffsetMs = 6_000;
          return new Response("starting", { status: 503 });
        }
        return new Response(
          JSON.stringify({ environmentId: "primary", platform: { os: "linux", arch: "x64" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });
      try {
        const longPollUi = buildWslUi();
        const longPollRes = await runWindowsReleaseSmokeScenarios(longPollUi.driver, {
          executable: VALID_EXE,
          executableSha256: "a".repeat(64),
          allowElevatedFirewall: false,
          allowLiveWsl: true,
          backendPort: 45783,
          stepTimeoutMs: 12_000,
          cwd: String.raw`C:\ci-build`,
          env: {},
          fileExists: (candidate) => candidate === linuxBin,
          powerShell: emptyFirewallPs,
          wslRunner,
        });
        expect(longPollRes.scenarios.find((s) => s.id === "wsl-live-restart")?.status).toBe(
          "passed",
        );
        expect(defaultPollAttempts).toBe(2);
      } finally {
        pollFetchSpy.mockRestore();
        dateNowSpy.mockRestore();
      }
    });
  });

  describe("R8 cross-vendor final polish regression tests (codex #1-7, claude #1-2)", () => {
    it("[R8 Group 1 | codex #1] rechecks firewall rule absence after precheckGenerateWideOffer and leaves cleanup disarmed without clicking Generate", async () => {
      const parentDir = makeTempDir("bibcode-r8-g1-parent-");
      const lockDir = makeTempDir("bibcode-r8-g1-lock-");
      const exePath = NodePath.join(parentDir, "bibcode-desktop.exe");
      NodeFS.writeFileSync(exePath, "release-exe-fixture");
      const sha = NodeCrypto.createHash("sha256").update("release-exe-fixture").digest("hex");
      const jsonOut = NodePath.join(parentDir, "r8-g1-report.json");

      let genClicked = false;
      const removeCalls: string[] = [];
      let liveRules: Array<Record<string, unknown>> = [];
      const dom = createFakeDomHarness();
      dom.body.appendChild(
        dom.el({
          tag: "div",
          children: [
            dom.el({ tag: "button", attrs: { role: "tab" }, text: "Share this host" }),
            dom.el({ tag: "input", attrs: { "aria-label": "Another device", type: "radio" } }),
            dom.el({
              tag: "select",
              attrs: { "aria-label": "Share address" },
              children: [dom.el({ tag: "option", value: "lan-1", text: "192.168.1.50 (LAN)" })],
            }),
            dom.el({
              tag: "button",
              attrs: { "aria-label": "Refresh addresses" },
              text: "Refresh",
            }),
            dom.el({
              tag: "button",
              text: "Generate pairing offer",
              disabled: false,
              onClick: () => {
                genClicked = true;
              },
            }),
            dom.el({ tag: "span", text: "Limited to this machine." }),
          ],
        }),
      );

      const driver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("precheckGenerateWideOffer")) {
          const result = await dom.evaluate<T>(expr);
          // Concurrent process creates a BiBCode Remote Access rule for another executable right after UI precheck!
          liveRules = [
            {
              name: "{late-foreign-other-exe}",
              displayName: "BiBCode Remote Access",
              direction: "Inbound",
              action: "Allow",
              enabled: "True",
              profile: "Domain, Private",
              protocol: "TCP",
              program: String.raw`C:\Program Files\BiBCode\bibcode-desktop.exe`,
            },
          ];
          return result;
        }
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        if (expr.includes("inspectWslSettings")) {
          return {
            settled: true,
            available: false,
            selectedValue: "unavailable",
            statusText: "WSL is unavailable.",
            errorText: "",
          } as T;
        }
        return await dom.evaluate<T>(expr);
      });

      await expect(
        runWindowsReleaseSmoke(
          {
            executable: exePath,
            expectedSha256: sha,
            bibcodeHomeParent: parentDir,
            timeoutMs: 10_000,
            allowElevatedFirewall: true,
            allowLiveWsl: false,
            jsonOut,
          },
          {
            platform: "win32",
            pathStyle: HOST_PATH_STYLE,
            lockDir,
            accountKey: "r8-g1",
            assertNoRunning: () => undefined,
            snapshotDeepLink: () => () => undefined,
            runWhoamiGroups: () => ({ status: 0, stdout: "S-1-16-12288", stderr: "" }),
            powerShell: (script, env = {}) => {
              if (script.includes("Remove-NetFirewallRule")) {
                for (const name of (env.BIBCODE_FIREWALL_RULE_NAMES ?? "").split("|")) {
                  if (name) removeCalls.push(name);
                }
                liveRules = liveRules.filter((r) => !removeCalls.includes(String(r.name)));
                return { status: 0, stdout: "", stderr: "" };
              }
              return { status: 0, stdout: JSON.stringify(liveRules), stderr: "" };
            },
            launchDesktop: async () => {
              let exited = false;
              return {
                pid: 9801,
                cdpPort: 9881,
                backendPort: 46801,
                startedAtMs: 1_000,
                target: {
                  id: "main",
                  type: "page",
                  title: "BiBCode",
                  url: "http://tauri.localhost/",
                  webSocketDebuggerUrl: "ws://127.0.0.1:9881/devtools/page/main",
                },
                driver,
                getExitInfo: () => ({
                  exited,
                  code: exited ? 0 : null,
                  signal: null,
                  exitedAtMs: exited ? 2_000 : null,
                }),
                waitForExit: async () => ({ code: 0, signal: null, exitedAtMs: 2_000 }),
                shutdown: async () => {
                  exited = true;
                  return { exitCode: 0, exitedAtMs: 2_000 };
                },
                dispose: async () => undefined,
              };
            },
            queryEvent1000: async () => [],
          },
        ),
      ).rejects.toThrow(/Windows release smoke failed.*before Generate/i);

      expect(genClicked).toBe(false);
      expect(removeCalls).toEqual([]);
      expect(liveRules.map((r) => r.name)).toEqual(["{late-foreign-other-exe}"]);
      const report = JSON.parse(NodeFS.readFileSync(jsonOut, "utf8")) as {
        scenarios: ReadonlyArray<{ id: string; status: string; error?: string }>;
        teardownErrors: ReadonlyArray<string>;
      };
      const elevated = report.scenarios.find((s) => s.id === "elevated-generate-firewall");
      expect(elevated?.status).toBe("failed");
      expect(elevated?.error).toMatch(/before Generate/i);
      expect(report.teardownErrors).toEqual([]);
    });

    it("[R8 Group 2 | codex #2] keeps firewall cleanup disarmed when generateWideOffer is rejected before dispatch", async () => {
      // Part A: connectBoundedCdpPage throws CdpPreDispatchError without sending Runtime.evaluate when deadline expired.
      const sentExpressions: string[] = [];
      class DeadlineFakeWs extends EventTarget {
        static readonly OPEN = 1;
        static readonly CLOSED = 3;
        readyState = 0;
        constructor(_url: string) {
          super();
          queueMicrotask(() => {
            this.readyState = DeadlineFakeWs.OPEN;
            this.dispatchEvent(new Event("open"));
          });
        }
        send(data: string): void {
          const parsed = JSON.parse(data) as {
            id: number;
            method: string;
            params?: { expression?: string };
          };
          let value: unknown = {};
          if (parsed.method === "Runtime.evaluate") {
            const expr = parsed.params?.expression ?? "";
            sentExpressions.push(expr);
            if (expr.includes("openShareThisHost")) {
              value = {
                settled: true,
                addressOptions: ["192.168.1.50"],
                exposureText: "Limited to this machine.",
              };
            } else if (expr.includes("precheckGenerateWideOffer")) {
              value = { ready: true };
            } else if (expr.includes("discoverSshHosts")) {
              value = { settled: true, hostCount: 0 };
            } else if (expr.includes("submitManualSsh")) {
              value = {
                errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
                dialogClosed: true,
              };
            } else {
              value = {
                settled: true,
                available: false,
                selectedValue: "unavailable",
                statusText: "WSL is unavailable.",
                errorText: "",
              };
            }
          }
          queueMicrotask(() => {
            this.dispatchEvent(
              new MessageEvent("message", {
                data: JSON.stringify({
                  id: parsed.id,
                  result: parsed.method === "Runtime.evaluate" ? { result: { value } } : {},
                }),
              }),
            );
          });
        }
        close(): void {
          this.readyState = DeadlineFakeWs.CLOSED;
          this.dispatchEvent(new Event("close"));
        }
      }

      const realNow = Date.now;
      let offsetMs = 0;
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offsetMs);
      try {
        const unitDriver = await connectBoundedCdpPage("ws://127.0.0.1:9333/devtools/page/unit", {
          stepTimeoutMs: 5_000,
          overallTimeoutMs: 500,
          WebSocketImpl: DeadlineFakeWs as unknown as typeof WebSocket,
        });
        offsetMs = 1_000;
        let preDispatchErr: unknown;
        try {
          await unitDriver.evaluate(
            "/* smokeStep:generateWideOffer */ (() => ({ clicked: true }))()",
          );
        } catch (err) {
          preDispatchErr = err;
        }
        expect(preDispatchErr).toBeInstanceOf(WindowsReleaseSmokeError);
        expect((preDispatchErr as Error).name).toBe("CdpPreDispatchError");
        expect(sentExpressions.some((expr) => expr.includes("generateWideOffer"))).toBe(false);
        unitDriver.close();

        // Part B: Full runWindowsReleaseSmoke where overall deadline expires right before generateWideOffer dispatch
        // and a foreign same-exe rule appears afterwards -> cleanup stays DISARMED (zero Remove-NetFirewallRule calls).
        sentExpressions.length = 0;
        offsetMs = 0;
        const parentDir = makeTempDir("bibcode-r8-g2-parent-");
        const lockDir = makeTempDir("bibcode-r8-g2-lock-");
        const exePath = NodePath.join(parentDir, "bibcode-desktop.exe");
        NodeFS.writeFileSync(exePath, "release-exe-fixture");
        const sha = NodeCrypto.createHash("sha256").update("release-exe-fixture").digest("hex");
        const jsonOut = NodePath.join(parentDir, "r8-g2-report.json");

        let liveRules: Array<Record<string, unknown>> = [];
        const removeCalls: string[] = [];

        class PrecheckExpiryWs extends DeadlineFakeWs {
          override send(data: string): void {
            const parsed = JSON.parse(data) as {
              method: string;
              params?: { expression?: string };
            };
            if (
              parsed.method === "Runtime.evaluate" &&
              (parsed.params?.expression ?? "").includes("precheckGenerateWideOffer")
            ) {
              // Expire overall deadline right when precheck completes, before generateWideOffer dispatches.
              offsetMs = 20_000;
            }
            super.send(data);
          }
        }

        const runDriver = await connectBoundedCdpPage("ws://127.0.0.1:9333/devtools/page/run", {
          stepTimeoutMs: 5_000,
          overallTimeoutMs: 5_000,
          WebSocketImpl: PrecheckExpiryWs as unknown as typeof WebSocket,
        });

        await expect(
          runWindowsReleaseSmoke(
            {
              executable: exePath,
              expectedSha256: sha,
              bibcodeHomeParent: parentDir,
              timeoutMs: 10_000,
              allowElevatedFirewall: true,
              allowLiveWsl: false,
              jsonOut,
            },
            {
              platform: "win32",
              pathStyle: HOST_PATH_STYLE,
              lockDir,
              accountKey: "r8-g2",
              assertNoRunning: () => undefined,
              snapshotDeepLink: () => () => undefined,
              runWhoamiGroups: () => ({ status: 0, stdout: "S-1-16-12288", stderr: "" }),
              powerShell: (script, env = {}) => {
                if (script.includes("Remove-NetFirewallRule")) {
                  for (const name of (env.BIBCODE_FIREWALL_RULE_NAMES ?? "").split("|")) {
                    if (name) removeCalls.push(name);
                  }
                  liveRules = liveRules.filter((r) => !removeCalls.includes(String(r.name)));
                  return { status: 0, stdout: "", stderr: "" };
                }
                return { status: 0, stdout: JSON.stringify(liveRules), stderr: "" };
              },
              launchDesktop: async () => {
                let exited = false;
                return {
                  pid: 9802,
                  cdpPort: 9882,
                  backendPort: 46802,
                  startedAtMs: 1_000,
                  target: {
                    id: "main",
                    type: "page",
                    title: "BiBCode",
                    url: "http://tauri.localhost/",
                    webSocketDebuggerUrl: "ws://127.0.0.1:9882/devtools/page/main",
                  },
                  driver: runDriver,
                  getExitInfo: () => ({
                    exited,
                    code: exited ? 0 : null,
                    signal: null,
                    exitedAtMs: exited ? 2_000 : null,
                  }),
                  waitForExit: async () => ({ code: 0, signal: null, exitedAtMs: 2_000 }),
                  shutdown: async () => {
                    exited = true;
                    // Foreign same-exe rule appears after scenario; since Generate never dispatched, outer teardown MUST NOT delete it!
                    liveRules = [
                      {
                        name: "{foreign-rule-predispatch}",
                        displayName: "BiBCode Remote Access",
                        direction: "Inbound",
                        action: "Allow",
                        enabled: "True",
                        profile: "Domain, Private",
                        protocol: "TCP",
                        program: exePath,
                      },
                    ];
                    return { exitCode: 0, exitedAtMs: 2_000 };
                  },
                  dispose: async () => undefined,
                };
              },
              queryEvent1000: async () => [],
            },
          ),
        ).rejects.toThrow(/Windows release smoke failed.*\{foreign-rule-predispatch\}/i);

        expect(sentExpressions.some((expr) => expr.includes("generateWideOffer"))).toBe(false);
        expect(removeCalls).toEqual([]);
        expect(liveRules.map((r) => r.name)).toEqual(["{foreign-rule-predispatch}"]);
        const report = JSON.parse(NodeFS.readFileSync(jsonOut, "utf8")) as {
          scenarios: ReadonlyArray<{ id: string; status: string }>;
          teardownErrors: ReadonlyArray<string>;
        };
        expect(report.scenarios.find((s) => s.id === "elevated-generate-firewall")?.status).toBe(
          "failed",
        );
        expect(
          report.teardownErrors.some((entry) => entry.includes("{foreign-rule-predispatch}")),
        ).toBe(true);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it("[R8 Group 3 | claude #1, codex #3] rolls back with toggleWslOff (including direct Switch to Windows recovery button) when confirmWslOnly fails with alert or timeout", async () => {
      const linuxBin = String.raw`C:\ci-build\target\x86_64-unknown-linux-gnu\release\bibcode`;
      const wslRunner = (args: ReadonlyArray<string>) => {
        if (args[0] === "-l") {
          return { status: 0, stdout: "  NAME STATE VERSION\n* Ubuntu Running 2\n", stderr: "" };
        }
        if (args.includes("wslpath")) {
          return {
            status: 0,
            stdout: "/mnt/c/ci-build/target/x86_64-unknown-linux-gnu/release/bibcode\n",
            stderr: "",
          };
        }
        if (args.includes("test")) return { status: 0, stdout: "", stderr: "" };
        if (args.includes("env")) {
          return {
            status: 0,
            stdout: "HOME=/home/test-user\nBIBCODE_HOME=/tmp/bibcode-smoke-wsl-r8\n",
            stderr: "",
          };
        }
        return { status: 1, stdout: "", stderr: "unexpected" };
      };
      const emptyFirewallPs = () => ({ status: 0, stdout: "[]", stderr: "" });

      // Case A: Clicking "Use only WSL" renders [role="alert"] and a direct "Switch to Windows" recovery button (no dropdown!).
      const clickedA: string[] = [];
      const domA = createFakeDomHarness();
      const rowContentA = domA.el({ tag: "div" });
      const wslRowA = domA.el({
        tag: "div",
        className: "border-t border-border/60",
        children: [rowContentA],
      });
      const triggerA = domA.el({
        tag: "button",
        attrs: { "aria-label": "WSL backend" },
        text: "Off",
        onClick: () => {
          domA.body.appendChild(
            domA.el({
              tag: "div",
              attrs: { role: "option" },
              text: "Ubuntu (default)",
              onClick: () => {
                clickedA.push("option:Ubuntu (default)");
                domA.body.appendChild(
                  domA.el({
                    tag: "button",
                    text: "Use only WSL",
                    onClick: () => {
                      clickedA.push("Use only WSL");
                      rowContentA.replaceChildren(
                        domA.el({ tag: "h3", text: "WSL backend" }),
                        domA.el({
                          tag: "span",
                          attrs: { role: "alert" },
                          className: "text-destructive",
                          text: "WSL backend couldn't start: distro failed",
                        }),
                        domA.el({
                          tag: "button",
                          text: "Switch to Windows",
                          onClick: () => {
                            clickedA.push("Switch to Windows");
                            triggerA.textContent = "Off";
                            rowContentA.replaceChildren(
                              domA.el({ tag: "h3", text: "WSL backend" }),
                              triggerA,
                            );
                          },
                        }),
                      );
                    },
                  }),
                );
              },
            }),
          );
        },
      });
      rowContentA.replaceChildren(domA.el({ tag: "h3", text: "WSL backend" }), triggerA);
      domA.body.appendChild(wslRowA);

      const driverA = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          } as T;
        }
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        if (expr.includes("inspectWslSettings")) {
          return {
            settled: true,
            available: true,
            selectedValue: "Off",
            statusText: "WSL backend",
            errorText: "",
          } as T;
        }
        return await domA.evaluate<T>(expr);
      });

      const resA = await runWindowsReleaseSmokeScenarios(driverA, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: true,
        backendPort: 45811,
        stepTimeoutMs: 250,
        cwd: String.raw`C:\ci-build`,
        env: {},
        fileExists: (candidate) => candidate === linuxBin,
        powerShell: emptyFirewallPs,
        wslRunner,
      });
      const scenarioA = resA.scenarios.find((s) => s.id === "wsl-live-restart");
      expect(scenarioA?.status).toBe("failed");
      expect(scenarioA?.error).toMatch(/WSL backend couldn't start/i);
      expect(clickedA).toEqual(["option:Ubuntu (default)", "Use only WSL", "Switch to Windows"]);

      // Case B: Clicking "Use only WSL" times out (switch never checked), AND toggleWslOff still runs and combines error if it also fails.
      const clickedB: string[] = [];
      const domB = createFakeDomHarness();
      const rowContentB = domB.el({ tag: "div" });
      const wslRowB = domB.el({
        tag: "div",
        className: "border-t border-border/60",
        children: [rowContentB],
      });
      const triggerB = domB.el({
        tag: "button",
        attrs: { "aria-label": "WSL backend" },
        text: "Off",
        onClick: () => {
          domB.body.appendChild(
            domB.el({
              tag: "div",
              attrs: { role: "option" },
              text: "Ubuntu (default)",
              onClick: () => {
                clickedB.push("option:Ubuntu (default)");
                domB.body.appendChild(
                  domB.el({
                    tag: "button",
                    text: "Use only WSL",
                    onClick: () => {
                      clickedB.push("Use only WSL");
                      triggerB.textContent = "Ubuntu";
                      // Switch stays unchecked -> confirmWslOnly times out.
                    },
                  }),
                );
              },
            }),
          );
          domB.body.appendChild(
            domB.el({
              tag: "div",
              attrs: { role: "option" },
              text: "Off",
              onClick: () => {
                domB.body.appendChild(
                  domB.el({
                    tag: "button",
                    text: "Switch to Windows",
                    onClick: () => {
                      clickedB.push("Switch to Windows");
                      rowContentB.replaceChildren(
                        domB.el({ tag: "h3", text: "WSL backend" }),
                        domB.el({
                          tag: "span",
                          attrs: { role: "alert" },
                          className: "text-destructive",
                          text: "Rollback disable failed",
                        }),
                      );
                    },
                  }),
                );
              },
            }),
          );
        },
      });
      rowContentB.replaceChildren(domB.el({ tag: "h3", text: "WSL backend" }), triggerB);
      domB.body.appendChild(wslRowB);

      const driverB = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          } as T;
        }
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        if (expr.includes("inspectWslSettings")) {
          return {
            settled: true,
            available: true,
            selectedValue: "Off",
            statusText: "WSL backend",
            errorText: "",
          } as T;
        }
        return await domB.evaluate<T>(expr);
      });

      const resB = await runWindowsReleaseSmokeScenarios(driverB, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: true,
        backendPort: 45812,
        stepTimeoutMs: 250,
        cwd: String.raw`C:\ci-build`,
        env: {},
        fileExists: (candidate) => candidate === linuxBin,
        powerShell: emptyFirewallPs,
        wslRunner,
      });
      const scenarioB = resB.scenarios.find((s) => s.id === "wsl-live-restart");
      expect(scenarioB?.status).toBe("failed");
      expect(scenarioB?.error).toMatch(/Timed out waiting for WSL-only backend/i);
      expect(scenarioB?.error).toMatch(/WSL toggle-off error:.*Rollback disable failed/i);
      expect(clickedB).toEqual(["option:Ubuntu (default)", "Use only WSL", "Switch to Windows"]);
    });

    it("[R8 Group 4 | claude #2, codex #4, codex #5] polls Tauri primary bootstrap httpBaseUrl + runningDistro inside stepTimeoutMs loop and rejects HTTP 302 redirects with redirect: error", async () => {
      const linuxBin = String.raw`C:\ci-build\target\x86_64-unknown-linux-gnu\release\bibcode`;
      const wslRunner = (args: ReadonlyArray<string>) => {
        if (args[0] === "-l") {
          return { status: 0, stdout: "  NAME STATE VERSION\n* Ubuntu Running 2\n", stderr: "" };
        }
        if (args.includes("wslpath")) {
          return {
            status: 0,
            stdout: "/mnt/c/ci-build/target/x86_64-unknown-linux-gnu/release/bibcode\n",
            stderr: "",
          };
        }
        if (args.includes("test")) return { status: 0, stdout: "", stderr: "" };
        if (args.includes("env")) {
          return {
            status: 0,
            stdout: "HOME=/home/test-user\nBIBCODE_HOME=/tmp/bibcode-smoke-wsl-r8\n",
            stderr: "",
          };
        }
        return { status: 1, stdout: "", stderr: "unexpected" };
      };
      const emptyFirewallPs = () => ({ status: 0, stdout: "[]", stderr: "" });

      const buildTauriDriver = (getBootstraps?: () => unknown) => {
        const clickedButtons: string[] = [];
        const dom = createFakeDomHarness();
        const rowContent = dom.el({ tag: "div" });
        const wslRow = dom.el({
          tag: "div",
          className: "border-t border-border/60",
          children: [rowContent],
        });
        const trigger = dom.el({
          tag: "button",
          attrs: { "aria-label": "WSL backend" },
          text: "Off",
          onClick: () => {
            dom.body.appendChild(
              dom.el({
                tag: "div",
                attrs: { role: "option" },
                text: "Ubuntu (default)",
                onClick: () => {
                  clickedButtons.push("option:Ubuntu (default)");
                  dom.body.appendChild(
                    dom.el({
                      tag: "button",
                      text: "Use only WSL",
                      onClick: () => {
                        clickedButtons.push("Use only WSL");
                        trigger.textContent = "Ubuntu";
                        rowContent.replaceChildren(
                          dom.el({ tag: "h3", text: "WSL backend" }),
                          trigger,
                          dom.el({
                            tag: "span",
                            attrs: {
                              role: "switch",
                              "aria-label": "Run WSL only",
                              "aria-checked": "true",
                              "data-checked": "",
                            },
                          }),
                        );
                      },
                    }),
                  );
                },
              }),
            );
            dom.body.appendChild(
              dom.el({
                tag: "div",
                attrs: { role: "option" },
                text: "Off",
                onClick: () => {
                  dom.body.appendChild(
                    dom.el({
                      tag: "button",
                      text: "Switch to Windows",
                      onClick: () => {
                        clickedButtons.push("Switch to Windows");
                        trigger.textContent = "Off";
                        rowContent.replaceChildren(
                          dom.el({ tag: "h3", text: "WSL backend" }),
                          trigger,
                        );
                      },
                    }),
                  );
                },
              }),
            );
          },
        });
        rowContent.replaceChildren(dom.el({ tag: "h3", text: "WSL backend" }), trigger);
        dom.body.appendChild(wslRow);

        const driver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
          if (expr.includes("openShareThisHost")) {
            return {
              settled: true,
              addressOptions: ["192.168.1.50"],
              exposureText: "Limited to this machine.",
            } as T;
          }
          if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
          if (expr.includes("submitManualSsh")) {
            return {
              errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
              dialogClosed: true,
            } as T;
          }
          if (expr.includes("inspectWslSettings")) {
            return {
              settled: true,
              available: true,
              selectedValue: "Off",
              statusText: "WSL backend",
              errorText: "",
            } as T;
          }
          if (getBootstraps && expr.includes("desktop_bridge_get_local_environment_bootstraps")) {
            const tauriWindow = {
              __TAURI_INTERNALS__: {
                invoke: async (cmd: string) =>
                  cmd === "desktop_bridge_get_local_environment_bootstraps"
                    ? getBootstraps()
                    : null,
              },
            };
            return (await NodeVM.runInNewContext(expr, {
              window: tauriWindow,
              Array,
              Object,
            })) as T;
          }
          return await dom.evaluate<T>(expr);
        });
        return { driver, clickedButtons };
      };

      // Case A (claude #2): invoke returns [] on call 1, null httpBaseUrl on call 2, and ready Ubuntu primary on call 3 -> polls and PASSES!
      let invokeCount = 0;
      const wslPortA = 45821;
      const uiA = buildTauriDriver(() => {
        invokeCount += 1;
        if (invokeCount === 1) return [];
        if (invokeCount === 2) {
          return [{ id: "primary", httpBaseUrl: null, runningDistro: null }];
        }
        return [
          {
            id: "primary",
            httpBaseUrl: `http://127.0.0.2:${String(wslPortA)}`,
            runningDistro: "Ubuntu",
          },
        ];
      });
      const fetchedInits: Array<{ url: string; redirect?: string }> = [];
      const fetchSpyA = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        fetchedInits.push({ url, ...(init?.redirect ? { redirect: init.redirect } : {}) });
        return new Response(
          JSON.stringify({ environmentId: "primary", platform: { os: "linux", arch: "x64" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });
      try {
        const resA = await runWindowsReleaseSmokeScenarios(uiA.driver, {
          executable: VALID_EXE,
          executableSha256: "a".repeat(64),
          allowElevatedFirewall: false,
          allowLiveWsl: true,
          backendPort: wslPortA,
          stepTimeoutMs: 1_500,
          cwd: String.raw`C:\ci-build`,
          env: {},
          fileExists: (candidate) => candidate === linuxBin,
          powerShell: emptyFirewallPs,
          wslRunner,
        });
        expect(resA.scenarios.find((s) => s.id === "wsl-live-restart")?.status).toBe("passed");
        expect(invokeCount).toBe(3);
        expect(fetchedInits).toEqual([
          {
            url: `http://127.0.0.2:${String(wslPortA)}/.well-known/bibcode/environment`,
            redirect: "error",
          },
        ]);
      } finally {
        fetchSpyA.mockRestore();
      }

      // Case B (codex #4): HTTP 302 redirect on isolated port fails immediately via redirect: "error" and never hits target server!
      let targetHits = 0;
      const targetServer = NodeHttp.createServer((_req, res) => {
        targetHits += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ environmentId: "wrong-target", platform: { os: "linux", arch: "x64" } }),
        );
      });
      await new Promise<void>((resolve, reject) => {
        targetServer.once("error", reject);
        targetServer.listen(0, "127.0.0.1", () => resolve());
      });
      const targetPort = (targetServer.address() as NodeNet.AddressInfo).port;

      const redirectServer = NodeHttp.createServer((_req, res) => {
        res.writeHead(302, {
          Location: `http://127.0.0.1:${String(targetPort)}/.well-known/bibcode/environment`,
        });
        res.end();
      });
      await new Promise<void>((resolve, reject) => {
        redirectServer.once("error", reject);
        redirectServer.listen(0, "127.0.0.1", () => resolve());
      });
      const redirectPort = (redirectServer.address() as NodeNet.AddressInfo).port;
      try {
        const uiB = buildTauriDriver();
        const resB = await runWindowsReleaseSmokeScenarios(uiB.driver, {
          executable: VALID_EXE,
          executableSha256: "a".repeat(64),
          allowElevatedFirewall: false,
          allowLiveWsl: true,
          backendPort: redirectPort,
          stepTimeoutMs: 400,
          cwd: String.raw`C:\ci-build`,
          env: {},
          fileExists: (candidate) => candidate === linuxBin,
          powerShell: emptyFirewallPs,
          wslRunner,
        });
        const scenarioB = resB.scenarios.find((s) => s.id === "wsl-live-restart");
        expect(scenarioB?.status).toBe("failed");
        expect(scenarioB?.error).toMatch(/redirect/i);
        expect(targetHits).toBe(0);
        expect(uiB.clickedButtons).toEqual([
          "option:Ubuntu (default)",
          "Use only WSL",
          "Switch to Windows",
        ]);
      } finally {
        await new Promise<void>((resolve) => redirectServer.close(() => resolve()));
        await new Promise<void>((resolve) => targetServer.close(() => resolve()));
      }

      // Case C (codex #5): primary bootstrap reports runningDistro: "Debian" when "Ubuntu" was selected -> FAILS!
      const wslPortC = 45822;
      const uiC = buildTauriDriver(() => [
        {
          id: "primary",
          httpBaseUrl: `http://127.0.0.2:${String(wslPortC)}`,
          runningDistro: "Debian",
        },
      ]);
      const fetchSpyC = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(
          new Response(
            JSON.stringify({ environmentId: "primary", platform: { os: "linux", arch: "x64" } }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      try {
        const resC = await runWindowsReleaseSmokeScenarios(uiC.driver, {
          executable: VALID_EXE,
          executableSha256: "a".repeat(64),
          allowElevatedFirewall: false,
          allowLiveWsl: true,
          backendPort: wslPortC,
          stepTimeoutMs: 300,
          cwd: String.raw`C:\ci-build`,
          env: {},
          fileExists: (candidate) => candidate === linuxBin,
          powerShell: emptyFirewallPs,
          wslRunner,
        });
        const scenarioC = resC.scenarios.find((s) => s.id === "wsl-live-restart");
        expect(scenarioC?.status).toBe("failed");
        expect(scenarioC?.error).toContain("Debian");
        expect(scenarioC?.error).toContain("Ubuntu");
        expect(fetchSpyC).not.toHaveBeenCalled();
        expect(uiC.clickedButtons).toEqual([
          "option:Ubuntu (default)",
          "Use only WSL",
          "Switch to Windows",
        ]);
      } finally {
        fetchSpyC.mockRestore();
      }
    });

    it("[R8 Group 5 | codex #6] rejects blank, null, non-array, and [null] Event 1000 stdout with WindowsReleaseSmokeError", async () => {
      const emptyOk = await queryWindowsEvent1000Crashes({
        executable: VALID_EXE,
        startedAtMs: 1_000,
        exitedAtMs: 2_000,
        graceMs: 0,
        powerShell: () => ({ status: 0, stdout: "[]", stderr: "" }),
      });
      expect(emptyOk).toEqual([]);

      for (const badStdout of ["", "   \r\n", "null", "{}", "[null]"] as const) {
        await expect(
          queryWindowsEvent1000Crashes({
            executable: VALID_EXE,
            startedAtMs: 1_000,
            exitedAtMs: 2_000,
            graceMs: 0,
            powerShell: () => ({ status: 0, stdout: badStdout, stderr: "" }),
          }),
        ).rejects.toThrow(WindowsReleaseSmokeError);
      }
    });

    it("[R8 Group 6 | codex #7] verifies WSL confirmation dialog closes on dismissal and fails wsl-live-restart when dismissal fails", async () => {
      const linuxBin = String.raw`C:\ci-build\target\x86_64-unknown-linux-gnu\release\bibcode`;
      const wslRunner = (args: ReadonlyArray<string>) => {
        if (args[0] === "-l") {
          return { status: 0, stdout: "  NAME STATE VERSION\n* Ubuntu Running 2\n", stderr: "" };
        }
        if (args.includes("wslpath")) {
          return {
            status: 0,
            stdout: "/mnt/c/ci-build/target/x86_64-unknown-linux-gnu/release/bibcode\n",
            stderr: "",
          };
        }
        if (args.includes("test")) return { status: 0, stdout: "", stderr: "" };
        if (args.includes("env")) {
          return {
            status: 0,
            stdout: "HOME=/home/test-user\nBIBCODE_HOME=/tmp/bibcode-smoke-wsl-r8\n",
            stderr: "",
          };
        }
        return { status: 1, stdout: "", stderr: "unexpected" };
      };

      const clickedButtons: string[] = [];
      const dom = createFakeDomHarness();
      const rowContent = dom.el({ tag: "div" });
      const wslRow = dom.el({
        tag: "div",
        className: "border-t border-border/60",
        children: [rowContent],
      });
      const trigger = dom.el({
        tag: "button",
        attrs: { "aria-label": "WSL backend" },
        text: "Off",
        onClick: () => {
          dom.body.appendChild(
            dom.el({
              tag: "div",
              attrs: { role: "option" },
              text: "Ubuntu (default)",
              onClick: () => {
                clickedButtons.push("option:Ubuntu (default)");
                dom.body.appendChild(
                  dom.el({
                    tag: "div",
                    children: [
                      dom.el({
                        tag: "button",
                        text: "Cancel",
                        onClick: () => {
                          // Broken Cancel button: dialog stays open ("Use only WSL" remains in DOM)!
                          clickedButtons.push("Cancel");
                        },
                      }),
                      dom.el({
                        tag: "button",
                        text: "Use only WSL",
                        onClick: () => {
                          clickedButtons.push("Use only WSL");
                        },
                      }),
                    ],
                  }),
                );
              },
            }),
          );
        },
      });
      rowContent.replaceChildren(dom.el({ tag: "h3", text: "WSL backend" }), trigger);
      dom.body.appendChild(wslRow);

      const driver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          } as T;
        }
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        if (expr.includes("inspectWslSettings")) {
          return {
            settled: true,
            available: true,
            selectedValue: "Off",
            statusText: "WSL backend",
            errorText: "",
          } as T;
        }
        return await dom.evaluate<T>(expr);
      });

      let queryIdx = 0;
      const res = await runWindowsReleaseSmokeScenarios(driver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: true,
        backendPort: 45831,
        stepTimeoutMs: 250,
        cwd: String.raw`C:\ci-build`,
        env: {},
        fileExists: (candidate) => candidate === linuxBin,
        wslRunner,
        powerShell: () => {
          queryIdx += 1;
          if (queryIdx === 1) return { status: 0, stdout: "[]", stderr: "" };
          return {
            status: 0,
            stdout: JSON.stringify([
              {
                name: "{late-rule-stuck-dialog}",
                displayName: "BiBCode Remote Access",
                direction: "Inbound",
                action: "Allow",
                enabled: "True",
                profile: "Domain, Private",
                protocol: "TCP",
                program: String.raw`C:\Program Files\BiBCode\bibcode-desktop.exe`,
              },
            ]),
            stderr: "",
          };
        },
      });

      const scenario = res.scenarios.find((s) => s.id === "wsl-live-restart");
      expect(res.hasFailures).toBe(true);
      expect(scenario?.status).toBe("failed");
      expect(scenario?.error).toContain("{late-rule-stuck-dialog}");
      expect(scenario?.error).toMatch(/dismiss|remained open|Use only WSL/i);
      expect(clickedButtons).toContain("Cancel");
      expect(clickedButtons).not.toContain("Use only WSL");
    });
  });

  describe("R9 cross-vendor micro-fix regression tests (codex #2, #3, #5, #8)", () => {
    it("[R9 | codex #2] polls for enabled WSL selector inside toggleWslOff when trigger starts disabled and enables 35 ms later", async () => {
      const linuxBin = String.raw`C:\ci-build\target\x86_64-unknown-linux-gnu\release\bibcode`;
      const wslRunner = (args: ReadonlyArray<string>) => {
        if (args[0] === "-l") {
          return { status: 0, stdout: "  NAME STATE VERSION\n* Ubuntu Running 2\n", stderr: "" };
        }
        if (args.includes("wslpath")) {
          return {
            status: 0,
            stdout: "/mnt/c/ci-build/target/x86_64-unknown-linux-gnu/release/bibcode\n",
            stderr: "",
          };
        }
        if (args.includes("test")) return { status: 0, stdout: "", stderr: "" };
        if (args.includes("env")) {
          return {
            status: 0,
            stdout: "HOME=/home/test-user\nBIBCODE_HOME=/tmp/bibcode-smoke-wsl-r9\n",
            stderr: "",
          };
        }
        return { status: 1, stdout: "", stderr: "unexpected" };
      };
      const emptyFirewallPs = () => ({ status: 0, stdout: "[]", stderr: "" });

      const clicked: string[] = [];
      let clickedWhileDisabled = false;
      const dom = createFakeDomHarness();
      const rowContent = dom.el({ tag: "div" });
      const wslRow = dom.el({
        tag: "div",
        className: "border-t border-border/60",
        children: [rowContent],
      });
      const trigger = dom.el({
        tag: "button",
        attrs: { "aria-label": "WSL backend" },
        text: "Off",
        onClick: (self) => {
          if (self.disabled) {
            clickedWhileDisabled = true;
            return;
          }
          if ((self.textContent || "").trim() === "Off") {
            const optUbuntu = dom.el({
              tag: "div",
              attrs: { role: "option" },
              text: "Ubuntu (default)",
              onClick: () => {
                clicked.push("option:Ubuntu (default)");
                bodyClearOptions();
                dom.body.appendChild(
                  dom.el({
                    tag: "button",
                    text: "Use only WSL",
                    onClick: () => {
                      clicked.push("Use only WSL");
                      trigger.textContent = "Ubuntu";
                      trigger.disabled = true;
                      rowContent.replaceChildren(
                        dom.el({ tag: "h3", text: "WSL backend" }),
                        trigger,
                        dom.el({
                          tag: "span",
                          attrs: {
                            role: "switch",
                            "aria-label": "Run WSL only",
                            "aria-checked": "true",
                            "data-checked": "",
                          },
                        }),
                      );
                    },
                  }),
                );
              },
            });
            dom.body.appendChild(optUbuntu);
            return;
          }

          clicked.push("trigger:toggleOff");
          const optOff = dom.el({
            tag: "div",
            attrs: { role: "option" },
            text: "Off",
            onClick: () => {
              clicked.push("option:Off");
              bodyClearOptions();
              dom.body.appendChild(
                dom.el({
                  tag: "button",
                  text: "Switch to Windows",
                  onClick: () => {
                    clicked.push("Switch to Windows");
                    trigger.textContent = "Off";
                    rowContent.replaceChildren(dom.el({ tag: "h3", text: "WSL backend" }), trigger);
                  },
                }),
              );
            },
          });
          dom.body.appendChild(optOff);
        },
      });
      const bodyClearOptions = () => {
        dom.body.replaceChildren(wslRow);
      };
      rowContent.replaceChildren(dom.el({ tag: "h3", text: "WSL backend" }), trigger);
      dom.body.appendChild(wslRow);

      let enableTimer: ReturnType<typeof setTimeout> | undefined;
      const driver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          } as T;
        }
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        if (expr.includes("inspectWslSettings")) {
          return {
            settled: true,
            available: true,
            selectedValue: "Off",
            statusText: "WSL backend",
            errorText: "",
          } as T;
        }
        if (expr.includes("toggleWslOff")) {
          expect(trigger.disabled).toBe(true);
          enableTimer = setTimeout(() => {
            trigger.disabled = false;
          }, 35);
        }
        return await dom.evaluate<T>(expr);
      });

      try {
        const res = await runWindowsReleaseSmokeScenarios(driver, {
          executable: VALID_EXE,
          executableSha256: "a".repeat(64),
          allowElevatedFirewall: false,
          allowLiveWsl: true,
          backendPort: 45841,
          stepTimeoutMs: 400,
          cwd: String.raw`C:\ci-build`,
          env: {},
          fileExists: (candidate) => candidate === linuxBin,
          powerShell: emptyFirewallPs,
          wslRunner,
          verifyWslPrimaryBackendReady: async () => undefined,
        });
        const scenario = res.scenarios.find((s) => s.id === "wsl-live-restart");
        expect(scenario?.status).toBe("passed");
        expect(clickedWhileDisabled).toBe(false);
        expect(clicked).toEqual([
          "option:Ubuntu (default)",
          "Use only WSL",
          "trigger:toggleOff",
          "option:Off",
          "Switch to Windows",
        ]);
      } finally {
        if (enableTimer !== undefined) clearTimeout(enableTimer);
      }
    });

    it("[R9 | codex #3] throws WindowsReleaseSmokeError when Event 1000 records have missing or invalid timeCreatedIso", async () => {
      for (const badRecord of [
        {
          timeCreatedIso: "invalid",
          providerName: "Application Error",
          exceptionCode: "0xc0000005",
          faultingProcessId: "0x1111",
          faultingApplicationPath: VALID_EXE,
          message: "Bad timestamp",
        },
        {},
        { timeCreatedIso: 12345 },
      ] as const) {
        await expect(
          queryWindowsEvent1000Crashes({
            executable: VALID_EXE,
            startedAtMs: 1_000,
            exitedAtMs: 2_000,
            graceMs: 0,
            powerShell: () => ({
              status: 0,
              stdout: JSON.stringify([badRecord]),
              stderr: "",
            }),
          }),
        ).rejects.toThrow(WindowsReleaseSmokeError);
      }
    });

    it("[R9 | codex #5] bounds bootstrap lookup by remaining step deadline and starts fetch timeout only after resolveBootstrap resolves", async () => {
      const linuxBin = String.raw`C:\ci-build\target\x86_64-unknown-linux-gnu\release\bibcode`;
      const wslRunner = (args: ReadonlyArray<string>) => {
        if (args[0] === "-l") {
          return { status: 0, stdout: "  NAME STATE VERSION\n* Ubuntu Running 2\n", stderr: "" };
        }
        if (args.includes("wslpath")) {
          return {
            status: 0,
            stdout: "/mnt/c/ci-build/target/x86_64-unknown-linux-gnu/release/bibcode\n",
            stderr: "",
          };
        }
        if (args.includes("test")) return { status: 0, stdout: "", stderr: "" };
        if (args.includes("env")) {
          return {
            status: 0,
            stdout: "HOME=/home/test-user\nBIBCODE_HOME=/tmp/bibcode-smoke-wsl-r9\n",
            stderr: "",
          };
        }
        return { status: 1, stdout: "", stderr: "unexpected" };
      };
      const emptyFirewallPs = () => ({ status: 0, stdout: "[]", stderr: "" });

      const buildUi = (
        onBootstrapQuery: () => Promise<ReadonlyArray<Record<string, unknown>>>,
        onToggleOff?: () => void,
      ) => {
        const dom = createFakeDomHarness();
        const rowContent = dom.el({ tag: "div" });
        const wslRow = dom.el({
          tag: "div",
          className: "border-t border-border/60",
          children: [rowContent],
        });
        const trigger = dom.el({
          tag: "button",
          attrs: { "aria-label": "WSL backend" },
          text: "Off",
          onClick: () => {
            dom.body.appendChild(
              dom.el({
                tag: "div",
                attrs: { role: "option" },
                text: "Ubuntu (default)",
                onClick: () => {
                  dom.body.appendChild(
                    dom.el({
                      tag: "button",
                      text: "Use only WSL",
                      onClick: () => {
                        trigger.textContent = "Ubuntu";
                        rowContent.replaceChildren(
                          dom.el({ tag: "h3", text: "WSL backend" }),
                          trigger,
                          dom.el({
                            tag: "span",
                            attrs: {
                              role: "switch",
                              "aria-label": "Run WSL only",
                              "aria-checked": "true",
                              "data-checked": "",
                            },
                          }),
                        );
                      },
                    }),
                  );
                },
              }),
            );
            dom.body.appendChild(
              dom.el({
                tag: "div",
                attrs: { role: "option" },
                text: "Off",
                onClick: () => {
                  dom.body.appendChild(
                    dom.el({
                      tag: "button",
                      text: "Switch to Windows",
                      onClick: () => {
                        trigger.textContent = "Off";
                        rowContent.replaceChildren(
                          dom.el({ tag: "h3", text: "WSL backend" }),
                          trigger,
                        );
                      },
                    }),
                  );
                },
              }),
            );
          },
        });
        rowContent.replaceChildren(dom.el({ tag: "h3", text: "WSL backend" }), trigger);
        dom.body.appendChild(wslRow);

        return makeDomBackedDriver(async <T = unknown>(expr: string) => {
          if (expr.includes("openShareThisHost")) {
            return {
              settled: true,
              addressOptions: ["192.168.1.50"],
              exposureText: "Limited to this machine.",
            } as T;
          }
          if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
          if (expr.includes("submitManualSsh")) {
            return {
              errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
              dialogClosed: true,
            } as T;
          }
          if (expr.includes("inspectWslSettings")) {
            return {
              settled: true,
              available: true,
              selectedValue: "Off",
              statusText: "WSL backend",
              errorText: "",
            } as T;
          }
          if (expr.includes("desktop_bridge_get_local_environment_bootstraps")) {
            const tauriWindow = {
              __TAURI_INTERNALS__: {
                invoke: async (cmd: string) =>
                  cmd === "desktop_bridge_get_local_environment_bootstraps"
                    ? await onBootstrapQuery()
                    : null,
              },
            };
            return (await NodeVM.runInNewContext(expr, {
              window: tauriWindow,
              Array,
              Object,
            })) as T;
          }
          if (expr.includes("toggleWslOff")) {
            onToggleOff?.();
          }
          return await dom.evaluate<T>(expr);
        });
      };

      // Part A: resolveBootstrap takes 2_100 ms (> 2_000 ms HTTP fetch timeout) within stepTimeoutMs: 3_000 ->
      // fetch still receives a non-aborted signal and readiness passes cleanly.
      const wslPortA = 45851;
      let sawAbortedSignal = false;
      let fetchCallsA = 0;
      const driverA = buildUi(async () => {
        await new Promise((resolve) => setTimeout(resolve, 2_100));
        return [
          {
            id: "primary",
            httpBaseUrl: `http://127.0.0.2:${String(wslPortA)}`,
            runningDistro: "Ubuntu",
          },
        ];
      });
      const fetchSpyA = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
        fetchCallsA += 1;
        if (init?.signal?.aborted) {
          sawAbortedSignal = true;
          throw init.signal.reason ?? new Error("aborted before fetch");
        }
        return new Response(
          JSON.stringify({ environmentId: "primary", platform: { os: "linux", arch: "x64" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });
      try {
        const resA = await runWindowsReleaseSmokeScenarios(driverA, {
          executable: VALID_EXE,
          executableSha256: "a".repeat(64),
          allowElevatedFirewall: false,
          allowLiveWsl: true,
          backendPort: wslPortA,
          stepTimeoutMs: 3_000,
          cwd: String.raw`C:\ci-build`,
          env: {},
          fileExists: (candidate) => candidate === linuxBin,
          powerShell: emptyFirewallPs,
          wslRunner,
        });
        expect(resA.scenarios.find((s) => s.id === "wsl-live-restart")?.status).toBe("passed");
        expect(sawAbortedSignal).toBe(false);
        expect(fetchCallsA).toBe(1);
      } finally {
        fetchSpyA.mockRestore();
      }

      // Part B: resolveBootstrap exceeds stepTimeoutMs (900 ms invoke vs 250 ms stepTimeoutMs) ->
      // bounded by step deadline without waiting for the slow bootstrap or calling fetch.
      const wslPortB = 45852;
      let bootstrapStartedAt = 0;
      let toggleOffStartedAt = 0;
      let toggleOffCalls = 0;
      let pendingBootstrapTimer: ReturnType<typeof setTimeout> | undefined;
      const driverB = buildUi(
        async () => {
          bootstrapStartedAt = Date.now();
          return await new Promise((resolve) => {
            pendingBootstrapTimer = setTimeout(() => {
              resolve([
                {
                  id: "primary",
                  httpBaseUrl: `http://127.0.0.2:${String(wslPortB)}`,
                  runningDistro: "Ubuntu",
                },
              ]);
            }, 900);
          });
        },
        () => {
          toggleOffCalls += 1;
          toggleOffStartedAt = Date.now();
        },
      );
      const fetchSpyB = vi.spyOn(globalThis, "fetch");
      try {
        const resB = await runWindowsReleaseSmokeScenarios(driverB, {
          executable: VALID_EXE,
          executableSha256: "a".repeat(64),
          allowElevatedFirewall: false,
          allowLiveWsl: true,
          backendPort: wslPortB,
          stepTimeoutMs: 250,
          cwd: String.raw`C:\ci-build`,
          env: {},
          fileExists: (candidate) => candidate === linuxBin,
          powerShell: emptyFirewallPs,
          wslRunner,
        });
        const scenarioB = resB.scenarios.find((s) => s.id === "wsl-live-restart");
        expect(scenarioB?.status).toBe("failed");
        expect(scenarioB?.error).toMatch(/did not become ready/i);
        expect(fetchSpyB).not.toHaveBeenCalled();
        expect(toggleOffCalls).toBe(1);
        expect(toggleOffStartedAt).toBeGreaterThanOrEqual(bootstrapStartedAt);
        expect(toggleOffStartedAt - bootstrapStartedAt).toBeLessThan(600);
      } finally {
        if (pendingBootstrapTimer !== undefined) clearTimeout(pendingBootstrapTimer);
        fetchSpyB.mockRestore();
      }
    });

    it("[R9 | codex #8] stops after Share-this-host when a closed BoundedCdpDriver reports CDP connection is closed while desktop stays alive", async () => {
      const sentExpressions: string[] = [];
      class ClosedCheckFakeWs extends EventTarget {
        static readonly OPEN = 1;
        static readonly CLOSED = 3;
        readyState = 0;
        constructor(_url: string) {
          super();
          queueMicrotask(() => {
            this.readyState = ClosedCheckFakeWs.OPEN;
            this.dispatchEvent(new Event("open"));
          });
        }
        send(data: string): void {
          const parsed = JSON.parse(data) as {
            id: number;
            method: string;
            params?: { expression?: string };
          };
          if (parsed.method === "Runtime.evaluate") {
            sentExpressions.push(parsed.params?.expression ?? "");
          }
          queueMicrotask(() => {
            this.dispatchEvent(
              new MessageEvent("message", {
                data: JSON.stringify({
                  id: parsed.id,
                  result: parsed.method === "Runtime.evaluate" ? { result: { value: {} } } : {},
                }),
              }),
            );
          });
        }
        close(): void {
          this.readyState = ClosedCheckFakeWs.CLOSED;
          this.dispatchEvent(new Event("close"));
        }
      }

      const closedDriver = await connectBoundedCdpPage(
        "ws://127.0.0.1:9333/devtools/page/r9-closed",
        {
          stepTimeoutMs: 500,
          overallTimeoutMs: 5_000,
          WebSocketImpl: ClosedCheckFakeWs as unknown as typeof WebSocket,
        },
      );
      closedDriver.close();

      const result = await runWindowsReleaseSmokeScenarios(closedDriver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: false,
        isProcessExited: () => false,
      });

      expect(result.hasFailures).toBe(true);
      expect(result.scenarios).toHaveLength(1);
      expect(result.scenarios[0]?.id).toBe("share-this-host");
      expect(result.scenarios[0]?.status).toBe("failed");
      expect(result.scenarios[0]?.error).toMatch(/CDP connection is closed/i);
      expect(sentExpressions).toEqual([]);
    });
  });

  describe("R10 cross-vendor micro-fix regression tests (claude #1, codex #1, #2, #3)", () => {
    const linuxBin = String.raw`C:\ci-build\target\x86_64-unknown-linux-gnu\release\bibcode`;
    const makeWslRunner = () => (args: ReadonlyArray<string>) => {
      if (args[0] === "-l") {
        return { status: 0, stdout: "  NAME STATE VERSION\n* Ubuntu Running 2\n", stderr: "" };
      }
      if (args.includes("wslpath")) {
        return {
          status: 0,
          stdout: "/mnt/c/ci-build/target/x86_64-unknown-linux-gnu/release/bibcode\n",
          stderr: "",
        };
      }
      if (args.includes("test")) return { status: 0, stdout: "", stderr: "" };
      if (args.includes("env")) {
        return {
          status: 0,
          stdout: "HOME=/home/test-user\nBIBCODE_HOME=/tmp/bibcode-smoke-wsl-r10\n",
          stderr: "",
        };
      }
      return { status: 1, stdout: "", stderr: "unexpected" };
    };
    const emptyFirewallPs = () => ({ status: 0, stdout: "[]", stderr: "" });

    it("[R10 | claude #1 + codex #1] timed-out resolveBootstrap CDP evaluation does not close the shared CDP socket during toggleWslOff and in-page bootstrap invoke is bounded by timeout", async () => {
      // Part A (claude #1): Real connectBoundedCdpPage + fake WebSocket where smokePrecheck:resolveWslPrimaryBaseUrl
      // never answers, and smokeStep:toggleWslOff takes 2_200 ms (past old stepTimeoutMs + 2_000 watchdog).
      let socketCloseCalls = 0;
      let resolveBootstrapDispatched = 0;
      let toggleOffCalls = 0;
      let toggleOffStartedAt = 0;
      let toggleOffCompletedAt = 0;
      const pendingTimers = new Set<ReturnType<typeof setTimeout>>();

      class R10BootstrapHangWs extends EventTarget {
        static readonly OPEN = 1;
        static readonly CLOSED = 3;
        readyState = 0;
        constructor(_url: string) {
          super();
          queueMicrotask(() => {
            this.readyState = R10BootstrapHangWs.OPEN;
            this.dispatchEvent(new Event("open"));
          });
        }
        send(data: string): void {
          const parsed = JSON.parse(data) as {
            id: number;
            method: string;
            params?: { expression?: string };
          };
          if (parsed.method !== "Runtime.evaluate") {
            queueMicrotask(() => {
              this.dispatchEvent(
                new MessageEvent("message", {
                  data: JSON.stringify({ id: parsed.id, result: {} }),
                }),
              );
            });
            return;
          }
          const expr = parsed.params?.expression ?? "";
          if (expr.includes("smokePrecheck:resolveWslPrimaryBaseUrl")) {
            resolveBootstrapDispatched += 1;
            // Leave unanswered forever to simulate a stalled CDP/IPC bootstrap evaluation.
            return;
          }
          if (expr.includes("smokeStep:toggleWslOff")) {
            toggleOffCalls += 1;
            toggleOffStartedAt = Date.now();
            const timer = setTimeout(() => {
              pendingTimers.delete(timer);
              if (this.readyState !== R10BootstrapHangWs.OPEN) return;
              toggleOffCompletedAt = Date.now();
              this.dispatchEvent(
                new MessageEvent("message", {
                  data: JSON.stringify({
                    id: parsed.id,
                    result: { result: { value: { enabled: false } } },
                  }),
                }),
              );
            }, 2_200);
            pendingTimers.add(timer);
            return;
          }
          let value: unknown = {};
          if (expr.includes("openShareThisHost")) {
            value = {
              settled: true,
              addressOptions: ["192.168.1.50"],
              exposureText: "Limited to this machine.",
            };
          } else if (expr.includes("discoverSshHosts")) {
            value = { settled: true, hostCount: 0 };
          } else if (expr.includes("submitManualSsh")) {
            value = {
              errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
              dialogClosed: true,
            };
          } else if (expr.includes("inspectWslSettings")) {
            value = {
              settled: true,
              available: true,
              selectedValue: "Off",
              statusText: "WSL backend",
              errorText: "",
            };
          } else if (expr.includes("selectWslDistro")) {
            value = { selected: true };
          } else if (expr.includes("toggleWslOn")) {
            value = { enabled: true, wslOnly: true, distro: "Ubuntu" };
          }
          queueMicrotask(() => {
            if (this.readyState !== R10BootstrapHangWs.OPEN) return;
            this.dispatchEvent(
              new MessageEvent("message", {
                data: JSON.stringify({
                  id: parsed.id,
                  result: { result: { value } },
                }),
              }),
            );
          });
        }
        close(): void {
          socketCloseCalls += 1;
          this.readyState = R10BootstrapHangWs.CLOSED;
          for (const timer of pendingTimers) clearTimeout(timer);
          pendingTimers.clear();
          this.dispatchEvent(new Event("close"));
        }
      }

      const unhandledRejections: unknown[] = [];
      const onUnhandledRejection = (reason: unknown) => {
        unhandledRejections.push(reason);
      };
      process.on("unhandledRejection", onUnhandledRejection);

      const driverA = await connectBoundedCdpPage("ws://127.0.0.1:9333/devtools/page/r10-claude1", {
        stepTimeoutMs: 2_400,
        overallTimeoutMs: 10_000,
        WebSocketImpl: R10BootstrapHangWs as unknown as typeof WebSocket,
      });
      try {
        const resA = await runWindowsReleaseSmokeScenarios(driverA, {
          executable: VALID_EXE,
          executableSha256: "a".repeat(64),
          allowElevatedFirewall: false,
          allowLiveWsl: true,
          backendPort: 45861,
          stepTimeoutMs: 2_400,
          cwd: String.raw`C:\ci-build`,
          env: {},
          fileExists: (candidate) => candidate === linuxBin,
          powerShell: emptyFirewallPs,
          wslRunner: makeWslRunner(),
        });

        const scenarioA = resA.scenarios.find((s) => s.id === "wsl-live-restart");
        expect(resolveBootstrapDispatched).toBe(1);
        expect(socketCloseCalls).toBe(0);
        expect(toggleOffCalls).toBe(1);
        expect(toggleOffCompletedAt).toBeGreaterThan(toggleOffStartedAt);
        expect(scenarioA?.status).toBe("failed");
        expect(scenarioA?.error ?? "").not.toMatch(/WSL toggle-off error/i);
      } finally {
        for (const timer of pendingTimers) clearTimeout(timer);
        pendingTimers.clear();
        driverA.close();
        await new Promise((resolve) => setTimeout(resolve, 25));
        process.off("unhandledRejection", onUnhandledRejection);
      }
      expect(unhandledRejections).toEqual([]);

      // Part B (codex #1): In-page desktop_bridge_get_local_environment_bootstraps invoke hangs forever while
      // setTimeout exists in the page -> in-page timeout returns { hasTauri: true, timedOut: true } cleanly.
      const domB = createFakeDomHarness();
      const rowContentB = domB.el({ tag: "div" });
      const wslRowB = domB.el({
        tag: "div",
        className: "border-t border-border/60",
        children: [rowContentB],
      });
      const triggerB = domB.el({
        tag: "button",
        attrs: { "aria-label": "WSL backend" },
        text: "Off",
        onClick: () => {
          domB.body.appendChild(
            domB.el({
              tag: "div",
              attrs: { role: "option" },
              text: "Ubuntu (default)",
              onClick: () => {
                domB.body.appendChild(
                  domB.el({
                    tag: "button",
                    text: "Use only WSL",
                    onClick: () => {
                      triggerB.textContent = "Ubuntu";
                      rowContentB.replaceChildren(
                        domB.el({ tag: "h3", text: "WSL backend" }),
                        triggerB,
                        domB.el({
                          tag: "span",
                          attrs: {
                            role: "switch",
                            "aria-label": "Run WSL only",
                            "aria-checked": "true",
                            "data-checked": "",
                          },
                        }),
                      );
                    },
                  }),
                );
              },
            }),
          );
          domB.body.appendChild(
            domB.el({
              tag: "div",
              attrs: { role: "option" },
              text: "Off",
              onClick: () => {
                domB.body.appendChild(
                  domB.el({
                    tag: "button",
                    text: "Switch to Windows",
                    onClick: () => {
                      triggerB.textContent = "Off";
                      rowContentB.replaceChildren(
                        domB.el({ tag: "h3", text: "WSL backend" }),
                        triggerB,
                      );
                    },
                  }),
                );
              },
            }),
          );
        },
      });
      rowContentB.replaceChildren(domB.el({ tag: "h3", text: "WSL backend" }), triggerB);
      domB.body.appendChild(wslRowB);

      let resolveHungInvoke: ((value: unknown) => void) | undefined;
      let toggleOffCallsB = 0;
      const driverB = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        if (expr.includes("openShareThisHost")) {
          return {
            settled: true,
            addressOptions: ["192.168.1.50"],
            exposureText: "Limited to this machine.",
          } as T;
        }
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
        if (expr.includes("submitManualSsh")) {
          return {
            errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
            dialogClosed: true,
          } as T;
        }
        if (expr.includes("inspectWslSettings")) {
          return {
            settled: true,
            available: true,
            selectedValue: "Off",
            statusText: "WSL backend",
            errorText: "",
          } as T;
        }
        if (expr.includes("desktop_bridge_get_local_environment_bootstraps")) {
          const tauriWindow = {
            __TAURI_INTERNALS__: {
              invoke: () =>
                new Promise((resolve) => {
                  resolveHungInvoke = resolve;
                }),
            },
          };
          return (await NodeVM.runInNewContext(expr, {
            window: tauriWindow,
            Array,
            Object,
            setTimeout,
            clearTimeout,
          })) as T;
        }
        if (expr.includes("toggleWslOff")) {
          toggleOffCallsB += 1;
        }
        return await domB.evaluate<T>(expr);
      });

      let hangGuardTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const outcomeB = await Promise.race([
          runWindowsReleaseSmokeScenarios(driverB, {
            executable: VALID_EXE,
            executableSha256: "a".repeat(64),
            allowElevatedFirewall: false,
            allowLiveWsl: true,
            backendPort: 45862,
            stepTimeoutMs: 120,
            cwd: String.raw`C:\ci-build`,
            env: {},
            fileExists: (candidate) => candidate === linuxBin,
            powerShell: emptyFirewallPs,
            wslRunner: makeWslRunner(),
            verifyWslPrimaryBackendReady: async () => undefined,
          }).then((res) => ({ timedOutInTest: false as const, res })),
          new Promise<{ readonly timedOutInTest: true }>((resolve) => {
            hangGuardTimer = setTimeout(() => resolve({ timedOutInTest: true }), 700);
          }),
        ]);
        expect(outcomeB.timedOutInTest).toBe(false);
        if (!outcomeB.timedOutInTest) {
          const scenarioB = outcomeB.res.scenarios.find((s) => s.id === "wsl-live-restart");
          expect(scenarioB?.status).toBe("failed");
          expect(scenarioB?.error).toBe("Desktop local environment bootstrap lookup timed out.");
          expect(toggleOffCallsB).toBe(1);
        }
      } finally {
        if (hangGuardTimer !== undefined) clearTimeout(hangGuardTimer);
        resolveHungInvoke?.([]);
      }
    }, 15_000);

    it("[R10 | codex #2] skips fetch and rejects when resolveBootstrap overruns step deadline, and rejects overdue descriptors after deadline", async () => {
      const buildDriverForDeadlineTest = (
        onBootstrapQuery: () => ReadonlyArray<Record<string, unknown>>,
        onToggleOff: () => void,
      ) => {
        const dom = createFakeDomHarness();
        const rowContent = dom.el({ tag: "div" });
        const wslRow = dom.el({
          tag: "div",
          className: "border-t border-border/60",
          children: [rowContent],
        });
        const trigger = dom.el({
          tag: "button",
          attrs: { "aria-label": "WSL backend" },
          text: "Off",
          onClick: () => {
            dom.body.appendChild(
              dom.el({
                tag: "div",
                attrs: { role: "option" },
                text: "Ubuntu (default)",
                onClick: () => {
                  dom.body.appendChild(
                    dom.el({
                      tag: "button",
                      text: "Use only WSL",
                      onClick: () => {
                        trigger.textContent = "Ubuntu";
                        rowContent.replaceChildren(
                          dom.el({ tag: "h3", text: "WSL backend" }),
                          trigger,
                          dom.el({
                            tag: "span",
                            attrs: {
                              role: "switch",
                              "aria-label": "Run WSL only",
                              "aria-checked": "true",
                              "data-checked": "",
                            },
                          }),
                        );
                      },
                    }),
                  );
                },
              }),
            );
            dom.body.appendChild(
              dom.el({
                tag: "div",
                attrs: { role: "option" },
                text: "Off",
                onClick: () => {
                  dom.body.appendChild(
                    dom.el({
                      tag: "button",
                      text: "Switch to Windows",
                      onClick: () => {
                        trigger.textContent = "Off";
                        rowContent.replaceChildren(
                          dom.el({ tag: "h3", text: "WSL backend" }),
                          trigger,
                        );
                      },
                    }),
                  );
                },
              }),
            );
          },
        });
        rowContent.replaceChildren(dom.el({ tag: "h3", text: "WSL backend" }), trigger);
        dom.body.appendChild(wslRow);

        return makeDomBackedDriver(async <T = unknown>(expr: string) => {
          if (expr.includes("openShareThisHost")) {
            return {
              settled: true,
              addressOptions: ["192.168.1.50"],
              exposureText: "Limited to this machine.",
            } as T;
          }
          if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
          if (expr.includes("submitManualSsh")) {
            return {
              errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
              dialogClosed: true,
            } as T;
          }
          if (expr.includes("inspectWslSettings")) {
            return {
              settled: true,
              available: true,
              selectedValue: "Off",
              statusText: "WSL backend",
              errorText: "",
            } as T;
          }
          if (expr.includes("desktop_bridge_get_local_environment_bootstraps")) {
            const tauriWindow = {
              __TAURI_INTERNALS__: {
                invoke: async (cmd: string) =>
                  cmd === "desktop_bridge_get_local_environment_bootstraps"
                    ? onBootstrapQuery()
                    : null,
              },
            };
            return (await NodeVM.runInNewContext(expr, {
              window: tauriWindow,
              Array,
              Object,
            })) as T;
          }
          if (expr.includes("toggleWslOff")) {
            onToggleOff();
          }
          return await dom.evaluate<T>(expr);
        });
      };

      // Part A: resolveBootstrap synchronously stalls past 50 ms step deadline -> fetchCalls === 0 and scenario fails.
      const wslPortA = 45863;
      let fetchCallsA = 0;
      let toggleOffCallsA = 0;
      const driverA = buildDriverForDeadlineTest(
        () => {
          const spinUntil = Date.now() + 80;
          while (Date.now() < spinUntil) {
            // Synchronous event-loop stall past the 50 ms step deadline.
          }
          return [
            {
              id: "primary",
              httpBaseUrl: `http://127.0.0.2:${String(wslPortA)}`,
              runningDistro: "Ubuntu",
            },
          ];
        },
        () => {
          toggleOffCallsA += 1;
        },
      );
      const fetchSpyA = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        fetchCallsA += 1;
        return new Response(
          JSON.stringify({ environmentId: "primary", platform: { os: "linux", arch: "x64" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });
      try {
        const resA = await runWindowsReleaseSmokeScenarios(driverA, {
          executable: VALID_EXE,
          executableSha256: "a".repeat(64),
          allowElevatedFirewall: false,
          allowLiveWsl: true,
          backendPort: wslPortA,
          stepTimeoutMs: 50,
          cwd: String.raw`C:\ci-build`,
          env: {},
          fileExists: (candidate) => candidate === linuxBin,
          powerShell: emptyFirewallPs,
          wslRunner: makeWslRunner(),
        });
        const scenarioA = resA.scenarios.find((s) => s.id === "wsl-live-restart");
        expect(fetchCallsA).toBe(0);
        expect(scenarioA?.status).toBe("failed");
        expect(scenarioA?.error).toMatch(/did not become ready/i);
        expect(toggleOffCallsA).toBe(1);
      } finally {
        fetchSpyA.mockRestore();
      }

      // Part B: fetch resolves after an event-loop stall past the 50 ms deadline -> overdue descriptor is rejected.
      const wslPortB = 45864;
      let fetchCallsB = 0;
      let toggleOffCallsB = 0;
      const driverB = buildDriverForDeadlineTest(
        () => [
          {
            id: "primary",
            httpBaseUrl: `http://127.0.0.2:${String(wslPortB)}`,
            runningDistro: "Ubuntu",
          },
        ],
        () => {
          toggleOffCallsB += 1;
        },
      );
      const fetchSpyB = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        fetchCallsB += 1;
        const spinUntil = Date.now() + 80;
        while (Date.now() < spinUntil) {
          // Synchronous stall while descriptor resolves past the 50 ms step deadline.
        }
        return new Response(
          JSON.stringify({ environmentId: "primary", platform: { os: "linux", arch: "x64" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });
      try {
        const resB = await runWindowsReleaseSmokeScenarios(driverB, {
          executable: VALID_EXE,
          executableSha256: "a".repeat(64),
          allowElevatedFirewall: false,
          allowLiveWsl: true,
          backendPort: wslPortB,
          stepTimeoutMs: 50,
          cwd: String.raw`C:\ci-build`,
          env: {},
          fileExists: (candidate) => candidate === linuxBin,
          powerShell: emptyFirewallPs,
          wslRunner: makeWslRunner(),
        });
        const scenarioB = resB.scenarios.find((s) => s.id === "wsl-live-restart");
        expect(fetchCallsB).toBe(1);
        expect(scenarioB?.status).toBe("failed");
        expect(scenarioB?.error).toMatch(/did not become ready/i);
        expect(toggleOffCallsB).toBe(1);
      } finally {
        fetchSpyB.mockRestore();
      }
    });

    it("[R10 | codex #3] enforces strict UTC ISO-8601 calendar validation on Event 1000 timeCreatedIso", async () => {
      for (const badTimeCreatedIso of [
        "0",
        "2026-02-30T12:00:00.0000000Z",
        "2025-02-29T12:00:00Z",
        "2026-13-01T00:00:00Z",
        "2026-12-01T24:00:00Z",
        "2026-12-01 12:00:00Z",
      ] as const) {
        await expect(
          queryWindowsEvent1000Crashes({
            executable: VALID_EXE,
            startedAtMs: 0,
            exitedAtMs: Date.UTC(2030, 0, 1),
            graceMs: 0,
            powerShell: () => ({
              status: 0,
              stdout: JSON.stringify([
                {
                  timeCreatedIso: badTimeCreatedIso,
                  providerName: "Application Error",
                  exceptionCode: "0xc0000005",
                  faultingProcessId: "0x1111",
                  faultingApplicationPath: VALID_EXE,
                  message: "Invalid timestamp should throw",
                },
              ]),
              stderr: "",
            }),
          }),
        ).rejects.toThrow(WindowsReleaseSmokeError);
      }

      const validIso7 = "2026-12-01T12:00:00.1234567Z";
      const validCrashes = await queryWindowsEvent1000Crashes({
        executable: VALID_EXE,
        startedAtMs: Date.UTC(2026, 11, 1, 11, 59, 0),
        exitedAtMs: Date.UTC(2026, 11, 1, 12, 1, 0),
        graceMs: 0,
        powerShell: () => ({
          status: 0,
          stdout: JSON.stringify([
            {
              timeCreatedIso: validIso7,
              providerName: "Application Error",
              exceptionCode: "0xc00000fd",
              faultingProcessId: "0x2222",
              faultingApplicationPath: VALID_EXE,
              message: "Valid PowerShell O-format UTC timestamp",
            },
          ]),
          stderr: "",
        }),
      });
      expect(validCrashes).toHaveLength(1);
      expect(validCrashes[0]?.timeCreatedIso).toBe(validIso7);
      expect(validCrashes[0]?.timeCreatedMs).toBe(Date.UTC(2026, 11, 1, 12, 0, 0, 123));
    });
  });

  describe("Phase 3 live Windows bug fixes (Add Server dialog & WM_CLOSE HWND targeting)", () => {
    function makeShareAndWslStubForSshTests(expr: string): unknown | undefined {
      if (expr.includes("openShareThisHost")) {
        return {
          settled: true,
          addressOptions: ["192.168.1.50"],
          exposureText: "Limited to this machine.",
        };
      }
      if (expr.includes("inspectWslSettings")) {
        return {
          settled: true,
          available: false,
          selectedValue: "unavailable",
          statusText: "WSL is unavailable.",
          errorText: "",
        };
      }
      return undefined;
    }

    function buildPreMountedPopover(
      dom: ReturnType<typeof createFakeDomHarness>,
      title: string,
      onButtonClick: () => void,
      options: { readonly open?: boolean; readonly heading?: string } = {},
    ) {
      return dom.el({
        tag: "div",
        attrs: {
          role: "dialog",
          "data-slot": "popover-popup",
          ...(options.open ? { "data-open": "" } : { "data-closed": "" }),
        },
        children: [
          ...(options.heading ? [dom.el({ tag: "h2", text: options.heading })] : []),
          dom.el({ tag: "span", text: title }),
          dom.el({ tag: "button", text: "Host dashboard", onClick: onButtonClick }),
          dom.el({ tag: "button", text: "Refresh", onClick: onButtonClick }),
          dom.el({ tag: "button", text: "SSH", onClick: onButtonClick }),
          dom.el({
            tag: "label",
            text: "SSH host or alias",
            children: [dom.el({ tag: "input" })],
          }),
          dom.el({
            tag: "button",
            className: "w-full",
            text: "Add environment",
            onClick: onButtonClick,
          }),
        ],
      });
    }

    function buildAddServerModal(
      dom: ReturnType<typeof createFakeDomHarness>,
      refusedPort: number,
      attrs: Record<string, string>,
      options: {
        readonly titleText?: string;
        readonly startInSshMode?: boolean;
        readonly preSshButtons?: FakeDomNode[];
      } = {},
    ) {
      const titleText = options.titleText ?? "Add Server";
      const sshModeContainer = dom.el({ tag: "div" });
      let modalClicks = 0;

      const buildSshModeNodes = () => {
        const listBody = dom.el({ tag: "div" });
        const errBanner = dom.el({ tag: "div", className: "text-destructive" });
        const hostInput = dom.el({ tag: "input" });
        const userInput = dom.el({ tag: "input" });
        const portInput = dom.el({ tag: "input" });
        const refreshBtn = dom.el({
          tag: "button",
          text: "Refresh",
          onClick: (btn) => {
            modalClicks += 1;
            btn.disabled = true;
            dom.notify();
            setTimeout(() => {
              btn.disabled = false;
              listBody.replaceChildren(
                dom.el({ tag: "p", text: "No new SSH hosts were discovered." }),
              );
            }, 15);
          },
        });
        const submitBtn = dom.el({
          tag: "button",
          className: "w-full",
          text: "Add environment",
          onClick: (btn) => {
            modalClicks += 1;
            setTimeout(() => {
              btn.disabled = true;
              btn.textContent = "Adding…";
              errBanner.textContent = "";
              setTimeout(() => {
                btn.disabled = false;
                btn.textContent = "Add environment";
                errBanner.textContent = `Could not prepare the SSH environment: SSH launch command failed with status exit code: 255: ssh: connect to host ${hostInput.value} port ${String(refusedPort)}: Connection refused`;
              }, 15);
            }, 10);
          },
        });
        return [
          dom.el({ tag: "label", text: "SSH host or alias", children: [hostInput] }),
          dom.el({ tag: "label", text: "Username", children: [userInput] }),
          dom.el({ tag: "label", text: "Port", children: [portInput] }),
          errBanner,
          submitBtn,
          dom.el({
            tag: "div",
            className: "overflow-hidden",
            children: [
              dom.el({
                tag: "div",
                children: [dom.el({ tag: "p", text: "Suggested hosts" }), refreshBtn],
              }),
              listBody,
            ],
          }),
        ];
      };

      if (options.startInSshMode) {
        sshModeContainer.replaceChildren(...buildSshModeNodes());
      }

      const sshModeButton = dom.el({
        tag: "button",
        text: "SSH Use local SSH config, agent, and tunnels for the backend.",
        onClick: () => {
          modalClicks += 1;
          sshModeContainer.replaceChildren(...buildSshModeNodes());
        },
      });

      const dialogNode = dom.el({
        tag: "div",
        attrs,
        children: [
          ...(titleText ? [dom.el({ tag: "h2", text: titleText })] : []),
          ...(options.preSshButtons ?? []),
          sshModeButton,
          sshModeContainer,
        ],
      });

      return { dialogNode, getModalClicks: () => modalClicks };
    }

    it("ignores pre-mounted popover-popup dialogs before Add Server dialog-popup in both discoverSshHosts and submitManualSsh", async () => {
      const dom = createFakeDomHarness();
      let popoverClicks = 0;
      const refusedPort = 54341;

      dom.body.appendChild(
        buildPreMountedPopover(dom, "Resource Manager", () => {
          popoverClicks += 1;
        }),
      );
      dom.body.appendChild(
        buildPreMountedPopover(dom, "Claude usage", () => {
          popoverClicks += 1;
        }),
      );
      dom.body.appendChild(
        buildPreMountedPopover(dom, "Codex usage", () => {
          popoverClicks += 1;
        }),
      );
      // Include an OPEN popover-popup WITHOUT data-closed or hidden so removing popover-popup exclusion fails this test.
      dom.body.appendChild(
        buildPreMountedPopover(
          dom,
          "Open resource popover",
          () => {
            popoverClicks += 1;
          },
          { open: true, heading: "Add Server" },
        ),
      );

      const modal = buildAddServerModal(dom, refusedPort, {
        role: "dialog",
        "data-slot": "dialog-popup",
        "data-open": "",
      });

      dom.body.appendChild(
        dom.el({
          tag: "button",
          attrs: { "aria-label": "Add Server" },
          onClick: () => {
            dom.body.appendChild(modal.dialogNode);
          },
        }),
      );

      const driver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        const stub = makeShareAndWslStubForSshTests(expr);
        if (stub !== undefined) return stub as T;
        return await dom.evaluate<T>(expr);
      });

      const result = await runWindowsReleaseSmokeScenarios(driver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: false,
        stepTimeoutMs: 400,
        reserveRefusedPort: async () => refusedPort,
      });

      const sshScenario = result.scenarios.find((s) => s.id === "native-ssh-initiation");
      expect(sshScenario?.status).toBe("passed");
      expect(sshScenario?.detail).toContain(`127.0.0.1 port ${String(refusedPort)}`);
      expect(popoverClicks).toBe(0);
      expect(modal.getModalClicks()).toBe(3);
    });

    it("fails closed when only popover-popup dialogs exist without clicking inside popovers", async () => {
      const dom = createFakeDomHarness();
      let popoverClicks = 0;

      dom.body.appendChild(
        buildPreMountedPopover(dom, "Resource Manager Add Server", () => {
          popoverClicks += 1;
        }),
      );
      dom.body.appendChild(
        buildPreMountedPopover(dom, "Claude usage", () => {
          popoverClicks += 1;
        }),
      );
      dom.body.appendChild(
        buildPreMountedPopover(dom, "Codex usage", () => {
          popoverClicks += 1;
        }),
      );
      // Include an OPEN popover-popup WITHOUT data-closed or hidden so removing popover-popup exclusion fails this test.
      dom.body.appendChild(
        buildPreMountedPopover(
          dom,
          "Open popover decoy",
          () => {
            popoverClicks += 1;
          },
          { open: true, heading: "Add Server" },
        ),
      );
      dom.body.appendChild(dom.el({ tag: "button", attrs: { "aria-label": "Add Server" } }));

      const discoverOnlyDriver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        const stub = makeShareAndWslStubForSshTests(expr);
        if (stub !== undefined) return stub as T;
        return await dom.evaluate<T>(expr);
      });

      const discoverFailResult = await runWindowsReleaseSmokeScenarios(discoverOnlyDriver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: false,
        stepTimeoutMs: 150,
        reserveRefusedPort: async () => 54342,
      });

      const discoverSsh = discoverFailResult.scenarios.find(
        (s) => s.id === "native-ssh-initiation",
      );
      expect(discoverSsh?.status).toBe("failed");
      expect(popoverClicks).toBe(0);

      const submitOnlyDriver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        const stub = makeShareAndWslStubForSshTests(expr);
        if (stub !== undefined) return stub as T;
        if (expr.includes("discoverSshHosts")) {
          return { settled: true, hostCount: 0 } as T;
        }
        return await dom.evaluate<T>(expr);
      });

      const submitFailResult = await runWindowsReleaseSmokeScenarios(submitOnlyDriver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: false,
        stepTimeoutMs: 150,
        reserveRefusedPort: async () => 54343,
      });

      const submitSsh = submitFailResult.scenarios.find((s) => s.id === "native-ssh-initiation");
      expect(submitSsh?.status).toBe("failed");
      expect(submitSsh?.error).toContain("Add Server dialog is not open.");
      expect(popoverClicks).toBe(0);
    });

    it("selects the open Add Server dialog-popup when preceded by hidden, closed, or unrelated dialog-popups", async () => {
      const dom = createFakeDomHarness();
      let decoyClicks = 0;
      const refusedPort = 54344;

      const closedDecoy = buildAddServerModal(
        dom,
        refusedPort,
        { role: "dialog", "data-slot": "dialog-popup", "data-closed": "" },
        { startInSshMode: true },
      );
      const hiddenDecoy = buildAddServerModal(
        dom,
        refusedPort,
        { role: "dialog", "data-slot": "dialog-popup", hidden: "" },
        { startInSshMode: true },
      );
      const ariaHiddenDecoy = buildAddServerModal(
        dom,
        refusedPort,
        { role: "dialog", "data-slot": "dialog-popup", "aria-hidden": "true" },
        { startInSshMode: true },
      );
      const unrelatedOpenDialog = dom.el({
        tag: "div",
        attrs: { role: "dialog", "data-slot": "dialog-popup", "data-open": "" },
        children: [
          dom.el({ tag: "h2", text: "Rename Server" }),
          dom.el({
            tag: "button",
            text: "Cancel",
            onClick: () => {
              decoyClicks += 1;
            },
          }),
        ],
      });

      const realAddServer = buildAddServerModal(dom, refusedPort, {
        role: "dialog",
        "data-slot": "dialog-popup",
        "data-open": "",
      });

      dom.body.appendChild(closedDecoy.dialogNode);
      dom.body.appendChild(hiddenDecoy.dialogNode);
      dom.body.appendChild(ariaHiddenDecoy.dialogNode);
      dom.body.appendChild(unrelatedOpenDialog);
      dom.body.appendChild(dom.el({ tag: "button", attrs: { "aria-label": "Add Server" } }));
      dom.body.appendChild(realAddServer.dialogNode);

      const driver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        const stub = makeShareAndWslStubForSshTests(expr);
        if (stub !== undefined) return stub as T;
        return await dom.evaluate<T>(expr);
      });

      const result = await runWindowsReleaseSmokeScenarios(driver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: false,
        stepTimeoutMs: 400,
        reserveRefusedPort: async () => refusedPort,
      });

      const sshScenario = result.scenarios.find((s) => s.id === "native-ssh-initiation");
      expect(sshScenario?.status).toBe("passed");
      expect(closedDecoy.getModalClicks()).toBe(0);
      expect(hiddenDecoy.getModalClicks()).toBe(0);
      expect(ariaHiddenDecoy.getModalClicks()).toBe(0);
      expect(decoyClicks).toBe(0);
      expect(realAddServer.getModalClicks()).toBe(3);

      // Also verify [data-slot="dialog-popup"] containing SSH controls is preferred over an earlier plain [role="dialog"].
      const priorityDom = createFakeDomHarness();
      const plainPort = 54345;
      let plainClicks = 0;
      priorityDom.body.appendChild(
        priorityDom.el({
          tag: "div",
          attrs: { role: "dialog" },
          children: [
            priorityDom.el({ tag: "h2", text: "Other Dialog" }),
            priorityDom.el({
              tag: "button",
              text: "SSH",
              onClick: () => {
                plainClicks += 1;
              },
            }),
          ],
        }),
      );
      const sshControlsDialogPopup = buildAddServerModal(
        priorityDom,
        plainPort,
        { role: "dialog", "data-slot": "dialog-popup", "data-open": "" },
        { titleText: "" },
      );
      priorityDom.body.appendChild(
        priorityDom.el({ tag: "button", attrs: { "aria-label": "Add Server" } }),
      );
      priorityDom.body.appendChild(sshControlsDialogPopup.dialogNode);

      const priorityDriver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        const stub = makeShareAndWslStubForSshTests(expr);
        if (stub !== undefined) return stub as T;
        return await priorityDom.evaluate<T>(expr);
      });
      const priorityRes = await runWindowsReleaseSmokeScenarios(priorityDriver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: false,
        stepTimeoutMs: 400,
        reserveRefusedPort: async () => plainPort,
      });
      expect(priorityRes.scenarios.find((s) => s.id === "native-ssh-initiation")?.status).toBe(
        "passed",
      );
      expect(plainClicks).toBe(0);
      expect(sshControlsDialogPopup.getModalClicks()).toBe(3);
    });

    it("[R1 | codex #1] excludes Add Server dialog candidates inside hidden, aria-hidden, data-closed, or inert ancestors", async () => {
      const dom = createFakeDomHarness();
      const refusedPort = 54346;

      const hiddenAncestorDecoy = buildAddServerModal(
        dom,
        refusedPort,
        { role: "dialog", "data-slot": "dialog-popup", "data-open": "" },
        { startInSshMode: true },
      );
      const ariaHiddenAncestorDecoy = buildAddServerModal(
        dom,
        refusedPort,
        { role: "dialog", "data-slot": "dialog-popup", "data-open": "" },
        { startInSshMode: true },
      );
      const dataClosedAncestorDecoy = buildAddServerModal(
        dom,
        refusedPort,
        { role: "dialog", "data-slot": "dialog-popup", "data-open": "" },
        { startInSshMode: true },
      );
      const inertAncestorDecoy = buildAddServerModal(
        dom,
        refusedPort,
        { role: "dialog", "data-slot": "dialog-popup", "data-open": "" },
        { startInSshMode: true },
      );
      const realAddServer = buildAddServerModal(dom, refusedPort, {
        role: "dialog",
        "data-slot": "dialog-popup",
        "data-open": "",
      });

      dom.body.appendChild(
        dom.el({
          tag: "div",
          attrs: { hidden: "" },
          children: [dom.el({ tag: "div", children: [hiddenAncestorDecoy.dialogNode] })],
        }),
      );
      dom.body.appendChild(
        dom.el({
          tag: "div",
          attrs: { "aria-hidden": "true" },
          children: [dom.el({ tag: "div", children: [ariaHiddenAncestorDecoy.dialogNode] })],
        }),
      );
      dom.body.appendChild(
        dom.el({
          tag: "div",
          attrs: { "data-closed": "" },
          children: [dom.el({ tag: "div", children: [dataClosedAncestorDecoy.dialogNode] })],
        }),
      );
      dom.body.appendChild(
        dom.el({
          tag: "div",
          attrs: { inert: "" },
          children: [dom.el({ tag: "div", children: [inertAncestorDecoy.dialogNode] })],
        }),
      );
      dom.body.appendChild(dom.el({ tag: "button", attrs: { "aria-label": "Add Server" } }));
      dom.body.appendChild(realAddServer.dialogNode);

      const driver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        const stub = makeShareAndWslStubForSshTests(expr);
        if (stub !== undefined) return stub as T;
        return await dom.evaluate<T>(expr);
      });

      const result = await runWindowsReleaseSmokeScenarios(driver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: false,
        stepTimeoutMs: 400,
        reserveRefusedPort: async () => refusedPort,
      });

      expect(result.scenarios.find((s) => s.id === "native-ssh-initiation")?.status).toBe("passed");
      expect(hiddenAncestorDecoy.getModalClicks()).toBe(0);
      expect(ariaHiddenAncestorDecoy.getModalClicks()).toBe(0);
      expect(dataClosedAncestorDecoy.getModalClicks()).toBe(0);
      expect(inertAncestorDecoy.getModalClicks()).toBe(0);
      expect(realAddServer.getModalClicks()).toBe(3);

      // Fail closed when only ancestor-hidden/inert Add Server dialogs exist.
      const hiddenOnlyDom = createFakeDomHarness();
      const hiddenOnlyModal = buildAddServerModal(
        hiddenOnlyDom,
        54347,
        { role: "dialog", "data-slot": "dialog-popup", "data-open": "" },
        { startInSshMode: true },
      );
      hiddenOnlyDom.body.appendChild(
        hiddenOnlyDom.el({
          tag: "div",
          attrs: { "aria-hidden": "true" },
          children: [hiddenOnlyModal.dialogNode],
        }),
      );
      const hiddenOnlySubmitDriver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        const stub = makeShareAndWslStubForSshTests(expr);
        if (stub !== undefined) return stub as T;
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
        return await hiddenOnlyDom.evaluate<T>(expr);
      });
      const hiddenOnlyRes = await runWindowsReleaseSmokeScenarios(hiddenOnlySubmitDriver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: false,
        stepTimeoutMs: 150,
        reserveRefusedPort: async () => 54347,
      });
      const hiddenOnlySsh = hiddenOnlyRes.scenarios.find((s) => s.id === "native-ssh-initiation");
      expect(hiddenOnlySsh?.status).toBe("failed");
      expect(hiddenOnlySsh?.error).toContain("Add Server dialog is not open.");
      expect(hiddenOnlyModal.getModalClicks()).toBe(0);
    });

    it("[R1 | codex #2] matches exact Add Server title/SSH controls, rejects loose body-text/help decoys, and prefers real SSH mode card", async () => {
      const dom = createFakeDomHarness();
      const refusedPort = 54348;
      let decoyClicks = 0;
      let unrelatedInsideModalClicks = 0;

      const helpDecoyDialog = dom.el({
        tag: "div",
        attrs: { role: "dialog", "data-slot": "dialog-popup", "data-open": "" },
        children: [
          dom.el({ tag: "h2", attrs: { "data-slot": "dialog-title" }, text: "Connection help" }),
          dom.el({ tag: "p", text: "Use Add Server to connect." }),
          dom.el({
            tag: "button",
            text: "Show SSH help",
            onClick: () => {
              decoyClicks += 1;
            },
          }),
        ],
      });

      const realAddServer = buildAddServerModal(
        dom,
        refusedPort,
        { role: "dialog", "data-slot": "dialog-popup", "data-open": "" },
        {
          preSshButtons: [
            dom.el({
              tag: "button",
              text: "Show SSH help",
              onClick: () => {
                unrelatedInsideModalClicks += 1;
              },
            }),
          ],
        },
      );

      dom.body.appendChild(helpDecoyDialog);
      dom.body.appendChild(dom.el({ tag: "button", attrs: { "aria-label": "Add Server" } }));
      dom.body.appendChild(realAddServer.dialogNode);

      const driver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        const stub = makeShareAndWslStubForSshTests(expr);
        if (stub !== undefined) return stub as T;
        return await dom.evaluate<T>(expr);
      });

      const result = await runWindowsReleaseSmokeScenarios(driver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: false,
        stepTimeoutMs: 400,
        reserveRefusedPort: async () => refusedPort,
      });

      expect(result.scenarios.find((s) => s.id === "native-ssh-initiation")?.status).toBe("passed");
      expect(decoyClicks).toBe(0);
      expect(unrelatedInsideModalClicks).toBe(0);
      expect(realAddServer.getModalClicks()).toBe(3);

      // Fail closed when ONLY the "Connection help" / "Use Add Server to connect." / "Show SSH help" decoy is open.
      const decoyOnlyDom = createFakeDomHarness();
      let decoyOnlyClicks = 0;
      decoyOnlyDom.body.appendChild(
        decoyOnlyDom.el({
          tag: "div",
          attrs: { role: "dialog", "data-slot": "dialog-popup", "data-open": "" },
          children: [
            decoyOnlyDom.el({
              tag: "h2",
              attrs: { "data-slot": "dialog-title" },
              text: "Connection help",
            }),
            decoyOnlyDom.el({ tag: "p", text: "Use Add Server to connect." }),
            decoyOnlyDom.el({
              tag: "button",
              text: "Show SSH help",
              onClick: () => {
                decoyOnlyClicks += 1;
              },
            }),
          ],
        }),
      );
      decoyOnlyDom.body.appendChild(
        decoyOnlyDom.el({ tag: "button", attrs: { "aria-label": "Add Server" } }),
      );

      const decoyOnlyDiscoverDriver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        const stub = makeShareAndWslStubForSshTests(expr);
        if (stub !== undefined) return stub as T;
        return await decoyOnlyDom.evaluate<T>(expr);
      });
      const decoyDiscoverRes = await runWindowsReleaseSmokeScenarios(decoyOnlyDiscoverDriver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: false,
        stepTimeoutMs: 150,
        reserveRefusedPort: async () => 54349,
      });
      expect(decoyDiscoverRes.scenarios.find((s) => s.id === "native-ssh-initiation")?.status).toBe(
        "failed",
      );
      expect(decoyOnlyClicks).toBe(0);

      const decoyOnlySubmitDriver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        const stub = makeShareAndWslStubForSshTests(expr);
        if (stub !== undefined) return stub as T;
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
        return await decoyOnlyDom.evaluate<T>(expr);
      });
      const decoySubmitRes = await runWindowsReleaseSmokeScenarios(decoyOnlySubmitDriver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: false,
        stepTimeoutMs: 150,
        reserveRefusedPort: async () => 54350,
      });
      const decoySubmitSsh = decoySubmitRes.scenarios.find((s) => s.id === "native-ssh-initiation");
      expect(decoySubmitSsh?.status).toBe("failed");
      expect(decoySubmitSsh?.error).toContain("Add Server dialog is not open.");
      expect(decoyOnlyClicks).toBe(0);

      // Fail closed when ONLY an unrelated open dialog-popup (e.g., Settings) is present (no unconstrained dialog fallback).
      const settingsOnlyDom = createFakeDomHarness();
      let settingsClicks = 0;
      settingsOnlyDom.body.appendChild(
        settingsOnlyDom.el({
          tag: "div",
          attrs: { role: "dialog", "data-slot": "dialog-popup", "data-open": "" },
          children: [
            settingsOnlyDom.el({
              tag: "h2",
              attrs: { "data-slot": "dialog-title" },
              text: "Settings",
            }),
            settingsOnlyDom.el({
              tag: "button",
              text: "Close",
              onClick: () => {
                settingsClicks += 1;
              },
            }),
          ],
        }),
      );
      const settingsOnlySubmitDriver = makeDomBackedDriver(async <T = unknown>(expr: string) => {
        const stub = makeShareAndWslStubForSshTests(expr);
        if (stub !== undefined) return stub as T;
        if (expr.includes("discoverSshHosts")) return { settled: true, hostCount: 0 } as T;
        return await settingsOnlyDom.evaluate<T>(expr);
      });
      const settingsOnlyRes = await runWindowsReleaseSmokeScenarios(settingsOnlySubmitDriver, {
        executable: VALID_EXE,
        executableSha256: "a".repeat(64),
        allowElevatedFirewall: false,
        allowLiveWsl: false,
        stepTimeoutMs: 150,
        reserveRefusedPort: async () => 54351,
      });
      const settingsSsh = settingsOnlyRes.scenarios.find((s) => s.id === "native-ssh-initiation");
      expect(settingsSsh?.status).toBe("failed");
      expect(settingsSsh?.error).toContain("Add Server dialog is not open.");
      expect(settingsClicks).toBe(0);
    });

    it("targets Tauri Window HWND via EnumWindows/PostMessage(WM_CLOSE) and validates PID strictly", () => {
      let capturedScript = "";
      let capturedEnv: Readonly<Record<string, string>> | undefined;

      expect(
        sendWindowsWmClose(4242, (script, env) => {
          capturedScript = script;
          capturedEnv = env;
          return { status: 0, stdout: "", stderr: "" };
        }),
      ).toBe(true);
      expect(capturedEnv).toEqual({ BIBCODE_SHUTDOWN_PID: "4242" });

      // JS-side PID boundary validation.
      for (const badPid of [0, -1, 1.5, Number.NaN]) {
        expect(() =>
          sendWindowsWmClose(badPid, () => ({ status: 0, stdout: "", stderr: "" })),
        ).toThrow(WindowsReleaseSmokeError);
      }

      // PowerShell script contract checks.
      expect(capturedScript).toContain(
        "[uint32]::TryParse($env:BIBCODE_SHUTDOWN_PID, [ref]$targetPid)",
      );
      expect(capturedScript).toContain("$targetPid -eq 0");
      expect(capturedScript).toContain("Get-Process -Id $targetPid -ErrorAction Stop");
      expect(capturedScript).toContain('if (-not ("BibCodeWinClose" -as [type]))');
      expect(capturedScript).toContain("CloseTauriMainWindow");

      const usingLines = capturedScript
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter((line) => /^using\s+[^;]+;$/u.test(line));
      expect(usingLines).toEqual([
        "using System;",
        "using System.Runtime.InteropServices;",
        "using System.Text;",
      ]);

      for (const win32Api of [
        "EnumWindows",
        "GetWindowThreadProcessId",
        "IsWindowVisible",
        "GetWindow",
        "GetWindowText",
        "GetClassName",
        "PostMessage",
      ]) {
        expect(capturedScript).toContain(win32Api);
      }
      expect(capturedScript).toContain("GW_OWNER = 4");
      expect(capturedScript).toContain("CharSet = CharSet.Unicode");
      expect(capturedScript).toContain("SetLastError = true");
      expect(capturedScript).toContain("GC.KeepAlive(callback)");
      expect(capturedScript).toContain('"Tauri Window"');
      expect(capturedScript).toContain('"-sic"');
      expect(capturedScript).toContain('"UAC_InputIndicatorOverlayWnd"');
      expect(capturedScript).toContain("0x0010");
      expect(capturedScript).toContain("Marshal.GetLastWin32Error()");

      // PostMessage failure throws explicitly without falling back to CloseMainWindow.
      const postFailBranch = capturedScript.slice(capturedScript.indexOf("if (!PostMessage("));
      const closeMainWindowIndex = capturedScript.indexOf("CloseMainWindow");
      expect(closeMainWindowIndex).toBeGreaterThan(-1);
      const afterCSharp = capturedScript.slice(capturedScript.indexOf("'@"));
      expect(afterCSharp).toContain("CloseTauriMainWindow($targetPid)");
      expect(afterCSharp).toContain("$proc.Refresh()");
      expect(afterCSharp).toContain("$proc.MainWindowHandle");
      expect(afterCSharp).toContain("[BibCodeWinClose]::GetWindowClassName");
      expect(afterCSharp).toContain("[BibCodeWinClose]::IsExcludedFallbackClass");
      expect(afterCSharp).toContain(
        "No Tauri main window found and MainWindowHandle is zero for PID $targetPid",
      );
      expect(afterCSharp).toContain(
        "No Tauri main window found for PID $targetPid; MainWindowHandle belongs to excluded class '$mainClass'",
      );
      expect(afterCSharp).toContain("$proc.CloseMainWindow()");
      expect(afterCSharp.indexOf("[BibCodeWinClose]::IsExcludedFallbackClass")).toBeLessThan(
        afterCSharp.indexOf("$proc.CloseMainWindow()"),
      );
      expect(postFailBranch.slice(0, postFailBranch.indexOf("return 1;"))).toContain("throw ");
      expect(postFailBranch.slice(0, postFailBranch.indexOf("return 1;"))).not.toContain(
        "CloseMainWindow",
      );

      // [R1 | codex #3] EnumWindows Win32 failure is distinguished from deliberate early stop and throws without fallback.
      expect(capturedScript).toContain("SetLastError(0);");
      expect(capturedScript).toContain("bool stoppedEarly = false;");
      expect(capturedScript).toContain("stoppedEarly = true;");
      expect(capturedScript).toContain("bool enumOk = EnumWindows(callback, IntPtr.Zero);");
      expect(capturedScript).toContain("int enumErr = Marshal.GetLastWin32Error();");
      expect(capturedScript).toContain(
        "if (!enumOk && !stoppedEarly && (enumErr != 0 || visitedCount > 0))",
      );
      expect(capturedScript).toContain(
        'throw new InvalidOperationException("EnumWindows failed for PID " + pid + " with Win32 error " + enumErr);',
      );
      expect(capturedScript).toContain("SelectTargetWindow");
      expect(capturedScript).toContain("WindowCandidate");

      // On Windows, compile the real Add-Type C# definition via PowerShell and verify PID 0 rejection,
      // fallback guards, IsExcludedFallbackClass, and SelectTargetWindow priority without touching any real window.
      // oxlint-disable-next-line bibcode/no-global-process-runtime -- Native Windows verification runs PowerShell Add-Type compile check only on win32 hosts.
      if (process.platform === "win32") {
        const zeroResult = runWindowsPowerShell(capturedScript, { BIBCODE_SHUTDOWN_PID: "0" });
        expect(zeroResult.status).not.toBe(0);
        expect(`${zeroResult.stderr}\n${zeroResult.stdout}`).toMatch(
          /Invalid BIBCODE_SHUTDOWN_PID/i,
        );

        const nonNumericResult = runWindowsPowerShell(capturedScript, {
          BIBCODE_SHUTDOWN_PID: "not-a-pid",
        });
        expect(nonNumericResult.status).not.toBe(0);
        expect(`${nonNumericResult.stderr}\n${nonNumericResult.stdout}`).toMatch(
          /Invalid BIBCODE_SHUTDOWN_PID/i,
        );

        const addTypeMatch =
          /if \(-not \("BibCodeWinClose" -as \[type\]\)\) \{[\s\S]*?\n'@\n\}/u.exec(capturedScript);
        expect(addTypeMatch).not.toBeNull();
        const compileProbeScript = [
          "$ErrorActionPreference = 'Stop'",
          addTypeMatch![0],
          "$method = [BibCodeWinClose].GetMethod('CloseTauriMainWindow')",
          "if ($null -eq $method) { throw 'CloseTauriMainWindow method missing' }",
          "$classMethod = [BibCodeWinClose].GetMethod('GetWindowClassName')",
          "if ($null -eq $classMethod) { throw 'GetWindowClassName method missing' }",
          "$excludedMethod = [BibCodeWinClose].GetMethod('IsExcludedFallbackClass')",
          "if ($null -eq $excludedMethod) { throw 'IsExcludedFallbackClass method missing' }",
          "$selectMethod = [BibCodeWinClose].GetMethod('SelectTargetWindow')",
          "if ($null -eq $selectMethod) { throw 'SelectTargetWindow method missing' }",
          "$retZero = [BibCodeWinClose]::CloseTauriMainWindow([uint32]0)",
          "$retUnused = [BibCodeWinClose]::CloseTauriMainWindow([uint32]4294967295)",
          "$zeroClass = [BibCodeWinClose]::GetWindowClassName([IntPtr]::Zero)",
          "if ($zeroClass -ne '') { throw \"Expected empty class for zero HWND, got '$zeroClass'\" }",
          // [R1 | codex #4] IsExcludedFallbackClass checks
          "if (-not [BibCodeWinClose]::IsExcludedFallbackClass('UAC_InputIndicatorOverlayWnd')) { throw 'Expected overlay excluded' }",
          "if (-not [BibCodeWinClose]::IsExcludedFallbackClass('uac_inputindicatoroverlaywnd')) { throw 'Expected case-insensitive overlay excluded' }",
          "if (-not [BibCodeWinClose]::IsExcludedFallbackClass('com.bibcode.desktop-sic')) { throw 'Expected -sic excluded' }",
          "if (-not [BibCodeWinClose]::IsExcludedFallbackClass('COM.BIBCODE.DESKTOP-SIC')) { throw 'Expected case-insensitive -sic excluded' }",
          "if ([BibCodeWinClose]::IsExcludedFallbackClass('Tauri Window')) { throw 'Tauri Window must not be excluded' }",
          "if ([BibCodeWinClose]::IsExcludedFallbackClass('')) { throw 'Empty class must not be excluded' }",
          "if ([BibCodeWinClose]::IsExcludedFallbackClass($null)) { throw 'Null class must not be excluded' }",
          // [R1 | codex #4] SelectTargetWindow native priority tests
          "function New-WinCand([long]$hwnd, [bool]$vis, [bool]$unowned, [string]$cls, [string]$title) {",
          "  [BibCodeWinClose+WindowCandidate]::new([IntPtr]$hwnd, $vis, $unowned, $cls, $title)",
          "}",
          "$caseOverlayBeforeTauri = [BibCodeWinClose+WindowCandidate[]]@(",
          "  (New-WinCand 101 $true $true 'UAC_InputIndicatorOverlayWnd' ''),",
          "  (New-WinCand 102 $true $true 'UAC_InputIndicatorOverlayWnd' 'BiBCode'),",
          "  (New-WinCand 103 $true $true 'Tauri Window' 'BiBCode')",
          ")",
          "$sel1 = [BibCodeWinClose]::SelectTargetWindow($caseOverlayBeforeTauri)",
          'if ($sel1 -ne [IntPtr]103) { throw "Expected 103 (Tauri Window), got $sel1" }',
          "$caseExcludedOnly = [BibCodeWinClose+WindowCandidate[]]@(",
          "  (New-WinCand 201 $true $true 'UAC_InputIndicatorOverlayWnd' 'Overlay'),",
          "  (New-WinCand 202 $true $true 'com.bibcode.desktop-sic' 'BiBCode')",
          ")",
          "$sel2 = [BibCodeWinClose]::SelectTargetWindow($caseExcludedOnly)",
          'if ($sel2 -ne [IntPtr]::Zero) { throw "Expected Zero when only overlay/-sic exist, got $sel2" }',
          "$caseP2BeatsP3P4 = [BibCodeWinClose+WindowCandidate[]]@(",
          "  (New-WinCand 401 $true $true 'Chrome_WidgetWin_1' 'Other'),",
          "  (New-WinCand 301 $false $true 'Tauri Window' ''),",
          "  (New-WinCand 201 $true $false 'Tauri Window' '')",
          ")",
          "$sel3 = [BibCodeWinClose]::SelectTargetWindow($caseP2BeatsP3P4)",
          'if ($sel3 -ne [IntPtr]201) { throw "Expected p2 (201), got $sel3" }',
          "$caseP3BeatsP4 = [BibCodeWinClose+WindowCandidate[]]@(",
          "  (New-WinCand 401 $true $true 'Chrome_WidgetWin_1' 'Other'),",
          "  (New-WinCand 301 $false $true 'Tauri Window' '')",
          ")",
          "$sel4 = [BibCodeWinClose]::SelectTargetWindow($caseP3BeatsP4)",
          'if ($sel4 -ne [IntPtr]301) { throw "Expected p3 (301), got $sel4" }',
          "$caseP4Fallback = [BibCodeWinClose+WindowCandidate[]]@(",
          "  (New-WinCand 901 $true $true 'UAC_InputIndicatorOverlayWnd' 'BiBCode'),",
          "  (New-WinCand 902 $true $true 'com.bibcode.desktop-sic' 'BiBCode'),",
          "  (New-WinCand 903 $true $true 'CustomWnd' '   '),",
          "  (New-WinCand 401 $true $true 'CustomWnd' 'BiBCode')",
          ")",
          "$sel5 = [BibCodeWinClose]::SelectTargetWindow($caseP4Fallback)",
          'if ($sel5 -ne [IntPtr]401) { throw "Expected p4 (401), got $sel5" }',
          "$caseP1BeatsAll = [BibCodeWinClose+WindowCandidate[]]@(",
          "  (New-WinCand 201 $true $false 'Tauri Window' 'Owned'),",
          "  (New-WinCand 301 $false $true 'Tauri Window' 'Hidden'),",
          "  (New-WinCand 401 $true $true 'CustomWnd' 'Other'),",
          "  (New-WinCand 101 $true $true 'Tauri Window' 'BiBCode')",
          ")",
          "$sel6 = [BibCodeWinClose]::SelectTargetWindow($caseP1BeatsAll)",
          'if ($sel6 -ne [IntPtr]101) { throw "Expected p1 (101), got $sel6" }',
          'Write-Output ("COMPILED:" + $method.ReturnType.FullName + ":" + $retZero + ":" + $retUnused + ":" + $classMethod.ReturnType.FullName)',
        ].join("\n");
        const compileResult = runWindowsPowerShell(compileProbeScript);
        expect(compileResult.status, compileResult.stderr).toBe(0);
        expect(compileResult.stdout).toContain("COMPILED:System.Int32:0:0:System.String");

        // [R1 | claude #1] Test GetWindowClassName on a real hidden Win32 window and fallback guard branches.
        const realWndAndFallbackScript = [
          "$ErrorActionPreference = 'Stop'",
          addTypeMatch![0],
          "Add-Type -TypeDefinition @'",
          "using System;",
          "using System.Runtime.InteropServices;",
          "public static class BibCodeSmokeTestWin32 {",
          '  [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]',
          "  public static extern IntPtr CreateWindowEx(uint exStyle, string cls, string name, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param);",
          '  [DllImport("user32.dll", SetLastError = true)]',
          "  [return: MarshalAs(UnmanagedType.Bool)]",
          "  public static extern bool DestroyWindow(IntPtr hWnd);",
          "}",
          "'@",
          "$staticHwnd = [BibCodeSmokeTestWin32]::CreateWindowEx(0, 'STATIC', 'probe', 0, 0, 0, 0, 0, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero)",
          "if ($staticHwnd -eq [IntPtr]::Zero) { throw 'CreateWindowEx failed for STATIC probe window' }",
          "try {",
          "  $cls = [BibCodeWinClose]::GetWindowClassName($staticHwnd)",
          "  if ($cls -cne 'Static') { throw \"Expected 'Static', got '$cls'\" }",
          "  $retWithWindows = [BibCodeWinClose]::CloseTauriMainWindow([uint32]4294967295)",
          '  if ($retWithWindows -ne 0) { throw "Expected 0 for unused PID with desktop window present, got $retWithWindows" }',
          '  Write-Output ("STATIC_CLASS:" + $cls + ":" + $retWithWindows)',
          "} finally {",
          "  [void][BibCodeSmokeTestWin32]::DestroyWindow($staticHwnd)",
          "}",
        ].join("\n");
        const realWndResult = runWindowsPowerShell(realWndAndFallbackScript);
        expect(realWndResult.status, realWndResult.stderr).toBe(0);
        expect(realWndResult.stdout).toContain("STATIC_CLASS:Static:0");

        // [R1 | claude #1] Fallback guard throws clearly when MainWindowHandle is zero or excluded without calling CloseMainWindow.
        const fallbackBlock = afterCSharp.slice(afterCSharp.indexOf("if ($closeStatus -eq 0)"));
        const zeroHandleFallbackScript = [
          "$ErrorActionPreference = 'Stop'",
          addTypeMatch![0],
          "$targetPid = [uint32]4242",
          "$closeStatus = 0",
          "$closeMainCalled = $false",
          "$proc = New-Object PSObject -Property @{ MainWindowHandle = [IntPtr]::Zero }",
          "$proc | Add-Member -MemberType ScriptMethod -Name Refresh -Value { }",
          "$proc | Add-Member -MemberType ScriptMethod -Name CloseMainWindow -Value { $script:closeMainCalled = $true; return $true }",
          "try {",
          fallbackBlock,
          "  throw 'EXPECTED_ZERO_HANDLE_THROW'",
          "} catch {",
          "  if ($closeMainCalled) { throw 'CloseMainWindow must not be called for zero handle' }",
          '  Write-Output ("FALLBACK_ZERO_ERR:" + $_.Exception.Message)',
          "}",
        ].join("\n");
        const zeroHandleResult = runWindowsPowerShell(zeroHandleFallbackScript);
        expect(zeroHandleResult.status, zeroHandleResult.stderr).toBe(0);
        expect(zeroHandleResult.stdout).toContain(
          "FALLBACK_ZERO_ERR:No Tauri main window found and MainWindowHandle is zero for PID 4242",
        );

        for (const excludedClass of ["UAC_InputIndicatorOverlayWnd", "com.bibcode.desktop-sic"]) {
          const excludedFallbackBlock = fallbackBlock.replace(
            "[BibCodeWinClose]::GetWindowClassName($mainHwnd)",
            `'${excludedClass}'`,
          );
          const excludedFallbackScript = [
            "$ErrorActionPreference = 'Stop'",
            addTypeMatch![0],
            "$targetPid = [uint32]4242",
            "$closeStatus = 0",
            "$closeMainCalled = $false",
            "$proc = New-Object PSObject -Property @{ MainWindowHandle = [IntPtr]12345 }",
            "$proc | Add-Member -MemberType ScriptMethod -Name Refresh -Value { }",
            "$proc | Add-Member -MemberType ScriptMethod -Name CloseMainWindow -Value { $script:closeMainCalled = $true; return $true }",
            "try {",
            excludedFallbackBlock,
            "  throw 'EXPECTED_EXCLUDED_CLASS_THROW'",
            "} catch {",
            "  if ($closeMainCalled) { throw 'CloseMainWindow must not be called for excluded class' }",
            '  Write-Output ("FALLBACK_EXCLUDED_ERR:" + $_.Exception.Message)',
            "}",
          ].join("\n");
          const excludedRes = runWindowsPowerShell(excludedFallbackScript);
          expect(excludedRes.status, excludedRes.stderr).toBe(0);
          expect(excludedRes.stdout).toContain(
            `FALLBACK_EXCLUDED_ERR:No Tauri main window found for PID 4242; MainWindowHandle belongs to excluded class '${excludedClass}'`,
          );
        }
      }
    });
  });

  describe("final integrated review findings (Findings 3, 5, 6, 7)", () => {
    it("[Finding 3] shares one per-account smoke lock under LOCALAPPDATA\\Temp regardless of TEMP or TMP", () => {
      const envA = {
        LocalAppData: String.raw`D:\Accounts\Alice\AppData\Local`,
        USERPROFILE: String.raw`D:\Accounts\Alice`,
        USERNAME: "TestUser",
        TEMP: String.raw`D:\Scratch\TempA`,
        TMP: String.raw`D:\Scratch\TempA`,
      };
      const envB = {
        LOCALAPPDATA: String.raw`D:\Accounts\Alice\AppData\Local`,
        UserProfile: String.raw`D:\Accounts\Alice`,
        USERNAME: "TestUser",
        TEMP: String.raw`E:\Other\TempB`,
        TMP: String.raw`E:\Other\TempB`,
      };
      const pathA = resolveWindowsSmokeLockPath({ platform: "win32", env: envA });
      const pathB = resolveWindowsSmokeLockPath({ platform: "win32", env: envB });
      expect(pathA).toBe(pathB);
      expect(pathA).toBe(
        String.raw`D:\Accounts\Alice\AppData\Local\Temp\bibcode-windows-release-smoke-testuser.lock`,
      );

      // Falls back to %USERPROFILE%\AppData\Local\Temp when LOCALAPPDATA is absent.
      const fallbackUserProfile = resolveWindowsSmokeLockPath({
        platform: "win32",
        env: {
          UserProfile: String.raw`D:\Fallback\Alice`,
          USERNAME: "FallbackUser",
          TEMP: String.raw`D:\Ignored\Temp`,
          TMP: String.raw`D:\Ignored\Tmp`,
        },
      });
      expect(fallbackUserProfile).toBe(
        String.raw`D:\Fallback\Alice\AppData\Local\Temp\bibcode-windows-release-smoke-fallbackuser.lock`,
      );

      // Fail closed on win32 when both LOCALAPPDATA and USERPROFILE are unset/empty and no explicit lockDir/tempDir is supplied.
      expect(() =>
        resolveWindowsSmokeLockPath({
          platform: "win32",
          env: { USERNAME: "MinimalUser", TEMP: String.raw`D:\Mutable\Temp` },
        }),
      ).toThrow(WindowsReleaseSmokeError);
      expect(() =>
        resolveWindowsSmokeLockPath({
          platform: "win32",
          env: { LOCALAPPDATA: "   ", USERPROFILE: "", USERNAME: "MinimalUser" },
        }),
      ).toThrow(WindowsReleaseSmokeError);

      // Explicit tempDir/lockDir on win32 and non-win32 platforms still resolve cleanly.
      expect(
        resolveWindowsSmokeLockPath({
          platform: "win32",
          tempDir: String.raw`D:\ExplicitTemp`,
          env: { USERNAME: "MinimalUser" },
        }),
      ).toBe(
        NodePath.join(
          String.raw`D:\ExplicitTemp`,
          "bibcode-windows-release-smoke-minimaluser.lock",
        ),
      );
      expect(
        resolveWindowsSmokeLockPath({
          platform: "linux",
          env: { USERNAME: "MinimalUser" },
        }),
      ).toBe(NodePath.join(NodeOS.tmpdir(), "bibcode-windows-release-smoke-minimaluser.lock"));

      const localAppData = makeTempDir("bibcode-f3-localappdata-");
      const tempA = makeTempDir("bibcode-f3-temp-a-");
      const tempB = makeTempDir("bibcode-f3-temp-b-");

      // oxlint-disable-next-line bibcode/no-global-process-runtime -- Native Windows lock path check isolates LOCALAPPDATA/TEMP/TMP and restores them in finally.
      if (process.platform === "win32") {
        // oxlint-disable-next-line bibcode/no-global-process-runtime -- Test saves and restores host env vars cleanly.
        const prevLocalAppData = process.env.LOCALAPPDATA;
        // oxlint-disable-next-line bibcode/no-global-process-runtime -- Test saves and restores host env vars cleanly.
        const prevTemp = process.env.TEMP;
        // oxlint-disable-next-line bibcode/no-global-process-runtime -- Test saves and restores host env vars cleanly.
        const prevTmp = process.env.TMP;
        let lockA: ReturnType<typeof acquireSmokeAccountLock> | undefined;
        try {
          // oxlint-disable-next-line bibcode/no-global-process-runtime -- Simulates invocation A env under the same Windows account.
          process.env.LOCALAPPDATA = localAppData;
          // oxlint-disable-next-line bibcode/no-global-process-runtime -- Simulates invocation A custom TEMP.
          process.env.TEMP = tempA;
          // oxlint-disable-next-line bibcode/no-global-process-runtime -- Simulates invocation A custom TMP.
          process.env.TMP = tempA;
          lockA = acquireSmokeAccountLock({ accountKey: "finding3-user" });
          expect(lockA.lockPath.toLowerCase()).toBe(
            NodePath.win32
              .join(localAppData, "Temp", "bibcode-windows-release-smoke-finding3-user.lock")
              .toLowerCase(),
          );

          // oxlint-disable-next-line bibcode/no-global-process-runtime -- Simulates invocation B custom TEMP while sharing LOCALAPPDATA.
          process.env.TEMP = tempB;
          // oxlint-disable-next-line bibcode/no-global-process-runtime -- Simulates invocation B custom TMP while sharing LOCALAPPDATA.
          process.env.TMP = tempB;
          expect(() => acquireSmokeAccountLock({ accountKey: "finding3-user" })).toThrow(
            /holds lock/iu,
          );
        } finally {
          lockA?.release();
          if (prevLocalAppData === undefined) {
            // oxlint-disable-next-line bibcode/no-global-process-runtime -- Restores original env.
            Reflect.deleteProperty(process.env, "LOCALAPPDATA");
          } else {
            // oxlint-disable-next-line bibcode/no-global-process-runtime -- Restores original env.
            process.env.LOCALAPPDATA = prevLocalAppData;
          }
          if (prevTemp === undefined) {
            // oxlint-disable-next-line bibcode/no-global-process-runtime -- Restores original env.
            Reflect.deleteProperty(process.env, "TEMP");
          } else {
            // oxlint-disable-next-line bibcode/no-global-process-runtime -- Restores original env.
            process.env.TEMP = prevTemp;
          }
          if (prevTmp === undefined) {
            // oxlint-disable-next-line bibcode/no-global-process-runtime -- Restores original env.
            Reflect.deleteProperty(process.env, "TMP");
          } else {
            // oxlint-disable-next-line bibcode/no-global-process-runtime -- Restores original env.
            process.env.TMP = prevTmp;
          }
        }
      }
    });

    it("[Finding 5] configures UTF-8 output encoding in runWindowsPowerShell and round-trips non-ASCII Event 1000 paths", async () => {
      let capturedArgs: ReadonlyArray<string> = [];
      const mockSpawnSync: SpawnSyncRunner = (_cmd, args) => {
        capturedArgs = args;
        return {
          status: 0,
          stdout: "ok\r\n",
          stderr: "",
          signal: null,
          output: [null, "ok\r\n", ""],
          pid: 1,
        };
      };
      runWindowsPowerShell('Write-Output "ok"', {}, { spawnSync: mockSpawnSync });
      const encIdx = capturedArgs.indexOf("-EncodedCommand");
      expect(encIdx).toBeGreaterThan(-1);
      const decodedScript = Buffer.from(capturedArgs[encIdx + 1]!, "base64").toString("utf16le");
      expect(decodedScript).toContain(
        "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
      );
      expect(decodedScript).toContain("$OutputEncoding = [System.Text.UTF8Encoding]::new($false)");

      // oxlint-disable-next-line bibcode/no-global-process-runtime -- Real UTF-8 PowerShell round-trip runs only on Windows hosts.
      if (process.platform === "win32") {
        const nonAsciiExe = String.raw`C:\smoké\bibcode-desktop.exe`;
        const echoRes = runWindowsPowerShell(`Write-Output '${nonAsciiExe}'`);
        expect(echoRes.status, echoRes.stderr).toBe(0);
        expect(echoRes.stdout.trim()).toBe(nonAsciiExe);

        const crashMs = Date.parse("2026-12-02T13:00:01.000Z");
        const crashes = await queryWindowsEvent1000Crashes({
          executable: nonAsciiExe,
          startedAtMs: crashMs - 1_000,
          exitedAtMs: crashMs + 1_000,
          graceMs: 0,
          now: () => crashMs + 1_000,
          powerShell: (_script, env) =>
            runWindowsPowerShell(
              [
                "$record = [pscustomobject]@{",
                "  timeCreatedIso = '2026-12-02T13:00:01.000Z'",
                "  providerName = 'Application Error'",
                "  exceptionCode = '0xc00000fd'",
                "  faultingProcessId = '0x1092'",
                `  faultingApplicationPath = '${nonAsciiExe}'`,
                `  message = 'Faulting application path: ${nonAsciiExe}, process id: 0x1092'`,
                "}",
                "ConvertTo-Json -InputObject @($record) -Compress -Depth 3",
              ].join("\n"),
              env,
            ),
        });
        expect(crashes).toHaveLength(1);
        expect(crashes[0]!.faultingApplicationPath).toBe(nonAsciiExe);
      }
    });

    it("[Finding 6] rejects --json-out matching --executable or targeting protected roots before launching or mutating files", async () => {
      const memFs = makeInMemorySmokeFs({
        existingPaths: new Set([
          String.raw`D:\AliasDir`,
          String.raw`D:\AliasDir\bibcode-desktop.exe`,
          String.raw`D:\SafePayload`,
          String.raw`D:\SafePayload\bibcode-desktop.exe`,
        ]),
        realpaths: new Map([
          [String.raw`D:\AliasDir`, String.raw`D:\SafePayload`],
          [
            String.raw`D:\AliasDir\bibcode-desktop.exe`,
            String.raw`D:\SafePayload\bibcode-desktop.exe`,
          ],
        ]),
      });
      const mixedEnv = normalizeWindowsEnv({
        LOCALAPPDATA: String.raw`D:\Env\Local`,
        APPDATA: String.raw`D:\Env\Roaming`,
        USERPROFILE: String.raw`D:\Env\User`,
        PROGRAMFILES: String.raw`D:\Env\ProgramFiles`,
        "ProgramFiles(x86)": String.raw`D:\Env\ProgramFiles86`,
        SYSTEMROOT: String.raw`D:\Env\Windows`,
        WINDIR: String.raw`D:\Env\Windows`,
      });
      const safeExe = String.raw`D:\SafePayload\bibcode-desktop.exe`;

      for (const badJsonOut of [
        safeExe,
        String.raw`d:\safepayload\BIBCODE-DESKTOP.EXE`,
        String.raw`D:\AliasDir\bibcode-desktop.exe`,
        String.raw`D:\AliasDir`,
        String.raw`D:\SafePayload`,
        String.raw`D:\Env\ProgramFiles\BiBCode\report.json`,
        String.raw`D:\Env\ProgramFiles86\BiBCode\report.json`,
        String.raw`D:\Env\Local\BiBCode\report.json`,
        String.raw`D:\Env\Local\Programs\BiBCode\report.json`,
        String.raw`D:\Env\Roaming\BiBCode\report.json`,
        String.raw`D:\Env\User\.bibcode\report.json`,
        String.raw`D:\Env\Windows\Temp\report.json`,
      ]) {
        expect(() =>
          validateWindowsSmokePaths(
            {
              executable: safeExe,
              bibcodeHomeParent: String.raw`D:\SafeSmoke`,
              jsonOut: badJsonOut,
            },
            { env: mixedEnv, fs: memFs, pathStyle: "win32" },
          ),
        ).toThrow(WindowsReleaseSmokeError);
      }

      // Sibling file next to --executable outside protected roots succeeds.
      const safeOk = validateWindowsSmokePaths(
        {
          executable: safeExe,
          bibcodeHomeParent: String.raw`D:\SafeSmoke`,
          jsonOut: String.raw`D:\SafePayload\smoke-report.json`,
        },
        { env: mixedEnv, fs: memFs, pathStyle: "win32" },
      );
      expect(safeOk.jsonOut).toBe(String.raw`D:\SafePayload\smoke-report.json`);

      const workDir = makeTempDir("bibcode-f6-run-");
      const exePath = NodePath.join(workDir, "bibcode-desktop.exe");
      NodeFS.writeFileSync(exePath, "ORIGINAL-BINARY-BYTES", "utf8");
      const sha = NodeCrypto.createHash("sha256").update("ORIGINAL-BINARY-BYTES").digest("hex");
      let preLaunchCalled = 0;

      const badTargets =
        HOST_PATH_STYLE === "win32"
          ? [exePath, exePath.toUpperCase(), workDir]
          : [exePath, workDir];
      for (const badTarget of badTargets) {
        await expect(
          runWindowsReleaseSmoke(
            {
              executable: exePath,
              expectedSha256: sha,
              allowElevatedFirewall: false,
              allowLiveWsl: false,
              timeoutMs: 10_000,
              jsonOut: badTarget,
              bibcodeHomeParent: makeTempDir("bibcode-f6-home-"),
            },
            {
              platform: "win32",
              pathStyle: HOST_PATH_STYLE,
              lockDir: makeTempDir("bibcode-f6-lock-"),
              assertNoRunning: () => {
                preLaunchCalled += 1;
              },
              launchDesktop: async () => {
                preLaunchCalled += 1;
                throw new Error("launchDesktop must not run when --json-out is invalid");
              },
            },
          ),
        ).rejects.toThrow(WindowsReleaseSmokeError);
      }

      expect(preLaunchCalled).toBe(0);
      expect(NodeFS.readFileSync(exePath, "utf8")).toBe("ORIGINAL-BINARY-BYTES");
    });

    it("[Finding 7] emits full failure report JSON to stdout and exit code 1 even without --json-out", async () => {
      const workDir = makeTempDir("bibcode-f7-");
      const lockDir = makeTempDir("bibcode-f7-lock-");
      const exePath = NodePath.join(workDir, "bibcode-desktop.exe");
      NodeFS.writeFileSync(exePath, "smoke-bin", "utf8");
      const sha = NodeCrypto.createHash("sha256").update("smoke-bin").digest("hex");
      const rawRealExe =
        HOST_PATH_STYLE === "win32"
          ? NodeFS.realpathSync.native(exePath)
          : NodeFS.realpathSync(exePath);
      const expectedCanonicalExe =
        HOST_PATH_STYLE === "win32"
          ? NodePath.win32.resolve(rawRealExe.replace(/^\\\\\?\\/, "").replaceAll("/", "\\"))
          : NodePath.posix.resolve(rawRealExe);

      const dom = createFakeDomHarness();
      const driver = makeDomBackedDriver(async <_T = unknown>() => {
        throw new Error("forced scenario failure");
      });

      const runArgs = parseWindowsReleaseSmokeArgs([
        "--executable",
        exePath,
        "--expected-sha256",
        sha,
        "--bibcode-home",
        makeTempDir("bibcode-f7-home-"),
      ]);

      // Direct runWindowsReleaseSmokeCli test on failed scenario without --json-out
      const cliOut: string[] = [];
      const cliErr: string[] = [];
      const exitCode = await runWindowsReleaseSmokeCli(["--executable", exePath], {
        stdout: (line) => {
          cliOut.push(line);
        },
        stderr: (line) => {
          cliErr.push(line);
        },
        runSmoke: async () => {
          dom.body.appendChild(dom.el({ tag: "div" }));
          return await runWindowsReleaseSmoke(runArgs, {
            platform: "win32",
            pathStyle: HOST_PATH_STYLE,
            lockDir,
            accountKey: "f7-user",
            assertNoRunning: () => undefined,
            snapshotDeepLink: () => () => undefined,
            powerShell: () => ({ status: 0, stdout: "[]", stderr: "" }),
            launchDesktop: async () => ({
              pid: 9911,
              cdpPort: 9912,
              backendPort: 49913,
              startedAtMs: 1_000,
              target: {
                id: "main",
                type: "page",
                title: "BiBCode",
                url: "http://tauri.localhost/",
                webSocketDebuggerUrl: "ws://127.0.0.1:9912/devtools/page/main",
              },
              driver,
              getExitInfo: () => ({ exited: false, code: null, signal: null, exitedAtMs: null }),
              waitForExit: async () => ({ code: 0, signal: null, exitedAtMs: 2_000 }),
              shutdown: async () => ({ exitCode: 0, exitedAtMs: 2_000 }),
              dispose: async () => undefined,
            }),
            queryEvent1000: async () => [],
          });
        },
      });
      expect(exitCode).toBe(1);
      expect(cliErr.join("\n")).toContain("[smoke-windows-release]");
      expect(cliOut.length).toBe(1);
      const cliParsed = JSON.parse(cliOut[0]!) as {
        passed: boolean;
        executable: string;
        cleanShutdown: { passed: boolean };
        scenarios: ReadonlyArray<{ id: string; status: string }>;
      };
      expect(cliParsed.passed).toBe(false);
      expect(cliParsed.executable).toBe(expectedCanonicalExe);
      expect(cliParsed.cleanShutdown.passed).toBe(true);
      expect(cliParsed.scenarios.length).toBeGreaterThan(0);

      // Shutdown failure also prints full failure report JSON and exits 1
      const shutdownOut: string[] = [];
      const shutdownErr: string[] = [];
      const shutdownCode = await runWindowsReleaseSmokeCli(["--executable", exePath], {
        stdout: (line) => {
          shutdownOut.push(line);
        },
        stderr: (line) => {
          shutdownErr.push(line);
        },
        runSmoke: async () => {
          dom.body.replaceChildren();
          return await runWindowsReleaseSmoke(runArgs, {
            platform: "win32",
            pathStyle: HOST_PATH_STYLE,
            lockDir,
            accountKey: "f7-shutdown-user",
            assertNoRunning: () => undefined,
            snapshotDeepLink: () => () => undefined,
            powerShell: () => ({ status: 0, stdout: "[]", stderr: "" }),
            launchDesktop: async () => ({
              pid: 9912,
              cdpPort: 9913,
              backendPort: 49914,
              startedAtMs: 1_000,
              target: {
                id: "main",
                type: "page",
                title: "BiBCode",
                url: "http://tauri.localhost/",
                webSocketDebuggerUrl: "ws://127.0.0.1:9913/devtools/page/main",
              },
              driver: makeDomBackedDriver(async <T = unknown>() => ({}) as T),
              getExitInfo: () => ({ exited: false, code: null, signal: null, exitedAtMs: null }),
              waitForExit: async () => ({ code: 1, signal: null, exitedAtMs: 2_000 }),
              shutdown: async () => {
                throw new WindowsReleaseSmokeError("WM_CLOSE timed out");
              },
              dispose: async () => undefined,
            }),
            queryEvent1000: async () => [],
          });
        },
      });
      expect(shutdownCode).toBe(1);
      expect(shutdownErr.join("\n")).toContain("[smoke-windows-release]");
      expect(shutdownOut.length).toBe(1);
      const shutdownParsed = JSON.parse(shutdownOut[0]!) as {
        passed: boolean;
        executable: string;
        cleanShutdown: { passed: boolean };
      };
      expect(shutdownParsed.passed).toBe(false);
      expect(shutdownParsed.executable).toBe(expectedCanonicalExe);
      expect(shutdownParsed.cleanShutdown.passed).toBe(false);

      // Also verify runWindowsReleaseSmokeMain delegates cleanly to runWindowsReleaseSmokeCli
      const stdoutLines: string[] = [];
      const stderrLines: string[] = [];
      const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
        stdoutLines.push(args.map((a) => String(a)).join(" "));
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
        stderrLines.push(args.map((a) => String(a)).join(" "));
      });
      // oxlint-disable-next-line bibcode/no-global-process-runtime -- Restores process.exitCode after exercising CLI entry.
      const prevExitCode = process.exitCode;
      try {
        // oxlint-disable-next-line bibcode/no-global-process-runtime -- Resets process.exitCode before exercising CLI entry.
        process.exitCode = undefined;
        await runWindowsReleaseSmokeMain(true, ["--executable", exePath], {
          runSmoke: async () => {
            throw new WindowsReleaseSmokeError("pre-launch failure");
          },
        });
        // oxlint-disable-next-line bibcode/no-global-process-runtime -- Reads CLI exit code after runWindowsReleaseSmokeMain.
        expect(process.exitCode).toBe(1);
        expect(stdoutLines).toEqual([]);
        expect(stderrLines.join("\n")).toContain("pre-launch failure");
      } finally {
        // oxlint-disable-next-line bibcode/no-global-process-runtime -- Restores original exitCode.
        process.exitCode = prevExitCode;
        logSpy.mockRestore();
        errorSpy.mockRestore();
      }
    });
  });

  describe("R1 review findings (codex #1, #10)", () => {
    it("[R1 | codex #1] rejects --json-out sharing file identity (hard link) with --executable via real hard link and stat injection", async () => {
      const workDir = makeTempDir("bibcode-r1-hardlink-");
      const exePath = NodePath.join(workDir, "bibcode-desktop.exe");
      const hardLinkedJsonOut = NodePath.join(workDir, "hardlinked-report.json");
      NodeFS.writeFileSync(exePath, "ORIGINAL-BINARY-BYTES", "utf8");
      NodeFS.linkSync(exePath, hardLinkedJsonOut);
      const sha = NodeCrypto.createHash("sha256").update("ORIGINAL-BINARY-BYTES").digest("hex");
      const hostEnv =
        HOST_PATH_STYLE === "win32"
          ? normalizeWindowsEnv({
              LOCALAPPDATA: makeTempDir("bibcode-r1-local-"),
              USERPROFILE: makeTempDir("bibcode-r1-user-"),
              USERNAME: "r1user",
            })
          : { HOME: makeTempDir("bibcode-r1-home-"), USER: "r1user" };

      expect(() =>
        validateWindowsSmokePaths(
          {
            executable: exePath,
            bibcodeHomeParent: workDir,
            jsonOut: hardLinkedJsonOut,
          },
          { env: hostEnv, pathStyle: HOST_PATH_STYLE },
        ),
      ).toThrow(WindowsReleaseSmokeError);

      let preLaunchCalled = 0;
      await expect(
        runWindowsReleaseSmoke(
          {
            executable: exePath,
            expectedSha256: sha,
            bibcodeHomeParent: makeTempDir("bibcode-r1-home-parent-"),
            jsonOut: hardLinkedJsonOut,
            allowElevatedFirewall: false,
            allowLiveWsl: false,
            timeoutMs: 10_000,
          },
          {
            platform: "win32",
            pathStyle: HOST_PATH_STYLE,
            lockDir: makeTempDir("bibcode-r1-lock-"),
            assertNoRunning: () => {
              preLaunchCalled += 1;
            },
            launchDesktop: async () => {
              preLaunchCalled += 1;
              throw new Error("launchDesktop must not run on hard-linked --json-out");
            },
          },
        ),
      ).rejects.toThrow(WindowsReleaseSmokeError);
      expect(preLaunchCalled).toBe(0);
      expect(NodeFS.readFileSync(exePath, "utf8")).toBe("ORIGINAL-BINARY-BYTES");

      // Also verify injected statSync detection for virtual win32 paths.
      const statMemFs: SmokePathFs = {
        ...makeInMemorySmokeFs({
          existingPaths: new Set([
            String.raw`D:\SafePayload\bibcode-desktop.exe`,
            String.raw`D:\Reports\alias-report.json`,
            String.raw`D:\Reports\separate-report.json`,
          ]),
        }),
        statSync: (target: string) => {
          if (
            target === String.raw`D:\SafePayload\bibcode-desktop.exe` ||
            target === String.raw`D:\Reports\alias-report.json`
          ) {
            return { dev: 77n, ino: 9001n };
          }
          if (target === String.raw`D:\Reports\separate-report.json`) {
            return { dev: 77n, ino: 9002n };
          }
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
      };
      const winEnv = normalizeWindowsEnv({
        LOCALAPPDATA: String.raw`D:\Env\Local`,
        USERPROFILE: String.raw`D:\Env\User`,
        USERNAME: "r1user",
      });
      expect(() =>
        validateWindowsSmokePaths(
          {
            executable: String.raw`D:\SafePayload\bibcode-desktop.exe`,
            bibcodeHomeParent: String.raw`D:\SafeSmoke`,
            jsonOut: String.raw`D:\Reports\alias-report.json`,
          },
          { env: winEnv, fs: statMemFs, pathStyle: "win32" },
        ),
      ).toThrow(WindowsReleaseSmokeError);
      const distinct = validateWindowsSmokePaths(
        {
          executable: String.raw`D:\SafePayload\bibcode-desktop.exe`,
          bibcodeHomeParent: String.raw`D:\SafeSmoke`,
          jsonOut: String.raw`D:\Reports\separate-report.json`,
        },
        { env: winEnv, fs: statMemFs, pathStyle: "win32" },
      );
      expect(distinct.jsonOut).toBe(String.raw`D:\Reports\separate-report.json`);
    });

    it("[R1 | codex #1] publishes --json-out atomically so racing hard links never truncate --executable and temp files are cleaned on error", async () => {
      const makePassingDriver = (): BoundedCdpDriver => ({
        page: {} as never,
        send: vi.fn(async <T = unknown>() => ({}) as T) as BoundedCdpDriver["send"],
        click: vi.fn(async () => undefined),
        typeCharacter: vi.fn(async () => undefined),
        pressKey: vi.fn(async () => undefined),
        close: vi.fn(),
        waitFor: vi.fn(async () => Date.now()),
        evaluate: vi.fn(async <T = unknown>(expr: string): Promise<T> => {
          if (expr.includes("openShareThisHost")) {
            return {
              settled: true,
              addressOptions: ["192.168.1.50"],
              exposureText: "Limited to this machine.",
            } as T;
          }
          if (expr.includes("submitManualSsh")) {
            return {
              errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
              dialogClosed: false,
            } as T;
          }
          if (expr.includes("discoverSshHosts")) {
            return { settled: true, hostCount: 0 } as T;
          }
          if (expr.includes("inspectWslSettings")) {
            return {
              settled: true,
              available: true,
              selectedValue: "Off",
              statusText: "WSL backend",
            } as T;
          }
          return true as T;
        }) as BoundedCdpDriver["evaluate"],
      });

      const workDir = makeTempDir("bibcode-r1-atomic-");
      const outDir = makeTempDir("bibcode-r1-out-");
      const exePath = NodePath.join(workDir, "bibcode-desktop.exe");
      const jsonOutPath = NodePath.join(outDir, "smoke-report.json");
      NodeFS.writeFileSync(exePath, "ORIGINAL-BINARY-BYTES", "utf8");
      const sha = NodeCrypto.createHash("sha256").update("ORIGINAL-BINARY-BYTES").digest("hex");
      const driver = makePassingDriver();

      const report = await runWindowsReleaseSmoke(
        {
          executable: exePath,
          expectedSha256: sha,
          bibcodeHomeParent: makeTempDir("bibcode-r1-atomic-home-"),
          jsonOut: jsonOutPath,
          allowElevatedFirewall: false,
          allowLiveWsl: false,
          timeoutMs: 10_000,
        },
        {
          platform: "win32",
          pathStyle: HOST_PATH_STYLE,
          lockDir: makeTempDir("bibcode-r1-atomic-lock-"),
          accountKey: "r1-atomic-user",
          assertNoRunning: () => undefined,
          snapshotDeepLink: () => () => undefined,
          powerShell: () => ({ status: 0, stdout: "[]", stderr: "" }),
          launchDesktop: async () => {
            // Simulate a TOCTOU racing hard link created after pre-launch validation.
            NodeFS.linkSync(exePath, jsonOutPath);
            return {
              pid: 9921,
              cdpPort: 9922,
              startedAtMs: 1_000,
              target: {
                id: "main",
                type: "page",
                title: "BiBCode",
                url: "http://tauri.localhost/",
                webSocketDebuggerUrl: "ws://127.0.0.1:9922/devtools/page/main",
              },
              driver,
              getExitInfo: () => ({ exited: false, code: null, signal: null, exitedAtMs: null }),
              waitForExit: async () => ({ code: 0, signal: null, exitedAtMs: 2_000 }),
              shutdown: async () => ({ exitCode: 0, exitedAtMs: 2_000 }),
              dispose: async () => undefined,
            };
          },
          queryEvent1000: async () => [],
        },
      );

      expect(report.passed).toBe(true);
      expect(NodeFS.readFileSync(exePath, "utf8")).toBe("ORIGINAL-BINARY-BYTES");
      const written = JSON.parse(NodeFS.readFileSync(jsonOutPath, "utf8")) as { passed: boolean };
      expect(written.passed).toBe(true);
      expect(NodeFS.readdirSync(outDir)).toEqual(["smoke-report.json"]);

      // Also verify temp file cleanup when renameSync fails (target replaced mid-run by a non-empty directory).
      const failDir = makeTempDir("bibcode-r1-atomic-fail-");
      const badJsonOutPath = NodePath.join(failDir, "blocked-report.json");
      const failDriver = makePassingDriver();
      await expect(
        runWindowsReleaseSmoke(
          {
            executable: exePath,
            expectedSha256: sha,
            bibcodeHomeParent: makeTempDir("bibcode-r1-atomic-fail-home-"),
            jsonOut: badJsonOutPath,
            allowElevatedFirewall: false,
            allowLiveWsl: false,
            timeoutMs: 10_000,
          },
          {
            platform: "win32",
            pathStyle: HOST_PATH_STYLE,
            lockDir: makeTempDir("bibcode-r1-atomic-fail-lock-"),
            accountKey: "r1-atomic-fail-user",
            assertNoRunning: () => undefined,
            snapshotDeepLink: () => () => undefined,
            powerShell: () => ({ status: 0, stdout: "[]", stderr: "" }),
            launchDesktop: async () => {
              NodeFS.mkdirSync(NodePath.join(badJsonOutPath, "nested"), { recursive: true });
              return {
                pid: 9923,
                cdpPort: 9924,
                startedAtMs: 1_000,
                target: {
                  id: "main",
                  type: "page",
                  title: "BiBCode",
                  url: "http://tauri.localhost/",
                  webSocketDebuggerUrl: "ws://127.0.0.1:9924/devtools/page/main",
                },
                driver: failDriver,
                getExitInfo: () => ({ exited: false, code: null, signal: null, exitedAtMs: null }),
                waitForExit: async () => ({ code: 0, signal: null, exitedAtMs: 2_000 }),
                shutdown: async () => ({ exitCode: 0, exitedAtMs: 2_000 }),
                dispose: async () => undefined,
              };
            },
            queryEvent1000: async () => [],
          },
        ),
      ).rejects.toThrow(/jsonOut/i);
      expect(NodeFS.readdirSync(failDir)).toEqual(["blocked-report.json"]);
    });

    it("[R1 | codex #10] rejects --json-out colliding with resolved smoke account lock path or .recover sibling", () => {
      const memFs = makeInMemorySmokeFs({
        existingPaths: new Set([String.raw`D:\LinkLocal`, String.raw`D:\RealLocal`]),
        realpaths: new Map([[String.raw`D:\LinkLocal`, String.raw`D:\RealLocal`]]),
      });
      const envLocal = normalizeWindowsEnv({
        LOCALAPPDATA: String.raw`D:\LinkLocal`,
        USERPROFILE: String.raw`D:\Env\User`,
        USERNAME: "LockUser",
      });
      const safeExe = String.raw`D:\SafePayload\bibcode-desktop.exe`;

      for (const badLockTarget of [
        String.raw`D:\LinkLocal\Temp\bibcode-windows-release-smoke-lockuser.lock`,
        String.raw`d:\reallocal\temp\BIBCODE-WINDOWS-RELEASE-SMOKE-LOCKUSER.LOCK`,
        String.raw`D:\RealLocal\Temp\..\Temp\bibcode-windows-release-smoke-lockuser.lock.recover`,
      ]) {
        expect(() =>
          validateWindowsSmokePaths(
            {
              executable: safeExe,
              bibcodeHomeParent: String.raw`D:\SafeSmoke`,
              jsonOut: badLockTarget,
            },
            { env: envLocal, fs: memFs, pathStyle: "win32" },
          ),
        ).toThrow(WindowsReleaseSmokeError);
      }

      // USERPROFILE fallback lock path + .recover sibling must also be rejected when LOCALAPPDATA is unset.
      const envProfileOnly = normalizeWindowsEnv({
        USERPROFILE: String.raw`D:\Env\User`,
        USERNAME: "LockUser",
      });
      for (const badProfileTarget of [
        String.raw`D:\Env\User\AppData\Local\Temp\bibcode-windows-release-smoke-lockuser.lock`,
        String.raw`D:\Env\User\AppData\Local\Temp\bibcode-windows-release-smoke-lockuser.lock.recover`,
      ]) {
        expect(() =>
          validateWindowsSmokePaths(
            {
              executable: safeExe,
              bibcodeHomeParent: String.raw`D:\SafeSmoke`,
              jsonOut: badProfileTarget,
            },
            { env: envProfileOnly, fs: memFs, pathStyle: "win32" },
          ),
        ).toThrow(WindowsReleaseSmokeError);
      }

      // Non-colliding sibling file in the same Temp directory remains allowed.
      const ok = validateWindowsSmokePaths(
        {
          executable: safeExe,
          bibcodeHomeParent: String.raw`D:\SafeSmoke`,
          jsonOut: String.raw`D:\RealLocal\Temp\smoke-report.json`,
        },
        { env: envLocal, fs: memFs, pathStyle: "win32" },
      );
      expect(ok.jsonOut).toBe(String.raw`D:\RealLocal\Temp\smoke-report.json`);
    });
  });

  describe("R2 review findings (codex #7)", () => {
    it("[R2 | codex #7] writes --json-out atomically even when the target basename is 215+ characters", async () => {
      const workDir = makeTempDir("r2-long-exe-");
      const outDir = makeTempDir("r2-");
      const exePath = NodePath.join(workDir, "bibcode-desktop.exe");
      const longBaseName = `${"r".repeat(215)}.json`;
      expect(longBaseName.length).toBe(220);
      const longJsonOutPath = NodePath.join(outDir, longBaseName);
      NodeFS.writeFileSync(exePath, "LONG-BASENAME-BINARY", "utf8");
      const sha = NodeCrypto.createHash("sha256").update("LONG-BASENAME-BINARY").digest("hex");

      const driver: BoundedCdpDriver = {
        page: {} as never,
        send: vi.fn(async <T = unknown>() => ({}) as T) as BoundedCdpDriver["send"],
        click: vi.fn(async () => undefined),
        typeCharacter: vi.fn(async () => undefined),
        pressKey: vi.fn(async () => undefined),
        close: vi.fn(),
        waitFor: vi.fn(async () => Date.now()),
        evaluate: vi.fn(async <T = unknown>(expr: string): Promise<T> => {
          if (expr.includes("openShareThisHost")) {
            return {
              settled: true,
              addressOptions: ["192.168.1.50"],
              exposureText: "Limited to this machine.",
            } as T;
          }
          if (expr.includes("submitManualSsh")) {
            return {
              errorText: "Failed to connect SSH host: Connection refused (os error 10061)",
              dialogClosed: false,
            } as T;
          }
          if (expr.includes("discoverSshHosts")) {
            return { settled: true, hostCount: 0 } as T;
          }
          if (expr.includes("inspectWslSettings")) {
            return {
              settled: true,
              available: true,
              selectedValue: "Off",
              statusText: "WSL backend",
            } as T;
          }
          return true as T;
        }) as BoundedCdpDriver["evaluate"],
      };

      const report = await runWindowsReleaseSmoke(
        {
          executable: exePath,
          expectedSha256: sha,
          bibcodeHomeParent: makeTempDir("r2-long-home-"),
          jsonOut: longJsonOutPath,
          allowElevatedFirewall: false,
          allowLiveWsl: false,
          timeoutMs: 10_000,
        },
        {
          platform: "win32",
          pathStyle: HOST_PATH_STYLE,
          lockDir: makeTempDir("r2-long-lock-"),
          accountKey: "r2-long-user",
          assertNoRunning: () => undefined,
          snapshotDeepLink: () => () => undefined,
          powerShell: () => ({ status: 0, stdout: "[]", stderr: "" }),
          launchDesktop: async () => ({
            pid: 9931,
            cdpPort: 9932,
            startedAtMs: 1_000,
            target: {
              id: "main",
              type: "page",
              title: "BiBCode",
              url: "http://tauri.localhost/",
              webSocketDebuggerUrl: "ws://127.0.0.1:9932/devtools/page/main",
            },
            driver,
            getExitInfo: () => ({ exited: false, code: null, signal: null, exitedAtMs: null }),
            waitForExit: async () => ({ code: 0, signal: null, exitedAtMs: 2_000 }),
            shutdown: async () => ({ exitCode: 0, exitedAtMs: 2_000 }),
            dispose: async () => undefined,
          }),
          queryEvent1000: async () => [],
        },
      );

      expect(report.passed).toBe(true);
      const written = JSON.parse(NodeFS.readFileSync(longJsonOutPath, "utf8")) as {
        passed: boolean;
      };
      expect(written.passed).toBe(true);
      expect(NodeFS.readdirSync(outDir)).toEqual([longBaseName]);
    });
  });
});
