use serde_json::{Value, json};

use super::model::{
    SCOPE_ACCESS_READ, SCOPE_ACCESS_WRITE, SCOPE_DIAGNOSTICS_READ, SCOPE_ORCHESTRATION_OPERATE,
    SCOPE_ORCHESTRATION_READ, SCOPE_RELAY_WRITE, SCOPE_REVIEW_WRITE, SCOPE_TERMINAL_OPERATE,
};

pub(crate) const ACTIVITY_READ_SCOPE: &str = SCOPE_ORCHESTRATION_READ;

#[must_use]
pub(crate) fn required_scope(method: &str) -> Option<&'static str> {
    if matches!(
        method,
        "activity.getSnapshot"
            | "activity.listDetail"
            | "activity.listRoster"
            | "subscribeActivity"
    ) {
        return Some(ACTIVITY_READ_SCOPE);
    }
    match method {
        "assets.createUrl"
        | "device.createMediaTicket"
        | "device.refreshCatalog"
        | "device.subscribeCatalog"
        | "device.subscribeFrames"
        | "filesystem.browse"
        | "gitManager.getCommits"
        | "gitManager.searchCommits"
        | "gitManager.compareBranch"
        | "gitManager.getDiff"
        | "gitManager.getProjectOverview"
        | "gitManager.getReflog"
        | "gitManager.getRefs"
        | "gitManager.getRemoteTags"
        | "gitManager.getStashes"
        | "gitManager.listPullRequests"
        | "gitManager.previewMerge"
        | "pullRequests.getContext"
        | "pullRequests.getVocabulary"
        | "pullRequests.getCreateDefaults"
        | "pullRequests.list"
        | "pullRequests.get"
        | "pullRequests.getTimeline"
        | "pullRequests.getCommits"
        | "pullRequests.getChecks"
        | "pullRequests.getFiles"
        | "pullRequests.readSnapshot"
        | "pullRequests.subscribe"
        | "pipelines.list"
        | "pipelines.get"
        | "pipelines.getJob"
        | "pipelines.getJobLog"
        | "pipelines.readSnapshot"
        | "pipelines.subscribe"
        | "orchestration.getArchivedShellSnapshot"
        | "orchestration.getFullThreadDiff"
        | "orchestration.getThreadHistoryPage"
        | "orchestration.getThreadShells"
        | "orchestration.getTurnDiff"
        | "orchestration.listOlderThreads"
        | "orchestration.replayEvents"
        | "orchestration.subscribeShell"
        | "orchestration.subscribeThread"
        | "preview.list"
        | "projects.createDownloadUrl"
        | "projects.getFileVersion"
        | "projects.listEntries"
        | "projects.readFile"
        | "projects.searchEntries"
        | "server.discoverSourceControl"
        | "server.getConfig"
        | "server.getProcessDiagnostics"
        | "server.getProcessResourceHistory"
        | "server.subscribeHostMetrics"
        | "server.getHostMetrics"
        | "server.getProfilerStatus"
        | "server.getProviderCapabilities"
        | "server.getProviderUsage"
        | "server.getSettings"
        | "server.getTraceDiagnostics"
        | "updater.activeWork"
        | "updater.status"
        | "sourceControl.lookupRepository"
        | "subscribeDiscoveredLocalServers"
        | "subscribeGitManagerSignal"
        | "subscribePreviewEvents"
        | "subscribeProjectEntries"
        | "subscribeServerConfig"
        | "subscribeServerLifecycle"
        // An outside agent's UI suggestions (#139, slice X4).
        | "subscribeUiIntents"
        | "subscribeVcsStatus"
        | "subscribeVcsStatusSummary"
        | "subscribeWorktreeCatalog"
        | "vcs.listCommits"
        | "vcs.listRefs"
        | "vcs.refreshStatus"
        | "vcs.refreshWorktreeCatalog"
        | "worktree.getRemovalPlan" => Some(SCOPE_ORCHESTRATION_READ),
        // Scan and History read CLI transcripts (first prompts included) from the server host's
        // home directory, outside BiBCode's data, so read-only credentials must not see them.
        "agentSessions.import"
        | "agentSessions.listForThread"
        | "agentSessions.openInPanel"
        | "agentSessions.scan"
        | "git.preparePullRequestThread"
        | "git.resolvePullRequest"
        | "git.runStackedAction"
        | "git.signIn"
        | "gitManager.commit"
        | "gitManager.discard"
        | "gitManager.discardPartial"
        | "gitManager.runOperation"
        | "gitManager.stagePartial"
        | "gitManager.undoCommit"
        | "gitManager.unstagePartial"
        | "pullRequests.runAction"
        | "pullRequests.checkout"
        | "pipelines.runAction"
        | "activity.cancelSubtree"
        | "activity.retrySubtreeCancellation"
        | "device.close"
        | "device.input"
        | "device.open"
        | "device.rotate"
        | "uploads.begin"
        | "uploads.append"
        | "uploads.get"
        | "uploads.cancel"
        | "orchestration.dispatchCommand"
        | "orchestration.generateThreadTitle"
        // The revert preview runs `git add` into a temporary index, which runs the repository's
        // clean filters, so it needs the scope a revert itself needs (#279).
        | "orchestration.previewCheckpointRevert"
        | "preview.claimOpenRequest"
        | "preview.close"
        | "preview.gatewayOpen"
        | "preview.tunnelClose"
        | "preview.tunnelOpen"
        | "preview.tunnelWrite"
        | "preview.navigate"
        | "preview.open"
        | "preview.refresh"
        | "preview.reportStatus"
        | "preview.resize"
        | "previewAutomation.connect"
        | "previewAutomation.focusHost"
        | "previewAutomation.respond"
        | "projects.createEntry"
        | "projects.createUploadUrl"
        | "projects.deleteEntry"
        | "projects.duplicateEntry"
        | "projects.renameEntry"
        | "projects.writeFile"
        | "projects.writeFileIfUnchanged"
        | "server.consumeCodexRateLimitReset"
        | "server.refreshProviders"
        | "server.refreshProviderUsage"
        | "server.removeKeybinding"
        | "server.reportProfilerClientBatch"
        | "server.signalProcess"
        | "server.updateProvider"
        | "server.updateTool"
        | "server.updateSettings"
        | "server.upsertKeybinding"
        | "updater.check"
        | "updater.install"
        | "shell.openInEditor"
        // Starts a program on the server's computer, as opening an editor does.
        | "review.openDiffTool"
        | "sourceControl.cloneRepository"
        | "sourceControl.publishRepository"
        | "vcs.cancelClone"
        | "vcs.clone"
        | "vcs.createRef"
        | "vcs.discardFiles"
        | "vcs.generateCommitMessage"
        | "vcs.generatePullRequestContent"
        | "vcs.init"
        | "vcs.pull"
        | "vcs.stageFiles"
        | "vcs.switchRef"
        | "vcs.unstageFiles"
        // Only an outside agent's session may publish; the handler checks it (slice X4).
        | "ui.publishIntent" => Some(SCOPE_ORCHESTRATION_OPERATE),
        "worktree.adopt"
        | "worktree.createManaged"
        | "worktree.createPanel"
        | "worktree.remove"
        | "worktree.removeFromBibCode"
        | "worktree.removeUnadopted"
        | "worktree.retarget"
        | "worktree.updateDiscoveryPolicy" => Some(SCOPE_ORCHESTRATION_OPERATE),
        "terminal.attach"
        | "terminal.beginInput"
        | "terminal.cancelInput"
        | "terminal.clear"
        | "terminal.close"
        | "terminal.open"
        | "terminal.resize"
        | "terminal.restart"
        | "terminal.stageImagePaste"
        | "terminal.write"
        | "terminal.writeInput"
        | "subscribeTerminalEvents"
        | "subscribeTerminalMetadata" => Some(SCOPE_TERMINAL_OPERATE),
        "review.getDiffPreview" | "review.listDiffTools" | "review.readFileVersion" => {
            Some(SCOPE_REVIEW_WRITE)
        }
        // The redacted bundle only; `orchestration:read` satisfies it too (`scope_satisfies`).
        // Crash dumps additionally need `orchestration:operate`, checked by the handler.
        "server.downloadDiagnosticLogs" => Some(SCOPE_DIAGNOSTICS_READ),
        "cloud.getRelayClientStatus" | "cloud.installRelayClient" => Some(SCOPE_RELAY_WRITE),
        "subscribeAuthAccess" | "subscribeMcpActivity" => Some(SCOPE_ACCESS_READ),
        // Outbound webhooks (#139 slice X8): settings an outside agent's `mcp-client` session,
        // which never holds `access:*`, cannot read or change.
        "webhooks.list" | "webhooks.listDeliveries" => Some(SCOPE_ACCESS_READ),
        // A person's requests to agents. An outside agent holds these scopes too; every
        // handler's `require_person` refuses it.
        // Terminal output is as private as the terminal, so reading it needs operate.
        "sendRequests.send"
        | "sendRequests.cancel"
        | "sendRequests.dismiss"
        | "sendRequests.getTerminalOutput" => {
            Some(SCOPE_ORCHESTRATION_OPERATE)
        }
        "diagnostics.reportStorageTimeout"
        | "sendRequests.getAnswer"
        | "sendRequests.getHandoffText"
        | "sendRequests.subscribe" => Some(SCOPE_ORCHESTRATION_READ),
        // Connect an agent (#139): a person's own tool configuration, which an outside
        // agent's credential can neither read nor change.
        "mcpClients.getRegistrations" => Some(SCOPE_ACCESS_READ),
        "mcpClients.register" | "mcpClients.unregister" => Some(SCOPE_ACCESS_WRITE),
        "webhooks.upsert"
        | "webhooks.delete"
        | "webhooks.rotateSecret"
        | "webhooks.sendTest"
        | "webhooks.redeliver" => Some(SCOPE_ACCESS_WRITE),
        // Two-tier policy: a pending-pairing session confirms its OWN
        // delivery through the session capability gate (which bypasses this
        // scope, since standard device grants do not carry access scopes);
        // any other caller needs access:write. Locked from both directions by
        // confirm_pairing_policy_is_pending_capability_or_access_write and
        // the e2ee scope-bypass suite.
        "auth.confirmPairing" | "auth.confirmSessionRenewal" | "auth.renewSession" => {
            Some(SCOPE_ACCESS_WRITE)
        }
        // The desktop app relaying `bibcode diagnostics download` (#201). The scope is only
        // the floor: each handler also requires the desktop app's own session.
        "server.subscribeDiagnosticLogsRelay"
        | "server.claimDiagnosticLogsRelay"
        | "server.sendDiagnosticLogsRelayItem" => Some(SCOPE_ACCESS_WRITE),
        _ => None,
    }
}

#[must_use]
pub(crate) fn authorization_error(required_scope: &str) -> Value {
    json!({
        "_tag": "EnvironmentAuthorizationError",
        "message": format!(
            "The authenticated token is missing required scope: {required_scope}."
        ),
        "requiredScope": required_scope,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rpc::ACTIVE_RPC_METHODS;

    #[test]
    fn every_active_rpc_method_has_exactly_one_declared_scope() {
        let missing = ACTIVE_RPC_METHODS
            .iter()
            .filter(|method| required_scope(method.name).is_none())
            .map(|method| method.name)
            .collect::<Vec<_>>();

        assert!(missing.is_empty(), "missing RPC scopes: {missing:?}");
        assert_eq!(
            required_scope("server.getConfig"),
            Some(SCOPE_ORCHESTRATION_READ)
        );
        assert_eq!(
            required_scope("server.getProviderCapabilities"),
            Some(SCOPE_ORCHESTRATION_READ)
        );
        assert_eq!(
            required_scope("orchestration.getThreadHistoryPage"),
            Some(SCOPE_ORCHESTRATION_READ)
        );
        assert_eq!(
            required_scope("server.updateSettings"),
            Some(SCOPE_ORCHESTRATION_OPERATE)
        );
        assert_eq!(
            required_scope("agentSessions.scan"),
            Some(SCOPE_ORCHESTRATION_OPERATE)
        );
        assert_eq!(
            required_scope("agentSessions.import"),
            Some(SCOPE_ORCHESTRATION_OPERATE)
        );
        assert_eq!(
            required_scope("agentSessions.listForThread"),
            Some(SCOPE_ORCHESTRATION_OPERATE)
        );
        assert_eq!(
            required_scope("agentSessions.openInPanel"),
            Some(SCOPE_ORCHESTRATION_OPERATE)
        );
        assert_eq!(
            required_scope("server.consumeCodexRateLimitReset"),
            Some(SCOPE_ORCHESTRATION_OPERATE)
        );
        assert_eq!(
            required_scope("server.getProfilerStatus"),
            Some(SCOPE_ORCHESTRATION_READ)
        );
        assert_eq!(
            required_scope("server.reportProfilerClientBatch"),
            Some(SCOPE_ORCHESTRATION_OPERATE)
        );
        assert_eq!(
            required_scope("subscribeAuthAccess"),
            Some(SCOPE_ACCESS_READ)
        );
        for method in [
            "review.getDiffPreview",
            "review.listDiffTools",
            "review.readFileVersion",
        ] {
            assert_eq!(required_scope(method), Some(SCOPE_REVIEW_WRITE), "{method}");
        }
        assert_eq!(
            required_scope("review.openDiffTool"),
            Some(SCOPE_ORCHESTRATION_OPERATE)
        );
        assert_eq!(
            required_scope("auth.confirmPairing"),
            Some(SCOPE_ACCESS_WRITE)
        );
        assert_eq!(
            required_scope("auth.renewSession"),
            Some(SCOPE_ACCESS_WRITE)
        );
        assert_eq!(
            required_scope("auth.confirmSessionRenewal"),
            Some(SCOPE_ACCESS_WRITE)
        );
        // Webhooks are access settings: an outside agent's credential reaches none of them.
        for method in ["webhooks.list", "webhooks.listDeliveries"] {
            assert_eq!(required_scope(method), Some(SCOPE_ACCESS_READ), "{method}");
        }
        for method in [
            "webhooks.upsert",
            "webhooks.delete",
            "webhooks.rotateSecret",
            "webhooks.sendTest",
            "webhooks.redeliver",
        ] {
            assert_eq!(required_scope(method), Some(SCOPE_ACCESS_WRITE), "{method}");
        }
        assert_eq!(
            required_scope("mcpClients.getRegistrations"),
            Some(SCOPE_ACCESS_READ)
        );
        for method in ["mcpClients.register", "mcpClients.unregister"] {
            assert_eq!(required_scope(method), Some(SCOPE_ACCESS_WRITE), "{method}");
        }
        // Webhooks and a person's tool registrations: no outside agent's credential reaches them.
        for method in ACTIVE_RPC_METHODS.iter().filter(|method| {
            method.name.starts_with("webhooks.") || method.name.starts_with("mcpClients.")
        }) {
            let scope = required_scope(method.name).expect("a scope");
            assert!(
                !super::super::model::scope_satisfies(
                    super::super::model::MCP_CLIENT_SCOPES,
                    scope
                ),
                "{}",
                method.name
            );
        }
        assert_eq!(
            required_scope("updater.status"),
            Some(SCOPE_ORCHESTRATION_READ)
        );
        assert_eq!(
            required_scope("updater.activeWork"),
            Some(SCOPE_ORCHESTRATION_READ)
        );
        for method in ["updater.check", "updater.install"] {
            assert_eq!(
                required_scope(method),
                Some(SCOPE_ORCHESTRATION_OPERATE),
                "wrong updater scope for {method}"
            );
        }
        for method in [
            "activity.getSnapshot",
            "activity.listDetail",
            "activity.listRoster",
            "subscribeActivity",
        ] {
            assert_eq!(
                required_scope(method),
                Some(ACTIVITY_READ_SCOPE),
                "wrong activity RPC scope for {method}"
            );
        }
        for method in [
            "pullRequests.getContext",
            "pullRequests.getVocabulary",
            "pullRequests.getCreateDefaults",
            "pullRequests.list",
            "pullRequests.get",
            "pullRequests.getTimeline",
            "pullRequests.getCommits",
            "pullRequests.getChecks",
            "pullRequests.getFiles",
            "pullRequests.readSnapshot",
            "pullRequests.subscribe",
            "pipelines.list",
            "pipelines.get",
            "pipelines.getJob",
            "pipelines.getJobLog",
            "pipelines.readSnapshot",
            "pipelines.subscribe",
            "gitManager.getCommits",
            "gitManager.searchCommits",
            "gitManager.compareBranch",
            "gitManager.getDiff",
            "gitManager.getProjectOverview",
            "gitManager.getReflog",
            "gitManager.getRefs",
            "gitManager.getRemoteTags",
            "gitManager.getStashes",
            "gitManager.listPullRequests",
            "gitManager.previewMerge",
            "subscribeGitManagerSignal",
            "subscribeVcsStatusSummary",
            "subscribeWorktreeCatalog",
            "vcs.refreshWorktreeCatalog",
            "worktree.getRemovalPlan",
        ] {
            assert_eq!(
                required_scope(method),
                Some(SCOPE_ORCHESTRATION_READ),
                "wrong worktree catalog read scope for {method}"
            );
        }
        for (method, scope) in [
            ("device.subscribeCatalog", SCOPE_ORCHESTRATION_READ),
            ("device.refreshCatalog", SCOPE_ORCHESTRATION_READ),
            ("device.subscribeFrames", SCOPE_ORCHESTRATION_READ),
            ("device.createMediaTicket", SCOPE_ORCHESTRATION_READ),
            ("device.open", SCOPE_ORCHESTRATION_OPERATE),
            ("device.close", SCOPE_ORCHESTRATION_OPERATE),
            ("device.input", SCOPE_ORCHESTRATION_OPERATE),
            ("device.rotate", SCOPE_ORCHESTRATION_OPERATE),
        ] {
            assert_eq!(required_scope(method), Some(scope), "{method}");
        }
        assert_eq!(
            required_scope("worktree.updateDiscoveryPolicy"),
            Some(SCOPE_ORCHESTRATION_OPERATE)
        );
        assert_eq!(
            required_scope("worktree.adopt"),
            Some(SCOPE_ORCHESTRATION_OPERATE)
        );
        for method in [
            "pullRequests.runAction",
            "pullRequests.checkout",
            "pipelines.runAction",
            "gitManager.commit",
            "gitManager.discard",
            "gitManager.discardPartial",
            "gitManager.runOperation",
            "git.signIn",
            "gitManager.stagePartial",
            "gitManager.undoCommit",
            "gitManager.unstagePartial",
        ] {
            assert_eq!(
                required_scope(method),
                Some(SCOPE_ORCHESTRATION_OPERATE),
                "wrong Git Manager mutation scope for {method}"
            );
        }
        for method in [
            "worktree.remove",
            "worktree.removeFromBibCode",
            "worktree.removeUnadopted",
        ] {
            assert_eq!(required_scope(method), Some(SCOPE_ORCHESTRATION_OPERATE));
        }
        for method in [
            "activity.cancelSubtree",
            "activity.retrySubtreeCancellation",
        ] {
            assert_eq!(
                required_scope(method),
                Some(SCOPE_ORCHESTRATION_OPERATE),
                "wrong activity mutation scope for {method}"
            );
        }
        assert_eq!(
            required_scope("preview.gatewayOpen"),
            Some(SCOPE_ORCHESTRATION_OPERATE),
            "a gateway gives read/write access to the upstream, so reading is not enough"
        );
        for method in [
            "preview.tunnelOpen",
            "preview.tunnelWrite",
            "preview.tunnelClose",
        ] {
            assert_eq!(
                required_scope(method),
                Some(SCOPE_ORCHESTRATION_OPERATE),
                "a tunnel reaches the server's loopback like the gateway: {method}"
            );
        }
        assert_eq!(
            required_scope("vcs.cancelClone"),
            Some(SCOPE_ORCHESTRATION_OPERATE),
            "cancelling a clone needs the same scope as starting one"
        );
        assert_eq!(
            required_scope("diagnostics.reportStorageTimeout"),
            Some(SCOPE_ORCHESTRATION_READ),
            "content-free storage timeout reports are allowed for read-only paired clients"
        );
        assert_eq!(required_scope("unknown.method"), None);
    }
    #[test]
    fn only_the_diagnostic_bundle_takes_the_diagnostics_scope() {
        use crate::auth::model::scope_satisfies;
        let named: Vec<_> = ACTIVE_RPC_METHODS
            .iter()
            .filter(|method| required_scope(method.name) == Some(SCOPE_DIAGNOSTICS_READ))
            .map(|method| method.name)
            .collect();
        assert_eq!(named, ["server.downloadDiagnosticLogs"]);
        assert!(scope_satisfies(
            &[SCOPE_ORCHESTRATION_READ],
            SCOPE_DIAGNOSTICS_READ
        ));
        assert!(scope_satisfies(
            &[SCOPE_DIAGNOSTICS_READ],
            SCOPE_DIAGNOSTICS_READ
        ));
        for required in [
            SCOPE_ORCHESTRATION_READ,
            SCOPE_ORCHESTRATION_OPERATE,
            SCOPE_TERMINAL_OPERATE,
            SCOPE_REVIEW_WRITE,
            SCOPE_ACCESS_READ,
            SCOPE_ACCESS_WRITE,
            SCOPE_RELAY_WRITE,
        ] {
            assert!(
                !scope_satisfies(&[SCOPE_DIAGNOSTICS_READ], required),
                "diagnostics:read must not satisfy {required}"
            );
        }
        assert!(!scope_satisfies(
            &[SCOPE_ORCHESTRATION_OPERATE],
            SCOPE_DIAGNOSTICS_READ
        ));
    }

    #[test]
    fn staged_uploads_all_require_orchestration_operate() {
        for method in [
            "uploads.begin",
            "uploads.append",
            "uploads.get",
            "uploads.cancel",
        ] {
            assert_eq!(required_scope(method), Some(SCOPE_ORCHESTRATION_OPERATE));
        }
    }
}
