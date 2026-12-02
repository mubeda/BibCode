// @vitest-environment happy-dom

import { EnvironmentId, type ServerProviderUsageResult } from "@bibcode/contracts";
import * as DateTime from "effect/DateTime";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  __resetProviderUsageFallbackConsentForTests,
  fallbackUsageAccessStorageKey,
  filterRevokedProviderUsage,
  getFallbackUsageAccess,
  isRevokedUsageSnapshot,
  markUsageSnapshotRevoked,
  setFallbackUsageAccess,
  useFallbackUsageAccess,
  useInvalidateUsageOnConsentRevoke,
} from "./providerUsageFallbackConsent";

const ENV_ID = EnvironmentId.make("legacy-env");

describe("providerUsageFallbackConsent", () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    __resetProviderUsageFallbackConsentForTests();
  });

  afterEach(async () => {
    if (root !== null) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container?.remove();
    container = null;
    vi.restoreAllMocks();
    localStorage.clear();
    __resetProviderUsageFallbackConsentForTests();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  });

  it("keeps memory fallback ahead of stale localStorage when setItem throws, and restores storage authority on successful setItem", () => {
    const key = fallbackUsageAccessStorageKey(ENV_ID);
    localStorage.setItem(key, JSON.stringify({ claude: "allow", codex: "ask" }));

    const setItemSpy = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new Error("quota exceeded");
    });
    try {
      setFallbackUsageAccess(ENV_ID, "claude", "deny");
      expect(getFallbackUsageAccess(ENV_ID)).toEqual({ claude: "deny", codex: "ask" });

      // Even resetting to default "ask" must continue overriding stale persisted "allow".
      setFallbackUsageAccess(ENV_ID, "claude", "ask");
      expect(getFallbackUsageAccess(ENV_ID)).toEqual({ claude: "ask", codex: "ask" });

      setFallbackUsageAccess(ENV_ID, "claude", "deny");
      expect(getFallbackUsageAccess(ENV_ID)).toEqual({ claude: "deny", codex: "ask" });
    } finally {
      setItemSpy.mockRestore();
    }

    // Once setItem succeeds again, storage authority is restored.
    setFallbackUsageAccess(ENV_ID, "codex", "allow");
    expect(JSON.parse(localStorage.getItem(key) ?? "{}")).toEqual({
      claude: "deny",
      codex: "allow",
    });
    expect(getFallbackUsageAccess(ENV_ID)).toEqual({ claude: "deny", codex: "allow" });

    // Direct storage updates are now visible again because memoryFallback was cleared.
    localStorage.setItem(key, JSON.stringify({ claude: "allow", codex: "deny" }));
    expect(getFallbackUsageAccess(ENV_ID)).toEqual({ claude: "allow", codex: "deny" });
  });

  it("clears memory fallback and restores storage authority when a cross-window storage event arrives", async () => {
    const key = fallbackUsageAccessStorageKey(ENV_ID);
    localStorage.setItem(key, JSON.stringify({ claude: "allow", codex: "ask" }));

    function Probe() {
      const consent = useFallbackUsageAccess(ENV_ID);
      return createElement("pre", null, JSON.stringify(consent));
    }

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(createElement(Probe));
    });

    const setItemSpy = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new Error("quota exceeded");
    });
    try {
      act(() => {
        setFallbackUsageAccess(ENV_ID, "claude", "deny");
      });
      expect(getFallbackUsageAccess(ENV_ID)).toEqual({ claude: "deny", codex: "ask" });
      expect(JSON.parse(container.textContent ?? "{}")).toEqual({ claude: "deny", codex: "ask" });
    } finally {
      setItemSpy.mockRestore();
    }

    // Another window writes a new value and fires a storage event.
    const remoteValue = JSON.stringify({ claude: "allow", codex: "deny" });
    localStorage.setItem(key, remoteValue);
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key,
          newValue: remoteValue,
          storageArea: localStorage,
        }),
      );
    });

    expect(getFallbackUsageAccess(ENV_ID)).toEqual({ claude: "allow", codex: "deny" });
    expect(JSON.parse(container.textContent ?? "{}")).toEqual({ claude: "allow", codex: "deny" });
  });

  it("records revoked usage watermarks per provider and suppresses stale snapshots across rapid revoke -> re-allow", async () => {
    const t1 = DateTime.makeUnsafe("2026-11-10T11:58:00.000Z");
    const t2 = DateTime.makeUnsafe("2026-11-10T11:59:00.000Z");
    const baseResult: ServerProviderUsageResult = {
      readAt: t1,
      isFetching: false,
      providers: [
        {
          provider: "claude",
          status: "ok",
          session: { usedPercent: 100, windowMinutes: 300, resetsAt: null, resetDescription: null },
          weekly: null,
          fableWeekly: null,
          windowGroups: [],
          planType: null,
          rateLimitResetCredits: null,
          updatedAt: t1,
          error: null,
          metadata: {},
        },
        {
          provider: "codex",
          status: "ok",
          session: { usedPercent: 25, windowMinutes: 300, resetsAt: null, resetDescription: null },
          weekly: null,
          fableWeekly: null,
          windowGroups: [],
          planType: null,
          rateLimitResetCredits: null,
          updatedAt: t1,
          error: null,
          metadata: {},
        },
      ],
    };

    // Unrevoked result preserves exact object identity.
    expect(filterRevokedProviderUsage(ENV_ID, baseResult)).toBe(baseResult);
    expect(isRevokedUsageSnapshot(ENV_ID, "claude", { status: "ok", updatedAt: t1 })).toBe(false);

    markUsageSnapshotRevoked(ENV_ID, "claude", t1);
    expect(isRevokedUsageSnapshot(ENV_ID, "claude", { status: "ok", updatedAt: t1 })).toBe(true);
    expect(isRevokedUsageSnapshot(ENV_ID, "claude", { status: "unavailable", updatedAt: t1 })).toBe(
      false,
    );
    expect(isRevokedUsageSnapshot(ENV_ID, "codex", { status: "ok", updatedAt: t1 })).toBe(false);
    expect(isRevokedUsageSnapshot(ENV_ID, "claude", { status: "ok", updatedAt: t2 })).toBe(false);

    const filtered = filterRevokedProviderUsage(ENV_ID, baseResult);
    expect(filtered?.providers.map((entry) => entry.provider)).toEqual(["codex"]);

    // Hook path clears watermark once fresh result T2 or null arrives, and supports synchronous fallback double-flip.
    __resetProviderUsageFallbackConsentForTests();
    const invalidate = vi.fn();
    let currentUsage: ServerProviderUsageResult | null = baseResult;
    setFallbackUsageAccess(ENV_ID, "claude", "allow");

    function HookProbe() {
      const access = useFallbackUsageAccess(ENV_ID);
      const watermarkVersion = useInvalidateUsageOnConsentRevoke(
        ENV_ID,
        access,
        invalidate,
        currentUsage,
      );
      const visible = filterRevokedProviderUsage(ENV_ID, currentUsage, watermarkVersion);
      return createElement("pre", null, JSON.stringify(visible?.providers.map((p) => p.provider)));
    }

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(createElement(HookProbe));
    });
    expect(JSON.parse(container.textContent ?? "[]")).toEqual(["claude", "codex"]);

    // Rapid synchronous allow -> deny -> allow within one act still suppresses pre-revocation T1.
    act(() => {
      setFallbackUsageAccess(ENV_ID, "claude", "deny");
      setFallbackUsageAccess(ENV_ID, "claude", "allow");
    });
    expect(JSON.parse(container.textContent ?? "[]")).toEqual(["codex"]);

    // Fresh result T2 clears the revoked watermark and restores identity pass-through.
    currentUsage = {
      ...baseResult,
      readAt: t2,
      providers: baseResult.providers.map((entry) => ({ ...entry, updatedAt: t2 })),
    };
    await act(async () => {
      root?.render(createElement(HookProbe));
    });
    expect(JSON.parse(container.textContent ?? "[]")).toEqual(["claude", "codex"]);
    expect(isRevokedUsageSnapshot(ENV_ID, "claude", { status: "ok", updatedAt: t1 })).toBe(false);
  });

  it("keeps revoked watermark suppressed when older-server reread updates readAt with the same snapshot updatedAt until authoritative purge or newer updatedAt", async () => {
    const u1 = DateTime.makeUnsafe("2026-11-10T11:50:00.000Z");
    const t1 = DateTime.makeUnsafe("2026-11-10T11:55:00.000Z");
    const t2 = DateTime.makeUnsafe("2026-11-10T11:56:00.000Z");
    const u2 = DateTime.makeUnsafe("2026-11-10T11:57:00.000Z");
    const claudeSnapshot = {
      provider: "claude" as const,
      status: "ok" as const,
      session: { usedPercent: 100, windowMinutes: 300, resetsAt: null, resetDescription: null },
      weekly: null,
      fableWeekly: null,
      windowGroups: [],
      planType: null,
      rateLimitResetCredits: null,
      updatedAt: u1,
      error: null,
      metadata: {},
    };
    const codexSnapshot = {
      provider: "codex" as const,
      status: "ok" as const,
      session: { usedPercent: 25, windowMinutes: 300, resetsAt: null, resetDescription: null },
      weekly: null,
      fableWeekly: null,
      windowGroups: [],
      planType: null,
      rateLimitResetCredits: null,
      updatedAt: u1,
      error: null,
      metadata: {},
    };

    const invalidate = vi.fn();
    let currentUsage: ServerProviderUsageResult | null = {
      readAt: t1,
      isFetching: false,
      providers: [claudeSnapshot, codexSnapshot],
    };
    setFallbackUsageAccess(ENV_ID, "claude", "allow");

    function HookProbe() {
      const access = useFallbackUsageAccess(ENV_ID);
      const watermarkVersion = useInvalidateUsageOnConsentRevoke(
        ENV_ID,
        access,
        invalidate,
        currentUsage,
      );
      const visible = filterRevokedProviderUsage(ENV_ID, currentUsage, watermarkVersion);
      return createElement("pre", null, JSON.stringify(visible?.providers.map((p) => p.provider)));
    }

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(createElement(HookProbe));
    });
    expect(JSON.parse(container.textContent ?? "[]")).toEqual(["claude", "codex"]);

    // Revoke consent, then deliver older-server cache reread with newer readAt T2 but SAME updatedAt U1.
    act(() => {
      setFallbackUsageAccess(ENV_ID, "claude", "deny");
    });
    currentUsage = {
      readAt: t2,
      isFetching: false,
      providers: [claudeSnapshot, codexSnapshot],
    };
    await act(async () => {
      root?.render(createElement(HookProbe));
    });

    // Re-allow while fresh provider fetch is still pending -> stale U1 snapshot MUST stay suppressed.
    act(() => {
      setFallbackUsageAccess(ENV_ID, "claude", "allow");
    });
    expect(JSON.parse(container.textContent ?? "[]")).toEqual(["codex"]);

    // Authoritative server purge (status !== "ok") clears the watermark, and a fresh updatedAt U2 shows again.
    currentUsage = {
      readAt: t2,
      isFetching: false,
      providers: [{ ...claudeSnapshot, status: "unavailable" }, codexSnapshot],
    };
    await act(async () => {
      root?.render(createElement(HookProbe));
    });
    currentUsage = {
      readAt: u2,
      isFetching: false,
      providers: [{ ...claudeSnapshot, updatedAt: u2 }, codexSnapshot],
    };
    await act(async () => {
      root?.render(createElement(HookProbe));
    });
    expect(JSON.parse(container.textContent ?? "[]")).toEqual(["claude", "codex"]);
  });
});
