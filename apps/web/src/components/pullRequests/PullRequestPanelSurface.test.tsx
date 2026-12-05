// @vitest-environment happy-dom
import { AVAILABLE_CONNECTION_STATE } from "@bibcode/client-runtime/connection";
import { scopeThreadRef } from "@bibcode/client-runtime/environment";
import { projectKey } from "@bibcode/client-runtime/state/entities";
import type { ServerConfig } from "@bibcode/contracts";
import { makeTestExecutionEnvironmentCapabilities } from "@bibcode/shared/testSupport";
import { act, useContext, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { sourceControlDraftKey } from "../../sourceControlDraft";
import { useSourceControlPanelStore } from "../../sourceControlPanelStore";
import { usePullRequestsStore } from "../../pullRequestsStore";
import {
  type PullRequestRightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "../../rightPanelStore";
import type { GitManagerCreatePullRequestDialogProps } from "../gitManager/provider/GitManagerCreatePullRequestDialog";
import type { PullRequestsNavigation } from "./detail/pullRequestsNavigation";
import { context as availableContext } from "./testFixtures";

const h = vi.hoisted(() => ({
  enabled: true,
  connected: true,
  context: null as unknown,
  contextError: null as string | null,
  detailProps: null as Record<string, unknown> | null,
  detailMounts: 0,
  panelProps: null as Record<string, unknown> | null,
  createProps: null as GitManagerCreatePullRequestDialogProps | null,
  navigation: null as unknown,
  fileAnchor: null as string | null,
  navigate: vi.fn(),
  getContext: vi.fn((args: unknown) => ({ kind: "context", args })),
}));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => h.navigate,
  useLocation: () => ({ hash: "" }),
  Link: ({ children }: { children: React.ReactNode }) => <a>{children}</a>,
}));
vi.mock("../../state/entities", () => ({
  useServerConfigs: () =>
    new Map([
      [
        "env",
        {
          environment: {
            capabilities: makeTestExecutionEnvironmentCapabilities({
              pullRequestsReads: true,
              pullRequestsMutations: true,
            }),
          },
        } as ServerConfig,
      ],
    ]),
}));
vi.mock("../../state/environments", () => ({
  useEnvironmentConnectionState: () => ({
    data: h.connected
      ? { ...AVAILABLE_CONNECTION_STATE, desired: true, phase: "connected", network: "online" }
      : AVAILABLE_CONNECTION_STATE,
  }),
}));
vi.mock("../../hooks/useSettings", () => ({
  usePrimarySettings: (select: (s: { pullRequestsEnabled: boolean }) => unknown) =>
    select({ pullRequestsEnabled: h.enabled }),
}));
vi.mock("../../state/pullRequests", () => ({
  pullRequestsEnvironment: { getContext: h.getContext, requestContextRescan: vi.fn() },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (atom: { kind: string } | null) => ({
    data: atom === null ? null : h.context,
    emission: { _tag: "Initial" },
    error: atom === null ? null : h.contextError,
    isPending: false,
    refresh: vi.fn(),
    revalidate: vi.fn(),
    requiresRetry: false,
  }),
}));
vi.mock("../gitManager/provider/GitManagerCreatePullRequestDialog", () => ({
  GitManagerCreatePullRequestDialog: (props: GitManagerCreatePullRequestDialogProps) => {
    h.createProps = props;
    return (
      <div data-testid="embedded-create-pr" data-presentation={props.presentation ?? "dialog"}>
        <button type="button" onClick={() => props.onOpenChange(false)}>
          Cancel create
        </button>
        <button
          type="button"
          onClick={() => {
            props.onDone?.({ number: 91, provider: "gitlab" });
            props.onOpenChange(false);
          }}
        >
          Done create
        </button>
      </div>
    );
  },
}));
vi.mock("./PullRequestsPanel", () => ({
  PullRequestsPanel: (props: Record<string, unknown>) => {
    h.panelProps = props;
    const onSelectRequest = props.onSelectRequest as
      | ((target: { number: number; provider: "gitlab" }) => void)
      | undefined;
    return (
      <div data-testid="embedded-pr-list">
        <button type="button" onClick={() => onSelectRequest?.({ number: 89, provider: "gitlab" })}>
          Open PR !89
        </button>
      </div>
    );
  },
}));
vi.mock("./detail/PullRequestsDetailView", async () => {
  const { PullRequestsFileAnchorContext, PullRequestsNavigationContext } =
    await import("./detail/pullRequestsNavigation");
  return {
    PullRequestsDetailView: (props: Record<string, unknown>) => {
      const navigation = useContext(PullRequestsNavigationContext);
      const fileAnchor = useContext(PullRequestsFileAnchorContext);
      useEffect(() => {
        h.detailProps = props;
        h.navigation = navigation;
        h.fileAnchor = fileAnchor;
      });
      useEffect(() => {
        h.detailMounts += 1;
      }, []);
      return null;
    },
  };
});

import { PullRequestPanelSurface } from "./PullRequestPanelSurface";

const threadRef = scopeThreadRef("env" as never, "thread-1" as never);
const projectRef = { environmentId: "env", projectId: "project" } as never;
const selectedSurface: PullRequestRightPanelSurface = {
  id: "pullRequest",
  kind: "pullRequest",
  selection: {
    number: 89,
    provider: "gitlab",
    tab: "commits",
  },
};
const listSurface: PullRequestRightPanelSurface = {
  id: "pullRequest",
  kind: "pullRequest",
};
let root: Root;
let container: HTMLDivElement;

async function render(overrides: Partial<Parameters<typeof PullRequestPanelSurface>[0]> = {}) {
  await act(async () =>
    root.render(
      <PullRequestPanelSurface
        threadRef={threadRef}
        projectRef={projectRef}
        gitCwd="/repo/worktree"
        workspaceUnavailable={null}
        surface={selectedSurface}
        {...overrides}
      />,
    ),
  );
}

function panelState() {
  return selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef);
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  useRightPanelStore.setState({
    byThreadKey: {},
    pendingCreatePullRequestByThreadKey: {},
    pullRequestReturnSurfaceByThreadKey: {},
  });
  useSourceControlPanelStore.setState({ byCwdKey: {}, byThreadKey: {} });
  usePullRequestsStore.setState({ byProjectKey: {} });
  useRightPanelStore
    .getState()
    .openPullRequest(threadRef, { number: 89, provider: "gitlab" }, "commits");
  h.detailProps = null;
  h.panelProps = null;
  h.createProps = null;
  h.navigation = null;
  h.fileAnchor = null;
  h.navigate.mockReset();
  h.getContext.mockClear();
  h.enabled = true;
  h.connected = true;
  h.contextError = null;
  h.context = {
    ...availableContext,
    provider: "gitlab",
    host: "gitlab.example.test",
    repository: "team/repo",
    webUrl: "https://gitlab.example.test/team/repo",
  };
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("PullRequestPanelSurface", () => {
  it("supports embedded list -> row click -> detail tabs/files -> Back with zero route navigations", async () => {
    useRightPanelStore.getState().clearPullRequestSelection(threadRef);
    await render({ surface: listSurface });
    expect(container.querySelector('[data-testid="embedded-pr-list"]')).not.toBeNull();
    expect(h.panelProps).toMatchObject({ projectRef, mode: "embedded" });
    expect(h.getContext).not.toHaveBeenCalled();

    // Clicking a row selects it in the singleton pullRequest surface without router navigation.
    await act(async () => container.querySelector("button")!.click());
    const selected = panelState().surfaces.find(
      (entry): entry is PullRequestRightPanelSurface => entry.kind === "pullRequest",
    );
    expect(selected).toEqual({
      id: "pullRequest",
      kind: "pullRequest",
      selection: { number: 89, provider: "gitlab", tab: "conversation" },
    });

    await render({ surface: selected! });
    const navigation = h.navigation as PullRequestsNavigation;
    await act(async () => navigation.showFile("src/a.ts"));
    expect(h.fileAnchor).toBe("src/a.ts");
    expect(panelState().surfaces[0]).toMatchObject({
      id: "pullRequest",
      selection: { number: 89, tab: "files" },
    });

    // Back returns to the embedded list inside the singleton panel.
    expect(navigation.back).not.toBeNull();
    await act(async () => navigation.back!());
    expect(panelState().surfaces).toEqual([{ id: "pullRequest", kind: "pullRequest" }]);
    expect(h.navigate).not.toHaveBeenCalled();
  });

  it("carries the selected checkout cwd from list/pipeline into detail and returns to Pipelines on Back when opened from Pipelines", async () => {
    useRightPanelStore.getState().open(threadRef, "pipelines");
    useRightPanelStore
      .getState()
      .openPullRequest(
        threadRef,
        { number: 89, provider: "gitlab", cwd: "/repo/main-checkout" },
        "conversation",
        { returnTo: "pipelines" },
      );
    const active = panelState().surfaces.find(
      (entry): entry is PullRequestRightPanelSurface => entry.kind === "pullRequest",
    )!;
    await render({ surface: active, gitCwd: "/repo/linked-worktree" });
    expect(h.detailProps).toMatchObject({
      scope: { environmentId: "env", cwd: "/repo/main-checkout" },
      number: 89,
    });
    const navigation = h.navigation as PullRequestsNavigation;
    await act(async () => navigation.back!());
    expect(panelState().activeSurfaceId).toBe("pipelines");
    expect(panelState().surfaces.find((entry) => entry.kind === "pullRequest")).toEqual({
      id: "pullRequest",
      kind: "pullRequest",
    });
    expect(h.navigate).not.toHaveBeenCalled();
  });

  it("renders the request in the thread's checkout on the surface's tab", async () => {
    await render();
    expect(h.detailProps).toMatchObject({
      scope: { environmentId: "env", cwd: "/repo/worktree" },
      number: 89,
      tab: "commits",
    });
    expect((h.navigation as PullRequestsNavigation).back).not.toBeNull();
  });

  it("keeps tab changes, revert requests, and deletes inside the single pullRequest surface", async () => {
    await render();
    const navigation = h.navigation as PullRequestsNavigation;
    await act(async () => navigation.selectTab("files"));
    expect(panelState().surfaces).toEqual([
      {
        id: "pullRequest",
        kind: "pullRequest",
        selection: { number: 89, provider: "gitlab", tab: "files" },
      },
    ]);

    await act(async () => navigation.openRequest(90));
    let state = panelState();
    expect(state.surfaces).toEqual([
      {
        id: "pullRequest",
        kind: "pullRequest",
        selection: { number: 90, provider: "gitlab", tab: "conversation", cwd: "/repo/worktree" },
      },
    ]);
    expect(state.activeSurfaceId).toBe("pullRequest");

    await act(async () => navigation.requestGone());
    state = panelState();
    expect(state.surfaces).toEqual([{ id: "pullRequest", kind: "pullRequest" }]);
  });

  it("clears only a deleted request's selection and leaves a newer selection alone", async () => {
    await render();
    const discardDeleted = (h.navigation as PullRequestsNavigation).discardDeleted!;
    useRightPanelStore.getState().openPullRequest(threadRef, { number: 90, provider: "gitlab" });
    await act(async () => root.render(null));
    discardDeleted();
    // Request #90 is now selected, so discarding #89 must not clobber #90.
    expect(panelState().surfaces).toEqual([
      {
        id: "pullRequest",
        kind: "pullRequest",
        selection: { number: 90, provider: "gitlab", tab: "conversation" },
      },
    ]);
  });

  it("shows a conversation file link on the Changes tab at that file", async () => {
    await render();
    const navigation = h.navigation as PullRequestsNavigation;
    await act(async () => navigation.showFile("src/a.ts"));
    expect(h.fileAnchor).toBe("src/a.ts");
    // The anchor travels in its own context: the navigation object keeps its identity.
    expect(h.navigation).toBe(navigation);
    expect(panelState().surfaces[0]).toMatchObject({
      selection: { tab: "files" },
    });
  });

  it("explains instead of loading when the workspace is unavailable, and recovers", async () => {
    await render({ workspaceUnavailable: "The worktree was removed." });
    expect(container.textContent).toContain("The worktree was removed.");
    expect(h.detailProps).toBeNull();
    expect(h.getContext).not.toHaveBeenCalled();
    await render();
    expect(h.detailProps).toMatchObject({ number: 89 });
  });

  it("explains without reading when the environment is disconnected", async () => {
    h.connected = false;
    await render();
    expect(container.textContent).toContain("This environment is disconnected.");
    expect(h.getContext).not.toHaveBeenCalled();
    expect(h.detailProps).toBeNull();
  });

  it("explains when pull requests are turned off in settings", async () => {
    h.enabled = false;
    await render();
    expect(container.textContent).toContain("Open Source Control settings");
    expect(h.detailProps).toBeNull();
  });

  it("explains when the repository has no supported host and offers Back to recover", async () => {
    h.context = {
      status: "unavailable",
      message: "No GitHub or GitLab remote.",
      authCommand: null,
      installHint: null,
    };
    await render();
    expect(container.textContent).toContain("No GitHub or GitLab remote.");
    expect(h.detailProps).toBeNull();
    const backButton = [...container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Back",
    );
    expect(backButton).toBeDefined();
    await act(async () => backButton!.click());
    expect(panelState().surfaces).toEqual([{ id: "pullRequest", kind: "pullRequest" }]);
  });

  it("ignores a late discardDeleted receipt when the same PR number belongs to another checkout", async () => {
    await render({
      surface: {
        id: "pullRequest",
        kind: "pullRequest",
        selection: { number: 89, provider: "gitlab", tab: "conversation", cwd: "/repo/checkout-a" },
      },
    });
    const discardDeleted = (h.navigation as PullRequestsNavigation).discardDeleted!;
    useRightPanelStore
      .getState()
      .openPullRequest(threadRef, { number: 89, provider: "gitlab", cwd: "/repo/checkout-b" });
    await act(async () => root.render(null));
    discardDeleted();
    expect(panelState().surfaces).toEqual([
      {
        id: "pullRequest",
        kind: "pullRequest",
        selection: { number: 89, provider: "gitlab", tab: "conversation", cwd: "/repo/checkout-b" },
      },
    ]);
  });

  it("gives the detail view the panel's full width", async () => {
    await render();
    const host = container.firstElementChild as HTMLElement;
    expect(host.className.split(" ")).toEqual(
      expect.arrayContaining(["flex", "min-h-0", "min-w-0", "flex-1", "flex-col"]),
    );
  });

  it("remounts the detail when the checkout's repository or account changes", async () => {
    await render();
    const first = h.detailMounts;
    h.context = { ...(h.context as object), repository: "team/other" };
    await render();
    expect(h.detailMounts).toBe(first + 1);
  });

  it("opens the full page on the surface's tab and the thread's checkout", async () => {
    usePullRequestsStore.getState().setCheckoutCwd(projectRef, "/repo/other-worktree");
    await render();
    const headerActions = h.detailProps!.headerActions as (detail: {
      number: number;
    }) => React.ReactElement;
    const host = document.createElement("div");
    const actionsRoot = createRoot(host);
    await act(async () => actionsRoot.render(headerActions({ number: 89 })));
    expect(host.textContent).toBe("Open full page");
    await act(async () => host.querySelector("button")!.click());
    expect(h.navigate).toHaveBeenCalledWith({
      to: "/project/$environmentId/$projectId/pull-requests/$number",
      params: { environmentId: "env", projectId: "project", number: "89" },
      search: { tab: "commits" },
    });
    expect(usePullRequestsStore.getState().byProjectKey[projectKey(projectRef)]?.checkoutCwd).toBe(
      "/repo/worktree",
    );
    await act(async () => actionsRoot.unmount());
  });

  it("renders lifted Create MR/PR state inline, preserves draft on Cancel/Back, clears draft only on created commit, and opens created MR with Back to Source Control", async () => {
    const scope = { environmentId: "env" as never, cwd: "/repo/worktree" };
    const draftKey = sourceControlDraftKey(scope);
    useSourceControlPanelStore.getState().setCwdMessage(draftKey, "Draft commit message");
    useSourceControlPanelStore
      .getState()
      .setCwdCoAuthors(draftKey, [{ name: "Test User", email: "user@example.test" }]);

    // Source Control opens Create MR in the Pull Request tab (lifted state survives Source Control unmount).
    useRightPanelStore.getState().open(threadRef, "sourceControl");
    useRightPanelStore.getState().openCreatePullRequest(threadRef, {
      scope,
      commitInput: { commitStagedIndexAsIs: true, commitMessage: "Draft commit message" },
      submittedDraft: "Draft commit message",
      submittedCoAuthors: [{ name: "Test User", email: "user@example.test" }],
      returnTo: "sourceControl",
    });

    await render({ surface: listSurface });
    expect(container.querySelector('[data-testid="embedded-create-pr"]')).not.toBeNull();
    expect(
      container
        .querySelector('[data-testid="embedded-create-pr"]')
        ?.getAttribute("data-presentation"),
    ).toBe("inline");
    expect(h.createProps?.commitInput).toEqual({
      commitStagedIndexAsIs: true,
      commitMessage: "Draft commit message",
    });

    // Clicking Back to Source Control returns directly to Source Control and preserves the draft.
    const backButton = [...container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Back to Source Control",
    );
    expect(backButton).toBeDefined();
    await act(async () => backButton!.click());
    expect(panelState().activeSurfaceId).toBe("sourceControl");
    expect(useSourceControlPanelStore.getState().byCwdKey[draftKey]?.message).toBe(
      "Draft commit message",
    );

    // Reopen Create MR and settle without a created commit -> draft stays intact.
    await act(async () => {
      useRightPanelStore.getState().openCreatePullRequest(threadRef, {
        scope,
        commitInput: { commitStagedIndexAsIs: true, commitMessage: "Draft commit message" },
        submittedDraft: "Draft commit message",
        submittedCoAuthors: [{ name: "Test User", email: "user@example.test" }],
        returnTo: "sourceControl",
      });
    });
    await render({ surface: listSurface });
    await act(async () => {
      h.createProps?.onSettled({
        commit: { status: "skipped_not_requested" },
      } as never);
    });
    expect(useSourceControlPanelStore.getState().byCwdKey[draftKey]?.message).toBe(
      "Draft commit message",
    );

    // Settle WITH a created commit -> draft clears conditionally, even if pendingCreate was
    // cleared while the request was in flight.
    const capturedOnSettled = h.createProps?.onSettled;
    await act(async () => {
      useRightPanelStore.getState().clearPendingCreatePullRequest(threadRef);
      capturedOnSettled?.({
        commit: { status: "created" },
      } as never);
    });
    expect(useSourceControlPanelStore.getState().byCwdKey[draftKey]?.message ?? "").toBe("");

    // Reopen pending create so the running-state and Done checks continue cleanly.
    await act(async () => {
      useRightPanelStore.getState().openCreatePullRequest(threadRef, {
        scope,
        commitInput: { commitStagedIndexAsIs: true, commitMessage: "Draft commit message" },
        submittedDraft: "Draft commit message",
        submittedCoAuthors: [{ name: "Test User", email: "user@example.test" }],
        returnTo: "sourceControl",
      });
    });
    await render({ surface: listSurface });

    // While creation is running, Back to Source Control is disabled and does not leave the surface.
    await act(async () => {
      useRightPanelStore.getState().updatePendingCreatePullRequest(threadRef, (draft) => ({
        ...draft,
        progress: { kind: "running", phase: "pr", pushed: true },
      }));
    });
    const backWhileRunning = [...container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Back to Source Control",
    );
    expect(backWhileRunning?.disabled).toBe(true);
    await act(async () => backWhileRunning!.click());
    expect(panelState().activeSurfaceId).toBe("pullRequest");

    await act(async () => {
      useRightPanelStore.getState().updatePendingCreatePullRequest(threadRef, (draft) => ({
        ...draft,
        progress: { kind: "review" },
      }));
    });

    // Clicking Done opens the created MR inside the Pull Request tab with Back to Source Control.
    const doneButton = [...container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Done create",
    );
    expect(doneButton).toBeDefined();
    await act(async () => doneButton!.click());
    const activeAfterDone = panelState().surfaces.find(
      (entry): entry is PullRequestRightPanelSurface => entry.kind === "pullRequest",
    );
    expect(panelState().activeSurfaceId).toBe("pullRequest");
    expect(activeAfterDone).toEqual({
      id: "pullRequest",
      kind: "pullRequest",
      selection: { number: 91, provider: "gitlab", tab: "conversation", cwd: "/repo/worktree" },
    });

    await render({ surface: activeAfterDone! });
    const navigation = h.navigation as PullRequestsNavigation;
    expect(navigation.backLabel).toBe("Back to Source Control");
    await act(async () => navigation.back!());
    expect(panelState().activeSurfaceId).toBe("sourceControl");
  });

  it("returns directly to Source Control from View MR detail and after requestGone, while explicit list navigation clears stale Create state", async () => {
    useRightPanelStore.getState().open(threadRef, "sourceControl");
    useRightPanelStore
      .getState()
      .openPullRequest(
        threadRef,
        { number: 89, provider: "gitlab", cwd: "/repo/worktree" },
        "conversation",
        { returnTo: "sourceControl" },
      );
    const active = panelState().surfaces.find(
      (entry): entry is PullRequestRightPanelSurface => entry.kind === "pullRequest",
    )!;
    await render({ surface: active });
    const navigation = h.navigation as PullRequestsNavigation;
    expect(navigation.backLabel).toBe("Back to Source Control");

    // When the opened request is gone/deleted, falling back to the embedded list preserves Back to Source Control.
    await act(async () => navigation.requestGone!());
    await render({ surface: listSurface });
    const listBack = [...container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Back to Source Control",
    );
    expect(listBack).toBeDefined();

    // Selecting another row from the embedded list AND navigating to a revert PR both preserve Back to Source Control.
    const onSelectRequest = h.panelProps?.onSelectRequest as (target: {
      number: number;
      provider: "gitlab";
      cwd?: string;
    }) => void;
    await act(async () =>
      onSelectRequest({ number: 90, provider: "gitlab", cwd: "/repo/worktree" }),
    );
    const selectedFromList = panelState().surfaces.find(
      (entry): entry is PullRequestRightPanelSurface => entry.kind === "pullRequest",
    )!;
    await render({ surface: selectedFromList });
    expect((h.navigation as PullRequestsNavigation).backLabel).toBe("Back to Source Control");

    await act(async () => (h.navigation as PullRequestsNavigation).openRequest!(95));
    const revertSurface = panelState().surfaces.find(
      (entry): entry is PullRequestRightPanelSurface => entry.kind === "pullRequest",
    )!;
    await render({ surface: revertSurface });
    expect((h.navigation as PullRequestsNavigation).backLabel).toBe("Back to Source Control");

    await act(async () => (h.navigation as PullRequestsNavigation).back!());
    expect(panelState().activeSurfaceId).toBe("sourceControl");
    expect(h.navigate).not.toHaveBeenCalled();

    // Explicit list navigation (clearPullRequestSelection) drops a stale pending Create form so the list renders.
    await act(async () => {
      useRightPanelStore.getState().openCreatePullRequest(threadRef, {
        scope: { environmentId: "env" as never, cwd: "/repo/worktree" },
        returnTo: "sourceControl",
      });
      useRightPanelStore.getState().clearPullRequestSelection(threadRef);
    });
    await render({ surface: listSurface });
    expect(container.querySelector('[data-testid="embedded-create-pr"]')).toBeNull();
    expect(h.panelProps).not.toBeNull();
  });
});
