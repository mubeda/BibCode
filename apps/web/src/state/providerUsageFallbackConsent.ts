import type {
  EnvironmentId,
  ExecutionEnvironmentCapabilities,
  ProviderUsageAccess,
  ProviderUsageAccessSettings,
  ServerSettings,
} from "@bibcode/contracts";
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";

export type UsageConsentProvider = "claude" | "codex";

export const DEFAULT_FALLBACK_USAGE_ACCESS: ProviderUsageAccessSettings = {
  claude: "ask",
  codex: "ask",
};

const STORAGE_KEY_PREFIX = "bibcode:usage-access-fallback:v1:";

const listenersByEnvironment = new Map<EnvironmentId, Set<() => void>>();
const snapshotCache = new Map<EnvironmentId, ProviderUsageAccessSettings>();
const memoryFallback = new Map<EnvironmentId, ProviderUsageAccessSettings>();
const pendingForcedRefreshKeys = new Set<string>();
let storageListenerAttached = false;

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

export function useInvalidateUsageOnConsentRevoke(
  environmentId: EnvironmentId | null,
  access: ProviderUsageAccessSettings,
  invalidate: (() => void) | undefined,
): void {
  const previousRef = useRef<{
    readonly environmentId: EnvironmentId;
    readonly claude: ProviderUsageAccess;
    readonly codex: ProviderUsageAccess;
  } | null>(null);
  const invalidateRef = useRef(invalidate);

  useEffect(() => {
    invalidateRef.current = invalidate;
  }, [invalidate]);

  useEffect(() => {
    if (environmentId === null) {
      previousRef.current = null;
      return;
    }
    const previous = previousRef.current;
    previousRef.current = {
      environmentId,
      claude: access.claude,
      codex: access.codex,
    };
    if (previous === null || previous.environmentId !== environmentId) {
      return;
    }
    const revoked =
      (previous.claude === "allow" && access.claude !== "allow") ||
      (previous.codex === "allow" && access.codex !== "allow");
    if (revoked) {
      invalidateRef.current?.();
    }
  }, [access.claude, access.codex, environmentId]);
}

export function __resetProviderUsageFallbackConsentForTests(): void {
  snapshotCache.clear();
  memoryFallback.clear();
  pendingForcedRefreshKeys.clear();
  syncStorageListener();
}
