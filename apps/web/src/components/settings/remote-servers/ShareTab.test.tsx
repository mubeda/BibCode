// @vitest-environment happy-dom
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { AuthOrchestrationReadScope, type AdvertisedEndpoint } from "@bibcode/contracts";

import { ConnectedClientListRow, ShareTab } from "./ShareTab";
import {
  endpointDefaultPreferenceKey,
  formatAccessTimestamp,
  selectPairingEndpoint,
} from "./shared";

function endpoint(input: {
  readonly id: string;
  readonly label: string;
  readonly host: string;
  readonly reachability: "loopback" | "lan" | "private-network" | "public";
  readonly isDefault?: boolean;
}): AdvertisedEndpoint {
  return {
    id: input.id,
    label: input.label,
    provider: { id: "desktop-core", label: "Desktop", kind: "core", isAddon: false },
    httpBaseUrl: `http://${input.host}:3773/`,
    wsBaseUrl: `ws://${input.host}:3773/`,
    reachability: input.reachability,
    compatibility: { hostedHttpsApp: "mixed-content-blocked", desktopApp: "compatible" },
    source: "desktop-core",
    status: "available",
    ...(input.isDefault === undefined ? {} : { isDefault: input.isDefault }),
  };
}

describe("ShareTab", () => {
  it("exports the moved share-side settings surface", () => {
    expect(typeof ShareTab).toBe("function");
  });

  it("selects an RFC1918 default but never auto-selects a public-only endpoint", () => {
    const lan = endpoint({
      id: "desktop-network:192.168.1.20:3773",
      label: "Local network",
      host: "192.168.1.20",
      reachability: "lan",
      isDefault: true,
    });
    const publicEndpoint = endpoint({
      id: "desktop-network:8.8.8.8:3773",
      label: "Public address",
      host: "8.8.8.8",
      reachability: "public",
      isDefault: false,
    });

    expect(selectPairingEndpoint([lan, publicEndpoint])).toBe(lan);
    expect(selectPairingEndpoint([publicEndpoint])).toBeNull();
    expect(
      selectPairingEndpoint([publicEndpoint], endpointDefaultPreferenceKey(publicEndpoint)),
    ).toBe(publicEndpoint);
  });

  it("ignores a public endpoint that incorrectly claims to be default", () => {
    const publicEndpoint = endpoint({
      id: "desktop-network:8.8.4.4:3773",
      label: "Public address",
      host: "8.8.4.4",
      reachability: "public",
      isDefault: true,
    });

    expect(selectPairingEndpoint([publicEndpoint])).toBeNull();
  });

  it("renders each paired client's formatted expiresAt date", () => {
    const expiresAt = "2026-12-28T16:30:00.000Z";
    const markup = renderToStaticMarkup(
      <ConnectedClientListRow
        clientSession={{
          sessionId: "sess-1" as never,
          subject: "paired-laptop",
          scopes: [AuthOrchestrationReadScope],
          method: "bearer-access-token",
          client: { deviceType: "desktop", label: "Work Laptop", os: "macOS" },
          issuedAt: "2026-11-28T16:30:00.000Z",
          expiresAt,
          lastConnectedAt: "2026-12-01T12:00:00.000Z",
          connected: true,
          current: false,
        }}
        revokingClientSessionId={null}
        onRevokeSession={vi.fn()}
      />,
    );

    expect(markup).toContain("Work Laptop");
    expect(markup).toContain(`Expires ${formatAccessTimestamp(expiresAt)}`);
  });
});
