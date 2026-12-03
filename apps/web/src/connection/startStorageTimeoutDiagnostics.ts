import type { EnvironmentPresentation } from "@bibcode/client-runtime/connection";
import { squashAtomCommandFailure } from "@bibcode/client-runtime/state/runtime";
import {
  type DiagnosticsReportStorageTimeoutInput,
  type DiagnosticsReportStorageTimeoutResult,
  EnvironmentId,
  type ServerConfig,
} from "@bibcode/contracts";
import { Atom, type AtomRegistry } from "effect/reactivity";

import { activeEnvironmentIdAtom } from "../state/activeEnvironment";
import { environmentPresentations } from "../state/presentation";
import { serverEnvironment } from "../state/server";
import { environmentSession } from "../state/session";
import {
  type StorageTimeoutDiagnostics,
  storageTimeoutDiagnostics,
} from "./storageTimeoutDiagnostics";

/**
 * Selects the verified connected target environment that should receive
 * content-free IndexedDB deadline diagnostics:
 * - When a `PrimaryConnectionTarget` exists in the catalog, ONLY the primary
 *   environment is eligible (once `phase === "connected"` AND its current
 *   verified session `initialConfig` advertises `storageTimeoutDiagnostics`).
 * - Otherwise (hosted static / remote-only pages without a primary target),
 *   falls back to the currently active/selected connected remote environment
 *   when its current verified session advertises `storageTimeoutDiagnostics`.
 *
 * Reads ONLY `getInitialConfig(id)` (the current verified session's bootstrap
 * config), never stale previous-session `presentation.serverConfig`.
 */
export function resolveCapableStorageTimeoutTarget(
  presentations: ReadonlyMap<EnvironmentId, EnvironmentPresentation>,
  activeEnvironmentId: EnvironmentId | null,
  getInitialConfig: (environmentId: EnvironmentId) => ServerConfig | null,
): EnvironmentId | null {
  for (const [environmentId, presentation] of presentations) {
    if (presentation.entry.target._tag === "PrimaryConnectionTarget") {
      if (
        presentation.connection.phase === "connected" &&
        getInitialConfig(environmentId)?.environment.capabilities.storageTimeoutDiagnostics === true
      ) {
        return environmentId;
      }
      return null;
    }
  }

  if (activeEnvironmentId === null) {
    return null;
  }
  const active = presentations.get(activeEnvironmentId);
  if (
    active !== undefined &&
    active.connection.phase === "connected" &&
    getInitialConfig(activeEnvironmentId)?.environment.capabilities.storageTimeoutDiagnostics ===
      true
  ) {
    return activeEnvironmentId;
  }
  return null;
}

export interface StorageTimeoutDiagnosticsStarterDeps {
  readonly diagnostics: StorageTimeoutDiagnostics;
  readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  readonly activeEnvironmentIdAtom: Atom.Atom<EnvironmentId | null>;
  readonly initialConfigValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
  readonly sendReport: (
    registry: AtomRegistry.AtomRegistry,
    args: {
      readonly environmentId: EnvironmentId;
      readonly input: DiagnosticsReportStorageTimeoutInput;
    },
  ) => Promise<DiagnosticsReportStorageTimeoutResult>;
}

export function createStorageTimeoutDiagnosticsStarter(
  deps: StorageTimeoutDiagnosticsStarterDeps,
): (registry: AtomRegistry.AtomRegistry) => () => void {
  const capableTargetAtom = Atom.make((get): EnvironmentId | null =>
    resolveCapableStorageTimeoutTarget(
      get(deps.presentationsAtom),
      get(deps.activeEnvironmentIdAtom),
      (environmentId) => get(deps.initialConfigValueAtom(environmentId)),
    ),
  ).pipe(Atom.withLabel("web-storage-timeout-diagnostics-target"));

  return (registry: AtomRegistry.AtomRegistry) => {
    deps.diagnostics.setSender((environmentId, input) =>
      deps.sendReport(registry, {
        environmentId: EnvironmentId.make(environmentId),
        input,
      }),
    );
    const unsubscribe = registry.subscribe(
      capableTargetAtom,
      (targetEnvironmentId) => {
        deps.diagnostics.setTargetEnvironmentId(targetEnvironmentId);
      },
      { immediate: true },
    );
    return () => {
      unsubscribe();
      deps.diagnostics.setTargetEnvironmentId(null);
      deps.diagnostics.setSender(null);
    };
  };
}

/**
 * Connects the dependency-free storage-timeout diagnostics reporter to the
 * verified connected session capabilities and typed RPC command. Lives here
 * rather than in `storageTimeoutDiagnostics.ts` so `connection/storage.ts`
 * never imports `state/*` or creates a circular dependency.
 */
export const startStorageTimeoutDiagnostics = createStorageTimeoutDiagnosticsStarter({
  diagnostics: storageTimeoutDiagnostics,
  presentationsAtom: environmentPresentations.presentationsAtom,
  activeEnvironmentIdAtom,
  initialConfigValueAtom: environmentSession.initialConfigValueAtom,
  sendReport: async (registry, { environmentId, input }) => {
    const result = await serverEnvironment.reportStorageTimeout.run(registry, {
      environmentId,
      input,
    });
    if (result._tag === "Failure") {
      throw squashAtomCommandFailure(result);
    }
    return result.value;
  },
});
