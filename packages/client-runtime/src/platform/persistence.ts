import {
  type EnvironmentId,
  type OrchestrationThread,
  type OrchestrationShellSnapshot,
  type ThreadId,
} from "@bibcode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type {
  BearerConnectionProfile,
  ConnectionCatalogEntry,
  ConnectionCredential,
  ConnectionRegistration,
} from "../connection/catalog.ts";
import type {
  BearerConnectionTarget,
  ConnectionTarget,
  PersistedConnectionTarget,
} from "../connection/model.ts";

export class ConnectionPersistenceError extends Schema.TaggedError<ConnectionPersistenceError>()(
  "ConnectionPersistenceError",
  {
    operation: Schema.Literals([
      "list-targets",
      "register-connection",
      "replace-connection",
      "remove-connection",
      "rename-connection",
      "load-shell",
      "save-shell",
      "load-thread",
      "save-thread",
      "remove-thread",
      "clear-environment",
      "load-storage-identity",
      "accept-storage-identity",
      "reset-connection-catalog",
    ]),
    message: Schema.String,
  },
) {}

export class ConnectionTargetStore extends Context.Service<
  ConnectionTargetStore,
  {
    readonly list: Effect.Effect<ReadonlyArray<ConnectionTarget>, ConnectionPersistenceError>;
  }
>()("@bibcode/client-runtime/platform/persistence/ConnectionTargetStore") {}

export interface ConnectionRegistrationRemovalResult {
  readonly removed: boolean;
  readonly current: ConnectionCatalogEntry | null;
}

export interface ConnectionReplacement {
  readonly environmentId: EnvironmentId;
  readonly expectedConnectionId: string;
  readonly expectedHostKey?: string | null;
  readonly expectedAcceptedIdentity?: {
    readonly targetKey: string;
    readonly storageInstanceId: string | null;
  };
  readonly nextAcceptedIdentity?: {
    readonly targetKey: string;
    readonly expectedStorageInstanceId: string | null;
    readonly storageInstanceId: string | null;
  };
  readonly serverEnvironmentId?: EnvironmentId | null;
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
  readonly hostKey: string | null;
  readonly expiresAt: string | null;
  readonly credential: ConnectionCredential | null;
  readonly expectedCredentialToken?: string;
}

export interface ConnectionReplacementResult {
  readonly replaced: boolean;
  readonly current: ConnectionCatalogEntry | null;
  readonly previous: {
    readonly target: BearerConnectionTarget;
    readonly profile: BearerConnectionProfile;
    readonly credential: ConnectionCredential | null;
  } | null;
  readonly acceptedIdentityUpdated?: boolean;
}

export class ConnectionRegistrationStore extends Context.Service<
  ConnectionRegistrationStore,
  {
    readonly register: (
      registration: ConnectionRegistration,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    readonly replaceConnection: (
      replacement: ConnectionReplacement,
    ) => Effect.Effect<ConnectionReplacementResult, ConnectionPersistenceError>;
    readonly removeIfMatching: (
      registration: ConnectionRegistration,
    ) => Effect.Effect<ConnectionRegistrationRemovalResult, ConnectionPersistenceError>;
    readonly remove: (target: ConnectionTarget) => Effect.Effect<void, ConnectionPersistenceError>;
    /**
     * Rewrites only the saved display label of one persisted target in a single
     * catalog transition, leaving its profile, credential, tokens, and accepted
     * identity untouched. Returns the durable target, or none when the
     * environment is not saved.
     */
    readonly relabel: (
      environmentId: EnvironmentId,
      label: string,
    ) => Effect.Effect<Option.Option<PersistedConnectionTarget>, ConnectionPersistenceError>;
  }
>()("@bibcode/client-runtime/platform/persistence/ConnectionRegistrationStore") {}

export interface AcceptedStorageIdentity {
  readonly targetKey: string;
  readonly storageInstanceId: string;
}

export const AcceptedStorageIdentitySchema = Schema.Struct({
  targetKey: Schema.String,
  storageInstanceId: Schema.String,
});

export type AcceptedStorageIdentityMutation =
  | {
      readonly _tag: "Keep";
    }
  | {
      readonly _tag: "Set";
      readonly storageInstanceId: string;
    };

export interface AcceptedStorageIdentityTransition<A> {
  readonly result: A;
  readonly mutation: AcceptedStorageIdentityMutation;
}

export class AcceptedStorageIdentityStore extends Context.Service<
  AcceptedStorageIdentityStore,
  {
    readonly get: (
      targetKey: string,
    ) => Effect.Effect<Option.Option<string>, ConnectionPersistenceError>;
    readonly accept: (
      identity: AcceptedStorageIdentity,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    readonly rollbackAcceptance: (
      identity: AcceptedStorageIdentity,
      previousStorageInstanceId: string | null,
    ) => Effect.Effect<boolean, ConnectionPersistenceError>;
    readonly transition: <A>(
      targetKey: string,
      decide: (acceptedStorageInstanceId: string | null) => AcceptedStorageIdentityTransition<A>,
    ) => Effect.Effect<A, ConnectionPersistenceError>;
  }
>()("@bibcode/client-runtime/platform/persistence/AcceptedStorageIdentityStore") {}

export type ConnectionCatalogHealth =
  | { readonly status: "ready" }
  | { readonly status: "recovery-required"; readonly message: string };

export class ConnectionCatalogHealthStore extends Context.Service<
  ConnectionCatalogHealthStore,
  {
    readonly state: SubscriptionRef.SubscriptionRef<ConnectionCatalogHealth>;
    readonly reset: Effect.Effect<void, ConnectionPersistenceError>;
  }
>()("@bibcode/client-runtime/platform/persistence/ConnectionCatalogHealthStore") {}

/**
 * The server's revision of a thread, as of the last stream item applied in full. A subscribe
 * that names it lets the server answer `unchanged` instead of sending the whole thread.
 */
export interface ThreadResumePoint {
  readonly revision: string;
  readonly snapshotSequence: number;
}

/**
 * A cached thread and the revision it was at, saved together so a cold start can resume. A
 * record written before revisions were saved, or after a change no revision described, has
 * `resumeFrom: null`.
 */
export interface CachedThread {
  readonly thread: OrchestrationThread;
  readonly resumeFrom: ThreadResumePoint | null;
}

export class EnvironmentCacheStore extends Context.Service<
  EnvironmentCacheStore,
  {
    readonly loadShell: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<Option.Option<OrchestrationShellSnapshot>, ConnectionPersistenceError>;
    readonly saveShell: (
      environmentId: EnvironmentId,
      snapshot: OrchestrationShellSnapshot,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    readonly loadThread: (
      environmentId: EnvironmentId,
      threadId: ThreadId,
    ) => Effect.Effect<Option.Option<CachedThread>, ConnectionPersistenceError>;
    readonly saveThread: (
      environmentId: EnvironmentId,
      cached: CachedThread,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    readonly removeThread: (
      environmentId: EnvironmentId,
      threadId: ThreadId,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
    readonly clear: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<void, ConnectionPersistenceError>;
  }
>()("@bibcode/client-runtime/platform/persistence/EnvironmentCacheStore") {}

export class EnvironmentOwnedDataCleanup extends Context.Reference<{
  readonly clear: (environmentId: EnvironmentId) => Effect.Effect<void>;
}>("@bibcode/client-runtime/platform/persistence/EnvironmentOwnedDataCleanup", {
  defaultValue: () => ({
    clear: () => Effect.void,
  }),
}) {}
