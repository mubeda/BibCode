import * as Schema from "effect/Schema";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";

import { AuthSessionId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { RemotePairingReach } from "./remotePairing.ts";

/**
 * Declares the server's overall authentication posture.
 *
 * This is a high-level policy label that tells clients how the environment is
 * expected to be accessed, not a transport detail and not an exhaustive list
 * of every accepted credential.
 *
 * Typical usage:
 * - rendered in auth/pairing UI so the user understands what kind of
 *   environment they are connecting to
 * - used by clients to decide whether silent desktop bootstrap is expected or
 *   whether an explicit pairing flow should be shown
 *
 * Meanings:
 * - `desktop-managed-local`: local desktop-managed environment with narrow
 *   trusted bootstrap, intended to avoid login prompts on the same machine
 * - `loopback-browser`: standalone local server intended for browser pairing on
 *   the same machine
 * - `remote-reachable`: environment intended to be reached from other devices
 *   or networks, where explicit pairing/auth is expected
 * - `unsafe-no-auth`: intentionally unauthenticated mode; this is an explicit
 *   unsafe escape hatch, not a normal deployment mode
 */
export const ServerAuthPolicy = Schema.Literals([
  "desktop-managed-local",
  "loopback-browser",
  "remote-reachable",
  "unsafe-no-auth",
]);
export type ServerAuthPolicy = typeof ServerAuthPolicy.Type;

/**
 * A credential type that can be exchanged for a real authenticated session.
 *
 * Bootstrap methods are for establishing trust at the start of a connection or
 * pairing flow. They are not the long-lived credential used for ordinary
 * authenticated HTTP / WebSocket traffic after pairing succeeds.
 *
 * Current methods:
 * - `desktop-bootstrap`: a trusted local desktop handoff, used so the desktop
 *   shell can pair the renderer without a login screen
 * - `one-time-token`: a short-lived pairing token, suitable for manual pairing
 *   flows such as `/pair?token=...`
 */
export const ServerAuthBootstrapMethod = Schema.Literals(["desktop-bootstrap", "one-time-token"]);
export type ServerAuthBootstrapMethod = typeof ServerAuthBootstrapMethod.Type;

/**
 * A credential type accepted for steady-state authenticated requests after a
 * client has already paired.
 *
 * These methods are used by the server-wide auth layer for privileged HTTP and
 * WebSocket access. They are distinct from bootstrap methods so clients can
 * reason clearly about "pair first, then use session auth".
 *
 * Current methods:
 * - `browser-session-cookie`: cookie-backed browser session, used by the web
 *   app after bootstrap/pairing
 * - `bearer-access-token`: scoped token suitable for non-cookie or
 *   non-browser clients
 * - `dpop-access-token`: scoped proof-of-possession token used by managed
 *   relay connections
 */
export const ServerAuthSessionMethod = Schema.Literals([
  "browser-session-cookie",
  "bearer-access-token",
  "dpop-access-token",
]);
export type ServerAuthSessionMethod = typeof ServerAuthSessionMethod.Type;

export const AuthOrchestrationReadScope = "orchestration:read" as const;
export const AuthOrchestrationOperateScope = "orchestration:operate" as const;
export const AuthTerminalOperateScope = "terminal:operate" as const;
export const AuthReviewWriteScope = "review:write" as const;
export const AuthAccessReadScope = "access:read" as const;
export const AuthAccessWriteScope = "access:write" as const;
export const AuthRelayReadScope = "relay:read" as const;
export const AuthRelayWriteScope = "relay:write" as const;
/** Only `server.downloadDiagnosticLogs`; `orchestration:read` covers it too (#202). */
export const AuthDiagnosticsReadScope = "diagnostics:read" as const;
export const AuthEnvironmentScope = Schema.Literals([
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  AuthReviewWriteScope,
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthRelayReadScope,
  AuthRelayWriteScope,
  AuthDiagnosticsReadScope,
]);
export type AuthEnvironmentScope = typeof AuthEnvironmentScope.Type;
export const AuthEnvironmentScopes = Schema.Array(AuthEnvironmentScope);
export type AuthEnvironmentScopes = typeof AuthEnvironmentScopes.Type;

export const AuthStandardClientScopes = [
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  AuthReviewWriteScope,
  AuthRelayReadScope,
] as const;
export const AuthAdministrativeScopes = [
  ...AuthStandardClientScopes,
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthRelayWriteScope,
] as const;

export const AuthTokenExchangeGrantType =
  "urn:ietf:params:oauth:grant-type:token-exchange" as const;
export const AuthAccessTokenType = "urn:ietf:params:oauth:token-type:access_token" as const;
export const AuthEnvironmentBootstrapTokenType =
  "urn:bibcode:params:oauth:token-type:environment-bootstrap" as const;

/**
 * Server-advertised auth capabilities for a specific execution environment.
 *
 * Clients should treat this as the authoritative description of how that
 * environment expects to be paired and how authenticated requests should be
 * made afterward.
 *
 * Field meanings:
 * - `policy`: high-level auth posture for the environment
 * - `bootstrapMethods`: pairing/bootstrap methods the server is currently
 *   willing to accept
 * - `sessionMethods`: authenticated request/session methods the server supports
 *   once pairing is complete
 * - `sessionCookieName`: cookie name clients should expect when
 *   `browser-session-cookie` is in use
 *
 * This descriptor is intentionally capability-oriented. It lets clients choose
 * the right UX without embedding server-specific auth logic or assuming a
 * single access method.
 */
export const ServerAuthDescriptor = Schema.Struct({
  policy: ServerAuthPolicy,
  bootstrapMethods: Schema.Array(ServerAuthBootstrapMethod),
  sessionMethods: Schema.Array(ServerAuthSessionMethod),
  sessionCookieName: TrimmedNonEmptyString,
});
export type ServerAuthDescriptor = typeof ServerAuthDescriptor.Type;

export const AuthBrowserSessionRequest = Schema.Struct({
  credential: TrimmedNonEmptyString,
});
export type AuthBrowserSessionRequest = typeof AuthBrowserSessionRequest.Type;

export const AuthBrowserSessionResult = Schema.Struct({
  authenticated: Schema.Literal(true),
  scopes: AuthEnvironmentScopes,
  sessionMethod: ServerAuthSessionMethod,
  expiresAt: Schema.DateTimeUtc,
});
export type AuthBrowserSessionResult = typeof AuthBrowserSessionResult.Type;

export const AuthClientMetadataDeviceType = Schema.Literals([
  "desktop",
  "mobile",
  "tablet",
  "bot",
  "unknown",
]);
export type AuthClientMetadataDeviceType = typeof AuthClientMetadataDeviceType.Type;

export const AuthClientPresentationMetadata = Schema.Struct({
  label: Schema.optionalKey(TrimmedNonEmptyString),
  deviceType: Schema.optionalKey(AuthClientMetadataDeviceType),
  os: Schema.optionalKey(TrimmedNonEmptyString),
});
export type AuthClientPresentationMetadata = typeof AuthClientPresentationMetadata.Type;

export const AuthTokenExchangeRequest = Schema.Struct({
  grant_type: Schema.Literal(AuthTokenExchangeGrantType),
  subject_token: TrimmedNonEmptyString,
  subject_token_type: Schema.Literal(AuthEnvironmentBootstrapTokenType),
  requested_token_type: Schema.Literal(AuthAccessTokenType),
  scope: Schema.optionalKey(TrimmedNonEmptyString),
  client_label: Schema.optionalKey(TrimmedNonEmptyString),
  client_device_type: Schema.optionalKey(AuthClientMetadataDeviceType),
  client_os: Schema.optionalKey(TrimmedNonEmptyString),
}).pipe(HttpApiSchema.asFormUrlEncoded());
export type AuthTokenExchangeRequest = typeof AuthTokenExchangeRequest.Type;

export const AuthAccessTokenResult = Schema.Struct({
  access_token: TrimmedNonEmptyString,
  issued_token_type: Schema.Literal(AuthAccessTokenType),
  token_type: Schema.Literals(["Bearer", "DPoP"]),
  expires_in: Schema.Finite,
  scope: TrimmedNonEmptyString,
});
export type AuthAccessTokenResult = typeof AuthAccessTokenResult.Type;

export const AuthWebSocketTicketResult = Schema.Struct({
  ticket: TrimmedNonEmptyString,
  expiresAt: Schema.DateTimeUtc,
});
export type AuthWebSocketTicketResult = typeof AuthWebSocketTicketResult.Type;

export const AuthPairingCredentialResult = Schema.Struct({
  id: TrimmedNonEmptyString,
  credential: TrimmedNonEmptyString,
  label: Schema.optionalKey(TrimmedNonEmptyString),
  expiresAt: Schema.DateTimeUtc,
});
export type AuthPairingCredentialResult = typeof AuthPairingCredentialResult.Type;

export const AuthPairingOfferResult = Schema.Struct({
  id: TrimmedNonEmptyString,
  code: TrimmedNonEmptyString,
  reach: RemotePairingReach,
  endpoint: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  expiresAt: Schema.DateTimeUtc,
});
export type AuthPairingOfferResult = typeof AuthPairingOfferResult.Type;

export const AuthShareStateResult = Schema.Struct({
  desiredExposure: Schema.Literals(["wide", "loopback"]),
  offHostGrantCount: Schema.Finite,
  legacyGrantCount: Schema.Finite,
});
export type AuthShareStateResult = typeof AuthShareStateResult.Type;

export const AuthPairingLink = Schema.Struct({
  id: TrimmedNonEmptyString,
  credential: TrimmedNonEmptyString,
  scopes: AuthEnvironmentScopes,
  subject: TrimmedNonEmptyString,
  label: Schema.optionalKey(TrimmedNonEmptyString),
  createdAt: Schema.DateTimeUtc,
  expiresAt: Schema.DateTimeUtc,
  reach: Schema.optionalKey(RemotePairingReach),
});
export type AuthPairingLink = typeof AuthPairingLink.Type;

export const AuthClientMetadata = Schema.Struct({
  label: Schema.optionalKey(TrimmedNonEmptyString),
  ipAddress: Schema.optionalKey(TrimmedNonEmptyString),
  userAgent: Schema.optionalKey(TrimmedNonEmptyString),
  deviceType: AuthClientMetadataDeviceType,
  os: Schema.optionalKey(TrimmedNonEmptyString),
  browser: Schema.optionalKey(TrimmedNonEmptyString),
});
export type AuthClientMetadata = typeof AuthClientMetadata.Type;

export const AuthClientSession = Schema.Struct({
  sessionId: AuthSessionId,
  subject: TrimmedNonEmptyString,
  scopes: AuthEnvironmentScopes,
  method: ServerAuthSessionMethod,
  client: AuthClientMetadata,
  issuedAt: Schema.DateTimeUtc,
  expiresAt: Schema.DateTimeUtc,
  lastConnectedAt: Schema.NullOr(Schema.DateTimeUtc),
  connected: Schema.Boolean,
  current: Schema.Boolean,
  reach: Schema.optionalKey(RemotePairingReach),
  /** An outside agent's access ceiling (`mcp-client` sessions only; #139, slice X1). */
  mcpAccess: Schema.optionalKey(TrimmedNonEmptyString),
  /** Set while a person has taken the agent over: the level Hand back restores. */
  mcpAccessHandBack: Schema.optionalKey(TrimmedNonEmptyString),
  /** The `<origin>/mcp` a remote OAuth grant is bound to (#139, slice R). */
  mcpResource: Schema.optionalKey(TrimmedNonEmptyString),
  /**
   * The named client this outside agent's session is a run of (`bibcode mcp --client`, #280):
   * it keeps its retries, panels and webhook pairing across runs. `name` is the agent's text.
   */
  mcpNamedClient: Schema.optionalKey(
    Schema.Struct({ id: TrimmedNonEmptyString, name: Schema.String }),
  ),
});
export type AuthClientSession = typeof AuthClientSession.Type;

/**
 * A remote AI tool's request to connect over HTTPS, waiting for a person (#139, slice R).
 * `clientName` is the tool's own, untrusted, text; `code` is what its sign-in page shows.
 */
export const AuthPendingMcpAuthorization = Schema.Struct({
  id: TrimmedNonEmptyString,
  code: TrimmedNonEmptyString,
  clientName: Schema.String,
  redirectHost: Schema.String,
  /** It returns to this computer only, so approving it is safe only if you just started it. */
  redirectIsLoopback: Schema.Boolean,
  origin: TrimmedNonEmptyString,
  scopes: AuthEnvironmentScopes,
  createdAt: Schema.DateTimeUtc,
  expiresAt: Schema.DateTimeUtc,
});
export type AuthPendingMcpAuthorization = typeof AuthPendingMcpAuthorization.Type;

/**
 * A named MCP client not yet ended (`bibcode mcp --client`, #324). One with no live session in
 * `clientSessions` is idle: Settings lists it so a person can revoke it. `name` is the agent's
 * text.
 */
export const AuthMcpNamedClient = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: Schema.String,
  createdAt: Schema.DateTimeUtc,
});
export type AuthMcpNamedClient = typeof AuthMcpNamedClient.Type;

export const AuthAccessSnapshot = Schema.Struct({
  pairingLinks: Schema.Array(AuthPairingLink),
  clientSessions: Schema.Array(AuthClientSession),
  /** Remote MCP requests to connect (slice R). Absent from servers that predate them. */
  pendingMcpAuthorizations: Schema.optionalKey(Schema.Array(AuthPendingMcpAuthorization)),
  /** Named MCP clients not yet ended (#324). Absent from servers that predate them. */
  mcpNamedClients: Schema.optionalKey(Schema.Array(AuthMcpNamedClient)),
});
export type AuthAccessSnapshot = typeof AuthAccessSnapshot.Type;

export const AuthAccessStreamSnapshotEvent = Schema.Struct({
  version: Schema.Literal(1),
  revision: Schema.Finite,
  type: Schema.Literal("snapshot"),
  payload: AuthAccessSnapshot,
});
export type AuthAccessStreamSnapshotEvent = typeof AuthAccessStreamSnapshotEvent.Type;

export const AuthAccessStreamPairingLinkUpsertedEvent = Schema.Struct({
  version: Schema.Literal(1),
  revision: Schema.Finite,
  type: Schema.Literal("pairingLinkUpserted"),
  payload: AuthPairingLink,
});
export type AuthAccessStreamPairingLinkUpsertedEvent =
  typeof AuthAccessStreamPairingLinkUpsertedEvent.Type;

export const AuthAccessStreamPairingLinkRemovedEvent = Schema.Struct({
  version: Schema.Literal(1),
  revision: Schema.Finite,
  type: Schema.Literal("pairingLinkRemoved"),
  payload: Schema.Struct({
    id: TrimmedNonEmptyString,
  }),
});
export type AuthAccessStreamPairingLinkRemovedEvent =
  typeof AuthAccessStreamPairingLinkRemovedEvent.Type;

export class AuthAccessStreamError extends Schema.TaggedError<AuthAccessStreamError>()(
  "AuthAccessStreamError",
  {
    message: Schema.String,
  },
) {}

export class EnvironmentAuthorizationError extends Schema.TaggedError<EnvironmentAuthorizationError>()(
  "EnvironmentAuthorizationError",
  {
    message: Schema.String,
    requiredScope: AuthEnvironmentScope,
  },
) {}

export class UpdateMaintenanceActiveError extends Schema.TaggedError<UpdateMaintenanceActiveError>()(
  "UpdateMaintenanceActiveError",
  {
    message: Schema.String,
  },
) {}

export const EnvironmentRpcError = Schema.Union([
  EnvironmentAuthorizationError,
  UpdateMaintenanceActiveError,
]);

export const AuthAccessStreamClientUpsertedEvent = Schema.Struct({
  version: Schema.Literal(1),
  revision: Schema.Finite,
  type: Schema.Literal("clientUpserted"),
  payload: AuthClientSession,
});
export type AuthAccessStreamClientUpsertedEvent = typeof AuthAccessStreamClientUpsertedEvent.Type;

export const AuthAccessStreamClientRemovedEvent = Schema.Struct({
  version: Schema.Literal(1),
  revision: Schema.Finite,
  type: Schema.Literal("clientRemoved"),
  payload: Schema.Struct({
    sessionId: AuthSessionId,
  }),
});
export type AuthAccessStreamClientRemovedEvent = typeof AuthAccessStreamClientRemovedEvent.Type;

export const AuthAccessStreamEvent = Schema.Union([
  AuthAccessStreamSnapshotEvent,
  AuthAccessStreamPairingLinkUpsertedEvent,
  AuthAccessStreamPairingLinkRemovedEvent,
  AuthAccessStreamClientUpsertedEvent,
  AuthAccessStreamClientRemovedEvent,
]);
export type AuthAccessStreamEvent = typeof AuthAccessStreamEvent.Type;

export const AuthRevokePairingLinkInput = Schema.Struct({
  id: TrimmedNonEmptyString,
});
export type AuthRevokePairingLinkInput = typeof AuthRevokePairingLinkInput.Type;

export const AuthRevokeClientSessionInput = Schema.Struct({
  /** A session, or a named MCP client's id (`nc_…`) to end that identity with no run live (#324). */
  sessionId: AuthSessionId,
  /**
   * **Stop** an outside agent (#139, slice X1): also interrupt each running turn whose latest
   * user message it sent. A plain revocation interrupts nothing.
   */
  interruptTurns: Schema.optionalKey(Schema.Boolean),
});
export type AuthRevokeClientSessionInput = typeof AuthRevokeClientSessionInput.Type;

/** The MCP access levels, lowest first. */
export const AuthMcpAccessLevel = Schema.Literals([
  "read-only",
  "approval-required",
  "auto-accept-edits",
  "full-access",
]);
export type AuthMcpAccessLevel = typeof AuthMcpAccessLevel.Type;

/**
 * **Take over** (`read-only`) and **Hand back** (the level Take over replaced, and nothing
 * else) for an outside agent's session (#139, slice X1).
 */
export const AuthSetMcpAccessInput = Schema.Struct({
  sessionId: AuthSessionId,
  access: AuthMcpAccessLevel,
});
export type AuthSetMcpAccessInput = typeof AuthSetMcpAccessInput.Type;

/**
 * **Approve** a remote AI tool's request to connect (#139, slice R): at `access`, at most the
 * environment's Agents may, with terminals only when it asked for them and they are allowed.
 */
export const AuthApproveMcpAuthorizationInput = Schema.Struct({
  id: TrimmedNonEmptyString,
  access: AuthMcpAccessLevel,
  terminals: Schema.optionalKey(Schema.Boolean),
});
export type AuthApproveMcpAuthorizationInput = typeof AuthApproveMcpAuthorizationInput.Type;

/** **Deny** a remote AI tool's request to connect (#139, slice R). */
export const AuthDenyMcpAuthorizationInput = Schema.Struct({
  id: TrimmedNonEmptyString,
});
export type AuthDenyMcpAuthorizationInput = typeof AuthDenyMcpAuthorizationInput.Type;

export const AuthCreatePairingCredentialInput = Schema.Struct({
  label: Schema.optionalKey(TrimmedNonEmptyString),
  scopes: Schema.optionalKey(AuthEnvironmentScopes),
});
export type AuthCreatePairingCredentialInput = typeof AuthCreatePairingCredentialInput.Type;

export const AuthCreatePairingOfferInput = Schema.Struct({
  name: TrimmedNonEmptyString,
  endpoint: TrimmedNonEmptyString,
  reach: RemotePairingReach,
  label: Schema.optionalKey(TrimmedNonEmptyString),
  scopes: Schema.optionalKey(AuthEnvironmentScopes),
});
export type AuthCreatePairingOfferInput = typeof AuthCreatePairingOfferInput.Type;

export const AuthCancelPairingOfferInput = Schema.Struct({
  idempotencyKey: TrimmedNonEmptyString,
});
export type AuthCancelPairingOfferInput = typeof AuthCancelPairingOfferInput.Type;

export const AuthSessionState = Schema.Struct({
  authenticated: Schema.Boolean,
  auth: ServerAuthDescriptor,
  scopes: Schema.optionalKey(AuthEnvironmentScopes),
  sessionMethod: Schema.optionalKey(ServerAuthSessionMethod),
  expiresAt: Schema.optionalKey(Schema.DateTimeUtc),
});
export type AuthSessionState = typeof AuthSessionState.Type;

export const AuthSessionRenewalErrorReason = Schema.Literals([
  "ineligible",
  "not-ready",
  "invalid-replacement",
  "store-error",
]);
export type AuthSessionRenewalErrorReason = typeof AuthSessionRenewalErrorReason.Type;

export class AuthSessionRenewalError extends Schema.TaggedError<AuthSessionRenewalError>()(
  "AuthSessionRenewalError",
  {
    reason: AuthSessionRenewalErrorReason,
    message: Schema.String,
  },
) {}

export const AuthRenewSessionResult = Schema.Struct({
  replacementSessionId: AuthSessionId,
  credential: TrimmedNonEmptyString,
  expiresAt: Schema.DateTimeUtc,
});
export type AuthRenewSessionResult = typeof AuthRenewSessionResult.Type;

export const AuthConfirmSessionRenewalInput = Schema.Struct({
  replacementSessionId: AuthSessionId,
});
export type AuthConfirmSessionRenewalInput = typeof AuthConfirmSessionRenewalInput.Type;
