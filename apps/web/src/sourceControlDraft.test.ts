// @vitest-environment happy-dom

import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createJSONStorage } from "zustand/middleware";

import { SourceControlDraftConflict } from "./components/SourceControlDraftConflict";
import {
  appendCoAuthorTrailers,
  sourceControlDraftKey,
  useSourceControlDraft,
} from "./sourceControlDraft";
import { useSourceControlPanelStore } from "./sourceControlPanelStore";

const STORAGE_KEY = "bibcode:source-control-panel-state:v1";
const persisted = new Map<string, string>();
/** While set, the storage refuses new draft entries, as a full disk does. */
let refusing = false;
const storage = {
  getItem: (name: string) => persisted.get(name) ?? null,
  setItem: (name: string, value: string) => {
    if (refusing && name.includes(":draft:")) {
      throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    }
    persisted.set(name, value);
  },
  removeItem: (name: string) => {
    persisted.delete(name);
  },
};
const draftEntry = (cwdKey: string) => `${STORAGE_KEY}:draft:${cwdKey}`;
/** A folder's draft as saved in its own entry. */
const saved = (cwdKey: string) => {
  const entry = persisted.get(draftEntry(cwdKey));
  return entry === undefined ? undefined : JSON.parse(entry).state;
};

/**
 * A browser tab: its own copy of the store over the one shared storage. A tab hears of the
 * others' saves only when `hearSaves` fires the `storage` events, as a browser does later.
 */
interface Tab {
  readonly store: () => ReturnType<typeof useSourceControlPanelStore.getState>;
}
async function openTab(): Promise<Tab> {
  vi.resetModules();
  const { useSourceControlPanelStore: tabStore } = await import("./sourceControlPanelStore");
  tabStore.persist.setOptions({ storage: createJSONStorage(() => storage) });
  tabStore.setState({ byThreadKey: {}, byCwdKey: {} });
  return { store: () => tabStore.getState() };
}
function hearSaves() {
  for (const name of persisted.keys()) {
    if (name.startsWith(`${STORAGE_KEY}:draft:`)) {
      window.dispatchEvent(new StorageEvent("storage", { key: name }));
    }
  }
}

let container: HTMLDivElement;
let root: Root | null;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  persisted.clear();
  refusing = false;
  useSourceControlPanelStore.persist.setOptions({ storage: createJSONStorage(() => storage) });
  useSourceControlPanelStore.setState({ byThreadKey: {}, byCwdKey: {} });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  container.remove();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
});

describe("sourceControlDraftKey", () => {
  it("keys a draft by environment and cwd, so ids cannot collide across environments", () => {
    const a = sourceControlDraftKey({ environmentId: "env-a", cwd: "/repo" });
    const b = sourceControlDraftKey({ environmentId: "env-b", cwd: "/repo" });
    expect(a).not.toEqual(b);
    expect(sourceControlDraftKey({ environmentId: "env-a", cwd: "/repo/" })).toEqual(a);
  });
});

describe("checkout-keyed co-authors and undo draft restoration", () => {
  it("persists co-authors per checkout and restores summary, description, and co-authors together", () => {
    const cwdKey = sourceControlDraftKey({ environmentId: "env-a", cwd: "/repo" });
    const store = useSourceControlPanelStore.getState();

    store.restoreCwdUndoDraft(cwdKey, "Undo title\n\nUndo body", [
      { name: "Grace Hopper", email: "grace@example.test" },
    ]);

    expect(useSourceControlPanelStore.getState().byCwdKey[cwdKey]).toMatchObject({
      message: "Undo title\n\nUndo body",
      coAuthors: [{ name: "Grace Hopper", email: "grace@example.test" }],
    });
    expect(saved(cwdKey)).toMatchObject({
      message: "Undo title\n\nUndo body",
      coAuthors: [{ name: "Grace Hopper", email: "grace@example.test" }],
    });

    useSourceControlPanelStore.getState().clearCwdDraft(cwdKey, "Undo title\n\nUndo body");
    expect(useSourceControlPanelStore.getState().byCwdKey[cwdKey]).toBeUndefined();
  });

  it("preserves an existing checkout draft (summary, description, and co-authors) in recoverable alternatives on restoreCwdUndoDraft", () => {
    const cwdKey = sourceControlDraftKey({ environmentId: "env-a", cwd: "/repo" });
    const store = useSourceControlPanelStore.getState();
    const alice = { name: "Alice Example", email: "alice@example.test" };
    const bob = { name: "Bob Example", email: "bob@example.test" };

    store.setCwdMessage(cwdKey, "Original WIP summary\n\nOriginal WIP description");
    store.setCwdCoAuthors(cwdKey, [alice]);

    useSourceControlPanelStore
      .getState()
      .restoreCwdUndoDraft(cwdKey, "Undone commit summary\n\nUndone commit body", [bob]);

    const active = useSourceControlPanelStore.getState().byCwdKey[cwdKey];
    expect(active).toMatchObject({
      message: "Undone commit summary\n\nUndone commit body",
      coAuthors: [bob],
      alternateDrafts: [
        {
          message: "Original WIP summary\n\nOriginal WIP description",
          coAuthors: [alice],
        },
      ],
    });
    expect(saved(cwdKey)).toMatchObject({
      message: "Undone commit summary\n\nUndone commit body",
      coAuthors: [bob],
      alternateDrafts: [
        {
          message: "Original WIP summary\n\nOriginal WIP description",
          coAuthors: [alice],
        },
      ],
    });

    // Recovering the displaced draft puts both its message and co-authors back and preserves the undo draft.
    useSourceControlPanelStore.getState().useCwdAlternateDraft(cwdKey, {
      message: "Original WIP summary\n\nOriginal WIP description",
      coAuthors: [alice],
    });

    expect(useSourceControlPanelStore.getState().byCwdKey[cwdKey]).toMatchObject({
      message: "Original WIP summary\n\nOriginal WIP description",
      coAuthors: [alice],
      alternateDrafts: [
        {
          message: "Undone commit summary\n\nUndone commit body",
          coAuthors: [bob],
        },
      ],
    });
  });

  it("preserves a displaced draft that only has co-authors when restoreCwdUndoDraft runs", () => {
    const cwdKey = sourceControlDraftKey({ environmentId: "env-a", cwd: "/repo" });
    const alice = { name: "Alice Example", email: "alice@example.test" };
    useSourceControlPanelStore.getState().setCwdCoAuthors(cwdKey, [alice]);

    useSourceControlPanelStore.getState().restoreCwdUndoDraft(cwdKey, "Undone title", []);

    expect(saved(cwdKey)).toMatchObject({
      message: "Undone title",
      alternateDrafts: [{ message: "", coAuthors: [alice] }],
    });
  });

  it("appends Co-Authored-By trailers without duplicates and preserves existing trailer paragraphs", () => {
    const ada = { name: "Ada Lovelace", email: "ada@example.test" };
    const grace = { name: "Grace Hopper", email: "grace@example.test" };

    expect(appendCoAuthorTrailers("Fix race condition", [ada, grace])).toBe(
      "Fix race condition\n\nCo-Authored-By: Ada Lovelace <ada@example.test>\nCo-Authored-By: Grace Hopper <grace@example.test>",
    );
    expect(
      appendCoAuthorTrailers(
        "Fix race condition\n\nCo-authored-by: Ada Lovelace <ADA@example.test>",
        [ada, grace],
      ),
    ).toBe(
      "Fix race condition\n\nCo-authored-by: Ada Lovelace <ADA@example.test>\nCo-Authored-By: Grace Hopper <grace@example.test>",
    );
    expect(appendCoAuthorTrailers("", [ada])).toBe("");
  });
});

describe("source control store loading", () => {
  it("loads when the browser denies storage access", async () => {
    const denied = vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
      throw new DOMException("Access is denied.", "SecurityError");
    });
    try {
      vi.resetModules();
      const { useSourceControlPanelStore: tabStore } = await import("./sourceControlPanelStore");
      expect(tabStore.getState().byCwdKey).toEqual({});
    } finally {
      denied.mockRestore();
    }
  });

  it("loads when the saved state is malformed", async () => {
    window.localStorage.setItem(STORAGE_KEY, "{not json");
    try {
      vi.resetModules();
      const { useSourceControlPanelStore: tabStore } = await import("./sourceControlPanelStore");
      expect(tabStore.getState().byCwdKey).toEqual({});
    } finally {
      window.localStorage.removeItem(STORAGE_KEY);
    }
  });
});

describe("source control draft persistence", () => {
  it("migrates a v1 thread-keyed draft without losing the half-written message", async () => {
    persisted.set(
      STORAGE_KEY,
      JSON.stringify({
        version: 1,
        state: { byThreadKey: { "env-a:thread-a": { message: "Keep this draft" } } },
      }),
    );

    await useSourceControlPanelStore.persist.rehydrate();

    expect(useSourceControlPanelStore.getState().byThreadKey).toEqual({
      "env-a:thread-a": { message: "Keep this draft" },
    });
    expect(useSourceControlPanelStore.getState().byCwdKey).toEqual({});

    useSourceControlPanelStore.getState().promoteThreadDraft("env-a:thread-a", "env-a::/repo");
    expect(useSourceControlPanelStore.getState().byCwdKey).toEqual({
      "env-a::/repo": { message: "Keep this draft" },
    });
    expect(useSourceControlPanelStore.getState().byThreadKey).toEqual({});
  });

  it("saves each checkout draft in its own entry and migrates the shared one to them", async () => {
    persisted.set(
      STORAGE_KEY,
      JSON.stringify({
        version: 2,
        state: {
          byThreadKey: { "env-a:thread-a": { message: "Legacy" } },
          byCwdKey: { "env-a::/one": { message: "One" }, "env-a::/two": { message: "Two" } },
        },
      }),
    );
    persisted.set(
      draftEntry("env-a::/two"),
      JSON.stringify({ version: 1, state: { message: "Newer" } }),
    );

    await useSourceControlPanelStore.persist.rehydrate();

    expect(saved("env-a::/one")).toEqual({ message: "One" });
    // A draft already saved for the folder is kept as an alternate, not overwritten.
    expect(saved("env-a::/two")).toEqual({ message: "Two", alternates: ["Newer"] });
    expect(useSourceControlPanelStore.getState().byCwdKey["env-a::/one"]).toEqual({
      message: "One",
    });
    const blob = JSON.parse(persisted.get(STORAGE_KEY)!);
    expect(blob.version).toBe(3);
    expect(blob.state.byCwdKey).toBeUndefined();
    expect(blob.state.byThreadKey).toEqual({ "env-a:thread-a": { message: "Legacy" } });
  });

  it("clears only the requested checkout draft", () => {
    const store = useSourceControlPanelStore.getState();
    store.setCwdMessage("env-a::/one", "One");
    store.setCwdMessage("env-a::/two", "Two");

    useSourceControlPanelStore.getState().clearCwdDraft("env-a::/one", "One");

    expect(useSourceControlPanelStore.getState().byCwdKey).toEqual({
      "env-a::/two": { message: "Two" },
    });
    expect(saved("env-a::/one")).toBeUndefined();
  });
});

describe("source control drafts when storage is full", () => {
  it("keeps what is typed in memory, and warns once, when every save throws", () => {
    const quota = () => {
      throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    };
    useSourceControlPanelStore.persist.setOptions({
      // A full disk refuses the new draft entries; the panel's own entry is unchanged from before.
      storage: createJSONStorage(() => ({
        ...storage,
        setItem: (name: string, value: string) =>
          name.includes(":draft:") ? quota() : storage.setItem(name, value),
      })),
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const key = "env-a::/full";
    const store = () => useSourceControlPanelStore.getState();

    store().setCwdMessage(key, "Typed");
    store().setCwdMessage(key, "Typed and pasted");
    expect(store().byCwdKey[key]).toEqual({ message: "Typed and pasted" });
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

describe("source control drafts that storage refused", () => {
  const warn = () => vi.spyOn(console, "warn").mockImplementation(() => {});

  it("keeps old drafts in the saved entry until each is copied, and copies them next load", async () => {
    const oldBlob = {
      version: 2,
      state: { byCwdKey: { "env-a::/migrate-one": { message: "One" } } },
    };
    persisted.set(STORAGE_KEY, JSON.stringify(oldBlob));
    refusing = true;
    const spy = warn();

    await useSourceControlPanelStore.persist.rehydrate();

    expect(useSourceControlPanelStore.getState().byCwdKey["env-a::/migrate-one"]?.message).toBe(
      "One",
    );
    expect(saved("env-a::/migrate-one")).toBeUndefined();
    const kept = JSON.parse(persisted.get(STORAGE_KEY)!);
    expect(kept.version).toBe(3);
    expect(kept.state.byCwdKey).toEqual({ "env-a::/migrate-one": { message: "One" } });
    spy.mockRestore();

    // The next load, with room again, copies it and drops it from the saved entry.
    refusing = false;
    window.localStorage.setItem(STORAGE_KEY, persisted.get(STORAGE_KEY)!);
    vi.resetModules();
    const reopened = await import("./sourceControlPanelStore");
    const entry = window.localStorage.getItem(draftEntry("env-a::/migrate-one"));
    expect(JSON.parse(entry!).state).toEqual({ message: "One" });
    expect(reopened.useSourceControlPanelStore.getState().byCwdKey["env-a::/migrate-one"]).toEqual({
      message: "One",
    });
    expect(JSON.parse(window.localStorage.getItem(STORAGE_KEY)!).state.byCwdKey).toBeUndefined();
    window.localStorage.clear();
  });

  it("keeps an unsaved edit as the message when another tab saves, and offers theirs", async () => {
    const key = "env-a::/refused-event";
    const [a, b] = [await openTab(), await openTab()];
    const spy = warn();
    refusing = true;
    a.store().setCwdMessage(key, "A typed, not saved");
    refusing = false;
    b.store().setCwdMessage(key, "B saved");
    spy.mockRestore();

    await act(async () => hearSaves());

    const expected = { message: "A typed, not saved", alternates: ["B saved"] };
    expect(a.store().byCwdKey[key]).toEqual(expected);
    expect(saved(key)).toEqual(expected);
  });

  it("keeps newer unsaved text when a delayed commit of the saved text lands", async () => {
    const key = "env-a::/refused-commit";
    const a = await openTab();
    a.store().setCwdMessage(key, "Sent");
    const spy = warn();
    refusing = true;
    a.store().setCwdMessage(key, "Newer, not saved");
    refusing = false;
    spy.mockRestore();

    a.store().clearCwdDraft(key, "Sent");

    expect(a.store().byCwdKey[key]).toEqual({ message: "Newer, not saved" });
    expect(saved(key)).toBeUndefined();
  });
});

describe("source control drafts in several tabs (#219)", () => {
  const ONE = "env-a::/one";
  const TWO = "env-a::/two";
  const hear = () => act(async () => hearSaves());

  it("keeps both folders when two tabs edit different folders", async () => {
    const [a, b] = [await openTab(), await openTab()];
    a.store().setCwdMessage(ONE, "One from A");
    b.store().setCwdMessage(TWO, "Two from B");
    a.store().setCwdMessage(ONE, "One from A, edited");

    expect(saved(ONE)).toEqual({ message: "One from A, edited" });
    expect(saved(TWO)).toEqual({ message: "Two from B" });
    await hear();
    for (const tab of [a, b]) {
      expect(tab.store().byCwdKey[ONE]?.message).toBe("One from A, edited");
      expect(tab.store().byCwdKey[TWO]?.message).toBe("Two from B");
    }
  });

  it("follows another tab's draft when it saves", async () => {
    const [a, b] = [await openTab(), await openTab()];
    a.store().setCwdMessage(ONE, "Typed in A");
    expect(b.store().byCwdKey[ONE]).toBeUndefined();

    await hear();

    expect(b.store().byCwdKey[ONE]).toEqual({ message: "Typed in A" });
  });

  it("loses no version when three tabs edit before hearing of each other", async () => {
    const [a, b, c] = [await openTab(), await openTab(), await openTab()];
    a.store().setCwdMessage(ONE, "From A");
    b.store().setCwdMessage(ONE, "From B");
    c.store().setCwdMessage(ONE, "From C");

    const expected = { message: "From C", alternates: ["From B", "From A"] };
    expect(saved(ONE)).toEqual(expected);
    await hear();
    for (const tab of [a, b, c]) expect(tab.store().byCwdKey[ONE]).toEqual(expected);
  });

  it("keeps at most five alternates, dropping the oldest", async () => {
    for (let index = 0; index < 8; index += 1) {
      (await openTab()).store().setCwdMessage(ONE, `Version ${index}`);
    }
    expect(saved(ONE)).toEqual({
      message: "Version 7",
      alternates: ["Version 6", "Version 5", "Version 4", "Version 3", "Version 2"],
    });
  });

  it("does not delete newer text when a delayed commit of older text lands", async () => {
    const [a, b] = [await openTab(), await openTab()];
    a.store().setCwdMessage(ONE, "Commit me");
    await hear();
    b.store().setCwdMessage(ONE, "Newer words");
    await hear();

    a.store().clearCwdDraft(ONE, "Commit me"); // the commit A submitted earlier succeeds now

    expect(saved(ONE)).toEqual({ message: "Newer words" });
    await hear();
    for (const tab of [a, b]) {
      expect(tab.store().byCwdKey[ONE]).toEqual({ message: "Newer words" });
    }
  });

  it("keeps unresolved alternates when the active message is committed", async () => {
    const [a, b] = [await openTab(), await openTab()];
    a.store().setCwdMessage(ONE, "From A");
    b.store().setCwdMessage(ONE, "From B");

    b.store().clearCwdDraft(ONE, "From B");

    expect(saved(ONE)).toEqual({ message: "", alternates: ["From A"] });
    await hear();
    expect(a.store().byCwdKey[ONE]).toEqual({ message: "", alternates: ["From A"] });
  });

  it("uses and dismisses alternates without losing the message they replace", async () => {
    const [a, b] = [await openTab(), await openTab()];
    a.store().setCwdMessage(ONE, "From A");
    b.store().setCwdMessage(ONE, "From B");
    b.store().setCwdMessage(ONE, "From B, edited");

    b.store().useCwdAlternate(ONE, "From A");
    expect(saved(ONE)).toEqual({ message: "From A", alternates: ["From B, edited"] });

    b.store().dismissCwdAlternate(ONE, "From B, edited");
    expect(saved(ONE)).toEqual({ message: "From A" });
    expect(saved(TWO)).toBeUndefined();
  });

  it("preserves a newer saved draft message from another window when setCwdCoAuthors runs before storage events arrive", async () => {
    const [a, b] = [await openTab(), await openTab()];
    const ada = { name: "Ada Lovelace", email: "ada@example.test" };
    a.store().setCwdMessage(ONE, "Shared initial draft");
    await hear();

    // Window 1 saves a newer message; Window 2 has not heard the storage event yet.
    a.store().setCwdMessage(ONE, "Newer message from window 1");
    b.store().setCwdCoAuthors(ONE, [ada]);

    expect(saved(ONE)).toEqual({
      message: "Newer message from window 1",
      coAuthors: [ada],
    });
    expect(b.store().byCwdKey[ONE]).toEqual({
      message: "Newer message from window 1",
      coAuthors: [ada],
    });
  });

  it("preserves both a genuinely unsaved local message edit and another window's newer saved message on setCwdCoAuthors", async () => {
    const [a, b] = [await openTab(), await openTab()];
    const ada = { name: "Ada Lovelace", email: "ada@example.test" };
    a.store().setCwdMessage(ONE, "Initial");
    await hear();

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    refusing = true;
    b.store().setCwdMessage(ONE, "Unsaved local edit in window 2");
    refusing = false;
    warn.mockRestore();

    a.store().setCwdMessage(ONE, "Newer message from window 1");
    b.store().setCwdCoAuthors(ONE, [ada]);

    expect(saved(ONE)).toEqual({
      message: "Unsaved local edit in window 2",
      coAuthors: [ada],
      alternates: ["Newer message from window 1"],
    });
  });
});

function DraftWriter() {
  const draft = useSourceControlDraft({ environmentId: "env-a", cwd: "/repo" });
  return createElement(
    "button",
    { type: "button", onClick: () => draft.setMessage("Typed from writer") },
    "Write",
  );
}

function DraftReader() {
  const draft = useSourceControlDraft({ environmentId: "env-a", cwd: "/repo/" });
  return createElement("output", null, draft.message);
}

describe("useSourceControlDraft", () => {
  it("shares a message between two consumers of the same checkout", async () => {
    await act(async () =>
      root?.render(
        createElement(Fragment, null, createElement(DraftWriter), createElement(DraftReader)),
      ),
    );

    await act(async () => container.querySelector("button")?.click());

    expect(container.querySelector("output")?.textContent).toBe("Typed from writer");
  });
});

describe("SourceControlDraftConflict", () => {
  it("lists the other versions newest first and swaps or drops each one", async () => {
    const repo = "env-a::/repo";
    const store = useSourceControlPanelStore.getState();
    store.setCwdMessage(repo, "Older");
    (await openTab()).store().setCwdMessage(repo, "Middle\nbody");
    (await openTab()).store().setCwdMessage(repo, "Newest");
    useSourceControlPanelStore.setState({
      byCwdKey: { [repo]: { message: "Newest", alternates: ["Middle\nbody", "Older"] } },
    });
    await act(async () =>
      root?.render(
        createElement(SourceControlDraftConflict, { environmentId: "env-a", cwd: "/repo" }),
      ),
    );
    const rows = () => [...container.querySelectorAll("li")].map((row) => row.textContent);
    expect(rows()).toEqual(["“Middle”UseDismiss", "“Older”UseDismiss"]);

    await act(async () => container.querySelector<HTMLButtonElement>("li button")?.click());
    expect(saved(repo)).toEqual({ message: "Middle\nbody", alternates: ["Newest", "Older"] });

    await act(async () =>
      [...container.querySelectorAll("li")][1]?.querySelectorAll("button")[1]?.click(),
    );
    expect(saved(repo)).toEqual({ message: "Middle\nbody", alternates: ["Newest"] });
  });

  it("recovers displaced full draft alternates including co-authors from SourceControlDraftConflict", async () => {
    const repo = "env-a::/repo";
    const alice = { name: "Alice Example", email: "alice@example.test" };
    const bob = { name: "Bob Example", email: "bob@example.test" };
    const store = useSourceControlPanelStore.getState();
    store.setCwdMessage(repo, "Original draft\n\nBody");
    store.setCwdCoAuthors(repo, [alice]);
    useSourceControlPanelStore.getState().restoreCwdUndoDraft(repo, "Undone commit", [bob]);

    await act(async () =>
      root?.render(
        createElement(SourceControlDraftConflict, { environmentId: "env-a", cwd: "/repo" }),
      ),
    );
    expect(container.textContent).toContain("Original draft");
    expect(container.textContent).toContain("1 co-author");

    await act(async () => container.querySelector<HTMLButtonElement>("li button")?.click());
    expect(saved(repo)).toEqual({
      message: "Original draft\n\nBody",
      coAuthors: [alice],
      alternateDrafts: [{ message: "Undone commit", coAuthors: [bob] }],
    });
  });

  it("dismisses the clicked alternateDraft by content identity when another window prepended a newer alternate before storage events arrived", async () => {
    const repo = "env-a::/repo";
    const alice = { name: "Alice Example", email: "alice@example.test" };
    const bob = { name: "Bob Example", email: "bob@example.test" };
    const carol = { name: "Carol Example", email: "carol@example.test" };

    // Window 2 (mounted component) and storage both start with Older WIP at index 0.
    const store = useSourceControlPanelStore.getState();
    store.setCwdMessage(repo, "Older WIP");
    store.setCwdCoAuthors(repo, [alice]);
    useSourceControlPanelStore.getState().restoreCwdUndoDraft(repo, "Active WIP", [bob]);

    await act(async () =>
      root?.render(
        createElement(SourceControlDraftConflict, { environmentId: "env-a", cwd: "/repo" }),
      ),
    );
    expect(container.textContent).toContain("Older WIP");

    // Window 1 prepends Newer WIP at index 0 in storage before Window 2 hears the storage event.
    const window1 = await openTab();
    window1.store().setCwdMessage(repo, "Newer WIP");
    window1.store().setCwdCoAuthors(repo, [carol]);
    window1.store().restoreCwdUndoDraft(repo, "Active WIP", [bob]);
    expect(saved(repo).alternateDrafts).toEqual([
      { message: "Newer WIP", coAuthors: [carol] },
      { message: "Older WIP", coAuthors: [alice] },
    ]);

    // Window 2 clicks Dismiss on Older WIP -> Older WIP is removed and Newer WIP stays intact.
    const dismissBtn = [...container.querySelectorAll<HTMLButtonElement>("li button")].find(
      (btn) => btn.textContent?.trim() === "Dismiss",
    );
    expect(dismissBtn).toBeDefined();
    await act(async () => dismissBtn?.click());

    expect(saved(repo)).toEqual({
      message: "Active WIP",
      coAuthors: [bob],
      alternateDrafts: [{ message: "Newer WIP", coAuthors: [carol] }],
    });
  });

  it("uses the clicked alternateDraft by content identity when another window prepended a newer alternate before storage events arrived", async () => {
    const repo = "env-a::/repo";
    const alice = { name: "Alice Example", email: "alice@example.test" };
    const bob = { name: "Bob Example", email: "bob@example.test" };
    const carol = { name: "Carol Example", email: "carol@example.test" };

    const store = useSourceControlPanelStore.getState();
    store.setCwdMessage(repo, "Older WIP");
    store.setCwdCoAuthors(repo, [alice]);
    useSourceControlPanelStore.getState().restoreCwdUndoDraft(repo, "Active WIP", [bob]);
    await act(async () =>
      root?.render(
        createElement(SourceControlDraftConflict, { environmentId: "env-a", cwd: "/repo" }),
      ),
    );

    const window1 = await openTab();
    window1.store().setCwdMessage(repo, "Newer WIP");
    window1.store().setCwdCoAuthors(repo, [carol]);
    window1.store().restoreCwdUndoDraft(repo, "Active WIP", [bob]);

    const useBtn = [...container.querySelectorAll<HTMLButtonElement>("li button")].find(
      (btn) => btn.textContent?.trim() === "Use",
    );
    expect(useBtn).toBeDefined();
    await act(async () => useBtn?.click());

    expect(saved(repo)).toEqual({
      message: "Older WIP",
      coAuthors: [alice],
      alternateDrafts: [
        { message: "Active WIP", coAuthors: [bob] },
        { message: "Newer WIP", coAuthors: [carol] },
      ],
    });
  });

  it("preserves an unsaved in-memory Undo draft and its co-authors when using the displaced alternate after storage recovers", async () => {
    const repo = "env-a::/repo";
    const alice = { name: "Alice Example", email: "alice@example.test" };
    const bob = { name: "Bob Example", email: "bob@example.test" };
    const store = useSourceControlPanelStore.getState();
    store.setCwdMessage(repo, "Original WIP");
    store.setCwdCoAuthors(repo, [alice]);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    refusing = true;
    useSourceControlPanelStore.getState().restoreCwdUndoDraft(repo, "Undone commit", [bob]);
    refusing = false;
    warn.mockRestore();

    await act(async () =>
      root?.render(
        createElement(SourceControlDraftConflict, { environmentId: "env-a", cwd: "/repo" }),
      ),
    );
    const useBtn = [...container.querySelectorAll<HTMLButtonElement>("li button")].find(
      (btn) => btn.textContent?.trim() === "Use",
    );
    expect(useBtn).toBeDefined();
    await act(async () => useBtn?.click());

    expect(useSourceControlPanelStore.getState().byCwdKey[repo]).toEqual({
      message: "Original WIP",
      coAuthors: [alice],
      alternateDrafts: [{ message: "Undone commit", coAuthors: [bob] }],
    });
    expect(saved(repo)).toEqual({
      message: "Original WIP",
      coAuthors: [alice],
      alternateDrafts: [{ message: "Undone commit", coAuthors: [bob] }],
    });
  });

  it("preserves an unsaved in-memory Undo draft and its co-authors when dismissing the displaced alternate after storage recovers", () => {
    const repo = "env-a::/repo";
    const alice = { name: "Alice Example", email: "alice@example.test" };
    const bob = { name: "Bob Example", email: "bob@example.test" };
    const store = useSourceControlPanelStore.getState();
    store.setCwdMessage(repo, "Original WIP");
    store.setCwdCoAuthors(repo, [alice]);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    refusing = true;
    useSourceControlPanelStore.getState().restoreCwdUndoDraft(repo, "Undone commit", [bob]);
    refusing = false;
    warn.mockRestore();

    useSourceControlPanelStore
      .getState()
      .dismissCwdAlternateDraft(repo, { message: "Original WIP", coAuthors: [alice] });
    expect(useSourceControlPanelStore.getState().byCwdKey[repo]).toEqual({
      message: "Undone commit",
      coAuthors: [bob],
    });
    expect(saved(repo)).toEqual({
      message: "Undone commit",
      coAuthors: [bob],
    });
  });

  it("no-ops cleanly when using or dismissing an alternateDraft already removed by another window", async () => {
    const repo = "env-a::/repo";
    const alice = { name: "Alice Example", email: "alice@example.test" };
    const bob = { name: "Bob Example", email: "bob@example.test" };
    const [a, b] = [await openTab(), await openTab()];

    a.store().setCwdMessage(repo, "Older WIP");
    a.store().setCwdCoAuthors(repo, [alice]);
    a.store().restoreCwdUndoDraft(repo, "Active WIP", [bob]);
    await act(async () => hearSaves());

    a.store().dismissCwdAlternateDraft(repo, { message: "Older WIP", coAuthors: [alice] });
    b.store().useCwdAlternateDraft(repo, { message: "Older WIP", coAuthors: [alice] });

    expect(saved(repo)).toEqual({ message: "Active WIP", coAuthors: [bob] });
    expect(b.store().byCwdKey[repo]).toEqual({ message: "Active WIP", coAuthors: [bob] });
  });

  it("clears submitted message and co-authors atomically only when neither changed in another window", async () => {
    const repo = "env-a::/repo";
    const alice = { name: "Alice Example", email: "alice@example.test" };
    const bob = { name: "Bob Example", email: "bob@example.test" };
    const [a, b] = [await openTab(), await openTab()];

    a.store().setCwdMessage(repo, "First commit");
    a.store().setCwdCoAuthors(repo, [alice]);
    await act(async () => hearSaves());

    // Another window starts editing the next commit (new message + new co-author) while A's commit is in flight.
    b.store().setCwdMessage(repo, "Next commit");
    b.store().setCwdCoAuthors(repo, [bob]);

    // A's commit finishes and conditionally clears its submitted draft + co-authors.
    a.store().clearCwdDraft(repo, "First commit", [alice]);

    expect(saved(repo)).toEqual({ message: "Next commit", coAuthors: [bob] });
    expect(a.store().byCwdKey[repo]).toEqual({ message: "Next commit", coAuthors: [bob] });

    // Even when only co-authors changed on the same message text, newer co-authors stay intact.
    b.store().setCwdCoAuthors(repo, [alice, bob]);
    a.store().clearCwdDraft(repo, "Next commit", [bob]);
    expect(saved(repo)).toEqual({ message: "Next commit", coAuthors: [alice, bob] });

    // Once the exact submitted message and co-authors match, both clear together.
    b.store().clearCwdDraft(repo, "Next commit", [alice, bob]);
    expect(saved(repo)).toBeUndefined();
    expect(b.store().byCwdKey[repo]).toBeUndefined();
  });

  it("preserves displaced message and attribution in alternateDrafts during concurrent message edits across windows", async () => {
    const repo = "env-a::/repo";
    const alice = { name: "Alice Example", email: "alice@example.test" };
    const bob = { name: "Bob Example", email: "bob@example.test" };
    const [a, b] = [await openTab(), await openTab()];

    // Both windows start synced on the same message and co-author.
    a.store().setCwdMessage(repo, "Shared start");
    a.store().setCwdCoAuthors(repo, [alice]);
    await act(async () => hearSaves());

    // Window A updates both message and co-authors before Window B receives the storage event.
    a.store().setCwdMessage(repo, "Window A newer draft");
    a.store().setCwdCoAuthors(repo, [bob]);

    // Stale Window B edits its message while still holding [alice].
    b.store().setCwdMessage(repo, "Window B edit");

    // Window A's newer draft and [bob] attribution must be preserved in alternateDrafts (not bare alternates).
    expect(saved(repo)).toEqual({
      message: "Window B edit",
      coAuthors: [alice],
      alternateDrafts: [{ message: "Window A newer draft", coAuthors: [bob] }],
    });

    // Restoring Window A's alternate draft restores its exact [bob] attribution and displaces Window B's draft + [alice].
    b.store().useCwdAlternateDraft(repo, { message: "Window A newer draft", coAuthors: [bob] });
    expect(saved(repo)).toEqual({
      message: "Window A newer draft",
      coAuthors: [bob],
      alternateDrafts: [{ message: "Window B edit", coAuthors: [alice] }],
    });

    // Also verify the direction where Window A clears co-authors before stale Window B (still holding [bob]) edits its message.
    await act(async () => hearSaves());
    a.store().setCwdMessage(repo, "Solo draft without co-authors");
    a.store().setCwdCoAuthors(repo, []);
    b.store().setCwdMessage(repo, "Window B second edit");

    expect(saved(repo).alternates).toBeUndefined();
    expect(saved(repo).alternateDrafts?.[0]).toEqual({
      message: "Solo draft without co-authors",
    });
    b.store().useCwdAlternateDraft(repo, { message: "Solo draft without co-authors" });
    expect(saved(repo).message).toBe("Solo draft without co-authors");
    expect(saved(repo).coAuthors).toBeUndefined();
  });
});
