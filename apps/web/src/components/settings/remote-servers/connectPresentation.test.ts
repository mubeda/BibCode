import { describe, expect, it } from "vite-plus/test";
import {
  DESKTOP_LOCAL_CONNECTION_ID_PREFIX,
  isDesktopLocalConnectionId,
} from "@bibcode/client-runtime/connection";

import {
  ADD_SERVER_FAILURE_REASONS,
  countRunningThreadsForEnvironment,
  describeAddServerFailure,
  describeBearerExpiryWarning,
  describeRenameServerFailure,
  describeRePairFailure,
  describeSavedServerConnectionFailure,
  describeSshEnvironmentAddedToast,
  isSavedBearerEnvironment,
  resolvePairingAddFailureDetail,
  describeCompatBadge,
  formatServerVersionLabel,
  isLoopbackAcknowledgementRequired,
  normalizePairingCodeInput,
  resolvePairingAddFailureReason,
  resolveTransportBadge,
} from "./connectPresentation";
import { formatAccessTimestamp } from "./shared";

describe("formatServerVersionLabel", () => {
  it("renders the D16 version string and hides unknown versions", () => {
    expect(formatServerVersionLabel("1.4.2")).toBe("BiBCode v1.4.2");
    expect(formatServerVersionLabel("  ")).toBeNull();
    expect(formatServerVersionLabel(null)).toBeNull();
    expect(formatServerVersionLabel(undefined)).toBeNull();
  });
});

describe("describeCompatBadge", () => {
  it("maps every verdict kind to the pinned copy", () => {
    expect(describeCompatBadge(null)).toBeNull();
    expect(describeCompatBadge({ kind: "compatible" })).toBeNull();
    expect(describeCompatBadge({ kind: "legacy" })).toEqual({
      tone: "warning",
      label: "Limited compatibility",
    });
    expect(
      describeCompatBadge({ kind: "server-too-old", serverVersion: 0, minSupported: 1 }),
    ).toEqual({ tone: "destructive", label: "Server update required" });
    expect(
      describeCompatBadge({ kind: "client-too-old", serverMinCompatible: 2, clientVersion: 1 }),
    ).toEqual({ tone: "destructive", label: "App update required" });
  });
});

describe("resolveTransportBadge", () => {
  const bearer = (profile: { readonly _tag: string; readonly hostKey?: string | null } | null) => ({
    relayManaged: false,
    entry: {
      target: { _tag: "BearerConnectionTarget" as const, connectionId: "bearer:x" },
      profile:
        profile === null
          ? ({ _tag: "None" } as const)
          : ({ _tag: "Some", value: profile } as const),
    },
  });

  it("labels relay, ssh, e2ee, and legacy-unencrypted saved servers", () => {
    expect(
      resolveTransportBadge({
        relayManaged: true,
        entry: { target: { _tag: "RelayConnectionTarget" }, profile: { _tag: "None" } },
      }),
    ).toEqual({ kind: "relay", label: "BiBCode Connect" });
    expect(
      resolveTransportBadge({
        relayManaged: false,
        entry: { target: { _tag: "SshConnectionTarget" }, profile: { _tag: "None" } },
      }),
    ).toEqual({ kind: "ssh", label: "SSH tunnel" });
    expect(
      resolveTransportBadge(
        bearer({
          _tag: "BearerConnectionProfile",
          hostKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        }),
      ),
    ).toEqual({ kind: "e2ee", label: "End-to-end encrypted" });
    expect(
      resolveTransportBadge(bearer({ _tag: "BearerConnectionProfile", hostKey: null })),
    ).toEqual({
      kind: "unencrypted",
      label: "Unencrypted",
      guidance: "Re-pair with a new pairing code to secure this connection.",
    });
  });

  it("shows no transport badge for the desktop-managed local (WSL) environment", () => {
    const connectionId = `${DESKTOP_LOCAL_CONNECTION_ID_PREFIX}wsl`;
    expect(isDesktopLocalConnectionId(connectionId)).toBe(true);
    expect(
      resolveTransportBadge({
        relayManaged: false,
        entry: {
          target: { _tag: "BearerConnectionTarget", connectionId },
          profile: { _tag: "None" },
        },
      }),
    ).toBeNull();
  });
});

describe("add-server failure copy", () => {
  it("has copy for every spec-pinned failure reason", () => {
    expect(ADD_SERVER_FAILURE_REASONS).toEqual([
      "unreachable",
      "host-identity-mismatch",
      "pairing-rejected",
      "incompatible",
      "duplicate-storage-identity",
      "local-persistence-failed",
    ]);
    for (const reason of ADD_SERVER_FAILURE_REASONS) {
      const described = describeAddServerFailure(reason);
      expect(described.title.length).toBeGreaterThan(0);
      expect(described.detail.length).toBeGreaterThan(0);
    }
    expect(describeAddServerFailure("pairing-rejected").title).toBe("Pairing rejected");
    expect(describeAddServerFailure("local-persistence-failed").detail).toContain(
      "revoke the incomplete attempt",
    );
    expect(describeAddServerFailure("host-identity-mismatch").detail).toContain(
      "revoke the incomplete attempt",
    );
  });

  it("names the saved entry a duplicate pairing collided with", () => {
    expect(
      describeAddServerFailure("duplicate-storage-identity", "ai-server is already saved.").detail,
    ).toBe(
      "ai-server is already saved. Reconnect or adopt the existing entry instead of adding a duplicate.",
    );
    expect(describeAddServerFailure("duplicate-storage-identity").detail).toContain(
      "already uses this server's storage identity",
    );
  });

  it("reads the detail off a PairingAddError and rejects everything else", () => {
    expect(
      resolvePairingAddFailureDetail({
        _tag: "PairingAddError",
        reason: "duplicate-storage-identity",
        detail: "  ai-server is already saved.  ",
      }),
    ).toBe("ai-server is already saved.");
    expect(
      resolvePairingAddFailureDetail({
        _tag: "PairingAddError",
        reason: "duplicate-storage-identity",
        detail: "   ",
      }),
    ).toBeNull();
    expect(resolvePairingAddFailureDetail({ _tag: "SomethingElse", detail: "nope" })).toBeNull();
    expect(resolvePairingAddFailureDetail(null)).toBeNull();
  });

  it("reads the reason off a PairingAddError and rejects everything else", () => {
    expect(
      resolvePairingAddFailureReason({
        _tag: "PairingAddError",
        reason: "host-identity-mismatch",
        detail: "pinned key changed",
      }),
    ).toBe("host-identity-mismatch");
    expect(resolvePairingAddFailureReason(new Error("boom"))).toBeNull();
    expect(
      resolvePairingAddFailureReason({ _tag: "PairingAddError", reason: "something-else" }),
    ).toBeNull();
    expect(resolvePairingAddFailureReason({ kind: "pairing-rejected" })).toBeNull();
  });

  it("detects the loopback-acknowledgement error by tag", () => {
    expect(
      isLoopbackAcknowledgementRequired({
        _tag: "PairingLoopbackAcknowledgementRequiredError",
        endpoint: "http://127.0.0.1:3773",
      }),
    ).toBe(true);
    expect(
      isLoopbackAcknowledgementRequired({ _tag: "PairingAddError", reason: "unreachable" }),
    ).toBe(false);
    expect(isLoopbackAcknowledgementRequired(new Error("boom"))).toBe(false);
  });
});

describe("normalizePairingCodeInput", () => {
  it("accepts raw codes, deep links, and web pair URLs", () => {
    expect(normalizePairingCodeInput("  abc123-_  ")).toBe("abc123-_");
    expect(normalizePairingCodeInput("bibcode://pair?code=abc123-_")).toBe("abc123-_");
    expect(normalizePairingCodeInput("http://192.168.1.20:3773/pair?code=abc123-_")).toBe(
      "abc123-_",
    );
    expect(normalizePairingCodeInput("")).toBeNull();
    expect(normalizePairingCodeInput("bibcode://pair")).toBeNull();
    expect(normalizePairingCodeInput("http://example.com/other?code=x")).toBe("x");
  });
});

describe("countRunningThreadsForEnvironment", () => {
  it("counts only running sessions belonging to the environment", () => {
    const shells = [
      { environmentId: "env-1", session: { status: "running" } },
      { environmentId: "env-1", session: { status: "idle" } },
      { environmentId: "env-1", session: null },
      { environmentId: "env-2", session: { status: "running" } },
    ];
    expect(countRunningThreadsForEnvironment(shells, "env-1")).toBe(1);
    expect(countRunningThreadsForEnvironment(shells, "env-3")).toBe(0);
  });
});

describe("describeRenameServerFailure", () => {
  it("explains a server removed elsewhere, keeps validation copy, and hides storage internals", () => {
    expect(
      describeRenameServerFailure({
        _tag: "EnvironmentNotRegisteredError",
        environmentId: "env-1",
      }),
    ).toBe("This server is no longer saved on this device.");
    expect(
      describeRenameServerFailure({
        _tag: "ConnectionBlockedError",
        reason: "configuration",
        message: "Enter a name for this server.",
      }),
    ).toBe("Enter a name for this server.");
    expect(
      describeRenameServerFailure({
        _tag: "ConnectionPersistenceError",
        operation: "rename-connection",
        message: "Could not rename connection: IndexedDB aborted",
      }),
    ).toBe("Couldn't save the name on this device. Try again.");
    expect(describeRenameServerFailure(null)).toBe(
      "Couldn't save the name on this device. Try again.",
    );
  });
});

describe("describeSshEnvironmentAddedToast", () => {
  it("says the environment was added and is still connecting", () => {
    expect(describeSshEnvironmentAddedToast({ label: "devbox", updated: false })).toEqual({
      title: "Environment added",
      description: "devbox is connecting over SSH.",
    });
  });

  it("says a saved alias was updated", () => {
    expect(describeSshEnvironmentAddedToast({ label: "GPU box", updated: true })).toEqual({
      title: "Environment updated",
      description: "GPU box is connecting over SSH.",
    });
  });
});

describe("describeSavedServerConnectionFailure", () => {
  it("formats expired reason with formatted expiry date and Copy trace ID", () => {
    const expiredAt = "2026-11-29T12:00:00.000Z";
    const result = describeSavedServerConnectionFailure({
      phase: "error",
      error: "Credential expired",
      traceId: "tr-exp-1",
      reason: "expired",
      expiredAt,
      canPairAgain: true,
    });
    expect(result).toEqual({
      kind: "auth-blocked",
      message: `This device's pairing expired on ${formatAccessTimestamp(expiredAt)}. Pair again to reconnect.`,
      traceId: "tr-exp-1",
      canRetry: false,
      canPairAgainPrimary: true,
    });
  });

  it("maps store_error to a retryable transient notice rather than forcing Pair again", () => {
    const result = describeSavedServerConnectionFailure({
      phase: "reconnecting",
      error: "Temporary storage error",
      traceId: "tr-store-2",
      reason: "store_error",
      retryable: true,
      canPairAgain: false,
    });
    expect(result).toEqual({
      kind: "transient-store-error",
      message:
        "The host had a temporary storage error checking your credentials. Try again in a moment.",
      traceId: "tr-store-2",
      canRetry: true,
      canPairAgainPrimary: false,
    });
  });

  it("maps revoked, unknown_session, claim_mismatch, unknown future reason, and omits blank trace IDs", () => {
    expect(
      describeSavedServerConnectionFailure({
        phase: "error",
        error: "Revoked",
        traceId: "  ",
        reason: "revoked",
        canPairAgain: true,
      }),
    ).toEqual({
      kind: "auth-blocked",
      message: "This device's pairing was revoked on the server. Pair again to reconnect.",
      traceId: null,
      canRetry: false,
      canPairAgainPrimary: true,
    });

    expect(
      describeSavedServerConnectionFailure({
        phase: "error",
        error: "Unknown session",
        traceId: "tr-unk",
        reason: "unknown_session",
        canPairAgain: true,
      })?.message,
    ).toContain("no longer recognizes");

    expect(
      describeSavedServerConnectionFailure({
        phase: "error",
        error: "Claim mismatch",
        traceId: null,
        reason: "claim_mismatch",
        canPairAgain: true,
      })?.message,
    ).toContain("mismatched session credential");

    expect(
      describeSavedServerConnectionFailure({
        phase: "error",
        error: "Future error",
        traceId: null,
        reason: "future_server_reason",
        canPairAgain: true,
      }),
    ).toEqual({
      kind: "auth-blocked",
      message: "The server rejected this device's saved credential. Pair again to reconnect.",
      traceId: null,
      canRetry: false,
      canPairAgainPrimary: true,
    });
  });

  it("keeps generic unauthorized copy when an older server omits reason and traceId", () => {
    expect(
      describeSavedServerConnectionFailure({
        phase: "error",
        error: "The host rejected authentication",
        traceId: null,
        canPairAgain: true,
      }),
    ).toEqual({
      kind: "auth-blocked",
      message: "The server rejected this device's saved credential. Pair again to reconnect.",
      traceId: null,
      canRetry: false,
      canPairAgainPrimary: true,
    });
  });

  it("returns null for non-bearer SSH/Relay/WSL auth errors where canPairAgain is false", () => {
    expect(
      describeSavedServerConnectionFailure({
        phase: "error",
        error: "ssh-box rejected a new pairing credential. Check SSH access and reconnect.",
        traceId: null,
        reason: "unauthorized",
        canPairAgain: false,
      }),
    ).toBeNull();
    expect(
      describeSavedServerConnectionFailure({
        phase: "error",
        error: "Relay token expired",
        traceId: "tr-relay",
        reason: "expired",
        canPairAgain: false,
      }),
    ).toBeNull();
  });
});

describe("describeBearerExpiryWarning", () => {
  const dayMs = 24 * 60 * 60 * 1_000;
  const nowMs = Date.parse("2026-12-01T12:00:00.000Z");

  it("shows warning at exactly 7 days, <7 days, <24h (Expires soon), and clamps past expiry (Expired)", () => {
    const exact7 = describeBearerExpiryWarning({
      isSavedBearer: true,
      expiresAt: new Date(nowMs + 7 * dayMs).toISOString(),
      phase: "offline",
      sessionRenewal: undefined,
      nowMs,
    });
    expect(exact7?.headline).toBe("Expires in 7 days");

    const under1Day = describeBearerExpiryWarning({
      isSavedBearer: true,
      expiresAt: new Date(nowMs + 4 * 60 * 60 * 1_000).toISOString(),
      phase: "offline",
      sessionRenewal: undefined,
      nowMs,
    });
    expect(under1Day?.headline).toBe("Expires soon");

    const pastClockSkew = describeBearerExpiryWarning({
      isSavedBearer: true,
      expiresAt: new Date(nowMs - 2 * dayMs).toISOString(),
      phase: "offline",
      sessionRenewal: undefined,
      nowMs,
    });
    expect(pastClockSkew?.headline).toBe("Expired");
    expect(pastClockSkew?.message).not.toContain("-2");
  });

  it("shows warning when connected to an older server unable to renew, and hides when healthy/renewable or null", () => {
    const connectedNoRenew = describeBearerExpiryWarning({
      isSavedBearer: true,
      expiresAt: new Date(nowMs + 3 * dayMs).toISOString(),
      phase: "connected",
      sessionRenewal: false,
      nowMs,
    });
    expect(connectedNoRenew?.headline).toBe("Expires in 3 days");
    expect(connectedNoRenew?.message).toContain("cannot renew");

    expect(
      describeBearerExpiryWarning({
        isSavedBearer: true,
        expiresAt: new Date(nowMs + 3 * dayMs).toISOString(),
        phase: "connected",
        sessionRenewal: true,
        nowMs,
      }),
    ).toBeNull();

    const connectedRenewalFailed = describeBearerExpiryWarning({
      isSavedBearer: true,
      expiresAt: new Date(nowMs + 3 * dayMs).toISOString(),
      phase: "connected",
      sessionRenewal: true,
      renewalFailed: true,
      nowMs,
    } as Parameters<typeof describeBearerExpiryWarning>[0] & { readonly renewalFailed?: boolean });
    expect(connectedRenewalFailed?.headline).toBe("Expires in 3 days");
    expect(connectedRenewalFailed?.message).toContain("Automatic session renewal failed");
    expect(connectedRenewalFailed?.message).toContain("Pair again");

    expect(
      describeBearerExpiryWarning({
        isSavedBearer: true,
        expiresAt: new Date(nowMs + 8 * dayMs).toISOString(),
        phase: "offline",
        sessionRenewal: undefined,
        nowMs,
      }),
    ).toBeNull();

    expect(
      describeBearerExpiryWarning({
        isSavedBearer: true,
        expiresAt: null,
        phase: "offline",
        sessionRenewal: undefined,
        nowMs,
      }),
    ).toBeNull();

    expect(
      describeBearerExpiryWarning({
        isSavedBearer: false,
        expiresAt: new Date(nowMs + 2 * dayMs).toISOString(),
        phase: "offline",
        sessionRenewal: undefined,
        nowMs,
      }),
    ).toBeNull();
  });
});

describe("isSavedBearerEnvironment and describeRePairFailure", () => {
  it("identifies saved bearer targets and excludes SSH, Relay, and WSL", () => {
    expect(
      isSavedBearerEnvironment(
        {
          target: { _tag: "BearerConnectionTarget", connectionId: "bearer:remote:1" },
          profile: { _tag: "None" },
        } as never,
        false,
      ),
    ).toBe(true);
    expect(
      isSavedBearerEnvironment(
        {
          target: { _tag: "BearerConnectionTarget", connectionId: "local:wsl:Ubuntu" },
          profile: { _tag: "None" },
        } as never,
        false,
      ),
    ).toBe(false);
    expect(
      isSavedBearerEnvironment(
        {
          target: { _tag: "SshConnectionTarget" },
          profile: { _tag: "None" },
        } as never,
        false,
      ),
    ).toBe(false);
    expect(
      isSavedBearerEnvironment(
        {
          target: { _tag: "RelayConnectionTarget" },
          profile: { _tag: "None" },
        } as never,
        true,
      ),
    ).toBe(false);
  });

  it("maps mismatched host during Pair again without suggesting duplicate-entry removal", () => {
    const described = describeRePairFailure({
      _tag: "PairingAddError",
      reason: "host-identity-mismatch",
      detail: "This pairing code belongs to a different host.",
    });
    expect(described).toEqual({
      title: "Different server",
      detail:
        "This pairing code belongs to a different host. Your saved server was left untouched.",
    });
  });
});
