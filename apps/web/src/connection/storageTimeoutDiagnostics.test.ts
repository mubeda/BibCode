// @vitest-environment happy-dom

import type { EnvironmentPresentation } from "@bibcode/client-runtime/connection";
import {
  BearerConnectionTarget,
  PrimaryConnectionTarget,
} from "@bibcode/client-runtime/connection";
import {
  type DiagnosticsReportStorageTimeoutInput,
  type DiagnosticsReportStorageTimeoutResult,
  EnvironmentId,
  type ServerConfig,
} from "@bibcode/contracts";
import { makeTestExecutionEnvironmentCapabilities } from "@bibcode/shared/testSupport";
import { Atom, AtomRegistry } from "effect/reactivity";
import { act, createElement, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createStorageTimeoutDiagnosticsStarter,
  resolveCapableStorageTimeoutTarget,
} from "./startStorageTimeoutDiagnostics";
import {
  createStorageTimeoutDiagnostics,
  estimateStorageValueBytes,
  STORAGE_TIMEOUT_DIAGNOSTICS_MAX_ENTRIES,
  STORAGE_TIMEOUT_DIAGNOSTICS_QUEUE_KEY,
  STORAGE_TIMEOUT_FLUSH_INTERVAL_MS,
  storageTimeoutDiagnostics,
} from "./storageTimeoutDiagnostics";

const PRIMARY_ENV_ID = EnvironmentId.make("primary-local");
const REMOTE_ENV_A = EnvironmentId.make("remote-a");
const REMOTE_ENV_B = EnvironmentId.make("remote-b");

function makeServerConfig(storageTimeoutDiagnosticsSupported: boolean): ServerConfig {
  return {
    environment: {
      environmentId: PRIMARY_ENV_ID,
      label: "Test Environment",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.19.0-test",
      storageInstanceId: "storage-1",
      bootId: "boot-1",
      remoteUpdateSupport: null,
      remoteProtocolVersion: 1,
      minCompatibleRemoteProtocol: 1,
      capabilities: makeTestExecutionEnvironmentCapabilities({
        storageTimeoutDiagnostics: storageTimeoutDiagnosticsSupported,
      }),
    },
  } as unknown as ServerConfig;
}

function makePresentation(
  environmentId: EnvironmentId,
  kind: "primary" | "remote",
  phase: "connected" | "connecting" | "reconnecting" | "available",
  staleServerConfig: ServerConfig | null = null,
): EnvironmentPresentation {
  const target =
    kind === "primary"
      ? new PrimaryConnectionTarget({
          environmentId,
          label: "Primary",
          httpBaseUrl: "http://127.0.0.1:3200",
          wsBaseUrl: "ws://127.0.0.1:3200",
        })
      : new BearerConnectionTarget({
          environmentId,
          label: "Remote",
          connectionId: `conn-${environmentId}`,
          serverEnvironmentId: null,
        });
  return {
    entry: {
      environmentId,
      label: target.label,
      target,
      origin: kind === "primary" ? "platform" : "saved",
    },
    connection: {
      phase,
      status: phase,
      stage: null,
      detail: null,
      retryAt: null,
      isConnected: phase === "connected",
      isConnecting: phase === "connecting",
      isReconnecting: phase === "reconnecting",
      isOnline: true,
    },
    serverConfig: staleServerConfig,
  } as unknown as EnvironmentPresentation;
}

function makeMemoryStorage() {
  const data = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key: string) => data.get(key) ?? null,
    key: (index: number) => Array.from(data.keys())[index] ?? null,
    removeItem: (key: string) => {
      data.delete(key);
    },
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
  };
  return { storage, data };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  window.localStorage.clear();
  storageTimeoutDiagnostics.resetForTest();
});

afterEach(() => {
  storageTimeoutDiagnostics.resetForTest();
  window.localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("storageTimeoutDiagnostics", () => {
  it("estimates UTF-8 bytes for writes and returns null for non-writes or circular values", () => {
    expect(estimateStorageValueBytes("read", "hello")).toBeNull();
    expect(estimateStorageValueBytes("open", "hello")).toBeNull();
    expect(estimateStorageValueBytes("delete", "hello")).toBeNull();
    expect(estimateStorageValueBytes("write", undefined)).toBeNull();
    expect(estimateStorageValueBytes("write", "hello")).toBe(5);
    expect(estimateStorageValueBytes("write", { a: 1 })).toBe(7);

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(estimateStorageValueBytes("write", circular)).toBeNull();
  });

  it("buffers pre-connect timeouts in localStorage (max 20 FIFO), drops malformed entries without wedging newer entries, and updates queued entries in place on late answer", async () => {
    const { storage } = makeMemoryStorage();
    // Pre-seed malformed entries alongside one valid entry.
    storage.setItem(
      STORAGE_TIMEOUT_DIAGNOSTICS_QUEUE_KEY,
      JSON.stringify([
        null,
        { report: { reportId: "not-hex", operation: "write", store: "thread" } },
        { report: { reportId: "0000000000000001", operation: "evil", store: "thread" } },
        {
          report: {
            reportId: "0000000000000002",
            operation: "open",
            store: "open",
            valueBytes: null,
            elapsedMs: 10_000,
            visibilityState: "visible",
            lateAnswer: "none",
            lateElapsedMs: null,
          },
        },
      ]),
    );

    const diagnostics = createStorageTimeoutDiagnostics({ storage });
    // Recording an open timeout and then receiving a late success before connect updates the queued entry in place.
    const handle = diagnostics.recordTimeout({
      operation: "open",
      store: "open",
      value: undefined,
      elapsedMs: 10_050,
      visibilityState: "visible",
    });
    expect(handle.reportId).toMatch(/^[0-9a-f]{16}$/);
    handle.recordLateAnswer("success", 13_050);

    const sent: DiagnosticsReportStorageTimeoutInput[] = [];
    diagnostics.setSender(async (_envId, input) => {
      sent.push(input);
      return { accepted: true, rateLimited: false };
    });
    diagnostics.setTargetEnvironmentId(PRIMARY_ENV_ID);

    // Flush the 2 valid entries (pre-seeded valid entry + updated open entry); malformed entries were dropped.
    await vi.advanceTimersByTimeAsync(STORAGE_TIMEOUT_FLUSH_INTERVAL_MS * 2);
    expect(sent).toHaveLength(2);
    expect(sent[0]!.reportId).toBe("0000000000000002");
    expect(sent[1]).toEqual({
      reportId: handle.reportId,
      operation: "open",
      store: "open",
      valueBytes: null,
      elapsedMs: 10_050,
      visibilityState: "visible",
      lateAnswer: "success",
      lateElapsedMs: 13_050,
    });

    // Overflow beyond 20 entries evicts oldest FIFO without growing past 20.
    diagnostics.setTargetEnvironmentId(null);
    const ids: string[] = [];
    for (let index = 0; index < STORAGE_TIMEOUT_DIAGNOSTICS_MAX_ENTRIES + 5; index += 1) {
      ids.push(
        diagnostics.recordTimeout({
          operation: "write",
          store: "thread",
          value: `payload-${index}`,
          elapsedMs: 10_000 + index,
          visibilityState: "visible",
        }).reportId,
      );
    }
    const rawQueue = JSON.parse(storage.getItem(STORAGE_TIMEOUT_DIAGNOSTICS_QUEUE_KEY) ?? "[]");
    expect(rawQueue).toHaveLength(STORAGE_TIMEOUT_DIAGNOSTICS_MAX_ENTRIES);
    expect(rawQueue[0].report.reportId).toBe(ids[5]);
    expect(rawQueue[rawQueue.length - 1].report.reportId).toBe(ids[ids.length - 1]);
  });

  it("handles missing or throwing localStorage silently without throwing", async () => {
    const throwingStorage = {
      length: 0,
      clear: () => {
        throw new DOMException("denied", "SecurityError");
      },
      getItem: () => {
        throw new DOMException("denied", "SecurityError");
      },
      key: () => null,
      removeItem: () => {
        throw new DOMException("denied", "SecurityError");
      },
      setItem: () => {
        throw new DOMException("quota", "QuotaExceededError");
      },
    } as Storage;

    const diagnostics = createStorageTimeoutDiagnostics({ storage: throwingStorage });
    const sent: DiagnosticsReportStorageTimeoutInput[] = [];
    diagnostics.setSender(async (_envId, input) => {
      sent.push(input);
      return { accepted: true, rateLimited: false };
    });
    diagnostics.setTargetEnvironmentId(PRIMARY_ENV_ID);

    const handle = diagnostics.recordTimeout({
      operation: "write",
      store: "shell",
      value: "abc",
      elapsedMs: 10_000,
      visibilityState: "unknown",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.reportId).toBe(handle.reportId);
  });

  it("keeps in-memory queue authoritative when localStorage getItem works but setItem throws QuotaExceededError", async () => {
    // Case 1: key already exists as "[]" while setItem throws QuotaExceededError.
    const emptyQuotaStorage = {
      length: 1,
      clear: () => undefined,
      getItem: (key: string) => (key === STORAGE_TIMEOUT_DIAGNOSTICS_QUEUE_KEY ? "[]" : null),
      key: () => STORAGE_TIMEOUT_DIAGNOSTICS_QUEUE_KEY,
      removeItem: () => {
        throw new DOMException("quota", "QuotaExceededError");
      },
      setItem: () => {
        throw new DOMException("quota", "QuotaExceededError");
      },
    } as Storage;

    const d1 = createStorageTimeoutDiagnostics({ storage: emptyQuotaStorage });
    const sent1: DiagnosticsReportStorageTimeoutInput[] = [];
    d1.setSender(async (_envId, input) => {
      sent1.push(input);
      return { accepted: true, rateLimited: false };
    });
    d1.setTargetEnvironmentId(PRIMARY_ENV_ID);
    const h1 = d1.recordTimeout({
      operation: "write",
      store: "thread",
      value: "payload",
      elapsedMs: 10_000,
      visibilityState: "visible",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent1).toHaveLength(1);
    expect(sent1[0]!.reportId).toBe(h1.reportId);

    // Case 2: key holds an existing persisted report while subsequent setItem/removeItem fail.
    // Report 1 must be sent ONCE (never resending in a loop) and report 2 must also be sent.
    const existingReport: DiagnosticsReportStorageTimeoutInput = {
      reportId: "1111222233334444",
      operation: "open",
      store: "open",
      valueBytes: null,
      elapsedMs: 10_000,
      visibilityState: "visible",
      lateAnswer: "none",
      lateElapsedMs: null,
    };
    const stalePayload = JSON.stringify([{ report: existingReport }]);
    const staleQuotaStorage = {
      length: 1,
      clear: () => undefined,
      getItem: (key: string) =>
        key === STORAGE_TIMEOUT_DIAGNOSTICS_QUEUE_KEY ? stalePayload : null,
      key: () => STORAGE_TIMEOUT_DIAGNOSTICS_QUEUE_KEY,
      removeItem: () => {
        throw new DOMException("quota", "QuotaExceededError");
      },
      setItem: () => {
        throw new DOMException("quota", "QuotaExceededError");
      },
    } as Storage;

    const d2 = createStorageTimeoutDiagnostics({ storage: staleQuotaStorage });
    const h2 = d2.recordTimeout({
      operation: "write",
      store: "shell",
      value: "second",
      elapsedMs: 10_050,
      visibilityState: "visible",
    });
    const sent2: string[] = [];
    d2.setSender(async (_envId, input) => {
      sent2.push(input.reportId);
      return { accepted: true, rateLimited: false };
    });
    d2.setTargetEnvironmentId(PRIMARY_ENV_ID);
    await vi.advanceTimersByTimeAsync(STORAGE_TIMEOUT_FLUSH_INTERVAL_MS * 5);
    expect(sent2).toEqual([existingReport.reportId, h2.reportId]);
  });

  it("retains entries on rateLimited or transient disconnect, drops permanent auth/decode errors with console warning, and dequeues only after accepted: true", async () => {
    const { storage } = makeMemoryStorage();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const diagnostics = createStorageTimeoutDiagnostics({ storage });

    const r1 = diagnostics.recordTimeout({
      operation: "write",
      store: "thread",
      value: "first",
      elapsedMs: 10_001,
      visibilityState: "visible",
    });
    const r2 = diagnostics.recordTimeout({
      operation: "write",
      store: "shell",
      value: "second",
      elapsedMs: 10_002,
      visibilityState: "visible",
    });

    let mode: "rate-limited" | "disconnect" | "auth-error" | "decode-error" | "accept" =
      "rate-limited";
    const attempts: string[] = [];
    diagnostics.setSender(async (_envId, input): Promise<DiagnosticsReportStorageTimeoutResult> => {
      attempts.push(input.reportId);
      if (mode === "rate-limited") {
        return { accepted: false, rateLimited: true };
      }
      if (mode === "disconnect") {
        throw new Error("socket closed");
      }
      if (mode === "auth-error") {
        const err = new Error("EnvironmentAuthorizationError: missing scope");
        err.name = "EnvironmentAuthorizationError";
        throw err;
      }
      if (mode === "decode-error") {
        const err = new Error("RpcRequestInvalid: bad payload");
        err.name = "RpcRequestInvalid";
        throw err;
      }
      return { accepted: true, rateLimited: false };
    });

    // (1) rateLimited: true retains r1 in localStorage.
    diagnostics.setTargetEnvironmentId(PRIMARY_ENV_ID);
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toEqual([r1.reportId]);
    let persisted = JSON.parse(storage.getItem(STORAGE_TIMEOUT_DIAGNOSTICS_QUEUE_KEY) ?? "[]");
    expect(persisted).toHaveLength(2);
    expect(persisted[0].report.reportId).toBe(r1.reportId);

    // (2) Transient disconnect retains r1 in localStorage.
    mode = "disconnect";
    diagnostics.setTargetEnvironmentId(null);
    diagnostics.setTargetEnvironmentId(PRIMARY_ENV_ID);
    await vi.advanceTimersByTimeAsync(STORAGE_TIMEOUT_FLUSH_INTERVAL_MS);
    persisted = JSON.parse(storage.getItem(STORAGE_TIMEOUT_DIAGNOSTICS_QUEUE_KEY) ?? "[]");
    expect(persisted).toHaveLength(2);
    expect(persisted[0].report.reportId).toBe(r1.reportId);

    // (3) Permanent EnvironmentAuthorizationError drops r1 with a warning so r2 is NOT wedged.
    mode = "auth-error";
    diagnostics.setTargetEnvironmentId(null);
    diagnostics.setTargetEnvironmentId(PRIMARY_ENV_ID);
    await vi.advanceTimersByTimeAsync(STORAGE_TIMEOUT_FLUSH_INTERVAL_MS);
    expect(warnSpy).toHaveBeenCalled();
    persisted = JSON.parse(storage.getItem(STORAGE_TIMEOUT_DIAGNOSTICS_QUEUE_KEY) ?? "[]");
    expect(persisted).toHaveLength(1);
    expect(persisted[0].report.reportId).toBe(r2.reportId);

    // (4) accepted: true dequeues r2 cleanly.
    mode = "accept";
    await vi.advanceTimersByTimeAsync(STORAGE_TIMEOUT_FLUSH_INTERVAL_MS);
    persisted = JSON.parse(storage.getItem(STORAGE_TIMEOUT_DIAGNOSTICS_QUEUE_KEY) ?? "[]");
    expect(persisted).toHaveLength(0);

    // (5) Permanent decode failure also drops its entry with a console warning.
    mode = "decode-error";
    diagnostics.recordTimeout({
      operation: "read",
      store: "catalog",
      value: undefined,
      elapsedMs: 10_003,
      visibilityState: "visible",
    });
    await vi.advanceTimersByTimeAsync(STORAGE_TIMEOUT_FLUSH_INTERVAL_MS);
    persisted = JSON.parse(storage.getItem(STORAGE_TIMEOUT_DIAGNOSTICS_QUEUE_KEY) ?? "[]");
    expect(persisted).toHaveLength(0);
  });

  it("coordinates two tabs via claim leases and paces flushes strictly under 20 reports per minute", async () => {
    const { storage } = makeMemoryStorage();
    const tabA = createStorageTimeoutDiagnostics({ storage, tabId: "tab-a" });
    const tabB = createStorageTimeoutDiagnostics({ storage, tabId: "tab-b" });

    for (let i = 0; i < 6; i += 1) {
      tabA.recordTimeout({
        operation: "write",
        store: "thread",
        value: `v-${i}`,
        elapsedMs: 10_000 + i,
        visibilityState: "visible",
      });
    }

    const sentByA: string[] = [];
    const sentByB: string[] = [];
    let releaseFirstA!: () => void;
    const firstAStarted = new Promise<void>((resolve) => {
      tabA.setSender(async (_envId, input) => {
        sentByA.push(input.reportId);
        if (sentByA.length === 1) {
          resolve();
          await new Promise<void>((done) => {
            releaseFirstA = done;
          });
        }
        return { accepted: true, rateLimited: false };
      });
    });
    tabB.setSender(async (_envId, input) => {
      sentByB.push(input.reportId);
      return { accepted: true, rateLimited: false };
    });

    // Tab A claims and begins sending entry 0; while Tab A holds the claim, Tab B skips entry 0 and sends entry 1.
    tabA.setTargetEnvironmentId(PRIMARY_ENV_ID);
    await vi.advanceTimersByTimeAsync(0);
    await firstAStarted;
    tabB.setTargetEnvironmentId(PRIMARY_ENV_ID);
    await vi.advanceTimersByTimeAsync(0);

    expect(sentByA).toHaveLength(1);
    expect(sentByB).toHaveLength(1);
    expect(sentByB[0]).not.toBe(sentByA[0]);

    releaseFirstA();
    await vi.advanceTimersByTimeAsync(0);

    // Pacing check: draining 20 entries on one tab takes >= 60 s (strictly < 20 sends in any 60 s window).
    tabA.setTargetEnvironmentId(null);
    tabB.setTargetEnvironmentId(null);
    const { storage: paceStorage } = makeMemoryStorage();
    const pacedTab = createStorageTimeoutDiagnostics({ storage: paceStorage, tabId: "tab-pace" });
    for (let i = 0; i < 20; i += 1) {
      pacedTab.recordTimeout({
        operation: "write",
        store: "shell",
        value: `p-${i}`,
        elapsedMs: 10_000 + i,
        visibilityState: "visible",
      });
    }
    const timestamps: number[] = [];
    pacedTab.setSender(async () => {
      timestamps.push(Date.now());
      return { accepted: true, rateLimited: false };
    });
    pacedTab.setTargetEnvironmentId(PRIMARY_ENV_ID);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(timestamps.length).toBeLessThan(20);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(timestamps).toHaveLength(20);
  });

  it("sends zero RPCs after reconnecting from a capable server to an older server, and flushes to active remote environment when no primary target exists", async () => {
    const capableConfig = makeServerConfig(true);
    const olderConfig = makeServerConfig(false);

    // Primary target present: capable -> older downgrade must resolve to null even if presentation.serverConfig is stale!
    const presentationsPrimary = new Map<EnvironmentId, EnvironmentPresentation>([
      [PRIMARY_ENV_ID, makePresentation(PRIMARY_ENV_ID, "primary", "connected", capableConfig)],
      [REMOTE_ENV_A, makePresentation(REMOTE_ENV_A, "remote", "connected", capableConfig)],
    ]);
    expect(
      resolveCapableStorageTimeoutTarget(presentationsPrimary, REMOTE_ENV_A, (id) =>
        id === PRIMARY_ENV_ID ? olderConfig : capableConfig,
      ),
    ).toBeNull();

    // Hosted static / remote-only (no PrimaryConnectionTarget): flushes to active connected remote env when capable.
    const presentationsRemoteOnly = new Map<EnvironmentId, EnvironmentPresentation>([
      [REMOTE_ENV_A, makePresentation(REMOTE_ENV_A, "remote", "connected", capableConfig)],
      [REMOTE_ENV_B, makePresentation(REMOTE_ENV_B, "remote", "connected", olderConfig)],
    ]);
    expect(
      resolveCapableStorageTimeoutTarget(presentationsRemoteOnly, REMOTE_ENV_A, (id) =>
        id === REMOTE_ENV_A ? capableConfig : olderConfig,
      ),
    ).toBe(REMOTE_ENV_A);
    expect(
      resolveCapableStorageTimeoutTarget(presentationsRemoteOnly, REMOTE_ENV_B, (id) =>
        id === REMOTE_ENV_A ? capableConfig : olderConfig,
      ),
    ).toBeNull();
    expect(
      resolveCapableStorageTimeoutTarget(presentationsRemoteOnly, null, () => capableConfig),
    ).toBeNull();

    // End-to-end starter downgrade check: capable -> disconnect -> reconnect to older server sends ZERO RPCs.
    const { storage } = makeMemoryStorage();
    const diagnostics = createStorageTimeoutDiagnostics({ storage });
    const registry = AtomRegistry.make();
    const presentationsAtom = Atom.make<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>(
      new Map([
        [PRIMARY_ENV_ID, makePresentation(PRIMARY_ENV_ID, "primary", "connected", capableConfig)],
      ]),
    );
    const activeEnvAtom = Atom.make<EnvironmentId | null>(PRIMARY_ENV_ID);
    const primaryInitialConfigAtom = Atom.make<ServerConfig | null>(capableConfig);
    const sent: Array<{ envId: EnvironmentId; input: DiagnosticsReportStorageTimeoutInput }> = [];

    const startStarter = createStorageTimeoutDiagnosticsStarter({
      diagnostics,
      presentationsAtom,
      activeEnvironmentIdAtom: activeEnvAtom,
      initialConfigValueAtom: () => primaryInitialConfigAtom,
      sendReport: async (_reg, { environmentId, input }) => {
        sent.push({ envId: environmentId, input });
        return { accepted: true, rateLimited: false };
      },
    });
    const stop = startStarter(registry);

    // Reconnect to an older server BEFORE enqueueing a report (presentation.serverConfig still stale capableConfig!).
    registry.set(primaryInitialConfigAtom, olderConfig);
    diagnostics.recordTimeout({
      operation: "open",
      store: "open",
      value: undefined,
      elapsedMs: 10_000,
      visibilityState: "visible",
    });
    await vi.advanceTimersByTimeAsync(STORAGE_TIMEOUT_FLUSH_INTERVAL_MS * 2);
    expect(sent).toHaveLength(0);

    // Switching to hosted remote-only mode with capable active remote environment flushes the buffered report.
    const remoteConfigAtom = Atom.make<ServerConfig | null>(capableConfig);
    stop();
    const startHosted = createStorageTimeoutDiagnosticsStarter({
      diagnostics,
      presentationsAtom: Atom.make(presentationsRemoteOnly),
      activeEnvironmentIdAtom: Atom.make<EnvironmentId | null>(REMOTE_ENV_A),
      initialConfigValueAtom: (id) =>
        id === REMOTE_ENV_A ? remoteConfigAtom : Atom.make<ServerConfig | null>(olderConfig),
      sendReport: async (_reg, { environmentId, input }) => {
        sent.push({ envId: environmentId, input });
        return { accepted: true, rateLimited: false };
      },
    });
    const stopHosted = startHosted(registry);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.envId).toBe(REMOTE_ENV_A);
    stopHosted();
    registry.dispose();
  });

  it("mounted root starter flushes a pre-populated localStorage report once a verified capable session connects", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const prePopulated: DiagnosticsReportStorageTimeoutInput = {
      reportId: "abcdef0123456789",
      operation: "open",
      store: "open",
      valueBytes: null,
      elapsedMs: 10_010,
      visibilityState: "visible",
      lateAnswer: "success",
      lateElapsedMs: 13_010,
    };
    window.localStorage.setItem(
      STORAGE_TIMEOUT_DIAGNOSTICS_QUEUE_KEY,
      JSON.stringify([{ report: prePopulated }]),
    );

    const registry = AtomRegistry.make();
    const presentationsAtom = Atom.make<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>(
      new Map([[PRIMARY_ENV_ID, makePresentation(PRIMARY_ENV_ID, "primary", "connecting")]]),
    );
    const activeEnvAtom = Atom.make<EnvironmentId | null>(PRIMARY_ENV_ID);
    const initialConfigAtom = Atom.make<ServerConfig | null>(null);
    const sent: Array<{ envId: EnvironmentId; input: DiagnosticsReportStorageTimeoutInput }> = [];

    const startStarter = createStorageTimeoutDiagnosticsStarter({
      diagnostics: storageTimeoutDiagnostics,
      presentationsAtom,
      activeEnvironmentIdAtom: activeEnvAtom,
      initialConfigValueAtom: () => initialConfigAtom,
      sendReport: async (_reg, { environmentId, input }) => {
        sent.push({ envId: environmentId, input });
        return { accepted: true, rateLimited: false };
      },
    });

    function RootHost() {
      useEffect(() => startStarter(registry), []);
      return null;
    }

    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => {
      root.render(createElement(RootHost));
    });
    // Still connecting -> nothing sent yet.
    expect(sent).toHaveLength(0);

    // Verified capable session connects -> automatically flushes pre-populated localStorage report.
    await act(async () => {
      registry.set(
        presentationsAtom,
        new Map([[PRIMARY_ENV_ID, makePresentation(PRIMARY_ENV_ID, "primary", "connected")]]),
      );
      registry.set(initialConfigAtom, makeServerConfig(true));
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(sent).toEqual([{ envId: PRIMARY_ENV_ID, input: prePopulated }]);
    expect(
      JSON.parse(window.localStorage.getItem(STORAGE_TIMEOUT_DIAGNOSTICS_QUEUE_KEY) ?? "[]"),
    ).toHaveLength(0);

    await act(async () => root.unmount());
    registry.dispose();
  });
});
