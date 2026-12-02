#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off - Windows smoke CLI manages host processes, files, and registry directly.
// @effect-diagnostics globalConsole:off - Standalone smoke CLI prints diagnostic output and JSON summaries.
// @effect-diagnostics globalFetch:off - DevTools target discovery queries loopback HTTP.
// @effect-diagnostics globalTimers:off - Bounded deadlines own explicit timers and cleanup.
// @effect-diagnostics globalDate:off - Event Log windows and smoke timestamps use wall-clock time.

import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";

import { CdpPage } from "./lib/cdp.ts";
import { normalizeWindowsProgramPath } from "./remove-test-firewall-rules.ts";

export class WindowsReleaseSmokeError extends Error {
  override readonly name = "WindowsReleaseSmokeError";
}

export interface WindowsReleaseSmokeArgs {
  readonly executable: string;
  readonly expectedSha256?: string;
  readonly bibcodeHomeParent?: string;
  readonly cdpPort?: number;
  readonly timeoutMs: number;
  readonly allowElevatedFirewall: boolean;
  readonly allowLiveWsl: boolean;
  readonly jsonOut?: string;
}

export interface CommandExecResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type PowerShellRunner = (
  script: string,
  env?: Readonly<Record<string, string>>,
) => CommandExecResult;

export type RegRunner = (args: ReadonlyArray<string>) => CommandExecResult;

const DEFAULT_TIMEOUT_MS = 90_000;
const DEEP_LINK_REGISTRY_KEY = String.raw`HKCU\Software\Classes\bibcode`;

const INSTALLED_EXECUTABLE_PATTERNS: ReadonlyArray<RegExp> = [
  /^[a-z]:\\program files( \(x86\))?\\/i,
  /^[a-z]:\\users\\[^\\]+\\appdata\\local\\bibcode(\\|$)/i,
  /^[a-z]:\\users\\[^\\]+\\appdata\\local\\programs(\\|$)/i,
  /^[a-z]:\\windows\\/i,
];

const DEFAULT_PROFILE_PATTERNS: ReadonlyArray<RegExp> = [
  /^[a-z]:\\users\\[^\\]+\\\.bibcode(\\|$)/i,
  /^[a-z]:\\users\\[^\\]+\\appdata\\local\\bibcode(\\|$)/i,
  /^[a-z]:\\users\\[^\\]+\\appdata\\roaming\\bibcode(\\|$)/i,
];

function isWindowsDriveAbsolute(value: string): boolean {
  const cleaned = value
    .trim()
    .replace(/^\\\\\?\\/, "")
    .replaceAll("/", "\\");
  return /^[a-z]:\\/i.test(cleaned);
}

function isSameOrDescendantPath(candidateNormalized: string, rootNormalized: string): boolean {
  return (
    candidateNormalized === rootNormalized || candidateNormalized.startsWith(`${rootNormalized}\\`)
  );
}

export function runWindowsPowerShell(
  script: string,
  env: Readonly<Record<string, string>> = {},
): CommandExecResult {
  const result = NodeChildProcess.spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    {
      encoding: "utf8",
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  if (result.error) throw result.error;
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

export function runWindowsReg(args: ReadonlyArray<string>): CommandExecResult {
  const result = NodeChildProcess.spawnSync("reg.exe", [...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error) throw result.error;
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

export function parseWindowsReleaseSmokeArgs(argv: ReadonlyArray<string>): WindowsReleaseSmokeArgs {
  let values: Record<string, unknown>;
  try {
    ({ values } = NodeUtil.parseArgs({
      args: [...argv],
      allowPositionals: false,
      strict: true,
      options: {
        executable: { type: "string" },
        "expected-sha256": { type: "string" },
        "bibcode-home": { type: "string" },
        "cdp-port": { type: "string" },
        "timeout-ms": { type: "string" },
        "allow-elevated-firewall": { type: "boolean", default: false },
        "allow-live-wsl": { type: "boolean", default: false },
        "json-out": { type: "string" },
      },
    }));
  } catch (error) {
    throw new WindowsReleaseSmokeError(error instanceof Error ? error.message : String(error));
  }

  const executable = typeof values.executable === "string" ? values.executable.trim() : "";
  if (executable.length === 0) {
    throw new WindowsReleaseSmokeError("--executable is required.");
  }

  let expectedSha256: string | undefined;
  if (values["expected-sha256"] !== undefined) {
    const rawSha = String(values["expected-sha256"]).trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/u.test(rawSha)) {
      throw new WindowsReleaseSmokeError(
        `--expected-sha256 must be a 64-character hex digest, received ${String(values["expected-sha256"])}.`,
      );
    }
    expectedSha256 = rawSha;
  }

  let bibcodeHomeParent: string | undefined;
  if (values["bibcode-home"] !== undefined) {
    const rawHome = String(values["bibcode-home"]).trim();
    if (rawHome.length === 0) {
      throw new WindowsReleaseSmokeError("--bibcode-home must not be empty.");
    }
    bibcodeHomeParent = rawHome;
  }

  let cdpPort: number | undefined;
  if (values["cdp-port"] !== undefined) {
    const parsedPort = Number(values["cdp-port"]);
    if (!Number.isSafeInteger(parsedPort) || parsedPort < 1 || parsedPort > 65_535) {
      throw new WindowsReleaseSmokeError(
        `--cdp-port must be an integer between 1 and 65535, received ${String(values["cdp-port"])}.`,
      );
    }
    cdpPort = parsedPort;
  }

  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (values["timeout-ms"] !== undefined) {
    const parsedTimeout = Number(values["timeout-ms"]);
    if (!Number.isSafeInteger(parsedTimeout) || parsedTimeout <= 0) {
      throw new WindowsReleaseSmokeError(
        `--timeout-ms must be a positive integer, received ${String(values["timeout-ms"])}.`,
      );
    }
    timeoutMs = parsedTimeout;
  }

  let jsonOut: string | undefined;
  if (values["json-out"] !== undefined) {
    const rawJsonOut = String(values["json-out"]).trim();
    if (rawJsonOut.length === 0) {
      throw new WindowsReleaseSmokeError("--json-out must not be empty.");
    }
    jsonOut = rawJsonOut;
  }

  return {
    executable,
    ...(expectedSha256 !== undefined ? { expectedSha256 } : {}),
    ...(bibcodeHomeParent !== undefined ? { bibcodeHomeParent } : {}),
    ...(cdpPort !== undefined ? { cdpPort } : {}),
    timeoutMs,
    allowElevatedFirewall: values["allow-elevated-firewall"] === true,
    allowLiveWsl: values["allow-live-wsl"] === true,
    ...(jsonOut !== undefined ? { jsonOut } : {}),
  };
}

export interface SmokeAccountLock {
  readonly lockPath: string;
  release(): void;
}

function isProcessAliveDefault(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    // oxlint-disable-next-line bibcode/no-global-process-runtime -- Stale lock recovery checks PID liveness via signal 0 and supports test injection.
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ESRCH") return false;
    return true;
  }
}

function tryReadLockHolderPid(lockPath: string): number | null {
  try {
    const raw = NodeFS.readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw) as { readonly pid?: unknown };
    if (typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0) {
      return parsed.pid;
    }
    return null;
  } catch {
    return null;
  }
}

export function acquireSmokeAccountLock(
  options: {
    readonly lockDir?: string;
    readonly accountKey?: string;
    readonly pid?: number;
    readonly isPidAlive?: (pid: number) => boolean;
  } = {},
): SmokeAccountLock {
  const lockDir = options.lockDir ?? NodeOS.tmpdir();
  NodeFS.mkdirSync(lockDir, { recursive: true });
  const rawAccount =
    options.accountKey ??
    process.env.USERNAME ??
    process.env.USER ??
    NodeOS.userInfo().username ??
    "default";
  const sanitizedAccount =
    rawAccount
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/gu, "-")
      .replace(/^-+|-+$/gu, "") || "default";
  const lockPath = NodePath.join(lockDir, `bibcode-windows-release-smoke-${sanitizedAccount}.lock`);
  const isPidAlive = options.isPidAlive ?? isProcessAliveDefault;
  const openExclusive = () =>
    NodeFS.openSync(
      lockPath,
      NodeFS.constants.O_CREAT | NodeFS.constants.O_EXCL | NodeFS.constants.O_WRONLY,
      0o600,
    );

  let fd: number;
  try {
    fd = openExclusive();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EEXIST") {
      const holderPid = tryReadLockHolderPid(lockPath);
      if (holderPid !== null && !isPidAlive(holderPid)) {
        NodeFS.rmSync(lockPath, { force: true });
        try {
          fd = openExclusive();
        } catch (retryError) {
          const retryCode = (retryError as NodeJS.ErrnoException | undefined)?.code;
          if (retryCode === "EEXIST") {
            throw new WindowsReleaseSmokeError(
              `Another Windows release smoke run holds lock ${lockPath}. Wait for it to finish before starting another run.`,
            );
          }
          throw new WindowsReleaseSmokeError(
            `Failed to acquire smoke account lock ${lockPath}: ${retryError instanceof Error ? retryError.message : String(retryError)}`,
          );
        }
      } else {
        throw new WindowsReleaseSmokeError(
          `Another Windows release smoke run holds lock ${lockPath}. Wait for it to finish before starting another run.`,
        );
      }
    } else {
      throw new WindowsReleaseSmokeError(
        `Failed to acquire smoke account lock ${lockPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  try {
    const payload = JSON.stringify({
      pid: options.pid ?? process.pid,
      acquiredAt: new Date().toISOString(),
    });
    NodeFS.writeFileSync(fd, `${payload}\n`, "utf8");
  } finally {
    NodeFS.closeSync(fd);
  }

  let released = false;
  return {
    lockPath,
    release() {
      if (released) return;
      released = true;
      NodeFS.rmSync(lockPath, { force: true });
    },
  };
}

export interface IsolatedSmokePaths {
  readonly executable: string;
  readonly parentDir: string;
  readonly runRoot: string;
  readonly bibcodeHome: string;
  readonly webview2UserDataDir: string;
  readonly registrySnapshotPath: string;
  cleanup(): void;
}

export function assertSafeIsolatedSmokePaths(
  input: {
    readonly executable: string;
    readonly bibcodeHomeParent?: string;
    readonly runId?: string;
  },
  options: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly homedir?: string;
  } = {},
): IsolatedSmokePaths {
  const env = options.env ?? process.env;
  const executable = input.executable.trim();
  if (!isWindowsDriveAbsolute(executable)) {
    throw new WindowsReleaseSmokeError(
      `--executable must be an absolute Windows path, received ${executable}.`,
    );
  }
  if (!executable.toLowerCase().endsWith(".exe")) {
    throw new WindowsReleaseSmokeError(
      `--executable must name an .exe file, received ${executable}.`,
    );
  }
  const normalizedExe = normalizeWindowsProgramPath(executable);
  for (const pattern of INSTALLED_EXECUTABLE_PATTERNS) {
    if (pattern.test(normalizedExe)) {
      throw new WindowsReleaseSmokeError(
        `Refusing installed executable location ${executable}. Smoke runs only against isolated non-installed release binaries.`,
      );
    }
  }
  const localAppData = env.LOCALAPPDATA?.trim();
  if (localAppData) {
    const installedLocalAppData = normalizeWindowsProgramPath(
      NodePath.win32.join(localAppData, "BiBCode"),
    );
    if (isSameOrDescendantPath(normalizedExe, installedLocalAppData)) {
      throw new WindowsReleaseSmokeError(
        `Refusing installed executable under %LOCALAPPDATA%\\BiBCode: ${executable}.`,
      );
    }
    const installedPrograms = normalizeWindowsProgramPath(
      NodePath.win32.join(localAppData, "Programs"),
    );
    if (isSameOrDescendantPath(normalizedExe, installedPrograms)) {
      throw new WindowsReleaseSmokeError(
        `Refusing installed executable under %LOCALAPPDATA%\\Programs: ${executable}.`,
      );
    }
  }

  const parentDirRaw = input.bibcodeHomeParent?.trim() || NodeOS.tmpdir();
  if (!isWindowsDriveAbsolute(parentDirRaw)) {
    throw new WindowsReleaseSmokeError(
      `--bibcode-home must be an absolute Windows path, received ${parentDirRaw}.`,
    );
  }
  const normalizedParent = normalizeWindowsProgramPath(parentDirRaw);
  for (const pattern of DEFAULT_PROFILE_PATTERNS) {
    if (pattern.test(normalizedParent)) {
      throw new WindowsReleaseSmokeError(
        `Refusing default user profile directory ${parentDirRaw} for --bibcode-home.`,
      );
    }
  }
  const homedir = options.homedir ?? env.USERPROFILE ?? NodeOS.homedir();
  const forbiddenProfileRoots = [
    NodePath.win32.join(homedir, ".bibcode"),
    ...(localAppData ? [NodePath.win32.join(localAppData, "BiBCode")] : []),
    ...(env.APPDATA?.trim() ? [NodePath.win32.join(env.APPDATA.trim(), "BiBCode")] : []),
  ].map(normalizeWindowsProgramPath);
  for (const forbidden of forbiddenProfileRoots) {
    if (isSameOrDescendantPath(normalizedParent, forbidden)) {
      throw new WindowsReleaseSmokeError(
        `Refusing default BiBCode profile root ${parentDirRaw} for --bibcode-home.`,
      );
    }
  }

  const resolvedParent = NodePath.win32.resolve(parentDirRaw);
  const runId = input.runId ?? `${Date.now()}-${NodeCrypto.randomUUID().slice(0, 8)}`;
  const runRoot = NodePath.win32.join(resolvedParent, `bibcode-smoke-${runId}`);
  const bibcodeHome = NodePath.win32.join(runRoot, "bibcode-home");
  const webview2UserDataDir = NodePath.win32.join(runRoot, "webview2-user-data");
  const registrySnapshotPath = NodePath.win32.join(runRoot, "bibcode-deeplink-snapshot.reg");

  if (NodeFS.existsSync(runRoot)) {
    throw new WindowsReleaseSmokeError(
      `Isolated smoke directory ${runRoot} already exists; refusing to reuse prior run state.`,
    );
  }
  NodeFS.mkdirSync(bibcodeHome, { recursive: true });
  NodeFS.mkdirSync(webview2UserDataDir, { recursive: true });

  let cleaned = false;
  return {
    executable: NodePath.win32.resolve(executable),
    parentDir: resolvedParent,
    runRoot,
    bibcodeHome,
    webview2UserDataDir,
    registrySnapshotPath,
    cleanup() {
      if (cleaned) return;
      cleaned = true;
      NodeFS.rmSync(runRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    },
  };
}

export interface ExecutableSha256Result {
  readonly sha256: string;
  readonly verifiedAgainstExpected: boolean;
}

export function verifyExecutableSha256(
  executablePath: string,
  expectedSha256?: string,
): ExecutableSha256Result {
  let stats: NodeFS.Stats;
  try {
    stats = NodeFS.statSync(executablePath);
  } catch (error) {
    throw new WindowsReleaseSmokeError(
      `Executable not found at ${executablePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!stats.isFile()) {
    throw new WindowsReleaseSmokeError(`Executable path ${executablePath} is not a regular file.`);
  }
  const actual = NodeCrypto.createHash("sha256")
    .update(NodeFS.readFileSync(executablePath))
    .digest("hex")
    .toLowerCase();
  if (expectedSha256 !== undefined) {
    const normalizedExpected = expectedSha256.trim().toLowerCase();
    if (actual !== normalizedExpected) {
      throw new WindowsReleaseSmokeError(
        `Executable SHA-256 mismatch for ${executablePath}: expected ${normalizedExpected}, got ${actual}.`,
      );
    }
    return { sha256: actual, verifiedAgainstExpected: true };
  }
  return { sha256: actual, verifiedAgainstExpected: false };
}

const RUNNING_DESKTOP_QUERY_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$rows = @(Get-CimInstance Win32_Process -Filter \"Name='bibcode-desktop.exe'\" | ForEach-Object {",
  "  [pscustomobject]@{",
  "    ProcessId = [int]$_.ProcessId",
  "    Name = [string]$_.Name",
  "    ExecutablePath = if ($_.ExecutablePath) { [string]$_.ExecutablePath } else { '' }",
  "  }",
  "})",
  "ConvertTo-Json -InputObject $rows -Compress -Depth 2",
].join("\n");

export function assertNoRunningDesktopInstance(
  options: { readonly powerShell?: PowerShellRunner } = {},
): void {
  const powerShell = options.powerShell ?? runWindowsPowerShell;
  const result = powerShell(RUNNING_DESKTOP_QUERY_SCRIPT);
  if (result.status !== 0) {
    throw new WindowsReleaseSmokeError(
      `Failed to query running bibcode-desktop.exe instances (exit ${String(result.status)}): ${result.stderr.trim()}`,
    );
  }
  const trimmed = result.stdout.trim();
  let parsed: unknown;
  try {
    parsed = trimmed.length === 0 ? [] : JSON.parse(trimmed);
  } catch (error) {
    throw new WindowsReleaseSmokeError(
      `Failed to parse running desktop process query JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const entries = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object"
      ? [parsed]
      : [];
  const running = entries.filter((entry) => {
    if (!entry || typeof entry !== "object") return false;
    const record = entry as Record<string, unknown>;
    return (
      typeof record.ProcessId === "number" &&
      record.ProcessId > 0 &&
      String(record.Name ?? "").toLowerCase() === "bibcode-desktop.exe"
    );
  });
  if (running.length > 0) {
    const pids = running
      .map((entry) => String((entry as Record<string, unknown>).ProcessId))
      .join(", ");
    throw new WindowsReleaseSmokeError(
      `Refusing launch because bibcode-desktop.exe is already running (PID: ${pids}).`,
    );
  }
}

const DEEP_LINK_REGISTRY_EXISTS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\\Classes\\bibcode')",
  "if ($null -eq $key) { '{\"exists\":false}' } else { $key.Dispose(); '{\"exists\":true}' }",
].join("\n");

function checkDeepLinkRegistryKeyExists(powerShell: PowerShellRunner): boolean {
  const result = powerShell(DEEP_LINK_REGISTRY_EXISTS_SCRIPT);
  if (result.status !== 0) {
    throw new WindowsReleaseSmokeError(
      `Failed to inspect ${DEEP_LINK_REGISTRY_KEY} (exit ${String(result.status)}): ${result.stderr.trim() || result.stdout.trim()}`,
    );
  }
  const trimmed = result.stdout.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    throw new WindowsReleaseSmokeError(
      `Failed to parse ${DEEP_LINK_REGISTRY_KEY} existence JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    typeof (parsed as { exists?: unknown }).exists !== "boolean"
  ) {
    throw new WindowsReleaseSmokeError(
      `Unexpected ${DEEP_LINK_REGISTRY_KEY} existence payload: ${trimmed || "<empty>"}`,
    );
  }
  return (parsed as { exists: boolean }).exists;
}

export function snapshotAndRestoreDeepLinkHandler(options: {
  readonly snapshotPath: string;
  readonly runReg?: RegRunner;
  readonly powerShell?: PowerShellRunner;
}): () => void {
  const runReg = options.runReg ?? runWindowsReg;
  const powerShell = options.powerShell ?? runWindowsPowerShell;
  const existed = checkDeepLinkRegistryKeyExists(powerShell);
  if (existed) {
    const exported = runReg(["export", DEEP_LINK_REGISTRY_KEY, options.snapshotPath, "/y"]);
    if (exported.status !== 0 || !NodeFS.existsSync(options.snapshotPath)) {
      throw new WindowsReleaseSmokeError(
        `Failed to snapshot ${DEEP_LINK_REGISTRY_KEY}: ${exported.stderr.trim() || exported.stdout.trim()}`,
      );
    }
  }

  let restored = false;
  return () => {
    if (restored) return;
    const deleted = runReg(["delete", DEEP_LINK_REGISTRY_KEY, "/f"]);
    if (deleted.status !== 0) {
      let stillExists: boolean;
      try {
        stillExists = checkDeepLinkRegistryKeyExists(powerShell);
      } catch (inspectError) {
        const preservedNote = existed
          ? ` Preserved registry snapshot at ${options.snapshotPath}.`
          : "";
        throw new WindowsReleaseSmokeError(
          `Failed to delete temporary ${DEEP_LINK_REGISTRY_KEY} handler (exit ${String(deleted.status)}: ${deleted.stderr.trim() || deleted.stdout.trim()}); registry inspection failed: ${inspectError instanceof Error ? inspectError.message : String(inspectError)}.${preservedNote}`,
        );
      }
      if (stillExists) {
        const preservedNote = existed
          ? ` Preserved registry snapshot at ${options.snapshotPath}.`
          : "";
        throw new WindowsReleaseSmokeError(
          `Failed to delete temporary ${DEEP_LINK_REGISTRY_KEY} handler (exit ${String(deleted.status)}): ${deleted.stderr.trim() || deleted.stdout.trim()}.${preservedNote}`,
        );
      }
    }
    if (existed) {
      const imported = runReg(["import", options.snapshotPath]);
      if (imported.status !== 0) {
        throw new WindowsReleaseSmokeError(
          `Failed to restore ${DEEP_LINK_REGISTRY_KEY} from snapshot (exit ${String(imported.status)}): ${imported.stderr.trim() || imported.stdout.trim()}. Preserved registry snapshot at ${options.snapshotPath}.`,
        );
      }
    }
    restored = true;
    NodeFS.rmSync(options.snapshotPath, { force: true });
  };
}

export interface CdpTargetDescriptor {
  readonly id: string;
  readonly type: string;
  readonly title: string;
  readonly url: string;
  readonly webSocketDebuggerUrl: string;
}

export interface ProcessTreeEntry {
  readonly pid: number;
  readonly ppid: number;
  readonly name: string;
}

export interface WebView2OwnershipSnapshot {
  readonly listeningPids: ReadonlyArray<number>;
  readonly processes: ReadonlyArray<ProcessTreeEntry>;
}

const CDP_OWNERSHIP_QUERY_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$port = [int]$env:BIBCODE_CDP_PORT",
  "$conns = @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess)",
  "$procs = @(Get-CimInstance Win32_Process | ForEach-Object {",
  "  [pscustomobject]@{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; name = [string]$_.Name }",
  "})",
  "[pscustomobject]@{ listeningPids = $conns; processes = $procs } | ConvertTo-Json -Compress -Depth 3",
].join("\n");

export function queryWindowsWebView2Ownership(
  cdpPort: number,
  powerShell: PowerShellRunner = runWindowsPowerShell,
): WebView2OwnershipSnapshot {
  const result = powerShell(CDP_OWNERSHIP_QUERY_SCRIPT, {
    BIBCODE_CDP_PORT: String(cdpPort),
  });
  if (result.status !== 0) {
    return { listeningPids: [], processes: [] };
  }
  const trimmed = result.stdout.trim();
  if (trimmed.length === 0) return { listeningPids: [], processes: [] };
  try {
    const parsed = JSON.parse(trimmed) as {
      listeningPids?: unknown;
      processes?: unknown;
    };
    const listeningPids = Array.isArray(parsed.listeningPids)
      ? parsed.listeningPids.filter((pid): pid is number => typeof pid === "number" && pid > 0)
      : typeof parsed.listeningPids === "number" && parsed.listeningPids > 0
        ? [parsed.listeningPids]
        : [];
    const rawProcs = Array.isArray(parsed.processes)
      ? parsed.processes
      : parsed.processes && typeof parsed.processes === "object"
        ? [parsed.processes]
        : [];
    const processes: ProcessTreeEntry[] = rawProcs.flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      const row = entry as Record<string, unknown>;
      const pid = typeof row.pid === "number" ? row.pid : 0;
      const ppid = typeof row.ppid === "number" ? row.ppid : 0;
      const name = typeof row.name === "string" ? row.name : "";
      return pid > 0 ? [{ pid, ppid, name }] : [];
    });
    return { listeningPids, processes };
  } catch {
    return { listeningPids: [], processes: [] };
  }
}

export function isPidInProcessTree(
  candidatePid: number,
  rootPid: number,
  processes: ReadonlyArray<ProcessTreeEntry>,
): boolean {
  if (candidatePid === rootPid) return true;
  const parentByPid = new Map<number, number>();
  for (const proc of processes) {
    parentByPid.set(proc.pid, proc.ppid);
  }
  const visited = new Set<number>();
  let current: number | undefined = candidatePid;
  while (current !== undefined && current > 0 && !visited.has(current)) {
    if (current === rootPid) return true;
    visited.add(current);
    current = parentByPid.get(current);
  }
  return false;
}

function readDevToolsActivePort(webview2UserDataDir: string): number | null {
  for (const candidate of [
    NodePath.join(webview2UserDataDir, "EBWebView", "DevToolsActivePort"),
    NodePath.join(webview2UserDataDir, "DevToolsActivePort"),
  ]) {
    if (!NodeFS.existsSync(candidate)) continue;
    try {
      const firstLine = NodeFS.readFileSync(candidate, "utf8").split(/\r?\n/u)[0]?.trim() ?? "";
      const port = Number.parseInt(firstLine, 10);
      if (Number.isSafeInteger(port) && port > 0 && port <= 65_535) {
        return port;
      }
    } catch {
      // File may still be mid-write while WebView2 initializes.
    }
  }
  return null;
}

export function isBibCodePageTarget(target: CdpTargetDescriptor, cdpPort: number): boolean {
  if (target.type !== "page") return false;
  if (!target.webSocketDebuggerUrl) return false;
  try {
    const wsUrl = new URL(target.webSocketDebuggerUrl);
    if (wsUrl.hostname !== "127.0.0.1" && wsUrl.hostname !== "localhost") {
      return false;
    }
    if (Number(wsUrl.port) !== cdpPort) {
      return false;
    }
    const pageUrl = new URL(target.url);
    return pageUrl.hostname === "tauri.localhost" || pageUrl.protocol === "tauri:";
  } catch {
    return false;
  }
}

export async function fetchDevToolsTargets(
  cdpPort: number,
): Promise<ReadonlyArray<CdpTargetDescriptor>> {
  const response = await fetch(`http://127.0.0.1:${String(cdpPort)}/json/list`, {
    signal: AbortSignal.timeout(2_000),
  });
  if (!response.ok) {
    throw new Error(`DevTools HTTP /json/list returned ${String(response.status)}`);
  }
  const raw = (await response.json()) as unknown;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const record = entry as Record<string, unknown>;
    return [
      {
        id: typeof record.id === "string" ? record.id : "",
        type: typeof record.type === "string" ? record.type : "",
        title: typeof record.title === "string" ? record.title : "",
        url: typeof record.url === "string" ? record.url : "",
        webSocketDebuggerUrl:
          typeof record.webSocketDebuggerUrl === "string" ? record.webSocketDebuggerUrl : "",
      },
    ];
  });
}

export async function discoverOwnedWebView2CdpTarget(options: {
  readonly launchedPid: number;
  readonly cdpPort: number;
  readonly webview2UserDataDir: string;
  readonly timeoutMs: number;
  readonly pollIntervalMs?: number;
  readonly isChildExited: () => boolean;
  readonly getExitDetail?: () => string;
  readonly queryOwnership?: (cdpPort: number) => WebView2OwnershipSnapshot;
  readonly fetchTargets?: (cdpPort: number) => Promise<ReadonlyArray<CdpTargetDescriptor>>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly signal?: AbortSignal;
}): Promise<CdpTargetDescriptor> {
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? ((ms: number) => NodeTimersPromises.setTimeout(ms));
  const queryOwnership = options.queryOwnership ?? queryWindowsWebView2Ownership;
  const fetchTargets = options.fetchTargets ?? fetchDevToolsTargets;
  const pollIntervalMs = options.pollIntervalMs ?? 200;
  const deadline = now() + options.timeoutMs;
  let lastObservedUrls: ReadonlyArray<string> = [];
  let sawOwnedListener = false;
  let sawAnyListener = false;

  while (now() <= deadline) {
    if (options.signal?.aborted) {
      const reason = options.signal.reason;
      throw reason instanceof Error
        ? reason
        : new WindowsReleaseSmokeError(
            "Smoke run interrupted while discovering WebView2 CDP target.",
          );
    }
    if (options.isChildExited()) {
      const detail = options.getExitDetail?.() ?? "";
      throw new WindowsReleaseSmokeError(
        `Launched desktop process (PID ${String(options.launchedPid)}) exited before exposing WebView2 CDP on port ${String(options.cdpPort)}. ${detail}`.trim(),
      );
    }

    const activeFilePort = readDevToolsActivePort(options.webview2UserDataDir);
    if (activeFilePort !== null && activeFilePort !== options.cdpPort) {
      throw new WindowsReleaseSmokeError(
        `WebView2 DevToolsActivePort reported port ${String(activeFilePort)}, expected ${String(options.cdpPort)}.`,
      );
    }

    const ownership = queryOwnership(options.cdpPort);
    if (ownership.listeningPids.length > 0) {
      sawAnyListener = true;
    }
    const ownedListener = ownership.listeningPids.some((listenerPid) =>
      isPidInProcessTree(listenerPid, options.launchedPid, ownership.processes),
    );
    if (ownedListener) {
      sawOwnedListener = true;
      try {
        const targets = await fetchTargets(options.cdpPort);
        lastObservedUrls = targets.map((target) => `${target.type}:${target.url}`);
        const match = targets.find((target) => isBibCodePageTarget(target, options.cdpPort));
        if (match) {
          return match;
        }
      } catch {
        // DevTools HTTP endpoint may still be starting after socket bind.
      }
    }

    await sleep(pollIntervalMs);
  }

  const ownershipNote = sawOwnedListener
    ? `An owned WebView2 listener existed on port ${String(options.cdpPort)}, but no BiBCode page target (tauri.localhost) appeared (observed targets: ${lastObservedUrls.join(", ") || "none"}).`
    : sawAnyListener
      ? `Port ${String(options.cdpPort)} is listening, but none of its PIDs are owned by launched PID ${String(options.launchedPid)}.`
      : `No owned WebView2 listener appeared on port ${String(options.cdpPort)}. Verify the shipped release WebView2 honors WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=${String(options.cdpPort)} and WEBVIEW2_USER_DATA_FOLDER=${options.webview2UserDataDir}.`;

  throw new WindowsReleaseSmokeError(
    `Timed out after ${String(options.timeoutMs)} ms waiting for WebView2 CDP target. ${ownershipNote}`,
  );
}

export interface BoundedCdpDriver {
  readonly page: CdpPage;
  send<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  evaluate<T = unknown>(expression: string, stepTimeoutMs?: number): Promise<T>;
  waitFor(expression: string, timeoutMs?: number, intervalMs?: number): Promise<number>;
  click(elementExpression: string, stepTimeoutMs?: number): Promise<void>;
  typeCharacter(character: string, stepTimeoutMs?: number): Promise<void>;
  pressKey(key: string, code: string, keyCode: number, stepTimeoutMs?: number): Promise<void>;
  close(): void;
}

async function runWithBoundedDeadline<T>(
  label: string,
  timeoutMs: number,
  onTimeout: () => void,
  operation: () => Promise<T>,
): Promise<T> {
  if (timeoutMs <= 0) {
    onTimeout();
    throw new WindowsReleaseSmokeError(`CDP ${label} timed out because the deadline expired.`);
  }
  let timer: NodeJS.Timeout | undefined;
  const opPromise = operation();
  // Prevent unhandled rejection if timeout settles first and the aborted socket rejects later.
  opPromise.catch(() => undefined);
  try {
    return await Promise.race([
      opPromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          try {
            onTimeout();
          } finally {
            reject(
              new WindowsReleaseSmokeError(`CDP ${label} timed out after ${String(timeoutMs)} ms.`),
            );
          }
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export async function connectBoundedCdpPage(
  webSocketDebuggerUrl: string,
  options: {
    readonly stepTimeoutMs?: number;
    readonly overallTimeoutMs?: number;
    readonly WebSocketImpl?: typeof WebSocket;
  } = {},
): Promise<BoundedCdpDriver> {
  const stepTimeoutMs = options.stepTimeoutMs ?? 15_000;
  const overallTimeoutMs = options.overallTimeoutMs ?? 90_000;
  const overallDeadline = Date.now() + overallTimeoutMs;

  let capturedSocket: WebSocket | undefined;
  const BaseWebSocket = options.WebSocketImpl ?? globalThis.WebSocket;
  const TrackingWebSocket = new Proxy(BaseWebSocket, {
    construct(target, argArray, newTarget) {
      const socket = Reflect.construct(target, argArray, newTarget) as WebSocket;
      capturedSocket = socket;
      return socket;
    },
  });

  const closeCapturedSocket = () => {
    try {
      capturedSocket?.close();
    } catch {
      // Best-effort socket teardown on timeout/cancellation.
    }
  };

  const connectTimeout = Math.min(stepTimeoutMs, Math.max(0, overallDeadline - Date.now()));
  const originalGlobalWebSocket = globalThis.WebSocket;
  let connectPromise: Promise<CdpPage>;
  try {
    globalThis.WebSocket = TrackingWebSocket as typeof WebSocket;
    connectPromise = CdpPage.connect(webSocketDebuggerUrl);
  } finally {
    globalThis.WebSocket = originalGlobalWebSocket;
  }

  const page = await runWithBoundedDeadline(
    "connect",
    connectTimeout,
    closeCapturedSocket,
    () => connectPromise,
  );

  let closed = false;
  const closeAll = () => {
    if (closed) return;
    closed = true;
    try {
      page.close();
    } catch {
      // Ignore already-closed page.
    }
    closeCapturedSocket();
  };

  const bound = <T>(
    label: string,
    requestedTimeoutMs: number | undefined,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const remaining = overallDeadline - Date.now();
    const limit = Math.min(requestedTimeoutMs ?? stepTimeoutMs, remaining);
    return runWithBoundedDeadline(label, limit, closeAll, fn);
  };

  return {
    page,
    send<T = unknown>(method: string, params: Record<string, unknown> = {}) {
      return bound(`send(${method})`, stepTimeoutMs, () => page.send<T>(method, params));
    },
    evaluate<T = unknown>(expression: string, overrideTimeoutMs?: number) {
      return bound("evaluate", overrideTimeoutMs ?? stepTimeoutMs, () =>
        page.evaluate<T>(expression),
      );
    },
    waitFor(expression: string, timeoutMs = stepTimeoutMs, intervalMs = 25) {
      const remaining = overallDeadline - Date.now();
      const limit = Math.min(timeoutMs, remaining);
      return bound(`waitFor(${expression.slice(0, 80)})`, limit + 50, () =>
        page.waitFor(expression, Math.max(1, limit), intervalMs),
      );
    },
    click(elementExpression: string, overrideTimeoutMs?: number) {
      return bound("click", overrideTimeoutMs ?? stepTimeoutMs, () =>
        page.click(elementExpression),
      );
    },
    typeCharacter(character: string, overrideTimeoutMs?: number) {
      return bound("typeCharacter", overrideTimeoutMs ?? stepTimeoutMs, () =>
        page.typeCharacter(character),
      );
    },
    pressKey(key: string, code: string, keyCode: number, overrideTimeoutMs?: number) {
      return bound(`pressKey(${key})`, overrideTimeoutMs ?? stepTimeoutMs, () =>
        page.pressKey(key, code, keyCode),
      );
    },
    close: closeAll,
  };
}

const WM_CLOSE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$targetPid = [int]$env:BIBCODE_SHUTDOWN_PID",
  "$proc = Get-Process -Id $targetPid -ErrorAction Stop",
  'if ($proc.MainWindowHandle -eq [IntPtr]::Zero) { throw "MainWindowHandle is zero for PID $targetPid" }',
  'if (-not $proc.CloseMainWindow()) { throw "CloseMainWindow returned false for PID $targetPid" }',
].join("\n");

export function sendWindowsWmClose(
  pid: number,
  powerShell: PowerShellRunner = runWindowsPowerShell,
): boolean {
  const result = powerShell(WM_CLOSE_SCRIPT, { BIBCODE_SHUTDOWN_PID: String(pid) });
  if (result.status !== 0) {
    throw new WindowsReleaseSmokeError(
      `Failed to send WM_CLOSE to PID ${String(pid)}: ${result.stderr.trim() || result.stdout.trim()}`,
    );
  }
  return true;
}

export function killWindowsProcessTree(pid: number): void {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  NodeChildProcess.spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
    stdio: "ignore",
  });
}

export interface CleanShutdownResult {
  readonly exitCode: number;
  readonly exitedAtMs: number;
}

export async function requestCleanDesktopShutdown(options: {
  readonly pid: number;
  readonly timeoutMs?: number;
  readonly sendWmClose?: (pid: number) => boolean;
  readonly waitForExit: () => Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }>;
  readonly killProcessTree?: (pid: number) => void;
}): Promise<CleanShutdownResult> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const sendWmClose = options.sendWmClose ?? sendWindowsWmClose;
  const killProcessTree = options.killProcessTree ?? killWindowsProcessTree;

  let sent = false;
  try {
    sent = sendWmClose(options.pid);
  } catch (error) {
    killProcessTree(options.pid);
    throw error instanceof WindowsReleaseSmokeError
      ? error
      : new WindowsReleaseSmokeError(
          `Failed to send WM_CLOSE to PID ${String(options.pid)}: ${error instanceof Error ? error.message : String(error)}`,
        );
  }
  if (!sent) {
    killProcessTree(options.pid);
    throw new WindowsReleaseSmokeError(
      `Clean shutdown WM_CLOSE failed for PID ${String(options.pid)}; process tree was force-terminated.`,
    );
  }

  let timer: NodeJS.Timeout | undefined;
  let exitOutcome: { readonly code: number | null; readonly signal: NodeJS.Signals | null };
  try {
    exitOutcome = await Promise.race([
      options.waitForExit(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new WindowsReleaseSmokeError(
              `Timed out after ${String(timeoutMs)} ms waiting for clean WM_CLOSE shutdown of PID ${String(options.pid)}; forced termination was required.`,
            ),
          );
        }, timeoutMs);
      }),
    ]);
  } catch (error) {
    killProcessTree(options.pid);
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }

  if (exitOutcome.code !== 0 || exitOutcome.signal !== null) {
    killProcessTree(options.pid);
    const hexCode =
      exitOutcome.code !== null
        ? `0x${(exitOutcome.code >>> 0).toString(16).padStart(8, "0")}`
        : "null";
    throw new WindowsReleaseSmokeError(
      `Desktop exited non-zero during WM_CLOSE shutdown (code=${String(exitOutcome.code)} / ${hexCode}, signal=${String(exitOutcome.signal)}).`,
    );
  }

  return { exitCode: 0, exitedAtMs: Date.now() };
}

export interface WindowsEvent1000CrashRecord {
  readonly timeCreatedIso: string;
  readonly timeCreatedMs: number;
  readonly providerName: string;
  readonly exceptionCode: string;
  readonly faultingProcessId: string;
  readonly faultingApplicationPath: string;
  readonly message: string;
}

const EVENT_1000_QUERY_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$start = [DateTimeOffset]::Parse($env:BIBCODE_EVENT_START_ISO).UtcDateTime",
  "try {",
  "  $events = @(Get-WinEvent -FilterHashtable @{ LogName = 'Application'; Id = 1000; StartTime = $start } -ErrorAction Stop)",
  "} catch [Exception] {",
  "  if ($_.FullyQualifiedErrorId -like 'NoMatchingEventsFound*') {",
  "    '[]'",
  "    exit 0",
  "  }",
  "  throw",
  "}",
  "$records = @($events | ForEach-Object {",
  "  $props = @($_.Properties | ForEach-Object { [string]$_.Value })",
  "  [pscustomobject]@{",
  "    timeCreatedIso = $_.TimeCreated.ToUniversalTime().ToString('o')",
  "    providerName = [string]$_.ProviderName",
  "    exceptionCode = if ($props.Count -gt 6) { $props[6] } else { '' }",
  "    faultingProcessId = if ($props.Count -gt 8) { $props[8] } else { '' }",
  "    faultingApplicationPath = if ($props.Count -gt 10) { $props[10] } else { '' }",
  "    message = [string]$_.Message",
  "  }",
  "})",
  "ConvertTo-Json -InputObject $records -Compress -Depth 3",
].join("\n");

function extractFaultingPathFromMessage(message: string): string {
  const match = /Faulting application path:\s*(.+)/iu.exec(message);
  return match?.[1]?.trim() ?? "";
}

function extractExceptionCodeFromMessage(message: string): string {
  const match = /Exception code:\s*(0x[0-9a-f]+)/iu.exec(message);
  return match?.[1]?.trim().toLowerCase() ?? "";
}

function parseEvent1000Records(
  stdout: string,
  executable: string,
  startedAtMs: number,
  windowEndMs: number,
): ReadonlyArray<WindowsEvent1000CrashRecord> {
  const trimmed = stdout.trim();
  let parsed: unknown;
  try {
    parsed = trimmed.length === 0 ? [] : JSON.parse(trimmed);
  } catch (error) {
    throw new WindowsReleaseSmokeError(
      `Failed to parse Windows Event 1000 JSON output: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const entries = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object"
      ? [parsed]
      : [];
  const canonicalTarget = normalizeWindowsProgramPath(executable);
  const matches: WindowsEvent1000CrashRecord[] = [];

  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const timeCreatedIso = typeof record.timeCreatedIso === "string" ? record.timeCreatedIso : "";
    const timeCreatedMs = Date.parse(timeCreatedIso);
    if (
      !Number.isFinite(timeCreatedMs) ||
      timeCreatedMs < startedAtMs ||
      timeCreatedMs > windowEndMs
    ) {
      continue;
    }
    const message = typeof record.message === "string" ? record.message : "";
    const rawPath =
      typeof record.faultingApplicationPath === "string" &&
      record.faultingApplicationPath.trim().length > 0
        ? record.faultingApplicationPath
        : extractFaultingPathFromMessage(message);
    if (!rawPath || normalizeWindowsProgramPath(rawPath) !== canonicalTarget) {
      continue;
    }
    const rawCode =
      typeof record.exceptionCode === "string" && record.exceptionCode.trim().length > 0
        ? record.exceptionCode.trim().toLowerCase()
        : extractExceptionCodeFromMessage(message);
    matches.push({
      timeCreatedIso,
      timeCreatedMs,
      providerName: typeof record.providerName === "string" ? record.providerName : "",
      exceptionCode: rawCode,
      faultingProcessId:
        typeof record.faultingProcessId === "string" ? record.faultingProcessId : "",
      faultingApplicationPath: rawPath,
      message,
    });
  }

  return matches;
}

export async function queryWindowsEvent1000Crashes(options: {
  readonly executable: string;
  readonly startedAtMs: number;
  readonly exitedAtMs: number;
  readonly graceMs?: number;
  readonly pollIntervalMs?: number;
  readonly powerShell?: PowerShellRunner;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}): Promise<ReadonlyArray<WindowsEvent1000CrashRecord>> {
  const graceMs = options.graceMs ?? 2_500;
  const pollIntervalMs = options.pollIntervalMs ?? 500;
  const powerShell = options.powerShell ?? runWindowsPowerShell;
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? ((ms: number) => NodeTimersPromises.setTimeout(ms));
  const windowEndMs = options.exitedAtMs + graceMs;
  const startIso = new Date(options.startedAtMs).toISOString();

  for (;;) {
    const result = powerShell(EVENT_1000_QUERY_SCRIPT, {
      BIBCODE_EVENT_START_ISO: startIso,
    });
    let crashes: ReadonlyArray<WindowsEvent1000CrashRecord>;
    if (result.status !== 0) {
      if (result.stderr.includes("NoMatchingEventsFound")) {
        crashes = [];
      } else {
        throw new WindowsReleaseSmokeError(
          `Failed to query Windows Event 1000 crashes (exit ${String(result.status)}): ${result.stderr.trim()}`,
        );
      }
    } else {
      crashes = parseEvent1000Records(
        result.stdout,
        options.executable,
        options.startedAtMs,
        windowEndMs,
      );
    }

    if (crashes.length > 0 || now() >= windowEndMs) {
      return crashes;
    }
    await sleep(pollIntervalMs);
  }
}

export async function reserveFreeLoopbackPort(requestedPort?: number): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = NodeNet.createServer();
    server.unref();
    server.once("error", (error) => {
      reject(
        new WindowsReleaseSmokeError(
          requestedPort !== undefined
            ? `Requested --cdp-port ${String(requestedPort)} is unavailable: ${error.message}`
            : `Failed to reserve an ephemeral loopback port: ${error.message}`,
        ),
      );
    });
    server.listen(requestedPort ?? 0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close((closeError) => {
        if (closeError || port <= 0) {
          reject(
            new WindowsReleaseSmokeError(
              `Failed to release reserved loopback port ${String(port)}: ${closeError?.message ?? "invalid port"}`,
            ),
          );
          return;
        }
        resolve(port);
      });
    });
  });
}

export interface IsolatedDesktopSession {
  readonly pid: number;
  readonly cdpPort: number;
  readonly startedAtMs: number;
  readonly target: CdpTargetDescriptor;
  readonly driver: BoundedCdpDriver;
  getExitInfo(): {
    readonly exited: boolean;
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly exitedAtMs: number | null;
  };
  waitForExit(): Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly exitedAtMs: number;
  }>;
  shutdown(shutdownTimeoutMs?: number): Promise<CleanShutdownResult>;
  dispose(): Promise<void>;
}

export async function launchIsolatedShippedDesktop(
  input: {
    readonly executable: string;
    readonly bibcodeHome: string;
    readonly webview2UserDataDir: string;
    readonly cdpPort?: number;
    readonly timeoutMs: number;
  },
  options: {
    readonly baseEnv?: NodeJS.ProcessEnv;
    readonly spawn?: (
      command: string,
      args: ReadonlyArray<string>,
      spawnOptions: { readonly env: NodeJS.ProcessEnv; readonly stdio: ["ignore", "pipe", "pipe"] },
    ) => NodeChildProcess.ChildProcess;
    readonly discoverTarget?: typeof discoverOwnedWebView2CdpTarget;
    readonly connectCdp?: typeof connectBoundedCdpPage;
    readonly killProcessTree?: (pid: number) => void;
    readonly sendWmClose?: (pid: number) => boolean;
    readonly signal?: AbortSignal;
  } = {},
): Promise<IsolatedDesktopSession> {
  if (options.signal?.aborted) {
    const reason = options.signal.reason;
    throw reason instanceof Error
      ? reason
      : new WindowsReleaseSmokeError("Smoke run interrupted before desktop launch.");
  }
  const cdpPort = await reserveFreeLoopbackPort(input.cdpPort);
  const baseEnv: Record<string, string | undefined> = { ...(options.baseEnv ?? process.env) };
  delete baseEnv.BIBCODE_PORT;
  const childEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    BIBCODE_HOME: input.bibcodeHome,
    WEBVIEW2_USER_DATA_FOLDER: input.webview2UserDataDir,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${String(cdpPort)}`,
  };

  const startedAtMs = Date.now();
  const spawnFn =
    options.spawn ??
    ((command, args, spawnOptions) => NodeChildProcess.spawn(command, [...args], spawnOptions));
  const child = spawnFn(input.executable, [], {
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });

  if (child.pid === undefined || child.pid <= 0) {
    throw new WindowsReleaseSmokeError(
      `Failed to spawn shipped desktop executable ${input.executable}: no PID assigned.`,
    );
  }
  const pid = child.pid;
  const killProcessTree = options.killProcessTree ?? killWindowsProcessTree;

  let exitCode: number | null = child.exitCode ?? null;
  let exitSignal: NodeJS.Signals | null = child.signalCode ?? null;
  let exitedAtMs: number | null = exitCode !== null || exitSignal !== null ? Date.now() : null;
  let stderrTail = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-2048);
  });

  const exitPromise = new Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly exitedAtMs: number;
  }>((resolve, reject) => {
    if (exitedAtMs !== null) {
      resolve({ code: exitCode, signal: exitSignal, exitedAtMs });
      return;
    }
    child.once("error", (error) => {
      exitedAtMs = Date.now();
      reject(
        new WindowsReleaseSmokeError(
          `Desktop process error for ${input.executable}: ${error.message}`,
        ),
      );
    });
    child.once("exit", (code, signal) => {
      exitCode = code;
      exitSignal = signal;
      exitedAtMs = Date.now();
      resolve({ code, signal, exitedAtMs });
    });
  });
  exitPromise.catch(() => undefined);

  const discoverTarget = options.discoverTarget ?? discoverOwnedWebView2CdpTarget;
  const connectCdp = options.connectCdp ?? connectBoundedCdpPage;

  let driver: BoundedCdpDriver | undefined;
  let target: CdpTargetDescriptor;
  const onAbort = () => {
    driver?.close();
    if (exitedAtMs === null) {
      killProcessTree(pid);
    }
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    target = await discoverTarget({
      launchedPid: pid,
      cdpPort,
      webview2UserDataDir: input.webview2UserDataDir,
      timeoutMs: Math.min(30_000, input.timeoutMs),
      isChildExited: () => exitedAtMs !== null,
      getExitDetail: () =>
        `exitCode=${String(exitCode)} signal=${String(exitSignal)}${stderrTail ? ` stderr=${stderrTail.trim()}` : ""}`,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (options.signal?.aborted) {
      const reason = options.signal.reason;
      throw reason instanceof Error
        ? reason
        : new WindowsReleaseSmokeError("Smoke run interrupted during desktop CDP discovery.");
    }
    driver = await connectCdp(target.webSocketDebuggerUrl, {
      stepTimeoutMs: Math.min(15_000, input.timeoutMs),
      overallTimeoutMs: input.timeoutMs,
    });
  } catch (error) {
    driver?.close();
    if (exitedAtMs === null) {
      killProcessTree(pid);
    }
    throw error;
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
  }

  let disposed = false;
  return {
    pid,
    cdpPort,
    startedAtMs,
    target,
    driver,
    getExitInfo() {
      return {
        exited: exitedAtMs !== null,
        code: exitCode,
        signal: exitSignal,
        exitedAtMs,
      };
    },
    waitForExit: () => exitPromise,
    async shutdown(shutdownTimeoutMs = 15_000) {
      driver?.close();
      return await requestCleanDesktopShutdown({
        pid,
        timeoutMs: shutdownTimeoutMs,
        ...(options.sendWmClose ? { sendWmClose: options.sendWmClose } : {}),
        waitForExit: () => exitPromise,
        killProcessTree,
      });
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      driver?.close();
      if (exitedAtMs === null) {
        killProcessTree(pid);
      }
    },
  };
}

export type SmokeScenarioId =
  | "share-this-host"
  | "native-ssh-initiation"
  | "wsl-settings-inspect"
  | "elevated-generate-firewall"
  | "wsl-live-restart";

export type SmokeScenarioStatus = "passed" | "unavailable" | "failed";

export interface SmokeScenarioResult {
  readonly id: SmokeScenarioId;
  readonly evidenceClass: "native" | "unavailable";
  readonly status: SmokeScenarioStatus;
  readonly detail: string;
  readonly unavailableReason?: string;
  readonly error?: string;
}

export interface WindowsReleaseSmokeScenarioCapabilities {
  readonly executable: string;
  readonly executableSha256: string;
  readonly allowElevatedFirewall: boolean;
  readonly allowLiveWsl: boolean;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly stepTimeoutMs?: number;
  readonly powerShell?: PowerShellRunner;
  readonly runWhoamiGroups?: () => CommandExecResult;
  readonly wslRunner?: (args: ReadonlyArray<string>) => CommandExecResult;
  readonly fileExists?: (path: string) => boolean;
  readonly reserveRefusedPort?: () => Promise<number>;
  readonly isProcessExited?: () => boolean;
}

export interface WindowsReleaseSmokeScenarioRun {
  readonly executableSha256: string;
  readonly scenarios: ReadonlyArray<SmokeScenarioResult>;
  readonly hasFailures: boolean;
}

export interface BiBCodeRemoteAccessFirewallRule {
  readonly name: string;
  readonly displayName: string;
  readonly direction: string;
  readonly action: string;
  readonly enabled: string;
  readonly profile: string;
  readonly protocol: string;
  readonly program: string | null;
}

const ELEVATED_INTEGRITY_SIDS: ReadonlyArray<string> = ["S-1-16-12288", "S-1-16-16384"];

const BIBCODE_REMOTE_ACCESS_RULE_QUERY_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$rules = @(Get-NetFirewallRule -DisplayName 'BiBCode Remote Access' -ErrorAction SilentlyContinue)",
  "$records = @($rules | ForEach-Object {",
  "  $app = $_ | Get-NetFirewallApplicationFilter",
  "  $port = $_ | Get-NetFirewallPortFilter",
  "  [pscustomobject]@{",
  "    name = [string]$_.Name",
  "    displayName = [string]$_.DisplayName",
  "    direction = [string]$_.Direction",
  "    action = [string]$_.Action",
  "    enabled = [string]$_.Enabled",
  "    profile = [string]$_.Profile",
  "    protocol = [string]$port.Protocol",
  "    program = if ($app.Program) { [string]$app.Program } else { $null }",
  "  }",
  "})",
  "ConvertTo-Json -InputObject $records -Compress -Depth 3",
].join("\n");

const REMOVE_OWNED_FIREWALL_RULES_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$names = $env:BIBCODE_FIREWALL_RULE_NAMES -split '\\|'",
  "foreach ($name in $names) { if ($name) { Remove-NetFirewallRule -Name $name -ErrorAction Stop } }",
].join("\n");

function runWhoamiGroupsDefault(): CommandExecResult {
  const result = NodeChildProcess.spawnSync("whoami.exe", ["/groups"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error) throw result.error;
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function decodeWindowsCommandBytes(buffer: Buffer): string {
  if (buffer.length === 0) return "";
  // wsl.exe often emits UTF-16LE with interleaved NUL bytes.
  if (buffer.includes(0)) {
    return buffer.toString("utf16le").replaceAll("\0", "");
  }
  return buffer.toString("utf8");
}

function runWslDefault(args: ReadonlyArray<string>): CommandExecResult {
  const result = NodeChildProcess.spawnSync("wsl.exe", [...args], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error) {
    return {
      status: 1,
      stdout: "",
      stderr: result.error.message,
    };
  }
  return {
    status: result.status ?? 1,
    stdout: decodeWindowsCommandBytes(result.stdout ?? Buffer.alloc(0)),
    stderr: decodeWindowsCommandBytes(result.stderr ?? Buffer.alloc(0)),
  };
}

function assertHostIsElevated(
  runWhoamiGroups: () => CommandExecResult = runWhoamiGroupsDefault,
): void {
  const result = runWhoamiGroups();
  if (result.status !== 0) {
    throw new WindowsReleaseSmokeError(
      `--allow-elevated-firewall failed elevation check (whoami /groups exit ${String(result.status)}): ${result.stderr.trim()}`,
    );
  }
  const elevated = ELEVATED_INTEGRITY_SIDS.some((sid) => result.stdout.includes(sid));
  if (!elevated) {
    throw new WindowsReleaseSmokeError(
      "--allow-elevated-firewall requires an elevated Windows session (S-1-16-12288 or S-1-16-16384 missing from whoami /groups).",
    );
  }
}

function queryBiBCodeRemoteAccessRules(
  powerShell: PowerShellRunner = runWindowsPowerShell,
): ReadonlyArray<BiBCodeRemoteAccessFirewallRule> {
  const result = powerShell(BIBCODE_REMOTE_ACCESS_RULE_QUERY_SCRIPT);
  if (result.status !== 0) {
    throw new WindowsReleaseSmokeError(
      `Failed to query BiBCode Remote Access firewall rule (exit ${String(result.status)}): ${result.stderr.trim()}`,
    );
  }
  const trimmed = result.stdout.trim();
  if (trimmed.length === 0) return [];
  const parsed: unknown = JSON.parse(trimmed);
  const entries = Array.isArray(parsed) ? parsed : [parsed];
  return entries.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const record = entry as Record<string, unknown>;
    const text = (key: string): string => (typeof record[key] === "string" ? record[key] : "");
    return [
      {
        name: text("name"),
        displayName: text("displayName"),
        direction: text("direction"),
        action: text("action"),
        enabled: text("enabled"),
        profile: text("profile"),
        protocol: text("protocol"),
        program: typeof record.program === "string" ? record.program : null,
      },
    ];
  });
}

function assertRuleMatchesExpectedShareGrant(
  rule: BiBCodeRemoteAccessFirewallRule,
  executable: string,
): void {
  const canonicalExe = normalizeWindowsProgramPath(executable);
  if (rule.program === null || normalizeWindowsProgramPath(rule.program) !== canonicalExe) {
    throw new WindowsReleaseSmokeError(
      `BiBCode Remote Access rule program mismatch: expected ${canonicalExe}, got ${String(rule.program)}.`,
    );
  }
  if (rule.direction.toLowerCase() !== "inbound") {
    throw new WindowsReleaseSmokeError(
      `BiBCode Remote Access rule direction mismatch: expected Inbound, got ${rule.direction}.`,
    );
  }
  if (rule.action.toLowerCase() !== "allow") {
    throw new WindowsReleaseSmokeError(
      `BiBCode Remote Access rule action mismatch: expected Allow, got ${rule.action}.`,
    );
  }
  if (rule.protocol.toUpperCase() !== "TCP") {
    throw new WindowsReleaseSmokeError(
      `BiBCode Remote Access rule protocol mismatch: expected TCP, got ${rule.protocol}.`,
    );
  }
  if (rule.enabled.toLowerCase() !== "true") {
    throw new WindowsReleaseSmokeError(
      `BiBCode Remote Access rule is not enabled: ${rule.enabled}.`,
    );
  }
  const profileLower = rule.profile.toLowerCase();
  if (!profileLower.includes("domain") || !profileLower.includes("private")) {
    throw new WindowsReleaseSmokeError(
      `BiBCode Remote Access rule profile mismatch: expected Domain and Private, got ${rule.profile}.`,
    );
  }
}

function cleanupOwnedRemoteAccessFirewallRules(
  executable: string,
  powerShell: PowerShellRunner = runWindowsPowerShell,
): void {
  const canonicalExe = normalizeWindowsProgramPath(executable);
  const owned = queryBiBCodeRemoteAccessRules(powerShell).filter(
    (rule) => rule.program !== null && normalizeWindowsProgramPath(rule.program) === canonicalExe,
  );
  if (owned.length === 0) return;
  const removal = powerShell(REMOVE_OWNED_FIREWALL_RULES_SCRIPT, {
    BIBCODE_FIREWALL_RULE_NAMES: owned.map((rule) => rule.name).join("|"),
  });
  if (removal.status !== 0) {
    throw new WindowsReleaseSmokeError(
      `Failed to clean up BiBCode Remote Access rule for ${executable} (exit ${String(removal.status)}): ${removal.stderr.trim()}`,
    );
  }
  const remaining = queryBiBCodeRemoteAccessRules(powerShell).filter(
    (rule) => rule.program !== null && normalizeWindowsProgramPath(rule.program) === canonicalExe,
  );
  if (remaining.length > 0) {
    throw new WindowsReleaseSmokeError(
      `BiBCode Remote Access rule for ${executable} remained present after cleanup.`,
    );
  }
}

function parseWslDistroList(stdout: string): ReadonlyArray<{
  readonly name: string;
  readonly isDefault: boolean;
}> {
  const distros: Array<{ readonly name: string; readonly isDefault: boolean }> = [];
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed || /^NAME\s+STATE\s+VERSION$/iu.test(trimmed)) continue;
    const isDefault = trimmed.startsWith("*");
    const normalized = trimmed.replace(/^\*\s*/u, "");
    const match = /^(\S+)\s+/u.exec(normalized);
    if (match?.[1]) {
      distros.push({ name: match[1], isDefault });
    }
  }
  return distros;
}

export function resolveWindowsSideWslBinaryCandidates(
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): ReadonlyArray<string> {
  const candidates: string[] = [];
  const envPath = env.BIBCODE_WSL_SERVER_BINARY?.trim();
  if (envPath) {
    candidates.push(envPath);
  }
  for (const triple of ["x86_64-unknown-linux-gnu", "aarch64-unknown-linux-gnu"]) {
    for (const profile of ["debug", "release"]) {
      candidates.push(NodePath.win32.join(cwd, "target", triple, profile, "bibcode"));
    }
  }
  return candidates;
}

function isRegularFile(path: string): boolean {
  try {
    return NodeFS.statSync(path).isFile();
  } catch {
    return false;
  }
}

export function verifyLiveWslPrerequisites(options: {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fileExists?: (path: string) => boolean;
  readonly wslRunner?: (args: ReadonlyArray<string>) => CommandExecResult;
}):
  | {
      readonly ok: true;
      readonly distro: string;
      readonly linuxBinary: string;
      readonly wslHome: string;
    }
  | { readonly ok: false; readonly reason: string } {
  const fileExists = options.fileExists ?? isRegularFile;
  const wslRunner = options.wslRunner ?? runWslDefault;

  const candidates = resolveWindowsSideWslBinaryCandidates(options.cwd, options.env);
  const windowsCandidate = candidates.find((candidate) => fileExists(candidate));
  if (!windowsCandidate) {
    return {
      ok: false,
      reason:
        "Unavailable evidence: no Windows-side Linux bibcode server binary found in BIBCODE_WSL_SERVER_BINARY or target/<linux-triple>/{debug,release}/bibcode.",
    };
  }

  const listResult = wslRunner(["-l", "-v"]);
  if (listResult.status !== 0) {
    return {
      ok: false,
      reason: `Unavailable evidence: wsl.exe -l -v exited with status ${String(listResult.status)} (${listResult.stderr.trim() || "no details"}).`,
    };
  }
  const distros = parseWslDistroList(listResult.stdout);
  const targetDistro = distros.find((d) => d.isDefault) ?? distros[0];
  if (!targetDistro) {
    return {
      ok: false,
      reason: "Unavailable evidence: WSL has no installed Linux distributions.",
    };
  }

  const wslPathResult = wslRunner([
    "-d",
    targetDistro.name,
    "--",
    "wslpath",
    "-a",
    windowsCandidate,
  ]);
  const linuxBinary = wslPathResult.stdout.trim().split(/\r?\n/u)[0]?.trim() ?? "";
  if (wslPathResult.status !== 0 || !linuxBinary.startsWith("/")) {
    return {
      ok: false,
      reason: `Unavailable evidence: wslpath -a failed for ${windowsCandidate} inside WSL distro ${targetDistro.name}.`,
    };
  }

  const execCheck = wslRunner(["-d", targetDistro.name, "--", "test", "-x", linuxBinary]);
  if (execCheck.status !== 0) {
    return {
      ok: false,
      reason: `Unavailable evidence: Linux bibcode binary ${linuxBinary} is not executable in WSL distro ${targetDistro.name}.`,
    };
  }

  const envProbe = wslRunner(["-d", targetDistro.name, "--", "env"]);
  if (envProbe.status !== 0) {
    return {
      ok: false,
      reason: `Unavailable evidence: wsl.exe -d ${targetDistro.name} -- env failed with status ${String(envProbe.status)}.`,
    };
  }
  const bibcodeHomeLine = envProbe.stdout
    .split(/\r?\n/u)
    .find((line) => line.startsWith("BIBCODE_HOME="));
  const wslHome = bibcodeHomeLine?.slice("BIBCODE_HOME=".length) ?? "";
  if (
    wslHome.length === 0 ||
    !wslHome.startsWith("/") ||
    wslHome.includes("\r") ||
    wslHome.includes("\0") ||
    wslHome.endsWith("/.bibcode")
  ) {
    return {
      ok: false,
      reason: `Unavailable evidence: WSL distro ${targetDistro.name} BIBCODE_HOME from noninteractive env is missing or not an isolated absolute Linux path (${wslHome || "unset"}).`,
    };
  }

  return {
    ok: true,
    distro: targetDistro.name,
    linuxBinary,
    wslHome,
  };
}

const CLIENT_VALIDATION_SSH_ERRORS: ReadonlySet<string> = new Set([
  "SSH host or alias is required.",
  "SSH port must be between 1 and 65535.",
]);

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isProcessOrCdpDead(error: unknown, isProcessExited?: () => boolean): boolean {
  if (isProcessExited?.()) return true;
  const message = formatErrorMessage(error);
  return /CDP connection closed|CDP connection failed|CDP .+ timed out|Target closed|Session closed|WebSocket is not open/iu.test(
    message,
  );
}

export async function runWindowsReleaseSmokeScenarios(
  driver: BoundedCdpDriver,
  capabilities: WindowsReleaseSmokeScenarioCapabilities,
): Promise<WindowsReleaseSmokeScenarioRun> {
  const stepTimeoutMs = capabilities.stepTimeoutMs ?? 20_000;
  const powerShell = capabilities.powerShell ?? runWindowsPowerShell;
  const runWhoamiGroups = capabilities.runWhoamiGroups ?? runWhoamiGroupsDefault;
  const env = capabilities.env ?? process.env;
  const cwd = capabilities.cwd ?? process.cwd();
  const scenarios: SmokeScenarioResult[] = [];

  if (capabilities.allowElevatedFirewall) {
    assertHostIsElevated(runWhoamiGroups);
    const existingRules = queryBiBCodeRemoteAccessRules(powerShell);
    if (existingRules.length > 0) {
      throw new WindowsReleaseSmokeError(
        `Refusing --allow-elevated-firewall because BiBCode Remote Access rule already exists before smoke run (program=${String(existingRules[0]?.program)}).`,
      );
    }
  }

  let processOrCdpDead = false;
  let shareSummary:
    | {
        readonly settled: boolean;
        readonly addressOptions: ReadonlyArray<string>;
        readonly exposureText: string;
      }
    | undefined;

  // 1. Open Settings -> Remote servers -> Share this host and assert advertised endpoints & exposure settle.
  try {
    shareSummary = await driver.evaluate<{
      readonly settled: boolean;
      readonly addressOptions: ReadonlyArray<string>;
      readonly exposureText: string;
    }>(
      `/* smokeStep:openShareThisHost */ (async () => {
        const deadline = Date.now() + ${String(stepTimeoutMs)};
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const clickByText = (selector, text) => {
          const el = Array.from(document.querySelectorAll(selector)).find((node) => (node.textContent || "").trim().includes(text));
          if (!el) return false;
          el.click();
          return true;
        };
        while (Date.now() < deadline) {
          const manage = document.querySelector('[data-testid="environment-rail-manage"]');
          if (manage) { manage.click(); break; }
          if (document.querySelector('[role="tab"]')) break;
          await sleep(50);
        }
        while (Date.now() < deadline) {
          if (clickByText('[role="tab"]', 'Share this host')) break;
          await sleep(50);
        }
        while (Date.now() < deadline) {
          const select = document.querySelector('select[aria-label="Share address"]');
          const refresh = document.querySelector('button[aria-label="Refresh addresses"]');
          const text = document.body.innerText || "";
          const settled = text.includes("Limited to this machine.") || text.includes("Reachable at") || text.includes("Reachable from the network.") || text.includes("WSL network address is unavailable.");
          if (select && refresh && settled && !text.includes("Loading…")) {
            refresh.click();
            await sleep(100);
            return {
              settled: true,
              addressOptions: Array.from(select.querySelectorAll('option')).map((o) => o.textContent || o.value),
              exposureText: text.includes("Limited to this machine.") ? "Limited to this machine." : "Network reachable"
            };
          }
          await sleep(50);
        }
        throw new Error("Timed out waiting for Share this host tab and exposure state to settle.");
      })()`,
      stepTimeoutMs + 2_000,
    );
    if (!shareSummary.settled) {
      throw new WindowsReleaseSmokeError("Share this host tab did not settle.");
    }
    scenarios.push({
      id: "share-this-host",
      evidenceClass: "native",
      status: "passed",
      detail: `Settled with ${String(shareSummary.addressOptions.length)} share address option(s); exposure=${shareSummary.exposureText}`,
    });
  } catch (error) {
    const message = formatErrorMessage(error);
    scenarios.push({
      id: "share-this-host",
      evidenceClass: "native",
      status: "failed",
      detail: "Share this host verification failed.",
      error: message,
    });
    processOrCdpDead = isProcessOrCdpDead(error, capabilities.isProcessExited);
  }

  // 2. Elevated Generate + Firewall verification (or unavailable evidence).
  if (!processOrCdpDead) {
    if (!capabilities.allowElevatedFirewall) {
      scenarios.push({
        id: "elevated-generate-firewall",
        evidenceClass: "unavailable",
        status: "unavailable",
        detail: "Wide Generate pairing offer and firewall mutation skipped.",
        unavailableReason:
          "Unavailable evidence: --allow-elevated-firewall was not passed; wide Generate and Windows Firewall mutation were not executed.",
      });
    } else if (!shareSummary?.settled) {
      scenarios.push({
        id: "elevated-generate-firewall",
        evidenceClass: "native",
        status: "failed",
        detail: "Elevated Generate skipped because Share this host did not settle.",
        error: "Share this host scenario failed before elevated Generate.",
      });
    } else {
      let widenedByThisRun = false;
      let scenarioFailure: unknown;
      try {
        widenedByThisRun = true;
        const offer = await driver.evaluate<{
          readonly pairingCode: string;
          readonly browserUrl: string;
        }>(
          `/* smokeStep:generateWideOffer */ (async () => {
            const deadline = Date.now() + ${String(stepTimeoutMs)};
            const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
            const another = document.querySelector('[aria-label="Another device"]');
            if (another) another.click();
            const select = document.querySelector('select[aria-label="Share address"]');
            if (!select || select.options.length === 0) {
              throw new Error("No network share address option available for Another device Generate.");
            }
            const genBtn = Array.from(document.querySelectorAll('button')).find((b) => (b.textContent || "").includes("Generate pairing offer"));
            if (!genBtn || genBtn.disabled) {
              throw new Error("Generate pairing offer button is missing or disabled.");
            }
            genBtn.click();
            while (Date.now() < deadline) {
              const text = document.body.innerText || "";
              if (text.includes("Pairing code") && text.includes("BiBCode link")) {
                const codes = Array.from(document.querySelectorAll('code')).map((c) => c.textContent || "");
                return { pairingCode: codes[0] || "", browserUrl: codes[2] || "" };
              }
              await sleep(50);
            }
            throw new Error("Timed out waiting for generated pairing offer panel.");
          })()`,
          stepTimeoutMs + 2_000,
        );
        if (!offer.pairingCode) {
          throw new WindowsReleaseSmokeError(
            "Generated pairing offer rendered empty pairing code.",
          );
        }

        const rulesAfterGenerate = queryBiBCodeRemoteAccessRules(powerShell);
        if (rulesAfterGenerate.length !== 1) {
          throw new WindowsReleaseSmokeError(
            `Expected 1 BiBCode Remote Access rule after widening, found ${String(rulesAfterGenerate.length)}.`,
          );
        }
        assertRuleMatchesExpectedShareGrant(rulesAfterGenerate[0]!, capabilities.executable);

        // Re-check exclusive ownership immediately before revoking!
        const rulesBeforeRevoke = queryBiBCodeRemoteAccessRules(powerShell);
        const canonicalExe = normalizeWindowsProgramPath(capabilities.executable);
        const ownedBeforeRevoke =
          rulesBeforeRevoke.length === 1 &&
          rulesBeforeRevoke[0]!.program !== null &&
          normalizeWindowsProgramPath(rulesBeforeRevoke[0]!.program) === canonicalExe;
        if (!ownedBeforeRevoke) {
          throw new WindowsReleaseSmokeError(
            `Refusing normal revoke because BiBCode Remote Access firewall rule ownership changed (found ${String(rulesBeforeRevoke.length)} rule(s), program=${String(rulesBeforeRevoke[0]?.program)}).`,
          );
        }

        await driver.evaluate(
          `/* smokeStep:revokeGeneratedOffer */ (async () => {
            const deadline = Date.now() + ${String(stepTimeoutMs)};
            const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
            const revokeBtn = Array.from(document.querySelectorAll('button')).find((b) => (b.textContent || "").trim() === "Revoke");
            if (!revokeBtn) throw new Error("Revoke button not found on Share tab.");
            revokeBtn.click();
            while (Date.now() < deadline) {
              const text = document.body.innerText || "";
              if (!text.includes("Revoking…") && text.includes("Limited to this machine.")) {
                return { revoked: true, offerVisible: false };
              }
              await sleep(50);
            }
            throw new Error("Timed out waiting for Revoke to restore local-only exposure.");
          })()`,
          stepTimeoutMs + 2_000,
        );

        const remainingAfterRevoke = queryBiBCodeRemoteAccessRules(powerShell).filter(
          (rule) =>
            rule.program !== null && normalizeWindowsProgramPath(rule.program) === canonicalExe,
        );
        if (remainingAfterRevoke.length > 0) {
          throw new WindowsReleaseSmokeError(
            `BiBCode Remote Access rule remained after Revoke for ${capabilities.executable}.`,
          );
        }
      } catch (error) {
        scenarioFailure = error;
      } finally {
        if (widenedByThisRun) {
          try {
            cleanupOwnedRemoteAccessFirewallRules(capabilities.executable, powerShell);
          } catch (cleanupError) {
            if (scenarioFailure === undefined) {
              scenarioFailure = cleanupError;
            } else {
              scenarioFailure = new WindowsReleaseSmokeError(
                `${formatErrorMessage(scenarioFailure)} (firewall cleanup error: ${formatErrorMessage(cleanupError)})`,
              );
            }
          }
        }
      }
      if (scenarioFailure !== undefined) {
        scenarios.push({
          id: "elevated-generate-firewall",
          evidenceClass: "native",
          status: "failed",
          detail: "Elevated Generate and firewall verification failed.",
          error: formatErrorMessage(scenarioFailure),
        });
        processOrCdpDead = isProcessOrCdpDead(scenarioFailure, capabilities.isProcessExited);
      } else {
        scenarios.push({
          id: "elevated-generate-firewall",
          evidenceClass: "native",
          status: "passed",
          detail:
            "Verified loopback-to-wide Generate, exact BiBCode Remote Access rule, pre-revoke ownership, and clean revoke.",
        });
      }
    }
  }

  // 3. Native SSH discovery and connection initiation via test-user@127.0.0.1:<refused-port>.
  if (!processOrCdpDead) {
    try {
      const refusedPort = capabilities.reserveRefusedPort
        ? await capabilities.reserveRefusedPort()
        : await reserveFreeLoopbackPort();
      await driver.evaluate(
        `/* smokeStep:discoverSshHosts */ (async () => {
          const deadline = Date.now() + ${String(stepTimeoutMs)};
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          const connectTab = Array.from(document.querySelectorAll('[role="tab"]')).find((node) => (node.textContent || "").includes("Connect to a host"));
          if (connectTab) connectTab.click();
          while (Date.now() < deadline) {
            const addBtn = document.querySelector('button[aria-label="Add Server"]');
            if (addBtn) { addBtn.click(); break; }
            await sleep(50);
          }
          while (Date.now() < deadline) {
            const dialog = document.querySelector('[role="dialog"]');
            const sshBtn = dialog && Array.from(dialog.querySelectorAll('button')).find((b) => (b.textContent || "").includes("SSH"));
            if (sshBtn) { sshBtn.click(); break; }
            await sleep(50);
          }
          while (Date.now() < deadline) {
            const dialog = document.querySelector('[role="dialog"]');
            const refresh = dialog && Array.from(dialog.querySelectorAll('button')).find((b) => (b.textContent || "").trim() === "Refresh");
            if (refresh && !refresh.disabled) {
              refresh.click();
              await sleep(100);
              return { settled: true, hostCount: 0 };
            }
            await sleep(50);
          }
          throw new Error("Timed out waiting for SSH discovery inside Add Server dialog.");
        })()`,
        stepTimeoutMs + 2_000,
      );

      const sshResult = await driver.evaluate<{
        readonly errorText: string;
        readonly dialogClosed: boolean;
      }>(
        `/* smokeStep:submitManualSsh */ (async () => {
          const deadline = Date.now() + ${String(stepTimeoutMs)};
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          const setReactInput = (input, value) => {
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
            setter.call(input, value);
            input.dispatchEvent(new Event("input", { bubbles: true }));
            input.dispatchEvent(new Event("change", { bubbles: true }));
          };
          const dialog = document.querySelector('[role="dialog"]');
          if (!dialog) throw new Error("Add Server dialog is not open.");
          const findInput = (labelText) => {
            const label = Array.from(dialog.querySelectorAll('label')).find((l) => (l.textContent || "").includes(labelText));
            return label ? label.querySelector('input') : null;
          };
          const hostInput = findInput("SSH host or alias");
          const userInput = findInput("Username");
          const portInput = findInput("Port");
          if (!hostInput || !userInput || !portInput) throw new Error("Manual SSH inputs not found.");
          setReactInput(hostInput, "127.0.0.1");
          setReactInput(userInput, "test-user");
          setReactInput(portInput, ${JSON.stringify(String(refusedPort))});
          const submitBtn = Array.from(dialog.querySelectorAll('button')).find((b) => (b.textContent || "").trim() === "Add environment" && b.className.includes("w-full"));
          if (!submitBtn) throw new Error("Manual SSH Add environment button not found.");
          submitBtn.click();
          while (Date.now() < deadline) {
            const err = dialog.querySelector('.text-destructive');
            if (err && (err.textContent || "").trim().length > 0 && !submitBtn.disabled) {
              const text = err.textContent.trim();
              document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
              return { errorText: text, dialogClosed: true };
            }
            await sleep(50);
          }
          throw new Error("Timed out waiting for native desktop_bridge_ensure_ssh_environment error.");
        })()`,
        stepTimeoutMs + 2_000,
      );
      if (!sshResult.errorText || CLIENT_VALIDATION_SSH_ERRORS.has(sshResult.errorText)) {
        throw new WindowsReleaseSmokeError(
          `SSH initiation did not prove native desktop_bridge_ensure_ssh_environment execution (error=${sshResult.errorText}).`,
        );
      }
      scenarios.push({
        id: "native-ssh-initiation",
        evidenceClass: "native",
        status: "passed",
        detail: `Native SSH bridge executed against test-user@127.0.0.1:${String(refusedPort)} and returned: ${sshResult.errorText}`,
      });
    } catch (error) {
      scenarios.push({
        id: "native-ssh-initiation",
        evidenceClass: "native",
        status: "failed",
        detail: "Native SSH initiation scenario failed.",
        error: formatErrorMessage(error),
      });
      processOrCdpDead = isProcessOrCdpDead(error, capabilities.isProcessExited);
    }
  }

  // 4. WSL settings inspect + capability-gated live WSL toggle.
  let wslInspect:
    | {
        readonly settled: boolean;
        readonly available: boolean;
        readonly selectedValue: string;
        readonly statusText: string;
      }
    | undefined;
  if (!processOrCdpDead) {
    try {
      wslInspect = await driver.evaluate<{
        readonly settled: boolean;
        readonly available: boolean;
        readonly selectedValue: string;
        readonly statusText: string;
      }>(
        `/* smokeStep:inspectWslSettings */ (async () => {
          const deadline = Date.now() + ${String(stepTimeoutMs)};
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          const navBtn = Array.from(document.querySelectorAll('button, a')).find((node) => (node.textContent || "").trim() === "Local environment");
          if (!navBtn) throw new Error("Local environment settings nav item not found.");
          navBtn.click();
          while (Date.now() < deadline) {
            const text = document.body.innerText || "";
            if (text.includes("WSL backend") && !text.includes("Loading WSL backend settings…")) {
              const trigger = document.querySelector('button[aria-label="WSL backend"]');
              const unavailable = text.includes("WSL is unavailable.") || text.includes("WSL backend unavailable");
              return {
                settled: true,
                available: Boolean(trigger) && !unavailable,
                selectedValue: trigger ? (trigger.textContent || "").trim() : "unavailable",
                statusText: unavailable ? "WSL backend unavailable" : "WSL backend"
              };
            }
            await sleep(50);
          }
          throw new Error("Timed out waiting for Local environment WSL settings to settle.");
        })()`,
        stepTimeoutMs + 2_000,
      );
      if (!wslInspect.settled) {
        throw new WindowsReleaseSmokeError("Local environment WSL settings did not settle.");
      }
      scenarios.push({
        id: "wsl-settings-inspect",
        evidenceClass: "native",
        status: "passed",
        detail: `Inspected Local environment WSL controls (available=${String(wslInspect.available)}, value=${wslInspect.selectedValue}).`,
      });
    } catch (error) {
      wslInspect = undefined;
      scenarios.push({
        id: "wsl-settings-inspect",
        evidenceClass: "native",
        status: "failed",
        detail: "Local environment WSL settings inspection failed.",
        error: formatErrorMessage(error),
      });
      processOrCdpDead = isProcessOrCdpDead(error, capabilities.isProcessExited);
    }
  }

  if (!processOrCdpDead) {
    if (!capabilities.allowLiveWsl) {
      scenarios.push({
        id: "wsl-live-restart",
        evidenceClass: "unavailable",
        status: "unavailable",
        detail: "Live WSL backend toggle skipped.",
        unavailableReason:
          "Unavailable evidence: --allow-live-wsl was not passed; live WSL backend toggle was not executed.",
      });
    } else if (!wslInspect) {
      scenarios.push({
        id: "wsl-live-restart",
        evidenceClass: "native",
        status: "failed",
        detail: "Live WSL backend toggle skipped because WSL settings inspection failed.",
        error: "WSL settings inspection failed before live WSL toggle.",
      });
    } else {
      try {
        const wslPrereq = verifyLiveWslPrerequisites({
          cwd,
          env,
          ...(capabilities.fileExists ? { fileExists: capabilities.fileExists } : {}),
          ...(capabilities.wslRunner ? { wslRunner: capabilities.wslRunner } : {}),
        });
        if (!wslPrereq.ok || !wslInspect.available) {
          scenarios.push({
            id: "wsl-live-restart",
            evidenceClass: "unavailable",
            status: "unavailable",
            detail: "Live WSL prerequisites were not satisfied; WSL was not toggled.",
            unavailableReason: !wslPrereq.ok
              ? wslPrereq.reason
              : "Unavailable evidence: Local environment UI reported WSL backend unavailable.",
          });
        } else {
          await driver.evaluate(
            `/* smokeStep:toggleWslOn */ (async () => {
              const deadline = Date.now() + ${String(stepTimeoutMs)};
              const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
              const trigger = document.querySelector('button[aria-label="WSL backend"]');
              if (!trigger) throw new Error("WSL backend selector not found.");
              trigger.click();
              while (Date.now() < deadline) {
                const options = Array.from(document.querySelectorAll('[role="option"]'));
                const match = options.find((o) => (o.textContent || "").includes(${JSON.stringify(wslPrereq.distro)})) || options.find((o) => (o.textContent || "").trim() !== "Off");
                if (match) { match.click(); break; }
                await sleep(50);
              }
              while (Date.now() < deadline) {
                const confirm = Array.from(document.querySelectorAll('button')).find((b) => (b.textContent || "").trim() === "Run both backends");
                if (confirm) { confirm.click(); break; }
                await sleep(50);
              }
              while (Date.now() < deadline) {
                if (document.querySelector('[aria-label="Run WSL only"]')) return { enabled: true, distro: ${JSON.stringify(wslPrereq.distro)} };
                await sleep(50);
              }
              throw new Error("Timed out waiting for WSL backend to enable.");
            })()`,
            stepTimeoutMs + 2_000,
          );

          await driver.evaluate(
            `/* smokeStep:toggleWslOff */ (async () => {
              const deadline = Date.now() + ${String(stepTimeoutMs)};
              const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
              const trigger = document.querySelector('button[aria-label="WSL backend"]');
              if (!trigger) throw new Error("WSL backend selector not found.");
              trigger.click();
              while (Date.now() < deadline) {
                const offOption = Array.from(document.querySelectorAll('[role="option"]')).find((o) => (o.textContent || "").trim() === "Off");
                if (offOption) { offOption.click(); break; }
                await sleep(50);
              }
              while (Date.now() < deadline) {
                const confirm = Array.from(document.querySelectorAll('button')).find((b) => (b.textContent || "").trim() === "Disable WSL");
                if (confirm) { confirm.click(); break; }
                if (!document.querySelector('[aria-label="Run WSL only"]')) return { enabled: false };
                await sleep(50);
              }
              while (Date.now() < deadline) {
                if (!document.querySelector('[aria-label="Run WSL only"]')) return { enabled: false };
                await sleep(50);
              }
              throw new Error("Timed out waiting for WSL backend to stop.");
            })()`,
            stepTimeoutMs + 2_000,
          );

          scenarios.push({
            id: "wsl-live-restart",
            evidenceClass: "native",
            status: "passed",
            detail: `Toggled live WSL backend on and off cleanly for distro ${wslPrereq.distro} using ${wslPrereq.linuxBinary} and BIBCODE_HOME=${wslPrereq.wslHome}.`,
          });
        }
      } catch (error) {
        scenarios.push({
          id: "wsl-live-restart",
          evidenceClass: "native",
          status: "failed",
          detail: "Live WSL backend toggle scenario failed.",
          error: formatErrorMessage(error),
        });
      }
    }
  }

  return {
    executableSha256: capabilities.executableSha256,
    scenarios,
    hasFailures: scenarios.some((scenario) => scenario.status === "failed"),
  };
}

export interface WindowsReleaseSmokeReport {
  readonly executable: string;
  readonly executableSha256: string;
  readonly sha256VerifiedAgainstExpected: boolean;
  readonly isolatedRunRoot: string;
  readonly cdpPort: number;
  readonly scenarios: ReadonlyArray<SmokeScenarioResult>;
  readonly cleanShutdown: {
    readonly method: "WM_CLOSE";
    readonly exitCode: number;
    readonly passed: boolean;
  };
  readonly event1000CanonicalCrashCount: number;
  readonly event1000Crashes: ReadonlyArray<WindowsEvent1000CrashRecord>;
  readonly passed: boolean;
}

export interface SmokeSignalSource {
  on(event: "SIGINT" | "SIGTERM", listener: () => void): unknown;
  off(event: "SIGINT" | "SIGTERM", listener: () => void): unknown;
}

class SmokeInterruptedError extends WindowsReleaseSmokeError {
  readonly signal: "SIGINT" | "SIGTERM";
  constructor(signal: "SIGINT" | "SIGTERM") {
    super(`Windows release smoke interrupted by ${signal}.`);
    this.signal = signal;
  }
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    const reason = signal.reason;
    return Promise.reject(
      reason instanceof Error
        ? reason
        : new WindowsReleaseSmokeError("Windows release smoke aborted."),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      const reason = signal.reason;
      reject(
        reason instanceof Error
          ? reason
          : new WindowsReleaseSmokeError("Windows release smoke aborted."),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function formatEvent1000CrashSummary(crashes: ReadonlyArray<WindowsEvent1000CrashRecord>): string {
  return crashes
    .map(
      (crash) =>
        `[${crash.timeCreatedIso} pid=${crash.faultingProcessId || "unknown"} code=${crash.exceptionCode || "unknown"} path=${crash.faultingApplicationPath}]`,
    )
    .join(", ");
}

export async function runWindowsReleaseSmoke(
  args: WindowsReleaseSmokeArgs,
  options: {
    readonly platform?: NodeJS.Platform;
    readonly lockDir?: string;
    readonly accountKey?: string;
    readonly assertNoRunning?: () => void;
    readonly snapshotDeepLink?: (snapshotPath: string) => () => void;
    readonly launchDesktop?: (
      paths: IsolatedSmokePaths,
      launchOptions?: { readonly signal?: AbortSignal },
    ) => Promise<IsolatedDesktopSession>;
    readonly queryEvent1000?: (input: {
      readonly executable: string;
      readonly startedAtMs: number;
      readonly exitedAtMs: number;
    }) => Promise<ReadonlyArray<WindowsEvent1000CrashRecord>>;
    readonly powerShell?: PowerShellRunner;
    readonly runWhoamiGroups?: () => CommandExecResult;
    readonly wslRunner?: (args: ReadonlyArray<string>) => CommandExecResult;
    readonly fileExists?: (path: string) => boolean;
    readonly isPidAlive?: (pid: number) => boolean;
    readonly signalSource?: SmokeSignalSource;
  } = {},
): Promise<WindowsReleaseSmokeReport> {
  // oxlint-disable-next-line bibcode/no-global-process-runtime -- Standalone CLI checks host platform at entry and supports injection in tests.
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    throw new WindowsReleaseSmokeError(
      `smoke-windows-release runs only on Windows (win32), received ${platform}.`,
    );
  }

  const lock = acquireSmokeAccountLock({
    ...(options.lockDir ? { lockDir: options.lockDir } : {}),
    ...(options.accountKey ? { accountKey: options.accountKey } : {}),
    ...(options.isPidAlive ? { isPidAlive: options.isPidAlive } : {}),
  });

  // oxlint-disable-next-line bibcode/no-global-process-runtime -- Signal cleanup binds to process in standalone runs and accepts test injection.
  const signalSource = options.signalSource ?? process;
  const abortController = new AbortController();
  const handleSignal = (signal: "SIGINT" | "SIGTERM") => {
    if (!abortController.signal.aborted) {
      abortController.abort(new SmokeInterruptedError(signal));
    }
  };
  const onSigInt = () => handleSignal("SIGINT");
  const onSigTerm = () => handleSignal("SIGTERM");
  signalSource.on("SIGINT", onSigInt);
  signalSource.on("SIGTERM", onSigTerm);

  let restoreDeepLink: (() => void) | undefined;
  let isolated: IsolatedSmokePaths | undefined;
  let session: IsolatedDesktopSession | undefined;
  let finalReport: WindowsReleaseSmokeReport | undefined;
  let primaryError: unknown;
  const teardownErrors: string[] = [];
  let skipIsolatedCleanup = false;

  try {
    isolated = assertSafeIsolatedSmokePaths({
      executable: args.executable,
      ...(args.bibcodeHomeParent ? { bibcodeHomeParent: args.bibcodeHomeParent } : {}),
    });
    const shaResult = verifyExecutableSha256(isolated.executable, args.expectedSha256);
    (options.assertNoRunning ?? assertNoRunningDesktopInstance)();
    restoreDeepLink = options.snapshotDeepLink
      ? options.snapshotDeepLink(isolated.registrySnapshotPath)
      : snapshotAndRestoreDeepLinkHandler({
          snapshotPath: isolated.registrySnapshotPath,
          ...(options.powerShell ? { powerShell: options.powerShell } : {}),
        });

    session = options.launchDesktop
      ? await raceWithAbort(
          options.launchDesktop(isolated, { signal: abortController.signal }),
          abortController.signal,
        )
      : await launchIsolatedShippedDesktop(
          {
            executable: isolated.executable,
            bibcodeHome: isolated.bibcodeHome,
            webview2UserDataDir: isolated.webview2UserDataDir,
            ...(args.cdpPort !== undefined ? { cdpPort: args.cdpPort } : {}),
            timeoutMs: args.timeoutMs,
          },
          { signal: abortController.signal },
        );

    let scenarioRun: WindowsReleaseSmokeScenarioRun = {
      executableSha256: shaResult.sha256,
      scenarios: [],
      hasFailures: false,
    };
    let scenarioUnexpectedError: unknown;
    try {
      scenarioRun = await raceWithAbort(
        runWindowsReleaseSmokeScenarios(session.driver, {
          executable: isolated.executable,
          executableSha256: shaResult.sha256,
          allowElevatedFirewall: args.allowElevatedFirewall,
          allowLiveWsl: args.allowLiveWsl,
          isProcessExited: () => session?.getExitInfo().exited ?? false,
          ...(options.powerShell ? { powerShell: options.powerShell } : {}),
          ...(options.runWhoamiGroups ? { runWhoamiGroups: options.runWhoamiGroups } : {}),
          ...(options.wslRunner ? { wslRunner: options.wslRunner } : {}),
          ...(options.fileExists ? { fileExists: options.fileExists } : {}),
        }),
        abortController.signal,
      );
    } catch (error) {
      if (error instanceof SmokeInterruptedError) {
        throw error;
      }
      scenarioUnexpectedError = error;
    }

    let exitedAtMs: number;
    let cleanShutdown: {
      readonly method: "WM_CLOSE";
      readonly exitCode: number;
      readonly passed: boolean;
    };
    let shutdownError: unknown;

    const preShutdownExit = session.getExitInfo();
    if (preShutdownExit.exited) {
      exitedAtMs = preShutdownExit.exitedAtMs ?? Date.now();
      cleanShutdown = {
        method: "WM_CLOSE",
        exitCode: preShutdownExit.code ?? 1,
        passed: false,
      };
      shutdownError = new WindowsReleaseSmokeError(
        `Desktop process exited before WM_CLOSE shutdown (code=${String(preShutdownExit.code)}, signal=${String(preShutdownExit.signal)}).`,
      );
    } else {
      try {
        const shutdownResult = await raceWithAbort(
          session.shutdown(Math.min(15_000, args.timeoutMs)),
          abortController.signal,
        );
        exitedAtMs = shutdownResult.exitedAtMs;
        cleanShutdown = {
          method: "WM_CLOSE",
          exitCode: shutdownResult.exitCode,
          passed: shutdownResult.exitCode === 0,
        };
      } catch (error) {
        if (error instanceof SmokeInterruptedError) {
          throw error;
        }
        shutdownError = error;
        try {
          await session.dispose();
        } catch (disposeError) {
          teardownErrors.push(`post-shutdown dispose: ${formatErrorMessage(disposeError)}`);
        }
        const postExit = session.getExitInfo();
        exitedAtMs = postExit.exitedAtMs ?? Date.now();
        cleanShutdown = {
          method: "WM_CLOSE",
          exitCode: postExit.code ?? 1,
          passed: false,
        };
      }
    }

    let crashes: ReadonlyArray<WindowsEvent1000CrashRecord> = [];
    let event1000Error: unknown;
    try {
      crashes = await raceWithAbort(
        options.queryEvent1000
          ? options.queryEvent1000({
              executable: isolated.executable,
              startedAtMs: session.startedAtMs,
              exitedAtMs,
            })
          : queryWindowsEvent1000Crashes({
              executable: isolated.executable,
              startedAtMs: session.startedAtMs,
              exitedAtMs,
              ...(options.powerShell ? { powerShell: options.powerShell } : {}),
            }),
        abortController.signal,
      );
    } catch (error) {
      if (error instanceof SmokeInterruptedError) {
        throw error;
      }
      event1000Error = error;
    }

    const report: WindowsReleaseSmokeReport = {
      executable: isolated.executable,
      executableSha256: shaResult.sha256,
      sha256VerifiedAgainstExpected: shaResult.verifiedAgainstExpected,
      isolatedRunRoot: isolated.runRoot,
      cdpPort: session.cdpPort,
      scenarios: scenarioRun.scenarios,
      cleanShutdown,
      event1000CanonicalCrashCount: crashes.length,
      event1000Crashes: crashes,
      passed:
        scenarioUnexpectedError === undefined &&
        shutdownError === undefined &&
        event1000Error === undefined &&
        !scenarioRun.hasFailures &&
        cleanShutdown.passed &&
        crashes.length === 0,
    };

    if (args.jsonOut) {
      NodeFS.mkdirSync(NodePath.dirname(args.jsonOut), { recursive: true });
      NodeFS.writeFileSync(args.jsonOut, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }

    if (!report.passed) {
      const failedScenarios = scenarioRun.scenarios.filter((s) => s.status === "failed");
      const parts: string[] = [
        `Event 1000 canonical crashes=${String(crashes.length)}`,
        `cleanShutdown=${String(report.cleanShutdown.passed)}`,
      ];
      if (failedScenarios.length > 0) {
        parts.push(
          `failedScenarios=${failedScenarios.map((s) => `${s.id} (${s.error ?? s.detail})`).join("; ")}`,
        );
      }
      if (crashes.length > 0) {
        parts.push(`event1000Records=[${formatEvent1000CrashSummary(crashes)}]`);
      }
      if (scenarioUnexpectedError !== undefined) {
        parts.push(`scenarioError=${formatErrorMessage(scenarioUnexpectedError)}`);
      }
      if (shutdownError !== undefined) {
        parts.push(`shutdownError=${formatErrorMessage(shutdownError)}`);
      }
      if (event1000Error !== undefined) {
        parts.push(`event1000QueryError=${formatErrorMessage(event1000Error)}`);
      }
      throw new WindowsReleaseSmokeError(`Windows release smoke failed: ${parts.join(", ")}.`);
    }

    finalReport = report;
  } catch (error) {
    primaryError = error;
  } finally {
    signalSource.off("SIGINT", onSigInt);
    signalSource.off("SIGTERM", onSigTerm);

    try {
      await session?.dispose();
    } catch (error) {
      teardownErrors.push(`dispose: ${formatErrorMessage(error)}`);
    }

    if (restoreDeepLink) {
      try {
        restoreDeepLink();
      } catch (error) {
        let backupNote = "";
        if (isolated && NodeFS.existsSync(isolated.registrySnapshotPath)) {
          const durableBackupPath = NodePath.join(
            isolated.parentDir,
            `${NodePath.basename(isolated.runRoot)}-deeplink-recovery.reg`,
          );
          try {
            NodeFS.copyFileSync(isolated.registrySnapshotPath, durableBackupPath);
            backupNote = ` Preserved registry snapshot outside runRoot at ${durableBackupPath}.`;
          } catch (copyError) {
            skipIsolatedCleanup = true;
            backupNote = ` Preserved runRoot at ${isolated.runRoot} because durable backup failed (${formatErrorMessage(copyError)}).`;
          }
        }
        teardownErrors.push(`restoreDeepLink: ${formatErrorMessage(error)}${backupNote}`);
      }
    }

    if (isolated && !skipIsolatedCleanup) {
      try {
        isolated.cleanup();
      } catch (error) {
        teardownErrors.push(`cleanup: ${formatErrorMessage(error)}`);
      }
    }

    try {
      lock.release();
    } catch (error) {
      teardownErrors.push(`lock.release: ${formatErrorMessage(error)}`);
    }
  }

  if (primaryError !== undefined) {
    if (teardownErrors.length > 0) {
      throw new WindowsReleaseSmokeError(
        `${formatErrorMessage(primaryError)} (teardown errors: ${teardownErrors.join("; ")})`,
        { cause: primaryError },
      );
    }
    throw primaryError;
  }

  if (teardownErrors.length > 0) {
    throw new WindowsReleaseSmokeError(
      `Windows release smoke teardown failed: ${teardownErrors.join("; ")}`,
    );
  }

  return finalReport!;
}

export async function runWindowsReleaseSmokeMain(
  isMain: boolean,
  argv: ReadonlyArray<string> = process.argv.slice(2),
): Promise<boolean> {
  if (!isMain) return false;
  try {
    const args = parseWindowsReleaseSmokeArgs(argv);
    const report = await runWindowsReleaseSmoke(args);
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.passed ? 0 : 1;
  } catch (error) {
    console.error(
      `[smoke-windows-release] ${error instanceof Error ? error.message : String(error)}`,
    );
    if (error instanceof SmokeInterruptedError) {
      process.exitCode = error.signal === "SIGTERM" ? 143 : 130;
    } else {
      process.exitCode = 1;
    }
  }
  return true;
}

void runWindowsReleaseSmokeMain(import.meta.main);
