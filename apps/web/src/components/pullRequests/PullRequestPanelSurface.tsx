import { scopedThreadKey } from "@bibcode/client-runtime/environment";
import { resolveChangeRequestPresentationForKind } from "@bibcode/shared/sourceControl";
import type {
  GitRunStackedActionResult,
  ScopedProjectRef,
  ScopedThreadRef,
  SourceControlProviderKind,
} from "@bibcode/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useMemo, useState } from "react";
import { usePrimarySettings } from "../../hooks/useSettings";
import { usePullRequestsStore } from "../../pullRequestsStore";
import {
  type PullRequestReturnSurface,
  type PullRequestRightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "../../rightPanelStore";
import { sourceControlDraftKey } from "../../sourceControlDraft";
import { useSourceControlPanelStore } from "../../sourceControlPanelStore";
import { useServerConfigs } from "../../state/entities";
import { useEnvironmentConnectionState } from "../../state/environments";
import { GitManagerDisabledReasonButton } from "../gitManager/GitManagerDisabledReasonButton";
import { GitManagerCreatePullRequestDialog } from "../gitManager/provider/GitManagerCreatePullRequestDialog";
import type { CreatePullRequestDraftState } from "../gitManager/provider/GitManagerPullRequestPanel.logic";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { PullRequestsDetailView } from "./detail/PullRequestsDetailView";
import {
  PullRequestsFileAnchorContext,
  type PullRequestsNavigation,
  PullRequestsNavigationContext,
} from "./detail/pullRequestsNavigation";
import {
  PULL_REQUESTS_DISABLED_IN_SETTINGS_MESSAGE,
  resolvePullRequestsAvailability,
  resolvePullRequestsMutationsDisabledReason,
} from "./pullRequestsAvailability";
import { PullRequestsContextRefresh } from "./pullRequestsContextRefresh";
import { PullRequestsPanel } from "./PullRequestsPanel";
import { PullRequestsUnavailableState } from "./PullRequestsUnavailableState";
import { usePullRequestsContextQuery } from "./usePullRequestsContextQuery";

export interface PullRequestPanelSurfaceProps {
  threadRef: ScopedThreadRef;
  projectRef: ScopedProjectRef | null;
  gitCwd: string | null;
  workspaceUnavailable: string | null;
  surface: PullRequestRightPanelSurface;
}

function returnSurfaceBackLabel(target: PullRequestReturnSurface): string {
  return target === "sourceControl" ? "Back to Source Control" : "Back to Pipelines";
}

/** Pull Requests inside a thread's right panel: list view or one selected request. */
export function PullRequestPanelSurface(props: PullRequestPanelSurfaceProps) {
  // A definite width: the detail view lays out by its container's inline size.
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <PullRequestPanelSurfaceContent {...props} />
    </div>
  );
}

function PullRequestPanelSurfaceContent({
  threadRef,
  projectRef,
  gitCwd,
  workspaceUnavailable,
  surface,
}: PullRequestPanelSurfaceProps) {
  const navigate = useNavigate();
  const { environmentId } = threadRef;
  const threadKey = scopedThreadKey(threadRef);
  const projectId = projectRef?.projectId ?? null;
  const pendingCreate = useRightPanelStore(
    (state) => state.pendingCreatePullRequestByThreadKey[threadKey] ?? null,
  );
  const returnSurface = useRightPanelStore(
    (state) => state.pullRequestReturnSurfaceByThreadKey[threadKey] ?? null,
  );
  // The thread view rebuilds its project ref on every thread update; the detail view's
  // effects key on it.
  const stableProjectRef = useMemo(
    () => (projectId === null ? null : { environmentId, projectId }),
    [environmentId, projectId],
  );
  const connection = useEnvironmentConnectionState(environmentId);
  const serverConfig = useServerConfigs().get(environmentId) ?? null;
  const enabled = usePrimarySettings((settings) => settings.pullRequestsEnabled);
  const availability = resolvePullRequestsAvailability(connection.data, serverConfig, enabled);
  const selection = surface.selection;
  const effectiveCwd = selection?.cwd ?? gitCwd;
  // ChatView derives gitCwd from the loaded project, so a cwd means the project is known.
  const usable =
    availability.kind === "ready" &&
    effectiveCwd !== null &&
    workspaceUnavailable === null &&
    selection !== undefined;
  const { query, storedContext, rescan, recover } = usePullRequestsContextQuery({
    environmentId,
    cwd: effectiveCwd,
    enabled: usable,
  });
  const [fileAnchor, setFileAnchor] = useState<string | null>(null);
  const selectedNumber = selection?.number ?? null;
  const selectedProvider = selection?.provider ?? null;
  const handleSelectRequest = useCallback(
    (target: {
      readonly number: number;
      readonly provider: SourceControlProviderKind;
      readonly cwd?: string;
    }) => {
      setFileAnchor(null);
      const store = useRightPanelStore.getState();
      const activeReturn = store.pullRequestReturnSurfaceByThreadKey[threadKey] ?? null;
      store.openPullRequest(
        threadRef,
        target,
        undefined,
        activeReturn !== null ? { returnTo: activeReturn } : undefined,
      );
    },
    [threadKey, threadRef],
  );
  const navigation = useMemo<PullRequestsNavigation>(() => {
    const store = () => useRightPanelStore.getState();
    const clearSelection = () => {
      setFileAnchor(null);
      store().clearPullRequestSelection(threadRef, { preserveReturnSurface: true });
    };
    const goBack = () => {
      setFileAnchor(null);
      const returnTarget = store().consumePullRequestReturnSurface(threadRef);
      if (returnTarget !== null) {
        store().clearPullRequestSelection(threadRef, { preserveFocus: true });
        store().open(threadRef, returnTarget);
        return;
      }
      store().clearPullRequestSelection(threadRef);
    };
    return {
      selectTab: (tab) => {
        if (selectedNumber === null) return;
        store().setPullRequestTab(threadRef, selectedNumber, tab);
      },
      showFile: (path) => {
        if (selectedNumber === null) return;
        setFileAnchor(path);
        store().setPullRequestTab(threadRef, selectedNumber, "files");
      },
      setFileAnchor,
      openRequest: (target) => {
        if (selectedProvider === null) return;
        setFileAnchor(null);
        const activeReturn = store().pullRequestReturnSurfaceByThreadKey[threadKey] ?? null;
        store().openPullRequest(
          threadRef,
          {
            number: target,
            provider: selectedProvider,
            ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
          },
          undefined,
          activeReturn !== null ? { returnTo: activeReturn } : undefined,
        );
      },
      requestGone: clearSelection,
      discardDeleted: () => {
        if (selectedNumber === null || selectedProvider === null) return;
        const current = selectThreadRightPanelState(store().byThreadKey, threadRef).surfaces.find(
          (entry): entry is PullRequestRightPanelSurface => entry.kind === "pullRequest",
        );
        const currentEffectiveCwd = current?.selection?.cwd ?? gitCwd;
        if (
          current?.selection?.number === selectedNumber &&
          current.selection.provider === selectedProvider &&
          currentEffectiveCwd === effectiveCwd
        ) {
          setFileAnchor(null);
          store().clearPullRequestSelection(threadRef, {
            preserveFocus: true,
            preserveReturnSurface: true,
          });
        }
      },
      back: goBack,
      ...(returnSurface !== null ? { backLabel: returnSurfaceBackLabel(returnSurface) } : {}),
    };
  }, [effectiveCwd, gitCwd, returnSurface, selectedNumber, selectedProvider, threadKey, threadRef]);
  const pendingCreateAttemptId = pendingCreate?.attemptId;
  const handleCreateDraftChange = useCallback(
    (updater: (current: CreatePullRequestDraftState) => CreatePullRequestDraftState) => {
      useRightPanelStore
        .getState()
        .updatePendingCreatePullRequest(threadRef, updater, pendingCreateAttemptId);
    },
    [pendingCreateAttemptId, threadRef],
  );
  const pendingCreateRunning = pendingCreate?.draft?.progress.kind === "running";
  const handleReturnFromSurface = useCallback(() => {
    const store = useRightPanelStore.getState();
    if (store.pendingCreatePullRequestByThreadKey[threadKey]?.draft?.progress.kind === "running") {
      return;
    }
    store.clearPendingCreatePullRequest(threadRef);
    const returnTarget = store.consumePullRequestReturnSurface(threadRef);
    if (returnTarget !== null) {
      store.open(threadRef, returnTarget);
    }
  }, [threadKey, threadRef]);
  const handleCreateOpenChange = useCallback(
    (open: boolean) => {
      if (open) return;
      const store = useRightPanelStore.getState();
      // If `onDone` already opened the created MR/PR, pendingCreate was cleared there;
      // avoid overriding the newly opened detail view.
      if (!(threadKey in store.pendingCreatePullRequestByThreadKey)) return;
      store.clearPendingCreatePullRequest(threadRef);
      const returnTarget = store.consumePullRequestReturnSurface(threadRef);
      if (returnTarget !== null) {
        store.open(threadRef, returnTarget);
      }
    },
    [threadKey, threadRef],
  );
  const handleCreateSettled = useCallback(
    (result: GitRunStackedActionResult) => {
      if (pendingCreate === null) return;
      const currentPending =
        useRightPanelStore.getState().pendingCreatePullRequestByThreadKey[threadKey];
      if (
        pendingCreateAttemptId !== undefined &&
        currentPending?.attemptId !== pendingCreateAttemptId
      ) {
        return;
      }
      const submitted = pendingCreate.submittedDraft ?? pendingCreate.commitInput?.commitMessage;
      if (result.commit.status === "created" && submitted !== undefined) {
        useSourceControlPanelStore
          .getState()
          .clearCwdDraft(
            sourceControlDraftKey(pendingCreate.scope),
            submitted,
            pendingCreate.submittedCoAuthors ?? [],
          );
      }
    },
    [pendingCreate, pendingCreateAttemptId, threadKey],
  );
  const handleCreateDone = useCallback(
    (request: { number: number; provider: SourceControlProviderKind }) => {
      if (pendingCreate === null) return;
      useRightPanelStore.getState().openPullRequest(
        threadRef,
        {
          ...request,
          cwd: pendingCreate.scope.cwd,
        },
        undefined,
        { returnTo: pendingCreate.returnTo },
      );
    },
    [pendingCreate, threadRef],
  );
  const scope = useMemo(
    () => ({ environmentId, cwd: effectiveCwd ?? "" }),
    [effectiveCwd, environmentId],
  );

  if (availability.kind !== "ready") {
    return (
      <PullRequestsUnavailableState
        reason={
          availability.kind === "disabled_in_settings"
            ? PULL_REQUESTS_DISABLED_IN_SETTINGS_MESSAGE
            : availability.kind === "unsupported"
              ? "This environment does not support Pull Requests."
              : availability.reason
        }
        disabledInSettings={availability.kind === "disabled_in_settings"}
      />
    );
  }
  if (workspaceUnavailable !== null) {
    return <PullRequestsUnavailableState reason={workspaceUnavailable} />;
  }
  if (stableProjectRef === null || effectiveCwd === null) {
    return <PullRequestsUnavailableState reason="Waiting for project data." />;
  }
  if (
    pendingCreate !== null &&
    pendingCreate.scope.environmentId === environmentId &&
    pendingCreate.scope.cwd === gitCwd
  ) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="flex shrink-0 items-center border-b border-border/60 px-3 py-1.5">
          <GitManagerDisabledReasonButton
            disabledReason={pendingCreateRunning ? "Wait for the request to finish." : null}
            size="xs"
            variant="ghost"
            onClick={handleReturnFromSurface}
          >
            {returnSurfaceBackLabel(pendingCreate.returnTo)}
          </GitManagerDisabledReasonButton>
        </div>
        <GitManagerCreatePullRequestDialog
          open
          presentation="inline"
          attemptId={pendingCreate.attemptId}
          scope={pendingCreate.scope}
          draftState={pendingCreate.draft}
          onDraftStateChange={handleCreateDraftChange}
          {...(pendingCreate.commitInput ? { commitInput: pendingCreate.commitInput } : {})}
          onOpenChange={handleCreateOpenChange}
          onSettled={handleCreateSettled}
          onDone={handleCreateDone}
        />
      </div>
    );
  }
  if (selection === undefined) {
    if (returnSurface !== null) {
      return (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="flex shrink-0 items-center border-b border-border/60 px-3 py-1.5">
            <Button type="button" size="xs" variant="ghost" onClick={handleReturnFromSurface}>
              {returnSurfaceBackLabel(returnSurface)}
            </Button>
          </div>
          <PullRequestsPanel
            projectRef={stableProjectRef}
            mode="embedded"
            onSelectRequest={handleSelectRequest}
          />
        </div>
      );
    }
    return (
      <PullRequestsPanel
        projectRef={stableProjectRef}
        mode="embedded"
        onSelectRequest={handleSelectRequest}
      />
    );
  }
  const { number, provider, tab } = selection;
  if ((query.error !== null && !storedContext) || query.data?.status === "unavailable") {
    const unavailable = query.data?.status === "unavailable" ? query.data : null;
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="flex shrink-0 items-center border-b border-border/60 px-3 py-1.5">
          <Button type="button" size="xs" variant="ghost" onClick={() => navigation.back?.()}>
            {returnSurface !== null ? returnSurfaceBackLabel(returnSurface) : "Back"}
          </Button>
        </div>
        <PullRequestsUnavailableState
          reason={query.error ?? unavailable!.message}
          authCommand={unavailable?.authCommand ?? null}
          installHint={unavailable?.installHint ?? null}
          onRescan={rescan}
          isPending={query.isPending}
        />
      </div>
    );
  }
  if (query.data === null) {
    return (
      <div role="status" className="space-y-3 p-4">
        <span className="sr-only">
          Loading {resolveChangeRequestPresentationForKind(provider).longName}…
        </span>
        <Skeleton className="h-8 w-60" />
        <Skeleton className="h-14 w-full" />
      </div>
    );
  }
  const openFullPage = () => {
    // The full page reads its checkout from the project's saved choice. Carry the active one,
    // so the page shows the same request against the same checkout; its Worktree picker
    // shows the switch and changes it back in one step, like Git Manager's link.
    usePullRequestsStore.getState().setCheckoutCwd(stableProjectRef, effectiveCwd);
    void navigate({
      to: "/project/$environmentId/$projectId/pull-requests/$number",
      params: { ...stableProjectRef, number: String(number) },
      search: { tab },
    });
  };
  // An element, not a component: the detail view calls headerActions while rendering.
  const openFullPageButton = (
    <Button size="sm" variant="link" onClick={openFullPage}>
      Open full page
    </Button>
  );
  return (
    <PullRequestsContextRefresh value={recover}>
      <PullRequestsNavigationContext value={navigation}>
        <PullRequestsFileAnchorContext value={fileAnchor}>
          <PullRequestsDetailView
            // A different repository or account at the same checkout path remounts the
            // detail, as on the full page: its queries are keyed by checkout and number.
            key={JSON.stringify([
              effectiveCwd,
              number,
              query.data.provider,
              query.data.host,
              query.data.repository,
              query.data.account.login,
            ])}
            scope={scope}
            projectRef={stableProjectRef}
            context={query.data}
            number={number}
            tab={tab}
            mutationsDisabledReason={resolvePullRequestsMutationsDisabledReason(serverConfig)}
            headerActions={() => openFullPageButton}
          />
        </PullRequestsFileAnchorContext>
      </PullRequestsNavigationContext>
    </PullRequestsContextRefresh>
  );
}
