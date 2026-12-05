import type { ResolvedKeybindingsConfig, ScopedThreadRef } from "@bibcode/contracts";
import { resolveTerminalSessionLabel } from "@bibcode/shared/terminalLabels";
import { useMemo } from "react";

import type { TerminalContextSelection } from "~/lib/terminalContext";
import type { CenterSurface } from "~/centerPanelStore";
import { useKnownTerminalSessions } from "~/state/terminalSessions";

import { isAiTerminal } from "./sendToAgent/terminalSource.logic";
import ThreadTerminalPanel from "./ThreadTerminalPanel";

interface CenterTerminalPanelProps {
  /** The HOST thread ref — center terminals reuse the host thread's attach layer. */
  threadRef: ScopedThreadRef;
  surface: Extract<CenterSurface, { kind: "terminal" }>;
  launchContext: {
    readonly cwd: string;
    readonly worktreePath: string | null;
    readonly runtimeEnv: Record<string, string>;
  } | null;
  keybindings: ResolvedKeybindingsConfig;
  focusRequestId: number;
  focusEligible: boolean;
  onAddTerminalContext: (selection: TerminalContextSelection) => void;
  /** Invoked when the terminal is closed from within its own chrome, or its process exits. */
  onClose: () => void;
  workspaceUnavailable?: string | null;
  /** False when no chat owns the terminal: no Add to chat, and links open without one. */
  chatThread?: boolean;
  /** False when the terminal has no project workspace (e.g. standalone ServerTerminalPanel). */
  hasWorkspace?: boolean;
  /** The session exists already: attach to it and never start one. */
  attachOnly?: boolean;
}

const noop = () => undefined;

/**
 * Thin center-area host for a single terminal, tied to the host thread.
 *
 * The xterm view + attach layer are owned by `ThreadTerminalPanel`. This resolves
 * cwd/worktree/runtimeEnv from the host thread's project — the same derivation
 * as ChatView's PersistentThreadTerminalPanel, which is kept private to that
 * file to avoid a ChatView↔CenterTerminalPanel import cycle. This component
 * owns one center terminal surface. Center workspace grouping is external;
 * terminal-process split controls remain intentionally omitted.
 */
export function CenterTerminalPanel({
  threadRef,
  surface,
  launchContext,
  keybindings,
  focusRequestId,
  focusEligible,
  onAddTerminalContext,
  onClose,
  workspaceUnavailable = null,
  chatThread = true,
  hasWorkspace = chatThread,
  attachOnly = false,
}: CenterTerminalPanelProps) {
  const { terminalId, command, label } = surface;
  const knownTerminalSessions = useKnownTerminalSessions({
    environmentId: threadRef.environmentId,
    threadId: threadRef.threadId,
  });
  const activeSummary =
    knownTerminalSessions.find((session) => session.target.terminalId === terminalId)?.state
      .summary ?? null;
  const terminalCommandsById = useMemo(
    () => (command ? new Map([[terminalId, command]]) : undefined),
    [command, terminalId],
  );
  const terminalDriverKindsById = useMemo(() => {
    const driverKind =
      command?.activity?.driverKind ?? activeSummary?.command?.activity?.driverKind;
    return driverKind ? new Map([[terminalId, driverKind]]) : undefined;
  }, [activeSummary, command, terminalId]);
  const pendingDriverKindTerminalIds = useMemo(
    () => (command === undefined && activeSummary === null ? new Set([terminalId]) : undefined),
    [activeSummary, command, terminalId],
  );
  const aiTerminalIds = useMemo(
    () => (isAiTerminal(activeSummary) ? new Set([terminalId]) : undefined),
    [activeSummary, terminalId],
  );
  const terminalLabelsById = useMemo(
    () => new Map([[terminalId, label ?? resolveTerminalSessionLabel(terminalId, activeSummary)]]),
    [activeSummary, label, terminalId],
  );

  if (launchContext === null) return null;

  return (
    <ThreadTerminalPanel
      owner="center-panel"
      threadRef={threadRef}
      threadId={threadRef.threadId}
      cwd={launchContext.cwd}
      worktreePath={launchContext.worktreePath}
      runtimeEnv={launchContext.runtimeEnv}
      terminalIds={[terminalId]}
      activeTerminalId={terminalId}
      terminalGroups={[{ id: `terminal:${terminalId}`, terminalIds: [terminalId] }]}
      activeTerminalGroupId={`terminal:${terminalId}`}
      focusRequestId={focusRequestId}
      focusEligible={focusEligible}
      onActiveTerminalChange={noop}
      onCloseTerminal={onClose}
      onAddTerminalContext={onAddTerminalContext}
      chatThread={chatThread}
      hasWorkspace={hasWorkspace}
      attachOnly={attachOnly}
      terminalLabelsById={terminalLabelsById}
      {...(terminalCommandsById ? { terminalCommandsById } : {})}
      {...(terminalDriverKindsById ? { terminalDriverKindsById } : {})}
      {...(pendingDriverKindTerminalIds ? { pendingDriverKindTerminalIds } : {})}
      keybindings={keybindings}
      workspaceUnavailable={workspaceUnavailable}
      {...(aiTerminalIds ? { aiTerminalIds } : {})}
    />
  );
}
