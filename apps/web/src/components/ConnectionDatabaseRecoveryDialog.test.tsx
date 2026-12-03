// @vitest-environment happy-dom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("./ui/dialog", () => {
  const passthrough = ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
    <div {...props}>{children}</div>
  );
  return {
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? <div>{children}</div> : null,
    DialogDescription: passthrough,
    DialogFooter: passthrough,
    DialogHeader: passthrough,
    DialogPanel: passthrough,
    DialogPopup: ({
      showCloseButton: _showCloseButton,
      ...props
    }: React.HTMLAttributes<HTMLDivElement> & { showCloseButton?: boolean }) => <div {...props} />,
    DialogTitle: passthrough,
  };
});
// The readiness attribute reads the live connection runtime, which these tests do not build.
vi.mock("../connection/connectionStoreReadiness", () => ({
  useConnectionStoreReadinessAttribute: () => undefined,
}));
vi.mock("./ui/button", () => ({
  Button: (props: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props} />,
}));

import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import {
  monitorConnectionDatabaseOpenRequest,
  reportConnectionDatabaseTimedOut,
  reportConnectionDatabaseUnavailable,
  resetConnectionDatabaseHealthForTest,
} from "../connection/databaseHealth";
import { makeCatalogBackend } from "../connection/storage";
import { ConnectionDatabaseRecoveryDialog } from "./ConnectionDatabaseRecoveryDialog";

class FakeRequest extends EventTarget implements IDBOpenDBRequest {
  error: DOMException | null = null;
  onblocked: ((this: IDBOpenDBRequest, ev: IDBVersionChangeEvent) => unknown) | null = null;
  onerror: ((this: IDBRequest<IDBDatabase>, ev: Event) => unknown) | null = null;
  onsuccess: ((this: IDBRequest<IDBDatabase>, ev: Event) => unknown) | null = null;
  onupgradeneeded: ((this: IDBOpenDBRequest, ev: IDBVersionChangeEvent) => unknown) | null = null;
  readyState: IDBRequestReadyState = "pending";
  result = {} as IDBDatabase;
  source = {} as IDBObjectStore;
  transaction = null;

  fire(type: string): void {
    if (this.readyState === "done") throw new Error("IndexedDB request already settled");
    if (type === "success" || type === "error") this.readyState = "done";
    this.dispatchEvent(new Event(type));
  }
}

let container: HTMLDivElement;
let root: Root;

function button(text: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll("button")).find((entry) =>
    entry.textContent?.includes(text),
  );
  expect(match).toBeDefined();
  return match!;
}

function acknowledgementCheckbox(): HTMLInputElement {
  const match = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
  expect(match).not.toBeNull();
  return match!;
}

function publishOpenEvent(type: "blocked" | "error", error?: DOMException): void {
  const request = new FakeRequest();
  request.error = error ?? null;
  monitorConnectionDatabaseOpenRequest(request);
  request.fire(type);
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  resetConnectionDatabaseHealthForTest();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  resetConnectionDatabaseHealthForTest();
  vi.unstubAllGlobals();
});

describe("ConnectionDatabaseRecoveryDialog", () => {
  it("offers the acknowledged reset for WebKit's permanent database-file failure", async () => {
    publishOpenEvent(
      "error",
      new DOMException("Unable to establish IDB database file", "UnknownError"),
    );
    const deleteDatabase = vi.fn(async () => "deleted" as const);
    const reloadPage = vi.fn();
    await act(async () => {
      root.render(
        <ConnectionDatabaseRecoveryDialog
          deleteDatabase={deleteDatabase}
          reloadPage={reloadPage}
        />,
      );
    });

    expect(container.textContent).toContain("Connection database needs reset");
    expect(container.textContent).toContain(
      "This BiBCode build uses an older browser engine than the one that last wrote its connection data, so the connection database cannot be opened.",
    );
    await act(async () => button("Reset saved connection data").click());
    expect(deleteDatabase).not.toHaveBeenCalled();
    expect(button("Delete saved connection data").disabled).toBe(true);

    await act(async () => acknowledgementCheckbox().click());
    expect(button("Delete saved connection data").disabled).toBe(false);
    await act(async () => button("Delete saved connection data").click());
    expect(deleteDatabase).toHaveBeenCalledOnce();
    expect(reloadPage).toHaveBeenCalledOnce();
  });

  it("requires a separate acknowledged confirmation that a double-click cannot trigger", async () => {
    publishOpenEvent("error", new DOMException("newer database", "VersionError"));
    const deleteDatabase = vi.fn(async () => "deleted" as const);
    const reloadPage = vi.fn();
    await act(async () => {
      root.render(
        <ConnectionDatabaseRecoveryDialog
          deleteDatabase={deleteDatabase}
          reloadPage={reloadPage}
        />,
      );
    });

    for (const text of [
      "Saved remote servers",
      "Connection credentials",
      "Accepted storage identities",
      "Cached environment shell state",
      "Cached thread state",
    ]) {
      expect(container.textContent).toContain(text);
    }
    expect(button("Reload").disabled).toBe(false);
    expect(deleteDatabase).not.toHaveBeenCalled();
    expect(button("Reset saved connection data").getAttribute("aria-expanded")).toBe("false");
    await act(async () => button("Reset saved connection data").click());
    await act(async () => button("Reset saved connection data").click());
    expect(deleteDatabase).not.toHaveBeenCalled();
    expect(container.textContent).toContain("cannot be undone");
    expect(button("Reset saved connection data").getAttribute("aria-expanded")).toBe("true");
    expect(button("Reset saved connection data").getAttribute("aria-controls")).toBe(
      "connection-database-reset-confirmation",
    );
    expect(button("Delete saved connection data").disabled).toBe(true);
    expect(document.activeElement).toBe(acknowledgementCheckbox());

    await act(async () => acknowledgementCheckbox().click());
    expect(button("Delete saved connection data").disabled).toBe(false);
    await act(async () => button("Delete saved connection data").click());

    expect(deleteDatabase).toHaveBeenCalledOnce();
    expect(reloadPage).toHaveBeenCalledOnce();
  });

  it("omits catalog categories on a protected desktop where they are not deleted", async () => {
    // The reset only drops the IndexedDB database; on a protected desktop the
    // catalog (servers, credentials, identities) lives in the native store,
    // so listing it as deleted would be a false purge assurance.
    vi.stubGlobal("window", {
      desktopBridge: {
        getConnectionCatalog: vi.fn(),
        compareAndSetConnectionCatalog: vi.fn(),
      },
    });
    publishOpenEvent("error", new DOMException("newer database", "VersionError"));
    await act(async () => {
      root.render(
        <ConnectionDatabaseRecoveryDialog deleteDatabase={vi.fn()} reloadPage={vi.fn()} />,
      );
    });

    expect(container.textContent).toContain("Cached environment shell state");
    expect(container.textContent).toContain("Cached thread state");
    expect(container.textContent).not.toContain("Saved remote servers");
    expect(container.textContent).not.toContain("Connection credentials");
    expect(container.textContent).not.toContain("Accepted storage identities");
  });

  it("reloads only after successful deletion", async () => {
    publishOpenEvent("error", new DOMException("newer database", "VersionError"));
    const reloadPage = vi.fn();
    await act(async () => {
      root.render(
        <ConnectionDatabaseRecoveryDialog
          deleteDatabase={async () => "deleted"}
          reloadPage={reloadPage}
        />,
      );
    });

    await act(async () => button("Reset saved connection data").click());
    await act(async () => acknowledgementCheckbox().click());
    await act(async () => button("Delete saved connection data").click());
    expect(reloadPage).toHaveBeenCalledOnce();
  });

  it("keeps a blocked deletion visibly pending and reloads after its later success", async () => {
    publishOpenEvent("error", new DOMException("newer database", "VersionError"));
    const deletion = new FakeRequest();
    vi.stubGlobal("indexedDB", {
      deleteDatabase: () => deletion,
    });
    const reloadPage = vi.fn();
    await act(async () => {
      root.render(<ConnectionDatabaseRecoveryDialog reloadPage={reloadPage} />);
    });

    await act(async () => button("Reset saved connection data").click());
    await act(async () => acknowledgementCheckbox().click());
    await act(async () => button("Delete saved connection data").click());
    expect(button("Deleting…").disabled).toBe(true);
    expect(button("Reload").disabled).toBe(false);
    await act(async () => deletion.fire("blocked"));

    expect(container.textContent).toContain("queued");
    expect(container.textContent).toContain("pending");
    expect(reloadPage).not.toHaveBeenCalled();

    await act(async () => deletion.fire("success"));
    expect(reloadPage).toHaveBeenCalledOnce();
  });

  it("does not reload when a blocked deletion later fails", async () => {
    publishOpenEvent("error", new DOMException("newer database", "VersionError"));
    const deletion = new FakeRequest();
    vi.stubGlobal("indexedDB", {
      deleteDatabase: () => deletion,
    });
    const reloadPage = vi.fn();
    await act(async () => {
      root.render(<ConnectionDatabaseRecoveryDialog reloadPage={reloadPage} />);
    });

    await act(async () => button("Reset saved connection data").click());
    await act(async () => acknowledgementCheckbox().click());
    await act(async () => button("Delete saved connection data").click());
    await act(async () => deletion.fire("blocked"));
    deletion.error = new DOMException("deletion denied", "UnknownError");
    await act(async () => deletion.fire("error"));

    expect(container.textContent).toContain("could not be deleted");
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(reloadPage).not.toHaveBeenCalled();
  });

  it("explains a reset whose deletion did not answer once, with no reset left", async () => {
    publishOpenEvent("error", new DOMException("newer database", "VersionError"));
    const message = "The local connection store did not answer the request to delete it.";
    const deleteDatabase = vi.fn(async (): Promise<"deleted"> => {
      reportConnectionDatabaseTimedOut(message, "delete");
      throw new Error(message);
    });
    const reloadPage = vi.fn();
    await act(async () => {
      root.render(
        <ConnectionDatabaseRecoveryDialog
          deleteDatabase={deleteDatabase}
          reloadPage={reloadPage}
        />,
      );
    });
    await act(async () => button("Reset saved connection data").click());
    await act(async () => acknowledgementCheckbox().click());
    await act(async () => button("Delete saved connection data").click());

    expect(container.textContent).toContain("Connection storage is not responding");
    expect(container.textContent?.split(message)).toHaveLength(2);
    expect(container.textContent).not.toContain("Reset saved connection data");
    expect(reloadPage).not.toHaveBeenCalled();
  });

  it("tells the user to restart when the store did not answer, and offers no reset", async () => {
    const reloadPage = vi.fn();
    const copyText = vi.fn(async () => undefined);
    await act(async () => {
      reportConnectionDatabaseTimedOut(
        "The local connection store did not answer within 10 seconds while opening it.",
        "open",
      );
      root.render(<ConnectionDatabaseRecoveryDialog reloadPage={reloadPage} copyText={copyText} />);
    });

    expect(container.textContent).toContain("Connection storage is not responding");
    expect(container.textContent).toContain("Quit BiBCode and open it again");
    const labels = Array.from(container.querySelectorAll("button")).map(
      (entry) => entry.textContent,
    );
    expect(labels).toEqual(["Copy diagnostics"]);
    expect(labels).not.toContain("Reload");
    expect(labels).not.toContain("Reset saved connection data");
    await act(async () => button("Copy diagnostics").click());
    expect(copyText).toHaveBeenCalledWith(expect.stringContaining("did not answer"));
  });

  effectIt.effect(
    "dismisses automatically when a subsequent blocking catalog op succeeds on an open handle, but never for quarantine or open timeouts",
    () =>
      Effect.gen(function* () {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
        return yield* Effect.ensuring(
          Effect.gen(function* () {
            class SilentTarget extends EventTarget {
              result: unknown = undefined;
              error: unknown = null;
              readonly abort = vi.fn();
              fire(type: string): void {
                this.dispatchEvent(new Event(type));
              }
            }
            const requests: SilentTarget[] = [];
            const transactions: SilentTarget[] = [];
            const database = {
              addEventListener: () => undefined,
              close: vi.fn(),
              transaction: () => {
                const tx = new SilentTarget();
                transactions.push(tx);
                const makeReq = () => {
                  const req = new SilentTarget();
                  requests.push(req);
                  return req;
                };
                return Object.assign(tx, {
                  objectStore: () => ({ get: makeReq, put: makeReq }),
                });
              },
            } as unknown as IDBDatabase;
            const backend = makeCatalogBackend(database);

            yield* Effect.promise(() =>
              act(async () => {
                root.render(<ConnectionDatabaseRecoveryDialog reloadPage={vi.fn()} />);
              }),
            );

            // Best-effort catalog quarantine write timeout must NOT open the dialog.
            const quarantineFiber = yield* Effect.forkDetach(backend.quarantine!("corrupt"), {
              startImmediately: true,
            });
            yield* Effect.promise(() =>
              act(async () => {
                await vi.advanceTimersByTimeAsync(10_000);
              }),
            );
            yield* Fiber.await(quarantineFiber);
            expect(container.textContent).toBe("");

            // Blocking catalog read timeout opens the Quit-only dialog.
            const staleRead = yield* Effect.forkDetach(backend.read, { startImmediately: true });
            const timedOutRead = yield* Effect.forkDetach(backend.read, { startImmediately: true });
            const staleReq = requests[requests.length - 2]!;
            yield* Effect.promise(() =>
              act(async () => {
                await vi.advanceTimersByTimeAsync(10_000);
              }),
            );
            yield* Fiber.await(timedOutRead);
            expect(container.textContent).toContain("Connection storage is not responding");
            expect(container.textContent).toContain("Quit BiBCode and open it again");
            expect(
              Array.from(container.querySelectorAll("button")).map((b) => b.textContent),
            ).toEqual(["Copy diagnostics"]);

            // A stale pre-timeout request answering late does NOT dismiss the dialog.
            yield* Effect.promise(() =>
              act(async () => {
                staleReq.result = null;
                staleReq.fire("success");
              }),
            );
            yield* Fiber.await(staleRead);
            expect(container.textContent).toContain("Connection storage is not responding");

            // A subsequent blocking catalog read started after the timeout dismisses the dialog.
            const recoveryRead = yield* Effect.forkDetach(backend.read, {
              startImmediately: true,
            });
            const recoveryReq = requests[requests.length - 1]!;
            recoveryReq.result = null;
            yield* Effect.promise(() =>
              act(async () => {
                recoveryReq.fire("success");
              }),
            );
            yield* Fiber.await(recoveryRead);
            expect(container.textContent).toBe("");

            // An open timeout is never dismissed by a subsequent catalog read.
            yield* Effect.promise(() =>
              act(async () => {
                reportConnectionDatabaseTimedOut("open timed out", "open");
              }),
            );
            expect(container.textContent).toContain("Connection storage is not responding");
            const postOpenRead = yield* Effect.forkDetach(backend.read, {
              startImmediately: true,
            });
            const postOpenReq = requests[requests.length - 1]!;
            postOpenReq.result = null;
            yield* Effect.promise(() =>
              act(async () => {
                postOpenReq.fire("success");
              }),
            );
            yield* Fiber.await(postOpenRead);
            expect(container.textContent).toContain("Connection storage is not responding");
          }),
          Effect.sync(() => {
            vi.useRealTimers();
          }),
        );
      }),
  );

  it("keeps blocked and generic unavailable recovery non-destructive", async () => {
    publishOpenEvent("blocked");
    const reloadPage = vi.fn();
    await act(async () => {
      root.render(<ConnectionDatabaseRecoveryDialog reloadPage={reloadPage} />);
    });
    expect(container.textContent).toContain("Connection database is blocked");
    expect(container.textContent).not.toContain("Reset saved connection data");

    const copyText = vi.fn(async () => undefined);
    await act(async () => {
      reportConnectionDatabaseUnavailable("open denied");
      root.render(<ConnectionDatabaseRecoveryDialog reloadPage={reloadPage} copyText={copyText} />);
    });
    await act(async () => button("Copy diagnostics").click());
    expect(copyText).toHaveBeenCalledWith(expect.stringContaining("unavailable"));
  });
});
