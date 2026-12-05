import type {
  EnvironmentId,
  ExecutionEnvironmentCapabilities,
  ProviderUsageAccess,
  ProviderUsageAccessSettings,
  ServerProviderUsageResult,
  ServerProviderUsageSnapshot,
} from "@bibcode/contracts";
import * as DateTime from "effect/DateTime";
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";

export type UsageConsentProvider = "claude" | "codex" | "antigravity";
export type FallbackUsageConsentProvider = "claude" | "codex";
export type FallbackUsageAccessSettings = Pick<ProviderUsageAccessSettings, "claude" | "codex">;

export const DEFAULT_FALLBACK_USAGE_ACCESS: FallbackUsageAccessSettings = {
  claude: "ask",
  codex: "ask",
};

const STORAGE_KEY_PREFIX = "bibcode:usage-access-fallback:v1:";

const listenersByEnvironment = new Map<EnvironmentId, Set<() => void>>();
const snapshotCache = new Map<EnvironmentId, FallbackUsageAccessSettings>();
const memoryFallback = new Map<EnvironmentId, FallbackUsageAccessSettings>();
const pendingForcedRefreshKeys = new Set<string>();
const revokedUsageWatermarks = new Map<string, string>();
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
  updatedAt: DateTime.Utc,
): void {
  const key = providerConsentKey(environmentId, provider);
  const watermark = DateTime.formatIso(updatedAt);
  if (revokedUsageWatermarks.get(key) === watermark) {
    return;
  }
  revokedUsageWatermarks.set(key, watermark);
  notifyWatermarkListeners(environmentId);
}

export function isRevokedUsageSnapshot(
  environmentId: EnvironmentId,
  provider: UsageConsentProvider,
  snapshot: Pick<ServerProviderUsageSnapshot, "status" | "updatedAt">,
): boolean {
  if (snapshot.status !== "ok") return false;
  const watermark = revokedUsageWatermarks.get(providerConsentKey(environmentId, provider));
  if (watermark === undefined) return false;
  return DateTime.formatIso(snapshot.updatedAt) === watermark;
}

function clearStaleRevokedWatermarks(
  environmentId: EnvironmentId,
  currentUsage: ServerProviderUsageResult | null,
): void {
  if (currentUsage === null) return;
  let changed = false;
  for (const provider of ["claude", "codex", "antigravity"] as const) {
    const key = providerConsentKey(environmentId, provider);
    const watermark = revokedUsageWatermarks.get(key);
    if (watermark === undefined) continue;
    const snapshot = currentUsage.providers.find((entry) => entry.provider === provider);
    if (snapshot === undefined || !isRevokedUsageSnapshot(environmentId, provider, snapshot)) {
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
  watermarkVersion?: number,
): ServerProviderUsageResult | null {
  if (
    (watermarkVersion !== undefined && watermarkVersion < 0) ||
    environmentId === null ||
    usage === null ||
    usage.providers.length === 0
  ) {
    return usage;
  }
  let filtered: ServerProviderUsageSnapshot[] | null = null;
  for (let index = 0; index < usage.providers.length; index += 1) {
    const snapshot = usage.providers[index]!;
    if (
      (snapshot.provider === "claude" ||
        snapshot.provider === "codex" ||
        snapshot.provider === "antigravity") &&
      isRevokedUsageSnapshot(environmentId, snapshot.provider, snapshot)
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

function parseStoredConsent(raw: string | null): FallbackUsageAccessSettings | null {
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
): FallbackUsageAccessSettings {
  if (environmentId === null) return DEFAULT_FALLBACK_USAGE_ACCESS;

  let resolved: FallbackUsageAccessSettings | null = memoryFallback.get(environmentId) ?? null;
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
  provider: FallbackUsageConsentProvider,
  value: ProviderUsageAccess,
): void {
  const current = getFallbackUsageAccess(environmentId);
  const nextValue = normalizeProviderUsageAccess(value);
  const next: FallbackUsageAccessSettings = {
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
      if (snapshot !== undefined && snapshot.status === "ok") {
        markUsageSnapshotRevoked(environmentId, provider, snapshot.updatedAt);
      }
    }
  }
  notifyEnvironmentListeners(environmentId);
}

export function useFallbackUsageAccess(
  environmentId: EnvironmentId | null,
): FallbackUsageAccessSettings {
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
  capabilities:
    | (Pick<ExecutionEnvironmentCapabilities, "usageAccess"> &
        Partial<Pick<ExecutionEnvironmentCapabilities, "antigravityUsageAccess">>)
    | null
    | undefined,
  serverSettings:
    | { readonly usageAccess?: Partial<ProviderUsageAccessSettings> | undefined }
    | null
    | undefined,
  fallbackConsent: Partial<ProviderUsageAccessSettings>,
): ProviderUsageAccess {
  if (environmentId === null) return "ask";
  if (provider === "antigravity") {
    // Mixed-version safety (#452): never allow Antigravity usage against an older server that
    // does not advertise `antigravityUsageAccess`, even if local fallback consent says "allow".
    if (capabilities?.antigravityUsageAccess !== true) {
      return "deny";
    }
    return normalizeProviderUsageAccess(serverSettings?.usageAccess?.antigravity);
  }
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
  access: Pick<ProviderUsageAccessSettings, "claude" | "codex"> &
    Partial<Pick<ProviderUsageAccessSettings, "antigravity">>,
  invalidate: (() => void) | undefined,
  currentUsage: ServerProviderUsageResult | null = null,
): number {
  const watermarkVersion = useRevokedUsageWatermarkVersion(environmentId);
  const previousRef = useRef<{
    readonly environmentId: EnvironmentId;
    readonly claude: ProviderUsageAccess;
    readonly codex: ProviderUsageAccess;
    readonly antigravity: ProviderUsageAccess;
  } | null>(null);
  const invalidateRef = useRef(invalidate);
  const currentUsageRef = useRef(currentUsage);

  const nextClaude = access.claude;
  const nextCodex = access.codex;
  const nextAntigravity = access.antigravity ?? "ask";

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
      antigravity: nextAntigravity,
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
    if (previous.antigravity === "allow" && nextAntigravity !== "allow") {
      revokedProviders.push("antigravity");
    }
    if (revokedProviders.length > 0) {
      const latestUsage = currentUsageRef.current;
      if (latestUsage !== null) {
        for (const provider of revokedProviders) {
          const snapshot = latestUsage.providers.find((entry) => entry.provider === provider);
          if (snapshot !== undefined && snapshot.status === "ok") {
            markUsageSnapshotRevoked(environmentId, provider, snapshot.updatedAt);
          }
        }
      }
      invalidateRef.current?.();
    }
  }, [environmentId, nextAntigravity, nextClaude, nextCodex]);

  return watermarkVersion;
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
