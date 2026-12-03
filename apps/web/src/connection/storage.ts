import {
  AcceptedStorageIdentityStore,
  type ConnectionCatalogHealth,
  ConnectionCatalogHealthStore,
  ConnectionCatalogDocument,
  type ConnectionCatalogDocument as ConnectionCatalogDocumentType,
  ConnectionPersistenceError,
  ConnectionRegistrationStore,
  ConnectionTargetStore,
  EMPTY_CONNECTION_CATALOG_DOCUMENT,
  EnvironmentCacheStore,
  compareAndSwapProfileExpiresAtInCatalog,
  registerConnectionInCatalog,
  relabelConnectionInCatalog,
  removeCatalogValue,
  removeConnectionFromCatalog,
  removeConnectionRegistrationFromCatalog,
  replaceCatalogValue,
  replaceConnectionInCatalog,
  replaceSavedConnectionCredential,
} from "@bibcode/client-runtime/platform";
import { TokenStore } from "@bibcode/client-runtime/authorization";
import {
  ConnectionTransientError,
  CredentialStore,
  ProfileStore,
} from "@bibcode/client-runtime/connection";
import {
  EnvironmentId,
  OrchestrationShellSnapshot,
  OrchestrationThread,
  ThreadId,
} from "@bibcode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";

import {
  CONNECTION_DATABASE_DEADLINE_MS,
  CONNECTION_DATABASE_HIDDEN_MAX_MS,
  CONNECTION_DATABASE_NAME,
  CONNECTION_DATABASE_VERSION,
  getConnectionDatabaseTimeoutGeneration,
  markConnectionDatabaseRecoveredFromCatalog,
  monitorConnectionDatabaseOpenRequest,
  reportConnectionDatabaseTimedOut,
  reportConnectionDatabaseUnavailable,
} from "./databaseHealth";
import {
  STORAGE_TIMEOUT_LATE_WINDOW_MS,
  type StorageTimeoutReportHandle,
  storageTimeoutDiagnostics,
} from "./storageTimeoutDiagnostics";

const CATALOG_STORE_NAME = "catalog";
const SHELL_STORE_NAME = "shell";
const THREAD_STORE_NAME = "thread";
const CATALOG_KEY = "document";
const MAX_CATALOG_COMPARE_AND_SET_ATTEMPTS = 8;
const CORRUPT_CATALOG_MESSAGE =
  "The connection catalog is corrupt and must be reset before it can be changed.";
const SHELL_SNAPSHOT_CACHE_SCHEMA_VERSION = 1;

const StoredShellSnapshot = Schema.Struct({
  schemaVersion: Schema.Literal(SHELL_SNAPSHOT_CACHE_SCHEMA_VERSION),
  environmentId: EnvironmentId,
  snapshot: OrchestrationShellSnapshot,
});
const StoredShellSnapshotJson = Schema.fromJsonString(StoredShellSnapshot);
const StoredThreadSnapshot = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  environmentId: EnvironmentId,
  threadId: ThreadId,
  thread: OrchestrationThread,
  // The revision the thread was at (#227). Records written before it was saved have none.
  resumeFrom: Schema.optional(
    Schema.NullOr(Schema.Struct({ revision: Schema.String, snapshotSequence: Schema.Number })),
  ),
});
const StoredThreadSnapshotJson = Schema.fromJsonString(StoredThreadSnapshot);
const ConnectionCatalogDocumentJson = Schema.fromJsonString(ConnectionCatalogDocument);
const decodeConnectionCatalogDocument = Schema.decodeUnknownEffect(ConnectionCatalogDocumentJson);
const encodeConnectionCatalogDocument = Schema.encodeEffect(ConnectionCatalogDocumentJson);
const decodeStoredShellSnapshot = Schema.decodeUnknownEffect(StoredShellSnapshotJson);
const encodeStoredShellSnapshot = Schema.encodeEffect(StoredShellSnapshotJson);
const decodeStoredThreadSnapshot = Schema.decodeUnknownEffect(StoredThreadSnapshotJson);
const encodeStoredThreadSnapshot = Schema.encodeEffect(StoredThreadSnapshotJson);

function catalogError(operation: string, cause: unknown) {
  return new ConnectionTransientError({
    reason: "remote-unavailable",
    detail: `Could not ${operation} the local connection catalog: ${String(cause)}`,
  });
}

function persistenceError(
  operation:
    | "list-targets"
    | "register-connection"
    | "replace-connection"
    | "remove-connection"
    | "rename-connection"
    | "load-shell"
    | "save-shell"
    | "load-thread"
    | "save-thread"
    | "remove-thread"
    | "clear-environment",
  cause: unknown,
) {
  return new ConnectionPersistenceError({
    operation,
    message: `Could not ${operation.replaceAll("-", " ")}: ${String(cause)}`,
  });
}

function storageIdentityPersistenceError(
  operation: "load-storage-identity" | "accept-storage-identity",
) {
  return new ConnectionPersistenceError({
    operation,
    message:
      operation === "load-storage-identity"
        ? "Could not load the accepted storage identity."
        : "Could not accept the reported storage identity.",
  });
}

function catalogResetPersistenceError() {
  return new ConnectionPersistenceError({
    operation: "reset-connection-catalog",
    message: "Could not reset the connection catalog.",
  });
}

export type DeadlineStore = "open" | "catalog" | "shell" | "thread";
export type DeadlineCriticality = "blocking" | "cache";
export type DeadlineEventKind = "success" | "complete" | "error" | "abort";
export type DiagnosticStorageOperation = "open" | "read" | "write" | "delete";
export type DiagnosticVisibilityState = "visible" | "hidden" | "unknown";

type DeadlineOperation = "open" | "read" | "write" | "compare" | "compare and set" | "remove";
const WRITE_OPERATIONS: ReadonlySet<DeadlineOperation> = new Set([
  "write",
  "compare and set",
  "remove",
]);

export function mapDeadlineOperation(operation: DeadlineOperation): DiagnosticStorageOperation {
  switch (operation) {
    case "open":
      return "open";
    case "read":
    case "compare":
      return "read";
    case "write":
    case "compare and set":
      return "write";
    case "remove":
      return "delete";
  }
}

function currentDocument(): Document | undefined {
  return typeof document === "undefined" ? undefined : document;
}

function currentVisibilityState(): DiagnosticVisibilityState {
  const doc = currentDocument();
  if (doc === undefined) return "unknown";
  const state = doc.visibilityState;
  if (state === "visible" || state === "hidden") {
    return state;
  }
  return "unknown";
}

function nowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

interface WithDeadlineOptions {
  readonly wasBlocked?: () => boolean;
  readonly value?: unknown;
}

/**
 * Runs one IndexedDB request and fails it when it stays silent past the
 * deadline, because WebKit can leave a request pending without any event.
 * `register` starts the request and returns its transaction, which a missed
 * deadline aborts. `resume` returns false once the deadline settled the
 * request, so a late event is never reported a second time. A host timer is
 * used because callers run these requests inside uninterruptible regions.
 *
 * Cache-only operations (`criticality: "cache"`) fail locally without
 * affecting global connection database health; blocking operations (`"open"`
 * and non-quarantine `"catalog"`) report global timed-out health and allow
 * subsequent blocking `"catalog"` successes on an established open handle to
 * recover health to `ready`.
 */
type DeadlineListen = (target: EventTarget, type: string, handler: () => void) => void;

function withDeadline<A>(
  operation: DeadlineOperation,
  store: DeadlineStore,
  criticality: DeadlineCriticality,
  register: (
    resume: (
      effect: Effect.Effect<A, ConnectionTransientError>,
      eventKind: DeadlineEventKind,
    ) => boolean,
    listen: DeadlineListen,
    isSettled: () => boolean,
  ) => IDBTransaction | undefined,
  options: WithDeadlineOptions = {},
) {
  const wasBlocked = options.wasBlocked ?? (() => false);
  return Effect.callback<A, ConnectionTransientError>((resume) => {
    const opStartedGeneration = getConnectionDatabaseTimeoutGeneration();
    const startedAt = nowMs();
    const doc = currentDocument();
    let settled = false;
    let visibleTimer: ReturnType<typeof setTimeout> | undefined;
    let capTimer: ReturnType<typeof setTimeout> | undefined;
    let lateWindowTimer: ReturnType<typeof setTimeout> | undefined;
    let lateReportHandle: StorageTimeoutReportHandle | undefined;
    let detachVisibility: (() => void) | undefined;
    const diagnosticListeners: Array<() => void> = [];
    let transaction: IDBTransaction | undefined;

    const detachDiagnosticListeners = () => {
      while (diagnosticListeners.length > 0) {
        diagnosticListeners.pop()?.();
      }
    };

    const listen: DeadlineListen = (target, type, handler) => {
      target.addEventListener(type, handler);
      diagnosticListeners.push(() => {
        target.removeEventListener?.(type, handler);
      });
    };

    const cleanupTimers = () => {
      if (visibleTimer !== undefined) {
        clearTimeout(visibleTimer);
        visibleTimer = undefined;
      }
      if (capTimer !== undefined) {
        clearTimeout(capTimer);
        capTimer = undefined;
      }
      detachVisibility?.();
      detachVisibility = undefined;
    };

    const closeLateWindow = () => {
      if (lateWindowTimer !== undefined) {
        clearTimeout(lateWindowTimer);
        lateWindowTimer = undefined;
      }
      lateReportHandle = undefined;
      detachDiagnosticListeners();
    };

    const onTimeout = (reason: "visible-deadline" | "hidden-cap") => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      const elapsedMs = Math.max(0, Math.round(nowMs() - startedAt));
      const visibilityState = currentVisibilityState();
      lateReportHandle = storageTimeoutDiagnostics.recordTimeout({
        operation: mapDeadlineOperation(operation),
        store,
        value: options.value,
        elapsedMs,
        visibilityState,
      });
      lateWindowTimer = setTimeout(closeLateWindow, STORAGE_TIMEOUT_LATE_WINDOW_MS);
      try {
        transaction?.abort();
      } catch {
        // The transaction already committed or finished.
      }
      const boundSeconds =
        (reason === "hidden-cap"
          ? CONNECTION_DATABASE_HIDDEN_MAX_MS
          : CONNECTION_DATABASE_DEADLINE_MS) / 1_000;
      if (criticality === "blocking") {
        reportConnectionDatabaseTimedOut(
          wasBlocked()
            ? `The local connection store did not open within ${boundSeconds} seconds, because another BiBCode tab or window holds an older version of it open.`
            : `The local connection store did not answer within ${boundSeconds} seconds (${operation}).`,
          store === "open" ? "open" : "catalog",
        );
      } else {
        console.warn("Connection cache storage request missed deadline.", {
          operation: mapDeadlineOperation(operation),
          store,
          elapsedMs,
          visibilityState,
        });
      }
      const detail = `the local connection store did not answer within ${boundSeconds} seconds`;
      resume(
        Effect.fail(
          catalogError(
            operation,
            WRITE_OPERATIONS.has(operation) ? `${detail}, so the outcome is unknown` : detail,
          ),
        ),
      );
    };

    transaction = register(
      (effect, eventKind) => {
        if (settled) {
          if (lateReportHandle !== undefined) {
            const handle = lateReportHandle;
            closeLateWindow();
            handle.recordLateAnswer(eventKind, Math.max(0, Math.round(nowMs() - startedAt)));
          }
          return false;
        }
        // If a hidden renderer delayed timer delivery past the 5-minute wall-clock cap
        // and dispatched an IndexedDB event first, enforce the cap rather than bypassing it.
        if (doc !== undefined && nowMs() - startedAt >= CONNECTION_DATABASE_HIDDEN_MAX_MS) {
          onTimeout("hidden-cap");
          if (lateReportHandle !== undefined) {
            const handle = lateReportHandle;
            closeLateWindow();
            handle.recordLateAnswer(eventKind, Math.max(0, Math.round(nowMs() - startedAt)));
          }
          return false;
        }
        settled = true;
        cleanupTimers();
        detachDiagnosticListeners();
        if (
          store === "catalog" &&
          criticality === "blocking" &&
          (eventKind === "success" || eventKind === "complete")
        ) {
          markConnectionDatabaseRecoveredFromCatalog(opStartedGeneration);
        }
        resume(effect);
        return true;
      },
      listen,
      () => settled,
    );
    if (settled) {
      detachDiagnosticListeners();
      return;
    }

    if (doc === undefined) {
      // @effect-diagnostics-next-line globalTimersInEffect:off
      visibleTimer = setTimeout(
        () => onTimeout("visible-deadline"),
        CONNECTION_DATABASE_DEADLINE_MS,
      );
    } else {
      let visibleElapsedMs = 0;
      let visibleSince: number | null = null;

      const scheduleVisibleTimer = (now: number) => {
        if (visibleTimer !== undefined) {
          clearTimeout(visibleTimer);
          visibleTimer = undefined;
        }
        if (settled) return;
        if (currentVisibilityState() === "visible") {
          visibleSince = now;
          const remaining = Math.max(0, CONNECTION_DATABASE_DEADLINE_MS - visibleElapsedMs);
          if (remaining === 0) {
            onTimeout("visible-deadline");
            return;
          }
          visibleTimer = setTimeout(() => onTimeout("visible-deadline"), remaining);
        } else {
          visibleSince = null;
        }
      };

      const onVisibilityChange = () => {
        if (settled) return;
        const now = nowMs();
        if (visibleSince !== null) {
          visibleElapsedMs += Math.max(0, now - visibleSince);
          visibleSince = null;
        }
        scheduleVisibleTimer(now);
      };

      // @effect-diagnostics-next-line globalTimersInEffect:off
      capTimer = setTimeout(() => onTimeout("hidden-cap"), CONNECTION_DATABASE_HIDDEN_MAX_MS);
      if (typeof doc.addEventListener === "function") {
        doc.addEventListener("visibilitychange", onVisibilityChange);
        detachVisibility = () => {
          doc.removeEventListener?.("visibilitychange", onVisibilityChange);
        };
      }
      scheduleVisibleTimer(startedAt);
    }

    return Effect.sync(() => {
      if (!settled) {
        settled = true;
        cleanupTimers();
        closeLateWindow();
        try {
          transaction?.abort();
        } catch {
          // The transaction already committed or finished.
        }
      }
    });
  });
}

/**
 * Whether the connection catalog itself lives in IndexedDB. On protected
 * desktop hosts the catalog (saved servers, credentials, accepted storage
 * identities) is served from the native store, and an IndexedDB reset only
 * removes cached shell and thread state.
 */
export function connectionCatalogLivesInIndexedDb(): boolean {
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  return (
    bridge?.getConnectionCatalog === undefined ||
    bridge.compareAndSetConnectionCatalog === undefined
  );
}

const openDatabase = Effect.fn("web.connectionStorage.openDatabase")(function* (
  databaseName = CONNECTION_DATABASE_NAME,
) {
  let blocked = false;
  return yield* withDeadline<IDBDatabase>(
    "open",
    "open",
    "blocking",
    (resume, listen) => {
      if (typeof indexedDB === "undefined") {
        if (databaseName === CONNECTION_DATABASE_NAME) {
          reportConnectionDatabaseUnavailable("IndexedDB is unavailable in this browser context.");
        }
        resume(
          Effect.fail(catalogError("open", "IndexedDB is unavailable in this browser context.")),
          "error",
        );
        return undefined;
      }
      const request = indexedDB.open(databaseName, CONNECTION_DATABASE_VERSION);
      let openedAccepted = false;
      if (databaseName === CONNECTION_DATABASE_NAME) {
        monitorConnectionDatabaseOpenRequest(request);
      }
      listen(request, "blocked", () => {
        blocked = true;
      });
      // Kept outside diagnostic listener cleanup so an upgrade that unblocks past
      // the 60-second late-answer window still initializes all required object stores
      // instead of committing an empty schema version.
      request.addEventListener(
        "upgradeneeded",
        () => {
          if (!request.result.objectStoreNames.contains(CATALOG_STORE_NAME)) {
            request.result.createObjectStore(CATALOG_STORE_NAME);
          }
          if (!request.result.objectStoreNames.contains(SHELL_STORE_NAME)) {
            request.result.createObjectStore(SHELL_STORE_NAME);
          }
          if (!request.result.objectStoreNames.contains(THREAD_STORE_NAME)) {
            request.result.createObjectStore(THREAD_STORE_NAME);
          }
        },
        { once: true },
      );
      listen(request, "error", () => {
        resume(
          Effect.fail(catalogError("open", request.error ?? "Unknown IndexedDB error")),
          "error",
        );
      });
      listen(request, "success", () => {
        const database = request.result;
        // Close this connection when another context upgrades or deletes the
        // database, so one tab can never hold every other tab's recovery
        // hostage; later operations surface as transient errors.
        database.addEventListener("versionchange", () => {
          database.close();
        });
        openedAccepted = resume(Effect.succeed(database), "success");
      });
      // Kept outside diagnostic listener cleanup so an open that answers even past
      // the 60-second late-answer window is always closed, because the runtime already failed.
      request.addEventListener(
        "success",
        () => {
          if (!openedAccepted) {
            request.result.close();
          }
        },
        { once: true },
      );
      return undefined;
    },
    { wasBlocked: () => blocked },
  );
});

function readDatabaseValue(
  database: IDBDatabase,
  storeName: "catalog" | "shell" | "thread",
  key: IDBValidKey,
  criticality: DeadlineCriticality,
) {
  return withDeadline<unknown>("read", storeName, criticality, (resume, listen) => {
    const transaction = database.transaction(storeName, "readonly");
    const request = transaction.objectStore(storeName).get(key);
    listen(request, "error", () => {
      resume(
        Effect.fail(catalogError("read", request.error ?? "Unknown IndexedDB read error")),
        "error",
      );
    });
    listen(request, "success", () => {
      resume(Effect.succeed(request.result), "success");
    });
    return transaction;
  }).pipe(Effect.withSpan("web.connectionStorage.readDatabaseValue"));
}

function writeDatabaseValue(
  database: IDBDatabase,
  storeName: "catalog" | "shell" | "thread",
  key: IDBValidKey,
  value: unknown,
) {
  return withDeadline<void>(
    "write",
    storeName,
    "cache",
    (resume, listen) => {
      const transaction = database.transaction(storeName, "readwrite");
      listen(transaction, "error", () => {
        resume(
          Effect.fail(catalogError("write", transaction.error ?? "Unknown IndexedDB write error")),
          "error",
        );
      });
      listen(transaction, "complete", () => {
        resume(Effect.void, "complete");
      });
      // An aborted transaction rolled back, so nothing was saved and the store still answers.
      listen(transaction, "abort", () => {
        resume(
          Effect.fail(catalogError("save", "the transaction was aborted, so nothing was saved")),
          "abort",
        );
      });
      transaction.objectStore(storeName).put(value, key);
      return transaction;
    },
    { value },
  ).pipe(Effect.withSpan("web.connectionStorage.writeDatabaseValue"));
}

function compareAndSetDatabaseValue(
  database: IDBDatabase,
  storeName: "catalog",
  key: IDBValidKey,
  expected: string | null,
  next: string,
) {
  return withDeadline<boolean>(
    "compare and set",
    storeName,
    "blocking",
    (resume, listen, isSettled) => {
      const transaction = database.transaction(storeName, "readwrite");
      let matched = false;
      listen(transaction, "error", () => {
        resume(
          Effect.fail(
            catalogError(
              "compare and set",
              transaction.error ?? "Unknown IndexedDB transaction error",
            ),
          ),
          "error",
        );
      });
      listen(transaction, "abort", () => {
        resume(
          Effect.fail(
            catalogError(
              "compare and set",
              transaction.error ?? "Unknown IndexedDB transaction abort",
            ),
          ),
          "abort",
        );
      });
      listen(transaction, "complete", () => {
        resume(Effect.succeed(matched), "complete");
      });

      const store = transaction.objectStore(storeName);
      const request = store.get(key);
      listen(request, "success", () => {
        if (isSettled()) return;
        const current = typeof request.result === "string" ? request.result : null;
        if (current !== expected) return;
        matched = true;
        store.put(next, key);
      });
      return transaction;
    },
    { value: next },
  ).pipe(Effect.withSpan("web.connectionStorage.compareAndSetDatabaseValue"));
}

function compareDatabaseValue(
  database: IDBDatabase,
  storeName: "catalog",
  key: IDBValidKey,
  expected: string | null,
) {
  return withDeadline<boolean>("compare", storeName, "blocking", (resume, listen, isSettled) => {
    const transaction = database.transaction(storeName, "readwrite");
    let matched = false;
    listen(transaction, "error", () => {
      resume(
        Effect.fail(
          catalogError("compare", transaction.error ?? "Unknown IndexedDB transaction error"),
        ),
        "error",
      );
    });
    listen(transaction, "abort", () => {
      resume(
        Effect.fail(
          catalogError("compare", transaction.error ?? "Unknown IndexedDB transaction abort"),
        ),
        "abort",
      );
    });
    listen(transaction, "complete", () => {
      resume(Effect.succeed(matched), "complete");
    });

    const request = transaction.objectStore(storeName).get(key);
    listen(request, "success", () => {
      if (isSettled()) return;
      const current = typeof request.result === "string" ? request.result : null;
      matched = current === expected;
    });
    return transaction;
  }).pipe(Effect.withSpan("web.connectionStorage.compareDatabaseValue"));
}

function removeDatabaseValue(
  database: IDBDatabase,
  storeName: "shell" | "thread",
  key: IDBValidKey,
) {
  return withDeadline<void>("remove", storeName, "cache", (resume, listen) => {
    const transaction = database.transaction(storeName, "readwrite");
    listen(transaction, "error", () => {
      resume(
        Effect.fail(catalogError("remove", transaction.error ?? "Unknown IndexedDB remove error")),
        "error",
      );
    });
    listen(transaction, "complete", () => {
      resume(Effect.void, "complete");
    });
    // An aborted transaction rolled back, so nothing was saved and the store still answers.
    listen(transaction, "abort", () => {
      resume(
        Effect.fail(catalogError("save", "the transaction was aborted, so nothing was saved")),
        "abort",
      );
    });
    transaction.objectStore(storeName).delete(key);
    return transaction;
  }).pipe(Effect.withSpan("web.connectionStorage.removeDatabaseValue"));
}

function removeDatabaseValuesInRange(
  database: IDBDatabase,
  storeName: "shell" | "thread",
  range: IDBKeyRange,
) {
  return withDeadline<void>("remove", storeName, "cache", (resume, listen, isSettled) => {
    const transaction = database.transaction(storeName, "readwrite");
    listen(transaction, "error", () => {
      resume(
        Effect.fail(catalogError("remove", transaction.error ?? "Unknown IndexedDB cursor error")),
        "error",
      );
    });
    listen(transaction, "complete", () => {
      resume(Effect.void, "complete");
    });
    // An aborted transaction rolled back, so nothing was saved and the store still answers.
    listen(transaction, "abort", () => {
      resume(
        Effect.fail(catalogError("save", "the transaction was aborted, so nothing was saved")),
        "abort",
      );
    });
    const request = transaction.objectStore(storeName).openCursor(range);
    listen(request, "error", () => {
      resume(
        Effect.fail(catalogError("remove", request.error ?? "Unknown IndexedDB cursor error")),
        "error",
      );
    });
    listen(request, "success", () => {
      if (isSettled()) return;
      const cursor = request.result;
      if (cursor === null) {
        return;
      }
      cursor.delete();
      cursor.continue();
    });
    return transaction;
  }).pipe(Effect.withSpan("web.connectionStorage.removeDatabaseValuesInRange"));
}

function threadCacheKey(environmentId: EnvironmentId, threadId: ThreadId) {
  return `${environmentId}:${threadId}`;
}

const decodeCatalog = Effect.fn("web.connectionStorage.decodeCatalog")(function* (raw: string) {
  return yield* decodeConnectionCatalogDocument(raw).pipe(
    Effect.mapError((cause) => catalogError("decode", cause)),
  );
});

const encodeCatalog = Effect.fn("web.connectionStorage.encodeCatalog")(function* (
  catalog: ConnectionCatalogDocumentType,
) {
  return yield* encodeConnectionCatalogDocument(catalog).pipe(
    Effect.mapError((cause) => catalogError("encode", cause)),
  );
});

export interface CatalogBackend {
  readonly read: Effect.Effect<string | null, ConnectionTransientError>;
  readonly compare: (expected: string | null) => Effect.Effect<boolean, ConnectionTransientError>;
  readonly compareAndSet: (
    expected: string | null,
    next: string,
  ) => Effect.Effect<boolean, ConnectionTransientError>;
  readonly quarantine?: (raw: string) => Effect.Effect<void, ConnectionTransientError>;
}

export function makeCatalogBackend(database: IDBDatabase): CatalogBackend {
  const bridge = window.desktopBridge;
  if (
    bridge?.getConnectionCatalog !== undefined &&
    bridge.compareAndSetConnectionCatalog !== undefined
  ) {
    return {
      read: Effect.tryPromise({
        try: () => bridge.getConnectionCatalog!(),
        catch: (cause) => catalogError("load", cause),
      }),
      compare: (expected) => {
        if (bridge.compareConnectionCatalog === undefined) {
          return Effect.fail(
            catalogError("compare", "Desktop connection catalog comparison is unavailable."),
          );
        }
        return Effect.tryPromise({
          try: () => bridge.compareConnectionCatalog!(expected),
          catch: (cause) => catalogError("compare", cause),
        });
      },
      compareAndSet: (expected, next) => {
        if (bridge.compareAndSetConnectionCatalog === undefined) {
          return Effect.fail(
            catalogError(
              "compare and set",
              "Desktop connection catalog compare-and-set is unavailable.",
            ),
          );
        }
        return Effect.tryPromise({
          try: () => bridge.compareAndSetConnectionCatalog!(expected, next),
          catch: (cause) => catalogError("compare and set", cause),
        });
      },
    };
  }

  return {
    read: readDatabaseValue(database, CATALOG_STORE_NAME, CATALOG_KEY, "blocking").pipe(
      Effect.map((value) => (typeof value === "string" ? value : null)),
    ),
    compare: (expected) =>
      compareDatabaseValue(database, CATALOG_STORE_NAME, CATALOG_KEY, expected),
    compareAndSet: (expected, next) =>
      compareAndSetDatabaseValue(database, CATALOG_STORE_NAME, CATALOG_KEY, expected, next),
    quarantine: (raw) =>
      writeDatabaseValue(database, CATALOG_STORE_NAME, `${CATALOG_KEY}:corrupt:${Date.now()}`, raw),
  };
}

const migrateLegacyRendererCatalog = Effect.fn(
  "web.connectionStorage.migrateLegacyRendererCatalog",
)(function* (backend: CatalogBackend) {
  const bridge = window.desktopBridge;
  if (
    bridge?.getConnectionCatalog === undefined ||
    bridge.compareAndSetConnectionCatalog !== undefined
  ) {
    return;
  }

  const raw = yield* Effect.tryPromise({
    try: () => bridge.getConnectionCatalog!(),
    catch: () => catalogError("migrate", "Could not read the legacy desktop catalog."),
  });
  if (raw === null) return;
  if (bridge.clearConnectionCatalog === undefined) {
    return yield* catalogError(
      "migrate",
      "Could not clear the legacy desktop catalog after migration.",
    );
  }

  const legacyDocument =
    raw.trim() === ""
      ? Option.none<ConnectionCatalogDocumentType>()
      : yield* decodeCatalog(raw).pipe(
          Effect.map(Option.some),
          Effect.orElseSucceed(() => Option.none<ConnectionCatalogDocumentType>()),
        );
  const clearLegacyCatalog = Effect.tryPromise({
    try: () => bridge.clearConnectionCatalog!(),
    catch: () => catalogError("migrate", "Could not clear the legacy desktop catalog."),
  });

  yield* Effect.uninterruptible(
    Effect.gen(function* () {
      for (let attempt = 0; attempt < MAX_CATALOG_COMPARE_AND_SET_ATTEMPTS; attempt += 1) {
        const current = yield* backend.read;
        if (current !== null && current.trim() !== "") {
          const currentDocument = yield* decodeCatalog(current).pipe(
            Effect.map(Option.some),
            Effect.orElseSucceed(() => Option.none<ConnectionCatalogDocumentType>()),
          );
          if (Option.isSome(currentDocument) || Option.isNone(legacyDocument)) {
            return yield* clearLegacyCatalog;
          }
        } else if (Option.isNone(legacyDocument)) {
          return yield* clearLegacyCatalog;
        }

        const migrated = yield* backend.compareAndSet(current, raw);
        if (migrated) {
          if (current !== null && current.trim() !== "" && backend.quarantine !== undefined) {
            yield* backend.quarantine(current).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("Could not quarantine the replaced web connection catalog.", {
                  error: cause.message,
                }),
              ),
            );
          }
          return yield* clearLegacyCatalog;
        }
        yield* Effect.yieldNow;
      }

      return yield* catalogError(
        "migrate",
        "The browser catalog changed too many times during legacy desktop migration.",
      );
    }),
  );
});

interface CatalogStore {
  readonly health: SubscriptionRef.SubscriptionRef<ConnectionCatalogHealth>;
  readonly read: Effect.Effect<ConnectionCatalogDocumentType, ConnectionTransientError>;
  readonly reset: Effect.Effect<void, ConnectionTransientError>;
  readonly update: (
    transform: (catalog: ConnectionCatalogDocumentType) => ConnectionCatalogDocumentType,
  ) => Effect.Effect<void, ConnectionTransientError>;
  readonly modify: <A>(
    transform: (catalog: ConnectionCatalogDocumentType) => {
      readonly mutation:
        | { readonly _tag: "Keep" }
        | { readonly _tag: "Set"; readonly document: ConnectionCatalogDocumentType };
      readonly result: A;
    },
  ) => Effect.Effect<A, ConnectionTransientError>;
}

export const makeCatalogStore = Effect.fn("web.connectionStorage.makeCatalogStore")(function* (
  backend: CatalogBackend,
) {
  const health = yield* SubscriptionRef.make<ConnectionCatalogHealth>({ status: "ready" });
  const quarantinedRevision = yield* Ref.make<string | null>(null);

  const enterRecovery = Effect.fn("web.connectionStorage.enterCatalogRecovery")(function* (
    raw: string,
  ) {
    const priorRevision = yield* Ref.get(quarantinedRevision);
    if (priorRevision !== raw && backend.quarantine !== undefined) {
      yield* backend
        .quarantine(raw)
        .pipe(
          Effect.catch(() =>
            Effect.logWarning("Could not quarantine the corrupt web connection catalog."),
          ),
        );
    }
    yield* Ref.set(quarantinedRevision, raw);
    yield* SubscriptionRef.set(health, {
      status: "recovery-required",
      message: CORRUPT_CATALOG_MESSAGE,
    });
  });

  const leaveRecovery = Effect.gen(function* () {
    yield* Ref.set(quarantinedRevision, null);
    yield* SubscriptionRef.set(health, { status: "ready" });
  });

  const loadVersion = Effect.fn("web.connectionStorage.loadCatalog")(function* () {
    const raw = yield* backend.read;
    const currentHealth = yield* SubscriptionRef.get(health);
    if (raw === null || raw.trim() === "") {
      return {
        raw,
        document: EMPTY_CONNECTION_CATALOG_DOCUMENT,
        recoveryRequired: currentHealth.status === "recovery-required",
      } as const;
    }

    const decoded = yield* decodeCatalog(raw).pipe(
      Effect.map(Option.some),
      Effect.catch(() =>
        Effect.logWarning("The web connection catalog requires recovery.").pipe(
          Effect.as(Option.none<ConnectionCatalogDocumentType>()),
        ),
      ),
    );
    if (Option.isSome(decoded)) {
      if (currentHealth.status === "recovery-required") {
        yield* leaveRecovery;
      }
      return { raw, document: decoded.value, recoveryRequired: false } as const;
    }

    yield* enterRecovery(raw);
    return {
      raw,
      document: EMPTY_CONNECTION_CATALOG_DOCUMENT,
      recoveryRequired: true,
    } as const;
  });

  const read = loadVersion().pipe(Effect.map(({ document }) => document));
  const modify: CatalogStore["modify"] = Effect.fn("web.connectionStorage.modifyCatalog")(
    function* (transform) {
      for (let attempt = 0; attempt < MAX_CATALOG_COMPARE_AND_SET_ATTEMPTS; attempt += 1) {
        const { raw, document, recoveryRequired } = yield* loadVersion();
        if (recoveryRequired) {
          return yield* catalogError("update", CORRUPT_CATALOG_MESSAGE);
        }
        const transition = transform(document);
        const updated =
          transition.mutation._tag === "Keep"
            ? yield* Effect.uninterruptible(backend.compare(raw))
            : yield* Effect.uninterruptible(
                encodeCatalog(transition.mutation.document).pipe(
                  Effect.flatMap((next) => backend.compareAndSet(raw, next)),
                ),
              );
        if (updated) return transition.result;
        yield* Effect.yieldNow;
      }
      return yield* catalogError("update", "The connection catalog changed too many times.");
    },
  );
  const update: CatalogStore["update"] = (transform) =>
    modify((document) => ({
      mutation: { _tag: "Set", document: transform(document) },
      result: undefined,
    }));

  const reset = Effect.uninterruptible(
    Effect.gen(function* () {
      const emptyRaw = yield* encodeCatalog(EMPTY_CONNECTION_CATALOG_DOCUMENT);
      for (let attempt = 0; attempt < MAX_CATALOG_COMPARE_AND_SET_ATTEMPTS; attempt += 1) {
        const raw = yield* backend.read;
        if (raw !== null && raw.trim() !== "") {
          const decoded = yield* decodeCatalog(raw).pipe(Effect.option);
          if (Option.isSome(decoded)) {
            yield* leaveRecovery;
            return;
          }
          yield* enterRecovery(raw);
        }

        if (yield* backend.compareAndSet(raw, emptyRaw)) {
          yield* leaveRecovery;
          return;
        }
        yield* Effect.yieldNow;
      }
      return yield* catalogError("reset", "The connection catalog changed too many times.");
    }),
  ).pipe(Effect.withSpan("web.connectionStorage.resetCatalog"));

  return { health, modify, read, reset, update } satisfies CatalogStore;
});

export const connectionStorageLayer = Layer.effectContext(
  Effect.gen(function* () {
    const database = yield* Effect.acquireRelease(openDatabase(), (database) =>
      Effect.sync(() => database.close()),
    );
    const backend = makeCatalogBackend(database);
    yield* migrateLegacyRendererCatalog(backend);
    const catalog = yield* makeCatalogStore(backend);

    const catalogHealthStore = ConnectionCatalogHealthStore.of({
      state: catalog.health,
      reset: catalog.reset.pipe(Effect.mapError(catalogResetPersistenceError)),
    });

    const targetStore = ConnectionTargetStore.of({
      list: catalog.read.pipe(
        Effect.map((document) => document.targets),
        Effect.mapError((cause) => persistenceError("list-targets", cause)),
      ),
    });
    const registrationStore = ConnectionRegistrationStore.of({
      register: (registration) =>
        catalog
          .update((document) => registerConnectionInCatalog(document, registration))
          .pipe(Effect.mapError((cause) => persistenceError("register-connection", cause))),
      replaceConnection: (replacement) =>
        catalog
          .modify((document) => {
            const result = replaceConnectionInCatalog(document, replacement);
            return result.replaced
              ? {
                  mutation: { _tag: "Set", document: result.document },
                  result: {
                    replaced: true,
                    current: result.current,
                    previous: result.previous,
                    ...(result.acceptedIdentityUpdated === true
                      ? { acceptedIdentityUpdated: true }
                      : {}),
                  },
                }
              : {
                  mutation: { _tag: "Keep" },
                  result: {
                    replaced: false,
                    current: result.current,
                    previous: null,
                  },
                };
          })
          .pipe(Effect.mapError((cause) => persistenceError("replace-connection", cause))),
      removeIfMatching: (registration) =>
        catalog
          .modify((document) => {
            const removal = removeConnectionRegistrationFromCatalog(document, registration);
            return removal.removed
              ? {
                  mutation: { _tag: "Set", document: removal.document },
                  result: { removed: true, current: null },
                }
              : {
                  mutation: { _tag: "Keep" },
                  result: { removed: false, current: removal.current },
                };
          })
          .pipe(Effect.mapError((cause) => persistenceError("remove-connection", cause))),
      remove: (target) =>
        catalog
          .update((document) => removeConnectionFromCatalog(document, target))
          .pipe(Effect.mapError((cause) => persistenceError("remove-connection", cause))),
      relabel: (environmentId, label) =>
        catalog
          .modify((document) => {
            const renamed = relabelConnectionInCatalog(document, environmentId, label);
            return renamed === null
              ? { mutation: { _tag: "Keep" }, result: Option.none() }
              : {
                  mutation: { _tag: "Set", document: renamed.document },
                  result: Option.some(renamed.target),
                };
          })
          .pipe(Effect.mapError((cause) => persistenceError("rename-connection", cause))),
    });
    const profileStore = ProfileStore.make({
      get: (connectionId) =>
        catalog.read.pipe(
          Effect.map((document) =>
            Option.fromUndefinedOr(
              document.profiles.find((profile) => profile.connectionId === connectionId),
            ),
          ),
        ),
      put: (profile) =>
        catalog.update((document) => ({
          ...document,
          profiles: replaceCatalogValue(document.profiles, (value) => value.connectionId, profile),
        })),
      remove: (connectionId) =>
        catalog.update((document) => ({
          ...document,
          profiles: removeCatalogValue(
            document.profiles,
            (value) => value.connectionId,
            connectionId,
          ),
        })),
      compareAndSwapExpiresAt: (connectionId, expectedToken, expiresAt) =>
        catalog.modify((document) => {
          const result = compareAndSwapProfileExpiresAtInCatalog(
            document,
            connectionId,
            expectedToken,
            expiresAt,
          );
          return result.swapped
            ? { mutation: { _tag: "Set", document: result.document }, result: true }
            : { mutation: { _tag: "Keep" }, result: false };
        }),
    });
    const credentialStore = CredentialStore.make({
      get: (connectionId) =>
        catalog.read.pipe(
          Effect.map((document) =>
            Option.fromUndefinedOr(
              document.credentials.find((entry) => entry.connectionId === connectionId)?.credential,
            ),
          ),
        ),
      put: (connectionId, credential) =>
        catalog.update((document) => ({
          ...document,
          credentials: replaceCatalogValue(document.credentials, (value) => value.connectionId, {
            connectionId,
            credential,
          }),
        })),
      remove: (connectionId) =>
        catalog.update((document) => ({
          ...document,
          credentials: removeCatalogValue(
            document.credentials,
            (value) => value.connectionId,
            connectionId,
          ),
        })),
      putIfSaved: (connectionId, credential) =>
        catalog.modify((document) => {
          const next = replaceSavedConnectionCredential(document, connectionId, credential);
          return next === null
            ? { mutation: { _tag: "Keep" }, result: false }
            : { mutation: { _tag: "Set", document: next }, result: true };
        }),
      compareAndSwapCredential: (connectionId, predicate, next) =>
        catalog.modify((document) => {
          const current = document.credentials.find(
            (entry) => entry.connectionId === connectionId,
          )?.credential;
          if (current === undefined || !predicate(current)) {
            return { mutation: { _tag: "Keep" }, result: false };
          }
          const resolvedNext = typeof next === "function" ? next(current) : next;
          const updated = replaceSavedConnectionCredential(document, connectionId, resolvedNext);
          return updated === null
            ? { mutation: { _tag: "Keep" }, result: false }
            : { mutation: { _tag: "Set", document: updated }, result: true };
        }),
    });
    const remoteTokenStore = TokenStore.make({
      get: (environmentId) =>
        catalog.read.pipe(
          Effect.map((document) =>
            Option.fromUndefinedOr(
              document.remoteDpopTokens.find((token) => token.environmentId === environmentId),
            ),
          ),
        ),
      put: (token) =>
        catalog.update((document) => ({
          ...document,
          remoteDpopTokens: replaceCatalogValue(
            document.remoteDpopTokens,
            (value) => value.environmentId,
            token,
          ),
        })),
      remove: (environmentId) =>
        catalog.update((document) => ({
          ...document,
          remoteDpopTokens: removeCatalogValue(
            document.remoteDpopTokens,
            (value) => value.environmentId,
            environmentId,
          ),
        })),
    });
    const acceptedStorageIdentityStore = AcceptedStorageIdentityStore.of({
      get: (targetKey) =>
        catalog.read.pipe(
          Effect.map((document) =>
            Option.fromUndefinedOr(
              document.acceptedStorageIdentities.find(
                (identity) => identity.targetKey === targetKey,
              )?.storageInstanceId,
            ),
          ),
          Effect.mapError(() => storageIdentityPersistenceError("load-storage-identity")),
        ),
      accept: (identity) =>
        catalog
          .update((document) => ({
            ...document,
            acceptedStorageIdentities: replaceCatalogValue(
              document.acceptedStorageIdentities,
              (value) => value.targetKey,
              identity,
            ),
          }))
          .pipe(Effect.mapError(() => storageIdentityPersistenceError("accept-storage-identity"))),
      rollbackAcceptance: (identity, previousStorageInstanceId) =>
        catalog
          .modify((document) => {
            const matches = document.acceptedStorageIdentities.some(
              (candidate) =>
                candidate.targetKey === identity.targetKey &&
                candidate.storageInstanceId === identity.storageInstanceId,
            );
            if (!matches) {
              return { mutation: { _tag: "Keep" }, result: false } as const;
            }
            const withoutAttempt = removeCatalogValue(
              document.acceptedStorageIdentities,
              (candidate) => candidate.targetKey,
              identity.targetKey,
            );
            return {
              mutation: {
                _tag: "Set",
                document: {
                  ...document,
                  acceptedStorageIdentities:
                    previousStorageInstanceId === null
                      ? withoutAttempt
                      : replaceCatalogValue(withoutAttempt, (candidate) => candidate.targetKey, {
                          targetKey: identity.targetKey,
                          storageInstanceId: previousStorageInstanceId,
                        }),
                },
              },
              result: true,
            } as const;
          })
          .pipe(Effect.mapError(() => storageIdentityPersistenceError("accept-storage-identity"))),
      transition: (targetKey, decide) =>
        catalog
          .modify((document) => {
            const acceptedStorageInstanceId =
              document.acceptedStorageIdentities.find(
                (identity) => identity.targetKey === targetKey,
              )?.storageInstanceId ?? null;
            const transition = decide(acceptedStorageInstanceId);
            if (transition.mutation._tag === "Keep") {
              return { mutation: { _tag: "Keep" }, result: transition.result };
            }
            return {
              mutation: {
                _tag: "Set",
                document: {
                  ...document,
                  acceptedStorageIdentities: replaceCatalogValue(
                    document.acceptedStorageIdentities,
                    (value) => value.targetKey,
                    {
                      targetKey,
                      storageInstanceId: transition.mutation.storageInstanceId,
                    },
                  ),
                },
              },
              result: transition.result,
            };
          })
          .pipe(Effect.mapError(() => storageIdentityPersistenceError("accept-storage-identity"))),
    });
    const cacheStore = EnvironmentCacheStore.of({
      loadShell: (environmentId) =>
        readDatabaseValue(database, SHELL_STORE_NAME, environmentId, "cache").pipe(
          Effect.flatMap((raw) => {
            if (typeof raw !== "string") {
              return Effect.succeed(Option.none());
            }
            return decodeStoredShellSnapshot(raw).pipe(
              Effect.mapError((cause) => persistenceError("load-shell", cause)),
              Effect.map((stored) =>
                stored.environmentId === environmentId
                  ? Option.some(stored.snapshot)
                  : Option.none(),
              ),
            );
          }),
          Effect.mapError((cause) =>
            cause._tag === "ConnectionPersistenceError"
              ? cause
              : persistenceError("load-shell", cause),
          ),
        ),
      saveShell: (environmentId, snapshot) =>
        Effect.gen(function* () {
          const encoded = yield* encodeStoredShellSnapshot({
            schemaVersion: SHELL_SNAPSHOT_CACHE_SCHEMA_VERSION,
            environmentId,
            snapshot,
          }).pipe(Effect.mapError((cause) => persistenceError("save-shell", cause)));
          yield* writeDatabaseValue(database, SHELL_STORE_NAME, environmentId, encoded);
        }).pipe(
          Effect.mapError((cause) =>
            cause._tag === "ConnectionPersistenceError"
              ? cause
              : persistenceError("save-shell", cause),
          ),
        ),
      loadThread: (environmentId, threadId) =>
        readDatabaseValue(
          database,
          THREAD_STORE_NAME,
          threadCacheKey(environmentId, threadId),
          "cache",
        ).pipe(
          Effect.flatMap((raw) => {
            if (typeof raw !== "string") {
              return Effect.succeed(Option.none());
            }
            return decodeStoredThreadSnapshot(raw).pipe(
              Effect.mapError((cause) => persistenceError("load-thread", cause)),
              Effect.map((stored) =>
                stored.environmentId === environmentId && stored.threadId === threadId
                  ? Option.some({ thread: stored.thread, resumeFrom: stored.resumeFrom ?? null })
                  : Option.none(),
              ),
            );
          }),
          Effect.mapError((cause) =>
            cause._tag === "ConnectionPersistenceError"
              ? cause
              : persistenceError("load-thread", cause),
          ),
        ),
      saveThread: (environmentId, { thread, resumeFrom }) =>
        Effect.gen(function* () {
          const encoded = yield* encodeStoredThreadSnapshot({
            schemaVersion: 1,
            environmentId,
            threadId: thread.id,
            thread,
            resumeFrom,
          }).pipe(Effect.mapError((cause) => persistenceError("save-thread", cause)));
          yield* writeDatabaseValue(
            database,
            THREAD_STORE_NAME,
            threadCacheKey(environmentId, thread.id),
            encoded,
          );
        }).pipe(
          Effect.mapError((cause) =>
            cause._tag === "ConnectionPersistenceError"
              ? cause
              : persistenceError("save-thread", cause),
          ),
        ),
      removeThread: (environmentId, threadId) =>
        removeDatabaseValue(
          database,
          THREAD_STORE_NAME,
          threadCacheKey(environmentId, threadId),
        ).pipe(Effect.mapError((cause) => persistenceError("remove-thread", cause))),
      clear: (environmentId) =>
        Effect.all(
          [
            removeDatabaseValue(database, SHELL_STORE_NAME, environmentId),
            removeDatabaseValuesInRange(
              database,
              THREAD_STORE_NAME,
              IDBKeyRange.bound(`${environmentId}:`, `${environmentId}:\uffff`),
            ),
          ],
          { concurrency: "unbounded", discard: true },
        ).pipe(Effect.mapError((cause) => persistenceError("clear-environment", cause))),
    });

    return Context.make(ConnectionTargetStore, targetStore).pipe(
      Context.add(ConnectionRegistrationStore, registrationStore),
      Context.add(ProfileStore.ConnectionProfileStore, profileStore),
      Context.add(CredentialStore.ConnectionCredentialStore, credentialStore),
      Context.add(TokenStore.RemoteDpopAccessTokenStore, remoteTokenStore),
      Context.add(AcceptedStorageIdentityStore, acceptedStorageIdentityStore),
      Context.add(ConnectionCatalogHealthStore, catalogHealthStore),
      Context.add(EnvironmentCacheStore, cacheStore),
    );
  }),
);
