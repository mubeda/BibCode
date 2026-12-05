import {
  EnvironmentId,
  PRIMARY_LOCAL_ENVIRONMENT_ID,
  type ProviderUsageAccess,
} from "@bibcode/contracts";
import type { StatusBarItem, UnifiedSettings } from "@bibcode/contracts/settings";
import { useState } from "react";

import {
  useEnvironmentSettings,
  usePrimarySettings,
  useUpdateEnvironmentSettings,
  useUpdatePrimarySettings,
} from "../../hooks/useSettings";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useActiveEnvironmentId } from "../../state/entities";
import { useEnvironments, usePrimaryEnvironment } from "../../state/environments";
import {
  consumePendingForcedProviderUsageRefresh,
  markPendingForcedProviderUsageRefresh,
  resolveEffectiveUsageAccess,
  setFallbackUsageAccess,
  useFallbackUsageAccess,
  type UsageConsentProvider,
} from "../../state/providerUsageFallbackConsent";
import { serverEnvironment } from "../../state/server";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const STATUS_BAR_ITEM_ORDER = [
  "claude",
  "codex",
  "antigravity",
  "resource-usage",
] as const satisfies readonly StatusBarItem[];

const FALLBACK_HOOK_ENVIRONMENT_ID = EnvironmentId.make(PRIMARY_LOCAL_ENVIRONMENT_ID);

function isProviderUsageAccess(value: string | undefined): value is ProviderUsageAccess {
  return value === "ask" || value === "allow" || value === "deny";
}

function isFailedCommandResult(result: unknown): boolean {
  return (
    result !== null &&
    typeof result === "object" &&
    "_tag" in result &&
    (result as { readonly _tag?: unknown })._tag === "Failure"
  );
}

export function setStatusBarItemVisible(
  items: readonly StatusBarItem[],
  item: StatusBarItem,
  visible: boolean,
): StatusBarItem[] {
  const visibleItems = new Set(items);
  if (visible) {
    visibleItems.add(item);
  } else {
    visibleItems.delete(item);
  }
  return STATUS_BAR_ITEM_ORDER.filter((statusBarItem) => visibleItems.has(statusBarItem));
}

export function StatusBarSettingsSection() {
  const settings = usePrimarySettings();
  const updateSettings = useUpdatePrimarySettings();
  const { environments } = useEnvironments();
  const activeEnvironmentId = useActiveEnvironmentId();
  const primaryEnvironment = usePrimaryEnvironment();
  const [chosenEnvironmentId, setChosenEnvironmentId] = useState<EnvironmentId | null>(null);

  const defaultEnvironmentId =
    activeEnvironmentId ??
    primaryEnvironment?.environmentId ??
    environments[0]?.environmentId ??
    null;
  const selectedEnvironment =
    (chosenEnvironmentId === null
      ? null
      : environments.find((candidate) => candidate.environmentId === chosenEnvironmentId)) ??
    (defaultEnvironmentId === null
      ? null
      : environments.find((candidate) => candidate.environmentId === defaultEnvironmentId)) ??
    environments[0] ??
    null;
  const hookEnvironmentId =
    selectedEnvironment?.environmentId ?? defaultEnvironmentId ?? FALLBACK_HOOK_ENVIRONMENT_ID;

  const environmentSettings = useEnvironmentSettings(hookEnvironmentId);
  const updateEnvironmentSettings = useUpdateEnvironmentSettings(hookEnvironmentId);
  const fallbackConsent = useFallbackUsageAccess(selectedEnvironment?.environmentId ?? null);

  const serverConfig = selectedEnvironment?.serverConfig ?? null;
  const capabilities = serverConfig?.environment.capabilities;
  const capabilityState =
    selectedEnvironment === null
      ? "none"
      : serverConfig === null
        ? "unknown"
        : capabilities?.usageAccess === true
          ? "server"
          : "fallback";
  const connectionPhase = selectedEnvironment?.connection?.phase ?? "connected";
  const isConnected = selectedEnvironment !== null && connectionPhase === "connected";
  const controlsDisabled =
    capabilityState === "none" ||
    capabilityState === "unknown" ||
    (capabilityState === "server" && !isConnected);
  const disabledReason =
    selectedEnvironment === null
      ? "No environment is available."
      : capabilityState === "unknown"
        ? connectionPhase === "connecting" ||
          connectionPhase === "reconnecting" ||
          connectionPhase === "connected"
          ? "Loading environment capabilities..."
          : "Connect to this environment to view or change usage access."
        : capabilityState === "server" && !isConnected
          ? `${selectedEnvironment.label} is not connected. Connect to change usage access.`
          : undefined;

  const claudeUsageAccess = resolveEffectiveUsageAccess(
    selectedEnvironment?.environmentId ?? null,
    "claude",
    capabilities,
    environmentSettings,
    fallbackConsent,
  );
  const codexUsageAccess = resolveEffectiveUsageAccess(
    selectedEnvironment?.environmentId ?? null,
    "codex",
    capabilities,
    environmentSettings,
    fallbackConsent,
  );
  const antigravityUsageSupported =
    capabilityState === "server" && capabilities?.antigravityUsageAccess === true;
  const antigravityUsageAccess = resolveEffectiveUsageAccess(
    selectedEnvironment?.environmentId ?? null,
    "antigravity",
    capabilities,
    environmentSettings,
    fallbackConsent,
  );
  const antigravityControlsDisabled = controlsDisabled || !antigravityUsageSupported;
  const environmentLabel = selectedEnvironment?.label ?? "this environment";
  const antigravityDisabledReason =
    disabledReason ??
    (!antigravityUsageSupported
      ? `${environmentLabel} does not support Antigravity usage access. Update the server to enable it.`
      : undefined);
  const accessValueKnown = capabilityState === "server" || capabilityState === "fallback";

  const handleUsageAccessChange = async (
    provider: UsageConsentProvider,
    next: ProviderUsageAccess,
  ) => {
    if (selectedEnvironment === null || controlsDisabled || !accessValueKnown) return;
    if (provider === "antigravity" && !antigravityUsageSupported) return;
    const previous =
      provider === "claude"
        ? claudeUsageAccess
        : provider === "codex"
          ? codexUsageAccess
          : antigravityUsageAccess;
    if (previous === next) return;

    const shouldForceOnAllow =
      previous !== "allow" && next === "allow" && settings.statusBarItems.includes(provider);
    if (shouldForceOnAllow) {
      markPendingForcedProviderUsageRefresh(selectedEnvironment.environmentId, provider);
    }

    if (capabilityState === "server") {
      const result = await updateEnvironmentSettings({
        usageAccess: { [provider]: next },
      } as unknown as Partial<UnifiedSettings>);
      if (isFailedCommandResult(result)) {
        if (shouldForceOnAllow) {
          consumePendingForcedProviderUsageRefresh(selectedEnvironment.environmentId, provider);
        }
        return;
      }
    } else if (capabilityState === "fallback" && provider !== "antigravity") {
      setFallbackUsageAccess(selectedEnvironment.environmentId, provider, next);
    } else {
      return;
    }

    if (previous === "allow" && next !== "allow") {
      appAtomRegistry.refresh(
        serverEnvironment.providerUsage({
          environmentId: selectedEnvironment.environmentId,
          input: {},
        }),
      );
      if (provider === "antigravity" || settings.statusBarItems.includes("antigravity")) {
        appAtomRegistry.refresh(
          serverEnvironment.providerUsage({
            environmentId: selectedEnvironment.environmentId,
            input: { providers: ["claude", "codex", "antigravity"] },
          }),
        );
      }
    }
  };

  const environmentSelector =
    selectedEnvironment === null ? null : (
      <Select
        value={selectedEnvironment.environmentId}
        onValueChange={(next) => {
          if (next !== null) setChosenEnvironmentId(EnvironmentId.make(next));
        }}
      >
        <SelectTrigger aria-label="Usage access environment" className="w-full sm:w-48" size="xs">
          <SelectValue>{selectedEnvironment.label}</SelectValue>
        </SelectTrigger>
        <SelectPopup align="end" alignItemWithTrigger={false}>
          {environments.map((candidate) => (
            <SelectItem key={candidate.environmentId} value={candidate.environmentId}>
              {candidate.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    );

  return (
    <>
      <SettingsSection title="Status bar">
        <SettingsRow
          title="Usage percentage"
          description="Choose whether usage shows what is used or what remains."
          control={
            <ToggleGroup
              aria-label="Usage percentage"
              variant="outline"
              size="xs"
              value={[settings.usagePercentageDisplay]}
              onValueChange={(value) => {
                const next = value[0];
                if (next === "used" || next === "remaining") {
                  updateSettings({ usagePercentageDisplay: next });
                }
              }}
            >
              <Toggle className="px-2.5 text-xs" value="used">
                Used
              </Toggle>
              <Toggle className="px-2.5 text-xs" value="remaining">
                Remaining
              </Toggle>
            </ToggleGroup>
          }
        />
        <SettingsRow
          title="Footer detail"
          description="Choose how much usage detail appears in the status bar."
          control={
            <ToggleGroup
              aria-label="Footer detail"
              variant="outline"
              size="xs"
              value={[settings.statusBarUsageMode]}
              onValueChange={(value) => {
                const next = value[0];
                if (next === "detailed" || next === "compact") {
                  updateSettings({ statusBarUsageMode: next });
                }
              }}
            >
              <Toggle className="px-2.5 text-xs" value="detailed">
                Detailed
              </Toggle>
              <Toggle className="px-2.5 text-xs" value="compact">
                Compact
              </Toggle>
            </ToggleGroup>
          }
        />
        <SettingsRow
          title="Show Claude usage"
          description="Show Claude usage in the status bar."
          control={
            <Switch
              checked={settings.statusBarItems.includes("claude")}
              onCheckedChange={(checked) =>
                updateSettings({
                  statusBarItems: setStatusBarItemVisible(
                    settings.statusBarItems,
                    "claude",
                    Boolean(checked),
                  ),
                })
              }
              aria-label="Show Claude usage"
            />
          }
        />
        <SettingsRow
          title="Show Codex usage"
          description="Show Codex usage in the status bar."
          control={
            <Switch
              checked={settings.statusBarItems.includes("codex")}
              onCheckedChange={(checked) =>
                updateSettings({
                  statusBarItems: setStatusBarItemVisible(
                    settings.statusBarItems,
                    "codex",
                    Boolean(checked),
                  ),
                })
              }
              aria-label="Show Codex usage"
            />
          }
        />
        <SettingsRow
          title="Show Antigravity usage"
          description="Show Antigravity usage in the status bar. Covers the default Antigravity provider only."
          control={
            <Switch
              checked={settings.statusBarItems.includes("antigravity")}
              onCheckedChange={(checked) =>
                updateSettings({
                  statusBarItems: setStatusBarItemVisible(
                    settings.statusBarItems,
                    "antigravity",
                    Boolean(checked),
                  ),
                })
              }
              aria-label="Show Antigravity usage"
            />
          }
        />
        <SettingsRow
          title="Show Resource Manager"
          description="Show Resource Manager usage in the status bar."
          control={
            <Switch
              checked={settings.statusBarItems.includes("resource-usage")}
              onCheckedChange={(checked) =>
                updateSettings({
                  statusBarItems: setStatusBarItemVisible(
                    settings.statusBarItems,
                    "resource-usage",
                    Boolean(checked),
                  ),
                })
              }
              aria-label="Show Resource Manager"
            />
          }
        />
      </SettingsSection>

      <SettingsSection title="Usage access" headerAction={environmentSelector}>
        <SettingsRow
          title="Claude usage access"
          description={`Allow BiBCode to read Claude sign-in on ${environmentLabel} for usage meters.`}
          status={disabledReason}
          control={
            <ToggleGroup
              aria-label="Claude usage access"
              disabled={controlsDisabled}
              variant="outline"
              size="xs"
              value={accessValueKnown ? [claudeUsageAccess] : []}
              onValueChange={(value) => {
                const next = value[0];
                if (isProviderUsageAccess(next)) {
                  void handleUsageAccessChange("claude", next);
                }
              }}
            >
              <Toggle className="px-2.5 text-xs" value="ask">
                Ask
              </Toggle>
              <Toggle className="px-2.5 text-xs" value="allow">
                Allow
              </Toggle>
              <Toggle className="px-2.5 text-xs" value="deny">
                Deny
              </Toggle>
            </ToggleGroup>
          }
        />
        <SettingsRow
          title="Codex usage access"
          description={`Allow BiBCode to read Codex sign-in on ${environmentLabel} for usage meters.`}
          status={disabledReason}
          control={
            <ToggleGroup
              aria-label="Codex usage access"
              disabled={controlsDisabled}
              variant="outline"
              size="xs"
              value={accessValueKnown ? [codexUsageAccess] : []}
              onValueChange={(value) => {
                const next = value[0];
                if (isProviderUsageAccess(next)) {
                  void handleUsageAccessChange("codex", next);
                }
              }}
            >
              <Toggle className="px-2.5 text-xs" value="ask">
                Ask
              </Toggle>
              <Toggle className="px-2.5 text-xs" value="allow">
                Allow
              </Toggle>
              <Toggle className="px-2.5 text-xs" value="deny">
                Deny
              </Toggle>
            </ToggleGroup>
          }
        />
        <SettingsRow
          title="Antigravity usage access"
          description={`Allow BiBCode to run the Antigravity CLI usage check on ${environmentLabel} for status-bar meters.`}
          status={antigravityDisabledReason}
          control={
            <ToggleGroup
              aria-label="Antigravity usage access"
              disabled={antigravityControlsDisabled}
              variant="outline"
              size="xs"
              value={antigravityUsageSupported ? [antigravityUsageAccess] : []}
              onValueChange={(value) => {
                const next = value[0];
                if (isProviderUsageAccess(next)) {
                  void handleUsageAccessChange("antigravity", next);
                }
              }}
            >
              <Toggle className="px-2.5 text-xs" value="ask">
                Ask
              </Toggle>
              <Toggle className="px-2.5 text-xs" value="allow">
                Allow
              </Toggle>
              <Toggle className="px-2.5 text-xs" value="deny">
                Deny
              </Toggle>
            </ToggleGroup>
          }
        />
      </SettingsSection>
    </>
  );
}
