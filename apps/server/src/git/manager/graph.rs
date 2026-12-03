//! Tip-pinned Git Manager commit graph reads.

use std::{
    collections::{HashSet, VecDeque},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
};

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::{
    git::{GIT_MANAGER_HISTORY_OUTPUT_LIMIT, GitCommandError, GitRepository, process::LineControl},
    json_size::encoded_json_len,
};

use super::generation::{
    RepositoryStateObservation, current_repository_generation, observe_repository_state,
    repository_key,
};
use super::stash::{GitManagerChangedFile, parse_stash_file_list};

pub const MAX_PINNED_TIPS: usize = 512;
pub const COMMIT_PAGE_SIZE: usize = 100;
pub const MAX_COMPARE_COMMITS: usize = 200;
pub const MAX_DIFF_BUFFER_SIZE: usize = 70_000_000;
pub const MAX_REASONABLE_DIFF_SIZE: usize = MAX_DIFF_BUFFER_SIZE / 16;
pub const MAX_DIFF_LINE_CHARACTERS: usize = 5_000;
const COMMIT_TEXT_LIMIT: usize = 100 * 1024;
const RECORD_SEPARATOR: char = '\u{1e}';
/// History pages hold at most 1 MiB of serialized commit JSON. A page always
/// keeps one commit so pagination never stalls, and that commit is cut down to
/// fit the target on its own (see `fit_first_commit`).
pub const COMMIT_PAGE_TARGET_BYTES: usize = 1024 * 1024;
/// Room left for `,"changedFilesOmitted":<count>` when changed files are cut.
const OMITTED_MARKER_BYTES: usize = 48;
/// A first commit cut to fit leaves this much of the target for the page around it (pinned
/// tips, offsets) and the RPC envelope, under the 1 MiB logical message a remote client accepts.
const FIRST_COMMIT_HEADROOM_BYTES: usize = 64 * 1024;

/// The entry's exact JSON size, escaping, field names and numbers included.
/// It is counted, not built, so the response encoding is the only place the
/// page's JSON text is produced. Counting fails only when the size would
/// overflow `usize`; such an entry never fits, which `usize::MAX` records, so
/// it can only appear as a page's first commit.
fn encoded_entry_bytes(entry: &GitManagerCommitEntry) -> usize {
    encoded_json_len(entry).unwrap_or(usize::MAX)
}

#[cfg(test)]
thread_local! {
    /// Bytes the first-commit fitter measured on this thread, for its cost test.
    static FIT_BYTES_MEASURED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// `encoded_json_len` for the first-commit fitter, counted in tests.
fn fit_measure<T: Serialize + ?Sized>(value: &T) -> usize {
    let bytes = encoded_json_len(value).unwrap_or(usize::MAX);
    #[cfg(test)]
    FIT_BYTES_MEASURED.with(|measured| measured.set(measured.get().saturating_add(bytes)));
    bytes
}

/// How many leading commits fit the page target; always at least one.
fn commits_within_target(commits: &[GitManagerCommitEntry], target: usize) -> usize {
    let mut total = 2_usize; // JSON array brackets
    for (index, entry) in commits.iter().enumerate() {
        total = total
            .saturating_add(encoded_entry_bytes(entry))
            .saturating_add(usize::from(index > 0));
        if total > target && index > 0 {
            return index;
        }
    }
    commits.len()
}

/// How many leading commits the page keeps. With `fit_first` (a client that shows
/// `changedFilesOmitted`) its first commit is cut to fit, and the whole page, cut or not, keeps
/// the headroom free for the page wrapper. Without it the first commit is sent whole and the page
/// uses the full target, as older clients expect.
fn fit_page(commits: &mut [GitManagerCommitEntry], fit_first: bool) -> usize {
    if !fit_first {
        return commits_within_target(commits, COMMIT_PAGE_TARGET_BYTES);
    }
    if let Some(first) = commits.first_mut() {
        fit_first_commit(first, COMMIT_PAGE_TARGET_BYTES);
    }
    commits_within_target(
        commits,
        COMMIT_PAGE_TARGET_BYTES - FIRST_COMMIT_HEADROOM_BYTES,
    )
}

/// Cuts `entry` until it fits `target` less `FIRST_COMMIT_HEADROOM_BYTES` (#390), and says
/// whether it cut anything. Changed files go first, from the end, and are counted in
/// `changed_files_omitted`; then text fields, longest first; then decorations, from the end. The
/// cut is computed from the sizes of the parts it removes, so the entry is measured whole once.
/// Only the SHAs and parents, which the graph needs, are never cut.
fn fit_first_commit(entry: &mut GitManagerCommitEntry, target: usize) -> bool {
    fit_first_commit_with_budget(entry, target.saturating_sub(FIRST_COMMIT_HEADROOM_BYTES))
}

fn fit_first_commit_with_budget(entry: &mut GitManagerCommitEntry, budget: usize) -> bool {
    let size = fit_measure(entry);
    if size <= budget {
        return false;
    }
    // Each removed array item also frees its comma; the marker room covers the one fewer comma
    // than items an emptied array frees.
    let mut excess = size
        .saturating_sub(budget)
        .saturating_add(OMITTED_MARKER_BYTES);
    while excess > 0 {
        let Some(path) = entry.changed_files.pop() else {
            break;
        };
        excess = excess.saturating_sub(fit_measure(&path).saturating_add(1));
        entry.changed_files_omitted += 1;
    }
    let mut texts = [
        &mut entry.body,
        &mut entry.subject,
        &mut entry.author_name,
        &mut entry.author_email,
        &mut entry.committer_name,
        &mut entry.committer_email,
    ];
    texts.sort_by_key(|text| std::cmp::Reverse(text.len()));
    for text in texts {
        if excess == 0 {
            break;
        }
        // The text's encoded size without its quotes.
        let bytes = fit_measure(text.as_str()).saturating_sub(2);
        if bytes <= excess {
            excess -= bytes;
            text.clear();
            continue;
        }
        let keep = bytes - excess;
        let boundaries = text
            .char_indices()
            .map(|(index, _)| index)
            .chain([text.len()])
            .collect::<Vec<_>>();
        let fitting =
            boundaries.partition_point(|&end| fit_measure(&text[..end]).saturating_sub(2) <= keep);
        let end = boundaries[fitting.saturating_sub(1)];
        text.truncate(end);
        excess = 0;
    }
    while excess > 0 {
        let Some(decoration) = entry.decorations.pop() else {
            break;
        };
        excess = excess.saturating_sub(fit_measure(&decoration).saturating_add(1));
    }
    true
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitManagerCommitEntry {
    pub sha: String,
    pub short_sha: String,
    pub parents: Vec<String>,
    pub decorations: Vec<String>,
    pub subject: String,
    pub body: String,
    pub author_name: String,
    pub author_email: String,
    pub authored_at_ms: u64,
    pub committer_name: String,
    pub committer_email: String,
    pub committed_at_ms: u64,
    pub changed_files: Vec<String>,
    /// How many changed files `changed_files` leaves out to keep the entry within a page.
    #[serde(skip_serializing_if = "is_zero")]
    pub changed_files_omitted: usize,
}

fn is_zero(value: &usize) -> bool {
    *value == 0
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitManagerCommitPage {
    pub generation: u64,
    pub pinned_tips: Vec<String>,
    pub commits: Vec<GitManagerCommitEntry>,
    pub next_offset: Option<usize>,
    pub exhausted: bool,
    pub degraded_to_all_paging: bool,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitManagerSearchCommitsResult {
    pub commits: Vec<GitManagerCommitEntry>,
    pub next_cursor: Option<String>,
    pub exhausted: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum GitManagerCompareBranchStatus {
    Ok,
    NoMergeBase,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitManagerCompareBranchResult {
    pub status: GitManagerCompareBranchStatus,
    pub merge_base_sha: Option<String>,
    pub base_tip_sha: Option<String>,
    pub head_tip_sha: Option<String>,
    pub ahead_count: u64,
    pub behind_count: u64,
    pub ahead_truncated: bool,
    pub behind_truncated: bool,
    pub ahead_commits: Vec<GitManagerCommitEntry>,
    pub behind_commits: Vec<GitManagerCommitEntry>,
    pub files: Vec<GitManagerChangedFile>,
}

#[derive(Debug, Error)]
pub enum GitManagerGraphError {
    #[error("the pinned Git history tips can no longer be resolved")]
    TipsUnresolvable,
    #[error("the commit search cursor is invalid")]
    InvalidSearchCursor,
    #[error("Search cursor expired; run the search again.")]
    SearchCursorExpired,
    #[error("the requested branch reference is invalid")]
    InvalidCompareRef,
    #[error("the requested branch could not be resolved")]
    CompareBranchNotFound,
    #[error("Git returned malformed commit history data")]
    MalformedHistory,
    #[error(transparent)]
    Git(#[from] GitCommandError),
}

struct PagingTipSelection {
    pinned_tips: Vec<String>,
    degraded_to_all_paging: bool,
}

#[must_use]
pub fn parse_commit_record(record: &str) -> Option<GitManagerCommitEntry> {
    let mut fields = record.split('\u{1f}');
    let entry = GitManagerCommitEntry {
        sha: fields.next()?.to_owned(),
        short_sha: fields.next()?.to_owned(),
        subject: truncate_utf8(fields.next()?, COMMIT_TEXT_LIMIT),
        body: truncate_utf8(fields.next()?, COMMIT_TEXT_LIMIT),
        author_name: fields.next()?.to_owned(),
        author_email: fields.next()?.to_owned(),
        authored_at_ms: fields.next()?.parse::<u64>().ok()?.checked_mul(1_000)?,
        committer_name: fields.next()?.to_owned(),
        committer_email: fields.next()?.to_owned(),
        committed_at_ms: fields.next()?.parse::<u64>().ok()?.checked_mul(1_000)?,
        parents: fields
            .next()?
            .split_whitespace()
            .map(str::to_owned)
            .collect(),
        decorations: fields
            .next()?
            .split(',')
            .map(str::trim)
            .filter(|decoration| !decoration.is_empty())
            .map(str::to_owned)
            .collect(),
        changed_files: Vec::new(),
        changed_files_omitted: 0,
    };
    fields.next().is_none().then_some(entry)
}

fn parse_log_record(record: &str) -> Option<GitManagerCommitEntry> {
    let mut fields = record.trim_end_matches('\0').split('\0');
    let mut entry = parse_commit_record(fields.next()?)?;
    entry.changed_files = fields
        .enumerate()
        .map(|(index, path)| {
            if index == 0 {
                path.strip_prefix('\n').unwrap_or(path)
            } else {
                path
            }
        })
        .filter(|path| !path.is_empty())
        .map(str::to_owned)
        .collect();
    Some(entry)
}

pub async fn resolve_tips(
    repository: &GitRepository,
    cwd: &Path,
    cancellation: &CancellationToken,
) -> Result<Vec<(String, String)>, GitManagerGraphError> {
    let output = repository
        .git_manager_resolve_tips(cwd, cancellation)
        .await?;
    let mut tips = Vec::new();
    for line in output.stdout.lines() {
        let Some((ref_name, sha)) = line.split_once('\t') else {
            return Err(GitManagerGraphError::MalformedHistory);
        };
        if ref_name.is_empty() || !ref_name.starts_with("refs/") || !valid_object_id(sha) {
            return Err(GitManagerGraphError::MalformedHistory);
        }
        tips.push((ref_name.to_owned(), sha.to_owned()));
    }
    Ok(tips)
}

async fn resolve_tip_selection(
    repository: &GitRepository,
    cwd: &Path,
    pinned_tips: Option<&[String]>,
    cancellation: &CancellationToken,
) -> Result<(PagingTipSelection, u64), GitManagerGraphError> {
    match pinned_tips {
        Some([]) => Ok((
            PagingTipSelection {
                pinned_tips: Vec::new(),
                degraded_to_all_paging: true,
            },
            current_repository_generation(cwd).await,
        )),
        Some(tips) => {
            if tips.iter().any(|tip| !valid_object_id(tip)) {
                return Err(GitManagerGraphError::TipsUnresolvable);
            }
            let validation = repository
                .git_manager_validate_tips(cwd, tips, cancellation)
                .await?;
            if validation.stdout.lines().count() != tips.len()
                || validation.stdout.lines().any(|line| {
                    let mut fields = line.split_whitespace();
                    !fields.next().is_some_and(valid_object_id)
                        || fields.next() != Some("commit")
                        || fields.next().is_some()
                })
            {
                return Err(GitManagerGraphError::TipsUnresolvable);
            }
            Ok((
                PagingTipSelection {
                    pinned_tips: tips.to_vec(),
                    degraded_to_all_paging: false,
                },
                current_repository_generation(cwd).await,
            ))
        }
        None => {
            let resolved = resolve_tips(repository, cwd, cancellation).await?;
            let observation = RepositoryStateObservation::from_tip_shas(
                resolved.iter().map(|(_, sha)| sha.as_str()),
            );
            let generation = observe_repository_state(cwd, observation).await;
            Ok((select_paging_tips(resolved), generation))
        }
    }
}

fn parse_log_records(stdout: &str) -> Result<Vec<GitManagerCommitEntry>, GitManagerGraphError> {
    let mut commits = Vec::new();
    for record in stdout.split(RECORD_SEPARATOR) {
        if record.trim_matches('\0').is_empty() {
            continue;
        }
        commits.push(parse_log_record(record).ok_or(GitManagerGraphError::MalformedHistory)?);
    }
    Ok(commits)
}

pub async fn page(
    repository: &GitRepository,
    cwd: &Path,
    pinned_tips: Option<&[String]>,
    offset: usize,
    limit: usize,
    fit_first: bool,
    cancellation: &CancellationToken,
) -> Result<GitManagerCommitPage, GitManagerGraphError> {
    let (selection, generation) =
        resolve_tip_selection(repository, cwd, pinned_tips, cancellation).await?;

    if selection.pinned_tips.is_empty() && !selection.degraded_to_all_paging {
        return Ok(GitManagerCommitPage {
            generation,
            pinned_tips: Vec::new(),
            commits: Vec::new(),
            next_offset: None,
            exhausted: true,
            degraded_to_all_paging: false,
        });
    }

    let limit = limit.clamp(1, COMMIT_PAGE_SIZE);
    let output = repository
        .git_manager_log_page(
            cwd,
            &selection.pinned_tips,
            selection.degraded_to_all_paging,
            offset,
            limit + 1,
            cancellation,
        )
        .await?;
    let mut commits = parse_log_records(&output.stdout)?;
    let has_more = commits.len() > limit;
    commits.truncate(limit);
    let kept = fit_page(&mut commits, fit_first);
    let trimmed = kept < commits.len();
    commits.truncate(kept);
    let returned = commits.len();
    let more = has_more || trimmed;
    Ok(GitManagerCommitPage {
        generation,
        pinned_tips: selection.pinned_tips,
        commits,
        next_offset: more.then_some(offset.saturating_add(returned)),
        exhausted: !more,
        degraded_to_all_paging: selection.degraded_to_all_paging,
    })
}

const MAX_SEARCH_SNAPSHOT_ENTRIES: usize = 16;
const MAX_SEARCH_SNAPSHOT_CACHE_BYTES: usize = 8 * 1024 * 1024;
const MAX_SEARCH_SNAPSHOT_MATCHES: usize = 50_000;
const SEARCH_LOAD_CHUNK_SIZE: usize = 20;
const SEARCH_MERGED_TIP_CHUNK_SIZE: usize = 32;

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct SearchCursorState {
    snapshot_id: String,
    offset: usize,
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct SearchSnapshotKey {
    repo_canonical_path: PathBuf,
    query: String,
    pinned_tips_key: String,
    snapshot_id: String,
}

struct SearchSnapshotCacheEntry {
    key: SearchSnapshotKey,
    shas: Arc<[String]>,
    bytes: usize,
}

struct SearchSnapshotCacheState {
    entries: VecDeque<SearchSnapshotCacheEntry>,
    total_bytes: usize,
}

struct SearchSnapshotCache {
    max_entries: usize,
    max_bytes: usize,
    max_matches: usize,
    state: Mutex<SearchSnapshotCacheState>,
}

fn snapshot_entry_bytes(key: &SearchSnapshotKey, shas: &[String]) -> usize {
    let key_bytes = std::mem::size_of::<SearchSnapshotKey>()
        + key.repo_canonical_path.as_os_str().len()
        + key.query.len()
        + key.pinned_tips_key.len()
        + key.snapshot_id.len();
    let shas_bytes: usize = shas
        .iter()
        .map(|sha| std::mem::size_of::<String>() + sha.len())
        .sum();
    key_bytes.saturating_add(shas_bytes)
}

impl SearchSnapshotCache {
    fn new(max_entries: usize) -> Self {
        Self::with_limits(
            max_entries,
            MAX_SEARCH_SNAPSHOT_CACHE_BYTES,
            MAX_SEARCH_SNAPSHOT_MATCHES,
        )
    }

    fn with_limits(max_entries: usize, max_bytes: usize, max_matches: usize) -> Self {
        Self {
            max_entries,
            max_bytes,
            max_matches,
            state: Mutex::new(SearchSnapshotCacheState {
                entries: VecDeque::with_capacity(max_entries),
                total_bytes: 0,
            }),
        }
    }

    #[cfg(test)]
    fn total_bytes(&self) -> usize {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .total_bytes
    }

    fn insert(&self, key: SearchSnapshotKey, ordered_shas: Arc<[String]>) {
        if self.max_entries == 0 || self.max_bytes == 0 || self.max_matches == 0 {
            return;
        }
        let ordered_shas: Arc<[String]> = if ordered_shas.len() > self.max_matches {
            Arc::from(&ordered_shas[..self.max_matches])
        } else {
            ordered_shas
        };
        let entry_bytes = snapshot_entry_bytes(&key, &ordered_shas);
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(pos) = state.entries.iter().position(|entry| entry.key == key)
            && let Some(removed) = state.entries.remove(pos)
        {
            state.total_bytes = state.total_bytes.saturating_sub(removed.bytes);
        }
        if entry_bytes > self.max_bytes {
            return;
        }
        while let Some(front) = state.entries.front() {
            let over_count = state.entries.len() >= self.max_entries;
            let over_bytes = state.total_bytes.saturating_add(entry_bytes) > self.max_bytes;
            if !over_count && !over_bytes {
                break;
            }
            let removed_bytes = front.bytes;
            state.entries.pop_front();
            state.total_bytes = state.total_bytes.saturating_sub(removed_bytes);
        }
        state.total_bytes = state.total_bytes.saturating_add(entry_bytes);
        state.entries.push_back(SearchSnapshotCacheEntry {
            key,
            shas: ordered_shas,
            bytes: entry_bytes,
        });
    }

    fn get(&self, key: &SearchSnapshotKey) -> Option<Arc<[String]>> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let pos = state.entries.iter().position(|entry| &entry.key == key)?;
        let entry = state.entries.remove(pos)?;
        let cloned = Arc::clone(&entry.shas);
        state.entries.push_back(entry);
        Some(cloned)
    }
}

fn default_search_snapshot_cache() -> &'static SearchSnapshotCache {
    static SEARCH_SNAPSHOTS: OnceLock<SearchSnapshotCache> = OnceLock::new();
    SEARCH_SNAPSHOTS.get_or_init(|| SearchSnapshotCache::new(MAX_SEARCH_SNAPSHOT_ENTRIES))
}

fn format_pinned_tips_key(pinned_tips: Option<&[String]>) -> String {
    match pinned_tips {
        None => "default".to_owned(),
        Some([]) => "all".to_owned(),
        Some(tips) => format!("tips:{}", tips.join(",")),
    }
}

fn next_snapshot_id() -> String {
    URL_SAFE_NO_PAD.encode(Uuid::new_v4().as_bytes())
}

fn decode_search_cursor(token: &str) -> Result<SearchCursorState, GitManagerGraphError> {
    let bytes = URL_SAFE_NO_PAD
        .decode(token.as_bytes())
        .map_err(|_| GitManagerGraphError::InvalidSearchCursor)?;
    let state: SearchCursorState =
        serde_json::from_slice(&bytes).map_err(|_| GitManagerGraphError::InvalidSearchCursor)?;
    if state.snapshot_id.trim().is_empty() {
        return Err(GitManagerGraphError::InvalidSearchCursor);
    }
    Ok(state)
}

fn encode_search_cursor(state: &SearchCursorState) -> Result<String, GitManagerGraphError> {
    let bytes = serde_json::to_vec(state).map_err(|_| GitManagerGraphError::MalformedHistory)?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

async fn sha_in_scope(
    repository: &GitRepository,
    cwd: &Path,
    sha: &str,
    selection: &PagingTipSelection,
    all_refs_scope: bool,
    cancellation: &CancellationToken,
) -> Result<bool, GitManagerGraphError> {
    if all_refs_scope || selection.degraded_to_all_paging {
        return Ok(repository
            .git_manager_any_ref_contains(cwd, sha, cancellation)
            .await?);
    }
    if selection.pinned_tips.iter().any(|tip| tip == sha) {
        return Ok(true);
    }
    for tip in &selection.pinned_tips {
        if repository
            .git_manager_is_ancestor(cwd, sha, tip, cancellation)
            .await?
            .exit_code
            == 0
        {
            return Ok(true);
        }
    }
    Ok(false)
}

struct SearchContext<'a> {
    repository: &'a GitRepository,
    cwd: &'a Path,
    query: &'a str,
    selection: &'a PagingTipSelection,
    all_refs_scope: bool,
    cancellation: &'a CancellationToken,
}

async fn collect_search_shas(
    ctx: &SearchContext<'_>,
    filter_args: &[String],
    pathspecs: &[String],
    allow_rejected_pathspec: bool,
    use_git_log: bool,
    max_matches: usize,
) -> Result<Vec<String>, GitManagerGraphError> {
    if ctx.query.contains('\0') || max_matches == 0 {
        return Ok(Vec::new());
    }
    let mut bounded_filter_args = Vec::with_capacity(filter_args.len() + 1);
    bounded_filter_args.push(format!("--max-count={max_matches}"));
    bounded_filter_args.extend(filter_args.iter().cloned());
    let mut shas = Vec::new();
    let mut malformed = false;
    let mut on_line = |line: &str| {
        let sha = line.trim();
        if sha.is_empty() {
            return LineControl::Continue;
        }
        if !valid_object_id(sha) {
            malformed = true;
            return LineControl::Stop;
        }
        shas.push(sha.to_owned());
        if shas.len() >= max_matches {
            LineControl::Stop
        } else {
            LineControl::Continue
        }
    };
    if use_git_log {
        ctx.repository
            .git_manager_search_log_lines(
                "GitManager.searchCommits",
                ctx.cwd,
                &ctx.selection.pinned_tips,
                ctx.selection.degraded_to_all_paging,
                &bounded_filter_args,
                pathspecs,
                allow_rejected_pathspec,
                ctx.cancellation,
                &mut on_line,
            )
            .await?;
    } else {
        ctx.repository
            .git_manager_search_rev_list_lines(
                "GitManager.searchCommits",
                ctx.cwd,
                &ctx.selection.pinned_tips,
                ctx.selection.degraded_to_all_paging,
                &bounded_filter_args,
                pathspecs,
                allow_rejected_pathspec,
                ctx.cancellation,
                &mut on_line,
            )
            .await?;
    }
    if malformed {
        return Err(GitManagerGraphError::MalformedHistory);
    }
    Ok(shas)
}

async fn resolve_sha_prefix_candidates(
    ctx: &SearchContext<'_>,
) -> Result<Vec<String>, GitManagerGraphError> {
    if !(4..=64).contains(&ctx.query.len())
        || !ctx.query.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Ok(Vec::new());
    }
    let output = ctx
        .repository
        .git_manager_disambiguate_prefix(ctx.cwd, ctx.query, ctx.cancellation)
        .await?;
    if output.exit_code != 0 {
        return Ok(Vec::new());
    }
    let mut raw_candidates: Vec<String> = output
        .stdout
        .lines()
        .map(str::trim)
        .filter(|sha| valid_object_id(sha))
        .map(str::to_owned)
        .collect();
    if raw_candidates.is_empty() {
        return Ok(Vec::new());
    }
    raw_candidates.sort();
    raw_candidates.dedup();

    let checked = ctx
        .repository
        .git_manager_check_commit_objects(ctx.cwd, &raw_candidates, ctx.cancellation)
        .await?;
    let mut commit_candidates = Vec::new();
    for line in checked.stdout.lines() {
        let mut parts = line.split_whitespace();
        let Some(sha) = parts.next() else {
            continue;
        };
        if parts.next() == Some("commit")
            && valid_object_id(sha)
            && sha_in_scope(
                ctx.repository,
                ctx.cwd,
                sha,
                ctx.selection,
                ctx.all_refs_scope,
                ctx.cancellation,
            )
            .await?
        {
            commit_candidates.push(sha.to_owned());
        }
    }
    Ok(commit_candidates)
}

fn collect_matching_ref_tips(stdout: &str, query_lower: &str, out: &mut HashSet<String>) {
    for line in stdout.lines() {
        let mut fields = line.split('\t');
        let (Some(full_ref), Some(short_ref), Some(object_type), Some(object_sha)) =
            (fields.next(), fields.next(), fields.next(), fields.next())
        else {
            continue;
        };
        if object_type != "commit" || !valid_object_id(object_sha) {
            continue;
        }
        if !full_ref.to_lowercase().contains(query_lower)
            && !short_ref.to_lowercase().contains(query_lower)
        {
            continue;
        }
        out.insert(object_sha.to_owned());
    }
}

async fn resolve_ref_tip_candidates(
    ctx: &SearchContext<'_>,
) -> Result<HashSet<String>, GitManagerGraphError> {
    if ctx.query.contains('\0') {
        return Ok(HashSet::new());
    }
    let query_lower = ctx.query.to_lowercase();
    let mut candidates = HashSet::new();
    if ctx.all_refs_scope || ctx.selection.degraded_to_all_paging {
        let output = ctx
            .repository
            .git_manager_refs_with_peeled_types(ctx.cwd, &[], ctx.cancellation)
            .await?;
        collect_matching_ref_tips(&output.stdout, &query_lower, &mut candidates);
        return Ok(candidates);
    }

    for tip_chunk in ctx
        .selection
        .pinned_tips
        .chunks(SEARCH_MERGED_TIP_CHUNK_SIZE)
    {
        let output = ctx
            .repository
            .git_manager_refs_with_peeled_types(ctx.cwd, tip_chunk, ctx.cancellation)
            .await?;
        collect_matching_ref_tips(&output.stdout, &query_lower, &mut candidates);
    }
    Ok(candidates)
}

async fn order_matched_shas_canonically(
    ctx: &SearchContext<'_>,
    mut matched_shas: HashSet<String>,
    max_matches: usize,
) -> Result<Vec<String>, GitManagerGraphError> {
    if matched_shas.is_empty() || max_matches == 0 {
        return Ok(Vec::new());
    }
    let mut ordered = Vec::with_capacity(matched_shas.len().min(max_matches));
    let mut malformed = false;
    ctx.repository
        .git_manager_search_rev_list_lines(
            "GitManager.searchCommits.order",
            ctx.cwd,
            &ctx.selection.pinned_tips,
            ctx.selection.degraded_to_all_paging,
            &[],
            &[],
            false,
            ctx.cancellation,
            &mut |line| {
                let sha = line.trim();
                if sha.is_empty() {
                    return LineControl::Continue;
                }
                if !valid_object_id(sha) {
                    malformed = true;
                    return LineControl::Stop;
                }
                if matched_shas.remove(sha) {
                    ordered.push(sha.to_owned());
                    if matched_shas.is_empty() || ordered.len() >= max_matches {
                        return LineControl::Stop;
                    }
                }
                LineControl::Continue
            },
        )
        .await?;
    if malformed {
        return Err(GitManagerGraphError::MalformedHistory);
    }
    Ok(ordered)
}

fn parse_shortstat_file_count(stdout: &str) -> Option<usize> {
    stdout
        .split_whitespace()
        .next()
        .and_then(|token| token.parse::<usize>().ok())
        .filter(|count| *count > 0)
}

async fn load_search_chunk_with_fallback(
    repository: &GitRepository,
    cwd: &Path,
    chunk_shas: &[String],
    git_output_limit_bytes: usize,
    cancellation: &CancellationToken,
) -> Result<Vec<GitManagerCommitEntry>, GitManagerGraphError> {
    let mut try_len = chunk_shas.len();
    loop {
        let slice = &chunk_shas[..try_len];
        match repository
            .git_manager_search_no_walk(cwd, slice, true, git_output_limit_bytes, cancellation)
            .await
        {
            Ok(output) => {
                let commits = parse_log_records(&output.stdout)?;
                if commits.len() != slice.len() {
                    return Err(GitManagerGraphError::MalformedHistory);
                }
                return Ok(commits);
            }
            Err(err) if err.is_output_limit() => {
                if try_len > 1 {
                    try_len = (try_len / 2).max(1);
                    continue;
                }
                let output = repository
                    .git_manager_search_no_walk(
                        cwd,
                        slice,
                        false,
                        git_output_limit_bytes,
                        cancellation,
                    )
                    .await?;
                let mut commits = parse_log_records(&output.stdout)?;
                if commits.len() != 1 {
                    return Err(GitManagerGraphError::MalformedHistory);
                }
                let omitted = match repository
                    .git_manager_search_no_walk_shortstat(
                        cwd,
                        &slice[0],
                        git_output_limit_bytes,
                        cancellation,
                    )
                    .await
                {
                    Ok(shortstat) => {
                        if shortstat.stdout.trim().is_empty() {
                            0
                        } else {
                            parse_shortstat_file_count(&shortstat.stdout).unwrap_or(1)
                        }
                    }
                    Err(shortstat_err) => {
                        if cancellation.is_cancelled() {
                            return Err(shortstat_err.into());
                        }
                        1
                    }
                };
                commits[0].changed_files_omitted = commits[0].changed_files_omitted.max(omitted);
                return Ok(commits);
            }
            Err(err) => return Err(err.into()),
        }
    }
}

async fn load_search_commits_within_budget(
    repository: &GitRepository,
    cwd: &Path,
    shas: &[String],
    budget: SearchLoadBudget,
    cancellation: &CancellationToken,
) -> Result<Vec<GitManagerCommitEntry>, GitManagerGraphError> {
    if shas.is_empty() {
        return Ok(Vec::new());
    }
    let chunk_size = budget.chunk_size.max(1);
    let effective_target = budget
        .page_target_bytes
        .saturating_sub(budget.headroom_bytes);
    let mut commits = Vec::new();
    let mut total_bytes = 2_usize;
    let mut cursor_idx = 0_usize;

    while cursor_idx < shas.len() {
        let end = cursor_idx.saturating_add(chunk_size).min(shas.len());
        let chunk = match load_search_chunk_with_fallback(
            repository,
            cwd,
            &shas[cursor_idx..end],
            budget.git_output_limit_bytes,
            cancellation,
        )
        .await
        {
            Ok(chunk) => chunk,
            Err(GitManagerGraphError::Git(err)) if !commits.is_empty() && err.is_output_limit() => {
                break;
            }
            Err(err) => return Err(err),
        };
        let loaded_len = chunk.len();
        for mut entry in chunk {
            if commits.is_empty() {
                fit_first_commit_with_budget(&mut entry, effective_target);
                total_bytes = total_bytes.saturating_add(encoded_entry_bytes(&entry));
                commits.push(entry);
            } else {
                let next_total = total_bytes
                    .saturating_add(1)
                    .saturating_add(encoded_entry_bytes(&entry));
                if next_total > effective_target {
                    return Ok(commits);
                }
                total_bytes = next_total;
                commits.push(entry);
            }
        }
        cursor_idx = cursor_idx.saturating_add(loaded_len);
    }
    Ok(commits)
}

#[derive(Clone, Copy, Debug)]
struct SearchLoadBudget {
    chunk_size: usize,
    page_target_bytes: usize,
    headroom_bytes: usize,
    git_output_limit_bytes: usize,
}

impl Default for SearchLoadBudget {
    fn default() -> Self {
        Self {
            chunk_size: SEARCH_LOAD_CHUNK_SIZE,
            page_target_bytes: COMMIT_PAGE_TARGET_BYTES,
            headroom_bytes: FIRST_COMMIT_HEADROOM_BYTES,
            git_output_limit_bytes: GIT_MANAGER_HISTORY_OUTPUT_LIMIT,
        }
    }
}

pub async fn search_commits(
    repository: &GitRepository,
    cwd: &Path,
    query: &str,
    pinned_tips: Option<&[String]>,
    cursor: Option<&str>,
    limit: usize,
    cancellation: &CancellationToken,
) -> Result<GitManagerSearchCommitsResult, GitManagerGraphError> {
    search_commits_with_cache(
        repository,
        cwd,
        query,
        pinned_tips,
        cursor,
        limit,
        cancellation,
        default_search_snapshot_cache(),
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn search_commits_with_cache(
    repository: &GitRepository,
    cwd: &Path,
    query: &str,
    pinned_tips: Option<&[String]>,
    cursor: Option<&str>,
    limit: usize,
    cancellation: &CancellationToken,
    cache: &SearchSnapshotCache,
) -> Result<GitManagerSearchCommitsResult, GitManagerGraphError> {
    search_commits_with_budget(
        repository,
        cwd,
        query,
        pinned_tips,
        cursor,
        limit,
        cancellation,
        cache,
        SearchLoadBudget::default(),
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn search_commits_with_budget(
    repository: &GitRepository,
    cwd: &Path,
    query: &str,
    pinned_tips: Option<&[String]>,
    cursor: Option<&str>,
    limit: usize,
    cancellation: &CancellationToken,
    cache: &SearchSnapshotCache,
    budget: SearchLoadBudget,
) -> Result<GitManagerSearchCommitsResult, GitManagerGraphError> {
    let query = query.trim();
    if query.is_empty() {
        return Ok(GitManagerSearchCommitsResult {
            commits: Vec::new(),
            next_cursor: None,
            exhausted: true,
        });
    }
    let limit = limit.clamp(1, COMMIT_PAGE_SIZE);
    let repo_canonical_path = repository_key(cwd).await;
    let pinned_tips_key = format_pinned_tips_key(pinned_tips);

    if let Some(token) = cursor {
        if let Some(tips) = pinned_tips
            && tips.iter().any(|tip| !valid_object_id(tip))
        {
            return Err(GitManagerGraphError::TipsUnresolvable);
        }
        let cursor_state = decode_search_cursor(token)?;
        let snapshot_key = SearchSnapshotKey {
            repo_canonical_path,
            query: query.to_owned(),
            pinned_tips_key,
            snapshot_id: cursor_state.snapshot_id.clone(),
        };
        let Some(ordered_shas) = cache.get(&snapshot_key) else {
            return Err(GitManagerGraphError::SearchCursorExpired);
        };
        if cursor_state.offset >= ordered_shas.len() {
            return Err(GitManagerGraphError::InvalidSearchCursor);
        }
        let page_end = cursor_state
            .offset
            .saturating_add(limit)
            .min(ordered_shas.len());
        let commits = load_search_commits_within_budget(
            repository,
            cwd,
            &ordered_shas[cursor_state.offset..page_end],
            budget,
            cancellation,
        )
        .await?;
        let kept = commits.len();
        let next_offset = cursor_state.offset.saturating_add(kept);
        let has_more = next_offset < ordered_shas.len();
        let next_cursor = if has_more && kept > 0 {
            Some(encode_search_cursor(&SearchCursorState {
                snapshot_id: cursor_state.snapshot_id,
                offset: next_offset,
            })?)
        } else {
            None
        };
        return Ok(GitManagerSearchCommitsResult {
            commits,
            next_cursor,
            exhausted: !has_more,
        });
    }

    let all_refs_scope = pinned_tips.is_none() || matches!(pinned_tips, Some([]));
    let (selection, _) = resolve_tip_selection(repository, cwd, pinned_tips, cancellation).await?;
    if selection.pinned_tips.is_empty() && !selection.degraded_to_all_paging {
        return Ok(GitManagerSearchCommitsResult {
            commits: Vec::new(),
            next_cursor: None,
            exhausted: true,
        });
    }

    let grep_args = [
        "--fixed-strings".to_owned(),
        "--regexp-ignore-case".to_owned(),
        format!("--grep={query}"),
    ];
    let author_args = [
        "--fixed-strings".to_owned(),
        "--regexp-ignore-case".to_owned(),
        format!("--author={query}"),
    ];
    let pathspecs = [format!(":(literal){query}")];

    let ctx = SearchContext {
        repository,
        cwd,
        query,
        selection: &selection,
        all_refs_scope,
        cancellation,
    };

    let max_matches = cache.max_matches;
    let (msg_shas, author_shas, path_shas, sha_shas, ref_shas) = tokio::try_join!(
        collect_search_shas(&ctx, &grep_args, &[], false, false, max_matches),
        collect_search_shas(&ctx, &author_args, &[], false, true, max_matches),
        collect_search_shas(&ctx, &[], &pathspecs, true, true, max_matches),
        resolve_sha_prefix_candidates(&ctx),
        resolve_ref_tip_candidates(&ctx),
    )?;

    let mut matched_shas = HashSet::new();
    matched_shas.extend(msg_shas);
    matched_shas.extend(author_shas);
    matched_shas.extend(path_shas);
    matched_shas.extend(sha_shas);
    matched_shas.extend(ref_shas);

    let ordered = order_matched_shas_canonically(&ctx, matched_shas, cache.max_matches).await?;
    if ordered.is_empty() {
        return Ok(GitManagerSearchCommitsResult {
            commits: Vec::new(),
            next_cursor: None,
            exhausted: true,
        });
    }

    let page_end = limit.min(ordered.len());
    let commits = load_search_commits_within_budget(
        repository,
        cwd,
        &ordered[..page_end],
        budget,
        cancellation,
    )
    .await?;
    let kept = commits.len();
    let has_more = kept < ordered.len();
    let next_cursor = if has_more && kept > 0 {
        let snapshot_id = next_snapshot_id();
        let ordered_arc: Arc<[String]> = ordered.into();
        cache.insert(
            SearchSnapshotKey {
                repo_canonical_path,
                query: query.to_owned(),
                pinned_tips_key,
                snapshot_id: snapshot_id.clone(),
            },
            ordered_arc,
        );
        Some(encode_search_cursor(&SearchCursorState {
            snapshot_id,
            offset: kept,
        })?)
    } else {
        None
    };

    Ok(GitManagerSearchCommitsResult {
        commits,
        next_cursor,
        exhausted: !has_more,
    })
}

fn is_compare_ref_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 255
        && name != "@"
        && !name.starts_with(['-', '/'])
        && !name.ends_with(['/', '.'])
        && !name.contains("..")
        && !name.contains("@{")
        && !name.contains("//")
        && !name.chars().any(|character| {
            character.is_control()
                || character.is_whitespace()
                || matches!(character, ' ' | '~' | '^' | ':' | '?' | '*' | '[' | '\\')
        })
        && name
            .split('/')
            .all(|part| !part.is_empty() && !part.starts_with('.') && !part.ends_with(".lock"))
}

pub(crate) fn valid_compare_ref(value: &str) -> bool {
    if value == "HEAD" || valid_object_id(value) {
        return true;
    }
    if let Some(rest) = value
        .strip_prefix("refs/heads/")
        .or_else(|| value.strip_prefix("refs/remotes/"))
        .or_else(|| value.strip_prefix("refs/tags/"))
    {
        return is_compare_ref_name(rest);
    }
    if value.starts_with("refs/") {
        return false;
    }
    is_compare_ref_name(value)
}

pub(crate) async fn resolve_compare_ref(
    repository: &GitRepository,
    cwd: &Path,
    reference: &str,
    cancellation: &CancellationToken,
) -> Result<Option<String>, GitCommandError> {
    let candidates: Vec<String> =
        if valid_object_id(reference) || reference == "HEAD" || reference.starts_with("refs/") {
            vec![reference.to_owned()]
        } else {
            vec![
                format!("refs/heads/{reference}"),
                format!("refs/remotes/{reference}"),
                reference.to_owned(),
            ]
        };
    for candidate in candidates {
        let output = repository
            .git_manager_resolve_merge_tip(cwd, &candidate, cancellation)
            .await?;
        if output.exit_code == 0 {
            let sha = output.stdout.trim();
            if valid_object_id(sha) {
                return Ok(Some(sha.to_owned()));
            }
        }
    }
    Ok(None)
}

fn empty_no_merge_base_result(
    base_tip_sha: Option<String>,
    head_tip_sha: Option<String>,
) -> GitManagerCompareBranchResult {
    GitManagerCompareBranchResult {
        status: GitManagerCompareBranchStatus::NoMergeBase,
        merge_base_sha: None,
        base_tip_sha,
        head_tip_sha,
        ahead_count: 0,
        behind_count: 0,
        ahead_truncated: false,
        behind_truncated: false,
        ahead_commits: Vec::new(),
        behind_commits: Vec::new(),
        files: Vec::new(),
    }
}

fn parse_compare_counts(stdout: &str) -> Result<(u64, u64), GitManagerGraphError> {
    let mut parts = stdout.trim().split('\t');
    let (Some(behind), Some(ahead), None) = (parts.next(), parts.next(), parts.next()) else {
        return Err(GitManagerGraphError::MalformedHistory);
    };
    let behind_count = behind
        .parse::<u64>()
        .map_err(|_| GitManagerGraphError::MalformedHistory)?;
    let ahead_count = ahead
        .parse::<u64>()
        .map_err(|_| GitManagerGraphError::MalformedHistory)?;
    Ok((behind_count, ahead_count))
}

pub async fn compare_branch(
    repository: &GitRepository,
    cwd: &Path,
    base_branch: &str,
    target_branch: &str,
    commit_limit: Option<usize>,
    cancellation: &CancellationToken,
) -> Result<GitManagerCompareBranchResult, GitManagerGraphError> {
    if !valid_compare_ref(base_branch) || !valid_compare_ref(target_branch) {
        return Err(GitManagerGraphError::InvalidCompareRef);
    }
    let limit = commit_limit
        .unwrap_or(MAX_COMPARE_COMMITS)
        .clamp(1, MAX_COMPARE_COMMITS);
    let (base_sha, target_sha) = tokio::try_join!(
        resolve_compare_ref(repository, cwd, base_branch, cancellation),
        resolve_compare_ref(repository, cwd, target_branch, cancellation),
    )?;
    let (Some(base_sha), Some(target_sha)) = (base_sha, target_sha) else {
        if !repository
            .git_manager_has_any_commits(cwd, cancellation)
            .await?
        {
            return Ok(empty_no_merge_base_result(None, None));
        }
        return Err(GitManagerGraphError::CompareBranchNotFound);
    };
    let merge_base_output = repository
        .git_manager_compare_merge_base(cwd, &base_sha, &target_sha, cancellation)
        .await?;
    if merge_base_output.exit_code == 1 {
        return Ok(empty_no_merge_base_result(Some(base_sha), Some(target_sha)));
    }
    if merge_base_output.exit_code != 0 {
        return Err(GitManagerGraphError::MalformedHistory);
    }
    let merge_base_sha = merge_base_output.stdout.trim().to_owned();
    if !valid_object_id(&merge_base_sha) {
        return Err(GitManagerGraphError::MalformedHistory);
    }
    let ahead_range = format!("{base_sha}..{target_sha}");
    let behind_range = format!("{target_sha}..{base_sha}");
    let (counts_output, ahead_output, behind_output, files_output) = tokio::try_join!(
        repository.git_manager_merge_ahead_behind(cwd, &base_sha, &target_sha, cancellation),
        repository.git_manager_compare_log(cwd, &ahead_range, limit, cancellation),
        repository.git_manager_compare_log(cwd, &behind_range, limit, cancellation),
        repository.git_manager_compare_files(cwd, &base_sha, &target_sha, cancellation),
    )?;
    let (behind_count, ahead_count) = parse_compare_counts(&counts_output.stdout)?;
    let ahead_commits = parse_log_records(&ahead_output.stdout)?;
    let behind_commits = parse_log_records(&behind_output.stdout)?;
    let ahead_truncated = ahead_count > ahead_commits.len() as u64;
    let behind_truncated = behind_count > behind_commits.len() as u64;
    let files = parse_stash_file_list(&files_output.stdout);
    Ok(GitManagerCompareBranchResult {
        status: GitManagerCompareBranchStatus::Ok,
        merge_base_sha: Some(merge_base_sha),
        base_tip_sha: Some(base_sha),
        head_tip_sha: Some(target_sha),
        ahead_count,
        behind_count,
        ahead_truncated,
        behind_truncated,
        ahead_commits,
        behind_commits,
        files,
    })
}

fn select_paging_tips(resolved: Vec<(String, String)>) -> PagingTipSelection {
    if resolved.len() > MAX_PINNED_TIPS {
        return PagingTipSelection {
            pinned_tips: Vec::new(),
            degraded_to_all_paging: true,
        };
    }
    let mut seen = HashSet::new();
    let pinned_tips = resolved
        .into_iter()
        .map(|(_, sha)| sha)
        .filter(|sha| seen.insert(sha.clone()))
        .collect();
    PagingTipSelection {
        pinned_tips,
        degraded_to_all_paging: false,
    }
}

fn valid_object_id(value: &str) -> bool {
    matches!(value.len(), 40 | 64) && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn truncate_utf8(value: &str, limit: usize) -> String {
    if value.len() <= limit {
        return value.to_owned();
    }
    let mut end = limit;
    while !value.is_char_boundary(end) {
        end -= 1;
    }
    value[..end].to_owned()
}

#[cfg(test)]
mod tests {
    use std::{fs, path::Path, process::Command};

    use tempfile::TempDir;
    use tokio_util::sync::CancellationToken;

    use super::*;
    use crate::git::GitRepository;

    fn git(cwd: &Path, args: &[&str]) {
        let output = Command::new("git")
            .args(args)
            .current_dir(cwd)
            .output()
            .expect("git test fixture starts");
        assert!(
            output.status.success(),
            "git fixture command failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    fn repository_with_one_commit() -> TempDir {
        let repository = TempDir::new().expect("temporary repository");
        git(repository.path(), &["init", "-q", "-b", "main"]);
        git(
            repository.path(),
            &["config", "user.name", "Git Manager Test"],
        );
        git(
            repository.path(),
            &["config", "user.email", "git-manager@example.test"],
        );
        fs::write(repository.path().join("README.md"), "first\n").expect("fixture file");
        git(repository.path(), &["add", "README.md"]);
        git(repository.path(), &["commit", "-q", "-m", "first"]);
        repository
    }

    fn git_stdout(cwd: &Path, args: &[&str]) -> String {
        let output = Command::new("git")
            .args(args)
            .current_dir(cwd)
            .output()
            .expect("git test fixture starts");
        assert!(output.status.success(), "git fixture command failed");
        String::from_utf8(output.stdout).expect("UTF-8 git output")
    }

    #[test]
    fn parses_a_nul_delimited_log_record_into_a_commit_entry() {
        let record = "abc1234def\u{1f}abc1234\u{1f}Subject line\u{1f}Body\u{1f}\
Ann Author\u{1f}ann@example.test\u{1f}1735689600\u{1f}\
Cara Committer\u{1f}cara@example.test\u{1f}1735689660\u{1f}\
parent1 parent2\u{1f}HEAD -> main, origin/main";
        let entry = parse_commit_record(record).expect("record parses");
        assert_eq!(entry.short_sha, "abc1234");
        assert_eq!(entry.parents, vec!["parent1", "parent2"]);
        assert_eq!(entry.decorations, vec!["HEAD -> main", "origin/main"]);
    }

    #[test]
    fn parses_changed_file_names_from_the_same_log_record() {
        let record = "abc1234def\u{1f}abc1234\u{1f}Subject line\u{1f}Body\u{1f}\
Ann Author\u{1f}ann@example.test\u{1f}1735689600\u{1f}\
Cara Committer\u{1f}cara@example.test\u{1f}1735689660\u{1f}\
parent1\u{1f}HEAD -> main\0\nfirst.txt\0nested/second.txt\0";
        let entry = parse_log_record(record).expect("record parses");
        assert_eq!(entry.decorations, vec!["HEAD -> main"]);
        assert_eq!(entry.changed_files, vec!["first.txt", "nested/second.txt"]);
    }

    #[tokio::test]
    async fn offset_past_the_pinned_history_is_exhausted() {
        let repository = repository_with_one_commit();
        let page = page(
            &GitRepository::default(),
            repository.path(),
            None,
            1,
            100,
            true,
            &CancellationToken::new(),
        )
        .await
        .expect("history page");

        assert!(page.commits.is_empty());
        assert!(page.exhausted);
        assert_eq!(page.next_offset, None);
    }

    #[tokio::test]
    async fn an_unresolvable_pinned_tip_requests_a_full_reset() {
        let repository = repository_with_one_commit();
        let missing = "0000000000000000000000000000000000000000".to_owned();
        let error = page(
            &GitRepository::default(),
            repository.path(),
            Some(&[missing]),
            0,
            100,
            true,
            &CancellationToken::new(),
        )
        .await
        .expect_err("missing tip is distinguishable");

        assert!(matches!(error, GitManagerGraphError::TipsUnresolvable));
    }

    #[test]
    fn repositories_above_the_tip_cap_degrade_explicitly() {
        let tips = (0..=MAX_PINNED_TIPS)
            .map(|index| {
                (
                    format!("refs/heads/branch-{index}"),
                    format!("{index:040x}"),
                )
            })
            .collect();
        let selection = select_paging_tips(tips);

        assert!(selection.degraded_to_all_paging);
        assert!(selection.pinned_tips.is_empty());
    }

    #[tokio::test]
    async fn pinned_second_page_is_stable_after_a_new_commit() {
        let repository = repository_with_one_commit();
        for message in ["second", "third"] {
            git(
                repository.path(),
                &["commit", "-q", "--allow-empty", "-m", message],
            );
        }
        let expected_second = git_stdout(repository.path(), &["rev-parse", "HEAD^"])
            .trim()
            .to_owned();
        let git_repository = GitRepository::default();
        let first = page(
            &git_repository,
            repository.path(),
            None,
            0,
            1,
            true,
            &CancellationToken::new(),
        )
        .await
        .expect("first history page");
        git(
            repository.path(),
            &["commit", "-q", "--allow-empty", "-m", "concurrent"],
        );
        let second = page(
            &git_repository,
            repository.path(),
            Some(&first.pinned_tips),
            1,
            1,
            true,
            &CancellationToken::new(),
        )
        .await
        .expect("second history page");

        assert_eq!(second.commits[0].sha, expected_second);
    }

    fn entry_with_body(bytes: usize) -> GitManagerCommitEntry {
        GitManagerCommitEntry {
            sha: "a".repeat(40),
            short_sha: "a".repeat(7),
            parents: Vec::new(),
            decorations: Vec::new(),
            subject: "subject".to_owned(),
            body: "b".repeat(bytes),
            author_name: "Ann".to_owned(),
            author_email: "ann@example.test".to_owned(),
            authored_at_ms: 0,
            committer_name: "Cara".to_owned(),
            committer_email: "cara@example.test".to_owned(),
            committed_at_ms: 0,
            changed_files: Vec::new(),
            changed_files_omitted: 0,
        }
    }

    #[test]
    fn pages_keep_commits_up_to_the_byte_target_and_at_least_one() {
        let large: Vec<_> = (0..10).map(|_| entry_with_body(300 * 1024)).collect();
        assert_eq!(commits_within_target(&large, COMMIT_PAGE_TARGET_BYTES), 3);
        let huge = vec![entry_with_body(5 * 1024 * 1024), entry_with_body(10)];
        assert_eq!(commits_within_target(&huge, COMMIT_PAGE_TARGET_BYTES), 1);
        let small: Vec<_> = (0..100).map(|_| entry_with_body(100)).collect();
        assert_eq!(commits_within_target(&small, COMMIT_PAGE_TARGET_BYTES), 100);
    }

    /// After a cut first commit, the rest of the page shares its budget, so the whole page with
    /// its wrapper stays within the target (#390 review).
    #[test]
    fn a_page_after_a_cut_first_commit_stays_within_the_target() {
        let mut first = entry_with_body(0);
        first.changed_files = (0..27_000)
            .map(|index| format!("generated/path/{index:05}/file-name.txt"))
            .collect();
        // Whole, it fits 1 MiB alone but not the 960 KiB a cut leaves, as in the review.
        let whole = encoded_entry_bytes(&first);
        assert!(whole > COMMIT_PAGE_TARGET_BYTES - FIRST_COMMIT_HEADROOM_BYTES);
        assert!(whole < COMMIT_PAGE_TARGET_BYTES);
        let mut alone = first.clone();
        assert!(fit_first_commit(&mut alone, COMMIT_PAGE_TARGET_BYTES));
        let first_bytes = encoded_entry_bytes(&alone);
        // A second commit that would just fit the full target after the cut first one.
        let base = encoded_entry_bytes(&entry_with_body(0));
        let room = COMMIT_PAGE_TARGET_BYTES - 2 - first_bytes - 1 - 20;
        let second = entry_with_body(room - base);
        assert_eq!(encoded_entry_bytes(&second), room);
        let mut commits = vec![first, second];
        let kept = fit_page(&mut commits, true);
        let page = GitManagerCommitPage {
            generation: 1,
            pinned_tips: vec!["c".repeat(40)],
            commits: commits[..kept].to_vec(),
            next_offset: Some(kept),
            exhausted: false,
            degraded_to_all_paging: false,
        };
        let bytes = serde_json::to_vec(&page).expect("page JSON").len();
        assert!(bytes <= COMMIT_PAGE_TARGET_BYTES, "{bytes} bytes");
    }

    /// With the flag the page keeps the headroom for its wrapper even when no commit needs a
    /// cut: two commits that each fit leave the serialized page within the target.
    #[test]
    fn an_opted_in_page_without_a_cut_stays_within_the_target() {
        let base = encoded_entry_bytes(&entry_with_body(0));
        let half = entry_with_body(524_284 - base);
        assert_eq!(encoded_entry_bytes(&half), 524_284);
        let mut commits = vec![half.clone(), half];
        let kept = fit_page(&mut commits, true);
        let page = GitManagerCommitPage {
            generation: 1,
            pinned_tips: vec!["c".repeat(40)],
            commits: commits[..kept].to_vec(),
            next_offset: Some(kept),
            exhausted: false,
            degraded_to_all_paging: false,
        };
        let bytes = serde_json::to_vec(&page).expect("page JSON").len();
        assert!(bytes <= COMMIT_PAGE_TARGET_BYTES, "{bytes} bytes");
        // A client without the flag keeps the base behaviour: both commits, the full target.
        let mut base_commits = vec![entry_with_body(524_284 - base); 2];
        assert_eq!(fit_page(&mut base_commits, false), 2);
    }

    /// Fitting a commit with 20,000 decorations measures a bounded number of bytes instead of
    /// re-encoding the entry once per dropped decoration (#390 review).
    #[test]
    fn fitting_a_heavily_decorated_commit_measures_a_bounded_number_of_bytes() {
        let mut entry = entry_with_body(0);
        entry.decorations = (0..20_000)
            .map(|index| format!("tag: refs/tags/release-{index:05}-{}", "x".repeat(50)))
            .collect();
        assert!(encoded_entry_bytes(&entry) > COMMIT_PAGE_TARGET_BYTES);
        FIT_BYTES_MEASURED.with(|measured| measured.set(0));
        fit_first_commit(&mut entry, COMMIT_PAGE_TARGET_BYTES);
        let measured = FIT_BYTES_MEASURED.with(std::cell::Cell::get);
        assert!(measured < 64 * 1024 * 1024, "measured {measured} bytes");
        assert!(
            encoded_entry_bytes(&entry) <= COMMIT_PAGE_TARGET_BYTES - FIRST_COMMIT_HEADROOM_BYTES
        );
    }

    /// Text that only fits after escaping is cut too, and the SHA and parents stay (#390).
    #[test]
    fn a_first_commit_over_the_target_without_files_cuts_its_text() {
        let mut entry = entry_with_body(0);
        entry.body = "\u{0001}".repeat(COMMIT_TEXT_LIMIT);
        entry.subject = "\u{0001}".repeat(COMMIT_TEXT_LIMIT);
        entry.parents = vec!["b".repeat(40)];
        assert!(encoded_entry_bytes(&entry) > COMMIT_PAGE_TARGET_BYTES);
        let sha = entry.sha.clone();
        fit_first_commit(&mut entry, COMMIT_PAGE_TARGET_BYTES);
        let bytes = serde_json::to_vec(std::slice::from_ref(&entry))
            .expect("page JSON")
            .len();
        assert!(bytes <= COMMIT_PAGE_TARGET_BYTES, "{bytes} bytes");
        assert_eq!(entry.sha, sha);
        assert_eq!(entry.parents, vec!["b".repeat(40)]);
        assert_eq!(entry.changed_files_omitted, 0);
        // A commit within the target is left as it was.
        let small = entry_with_body(100);
        let mut fitted = small.clone();
        fit_first_commit(&mut fitted, COMMIT_PAGE_TARGET_BYTES);
        assert_eq!(fitted, small);
    }

    #[test]
    fn history_budget_counts_json_escaping_instead_of_raw_string_lengths() {
        let mut entry = entry_with_body(0);
        entry.body = "\u{0001}".repeat(80 * 1024);
        entry.subject = "\\\"\\".repeat(1024);
        let encoded = serde_json::to_vec(&entry).expect("entry JSON").len();
        assert!(
            encoded > entry.body.len() * 5,
            "control characters expand in JSON"
        );
        let entries = vec![entry.clone(), entry.clone(), entry];
        let kept = commits_within_target(&entries, COMMIT_PAGE_TARGET_BYTES);
        assert_eq!(kept, 2);
        let bytes = serde_json::to_vec(&entries[..kept])
            .expect("page JSON")
            .len();
        assert!(bytes <= COMMIT_PAGE_TARGET_BYTES);
        assert!(serde_json::to_vec(&entries).expect("all JSON").len() > COMMIT_PAGE_TARGET_BYTES);
    }

    /// Forty commits of varied sizes; commit 23 alone is larger than a page.
    /// Every fifth subject holds characters that JSON escapes, and some
    /// commits list changed files.
    fn boundary_fixture() -> Vec<GitManagerCommitEntry> {
        (0..40)
            .map(|index| {
                let body = if index == 23 {
                    10_000
                } else {
                    173 * (index % 7) + 59 * (index % 4)
                };
                let mut entry = entry_with_body(body);
                entry.sha = format!("{index:040x}");
                if index % 5 == 0 {
                    entry.subject = "tab\t\"quote\" back\\slash \u{1}".repeat(index / 5 + 1);
                }
                entry.changed_files = (0..index % 4)
                    .map(|file| format!("src/{index}/{file}.rs"))
                    .collect();
                entry
            })
            .collect()
    }

    #[test]
    fn page_boundaries_on_a_fixture_are_the_longest_prefix_that_fits() {
        let commits = boundary_fixture();
        let encoded = |entries: &[GitManagerCommitEntry]| {
            serde_json::to_vec(entries).expect("page JSON").len()
        };
        // Five commits fill this target exactly, so the fifth stays; one
        // byte less and it moves to the next page.
        let target = encoded(&commits[..5]);
        assert_eq!(commits_within_target(&commits, target), 5);
        assert_eq!(commits_within_target(&commits, target - 1), 4);

        let mut pages = Vec::new();
        let mut rest = commits.as_slice();
        while !rest.is_empty() {
            let kept = commits_within_target(rest, target);
            assert!(
                kept == 1 || encoded(&rest[..kept]) <= target,
                "page {} is over the target",
                pages.len()
            );
            if kept < rest.len() {
                assert!(
                    encoded(&rest[..=kept]) > target,
                    "page {} had room for one more commit",
                    pages.len()
                );
            }
            pages.push(kept);
            rest = &rest[kept..];
        }
        // Commit 22 cannot share a page with commit 23, and commit 23 fills
        // a page on its own.
        assert_eq!(pages, vec![5, 3, 4, 3, 4, 3, 1, 1, 3, 4, 3, 4, 2]);
    }

    /// A first commit whose changed files alone pass the page target still fits it, and says how
    /// many files it leaves out (#390).
    #[tokio::test]
    async fn a_first_commit_with_a_huge_file_list_stays_within_the_page_target() {
        let repository = repository_with_one_commit();
        const FILES: usize = 8_000;
        // The paths go straight into the index, so no file on disk meets a path length limit.
        let blob = git_stdout(repository.path(), &["hash-object", "-w", "README.md"]);
        let index_info = (0..FILES)
            .map(|index| {
                format!(
                    "100644 {} 0\tgenerated/module-{:03}/{}file-{index:05}.txt\n",
                    blob.trim(),
                    index / 100,
                    "nested-directory-name/".repeat(24)
                )
            })
            .collect::<String>();
        let mut update = Command::new("git")
            .args(["update-index", "--index-info"])
            .current_dir(repository.path())
            .stdin(std::process::Stdio::piped())
            .spawn()
            .expect("git update-index starts");
        std::io::Write::write_all(
            update.stdin.as_mut().expect("update-index stdin"),
            index_info.as_bytes(),
        )
        .expect("index info written");
        assert!(update.wait().expect("update-index ends").success());
        git(repository.path(), &["commit", "-q", "-m", "many files"]);
        // A client that does not ask for a fitted first commit gets it whole, as before.
        let whole = page(
            &GitRepository::default(),
            repository.path(),
            None,
            0,
            COMMIT_PAGE_SIZE,
            false,
            &CancellationToken::new(),
        )
        .await
        .expect("whole history page");
        assert_eq!(whole.commits[0].changed_files.len(), FILES);
        assert_eq!(whole.commits[0].changed_files_omitted, 0);
        let first = page(
            &GitRepository::default(),
            repository.path(),
            None,
            0,
            COMMIT_PAGE_SIZE,
            true,
            &CancellationToken::new(),
        )
        .await
        .expect("first history page");
        let commits_bytes = serde_json::to_vec(&first.commits).expect("page JSON").len();
        let page_bytes = serde_json::to_vec(&first).expect("page JSON").len();
        let listed = first.commits[0].changed_files.len();
        eprintln!(
            "getCommits first page: {} commits, commits {commits_bytes} bytes, page {page_bytes} bytes, {listed} of {FILES} files listed",
            first.commits.len()
        );
        assert!(
            commits_bytes <= COMMIT_PAGE_TARGET_BYTES,
            "{commits_bytes} bytes"
        );
        assert!(page_bytes <= COMMIT_PAGE_TARGET_BYTES, "{page_bytes} bytes");
        assert_eq!(listed + first.commits[0].changed_files_omitted, FILES);
        assert!(first.commits[0].changed_files_omitted > 0);
        assert!(listed > 0, "the files that fit stay listed");
    }

    #[tokio::test]
    async fn a_page_of_large_commits_stops_near_one_mebibyte_and_pages_on() {
        let repository = repository_with_one_commit();
        for index in 0..14 {
            fs::write(repository.path().join("counter.txt"), format!("{index}\n"))
                .expect("fixture file");
            git(repository.path(), &["add", "counter.txt"]);
            let message = repository.path().join("message.txt");
            fs::write(
                &message,
                format!("large {index}\n\n{}", "b".repeat(90 * 1024)),
            )
            .expect("commit message");
            git(
                repository.path(),
                &["commit", "-q", "-F", message.to_str().expect("utf-8 path")],
            );
        }
        let first = page(
            &GitRepository::default(),
            repository.path(),
            None,
            0,
            COMMIT_PAGE_SIZE,
            true,
            &CancellationToken::new(),
        )
        .await
        .expect("first history page");
        // The client opted in, so the page keeps the wrapper's headroom: 960 KiB.
        assert_eq!(first.commits.len(), 10, "ten 90 KiB commits fit 960 KiB");
        assert_eq!(first.next_offset, Some(10));
        assert!(!first.exhausted);
        let second = page(
            &GitRepository::default(),
            repository.path(),
            Some(first.pinned_tips.as_slice()),
            10,
            COMMIT_PAGE_SIZE,
            true,
            &CancellationToken::new(),
        )
        .await
        .expect("second history page");
        assert_eq!(
            second.commits.len(),
            5,
            "four large commits and the first one"
        );
        assert!(second.exhausted);
    }

    fn git_with_dates(cwd: &Path, args: &[&str], timestamp: u64) {
        let timestamp_str = timestamp.to_string();
        let output = Command::new("git")
            .args(args)
            .env("GIT_AUTHOR_DATE", format!("{timestamp_str} +0000"))
            .env("GIT_COMMITTER_DATE", format!("{timestamp_str} +0000"))
            .current_dir(cwd)
            .output()
            .expect("git test fixture starts");
        assert!(
            output.status.success(),
            "git fixture command failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[tokio::test]
    async fn git_manager_log_page_uses_date_order_under_clock_skew() {
        let repository = TempDir::new().expect("temporary repository");
        git(repository.path(), &["init", "-q", "-b", "main"]);
        git(
            repository.path(),
            &["config", "user.name", "Git Manager Test"],
        );
        git(
            repository.path(),
            &["config", "user.email", "git-manager@example.test"],
        );
        fs::write(repository.path().join("README.md"), "parent\n").expect("fixture file");
        git(repository.path(), &["add", "README.md"]);
        git_with_dates(
            repository.path(),
            &["commit", "-q", "-m", "parent newer clock"],
            1_700_002_000,
        );
        let parent_sha = git_stdout(repository.path(), &["rev-parse", "HEAD"])
            .trim()
            .to_owned();

        git_with_dates(
            repository.path(),
            &["commit", "-q", "--allow-empty", "-m", "child older clock"],
            1_700_000_500,
        );
        let child_sha = git_stdout(repository.path(), &["rev-parse", "HEAD"])
            .trim()
            .to_owned();

        let result = page(
            &GitRepository::default(),
            repository.path(),
            None,
            0,
            100,
            true,
            &CancellationToken::new(),
        )
        .await
        .expect("history page");

        let shas: Vec<&str> = result.commits.iter().map(|c| c.sha.as_str()).collect();
        assert_eq!(shas, vec![child_sha.as_str(), parent_sha.as_str()]);
    }

    #[tokio::test]
    async fn unborn_and_detached_head_repos_page_and_search_cleanly() {
        let unborn = TempDir::new().expect("unborn repository");
        git(unborn.path(), &["init", "-q", "-b", "main"]);
        let git_repository = GitRepository::default();

        let unborn_page = page(
            &git_repository,
            unborn.path(),
            None,
            0,
            100,
            true,
            &CancellationToken::new(),
        )
        .await
        .expect("unborn page");
        assert!(unborn_page.commits.is_empty());
        assert!(unborn_page.exhausted);
        assert_eq!(unborn_page.next_offset, None);

        let unborn_search = search_commits(
            &git_repository,
            unborn.path(),
            "anything",
            None,
            None,
            100,
            &CancellationToken::new(),
        )
        .await
        .expect("unborn search");
        assert!(unborn_search.commits.is_empty());
        assert!(unborn_search.exhausted);
        assert_eq!(unborn_search.next_cursor, None);

        let detached = repository_with_one_commit();
        git(detached.path(), &["checkout", "-q", "--detach", "HEAD"]);
        git(detached.path(), &["branch", "-D", "main"]);
        git(
            detached.path(),
            &["commit", "-q", "--allow-empty", "-m", "detached needle"],
        );
        let head_sha = git_stdout(detached.path(), &["rev-parse", "HEAD"])
            .trim()
            .to_owned();

        let detached_page = page(
            &git_repository,
            detached.path(),
            Some(std::slice::from_ref(&head_sha)),
            0,
            100,
            true,
            &CancellationToken::new(),
        )
        .await
        .expect("detached page");
        assert_eq!(detached_page.commits.len(), 2);
        assert_eq!(detached_page.commits[0].sha, head_sha);

        let detached_search = search_commits(
            &git_repository,
            detached.path(),
            "needle",
            Some(std::slice::from_ref(&head_sha)),
            None,
            100,
            &CancellationToken::new(),
        )
        .await
        .expect("detached search");
        assert_eq!(
            detached_search
                .commits
                .iter()
                .map(|c| c.sha.as_str())
                .collect::<Vec<_>>(),
            vec![head_sha.as_str()]
        );
    }

    #[tokio::test]
    async fn search_commits_matches_or_union_and_neutralizes_pathspec_magic() {
        let repository = repository_with_one_commit();
        let git_repository = GitRepository::default();

        git_with_dates(
            repository.path(),
            &[
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                "fix needle-query bug",
            ],
            1_700_001_000,
        );
        let msg_sha = git_stdout(repository.path(), &["rev-parse", "HEAD"])
            .trim()
            .to_owned();

        git_with_dates(
            repository.path(),
            &[
                "-c",
                "user.name=Needle-Query Author",
                "-c",
                "user.email=author@example.test",
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                "unrelated subject",
            ],
            1_700_001_100,
        );
        let author_sha = git_stdout(repository.path(), &["rev-parse", "HEAD"])
            .trim()
            .to_owned();

        fs::create_dir_all(repository.path().join("needle-query")).expect("needle-query dir");
        fs::write(repository.path().join("needle-query/file.txt"), "data\n").expect("path file");
        git(repository.path(), &["add", "needle-query/file.txt"]);
        git_with_dates(
            repository.path(),
            &["commit", "-q", "-m", "add tracked artifact"],
            1_700_001_200,
        );
        let path_sha = git_stdout(repository.path(), &["rev-parse", "HEAD"])
            .trim()
            .to_owned();

        git(
            repository.path(),
            &["checkout", "-q", "-b", "needle-query-branch", "HEAD~2"],
        );
        git_with_dates(
            repository.path(),
            &["commit", "-q", "--allow-empty", "-m", "branch tip commit"],
            1_700_001_300,
        );
        let ref_tip_sha = git_stdout(repository.path(), &["rev-parse", "HEAD"])
            .trim()
            .to_owned();

        git(repository.path(), &["checkout", "-q", "main"]);
        git_with_dates(
            repository.path(),
            &[
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                "completely different",
            ],
            1_700_001_400,
        );
        let sha_target = git_stdout(repository.path(), &["rev-parse", "HEAD"])
            .trim()
            .to_owned();

        let or_union = search_commits(
            &git_repository,
            repository.path(),
            "needle-query",
            None,
            None,
            100,
            &CancellationToken::new(),
        )
        .await
        .expect("OR union search");
        let shas: Vec<&str> = or_union.commits.iter().map(|c| c.sha.as_str()).collect();
        assert_eq!(
            shas,
            vec![
                ref_tip_sha.as_str(),
                path_sha.as_str(),
                author_sha.as_str(),
                msg_sha.as_str(),
            ]
        );

        let by_path = search_commits(
            &git_repository,
            repository.path(),
            "needle-query/file.txt",
            None,
            None,
            100,
            &CancellationToken::new(),
        )
        .await
        .expect("exact path search");
        assert_eq!(
            by_path
                .commits
                .iter()
                .map(|c| c.sha.as_str())
                .collect::<Vec<_>>(),
            vec![path_sha.as_str()]
        );

        let by_short_sha = search_commits(
            &git_repository,
            repository.path(),
            &sha_target[..7],
            None,
            None,
            100,
            &CancellationToken::new(),
        )
        .await
        .expect("short sha search");
        assert_eq!(
            by_short_sha
                .commits
                .iter()
                .map(|c| c.sha.as_str())
                .collect::<Vec<_>>(),
            vec![sha_target.as_str()]
        );

        // Pathspec magic such as `:(exclude)README.md` or `*` must be neutralized via `:(literal)`.
        for magic_query in [":(exclude)README.md", "*"] {
            let magic = search_commits(
                &git_repository,
                repository.path(),
                magic_query,
                None,
                None,
                100,
                &CancellationToken::new(),
            )
            .await
            .expect("neutralized pathspec magic search");
            assert!(
                magic.commits.is_empty(),
                "pathspec magic {magic_query:?} should not match non-literal commits"
            );
        }

        // Scoped search respects pinnedTips.
        let scoped = search_commits(
            &git_repository,
            repository.path(),
            "needle-query",
            Some(std::slice::from_ref(&sha_target)),
            None,
            100,
            &CancellationToken::new(),
        )
        .await
        .expect("scoped search");
        let scoped_shas: Vec<&str> = scoped.commits.iter().map(|c| c.sha.as_str()).collect();
        assert_eq!(
            scoped_shas,
            vec![path_sha.as_str(), author_sha.as_str(), msg_sha.as_str()]
        );
    }

    #[tokio::test]
    async fn search_commits_deduplicates_across_page_boundaries_and_merges_in_date_order() {
        let repository = TempDir::new().expect("temporary repository");
        git(repository.path(), &["init", "-q", "-b", "main"]);
        git(
            repository.path(),
            &["config", "user.name", "Git Manager Test"],
        );
        git(
            repository.path(),
            &["config", "user.email", "git-manager@example.test"],
        );

        // Commit 1 (`c_mid`): matches BOTH grep and author, newer timestamp.
        fs::write(repository.path().join("a.txt"), "1\n").expect("fixture file");
        git(repository.path(), &["add", "a.txt"]);
        git_with_dates(
            repository.path(),
            &[
                "-c",
                "user.name=Overlap Author",
                "-c",
                "user.email=overlap@example.test",
                "commit",
                "-q",
                "-m",
                "overlap match",
            ],
            1_700_002_000,
        );
        let mid_sha = git_stdout(repository.path(), &["rev-parse", "HEAD"])
            .trim()
            .to_owned();

        // Commit 2: intermediate commit matching neither query, breaking direct parent link.
        git_with_dates(
            repository.path(),
            &[
                "-c",
                "user.name=Someone Else",
                "-c",
                "user.email=else@example.test",
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                "unrelated bridge",
            ],
            1_700_003_000,
        );

        // Commit 3 (`c_skew_child`): matches author only, older timestamp than c_mid (clock skew),
        // so `git log --date-order --author=Overlap` places c_skew_child BEFORE c_mid.
        git_with_dates(
            repository.path(),
            &[
                "-c",
                "user.name=Overlap Author",
                "-c",
                "user.email=overlap@example.test",
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                "skewed child",
            ],
            1_700_001_000,
        );
        let skew_child_sha = git_stdout(repository.path(), &["rev-parse", "HEAD"])
            .trim()
            .to_owned();

        let git_repository = GitRepository::default();
        let mut cursor: Option<String> = None;
        let mut collected = Vec::new();
        for _ in 0..5 {
            let result = search_commits(
                &git_repository,
                repository.path(),
                "overlap",
                None,
                cursor.as_deref(),
                1,
                &CancellationToken::new(),
            )
            .await
            .expect("paged search");
            collected.extend(result.commits.into_iter().map(|c| c.sha));
            if result.exhausted {
                assert_eq!(result.next_cursor, None);
                break;
            }
            cursor = result.next_cursor;
            assert!(cursor.is_some());
        }

        let unique: HashSet<&str> = collected.iter().map(String::as_str).collect();
        assert_eq!(
            unique.len(),
            collected.len(),
            "cross-page search emitted duplicate commits: {collected:?}"
        );
        assert_eq!(
            collected,
            vec![skew_child_sha, mid_sha],
            "cross-page search must preserve canonical --date-order child-before-parent ordering"
        );
    }

    #[tokio::test]
    async fn search_commits_cursor_is_bounded_survives_branch_deletion_and_rejects_expired_cursors()
    {
        let repository = repository_with_one_commit();
        let git_repository = GitRepository::default();

        git_with_dates(
            repository.path(),
            &["commit", "-q", "--allow-empty", "-m", "needle second match"],
            1_700_001_000,
        );
        let match_two_sha = git_stdout(repository.path(), &["rev-parse", "HEAD"])
            .trim()
            .to_owned();

        git(repository.path(), &["checkout", "-q", "-b", "topic"]);
        git_with_dates(
            repository.path(),
            &["commit", "-q", "--allow-empty", "-m", "needle first match"],
            1_700_002_000,
        );
        let match_one_sha = git_stdout(repository.path(), &["rev-parse", "HEAD"])
            .trim()
            .to_owned();
        git(repository.path(), &["checkout", "-q", "main"]);

        let first = search_commits(
            &git_repository,
            repository.path(),
            "needle",
            None,
            None,
            1,
            &CancellationToken::new(),
        )
        .await
        .expect("page 1");
        assert_eq!(
            first
                .commits
                .iter()
                .map(|c| c.sha.as_str())
                .collect::<Vec<_>>(),
            vec![match_one_sha.as_str()]
        );
        assert!(!first.exhausted);
        let cursor = first.next_cursor.expect("page 1 cursor");
        assert!(
            cursor.len() < 256,
            "search cursor must stay bounded under 256 bytes, got {} bytes",
            cursor.len()
        );

        // Verify LRU eviction at capacity 16 evicts the oldest snapshot cleanly while both matches exist.
        let bounded_cache = SearchSnapshotCache::new(MAX_SEARCH_SNAPSHOT_ENTRIES);
        let first_evictable = search_commits_with_cache(
            &git_repository,
            repository.path(),
            "needle",
            None,
            None,
            1,
            &CancellationToken::new(),
            &bounded_cache,
        )
        .await
        .expect("seeded snapshot");
        let evicted_cursor = first_evictable.next_cursor.expect("evictable cursor");
        for n in 0..MAX_SEARCH_SNAPSHOT_ENTRIES {
            let key = SearchSnapshotKey {
                repo_canonical_path: repository_key(repository.path()).await,
                query: format!("evict-{n}"),
                pinned_tips_key: "default".to_owned(),
                snapshot_id: format!("snap-{n}"),
            };
            bounded_cache.insert(key, Arc::from([match_two_sha.clone()]));
        }
        let evicted_err = search_commits_with_cache(
            &git_repository,
            repository.path(),
            "needle",
            None,
            Some(&evicted_cursor),
            1,
            &CancellationToken::new(),
            &bounded_cache,
        )
        .await
        .expect_err("evicted snapshot cursor must return SearchCursorExpired");
        assert!(matches!(
            evicted_err,
            GitManagerGraphError::SearchCursorExpired
        ));

        // Delete the sole branch reaching match 1 between page 1 and page 2.
        git(repository.path(), &["branch", "-D", "topic"]);

        let second = search_commits(
            &git_repository,
            repository.path(),
            "needle",
            None,
            Some(&cursor),
            1,
            &CancellationToken::new(),
        )
        .await
        .expect("page 2 after branch deletion");
        assert_eq!(
            second
                .commits
                .iter()
                .map(|c| c.sha.as_str())
                .collect::<Vec<_>>(),
            vec![match_two_sha.as_str()]
        );
        assert!(second.exhausted);
        assert_eq!(second.next_cursor, None);

        // Unknown snapshot cursor must return an explicit expired error instead of skipping.
        let unknown_cursor =
            URL_SAFE_NO_PAD.encode(br#"{"snapshotId":"missing-snapshot","offset":1}"#);
        let expired = search_commits(
            &git_repository,
            repository.path(),
            "needle",
            None,
            Some(&unknown_cursor),
            1,
            &CancellationToken::new(),
        )
        .await
        .expect_err("unknown cursor must fail explicitly");
        assert!(
            matches!(expired, GitManagerGraphError::SearchCursorExpired),
            "expected SearchCursorExpired, got: {expired}"
        );
    }

    #[tokio::test]
    async fn search_commits_returns_all_matching_ref_tips_past_two_hundred() {
        let repository = repository_with_one_commit();
        let git_repository = GitRepository::default();
        let tree = git_stdout(repository.path(), &["rev-parse", "HEAD^{tree}"])
            .trim()
            .to_owned();
        let base_sha = git_stdout(repository.path(), &["rev-parse", "HEAD"])
            .trim()
            .to_owned();

        let mut update_refs = String::new();
        let mut expected_tips = HashSet::new();
        for index in 1..=201 {
            let output = Command::new("git")
                .args([
                    "commit-tree",
                    &tree,
                    "-p",
                    &base_sha,
                    "-m",
                    &format!("branch tip {index:03}"),
                ])
                .env("GIT_AUTHOR_NAME", "Git Manager Test")
                .env("GIT_AUTHOR_EMAIL", "git-manager@example.test")
                .env("GIT_COMMITTER_NAME", "Git Manager Test")
                .env("GIT_COMMITTER_EMAIL", "git-manager@example.test")
                .env(
                    "GIT_AUTHOR_DATE",
                    format!("{} +0000", 1_700_000_000 + index),
                )
                .env(
                    "GIT_COMMITTER_DATE",
                    format!("{} +0000", 1_700_000_000 + index),
                )
                .current_dir(repository.path())
                .output()
                .expect("commit-tree starts");
            assert!(output.status.success(), "commit-tree failed");
            let sha = String::from_utf8(output.stdout)
                .expect("utf8 sha")
                .trim()
                .to_owned();
            expected_tips.insert(sha.clone());
            update_refs.push_str(&format!("create refs/heads/topic-{index:03} {sha}\n"));
        }
        let mut updater = Command::new("git")
            .args(["update-ref", "--stdin"])
            .current_dir(repository.path())
            .stdin(std::process::Stdio::piped())
            .spawn()
            .expect("update-ref starts");
        std::io::Write::write_all(
            updater.stdin.as_mut().expect("update-ref stdin"),
            update_refs.as_bytes(),
        )
        .expect("write update-ref");
        assert!(updater.wait().expect("update-ref finishes").success());

        let mut cursor: Option<String> = None;
        let mut collected = Vec::new();
        for _ in 0..5 {
            let result = search_commits(
                &git_repository,
                repository.path(),
                "topic-",
                None,
                cursor.as_deref(),
                100,
                &CancellationToken::new(),
            )
            .await
            .expect("paged topic search");
            collected.extend(result.commits.into_iter().map(|c| c.sha));
            if result.exhausted {
                assert_eq!(result.next_cursor, None);
                break;
            }
            cursor = result.next_cursor;
            assert!(cursor.is_some());
        }

        assert_eq!(collected.len(), 201);
        let collected_set: HashSet<String> = collected.into_iter().collect();
        assert_eq!(collected_set, expected_tips);
    }

    #[tokio::test]
    async fn search_commits_tolerates_outside_repository_pathspecs() {
        let repository = repository_with_one_commit();
        let git_repository = GitRepository::default();

        git(
            repository.path(),
            &[
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                "fix ../some-search handling",
            ],
        );
        let match_sha = git_stdout(repository.path(), &["rev-parse", "HEAD"])
            .trim()
            .to_owned();

        let outside = search_commits(
            &git_repository,
            repository.path(),
            "../some-search",
            None,
            None,
            100,
            &CancellationToken::new(),
        )
        .await
        .expect("outside-repository pathspec must not fail OR search");
        assert_eq!(
            outside
                .commits
                .iter()
                .map(|c| c.sha.as_str())
                .collect::<Vec<_>>(),
            vec![match_sha.as_str()]
        );

        let abs = search_commits(
            &git_repository,
            repository.path(),
            "/etc/passwd",
            None,
            None,
            100,
            &CancellationToken::new(),
        )
        .await
        .expect("absolute pathspec must not fail OR search");
        assert!(abs.commits.is_empty());

        let nul = search_commits(
            &git_repository,
            repository.path(),
            "foo\0bar",
            None,
            None,
            100,
            &CancellationToken::new(),
        )
        .await
        .expect("NUL query must not fail OR search");
        assert!(nul.commits.is_empty());

        let missing_dir = repository.path().join("does-not-exist");
        let missing_err = search_commits(
            &git_repository,
            &missing_dir,
            "../some-search",
            None,
            None,
            100,
            &CancellationToken::new(),
        )
        .await
        .expect_err("genuine missing repo failure must still propagate");
        assert!(matches!(missing_err, GitManagerGraphError::Git(_)));
    }

    #[tokio::test]
    async fn search_commits_path_match_returns_all_changed_files() {
        let repository = repository_with_one_commit();
        let git_repository = GitRepository::default();

        fs::write(repository.path().join("a.txt"), "one\n").expect("a.txt");
        fs::write(repository.path().join("b.txt"), "two\n").expect("b.txt");
        git(repository.path(), &["add", "a.txt", "b.txt"]);
        git(
            repository.path(),
            &["commit", "-q", "-m", "unrelated message"],
        );
        let target_sha = git_stdout(repository.path(), &["rev-parse", "HEAD"])
            .trim()
            .to_owned();

        let result = search_commits(
            &git_repository,
            repository.path(),
            "a.txt",
            None,
            None,
            100,
            &CancellationToken::new(),
        )
        .await
        .expect("path search");
        assert_eq!(result.commits.len(), 1);
        assert_eq!(result.commits[0].sha, target_sha);
        assert_eq!(result.commits[0].changed_files, vec!["a.txt", "b.txt"]);
    }

    #[tokio::test]
    async fn search_commits_loads_incrementally_halves_on_output_limit_and_advances_cursor() {
        let repository = repository_with_one_commit();
        let git_repository = GitRepository::default();

        let mut expected_shas = Vec::new();
        for index in 1..=5 {
            if index == 3 {
                // Commit 3 has many long paths so `--name-only` alone exceeds the test output cap.
                for file_idx in 0..15 {
                    let dir = repository
                        .path()
                        .join(format!("long-module-directory-{file_idx:02}/nested"));
                    fs::create_dir_all(&dir).expect("nested dir");
                    fs::write(dir.join(format!("item-{file_idx:02}.txt")), "x\n").expect("file");
                }
                git(repository.path(), &["add", "."]);
            } else {
                let file_name = format!("small-{index}.txt");
                fs::write(repository.path().join(&file_name), format!("{index}\n"))
                    .expect("small file");
                git(repository.path(), &["add", &file_name]);
            }
            git_with_dates(
                repository.path(),
                &["commit", "-q", "-m", &format!("needle commit {index}")],
                1_700_001_000 + index as u64,
            );
            expected_shas.push(
                git_stdout(repository.path(), &["rev-parse", "HEAD"])
                    .trim()
                    .to_owned(),
            );
        }
        expected_shas.reverse();

        let cache = SearchSnapshotCache::new(16);
        let budget = SearchLoadBudget {
            chunk_size: 4,
            page_target_bytes: 1600,
            headroom_bytes: 200,
            git_output_limit_bytes: 700,
        };

        let mut cursor: Option<String> = None;
        let mut collected = Vec::new();
        let mut pages_seen = 0;
        for _ in 0..10 {
            let page = search_commits_with_budget(
                &git_repository,
                repository.path(),
                "needle",
                None,
                cursor.as_deref(),
                5,
                &CancellationToken::new(),
                &cache,
                budget,
            )
            .await
            .expect("incremental search page must not fail on output cap");
            pages_seen += 1;
            assert!(!page.commits.is_empty(), "page must not stall empty");
            collected.extend(page.commits);
            if page.exhausted {
                assert_eq!(page.next_cursor, None);
                break;
            }
            cursor = page.next_cursor;
            assert!(cursor.is_some());
        }

        assert!(
            pages_seen >= 2,
            "expected multi-page pagination under tight page byte budget"
        );
        let collected_shas: Vec<String> = collected.iter().map(|c| c.sha.clone()).collect();
        assert_eq!(collected_shas, expected_shas);

        let oversized = collected
            .iter()
            .find(|c| c.sha == expected_shas[2])
            .expect("oversized commit 3 returned");
        assert!(
            oversized.changed_files.is_empty(),
            "oversized commit exceeding single-SHA output cap falls back to metadata without --name-only"
        );
        assert!(
            oversized.changed_files_omitted >= 15,
            "oversized commit must preserve omitted-file indicator, got {}",
            oversized.changed_files_omitted
        );
    }

    #[tokio::test]
    async fn search_commits_matches_author_mapped_via_mailmap() {
        let repository = repository_with_one_commit();
        let git_repository = GitRepository::default();

        fs::write(
            repository.path().join(".mailmap"),
            "Canonical Person <canonical@example.test> Alias Person <alias@example.test>\n",
        )
        .expect(".mailmap");
        git(repository.path(), &["add", ".mailmap"]);
        git(repository.path(), &["commit", "-q", "-m", "add mailmap"]);

        git(
            repository.path(),
            &[
                "-c",
                "user.name=Alias Person",
                "-c",
                "user.email=alias@example.test",
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                "work by aliased author",
            ],
        );
        let alias_commit_sha = git_stdout(repository.path(), &["rev-parse", "HEAD"])
            .trim()
            .to_owned();

        let result = search_commits(
            &git_repository,
            repository.path(),
            "Canonical Person",
            None,
            None,
            100,
            &CancellationToken::new(),
        )
        .await
        .expect("mailmap author search");
        assert_eq!(
            result
                .commits
                .iter()
                .map(|c| c.sha.as_str())
                .collect::<Vec<_>>(),
            vec![alias_commit_sha.as_str()]
        );
    }

    #[tokio::test]
    async fn search_commits_matches_pre_rename_commit_when_log_follow_is_enabled() {
        let repository = repository_with_one_commit();
        let git_repository = GitRepository::default();

        git(repository.path(), &["config", "log.follow", "true"]);
        fs::write(repository.path().join("before-rename.txt"), "hello\n").expect("before");
        git(repository.path(), &["add", "before-rename.txt"]);
        git(
            repository.path(),
            &["commit", "-q", "-m", "initial creation"],
        );
        let original_sha = git_stdout(repository.path(), &["rev-parse", "HEAD"])
            .trim()
            .to_owned();

        git(
            repository.path(),
            &["mv", "before-rename.txt", "after-rename.txt"],
        );
        git(repository.path(), &["commit", "-q", "-m", "move file"]);
        let rename_sha = git_stdout(repository.path(), &["rev-parse", "HEAD"])
            .trim()
            .to_owned();

        let result = search_commits(
            &git_repository,
            repository.path(),
            "after-rename.txt",
            None,
            None,
            100,
            &CancellationToken::new(),
        )
        .await
        .expect("log.follow path search");
        assert_eq!(
            result
                .commits
                .iter()
                .map(|c| c.sha.as_str())
                .collect::<Vec<_>>(),
            vec![rename_sha.as_str(), original_sha.as_str()]
        );
    }

    #[tokio::test]
    async fn search_commits_includes_first_parent_changed_files_on_merge_commits() {
        let repository = repository_with_one_commit();
        let git_repository = GitRepository::default();

        git(repository.path(), &["checkout", "-q", "-b", "topic"]);
        fs::write(repository.path().join("merged.txt"), "from topic\n").expect("merged.txt");
        git(repository.path(), &["add", "merged.txt"]);
        git(
            repository.path(),
            &["commit", "-q", "-m", "add merged artifact"],
        );

        git(repository.path(), &["checkout", "-q", "main"]);
        git(
            repository.path(),
            &["commit", "-q", "--allow-empty", "-m", "main progress"],
        );
        git(
            repository.path(),
            &["merge", "--no-ff", "--no-commit", "-q", "topic"],
        );
        fs::write(repository.path().join("merged.txt"), "resolved merge\n")
            .expect("merged resolution");
        git(repository.path(), &["add", "merged.txt"]);
        git(
            repository.path(),
            &["commit", "-q", "-m", "integrate topic"],
        );
        let merge_sha = git_stdout(repository.path(), &["rev-parse", "HEAD"])
            .trim()
            .to_owned();

        let result = search_commits(
            &git_repository,
            repository.path(),
            "merged.txt",
            None,
            None,
            100,
            &CancellationToken::new(),
        )
        .await
        .expect("merge commit path search");

        let merge_entry = result
            .commits
            .iter()
            .find(|c| c.sha == merge_sha)
            .expect("merge commit matched by merged.txt");
        assert!(
            merge_entry
                .changed_files
                .iter()
                .any(|path| path == "merged.txt"),
            "expected merged.txt in merge commit changed_files, got {:?}",
            merge_entry.changed_files
        );
    }

    #[tokio::test]
    async fn search_snapshot_cache_evicts_lru_entries_within_byte_budget() {
        let cache = SearchSnapshotCache::with_limits(16, 600, 50_000);
        let repo_path = PathBuf::from("/opaque/repo");
        let make_key = |id: &str| SearchSnapshotKey {
            repo_canonical_path: repo_path.clone(),
            query: "q".to_owned(),
            pinned_tips_key: "default".to_owned(),
            snapshot_id: id.to_owned(),
        };
        let two_shas: Arc<[String]> = Arc::from(["a".repeat(40), "b".repeat(40)]);

        let k1 = make_key("s1");
        let k2 = make_key("s2");
        let k3 = make_key("s3");
        let k4 = make_key("s4");

        cache.insert(k1.clone(), Arc::clone(&two_shas));
        cache.insert(k2.clone(), Arc::clone(&two_shas));
        assert!(cache.total_bytes() <= 600);
        assert!(cache.get(&k1).is_some(), "touch k1 as MRU");

        cache.insert(k3.clone(), Arc::clone(&two_shas));
        cache.insert(k4.clone(), Arc::clone(&two_shas));

        assert!(
            cache.total_bytes() <= 600,
            "cache total_bytes {} exceeded 600 byte cap",
            cache.total_bytes()
        );
        assert!(cache.get(&k2).is_none(), "LRU entry k2 should be evicted");
        assert!(cache.get(&k4).is_some(), "most recent k4 should remain");
    }

    #[test]
    fn valid_compare_ref_accepts_safe_refs_and_rejects_injection_or_rev_syntax() {
        assert!(valid_compare_ref("HEAD"));
        assert!(valid_compare_ref(&"a".repeat(40)));
        assert!(valid_compare_ref("main"));
        assert!(valid_compare_ref("+main"));
        assert!(valid_compare_ref("+topic"));
        assert!(valid_compare_ref("refs/heads/+topic"));
        assert!(valid_compare_ref("refs/remotes/origin/+topic"));
        assert!(valid_compare_ref("origin/topic"));
        assert!(valid_compare_ref("refs/heads/origin/topic"));
        assert!(valid_compare_ref("refs/remotes/origin/topic"));
        assert!(valid_compare_ref("refs/tags/v1.0.0"));

        for rejected in [
            "",
            " main",
            "-n",
            "-flag",
            "--output=/tmp/evil",
            "refs/heads/-flag",
            "/main",
            "main/",
            "main.",
            "main..other",
            "main..topic",
            "main@{0}",
            "topic@{0}",
            "HEAD~1",
            "main~1",
            "main^2",
            "main:file.txt",
            "refs/heads/../HEAD",
            "refs/heads/.hidden",
            "refs/heads/branch.lock",
            "refs/stash",
            "refs/pull/1/head",
        ] {
            assert!(
                !valid_compare_ref(rejected),
                "expected {rejected:?} to be rejected by valid_compare_ref"
            );
        }
    }

    #[test]
    fn valid_compare_ref_allows_intermediate_trailing_dot_segments_only() {
        assert!(valid_compare_ref("feature./topic"));
        assert!(valid_compare_ref("refs/heads/feature./topic"));
        assert!(valid_compare_ref("refs/remotes/origin/feature./topic"));
        assert!(!valid_compare_ref("feature."));
        assert!(!valid_compare_ref("refs/heads/feature."));
        assert!(!valid_compare_ref("feature/.topic"));
        assert!(!valid_compare_ref("refs/heads/feature/.topic"));
    }

    #[tokio::test]
    async fn collect_search_shas_enforces_candidate_budget_and_preserves_canonical_order() {
        let repository = TempDir::new().expect("tempdir");
        git(repository.path(), &["init", "-q", "-b", "main"]);
        git(repository.path(), &["config", "user.name", "Test User"]);
        git(
            repository.path(),
            &["config", "user.email", "user@example.test"],
        );

        let mut shas_oldest_to_newest = Vec::new();
        for index in 1..=6 {
            let file = repository.path().join("bounded.txt");
            fs::write(&file, format!("content-{index}\n")).expect("write file");
            git(repository.path(), &["add", "bounded.txt"]);
            git_with_dates(
                repository.path(),
                &["commit", "-q", "-m", &format!("needle commit {index}")],
                1_786_320_000 + index * 60,
            );
            shas_oldest_to_newest.push(
                git_stdout(repository.path(), &["rev-parse", "HEAD"])
                    .trim()
                    .to_owned(),
            );
        }

        let git_repository = GitRepository::default();
        let cancellation = CancellationToken::new();
        let (selection, _) =
            resolve_tip_selection(&git_repository, repository.path(), None, &cancellation)
                .await
                .expect("tip selection");
        let ctx = SearchContext {
            repository: &git_repository,
            cwd: repository.path(),
            query: "needle",
            selection: &selection,
            all_refs_scope: true,
            cancellation: &cancellation,
        };
        let grep_args = [
            "--fixed-strings".to_owned(),
            "--regexp-ignore-case".to_owned(),
            "--grep=needle".to_owned(),
        ];
        let author_args = [
            "--fixed-strings".to_owned(),
            "--regexp-ignore-case".to_owned(),
            "--author=Test User".to_owned(),
        ];

        let expected_top_three = vec![
            shas_oldest_to_newest[5].clone(),
            shas_oldest_to_newest[4].clone(),
            shas_oldest_to_newest[3].clone(),
        ];

        let msg_bounded = collect_search_shas(&ctx, &grep_args, &[], false, false, 3)
            .await
            .expect("bounded rev-list collection");
        assert_eq!(msg_bounded, expected_top_three);

        let author_bounded = collect_search_shas(&ctx, &author_args, &[], false, true, 3)
            .await
            .expect("bounded log collection");
        assert_eq!(author_bounded, expected_top_three);

        let pathspecs = [":(literal)bounded.txt".to_owned()];
        let path_bounded = collect_search_shas(&ctx, &[], &pathspecs, true, true, 3)
            .await
            .expect("bounded pathspec collection");
        assert_eq!(path_bounded, expected_top_three);

        let cache = SearchSnapshotCache::with_limits(8, 1024 * 1024, 3);
        let result = search_commits_with_budget(
            &git_repository,
            repository.path(),
            "needle",
            None,
            None,
            10,
            &cancellation,
            &cache,
            SearchLoadBudget::default(),
        )
        .await
        .expect("bounded search");
        let returned_shas: Vec<String> = result.commits.into_iter().map(|c| c.sha).collect();
        assert_eq!(returned_shas, expected_top_three);
        assert!(result.exhausted);
    }
}
