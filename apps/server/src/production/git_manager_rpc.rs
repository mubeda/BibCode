//! Registers the Git Manager RPC contract surface.

use std::{collections::HashSet, path::PathBuf, sync::Arc, time::Duration};

use base64::{Engine, engine::general_purpose::STANDARD as BASE64_STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::{
    git::{
        FileTrash, GitCommandError, GitManagerBlockedReason, GitRepository, NativeFileTrash,
        ProcessOutput, StatusBroadcaster, canonical_worktree_path_key,
        manager::{
            graph::{
                GitManagerGraphError, MAX_DIFF_BUFFER_SIZE, MAX_DIFF_LINE_CHARACTERS,
                MAX_REASONABLE_DIFF_SIZE, compare_branch, page, resolve_compare_ref,
                search_commits, valid_compare_ref,
            },
            guards::{GuardInput, evaluate_guards},
            in_progress::detect_in_progress_operation,
            merge::{self, GitManagerMergeError, GitManagerMergePreview},
            operations::{
                CoAuthor, CommitRequest, DiscardError, DiscardOutcome, DiscardRequest,
                GitManagerOperationError as DomainOperationError, GitManagerOperationRequest,
                PartialSelectionError, PartialSelectionRequest, commit_arguments,
                commit_message_body, discard_partial, discard_paths, parse_undo_commit_message,
                run_branch_or_sync_operation, stage_partial, unstage_partial,
            },
            patch::{
                ParsedFileDiff, diff_generation, parse_working_tree_diff, raw_diff_generation,
            },
            reflog::{self, GitManagerReflogError},
            refs::{
                GitManagerImageBlobError, GitManagerRefsError, GitManagerRefsSnapshot,
                build_refs_snapshot, read_image_blob,
            },
            stash::{self, GitManagerStashError},
            tags::{self, GitManagerTagError},
        },
        sign_in::{
            CredentialPrompt, Destination, ExecutionPlace, SIGN_IN_TIMEOUT, SignInDirection,
            SignInOutcome, SignInRefusal, SignInSlot, resolve_destination,
        },
        validate_pathspecs,
    },
    json_size::encoded_json_len,
    persistence::Repositories,
    rpc::{
        MAX_RECORDED_MESSAGE_BYTES, RpcRegistry, RpcRequest, RpcResult, RpcSessionContext,
        RpcStreamChunk,
    },
    source_control::{
        ProviderKind as SourceControlProviderKind, PullRequestService, ResolvePullRequestInput,
        checks::ProviderChecksResult,
    },
    worktree_catalog::{
        CatalogRefreshTrigger, ProjectMutationAttempt, WorkspaceAdmissionLease,
        WorkspaceAvailabilityRegistry, WorktreeCatalogService,
    },
};

const OPERATION_STREAM_CAPACITY: usize = 8;
/// Leave envelope headroom below the 64 MiB RPC transport limit (`MAX_RECORDED_MESSAGE_BYTES`).
const MAX_DIFF_RPC_PAYLOAD_BYTES: usize = MAX_RECORDED_MESSAGE_BYTES - 64 * 1024;

pub const GIT_MANAGER_UNARY_METHODS: &[&str] = &[
    "gitManager.commit",
    "gitManager.compareBranch",
    "gitManager.discard",
    "gitManager.discardPartial",
    "gitManager.getCommits",
    "gitManager.getDiff",
    "gitManager.getProjectOverview",
    "gitManager.getReflog",
    "gitManager.getRefs",
    "gitManager.getRemoteTags",
    "gitManager.getStashes",
    "gitManager.listPullRequests",
    "gitManager.previewMerge",
    "gitManager.searchCommits",
    "gitManager.stagePartial",
    "gitManager.undoCommit",
    "gitManager.unstagePartial",
];

pub const GIT_MANAGER_STREAM_METHODS: &[&str] =
    &["gitManager.runOperation", "subscribeGitManagerSignal"];

#[derive(Clone, Copy, Debug, Default)]
pub struct GitManagerRpcServices;

impl GitManagerRpcServices {
    #[cfg(test)]
    async fn handle_read_unary(
        self,
        request: RpcRequest,
        cancellation: CancellationToken,
    ) -> RpcResult {
        ConfiguredGitManagerRpcServices::default()
            .handle_read_unary(request, cancellation)
            .await
    }

    #[must_use]
    pub fn with_dependencies(
        repository: Arc<GitRepository>,
        broadcaster: StatusBroadcaster,
        catalog: WorktreeCatalogService,
        repositories: Repositories,
        availability: WorkspaceAvailabilityRegistry,
        trash: Arc<dyn FileTrash>,
    ) -> ConfiguredGitManagerRpcServices {
        ConfiguredGitManagerRpcServices {
            repository,
            broadcaster,
            catalog: Some(catalog),
            repositories: Some(repositories),
            availability: Some(availability),
            trash,
            pull_requests: PullRequestService::default(),
            sign_in: None,
            place: ExecutionPlace::default(),
            #[cfg(test)]
            signal_after_admission_gate: None,
        }
    }
}

#[derive(Clone)]
pub struct ConfiguredGitManagerRpcServices {
    repository: Arc<GitRepository>,
    broadcaster: StatusBroadcaster,
    catalog: Option<WorktreeCatalogService>,
    repositories: Option<Repositories>,
    availability: Option<WorkspaceAvailabilityRegistry>,
    trash: Arc<dyn FileTrash>,
    pull_requests: PullRequestService,
    /// Set only on the desktop's in-process server (#325).
    sign_in: Option<InteractiveSignIn>,
    /// Where this server's Git runs, for a failed push's guidance (#343).
    place: ExecutionPlace,
    #[cfg(test)]
    signal_after_admission_gate: Option<(Arc<tokio::sync::Semaphore>, Arc<tokio::sync::Semaphore>)>,
}

/// `git.signIn`'s server state: where its neutral repositories go, the single slot, the cap.
#[derive(Clone)]
struct InteractiveSignIn {
    neutral_parent: PathBuf,
    slot: SignInSlot,
    timeout: Duration,
}

/// Whether this request may offer, or run, a Git Credential Manager sign-in (#325): the server
/// is the desktop's in-process backend and the caller is the desktop app's own session. A
/// header, payload field or scope never grants it.
pub(crate) fn sign_in_eligible(interactive_git_sign_in: bool, context: &RpcSessionContext) -> bool {
    interactive_git_sign_in
        && context
            .principal()
            .is_some_and(|principal| principal.subject == crate::auth::DESKTOP_BOOTSTRAP_SUBJECT)
}

pub(crate) fn credential_prompt(
    interactive_git_sign_in: bool,
    context: &RpcSessionContext,
) -> CredentialPrompt {
    if sign_in_eligible(interactive_git_sign_in, context) {
        CredentialPrompt::OfferSignIn
    } else {
        CredentialPrompt::Never
    }
}

/// For tests and stand-alone registration: its repository has no shared host
/// observation, so provider reads name only hosts identified by name. The server
/// passes its shared repository to `GitManagerRpcServices::with_dependencies`.
impl Default for ConfiguredGitManagerRpcServices {
    fn default() -> Self {
        let repository = Arc::new(GitRepository::default());
        Self {
            broadcaster: StatusBroadcaster::new(repository.clone(), Duration::from_secs(3_600), 8),
            repository,
            catalog: None,
            repositories: None,
            availability: None,
            trash: Arc::new(NativeFileTrash::default()),
            pull_requests: PullRequestService::default(),
            sign_in: None,
            place: ExecutionPlace::default(),
            #[cfg(test)]
            signal_after_admission_gate: None,
        }
    }
}

impl From<GitManagerRpcServices> for ConfiguredGitManagerRpcServices {
    fn from(_services: GitManagerRpcServices) -> Self {
        Self::default()
    }
}

impl ConfiguredGitManagerRpcServices {
    #[must_use]
    pub fn with_pull_request_service(mut self, pull_requests: PullRequestService) -> Self {
        self.pull_requests = pull_requests;
        self
    }

    /// Where this server's Git runs (#343), built once from the server configuration.
    #[must_use]
    pub fn with_execution_place(mut self, place: ExecutionPlace) -> Self {
        self.place = place;
        self
    }

    /// Turns on Git Credential Manager sign-in (#325). Only the desktop's in-process server
    /// calls this, from `ServerConfig::interactive_git_sign_in`; neutral sign-in repositories
    /// are created under `state_dir`.
    #[must_use]
    pub fn with_interactive_git_sign_in(mut self, state_dir: &std::path::Path) -> Self {
        self.sign_in = Some(InteractiveSignIn {
            neutral_parent: state_dir.join("git-sign-in"),
            slot: SignInSlot::default(),
            timeout: SIGN_IN_TIMEOUT,
        });
        self
    }

    /// `git.signIn` (#325): checks the approved destination again, then runs one probe against
    /// it outside every project lock, capped at 10 minutes, one at a time per server.
    async fn sign_in(
        &self,
        request: RpcRequest,
        context: RpcSessionContext,
        cancellation: CancellationToken,
    ) -> RpcResult {
        let Some(sign_in) = self
            .sign_in
            .as_ref()
            .filter(|_| sign_in_eligible(true, &context))
        else {
            return Err(sign_in_error(
                "GitSignInUnavailableError",
                "Signing in with Git Credential Manager is available only in the BiBCode desktop app on this computer.",
            ));
        };
        let input = decode::<GitSignInInput>(request.payload, &request.tag)?;
        if input.remote.is_empty() || input.remote.starts_with('-') {
            return Err(sign_in_error(
                "GitSignInUnavailableError",
                "The remote name is not valid.",
            ));
        }
        // Validated as the operation that failed was: Git Manager's requests name their project,
        // Source Control's `vcs.pull` and stacked push take workspace admission only.
        if let Some(project_id) = &input.project_id {
            let owned = match &self.repositories {
                Some(repositories) => {
                    resolve_git_manager_project_id(
                        &self.repository,
                        repositories,
                        &input.cwd,
                        Some(project_id.as_str()),
                    )
                    .await
                    .as_deref()
                        == Ok(project_id)
                }
                None => false,
            };
            if !owned {
                return Err(sign_in_error(
                    "GitSignInUnavailableError",
                    "The selected checkout is not owned by exactly one BiBCode project.",
                ));
            }
        }
        let admission = match &self.availability {
            Some(availability) => Some(
                availability
                    .acquire_path_admission([input.cwd.as_path()])
                    .await
                    .map_err(|_| {
                        sign_in_error(
                            "GitSignInUnavailableError",
                            "The selected checkout is unavailable.",
                        )
                    })?,
            ),
            None => None,
        };
        let current = resolve_destination(
            &self.repository,
            &input.cwd,
            &input.remote,
            input.direction,
            &cancellation,
        )
        .await;
        drop(admission);
        match current {
            Destination::Offer { destination, .. } if destination == input.destination => {}
            Destination::Offer { destination, .. } => {
                return Err(json!({
                    "_tag": "GitSignInDestinationChangedError",
                    "message": "The remote's address changed since you approved the sign-in.",
                    "destination": destination,
                }));
            }
            Destination::Several => {
                return Err(json!({
                    "_tag": "GitSignInDestinationChangedError",
                    "message": input.direction.several_urls_message(),
                    "destination": null,
                }));
            }
            Destination::None => {
                return Err(json!({
                    "_tag": "GitSignInDestinationChangedError",
                    "message": "The remote no longer has an HTTPS address BiBCode can sign in to.",
                    "destination": null,
                }));
            }
        }
        let Some(_slot) = sign_in.slot.try_acquire() else {
            return Err(sign_in_error(
                "GitSignInBusyError",
                "Another sign-in is open. Finish or cancel it first.",
            ));
        };
        // Records `git.signInEnded` once, also when an interrupt drops this handler.
        let mut ended =
            crate::diagnostics::profiler::git_actions::SignInEnded::start(input.direction.as_str());
        let result = crate::git::sign_in::sign_in(
            &self.repository,
            &sign_in.neutral_parent,
            &input.destination,
            input.direction,
            sign_in.timeout,
            &cancellation,
        )
        .await;
        match result {
            Err(SignInRefusal::Rewritten) => {
                ended.discard();
                Err(sign_in_error(
                    "GitSignInRewrittenError",
                    "Git rewrites this remote's address (url.<base>.insteadOf), so BiBCode cannot show where the sign-in goes. Sign in with your own Git.",
                ))
            }
            Err(SignInRefusal::Unavailable) => {
                ended.discard();
                Err(sign_in_error(
                    "GitSignInUnavailableError",
                    "BiBCode could not prepare the sign-in. Try again.",
                ))
            }
            Ok(outcome) => {
                ended.finish(outcome.as_str());
                let message = match outcome {
                    SignInOutcome::SignedIn => "Signed in.",
                    SignInOutcome::Failed(message) => message,
                    SignInOutcome::TimedOut => {
                        "Sign-in timed out after 10 minutes. Nothing was fetched or pushed."
                    }
                    SignInOutcome::Cancelled => "Sign-in cancelled. Nothing was fetched or pushed.",
                };
                Ok(json!({ "outcome": outcome.as_str(), "message": message }))
            }
        }
    }

    async fn not_implemented_unary(&self, request: RpcRequest) -> RpcResult {
        Err(not_implemented_error(&request.tag))
    }

    /// `gitManager.runOperation` for a caller with no session; it is never offered a sign-in.
    pub fn operation_stream(
        &self,
        request: RpcRequest,
        cancellation: CancellationToken,
    ) -> mpsc::Receiver<RpcStreamChunk> {
        self.operation_stream_with_context(
            request,
            RpcSessionContext::unauthenticated(),
            cancellation,
        )
    }

    pub(crate) fn operation_stream_with_context(
        &self,
        request: RpcRequest,
        context: RpcSessionContext,
        cancellation: CancellationToken,
    ) -> mpsc::Receiver<RpcStreamChunk> {
        let (sender, receiver) = mpsc::channel(OPERATION_STREAM_CAPACITY);
        let services = self.clone();
        let prompt = credential_prompt(self.sign_in.is_some(), &context);
        tokio::spawn(async move {
            let input = match decode::<GitManagerOperationRequest>(request.payload, &request.tag) {
                Ok(input) => input,
                Err(error) => {
                    let _ = sender.send(Err(error)).await;
                    return;
                }
            };
            let operation = input.operation();
            let cwd = input.cwd().to_path_buf();
            let project_id = input.project_id().to_owned();
            let (Some(catalog), Some(repositories), Some(availability)) = (
                services.catalog.clone(),
                services.repositories.clone(),
                services.availability.clone(),
            ) else {
                send_terminal_operation_error(
                    &sender,
                    DomainOperationError {
                        operation: operation.to_owned(),
                        code: "service-unavailable".to_owned(),
                        message: "Git Manager operations are unavailable in this server runtime."
                            .to_owned(),
                        blocked: None,
                        outputs: Vec::new(),
                        sign_in: None,
                    },
                )
                .await;
                return;
            };
            let resolved_project_id = match resolve_git_manager_project_id(
                &services.repository,
                &repositories,
                &cwd,
                Some(project_id.as_str()),
            )
            .await
            {
                Ok(resolved_project_id) if resolved_project_id == project_id => resolved_project_id,
                Ok(_) => {
                    send_terminal_operation_error(
                        &sender,
                        DomainOperationError {
                            operation: operation.to_owned(),
                            code: "project-mismatch".to_owned(),
                            message:
                                "The selected checkout does not belong to the requested project."
                                    .to_owned(),
                            blocked: None,
                            outputs: Vec::new(),
                            sign_in: None,
                        },
                    )
                    .await;
                    return;
                }
                Err(code) => {
                    send_terminal_operation_error(
                        &sender,
                        DomainOperationError {
                            operation: operation.to_owned(),
                            code: code.to_owned(),
                            message:
                                "The selected checkout is not owned by exactly one BiBCode project."
                                    .to_owned(),
                            blocked: None,
                            outputs: Vec::new(),
                            sign_in: None,
                        },
                    )
                    .await;
                    return;
                }
            };
            let admission = match availability.acquire_path_admission([cwd.as_path()]).await {
                Ok(admission) => admission,
                Err(_) => {
                    send_terminal_operation_error(
                        &sender,
                        DomainOperationError {
                            operation: operation.to_owned(),
                            code: "workspace-unavailable".to_owned(),
                            message: "The selected checkout is unavailable.".to_owned(),
                            blocked: None,
                            outputs: Vec::new(),
                            sign_in: None,
                        },
                    )
                    .await;
                    return;
                }
            };
            if sender
                .send(Ok(vec![json!({
                    "_tag": "started",
                    "operation": operation,
                })]))
                .await
                .is_err()
            {
                return;
            }

            debug_assert_eq!(resolved_project_id, project_id);
            let operation_cancellation = cancellation.child_token();
            let loss = admission.loss_cancellation();
            let operation_future = run_branch_or_sync_operation(
                services.repository.clone(),
                services.broadcaster.clone(),
                catalog,
                input,
                prompt,
                services.place.clone(),
                operation_cancellation.clone(),
            );
            tokio::pin!(operation_future);
            let result = tokio::select! {
                biased;
                () = loss.cancelled() => {
                    operation_cancellation.cancel();
                    let _ = operation_future.await;
                    Err(DomainOperationError {
                        operation: operation.to_owned(),
                        code: "workspace-unavailable".to_owned(),
                        message: "The selected checkout became unavailable during the operation."
                            .to_owned(),
                        blocked: None,
                        outputs: Vec::new(),
                        sign_in: None,
                    })
                }
                result = &mut operation_future => result,
            };
            match result {
                Ok(outcome) => {
                    if send_operation_outputs(&sender, &outcome.operation, &outcome.outputs)
                        .await
                        .is_err()
                    {
                        return;
                    }
                    let _ = sender
                        .send(Ok(vec![json!({
                            "_tag": "finished",
                            "operation": outcome.operation,
                            "message": outcome.message,
                        })]))
                        .await;
                }
                Err(error) => send_terminal_operation_error(&sender, error).await,
            }
        });
        receiver
    }

    pub async fn read_unary(
        &self,
        request: RpcRequest,
        cancellation: CancellationToken,
    ) -> RpcResult {
        self.handle_read_unary(request, cancellation).await
    }

    pub async fn mutation_unary(
        &self,
        request: RpcRequest,
        cancellation: CancellationToken,
    ) -> RpcResult {
        self.handle_mutation_unary(request, cancellation).await
    }

    pub fn git_manager_signal_stream(
        &self,
        request: RpcRequest,
        cancellation: CancellationToken,
    ) -> mpsc::Receiver<RpcStreamChunk> {
        let (sender, receiver) = mpsc::channel(OPERATION_STREAM_CAPACITY);
        let broadcaster = self.broadcaster.clone();
        let availability = self.availability.clone();
        #[cfg(test)]
        let signal_after_admission_gate = self.signal_after_admission_gate.clone();
        tokio::spawn(async move {
            let input = match decode::<GitManagerCwdInput>(request.payload, &request.tag) {
                Ok(input) => input,
                Err(error) => {
                    let _ = sender.send(Err(error)).await;
                    return;
                }
            };
            // Resolve the target checkout path ONCE before admission so path admission and the
            // broadcaster subscription always cover the exact same checkout even if a symlink
            // alias is retargeted concurrently.
            let resolved_cwd = tokio::fs::canonicalize(&input.cwd)
                .await
                .unwrap_or_else(|_| input.cwd.clone());
            let admission = match availability {
                Some(availability) => match availability
                    .acquire_path_admission([resolved_cwd.as_path()])
                    .await
                {
                    Ok(admission) => Some(admission),
                    Err(_) => {
                        let _ = sender
                            .send(Err(operation_error(
                                "subscribeGitManagerSignal",
                                "workspace-unavailable",
                                "The selected checkout is unavailable.",
                            )))
                            .await;
                        return;
                    }
                },
                None => None,
            };
            #[cfg(test)]
            if let Some((entered, release)) = signal_after_admission_gate {
                entered.add_permits(1);
                if let Ok(permit) = release.acquire().await {
                    permit.forget();
                }
            }
            let loss = admission
                .as_ref()
                .map(WorkspaceAdmissionLease::loss_cancellation);
            let signal_cancellation = cancellation.child_token();
            let cwd = input.cwd.to_string_lossy().replace('\\', "/");
            let subscribe_future =
                broadcaster.subscribe_git_manager_signal(resolved_cwd, signal_cancellation.clone());
            tokio::pin!(subscribe_future);
            let mut subscription = match &loss {
                Some(loss) => tokio::select! {
                    biased;
                    () = loss.cancelled() => {
                        signal_cancellation.cancel();
                        if let Ok(subscription) = subscribe_future.await {
                            subscription.close().await;
                        }
                        drop(admission);
                        return;
                    }
                    () = cancellation.cancelled() => {
                        signal_cancellation.cancel();
                        if let Ok(subscription) = subscribe_future.await {
                            subscription.close().await;
                        }
                        drop(admission);
                        return;
                    }
                    result = &mut subscribe_future => match result {
                        Ok(subscription) => subscription,
                        Err(error) => {
                            let _ = sender
                                .try_send(Err(git_error("subscribeGitManagerSignal", error)));
                            drop(admission);
                            return;
                        }
                    },
                },
                None => tokio::select! {
                    biased;
                    () = cancellation.cancelled() => {
                        signal_cancellation.cancel();
                        if let Ok(subscription) = subscribe_future.await {
                            subscription.close().await;
                        }
                        return;
                    }
                    result = &mut subscribe_future => match result {
                        Ok(subscription) => subscription,
                        Err(error) => {
                            let _ = sender
                                .try_send(Err(git_error("subscribeGitManagerSignal", error)));
                            return;
                        }
                    },
                },
            };
            loop {
                let next_signal = match &loss {
                    Some(loss) => tokio::select! {
                        biased;
                        () = loss.cancelled() => {
                            signal_cancellation.cancel();
                            None
                        }
                        () = cancellation.cancelled() => {
                            signal_cancellation.cancel();
                            None
                        }
                        signal = subscription.recv() => signal,
                    },
                    None => tokio::select! {
                        biased;
                        () = cancellation.cancelled() => {
                            signal_cancellation.cancel();
                            None
                        }
                        signal = subscription.recv() => signal,
                    },
                };
                let Some(signal) = next_signal else {
                    break;
                };
                let chunk = Ok(vec![json!({
                    "cwd": cwd,
                    "generation": signal.generation,
                    "watcherDegraded": signal.watcher_degraded,
                })]);
                let send_ok = match &loss {
                    Some(loss) => tokio::select! {
                        biased;
                        () = loss.cancelled() => false,
                        () = cancellation.cancelled() => false,
                        result = sender.send(chunk) => result.is_ok(),
                    },
                    None => tokio::select! {
                        biased;
                        () = cancellation.cancelled() => false,
                        result = sender.send(chunk) => result.is_ok(),
                    },
                };
                if !send_ok {
                    break;
                }
            }
            // Tear down the broadcaster subscription and wait for watcher retirement BEFORE
            // dropping the path admission lease so worktree removal never races an active watcher.
            signal_cancellation.cancel();
            subscription.close().await;
            drop(admission);
        });
        receiver
    }

    async fn handle_read_unary(
        &self,
        request: RpcRequest,
        cancellation: CancellationToken,
    ) -> RpcResult {
        match request.tag.as_str() {
            "gitManager.getRefs" => {
                let input: GitManagerCwdInput = decode(request.payload, &request.tag)?;
                encode_result(
                    self.refs_snapshot(&request.tag, &input.cwd, &cancellation)
                        .await,
                )
            }
            "gitManager.getCommits" => {
                let input: GitManagerGetCommitsInput = decode(request.payload, &request.tag)?;
                encode_result(
                    page(
                        &self.repository,
                        &input.cwd,
                        input.pinned_tips.as_deref(),
                        input.offset.unwrap_or(0),
                        input.limit.unwrap_or(100),
                        input.fit_first_commit == Some(true),
                        &cancellation,
                    )
                    .await
                    .map_err(|error| graph_error(&request.tag, error)),
                )
            }
            "gitManager.searchCommits" => {
                let input: GitManagerSearchCommitsInput = decode(request.payload, &request.tag)?;
                encode_result(
                    search_commits(
                        &self.repository,
                        &input.cwd,
                        &input.query,
                        input.pinned_tips.as_deref(),
                        input.cursor.as_deref(),
                        input.limit.unwrap_or(100),
                        &cancellation,
                    )
                    .await
                    .map_err(|error| graph_error(&request.tag, error)),
                )
            }
            "gitManager.compareBranch" => {
                let input: GitManagerCompareBranchInput = decode(request.payload, &request.tag)?;
                encode_result(
                    compare_branch(
                        &self.repository,
                        &input.cwd,
                        &input.base_branch,
                        &input.target_branch,
                        input.commit_limit,
                        &cancellation,
                    )
                    .await
                    .map_err(|error| graph_error(&request.tag, error)),
                )
            }
            "gitManager.getDiff" => {
                let input: GitManagerGetDiffInput = decode(request.payload, &request.tag)?;
                get_diff(&self.repository, input, &cancellation).await
            }
            "gitManager.getProjectOverview" => {
                let input: GitManagerGetProjectOverviewInput =
                    decode(request.payload, &request.tag)?;
                self.project_overview(&input.project_id, &cancellation)
                    .await
            }
            "gitManager.getReflog" => {
                let input: GitManagerGetReflogInput = decode(request.payload, &request.tag)?;
                encode_result(
                    reflog::get_reflog(&self.repository, &input.cwd, input.limit, &cancellation)
                        .await
                        .map_err(|error| reflog_error(&request.tag, error)),
                )
            }
            "gitManager.getStashes" => {
                let input: GitManagerCwdInput = decode(request.payload, &request.tag)?;
                encode_result(
                    stash::list_stashes(&self.repository, &input.cwd, &cancellation)
                        .await
                        .map_err(|error| stash_error(&request.tag, error)),
                )
            }
            "gitManager.getRemoteTags" => {
                let input: GitManagerRemoteTagsInput = decode(request.payload, &request.tag)?;
                encode_result(
                    tags::list_remote_tags(
                        &self.repository,
                        &input.cwd,
                        &input.remote,
                        &cancellation,
                    )
                    .await
                    .map_err(|error| tag_read_error(&request.tag, error)),
                )
            }
            "gitManager.previewMerge" => {
                let input: GitManagerPreviewMergeInput = decode(request.payload, &request.tag)?;
                let preview = merge::preview(
                    &self.repository,
                    &input.cwd,
                    &input.source,
                    input.target.as_deref(),
                    &cancellation,
                )
                .await
                .map_err(|error| merge_error(&request.tag, error))?;
                Ok(merge_preview_value(preview))
            }
            "gitManager.listPullRequests" => {
                let input: GitManagerCwdInput = decode(request.payload, &request.tag)?;
                self.list_pull_requests(&input.cwd, &cancellation).await
            }
            _ => self.not_implemented_unary(request).await,
        }
    }

    async fn handle_mutation_unary(
        &self,
        request: RpcRequest,
        cancellation: CancellationToken,
    ) -> RpcResult {
        match request.tag.as_str() {
            "gitManager.commit" => {
                let input: GitManagerCommitInput = decode(request.payload, &request.tag)?;
                validate_commit_input(&input)?;
                let commit = CommitRequest {
                    summary: input.summary,
                    description: Some(input.description),
                    amend: input.amend,
                    no_verify: input.no_verify,
                    signoff: input.signoff,
                    allow_empty: input.allow_empty,
                    co_authors: input.co_authors,
                };
                let args = commit_arguments(&commit);
                let message = commit_message_body(&commit).into_bytes();
                let allow_empty = commit.allow_empty;
                self.run_mutation(
                    "gitManager.commit",
                    input.cwd,
                    cancellation,
                    move |services, cwd, token| async move {
                        let snapshot = services
                            .refs_snapshot("gitManager.commit", &cwd, &token)
                            .await?;
                        if let Some(reason) = operation_blocked(&snapshot, "commit") {
                            return Err(blocked_error("gitManager.commit", reason));
                        }
                        let outcome = services
                            .repository
                            .commit_with_options(&cwd, &args, &message, allow_empty, &token)
                            .await
                            .map_err(|error| mutation_git_error("gitManager.commit", error))?;
                        Ok(json!({ "sha": outcome.sha, "empty": outcome.empty }))
                    },
                )
                .await
            }
            "gitManager.undoCommit" => {
                let input: GitManagerCwdInput = decode(request.payload, &request.tag)?;
                self.run_mutation(
                    "gitManager.undoCommit",
                    input.cwd,
                    cancellation,
                    move |services, cwd, token| async move {
                        let snapshot = services
                            .refs_snapshot("gitManager.undoCommit", &cwd, &token)
                            .await?;
                        if let Some(reason) = operation_blocked(&snapshot, "undo-commit") {
                            return Err(blocked_error("gitManager.undoCommit", reason));
                        }
                        let current = snapshot
                            .local_branches
                            .iter()
                            .find(|reference| reference.current)
                            .ok_or_else(|| {
                                operation_error(
                                    "gitManager.undoCommit",
                                    "commit-not-local",
                                    "Undo is blocked: HEAD is not a local branch commit.",
                                )
                            })?;
                        if current.upstream.is_some() && current.ahead == 0 {
                            return Err(operation_error(
                                "gitManager.undoCommit",
                                "commit-not-local",
                                "Undo is blocked: the HEAD commit is not local.",
                            ));
                        }
                        if !services
                            .repository
                            .git_manager_head_tags(&cwd, &token)
                            .await
                            .map_err(|error| mutation_git_error("gitManager.undoCommit", error))?
                            .is_empty()
                        {
                            return Err(operation_error(
                                "gitManager.undoCommit",
                                "tagged-commit",
                                "Undo is blocked: the HEAD commit has a tag.",
                            ));
                        }
                        let undone = services
                            .repository
                            .undo_head_commit(&cwd, &token)
                            .await
                            .map_err(|error| mutation_git_error("gitManager.undoCommit", error))?;
                        let mut draft = parse_undo_commit_message(&undone.message);
                        if draft.summary.trim().is_empty() {
                            draft.summary = "(no commit message)".to_owned();
                        }
                        Ok(json!({
                            "summary": draft.summary,
                            "description": draft.description,
                            "coAuthors": draft.co_authors,
                        }))
                    },
                )
                .await
            }
            "gitManager.stagePartial"
            | "gitManager.unstagePartial"
            | "gitManager.discardPartial" => {
                let operation = match request.tag.as_str() {
                    "gitManager.stagePartial" => PartialMutation::Stage,
                    "gitManager.unstagePartial" => PartialMutation::Unstage,
                    "gitManager.discardPartial" => PartialMutation::Discard,
                    _ => unreachable!("partial mutation tag was matched above"),
                };
                let input: GitManagerPartialSelectionInput =
                    decode(request.payload, operation.rpc_name())?;
                validate_pathspecs(
                    operation.git_operation_name(),
                    &input.cwd,
                    std::slice::from_ref(&input.path),
                )
                .map_err(|_| {
                    operation_error(
                        operation.rpc_name(),
                        "invalid-path",
                        "The requested partial-selection path is invalid.",
                    )
                })?;
                let project_id = input.project_id;
                let selection = PartialSelectionRequest {
                    cwd: input.cwd.clone(),
                    path: input.path,
                    selected_lines: input.selected_lines,
                    base_generation: input.base_generation,
                };
                self.run_mutation_for_project(
                    operation.rpc_name(),
                    input.cwd,
                    project_id,
                    operation.guard_name(),
                    cancellation,
                    move |services, _cwd, token| async move {
                        let outcome = match operation {
                            PartialMutation::Stage => {
                                stage_partial(&services.repository, &selection, &token).await
                            }
                            PartialMutation::Unstage => {
                                unstage_partial(&services.repository, &selection, &token).await
                            }
                            PartialMutation::Discard => {
                                discard_partial(&services.repository, &selection, &token).await
                            }
                        }
                        .map_err(|error| partial_selection_error(operation.rpc_name(), error))?;
                        let mut value = json!({ "generation": outcome.generation });
                        if let Some(reason) = outcome.fallback_reason
                            && let Some(fields) = value.as_object_mut()
                        {
                            fields.insert("fallbackReason".to_owned(), json!(reason));
                        }
                        Ok(value)
                    },
                )
                .await
            }
            "gitManager.discard" => {
                let input: GitManagerDiscardInput = decode(request.payload, &request.tag)?;
                if input.paths.is_empty() {
                    return Err(operation_error(
                        "gitManager.discard",
                        "invalid-request",
                        "At least one discard path is required.",
                    ));
                }
                validate_pathspecs("GitManager.discard", &input.cwd, &input.paths).map_err(
                    |_| {
                        operation_error(
                            "gitManager.discard",
                            "invalid-path",
                            "A requested discard path is invalid.",
                        )
                    },
                )?;
                let trash = self.trash.clone();
                self.run_mutation(
                    "gitManager.discard",
                    input.cwd.clone(),
                    cancellation,
                    move |services, cwd, token| async move {
                        let snapshot = services
                            .refs_snapshot("gitManager.discard", &cwd, &token)
                            .await?;
                        if let Some(reason) = operation_blocked(&snapshot, "discard") {
                            return Err(blocked_error("gitManager.discard", reason));
                        }
                        let outcome = discard_paths(
                            &services.repository,
                            trash,
                            DiscardRequest {
                                cwd,
                                paths: input.paths,
                                permit_permanent: input.permit_permanent,
                            },
                            &token,
                        )
                        .await
                        .map_err(|error| discard_error("gitManager.discard", error))?;
                        Ok(discard_wire(&outcome))
                    },
                )
                .await
            }
            _ => self.not_implemented_unary(request).await,
        }
    }

    async fn refs_snapshot(
        &self,
        operation: &str,
        cwd: &std::path::Path,
        cancellation: &CancellationToken,
    ) -> Result<GitManagerRefsSnapshot, Value> {
        let mut snapshot = build_refs_snapshot(&self.repository, cwd, cancellation)
            .await
            .map_err(|error| refs_error(operation, error))?;
        snapshot.in_progress_operation =
            detect_in_progress_operation(&self.repository, cwd, cancellation)
                .await
                .map_err(|_| {
                    operation_error(
                        operation,
                        "repository-state-unavailable",
                        "Git repository operation state could not be inspected.",
                    )
                })?;
        Ok(snapshot)
    }

    async fn run_mutation<F, Fut>(
        &self,
        operation: &'static str,
        cwd: PathBuf,
        cancellation: CancellationToken,
        action: F,
    ) -> RpcResult
    where
        F: FnOnce(Self, PathBuf, CancellationToken) -> Fut + Send + 'static,
        Fut: std::future::Future<Output = RpcResult> + Send + 'static,
    {
        self.run_mutation_with_optional_project(operation, cwd, None, None, cancellation, action)
            .await
    }

    async fn run_mutation_for_project<F, Fut>(
        &self,
        operation: &'static str,
        cwd: PathBuf,
        project_id: String,
        guard_operation: &'static str,
        cancellation: CancellationToken,
        action: F,
    ) -> RpcResult
    where
        F: FnOnce(Self, PathBuf, CancellationToken) -> Fut + Send + 'static,
        Fut: std::future::Future<Output = RpcResult> + Send + 'static,
    {
        self.run_mutation_with_optional_project(
            operation,
            cwd,
            Some(project_id),
            Some(guard_operation),
            cancellation,
            action,
        )
        .await
    }

    async fn run_mutation_with_optional_project<F, Fut>(
        &self,
        operation: &'static str,
        cwd: PathBuf,
        requested_project_id: Option<String>,
        guard_operation: Option<&'static str>,
        cancellation: CancellationToken,
        action: F,
    ) -> RpcResult
    where
        F: FnOnce(Self, PathBuf, CancellationToken) -> Fut + Send + 'static,
        Fut: std::future::Future<Output = RpcResult> + Send + 'static,
    {
        let services = self.clone();
        await_server_owned_mutation(async move {
            let (Some(catalog), Some(repositories), Some(availability)) = (
                services.catalog.clone(),
                services.repositories.clone(),
                services.availability.clone(),
            ) else {
                return Err(operation_error(
                    operation,
                    "service-unavailable",
                    "Git Manager commit operations are unavailable in this server runtime.",
                ));
            };
            let project_id = resolve_git_manager_project_id(
                &services.repository,
                &repositories,
                &cwd,
                requested_project_id.as_deref(),
            )
            .await
            .map_err(|code| {
                operation_error(
                    operation,
                    code,
                    "The selected checkout is not owned by exactly one BiBCode project.",
                )
            })?;
            if requested_project_id
                .as_deref()
                .is_some_and(|requested| requested != project_id)
            {
                return Err(operation_error(
                    operation,
                    "project-mismatch",
                    "The selected checkout does not belong to the requested project.",
                ));
            }
            catalog
                .refresh(&project_id, CatalogRefreshTrigger::Explicit)
                .await
                .map_err(|_| {
                    operation_error(
                        operation,
                        "repository-unavailable",
                        "The selected repository could not be revalidated.",
                    )
                })?;
            let admission = availability
                .acquire_path_admission([cwd.as_path()])
                .await
                .map_err(|_| {
                    operation_error(
                        operation,
                        "workspace-unavailable",
                        "The selected checkout is unavailable.",
                    )
                })?;
            let lock_cancellation = cancellation.child_token();
            let operation_cancellation = lock_cancellation.clone();
            let locked_services = services.clone();
            let locked_cwd = cwd.clone();
            match catalog
                .try_with_project_mutation_lock_cancellation(
                    &project_id,
                    &lock_cancellation,
                    || async move {
                        if let Some(guard_operation) = guard_operation {
                            let snapshot = locked_services
                                .refs_snapshot(operation, &locked_cwd, &operation_cancellation)
                                .await?;
                            if let Some(reason) = operation_blocked(&snapshot, guard_operation) {
                                return Err(blocked_error(operation, reason));
                            }
                        }
                        locked_services
                            .run_fenced_mutation(
                                operation,
                                locked_cwd,
                                admission,
                                operation_cancellation,
                                action,
                            )
                            .await
                    },
                )
                .await
            {
                ProjectMutationAttempt::Acquired(result) => result,
                ProjectMutationAttempt::InFlight => Err(blocked_error(
                    operation,
                    GitManagerBlockedReason {
                        operation: operation_guard_name(operation).to_owned(),
                        code: "operation-in-flight".to_owned(),
                        message: "Blocked: another Git Manager operation is already running."
                            .to_owned(),
                    },
                )),
                ProjectMutationAttempt::Cancelled => Err(operation_error(
                    operation,
                    "cancelled",
                    "The Git Manager operation was cancelled before admission.",
                )),
            }
        })
        .await
    }

    async fn run_fenced_mutation<F, Fut>(
        self,
        operation: &'static str,
        cwd: PathBuf,
        admission: WorkspaceAdmissionLease,
        cancellation: CancellationToken,
        action: F,
    ) -> RpcResult
    where
        F: FnOnce(Self, PathBuf, CancellationToken) -> Fut,
        Fut: std::future::Future<Output = RpcResult>,
    {
        let loss = admission.loss_cancellation();
        let mutation = tokio::select! {
            biased;
            () = loss.cancelled() => {
                cancellation.cancel();
                return Err(operation_error(
                    operation,
                    "workspace-unavailable",
                    "The selected checkout became unavailable before mutation.",
                ));
            }
            () = cancellation.cancelled() => {
                return Err(operation_error(
                    operation,
                    "cancelled",
                    "The Git Manager operation was cancelled before mutation.",
                ));
            }
            mutation = self.broadcaster.begin_mutation(&cwd) => mutation,
        };
        let operation_future = action(self, cwd, cancellation.clone());
        tokio::pin!(operation_future);
        let result = tokio::select! {
            biased;
            () = loss.cancelled() => {
                cancellation.cancel();
                let _ = operation_future.await;
                Err(operation_error(
                    operation,
                    "workspace-unavailable",
                    "The selected checkout became unavailable during mutation.",
                ))
            }
            result = &mut operation_future => result,
        };
        mutation.finish().await;
        result
    }

    async fn project_overview(
        &self,
        project_id: &str,
        cancellation: &CancellationToken,
    ) -> RpcResult {
        let trimmed_id = project_id.trim();
        if trimmed_id.is_empty() || trimmed_id != project_id {
            return Err(operation_error(
                "gitManager.getProjectOverview",
                "invalid-request",
                "The requested project identifier must be trimmed and non-empty.",
            ));
        }
        let Some(repositories) = self.repositories.as_ref() else {
            return Err(operation_error(
                "gitManager.getProjectOverview",
                "service-unavailable",
                "Project overview is unavailable in this server runtime.",
            ));
        };
        let workspace_root = resolve_registered_project_root(repositories, trimmed_id).await?;
        let admission = match self.availability.as_ref() {
            Some(availability) => Some(
                availability
                    .acquire_path_admission([workspace_root.as_path()])
                    .await
                    .map_err(|_| {
                        operation_error(
                            "gitManager.getProjectOverview",
                            "workspace-unavailable",
                            "The project workspace is currently unavailable.",
                        )
                    })?,
            ),
            None => None,
        };
        let read_cancellation = cancellation.child_token();
        let overview_future = self
            .repository
            .git_manager_project_overview(&workspace_root, &read_cancellation);
        tokio::pin!(overview_future);
        let result = match admission
            .as_ref()
            .map(WorkspaceAdmissionLease::loss_cancellation)
        {
            Some(loss) => tokio::select! {
                biased;
                () = loss.cancelled() => {
                    read_cancellation.cancel();
                    let _ = overview_future.await;
                    return Err(operation_error(
                        "gitManager.getProjectOverview",
                        "workspace-unavailable",
                        "The project workspace became unavailable during inspection.",
                    ));
                }
                result = &mut overview_future => result,
            },
            None => overview_future.await,
        };
        drop(admission);
        encode_result(result.map_err(|error| git_error("gitManager.getProjectOverview", error)))
    }

    async fn list_pull_requests(
        &self,
        cwd: &std::path::Path,
        cancellation: &CancellationToken,
    ) -> RpcResult {
        let summary = self
            .repository
            .summary_status(cwd, cancellation)
            .await
            .map_err(|error| git_error("gitManager.listPullRequests", error))?;
        let Some(reference) = summary.ref_name else {
            return Ok(unavailable_pull_requests());
        };
        let Some(provider) = summary
            .source_control_provider
            .map(|provider| SourceControlProviderKind::from(provider.kind))
        else {
            return Ok(unavailable_pull_requests());
        };
        if matches!(
            provider,
            SourceControlProviderKind::Bitbucket | SourceControlProviderKind::Unknown
        ) {
            return Ok(unavailable_pull_requests());
        }

        let pull_request = self
            .pull_requests
            .resolve_current_optional(
                ResolvePullRequestInput {
                    cwd: cwd.to_path_buf(),
                    provider,
                    reference,
                },
                cancellation,
            )
            .await
            .map_err(|_| {
                operation_error(
                    "gitManager.listPullRequests",
                    "provider-command-failed",
                    "The source-control provider could not load pull requests.",
                )
            })?;
        let Some(pull_request) = pull_request else {
            return Ok(json!({
                "status": "available",
                "pullRequests": [],
                "checks": [],
            }));
        };
        let checks = self
            .pull_requests
            .read_checks(provider, cwd, pull_request.number, cancellation)
            .await
            .map_err(|_| {
                operation_error(
                    "gitManager.listPullRequests",
                    "provider-command-failed",
                    "The source-control provider could not load pull-request checks.",
                )
            })?;
        let (status, checks) = match checks {
            ProviderChecksResult::Available(checks) => ("available", checks),
            ProviderChecksResult::Unavailable => ("unavailable", Vec::new()),
        };
        Ok(json!({
            "status": status,
            "pullRequests": [pull_request],
            "checks": checks,
        }))
    }
}

fn unavailable_pull_requests() -> Value {
    json!({
        "status": "unavailable",
        "pullRequests": [],
        "checks": [],
    })
}

pub fn register_git_manager_rpc(
    registry: &mut RpcRegistry,
    services: impl Into<ConfiguredGitManagerRpcServices>,
) {
    let services = services.into();
    for method in GIT_MANAGER_UNARY_METHODS.iter().filter(|method| {
        !matches!(
            **method,
            "gitManager.getRefs"
                | "gitManager.getCommits"
                | "gitManager.searchCommits"
                | "gitManager.compareBranch"
                | "gitManager.getDiff"
                | "gitManager.getProjectOverview"
                | "gitManager.getReflog"
                | "gitManager.getStashes"
                | "gitManager.getRemoteTags"
                | "gitManager.previewMerge"
                | "gitManager.listPullRequests"
                | "gitManager.commit"
                | "gitManager.undoCommit"
                | "gitManager.discard"
                | "gitManager.stagePartial"
                | "gitManager.unstagePartial"
                | "gitManager.discardPartial"
        )
    }) {
        let services = services.clone();
        registry.register_unary(*method, move |request, _cancellation| {
            let services = services.clone();
            async move { services.not_implemented_unary(request).await }
        });
    }
    for method in [
        "gitManager.getRefs",
        "gitManager.getCommits",
        "gitManager.searchCommits",
        "gitManager.compareBranch",
        "gitManager.getDiff",
        "gitManager.getProjectOverview",
        "gitManager.getReflog",
        "gitManager.getStashes",
        "gitManager.getRemoteTags",
        "gitManager.previewMerge",
        "gitManager.listPullRequests",
    ] {
        let services = services.clone();
        registry.register_unary(method, move |request, cancellation| {
            let services = services.clone();
            async move { services.handle_read_unary(request, cancellation).await }
        });
    }
    for method in [
        "gitManager.commit",
        "gitManager.undoCommit",
        "gitManager.discard",
        "gitManager.stagePartial",
        "gitManager.unstagePartial",
        "gitManager.discardPartial",
    ] {
        let services = services.clone();
        registry.register_unary(method, move |request, cancellation| {
            let services = services.clone();
            async move { services.handle_mutation_unary(request, cancellation).await }
        });
    }

    let operation_services = services.clone();
    registry.register_stream_with_context(
        "gitManager.runOperation",
        move |request, context, cancellation| {
            operation_services.operation_stream_with_context(request, context, cancellation)
        },
    );
    // Not spawned: an interrupt drops the handler, and the supervised runner kills the probe's
    // process group or Job.
    let sign_in_services = services.clone();
    registry.register_unary_with_context("git.signIn", move |request, context, cancellation| {
        let services = sign_in_services.clone();
        async move { services.sign_in(request, context, cancellation).await }
    });
    registry.register_stream("subscribeGitManagerSignal", move |request, cancellation| {
        services.git_manager_signal_stream(request, cancellation)
    });
}

async fn send_operation_outputs(
    sender: &mpsc::Sender<RpcStreamChunk>,
    operation: &str,
    outputs: &[ProcessOutput],
) -> Result<(), ()> {
    for output in outputs {
        for (stream, text) in [("stdout", &output.stdout), ("stderr", &output.stderr)] {
            if text.is_empty() {
                continue;
            }
            sender
                .send(Ok(vec![json!({
                    "_tag": "output",
                    "operation": operation,
                    "stream": stream,
                    "text": text,
                })]))
                .await
                .map_err(|_| ())?;
        }
    }
    Ok(())
}

async fn send_terminal_operation_error(
    sender: &mpsc::Sender<RpcStreamChunk>,
    error: DomainOperationError,
) {
    if send_operation_outputs(sender, &error.operation, &error.outputs)
        .await
        .is_err()
    {
        return;
    }
    let mut event = json!({
        "_tag": "failed",
        "operation": error.operation,
        "code": error.code,
        "message": error.message,
        "blocked": error.blocked,
    });
    if let Some(sign_in) = error.sign_in {
        event["signIn"] = json!(sign_in);
    }
    let _ = sender.send(Ok(vec![event])).await;
}

#[derive(Deserialize)]
struct GitManagerCwdInput {
    cwd: PathBuf,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GitSignInInput {
    #[serde(default)]
    project_id: Option<String>,
    cwd: PathBuf,
    remote: String,
    direction: SignInDirection,
    /// The destination the person approved.
    destination: String,
}

fn sign_in_error(tag: &str, message: &str) -> Value {
    json!({ "_tag": tag, "message": message })
}

#[derive(Deserialize)]
struct GitManagerRemoteTagsInput {
    cwd: PathBuf,
    remote: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GitManagerCommitInput {
    cwd: PathBuf,
    summary: String,
    description: String,
    amend: bool,
    no_verify: bool,
    signoff: bool,
    allow_empty: bool,
    co_authors: Vec<CoAuthor>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GitManagerDiscardInput {
    cwd: PathBuf,
    paths: Vec<String>,
    permit_permanent: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GitManagerPartialSelectionInput {
    cwd: PathBuf,
    project_id: String,
    path: String,
    selected_lines: Vec<usize>,
    base_generation: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GitManagerGetCommitsInput {
    cwd: PathBuf,
    pinned_tips: Option<Vec<String>>,
    offset: Option<usize>,
    limit: Option<usize>,
    /// The client shows `changedFilesOmitted`, so a huge first commit may be cut (#390).
    fit_first_commit: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GitManagerSearchCommitsInput {
    cwd: PathBuf,
    query: String,
    pinned_tips: Option<Vec<String>>,
    cursor: Option<String>,
    limit: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GitManagerCompareBranchInput {
    cwd: PathBuf,
    base_branch: String,
    target_branch: String,
    commit_limit: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GitManagerGetProjectOverviewInput {
    project_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GitManagerGetReflogInput {
    cwd: PathBuf,
    limit: Option<usize>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "_tag", rename_all = "kebab-case")]
enum GitManagerDiffSource {
    WorkingTree {
        path: String,
        staged: bool,
    },
    Commit {
        sha: String,
        path: String,
    },
    Stash {
        sha: String,
        path: String,
    },
    Range {
        #[serde(rename = "baseRef")]
        base_ref: String,
        #[serde(rename = "headRef")]
        head_ref: String,
        path: String,
        #[serde(rename = "oldPath", default, skip_serializing_if = "Option::is_none")]
        old_path: Option<String>,
    },
}

impl GitManagerDiffSource {
    fn path(&self) -> &str {
        match self {
            Self::WorkingTree { path, .. }
            | Self::Commit { path, .. }
            | Self::Stash { path, .. }
            | Self::Range { path, .. } => path,
        }
    }

    fn old_path(&self) -> Option<&str> {
        match self {
            Self::Range { old_path, .. } => old_path.as_deref(),
            Self::WorkingTree { .. } | Self::Commit { .. } | Self::Stash { .. } => None,
        }
    }
}

#[derive(Deserialize)]
struct GitManagerGetDiffInput {
    cwd: PathBuf,
    source: GitManagerDiffSource,
    #[serde(rename = "allowLargeText", default)]
    allow_large_text: bool,
}

#[derive(Deserialize)]
struct GitManagerPreviewMergeInput {
    cwd: PathBuf,
    source: String,
    #[serde(default)]
    target: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum DiffSizeClass {
    Patch,
    LargeText,
    Unrenderable,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum PartialMutation {
    Stage,
    Unstage,
    Discard,
}

impl PartialMutation {
    const fn rpc_name(self) -> &'static str {
        match self {
            Self::Stage => "gitManager.stagePartial",
            Self::Unstage => "gitManager.unstagePartial",
            Self::Discard => "gitManager.discardPartial",
        }
    }

    const fn git_operation_name(self) -> &'static str {
        match self {
            Self::Stage => "GitManager.stagePartial",
            Self::Unstage => "GitManager.unstagePartial",
            Self::Discard => "GitManager.discardPartial",
        }
    }

    const fn guard_name(self) -> &'static str {
        match self {
            Self::Stage => "stage-partial",
            Self::Unstage => "unstage-partial",
            Self::Discard => "discard-partial",
        }
    }
}

fn validate_commit_input(input: &GitManagerCommitInput) -> Result<(), Value> {
    if input.summary.trim().is_empty() || input.summary.trim() != input.summary {
        return Err(operation_error(
            "gitManager.commit",
            "invalid-request",
            "The commit summary must be trimmed and non-empty.",
        ));
    }
    if input.co_authors.iter().any(|author| {
        author.name.trim().is_empty()
            || author.name.trim() != author.name
            || author.email.trim().is_empty()
            || author.email.trim() != author.email
    }) {
        return Err(operation_error(
            "gitManager.commit",
            "invalid-request",
            "Every co-author must have a trimmed non-empty name and email.",
        ));
    }
    Ok(())
}

async fn resolve_registered_project_root(
    repositories: &Repositories,
    project_id: &str,
) -> Result<PathBuf, Value> {
    let project = repositories
        .get_project(project_id.to_owned())
        .await
        .map_err(|_| {
            operation_error(
                "gitManager.getProjectOverview",
                "project-resolution-failed",
                "The requested project could not be resolved.",
            )
        })?;
    let Some(project) = project.filter(|project| project.deleted_at.is_none()) else {
        return Err(operation_error(
            "gitManager.getProjectOverview",
            "project-not-found",
            "The requested project was not found.",
        ));
    };
    Ok(PathBuf::from(project.workspace_root))
}

pub(crate) async fn resolve_project_id(
    repositories: &Repositories,
    cwd: &std::path::Path,
) -> Result<String, &'static str> {
    let requested_key = canonical_worktree_path_key(cwd)
        .await
        .map_err(|_| "project-resolution-failed")?;
    let projects = repositories
        .list_projects()
        .await
        .map_err(|_| "project-resolution-failed")?;
    let mut matched = None;
    for project in projects
        .into_iter()
        .filter(|project| project.deleted_at.is_none())
    {
        let root_matches =
            canonical_worktree_path_key(std::path::Path::new(&project.workspace_root))
                .await
                .is_ok_and(|key| key == requested_key);
        let mut thread_matches = false;
        if !root_matches {
            for path in repositories
                .list_threads_by_project(project.project_id.clone())
                .await
                .map_err(|_| "project-resolution-failed")?
                .into_iter()
                .filter(|thread| thread.deleted_at.is_none())
                .filter_map(|thread| thread.worktree_path)
            {
                if canonical_worktree_path_key(std::path::Path::new(&path))
                    .await
                    .is_ok_and(|key| key == requested_key)
                {
                    thread_matches = true;
                    break;
                }
            }
        }
        if root_matches || thread_matches {
            if matched.is_some() {
                return Err("project-ambiguous");
            }
            matched = Some(project.project_id);
        }
    }
    matched.ok_or("project-not-found")
}

/// Resolves the managed BiBCode project for a Git Manager request at `cwd`.
///
/// Exact project roots and adopted thread worktrees always win (preserving existing `resolve_project_id`
/// uniqueness). Only when no project root or adopted thread matches does this inspect Git's worktree
/// inventory for `cwd` to locate the managed project(s) sharing that repository, using
/// `project_id_hint` to disambiguate when multiple projects share one repository.
pub(crate) async fn resolve_git_manager_project_id(
    repository: &GitRepository,
    repositories: &Repositories,
    cwd: &std::path::Path,
    project_id_hint: Option<&str>,
) -> Result<String, &'static str> {
    match resolve_project_id(repositories, cwd).await {
        Ok(project_id) => return Ok(project_id),
        Err("project-not-found") => {}
        Err(other) => return Err(other),
    }

    let requested_key = canonical_worktree_path_key(cwd)
        .await
        .map_err(|_| "project-resolution-failed")?;
    let Ok(inventory) = repository
        .worktree_inventory(cwd, &CancellationToken::new())
        .await
    else {
        return Err("project-not-found");
    };

    let mut registered_keys = HashSet::with_capacity(inventory.records.len());
    for record in &inventory.records {
        if let Ok(key) = canonical_worktree_path_key(&record.path).await {
            registered_keys.insert(key);
        }
    }
    if !registered_keys.contains(&requested_key) {
        return Err("project-not-found");
    }

    let projects = repositories
        .list_projects()
        .await
        .map_err(|_| "project-resolution-failed")?;
    let mut matching_projects = Vec::new();
    for project in projects
        .into_iter()
        .filter(|project| project.deleted_at.is_none())
    {
        let root_in_repo =
            canonical_worktree_path_key(std::path::Path::new(&project.workspace_root))
                .await
                .is_ok_and(|key| registered_keys.contains(&key));
        let mut thread_in_repo = false;
        if !root_in_repo {
            for path in repositories
                .list_threads_by_project(project.project_id.clone())
                .await
                .map_err(|_| "project-resolution-failed")?
                .into_iter()
                .filter(|thread| thread.deleted_at.is_none())
                .filter_map(|thread| thread.worktree_path)
            {
                if canonical_worktree_path_key(std::path::Path::new(&path))
                    .await
                    .is_ok_and(|key| registered_keys.contains(&key))
                {
                    thread_in_repo = true;
                    break;
                }
            }
        }
        if (root_in_repo || thread_in_repo) && !matching_projects.contains(&project.project_id) {
            matching_projects.push(project.project_id);
        }
    }

    match matching_projects.len() {
        0 => Err("project-not-found"),
        1 => Ok(matching_projects
            .into_iter()
            .next()
            .expect("single matching project")),
        _ => match project_id_hint {
            Some(hint) if matching_projects.iter().any(|id| id == hint) => Ok(hint.to_owned()),
            Some(_) => Err("project-mismatch"),
            None => Err("project-ambiguous"),
        },
    }
}

fn operation_blocked(
    snapshot: &GitManagerRefsSnapshot,
    operation: &str,
) -> Option<GitManagerBlockedReason> {
    evaluate_guards(&GuardInput::from_snapshot(snapshot, false))
        .into_values()
        .flatten()
        .find(|reason| reason.operation == operation)
}

fn operation_guard_name(operation: &str) -> &'static str {
    match operation {
        "gitManager.commit" => "commit",
        "gitManager.undoCommit" => "undo-commit",
        "gitManager.discard" => "discard",
        "gitManager.stagePartial" => "stage-partial",
        "gitManager.unstagePartial" => "unstage-partial",
        "gitManager.discardPartial" => "discard-partial",
        _ => "git-manager-mutation",
    }
}

fn blocked_error(operation: &str, reason: GitManagerBlockedReason) -> Value {
    json!({
        "_tag": "GitManagerOperationError",
        "operation": operation,
        "code": reason.code,
        "message": reason.message,
        "blocked": reason,
    })
}

fn mutation_git_error(operation: &str, error: GitCommandError) -> Value {
    let message = error.safe_failure_message();
    operation_error(
        operation,
        "git-command-failed",
        message
            .as_deref()
            .unwrap_or("Git could not complete the requested mutation."),
    )
}

fn discard_error(operation: &str, error: DiscardError) -> Value {
    match error {
        DiscardError::Git(error) => mutation_git_error(operation, error),
    }
}

/// The `gitManager.discard` answer. `keptInStaging` is additive: a client that does not know
/// it ignores it, and a path listed there is never also in `trashUnavailable`, which a client
/// answers by offering a permanent discard of whatever now holds that name.
fn discard_wire(outcome: &DiscardOutcome) -> Value {
    json!({
        "trashed": outcome.trashed,
        "permanentlyDiscarded": outcome.permanently_discarded,
        "trashUnavailable": outcome.trash_unavailable,
        "keptInStaging": outcome.kept_in_staging.iter().map(|kept| json!({
            "path": kept.path,
            "stagedAt": kept.staged_at,
        })).collect::<Vec<_>>(),
    })
}

fn partial_selection_error(operation: &str, error: PartialSelectionError) -> Value {
    match error {
        PartialSelectionError::Stale => operation_error(
            operation,
            "stale-selection",
            "The selected diff changed; refresh it and select the lines again.",
        ),
        PartialSelectionError::DiffTooLarge => operation_error(
            operation,
            "diff-too-large",
            "The selected diff is too large for safe partial staging.",
        ),
        PartialSelectionError::Git(_) => operation_error(
            operation,
            "git-command-failed",
            "Git could not apply the selected lines.",
        ),
    }
}

async fn await_server_owned_mutation(
    operation: impl std::future::Future<Output = RpcResult> + Send + 'static,
) -> RpcResult {
    match tokio::spawn(operation).await {
        Ok(result) => result,
        Err(error) if error.is_panic() => std::panic::resume_unwind(error.into_panic()),
        Err(_) => Err(operation_error(
            "gitManager.mutation",
            "operation-ended",
            "The server-owned Git Manager operation ended without a result.",
        )),
    }
}

async fn get_diff(
    repository: &GitRepository,
    input: GitManagerGetDiffInput,
    cancellation: &CancellationToken,
) -> RpcResult {
    let operation = "gitManager.getDiff";
    let mut pathspecs = vec![input.source.path().to_owned()];
    if let Some(old_path) = input.source.old_path() {
        pathspecs.push(old_path.to_owned());
    }
    validate_pathspecs("GitManager.getDiff", &input.cwd, &pathspecs).map_err(|_| {
        operation_error(
            operation,
            "invalid-path",
            "The requested diff path is invalid.",
        )
    })?;
    if let GitManagerDiffSource::Commit { sha, path } = &input.source
        && is_image_path(path)
    {
        if !valid_object_id(sha) {
            return Err(operation_error(
                operation,
                "invalid-commit",
                "The requested commit identifier is invalid.",
            ));
        }
        let metadata = repository
            .git_manager_commit_diff(&input.cwd, sha, path, cancellation)
            .await
            .map_err(|error| git_error(operation, error))?;
        return render_commit_image_diff(
            input.source.clone(),
            &input.cwd,
            sha,
            path,
            metadata,
            cancellation,
        )
        .await;
    }
    if let GitManagerDiffSource::Range {
        base_ref,
        head_ref,
        path,
        old_path,
    } = &input.source
        && is_image_path(path)
    {
        let (base_sha, head_sha, merge_base_sha) = resolve_range_refs(
            operation,
            repository,
            &input.cwd,
            base_ref,
            head_ref,
            cancellation,
        )
        .await?;
        let metadata = repository
            .git_manager_range_diff(
                &input.cwd,
                &base_sha,
                &head_sha,
                path,
                old_path.as_deref(),
                cancellation,
            )
            .await
            .map_err(|error| git_error(operation, error))?;
        return render_two_sided_image_diff(
            input.source.clone(),
            &input.cwd,
            &merge_base_sha,
            &head_sha,
            old_path.as_deref().unwrap_or(path),
            path,
            metadata,
            cancellation,
        )
        .await;
    }
    let output = match &input.source {
        GitManagerDiffSource::WorkingTree { path, staged } => {
            let mut output = repository
                .git_manager_working_tree_diff(&input.cwd, path, *staged, cancellation)
                .await
                .map_err(|error| git_error(operation, error))?;
            if output.stdout.is_empty() && !*staged {
                let untracked = repository
                    .git_manager_untracked_paths(&input.cwd, path, cancellation)
                    .await
                    .map_err(|error| git_error(operation, error))?;
                if !untracked.stdout.is_empty() {
                    output = repository
                        .git_manager_untracked_diff(&input.cwd, path, cancellation)
                        .await
                        .map_err(|error| git_error(operation, error))?;
                    if !matches!(output.exit_code, 0 | 1) {
                        return Err(operation_error(
                            operation,
                            "git-command-failed",
                            "Git could not read the untracked file diff.",
                        ));
                    }
                }
            }
            output
        }
        GitManagerDiffSource::Commit { sha, path } => {
            if !valid_object_id(sha) {
                return Err(operation_error(
                    operation,
                    "invalid-commit",
                    "The requested commit identifier is invalid.",
                ));
            }
            repository
                .git_manager_commit_diff(&input.cwd, sha, path, cancellation)
                .await
                .map_err(|error| git_error(operation, error))?
        }
        GitManagerDiffSource::Stash { sha, path } => {
            if !valid_object_id(sha) {
                return Err(operation_error(
                    operation,
                    "invalid-stash",
                    "The requested stash identifier is invalid.",
                ));
            }
            stash::diff(repository, &input.cwd, sha, path, cancellation)
                .await
                .map_err(|error| stash_error(operation, error))?
        }
        GitManagerDiffSource::Range {
            base_ref,
            head_ref,
            path,
            old_path,
        } => {
            let (base_sha, head_sha, _) = resolve_range_refs(
                operation,
                repository,
                &input.cwd,
                base_ref,
                head_ref,
                cancellation,
            )
            .await?;
            repository
                .git_manager_range_diff(
                    &input.cwd,
                    &base_sha,
                    &head_sha,
                    path,
                    old_path.as_deref(),
                    cancellation,
                )
                .await
                .map_err(|error| git_error(operation, error))?
        }
    };
    Ok(render_diff(input.source, output, input.allow_large_text))
}

async fn resolve_range_refs(
    operation: &str,
    repository: &GitRepository,
    cwd: &std::path::Path,
    base_ref: &str,
    head_ref: &str,
    cancellation: &CancellationToken,
) -> Result<(String, String, String), Value> {
    if !valid_compare_ref(base_ref) || !valid_compare_ref(head_ref) {
        return Err(operation_error(
            operation,
            "invalid-range-ref",
            "The requested range ref is invalid.",
        ));
    }
    let (base_sha, head_sha) = tokio::try_join!(
        resolve_compare_ref(repository, cwd, base_ref, cancellation),
        resolve_compare_ref(repository, cwd, head_ref, cancellation),
    )
    .map_err(|error| git_error(operation, error))?;
    let (Some(base_sha), Some(head_sha)) = (base_sha, head_sha) else {
        return Err(operation_error(
            operation,
            "range-ref-not-found",
            "The requested range ref could not be resolved.",
        ));
    };
    let merge_base_output = repository
        .git_manager_compare_merge_base(cwd, &base_sha, &head_sha, cancellation)
        .await
        .map_err(|error| git_error(operation, error))?;
    if merge_base_output.exit_code == 1 {
        return Err(operation_error(
            operation,
            "no-merge-base",
            "These branches have no common history to compare.",
        ));
    }
    if merge_base_output.exit_code != 0 {
        return Err(operation_error(
            operation,
            "git-command-failed",
            "Git could not compute the merge base for the requested range.",
        ));
    }
    Ok((
        base_sha,
        head_sha,
        merge_base_output.stdout.trim().to_owned(),
    ))
}

async fn render_commit_image_diff(
    source: GitManagerDiffSource,
    cwd: &std::path::Path,
    sha: &str,
    path: &str,
    metadata_output: ProcessOutput,
    cancellation: &CancellationToken,
) -> RpcResult {
    let before_commitish = format!("{sha}^");
    render_two_sided_image_diff(
        source,
        cwd,
        &before_commitish,
        sha,
        path,
        path,
        metadata_output,
        cancellation,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn render_two_sided_image_diff(
    source: GitManagerDiffSource,
    cwd: &std::path::Path,
    before_commitish: &str,
    after_commitish: &str,
    before_path: &str,
    after_path: &str,
    metadata_output: ProcessOutput,
    cancellation: &CancellationToken,
) -> RpcResult {
    let (before, after) = tokio::join!(
        read_image_blob(cwd, before_commitish, before_path, cancellation),
        read_image_blob(cwd, after_commitish, after_path, cancellation),
    );
    let before = match before {
        Ok(value) => value,
        Err(GitManagerImageBlobError::TooLarge { .. }) => {
            return Ok(unrenderable_image_diff(source));
        }
        Err(GitManagerImageBlobError::Process(_)) => {
            return Err(operation_error(
                "gitManager.getDiff",
                "git-command-failed",
                "Git could not read the requested image blob.",
            ));
        }
    };
    let after = match after {
        Ok(value) => value,
        Err(GitManagerImageBlobError::TooLarge { .. }) => {
            return Ok(unrenderable_image_diff(source));
        }
        Err(GitManagerImageBlobError::Process(_)) => {
            return Err(operation_error(
                "gitManager.getDiff",
                "git-command-failed",
                "Git could not read the requested image blob.",
            ));
        }
    };
    let byte_length = before
        .as_ref()
        .map_or(0, Vec::len)
        .checked_add(after.as_ref().map_or(0, Vec::len))
        .unwrap_or(MAX_DIFF_BUFFER_SIZE + 1);
    if byte_length > MAX_DIFF_BUFFER_SIZE {
        return Ok(unrenderable_image_diff(source));
    }
    if before.is_none() && after.is_none() {
        return Err(operation_error(
            "gitManager.getDiff",
            "image-unavailable",
            "Neither side of the requested image diff exists.",
        ));
    }
    let generation = diff_generation(&parse_working_tree_diff(&metadata_output.stdout));
    let mime_type = mime_guess::from_path(after_path)
        .first_raw()
        .unwrap_or("application/octet-stream");
    Ok(json!({
        "_tag": "image",
        "generation": generation,
        "source": source,
        "byteLength": byte_length,
        "longestLineLength": 0,
        "before": image_diff_side(before.as_deref(), mime_type),
        "after": image_diff_side(after.as_deref(), mime_type),
    }))
}

fn image_diff_side(bytes: Option<&[u8]>, mime_type: &str) -> Value {
    bytes.map_or_else(
        || json!({ "contentBase64": null, "mimeType": null }),
        |bytes| {
            json!({
                "contentBase64": BASE64_STANDARD.encode(bytes),
                "mimeType": mime_type,
            })
        },
    )
}

fn unrenderable_image_diff(source: GitManagerDiffSource) -> Value {
    json!({
        "_tag": "unrenderable",
        "generation": 0,
        "source": source,
        "byteLength": MAX_DIFF_BUFFER_SIZE + 1,
        "longestLineLength": 0,
    })
}

fn is_image_path(path: &str) -> bool {
    std::path::Path::new(path)
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            matches!(
                extension.to_ascii_lowercase().as_str(),
                "png" | "jpg" | "jpeg" | "gif" | "ico" | "webp" | "bmp" | "avif"
            )
        })
}

fn render_diff(
    source: GitManagerDiffSource,
    output: ProcessOutput,
    allow_large_text: bool,
) -> Value {
    render_diff_with_parser(source, output, allow_large_text, parse_working_tree_diff)
}

fn render_diff_with_parser<F>(
    source: GitManagerDiffSource,
    output: ProcessOutput,
    allow_large_text: bool,
    parse_diff: F,
) -> Value
where
    F: FnOnce(&str) -> ParsedFileDiff,
{
    let truncated = output.stdout_truncated;
    let byte_length = if truncated {
        MAX_DIFF_BUFFER_SIZE + 1
    } else {
        output.stdout.len()
    };
    let longest_line_length = if !truncated && byte_length <= MAX_REASONABLE_DIFF_SIZE {
        output
            .stdout
            .lines()
            .map(|line| line.chars().count())
            .max()
            .unwrap_or(0)
    } else {
        0
    };
    let size_class = classify_diff_size(byte_length, longest_line_length, truncated);
    let generation = match size_class {
        DiffSizeClass::Patch => diff_generation(&parse_diff(&output.stdout)),
        DiffSizeClass::LargeText => raw_diff_generation(&output.stdout),
        DiffSizeClass::Unrenderable => 0,
    };
    let metadata = json!({
        "generation": generation,
        "source": source,
        "byteLength": byte_length,
        "longestLineLength": longest_line_length,
    });
    let mut value = match size_class {
        DiffSizeClass::Patch => json!({
            "_tag": "patch",
            "patch": output.stdout,
        }),
        DiffSizeClass::LargeText if allow_large_text => json!({
            "_tag": "patch",
            "patch": output.stdout,
        }),
        DiffSizeClass::LargeText => json!({ "_tag": "large-text" }),
        DiffSizeClass::Unrenderable => json!({ "_tag": "unrenderable" }),
    };
    if let (Some(value), Some(metadata)) = (value.as_object_mut(), metadata.as_object()) {
        value.extend(metadata.clone());
    }
    if value.get("_tag") == Some(&Value::String("patch".to_owned()))
        && !matches!(
            encoded_json_len(&value),
            Ok(encoded_bytes) if encoded_bytes <= MAX_DIFF_RPC_PAYLOAD_BYTES
        )
    {
        let mut unrenderable = json!({ "_tag": "unrenderable" });
        if let (Some(unrenderable), Some(metadata)) =
            (unrenderable.as_object_mut(), metadata.as_object())
        {
            unrenderable.extend(metadata.clone());
            unrenderable.insert("generation".to_owned(), json!(0));
        }
        return unrenderable;
    }
    value
}

fn classify_diff_size(
    byte_length: usize,
    longest_line_length: usize,
    truncated: bool,
) -> DiffSizeClass {
    if truncated || byte_length > MAX_DIFF_BUFFER_SIZE {
        DiffSizeClass::Unrenderable
    } else if byte_length > MAX_REASONABLE_DIFF_SIZE
        || longest_line_length > MAX_DIFF_LINE_CHARACTERS
    {
        DiffSizeClass::LargeText
    } else {
        DiffSizeClass::Patch
    }
}

fn valid_object_id(value: &str) -> bool {
    matches!(value.len(), 40 | 64) && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn decode<T: for<'de> Deserialize<'de>>(payload: Value, operation: &str) -> Result<T, Value> {
    serde_json::from_value(payload).map_err(|_| {
        operation_error(
            operation,
            "invalid-request",
            "The Git Manager request is invalid.",
        )
    })
}

fn encode_result<T: Serialize>(result: Result<T, Value>) -> RpcResult {
    result.and_then(|value| {
        serde_json::to_value(value).map_err(|_| {
            operation_error(
                "gitManager.read",
                "serialization-failed",
                "The Git Manager result could not be encoded.",
            )
        })
    })
}

fn refs_error(operation: &str, error: GitManagerRefsError) -> Value {
    match error {
        GitManagerRefsError::Git(error) => git_error(operation, error),
        GitManagerRefsError::MalformedRefs
        | GitManagerRefsError::Worktrees(_)
        | GitManagerRefsError::Tags(_) => operation_error(
            operation,
            "malformed-git-output",
            "Git returned malformed repository ref state.",
        ),
        GitManagerRefsError::RepositoryState(_) => operation_error(
            operation,
            "repository-state-unavailable",
            "Git repository operation state could not be inspected.",
        ),
    }
}

fn graph_error(operation: &str, error: GitManagerGraphError) -> Value {
    match error {
        GitManagerGraphError::TipsUnresolvable => operation_error(
            operation,
            "history-tips-unresolvable",
            "The pinned history snapshot is no longer available; refresh the history.",
        ),
        GitManagerGraphError::InvalidSearchCursor => operation_error(
            operation,
            "invalid-search-cursor",
            "The commit search cursor is invalid; run the search again.",
        ),
        GitManagerGraphError::SearchCursorExpired => operation_error(
            operation,
            "search-cursor-expired",
            "Search cursor expired; run the search again.",
        ),
        GitManagerGraphError::InvalidCompareRef => operation_error(
            operation,
            "invalid-request",
            "The requested branch reference is invalid.",
        ),
        GitManagerGraphError::CompareBranchNotFound => operation_error(
            operation,
            "branch-not-found",
            "The requested branch could not be resolved.",
        ),
        GitManagerGraphError::MalformedHistory => operation_error(
            operation,
            "malformed-git-output",
            "Git returned malformed commit history.",
        ),
        GitManagerGraphError::Git(error) => git_error(operation, error),
    }
}

fn tag_read_error(operation: &str, error: GitManagerTagError) -> Value {
    match error {
        GitManagerTagError::InvalidName => operation_error(
            operation,
            "invalid-remote-name",
            "The remote name is invalid.",
        ),
        GitManagerTagError::NotFound
        | GitManagerTagError::Malformed
        | GitManagerTagError::CommandFailed
        | GitManagerTagError::Git(_) => operation_error(
            operation,
            "git-command-failed",
            "Git could not list the remote's tags.",
        ),
    }
}

fn stash_error(operation: &str, error: GitManagerStashError) -> Value {
    match error {
        GitManagerStashError::NotFound => operation_error(
            operation,
            "stash-not-found",
            "The requested stash is no longer present; refresh the stash list.",
        ),
        GitManagerStashError::Malformed => operation_error(
            operation,
            "malformed-git-output",
            "Git returned malformed stash state.",
        ),
        GitManagerStashError::CommandFailed | GitManagerStashError::Git(_) => operation_error(
            operation,
            "git-command-failed",
            "Git could not complete the requested stash read.",
        ),
    }
}

fn reflog_error(operation: &str, error: GitManagerReflogError) -> Value {
    match error {
        GitManagerReflogError::NotARepository => operation_error(
            operation,
            "not-a-git-repository",
            "The selected path is not a Git repository.",
        ),
        GitManagerReflogError::Malformed => operation_error(
            operation,
            "malformed-git-output",
            "Git returned malformed reflog output.",
        ),
        GitManagerReflogError::Git(_) => operation_error(
            operation,
            "git-command-failed",
            "Git could not complete the requested reflog read.",
        ),
    }
}

fn merge_error(operation: &str, error: GitManagerMergeError) -> Value {
    match error {
        GitManagerMergeError::InvalidSource => operation_error(
            operation,
            "invalid-merge-source",
            "The requested merge source could not be resolved.",
        ),
        GitManagerMergeError::InvalidTarget => operation_error(
            operation,
            "local-branch-not-found",
            "The merge target branch no longer exists; refresh the repository refs.",
        ),
        GitManagerMergeError::GitTooOld { found } => operation_error(
            operation,
            "git-too-old",
            &format!("Merge preview needs Git 2.38 or later on this environment (found {found})."),
        ),
        GitManagerMergeError::MergeTreeFailed { detail } => operation_error(
            operation,
            "merge-tree-failed",
            &format!("Git could not compute the merge preview: {detail}"),
        ),
        GitManagerMergeError::CurrentUnavailable => operation_error(
            operation,
            "head-unavailable",
            "The current HEAD could not be resolved for merge preview.",
        ),
        GitManagerMergeError::MalformedComparison => operation_error(
            operation,
            "malformed-git-output",
            "Git returned malformed merge comparison state.",
        ),
        GitManagerMergeError::Git(_) => operation_error(
            operation,
            "git-command-failed",
            "Git could not complete the merge preview.",
        ),
    }
}

fn merge_preview_value(preview: merge::GitManagerMergePreviewResult) -> Value {
    let mut value = json!({
        "source": preview.source,
        "current": preview.current,
        "ahead": preview.ahead,
        "behind": preview.behind,
    });
    let fields = value
        .as_object_mut()
        .expect("merge preview metadata is an object");
    match preview.preview {
        GitManagerMergePreview::Clean => {
            fields.insert("_tag".to_owned(), json!("clean"));
        }
        GitManagerMergePreview::Conflicted { file_count } => {
            fields.insert("_tag".to_owned(), json!("conflicted"));
            fields.insert("fileCount".to_owned(), json!(file_count));
        }
        GitManagerMergePreview::UnrelatedHistories => {
            fields.insert("_tag".to_owned(), json!("unrelated-histories"));
        }
    }
    value
}

fn git_error(operation: &str, error: GitCommandError) -> Value {
    let message = error.safe_failure_message();
    operation_error(
        operation,
        "git-command-failed",
        message
            .as_deref()
            .unwrap_or("Git could not complete the requested read."),
    )
}

fn operation_error(operation: &str, code: &str, message: &str) -> Value {
    json!({
        "_tag": "GitManagerOperationError",
        "operation": operation,
        "code": code,
        "message": message,
        "blocked": null,
    })
}

fn not_implemented_error(operation: &str) -> Value {
    json!({
        "_tag": "GitManagerOperationError",
        "operation": operation,
        "code": "not-implemented",
        "message": "This Git Manager operation is not implemented yet.",
        "blocked": null,
    })
}

#[cfg(test)]
mod tests {
    use std::{fs, path::Path, process::Command, sync::Arc, time::Duration};

    use tempfile::TempDir;
    use tokio::sync::{Semaphore, oneshot};

    use super::*;

    #[test]
    fn a_discard_answer_names_where_a_stranded_entry_is_kept() {
        let outcome = DiscardOutcome {
            trash_unavailable: vec!["kept.txt".into()],
            kept_in_staging: vec![crate::git::manager::operations::KeptInStaging {
                path: "dir/victim.txt".into(),
                staged_at: "bibcode-discard/0f3a/victim.txt".into(),
            }],
            ..Default::default()
        };
        let wire = discard_wire(&outcome);
        assert_eq!(wire["trashUnavailable"], json!(["kept.txt"]));
        assert_eq!(
            wire["keptInStaging"],
            json!([{ "path": "dir/victim.txt", "stagedAt": "bibcode-discard/0f3a/victim.txt" }])
        );
        assert_eq!(
            discard_wire(&DiscardOutcome::default())["keptInStaging"],
            json!([])
        );
    }

    #[test]
    fn git_failure_messages_keep_known_exit_status_without_forwarding_private_detail() {
        let error = GitCommandError {
            tag: "GitCommandError",
            operation: "private-operation-sentinel".into(),
            command: "private-command-sentinel".into(),
            cwd: "private-cwd-sentinel".into(),
            diagnostics: Some(Box::new(crate::git::GitCommandDiagnostics {
                exit_code: Some(23),
                ..Default::default()
            })),
            detail: "stdout-sentinel Bearer credential-sentinel".into(),
        };
        for value in [
            git_error("gitManager.getRefs", error.clone()),
            mutation_git_error("gitManager.commit", error),
        ] {
            let message = value["message"].as_str().expect("message");
            assert!(message.contains("status 23"), "{message}");
            assert!(!message.contains("sentinel"));
            assert_eq!(value["code"], "git-command-failed");
        }
    }

    #[tokio::test]
    async fn git_launch_failure_survives_repository_and_manager_boundaries() {
        let sandbox = crate::test_support::TestSandbox::new("git-manager-launch-failure");
        let repository = GitRepository::default();
        let error = repository
            .run(
                "private-operation-sentinel",
                &sandbox.root().join("absent-workspace"),
                &["status".into()],
                &CancellationToken::new(),
            )
            .await
            .expect_err("absent owned cwd prevents the process from starting");
        for value in [
            git_error("gitManager.getRefs", error.clone()),
            mutation_git_error("gitManager.commit", error),
        ] {
            let message = value["message"].as_str().expect("message");
            assert!(message.contains("Could not start git"), "{message}");
            assert!(
                message.contains("required file or directory")
                    || message.contains("required path is not a directory"),
                "{message}"
            );
            assert!(message.contains("repository folder"));
            assert!(!message.contains("not installed"));
            assert!(!message.contains("sentinel"));
            assert!(!message.contains(sandbox.root().to_string_lossy().as_ref()));
            assert_eq!(value["code"], "git-command-failed");
        }
    }
    use crate::{
        persistence::{Database, ProjectionProject, Repositories, run_migrations},
        rpc::{ACTIVE_RPC_METHODS, MethodMode, RequestId},
        worktree_catalog::{WorkspaceAvailabilityRegistry, WorktreeCatalogService},
    };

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

    fn repository_with_change() -> TempDir {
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
        fs::write(repository.path().join("tracked.txt"), "base\n").expect("base file");
        git(repository.path(), &["add", "tracked.txt"]);
        git(repository.path(), &["commit", "-q", "-m", "base"]);
        fs::write(repository.path().join("tracked.txt"), "changed\n").expect("changed file");
        repository
    }

    fn request(tag: &str, payload: Value) -> RpcRequest {
        RpcRequest {
            id: RequestId::try_from("1").expect("request id"),
            tag: tag.to_owned(),
            payload,
            headers: Vec::new(),
            trace_id: None,
            span_id: None,
            sampled: None,
        }
    }

    fn registry_with_non_git_manager_methods() -> RpcRegistry {
        let mut registry = RpcRegistry::empty();
        for method in ACTIVE_RPC_METHODS
            .iter()
            .filter(|method| !method.name.starts_with("gitManager."))
            .filter(|method| method.name != "subscribeGitManagerSignal")
        {
            match method.mode {
                MethodMode::Unary => registry
                    .register_unary(method.name, |_request, _cancellation| async {
                        Ok(json!({}))
                    }),
                MethodMode::Stream => {
                    registry.register_stream(method.name, |_request, _cancellation| {
                        let (_sender, receiver) = mpsc::channel(1);
                        receiver
                    });
                }
            }
        }
        registry
    }

    #[test]
    fn registers_every_git_manager_method_needed_by_production_startup() {
        let mut registry = registry_with_non_git_manager_methods();
        register_git_manager_rpc(&mut registry, GitManagerRpcServices);
        registry
            .validate_complete()
            .expect("the production Git Manager registry is complete");
    }

    #[test]
    fn registry_validation_fails_when_git_manager_registration_is_omitted() {
        let registry = registry_with_non_git_manager_methods();
        let error = registry
            .validate_complete()
            .expect_err("Git Manager methods are required at startup");
        assert!(error.contains("gitManager.commit"));
        assert!(error.contains("subscribeGitManagerSignal"));
    }

    #[test]
    fn diff_size_ladder_uses_the_server_side_contract_boundaries() {
        assert_eq!(
            classify_diff_size(MAX_REASONABLE_DIFF_SIZE, 5_000, false),
            DiffSizeClass::Patch
        );
        assert_eq!(
            classify_diff_size(MAX_REASONABLE_DIFF_SIZE + 1, 0, false),
            DiffSizeClass::LargeText
        );
        assert_eq!(
            classify_diff_size(128, 5_001, false),
            DiffSizeClass::LargeText
        );
        assert_eq!(
            classify_diff_size(MAX_DIFF_BUFFER_SIZE + 1, 0, true),
            DiffSizeClass::Unrenderable
        );
    }

    #[test]
    fn all_phase_09_read_handlers_require_only_the_read_scope() {
        for method in [
            "gitManager.getRefs",
            "gitManager.getCommits",
            "gitManager.searchCommits",
            "gitManager.getDiff",
            "gitManager.getStashes",
            "gitManager.previewMerge",
        ] {
            assert_eq!(
                crate::auth::required_scope(method),
                Some("orchestration:read")
            );
        }
        assert!(GIT_MANAGER_UNARY_METHODS.contains(&"gitManager.searchCommits"));
    }

    #[tokio::test]
    async fn search_commits_read_handler_returns_matching_commits() {
        let repository = repository_with_change();
        let cwd = repository.path().to_string_lossy().into_owned();
        let response = GitManagerRpcServices
            .handle_read_unary(
                request(
                    "gitManager.searchCommits",
                    json!({
                        "cwd": cwd,
                        "query": "base",
                        "limit": 10
                    }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("searchCommits response");
        assert_eq!(response["commits"].as_array().map(Vec::len), Some(1));
        assert_eq!(response["exhausted"], true);
        assert_eq!(response["nextCursor"], Value::Null);
    }

    #[tokio::test]
    async fn search_commits_read_handler_returns_search_cursor_expired_for_unknown_snapshot() {
        let repository = repository_with_change();
        let cwd = repository.path().to_string_lossy().into_owned();
        let unknown_cursor = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(br#"{"snapshotId":"missing-snapshot","offset":1}"#);
        let error = GitManagerRpcServices
            .handle_read_unary(
                request(
                    "gitManager.searchCommits",
                    json!({
                        "cwd": cwd,
                        "query": "base",
                        "cursor": unknown_cursor,
                        "limit": 10
                    }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect_err("unknown snapshot cursor must return typed error");
        assert_eq!(error["_tag"], "GitManagerOperationError");
        assert_eq!(error["code"], "search-cursor-expired");
    }

    #[test]
    fn partial_staging_handlers_require_the_operate_scope() {
        for method in [
            "gitManager.stagePartial",
            "gitManager.unstagePartial",
            "gitManager.discardPartial",
        ] {
            assert_eq!(
                crate::auth::required_scope(method),
                Some("orchestration:operate")
            );
        }
    }

    #[tokio::test]
    async fn read_handler_returns_working_tree_and_commit_patches() {
        let repository = repository_with_change();
        let cwd = repository.path().to_string_lossy().into_owned();
        let working = GitManagerRpcServices
            .handle_read_unary(
                request(
                    "gitManager.getDiff",
                    json!({
                        "cwd": cwd,
                        "source": {
                            "_tag": "working-tree",
                            "path": "tracked.txt",
                            "staged": false
                        }
                    }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("working-tree diff");
        assert_eq!(working["_tag"], "patch");
        assert!(
            working["patch"]
                .as_str()
                .is_some_and(|patch| patch.contains("changed"))
        );

        let sha = Command::new("git")
            .args(["rev-parse", "HEAD"])
            .current_dir(repository.path())
            .output()
            .expect("read commit sha");
        let sha = String::from_utf8(sha.stdout)
            .expect("UTF-8 sha")
            .trim()
            .to_owned();
        let commit = GitManagerRpcServices
            .handle_read_unary(
                request(
                    "gitManager.getDiff",
                    json!({
                        "cwd": cwd,
                        "source": { "_tag": "commit", "sha": sha, "path": "tracked.txt" }
                    }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("commit diff");
        assert_eq!(commit["_tag"], "patch");
        assert!(
            commit["patch"]
                .as_str()
                .is_some_and(|patch| patch.contains("base"))
        );
    }

    #[tokio::test]
    async fn stash_diff_resolves_the_stable_sha() {
        let repository = repository_with_change();
        git(repository.path(), &["stash", "push", "-q", "-m", "saved"]);
        let sha = Command::new("git")
            .args(["rev-parse", "refs/stash"])
            .current_dir(repository.path())
            .output()
            .expect("read stash sha");
        let sha = String::from_utf8(sha.stdout)
            .expect("UTF-8 stash sha")
            .trim()
            .to_owned();
        let diff = GitManagerRpcServices
            .handle_read_unary(
                request(
                    "gitManager.getDiff",
                    json!({
                        "cwd": repository.path(),
                        "source": {
                            "_tag": "stash",
                            "sha": sha,
                            "path": "tracked.txt"
                        }
                    }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("stash diff");
        assert_eq!(diff["_tag"], "patch");
        assert!(
            diff["patch"]
                .as_str()
                .is_some_and(|patch| patch.contains("changed"))
        );
    }

    #[tokio::test]
    async fn pull_request_read_without_a_supported_provider_is_structured_unavailable() {
        let repository = repository_with_change();

        let result = GitManagerRpcServices
            .handle_read_unary(
                request(
                    "gitManager.listPullRequests",
                    json!({ "cwd": repository.path() }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("unsupported provider is a result, not an RPC failure");

        assert_eq!(result["status"], "unavailable");
        assert_eq!(result["pullRequests"], json!([]));
        assert_eq!(result["checks"], json!([]));
    }

    fn primary_branch(
        snapshot: &crate::worktree_catalog::WorktreeCatalogSnapshot,
    ) -> Option<String> {
        snapshot
            .worktrees
            .iter()
            .find(|worktree| worktree.is_primary)
            .and_then(|worktree| worktree.branch.clone())
    }

    #[tokio::test]
    async fn branch_checkout_publishes_the_new_head_to_catalog_subscribers_without_polling() {
        let repository_fixture = TempDir::new().expect("temporary repository");
        let repo = repository_fixture.path();
        git(repo, &["init", "-q", "-b", "main"]);
        git(repo, &["config", "user.name", "Git Manager Test"]);
        git(repo, &["config", "user.email", "git-manager@example.test"]);
        fs::write(repo.join("tracked.txt"), "base\n").expect("base file");
        git(repo, &["add", "tracked.txt"]);
        git(repo, &["commit", "-q", "-m", "base"]);
        git(repo, &["branch", "feature"]);
        let database = Database::open_in_memory().await.expect("database");
        database
            .call(|connection| {
                run_migrations(connection, None)?;
                Ok(())
            })
            .await
            .expect("migrations");
        let repositories = Repositories::new(database);
        repositories
            .upsert_project(ProjectionProject {
                project_id: "project-checkout".to_owned(),
                title: "Checkout".to_owned(),
                workspace_root: repo.to_string_lossy().into_owned(),
                default_model_selection: None,
                scripts: json!([]),
                worktree_discovery: json!({}),
                worktree_repository_key: None,
                created_at: "2026-08-31T00:00:00Z".to_owned(),
                updated_at: "2026-08-31T00:00:00Z".to_owned(),
                deleted_at: None,
                repository_identity: None,
                code_review_prompt: String::new(),
            })
            .await
            .expect("project projection");
        let repository = Arc::new(GitRepository::default());
        let broadcaster = StatusBroadcaster::new(repository.clone(), Duration::from_secs(3_600), 8);
        let availability = WorkspaceAvailabilityRegistry::new();
        // A one-hour poll interval proves that only an explicit invalidation can
        // deliver the checked-out branch within the assertion window.
        let catalog = WorktreeCatalogService::new_with_options_for_test(
            Arc::new(repositories.clone()),
            repository.clone(),
            availability.clone(),
            crate::worktree_catalog::CatalogServiceOptions {
                poll_interval: Duration::from_secs(3_600),
                ..crate::worktree_catalog::CatalogServiceOptions::default()
            },
        );
        let services = GitManagerRpcServices::with_dependencies(
            repository,
            broadcaster,
            catalog.clone(),
            repositories,
            availability,
            Arc::new(NativeFileTrash::default()),
        );
        let mut subscription = catalog
            .subscribe("project-checkout")
            .await
            .expect("catalog subscription");
        assert_eq!(
            primary_branch(&subscription.initial_latest()).as_deref(),
            Some("main")
        );

        let mut stream = services.operation_stream(
            request(
                "gitManager.runOperation",
                json!({
                    "_tag": "branch-checkout", "cwd": repo, "projectId": "project-checkout",
                    "name": "feature", "strategy": "bring"
                }),
            ),
            CancellationToken::new(),
        );
        let mut finished = false;
        while let Some(chunk) = tokio::time::timeout(Duration::from_secs(15), stream.recv())
            .await
            .expect("operation stream timeout")
        {
            for event in chunk.expect("operation chunk") {
                assert_ne!(event["_tag"], "failed", "checkout failed: {event}");
                finished |= event["_tag"] == "finished";
            }
        }
        assert!(finished, "the checkout operation finished");

        let updated = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let snapshot = subscription.changed().await.expect("catalog stays alive");
                if primary_branch(&snapshot).as_deref() == Some("feature") {
                    return snapshot;
                }
            }
        })
        .await
        .expect("the catalog publishes the checked-out branch without waiting for its poller");
        assert!(updated.authoritative);
    }

    #[tokio::test]
    async fn configured_commit_handler_commits_the_visible_index_without_a_socket() {
        let repository_fixture = repository_with_change();
        git(repository_fixture.path(), &["add", "tracked.txt"]);
        let database = Database::open_in_memory().await.expect("database");
        database
            .call(|connection| {
                run_migrations(connection, None)?;
                Ok(())
            })
            .await
            .expect("migrations");
        let repositories = Repositories::new(database);
        repositories
            .upsert_project(ProjectionProject {
                project_id: "project-commit".to_owned(),
                title: "Commit".to_owned(),
                workspace_root: repository_fixture.path().to_string_lossy().into_owned(),
                default_model_selection: None,
                scripts: json!([]),
                worktree_discovery: json!({}),
                worktree_repository_key: None,
                created_at: "2026-08-31T00:00:00Z".to_owned(),
                updated_at: "2026-08-31T00:00:00Z".to_owned(),
                deleted_at: None,
                repository_identity: None,
                code_review_prompt: String::new(),
            })
            .await
            .expect("project projection");
        let repository = Arc::new(GitRepository::default());
        let broadcaster = StatusBroadcaster::new(repository.clone(), Duration::from_secs(3_600), 8);
        let availability = WorkspaceAvailabilityRegistry::new();
        let catalog = WorktreeCatalogService::new_with_availability_registry(
            Arc::new(repositories.clone()),
            repository.clone(),
            availability.clone(),
        );
        let services = GitManagerRpcServices::with_dependencies(
            repository,
            broadcaster,
            catalog.clone(),
            repositories,
            availability,
            Arc::new(NativeFileTrash::default()),
        );

        let result = services
            .handle_mutation_unary(
                request(
                    "gitManager.commit",
                    json!({
                        "cwd": repository_fixture.path(),
                        "summary": "Visible index commit",
                        "description": "through stdin",
                        "amend": false,
                        "noVerify": false,
                        "signoff": false,
                        "allowEmpty": false,
                        "coAuthors": []
                    }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("configured commit succeeds");

        assert_eq!(result["empty"], false);
        assert!(result["sha"].as_str().is_some_and(|sha| !sha.is_empty()));
        let message = Command::new("git")
            .args(["log", "-1", "--format=%B"])
            .current_dir(repository_fixture.path())
            .output()
            .expect("read committed message");
        assert_eq!(
            String::from_utf8(message.stdout).expect("UTF-8 commit message"),
            "Visible index commit\n\nthrough stdin\n\n"
        );

        let empty_discard = services
            .handle_mutation_unary(
                request(
                    "gitManager.discard",
                    json!({
                        "cwd": repository_fixture.path(),
                        "paths": [],
                        "permitPermanent": false
                    }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect_err("discard paths are non-empty on the wire");
        assert_eq!(empty_discard["code"], "invalid-request");

        git(
            repository_fixture.path(),
            &["tag", "-a", "protected", "-m", "protected"],
        );
        let tagged_head = Command::new("git")
            .args(["rev-parse", "HEAD"])
            .current_dir(repository_fixture.path())
            .output()
            .expect("read tagged head");
        let tagged_head = String::from_utf8(tagged_head.stdout)
            .expect("UTF-8 tagged head")
            .trim()
            .to_owned();
        let tagged = services
            .handle_mutation_unary(
                request(
                    "gitManager.undoCommit",
                    json!({ "cwd": repository_fixture.path() }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect_err("annotated tags block undo");
        assert_eq!(tagged["code"], "tagged-commit");
        let current_head = Command::new("git")
            .args(["rev-parse", "HEAD"])
            .current_dir(repository_fixture.path())
            .output()
            .expect("read current head");
        assert_eq!(
            String::from_utf8(current_head.stdout)
                .expect("UTF-8 current head")
                .trim(),
            tagged_head
        );
        git(repository_fixture.path(), &["tag", "-d", "protected"]);

        let (entered, entered_rx) = oneshot::channel();
        let release = Arc::new(Semaphore::new(0));
        let held_catalog = catalog.clone();
        let held_release = release.clone();
        let held = tokio::spawn(async move {
            held_catalog
                .with_project_mutation_lock("project-commit", || async move {
                    let _ = entered.send(());
                    held_release
                        .acquire()
                        .await
                        .expect("lock release remains open")
                        .forget();
                })
                .await;
        });
        entered_rx.await.expect("catalog mutation lock acquired");
        let rejected = services
            .handle_mutation_unary(
                request(
                    "gitManager.commit",
                    json!({
                        "cwd": repository_fixture.path(),
                        "summary": "Concurrent commit",
                        "description": "",
                        "amend": false,
                        "noVerify": false,
                        "signoff": false,
                        "allowEmpty": false,
                        "coAuthors": []
                    }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect_err("a held catalog lock rejects the second mutation");
        assert_eq!(rejected["code"], "operation-in-flight");
        assert_eq!(rejected["blocked"]["code"], "operation-in-flight");
        release.add_permits(1);
        held.await.expect("held catalog mutation joins");
    }

    #[tokio::test]
    async fn compare_branch_uses_three_dot_merge_base_and_range_diff_excludes_unrelated_base_changes()
     {
        assert!(!crate::diagnostics::profiler::latency::is_long_running(
            "gitManager.compareBranch"
        ));
        assert_eq!(
            crate::auth::required_scope("gitManager.compareBranch"),
            Some("orchestration:read")
        );
        assert!(GIT_MANAGER_UNARY_METHODS.contains(&"gitManager.compareBranch"));

        let repository = TempDir::new().expect("temporary repository");
        let repo = repository.path();
        git(repo, &["init", "-q", "-b", "main"]);
        git(repo, &["config", "user.name", "Git Manager Test"]);
        git(repo, &["config", "user.email", "git-manager@example.test"]);
        fs::write(repo.join("shared.txt"), "base\n").expect("shared file");
        fs::write(repo.join("main-only.txt"), "v1\n").expect("main-only file");
        git(repo, &["add", "shared.txt", "main-only.txt"]);
        git(repo, &["commit", "-q", "-m", "root commit"]);

        git(repo, &["checkout", "-q", "-b", "feature"]);
        fs::write(repo.join("feature.txt"), "feature change\n").expect("feature file");
        git(repo, &["add", "feature.txt"]);
        git(repo, &["commit", "-q", "-m", "feature commit"]);

        git(repo, &["checkout", "-q", "main"]);
        fs::write(repo.join("main-only.txt"), "v2 on main after branch\n").expect("main v2");
        git(repo, &["add", "main-only.txt"]);
        git(repo, &["commit", "-q", "-m", "unrelated main commit"]);

        let compared = GitManagerRpcServices
            .handle_read_unary(
                request(
                    "gitManager.compareBranch",
                    json!({
                        "cwd": repo,
                        "baseBranch": "main",
                        "targetBranch": "feature"
                    }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("compareBranch response");

        assert_eq!(compared["status"], "ok");
        assert!(
            compared["mergeBaseSha"]
                .as_str()
                .is_some_and(valid_object_id)
        );
        assert_eq!(compared["aheadCount"], 1);
        assert_eq!(compared["behindCount"], 1);
        assert_eq!(compared["aheadTruncated"], false);
        assert_eq!(compared["behindTruncated"], false);
        assert_eq!(compared["aheadCommits"][0]["subject"], "feature commit");
        assert_eq!(
            compared["behindCommits"][0]["subject"],
            "unrelated main commit"
        );
        let files = compared["files"].as_array().expect("compared files");
        assert_eq!(
            files.len(),
            1,
            "only branch-introduced file should appear: {files:?}"
        );
        assert_eq!(files[0]["path"], "feature.txt");
        assert_eq!(files[0]["status"], "added");

        let feature_diff = GitManagerRpcServices
            .handle_read_unary(
                request(
                    "gitManager.getDiff",
                    json!({
                        "cwd": repo,
                        "source": {
                            "_tag": "range",
                            "baseRef": "main",
                            "headRef": "feature",
                            "path": "feature.txt"
                        }
                    }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("range diff for feature.txt");
        assert_eq!(feature_diff["_tag"], "patch");
        assert!(
            feature_diff["patch"]
                .as_str()
                .is_some_and(|patch| patch.contains("+feature change"))
        );

        let unrelated_diff = GitManagerRpcServices
            .handle_read_unary(
                request(
                    "gitManager.getDiff",
                    json!({
                        "cwd": repo,
                        "source": {
                            "_tag": "range",
                            "baseRef": "main",
                            "headRef": "feature",
                            "path": "main-only.txt"
                        }
                    }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("range diff for unrelated main-only.txt");
        assert_eq!(unrelated_diff["_tag"], "patch");
        assert_eq!(
            unrelated_diff["patch"], "",
            "three-dot range diff must exclude unrelated main changes after merge-base"
        );
    }

    #[tokio::test]
    async fn compare_branch_caps_commits_and_handles_no_merge_base_unborn_detached_and_size_ladder()
    {
        // 1. Unborn repo
        let unborn = TempDir::new().expect("unborn repo");
        git(unborn.path(), &["init", "-q", "-b", "main"]);
        let unborn_res = GitManagerRpcServices
            .handle_read_unary(
                request(
                    "gitManager.compareBranch",
                    json!({
                        "cwd": unborn.path(),
                        "baseBranch": "main",
                        "targetBranch": "HEAD"
                    }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("unborn compare");
        assert_eq!(unborn_res["status"], "no-merge-base");
        assert_eq!(unborn_res["mergeBaseSha"], Value::Null);
        assert_eq!(unborn_res["aheadCount"], 0);
        assert_eq!(unborn_res["behindCount"], 0);

        // 2. Orphan / no-merge-base
        let orphan_repo = TempDir::new().expect("orphan repo");
        let repo = orphan_repo.path();
        git(repo, &["init", "-q", "-b", "main"]);
        git(repo, &["config", "user.name", "Git Manager Test"]);
        git(repo, &["config", "user.email", "git-manager@example.test"]);
        fs::write(repo.join("main.txt"), "main\n").expect("main file");
        git(repo, &["add", "main.txt"]);
        git(repo, &["commit", "-q", "-m", "main commit"]);
        git(repo, &["checkout", "-q", "--orphan", "orphan"]);
        git(repo, &["rm", "-rf", "-q", "."]);
        fs::write(repo.join("orphan.txt"), "orphan\n").expect("orphan file");
        git(repo, &["add", "orphan.txt"]);
        git(repo, &["commit", "-q", "-m", "orphan commit"]);

        let no_base = GitManagerRpcServices
            .handle_read_unary(
                request(
                    "gitManager.compareBranch",
                    json!({
                        "cwd": repo,
                        "baseBranch": "main",
                        "targetBranch": "orphan"
                    }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("disjoint histories compare");
        assert_eq!(no_base["status"], "no-merge-base");
        assert_eq!(no_base["mergeBaseSha"], Value::Null);
        assert_eq!(no_base["files"], json!([]));

        // 3. Detached HEAD & 200-commit cap + large-text range diff ladder
        let cap_repo = TempDir::new().expect("cap repo");
        let cap = cap_repo.path();
        git(cap, &["init", "-q", "-b", "main"]);
        git(cap, &["config", "user.name", "Git Manager Test"]);
        git(cap, &["config", "user.email", "git-manager@example.test"]);
        fs::write(cap.join("base.txt"), "0\n").expect("base file");
        git(cap, &["add", "base.txt"]);
        git(cap, &["commit", "-q", "-m", "base"]);
        git(cap, &["checkout", "-q", "-b", "topic"]);
        for idx in 1..=205 {
            fs::write(cap.join("base.txt"), format!("{idx}\n")).expect("step file");
            git(cap, &["add", "base.txt"]);
            git(cap, &["commit", "-q", "-m", &format!("step {idx}")]);
        }
        // Add a >4.4 MB file to test pre-parser range diff size ladder
        let oversized = "x".repeat(MAX_REASONABLE_DIFF_SIZE + 1024);
        fs::write(cap.join("huge.txt"), &oversized).expect("huge file");
        git(cap, &["add", "huge.txt"]);
        git(cap, &["commit", "-q", "-m", "add huge"]);

        git(cap, &["checkout", "-q", "--detach", "topic"]);
        let capped = GitManagerRpcServices
            .handle_read_unary(
                request(
                    "gitManager.compareBranch",
                    json!({
                        "cwd": cap,
                        "baseBranch": "main",
                        "targetBranch": "HEAD",
                        "commitLimit": 250
                    }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("detached capped compare");
        assert_eq!(capped["status"], "ok");
        assert_eq!(capped["aheadCount"], 206);
        assert_eq!(capped["aheadTruncated"], true);
        assert_eq!(capped["aheadCommits"].as_array().map(Vec::len), Some(200));

        let huge_diff = GitManagerRpcServices
            .handle_read_unary(
                request(
                    "gitManager.getDiff",
                    json!({
                        "cwd": cap,
                        "source": {
                            "_tag": "range",
                            "baseRef": "main",
                            "headRef": "HEAD",
                            "path": "huge.txt"
                        }
                    }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("range huge diff");
        assert_eq!(huge_diff["_tag"], "large-text");
        assert!(
            huge_diff["byteLength"]
                .as_u64()
                .is_some_and(|len| len > MAX_REASONABLE_DIFF_SIZE as u64)
        );
        assert!(huge_diff.get("patch").is_none());

        let allowed_huge_diff = GitManagerRpcServices
            .handle_read_unary(
                request(
                    "gitManager.getDiff",
                    json!({
                        "cwd": cap,
                        "source": {
                            "_tag": "range",
                            "baseRef": "main",
                            "headRef": "HEAD",
                            "path": "huge.txt"
                        },
                        "allowLargeText": true
                    }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("range huge diff with allowLargeText");
        assert_eq!(allowed_huge_diff["_tag"], "patch");
        assert!(
            allowed_huge_diff["patch"]
                .as_str()
                .is_some_and(|patch| patch.contains(&oversized))
        );
    }

    #[test]
    fn render_diff_classifies_oversized_and_truncated_diffs_before_parsing() {
        let source = GitManagerDiffSource::WorkingTree {
            path: "large.txt".to_owned(),
            staged: false,
        };
        let huge_output = ProcessOutput {
            exit_code: 0,
            stdout: "x".repeat(MAX_REASONABLE_DIFF_SIZE + 64),
            stderr: String::new(),
            stdout_truncated: false,
            stderr_truncated: false,
        };
        let huge_initial =
            render_diff_with_parser(source.clone(), huge_output.clone(), false, |_| {
                panic!("parse_working_tree_diff must not run for large-text diff");
            });
        assert_eq!(huge_initial["_tag"], "large-text");
        assert!(huge_initial.get("patch").is_none());

        let huge_allowed = render_diff_with_parser(source.clone(), huge_output, true, |_| {
            panic!("parse_working_tree_diff must not run for allowLargeText diff");
        });
        assert_eq!(huge_allowed["_tag"], "patch");
        assert_eq!(huge_initial["generation"], huge_allowed["generation"]);

        let long_line_output = ProcessOutput {
            exit_code: 0,
            stdout: format!("+{}", "a".repeat(MAX_DIFF_LINE_CHARACTERS + 5)),
            stderr: String::new(),
            stdout_truncated: false,
            stderr_truncated: false,
        };
        let long_line = render_diff_with_parser(source.clone(), long_line_output, false, |_| {
            panic!("parse_working_tree_diff must not run for long-line large-text diff");
        });
        assert_eq!(long_line["_tag"], "large-text");

        let truncated_output = ProcessOutput {
            exit_code: 0,
            stdout: "partial".to_owned(),
            stderr: String::new(),
            stdout_truncated: true,
            stderr_truncated: false,
        };
        let unrenderable = render_diff_with_parser(source.clone(), truncated_output, true, |_| {
            panic!("parse_working_tree_diff must not run for truncated unrenderable diff");
        });
        assert_eq!(unrenderable["_tag"], "unrenderable");
        assert!(unrenderable.get("patch").is_none());

        let small_output = ProcessOutput {
            exit_code: 0,
            stdout: "@@ -1 +1 @@\n-old\n+new\n".to_owned(),
            stderr: String::new(),
            stdout_truncated: false,
            stderr_truncated: false,
        };
        let mut parsed_normal = false;
        let normal = render_diff_with_parser(source, small_output, false, |text| {
            parsed_normal = true;
            parse_working_tree_diff(text)
        });
        assert!(parsed_normal);
        assert_eq!(normal["_tag"], "patch");
    }

    #[tokio::test]
    async fn compare_branch_disambiguates_colliding_refs_pins_tips_and_diffs_pure_renames() {
        let remote_dir = TempDir::new().expect("bare remote");
        git(remote_dir.path(), &["init", "-q", "--bare"]);

        let seed_dir = TempDir::new().expect("seed clone");
        let seed = seed_dir.path();
        git(seed, &["init", "-q", "-b", "main"]);
        git(seed, &["config", "user.name", "Git Manager Test"]);
        git(seed, &["config", "user.email", "git-manager@example.test"]);
        fs::write(
            seed.join("old-name.txt"),
            "renamed body line 1\nline 2\nline 3\nline 4\n",
        )
        .expect("old file");
        git(seed, &["add", "old-name.txt"]);
        git(seed, &["commit", "-q", "-m", "initial"]);
        git(
            seed,
            &[
                "remote",
                "add",
                "origin",
                remote_dir.path().to_str().unwrap(),
            ],
        );
        git(seed, &["push", "-q", "origin", "main"]);

        // Create remote branch `topic` with commit A + pure file rename.
        git(seed, &["checkout", "-q", "-b", "topic"]);
        git(seed, &["mv", "old-name.txt", "new-name.txt"]);
        git(seed, &["commit", "-q", "-m", "remote pure rename"]);
        let remote_topic_sha = String::from_utf8(
            Command::new("git")
                .args(["rev-parse", "HEAD"])
                .current_dir(seed)
                .output()
                .expect("rev-parse")
                .stdout,
        )
        .expect("utf8")
        .trim()
        .to_owned();
        git(seed, &["push", "-q", "origin", "topic"]);

        // Create a colliding LOCAL branch literally named `origin/topic` on `main` + different file.
        git(seed, &["checkout", "-q", "main"]);
        git(seed, &["checkout", "-q", "-b", "origin/topic"]);
        fs::write(seed.join("local-only.txt"), "local colliding branch\n").expect("local file");
        git(seed, &["add", "local-only.txt"]);
        git(seed, &["commit", "-q", "-m", "local origin/topic commit"]);
        let local_colliding_sha = String::from_utf8(
            Command::new("git")
                .args(["rev-parse", "HEAD"])
                .current_dir(seed)
                .output()
                .expect("rev-parse")
                .stdout,
        )
        .expect("utf8")
        .trim()
        .to_owned();
        assert_ne!(remote_topic_sha, local_colliding_sha);

        let refs = GitManagerRpcServices
            .handle_read_unary(
                request("gitManager.getRefs", json!({ "cwd": seed })),
                CancellationToken::new(),
            )
            .await
            .expect("getRefs");
        let local_entry = refs["localBranches"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["name"] == "origin/topic")
            .expect("local colliding branch");
        assert_eq!(local_entry["fullName"], "refs/heads/origin/topic");
        let remote_entry = refs["remoteBranches"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["name"] == "origin/topic")
            .expect("remote branch");
        assert_eq!(remote_entry["fullName"], "refs/remotes/origin/topic");

        // Compare explicitly against the qualified remote ref.
        let compare_remote = GitManagerRpcServices
            .handle_read_unary(
                request(
                    "gitManager.compareBranch",
                    json!({
                        "cwd": seed,
                        "baseBranch": "refs/heads/main",
                        "targetBranch": "refs/remotes/origin/topic"
                    }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("compare qualified remote ref");
        assert_eq!(compare_remote["status"], "ok");
        assert_eq!(compare_remote["headTipSha"], remote_topic_sha);
        assert_eq!(
            compare_remote["aheadCommits"][0]["subject"],
            "remote pure rename"
        );
        let renamed_file = compare_remote["files"]
            .as_array()
            .unwrap()
            .iter()
            .find(|file| file["path"] == "new-name.txt")
            .expect("renamed file in compare");
        assert_eq!(renamed_file["status"], "renamed");
        assert_eq!(renamed_file["oldPath"], "old-name.txt");

        // Verify range diff with oldPath renders a rename rather than a full addition.
        let rename_diff = GitManagerRpcServices
            .handle_read_unary(
                request(
                    "gitManager.getDiff",
                    json!({
                        "cwd": seed,
                        "source": {
                            "_tag": "range",
                            "baseRef": compare_remote["baseTipSha"],
                            "headRef": compare_remote["headTipSha"],
                            "path": "new-name.txt",
                            "oldPath": "old-name.txt"
                        }
                    }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("rename range diff");
        assert_eq!(rename_diff["_tag"], "patch");
        let rename_patch = rename_diff["patch"].as_str().expect("patch text");
        assert!(
            rename_patch.contains("rename from old-name.txt"),
            "{rename_patch}"
        );
        assert!(
            rename_patch.contains("rename to new-name.txt"),
            "{rename_patch}"
        );
        assert!(!rename_patch.contains("--- /dev/null"), "{rename_patch}");

        // Advancing local `origin/topic` must not disturb reading the pinned old SHA diff.
        fs::write(seed.join("extra.txt"), "advanced\n").expect("extra");
        git(seed, &["add", "extra.txt"]);
        git(seed, &["commit", "-q", "-m", "advance branch"]);
        let stale_safe_diff = GitManagerRpcServices
            .handle_read_unary(
                request(
                    "gitManager.getDiff",
                    json!({
                        "cwd": seed,
                        "source": {
                            "_tag": "range",
                            "baseRef": compare_remote["baseTipSha"],
                            "headRef": compare_remote["headTipSha"],
                            "path": "new-name.txt",
                            "oldPath": "old-name.txt"
                        }
                    }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("immutable SHA range diff still matches snapshot");
        assert_eq!(stale_safe_diff["patch"], rename_patch);

        // Unsafe ref injection must still be rejected cleanly.
        let invalid = GitManagerRpcServices
            .handle_read_unary(
                request(
                    "gitManager.compareBranch",
                    json!({
                        "cwd": seed,
                        "baseBranch": "main",
                        "targetBranch": "main~1"
                    }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect_err("rev syntax must fail compareBranch");
        assert_eq!(invalid["code"], "invalid-request");
        assert_eq!(
            invalid["message"],
            "The requested branch reference is invalid."
        );
    }

    #[tokio::test]
    async fn pinned_comparison_sha_cannot_be_shadowed_by_a_same_named_branch() {
        let repo = TempDir::new().expect("repo");
        let root = repo.path();
        git(root, &["init", "-q", "-b", "main"]);
        git(root, &["config", "user.name", "Git Manager Test"]);
        git(root, &["config", "user.email", "git-manager@example.test"]);
        fs::write(root.join("pinned.txt"), "base\n").expect("write pinned base");
        git(root, &["add", "pinned.txt"]);
        git(root, &["commit", "-q", "-m", "base"]);
        let base_sha = String::from_utf8(
            Command::new("git")
                .args(["rev-parse", "HEAD"])
                .current_dir(root)
                .output()
                .expect("rev-parse base")
                .stdout,
        )
        .expect("utf8")
        .trim()
        .to_owned();

        git(root, &["checkout", "-q", "-b", "topic"]);
        fs::write(root.join("pinned.txt"), "pinned target\n").expect("write pinned target");
        git(root, &["add", "pinned.txt"]);
        git(root, &["commit", "-q", "-m", "pinned target commit"]);
        let head_sha = String::from_utf8(
            Command::new("git")
                .args(["rev-parse", "HEAD"])
                .current_dir(root)
                .output()
                .expect("rev-parse head")
                .stdout,
        )
        .expect("utf8")
        .trim()
        .to_owned();

        // Create a local branch literally named after `head_sha` pointing to a different commit.
        git(root, &["checkout", "-q", "main"]);
        git(root, &["checkout", "-q", "-b", &head_sha]);
        fs::write(root.join("shadow.txt"), "wrong shadow branch\n").expect("write shadow");
        git(root, &["add", "shadow.txt"]);
        git(root, &["commit", "-q", "-m", "shadow branch commit"]);

        let diff = GitManagerRpcServices
            .handle_read_unary(
                request(
                    "gitManager.getDiff",
                    json!({
                        "cwd": root,
                        "source": {
                            "_tag": "range",
                            "baseRef": base_sha,
                            "headRef": head_sha,
                            "path": "pinned.txt"
                        }
                    }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("pinned SHA range diff");
        assert_eq!(diff["_tag"], "patch");
        let patch = diff["patch"].as_str().expect("patch");
        assert!(patch.contains("+pinned target"), "{patch}");
        assert!(!patch.contains("shadow"), "{patch}");

        let compared = GitManagerRpcServices
            .handle_read_unary(
                request(
                    "gitManager.compareBranch",
                    json!({
                        "cwd": root,
                        "baseBranch": base_sha,
                        "targetBranch": head_sha
                    }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("pinned SHA compareBranch");
        assert_eq!(compared["headTipSha"], head_sha);
        assert_eq!(
            compared["aheadCommits"][0]["subject"],
            "pinned target commit"
        );
    }

    #[tokio::test]
    async fn range_diff_treats_rename_brackets_as_literal_pathspecs() {
        let repo = TempDir::new().expect("repo");
        let root = repo.path();
        git(root, &["init", "-q", "-b", "main"]);
        git(root, &["config", "user.name", "Git Manager Test"]);
        git(root, &["config", "user.email", "git-manager@example.test"]);
        fs::write(
            root.join("a[1].txt"),
            "bracket line 1\nline 2\nline 3\nline 4\n",
        )
        .expect("write bracket file");
        fs::write(root.join("a1.txt"), "sibling before\n").expect("write sibling file");
        git(root, &["add", "a[1].txt", "a1.txt"]);
        git(root, &["commit", "-q", "-m", "base"]);

        git(root, &["checkout", "-q", "-b", "topic"]);
        git(root, &["mv", "a[1].txt", "z.txt"]);
        fs::write(root.join("a1.txt"), "sibling modified\n").expect("modify sibling file");
        git(root, &["add", "a1.txt"]);
        git(root, &["commit", "-q", "-m", "rename bracket and edit a1"]);

        let compared = GitManagerRpcServices
            .handle_read_unary(
                request(
                    "gitManager.compareBranch",
                    json!({
                        "cwd": root,
                        "baseBranch": "refs/heads/main",
                        "targetBranch": "refs/heads/topic"
                    }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("compareBranch");
        let renamed = compared["files"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["path"] == "z.txt")
            .expect("renamed z.txt");
        assert_eq!(renamed["status"], "renamed");
        assert_eq!(renamed["oldPath"], "a[1].txt");

        let range_diff = GitManagerRpcServices
            .handle_read_unary(
                request(
                    "gitManager.getDiff",
                    json!({
                        "cwd": root,
                        "source": {
                            "_tag": "range",
                            "baseRef": compared["baseTipSha"],
                            "headRef": compared["headTipSha"],
                            "path": "z.txt",
                            "oldPath": "a[1].txt"
                        }
                    }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("literal pathspec rename range diff");
        assert_eq!(range_diff["_tag"], "patch");
        let patch = range_diff["patch"].as_str().expect("patch");
        assert!(patch.contains("rename from a[1].txt"), "{patch}");
        assert!(patch.contains("rename to z.txt"), "{patch}");
        assert!(!patch.contains("a1.txt"), "{patch}");
        assert!(!patch.contains("sibling modified"), "{patch}");
    }

    #[test]
    fn render_diff_degrades_large_text_to_unrenderable_when_json_exceeds_transport_cap() {
        let source = GitManagerDiffSource::WorkingTree {
            path: "giant.txt".to_owned(),
            staged: false,
        };
        let raw_over_cap = ProcessOutput {
            exit_code: 0,
            stdout: "x".repeat(MAX_DIFF_RPC_PAYLOAD_BYTES + 1),
            stderr: String::new(),
            stdout_truncated: false,
            stderr_truncated: false,
        };
        let degraded_raw = render_diff_with_parser(source.clone(), raw_over_cap, true, |_| {
            panic!("parser must not run for oversized large-text diff");
        });
        assert_eq!(degraded_raw["_tag"], "unrenderable");
        assert!(degraded_raw.get("patch").is_none());

        // 12 MB of control characters expands to 72 MB when JSON-escaped (`\u0001`).
        let escaped_over_cap = ProcessOutput {
            exit_code: 0,
            stdout: "\u{0001}".repeat(12_000_000),
            stderr: String::new(),
            stdout_truncated: false,
            stderr_truncated: false,
        };
        let degraded_escaped = render_diff_with_parser(source, escaped_over_cap, true, |_| {
            panic!("parser must not run for JSON-expanded large-text diff");
        });
        assert_eq!(degraded_escaped["_tag"], "unrenderable");
        assert!(degraded_escaped.get("patch").is_none());
    }

    #[tokio::test]
    async fn compare_branch_accepts_plus_prefixed_branch_names_while_rejecting_unsafe_syntax() {
        let repo = TempDir::new().expect("repo");
        let root = repo.path();
        git(root, &["init", "-q", "-b", "main"]);
        git(root, &["config", "user.name", "Git Manager Test"]);
        git(root, &["config", "user.email", "git-manager@example.test"]);
        fs::write(root.join("base.txt"), "base\n").expect("write base");
        git(root, &["add", "base.txt"]);
        git(root, &["commit", "-q", "-m", "base"]);

        git(root, &["checkout", "-q", "-b", "+topic"]);
        fs::write(root.join("plus.txt"), "plus branch\n").expect("write plus");
        git(root, &["add", "plus.txt"]);
        git(root, &["commit", "-q", "-m", "plus branch commit"]);

        for target in ["+topic", "refs/heads/+topic"] {
            let compared = GitManagerRpcServices
                .handle_read_unary(
                    request(
                        "gitManager.compareBranch",
                        json!({
                            "cwd": root,
                            "baseBranch": "main",
                            "targetBranch": target
                        }),
                    ),
                    CancellationToken::new(),
                )
                .await
                .unwrap_or_else(|error| panic!("compareBranch should accept {target}: {error:?}"));
            assert_eq!(compared["status"], "ok");
            assert_eq!(compared["aheadCount"], 1);
            assert_eq!(compared["aheadCommits"][0]["subject"], "plus branch commit");
        }

        for rejected in ["-flag", "main..topic", "HEAD~1", "topic@{0}"] {
            let error = GitManagerRpcServices
                .handle_read_unary(
                    request(
                        "gitManager.compareBranch",
                        json!({
                            "cwd": root,
                            "baseBranch": "main",
                            "targetBranch": rejected
                        }),
                    ),
                    CancellationToken::new(),
                )
                .await
                .expect_err("unsafe compare ref must remain rejected");
            assert_eq!(error["code"], "invalid-request", "for {rejected}");
        }
    }

    #[tokio::test]
    async fn range_diff_returns_range_ref_not_found_for_missing_object_id_even_with_same_named_branch()
     {
        let repo = TempDir::new().expect("repo");
        let root = repo.path();
        git(root, &["init", "-q", "-b", "main"]);
        git(root, &["config", "user.name", "Git Manager Test"]);
        git(root, &["config", "user.email", "git-manager@example.test"]);
        fs::write(root.join("base.txt"), "base\n").expect("write base");
        git(root, &["add", "base.txt"]);
        git(root, &["commit", "-q", "-m", "base"]);

        let missing_sha = "deadbeef".repeat(5);
        git(root, &["checkout", "-q", "-b", &missing_sha]);
        fs::write(root.join("base.txt"), "shadow branch\n").expect("write shadow");
        git(root, &["add", "base.txt"]);
        git(root, &["commit", "-q", "-m", "shadow branch commit"]);
        git(root, &["checkout", "-q", "main"]);

        let range_error = GitManagerRpcServices
            .handle_read_unary(
                request(
                    "gitManager.getDiff",
                    json!({
                        "cwd": root,
                        "source": {
                            "_tag": "range",
                            "baseRef": "main",
                            "headRef": missing_sha,
                            "path": "base.txt"
                        }
                    }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect_err("missing 40-char SHA must not fall back to branch lookup");
        assert_eq!(range_error["code"], "range-ref-not-found");

        let compare_error = GitManagerRpcServices
            .handle_read_unary(
                request(
                    "gitManager.compareBranch",
                    json!({
                        "cwd": root,
                        "baseBranch": "main",
                        "targetBranch": missing_sha
                    }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect_err("missing 40-char SHA must not fall back in compareBranch either");
        assert_eq!(compare_error["code"], "branch-not-found");
    }

    #[tokio::test]
    async fn resolve_git_manager_project_id_prefers_roots_and_threads_then_unadopted_worktrees_with_hint()
     {
        let root = TempDir::new().expect("tempdir");
        let main_repo = root.path().join("repo-main");
        let project_b_wt = root.path().join("repo-project-b");
        let unadopted_wt = root.path().join("repo-unadopted");
        let adopted_wt = root.path().join("repo-adopted");
        let unrelated_dir = root.path().join("unrelated");
        fs::create_dir(&main_repo).expect("main repo");
        fs::create_dir(&unrelated_dir).expect("unrelated dir");
        git(&main_repo, &["init", "-q", "-b", "main"]);
        git(&main_repo, &["config", "user.name", "Test"]);
        git(&main_repo, &["config", "user.email", "test@example.test"]);
        fs::write(main_repo.join("README.md"), "base\n").expect("readme");
        git(&main_repo, &["add", "README.md"]);
        git(&main_repo, &["commit", "-q", "-m", "initial"]);

        for (branch, path) in [
            ("topic/project-b", &project_b_wt),
            ("topic/unadopted", &unadopted_wt),
            ("topic/adopted", &adopted_wt),
        ] {
            git(
                &main_repo,
                &[
                    "worktree",
                    "add",
                    "-b",
                    branch,
                    path.to_str().expect("wt path"),
                ],
            );
        }
        let nested_subdir = unadopted_wt.join("src");
        fs::create_dir(&nested_subdir).expect("nested subdir");

        let database = Database::open_in_memory().await.expect("database");
        database
            .call(|connection| {
                run_migrations(connection, None)?;
                Ok(())
            })
            .await
            .expect("migrations");
        let repositories = Repositories::new(database);
        for (project_id, workspace_root) in
            [("project-a", &main_repo), ("project-b", &project_b_wt)]
        {
            repositories
                .upsert_project(ProjectionProject {
                    project_id: project_id.to_owned(),
                    title: project_id.to_owned(),
                    workspace_root: workspace_root.to_string_lossy().into_owned(),
                    default_model_selection: None,
                    scripts: json!([]),
                    worktree_discovery: json!({}),
                    worktree_repository_key: None,
                    created_at: "2026-08-23T00:00:00Z".to_owned(),
                    updated_at: "2026-08-23T00:00:00Z".to_owned(),
                    deleted_at: None,
                    repository_identity: None,
                    code_review_prompt: String::new(),
                })
                .await
                .expect("project");
        }
        repositories
            .upsert_thread(crate::persistence::ProjectionThread {
                thread_id: "thread-adopted".to_owned(),
                project_id: "project-a".to_owned(),
                title: "Adopted".to_owned(),
                kind: "workspace".to_owned(),
                model_selection: json!({}),
                runtime_mode: "full-access".to_owned(),
                interaction_mode: "default".to_owned(),
                branch: Some("topic/adopted".to_owned()),
                worktree_path: Some(adopted_wt.to_string_lossy().into_owned()),
                latest_turn_id: None,
                created_at: "2026-08-23T00:00:00Z".to_owned(),
                updated_at: "2026-08-23T00:00:00Z".to_owned(),
                archived_at: None,
                latest_user_message_at: None,
                pending_approval_count: 0,
                pending_user_input_count: 0,
                last_activity_at: None,
                requester: None,
                side_chat: false,
                has_actionable_proposed_plan: 0,
                unresolved_delivery_state: None,
                unresolved_delivery_detail: None,
                deleted_at: None,
                host_thread_id: None,
                compaction: None,
                code_review: false,
            })
            .await
            .expect("adopted thread");

        let driver = GitRepository::default();

        // Exact project root and adopted thread match first regardless of hint.
        assert_eq!(
            resolve_git_manager_project_id(&driver, &repositories, &main_repo, Some("project-b"))
                .await
                .as_deref(),
            Ok("project-a")
        );
        assert_eq!(
            resolve_git_manager_project_id(
                &driver,
                &repositories,
                &project_b_wt,
                Some("project-a")
            )
            .await
            .as_deref(),
            Ok("project-b")
        );
        assert_eq!(
            resolve_git_manager_project_id(&driver, &repositories, &adopted_wt, Some("project-b"))
                .await
                .as_deref(),
            Ok("project-a")
        );

        // Two projects share the repo: unadopted worktree without hint is ambiguous; hint resolves it.
        assert_eq!(
            resolve_git_manager_project_id(&driver, &repositories, &unadopted_wt, None).await,
            Err("project-ambiguous")
        );
        assert_eq!(
            resolve_git_manager_project_id(
                &driver,
                &repositories,
                &unadopted_wt,
                Some("project-b")
            )
            .await
            .as_deref(),
            Ok("project-b")
        );
        assert_eq!(
            resolve_git_manager_project_id(
                &driver,
                &repositories,
                &unadopted_wt,
                Some("project-c")
            )
            .await,
            Err("project-mismatch")
        );

        // Soft-delete `project-b` so only `project-a` remains -> unadopted resolves with or without hint.
        repositories
            .upsert_project(ProjectionProject {
                project_id: "project-b".to_owned(),
                title: "project-b".to_owned(),
                workspace_root: project_b_wt.to_string_lossy().into_owned(),
                default_model_selection: None,
                scripts: json!([]),
                worktree_discovery: json!({}),
                worktree_repository_key: None,
                created_at: "2026-08-23T00:00:00Z".to_owned(),
                updated_at: "2026-08-23T00:00:01Z".to_owned(),
                deleted_at: Some("2026-08-23T00:00:01Z".to_owned()),
                repository_identity: None,
                code_review_prompt: String::new(),
            })
            .await
            .expect("delete project-b");
        assert_eq!(
            resolve_git_manager_project_id(&driver, &repositories, &unadopted_wt, None)
                .await
                .as_deref(),
            Ok("project-a")
        );

        // Nested subdir and unrelated dir must still be rejected cleanly.
        assert_eq!(
            resolve_git_manager_project_id(
                &driver,
                &repositories,
                &nested_subdir,
                Some("project-a")
            )
            .await,
            Err("project-not-found")
        );
        assert_eq!(
            resolve_git_manager_project_id(
                &driver,
                &repositories,
                &unrelated_dir,
                Some("project-a")
            )
            .await,
            Err("project-not-found")
        );

        // Existing `resolve_project_id` used by `pull_requests::checkout` must remain strict.
        assert_eq!(
            resolve_project_id(&repositories, &unadopted_wt).await,
            Err("project-not-found")
        );
    }

    #[tokio::test]
    async fn worktree_lock_and_unlock_work_on_unadopted_worktree_via_operation_stream() {
        let root = TempDir::new().expect("tempdir");
        let main_repo = root.path().join("repo");
        let unadopted_wt = root.path().join("unadopted-wt");
        fs::create_dir(&main_repo).expect("main repo");
        git(&main_repo, &["init", "-q", "-b", "main"]);
        git(&main_repo, &["config", "user.name", "Test"]);
        git(&main_repo, &["config", "user.email", "test@example.test"]);
        fs::write(main_repo.join("README.md"), "base\n").expect("readme");
        git(&main_repo, &["add", "README.md"]);
        git(&main_repo, &["commit", "-q", "-m", "initial"]);
        git(
            &main_repo,
            &[
                "worktree",
                "add",
                "-b",
                "topic/unadopted",
                unadopted_wt.to_str().expect("wt"),
            ],
        );

        let database = Database::open_in_memory().await.expect("database");
        database
            .call(|connection| {
                run_migrations(connection, None)?;
                Ok(())
            })
            .await
            .expect("migrations");
        let repositories = Repositories::new(database);
        repositories
            .upsert_project(ProjectionProject {
                project_id: "project-1".to_owned(),
                title: "Repo".to_owned(),
                workspace_root: main_repo.to_string_lossy().into_owned(),
                default_model_selection: None,
                scripts: json!([]),
                worktree_discovery: json!({}),
                worktree_repository_key: None,
                created_at: "2026-08-23T00:00:00Z".to_owned(),
                updated_at: "2026-08-23T00:00:00Z".to_owned(),
                deleted_at: None,
                repository_identity: None,
                code_review_prompt: String::new(),
            })
            .await
            .expect("project");

        let repository = Arc::new(GitRepository::default());
        let broadcaster = StatusBroadcaster::new(repository.clone(), Duration::from_secs(3_600), 8);
        let availability = WorkspaceAvailabilityRegistry::new();
        let catalog = WorktreeCatalogService::new_with_availability_registry(
            Arc::new(repositories.clone()),
            repository.clone(),
            availability.clone(),
        );
        let services = GitManagerRpcServices::with_dependencies(
            repository.clone(),
            broadcaster,
            catalog,
            repositories,
            availability,
            Arc::new(NativeFileTrash::default()),
        );

        for (tag, payload) in [
            (
                "worktree-lock",
                json!({
                    "_tag": "worktree-lock",
                    "cwd": unadopted_wt,
                    "projectId": "project-1",
                    "path": unadopted_wt,
                    "reason": "keep checked out",
                }),
            ),
            (
                "worktree-unlock",
                json!({
                    "_tag": "worktree-unlock",
                    "cwd": unadopted_wt,
                    "projectId": "project-1",
                    "path": unadopted_wt,
                }),
            ),
        ] {
            let mut stream = services.operation_stream(
                request("gitManager.runOperation", payload),
                CancellationToken::new(),
            );
            let mut finished = false;
            while let Some(chunk) = tokio::time::timeout(Duration::from_secs(15), stream.recv())
                .await
                .expect("stream chunk")
            {
                for event in chunk.expect("stream ok") {
                    assert_ne!(event["_tag"], "failed", "{tag} failed: {event}");
                    finished |= event["_tag"] == "finished";
                }
            }
            assert!(finished, "{tag} finished");
        }
    }

    #[tokio::test]
    async fn get_reflog_rpc_is_registered_bounded_and_scoped() {
        assert!(GIT_MANAGER_UNARY_METHODS.contains(&"gitManager.getReflog"));
        assert_eq!(
            crate::auth::required_scope("gitManager.getReflog"),
            Some(crate::auth::SCOPE_ORCHESTRATION_READ)
        );
        assert!(!crate::diagnostics::profiler::latency::is_long_running(
            "gitManager.getReflog"
        ));

        let root = TempDir::new().expect("tempdir");
        let repo = root.path().join("repo");
        fs::create_dir(&repo).expect("repo dir");
        git(&repo, &["init", "-q", "-b", "main"]);
        git(&repo, &["config", "user.name", "Test User"]);
        git(&repo, &["config", "user.email", "user@example.test"]);

        let services = GitManagerRpcServices;
        let unborn = services
            .handle_read_unary(
                request("gitManager.getReflog", json!({ "cwd": repo })),
                CancellationToken::new(),
            )
            .await
            .expect("unborn reflog rpc");
        assert_eq!(unborn, json!({ "headSha": null, "entries": [] }));

        fs::write(repo.join("README.md"), "one\n").expect("one");
        git(&repo, &["add", "README.md"]);
        git(&repo, &["commit", "-q", "-m", "first commit"]);
        let head = String::from_utf8_lossy(
            &Command::new("git")
                .args(["rev-parse", "HEAD"])
                .current_dir(&repo)
                .output()
                .expect("head")
                .stdout,
        )
        .trim()
        .to_owned();

        let populated = services
            .handle_read_unary(
                request("gitManager.getReflog", json!({ "cwd": repo, "limit": 50 })),
                CancellationToken::new(),
            )
            .await
            .expect("populated reflog rpc");
        assert_eq!(populated["headSha"], head);
        let entries = populated["entries"].as_array().expect("entries array");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["selector"], "HEAD@{0}");
        assert_eq!(entries[0]["kind"], "commit");
        assert_eq!(entries[0]["rewindsPushed"], Value::Null);
    }

    #[tokio::test]
    async fn signal_stream_fences_and_tears_down_before_unadopted_removal_executes() {
        let root = TempDir::new().expect("tempdir");
        let main_repo = root.path().join("repo");
        let unadopted_wt = root.path().join("unadopted-signal-wt");
        fs::create_dir(&main_repo).expect("main repo");
        git(&main_repo, &["init", "-q", "-b", "main"]);
        git(&main_repo, &["config", "user.name", "Test User"]);
        git(&main_repo, &["config", "user.email", "user@example.test"]);
        fs::write(main_repo.join("README.md"), "base\n").expect("readme");
        git(&main_repo, &["add", "README.md"]);
        git(&main_repo, &["commit", "-q", "-m", "initial"]);
        git(
            &main_repo,
            &[
                "worktree",
                "add",
                "-b",
                "topic/signal-teardown",
                unadopted_wt.to_str().expect("wt"),
            ],
        );

        let database = Database::open_in_memory().await.expect("database");
        database
            .call(|connection| {
                run_migrations(connection, None)?;
                Ok(())
            })
            .await
            .expect("migrations");
        let repositories = Repositories::new(database);
        let repository = Arc::new(GitRepository::default());
        let broadcaster = StatusBroadcaster::new(repository.clone(), Duration::from_secs(3_600), 8);
        let availability = WorkspaceAvailabilityRegistry::new();
        let catalog = WorktreeCatalogService::new_with_availability_registry(
            Arc::new(repositories.clone()),
            repository.clone(),
            availability.clone(),
        );
        let services = GitManagerRpcServices::with_dependencies(
            repository,
            broadcaster.clone(),
            catalog,
            repositories,
            availability.clone(),
            Arc::new(NativeFileTrash::default()),
        );

        let mut stream = services.git_manager_signal_stream(
            request("subscribeGitManagerSignal", json!({ "cwd": unadopted_wt })),
            CancellationToken::new(),
        );
        let initial = tokio::time::timeout(Duration::from_secs(15), stream.recv())
            .await
            .expect("initial signal timeout")
            .expect("initial signal chunk")
            .expect("initial signal ok");
        assert_eq!(initial.len(), 1);
        assert_eq!(broadcaster.active_poller_count(), 1);

        // Engaging the path removal fence must cancel the signal stream, retire its
        // broadcaster poller/watcher, and release the admission drain cleanly.
        let guard = availability
            .mark_removing_path(&unadopted_wt)
            .await
            .expect("install path removal guard");
        tokio::time::timeout(
            Duration::from_secs(15),
            availability.wait_for_path_removal_admissions(&guard),
        )
        .await
        .expect("signal admission drains before removal");
        assert_eq!(
            broadcaster.active_poller_count(),
            0,
            "broadcaster poller/watcher must be torn down before path removal proceeds"
        );
        tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(chunk) = stream.recv().await {
                chunk.expect("buffered signal chunk before fence must be ok");
            }
        })
        .await
        .expect("fenced signal stream must terminate");

        // A new signal subscription while the removal fence is held must be rejected immediately
        // with a wire-valid `GitManagerOperationError`.
        let mut rejected_stream = services.git_manager_signal_stream(
            request("subscribeGitManagerSignal", json!({ "cwd": unadopted_wt })),
            CancellationToken::new(),
        );
        let rejection = tokio::time::timeout(Duration::from_secs(5), rejected_stream.recv())
            .await
            .expect("rejection timeout")
            .expect("rejection chunk")
            .expect_err("fenced path must reject new signal subscriptions");
        assert_eq!(rejection["_tag"], "GitManagerOperationError", "{rejection}");
        assert_eq!(rejection["operation"], "subscribeGitManagerSignal");
        assert_eq!(rejection["code"], "workspace-unavailable");
        assert!(
            rejection["message"]
                .as_str()
                .is_some_and(|message| !message.trim().is_empty()),
            "{rejection}"
        );
        assert_eq!(rejection["blocked"], Value::Null);

        guard.release();
        broadcaster.shutdown().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn signal_stream_uses_single_resolved_path_across_admission_and_subscription() {
        let root = TempDir::new().expect("tempdir");
        let main_repo = root.path().join("repo");
        let wt_a = root.path().join("wt-a");
        let wt_b = root.path().join("wt-b");
        let alias = root.path().join("alias");
        fs::create_dir(&main_repo).expect("main repo");
        git(&main_repo, &["init", "-q", "-b", "main"]);
        git(&main_repo, &["config", "user.name", "Test User"]);
        git(&main_repo, &["config", "user.email", "user@example.test"]);
        fs::write(main_repo.join("README.md"), "base\n").expect("readme");
        git(&main_repo, &["add", "README.md"]);
        git(&main_repo, &["commit", "-q", "-m", "initial"]);
        git(
            &main_repo,
            &[
                "worktree",
                "add",
                "-b",
                "topic/a",
                wt_a.to_str().expect("a"),
            ],
        );
        git(
            &main_repo,
            &[
                "worktree",
                "add",
                "-b",
                "topic/b",
                wt_b.to_str().expect("b"),
            ],
        );
        std::os::unix::fs::symlink(&wt_a, &alias).expect("symlink alias -> wt_a");
        let wt_a_canon = tokio::fs::canonicalize(&wt_a).await.expect("wt_a canon");
        let wt_b_canon = tokio::fs::canonicalize(&wt_b).await.expect("wt_b canon");

        let database = Database::open_in_memory().await.expect("database");
        database
            .call(|connection| {
                run_migrations(connection, None)?;
                Ok(())
            })
            .await
            .expect("migrations");
        let repositories = Repositories::new(database);
        let repository = Arc::new(GitRepository::default());
        let broadcaster = StatusBroadcaster::new(repository.clone(), Duration::from_secs(3_600), 8);
        let availability = WorkspaceAvailabilityRegistry::new();
        let catalog = WorktreeCatalogService::new_with_availability_registry(
            Arc::new(repositories.clone()),
            repository.clone(),
            availability.clone(),
        );
        let entered = Arc::new(Semaphore::new(0));
        let release = Arc::new(Semaphore::new(0));
        let mut services = GitManagerRpcServices::with_dependencies(
            repository,
            broadcaster.clone(),
            catalog,
            repositories,
            availability.clone(),
            Arc::new(NativeFileTrash::default()),
        );
        services.signal_after_admission_gate = Some((entered.clone(), release.clone()));

        let mut stream = services.git_manager_signal_stream(
            request("subscribeGitManagerSignal", json!({ "cwd": alias })),
            CancellationToken::new(),
        );

        let _ = tokio::time::timeout(Duration::from_secs(5), entered.acquire())
            .await
            .expect("admission gate timeout")
            .expect("admission gate semaphore");

        // Retarget the symlink alias AFTER admission succeeded and BEFORE broadcaster setup.
        fs::remove_file(&alias).expect("remove old alias");
        std::os::unix::fs::symlink(&wt_b, &alias).expect("retarget alias -> wt_b");
        release.add_permits(1);

        let initial = tokio::time::timeout(Duration::from_secs(15), stream.recv())
            .await
            .expect("initial signal timeout")
            .expect("initial signal chunk")
            .expect("initial signal ok");
        assert_eq!(initial.len(), 1);
        assert!(
            broadcaster.has_active_repository_for_test(&wt_a_canon),
            "broadcaster must subscribe to the exact resolved path covered by admission (wt_a)"
        );
        assert!(
            !broadcaster.has_active_repository_for_test(&wt_b_canon),
            "broadcaster must NOT re-resolve the retargeted symlink to wt_b"
        );

        let guard = availability
            .mark_removing_path(&wt_a)
            .await
            .expect("fence wt_a");
        tokio::time::timeout(
            Duration::from_secs(15),
            availability.wait_for_path_removal_admissions(&guard),
        )
        .await
        .expect("wt_a drain completes cleanly");
        assert_eq!(broadcaster.active_poller_count(), 0);
        guard.release();
        broadcaster.shutdown().await;
    }

    #[tokio::test]
    async fn signal_stream_fences_promptly_when_outbound_channel_is_backpressured() {
        let root = TempDir::new().expect("tempdir");
        let main_repo = root.path().join("repo");
        let wt = root.path().join("unadopted-backpressure");
        fs::create_dir(&main_repo).expect("main repo");
        git(&main_repo, &["init", "-q", "-b", "main"]);
        git(&main_repo, &["config", "user.name", "Test User"]);
        git(&main_repo, &["config", "user.email", "user@example.test"]);
        fs::write(main_repo.join("README.md"), "base\n").expect("readme");
        git(&main_repo, &["add", "README.md"]);
        git(&main_repo, &["commit", "-q", "-m", "initial"]);
        git(
            &main_repo,
            &[
                "worktree",
                "add",
                "-b",
                "topic/backpressure",
                wt.to_str().expect("wt"),
            ],
        );
        let wt_canon = tokio::fs::canonicalize(&wt).await.expect("wt canon");

        let database = Database::open_in_memory().await.expect("database");
        database
            .call(|connection| {
                run_migrations(connection, None)?;
                Ok(())
            })
            .await
            .expect("migrations");
        let repositories = Repositories::new(database);
        let repository = Arc::new(GitRepository::default());
        let broadcaster = StatusBroadcaster::new(repository.clone(), Duration::from_secs(3_600), 8);
        let availability = WorkspaceAvailabilityRegistry::new();
        let catalog = WorktreeCatalogService::new_with_availability_registry(
            Arc::new(repositories.clone()),
            repository.clone(),
            availability.clone(),
        );
        let services = GitManagerRpcServices::with_dependencies(
            repository,
            broadcaster.clone(),
            catalog,
            repositories,
            availability.clone(),
            Arc::new(NativeFileTrash::default()),
        );

        // Open the stream and deliberately NEVER read from `stream` so the outbound channel fills.
        let stream = services.git_manager_signal_stream(
            request("subscribeGitManagerSignal", json!({ "cwd": wt })),
            CancellationToken::new(),
        );
        tokio::time::timeout(Duration::from_secs(10), async {
            while !broadcaster.has_active_repository_for_test(&wt_canon)
                || stream.capacity() == OPERATION_STREAM_CAPACITY
            {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("initial signal queued");

        // Fill every remaining slot of the bounded outbound channel.
        tokio::time::timeout(Duration::from_secs(10), async {
            while stream.capacity() > 0 {
                broadcaster.bump_git_manager_signal_for_test(&wt_canon);
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("outbound channel reaches full capacity");

        // Emit one more generation so the stream task blocks inside `sender.send(...)`.
        broadcaster.bump_git_manager_signal_for_test(&wt_canon);
        tokio::time::sleep(Duration::from_millis(25)).await;

        let guard = availability
            .mark_removing_path(&wt)
            .await
            .expect("install removal fence");
        tokio::time::timeout(
            Duration::from_secs(5),
            availability.wait_for_path_removal_admissions(&guard),
        )
        .await
        .expect("backpressured signal stream must abort send and drain promptly");
        assert_eq!(broadcaster.active_poller_count(), 0);
        drop(stream);
        guard.release();
        broadcaster.shutdown().await;
    }

    #[tokio::test]
    async fn status_stream_awaits_shared_watcher_retirement_before_releasing_admission_when_dropping_last()
     {
        use std::sync::atomic::{AtomicBool, Ordering};

        let root = TempDir::new().expect("tempdir");
        let main_repo = root.path().join("repo");
        let wt = root.path().join("shared-watcher-wt");
        fs::create_dir(&main_repo).expect("main repo");
        git(&main_repo, &["init", "-q", "-b", "main"]);
        git(&main_repo, &["config", "user.name", "Test User"]);
        git(&main_repo, &["config", "user.email", "user@example.test"]);
        fs::write(main_repo.join("README.md"), "base\n").expect("readme");
        git(&main_repo, &["add", "README.md"]);
        git(&main_repo, &["commit", "-q", "-m", "initial"]);
        git(
            &main_repo,
            &[
                "worktree",
                "add",
                "-b",
                "topic/shared-watcher",
                wt.to_str().expect("wt"),
            ],
        );
        let wt_canon = tokio::fs::canonicalize(&wt).await.expect("wt canon");

        let database = Database::open_in_memory().await.expect("database");
        database
            .call(|connection| {
                run_migrations(connection, None)?;
                Ok(())
            })
            .await
            .expect("migrations");
        let repositories = Repositories::new(database);
        let availability = WorkspaceAvailabilityRegistry::new();
        let vcs_services = crate::production::git_vcs::GitVcsRpcServices::default()
            .with_availability_registry(availability.clone());
        let broadcaster = vcs_services.status_broadcaster_for_test();
        let repository = Arc::new(GitRepository::default());
        let catalog = WorktreeCatalogService::new_with_availability_registry(
            Arc::new(repositories.clone()),
            repository.clone(),
            availability.clone(),
        );
        let gm_services = GitManagerRpcServices::with_dependencies(
            repository,
            broadcaster.clone(),
            catalog,
            repositories,
            availability.clone(),
            Arc::new(NativeFileTrash::default()),
        );

        let signal_cancel = CancellationToken::new();
        let mut signal_stream = gm_services.git_manager_signal_stream(
            request("subscribeGitManagerSignal", json!({ "cwd": wt })),
            signal_cancel.clone(),
        );
        let initial_signal = tokio::time::timeout(Duration::from_secs(15), signal_stream.recv())
            .await
            .expect("initial signal timeout")
            .expect("initial signal chunk")
            .expect("initial signal ok");
        assert_eq!(initial_signal.len(), 1);

        let mut status_stream = vcs_services.status_stream(
            request("subscribeVcsStatus", json!({ "cwd": wt })),
            CancellationToken::new(),
        );
        let initial_status = tokio::time::timeout(Duration::from_secs(15), status_stream.recv())
            .await
            .expect("initial status timeout")
            .expect("initial status chunk")
            .expect("initial status ok");
        assert!(!initial_status.is_empty());
        assert_eq!(broadcaster.active_poller_count(), 1);

        // Hold a shared watcher lifecycle task so retirement cannot finish until we release it.
        let watcher_release = Arc::new(Semaphore::new(0));
        let (watcher_cancel_tx, mut watcher_cancel_rx) = mpsc::unbounded_channel();
        broadcaster.hold_lifecycle_task_until_released_for_test(
            &wt_canon,
            watcher_release.clone(),
            watcher_cancel_tx,
        );

        // Drop the Git Manager signal stream FIRST so the VCS status stream is the last holder
        // of the shared broadcaster watcher.
        signal_cancel.cancel();
        tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(chunk) = signal_stream.recv().await {
                chunk.expect("buffered signal chunk before cancellation must be ok");
            }
        })
        .await
        .expect("signal close timeout");
        assert_eq!(
            broadcaster.active_poller_count(),
            1,
            "shared watcher must stay active while VCS status stream remains subscribed"
        );

        // Fence the checkout; the VCS status stream drops last and must await shared watcher
        // retirement BEFORE releasing its path admission lease.
        let guard = availability
            .mark_removing_path(&wt)
            .await
            .expect("install removal fence");
        let drain_done = Arc::new(AtomicBool::new(false));
        let drain_done_flag = drain_done.clone();
        let drain_availability = availability.clone();
        let drain_task = tokio::spawn(async move {
            drain_availability
                .wait_for_path_removal_admissions(&guard)
                .await;
            drain_done_flag.store(true, Ordering::SeqCst);
            guard
        });

        // Wait until the status stream has released its subscription and initiated watcher retirement.
        tokio::time::timeout(Duration::from_secs(5), watcher_cancel_rx.recv())
            .await
            .expect("shared watcher retirement cancel timeout")
            .expect("shared watcher cancel signal");
        assert!(broadcaster.retiring_tracker_is_nonempty_for_test(&wt_canon));

        // While the shared watcher task is still retiring, the removal drain MUST NOT finish!
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(
            !drain_done.load(Ordering::SeqCst),
            "path removal drain must wait until shared watcher retirement finishes when status stream drops last"
        );

        // Release the retiring watcher task -> drain finishes cleanly with zero retiring tasks left.
        watcher_release.add_permits(1);
        let guard = tokio::time::timeout(Duration::from_secs(5), drain_task)
            .await
            .expect("drain finishes after watcher retirement")
            .expect("drain join");
        assert!(
            !broadcaster.retiring_tracker_is_nonempty_for_test(&wt_canon),
            "shared watcher must be fully retired before removal drain completes"
        );
        assert_eq!(broadcaster.active_poller_count(), 0);
        drop(status_stream);
        guard.release();
        broadcaster.shutdown().await;
    }

    async fn insert_overview_test_project(
        repositories: &Repositories,
        project_id: &str,
        workspace_root: &std::path::Path,
        deleted_at: Option<&str>,
    ) {
        repositories
            .upsert_project(ProjectionProject {
                project_id: project_id.to_owned(),
                title: project_id.to_owned(),
                workspace_root: workspace_root.to_string_lossy().into_owned(),
                default_model_selection: None,
                scripts: json!([]),
                worktree_discovery: json!({}),
                worktree_repository_key: None,
                created_at: "2026-08-23T00:00:00Z".to_owned(),
                updated_at: "2026-08-23T00:00:00Z".to_owned(),
                deleted_at: deleted_at.map(str::to_owned),
                repository_identity: None,
                code_review_prompt: String::new(),
            })
            .await
            .expect("upsert overview test project");
    }

    async fn overview_test_services() -> (
        Repositories,
        WorkspaceAvailabilityRegistry,
        ConfiguredGitManagerRpcServices,
    ) {
        let database = Database::open_in_memory().await.expect("database");
        database
            .call(|connection| {
                run_migrations(connection, None)?;
                Ok(())
            })
            .await
            .expect("migrations");
        let repositories = Repositories::new(database);
        let repository = Arc::new(GitRepository::default());
        let broadcaster = StatusBroadcaster::new(repository.clone(), Duration::from_secs(3_600), 8);
        let availability = WorkspaceAvailabilityRegistry::new();
        let catalog = WorktreeCatalogService::new_with_availability_registry(
            Arc::new(repositories.clone()),
            repository.clone(),
            availability.clone(),
        );
        let services = GitManagerRpcServices::with_dependencies(
            repository,
            broadcaster,
            catalog,
            repositories.clone(),
            availability.clone(),
            Arc::new(NativeFileTrash::default()),
        );
        (repositories, availability, services)
    }

    #[tokio::test]
    async fn get_project_overview_rejects_unregistered_project_before_admission() {
        let root = TempDir::new().expect("tempdir");
        let unregistered_repo = root.path().join("unregistered-repo");
        fs::create_dir(&unregistered_repo).expect("unregistered repo dir");
        git(&unregistered_repo, &["init", "-q", "-b", "main"]);
        git(&unregistered_repo, &["config", "user.name", "Test User"]);
        git(
            &unregistered_repo,
            &["config", "user.email", "user@example.test"],
        );

        let deleted_repo = root.path().join("deleted-repo");
        fs::create_dir(&deleted_repo).expect("deleted repo dir");
        git(&deleted_repo, &["init", "-q", "-b", "main"]);

        let missing_repo = root.path().join("does-not-exist");

        let (repositories, availability, services) = overview_test_services().await;
        insert_overview_test_project(
            &repositories,
            "deleted-project",
            &deleted_repo,
            Some("2026-08-24T00:00:00Z"),
        )
        .await;
        insert_overview_test_project(&repositories, "missing-project", &missing_repo, None).await;

        // Even if the path is actively fenced in availability, an unregistered projectId
        // must fail ownership resolution with `project-not-found` BEFORE path admission.
        let fence = availability
            .mark_removing_path(&unregistered_repo)
            .await
            .expect("install fence");

        for bogus_id in [
            "unknown-project".to_owned(),
            unregistered_repo.to_string_lossy().into_owned(),
            "deleted-project".to_owned(),
        ] {
            let error = services
                .handle_read_unary(
                    request(
                        "gitManager.getProjectOverview",
                        json!({ "projectId": bogus_id }),
                    ),
                    CancellationToken::new(),
                )
                .await
                .expect_err("unregistered or deleted project must be rejected");
            assert_eq!(error["_tag"], "GitManagerOperationError");
            assert_eq!(error["operation"], "gitManager.getProjectOverview");
            assert_eq!(error["code"], "project-not-found");
        }
        fence.release();

        // A registered project whose directory is missing returns `isRepo: false` and
        // `health: "needs-fixing"` rather than an ownership error.
        let missing = services
            .handle_read_unary(
                request(
                    "gitManager.getProjectOverview",
                    json!({ "projectId": "missing-project" }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("missing registered repo returns overview");
        assert_eq!(missing["isRepo"], false);
        assert_eq!(missing["health"], "needs-fixing");
        assert!(
            missing["errorMessage"]
                .as_str()
                .is_some_and(|message| !message.is_empty()),
            "missing registered repo must explain why it needs fixing: {missing}"
        );
    }

    #[tokio::test]
    async fn get_project_overview_classifies_health_edge_cases_and_authoritative_remotes() {
        assert!(GIT_MANAGER_UNARY_METHODS.contains(&"gitManager.getProjectOverview"));
        assert_eq!(
            crate::auth::required_scope("gitManager.getProjectOverview"),
            Some(crate::auth::SCOPE_ORCHESTRATION_READ)
        );
        assert!(!crate::diagnostics::profiler::latency::is_long_running(
            "gitManager.getProjectOverview"
        ));

        let root = TempDir::new().expect("tempdir");
        let (repositories, _availability, services) = overview_test_services().await;

        // 1. Non-git directory.
        let plain_dir = root.path().join("plain-dir");
        fs::create_dir(&plain_dir).expect("plain dir");
        insert_overview_test_project(&repositories, "plain-project", &plain_dir, None).await;
        let plain = services
            .handle_read_unary(
                request(
                    "gitManager.getProjectOverview",
                    json!({ "projectId": "plain-project" }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("plain dir overview");
        assert_eq!(plain["isRepo"], false);
        assert_eq!(plain["health"], "needs-fixing");
        assert!(plain["errorMessage"].as_str().is_some());

        // 2. Unborn repo (no commits, no remotes).
        let unborn_dir = root.path().join("unborn");
        fs::create_dir(&unborn_dir).expect("unborn dir");
        git(&unborn_dir, &["init", "-q", "-b", "main"]);
        insert_overview_test_project(&repositories, "unborn-project", &unborn_dir, None).await;
        let unborn = services
            .handle_read_unary(
                request(
                    "gitManager.getProjectOverview",
                    json!({ "projectId": "unborn-project" }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("unborn overview");
        assert_eq!(unborn["isRepo"], true);
        assert_eq!(unborn["branch"], "main");
        assert_eq!(unborn["detached"], false);
        assert_eq!(unborn["remoteName"], Value::Null);
        assert_eq!(unborn["upstream"], Value::Null);
        assert_eq!(unborn["isDirty"], false);
        assert_eq!(unborn["changedCount"], 0);
        assert_eq!(unborn["ahead"], 0);
        assert_eq!(unborn["behind"], 0);
        assert_eq!(unborn["inProgressKind"], Value::Null);
        assert_eq!(unborn["hasConflicts"], false);
        assert_eq!(unborn["latestTag"], Value::Null);
        assert_eq!(unborn["health"], "clean");
        assert_eq!(unborn["errorMessage"], Value::Null);

        // 3. Repo with non-origin remote `upstream`, custom fetch refspec, and tag `v1.2.0`.
        let bare = root.path().join("remote.git");
        fs::create_dir(&bare).expect("bare");
        git(&bare, &["init", "-q", "--bare", "-b", "release"]);

        let tracked = root.path().join("tracked");
        fs::create_dir(&tracked).expect("tracked");
        git(&tracked, &["init", "-q", "-b", "main"]);
        git(&tracked, &["config", "user.name", "Test User"]);
        git(&tracked, &["config", "user.email", "user@example.test"]);
        fs::write(tracked.join("README.md"), "base\n").expect("readme");
        fs::write(tracked.join("old.txt"), "rename me\n").expect("old");
        git(&tracked, &["add", "."]);
        git(&tracked, &["commit", "-q", "-m", "initial"]);
        git(&tracked, &["tag", "v1.2.0"]);
        git(
            &tracked,
            &["remote", "add", "upstream", bare.to_str().expect("bare")],
        );
        git(
            &tracked,
            &[
                "config",
                "remote.upstream.fetch",
                "+refs/heads/*:refs/remotes/aliased/*",
            ],
        );
        git(&tracked, &["push", "-q", "upstream", "main:release"]);
        git(&tracked, &["fetch", "-q", "upstream"]);
        git(
            &tracked,
            &["branch", "--set-upstream-to=aliased/release", "main"],
        );
        insert_overview_test_project(&repositories, "tracked-project", &tracked, None).await;

        let clean = services
            .handle_read_unary(
                request(
                    "gitManager.getProjectOverview",
                    json!({ "projectId": "tracked-project" }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("clean tracked overview");
        assert_eq!(clean["isRepo"], true);
        assert_eq!(clean["branch"], "main");
        assert_eq!(clean["detached"], false);
        assert_eq!(clean["remoteName"], "upstream");
        assert_eq!(clean["upstream"], "aliased/release");
        assert_eq!(clean["upstreamRemoteBranch"], "release");
        assert_eq!(clean["isDirty"], false);
        assert_eq!(clean["changedCount"], 0);
        assert_eq!(clean["ahead"], 0);
        assert_eq!(clean["behind"], 0);
        assert_eq!(clean["latestTag"], "v1.2.0");
        assert_eq!(clean["health"], "clean");

        // 4. Dirty (modified + untracked + staged rename -> changedCount == 3, not 4!).
        fs::write(tracked.join("README.md"), "dirty\n").expect("modify");
        fs::write(tracked.join("new.txt"), "untracked\n").expect("untracked");
        git(&tracked, &["mv", "old.txt", "renamed.txt"]);
        let dirty = services
            .handle_read_unary(
                request(
                    "gitManager.getProjectOverview",
                    json!({ "projectId": "tracked-project" }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("dirty overview");
        assert_eq!(dirty["isDirty"], true);
        assert_eq!(dirty["changedCount"], 3);
        assert_eq!(dirty["health"], "something-to-do");

        // 5. Commit dirty changes -> ahead == 1 -> something-to-do.
        git(&tracked, &["add", "."]);
        git(&tracked, &["commit", "-q", "-m", "local ahead"]);
        let ahead = services
            .handle_read_unary(
                request(
                    "gitManager.getProjectOverview",
                    json!({ "projectId": "tracked-project" }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("ahead overview");
        assert_eq!(ahead["isDirty"], false);
        assert_eq!(ahead["changedCount"], 0);
        assert_eq!(ahead["ahead"], 1);
        assert_eq!(ahead["behind"], 0);
        assert_eq!(ahead["health"], "something-to-do");

        // 6. Peer pushes another commit to bare -> fetch -> behind == 1, ahead == 1.
        let peer = root.path().join("peer");
        git(
            root.path(),
            &[
                "clone",
                "-q",
                bare.to_str().expect("bare"),
                peer.to_str().expect("peer"),
            ],
        );
        git(&peer, &["config", "user.name", "Test User"]);
        git(&peer, &["config", "user.email", "user@example.test"]);
        fs::write(peer.join("README.md"), "peer conflict\n").expect("peer edit");
        git(&peer, &["add", "README.md"]);
        git(&peer, &["commit", "-q", "-m", "peer change"]);
        git(&peer, &["push", "-q", "origin", "release"]);
        git(&tracked, &["fetch", "-q", "upstream"]);

        let diverged = services
            .handle_read_unary(
                request(
                    "gitManager.getProjectOverview",
                    json!({ "projectId": "tracked-project" }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("diverged overview");
        assert_eq!(diverged["ahead"], 1);
        assert_eq!(diverged["behind"], 1);
        assert_eq!(diverged["health"], "something-to-do");

        // 7. Trigger merge conflict -> hasConflicts: true, inProgressKind: "merge", health: "needs-fixing".
        let merge_output = Command::new("git")
            .args(["merge", "aliased/release"])
            .current_dir(&tracked)
            .output()
            .expect("merge conflict command");
        assert!(!merge_output.status.success(), "merge should conflict");
        let conflicted = services
            .handle_read_unary(
                request(
                    "gitManager.getProjectOverview",
                    json!({ "projectId": "tracked-project" }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("conflicted overview");
        assert_eq!(conflicted["hasConflicts"], true);
        assert_eq!(conflicted["inProgressKind"], "merge");
        assert_eq!(conflicted["health"], "needs-fixing");
        git(&tracked, &["merge", "--abort"]);

        // 8. Detached HEAD -> detached: true, branch: null, health: "something-to-do".
        git(&tracked, &["checkout", "-q", "--detach", "HEAD"]);
        let detached = services
            .handle_read_unary(
                request(
                    "gitManager.getProjectOverview",
                    json!({ "projectId": "tracked-project" }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("detached overview");
        assert_eq!(detached["detached"], true);
        assert_eq!(detached["branch"], Value::Null);
        assert_eq!(detached["remoteName"], "upstream");
        assert_eq!(detached["upstream"], Value::Null);
        assert_eq!(detached["health"], "something-to-do");
    }

    #[tokio::test]
    async fn get_project_overview_keeps_local_upstream_separate_from_origin_remote() {
        let root = TempDir::new().expect("tempdir");
        let bare = root.path().join("origin.git");
        fs::create_dir(&bare).expect("bare");
        git(&bare, &["init", "-q", "--bare", "-b", "main"]);

        let repo = root.path().join("local-upstream-repo");
        fs::create_dir(&repo).expect("repo");
        git(&repo, &["init", "-q", "-b", "main"]);
        git(&repo, &["config", "user.name", "Test User"]);
        git(&repo, &["config", "user.email", "user@example.test"]);
        fs::write(repo.join("README.md"), "base\n").expect("readme");
        git(&repo, &["add", "README.md"]);
        git(&repo, &["commit", "-q", "-m", "initial"]);
        git(
            &repo,
            &["remote", "add", "origin", bare.to_str().expect("bare")],
        );
        git(&repo, &["push", "-q", "-u", "origin", "main"]);

        // Create a local branch tracking local `main` (`branch.feature.remote = .`) and
        // commit ahead of `main` so Git reports `# branch.upstream main` and `# branch.ab +1 -0`.
        git(
            &repo,
            &["checkout", "-q", "-b", "feature", "--track", "main"],
        );
        fs::write(repo.join("feature.txt"), "local work\n").expect("feature file");
        git(&repo, &["add", "feature.txt"]);
        git(&repo, &["commit", "-q", "-m", "local feature commit"]);

        let (repositories, _availability, services) = overview_test_services().await;
        insert_overview_test_project(&repositories, "local-upstream-project", &repo, None).await;

        let overview = services
            .handle_read_unary(
                request(
                    "gitManager.getProjectOverview",
                    json!({ "projectId": "local-upstream-project" }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("local upstream overview");
        assert_eq!(overview["isRepo"], true);
        assert_eq!(overview["branch"], "feature");
        assert_eq!(overview["detached"], false);
        assert_eq!(overview["remoteName"], "origin");
        assert_eq!(overview["upstream"], Value::Null);
        assert_eq!(overview["upstreamRemoteBranch"], Value::Null);
        assert_eq!(overview["ahead"], 0);
        assert_eq!(overview["behind"], 0);
        assert_eq!(overview["health"], "clean");
    }

    #[tokio::test]
    async fn get_project_overview_rejects_nested_directory_whose_git_dir_was_removed() {
        let root = TempDir::new().expect("tempdir");
        let parent = root.path().join("parent-repo");
        fs::create_dir(&parent).expect("parent repo");
        git(&parent, &["init", "-q", "-b", "main"]);
        git(&parent, &["config", "user.name", "Test User"]);
        git(&parent, &["config", "user.email", "user@example.test"]);
        fs::write(parent.join("README.md"), "parent\n").expect("parent readme");
        git(&parent, &["add", "README.md"]);
        git(&parent, &["commit", "-q", "-m", "parent commit"]);

        let nested = parent.join("nested-child");
        fs::create_dir(&nested).expect("nested dir");
        git(&nested, &["init", "-q", "-b", "feature"]);
        git(&nested, &["config", "user.name", "Test User"]);
        git(&nested, &["config", "user.email", "user@example.test"]);
        fs::write(nested.join("child.txt"), "child\n").expect("child file");
        git(&nested, &["add", "child.txt"]);
        git(&nested, &["commit", "-q", "-m", "child commit"]);

        // Simulate the nested checkout losing its own `.git` directory.
        fs::remove_dir_all(nested.join(".git")).expect("remove nested .git");

        let (repositories, _availability, services) = overview_test_services().await;
        insert_overview_test_project(&repositories, "nested-project", &nested, None).await;

        let overview = services
            .handle_read_unary(
                request(
                    "gitManager.getProjectOverview",
                    json!({ "projectId": "nested-project" }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("nested dir overview");
        assert_eq!(overview["isRepo"], false);
        assert_eq!(overview["health"], "needs-fixing");
        assert_eq!(overview["branch"], Value::Null);
        assert_eq!(
            overview["errorMessage"],
            "Project directory is not a Git repository root."
        );
    }

    #[tokio::test]
    async fn get_project_overview_never_triggers_promisor_lazy_fetch() {
        let root = TempDir::new().expect("tempdir");
        let bare = root.path().join("partial-origin.git");
        fs::create_dir(&bare).expect("bare");
        git(&bare, &["init", "-q", "--bare", "-b", "main"]);
        git(&bare, &["config", "uploadpack.allowFilter", "true"]);

        let seed = root.path().join("seed");
        fs::create_dir(&seed).expect("seed");
        git(&seed, &["init", "-q", "-b", "main"]);
        git(&seed, &["config", "user.name", "Test User"]);
        git(&seed, &["config", "user.email", "user@example.test"]);
        fs::write(seed.join("a.txt"), "alpha\n").expect("a.txt");
        git(&seed, &["add", "a.txt"]);
        git(&seed, &["commit", "-q", "-m", "first"]);
        git(&seed, &["tag", "v1.0.0"]);
        fs::write(seed.join("b.txt"), "beta\n").expect("b.txt");
        git(&seed, &["add", "b.txt"]);
        git(&seed, &["commit", "-q", "-m", "second"]);
        git(
            &seed,
            &["remote", "add", "origin", bare.to_str().expect("bare")],
        );
        git(&seed, &["push", "-q", "origin", "main", "--tags"]);

        let partial = root.path().join("partial-clone");
        let bare_url = format!("file://{}", bare.display());
        git(
            root.path(),
            &[
                "clone",
                "-q",
                "--filter=tree:0",
                "--no-checkout",
                &bare_url,
                partial.to_str().expect("partial"),
            ],
        );

        let sentinel_marker = root.path().join("lazy-fetch-invoked.marker");
        let sentinel_cmd = format!(
            "sh -c 'printf invoked > \"{}\"; exit 1'",
            sentinel_marker.display()
        );
        git(
            &partial,
            &[
                "remote",
                "set-url",
                "origin",
                "ssh://example.test/partial.git",
            ],
        );
        git(&partial, &["config", "core.sshCommand", &sentinel_cmd]);

        let (repositories, _availability, services) = overview_test_services().await;
        insert_overview_test_project(&repositories, "partial-project", &partial, None).await;

        let _overview = services
            .handle_read_unary(
                request(
                    "gitManager.getProjectOverview",
                    json!({ "projectId": "partial-project" }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("partial clone overview completes without panicking");

        assert!(
            !sentinel_marker.exists(),
            "getProjectOverview must never trigger a promisor lazy fetch subprocess"
        );
    }

    #[tokio::test]
    async fn multi_worktree_dispatcher_exercises_overview_search_compare_reflog_and_guarded_reset()
    {
        let root = TempDir::new().expect("tempdir");
        let bare = root.path().join("origin.git");
        fs::create_dir(&bare).expect("bare");
        git(&bare, &["init", "-q", "--bare", "-b", "main"]);

        let main_repo = root.path().join("main-repo");
        fs::create_dir(&main_repo).expect("main repo");
        git(&main_repo, &["init", "-q", "-b", "main"]);
        git(&main_repo, &["config", "user.name", "Test User"]);
        git(&main_repo, &["config", "user.email", "user@example.test"]);
        fs::write(main_repo.join("README.md"), "base\n").expect("readme");
        git(&main_repo, &["add", "README.md"]);
        git(&main_repo, &["commit", "-q", "-m", "initial base commit"]);
        git(&main_repo, &["tag", "v0.1.0"]);
        git(
            &main_repo,
            &["remote", "add", "origin", bare.to_str().expect("bare")],
        );
        git(&main_repo, &["push", "-q", "-u", "origin", "main"]);

        let linked_wt = root.path().join("linked-feature-wt");
        git(
            &main_repo,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "feat/overview-integration",
                linked_wt.to_str().expect("wt"),
            ],
        );
        fs::write(linked_wt.join("feature.txt"), "feature one\n").expect("feature one");
        git(&linked_wt, &["add", "feature.txt"]);
        git(&linked_wt, &["commit", "-q", "-m", "add overview sentinel"]);
        let feature_first_sha = String::from_utf8_lossy(
            &Command::new("git")
                .args(["rev-parse", "HEAD"])
                .current_dir(&linked_wt)
                .output()
                .expect("rev-parse first")
                .stdout,
        )
        .trim()
        .to_owned();

        fs::write(linked_wt.join("feature.txt"), "feature two\n").expect("feature two");
        git(&linked_wt, &["add", "feature.txt"]);
        git(&linked_wt, &["commit", "-q", "-m", "second feature commit"]);
        let feature_head_sha = String::from_utf8_lossy(
            &Command::new("git")
                .args(["rev-parse", "HEAD"])
                .current_dir(&linked_wt)
                .output()
                .expect("rev-parse head")
                .stdout,
        )
        .trim()
        .to_owned();

        let (repositories, _availability, services) = overview_test_services().await;
        insert_overview_test_project(&repositories, "multi-wt-project", &main_repo, None).await;

        // 1. `gitManager.getProjectOverview` on the registered project.
        let overview = services
            .handle_read_unary(
                request(
                    "gitManager.getProjectOverview",
                    json!({ "projectId": "multi-wt-project" }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("overview rpc");
        assert_eq!(overview["isRepo"], true);
        assert_eq!(overview["branch"], "main");
        assert_eq!(overview["remoteName"], "origin");
        assert_eq!(overview["upstream"], "origin/main");
        assert_eq!(overview["latestTag"], "v0.1.0");
        assert_eq!(overview["health"], "clean");

        // 2. `gitManager.searchCommits` on the linked worktree finds our commit message.
        let search = services
            .handle_read_unary(
                request(
                    "gitManager.searchCommits",
                    json!({ "cwd": linked_wt, "query": "overview sentinel" }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("searchCommits rpc");
        let matches = search["commits"].as_array().expect("commits array");
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0]["sha"], feature_first_sha);

        // 3. `gitManager.compareBranch` (`main...feat/overview-integration`) on the linked worktree.
        let compare = services
            .handle_read_unary(
                request(
                    "gitManager.compareBranch",
                    json!({
                        "cwd": linked_wt,
                        "baseBranch": "main",
                        "targetBranch": "feat/overview-integration",
                    }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("compareBranch rpc");
        assert_eq!(compare["status"], "ok");
        assert_eq!(compare["aheadCount"], 2);
        assert_eq!(compare["behindCount"], 0);
        let compared_files = compare["files"].as_array().expect("files array");
        assert!(
            compared_files
                .iter()
                .any(|file| file["path"] == "feature.txt")
        );

        // 4. `gitManager.getReflog` on the linked worktree returns bounded entries.
        let reflog = services
            .handle_read_unary(
                request(
                    "gitManager.getReflog",
                    json!({ "cwd": linked_wt, "limit": 20 }),
                ),
                CancellationToken::new(),
            )
            .await
            .expect("getReflog rpc");
        assert_eq!(reflog["headSha"], feature_head_sha);
        assert!(
            reflog["entries"]
                .as_array()
                .is_some_and(|entries| entries.len() >= 2),
            "reflog should include recent feature commits: {reflog}"
        );

        // 5. Confirmation-bound guarded `reset` on the linked worktree:
        //    unconfirmed dirty reset must be refused, and explicit `allowDirty` + `expectedHeadSha` succeeds.
        fs::write(linked_wt.join("dirty.txt"), "uncommitted\n").expect("dirty file");
        let mut refused_stream = services.operation_stream(
            request(
                "gitManager.runOperation",
                json!({
                    "_tag": "reset",
                    "cwd": linked_wt,
                    "projectId": "multi-wt-project",
                    "sha": feature_first_sha,
                    "mode": "mixed",
                    "expectedHeadSha": feature_head_sha,
                }),
            ),
            CancellationToken::new(),
        );
        let mut refused_code = None;
        while let Some(chunk) = tokio::time::timeout(Duration::from_secs(15), refused_stream.recv())
            .await
            .expect("refused reset chunk")
        {
            for event in chunk.expect("refused reset stream ok") {
                if event["_tag"] == "failed" {
                    refused_code = event["code"].as_str().map(str::to_owned);
                }
            }
        }
        assert_eq!(
            refused_code.as_deref(),
            Some("dirty-worktree-reset-blocked")
        );

        let mut confirmed_stream = services.operation_stream(
            request(
                "gitManager.runOperation",
                json!({
                    "_tag": "reset",
                    "cwd": linked_wt,
                    "projectId": "multi-wt-project",
                    "sha": feature_first_sha,
                    "mode": "mixed",
                    "expectedHeadSha": feature_head_sha,
                    "allowDirty": true,
                }),
            ),
            CancellationToken::new(),
        );
        let mut reset_finished = false;
        while let Some(chunk) =
            tokio::time::timeout(Duration::from_secs(15), confirmed_stream.recv())
                .await
                .expect("confirmed reset chunk")
        {
            for event in chunk.expect("confirmed reset stream ok") {
                assert_ne!(event["_tag"], "failed", "confirmed reset failed: {event}");
                reset_finished |= event["_tag"] == "finished";
            }
        }
        assert!(reset_finished, "confirmed reset should finish");
        let post_reset_head = String::from_utf8_lossy(
            &Command::new("git")
                .args(["rev-parse", "HEAD"])
                .current_dir(&linked_wt)
                .output()
                .expect("post reset head")
                .stdout,
        )
        .trim()
        .to_owned();
        assert_eq!(post_reset_head, feature_first_sha);
    }
}

#[cfg(test)]
#[path = "git_manager_rpc_sign_in_tests.rs"]
mod sign_in_tests;
