import { WS_METHODS } from "@bibcode/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { RpcClientError } from "effect/rpc/RpcClientError";

const isRpcClientError = Schema.is(RpcClientError);

import * as Persistence from "../platform/persistence.ts";
import {
  BearerConnectionCredential,
  type ConnectionCatalogEntry,
} from "./catalog.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import {
  ConnectionTransientError,
  type ConnectionAttemptError,
  type ConnectionAttemptStage,
  type PreparedConnection,
} from "./model.ts";
import { isDesktopLocalConnectionId } from "./presentation.ts";
import * as ConnectionProfileStore from "./profileStore.ts";
import * as ConnectionResolver from "./resolver.ts";
import * as RpcSession from "../rpc/session.ts";
import { verifyPreparedStorageIdentity } from "./storageIdentity.ts";

const SLIDING_RENEWAL_WINDOW_MS = 15 * 24 * 60 * 60 * 1_000;

export type ConnectionDriverProgress =
  | {
      readonly stage: "preparing";
    }
  | {
      readonly stage: Exclude<ConnectionAttemptStage, "preparing">;
      readonly prepared: PreparedConnection;
      /**
       * From `configuring` on: the session consumers may use before it is verified
       * (see `makeVerifiedSessionGate`); the lease returns the same object.
       */
      readonly session?: RpcSession.RpcSession;
    };

export interface EnvironmentConnectionLease {
  readonly prepared: PreparedConnection;
  readonly session: RpcSession.RpcSession;
  readonly expiresAt?: string | null;
  readonly renewalFailed?: boolean;
  /**
   * Releases what the session held back while unverified. The supervisor runs it once
   * it reports the connection connected, so held data meets a connected environment.
   */
  readonly open?: Effect.Effect<void>;
}

export class ConnectionDriver extends Context.Service<
  ConnectionDriver,
  {
    readonly connect: (
      entry: ConnectionCatalogEntry,
      reportProgress: (progress: ConnectionDriverProgress) => Effect.Effect<void>,
    ) => Effect.Effect<EnvironmentConnectionLease, ConnectionAttemptError, Scope.Scope>;
  }
>()("@bibcode/client-runtime/connection/driver/ConnectionDriver") {}

export const make = Effect.gen(function* () {
  const resolver = yield* ConnectionResolver.ConnectionResolver;
  const sessions = yield* RpcSession.RpcSessionFactory;
  const identities = yield* Persistence.AcceptedStorageIdentityStore;
  const credentialStoreOption = yield* Effect.serviceOption(
    ConnectionCredentialStore.ConnectionCredentialStore,
  );
  const profileStoreOption = yield* Effect.serviceOption(
    ConnectionProfileStore.ConnectionProfileStore,
  );

  const syncProfileExpiresAt = (
    connectionId: string,
    expectedToken: string,
    expiresAt: string | null,
  ) =>
    Option.isNone(profileStoreOption) || expiresAt === null
      ? Effect.void
      : profileStoreOption.value
          .compareAndSwapExpiresAt(connectionId, expectedToken, expiresAt)
          .pipe(Effect.ignore);

  const connect = Effect.fn("ConnectionDriver.connect")(function* (
    entry: ConnectionCatalogEntry,
    reportProgress: (progress: ConnectionDriverProgress) => Effect.Effect<void>,
  ) {
    const target = entry.target;
    yield* Effect.annotateCurrentSpan({
      "connection.environment.id": target.environmentId,
      "connection.target.kind": target._tag,
    });
    yield* reportProgress({ stage: "preparing" });
    const prepared = yield* resolver.prepare(entry);
    yield* verifyPreparedStorageIdentity(prepared).pipe(
      Effect.provideService(Persistence.AcceptedStorageIdentityStore, identities),
    );
    yield* reportProgress({ stage: "opening", prepared });
    const established = yield* sessions.connect(prepared);
    yield* established.connected;
    const authenticated = yield* established.e2eeAuthenticated;
    const authenticatedSlot = yield* established.authenticatedSlot;

    const isSavedRemoteBearer =
      prepared.target._tag === "BearerConnectionTarget" &&
      !isDesktopLocalConnectionId(prepared.target.connectionId) &&
      prepared.e2ee !== null &&
      prepared.e2ee.auth.kind === "bearer";
    const authenticatedViaFallbackSlot =
      prepared.e2ee !== null &&
      prepared.e2ee.fallbackBearerCredential !== undefined &&
      authenticatedSlot === "fallback";
    const authenticatedViaStagedSlot =
      prepared.e2ee !== null &&
      prepared.e2ee.fallbackBearerCredential !== undefined &&
      authenticatedSlot === "primary";
    const authenticatedCredential =
      prepared.e2ee !== null && prepared.e2ee.auth.kind === "bearer"
        ? authenticatedViaFallbackSlot
          ? prepared.e2ee.fallbackBearerCredential!
          : prepared.e2ee.auth.credential
        : null;

    // Promote a staged renewal token only when the staged token itself authenticated,
    // or backfill `expiresAt` on the active slot (preserving any staged token).
    let effectiveExpiresAt: string | null | undefined = authenticated?.expiresAt;
    if (
      prepared.target._tag === "BearerConnectionTarget" &&
      authenticatedCredential !== null &&
      Option.isSome(credentialStoreOption)
    ) {
      const connectionId = prepared.target.connectionId;
      const credentialStore = credentialStoreOption.value;
      if (authenticatedViaStagedSlot) {
        yield* credentialStore
          .compareAndSwapCredential(
            connectionId,
            (current) =>
              current._tag === "BearerConnectionCredential" &&
              current.stagedBearerToken === authenticatedCredential,
            (current) => {
              const promotedExpiry =
                authenticated?.expiresAt ??
                (current._tag === "BearerConnectionCredential"
                  ? (current.stagedExpiresAt ?? current.expiresAt)
                  : null);
              return new BearerConnectionCredential({
                token: authenticatedCredential,
                expiresAt: promotedExpiry,
              });
            },
          )
          .pipe(Effect.ignore);
        const promoted = yield* credentialStore.get(connectionId).pipe(Effect.option);
        if (
          Option.isSome(promoted) &&
          Option.isSome(promoted.value) &&
          promoted.value.value._tag === "BearerConnectionCredential" &&
          promoted.value.value.token === authenticatedCredential
        ) {
          effectiveExpiresAt = promoted.value.value.expiresAt;
          yield* syncProfileExpiresAt(
            connectionId,
            authenticatedCredential,
            promoted.value.value.expiresAt,
          );
        }
      } else if (authenticated?.expiresAt !== undefined) {
        const nextExpiresAt = authenticated.expiresAt;
        yield* credentialStore
          .compareAndSwapCredential(
            connectionId,
            (current) =>
              current._tag === "BearerConnectionCredential" &&
              current.token === authenticatedCredential &&
              current.expiresAt !== nextExpiresAt,
            (current) =>
              new BearerConnectionCredential({
                token: current.token,
                expiresAt: nextExpiresAt,
                ...(current._tag === "BearerConnectionCredential" &&
                current.stagedBearerToken !== undefined
                  ? { stagedBearerToken: current.stagedBearerToken }
                  : {}),
                ...(current._tag === "BearerConnectionCredential" &&
                current.stagedExpiresAt !== undefined
                  ? { stagedExpiresAt: current.stagedExpiresAt }
                  : {}),
              }),
          )
          .pipe(Effect.ignore);
        yield* syncProfileExpiresAt(connectionId, authenticatedCredential, nextExpiresAt);
      }
    }

    let shouldDeferConfiguring = false;
    if (
      isSavedRemoteBearer &&
      authenticatedCredential !== null &&
      Option.isSome(credentialStoreOption)
    ) {
      const saved = yield* credentialStoreOption.value
        .get(prepared.target.connectionId)
        .pipe(Effect.option);
      const currentCredential =
        Option.isSome(saved) &&
        Option.isSome(saved.value) &&
        saved.value.value._tag === "BearerConnectionCredential"
          ? saved.value.value
          : null;
      if (
        currentCredential !== null &&
        currentCredential.token === authenticatedCredential &&
        currentCredential.stagedBearerToken === undefined
      ) {
        const expiresAtIso = authenticated?.expiresAt ?? currentCredential.expiresAt;
        const expiresAtMs = expiresAtIso !== null ? Date.parse(expiresAtIso) : Number.NaN;
        const nowMs = yield* Clock.currentTimeMillis;
        shouldDeferConfiguring =
          expiresAtIso === null ||
          (Number.isFinite(expiresAtMs) && expiresAtMs - nowMs < SLIDING_RENEWAL_WINDOW_MS);
      }
    }

    // Consumers get the session now and send their read subscriptions alongside the
    // config request instead of a round trip after it; the gate holds their data, and
    // every other call, until the config's identity check below passes. When sliding
    // renewal may run, defer publishing `configuring` / `gate.session` until after
    // identity verification and renewal so zero subscriptions leave on a closing socket.
    const gate = yield* RpcSession.makeVerifiedSessionGate(established);
    // An attempt that ends unverified, or a lease that closes, fails whatever is held.
    yield* Effect.addFinalizer(() => gate.close);
    if (!shouldDeferConfiguring) {
      yield* reportProgress({ stage: "configuring", prepared, session: gate.session });
    }
    let renewalFailed = false;
    yield* Effect.gen(function* () {
      yield* established.ready;
      const initialConfig = yield* established.initialConfig;
      yield* verifyPreparedStorageIdentity(prepared, initialConfig.environment).pipe(
        Effect.provideService(Persistence.AcceptedStorageIdentityStore, identities),
      );

      // Two-phase sliding renewal runs right after authentication & identity
      // verification, before releasing consumer subscriptions / mutations.
      if (
        isSavedRemoteBearer &&
        authenticatedCredential !== null &&
        initialConfig.environment.capabilities.sessionRenewal === true &&
        Option.isSome(credentialStoreOption)
      ) {
        const connectionId = prepared.target.connectionId;
        const credentialStore = credentialStoreOption.value;
        const saved = yield* credentialStore.get(connectionId).pipe(Effect.option);
        const currentCredential =
          Option.isSome(saved) &&
          Option.isSome(saved.value) &&
          saved.value.value._tag === "BearerConnectionCredential"
            ? saved.value.value
            : null;
        if (
          currentCredential !== null &&
          currentCredential.token === authenticatedCredential &&
          currentCredential.stagedBearerToken === undefined
        ) {
          const expiresAtIso = authenticated?.expiresAt ?? currentCredential.expiresAt;
          const expiresAtMs = expiresAtIso !== null ? Date.parse(expiresAtIso) : Number.NaN;
          const nowMs = yield* Clock.currentTimeMillis;
          if (Number.isFinite(expiresAtMs) && expiresAtMs - nowMs < SLIDING_RENEWAL_WINDOW_MS) {
            const renewedExit = yield* established.client[WS_METHODS.authRenewSession]({}).pipe(
              Effect.exit,
            );
            if (renewedExit._tag === "Success") {
              const renewal = renewedExit.value;
              const renewedExpiresAtIso = DateTime.formatIso(renewal.expiresAt);
              let renewalCasError = false;
              const staged = yield* credentialStore
                .compareAndSwapCredential(
                  connectionId,
                  (current) =>
                    current._tag === "BearerConnectionCredential" &&
                    current.token === currentCredential.token &&
                    current.stagedBearerToken === undefined,
                  (current) =>
                    new BearerConnectionCredential({
                      token: current.token,
                      expiresAt: current.expiresAt,
                      stagedBearerToken: renewal.credential,
                      stagedExpiresAt: renewedExpiresAtIso,
                    }),
                )
                .pipe(
                  Effect.tapError(() => Effect.sync(() => void (renewalCasError = true))),
                  Effect.orElseSucceed(() => false),
                );
              if (staged) {
                const confirmedExit = yield* established.client[
                  WS_METHODS.authConfirmSessionRenewal
                ]({ replacementSessionId: renewal.replacementSessionId }).pipe(Effect.exit);
                const confirmSucceededOrAmbiguous =
                  confirmedExit._tag === "Success" ||
                  (confirmedExit._tag === "Failure" &&
                    confirmedExit.cause.reasons.some(
                      (reason) => reason._tag === "Fail" && isRpcClientError(reason.error),
                    ));
                if (confirmSucceededOrAmbiguous) {
                  return yield* new ConnectionTransientError({
                    reason: "connection-closed",
                    detail: "Session renewed; reconnecting with updated credential.",
                    immediateReconnect: true,
                  });
                }
                renewalFailed = true;
              } else if (renewalCasError) {
                renewalFailed = true;
              }
            } else {
              renewalFailed = true;
            }
          }
        }
      }
      if (shouldDeferConfiguring) {
        yield* reportProgress({ stage: "configuring", prepared, session: gate.session });
      }
    }).pipe(Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : gate.close)));
    yield* reportProgress({ stage: "synchronizing", prepared, session: gate.session });
    return {
      prepared,
      session: gate.session,
      ...(effectiveExpiresAt !== undefined ? { expiresAt: effectiveExpiresAt } : {}),
      ...(renewalFailed ? { renewalFailed: true } : {}),
      open: gate.open,
    } satisfies EnvironmentConnectionLease;
  });

  return ConnectionDriver.of({ connect });
});

export const layer = Layer.effect(ConnectionDriver, make);
