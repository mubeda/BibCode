import type {
  DiagnosticsReportStorageTimeoutInput,
  DiagnosticsReportStorageTimeoutResult,
} from "@bibcode/contracts";

export const STORAGE_TIMEOUT_DIAGNOSTICS_QUEUE_KEY = "bibcode:storage-timeout-diagnostics:v1";
export const STORAGE_TIMEOUT_DIAGNOSTICS_MAX_ENTRIES = 20;
export const STORAGE_TIMEOUT_LATE_WINDOW_MS = 60_000;
export const STORAGE_TIMEOUT_CLAIM_LEASE_MS = 15_000;
export const STORAGE_TIMEOUT_FLUSH_INTERVAL_MS = 3_500;
export const STORAGE_TIMEOUT_RATE_LIMIT_BACKOFF_MS = 10_000;

const MAX_VALUE_BYTES = 256_000_000;
const MAX_ELAPSED_MS = 3_600_000;
const REPORT_ID_RE = /^[0-9a-f]{16}$/;

const VALID_OPERATIONS = new Set(["open", "read", "write", "delete"]);
const VALID_STORES = new Set(["open", "catalog", "shell", "thread"]);
const VALID_VISIBILITY_STATES = new Set(["visible", "hidden", "unknown"]);
const VALID_LATE_ANSWERS = new Set(["none", "success", "complete", "error", "abort"]);

export type StorageTimeoutLateAnswer = "success" | "complete" | "error" | "abort";

export interface StorageTimeoutRecordInput {
  readonly operation: DiagnosticsReportStorageTimeoutInput["operation"];
  readonly store: DiagnosticsReportStorageTimeoutInput["store"];
  readonly value: unknown;
  readonly elapsedMs: number;
  readonly visibilityState: DiagnosticsReportStorageTimeoutInput["visibilityState"];
}

export interface StorageTimeoutReportHandle {
  readonly reportId: string;
  readonly recordLateAnswer: (lateAnswer: StorageTimeoutLateAnswer, lateElapsedMs: number) => void;
}

export type StorageTimeoutSender = (
  environmentId: string,
  input: DiagnosticsReportStorageTimeoutInput,
) => Promise<DiagnosticsReportStorageTimeoutResult>;

interface QueuedStorageTimeoutEntry {
  readonly report: DiagnosticsReportStorageTimeoutInput;
  readonly claimedBy?: string;
  readonly claimedUntilMs?: number;
}

export interface StorageTimeoutDiagnostics {
  readonly recordTimeout: (input: StorageTimeoutRecordInput) => StorageTimeoutReportHandle;
  readonly setSender: (sender: StorageTimeoutSender | null) => void;
  readonly setTargetEnvironmentId: (environmentId: string | null) => void;
  readonly resetForTest: () => void;
}

export interface StorageTimeoutDiagnosticsOptions {
  readonly storage?: Storage | null;
  readonly tabId?: string;
}

function nowMs(): number {
  return Date.now();
}

function clampNonNegativeInt(value: number, max: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(max, Math.max(0, Math.round(value)));
}

function generateHex16(): string {
  const bytes = new Uint8Array(8);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

function utf8ByteLength(text: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text).byteLength;
  }
  return text.length * 2;
}

/**
 * Estimates the serialized UTF-8 byte size for write operations without ever
 * retaining payload contents or throwing on circular / non-serializable values.
 */
export function estimateStorageValueBytes(
  operation: DiagnosticsReportStorageTimeoutInput["operation"],
  value: unknown,
): number | null {
  if (operation !== "write") return null;
  if (value === undefined || value === null) return null;
  if (typeof value === "string") {
    return clampNonNegativeInt(utf8ByteLength(value), MAX_VALUE_BYTES);
  }
  try {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) return null;
    return clampNonNegativeInt(utf8ByteLength(encoded), MAX_VALUE_BYTES);
  } catch {
    return null;
  }
}

function isBoundedInt(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max;
}

function validateReport(candidate: unknown): DiagnosticsReportStorageTimeoutInput | null {
  if (typeof candidate !== "object" || candidate === null) return null;
  const record = candidate as Record<string, unknown>;
  const {
    reportId,
    operation,
    store,
    valueBytes,
    elapsedMs,
    visibilityState,
    lateAnswer,
    lateElapsedMs,
  } = record;
  if (typeof reportId !== "string" || !REPORT_ID_RE.test(reportId)) return null;
  if (typeof operation !== "string" || !VALID_OPERATIONS.has(operation)) return null;
  if (typeof store !== "string" || !VALID_STORES.has(store)) return null;
  if (valueBytes !== null && !isBoundedInt(valueBytes, MAX_VALUE_BYTES)) return null;
  if (!isBoundedInt(elapsedMs, MAX_ELAPSED_MS)) return null;
  if (typeof visibilityState !== "string" || !VALID_VISIBILITY_STATES.has(visibilityState)) {
    return null;
  }
  if (typeof lateAnswer !== "string" || !VALID_LATE_ANSWERS.has(lateAnswer)) return null;
  if (lateElapsedMs !== null && !isBoundedInt(lateElapsedMs, MAX_ELAPSED_MS)) return null;
  return {
    reportId,
    operation: operation as DiagnosticsReportStorageTimeoutInput["operation"],
    store: store as DiagnosticsReportStorageTimeoutInput["store"],
    valueBytes,
    elapsedMs,
    visibilityState: visibilityState as DiagnosticsReportStorageTimeoutInput["visibilityState"],
    lateAnswer: lateAnswer as DiagnosticsReportStorageTimeoutInput["lateAnswer"],
    lateElapsedMs,
  };
}

function validateQueuedEntry(candidate: unknown): QueuedStorageTimeoutEntry | null {
  if (typeof candidate !== "object" || candidate === null) return null;
  const record = candidate as Record<string, unknown>;
  const report = validateReport("report" in record ? record.report : record);
  if (report === null) return null;
  const claimedBy =
    typeof record.claimedBy === "string" && record.claimedBy.length > 0
      ? record.claimedBy
      : undefined;
  const claimedUntilMs =
    typeof record.claimedUntilMs === "number" && Number.isFinite(record.claimedUntilMs)
      ? record.claimedUntilMs
      : undefined;
  return claimedBy !== undefined && claimedUntilMs !== undefined
    ? { report, claimedBy, claimedUntilMs }
    : { report };
}

function reportsEqual(
  left: DiagnosticsReportStorageTimeoutInput,
  right: DiagnosticsReportStorageTimeoutInput,
): boolean {
  return (
    left.reportId === right.reportId &&
    left.operation === right.operation &&
    left.store === right.store &&
    left.valueBytes === right.valueBytes &&
    left.elapsedMs === right.elapsedMs &&
    left.visibilityState === right.visibilityState &&
    left.lateAnswer === right.lateAnswer &&
    left.lateElapsedMs === right.lateElapsedMs
  );
}

function permanentRejectionReason(error: unknown): string | null {
  const name =
    typeof error === "object" && error !== null && "name" in error && typeof error.name === "string"
      ? error.name
      : "";
  const tag =
    typeof error === "object" && error !== null && "_tag" in error && typeof error._tag === "string"
      ? error._tag
      : "";
  const message =
    error instanceof Error ? error.message : typeof error === "string" ? error : String(error);
  const combined = `${tag} ${name} ${message}`;
  if (combined.includes("EnvironmentAuthorizationError")) {
    return "authorization_error";
  }
  if (
    combined.includes("RpcRequestInvalid") ||
    combined.includes("ParseError") ||
    combined.includes("SchemaError")
  ) {
    return "validation_or_decode_error";
  }
  return null;
}

function resolveDefaultStorage(): Storage | null {
  try {
    if (
      typeof localStorage === "undefined" ||
      typeof localStorage.getItem !== "function" ||
      typeof localStorage.setItem !== "function"
    ) {
      return null;
    }
    return localStorage;
  } catch {
    return null;
  }
}

export function createStorageTimeoutDiagnostics(
  options: StorageTimeoutDiagnosticsOptions = {},
): StorageTimeoutDiagnostics {
  const hasExplicitStorage = "storage" in options;
  const tabId = options.tabId ?? generateHex16();
  let memoryQueue: QueuedStorageTimeoutEntry[] = [];
  let memoryFallbackActive = false;
  let sender: StorageTimeoutSender | null = null;
  let targetEnvironmentId: string | null = null;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let inFlight = false;
  let lastSendAtMs = -Infinity;

  const activeStorage = (): Storage | null =>
    hasExplicitStorage ? (options.storage ?? null) : resolveDefaultStorage();

  const readQueue = (): {
    readonly entries: QueuedStorageTimeoutEntry[];
    readonly persisted: boolean;
  } => {
    if (memoryFallbackActive) {
      return { entries: [...memoryQueue], persisted: false };
    }
    const storage = activeStorage();
    if (storage === null) {
      return { entries: [...memoryQueue], persisted: false };
    }
    try {
      const raw = storage.getItem(STORAGE_TIMEOUT_DIAGNOSTICS_QUEUE_KEY);
      if (raw === null || raw === "") {
        return { entries: [...memoryQueue], persisted: true };
      }
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        return { entries: [], persisted: true };
      }
      const valid: QueuedStorageTimeoutEntry[] = [];
      for (const item of parsed) {
        const entry = validateQueuedEntry(item);
        if (entry !== null) {
          valid.push(entry);
        }
      }
      const trimmed = valid.slice(-STORAGE_TIMEOUT_DIAGNOSTICS_MAX_ENTRIES);
      return { entries: trimmed, persisted: true };
    } catch {
      return { entries: [...memoryQueue], persisted: false };
    }
  };

  const writeQueue = (entries: ReadonlyArray<QueuedStorageTimeoutEntry>): boolean => {
    const trimmed = entries.slice(-STORAGE_TIMEOUT_DIAGNOSTICS_MAX_ENTRIES);
    const storage = activeStorage();
    if (storage !== null) {
      try {
        storage.setItem(STORAGE_TIMEOUT_DIAGNOSTICS_QUEUE_KEY, JSON.stringify(trimmed));
        memoryQueue = [];
        memoryFallbackActive = false;
        return true;
      } catch {
        if (trimmed.length === 0) {
          try {
            storage.removeItem(STORAGE_TIMEOUT_DIAGNOSTICS_QUEUE_KEY);
            memoryQueue = [];
            memoryFallbackActive = false;
            return true;
          } catch {
            // Fall through to authoritative in-memory fallback.
          }
        }
        // QuotaExceededError or disabled storage: make in-memory queue authoritative
        // until a later write succeeds so stale localStorage entries are never re-read.
        memoryQueue = [...trimmed];
        memoryFallbackActive = true;
        return false;
      }
    }
    memoryQueue = [...trimmed];
    return false;
  };

  const clearFlushTimer = () => {
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
  };

  const scheduleFlush = (delayMs?: number) => {
    if (sender === null || targetEnvironmentId === null || inFlight) {
      return;
    }
    const { entries } = readQueue();
    if (entries.length === 0) {
      clearFlushTimer();
      return;
    }
    const elapsedSinceLastSend = nowMs() - lastSendAtMs;
    const pacingDelay =
      lastSendAtMs === -Infinity
        ? 0
        : Math.max(0, STORAGE_TIMEOUT_FLUSH_INTERVAL_MS - elapsedSinceLastSend);
    const effectiveDelay = delayMs !== undefined ? Math.max(delayMs, pacingDelay) : pacingDelay;

    clearFlushTimer();
    flushTimer = setTimeout(() => {
      flushTimer = undefined;
      void flushNext();
    }, effectiveDelay);
  };

  const claimNextEntry = (): QueuedStorageTimeoutEntry | null => {
    const { entries, persisted } = readQueue();
    const now = nowMs();
    const index = entries.findIndex(
      (entry) =>
        entry.claimedBy === undefined ||
        entry.claimedUntilMs === undefined ||
        entry.claimedUntilMs <= now ||
        entry.claimedBy === tabId,
    );
    if (index === -1) return null;

    const chosen = entries[index]!;
    const claimed: QueuedStorageTimeoutEntry = {
      report: chosen.report,
      claimedBy: tabId,
      claimedUntilMs: now + STORAGE_TIMEOUT_CLAIM_LEASE_MS,
    };
    const next = [...entries];
    next[index] = claimed;
    const savedToStorage = writeQueue(next);
    if (persisted && savedToStorage) {
      const confirmed = readQueue().entries.find(
        (entry) => reportsEqual(entry.report, claimed.report) && entry.claimedBy === tabId,
      );
      if (confirmed === undefined) {
        return null;
      }
    }
    return claimed;
  };

  const removeMatchingEntry = (report: DiagnosticsReportStorageTimeoutInput) => {
    const { entries } = readQueue();
    const index = entries.findIndex((entry) => reportsEqual(entry.report, report));
    if (index === -1) return;
    const next = [...entries];
    next.splice(index, 1);
    writeQueue(next);
  };

  const releaseClaim = (report: DiagnosticsReportStorageTimeoutInput) => {
    const { entries } = readQueue();
    const index = entries.findIndex(
      (entry) => reportsEqual(entry.report, report) && entry.claimedBy === tabId,
    );
    if (index === -1) return;
    const next = [...entries];
    next[index] = { report: entries[index]!.report };
    writeQueue(next);
  };

  const flushNext = async (): Promise<void> => {
    if (inFlight || sender === null || targetEnvironmentId === null) {
      return;
    }
    const claimed = claimNextEntry();
    if (claimed === null) {
      // Another tab may hold a claim; check again after lease expires if entries remain.
      const { entries } = readQueue();
      if (entries.length > 0) {
        scheduleFlush(STORAGE_TIMEOUT_CLAIM_LEASE_MS);
      }
      return;
    }

    const activeSender = sender;
    const activeTarget = targetEnvironmentId;
    inFlight = true;
    try {
      const result = await activeSender(activeTarget, claimed.report);
      lastSendAtMs = nowMs();
      if (result.accepted) {
        removeMatchingEntry(claimed.report);
        inFlight = false;
        scheduleFlush();
        return;
      }
      // Server returned { accepted: false, rateLimited: true } (or unaccepted): retain & backoff.
      releaseClaim(claimed.report);
      inFlight = false;
      scheduleFlush(STORAGE_TIMEOUT_RATE_LIMIT_BACKOFF_MS);
    } catch (error) {
      lastSendAtMs = nowMs();
      const permanentReason = permanentRejectionReason(error);
      if (permanentReason !== null) {
        removeMatchingEntry(claimed.report);
        console.warn("Dropping rejected storage timeout diagnostic report.", {
          reportId: claimed.report.reportId,
          reason: permanentReason,
        });
        inFlight = false;
        scheduleFlush();
        return;
      }
      // Transient disconnect or transport failure: release claim and retain for retry.
      releaseClaim(claimed.report);
      inFlight = false;
      if (targetEnvironmentId !== null && sender !== null) {
        scheduleFlush(STORAGE_TIMEOUT_RATE_LIMIT_BACKOFF_MS);
      }
    }
  };

  const recordTimeout = (input: StorageTimeoutRecordInput): StorageTimeoutReportHandle => {
    const reportId = generateHex16();
    const baseReport: DiagnosticsReportStorageTimeoutInput = {
      reportId,
      operation: input.operation,
      store: input.store,
      valueBytes: estimateStorageValueBytes(input.operation, input.value),
      elapsedMs: clampNonNegativeInt(input.elapsedMs, MAX_ELAPSED_MS),
      visibilityState: input.visibilityState,
      lateAnswer: "none",
      lateElapsedMs: null,
    };
    const { entries } = readQueue();
    writeQueue([...entries, { report: baseReport }]);
    scheduleFlush();

    let lateRecorded = false;
    return {
      reportId,
      recordLateAnswer: (lateAnswer, lateElapsedMs) => {
        if (lateRecorded) return;
        lateRecorded = true;
        const clampedLateMs = clampNonNegativeInt(lateElapsedMs, MAX_ELAPSED_MS);
        const updatedReport: DiagnosticsReportStorageTimeoutInput = {
          ...baseReport,
          lateAnswer,
          lateElapsedMs: clampedLateMs,
        };
        const { entries: current } = readQueue();
        const queuedIndex = current.findIndex(
          (entry) =>
            entry.report.reportId === reportId &&
            entry.report.lateAnswer === "none" &&
            (entry.claimedBy === undefined ||
              entry.claimedUntilMs === undefined ||
              entry.claimedUntilMs <= nowMs()),
        );
        if (queuedIndex !== -1) {
          const next = [...current];
          next[queuedIndex] = { report: updatedReport };
          writeQueue(next);
        } else {
          writeQueue([...current, { report: updatedReport }]);
        }
        scheduleFlush();
      },
    };
  };

  return {
    recordTimeout,
    setSender: (nextSender) => {
      sender = nextSender;
      if (sender === null) {
        clearFlushTimer();
      } else {
        scheduleFlush();
      }
    },
    setTargetEnvironmentId: (nextTarget) => {
      targetEnvironmentId = nextTarget;
      if (targetEnvironmentId === null) {
        clearFlushTimer();
      } else {
        scheduleFlush();
      }
    },
    resetForTest: () => {
      clearFlushTimer();
      inFlight = false;
      sender = null;
      targetEnvironmentId = null;
      memoryQueue = [];
      memoryFallbackActive = false;
      lastSendAtMs = -Infinity;
    },
  };
}

/**
 * Dependency-free renderer singleton used by `connection/storage.ts` so storage
 * timeouts can be recorded before the connection runtime connects, without any
 * circular imports into `state/*`.
 */
export const storageTimeoutDiagnostics: StorageTimeoutDiagnostics =
  createStorageTimeoutDiagnostics();
