// @effect-diagnostics nodeBuiltinImport:off - Tests exercise Node filesystem/temp isolation for the Windows smoke script.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeNet from "node:net";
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
  snapshotAndRestoreDeepLinkHandler,
  verifyExecutableSha256,
} from "./smoke-windows-release.ts";

const VALID_EXE = String.raw`C:\ci-build\target\release\bibcode-desktop.exe`;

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
  });

  describe("assertSafeIsolatedSmokePaths", () => {
    const fakeEnv = {
      USERPROFILE: String.raw`C:\Users\test-user`,
      LOCALAPPDATA: String.raw`C:\Users\test-user\AppData\Local`,
      APPDATA: String.raw`C:\Users\test-user\AppData\Roaming`,
    };

    it("rejects installed executable locations", () => {
      for (const badExe of [
        String.raw`C:\Program Files\BiBCode\bibcode-desktop.exe`,
        String.raw`C:\Program Files (x86)\BiBCode\bibcode-desktop.exe`,
        String.raw`C:\Users\test-user\AppData\Local\BiBCode\bibcode-desktop.exe`,
        String.raw`C:\Users\test-user\AppData\Local\Programs\BiBCode\bibcode-desktop.exe`,
        String.raw`C:\Windows\System32\bibcode-desktop.exe`,
      ]) {
        expect(() =>
          assertSafeIsolatedSmokePaths(
            { executable: badExe, bibcodeHomeParent: makeTempDir() },
            { env: fakeEnv, homedir: fakeEnv.USERPROFILE },
          ),
        ).toThrow(WindowsReleaseSmokeError);
      }
    });

    it("rejects default user profile roots for --bibcode-home", () => {
      for (const badHome of [
        String.raw`C:\Users\test-user\.bibcode`,
        String.raw`C:\Users\test-user\.bibcode\nested`,
        String.raw`C:\Users\test-user\AppData\Local\BiBCode`,
        String.raw`C:\Users\test-user\AppData\Roaming\BiBCode`,
      ]) {
        expect(() =>
          assertSafeIsolatedSmokePaths(
            { executable: VALID_EXE, bibcodeHomeParent: badHome },
            { env: fakeEnv, homedir: fakeEnv.USERPROFILE },
          ),
        ).toThrow(WindowsReleaseSmokeError);
      }
    });

    it("creates a fresh invocation-owned child dir and deletes ONLY that child dir on teardown", () => {
      const parentDir = makeTempDir("bibcode-parent-");
      const siblingFile = NodePath.join(parentDir, "keep-me.txt");
      NodeFS.writeFileSync(siblingFile, "preserve");

      const isolated = assertSafeIsolatedSmokePaths(
        { executable: VALID_EXE, bibcodeHomeParent: parentDir, runId: "run-123" },
        { env: fakeEnv, homedir: fakeEnv.USERPROFILE },
      );

      expect(isolated.runRoot).toBe(NodePath.join(parentDir, "bibcode-smoke-run-123"));
      expect(isolated.bibcodeHome.startsWith(isolated.runRoot)).toBe(true);
      expect(isolated.webview2UserDataDir.startsWith(isolated.runRoot)).toBe(true);
      expect(NodeFS.existsSync(isolated.bibcodeHome)).toBe(true);
      expect(NodeFS.existsSync(isolated.webview2UserDataDir)).toBe(true);

      isolated.cleanup();
      expect(NodeFS.existsSync(isolated.runRoot)).toBe(false);
      expect(NodeFS.existsSync(siblingFile)).toBe(true);
      expect(NodeFS.existsSync(parentDir)).toBe(true);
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
    });
  });

  describe("snapshotAndRestoreDeepLinkHandler", () => {
    it("snapshots an existing HKCU\\Software\\Classes\\bibcode key and restores it", () => {
      const dir = makeTempDir("bibcode-reg-");
      const snapshotPath = NodePath.join(dir, "bibcode-deeplink.reg");
      const calls: Array<ReadonlyArray<string>> = [];
      const runReg = vi.fn((args: ReadonlyArray<string>) => {
        calls.push(args);
        if (args[0] === "export") {
          NodeFS.writeFileSync(args[2]!, "Windows Registry Editor Version 5.00\r\n");
        }
        return { status: 0, stdout: "HKEY_CURRENT_USER\\Software\\Classes\\bibcode", stderr: "" };
      });

      const restore = snapshotAndRestoreDeepLinkHandler({ snapshotPath, runReg });
      expect(calls[0]).toEqual(["query", String.raw`HKCU\Software\Classes\bibcode`]);
      expect(calls[1]).toEqual([
        "export",
        String.raw`HKCU\Software\Classes\bibcode`,
        snapshotPath,
        "/y",
      ]);

      restore();
      expect(calls[2]).toEqual(["delete", String.raw`HKCU\Software\Classes\bibcode`, "/f"]);
      expect(calls[3]).toEqual(["import", snapshotPath]);
      expect(NodeFS.existsSync(snapshotPath)).toBe(false);
    });

    it("deletes any newly created handler on restore when the key was originally absent", () => {
      const dir = makeTempDir("bibcode-reg-absent-");
      const snapshotPath = NodePath.join(dir, "bibcode-deeplink.reg");
      const calls: Array<ReadonlyArray<string>> = [];
      const runReg = vi.fn((args: ReadonlyArray<string>) => {
        calls.push(args);
        if (args[0] === "query") {
          return {
            status: 1,
            stdout: "",
            stderr: "ERROR: The system was unable to find the specified registry key or value.",
          };
        }
        return { status: 0, stdout: "", stderr: "" };
      });

      const restore = snapshotAndRestoreDeepLinkHandler({ snapshotPath, runReg });
      restore();

      expect(calls).toEqual([
        ["query", String.raw`HKCU\Software\Classes\bibcode`],
        ["delete", String.raw`HKCU\Software\Classes\bibcode`, "/f"],
      ]);
    });

    it("fails closed if reg query fails with an unexpected error", () => {
      const dir = makeTempDir("bibcode-reg-err-");
      expect(() =>
        snapshotAndRestoreDeepLinkHandler({
          snapshotPath: NodePath.join(dir, "bibcode-deeplink.reg"),
          runReg: () => ({ status: 5, stdout: "", stderr: "ERROR: Access is denied." }),
        }),
      ).toThrow(WindowsReleaseSmokeError);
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
});
