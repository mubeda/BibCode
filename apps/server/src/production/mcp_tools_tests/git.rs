//! The Git write tools (#139 slice G) end to end: the real `vcs.*` and `gitManager.*`
//! handlers on a real temporary repository whose `origin` is a bare repository on disk. Only
//! the trash is faked, so a discard never reaches the system trash.

use std::{
    path::{Path, PathBuf},
    process::Command,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use super::{CREATED_AT, Harness, command, error_tag, structured};
use crate::{
    git::{FileTrash, FileTrashFuture, GitRepository, StatusBroadcaster, TrashUnavailable},
    mcp::control::{ClientPrincipal, McpAccess},
    persistence::{Database, ProjectionProject, Repositories, run_migrations},
    production::{
        git_manager_rpc::{GitManagerRpcServices, register_git_manager_rpc},
        git_vcs::{GitVcsRpcServices, register_git_vcs_rpc},
    },
    rpc::{RpcRegistry, RpcSessionContext},
    worktree_catalog::{WorkspaceAvailabilityRegistry, WorktreeCatalogService},
};

pub(super) const THREAD: &str = "git-thread";

fn git(cwd: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .args(args)
        .current_dir(cwd)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_AUTHOR_NAME", "BiBCode Test")
        .env("GIT_AUTHOR_EMAIL", "bibcode@example.invalid")
        .env("GIT_COMMITTER_NAME", "BiBCode Test")
        .env("GIT_COMMITTER_EMAIL", "bibcode@example.invalid")
        .output()
        .expect("git starts");
    assert!(
        output.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_owned()
}

/// Moves a discarded file into a folder of its own, or refuses while switched off.
struct TestTrash {
    folder: PathBuf,
    available: AtomicBool,
    count: AtomicUsize,
    /// When set, a file is put at this path (the entry's own name) before the trash refuses.
    take_name: std::sync::Mutex<Option<PathBuf>>,
}

impl FileTrash for TestTrash {
    fn trash<'a>(&'a self, path: PathBuf, _: &'a CancellationToken) -> FileTrashFuture<'a> {
        Box::pin(async move {
            if let Some(name) = self.take_name.lock().unwrap().take() {
                std::fs::write(name, "took the name").unwrap();
                return Err(TrashUnavailable);
            }
            if !self.available.load(Ordering::SeqCst) {
                return Err(TrashUnavailable);
            }
            let index = self.count.fetch_add(1, Ordering::SeqCst);
            tokio::fs::rename(&path, self.folder.join(index.to_string()))
                .await
                .map_err(|_| TrashUnavailable)
        })
    }
}

pub(super) struct Fixture {
    pub(super) harness: Harness,
    pub(super) agent: ClientPrincipal,
    /// The thread's folder: a clone whose `origin` is `remote`.
    pub(super) repo: PathBuf,
    remote: PathBuf,
    trash: Arc<TestTrash>,
    _folders: [tempfile::TempDir; 3],
}

/// A thread whose worktree is a repository with one pushed commit (`a.txt`) on `main`.
async fn fixture() -> Fixture {
    fixture_with(|_| {}).await
}

/// [`fixture`] whose registry also holds the methods `register` adds (slice X7's UI intents).
pub(super) async fn fixture_with(register: impl FnOnce(&mut RpcRegistry)) -> Fixture {
    let folders = [
        tempfile::tempdir().expect("repository"),
        tempfile::tempdir().expect("remote"),
        tempfile::tempdir().expect("trash"),
    ];
    let repo = super::canonical(folders[0].path());
    let remote = super::canonical(folders[1].path());
    git(&remote, &["init", "-q", "--bare", "-b", "main"]);
    git(&repo, &["init", "-q", "-b", "main"]);
    for (key, value) in [
        ("user.name", "BiBCode Test"),
        ("user.email", "bibcode@example.invalid"),
        ("core.autocrlf", "false"),
        ("commit.gpgsign", "false"),
    ] {
        git(&repo, &["config", key, value]);
    }
    std::fs::write(repo.join("a.txt"), "a\n").unwrap();
    git(&repo, &["add", "a.txt"]);
    git(&repo, &["commit", "-q", "-m", "base"]);
    git(
        &repo,
        &["remote", "add", "origin", &remote.to_string_lossy()],
    );
    git(&repo, &["push", "-q", "-u", "origin", "main"]);

    // The Git handlers resolve a folder's project from their own store.
    let database = Database::open_in_memory().await.expect("database");
    database
        .call(|connection| {
            run_migrations(connection, None)?;
            Ok(())
        })
        .await
        .expect("migrations");
    let projects = Repositories::new(database);
    projects
        .upsert_project(ProjectionProject {
            project_id: "p1".to_owned(),
            title: "Project".to_owned(),
            workspace_root: repo.to_string_lossy().into_owned(),
            default_model_selection: None,
            scripts: json!([]),
            worktree_discovery: json!({}),
            worktree_repository_key: None,
            created_at: CREATED_AT.to_owned(),
            updated_at: CREATED_AT.to_owned(),
            deleted_at: None,
            repository_identity: None,
            code_review_prompt: String::new(),
        })
        .await
        .expect("project");
    let repository = Arc::new(GitRepository::default());
    let availability = WorkspaceAvailabilityRegistry::new();
    let catalog = WorktreeCatalogService::new_with_availability_registry(
        Arc::new(projects.clone()),
        repository.clone(),
        availability.clone(),
    );
    let trash = Arc::new(TestTrash {
        folder: folders[2].path().to_path_buf(),
        available: AtomicBool::new(true),
        count: AtomicUsize::new(0),
        take_name: std::sync::Mutex::new(None),
    });
    let manager = GitManagerRpcServices::with_dependencies(
        repository.clone(),
        StatusBroadcaster::new(repository.clone(), Duration::from_secs(3_600), 8),
        catalog,
        projects,
        availability,
        trash.clone(),
    );
    let vcs = GitVcsRpcServices::with_repository(repository, Arc::default());
    let harness = Harness::with_methods(move |registry| {
        register_git_vcs_rpc(registry, vcs);
        register_git_manager_rpc(registry, manager);
        register(registry);
    })
    .await;
    harness
        .engine
        .dispatch(command(json!({
            "type": "thread.create", "commandId": "create-git-thread", "threadId": THREAD,
            "projectId": "p1", "title": "Git",
            "modelSelection": { "instanceId": "codex", "model": "gpt-5" },
            "runtimeMode": "approval-required", "interactionMode": "default", "branch": "main",
            "worktreePath": repo, "createdAt": CREATED_AT,
        })))
        .await
        .expect("thread created");
    let (agent, _) = harness.agent(McpAccess::ApprovalRequired).await;
    Fixture {
        harness,
        agent,
        repo,
        remote,
        trash,
        _folders: folders,
    }
}

impl Fixture {
    pub(super) async fn call(&self, tool: &str, mut arguments: Value) -> Value {
        arguments["threadId"] = THREAD.into();
        self.harness.call(&self.agent, tool, arguments).await
    }

    /// Runs `tool` with `arguments` on its own task under `token`.
    #[cfg(unix)]
    fn spawn(
        &self,
        tool: &'static str,
        mut arguments: Value,
        token: CancellationToken,
    ) -> tokio::task::JoinHandle<Value> {
        arguments["threadId"] = THREAD.into();
        let Value::Object(arguments) = arguments else {
            unreachable!("arguments are an object");
        };
        let (control, agent) = (self.harness.control.clone(), self.agent.clone());
        tokio::spawn(async move { control.call(&agent, tool, &arguments, None, token).await })
    }

    pub(super) fn write(&self, path: &str, text: &str) {
        let path = self.repo.join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    fn read(&self, path: &str) -> Option<String> {
        std::fs::read_to_string(self.repo.join(path)).ok()
    }

    pub(super) fn git(&self, args: &[&str]) -> String {
        git(&self.repo, args)
    }

    fn remote_git(&self, args: &[&str]) -> String {
        git(&self.remote, args)
    }

    /// A second clone that pushes a commit `subject` to `main`, as another person would.
    fn push_from_elsewhere(&self, subject: &str) -> String {
        let other = tempfile::tempdir().expect("other clone");
        git(
            other.path(),
            &["clone", "-q", &self.remote.to_string_lossy(), "."],
        );
        std::fs::write(other.path().join(format!("{subject}.txt")), subject).unwrap();
        git(other.path(), &["add", "."]);
        git(other.path(), &["commit", "-q", "-m", subject]);
        git(other.path(), &["push", "-q", "origin", "main"]);
        git(other.path(), &["rev-parse", "HEAD"])
    }

    fn context(&self) -> RpcSessionContext {
        RpcSessionContext::authenticated(self.agent.principal.clone(), self.harness.auth.clone())
    }
}

fn error(result: &Value) -> &Value {
    &result["structuredContent"]["error"]
}

#[tokio::test]
async fn stage_commit_and_push_land_on_the_bare_remote() {
    let fixture = fixture().await;
    fixture.write("src/new.txt", "new\n");
    let staged = fixture.call("git_stage", json!({ "paths": ["src"] })).await;
    let staged = structured(&staged);
    assert_eq!(staged["staged"], json!(["src"]));
    assert_eq!(staged["threadId"], THREAD);
    assert_eq!(staged["status"]["branch"], "main");
    assert_eq!(
        fixture.git(&["diff", "--cached", "--name-only"]),
        "src/new.txt"
    );

    let committed = fixture
        .call(
            "git_commit",
            json!({ "summary": "Add new", "description": "With a body." }),
        )
        .await;
    let sha = structured(&committed)["sha"].as_str().unwrap().to_owned();
    assert_eq!(fixture.git(&["rev-parse", "HEAD"]), sha);
    assert_eq!(structured(&committed)["status"]["ahead"], 1);

    let pushed = fixture.call("git_push", json!({})).await;
    let pushed = structured(&pushed);
    assert_eq!(pushed["operation"], "push");
    assert_eq!(pushed["remote"], "origin");
    assert_eq!(pushed["branch"], "main");
    assert_eq!(pushed["status"]["ahead"], 0);
    assert_eq!(fixture.remote_git(&["rev-parse", "main"]), sha);
    assert_eq!(
        fixture.remote_git(&["log", "-1", "--format=%B", "main"]),
        "Add new\n\nWith a body."
    );

    // Unstaging takes the same literal paths.
    fixture.write("a.txt", "changed\n");
    structured(
        &fixture
            .call("git_stage", json!({ "paths": ["a.txt"] }))
            .await,
    );
    let unstaged = fixture
        .call("git_unstage", json!({ "paths": ["a.txt"] }))
        .await;
    assert_eq!(structured(&unstaged)["unstaged"], json!(["a.txt"]));
    assert_eq!(fixture.git(&["diff", "--cached", "--name-only"]), "");
    fixture.harness.shutdown().await;
}

#[tokio::test]
async fn a_push_updates_the_upstream_branch_whatever_its_name_there() {
    let fixture = fixture().await;
    fixture.git(&["switch", "-q", "-c", "local-name"]);
    fixture.git(&["push", "-q", "origin", "local-name:remote-name"]);
    fixture.git(&["branch", "--set-upstream-to=origin/remote-name"]);
    fixture.git(&["commit", "-q", "--allow-empty", "-m", "more"]);
    let pushed = fixture.call("git_push", json!({})).await;
    assert_eq!(structured(&pushed)["operation"], "push");
    assert_eq!(
        fixture.remote_git(&["rev-parse", "remote-name"]),
        fixture.git(&["rev-parse", "HEAD"])
    );
    assert_eq!(branches(&fixture.remote), "main\nremote-name");
    fixture.harness.shutdown().await;
}

#[tokio::test]
async fn one_key_makes_one_commit_and_another_call_under_it_is_a_conflict() {
    let fixture = fixture().await;
    fixture.write("b.txt", "b\n");
    structured(
        &fixture
            .call("git_stage", json!({ "paths": ["b.txt"] }))
            .await,
    );
    let arguments = json!({ "summary": "Add b", "clientRequestId": "commit-1" });
    let first = fixture.call("git_commit", arguments.clone()).await;
    let second = fixture.call("git_commit", arguments).await;
    assert_eq!(structured(&first)["sha"], structured(&second)["sha"]);
    assert_eq!(fixture.git(&["rev-list", "--count", "HEAD"]), "2");
    let other = fixture
        .call(
            "git_commit",
            json!({ "summary": "Something else", "clientRequestId": "commit-1" }),
        )
        .await;
    assert_eq!(error_tag(&other), "idempotency_conflict");
    // A tool without a key takes no key.
    let refused = fixture
        .call(
            "git_stage",
            json!({ "paths": ["b.txt"], "clientRequestId": "stage-1" }),
        )
        .await;
    assert_eq!(error_tag(&refused), "McpInvalidArgumentError");
    fixture.harness.shutdown().await;
}

#[tokio::test]
async fn a_force_push_after_the_remote_moved_is_refused_until_a_fetch() {
    let fixture = fixture().await;
    let theirs = fixture.push_from_elsewhere("theirs");
    fixture.write("ours.txt", "ours\n");
    fixture.git(&["add", "ours.txt"]);
    fixture.git(&["commit", "-q", "-m", "ours"]);
    let ours = fixture.git(&["rev-parse", "HEAD"]);

    let refused = fixture.call("git_force_push", json!({})).await;
    assert_eq!(error_tag(&refused), "GitOperationFailedError");
    assert!(error(&refused)["code"].is_string(), "{refused}");
    assert_eq!(fixture.remote_git(&["rev-parse", "main"]), theirs);

    let fetched = fixture.call("git_fetch", json!({})).await;
    let fetched = structured(&fetched);
    assert_eq!(fetched["operation"], "fetch");
    assert_eq!(fetched["status"]["behind"], 1);
    let forced = fixture.call("git_force_push", json!({})).await;
    assert_eq!(structured(&forced)["operation"], "force-push");
    assert_eq!(fixture.remote_git(&["rev-parse", "main"]), ours);
    fixture.harness.shutdown().await;
}

#[tokio::test]
async fn fetch_pull_and_revert_follow_the_remote() {
    let fixture = fixture().await;
    let theirs = fixture.push_from_elsewhere("theirs");
    let pulled = fixture.call("git_pull", json!({})).await;
    let pulled = structured(&pulled);
    assert_eq!(pulled["operation"], "pull");
    assert_eq!(pulled["status"]["behind"], 0);
    assert_eq!(fixture.git(&["rev-parse", "HEAD"]), theirs);

    let reverted = fixture
        .call("git_revert_commit", json!({ "sha": theirs }))
        .await;
    assert_eq!(structured(&reverted)["operation"], "revert");
    assert!(
        fixture
            .git(&["log", "-1", "--format=%s"])
            .starts_with("Revert"),
    );
    assert!(fixture.read("theirs.txt").is_none());
    for sha in ["--hard", "a b"] {
        let refused = fixture
            .call("git_revert_commit", json!({ "sha": sha }))
            .await;
        assert_eq!(error_tag(&refused), "McpInvalidArgumentError", "{sha}");
    }
    let unknown_remote = fixture
        .call("git_fetch", json!({ "remote": "elsewhere" }))
        .await;
    assert_eq!(error_tag(&unknown_remote), "McpInvalidArgumentError");
    fixture.harness.shutdown().await;
}

/// Git accepts a configured remote named like an option; neither the tools' implicit choice
/// nor the handler, for any caller, may pass it to Git where it would be read as one.
#[tokio::test]
async fn a_configured_remote_named_like_an_option_is_never_passed_to_git() {
    let fixture = fixture().await;
    let url = fixture.remote.to_string_lossy().into_owned();
    fixture.git(&["remote", "remove", "origin"]);
    fixture.git(&["config", "remote.--all.url", &url]);
    fixture.git(&[
        "config",
        "remote.--all.fetch",
        "+refs/heads/*:refs/remotes/--all/*",
    ]);
    // The sole remote is the implicit choice.
    for tool in ["git_fetch", "git_pull", "git_push"] {
        let refused = fixture.call(tool, json!({})).await;
        assert_eq!(
            error_tag(&refused),
            "McpInvalidArgumentError",
            "{tool} {refused}"
        );
    }
    // As the upstream's remote too.
    fixture.git(&["config", "branch.main.remote", "--all"]);
    fixture.git(&["config", "branch.main.merge", "refs/heads/main"]);
    fixture.git(&["config", "remote.origin.url", &url]);
    for tool in ["git_fetch", "git_push"] {
        let refused = fixture.call(tool, json!({})).await;
        assert_eq!(
            error_tag(&refused),
            "McpInvalidArgumentError",
            "{tool} {refused}"
        );
    }

    let registry = fixture.harness.control.registry();
    let (cwd, project) = (fixture.repo.to_string_lossy().into_owned(), "p1");
    for payload in [
        json!({ "_tag": "fetch", "cwd": cwd, "projectId": project, "remote": "--all" }),
        json!({ "_tag": "pull", "cwd": cwd, "projectId": project, "remote": "--all" }),
        json!({ "_tag": "push", "cwd": cwd, "projectId": project, "remote": "--all", "localBranch": "main", "remoteBranch": null, "pushTags": false }),
        json!({ "_tag": "push", "cwd": cwd, "projectId": project, "remote": "origin", "localBranch": "--all", "remoteBranch": null, "pushTags": false }),
        json!({ "_tag": "publish-branch", "cwd": cwd, "projectId": project, "remote": "--all", "localBranch": "main", "remoteBranch": null, "pushTags": false }),
        json!({ "_tag": "force-push", "cwd": cwd, "projectId": project, "remote": "--all", "localBranch": "main", "remoteBranch": null, "pushTags": false }),
    ] {
        let refused = registry
            .invoke_local_stream(
                "gitManager.runOperation",
                payload.clone(),
                fixture.context(),
                CancellationToken::new(),
                Duration::from_secs(60),
            )
            .await
            .expect_err("an option-like name is refused");
        assert_eq!(refused["code"], "invalid-request", "{payload} {refused}");
    }
    fixture.harness.shutdown().await;
}

/// A file the trash refused whose name was taken meanwhile is in BiBCode's staging folder:
/// `git_discard` says where, never lists it as kept in place, and `permanent` does not delete
/// what took its name.
#[cfg(unix)]
#[tokio::test]
async fn a_discard_the_trash_refused_after_its_name_was_taken_says_where_the_file_is() {
    let fixture = fixture().await;
    fixture.write("stranded.txt", "old\n");
    *fixture.trash.take_name.lock().unwrap() = Some(fixture.repo.join("stranded.txt"));

    let discarded = fixture
        .call(
            "git_discard",
            json!({ "paths": ["stranded.txt"], "permanent": true }),
        )
        .await;

    let discarded = structured(&discarded);
    assert_eq!(discarded["trashUnavailable"], json!([]));
    assert_eq!(discarded["permanentlyDiscarded"], json!([]));
    let kept = &discarded["keptInStaging"][0];
    assert_eq!(kept["path"], "stranded.txt");
    let staged_at = kept["stagedAt"].as_str().expect("stagedAt");
    assert!(
        staged_at.starts_with("bibcode-discard/") && staged_at.ends_with("/stranded.txt"),
        "{staged_at}"
    );
    assert_eq!(
        fixture.read("stranded.txt").as_deref(),
        Some("took the name")
    );
    fixture.harness.shutdown().await;
}

#[tokio::test]
async fn discard_trashes_files_or_reports_that_the_trash_cannot_take_them() {
    let fixture = fixture().await;
    fixture.write("a.txt", "changed\n");
    let discarded = fixture
        .call("git_discard", json!({ "paths": ["a.txt"] }))
        .await;
    let discarded = structured(&discarded);
    assert_eq!(discarded["trashed"], json!(["a.txt"]));
    assert_eq!(fixture.read("a.txt").as_deref(), Some("a\n"));
    assert_eq!(discarded["status"]["hasWorkingTreeChanges"], false);

    fixture.trash.available.store(false, Ordering::SeqCst);
    fixture.write("b.txt", "untracked\n");
    let kept = fixture
        .call("git_discard", json!({ "paths": ["b.txt"] }))
        .await;
    assert_eq!(structured(&kept)["trashUnavailable"], json!(["b.txt"]));
    assert!(fixture.read("b.txt").is_some());
    let gone = fixture
        .call(
            "git_discard",
            json!({ "paths": ["b.txt"], "permanent": true }),
        )
        .await;
    assert_eq!(structured(&gone)["permanentlyDiscarded"], json!(["b.txt"]));
    assert!(fixture.read("b.txt").is_none());
    fixture.harness.shutdown().await;
}

#[tokio::test]
async fn undo_commit_returns_the_message_and_keeps_the_changes() {
    let fixture = fixture().await;
    fixture.write("c.txt", "c\n");
    structured(
        &fixture
            .call("git_stage", json!({ "paths": ["c.txt"] }))
            .await,
    );
    structured(
        &fixture
            .call(
                "git_commit",
                json!({ "summary": "Undo me", "description": "The body." }),
            )
            .await,
    );
    let undone = fixture.call("git_undo_commit", json!({})).await;
    let undone = structured(&undone);
    assert_eq!(undone["summary"], "Undo me");
    assert_eq!(undone["description"], "The body.");
    assert_eq!(fixture.git(&["rev-list", "--count", "HEAD"]), "1");
    assert_eq!(fixture.read("c.txt").as_deref(), Some("c\n"));
    // The base commit was pushed, so it is not undone.
    let refused = fixture.call("git_undo_commit", json!({})).await;
    assert_eq!(error(&refused)["code"], "commit-not-local");
    fixture.harness.shutdown().await;
}

/// Creates `feature` without switching to it and publishes it to `origin`.
async fn publish_feature(fixture: &Fixture) {
    let created = fixture
        .call(
            "git_create_branch",
            json!({ "name": "feature", "checkout": false }),
        )
        .await;
    assert_eq!(structured(&created)["operation"], "branch-create");
    let published = fixture
        .call("git_push", json!({ "branch": "feature" }))
        .await;
    assert_eq!(structured(&published)["operation"], "publish-branch");
    assert_eq!(
        fixture.git(&["rev-parse", "--abbrev-ref", "feature@{upstream}"]),
        "origin/feature"
    );
}

fn branches(cwd: &Path) -> String {
    git(cwd, &["branch", "--format=%(refname:short)"])
}

#[tokio::test]
async fn delete_branch_with_delete_remote_removes_both_branches() {
    let fixture = fixture().await;
    publish_feature(&fixture).await;
    assert_eq!(branches(&fixture.remote), "feature\nmain");
    let deleted = fixture
        .call(
            "git_delete_branch",
            json!({ "name": "feature", "deleteRemote": true }),
        )
        .await;
    let deleted = structured(&deleted);
    assert_eq!(deleted["local"], "deleted");
    assert_eq!(deleted["remote"], "deleted");
    assert_eq!(branches(&fixture.repo), "main");
    assert_eq!(branches(&fixture.remote), "main");

    // Without an upstream nothing is deleted.
    structured(
        &fixture
            .call(
                "git_create_branch",
                json!({ "name": "solo", "checkout": false }),
            )
            .await,
    );
    let refused = fixture
        .call(
            "git_delete_branch",
            json!({ "name": "solo", "deleteRemote": true }),
        )
        .await;
    assert_eq!(error(&refused)["code"], "no-upstream");
    assert_eq!(branches(&fixture.repo), "main\nsolo");
    let local_only = fixture
        .call("git_delete_branch", json!({ "name": "solo" }))
        .await;
    assert_eq!(structured(&local_only)["remote"], "not-requested");
    assert_eq!(branches(&fixture.repo), "main");
    fixture.harness.shutdown().await;
}

/// #406: the remote check runs before the local delete, so a refused remote default leaves the
/// local branch in place.
#[tokio::test]
async fn delete_branch_with_delete_remote_checks_the_remote_before_deleting_locally() {
    let fixture = fixture().await;
    fixture.git(&["branch", "--track", "mainline", "origin/main"]);
    let refused = fixture
        .call(
            "git_delete_branch",
            json!({ "name": "mainline", "deleteRemote": true }),
        )
        .await;
    assert_eq!(error(&refused)["code"], "default-branch", "{refused}");
    assert_eq!(branches(&fixture.repo), "main\nmainline");
    assert_eq!(branches(&fixture.remote), "main");
    fixture.harness.shutdown().await;
}

#[tokio::test]
async fn a_refused_remote_delete_is_a_partial_outcome_that_replays_and_recovers() {
    let fixture = fixture().await;
    publish_feature(&fixture).await;
    fixture.remote_git(&["config", "receive.denyDeletes", "true"]);
    let arguments = json!({ "name": "feature", "deleteRemote": true, "clientRequestId": "del-1" });
    let partial = fixture.call("git_delete_branch", arguments.clone()).await;
    assert_eq!(error_tag(&partial), "McpPartialOutcomeError");
    let outcome = error(&partial);
    assert_eq!(outcome["local"], "deleted");
    assert_eq!(outcome["remote"], "failed");
    assert_eq!(outcome["remoteName"], "origin");
    assert_eq!(outcome["remoteBranch"], "feature");
    assert_eq!(outcome["recovery"]["tool"], "git_delete_remote_branch");
    assert_eq!(
        outcome["recovery"]["arguments"],
        json!({ "remote": "origin", "branch": "feature" })
    );
    assert_eq!(branches(&fixture.repo), "main");
    assert_eq!(branches(&fixture.remote), "feature\nmain");

    // A keyed retry replays the partial: the truth, not a second attempt.
    let replayed = fixture.call("git_delete_branch", arguments).await;
    assert_eq!(error(&replayed), outcome);
    assert_eq!(branches(&fixture.repo), "main");
    assert_eq!(branches(&fixture.remote), "feature\nmain");

    fixture.remote_git(&["config", "receive.denyDeletes", "false"]);
    let recovered = fixture
        .call(
            "git_delete_remote_branch",
            outcome["recovery"]["arguments"].clone(),
        )
        .await;
    assert_eq!(structured(&recovered)["operation"], "remote-branch-delete");
    assert_eq!(branches(&fixture.remote), "main");
    for (remote, branch) in [("elsewhere", "main"), ("origin", "-x"), ("origin", "a:b")] {
        let refused = fixture
            .call(
                "git_delete_remote_branch",
                json!({ "remote": remote, "branch": branch }),
            )
            .await;
        assert!(refused["isError"] == true, "{remote} {branch}");
    }
    assert_eq!(branches(&fixture.remote), "main");
    fixture.harness.shutdown().await;
}

/// Marks the fixture's thread deleted, as deleting it in BiBCode does.
async fn delete_thread(fixture: &Fixture) {
    fixture
        .harness
        .repositories
        .database()
        .call(|connection| {
            connection.execute(
                "UPDATE projection_threads SET deleted_at = ? WHERE thread_id = ?",
                [CREATED_AT, THREAD],
            )?;
            Ok(())
        })
        .await
        .unwrap();
}

/// A keyed retry returns its recorded outcome after the thread is deleted: the folder is
/// resolved inside the recorded work, never before the outcome is read. The status summary is
/// then null, since the thread no longer names a folder. A partial branch delete keeps the
/// remote target its recovery needs.
#[tokio::test]
async fn a_recorded_outcome_is_returned_after_its_thread_is_deleted() {
    let fixture = fixture().await;
    fixture.write("b.txt", "b\n");
    structured(
        &fixture
            .call("git_stage", json!({ "paths": ["b.txt"] }))
            .await,
    );
    let commit = json!({ "summary": "Add b", "clientRequestId": "commit-then-delete" });
    let committed = fixture.call("git_commit", commit.clone()).await;
    let sha = structured(&committed)["sha"].clone();
    assert!(sha.is_string(), "{committed}");
    publish_feature(&fixture).await;
    fixture.remote_git(&["config", "receive.denyDeletes", "true"]);
    let delete = json!({ "name": "feature", "deleteRemote": true, "clientRequestId": "partial-then-delete" });
    let partial = fixture.call("git_delete_branch", delete.clone()).await;
    assert_eq!(error_tag(&partial), "McpPartialOutcomeError");
    let outcome = error(&partial).clone();

    delete_thread(&fixture).await;

    let again = fixture.call("git_commit", commit).await;
    assert_eq!(structured(&again)["sha"], sha, "{again}");
    assert_eq!(structured(&again)["status"], Value::Null);
    assert_eq!(fixture.git(&["rev-list", "--count", "HEAD"]), "2");
    let again = fixture.call("git_delete_branch", delete).await;
    assert_eq!(error(&again), &outcome, "{again}");
    assert_eq!(
        error(&again)["recovery"]["arguments"],
        json!({ "remote": "origin", "branch": "feature" })
    );

    // A new call on the deleted thread is refused.
    let refused = fixture
        .call(
            "git_commit",
            json!({ "summary": "Again", "clientRequestId": "after-delete" }),
        )
        .await;
    assert_eq!(error_tag(&refused), "McpThreadNotFoundError");
    fixture.harness.shutdown().await;
}

#[tokio::test]
async fn a_dirty_switch_is_blocked_with_its_reason_and_stash_carries_the_changes() {
    let fixture = fixture().await;
    structured(
        &fixture
            .call(
                "git_create_branch",
                json!({ "name": "other", "startPoint": "main", "checkout": false }),
            )
            .await,
    );
    fixture.git(&["commit", "-q", "--allow-empty", "-m", "ahead"]);
    fixture.write("a.txt", "dirty\n");
    let blocked = fixture
        .call("git_switch_branch", json!({ "name": "other" }))
        .await;
    assert_eq!(error_tag(&blocked), "GitOperationFailedError", "{blocked}");
    assert!(error(&blocked)["code"].is_string(), "{blocked}");
    assert!(error(&blocked)["blocked"].is_object(), "{blocked}");
    assert_eq!(fixture.git(&["branch", "--show-current"]), "main");

    let switched = fixture
        .call(
            "git_switch_branch",
            json!({ "name": "other", "carryChanges": "stash" }),
        )
        .await;
    let switched = structured(&switched);
    assert_eq!(switched["stashed"], true);
    assert_eq!(switched["status"]["branch"], "other");
    assert_eq!(fixture.read("a.txt").as_deref(), Some("a\n"));
    assert_eq!(fixture.git(&["stash", "list"]).lines().count(), 1);

    // A clean folder has nothing to stash; the switch still happens.
    let back = fixture
        .call(
            "git_switch_branch",
            json!({ "name": "main", "carryChanges": "stash" }),
        )
        .await;
    assert_eq!(structured(&back)["stashed"], false);
    assert_eq!(fixture.git(&["branch", "--show-current"]), "main");
    fixture.harness.shutdown().await;
}

/// The thread's recorded branch, which the sidebar and the chat header show.
async fn thread_branch(fixture: &Fixture) -> Option<String> {
    fixture
        .harness
        .repositories
        .get_thread(THREAD.to_owned())
        .await
        .unwrap()
        .unwrap()
        .branch
}

/// The thread's branch follows the checkout an agent makes, as it does after the Source
/// Control panel's own switch, even while no client shows the thread.
#[tokio::test]
async fn the_thread_branch_follows_an_agents_checkout() {
    let fixture = fixture().await;
    structured(
        &fixture
            .call("git_create_branch", json!({ "name": "feature" }))
            .await,
    );
    assert_eq!(thread_branch(&fixture).await.as_deref(), Some("feature"));
    structured(
        &fixture
            .call("git_switch_branch", json!({ "name": "main" }))
            .await,
    );
    assert_eq!(thread_branch(&fixture).await.as_deref(), Some("main"));
    // The label never names a branch the agent deleted: it moves to the folder's checkout.
    structured(
        &fixture
            .call("git_switch_branch", json!({ "name": "feature" }))
            .await,
    );
    fixture.git(&["checkout", "-q", "main"]);
    structured(
        &fixture
            .call(
                "git_delete_branch",
                json!({ "name": "feature", "force": true }),
            )
            .await,
    );
    assert_eq!(thread_branch(&fixture).await.as_deref(), Some("main"));
    fixture.harness.shutdown().await;
}

/// A retry that replays a stored outcome ran no Git: a branch a person switched to since is
/// theirs, and is never recorded as the agent's.
#[tokio::test]
async fn a_replayed_branch_outcome_never_records_a_persons_switch() {
    let fixture = fixture().await;
    structured(
        &fixture
            .call(
                "git_create_branch",
                json!({ "name": "old", "checkout": false }),
            )
            .await,
    );
    let delete = json!({ "name": "old", "force": true, "clientRequestId": "delete-old" });
    structured(&fixture.call("git_delete_branch", delete.clone()).await);
    assert_eq!(thread_branch(&fixture).await.as_deref(), Some("main"));

    fixture.git(&["checkout", "-q", "-b", "persons"]);
    structured(&fixture.call("git_delete_branch", delete).await);
    assert_eq!(thread_branch(&fixture).await.as_deref(), Some("main"));
    fixture.harness.shutdown().await;
}

#[tokio::test]
async fn paths_that_leave_the_folder_or_use_pathspec_magic_are_refused() {
    let fixture = fixture().await;
    fixture.write("src/b.txt", "b\n");
    fixture.write("a.txt", "changed\n");
    for path in [
        "../outside",
        "/etc/passwd",
        ":(glob)**",
        "*.txt",
        "src/[ab].txt",
    ] {
        let refused = fixture.call("git_stage", json!({ "paths": [path] })).await;
        assert_eq!(error_tag(&refused), "McpInvalidArgumentError", "{path}");
    }
    assert_eq!(fixture.git(&["diff", "--cached", "--name-only"]), "");

    // Called directly, as the Source Control panel does, the handler takes paths literally.
    let registry = fixture.harness.control.registry();
    let magic = registry
        .invoke_local(
            "vcs.stageFiles",
            json!({ "cwd": fixture.repo, "filePaths": [":(glob)**"] }),
            fixture.context(),
            CancellationToken::new(),
        )
        .await;
    assert!(magic.is_err(), "{magic:?}");
    assert_eq!(fixture.git(&["diff", "--cached", "--name-only"]), "");
    registry
        .invoke_local(
            "vcs.stageFiles",
            json!({ "cwd": fixture.repo, "filePaths": ["src"] }),
            fixture.context(),
            CancellationToken::new(),
        )
        .await
        .expect("a folder stages");
    assert_eq!(
        fixture.git(&["diff", "--cached", "--name-only"]),
        "src/b.txt"
    );
    fixture.harness.shutdown().await;
}

#[cfg(unix)]
#[tokio::test]
async fn a_discard_through_a_symlinked_folder_that_leaves_the_worktree_is_refused() {
    let fixture = fixture().await;
    let outside = tempfile::tempdir().expect("outside");
    std::fs::write(outside.path().join("victim.txt"), "keep\n").unwrap();
    std::os::unix::fs::symlink(outside.path(), fixture.repo.join("link")).unwrap();
    let refused = fixture
        .call(
            "git_discard",
            json!({ "paths": ["link/victim.txt"], "permanent": true }),
        )
        .await;
    assert_eq!(error_tag(&refused), "McpInvalidArgumentError");
    // The handler refuses it too, for any caller.
    let direct = fixture
        .harness
        .control
        .registry()
        .invoke_local(
            "gitManager.discard",
            json!({ "cwd": fixture.repo, "paths": ["link/victim.txt"], "permitPermanent": true }),
            fixture.context(),
            CancellationToken::new(),
        )
        .await;
    assert!(direct.is_err(), "{direct:?}");
    assert_eq!(
        std::fs::read_to_string(outside.path().join("victim.txt")).unwrap(),
        "keep\n"
    );
    assert_eq!(fixture.trash.count.load(Ordering::SeqCst), 0);
    fixture.harness.shutdown().await;
}

/// Installs a `pre-receive` hook on the remote that runs `script`.
#[cfg(unix)]
fn hook(fixture: &Fixture, script: &str) {
    use std::os::unix::fs::PermissionsExt;
    let path = fixture.remote.join("hooks/pre-receive");
    std::fs::write(&path, format!("#!/bin/sh\n{script}\n")).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
}

#[cfg(unix)]
async fn until(mut done: impl FnMut() -> bool) {
    for _ in 0..400 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("the condition never held");
}

#[cfg(unix)]
#[tokio::test]
async fn a_cancelled_keyed_push_still_lands_and_its_retry_returns_the_outcome() {
    let fixture = fixture().await;
    let started = fixture.remote.join("push-started");
    hook(
        &fixture,
        &format!("touch '{}'\nsleep 2", started.to_string_lossy()),
    );
    fixture.git(&["commit", "-q", "--allow-empty", "-m", "slow"]);
    let head = fixture.git(&["rev-parse", "HEAD"]);
    let token = CancellationToken::new();
    let arguments = json!({ "clientRequestId": "push-1" });
    let call = fixture.spawn("git_push", arguments.clone(), token.clone());
    until(|| started.exists()).await;
    token.cancel();
    assert_eq!(error_tag(&call.await.unwrap()), "McpCancelledError");
    // The retry waits for the work it started, then reads its outcome.
    let retried = fixture.call("git_push", arguments.clone()).await;
    assert_eq!(structured(&retried)["operation"], "push");
    assert_eq!(fixture.remote_git(&["rev-parse", "main"]), head);
    let again = fixture.call("git_push", arguments).await;
    assert_eq!(structured(&again)["operation"], "push");
    fixture.harness.shutdown().await;
}

#[cfg(unix)]
#[tokio::test]
async fn turning_mcp_off_mid_push_records_unknown() {
    let fixture = fixture().await;
    let started = fixture.remote.join("push-started");
    hook(
        &fixture,
        &format!("touch '{}'\nsleep 30", started.to_string_lossy()),
    );
    fixture.git(&["commit", "-q", "--allow-empty", "-m", "slow"]);
    let arguments = json!({ "clientRequestId": "push-off" });
    let call = fixture.spawn("git_push", arguments.clone(), CancellationToken::new());
    until(|| started.exists()).await;
    fixture
        .harness
        .settings
        .send_modify(|settings| settings.enabled = false);
    let interrupted = tokio::time::timeout(Duration::from_secs(20), call)
        .await
        .expect("the push stops")
        .unwrap();
    assert_eq!(error_tag(&interrupted), "McpOutcomeUnknownError");
    assert_eq!(error(&interrupted)["reason"], "mcp-disabled");
    fixture
        .harness
        .settings
        .send_modify(|settings| settings.enabled = true);
    let retried = fixture.call("git_push", arguments).await;
    assert_eq!(error_tag(&retried), "McpOutcomeUnknownError");
    fixture.harness.shutdown().await;
}

#[cfg(unix)]
async fn row_state(fixture: &Fixture, key: &str) -> String {
    let key = key.to_owned();
    fixture
        .harness
        .repositories
        .database()
        .call(move |connection| {
            Ok(connection.query_row(
                "SELECT state FROM mcp_tool_requests WHERE client_request_id = ?",
                [key],
                |row| row.get(0),
            )?)
        })
        .await
        .unwrap()
}

/// The local branch is gone when the remote deletion stops reporting: the outcome keeps the
/// known local deletion and the remote target it captured, and is recorded `unknown`.
#[cfg(unix)]
#[tokio::test]
async fn a_remote_delete_that_stops_reporting_keeps_the_local_deletion_and_its_target() {
    let fixture = fixture().await;
    publish_feature(&fixture).await;
    let started = fixture.remote.join("delete-started");
    hook(
        &fixture,
        &format!("touch '{}'\nsleep 30", started.to_string_lossy()),
    );
    let arguments =
        json!({ "name": "feature", "deleteRemote": true, "clientRequestId": "del-cut" });
    let call = fixture.spawn(
        "git_delete_branch",
        arguments.clone(),
        CancellationToken::new(),
    );
    until(|| started.exists()).await;
    fixture
        .harness
        .settings
        .send_modify(|settings| settings.enabled = false);
    let cut = tokio::time::timeout(Duration::from_secs(20), call)
        .await
        .expect("the deletion stops")
        .unwrap();
    assert_eq!(error_tag(&cut), "McpPartialOutcomeError", "{cut}");
    let outcome = error(&cut).clone();
    assert_eq!(outcome["local"], "deleted");
    assert_eq!(outcome["remote"], "unknown");
    assert_eq!(outcome["outcome"], "unknown");
    assert_eq!(outcome["remoteName"], "origin");
    assert_eq!(outcome["remoteBranch"], "feature");
    assert_eq!(
        outcome["recovery"]["arguments"],
        json!({ "remote": "origin", "branch": "feature" })
    );
    assert_eq!(branches(&fixture.repo), "main");
    assert_eq!(row_state(&fixture, "del-cut").await, "unknown");
    fixture
        .harness
        .settings
        .send_modify(|settings| settings.enabled = true);
    let replayed = fixture.call("git_delete_branch", arguments).await;
    assert_eq!(error(&replayed), &outcome);
    fixture.harness.shutdown().await;
}

/// #397 round 2 (Antigravity 4): when the refs cannot be read after a failed delete, whether
/// either branch was deleted is unknown, and the answer says so instead of "nothing deleted".
#[cfg(unix)]
#[tokio::test]
async fn a_failed_delete_branch_whose_refs_cannot_be_read_is_an_unknown_outcome() {
    let fixture = fixture().await;
    publish_feature(&fixture).await;
    let git_dir = fixture.repo.join(".git");
    let moved = fixture.repo.join("git-moved-away");
    hook(
        &fixture,
        &format!(
            "mv '{}' '{}'\nexit 1",
            git_dir.to_string_lossy(),
            moved.to_string_lossy()
        ),
    );
    let failed = fixture
        .call(
            "git_delete_branch",
            json!({ "name": "feature", "deleteRemote": true, "clientRequestId": "del-blind" }),
        )
        .await;
    assert_eq!(error_tag(&failed), "McpPartialOutcomeError", "{failed}");
    let outcome = error(&failed);
    assert_eq!(outcome["local"], "unknown");
    assert_eq!(outcome["remote"], "unknown");
    assert_eq!(outcome["outcome"], "unknown");
    assert_eq!(
        outcome["recovery"]["arguments"],
        json!({ "remote": "origin", "branch": "feature" })
    );
    std::fs::rename(&moved, &git_dir).unwrap();
    assert_eq!(branches(&fixture.repo), "main");
    assert_eq!(branches(&fixture.remote), "feature\nmain");
    fixture.harness.shutdown().await;
}

#[tokio::test]
async fn tools_list_carries_each_tools_hints_and_source_control_off_hides_them() {
    let fixture = fixture().await;
    let listed = fixture.harness.control.tools(&fixture.agent);
    let hints = |name: &str| {
        listed
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == name)
            .unwrap_or_else(|| panic!("{name} is listed"))["annotations"]
            .clone()
    };
    // (destructive, idempotent, open world)
    for (name, expected) in [
        ("git_stage", (false, false, false)),
        ("git_unstage", (false, false, false)),
        ("git_commit", (false, false, false)),
        ("git_undo_commit", (true, false, false)),
        ("git_revert_commit", (false, false, false)),
        ("git_push", (false, false, true)),
        ("git_force_push", (true, false, true)),
        ("git_fetch", (false, true, true)),
        ("git_pull", (false, false, true)),
        ("git_create_branch", (false, false, false)),
        ("git_switch_branch", (false, false, false)),
        ("git_delete_branch", (true, false, true)),
        ("git_delete_remote_branch", (true, false, true)),
        ("git_discard", (true, false, false)),
    ] {
        let hints = hints(name);
        assert_eq!(hints["readOnlyHint"], false, "{name}");
        assert_eq!(
            (
                hints["destructiveHint"].as_bool().unwrap(),
                hints["idempotentHint"].as_bool().unwrap(),
                hints["openWorldHint"].as_bool().unwrap(),
            ),
            expected,
            "{name}"
        );
    }
    fixture.harness.settings.send_modify(|settings| {
        settings.capabilities.source_control = false;
    });
    let listed = fixture.harness.control.tools(&fixture.agent);
    assert!(
        !listed
            .as_array()
            .unwrap()
            .iter()
            .any(|tool| tool["name"].as_str().unwrap().starts_with("git_")),
        "{listed}"
    );
    let refused = fixture.call("git_push", json!({})).await;
    assert_eq!(error_tag(&refused), "McpCapabilityDisabledError");
    fixture.harness.shutdown().await;
}

#[derive(Clone, Default)]
struct CapturedLog(Arc<std::sync::Mutex<Vec<u8>>>);

impl std::io::Write for CapturedLog {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// Logs carry tool names, ids and outcomes, and one line per destructive call, never a path,
/// a commit message or a branch name. In a process of its own, so no sibling test can turn a
/// callsite off for this capture.
#[tokio::test]
async fn the_log_never_sees_a_path_a_commit_message_or_a_branch_name() {
    let Some(child) = crate::test_support::in_own_process(
        "production::mcp_tools_tests::git::the_log_never_sees_a_path_a_commit_message_or_a_branch_name",
    ) else {
        return;
    };
    let log = CapturedLog::default();
    let _logging = tracing::subscriber::set_default(
        tracing_subscriber::fmt()
            .with_ansi(false)
            .with_max_level(tracing::Level::TRACE)
            .with_writer({
                let log = log.clone();
                move || log.clone()
            })
            .finish(),
    );
    let fixture = fixture().await;
    fixture.write("pathcanary.txt", "x\n");
    structured(
        &fixture
            .call("git_stage", json!({ "paths": ["pathcanary.txt"] }))
            .await,
    );
    structured(
        &fixture
            .call("git_commit", json!({ "summary": "MESSAGECANARY" }))
            .await,
    );
    structured(
        &fixture
            .call(
                "git_create_branch",
                json!({ "name": "branchcanary", "checkout": false }),
            )
            .await,
    );
    structured(
        &fixture
            .call("git_delete_branch", json!({ "name": "branchcanary" }))
            .await,
    );
    fixture.write("discardcanary.txt", "x\n");
    structured(
        &fixture
            .call("git_discard", json!({ "paths": ["discardcanary.txt"] }))
            .await,
    );
    // A refused call is logged at the boundary too.
    fixture
        .call("git_switch_branch", json!({ "name": "missingcanary" }))
        .await;
    fixture.harness.shutdown().await;
    let log = String::from_utf8(log.0.lock().unwrap().clone()).unwrap();
    assert!(log.contains("MCP destructive tool"), "{log}");
    for canary in [
        "pathcanary",
        "MESSAGECANARY",
        "branchcanary",
        "discardcanary",
        "missingcanary",
    ] {
        assert!(!log.contains(canary), "{canary} reached the log:\n{log}");
    }
    child.complete();
}

/// Two local commits on top of the pushed base, so a second undo would succeed and be seen.
async fn two_local_commits(fixture: &Fixture) {
    for (file, summary) in [("c.txt", "First"), ("d.txt", "Second")] {
        fixture.write(file, "x\n");
        structured(&fixture.call("git_stage", json!({ "paths": [file] })).await);
        structured(
            &fixture
                .call("git_commit", json!({ "summary": summary }))
                .await,
        );
    }
    assert_eq!(fixture.git(&["rev-list", "--count", "HEAD"]), "3");
}

fn undo(request_id: &str) -> Value {
    json!({ "threadId": THREAD, "clientRequestId": request_id })
}

/// #280: a named agent that restarts and retries its undo with the same id gets the first
/// run's recorded outcome, and the commit before it stays.
#[tokio::test]
async fn a_named_agent_retrying_git_undo_commit_after_a_restart_replays_the_recorded_outcome() {
    let fixture = fixture().await;
    two_local_commits(&fixture).await;
    let harness = &fixture.harness;
    let first = super::threads::named_agent(harness, "builder", McpAccess::ApprovalRequired).await;
    let undone = harness
        .call(&first, "git_undo_commit", undo("undo-1"))
        .await;
    assert_eq!(structured(&undone)["summary"], "Second");
    super::threads::end_run(harness, &first).await;

    let second = super::threads::named_agent(harness, "builder", McpAccess::ApprovalRequired).await;
    let replayed = harness
        .call(&second, "git_undo_commit", undo("undo-1"))
        .await;
    assert_eq!(structured(&replayed), structured(&undone));
    assert_eq!(
        fixture.git(&["rev-list", "--count", "HEAD"]),
        "2",
        "undone once"
    );
    fixture.harness.shutdown().await;
}

#[tokio::test]
async fn two_live_runs_of_one_named_client_share_one_claim() {
    let fixture = fixture().await;
    two_local_commits(&fixture).await;
    let harness = &fixture.harness;
    let first = super::threads::named_agent(harness, "builder", McpAccess::ApprovalRequired).await;
    let second = super::threads::named_agent(harness, "builder", McpAccess::ApprovalRequired).await;
    let (a, b) = tokio::join!(
        harness.call(&first, "git_undo_commit", undo("undo-2")),
        harness.call(&second, "git_undo_commit", undo("undo-2")),
    );
    assert_eq!(structured(&a), structured(&b));
    assert_eq!(
        fixture.git(&["rev-list", "--count", "HEAD"]),
        "2",
        "undone once"
    );
    fixture.harness.shutdown().await;
}

#[cfg(unix)]
#[tokio::test]
async fn mcp_git_generate_commit_message_stays_deterministic_with_zero_spawns_when_antigravity_selected()
 {
    use std::os::unix::fs::PermissionsExt as _;

    let folders = [
        tempfile::tempdir().expect("repository"),
        tempfile::tempdir().expect("settings"),
    ];
    let repo = super::canonical(folders[0].path());
    git(&repo, &["init", "-q", "-b", "main"]);
    git(&repo, &["config", "user.name", "Test User"]);
    git(&repo, &["config", "user.email", "user@example.test"]);
    git(&repo, &["config", "core.autocrlf", "false"]);
    git(&repo, &["config", "commit.gpgsign", "false"]);
    std::fs::write(repo.join("a.txt"), "a\n").unwrap();
    git(&repo, &["add", "a.txt"]);
    git(&repo, &["commit", "-q", "-m", "base"]);
    std::fs::write(repo.join("a.txt"), "changed\n").unwrap();

    let sentinel = folders[1].path().join("mcp-spawned.marker");
    let fake_agy = folders[1].path().join("fake-agy.sh");
    std::fs::write(
        &fake_agy,
        format!(
            "#!/bin/sh\necho spawned > '{}'\nprintf '{{\"type\":\"result\",\"result\":\"LLM message\"}}\\n'\n",
            sentinel.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&fake_agy, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::write(
        folders[1].path().join("settings.json"),
        serde_json::to_string_pretty(&json!({
            "providers": {
                "antigravity": {
                    "enabled": true,
                    "binaryPath": fake_agy.to_string_lossy()
                }
            },
            "textGenerationModelSelection": {
                "instanceId": "antigravity",
                "model": "gemini-2.5-flash"
            }
        }))
        .unwrap(),
    )
    .unwrap();

    let vcs =
        GitVcsRpcServices::with_repository(Arc::new(GitRepository::default()), Arc::default())
            .with_text_generation(
                crate::server_settings::ProviderSettingsStore::new(folders[1].path()),
                None,
            );
    let harness = Harness::with_methods(move |registry| {
        register_git_vcs_rpc(registry, vcs);
    })
    .await;
    harness
        .engine
        .dispatch(command(json!({
            "type": "thread.create", "commandId": "create-mcp-gen-thread", "threadId": THREAD,
            "projectId": "p1", "title": "Git",
            "modelSelection": { "instanceId": "codex", "model": "gpt-5" },
            "runtimeMode": "approval-required", "interactionMode": "default", "branch": "main",
            "worktreePath": repo, "createdAt": CREATED_AT,
        })))
        .await
        .expect("thread created");
    let (agent, _) = harness.agent(McpAccess::ApprovalRequired).await;
    let reply = harness
        .call(
            &agent,
            "git_generate_commit_message",
            json!({ "threadId": THREAD }),
        )
        .await;
    let body = structured(&reply);
    assert_eq!(body["message"], "Update a.txt");
    assert!(
        !sentinel.exists(),
        "MCP git_generate_commit_message must stay deterministic with zero LLM spawns"
    );
    harness.shutdown().await;
}
