import {
  connectionTransportSecurity,
  isDesktopLocalConnectionId,
  type CompatVerdict,
  type ConnectionTransportSecurityInput,
  type EnvironmentConnectionPresentation,
  type EnvironmentPresentation,
  type PairingAddFailureReason,
} from "@bibcode/client-runtime/connection";

import { formatAccessTimestamp } from "./shared";

/**
 * Toast after an SSH environment is saved. Registration returns before any
 * connection, so it says the environment is connecting; its row shows the
 * real state.
 */
export function describeSshEnvironmentAddedToast(input: {
  readonly label: string;
  readonly updated: boolean;
}): { readonly title: string; readonly description: string } {
  return {
    title: input.updated ? "Environment updated" : "Environment added",
    description: `${input.label} is connecting over SSH.`,
  };
}

/** D16: version strings render as "BiBCode v<serverVersion>". */
export function formatServerVersionLabel(serverVersion: string | null | undefined): string | null {
  const trimmed = serverVersion?.trim() ?? "";
  return trimmed.length > 0 ? `BiBCode v${trimmed}` : null;
}

export type CompatBadge = {
  readonly tone: "warning" | "destructive";
  readonly label: string;
} | null;

export function describeCompatBadge(verdict: CompatVerdict | null): CompatBadge {
  if (verdict === null) return null;
  switch (verdict.kind) {
    case "compatible":
      return null;
    case "legacy":
      return { tone: "warning", label: "Limited compatibility" };
    case "server-too-old":
      return { tone: "destructive", label: "Server update required" };
    case "client-too-old":
      return { tone: "destructive", label: "App update required" };
  }
}

/**
 * Structural input so the helper stays pure and unit-testable without
 * constructing full catalog entries. EnvironmentPresentation satisfies it.
 */
export interface TransportBadgeInput {
  readonly relayManaged: boolean;
  readonly entry: ConnectionTransportSecurityInput;
}

export type TransportBadge =
  | { readonly kind: "e2ee" | "ssh" | "relay"; readonly label: string }
  | { readonly kind: "unencrypted"; readonly label: string; readonly guidance: string };

export function resolveTransportBadge(environment: TransportBadgeInput): TransportBadge | null {
  if (environment.relayManaged) return { kind: "relay", label: "BiBCode Connect" };
  const target = environment.entry.target;
  if (target._tag === "SshConnectionTarget") return { kind: "ssh", label: "SSH tunnel" };
  if (target._tag !== "BearerConnectionTarget") return null;
  const security = connectionTransportSecurity(environment.entry);
  if (security === "local") return null;
  if (security === "e2ee") {
    return { kind: "e2ee", label: "End-to-end encrypted" };
  }
  return {
    kind: "unencrypted",
    label: "Unencrypted",
    guidance: "Re-pair with a new pairing code to secure this connection.",
  };
}

export const ADD_SERVER_FAILURE_REASONS: ReadonlyArray<PairingAddFailureReason> = [
  "unreachable",
  "host-identity-mismatch",
  "pairing-rejected",
  "incompatible",
  "duplicate-storage-identity",
  "local-persistence-failed",
];

export function resolvePairingAddFailureReason(error: unknown): PairingAddFailureReason | null {
  if (error === null || typeof error !== "object") return null;
  if ((error as { _tag?: unknown })._tag !== "PairingAddError") return null;
  const reason = (error as { reason?: unknown }).reason;
  return (ADD_SERVER_FAILURE_REASONS as readonly unknown[]).includes(reason)
    ? (reason as PairingAddFailureReason)
    : null;
}

/**
 * The failure's own sentence, which names the entry or endpoint it is about.
 * Only reasons whose copy is written for a reader use it.
 */
export function resolvePairingAddFailureDetail(error: unknown): string | null {
  if (error === null || typeof error !== "object") return null;
  if ((error as { _tag?: unknown })._tag !== "PairingAddError") return null;
  const detail = (error as { detail?: unknown }).detail;
  if (typeof detail !== "string") return null;
  const trimmed = detail.trim();
  return trimmed.length === 0 ? null : trimmed;
}

export function isLoopbackAcknowledgementRequired(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === "object" &&
    (error as { _tag?: unknown })._tag === "PairingLoopbackAcknowledgementRequiredError"
  );
}

export function describeAddServerFailure(
  reason: PairingAddFailureReason,
  detail: string | null = null,
): {
  readonly title: string;
  readonly detail: string;
} {
  switch (reason) {
    case "unreachable":
      return {
        title: "Server unreachable",
        detail:
          "Could not reach the server at the pairing code's address. Check that the server is running and that this device can reach its network.",
      };
    case "host-identity-mismatch":
      return {
        title: "Host identity changed",
        detail:
          "The server's identity key does not match this pairing code. Generate a fresh pairing code on the server and try again. If the code was already accepted, open the server's client list and revoke the incomplete attempt first.",
      };
    case "pairing-rejected":
      return {
        title: "Pairing rejected",
        detail:
          "The server rejected this pairing code. Codes are single-use and expire. Generate a new one on the server.",
      };
    case "incompatible":
      return {
        title: "Versions incompatible",
        detail:
          "This app and the server cannot talk to each other. Update the older side, then retry.",
      };
    case "duplicate-storage-identity":
      // Name the entry that collided: "which one?" is the only question a
      // reader has here, and it decides whether they reconnect or rename.
      return {
        title: "Server already saved",
        detail:
          detail === null
            ? "A saved server already uses this server's storage identity. Reconnect or adopt the existing entry instead of adding a duplicate."
            : `${detail} Reconnect or adopt the existing entry instead of adding a duplicate.`,
      };
    case "local-persistence-failed":
      return {
        title: "Server could not be saved",
        detail:
          "The server created a client credential, but this app could not save it. Remove any saved local entry, then open the server's client list and revoke the incomplete attempt before generating a new pairing offer.",
      };
  }
}

/**
 * Copy for a rename that did not save. A server removed from another window
 * says so, validation keeps its own sentence, and storage failures stay
 * readable rather than exposing catalog internals.
 */
export function describeRenameServerFailure(error: unknown): string {
  const tag =
    error !== null && typeof error === "object" ? (error as { _tag?: unknown })._tag : undefined;
  if (tag === "EnvironmentNotRegisteredError") {
    return "This server is no longer saved on this device.";
  }
  if (tag === "ConnectionBlockedError") {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.trim().length > 0) {
      return message;
    }
  }
  return "Couldn't save the name on this device. Try again.";
}

/** Accepts bare codes, bibcode deep links, and HTTP(S) pairing URLs. */
export function normalizePairingCodeInput(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (/^[A-Za-z0-9_-]+$/u.test(trimmed)) return trimmed;
  try {
    const url = new URL(trimmed);
    const code = url.searchParams.get("code")?.trim() ?? "";
    return code.length > 0 ? code : null;
  } catch {
    return null;
  }
}

export function countRunningThreadsForEnvironment(
  shells: ReadonlyArray<{
    readonly environmentId: string;
    readonly session?: { readonly status?: string } | null;
  }>,
  environmentId: string,
): number {
  return shells.filter(
    (shell) => shell.environmentId === environmentId && shell.session?.status === "running",
  ).length;
}

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1_000;
const ONE_DAY_MS = 24 * 60 * 60 * 1_000;

export function isSavedBearerEnvironment(
  entry: EnvironmentPresentation["entry"],
  relayManaged: boolean,
): boolean {
  return (
    !relayManaged &&
    entry.target._tag === "BearerConnectionTarget" &&
    !isDesktopLocalConnectionId(entry.target.connectionId)
  );
}

export interface SavedServerConnectionFailure {
  readonly kind: "transient-store-error" | "auth-blocked" | "generic";
  readonly message: string;
  readonly traceId: string | null;
  readonly canRetry: boolean;
  readonly canPairAgainPrimary: boolean;
}

function normalizeTraceId(traceId: string | null | undefined): string | null {
  if (typeof traceId !== "string") return null;
  const trimmed = traceId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function describeSavedServerConnectionFailure(
  connection: Pick<
    EnvironmentConnectionPresentation,
    "phase" | "error" | "traceId" | "reason" | "expiredAt" | "retryable" | "canPairAgain"
  >,
): SavedServerConnectionFailure | null {
  if (
    connection.error === null &&
    (connection.reason === undefined || connection.reason === null)
  ) {
    return null;
  }
  const traceId = normalizeTraceId(connection.traceId);

  if (connection.reason === "store_error") {
    return {
      kind: "transient-store-error",
      message:
        "The host had a temporary storage error checking your credentials. Try again in a moment.",
      traceId,
      canRetry: true,
      canPairAgainPrimary: false,
    };
  }

  if (connection.canPairAgain !== true) {
    return null;
  }

  if (connection.reason === "expired") {
    const expiredAt =
      typeof connection.expiredAt === "string" && !Number.isNaN(Date.parse(connection.expiredAt))
        ? formatAccessTimestamp(connection.expiredAt)
        : null;
    return {
      kind: "auth-blocked",
      message:
        expiredAt !== null
          ? `This device's pairing expired on ${expiredAt}. Pair again to reconnect.`
          : "This device's pairing has expired. Pair again to reconnect.",
      traceId,
      canRetry: false,
      canPairAgainPrimary: true,
    };
  }

  if (connection.reason === "revoked") {
    return {
      kind: "auth-blocked",
      message: "This device's pairing was revoked on the server. Pair again to reconnect.",
      traceId,
      canRetry: false,
      canPairAgainPrimary: true,
    };
  }

  if (connection.reason === "unknown_session") {
    return {
      kind: "auth-blocked",
      message: "The server no longer recognizes this device session. Pair again to reconnect.",
      traceId,
      canRetry: false,
      canPairAgainPrimary: true,
    };
  }

  if (connection.reason === "claim_mismatch") {
    return {
      kind: "auth-blocked",
      message: "This device sent a mismatched session credential. Pair again to reconnect.",
      traceId,
      canRetry: false,
      canPairAgainPrimary: true,
    };
  }

  if (connection.reason !== undefined || connection.canPairAgain === true) {
    return {
      kind: "auth-blocked",
      message: "The server rejected this device's saved credential. Pair again to reconnect.",
      traceId,
      canRetry: false,
      canPairAgainPrimary: connection.canPairAgain ?? true,
    };
  }

  return null;
}

export interface BearerExpiryWarning {
  readonly headline: string;
  readonly message: string;
}

export interface BearerExpiryWarningInput {
  readonly isSavedBearer: boolean;
  readonly expiresAt: string | null | undefined;
  readonly phase: EnvironmentConnectionPresentation["phase"];
  readonly sessionRenewal: boolean | undefined;
  readonly renewalFailed?: boolean | undefined;
  readonly reason?: string | null | undefined;
  readonly nowMs: number;
}

export function describeBearerExpiryWarning(
  input: BearerExpiryWarningInput,
): BearerExpiryWarning | null {
  if (!input.isSavedBearer) return null;
  if (input.reason === "expired") return null;
  if (typeof input.expiresAt !== "string") return null;
  const expiresAtMs = Date.parse(input.expiresAt);
  if (!Number.isFinite(expiresAtMs)) return null;

  const isConnectedAndRenewable =
    input.phase === "connected" && input.sessionRenewal === true && input.renewalFailed !== true;
  if (isConnectedAndRenewable) return null;

  const remainingMs = expiresAtMs - input.nowMs;
  if (remainingMs > SEVEN_DAYS_MS) return null;

  const formattedDate = formatAccessTimestamp(input.expiresAt);
  const connectedRenewalFailed = input.phase === "connected" && input.renewalFailed === true;
  const cannotRenewOnConnected = input.phase === "connected" && input.sessionRenewal !== true;

  if (remainingMs <= 0) {
    return {
      headline: "Expired",
      message: connectedRenewalFailed
        ? `Expired (${formattedDate}). Automatic session renewal failed. Pair again to replace it.`
        : cannotRenewOnConnected
          ? `Expired (${formattedDate}). This server cannot renew sessions automatically, so pair again to stay connected.`
          : `Expired (${formattedDate}). Reconnect to renew if your clock differs, or pair again to replace it.`,
    };
  }

  if (remainingMs < ONE_DAY_MS) {
    return {
      headline: "Expires soon",
      message: connectedRenewalFailed
        ? `Expires soon (${formattedDate}). Automatic session renewal failed. Pair again to replace it.`
        : cannotRenewOnConnected
          ? `Expires soon (${formattedDate}). This server cannot renew sessions automatically, so pair again to replace it.`
          : `Expires soon (${formattedDate}). Reconnect to renew it, or use Pair again to replace it.`,
    };
  }

  const days = Math.floor(remainingMs / ONE_DAY_MS);
  const headline = `Expires in ${days} ${days === 1 ? "day" : "days"}`;
  return {
    headline,
    message: connectedRenewalFailed
      ? `${headline} (${formattedDate}). Automatic session renewal failed. Pair again to replace it.`
      : cannotRenewOnConnected
        ? `${headline} (${formattedDate}). This server cannot renew sessions automatically, so pair again to replace it.`
        : `${headline} (${formattedDate}). Reconnect to renew it, or use Pair again to replace it.`,
  };
}

export interface RePairIdentityConfirmation {
  readonly reason: "host-key-changed" | "legacy-identity-unpinned";
  readonly label: string;
  readonly previousHostKey: string | null;
  readonly nextHostKey: string;
  readonly previousStorageInstanceId: string | null;
  readonly nextStorageInstanceId: string;
}

export function resolveRePairIdentityConfirmation(
  error: unknown,
): RePairIdentityConfirmation | null {
  if (error === null || typeof error !== "object") return null;
  const candidate = error as Record<string, unknown>;
  if (candidate._tag !== "PairingIdentityChangeConfirmationRequiredError") return null;
  const reason = candidate.reason;
  if (reason !== "host-key-changed" && reason !== "legacy-identity-unpinned") return null;
  if (
    typeof candidate.label !== "string" ||
    typeof candidate.nextHostKey !== "string" ||
    typeof candidate.nextStorageInstanceId !== "string"
  ) {
    return null;
  }
  return {
    reason,
    label: candidate.label,
    previousHostKey:
      typeof candidate.previousHostKey === "string" ? candidate.previousHostKey : null,
    nextHostKey: candidate.nextHostKey,
    previousStorageInstanceId:
      typeof candidate.previousStorageInstanceId === "string"
        ? candidate.previousStorageInstanceId
        : null,
    nextStorageInstanceId: candidate.nextStorageInstanceId,
  };
}

export function describeRePairFailure(error: unknown): {
  readonly title: string;
  readonly detail: string;
} {
  const reason = resolvePairingAddFailureReason(error);
  const detail = resolvePairingAddFailureDetail(error);
  if (reason === "host-identity-mismatch") {
    return {
      title: "Different server",
      detail:
        "This pairing code belongs to a different host. Your saved server was left untouched.",
    };
  }
  if (reason !== null) {
    return describeAddServerFailure(reason, detail);
  }
  if (error !== null && typeof error === "object") {
    const candidate = error as { _tag?: unknown; message?: unknown };
    if (
      candidate._tag === "PairingCodeParseError" ||
      candidate._tag === "PairingCodeUnsupportedVersionError"
    ) {
      return {
        title: "Invalid pairing code",
        detail:
          typeof candidate.message === "string" && candidate.message.trim().length > 0
            ? candidate.message
            : "Check the pairing code and try again.",
      };
    }
    if (candidate._tag === "PairingRePairUnsupportedTargetError") {
      return {
        title: "Cannot pair again",
        detail:
          typeof candidate.message === "string" && candidate.message.trim().length > 0
            ? candidate.message
            : "Only saved remote servers paired with a pairing code can be paired again.",
      };
    }
  }
  return {
    title: "Could not pair again",
    detail:
      error instanceof Error && error.message.trim().length > 0
        ? error.message
        : "Could not pair this server again. Check the code and try again.",
  };
}
