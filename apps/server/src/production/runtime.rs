use std::{
    collections::HashSet,
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    sync::{Arc, OnceLock},
    time::Duration,
};

use axum::http::StatusCode;
use serde_json::{Value, json};
use time::OffsetDateTime;
use tokio::{io::AsyncReadExt, process::Command};
use tokio_util::sync::CancellationToken;

use crate::{
    ServerConfig,
    activity::{
        ActivityCancellationService, ActivityProjections, ActivityRepository,
        AgentActivityController, AgentActivitySource, register_activity_rpc,
    },
    assets::{AssetAccess, ResolvedAsset},
    auth::AuthService,
    crypto::sha256_hex,
    diagnostic_bundle::{DiagnosticBundleIdentity, DiagnosticBundleService},
    diagnostics::{
        DesktopUiProcessObserver, DiagnosticsMonitor, HostMetricsCollector, HostMetricsIdentity,
        HostMetricsRates, NativeProcessSampler, NativeResourceSampler, ProcessAttributionRegistry,
        TraceDiagnosticsStore, bound_diagnostic_string,
        host_metrics::NativeHostMetricsSource,
        profiler::{
            crash::MonitorDetector,
            latency::LatencyDetector,
            profiler_dir,
            runtime::{Detector, ProfilerRuntime, SessionHeader},
            sampler::SamplerDetector,
            stop_steps::StopSteps,
            worktree_audit::{AuditSources, WorktreeAuditDetector},
        },
    },
    git::GitRepository,
    mcp::preview_automation::PreviewAutomationBroker,
    orchestration::{EngineOptions, OrchestrationCommand, OrchestrationEngine, load_snapshot},
    persistence::{Database, Repositories, StatePaths},
    preview::{
        PreviewManager,
        gateway::{
            registry::{PreviewGateway, gateway_context},
            relay::RelayHosts,
        },
        tunnel::PreviewTunnels,
    },
    process::configure_background_command,
    production::{
        agent_activity::ProductionAgentActivity,
        clone_operations::CloneRuntime,
        connect_mcp::ConnectMcpService,
        control::{NativeServerControl, ProviderUpdateCheckTask},
        git_manager_rpc::{GitManagerRpcServices, register_git_manager_rpc},
        git_vcs::{GitVcsRpcServices, WorktreeRemovalTaskTracker, register_git_vcs_rpc},
        http_routes::{
            AssetHttpResponse, DiagnosticLogsHttpResponse, HttpRouteError, JsonOperation,
            JsonRouteResponse, RouteContext, TransferDownloadHandler, TransferUploadHandler,
        },
        managed_endpoint::ManagedEndpointRuntime,
        operational_logs::{OperationalLogOptions, OperationalLogs},
        orchestration_effects::{
            BoxEffectFuture, EffectsOptions, OrchestrationEffectCallbacks, OrchestrationEffects,
            ProviderRewind, SetupScriptLaunch, process_compatible_path,
        },
        orchestration_rpc::register_orchestration_rpc_with_delivery_and_availability,
        pipelines_rpc::{PipelinesRpcServices, register_pipelines_rpc},
        provider_runtime::{
            NativeProviderDriverFactory, ProviderRuntimeSupervisor, SupervisorOptions,
            drive_thread_compaction, interrupt_activity_of_ended_sessions, prepare_thread_rewind,
            reconcile_abandoned_provider_sessions_with_ownership, rewind_thread_conversation,
            startup_process_ownership,
        },
        pull_requests_rpc::{PullRequestsRpcServices, register_pull_requests_rpc},
        relay::relay_client_service,
        server_terminal::{
            ProcessTreeCleanup, ServerTerminalServices, register_server_terminal_rpc,
        },
        transfer_routes,
        turn_delivery::{TurnDeliveryService, workspace_admission_detail},
        workspace_availability::WorkspaceAdmissionController,
        workspace_preview::{WorkspacePreviewRpcServices, register_workspace_preview_rpc},
        worktree_catalog_rpc::{
            WorktreeCatalogOperationRuntime, WorktreeCatalogRpcServices,
            register_worktree_catalog_rpc,
        },
        worktree_runtime::WorktreeRuntime,
    },
    provider::attachments::{AttachmentMaterializer, MAX_ATTACHMENT_BYTES},
    provider_terminal::{
        ClaudeTerminalObserverFactory, CodexTerminalObserverFactory,
        OpenCodeTerminalObserverFactory, ProviderSettingsInventoryAuthority,
        ProviderTerminalActivitySupervisor, ProviderTerminalObserverFactories,
    },
    provider_usage::{ProviderUsageService, production_fetchers},
    review::{
        ReviewBackend, ReviewDiffPreviewInput, ReviewDiffPreviewResult, ReviewError,
        ReviewFileVersion, ReviewFileVersionRequest, ReviewFileVersionUnavailable,
        ReviewReadFileVersionInput, ReviewService, ReviewSource,
    },
    rpc::RpcRegistry,
    server_settings::ProviderSettingsStore,
    terminal::{PortablePtyBackend, TerminalManager, TerminalManagerOptions},
    transfer::TransferAccess,
    workspace::{AssetContextResolver, WorkspaceRpc, WorkspaceRpcDependencies, WorkspaceService},
    worktree_catalog::{WorkspaceAvailabilityRegistry, WorktreeCatalogService},
};

pub struct ProductionRuntime {
    pub registry: RpcRegistry,
    /// The outside-agent tools on `/mcp` (#139).
    mcp_control: crate::mcp::control::McpControl,
    /// Outbound webhooks and their dispatcher (#139 slice X8).
    webhooks: crate::webhooks::Webhooks,
    /// Stops the follower that moves send requests through their states.
    send_requests_follower: CancellationToken,
    /// Stops the tracker that moves agent messages through their states.
    agent_message_tracker: CancellationToken,
    /// The tracker's task, joined in the stop so its last outcome reaches the activity writer.
    agent_message_tracker_task: std::sync::Mutex<Option<tokio::task::JoinHandle<()>>>,
    /// Writes agent message rows to the activity log; closed and drained in the stop.
    agent_message_writer: crate::mcp::activity::AgentMessageWriter,
    /// AI Terminal credentials for agent messaging.
    terminal_credentials: Arc<crate::agent_messaging::terminal_credential::TerminalCredentials>,
    /// The terminal manager, which the credentials verify a generation against once bound.
    terminal_live: Arc<dyn crate::agent_messaging::terminal_credential::LiveGenerations>,
    /// Stops the task that revokes the credentials of ended terminal processes.
    terminal_credential_revoker: CancellationToken,
    /// Stops the task that tells AI Terminals about their agent mail.
    terminal_pointer: CancellationToken,
    attachment_uploads: crate::transfer::staging::UploadRegistry,
    upload_sweeper: crate::transfer::staging::UploadSweepTask,
    pub orchestration: OrchestrationEngine,
    pub activity_projections: ActivityProjections,
    pub preview_automation: PreviewAutomationBroker,
    pub preview: PreviewManager,
    preview_gateway: PreviewGateway,
    device_manager: crate::device::DeviceManager,
    /// Diff apps opened through `git difftool`, which outlive BiBCode.
    diff_tool_launcher: crate::production::diff_tool::DiffToolLauncher,
    provider_usage: ProviderUsageService,
    preview_tunnels: PreviewTunnels,
    asset_access: AssetAccess,
    transfer_access: TransferAccess,
    terminal_services: ServerTerminalServices,
    provider_runtime: Arc<ProviderRuntimeSupervisor>,
    turn_delivery: Arc<TurnDeliveryService>,
    operational_logs: OperationalLogs,
    server_control: Arc<NativeServerControl>,
    provider_update_checks: ProviderUpdateCheckTask,
    orchestration_effects: OrchestrationEffects,
    diagnostic_bundle: DiagnosticBundleService,
    /// `bibcode diagnostics download`, relayed by the desktop app (#201).
    diagnostic_logs_relay: crate::production::diagnostic_logs_relay::DiagnosticLogsRelay,
    managed_endpoint: ManagedEndpointRuntime,
    _worktree_catalog: WorktreeCatalogService,
    worktree_catalog_operations: WorktreeCatalogOperationRuntime,
    worktree_runtime: WorktreeRuntime,
    worktree_removal_tasks: WorktreeRemovalTaskTracker,
    clone_operations: CloneRuntime,
    /// The server's repository, whose Git writes shutdown stops (R17).
    git_repository: Arc<GitRepository>,
    status_broadcaster: crate::git::StatusBroadcaster,
    /// Status enrichment's shared open pull-request lookups, which quiesce ends (R26).
    shared_pull_requests: crate::source_control::PullRequestService,
    workspace: WorkspaceRpc,
    _resource_sampler: Arc<NativeResourceSampler>,
    process_monitor: Arc<DiagnosticsMonitor<NativeResourceSampler>>,
    /// The host collector behind the Host dashboard (#292): always on from the start (D22).
    host_metrics: Arc<HostMetricsCollector>,
    profiler: Arc<ProfilerRuntime>,
    /// Whether an earlier quiesce stopped the services; later calls only settle the Git writes.
    services_stopped: tokio::sync::Mutex<bool>,
}

pub fn finalize_rpc_registry(
    registry: &RpcRegistry,
    control: &NativeServerControl,
) -> Result<(), String> {
    registry.validate_complete()?;
    control.mark_activity_protocol_registered_after_validation();
    control.set_storage_timeout_diagnostics_registered(
        registry.has_method("diagnostics.reportStorageTimeout"),
    );
    Ok(())
}

impl ProductionRuntime {
    pub async fn attach_connect_mcp(&self, service: Arc<ConnectMcpService>) {
        self.provider_runtime.attach_connect_mcp(service).await;
    }

    /// The AI Terminal credentials, which lifecycle binds to the agent call route.
    #[must_use]
    pub fn terminal_credentials(
        &self,
    ) -> Arc<crate::agent_messaging::terminal_credential::TerminalCredentials> {
        self.terminal_credentials.clone()
    }

    /// Binds the AI Terminal credentials to `endpoint`, the agent call route, and to this
    /// runtime's terminal manager: AI Terminals launched from now on get a credential.
    pub fn bind_terminal_credentials(&self, endpoint: String) {
        self.terminal_credentials
            .bind(endpoint, self.terminal_live.clone());
    }

    #[cfg(test)]
    pub(crate) fn terminal_manager_for_test(&self) -> TerminalManager {
        self.terminal_services.terminal_manager_for_test()
    }

    /// The outside-agent MCP tools, for the `/mcp` endpoint.
    #[must_use]
    pub fn mcp_control(&self) -> crate::mcp::control::McpControl {
        self.mcp_control.clone()
    }

    /// Whether a tool update (CodeGraph) is running. A host that stops this server on a deadline
    /// of its own extends it by [`crate::TOOL_UPDATE_SHUTDOWN_WAIT`] while this is true.
    #[must_use]
    pub fn tool_updates_running(&self) -> bool {
        self.server_control.tool_updates_running()
    }

    /// The committed `enableProfiler`, which drives a desktop host's crash monitor.
    #[must_use]
    pub fn profiler_enabled_signal(&self) -> tokio::sync::watch::Receiver<bool> {
        self.server_control.profiler_enabled_signal()
    }

    #[must_use]
    pub fn managed_endpoint_runtime(&self) -> ManagedEndpointRuntime {
        self.managed_endpoint.clone()
    }

    #[must_use]
    pub fn preview_gateway(&self) -> PreviewGateway {
        self.preview_gateway.clone()
    }

    /// The relay whose RPC methods this runtime registered; the HTTP route shares it.
    #[must_use]
    pub fn diagnostic_logs_relay(
        &self,
    ) -> crate::production::diagnostic_logs_relay::DiagnosticLogsRelay {
        self.diagnostic_logs_relay.clone()
    }

    pub fn device_manager(&self) -> crate::device::DeviceManager {
        self.device_manager.clone()
    }

    pub fn preview_tunnels(&self) -> &PreviewTunnels {
        &self.preview_tunnels
    }

    /// The handler that serves signed download URLs. A URL an outside agent minted is served
    /// only while its access lasts (#139 X5).
    #[must_use]
    pub fn transfer_download_handler(&self) -> TransferDownloadHandler {
        transfer_routes::download_handler_with_mcp(
            self.transfer_access.clone(),
            self.mcp_control.clone(),
        )
    }

    /// The handler that accepts signed uploads.
    ///
    /// An upload is a workspace mutation that never passes through `run_workspace_mutation`, so
    /// the callback has to publish both of that path's observable effects itself: drop the
    /// entry-index snapshot for the root, and tell the Git status broadcaster the working tree
    /// changed, exactly as the terminal-exit callback below does.
    #[must_use]
    pub fn transfer_upload_handler(&self) -> TransferUploadHandler {
        let workspace = self.workspace.clone();
        let status_broadcaster = self.status_broadcaster.clone();
        transfer_routes::upload_handler_with_mcp(
            self.transfer_access.clone(),
            Arc::new(move |root| {
                let workspace = workspace.clone();
                let status_broadcaster = status_broadcaster.clone();
                Box::pin(async move {
                    workspace.invalidate_index(&root.to_string_lossy()).await;
                    status_broadcaster.notify_local_change(&root).await;
                })
            }),
            self.mcp_control.clone(),
            self.workspace.path_locks(),
        )
    }

    pub async fn start(
        config: &ServerConfig,
        database: Database,
        auth: AuthService,
        asset_secret: Vec<u8>,
        ui_process_observer: Arc<dyn DesktopUiProcessObserver>,
    ) -> Result<Self, String> {
        Self::start_with_process_tree_cleanup(
            config,
            database,
            auth,
            asset_secret,
            ui_process_observer,
            ProcessTreeCleanup::EmbeddedHost,
            None,
        )
        .await
    }

    pub(crate) async fn start_with_process_tree_cleanup(
        config: &ServerConfig,
        database: Database,
        auth: AuthService,
        asset_secret: Vec<u8>,
        ui_process_observer: Arc<dyn DesktopUiProcessObserver>,
        process_tree_cleanup: ProcessTreeCleanup,
        remote_update_delegate: Option<Arc<dyn crate::remote_update::RemoteUpdateDelegate>>,
    ) -> Result<Self, String> {
        let state_paths = StatePaths::from_config(config);
        let trace_diagnostics =
            TraceDiagnosticsStore::new(config.state_dir().join("logs/server.trace.ndjson"));
        let auth_descriptor =
            serde_json::to_value(auth.descriptor()).map_err(|error| error.to_string())?;
        let control = Arc::new(
            NativeServerControl::with_trace_diagnostics(
                config.clone(),
                auth_descriptor,
                trace_diagnostics.clone(),
            )
            .await,
        );
        // Built before the profiler, whose sampler reads it; it has no dependencies.
        // Attached before the first provider refresh is scheduled, so that refresh's probe
        // children are attributed too.
        let process_attribution = ProcessAttributionRegistry::new();
        control.attach_process_attribution(process_attribution.clone());
        let provider_update_checks = control.start_provider_update_checks();
        let device_env = crate::device::android::sdk::SdkEnv::from_process();
        let android_devices = crate::device::android::AndroidBackend::new(
            crate::device::android::AndroidBackendConfig {
                discovery_dirs: crate::device::android::emulator::default_discovery_dirs(
                    &device_env,
                ),
                env: device_env,
                registry: process_attribution.clone(),
                grpc_port: None,
            },
        );
        #[cfg_attr(not(target_os = "macos"), allow(unused_mut))]
        let mut device_backends: Vec<Arc<dyn crate::device::backend::DeviceBackend>> =
            vec![Arc::new(android_devices)];
        #[cfg(target_os = "macos")]
        device_backends.push(Arc::new(crate::device::ios::IosBackend::new(
            crate::device::ios::IosBackendConfig::from_process(process_attribution.clone()),
        )));
        let diff_tool_launcher =
            crate::production::diff_tool::DiffToolLauncher::new(process_attribution.clone());
        let device_manager =
            crate::device::DeviceManager::start(crate::device::DeviceManagerConfig {
                backends: device_backends,
                enabled: control.device_previews_enabled_signal(),
            });
        // Starting replays and compacts the findings file, so it runs off the async workers.
        let profiler_state_dir = config.state_dir();
        let profiler_enabled = control.profiler_enabled_signal();
        // The worktree audit reads the catalog, which is built later and bound below.
        let worktree_audit_sources = Arc::new(OnceLock::new());
        let sampler = SamplerDetector::new(process_attribution.clone());
        let mut profiler_detectors: Vec<Box<dyn Detector>> = vec![
            Box::new(SessionHeader::new(match process_tree_cleanup {
                ProcessTreeCleanup::StandaloneServer => "server",
                ProcessTreeCleanup::EmbeddedHost => "desktop",
            })),
            Box::new(match process_tree_cleanup {
                ProcessTreeCleanup::StandaloneServer => sampler,
                ProcessTreeCleanup::EmbeddedHost => sampler.in_desktop_host(),
            }),
            Box::new(LatencyDetector),
            Box::new(WorktreeAuditDetector::new(
                worktree_audit_sources.clone(),
                process_attribution.clone(),
            )),
        ];
        // One crash hook per process: a desktop host runs the monitor for the server inside it.
        if process_tree_cleanup == ProcessTreeCleanup::StandaloneServer {
            profiler_detectors.push(Box::new(MonitorDetector::new(
                profiler_dir(&profiler_state_dir),
                "server",
            )));
        }
        let profiler = Arc::new(
            tokio::task::spawn_blocking(move || {
                ProfilerRuntime::start(&profiler_state_dir, profiler_enabled, profiler_detectors)
            })
            .await
            .map_err(|error| error.to_string())?,
        );
        let chat_activity_controller = AgentActivityController::new(
            control
                .agent_activity_enabled(AgentActivitySource::Chat)
                .await,
        );
        let terminal_activity_controller = AgentActivityController::new(
            control
                .agent_activity_enabled(AgentActivitySource::Terminal)
                .await,
        );
        let orchestration = OrchestrationEngine::start(
            database,
            EngineOptions {
                queue_capacity: 128,
                ..EngineOptions::default()
            },
        )
        .await
        .map_err(|error| error.to_string())?;
        let repositories = orchestration.repositories();
        // Before any delivery can be claimed.
        repositories.set_agent_claim_gate(crate::agent_messaging::policy::claim_gate(
            control.agent_messaging_enabled_signal(),
        ));
        let activity_projections = ActivityProjections::new(
            ActivityRepository::new(repositories.database().clone()),
            chat_activity_controller.clone(),
            terminal_activity_controller.clone(),
        );
        activity_projections
            .terminal()
            .interrupt_unresolved_terminal_scopes()
            .await
            .map_err(|error| error.to_string())?;
        // Before abandoned sessions settle, while their runtime rows still say who ran them. One
        // ownership rule decides both what this closes and what request expiry keeps.
        let process_ownership = startup_process_ownership(
            &repositories,
            control.opencode_instances_with_server_url().await,
        )
        .await;
        interrupt_activity_of_ended_sessions(&process_ownership, &activity_projections.chat())
            .await;
        reconcile_abandoned_provider_sessions_with_ownership(
            &orchestration,
            Some(&process_ownership),
        )
        .await
        .map_err(|error| error.to_string())?;
        // No provider session is live yet: a request still open now waits on nobody (#187).
        match orchestration
            .expire_requests_of_settled_sessions(&process_ownership)
            .await
        {
            Ok(0) => {}
            Ok(expired) => tracing::info!(expired, "expired requests of settled sessions"),
            Err(error) => {
                tracing::warn!(%error, "failed to expire requests of settled sessions");
            }
        }
        // Any command receipt left in `provider_pending` belonged to an approval/question reply
        // whose process exited mid-delivery. Mark it truthfully failed without resending (#451).
        let orphaned_receipt_error = serde_json::json!({
            "_tag": "OrchestrationDispatchCommandError",
            "message": "Server restarted while provider delivery was in flight; delivery outcome is uncertain. Refresh and retry if the request is still open."
        })
        .to_string();
        match repositories
            .database()
            .call(move |connection| {
                let updated = connection.execute(
                    "UPDATE orchestration_command_receipts
                     SET status = 'provider_failed', error = ?1
                     WHERE status = 'provider_pending'",
                    [orphaned_receipt_error],
                )?;
                Ok(updated)
            })
            .await
        {
            Ok(0) => {}
            Ok(reconciled) => {
                tracing::info!(reconciled, "reconciled orphaned provider_pending receipts");
            }
            Err(error) => {
                tracing::warn!(%error, "failed to reconcile orphaned provider_pending receipts");
            }
        }
        let referenced_attachment_ids = repositories
            .list_referenced_attachment_ids()
            .await
            .map_err(|error| error.to_string())?
            .into_iter()
            .collect::<HashSet<_>>();
        AttachmentMaterializer::new(state_paths.attachments_dir.clone())
            .reconcile_startup(&referenced_attachment_ids)
            .await
            .map_err(|error| error.to_string())?;
        crate::transfer::staging::wipe_chat_partials(&state_paths.attachment_uploads_dir)
            .await
            .map_err(|error| error.to_string())?;
        let attachment_uploads = crate::transfer::staging::UploadRegistry::new(
            state_paths.attachment_uploads_dir.clone(),
            crate::transfer::staging::UploadLimits::default(),
            Arc::new(tokio::time::Instant::now),
        );
        let upload_sweeper = attachment_uploads.start_sweeper();
        // The Connect tunnel publishes its preview hostnames here; the preview gateway reads them.
        let relay_hosts = RelayHosts::default();
        let managed_endpoint =
            ManagedEndpointRuntime::with_process_attribution(process_attribution.clone())
                .with_relay_hosts(relay_hosts.clone());
        let provider_settings = ProviderSettingsStore::new(&state_paths.state_dir);
        let provider_terminal_preparer = ProviderTerminalActivitySupervisor::new_with_authority(
            Arc::new(ProviderSettingsInventoryAuthority::new(
                provider_settings.clone(),
            )),
            terminal_activity_controller.clone(),
            activity_projections.terminal(),
            process_attribution.clone(),
            state_paths.state_dir.join("runtime/provider-terminal"),
            production_provider_terminal_observer_factories(),
        )
        .map(|supervisor| {
            Arc::new(supervisor) as Arc<dyn crate::provider_terminal::TerminalLaunchPreparer>
        })
        .map_err(|_| {
            tracing::warn!("optional provider terminal observation is unavailable");
        })
        .ok();
        let process_sampler = Arc::new(NativeProcessSampler::default());
        let resource_sampler = Arc::new(NativeResourceSampler::new(
            process_sampler.clone(),
            process_attribution.clone(),
            ui_process_observer,
        ));
        // Bound to the credential store when lifecycle attaches it to the provider runtime.
        let open_url =
            crate::open_url::OpenUrlEnvironment::new(state_paths.open_url_shim_dir.clone());
        let terminal_open_url = open_url.clone();
        // Bound to its endpoint and the terminal manager by lifecycle; until then AI Terminals
        // launch without one. The hook holds it weakly: once bound it holds the manager.
        let terminal_credentials = Arc::new(
            crate::agent_messaging::terminal_credential::TerminalCredentials::new(
                config.environment_id.clone(),
                state_paths.state_dir.join("runtime/agent"),
            ),
        );
        let hook_credentials = Arc::downgrade(&terminal_credentials);
        let terminal_manager = TerminalManager::with_process_attribution(
            Arc::new(PortablePtyBackend),
            TerminalManagerOptions {
                launch_preparer: provider_terminal_preparer,
                session_env: Some(TerminalManagerOptions::session_env_hook(
                    move |launch, env| {
                        let open_url = terminal_open_url.clone();
                        let credentials = hook_credentials.upgrade();
                        Box::pin(async move {
                            if let Some(session) = open_url.issue(launch.thread_id).await {
                                session.apply(env);
                            }
                            if let Some(credentials) = credentials {
                                credentials.issue(&launch, env).await;
                            }
                        })
                    },
                )),
                ..TerminalManagerOptions::default()
            },
            process_attribution.clone(),
        );
        let terminal_credential_events = terminal_manager.subscribe_events();
        let diagnostic_bundle = DiagnosticBundleService::new(
            &state_paths.logs_dir,
            DiagnosticBundleIdentity {
                environment_id: config.environment_id.clone(),
                storage_instance_id: config.storage_instance_id.as_ref().map(ToString::to_string),
                label: config.environment_label.clone(),
                server_version: config.server_version.clone(),
            },
        )
        .with_profiler_dir(profiler_dir(&state_paths.state_dir));
        let operational_logs = OperationalLogs::start(
            &state_paths,
            &terminal_manager,
            OperationalLogOptions::default(),
        )
        .await?;
        let provider_runtime = Arc::new(ProviderRuntimeSupervisor::start_with_operational_log(
            orchestration.clone(),
            Arc::new(
                NativeProviderDriverFactory::with_process_attribution_and_agent_activity_controller(
                    state_paths.attachments_dir.clone(),
                    process_attribution.clone(),
                    chat_activity_controller.clone(),
                )
                .with_published_inventory(control.published_provider_inventory()),
            ),
            activity_projections.chat(),
            SupervisorOptions::default().with_open_url(open_url),
            operational_logs.provider(),
        ));
        let activity_cancellation = ActivityCancellationService::new(
            activity_projections.chat().activity_control_registry(),
            provider_runtime.clone(),
        );
        provider_runtime
            .attach_activity_cancellation(activity_cancellation.clone())
            .await;
        let preview_gateway_secret = asset_secret.clone();
        let transfer_access = TransferAccess::new(asset_secret.clone());
        let asset_access = AssetAccess::new(asset_secret, state_paths.attachments_dir.clone());
        // One host observation: Pull Requests scope resolution and Settings discovery
        // write it, status reads (and the create path) only read it.
        let provider_hosts = Arc::new(crate::source_control::ProviderHosts::default());
        let git_repository = Arc::new(GitRepository::with_worktree_settings(
            control.clone(),
            provider_hosts.clone(),
        ));
        let workspace_availability = WorkspaceAvailabilityRegistry::new();
        let worktree_catalog = WorktreeCatalogService::new_with_availability_registry(
            Arc::new(repositories.clone()),
            git_repository.clone(),
            workspace_availability.clone(),
        );
        let _ = worktree_audit_sources.set(AuditSources {
            catalog: worktree_catalog.clone(),
            repositories: repositories.clone(),
        });
        // Where Git runs, named by a failed push (#343).
        let execution_place = crate::git::sign_in::execution_place(config);
        let pull_requests = PullRequestsRpcServices::with_dependencies(
            config.state_dir(),
            repositories.clone(),
            provider_hosts.clone(),
        );
        let git_vcs = GitVcsRpcServices::with_production_dependencies(
            git_repository.clone(),
            terminal_manager.clone(),
            repositories.clone(),
            control.automatic_git_fetch_interval_signal(),
            provider_hosts,
        )
        .with_created_request_observer(Arc::new(pull_requests.service.clone()))
        .with_availability_registry(workspace_availability.clone())
        .with_mcp_settings(control.mcp_server_signal())
        .with_interactive_git_sign_in(config.interactive_git_sign_in)
        .with_execution_place(execution_place.clone())
        .with_text_generation(provider_settings.clone(), Some(process_attribution.clone()));
        let git_vcs = if let Some(dir) = &config.hosting_executable_dir_for_integration_test {
            git_vcs.with_hosting_executable_dir_for_integration_test(dir.clone())
        } else {
            git_vcs
        };
        let worktree_removal_tasks = git_vcs.worktree_removal_tasks();
        let clone_operations = git_vcs.clone_operations();
        let status_broadcaster = git_vcs.status_broadcaster();
        let shared_pull_requests = git_vcs.pull_requests();
        let terminal_status_broadcaster = status_broadcaster.clone();
        terminal_manager.set_process_exit_callback(Arc::new(move |cwd| {
            let status_broadcaster = terminal_status_broadcaster.clone();
            Box::pin(async move {
                status_broadcaster.notify_local_change(&cwd).await;
            })
        }));
        // An agent's `gh pr create` (#221) refreshes the thread's own worktree.
        orchestration.set_pull_request_change_observer(git_vcs.pull_request_change_reporter());
        // One system trash for Source Control's discard and the Files tools' delete (#139 X5).
        let file_trash: Arc<dyn crate::git::FileTrash> =
            Arc::new(crate::git::NativeFileTrash::default());
        let workspace = WorkspaceRpc::with_dependencies(
            WorkspaceService::default()
                .with_trash(file_trash.clone(), state_paths.state_dir.clone()),
            WorkspaceRpcDependencies {
                asset_access: Some(asset_access.clone()),
                transfer_access: Some(transfer_access.clone()),
                archive_limits: crate::transfer::archive::ArchiveLimits::default(),
                asset_context_resolver: Some(Arc::new(ProjectionAssetContext {
                    repositories: repositories.clone(),
                })),
                review_service: Some(
                    ReviewService::new(Arc::new(GitReviewBackend))
                        .with_diff_tools(Arc::new(diff_tool_launcher.clone())),
                ),
                mutation_observer: Some(Arc::new(git_vcs.clone())),
            },
        )
        .with_availability_registry(workspace_availability.clone());
        let workspace_for_effects = workspace.clone();
        let preview = PreviewManager::new();
        let preview_automation = PreviewAutomationBroker::new();
        // Gateway listeners bind the same interface as the main server.
        let preview_gateway = PreviewGateway::new(
            config.host.clone(),
            config.environment_label.clone(),
            gateway_context(
                Arc::new(auth.clone()),
                preview_gateway_secret,
                auth.cookie_name().to_owned(),
            ),
            preview.clone(),
            relay_hosts,
        );
        let preview_tunnels = PreviewTunnels::new(config.port, Arc::new(auth.clone()));
        let workspace_preview = WorkspacePreviewRpcServices::new(
            workspace.clone(),
            preview.clone(),
            preview_automation.clone(),
        )
        .with_gateway(preview_gateway.clone())
        .with_tunnels(preview_tunnels.clone());

        let process_monitor = Arc::new(DiagnosticsMonitor::new(
            resource_sampler.clone(),
            Duration::from_secs(2),
        ));
        let host_metrics = Arc::new(HostMetricsCollector::new(
            Arc::new(NativeHostMetricsSource::new()),
            HostMetricsRates::default(),
            HostMetricsIdentity {
                boot_id: config.boot_id.map(|id| id.to_string()),
                started_at_ms: OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000,
            },
        ));
        let provider_usage = ProviderUsageService::with_usage_access_consent(
            production_fetchers(provider_settings.clone(), Some(process_attribution.clone())),
            Arc::new(OffsetDateTime::now_utc),
            control.usage_access_settings().await,
        );
        let relay = relay_client_service(config.state_dir());
        let agent_activity = Arc::new(ProductionAgentActivity::new(
            activity_projections.clone(),
            provider_runtime.clone(),
            terminal_manager.clone(),
            trace_diagnostics.clone(),
            config.environment_id.clone(),
        ));
        agent_activity.record_startup(0).await;
        control.attach_agent_activity_handler(agent_activity).await;
        control.attach_provider_usage(provider_usage.clone()).await;
        let mcp_terminals = terminal_manager.clone();
        let terminal_live: Arc<dyn crate::agent_messaging::terminal_credential::LiveGenerations> =
            Arc::new(terminal_manager.clone());
        let terminal_pointer = crate::agent_messaging::pointer::TerminalPointer::new(
            repositories.database().clone(),
            Arc::new(terminal_manager.clone()),
        );
        let shell_terminals = terminal_manager.clone();
        let send_request_terminals = terminal_manager.clone();
        let terminal_services = ServerTerminalServices::new_with_process_tree_cleanup(
            terminal_manager,
            process_sampler,
            resource_sampler.clone(),
            process_monitor.clone(),
            provider_usage.clone(),
            relay,
            control.clone(),
            process_tree_cleanup,
        )
        .with_workspace_admission(workspace_availability.clone(), repositories.clone())
        .with_profiler(&profiler)
        .with_environment_id(&config.environment_id)
        .with_host_metrics(host_metrics.clone());
        terminal_services.watch_workspace_changes(orchestration.subscribe_events());
        let worktree_runtime = WorktreeRuntime::start(
            orchestration.clone(),
            provider_runtime.clone(),
            terminal_services.clone(),
            workspace_availability.clone(),
        );
        worktree_catalog.set_workspace_loss_observer(Arc::new(worktree_runtime.clone()));
        let orchestration_effects = OrchestrationEffects::start(
            orchestration.clone(),
            git_repository.clone(),
            Arc::new(RuntimeEffectCallbacks {
                repositories: orchestration.repositories(),
                engine: orchestration.clone(),
                settings_root: config.state_dir(),
                admission: WorkspaceAdmissionController::new(
                    workspace_availability.clone(),
                    orchestration.repositories(),
                ),
                provider: provider_runtime.clone(),
                terminals: terminal_services.clone(),
                workspace: workspace_for_effects,
                preview: preview.clone(),
                preview_gateway: preview_gateway.clone(),
                devices: device_manager.clone(),
            }),
            EffectsOptions::default(),
        )
        .await
        .map_err(|error| error.to_string())?;
        let turn_delivery = Arc::new(TurnDeliveryService::start_with_availability(
            orchestration.clone(),
            provider_runtime.clone(),
            config.state_dir(),
            workspace_availability.clone(),
        ));

        let mut registry = RpcRegistry::with_trace_diagnostics(trace_diagnostics.clone());
        crate::auth::register_rpc_handlers(&mut registry, auth.clone());
        register_activity_rpc(
            &mut registry,
            activity_projections.clone(),
            activity_cancellation,
        );
        register_orchestration_rpc_with_delivery_and_availability(
            &mut registry,
            orchestration.clone(),
            provider_runtime.clone(),
            config.state_dir(),
            turn_delivery.clone(),
            workspace_availability.clone(),
            attachment_uploads.clone(),
            Some(shell_terminals),
            Some(process_attribution.clone()),
        );
        crate::production::uploads_rpc::register_uploads_rpc(
            &mut registry,
            attachment_uploads.clone(),
            state_paths.terminal_pastes_dir.clone(),
        );
        crate::production::agent_sessions_rpc::register_agent_sessions_rpc(
            &mut registry,
            orchestration.clone(),
            config.state_dir(),
            worktree_catalog.clone(),
            control.published_provider_inventory(),
        );
        register_workspace_preview_rpc(&mut registry, workspace_preview);
        crate::production::device_rpc::register_device_rpc(&mut registry, device_manager.clone());
        crate::production::diagnostic_logs_rpc::register_diagnostic_logs_rpc(
            &mut registry,
            diagnostic_bundle.clone(),
        );
        let diagnostic_logs_relay =
            crate::production::diagnostic_logs_relay::DiagnosticLogsRelay::new();
        crate::production::diagnostic_logs_relay::register_diagnostic_logs_relay_rpc(
            &mut registry,
            diagnostic_logs_relay.clone(),
        );
        let git_manager = GitManagerRpcServices::with_dependencies(
            git_repository.clone(),
            status_broadcaster.clone(),
            worktree_catalog.clone(),
            repositories.clone(),
            workspace_availability.clone(),
            file_trash,
        )
        .with_execution_place(execution_place);
        let git_manager = if config.interactive_git_sign_in {
            git_manager.with_interactive_git_sign_in(&config.state_dir())
        } else {
            git_manager
        };
        register_git_vcs_rpc(&mut registry, git_vcs);
        register_git_manager_rpc(&mut registry, git_manager);
        let worktree_catalog_rpc =
            WorktreeCatalogRpcServices::new(worktree_catalog.clone(), orchestration.clone())
                .with_status_broadcaster(status_broadcaster.clone())
                .with_removal_quiescer(Arc::new(worktree_runtime.clone()));
        // One service: the Pipelines reads share its contexts, sign-in
        // state, backoff, fences and snapshot table.
        register_pipelines_rpc(
            &mut registry,
            PipelinesRpcServices::new(pull_requests.service.pipelines()),
        );
        register_pull_requests_rpc(
            &mut registry,
            pull_requests.with_worktrees(worktree_catalog_rpc.clone()),
        );
        let worktree_catalog_operations = worktree_catalog_rpc.operation_runtime();
        register_worktree_catalog_rpc(&mut registry, worktree_catalog_rpc);
        register_server_terminal_rpc(&mut registry, terminal_services.clone());
        crate::production::remote_update_rpc::register_remote_update_rpc(
            &mut registry,
            crate::remote_update::RemoteUpdateService::new(
                config.server_version.clone(),
                config.remote_update_support,
                remote_update_delegate.clone(),
            ),
            crate::production::remote_update_rpc::ActiveWorkCounter::new(
                repositories.clone(),
                terminal_services.clone(),
            ),
        );
        let mcp_activity = crate::mcp::activity::McpActivity::new(repositories.database().clone());
        // Startup maintenance: the 7-day retention, which readers only filter by.
        mcp_activity.prune_expired().await;
        crate::mcp::activity::register_mcp_activity_rpc(&mut registry, mcp_activity.clone());
        crate::production::ui_intents_rpc::register_ui_intents_rpc(
            &mut registry,
            crate::production::ui_intents_rpc::UiIntents::new(),
        );
        // The secret store `lifecycle.rs` opens for auth: endpoint secrets live beside the host
        // identity secret, as `webhook-<id>`.
        let webhook_secrets = crate::auth::SecretStore::new(config.state_dir().join("secrets"))
            .await
            .map_err(|error| error.to_string())?;
        let webhooks =
            crate::webhooks::Webhooks::start(crate::webhooks::WebhooksConfig::production(
                repositories.database().clone(),
                repositories.clone(),
                webhook_secrets,
                config.environment_id.clone(),
                control.webhooks_enabled_signal(),
                control.mcp_server_signal(),
            ));
        webhooks.wake_on(auth.subscribe_access());
        crate::webhooks::register_webhooks_rpc(&mut registry, webhooks.clone());
        let send_requests = crate::send_requests::service::SendRequestsService::new(
            repositories.database().clone(),
            repositories.clone(),
            crate::production::orchestration_rpc::server_command_dispatcher(
                orchestration.clone(),
                provider_runtime.clone(),
                config.state_dir(),
                turn_delivery.clone(),
                Some(workspace_availability.clone()),
                attachment_uploads.clone(),
            ),
        )
        .with_terminal_output(Arc::new(send_request_terminals))
        // Before the request sink below: the service's pointer carries none, so no cycle.
        .with_terminal_mail(terminal_pointer.clone());
        crate::send_requests::rpc::register_send_requests_rpc(&mut registry, send_requests.clone());
        finalize_rpc_registry(&registry, &control)?;
        let mcp_control = crate::mcp::control::McpControl::new_with_activity(
            registry.clone(),
            auth.clone(),
            orchestration.clone(),
            control.mcp_server_signal(),
            mcp_activity.clone(),
        );
        let (agent_message_outcomes, agent_message_writer) =
            crate::mcp::activity::agent_message_writer(mcp_activity);
        mcp_control.attach_terminals(mcp_terminals);
        let agent_messaging = crate::agent_messaging::AgentMessaging::new(
            orchestration.clone(),
            control.agent_messaging_enabled_signal(),
        )
        .with_starter(crate::production::orchestration_rpc::server_turn_starter(
            orchestration.clone(),
            provider_runtime.clone(),
            config.state_dir(),
            turn_delivery.clone(),
            Some(workspace_availability.clone()),
            attachment_uploads.clone(),
        ));
        // Before the pointer starts, so a stored answer reaches its request before any
        // generation end of the earlier run can.
        if let Err(error) =
            crate::send_requests::terminal::fail_open_terminal_requests(&send_requests).await
        {
            tracing::warn!(%error, "open terminal requests were kept open at start");
        }
        let terminal_pointer_task = CancellationToken::new();
        // Attached before the pointer is shared: its sinks are per clone.
        let terminal_pointer = terminal_pointer
            .with_request_sink(crate::send_requests::terminal::request_state_sink(
                send_requests.clone(),
            ))
            .with_generation_end_sink(crate::send_requests::terminal::generation_end_sink(
                send_requests.clone(),
            ));
        // Terminal deliveries reach the activity log through the same sink as chat ones.
        let agent_messaging = start_terminal_messaging(
            agent_messaging,
            &terminal_pointer,
            Some(agent_message_outcomes.clone()),
            terminal_pointer_task.clone(),
        );
        mcp_control.attach_agent_messaging(agent_messaging.clone());

        // Late, so a failed start leaves no follower running.
        let send_requests_follower = CancellationToken::new();
        send_requests.start_follower(orchestration.clone(), send_requests_follower.clone());
        let terminal_credential_revoker = CancellationToken::new();
        terminal_credentials.spawn_revoker(
            terminal_credential_events,
            terminal_credential_revoker.clone(),
        );
        let agent_message_tracker = CancellationToken::new();
        let agent_message_tracker_task =
            crate::agent_messaging::delivery::AgentMessageTracker::start(
                orchestration.clone(),
                Some(agent_message_outcomes),
                control.agent_messaging_enabled_signal(),
                agent_message_tracker.clone(),
            );
        // Last before the runtime exists, so a failed start leaves no collector running.
        host_metrics.start_background();
        Ok(Self {
            mcp_control,
            webhooks,
            send_requests_follower,
            agent_message_tracker,
            agent_message_tracker_task: std::sync::Mutex::new(Some(agent_message_tracker_task)),
            agent_message_writer,
            terminal_credentials,
            terminal_live,
            terminal_credential_revoker,
            terminal_pointer: terminal_pointer_task,
            registry,
            attachment_uploads,
            upload_sweeper,
            orchestration,
            activity_projections,
            preview_automation,
            preview,
            preview_gateway,
            device_manager,
            diff_tool_launcher,
            provider_usage,
            preview_tunnels,
            asset_access,
            transfer_access,
            terminal_services,
            provider_runtime,
            turn_delivery,
            operational_logs,
            server_control: control,
            provider_update_checks,
            orchestration_effects,
            diagnostic_bundle,
            diagnostic_logs_relay,
            managed_endpoint,
            _worktree_catalog: worktree_catalog,
            worktree_catalog_operations,
            worktree_runtime,
            worktree_removal_tasks,
            clone_operations,
            git_repository,
            status_broadcaster,
            shared_pull_requests,
            workspace,
            _resource_sampler: resource_sampler,
            process_monitor,
            host_metrics,
            profiler,
            services_stopped: tokio::sync::Mutex::new(false),
        })
    }

    pub async fn json(
        &self,
        operation: JsonOperation,
        payload: Option<Value>,
        _context: RouteContext,
    ) -> Result<JsonRouteResponse, HttpRouteError> {
        match operation {
            JsonOperation::OrchestrationSnapshot => {
                let snapshot = load_snapshot(&self.orchestration.repositories())
                    .await
                    .map_err(internal_error)?;
                Ok(JsonRouteResponse::ok(
                    super::orchestration_rpc::read_model_snapshot(&snapshot, &now_iso()),
                ))
            }
            JsonOperation::OrchestrationDispatch => {
                let command = super::orchestration_rpc::decode_public_orchestration_command(
                    &self.orchestration,
                    payload.ok_or_else(|| bad_request("Request body is required."))?,
                )
                .await
                .map_err(bad_request)?;
                if matches!(command, OrchestrationCommand::ThreadTurnStart { .. }) {
                    return Err(bad_request(
                        "thread.turn.start requires the durable orchestration RPC ingress",
                    ));
                }
                let result =
                    self.orchestration
                        .dispatch(command)
                        .await
                        .map_err(|error| match error {
                            crate::orchestration::OrchestrationError::ProjectPreparation {
                                detail,
                            } => bad_request(detail),
                            error => internal_error(error),
                        })?;
                Ok(JsonRouteResponse::ok(
                    serde_json::to_value(result).map_err(internal_error)?,
                ))
            }
            _ => Err(bad_request("Unsupported core HTTP operation.")),
        }
    }

    pub async fn asset(
        &self,
        token: String,
        path: String,
    ) -> Result<AssetHttpResponse, HttpRouteError> {
        let resolved = self
            .asset_access
            .resolve(&token, &path)
            .await
            .ok_or_else(|| {
                HttpRouteError::new(
                    StatusCode::NOT_FOUND,
                    json!({
                        "_tag": "AssetNotFoundError",
                        "message": "Asset was not found or its access token expired."
                    }),
                )
            })?;
        match resolved {
            ResolvedAsset::File(file) => {
                let too_large = || {
                    HttpRouteError::new(
                        StatusCode::PAYLOAD_TOO_LARGE,
                        json!({
                            "_tag": "AssetTooLargeError",
                            "message": "Asset exceeds the 10 MiB response limit."
                        }),
                    )
                };
                let file_handle = tokio::fs::File::open(&file).await.map_err(internal_error)?;
                // Refuse by size before reading, so the Files panel's size probe stays cheap; the
                // bounded read below still guards a file that grew since.
                if file_handle.metadata().await.map_err(internal_error)?.len()
                    > MAX_ATTACHMENT_BYTES as u64
                {
                    return Err(too_large());
                }
                let mut bytes = Vec::with_capacity(MAX_ATTACHMENT_BYTES.min(4096));
                file_handle
                    .take((MAX_ATTACHMENT_BYTES + 1) as u64)
                    .read_to_end(&mut bytes)
                    .await
                    .map_err(internal_error)?;
                if bytes.len() > MAX_ATTACHMENT_BYTES {
                    return Err(too_large());
                }
                let content_type = mime_guess::from_path(&file)
                    .first_or_octet_stream()
                    .essence_str()
                    .to_owned();
                Ok(AssetHttpResponse {
                    content_type,
                    bytes,
                    cache_control: "private, max-age=3600".to_owned(),
                })
            }
            ResolvedAsset::ProjectFaviconFallback => Ok(AssetHttpResponse {
                content_type: "image/svg+xml".to_owned(),
                bytes: FALLBACK_FAVICON.as_bytes().to_vec(),
                cache_control: "private, max-age=3600".to_owned(),
            }),
        }
    }

    pub async fn diagnostic_logs(
        &self,
        frontend_log: String,
        include_crash_dumps: bool,
    ) -> Result<DiagnosticLogsHttpResponse, HttpRouteError> {
        let bundle = self
            .diagnostic_bundle
            .build(frontend_log, include_crash_dumps, OffsetDateTime::now_utc())
            .await
            .map_err(internal_error)?;
        Ok(DiagnosticLogsHttpResponse {
            filename: bundle.filename,
            bytes: bundle.bytes,
            slot: bundle.slot,
        })
    }

    /// `Err` while a Git write is still stopping; a leftover `index.lock` BiBCode could not
    /// delete is logged and does not block the update. Each call decides from the current
    /// writes and locks.
    pub async fn quiesce_for_update(&self) -> Result<(), String> {
        let mut services_stopped = self.services_stopped.lock().await;
        if *services_stopped {
            // The services stopped on an earlier call: only the Git writes and their leftover
            // locks are checked again.
            let writes = self.stop_git_writes().await;
            self.end_profiler_session(&writes).await;
            return writes
                .map(drop)
                .map_err(|pending| format!("{pending} Git writes had not stopped"));
        }
        // Each step is timed, so a slow stop names the step that took the time (#303).
        let mut steps = StopSteps::start("quiesce");
        // First, so a run killed while its services stop (a desktop quit bounds the stop) reads
        // as an incomplete shutdown on the next start, not as a crash.
        let profiler = self.profiler.clone();
        let _ = tokio::task::spawn_blocking(move || profiler.begin_stopping()).await;
        steps.mark("profiler-begin-stopping");
        // Outside agents' MCP calls: refused from here on, and every wait in flight ends, long
        // before the orchestration engine shuts down.
        self.mcp_control.shutdown();
        steps.mark("mcp-control");
        // Outbound webhooks: requests in flight end and stay queued for the next start, before
        // the profiler's teardown.
        self.webhooks.shutdown().await;
        steps.mark("webhooks");
        // A stopped follower resumes from its first sweep on the next start.
        self.send_requests_follower.cancel();
        steps.mark("send-requests-follower");
        // A stopped tracker resumes from its first reconciliation on the next start. Its join is
        // bounded by the database and the engine, the only things it waits on, which both run
        // until the `orchestration` step below.
        self.agent_message_tracker.cancel();
        let tracker = self
            .agent_message_tracker_task
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        if let Some(tracker) = tracker
            && let Err(error) = tracker.await
        {
            tracing::warn!(%error, "the agent message tracker ended abnormally");
        }
        steps.mark("agent-message-tracker");
        // Before the activity writer closes, so its last terminal outcomes still reach the
        // log, and before the profiler's teardown: a stopped pointer rescans on the next start.
        self.terminal_pointer.cancel();
        steps.mark("terminal-pointer");
        // After the tracker and the MCP calls, while the database is open and before the
        // profiler's teardown: every queued agent message row is written, then the writer ends.
        self.agent_message_writer.close().await;
        steps.mark("agent-message-activity");
        self.terminal_credential_revoker.cancel();
        steps.mark("terminal-credential-revoker");
        // Early, so diagnostics stop sampling before process ownership is frozen and cleaned up.
        self.process_monitor.shutdown().await;
        steps.mark("process-monitor");
        // Never waits for a disk read: the disk threads are not joined (D32).
        self.host_metrics.shutdown().await;
        steps.mark("host-metrics");
        // Waits for a running tool update, which must not be killed mid-replacement, and
        // before the profiler's teardown.
        self.server_control.shutdown_tool_updates().await;
        steps.mark("tool-updates");
        self.server_control.shutdown_capability_discovery().await;
        steps.mark("capability-discovery");
        self.preview_gateway.shutdown().await;
        steps.mark("preview-gateway");
        // Stops emulators gracefully before ownership teardown, which would only kill them.
        self.device_manager.shutdown().await;
        steps.mark("device-manager");
        // Before ownership is frozen: no launch after this point, and the open diff apps are
        // still registered as survivors, so neither cleanup ends them.
        self.diff_tool_launcher.shutdown().await;
        steps.mark("diff-tool-launcher");
        self.preview_tunnels.shutdown();
        steps.mark("preview-tunnels");
        // Before ownership is frozen: a running Antigravity usage read is stopped and its CLI
        // reaped, and no read starts after this point.
        self.provider_usage.shutdown().await;
        steps.mark("provider-usage");
        let process_ownership = self.terminal_services.freeze_process_ownership().await;
        steps.mark("freeze-process-ownership");
        self.managed_endpoint.shutdown().await;
        steps.mark("managed-endpoint");
        self.workspace.shutdown().await;
        steps.mark("workspace");
        self.status_broadcaster.shutdown().await;
        steps.mark("status-broadcaster");
        // Every running pull-request lookup ends, its forge CLI reaped, and later ones are
        // refused, before the Git writes stop and the profiler's teardown (R26).
        self.shared_pull_requests
            .shutdown_open_pull_request_lookups()
            .await;
        steps.mark("pull-request-lookups");
        self.worktree_catalog_operations.shutdown().await;
        steps.mark("worktree-catalog-operations");
        self._worktree_catalog.shutdown().await;
        steps.mark("worktree-catalog");
        self.worktree_runtime.shutdown().await;
        steps.mark("worktree-runtime");
        let mut first_error = None;
        self.worktree_removal_tasks.close_and_drain().await;
        steps.mark("worktree-removals");
        // Stops every live clone, including detached ones, and waits until each removed the
        // folder it created, before providers and terminals shut down.
        self.clone_operations.close_and_drain().await;
        steps.mark("clone-operations");
        self.provider_update_checks.shutdown().await;
        steps.mark("provider-update-checks");
        self.turn_delivery.shutdown().await;
        steps.mark("turn-delivery");
        self.upload_sweeper.shutdown().await;
        steps.mark("upload-sweeper");
        self.attachment_uploads.shutdown().await;
        steps.mark("attachment-uploads");
        self.orchestration_effects.shutdown().await;
        steps.mark("orchestration-effects");
        if let Err(error) = self.provider_runtime.shutdown().await {
            let error = bound_diagnostic_string(&error.to_string(), 160);
            tracing::warn!(%error, "provider process-owner cleanup completed with failures");
            first_error = Some(error);
        }
        steps.mark("provider-runtime");
        // After every owner above that starts Git writes (worktree, clone, turn, checkpoint
        // and provider work), and before terminal ownership cleanup and the profiler's
        // teardown: later writes are refused, and each running write is stopped and its
        // leftover `index.lock` removed (R17). On Windows, where the stop is forced, only this
        // cleanup removes the lock.
        let writes = self.stop_git_writes().await;
        if let Err(pending) = writes {
            first_error.get_or_insert_with(|| format!("{pending} Git writes had not stopped"));
        }
        steps.mark("git-writes");
        self.terminal_services
            .shutdown_with_process_ownership(process_ownership)
            .await;
        steps.mark("terminal-services");
        if let Err(error) = self.operational_logs.shutdown().await {
            tracing::warn!(%error, "failed to shut down operational logs cleanly");
            if first_error.is_none() {
                first_error = Some(error);
            }
        }
        steps.mark("operational-logs");
        self.orchestration.shutdown().await;
        steps.mark("orchestration");
        // Recorded while the profiler still runs; its own teardown below is logged only.
        steps.emit();
        *services_stopped = true;
        // Last, so the events and panics of every other service's shutdown are recorded, and a
        // crash anywhere in the shutdown still reads as a crash on the next start.
        self.end_profiler_session(&writes).await;
        steps.mark("profiler-end-session");
        match first_error {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }

    /// Stops every Git write, waiting twice, and logs each leftover lock still there.
    async fn stop_git_writes(&self) -> Result<Vec<String>, usize> {
        let mut writes = self.git_repository.stop_writes().await;
        if let Err(pending) = writes {
            tracing::error!(pending, "Git writes were still stopping at shutdown");
            writes = self.git_repository.stop_writes().await;
        }
        match &writes {
            Err(pending) => tracing::error!(
                pending,
                "Git writes were still stopping after a second wait"
            ),
            Ok(worktrees) => {
                for worktree in worktrees {
                    tracing::error!(%worktree, "a leftover index.lock could not be removed");
                }
            }
        }
        writes
    }

    /// While a write is still stopping the Profiler keeps running, so a later call can still
    /// record its end. A leftover lock ends the session as an incomplete shutdown.
    async fn end_profiler_session(&self, writes: &Result<Vec<String>, usize>) {
        match writes {
            Err(_) => {}
            Ok(worktrees) if worktrees.is_empty() => self.profiler.end_session().await,
            Ok(_) => self.profiler.shutdown().await,
        }
    }

    pub async fn shutdown(&self) {
        let _ = self.quiesce_for_update().await;
        // Releases the Profiler even when a Git write never stopped; its session then reads
        // as an incomplete shutdown on the next start.
        self.profiler.shutdown().await;
    }
}

#[derive(Clone)]
struct RuntimeEffectCallbacks {
    repositories: Repositories,
    engine: OrchestrationEngine,
    settings_root: PathBuf,
    /// Held while a revert may reopen the provider, as a delivery holds it, so a workspace being
    /// removed gets no new provider process.
    admission: WorkspaceAdmissionController,
    provider: Arc<ProviderRuntimeSupervisor>,
    terminals: ServerTerminalServices,
    workspace: WorkspaceRpc,
    preview: PreviewManager,
    preview_gateway: PreviewGateway,
    devices: crate::device::DeviceManager,
}

impl OrchestrationEffectCallbacks for RuntimeEffectCallbacks {
    fn workspace_for_thread<'a>(
        &'a self,
        thread_id: &'a str,
    ) -> BoxEffectFuture<'a, Option<PathBuf>> {
        Box::pin(async move {
            let Some(thread) = self
                .repositories
                .get_thread(thread_id.to_owned())
                .await
                .map_err(|error| error.to_string())?
            else {
                return Ok(None);
            };
            if let Some(path) = thread.worktree_path {
                return Ok(Some(process_compatible_path(PathBuf::from(path))));
            }
            Ok(self
                .repositories
                .get_project(thread.project_id)
                .await
                .map_err(|error| error.to_string())?
                .map(|project| process_compatible_path(PathBuf::from(project.workspace_root))))
        })
    }

    fn rollback_provider<'a>(
        &'a self,
        thread_id: &'a str,
        turns: i64,
        rewind_key: &'a str,
    ) -> BoxEffectFuture<'a, ProviderRewind> {
        Box::pin(async move {
            let _admission = self
                .admission
                .acquire_thread(thread_id, std::iter::empty())
                .await
                .map_err(workspace_admission_detail)?;
            rewind_thread_conversation(
                &self.provider,
                &self.engine,
                &self.settings_root,
                thread_id,
                turns,
                rewind_key,
            )
            .await
        })
    }

    fn prepare_provider_rewind<'a>(&'a self, thread_id: &'a str) -> BoxEffectFuture<'a, ()> {
        Box::pin(async move {
            let _admission = self
                .admission
                .acquire_thread(thread_id, std::iter::empty())
                .await
                .map_err(workspace_admission_detail)?;
            prepare_thread_rewind(&self.provider, &self.engine, &self.settings_root, thread_id)
                .await
        })
    }

    fn compact_provider<'a>(
        &'a self,
        compaction_id: &'a str,
        cancellation: &'a tokio_util::sync::CancellationToken,
    ) -> BoxEffectFuture<'a, ()> {
        Box::pin(async move {
            let Some(thread_id) = self
                .engine
                .thread_compaction(compaction_id)
                .await
                .map_err(|error| error.to_string())?
                .map(|row| row.thread_id)
            else {
                return Ok(());
            };
            // Held while the compaction may reopen the provider, as a delivery holds it.
            let _admission = self
                .admission
                .acquire_thread(&thread_id, std::iter::empty())
                .await
                .map_err(workspace_admission_detail)?;
            drive_thread_compaction(
                &self.provider,
                &self.engine,
                &self.settings_root,
                compaction_id,
                cancellation,
            )
            .await
        })
    }

    fn stop_provider<'a>(&'a self, thread_id: &'a str) -> BoxEffectFuture<'a, ()> {
        Box::pin(async move {
            match self
                .provider
                .handle_orchestration(OrchestrationCommand::ThreadSessionStop {
                    command_id: format!("effects:provider-stop:{}", uuid::Uuid::new_v4()),
                    thread_id: thread_id.to_owned(),
                    created_at: now_iso(),
                })
                .await
            {
                Ok(())
                | Err(
                    crate::production::provider_runtime::ProviderRuntimeError::SessionNotFound {
                        ..
                    },
                ) => Ok(()),
                Err(error) => Err(error.to_string()),
            }
        })
    }

    fn close_terminals<'a>(&'a self, thread_id: &'a str) -> BoxEffectFuture<'a, ()> {
        Box::pin(async move {
            self.terminals.close_thread_terminals(thread_id).await;
            Ok(())
        })
    }

    fn refresh_workspace<'a>(&'a self, cwd: &'a std::path::Path) -> BoxEffectFuture<'a, ()> {
        Box::pin(async move {
            self.workspace.refresh_index(cwd).await;
            Ok(())
        })
    }

    fn close_previews<'a>(&'a self, thread_id: &'a str) -> BoxEffectFuture<'a, ()> {
        Box::pin(async move {
            self.preview_gateway.close_thread(thread_id).await;
            self.preview
                .close(thread_id, None)
                .await
                .map_err(|error| error.to_string())
        })
    }

    fn close_devices<'a>(&'a self, thread_id: &'a str) -> BoxEffectFuture<'a, ()> {
        // Returns at once: a 10 s emulator stop never holds up the deletion.
        self.devices.stop_thread(thread_id);
        Box::pin(async { Ok(()) })
    }

    fn setup_script_is_running<'a>(
        &'a self,
        thread_id: &'a str,
        terminal_id: &'a str,
    ) -> BoxEffectFuture<'a, bool> {
        Box::pin(async move { Ok(self.terminals.terminal_exists(thread_id, terminal_id).await) })
    }

    fn launch_setup_script<'a>(&'a self, input: SetupScriptLaunch) -> BoxEffectFuture<'a, ()> {
        Box::pin(async move { self.terminals.launch_setup_script(input).await })
    }

    fn revert_probe(
        &self,
    ) -> Option<Box<dyn crate::production::orchestration_effects::RevertProbe + '_>> {
        Some(Box::new(
            crate::production::provider_runtime::SupervisorRevertProbe {
                supervisor: &self.provider,
                settings_root: &self.settings_root,
                engine: &self.engine,
            },
        ))
    }
}

#[derive(Clone)]
struct ProjectionAssetContext {
    repositories: Repositories,
}

impl AssetContextResolver for ProjectionAssetContext {
    fn resolve_workspace_root<'a>(
        &'a self,
        thread_id: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<Option<PathBuf>, String>> + Send + 'a>> {
        Box::pin(async move {
            let Some(thread) = self
                .repositories
                .get_thread(thread_id.to_owned())
                .await
                .map_err(|error| error.to_string())?
            else {
                return Ok(None);
            };
            if let Some(worktree) = thread.worktree_path {
                return Ok(Some(process_compatible_path(PathBuf::from(worktree))));
            }
            Ok(self
                .repositories
                .get_project(thread.project_id)
                .await
                .map_err(|error| error.to_string())?
                .map(|project| process_compatible_path(PathBuf::from(project.workspace_root))))
        })
    }
}

struct GitReviewBackend;

const MAX_UNTRACKED_REVIEW_FILES: usize = 500;
const MAX_UNTRACKED_REVIEW_FILE_BYTES: u64 = 4 * 1024 * 1024;
const MAX_UNTRACKED_REVIEW_TOTAL_BYTES: u64 = 32 * 1024 * 1024;
/// Gives `messaging` its terminal pointer and `outcomes`, then starts the pointer task with that
/// same service, which it returns for every other caller. A sink added to the returned service
/// afterwards would miss the pointer's copy, so the sink goes in here.
pub(crate) fn start_terminal_messaging(
    messaging: crate::agent_messaging::AgentMessaging,
    pointer: &crate::agent_messaging::pointer::TerminalPointer,
    outcomes: Option<crate::agent_messaging::OutcomeSink>,
    shutdown: CancellationToken,
) -> crate::agent_messaging::AgentMessaging {
    let mut messaging = messaging.with_terminals(pointer.clone());
    if let Some(outcomes) = outcomes {
        messaging = messaging.with_outcomes(outcomes);
    }
    pointer.start(messaging.clone(), shutdown);
    messaging
}

/// Each review preview source is bounded like a Git Manager commit diff.
pub(super) const MAX_REVIEW_SOURCE_DIFF_BYTES: usize =
    crate::git::manager::graph::MAX_REASONABLE_DIFF_SIZE;

/// Keeps a diff within `limit`, cut at the last complete file. A diff that was
/// captured incompletely is always treated as truncated.
fn bound_review_diff(diff: String, limit: usize, captured_truncated: bool) -> (String, bool) {
    if !captured_truncated && diff.len() <= limit {
        return (diff, false);
    }
    let mut end = limit.min(diff.len());
    while !diff.is_char_boundary(end) {
        end -= 1;
    }
    let cut = diff[..end]
        .rfind("\ndiff --git ")
        .map_or(0, |index| index + 1);
    (diff[..cut].to_owned(), true)
}

/// Reads at most `limit` bytes plus one probe byte, so an oversized diff stops
/// the capture at once instead of being read to the end.
async fn capture_review_diff<R: tokio::io::AsyncRead + Unpin>(
    reader: R,
    limit: usize,
) -> std::io::Result<(String, bool)> {
    let mut bytes = Vec::new();
    reader
        .take(limit.saturating_add(1) as u64)
        .read_to_end(&mut bytes)
        .await?;
    let truncated = bytes.len() > limit;
    bytes.truncate(limit);
    Ok(bound_review_diff(
        String::from_utf8_lossy(&bytes).into_owned(),
        limit,
        truncated,
    ))
}

impl ReviewBackend for GitReviewBackend {
    fn get_diff_preview<'a>(
        &'a self,
        input: &'a ReviewDiffPreviewInput,
    ) -> Pin<
        Box<dyn Future<Output = Result<Option<ReviewDiffPreviewResult>, ReviewError>> + Send + 'a>,
    > {
        Box::pin(async move {
            let cancellation = CancellationToken::new();
            let status = GitRepository::default()
                .local_status(Path::new(&input.cwd), &cancellation)
                .await
                .map_err(|error| ReviewError::Backend(error.to_string()))?;
            if !status.is_repo {
                return Ok(Some(ReviewDiffPreviewResult {
                    cwd: input.cwd.clone(),
                    generated_at: now_millis(),
                    sources: Vec::new(),
                }));
            }

            crate::review::validate_review_diff_options(
                input.base_ref.as_deref(),
                input.context_lines,
            )?;
            let options = ReviewDiffOptions {
                ignore_whitespace: input.ignore_whitespace.unwrap_or(false),
                context_lines: input.context_lines,
            };
            let tracked_worktree =
                run_review_diff(&input.cwd, review_diff_args(options, &["HEAD"], true)).await?;
            let untracked = if tracked_worktree.truncated {
                BoundedReviewDiff::empty()
            } else {
                untracked_review_diff(
                    &input.cwd,
                    MAX_REVIEW_SOURCE_DIFF_BYTES.saturating_sub(tracked_worktree.diff.len() + 1),
                )
                .await?
            };
            let (working_tree_diff, working_tree_truncated) = bound_review_diff(
                join_review_diffs(&tracked_worktree.diff, &untracked.diff),
                MAX_REVIEW_SOURCE_DIFF_BYTES,
                false,
            );

            let base_ref = input.base_ref.clone().or(status.default_ref_name);
            let branch_diff = match (&base_ref, &status.ref_name) {
                (Some(base_ref), Some(_)) => {
                    let range = format!("{base_ref}...HEAD");
                    run_review_diff(&input.cwd, review_diff_args(options, &[&range], false)).await?
                }
                _ => BoundedReviewDiff::empty(),
            };
            let sources = vec![
                ReviewSource {
                    context_lines: options.context_lines,
                    ..review_source(
                        "working-tree",
                        "working-tree",
                        "Dirty worktree",
                        Some("HEAD".to_owned()),
                        None,
                        working_tree_diff,
                        tracked_worktree.truncated || untracked.truncated || working_tree_truncated,
                    )
                },
                ReviewSource {
                    context_lines: options.context_lines,
                    ..review_source(
                        "branch-range",
                        "branch-range",
                        base_ref.as_ref().map_or_else(
                            || "Against base branch".to_owned(),
                            |base| format!("Against {base}"),
                        ),
                        base_ref,
                        Some(status.ref_name.unwrap_or_else(|| "HEAD".to_owned())),
                        branch_diff.diff,
                        branch_diff.truncated,
                    )
                },
            ];
            Ok(Some(ReviewDiffPreviewResult {
                cwd: input.cwd.clone(),
                generated_at: now_millis(),
                sources,
            }))
        })
    }

    fn read_file_version<'a>(
        &'a self,
        input: &'a ReviewReadFileVersionInput,
        cancellation: &'a CancellationToken,
    ) -> crate::review::ReviewFileVersionFuture<'a> {
        Box::pin(async move {
            let root = Path::new(&input.cwd);
            match &input.version {
                ReviewFileVersionRequest::Blob { oid } => {
                    read_review_blob(root, oid, cancellation).await
                }
                ReviewFileVersionRequest::Worktree { path, expected_oid } => {
                    // The patch names files from the repository's top, also for a project in
                    // a subdirectory of it.
                    let top = review_repository_top(root, cancellation).await?;
                    read_review_worktree_file(&top, path, expected_oid, cancellation).await
                }
            }
        })
    }
}

/// A review version read waits at most this long for Git.
const REVIEW_VERSION_GIT_TIMEOUT: Duration = Duration::from_secs(30);
/// `<oid> SP <type> SP <size> LF` for a 64-digit ID and a 20-digit size, with room to spare.
const REVIEW_BLOB_HEADER_LIMIT: usize = 128;

fn review_version_git(
    root: &Path,
    operation: &str,
    args: &[&str],
    stdin: Vec<u8>,
    max_output_bytes: usize,
) -> crate::git::ProcessRequest {
    let mut env = crate::git::git_read_environment();
    // A partial clone must never fetch a missing object from the network for a read.
    env.push(("GIT_NO_LAZY_FETCH".into(), "1".into()));
    crate::git::ProcessRequest {
        operation: operation.to_owned(),
        command: PathBuf::from("git"),
        args: args.iter().map(std::ffi::OsString::from).collect(),
        cwd: root.to_path_buf(),
        env,
        stdin: Some(stdin),
        timeout: REVIEW_VERSION_GIT_TIMEOUT,
        max_output_bytes,
        output_policy: crate::git::OutputPolicy::Error,
        append_truncation_marker: false,
        allow_non_zero_exit: false,
    }
}

fn review_version_error(error: crate::git::ProcessError) -> ReviewError {
    ReviewError::Backend(error.to_string())
}

/// The top of the repository `cwd` is in: where `git diff` starts the paths it prints.
async fn review_repository_top(
    cwd: &Path,
    cancellation: &CancellationToken,
) -> Result<PathBuf, ReviewError> {
    let output = crate::git::ProcessRunner
        .run_bytes(
            review_version_git(
                cwd,
                "Review.readFileVersion.top",
                &["rev-parse", "--show-toplevel"],
                Vec::new(),
                64 * 1024,
            ),
            cancellation,
        )
        .await
        .map_err(review_version_error)?;
    let top = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if top.is_empty() {
        return Err(ReviewError::Backend(
            "git rev-parse printed no repository top".to_owned(),
        ));
    }
    Ok(PathBuf::from(top))
}

/// Reads a blob by its full object ID with one `git cat-file --batch`. No filter or text
/// conversion applies, and nothing touches the working tree.
async fn read_review_blob(
    root: &Path,
    oid: &str,
    cancellation: &CancellationToken,
) -> Result<ReviewFileVersion, ReviewError> {
    let limit = MAX_REVIEW_SOURCE_DIFF_BYTES;
    let read = crate::git::ProcessRunner
        .run_bytes(
            review_version_git(
                root,
                "Review.readFileVersion.blob",
                &["cat-file", "--batch"],
                format!("{oid}\n").into_bytes(),
                limit + REVIEW_BLOB_HEADER_LIMIT,
            ),
            cancellation,
        )
        .await;
    let output = match read {
        Ok(output) => output.stdout,
        // Past the cap, a second, tiny read says what the object is and how large.
        Err(crate::git::ProcessError::OutputLimit { .. }) => {
            let check = crate::git::ProcessRunner
                .run_bytes(
                    review_version_git(
                        root,
                        "Review.readFileVersion.blobCheck",
                        &["cat-file", "--batch-check"],
                        format!("{oid}\n").into_bytes(),
                        REVIEW_BLOB_HEADER_LIMIT,
                    ),
                    cancellation,
                )
                .await
                .map_err(review_version_error)?;
            return Ok(match parse_review_blob_header(&check.stdout) {
                ReviewBlobHeader::Object {
                    kind: "blob", size, ..
                } => review_unavailable(ReviewFileVersionUnavailable::TooLarge, Some(size)),
                ReviewBlobHeader::Object { size, .. } => {
                    review_unavailable(ReviewFileVersionUnavailable::NotAFile, Some(size))
                }
                ReviewBlobHeader::Missing => {
                    review_unavailable(ReviewFileVersionUnavailable::Missing, None)
                }
            });
        }
        Err(error) => return Err(review_version_error(error)),
    };
    match parse_review_blob_header(&output) {
        ReviewBlobHeader::Missing => Ok(review_unavailable(
            ReviewFileVersionUnavailable::Missing,
            None,
        )),
        ReviewBlobHeader::Object { kind, size, .. } if kind != "blob" => Ok(review_unavailable(
            ReviewFileVersionUnavailable::NotAFile,
            Some(size),
        )),
        ReviewBlobHeader::Object { size, .. }
            if usize::try_from(size).map_or(true, |size| size > limit) =>
        {
            Ok(review_unavailable(
                ReviewFileVersionUnavailable::TooLarge,
                Some(size),
            ))
        }
        ReviewBlobHeader::Object {
            size,
            header_length,
            ..
        } => {
            let end = header_length + usize::try_from(size).unwrap_or(usize::MAX);
            let contents = output.get(header_length..end).ok_or_else(|| {
                ReviewError::Backend("git cat-file returned a short object".to_owned())
            })?;
            Ok(review_text(contents, size))
        }
    }
}

enum ReviewBlobHeader<'a> {
    Missing,
    Object {
        kind: &'a str,
        size: u64,
        /// The header line's length, its newline included.
        header_length: usize,
    },
}

/// Parses `cat-file --batch` output's first line. Anything that is not an object header is
/// read as missing, as Git prints `<oid> missing` for an unknown ID.
fn parse_review_blob_header(output: &[u8]) -> ReviewBlobHeader<'_> {
    let Some(newline) = output.iter().position(|byte| *byte == b'\n') else {
        return ReviewBlobHeader::Missing;
    };
    let Ok(line) = std::str::from_utf8(&output[..newline]) else {
        return ReviewBlobHeader::Missing;
    };
    let mut fields = line.split(' ');
    match (fields.next(), fields.next(), fields.next(), fields.next()) {
        (Some(_), Some(kind), Some(size), None) => match size.parse::<u64>() {
            Ok(size) => ReviewBlobHeader::Object {
                kind,
                size,
                header_length: newline + 1,
            },
            Err(_) => ReviewBlobHeader::Missing,
        },
        _ => ReviewBlobHeader::Missing,
    }
}

fn review_unavailable(
    reason: ReviewFileVersionUnavailable,
    byte_length: Option<u64>,
) -> ReviewFileVersion {
    ReviewFileVersion::Unavailable {
        reason,
        byte_length,
    }
}

/// Text decoded the way the patch is: lossy UTF-8. A NUL byte marks a binary file.
fn review_text(contents: &[u8], byte_length: u64) -> ReviewFileVersion {
    if contents.contains(&0) {
        return review_unavailable(ReviewFileVersionUnavailable::Binary, Some(byte_length));
    }
    ReviewFileVersion::Text {
        contents: String::from_utf8_lossy(contents).into_owned(),
        byte_length,
    }
}

/// Reads the working-tree file the patch named, and checks it still has that content: its
/// bytes are hashed by `git hash-object --stdin --path=<path>`, which applies the path's clean
/// filters and end-of-line rules as `git diff` did when it printed the ID.
async fn read_review_worktree_file(
    root: &Path,
    relative_path: &str,
    expected_oid: &str,
    cancellation: &CancellationToken,
) -> Result<ReviewFileVersion, ReviewError> {
    use crate::workspace::{
        WorkspaceError,
        paths::{canonical_existing_within, resolve_relative},
    };

    let limit = MAX_REVIEW_SOURCE_DIFF_BYTES;
    let refused = |error: WorkspaceError| ReviewError::InvalidRequest(error.to_string());
    let (target, normalized) = resolve_relative(root, relative_path).map_err(refused)?;
    match canonical_existing_within(root, &target).await {
        Ok(_) => {}
        Err(WorkspaceError::Operation { source, .. })
            if source.kind() == std::io::ErrorKind::NotFound =>
        {
            return Ok(review_unavailable(
                ReviewFileVersionUnavailable::Missing,
                None,
            ));
        }
        Err(error @ WorkspaceError::ResolvedPathOutsideRoot { .. }) => return Err(refused(error)),
        Err(error) => return Err(ReviewError::Backend(error.to_string())),
    }
    // The path itself, not what it points at: a symlink, a directory or a submodule has no
    // text of its own to compare.
    let metadata = tokio::fs::symlink_metadata(&target)
        .await
        .map_err(|error| ReviewError::Backend(error.to_string()))?;
    if !metadata.file_type().is_file() {
        return Ok(review_unavailable(
            ReviewFileVersionUnavailable::NotAFile,
            None,
        ));
    }
    if usize::try_from(metadata.len()).map_or(true, |length| length > limit) {
        return Ok(review_unavailable(
            ReviewFileVersionUnavailable::TooLarge,
            Some(metadata.len()),
        ));
    }
    let mut bytes = Vec::new();
    tokio::fs::File::open(&target)
        .await
        .map_err(|error| ReviewError::Backend(error.to_string()))?
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|error| ReviewError::Backend(error.to_string()))?;
    if bytes.len() > limit {
        return Ok(review_unavailable(
            ReviewFileVersionUnavailable::TooLarge,
            Some(bytes.len() as u64),
        ));
    }
    let path_argument = format!("--path={normalized}");
    let hashed = crate::git::ProcessRunner
        .run_bytes(
            review_version_git(
                root,
                "Review.readFileVersion.hash",
                &["hash-object", "--stdin", &path_argument],
                bytes.clone(),
                REVIEW_BLOB_HEADER_LIMIT,
            ),
            cancellation,
        )
        .await
        .map_err(review_version_error)?;
    if String::from_utf8_lossy(&hashed.stdout).trim() != expected_oid {
        return Ok(review_unavailable(
            ReviewFileVersionUnavailable::Changed,
            Some(bytes.len() as u64),
        ));
    }
    Ok(review_text(&bytes, bytes.len() as u64))
}

/// One review preview source, bounded at the patch cap; `truncated` says later files were dropped.
pub(super) struct BoundedReviewDiff {
    pub(super) diff: String,
    pub(super) truncated: bool,
    /// Whether Git exited successfully. A run the runner stopped at the cap is truncated, not
    /// successful.
    pub(super) succeeded: bool,
    /// Git's exit code, when it exited rather than died of a signal.
    pub(super) exit_code: Option<i32>,
}

impl BoundedReviewDiff {
    fn empty() -> Self {
        Self {
            diff: String::new(),
            truncated: false,
            succeeded: true,
            exit_code: Some(0),
        }
    }
}

/// The diff options a review or turn patch shares.
#[derive(Clone, Copy, Debug, Default)]
pub(super) struct ReviewDiffOptions {
    pub(super) ignore_whitespace: bool,
    /// `-U<N>`, already checked to be at most `MAX_REVIEW_CONTEXT_LINES`.
    pub(super) context_lines: Option<u8>,
}

/// `git diff` arguments for a review or turn patch. `--full-index` prints whole object IDs, so
/// a client can read either side of a file by its blob ID. `pathspec_separator` ends the
/// revisions with `--`.
pub(super) fn review_diff_args(
    options: ReviewDiffOptions,
    revisions: &[&str],
    pathspec_separator: bool,
) -> Vec<String> {
    let mut args = vec![
        "diff".to_owned(),
        "--no-ext-diff".to_owned(),
        "--patch".to_owned(),
        "--minimal".to_owned(),
        "--full-index".to_owned(),
    ];
    if options.ignore_whitespace {
        args.push("--ignore-all-space".to_owned());
    }
    if let Some(lines) = options.context_lines {
        args.push(format!("-U{lines}"));
    }
    args.extend(revisions.iter().map(|revision| (*revision).to_owned()));
    if pathspec_separator {
        args.push("--".to_owned());
    }
    args
}

/// A review Git command that `posix_spawn` can start: a bare `git` with the isolated PATH
/// would fork the whole server for every review diff (#85).
fn review_git(build: impl Fn(&mut Command)) -> crate::process::SpawnPlan {
    crate::process::SpawnPlan::new(Path::new("git"), |program| {
        let mut command = Command::new(program);
        configure_background_command(&mut command);
        // The shared policy: no system textconv, filter, fsmonitor or hook, and no prompt.
        command.envs(crate::git::git_read_environment());
        build(&mut command);
        crate::process::isolate_appimage_environment(&mut command);
        command
    })
}

async fn spawn_review_git(
    plan: crate::process::SpawnPlan,
) -> std::io::Result<tokio::process::Child> {
    plan.start(
        |mut command| std::future::ready(command.spawn()),
        |error| Some(error),
    )
    .await
}

/// Runs a review or turn `git diff` and keeps at most the patch cap of its output.
///
/// Dropping the future kills Git (`kill_on_drop`) and reports nothing: the request was
/// cancelled.
pub(super) async fn run_review_diff(
    cwd: &str,
    args: Vec<String>,
) -> Result<BoundedReviewDiff, ReviewError> {
    run_review_diff_bounded(cwd, args, MAX_REVIEW_SOURCE_DIFF_BYTES).await
}

async fn run_review_diff_bounded(
    cwd: &str,
    args: Vec<String>,
    limit: usize,
) -> Result<BoundedReviewDiff, ReviewError> {
    let mut child = spawn_review_git(review_git(|command| {
        command
            .args(["-C", cwd])
            .args(crate::git::CANONICAL_DIFF_CONFIG)
            .args(&args)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true);
    }))
    .await
    .map_err(|error| ReviewError::Backend(error.to_string()))?;
    let started = std::time::Instant::now();
    let stdout = child.stdout.take().expect("piped git stdout");
    let captured = capture_review_diff(stdout, limit).await;
    settle_review_git(child, started, captured).await
}

/// Reaps a review Git child once its output is captured, and reports its exit.
///
/// The runner stops Git itself when the capture reached the cap or failed. That kill is a
/// requested stop, so the Profiler does not read its SIGKILL as a crash.
async fn settle_review_git(
    mut child: tokio::process::Child,
    started: std::time::Instant,
    captured: std::io::Result<(String, bool)>,
) -> Result<BoundedReviewDiff, ReviewError> {
    use crate::diagnostics::profiler::exits;

    let pid = child.id();
    let requested = !matches!(&captured, Ok((_, false)));
    if requested {
        // Stop git once the capture is complete or failed; `wait` reaps it.
        let _ = child.start_kill();
    }
    let status = child
        .wait()
        .await
        .map_err(|error| ReviewError::Backend(error.to_string()))?;
    if let Some(pid) = pid
        && exits::watching()
    {
        exits::report_exit(
            exits::Watch::Signals,
            &exits::Exited {
                kind: "command",
                label: "git",
                exe: "git",
                pid,
                started,
            },
            &status,
            requested,
        );
    }
    let (diff, truncated) = captured.map_err(|error| ReviewError::Backend(error.to_string()))?;
    let succeeded = status.success();
    Ok(BoundedReviewDiff {
        diff: if succeeded || truncated {
            diff
        } else {
            String::new()
        },
        truncated,
        succeeded,
        exit_code: status.code(),
    })
}

fn join_review_diffs(left: &str, right: &str) -> String {
    [left.trim_end(), right.trim_end()]
        .into_iter()
        .filter(|diff| !diff.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

fn review_source(
    id: &str,
    kind: &str,
    title: impl Into<String>,
    base_ref: Option<String>,
    head_ref: Option<String>,
    diff: String,
    truncated: bool,
) -> ReviewSource {
    let diff_hash = sha256_hex(diff.as_bytes());
    ReviewSource {
        id: id.to_owned(),
        kind: kind.to_owned(),
        title: title.into(),
        base_ref,
        head_ref,
        diff,
        diff_hash,
        truncated,
        context_lines: None,
    }
}

async fn untracked_review_diff(cwd: &str, limit: usize) -> Result<BoundedReviewDiff, ReviewError> {
    let output = spawn_review_git(review_git(|command| {
        command
            .args(["-C", cwd])
            .args([
                "-c",
                "core.quotePath=false",
                "ls-files",
                "-z",
                "--others",
                "--exclude-standard",
            ])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
    }))
    .await
    .map_err(|error| ReviewError::Backend(error.to_string()))?
    .wait_with_output()
    .await
    .map_err(|error| ReviewError::Backend(error.to_string()))?;
    if !output.status.success() {
        return Err(ReviewError::Backend(
            String::from_utf8_lossy(&output.stderr).trim().to_owned(),
        ));
    }

    let root = PathBuf::from(cwd);
    let mut total_bytes = 0_u64;
    let mut diffs = Vec::new();
    let mut truncated = false;
    let mut patch_bytes = 0_usize;
    for path in output
        .stdout
        .split(|byte| *byte == 0)
        .filter(|path| !path.is_empty())
        .take(MAX_UNTRACKED_REVIEW_FILES)
    {
        if patch_bytes >= limit {
            truncated = true;
            break;
        }
        let path = String::from_utf8_lossy(path).into_owned();
        let absolute = root.join(&path);
        let metadata = tokio::fs::symlink_metadata(&absolute)
            .await
            .map_err(|error| ReviewError::Backend(error.to_string()))?;
        if !metadata.file_type().is_file() {
            continue;
        }
        if metadata.len() > MAX_UNTRACKED_REVIEW_FILE_BYTES
            || total_bytes.saturating_add(metadata.len()) > MAX_UNTRACKED_REVIEW_TOTAL_BYTES
        {
            let marker = binary_untracked_diff(&path);
            let bytes = marker.len() + usize::from(!diffs.is_empty());
            if patch_bytes.saturating_add(bytes) > limit {
                truncated = true;
                break;
            }
            patch_bytes += bytes;
            diffs.push(marker);
            truncated = true;
            continue;
        }
        let file = tokio::fs::File::open(&absolute)
            .await
            .map_err(|error| ReviewError::Backend(error.to_string()))?;
        let remaining = limit.saturating_sub(patch_bytes);
        let mut contents = Vec::new();
        file.take(remaining.saturating_add(1) as u64)
            .read_to_end(&mut contents)
            .await
            .map_err(|error| ReviewError::Backend(error.to_string()))?;
        if contents.len() > remaining {
            truncated = true;
            break;
        }
        total_bytes = total_bytes.saturating_add(contents.len() as u64);
        let diff = if contents.contains(&0) {
            binary_untracked_diff(&path)
        } else {
            text_untracked_diff(&path, &String::from_utf8_lossy(&contents))
        };
        if patch_bytes.saturating_add(diff.len() + usize::from(!diffs.is_empty())) > limit {
            truncated = true;
            break;
        }
        patch_bytes += diff.len() + usize::from(!diffs.is_empty());
        diffs.push(diff);
    }
    Ok(BoundedReviewDiff {
        diff: diffs.join("\n"),
        truncated,
        succeeded: true,
        exit_code: Some(0),
    })
}

fn binary_untracked_diff(path: &str) -> String {
    format!(
        "diff --git a/{path} b/{path}\nnew file mode 100644\nBinary files /dev/null and b/{path} differ\n"
    )
}

fn text_untracked_diff(path: &str, contents: &str) -> String {
    let line_count = contents.lines().count();
    let mut diff = format!(
        "diff --git a/{path} b/{path}\nnew file mode 100644\n--- /dev/null\n+++ b/{path}\n@@ -0,0 +1,{line_count} @@\n"
    );
    for line in contents.split_inclusive('\n') {
        diff.push('+');
        diff.push_str(line);
    }
    if !contents.is_empty() && !contents.ends_with('\n') {
        diff.push('\n');
        diff.push_str("\\ No newline at end of file\n");
    }
    diff
}

fn bad_request(error: impl std::fmt::Display) -> HttpRouteError {
    HttpRouteError::new(
        StatusCode::BAD_REQUEST,
        json!({
            "_tag": "EnvironmentHttpBadRequestError",
            "message": error.to_string(),
        }),
    )
}

fn production_provider_terminal_observer_factories() -> ProviderTerminalObserverFactories {
    ProviderTerminalObserverFactories {
        codex: Some(Arc::new(CodexTerminalObserverFactory::system())),
        claude: Some(Arc::new(ClaudeTerminalObserverFactory::system())),
        opencode: Some(Arc::new(OpenCodeTerminalObserverFactory::system())),
    }
}

fn internal_error(error: impl std::fmt::Display) -> HttpRouteError {
    HttpRouteError::new(
        StatusCode::INTERNAL_SERVER_ERROR,
        json!({
            "_tag": "EnvironmentHttpInternalServerError",
            "message": error.to_string(),
        }),
    )
}

fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}

fn now_iso() -> String {
    crate::persistence::now_timestamp()
}

const FALLBACK_FAVICON: &str = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="8" fill="#171717"/><path d="M17 19h30v8H36v22h-8V27H17z" fill="#fafafa"/></svg>"##;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        ServerMessage, ServerRuntime,
        activity::{
            ActivityCapabilities, ActivityLifecycle, ActivityProjection, ActivityScopeRef,
            ActivityScopeSeed, ProviderActivityMutation,
        },
        assets::{AssetIssueRequest, AssetResource},
        orchestration::{TurnDeliveryState, TurnDeliveryTransition},
        persistence::run_migrations,
        terminal::{TerminalEvent, TerminalLaunchCommand, TerminalOpenInput},
    };
    use axum::http::{HeaderMap, Uri};
    use futures_util::SinkExt;
    use tempfile::TempDir;
    use tokio::time::timeout;
    use tokio_tungstenite::{connect_async, tungstenite::Message};

    use crate::test_support::hermetic_providers;
    use crate::test_support::websocket_frames::next_frame_past_heartbeat;

    fn route_context() -> RouteContext {
        RouteContext {
            headers: HeaderMap::new(),
            uri: Uri::from_static("/test"),
            origin: crate::RequestOrigin::direct("http://127.0.0.1:43123"),
            cancellation: CancellationToken::new(),
        }
    }

    #[test]
    fn production_terminal_factories_enable_supported_observation() {
        let factories = production_provider_terminal_observer_factories();

        assert!(
            factories.codex.is_some(),
            "production must install the Codex terminal observer factory"
        );
        assert!(
            factories.claude.is_some(),
            "production must install the Claude terminal observer factory"
        );
        assert!(
            factories.opencode.is_some(),
            "production must install the OpenCode terminal observer factory"
        );
    }

    #[tokio::test]
    async fn the_server_repository_reads_the_host_observation_it_is_constructed_with() {
        struct WorktreeSettings;

        impl crate::git::WorktreeBaseDirectoryProvider for WorktreeSettings {
            fn worktree_base_directory<'a>(
                &'a self,
            ) -> crate::git::BoxWorktreeBaseDirectoryFuture<'a> {
                Box::pin(async { None })
            }
        }

        let checkout = TempDir::new().expect("temporary Git repository");
        for args in [
            &["init", "--quiet", "-b", "main"][..],
            &["config", "core.fsmonitor", "false"],
            &[
                "remote",
                "add",
                "origin",
                "https://git.acme.example/team/repo.git",
            ],
        ] {
            let output = std::process::Command::new("git")
                .args(args)
                .current_dir(checkout.path())
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .env("GIT_TERMINAL_PROMPT", "0")
                .output()
                .expect("Git fixture command starts");
            assert!(
                output.status.success(),
                "Git {args:?} failed: {}",
                String::from_utf8_lossy(&output.stderr)
            );
        }
        let hosts = Arc::new(crate::source_control::ProviderHosts::default());
        let repository =
            GitRepository::with_worktree_settings(Arc::new(WorktreeSettings), hosts.clone());
        let cancellation = CancellationToken::new();
        let before = repository
            .status(checkout.path(), &cancellation)
            .await
            .expect("status before recording the host");
        assert!(before.local.is_repo);
        assert!(before.local.has_primary_remote);
        assert_eq!(before.local.source_control_provider, None);

        hosts.record(
            "git.acme.example",
            crate::source_control::ProviderKind::Gitlab,
        );

        let after = repository
            .status(checkout.path(), &cancellation)
            .await
            .expect("status after recording the host");
        assert_eq!(
            after.local.source_control_provider,
            Some(crate::git::SourceControlProviderInfo {
                kind: crate::git::ProviderKind::Gitlab,
                name: "GitLab".to_owned(),
                base_url: "https://git.acme.example".to_owned(),
            }),
            "status must read the supplied host observation after it changes"
        );
    }

    #[tokio::test]
    async fn pull_request_services_keep_the_host_observation_they_are_constructed_with() {
        let state = TempDir::new().expect("temporary state directory");
        let database = Database::open_in_memory().await.expect("database");
        let hosts = Arc::new(crate::source_control::ProviderHosts::default());
        assert_eq!(Arc::strong_count(&hosts), 1);

        let services = PullRequestsRpcServices::with_dependencies(
            state.path().to_path_buf(),
            Repositories::new(database),
            hosts.clone(),
        );

        assert_eq!(
            Arc::strong_count(&hosts),
            2,
            "the constructed services must retain the supplied host observation, not a private one"
        );
        drop(services);
        assert_eq!(
            Arc::strong_count(&hosts),
            1,
            "dropping the services must release their shared host observation"
        );
    }

    #[tokio::test]
    async fn provider_lifecycle_and_delivery_events_do_not_trigger_git_status_reads() {
        let _native_watcher_permit = crate::git::acquire_native_watcher_test_permit().await;
        const NOW: &str = "2026-08-22T00:00:00Z";
        let state = TempDir::new().expect("temporary state directory");
        let repository = TempDir::new().expect("temporary Git repository");
        let git = if cfg!(windows) { "git.exe" } else { "git" };
        let initialized = std::process::Command::new(git)
            .args(["init", "--quiet", "-b", "main"])
            .current_dir(repository.path())
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_TERMINAL_PROMPT", "0")
            .output()
            .expect("Git fixture command starts");
        assert!(
            initialized.status.success(),
            "Git fixture initialization failed: {}",
            String::from_utf8_lossy(&initialized.stderr)
        );
        let config = ServerConfig::new(state.path())
            .with_bind("127.0.0.1", 0)
            .with_unsafe_no_auth();
        hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
        let database = Database::open_in_memory().await.expect("database");
        database
            .call(|connection| {
                run_migrations(connection, None)?;
                Ok(())
            })
            .await
            .expect("migrations");
        let runtime = ProductionRuntime::start(
            &config,
            database.clone(),
            AuthService::new(&config, vec![7_u8; 32]),
            vec![9_u8; 32],
            Arc::new(crate::diagnostics::NotApplicableUiProcessObserver),
        )
        .await
        .expect("production runtime start");
        runtime
            .orchestration
            .dispatch(
                serde_json::from_value(json!({
                    "type":"project.create",
                    "commandId":"provider-no-git-project",
                    "projectId":"provider-no-git-project",
                    "title":"Provider no-Git trigger",
                    "workspaceRoot":repository.path(),
                    "defaultModelSelection":null,
                    "createdAt":NOW,
                }))
                .expect("project command"),
            )
            .await
            .expect("project created");
        let thread_id = runtime
            .orchestration
            .repositories()
            .list_threads_by_project("provider-no-git-project".to_owned())
            .await
            .expect("project threads")
            .into_iter()
            .find(|thread| thread.kind == "default")
            .expect("default thread")
            .thread_id;
        let delivery_thread_id = thread_id.clone();
        database
            .call(move |connection| {
                connection.execute(
                    "INSERT INTO orchestration_command_receipts (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, error, payload_digest) VALUES (?, 'thread', ?, ?, 0, 'accepted', NULL, NULL)",
                    rusqlite::params!["provider-no-git-delivery", delivery_thread_id, NOW],
                )?;
                connection.execute(
                    "INSERT INTO provider_turn_outbox (command_id, thread_id, message_id, provider_instance_id, provider_kind, provider_session_id, delivery_key, payload_json, state, attempts, last_error, created_at, updated_at) VALUES ('provider-no-git-delivery', ?, 'provider-no-git-message', 'codex', 'codex', NULL, 'provider-no-git-key', '{}', 'sending', 1, NULL, ?, ?)",
                    rusqlite::params![delivery_thread_id, NOW, NOW],
                )?;
                Ok(())
            })
            .await
            .expect("delivery fixture");
        runtime
            .orchestration
            .dispatch(
                serde_json::from_value(json!({
                    "type":"thread.message.assistant.delta",
                    "commandId":"provider-no-git-assistant-seed",
                    "threadId":thread_id,
                    "messageId":"provider-no-git-assistant-message",
                    "delta":"working",
                    "turnId":null,
                    "createdAt":NOW,
                }))
                .expect("assistant seed command"),
            )
            .await
            .expect("assistant seed");

        let cancellation = CancellationToken::new();
        let mut status = runtime
            .status_broadcaster
            .subscribe(repository.path().to_path_buf(), cancellation.clone())
            .await
            .expect("status subscription");
        assert!(matches!(
            status.recv().await,
            Some(crate::git::VcsStatusStreamEvent::Snapshot { .. })
        ));
        let baseline = runtime
            .status_broadcaster
            .physical_local_read_count_for_test(repository.path())
            .await;
        assert_eq!(baseline, 1);
        let event_baseline = runtime
            .orchestration
            .read_events(0)
            .await
            .expect("baseline events")
            .last()
            .map_or(0, |event| event.sequence);

        runtime
            .orchestration
            .dispatch(
                serde_json::from_value(json!({
                    "type":"thread.message.assistant.complete",
                    "commandId":"provider-no-git-assistant",
                    "threadId":thread_id,
                    "messageId":"provider-no-git-assistant-message",
                    "turnId":null,
                    "createdAt":NOW,
                }))
                .expect("assistant completion command"),
            )
            .await
            .expect("assistant completion");
        runtime
            .orchestration
            .dispatch(
                serde_json::from_value(json!({
                    "type":"thread.session.set",
                    "commandId":"provider-no-git-session",
                    "threadId":thread_id,
                    "session":{
                        "threadId":thread_id,
                        "status":"idle",
                        "providerName":"codex",
                        "providerInstanceId":"codex",
                        "runtimeMode":"full-access",
                        "activeTurnId":null,
                        "lastError":null,
                        "lastErrorClass":null,
                        "updatedAt":NOW
                    },
                    "createdAt":NOW,
                }))
                .expect("provider completion command"),
            )
            .await
            .expect("provider completion");
        assert!(
            runtime
                .orchestration
                .transition_turn_delivery(TurnDeliveryTransition {
                    turn_id: None,
                    command_id: "provider-no-git-delivery".to_owned(),
                    expected_states: vec![TurnDeliveryState::Sending],
                    expected_attempt: 1,
                    next_state: TurnDeliveryState::Failed,
                    detail: Some("provider rejected delivery".to_owned()),
                    updated_at: NOW.to_owned(),
                })
                .await
                .expect("delivery failure transition")
        );
        let events = runtime
            .orchestration
            .read_events(event_baseline)
            .await
            .expect("provider lifecycle events");
        for (event_type, command_id) in [
            ("thread.message-sent", "provider-no-git-assistant"),
            ("thread.session-set", "provider-no-git-session"),
            (
                "thread.turn-delivery-updated",
                "server:turn-delivery:provider-no-git-delivery",
            ),
        ] {
            assert!(events.iter().any(|event| {
                event.event.event_type == event_type
                    && event.event.command_id.as_deref() == Some(command_id)
            }));
        }

        assert!(
            timeout(
                Duration::from_millis(750),
                runtime
                    .status_broadcaster
                    .wait_for_physical_local_read_after_for_test(repository.path(), baseline),
            )
            .await
            .is_err(),
            "provider/session/delivery events must not schedule a physical local status read"
        );
        assert_eq!(
            runtime
                .status_broadcaster
                .physical_local_read_count_for_test(repository.path())
                .await,
            baseline
        );
        drop(status);
        cancellation.cancel();
        runtime.shutdown().await;
    }

    #[tokio::test]
    async fn structured_terminal_process_exit_immediately_invalidates_status_under_watcher_fallback()
     {
        let _native_watcher_permit = crate::git::acquire_native_watcher_test_permit().await;
        let state = TempDir::new().expect("temporary state directory");
        let repository = TempDir::new().expect("temporary Git repository");
        let git = if cfg!(windows) { "git.exe" } else { "git" };
        for args in [
            &["init", "--quiet", "-b", "main"][..],
            &["config", "user.name", "BiBCode Test"][..],
            &["config", "user.email", "bibcode@example.invalid"][..],
        ] {
            let output = std::process::Command::new(git)
                .args(args)
                .current_dir(repository.path())
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .env("GIT_TERMINAL_PROMPT", "0")
                .output()
                .expect("Git fixture command starts");
            assert!(
                output.status.success(),
                "Git fixture command failed: {}",
                String::from_utf8_lossy(&output.stderr)
            );
        }
        std::fs::write(repository.path().join("tracked.txt"), "base\n")
            .expect("tracked fixture file");
        let command_cwd = repository.path().join("nested");
        std::fs::create_dir(&command_cwd).expect("nested command cwd");
        for args in [
            &["add", "--", "tracked.txt"][..],
            &["commit", "--quiet", "-m", "initial"][..],
        ] {
            let output = std::process::Command::new(git)
                .args(args)
                .current_dir(repository.path())
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .env("GIT_TERMINAL_PROMPT", "0")
                .output()
                .expect("Git fixture command starts");
            assert!(
                output.status.success(),
                "Git fixture command failed: {}",
                String::from_utf8_lossy(&output.stderr)
            );
        }
        let config = ServerConfig::new(state.path())
            .with_bind("127.0.0.1", 0)
            .with_unsafe_no_auth();
        hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
        let database = Database::open_in_memory().await.expect("database");
        database
            .call(|connection| {
                run_migrations(connection, None)?;
                Ok(())
            })
            .await
            .expect("migrations");
        let runtime = ProductionRuntime::start(
            &config,
            database,
            AuthService::new(&config, vec![7_u8; 32]),
            vec![9_u8; 32],
            Arc::new(crate::diagnostics::NotApplicableUiProcessObserver),
        )
        .await
        .expect("production runtime start");
        let cancellation = CancellationToken::new();
        let mut status = runtime
            .status_broadcaster
            .subscribe(repository.path().to_path_buf(), cancellation.clone())
            .await
            .expect("status subscription");
        assert!(matches!(
            status.recv().await,
            Some(crate::git::VcsStatusStreamEvent::Snapshot { .. })
        ));
        runtime
            .status_broadcaster
            .shut_down_watcher_for_test()
            .await;
        let read_baseline = runtime
            .status_broadcaster
            .physical_local_read_count_for_test(repository.path())
            .await;
        let refresh_baseline = runtime
            .status_broadcaster
            .local_refresh_generation_for_test(repository.path())
            .await;

        let terminal = runtime.terminal_services.terminal_manager_for_test();
        let mut terminal_events = terminal.subscribe_events();
        let mut input = TerminalOpenInput::new(
            "terminal-status-thread",
            "terminal-status-command",
            command_cwd,
            80,
            24,
        );
        input.command = Some(if cfg!(windows) {
            TerminalLaunchCommand {
                executable: "cmd.exe".to_owned(),
                args: vec![
                    "/d".to_owned(),
                    "/s".to_owned(),
                    "/c".to_owned(),
                    "echo terminal-change>>..\\tracked.txt".to_owned(),
                ],
                label: Some("Status mutation".to_owned()),
                activity: None,
                env: None,
            }
        } else {
            TerminalLaunchCommand {
                executable: "/bin/sh".to_owned(),
                args: vec![
                    "-c".to_owned(),
                    "printf 'terminal-change\\n' >> ../tracked.txt".to_owned(),
                ],
                label: Some("Status mutation".to_owned()),
                activity: None,
                env: None,
            }
        });
        terminal
            .open(input)
            .await
            .expect("structured command starts");
        let exit_code = timeout(Duration::from_secs(5), async {
            loop {
                if let Ok(TerminalEvent::Exited {
                    thread_id,
                    terminal_id,
                    exit_code,
                    ..
                }) = terminal_events.recv().await
                    && thread_id == "terminal-status-thread"
                    && terminal_id == "terminal-status-command"
                {
                    return exit_code;
                }
            }
        })
        .await
        .expect("structured terminal process exits");
        assert_eq!(exit_code, Some(0), "structured command succeeds");
        assert_ne!(
            std::fs::read_to_string(repository.path().join("tracked.txt"))
                .expect("tracked file remains readable"),
            "base\n",
            "structured command mutates the tracked file before Exited"
        );
        timeout(
            Duration::from_millis(750),
            runtime
                .status_broadcaster
                .wait_for_local_refresh_generation_after_for_test(
                    repository.path(),
                    refresh_baseline,
                ),
        )
        .await
        .expect("terminal exit reaches the admitted worktree invalidation seam");

        timeout(
            Duration::from_millis(750),
            runtime
                .status_broadcaster
                .wait_for_physical_local_read_after_for_test(repository.path(), read_baseline),
        )
        .await
        .expect("terminal exit immediately schedules a physical local status read");
        let dirty = timeout(Duration::from_secs(30), async {
            loop {
                if let Some(crate::git::VcsStatusStreamEvent::LocalUpdated { local }) =
                    status.recv().await
                    && local.has_working_tree_changes
                {
                    return local;
                }
            }
        })
        .await;
        let dirty = match dirty {
            Ok(dirty) => dirty,
            Err(_) => {
                let observed_reads = runtime
                    .status_broadcaster
                    .physical_local_read_count_for_test(repository.path())
                    .await;
                panic!(
                    "terminal-triggered status refresh publishes the command mutation; physical reads {read_baseline}->{observed_reads}"
                );
            }
        };
        assert!(
            dirty
                .working_tree
                .files
                .iter()
                .any(|file| file.path == "tracked.txt")
        );
        assert_eq!(
            runtime
                .status_broadcaster
                .physical_local_read_count_for_test(repository.path())
                .await,
            read_baseline + 1,
            "structured terminal exit requests exactly one immediate local read"
        );
        drop(status);
        cancellation.cancel();
        runtime.shutdown().await;
    }

    #[tokio::test]
    async fn production_activity_rpc_stream_receives_producer_projection_deltas() {
        // Mutation caught: registering RPC with fresh projections that do not share producer buses.
        let state = TempDir::new().expect("temporary state directory");
        let config = ServerConfig::new(state.path())
            .with_bind("127.0.0.1", 0)
            .with_unsafe_no_auth();
        hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
        let database = Database::open_in_memory().await.expect("database");
        database
            .call(|connection| {
                run_migrations(connection, None)?;
                Ok(())
            })
            .await
            .expect("migrations");
        let runtime = ProductionRuntime::start(
            &config,
            database,
            AuthService::new(&config, vec![7_u8; 32]),
            vec![9_u8; 32],
            Arc::new(crate::diagnostics::NotApplicableUiProcessObserver),
        )
        .await
        .expect("production runtime start");
        let producer_projection = runtime.activity_projections.chat();
        producer_projection
            .ensure_scope(
                ActivityScopeSeed::thread(
                    "thread:production-rpc",
                    "production-rpc",
                    "codex",
                    Some("codex"),
                    ActivityCapabilities::structured_full(false),
                )
                .expect("thread scope"),
            )
            .await
            .expect("scope persistence");
        let handle = ServerRuntime::start_with_registry(config, runtime.registry.clone())
            .await
            .expect("RPC server");
        let mut socket = connect_async(format!("ws://{}/ws", handle.local_addr()))
            .await
            .expect("WebSocket")
            .0;
        socket
            .send(Message::Text(
                json!({
                    "_tag": "Request",
                    "id": "701",
                    "tag": "subscribeActivity",
                    "payload": { "_tag": "thread", "threadId": "production-rpc" },
                    "headers": []
                })
                .to_string()
                .into(),
            ))
            .await
            .expect("subscribe to activity");
        let initial = next_activity_message(&mut socket).await;
        assert!(matches!(
            initial,
            ServerMessage::Chunk { ref values, .. }
                if values[0]["kind"] == "snapshot"
                    && values[0]["snapshot"]["scopeId"] == "thread:production-rpc"
        ));
        socket
            .send(Message::Text(
                json!({ "_tag": "Ack", "requestId": "701" })
                    .to_string()
                    .into(),
            ))
            .await
            .expect("acknowledge initial snapshot");

        producer_projection
            .apply(
                "thread:production-rpc",
                "event:production-rpc".to_owned(),
                vec![
                    ProviderActivityMutation::upsert_actor(
                        "actor:production-rpc",
                        None,
                        "Production RPC actor",
                        "running",
                    )
                    .expect("actor mutation"),
                ],
                "2026-08-04T12:00:00Z".to_owned(),
            )
            .await
            .expect("producer mutation");
        let delta = next_activity_message(&mut socket).await;
        assert!(matches!(
            delta,
            ServerMessage::Chunk { ref values, .. }
                if values[0]["kind"] == "delta"
                    && values[0]["delta"]["scopeId"] == "thread:production-rpc"
        ));

        socket.close(None).await.expect("close WebSocket");
        handle.shutdown();
        handle.join().await.expect("RPC server joins");
        runtime.shutdown().await;
    }

    async fn next_activity_message<S>(
        socket: &mut tokio_tungstenite::WebSocketStream<S>,
    ) -> ServerMessage
    where
        S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
    {
        let frame = timeout(Duration::from_secs(2), next_frame_past_heartbeat(socket))
            .await
            .expect("activity message timeout")
            .expect("WebSocket remains open")
            .expect("WebSocket frame");
        let Message::Text(text) = frame else {
            panic!("unexpected WebSocket frame: {frame:?}");
        };
        serde_json::from_str(&text).expect("server message")
    }

    async fn request_settings_update<S>(
        socket: &mut tokio_tungstenite::WebSocketStream<S>,
        request_id: &str,
        patch: Value,
    ) -> Value
    where
        S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
    {
        socket
            .send(Message::Text(
                json!({
                    "_tag": "Request",
                    "id": request_id,
                    "tag": "server.updateSettings",
                    "payload": { "patch": patch },
                    "headers": []
                })
                .to_string()
                .into(),
            ))
            .await
            .expect("send settings update");
        let message = next_activity_message(socket).await;
        match message {
            ServerMessage::Exit {
                exit: crate::RpcExit::Success { value: Some(value) },
                ..
            } => value,
            other => panic!("unexpected settings response: {other:?}"),
        }
    }

    #[tokio::test]
    async fn workspace_changes_start_terminal_input_readmission() {
        async fn readmission_after(terminal: &crate::terminal::TerminalManager, from: u64) -> u64 {
            timeout(std::time::Duration::from_secs(2), async {
                loop {
                    let epoch = terminal.input_readmission_epoch();
                    if epoch != from {
                        return epoch;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("the runtime feeds workspace changes to terminal input")
        }

        let state = TempDir::new().expect("state");
        let config = ServerConfig::new(state.path()).with_bind("127.0.0.1", 0);
        hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
        let database = Database::open_in_memory().await.expect("database");
        database
            .call(|connection| {
                run_migrations(connection, None)?;
                Ok(())
            })
            .await
            .expect("migrations");
        let runtime = ProductionRuntime::start(
            &config,
            database,
            AuthService::new(&config, vec![7_u8; 32]),
            vec![9_u8; 32],
            Arc::new(crate::diagnostics::NotApplicableUiProcessObserver),
        )
        .await
        .expect("runtime");
        let terminal = runtime.terminal_services.terminal_manager_for_test();
        let workspace_root = state.path().join("input-project");
        let worktree = state.path().join("input-worktree");
        std::fs::create_dir(&workspace_root).expect("workspace");
        std::fs::create_dir(&worktree).expect("worktree");
        let before = terminal.input_readmission_epoch();
        // The project's default thread is created: `thread.created`.
        runtime
            .orchestration
            .dispatch(
                serde_json::from_value(json!({
                    "type":"project.create","commandId":"input-project","projectId":"input-project",
                    "title":"Project","workspaceRoot":workspace_root,"defaultModelSelection":null,
                    "createdAt":"2026-08-01T00:00:00Z"
                }))
                .expect("project command"),
            )
            .await
            .expect("project");
        let created = readmission_after(&terminal, before).await;
        let thread_id = load_snapshot(&runtime.orchestration.repositories())
            .await
            .expect("snapshot")
            .threads
            .into_iter()
            .find(|thread| thread.kind == "default")
            .expect("default thread")
            .thread_id;
        // The thread moves to a worktree: `thread.meta-updated` carrying `worktreePath`.
        runtime
            .orchestration
            .dispatch(
                serde_json::from_value(json!({
                    "type":"thread.meta.update","commandId":"input-worktree",
                    "threadId":thread_id,"worktreePath":worktree
                }))
                .expect("thread command"),
            )
            .await
            .expect("thread moved");
        readmission_after(&terminal, created).await;
        runtime.shutdown().await;
    }

    /// `sendRequests.getTerminalOutput` reads a real terminal through the runtime's terminal
    /// manager, not the "not available" refusal of a service with no output source.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn send_requests_get_terminal_output_reads_the_runtime_terminal_manager() {
        let state = TempDir::new().expect("state");
        let runtime = start_quiesce_runtime(&state).await;
        let workspace_root = state.path().join("output-project");
        std::fs::create_dir(&workspace_root).expect("workspace");
        runtime
            .orchestration
            .dispatch(
                serde_json::from_value(json!({
                    "type":"project.create","commandId":"output-project","projectId":"output-project",
                    "title":"Project","workspaceRoot":workspace_root,"defaultModelSelection":null,
                    "createdAt":"2026-08-01T00:00:00Z"
                }))
                .expect("project command"),
            )
            .await
            .expect("project");
        let thread_id = load_snapshot(&runtime.orchestration.repositories())
            .await
            .expect("snapshot")
            .threads
            .into_iter()
            .find(|thread| thread.kind == "default")
            .expect("default thread")
            .thread_id;
        let terminal = runtime.terminal_services.terminal_manager_for_test();
        let mut input =
            TerminalOpenInput::new(thread_id.clone(), "output-terminal", workspace_root, 80, 24);
        input.command = Some(TerminalLaunchCommand {
            executable: "/bin/sh".to_owned(),
            args: vec![
                "-c".to_owned(),
                "printf 'terminal-tail-marker\\n'; sleep 30".to_owned(),
            ],
            label: Some("Output".to_owned()),
            activity: None,
            env: None,
        });
        terminal.open(input).await.expect("terminal starts");

        let read = || {
            runtime.registry.invoke_local(
                "sendRequests.getTerminalOutput",
                json!({
                    "sourceThreadId": thread_id, "threadId": thread_id,
                    "terminalId": "output-terminal", "source": "output", "part": "last-answer",
                }),
                crate::rpc::RpcSessionContext::unauthenticated(),
                CancellationToken::new(),
            )
        };
        let text = timeout(Duration::from_secs(10), async {
            loop {
                let result = read()
                    .await
                    .expect("the runtime reads the terminal's output");
                let text = result["text"].as_str().unwrap_or_default().to_owned();
                if text.contains("terminal-tail-marker") {
                    return text;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("the terminal's output arrives");
        assert!(text.contains("terminal-tail-marker"), "{text}");
        runtime.shutdown().await;
    }

    /// No terminal survives a restart, so the runtime ends a stored open terminal request at
    /// start.
    #[tokio::test]
    async fn runtime_start_ends_an_open_terminal_request() {
        use crate::send_requests::store::{
            SendAction, SendRequestRow, SendRequestStore, SendState,
        };

        let state = TempDir::new().expect("state");
        let config = ServerConfig::new(state.path()).with_bind("127.0.0.1", 0);
        hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
        let database = Database::open_in_memory().await.expect("database");
        database
            .call(|connection| {
                run_migrations(connection, None)?;
                Ok(())
            })
            .await
            .expect("migrations");
        let store = SendRequestStore::new(database.clone());
        let at = "2026-11-14T00:00:00.000Z".to_owned();
        store
            .insert_if_absent(SendRequestRow {
                request_id: "before-restart".to_owned(),
                project_id: "p1".to_owned(),
                source_address: "thread:a".to_owned(),
                source_thread_id: "a".to_owned(),
                action: SendAction::Review,
                target_address: "terminal:b/term-1".to_owned(),
                target_thread_id: "b".to_owned(),
                taken_over_address: None,
                args_digest: "digest".to_owned(),
                note_chars: 1,
                attachment_chars: 0,
                target_message_id: None,
                command_id: None,
                runtime_mode: "full-access".to_owned(),
                interaction_mode: "default".to_owned(),
                answering_turn_id: None,
                answer_message_id: None,
                answer_text: None,
                answer_truncated: false,
                terminal_generation: Some(1),
                state: SendState::Delivered,
                reason: None,
                created_at: at.clone(),
                updated_at: at,
                dismissed_at: None,
            })
            .await
            .expect("request stored");
        let runtime = ProductionRuntime::start(
            &config,
            database,
            AuthService::new(&config, vec![7_u8; 32]),
            vec![9_u8; 32],
            Arc::new(crate::diagnostics::NotApplicableUiProcessObserver),
        )
        .await
        .expect("runtime");
        let row = store
            .get("before-restart")
            .await
            .expect("read")
            .expect("kept");
        assert_eq!(
            (row.state, row.reason.as_deref()),
            (SendState::NotAnswered, Some("recipient_gone"))
        );
        runtime.shutdown().await;
    }

    #[tokio::test]
    async fn host_metrics_start_with_the_runtime_and_stop_in_quiesce() {
        let state = TempDir::new().expect("state");
        let config = ServerConfig::new(state.path()).with_bind("127.0.0.1", 0);
        hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
        let database = Database::open_in_memory().await.expect("database");
        database
            .call(|connection| {
                run_migrations(connection, None)?;
                Ok(())
            })
            .await
            .expect("migrations");
        let runtime = ProductionRuntime::start(
            &config,
            database,
            AuthService::new(&config, vec![7_u8; 32]),
            vec![9_u8; 32],
            Arc::new(crate::diagnostics::NotApplicableUiProcessObserver),
        )
        .await
        .expect("runtime");

        // Always on (D22, option c): a first background reading without any stream.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while runtime.host_metrics.snapshot().await.current.is_none() {
            assert!(
                std::time::Instant::now() < deadline,
                "the collector took no reading within 2 s of the runtime start"
            );
        }
        assert_eq!(runtime.host_metrics.live_subscribers(), 0);

        runtime.quiesce_for_update().await.expect("quiesced");

        let mut subscription = runtime.host_metrics.subscribe();
        let changed = timeout(
            std::time::Duration::from_secs(2),
            subscription.receiver().changed(),
        )
        .await
        .expect("a stopped collector answers at once");
        assert!(
            changed.is_err(),
            "the collector still publishes after quiesce"
        );
        assert!(subscription.receiver().borrow().is_none());
    }

    #[tokio::test]
    async fn http_dispatch_cannot_bypass_durable_or_worktree_authority() {
        let state = TempDir::new().expect("state");
        let config = ServerConfig::new(state.path()).with_bind("127.0.0.1", 0);
        hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
        let database = Database::open_in_memory().await.expect("database");
        database
            .call(|connection| {
                run_migrations(connection, None)?;
                Ok(())
            })
            .await
            .expect("migrations");
        let runtime = ProductionRuntime::start(
            &config,
            database,
            AuthService::new(&config, vec![7_u8; 32]),
            vec![9_u8; 32],
            Arc::new(crate::diagnostics::NotApplicableUiProcessObserver),
        )
        .await
        .expect("runtime");
        let workspace_root = state.path().join("http-project");
        std::fs::create_dir(&workspace_root).expect("workspace");
        runtime
            .orchestration
            .dispatch(
                serde_json::from_value(json!({
                    "type":"project.create","commandId":"http-project","projectId":"http-project",
                    "title":"Project","workspaceRoot":workspace_root,"defaultModelSelection":null,
                    "createdAt":"2026-08-01T00:00:00Z"
                }))
                .expect("project command"),
            )
            .await
            .expect("project");
        let thread_id = load_snapshot(&runtime.orchestration.repositories())
            .await
            .expect("snapshot")
            .threads
            .into_iter()
            .find(|thread| thread.kind == "default")
            .expect("default thread")
            .thread_id;

        let result = runtime.json(
            JsonOperation::OrchestrationDispatch,
            Some(json!({
                "type":"thread.turn.start","commandId":"http-turn","threadId":thread_id,
                "message":{"messageId":"http-message","role":"user","text":"hello","attachments":[]},
                "createdAt":"2026-08-01T00:00:01Z"
            })),
            route_context(),
        ).await;

        assert!(result.is_err());
        assert!(
            runtime
                .orchestration
                .repositories()
                .get_command_receipt("http-turn".to_owned())
                .await
                .expect("receipt")
                .is_none()
        );
        assert!(
            runtime
                .orchestration
                .repositories()
                .get_provider_turn_delivery("http-turn".to_owned())
                .await
                .expect("delivery")
                .is_none()
        );

        runtime
            .orchestration
            .dispatch(
                serde_json::from_value(json!({
                    "type":"thread.create","commandId":"http-owner-create",
                    "threadId":"http-adopted-owner","projectId":"http-project",
                    "title":"Adopted owner","modelSelection":{"instanceId":"codex","model":"gpt-5"},
                    "runtimeMode":"full-access","interactionMode":"default","branch":"feature/http",
                    "worktreePath":workspace_root.join("external-worktree"),"createdAt":"2026-08-01T00:00:02Z"
                }))
                .expect("internal owner command"),
            )
            .await
            .expect("internal owner created");
        for payload in [
            json!({
                "type":"worktree.adopt-resolved","commandId":"http-internal-adopt",
                "projectId":"http-project","worktreeKey":"client-key","path":"/client/path",
                "branch":"main","head":"abcdef1","modelSelection":{"instanceId":"codex","model":"gpt-5"},
                "runtimeMode":"full-access","interactionMode":"default"
            }),
            json!({
                "type":"project.meta.update","commandId":"http-raw-policy","projectId":"http-project",
                "worktreeDiscovery":{"visibility":"shown","initialPromptDismissedAt":null,"baselinePaths":["/client/baseline"]}
            }),
            json!({
                "type":"thread.create","commandId":"http-raw-path","threadId":"http-raw-owner",
                "projectId":"http-project","title":"Raw owner","modelSelection":{"instanceId":"codex","model":"gpt-5"},
                "runtimeMode":"full-access","interactionMode":"default","branch":"raw",
                "worktreePath":"/client/worktree","createdAt":"2026-08-01T00:00:03Z"
            }),
            json!({
                "type":"thread.delete","commandId":"http-raw-owner-delete","threadId":"http-adopted-owner"
            }),
            json!({
                "type":"project.delete","commandId":"http-raw-project-delete","projectId":"http-project","force":true
            }),
        ] {
            let command_id = payload["commandId"]
                .as_str()
                .expect("command id")
                .to_owned();
            let rejected = runtime
                .json(
                    JsonOperation::OrchestrationDispatch,
                    Some(payload),
                    route_context(),
                )
                .await;
            assert!(
                rejected.is_err(),
                "HTTP generic dispatch must reject worktree authority"
            );
            assert!(
                runtime
                    .orchestration
                    .repositories()
                    .get_command_receipt(command_id)
                    .await
                    .expect("receipt")
                    .is_none()
            );
        }
        runtime.shutdown().await;
    }

    #[tokio::test]
    async fn startup_interrupts_unresolved_terminal_and_owned_chat_activity() {
        let state = TempDir::new().expect("temporary state directory");
        let config = ServerConfig::new(state.path()).with_bind("127.0.0.1", 0);
        hermetic_providers::write_hermetic_settings(
            &config.state_dir(),
            json!({
                "enableChatAgentActivity": true,
                "enableTerminalAgentActivity": true,
                // OpenCode runs on a server the user runs, so its work may outlive BiBCode.
                "providers": {"opencode": {"serverUrl": "http://127.0.0.1:9"}}
            }),
        );
        let database = Database::open_in_memory().await.expect("database");
        database
            .call(|connection| {
                run_migrations(connection, None)?;
                Ok(())
            })
            .await
            .expect("migrations");
        let projection = ActivityProjection::new(ActivityRepository::new(database.clone()));
        let terminal_scope = ActivityScopeSeed::terminal(
            "terminal:restart-active",
            "generation-restart-active",
            "thread-restart",
            "terminal-restart",
            "codex",
            Some("codex"),
            ActivityCapabilities::structured_full(true),
        )
        .expect("terminal scope");
        let thread_scope = ActivityScopeSeed::thread(
            "thread:restart-active",
            "thread-restart",
            "codex",
            Some("codex"),
            ActivityCapabilities::structured_full(false),
        )
        .expect("thread scope");
        // No runtime row proves BiBCode ran this OpenCode server, so its work may still run.
        let external_scope = ActivityScopeSeed::thread(
            "thread:restart-external",
            "thread-restart-external",
            "opencode",
            Some("opencode"),
            ActivityCapabilities::structured_full(false),
        )
        .expect("external scope");
        projection
            .ensure_scope(external_scope.clone())
            .await
            .expect("external scope persistence");
        projection
            .ensure_scope(terminal_scope.clone())
            .await
            .expect("terminal scope persistence");
        projection
            .ensure_scope(thread_scope.clone())
            .await
            .expect("thread scope persistence");
        let fixture_timestamp = now_iso();
        projection
            .apply(
                &terminal_scope.scope_id,
                "terminal:restart-fixture".to_owned(),
                vec![
                    ProviderActivityMutation::upsert_actor(
                        "terminal-active",
                        None,
                        "Terminal active",
                        "running",
                    )
                    .expect("terminal active actor"),
                    ProviderActivityMutation::upsert_actor(
                        "terminal-completed",
                        None,
                        "Terminal completed",
                        "completed",
                    )
                    .expect("terminal completed actor"),
                ],
                fixture_timestamp.clone(),
            )
            .await
            .expect("terminal activity persistence");
        projection
            .apply(
                &thread_scope.scope_id,
                "thread:restart-fixture".to_owned(),
                vec![
                    ProviderActivityMutation::upsert_actor(
                        "thread-active",
                        None,
                        "Thread active",
                        "running",
                    )
                    .expect("thread active actor"),
                ],
                fixture_timestamp,
            )
            .await
            .expect("thread activity persistence");
        projection
            .apply(
                &external_scope.scope_id,
                "external:restart-fixture".to_owned(),
                vec![
                    ProviderActivityMutation::upsert_actor(
                        "external-active",
                        None,
                        "External active",
                        "running",
                    )
                    .expect("external active actor"),
                ],
                now_iso(),
            )
            .await
            .expect("external activity persistence");

        let runtime = ProductionRuntime::start(
            &config,
            database,
            AuthService::new(&config, vec![7_u8; 32]),
            vec![9_u8; 32],
            Arc::new(crate::diagnostics::NotApplicableUiProcessObserver),
        )
        .await
        .expect("production runtime start");

        let terminal_snapshot = runtime
            .activity_projections
            .terminal()
            .snapshot(&ActivityScopeRef::Terminal {
                thread_id: "thread-restart".to_owned(),
                terminal_id: "terminal-restart".to_owned(),
            })
            .await
            .expect("terminal snapshot");
        assert_eq!(
            terminal_snapshot
                .actors
                .iter()
                .find(|actor| actor.id == "terminal-active")
                .expect("terminal active actor")
                .status,
            ActivityLifecycle::Interrupted
        );
        assert_eq!(
            terminal_snapshot
                .actors
                .iter()
                .find(|actor| actor.id == "terminal-completed")
                .expect("terminal completed actor")
                .status,
            ActivityLifecycle::Completed
        );
        let thread_snapshot = runtime
            .activity_projections
            .chat()
            .snapshot(&ActivityScopeRef::Thread {
                thread_id: "thread-restart".to_owned(),
            })
            .await
            .expect("thread snapshot");
        assert_eq!(
            thread_snapshot
                .actors
                .iter()
                .find(|actor| actor.id == "thread-active")
                .expect("thread active actor")
                .status,
            ActivityLifecycle::Interrupted
        );
        let thread_active = thread_snapshot
            .actors
            .iter()
            .find(|actor| actor.id == "thread-active")
            .expect("thread active actor");
        assert_eq!(
            Some(&thread_active.updated_at),
            thread_active.terminal_at.as_ref()
        );
        assert!(
            thread_active
                .summary
                .as_deref()
                .is_some_and(|summary| summary
                    .starts_with("BiBCode restarted before this subagent reported;")),
            "{:?}",
            thread_active.summary
        );
        assert_eq!(thread_snapshot.counts.subagents.active, 0);
        let external_snapshot = runtime
            .activity_projections
            .chat()
            .snapshot(&ActivityScopeRef::Thread {
                thread_id: "thread-restart-external".to_owned(),
            })
            .await
            .expect("external snapshot");
        assert_eq!(
            external_snapshot.actors[0].status,
            ActivityLifecycle::Running
        );
        runtime.shutdown().await;
    }

    #[tokio::test]
    async fn production_restart_expires_same_id_questions_on_both_settled_chats() {
        const AT: &str = "2026-10-28T10:00:00Z";
        let state = TempDir::new().expect("state");
        let config = ServerConfig::new(state.path()).with_bind("127.0.0.1", 0);
        hermetic_providers::write_hermetic_settings(
            &config.state_dir(),
            json!({"providers":{
                "codex":{"enabled":false},
                "claudeAgent":{"enabled":false},
                "cursor":{"enabled":false},
                "grok":{"enabled":false},
                "opencode":{"enabled":false},
                "antigravity":{"enabled":false}
            }}),
        );
        let database = Database::open_in_memory().await.expect("database");
        database
            .call(|connection| {
                run_migrations(connection, None)?;
                Ok(())
            })
            .await
            .expect("migrations");
        let initial = ProductionRuntime::start(
            &config,
            database.clone(),
            AuthService::new(&config, vec![7_u8; 32]),
            vec![9_u8; 32],
            Arc::new(crate::diagnostics::NotApplicableUiProcessObserver),
        )
        .await
        .expect("first production start");
        initial
            .orchestration
            .dispatch(
                serde_json::from_value(json!({
                    "type":"project.create", "commandId":"expiry-project",
                    "projectId":"expiry-project", "title":"Expiry",
                    "workspaceRoot":state.path(), "defaultModelSelection":null,
                    "createdAt":AT
                }))
                .expect("project command"),
            )
            .await
            .expect("project");
        let first = initial
            .orchestration
            .repositories()
            .list_threads_by_project("expiry-project".to_owned())
            .await
            .expect("threads")
            .into_iter()
            .find(|thread| thread.kind == "default")
            .expect("default thread")
            .thread_id;
        let second = "expiry-second";
        initial
            .orchestration
            .dispatch(
                serde_json::from_value(json!({
                    "type":"thread.create", "commandId":"expiry-second",
                    "threadId":second, "projectId":"expiry-project", "title":"Second",
                    "modelSelection":{"instanceId":"codex","model":"gpt-5"},
                    "runtimeMode":"full-access", "interactionMode":"default",
                    "branch":null, "worktreePath":null, "createdAt":AT
                }))
                .expect("second thread command"),
            )
            .await
            .expect("second thread");
        for thread_id in [&first[..], second] {
            let id = uuid::Uuid::new_v4();
            initial
                .orchestration
                .dispatch(
                    serde_json::from_value(json!({
                        "type":"thread.session.set",
                        "commandId":format!("session:{id}"),
                        "threadId":thread_id, "createdAt":AT,
                        "session":{
                            "threadId":thread_id, "status":"ready", "providerName":"codex",
                            "runtimeMode":"approval-required", "activeTurnId":null,
                            "lastError":null, "updatedAt":AT
                        }
                    }))
                    .expect("session command"),
                )
                .await
                .expect("settled session");
            initial
                .orchestration
                .dispatch(
                    serde_json::from_value(json!({
                        "type":"thread.activity.append",
                        "commandId":format!("ask:{id}"),
                        "threadId":thread_id, "createdAt":AT,
                        "activity":{
                            "id":format!("ask:{id}"), "tone":"approval",
                            "kind":"user-input.requested", "summary":"Question",
                            "payload":{"requestId":"user-input:1","questions":[]},
                            "turnId":null, "createdAt":AT
                        }
                    }))
                    .expect("ask command"),
                )
                .await
                .expect("question");
        }
        initial.shutdown().await;
        for thread_id in [&first[..], second] {
            let id = thread_id.to_owned();
            let pending: i64 = database
                .call(move |connection| {
                    let count = connection.query_row(
                        "SELECT pending_user_input_count FROM projection_threads WHERE thread_id = ?",
                        [id],
                        |row| row.get(0),
                    )?;
                    Ok(count)
                })
                .await
                .expect("pending before restart");
            assert_eq!(pending, 1, "{thread_id}");
        }

        let restarted = ProductionRuntime::start(
            &config,
            database.clone(),
            AuthService::new(&config, vec![7_u8; 32]),
            vec![9_u8; 32],
            Arc::new(crate::diagnostics::NotApplicableUiProcessObserver),
        )
        .await
        .expect("second production start");
        for thread_id in [&first[..], second] {
            let row = restarted
                .orchestration
                .repositories()
                .get_thread(thread_id.to_owned())
                .await
                .expect("thread")
                .expect("thread exists");
            assert_eq!(row.pending_user_input_count, 0, "{thread_id}");
            let id = thread_id.to_owned();
            let expiries: i64 = database
                .call(move |connection| {
                    let count = connection.query_row(
                        "SELECT COUNT(*) FROM projection_thread_activities
                         WHERE thread_id = ? AND kind = 'user-input.expired'",
                        [id],
                        |row| row.get(0),
                    )?;
                    Ok(count)
                })
                .await
                .expect("expiry count");
            assert_eq!(expiries, 1, "{thread_id}");
        }
        restarted.shutdown().await;
    }

    #[tokio::test]
    async fn agent_activity_startup_migrates_legacy_true_to_chat_enabled_and_terminal_disabled() {
        let state = TempDir::new().expect("temporary state directory");
        let config = ServerConfig::new(state.path()).with_bind("127.0.0.1", 0);
        hermetic_providers::write_hermetic_settings(
            &config.state_dir(),
            json!({"enableAgentActivity": true}),
        );
        let database = Database::open_in_memory().await.expect("database");
        database
            .call(|connection| {
                run_migrations(connection, None)?;
                Ok(())
            })
            .await
            .expect("migrations");

        let runtime = ProductionRuntime::start(
            &config,
            database,
            AuthService::new(&config, vec![7_u8; 32]),
            vec![9_u8; 32],
            Arc::new(crate::diagnostics::NotApplicableUiProcessObserver),
        )
        .await
        .expect("production runtime start");

        let chat_state = runtime
            .activity_projections
            .chat()
            .agent_activity_controller_for_integration_test()
            .snapshot();
        let terminal_state = runtime
            .activity_projections
            .terminal()
            .agent_activity_controller_for_integration_test()
            .snapshot();
        assert!(chat_state.enabled);
        assert!(!terminal_state.enabled);
        assert_eq!(chat_state.generation, 0);
        assert_eq!(terminal_state.generation, 0);
        let trace_path = config.state_dir().join("logs/server.trace.ndjson");
        let records = std::fs::read_to_string(trace_path).expect("startup trace");
        let records = records
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).expect("valid trace record"))
            .collect::<Vec<_>>();
        assert_eq!(records.len(), 2);
        assert!(records.iter().any(|record| {
            record["name"] == "agent_activity_enabled"
                && record["events"][0]["attributes"]["cause"] == "startup"
                && record["events"][0]["attributes"]["source"] == "chat"
                && record["events"][0]["attributes"]["enabled"] == true
                && record["events"][0]["attributes"]["observationGeneration"] == 0
        }));
        assert!(records.iter().any(|record| {
            record["name"] == "agent_activity_disabled"
                && record["events"][0]["attributes"]["cause"] == "startup"
                && record["events"][0]["attributes"]["source"] == "terminal"
                && record["events"][0]["attributes"]["enabled"] == false
                && record["events"][0]["attributes"]["observationGeneration"] == 0
        }));
        runtime.shutdown().await;
    }

    #[tokio::test]
    async fn agent_activity_runtime_settings_updates_change_only_the_selected_source_controller() {
        let state = TempDir::new().expect("temporary state directory");
        let config = ServerConfig::new(state.path())
            .with_bind("127.0.0.1", 0)
            .with_unsafe_no_auth();
        hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
        let database = Database::open_in_memory().await.expect("database");
        database
            .call(|connection| {
                run_migrations(connection, None)?;
                Ok(())
            })
            .await
            .expect("migrations");
        let runtime = ProductionRuntime::start(
            &config,
            database,
            AuthService::new(&config, vec![7_u8; 32]),
            vec![9_u8; 32],
            Arc::new(crate::diagnostics::NotApplicableUiProcessObserver),
        )
        .await
        .expect("production runtime start");
        let chat_controller = runtime
            .activity_projections
            .chat()
            .agent_activity_controller_for_integration_test();
        let terminal_controller = runtime
            .activity_projections
            .terminal()
            .agent_activity_controller_for_integration_test();
        let initial_chat = chat_controller.snapshot();
        let initial_terminal = terminal_controller.snapshot();
        assert!(initial_chat.enabled);
        assert!(!initial_terminal.enabled);

        let handle = ServerRuntime::start_with_registry(config, runtime.registry.clone())
            .await
            .expect("RPC server");
        let mut socket = connect_async(format!("ws://{}/ws", handle.local_addr()))
            .await
            .expect("WebSocket")
            .0;
        let terminal_settings = request_settings_update(
            &mut socket,
            "801",
            json!({ "enableTerminalAgentActivity": true }),
        )
        .await;
        assert_eq!(terminal_settings["enableTerminalAgentActivity"], true);
        assert_eq!(chat_controller.snapshot(), initial_chat);
        let terminal_enabled = terminal_controller.snapshot();
        assert!(terminal_enabled.enabled);
        assert_eq!(terminal_enabled.generation, initial_terminal.generation + 1);

        let chat_settings = request_settings_update(
            &mut socket,
            "802",
            json!({ "enableChatAgentActivity": false }),
        )
        .await;
        assert_eq!(chat_settings["enableChatAgentActivity"], false);
        assert_eq!(terminal_controller.snapshot(), terminal_enabled);
        let chat_disabled = chat_controller.snapshot();
        assert!(!chat_disabled.enabled);
        assert_eq!(chat_disabled.generation, initial_chat.generation + 1);

        socket.close(None).await.expect("close WebSocket");
        handle.shutdown();
        handle.join().await.expect("RPC server joins");
        runtime.shutdown().await;
    }

    #[tokio::test]
    async fn hardening_bootstrap_provider_observation_failure_does_not_abort_production_runtime() {
        let state = TempDir::new().expect("temporary state directory");
        let config = ServerConfig::new(state.path()).with_bind("127.0.0.1", 0);
        hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
        std::fs::write(
            config.state_dir().join("runtime"),
            b"blocks private observer directory",
        )
        .expect("blocking file");
        let database = Database::open_in_memory().await.expect("database");
        database
            .call(|connection| {
                run_migrations(connection, None)?;
                Ok(())
            })
            .await
            .expect("migrations");
        let auth = AuthService::new(&config, vec![7_u8; 32]);

        let runtime = ProductionRuntime::start(
            &config,
            database,
            auth,
            vec![9_u8; 32],
            Arc::new(crate::diagnostics::NotApplicableUiProcessObserver),
        )
        .await
        .expect("optional provider observation must fail open");

        runtime.shutdown().await;
    }

    /// The stop writes the agent message rows still queued and ends their writer, before the
    /// profiler's teardown.
    #[tokio::test]
    async fn quiesce_writes_the_queued_agent_message_rows_and_ends_their_writer() {
        let state = TempDir::new().expect("state");
        let config = ServerConfig::new(state.path()).with_bind("127.0.0.1", 0);
        hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
        let database = Database::open_in_memory().await.expect("database");
        database
            .call(|connection| {
                run_migrations(connection, None)?;
                Ok(())
            })
            .await
            .expect("migrations");
        let auth = AuthService::new(&config, vec![7_u8; 32]);
        let runtime = ProductionRuntime::start(
            &config,
            database.clone(),
            auth,
            vec![9_u8; 32],
            Arc::new(crate::diagnostics::NotApplicableUiProcessObserver),
        )
        .await
        .expect("runtime starts");
        let messaging = runtime
            .mcp_control
            .agent_messaging()
            .expect("messaging is attached")
            .clone();
        for _ in 0..20 {
            messaging.refused(
                "agent_message_send",
                &crate::agent_messaging::AgentCaller::Thread("missing".to_owned()),
                crate::agent_messaging::AgentMessagingError::Disabled,
            );
        }

        let _ = runtime.quiesce_for_update().await;

        assert!(
            runtime.agent_message_writer.is_closed(),
            "the stop ended the writer"
        );
        let rows: i64 = database
            .call(|connection| {
                Ok(connection.query_row(
                    "SELECT COUNT(*) FROM mcp_activity WHERE tool = 'agent_message_send'",
                    [],
                    |row| row.get(0),
                )?)
            })
            .await
            .expect("the rows are readable");
        assert_eq!(rows, 20, "every queued row was written");
        runtime.shutdown().await;
    }

    /// A send whose future is suspended after its message was admitted, before it reports,
    /// never holds up the stop: the stop reaches the profiler's teardown.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn quiesce_completes_while_a_send_is_suspended_before_its_report() {
        let state = TempDir::new().expect("state");
        let config = ServerConfig::new(state.path()).with_bind("127.0.0.1", 0);
        hermetic_providers::write_hermetic_settings(
            &config.state_dir(),
            json!({ "agentMessaging": { "enabled": true } }),
        );
        let database = Database::open_in_memory().await.expect("database");
        database
            .call(|connection| {
                run_migrations(connection, None)?;
                Ok(())
            })
            .await
            .expect("migrations");
        let auth = AuthService::new(&config, vec![7_u8; 32]);
        let runtime = ProductionRuntime::start(
            &config,
            database.clone(),
            auth,
            vec![9_u8; 32],
            Arc::new(crate::diagnostics::NotApplicableUiProcessObserver),
        )
        .await
        .expect("runtime starts");
        let workspace = TempDir::new().expect("workspace");
        let mut commands = vec![json!({
            "type": "project.create", "commandId": "project-create", "projectId": "p1",
            "title": "Project", "workspaceRoot": workspace.path(),
            "defaultModelSelection": { "instanceId": "codex", "model": "gpt-5" },
            "createdAt": "2026-11-14T00:00:00.000Z",
        })];
        for thread_id in ["a", "b"] {
            commands.push(json!({
                "type": "thread.create", "commandId": format!("create-{thread_id}"),
                "threadId": thread_id, "projectId": "p1", "title": thread_id,
                "modelSelection": { "instanceId": "codex", "model": "gpt-5" },
                "runtimeMode": "full-access", "createdAt": "2026-11-14T00:00:00.000Z",
            }));
        }
        for command in commands {
            runtime
                .orchestration
                .dispatch(serde_json::from_value(command).expect("command"))
                .await
                .expect("dispatch");
        }
        let messaging = runtime
            .mcp_control
            .agent_messaging()
            .expect("messaging is attached")
            .clone();
        let mut send = Box::pin(messaging.send(
            "a",
            crate::agent_messaging::SendRequest {
                to: "thread:b".to_owned(),
                text: "hello".to_owned(),
                client_request_id: None,
            },
        ));
        // Polled by hand until its message is admitted, then never again.
        let mut context = std::task::Context::from_waker(std::task::Waker::noop());
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let admitted: i64 = database
                    .call(|connection| {
                        Ok(connection.query_row(
                            "SELECT COUNT(*) FROM agent_messages",
                            [],
                            |row| row.get(0),
                        )?)
                    })
                    .await
                    .expect("messages are readable");
                if admitted > 0 {
                    break;
                }
                assert!(
                    send.as_mut().poll(&mut context).is_pending(),
                    "the send stays suspended until its admission is seen"
                );
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the message is admitted");

        tokio::time::timeout(Duration::from_secs(30), runtime.quiesce_for_update())
            .await
            .expect("the stop never waits on the suspended send")
            .expect("the stop succeeds");

        drop(send);
        runtime.shutdown().await;
    }

    #[tokio::test]
    async fn production_runtime_covers_core_routes_assets_diagnostics_and_shutdown() {
        let state = TempDir::new().expect("temporary state directory");
        let config = ServerConfig::new(state.path()).with_bind("127.0.0.1", 0);
        hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
        let database = Database::open_in_memory()
            .await
            .expect("in-memory database should open");
        database
            .call(|connection| {
                run_migrations(connection, None)?;
                Ok(())
            })
            .await
            .expect("database should migrate");
        let auth = AuthService::new(&config, vec![7_u8; 32]);
        let runtime = ProductionRuntime::start(
            &config,
            database,
            auth,
            vec![9_u8; 32],
            Arc::new(crate::diagnostics::NotApplicableUiProcessObserver),
        )
        .await
        .expect("production runtime should start");
        let resources =
            crate::diagnostics::ResourceSampler::sample(runtime._resource_sampler.as_ref())
                .await
                .expect("attributed resources should sample");
        assert_eq!(
            resources.ui_coverage.status,
            crate::diagnostics::UiCoverageStatus::NotApplicable
        );

        let snapshot = runtime
            .json(JsonOperation::OrchestrationSnapshot, None, route_context())
            .await
            .expect("snapshot route should succeed");
        assert_eq!(snapshot.status, StatusCode::OK);
        assert_eq!(snapshot.body["snapshotSequence"], json!(0));
        assert!(snapshot.body["updatedAt"].is_string());
        assert_eq!(snapshot.body["projects"], json!([]));
        assert_eq!(snapshot.body["threads"], json!([]));
        assert!(snapshot.body.get("states").is_none());

        assert!(
            runtime
                .json(JsonOperation::OrchestrationDispatch, None, route_context())
                .await
                .is_err(),
            "missing dispatch payload should fail",
        );

        assert!(
            runtime
                .json(
                    JsonOperation::OrchestrationDispatch,
                    Some(json!({"_tag":"UnknownCommand"})),
                    route_context(),
                )
                .await
                .is_err(),
            "malformed dispatch payload should fail",
        );

        let callback_workspace = state.path().join("callback-workspace");
        tokio::fs::create_dir_all(&callback_workspace)
            .await
            .expect("callback workspace should create");
        runtime
            .json(
                JsonOperation::OrchestrationDispatch,
                Some(json!({
                    "type":"project.create",
                    "commandId":"runtime-project-create",
                    "projectId":"runtime-project",
                    "title":"Runtime project",
                    "workspaceRoot":callback_workspace,
                    "createdAt":"2026-01-01T00:00:00Z"
                })),
                route_context(),
            )
            .await
            .expect("project dispatch should succeed");
        runtime
            .json(
                JsonOperation::OrchestrationDispatch,
                Some(json!({
                    "type":"thread.create",
                    "commandId":"runtime-thread-create",
                    "threadId":"runtime-thread",
                    "projectId":"runtime-project",
                    "title":"Runtime thread",
                    "modelSelection":{"provider":"codex","model":"auto"},
                    "runtimeMode":"approval-required",
                    "interactionMode":"default",
                    "branch":null,
                    "worktreePath":null,
                    "createdAt":"2026-01-01T00:00:00Z"
                })),
                route_context(),
            )
            .await
            .expect("thread dispatch should succeed");

        let callbacks = RuntimeEffectCallbacks {
            repositories: runtime.orchestration.repositories(),
            engine: runtime.orchestration.clone(),
            settings_root: config.state_dir(),
            admission: WorkspaceAdmissionController::new(
                WorkspaceAvailabilityRegistry::new(),
                runtime.orchestration.repositories(),
            ),
            provider: runtime.provider_runtime.clone(),
            terminals: runtime.terminal_services.clone(),
            workspace: WorkspaceRpc::new(WorkspaceService::default()),
            preview: runtime.preview.clone(),
            preview_gateway: runtime.preview_gateway.clone(),
            devices: runtime.device_manager.clone(),
        };
        let canonical_callback_workspace =
            std::fs::canonicalize(&callback_workspace).expect("callback workspace canonical path");
        assert_eq!(
            callbacks
                .workspace_for_thread("runtime-thread")
                .await
                .expect("thread workspace should resolve"),
            Some(process_compatible_path(
                canonical_callback_workspace.clone()
            )),
        );
        assert_eq!(
            callbacks
                .workspace_for_thread("missing-thread")
                .await
                .expect("missing thread should resolve"),
            None,
        );
        assert!(
            callbacks
                .rollback_provider("missing-thread", 1, "rewind-key")
                .await
                .is_err()
        );
        callbacks
            .stop_provider("missing-thread")
            .await
            .expect("missing provider session should already be stopped");
        callbacks
            .refresh_workspace(&callback_workspace)
            .await
            .expect("workspace index should refresh");
        callbacks
            .close_terminals("runtime-thread")
            .await
            .expect("thread terminals should close");
        callbacks
            .launch_setup_script(SetupScriptLaunch {
                thread_id: "runtime-thread".to_owned(),
                terminal_id: "runtime-setup-terminal".to_owned(),
                script_id: "runtime-setup".to_owned(),
                script_name: "Runtime setup".to_owned(),
                command: "echo coverage".to_owned(),
                cwd: callback_workspace.clone(),
                worktree_path: callback_workspace.clone(),
                env: Default::default(),
            })
            .await
            .expect("setup script should launch");
        callbacks
            .close_terminals("runtime-thread")
            .await
            .expect("setup terminal should close");
        callbacks
            .close_devices("runtime-thread")
            .await
            .expect("a deleted thread's devices stop without waiting");

        let asset_context = ProjectionAssetContext {
            repositories: runtime.orchestration.repositories(),
        };
        assert_eq!(
            asset_context
                .resolve_workspace_root("runtime-thread")
                .await
                .expect("asset workspace should resolve"),
            Some(process_compatible_path(canonical_callback_workspace)),
        );
        assert_eq!(
            asset_context
                .resolve_workspace_root("missing-thread")
                .await
                .expect("missing asset workspace should resolve"),
            None,
        );

        assert!(
            runtime
                .json(JsonOperation::ConnectLinkState, None, route_context())
                .await
                .is_err(),
            "connect operation should be owned by its route adapter",
        );
        assert!(
            runtime
                .asset("invalid-token".to_string(), "missing.png".to_string())
                .await
                .is_err(),
            "invalid asset token should fail",
        );

        let attachment_id = "runtime-test-image";
        let attachment_path = config.state_dir().join("attachments").join(attachment_id);
        tokio::fs::create_dir_all(attachment_path.parent().expect("attachment parent"))
            .await
            .expect("attachment directory should create");
        tokio::fs::write(&attachment_path, b"png-bytes")
            .await
            .expect("attachment should write");
        let issued = runtime
            .asset_access
            .issue(AssetIssueRequest {
                resource: AssetResource::Attachment {
                    attachment_id: attachment_id.to_string(),
                },
                workspace_root: None,
            })
            .await
            .expect("attachment URL should issue");
        let mut asset_parts = issued.relative_url.rsplitn(2, '/');
        let asset_path = asset_parts.next().expect("asset filename");
        let asset_token = asset_parts.next().expect("asset token path");
        let asset_token = asset_token.rsplit('/').next().expect("asset token");
        let asset = runtime
            .asset(asset_token.to_string(), asset_path.to_string())
            .await
            .expect("attachment asset should resolve");
        assert_eq!(asset.content_type, "application/octet-stream");
        assert_eq!(asset.bytes, b"png-bytes");

        let oversized_id = "runtime-oversized";
        let oversized_path = config.state_dir().join("attachments").join(oversized_id);
        let oversized_file = std::fs::File::create(&oversized_path).expect("oversized attachment");
        oversized_file
            .set_len((10 * 1024 * 1024 + 1) as u64)
            .expect("oversized attachment length");
        let issued = runtime
            .asset_access
            .issue(AssetIssueRequest {
                resource: AssetResource::Attachment {
                    attachment_id: oversized_id.to_owned(),
                },
                workspace_root: None,
            })
            .await
            .expect("oversized attachment may receive a capability");
        let mut asset_parts = issued.relative_url.rsplitn(2, '/');
        let asset_path = asset_parts.next().expect("asset filename");
        let asset_token = asset_parts.next().expect("asset token path");
        let asset_token = asset_token.rsplit('/').next().expect("asset token");
        assert!(
            runtime
                .asset(asset_token.to_owned(), asset_path.to_owned())
                .await
                .is_err(),
            "the HTTP boundary must not return an oversized attachment body"
        );

        // Files-panel previews share the cap: an oversized workspace file answers 413 with the
        // typed tag the panel keys its "too large" state on.
        let preview_root = state.path().join("preview-project");
        tokio::fs::create_dir_all(&preview_root)
            .await
            .expect("preview project should create");
        std::fs::File::create(preview_root.join("big.mp3"))
            .and_then(|file| file.set_len((10 * 1024 * 1024 + 1) as u64))
            .expect("oversized workspace audio");
        let issued = runtime
            .asset_access
            .issue(AssetIssueRequest {
                resource: AssetResource::WorkspaceFile {
                    thread_id: "runtime-thread".to_owned(),
                    path: "big.mp3".to_owned(),
                },
                workspace_root: Some(preview_root),
            })
            .await
            .expect("oversized workspace audio may receive a capability");
        let mut asset_parts = issued.relative_url.rsplitn(2, '/');
        let asset_path = asset_parts.next().expect("asset filename");
        let asset_token = asset_parts.next().expect("asset token path");
        let asset_token = asset_token.rsplit('/').next().expect("asset token");
        let too_large = runtime
            .asset(asset_token.to_owned(), asset_path.to_owned())
            .await
            .err()
            .expect("oversized workspace file must not be served")
            .into_response();
        assert_eq!(too_large.status(), StatusCode::PAYLOAD_TOO_LARGE);
        let body = axum::body::to_bytes(too_large.into_body(), 4096)
            .await
            .expect("error body");
        assert!(
            String::from_utf8_lossy(&body).contains("AssetTooLargeError"),
            "{body:?}"
        );

        let favicon_root = state.path().join("favicon-project");
        tokio::fs::create_dir_all(&favicon_root)
            .await
            .expect("favicon project should create");
        let issued = runtime
            .asset_access
            .issue(AssetIssueRequest {
                resource: AssetResource::ProjectFavicon {
                    cwd: favicon_root.to_string_lossy().into_owned(),
                },
                workspace_root: None,
            })
            .await
            .expect("fallback favicon URL should issue");
        let mut asset_parts = issued.relative_url.rsplitn(2, '/');
        let asset_path = asset_parts.next().expect("favicon filename");
        let asset_token = asset_parts.next().expect("favicon token path");
        let asset_token = asset_token.rsplit('/').next().expect("favicon token");
        let favicon = runtime
            .asset(asset_token.to_string(), asset_path.to_string())
            .await
            .expect("fallback favicon should resolve");
        assert_eq!(favicon.content_type, "image/svg+xml");
        assert!(favicon.bytes.starts_with(b"<svg"));

        let diagnostics = runtime
            .diagnostic_logs("frontend runtime test".to_string(), false)
            .await
            .expect("diagnostic bundle should build");
        assert!(diagnostics.filename.ends_with(".zip"));
        assert!(diagnostics.bytes.starts_with(b"PK"));

        let callback_database = callbacks.repositories.database().clone();
        callback_database
            .call(|connection| {
                connection.execute_batch(
                    "ALTER TABLE projection_projects RENAME TO projection_projects_unavailable",
                )?;
                Ok(())
            })
            .await
            .expect("project table should become unavailable");
        assert!(
            callbacks
                .workspace_for_thread("runtime-thread")
                .await
                .is_err()
        );
        assert!(
            asset_context
                .resolve_workspace_root("runtime-thread")
                .await
                .is_err()
        );
        callback_database
            .call(|connection| {
                connection.execute_batch(
                    "ALTER TABLE projection_projects_unavailable RENAME TO projection_projects;\
                     ALTER TABLE projection_threads RENAME TO projection_threads_unavailable",
                )?;
                Ok(())
            })
            .await
            .expect("thread table should become unavailable");
        assert!(
            callbacks
                .workspace_for_thread("runtime-thread")
                .await
                .is_err()
        );
        assert!(
            asset_context
                .resolve_workspace_root("runtime-thread")
                .await
                .is_err()
        );
        callback_database
            .call(|connection| {
                connection.execute_batch(
                    "ALTER TABLE projection_threads_unavailable RENAME TO projection_threads",
                )?;
                Ok(())
            })
            .await
            .expect("thread table should restore");

        runtime.shutdown().await;
        let discovery = crate::production::server_terminal::ProductionServerControl::call(
            runtime.server_control.as_ref(),
            "server.getProviderCapabilities",
            json!({"instanceId":"cursor","cwd":state.path()}),
            CancellationToken::new(),
        )
        .await
        .unwrap_err();
        assert_eq!(discovery["_tag"], "ServerProviderCapabilitiesError");
        assert!(
            discovery["reason"]
                .as_str()
                .unwrap()
                .contains("shutting down")
        );
    }

    #[tokio::test]
    async fn production_runtime_shutdown_cancels_owned_worktree_catalog_pollers() {
        let state = TempDir::new().expect("temporary state directory");
        let repository = state.path().join("catalog-runtime-project");
        std::fs::create_dir(&repository).expect("repository directory");
        let git = |args: &[&str]| {
            let output = std::process::Command::new("git")
                .args(args)
                .current_dir(&repository)
                .env("GIT_AUTHOR_NAME", "BiBCode Test")
                .env("GIT_AUTHOR_EMAIL", "bibcode@example.invalid")
                .env("GIT_COMMITTER_NAME", "BiBCode Test")
                .env("GIT_COMMITTER_EMAIL", "bibcode@example.invalid")
                .output()
                .expect("Git command");
            assert!(
                output.status.success(),
                "git {args:?} failed: {}",
                String::from_utf8_lossy(&output.stderr)
            );
        };
        git(&["init", "--quiet", "-b", "main"]);
        std::fs::write(repository.join("README.md"), "runtime catalog\n")
            .expect("repository fixture");
        git(&["add", "README.md"]);
        git(&["commit", "--quiet", "-m", "initial"]);

        let config = ServerConfig::new(state.path())
            .with_bind("127.0.0.1", 0)
            .with_unsafe_no_auth();
        hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
        let database = Database::open_in_memory().await.expect("database");
        database
            .call(|connection| {
                run_migrations(connection, None)?;
                Ok(())
            })
            .await
            .expect("migrations");
        let runtime = ProductionRuntime::start(
            &config,
            database,
            AuthService::new(&config, vec![7_u8; 32]),
            vec![9_u8; 32],
            Arc::new(crate::diagnostics::NotApplicableUiProcessObserver),
        )
        .await
        .expect("production runtime");
        runtime
            .orchestration
            .dispatch(
                serde_json::from_value(json!({
                    "type": "project.create",
                    "commandId": "catalog-runtime-project",
                    "projectId": "catalog-runtime-project",
                    "title": "Catalog runtime project",
                    "workspaceRoot": repository,
                    "defaultModelSelection": null,
                    "createdAt": "2026-08-09T00:00:00Z"
                }))
                .expect("project command"),
            )
            .await
            .expect("project creation");
        let subscription = runtime
            ._worktree_catalog
            .subscribe("catalog-runtime-project")
            .await
            .expect("catalog subscription");
        assert_eq!(runtime._worktree_catalog.active_poller_count_for_test(), 1);

        runtime.shutdown().await;

        assert_eq!(runtime._worktree_catalog.active_poller_count_for_test(), 0);
        drop(subscription);
    }

    #[tokio::test]
    async fn git_review_backend_includes_untracked_files() {
        let repository = TempDir::new().expect("temporary repository");
        assert!(
            std::process::Command::new("git")
                .args(["init", "--quiet"])
                .current_dir(repository.path())
                .status()
                .expect("git starts")
                .success()
        );
        std::fs::write(repository.path().join("untracked.txt"), "first\nsecond\n")
            .expect("write untracked fixture");

        let input = ReviewDiffPreviewInput {
            cwd: repository.path().to_string_lossy().into_owned(),
            base_ref: None,
            ignore_whitespace: Some(false),
            context_lines: None,
        };
        let preview = GitReviewBackend
            .get_diff_preview(&input)
            .await
            .expect("review succeeds")
            .expect("review preview");

        assert_eq!(preview.sources.len(), 2);
        assert_eq!(preview.sources[0].kind, "working-tree");
        assert!(preview.sources[0].diff.contains("+++ b/untracked.txt"));
        assert!(preview.sources[0].diff.contains("+first"));
        assert!(preview.sources[0].diff.contains("+second"));
        assert_eq!(preview.sources[1].kind, "branch-range");
    }

    #[tokio::test]
    async fn git_review_backend_includes_staged_changes_and_branch_range() {
        let repository = TempDir::new().expect("temporary repository");
        let git = |args: &[&str]| {
            let output = std::process::Command::new("git")
                .args(args)
                .current_dir(repository.path())
                .output()
                .expect("git starts");
            assert!(
                output.status.success(),
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&output.stderr)
            );
        };
        git(&["init", "--quiet"]);
        git(&["checkout", "--quiet", "-b", "main"]);
        git(&["config", "user.email", "test@bibcode.local"]);
        git(&["config", "user.name", "BiBCode Test"]);
        std::fs::write(repository.path().join("tracked.txt"), "base\n").expect("write base");
        git(&["add", "tracked.txt"]);
        git(&["commit", "--quiet", "-m", "base"]);
        git(&["switch", "--quiet", "-c", "feature"]);
        std::fs::write(repository.path().join("branch.txt"), "feature\n").expect("write branch");
        git(&["add", "branch.txt"]);
        git(&["commit", "--quiet", "-m", "feature"]);
        std::fs::write(repository.path().join("tracked.txt"), "staged\n").expect("write staged");
        git(&["add", "tracked.txt"]);

        let input = ReviewDiffPreviewInput {
            cwd: repository.path().to_string_lossy().into_owned(),
            base_ref: None,
            ignore_whitespace: Some(false),
            context_lines: None,
        };
        for (mnemonic, no_prefix, source, destination) in [
            ("true", "false", "a/", "b/"),
            ("false", "true", "a/", "b/"),
            ("false", "false", "before/", "after/"),
        ] {
            git(&["config", "diff.mnemonicPrefix", mnemonic]);
            git(&["config", "diff.noprefix", no_prefix]);
            git(&["config", "diff.srcPrefix", source]);
            git(&["config", "diff.dstPrefix", destination]);
            let config_path = repository.path().join(".git/config");
            let config_before = std::fs::read(&config_path).expect("repository config");

            let preview = GitReviewBackend
                .get_diff_preview(&input)
                .await
                .expect("review succeeds")
                .expect("review preview");

            assert!(preview.sources[0].diff.contains("--- a/tracked.txt"));
            assert!(preview.sources[0].diff.contains("+++ b/tracked.txt"));
            assert!(preview.sources[0].diff.contains("+staged"));
            assert_eq!(preview.sources[1].base_ref.as_deref(), Some("main"));
            assert!(preview.sources[1].diff.contains("+++ b/branch.txt"));
            assert!(preview.sources[1].diff.contains("+feature"));
            assert_eq!(
                std::fs::read(config_path).expect("config after review"),
                config_before,
                "review must not rewrite the repository's display settings"
            );
        }
    }

    #[test]
    fn review_diff_helpers_cover_empty_binary_text_and_whitespace_options() {
        assert_eq!(
            review_diff_args(
                ReviewDiffOptions {
                    ignore_whitespace: true,
                    context_lines: None,
                },
                &["main...HEAD"],
                false,
            ),
            vec![
                "diff",
                "--no-ext-diff",
                "--patch",
                "--minimal",
                "--full-index",
                "--ignore-all-space",
                "main...HEAD",
            ]
        );
        assert_eq!(
            review_diff_args(ReviewDiffOptions::default(), &[], true),
            vec![
                "diff",
                "--no-ext-diff",
                "--patch",
                "--minimal",
                "--full-index",
                "--"
            ]
        );
        assert_eq!(
            review_diff_args(
                ReviewDiffOptions {
                    ignore_whitespace: false,
                    context_lines: Some(0),
                },
                &["from^{commit}", "to^{commit}"],
                true,
            ),
            vec![
                "diff",
                "--no-ext-diff",
                "--patch",
                "--minimal",
                "--full-index",
                "-U0",
                "from^{commit}",
                "to^{commit}",
                "--",
            ]
        );
        assert_eq!(join_review_diffs("", ""), "");
        assert_eq!(join_review_diffs("left\n", "right\n"), "left\nright");
        assert!(binary_untracked_diff("image.bin").contains("Binary files"));
        assert!(text_untracked_diff("empty.txt", "").contains("+1,0"));
        assert!(text_untracked_diff("lines.txt", "first\nsecond\n").contains("+second\n"));
        assert!(
            text_untracked_diff("unterminated.txt", "last")
                .contains("\\ No newline at end of file")
        );

        let source = review_source(
            "working-tree",
            "working-tree",
            "Dirty worktree",
            Some("HEAD".to_owned()),
            None,
            "diff".to_owned(),
            true,
        );
        assert_eq!(source.id, "working-tree");
        assert_eq!(source.context_lines, None);
        assert_eq!(source.diff_hash.len(), 64);
        assert!(source.truncated);
        assert!(now_millis() > 0);
        assert!(now_iso().contains('T'));
    }

    #[tokio::test]
    async fn git_review_backend_returns_an_empty_preview_outside_a_repository() {
        let directory = TempDir::new().expect("temporary directory");
        let preview = GitReviewBackend
            .get_diff_preview(&ReviewDiffPreviewInput {
                cwd: directory.path().to_string_lossy().into_owned(),
                base_ref: None,
                ignore_whitespace: None,
                context_lines: None,
            })
            .await
            .expect("review succeeds")
            .expect("review preview");

        assert!(preview.sources.is_empty());
        assert!(preview.generated_at > 0);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn review_diff_commands_ignore_appimage_environment() {
        use crate::test_support::appimage_environment::{
            ENVIRONMENT_CASES, assert_child_environment, check_inherited_environment,
        };
        use crate::test_support::reexec;

        const FIXTURE: &str = "BIBCODE_REVIEW_ENVIRONMENT_FIXTURE";
        const TEST: &str =
            "production::runtime::tests::review_diff_commands_ignore_appimage_environment";
        if let Some(child) = reexec::enter(TEST, "review-diff") {
            let directory = PathBuf::from(std::env::var_os(FIXTURE).expect("review fixture path"));
            crate::test_support::run_on_current_thread(async {
                assert_eq!(
                    run_review_diff(
                        &directory.to_string_lossy(),
                        review_diff_args(ReviewDiffOptions::default(), &["HEAD"], true),
                    )
                    .await
                    .expect("tracked review diff")
                    .diff,
                    "tracked review fixture\n"
                );
                let untracked = untracked_review_diff(
                    &directory.to_string_lossy(),
                    MAX_REVIEW_SOURCE_DIFF_BYTES,
                )
                .await
                .expect("untracked review diff");
                assert!(untracked.diff.contains("+++ b/untracked.txt"));
                assert!(untracked.diff.contains("+untracked review fixture"));
                assert!(!untracked.truncated);
            });
            child.complete();
            return;
        }

        check_inherited_environment(TEST, ENVIRONMENT_CASES, |expected| {
            let directory = tempfile::tempdir().expect("review fixture directory");
            let executable = directory.path().join("git");
            crate::test_support::executable_fixture::write_executable(
                &executable,
                concat!(
                    "#!/bin/sh\n",
                    "[ \"$1\" = -C ] || exit 1\n",
                    "review_cwd=\"$2\"\n",
                    "shift 2\n",
                    "while [ \"$1\" = -c ]; do shift 2; done\n",
                    "case \"$1\" in\n",
                    "  diff) /usr/bin/env -0 > \"$review_cwd/tracked.environment\"; printf 'tracked review fixture\\n' ;;\n",
                    "  ls-files) /usr/bin/env -0 > \"$review_cwd/untracked.environment\"; printf 'untracked.txt\\0' ;;\n",
                    "  *) exit 1 ;;\n",
                    "esac\n",
                ),
            );
            std::fs::write(
                directory.path().join("untracked.txt"),
                "untracked review fixture\n",
            )
            .expect("untracked file fixture");
            reexec::run(TEST, "review-diff", None, |command| {
                command
                    .env(FIXTURE, directory.path())
                    .env("PATH", directory.path());
            });
            let mut expected = expected.clone();
            expected.insert("PATH", Some(directory.path().as_os_str().to_owned()));
            for capture in ["tracked.environment", "untracked.environment"] {
                assert_child_environment(
                    &std::fs::read(directory.path().join(capture)).expect("review environment"),
                    &expected,
                );
            }
        });
    }

    #[tokio::test]
    async fn untracked_review_diff_marks_binary_and_oversized_files() {
        let repository = TempDir::new().expect("temporary repository");
        assert!(
            std::process::Command::new("git")
                .args(["init", "--quiet"])
                .current_dir(repository.path())
                .status()
                .expect("git starts")
                .success()
        );
        std::fs::write(repository.path().join("binary.dat"), b"binary\0payload")
            .expect("binary fixture");
        std::fs::write(
            repository.path().join("oversized.dat"),
            vec![b'x'; MAX_UNTRACKED_REVIEW_FILE_BYTES as usize + 1],
        )
        .expect("oversized fixture");

        let diff = untracked_review_diff(
            &repository.path().to_string_lossy(),
            MAX_REVIEW_SOURCE_DIFF_BYTES,
        )
        .await
        .expect("untracked diff");
        assert!(diff.diff.contains("binary.dat"));
        assert!(diff.diff.contains("oversized.dat"));
        assert!(diff.truncated);
    }

    #[cfg(target_os = "linux")]
    const REVIEW_SPAWN_TEST: &str =
        "production::runtime::tests::review_diffs_spawn_git_without_copying_the_server";
    #[cfg(target_os = "linux")]
    const REVIEW_BENCH_TEST: &str = "production::runtime::tests::review_diff_timing_by_host_size";

    /// A repository with a modified tracked file and an untracked one, and an AppImage
    /// launch environment for re-executing `test` against it.
    #[cfg(target_os = "linux")]
    fn run_review_case_as_appimage(
        test: &str,
        phase: &str,
        configure: impl FnOnce(&mut std::process::Command),
    ) {
        use crate::test_support::{fork_probe, isolated_git_config::IsolatedGitConfig, reexec};

        let config = IsolatedGitConfig::new();
        let root = TempDir::new().expect("fixture root");
        let repository = root.path().join("repository");
        std::fs::create_dir_all(&repository).expect("repository directory");
        let git = |args: &[&str]| {
            let mut command = std::process::Command::new("git");
            config.apply_to_command(&mut command);
            let status = command
                .args(args)
                .current_dir(&repository)
                .status()
                .expect("git starts");
            assert!(status.success(), "git {args:?}");
        };
        git(&["init", "--quiet"]);
        std::fs::write(repository.join("tracked.txt"), "one\n").expect("tracked file");
        git(&["add", "tracked.txt"]);
        git(&[
            "-c",
            "user.name=Review",
            "-c",
            "user.email=review@example.invalid",
            "commit",
            "--quiet",
            "-m",
            "fixture",
        ]);
        std::fs::write(repository.join("tracked.txt"), "one\ntwo\n").expect("modified file");
        std::fs::write(repository.join("untracked.txt"), "new\n").expect("untracked file");
        let environment = fork_probe::appimage_environment(root.path(), &[]);
        reexec::run(test, phase, None, |command| {
            config.apply_to_command(command);
            configure(command);
            command
                .envs(environment)
                .env("BIBCODE_TEST_REVIEW_REPOSITORY", &repository);
        });
    }

    #[cfg(target_os = "linux")]
    fn review_repository() -> String {
        std::env::var("BIBCODE_TEST_REVIEW_REPOSITORY").expect("review repository")
    }

    #[cfg(target_os = "linux")]
    async fn review_both_diffs(repository: &str) {
        let tracked = run_review_diff(
            repository,
            review_diff_args(ReviewDiffOptions::default(), &[], true),
        )
        .await
        .expect("tracked review diff");
        assert!(tracked.diff.contains("+two"), "{}", tracked.diff);
        let untracked = untracked_review_diff(repository, MAX_REVIEW_SOURCE_DIFF_BYTES)
            .await
            .expect("untracked review diff");
        assert!(
            untracked.diff.contains("untracked.txt"),
            "{}",
            untracked.diff
        );
    }

    /// Review Git commands must not copy the server (#85): inside the AppImage they get a
    /// PATH of their own, which made Rust fork for the bare `git`.
    #[cfg(target_os = "linux")]
    #[test]
    fn review_diffs_spawn_git_without_copying_the_server() {
        use crate::test_support::{fork_probe, reexec};

        let Some(child) = reexec::enter(REVIEW_SPAWN_TEST, "appimage") else {
            run_review_case_as_appimage(REVIEW_SPAWN_TEST, "appimage", |_| {});
            return;
        };
        let region = fork_probe::TouchedRegion::new();
        region.assert_detects_a_fork();
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("Tokio runtime")
            .block_on(review_both_diffs(&review_repository()));
        let faults = region.rewrite_faults();
        assert!(
            faults < fork_probe::NO_COPY_FAULTS,
            "a review Git child copied the server: {faults} write faults on {} pages",
            region.pages()
        );
        child.complete();
    }

    /// `cargo test -p bibcode-server --lib -- --ignored --nocapture review_diff_timing`
    /// prints the median time of one tracked and one untracked review diff with an idle
    /// host and with a host that holds 4 GiB of touched heap.
    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "benchmark"]
    fn review_diff_timing_by_host_size() {
        use crate::test_support::reexec;

        for (phase, heap_gib) in [("small", 0), ("large", 4)] {
            if let Some(child) = reexec::enter(REVIEW_BENCH_TEST, phase) {
                let heap = (0..heap_gib * 1024)
                    .map(|_| vec![1_u8; 1 << 20])
                    .collect::<Vec<_>>();
                let repository = review_repository();
                let mut samples = tokio::runtime::Builder::new_multi_thread()
                    .enable_all()
                    .build()
                    .expect("Tokio runtime")
                    .block_on(async {
                        let mut samples = Vec::new();
                        for _ in 0..15 {
                            let started = std::time::Instant::now();
                            review_both_diffs(&repository).await;
                            samples.push(started.elapsed());
                        }
                        samples
                    });
                samples.sort();
                let results = std::env::var_os("BIBCODE_BENCH_RESULTS").expect("results path");
                let mut existing = std::fs::read_to_string(&results).unwrap_or_default();
                existing.push_str(&format!(
                    "heap={heap_gib}GiB review diffs median={:?} min={:?} max={:?}\n",
                    samples[samples.len() / 2],
                    samples[0],
                    samples[samples.len() - 1],
                ));
                std::fs::write(results, existing).expect("benchmark results");
                std::hint::black_box(&heap);
                child.complete();
                return;
            }
        }
        let results = TempDir::new().expect("results directory");
        let path = results.path().join("results");
        for phase in ["small", "large"] {
            run_review_case_as_appimage(REVIEW_BENCH_TEST, phase, |command| {
                command
                    .arg("--include-ignored")
                    .env("BIBCODE_BENCH_RESULTS", &path);
            });
        }
        print!(
            "{}",
            std::fs::read_to_string(path).expect("benchmark results")
        );
    }

    #[tokio::test]
    async fn git_review_maps_process_detached_head_and_unreadable_file_edges() {
        #[cfg(unix)]
        use std::os::unix::fs::PermissionsExt;

        assert!(
            run_review_diff(
                "\0",
                review_diff_args(ReviewDiffOptions::default(), &["HEAD"], true)
            )
            .await
            .is_err()
        );
        assert!(
            untracked_review_diff("\0", MAX_REVIEW_SOURCE_DIFF_BYTES)
                .await
                .is_err()
        );
        assert!(
            format!("{:?}", internal_error("injected review error"))
                .contains("injected review error")
        );

        let repository = TempDir::new().expect("temporary repository");
        let git = |args: &[&str]| {
            let output = std::process::Command::new("git")
                .args(args)
                .current_dir(repository.path())
                .output()
                .expect("git starts");
            assert!(
                output.status.success(),
                "git {args:?} failed: {}",
                String::from_utf8_lossy(&output.stderr)
            );
        };
        git(&["init", "--quiet"]);
        git(&["checkout", "--quiet", "-b", "main"]);
        git(&["config", "user.email", "test@bibcode.local"]);
        git(&["config", "user.name", "BiBCode Test"]);
        std::fs::write(repository.path().join("tracked.txt"), "base\n").expect("tracked file");
        git(&["add", "tracked.txt"]);
        git(&["commit", "--quiet", "-m", "base"]);
        git(&["checkout", "--quiet", "--detach", "HEAD"]);

        let detached = GitReviewBackend
            .get_diff_preview(&ReviewDiffPreviewInput {
                cwd: repository.path().to_string_lossy().into_owned(),
                base_ref: Some("main".to_owned()),
                ignore_whitespace: None,
                context_lines: None,
            })
            .await
            .expect("detached review")
            .expect("detached preview");
        assert_eq!(detached.sources[1].head_ref.as_deref(), Some("HEAD"));

        #[cfg(unix)]
        {
            let unreadable = repository.path().join("unreadable.txt");
            std::fs::write(&unreadable, "secret\n").expect("unreadable fixture");
            std::fs::set_permissions(&unreadable, std::fs::Permissions::from_mode(0o000))
                .expect("remove read permission");
            let result = untracked_review_diff(
                &repository.path().to_string_lossy(),
                MAX_REVIEW_SOURCE_DIFF_BYTES,
            )
            .await;
            std::fs::set_permissions(&unreadable, std::fs::Permissions::from_mode(0o600))
                .expect("restore read permission");
            assert!(result.is_err());
        }
    }

    #[test]
    fn review_diffs_over_the_bound_are_cut_at_a_file_boundary() {
        let first = format!("diff --git a/one b/one\n+{}\n", "1".repeat(40));
        let second = format!("diff --git a/two b/two\n+{}\n", "2".repeat(40));
        let diff = format!("{first}{second}");
        assert_eq!(
            bound_review_diff(diff.clone(), diff.len(), false),
            (diff.clone(), false)
        );
        let (cut, truncated) = bound_review_diff(diff.clone(), first.len() + 16, false);
        assert!(truncated);
        assert_eq!(cut, first);
        let (empty, truncated) = bound_review_diff(diff, 10, false);
        assert!(truncated);
        assert!(empty.is_empty());
    }

    #[tokio::test]
    async fn review_capture_stops_reading_at_the_cap_plus_one_probe_byte() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        struct Endless(Arc<AtomicUsize>);
        impl tokio::io::AsyncRead for Endless {
            fn poll_read(
                self: Pin<&mut Self>,
                _cx: &mut std::task::Context<'_>,
                buf: &mut tokio::io::ReadBuf<'_>,
            ) -> std::task::Poll<std::io::Result<()>> {
                let bytes = vec![b'x'; buf.remaining()];
                self.0.fetch_add(bytes.len(), Ordering::Relaxed);
                buf.put_slice(&bytes);
                std::task::Poll::Ready(Ok(()))
            }
        }
        let read = Arc::new(AtomicUsize::new(0));
        let (diff, truncated) = tokio::time::timeout(
            Duration::from_secs(1),
            capture_review_diff(Endless(Arc::clone(&read)), 128),
        )
        .await
        .expect("never wait for EOF on an oversized diff")
        .expect("capture");
        assert_eq!(read.load(Ordering::Relaxed), 129);
        assert!(truncated);
        assert!(diff.len() <= 128);

        let first = "diff --git a/one b/one\n+one\n";
        let second = format!("diff --git a/two b/two\n+{}\n", "x".repeat(1000));
        let input = format!("{first}{second}");
        let (diff, truncated) = capture_review_diff(input.as_bytes(), first.len() + 32)
            .await
            .expect("capture bounded diff");
        assert!(truncated);
        assert_eq!(diff, first, "the incomplete last file is discarded");
    }

    /// A repository whose `lines.txt` changed one line in the middle of twenty, committed as
    /// `base` and then modified in the working tree.
    fn review_context_repository() -> TempDir {
        let repository = TempDir::new().expect("temporary repository");
        let git = |args: &[&str]| {
            let output = std::process::Command::new("git")
                .args(args)
                .current_dir(repository.path())
                .output()
                .expect("git starts");
            assert!(
                output.status.success(),
                "git {args:?} failed: {}",
                String::from_utf8_lossy(&output.stderr)
            );
        };
        git(&["init", "--quiet"]);
        git(&["checkout", "--quiet", "-b", "main"]);
        git(&["config", "user.email", "test@bibcode.local"]);
        git(&["config", "user.name", "BiBCode Test"]);
        let lines = (1..=20)
            .map(|line| format!("line {line}\n"))
            .collect::<String>();
        std::fs::write(repository.path().join("lines.txt"), &lines).expect("base file");
        git(&["add", "lines.txt"]);
        git(&["commit", "--quiet", "-m", "base"]);
        std::fs::write(
            repository.path().join("lines.txt"),
            lines.replace("line 10\n", "line ten\n"),
        )
        .expect("modified file");
        repository
    }

    fn review_input(repository: &TempDir, context_lines: Option<u8>) -> ReviewDiffPreviewInput {
        ReviewDiffPreviewInput {
            cwd: repository.path().to_string_lossy().into_owned(),
            base_ref: None,
            ignore_whitespace: Some(false),
            context_lines,
        }
    }

    #[tokio::test]
    async fn review_diffs_carry_full_object_ids_and_honour_context_lines() {
        let repository = review_context_repository();
        let service = ReviewService::new(Arc::new(GitReviewBackend));
        let default = service
            .get_diff_preview(review_input(&repository, None))
            .await
            .expect("default review");
        let index_line = default.sources[0]
            .diff
            .lines()
            .find(|line| line.starts_with("index "))
            .expect("index line");
        let ids = index_line["index ".len()..]
            .split(' ')
            .next()
            .expect("object id range");
        let (from, to) = ids.split_once("..").expect("two object ids");
        for id in [from, to] {
            assert!(
                id.len() == 40 || id.len() == 64,
                "the index line carries full object ids: {index_line}"
            );
        }
        assert_eq!(default.sources[0].context_lines, None);
        assert!(default.sources[0].diff.contains("@@ -7,7 +7,7 @@"));

        let none = service
            .get_diff_preview(review_input(&repository, Some(0)))
            .await
            .expect("zero context review");
        assert!(none.sources[0].diff.contains("@@ -10 +10 @@"));
        assert_eq!(none.sources[0].context_lines, Some(0));
        let wide = service
            .get_diff_preview(review_input(&repository, Some(7)))
            .await
            .expect("wide context review");
        assert!(wide.sources[0].diff.contains("@@ -3,15 +3,15 @@"));
        assert_eq!(wide.sources[0].context_lines, Some(7));
        assert_eq!(wide.sources[1].context_lines, Some(7));
        let encoded = serde_json::to_value(&default.sources[0]).expect("source encodes");
        assert!(
            encoded.get("contextLines").is_none(),
            "an omitted count is not echoed"
        );
    }

    #[tokio::test]
    async fn review_diffs_refuse_out_of_range_context_and_option_like_base_refs() {
        let repository = review_context_repository();
        let service = ReviewService::new(Arc::new(GitReviewBackend));
        assert!(matches!(
            service
                .get_diff_preview(review_input(&repository, Some(100)))
                .await,
            Err(ReviewError::InvalidRequest(_))
        ));
        assert!(
            serde_json::from_value::<ReviewDiffPreviewInput>(json!({
                "cwd": "/repo",
                "baseRef": null,
                "ignoreWhitespace": null,
                "contextLines": -1,
            }))
            .is_err(),
            "a negative count never decodes"
        );

        let output = repository.path().join("written-by-git.txt");
        let mut input = review_input(&repository, None);
        input.base_ref = Some(format!("--output={}", output.display()));
        assert!(matches!(
            service.get_diff_preview(input.clone()).await,
            Err(ReviewError::InvalidRequest(_))
        ));
        assert!(matches!(
            GitReviewBackend.get_diff_preview(&input).await,
            Err(ReviewError::InvalidRequest(_))
        ));
        assert!(!output.exists(), "Git never saw the option");
    }

    /// A Git child that waits on its open stdin until it is killed.
    fn blocking_git() -> tokio::process::Child {
        let mut command = Command::new("git");
        command
            .args(["cat-file", "--batch"])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true);
        command.spawn().expect("git starts")
    }

    /// Review diffs and untracked listings take the shared system-configuration policy (#283).
    #[tokio::test]
    async fn review_git_runs_under_the_shared_git_environment() {
        let command = review_git(|command| {
            command.arg("diff");
        })
        .start(
            |command| std::future::ready(Ok::<_, std::io::Error>(command)),
            |_| None,
        )
        .await
        .unwrap();
        let environment: Vec<_> = command
            .as_std()
            .get_envs()
            .filter_map(|(name, value)| Some((name.to_owned(), value?.to_owned())))
            .collect();
        for variable in crate::git::git_read_environment() {
            assert!(environment.contains(&variable), "{variable:?} missing");
        }
    }

    #[tokio::test]
    async fn review_git_the_runner_stops_is_not_reported_as_a_crash() {
        let exits = crate::diagnostics::profiler::exits::CapturedExits::start();
        let repository = review_context_repository();
        // Far more than a pipe holds, so Git is still writing when the runner stops it.
        std::fs::write(
            repository.path().join("lines.txt"),
            "changed\n".repeat(256 * 1024),
        )
        .expect("large change");
        let capped = run_review_diff_bounded(
            &repository.path().to_string_lossy(),
            review_diff_args(ReviewDiffOptions::default(), &["HEAD"], true),
            16,
        )
        .await
        .expect("capped review diff");
        assert!(capped.truncated);
        assert!(!capped.succeeded, "the runner killed Git at the cap");

        let child = blocking_git();
        let failed = settle_review_git(
            child,
            std::time::Instant::now(),
            Err(std::io::Error::other("injected capture failure")),
        )
        .await;
        assert!(failed.is_err());
        assert!(
            exits.take().is_empty(),
            "a kill the runner asked for is a requested stop"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn review_git_killed_from_outside_is_reported_as_a_crash() {
        let exits = crate::diagnostics::profiler::exits::CapturedExits::start();
        let child = blocking_git();
        let pid = child.id().expect("git pid");
        // SAFETY: `pid` is the live, unreaped child spawned above.
        assert_eq!(
            unsafe { libc::kill(i32::try_from(pid).expect("pid fits"), libc::SIGKILL) },
            0
        );
        let settled =
            settle_review_git(child, std::time::Instant::now(), Ok((String::new(), false)))
                .await
                .expect("settled review diff");
        assert!(!settled.succeeded);
        assert_eq!(settled.exit_code, None);
        let findings = exits.take();
        assert_eq!(findings.len(), 1, "{findings:?}");
        assert!(findings[0].contains(&"git".to_owned()), "{findings:?}");
    }

    /// A repository with `modified.txt`, `deleted.txt`, `renamed-old.txt`, `binary.dat` and a
    /// large file committed, then modified, deleted and renamed in the working tree.
    struct VersionRepository {
        directory: TempDir,
    }

    impl VersionRepository {
        fn new() -> Self {
            let repository = Self {
                directory: TempDir::new().expect("temporary repository"),
            };
            repository.git(&["init", "--quiet"]);
            repository.git(&["config", "user.email", "test@bibcode.local"]);
            repository.git(&["config", "user.name", "BiBCode Test"]);
            repository.write("modified.txt", "before\n");
            repository.write("deleted.txt", "deleted contents\n");
            repository.write("renamed-old.txt", "renamed contents\nsecond line\n");
            std::fs::write(repository.path().join("binary.dat"), b"bin\0ary").expect("binary");
            std::fs::write(
                repository.path().join("large.txt"),
                "x".repeat(MAX_REVIEW_SOURCE_DIFF_BYTES + 1),
            )
            .expect("large file");
            repository.git(&["add", "."]);
            repository.git(&["commit", "--quiet", "-m", "base"]);
            repository.write("modified.txt", "after\n");
            std::fs::remove_file(repository.path().join("deleted.txt")).expect("delete");
            repository.git(&["mv", "renamed-old.txt", "renamed-new.txt"]);
            repository
        }

        fn path(&self) -> &Path {
            self.directory.path()
        }

        fn cwd(&self) -> String {
            self.path().to_string_lossy().into_owned()
        }

        fn write(&self, name: &str, contents: &str) {
            std::fs::write(self.path().join(name), contents).expect("fixture file");
        }

        fn git(&self, args: &[&str]) -> String {
            let output = std::process::Command::new("git")
                .args(args)
                .current_dir(self.path())
                .output()
                .expect("git starts");
            assert!(
                output.status.success(),
                "git {args:?} failed: {}",
                String::from_utf8_lossy(&output.stderr)
            );
            String::from_utf8_lossy(&output.stdout).trim().to_owned()
        }

        async fn read(&self, version: ReviewFileVersionRequest) -> ReviewFileVersion {
            self.try_read(version).await.expect("version read")
        }

        async fn try_read(
            &self,
            version: ReviewFileVersionRequest,
        ) -> Result<ReviewFileVersion, ReviewError> {
            ReviewService::new(Arc::new(GitReviewBackend))
                .read_file_version(
                    ReviewReadFileVersionInput {
                        cwd: self.cwd(),
                        version,
                    },
                    &CancellationToken::new(),
                )
                .await
        }
    }

    fn blob(oid: impl Into<String>) -> ReviewFileVersionRequest {
        ReviewFileVersionRequest::Blob { oid: oid.into() }
    }

    fn worktree(path: &str, expected_oid: impl Into<String>) -> ReviewFileVersionRequest {
        ReviewFileVersionRequest::Worktree {
            path: path.to_owned(),
            expected_oid: expected_oid.into(),
        }
    }

    fn text(contents: &str) -> ReviewFileVersion {
        ReviewFileVersion::Text {
            contents: contents.to_owned(),
            byte_length: contents.len() as u64,
        }
    }

    fn unavailable(
        reason: ReviewFileVersionUnavailable,
        byte_length: Option<u64>,
    ) -> ReviewFileVersion {
        ReviewFileVersion::Unavailable {
            reason,
            byte_length,
        }
    }

    #[tokio::test]
    async fn blob_versions_read_old_sides_and_checkpoint_only_files() {
        let repository = VersionRepository::new();
        for (path, contents) in [
            ("modified.txt", "before\n"),
            ("deleted.txt", "deleted contents\n"),
            ("renamed-old.txt", "renamed contents\nsecond line\n"),
        ] {
            let oid = repository.git(&["rev-parse", &format!("HEAD:{path}")]);
            assert_eq!(repository.read(blob(oid)).await, text(contents), "{path}");
        }

        // A file that only a checkpoint holds: never committed, and gone from the checkout.
        repository.write("checkpoint-only.txt", "held by a checkpoint\n");
        crate::production::orchestration_effects::capture_checkpoint(
            repository.path(),
            "thread-versions",
            1,
        )
        .await
        .expect("checkpoint");
        std::fs::remove_file(repository.path().join("checkpoint-only.txt")).expect("delete");
        let reference =
            crate::production::orchestration_effects::checkpoint_ref("thread-versions", 1);
        let oid = repository.git(&["rev-parse", &format!("{reference}:checkpoint-only.txt")]);
        assert_eq!(
            repository.read(blob(oid)).await,
            text("held by a checkpoint\n")
        );
    }

    #[tokio::test]
    async fn blob_versions_explain_what_has_no_text() {
        let repository = VersionRepository::new();
        assert_eq!(
            repository.read(blob("1".repeat(40))).await,
            unavailable(ReviewFileVersionUnavailable::Missing, None)
        );
        for revision in ["HEAD^{tree}", "HEAD"] {
            let oid = repository.git(&["rev-parse", revision]);
            assert!(
                matches!(
                    repository.read(blob(oid)).await,
                    ReviewFileVersion::Unavailable {
                        reason: ReviewFileVersionUnavailable::NotAFile,
                        byte_length: Some(_),
                    }
                ),
                "{revision}"
            );
        }
        let large = repository.git(&["rev-parse", "HEAD:large.txt"]);
        assert_eq!(
            repository.read(blob(large)).await,
            unavailable(
                ReviewFileVersionUnavailable::TooLarge,
                Some(MAX_REVIEW_SOURCE_DIFF_BYTES as u64 + 1)
            )
        );
        let binary = repository.git(&["rev-parse", "HEAD:binary.dat"]);
        assert_eq!(
            repository.read(blob(binary)).await,
            unavailable(ReviewFileVersionUnavailable::Binary, Some(7))
        );
        for malformed in ["abc123", &"A".repeat(40), "--x"] {
            assert!(
                matches!(
                    repository.try_read(blob(malformed)).await,
                    Err(ReviewError::InvalidRequest(_))
                ),
                "{malformed}"
            );
        }
    }

    #[tokio::test]
    async fn a_cancelled_version_read_stops_before_git_runs() {
        let repository = VersionRepository::new();
        let cancellation = CancellationToken::new();
        cancellation.cancel();
        let oid = repository.git(&["rev-parse", "HEAD:modified.txt"]);
        let read = GitReviewBackend
            .read_file_version(
                &ReviewReadFileVersionInput {
                    cwd: repository.cwd(),
                    version: blob(oid),
                },
                &cancellation,
            )
            .await;
        assert!(
            matches!(&read, Err(ReviewError::Backend(message)) if message.contains("cancelled")),
            "{read:?}"
        );
    }

    #[tokio::test]
    async fn worktree_versions_check_the_patch_still_names_the_file() {
        let repository = VersionRepository::new();
        let current = repository.git(&["hash-object", "modified.txt"]);
        assert_eq!(
            repository
                .read(worktree("modified.txt", current.clone()))
                .await,
            text("after\n")
        );
        repository.write("modified.txt", "edited after the patch\n");
        assert_eq!(
            repository.read(worktree("modified.txt", current)).await,
            unavailable(ReviewFileVersionUnavailable::Changed, Some(23))
        );
        assert_eq!(
            repository
                .read(worktree("deleted.txt", "2".repeat(40)))
                .await,
            unavailable(ReviewFileVersionUnavailable::Missing, None)
        );
        for refused in ["../outside.txt", "/etc/hosts"] {
            assert!(
                matches!(
                    repository.try_read(worktree(refused, "2".repeat(40))).await,
                    Err(ReviewError::InvalidRequest(_))
                ),
                "{refused}"
            );
        }
    }

    /// A project in a subdirectory of its repository still gets patches whose paths start at
    /// the repository's top, and a worktree read names the file the same way.
    #[tokio::test]
    async fn worktree_versions_read_repository_paths_from_a_subdirectory_project() {
        let repository = VersionRepository::new();
        std::fs::create_dir(repository.path().join("sub")).expect("subdirectory");
        repository.write("sub/inner.txt", "inner before\n");
        repository.git(&["add", "sub/inner.txt"]);
        repository.git(&["commit", "--quiet", "-m", "inner"]);
        repository.write("sub/inner.txt", "inner after\n");
        let current = repository.git(&["hash-object", "sub/inner.txt"]);
        let project = repository.path().join("sub").to_string_lossy().into_owned();
        let read = GitReviewBackend
            .read_file_version(
                &ReviewReadFileVersionInput {
                    cwd: project,
                    version: worktree("sub/inner.txt", current),
                },
                &CancellationToken::new(),
            )
            .await
            .expect("read");
        assert_eq!(read, text("inner after\n"));
    }

    /// Under `core.autocrlf=true` the checkout has CRLF while Git hashes LF, so the read must
    /// hash through the path's filters to match the ID `git diff` printed.
    #[tokio::test]
    async fn worktree_versions_match_the_patch_id_under_autocrlf() {
        let repository = VersionRepository::new();
        repository.git(&["config", "core.autocrlf", "true"]);
        repository.write("crlf.txt", "one\r\ntwo\r\n");
        repository.git(&["add", "crlf.txt"]);
        repository.git(&["commit", "--quiet", "-m", "crlf"]);
        repository.write("crlf.txt", "one\r\nthree\r\n");
        let preview = GitReviewBackend
            .get_diff_preview(&ReviewDiffPreviewInput {
                cwd: repository.cwd(),
                base_ref: None,
                ignore_whitespace: None,
                context_lines: None,
            })
            .await
            .expect("review")
            .expect("preview");
        let diff = &preview.sources[0].diff;
        let section = &diff[diff.find("diff --git a/crlf.txt").expect("crlf section")..];
        let index_line = section
            .lines()
            .find(|line| line.starts_with("index "))
            .expect("index line");
        let new_id = index_line["index ".len()..]
            .split(' ')
            .next()
            .and_then(|ids| ids.split_once(".."))
            .map(|(_, new)| new.to_owned())
            .expect("new id");
        assert_eq!(
            repository.read(worktree("crlf.txt", new_id)).await,
            text("one\r\nthree\r\n")
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn worktree_versions_refuse_symlinks() {
        let repository = VersionRepository::new();
        let outside = TempDir::new().expect("outside directory");
        std::fs::write(outside.path().join("secret.txt"), "secret\n").expect("outside file");
        std::os::unix::fs::symlink(
            outside.path().join("secret.txt"),
            repository.path().join("escape.txt"),
        )
        .expect("escaping symlink");
        std::os::unix::fs::symlink("modified.txt", repository.path().join("link.txt"))
            .expect("inner symlink");
        assert!(matches!(
            repository
                .try_read(worktree("escape.txt", "2".repeat(40)))
                .await,
            Err(ReviewError::InvalidRequest(_))
        ));
        assert_eq!(
            repository.read(worktree("link.txt", "2".repeat(40))).await,
            unavailable(ReviewFileVersionUnavailable::NotAFile, None)
        );
    }

    #[test]
    fn file_version_wire_shapes_match_the_contract() {
        assert_eq!(
            serde_json::to_value(text("a")).expect("text encodes"),
            json!({ "_tag": "text", "contents": "a", "byteLength": 1 })
        );
        assert_eq!(
            serde_json::to_value(unavailable(ReviewFileVersionUnavailable::TooLarge, Some(9)))
                .expect("unavailable encodes"),
            json!({ "_tag": "unavailable", "reason": "too-large", "byteLength": 9 })
        );
        assert_eq!(
            serde_json::to_value(unavailable(ReviewFileVersionUnavailable::NotAFile, None))
                .expect("unavailable encodes"),
            json!({ "_tag": "unavailable", "reason": "not-a-file", "byteLength": null })
        );
        let input = serde_json::from_value::<ReviewReadFileVersionInput>(json!({
            "cwd": "/repo",
            "version": { "_tag": "worktree", "path": "a.txt", "expectedOid": "f".repeat(40) },
        }))
        .expect("input decodes");
        assert_eq!(input.version, worktree("a.txt", "f".repeat(40)));
    }

    /// Whether `pid` runs: a zombie still answers `kill(pid, 0)`, so this asks `ps` for its state.
    #[cfg(unix)]
    fn process_is_running(pid: i32) -> bool {
        let output = std::process::Command::new("ps")
            .args(["-o", "stat=", "-p", &pid.to_string()])
            .output()
            .expect("ps starts");
        let state = String::from_utf8_lossy(&output.stdout);
        let state = state.trim();
        !state.is_empty() && !state.starts_with('Z')
    }

    #[cfg(unix)]
    fn read_pid(path: &Path) -> Option<i32> {
        std::fs::read_to_string(path).ok()?.trim().parse().ok()
    }

    /// Opens a diff app through the runtime's `review.openDiffTool` beside an ordinary registered
    /// helper, quiesces the runtime, and checks that the app and its child still run, the
    /// helper does not, and a later launch is refused.
    #[cfg(unix)]
    async fn quiesce_leaves_open_diff_apps_running(process_tree_cleanup: ProcessTreeCleanup) {
        use crate::review::{
            DiffToolBackend, ReviewDiffToolFailureReason, ReviewDiffToolScope,
            ReviewDiffToolTarget, ReviewOpenDiffToolInput,
        };

        let state = TempDir::new().expect("state");
        let config = ServerConfig::new(state.path())
            .with_bind("127.0.0.1", 0)
            .with_unsafe_no_auth();
        hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
        let database = Database::open_in_memory().await.expect("database");
        database
            .call(|connection| {
                run_migrations(connection, None)?;
                Ok(())
            })
            .await
            .expect("migrations");
        let runtime = ProductionRuntime::start_with_process_tree_cleanup(
            &config,
            database,
            AuthService::new(&config, vec![7_u8; 32]),
            vec![9_u8; 32],
            Arc::new(crate::diagnostics::NotApplicableUiProcessObserver),
            process_tree_cleanup,
            None,
        )
        .await
        .expect("runtime");

        let repository = state.path().join("repository");
        std::fs::create_dir(&repository).expect("repository");
        let git = |args: &[&str]| {
            let output = std::process::Command::new("git")
                .args(args)
                .current_dir(&repository)
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .output()
                .expect("git starts");
            assert!(
                output.status.success(),
                "git {args:?}: {}",
                String::from_utf8_lossy(&output.stderr)
            );
        };
        git(&["init", "--quiet", "-b", "main"]);
        git(&["config", "user.email", "test@bibcode.local"]);
        git(&["config", "user.name", "BiBCode Test"]);
        std::fs::write(repository.join("tracked.txt"), "before\n").expect("file");
        git(&["add", "."]);
        git(&["commit", "--quiet", "-m", "base"]);
        std::fs::write(repository.join("tracked.txt"), "after\n").expect("change");
        // The diff app: a child it waits for, as a GUI app under `git difftool` is.
        let tool = state.path().join("tool");
        std::fs::create_dir(&tool).expect("tool directory");
        std::fs::write(
            tool.join("tool.sh"),
            "#!/bin/sh\ndir=$(dirname \"$0\")\nsleep 30 &\necho $! > \"$dir/child\"\nps -o pgid= -p $$ | tr -d ' ' > \"$dir/pgid\"\nwait\n",
        )
        .expect("tool script");
        git(&[
            "config",
            "difftool.fake.cmd",
            &format!(
                "sh '{}' \"$LOCAL\" \"$REMOTE\"",
                tool.join("tool.sh").display()
            ),
        ]);
        let cwd = repository.to_string_lossy().into_owned();

        let mut helper = Command::new("sleep")
            .arg("30")
            .kill_on_drop(true)
            .spawn()
            .expect("helper starts");
        let _helper_registration = runtime
            .terminal_services
            .terminal_manager_for_test()
            .process_attribution_registry()
            .register_identity(
                crate::diagnostics::NativeProcessSampler::process_identity(
                    helper.id().expect("helper pid"),
                )
                .expect("helper identity"),
                crate::diagnostics::ProcessRegistrationMetadata {
                    scope: crate::diagnostics::AttributionScope::External,
                    kind: crate::diagnostics::AttributionKind::Helper,
                    label: "helper".to_owned(),
                    source: crate::diagnostics::RegistrationSource::Helper,
                    driver: None,
                    survives_shutdown: false,
                },
            )
            .expect("helper registered");

        let opened = runtime
            .workspace
            .handle(
                "review.openDiffTool",
                json!({
                    "cwd": cwd,
                    "toolId": "fake",
                    "target": { "_tag": "file", "path": "tracked.txt" },
                    "scope": { "_tag": "working-tree" },
                }),
            )
            .await
            .expect("the diff app opens");
        assert_eq!(opened, json!({ "_tag": "opened" }));
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        let (difftool, child) = loop {
            if let (Some(pgid), Some(child)) =
                (read_pid(&tool.join("pgid")), read_pid(&tool.join("child")))
            {
                break (pgid, child);
            }
            assert!(std::time::Instant::now() < deadline, "the tool started");
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        };

        runtime.quiesce_for_update().await.expect("quiesced");

        // Shutdown cleanup signals a process through an identity-bound handle (a pidfd on Linux).
        // Other Unix systems have none, so cleanup there ends nothing and only the survivors'
        // half of this test applies.
        let helper_ended = !cfg!(target_os = "linux")
            || timeout(std::time::Duration::from_secs(10), helper.wait())
                .await
                .is_ok();
        let difftool_runs = process_is_running(difftool);
        let child_runs = process_is_running(child);
        let refused = runtime
            .diff_tool_launcher
            .open_diff_tool(&ReviewOpenDiffToolInput {
                cwd,
                tool_id: "fake".to_owned(),
                target: ReviewDiffToolTarget::All,
                scope: ReviewDiffToolScope::WorkingTree,
            })
            .await;
        // SAFETY: the ID is the tool's process group, which `git difftool` leads.
        unsafe { libc::kill(-difftool, libc::SIGKILL) };

        assert!(helper_ended, "an ordinary registered helper is cleaned up");
        assert!(difftool_runs, "git difftool survives the shutdown");
        assert!(
            child_runs,
            "the diff app under git difftool survives the shutdown"
        );
        assert!(
            matches!(
                refused,
                Err(ReviewError::DiffTool(ref failure))
                    if failure.reason == ReviewDiffToolFailureReason::ShuttingDown
            ),
            "{refused:?}"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn quiesce_in_an_embedded_host_leaves_open_diff_apps_running() {
        quiesce_leaves_open_diff_apps_running(ProcessTreeCleanup::EmbeddedHost).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn quiesce_in_a_standalone_server_leaves_open_diff_apps_running() {
        // A standalone server kills every descendant of its process, so this runs alone.
        let Some(isolated) = crate::test_support::reexec::in_own_process(
            "production::runtime::tests::quiesce_in_a_standalone_server_leaves_open_diff_apps_running",
        ) else {
            return;
        };
        quiesce_leaves_open_diff_apps_running(ProcessTreeCleanup::StandaloneServer).await;
        isolated.complete();
    }

    /// R17: a Git write still running at shutdown is stopped, and its `index.lock` is gone when
    /// quiescence returns. The write is a `git add` whose clean filter never finishes.
    async fn start_quiesce_runtime(state: &TempDir) -> ProductionRuntime {
        start_quiesce_runtime_with(
            ServerConfig::new(state.path())
                .with_bind("127.0.0.1", 0)
                .with_unsafe_no_auth(),
        )
        .await
    }

    async fn start_quiesce_runtime_with(config: ServerConfig) -> ProductionRuntime {
        hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
        let database = Database::open_in_memory().await.expect("database");
        database
            .call(|connection| {
                run_migrations(connection, None)?;
                Ok(())
            })
            .await
            .expect("migrations");
        ProductionRuntime::start(
            &config,
            database,
            AuthService::new(&config, vec![7_u8; 32]),
            vec![9_u8; 32],
            Arc::new(crate::diagnostics::NotApplicableUiProcessObserver),
        )
        .await
        .expect("runtime")
    }

    /// R26: a pull-request lookup still running at shutdown ends, and its forge CLI is gone,
    /// when quiescence returns.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn quiesce_in_stops_a_running_pull_request_lookup() {
        let state = TempDir::new().expect("state");
        let bin = state.path().join("bin");
        let worktree = state.path().join("worktree");
        let pid_file = state.path().join("gh-pid");
        std::fs::create_dir(&bin).expect("bin");
        std::fs::create_dir(&worktree).expect("worktree");
        crate::test_support::TestSandbox::write_executable(
            &bin.join("gh"),
            &format!(
                "#!/bin/sh\ncase \"$1:$2\" in\n  pr:list) echo $$ > '{}.tmp'; mv '{0}.tmp' '{0}'; exec sleep 30 ;;\n  *) exit 64 ;;\nesac\n",
                pid_file.display()
            ),
        );
        let runtime = start_quiesce_runtime_with(
            ServerConfig::new(state.path())
                .with_bind("127.0.0.1", 0)
                .with_unsafe_no_auth()
                .with_hosting_executable_dir_for_integration_test(bin),
        )
        .await;

        let lookup = tokio::spawn({
            let pull_requests = runtime.shared_pull_requests.clone();
            async move {
                pull_requests
                    .resolve_current_optional_shared(
                        crate::source_control::ResolvePullRequestInput {
                            cwd: worktree,
                            provider: crate::source_control::ProviderKind::Github,
                            reference: "main".into(),
                        },
                        &CancellationToken::new(),
                    )
                    .await
            }
        });
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        let pid = loop {
            if let Ok(pid) = std::fs::read_to_string(&pid_file) {
                break pid.trim().to_owned();
            }
            assert!(std::time::Instant::now() < deadline, "the lookup started");
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        };
        let alive = |pid: &str| {
            std::process::Command::new("kill")
                .args(["-0", pid])
                .status()
                .expect("kill runs")
                .success()
        };
        assert!(alive(&pid), "the forge CLI runs");

        runtime.quiesce_for_update().await.expect("quiesced");

        assert!(!alive(&pid), "the forge CLI outlived quiescence");
        let error = timeout(std::time::Duration::from_secs(5), lookup)
            .await
            .expect("the lookup has returned")
            .expect("lookup task")
            .expect_err("the lookup was cancelled");
        assert_eq!(&*error.detail, "The pull-request lookup was cancelled.");
    }

    /// A write whose stop outlasts both shutdown waits keeps quiescence incomplete: a later
    /// call waits for it again and succeeds only once it has settled.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn index_lock_cleanup_quiesce_never_succeeds_while_a_write_is_pending() {
        let state = TempDir::new().expect("state");
        let runtime = start_quiesce_runtime(&state).await;
        let write = runtime.git_repository.hold_write_for_test();

        let first = runtime.quiesce_for_update().await;
        let second = runtime.quiesce_for_update().await;

        assert!(
            first.is_err(),
            "the first quiesce reports the pending write"
        );
        assert!(
            second.is_err(),
            "a second quiesce must not succeed while the write is pending"
        );
        drop(write);
        runtime
            .quiesce_for_update()
            .await
            .expect("quiesced once the write settled");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn index_lock_cleanup_quiesce_stops_a_running_git_write() {
        let state = TempDir::new().expect("state");
        let runtime = start_quiesce_runtime(&state).await;

        let git_config = crate::test_support::isolated_git_config::IsolatedGitConfig::new();
        let repository = state.path().join("repository");
        let started = state.path().join("filter-started");
        std::fs::create_dir(&repository).expect("repository");
        let git = |args: &[&str]| {
            let mut command = std::process::Command::new("git");
            git_config.apply_to_command(&mut command);
            let output = command
                .args(args)
                .current_dir(&repository)
                .output()
                .expect("git starts");
            assert!(
                output.status.success(),
                "git {args:?} failed: {}",
                String::from_utf8_lossy(&output.stderr)
            );
        };
        git(&["init", "-q", "-b", "main"]);
        git(&[
            "config",
            "filter.slow.clean",
            &format!(
                "touch '{}'; sleep 30; cat",
                started.to_string_lossy().replace('\\', "/")
            ),
        ]);
        std::fs::write(repository.join(".gitattributes"), "held.txt filter=slow\n")
            .expect(".gitattributes");
        std::fs::write(repository.join("held.txt"), "held\n").expect("held.txt");
        let lock = repository.join(".git").join("index.lock");

        let write = tokio::spawn({
            let (git_repository, repository) = (runtime.git_repository.clone(), repository.clone());
            async move {
                git_repository
                    .stage_files(
                        &repository,
                        &["held.txt".to_owned()],
                        &CancellationToken::new(),
                    )
                    .await
            }
        });
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
        while !started.exists() {
            assert!(std::time::Instant::now() < deadline, "the write started");
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        assert!(lock.exists(), "the write holds index.lock");

        runtime.quiesce_for_update().await.expect("quiesced");

        assert!(!lock.exists(), "no index.lock remains after quiescence");
        assert_eq!(session_state(&state), "clean");
        let staged = timeout(std::time::Duration::from_secs(1), write)
            .await
            .expect("the write has returned")
            .expect("write task");
        assert!(staged.is_err(), "the stopped write failed: {staged:?}");
    }

    /// The Profiler session's recorded state: `clean`, or `stopping` for an incomplete
    /// shutdown.
    fn session_state(state: &TempDir) -> String {
        let session = crate::diagnostics::profiler::profiler_dir(
            &ServerConfig::new(state.path()).state_dir(),
        )
        .join("session.json");
        let record: Value =
            serde_json::from_slice(&std::fs::read(session).expect("session record"))
                .expect("session JSON");
        record["state"].as_str().expect("session state").to_owned()
    }

    #[cfg(unix)]
    #[derive(Clone, Default)]
    struct CapturedLog(Arc<std::sync::Mutex<Vec<u8>>>);

    #[cfg(unix)]
    impl std::io::Write for CapturedLog {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0.lock().expect("log lock").extend_from_slice(bytes);
            Ok(bytes.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    /// A leftover lock BiBCode could not delete does not block an update. Quiescence succeeds,
    /// logs an error naming the worktree, and a later quiesce checks the lock again.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn index_lock_cleanup_quiesce_succeeds_with_a_leftover_lock() {
        use std::os::unix::fs::PermissionsExt;
        // SAFETY: geteuid has no preconditions.
        if unsafe { libc::geteuid() } == 0 {
            eprintln!("skipped: root deletes from a read-only folder");
            return;
        }
        let state = TempDir::new().expect("state");
        let runtime = start_quiesce_runtime(&state).await;
        let worktree = state.path().join("worktree");
        let git_dir = worktree.join(".git");
        std::fs::create_dir_all(&git_dir).expect("Git directory");
        let lock = git_dir.join("index.lock");
        std::fs::write(&lock, "").expect("the leftover lock");
        runtime.git_repository.leave_lock_for_test(&lock, &worktree);
        std::fs::set_permissions(&git_dir, std::fs::Permissions::from_mode(0o555))
            .expect("read-only Git directory");
        let log = CapturedLog::default();
        let logging = tracing::subscriber::set_default(
            tracing_subscriber::fmt()
                .with_ansi(false)
                .with_max_level(tracing::Level::ERROR)
                .with_writer({
                    let log = log.clone();
                    move || log.clone()
                })
                .finish(),
        );

        let first = runtime.quiesce_for_update().await;
        let second = runtime.quiesce_for_update().await;

        drop(logging);
        std::fs::set_permissions(&git_dir, std::fs::Permissions::from_mode(0o755))
            .expect("writable Git directory");
        assert_eq!(first, Ok(()), "a leftover lock does not block the update");
        assert_eq!(second, Ok(()), "a later quiesce still succeeds");
        assert!(lock.exists(), "the lock could not be removed");
        assert_eq!(
            session_state(&state),
            "stopping",
            "the shutdown was incomplete"
        );
        let log = String::from_utf8(log.0.lock().expect("log lock").clone()).expect("utf8");
        let named = crate::diagnostics::profiler::redact::redact_path(&worktree.to_string_lossy());
        assert_eq!(
            log.matches(named.as_str()).count(),
            2,
            "each quiesce names the worktree in an error:\n{log}"
        );
    }

    /// A plain shutdown whose Git write never stops still releases the Profiler, so the next
    /// server can record to the same state directory.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn index_lock_cleanup_shutdown_with_a_pending_write_releases_the_profiler() {
        let state = TempDir::new().expect("state");
        let runtime = start_quiesce_runtime(&state).await;
        let _write = runtime.git_repository.hold_write_for_test();

        runtime.shutdown().await;

        assert_eq!(
            session_state(&state),
            "stopping",
            "the shutdown was incomplete"
        );
        let state_dir = ServerConfig::new(state.path()).state_dir();
        let status = tokio::task::spawn_blocking(move || {
            ProfilerRuntime::start(&state_dir, tokio::sync::watch::channel(false).1, Vec::new())
                .status()
        })
        .await
        .expect("the next Profiler starts");
        assert_eq!(status["capabilities"]["storage"], "ok", "{status}");
    }
}
