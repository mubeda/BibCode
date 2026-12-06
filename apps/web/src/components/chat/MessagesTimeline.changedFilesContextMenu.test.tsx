// @vitest-environment happy-dom
import {
  CheckpointRef,
  EnvironmentId,
  MessageId,
  TurnId,
  type ContextMenuEntry,
} from "@bibcode/contracts";
import { AsyncResult } from "effect/reactivity";
import { act, createRef, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { LegendListRef } from "@legendapp/list/react";

const mocks = vi.hoisted(() => ({
  primaryEnvironmentId: "env-primary" as EnvironmentId,
  preparedConnections: new Map<string, { httpBaseUrl: string }>([
    ["env-remote-node", { httpBaseUrl: "http://127.0.0.1:4300" }],
    ["remote:3f2f6a52-1111-4222-8333-444455556666", { httpBaseUrl: "http://127.0.0.1:4301" }],
  ]),
  contextMenuShow: vi.fn(),
  createDownloadUrl: vi.fn(),
  createAssetUrl: vi.fn(),
  openFile: vi.fn(),
  revealInFiles: vi.fn(),
  toastAdd: vi.fn(),
}));

vi.mock("@legendapp/list/react", () => ({
  LegendList: (props: {
    data: Array<{ id: string }>;
    renderItem: (args: { item: { id: string } }) => ReactNode;
  }) => (
    <div>
      {props.data.map((item) => (
        <div key={item.id}>{props.renderItem({ item })}</div>
      ))}
    </div>
  ),
}));

vi.mock("~/state/environments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/state/environments")>();
  return {
    ...actual,
    usePrimaryEnvironmentId: () => mocks.primaryEnvironmentId,
  };
});

vi.mock("~/state/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/state/session")>();
  return {
    ...actual,
    readPreparedConnection: (environmentId: EnvironmentId) =>
      mocks.preparedConnections.get(environmentId),
  };
});

vi.mock("~/state/projects", () => ({
  projectEnvironment: { createDownloadUrl: "project-create-download-url" },
}));

vi.mock("~/state/assets", () => ({
  assetEnvironment: { createUrl: "asset-create-url" },
}));

vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (key: unknown) =>
    key === "project-create-download-url" ? mocks.createDownloadUrl : vi.fn(),
}));

vi.mock("~/state/use-atom-query-runner", () => ({
  useAtomQueryRunner: (key: unknown) =>
    key === "asset-create-url" ? mocks.createAssetUrl : vi.fn(),
}));

vi.mock("~/previewStateStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/previewStateStore")>();
  return {
    ...actual,
    canPreviewAnyUrlInRuntime: () => true,
  };
});

vi.mock("~/localApi", () => ({
  readLocalApi: () => ({
    contextMenu: { show: mocks.contextMenuShow },
  }),
}));

vi.mock("~/rightPanelStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/rightPanelStore")>();
  return {
    ...actual,
    useRightPanelStore: Object.assign(actual.useRightPanelStore, {
      getState: () => ({
        ...actual.useRightPanelStore.getState(),
        openFile: mocks.openFile,
        revealInFiles: mocks.revealInFiles,
      }),
    }),
  };
});

vi.mock("~/components/ui/toast", () => ({
  toastManager: { add: (...args: unknown[]) => mocks.toastAdd(...args) },
  stackedThreadToast: (value: unknown) => value,
}));

vi.mock("../ChatMarkdown", () => ({
  default: ({ text }: { text: string }) => <div>{text}</div>,
}));

import { MessagesTimeline } from "./MessagesTimeline";
import { useUiStateStore } from "../../uiStateStore";

describe("MessagesTimeline -> ChangedFilesTree remote context menu (#464)", () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    document.body.innerHTML = "";
    delete (window as { desktopBridge?: unknown }).desktopBridge;
    useUiStateStore.setState({ threadChangedFilesExpandedById: {} });
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("carries originating remote environmentId and workspaceRoot from MessagesTimeline into ChangedFilesTree Download", async () => {
    const remoteEnvId = EnvironmentId.make("env-remote-node");
    const routeThreadKey = `${remoteEnvId}:thread-remote-42`;
    const turnId = TurnId.make("turn-remote-42");
    const messageId = MessageId.make("msg-assistant-42");

    useUiStateStore.setState({
      threadChangedFilesExpandedById: {
        [routeThreadKey]: { [turnId]: true },
      },
    });

    mocks.createDownloadUrl.mockResolvedValueOnce(
      AsyncResult.success({
        relativeUrl: "/api/transfers/dl-token-42",
        fileName: "remote.jpeg",
      }),
    );
    mocks.contextMenuShow.mockResolvedValueOnce("download");

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <MessagesTimeline
          isWorking={false}
          activeTurnInProgress={false}
          activeTurnStartedAt={null}
          listRef={createRef<LegendListRef | null>()}
          latestTurn={null}
          runningTurnId={null}
          turnDiffSummaryByAssistantMessageId={
            new Map([
              [
                messageId,
                {
                  turnId,
                  completedAt: "2026-12-05T08:00:00.000Z",
                  status: "ready",
                  checkpointRef: CheckpointRef.make("cp-42"),
                  assistantMessageId: messageId,
                  checkpointTurnCount: 1,
                  files: [
                    { path: "images/remote.jpeg", kind: "added", additions: 1, deletions: 0 },
                  ],
                },
              ],
            ])
          }
          routeThreadKey={routeThreadKey}
          onOpenTurnDiff={() => {}}
          revertTurnCountByUserMessageId={new Map()}
          onRevertUserMessage={() => {}}
          onResolveTurnDelivery={() => {}}
          resolvingTurnDeliveryMessageId={null}
          blockingDelivery={null}
          instanceLabels={new Map()}
          queuedMessages={[]}
          queuedStatuses={[]}
          onSteerQueuedMessage={() => {}}
          onSendNowQueuedMessage={() => {}}
          onCancelQueuedMessage={() => {}}
          resolvingQueuedMessageId={null}
          queuedMessageErrors={{}}
          attachmentUploads={{}}
          onCancelAttachmentUpload={() => {}}
          isRevertingCheckpoint={false}
          onImageExpand={() => {}}
          activeThreadEnvironmentId={remoteEnvId}
          markdownCwd="/srv/remote-repo"
          resolvedTheme="dark"
          timestampFormat="locale"
          verboseChat={false}
          workspaceRoot="/srv/remote-repo"
          anchorMessageId={null}
          onAnchorReady={() => {}}
          onAnchorSizeChanged={() => {}}
          contentInsetEndAdjustment={0}
          onIsAtEndChange={() => {}}
          onManualNavigation={() => {}}
          onReasoningRowToggle={() => {}}
          timelineEntries={[
            {
              id: "entry-assistant-42",
              kind: "message",
              createdAt: "2026-12-05T08:00:00.000Z",
              message: {
                id: messageId,
                role: "assistant",
                text: "Added image.",
                turnId,
                createdAt: "2026-12-05T08:00:00.000Z",
                updatedAt: "2026-12-05T08:00:00.000Z",
                streaming: false,
              },
            },
          ]}
        />,
      );
    });

    const fileButton = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.includes("remote.jpeg"),
    );
    expect(fileButton).toBeTruthy();

    await act(async () => {
      fileButton!.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 15,
          clientY: 25,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mocks.contextMenuShow).toHaveBeenCalledTimes(1);
    const entries = mocks.contextMenuShow.mock.calls[0]![0] as readonly ContextMenuEntry<string>[];
    const ids = entries.flatMap((e) => ("separator" in e ? [] : [e.id]));
    expect(ids).toContain("download");
    expect(ids).toContain("copy-image");
    expect(ids).not.toContain("open-external-editor");
    expect(ids).not.toContain("open-in-file-manager");

    expect(mocks.createDownloadUrl).toHaveBeenCalledWith({
      environmentId: remoteEnvId,
      input: { cwd: "/srv/remote-repo", relativePath: "images/remote.jpeg" },
    });

    await act(async () => root.unmount());
  });

  it("offers Copy image, Open in Preview, and Download for real remote:<uuid> environment ids (#469)", async () => {
    const remoteEnvId = EnvironmentId.make("remote:3f2f6a52-1111-4222-8333-444455556666");
    const routeThreadKey = `${remoteEnvId}:thread-remote-99`;
    const turnId = TurnId.make("turn-remote-99");
    const messageId = MessageId.make("msg-assistant-99");

    useUiStateStore.setState({
      threadChangedFilesExpandedById: {
        [routeThreadKey]: { [turnId]: true },
      },
    });

    mocks.createDownloadUrl.mockResolvedValueOnce(
      AsyncResult.success({
        relativeUrl: "/api/transfers/dl-token-99",
        fileName: "page.html",
      }),
    );
    mocks.contextMenuShow.mockResolvedValueOnce("download");
    mocks.contextMenuShow.mockResolvedValueOnce(null);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <MessagesTimeline
          isWorking={false}
          activeTurnInProgress={false}
          activeTurnStartedAt={null}
          listRef={createRef<LegendListRef | null>()}
          latestTurn={null}
          runningTurnId={null}
          turnDiffSummaryByAssistantMessageId={
            new Map([
              [
                messageId,
                {
                  turnId,
                  completedAt: "2026-12-06T08:00:00.000Z",
                  status: "ready",
                  checkpointRef: CheckpointRef.make("cp-99"),
                  assistantMessageId: messageId,
                  checkpointTurnCount: 1,
                  files: [
                    { path: "docs/page.html", kind: "added", additions: 10, deletions: 0 },
                    { path: "assets/image.png", kind: "added", additions: 1, deletions: 0 },
                  ],
                },
              ],
            ])
          }
          routeThreadKey={routeThreadKey}
          onOpenTurnDiff={() => {}}
          revertTurnCountByUserMessageId={new Map()}
          onRevertUserMessage={() => {}}
          onResolveTurnDelivery={() => {}}
          resolvingTurnDeliveryMessageId={null}
          blockingDelivery={null}
          instanceLabels={new Map()}
          queuedMessages={[]}
          queuedStatuses={[]}
          onSteerQueuedMessage={() => {}}
          onSendNowQueuedMessage={() => {}}
          onCancelQueuedMessage={() => {}}
          resolvingQueuedMessageId={null}
          queuedMessageErrors={{}}
          attachmentUploads={{}}
          onCancelAttachmentUpload={() => {}}
          isRevertingCheckpoint={false}
          onImageExpand={() => {}}
          activeThreadEnvironmentId={remoteEnvId}
          markdownCwd="/srv/remote-repo"
          resolvedTheme="dark"
          timestampFormat="locale"
          verboseChat={false}
          workspaceRoot="/srv/remote-repo"
          anchorMessageId={null}
          onAnchorReady={() => {}}
          onAnchorSizeChanged={() => {}}
          contentInsetEndAdjustment={0}
          onIsAtEndChange={() => {}}
          onManualNavigation={() => {}}
          onReasoningRowToggle={() => {}}
          timelineEntries={[
            {
              id: "entry-assistant-99",
              kind: "message",
              createdAt: "2026-12-06T08:00:00.000Z",
              message: {
                id: messageId,
                role: "assistant",
                text: "Added html and image.",
                turnId,
                createdAt: "2026-12-06T08:00:00.000Z",
                updatedAt: "2026-12-06T08:00:00.000Z",
                streaming: false,
              },
            },
          ]}
        />,
      );
    });

    const htmlButton = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.includes("page.html"),
    );
    const pngButton = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.includes("image.png"),
    );
    expect(htmlButton).toBeTruthy();
    expect(pngButton).toBeTruthy();

    await act(async () => {
      htmlButton!.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 15,
          clientY: 25,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const htmlEntries = mocks.contextMenuShow.mock
      .calls[0]![0] as readonly ContextMenuEntry<string>[];
    const htmlIds = htmlEntries.flatMap((e) => ("separator" in e ? [] : [e.id]));
    expect(htmlIds).toContain("open-preview");
    expect(htmlIds).toContain("download");
    expect(mocks.createDownloadUrl).toHaveBeenCalledWith({
      environmentId: remoteEnvId,
      input: { cwd: "/srv/remote-repo", relativePath: "docs/page.html" },
    });
    expect(mocks.toastAdd).not.toHaveBeenCalled();

    await act(async () => {
      pngButton!.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 15,
          clientY: 25,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const pngEntries = mocks.contextMenuShow.mock
      .calls[1]![0] as readonly ContextMenuEntry<string>[];
    const pngIds = pngEntries.flatMap((e) => ("separator" in e ? [] : [e.id]));
    expect(pngIds).toContain("copy-image");

    await act(async () => root.unmount());
  });
});
