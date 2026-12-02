import type {
  EnvironmentId,
  ExecutionEnvironmentCapabilities,
  ProviderUsageAccess,
  ProviderUsageAccessSettings,
  ServerProviderUsageResult,
  ServerProviderUsageSnapshot,
  ServerSettings,
} from "@bibcode/contracts";
import * as DateTime from "effect/DateTime";
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";

export type UsageConsentProvider = "claude" | "codex";

export const DEFAULT_FALLBACK_USAGE_ACCESS: ProviderUsageAccessSettings = {
  claude: "ask",
  codex: "ask",
};

const STORAGE_KEY_PREFIX = "bibcode:usage-access-fallback:v1:";

interface RevokedUsageWatermark {
  readonly readAtMs: number;
  readonly updatedAtMs: number | null;
}

const listenersByEnvironment = new Map<EnvironmentId, Set<() => void>>();
const snapshotCache = new Map<EnvironmentId, ProviderUsageAccessSettings>();
const memoryFallback = new Map<EnvironmentId, ProviderUsageAccessSettings>();
const pendingForcedRefreshKeys = new Set<string>();
const revokedUsageWatermarks = new Map<string, RevokedUsageWatermark>();
const latestSeenUsageByEnvironment = new Map<EnvironmentId, ServerProviderUsageResult>();
const watermarkListenersByEnvironment = new Map<EnvironmentId, Set<() => void>>();
const watermarkVersionByEnvironment = new Map<EnvironmentId, number>();
let storageListenerAttached = false;

function providerConsentKey(environmentId: EnvironmentId, provider: UsageConsentProvider): string {
  return `${environmentId}:${provider}`;
}

function notifyWatermarkListeners(environmentId: EnvironmentId): void {
  watermarkVersionByEnvironment.set(
    environmentId,
    (watermarkVersionByEnvironment.get(environmentId) ?? 0) + 1,
  );
  const listeners = watermarkListenersByEnvironment.get(environmentId);
  if (!listeners) return;
  for (const listener of listeners) {
    listener();
  }
}

export function markUsageSnapshotRevoked(
  environmentId: EnvironmentId,
  provider: UsageConsentProvider,
  readAt: DateTime.Utc,
  updatedAt?: DateTime.Utc | null,
): void {
  const key = providerConsentKey(environmentId, provider);
  const readAtMs = DateTime.toEpochMillis(readAt);
  const updatedAtMs =
    updatedAt === undefined || updatedAt === null ? null : DateTime.toEpochMillis(updatedAt);
  const existing = revokedUsageWatermarks.get(key);
  if (
    existing !== undefined &&
    existing.readAtMs === readAtMs &&
    existing.updatedAtMs === updatedAtMs
  ) {
    return;
  }
  revokedUsageWatermarks.set(key, { readAtMs, updatedAtMs });
  notifyWatermarkListeners(environmentId);
}

export function isRevokedUsageSnapshot(
  environmentId: EnvironmentId,
  provider: UsageConsentProvider,
  readAt: DateTime.Utc,
  updatedAt?: DateTime.Utc | null,
): boolean {
  const watermark = revokedUsageWatermarks.get(providerConsentKey(environmentId, provider));
  if (watermark === undefined) return false;
  if (DateTime.toEpochMillis(readAt) !== watermark.readAtMs) return false;
  if (
    watermark.updatedAtMs !== null &&
    updatedAt !== undefined &&
    updatedAt !== null &&
    DateTime.toEpochMillis(updatedAt) !== watermark.updatedAtMs
  ) {
    return false;
  }
  return true;
}

function clearStaleRevokedWatermarks(
  environmentId: EnvironmentId,
  currentUsage: ServerProviderUsageResult | null,
): void {
  let changed = false;
  for (const provider of ["claude", "codex"] as const) {
    const key = providerConsentKey(environmentId, provider);
    const watermark = revokedUsageWatermarks.get(key);
    if (watermark === undefined) continue;
    if (currentUsage === null) {
      revokedUsageWatermarks.delete(key);
      changed = true;
      continue;
    }
    const snapshot = currentUsage.providers.find((entry) => entry.provider === provider);
    if (
      !isRevokedUsageSnapshot(
        environmentId,
        provider,
        currentUsage.readAt,
        snapshot?.updatedAt ?? null,
      )
    ) {
      revokedUsageWatermarks.delete(key);
      changed = true;
    }
  }
  if (changed) {
    notifyWatermarkListeners(environmentId);
  }
}

export function filterRevokedProviderUsage(
  environmentId: EnvironmentId | null,
  usage: ServerProviderUsageResult | null,
): ServerProviderUsageResult | null {
  if (environmentId === null || usage === null || usage.providers.length === 0) {
    return usage;
  }
  let filtered: ServerProviderUsageSnapshot[] | null = null;
  for (let index = 0; index < usage.providers.length; index += 1) {
    const snapshot = usage.providers[index]!;
    if (
      (snapshot.provider === "claude" || snapshot.provider === "codex") &&
      isRevokedUsageSnapshot(environmentId, snapshot.provider, usage.readAt, snapshot.updatedAt)
    ) {
      if (filtered === null) {
        filtered = usage.providers.slice(0, index);
      }
      continue;
    }
    if (filtered !== null) {
      filtered.push(snapshot);
    }
  }
  return filtered === null ? usage : { ...usage, providers: filtered };
}

export function markPendingForcedProviderUsageRefresh(
  environmentId: EnvironmentId,
  provider: UsageConsentProvider,
): void {
  pendingForcedRefreshKeys.add(`${environmentId}:${provider}`);
}

export function consumePendingForcedProviderUsageRefresh(
  environmentId: EnvironmentId,
  provider: UsageConsentProvider,
): boolean {
  return pendingForcedRefreshKeys.delete(`${environmentId}:${provider}`);
}

export function fallbackUsageAccessStorageKey(environmentId: EnvironmentId): string {
  return `${STORAGE_KEY_PREFIX}${environmentId}`;
}

export function normalizeProviderUsageAccess(value: unknown): ProviderUsageAccess {
  return value === "allow" || value === "deny" || value === "ask" ? value : "ask";
}

function getSafeStorage(): Pick<Storage, "getItem" | "setItem"> | null {
  try {
    if (
      typeof localStorage !== "undefined" &&
      typeof localStorage.getItem === "function" &&
      typeof localStorage.setItem === "function"
    ) {
      return localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

function parseStoredConsent(raw: string | null): ProviderUsageAccessSettings | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    return {
      claude: normalizeProviderUsageAccess(record.claude),
      codex: normalizeProviderUsageAccess(record.codex),
    };
  } catch {
    return null;
  }
}

function notifyEnvironmentListeners(environmentId: EnvironmentId): void {
  const listeners = listenersByEnvironment.get(environmentId);
  if (!listeners) return;
  for (const listener of listeners) {
    listener();
  }
}

function handleStorageEvent(event: StorageEvent): void {
  if (event.key === null) {
    memoryFallback.clear();
    snapshotCache.clear();
    syncStorageListener();
    for (const environmentId of listenersByEnvironment.keys()) {
      notifyEnvironmentListeners(environmentId);
    }
    return;
  }
  if (!event.key.startsWith(STORAGE_KEY_PREFIX)) return;
  const environmentId = event.key.slice(STORAGE_KEY_PREFIX.length) as EnvironmentId;
  memoryFallback.delete(environmentId);
  snapshotCache.delete(environmentId);
  syncStorageListener();
  notifyEnvironmentListeners(environmentId);
}

function syncStorageListener(): void {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  const hasSubscribers = listenersByEnvironment.size > 0 || memoryFallback.size > 0;
  if (hasSubscribers && !storageListenerAttached) {
    window.addEventListener("storage", handleStorageEvent);
    storageListenerAttached = true;
  } else if (!hasSubscribers && storageListenerAttached) {
    window.removeEventListener("storage", handleStorageEvent);
    storageListenerAttached = false;
  }
}

export function getFallbackUsageAccess(
  environmentId: EnvironmentId | null,
): ProviderUsageAccessSettings {
  if (environmentId === null) return DEFAULT_FALLBACK_USAGE_ACCESS;

  let resolved: ProviderUsageAccessSettings | null = memoryFallback.get(environmentId) ?? null;
  if (resolved === null) {
    const storage = getSafeStorage();
    if (storage !== null) {
      try {
        resolved = parseStoredConsent(
          storage.getItem(fallbackUsageAccessStorageKey(environmentId)),
        );
      } catch {
        resolved = null;
      }
    }
  }
  if (resolved === null) {
    resolved = DEFAULT_FALLBACK_USAGE_ACCESS;
  }

  if (resolved.claude === "ask" && resolved.codex === "ask") {
    snapshotCache.delete(environmentId);
    return DEFAULT_FALLBACK_USAGE_ACCESS;
  }

  const cached = snapshotCache.get(environmentId);
  if (cached && cached.claude === resolved.claude && cached.codex === resolved.codex) {
    return cached;
  }
  snapshotCache.set(environmentId, resolved);
  return resolved;
}

export function setFallbackUsageAccess(
  environmentId: EnvironmentId,
  provider: UsageConsentProvider,
  value: ProviderUsageAccess,
): void {
  const current = getFallbackUsageAccess(environmentId);
  const nextValue = normalizeProviderUsageAccess(value);
  const next: ProviderUsageAccessSettings = {
    ...current,
    [provider]: nextValue,
  };

  let persisted = false;
  const storage = getSafeStorage();
  if (storage !== null) {
    try {
      storage.setItem(fallbackUsageAccessStorageKey(environmentId), JSON.stringify(next));
      memoryFallback.delete(environmentId);
      persisted = true;
    } catch {
      persisted = false;
    }
  }
  if (!persisted) {
    memoryFallback.set(environmentId, next);
  }
  syncStorageListener();
  snapshotCache.set(environmentId, next);
  if (current[provider] === "allow" && nextValue !== "allow") {
    const latestUsage = latestSeenUsageByEnvironment.get(environmentId) ?? null;
    if (latestUsage !== null) {
      const snapshot = latestUsage.providers.find((entry) => entry.provider === provider);
      markUsageSnapshotRevoked(
        environmentId,
        provider,
        latestUsage.readAt,
        snapshot?.updatedAt ?? null,
      );
    }
  }
  notifyEnvironmentListeners(environmentId);
}

export function useFallbackUsageAccess(
  environmentId: EnvironmentId | null,
): ProviderUsageAccessSettings {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (environmentId === null) return () => {};
      let set = listenersByEnvironment.get(environmentId);
      if (!set) {
        set = new Set();
        listenersByEnvironment.set(environmentId, set);
      }
      set.add(listener);
      syncStorageListener();
      return () => {
        const active = listenersByEnvironment.get(environmentId);
        if (!active) return;
        active.delete(listener);
        if (active.size === 0) {
          listenersByEnvironment.delete(environmentId);
        }
        syncStorageListener();
      };
    },
    [environmentId],
  );

  const getSnapshot = useCallback(() => getFallbackUsageAccess(environmentId), [environmentId]);

  return useSyncExternalStore(subscribe, getSnapshot, () => DEFAULT_FALLBACK_USAGE_ACCESS);
}

export function resolveEffectiveUsageAccess(
  environmentId: EnvironmentId | null,
  provider: UsageConsentProvider,
  capabilities: Pick<ExecutionEnvironmentCapabilities, "usageAccess"> | null | undefined,
  serverSettings: Pick<ServerSettings, "usageAccess"> | null | undefined,
  fallbackConsent: ProviderUsageAccessSettings,
): ProviderUsageAccess {
  if (environmentId === null) return "ask";
  if (capabilities?.usageAccess === true) {
    return normalizeProviderUsageAccess(serverSettings?.usageAccess?.[provider]);
  }
  return normalizeProviderUsageAccess(fallbackConsent[provider]);
}

function useRevokedUsageWatermarkVersion(environmentId: EnvironmentId | null): number {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (environmentId === null) return () => {};
      let set = watermarkListenersByEnvironment.get(environmentId);
      if (!set) {
        set = new Set();
        watermarkListenersByEnvironment.set(environmentId, set);
      }
      set.add(listener);
      return () => {
        const active = watermarkListenersByEnvironment.get(environmentId);
        if (!active) return;
        active.delete(listener);
        if (active.size === 0) {
          watermarkListenersByEnvironment.delete(environmentId);
        }
      };
    },
    [environmentId],
  );
  const getSnapshot = useCallback(
    () => (environmentId === null ? 0 : (watermarkVersionByEnvironment.get(environmentId) ?? 0)),
    [environmentId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, () => 0);
}

export function useInvalidateUsageOnConsentRevoke(
  environmentId: EnvironmentId | null,
  access: ProviderUsageAccessSettings,
  invalidate: (() => void) | undefined,
  currentUsage: ServerProviderUsageResult | null = null,
): void {
  useRevokedUsageWatermarkVersion(environmentId);
  const previousRef = useRef<{
    readonly environmentId: EnvironmentId;
    readonly claude: ProviderUsageAccess;
    readonly codex: ProviderUsageAccess;
  } | null>(null);
  const invalidateRef = useRef(invalidate);
  const currentUsageRef = useRef(currentUsage);

  const nextClaude = access.claude;
  const nextCodex = access.codex;

  useEffect(() => {
    invalidateRef.current = invalidate;
  }, [invalidate]);

  useEffect(() => {
    currentUsageRef.current = currentUsage;
    if (environmentId === null) return;
    if (currentUsage === null) {
      latestSeenUsageByEnvironment.delete(environmentId);
    } else {
      latestSeenUsageByEnvironment.set(environmentId, currentUsage);
    }
    clearStaleRevokedWatermarks(environmentId, currentUsage);
  }, [currentUsage, environmentId]);

  useEffect(() => {
    if (environmentId === null) {
      previousRef.current = null;
      return;
    }
    const previous = previousRef.current;
    previousRef.current = {
      environmentId,
      claude: nextClaude,
      codex: nextCodex,
    };
    if (previous === null || previous.environmentId !== environmentId) {
      return;
    }
    const revokedProviders: UsageConsentProvider[] = [];
    if (previous.claude === "allow" && nextClaude !== "allow") {
      revokedProviders.push("claude");
    }
    if (previous.codex === "allow" && nextCodex !== "allow") {
      revokedProviders.push("codex");
    }
    if (revokedProviders.length > 0) {
      const latestUsage = currentUsageRef.current;
      if (latestUsage !== null) {
        for (const provider of revokedProviders) {
          const snapshot = latestUsage.providers.find((entry) => entry.provider === provider);
          markUsageSnapshotRevoked(
            environmentId,
            provider,
            latestUsage.readAt,
            snapshot?.updatedAt ?? null,
          );
        }
      }
      invalidateRef.current?.();
    }
  }, [environmentId, nextClaude, nextCodex]);
}

export function __resetProviderUsageFallbackConsentForTests(): void {
  snapshotCache.clear();
  memoryFallback.clear();
  pendingForcedRefreshKeys.clear();
  revokedUsageWatermarks.clear();
  latestSeenUsageByEnvironment.clear();
  watermarkVersionByEnvironment.clear();
  syncStorageListener();
}
