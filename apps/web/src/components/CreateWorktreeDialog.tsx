"use client";

// TODO(orca-port): this is a first working pass wired against the plan in
// .superpowers/orca-port/00-port-plan.md and w2-findings.md. Several exact
// field/prop names are best-effort (marked below) and should be re-verified
// against tsgo/runtime once S1's pinned interfaces (kind field, vcs.clone)
// land and this can be re-tested end-to-end.

import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@bibcode/client-runtime/state/runtime";
import {
  parseScopedProjectKey,
  scopedProjectKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@bibcode/client-runtime/environment";
import type { EnvironmentId, ScopedProjectRef } from "@bibcode/contracts";
import { DEFAULT_PROVIDER_INTERACTION_MODE, DEFAULT_RUNTIME_MODE } from "@bibcode/contracts";
import { useNavigate } from "@tanstack/react-router";
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import { usePrimaryDefaultAgent } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { newCommandId, newThreadId } from "~/lib/utils";
import { resolveProviderSessionSelectionForInstance } from "~/providerSessionSelection";
import { useCenterPanelStore } from "~/centerPanelStore";
import { useProjects, useServerConfigs } from "~/state/entities";
import { useEnvironment, usePrimaryEnvironmentId } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { vcsEnvironment } from "~/state/vcs";
import { worktreeEnvironment } from "~/state/worktrees";

import {
  buildSmartRows,
  canReuseBranch,
  detectSmartMode,
  filterRefsByQuery,
  findExactRefMatch,
  getCreateWorktreeDisabled,
  githubWorkItemBranchName,
  parseGitHubWorkItem,
  refIdentityKey,
  resolveDefaultAgentChoice,
  resolveWorktreeCreateInput,
  type AgentServerConnection,
  reuseBranchHint,
  suggestNextAvailableBranchName,
  suggestWorktreeNameFromRef,
  type GitHubWorkItemRef,
  type RefLike,
  type SmartRow,
  type WorktreeSourceMode,
} from "./CreateWorktreeDialog.logic";
import { Button } from "./ui/button";
import { Collapsible, CollapsibleTrigger, CollapsiblePanel } from "./ui/collapsible";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { Kbd } from "./ui/kbd";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "./ui/select";
import { Switch } from "./ui/switch";
import { stackedThreadToast, toastManager } from "./ui/toast";
import {
  buildProviderAgentActions,
  isProviderAgentActionSelectable,
} from "./chat/providerAgentActions";
import { ProviderInstanceIcon } from "./chat/ProviderInstanceIcon";

export interface CreateWorktreeDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly defaultProjectRef?: ScopedProjectRef | null;
  readonly initialBranch?: string | null;
  readonly initialBranchRef?: RefLike | null;
}

interface WorktreeProjectSelection {
  readonly projectRef: ScopedProjectRef | null;
  readonly branchRefKey: string | null;
}

function sameProjectRef(left: ScopedProjectRef | null, right: ScopedProjectRef | null): boolean {
  return (
    left === right ||
    (left !== null &&
      right !== null &&
      left.environmentId === right.environmentId &&
      left.projectId === right.projectId)
  );
}

const TAB_OPTIONS: ReadonlyArray<{ value: WorktreeSourceMode; label: string }> = [
  { value: "smart", label: "Smart" },
  { value: "github", label: "GitHub" },
  { value: "branch", label: "Branch" },
];

/** The name, and the name this dialog last suggested: a suggestion never replaces a typed name. */
interface WorktreeNameState {
  readonly text: string;
  readonly automatic: string | null;
}

const EMPTY_WORKTREE_NAME: WorktreeNameState = { text: "", automatic: null };

/** Stops tracking the suggestion, clearing the name if it is still that suggestion. */
function forgetAutomaticName(name: WorktreeNameState): WorktreeNameState {
  if (name.automatic === null) return name;
  return { text: name.text === name.automatic ? "" : name.text, automatic: null };
}

export function CreateWorktreeDialog({
  open,
  onOpenChange,
  defaultProjectRef = null,
  initialBranch = null,
  initialBranchRef = null,
}: CreateWorktreeDialogProps) {
  const navigate = useNavigate();
  const nameInputRef = useRef<HTMLInputElement>(null);
  const sourceInputRef = useRef<HTMLInputElement>(null);

  const projects = useProjects();
  const serverConfigs = useServerConfigs();
  const defaultAgent = usePrimaryDefaultAgent();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const agentNoticeId = useId();

  const [projectSelection, setProjectSelection] = useState<WorktreeProjectSelection>(() => ({
    projectRef: defaultProjectRef,
    branchRefKey: null,
  }));
  const { projectRef, branchRefKey } = projectSelection;
  const [seededBranchRef, setSeededBranchRef] = useState<RefLike | null>(null);
  const [mode, setMode] = useState<WorktreeSourceMode>("smart");
  const [name, setName] = useState<WorktreeNameState>(EMPTY_WORKTREE_NAME);
  const nameText = name.text;
  const [sourceText, setSourceText] = useState("");
  const [reuseSelectedBranch, setReuseSelectedBranch] = useState(false);
  const [baseBranchOverride, setBaseBranchOverride] = useState("");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [createMore, setCreateMore] = useState(false);
  // The agent the user picked in this opening; null follows the Default Agent.
  const [pickedAgentValue, setPickedAgentValue] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const previousOpenRef = useRef(false);
  const refsEnabledRef = useRef(false);

  const selectProjectTarget = useCallback((nextProjectRef: ScopedProjectRef | null) => {
    setProjectSelection((current) =>
      sameProjectRef(current.projectRef, nextProjectRef)
        ? current
        : { projectRef: nextProjectRef, branchRefKey: null },
    );
  }, []);
  const selectBranchRef = useCallback((branchRef: RefLike | null) => {
    setProjectSelection((current) => ({
      ...current,
      branchRefKey: branchRef ? refIdentityKey(branchRef) : null,
    }));
  }, []);

  const clearBranchSelection = useCallback(() => {
    selectBranchRef(null);
    setReuseSelectedBranch(false);
  }, [selectBranchRef]);

  const applySuggestedName = useCallback(
    (suggestion: string): boolean => {
      const shouldApply = name.text.trim().length === 0 || name.text === name.automatic;
      if (shouldApply) setName({ text: suggestion, automatic: suggestion });
      return shouldApply;
    },
    [name],
  );

  const handleModeChange = useCallback(
    (nextMode: WorktreeSourceMode) => {
      setMode(nextMode);
      clearBranchSelection();
      if (nextMode === "github" || nextMode === "smart") {
        const item = parseGitHubWorkItem(sourceText);
        if (item) applySuggestedName(githubWorkItemBranchName(item));
      }
    },
    [applySuggestedName, clearBranchSelection, sourceText],
  );

  const handleSourceTextChange = useCallback(
    (value: string) => {
      setSourceText(value);
      clearBranchSelection();
      if (mode === "github" || mode === "smart") {
        const item = parseGitHubWorkItem(value);
        if (item) applySuggestedName(githubWorkItemBranchName(item));
      }
    },
    [applySuggestedName, clearBranchSelection, mode],
  );

  const handleProjectChange = useCallback(
    (nextProjectRef: ScopedProjectRef) => {
      if (sameProjectRef(projectRef, nextProjectRef)) return;
      selectProjectTarget(nextProjectRef);
      setSourceText("");
      setReuseSelectedBranch(false);
      setName(forgetAutomaticName);
    },
    [projectRef, selectProjectTarget],
  );

  useEffect(() => {
    const wasOpen = previousOpenRef.current;
    previousOpenRef.current = open;
    if (!open) return;
    // Every opening starts a new creation (#346): the dialog stays mounted while closed, so the
    // last opening's input, including what Create more kept for its batch, is cleared here.
    const nextSeededRef =
      initialBranchRef ??
      (initialBranch?.trim() ? ({ name: initialBranch.trim() } satisfies RefLike) : null);
    if (!wasOpen) {
      const seededBranch = nextSeededRef?.name.trim() || null;
      const seededSuggestion = nextSeededRef ? suggestWorktreeNameFromRef(nextSeededRef) : null;
      setSeededBranchRef(nextSeededRef);
      setMode(seededBranch ? "branch" : "smart");
      setName(
        seededSuggestion
          ? { text: seededSuggestion, automatic: seededSuggestion }
          : EMPTY_WORKTREE_NAME,
      );
      setSourceText(seededBranch ?? "");
      setReuseSelectedBranch(false);
      setBaseBranchOverride("");
      setShowAdvanced(false);
      setCreateMore(false);
      setPickedAgentValue(null);
      setFormError(null);
    }
    const firstProject = projects[0];
    const firstProjectRef = firstProject
      ? scopeProjectRef(firstProject.environmentId, firstProject.id)
      : null;
    setProjectSelection((current) => {
      if (!wasOpen) {
        return {
          projectRef: defaultProjectRef ?? firstProjectRef,
          branchRefKey: nextSeededRef ? refIdentityKey(nextSeededRef) : null,
        };
      }
      const nextProjectRef = defaultProjectRef ?? current.projectRef ?? firstProjectRef;
      if (current.projectRef !== null) return current;
      return sameProjectRef(current.projectRef, nextProjectRef)
        ? current
        : { projectRef: nextProjectRef, branchRefKey: null };
    });
    const frame = window.requestAnimationFrame(() => {
      nameInputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, defaultProjectRef, initialBranch, initialBranchRef, projects]);

  const project = useMemo(
    () =>
      projects.find(
        (candidate) =>
          candidate.id === projectRef?.projectId &&
          candidate.environmentId === projectRef.environmentId,
      ) ?? null,
    [projects, projectRef],
  );
  const environmentId: EnvironmentId | null = project?.environmentId ?? null;
  const cwd = project?.workspaceRoot ?? null;

  const branchesEnabled =
    (mode === "branch" || mode === "smart") && cwd !== null && environmentId !== null;
  const refsQuery = useEnvironmentQuery(
    branchesEnabled && environmentId !== null && cwd !== null
      ? vcsEnvironment.listRefs({
          environmentId,
          // ponytail: one maximum-size page keeps this UI query bounded; move
          // collision suffixing server-side if repositories exceed that ceiling.
          // Keep the atom stable while the user types. Re-keying it for every
          // character clears the cached refs before the exact-match effect can
          // select the branch and does not automatically refresh the new atom.
          input: { cwd, query: undefined, limit: 200 },
        })
      : null,
  );
  const refsEnabled = open && branchesEnabled;
  const revalidateRefs = refsQuery.revalidate;
  useEffect(() => {
    const wasEnabled = refsEnabledRef.current;
    refsEnabledRef.current = refsEnabled;
    if (refsEnabled && !wasEnabled) revalidateRefs();
  }, [refsEnabled, revalidateRefs]);
  // TODO(orca-port): confirm VcsListRefsResult field name is `refs`.
  const serverRefs: ReadonlyArray<RefLike> = refsQuery.data?.refs ?? [];
  const refs = useMemo<ReadonlyArray<RefLike>>(() => {
    if (seededBranchRef === null) return serverRefs;
    const seededKey = refIdentityKey(seededBranchRef);
    let matched = false;
    const merged = serverRefs.map((candidate) => {
      if (refIdentityKey(candidate) !== seededKey) return candidate;
      matched = true;
      return seededBranchRef.fullName !== undefined && candidate.fullName === undefined
        ? {
            ...candidate,
            fullName: seededBranchRef.fullName,
            ...(candidate.remoteName === undefined && seededBranchRef.remoteName !== undefined
              ? { remoteName: seededBranchRef.remoteName }
              : {}),
          }
        : candidate;
    });
    return matched ? merged : [seededBranchRef, ...serverRefs];
  }, [seededBranchRef, serverRefs]);
  const handleBranchSelect = useCallback(
    (ref: RefLike) => {
      selectBranchRef(ref);
      const automaticNameApplied = applySuggestedName(suggestWorktreeNameFromRef(ref, refs));
      setReuseSelectedBranch(canReuseBranch(ref) && automaticNameApplied);
    },
    [applySuggestedName, refs, selectBranchRef],
  );

  // A picked row fills the field with its name, so the exact-match path hides the list and the
  // field shows the choice, as a combo box does; editing the field clears it again.
  const handleBranchRowPick = useCallback(
    (ref: RefLike) => {
      setSourceText(ref.name);
      handleBranchSelect(ref);
      // The picked row goes away with the list, so focus stays on the field.
      sourceInputRef.current?.focus();
    },
    [handleBranchSelect],
  );
  const selectedBranchRef = useMemo(
    () => refs.find((ref) => refIdentityKey(ref) === branchRefKey) ?? null,
    [branchRefKey, refs],
  );
  const exactBranchRef = useMemo(() => {
    const trimmed = sourceText.trim();
    if (trimmed.length === 0) return null;
    if (selectedBranchRef !== null && selectedBranchRef.name === trimmed) {
      return selectedBranchRef;
    }
    if (seededBranchRef !== null && seededBranchRef.name === trimmed) {
      return seededBranchRef;
    }
    return findExactRefMatch(refs, trimmed);
  }, [refs, seededBranchRef, selectedBranchRef, sourceText]);
  const selectedBranchRefName = selectedBranchRef?.name ?? null;
  const canReuseSelectedBranch = canReuseBranch(selectedBranchRef);
  if (
    (mode === "branch" || mode === "smart") &&
    exactBranchRef !== null &&
    branchRefKey !== refIdentityKey(exactBranchRef)
  ) {
    handleBranchSelect(exactBranchRef);
  }
  if (
    open &&
    selectedBranchRef !== null &&
    selectedBranchRef.isRemote === true &&
    name.text === name.automatic
  ) {
    const collisionSafeSuggestion = suggestWorktreeNameFromRef(selectedBranchRef, refs);
    if (collisionSafeSuggestion !== name.automatic) {
      setName({ text: collisionSafeSuggestion, automatic: collisionSafeSuggestion });
    }
  }
  const handleReuseSelectedBranchChange = useCallback(
    (nextReuse: boolean) => {
      if (!selectedBranchRef || !canReuseSelectedBranch) return;
      if (name.text === name.automatic) {
        const suggestion = nextReuse
          ? selectedBranchRef.name
          : suggestNextAvailableBranchName(selectedBranchRef.name, refs);
        setName({ text: suggestion, automatic: suggestion });
      }
      setReuseSelectedBranch(nextReuse);
    },
    [canReuseSelectedBranch, name, refs, selectedBranchRef],
  );

  const githubItem: GitHubWorkItemRef | null =
    mode === "github" || mode === "smart" ? parseGitHubWorkItem(sourceText) : null;

  const smartRows: SmartRow[] = useMemo(
    () =>
      mode === "smart" && exactBranchRef === null
        ? buildSmartRows({ query: sourceText, refs })
        : [],
    [exactBranchRef, mode, sourceText, refs],
  );
  const branchRows = useMemo(
    () => (mode === "branch" && exactBranchRef === null ? filterRefsByQuery(refs, sourceText) : []),
    [exactBranchRef, mode, sourceText, refs],
  );
  const smartDetectedMode = useMemo(
    () => (mode === "smart" ? detectSmartMode(sourceText, refs) : mode),
    [mode, sourceText, refs],
  );

  // The map omits an environment whose config has not arrived, such as one still connecting.
  const serverConfig = environmentId ? serverConfigs.get(environmentId) : undefined;
  // The project's own server decides which agents exist; Settings decides which one is default.
  const agentActions = useMemo(
    () =>
      serverConfig
        ? buildProviderAgentActions(serverConfig.providers, serverConfig.settings)
        : null,
    [serverConfig],
  );
  const selectableAgentActions = useMemo(
    () => agentActions?.filter(isProviderAgentActionSelectable) ?? [],
    [agentActions],
  );
  // A server keeps its last config after its session drops, so its connection decides first.
  const environment = useEnvironment(environmentId);
  const connectionPhase = environment?.connection.phase;
  const agentServerConnection: AgentServerConnection =
    connectionPhase === "connected"
      ? "connected"
      : connectionPhase === "connecting"
        ? "connecting"
        : "disconnected";
  const environmentLabel = environment?.label ?? serverConfig?.environment.label ?? null;
  const defaultAgentChoice = useMemo(
    () =>
      resolveDefaultAgentChoice({
        actions: agentActions,
        selection: defaultAgent,
        environmentLabel,
        connection: agentServerConnection,
        isPrimaryServer: environmentId !== null && environmentId === primaryEnvironmentId,
      }),
    [
      agentActions,
      agentServerConnection,
      defaultAgent,
      environmentId,
      environmentLabel,
      primaryEnvironmentId,
    ],
  );
  const defaultAgentAction = defaultAgentChoice.action;
  const pickedAgentAction =
    pickedAgentValue === null
      ? null
      : (selectableAgentActions.find((action) => action.value === pickedAgentValue) ?? null);
  // A connected server that no longer offers the pick drops it, so it never comes back unseen.
  // While the server is away or its agents are unknown, the pick waits for them.
  const pickIsGone =
    pickedAgentValue !== null &&
    pickedAgentAction === null &&
    agentServerConnection === "connected" &&
    agentActions !== null;
  if (pickIsGone) setPickedAgentValue(null);
  const selectedAgentAction =
    defaultAgentAction === null ? null : (pickedAgentAction ?? defaultAgentAction);
  // A waiting note always shows; a fallback note only describes an agent the user did not pick.
  const followsDefault = pickedAgentValue === null || pickIsGone;
  const agentNotice =
    project === null
      ? null
      : defaultAgentChoice.status !== "ready" || followsDefault
        ? defaultAgentChoice.notice
        : null;

  const resolution = useMemo(
    () =>
      resolveWorktreeCreateInput({
        mode,
        nameText,
        sourceText,
        selectedBranchRefName,
        selectedBranchRef,
        reuseSelectedBranch,
        githubItem,
        advancedBaseBranchOverride: baseBranchOverride || null,
        defaultBaseBranch: null,
      }),
    [
      mode,
      nameText,
      sourceText,
      selectedBranchRefName,
      selectedBranchRef,
      reuseSelectedBranch,
      githubItem,
      baseBranchOverride,
    ],
  );

  const createManagedWorktree = useAtomCommand(worktreeEnvironment.createManaged, {
    reportFailure: false,
  });
  const [isSubmitting, setIsSubmitting] = useState(false);

  const createDisabled = getCreateWorktreeDisabled({
    hasProject: project !== null,
    hasAgent: selectedAgentAction !== null,
    resolution,
    isSubmitting,
  });

  const resetForNextCreate = useCallback(() => {
    setName(EMPTY_WORKTREE_NAME);
    setSourceText("");
    clearBranchSelection();
    setFormError(null);
    window.requestAnimationFrame(() => nameInputRef.current?.focus());
  }, [clearBranchSelection]);

  const handleSubmit = useCallback(async () => {
    if (!project || !environmentId || !cwd || !resolution) {
      setFormError("Choose a project and enter a worktree name.");
      return;
    }
    // The agent notice under the picker says why Create is waiting.
    const selectedAction = selectedAgentAction;
    if (!serverConfig || !selectedAction) return;
    setFormError(null);
    setIsSubmitting(true);
    const submit = async () => {
      const threadId = newThreadId();
      // Model defaults belong to the server that runs the thread.
      const resolvedDefault = resolveProviderSessionSelectionForInstance({
        instanceId: selectedAction.entry.instanceId,
        providers: serverConfig.providers,
        settings: serverConfig.settings,
        projectSelection: project.defaultModelSelection,
      });
      if (resolvedDefault.fallback) {
        console.warn("Provider session default fallback", resolvedDefault.fallback);
      }

      const worktreeResult = await createManagedWorktree({
        environmentId,
        input: {
          commandId: newCommandId(),
          threadId,
          projectId: project.id,
          title: resolution.title,
          refName: resolution.refName,
          newRefName: resolution.newRefName,
          baseRefName: resolution.baseRefName,
          threadDefaults: {
            modelSelection: resolvedDefault.modelSelection,
            runtimeMode: DEFAULT_RUNTIME_MODE,
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          },
        },
      });
      if (worktreeResult._tag === "Failure") {
        if (!isAtomCommandInterrupted(worktreeResult)) {
          const error = squashAtomCommandFailure(worktreeResult);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Failed to create worktree",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
        return;
      }

      if (selectedAction.kind === "terminal" && selectedAction.terminalAction.command !== null) {
        useCenterPanelStore
          .getState()
          .replaceMainWithTerminal(scopeThreadRef(environmentId, threadId), [], {
            label: selectedAction.terminalAction.label,
            command: selectedAction.terminalAction.command,
          });
      }

      if (createMore) {
        resetForNextCreate();
        return;
      }

      onOpenChange(false);
      // Verified against routeTree.gen.ts: "/$environmentId/$threadId" is the
      // FileRoutesByTo id for routes/_chat.$environmentId.$threadId.tsx.
      void navigate({ to: "/$environmentId/$threadId", params: { environmentId, threadId } });
    };
    await submit().finally(() => setIsSubmitting(false));
  }, [
    project,
    environmentId,
    cwd,
    resolution,
    createManagedWorktree,
    selectedAgentAction,
    serverConfig,
    createMore,
    resetForNextCreate,
    onOpenChange,
    navigate,
  ]);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
        event.preventDefault();
        if (!createDisabled) void handleSubmit();
      }
    },
    [createDisabled, handleSubmit],
  );

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!isSubmitting) onOpenChange(nextOpen);
      }}
    >
      <DialogPopup className="max-w-xl" onKeyDown={handleKeyDown}>
        <DialogHeader>
          <DialogTitle>Create worktree</DialogTitle>
          <DialogDescription>
            Create a named worktree and thread, optionally from a branch or GitHub issue/PR.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="space-y-4">
          <label className="grid gap-1.5">
            <span className="text-foreground text-xs font-medium">Project</span>
            <Select
              modal={false}
              value={projectRef ? scopedProjectKey(projectRef) : undefined}
              onValueChange={(value) => {
                if (value === null) return;
                const nextProjectRef = parseScopedProjectKey(value);
                if (nextProjectRef) handleProjectChange(nextProjectRef);
              }}
              items={projects.map((p) => ({
                value: scopedProjectKey(scopeProjectRef(p.environmentId, p.id)),
                label: p.title,
              }))}
            >
              <SelectTrigger aria-label="Project">
                <SelectValue placeholder="Select a project" />
              </SelectTrigger>
              <SelectPopup>
                <SelectGroup>
                  {projects.map((p) => (
                    <SelectItem
                      key={scopedProjectKey(scopeProjectRef(p.environmentId, p.id))}
                      value={scopedProjectKey(scopeProjectRef(p.environmentId, p.id))}
                    >
                      {p.title}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectPopup>
            </Select>
          </label>

          <label className="grid gap-1.5">
            <span className="text-foreground text-xs font-medium">Name</span>
            <Input
              ref={nameInputRef}
              placeholder="Worktree name"
              value={nameText}
              onChange={(event) => setName({ text: event.target.value, automatic: null })}
            />
          </label>

          <div className="grid gap-1.5">
            <span className="text-foreground text-xs font-medium">
              Create From <span className="text-muted-foreground font-normal">[Optional]</span>
            </span>
            {/* TODO(orca-port): swap for ui/toggle-group's segmented control
                once its single-select value API (string vs string[]) is
                confirmed; plain buttons are a safe first pass. */}
            <div className="flex gap-1">
              {TAB_OPTIONS.map((tab) => (
                <Button
                  key={tab.value}
                  type="button"
                  size="sm"
                  variant={mode === tab.value ? "default" : "outline"}
                  aria-pressed={mode === tab.value}
                  onClick={() => handleModeChange(tab.value)}
                >
                  {tab.label}
                </Button>
              ))}
            </div>

            <Input
              ref={sourceInputRef}
              aria-label="Create From"
              placeholder={
                mode === "github"
                  ? "#1234 or a GitHub issue/PR URL"
                  : mode === "branch"
                    ? "Search branches"
                    : "Type #1234 or search branches"
              }
              value={sourceText}
              onChange={(event) => handleSourceTextChange(event.target.value)}
            />

            {mode === "smart" && smartRows.length > 0 ? (
              <div className="border-border/70 rounded-lg border">
                {smartRows.map((row, index) => (
                  <button
                    key={
                      row.kind === "github"
                        ? `github-${row.item.number}`
                        : `branch-${index}-${row.refName}`
                    }
                    type="button"
                    className={cn(
                      "hover:bg-accent flex w-full items-center justify-between px-3 py-1.5 text-left text-sm",
                      row.kind === "branch" &&
                        row.refName === selectedBranchRefName &&
                        "bg-selected text-selected-foreground",
                    )}
                    onClick={() => {
                      if (row.kind === "branch") {
                        const ref = refs.find((candidate) => candidate.name === row.refName);
                        if (ref) handleBranchRowPick(ref);
                      }
                    }}
                  >
                    <span>
                      {row.kind === "github" ? `GitHub #${row.item.number}` : row.refName}
                    </span>
                    <span className="text-muted-foreground text-xs capitalize">{row.kind}</span>
                  </button>
                ))}
              </div>
            ) : null}

            {refsQuery.error ? (
              <p role="alert" className="text-destructive text-xs">
                <span className="block">Branches could not be loaded: {refsQuery.error}</span>
                <span className="block">
                  Retry after fixing Git, or clear this field and enter a Name above to create a new
                  branch.
                </span>
              </p>
            ) : null}

            {mode === "branch" && branchRows.length > 0 ? (
              <div className="border-border/70 max-h-48 overflow-y-auto rounded-lg border">
                {branchRows.map((ref) => (
                  <button
                    key={refIdentityKey(ref)}
                    type="button"
                    className={cn(
                      "hover:bg-accent flex w-full items-center px-3 py-1.5 text-left text-sm",
                      refIdentityKey(ref) === branchRefKey &&
                        "bg-selected text-selected-foreground",
                    )}
                    onClick={() => handleBranchRowPick(ref)}
                  >
                    {ref.name}
                  </button>
                ))}
              </div>
            ) : null}

            {selectedBranchRef ? (
              <div className="space-y-1 pt-1">
                <label className="flex w-fit items-center gap-2 text-xs text-foreground">
                  <input
                    type="checkbox"
                    checked={reuseSelectedBranch && canReuseSelectedBranch}
                    disabled={!canReuseSelectedBranch}
                    onChange={(event) => handleReuseSelectedBranchChange(event.target.checked)}
                    className="accent-primary size-4 disabled:opacity-50"
                  />
                  Reuse branch
                </label>
                <p className="text-muted-foreground pl-6 text-xs" role="status">
                  {reuseBranchHint(
                    selectedBranchRef,
                    resolution?.kind === "new-branch" ? resolution.newRefName : null,
                  )}
                </p>
              </div>
            ) : null}

            {mode === "smart" ? (
              <p className="text-muted-foreground text-xs">
                Interpreting as: <span className="font-medium capitalize">{smartDetectedMode}</span>
              </p>
            ) : null}
          </div>

          <div className="grid gap-1.5">
            <label className="grid gap-1.5">
              <span className="text-foreground text-xs font-medium">Agent</span>
              <Select
                modal={false}
                value={selectedAgentAction?.value ?? undefined}
                onValueChange={(value) => setPickedAgentValue(value as string)}
                items={selectableAgentActions.map((action) => ({
                  value: action.value,
                  label: action.label,
                }))}
              >
                <SelectTrigger
                  aria-label="Agent"
                  aria-describedby={agentNotice ? agentNoticeId : undefined}
                >
                  <SelectValue placeholder="Select an agent" />
                </SelectTrigger>
                <SelectPopup>
                  <SelectGroup>
                    <SelectGroupLabel>Agent</SelectGroupLabel>
                    {selectableAgentActions.map((action) => (
                      <SelectItem key={action.value} value={action.value}>
                        <ProviderInstanceIcon
                          driverKind={action.entry.driverKind}
                          displayName={action.entry.displayName}
                          accentColor={action.entry.accentColor}
                          iconClassName="size-4"
                        />
                        {action.label}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectPopup>
              </Select>
            </label>
            {/* Outside the label, so a click on the note does not open the picker. */}
            {agentNotice ? (
              <p id={agentNoticeId} className="text-muted-foreground text-xs" role="status">
                {agentNotice}
              </p>
            ) : null}
          </div>

          <Collapsible open={showAdvanced} onOpenChange={setShowAdvanced}>
            <CollapsibleTrigger className="text-muted-foreground hover:text-foreground text-sm font-medium">
              {showAdvanced ? "Hide advanced" : "Advanced"}
            </CollapsibleTrigger>
            <CollapsiblePanel>
              <label className="grid gap-1.5 pt-2">
                <span className="text-foreground text-xs font-medium">Base branch override</span>
                <Input
                  placeholder="Defaults to the current branch"
                  value={baseBranchOverride}
                  onChange={(event) => setBaseBranchOverride(event.target.value)}
                />
              </label>
            </CollapsiblePanel>
          </Collapsible>

          {formError ? <p className="text-destructive text-xs">{formError}</p> : null}
        </DialogPanel>
        <DialogFooter className="items-center justify-between">
          <label className="flex items-center gap-2 text-sm">
            <Switch checked={createMore} onCheckedChange={setCreateMore} />
            Create more
          </label>
          <Button type="button" disabled={createDisabled} onClick={() => void handleSubmit()}>
            {isSubmitting ? "Creating..." : "Create worktree"}
            <Kbd>Ctrl+Enter</Kbd>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
