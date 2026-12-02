use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::source_control::WireOption;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum VcsWorkingTreeFileStatus {
    Modified,
    Added,
    Deleted,
    Renamed,
    Copied,
    Untracked,
    Conflicted,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum VcsStagingArea {
    Staged,
    Unstaged,
    Untracked,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VcsWorkingTreeFile {
    pub path: String,
    pub insertions: u64,
    pub deletions: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<VcsWorkingTreeFileStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub area: Option<VcsStagingArea>,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VcsWorkingTree {
    pub files: Vec<VcsWorkingTreeFile>,
    pub insertions: u64,
    pub deletions: u64,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProviderKind {
    Github,
    Gitlab,
    AzureDevops,
    Bitbucket,
    Unknown,
}

// The Git status wire model mirrors the source-control provider kinds one to one.
impl From<crate::source_control::ProviderKind> for ProviderKind {
    fn from(kind: crate::source_control::ProviderKind) -> Self {
        use crate::source_control::ProviderKind as Source;
        match kind {
            Source::Github => Self::Github,
            Source::Gitlab => Self::Gitlab,
            Source::AzureDevops => Self::AzureDevops,
            Source::Bitbucket => Self::Bitbucket,
            Source::Unknown => Self::Unknown,
        }
    }
}

impl From<ProviderKind> for crate::source_control::ProviderKind {
    fn from(kind: ProviderKind) -> Self {
        match kind {
            ProviderKind::Github => Self::Github,
            ProviderKind::Gitlab => Self::Gitlab,
            ProviderKind::AzureDevops => Self::AzureDevops,
            ProviderKind::Bitbucket => Self::Bitbucket,
            ProviderKind::Unknown => Self::Unknown,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceControlProviderInfo {
    pub kind: ProviderKind,
    pub name: String,
    pub base_url: String,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum VcsRepositoryUnavailableReason {
    Absent,
    Unreadable,
    Untrusted,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VcsStatusLocalResult {
    pub is_repo: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repository_unavailable_reason: Option<VcsRepositoryUnavailableReason>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_control_provider: Option<SourceControlProviderInfo>,
    pub has_primary_remote: bool,
    pub is_default_ref: bool,
    pub ref_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_ref_name: Option<String>,
    pub has_working_tree_changes: bool,
    pub working_tree: VcsWorkingTree,
    /// Repository operation left in progress; absent when none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation_in_progress: Option<crate::git::GitManagerInProgressKind>,
}

impl VcsStatusLocalResult {
    #[must_use]
    pub fn non_repository() -> Self {
        Self {
            is_repo: false,
            repository_unavailable_reason: None,
            source_control_provider: None,
            has_primary_remote: false,
            is_default_ref: false,
            ref_name: None,
            default_ref_name: None,
            has_working_tree_changes: false,
            working_tree: VcsWorkingTree::default(),
            operation_in_progress: None,
        }
    }

    #[must_use]
    pub fn non_repository_with_reason(reason: VcsRepositoryUnavailableReason) -> Self {
        Self {
            repository_unavailable_reason: Some(reason),
            ..Self::non_repository()
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VcsStatusRemoteResult {
    pub has_upstream: bool,
    pub ahead_count: u64,
    pub behind_count: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ahead_of_default_count: Option<u64>,
    pub pr: Option<ChangeRequest>,
    /// Sanitized error code when the open pull-request lookup failed; omitted on success.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_lookup_error: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeRequest {
    pub number: u64,
    pub title: String,
    pub url: String,
    pub base_ref: String,
    pub head_ref: String,
    pub state: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VcsSummaryChangeRequest {
    pub provider: ProviderKind,
    pub number: u64,
    pub title: String,
    pub url: String,
    pub base_ref_name: String,
    pub head_ref_name: String,
    pub state: String,
    pub updated_at: WireOption<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VcsStatusSummary {
    pub is_repo: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repository_unavailable_reason: Option<VcsRepositoryUnavailableReason>,
    pub ref_name: Option<String>,
    pub detached_head: Option<String>,
    pub has_working_tree_changes: bool,
    pub source_control_provider: Option<SourceControlProviderInfo>,
    pub pr: Option<VcsSummaryChangeRequest>,
    pub observed_at: String,
    pub stale: bool,
}

impl VcsStatusSummary {
    pub(crate) fn non_repository(
        reason: Option<VcsRepositoryUnavailableReason>,
        observed_at: String,
    ) -> Self {
        Self {
            is_repo: false,
            repository_unavailable_reason: reason,
            ref_name: None,
            detached_head: None,
            has_working_tree_changes: false,
            source_control_provider: None,
            pr: None,
            observed_at,
            stale: false,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VcsStatusResult {
    #[serde(flatten)]
    pub local: VcsStatusLocalResult,
    #[serde(flatten)]
    pub remote: VcsStatusRemoteResult,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "_tag")]
pub enum VcsStatusStreamEvent {
    #[serde(rename = "snapshot")]
    Snapshot {
        local: VcsStatusLocalResult,
        remote: Option<VcsStatusRemoteResult>,
    },
    #[serde(rename = "localUpdated")]
    LocalUpdated { local: VcsStatusLocalResult },
    #[serde(rename = "remoteUpdated")]
    RemoteUpdated {
        remote: Option<VcsStatusRemoteResult>,
    },
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VcsRef {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_remote: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_name: Option<String>,
    pub current: bool,
    pub is_default: bool,
    pub worktree_path: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VcsListRefsResult {
    pub refs: Vec<VcsRef>,
    pub is_repo: bool,
    pub has_primary_remote: bool,
    pub next_cursor: Option<usize>,
    pub total_count: usize,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VcsCommit {
    pub sha: String,
    pub short_sha: String,
    pub subject: String,
    pub author_name: String,
    pub authored_at_ms: u64,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VcsListCommitsResult {
    pub commits: Vec<VcsCommit>,
    pub next_cursor: Option<usize>,
}

#[derive(Clone, Debug)]
pub struct CreateWorktreeInput {
    pub cwd: PathBuf,
    pub ref_name: String,
    pub new_ref_name: Option<String>,
    pub base_ref_name: Option<String>,
    pub path: Option<PathBuf>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VcsWorktree {
    pub path: String,
    pub ref_name: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct VcsCreateWorktreeResult {
    pub worktree: VcsWorktree,
    #[serde(skip)]
    pub(crate) rollback: Option<ManagedWorktreeRollback>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct ManagedWorktreeRollback {
    pub(crate) created_path: PathBuf,
    pub(crate) created_branch: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GitWorktreeRecord {
    pub path: PathBuf,
    pub head: Option<String>,
    pub branch: Option<String>,
    pub is_primary: bool,
    pub is_bare: bool,
    pub locked: bool,
    pub lock_reason: Option<String>,
    pub is_prunable: bool,
    pub prunable_reason: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GitWorktreeInventory {
    pub common_dir: PathBuf,
    pub records: Vec<GitWorktreeRecord>,
    pub nul_delimited: bool,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct GitWorktreeRemovalInspection {
    pub tracked_change_count: u64,
    pub untracked_file_count: u64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GitPrunableWorktree {
    pub path: PathBuf,
    pub prune_reason: String,
    pub locked: bool,
    pub lock_reason: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VcsPullResult {
    pub status: PullStatus,
    pub ref_name: String,
    pub upstream_ref: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PullStatus {
    Pulled,
    SkippedUpToDate,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommandError {
    #[serde(rename = "_tag")]
    pub tag: &'static str,
    pub operation: Box<str>,
    pub command: Box<str>,
    pub cwd: Box<str>,
    #[serde(flatten, skip_serializing_if = "Option::is_none")]
    pub diagnostics: Option<Box<GitCommandDiagnostics>>,
    pub detail: Box<str>,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommandDiagnostics {
    /// Native facts remain private; wire errors keep their established shape.
    #[serde(skip)]
    pub(crate) failure: Option<super::process::ProcessFailureFacts>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub argument_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stdout_length: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stderr_length: Option<usize>,
}

impl GitCommandError {
    pub(crate) fn timed_out(&self) -> bool {
        self.diagnostics
            .as_deref()
            .and_then(|diagnostics| diagnostics.failure)
            .is_some_and(super::process::ProcessFailureFacts::timed_out)
    }

    pub(crate) fn is_output_limit(&self) -> bool {
        self.diagnostics
            .as_deref()
            .and_then(|diagnostics| diagnostics.failure)
            .is_some_and(super::process::ProcessFailureFacts::is_output_limit)
    }

    pub(crate) fn safe_failure_message(&self) -> Option<String> {
        let diagnostics = self.diagnostics.as_deref()?;
        let failure = diagnostics.failure.or_else(|| {
            diagnostics
                .exit_code
                .filter(|code| *code != 0)
                .map(super::process::ProcessFailureFacts::exited)
        })?;
        Some(failure.message("git"))
    }
}

impl std::fmt::Display for GitCommandError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            formatter,
            "Git command failed in {} ({}): {}",
            self.operation, self.cwd, self.detail
        )
    }
}

impl std::error::Error for GitCommandError {}
