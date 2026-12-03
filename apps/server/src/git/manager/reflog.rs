//! Bounded, index-lock-free Git Manager reflog reads and pushed-history checks.

use std::{
    collections::{HashMap, HashSet},
    io::SeekFrom,
    path::Path,
};

use serde::Serialize;
use thiserror::Error;
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio_util::sync::CancellationToken;

use crate::git::{GitCommandError, GitRepository};

pub const DEFAULT_REFLOG_LIMIT: usize = 200;
pub const MAX_REFLOG_LIMIT: usize = 200;
const REV_LIST_FAST_PATH_LIMIT: usize = 2_000;
const MAX_REFLOG_TAIL_BYTES: u64 = 4 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum GitManagerReflogEntryKind {
    Commit,
    Checkout,
    Merge,
    Rebase,
    Reset,
    Pull,
    CherryPick,
    Revert,
    Branch,
    Other,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitManagerReflogEntry {
    pub sha: String,
    pub short_sha: String,
    pub previous_head_sha: Option<String>,
    pub selector: String,
    pub kind: GitManagerReflogEntryKind,
    pub message: String,
    pub timestamp: u64,
    pub rewinds_pushed: Option<bool>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitManagerReflogSnapshot {
    pub head_sha: Option<String>,
    pub entries: Vec<GitManagerReflogEntry>,
}

#[derive(Debug, Error)]
pub enum GitManagerReflogError {
    #[error("The selected path is not a Git repository.")]
    NotARepository,
    #[error("Git returned malformed reflog output.")]
    Malformed,
    #[error(transparent)]
    Git(#[from] GitCommandError),
}

#[derive(Clone, Debug)]
struct RawReflogRow {
    sha: String,
    short_sha: String,
    previous_head_sha: Option<String>,
    message: String,
    timestamp: u64,
}

#[must_use]
pub fn classify_reflog_kind(message: &str) -> GitManagerReflogEntryKind {
    let trimmed = message.trim_start();
    let token = trimmed
        .split([':', ' ', '('])
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    match token.as_str() {
        "commit" => GitManagerReflogEntryKind::Commit,
        "checkout" => GitManagerReflogEntryKind::Checkout,
        "merge" => GitManagerReflogEntryKind::Merge,
        "rebase" => GitManagerReflogEntryKind::Rebase,
        "reset" => GitManagerReflogEntryKind::Reset,
        "pull" => GitManagerReflogEntryKind::Pull,
        "cherry-pick" => GitManagerReflogEntryKind::CherryPick,
        "revert" => GitManagerReflogEntryKind::Revert,
        "branch" => GitManagerReflogEntryKind::Branch,
        _ => GitManagerReflogEntryKind::Other,
    }
}

fn parse_reflog_selector_timestamp_secs(selector_with_unix: &str) -> Option<u64> {
    let open = selector_with_unix.rfind('{')?;
    let close = selector_with_unix.rfind('}')?;
    if close <= open + 1 {
        return None;
    }
    selector_with_unix[open + 1..close]
        .trim()
        .parse::<u64>()
        .ok()
}

fn parse_reflog_rows(stdout: &str) -> Result<Vec<RawReflogRow>, GitManagerReflogError> {
    let mut rows = Vec::new();
    for raw_record in stdout.split('\0') {
        let record = raw_record.trim_start_matches(['\r', '\n']);
        if record.is_empty() {
            continue;
        }
        let fields = record.split('\u{1f}').collect::<Vec<_>>();
        let [sha, short_sha, gd_unix, gs, subject, committer_ts] = fields.as_slice() else {
            return Err(GitManagerReflogError::Malformed);
        };
        let sha = sha.trim();
        let short_sha = short_sha.trim();
        if sha.is_empty() || short_sha.is_empty() {
            return Err(GitManagerReflogError::Malformed);
        }
        let message = if !gs.trim().is_empty() {
            gs.trim().to_owned()
        } else {
            subject.trim().to_owned()
        };
        let seconds = parse_reflog_selector_timestamp_secs(gd_unix)
            .or_else(|| committer_ts.trim().parse::<u64>().ok())
            .unwrap_or(0);
        rows.push(RawReflogRow {
            sha: sha.to_owned(),
            short_sha: short_sha.to_owned(),
            // `git log -g` does not emit the recorded old OID; fallback rows stay single-read
            // and never race a second read of `logs/HEAD` or guess from adjacent entries.
            previous_head_sha: None,
            message,
            timestamp: seconds.saturating_mul(1_000),
        });
    }
    Ok(rows)
}

async fn upstream_merge_base(
    repository: &GitRepository,
    cwd: &Path,
    cancellation: &CancellationToken,
) -> Result<Option<String>, GitCommandError> {
    let Some(upstream_sha) = repository
        .git_manager_rev_parse_commit(cwd, "@{upstream}", cancellation)
        .await?
    else {
        return Ok(None);
    };
    repository
        .git_manager_merge_base(cwd, "HEAD", &upstream_sha, cancellation)
        .await
}

fn is_valid_hex_oid(value: &str) -> bool {
    (value.len() == 40 || value.len() == 64) && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn is_zero_oid(value: &str) -> bool {
    value.bytes().all(|byte| byte == b'0')
}

fn is_reflog_timezone(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 5 && matches!(bytes[0], b'+' | b'-') && bytes[1..].iter().all(u8::is_ascii_digit)
}

fn parse_head_reflog_header_timestamp_ms(header: &str) -> u64 {
    let mut rev_tokens = header.split_ascii_whitespace().rev();
    let Some(last) = rev_tokens.next() else {
        return 0;
    };
    let seconds = if is_reflog_timezone(last) {
        rev_tokens
            .next()
            .and_then(|token| token.parse::<u64>().ok())
            .unwrap_or(0)
    } else {
        last.parse::<u64>().unwrap_or(0)
    };
    seconds.saturating_mul(1_000)
}

fn parse_head_reflog_entries(content: &str, limit: usize) -> Vec<RawReflogRow> {
    let mut rows = Vec::with_capacity(limit.min(64));
    for raw_line in content.lines().rev() {
        let line = raw_line.trim_end_matches('\r');
        let (header, raw_message) = match line.split_once('\t') {
            Some((header, message)) => (header, message),
            None => (line, ""),
        };
        let mut tokens = header.split_ascii_whitespace();
        let (Some(old_oid), Some(new_oid)) = (tokens.next(), tokens.next()) else {
            continue;
        };
        if !is_valid_hex_oid(old_oid) || !is_valid_hex_oid(new_oid) || is_zero_oid(new_oid) {
            continue;
        }
        let sha = new_oid.to_ascii_lowercase();
        let short_sha = sha[..7].to_owned();
        let previous_head_sha = (!is_zero_oid(old_oid)).then(|| old_oid.to_ascii_lowercase());
        rows.push(RawReflogRow {
            sha,
            short_sha,
            previous_head_sha,
            message: raw_message.trim().to_owned(),
            timestamp: parse_head_reflog_header_timestamp_ms(header),
        });
        if rows.len() >= limit {
            break;
        }
    }
    rows
}

/// Reads `logs/HEAD` in a single bounded snapshot so every entry's `(old_oid, new_oid, timestamp,
/// message)` comes from the exact same line with zero race against concurrent HEAD updates.
/// Returns `Ok(None)` when `logs/HEAD` is absent or unreadable (for example, reftable repositories)
/// so the caller can fall back cleanly to `git log -g`.
async fn read_head_reflog_snapshot(
    repository: &GitRepository,
    cwd: &Path,
    limit: usize,
    cancellation: &CancellationToken,
) -> Result<Option<Vec<RawReflogRow>>, GitCommandError> {
    let Some(reflog_path) = repository
        .git_manager_git_path(cwd, "logs/HEAD", cancellation)
        .await?
    else {
        return Ok(None);
    };
    let Ok(mut file) = tokio::fs::File::open(&reflog_path).await else {
        return Ok(None);
    };
    let Ok(metadata) = file.metadata().await else {
        return Ok(None);
    };
    let file_len = metadata.len();
    let truncated = file_len > MAX_REFLOG_TAIL_BYTES;
    if truncated
        && file
            .seek(SeekFrom::Start(file_len - MAX_REFLOG_TAIL_BYTES))
            .await
            .is_err()
    {
        return Ok(None);
    }
    let mut bytes = Vec::with_capacity(file_len.min(MAX_REFLOG_TAIL_BYTES) as usize);
    if file.read_to_end(&mut bytes).await.is_err() {
        return Ok(None);
    }
    let raw = String::from_utf8_lossy(&bytes);
    let content = if truncated {
        match raw.find('\n') {
            Some(newline) => &raw[newline + 1..],
            None => return Ok(Some(Vec::new())),
        }
    } else {
        raw.as_ref()
    };
    Ok(Some(parse_head_reflog_entries(content, limit)))
}

async fn sha_rewinds_pushed_for_merge_base(
    repository: &GitRepository,
    cwd: &Path,
    merge_base: &str,
    target_sha: &str,
    cancellation: &CancellationToken,
) -> Result<Option<bool>, GitCommandError> {
    if target_sha == merge_base {
        return Ok(Some(false));
    }
    let is_ancestor = repository
        .git_manager_reflog_is_ancestor(cwd, merge_base, target_sha, cancellation)
        .await?;
    Ok(is_ancestor.map(|base_is_ancestor| !base_is_ancestor))
}

/// Returns `Some(true)` iff resetting `HEAD` to `target_rev` discards commits already reachable
/// from upstream (`merge-base(HEAD, @{upstream})` is not an ancestor of `target_rev`),
/// `Some(false)` when resetting only affects local-only commits (including back to the upstream
/// tip), and `None` when upstream is absent or unknown.
pub async fn target_rewinds_pushed(
    repository: &GitRepository,
    cwd: &Path,
    target_rev: &str,
    cancellation: &CancellationToken,
) -> Result<Option<bool>, GitCommandError> {
    let Some(merge_base) = upstream_merge_base(repository, cwd, cancellation).await? else {
        return Ok(None);
    };
    let Some(target_sha) = repository
        .git_manager_rev_parse_commit(cwd, target_rev, cancellation)
        .await?
    else {
        return Ok(None);
    };
    sha_rewinds_pushed_for_merge_base(repository, cwd, &merge_base, &target_sha, cancellation).await
}

pub async fn get_reflog(
    repository: &GitRepository,
    cwd: &Path,
    limit: Option<usize>,
    cancellation: &CancellationToken,
) -> Result<GitManagerReflogSnapshot, GitManagerReflogError> {
    if !repository
        .git_manager_is_inside_work_tree(cwd, cancellation)
        .await?
    {
        return Err(GitManagerReflogError::NotARepository);
    }

    let head_sha = repository
        .git_manager_reflog_head_sha(cwd, cancellation)
        .await?;
    let Some(head_sha) = head_sha else {
        return Ok(GitManagerReflogSnapshot {
            head_sha: None,
            entries: Vec::new(),
        });
    };

    let clamped_limit = limit
        .unwrap_or(DEFAULT_REFLOG_LIMIT)
        .clamp(1, MAX_REFLOG_LIMIT);
    let rows = match read_head_reflog_snapshot(repository, cwd, clamped_limit, cancellation).await?
    {
        Some(rows) => rows,
        None => {
            let output = repository
                .git_manager_reflog(cwd, clamped_limit, cancellation)
                .await?;
            if output.exit_code != 0 && output.stdout.trim().is_empty() {
                return Ok(GitManagerReflogSnapshot {
                    head_sha: Some(head_sha),
                    entries: Vec::new(),
                });
            }
            parse_reflog_rows(&output.stdout)?
        }
    };
    let visible_len = rows.len().min(clamped_limit);

    let merge_base = upstream_merge_base(repository, cwd, cancellation).await?;
    let mut at_or_ahead: HashSet<String> = HashSet::new();
    let mut strictly_behind: HashSet<String> = HashSet::new();
    if let Some(base_sha) = merge_base.as_deref() {
        at_or_ahead.insert(base_sha.to_owned());
        // `--ancestry-path` strictly limits the fast-path set to commits with `base_sha` as an
        // ancestor; side branches forked before `base_sha` and later merged into `HEAD` are
        // excluded and evaluated with `sha_rewinds_pushed_for_merge_base`.
        let range = format!("{base_sha}..HEAD");
        for sha in repository
            .git_manager_rev_list_ancestry_path_bounded(
                cwd,
                &range,
                REV_LIST_FAST_PATH_LIMIT,
                cancellation,
            )
            .await?
        {
            at_or_ahead.insert(sha);
        }
        for sha in repository
            .git_manager_rev_list_bounded(cwd, base_sha, REV_LIST_FAST_PATH_LIMIT, cancellation)
            .await?
        {
            if sha != base_sha {
                strictly_behind.insert(sha);
            }
        }
    }

    let mut fallback_cache: HashMap<String, Option<bool>> = HashMap::new();
    let mut entries = Vec::with_capacity(visible_len);
    for (index, row) in rows.iter().take(visible_len).enumerate() {
        let previous_head_sha = row.previous_head_sha.clone();
        let rewinds_pushed = match merge_base.as_deref() {
            None => None,
            Some(_) if at_or_ahead.contains(&row.sha) => Some(false),
            Some(_) if strictly_behind.contains(&row.sha) => Some(true),
            Some(base_sha) => {
                if let Some(cached) = fallback_cache.get(&row.sha) {
                    *cached
                } else {
                    let value = sha_rewinds_pushed_for_merge_base(
                        repository,
                        cwd,
                        base_sha,
                        &row.sha,
                        cancellation,
                    )
                    .await?;
                    fallback_cache.insert(row.sha.clone(), value);
                    value
                }
            }
        };
        entries.push(GitManagerReflogEntry {
            sha: row.sha.clone(),
            short_sha: row.short_sha.clone(),
            previous_head_sha,
            selector: format!("HEAD@{{{index}}}"),
            kind: classify_reflog_kind(&row.message),
            message: row.message.clone(),
            timestamp: row.timestamp,
            rewinds_pushed,
        });
    }

    Ok(GitManagerReflogSnapshot {
        head_sha: Some(head_sha),
        entries,
    })
}

#[cfg(test)]
mod tests {
    use std::{fs, path::Path, process::Command};

    use tempfile::TempDir;
    use tokio_util::sync::CancellationToken;

    use super::*;

    fn git(cwd: &Path, args: &[&str]) -> String {
        let output = Command::new("git")
            .args(args)
            .current_dir(cwd)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .output()
            .expect("git command");
        assert!(
            output.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_owned()
    }

    fn init_repo(dir: &Path) {
        fs::create_dir_all(dir).expect("create repo dir");
        git(dir, &["init", "-q", "-b", "main"]);
        git(dir, &["config", "user.name", "Test User"]);
        git(dir, &["config", "user.email", "user@example.test"]);
    }

    #[test]
    fn classifies_reflog_entry_kinds() {
        assert_eq!(
            classify_reflog_kind("commit (initial): init"),
            GitManagerReflogEntryKind::Commit
        );
        assert_eq!(
            classify_reflog_kind("commit (amend): refine"),
            GitManagerReflogEntryKind::Commit
        );
        assert_eq!(
            classify_reflog_kind("checkout: moving from main to feat"),
            GitManagerReflogEntryKind::Checkout
        );
        assert_eq!(
            classify_reflog_kind("merge feature: Fast-forward"),
            GitManagerReflogEntryKind::Merge
        );
        assert_eq!(
            classify_reflog_kind("rebase (finish): returning to refs/heads/main"),
            GitManagerReflogEntryKind::Rebase
        );
        assert_eq!(
            classify_reflog_kind("reset: moving to HEAD~1"),
            GitManagerReflogEntryKind::Reset
        );
        assert_eq!(
            classify_reflog_kind("pull: Fast-forward"),
            GitManagerReflogEntryKind::Pull
        );
        assert_eq!(
            classify_reflog_kind("cherry-pick: add fix"),
            GitManagerReflogEntryKind::CherryPick
        );
        assert_eq!(
            classify_reflog_kind("revert: Revert \"bad\""),
            GitManagerReflogEntryKind::Revert
        );
        assert_eq!(
            classify_reflog_kind("branch: Created from HEAD"),
            GitManagerReflogEntryKind::Branch
        );
        assert_eq!(
            classify_reflog_kind("custom action"),
            GitManagerReflogEntryKind::Other
        );
    }

    #[tokio::test]
    async fn unborn_detached_and_zero_remote_repos_are_handled_cleanly() {
        let root = TempDir::new().expect("tempdir");
        let repo = root.path().join("repo");
        init_repo(&repo);

        let driver = GitRepository::default();
        let cancel = CancellationToken::new();

        // Unborn repo.
        let unborn = get_reflog(&driver, &repo, None, &cancel)
            .await
            .expect("unborn reflog");
        assert_eq!(unborn.head_sha, None);
        assert!(unborn.entries.is_empty());

        // Zero-remote repo with two commits.
        fs::write(repo.join("a.txt"), "one\n").expect("write a");
        git(&repo, &["add", "a.txt"]);
        git(&repo, &["commit", "-q", "-m", "first"]);
        let first_sha = git(&repo, &["rev-parse", "HEAD"]);

        fs::write(repo.join("a.txt"), "two\n").expect("write a 2");
        git(&repo, &["add", "a.txt"]);
        git(&repo, &["commit", "-q", "-m", "second"]);
        let second_sha = git(&repo, &["rev-parse", "HEAD"]);

        let zero_remote = get_reflog(&driver, &repo, None, &cancel)
            .await
            .expect("zero remote reflog");
        assert_eq!(zero_remote.head_sha.as_deref(), Some(second_sha.as_str()));
        assert_eq!(zero_remote.entries.len(), 2);
        assert_eq!(zero_remote.entries[0].sha, second_sha);
        assert_eq!(
            zero_remote.entries[0].previous_head_sha.as_deref(),
            Some(first_sha.as_str())
        );
        assert_eq!(zero_remote.entries[0].selector, "HEAD@{0}");
        assert_eq!(
            zero_remote.entries[0].kind,
            GitManagerReflogEntryKind::Commit
        );
        assert_eq!(zero_remote.entries[0].rewinds_pushed, None);
        assert_eq!(zero_remote.entries[1].previous_head_sha, None);

        // Detached HEAD.
        git(&repo, &["checkout", "-q", "--detach", &first_sha]);
        let detached = get_reflog(&driver, &repo, None, &cancel)
            .await
            .expect("detached reflog");
        assert_eq!(detached.head_sha.as_deref(), Some(first_sha.as_str()));
        assert_eq!(
            detached.entries[0].kind,
            GitManagerReflogEntryKind::Checkout
        );
        assert_eq!(
            detached.entries[0].previous_head_sha.as_deref(),
            Some(second_sha.as_str())
        );
        assert!(detached.entries.iter().all(|e| e.rewinds_pushed.is_none()));
    }

    #[tokio::test]
    async fn clamps_at_200_entries_without_touching_index_lock_and_isolates_target_repo() {
        let root = TempDir::new().expect("tempdir");
        let repo_a = root.path().join("repo-a");
        let repo_b = root.path().join("repo-b");
        init_repo(&repo_a);
        init_repo(&repo_b);

        fs::write(repo_b.join("other.txt"), "repo-b\n").expect("write b");
        git(&repo_b, &["add", "other.txt"]);
        git(&repo_b, &["commit", "-q", "-m", "ONLY_IN_REPO_B"]);

        // Create 215 commits in repo_a (> 200 reflog entries).
        let mut fast_import = String::new();
        for index in 1..=215 {
            fast_import.push_str(&format!(
                "commit refs/heads/main\nmark :{index}\ncommitter Test User <user@example.test> {} +0000\ndata {}\ncommit {index}\n",
                1_700_000_000 + index,
                format!("commit {index}").len()
            ));
            if index > 1 {
                fast_import.push_str(&format!("from :{}\n", index - 1));
            }
            fast_import.push_str(&format!(
                "M 100644 inline file.txt\ndata {}\nline {index}\n",
                format!("line {index}\n").len()
            ));
        }
        let mut child = Command::new("git")
            .args(["fast-import", "--quiet"])
            .current_dir(&repo_a)
            .stdin(std::process::Stdio::piped())
            .spawn()
            .expect("spawn fast-import");
        use std::io::Write;
        child
            .stdin
            .as_mut()
            .expect("stdin")
            .write_all(fast_import.as_bytes())
            .expect("write fast-import");
        assert!(child.wait().expect("wait").success());
        git(&repo_a, &["reset", "-q", "--hard", "refs/heads/main"]);
        // Add 210 fast reflog transitions using git update-ref -m on HEAD via commit --allow-empty
        // or symbolic/checkout transitions. Actually let's use `git reset --soft` alternating between
        // two commits so we get > 250 reflog entries in milliseconds!
        let tip = git(&repo_a, &["rev-parse", "HEAD"]);
        let prev = git(&repo_a, &["rev-parse", "HEAD~1"]);
        for step in 0..255 {
            let target = if step % 2 == 0 { &prev } else { &tip };
            git(&repo_a, &["reset", "-q", "--soft", target]);
        }

        // Plant a pre-existing index.lock; get_reflog must never touch or fail on index.lock.
        let lock_path = repo_a.join(".git").join("index.lock");
        fs::write(&lock_path, "locked").expect("write index.lock");

        let driver = GitRepository::default();
        let cancel = CancellationToken::new();
        let snapshot = get_reflog(&driver, &repo_a, Some(500), &cancel)
            .await
            .expect("bounded reflog");

        assert_eq!(snapshot.entries.len(), MAX_REFLOG_LIMIT);
        assert!(lock_path.exists(), "index.lock must remain untouched");
        assert!(
            snapshot
                .entries
                .iter()
                .all(|entry| !entry.message.contains("ONLY_IN_REPO_B")),
            "must never leak entries from another repository"
        );
        assert!(
            snapshot.entries[MAX_REFLOG_LIMIT - 1]
                .previous_head_sha
                .is_some(),
            "200th entry still resolves its previousHeadSha from entry 201"
        );
    }

    #[tokio::test]
    async fn computes_per_entry_rewinds_pushed_against_upstream_merge_base() {
        let root = TempDir::new().expect("tempdir");
        let remote = root.path().join("remote.git");
        let repo = root.path().join("repo");
        fs::create_dir_all(&remote).expect("remote dir");
        git(&remote, &["init", "-q", "--bare", "-b", "main"]);
        init_repo(&repo);
        git(
            &repo,
            &[
                "remote",
                "add",
                "origin",
                remote.to_str().expect("remote path"),
            ],
        );

        fs::write(repo.join("f.txt"), "1\n").expect("1");
        git(&repo, &["add", "f.txt"]);
        git(&repo, &["commit", "-q", "-m", "pushed-1"]);
        let c1 = git(&repo, &["rev-parse", "HEAD"]);

        fs::write(repo.join("f.txt"), "2\n").expect("2");
        git(&repo, &["add", "f.txt"]);
        git(&repo, &["commit", "-q", "-m", "pushed-2"]);
        let c2 = git(&repo, &["rev-parse", "HEAD"]);

        git(&repo, &["push", "-q", "-u", "origin", "main"]);

        // One local commit ahead of upstream.
        fs::write(repo.join("f.txt"), "3\n").expect("3");
        git(&repo, &["add", "f.txt"]);
        git(&repo, &["commit", "-q", "-m", "local-3"]);
        let c3 = git(&repo, &["rev-parse", "HEAD"]);

        let driver = GitRepository::default();
        let cancel = CancellationToken::new();
        let snapshot = get_reflog(&driver, &repo, None, &cancel)
            .await
            .expect("reflog with upstream");

        let find = |sha: &str| {
            snapshot
                .entries
                .iter()
                .find(|entry| entry.sha == sha)
                .expect("reflog entry")
        };
        assert_eq!(find(&c3).rewinds_pushed, Some(false));
        // Upstream tip itself only affects local commits -> false.
        assert_eq!(find(&c2).rewinds_pushed, Some(false));
        // Strictly behind merge-base(HEAD, upstream) -> true.
        assert_eq!(find(&c1).rewinds_pushed, Some(true));

        assert_eq!(
            target_rewinds_pushed(&driver, &repo, &c2, &cancel)
                .await
                .expect("c2 check"),
            Some(false)
        );
        assert_eq!(
            target_rewinds_pushed(&driver, &repo, &c1, &cancel)
                .await
                .expect("c1 check"),
            Some(true)
        );
    }

    #[tokio::test]
    async fn merged_side_branch_forked_before_upstream_agrees_between_reflog_and_reset_guard() {
        let root = TempDir::new().expect("tempdir");
        let remote = root.path().join("remote.git");
        let repo = root.path().join("repo");
        fs::create_dir_all(&remote).expect("remote dir");
        git(&remote, &["init", "-q", "--bare", "-b", "main"]);
        init_repo(&repo);
        git(
            &repo,
            &[
                "remote",
                "add",
                "origin",
                remote.to_str().expect("remote path"),
            ],
        );

        fs::write(repo.join("base.txt"), "c0\n").expect("c0");
        git(&repo, &["add", "base.txt"]);
        git(&repo, &["commit", "-q", "-m", "c0"]);
        let c0 = git(&repo, &["rev-parse", "HEAD"]);

        fs::write(repo.join("base.txt"), "c1\n").expect("c1");
        git(&repo, &["add", "base.txt"]);
        git(&repo, &["commit", "-q", "-m", "c1"]);
        let c1 = git(&repo, &["rev-parse", "HEAD"]);
        git(&repo, &["push", "-q", "-u", "origin", "main"]);

        // Fork a side branch from c0 (strictly before pushed upstream tip c1), commit, and merge
        // back into main. `side` is in `c1..HEAD`, yet resetting HEAD to `side` discards pushed c1.
        git(&repo, &["checkout", "-q", "-b", "side", &c0]);
        fs::write(repo.join("side.txt"), "side\n").expect("side");
        git(&repo, &["add", "side.txt"]);
        git(&repo, &["commit", "-q", "-m", "side-commit"]);
        let side = git(&repo, &["rev-parse", "HEAD"]);

        git(&repo, &["checkout", "-q", "main"]);
        git(
            &repo,
            &["merge", "-q", "--no-ff", "side", "-m", "merge side"],
        );
        let merge_sha = git(&repo, &["rev-parse", "HEAD"]);

        let driver = GitRepository::default();
        let cancel = CancellationToken::new();
        let snapshot = get_reflog(&driver, &repo, None, &cancel)
            .await
            .expect("reflog with merged side branch");
        let find = |sha: &str| {
            snapshot
                .entries
                .iter()
                .find(|entry| entry.sha == sha)
                .expect("reflog entry")
        };

        assert_eq!(
            find(&side).rewinds_pushed,
            Some(true),
            "merged side commit forked before upstream tip must report rewindsPushed = Some(true)"
        );
        assert_eq!(
            target_rewinds_pushed(&driver, &repo, &side, &cancel)
                .await
                .expect("side check"),
            Some(true),
            "reset guard must agree with reflog on merged side commit"
        );
        assert_eq!(find(&merge_sha).rewinds_pushed, Some(false));
        assert_eq!(
            target_rewinds_pushed(&driver, &repo, &merge_sha, &cancel)
                .await
                .expect("merge check"),
            Some(false)
        );
        assert_eq!(find(&c1).rewinds_pushed, Some(false));
        assert_eq!(find(&c0).rewinds_pushed, Some(true));
    }

    #[tokio::test]
    async fn reflog_reads_true_old_oid_even_after_intermediate_entry_deleted() {
        let root = TempDir::new().expect("tempdir");
        let repo = root.path().join("repo");
        init_repo(&repo);

        fs::write(repo.join("file.txt"), "A\n").expect("A");
        git(&repo, &["add", "file.txt"]);
        git(&repo, &["commit", "-q", "-m", "commit A"]);
        let sha_a = git(&repo, &["rev-parse", "HEAD"]);

        fs::write(repo.join("file.txt"), "B\n").expect("B");
        git(&repo, &["add", "file.txt"]);
        git(&repo, &["commit", "-q", "-m", "commit B"]);
        let sha_b = git(&repo, &["rev-parse", "HEAD"]);

        fs::write(repo.join("file.txt"), "C\n").expect("C");
        git(&repo, &["add", "file.txt"]);
        git(&repo, &["commit", "-q", "-m", "commit C"]);
        let sha_c = git(&repo, &["rev-parse", "HEAD"]);

        // Delete B's reflog row (`HEAD@{1}`); C's row still records B as its true old OID in logs/HEAD.
        git(&repo, &["reflog", "delete", "HEAD@{1}"]);

        let driver = GitRepository::default();
        let cancel = CancellationToken::new();
        let snapshot = get_reflog(&driver, &repo, None, &cancel)
            .await
            .expect("reflog after deleting intermediate entry");
        assert_eq!(snapshot.entries.len(), 2);
        assert_eq!(snapshot.entries[0].sha, sha_c);
        assert_eq!(
            snapshot.entries[0].previous_head_sha.as_deref(),
            Some(sha_b.as_str()),
            "must report Git's recorded old OID (B), never fabricate the next surviving row (A)"
        );
        assert_eq!(snapshot.entries[1].sha, sha_a);
        assert_eq!(snapshot.entries[1].previous_head_sha, None);
    }

    #[tokio::test]
    async fn single_snapshot_reflog_never_mismatches_old_oid_with_intervening_same_tip_reset() {
        use std::sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        };

        use crate::git::{BoxGitProcessFuture, GitProcessRunner, ProcessRequest, ProcessRunner};

        struct InterveningResetRunner {
            inner: ProcessRunner,
            repo: std::path::PathBuf,
            log_g_calls: Arc<AtomicUsize>,
            injected_reset: Arc<AtomicUsize>,
        }

        impl GitProcessRunner for InterveningResetRunner {
            fn run<'a>(
                &'a self,
                request: ProcessRequest,
                cancellation: &'a CancellationToken,
            ) -> BoxGitProcessFuture<'a> {
                let operation = request.operation.clone();
                let repo = self.repo.clone();
                let log_g_calls = self.log_g_calls.clone();
                let injected_reset = self.injected_reset.clone();
                if operation == "GitManager.getReflog" {
                    log_g_calls.fetch_add(1, Ordering::SeqCst);
                }
                let fut = self.inner.run(request, cancellation);
                Box::pin(async move {
                    let result = fut.await;
                    // Simulate a concurrent `B -> B` reset arriving between the first Git command
                    // and reading `logs/HEAD`. In a two-read implementation (`git log -g` then
                    // `logs/HEAD`), this caused `commit B` to borrow `reset`'s `old_oid = B`.
                    if (operation == "GitManager.getReflog"
                        || operation == "GitManager.reflog.gitPath")
                        && injected_reset.fetch_add(1, Ordering::SeqCst) == 0
                    {
                        git(&repo, &["reset", "-q", "--soft", "HEAD"]);
                    }
                    result
                })
            }
        }

        let root = TempDir::new().expect("tempdir");
        let repo = root.path().join("repo");
        init_repo(&repo);

        fs::write(repo.join("file.txt"), "A\n").expect("A");
        git(&repo, &["add", "file.txt"]);
        git(&repo, &["commit", "-q", "-m", "commit A"]);
        let sha_a = git(&repo, &["rev-parse", "HEAD"]);

        fs::write(repo.join("file.txt"), "B\n").expect("B");
        git(&repo, &["add", "file.txt"]);
        git(&repo, &["commit", "-q", "-m", "commit B"]);
        let sha_b = git(&repo, &["rev-parse", "HEAD"]);

        let log_g_calls = Arc::new(AtomicUsize::new(0));
        let injected_reset = Arc::new(AtomicUsize::new(0));
        let driver = GitRepository::with_runner_for_test(Arc::new(InterveningResetRunner {
            inner: ProcessRunner,
            repo: repo.clone(),
            log_g_calls: log_g_calls.clone(),
            injected_reset: injected_reset.clone(),
        }));
        let cancel = CancellationToken::new();

        let snapshot = get_reflog(&driver, &repo, None, &cancel)
            .await
            .expect("single-snapshot reflog");

        assert_eq!(
            log_g_calls.load(Ordering::SeqCst),
            0,
            "files-backend reflog must read from a single logs/HEAD snapshot without a second git log -g read"
        );
        assert_eq!(injected_reset.load(Ordering::SeqCst), 1);
        assert_eq!(snapshot.entries.len(), 3);

        // HEAD@{0} is the intervening `B -> B` reset from the same snapshot.
        assert_eq!(snapshot.entries[0].selector, "HEAD@{0}");
        assert_eq!(snapshot.entries[0].kind, GitManagerReflogEntryKind::Reset);
        assert_eq!(snapshot.entries[0].sha, sha_b);
        assert_eq!(
            snapshot.entries[0].previous_head_sha.as_deref(),
            Some(sha_b.as_str())
        );

        // HEAD@{1} is `commit B`, still accurately paired with its true old OID `A` (never `B`).
        assert_eq!(snapshot.entries[1].selector, "HEAD@{1}");
        assert_eq!(snapshot.entries[1].kind, GitManagerReflogEntryKind::Commit);
        assert!(snapshot.entries[1].message.contains("commit B"));
        assert_eq!(snapshot.entries[1].sha, sha_b);
        assert_eq!(
            snapshot.entries[1].previous_head_sha.as_deref(),
            Some(sha_a.as_str())
        );

        // HEAD@{2} is the initial commit `A` with zero old OID -> `None`.
        assert_eq!(snapshot.entries[2].selector, "HEAD@{2}");
        assert_eq!(snapshot.entries[2].kind, GitManagerReflogEntryKind::Commit);
        assert_eq!(snapshot.entries[2].sha, sha_a);
        assert_eq!(snapshot.entries[2].previous_head_sha, None);
    }
}
