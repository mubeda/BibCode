import type { EnvironmentId } from "@bibcode/contracts";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  BearerConnectionProfile,
  type ConnectionCatalogEntry,
  type ConnectionRegistration,
  ConnectionCredential,
  ConnectionProfile,
} from "../connection/catalog.ts";
import {
  BearerConnectionTarget,
  type ConnectionTarget,
  PersistedConnectionTarget,
  withPersistedTargetLabel,
} from "../connection/model.ts";
import * as TokenStore from "../authorization/tokenStore.ts";
import {
  AcceptedStorageIdentitySchema,
  type ConnectionRegistrationRemovalResult,
  type ConnectionReplacement,
  type ConnectionReplacementResult,
} from "./persistence.ts";

export const StoredConnectionCredential = Schema.Struct({
  connectionId: Schema.String,
  credential: ConnectionCredential,
});
export type StoredConnectionCredential = typeof StoredConnectionCredential.Type;

export const ConnectionCatalogDocument = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  targets: Schema.Array(PersistedConnectionTarget),
  profiles: Schema.Array(ConnectionProfile),
  credentials: Schema.Array(StoredConnectionCredential),
  remoteDpopTokens: Schema.Array(TokenStore.RemoteDpopAccessToken),
  acceptedStorageIdentities: Schema.Array(AcceptedStorageIdentitySchema).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
});
export type ConnectionCatalogDocument = typeof ConnectionCatalogDocument.Type;

export const EMPTY_CONNECTION_CATALOG_DOCUMENT: ConnectionCatalogDocument = Object.freeze({
  schemaVersion: 1,
  targets: [],
  profiles: [],
  credentials: [],
  remoteDpopTokens: [],
  acceptedStorageIdentities: [],
});

export function replaceCatalogValue<A>(
  values: ReadonlyArray<A>,
  key: (value: A) => string,
  next: A,
): ReadonlyArray<A> {
  const nextKey = key(next);
  return [...values.filter((value) => key(value) !== nextKey), next];
}

export function removeCatalogValue<A>(
  values: ReadonlyArray<A>,
  key: (value: A) => string,
  removedKey: string,
): ReadonlyArray<A> {
  return values.filter((value) => key(value) !== removedKey);
}

function connectionIdOf(target: ConnectionTarget): string | null {
  switch (target._tag) {
    case "PrimaryConnectionTarget":
    case "RelayConnectionTarget":
      return null;
    case "BearerConnectionTarget":
    case "SshConnectionTarget":
    case "UnavailableConnectionTarget":
      return target.connectionId;
  }
}

function removeConnectionMetadata(
  document: ConnectionCatalogDocument,
  target: ConnectionTarget,
  removeRemoteToken: boolean,
): ConnectionCatalogDocument {
  const connectionId = connectionIdOf(target);
  return {
    ...document,
    targets: removeCatalogValue(
      document.targets,
      (value) => value.environmentId,
      target.environmentId,
    ),
    profiles:
      connectionId === null
        ? document.profiles
        : removeCatalogValue(document.profiles, (value) => value.connectionId, connectionId),
    credentials:
      connectionId === null
        ? document.credentials
        : removeCatalogValue(document.credentials, (value) => value.connectionId, connectionId),
    remoteDpopTokens: removeRemoteToken
      ? removeCatalogValue(
          document.remoteDpopTokens,
          (value) => value.environmentId,
          target.environmentId,
        )
      : document.remoteDpopTokens,
  };
}

export function registerConnectionInCatalog(
  document: ConnectionCatalogDocument,
  registration: ConnectionRegistration,
): ConnectionCatalogDocument {
  const target = registration.target;
  const previous = document.targets.find(
    (candidate) => candidate.environmentId === target.environmentId,
  );
  const cleaned =
    previous === undefined ? document : removeConnectionMetadata(document, previous, false);
  const next: ConnectionCatalogDocument = {
    ...cleaned,
    targets: replaceCatalogValue(cleaned.targets, (value) => value.environmentId, target),
  };

  switch (registration._tag) {
    case "RelayConnectionRegistration":
      return next;
    case "BearerConnectionRegistration":
      return {
        ...next,
        profiles: replaceCatalogValue(
          next.profiles,
          (value) => value.connectionId,
          registration.profile,
        ),
        credentials: replaceCatalogValue(next.credentials, (value) => value.connectionId, {
          connectionId: registration.target.connectionId,
          credential: registration.credential,
        }),
      };
    case "SshConnectionRegistration":
      return {
        ...next,
        profiles: replaceCatalogValue(
          next.profiles,
          (value) => value.connectionId,
          registration.profile,
        ),
        credentials: replaceCatalogValue(next.credentials, (value) => value.connectionId, {
          connectionId: registration.target.connectionId,
          credential: registration.credential,
        }),
      };
  }
}

/**
 * Replaces the credential of a saved environment. Returns null, and writes
 * nothing, when no saved target owns `connectionId` any more.
 */
export function replaceSavedConnectionCredential(
  document: ConnectionCatalogDocument,
  connectionId: string,
  credential: ConnectionCredential,
): ConnectionCatalogDocument | null {
  if (!document.targets.some((target) => connectionIdOf(target) === connectionId)) {
    return null;
  }
  return {
    ...document,
    credentials: replaceCatalogValue(document.credentials, (value) => value.connectionId, {
      connectionId,
      credential,
    }),
  };
}

/**
 * Atomically updates a saved credential only while a saved environment owns
 * `connectionId` and `predicate(current)` holds. Returns null otherwise.
 */
export function compareAndSwapCredentialInCatalog(
  document: ConnectionCatalogDocument,
  connectionId: string,
  predicate: (current: ConnectionCredential) => boolean,
  next: ConnectionCredential | ((current: ConnectionCredential) => ConnectionCredential),
): ConnectionCatalogDocument | null {
  if (!document.targets.some((target) => connectionIdOf(target) === connectionId)) {
    return null;
  }
  const existing = document.credentials.find((entry) => entry.connectionId === connectionId);
  if (existing === undefined || !predicate(existing.credential)) {
    return null;
  }
  const nextCredential = typeof next === "function" ? next(existing.credential) : next;
  return {
    ...document,
    credentials: replaceCatalogValue(document.credentials, (value) => value.connectionId, {
      connectionId,
      credential: nextCredential,
    }),
  };
}

export interface ProfileExpiresAtSwapResult {
  readonly document: ConnectionCatalogDocument;
  readonly swapped: boolean;
}

/**
 * Atomically updates only `expiresAt` on the live `BearerConnectionProfile`
 * when a saved environment still owns `connectionId` and the current saved
 * bearer credential token equals `expectedToken`. Leaves `httpBaseUrl`,
 * `wsBaseUrl`, `hostKey`, and `label` untouched.
 */
export function compareAndSwapProfileExpiresAtInCatalog(
  document: ConnectionCatalogDocument,
  connectionId: string,
  expectedToken: string,
  expiresAt: string,
): ProfileExpiresAtSwapResult {
  if (!document.targets.some((target) => connectionIdOf(target) === connectionId)) {
    return { document, swapped: false };
  }
  const existingCredential = document.credentials.find(
    (entry) => entry.connectionId === connectionId,
  )?.credential;
  if (
    existingCredential === undefined ||
    existingCredential._tag !== "BearerConnectionCredential" ||
    existingCredential.token !== expectedToken
  ) {
    return { document, swapped: false };
  }
  const existingProfile = document.profiles.find(
    (profile) => profile.connectionId === connectionId,
  );
  if (
    existingProfile === undefined ||
    existingProfile._tag !== "BearerConnectionProfile" ||
    existingProfile.expiresAt === expiresAt
  ) {
    return { document, swapped: false };
  }
  const nextProfile = new BearerConnectionProfile({
    ...existingProfile,
    expiresAt,
  });
  return {
    document: {
      ...document,
      profiles: replaceCatalogValue(document.profiles, (value) => value.connectionId, nextProfile),
    },
    swapped: true,
  };
}

export interface ConditionalConnectionReplacement extends ConnectionReplacementResult {
  readonly document: ConnectionCatalogDocument;
}

/**
 * Replaces a saved bearer connection's endpoints, host key, expiry, and
 * credential in place while preserving its local alias (`target.label`).
 * Refuses concurrent deletion, mismatched `expectedHostKey`, or mismatched `expectedCredentialToken`.
 */
export function replaceConnectionInCatalog(
  document: ConnectionCatalogDocument,
  replacement: ConnectionReplacement,
): ConditionalConnectionReplacement {
  const currentTarget = document.targets.find(
    (candidate) => candidate.environmentId === replacement.environmentId,
  );
  if (currentTarget === undefined) {
    return { document, replaced: false, current: null, previous: null };
  }
  const current = connectionCatalogEntryFromDocument(document, currentTarget);
  if (
    currentTarget._tag !== "BearerConnectionTarget" ||
    currentTarget.connectionId !== replacement.expectedConnectionId
  ) {
    return { document, replaced: false, current, previous: null };
  }
  const currentProfile = document.profiles.find(
    (candidate) => candidate.connectionId === currentTarget.connectionId,
  );
  if (currentProfile === undefined || currentProfile._tag !== "BearerConnectionProfile") {
    return { document, replaced: false, current, previous: null };
  }
  if (
    replacement.expectedHostKey !== undefined &&
    currentProfile.hostKey !== replacement.expectedHostKey
  ) {
    return { document, replaced: false, current, previous: null };
  }
  if (replacement.expectedAcceptedIdentity !== undefined) {
    const expectedIdentity = replacement.expectedAcceptedIdentity;
    const currentAccepted =
      document.acceptedStorageIdentities.find(
        (candidate) => candidate.targetKey === expectedIdentity.targetKey,
      )?.storageInstanceId ?? null;
    if (currentAccepted !== expectedIdentity.storageInstanceId) {
      return { document, replaced: false, current, previous: null };
    }
  }
  if (replacement.nextAcceptedIdentity !== undefined) {
    const nextIdentity = replacement.nextAcceptedIdentity;
    const currentAccepted =
      document.acceptedStorageIdentities.find(
        (candidate) => candidate.targetKey === nextIdentity.targetKey,
      )?.storageInstanceId ?? null;
    if (currentAccepted !== nextIdentity.expectedStorageInstanceId) {
      return { document, replaced: false, current, previous: null };
    }
  }
  const currentCredential =
    document.credentials.find((candidate) => candidate.connectionId === currentTarget.connectionId)
      ?.credential ?? null;
  if (
    replacement.expectedCredentialToken !== undefined &&
    (currentCredential === null ||
      currentCredential._tag !== "BearerConnectionCredential" ||
      currentCredential.token !== replacement.expectedCredentialToken)
  ) {
    return { document, replaced: false, current, previous: null };
  }

  const nextTarget = new BearerConnectionTarget({
    ...currentTarget,
    serverEnvironmentId:
      replacement.serverEnvironmentId !== undefined
        ? replacement.serverEnvironmentId
        : currentTarget.serverEnvironmentId,
  });
  const nextProfile = new BearerConnectionProfile({
    ...currentProfile,
    label: currentTarget.label,
    httpBaseUrl: replacement.httpBaseUrl,
    wsBaseUrl: replacement.wsBaseUrl,
    hostKey: replacement.hostKey,
    expiresAt: replacement.expiresAt,
  });
  const nextAcceptedStorageIdentities =
    replacement.nextAcceptedIdentity === undefined
      ? document.acceptedStorageIdentities
      : replacement.nextAcceptedIdentity.storageInstanceId === null
        ? removeCatalogValue(
            document.acceptedStorageIdentities,
            (value) => value.targetKey,
            replacement.nextAcceptedIdentity.targetKey,
          )
        : replaceCatalogValue(document.acceptedStorageIdentities, (value) => value.targetKey, {
            targetKey: replacement.nextAcceptedIdentity.targetKey,
            storageInstanceId: replacement.nextAcceptedIdentity.storageInstanceId,
          });
  const nextDocument: ConnectionCatalogDocument = {
    ...document,
    targets: document.targets.map((candidate) =>
      candidate.environmentId === replacement.environmentId ? nextTarget : candidate,
    ),
    profiles: replaceCatalogValue(document.profiles, (value) => value.connectionId, nextProfile),
    credentials:
      replacement.credential === null
        ? document.credentials.filter((value) => value.connectionId !== currentTarget.connectionId)
        : replaceCatalogValue(document.credentials, (value) => value.connectionId, {
            connectionId: currentTarget.connectionId,
            credential: replacement.credential,
          }),
    acceptedStorageIdentities: nextAcceptedStorageIdentities,
  };

  return {
    document: nextDocument,
    replaced: true,
    current: { target: nextTarget, profile: Option.some(nextProfile) },
    previous: {
      target: currentTarget,
      profile: currentProfile,
      credential: currentCredential,
    },
    ...(replacement.nextAcceptedIdentity !== undefined ? { acceptedIdentityUpdated: true } : {}),
  };
}

export function removeConnectionFromCatalog(
  document: ConnectionCatalogDocument,
  target: ConnectionTarget,
): ConnectionCatalogDocument {
  return removeConnectionMetadata(document, target, true);
}

export interface ConnectionTargetRelabel {
  readonly document: ConnectionCatalogDocument;
  readonly target: PersistedConnectionTarget;
}

/**
 * Renames one saved environment: replaces only its target's display label, in
 * place. Profiles, credentials, DPoP tokens, accepted identities, and target
 * order are untouched. Returns null when the environment is not saved.
 */
export function relabelConnectionInCatalog(
  document: ConnectionCatalogDocument,
  environmentId: EnvironmentId,
  label: string,
): ConnectionTargetRelabel | null {
  const current = document.targets.find((target) => target.environmentId === environmentId);
  if (current === undefined) {
    return null;
  }
  const target = withPersistedTargetLabel(current, label);
  return {
    document: {
      ...document,
      targets: document.targets.map((candidate) =>
        candidate.environmentId === environmentId ? target : candidate,
      ),
    },
    target,
  };
}

export interface ConditionalConnectionRegistrationRemoval extends ConnectionRegistrationRemovalResult {
  readonly document: ConnectionCatalogDocument;
}

function connectionCatalogEntryFromDocument(
  document: ConnectionCatalogDocument,
  target: ConnectionCatalogDocument["targets"][number],
): ConnectionCatalogEntry {
  const profile =
    target._tag === "BearerConnectionTarget" || target._tag === "SshConnectionTarget"
      ? Option.fromUndefinedOr(
          document.profiles.find((candidate) => candidate.connectionId === target.connectionId),
        )
      : Option.none();
  return { target, profile };
}

export function removeConnectionRegistrationFromCatalog(
  document: ConnectionCatalogDocument,
  registration: ConnectionRegistration,
): ConditionalConnectionRegistrationRemoval {
  const target = document.targets.find(
    (candidate) => candidate.environmentId === registration.target.environmentId,
  );
  if (target === undefined) {
    return { document, removed: false, current: null };
  }
  const current = connectionCatalogEntryFromDocument(document, target);
  if (!Equal.equals(target, registration.target)) {
    return { document, removed: false, current };
  }

  if (registration._tag === "BearerConnectionRegistration") {
    const profile = document.profiles.find(
      (candidate) => candidate.connectionId === registration.target.connectionId,
    );
    const credential = document.credentials.find(
      (candidate) => candidate.connectionId === registration.target.connectionId,
    );
    if (
      profile === undefined ||
      !Equal.equals(profile, registration.profile) ||
      credential === undefined ||
      !Equal.equals(credential.credential, registration.credential)
    ) {
      return { document, removed: false, current };
    }
  } else if (registration._tag === "SshConnectionRegistration") {
    // The SSH credential is not compared: reconnects replace it when the host
    // rejects it, and the registration is still the same one.
    const profile = document.profiles.find(
      (candidate) => candidate.connectionId === registration.target.connectionId,
    );
    if (profile === undefined || !Equal.equals(profile, registration.profile)) {
      return { document, removed: false, current };
    }
  }

  return {
    document: removeConnectionMetadata(document, registration.target, false),
    removed: true,
    current: null,
  };
}
