// @vitest-environment happy-dom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId } from "@bibcode/contracts";
import { DEFAULT_UNIFIED_SETTINGS, type UnifiedSettings } from "@bibcode/contracts/settings";

import {
  __resetProviderUsageFallbackConsentForTests,
  fallbackUsageAccessStorageKey,
  getFallbackUsageAccess,
  setFallbackUsageAccess,
} from "../../state/providerUsageFallbackConsent";

type Control = {
  readonly kind: "toggle-group" | "switch" | "select";
  readonly label: string;
  readonly props: Record<string, unknown>;
};

interface MockEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connection: { readonly phase: string; readonly error: null; readonly traceId: null };
  readonly serverConfig: {
    readonly environment: {
      readonly capabilities: {
        readonly usageAccess: boolean;
        readonly antigravityUsageAccess?: boolean;
      };
    };
    readonly settings: UnifiedSettings;
  } | null;
}

const LOCAL_ENV_ID = EnvironmentId.make("primary");
const REMOTE_ENV_ID = EnvironmentId.make("remote-1");

const h = vi.hoisted(() => ({
  settings: null as unknown,
  updateSettings: vi.fn(),
  environments: [] as MockEnvironment[],
  activeEnvironmentId: null as EnvironmentId | null,
  primaryEnvironment: null as MockEnvironment | null,
  envSettingsById: new Map<string, UnifiedSettings>(),
  updateEnvSettingsCalls: [] as Array<{ environmentId: EnvironmentId; patch: unknown }>,
  updateEnvSettingsResult: { _tag: "Success", value: undefined } as unknown,
  registryRefresh: vi.fn(),
  providerUsageAtoms: new Map<string, symbol>(),
  controls: [] as Control[],
}));

vi.mock("../../hooks/useSettings", () => ({
  usePrimarySettings: () => h.settings,
  useUpdatePrimarySettings: () => h.updateSettings,
  useEnvironmentSettings: (environmentId: EnvironmentId) =>
    h.envSettingsById.get(environmentId) ?? (h.settings as UnifiedSettings),
  useUpdateEnvironmentSettings: (environmentId: EnvironmentId) => async (patch: unknown) => {
    h.updateEnvSettingsCalls.push({ environmentId, patch });
    return h.updateEnvSettingsResult;
  },
}));

vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: h.environments, isReady: true }),
  usePrimaryEnvironment: () => h.primaryEnvironment,
}));

vi.mock("../../state/entities", () => ({
  useActiveEnvironmentId: () => h.activeEnvironmentId,
}));

vi.mock("../../rpc/atomRegistry", () => ({
  appAtomRegistry: {
    refresh: (atom: unknown) => h.registryRefresh(atom),
  },
}));

vi.mock("../../state/server", () => ({
  serverEnvironment: {
    providerUsage: ({ environmentId }: { environmentId: EnvironmentId }) => {
      let atom = h.providerUsageAtoms.get(environmentId);
      if (!atom) {
        atom = Symbol(`providerUsage:${environmentId}`);
        h.providerUsageAtoms.set(environmentId, atom);
      }
      return atom;
    },
  },
}));

vi.mock("./settingsLayout", () => ({
  SettingsSection: (props: { title: string; headerAction?: ReactNode; children: ReactNode }) => (
    <section data-section-title={props.title}>
      {props.headerAction}
      {props.children}
    </section>
  ),
  SettingsRow: (props: {
    title: ReactNode;
    description: ReactNode;
    status?: ReactNode;
    control?: ReactNode;
  }) => (
    <div>
      {props.title}
      {props.description}
      {props.status}
      {props.control}
    </div>
  ),
}));

vi.mock("../ui/select", () => ({
  Select: (
    props: {
      value?: string;
      onValueChange?: (value: string | null) => void;
      children: ReactNode;
    } & Record<string, unknown>,
  ) => {
    h.controls.push({
      kind: "select",
      label: "Usage access environment",
      props,
    });
    return <div data-select-value={props.value}>{props.children}</div>;
  },
  SelectTrigger: (props: { "aria-label"?: string; children: ReactNode }) => (
    <button type="button" aria-label={props["aria-label"]}>
      {props.children}
    </button>
  ),
  SelectValue: (props: { children: ReactNode }) => <span>{props.children}</span>,
  SelectPopup: (props: { children: ReactNode }) => <div>{props.children}</div>,
  SelectItem: (props: { value: string; children: ReactNode }) => (
    <div data-select-item={props.value}>{props.children}</div>
  ),
}));

vi.mock("../ui/toggle-group", () => ({
  ToggleGroup: (
    props: { "aria-label"?: string; children: ReactNode } & Record<string, unknown>,
  ) => {
    h.controls.push({
      kind: "toggle-group",
      label: props["aria-label"] ?? "",
      props,
    });
    return <div>{props.children}</div>;
  },
  Toggle: (props: { children: ReactNode }) => <button type="button">{props.children}</button>,
}));

vi.mock("../ui/switch", () => ({
  Switch: (props: { "aria-label"?: string } & Record<string, unknown>) => {
    h.controls.push({ kind: "switch", label: props["aria-label"] ?? "", props });
    return <button type="button" aria-label={props["aria-label"]} />;
  },
}));

import { StatusBarSettingsSection } from "./StatusBarSettingsSection";

function render(settings: UnifiedSettings = DEFAULT_UNIFIED_SETTINGS): string {
  h.controls.length = 0;
  h.settings = settings;
  return renderToStaticMarkup(<StatusBarSettingsSection />);
}

function control(kind: Control["kind"], label: string): Control {
  const found = h.controls.findLast((entry) => entry.kind === kind && entry.label === label);
  if (!found) throw new Error(`No ${kind} control labelled ${label}`);
  return found;
}

function invoke(control: Control, handler: string, ...args: unknown[]): void {
  const callback = control.props[handler];
  if (typeof callback !== "function") throw new Error(`No ${handler} handler`);
  (callback as (...values: unknown[]) => void)(...args);
}

function makeEnv(
  environmentId: EnvironmentId,
  label: string,
  options: {
    readonly usageAccessSupported?: boolean;
    readonly antigravityUsageAccessSupported?: boolean;
    readonly usageAccess?: {
      readonly claude: "ask" | "allow" | "deny";
      readonly codex: "ask" | "allow" | "deny";
      readonly antigravity?: "ask" | "allow" | "deny";
    };
    readonly phase?: string;
    readonly serverConfig?: MockEnvironment["serverConfig"];
  } = {},
): MockEnvironment {
  const settings: UnifiedSettings = {
    ...DEFAULT_UNIFIED_SETTINGS,
    usageAccess: {
      claude: options.usageAccess?.claude ?? "ask",
      codex: options.usageAccess?.codex ?? "ask",
      antigravity: options.usageAccess?.antigravity ?? "ask",
    },
  };
  h.envSettingsById.set(environmentId, settings);
  return {
    environmentId,
    label,
    connection: { phase: options.phase ?? "connected", error: null, traceId: null },
    serverConfig:
      options.serverConfig !== undefined
        ? options.serverConfig
        : {
            environment: {
              capabilities: {
                usageAccess: options.usageAccessSupported ?? true,
                antigravityUsageAccess:
                  options.antigravityUsageAccessSupported ?? options.usageAccessSupported ?? true,
              },
            },
            settings,
          },
  };
}

let mountedRoot: Root | null = null;
let mountedContainer: HTMLDivElement | null = null;

async function mountSection(): Promise<void> {
  if (mountedContainer === null) {
    mountedContainer = document.createElement("div");
    document.body.append(mountedContainer);
    mountedRoot = createRoot(mountedContainer);
  }
  h.controls.length = 0;
  await act(async () => {
    mountedRoot?.render(<StatusBarSettingsSection />);
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  __resetProviderUsageFallbackConsentForTests();
  h.updateSettings.mockReset();
  h.controls.length = 0;
  h.settings = DEFAULT_UNIFIED_SETTINGS;
  h.envSettingsById.clear();
  h.updateEnvSettingsCalls.length = 0;
  h.updateEnvSettingsResult = { _tag: "Success", value: undefined };
  h.registryRefresh.mockReset();
  h.providerUsageAtoms.clear();
  const localEnv = makeEnv(LOCAL_ENV_ID, "Local");
  const remoteEnv = makeEnv(REMOTE_ENV_ID, "Remote Box", {
    usageAccess: { claude: "allow", codex: "deny" },
  });
  h.environments = [localEnv, remoteEnv];
  h.primaryEnvironment = localEnv;
  h.activeEnvironmentId = LOCAL_ENV_ID;
});

afterEach(async () => {
  if (mountedRoot !== null) {
    await act(async () => {
      mountedRoot?.unmount();
    });
    mountedRoot = null;
  }
  mountedContainer?.remove();
  mountedContainer = null;
  localStorage.clear();
  __resetProviderUsageFallbackConsentForTests();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
});

describe("StatusBarSettingsSection", () => {
  it("updates the two controlled display modes and ignores empty selections", () => {
    render();

    const percentage = control("toggle-group", "Usage percentage");
    const footerDetail = control("toggle-group", "Footer detail");

    expect(percentage.props.value).toEqual(["remaining"]);
    expect(footerDetail.props.value).toEqual(["detailed"]);

    invoke(percentage, "onValueChange", ["used"]);
    invoke(footerDetail, "onValueChange", ["compact"]);
    invoke(percentage, "onValueChange", []);
    invoke(footerDetail, "onValueChange", []);

    expect(h.updateSettings).toHaveBeenNthCalledWith(1, { usagePercentageDisplay: "used" });
    expect(h.updateSettings).toHaveBeenNthCalledWith(2, { statusBarUsageMode: "compact" });
    expect(h.updateSettings).toHaveBeenCalledTimes(2);
  });

  it("renders opt-in Show Antigravity usage defaulting off and preserves it when other switches toggle (#452)", () => {
    const markup = render();
    expect(markup).toContain("Show Antigravity usage");
    expect(markup).toContain("Covers the default Antigravity provider only.");
    expect(control("switch", "Show Antigravity usage").props.checked).toBe(false);
    expect(control("switch", "Show Claude usage").props.checked).toBe(true);
    expect(control("switch", "Show Codex usage").props.checked).toBe(true);
    expect(control("switch", "Show Resource Manager").props.checked).toBe(true);
    expect(DEFAULT_UNIFIED_SETTINGS.statusBarItems).not.toContain("antigravity");

    // Enabling Antigravity places it in canonical order.
    invoke(control("switch", "Show Antigravity usage"), "onCheckedChange", true);
    expect(h.updateSettings).toHaveBeenLastCalledWith({
      statusBarItems: ["claude", "codex", "antigravity", "resource-usage"],
    });

    // Toggling another status bar switch preserves "antigravity".
    render({
      ...DEFAULT_UNIFIED_SETTINGS,
      statusBarItems: ["claude", "codex", "antigravity", "resource-usage"],
    });
    invoke(control("switch", "Show Resource Manager"), "onCheckedChange", false);
    expect(h.updateSettings).toHaveBeenLastCalledWith({
      statusBarItems: ["claude", "codex", "antigravity"],
    });
  });

  it("updates indicator visibility in canonical order regardless of interaction order", () => {
    render({
      ...DEFAULT_UNIFIED_SETTINGS,
      statusBarItems: ["codex", "resource-usage", "claude"],
    });

    const claude = control("switch", "Show Claude usage");
    const codex = control("switch", "Show Codex usage");
    const resource = control("switch", "Show Resource Manager");

    expect(claude.props.checked).toBe(true);
    expect(codex.props.checked).toBe(true);
    expect(resource.props.checked).toBe(true);

    const toggle = (label: string, checked: boolean) => {
      invoke(control("switch", label), "onCheckedChange", checked);
      const patch = h.updateSettings.mock.calls.at(-1)?.[0] as Partial<UnifiedSettings> | undefined;
      if (!patch) throw new Error("Expected status bar settings update");
      render({ ...(h.settings as UnifiedSettings), ...patch });
    };

    toggle("Show Resource Manager", false);
    toggle("Show Claude usage", false);
    toggle("Show Codex usage", false);
    toggle("Show Codex usage", true);
    toggle("Show Resource Manager", true);
    toggle("Show Claude usage", true);

    expect(h.updateSettings).toHaveBeenNthCalledWith(1, {
      statusBarItems: ["claude", "codex"],
    });
    expect(h.updateSettings).toHaveBeenNthCalledWith(2, { statusBarItems: ["codex"] });
    expect(h.updateSettings).toHaveBeenNthCalledWith(3, { statusBarItems: [] });
    expect(h.updateSettings).toHaveBeenNthCalledWith(4, { statusBarItems: ["codex"] });
    expect(h.updateSettings).toHaveBeenNthCalledWith(5, {
      statusBarItems: ["codex", "resource-usage"],
    });
    expect(h.updateSettings).toHaveBeenNthCalledWith(6, {
      statusBarItems: ["claude", "codex", "resource-usage"],
    });
  });

  it("defaults environment selector to active environment, sends partial usageAccess patches, and invalidates usage query cache when leaving allow", async () => {
    h.activeEnvironmentId = REMOTE_ENV_ID;
    await mountSection();

    const envSelect = control("select", "Usage access environment");
    expect(envSelect.props.value).toBe(REMOTE_ENV_ID);

    const claudeAccess = control("toggle-group", "Claude usage access");
    const codexAccess = control("toggle-group", "Codex usage access");
    expect(claudeAccess.props.value).toEqual(["allow"]);
    expect(codexAccess.props.value).toEqual(["deny"]);

    // Switching selected environment to Local loads Local's settings.
    await act(async () => {
      invoke(envSelect, "onValueChange", LOCAL_ENV_ID);
    });
    expect(control("select", "Usage access environment").props.value).toBe(LOCAL_ENV_ID);
    expect(control("toggle-group", "Claude usage access").props.value).toEqual(["ask"]);
    expect(control("toggle-group", "Codex usage access").props.value).toEqual(["ask"]);

    // Granting Claude on Local sends partial patch without clobbering Codex and does not invalidate.
    await act(async () => {
      invoke(control("toggle-group", "Claude usage access"), "onValueChange", ["allow"]);
      await Promise.resolve();
    });
    expect(h.updateEnvSettingsCalls).toEqual([
      { environmentId: LOCAL_ENV_ID, patch: { usageAccess: { claude: "allow" } } },
    ]);
    expect(h.registryRefresh).not.toHaveBeenCalled();

    // Switching back to Remote Box and revoking Claude from allow -> deny invalidates Remote Box's usage cache.
    await act(async () => {
      invoke(control("select", "Usage access environment"), "onValueChange", REMOTE_ENV_ID);
    });
    await act(async () => {
      invoke(control("toggle-group", "Claude usage access"), "onValueChange", ["deny"]);
      await Promise.resolve();
    });
    expect(h.updateEnvSettingsCalls.at(-1)).toEqual({
      environmentId: REMOTE_ENV_ID,
      patch: { usageAccess: { claude: "deny" } },
    });
    expect(h.registryRefresh).toHaveBeenCalledWith(h.providerUsageAtoms.get(REMOTE_ENV_ID));
  });

  it("updates local fallback consent for older servers lacking usageAccess and keeps visibility independent", async () => {
    const legacyId = EnvironmentId.make("legacy-remote");
    const legacyEnv = makeEnv(legacyId, "Legacy Host", { usageAccessSupported: false });
    h.environments = [legacyEnv];
    h.primaryEnvironment = legacyEnv;
    h.activeEnvironmentId = legacyId;
    setFallbackUsageAccess(legacyId, "claude", "allow");
    setFallbackUsageAccess(legacyId, "codex", "deny");

    await mountSection();

    expect(control("toggle-group", "Claude usage access").props.value).toEqual(["allow"]);
    expect(control("toggle-group", "Codex usage access").props.value).toEqual(["deny"]);

    // Global visibility toggle stays independent of per-environment consent.
    invoke(control("switch", "Show Codex usage"), "onCheckedChange", false);
    expect(h.updateSettings).toHaveBeenCalledWith({
      statusBarItems: ["claude", "resource-usage"],
    });
    expect(getFallbackUsageAccess(legacyId).codex).toBe("deny");

    // Switching Claude away from allow writes fallback storage and invalidates cached usage query.
    await act(async () => {
      invoke(control("toggle-group", "Claude usage access"), "onValueChange", ["ask"]);
      await Promise.resolve();
    });
    expect(h.updateEnvSettingsCalls).toHaveLength(0);
    expect(
      JSON.parse(localStorage.getItem(fallbackUsageAccessStorageKey(legacyId)) ?? "{}"),
    ).toEqual({ claude: "ask", codex: "deny" });
    expect(h.registryRefresh).toHaveBeenCalledWith(h.providerUsageAtoms.get(legacyId));
  });

  it("disables usage access controls without writing fallback storage when serverConfig is null", async () => {
    const offlineId = EnvironmentId.make("offline-remote");
    const offlineEnv = makeEnv(offlineId, "Offline Box", {
      phase: "disconnected",
      serverConfig: null,
    });
    const connectingId = EnvironmentId.make("connecting-remote");
    const connectingEnv = makeEnv(connectingId, "Connecting Box", {
      phase: "connecting",
      serverConfig: null,
    });
    h.environments = [offlineEnv, connectingEnv];
    h.primaryEnvironment = offlineEnv;
    h.activeEnvironmentId = offlineId;

    await mountSection();

    expect(control("toggle-group", "Claude usage access").props.disabled).toBe(true);
    expect(control("toggle-group", "Codex usage access").props.disabled).toBe(true);
    expect(control("toggle-group", "Claude usage access").props.value).toEqual([]);
    expect(control("toggle-group", "Codex usage access").props.value).toEqual([]);
    expect(mountedContainer?.textContent).toContain(
      "Connect to this environment to view or change usage access.",
    );

    await act(async () => {
      invoke(control("toggle-group", "Claude usage access"), "onValueChange", ["allow"]);
      invoke(control("toggle-group", "Codex usage access"), "onValueChange", ["deny"]);
      await Promise.resolve();
    });

    expect(h.updateEnvSettingsCalls).toHaveLength(0);
    expect(localStorage.getItem(fallbackUsageAccessStorageKey(offlineId))).toBeNull();

    // Switching to connecting remote with serverConfig: null shows loading message and stays disabled.
    await act(async () => {
      invoke(control("select", "Usage access environment"), "onValueChange", connectingId);
    });
    expect(control("toggle-group", "Claude usage access").props.disabled).toBe(true);
    expect(control("toggle-group", "Codex usage access").props.disabled).toBe(true);
    expect(mountedContainer?.textContent).toContain("Loading environment capabilities...");

    await act(async () => {
      invoke(control("toggle-group", "Claude usage access"), "onValueChange", ["allow"]);
      await Promise.resolve();
    });
    expect(h.updateEnvSettingsCalls).toHaveLength(0);
    expect(localStorage.getItem(fallbackUsageAccessStorageKey(connectingId))).toBeNull();
  });

  it("renders capability-gated Antigravity usage access row supporting allow/deny/ask and disabling on older servers (#452)", async () => {
    const olderServerId = EnvironmentId.make("older-usage-server");
    const capableEnv = makeEnv(LOCAL_ENV_ID, "Local", {
      usageAccessSupported: true,
      antigravityUsageAccessSupported: true,
      usageAccess: { claude: "ask", codex: "ask", antigravity: "deny" },
    });
    const olderEnv = makeEnv(olderServerId, "Older Host", {
      usageAccessSupported: true,
      antigravityUsageAccessSupported: false,
      usageAccess: { claude: "allow", codex: "allow", antigravity: "allow" },
    });
    h.environments = [capableEnv, olderEnv];
    h.primaryEnvironment = capableEnv;
    h.activeEnvironmentId = LOCAL_ENV_ID;

    await mountSection();

    const agyAccess = control("toggle-group", "Antigravity usage access");
    expect(agyAccess.props.disabled).toBe(false);
    expect(agyAccess.props.value).toEqual(["deny"]);

    // Deny -> Allow sends partial usageAccess patch.
    await act(async () => {
      invoke(agyAccess, "onValueChange", ["allow"]);
      await Promise.resolve();
    });
    expect(h.updateEnvSettingsCalls).toEqual([
      { environmentId: LOCAL_ENV_ID, patch: { usageAccess: { antigravity: "allow" } } },
    ]);

    // Update mock state to Allow and revoke Allow -> Ask: sends patch and invalidates usage cache.
    const allowedEnv = makeEnv(LOCAL_ENV_ID, "Local", {
      usageAccessSupported: true,
      antigravityUsageAccessSupported: true,
      usageAccess: { claude: "ask", codex: "ask", antigravity: "allow" },
    });
    h.environments = [allowedEnv, olderEnv];
    await mountSection();
    await act(async () => {
      invoke(control("toggle-group", "Antigravity usage access"), "onValueChange", ["ask"]);
      await Promise.resolve();
    });
    expect(h.updateEnvSettingsCalls.at(-1)).toEqual({
      environmentId: LOCAL_ENV_ID,
      patch: { usageAccess: { antigravity: "ask" } },
    });
    expect(h.registryRefresh).toHaveBeenCalledWith(h.providerUsageAtoms.get(LOCAL_ENV_ID));

    // Switching to an older server lacking antigravityUsageAccess disables the Antigravity row
    // with a clear reason and ignores changes.
    h.updateEnvSettingsCalls.length = 0;
    await act(async () => {
      invoke(control("select", "Usage access environment"), "onValueChange", olderServerId);
    });
    const disabledAgy = control("toggle-group", "Antigravity usage access");
    expect(disabledAgy.props.disabled).toBe(true);
    expect(disabledAgy.props.value).toEqual([]);
    expect(mountedContainer?.textContent).toContain(
      "Older Host does not support Antigravity usage access. Update the server to enable it.",
    );

    await act(async () => {
      invoke(disabledAgy, "onValueChange", ["allow"]);
      await Promise.resolve();
    });
    expect(h.updateEnvSettingsCalls).toHaveLength(0);
    expect(localStorage.getItem(fallbackUsageAccessStorageKey(olderServerId))).toBeNull();
  });
});
