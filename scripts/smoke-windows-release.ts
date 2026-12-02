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
import { normalizeWindowsProgramPath as normalizeProgramPathBase } from "./remove-test-firewall-rules.ts";

export interface WindowsReleaseSmokeErrorOptions extends ErrorOptions {
  readonly report?: WindowsReleaseSmokeReport;
}

export class WindowsReleaseSmokeError extends Error {
  override readonly name: string = "WindowsReleaseSmokeError";
  readonly report: WindowsReleaseSmokeReport | undefined;

  constructor(message: string, options?: WindowsReleaseSmokeErrorOptions) {
    super(message, options);
    this.report = options?.report;
  }
}

export class CdpPreDispatchError extends WindowsReleaseSmokeError {
  override readonly name = "CdpPreDispatchError";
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

export type SpawnSyncRunner = (
  command: string,
  args: ReadonlyArray<string>,
  options: NodeChildProcess.SpawnSyncOptions,
) => NodeChildProcess.SpawnSyncReturns<string | Buffer>;

const DEFAULT_TIMEOUT_MS = 90_000;
const DEFAULT_HOST_COMMAND_TIMEOUT_MS = 15_000;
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

function stripWin32LongPrefix(value: string): string {
  const trimmed = value.trim();
  if (/^\\\\\?\\UNC\\/iu.test(trimmed)) {
    return `\\\\${trimmed.slice(8)}`;
  }
  return trimmed.replace(/^\\\\\?\\/, "");
}

function normalizeWindowsProgramPath(value: string): string {
  return normalizeProgramPathBase(stripWin32LongPrefix(value));
}

function isWindowsDriveAbsolute(value: string): boolean {
  const cleaned = stripWin32LongPrefix(value).replaceAll("/", "\\");
  return /^[a-z]:\\/i.test(cleaned);
}

function isWindowsAbsoluteOrUnc(value: string): boolean {
  const cleaned = stripWin32LongPrefix(value).replaceAll("/", "\\");
  return /^[a-z]:\\/i.test(cleaned) || /^\\\\[^\\]+\\[^\\]+/u.test(cleaned);
}

function isSameOrDescendantPath(candidateNormalized: string, rootNormalized: string): boolean {
  return (
    candidateNormalized === rootNormalized || candidateNormalized.startsWith(`${rootNormalized}\\`)
  );
}

function isSameOrDescendantPosixPath(candidatePath: string, rootPath: string): boolean {
  const cleanCandidate = candidatePath.replace(/\/+$/u, "") || "/";
  const cleanRoot = rootPath.replace(/\/+$/u, "") || "/";
  return cleanCandidate === cleanRoot || cleanCandidate.startsWith(`${cleanRoot}/`);
}

function runBoundedSyncCommand(
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly timeoutMs?: number;
    readonly env?: NodeJS.ProcessEnv;
    readonly encoding?: "utf8";
    readonly stdio?: NodeChildProcess.StdioOptions;
    readonly spawnSync?: SpawnSyncRunner;
    readonly allowEnoentAsFailure?: boolean;
  } = {},
): {
  readonly status: number;
  readonly stdout: string | Buffer;
  readonly stderr: string | Buffer;
} {
  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_HOST_COMMAND_TIMEOUT_MS);
  const spawnSyncFn =
    options.spawnSync ??
    ((cmd, argv, opts) =>
      NodeChildProcess.spawnSync(cmd, [...argv], opts) as NodeChildProcess.SpawnSyncReturns<
        string | Buffer
      >);
  const result = spawnSyncFn(command, args, {
    ...(options.encoding ? { encoding: options.encoding } : {}),
    ...(options.env ? { env: options.env } : {}),
    stdio: options.stdio ?? ["ignore", "pipe", "pipe"],
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
  const errCode = (result.error as NodeJS.ErrnoException | undefined)?.code;
  if (errCode === "ETIMEDOUT" || result.signal !== null) {
    throw new WindowsReleaseSmokeError(
      `Host command ${command} ${args.join(" ")} timed out after ${String(timeoutMs)} ms (signal=${String(result.signal ?? "none")}).`,
    );
  }
  if (result.error) {
    if (options.allowEnoentAsFailure && errCode === "ENOENT") {
      return {
        status: 1,
        stdout: options.encoding === "utf8" ? "" : Buffer.alloc(0),
        stderr:
          options.encoding === "utf8"
            ? result.error.message
            : Buffer.from(result.error.message, "utf8"),
      };
    }
    throw new WindowsReleaseSmokeError(
      `Host command ${command} ${args.join(" ")} failed: ${result.error.message}`,
    );
  }
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? (options.encoding === "utf8" ? "" : Buffer.alloc(0)),
    stderr: result.stderr ?? (options.encoding === "utf8" ? "" : Buffer.alloc(0)),
  };
}

export function runWindowsPowerShell(
  script: string,
  env: Readonly<Record<string, string>> = {},
  options: { readonly timeoutMs?: number; readonly spawnSync?: SpawnSyncRunner } = {},
): CommandExecResult {
  const wrappedScript = [
    "$ProgressPreference = 'SilentlyContinue'",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "$OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    script,
  ].join("\n");
  const encodedCommand = Buffer.from(wrappedScript, "utf16le").toString("base64");
  const result = runBoundedSyncCommand(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-OutputFormat",
      "Text",
      "-EncodedCommand",
      encodedCommand,
    ],
    {
      encoding: "utf8",
      env: normalizeWindowsEnv({ ...process.env, ...env }),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.spawnSync ? { spawnSync: options.spawnSync } : {}),
    },
  );
  return {
    status: result.status,
    stdout: typeof result.stdout === "string" ? result.stdout : result.stdout.toString("utf8"),
    stderr: typeof result.stderr === "string" ? result.stderr : result.stderr.toString("utf8"),
  };
}

export function runWindowsReg(
  args: ReadonlyArray<string>,
  options: { readonly timeoutMs?: number; readonly spawnSync?: SpawnSyncRunner } = {},
): CommandExecResult {
  const result = runBoundedSyncCommand("reg.exe", args, {
    encoding: "utf8",
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.spawnSync ? { spawnSync: options.spawnSync } : {}),
  });
  return {
    status: result.status,
    stdout: typeof result.stdout === "string" ? result.stdout : result.stdout.toString("utf8"),
    stderr: typeof result.stderr === "string" ? result.stderr : result.stderr.toString("utf8"),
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

interface LockHolderInfo {
  readonly pid: number;
  readonly token: string | null;
}

type InspectedLockFile =
  | { readonly kind: "missing" }
  | { readonly kind: "empty_or_invalid" }
  | { readonly kind: "holder"; readonly holder: LockHolderInfo };

function inspectLockFile(lockPath: string): InspectedLockFile {
  let raw: string;
  try {
    raw = NodeFS.readFileSync(lockPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return { kind: "missing" };
    throw new WindowsReleaseSmokeError(
      `Failed to inspect lock file ${lockPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    const parsed = JSON.parse(raw) as { readonly pid?: unknown; readonly token?: unknown };
    if (typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0) {
      const token =
        typeof parsed.token === "string" && parsed.token.length > 0 ? parsed.token : null;
      return { kind: "holder", holder: { pid: parsed.pid, token } };
    }
  } catch {
    // Empty or invalid JSON falls through.
  }
  return { kind: "empty_or_invalid" };
}

function tryReadLockHolder(lockPath: string): LockHolderInfo | null {
  try {
    const inspected = inspectLockFile(lockPath);
    return inspected.kind === "holder" ? inspected.holder : null;
  } catch {
    return null;
  }
}

const HARD_LINK_UNSUPPORTED_CODES: ReadonlySet<string> = new Set([
  "EPERM",
  "ENOTSUP",
  "ENOSYS",
  "EXDEV",
  "EINVAL",
  "EOPNOTSUPP",
]);

export interface ResolveWindowsSmokeLockPathOptions {
  readonly lockDir?: string;
  readonly tempDir?: string;
  readonly accountKey?: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export function resolveWindowsSmokeLockPath(
  options: ResolveWindowsSmokeLockPathOptions = {},
): string {
  const env = options.env ?? process.env;
  // oxlint-disable-next-line bibcode/no-global-process-runtime -- Defaults platform to host process.platform when caller omits options.platform.
  const platform = options.platform ?? process.platform;
  const rawAccount =
    options.accountKey ??
    readCaseInsensitiveEnv(env, /^username$/iu) ??
    readCaseInsensitiveEnv(env, /^user$/iu) ??
    NodeOS.userInfo().username ??
    "default";
  const sanitizedAccount =
    rawAccount
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/gu, "-")
      .replace(/^-+|-+$/gu, "") || "default";
  const lockFileName = `bibcode-windows-release-smoke-${sanitizedAccount}.lock`;

  if (options.lockDir && options.lockDir.trim().length > 0) {
    return NodePath.join(options.lockDir, lockFileName);
  }
  if (options.tempDir && options.tempDir.trim().length > 0) {
    return NodePath.join(options.tempDir, lockFileName);
  }
  if (platform === "win32") {
    const localAppData = readCaseInsensitiveEnv(env, /^localappdata$/iu)?.trim();
    if (localAppData) {
      return NodePath.win32.join(localAppData, "Temp", lockFileName);
    }
    const userProfile = readCaseInsensitiveEnv(env, /^userprofile$/iu)?.trim();
    if (userProfile) {
      return NodePath.win32.join(userProfile, "AppData", "Local", "Temp", lockFileName);
    }
    throw new WindowsReleaseSmokeError(
      `Cannot determine shared per-account Windows smoke lock path for ${lockFileName}: both LOCALAPPDATA and USERPROFILE are unset or empty.`,
    );
  }
  return NodePath.join(NodeOS.tmpdir(), lockFileName);
}

export interface AcquireSmokeAccountLockOptions extends ResolveWindowsSmokeLockPathOptions {
  readonly pid?: number;
  readonly isPidAlive?: (pid: number) => boolean;
  readonly linkSync?: (existingPath: string, newPath: string) => void;
  readonly beforeFallbackWrite?: (targetPath: string) => void;
  readonly nowMs?: () => number;
}

export function acquireSmokeAccountLock(
  options: AcquireSmokeAccountLockOptions = {},
): SmokeAccountLock {
  const lockPath = resolveWindowsSmokeLockPath(options);
  NodeFS.mkdirSync(NodePath.dirname(lockPath), { recursive: true });
  const recoverPath = `${lockPath}.recover`;
  const isPidAlive = options.isPidAlive ?? isProcessAliveDefault;
  const linkSync = options.linkSync ?? NodeFS.linkSync;
  const nowMs = options.nowMs ?? (() => Date.now());
  const ownerPid = options.pid ?? process.pid;
  const token = NodeCrypto.randomUUID();
  const acquiredAtMs = nowMs();
  const payload = `${JSON.stringify({
    pid: ownerPid,
    token,
    createdAtMs: acquiredAtMs,
    acquiredAt: new Date(acquiredAtMs).toISOString(),
  })}\n`;

  const lockHeldError = (blockingPath: string = lockPath, ownerless = false) =>
    new WindowsReleaseSmokeError(
      ownerless
        ? `Another Windows release smoke run holds lock ${blockingPath} (ownerless or unreadable; cannot verify owner PID death). Wait for it to finish, or if no smoke run is active on an exFAT/FAT32 volume, remove ${blockingPath} manually.`
        : `Another Windows release smoke run holds lock ${blockingPath}. Wait for it to finish before starting another run.`,
    );
  const publishExclusiveAtomic = (targetPath: string) => {
    const tmpPath = `${targetPath}.tmp-${String(ownerPid)}-${NodeCrypto.randomUUID()}`;
    NodeFS.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    try {
      try {
        linkSync(tmpPath, targetPath);
      } catch (linkError) {
        const code = (linkError as NodeJS.ErrnoException | undefined)?.code;
        if (!code || !HARD_LINK_UNSUPPORTED_CODES.has(code)) {
          throw linkError;
        }
        const fd = NodeFS.openSync(
          targetPath,
          NodeFS.constants.O_CREAT | NodeFS.constants.O_EXCL | NodeFS.constants.O_WRONLY,
          0o600,
        );
        let writeComplete = false;
        try {
          options.beforeFallbackWrite?.(targetPath);
          const buffer = Buffer.from(payload, "utf8");
          let offset = 0;
          while (offset < buffer.length) {
            const written = NodeFS.writeSync(fd, buffer, offset, buffer.length - offset);
            if (written <= 0) {
              throw new WindowsReleaseSmokeError(
                `Short write while writing smoke account lock ${targetPath}.`,
              );
            }
            offset += written;
          }
          writeComplete = true;
        } finally {
          try {
            NodeFS.closeSync(fd);
          } finally {
            if (!writeComplete) {
              NodeFS.rmSync(targetPath, { force: true });
            }
          }
        }
        const verifiedHolder = tryReadLockHolder(targetPath);
        if (verifiedHolder?.token !== token) {
          throw lockHeldError(targetPath);
        }
      }
    } finally {
      NodeFS.rmSync(tmpPath, { force: true });
    }
  };
  const removeGuardIfOwned = (guardPath: string) => {
    const current = tryReadLockHolder(guardPath);
    if (current?.token === token) {
      NodeFS.rmSync(guardPath, { force: true });
    }
  };
  const readDeadHolderOrThrow = (targetPath: string, reportPath: string): LockHolderInfo => {
    const inspected = inspectLockFile(targetPath);
    if (inspected.kind === "missing") {
      throw lockHeldError(reportPath);
    }
    const holder = tryReadLockHolder(targetPath);
    if (!holder) {
      // Fail closed on ownerless/empty/corrupt lock files: cannot verify owner death.
      throw lockHeldError(targetPath, true);
    }
    if (isPidAlive(holder.pid)) {
      throw lockHeldError(reportPath);
    }
    return holder;
  };
  const acquireExclusiveGuard = (guardPath: string, depth: number, reportPath: string): void => {
    try {
      publishExclusiveAtomic(guardPath);
      return;
    } catch (error) {
      if (error instanceof WindowsReleaseSmokeError) {
        throw error;
      }
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EEXIST") {
        throw new WindowsReleaseSmokeError(
          `Failed to recover stale smoke account lock ${lockPath}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    const initialHolder = readDeadHolderOrThrow(guardPath, reportPath);
    if (depth >= 2) {
      throw lockHeldError(guardPath);
    }

    const fingerprint = NodeCrypto.createHash("sha256")
      .update(`${String(initialHolder.pid)}:${initialHolder.token ?? "none"}`)
      .digest("hex")
      .slice(0, 16);
    const cleanPath = `${guardPath}.clean.${fingerprint}`;

    acquireExclusiveGuard(cleanPath, depth + 1, depth === 0 ? reportPath : cleanPath);
    try {
      const currentHolder = readDeadHolderOrThrow(guardPath, reportPath);
      if (currentHolder.pid !== initialHolder.pid || currentHolder.token !== initialHolder.token) {
        throw lockHeldError(reportPath);
      }
      try {
        NodeFS.unlinkSync(guardPath);
      } catch (unlinkError) {
        const unlinkCode = (unlinkError as NodeJS.ErrnoException | undefined)?.code;
        if (unlinkCode === "ENOENT") {
          throw lockHeldError(reportPath);
        }
        throw new WindowsReleaseSmokeError(
          `Failed to unlink abandoned lock guard ${guardPath}: ${unlinkError instanceof Error ? unlinkError.message : String(unlinkError)}`,
        );
      }
      try {
        publishExclusiveAtomic(guardPath);
      } catch (reacquireError) {
        if (reacquireError instanceof WindowsReleaseSmokeError) {
          throw reacquireError;
        }
        const reacquireCode = (reacquireError as NodeJS.ErrnoException | undefined)?.code;
        if (reacquireCode === "EEXIST") {
          throw lockHeldError(reportPath);
        }
        throw new WindowsReleaseSmokeError(
          `Failed to acquire lock guard ${guardPath}: ${reacquireError instanceof Error ? reacquireError.message : String(reacquireError)}`,
        );
      }
    } finally {
      removeGuardIfOwned(cleanPath);
    }
  };

  try {
    publishExclusiveAtomic(lockPath);
  } catch (error) {
    if (error instanceof WindowsReleaseSmokeError) {
      throw error;
    }
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "EEXIST") {
      throw new WindowsReleaseSmokeError(
        `Failed to acquire smoke account lock ${lockPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const initialHolder = readDeadHolderOrThrow(lockPath, lockPath);
    acquireExclusiveGuard(recoverPath, 0, recoverPath);
    try {
      const currentHolder = readDeadHolderOrThrow(lockPath, lockPath);
      if (currentHolder.pid !== initialHolder.pid || currentHolder.token !== initialHolder.token) {
        throw lockHeldError(lockPath);
      }
      try {
        NodeFS.unlinkSync(lockPath);
      } catch (unlinkError) {
        const unlinkCode = (unlinkError as NodeJS.ErrnoException | undefined)?.code;
        if (unlinkCode === "ENOENT") {
          throw lockHeldError(lockPath);
        }
        throw new WindowsReleaseSmokeError(
          `Failed to unlink stale smoke account lock ${lockPath}: ${unlinkError instanceof Error ? unlinkError.message : String(unlinkError)}`,
        );
      }
      try {
        publishExclusiveAtomic(lockPath);
      } catch (retryError) {
        if (retryError instanceof WindowsReleaseSmokeError) {
          throw retryError;
        }
        const retryCode = (retryError as NodeJS.ErrnoException | undefined)?.code;
        if (retryCode === "EEXIST") {
          throw lockHeldError(lockPath);
        }
        throw new WindowsReleaseSmokeError(
          `Failed to acquire smoke account lock ${lockPath}: ${retryError instanceof Error ? retryError.message : String(retryError)}`,
        );
      }
    } finally {
      removeGuardIfOwned(recoverPath);
    }
  }

  let released = false;
  return {
    lockPath,
    release() {
      if (released) return;
      released = true;
      const current = tryReadLockHolder(lockPath);
      if (current?.token === token) {
        NodeFS.rmSync(lockPath, { force: true });
      }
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
  readonly jsonOut?: string;
  cleanup(): void;
}

export type SmokePathStyle = "win32" | "posix";

export interface SmokePathStatIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

export interface SmokePathFs {
  readonly existsSync: (path: string) => boolean;
  readonly mkdirSync: (path: string, options: { readonly recursive: boolean }) => void;
  readonly rmSync: (
    path: string,
    options: {
      readonly recursive?: boolean;
      readonly force?: boolean;
      readonly maxRetries?: number;
      readonly retryDelay?: number;
    },
  ) => void;
  readonly realpathSync?: (path: string) => string;
  readonly statSync?: (path: string, options: { readonly bigint: true }) => SmokePathStatIdentity;
}

const DEFAULT_SMOKE_PATH_FS: SmokePathFs = {
  existsSync: (target) => NodeFS.existsSync(target),
  mkdirSync: (target, opts) => {
    NodeFS.mkdirSync(target, opts);
  },
  rmSync: (target, opts) => {
    NodeFS.rmSync(target, opts);
  },
  realpathSync: (target) => NodeFS.realpathSync.native(target),
  statSync: (target, opts) => NodeFS.statSync(target, opts),
};

function tryReadSmokeFileIdentity(
  fsOps: SmokePathFs,
  targetPath: string,
): SmokePathStatIdentity | undefined {
  if (!fsOps.statSync) {
    return undefined;
  }
  try {
    return fsOps.statSync(targetPath, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return undefined;
    }
    throw new WindowsReleaseSmokeError(
      `Failed to inspect file identity for ${targetPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function tryResolveSmokeLockCollisionTargets(options: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly pathStyle: SmokePathStyle;
  readonly lockDir?: string;
  readonly tempDir?: string;
  readonly accountKey?: string;
  readonly platform?: NodeJS.Platform;
}): readonly string[] {
  const lockPlatform: NodeJS.Platform =
    options.platform ?? (options.pathStyle === "win32" ? "win32" : "linux");
  if (
    lockPlatform === "win32" &&
    !options.lockDir?.trim() &&
    !options.tempDir?.trim() &&
    !readCaseInsensitiveEnv(options.env, /^localappdata$/iu)?.trim() &&
    !readCaseInsensitiveEnv(options.env, /^userprofile$/iu)?.trim()
  ) {
    return [];
  }
  const lockPath = resolveWindowsSmokeLockPath({
    platform: lockPlatform,
    env: options.env,
    ...(options.lockDir ? { lockDir: options.lockDir } : {}),
    ...(options.tempDir ? { tempDir: options.tempDir } : {}),
    ...(options.accountKey ? { accountKey: options.accountKey } : {}),
  });
  return [lockPath, `${lockPath}.recover`];
}

function writeTextFileAtomically(targetPath: string, content: string): void {
  const targetDir = NodePath.dirname(targetPath);
  const targetBase = NodePath.basename(targetPath);
  NodeFS.mkdirSync(targetDir, { recursive: true });
  const tmpPath = NodePath.join(targetDir, `.${targetBase}.tmp-${NodeCrypto.randomUUID()}`);
  const fd = NodeFS.openSync(
    tmpPath,
    NodeFS.constants.O_CREAT | NodeFS.constants.O_EXCL | NodeFS.constants.O_WRONLY,
    0o644,
  );
  let renamed = false;
  try {
    try {
      const buffer = Buffer.from(content, "utf8");
      let offset = 0;
      while (offset < buffer.length) {
        const written = NodeFS.writeSync(fd, buffer, offset, buffer.length - offset);
        if (written <= 0) {
          throw new WindowsReleaseSmokeError(
            `Short write while writing temporary report file ${tmpPath}.`,
          );
        }
        offset += written;
      }
    } finally {
      NodeFS.closeSync(fd);
    }
    NodeFS.renameSync(tmpPath, targetPath);
    renamed = true;
  } finally {
    if (!renamed) {
      try {
        NodeFS.rmSync(tmpPath, { force: true });
      } catch {
        // Best-effort cleanup of temp file on error.
      }
    }
  }
}

function canonicalizeExistingPath(
  resolvedPath: string,
  fsOps: SmokePathFs,
  pathStyle: SmokePathStyle,
): string {
  const pathImpl = pathStyle === "win32" ? NodePath.win32 : NodePath.posix;
  const segments: string[] = [];
  let current = resolvedPath;
  for (;;) {
    if (fsOps.existsSync(current)) {
      let real = current;
      if (fsOps.realpathSync) {
        try {
          real = fsOps.realpathSync(current);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | undefined)?.code;
          if (code === "ENOENT") {
            const parent = pathImpl.dirname(current);
            if (parent === current) return resolvedPath;
            segments.unshift(pathImpl.basename(current));
            current = parent;
            continue;
          }
          throw new WindowsReleaseSmokeError(
            `Failed to canonicalize path ${current}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      const cleaned =
        pathStyle === "win32" ? stripWin32LongPrefix(real).replaceAll("/", "\\") : real;
      return segments.length === 0
        ? pathImpl.resolve(cleaned)
        : pathImpl.resolve(cleaned, ...segments);
    }
    const parent = pathImpl.dirname(current);
    if (parent === current) {
      return resolvedPath;
    }
    segments.unshift(pathImpl.basename(current));
    current = parent;
  }
}

export interface ValidatedSmokePaths {
  readonly executable: string;
  readonly parentDir: string;
  readonly runRoot: string;
  readonly bibcodeHome: string;
  readonly webview2UserDataDir: string;
  readonly registrySnapshotPath: string;
  readonly jsonOut?: string;
}

export function validateWindowsSmokePaths(
  input: {
    readonly executable: string;
    readonly bibcodeHomeParent?: string;
    readonly runId?: string;
    readonly jsonOut?: string;
  },
  options: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly homedir?: string;
    readonly cwd?: string;
    readonly fs?: SmokePathFs;
    readonly pathStyle?: SmokePathStyle;
    readonly lockDir?: string;
    readonly tempDir?: string;
    readonly accountKey?: string;
    readonly platform?: NodeJS.Platform;
  } = {},
): ValidatedSmokePaths {
  const env = options.env ?? process.env;
  const fsOps = options.fs ?? DEFAULT_SMOKE_PATH_FS;
  const pathStyle: SmokePathStyle = options.pathStyle ?? "win32";
  const executableRaw = input.executable.trim();
  const parentDirRaw = input.bibcodeHomeParent?.trim() || NodeOS.tmpdir();
  const runId = input.runId ?? `${Date.now()}-${NodeCrypto.randomUUID().slice(0, 8)}`;

  if (pathStyle === "posix") {
    if (!NodePath.posix.isAbsolute(executableRaw)) {
      throw new WindowsReleaseSmokeError(
        `--executable must be an absolute path, received ${executableRaw}.`,
      );
    }
    if (!executableRaw.toLowerCase().endsWith(".exe")) {
      throw new WindowsReleaseSmokeError(
        `--executable must name an .exe file, received ${executableRaw}.`,
      );
    }
    if (!NodePath.posix.isAbsolute(parentDirRaw)) {
      throw new WindowsReleaseSmokeError(
        `--bibcode-home must be an absolute path, received ${parentDirRaw}.`,
      );
    }
    const resolvedExe = NodePath.posix.resolve(executableRaw);
    const canonicalExe = canonicalizeExistingPath(resolvedExe, fsOps, "posix");
    const resolvedParent = NodePath.posix.resolve(parentDirRaw);
    const canonicalParent = canonicalizeExistingPath(resolvedParent, fsOps, "posix");
    const homedirRaw = options.homedir ?? env.HOME ?? NodeOS.homedir();
    const resolvedHomedir = NodePath.posix.resolve(homedirRaw);
    const canonicalHomedir = canonicalizeExistingPath(resolvedHomedir, fsOps, "posix");
    const forbiddenPosixRoots = [
      ...new Set([
        NodePath.posix.join(resolvedHomedir, ".bibcode"),
        canonicalizeExistingPath(NodePath.posix.join(resolvedHomedir, ".bibcode"), fsOps, "posix"),
        NodePath.posix.join(canonicalHomedir, ".bibcode"),
        canonicalizeExistingPath(NodePath.posix.join(canonicalHomedir, ".bibcode"), fsOps, "posix"),
      ]),
    ];
    for (const candidate of [resolvedParent, canonicalParent]) {
      for (const forbiddenPosix of forbiddenPosixRoots) {
        if (isSameOrDescendantPosixPath(candidate, forbiddenPosix)) {
          throw new WindowsReleaseSmokeError(
            `Refusing default BiBCode profile root ${parentDirRaw} for --bibcode-home.`,
          );
        }
      }
    }
    let canonicalJsonOut: string | undefined;
    if (input.jsonOut !== undefined) {
      const jsonOutRaw = input.jsonOut.trim();
      if (jsonOutRaw.length === 0) {
        throw new WindowsReleaseSmokeError("--json-out must not be empty.");
      }
      // oxlint-disable-next-line bibcode/no-global-process-runtime -- Resolves relative --json-out against host cwd when caller omits options.cwd.
      const resolvedJsonOut = NodePath.posix.resolve(options.cwd ?? process.cwd(), jsonOutRaw);
      canonicalJsonOut = canonicalizeExistingPath(resolvedJsonOut, fsOps, "posix");
      for (const jsonCand of [resolvedJsonOut, canonicalJsonOut]) {
        for (const exeCand of [resolvedExe, canonicalExe]) {
          if (
            isSameOrDescendantPosixPath(exeCand, jsonCand) ||
            isSameOrDescendantPosixPath(jsonCand, exeCand)
          ) {
            throw new WindowsReleaseSmokeError(
              `Refusing --json-out ${jsonOutRaw} that aliases or contains --executable ${executableRaw}.`,
            );
          }
        }
        for (const forbiddenPosix of forbiddenPosixRoots) {
          if (isSameOrDescendantPosixPath(jsonCand, forbiddenPosix)) {
            throw new WindowsReleaseSmokeError(
              `Refusing --json-out inside default BiBCode profile root: ${jsonOutRaw}.`,
            );
          }
        }
      }
      const lockCollisionTargets = tryResolveSmokeLockCollisionTargets({
        env,
        pathStyle: "posix",
        ...(options.lockDir ? { lockDir: options.lockDir } : {}),
        ...(options.tempDir ? { tempDir: options.tempDir } : {}),
        ...(options.accountKey ? { accountKey: options.accountKey } : {}),
        ...(options.platform ? { platform: options.platform } : {}),
      });
      for (const lockTarget of lockCollisionTargets) {
        const resolvedLock = NodePath.posix.resolve(lockTarget);
        const canonicalLock = canonicalizeExistingPath(resolvedLock, fsOps, "posix");
        for (const jsonCand of [resolvedJsonOut, canonicalJsonOut]) {
          for (const lockCand of [resolvedLock, canonicalLock]) {
            if (
              isSameOrDescendantPosixPath(jsonCand, lockCand) ||
              isSameOrDescendantPosixPath(lockCand, jsonCand)
            ) {
              throw new WindowsReleaseSmokeError(
                `Refusing --json-out ${jsonOutRaw} that collides with smoke account lock path ${lockTarget}.`,
              );
            }
          }
        }
      }
      const exeIdentity =
        tryReadSmokeFileIdentity(fsOps, canonicalExe) ??
        tryReadSmokeFileIdentity(fsOps, resolvedExe);
      const jsonIdentity =
        tryReadSmokeFileIdentity(fsOps, canonicalJsonOut) ??
        tryReadSmokeFileIdentity(fsOps, resolvedJsonOut);
      if (
        exeIdentity &&
        jsonIdentity &&
        exeIdentity.dev === jsonIdentity.dev &&
        exeIdentity.ino === jsonIdentity.ino
      ) {
        throw new WindowsReleaseSmokeError(
          `Refusing --json-out ${jsonOutRaw} that shares file identity (hard link) with --executable ${executableRaw}.`,
        );
      }
    }
    const runRoot = NodePath.posix.join(canonicalParent, `bibcode-smoke-${runId}`);
    return {
      executable: canonicalExe,
      parentDir: canonicalParent,
      runRoot,
      bibcodeHome: NodePath.posix.join(runRoot, "bibcode-home"),
      webview2UserDataDir: NodePath.posix.join(runRoot, "webview2-user-data"),
      registrySnapshotPath: NodePath.posix.join(runRoot, "bibcode-deeplink-snapshot.reg"),
      ...(canonicalJsonOut !== undefined ? { jsonOut: canonicalJsonOut } : {}),
    };
  }

  if (!isWindowsDriveAbsolute(executableRaw)) {
    throw new WindowsReleaseSmokeError(
      `--executable must be an absolute Windows path, received ${executableRaw}.`,
    );
  }
  if (!executableRaw.toLowerCase().endsWith(".exe")) {
    throw new WindowsReleaseSmokeError(
      `--executable must name an .exe file, received ${executableRaw}.`,
    );
  }
  const resolvedExe = NodePath.win32.resolve(
    stripWin32LongPrefix(executableRaw).replaceAll("/", "\\"),
  );
  const canonicalExe = canonicalizeExistingPath(resolvedExe, fsOps, "win32");
  const exeCandidates = [
    normalizeWindowsProgramPath(resolvedExe),
    normalizeWindowsProgramPath(canonicalExe),
  ];

  for (const normalizedExe of exeCandidates) {
    for (const pattern of INSTALLED_EXECUTABLE_PATTERNS) {
      if (pattern.test(normalizedExe)) {
        throw new WindowsReleaseSmokeError(
          `Refusing installed executable location ${executableRaw}. Smoke runs only against isolated non-installed release binaries.`,
        );
      }
    }
  }
  const localAppDataRaw = readCaseInsensitiveEnv(env, /^localappdata$/iu);
  const programFilesRaw = readCaseInsensitiveEnv(env, /^programfiles$/iu);
  const programFilesX86Raw = readCaseInsensitiveEnv(env, /^programfiles\(x86\)$/iu);
  const systemRootRaw = readCaseInsensitiveEnv(env, /^systemroot$/iu);
  const windirRaw = readCaseInsensitiveEnv(env, /^windir$/iu);
  const expandWin32RootCandidates = (baseRaw: string, leaf?: string): ReadonlyArray<string> => {
    if (!isWindowsAbsoluteOrUnc(baseRaw)) {
      const target = leaf ? NodePath.win32.join(baseRaw, leaf) : baseRaw;
      return [normalizeWindowsProgramPath(target)];
    }
    const logicalBase = NodePath.win32.resolve(stripWin32LongPrefix(baseRaw).replaceAll("/", "\\"));
    const canonicalBase = canonicalizeExistingPath(logicalBase, fsOps, "win32");
    const results = new Set<string>();
    for (const base of [logicalBase, canonicalBase]) {
      const joined = leaf ? NodePath.win32.join(base, leaf) : base;
      results.add(normalizeWindowsProgramPath(stripWin32LongPrefix(joined)));
      results.add(
        normalizeWindowsProgramPath(
          stripWin32LongPrefix(canonicalizeExistingPath(joined, fsOps, "win32")),
        ),
      );
    }
    return [...results];
  };
  if (localAppDataRaw) {
    const installedLocalAppDataCandidates = expandWin32RootCandidates(localAppDataRaw, "BiBCode");
    const installedProgramsCandidates = expandWin32RootCandidates(localAppDataRaw, "Programs");
    for (const normalizedExe of exeCandidates) {
      if (
        installedLocalAppDataCandidates.some((installedLocalAppData) =>
          isSameOrDescendantPath(normalizedExe, installedLocalAppData),
        )
      ) {
        throw new WindowsReleaseSmokeError(
          `Refusing installed executable under %LOCALAPPDATA%\\BiBCode: ${executableRaw}.`,
        );
      }
      if (
        installedProgramsCandidates.some((installedPrograms) =>
          isSameOrDescendantPath(normalizedExe, installedPrograms),
        )
      ) {
        throw new WindowsReleaseSmokeError(
          `Refusing installed executable under %LOCALAPPDATA%\\Programs: ${executableRaw}.`,
        );
      }
    }
  }
  const envInstalledExecutableRoots: ReadonlyArray<readonly [string, string]> = [
    ...(programFilesRaw ? [["%ProgramFiles%", programFilesRaw] as const] : []),
    ...(programFilesX86Raw ? [["%ProgramFiles(x86)%", programFilesX86Raw] as const] : []),
    ...(systemRootRaw ? [["%SystemRoot%", systemRootRaw] as const] : []),
    ...(windirRaw ? [["%WINDIR%", windirRaw] as const] : []),
  ];
  for (const [envLabel, baseRaw] of envInstalledExecutableRoots) {
    const rootCandidates = expandWin32RootCandidates(baseRaw);
    for (const normalizedExe of exeCandidates) {
      if (rootCandidates.some((root) => isSameOrDescendantPath(normalizedExe, root))) {
        throw new WindowsReleaseSmokeError(
          `Refusing installed or system executable under ${envLabel}: ${executableRaw}.`,
        );
      }
    }
  }

  if (!isWindowsDriveAbsolute(parentDirRaw)) {
    throw new WindowsReleaseSmokeError(
      `--bibcode-home must be an absolute Windows path, received ${parentDirRaw}.`,
    );
  }
  const resolvedParent = NodePath.win32.resolve(
    stripWin32LongPrefix(parentDirRaw).replaceAll("/", "\\"),
  );
  const canonicalParent = canonicalizeExistingPath(resolvedParent, fsOps, "win32");
  const parentCandidates = [
    normalizeWindowsProgramPath(resolvedParent),
    normalizeWindowsProgramPath(canonicalParent),
  ];

  for (const normalizedParent of parentCandidates) {
    for (const pattern of DEFAULT_PROFILE_PATTERNS) {
      if (pattern.test(normalizedParent)) {
        throw new WindowsReleaseSmokeError(
          `Refusing default user profile directory ${parentDirRaw} for --bibcode-home.`,
        );
      }
    }
  }

  const homedirRaw =
    options.homedir ?? readCaseInsensitiveEnv(env, /^userprofile$/iu) ?? NodeOS.homedir();
  const appDataRaw = readCaseInsensitiveEnv(env, /^appdata$/iu);
  const forbiddenProfileRoots = [
    ...expandWin32RootCandidates(homedirRaw, ".bibcode"),
    ...(localAppDataRaw ? expandWin32RootCandidates(localAppDataRaw, "BiBCode") : []),
    ...(appDataRaw ? expandWin32RootCandidates(appDataRaw, "BiBCode") : []),
  ];

  for (const normalizedParent of parentCandidates) {
    for (const forbidden of forbiddenProfileRoots) {
      if (isSameOrDescendantPath(normalizedParent, forbidden)) {
        throw new WindowsReleaseSmokeError(
          `Refusing default BiBCode profile root ${parentDirRaw} for --bibcode-home.`,
        );
      }
    }
  }

  let canonicalJsonOut: string | undefined;
  if (input.jsonOut !== undefined) {
    const jsonOutRaw = input.jsonOut.trim();
    if (jsonOutRaw.length === 0) {
      throw new WindowsReleaseSmokeError("--json-out must not be empty.");
    }
    const cleanedJsonOut = stripWin32LongPrefix(jsonOutRaw).replaceAll("/", "\\");
    // oxlint-disable-next-line bibcode/no-global-process-runtime -- Resolves relative --json-out against host cwd when caller omits options.cwd.
    const cwdRaw = options.cwd ?? process.cwd();
    const resolvedJsonOut = isWindowsAbsoluteOrUnc(cleanedJsonOut)
      ? NodePath.win32.resolve(cleanedJsonOut)
      : isWindowsAbsoluteOrUnc(cwdRaw)
        ? NodePath.win32.resolve(stripWin32LongPrefix(cwdRaw).replaceAll("/", "\\"), cleanedJsonOut)
        : (() => {
            throw new WindowsReleaseSmokeError(
              `--json-out must resolve to an absolute Windows path, received ${jsonOutRaw}.`,
            );
          })();
    canonicalJsonOut = canonicalizeExistingPath(resolvedJsonOut, fsOps, "win32");
    const jsonOutCandidates = [
      normalizeWindowsProgramPath(stripWin32LongPrefix(resolvedJsonOut)),
      normalizeWindowsProgramPath(stripWin32LongPrefix(canonicalJsonOut)),
    ];
    for (const jsonCand of jsonOutCandidates) {
      for (const exeCand of exeCandidates) {
        if (
          isSameOrDescendantPath(exeCand, jsonCand) ||
          isSameOrDescendantPath(jsonCand, exeCand)
        ) {
          throw new WindowsReleaseSmokeError(
            `Refusing --json-out ${jsonOutRaw} that aliases or contains --executable ${executableRaw}.`,
          );
        }
      }
      for (const pattern of INSTALLED_EXECUTABLE_PATTERNS) {
        if (pattern.test(jsonCand)) {
          throw new WindowsReleaseSmokeError(
            `Refusing --json-out inside protected installation/system directory: ${jsonOutRaw}.`,
          );
        }
      }
      for (const pattern of DEFAULT_PROFILE_PATTERNS) {
        if (pattern.test(jsonCand)) {
          throw new WindowsReleaseSmokeError(
            `Refusing --json-out inside protected user profile root: ${jsonOutRaw}.`,
          );
        }
      }
      if (localAppDataRaw) {
        if (
          expandWin32RootCandidates(localAppDataRaw, "BiBCode").some((root) =>
            isSameOrDescendantPath(jsonCand, root),
          ) ||
          expandWin32RootCandidates(localAppDataRaw, "Programs").some((root) =>
            isSameOrDescendantPath(jsonCand, root),
          )
        ) {
          throw new WindowsReleaseSmokeError(
            `Refusing --json-out under %LOCALAPPDATA% protected directory: ${jsonOutRaw}.`,
          );
        }
      }
      for (const [envLabel, baseRaw] of envInstalledExecutableRoots) {
        if (
          expandWin32RootCandidates(baseRaw).some((root) => isSameOrDescendantPath(jsonCand, root))
        ) {
          throw new WindowsReleaseSmokeError(
            `Refusing --json-out under ${envLabel}: ${jsonOutRaw}.`,
          );
        }
      }
      for (const forbidden of forbiddenProfileRoots) {
        if (isSameOrDescendantPath(jsonCand, forbidden)) {
          throw new WindowsReleaseSmokeError(
            `Refusing --json-out inside default BiBCode profile root: ${jsonOutRaw}.`,
          );
        }
      }
    }
    const lockCollisionTargets = tryResolveSmokeLockCollisionTargets({
      env,
      pathStyle: "win32",
      ...(options.lockDir ? { lockDir: options.lockDir } : {}),
      ...(options.tempDir ? { tempDir: options.tempDir } : {}),
      ...(options.accountKey ? { accountKey: options.accountKey } : {}),
      ...(options.platform ? { platform: options.platform } : {}),
    });
    for (const lockTarget of lockCollisionTargets) {
      const cleanedLock = stripWin32LongPrefix(lockTarget).replaceAll("/", "\\");
      const resolvedLock = NodePath.win32.resolve(cleanedLock);
      const canonicalLock = canonicalizeExistingPath(resolvedLock, fsOps, "win32");
      const lockCandidates = [
        normalizeWindowsProgramPath(stripWin32LongPrefix(resolvedLock)),
        normalizeWindowsProgramPath(stripWin32LongPrefix(canonicalLock)),
      ];
      for (const jsonCand of jsonOutCandidates) {
        for (const lockCand of lockCandidates) {
          if (
            isSameOrDescendantPath(jsonCand, lockCand) ||
            isSameOrDescendantPath(lockCand, jsonCand)
          ) {
            throw new WindowsReleaseSmokeError(
              `Refusing --json-out ${jsonOutRaw} that collides with smoke account lock path ${lockTarget}.`,
            );
          }
        }
      }
    }
    const exeIdentity =
      tryReadSmokeFileIdentity(fsOps, canonicalExe) ?? tryReadSmokeFileIdentity(fsOps, resolvedExe);
    const jsonIdentity =
      tryReadSmokeFileIdentity(fsOps, canonicalJsonOut) ??
      tryReadSmokeFileIdentity(fsOps, resolvedJsonOut);
    if (
      exeIdentity &&
      jsonIdentity &&
      exeIdentity.dev === jsonIdentity.dev &&
      exeIdentity.ino === jsonIdentity.ino
    ) {
      throw new WindowsReleaseSmokeError(
        `Refusing --json-out ${jsonOutRaw} that shares file identity (hard link) with --executable ${executableRaw}.`,
      );
    }
  }

  const runRoot = NodePath.win32.join(canonicalParent, `bibcode-smoke-${runId}`);
  return {
    executable: canonicalExe,
    parentDir: canonicalParent,
    runRoot,
    bibcodeHome: NodePath.win32.join(runRoot, "bibcode-home"),
    webview2UserDataDir: NodePath.win32.join(runRoot, "webview2-user-data"),
    registrySnapshotPath: NodePath.win32.join(runRoot, "bibcode-deeplink-snapshot.reg"),
    ...(canonicalJsonOut !== undefined ? { jsonOut: canonicalJsonOut } : {}),
  };
}

export function assertSafeIsolatedSmokePaths(
  input: {
    readonly executable: string;
    readonly bibcodeHomeParent?: string;
    readonly runId?: string;
    readonly jsonOut?: string;
  },
  options: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly homedir?: string;
    readonly cwd?: string;
    readonly fs?: SmokePathFs;
    readonly pathStyle?: SmokePathStyle;
    readonly lockDir?: string;
    readonly tempDir?: string;
    readonly accountKey?: string;
    readonly platform?: NodeJS.Platform;
  } = {},
): IsolatedSmokePaths {
  const fsOps = options.fs ?? DEFAULT_SMOKE_PATH_FS;
  const validated = validateWindowsSmokePaths(input, options);

  if (fsOps.existsSync(validated.runRoot)) {
    throw new WindowsReleaseSmokeError(
      `Isolated smoke directory ${validated.runRoot} already exists; refusing to reuse prior run state.`,
    );
  }
  fsOps.mkdirSync(validated.bibcodeHome, { recursive: true });
  fsOps.mkdirSync(validated.webview2UserDataDir, { recursive: true });

  let cleaned = false;
  return {
    ...validated,
    cleanup() {
      if (cleaned) return;
      cleaned = true;
      fsOps.rmSync(validated.runRoot, {
        recursive: true,
        force: true,
        maxRetries: 20,
        retryDelay: 100,
      });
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

const DEFAULT_DESKTOP_PROCESS_NAMES: ReadonlyArray<string> = ["bibcode-desktop.exe", "BiBCode.exe"];

const RUNNING_DESKTOP_QUERY_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$names = @($env:BIBCODE_DESKTOP_PROCESS_NAMES -split '\\|' | Where-Object { $_ })",
  '$filter = ($names | ForEach-Object { "Name=\'" + ($_.Replace("\\", "\\\\").Replace("\'", "\\\'")) + "\'" }) -join \' OR \'',
  "$rows = @(Get-CimInstance Win32_Process -Filter $filter | ForEach-Object {",
  "  [pscustomobject]@{",
  "    ProcessId = [int]$_.ProcessId",
  "    Name = [string]$_.Name",
  "    ExecutablePath = if ($_.ExecutablePath) { [string]$_.ExecutablePath } else { '' }",
  "  }",
  "})",
  "ConvertTo-Json -InputObject $rows -Compress -Depth 2",
].join("\n");

export function assertNoRunningDesktopInstance(
  options: {
    readonly executable?: string;
    readonly powerShell?: PowerShellRunner;
  } = {},
): void {
  const powerShell = options.powerShell ?? runWindowsPowerShell;
  const targetNames: string[] = [];
  const seenLower = new Set<string>();
  const addTargetName = (rawName: string) => {
    const trimmed = rawName.trim();
    if (!trimmed) return;
    const lower = trimmed.toLowerCase();
    if (seenLower.has(lower)) return;
    seenLower.add(lower);
    targetNames.push(trimmed);
  };
  for (const name of DEFAULT_DESKTOP_PROCESS_NAMES) {
    addTargetName(name);
  }
  if (options.executable) {
    addTargetName(NodePath.win32.basename(options.executable));
  }

  const result = powerShell(RUNNING_DESKTOP_QUERY_SCRIPT, {
    BIBCODE_DESKTOP_PROCESS_NAMES: targetNames.join("|"),
  });
  if (result.status !== 0) {
    throw new WindowsReleaseSmokeError(
      `Failed to query running BiBCode desktop instances (exit ${String(result.status)}): ${result.stderr.trim()}`,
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
      seenLower.has(String(record.Name ?? "").toLowerCase())
    );
  });
  if (running.length > 0) {
    const summary = running
      .map((entry) => {
        const record = entry as Record<string, unknown>;
        return `${String(record.Name ?? "unknown")} (PID ${String(record.ProcessId)})`;
      })
      .join(", ");
    throw new WindowsReleaseSmokeError(
      `Refusing launch because a BiBCode desktop instance is already running: ${summary}.`,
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
  readonly remainingOverallMs?: () => number;
  send<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  evaluate<T = unknown>(
    expression: string,
    stepTimeoutMs?: number,
    options?: { readonly signal?: AbortSignal; readonly keepOpenOnTimeout?: boolean },
  ): Promise<T>;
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
  options?: { readonly signal?: AbortSignal; readonly keepOpenOnTimeout?: boolean },
): Promise<T> {
  if (options?.signal?.aborted) {
    const reason = options.signal.reason;
    throw reason instanceof Error ? reason : new WindowsReleaseSmokeError(`CDP ${label} aborted.`);
  }
  if (timeoutMs <= 0) {
    onTimeout();
    throw new CdpPreDispatchError(`CDP ${label} timed out because the deadline expired.`);
  }
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const opPromise = operation();
  // Prevent unhandled rejection if timeout or abort settles first and the abandoned operation rejects later
  // (for example, when closeAll() later closes the CDP socket at shutdown).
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
        if (options?.signal) {
          onAbort = () => {
            const reason = options.signal?.reason;
            reject(
              reason instanceof Error
                ? reason
                : new WindowsReleaseSmokeError(`CDP ${label} aborted.`),
            );
          };
          if (options.signal.aborted) {
            onAbort();
          } else {
            options.signal.addEventListener("abort", onAbort, { once: true });
          }
        }
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (options?.signal && onAbort) {
      options.signal.removeEventListener("abort", onAbort);
    }
  }
}

export async function connectBoundedCdpPage(
  webSocketDebuggerUrl: string,
  options: {
    readonly stepTimeoutMs?: number;
    readonly overallTimeoutMs?: number;
    readonly WebSocketImpl?: typeof WebSocket;
    readonly signal?: AbortSignal;
  } = {},
): Promise<BoundedCdpDriver> {
  if (options.signal?.aborted) {
    const reason = options.signal.reason;
    throw reason instanceof Error ? reason : new WindowsReleaseSmokeError("CDP connect aborted.");
  }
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

  options.signal?.addEventListener("abort", closeCapturedSocket, { once: true });
  let page: CdpPage;
  try {
    const boundedConnect = runWithBoundedDeadline(
      "connect",
      connectTimeout,
      closeCapturedSocket,
      () => connectPromise,
    );
    page = options.signal
      ? await raceWithAbort(boundedConnect, options.signal)
      : await boundedConnect;
  } catch (error) {
    closeCapturedSocket();
    if (options.signal?.aborted && options.signal.reason instanceof SmokeInterruptedError) {
      throw options.signal.reason;
    }
    throw error;
  } finally {
    options.signal?.removeEventListener("abort", closeCapturedSocket);
  }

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

  const bound = async <T>(
    label: string,
    requestedTimeoutMs: number | undefined,
    fn: () => Promise<T>,
    options?: { readonly signal?: AbortSignal; readonly keepOpenOnTimeout?: boolean },
  ): Promise<T> => {
    const remaining = overallDeadline - Date.now();
    if (remaining <= 0) {
      closeAll();
      throw new CdpPreDispatchError(`CDP ${label} timed out because the deadline expired.`);
    }
    if (requestedTimeoutMs !== undefined && requestedTimeoutMs <= 0) {
      if (!options?.keepOpenOnTimeout) {
        closeAll();
      }
      throw new CdpPreDispatchError(`CDP ${label} timed out because the deadline expired.`);
    }
    const openState = (BaseWebSocket as { readonly OPEN?: number }).OPEN ?? 1;
    if (closed || (capturedSocket !== undefined && capturedSocket.readyState !== openState)) {
      closeAll();
      throw new CdpPreDispatchError(
        `CDP ${label} rejected before dispatch because the CDP connection is closed.`,
      );
    }
    const limit = Math.min(requestedTimeoutMs ?? stepTimeoutMs, remaining);
    const onTimeout = options?.keepOpenOnTimeout && remaining > limit ? () => undefined : closeAll;
    return await runWithBoundedDeadline(label, limit, onTimeout, fn, options);
  };

  return {
    page,
    remainingOverallMs: () => (closed ? 0 : Math.max(0, overallDeadline - Date.now())),
    send<T = unknown>(method: string, params: Record<string, unknown> = {}) {
      return bound(`send(${method})`, stepTimeoutMs, () => page.send<T>(method, params));
    },
    evaluate<T = unknown>(
      expression: string,
      overrideTimeoutMs?: number,
      options?: { readonly signal?: AbortSignal; readonly keepOpenOnTimeout?: boolean },
    ) {
      return bound(
        "evaluate",
        overrideTimeoutMs ?? stepTimeoutMs,
        () => page.evaluate<T>(expression),
        options,
      );
    },
    waitFor(expression: string, timeoutMs = stepTimeoutMs, intervalMs = 25) {
      const remaining = overallDeadline - Date.now();
      const limit = Math.min(timeoutMs, remaining);
      return bound(`waitFor(${expression.slice(0, 80)})`, limit > 0 ? limit + 50 : limit, () =>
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

export const WM_CLOSE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "[uint32]$targetPid = 0",
  "if (-not [uint32]::TryParse($env:BIBCODE_SHUTDOWN_PID, [ref]$targetPid) -or $targetPid -eq 0) {",
  "  throw \"Invalid BIBCODE_SHUTDOWN_PID: '$($env:BIBCODE_SHUTDOWN_PID)'\"",
  "}",
  "$proc = Get-Process -Id $targetPid -ErrorAction Stop",
  'if (-not ("BibCodeWinClose" -as [type])) {',
  "  Add-Type -TypeDefinition @'",
  "using System;",
  "using System.Runtime.InteropServices;",
  "using System.Text;",
  "",
  "public static class BibCodeWinClose {",
  "  private const uint WM_CLOSE = 0x0010;",
  "  private const uint GW_OWNER = 4;",
  "",
  "  private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);",
  "",
  "  public struct WindowCandidate {",
  "    public IntPtr Hwnd;",
  "    public bool Visible;",
  "    public bool Unowned;",
  "    public string ClassName;",
  "    public string Title;",
  "",
  "    public WindowCandidate(IntPtr hwnd, bool visible, bool unowned, string className, string title) {",
  "      Hwnd = hwnd;",
  "      Visible = visible;",
  "      Unowned = unowned;",
  "      ClassName = className;",
  "      Title = title;",
  "    }",
  "  }",
  "",
  '  [DllImport("kernel32.dll")]',
  "  private static extern void SetLastError(uint dwErrCode);",
  "",
  '  [DllImport("user32.dll", SetLastError = true)]',
  "  [return: MarshalAs(UnmanagedType.Bool)]",
  "  private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);",
  "",
  '  [DllImport("user32.dll")]',
  "  private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);",
  "",
  '  [DllImport("user32.dll")]',
  "  [return: MarshalAs(UnmanagedType.Bool)]",
  "  private static extern bool IsWindowVisible(IntPtr hWnd);",
  "",
  '  [DllImport("user32.dll")]',
  "  private static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);",
  "",
  '  [DllImport("user32.dll", CharSet = CharSet.Unicode)]',
  "  private static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);",
  "",
  '  [DllImport("user32.dll", CharSet = CharSet.Unicode)]',
  "  private static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);",
  "",
  '  [DllImport("user32.dll", SetLastError = true)]',
  "  [return: MarshalAs(UnmanagedType.Bool)]",
  "  private static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);",
  "",
  "  public static string GetWindowClassName(IntPtr hWnd) {",
  "    if (hWnd == IntPtr.Zero) {",
  "      return string.Empty;",
  "    }",
  "    StringBuilder classBuf = new StringBuilder(256);",
  "    int classLen = GetClassName(hWnd, classBuf, classBuf.Capacity);",
  "    return classLen > 0 ? classBuf.ToString(0, classLen) : string.Empty;",
  "  }",
  "",
  "  public static bool IsExcludedFallbackClass(string className) {",
  "    if (string.IsNullOrEmpty(className)) {",
  "      return false;",
  "    }",
  '    return className.EndsWith("-sic", StringComparison.OrdinalIgnoreCase) ||',
  '      string.Equals(className, "UAC_InputIndicatorOverlayWnd", StringComparison.OrdinalIgnoreCase);',
  "  }",
  "",
  "  private static bool IsPrimaryTauriWindow(WindowCandidate candidate) {",
  "    string title = candidate.Title != null ? candidate.Title.Trim() : string.Empty;",
  "    return candidate.Hwnd != IntPtr.Zero &&",
  "      candidate.Visible &&",
  "      candidate.Unowned &&",
  '      string.Equals(candidate.ClassName ?? string.Empty, "Tauri Window", StringComparison.Ordinal) &&',
  "      title.Length > 0;",
  "  }",
  "",
  "  public static IntPtr SelectTargetWindow(WindowCandidate[] candidates) {",
  "    if (candidates == null || candidates.Length == 0) {",
  "      return IntPtr.Zero;",
  "    }",
  "    IntPtr p1 = IntPtr.Zero;",
  "    IntPtr p2 = IntPtr.Zero;",
  "    IntPtr p3 = IntPtr.Zero;",
  "    IntPtr p4 = IntPtr.Zero;",
  "    for (int i = 0; i < candidates.Length; i++) {",
  "      WindowCandidate candidate = candidates[i];",
  "      if (candidate.Hwnd == IntPtr.Zero) {",
  "        continue;",
  "      }",
  "      string className = candidate.ClassName ?? string.Empty;",
  "      string title = candidate.Title != null ? candidate.Title.Trim() : string.Empty;",
  "      bool hasTitle = title.Length > 0;",
  '      bool isTauri = string.Equals(className, "Tauri Window", StringComparison.Ordinal);',
  "      if (IsPrimaryTauriWindow(candidate)) {",
  "        if (p1 == IntPtr.Zero) {",
  "          p1 = candidate.Hwnd;",
  "        }",
  "        continue;",
  "      }",
  "      if (candidate.Visible && isTauri && p2 == IntPtr.Zero) {",
  "        p2 = candidate.Hwnd;",
  "      }",
  "      if (!candidate.Visible && candidate.Unowned && isTauri && p3 == IntPtr.Zero) {",
  "        p3 = candidate.Hwnd;",
  "      }",
  "      if (candidate.Visible && candidate.Unowned && hasTitle && !IsExcludedFallbackClass(className) && p4 == IntPtr.Zero) {",
  "        p4 = candidate.Hwnd;",
  "      }",
  "    }",
  "    return p1 != IntPtr.Zero ? p1 : (p2 != IntPtr.Zero ? p2 : (p3 != IntPtr.Zero ? p3 : p4));",
  "  }",
  "",
  "  public static int CloseTauriMainWindow(uint pid) {",
  "    if (pid == 0) {",
  "      return 0;",
  "    }",
  "    bool stoppedEarly = false;",
  "    int visitedCount = 0;",
  "    System.Collections.Generic.List<WindowCandidate> candidates = new System.Collections.Generic.List<WindowCandidate>();",
  "    EnumWindowsProc callback = delegate(IntPtr hWnd, IntPtr lParam) {",
  "      visitedCount++;",
  "      uint winPid = 0;",
  "      GetWindowThreadProcessId(hWnd, out winPid);",
  "      if (winPid == 0 || winPid != pid) {",
  "        return true;",
  "      }",
  "      bool visible = IsWindowVisible(hWnd);",
  "      bool unowned = GetWindow(hWnd, GW_OWNER) == IntPtr.Zero;",
  "      string className = GetWindowClassName(hWnd);",
  "      StringBuilder titleBuf = new StringBuilder(512);",
  "      int titleLen = GetWindowText(hWnd, titleBuf, titleBuf.Capacity);",
  "      string title = titleLen > 0 ? titleBuf.ToString(0, titleLen).Trim() : string.Empty;",
  "      WindowCandidate candidate = new WindowCandidate(hWnd, visible, unowned, className, title);",
  "      candidates.Add(candidate);",
  "      if (IsPrimaryTauriWindow(candidate)) {",
  "        stoppedEarly = true;",
  "        return false;",
  "      }",
  "      return true;",
  "    };",
  "    SetLastError(0);",
  "    bool enumOk = EnumWindows(callback, IntPtr.Zero);",
  "    int enumErr = Marshal.GetLastWin32Error();",
  "    GC.KeepAlive(callback);",
  "    // Note: Win32 EnumWindows returns FALSE with LastError=0 when a desktop has 0 top-level windows.",
  "    if (!enumOk && !stoppedEarly && (enumErr != 0 || visitedCount > 0)) {",
  '      throw new InvalidOperationException("EnumWindows failed for PID " + pid + " with Win32 error " + enumErr);',
  "    }",
  "    IntPtr target = SelectTargetWindow(candidates.ToArray());",
  "    if (target == IntPtr.Zero) {",
  "      return 0;",
  "    }",
  "    if (!PostMessage(target, WM_CLOSE, IntPtr.Zero, IntPtr.Zero)) {",
  "      int win32Err = Marshal.GetLastWin32Error();",
  '      throw new InvalidOperationException("PostMessage(WM_CLOSE) failed for PID " + pid + " HWND 0x" + target.ToInt64().ToString("x") + " (Win32 error " + win32Err + ")");',
  "    }",
  "    return 1;",
  "  }",
  "}",
  "'@",
  "}",
  "$closeStatus = [BibCodeWinClose]::CloseTauriMainWindow($targetPid)",
  "if ($closeStatus -eq 0) {",
  "  $proc.Refresh()",
  "  $mainHwnd = $proc.MainWindowHandle",
  "  if ($mainHwnd -eq [IntPtr]::Zero) {",
  '    throw "No Tauri main window found and MainWindowHandle is zero for PID $targetPid"',
  "  }",
  "  $mainClass = [BibCodeWinClose]::GetWindowClassName($mainHwnd)",
  "  if ([BibCodeWinClose]::IsExcludedFallbackClass($mainClass)) {",
  "    throw \"No Tauri main window found for PID $targetPid; MainWindowHandle belongs to excluded class '$mainClass'\"",
  "  }",
  "  if (-not $proc.CloseMainWindow()) {",
  '    throw "Failed to post WM_CLOSE to main window for PID $targetPid"',
  "  }",
  "}",
].join("\n");

export function sendWindowsWmClose(
  pid: number,
  powerShell: PowerShellRunner = runWindowsPowerShell,
): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0xffff_ffff) {
    throw new WindowsReleaseSmokeError(`Invalid PID for WM_CLOSE: ${String(pid)}`);
  }
  const result = powerShell(WM_CLOSE_SCRIPT, { BIBCODE_SHUTDOWN_PID: String(pid) });
  if (result.status !== 0) {
    throw new WindowsReleaseSmokeError(
      `Failed to send WM_CLOSE to PID ${String(pid)}: ${result.stderr.trim() || result.stdout.trim()}`,
    );
  }
  return true;
}

export function killWindowsProcessTree(
  pid: number,
  options: {
    readonly timeoutMs?: number;
    readonly spawnSync?: SpawnSyncRunner;
    readonly isPidExited?: () => boolean;
  } = {},
): void {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  const result = runBoundedSyncCommand("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeoutMs: options.timeoutMs ?? 10_000,
    ...(options.spawnSync ? { spawnSync: options.spawnSync } : {}),
  });
  if (result.status === 0) return;
  const stderrText =
    typeof result.stderr === "string" ? result.stderr : result.stderr.toString("utf8");
  const stdoutText =
    typeof result.stdout === "string" ? result.stdout : result.stdout.toString("utf8");
  const detail = stderrText.trim() || stdoutText.trim();
  const isNotFound = result.status === 128 || /\bnot found\b/iu.test(detail);
  const verifiedExited = options.isPidExited ? options.isPidExited() : !isProcessAliveDefault(pid);
  if (isNotFound && verifiedExited) {
    return;
  }
  throw new WindowsReleaseSmokeError(
    `Failed to terminate process tree for PID ${String(pid)} via taskkill (exit ${String(result.status)}): ${detail || "no output"}`,
  );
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
  "if ($records.Count -eq 0) { '[]' } else { ConvertTo-Json -InputObject $records -Compress -Depth 3 }",
].join("\n");

function extractFaultingPathFromMessage(message: string): string {
  const match = /Faulting application path:\s*(.+)/iu.exec(message);
  return match?.[1]?.trim() ?? "";
}

function extractExceptionCodeFromMessage(message: string): string {
  const match = /Exception code:\s*(0x[0-9a-f]+)/iu.exec(message);
  return match?.[1]?.trim().toLowerCase() ?? "";
}

function parseStrictUtcIsoTimestampMs(raw: string): number | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,7}))?Z$/u.exec(raw);
  if (!match) {
    return undefined;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return undefined;
  }
  const frac = match[7] ?? "";
  const msPart = Number(frac.padEnd(3, "0").slice(0, 3));
  const ms = Date.UTC(year, month - 1, day, hour, minute, second, msPart);
  if (!Number.isFinite(ms)) {
    return undefined;
  }
  const roundTrip = new Date(ms);
  if (
    roundTrip.getUTCFullYear() !== year ||
    roundTrip.getUTCMonth() !== month - 1 ||
    roundTrip.getUTCDate() !== day
  ) {
    return undefined;
  }
  return ms;
}

function parseEvent1000Records(
  stdout: string,
  executable: string,
  startedAtMs: number,
  windowEndMs: number,
): ReadonlyArray<WindowsEvent1000CrashRecord> {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    throw new WindowsReleaseSmokeError(
      "Windows Event 1000 query returned empty output instead of a JSON array.",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    throw new WindowsReleaseSmokeError(
      `Failed to parse Windows Event 1000 JSON output: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new WindowsReleaseSmokeError(
      `Windows Event 1000 query returned non-array JSON (${parsed === null ? "null" : typeof parsed}).`,
    );
  }
  const canonicalTarget = normalizeWindowsProgramPath(executable);
  const matches: WindowsEvent1000CrashRecord[] = [];

  for (let index = 0; index < parsed.length; index += 1) {
    const entry = parsed[index];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new WindowsReleaseSmokeError(
        `Windows Event 1000 query returned invalid event entry at index ${String(index)}.`,
      );
    }
    const record = entry as Record<string, unknown>;
    if (typeof record.timeCreatedIso !== "string") {
      throw new WindowsReleaseSmokeError(
        `Windows Event 1000 query returned missing or non-string timeCreatedIso at index ${String(index)}.`,
      );
    }
    const timeCreatedIso = record.timeCreatedIso;
    const timeCreatedMs = parseStrictUtcIsoTimestampMs(timeCreatedIso);
    if (timeCreatedMs === undefined) {
      throw new WindowsReleaseSmokeError(
        `Windows Event 1000 query returned invalid timeCreatedIso (${JSON.stringify(timeCreatedIso)}) at index ${String(index)}.`,
      );
    }
    if (timeCreatedMs < startedAtMs || timeCreatedMs > windowEndMs) {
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

const PRODUCTION_BACKEND_PORT = 3773;

export async function reserveFreeLoopbackPort(
  requestedPort?: number,
  portLabel = "--cdp-port",
): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = NodeNet.createServer();
    server.unref();
    server.once("error", (error) => {
      reject(
        new WindowsReleaseSmokeError(
          requestedPort !== undefined
            ? `Requested ${portLabel} ${String(requestedPort)} is unavailable: ${error.message}`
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
  readonly backendPort?: number;
  readonly startedAtMs: number;
  readonly target: CdpTargetDescriptor;
  readonly driver: BoundedCdpDriver;
  readonly childEnv?: NodeJS.ProcessEnv;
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

export interface SpawnedDesktopMetadata {
  readonly pid: number;
  readonly cdpPort: number;
  readonly backendPort?: number;
  readonly startedAtMs: number;
  readonly getExitInfo: IsolatedDesktopSession["getExitInfo"];
  readonly dispose: () => Promise<void>;
}

const MANAGED_DESKTOP_ENV_KEYS: ReadonlySet<string> = new Set([
  "WSLENV",
  "BIBCODE_PORT",
  "BIBCODE_HOME",
  "WEBVIEW2_USER_DATA_FOLDER",
  "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
]);

export async function launchIsolatedShippedDesktop(
  input: {
    readonly executable: string;
    readonly bibcodeHome: string;
    readonly webview2UserDataDir: string;
    readonly cdpPort?: number;
    readonly backendPort?: number;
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
    readonly disposeTimeoutMs?: number;
    readonly onSpawned?: (meta: SpawnedDesktopMetadata) => void;
  } = {},
): Promise<IsolatedDesktopSession> {
  if (options.signal?.aborted) {
    const reason = options.signal.reason;
    throw reason instanceof Error
      ? reason
      : new WindowsReleaseSmokeError("Smoke run interrupted before desktop launch.");
  }
  const cdpPort = await reserveFreeLoopbackPort(input.cdpPort, "--cdp-port");
  let backendPort: number;
  if (input.backendPort !== undefined) {
    if (
      !Number.isSafeInteger(input.backendPort) ||
      input.backendPort < 1 ||
      input.backendPort > 65_535 ||
      input.backendPort === PRODUCTION_BACKEND_PORT ||
      input.backendPort === cdpPort
    ) {
      throw new WindowsReleaseSmokeError(
        `Requested backendPort ${String(input.backendPort)} must be a valid port distinct from ${String(PRODUCTION_BACKEND_PORT)} and CDP port ${String(cdpPort)}.`,
      );
    }
    backendPort = await reserveFreeLoopbackPort(input.backendPort, "backendPort");
  } else {
    let reservedBackendPort: number | undefined;
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const candidate = await reserveFreeLoopbackPort();
      if (candidate !== PRODUCTION_BACKEND_PORT && candidate !== cdpPort) {
        reservedBackendPort = candidate;
        break;
      }
    }
    if (reservedBackendPort === undefined) {
      throw new WindowsReleaseSmokeError(
        `Failed to reserve an isolated BIBCODE_PORT distinct from ${String(PRODUCTION_BACKEND_PORT)} and CDP port ${String(cdpPort)}.`,
      );
    }
    backendPort = reservedBackendPort;
  }

  const normalizedBaseEnv = normalizeWindowsEnv(options.baseEnv ?? process.env);
  const baseEnv: Record<string, string> = {};
  let rawWslEnv = "";
  for (const [key, value] of Object.entries(normalizedBaseEnv)) {
    const upperKey = key.toUpperCase();
    if (upperKey === "WSLENV") {
      if (value.trim().length > 0) {
        rawWslEnv = value;
      }
      continue;
    }
    if (MANAGED_DESKTOP_ENV_KEYS.has(upperKey)) {
      continue;
    }
    baseEnv[key] = value;
  }
  const preservedWslEnv = rawWslEnv
    .split(":")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && !/^BIBCODE_HOME(?:\/|$)/iu.test(entry));
  const childWslEnv = [...preservedWslEnv, "BIBCODE_HOME/p"].join(":");
  const childEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    BIBCODE_PORT: String(backendPort),
    BIBCODE_HOME: input.bibcodeHome,
    WSLENV: childWslEnv,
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
  const getExitInfo: IsolatedDesktopSession["getExitInfo"] = () => ({
    exited: exitedAtMs !== null,
    code: exitCode,
    signal: exitSignal,
    exitedAtMs,
  });

  let killSucceeded = false;
  const killErrors: unknown[] = [];
  const requestKillProcessTreeOnce = ({
    allowRetryAfterError = false,
  }: { readonly allowRetryAfterError?: boolean } = {}) => {
    if (exitedAtMs !== null || killSucceeded) return;
    if (killErrors.length > 0 && !allowRetryAfterError) return;
    try {
      killProcessTree(pid);
      killSucceeded = true;
    } catch (error) {
      killErrors.push(error);
    }
  };

  let disposePromise: Promise<void> | undefined;
  const dispose = (): Promise<void> => {
    if (disposePromise) return disposePromise;
    disposePromise = (async () => {
      driver?.close();
      if (exitedAtMs !== null) return;
      requestKillProcessTreeOnce({ allowRetryAfterError: true });
      if (!killSucceeded && exitedAtMs === null && killErrors.length > 0) {
        if (killErrors.length === 1) {
          throw killErrors[0];
        }
        throw new WindowsReleaseSmokeError(
          `Failed to terminate desktop process PID ${String(pid)} across ${String(killErrors.length)} attempts: ${killErrors.map((err) => formatErrorMessage(err)).join("; ")}`,
        );
      }
      if (exitedAtMs !== null) return;
      const disposeTimeoutMs = options.disposeTimeoutMs ?? 5_000;
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          exitPromise.then(
            () => undefined,
            () => undefined,
          ),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              reject(
                new WindowsReleaseSmokeError(
                  `Desktop process PID ${String(pid)} remained alive ${String(disposeTimeoutMs)} ms after killWindowsProcessTree.`,
                ),
              );
            }, disposeTimeoutMs);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    })();
    return disposePromise;
  };

  options.onSpawned?.({
    pid,
    cdpPort,
    backendPort,
    startedAtMs,
    getExitInfo,
    dispose,
  });

  let target: CdpTargetDescriptor;
  const onAbort = () => {
    driver?.close();
    requestKillProcessTreeOnce({ allowRetryAfterError: false });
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
    const connectPromise = connectCdp(target.webSocketDebuggerUrl, {
      stepTimeoutMs: Math.min(15_000, input.timeoutMs),
      overallTimeoutMs: input.timeoutMs,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    driver = options.signal
      ? await raceWithAbort(connectPromise, options.signal)
      : await connectPromise;
  } catch (error) {
    driver?.close();
    const effectiveError =
      options.signal?.aborted && options.signal.reason instanceof SmokeInterruptedError
        ? options.signal.reason
        : error;
    if (effectiveError instanceof SmokeInterruptedError) {
      requestKillProcessTreeOnce({ allowRetryAfterError: false });
    }
    if (!options.onSpawned) {
      try {
        await dispose();
      } catch (disposeError) {
        if (effectiveError instanceof SmokeInterruptedError) {
          throw new SmokeInterruptedError(
            effectiveError.signal,
            `${formatErrorMessage(effectiveError)} (cleanup dispose failed: ${formatErrorMessage(disposeError)})`,
            { cause: effectiveError },
          );
        }
        throw new WindowsReleaseSmokeError(
          `${formatErrorMessage(effectiveError)} (cleanup dispose failed: ${formatErrorMessage(disposeError)})`,
          { cause: effectiveError },
        );
      }
    }
    throw effectiveError;
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
  }

  return {
    pid,
    cdpPort,
    backendPort,
    startedAtMs,
    target,
    driver,
    childEnv,
    getExitInfo,
    waitForExit: () => exitPromise,
    async shutdown(shutdownTimeoutMs = 15_000) {
      driver?.close();
      return await requestCleanDesktopShutdown({
        pid,
        timeoutMs: shutdownTimeoutMs,
        ...(options.sendWmClose ? { sendWmClose: options.sendWmClose } : {}),
        waitForExit: () => exitPromise,
        killProcessTree: () => {
          requestKillProcessTreeOnce({ allowRetryAfterError: true });
          if (!killSucceeded && exitedAtMs === null && killErrors.length > 0) {
            throw killErrors[killErrors.length - 1];
          }
        },
      });
    },
    dispose,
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

export type WslRunner = (
  args: ReadonlyArray<string>,
  env?: Readonly<Record<string, string | undefined>>,
) => CommandExecResult;

export interface WindowsReleaseSmokeScenarioCapabilities {
  readonly executable: string;
  readonly executableSha256: string;
  readonly allowElevatedFirewall: boolean;
  readonly allowLiveWsl: boolean;
  readonly backendPort?: number;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly stepTimeoutMs?: number;
  readonly powerShell?: PowerShellRunner;
  readonly cleanupPowerShell?: PowerShellRunner;
  readonly runWhoamiGroups?: () => CommandExecResult;
  readonly wslRunner?: WslRunner;
  readonly fileExists?: (path: string) => boolean;
  readonly reserveRefusedPort?: () => Promise<number>;
  readonly isProcessExited?: () => boolean;
  readonly signal?: AbortSignal;
  readonly onAbortBeforeCleanup?: () => Promise<void>;
  readonly onElevatedGenerateStart?: () => void;
  readonly onElevatedFirewallRuleObserved?: (ruleName: string) => void;
  readonly onElevatedFirewallAmbiguous?: () => void;
  readonly onElevatedFirewallCleaned?: () => void;
  readonly resolveWslPrimaryBaseUrl?: (args: {
    readonly backendPort: number;
    readonly distro: string;
    readonly signal?: AbortSignal;
  }) => Promise<string | null | undefined>;
  readonly verifyWslPrimaryBackendReady?: (args: {
    readonly backendPort: number;
    readonly baseUrl?: string;
    readonly distro: string;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  }) => Promise<void>;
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
  "try {",
  "  $rules = @(Get-NetFirewallRule -ErrorAction Stop | Where-Object { $_.DisplayName -eq 'BiBCode Remote Access' })",
  "} catch [Exception] {",
  "  if ($_.FullyQualifiedErrorId -like 'ObjectNotFound*' -or $_.Exception.Message -like '*No MSFT_NetFirewallRule objects found*') {",
  "    '[]'",
  "    exit 0",
  "  }",
  "  throw",
  "}",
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
  "if ($records.Count -eq 0) { '[]' } else { ConvertTo-Json -InputObject $records -Compress -Depth 3 }",
].join("\n");

const REMOVE_OWNED_FIREWALL_RULES_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$names = $env:BIBCODE_FIREWALL_RULE_NAMES -split '\\|'",
  "foreach ($name in $names) { if ($name) { Remove-NetFirewallRule -Name $name -ErrorAction Stop } }",
].join("\n");

export function runWhoamiGroupsDefault(
  options: { readonly timeoutMs?: number; readonly spawnSync?: SpawnSyncRunner } = {},
): CommandExecResult {
  const result = runBoundedSyncCommand("whoami.exe", ["/groups"], {
    encoding: "utf8",
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.spawnSync ? { spawnSync: options.spawnSync } : {}),
  });
  return {
    status: result.status,
    stdout: typeof result.stdout === "string" ? result.stdout : result.stdout.toString("utf8"),
    stderr: typeof result.stderr === "string" ? result.stderr : result.stderr.toString("utf8"),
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

export function normalizeWindowsEnv(
  rawEnv: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const canonicalByUpper = new Map<string, { readonly key: string; readonly value: string }>();
  for (const [key, value] of Object.entries(rawEnv)) {
    if (value === undefined) continue;
    canonicalByUpper.set(key.toUpperCase(), { key, value });
  }
  const normalized: Record<string, string> = {};
  for (const entry of canonicalByUpper.values()) {
    normalized[entry.key] = entry.value;
  }
  return normalized;
}

export function runWslDefault(
  args: ReadonlyArray<string>,
  env?: Readonly<Record<string, string | undefined>>,
  options: { readonly timeoutMs?: number; readonly spawnSync?: SpawnSyncRunner } = {},
): CommandExecResult {
  const result = runBoundedSyncCommand("wsl.exe", args, {
    ...(env ? { env: normalizeWindowsEnv(env) } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.spawnSync ? { spawnSync: options.spawnSync } : {}),
    allowEnoentAsFailure: true,
  });
  return {
    status: result.status,
    stdout: Buffer.isBuffer(result.stdout)
      ? decodeWindowsCommandBytes(result.stdout)
      : result.stdout,
    stderr: Buffer.isBuffer(result.stderr)
      ? decodeWindowsCommandBytes(result.stderr)
      : result.stderr,
  };
}

function assertElevatedFirewallPreflight(
  powerShell: PowerShellRunner = runWindowsPowerShell,
  runWhoamiGroups: () => CommandExecResult = runWhoamiGroupsDefault,
): void {
  assertHostIsElevated(runWhoamiGroups);
  const existingRules = queryBiBCodeRemoteAccessRules(powerShell);
  if (existingRules.length > 0) {
    throw new WindowsReleaseSmokeError(
      `Refusing --allow-elevated-firewall because BiBCode Remote Access rule already exists before smoke run (program=${String(existingRules[0]?.program)}).`,
    );
  }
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
  if (trimmed.length === 0) {
    throw new WindowsReleaseSmokeError(
      "BiBCode Remote Access firewall rule query returned empty output instead of a JSON array.",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    throw new WindowsReleaseSmokeError(
      `Failed to parse BiBCode Remote Access firewall rule JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new WindowsReleaseSmokeError(
      `BiBCode Remote Access firewall rule query returned non-array JSON (${parsed === null ? "null" : typeof parsed}).`,
    );
  }
  return parsed.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new WindowsReleaseSmokeError(
        `BiBCode Remote Access firewall rule query returned invalid rule entry at index ${String(index)}.`,
      );
    }
    const record = entry as Record<string, unknown>;
    if (typeof record.name !== "string") {
      throw new WindowsReleaseSmokeError(
        `BiBCode Remote Access firewall rule entry at index ${String(index)} is missing string name.`,
      );
    }
    const text = (key: string): string => (typeof record[key] === "string" ? record[key] : "");
    return {
      name: record.name,
      displayName: text("displayName"),
      direction: text("direction"),
      action: text("action"),
      enabled: text("enabled"),
      profile: text("profile"),
      protocol: text("protocol"),
      program: typeof record.program === "string" ? record.program : null,
    };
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
  const profiles = new Set(
    rule.profile
      .split(",")
      .map((segment) => segment.trim().toLowerCase())
      .filter((segment) => segment.length > 0),
  );
  if (profiles.size !== 2 || !profiles.has("domain") || !profiles.has("private")) {
    throw new WindowsReleaseSmokeError(
      `BiBCode Remote Access rule profile mismatch: expected strictly Domain and Private, got ${rule.profile}.`,
    );
  }
}

function cleanupOwnedRemoteAccessFirewallRules(
  executable: string,
  powerShell: PowerShellRunner = runWindowsPowerShell,
  expectedRuleName?: string,
  onAmbiguous?: () => void,
): boolean {
  const canonicalExe = normalizeWindowsProgramPath(executable);
  const matchesRule = (rule: BiBCodeRemoteAccessFirewallRule): boolean =>
    rule.program !== null &&
    normalizeWindowsProgramPath(rule.program) === canonicalExe &&
    (expectedRuleName === undefined || rule.name === expectedRuleName);
  const owned = queryBiBCodeRemoteAccessRules(powerShell).filter(matchesRule);
  if (owned.length === 0) return false;
  if (expectedRuleName === undefined && owned.length > 1) {
    onAmbiguous?.();
    const ambiguousNames = owned.map((rule) => rule.name.trim() || "<unnamed>").join(", ");
    throw new WindowsReleaseSmokeError(
      `Refusing ambiguous firewall cleanup for ${executable}: found ${String(owned.length)} matching BiBCode Remote Access rules (${ambiguousNames}) without an observed rule name.`,
    );
  }
  const removal = powerShell(REMOVE_OWNED_FIREWALL_RULES_SCRIPT, {
    BIBCODE_FIREWALL_RULE_NAMES: owned.map((rule) => rule.name).join("|"),
  });
  if (removal.status !== 0) {
    throw new WindowsReleaseSmokeError(
      `Failed to clean up BiBCode Remote Access rule for ${executable} (exit ${String(removal.status)}): ${removal.stderr.trim()}`,
    );
  }
  const remaining = queryBiBCodeRemoteAccessRules(powerShell).filter(matchesRule);
  if (remaining.length > 0) {
    throw new WindowsReleaseSmokeError(
      `BiBCode Remote Access rule for ${executable} remained present after cleanup.`,
    );
  }
  return true;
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

function readCaseInsensitiveEnv(
  env: Readonly<Record<string, string | undefined>>,
  pattern: RegExp,
): string | undefined {
  const normalized = normalizeWindowsEnv(env);
  for (const [key, value] of Object.entries(normalized)) {
    if (pattern.test(key)) {
      const trimmed = value.trim();
      if (trimmed) {
        return trimmed;
      }
    }
  }
  return undefined;
}

export function resolveWindowsSideWslBinaryCandidates(
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): ReadonlyArray<string> {
  const candidates: string[] = [];
  const envPath = readCaseInsensitiveEnv(env, /^bibcode_wsl_server_binary$/iu);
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

const TOP_LEVEL_WSL_SYSTEM_DIRS: ReadonlySet<string> = new Set([
  "/bin",
  "/boot",
  "/dev",
  "/etc",
  "/home",
  "/lib",
  "/lib64",
  "/mnt",
  "/opt",
  "/proc",
  "/root",
  "/run",
  "/sbin",
  "/srv",
  "/sys",
  "/tmp",
  "/usr",
  "/var",
]);

function normalizeValidatedWslPath(raw: string): string | null {
  if (raw.length === 0 || !raw.startsWith("/") || /[\r\n\0]/u.test(raw)) {
    return null;
  }
  if (raw.split("/").includes("..")) {
    return null;
  }
  const normalized = NodePath.posix.normalize(raw).replace(/\/+$/u, "");
  if (normalized.length === 0 || normalized === "/") {
    return null;
  }
  return normalized;
}

export function verifyLiveWslPrerequisites(options: {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fileExists?: (path: string) => boolean;
  readonly wslRunner?: WslRunner;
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
  const env = normalizeWindowsEnv(options.env);

  const windowsBibcodeHome = readCaseInsensitiveEnv(env, /^bibcode_home$/iu);
  const wslEnvEntries = (readCaseInsensitiveEnv(env, /^wslenv$/iu) ?? "")
    .split(":")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const bibcodeWslEnvEntries = wslEnvEntries.filter(
    (entry) => entry === "BIBCODE_HOME" || entry.startsWith("BIBCODE_HOME/"),
  );
  if (windowsBibcodeHome) {
    if (bibcodeWslEnvEntries.length === 0) {
      return {
        ok: false,
        reason:
          "Unavailable evidence: WSLENV does not propagate Windows BIBCODE_HOME as a translated Linux path (/p).",
      };
    }
    for (const entry of bibcodeWslEnvEntries) {
      const slashIndex = entry.indexOf("/");
      const flags = slashIndex >= 0 ? entry.slice(slashIndex + 1) : "";
      if (
        (!flags.includes("p") && !flags.includes("l")) ||
        (flags.includes("w") && !flags.includes("u"))
      ) {
        return {
          ok: false,
          reason: `Unavailable evidence: WSLENV entry "${entry}" does not propagate Windows BIBCODE_HOME as a translated Linux path (/p).`,
        };
      }
    }
  }

  const candidates = resolveWindowsSideWslBinaryCandidates(options.cwd, env);
  const windowsCandidate = candidates.find((candidate) => fileExists(candidate));
  if (!windowsCandidate) {
    return {
      ok: false,
      reason:
        "Unavailable evidence: no Windows-side Linux bibcode server binary found in BIBCODE_WSL_SERVER_BINARY or target/<linux-triple>/{debug,release}/bibcode.",
    };
  }

  const listResult = wslRunner(["-l", "-v"], env);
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

  const wslPathResult = wslRunner(
    ["-d", targetDistro.name, "--", "wslpath", "-a", windowsCandidate],
    env,
  );
  const linuxBinary = wslPathResult.stdout.trim().split(/\r?\n/u)[0]?.trim() ?? "";
  if (wslPathResult.status !== 0 || !linuxBinary.startsWith("/")) {
    return {
      ok: false,
      reason: `Unavailable evidence: wslpath -a failed for ${windowsCandidate} inside WSL distro ${targetDistro.name}.`,
    };
  }

  const execCheck = wslRunner(["-d", targetDistro.name, "--", "test", "-x", linuxBinary], env);
  if (execCheck.status !== 0) {
    return {
      ok: false,
      reason: `Unavailable evidence: Linux bibcode binary ${linuxBinary} is not executable in WSL distro ${targetDistro.name}.`,
    };
  }

  const envProbe = wslRunner(["-d", targetDistro.name, "--", "env"], env);
  if (envProbe.status !== 0) {
    return {
      ok: false,
      reason: `Unavailable evidence: wsl.exe -d ${targetDistro.name} -- env failed with status ${String(envProbe.status)}.`,
    };
  }
  const envLines = envProbe.stdout.split(/\r?\n/u);
  const bibcodeHomeLine = envLines.findLast((line) => line.startsWith("BIBCODE_HOME="));
  const rawWslHome = bibcodeHomeLine?.slice("BIBCODE_HOME=".length) ?? "";
  const normalizedWslHome = normalizeValidatedWslPath(rawWslHome);
  if (
    normalizedWslHome === null ||
    TOP_LEVEL_WSL_SYSTEM_DIRS.has(normalizedWslHome) ||
    normalizedWslHome === "/.bibcode" ||
    normalizedWslHome.endsWith("/.bibcode") ||
    normalizedWslHome.includes("/.bibcode/")
  ) {
    return {
      ok: false,
      reason: `Unavailable evidence: WSL distro ${targetDistro.name} BIBCODE_HOME from noninteractive env is missing or not an isolated absolute Linux path (${rawWslHome || "unset"}).`,
    };
  }

  const homeLine = envLines.findLast((line) => line.startsWith("HOME="));
  const rawUserHome = homeLine?.slice("HOME=".length) ?? "";
  const normalizedUserHome = rawUserHome ? normalizeValidatedWslPath(rawUserHome) : null;
  if (
    normalizedUserHome &&
    (normalizedWslHome === normalizedUserHome ||
      normalizedWslHome === `${normalizedUserHome}/.bibcode` ||
      normalizedWslHome.startsWith(`${normalizedUserHome}/.bibcode/`))
  ) {
    return {
      ok: false,
      reason: `Unavailable evidence: WSL distro ${targetDistro.name} BIBCODE_HOME (${normalizedWslHome}) targets the default user home directory instead of an isolated test-owned root.`,
    };
  }

  if (windowsBibcodeHome) {
    const translatedHomeRes = wslRunner(
      ["-d", targetDistro.name, "--", "wslpath", "-a", windowsBibcodeHome],
      env,
    );
    const rawExpectedHome = translatedHomeRes.stdout.trim().split(/\r?\n/u)[0]?.trim() ?? "";
    const normalizedExpectedHome = normalizeValidatedWslPath(rawExpectedHome);
    if (
      translatedHomeRes.status !== 0 ||
      normalizedExpectedHome === null ||
      normalizedWslHome !== normalizedExpectedHome
    ) {
      return {
        ok: false,
        reason: `Unavailable evidence: WSL BIBCODE_HOME (${normalizedWslHome}) does not match the desktop child's isolated BIBCODE_HOME (${normalizedExpectedHome ?? "unresolved"}).`,
      };
    }
  }

  return {
    ok: true,
    distro: targetDistro.name,
    linuxBinary,
    wslHome: normalizedWslHome,
  };
}

const CLIENT_VALIDATION_SSH_ERRORS: ReadonlySet<string> = new Set([
  "SSH host or alias is required.",
  "SSH port must be between 1 and 65535.",
]);

const NON_NATIVE_SSH_ERROR_PATTERNS: ReadonlyArray<RegExp> = [
  /^failed to connect ssh host\.?$/iu,
  /desktop bridge unavailable/iu,
  /only available in the desktop app/iu,
  /failed to discover ssh hosts/iu,
  /desktop ssh host discovery is unavailable/iu,
  /desktop ipc|ipc transport|channel closed|bridge unavailable|invoke failed/iu,
];

function assertNativeSshBridgeError(errorText: string, refusedPort: number): void {
  const trimmed = errorText.trim();
  const detailText = trimmed
    .replace(/^could not prepare the ssh environment:\s*/iu, "")
    .replace(/^failed to connect ssh host:\s*/iu, "")
    .trim();
  if (
    detailText.length === 0 ||
    CLIENT_VALIDATION_SSH_ERRORS.has(trimmed) ||
    CLIENT_VALIDATION_SSH_ERRORS.has(detailText) ||
    NON_NATIVE_SSH_ERROR_PATTERNS.some(
      (pattern) => pattern.test(trimmed) || pattern.test(detailText),
    )
  ) {
    throw new WindowsReleaseSmokeError(
      `SSH initiation did not prove native desktop_bridge_ensure_ssh_environment execution (error=${errorText}).`,
    );
  }
  const hasConcreteNativeSshDetail =
    /(?:connection refused|os error 10061|connect to host|did not start bibcode|ssh_timeout|ssh launch command|failed to run ssh)/iu.test(
      detailText,
    ) ||
    (/\bssh\b/iu.test(detailText) &&
      (/(?:timed out|refused)/iu.test(detailText) ||
        detailText.includes("127.0.0.1") ||
        detailText.includes(String(refusedPort))));
  if (!hasConcreteNativeSshDetail) {
    throw new WindowsReleaseSmokeError(
      `SSH initiation returned a non-specific error instead of a native loopback SSH bridge failure (error=${errorText}).`,
    );
  }
}

function parseIpv4Octets(host: string): readonly [number, number, number, number] | null {
  const segments = host.split(".");
  if (segments.length !== 4 || segments.some((segment) => !/^\d+$/u.test(segment))) return null;
  const octets = segments.map(Number);
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return null;
  return octets as [number, number, number, number];
}

function parseIpv4MappedIpv6Octets(host: string): readonly [number, number, number, number] | null {
  const hexMatch = /^(?:::ffff:|0:0:0:0:0:ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(host);
  if (hexMatch !== null) {
    const high = Number.parseInt(hexMatch[1]!, 16);
    const low = Number.parseInt(hexMatch[2]!, 16);
    return [high >>> 8, high & 0xff, low >>> 8, low & 0xff];
  }
  const dottedMatch = /^(?:::ffff:|0:0:0:0:0:ffff:)(\d+\.\d+\.\d+\.\d+)$/u.exec(host);
  if (dottedMatch !== null) {
    return parseIpv4Octets(dottedMatch[1]!);
  }
  return null;
}

function expandIpv6Groups(host: string): ReadonlyArray<number> | null {
  if (!host.includes(":") || host.includes(".")) return null;
  const halves = host.split("::");
  if (halves.length > 2) return null;
  const parseGroupList = (part: string): ReadonlyArray<number> | null => {
    if (part.length === 0) return [];
    const tokens = part.split(":");
    const values: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/u.test(token)) return null;
      values.push(Number.parseInt(token, 16));
    }
    return values;
  };
  const left = parseGroupList(halves[0] ?? "");
  if (left === null) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseGroupList(halves[1] ?? "");
  if (right === null) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array.from({ length: missing }, () => 0), ...right];
}

function assertNonLoopbackHttpUrl(rawUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new WindowsReleaseSmokeError("Generated pairing browserUrl is not a valid URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new WindowsReleaseSmokeError(
      `Generated pairing browserUrl must use http or https, received protocol ${parsed.protocol}.`,
    );
  }
  if (parsed.port === "0") {
    throw new WindowsReleaseSmokeError(
      `Generated pairing browserUrl must use a non-zero port, received host ${parsed.hostname || "(empty)"}.`,
    );
  }
  const bareHost = parsed.hostname
    .replace(/^\[|\]$/gu, "")
    .replace(/%.*$/u, "")
    .toLowerCase();
  const cleanHost = bareHost.replace(/\.+$/u, "");
  const ipv4 = parseIpv4Octets(cleanHost);
  const mappedIpv4 = parseIpv4MappedIpv6Octets(cleanHost);
  const effectiveIpv4 = ipv4 ?? mappedIpv4;
  const ipv6Groups = expandIpv6Groups(cleanHost);
  const isIpv6UnspecifiedOrLoopback =
    ipv6Groups !== null &&
    ipv6Groups.slice(0, 7).every((group) => group === 0) &&
    (ipv6Groups[7] === 0 || ipv6Groups[7] === 1);

  if (
    cleanHost.length === 0 ||
    cleanHost === "localhost" ||
    cleanHost.endsWith(".localhost") ||
    isIpv6UnspecifiedOrLoopback ||
    effectiveIpv4?.[0] === 127 ||
    effectiveIpv4?.[0] === 0
  ) {
    throw new WindowsReleaseSmokeError(
      `Generated pairing browserUrl must be non-loopback for elevated wide share, received host ${parsed.hostname || "(empty)"}.`,
    );
  }
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isProcessOrCdpDead(error: unknown, isProcessExited?: () => boolean): boolean {
  if (isProcessExited?.()) return true;
  const message = formatErrorMessage(error);
  if (error instanceof CdpPreDispatchError && /closed/iu.test(message)) {
    return true;
  }
  return /CDP connection (?:is )?closed|CDP connection failed|CDP .+ timed out|Target closed|Session closed|WebSocket is not open/iu.test(
    message,
  );
}

function resolveValidatedWslPrimaryBaseUrl(
  rawBaseUrl: string | null | undefined,
  backendPort: number,
): string {
  if (rawBaseUrl === null || rawBaseUrl === undefined) {
    return `http://127.0.0.1:${String(backendPort)}`;
  }
  const trimmed = rawBaseUrl.trim();
  if (trimmed.length === 0) {
    throw new WindowsReleaseSmokeError("WSL primary bootstrap httpBaseUrl is empty.");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new WindowsReleaseSmokeError(
      `WSL primary bootstrap httpBaseUrl is not a valid URL: ${trimmed}`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new WindowsReleaseSmokeError(
      `WSL primary bootstrap httpBaseUrl must use http or https, received ${parsed.protocol}`,
    );
  }
  const effectivePort = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
  if (effectivePort !== String(backendPort) || effectivePort === String(PRODUCTION_BACKEND_PORT)) {
    throw new WindowsReleaseSmokeError(
      `WSL primary bootstrap httpBaseUrl ${trimmed} uses port ${effectivePort}, expected isolated port ${String(backendPort)} (must not be ${String(PRODUCTION_BACKEND_PORT)}).`,
    );
  }
  return parsed.origin;
}

type WslPrimaryBootstrapPollResult =
  | { readonly ready: true; readonly baseUrl: string }
  | { readonly ready: false; readonly reason: string };

async function verifyWslPrimaryBackendReadyDefault(args: {
  readonly backendPort: number;
  readonly baseUrl?: string;
  readonly distro: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly resolveBootstrap?: (
    timeoutMs?: number,
    signal?: AbortSignal,
  ) => Promise<WslPrimaryBootstrapPollResult>;
}): Promise<void> {
  if (
    !Number.isSafeInteger(args.backendPort) ||
    args.backendPort < 1 ||
    args.backendPort > 65_535 ||
    args.backendPort === PRODUCTION_BACKEND_PORT
  ) {
    throw new WindowsReleaseSmokeError(
      `Isolated WSL primary backend port must be a valid port distinct from ${String(PRODUCTION_BACKEND_PORT)}, got ${String(args.backendPort)}.`,
    );
  }
  const fixedBaseUrl = args.resolveBootstrap
    ? undefined
    : resolveValidatedWslPrimaryBaseUrl(args.baseUrl, args.backendPort);
  const timeoutMs = Math.max(1, args.timeoutMs ?? 20_000);
  const deadline = Date.now() + timeoutMs;
  let lastErrorMessage = "no response";
  let lastConcreteErrorMessage: string | undefined;
  let lastUrl: string | undefined;
  const rethrowFatalVerifyError = (error: unknown): void => {
    if (error instanceof SmokeInterruptedError || args.signal?.aborted) {
      const reason = args.signal?.reason;
      throw error instanceof SmokeInterruptedError
        ? error
        : reason instanceof Error
          ? reason
          : new WindowsReleaseSmokeError("Windows release smoke aborted.");
    }
    if (error instanceof WindowsReleaseSmokeError || isProcessOrCdpDead(error)) {
      throw error;
    }
  };
  for (;;) {
    if (args.signal?.aborted) {
      const reason = args.signal.reason;
      throw reason instanceof Error
        ? reason
        : new WindowsReleaseSmokeError("Windows release smoke aborted.");
    }
    let currentBaseUrl = fixedBaseUrl;
    let bootstrapTimedOut = false;
    if (args.resolveBootstrap) {
      const remainingBootstrapMs = deadline - Date.now();
      if (remainingBootstrapMs <= 0) {
        const targetLabel = lastUrl ?? `port ${String(args.backendPort)}`;
        throw new WindowsReleaseSmokeError(
          `WSL primary backend for distro ${args.distro} did not become ready at ${targetLabel} within ${String(timeoutMs)} ms: ${lastErrorMessage}`,
        );
      }
      const bootstrapController = new AbortController();
      const bootstrapTimer = setTimeout(() => {
        bootstrapTimedOut = true;
        bootstrapController.abort(new Error("WSL primary bootstrap lookup timed out."));
      }, remainingBootstrapMs);
      const onBootstrapParentAbort = () => bootstrapController.abort(args.signal?.reason);
      args.signal?.addEventListener("abort", onBootstrapParentAbort, { once: true });
      try {
        const bootstrapPromise = args.resolveBootstrap(
          remainingBootstrapMs,
          bootstrapController.signal,
        );
        bootstrapPromise.catch(() => undefined);
        const resolved = await raceWithAbort(bootstrapPromise, bootstrapController.signal);
        if (!resolved.ready) {
          lastConcreteErrorMessage = resolved.reason;
          lastErrorMessage = resolved.reason;
          currentBaseUrl = undefined;
        } else {
          currentBaseUrl = resolved.baseUrl;
        }
      } catch (error) {
        rethrowFatalVerifyError(error);
        const message = formatErrorMessage(error);
        if (!bootstrapController.signal.aborted) {
          lastConcreteErrorMessage = message;
        }
        lastErrorMessage = lastConcreteErrorMessage ?? message;
        currentBaseUrl = undefined;
      } finally {
        clearTimeout(bootstrapTimer);
        args.signal?.removeEventListener("abort", onBootstrapParentAbort);
      }
    }
    if (currentBaseUrl !== undefined && !bootstrapTimedOut) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        const targetLabel = lastUrl ?? `port ${String(args.backendPort)}`;
        throw new WindowsReleaseSmokeError(
          `WSL primary backend for distro ${args.distro} did not become ready at ${targetLabel} within ${String(timeoutMs)} ms: ${lastErrorMessage}`,
        );
      }
      const attemptController = new AbortController();
      const attemptTimer = setTimeout(
        () => attemptController.abort(new Error("timeout")),
        Math.min(2_000, remainingMs),
      );
      const onParentAbort = () => attemptController.abort(args.signal?.reason);
      args.signal?.addEventListener("abort", onParentAbort, { once: true });
      try {
        const url = new URL("/.well-known/bibcode/environment", currentBaseUrl).toString();
        lastUrl = url;
        const response = await fetch(url, {
          redirect: "error",
          signal: attemptController.signal,
        });
        if (response.status >= 300 && response.status < 400) {
          throw new WindowsReleaseSmokeError(
            `WSL primary backend for distro ${args.distro} returned unexpected HTTP ${String(response.status)} redirect at ${url}.`,
          );
        }
        if (response.ok) {
          const payload = (await response.json()) as unknown;
          const isPlainObject =
            payload !== null && typeof payload === "object" && !Array.isArray(payload);
          const platformValue = isPlainObject
            ? (payload as { readonly platform?: unknown }).platform
            : undefined;
          const isPlatformObject =
            platformValue !== null &&
            typeof platformValue === "object" &&
            !Array.isArray(platformValue);
          const platformOs = isPlatformObject
            ? (platformValue as { readonly os?: unknown }).os
            : undefined;
          if (platformOs === "linux") {
            if (Date.now() <= deadline) {
              return;
            }
            lastConcreteErrorMessage = `WSL primary readiness deadline expired before accepting ${url}`;
            lastErrorMessage = lastConcreteErrorMessage;
          } else {
            const observedOs =
              payload === null
                ? "null"
                : Array.isArray(payload)
                  ? "array"
                  : !isPlainObject
                    ? typeof payload
                    : isPlatformObject && typeof platformOs === "string"
                      ? platformOs
                      : "missing";
            lastConcreteErrorMessage = `expected Linux WSL environment descriptor (platform.os === "linux") from ${url}, got platform.os=${observedOs}`;
            lastErrorMessage = lastConcreteErrorMessage;
          }
        } else {
          lastConcreteErrorMessage = `HTTP ${String(response.status)} from ${url}`;
          lastErrorMessage = lastConcreteErrorMessage;
        }
      } catch (error) {
        rethrowFatalVerifyError(error);
        const causeMessage =
          error instanceof Error && error.cause instanceof Error ? error.cause.message : "";
        const message = causeMessage
          ? `${formatErrorMessage(error)}: ${causeMessage}`
          : formatErrorMessage(error);
        if (/redirect/iu.test(message)) {
          throw new WindowsReleaseSmokeError(
            `WSL primary backend for distro ${args.distro} failed HTTP redirect check at ${lastUrl ?? `port ${String(args.backendPort)}`}: ${message}`,
          );
        }
        if (!attemptController.signal.aborted) {
          lastConcreteErrorMessage = message;
        }
        lastErrorMessage = lastConcreteErrorMessage ?? message;
      } finally {
        clearTimeout(attemptTimer);
        args.signal?.removeEventListener("abort", onParentAbort);
      }
    }
    if (bootstrapTimedOut || Date.now() >= deadline) {
      const targetLabel = lastUrl ?? `port ${String(args.backendPort)}`;
      throw new WindowsReleaseSmokeError(
        `WSL primary backend for distro ${args.distro} did not become ready at ${targetLabel} within ${String(timeoutMs)} ms: ${lastErrorMessage}`,
      );
    }
    const sleepMs = Math.min(100, Math.max(1, deadline - Date.now()));
    try {
      await NodeTimersPromises.setTimeout(
        sleepMs,
        undefined,
        args.signal ? { signal: args.signal } : {},
      );
    } catch (sleepError) {
      if (args.signal?.aborted) {
        const reason = args.signal.reason;
        throw reason instanceof Error
          ? reason
          : new WindowsReleaseSmokeError("Windows release smoke aborted.");
      }
      throw sleepError;
    }
  }
}

export async function runWindowsReleaseSmokeScenarios(
  driver: BoundedCdpDriver,
  capabilities: WindowsReleaseSmokeScenarioCapabilities,
): Promise<WindowsReleaseSmokeScenarioRun> {
  const stepTimeoutMs = capabilities.stepTimeoutMs ?? 20_000;
  const powerShell = capabilities.powerShell ?? runWindowsPowerShell;
  const cleanupPowerShell =
    capabilities.cleanupPowerShell ??
    capabilities.powerShell ??
    ((script, env) =>
      runWindowsPowerShell(script, env, { timeoutMs: DEFAULT_HOST_COMMAND_TIMEOUT_MS }));
  const runWhoamiGroups = capabilities.runWhoamiGroups ?? runWhoamiGroupsDefault;
  const env = normalizeWindowsEnv(capabilities.env ?? process.env);
  const cwd = capabilities.cwd ?? process.cwd();
  const scenarios: SmokeScenarioResult[] = [];
  const throwIfAborted = () => {
    if (capabilities.signal?.aborted) {
      const reason = capabilities.signal.reason;
      throw reason instanceof Error
        ? reason
        : new WindowsReleaseSmokeError("Windows release smoke aborted.");
    }
  };
  const evalCdp = <T = unknown>(
    expression: string,
    overrideTimeoutMs?: number,
    options?: { readonly signal?: AbortSignal; readonly keepOpenOnTimeout?: boolean },
  ): Promise<T> => {
    if (capabilities.signal?.aborted) {
      const reason = capabilities.signal.reason;
      return Promise.reject(
        reason instanceof Error
          ? reason
          : new WindowsReleaseSmokeError("Windows release smoke aborted."),
      );
    }
    return capabilities.signal
      ? raceWithAbort(
          driver.evaluate<T>(expression, overrideTimeoutMs, options),
          capabilities.signal,
        )
      : driver.evaluate<T>(expression, overrideTimeoutMs, options);
  };

  throwIfAborted();
  if (capabilities.allowElevatedFirewall) {
    assertElevatedFirewallPreflight(powerShell, runWhoamiGroups);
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
    throwIfAborted();
    shareSummary = await evalCdp<{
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
            const reachableAt = text.match(/Reachable at [^\\r\\n]+/u)?.[0]?.trim() ?? "";
            const exposureText = text.includes("Limited to this machine.")
              ? "Limited to this machine."
              : text.includes("WSL network address is unavailable.")
                ? "WSL network address is unavailable."
                : reachableAt || "Reachable from the network.";
            return {
              settled: true,
              addressOptions: Array.from(select.querySelectorAll('option')).map((o) => o.textContent || o.value),
              exposureText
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
    if (error instanceof SmokeInterruptedError || capabilities.signal?.aborted) {
      throw error;
    }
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
  if (!processOrCdpDead && !capabilities.signal?.aborted) {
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
    } else if (shareSummary.exposureText !== "Limited to this machine.") {
      scenarios.push({
        id: "elevated-generate-firewall",
        evidenceClass: "native",
        status: "failed",
        detail: "Elevated Generate requires initial local-only exposure before widening.",
        error: `Expected initial Share exposure to be "Limited to this machine." before elevated Generate, got "${shareSummary.exposureText}".`,
      });
    } else {
      let widenedByThisRun = false;
      let observedRuleName: string | undefined;
      let firewallAmbiguous = false;
      const canonicalExe = normalizeWindowsProgramPath(capabilities.executable);
      let scenarioFailure: unknown;
      try {
        throwIfAborted();
        await evalCdp(
          `/* smokePrecheck:precheckGenerateWideOffer */ (() => {
            const another = document.querySelector('[aria-label="Another device"]');
            if (!another) {
              throw new Error('Pairing reach option "Another device" not found on Share this host tab.');
            }
            const select = document.querySelector('select[aria-label="Share address"]');
            if (!select || select.options.length === 0) {
              throw new Error("No network share address option available for Another device Generate.");
            }
            const genBtn = Array.from(document.querySelectorAll('button')).find((b) => (b.textContent || "").includes("Generate pairing offer"));
            if (!genBtn || genBtn.disabled) {
              throw new Error("Generate pairing offer button is missing or disabled.");
            }
            return { ready: true };
          })()`,
          stepTimeoutMs + 2_000,
        );
        throwIfAborted();
        const preGenerateRules = queryBiBCodeRemoteAccessRules(powerShell);
        if (preGenerateRules.length > 0) {
          const ruleSummary = preGenerateRules
            .map((rule) => `${rule.name || "<unnamed>"} [program=${String(rule.program)}]`)
            .join(", ");
          throw new WindowsReleaseSmokeError(
            `Refusing Generate because BiBCode Remote Access firewall rule already exists immediately before Generate (${ruleSummary}).`,
          );
        }
        throwIfAborted();
        if (driver.remainingOverallMs && driver.remainingOverallMs() <= 0) {
          throw new CdpPreDispatchError(
            "CDP overall deadline expired before dispatching Generate.",
          );
        }
        widenedByThisRun = true;
        capabilities.onElevatedGenerateStart?.();
        let offer:
          | { readonly clicked: false; readonly reason: string }
          | {
              readonly clicked?: true;
              readonly pairingCode: string;
              readonly browserUrl: string;
              readonly exposureText: string;
            };
        try {
          offer = await evalCdp<
            | { readonly clicked: false; readonly reason: string }
            | {
                readonly clicked?: true;
                readonly pairingCode: string;
                readonly browserUrl: string;
                readonly exposureText: string;
              }
          >(
            `/* smokeStep:generateWideOffer */ (async () => {
              const deadline = Date.now() + ${String(stepTimeoutMs)};
              const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
              let dispatchedClick = false;
              try {
                const another = document.querySelector('[aria-label="Another device"]');
                if (another) another.click();
                const select = document.querySelector('select[aria-label="Share address"]');
                if (!select || select.options.length === 0) {
                  return {
                    clicked: false,
                    reason: "No network share address option available for Another device Generate."
                  };
                }
                const genBtn = Array.from(document.querySelectorAll('button')).find((b) => (b.textContent || "").includes("Generate pairing offer"));
                if (!genBtn || genBtn.disabled) {
                  return {
                    clicked: false,
                    reason: "Generate pairing offer button is missing or disabled."
                  };
                }
                dispatchedClick = true;
                genBtn.click();
              } catch (preClickError) {
                if (!dispatchedClick) {
                  return {
                    clicked: false,
                    reason: preClickError instanceof Error ? preClickError.message : String(preClickError)
                  };
                }
                throw preClickError;
              }
              while (Date.now() < deadline) {
                const text = document.body.innerText || "";
                const widened = text.includes("Reachable at") || text.includes("Reachable from the network.");
                if (text.includes("Pairing code") && text.includes("BiBCode link") && !text.includes("Generating…") && widened) {
                  const codes = Array.from(document.querySelectorAll('code')).map((c) => c.textContent || "");
                  const reachableAt = text.match(/Reachable at [^\\r\\n]+/u)?.[0]?.trim() ?? "";
                  return {
                    clicked: true,
                    pairingCode: codes[0] || "",
                    browserUrl: codes[2] || "",
                    exposureText: reachableAt || "Reachable from the network."
                  };
                }
                await sleep(50);
              }
              throw new Error("Timed out waiting for generated pairing offer panel and network-reachable exposure.");
            })()`,
            stepTimeoutMs + 2_000,
          );
        } catch (generateError) {
          if (generateError instanceof CdpPreDispatchError) {
            widenedByThisRun = false;
            capabilities.onElevatedFirewallCleaned?.();
          }
          throw generateError;
        }
        if (offer.clicked === false) {
          widenedByThisRun = false;
          capabilities.onElevatedFirewallCleaned?.();
          throw new WindowsReleaseSmokeError(offer.reason);
        }
        if (!offer.pairingCode) {
          throw new WindowsReleaseSmokeError(
            "Generated pairing offer rendered empty pairing code.",
          );
        }
        assertNonLoopbackHttpUrl(offer.browserUrl);
        if (
          offer.exposureText.includes("Limited to this machine.") ||
          (!offer.exposureText.includes("Reachable at") &&
            !offer.exposureText.includes("Reachable from the network."))
        ) {
          throw new WindowsReleaseSmokeError(
            `Expected Share exposure to transition to network-reachable after Generate, got "${offer.exposureText}".`,
          );
        }

        const rulesAfterGenerate = queryBiBCodeRemoteAccessRules(powerShell);
        const sameExeRulesAfterGenerate = rulesAfterGenerate.filter(
          (rule) =>
            rule.program !== null && normalizeWindowsProgramPath(rule.program) === canonicalExe,
        );
        if (sameExeRulesAfterGenerate.length > 1) {
          firewallAmbiguous = true;
          capabilities.onElevatedFirewallAmbiguous?.();
        } else if (
          sameExeRulesAfterGenerate.length === 1 &&
          sameExeRulesAfterGenerate[0]!.name.trim().length > 0
        ) {
          observedRuleName = sameExeRulesAfterGenerate[0]!.name;
          capabilities.onElevatedFirewallRuleObserved?.(observedRuleName);
        }
        if (rulesAfterGenerate.length !== 1) {
          throw new WindowsReleaseSmokeError(
            `Expected 1 BiBCode Remote Access rule after widening, found ${String(rulesAfterGenerate.length)}.`,
          );
        }
        assertRuleMatchesExpectedShareGrant(rulesAfterGenerate[0]!, capabilities.executable);
        if (rulesAfterGenerate[0]!.name.trim().length === 0) {
          throw new WindowsReleaseSmokeError(
            `BiBCode Remote Access rule returned an empty rule name after widening (program=${String(rulesAfterGenerate[0]!.program)}).`,
          );
        }

        // Re-check exclusive ownership immediately before revoking!
        const rulesBeforeRevoke = queryBiBCodeRemoteAccessRules(powerShell);
        const ownedBeforeRevoke =
          rulesBeforeRevoke.length === 1 &&
          rulesBeforeRevoke[0]!.name === observedRuleName &&
          rulesBeforeRevoke[0]!.program !== null &&
          normalizeWindowsProgramPath(rulesBeforeRevoke[0]!.program) === canonicalExe;
        if (!ownedBeforeRevoke) {
          throw new WindowsReleaseSmokeError(
            `Refusing normal revoke because BiBCode Remote Access firewall rule ownership changed (expected name=${observedRuleName}, found ${String(rulesBeforeRevoke.length)} rule(s), name=${String(rulesBeforeRevoke[0]?.name)}, program=${String(rulesBeforeRevoke[0]?.program)}).`,
          );
        }

        await evalCdp(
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
        widenedByThisRun = false;
        capabilities.onElevatedFirewallCleaned?.();
      } catch (error) {
        scenarioFailure = error;
      } finally {
        if (widenedByThisRun) {
          if (capabilities.signal?.aborted && capabilities.onAbortBeforeCleanup) {
            try {
              await capabilities.onAbortBeforeCleanup();
            } catch {
              // Teardown dispose errors are captured by the caller; still attempt firewall cleanup.
            }
          }
          const recordCleanupFailure = (cleanupError: unknown) => {
            scenarioFailure =
              scenarioFailure === undefined
                ? cleanupError
                : new WindowsReleaseSmokeError(
                    `${formatErrorMessage(scenarioFailure)} (firewall cleanup error: ${formatErrorMessage(cleanupError)})`,
                  );
          };
          try {
            if (firewallAmbiguous && observedRuleName === undefined) {
              const survivingSameExe = queryBiBCodeRemoteAccessRules(cleanupPowerShell).filter(
                (rule) =>
                  rule.program !== null &&
                  normalizeWindowsProgramPath(rule.program) === canonicalExe,
              );
              if (survivingSameExe.length > 0) {
                const ambiguousNames = survivingSameExe
                  .map((rule) => rule.name.trim() || "<unnamed>")
                  .join(", ");
                recordCleanupFailure(
                  new WindowsReleaseSmokeError(
                    `Refusing ambiguous firewall cleanup for ${capabilities.executable}: found ${String(survivingSameExe.length)} matching BiBCode Remote Access rule(s) (${ambiguousNames}) without an observed rule name.`,
                  ),
                );
              }
            } else {
              const cleaned = cleanupOwnedRemoteAccessFirewallRules(
                capabilities.executable,
                cleanupPowerShell,
                observedRuleName,
                () => {
                  firewallAmbiguous = true;
                  capabilities.onElevatedFirewallAmbiguous?.();
                },
              );
              if (cleaned) {
                capabilities.onElevatedFirewallCleaned?.();
              }
            }
          } catch (cleanupError) {
            recordCleanupFailure(cleanupError);
          }
        }
      }
      if (scenarioFailure instanceof SmokeInterruptedError || capabilities.signal?.aborted) {
        throw scenarioFailure instanceof Error
          ? scenarioFailure
          : new WindowsReleaseSmokeError("Windows release smoke aborted.");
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
  const IS_SSH_MODE_BUTTON_JS = `((b) => {
    const txt = (b.textContent || "").trim();
    return txt === "SSH" || (txt.startsWith("SSH") && txt.includes("Use local SSH"));
  })`;
  const FIND_ADD_SERVER_DIALOG_JS = `(() => {
    const isDialogPopup = (el) => el.getAttribute("data-slot") === "dialog-popup";
    const isRoleDialog = (el) => el.getAttribute("role") === "dialog";
    const isExcluded = (el) => {
      if (el.getAttribute("data-slot") === "popover-popup") return true;
      for (let cur = el; cur; cur = cur.parentElement) {
        if (
          cur.hidden === true ||
          cur.hasAttribute("hidden") ||
          cur.getAttribute("aria-hidden") === "true" ||
          cur.hasAttribute("data-closed") ||
          cur.inert === true ||
          cur.hasAttribute("inert")
        ) {
          return true;
        }
      }
      return false;
    };
    const candidates = Array.from(
      document.querySelectorAll('[data-slot="dialog-popup"], [role="dialog"]'),
    ).filter((el) => !isExcluded(el));
    if (candidates.length === 0) return null;
    const hasAddServerTitle = (el) =>
      el.getAttribute("aria-label") === "Add Server" ||
      Array.from(el.querySelectorAll('[data-slot="dialog-title"], h1, h2, h3')).some(
        (node) => (node.textContent || "").trim() === "Add Server",
      );
    const isSshModeButton = ${IS_SSH_MODE_BUTTON_JS};
    const hasAddServerSshControls = (el) =>
      Array.from(el.querySelectorAll("label")).some((l) =>
        (l.textContent || "").includes("SSH host or alias"),
      ) ||
      Array.from(el.querySelectorAll("button")).some(
        (b) => (b.textContent || "").trim() === "Refresh" || isSshModeButton(b),
      );
    return (
      candidates.find((el) => isDialogPopup(el) && hasAddServerTitle(el)) ||
      candidates.find((el) => isDialogPopup(el) && hasAddServerSshControls(el)) ||
      candidates.find((el) => isRoleDialog(el) && hasAddServerTitle(el)) ||
      candidates.find((el) => isRoleDialog(el) && hasAddServerSshControls(el)) ||
      null
    );
  })`;

  if (!processOrCdpDead && !capabilities.signal?.aborted) {
    try {
      throwIfAborted();
      const refusedPort = capabilities.reserveRefusedPort
        ? await capabilities.reserveRefusedPort()
        : await reserveFreeLoopbackPort();
      await evalCdp(
        `/* smokeStep:discoverSshHosts */ (async () => {
          const deadline = Date.now() + ${String(stepTimeoutMs)};
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          const findAddServerDialog = ${FIND_ADD_SERVER_DIALOG_JS};
          const isSshModeButton = ${IS_SSH_MODE_BUTTON_JS};
          const connectTab = Array.from(document.querySelectorAll('[role="tab"]')).find((node) => (node.textContent || "").includes("Connect to a host"));
          if (connectTab) connectTab.click();
          while (Date.now() < deadline) {
            const addBtn = document.querySelector('button[aria-label="Add Server"]');
            if (addBtn) { addBtn.click(); break; }
            await sleep(50);
          }
          while (Date.now() < deadline) {
            const dialog = findAddServerDialog();
            const dialogButtons = dialog ? Array.from(dialog.querySelectorAll('button')) : [];
            const sshBtn =
              dialogButtons.find(isSshModeButton) ||
              dialogButtons.find((b) => (b.textContent || "").includes("SSH"));
            if (sshBtn) { sshBtn.click(); break; }
            await sleep(50);
          }
          while (Date.now() < deadline) {
            const dialog = findAddServerDialog();
            const refresh = dialog && Array.from(dialog.querySelectorAll('button')).find((b) => (b.textContent || "").trim() === "Refresh");
            if (refresh && !refresh.disabled) {
              const scope = refresh.closest('.overflow-hidden') || dialog;
              const getHostButtons = () => Array.from(scope.querySelectorAll('button')).filter((b) => {
                const txt = (b.textContent || "").trim();
                return b !== refresh && !b.className.includes("w-full") && (txt === "Add environment" || txt === "Adding…");
              });
              const preScopeText = (scope.textContent || "").trim();
              const preHostCount = getHostButtons().length;
              const isRefreshLoading = () =>
                Boolean(
                  refresh.disabled ||
                    refresh.querySelector('.animate-spin') ||
                    scope.querySelector('[role="status"]'),
                );
              let sawLoading = isRefreshLoading();
              let sawResultMutation = false;
              const markState = () => {
                if (isRefreshLoading()) {
                  sawLoading = true;
                }
                const curText = (scope.textContent || "").trim();
                const curHosts = getHostButtons().length;
                if (curText !== preScopeText || curHosts !== preHostCount) {
                  sawResultMutation = true;
                }
              };
              const observer = typeof MutationObserver === "function" ? new MutationObserver(markState) : null;
              observer?.observe(dialog, { subtree: true, childList: true, attributes: true, characterData: true });
              try {
                refresh.click();
                const loadingStartDeadline = Math.min(deadline, Date.now() + 1000);
                while (Date.now() < deadline) {
                  markState();
                  const discoveryErr = dialog.querySelector('.text-destructive');
                  const discoveryErrText = discoveryErr ? (discoveryErr.textContent || "").trim() : "";
                  if (discoveryErrText.length > 0 && !isRefreshLoading()) {
                    throw new Error("SSH host discovery failed: " + discoveryErrText);
                  }
                  if (!isRefreshLoading() && (sawLoading || sawResultMutation)) {
                    const hostCount = getHostButtons().length;
                    const hasEmptyState = (scope.textContent || "").includes("No new SSH hosts were discovered.");
                    if (hostCount > 0 || hasEmptyState) {
                      return { settled: true, hostCount };
                    }
                  }
                  if (!sawLoading && !sawResultMutation && Date.now() >= loadingStartDeadline) {
                    throw new Error("SSH host discovery Refresh button did not trigger loading or update discovery results.");
                  }
                  await sleep(15);
                }
                if (isRefreshLoading()) {
                  throw new Error("Timed out waiting for SSH host discovery Refresh to settle.");
                }
                if (!sawLoading && !sawResultMutation) {
                  throw new Error("SSH host discovery Refresh button did not trigger loading or update discovery results.");
                }
                throw new Error("Timed out waiting for SSH host discovery results to render.");
              } finally {
                observer?.disconnect();
              }
            }
            await sleep(50);
          }
          throw new Error("Timed out waiting for SSH discovery inside Add Server dialog.");
        })()`,
        stepTimeoutMs + 2_000,
      );

      const sshResult = await evalCdp<{
        readonly errorText: string;
        readonly dialogClosed: boolean;
      }>(
        `/* smokeStep:submitManualSsh */ (async () => {
          const deadline = Date.now() + ${String(stepTimeoutMs)};
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          const findAddServerDialog = ${FIND_ADD_SERVER_DIALOG_JS};
          const setReactInput = (input, value) => {
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
            setter.call(input, value);
            input.dispatchEvent(new Event("input", { bubbles: true }));
            input.dispatchEvent(new Event("change", { bubbles: true }));
          };
          const dialog = findAddServerDialog();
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
          const preErrEl = dialog.querySelector('.text-destructive');
          const preErrText = preErrEl ? (preErrEl.textContent || "").trim() : "";
          let sawSubmitting = false;
          let sawErrorMutation = false;
          const observer = typeof MutationObserver === "function"
            ? new MutationObserver(() => {
                if (submitBtn.disabled || (submitBtn.textContent || "").includes("Adding")) {
                  sawSubmitting = true;
                }
                const curErr = dialog.querySelector('.text-destructive');
                const curText = curErr ? (curErr.textContent || "").trim() : "";
                if (curText.length > 0 && (sawSubmitting || curText !== preErrText)) {
                  sawErrorMutation = true;
                }
              })
            : null;
          observer?.observe(dialog, { subtree: true, childList: true, attributes: true, characterData: true });
          try {
            submitBtn.click();
            while (Date.now() < deadline) {
              if (submitBtn.disabled || (submitBtn.textContent || "").includes("Adding")) {
                sawSubmitting = true;
              }
              const err = dialog.querySelector('.text-destructive');
              const text = err ? (err.textContent || "").trim() : "";
              const settled = !submitBtn.disabled && !(submitBtn.textContent || "").includes("Adding");
              if (settled && text.length > 0 && (sawSubmitting || sawErrorMutation)) {
                document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
                return { errorText: text, dialogClosed: true };
              }
              await sleep(25);
            }
            throw new Error("Timed out waiting for native desktop_bridge_ensure_ssh_environment error.");
          } finally {
            observer?.disconnect();
          }
        })()`,
        stepTimeoutMs + 2_000,
      );
      assertNativeSshBridgeError(sshResult.errorText, refusedPort);
      scenarios.push({
        id: "native-ssh-initiation",
        evidenceClass: "native",
        status: "passed",
        detail: `Native SSH bridge executed against test-user@127.0.0.1:${String(refusedPort)} and returned: ${sshResult.errorText}`,
      });
    } catch (error) {
      if (error instanceof SmokeInterruptedError || capabilities.signal?.aborted) {
        throw error;
      }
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
        readonly errorText?: string;
      }
    | undefined;
  if (!processOrCdpDead && !capabilities.signal?.aborted) {
    try {
      throwIfAborted();
      wslInspect = await evalCdp<{
        readonly settled: boolean;
        readonly available: boolean;
        readonly selectedValue: string;
        readonly statusText: string;
        readonly errorText?: string;
      }>(
        `/* smokeStep:inspectWslSettings */ (async () => {
          const deadline = Date.now() + ${String(stepTimeoutMs)};
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          const navBtn = Array.from(document.querySelectorAll('button, a')).find((node) => (node.textContent || "").trim() === "Local environment");
          if (!navBtn) throw new Error("Local environment settings nav item not found.");
          navBtn.click();
          while (Date.now() < deadline) {
            const heading = Array.from(document.querySelectorAll('h3')).find((h) => {
              const t = (h.textContent || "").trim();
              return t === "WSL backend" || t === "WSL backend unavailable";
            });
            const wslRow = heading
              ? (heading.closest('.border-t') || heading.parentElement?.parentElement?.parentElement?.parentElement || document.body)
              : null;
            const rowText = wslRow ? (wslRow.innerText || wslRow.textContent || "") : (document.body.innerText || "");
            if (rowText.includes("WSL backend") && !rowText.includes("Loading WSL backend settings…")) {
              const scope = wslRow || document.body;
              const trigger = scope.querySelector('button[aria-label="WSL backend"]') || document.querySelector('button[aria-label="WSL backend"]');
              const alertTexts = Array.from(scope.querySelectorAll('.text-destructive, [role="alert"]'))
                .map((node) => (node.textContent || "").trim())
                .filter(Boolean);
              const hasExplicitError =
                rowText.includes("Couldn't load the WSL backend state.") ||
                rowText.includes("Desktop bridge unavailable") ||
                rowText.includes("Desktop integration is unavailable") ||
                rowText.includes("WSL backend state unavailable") ||
                rowText.includes("WSL backend couldn't start:") ||
                (Boolean(trigger) && alertTexts.length > 0) ||
                (!trigger && alertTexts.some((t) => t !== "WSL backend unavailable")) ||
                (!trigger && !rowText.includes("WSL is unavailable."));
              if (hasExplicitError) {
                return {
                  settled: true,
                  available: false,
                  selectedValue: "error",
                  statusText: rowText.trim(),
                  errorText: alertTexts.join("; ") || rowText.trim(),
                };
              }
              if (trigger) {
                return {
                  settled: true,
                  available: true,
                  selectedValue: (trigger.textContent || "").trim(),
                  statusText: "WSL backend",
                  errorText: "",
                };
              }
              return {
                settled: true,
                available: false,
                selectedValue: "unavailable",
                statusText: "WSL backend unavailable",
                errorText: "",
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
      if (
        (wslInspect.errorText && wslInspect.errorText.trim().length > 0) ||
        /couldn't load the wsl backend state|desktop bridge unavailable|wsl backend state unavailable|wsl backend couldn't start/iu.test(
          wslInspect.statusText,
        )
      ) {
        throw new WindowsReleaseSmokeError(
          `Local environment WSL state failed to load: ${wslInspect.errorText?.trim() || wslInspect.statusText}`,
        );
      }
      scenarios.push({
        id: "wsl-settings-inspect",
        evidenceClass: "native",
        status: "passed",
        detail: `Inspected Local environment WSL controls (available=${String(wslInspect.available)}, value=${wslInspect.selectedValue}).`,
      });
    } catch (error) {
      if (error instanceof SmokeInterruptedError || capabilities.signal?.aborted) {
        throw error;
      }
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

  if (!processOrCdpDead && !capabilities.signal?.aborted) {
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
      let wslPrereq: ReturnType<typeof verifyLiveWslPrerequisites>;
      try {
        wslPrereq = verifyLiveWslPrerequisites({
          cwd,
          env,
          ...(capabilities.fileExists ? { fileExists: capabilities.fileExists } : {}),
          ...(capabilities.wslRunner ? { wslRunner: capabilities.wslRunner } : {}),
        });
      } catch (probeError) {
        wslPrereq = {
          ok: false,
          reason: `Unavailable evidence: WSL prerequisite probe failed (${formatErrorMessage(probeError)}).`,
        };
      }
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
        let existingFirewallRules: ReadonlyArray<BiBCodeRemoteAccessFirewallRule> | undefined;
        let firewallQueryError: unknown;
        try {
          existingFirewallRules = queryBiBCodeRemoteAccessRules(powerShell);
        } catch (error) {
          firewallQueryError = error;
        }
        if (firewallQueryError !== undefined || (existingFirewallRules?.length ?? 0) > 0) {
          const unavailableReason =
            firewallQueryError !== undefined
              ? `Unavailable evidence: unable to query existing "BiBCode Remote Access" firewall rules before entering WSL-only mode (${formatErrorMessage(firewallQueryError)}); refusing to click "Use only WSL" because recover_local deletes "BiBCode Remote Access" rules by display name.`
              : `Unavailable evidence: existing "BiBCode Remote Access" firewall rule(s) (${existingFirewallRules!.map((rule) => `${rule.name || "<unnamed>"} [program=${String(rule.program)}]`).join(", ")}) prevent safe entry into WSL-only mode because recover_local deletes "BiBCode Remote Access" rules by display name.`;
          scenarios.push({
            id: "wsl-live-restart",
            evidenceClass: "unavailable",
            status: "unavailable",
            detail:
              'Live WSL-only toggle skipped because "BiBCode Remote Access" firewall rules could not be verified clear.',
            unavailableReason,
          });
        } else {
          try {
            throwIfAborted();
            const rawBackendPortFromEnv = readCaseInsensitiveEnv(env, /^bibcode_port$/iu);
            const parsedBackendPortFromEnv =
              rawBackendPortFromEnv !== undefined && /^\d+$/u.test(rawBackendPortFromEnv)
                ? Number(rawBackendPortFromEnv)
                : undefined;
            const isolatedBackendPort = capabilities.backendPort ?? parsedBackendPortFromEnv;
            if (
              isolatedBackendPort === undefined ||
              !Number.isSafeInteger(isolatedBackendPort) ||
              isolatedBackendPort < 1 ||
              isolatedBackendPort > 65_535 ||
              isolatedBackendPort === PRODUCTION_BACKEND_PORT
            ) {
              throw new WindowsReleaseSmokeError(
                `Isolated primary backendPort (BIBCODE_PORT != ${String(PRODUCTION_BACKEND_PORT)}) is required to verify live WSL primary backend readiness (got ${String(isolatedBackendPort ?? rawBackendPortFromEnv ?? "unset")}).`,
              );
            }

            await evalCdp(
              `/* smokePrecheck:selectWslDistro */ (async () => {
                const deadline = Date.now() + ${String(stepTimeoutMs)};
                const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
                const trigger = document.querySelector('button[aria-label="WSL backend"]');
                if (!trigger) throw new Error("WSL backend selector not found.");
                trigger.click();
                const targetDistro = ${JSON.stringify(wslPrereq.distro)};
                let matchedDistro = false;
                let lastObserved = [];
                while (Date.now() < deadline) {
                  const options = Array.from(document.querySelectorAll('[role="option"]'));
                  lastObserved = options.map((o) => (o.textContent || "").trim());
                  const match = options.find((o) => {
                    const text = (o.textContent || "").trim();
                    return text === targetDistro || text === targetDistro + " (default)";
                  });
                  if (match) {
                    match.click();
                    matchedDistro = true;
                    break;
                  }
                  if (options.length > 0 && lastObserved.includes("Off")) {
                    throw new Error("WSL distro " + JSON.stringify(targetDistro) + " was not found in UI selector (observed: " + lastObserved.join(", ") + ").");
                  }
                  await sleep(50);
                }
                if (!matchedDistro) {
                  throw new Error("WSL distro " + JSON.stringify(targetDistro) + " was not found in UI selector (observed: " + (lastObserved.join(", ") || "none") + ").");
                }
                while (Date.now() < deadline) {
                  const confirm = Array.from(document.querySelectorAll('button')).find((b) => (b.textContent || "").trim() === "Use only WSL");
                  if (confirm) {
                    return { selected: true };
                  }
                  await sleep(50);
                }
                throw new Error('Confirm button "Use only WSL" not found when enabling WSL backend.');
              })()`,
              stepTimeoutMs + 2_000,
            );

            let recheckFirewallRules: ReadonlyArray<BiBCodeRemoteAccessFirewallRule> | undefined;
            let recheckFirewallError: unknown;
            try {
              recheckFirewallRules = queryBiBCodeRemoteAccessRules(powerShell);
            } catch (error) {
              recheckFirewallError = error;
            }
            if (recheckFirewallError !== undefined || (recheckFirewallRules?.length ?? 0) > 0) {
              const recheckFirewallSummary =
                recheckFirewallError !== undefined
                  ? formatErrorMessage(recheckFirewallError)
                  : `existing "BiBCode Remote Access" rule(s): ${recheckFirewallRules!.map((rule) => `${rule.name || "<unnamed>"} [program=${String(rule.program)}]`).join(", ")}`;
              try {
                await evalCdp(
                  `/* smokePrecheck:dismissWslConfirmDialog */ (async () => {
                    const findUseOnlyWslBtn = () =>
                      Array.from(document.querySelectorAll('button')).find(
                        (b) => (b.textContent || "").trim() === "Use only WSL",
                      );
                    const cancelBtn = Array.from(document.querySelectorAll('button')).find(
                      (b) => (b.textContent || "").trim() === "Cancel",
                    );
                    if (cancelBtn) {
                      cancelBtn.click();
                    } else {
                      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
                    }
                    const dismissDeadline = Date.now() + ${String(Math.min(2_000, stepTimeoutMs))};
                    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
                    while (Date.now() < dismissDeadline) {
                      if (!findUseOnlyWslBtn()) {
                        return { dismissed: true };
                      }
                      await sleep(50);
                    }
                    if (!findUseOnlyWslBtn()) {
                      return { dismissed: true };
                    }
                    throw new Error('WSL confirmation dialog remained open ("Use only WSL" still visible) after dismissal attempt.');
                  })()`,
                  stepTimeoutMs + 2_000,
                );
              } catch (dismissError) {
                if (dismissError instanceof SmokeInterruptedError || capabilities.signal?.aborted) {
                  throw dismissError;
                }
                throw new WindowsReleaseSmokeError(
                  `Blocked live WSL confirmation (${recheckFirewallSummary}), and failed to dismiss WSL confirmation dialog: ${formatErrorMessage(dismissError)}`,
                );
              }
              const recheckUnavailableReason =
                recheckFirewallError !== undefined
                  ? `Unavailable evidence: unable to verify "BiBCode Remote Access" firewall rules clear immediately before confirming "Use only WSL" (${formatErrorMessage(recheckFirewallError)}); canceled confirmation dialog because recover_local deletes "BiBCode Remote Access" rules by display name.`
                  : `Unavailable evidence: "BiBCode Remote Access" firewall rule(s) (${recheckFirewallRules!.map((rule) => `${rule.name || "<unnamed>"} [program=${String(rule.program)}]`).join(", ")}) appeared before confirming "Use only WSL"; canceled confirmation dialog because recover_local deletes "BiBCode Remote Access" rules by display name.`;
              scenarios.push({
                id: "wsl-live-restart",
                evidenceClass: "unavailable",
                status: "unavailable",
                detail:
                  'Live WSL-only toggle canceled before confirmation because "BiBCode Remote Access" firewall rules could not be verified clear.',
                unavailableReason: recheckUnavailableReason,
              });
            } else {
              let wslConfirmAttempted = false;
              let readinessError: unknown;
              try {
                throwIfAborted();
                if (driver.remainingOverallMs && driver.remainingOverallMs() <= 0) {
                  throw new CdpPreDispatchError(
                    'CDP overall deadline expired before confirming "Use only WSL".',
                  );
                }
                wslConfirmAttempted = true;
                let confirmResult:
                  | { readonly clicked: false; readonly reason: string }
                  | {
                      readonly enabled?: boolean;
                      readonly wslOnly?: boolean;
                      readonly distro?: string;
                    };
                try {
                  confirmResult = await evalCdp<
                    | { readonly clicked: false; readonly reason: string }
                    | {
                        readonly enabled?: boolean;
                        readonly wslOnly?: boolean;
                        readonly distro?: string;
                      }
                  >(
                    `/* smokeStep:toggleWslOn */ /* confirmWslOnly */ (async () => {
                      const deadline = Date.now() + ${String(stepTimeoutMs)};
                      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
                      const targetDistro = ${JSON.stringify(wslPrereq.distro)};
                      let confirmed = false;
                      while (Date.now() < deadline) {
                        const confirm = Array.from(document.querySelectorAll('button')).find((b) => (b.textContent || "").trim() === "Use only WSL");
                        if (confirm) { confirm.click(); confirmed = true; break; }
                        await sleep(50);
                      }
                      if (!confirmed) {
                        return {
                          clicked: false,
                          reason: 'Confirm button "Use only WSL" not found when enabling WSL backend.'
                        };
                      }
                      let lastTriggerText = "";
                      let lastWslOnlyActive = false;
                      while (Date.now() < deadline) {
                        const heading = Array.from(document.querySelectorAll('h3')).find((h) => {
                          const t = (h.textContent || "").trim();
                          return t === "WSL backend" || t === "WSL backend unavailable";
                        });
                        const currentTrigger = document.querySelector('button[aria-label="WSL backend"]');
                        const scope =
                          (heading && (heading.closest('.border-t') || heading.parentElement?.parentElement?.parentElement?.parentElement)) ||
                          (currentTrigger && currentTrigger.closest('.border-t')) ||
                          document.body;
                        const rowText = scope.innerText || scope.textContent || "";
                        const alertTexts = Array.from(scope.querySelectorAll('.text-destructive, [role="alert"]'))
                          .map((node) => (node.textContent || "").trim())
                          .filter(Boolean);
                        if (
                          rowText.includes("Couldn't load the WSL backend state.") ||
                          rowText.includes("Desktop bridge unavailable") ||
                          rowText.includes("Desktop integration is unavailable") ||
                          rowText.includes("WSL backend state unavailable") ||
                          rowText.includes("WSL backend couldn't start:") ||
                          alertTexts.length > 0
                        ) {
                          throw new Error("WSL backend enable entered error state: " + (alertTexts.join("; ") || rowText.trim()));
                        }
                        const triggerText = ((currentTrigger && currentTrigger.textContent) || "").trim();
                        lastTriggerText = triggerText;
                        const triggerMatchesDistro =
                          triggerText === targetDistro || triggerText === targetDistro + " (default)";
                        const wslOnlySwitch = document.querySelector('[aria-label="Run WSL only"]');
                        const wslOnlyActive =
                          Boolean(wslOnlySwitch) &&
                          (wslOnlySwitch.getAttribute("aria-checked") === "true" ||
                            wslOnlySwitch.hasAttribute("data-checked") ||
                            Boolean(wslOnlySwitch.checked));
                        lastWslOnlyActive = wslOnlyActive;
                        if (wslOnlyActive && triggerMatchesDistro) {
                          return { enabled: true, wslOnly: true, distro: targetDistro };
                        }
                        await sleep(50);
                      }
                      throw new Error(
                        "Timed out waiting for WSL-only backend to become active (trigger=" +
                          JSON.stringify(lastTriggerText) +
                          ", expectedDistro=" +
                          JSON.stringify(targetDistro) +
                          ", wslOnlyActive=" +
                          String(lastWslOnlyActive) +
                          ").",
                      );
                    })()`,
                    stepTimeoutMs + 2_000,
                  );
                } catch (confirmError) {
                  if (confirmError instanceof CdpPreDispatchError) {
                    wslConfirmAttempted = false;
                  }
                  throw confirmError;
                }
                if (
                  confirmResult &&
                  typeof confirmResult === "object" &&
                  "clicked" in confirmResult &&
                  confirmResult.clicked === false
                ) {
                  wslConfirmAttempted = false;
                  throw new WindowsReleaseSmokeError(confirmResult.reason);
                }

                const pollWslPrimaryBootstrapOnce = async (
                  bootstrapTimeoutMs?: number,
                  bootstrapSignal?: AbortSignal,
                ): Promise<WslPrimaryBootstrapPollResult> => {
                  const boundedBootstrapMs = Math.min(
                    stepTimeoutMs,
                    Math.max(1, bootstrapTimeoutMs ?? stepTimeoutMs),
                  );
                  if (capabilities.resolveWslPrimaryBaseUrl) {
                    const hookPromise = capabilities.resolveWslPrimaryBaseUrl({
                      backendPort: isolatedBackendPort,
                      distro: wslPrereq.distro,
                      ...(capabilities.signal ? { signal: capabilities.signal } : {}),
                    });
                    const hookResult = await (capabilities.signal
                      ? raceWithAbort(hookPromise, capabilities.signal)
                      : hookPromise);
                    if (
                      hookResult === null ||
                      hookResult === undefined ||
                      hookResult.trim().length === 0
                    ) {
                      return {
                        ready: false,
                        reason:
                          "WSL primary bootstrap hook did not expose a non-empty httpBaseUrl yet.",
                      };
                    }
                    return {
                      ready: true,
                      baseUrl: resolveValidatedWslPrimaryBaseUrl(hookResult, isolatedBackendPort),
                    };
                  }
                  const bootstrapResult = await evalCdp<{
                    readonly hasTauri?: boolean;
                    readonly timedOut?: boolean;
                    readonly foundPrimary?: boolean;
                    readonly bootstrapCount?: number;
                    readonly httpBaseUrl?: string | null;
                    readonly hasRunningDistro?: boolean;
                    readonly runningDistro?: string | null;
                  } | null>(
                    `/* smokePrecheck:resolveWslPrimaryBaseUrl */ (async () => {
                        const hostWindow =
                          typeof window !== "undefined"
                            ? window
                            : typeof globalThis !== "undefined"
                              ? globalThis
                              : null;
                        const internals = hostWindow && hostWindow.__TAURI_INTERNALS__;
                        const globalCore = hostWindow && hostWindow.__TAURI__ && hostWindow.__TAURI__.core;
                        const invokeFn =
                          internals && typeof internals.invoke === "function"
                            ? (cmd, args) => internals.invoke(cmd, args)
                            : globalCore && typeof globalCore.invoke === "function"
                              ? (cmd, args) => globalCore.invoke(cmd, args)
                              : null;
                        if (!invokeFn) return null;
                        const setTimerFn =
                          typeof setTimeout === "function"
                            ? setTimeout
                            : hostWindow && typeof hostWindow.setTimeout === "function"
                              ? hostWindow.setTimeout.bind(hostWindow)
                              : null;
                        const clearTimerFn =
                          typeof clearTimeout === "function"
                            ? clearTimeout
                            : hostWindow && typeof hostWindow.clearTimeout === "function"
                              ? hostWindow.clearTimeout.bind(hostWindow)
                              : null;
                        let timerId = null;
                        const invokePromise = Promise.resolve().then(() =>
                          invokeFn("desktop_bridge_get_local_environment_bootstraps", {}),
                        );
                        invokePromise.catch(() => undefined);
                        const timeoutPromise = setTimerFn
                          ? new Promise((resolve) => {
                              timerId = setTimerFn(
                                () => resolve({ timedOut: true }),
                                ${String(boundedBootstrapMs)},
                              );
                            })
                          : null;
                        let bootstraps;
                        try {
                          const outcome = timeoutPromise
                            ? await Promise.race([
                                invokePromise.then((value) => ({ timedOut: false, value })),
                                timeoutPromise,
                              ])
                            : { timedOut: false, value: await invokePromise };
                          if (outcome && outcome.timedOut) {
                            return { hasTauri: true, timedOut: true };
                          }
                          bootstraps = outcome.value;
                        } finally {
                          if (timerId !== null && clearTimerFn) {
                            clearTimerFn(timerId);
                          }
                        }
                        if (!Array.isArray(bootstraps)) {
                          return { hasTauri: true, foundPrimary: false, bootstrapCount: 0 };
                        }
                        const primary = bootstraps.find((entry) => entry && typeof entry === "object" && entry.id === "primary");
                        if (!primary) {
                          return { hasTauri: true, foundPrimary: false, bootstrapCount: bootstraps.length };
                        }
                        return {
                          hasTauri: true,
                          foundPrimary: true,
                          httpBaseUrl: typeof primary.httpBaseUrl === "string" ? primary.httpBaseUrl : null,
                          hasRunningDistro: "runningDistro" in primary,
                          runningDistro: typeof primary.runningDistro === "string" ? primary.runningDistro : null
                        };
                      })()`,
                    boundedBootstrapMs,
                    {
                      ...(bootstrapSignal ? { signal: bootstrapSignal } : {}),
                      keepOpenOnTimeout: true,
                    },
                  );
                  if (
                    bootstrapResult !== null &&
                    typeof bootstrapResult === "object" &&
                    bootstrapResult.timedOut === true
                  ) {
                    return {
                      ready: false,
                      reason: "Desktop local environment bootstrap lookup timed out.",
                    };
                  }
                  if (
                    bootstrapResult === null ||
                    typeof bootstrapResult !== "object" ||
                    bootstrapResult.hasTauri !== true
                  ) {
                    return {
                      ready: true,
                      baseUrl: resolveValidatedWslPrimaryBaseUrl(undefined, isolatedBackendPort),
                    };
                  }
                  if (bootstrapResult.foundPrimary !== true) {
                    return {
                      ready: false,
                      reason: `Desktop local environment bootstraps did not include primary yet (count=${String(bootstrapResult.bootstrapCount ?? 0)}).`,
                    };
                  }
                  if (
                    typeof bootstrapResult.httpBaseUrl !== "string" ||
                    bootstrapResult.httpBaseUrl.trim().length === 0
                  ) {
                    return {
                      ready: false,
                      reason:
                        "Desktop primary bootstrap did not expose a non-empty httpBaseUrl yet.",
                    };
                  }
                  const validatedBaseUrl = resolveValidatedWslPrimaryBaseUrl(
                    bootstrapResult.httpBaseUrl,
                    isolatedBackendPort,
                  );
                  if (
                    bootstrapResult.hasRunningDistro &&
                    bootstrapResult.runningDistro !== wslPrereq.distro
                  ) {
                    return {
                      ready: false,
                      reason: `Desktop primary bootstrap reported runningDistro=${bootstrapResult.runningDistro === null ? "null" : JSON.stringify(bootstrapResult.runningDistro)}, expected ${JSON.stringify(wslPrereq.distro)}.`,
                    };
                  }
                  return { ready: true, baseUrl: validatedBaseUrl };
                };

                if (capabilities.verifyWslPrimaryBackendReady) {
                  const bootstrapDeadline = Date.now() + stepTimeoutMs;
                  let resolvedPrimaryBaseUrl: string | undefined;
                  let lastBootstrapReason =
                    "Desktop primary bootstrap did not become ready before timeout.";
                  for (;;) {
                    throwIfAborted();
                    const remainingBootstrapMs = bootstrapDeadline - Date.now();
                    if (remainingBootstrapMs <= 0) {
                      throw new WindowsReleaseSmokeError(lastBootstrapReason);
                    }
                    const pollResult = await pollWslPrimaryBootstrapOnce(remainingBootstrapMs);
                    if (pollResult.ready) {
                      resolvedPrimaryBaseUrl = pollResult.baseUrl;
                      break;
                    }
                    lastBootstrapReason = pollResult.reason;
                    if (Date.now() >= bootstrapDeadline) {
                      throw new WindowsReleaseSmokeError(lastBootstrapReason);
                    }
                    const sleepMs = Math.min(100, Math.max(1, bootstrapDeadline - Date.now()));
                    await NodeTimersPromises.setTimeout(
                      sleepMs,
                      undefined,
                      capabilities.signal ? { signal: capabilities.signal } : {},
                    );
                  }
                  const verifyPromise = capabilities.verifyWslPrimaryBackendReady({
                    backendPort: isolatedBackendPort,
                    baseUrl: resolvedPrimaryBaseUrl,
                    distro: wslPrereq.distro,
                    timeoutMs: stepTimeoutMs,
                    ...(capabilities.signal ? { signal: capabilities.signal } : {}),
                  });
                  await (capabilities.signal
                    ? raceWithAbort(verifyPromise, capabilities.signal)
                    : verifyPromise);
                } else {
                  await verifyWslPrimaryBackendReadyDefault({
                    backendPort: isolatedBackendPort,
                    distro: wslPrereq.distro,
                    ...(capabilities.signal ? { signal: capabilities.signal } : {}),
                    timeoutMs: stepTimeoutMs,
                    resolveBootstrap: pollWslPrimaryBootstrapOnce,
                  });
                }
              } catch (error) {
                readinessError = error;
              } finally {
                if (wslConfirmAttempted && !capabilities.signal?.aborted) {
                  try {
                    await evalCdp(
                      `/* smokeStep:toggleWslOff */ (async () => {
                        const deadline = Date.now() + ${String(stepTimeoutMs)};
                        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
                        const readWslError = () => {
                          const heading = Array.from(document.querySelectorAll('h3')).find((h) => {
                            const t = (h.textContent || "").trim();
                            return t === "WSL backend" || t === "WSL backend unavailable";
                          });
                          const currentTrigger = document.querySelector('button[aria-label="WSL backend"]');
                          const scope =
                            (heading && (heading.closest('.border-t') || heading.parentElement?.parentElement?.parentElement?.parentElement)) ||
                            (currentTrigger && currentTrigger.closest('.border-t')) ||
                            document.body;
                          const rowText = scope.innerText || scope.textContent || "";
                          const alertTexts = Array.from(scope.querySelectorAll('.text-destructive, [role="alert"]'))
                            .map((node) => (node.textContent || "").trim())
                            .filter(Boolean);
                          if (
                            rowText.includes("Couldn't load the WSL backend state.") ||
                            rowText.includes("Desktop bridge unavailable") ||
                            rowText.includes("Desktop integration is unavailable") ||
                            rowText.includes("WSL backend state unavailable") ||
                            rowText.includes("WSL backend couldn't start:") ||
                            alertTexts.length > 0
                          ) {
                            return alertTexts.join("; ") || rowText.trim();
                          }
                          return "";
                        };
                        const errorBeforeDisable = readWslError();
                        const assertCleanOffOrContinue = (checkNewError) => {
                          const currentError = readWslError();
                          if (checkNewError && currentError && currentError !== errorBeforeDisable) {
                            throw new Error("WSL backend disable entered error state: " + currentError);
                          }
                          const currentTrigger = document.querySelector('button[aria-label="WSL backend"]');
                          return (
                            !currentError &&
                            Boolean(currentTrigger) &&
                            (currentTrigger.textContent || "").trim() === "Off" &&
                            !document.querySelector('[aria-label="Run WSL only"]')
                          );
                        };
                        let directRecoveryBtn = null;
                        let trigger = null;
                        while (Date.now() < deadline) {
                          directRecoveryBtn = Array.from(document.querySelectorAll('button')).find((b) => {
                            const text = (b.textContent || "").trim();
                            return !b.disabled && text === "Switch to Windows";
                          });
                          if (directRecoveryBtn) break;
                          const candidateTrigger = document.querySelector('button[aria-label="WSL backend"]');
                          if (candidateTrigger && !candidateTrigger.disabled) {
                            trigger = candidateTrigger;
                            break;
                          }
                          await sleep(50);
                        }
                        if (directRecoveryBtn) {
                          directRecoveryBtn.click();
                        } else {
                          if (!trigger) {
                            const disabledTrigger = document.querySelector('button[aria-label="WSL backend"]');
                            throw new Error(disabledTrigger ? "WSL backend selector stayed disabled." : "WSL backend selector not found.");
                          }
                          trigger.click();
                          let pickedOff = false;
                          while (Date.now() < deadline) {
                            const offOption = Array.from(document.querySelectorAll('[role="option"]')).find((o) => (o.textContent || "").trim() === "Off");
                            if (offOption) { offOption.click(); pickedOff = true; break; }
                            await sleep(50);
                          }
                          if (!pickedOff) {
                            throw new Error("WSL Off option not found in UI selector.");
                          }
                          while (Date.now() < deadline) {
                            const confirm = Array.from(document.querySelectorAll('button')).find((b) => {
                              const text = (b.textContent || "").trim();
                              return !b.disabled && (text === "Switch to Windows" || text === "Disable WSL");
                            });
                            if (confirm) { confirm.click(); break; }
                            if (assertCleanOffOrContinue(true)) return { enabled: false };
                            await sleep(50);
                          }
                        }
                        while (Date.now() < deadline) {
                          if (assertCleanOffOrContinue(true)) return { enabled: false };
                          await sleep(50);
                        }
                        const remainingError = readWslError();
                        if (remainingError) {
                          throw new Error("WSL backend disable entered error state: " + remainingError);
                        }
                        throw new Error("Timed out waiting for WSL backend to stop cleanly with Off state.");
                      })()`,
                      stepTimeoutMs + 2_000,
                    );
                  } catch (toggleOffError) {
                    if (
                      toggleOffError instanceof SmokeInterruptedError ||
                      capabilities.signal?.aborted
                    ) {
                      readinessError = toggleOffError;
                    } else if (readinessError === undefined) {
                      readinessError = toggleOffError;
                    } else if (!(readinessError instanceof SmokeInterruptedError)) {
                      readinessError = new WindowsReleaseSmokeError(
                        `${formatErrorMessage(readinessError)} (WSL toggle-off error: ${formatErrorMessage(toggleOffError)})`,
                      );
                    }
                  }
                }
              }

              if (readinessError !== undefined) {
                throw readinessError;
              }

              scenarios.push({
                id: "wsl-live-restart",
                evidenceClass: "native",
                status: "passed",
                detail: `Toggled live WSL backend on and off cleanly for distro ${wslPrereq.distro} using ${wslPrereq.linuxBinary} and BIBCODE_HOME=${wslPrereq.wslHome}.`,
              });
            }
          } catch (error) {
            if (error instanceof SmokeInterruptedError || capabilities.signal?.aborted) {
              throw error;
            }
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
    readonly attempted: boolean;
    readonly exitCode: number | null;
    readonly passed: boolean;
  };
  readonly event1000QueryCompleted: boolean;
  readonly event1000QueryError?: string;
  readonly event1000CanonicalCrashCount: number | null;
  readonly event1000Crashes: ReadonlyArray<WindowsEvent1000CrashRecord>;
  readonly teardownErrors: ReadonlyArray<string>;
  readonly passed: boolean;
}

export interface SmokeSignalSource {
  on(event: "SIGINT" | "SIGTERM", listener: () => void): unknown;
  off(event: "SIGINT" | "SIGTERM", listener: () => void): unknown;
}

export class SmokeInterruptedError extends WindowsReleaseSmokeError {
  readonly signal: "SIGINT" | "SIGTERM";
  constructor(
    signal: "SIGINT" | "SIGTERM",
    message?: string,
    options?: WindowsReleaseSmokeErrorOptions,
  ) {
    super(message ?? `Windows release smoke interrupted by ${signal}.`, options);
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

export interface RunWindowsReleaseSmokeOptions {
  readonly platform?: NodeJS.Platform;
  readonly lockDir?: string;
  readonly tempDir?: string;
  readonly accountKey?: string;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly assertNoRunning?: (input?: { readonly executable: string }) => void;
  readonly snapshotDeepLink?: (snapshotPath: string) => () => void;
  readonly launchDesktop?: (
    paths: IsolatedSmokePaths,
    launchOptions?: {
      readonly signal?: AbortSignal;
      readonly onSpawned?: (meta: SpawnedDesktopMetadata) => void;
      readonly baseEnv?: Record<string, string>;
    },
  ) => Promise<IsolatedDesktopSession>;
  readonly queryEvent1000?: (input: {
    readonly executable: string;
    readonly startedAtMs: number;
    readonly exitedAtMs: number;
  }) => Promise<ReadonlyArray<WindowsEvent1000CrashRecord>>;
  readonly powerShell?: PowerShellRunner;
  readonly runWhoamiGroups?: () => CommandExecResult;
  readonly wslRunner?: WslRunner;
  readonly fileExists?: (path: string) => boolean;
  readonly resolveWslPrimaryBaseUrl?: WindowsReleaseSmokeScenarioCapabilities["resolveWslPrimaryBaseUrl"];
  readonly verifyWslPrimaryBackendReady?: WindowsReleaseSmokeScenarioCapabilities["verifyWslPrimaryBackendReady"];
  readonly isPidAlive?: (pid: number) => boolean;
  readonly signalSource?: SmokeSignalSource;
  readonly spawnSync?: SpawnSyncRunner;
  readonly fs?: SmokePathFs;
  readonly pathStyle?: SmokePathStyle;
}

export async function runWindowsReleaseSmoke(
  args: WindowsReleaseSmokeArgs,
  options: RunWindowsReleaseSmokeOptions = {},
): Promise<WindowsReleaseSmokeReport> {
  // oxlint-disable-next-line bibcode/no-global-process-runtime -- Standalone CLI checks host platform at entry and supports injection in tests.
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    throw new WindowsReleaseSmokeError(
      `smoke-windows-release runs only on Windows (win32), received ${platform}.`,
    );
  }
  const normalizedBaseEnv = normalizeWindowsEnv(options.baseEnv ?? process.env);

  validateWindowsSmokePaths(
    {
      executable: args.executable,
      ...(args.bibcodeHomeParent ? { bibcodeHomeParent: args.bibcodeHomeParent } : {}),
      ...(args.jsonOut !== undefined ? { jsonOut: args.jsonOut } : {}),
    },
    {
      env: normalizedBaseEnv,
      platform,
      ...(options.fs ? { fs: options.fs } : {}),
      ...(options.pathStyle ? { pathStyle: options.pathStyle } : {}),
      ...(options.lockDir ? { lockDir: options.lockDir } : {}),
      ...(options.tempDir ? { tempDir: options.tempDir } : {}),
      ...(options.accountKey ? { accountKey: options.accountKey } : {}),
    },
  );

  const deadlineMs = Date.now() + args.timeoutMs;
  const remainingForegroundTimeoutMs = () =>
    Math.max(1, Math.min(DEFAULT_HOST_COMMAND_TIMEOUT_MS, deadlineMs - Date.now()));
  const foregroundPowerShell: PowerShellRunner =
    options.powerShell ??
    ((script, env) =>
      runWindowsPowerShell(script, env, {
        timeoutMs: remainingForegroundTimeoutMs(),
        ...(options.spawnSync ? { spawnSync: options.spawnSync } : {}),
      }));
  const cleanupPowerShell: PowerShellRunner =
    options.powerShell ??
    ((script, env) =>
      runWindowsPowerShell(script, env, {
        timeoutMs: DEFAULT_HOST_COMMAND_TIMEOUT_MS,
        ...(options.spawnSync ? { spawnSync: options.spawnSync } : {}),
      }));
  const foregroundWhoami =
    options.runWhoamiGroups ??
    (() =>
      runWhoamiGroupsDefault({
        timeoutMs: remainingForegroundTimeoutMs(),
        ...(options.spawnSync ? { spawnSync: options.spawnSync } : {}),
      }));
  const foregroundWsl =
    options.wslRunner ??
    ((wslArgs: ReadonlyArray<string>, wslEnv?: Readonly<Record<string, string | undefined>>) =>
      runWslDefault(wslArgs, wslEnv, {
        timeoutMs: remainingForegroundTimeoutMs(),
        ...(options.spawnSync ? { spawnSync: options.spawnSync } : {}),
      }));

  const lock = acquireSmokeAccountLock({
    platform,
    env: normalizedBaseEnv,
    ...(options.lockDir ? { lockDir: options.lockDir } : {}),
    ...(options.tempDir ? { tempDir: options.tempDir } : {}),
    ...(options.accountKey ? { accountKey: options.accountKey } : {}),
    ...(options.isPidAlive ? { isPidAlive: options.isPidAlive } : {}),
  });

  // oxlint-disable-next-line bibcode/no-global-process-runtime -- Signal cleanup binds to process in standalone runs and accepts test injection.
  const signalSource = options.signalSource ?? process;
  const abortController = new AbortController();
  let inTeardown = false;
  let teardownInterruptSignal: "SIGINT" | "SIGTERM" | undefined;
  const handleSignal = (signal: "SIGINT" | "SIGTERM") => {
    if (inTeardown) {
      teardownInterruptSignal ??= signal;
      return;
    }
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
  let shaResult: ExecutableSha256Result | undefined;
  let session: IsolatedDesktopSession | undefined;
  let launchedMeta: SpawnedDesktopMetadata | undefined;
  let elevatedFirewallCleanupPending = false;
  let elevatedFirewallAmbiguous = false;
  let observedElevatedFirewallRuleName: string | undefined;
  let scenarioRun: WindowsReleaseSmokeScenarioRun = {
    executableSha256: "",
    scenarios: [],
    hasFailures: false,
  };
  let scenarioUnexpectedError: unknown;
  let cleanShutdown: WindowsReleaseSmokeReport["cleanShutdown"] = {
    method: "WM_CLOSE",
    attempted: false,
    exitCode: null,
    passed: false,
  };
  let shutdownError: unknown;
  let crashes: ReadonlyArray<WindowsEvent1000CrashRecord> = [];
  let event1000Error: unknown;
  let event1000Queried = false;
  let observedExitedAtMs: number | null = null;
  let primaryError: unknown;
  const teardownErrors: string[] = [];
  let skipIsolatedCleanup = false;
  let disposePromise: Promise<void> | undefined;

  const disposeSessionOnce = (): Promise<void> => {
    if (disposePromise) return disposePromise;
    const target = session ?? launchedMeta;
    if (!target) {
      disposePromise = Promise.resolve();
      return disposePromise;
    }
    disposePromise = (async () => {
      try {
        await target.dispose();
      } catch (error) {
        teardownErrors.push(`dispose: ${formatErrorMessage(error)}`);
        if (!cleanShutdown.passed) {
          skipIsolatedCleanup = true;
        }
      }
    })();
    return disposePromise;
  };

  try {
    isolated = assertSafeIsolatedSmokePaths(
      {
        executable: args.executable,
        ...(args.bibcodeHomeParent ? { bibcodeHomeParent: args.bibcodeHomeParent } : {}),
        ...(args.jsonOut !== undefined ? { jsonOut: args.jsonOut } : {}),
      },
      {
        env: normalizedBaseEnv,
        platform,
        ...(options.fs ? { fs: options.fs } : {}),
        ...(options.pathStyle ? { pathStyle: options.pathStyle } : {}),
        ...(options.lockDir ? { lockDir: options.lockDir } : {}),
        ...(options.tempDir ? { tempDir: options.tempDir } : {}),
        ...(options.accountKey ? { accountKey: options.accountKey } : {}),
      },
    );
    shaResult = verifyExecutableSha256(isolated.executable, args.expectedSha256);
    scenarioRun = {
      executableSha256: shaResult.sha256,
      scenarios: [],
      hasFailures: false,
    };
    if (options.assertNoRunning) {
      options.assertNoRunning({ executable: isolated.executable });
    } else {
      assertNoRunningDesktopInstance({
        executable: isolated.executable,
        powerShell: foregroundPowerShell,
      });
    }
    if (args.allowElevatedFirewall) {
      assertElevatedFirewallPreflight(foregroundPowerShell, foregroundWhoami);
    }
    restoreDeepLink = options.snapshotDeepLink
      ? options.snapshotDeepLink(isolated.registrySnapshotPath)
      : snapshotAndRestoreDeepLinkHandler({
          snapshotPath: isolated.registrySnapshotPath,
          ...(options.powerShell ? { powerShell: options.powerShell } : {}),
        });

    const onSpawned = (meta: SpawnedDesktopMetadata) => {
      launchedMeta = meta;
    };
    session = options.launchDesktop
      ? await raceWithAbort(
          options.launchDesktop(isolated, {
            signal: abortController.signal,
            onSpawned,
            baseEnv: normalizedBaseEnv,
          }),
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
          { signal: abortController.signal, onSpawned, baseEnv: normalizedBaseEnv },
        );
    launchedMeta ??= {
      pid: session.pid,
      cdpPort: session.cdpPort,
      ...(session.backendPort !== undefined ? { backendPort: session.backendPort } : {}),
      startedAtMs: session.startedAtMs,
      getExitInfo: session.getExitInfo,
      dispose: session.dispose,
    };

    const scenarioEnv = session.childEnv
      ? normalizeWindowsEnv(session.childEnv)
      : { ...normalizedBaseEnv, BIBCODE_HOME: isolated.bibcodeHome };
    const effectiveBackendPort = session.backendPort ?? launchedMeta.backendPort;
    const scenarioPromise = runWindowsReleaseSmokeScenarios(session.driver, {
      executable: isolated.executable,
      executableSha256: shaResult.sha256,
      allowElevatedFirewall: args.allowElevatedFirewall,
      allowLiveWsl: args.allowLiveWsl,
      ...(effectiveBackendPort !== undefined ? { backendPort: effectiveBackendPort } : {}),
      env: scenarioEnv,
      isProcessExited: () => session?.getExitInfo().exited ?? false,
      powerShell: foregroundPowerShell,
      cleanupPowerShell,
      runWhoamiGroups: foregroundWhoami,
      wslRunner: foregroundWsl,
      signal: abortController.signal,
      onAbortBeforeCleanup: disposeSessionOnce,
      onElevatedGenerateStart: () => {
        elevatedFirewallCleanupPending = true;
      },
      onElevatedFirewallRuleObserved: (ruleName) => {
        observedElevatedFirewallRuleName = ruleName;
      },
      onElevatedFirewallAmbiguous: () => {
        elevatedFirewallAmbiguous = true;
      },
      onElevatedFirewallCleaned: () => {
        elevatedFirewallCleanupPending = false;
        observedElevatedFirewallRuleName = undefined;
      },
      ...(options.resolveWslPrimaryBaseUrl
        ? { resolveWslPrimaryBaseUrl: options.resolveWslPrimaryBaseUrl }
        : {}),
      ...(options.verifyWslPrimaryBackendReady
        ? { verifyWslPrimaryBackendReady: options.verifyWslPrimaryBackendReady }
        : {}),
      ...(options.fileExists ? { fileExists: options.fileExists } : {}),
    });
    scenarioPromise.catch(() => undefined);
    try {
      scenarioRun = await raceWithAbort(scenarioPromise, abortController.signal);
    } catch (error) {
      if (error instanceof SmokeInterruptedError) {
        await disposeSessionOnce();
        await Promise.race([
          scenarioPromise.catch(() => undefined),
          NodeTimersPromises.setTimeout(5_000),
        ]);
        throw error;
      }
      scenarioUnexpectedError = error;
    }

    let exitedAtMs: number | null = null;
    const preShutdownExit = session.getExitInfo();
    if (preShutdownExit.exited) {
      exitedAtMs = preShutdownExit.exitedAtMs;
      observedExitedAtMs = exitedAtMs;
      cleanShutdown = {
        method: "WM_CLOSE",
        attempted: false,
        exitCode: preShutdownExit.code,
        passed: false,
      };
      shutdownError = new WindowsReleaseSmokeError(
        `Desktop process exited before WM_CLOSE shutdown (code=${String(preShutdownExit.code)}, signal=${String(preShutdownExit.signal)}).`,
      );
    } else {
      cleanShutdown = {
        method: "WM_CLOSE",
        attempted: true,
        exitCode: null,
        passed: false,
      };
      try {
        const shutdownResult = await raceWithAbort(
          session.shutdown(Math.min(15_000, args.timeoutMs)),
          abortController.signal,
        );
        exitedAtMs = session.getExitInfo().exitedAtMs ?? shutdownResult.exitedAtMs;
        observedExitedAtMs = exitedAtMs;
        cleanShutdown = {
          method: "WM_CLOSE",
          attempted: true,
          exitCode: shutdownResult.exitCode,
          passed: shutdownResult.exitCode === 0,
        };
      } catch (error) {
        if (error instanceof SmokeInterruptedError) {
          throw error;
        }
        shutdownError = error;
        await disposeSessionOnce();
        const postExit = session.getExitInfo();
        exitedAtMs = postExit.exitedAtMs;
        observedExitedAtMs = exitedAtMs;
        cleanShutdown = {
          method: "WM_CLOSE",
          attempted: true,
          exitCode: postExit.code,
          passed: false,
        };
      }
    }

    if (exitedAtMs === null) {
      event1000Error = new WindowsReleaseSmokeError(
        "Skipped post-shutdown Event 1000 query because desktop process exit was never observed.",
      );
    } else {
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
        event1000Queried = true;
      } catch (error) {
        if (error instanceof SmokeInterruptedError) {
          throw error;
        }
        event1000Error = error;
      }
    }
  } catch (error) {
    primaryError = error;
  } finally {
    inTeardown = true;
    try {
      await disposeSessionOnce();

      if (launchedMeta !== undefined && !cleanShutdown.passed) {
        const observedExit = launchedMeta.getExitInfo();
        cleanShutdown = {
          method: "WM_CLOSE",
          attempted: cleanShutdown.attempted,
          exitCode: cleanShutdown.exitCode ?? observedExit.code,
          passed: false,
        };
      }

      if (
        launchedMeta !== undefined &&
        !event1000Queried &&
        !(primaryError instanceof SmokeInterruptedError) &&
        isolated
      ) {
        const startupExitedAtMs = launchedMeta.getExitInfo().exitedAtMs ?? observedExitedAtMs;
        if (startupExitedAtMs === null) {
          event1000Error ??= new WindowsReleaseSmokeError(
            "Skipped post-shutdown Event 1000 query because desktop process exit was never observed.",
          );
        } else {
          try {
            crashes = await raceWithAbort(
              options.queryEvent1000
                ? options.queryEvent1000({
                    executable: isolated.executable,
                    startedAtMs: launchedMeta.startedAtMs,
                    exitedAtMs: startupExitedAtMs,
                  })
                : queryWindowsEvent1000Crashes({
                    executable: isolated.executable,
                    startedAtMs: launchedMeta.startedAtMs,
                    exitedAtMs: startupExitedAtMs,
                    powerShell: cleanupPowerShell,
                  }),
              abortController.signal,
            );
            event1000Queried = true;
          } catch (error) {
            event1000Error = error;
          }
        }
      }

      if (args.allowElevatedFirewall && isolated && launchedMeta !== undefined) {
        if (elevatedFirewallCleanupPending) {
          if (elevatedFirewallAmbiguous && observedElevatedFirewallRuleName === undefined) {
            // Sticky ambiguity without a specific rule name keeps outer teardown read-only.
          } else {
            try {
              cleanupOwnedRemoteAccessFirewallRules(
                isolated.executable,
                cleanupPowerShell,
                observedElevatedFirewallRuleName,
                () => {
                  elevatedFirewallAmbiguous = true;
                },
              );
              elevatedFirewallCleanupPending = false;
              observedElevatedFirewallRuleName = undefined;
            } catch (error) {
              teardownErrors.push(`firewallCleanup: ${formatErrorMessage(error)}`);
            }
          }
        }
        try {
          const canonicalExe = normalizeWindowsProgramPath(isolated.executable);
          const leftoverRules = queryBiBCodeRemoteAccessRules(cleanupPowerShell).filter(
            (rule) =>
              rule.program !== null && normalizeWindowsProgramPath(rule.program) === canonicalExe,
          );
          if (leftoverRules.length > 0) {
            const ruleNames = leftoverRules
              .map((rule) => rule.name.trim() || "<unnamed>")
              .join(", ");
            teardownErrors.push(
              `firewallLeftover: BiBCode Remote Access firewall rule(s) remained open for ${isolated.executable} after teardown (${ruleNames}).`,
            );
          }
        } catch (error) {
          teardownErrors.push(`firewallLeftoverCheck: ${formatErrorMessage(error)}`);
        }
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
    } finally {
      signalSource.off("SIGINT", onSigInt);
      signalSource.off("SIGTERM", onSigTerm);
    }
  }

  let finalReport: WindowsReleaseSmokeReport | undefined;
  if (launchedMeta !== undefined && isolated && shaResult) {
    const event1000QueryCompleted = event1000Queried;
    const event1000QueryErrorMessage =
      event1000Error !== undefined ? formatErrorMessage(event1000Error) : undefined;
    finalReport = {
      executable: isolated.executable,
      executableSha256: shaResult.sha256,
      sha256VerifiedAgainstExpected: shaResult.verifiedAgainstExpected,
      isolatedRunRoot: isolated.runRoot,
      cdpPort: launchedMeta.cdpPort,
      scenarios: scenarioRun.scenarios,
      cleanShutdown,
      event1000QueryCompleted,
      ...(event1000QueryErrorMessage !== undefined
        ? { event1000QueryError: event1000QueryErrorMessage }
        : {}),
      event1000CanonicalCrashCount: event1000QueryCompleted ? crashes.length : null,
      event1000Crashes: crashes,
      teardownErrors: [...teardownErrors],
      passed:
        primaryError === undefined &&
        scenarioUnexpectedError === undefined &&
        shutdownError === undefined &&
        event1000QueryCompleted &&
        event1000Error === undefined &&
        teardownErrors.length === 0 &&
        teardownInterruptSignal === undefined &&
        !scenarioRun.hasFailures &&
        cleanShutdown.passed &&
        crashes.length === 0,
    };

    const jsonOutTarget = isolated.jsonOut ?? args.jsonOut;
    if (jsonOutTarget) {
      try {
        writeTextFileAtomically(jsonOutTarget, `${JSON.stringify(finalReport, null, 2)}\n`);
      } catch (jsonOutError) {
        teardownErrors.push(`jsonOut: ${formatErrorMessage(jsonOutError)}`);
        finalReport = {
          ...finalReport,
          teardownErrors: [...teardownErrors],
          passed: false,
        };
      }
    }
  }

  if (teardownInterruptSignal !== undefined && !(primaryError instanceof SmokeInterruptedError)) {
    const interruptParts: string[] = [];
    if (primaryError !== undefined) {
      interruptParts.push(`primaryError=${formatErrorMessage(primaryError)}`);
    }
    if (crashes.length > 0) {
      interruptParts.push(
        `Event 1000 canonical crashes=${String(crashes.length)}: [${formatEvent1000CrashSummary(crashes)}]`,
      );
    }
    if (event1000Error !== undefined) {
      interruptParts.push(`event1000QueryError=${formatErrorMessage(event1000Error)}`);
    }
    if (teardownErrors.length > 0) {
      interruptParts.push(`teardown errors: ${teardownErrors.join("; ")}`);
    }
    const detail = interruptParts.length > 0 ? ` (${interruptParts.join("; ")})` : "";
    throw new SmokeInterruptedError(
      teardownInterruptSignal,
      `Windows release smoke interrupted during teardown by ${teardownInterruptSignal}.${detail}`,
      {
        ...(primaryError !== undefined ? { cause: primaryError } : {}),
        ...(finalReport !== undefined ? { report: finalReport } : {}),
      },
    );
  }

  if (primaryError !== undefined) {
    const extraParts: string[] = [];
    if (crashes.length > 0) {
      extraParts.push(
        `Event 1000 canonical crashes=${String(crashes.length)}: [${formatEvent1000CrashSummary(crashes)}]`,
      );
    }
    if (event1000Error !== undefined) {
      extraParts.push(`event1000QueryError=${formatErrorMessage(event1000Error)}`);
    }
    if (teardownErrors.length > 0) {
      extraParts.push(`teardown errors: ${teardownErrors.join("; ")}`);
    }
    if (primaryError instanceof SmokeInterruptedError) {
      if (extraParts.length > 0 || finalReport !== undefined) {
        const message =
          extraParts.length > 0
            ? `${formatErrorMessage(primaryError)} (${extraParts.join("; ")})`
            : formatErrorMessage(primaryError);
        throw new SmokeInterruptedError(primaryError.signal, message, {
          cause: primaryError,
          ...(finalReport !== undefined ? { report: finalReport } : {}),
        });
      }
      throw primaryError;
    }
    if (extraParts.length > 0 || finalReport !== undefined) {
      const message =
        extraParts.length > 0
          ? `${formatErrorMessage(primaryError)} (${extraParts.join("; ")})`
          : formatErrorMessage(primaryError);
      throw new WindowsReleaseSmokeError(message, {
        cause: primaryError,
        ...(finalReport !== undefined ? { report: finalReport } : {}),
      });
    }
    throw primaryError;
  }

  if (finalReport && !finalReport.passed) {
    const failedScenarios = scenarioRun.scenarios.filter((s) => s.status === "failed");
    const parts: string[] = [
      `Event 1000 canonical crashes=${String(finalReport.event1000CanonicalCrashCount)}`,
      `cleanShutdown=${String(finalReport.cleanShutdown.passed)}`,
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
    if (teardownErrors.length > 0) {
      parts.push(`teardownErrors=${teardownErrors.join("; ")}`);
    }
    throw new WindowsReleaseSmokeError(`Windows release smoke failed: ${parts.join(", ")}.`, {
      report: finalReport,
    });
  }

  if (teardownErrors.length > 0) {
    throw new WindowsReleaseSmokeError(
      `Windows release smoke teardown failed: ${teardownErrors.join("; ")}`,
      ...(finalReport !== undefined ? [{ report: finalReport }] : []),
    );
  }

  return finalReport!;
}

function findSmokeInterruptedError(error: unknown): SmokeInterruptedError | null {
  let cursor: unknown = error;
  const seen = new Set<unknown>();
  while (cursor && typeof cursor === "object" && !seen.has(cursor)) {
    if (cursor instanceof SmokeInterruptedError) return cursor;
    seen.add(cursor);
    cursor = (cursor as { cause?: unknown }).cause;
  }
  return null;
}

function findSmokeReportOnError(error: unknown): WindowsReleaseSmokeReport | undefined {
  let cursor: unknown = error;
  const seen = new Set<unknown>();
  while (cursor && typeof cursor === "object" && !seen.has(cursor)) {
    if (cursor instanceof WindowsReleaseSmokeError && cursor.report !== undefined) {
      return cursor.report;
    }
    seen.add(cursor);
    cursor = (cursor as { cause?: unknown }).cause;
  }
  return undefined;
}

export async function runWindowsReleaseSmokeCli(
  argv: ReadonlyArray<string> = process.argv.slice(2),
  deps: {
    readonly runSmoke?: typeof runWindowsReleaseSmoke;
    readonly stdout?: (line: string) => void;
    readonly stderr?: (line: string) => void;
  } = {},
): Promise<number> {
  const writeStdout = deps.stdout ?? ((line: string) => console.log(line));
  const writeStderr = deps.stderr ?? ((line: string) => console.error(line));
  try {
    const args = parseWindowsReleaseSmokeArgs(argv);
    const runSmoke = deps.runSmoke ?? runWindowsReleaseSmoke;
    const report = await runSmoke(args);
    writeStdout(JSON.stringify(report, null, 2));
    return report.passed ? 0 : 1;
  } catch (error) {
    const errorReport = findSmokeReportOnError(error);
    if (errorReport !== undefined) {
      writeStdout(JSON.stringify(errorReport, null, 2));
    }
    writeStderr(
      `[smoke-windows-release] ${error instanceof Error ? error.message : String(error)}`,
    );
    const interrupted = findSmokeInterruptedError(error);
    return interrupted ? (interrupted.signal === "SIGTERM" ? 143 : 130) : 1;
  }
}

export async function runWindowsReleaseSmokeMain(
  isMain: boolean,
  argv: ReadonlyArray<string> = process.argv.slice(2),
  deps: {
    readonly runSmoke?: typeof runWindowsReleaseSmoke;
    readonly stdout?: (line: string) => void;
    readonly stderr?: (line: string) => void;
  } = {},
): Promise<boolean> {
  if (!isMain) return false;
  process.exitCode = await runWindowsReleaseSmokeCli(argv, deps);
  return true;
}

void runWindowsReleaseSmokeMain(import.meta.main);
