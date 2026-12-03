// @vitest-environment happy-dom

import type {
  EnvironmentId,
  GitManagerStashEntry,
  ProjectId,
  ScopedProjectRef,
} from "@bibcode/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { textSizesBelowTextXs } from "~/test/uiTypography";

vi.mock("@legendapp/list/react", () => ({
  LegendList: (props: {
    data: ReadonlyArray<GitManagerStashEntry>;
    keyExtractor: (item: GitManagerStashEntry) => string;
    renderItem: (input: { item: GitManagerStashEntry; index: number }) => React.ReactNode;
  }) => (
    <div>
      {props.data.map((item, index) => (
        <div key={props.keyExtractor(item)}>{props.renderItem({ item, index })}</div>
      ))}
    </div>
  ),
}));

vi.mock("./GitManagerStashDiff", () => ({
  GitManagerStashDiff: () => <div data-testid="stash-diff" />,
}));

import { GitManagerStashView, type GitManagerStashViewProps } from "./GitManagerStashView";

const ENV_ID = "environment-1" as EnvironmentId;
const PROJECT_ID = "project-1" as ProjectId;
const PROJECT_REF = { environmentId: ENV_ID, projectId: PROJECT_ID } as ScopedProjectRef;

let container: HTMLDivElement;
let root: Root;

function sampleEntries(): ReadonlyArray<GitManagerStashEntry> {
  return [
    {
      index: 0,
      sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      message: "WIP: saved edits",
      committedAtMs: 1_700_000_000_000,
      parents: ["bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"],
      files: [{ path: "src/app.ts", status: "modified", insertions: 3, deletions: 1 }],
    },
  ];
}

function defaultProps(overrides: Partial<GitManagerStashViewProps> = {}): GitManagerStashViewProps {
  return {
    projectRef: PROJECT_REF,
    scope: { environmentId: ENV_ID, cwd: "/opaque/main" },
    isNarrow: false,
    entries: sampleEntries(),
    stashesPending: false,
    stashesError: null,
    blockedReasons: [],
    selectedStashSha: null,
    selectedFilePath: null,
    operationRunning: false,
    stashMergeDisabledReason: null,
    stashKeepIndexDisabledReason: null,
    openCheckoutFileDisabledReason: null,
    onCreateStash: vi.fn(async () => true),
    onApply: vi.fn(),
    onPop: vi.fn(),
    onDrop: vi.fn(),
    onSelectStash: vi.fn(),
    onSelectFile: vi.fn(),
    onRefreshStashes: vi.fn(),
    ...overrides,
  };
}

async function renderView(overrides: Partial<GitManagerStashViewProps> = {}) {
  const props = defaultProps(overrides);
  await act(async () => {
    root.render(<GitManagerStashView {...props} />);
  });
  return props;
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function findCheckbox(labelText: string): HTMLInputElement {
  const label = [...container.querySelectorAll("label")].find((el) =>
    el.textContent?.includes(labelText),
  );
  const checkbox = label?.querySelector<HTMLInputElement>('input[type="checkbox"]');
  if (!checkbox) throw new Error(`Missing checkbox: ${labelText}`);
  return checkbox;
}

function findButton(label: string): HTMLButtonElement {
  const button = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (btn) => btn.textContent?.trim() === label || btn.getAttribute("aria-label") === label,
  );
  if (!button) throw new Error(`Missing button: ${label}`);
  return button;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
});

describe("GitManagerStashView", () => {
  it("requires non-empty message, sends keepIndex when supported, and passes typography checks", async () => {
    const props = await renderView();

    expect(textSizesBelowTextXs(container.innerHTML)).toEqual([]);

    const messageInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Stash message"]',
    )!;
    const submitBtn = findButton("Stash changes");
    expect(submitBtn.disabled).toBe(true);
    expect(container.textContent).toContain("Enter a message to save a stash.");

    // Whitespace-only still blocked.
    await act(async () => setInputValue(messageInput, "   "));
    expect(submitBtn.disabled).toBe(true);

    // Non-empty message + Keep staged checked sends keepIndex: true.
    await act(async () => setInputValue(messageInput, "save unstaged work"));
    const keepStaged = findCheckbox("Keep staged");
    expect(keepStaged.disabled).toBe(false);
    await act(async () => keepStaged.click());
    expect(keepStaged.checked).toBe(true);

    await act(async () => submitBtn.click());
    expect(props.onCreateStash).toHaveBeenCalledWith({
      message: "save unstaged work",
      includeUntracked: true,
      keepIndex: true,
    });
    expect(messageInput.value).toBe("");
  });

  it("disables only Keep staged on older servers, never sends keepIndex, and keeps create/apply/pop/drop working", async () => {
    const props = await renderView({
      stashKeepIndexDisabledReason: "Requires a newer BiBCode server",
    });

    const keepStaged = findCheckbox("Keep staged");
    expect(keepStaged.disabled).toBe(true);
    expect(keepStaged.checked).toBe(false);
    expect(container.textContent).toContain("Requires a newer BiBCode server");

    const includeUntracked = findCheckbox("Include untracked");
    expect(includeUntracked.disabled).toBe(false);

    const messageInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Stash message"]',
    )!;
    await act(async () => setInputValue(messageInput, "older server stash"));
    await act(async () => findButton("Stash changes").click());

    expect(props.onCreateStash).toHaveBeenCalledTimes(1);
    const submitted = (props.onCreateStash as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
    expect(submitted).toEqual({
      message: "older server stash",
      includeUntracked: true,
    });
    expect("keepIndex" in submitted).toBe(false);

    // Apply, pop, and drop remain enabled on older servers.
    await act(async () => findButton("Apply stash@{0}").click());
    expect(props.onApply).toHaveBeenCalledWith("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    await act(async () => findButton("Pop stash@{0}").click());
    expect(props.onPop).toHaveBeenCalledWith("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    await act(async () => findButton("Drop stash@{0}").click());
    const confirmDrop = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === "Drop Stash",
    );
    expect(confirmDrop).toBeDefined();
    await act(async () => confirmDrop?.click());
    expect(props.onDrop).toHaveBeenCalledWith("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  });
});
