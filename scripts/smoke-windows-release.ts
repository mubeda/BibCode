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

export function acquireSmokeAccountLock(
  options: {
    readonly lockDir?: string;
    readonly accountKey?: string;
    readonly pid?: number;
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
  let fd: number;
  try {
    fd = NodeFS.openSync(
      lockPath,
      NodeFS.constants.O_CREAT | NodeFS.constants.O_EXCL | NodeFS.constants.O_WRONLY,
      0o600,
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EEXIST") {
      throw new WindowsReleaseSmokeError(
        `Another Windows release smoke run holds lock ${lockPath}. Wait for it to finish before starting another run.`,
      );
    }
    throw new WindowsReleaseSmokeError(
      `Failed to acquire smoke account lock ${lockPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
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

function isRegistryKeyNotFound(result: CommandExecResult): boolean {
  const combined = `${result.stdout}\n${result.stderr}`;
  return /unable to find the specified registry key/iu.test(combined);
}

export function snapshotAndRestoreDeepLinkHandler(options: {
  readonly snapshotPath: string;
  readonly runReg?: RegRunner;
}): () => void {
  const runReg = options.runReg ?? runWindowsReg;
  const query = runReg(["query", DEEP_LINK_REGISTRY_KEY]);
  let existed = false;
  if (query.status === 0) {
    existed = true;
    const exported = runReg(["export", DEEP_LINK_REGISTRY_KEY, options.snapshotPath, "/y"]);
    if (exported.status !== 0 || !NodeFS.existsSync(options.snapshotPath)) {
      throw new WindowsReleaseSmokeError(
        `Failed to snapshot ${DEEP_LINK_REGISTRY_KEY}: ${exported.stderr.trim()}`,
      );
    }
  } else if (!isRegistryKeyNotFound(query)) {
    throw new WindowsReleaseSmokeError(
      `Failed to query ${DEEP_LINK_REGISTRY_KEY} (exit ${String(query.status)}): ${query.stderr.trim()}`,
    );
  }

  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    try {
      const deleted = runReg(["delete", DEEP_LINK_REGISTRY_KEY, "/f"]);
      if (deleted.status !== 0 && !isRegistryKeyNotFound(deleted)) {
        throw new WindowsReleaseSmokeError(
          `Failed to delete temporary ${DEEP_LINK_REGISTRY_KEY} handler (exit ${String(deleted.status)}): ${deleted.stderr.trim()}`,
        );
      }
      if (existed) {
        const imported = runReg(["import", options.snapshotPath]);
        if (imported.status !== 0) {
          throw new WindowsReleaseSmokeError(
            `Failed to restore ${DEEP_LINK_REGISTRY_KEY} from snapshot (exit ${String(imported.status)}): ${imported.stderr.trim()}`,
          );
        }
      }
    } finally {
      NodeFS.rmSync(options.snapshotPath, { force: true });
    }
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
  } = {},
): Promise<IsolatedDesktopSession> {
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
  try {
    target = await discoverTarget({
      launchedPid: pid,
      cdpPort,
      webview2UserDataDir: input.webview2UserDataDir,
      timeoutMs: Math.min(30_000, input.timeoutMs),
      isChildExited: () => exitedAtMs !== null,
      getExitDetail: () =>
        `exitCode=${String(exitCode)} signal=${String(exitSignal)}${stderrTail ? ` stderr=${stderrTail.trim()}` : ""}`,
    });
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
