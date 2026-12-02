import { EnvironmentId } from "@bibcode/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as TokenStore from "../authorization/tokenStore.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  RelayConnectionRegistration,
  SshConnectionProfile,
  SshConnectionRegistration,
} from "../connection/catalog.ts";
import {
  BearerConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
} from "../connection/model.ts";
import {
  compareAndSwapCredentialInCatalog,
  compareAndSwapProfileExpiresAtInCatalog,
  ConnectionCatalogDocument,
  EMPTY_CONNECTION_CATALOG_DOCUMENT,
  registerConnectionInCatalog,
  relabelConnectionInCatalog,
  removeConnectionFromCatalog,
  removeConnectionRegistrationFromCatalog,
  replaceConnectionInCatalog,
  replaceSavedConnectionCredential,
} from "./storageDocument.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");

const BEARER_TARGET = new BearerConnectionTarget({
  environmentId: ENVIRONMENT_ID,
  label: "Remote",
  connectionId: "bearer-1",
  serverEnvironmentId: null,
});
const BEARER_PROFILE = new BearerConnectionProfile({
  connectionId: BEARER_TARGET.connectionId,
  environmentId: ENVIRONMENT_ID,
  label: BEARER_TARGET.label,
  httpBaseUrl: "https://remote.example.test",
  wsBaseUrl: "wss://remote.example.test",
  hostKey: null,
});
const BEARER_CREDENTIAL = new BearerConnectionCredential({
  token: "bearer-token",
});
const REMOTE_TOKEN = new TokenStore.RemoteDpopAccessToken({
  environmentId: ENVIRONMENT_ID,
  label: "Remote",
  endpoint: {
    httpBaseUrl: "https://remote.example.test",
    wsBaseUrl: "wss://remote.example.test",
    providerKind: "cloudflare_tunnel",
  },
  accessToken: "dpop-token",
  expiresAtEpochMs: 1_000_000,
  dpopThumbprint: "thumbprint",
});
const decodeConnectionCatalogDocument = Schema.decodeUnknownSync(ConnectionCatalogDocument);
const decodeBearerConnectionProfile = Schema.decodeUnknownSync(BearerConnectionProfile);
const decodeBearerConnectionCredential = Schema.decodeUnknownSync(BearerConnectionCredential);

describe("ConnectionCatalogDocument", () => {
  it("normalizes absent and blank legacy bearer host keys to null", () => {
    const rawProfile = {
      _tag: "BearerConnectionProfile",
      connectionId: "bearer:env-1",
      environmentId: "env-1",
      label: "Legacy",
      httpBaseUrl: "http://192.168.1.20:3773/",
      wsBaseUrl: "ws://192.168.1.20:3773/",
    };

    for (const hostKey of [undefined, null, "", " \t "] as const) {
      const decoded = decodeBearerConnectionProfile({
        ...rawProfile,
        ...(hostKey === undefined ? {} : { hostKey }),
      });
      expect(decoded.hostKey, String(hostKey)).toBeNull();
    }

    expect(decodeBearerConnectionProfile({ ...rawProfile, hostKey: "host-key" }).hostKey).toBe(
      "host-key",
    );
  });

  it("decodes a schema-v1 document without accepted storage identities", () => {
    const oldDocument = {
      schemaVersion: 1,
      targets: [BEARER_TARGET],
      profiles: [BEARER_PROFILE],
      credentials: [
        {
          connectionId: BEARER_TARGET.connectionId,
          credential: BEARER_CREDENTIAL,
        },
      ],
      remoteDpopTokens: [REMOTE_TOKEN],
    };

    expect(decodeConnectionCatalogDocument(oldDocument)).toEqual({
      ...oldDocument,
      acceptedStorageIdentities: [],
    });
    expect(EMPTY_CONNECTION_CATALOG_DOCUMENT.acceptedStorageIdentities).toEqual([]);
  });

  it("registers a bearer connection as one catalog mutation", () => {
    const document = registerConnectionInCatalog(
      {
        ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
        acceptedStorageIdentities: [
          {
            targetKey: "bearer:bearer-1",
            storageInstanceId: "store-a",
          },
        ],
      },
      new BearerConnectionRegistration({
        target: BEARER_TARGET,
        profile: BEARER_PROFILE,
        credential: BEARER_CREDENTIAL,
      }),
    );

    expect(document.targets).toEqual([BEARER_TARGET]);
    expect(document.profiles).toEqual([BEARER_PROFILE]);
    expect(document.credentials).toEqual([
      {
        connectionId: BEARER_TARGET.connectionId,
        credential: BEARER_CREDENTIAL,
      },
    ]);
    expect(document.acceptedStorageIdentities).toEqual([
      {
        targetKey: "bearer:bearer-1",
        storageInstanceId: "store-a",
      },
    ]);
  });

  it("replaces obsolete connection metadata without discarding a reusable DPoP token", () => {
    const bearer = registerConnectionInCatalog(
      {
        ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
        remoteDpopTokens: [REMOTE_TOKEN],
      },
      new BearerConnectionRegistration({
        target: BEARER_TARGET,
        profile: BEARER_PROFILE,
        credential: BEARER_CREDENTIAL,
      }),
    );
    const relayTarget = new RelayConnectionTarget({
      environmentId: ENVIRONMENT_ID,
      label: "Remote",
    });
    const relay = registerConnectionInCatalog(
      bearer,
      new RelayConnectionRegistration({ target: relayTarget }),
    );

    expect(relay.targets).toEqual([relayTarget]);
    expect(relay.profiles).toEqual([]);
    expect(relay.credentials).toEqual([]);
    expect(relay.remoteDpopTokens).toEqual([REMOTE_TOKEN]);
  });

  it("removes every catalog record owned by an explicit disconnect", () => {
    const registered = registerConnectionInCatalog(
      {
        ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
        remoteDpopTokens: [REMOTE_TOKEN],
      },
      new BearerConnectionRegistration({
        target: BEARER_TARGET,
        profile: BEARER_PROFILE,
        credential: BEARER_CREDENTIAL,
      }),
    );

    expect(removeConnectionFromCatalog(registered, BEARER_TARGET)).toEqual(
      EMPTY_CONNECTION_CATALOG_DOCUMENT,
    );
  });

  it("does not conditionally remove a replacement registration", () => {
    const first = new BearerConnectionRegistration({
      target: BEARER_TARGET,
      profile: BEARER_PROFILE,
      credential: BEARER_CREDENTIAL,
    });
    const replacement = new BearerConnectionRegistration({
      target: new BearerConnectionTarget({
        ...BEARER_TARGET,
        label: "Replacement",
        serverEnvironmentId: null,
      }),
      profile: new BearerConnectionProfile({
        ...BEARER_PROFILE,
        label: "Replacement",
        httpBaseUrl: "https://replacement.example.test",
        wsBaseUrl: "wss://replacement.example.test",
      }),
      credential: new BearerConnectionCredential({ token: "replacement-token" }),
    });
    const document = registerConnectionInCatalog(
      registerConnectionInCatalog(EMPTY_CONNECTION_CATALOG_DOCUMENT, first),
      replacement,
    );

    expect(removeConnectionRegistrationFromCatalog(document, first)).toEqual({
      document,
      removed: false,
      current: { target: replacement.target, profile: Option.some(replacement.profile) },
    });
  });

  it("conditionally removes the exact registration", () => {
    const registration = new BearerConnectionRegistration({
      target: BEARER_TARGET,
      profile: BEARER_PROFILE,
      credential: BEARER_CREDENTIAL,
    });
    const document = registerConnectionInCatalog(
      {
        ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
        remoteDpopTokens: [REMOTE_TOKEN],
      },
      registration,
    );

    expect(removeConnectionRegistrationFromCatalog(document, registration)).toEqual({
      document: {
        ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
        remoteDpopTokens: [REMOTE_TOKEN],
      },
      removed: true,
      current: null,
    });
  });

  it("persists the normalized SSH profile beside its target", () => {
    const target = new SshConnectionTarget({
      environmentId: ENVIRONMENT_ID,
      label: "SSH",
      connectionId: "ssh-1",
    });
    const profile = new SshConnectionProfile({
      connectionId: target.connectionId,
      environmentId: target.environmentId,
      label: target.label,
      target: {
        alias: "devbox",
        hostname: "devbox.example.test",
        username: "developer",
        port: 22,
      },
    });
    const credential = new BearerConnectionCredential({ token: "ssh-bearer" });
    const document = registerConnectionInCatalog(
      EMPTY_CONNECTION_CATALOG_DOCUMENT,
      new SshConnectionRegistration({ target, profile, credential }),
    );

    expect(document.targets).toEqual([target]);
    expect(document.profiles).toEqual([profile]);
    expect(document.credentials).toEqual([{ connectionId: target.connectionId, credential }]);
  });

  it("replaces a saved SSH bearer only while its environment is saved", () => {
    const target = new SshConnectionTarget({
      environmentId: ENVIRONMENT_ID,
      label: "SSH",
      connectionId: "ssh-1",
    });
    const profile = new SshConnectionProfile({
      connectionId: target.connectionId,
      environmentId: target.environmentId,
      label: target.label,
      target: { alias: "devbox", hostname: "devbox", username: null, port: null },
    });
    const registered = registerConnectionInCatalog(
      EMPTY_CONNECTION_CATALOG_DOCUMENT,
      new SshConnectionRegistration({
        target,
        profile,
        credential: new BearerConnectionCredential({ token: "first" }),
      }),
    );
    const refreshed = new BearerConnectionCredential({ token: "second" });

    expect(replaceSavedConnectionCredential(registered, "ssh-1", refreshed)?.credentials).toEqual([
      { connectionId: "ssh-1", credential: refreshed },
    ]);

    const removed = removeConnectionFromCatalog(registered, target);
    expect(removed.credentials).toEqual([]);
    expect(replaceSavedConnectionCredential(removed, "ssh-1", refreshed)).toBeNull();
  });

  it("renames one saved target in place and leaves every other record alone", () => {
    const relay = new RelayConnectionTarget({
      environmentId: EnvironmentId.make("environment-relay"),
      label: "Relay",
    });
    const ssh = new SshConnectionTarget({
      environmentId: EnvironmentId.make("environment-ssh"),
      label: "SSH",
      connectionId: "ssh-1",
    });
    const pairedBearer = new BearerConnectionTarget({
      ...BEARER_TARGET,
      serverEnvironmentId: EnvironmentId.make("local"),
    });
    const document: ConnectionCatalogDocument = {
      ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
      targets: [pairedBearer, relay, ssh],
      profiles: [BEARER_PROFILE],
      credentials: [{ connectionId: BEARER_TARGET.connectionId, credential: BEARER_CREDENTIAL }],
      remoteDpopTokens: [REMOTE_TOKEN],
      acceptedStorageIdentities: [{ targetKey: "bearer:bearer-1", storageInstanceId: "store-1" }],
    };

    const renamed = relabelConnectionInCatalog(document, ENVIRONMENT_ID, "GPU box");

    expect(renamed?.target).toEqual(
      new BearerConnectionTarget({
        environmentId: ENVIRONMENT_ID,
        label: "GPU box",
        connectionId: BEARER_TARGET.connectionId,
        serverEnvironmentId: EnvironmentId.make("local"),
      }),
    );
    expect(renamed?.document).toEqual({
      ...document,
      targets: [renamed?.target, relay, ssh],
    });
    // The profile keeps the name it was saved with; only the target label is
    // the saved name every surface reads.
    expect(renamed?.document.profiles).toEqual([BEARER_PROFILE]);

    const renamedRelay = relabelConnectionInCatalog(document, relay.environmentId, "Cloud box");
    expect(renamedRelay?.target).toEqual(
      new RelayConnectionTarget({ environmentId: relay.environmentId, label: "Cloud box" }),
    );
    const renamedSsh = relabelConnectionInCatalog(document, ssh.environmentId, "Build host");
    expect(renamedSsh?.target).toEqual(
      new SshConnectionTarget({
        environmentId: ssh.environmentId,
        label: "Build host",
        connectionId: "ssh-1",
      }),
    );
  });

  it("does not rename an environment that is not saved", () => {
    expect(
      relabelConnectionInCatalog(EMPTY_CONNECTION_CATALOG_DOCUMENT, ENVIRONMENT_ID, "GPU box"),
    ).toBeNull();
  });

  it("decodes nullable expiresAt and optional staged dual-slot credential fields", () => {
    const legacy = decodeBearerConnectionCredential({
      _tag: "BearerConnectionCredential",
      token: "legacy-token",
    });
    expect(legacy.expiresAt).toBeNull();
    expect(legacy.stagedBearerToken).toBeUndefined();
    expect(legacy.stagedExpiresAt).toBeUndefined();

    const staged = decodeBearerConnectionCredential({
      _tag: "BearerConnectionCredential",
      token: "active-token",
      expiresAt: "2026-12-10T00:00:00.000Z",
      stagedBearerToken: "staged-token",
      stagedExpiresAt: "2026-12-30T00:00:00.000Z",
    });
    expect(staged.expiresAt).toBe("2026-12-10T00:00:00.000Z");
    expect(staged.stagedBearerToken).toBe("staged-token");
    expect(staged.stagedExpiresAt).toBe("2026-12-30T00:00:00.000Z");
  });

  it("compareAndSwapCredentialInCatalog enforces predicate and saved ownership", () => {
    const registered = registerConnectionInCatalog(
      EMPTY_CONNECTION_CATALOG_DOCUMENT,
      new BearerConnectionRegistration({
        target: BEARER_TARGET,
        profile: BEARER_PROFILE,
        credential: new BearerConnectionCredential({
          token: "active-1",
          expiresAt: "2026-12-10T00:00:00.000Z",
        }),
      }),
    );

    const staged = compareAndSwapCredentialInCatalog(
      registered,
      BEARER_TARGET.connectionId,
      (current) => current._tag === "BearerConnectionCredential" && current.token === "active-1",
      (current) =>
        new BearerConnectionCredential({
          token: current.token,
          expiresAt: current.expiresAt,
          stagedBearerToken: "staged-2",
          stagedExpiresAt: "2026-12-30T00:00:00.000Z",
        }),
    );
    expect(staged).not.toBeNull();

    // A stale tab checking token === "stale-0" is rejected.
    expect(
      compareAndSwapCredentialInCatalog(
        staged!,
        BEARER_TARGET.connectionId,
        (current) => current.token === "stale-0",
        new BearerConnectionCredential({ token: "stale-overwrite" }),
      ),
    ).toBeNull();
  });

  it("replaceConnectionInCatalog updates credential/expiry/URLs in place while preserving alias", () => {
    const initial = registerConnectionInCatalog(
      EMPTY_CONNECTION_CATALOG_DOCUMENT,
      new BearerConnectionRegistration({
        target: new BearerConnectionTarget({
          ...BEARER_TARGET,
          label: "Custom Alias",
          serverEnvironmentId: EnvironmentId.make("local"),
        }),
        profile: BEARER_PROFILE,
        credential: new BearerConnectionCredential({
          token: "dead-token",
          expiresAt: "2026-11-01T00:00:00.000Z",
          stagedBearerToken: "old-staged",
          stagedExpiresAt: "2026-11-15T00:00:00.000Z",
        }),
      }),
    );

    const replaced = replaceConnectionInCatalog(initial, {
      environmentId: ENVIRONMENT_ID,
      expectedConnectionId: BEARER_TARGET.connectionId,
      serverEnvironmentId: EnvironmentId.make("local"),
      httpBaseUrl: "https://new-host.example.test",
      wsBaseUrl: "wss://new-host.example.test",
      hostKey: "pk-new",
      expiresAt: "2027-01-01T00:00:00.000Z",
      credential: new BearerConnectionCredential({
        token: "fresh-token",
        expiresAt: "2027-01-01T00:00:00.000Z",
      }),
    });
    expect(replaced.replaced).toBe(true);
    expect(replaced.document.targets[0]?.label).toBe("Custom Alias");
    expect(replaced.document.profiles[0]).toMatchObject({
      httpBaseUrl: "https://new-host.example.test",
      wsBaseUrl: "wss://new-host.example.test",
      hostKey: "pk-new",
      expiresAt: "2027-01-01T00:00:00.000Z",
    });
    expect(replaced.document.credentials[0]?.credential).toEqual(
      new BearerConnectionCredential({
        token: "fresh-token",
        expiresAt: "2027-01-01T00:00:00.000Z",
      }),
    );

    const deleted = removeConnectionFromCatalog(replaced.document, BEARER_TARGET);
    const refused = replaceConnectionInCatalog(deleted, {
      environmentId: ENVIRONMENT_ID,
      expectedConnectionId: BEARER_TARGET.connectionId,
      httpBaseUrl: "https://new-host.example.test",
      wsBaseUrl: "wss://new-host.example.test",
      hostKey: "pk-new",
      expiresAt: "2027-01-01T00:00:00.000Z",
      credential: new BearerConnectionCredential({ token: "orphan" }),
    });
    expect(refused.replaced).toBe(false);
    expect(refused.document.targets).toEqual([]);
  });

  it("replaceConnectionInCatalog refuses mismatched expectedHostKey and compareAndSwapProfileExpiresAtInCatalog patches only expiresAt when token matches", () => {
    const initial = registerConnectionInCatalog(
      EMPTY_CONNECTION_CATALOG_DOCUMENT,
      new BearerConnectionRegistration({
        target: BEARER_TARGET,
        profile: new BearerConnectionProfile({
          ...BEARER_PROFILE,
          label: "Live Label",
          httpBaseUrl: "https://live.example.test",
          wsBaseUrl: "wss://live.example.test",
          hostKey: "pk-live",
          expiresAt: null,
        }),
        credential: new BearerConnectionCredential({
          token: "active-1",
          expiresAt: null,
        }),
      }),
    );

    const hostKeyMismatch = replaceConnectionInCatalog(initial, {
      environmentId: ENVIRONMENT_ID,
      expectedConnectionId: BEARER_TARGET.connectionId,
      expectedHostKey: null,
      httpBaseUrl: "https://stale.example.test",
      wsBaseUrl: "wss://stale.example.test",
      hostKey: "pk-stale",
      expiresAt: "2027-01-01T00:00:00.000Z",
      credential: new BearerConnectionCredential({ token: "stale-cred" }),
    });
    expect(hostKeyMismatch.replaced).toBe(false);
    expect(hostKeyMismatch.document).toBe(initial);

    const wrongToken = compareAndSwapProfileExpiresAtInCatalog(
      initial,
      BEARER_TARGET.connectionId,
      "old-token",
      "2027-02-01T00:00:00.000Z",
    );
    expect(wrongToken.swapped).toBe(false);
    expect(wrongToken.document).toBe(initial);

    const matched = compareAndSwapProfileExpiresAtInCatalog(
      initial,
      BEARER_TARGET.connectionId,
      "active-1",
      "2027-02-01T00:00:00.000Z",
    );
    expect(matched.swapped).toBe(true);
    expect(matched.document.profiles[0]).toEqual(
      new BearerConnectionProfile({
        connectionId: BEARER_TARGET.connectionId,
        environmentId: ENVIRONMENT_ID,
        label: "Live Label",
        httpBaseUrl: "https://live.example.test",
        wsBaseUrl: "wss://live.example.test",
        hostKey: "pk-live",
        expiresAt: "2027-02-01T00:00:00.000Z",
      }),
    );

    const idempotent = compareAndSwapProfileExpiresAtInCatalog(
      matched.document,
      BEARER_TARGET.connectionId,
      "active-1",
      "2027-02-01T00:00:00.000Z",
    );
    expect(idempotent.swapped).toBe(false);

    const acceptedMismatch = replaceConnectionInCatalog(
      {
        ...initial,
        acceptedStorageIdentities: [
          { targetKey: `bearer:${BEARER_TARGET.connectionId}`, storageInstanceId: "store-winner" },
        ],
      },
      {
        environmentId: ENVIRONMENT_ID,
        expectedConnectionId: BEARER_TARGET.connectionId,
        expectedHostKey: "pk-live",
        expectedAcceptedIdentity: {
          targetKey: `bearer:${BEARER_TARGET.connectionId}`,
          storageInstanceId: null,
        },
        httpBaseUrl: "https://loser.example.test",
        wsBaseUrl: "wss://loser.example.test",
        hostKey: "pk-loser",
        expiresAt: null,
        credential: new BearerConnectionCredential({ token: "loser-cred" }),
      },
    );
    expect(acceptedMismatch.replaced).toBe(false);
  });

  it("replaceConnectionInCatalog atomically commits and rolls back nextAcceptedIdentity while refusing mismatches", () => {
    const targetKey = `bearer:${BEARER_TARGET.connectionId}`;
    const initial = registerConnectionInCatalog(
      EMPTY_CONNECTION_CATALOG_DOCUMENT,
      new BearerConnectionRegistration({
        target: BEARER_TARGET,
        profile: new BearerConnectionProfile({
          ...BEARER_PROFILE,
          hostKey: null,
          expiresAt: null,
        }),
        credential: new BearerConnectionCredential({ token: "old-token" }),
      }),
    );

    // Refuses when nextAcceptedIdentity.expectedStorageInstanceId disagrees with catalog.
    const mismatched = replaceConnectionInCatalog(
      {
        ...initial,
        acceptedStorageIdentities: [{ targetKey, storageInstanceId: "store-winner" }],
      },
      {
        environmentId: ENVIRONMENT_ID,
        expectedConnectionId: BEARER_TARGET.connectionId,
        expectedHostKey: null,
        nextAcceptedIdentity: {
          targetKey,
          expectedStorageInstanceId: null,
          storageInstanceId: "store-loser",
        },
        httpBaseUrl: "https://loser.example.test",
        wsBaseUrl: "wss://loser.example.test",
        hostKey: "pk-loser",
        expiresAt: null,
        credential: new BearerConnectionCredential({ token: "loser-cred" }),
      },
    );
    expect(mismatched.replaced).toBe(false);
    expect(mismatched.document.acceptedStorageIdentities).toEqual([
      { targetKey, storageInstanceId: "store-winner" },
    ]);
    expect(
      mismatched.document.credentials[0]?.credential._tag === "BearerConnectionCredential"
        ? mismatched.document.credentials[0].credential.token
        : null,
    ).toBe("old-token");

    // Commits profile, credential, and acceptedStorageIdentities in one atomic document update.
    const committed = replaceConnectionInCatalog(initial, {
      environmentId: ENVIRONMENT_ID,
      expectedConnectionId: BEARER_TARGET.connectionId,
      expectedHostKey: null,
      nextAcceptedIdentity: {
        targetKey,
        expectedStorageInstanceId: null,
        storageInstanceId: "store-committed",
      },
      httpBaseUrl: "https://committed.example.test",
      wsBaseUrl: "wss://committed.example.test",
      hostKey: "pk-committed",
      expiresAt: "2027-01-01T00:00:00.000Z",
      credential: new BearerConnectionCredential({
        token: "committed-cred",
        expiresAt: "2027-01-01T00:00:00.000Z",
      }),
    });
    expect(committed.replaced).toBe(true);
    expect(committed.acceptedIdentityUpdated).toBe(true);
    expect(committed.document.acceptedStorageIdentities).toEqual([
      { targetKey, storageInstanceId: "store-committed" },
    ]);
    expect(
      committed.document.credentials[0]?.credential._tag === "BearerConnectionCredential"
        ? committed.document.credentials[0].credential.token
        : null,
    ).toBe("committed-cred");

    // Atomic rollback restores null acceptedStorageIdentity (removes key) alongside previous entry.
    const rolledBack = replaceConnectionInCatalog(committed.document, {
      environmentId: ENVIRONMENT_ID,
      expectedConnectionId: BEARER_TARGET.connectionId,
      expectedHostKey: "pk-committed",
      expectedCredentialToken: "committed-cred",
      nextAcceptedIdentity: {
        targetKey,
        expectedStorageInstanceId: "store-committed",
        storageInstanceId: null,
      },
      httpBaseUrl: BEARER_PROFILE.httpBaseUrl,
      wsBaseUrl: BEARER_PROFILE.wsBaseUrl,
      hostKey: null,
      expiresAt: null,
      credential: new BearerConnectionCredential({ token: "old-token" }),
    });
    expect(rolledBack.replaced).toBe(true);
    expect(rolledBack.acceptedIdentityUpdated).toBe(true);
    expect(rolledBack.document.acceptedStorageIdentities).toEqual([]);
    expect(
      rolledBack.document.credentials[0]?.credential._tag === "BearerConnectionCredential"
        ? rolledBack.document.credentials[0].credential.token
        : null,
    ).toBe("old-token");
  });
});
