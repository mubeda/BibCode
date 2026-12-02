// @effect-diagnostics nodeBuiltinImport:off - Tests exercise Node filesystem/temp isolation for the Windows smoke script.
// @effect-diagnostics globalDate:off - Tests mock CDP waitFor timestamps.
// @effect-diagnostics globalTimers:off - Tests schedule bounded async signal and DOM transitions.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeNet from "node:net";
import * as NodeVM from "node:vm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  WindowsReleaseSmokeError,
  acquireSmokeAccountLock,
  assertNoRunningDesktopInstance,
  assertSafeIsolatedSmokePaths,
  connectBoundedCdpPage,
  discoverOwnedWebView2CdpTarget,
  launchIsolatedShippedDesktop,
  parseWindowsReleaseSmokeArgs,
  queryWindowsEvent1000Crashes,
  requestCleanDesktopShutdown,
  runWhoamiGroupsDefault,
  runWindowsPowerShell,
  runWindowsReg,
  runWindowsReleaseSmoke,
  runWindowsReleaseSmokeScenarios,
  runWslDefault,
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
      const fakeChild = {
        pid: 7777,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        once: vi.fn(),
        removeListener: vi.fn(),
        stdout: null,
        stderr: null,
      };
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
        // Query 1: preflight absent; Query 2: post-generate verify; Query 3: pre-revoke ownership check!
        if (queryCalls >= 3) {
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
        cwd: String.raw`C:\ci-build`,
        env: {},
        fileExists: (candidate) => candidate === linuxBin,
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
            launchDesktop: async () => ({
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
                exited: false,
                code: null,
                signal: null,
                exitedAtMs: null,
              }),
              waitForExit: async () => ({
                code: -1073741571,
                signal: null,
                exitedAtMs: 2_000,
              }),
              shutdown: async () => {
                throw new WindowsReleaseSmokeError(
                  "Desktop exited non-zero during WM_CLOSE shutdown (code=-1073741571 / 0xc00000fd).",
                );
              },
              dispose: async () => undefined,
            }),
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
        this.children = [];
        this.onMutate();
      }

      get innerText(): string {
        return this.textContent;
      }

      appendChild(child: FakeDomNode): void {
        child.parentElement = this;
        this.children.push(child);
        this.onMutate();
      }

      replaceChildren(...next: FakeDomNode[]): void {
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
      const childEnv = { BIBCODE_HOME: String.raw`C:\smoke\bibcode-home` };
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
                    text: "Run both backends",
                    onClick: () => {
                      dom.body.appendChild(
                        dom.el({ tag: "input", attrs: { "aria-label": "Run WSL only" } }),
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
        stepTimeoutMs: 250,
        cwd: String.raw`C:\ci-build`,
        env: {},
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
                    text: "Run both backends",
                    onClick: () => {
                      exactDom.body.appendChild(
                        exactDom.el({
                          tag: "input",
                          attrs: { "aria-label": "Run WSL only", type: "radio" },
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
          launchDesktop: async (paths) => ({
            pid: 9040,
            cdpPort: 9455,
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
          if (queryCount === 1) return { status: 0, stdout: "[]", stderr: "" };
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
          if (deniedQueryIdx === 1) return { status: 0, stdout: "[]", stderr: "" };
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
      const raceRefresh = raceDom.el({
        tag: "button",
        text: "Refresh",
        onClick: () => {
          raceErr.textContent = "";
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
});
