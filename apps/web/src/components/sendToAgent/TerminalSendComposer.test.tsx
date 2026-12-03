// @vitest-environment happy-dom

import { EnvironmentId, ProjectId, ThreadId } from "@bibcode/contracts";
import * as DateTime from "effect/DateTime";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  __resetProviderUsageFallbackConsentForTests,
  setFallbackUsageAccess,
} from "../../state/providerUsageFallbackConsent";

const h = vi.hoisted(() => ({
  buttonProps: [] as Array<Record<string, unknown>>,
  live: null as null | {
    source: Record<string, unknown>;
    hintFor: (row: unknown) => unknown;
  },
  usageData: null as unknown,
  usageQueryRefresh: vi.fn(),
  usageQueryRevalidate: vi.fn(),
  environment: null as {
    serverConfig: {
      environment: { capabilities: { usageAccess: boolean } };
      settings: {
        usageAccess: { claude: "ask" | "allow" | "deny"; codex: "ask" | "allow" | "deny" };
      };
    } | null;
  } | null,
  menuOpen: false,
  getTerminalOutput: vi.fn(),
  terminalWrites: 0,
  send: vi.fn(),
  requests: [] as Array<Record<string, unknown>>,
  getAnswer: vi.fn(),
}));

vi.mock("~/state/entities", () => ({
  useThreadShell: () => ({ projectId: "project-a", title: "Chat", worktreePath: null }),
  useProjects: () => [{ id: "project-a", workspaceRoot: "/repo/a" }],
}));
vi.mock("~/state/environments", () => ({
  useEnvironment: () => h.environment,
}));
vi.mock("~/state/query", () => ({
  useEnvironmentQuery: () => ({
    data: h.usageData,
    refresh: h.usageQueryRefresh,
    revalidate: h.usageQueryRevalidate,
  }),
}));
vi.mock("~/state/server", () => ({ serverEnvironment: { providerUsage: () => null } }));
vi.mock("~/state/sendRequests", () => ({
  useSendRequest: () => h.send,
  useGetTerminalOutput: () => h.getTerminalOutput,
  useSendRequests: () => h.requests,
  useGetAnswer: () => h.getAnswer,
}));
// The composer must never reach the terminal's write command.
vi.mock("~/state/terminal", () => ({
  terminalEnvironment: {
    get write() {
      h.terminalWrites += 1;
      return null;
    },
  },
}));
vi.mock("../agents/useAgentRows", () => ({ useAgentRows: () => [] }));
vi.mock("../../hooks/useAgentFreshness", () => ({ useAgentTerminalSources: () => [] }));
vi.mock("./SendToAgentButton", () => ({
  SendToAgentButton: (props: Record<string, unknown>) => {
    h.buttonProps.push(props);
    const renderLive = props["renderLive"] as
      | undefined
      | ((
          render: (live: {
            source: Record<string, unknown>;
            hintFor: (row: unknown) => unknown;
          }) => ReactNode,
        ) => ReactNode);
    return (
      <span data-send-to-agent>
        <button type="button" aria-label="Send to agent" />
        {h.menuOpen
          ? renderLive?.((live) => {
              h.live = live;
              return <b data-live>{String(live.source["terminalHasText"])}</b>;
            })
          : null}
      </span>
    );
  },
}));

import {
  TerminalSendComposer,
  TerminalSendToAgentContext,
  type TerminalSendToAgentServices,
} from "./TerminalSendComposer";
import { sendSourceKey, useSendToAgentStore } from "~/sendToAgentStore";
import { buildTakeOverContent } from "./handoff.logic";
import {
  NOTHING_TO_ATTACH_REASON,
  resolveActionAvailability,
  submitSendChoice,
} from "./sendToAgent.logic";
import type { SendChoice, SendToAgentSource } from "./sendToAgent.logic";

const threadRef = {
  environmentId: EnvironmentId.make("environment-a"),
  threadId: ThreadId.make("owner"),
};
const baseContentFor = vi.fn(() => null);
const services: TerminalSendToAgentServices = {
  serverSupported: true,
  newPanelProvidersFor: () => [],
  createPanel: vi.fn(),
  revealPanel: () => undefined,
  previewContentFor: baseContentFor,
  openSendTarget: vi.fn(),
  cancelSendRequest: vi.fn(() => Promise.resolve()),
  dismissSendRequest: vi.fn(() => Promise.resolve()),
};

let root: Root;
let container: HTMLDivElement;
let selection = "";
let readBuffer:
  | (() => { text: string; truncated: boolean; usedSource: "output" } | null)
  | undefined;

function render(terminalId = "term-1") {
  act(() =>
    root.render(
      <TerminalSendToAgentContext.Provider value={services}>
        <TerminalSendComposer
          threadRef={threadRef}
          terminalId={terminalId}
          terminalLabel="Claude"
          readSelection={() => selection}
          {...(readBuffer === undefined ? {} : { readBufferText: readBuffer })}
        />
      </TerminalSendToAgentContext.Provider>,
    ),
  );
}

const choiceFor = (action: SendChoice["action"]): SendChoice => ({
  source: h.buttonProps.at(-1)!["source"] as SendToAgentSource,
  action,
  target: { kind: "new-panel", selection: { kind: "default", instanceId: "codex" } } as never,
});

const previewContentFor = () =>
  h.buttonProps.at(-1)!["previewContentFor"] as (choice: SendChoice) => {
    leadIn: string;
    attachments: Array<{ label: string; text: string }>;
    loadAttachments?: () => Promise<Array<{ label: string; text: string }>>;
  } | null;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  if (typeof localStorage !== "undefined" && typeof localStorage.clear === "function") {
    localStorage.clear();
  }
  __resetProviderUsageFallbackConsentForTests();
  h.buttonProps.length = 0;
  h.live = null;
  h.usageData = null;
  h.usageQueryRefresh.mockReset();
  h.usageQueryRevalidate.mockReset();
  h.environment = null;
  h.menuOpen = false;
  h.terminalWrites = 0;
  h.requests = [];
  h.getAnswer.mockReset();
  h.getAnswer.mockResolvedValue({
    _tag: "Success",
    value: { requestId: "r1", text: "Two bugs.", truncated: false },
  });
  useSendToAgentStore.setState({ notes: {}, pending: {}, panels: {} });
  vi.mocked(services.cancelSendRequest).mockClear();
  h.getTerminalOutput.mockReset();
  h.getTerminalOutput.mockResolvedValue({
    threadId: "owner",
    terminalId: "term-1",
    text: "$ make test\nok",
    truncated: false,
    usedSource: "output",
    fellBack: false,
    startMissing: false,
  });
  baseContentFor.mockClear();
  selection = "";
  readBuffer = undefined;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("TerminalSendComposer", () => {
  it("the_preview_names_the_terminal_as_the_source", () => {
    render();
    expect(h.buttonProps.at(-1)!["source"]).toMatchObject({
      environmentId: "environment-a",
      threadId: "owner",
      terminalId: "term-1",
      projectId: ProjectId.make("project-a"),
      title: "Claude",
      checkout: "/repo/a",
    });
  });

  it("a_selection_of_30_lines_is_attached_and_labelled_as_a_selection", () => {
    selection = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\n");
    render();
    const content = previewContentFor()(choiceFor("second-opinion"));
    expect(content?.attachments).toHaveLength(1);
    expect(content?.attachments[0]).toMatchObject({ label: "Selection from Claude" });
    expect(content?.attachments[0]?.text.split("\n")).toHaveLength(30);
    expect(h.getTerminalOutput).not.toHaveBeenCalled();
  });

  it("opening_the_menu_reads_only_the_output_and_choosing_hand_off_reads_the_conversation", async () => {
    h.menuOpen = true;
    render();
    await act(async () => {});
    const input = { sourceThreadId: "owner", threadId: "owner", terminalId: "term-1" };
    expect(h.getTerminalOutput).toHaveBeenCalledTimes(1);
    expect(h.getTerminalOutput).toHaveBeenCalledWith({
      ...input,
      source: "output",
      part: "handoff",
    });
    expect(h.live?.source["terminalHasText"]).toBe(true);
    const content = previewContentFor()(choiceFor("hand-off"));
    expect(content?.attachments).toEqual([]);
    expect(h.getTerminalOutput).toHaveBeenCalledTimes(1);
    const attachments = (await content?.loadAttachments?.()) ?? [];
    expect(h.getTerminalOutput).toHaveBeenLastCalledWith({
      ...input,
      source: "conversation",
      part: "handoff",
    });
    expect(attachments[0]).toMatchObject({ label: "Recent output of Claude" });
  });

  it("hand_off_attaches_the_conversation_and_second_opinion_its_last_answer", async () => {
    h.getTerminalOutput.mockImplementation(async (input: { part: string }) => ({
      threadId: "owner",
      terminalId: "term-1",
      text:
        input.part === "handoff" ? "[user] Test question\n[assistant] Test answer" : "Test answer",
      truncated: false,
      usedSource: "conversation",
      fellBack: false,
      startMissing: false,
    }));
    h.menuOpen = true;
    render();
    await act(async () => {});
    const handOff = (await previewContentFor()(choiceFor("hand-off"))?.loadAttachments?.()) ?? [];
    expect(handOff[0]).toMatchObject({
      label: "Conversation of Claude",
      text: "[user] Test question\n[assistant] Test answer",
    });
    const secondOpinion =
      (await previewContentFor()(choiceFor("second-opinion"))?.loadAttachments?.()) ?? [];
    expect(secondOpinion[0]).toMatchObject({
      label: "Conversation of Claude",
      text: "Test answer",
    });
    expect(h.getTerminalOutput).toHaveBeenLastCalledWith({
      sourceThreadId: "owner",
      threadId: "owner",
      terminalId: "term-1",
      source: "conversation",
      part: "last-answer",
    });
  });

  it("a_long_conversation_handoff_is_attached_whole_with_its_newest_messages", async () => {
    const text = `[user] ${"q".repeat(4_000)}\n${"[assistant] a\n".repeat(1_800)}[assistant] newest`;
    h.getTerminalOutput.mockResolvedValue({
      threadId: "owner",
      terminalId: "term-1",
      text,
      truncated: true,
      usedSource: "conversation",
      fellBack: false,
      startMissing: false,
    });
    h.menuOpen = true;
    render();
    await act(async () => {});
    const attachments =
      (await previewContentFor()(choiceFor("hand-off"))?.loadAttachments?.()) ?? [];
    expect(attachments[0]).toMatchObject({
      label: "Conversation of Claude",
      text,
      leftOut: null,
      note: null,
    });
  });

  it("a_conversation_whose_start_was_not_read_says_so", async () => {
    h.getTerminalOutput.mockResolvedValue({
      threadId: "owner",
      terminalId: "term-1",
      text: "[user] Test question\n[assistant] Test answer",
      truncated: true,
      usedSource: "conversation",
      fellBack: false,
      startMissing: true,
    });
    h.menuOpen = true;
    render();
    await act(async () => {});
    const attachments =
      (await previewContentFor()(choiceFor("hand-off"))?.loadAttachments?.()) ?? [];
    expect(attachments[0]).toMatchObject({
      label: "Conversation of Claude",
      note: "The start of the conversation is not included.",
    });
  });

  it("the_preview_says_recent_output_was_used_when_the_conversation_could_not_be_read", async () => {
    h.getTerminalOutput.mockResolvedValue({
      threadId: "owner",
      terminalId: "term-1",
      text: "$ make test\nok",
      truncated: false,
      usedSource: "output",
      fellBack: true,
      startMissing: false,
    });
    h.menuOpen = true;
    render();
    await act(async () => {});
    for (const action of ["hand-off", "second-opinion"] as const) {
      const attachments = (await previewContentFor()(choiceFor(action))?.loadAttachments?.()) ?? [];
      expect(attachments[0]).toMatchObject({
        label: "Recent output of Claude, because the conversation could not be read",
        text: "$ make test\nok",
      });
    }
    // The menu's output read, then one conversation read per choice.
    expect(h.getTerminalOutput).toHaveBeenCalledTimes(3);
  });

  it("a_mounted_terminal_attaches_its_rendered_buffer_not_the_servers_raw_tail", async () => {
    const read = vi.fn(() => ({
      text: "> identify the terminal",
      truncated: true,
      usedSource: "output" as const,
    }));
    readBuffer = read;
    h.menuOpen = true;
    render();
    await act(async () => {});
    // Opening the menu reads the rendered text only.
    expect(h.getTerminalOutput).not.toHaveBeenCalled();
    expect(h.live?.source["terminalHasText"]).toBe(true);
    h.getTerminalOutput.mockResolvedValue({
      threadId: "owner",
      terminalId: "term-1",
      text: "identifyth erminal ....",
      truncated: false,
      usedSource: "output",
      fellBack: true,
      startMissing: false,
    });
    const content = previewContentFor()(choiceFor("second-opinion"));
    const attachments = (await content?.loadAttachments?.()) ?? [];
    expect(h.getTerminalOutput).toHaveBeenCalledWith(
      expect.objectContaining({ source: "conversation" }),
    );
    expect(attachments[0]).toMatchObject({
      label: "Recent output of Claude, because the conversation could not be read",
      text: "> identify the terminal",
      note: "Only the most recent output is included.",
    });
    expect(h.terminalWrites).toBe(0);
  });

  it("a_readable_conversation_is_attached_as_the_server_read_it", async () => {
    readBuffer = () => ({ text: "screen", truncated: false, usedSource: "output" });
    h.getTerminalOutput.mockResolvedValue({
      threadId: "owner",
      terminalId: "term-1",
      text: "[user] hi\n[assistant] hello",
      truncated: false,
      usedSource: "conversation",
      fellBack: false,
      startMissing: false,
    });
    render();
    const content = previewContentFor()(choiceFor("hand-off"));
    const attachments = (await content?.loadAttachments?.()) ?? [];
    expect(attachments[0]).toMatchObject({
      label: "Conversation of Claude",
      text: "[user] hi\n[assistant] hello",
    });
  });

  it("the_buffer_is_not_read_while_the_menu_is_closed", () => {
    const read = vi.fn(() => null);
    readBuffer = read;
    render();
    expect(read).not.toHaveBeenCalled();
  });

  it("an_unmounted_terminal_falls_back_to_the_server_read", async () => {
    readBuffer = () => null;
    h.menuOpen = true;
    render();
    await act(async () => {});
    expect(h.getTerminalOutput).toHaveBeenCalledTimes(1);
  });

  it("a_selection_still_wins_over_the_buffer", () => {
    const read = vi.fn(() => ({ text: "buffer", truncated: false, usedSource: "output" as const }));
    readBuffer = read;
    selection = "picked";
    render();
    const content = previewContentFor()(choiceFor("second-opinion"));
    expect(content?.attachments[0]).toMatchObject({ label: "Selection from Claude" });
    expect(read).not.toHaveBeenCalled();
  });

  it("an_empty_terminal_disables_second_opinion_and_hand_off_with_the_reason", async () => {
    h.getTerminalOutput.mockResolvedValue({
      threadId: "owner",
      terminalId: "term-1",
      text: "",
      truncated: false,
      usedSource: "output",
      fellBack: false,
      startMissing: false,
    });
    h.menuOpen = true;
    render();
    await act(async () => {});
    const source = h.live!.source as unknown as SendToAgentSource;
    for (const action of ["second-opinion", "hand-off"] as const) {
      expect(resolveActionAvailability({ source, action, serverSupported: true })).toEqual({
        disabledReason: NOTHING_TO_ATTACH_REASON,
      });
    }
    expect(
      resolveActionAvailability({ source, action: "review", serverSupported: true }).disabledReason,
    ).toBeNull();
  });

  it("leaves Review, Message and Take over from to the host chat", () => {
    render();
    for (const action of ["review", "message", "take-over"] as const) {
      previewContentFor()(choiceFor(action));
    }
    expect(baseContentFor).toHaveBeenCalledTimes(3);
  });

  it("reads nothing while the menu is closed", () => {
    render();
    expect(h.getTerminalOutput).not.toHaveBeenCalled();
    expect(container.querySelector("[data-live]")).toBeNull();
  });

  it("nothing_is_typed_into_the_terminal", async () => {
    h.menuOpen = true;
    selection = "picked";
    render();
    await act(async () => {});
    const content = previewContentFor()(choiceFor("second-opinion"));
    await content?.loadAttachments?.();
    expect(h.terminalWrites).toBe(0);
  });

  it("the_control_counts_the_answers_waiting_for_this_terminal_only", () => {
    const request = (requestId: string, source: string, state: string) => ({
      requestId,
      source,
      state,
    });
    h.requests = [
      request("r1", "terminal:owner/term-1", "answered"),
      request("r2", "terminal:owner/term-1", "read"),
      request("r3", "terminal:owner/term-2", "answered"),
      request("r4", "thread:owner", "answered"),
    ];
    render();
    expect(h.buttonProps.at(-1)!["waitingAnswers"]).toBe(1);
    expect(h.buttonProps.at(-1)!["prominent"]).toBe(true);
  });

  describe("answers and requests of this terminal", () => {
    const terminalRequest = (overrides: Record<string, unknown> = {}) => ({
      requestId: "r1",
      projectId: "project-a",
      action: "review",
      source: "terminal:owner/term-1",
      sourceThreadId: "owner",
      target: "thread:target",
      targetThreadId: "target",
      takenOver: null,
      state: "answered",
      reason: null,
      dismissedAt: null,
      ...overrides,
    });
    const notices = () => document.body.querySelectorAll("[data-answer-notice]");
    const trigger = () =>
      container.querySelector<HTMLButtonElement>('button[aria-label^="Send requests"]');
    const open = async () => {
      await act(async () => trigger()!.click());
    };
    const pressed = (text: string) =>
      [...document.body.querySelectorAll<HTMLButtonElement>("button")].find((entry) =>
        entry.textContent?.includes(text),
      );

    it("taking_over_into_a_terminal_sends_the_handoff_of_the_picked_agent_to_the_terminal_itself", async () => {
      const loadHandoff = vi.fn(() =>
        Promise.resolve({ text: "picked agent handoff", leftOut: 0, includedMessages: 3 }),
      );
      baseContentFor.mockImplementation(((choice: SendChoice) =>
        choice.target.kind === "agent"
          ? buildTakeOverContent({
              source: choice.source,
              picked: choice.target.row,
              loadHandoff,
              loadTerminalOutput: null,
            })
          : null) as never);
      render();
      const picked = {
        ref: { environmentId: "environment-a", threadId: "picked" },
        terminalId: null,
        shell: { title: "Picked agent" },
      };
      const choice: SendChoice = {
        source: h.buttonProps.at(-1)!["source"] as SendToAgentSource,
        action: "take-over",
        target: { kind: "agent", row: picked, address: "thread:picked" } as never,
      };
      const content = previewContentFor()(choice)!;
      const attachments = (await content.loadAttachments?.()) ?? [];
      const send = vi.fn(() => Promise.resolve({ kind: "sent" as const }));
      await submitSendChoice(
        { send, createPanel: vi.fn(), newId: () => "request-1" },
        choice,
        {
          leadIn: content.leadIn,
          note: "",
          attachments: attachments.map(({ label, text }) => ({ label, text })),
        },
        () => true,
      );
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "take-over",
          source: "terminal:owner/term-1",
          target: "terminal:owner/term-1",
          takenOver: "thread:picked",
          attachments: [{ label: "Handoff from Picked agent", text: "picked agent handoff" }],
        }),
      );
      expect(loadHandoff).toHaveBeenCalledWith("picked");
      expect(h.terminalWrites).toBe(0);
      baseContentFor.mockReset();
      baseContentFor.mockReturnValue(null as never);
    });

    it("a_terminal_sources_notice_is_on_its_control", async () => {
      h.requests = [terminalRequest()];
      render();
      expect(h.buttonProps.at(-1)!["waitingAnswers"]).toBe(1);
      expect(trigger()?.getAttribute("aria-label")).toBe("Send requests, 1 answer waiting");
      expect(notices()).toHaveLength(0);
      await open();
      expect(notices()).toHaveLength(1);
      expect(document.body.querySelector('[role="status"]')?.contains(notices()[0]!)).toBe(true);
    });

    it("a_terminal_notice_survives_a_reload", async () => {
      h.requests = [terminalRequest()];
      render();
      act(() => root.unmount());
      root = createRoot(container);
      render();
      await open();
      expect(notices()).toHaveLength(1);
    });

    it("dismissing_the_last_row_moves_focus_to_the_send_to_agent_control_and_closes_the_popover", async () => {
      h.requests = [terminalRequest()];
      render();
      await open();
      const dismiss = pressed("Dismiss")!;
      dismiss.focus();
      expect(document.activeElement).toBe(dismiss);
      h.requests = [];
      render();
      await act(async () => {});
      expect(trigger()).toBeNull();
      expect(document.activeElement?.getAttribute("aria-label")).toBe("Send to agent");
      // A later request must not find the popover still open.
      h.requests = [terminalRequest({ requestId: "r2" })];
      render();
      expect(notices()).toHaveLength(0);
    });

    it("the_open_signal_belongs_to_the_terminal_it_was_raised_for", async () => {
      h.requests = [terminalRequest()];
      render();
      await open();
      await act(async () => pressed("Bring back")!.click());
      await act(async () => {});
      expect(h.buttonProps.at(-1)!["openSignal"]).toBe(1);
      render("term-2");
      expect(h.buttonProps.at(-1)!["openSignal"]).toBe(0);
      render("term-1");
      expect(h.buttonProps.at(-1)!["openSignal"]).toBe(0);
    });

    it("a plain request shows its row with Cancel, Open and no notice, and Cancel cancels it", async () => {
      h.requests = [terminalRequest({ action: "message", state: "queued" })];
      render();
      await open();
      expect(notices()).toHaveLength(0);
      expect(document.body.textContent).toContain("Queued for Chat");
      expect(pressed("Open")).toBeDefined();
      await act(async () => pressed("Cancel")!.click());
      expect(services.cancelSendRequest).toHaveBeenCalledWith("r1");
    });

    it("the control names a request that is not answered, not only an answer", () => {
      h.requests = [terminalRequest({ state: "not_answered", reason: "recipient_gone" })];
      render();
      expect(trigger()?.getAttribute("aria-label")).toBe("Send requests, 1 request");
    });

    it("bring_back_opens_the_terminal_composer_with_the_quoted_answer_and_types_nothing", async () => {
      h.requests = [terminalRequest()];
      render();
      const before = (h.buttonProps.at(-1)!["openSignal"] as number | undefined) ?? 0;
      await open();
      await act(async () => pressed("Bring back")!.click());
      await act(async () => {});
      const key = `${sendSourceKey({ environmentId: threadRef.environmentId, threadId: threadRef.threadId, terminalId: "term-1" })}:message`;
      expect(useSendToAgentStore.getState().notes[key]).toBe("Review from Chat:\n\n> Two bugs.");
      expect((h.buttonProps.at(-1)!["openSignal"] as number) > before).toBe(true);
      expect(h.terminalWrites).toBe(0);
      expect(services.dismissSendRequest).toHaveBeenCalledWith("r1");
    });
  });

  it("renders nothing without the host chat's services", () => {
    act(() =>
      root.render(
        <TerminalSendComposer
          threadRef={threadRef}
          terminalId="term-1"
          terminalLabel="Claude"
          readSelection={() => ""}
        />,
      ),
    );
    expect(container.querySelector("[data-send-to-agent]")).toBeNull();
  });

  it("drops cached 100% Claude usage hint immediately while menu is open when consent leaves allow", async () => {
    const now = DateTime.makeUnsafe(new Date());
    h.usageData = {
      readAt: now,
      isFetching: false,
      providers: [
        {
          provider: "claude",
          status: "ok",
          session: { usedPercent: 100, windowMinutes: 300, resetsAt: null, resetDescription: null },
          weekly: null,
          fableWeekly: null,
          windowGroups: [],
          planType: null,
          rateLimitResetCredits: null,
          updatedAt: now,
          error: null,
          metadata: {},
        },
      ],
    };
    h.environment = {
      serverConfig: {
        environment: { capabilities: { usageAccess: true } },
        settings: { usageAccess: { claude: "allow", codex: "ask" } },
      },
    };
    const claudeRow = {
      key: "claude-1",
      terminalId: null,
      providerDriverKind: "claudeAgent",
      shell: { session: { status: "ready", lastErrorClass: null } },
    };

    h.menuOpen = true;
    render();
    await act(async () => {});
    expect(h.live?.hintFor(claudeRow)).toMatchObject({
      kind: "usage-limit",
      text: "Out of usage",
    });
    expect(h.usageQueryRefresh).not.toHaveBeenCalled();

    h.environment = {
      serverConfig: {
        environment: { capabilities: { usageAccess: true } },
        settings: { usageAccess: { claude: "ask", codex: "ask" } },
      },
    };
    render();
    await act(async () => {});
    expect(h.live?.hintFor(claudeRow)).toBeNull();
    expect(h.usageQueryRevalidate).toHaveBeenCalledTimes(1);
    expect(h.usageQueryRefresh).not.toHaveBeenCalled();

    // Older server fallback consent: once a fresh read settles, allow -> deny drops hint and revalidates cache immediately.
    h.usageQueryRevalidate.mockClear();
    const refreshedAt = DateTime.makeUnsafe(Date.now() + 1_000);
    h.usageData = {
      ...(h.usageData as Record<string, unknown>),
      readAt: refreshedAt,
      providers: [
        {
          ...(h.usageData as { providers: Array<Record<string, unknown>> }).providers[0]!,
          updatedAt: refreshedAt,
        },
      ],
    };
    h.environment = {
      serverConfig: {
        environment: { capabilities: { usageAccess: false } },
        settings: { usageAccess: { claude: "allow", codex: "allow" } },
      },
    };
    act(() => {
      setFallbackUsageAccess(threadRef.environmentId, "claude", "allow");
    });
    render();
    await act(async () => {});
    expect(h.live?.hintFor(claudeRow)).toMatchObject({
      kind: "usage-limit",
      text: "Out of usage",
    });

    act(() => {
      setFallbackUsageAccess(threadRef.environmentId, "claude", "deny");
    });
    expect(h.live?.hintFor(claudeRow)).toBeNull();
    expect(h.usageQueryRevalidate).toHaveBeenCalledTimes(1);
    expect(h.usageQueryRefresh).not.toHaveBeenCalled();
  });

  it("suppresses stale 100% Claude hint across rapid allow -> deny -> allow while revalidation still returns pre-revocation readAt", async () => {
    const nowMs = Date.now();
    const t1 = DateTime.makeUnsafe(nowMs - 60_000);
    const t2 = DateTime.makeUnsafe(nowMs);
    const claudeSnapshot = {
      provider: "claude",
      status: "ok",
      session: { usedPercent: 100, windowMinutes: 300, resetsAt: null, resetDescription: null },
      weekly: null,
      fableWeekly: null,
      windowGroups: [],
      planType: null,
      rateLimitResetCredits: null,
      updatedAt: t1,
      error: null,
      metadata: {},
    };
    h.usageData = {
      readAt: t1,
      isFetching: false,
      providers: [claudeSnapshot],
    };
    h.environment = {
      serverConfig: {
        environment: { capabilities: { usageAccess: true } },
        settings: { usageAccess: { claude: "allow", codex: "ask" } },
      },
    };
    const claudeRow = {
      key: "claude-1",
      terminalId: null,
      providerDriverKind: "claudeAgent",
      shell: { session: { status: "ready", lastErrorClass: null } },
    };

    h.menuOpen = true;
    render();
    await act(async () => {});
    expect(h.live?.hintFor(claudeRow)).toMatchObject({
      kind: "usage-limit",
      text: "Out of usage",
    });

    // Rapid revoke -> re-allow while the shared query still returns pre-revocation T1.
    h.environment = {
      serverConfig: {
        environment: { capabilities: { usageAccess: true } },
        settings: { usageAccess: { claude: "deny", codex: "ask" } },
      },
    };
    render();
    await act(async () => {});
    expect(h.live?.hintFor(claudeRow)).toBeNull();

    h.environment = {
      serverConfig: {
        environment: { capabilities: { usageAccess: true } },
        settings: { usageAccess: { claude: "allow", codex: "ask" } },
      },
    };
    render();
    await act(async () => {});
    expect(h.live?.hintFor(claudeRow)).toBeNull();

    // Fresh snapshot at T2 clears suppression.
    h.usageData = {
      readAt: t2,
      isFetching: false,
      providers: [{ ...claudeSnapshot, updatedAt: t2 }],
    };
    render();
    await act(async () => {});
    expect(h.live?.hintFor(claudeRow)).toMatchObject({
      kind: "usage-limit",
      text: "Out of usage",
    });
  });
});
