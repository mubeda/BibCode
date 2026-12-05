use std::{
    fmt,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::{Value, json};
#[cfg(test)]
use tokio::sync::{Barrier, Notify};
use tokio::sync::{Mutex, RwLock, broadcast, mpsc, watch};
use tokio::time::{Instant, MissedTickBehavior};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

use crate::{
    ServerConfig,
    activity::AgentActivitySource,
    diagnostics::{TraceDiagnosticsStore, profiler::enabled_setting},
    persistence::{read_json, write_bytes_atomically, write_json_atomically},
    production::{
        agent_activity::AgentActivitySettingsHandler,
        keybindings, mcp_client_registration, provider_inventory,
        provider_maintenance::{
            ProviderMaintenance, ProviderMaintenanceTarget, ProviderUpdateLifecycleToken,
            provider_version_advanced, provider_version_regressed,
        },
        provider_runtime::resolve_provider_executable_with_environment,
        server_terminal::{JsonFuture, JsonStream, ProductionServerControl},
        tool_maintenance::{ToolMaintenance, ToolPublisher, ToolSetup},
    },
    server_settings::{ProviderSettingsState, normalize_agent_activity_settings},
};

const MAX_KEYBINDINGS: usize = 256;
/// Internal to the config event channel: each `subscribeServerConfig` stream replaces it
/// with a snapshot built in its own order, so no client ever receives it.
const CONFIG_SNAPSHOT_REFRESH_EVENT: &str = "internal.configSnapshotRefresh";
const PROVIDER_REFRESH_TTL: Duration = Duration::from_secs(5 * 60);
const PROVIDER_PROBE_TIMESTAMP_PATHS: &[&[&str]] =
    &[&["checkedAt"], &["versionAdvisory", "checkedAt"]];

enum ProviderSnapshotPublication {
    Always,
    IfChanged,
}

enum FullProviderRefreshTrigger {
    Subscription,
    SettingsChange,
    BackgroundCheck { cancellation: CancellationToken },
}

fn provider_snapshot_identity(snapshot: &Value) -> Option<(&str, &str)> {
    Some((
        snapshot.get("instanceId")?.as_str()?,
        snapshot.get("driver")?.as_str()?,
    ))
}

fn merge_provider_snapshot(
    current: Option<&Value>,
    refreshed: provider_inventory::ProviderProbeResult,
) -> Value {
    let models_authoritative = refreshed.models_authoritative;
    let session_reads = refreshed.session_reads;
    let mut next = refreshed.snapshot;
    if refreshed.rich_metadata == provider_inventory::RichMetadataOutcome::Succeeded {
        return next;
    }
    let Some(current) = current else {
        return next;
    };
    let Some(current_identity) = provider_snapshot_identity(current) else {
        return next;
    };
    if provider_snapshot_identity(&next) != Some(current_identity) {
        return next;
    }
    let antigravity = next["driver"] == "antigravity";
    // A disabled or missing instance carries nothing a past session read, nor does one whose
    // CLI, session or launch inputs failed or changed since (`SessionReads::Lost`).
    let installed_and_enabled =
        antigravity && next["installed"] != false && next["status"] != "disabled";
    let keeps_session_reads =
        installed_and_enabled && session_reads == provider_inventory::SessionReads::NotRead;
    // A session that answered without listing a model keeps the last catalog.
    let keeps_catalog =
        installed_and_enabled && session_reads != provider_inventory::SessionReads::Lost;
    if !models_authoritative
        && (keeps_catalog || !antigravity)
        && let Some(value) = current.get("models")
    {
        next["models"] = if antigravity {
            // The probed catalog stays until the next full probe; custom models follow settings.
            let probed = value
                .as_array()
                .into_iter()
                .flatten()
                .filter(|model| model["isCustom"] != true)
                .cloned()
                .collect::<Vec<_>>();
            let custom = next["models"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|model| !probed.iter().any(|listed| listed["slug"] == model["slug"]));
            let custom = custom.cloned().collect::<Vec<_>>();
            probed.into_iter().chain(custom).collect()
        } else {
            value.clone()
        };
    }
    // Only a full probe opens an Antigravity session, so the sign-in it read stays until the next.
    if keeps_session_reads
        && next["auth"]["status"] == "unknown"
        && let Some(auth) = current.get("auth")
    {
        next["auth"] = auth.clone();
        if auth["status"] == "unauthenticated"
            && next.get("message").is_none()
            && let Some(message) = current.get("message")
        {
            next["message"] = message.clone();
        }
    }
    for field in ["slashCommands", "skills", "agents"] {
        if let Some(value) = current.get(field) {
            next[field] = value.clone();
        }
    }
    // A probe that read the instance's version tells whether its chats report context usage (an
    // OpenCode 2 CLI). One that read none (a Server URL's quick probe) keeps the last answer.
    if next.get("version").and_then(Value::as_str).is_none()
        && let Some(value) = current.get("supportsContextWindowUsage")
    {
        next["supportsContextWindowUsage"] = value.clone();
    }
    next
}

fn provider_snapshot_content_eq(current: &Value, next: &Value) -> bool {
    fn equal_at_path(current: &Value, next: &Value, path: &[&str]) -> bool {
        let (Value::Object(current), Value::Object(next)) = (current, next) else {
            return current == next;
        };
        let is_ignored = |key: &str| {
            PROVIDER_PROBE_TIMESTAMP_PATHS
                .iter()
                .any(|ignored| ignored.strip_prefix(path) == Some(&[key]))
        };
        let content_len = |object: &serde_json::Map<String, Value>| {
            object.keys().filter(|key| !is_ignored(key)).count()
        };
        content_len(current) == content_len(next)
            && current.iter().all(|(key, value)| {
                if is_ignored(key) {
                    return true;
                }
                let Some(next_value) = next.get(key) else {
                    return false;
                };
                // Descend only along an ignored path; compare all other content
                // directly without cloning the inventory or allocating paths.
                let nested = PROVIDER_PROBE_TIMESTAMP_PATHS.iter().find(|ignored| {
                    ignored.starts_with(path)
                        && ignored.len() > path.len() + 1
                        && ignored[path.len()] == key
                });
                match nested {
                    Some(ignored) => equal_at_path(value, next_value, &ignored[..path.len() + 1]),
                    None => value == next_value,
                }
            })
    }
    equal_at_path(current, next, &[])
}

fn update_checks_enabled(settings: &Value) -> bool {
    settings
        .get("enableProviderUpdateChecks")
        .and_then(Value::as_bool)
        .unwrap_or(true)
}

pub(super) fn provider_update_state(
    status: &str,
    started_at: Option<&str>,
    finished_at: Option<&str>,
    message: &str,
    output: Option<&str>,
) -> Value {
    json!({
        "status": status,
        "startedAt": started_at,
        "finishedAt": finished_at,
        "message": message,
        "output": output,
    })
}

fn post_update_status(
    providers: &[Value],
    instance_id: &str,
    before_version: Option<&str>,
) -> &'static str {
    let Some(provider) = providers
        .iter()
        .find(|provider| provider["instanceId"] == instance_id)
    else {
        return "unchanged";
    };
    let driver = provider["driver"].as_str().unwrap_or_default();
    let after_version = provider["version"].as_str();
    match provider["versionAdvisory"]["status"].as_str() {
        Some("current") if provider_version_regressed(driver, before_version, after_version) => {
            "unchanged"
        }
        Some("current") => "succeeded",
        Some("behind_latest") => "unchanged",
        _ if provider_version_advanced(driver, before_version, after_version) => "succeeded",
        _ => "unchanged",
    }
}

fn provider_update_error(provider: &str, reason: impl Into<String>) -> Value {
    json!({
        "_tag": "ServerProviderUpdateError",
        "provider": provider,
        "reason": reason.into(),
    })
}

#[cfg(test)]
#[derive(Clone, Debug)]
struct ProviderProbePause {
    entered: Arc<Notify>,
    release: Arc<Notify>,
}

#[cfg(test)]
#[derive(Clone, Debug, Eq, PartialEq)]
struct ProviderUpdateVerification {
    provider: String,
    instance_id: String,
    before_version: String,
    after_version: String,
    expected_version: String,
    exit_code: i32,
    status: String,
}

#[derive(Debug)]
pub(crate) struct ProviderUpdateCheckTask {
    cancellation: CancellationToken,
    task: Mutex<Option<tokio::task::JoinHandle<()>>>,
    refresh_task: Arc<Mutex<Option<tokio::task::JoinHandle<()>>>>,
}

impl ProviderUpdateCheckTask {
    pub(crate) async fn shutdown(&self) {
        self.cancellation.cancel();
        if let Some(task) = self.task.lock().await.take() {
            let _ = task.await;
        }
        if let Some(task) = self.refresh_task.lock().await.take() {
            let _ = task.await;
        }
    }
}

impl Drop for ProviderUpdateCheckTask {
    fn drop(&mut self) {
        self.cancellation.cancel();
    }
}

#[cfg(test)]
impl ProviderProbePause {
    fn new() -> Self {
        Self {
            entered: Arc::new(Notify::new()),
            release: Arc::new(Notify::new()),
        }
    }

    async fn wait_until_entered(&self) {
        self.entered.notified().await;
    }

    fn release(&self) {
        self.release.notify_one();
    }
}

#[derive(Clone, Default)]
struct AgentActivityHandlerSlot {
    handler: Arc<RwLock<Option<Arc<dyn AgentActivitySettingsHandler>>>>,
}

impl fmt::Debug for AgentActivityHandlerSlot {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AgentActivityHandlerSlot")
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Default)]
struct UsageAccessHandlerSlot {
    handler: Arc<RwLock<Option<crate::provider_usage::ProviderUsageService>>>,
}

impl fmt::Debug for UsageAccessHandlerSlot {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("UsageAccessHandlerSlot")
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Default)]
struct ProviderRefreshState {
    last_completed: Option<Instant>,
    /// Per ACP-probed instance, when a full refresh last read its catalog and with which inputs.
    catalog_reads: std::collections::HashMap<String, (Instant, u64)>,
    /// Per Antigravity instance, the launch inputs its published session reads belong to.
    session_read_inputs: std::collections::HashMap<String, u64>,
    manual_refreshes: usize,
}

/// `settings` with each Antigravity instance's sensitive environment values read from the secret
/// store, as a chat launch reads them, instead of the redacted copy held and published here.
/// Only probes use it, so the inventory reads the account a chat runs with. Each value is read
/// on its own: one that cannot be read stays redacted, and only that instance goes unprobed.
/// Every other driver probes with the settings as they are.
async fn with_stored_secrets(state_directory: &Path, settings: &Value) -> Value {
    let store = crate::server_settings::ProviderSettingsStore::new(state_directory);
    let mut probe = settings.clone();
    let Some(instances) = probe
        .get_mut("providerInstances")
        .and_then(Value::as_object_mut)
    else {
        return probe;
    };
    for (instance_id, instance) in instances.iter_mut() {
        if instance["driver"] != "antigravity" {
            continue;
        }
        let Some(environment) = instance
            .get_mut("environment")
            .and_then(Value::as_array_mut)
        else {
            continue;
        };
        for variable in environment {
            if variable["valueRedacted"] != true {
                continue;
            }
            let Some(name) = variable["name"].as_str().map(str::to_owned) else {
                continue;
            };
            match store.stored_secret(instance_id, &name).await {
                Ok(value) => {
                    variable["value"] = Value::String(value);
                    variable["valueRedacted"] = Value::Bool(false);
                }
                Err(error) => tracing::warn!(
                    instance_id,
                    kind = ?error.kind(),
                    "a stored provider secret could not be read for the inventory probe"
                ),
            }
        }
    }
    probe
}

struct ManualFullProviderRefresh {
    state: Arc<std::sync::Mutex<ProviderRefreshState>>,
}

impl ManualFullProviderRefresh {
    fn new(state: Arc<std::sync::Mutex<ProviderRefreshState>>) -> Self {
        state
            .lock()
            .expect("provider refresh state lock")
            .manual_refreshes += 1;
        Self { state }
    }
}

impl Drop for ManualFullProviderRefresh {
    fn drop(&mut self) {
        self.state
            .lock()
            .expect("provider refresh state lock")
            .manual_refreshes -= 1;
    }
}

/// Probes providers and tools together, so startup waits for the slowest tool version probe
/// rather than the sum of them. Provider order is unchanged.
async fn probe_startup_inventory(
    settings: &Value,
    cwd: &Path,
    provider_maintenance: &ProviderMaintenance,
    tools: &ToolMaintenance,
) -> Vec<Value> {
    let (providers, ()) = tokio::join!(
        provider_inventory::probe(settings, None, cwd, provider_maintenance),
        tools.refresh(update_checks_enabled(settings), cwd),
    );
    providers
        .into_iter()
        .map(|result| result.snapshot)
        .collect()
}

#[derive(Clone, Debug)]
pub struct NativeServerControl {
    config: ServerConfig,
    auth_descriptor: Value,
    state_directory: PathBuf,
    settings_path: PathBuf,
    keybindings_path: PathBuf,
    settings: Arc<RwLock<Value>>,
    automatic_git_fetch_interval: watch::Sender<Duration>,
    profiler_enabled: watch::Sender<bool>,
    device_previews_enabled: watch::Sender<bool>,
    agent_messaging_enabled: watch::Sender<bool>,
    webhooks_enabled: watch::Sender<bool>,
    mcp_server: watch::Sender<crate::mcp::control::McpServerSettings>,
    settings_update_lock: Arc<Mutex<()>>,
    settings_generation: Arc<AtomicU64>,
    /// Bumped under the provider list's write lock whenever the list changes.
    providers_version: Arc<AtomicU64>,
    /// Bumped under the keybinding rules' write lock at each keybindings write.
    keybindings_version: Arc<AtomicU64>,
    agent_activity_handler: AgentActivityHandlerSlot,
    usage_access_handler: UsageAccessHandlerSlot,
    next_provider_probe_sequence: Arc<AtomicU64>,
    latest_committed_provider_probe_sequence: Arc<AtomicU64>,
    #[cfg(test)]
    provider_update_refresh_attempts: Arc<AtomicU64>,
    #[cfg(test)]
    latest_full_provider_refresh_generation: Arc<AtomicU64>,
    settings_load_error: Option<Value>,
    #[cfg(test)]
    settings_update_barrier: Arc<RwLock<Option<Arc<Barrier>>>>,
    #[cfg(test)]
    next_settings_persisted_pause: Arc<Mutex<Option<ProviderProbePause>>>,
    #[cfg(test)]
    next_usage_access_notify_pause: Arc<Mutex<Option<ProviderProbePause>>>,
    #[cfg(test)]
    next_provider_capabilities_pause: Arc<Mutex<Option<ProviderProbePause>>>,
    #[cfg(test)]
    next_provider_update_running_pause: Arc<Mutex<Option<ProviderProbePause>>>,
    #[cfg(test)]
    next_provider_update_after_version_probe_pause: Arc<Mutex<Option<ProviderProbePause>>>,
    #[cfg(test)]
    next_quick_provider_probe_pause: Arc<Mutex<Option<ProviderProbePause>>>,
    #[cfg(test)]
    next_full_provider_probe_pause: Arc<Mutex<Option<ProviderProbePause>>>,
    #[cfg(test)]
    next_full_provider_refresh_handoff_pause: Arc<Mutex<Option<ProviderProbePause>>>,
    #[cfg(test)]
    provider_update_verifications: Arc<std::sync::Mutex<Vec<ProviderUpdateVerification>>>,
    keybinding_rules: Arc<RwLock<Vec<Value>>>,
    keybinding_issues: Arc<RwLock<Vec<Value>>>,
    providers: Arc<RwLock<Vec<Value>>>,
    provider_maintenance: ProviderMaintenance,
    tools: ToolMaintenance,
    /// Attributes the processes a full provider probe starts, once the runtime attaches it.
    process_attribution: Arc<std::sync::OnceLock<crate::diagnostics::ProcessAttributionRegistry>>,
    capability_tasks: TaskTracker,
    capability_shutdown: CancellationToken,
    capability_admission: Arc<std::sync::Mutex<()>>,
    capability_cache: Arc<std::sync::Mutex<CapabilityCache>>,
    full_provider_refresh_running: Arc<AtomicBool>,
    provider_refresh_state: Arc<std::sync::Mutex<ProviderRefreshState>>,
    activity_protocol_registered: Arc<AtomicBool>,
    storage_timeout_diagnostics_registered: Arc<AtomicBool>,
    /// Cleared by the startup Git version read when Git is older than 2.38.
    merge_into_git_supported: Arc<AtomicBool>,
    config_events: broadcast::Sender<Value>,
    trace_diagnostics: TraceDiagnosticsStore,
}

impl crate::git::WorktreeBaseDirectoryProvider for NativeServerControl {
    fn worktree_base_directory<'a>(&'a self) -> crate::git::BoxWorktreeBaseDirectoryFuture<'a> {
        Box::pin(async move {
            self.settings
                .read()
                .await
                .get("worktreeBaseDirectory")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .map(PathBuf::from)
        })
    }
}

impl NativeServerControl {
    pub async fn new(config: ServerConfig, auth_descriptor: Value) -> Self {
        let trace_diagnostics =
            TraceDiagnosticsStore::new(config.state_dir().join("logs/server.trace.ndjson"));
        Self::with_trace_diagnostics(config, auth_descriptor, trace_diagnostics).await
    }

    pub async fn with_trace_diagnostics(
        config: ServerConfig,
        auth_descriptor: Value,
        trace_diagnostics: TraceDiagnosticsStore,
    ) -> Self {
        // Unit tests never read the host's Git version: it decides a capability they assert.
        #[cfg(test)]
        let git = crate::git::manager::merge::tests::UNIT_TEST_STARTUP_GIT
            .1
            .clone();
        #[cfg(not(test))]
        let git = crate::git::GitRepository::default();
        Self::with_merge_into_git_probe(config, auth_descriptor, trace_diagnostics, git).await
    }

    async fn with_merge_into_git_probe(
        config: ServerConfig,
        auth_descriptor: Value,
        trace_diagnostics: TraceDiagnosticsStore,
        git: crate::git::GitRepository,
    ) -> Self {
        let state_directory = config.state_dir();
        let settings_path = state_directory.join("settings.json");
        let keybindings_path = state_directory.join("keybindings.json");
        let (mut settings, settings_load_error) = match read_json::<Value>(&settings_path).await {
            Ok(Some(mut settings)) => {
                sanitize_persisted_usage_access(&mut settings);
                match validate_settings_document(&settings) {
                    Ok(()) => (settings, None),
                    Err(cause) => (
                        json!({}),
                        Some(settings_error(&settings_path, "normalize", &cause)),
                    ),
                }
            }
            Ok(None) => (json!({}), None),
            Err(error) => (
                json!({}),
                Some(settings_error(
                    &settings_path,
                    "read-file",
                    &error.to_string(),
                )),
            ),
        };
        apply_settings_defaults(&mut settings);
        redact_sensitive_environment(&mut settings);
        let (automatic_git_fetch_interval, _) =
            watch::channel(automatic_git_fetch_interval(&settings));
        let (profiler_enabled, _) = watch::channel(enabled_setting(&settings));
        let (device_previews_enabled, _) = watch::channel(device_previews_setting(&settings));
        let (agent_messaging_enabled, _) = watch::channel(agent_messaging_setting(&settings));
        let (webhooks_enabled, _) = watch::channel(webhooks_setting(&settings));
        let (mcp_server, _) = watch::channel(crate::mcp::control::mcp_server_settings(&settings));
        let loaded_keybindings = keybindings::load(&keybindings_path).await;
        let cwd = std::env::current_dir().unwrap_or_else(|_| config.base_dir.clone());
        let provider_maintenance = ProviderMaintenance::new();
        let providers = Arc::new(RwLock::new(Vec::new()));
        let (config_events, _) = broadcast::channel(32);
        let tools = ToolMaintenance::new(
            ToolSetup::production(provider_maintenance.clone(), state_directory.clone()),
            ToolPublisher {
                providers: providers.clone(),
                events: config_events.clone(),
            },
        );
        // Nothing subscribes yet, so the tools' publish during startup reaches no one.
        let probe_settings = with_stored_secrets(&state_directory, &settings).await;
        *providers.write().await =
            probe_startup_inventory(&probe_settings, &cwd, &provider_maintenance, &tools).await;
        let control = Self {
            config,
            auth_descriptor,
            state_directory,
            settings_path,
            keybindings_path,
            settings: Arc::new(RwLock::new(settings.clone())),
            automatic_git_fetch_interval,
            profiler_enabled,
            device_previews_enabled,
            agent_messaging_enabled,
            webhooks_enabled,
            mcp_server,
            settings_update_lock: Arc::new(Mutex::new(())),
            settings_generation: Arc::new(AtomicU64::new(0)),
            providers_version: Arc::new(AtomicU64::new(0)),
            keybindings_version: Arc::new(AtomicU64::new(0)),
            agent_activity_handler: AgentActivityHandlerSlot::default(),
            usage_access_handler: UsageAccessHandlerSlot::default(),
            next_provider_probe_sequence: Arc::new(AtomicU64::new(0)),
            latest_committed_provider_probe_sequence: Arc::new(AtomicU64::new(0)),
            #[cfg(test)]
            provider_update_refresh_attempts: Arc::new(AtomicU64::new(0)),
            #[cfg(test)]
            latest_full_provider_refresh_generation: Arc::new(AtomicU64::new(0)),
            settings_load_error,
            #[cfg(test)]
            settings_update_barrier: Arc::new(RwLock::new(None)),
            #[cfg(test)]
            next_settings_persisted_pause: Arc::new(Mutex::new(None)),
            #[cfg(test)]
            next_usage_access_notify_pause: Arc::new(Mutex::new(None)),
            #[cfg(test)]
            next_provider_capabilities_pause: Arc::new(Mutex::new(None)),
            #[cfg(test)]
            next_provider_update_running_pause: Arc::new(Mutex::new(None)),
            #[cfg(test)]
            next_provider_update_after_version_probe_pause: Arc::new(Mutex::new(None)),
            #[cfg(test)]
            next_quick_provider_probe_pause: Arc::new(Mutex::new(None)),
            #[cfg(test)]
            next_full_provider_probe_pause: Arc::new(Mutex::new(None)),
            #[cfg(test)]
            next_full_provider_refresh_handoff_pause: Arc::new(Mutex::new(None)),
            #[cfg(test)]
            provider_update_verifications: Arc::new(std::sync::Mutex::new(Vec::new())),
            keybinding_rules: Arc::new(RwLock::new(loaded_keybindings.rules)),
            keybinding_issues: Arc::new(RwLock::new(loaded_keybindings.issues)),
            providers,
            provider_maintenance,
            tools,
            process_attribution: Arc::default(),
            capability_tasks: TaskTracker::new(),
            capability_shutdown: CancellationToken::new(),
            capability_admission: Arc::new(std::sync::Mutex::new(())),
            capability_cache: Arc::default(),
            full_provider_refresh_running: Arc::new(AtomicBool::new(false)),
            provider_refresh_state: Arc::new(
                std::sync::Mutex::new(ProviderRefreshState::default()),
            ),
            activity_protocol_registered: Arc::new(AtomicBool::new(false)),
            storage_timeout_diagnostics_registered: Arc::new(AtomicBool::new(false)),
            merge_into_git_supported: Arc::new(AtomicBool::new(true)),
            config_events,
            trace_diagnostics,
        };
        control.spawn_merge_into_git_probe(git);
        control
    }

    /// Reads the Git version once, off the startup path, so the descriptor can stop
    /// advertising merge-into on a Git too old for it. Until it answers, merge-into stays on.
    fn spawn_merge_into_git_probe(&self, repository: crate::git::GitRepository) {
        let control = self.clone();
        let cwd = PathBuf::from(current_directory(&self.config));
        self.capability_tasks.spawn(async move {
            let result = crate::git::manager::merge::git_supports_merge_into(
                &repository,
                &cwd,
                &control.capability_shutdown,
            )
            .await;
            let previous = control
                .merge_into_git_supported
                .swap(result, Ordering::AcqRel);
            // A client that subscribed before the probe answered holds the old descriptor.
            // A snapshot built here could carry settings older than a `settingsUpdated`
            // published while it was built, so each subscriber builds it in stream order.
            if previous != result {
                control.publish(json!({ "type": CONFIG_SNAPSHOT_REFRESH_EVENT }));
            }
        });
    }

    /// Marks the structured activity protocol ready after the production registry
    /// finalization boundary has validated every required RPC.
    pub(super) fn mark_activity_protocol_registered_after_validation(&self) {
        self.activity_protocol_registered
            .store(true, Ordering::Release);
    }

    /// Advertises `storageTimeoutDiagnostics` only when `diagnostics.reportStorageTimeout` is
    /// registered on the RPC router (#448).
    pub(super) fn set_storage_timeout_diagnostics_registered(&self, registered: bool) {
        self.storage_timeout_diagnostics_registered
            .store(registered, Ordering::Release);
    }

    fn environment(&self) -> Value {
        environment_descriptor(
            &self.config,
            self.activity_protocol_registered.load(Ordering::Acquire),
            self.merge_into_git_supported.load(Ordering::Acquire),
            self.storage_timeout_diagnostics_registered
                .load(Ordering::Acquire),
        )
    }

    pub async fn config_snapshot(&self) -> Value {
        let settings = self.settings.read().await.clone();
        self.config_snapshot_with(settings, 0).await.0
    }

    /// A snapshot with the version of each part it holds, for a config stream to skip every
    /// later event that the snapshot already holds or that is older than it.
    async fn versioned_config_snapshot(&self) -> (Value, ConfigVersions) {
        let (generation, settings) = self.settings_snapshot().await;
        self.config_snapshot_with(settings, generation).await
    }

    /// Each part is read with its version under the lock its writers bump that version in.
    async fn config_snapshot_with(
        &self,
        settings: Value,
        generation: u64,
    ) -> (Value, ConfigVersions) {
        let (rules, issues, keybindings) = {
            let rules = self.keybinding_rules.read().await;
            let issues = self.keybinding_issues.read().await.clone();
            (
                rules.clone(),
                issues,
                self.keybindings_version.load(Ordering::Acquire),
            )
        };
        let (providers, provider_version) = {
            let providers = self.providers.read().await;
            (
                providers.clone(),
                self.providers_version.load(Ordering::Acquire),
            )
        };
        let (tools, tool_version) = self.tools.snapshots_with_version();
        let cwd = current_directory(&self.config);
        let snapshot = json!({
            "environment": self.environment(),
            "auth": self.auth_descriptor,
            "cwd": cwd,
            "keybindingsConfigPath": self.keybindings_path.to_string_lossy(),
            "keybindings": keybindings::resolve(&rules),
            "issues": issues,
            "providers": providers,
            "tools": tools,
            "availableEditors": available_editors(),
            "observability": observability_snapshot(&self.state_directory),
            "settings": settings,
            "mcpLaunch": mcp_launch(&self.config),
        });
        let versions = ConfigVersions {
            settings: generation,
            keybindings,
            providers: provider_version,
            tools: tool_version,
        };
        (snapshot, versions)
    }

    pub(crate) fn automatic_git_fetch_interval_signal(&self) -> watch::Sender<Duration> {
        self.automatic_git_fetch_interval.clone()
    }

    /// The committed `enableProfiler` setting; changes as soon as a settings update commits.
    pub fn profiler_enabled_signal(&self) -> watch::Receiver<bool> {
        self.profiler_enabled.subscribe()
    }

    /// The committed `enableDevicePreviews`; changes as soon as a settings update commits.
    pub fn device_previews_enabled_signal(&self) -> watch::Receiver<bool> {
        self.device_previews_enabled.subscribe()
    }

    /// The committed `agentMessaging.enabled`; changes as soon as a settings update commits.
    pub fn agent_messaging_enabled_signal(&self) -> watch::Receiver<bool> {
        self.agent_messaging_enabled.subscribe()
    }

    /// The committed `enableWebhooks` (#139 slice X8); changes as soon as a settings update
    /// commits, so turning webhooks off stops deliveries at once.
    pub fn webhooks_enabled_signal(&self) -> watch::Receiver<bool> {
        self.webhooks_enabled.subscribe()
    }

    /// The committed `enableMcpServer` and `mcpServerAccess`; changes as soon as a settings
    /// update commits, so connected MCP agents see it on their next call.
    pub fn mcp_server_signal(&self) -> watch::Receiver<crate::mcp::control::McpServerSettings> {
        self.mcp_server.subscribe()
    }

    /// The provider inventory this control publishes, for a launch to read a model's capabilities.
    pub(crate) fn published_provider_inventory(
        &self,
    ) -> crate::production::provider_runtime::PublishedProviderInventory {
        self.providers.clone()
    }

    pub async fn attach_agent_activity_handler(
        &self,
        handler: Arc<dyn AgentActivitySettingsHandler>,
    ) {
        *self.agent_activity_handler.handler.write().await = Some(handler);
    }

    pub async fn usage_access_settings(&self) -> crate::server_settings::UsageAccessSettings {
        usage_access_settings_from_document(&*self.settings.read().await)
    }

    pub async fn attach_provider_usage(&self, usage: crate::provider_usage::ProviderUsageService) {
        let settings = self.settings.read().await;
        *self.usage_access_handler.handler.write().await = Some(usage.clone());
        usage
            .on_usage_access_changed(usage_access_settings_from_document(&settings))
            .await;
    }

    pub async fn agent_activity_enabled(&self, source: AgentActivitySource) -> bool {
        agent_activity_enabled(&*self.settings.read().await, source)
    }

    /// The OpenCode instances that point at a server the user runs (#206).
    pub(crate) async fn opencode_instances_with_server_url(&self) -> Vec<String> {
        crate::production::provider_inventory::opencode_instances_with_server_url(
            &*self.settings.read().await,
        )
    }

    async fn update_settings(&self, payload: Value) -> Result<Value, Value> {
        let mut patch = payload.get("patch").cloned().ok_or_else(|| {
            settings_error(&self.settings_path, "normalize", "missing settings patch")
        })?;
        if !patch.is_object() {
            return Err(settings_error(
                &self.settings_path,
                "normalize",
                "settings patch must be an object",
            ));
        }
        // Checked on the patch only, so a prompt stored before the rule still loads (#293).
        if patch
            .get("codeReviewPrompt")
            .and_then(Value::as_str)
            .is_some_and(crate::orchestration::engine::code_review_prompt_has_control_character)
        {
            return Err(settings_error(
                &self.settings_path,
                "normalize",
                "codeReviewPrompt holds a control character other than tab or a line break",
            ));
        }
        if let Some(raw) = patch.get("worktreeBaseDirectory").and_then(Value::as_str) {
            let normalized = super::worktree_workspace::normalize_worktree_workspace(raw)
                .await
                .map_err(|error| error.to_wire())?;
            patch["worktreeBaseDirectory"] = json!(normalized);
        }

        #[cfg(test)]
        if let Some(barrier) = self.settings_update_barrier.read().await.clone() {
            barrier.wait().await;
        }
        let update_guard = Arc::clone(&self.settings_update_lock).lock_owned().await;
        if let Some(error) = &self.settings_load_error {
            return Err(error.clone());
        }
        let current = self.settings.read().await.clone();
        let previous_agent_activity = [
            (
                AgentActivitySource::Chat,
                agent_activity_enabled(&current, AgentActivitySource::Chat),
            ),
            (
                AgentActivitySource::Terminal,
                agent_activity_enabled(&current, AgentActivitySource::Terminal),
            ),
        ];
        // A write that owns some providers' session defaults sets or removes only those, so a
        // default another window committed meanwhile survives a map built from an older copy.
        if let (Some(owned), Some(written)) = (
            payload
                .get("ownedProviderSessionDefaults")
                .and_then(Value::as_array),
            patch
                .get("providerSessionDefaults")
                .and_then(Value::as_object),
        ) {
            let mut merged = current
                .get("providerSessionDefaults")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            for provider in owned.iter().filter_map(Value::as_str) {
                match written.get(provider) {
                    Some(default) => {
                        merged.insert(provider.to_owned(), default.clone());
                    }
                    None => {
                        merged.remove(provider);
                    }
                }
            }
            patch["providerSessionDefaults"] = Value::Object(merged);
        }
        let mut next = current;
        apply_settings_patch(&mut next, patch);
        validate_settings_document(&next)
            .map_err(|cause| settings_error(&self.settings_path, "normalize", &cause))?;
        apply_settings_defaults(&mut next);
        validate_settings_document(&next)
            .map_err(|cause| settings_error(&self.settings_path, "normalize", &cause))?;
        let commit_control = self.clone();
        let commit = tokio::spawn(async move {
            persist_sensitive_environment(&commit_control.state_directory, &mut next)
                .await
                .map_err(|message| {
                    settings_error(&commit_control.settings_path, "write-secret", &message)
                })?;
            write_json_atomically(&commit_control.settings_path, &next)
                .await
                .map_err(|error| {
                    settings_error(
                        &commit_control.settings_path,
                        "write-file",
                        &error.to_string(),
                    )
                })?;
            #[cfg(test)]
            if let Some(pause) = commit_control
                .next_settings_persisted_pause
                .lock()
                .await
                .take()
            {
                pause.entered.notify_one();
                pause.release.notified().await;
            }
            redact_sensitive_environment(&mut next);
            let generation = commit_control
                .settings_generation
                .fetch_add(1, Ordering::AcqRel)
                + 1;
            if let Some(handler) = commit_control
                .agent_activity_handler
                .handler
                .read()
                .await
                .clone()
            {
                for (source, previous_enabled) in previous_agent_activity {
                    let next_enabled = agent_activity_enabled(&next, source);
                    if next_enabled != previous_enabled {
                        let _ = handler.transition(source, next_enabled, generation).await;
                    }
                }
            }
            commit_control
                .provider_maintenance
                .invalidate_update_lifecycles(generation, |target| {
                    provider_inventory::maintenance_target(
                        &next,
                        &target.driver,
                        Some(&target.instance_id),
                    )
                    .as_ref()
                        == Some(target)
                });
            let mut settings_guard = commit_control.settings.write().await;
            *settings_guard = next.clone();
            #[cfg(test)]
            if let Some(pause) = commit_control
                .next_usage_access_notify_pause
                .lock()
                .await
                .take()
            {
                pause.entered.notify_one();
                pause.release.notified().await;
            }
            let usage = commit_control
                .usage_access_handler
                .handler
                .read()
                .await
                .clone();
            if let Some(usage) = usage {
                usage
                    .on_usage_access_changed(usage_access_settings_from_document(&next))
                    .await;
            }
            drop(settings_guard);
            let next_fetch_interval = automatic_git_fetch_interval(&next);
            commit_control
                .automatic_git_fetch_interval
                .send_if_modified(|current| {
                    if *current == next_fetch_interval {
                        return false;
                    }
                    *current = next_fetch_interval;
                    true
                });
            let next_profiler_enabled = enabled_setting(&next);
            commit_control.profiler_enabled.send_if_modified(|current| {
                let changed = *current != next_profiler_enabled;
                *current = next_profiler_enabled;
                changed
            });
            let next_device_previews = device_previews_setting(&next);
            commit_control
                .device_previews_enabled
                .send_if_modified(|current| {
                    let changed = *current != next_device_previews;
                    *current = next_device_previews;
                    changed
                });
            let next_agent_messaging = agent_messaging_setting(&next);
            commit_control
                .agent_messaging_enabled
                .send_if_modified(|current| {
                    let changed = *current != next_agent_messaging;
                    *current = next_agent_messaging;
                    changed
                });
            let next_webhooks = webhooks_setting(&next);
            commit_control.webhooks_enabled.send_if_modified(|current| {
                let changed = *current != next_webhooks;
                *current = next_webhooks;
                changed
            });
            let next_mcp_server = crate::mcp::control::mcp_server_settings(&next);
            commit_control.mcp_server.send_if_modified(|current| {
                if *current == next_mcp_server {
                    return false;
                }
                tracing::info!(
                    enabled = next_mcp_server.enabled,
                    access = next_mcp_server.access.as_str(),
                    capabilities = ?next_mcp_server.capabilities,
                    "MCP server setting changed"
                );
                *current = next_mcp_server;
                true
            });
            // An instance this build cannot run is known without a probe: publish it first, so
            // no client sees it in settings with no snapshot, as if still being probed (#347).
            let unsupported = {
                let current = commit_control.providers.read().await;
                provider_inventory::unsupported_instances(&next)
                    .into_iter()
                    .filter(|result| {
                        !current.iter().any(|row| {
                            row.get("instanceId") == result.snapshot.get("instanceId")
                                && row.get("availability") == Some(&json!("unavailable"))
                        })
                    })
                    .collect::<Vec<_>>()
            };
            if !unsupported.is_empty() {
                let (providers, changed) = commit_control
                    .merge_provider_snapshots(unsupported, true)
                    .await;
                if changed {
                    commit_control.publish_provider_snapshots(&providers);
                }
            }
            commit_control.publish(json!({
                "version": 1,
                "type": "settingsUpdated",
                "payload": { "settings": next.clone() },
                // Read and removed by each config stream before it sends the event.
                "sectionVersion": generation,
            }));
            drop(update_guard);
            // Once settings are committed, their inventory refresh must also survive
            // the caller disconnecting, including when it supersedes a manual probe.
            let cwd =
                std::env::current_dir().unwrap_or_else(|_| commit_control.config.base_dir.clone());
            let probe_sequence = commit_control.begin_provider_probe();
            let providers = commit_control
                .probe_provider_snapshots(&next, None, &cwd)
                .await;
            commit_control
                .publish_provider_snapshots_if_current(
                    providers,
                    false,
                    generation,
                    &next,
                    probe_sequence,
                    ProviderSnapshotPublication::IfChanged,
                )
                .await;
            let _ = commit_control.start_full_provider_refresh(
                generation,
                next.clone(),
                cwd,
                FullProviderRefreshTrigger::SettingsChange,
            );
            Ok::<Value, Value>(next)
        });
        commit.await.map_err(|_| {
            settings_error(
                &self.settings_path,
                "commit",
                "persisted settings commit task stopped unexpectedly",
            )
        })?
    }

    #[cfg(test)]
    async fn install_settings_update_barrier(&self, parties: usize) {
        *self.settings_update_barrier.write().await = Some(Arc::new(Barrier::new(parties)));
    }

    #[cfg(test)]
    async fn install_next_settings_persisted_pause(&self) -> ProviderProbePause {
        let pause = ProviderProbePause::new();
        *self.next_settings_persisted_pause.lock().await = Some(pause.clone());
        pause
    }

    #[cfg(test)]
    async fn install_next_usage_access_notify_pause(&self) -> ProviderProbePause {
        let pause = ProviderProbePause::new();
        *self.next_usage_access_notify_pause.lock().await = Some(pause.clone());
        pause
    }

    #[cfg(test)]
    async fn install_next_provider_capabilities_pause(&self) -> ProviderProbePause {
        let pause = ProviderProbePause::new();
        *self.next_provider_capabilities_pause.lock().await = Some(pause.clone());
        pause
    }

    #[cfg(test)]
    async fn install_next_provider_update_running_pause(&self) -> ProviderProbePause {
        let pause = ProviderProbePause::new();
        *self.next_provider_update_running_pause.lock().await = Some(pause.clone());
        pause
    }

    #[cfg(test)]
    async fn install_next_provider_update_after_version_probe_pause(&self) -> ProviderProbePause {
        let pause = ProviderProbePause::new();
        *self
            .next_provider_update_after_version_probe_pause
            .lock()
            .await = Some(pause.clone());
        pause
    }

    #[cfg(test)]
    async fn install_next_quick_provider_probe_pause(&self) -> ProviderProbePause {
        let pause = ProviderProbePause::new();
        *self.next_quick_provider_probe_pause.lock().await = Some(pause.clone());
        pause
    }

    #[cfg(test)]
    async fn install_next_full_provider_probe_pause(&self) -> ProviderProbePause {
        let pause = ProviderProbePause::new();
        *self.next_full_provider_probe_pause.lock().await = Some(pause.clone());
        pause
    }

    #[cfg(test)]
    async fn install_next_full_provider_refresh_handoff_pause(&self) -> ProviderProbePause {
        let pause = ProviderProbePause::new();
        *self.next_full_provider_refresh_handoff_pause.lock().await = Some(pause.clone());
        pause
    }

    async fn refresh_providers(&self, payload: &Value) -> Value {
        self.provider_maintenance.begin_latest_version_refresh();
        let instance_id = payload.get("instanceId").and_then(Value::as_str);
        let _manual_refresh = instance_id
            .is_none()
            .then(|| ManualFullProviderRefresh::new(self.provider_refresh_state.clone()));
        let (generation, settings) = self.settings_snapshot().await;
        let cwd = std::env::current_dir().unwrap_or_else(|_| self.config.base_dir.clone());
        let probe_sequence = self.begin_provider_probe();
        let refreshed = self
            .probe_full_provider_snapshots(&settings, instance_id, &cwd, &Default::default())
            .await;
        let providers = match self
            .publish_provider_snapshots_if_current(
                refreshed,
                instance_id.is_some(),
                generation,
                &settings,
                probe_sequence,
                ProviderSnapshotPublication::Always,
            )
            .await
        {
            Some(providers) => {
                if instance_id.is_none() {
                    self.record_full_provider_refresh();
                }
                providers
            }
            None => self.providers.read().await.clone(),
        };
        json!({ "providers": providers })
    }

    /// Starts a server-owned tool update (CodeGraph) and waits for it; a caller that goes away
    /// leaves it running. `admission` is the caller's maintenance permit, kept until it settles.
    async fn run_tool_update(
        &self,
        payload: Value,
        admission: Option<crate::maintenance::RpcPermit>,
    ) -> Result<Value, Value> {
        let cwd = std::env::current_dir().unwrap_or_else(|_| self.config.base_dir.clone());
        self.tools.update(&payload, admission, cwd).await
    }

    #[cfg(test)]
    fn tools_with(&self, setup: ToolSetup) -> ToolMaintenance {
        ToolMaintenance::new(
            setup,
            ToolPublisher {
                providers: self.providers.clone(),
                events: self.config_events.clone(),
            },
        )
    }

    /// Whether a tool update is running, for a host that stops the server on a deadline of its own.
    pub(crate) fn tool_updates_running(&self) -> bool {
        self.tools.updates_running()
    }

    /// Waits for a running tool update before shutdown goes on, then refuses new ones.
    pub(crate) async fn shutdown_tool_updates(&self) {
        self.tools.shutdown().await;
    }

    pub(crate) fn attach_process_attribution(
        &self,
        registry: crate::diagnostics::ProcessAttributionRegistry,
    ) {
        let _ = self.process_attribution.set(registry.clone());
        self.tools.attach_attribution(registry);
    }

    pub(crate) async fn shutdown_capability_discovery(&self) {
        {
            let _guard = self
                .capability_admission
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            self.capability_shutdown.cancel();
            self.capability_tasks.close();
        }
        self.capability_tasks.wait().await;
    }

    async fn provider_capabilities(
        &self,
        payload: &Value,
        cancellation: &CancellationToken,
    ) -> Result<Value, Value> {
        let failure =
            |reason: String| json!({"_tag":"ServerProviderCapabilitiesError","reason":reason});
        let instance_id = payload
            .get("instanceId")
            .and_then(Value::as_str)
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| failure("Select a provider to load skills.".to_owned()))?;
        let cwd = payload
            .get("cwd")
            .and_then(Value::as_str)
            .ok_or_else(|| failure("Select a workspace to load skills.".to_owned()))?;
        let (generation, settings) = {
            let _guard = self.settings_update_lock.lock().await;
            let settings =
                crate::server_settings::ProviderSettingsStore::new(&self.state_directory)
                    .get()
                    .await
                    .map_err(|error| failure(error.to_string()))?;
            (
                self.settings_generation.load(Ordering::Acquire),
                serde_json::to_value(settings).map_err(|error| failure(error.to_string()))?,
            )
        };
        let result = provider_inventory::discover_capabilities(
            &settings,
            instance_id,
            Path::new(cwd),
            self.process_attribution.get(),
            cancellation,
        )
        .await
        .map_err(failure)?;
        if self.settings_generation.load(Ordering::Acquire) != generation {
            return Err(failure(
                "Provider settings changed during skill discovery. Retry to reload the catalog."
                    .to_owned(),
            ));
        }
        Ok(result)
    }

    async fn publish_provider_update_state(
        &self,
        target: &ProviderMaintenanceTarget,
        token: ProviderUpdateLifecycleToken,
        state: Value,
    ) -> (Vec<Value>, bool) {
        let _update_guard = self.settings_update_lock.lock().await;
        let generation = self.settings_generation.load(Ordering::Acquire);
        let configured = provider_inventory::maintenance_target(
            &*self.settings.read().await,
            &target.driver,
            Some(&target.instance_id),
        );
        let retained = configured.as_ref() == Some(target)
            && self
                .provider_maintenance
                .update_lifecycle_is_current(target, generation, token)
            && self.provider_maintenance.set_update_state_if_current(
                &target.instance_id,
                &target.driver,
                token,
                state,
            );
        if !retained {
            self.provider_maintenance
                .invalidate_update_lifecycle_if_current(&target.instance_id, &target.driver, token);
        }
        let mut providers = self.providers.write().await;
        let mut changed = false;
        for provider in providers.iter_mut() {
            let previous = provider.get("updateState").cloned();
            self.provider_maintenance.overlay_update_state(provider);
            changed |= provider.get("updateState") != previous.as_ref();
        }
        if changed {
            self.providers_version.fetch_add(1, Ordering::AcqRel);
        }
        let snapshot = providers.clone();
        drop(providers);
        if changed {
            self.publish_provider_snapshots(&snapshot);
        }
        (snapshot, retained)
    }

    async fn update_provider(
        &self,
        payload: &Value,
        cancellation: CancellationToken,
    ) -> Result<Value, Value> {
        let provider = payload
            .get("provider")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                provider_update_error("unknown", "provider must be a valid provider slug")
            })?;
        validate_slug(provider, "provider")
            .map_err(|reason| provider_update_error("unknown", reason))?;
        let instance_id = match payload.get("instanceId") {
            None => None,
            Some(Value::String(instance_id)) => {
                validate_slug(instance_id, "instanceId")
                    .map_err(|reason| provider_update_error(provider, reason))?;
                Some(instance_id.as_str())
            }
            Some(_) => {
                return Err(provider_update_error(
                    provider,
                    "instanceId must be a valid provider slug",
                ));
            }
        };
        let (_, settings) = self.settings_snapshot().await;
        let target = provider_inventory::maintenance_target(&settings, provider, instance_id)
            .ok_or_else(|| {
                provider_update_error(
                    provider,
                    "The requested provider instance does not match this provider.",
                )
            })?;
        let capabilities = self.provider_maintenance.capabilities(&target).await;
        #[cfg(test)]
        if let Some(pause) = self.next_provider_capabilities_pause.lock().await.take() {
            pause.entered.notify_one();
            pause.release.notified().await;
        }
        let latest_source = capabilities.latest;
        let update = capabilities.update.ok_or_else(|| {
            provider_update_error(
                provider,
                "This provider does not expose a safe native self-update command.",
            )
        })?;
        let reservation = {
            let _update_guard = self.settings_update_lock.lock().await;
            let current_target = match provider_inventory::maintenance_target(
                &*self.settings.read().await,
                &target.driver,
                Some(&target.instance_id),
            ) {
                Some(current_target) if current_target == target => current_target,
                _ => {
                    return Err(provider_update_error(
                        provider,
                        "The requested provider instance does not match this provider.",
                    ));
                }
            };
            let settings_generation = self.settings_generation.load(Ordering::Acquire);
            self.provider_maintenance
                .reserve_target(&current_target, settings_generation)
        }
        .map_err(|reason| provider_update_error(provider, reason))?;
        let update_token = reservation.token();
        let lock = self.provider_maintenance.command_lock(update.lock_key);
        let command_guard = match lock.clone().try_lock_owned() {
            Ok(guard) => guard,
            Err(_) => {
                let _ = self
                    .publish_provider_update_state(
                        &target,
                        update_token,
                        provider_update_state(
                            "queued",
                            None,
                            None,
                            "Waiting for another provider update to finish.",
                            None,
                        ),
                    )
                    .await;
                tokio::select! {
                    guard = lock.lock_owned() => guard,
                    () = cancellation.cancelled() => {
                        let finished_at = now_iso();
                        let (providers, _) = self.publish_provider_update_state(
                            &target,
                            update_token,
                            provider_update_state(
                                "failed",
                                None,
                                Some(&finished_at),
                                "Provider update was cancelled.",
                                Some("provider.maintenance.update was cancelled"),
                            ),
                        ).await;
                        return Ok(json!({ "providers": providers }));
                    }
                }
            }
        };
        let (current_generation, current_settings) = self.settings_snapshot().await;
        let current_target = provider_inventory::maintenance_target(
            &current_settings,
            &target.driver,
            Some(&target.instance_id),
        );
        let current_update = match current_target.as_ref() {
            Some(current_target) if current_target == &target => {
                self.provider_maintenance
                    .capabilities(current_target)
                    .await
                    .update
            }
            _ => None,
        };
        if current_update.as_ref() != Some(&update)
            || !self.provider_maintenance.update_lifecycle_is_current(
                &target,
                current_generation,
                update_token,
            )
        {
            drop(command_guard);
            self.provider_maintenance
                .invalidate_update_lifecycle_if_current(
                    &target.instance_id,
                    &target.driver,
                    update_token,
                );
            let (providers, _) = self
                .publish_provider_update_state(
                    &target,
                    update_token,
                    provider_update_state(
                        "failed",
                        None,
                        Some(&now_iso()),
                        "Provider settings changed before the queued update could start.",
                        None,
                    ),
                )
                .await;
            return Ok(json!({ "providers": providers }));
        }
        let cwd = std::env::current_dir().unwrap_or_else(|_| self.config.base_dir.clone());
        let resolved_executable = resolve_provider_executable_with_environment(
            &target.binary_path,
            target
                .environment
                .iter()
                .map(|(name, value)| (name.as_os_str(), value.as_os_str())),
        );
        let before_version =
            provider_inventory::probe_maintenance_target_version(&target, &cwd).await;
        #[cfg(test)]
        if let Some(pause) = self
            .next_provider_update_after_version_probe_pause
            .lock()
            .await
            .take()
        {
            pause.entered.notify_one();
            pause.release.notified().await;
        }
        let (_, pre_run_settings) = self.settings_snapshot().await;
        let pre_run_target = provider_inventory::maintenance_target(
            &pre_run_settings,
            &target.driver,
            Some(&target.instance_id),
        );
        let pre_run_update = match pre_run_target.as_ref() {
            Some(pre_run_target) if pre_run_target == &target => {
                self.provider_maintenance
                    .capabilities(pre_run_target)
                    .await
                    .update
            }
            _ => None,
        };
        if pre_run_update.as_ref() != Some(&update) {
            drop(command_guard);
            self.provider_maintenance
                .invalidate_update_lifecycle_if_current(
                    &target.instance_id,
                    &target.driver,
                    update_token,
                );
            let providers = self.providers.read().await.clone();
            return Ok(json!({ "providers": providers }));
        }
        let started_at = now_iso();
        let (_, running_published) = self
            .publish_provider_update_state(
                &target,
                update_token,
                provider_update_state(
                    "running",
                    Some(&started_at),
                    None,
                    "Updating provider.",
                    None,
                ),
            )
            .await;
        if !running_published {
            drop(command_guard);
            let providers = self.providers.read().await.clone();
            return Ok(json!({ "providers": providers }));
        }
        #[cfg(test)]
        if let Some(pause) = self.next_provider_update_running_pause.lock().await.take() {
            pause.entered.notify_one();
            pause.release.notified().await;
        }
        // The installed major decides an OpenCode package the path did not name.
        let update = crate::production::provider_maintenance::ProviderMaintenanceCapabilities {
            latest: latest_source,
            update: Some(update),
            ..crate::production::provider_maintenance::ProviderMaintenanceCapabilities::unknown()
        }
        .for_installed_version(&target.driver, before_version.as_deref())
        .update
        .expect("the update action is kept");
        let command_result = match self
            .provider_maintenance
            .run_update_command(&target, &update, &cancellation)
            .await
        {
            Ok(result) => result,
            Err(error) => {
                drop(command_guard);
                let finished_at = now_iso();
                let (providers, _) = self
                    .publish_provider_update_state(
                        &target,
                        update_token,
                        provider_update_state(
                            "failed",
                            Some(&started_at),
                            Some(&finished_at),
                            "Provider update failed.",
                            Some(&error),
                        ),
                    )
                    .await;
                return Ok(json!({ "providers": providers }));
            }
        };
        if command_result.exit_code != 0 {
            drop(command_guard);
            let finished_at = now_iso();
            let message = format!(
                "Update command exited with code {}.",
                command_result.exit_code
            );
            let (providers, _) = self
                .publish_provider_update_state(
                    &target,
                    update_token,
                    provider_update_state(
                        "failed",
                        Some(&started_at),
                        Some(&finished_at),
                        &message,
                        command_result.output.as_deref(),
                    ),
                )
                .await;
            return Ok(json!({ "providers": providers }));
        }
        drop(command_guard);

        self.provider_maintenance.begin_latest_version_refresh();
        let (generation, settings) = self.settings_snapshot().await;
        let probe_sequence = self.begin_provider_probe();
        let refreshed = self
            .probe_full_provider_snapshots(
                &settings,
                Some(&target.instance_id),
                &cwd,
                &Default::default(),
            )
            .await;
        let verification = refreshed
            .iter()
            .map(|result| result.snapshot.clone())
            .collect::<Vec<_>>();
        let verified_provider = verification
            .iter()
            .find(|provider| provider["instanceId"] == target.instance_id);
        let after_version = verified_provider
            .and_then(|provider| provider["version"].as_str())
            .map(str::to_owned);
        let expected_version = verified_provider
            .and_then(|provider| provider["versionAdvisory"]["latestVersion"].as_str())
            .map(str::to_owned);
        let executable_display = resolved_executable
            .as_deref()
            .unwrap_or_else(|| Path::new(&target.binary_path))
            .display()
            .to_string();
        let (status, message) = match self
            .publish_provider_snapshots_if_current(
                refreshed,
                true,
                generation,
                &settings,
                probe_sequence,
                ProviderSnapshotPublication::IfChanged,
            )
            .await
        {
            Some(_) => {
                let status = post_update_status(
                    &verification,
                    &target.instance_id,
                    before_version.as_deref(),
                );
                let message = match status {
                    "succeeded" => "Provider updated.".to_owned(),
                    _ if verification.iter().any(|provider| {
                        provider["instanceId"] == target.instance_id
                            && provider["versionAdvisory"]["status"] == "behind_latest"
                    }) => match (after_version.as_deref(), expected_version.as_deref()) {
                        (Some(after_version), Some(expected_version)) => format!(
                            "Update command completed, but {executable_display} still reports {after_version}; expected {expected_version}."
                        ),
                        _ => "Update command completed, but BiBCode still detects an outdated provider version."
                            .to_owned(),
                    },
                    _ => "Update command completed, but BiBCode could not verify the provider version."
                        .to_owned(),
                };
                (status, message)
            }
            None => (
                "unchanged",
                "Update command completed, but BiBCode could not verify the provider version."
                    .to_owned(),
            ),
        };
        if status == "succeeded" {
            tracing::debug!(
                operation = "provider.maintenance.update.verify",
                provider = %target.driver,
                instance_id = %target.instance_id,
                executable = %executable_display,
                before_version = %before_version.as_deref().unwrap_or("unknown"),
                after_version = %after_version.as_deref().unwrap_or("unknown"),
                expected_version = %expected_version.as_deref().unwrap_or("unknown"),
                exit_code = command_result.exit_code,
                status = %status,
                "provider update verification"
            );
        } else {
            tracing::warn!(
                operation = "provider.maintenance.update.verify",
                provider = %target.driver,
                instance_id = %target.instance_id,
                executable = %executable_display,
                before_version = %before_version.as_deref().unwrap_or("unknown"),
                after_version = %after_version.as_deref().unwrap_or("unknown"),
                expected_version = %expected_version.as_deref().unwrap_or("unknown"),
                exit_code = command_result.exit_code,
                status = %status,
                "provider update verification"
            );
        }
        #[cfg(test)]
        self.provider_update_verifications
            .lock()
            .expect("provider update verification mutex poisoned")
            .push(ProviderUpdateVerification {
                provider: target.driver.clone(),
                instance_id: target.instance_id.clone(),
                before_version: before_version.as_deref().unwrap_or("unknown").to_owned(),
                after_version: after_version.as_deref().unwrap_or("unknown").to_owned(),
                expected_version: expected_version.as_deref().unwrap_or("unknown").to_owned(),
                exit_code: command_result.exit_code,
                status: status.to_owned(),
            });
        let finished_at = now_iso();
        let (providers, _) = self
            .publish_provider_update_state(
                &target,
                update_token,
                provider_update_state(
                    status,
                    Some(&started_at),
                    Some(&finished_at),
                    &message,
                    command_result.output.as_deref(),
                ),
            )
            .await;
        Ok(json!({ "providers": providers }))
    }

    async fn settings_snapshot(&self) -> (u64, Value) {
        let _update_guard = self.settings_update_lock.lock().await;
        (
            self.settings_generation.load(Ordering::Acquire),
            self.settings.read().await.clone(),
        )
    }

    async fn request_full_provider_refresh(
        &self,
        cancellation: CancellationToken,
        refresh_task: &Arc<Mutex<Option<tokio::task::JoinHandle<()>>>>,
    ) {
        #[cfg(test)]
        self.provider_update_refresh_attempts
            .fetch_add(1, Ordering::AcqRel);
        let (generation, settings) = self.settings_snapshot().await;
        let cwd = std::env::current_dir().unwrap_or_else(|_| self.config.base_dir.clone());
        if cancellation.is_cancelled() {
            return;
        }
        if let Some(task) = self.start_full_provider_refresh(
            generation,
            settings,
            cwd,
            FullProviderRefreshTrigger::BackgroundCheck { cancellation },
        ) && let Some(previous) = refresh_task.lock().await.replace(task)
        {
            let _ = previous.await;
        }
    }

    pub(crate) fn start_provider_update_checks(&self) -> ProviderUpdateCheckTask {
        let cancellation = CancellationToken::new();
        let task_cancellation = cancellation.clone();
        let control = self.clone();
        let refresh_task = Arc::new(Mutex::new(None));
        let task_refresh = refresh_task.clone();
        let task = tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(60 * 60));
            interval.set_missed_tick_behavior(MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                    () = task_cancellation.cancelled() => break,
                    _ = interval.tick() => {
                        if task_cancellation.is_cancelled() {
                            break;
                        }
                        control
                            .request_full_provider_refresh(task_cancellation.clone(), &task_refresh)
                            .await;
                    }
                }
            }
        });
        ProviderUpdateCheckTask {
            cancellation,
            task: Mutex::new(Some(task)),
            refresh_task,
        }
    }

    fn begin_provider_probe(&self) -> u64 {
        self.next_provider_probe_sequence
            .fetch_add(1, Ordering::AcqRel)
            + 1
    }

    async fn probe_provider_snapshots(
        &self,
        settings: &Value,
        instance_id: Option<&str>,
        cwd: &Path,
    ) -> Vec<provider_inventory::ProviderProbeResult> {
        #[cfg(test)]
        let pause = self.next_quick_provider_probe_pause.lock().await.take();
        #[cfg(test)]
        if let Some(pause) = pause {
            pause.entered.notify_one();
            pause.release.notified().await;
        }
        let settings = &with_stored_secrets(&self.state_directory, settings).await;
        provider_inventory::probe(settings, instance_id, cwd, &self.provider_maintenance).await
    }

    /// `reuse` names the instances whose ACP catalog this probe keeps instead of reading again.
    async fn probe_full_provider_snapshots(
        &self,
        settings: &Value,
        instance_id: Option<&str>,
        cwd: &Path,
        reuse: &std::collections::HashSet<String>,
    ) -> Vec<provider_inventory::ProviderProbeResult> {
        #[cfg(test)]
        let pause = self.next_full_provider_probe_pause.lock().await.take();
        #[cfg(test)]
        if let Some(pause) = pause {
            pause.entered.notify_one();
            pause.release.notified().await;
        }
        let settings = &with_stored_secrets(&self.state_directory, settings).await;
        if instance_id.is_some() {
            return provider_inventory::probe_full(
                settings,
                instance_id,
                cwd,
                &self.provider_maintenance,
                self.process_attribution.get(),
            )
            .await;
        }
        // Tools are re-checked with every full refresh; they publish their own changes.
        let (providers, ()) = tokio::join!(
            provider_inventory::probe_full_reusing(
                settings,
                None,
                cwd,
                &self.provider_maintenance,
                self.process_attribution.get(),
                reuse,
            ),
            self.tools.refresh(update_checks_enabled(settings), cwd),
        );
        providers
    }

    #[cfg(test)]
    async fn pause_full_provider_refresh_handoff(&self) {
        if let Some(pause) = self
            .next_full_provider_refresh_handoff_pause
            .lock()
            .await
            .take()
        {
            pause.entered.notify_one();
            pause.release.notified().await;
        }
    }

    async fn publish_provider_snapshots_if_current(
        &self,
        refreshed: Vec<provider_inventory::ProviderProbeResult>,
        partial: bool,
        generation: u64,
        expected_settings: &Value,
        probe_sequence: u64,
        publication: ProviderSnapshotPublication,
    ) -> Option<Vec<Value>> {
        let _update_guard = self.settings_update_lock.lock().await;
        let settings_are_current = self.settings.read().await.eq(expected_settings);
        if self.settings_generation.load(Ordering::Acquire) != generation || !settings_are_current {
            return None;
        }
        if probe_sequence
            <= self
                .latest_committed_provider_probe_sequence
                .load(Ordering::Acquire)
        {
            if matches!(publication, ProviderSnapshotPublication::Always) {
                // A newer probe may have stored only timestamps without publishing.
                // Acknowledge the manual refresh with that current inventory, while
                // keeping its superseded result out of the cache and completion TTL.
                self.publish_provider_snapshots(&self.providers.read().await);
            }
            return None;
        }
        let (providers, changed) = self.merge_provider_snapshots(refreshed, partial).await;
        self.latest_committed_provider_probe_sequence
            .store(probe_sequence, Ordering::Release);
        if changed || matches!(publication, ProviderSnapshotPublication::Always) {
            self.publish_provider_snapshots(&providers);
        }
        Some(providers)
    }

    /// What an Antigravity probe that opened no session keeps from the last session reads:
    /// nothing once the binary path or environment differ from those the reads were taken with,
    /// or once the instance is disabled or missing. A probe that read or lost them records its
    /// inputs as theirs. Only a signed-in session read starts a catalog reuse window; any other
    /// outcome ends it, so a sign-in, an install or a fix is read on the next full refresh.
    fn settle_session_reads(&self, result: &mut provider_inventory::ProviderProbeResult) {
        use provider_inventory::SessionReads;
        if result.snapshot["driver"] != "antigravity" {
            return;
        }
        let Some(instance_id) = result.snapshot["instanceId"].as_str() else {
            return;
        };
        let mut state = self
            .provider_refresh_state
            .lock()
            .expect("provider refresh state lock");
        if result.snapshot["installed"] == false || result.snapshot["status"] == "disabled" {
            result.session_reads = SessionReads::Lost;
        }
        // A session that listed no model, read with other launch inputs than the last reads,
        // must not carry those reads' models over.
        if result.session_reads == SessionReads::Read
            && !result.models_authoritative
            && state.session_read_inputs.get(instance_id) != Some(&result.launch_inputs)
        {
            result.session_reads = SessionReads::Lost;
        }
        match result.session_reads {
            // Only a signed-in read that listed models starts a reuse window.
            SessionReads::Read
                if result.snapshot["auth"]["status"] == "authenticated"
                    && result.models_authoritative =>
            {
                state.catalog_reads.insert(
                    instance_id.to_owned(),
                    (Instant::now(), result.catalog_inputs),
                );
            }
            SessionReads::Read | SessionReads::Lost => {
                state.catalog_reads.remove(instance_id);
            }
            SessionReads::NotRead => {}
        }
        if result.session_reads == SessionReads::NotRead
            && state.session_read_inputs.get(instance_id) != Some(&result.launch_inputs)
        {
            result.session_reads = SessionReads::Lost;
            state.catalog_reads.remove(instance_id);
        }
        if result.session_reads != SessionReads::NotRead {
            state
                .session_read_inputs
                .insert(instance_id.to_owned(), result.launch_inputs);
        }
    }

    async fn merge_provider_snapshots(
        &self,
        refreshed: Vec<provider_inventory::ProviderProbeResult>,
        partial: bool,
    ) -> (Vec<Value>, bool) {
        let mut current = self.providers.write().await;
        let mut refreshed = refreshed;
        for result in &mut refreshed {
            self.settle_session_reads(result);
        }
        let mut merged = if partial {
            let mut merged = current.clone();
            for result in refreshed {
                let Some(id) = result
                    .snapshot
                    .get("instanceId")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                else {
                    continue;
                };
                let position = merged.iter().position(|row| {
                    row.get("instanceId").and_then(Value::as_str) == Some(id.as_str())
                });
                let snapshot =
                    merge_provider_snapshot(position.map(|index| &merged[index]), result);
                if let Some(position) = position {
                    merged[position] = snapshot;
                } else {
                    merged.push(snapshot);
                }
            }
            merged
        } else {
            refreshed
                .into_iter()
                .map(|result| {
                    let id = result.snapshot.get("instanceId").and_then(Value::as_str);
                    let previous = current
                        .iter()
                        .find(|row| row.get("instanceId").and_then(Value::as_str) == id);
                    merge_provider_snapshot(previous, result)
                })
                .collect()
        };
        if !partial {
            self.provider_maintenance
                .prune_update_states(merged.iter().filter_map(provider_snapshot_identity));
            // A removed instance's reads go with it: one re-added later is read afresh.
            let listed = merged
                .iter()
                .filter_map(|row| row["instanceId"].as_str())
                .collect::<std::collections::HashSet<_>>();
            let mut state = self
                .provider_refresh_state
                .lock()
                .expect("provider refresh state lock");
            state
                .catalog_reads
                .retain(|instance_id, _| listed.contains(instance_id.as_str()));
            state
                .session_read_inputs
                .retain(|instance_id, _| listed.contains(instance_id.as_str()));
        }
        for provider in merged.iter_mut() {
            self.provider_maintenance.overlay_update_state(provider);
        }
        let changed = current.len() != merged.len()
            || current
                .iter()
                .zip(&merged)
                .any(|(current, next)| !provider_snapshot_content_eq(current, next));
        // Every write is a new version, timestamps included: a manual refresh publishes them.
        self.providers_version.fetch_add(1, Ordering::AcqRel);
        *current = merged;
        (current.clone(), changed)
    }

    /// Callers hold `settings_update_lock` across the write and this publication, so the
    /// version read here is the one that write made.
    fn publish_provider_snapshots(&self, providers: &[Value]) {
        self.publish(json!({
            "version": 1,
            "type": "providerStatuses",
            "payload": { "providers": providers },
            // Read and removed by each config stream before it sends the event.
            "sectionVersion": self.providers_version.load(Ordering::Acquire),
        }));
    }

    /// Records that a full refresh completed. Catalog reuse windows start where a signed-in
    /// session read is merged (`settle_session_reads`).
    fn record_full_provider_refresh(&self) {
        self.provider_refresh_state
            .lock()
            .expect("provider refresh state lock")
            .last_completed = Some(Instant::now());
    }

    /// Whether a full refresh completed after `since`.
    fn full_provider_refresh_completed_since(&self, since: Instant) -> bool {
        self.provider_refresh_state
            .lock()
            .expect("provider refresh state lock")
            .last_completed
            .is_some_and(|completed| completed >= since)
    }

    /// The Antigravity instances whose catalog a full refresh with `settings` reuses: each was
    /// read signed in, within the refresh TTL, with the inputs it has now. An Antigravity probe
    /// opens a session in the user's account; Cursor is always probed again.
    fn reusable_acp_catalogs(&self, settings: &Value) -> std::collections::HashSet<String> {
        let state = self
            .provider_refresh_state
            .lock()
            .expect("provider refresh state lock");
        provider_inventory::antigravity_catalog_inputs(settings)
            .into_iter()
            .filter(|(instance_id, inputs)| {
                state
                    .catalog_reads
                    .get(instance_id)
                    .is_some_and(|(read, read_inputs)| {
                        read_inputs == inputs && read.elapsed() <= PROVIDER_REFRESH_TTL
                    })
            })
            .map(|(instance_id, _)| instance_id)
            .collect()
    }

    fn start_full_provider_refresh(
        &self,
        mut generation: u64,
        mut settings: Value,
        cwd: PathBuf,
        trigger: FullProviderRefreshTrigger,
    ) -> Option<tokio::task::JoinHandle<()>> {
        {
            let state = self
                .provider_refresh_state
                .lock()
                .expect("provider refresh state lock");
            if (matches!(trigger, FullProviderRefreshTrigger::Subscription)
                && (state.manual_refreshes > 0
                    || state
                        .last_completed
                        .is_some_and(|completed| completed.elapsed() <= PROVIDER_REFRESH_TTL)))
                || self
                    .full_provider_refresh_running
                    .swap(true, Ordering::AcqRel)
            {
                return None;
            }
        }
        let control = self.clone();
        Some(tokio::spawn(async move {
            let mut owns_refresh = true;
            'refresh: loop {
                loop {
                    let started = Instant::now();
                    // The catalog inputs carry the stored secrets: a changed one is read again.
                    let probe_settings =
                        with_stored_secrets(&control.state_directory, &settings).await;
                    let reuse = control.reusable_acp_catalogs(&probe_settings);
                    let probe_sequence = control.begin_provider_probe();
                    let providers = if let FullProviderRefreshTrigger::BackgroundCheck {
                        cancellation,
                    } = &trigger
                    {
                        tokio::select! {
                            () = cancellation.cancelled() => break 'refresh,
                            providers = control.probe_full_provider_snapshots(&settings, None, &cwd, &reuse) => providers,
                        }
                    } else {
                        control
                            .probe_full_provider_snapshots(&settings, None, &cwd, &reuse)
                            .await
                    };
                    if control
                        .publish_provider_snapshots_if_current(
                            providers,
                            false,
                            generation,
                            &settings,
                            probe_sequence,
                            ProviderSnapshotPublication::IfChanged,
                        )
                        .await
                        .is_some()
                    {
                        control.record_full_provider_refresh();
                        #[cfg(test)]
                        control
                            .latest_full_provider_refresh_generation
                            .store(generation, Ordering::Release);
                        break;
                    }
                    let (latest_generation, latest_settings) = control.settings_snapshot().await;
                    // A newer full refresh under the same settings already published; probing
                    // again would repeat it, and each Antigravity probe opens an account session.
                    if latest_generation == generation
                        && latest_settings == settings
                        && control.full_provider_refresh_completed_since(started)
                    {
                        break;
                    }
                    (generation, settings) = (latest_generation, latest_settings);
                }
                control
                    .full_provider_refresh_running
                    .store(false, Ordering::Release);
                owns_refresh = false;
                let (latest_generation, latest_settings) = control.settings_snapshot().await;
                #[cfg(test)]
                control.pause_full_provider_refresh_handoff().await;
                if latest_generation == generation && latest_settings == settings {
                    break;
                }
                if control
                    .full_provider_refresh_running
                    .swap(true, Ordering::AcqRel)
                {
                    break;
                }
                owns_refresh = true;
                (generation, settings) = (latest_generation, latest_settings);
            }
            if owns_refresh {
                control
                    .full_provider_refresh_running
                    .store(false, Ordering::Release);
            }
        }))
    }

    async fn update_keybinding(&self, method: &str, payload: Value) -> Result<Value, Value> {
        keybindings::validate(&payload, method == "server.upsertKeybinding")
            .map_err(|detail| keybindings_error(&self.keybindings_path, &detail))?;
        let mut rules = self.keybinding_rules.write().await;
        if method == "server.removeKeybinding" {
            rules.retain(|rule| !keybindings::same_rule(rule, &payload));
        } else {
            let target = payload.get("replace").unwrap_or(&payload);
            rules.retain(|rule| !keybindings::same_rule(rule, target));
            let mut rule = payload;
            rule.as_object_mut()
                .expect("validated object")
                .remove("replace");
            rules.push(rule);
            if rules.len() > MAX_KEYBINDINGS {
                let excess = rules.len() - MAX_KEYBINDINGS;
                rules.drain(..excess);
            }
        }
        write_json_atomically(&self.keybindings_path, &*rules)
            .await
            .map_err(|error| keybindings_error(&self.keybindings_path, &error.to_string()))?;
        self.keybinding_issues.write().await.clear();
        let result = json!({ "keybindings": keybindings::resolve(&rules), "issues": [] });
        let version = self.keybindings_version.fetch_add(1, Ordering::AcqRel) + 1;
        self.publish(json!({
            "version": 1,
            "type": "keybindingsUpdated",
            "payload": result.clone(),
            // Read and removed by each config stream before it sends the event.
            "sectionVersion": version,
        }));
        Ok(result)
    }

    fn publish(&self, event: Value) {
        let _ = self.config_events.send(event);
    }

    fn trace_diagnostics(&self) -> Value {
        self.trace_diagnostics.read()
    }
}

fn agent_activity_enabled(settings: &Value, source: AgentActivitySource) -> bool {
    let (field, fallback) = match source {
        AgentActivitySource::Chat => ("enableChatAgentActivity", true),
        AgentActivitySource::Terminal => ("enableTerminalAgentActivity", false),
    };
    settings
        .get(field)
        .and_then(Value::as_bool)
        .unwrap_or(fallback)
}

/// How long a provider's skill and command catalog is answered without re-reading it.
/// Older entries are still answered at once and refreshed in the background.
const CAPABILITY_CACHE_FRESH: Duration = Duration::from_secs(60);
/// Catalogs kept at most; the least recently stored goes first, so worktrees that are gone
/// do not stay for the server's lifetime.
const CAPABILITY_CACHE_ENTRIES: usize = 64;

type CapabilityKey = (String, String);

/// Provider skill and command catalogs by instance and workspace. Discovery starts the
/// provider CLI (about a second for Claude), so a composer opening repeatedly must not
/// wait for it each time. Entries belong to one settings generation.
#[derive(Debug, Default)]
struct CapabilityCache {
    entries: std::collections::HashMap<CapabilityKey, CachedCapabilities>,
    refreshing: std::collections::HashSet<CapabilityKey>,
}

#[derive(Debug)]
struct CachedCapabilities {
    generation: u64,
    stored_at: std::time::Instant,
    value: Value,
}

impl CapabilityCache {
    fn key(payload: &Value) -> Option<CapabilityKey> {
        let field = |name| payload.get(name).and_then(Value::as_str).map(str::to_owned);
        Some((field("instanceId")?, field("cwd")?))
    }

    /// The cached catalog for this generation, and whether it should be refreshed.
    fn cached(&self, key: &CapabilityKey, generation: u64) -> Option<(Value, bool)> {
        self.entries
            .get(key)
            .filter(|entry| entry.generation == generation)
            .map(|entry| {
                (
                    entry.value.clone(),
                    entry.stored_at.elapsed() >= CAPABILITY_CACHE_FRESH,
                )
            })
    }

    /// Keeps a complete catalog. One that reports discovery issues stays uncached, so the
    /// composer's retry discovers again.
    fn store(&mut self, key: CapabilityKey, generation: u64, value: Value) {
        // Entries from older settings can never be answered again.
        self.entries
            .retain(|_, entry| entry.generation == generation);
        if value
            .get("issues")
            .and_then(Value::as_array)
            .is_some_and(|issues| !issues.is_empty())
        {
            self.entries.remove(&key);
            return;
        }
        if !self.entries.contains_key(&key)
            && self.entries.len() >= CAPABILITY_CACHE_ENTRIES
            && let Some(oldest) = self
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.stored_at)
                .map(|(key, _)| key.clone())
        {
            self.entries.remove(&oldest);
        }
        self.entries.insert(
            key,
            CachedCapabilities {
                generation,
                stored_at: std::time::Instant::now(),
                value,
            },
        );
    }
}

impl NativeServerControl {
    /// Runs discovery as a supervised task that finishes its cleanup even if the caller
    /// stops waiting, and caches a successful catalog.
    async fn discover_provider_capabilities(
        &self,
        payload: Value,
        cancellation: CancellationToken,
    ) -> Result<Value, Value> {
        let key = CapabilityCache::key(&payload);
        let generation = self.settings_generation.load(Ordering::Acquire);
        let task = {
            let _guard = self
                .capability_admission
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            if self.capability_shutdown.is_cancelled() {
                return Err(
                    json!({"_tag":"ServerProviderCapabilitiesError","reason":"Skill discovery is unavailable while the server is shutting down."}),
                );
            }
            let owner = self.clone();
            self.capability_tasks.spawn(async move {
                let cancellation = cancellation.child_token();
                let probe = owner.provider_capabilities(&payload, &cancellation);
                tokio::pin!(probe);
                tokio::select! {
                    biased;
                    () = owner.capability_shutdown.cancelled() => {
                        cancellation.cancel();
                        probe.await
                    }
                    result = &mut probe => result,
                }
            })
        };
        let result = match task.await {
            Ok(result) => result,
            Err(error) if error.is_panic() => std::panic::resume_unwind(error.into_panic()),
            Err(_) => {
                Err(json!({"_tag":"RequestCancelled","method":"server.getProviderCapabilities"}))
            }
        };
        if let (Some(key), Ok(value)) = (key, &result) {
            self.capability_cache
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .store(key, generation, value.clone());
        }
        result
    }

    async fn provider_capabilities_cached(
        &self,
        payload: Value,
        cancellation: CancellationToken,
    ) -> Result<Value, Value> {
        let Some(key) = CapabilityCache::key(&payload) else {
            return self
                .discover_provider_capabilities(payload, cancellation)
                .await;
        };
        let cached = {
            let _guard = self.settings_update_lock.lock().await;
            let current_generation = self.settings_generation.load(Ordering::Acquire);
            let settings =
                crate::server_settings::ProviderSettingsStore::new(&self.state_directory)
                    .get()
                    .await;
            match settings {
                Ok(settings) => {
                    let settings_json = serde_json::to_value(settings).map_err(|error| {
                        json!({"_tag":"ServerProviderCapabilitiesError","reason":error.to_string()})
                    })?;
                    let fs_check = provider_inventory::instance_capability_cache_check(
                        &settings_json,
                        &key.0,
                        (!key.1.is_empty()).then(|| PathBuf::from(&key.1)),
                    );
                    let mut cache = self
                        .capability_cache
                        .lock()
                        .unwrap_or_else(|error| error.into_inner());
                    match fs_check {
                        None => {
                            cache.entries.remove(&key);
                            cache.refreshing.remove(&key);
                            None
                        }
                        Some(fs_check) => cache
                            .cached(&key, current_generation)
                            .map(|(value, stale)| (fs_check, value, stale)),
                    }
                }
                Err(error) => {
                    let mut cache = self
                        .capability_cache
                        .lock()
                        .unwrap_or_else(|error| error.into_inner());
                    cache.entries.remove(&key);
                    cache.refreshing.remove(&key);
                    return Err(json!({
                        "_tag": "ServerProviderCapabilitiesError",
                        "reason": error.to_string(),
                    }));
                }
            }
        };
        let cached = if let Some((fs_check, value, stale)) = cached {
            let fs_task = tokio::task::spawn_blocking(move || fs_check.paths_exist());
            let paths_valid = tokio::select! {
                biased;
                () = cancellation.cancelled() => {
                    return Err(json!({
                        "_tag": "RequestCancelled",
                        "method": "server.getProviderCapabilities",
                    }));
                }
                result = tokio::time::timeout(Duration::from_secs(2), fs_task) => {
                    matches!(result, Ok(Ok(true)))
                }
            };
            if paths_valid {
                Some((value, stale))
            } else {
                let mut cache = self
                    .capability_cache
                    .lock()
                    .unwrap_or_else(|error| error.into_inner());
                cache.entries.remove(&key);
                cache.refreshing.remove(&key);
                None
            }
        } else {
            None
        };
        if let Some((value, stale)) = cached {
            if stale {
                let should_refresh = {
                    let mut cache = self
                        .capability_cache
                        .lock()
                        .unwrap_or_else(|error| error.into_inner());
                    cache.refreshing.insert(key.clone())
                };
                if should_refresh {
                    let owner = self.clone();
                    tokio::spawn(async move {
                        if let Err(error) = owner
                            .discover_provider_capabilities(payload, CancellationToken::new())
                            .await
                        {
                            // The reason can carry provider error text that names skills.
                            let tag = error.get("_tag").and_then(Value::as_str);
                            tracing::warn!(
                                instance_id = %key.0,
                                tag = tag.unwrap_or_default(),
                                "background provider capability refresh failed"
                            );
                            owner
                                .capability_cache
                                .lock()
                                .unwrap_or_else(|error| error.into_inner())
                                .entries
                                .remove(&key);
                        }
                        owner
                            .capability_cache
                            .lock()
                            .unwrap_or_else(|error| error.into_inner())
                            .refreshing
                            .remove(&key);
                    });
                }
            }
            return Ok(value);
        }
        self.discover_provider_capabilities(payload, cancellation)
            .await
    }
}

impl ProductionServerControl for NativeServerControl {
    fn update_tool(
        &self,
        payload: Value,
        admission: Option<crate::maintenance::RpcPermit>,
    ) -> JsonFuture {
        let control = self.clone();
        Box::pin(async move { control.run_tool_update(payload, admission).await })
    }

    fn call(
        &self,
        method: &'static str,
        payload: Value,
        cancellation: CancellationToken,
    ) -> JsonFuture {
        let control = self.clone();
        Box::pin(async move {
            if cancellation.is_cancelled() {
                return Err(json!({ "_tag": "RequestCancelled", "method": method }));
            }
            match method {
                "server.getConfig" => match &control.settings_load_error {
                    Some(error) => Err(error.clone()),
                    None => Ok(control.config_snapshot().await),
                },
                "server.getSettings" => match &control.settings_load_error {
                    Some(error) => Err(error.clone()),
                    None => Ok(control.settings.read().await.clone()),
                },
                "server.updateSettings" => control.update_settings(payload).await,
                "server.getProviderCapabilities" => {
                    control
                        .provider_capabilities_cached(payload, cancellation)
                        .await
                }
                "server.refreshProviders" => {
                    // The task owns the manual-refresh guard through probe, publish,
                    // and completion recording even if the RPC future is dropped.
                    match tokio::spawn(async move { control.refresh_providers(&payload).await })
                        .await
                    {
                        Ok(providers) => Ok(providers),
                        Err(error) if error.is_panic() => {
                            std::panic::resume_unwind(error.into_panic())
                        }
                        Err(_) => Err(json!({ "_tag": "RequestCancelled", "method": method })),
                    }
                }
                "server.updateProvider" => control.update_provider(&payload, cancellation).await,
                "server.updateTool" => control.run_tool_update(payload, None).await,
                "server.upsertKeybinding" | "server.removeKeybinding" => {
                    control.update_keybinding(method, payload).await
                }
                "server.getTraceDiagnostics" => Ok(control.trace_diagnostics()),
                "mcpClients.getRegistrations" => {
                    let settings = control.settings.read().await.clone();
                    let host = mcp_client_registration::Host::current(&control.config.base_dir);
                    let launch = mcp_launch_argv(&control.config);
                    Ok(mcp_client_registration::registrations(
                        &settings,
                        launch.as_deref(),
                        &host,
                        &cancellation,
                    )
                    .await)
                }
                "mcpClients.register" => {
                    let settings = control.settings.read().await.clone();
                    let host = mcp_client_registration::Host::current(&control.config.base_dir);
                    let launch = mcp_launch_argv(&control.config);
                    mcp_client_registration::register(&settings, launch, payload, &host).await
                }
                "mcpClients.unregister" => {
                    let settings = control.settings.read().await.clone();
                    let host = mcp_client_registration::Host::current(&control.config.base_dir);
                    mcp_client_registration::unregister(&settings, payload, &host).await
                }
                _ => Err(json!({
                    "_tag": "InvalidRequest",
                    "method": method,
                    "message": "Unsupported native server-control request.",
                })),
            }
        })
    }

    fn subscribe(&self, method: &'static str, cancellation: CancellationToken) -> JsonStream {
        let (sender, receiver) = mpsc::channel(8);
        let control = self.clone();
        tokio::spawn(async move {
            match method {
                "subscribeServerConfig" => {
                    if let Some(error) = &control.settings_load_error {
                        let _ = sender.send(Err(error.clone())).await;
                        return;
                    }
                    let (generation, settings) = control.settings_snapshot().await;
                    let cwd =
                        std::env::current_dir().unwrap_or_else(|_| control.config.base_dir.clone());
                    let _ = control.start_full_provider_refresh(
                        generation,
                        settings,
                        cwd,
                        FullProviderRefreshTrigger::Subscription,
                    );
                    let mut updates = control.config_events.subscribe();
                    // The config as this stream's client holds it, so a capability change
                    // can be sent without moving any other part of it, and the version of
                    // each part it holds, so no event older than it is sent after it.
                    let (mut sent, mut held) = control.versioned_config_snapshot().await;
                    if send_event(
                        &sender,
                        json!({
                            "version": 1,
                            "type": "snapshot",
                            "config": sent.clone(),
                        }),
                    )
                    .await
                    .is_err()
                    {
                        return;
                    }
                    loop {
                        tokio::select! {
                            () = cancellation.cancelled() => return,
                            event = updates.recv() => match event {
                                Ok(mut event) => {
                                    if !held.advance(&mut event) {
                                        continue;
                                    }
                                    // The tools publisher copies the provider list outside the
                                    // lock provider writers publish under, so that copy can be
                                    // older than the list already sent.
                                    if event["type"] == "providerStatuses"
                                        && event["payload"].get("tools").is_some()
                                    {
                                        event["payload"]["providers"] = sent["providers"].clone();
                                    }
                                    // Only the environment changed: everything else is what
                                    // this stream already sent, so a settingsUpdated still
                                    // queued behind the marker never lands on newer settings.
                                    let event = if event["type"] == CONFIG_SNAPSHOT_REFRESH_EVENT {
                                        let environment = control.environment();
                                        // Already sent, as when the probe answered before this
                                        // stream's first snapshot was built.
                                        if sent["environment"] == environment {
                                            continue;
                                        }
                                        sent["environment"] = environment;
                                        json!({
                                            "version": 1,
                                            "type": "snapshot",
                                            "config": sent.clone(),
                                        })
                                    } else {
                                        // A manual provider refresh republishes the whole provider
                                        // list even when nothing in it changed.
                                        if !config_stream_event_changes(&sent, &event) {
                                            continue;
                                        }
                                        apply_config_stream_event(&mut sent, &event);
                                        event
                                    };
                                    if send_event(&sender, event).await.is_err() {
                                        return;
                                    }
                                }
                                Err(broadcast::error::RecvError::Lagged(_)) => {
                                    // Dropped events can include a capability marker: send the
                                    // whole config again. Resubscribing first skips the retained
                                    // events older than it, and anything after it is newer.
                                    updates = updates.resubscribe();
                                    let (current, versions) =
                                        control.versioned_config_snapshot().await;
                                    // A dropped settingsUpdated can hold a rotated secret, which
                                    // redacts to the same settings. The client refreshes provider
                                    // capabilities on that event, never on equal settings.
                                    let settings_hidden = versions.settings != held.settings
                                        && sent["settings"] == current["settings"];
                                    held = versions;
                                    if !config_content_eq(&sent, &current) {
                                        sent = current;
                                        let snapshot = json!({
                                            "version": 1,
                                            "type": "snapshot",
                                            "config": sent.clone(),
                                        });
                                        if send_event(&sender, snapshot).await.is_err() {
                                            return;
                                        }
                                    }
                                    if settings_hidden {
                                        let event = json!({
                                            "version": 1,
                                            "type": "settingsUpdated",
                                            "payload": { "settings": sent["settings"].clone() },
                                        });
                                        if send_event(&sender, event).await.is_err() {
                                            return;
                                        }
                                    }
                                }
                                Err(broadcast::error::RecvError::Closed) => return,
                            }
                        }
                    }
                }
                "subscribeServerLifecycle" => {
                    let cwd = current_directory(&control.config);
                    let project_name = Path::new(&cwd)
                        .file_name()
                        .and_then(|name| name.to_str())
                        .filter(|name| !name.is_empty())
                        .unwrap_or("BiBCode");
                    let activity_protocol_registered =
                        control.activity_protocol_registered.load(Ordering::Acquire);
                    let merge_into_git_supported =
                        control.merge_into_git_supported.load(Ordering::Acquire);
                    let storage_timeout_diagnostics_registered = control
                        .storage_timeout_diagnostics_registered
                        .load(Ordering::Acquire);
                    let environment = environment_descriptor(
                        &control.config,
                        activity_protocol_registered,
                        merge_into_git_supported,
                        storage_timeout_diagnostics_registered,
                    );
                    if send_event(
                        &sender,
                        json!({
                            "version": 1,
                            "sequence": 1,
                            "type": "welcome",
                            "payload": {
                                "environment": environment,
                                "cwd": cwd,
                                "projectName": project_name,
                            },
                        }),
                    )
                    .await
                    .is_err()
                    {
                        return;
                    }
                    if send_event(
                        &sender,
                        json!({
                            "version": 1,
                            "sequence": 2,
                            "type": "ready",
                            "payload": {
                                "at": now_iso(),
                                "environment": environment_descriptor(
                                    &control.config,
                                    activity_protocol_registered,
                                    merge_into_git_supported,
                                    storage_timeout_diagnostics_registered,
                                ),
                            },
                        }),
                    )
                    .await
                    .is_err()
                    {
                        return;
                    }
                    cancellation.cancelled().await;
                }
                _ => {}
            }
        });
        receiver
    }
}

/// The version of each config part a stream's client holds. Every versioned event carries its
/// part's version in `sectionVersion`, taken where its writer bumped it.
#[derive(Clone, Copy, Debug)]
struct ConfigVersions {
    settings: u64,
    keybindings: u64,
    providers: u64,
    tools: u64,
}

impl ConfigVersions {
    /// Removes the event's version and records it; false when the client already holds that
    /// part at this version or a newer one, so the event must not be sent.
    fn advance(&mut self, event: &mut Value) -> bool {
        let Some(version) = event
            .as_object_mut()
            .and_then(|event| event.remove("sectionVersion"))
            .and_then(|version| version.as_u64())
        else {
            return true;
        };
        let held = match event["type"].as_str() {
            Some("settingsUpdated") => &mut self.settings,
            Some("keybindingsUpdated") => &mut self.keybindings,
            Some("providerStatuses") if event["payload"].get("tools").is_some() => &mut self.tools,
            Some("providerStatuses") => &mut self.providers,
            _ => return true,
        };
        if version <= *held {
            return false;
        }
        *held = version;
        true
    }
}

/// Applies a config stream event the way a client does: a snapshot replaces the config, and
/// each update replaces the part it names.
fn apply_config_stream_event(config: &mut Value, event: &Value) {
    let payload = &event["payload"];
    match event["type"].as_str() {
        Some("snapshot") => *config = event["config"].clone(),
        Some("settingsUpdated") => config["settings"] = payload["settings"].clone(),
        Some("keybindingsUpdated") => {
            config["keybindings"] = payload["keybindings"].clone();
            config["issues"] = payload["issues"].clone();
        }
        Some("providerStatuses") => {
            config["providers"] = payload["providers"].clone();
            if let Some(tools) = payload.get("tools") {
                config["tools"] = tools.clone();
            }
        }
        _ => {}
    }
}

/// Whether two configs differ only in provider probe timestamps, which are never published on
/// their own either.
fn config_content_eq(sent: &Value, current: &Value) -> bool {
    let (Value::Object(sent), Value::Object(current)) = (sent, current) else {
        return sent == current;
    };
    sent.len() == current.len()
        && sent
            .iter()
            .all(|(key, value)| match (key.as_str(), current.get(key)) {
                ("providers", Some(Value::Array(next))) => value.as_array().is_some_and(|held| {
                    held.len() == next.len()
                        && held
                            .iter()
                            .zip(next)
                            .all(|(held, next)| provider_snapshot_content_eq(held, next))
                }),
                (_, next) => next == Some(value),
            })
}

/// Whether a provider list event would change the config a client holds. Every other event is
/// sent as published.
fn config_stream_event_changes(config: &Value, event: &Value) -> bool {
    let payload = &event["payload"];
    event["type"] != "providerStatuses"
        || config["providers"] != payload["providers"]
        || payload
            .get("tools")
            .is_some_and(|tools| config["tools"] != *tools)
}

async fn send_event(
    sender: &mpsc::Sender<Result<Vec<Value>, Value>>,
    event: Value,
) -> Result<(), ()> {
    sender.send(Ok(vec![event])).await.map_err(|_| ())
}

fn validate_settings_document(settings: &Value) -> Result<(), String> {
    let object = settings
        .as_object()
        .ok_or_else(|| "settings document must be an object".to_owned())?;
    let normalized = normalize_legacy_settings_for_validation(settings);
    serde_json::from_value::<ProviderSettingsState>(normalized)
        .map_err(|error| format!("invalid known provider settings shape: {error}"))?;

    validate_optional_bool(object, "enableAssistantStreaming")?;
    validate_optional_bool(object, "enableProviderUpdateChecks")?;
    validate_optional_bool(object, "enableAgentActivity")?;
    validate_optional_bool(object, "enableChatAgentActivity")?;
    validate_optional_bool(object, "enableTerminalAgentActivity")?;
    validate_optional_bool(object, "enableProfiler")?;
    validate_optional_bool(object, "enableDevicePreviews")?;
    validate_optional_bool(object, "enableMcpServer")?;
    validate_optional_bool(object, "enableWebhooks")?;
    if let Some(access) = object.get("mcpServerAccess")
        && access
            .as_str()
            .and_then(crate::mcp::control::McpAccess::parse)
            .is_none()
    {
        return Err(
            "mcpServerAccess must be read-only, approval-required, auto-accept-edits or full-access"
                .to_owned(),
        );
    }
    if let Some(capabilities) = object.get("mcpCapabilities") {
        let capabilities = capabilities
            .as_object()
            .ok_or_else(|| "mcpCapabilities must be an object".to_owned())?;
        for capability in crate::mcp::control::McpCapability::ALL {
            validate_optional_bool(capabilities, capability.key())?;
        }
    }
    validate_optional_bool(object, "newWorktreesStartFromOrigin")?;
    validate_optional_string(object, "worktreeBaseDirectory")?;
    validate_optional_string(object, "addProjectBaseDirectory")?;
    validate_optional_duration_millis(object, "automaticGitFetchInterval")?;
    if let Some(mode) = object.get("defaultThreadEnvMode") {
        match mode.as_str() {
            Some("local" | "worktree") => {}
            _ => {
                return Err(
                    "defaultThreadEnvMode must be either \"local\" or \"worktree\"".to_owned(),
                );
            }
        }
    }
    if let Some(selection) = object.get("textGenerationModelSelection") {
        validate_model_selection(selection, "textGenerationModelSelection")?;
    }
    if let Some(default_agent) = object.get("defaultAgent") {
        validate_default_agent(default_agent, "defaultAgent")?;
    }
    if let Some(agent) = object.get("codeReviewAgent") {
        validate_default_agent(agent, "codeReviewAgent")?;
    }
    if let Some(selection) = object.get("codeReviewModelSelection")
        && !selection.is_null()
    {
        validate_model_selection(selection, "codeReviewModelSelection")?;
    }
    if let Some(prompt) = object.get("codeReviewPrompt") {
        let max = crate::orchestration::engine::CODE_REVIEW_PROMPT_MAX_LENGTH;
        if prompt
            .as_str()
            .is_none_or(|prompt| prompt.encode_utf16().count() > max)
        {
            return Err(format!(
                "codeReviewPrompt must be a string of at most {max} characters"
            ));
        }
    }
    if let Some(providers) = object.get("providers") {
        validate_legacy_provider_settings(providers)?;
    }
    if let Some(instances) = object.get("providerInstances") {
        validate_provider_instances(instances)?;
    }
    if let Some(defaults) = object.get("providerSessionDefaults") {
        validate_provider_session_defaults(defaults)?;
    }
    if let Some(terminal) = object.get("terminal") {
        let terminal = terminal
            .as_object()
            .ok_or_else(|| "terminal must be an object".to_owned())?;
        validate_optional_bool(terminal, "webglEnabled")?;
    }
    if let Some(agent_messaging) = object.get("agentMessaging") {
        let agent_messaging = agent_messaging
            .as_object()
            .ok_or_else(|| "agentMessaging must be an object".to_owned())?;
        validate_optional_bool(agent_messaging, "enabled")?;
    }
    if let Some(usage_access) = object.get("usageAccess") {
        let usage_access = usage_access
            .as_object()
            .ok_or_else(|| "usageAccess must be an object".to_owned())?;
        for provider in ["claude", "codex", "antigravity"] {
            if let Some(value) = usage_access.get(provider) {
                match value.as_str() {
                    Some("ask" | "allow" | "deny") => {}
                    _ => {
                        return Err(format!(
                            "usageAccess.{provider} must be \"ask\", \"allow\", or \"deny\""
                        ));
                    }
                }
            }
        }
    }
    Ok(())
}

/// The command an MCP agent on this host runs to reach this server (#139): this executable,
/// `mcp`, this data root and, for the `dev` state, its dev URL. The UI wraps it for WSL or SSH
/// and quotes it, so it never guesses a path, a root or a state. `null` when the executable is
/// unknown.
fn mcp_launch(config: &ServerConfig) -> Value {
    mcp_launch_argv(config).map_or(Value::Null, |argv| json!({ "argv": argv }))
}

fn mcp_launch_argv(config: &ServerConfig) -> Option<Vec<String>> {
    let executable = std::env::current_exe().ok()?;
    let mut argv = vec![
        executable.to_string_lossy().into_owned(),
        "mcp".to_owned(),
        "--base-dir".to_owned(),
        config.base_dir.to_string_lossy().into_owned(),
    ];
    if let Some(dev_url) = &config.dev_url {
        argv.extend(["--dev-url".to_owned(), dev_url.to_string()]);
    }
    Some(argv)
}

fn webhooks_setting(settings: &Value) -> bool {
    settings.get("enableWebhooks").and_then(Value::as_bool) == Some(true)
}

fn agent_messaging_setting(settings: &Value) -> bool {
    settings
        .pointer("/agentMessaging/enabled")
        .and_then(Value::as_bool)
        == Some(true)
}

fn device_previews_setting(settings: &Value) -> bool {
    settings
        .get("enableDevicePreviews")
        .and_then(Value::as_bool)
        == Some(true)
}

fn automatic_git_fetch_interval(settings: &Value) -> Duration {
    let Some(milliseconds) = settings
        .get("automaticGitFetchInterval")
        .and_then(Value::as_f64)
    else {
        return Duration::from_secs(180);
    };
    Duration::try_from_secs_f64(milliseconds / 1_000.0).unwrap_or(Duration::MAX)
}

fn normalize_legacy_settings_for_validation(settings: &Value) -> Value {
    let mut normalized = settings.clone();
    if let Some(object) = normalized.as_object_mut()
        && object.contains_key("automaticGitFetchInterval")
    {
        // The public contract accepts every nonnegative JSON number, including
        // fractional milliseconds. ProviderSettingsState predates that
        // contract and uses u64, so validate the real shape separately and
        // neutralize only the surrogate decode.
        object.insert("automaticGitFetchInterval".to_owned(), json!(0));
    }
    if let Some(instances) = normalized
        .get_mut("providerInstances")
        .and_then(Value::as_object_mut)
    {
        for instance in instances.values_mut().filter_map(Value::as_object_mut) {
            instance.entry("config").or_insert(Value::Null);
        }
    }
    if let Some(defaults) = normalized
        .get_mut("providerSessionDefaults")
        .and_then(Value::as_object_mut)
    {
        for options in defaults.values_mut().filter_map(|value| {
            value
                .as_object_mut()
                .and_then(|value| value.get_mut("options"))
        }) {
            let Some(legacy) = options.as_object() else {
                continue;
            };
            *options = Value::Array(
                legacy
                    .iter()
                    .filter_map(|(id, value)| match value {
                        Value::String(value)
                            if !id.trim().is_empty() && !value.trim().is_empty() =>
                        {
                            Some(json!({ "id": id.trim(), "value": value.trim() }))
                        }
                        Value::Bool(value) if !id.trim().is_empty() => {
                            Some(json!({ "id": id.trim(), "value": value }))
                        }
                        _ => None,
                    })
                    .collect(),
            );
        }
    }
    normalized
}

fn validate_optional_bool(
    object: &serde_json::Map<String, Value>,
    field: &str,
) -> Result<(), String> {
    if object.get(field).is_some_and(|value| !value.is_boolean()) {
        return Err(format!("{field} must be a boolean"));
    }
    Ok(())
}

fn validate_optional_string(
    object: &serde_json::Map<String, Value>,
    field: &str,
) -> Result<(), String> {
    if object.get(field).is_some_and(|value| !value.is_string()) {
        return Err(format!("{field} must be a string"));
    }
    Ok(())
}

fn validate_optional_duration_millis(
    object: &serde_json::Map<String, Value>,
    field: &str,
) -> Result<(), String> {
    if let Some(value) = object.get(field)
        && value
            .as_f64()
            .is_none_or(|milliseconds| !milliseconds.is_finite() || milliseconds < 0.0)
    {
        return Err(format!("{field} must be a nonnegative number"));
    }
    Ok(())
}

fn validate_optional_string_array(
    object: &serde_json::Map<String, Value>,
    field: &str,
) -> Result<(), String> {
    if let Some(value) = object.get(field)
        && !value
            .as_array()
            .is_some_and(|values| values.iter().all(Value::is_string))
    {
        return Err(format!("{field} must be an array of strings"));
    }
    Ok(())
}

fn validate_non_empty_string(value: &Value, field: &str) -> Result<(), String> {
    if value.as_str().is_none_or(|value| value.trim().is_empty()) {
        return Err(format!("{field} must be a non-empty string"));
    }
    Ok(())
}

fn validate_slug(value: &str, field: &str) -> Result<(), String> {
    let value = value.trim();
    let mut characters = value.chars();
    if value.len() > 64
        || characters
            .next()
            .is_none_or(|character| !character.is_ascii_alphabetic())
        || characters.any(|character| {
            !character.is_ascii_alphanumeric() && character != '-' && character != '_'
        })
    {
        return Err(format!("{field} must be a valid provider slug"));
    }
    Ok(())
}

fn validate_model_selection(selection: &Value, field: &str) -> Result<(), String> {
    let selection = selection
        .as_object()
        .ok_or_else(|| format!("{field} must be an object"))?;
    validate_non_empty_string(
        selection
            .get("model")
            .ok_or_else(|| format!("{field}.model is required"))?,
        &format!("{field}.model"),
    )?;
    let instance_id = selection
        .get("instanceId")
        .or_else(|| selection.get("provider"))
        .and_then(Value::as_str)
        .ok_or_else(|| format!("{field}.instanceId is required"))?;
    validate_slug(instance_id, &format!("{field}.instanceId"))?;
    if let Some(options) = selection.get("options") {
        validate_provider_options(options, &format!("{field}.options"))?;
    }
    Ok(())
}

fn validate_default_agent(value: &Value, field: &str) -> Result<(), String> {
    let selection = value
        .as_object()
        .ok_or_else(|| format!("{field} must be an object"))?;
    match selection.get("kind").and_then(Value::as_str) {
        Some("chat" | "terminal") => {}
        _ => {
            return Err(format!(
                "{field}.kind must be either \"chat\" or \"terminal\""
            ));
        }
    }
    validate_slug(
        selection
            .get("instanceId")
            .and_then(Value::as_str)
            .ok_or_else(|| format!("{field}.instanceId is required"))?,
        &format!("{field}.instanceId"),
    )
}

fn validate_legacy_provider_settings(providers: &Value) -> Result<(), String> {
    let providers = providers
        .as_object()
        .ok_or_else(|| "providers must be an object".to_owned())?;
    for (driver, string_fields) in [
        ("codex", &["binaryPath", "homePath", "shadowHomePath"][..]),
        ("claudeAgent", &["binaryPath", "homePath", "launchArgs"][..]),
        ("cursor", &["binaryPath", "apiEndpoint"][..]),
        ("grok", &["binaryPath"][..]),
        (
            "opencode",
            &["binaryPath", "serverUrl", "serverPassword"][..],
        ),
        ("antigravity", &["binaryPath"][..]),
    ] {
        let Some(settings) = providers.get(driver) else {
            continue;
        };
        let settings = settings
            .as_object()
            .ok_or_else(|| format!("providers.{driver} must be an object"))?;
        validate_optional_bool(settings, "enabled")?;
        for field in string_fields {
            validate_optional_string(settings, field)?;
        }
        validate_optional_string_array(settings, "customModels")?;
    }
    Ok(())
}

fn validate_provider_instances(instances: &Value) -> Result<(), String> {
    let instances = instances
        .as_object()
        .ok_or_else(|| "providerInstances must be an object".to_owned())?;
    for (instance_id, instance) in instances {
        validate_slug(instance_id, "providerInstances key")?;
        let instance = instance
            .as_object()
            .ok_or_else(|| format!("providerInstances.{instance_id} must be an object"))?;
        let driver = instance
            .get("driver")
            .and_then(Value::as_str)
            .ok_or_else(|| format!("providerInstances.{instance_id}.driver is required"))?;
        validate_slug(driver, &format!("providerInstances.{instance_id}.driver"))?;
        validate_optional_bool(instance, "enabled")?;
        for field in ["displayName", "accentColor"] {
            if let Some(value) = instance.get(field) {
                validate_non_empty_string(
                    value,
                    &format!("providerInstances.{instance_id}.{field}"),
                )?;
            }
        }
        if let Some(environment) = instance.get("environment") {
            let environment = environment.as_array().ok_or_else(|| {
                format!("providerInstances.{instance_id}.environment must be an array")
            })?;
            let mut names: Vec<&str> = Vec::with_capacity(environment.len());
            for (index, variable) in environment.iter().enumerate() {
                let variable = variable.as_object().ok_or_else(|| {
                    format!(
                        "providerInstances.{instance_id}.environment[{index}] must be an object"
                    )
                })?;
                let name = variable
                    .get("name")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        format!(
                            "providerInstances.{instance_id}.environment[{index}].name is required"
                        )
                    })?;
                let mut characters = name.trim().chars();
                if name.trim().len() > 128
                    || characters.next().is_none_or(|character| {
                        !character.is_ascii_alphabetic() && character != '_'
                    })
                    || characters
                        .any(|character| !character.is_ascii_alphanumeric() && character != '_')
                {
                    return Err(format!(
                        "providerInstances.{instance_id}.environment[{index}].name is invalid"
                    ));
                }
                if let Some(existing) = names
                    .iter()
                    .find(|existing| existing.eq_ignore_ascii_case(name.trim()))
                {
                    return Err(format!(
                        "providerInstances.{instance_id}.environment[{index}].name duplicates {existing}"
                    ));
                }
                names.push(name.trim());
                validate_optional_string(variable, "value")?;
                validate_optional_bool(variable, "sensitive")?;
                validate_optional_bool(variable, "valueRedacted")?;
            }
        }
    }
    Ok(())
}

fn validate_provider_session_defaults(defaults: &Value) -> Result<(), String> {
    let defaults = defaults
        .as_object()
        .ok_or_else(|| "providerSessionDefaults must be an object".to_owned())?;
    for (driver, value) in defaults {
        validate_slug(driver, "providerSessionDefaults key")?;
        let value = value
            .as_object()
            .ok_or_else(|| format!("providerSessionDefaults.{driver} must be an object"))?;
        validate_non_empty_string(
            value
                .get("model")
                .ok_or_else(|| format!("providerSessionDefaults.{driver}.model is required"))?,
            &format!("providerSessionDefaults.{driver}.model"),
        )?;
        if let Some(options) = value.get("options") {
            validate_provider_options(
                options,
                &format!("providerSessionDefaults.{driver}.options"),
            )?;
        }
    }
    Ok(())
}

fn validate_provider_options(options: &Value, field: &str) -> Result<(), String> {
    if options.is_object() {
        return Ok(());
    }
    let options = options
        .as_array()
        .ok_or_else(|| format!("{field} must be an array or legacy object"))?;
    for (index, option) in options.iter().enumerate() {
        let option = option
            .as_object()
            .ok_or_else(|| format!("{field}[{index}] must be an object"))?;
        validate_non_empty_string(
            option
                .get("id")
                .ok_or_else(|| format!("{field}[{index}].id is required"))?,
            &format!("{field}[{index}].id"),
        )?;
        let value = option
            .get("value")
            .ok_or_else(|| format!("{field}[{index}].value is required"))?;
        match value {
            Value::String(value) if !value.trim().is_empty() => {}
            Value::Bool(_) => {}
            _ => {
                return Err(format!(
                    "{field}[{index}].value must be a non-empty string or boolean"
                ));
            }
        }
    }
    Ok(())
}

fn usage_access_settings_from_document(
    settings: &Value,
) -> crate::server_settings::UsageAccessSettings {
    let Some(usage_access) = settings.get("usageAccess").and_then(Value::as_object) else {
        return crate::server_settings::UsageAccessSettings::default();
    };
    crate::server_settings::UsageAccessSettings {
        claude: usage_access
            .get("claude")
            .map(crate::server_settings::ProviderUsageAccess::parse_lossy)
            .unwrap_or_default(),
        codex: usage_access
            .get("codex")
            .map(crate::server_settings::ProviderUsageAccess::parse_lossy)
            .unwrap_or_default(),
        antigravity: usage_access
            .get("antigravity")
            .map(crate::server_settings::ProviderUsageAccess::parse_lossy)
            .unwrap_or_default(),
    }
}

fn sanitize_persisted_usage_access(settings: &mut Value) {
    let Some(object) = settings.as_object_mut() else {
        return;
    };
    let Some(usage_access) = object.get_mut("usageAccess") else {
        return;
    };
    let Some(usage_access_obj) = usage_access.as_object_mut() else {
        *usage_access = json!({});
        return;
    };
    for provider in ["claude", "codex", "antigravity"] {
        if let Some(value) = usage_access_obj.get_mut(provider)
            && !matches!(value.as_str(), Some("ask" | "allow" | "deny"))
        {
            *value = json!("ask");
        }
    }
}

fn apply_settings_defaults(settings: &mut Value) {
    if !settings.is_object() {
        *settings = json!({});
    }
    normalize_agent_activity_settings(settings);
    settings
        .as_object_mut()
        .expect("settings object")
        .remove("observability");
    crate::server_settings::merge_missing(
        settings,
        &json!({
            "enableAssistantStreaming": false,
            "enableProviderUpdateChecks": true,
            "enableChatAgentActivity": true,
            "enableTerminalAgentActivity": false,
            "enableMcpServer": true,
            "enableWebhooks": false,
            "mcpServerAccess": "approval-required",
            "mcpCapabilities": {
                "workspace": true,
                "sourceControl": true,
                "files": true,
                "diagnostics": true,
                "terminals": false,
            },
            "automaticGitFetchInterval": 180_000,
            "defaultThreadEnvMode": "local",
            "newWorktreesStartFromOrigin": false,
            "worktreeBaseDirectory": "",
            "addProjectBaseDirectory": "",
            "textGenerationModelSelection": {
                "instanceId": "codex",
                "model": "auto",
            },
            "providers": crate::server_settings::built_in_provider_defaults(),
            "providerInstances": {},
            "providerSessionDefaults": {},
            "terminal": { "webglEnabled": true },
            "agentMessaging": { "enabled": false },
            "usageAccess": { "claude": "ask", "codex": "ask", "antigravity": "ask" },
        }),
    );
    // A blank path reads as the default, as the settings contract decodes it.
    if let Some(antigravity) = settings.pointer_mut("/providers/antigravity")
        && antigravity["binaryPath"]
            .as_str()
            .is_some_and(|path| path.trim().is_empty())
    {
        antigravity["binaryPath"] = json!("agy");
    }
    for instance in settings
        .get_mut("providerInstances")
        .and_then(Value::as_object_mut)
        .into_iter()
        .flat_map(|instances| instances.values_mut())
        .filter(|instance| instance["driver"] == "antigravity")
    {
        if let Some(path) = instance.pointer_mut("/config/binaryPath")
            && path.as_str().is_some_and(|path| path.trim().is_empty())
        {
            *path = json!("agy");
        }
    }
    let object = settings.as_object_mut().expect("settings object");
    object
        .entry("defaultAgent")
        .or_insert_with(|| json!({ "kind": "chat", "instanceId": "codex" }));
    object
        .entry("codeReviewAgent")
        .or_insert_with(|| json!({ "kind": "chat", "instanceId": "codex" }));
    object
        .entry("codeReviewModelSelection")
        .or_insert(Value::Null);
    object
        .entry("codeReviewPrompt")
        .or_insert_with(|| json!(""));
}

fn apply_settings_patch(target: &mut Value, patch: Value) {
    let Some(patch) = patch.as_object() else {
        return;
    };
    let target = target.as_object_mut().expect("settings object");
    for (key, value) in patch {
        if key == "providerInstances"
            || key == "providerSessionDefaults"
            || key == "automaticGitFetchInterval"
            || key == "defaultAgent"
            || key == "codeReviewAgent"
            || key == "codeReviewModelSelection"
        {
            target.insert(key.clone(), value.clone());
            continue;
        }
        if key == "textGenerationModelSelection"
            && value.as_object().is_some_and(|selection| {
                selection.contains_key("instanceId") || selection.contains_key("model")
            })
        {
            target.insert(key.clone(), value.clone());
            continue;
        }
        match target.get_mut(key) {
            Some(existing) if existing.is_object() && value.is_object() => {
                merge_patch(existing, value.clone());
            }
            _ => {
                target.insert(key.clone(), value.clone());
            }
        }
    }
}

fn merge_patch(target: &mut Value, patch: Value) {
    match (target, patch) {
        (Value::Object(target), Value::Object(patch)) => {
            for (key, value) in patch {
                match target.get_mut(&key) {
                    Some(existing) if existing.is_object() && value.is_object() => {
                        merge_patch(existing, value);
                    }
                    _ => {
                        target.insert(key, value);
                    }
                }
            }
        }
        (target, patch) => *target = patch,
    }
}

async fn persist_sensitive_environment(root: &Path, settings: &mut Value) -> Result<(), String> {
    let Some(instances) = settings
        .get_mut("providerInstances")
        .and_then(Value::as_object_mut)
    else {
        return Ok(());
    };
    for (instance_id, instance) in instances {
        let Some(environment) = instance
            .get_mut("environment")
            .and_then(Value::as_array_mut)
        else {
            continue;
        };
        for variable in environment {
            if variable.get("sensitive").and_then(Value::as_bool) != Some(true) {
                variable
                    .as_object_mut()
                    .map(|object| object.remove("valueRedacted"));
                continue;
            }
            let name = variable
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let value = variable
                .get("value")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if !value.is_empty() {
                let path = secret_path(root, instance_id, name);
                write_bytes_atomically(path, value.as_bytes())
                    .await
                    .map_err(|error| error.to_string())?;
            }
            let variable = variable
                .as_object_mut()
                .expect("environment variable object");
            variable.insert("value".into(), json!(""));
            variable.insert("valueRedacted".into(), json!(true));
        }
    }
    Ok(())
}

fn redact_sensitive_environment(settings: &mut Value) {
    let Some(instances) = settings
        .get_mut("providerInstances")
        .and_then(Value::as_object_mut)
    else {
        return;
    };
    for instance in instances.values_mut() {
        let Some(environment) = instance
            .get_mut("environment")
            .and_then(Value::as_array_mut)
        else {
            continue;
        };
        for variable in environment {
            if variable.get("sensitive").and_then(Value::as_bool) == Some(true) {
                let object = variable
                    .as_object_mut()
                    .expect("environment variable object");
                object.insert("value".into(), json!(""));
                object.insert("valueRedacted".into(), json!(true));
            } else if let Some(object) = variable.as_object_mut() {
                object.remove("valueRedacted");
            }
        }
    }
}

fn secret_path(root: &Path, instance_id: &str, name: &str) -> PathBuf {
    root.join("secrets").join(format!(
        "provider-env-{}-{}",
        URL_SAFE_NO_PAD.encode(instance_id),
        URL_SAFE_NO_PAD.encode(name),
    ))
}

fn observability_snapshot(state_directory: &Path) -> Value {
    json!({
        "logsDirectoryPath": state_directory.join("logs").to_string_lossy(),
        "localTracingEnabled": true,
        "otlpTracesEnabled": false,
        "otlpMetricsEnabled": false,
    })
}

fn settings_error(path: &Path, operation: &str, cause: &str) -> Value {
    json!({
        "_tag": "ServerSettingsError",
        "settingsPath": path.to_string_lossy(),
        "operation": operation,
        "cause": cause,
    })
}

fn keybindings_error(path: &Path, detail: &str) -> Value {
    json!({
        "_tag": "KeybindingsConfigParseError",
        "configPath": path.to_string_lossy(),
        "detail": detail,
    })
}

fn current_directory(config: &ServerConfig) -> String {
    std::env::current_dir()
        .unwrap_or_else(|_| config.base_dir.clone())
        .to_string_lossy()
        .into_owned()
}

fn environment_descriptor(
    config: &ServerConfig,
    activity_protocol_registered: bool,
    merge_into_git_supported: bool,
    storage_timeout_diagnostics_registered: bool,
) -> Value {
    // Built apart from the descriptor: one literal holding both exceeds `json!`'s recursion limit.
    let mut capabilities = json!({
        "repositoryIdentity": true,
        "worktreeCatalog": true,
        "worktreeCatalogRefreshReason": true,
        "vcsStatusSummary": true,
        "gitManagerReads": true,
        "gitManagerCommitOperations": true,
        "gitManagerBranchSyncOperations": true,
        "gitManagerStashMergeOperations": true,
        "gitManagerMergeIntoOperations": merge_into_git_supported,
        "gitManagerPartialStaging": true,
        "gitManagerRewriteOperations": true,
        "gitManagerTagOperations": true,
        "gitManagerLiveSignal": true,
        "gitManagerPullRequests": true,
        "gitPullRequestBranchSelection": true,
        "pullRequestsReads": true,
        "pullRequestsMutations": true,
        "activityProtocolVersion": activity_protocol_registered.then_some(2),
        "remoteUpdateControl": true,
        "remoteUpdateProgress": true,
        "terminalOrderedInput": true,
        "terminalSizeOwnership": true,
        "terminalImagePaste": true,
        "pullRequestCreateOptions": true,
        "vcsCloneReattach": true,
        "attachmentStaging": true,
        "profiler": true,
        "diagnosticLogs": true,
        "devicePreviews": true,
        "deviceCatalogRefresh": true,
        "cliSessionHistory": true,
        "previewTunnels": true,
        "reviewDiffTools": true,
        "webhookQuestionEvents": true,
        "webhookBearerToken": true,
        "webhookStatusKinds": true,
        "sideChats": true,
        "codeReviews": true,
        "hostMetrics": true,
        "conversationOnlyRewind": true,
        "threadDeleteOnlyIfUnused": true,
    });
    // Outside the literal above, which is at `json!`'s recursion limit.
    capabilities["gitManagerCommitSearch"] = json!(true);
    capabilities["gitManagerSetUpstream"] = json!(true);
    capabilities["gitManagerBranchCompare"] = json!(true);
    capabilities["gitManagerWorktreeLifecycle"] = json!(true);
    capabilities["gitManagerStashKeepIndex"] = json!(true);
    capabilities["gitManagerReflog"] = json!(true);
    capabilities["gitManagerRepoOverview"] = json!(true);
    capabilities["terminalUserInputClaim"] = json!(true);
    capabilities["terminalPasteAssembly"] = json!(true);
    capabilities["terminalBinaryInput"] = json!(true);
    capabilities["agentMessaging"] = json!(true);
    capabilities["sendRequests"] = json!(true);
    capabilities["readOnlyCodexReviews"] = json!(true);
    capabilities["terminalSizeHandOver"] = json!(true);
    capabilities["sessionRenewal"] = json!(true);
    capabilities["usageAccess"] = json!(true);
    capabilities["antigravityUsageAccess"] = json!(true);
    // A flag is advertised only when every method it promises is registered.
    capabilities["pipelinesReads"] =
        json!(crate::production::pipelines_rpc::pipelines_reads_registered());
    capabilities["pipelinesMutations"] =
        json!(crate::production::pipelines_rpc::pipelines_mutations_registered());
    capabilities["storageTimeoutDiagnostics"] = json!(storage_timeout_diagnostics_registered);
    json!({
        "environmentId": config.environment_id,
        "label": config.environment_label,
        "platform": { "os": platform_os(), "arch": platform_arch() },
        "serverVersion": config.server_version,
        "storageInstanceId": config
            .storage_instance_id
            .expect("a running server has a prepared persistent store")
            .to_string(),
        "bootId": config.boot_id.map(|id| id.to_string()),
        "remoteUpdateSupport": config.remote_update_support,
        "remoteProtocolVersion": crate::http::REMOTE_PROTOCOL_VERSION,
        "minCompatibleRemoteProtocol": crate::http::MIN_COMPATIBLE_REMOTE_PROTOCOL,
        "capabilities": capabilities,
    })
}

fn available_editors() -> Vec<&'static str> {
    crate::production::editor_launch::available_editor_ids(
        &crate::production::editor_launch::EditorProbeEnv::from_process(),
    )
}

const fn platform_os() -> &'static str {
    if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else {
        "unknown"
    }
}

const fn platform_arch() -> &'static str {
    if cfg!(target_arch = "x86_64") {
        "x64"
    } else if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        "other"
    }
}

pub(crate) fn now_iso() -> String {
    crate::persistence::now_timestamp()
}

#[cfg(test)]
mod tests {
    use std::{
        sync::{Mutex as StdMutex, atomic::AtomicUsize},
        time::Duration,
    };

    use axum::{Json, Router, extract::State, routing::get};
    use tokio::{net::TcpListener, sync::OnceCell};
    use url::Url;
    use uuid::Uuid;

    use crate::{
        activity::AgentActivityController,
        production::{
            agent_activity::{AgentActivitySettingsHandler, AgentActivityTransitionReport},
            server_terminal::ProductionServerControl,
        },
        test_support::hermetic_providers,
    };

    use super::*;

    const TEST_STORAGE_INSTANCE_ID: Uuid = Uuid::from_u128(0x00000000000040008000000000000004);

    fn running_test_config(path: &Path) -> ServerConfig {
        let mut config = ServerConfig::new(path);
        config.storage_instance_id = Some(crate::persistence::StorageInstanceId::from_uuid(
            TEST_STORAGE_INSTANCE_ID,
        ));
        config
    }

    #[test]
    fn post_update_verification_distinguishes_success_and_unchanged() {
        let codex = |status: &str, version: &str| {
            json!({
                "instanceId": "codex",
                "driver": "codex",
                "version": version,
                "versionAdvisory": { "status": status }
            })
        };
        let cursor = |status: &str, version: &str| {
            json!({
                "instanceId": "cursor",
                "driver": "cursor",
                "version": version,
                "versionAdvisory": { "status": status }
            })
        };

        assert_eq!(
            post_update_status(&[codex("current", "0.147.0")], "codex", Some("0.146.0")),
            "succeeded"
        );
        assert_eq!(
            post_update_status(
                &[codex("behind_latest", "0.147.0")],
                "codex",
                Some("0.146.0")
            ),
            "unchanged"
        );
        assert_eq!(
            post_update_status(&[], "codex", Some("0.146.0")),
            "unchanged"
        );
        assert_eq!(
            post_update_status(&[codex("unknown", "0.147.0")], "codex", Some("0.147.0")),
            "unchanged"
        );
        assert_eq!(
            post_update_status(
                &[cursor("unknown", "2026.08.04-aaa8809")],
                "cursor",
                Some("2026.06.19-653a7fb")
            ),
            "succeeded"
        );
        assert_eq!(
            post_update_status(
                &[cursor("unknown", "2026.08.04-bbbb")],
                "cursor",
                Some("2026.08.04-aaaa")
            ),
            "unchanged"
        );
        assert_eq!(
            post_update_status(&[codex("unknown", "0.146.0")], "codex", Some("0.147.0")),
            "unchanged"
        );
        assert_eq!(
            post_update_status(&[codex("current", "0.147.0")], "codex", Some("0.147.0")),
            "succeeded"
        );
        assert_eq!(
            post_update_status(&[codex("current", "0.147.0")], "codex", None),
            "succeeded"
        );
        assert_eq!(
            post_update_status(
                &[cursor("current", "2026.08.04-bbbb")],
                "cursor",
                Some("2026.08.04-aaaa")
            ),
            "succeeded"
        );
    }

    #[test]
    fn post_update_verification_rejects_semver_downgrades_despite_current_advisory() {
        let downgraded = json!({
            "instanceId": "codex",
            "driver": "codex",
            "version": "0.146.0",
            "versionAdvisory": { "status": "current" }
        });

        assert_eq!(
            post_update_status(&[downgraded], "codex", Some("0.147.0")),
            "unchanged"
        );
    }

    #[test]
    fn post_update_verification_rejects_cursor_downgrades_despite_current_advisory() {
        let downgraded = json!({
            "instanceId": "cursor",
            "driver": "cursor",
            "version": "2026.06.19-653a7fb",
            "versionAdvisory": { "status": "current" }
        });

        assert_eq!(
            post_update_status(&[downgraded], "cursor", Some("2026.08.04-aaa8809")),
            "unchanged"
        );
    }

    #[test]
    fn cursor_update_fixture_uses_official_binary_names() {
        assert_eq!(cursor_update_fixture_executable_name(false), "cursor-agent");
        assert_eq!(
            cursor_update_fixture_executable_name(true),
            "cursor-agent.exe"
        );
    }

    fn cursor_update_fixture_executable_name(windows: bool) -> &'static str {
        if windows {
            "cursor-agent.exe"
        } else {
            "cursor-agent"
        }
    }

    struct CompiledCursorUpdateFixture {
        _root: tempfile::TempDir,
        executable: PathBuf,
    }

    async fn compile_cursor_update_fixture(directory: &Path, version: &str) -> PathBuf {
        let release_directory =
            directory.join(".local/share/cursor-agent/versions/2026.06.19-653a7fb");
        tokio::fs::create_dir_all(&release_directory)
            .await
            .expect("create Cursor release directory");
        tokio::fs::write(release_directory.join("version-state"), version)
            .await
            .expect("write Cursor version state");
        let executable =
            release_directory.join(cursor_update_fixture_executable_name(cfg!(windows)));
        let fixture = compiled_cursor_update_fixture().await;
        // On macOS the first exec of a new file waits for a system check, which a loaded host
        // can hold back past a probe's 10 s timeout or for good (#335). A hard link is the
        // compiled file, which has run once already. Nothing writes to it: on macOS, an exec
        // of a file another process holds open for writing is killed.
        #[cfg(target_os = "macos")]
        std::fs::hard_link(&fixture.executable, &executable).expect("link Cursor fixture");
        #[cfg(not(target_os = "macos"))]
        crate::test_support::executable_fixture::copy_executable(&fixture.executable, &executable);
        executable
    }

    async fn write_cursor_update_fixture(directory: &Path) -> PathBuf {
        compile_cursor_update_fixture(directory, "9.8.7").await
    }

    static COMPILED_CURSOR_UPDATE_FIXTURE: OnceCell<CompiledCursorUpdateFixture> =
        OnceCell::const_new();

    /// Runs a test fixture, relaunching a run that has not finished in 10 s. Under load, macOS
    /// can leave the first exec of a new file launched-suspended for good: the process never
    /// runs its first instruction (`vmmap` reports it launched-suspended), and only a new launch
    /// gets past it (#329). Every fixture command run here is idempotent, so a relaunch is safe.
    async fn run_fixture(
        executable: &Path,
        argument: &str,
    ) -> std::io::Result<std::process::Output> {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
        loop {
            let child = tokio::time::timeout_at(deadline, async {
                loop {
                    match tokio::process::Command::new(executable)
                        .arg(argument)
                        .stdin(std::process::Stdio::null())
                        .stdout(std::process::Stdio::piped())
                        .stderr(std::process::Stdio::piped())
                        .kill_on_drop(true)
                        .spawn()
                    {
                        Err(error) if error.kind() == std::io::ErrorKind::ExecutableFileBusy => {
                            tokio::time::sleep(Duration::from_millis(25)).await;
                        }
                        result => return result,
                    }
                }
            })
            .await
            .map_err(|_| {
                std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "fixture did not become executable",
                )
            })??;
            let attempt = tokio::time::Instant::now() + Duration::from_secs(10);
            match tokio::time::timeout_at(attempt.min(deadline), child.wait_with_output()).await {
                Ok(output) => return output,
                // Dropping the unfinished wait kills the child.
                Err(_) if tokio::time::Instant::now() < deadline => {}
                Err(_) => {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::TimedOut,
                        "fixture did not finish",
                    ));
                }
            }
        }
    }

    async fn compiled_cursor_update_fixture() -> &'static CompiledCursorUpdateFixture {
        COMPILED_CURSOR_UPDATE_FIXTURE
            .get_or_init(|| async {
                let root = tempfile::tempdir().expect("compiled Cursor fixture directory");
                let executable = root
                    .path()
                    .join(cursor_update_fixture_executable_name(cfg!(windows)));
                let source = Path::new(env!("CARGO_MANIFEST_DIR"))
                    .join("tests/fixtures/cursor_update_fixture.rs");
                let output = tokio::process::Command::new(
                    std::env::var_os("RUSTC").unwrap_or_else(|| "rustc".into()),
                )
                .arg("--edition=2024")
                .arg(source)
                .arg("-o")
                .arg(&executable)
                .output()
                .await
                .expect("compile Cursor update fixture");
                assert!(
                    output.status.success(),
                    "compile Cursor update fixture: {}",
                    String::from_utf8_lossy(&output.stderr)
                );
                // The first exec of the new file is the slow one; take it here, with relaunch.
                run_fixture(&executable, "about")
                    .await
                    .expect("first run of the compiled Cursor fixture");
                CompiledCursorUpdateFixture {
                    _root: root,
                    executable,
                }
            })
            .await
    }

    #[tokio::test]
    async fn compiled_cursor_update_fixture_reports_and_advances_its_version() {
        let directory = tempfile::tempdir().expect("Cursor fixture directory");
        let executable =
            compile_cursor_update_fixture(directory.path(), "2026.06.19-653a7fb").await;
        let release_directory = executable.parent().expect("Cursor release directory");
        tokio::fs::write(release_directory.join("next-version"), "2026.08.04-aaa8809")
            .await
            .expect("write next Cursor version");

        let before = run_fixture(&executable, "about")
            .await
            .expect("run Cursor about before update");
        assert_eq!(
            String::from_utf8_lossy(&before.stdout).trim(),
            r#"{"cliVersion":"2026.06.19-653a7fb"}"#
        );
        let update = run_fixture(&executable, "update")
            .await
            .expect("run Cursor update");
        assert!(update.status.success());
        let after = run_fixture(&executable, "about")
            .await
            .expect("run Cursor about after update");
        assert_eq!(
            String::from_utf8_lossy(&after.stdout).trim(),
            r#"{"cliVersion":"2026.08.04-aaa8809"}"#
        );
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn cursor_update_fixtures_are_the_compiled_file_that_already_ran() {
        use std::os::unix::fs::MetadataExt;

        let directory = tempfile::tempdir().expect("Cursor fixture directory");
        let executable = write_cursor_update_fixture(directory.path()).await;
        let compiled = compiled_cursor_update_fixture().await;
        assert_eq!(
            std::fs::metadata(&executable).expect("fixture").ino(),
            std::fs::metadata(&compiled.executable)
                .expect("compiled fixture")
                .ino(),
            "a copy is a new file, whose first exec a loaded host can hold back for good"
        );
    }

    // Linux refuses the exec with ETXTBSY. macOS has no such error: it kills a process that
    // runs a file another holds open for writing, so there is nothing to retry (#335).
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn compiled_cursor_update_fixture_retries_a_busy_executable() {
        let directory = tempfile::tempdir().expect("Cursor fixture directory");
        let executable =
            compile_cursor_update_fixture(directory.path(), "2026.06.19-653a7fb").await;
        let writable = std::fs::OpenOptions::new()
            .write(true)
            .open(&executable)
            .expect("hold writable Cursor fixture");
        let release = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(25)).await;
            drop(writable);
        });

        let output = run_fixture(&executable, "about")
            .await
            .expect("busy Cursor fixture becomes executable");
        assert!(output.status.success());
        release.await.expect("writable fixture release");
    }

    async fn control_with_cursor_update_fixture(executable: PathBuf) -> NativeServerControl {
        control_with_cursor_update_fixture_environment(executable, json!([])).await
    }

    async fn control_with_cursor_update_fixture_environment(
        executable: PathBuf,
        environment: Value,
    ) -> NativeServerControl {
        let directory = executable.parent().expect("fixture directory");
        let state_dir = ServerConfig::new(directory).state_dir();
        hermetic_providers::write_hermetic_settings(
            &state_dir,
            json!({
                "providerInstances": {
                    "cursor-work": {
                        "driver": "cursor",
                        "enabled": true,
                        "config": { "binaryPath": executable },
                        "environment": environment
                    }
                }
            }),
        );
        NativeServerControl::new(ServerConfig::new(directory), json!({})).await
    }

    fn missing_provider_executable(temp: &tempfile::TempDir) -> String {
        temp.path()
            .join("missing-provider-executable")
            .to_string_lossy()
            .into_owned()
    }

    async fn scheduler_control(temp: &tempfile::TempDir) -> NativeServerControl {
        let (_, git) = crate::git::manager::merge::tests::version_runner("git version 2.38.0\n");
        scheduler_control_with_git(temp, git).await
    }

    /// `scheduler_control` with the Git the startup version probe reads.
    async fn scheduler_control_with_git(
        temp: &tempfile::TempDir,
        git: crate::git::GitRepository,
    ) -> NativeServerControl {
        let config = running_test_config(temp.path());
        let settings_path = config.state_dir().join("settings.json");
        let missing_binary = missing_provider_executable(temp);
        let missing_provider = json!({ "binaryPath": missing_binary });
        tokio::fs::create_dir_all(config.state_dir())
            .await
            .expect("state directory exists");
        tokio::fs::write(
            settings_path,
            serde_json::to_vec(&json!({
                "enableProviderUpdateChecks": false,
                // A settings patch replaces `providerInstances` wholesale, and the
                // inventory then falls back to these legacy entries for every
                // built-in driver left without an instance. Pinning them keeps any
                // patched full probe from launching the host's real provider CLIs,
                // whose load-dependent startup can outlast `PROBE_WAIT_GUARD`.
                "providers": {
                    "codex": missing_provider,
                    "claudeAgent": missing_provider,
                    "cursor": missing_provider,
                    "grok": missing_provider,
                    "opencode": missing_provider,
                    "antigravity": missing_provider
                },
                "providerInstances": {
                    "codex": { "driver": "codex", "enabled": true, "config": { "binaryPath": missing_binary } },
                    "claude": { "driver": "claudeAgent", "enabled": true, "config": { "binaryPath": missing_binary } },
                    "cursor": { "driver": "cursor", "enabled": true, "config": { "binaryPath": missing_binary } },
                    "grok": { "driver": "grok", "enabled": true, "config": { "binaryPath": missing_binary } },
                    "opencode": { "driver": "opencode", "enabled": true, "config": { "binaryPath": missing_binary } }
                }
            }))
            .expect("settings JSON"),
        )
        .await
        .expect("write settings");
        let trace_diagnostics =
            TraceDiagnosticsStore::new(config.state_dir().join("logs/server.trace.ndjson"));
        NativeServerControl::with_merge_into_git_probe(
            config,
            json!({"policy":"test"}),
            trace_diagnostics,
            git,
        )
        .await
    }

    async fn control_with_stub_tool(
        temp: &tempfile::TempDir,
        sandbox: &crate::test_support::TestSandbox,
    ) -> (NativeServerControl, PathBuf) {
        let mut control = scheduler_control(temp).await;
        let (setup, _stub, stub_state) =
            crate::production::tool_maintenance::tests::stub_setup(sandbox, Duration::from_secs(5))
                .await;
        control.tools = control.tools_with(setup);
        control.tools.refresh(true, sandbox.root()).await;
        (control, stub_state)
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn startup_runs_the_provider_and_tool_version_probes_concurrently() {
        let temp = tempfile::tempdir().expect("state directory");
        let sandbox = crate::test_support::TestSandbox::new("startup-probes");
        let control = scheduler_control(&temp).await;
        let (setup, stub, stub_state) = crate::production::tool_maintenance::tests::stub_setup(
            &sandbox,
            Duration::from_secs(5),
        )
        .await;
        let log = stub_state.join("probe-log");
        // Each probe logs its start, then waits for the other's before it logs its end. Probes
        // that overlap end as soon as both have started, however late a loaded host starts the
        // second (#329); serial probes give up after about 5 s, inside the 10 s probe timeout,
        // and log start, end, start, end.
        let rendezvous = format!(
            "echo start >> '{log}'\n\
             n=0\n\
             while [ $n -lt 50 ]; do\n\
             c=0; while read -r line; do [ \"$line\" = start ] && c=$((c + 1)); done < '{log}'\n\
             [ $c -ge 2 ] && break\n\
             sleep 0.1; n=$((n + 1))\n\
             done\n\
             echo end >> '{log}'\n",
            log = log.display()
        );
        std::fs::write(stub_state.join("probe-hook"), &rendezvous).expect("probe hook");
        let provider = sandbox.executable_script(
            "overlapping-opencode",
            &format!("case \"$1\" in --version) {rendezvous}echo 1.0.0;; esac"),
            "",
        );
        let mut settings = control.settings.read().await.clone();
        settings["providerInstances"]["opencode"]["config"]["binaryPath"] =
            json!(provider.to_string_lossy());
        let tools = control.tools_with(setup);
        // The first exec of a new script waits for a system check that a loaded macOS host can
        // hold back past the 10 s probe timeout (#335). Take it here, where a run relaunches; an
        // argument that neither fixture knows makes each exit at once without logging.
        for fixture in [&provider, &stub] {
            run_fixture(fixture, "warm-up")
                .await
                .expect("first run of a probe fixture");
        }

        // A starved host can keep a probe's child from starting before the 10 s probe timeout
        // ends it. A run in which either never started says nothing about overlap, so it is
        // retried; serial probes still log a start, an end and a second start every time.
        let mut events = Vec::new();
        for _ in 0..3 {
            std::fs::write(&log, "").expect("probe log");
            probe_startup_inventory(
                &settings,
                sandbox.root(),
                &control.provider_maintenance,
                &tools,
            )
            .await;
            events = std::fs::read_to_string(&log)
                .expect("read probe log")
                .lines()
                .map(str::to_owned)
                .collect::<Vec<_>>();
            if events.iter().filter(|event| *event == "start").count() == 2 {
                break;
            }
        }
        assert_eq!(events.len(), 4, "both probes ran: {events:?}");
        assert_eq!(
            events[..2],
            ["start", "start"],
            "both started before either ended"
        );
    }

    async fn until_exists(path: &Path) {
        for _ in 0..600 {
            if path.exists() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("timed out waiting for {}", path.display());
    }

    #[tokio::test]
    async fn config_snapshots_always_carry_the_tools_key_and_refuse_an_unknown_tool() {
        let temp = tempfile::tempdir().expect("state directory");
        let control = scheduler_control(&temp).await;
        assert_eq!(control.config_snapshot().await["tools"], json!([]));
        let error = control
            .call(
                "server.updateTool",
                json!({ "toolId": "nope" }),
                CancellationToken::new(),
            )
            .await
            .expect_err("unknown tool");
        assert_eq!(error["_tag"], "ServerToolUpdateError");
        assert_eq!(error["toolId"], "nope");
    }

    #[tokio::test]
    async fn a_running_tool_update_survives_a_settings_save_and_a_provider_refresh() {
        let temp = tempfile::tempdir().expect("state directory");
        let sandbox = crate::test_support::TestSandbox::new("control-tool-survives");
        let (control, stub_state) = control_with_stub_tool(&temp, &sandbox).await;
        let mut events = control.config_events.subscribe();
        assert_eq!(
            control.config_snapshot().await["tools"][0]["versionAdvisory"]["status"],
            "behind_latest"
        );
        std::fs::write(stub_state.join("hold"), "x").expect("hold the updater");
        let update = {
            let control = control.clone();
            tokio::spawn(async move {
                control
                    .call(
                        "server.updateTool",
                        json!({ "toolId": "codegraph" }),
                        CancellationToken::new(),
                    )
                    .await
            })
        };
        until_exists(&stub_state.join("started")).await;

        // A change to a provider instance revalidates provider update lifecycles.
        control
            .call(
                "server.updateSettings",
                json!({ "patch": { "providers": { "codex": { "enabled": false } } } }),
                CancellationToken::new(),
            )
            .await
            .expect("settings saved");
        // A full refresh prunes provider update states.
        control
            .call(
                "server.refreshProviders",
                json!({}),
                CancellationToken::new(),
            )
            .await
            .expect("providers refreshed");
        // And a provider update for another driver goes through the same locks.
        let _ = control
            .call(
                "server.updateProvider",
                json!({ "provider": "codex" }),
                CancellationToken::new(),
            )
            .await;

        let during = control.config_snapshot().await;
        assert_eq!(during["tools"][0]["updateState"]["status"], "running");
        std::fs::write(stub_state.join("release"), "x").expect("release the updater");
        let result = update.await.expect("join").expect("tool update");
        assert_eq!(result["tools"][0]["updateState"]["status"], "succeeded");
        assert_eq!(result["tools"][0]["versionAdvisory"]["status"], "current");
        let mut saw_tools_event = false;
        while let Ok(event) = events.try_recv() {
            saw_tools_event |= event["type"] == "providerStatuses"
                && event["payload"]["tools"][0]["updateState"]["status"] == "succeeded";
        }
        assert!(
            saw_tools_event,
            "the final state reaches config subscribers"
        );
    }

    #[test]
    fn capability_cache_skips_partial_catalogs_and_stays_bounded() {
        let key = |index: usize| ("claude".to_owned(), format!("/w/{index}"));
        let mut cache = CapabilityCache::default();
        cache.store(key(0), 1, json!({"skills":[],"issues":["Retry to load"]}));
        assert!(
            cache.cached(&key(0), 1).is_none(),
            "a partial catalog is rediscovered"
        );
        for index in 0..=CAPABILITY_CACHE_ENTRIES {
            cache.store(key(index), 1, json!({"skills":[],"issues":[]}));
        }
        assert_eq!(cache.entries.len(), CAPABILITY_CACHE_ENTRIES);
        assert!(cache.cached(&key(CAPABILITY_CACHE_ENTRIES), 1).is_some());
        assert!(
            cache.cached(&key(0), 2).is_none(),
            "another generation never answers"
        );
    }

    #[tokio::test]
    async fn capability_rpc_answers_from_cache_and_refreshes_stale_entries() {
        let temp = tempfile::tempdir().unwrap();
        let control = scheduler_control(&temp).await;
        let home = temp.path().join("home");
        let workspace = temp.path().join("workspace");
        let skill = |name: &str| workspace.join(".agents/skills").join(name);
        tokio::fs::create_dir_all(skill("first")).await.unwrap();
        tokio::fs::write(skill("first").join("SKILL.md"), "# Skill")
            .await
            .unwrap();
        tokio::fs::create_dir_all(&home).await.unwrap();
        let mut instances = control.settings.read().await["providerInstances"].clone();
        instances["cursor"]["environment"] = json!([
            {"name":"HOME","value":home},
            {"name":"USERPROFILE","value":home}
        ]);
        control
            .update_settings(json!({"patch":{"providerInstances":instances}}))
            .await
            .unwrap();
        wait_for_full_refresh_idle(&control).await;
        let payload = json!({"instanceId":"cursor","cwd":workspace});
        let names = |control: NativeServerControl| {
            let payload = payload.clone();
            async move {
                let result = control
                    .call(
                        "server.getProviderCapabilities",
                        payload,
                        CancellationToken::new(),
                    )
                    .await
                    .unwrap();
                result["skills"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|skill| skill["name"].as_str().unwrap().to_owned())
                    .collect::<Vec<_>>()
            }
        };
        assert_eq!(names(control.clone()).await, ["first"]);

        tokio::fs::create_dir_all(skill("second")).await.unwrap();
        tokio::fs::write(skill("second").join("SKILL.md"), "# Skill")
            .await
            .unwrap();
        // A fresh entry answers without discovering again.
        assert_eq!(names(control.clone()).await, ["first"]);

        // A stale entry still answers at once, and its refresh lands for the next call.
        for entry in control
            .capability_cache
            .lock()
            .unwrap()
            .entries
            .values_mut()
        {
            entry.stored_at = std::time::Instant::now()
                .checked_sub(CAPABILITY_CACHE_FRESH * 2)
                .unwrap();
        }
        assert_eq!(names(control.clone()).await, ["first"]);
        tokio::time::timeout(Duration::from_secs(10), async {
            while !control
                .capability_cache
                .lock()
                .unwrap()
                .refreshing
                .is_empty()
            {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the background refresh finishes");
        assert_eq!(names(control.clone()).await, ["first", "second"]);

        // Changed provider settings never answer from the previous catalog.
        tokio::fs::remove_dir_all(skill("second")).await.unwrap();
        instances["cursor"]["environment"][0]["value"] = json!(home.join("."));
        control
            .update_settings(json!({"patch":{"providerInstances":instances}}))
            .await
            .unwrap();
        wait_for_full_refresh_idle(&control).await;
        assert_eq!(names(control.clone()).await, ["first"]);
    }

    #[tokio::test]
    async fn capability_rpc_keeps_user_skills_and_isolates_workspaces() {
        let temp = tempfile::tempdir().unwrap();
        let control = scheduler_control(&temp).await;
        let home = temp.path().join("home");
        let first = temp.path().join("first");
        let second = temp.path().join("second");
        for (root, name) in [
            (&home, "personal"),
            (&first, "first-repo"),
            (&second, "second-repo"),
        ] {
            let directory = root.join(".agents/skills").join(name);
            tokio::fs::create_dir_all(&directory).await.unwrap();
            tokio::fs::write(directory.join("SKILL.md"), "# Skill")
                .await
                .unwrap();
        }
        let mut instances = control.settings.read().await["providerInstances"].clone();
        instances["cursor"]["environment"] = json!([
            {"name":"HOME","value":home,"sensitive":true},
            {"name":"USERPROFILE","value":home}
        ]);
        instances["disabled"] = json!({"driver":"cursor","enabled":false,"config":{}});
        control
            .update_settings(json!({"patch":{"providerInstances":instances}}))
            .await
            .unwrap();
        wait_for_full_refresh_idle(&control).await;
        let before = control.providers.read().await.clone();
        for (cwd, expected) in [(&first, "first-repo"), (&second, "second-repo")] {
            let result = control
                .call(
                    "server.getProviderCapabilities",
                    json!({"instanceId":"cursor","cwd":cwd}),
                    CancellationToken::new(),
                )
                .await
                .unwrap();
            let names = result["skills"]
                .as_array()
                .unwrap()
                .iter()
                .map(|skill| skill["name"].as_str().unwrap())
                .collect::<Vec<_>>();
            assert_eq!(names, [expected, "personal"]);
            assert_eq!(result["issues"], json!([]));
        }
        assert_eq!(
            *control.providers.read().await,
            before,
            "scoped reads cannot publish global inventory"
        );
        for payload in [
            json!({"instanceId":"cursor","cwd":"relative"}),
            json!({"instanceId":"cursor","cwd":temp.path().join("missing")}),
            json!({"instanceId":"unknown","cwd":first}),
            json!({"instanceId":"disabled","cwd":first}),
            json!({"instanceId":"grok","cwd":first}),
        ] {
            let error = control
                .call(
                    "server.getProviderCapabilities",
                    payload,
                    CancellationToken::new(),
                )
                .await
                .unwrap_err();
            assert_eq!(error["_tag"], "ServerProviderCapabilitiesError");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn capability_shutdown_reaps_abandoned_requests_and_closes_admission() {
        let temp = tempfile::tempdir().unwrap();
        let control = scheduler_control(&temp).await;
        let sandbox = crate::test_support::TestSandbox::new("capability-shutdown");
        let pid_file = sandbox.path("pid");
        let binary = sandbox.executable_script(
            "slow-provider",
            "printf '%s' \"$$\" > \"$BIBCODE_TEST_PID\"\nexec sleep 60",
            "",
        );
        let mut settings = control.settings.read().await.clone();
        settings["providerInstances"]["codex"]["config"]["binaryPath"] = json!(binary);
        settings["providerInstances"]["codex"]["environment"] = json!([
            {"name":"HOME","value":sandbox.root()},
            {"name":"BIBCODE_TEST_PID","value":pid_file}
        ]);
        tokio::fs::write(
            &control.settings_path,
            serde_json::to_vec(&settings).unwrap(),
        )
        .await
        .unwrap();
        let payload = json!({"instanceId":"codex","cwd":sandbox.root()});
        // A starved host can keep the discovery child from starting until discovery's own 10 s
        // probe timeout ends the request (#329). Such a request was never abandoned with a live
        // child, so it is reissued; the 60 s bound is a hang guard, not a timing assertion.
        let mut attempts = 0;
        let (request, pid) = loop {
            attempts += 1;
            let _ = tokio::fs::remove_file(&pid_file).await;
            let request = tokio::spawn(control.call(
                "server.getProviderCapabilities",
                payload.clone(),
                CancellationToken::new(),
            ));
            let pid: Option<libc::pid_t> = tokio::time::timeout(Duration::from_secs(60), async {
                loop {
                    if let Ok(raw) = tokio::fs::read_to_string(&pid_file).await
                        && let Ok(pid) = raw.parse()
                    {
                        break Some(pid);
                    }
                    if request.is_finished() {
                        break None;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("discovery child started");
            match pid {
                Some(pid) if !request.is_finished() => break (request, pid),
                _ => assert!(
                    attempts < 3,
                    "no discovery child ran while its request was open"
                ),
            }
        };
        request.abort();
        assert!(request.await.unwrap_err().is_cancelled());
        tokio::time::timeout(
            Duration::from_secs(5),
            control.shutdown_capability_discovery(),
        )
        .await
        .expect("shutdown drains discovery cleanup");
        // SAFETY: signal 0 only checks liveness of the fixture PID.
        assert_eq!(
            unsafe { libc::kill(pid, 0) },
            -1,
            "discovery child was not reaped"
        );
        assert_eq!(
            std::io::Error::last_os_error().raw_os_error(),
            Some(libc::ESRCH)
        );
        let error = control
            .call(
                "server.getProviderCapabilities",
                payload,
                CancellationToken::new(),
            )
            .await
            .unwrap_err();
        assert_eq!(error["_tag"], "ServerProviderCapabilitiesError");
        assert!(error["reason"].as_str().unwrap().contains("shutting down"));
    }

    /// In a process of its own, so no sibling test can turn a callsite off for this capture.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_failed_background_capability_refresh_keeps_catalog_content_out_of_the_log() {
        let Some(child) = crate::test_support::in_own_process(
            "production::control::tests::a_failed_background_capability_refresh_keeps_catalog_content_out_of_the_log",
        ) else {
            return;
        };
        #[derive(Clone, Default)]
        struct Captured(Arc<std::sync::Mutex<Vec<u8>>>);
        impl std::io::Write for Captured {
            fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
                self.0.lock().unwrap().extend_from_slice(bytes);
                Ok(bytes.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        const SENTINEL: &str = "sentinel-skill-name";
        let log = Captured::default();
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
        let temp = tempfile::tempdir().unwrap();
        let control = scheduler_control(&temp).await;
        let sandbox = crate::test_support::TestSandbox::new("capability-refresh-log");
        let binary = sandbox.executable_script(
            "codex",
            &format!(
                r#"
while IFS= read -r request; do
  id=$(printf '%s' "$request" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$request" in
    *'"method":"initialized"'*) ;;
    *'"method":"skills/list"'*) printf '{{"id":%s,"error":{{"code":-32000,"message":"cannot load {SENTINEL}"}}}}\n' "$id" ;;
    *) printf '{{"id":%s,"result":{{}}}}\n' "$id" ;;
  esac
done
"#
            ),
            "",
        );
        let mut settings = control.settings.read().await.clone();
        settings["providerInstances"]["codex"]["config"]["binaryPath"] = json!(binary);
        settings["providerInstances"]["codex"]["environment"] =
            json!([{"name":"HOME","value":sandbox.root()}]);
        tokio::fs::write(
            &control.settings_path,
            serde_json::to_vec(&settings).unwrap(),
        )
        .await
        .unwrap();
        let payload = json!({"instanceId":"codex","cwd":sandbox.root()});
        let key = CapabilityCache::key(&payload).unwrap();
        // A stale cached catalog answers at once and starts the refresh that fails.
        control.capability_cache.lock().unwrap().store(
            key,
            control.settings_generation.load(Ordering::Acquire),
            json!({"slashCommands":[],"skills":[],"agents":[],"issues":[]}),
        );
        for entry in control
            .capability_cache
            .lock()
            .unwrap()
            .entries
            .values_mut()
        {
            entry.stored_at = std::time::Instant::now()
                .checked_sub(CAPABILITY_CACHE_FRESH * 2)
                .unwrap();
        }
        control
            .call(
                "server.getProviderCapabilities",
                payload,
                CancellationToken::new(),
            )
            .await
            .expect("the cached catalog answers");
        let text = || String::from_utf8(log.0.lock().unwrap().clone()).unwrap();
        tokio::time::timeout(Duration::from_secs(20), async {
            while !text().contains("background provider capability refresh failed") {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("the refresh failure was logged:\n{}", text()));
        control.shutdown_capability_discovery().await;
        assert!(
            !text().contains(SENTINEL),
            "catalog content reached the log:\n{}",
            text()
        );
        child.complete();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn antigravity_capabilities_rpc_refuses_missing_secret_cold_and_on_warmed_cache_and_evicts()
     {
        const SECRET_VALUE: &str = "fixture-secret-antigravity-rpc";
        let temp = tempfile::tempdir().expect("state directory");
        let sandbox = crate::test_support::TestSandbox::new("antigravity-capabilities-rpc");
        let control = scheduler_control(&temp).await;
        let home = sandbox.path("home");
        std::fs::create_dir_all(&home).expect("create home");
        let ws1 = sandbox.path("ws1");
        let ws2 = sandbox.path("ws2");
        let skill_dir = ws1.join(".agents/skills/review-branch");
        std::fs::create_dir_all(&skill_dir).expect("create skill dir");
        std::fs::write(
            skill_dir.join("SKILL.md"),
            "---\nname: review-branch\ndescription: Review branch\n---\n",
        )
        .expect("write SKILL.md");
        std::fs::create_dir_all(&ws2).expect("create ws2");

        let requests = sandbox.path("antigravity-cap-rpc.requests");
        let init_update = serde_json::json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "session-1",
                "update": {
                    "sessionUpdate": "available_commands_update",
                    "availableCommands": [
                        { "name": "review-branch", "description": "ACP review skill" },
                        { "name": "plan", "description": "Plan mode", "input": { "hint": "goal" } }
                    ]
                }
            }
        });
        let binary_cap = sandbox.executable_script(
            "antigravity-cli-cap-rpc-commands",
            &format!(
                r#"case "$1" in
  --version) printf '%s\n' '1.5.13'; exit 0 ;;
esac
while IFS= read -r request; do
  printf '%s\n' "$request" >> '{requests}'
  id=$(printf '%s' "$request" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$request" in
    *'"method":"initialize"'*) printf '{{"jsonrpc":"2.0","id":%s,{init}}}\n' "$id" ;;
    *'"method":"session/new"'*)
      printf '%s\n' '{update}'
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"sessionId":"session-1"}}}}\n' "$id"
      ;;
    *'"method":"session/close"'*) printf '{{"jsonrpc":"2.0","id":%s,"result":{{}}}}\n' "$id" ;;
  esac
done"#,
                requests = requests.display(),
                init = provider_inventory::tests::antigravity_initialize(1, "1.5.13", true),
                update = init_update,
            ),
            "",
        );

        control
            .update_settings(json!({
                "patch": {
                    "providerInstances": {
                        "antigravity": {
                            "driver": "antigravity",
                            "enabled": true,
                            "config": { "binaryPath": binary_cap },
                            "environment": [
                                { "name": "HOME", "value": home },
                                { "name": "USERPROFILE", "value": home },
                                { "name": "ANTIGRAVITY_API_KEY", "value": SECRET_VALUE, "sensitive": true }
                            ]
                        }
                    }
                }
            }))
            .await
            .expect("settings update succeeds");
        wait_for_full_refresh_idle(&control).await;

        let sessions_before = antigravity_sessions(&requests);
        let payload1 = json!({ "instanceId": "antigravity", "cwd": ws1 });
        let warm = control
            .call(
                "server.getProviderCapabilities",
                payload1.clone(),
                CancellationToken::new(),
            )
            .await
            .expect("initial Antigravity capabilities succeed");
        assert_eq!(warm["issues"], json!([]), "warm issues: {warm}");
        assert!(
            warm["skills"]
                .as_array()
                .is_some_and(|skills| skills.iter().any(|s| s["name"] == "review-branch")),
            "expected review-branch skill: {warm}"
        );
        assert!(
            warm["slashCommands"]
                .as_array()
                .is_some_and(|cmds| cmds.iter().any(|c| c["name"] == "plan")),
            "expected plan slash command: {warm}"
        );
        assert!(!warm.to_string().contains(SECRET_VALUE));
        let sessions_after_warm = antigravity_sessions(&requests);
        assert_eq!(sessions_after_warm, sessions_before + 1);

        let key1 = CapabilityCache::key(&payload1).expect("cache key");
        assert!(
            control
                .capability_cache
                .lock()
                .unwrap()
                .entries
                .contains_key(&key1),
            "warmed capability entry should be cached"
        );

        // Remove the persisted secret without bumping settings_generation.
        std::fs::remove_file(secret_path(
            &control.state_directory,
            "antigravity",
            "ANTIGRAVITY_API_KEY",
        ))
        .expect("remove persisted secret");

        let warmed_err = control
            .call(
                "server.getProviderCapabilities",
                payload1,
                CancellationToken::new(),
            )
            .await
            .expect_err("warmed cache must refuse missing secret");
        assert_eq!(warmed_err["_tag"], "ServerProviderCapabilitiesError");
        assert!(
            !control
                .capability_cache
                .lock()
                .unwrap()
                .entries
                .contains_key(&key1),
            "warmed cache entry must be evicted when secret read fails"
        );
        assert_eq!(antigravity_sessions(&requests), sessions_after_warm);

        let cold_err = control
            .call(
                "server.getProviderCapabilities",
                json!({ "instanceId": "antigravity", "cwd": ws2 }),
                CancellationToken::new(),
            )
            .await
            .expect_err("cold cache must refuse missing secret");
        assert_eq!(cold_err["_tag"], "ServerProviderCapabilitiesError");
        assert_eq!(antigravity_sessions(&requests), sessions_after_warm);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn antigravity_capabilities_rpc_refuses_stale_cache_when_disabled_and_skips_incomplete_catalog()
     {
        let temp = tempfile::tempdir().expect("state directory");
        let sandbox = crate::test_support::TestSandbox::new("antigravity-capabilities-rpc-stale");
        let control = scheduler_control(&temp).await;
        let home = sandbox.path("home");
        std::fs::create_dir_all(&home).expect("create home");
        let ws = sandbox.path("ws");
        let skill_dir = ws.join(".agents/skills/review-branch");
        std::fs::create_dir_all(&skill_dir).expect("create skill dir");
        std::fs::write(
            skill_dir.join("SKILL.md"),
            "---\nname: review-branch\ndescription: Review\n---\n",
        )
        .expect("write SKILL.md");

        let update = serde_json::json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "session-1",
                "update": {
                    "sessionUpdate": "available_commands_update",
                    "availableCommands": [{ "name": "review-branch" }]
                }
            }
        });
        let ok_bin = sandbox.executable_script(
            "antigravity-cli-cap-ok",
            &format!(
                r#"case "$1" in
  --version) printf '%s\n' '1.5.13'; exit 0 ;;
esac
while IFS= read -r request; do
  id=$(printf '%s' "$request" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$request" in
    *'"method":"initialize"'*) printf '{{"jsonrpc":"2.0","id":%s,{init}}}\n' "$id" ;;
    *'"method":"session/new"'*)
      printf '%s\n' '{update}'
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"sessionId":"session-1"}}}}\n' "$id"
      ;;
    *'"method":"session/close"'*) printf '{{"jsonrpc":"2.0","id":%s,"result":{{}}}}\n' "$id" ;;
  esac
done"#,
                init = provider_inventory::tests::antigravity_initialize(1, "1.5.13", true),
                update = update,
            ),
            "",
        );
        let no_cmds_bin = sandbox.executable_script(
            "antigravity-cli-cap-no-cmds",
            &format!(
                r#"case "$1" in
  --version) printf '%s\n' '1.5.13'; exit 0 ;;
esac
while IFS= read -r request; do
  id=$(printf '%s' "$request" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$request" in
    *'"method":"initialize"'*) printf '{{"jsonrpc":"2.0","id":%s,{init}}}\n' "$id" ;;
    *'"method":"session/new"'*) printf '{{"jsonrpc":"2.0","id":%s,"result":{{"sessionId":"session-no-cmds"}}}}\n' "$id" ;;
    *'"method":"session/close"'*) printf '{{"jsonrpc":"2.0","id":%s,"result":{{}}}}\n' "$id" ;;
  esac
done"#,
                init = provider_inventory::tests::antigravity_initialize(1, "1.5.13", true),
            ),
            "",
        );

        control
            .update_settings(json!({
                "patch": {
                    "providerInstances": {
                        "antigravity": {
                            "driver": "antigravity",
                            "enabled": true,
                            "config": { "binaryPath": ok_bin },
                            "environment": [
                                { "name": "HOME", "value": home },
                                { "name": "USERPROFILE", "value": home }
                            ]
                        },
                        "antigravity_incomplete": {
                            "driver": "antigravity",
                            "enabled": true,
                            "config": { "binaryPath": no_cmds_bin },
                            "environment": [
                                { "name": "HOME", "value": home },
                                { "name": "USERPROFILE", "value": home }
                            ]
                        }
                    }
                }
            }))
            .await
            .expect("settings update succeeds");
        wait_for_full_refresh_idle(&control).await;

        let ok_payload = json!({ "instanceId": "antigravity", "cwd": ws });
        control
            .call(
                "server.getProviderCapabilities",
                ok_payload.clone(),
                CancellationToken::new(),
            )
            .await
            .expect("warm cache succeeds");
        let ok_key = CapabilityCache::key(&ok_payload).unwrap();
        assert!(
            control
                .capability_cache
                .lock()
                .unwrap()
                .entries
                .contains_key(&ok_key)
        );

        // Simulate concurrent persistence disabling Antigravity before generation increments.
        let mut raw_settings: Value = serde_json::from_slice(
            &tokio::fs::read(&control.settings_path)
                .await
                .expect("read settings.json"),
        )
        .expect("parse settings.json");
        raw_settings["providerInstances"]["antigravity"]["enabled"] = json!(false);
        tokio::fs::write(
            &control.settings_path,
            serde_json::to_vec(&raw_settings).unwrap(),
        )
        .await
        .expect("persist disabled antigravity");

        let disabled_err = control
            .call(
                "server.getProviderCapabilities",
                ok_payload,
                CancellationToken::new(),
            )
            .await
            .expect_err("disabled instance must not serve warmed cache");
        assert_eq!(disabled_err["_tag"], "ServerProviderCapabilitiesError");
        assert!(
            !control
                .capability_cache
                .lock()
                .unwrap()
                .entries
                .contains_key(&ok_key),
            "cache entry for disabled provider must be evicted"
        );

        // Incomplete catalog (session/new succeeds without available_commands_update) must emit
        // an issue and must not be cached.
        let incomplete_payload = json!({ "instanceId": "antigravity_incomplete", "cwd": ws });
        let incomplete = control
            .call(
                "server.getProviderCapabilities",
                incomplete_payload.clone(),
                CancellationToken::new(),
            )
            .await
            .expect("incomplete fallback returns local skills");
        assert!(
            !incomplete["issues"].as_array().unwrap().is_empty(),
            "missing command list must produce an issue: {incomplete}"
        );
        let incomplete_key = CapabilityCache::key(&incomplete_payload).unwrap();
        assert!(
            !control
                .capability_cache
                .lock()
                .unwrap()
                .entries
                .contains_key(&incomplete_key),
            "incomplete fallback must not be cached"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn antigravity_capabilities_rpc_evicts_warmed_cache_when_binary_or_workspace_disappears()
    {
        let temp = tempfile::tempdir().expect("state directory");
        let sandbox = crate::test_support::TestSandbox::new("antigravity-capabilities-rpc-evict");
        let control = scheduler_control(&temp).await;
        let home = sandbox.path("home");
        std::fs::create_dir_all(&home).expect("create home");
        let ws = sandbox.path("ws");
        let skill_dir = ws.join(".agents/skills/review-branch");
        std::fs::create_dir_all(&skill_dir).expect("create skill dir");
        std::fs::write(
            skill_dir.join("SKILL.md"),
            "---\nname: review-branch\ndescription: Review\n---\n",
        )
        .expect("write SKILL.md");

        let update = serde_json::json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "session-1",
                "update": {
                    "sessionUpdate": "available_commands_update",
                    "availableCommands": [{ "name": "review-branch" }]
                }
            }
        });
        let bin = sandbox.executable_script(
            "antigravity-cli-evict",
            &format!(
                r#"case "$1" in
  --version) printf '%s\n' '1.5.13'; exit 0 ;;
esac
while IFS= read -r request; do
  id=$(printf '%s' "$request" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$request" in
    *'"method":"initialize"'*) printf '{{"jsonrpc":"2.0","id":%s,{init}}}\n' "$id" ;;
    *'"method":"session/new"'*)
      printf '%s\n' '{update}'
      printf '{{"jsonrpc":"2.0","id":%s,"result":{{"sessionId":"session-1"}}}}\n' "$id"
      ;;
    *'"method":"session/close"'*) printf '{{"jsonrpc":"2.0","id":%s,"result":{{}}}}\n' "$id" ;;
  esac
done"#,
                init = provider_inventory::tests::antigravity_initialize(1, "1.5.13", true),
                update = update,
            ),
            "",
        );

        control
            .update_settings(json!({
                "patch": {
                    "providerInstances": {
                        "antigravity": {
                            "driver": "antigravity",
                            "enabled": true,
                            "config": { "binaryPath": bin },
                            "environment": [
                                { "name": "HOME", "value": home },
                                { "name": "USERPROFILE", "value": home }
                            ]
                        }
                    }
                }
            }))
            .await
            .expect("configure antigravity");

        let payload = json!({ "instanceId": "antigravity", "cwd": ws });
        let key = CapabilityCache::key(&payload).unwrap();
        let warm = control
            .call(
                "server.getProviderCapabilities",
                payload.clone(),
                CancellationToken::new(),
            )
            .await
            .expect("warm cache");
        assert!(warm["skills"].as_array().is_some_and(|s| !s.is_empty()));
        assert!(
            control
                .capability_cache
                .lock()
                .unwrap()
                .entries
                .contains_key(&key)
        );

        // 1. Removing the workspace directory invalidates and evicts the warmed entry.
        let ws_backup = sandbox.path("ws-backup");
        std::fs::rename(&ws, &ws_backup).expect("move workspace away");
        let missing_ws_err = control
            .call(
                "server.getProviderCapabilities",
                payload.clone(),
                CancellationToken::new(),
            )
            .await
            .expect_err("removed workspace must not serve warmed cache");
        assert_eq!(missing_ws_err["_tag"], "ServerProviderCapabilitiesError");
        assert!(
            !control
                .capability_cache
                .lock()
                .unwrap()
                .entries
                .contains_key(&key)
        );

        // Restore workspace, warm again, then remove the binary.
        std::fs::rename(&ws_backup, &ws).expect("restore workspace");
        control
            .call(
                "server.getProviderCapabilities",
                payload.clone(),
                CancellationToken::new(),
            )
            .await
            .expect("re-warm cache");
        assert!(
            control
                .capability_cache
                .lock()
                .unwrap()
                .entries
                .contains_key(&key)
        );

        std::fs::remove_file(&bin).expect("remove antigravity binary");
        let missing_bin_err = control
            .call(
                "server.getProviderCapabilities",
                payload,
                CancellationToken::new(),
            )
            .await
            .expect_err("removed binary must not serve warmed cache");
        assert_eq!(missing_bin_err["_tag"], "ServerProviderCapabilitiesError");
        assert!(
            !control
                .capability_cache
                .lock()
                .unwrap()
                .entries
                .contains_key(&key)
        );
    }

    async fn mutable_provider_registry(
        version: &str,
    ) -> (Url, Arc<tokio::sync::RwLock<String>>, Arc<AtomicUsize>) {
        let version = Arc::new(tokio::sync::RwLock::new(version.to_owned()));
        let requests = Arc::new(AtomicUsize::new(0));
        let state = (version.clone(), requests.clone());
        let app = Router::new()
            .route(
                "/opencode-ai/latest",
                get(
                    |State((version, requests)): State<(
                        Arc<tokio::sync::RwLock<String>>,
                        Arc<AtomicUsize>,
                    )>| async move {
                        requests.fetch_add(1, Ordering::SeqCst);
                        Json(json!({ "version": version.read().await.clone() }))
                    },
                ),
            )
            .with_state(state);
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("registry listener");
        let address = listener.local_addr().expect("registry address");
        tokio::spawn(async move { axum::serve(listener, app).await.expect("registry server") });
        (
            Url::parse(&format!("http://{address}/")).expect("registry URL"),
            version,
            requests,
        )
    }

    async fn cursor_installer_registry() -> (Url, Arc<AtomicUsize>) {
        let requests = Arc::new(AtomicUsize::new(0));
        let app = Router::new()
            .route(
                "/",
                get(|State(requests): State<Arc<AtomicUsize>>| async move {
                    requests.fetch_add(1, Ordering::SeqCst);
                    "DOWNLOAD_URL=\"https://downloads.cursor.com/lab/2026.08.04-aaa8809/${OS}/${ARCH}/agent-cli-package.tar.gz\"\nFINAL_DIR=\"$HOME/.local/share/cursor-agent/versions/2026.08.04-aaa8809\""
                }),
            )
            .with_state(requests.clone());
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("Cursor installer registry listener");
        let address = listener.local_addr().expect("Cursor installer address");
        tokio::spawn(async move { axum::serve(listener, app).await.expect("registry server") });
        (
            Url::parse(&format!("http://{address}/")).expect("Cursor installer URL"),
            requests,
        )
    }

    #[tokio::test]
    async fn provider_update_invalidates_latest_version_only_after_zero_exit() {
        let directory = tempfile::tempdir().expect("state directory");
        let executable =
            compile_cursor_update_fixture(directory.path(), "2026.06.19-653a7fb").await;
        let config = ServerConfig::new(directory.path());
        hermetic_providers::write_hermetic_settings(
            &config.state_dir(),
            json!({
                "enableProviderUpdateChecks": true,
                "providerInstances": {"cursor-work": {
                    "driver": "cursor", "enabled": true,
                    "config": {"binaryPath": executable}
                }}
            }),
        );
        let mut control = NativeServerControl::new(config, json!({})).await;
        let (installer_url, requests) = cursor_installer_registry().await;
        control.provider_maintenance =
            ProviderMaintenance::with_cursor_installer_url(installer_url);

        control
            .refresh_providers(&json!({ "instanceId": "cursor-work" }))
            .await;
        assert_eq!(requests.load(Ordering::SeqCst), 1);

        let release_directory = executable.parent().expect("Cursor release directory");
        tokio::fs::write(release_directory.join("update-exit-code"), "7")
            .await
            .expect("write failing update exit code");
        let failed = control
            .update_provider(
                &json!({ "provider": "cursor", "instanceId": "cursor-work" }),
                CancellationToken::new(),
            )
            .await
            .expect("non-zero update returns snapshots");
        let failed_provider = failed["providers"]
            .as_array()
            .expect("providers")
            .iter()
            .find(|provider| provider["instanceId"] == "cursor-work")
            .expect("failed Cursor provider");
        assert_eq!(failed_provider["updateState"]["status"], "failed");
        let (_, settings) = control.settings_snapshot().await;
        let cwd = std::env::current_dir().unwrap_or_else(|_| control.config.base_dir.clone());
        control
            .probe_full_provider_snapshots(
                &settings,
                Some("cursor-work"),
                &cwd,
                &Default::default(),
            )
            .await;
        assert_eq!(
            requests.load(Ordering::SeqCst),
            1,
            "non-zero exit must preserve the primed latest-version generation"
        );

        tokio::fs::write(release_directory.join("update-exit-code"), "0")
            .await
            .expect("write successful update exit code");
        let succeeded = control
            .update_provider(
                &json!({ "provider": "cursor", "instanceId": "cursor-work" }),
                CancellationToken::new(),
            )
            .await
            .expect("zero-exit update returns snapshots");
        let succeeded_provider = succeeded["providers"]
            .as_array()
            .expect("providers")
            .iter()
            .find(|provider| provider["instanceId"] == "cursor-work")
            .expect("successful Cursor provider");
        assert_eq!(succeeded_provider["updateState"]["status"], "unchanged");
        assert_eq!(
            succeeded_provider["updateState"]["message"],
            format!(
                "Update command completed, but {} still reports 2026.06.19-653a7fb; expected 2026.08.04-aaa8809.",
                executable.display()
            )
        );
        assert_eq!(
            control
                .provider_update_verifications
                .lock()
                .expect("provider update verification lock")
                .last(),
            Some(&ProviderUpdateVerification {
                provider: "cursor".to_owned(),
                instance_id: "cursor-work".to_owned(),
                before_version: "2026.06.19-653a7fb".to_owned(),
                after_version: "2026.06.19-653a7fb".to_owned(),
                expected_version: "2026.08.04-aaa8809".to_owned(),
                exit_code: 0,
                status: "unchanged".to_owned(),
            })
        );
        assert_eq!(
            requests.load(Ordering::SeqCst),
            2,
            "zero exit must invalidate before post-update verification"
        );
    }

    #[tokio::test]
    async fn unknown_advisory_does_not_treat_stale_published_version_as_update_progress() {
        let directory = tempfile::tempdir().expect("state directory");
        let executable =
            compile_cursor_update_fixture(directory.path(), "2026.08.04-aaa8809").await;
        let control = control_with_cursor_update_fixture(executable).await;

        control
            .refresh_providers(&json!({ "instanceId": "cursor-work" }))
            .await;
        let mut providers = control.providers.write().await;
        let cursor = providers
            .iter_mut()
            .find(|provider| provider["instanceId"] == "cursor-work")
            .expect("Cursor provider");
        cursor["version"] = json!("2026.06.19-653a7fb");
        drop(providers);

        let result = control
            .update_provider(
                &json!({ "provider": "cursor", "instanceId": "cursor-work" }),
                CancellationToken::new(),
            )
            .await
            .expect("no-op update returns snapshots");
        let cursor = result["providers"]
            .as_array()
            .expect("providers")
            .iter()
            .find(|provider| provider["instanceId"] == "cursor-work")
            .expect("updated Cursor provider");

        assert_eq!(cursor["versionAdvisory"]["status"], "unknown");
        assert_eq!(cursor["version"], "2026.08.04-aaa8809");
        assert_eq!(cursor["updateState"]["status"], "unchanged");
    }

    #[tokio::test]
    async fn failed_exact_target_probe_disables_unknown_advisory_advancement() {
        let directory = tempfile::tempdir().expect("state directory");
        let executable =
            compile_cursor_update_fixture(directory.path(), "2026.08.04-aaa8809").await;
        let control = control_with_cursor_update_fixture(executable.clone()).await;
        control
            .refresh_providers(&json!({ "instanceId": "cursor-work" }))
            .await;

        let release_directory = executable.parent().expect("Cursor release directory");
        tokio::fs::write(
            release_directory.join("failed-version-state"),
            "2026.06.19-653a7fb",
        )
        .await
        .expect("write failed probe version");
        tokio::fs::write(release_directory.join("version-exit-code"), "7")
            .await
            .expect("write version failure");
        tokio::fs::write(release_directory.join("about-exit-code"), "7")
            .await
            .expect("write about failure");
        let (_, settings) = control.settings_snapshot().await;
        let target =
            provider_inventory::maintenance_target(&settings, "cursor", Some("cursor-work"))
                .expect("Cursor maintenance target");
        let cwd = std::env::current_dir().unwrap_or_else(|_| control.config.base_dir.clone());
        let failed_probe =
            provider_inventory::probe_maintenance_target_version(&target, &cwd).await;

        let result = control
            .update_provider(
                &json!({ "provider": "cursor", "instanceId": "cursor-work" }),
                CancellationToken::new(),
            )
            .await
            .expect("no-op update returns snapshots");
        let cursor = result["providers"]
            .as_array()
            .expect("providers")
            .iter()
            .find(|provider| provider["instanceId"] == "cursor-work")
            .expect("updated Cursor provider");

        assert_eq!(cursor["versionAdvisory"]["status"], "unknown");
        assert_eq!(cursor["version"], "2026.08.04-aaa8809");
        assert_eq!(cursor["updateState"]["status"], "unchanged");
        assert_eq!(failed_probe, None);
    }

    #[tokio::test]
    async fn manual_provider_refresh_requires_a_new_registry_result() {
        let temp = tempfile::tempdir().expect("state directory");
        let mut control = scheduler_control(&temp).await;
        let (registry_url, registry_version, requests) = mutable_provider_registry("1.18.11").await;
        let maintenance = ProviderMaintenance::with_registry_base_url(registry_url);
        control.provider_maintenance = maintenance.clone();
        let npm_bin = temp.path().join(".npm-global/bin");
        std::fs::create_dir_all(&npm_bin).expect("global npm bin");
        let binary = npm_bin.join(if cfg!(windows) {
            "opencode.cmd"
        } else {
            "opencode"
        });
        std::fs::write(&binary, b"fixture").expect("global npm executable");
        let target = ProviderMaintenanceTarget {
            instance_id: "opencode".to_owned(),
            driver: "opencode".to_owned(),
            binary_path: binary.to_string_lossy().into_owned(),
            environment: Vec::new(),
        };
        let mut startup = json!({
            "instanceId": "opencode",
            "driver": "opencode",
            "enabled": true,
            "installed": true,
            "version": "1.18.11",
            "checkedAt": "2026-08-01T12:00:00Z"
        });
        maintenance
            .enrich_snapshot(&target, &mut startup, true)
            .await;
        *registry_version.write().await = "1.18.15".to_owned();

        control.refresh_providers(&json!({})).await;

        let mut after_manual_refresh = startup;
        after_manual_refresh["checkedAt"] = json!("2026-08-01T12:05:00Z");
        maintenance
            .enrich_snapshot(&target, &mut after_manual_refresh, true)
            .await;
        assert_eq!(
            after_manual_refresh["versionAdvisory"]["latestVersion"],
            "1.18.15"
        );
        assert_eq!(requests.load(Ordering::SeqCst), 2);
    }

    /// A hang guard, not a timing assertion: a loaded host can stretch one full
    /// provider probe well past a few seconds.
    const PROBE_WAIT_GUARD: Duration = Duration::from_secs(30);

    async fn wait_for_probe_after(control: &NativeServerControl, previous: u64) -> u64 {
        tokio::time::timeout(PROBE_WAIT_GUARD, async {
            loop {
                let current = control.next_provider_probe_sequence.load(Ordering::Acquire);
                if current > previous {
                    return current;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("provider check did not start")
    }

    async fn wait_for_full_refresh_idle(control: &NativeServerControl) {
        tokio::time::timeout(PROBE_WAIT_GUARD, async {
            loop {
                if !control
                    .full_provider_refresh_running
                    .load(Ordering::Acquire)
                {
                    return;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("provider check did not finish");
    }

    async fn wait_for_scheduler_request_after(control: &NativeServerControl, previous: u64) {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if control
                    .provider_update_refresh_attempts
                    .load(Ordering::Acquire)
                    > previous
                {
                    return;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("provider update check did not request a refresh");
    }

    #[tokio::test(start_paused = true)]
    async fn server_config_subscriptions_refresh_only_after_completion_ttl() {
        let temp = tempfile::tempdir().expect("state directory");
        let control = scheduler_control(&temp).await;
        let cancellation = CancellationToken::new();
        let first_probe = control.install_next_full_provider_probe_pause().await;
        let mut first = control.subscribe("subscribeServerConfig", cancellation.clone());
        assert_eq!(
            first
                .recv()
                .await
                .expect("config stream")
                .expect("snapshot")[0]["type"],
            "snapshot"
        );
        first_probe.wait_until_entered().await;
        assert_eq!(
            control.next_provider_probe_sequence.load(Ordering::Acquire),
            1
        );

        // Even a long-running initial refresh is shared by reconnecting clients.
        tokio::time::advance(Duration::from_secs(601)).await;
        let mut during_refresh = control.subscribe("subscribeServerConfig", cancellation.clone());
        during_refresh
            .recv()
            .await
            .expect("config stream")
            .expect("snapshot");
        tokio::task::yield_now().await;
        assert_eq!(
            control.next_provider_probe_sequence.load(Ordering::Acquire),
            1
        );
        first_probe.release();
        wait_for_full_refresh_idle(&control).await;

        let next_probe = control.install_next_full_provider_probe_pause().await;
        for elapsed in [Duration::from_secs(299), Duration::from_secs(1)] {
            tokio::time::advance(elapsed).await;
            let mut reconnect = control.subscribe("subscribeServerConfig", cancellation.clone());
            reconnect
                .recv()
                .await
                .expect("config stream")
                .expect("snapshot");
            tokio::task::yield_now().await;
            assert_eq!(
                control.next_provider_probe_sequence.load(Ordering::Acquire),
                1,
                "a subscription within five minutes of completion must reuse the inventory"
            );
        }

        tokio::time::advance(Duration::from_nanos(1)).await;
        let mut expired = control.subscribe("subscribeServerConfig", cancellation.clone());
        expired
            .recv()
            .await
            .expect("config stream")
            .expect("snapshot");
        next_probe.wait_until_entered().await;
        assert_eq!(
            control.next_provider_probe_sequence.load(Ordering::Acquire),
            2
        );
        next_probe.release();
        wait_for_full_refresh_idle(&control).await;
        cancellation.cancel();
    }

    #[tokio::test(start_paused = true)]
    async fn server_config_subscriptions_receive_manual_refresh_after_rpc_disconnect() {
        let temp = tempfile::tempdir().expect("state directory");
        let control = scheduler_control(&temp).await;
        let manual_probe = control.install_next_full_provider_probe_pause().await;
        let manual_control = control.clone();
        let manual = tokio::spawn(async move {
            manual_control
                .call(
                    "server.refreshProviders",
                    json!({}),
                    CancellationToken::new(),
                )
                .await
        });
        manual_probe.wait_until_entered().await;

        let cancellation = CancellationToken::new();
        let mut stream = control.subscribe("subscribeServerConfig", cancellation.clone());
        stream
            .recv()
            .await
            .expect("config stream")
            .expect("snapshot");
        tokio::task::yield_now().await;
        assert_eq!(
            control.next_provider_probe_sequence.load(Ordering::Acquire),
            1,
            "a subscription must not duplicate an in-flight manual full refresh"
        );

        manual.abort();
        assert!(
            manual
                .await
                .expect_err("manual refresh cancelled")
                .is_cancelled()
        );
        manual_probe.release();
        let event = tokio::time::timeout(PROBE_WAIT_GUARD, stream.recv())
            .await
            .expect("suppressed subscriber receives the detached manual refresh")
            .expect("config stream")
            .expect("provider statuses");
        assert_eq!(event[0]["type"], "providerStatuses");
        assert_eq!(
            event[0]["payload"]["providers"],
            control.config_snapshot().await["providers"]
        );

        let mut retry = control.subscribe("subscribeServerConfig", cancellation.clone());
        retry
            .recv()
            .await
            .expect("config stream")
            .expect("snapshot");
        tokio::task::yield_now().await;
        assert_eq!(
            control.next_provider_probe_sequence.load(Ordering::Acquire),
            1,
            "the detached manual refresh records completion and renews the TTL"
        );
        cancellation.cancel();
    }

    fn replacement_provider_instances() -> Value {
        json!({ "replacement": { "driver": "codex", "enabled": false, "config": {} } })
    }

    #[tokio::test]
    async fn scheduler_control_providers_never_fall_back_to_host_executables() {
        let temp = tempfile::tempdir().expect("state directory");
        let control = scheduler_control(&temp).await;
        let (_, mut settings) = control.settings_snapshot().await;
        apply_settings_patch(
            &mut settings,
            json!({ "providerInstances": replacement_provider_instances() }),
        );
        apply_settings_defaults(&mut settings);

        let missing_binary = missing_provider_executable(&temp);
        let host_fallbacks = [
            "codex",
            "claudeAgent",
            "cursor",
            "grok",
            "opencode",
            "antigravity",
        ]
        .into_iter()
        .filter_map(|driver| {
            let target = provider_inventory::maintenance_target(&settings, driver, None)
                .unwrap_or_else(|| panic!("{driver} has a provider definition"));
            (target.binary_path != missing_binary)
                .then(|| format!("{driver} -> {}", target.binary_path))
        })
        .collect::<Vec<_>>();
        assert!(
            host_fallbacks.is_empty(),
            "providers must not resolve CLIs from the host PATH: {host_fallbacks:?}"
        );
    }

    async fn assert_stale_manual_refresh_is_replaced_by_settings(disconnect_settings_rpc: bool) {
        let temp = tempfile::tempdir().expect("state directory");
        let control = scheduler_control(&temp).await;
        let manual_probe = control.install_next_full_provider_probe_pause().await;
        let manual_control = control.clone();
        let manual = tokio::spawn(async move {
            manual_control
                .call(
                    "server.refreshProviders",
                    json!({}),
                    CancellationToken::new(),
                )
                .await
        });
        manual_probe.wait_until_entered().await;
        let cancellation = CancellationToken::new();
        let mut stream = control.subscribe("subscribeServerConfig", cancellation.clone());
        stream
            .recv()
            .await
            .expect("config stream")
            .expect("snapshot");
        assert_eq!(
            control.next_provider_probe_sequence.load(Ordering::Acquire),
            1
        );

        let mut events = control.config_events.subscribe();
        let quick_probe = control.install_next_quick_provider_probe_pause().await;
        let full_probe = control.install_next_full_provider_probe_pause().await;
        let settings_control = control.clone();
        let settings_update = tokio::spawn(async move {
            settings_control
                .call(
                    "server.updateSettings",
                    json!({ "patch": { "providerInstances": replacement_provider_instances() } }),
                    CancellationToken::new(),
                )
                .await
        });
        quick_probe.wait_until_entered().await;
        if disconnect_settings_rpc {
            settings_update.abort();
        }
        manual_probe.release();
        manual
            .await
            .expect("manual refresh joins")
            .expect("stale refresh returns current inventory");
        assert_eq!(
            events.try_recv().expect("committed settings")["type"],
            "settingsUpdated"
        );
        assert!(
            matches!(
                events.try_recv(),
                Err(broadcast::error::TryRecvError::Empty)
            ),
            "the stale manual result must not publish after settings change"
        );

        quick_probe.release();
        if disconnect_settings_rpc {
            assert!(
                settings_update
                    .await
                    .expect_err("settings RPC disconnected")
                    .is_cancelled()
            );
        } else {
            settings_update
                .await
                .expect("settings RPC joins")
                .expect("settings update");
        }
        tokio::time::timeout(PROBE_WAIT_GUARD, full_probe.wait_until_entered())
            .await
            .expect("committed settings must start a replacement full refresh");
        full_probe.release();
        wait_for_full_refresh_idle(&control).await;
        let event = tokio::time::timeout(PROBE_WAIT_GUARD, async {
            loop {
                let batch = stream
                    .recv()
                    .await
                    .expect("config stream")
                    .expect("config event");
                if let Some(event) = batch
                    .into_iter()
                    .find(|event| event["type"] == "providerStatuses")
                {
                    break event;
                }
            }
        })
        .await
        .expect("suppressed subscriber receives current settings inventory");
        assert!(
            event["payload"]["providers"]
                .as_array()
                .expect("providers")
                .iter()
                .any(|provider| provider["instanceId"] == "replacement")
        );
        assert_eq!(
            control
                .latest_full_provider_refresh_generation
                .load(Ordering::Acquire),
            control.settings_generation.load(Ordering::Acquire)
        );
        let mut reconnect = control.subscribe("subscribeServerConfig", cancellation.clone());
        reconnect
            .recv()
            .await
            .expect("config stream")
            .expect("snapshot");
        tokio::task::yield_now().await;
        assert_eq!(
            control.next_provider_probe_sequence.load(Ordering::Acquire),
            3,
            "replacement refresh records completion and renews the TTL"
        );
        cancellation.cancel();
    }

    #[tokio::test]
    async fn stale_manual_provider_refresh_is_replaced_by_settings_refresh() {
        assert_stale_manual_refresh_is_replaced_by_settings(false).await;
    }

    #[tokio::test]
    async fn stale_manual_provider_refresh_is_replaced_after_settings_rpc_disconnect() {
        assert_stale_manual_refresh_is_replaced_by_settings(true).await;
    }

    /// #347: a chat on an instance whose driver this server does not ship must be explained as
    /// unavailable, not left looking like an instance still being probed. Its snapshot is
    /// published before the settings that add it, so no client ever sees it missing.
    #[tokio::test]
    async fn an_unsupported_driver_is_published_unavailable_before_the_settings_that_add_it() {
        let temp = tempfile::tempdir().expect("state directory");
        let control = scheduler_control(&temp).await;
        let mut events = control.config_events.subscribe();
        let quick_pause = control.install_next_quick_provider_probe_pause().await;
        let update = {
            let control = control.clone();
            tokio::spawn(async move {
                control
                    .update_settings(json!({
                        "patch": {
                            "providerInstances": {
                                "fork_agent": { "driver": "forkAgent", "enabled": true }
                            }
                        }
                    }))
                    .await
            })
        };
        // The quick probe has not run yet.
        quick_pause.wait_until_entered().await;
        let published = std::iter::from_fn(|| events.try_recv().ok()).collect::<Vec<_>>();
        let settings_at = published
            .iter()
            .position(|event| event["type"] == "settingsUpdated")
            .expect("settings published");
        let unavailable = published[..settings_at]
            .iter()
            .filter(|event| event["type"] == "providerStatuses")
            .filter_map(|event| event["payload"]["providers"].as_array())
            .flatten()
            .find(|provider| provider["instanceId"] == "fork_agent")
            .unwrap_or_else(|| panic!("no snapshot before the settings: {published:?}"));
        assert_eq!(unavailable["availability"], "unavailable", "{unavailable}");
        assert_eq!(unavailable["enabled"], false, "{unavailable}");
        assert_eq!(unavailable["installed"], false, "{unavailable}");
        assert!(
            unavailable["unavailableReason"]
                .as_str()
                .is_some_and(|reason| !reason.is_empty()),
            "{unavailable}"
        );
        quick_pause.release();
        update
            .await
            .expect("settings update joins")
            .expect("settings update");
        let providers = control.providers.read().await.clone();
        let after = providers
            .iter()
            .find(|provider| provider["instanceId"] == "fork_agent")
            .expect("still listed after the probe");
        assert_eq!(after["availability"], "unavailable");
    }

    async fn assert_explicit_provider_refresh_publishes_unchanged_inventory(payload: Value) {
        let temp = tempfile::tempdir().expect("state directory");
        let control = scheduler_control(&temp).await;
        control.refresh_providers(&json!({})).await;
        let old_checked_at = json!("2026-01-01T00:00:00Z");
        let previous = {
            let mut providers = control.providers.write().await;
            for provider in providers.iter_mut() {
                provider["checkedAt"] = old_checked_at.clone();
            }
            providers.clone()
        };
        let instance_id = payload.get("instanceId").and_then(Value::as_str);
        let mut events = control.config_events.subscribe();

        let refreshed = control
            .call(
                "server.refreshProviders",
                payload.clone(),
                CancellationToken::new(),
            )
            .await
            .expect("explicit provider refresh");
        let providers = refreshed["providers"].as_array().expect("providers");
        assert_eq!(providers.len(), previous.len());
        for (previous, next) in previous.iter().zip(providers) {
            let mut expected = previous.clone();
            if instance_id.is_none_or(|id| next["instanceId"] == id) {
                assert_ne!(next["checkedAt"], old_checked_at);
                expected["checkedAt"] = next["checkedAt"].clone();
            }
            assert_eq!(*next, expected, "only probe timestamps should change");
        }
        let event = events
            .try_recv()
            .expect("explicit refresh must publish even when only checkedAt changed");
        assert_eq!(event["type"], "providerStatuses");
        assert_eq!(event["payload"], refreshed);
        assert!(matches!(
            events.try_recv(),
            Err(broadcast::error::TryRecvError::Empty)
        ));
    }

    #[tokio::test]
    async fn explicit_provider_refresh_publishes_unchanged_full_inventory_once() {
        assert_explicit_provider_refresh_publishes_unchanged_inventory(json!({})).await;
    }

    #[tokio::test]
    async fn explicit_provider_refresh_publishes_unchanged_instance_once() {
        assert_explicit_provider_refresh_publishes_unchanged_inventory(
            json!({ "instanceId": "codex" }),
        )
        .await;
    }

    async fn assert_overtaken_explicit_provider_refresh_publishes_current_inventory(
        payload: Value,
    ) {
        let temp = tempfile::tempdir().expect("state directory");
        let control = scheduler_control(&temp).await;
        control.refresh_providers(&json!({})).await;
        let old_checked_at = json!("2026-01-01T00:00:00Z");
        for provider in control.providers.write().await.iter_mut() {
            provider["checkedAt"] = old_checked_at.clone();
        }
        let mut events = control.config_events.subscribe();
        let pause = control.install_next_full_provider_probe_pause().await;
        let manual_control = control.clone();
        let manual = tokio::spawn(async move {
            manual_control
                .call("server.refreshProviders", payload, CancellationToken::new())
                .await
        });
        pause.wait_until_entered().await;
        let manual_sequence = control.next_provider_probe_sequence.load(Ordering::Acquire);
        let checks = control.start_provider_update_checks();
        wait_for_probe_after(&control, manual_sequence).await;
        wait_for_full_refresh_idle(&control).await;
        checks.shutdown().await;
        let current = control.config_snapshot().await["providers"].clone();
        assert!(
            current
                .as_array()
                .expect("providers")
                .iter()
                .all(|provider| provider["checkedAt"] != old_checked_at)
        );
        assert!(
            matches!(
                events.try_recv(),
                Err(broadcast::error::TryRecvError::Empty)
            ),
            "automatic timestamp-only refresh must remain silent"
        );

        // The newer full probe owns the TTL; acknowledging this older manual
        // result must neither overwrite that inventory nor renew its completion.
        tokio::time::advance(Duration::from_secs(240)).await;
        pause.release();
        let result = manual
            .await
            .expect("manual refresh joins")
            .expect("manual refresh");
        assert_eq!(result["providers"], current);
        let event = events
            .try_recv()
            .expect("overtaken explicit refresh must publish the current inventory");
        assert_eq!(event["type"], "providerStatuses");
        assert_eq!(event["payload"], result);
        assert!(matches!(
            events.try_recv(),
            Err(broadcast::error::TryRecvError::Empty)
        ));

        tokio::time::advance(Duration::from_secs(61)).await;
        let next_probe = control.install_next_full_provider_probe_pause().await;
        let cancellation = CancellationToken::new();
        let mut stream = control.subscribe("subscribeServerConfig", cancellation.clone());
        stream
            .recv()
            .await
            .expect("config stream")
            .expect("snapshot");
        tokio::time::timeout(PROBE_WAIT_GUARD, next_probe.wait_until_entered())
            .await
            .expect("a discarded manual probe must not renew the TTL");
        next_probe.release();
        wait_for_full_refresh_idle(&control).await;
        cancellation.cancel();
    }

    #[tokio::test(start_paused = true)]
    async fn overtaken_explicit_provider_refresh_publishes_current_full_inventory_once() {
        assert_overtaken_explicit_provider_refresh_publishes_current_inventory(json!({})).await;
    }

    #[tokio::test(start_paused = true)]
    async fn overtaken_explicit_provider_refresh_publishes_current_instance_once() {
        assert_overtaken_explicit_provider_refresh_publishes_current_inventory(
            json!({ "instanceId": "codex" }),
        )
        .await;
    }

    #[tokio::test(start_paused = true)]
    async fn manual_provider_refresh_bypasses_and_renews_subscription_ttl() {
        let temp = tempfile::tempdir().expect("state directory");
        let control = scheduler_control(&temp).await;
        let cancellation = CancellationToken::new();
        control
            .call("server.refreshProviders", json!({}), cancellation.clone())
            .await
            .expect("initial manual refresh");

        tokio::time::advance(Duration::from_secs(240)).await;
        let refreshed = control
            .call("server.refreshProviders", json!({}), cancellation.clone())
            .await
            .expect("manual refresh within the TTL");
        assert_eq!(
            control.next_provider_probe_sequence.load(Ordering::Acquire),
            2
        );
        assert_eq!(
            refreshed["providers"],
            control.config_snapshot().await["providers"]
        );

        // The first refresh is expired, but the manual refresh is still fresh.
        tokio::time::advance(Duration::from_secs(61)).await;
        let mut stream = control.subscribe("subscribeServerConfig", cancellation.clone());
        stream
            .recv()
            .await
            .expect("config stream")
            .expect("snapshot");
        tokio::task::yield_now().await;
        assert_eq!(
            control.next_provider_probe_sequence.load(Ordering::Acquire),
            2,
            "a completed manual refresh must renew the subscription TTL"
        );
        cancellation.cancel();
    }

    #[tokio::test(start_paused = true)]
    async fn settings_changes_refresh_providers_within_subscription_ttl() {
        let temp = tempfile::tempdir().expect("state directory");
        let control = scheduler_control(&temp).await;
        control.refresh_providers(&json!({})).await;
        let full_probe = control.install_next_full_provider_probe_pause().await;

        control
            .call(
                "server.updateSettings",
                json!({ "patch": { "enableAssistantStreaming": true } }),
                CancellationToken::new(),
            )
            .await
            .expect("settings update");
        full_probe.wait_until_entered().await;
        assert_eq!(
            control.next_provider_probe_sequence.load(Ordering::Acquire),
            3
        );
        full_probe.release();
        wait_for_full_refresh_idle(&control).await;
    }

    #[tokio::test(start_paused = true)]
    async fn provider_update_checks_run_immediately_and_every_hour() {
        let temp = tempfile::tempdir().expect("state directory");
        let control = scheduler_control(&temp).await;
        let before = control.next_provider_probe_sequence.load(Ordering::Acquire);
        let checks = control.start_provider_update_checks();

        let after_startup = wait_for_probe_after(&control, before).await;
        wait_for_full_refresh_idle(&control).await;

        tokio::time::advance(Duration::from_secs(60 * 60 - 1)).await;
        tokio::task::yield_now().await;
        assert_eq!(
            control.next_provider_probe_sequence.load(Ordering::Acquire),
            after_startup
        );

        tokio::time::advance(Duration::from_secs(1)).await;
        wait_for_probe_after(&control, after_startup).await;
        checks.shutdown().await;
    }

    #[tokio::test(start_paused = true)]
    async fn provider_update_check_shutdown_prevents_future_ticks() {
        let temp = tempfile::tempdir().expect("state directory");
        let control = scheduler_control(&temp).await;
        let checks = control.start_provider_update_checks();
        let before = control.next_provider_probe_sequence.load(Ordering::Acquire);
        wait_for_probe_after(&control, before).await;
        checks.shutdown().await;
        let stopped_at = control.next_provider_probe_sequence.load(Ordering::Acquire);
        tokio::time::advance(Duration::from_secs(2 * 60 * 60)).await;
        tokio::task::yield_now().await;
        assert_eq!(
            control.next_provider_probe_sequence.load(Ordering::Acquire),
            stopped_at
        );
    }

    #[tokio::test(start_paused = true)]
    async fn dropping_provider_update_checks_prevents_future_ticks() {
        let temp = tempfile::tempdir().expect("state directory");
        let control = scheduler_control(&temp).await;
        let checks = control.start_provider_update_checks();
        let before = control.next_provider_probe_sequence.load(Ordering::Acquire);
        wait_for_probe_after(&control, before).await;
        wait_for_full_refresh_idle(&control).await;
        drop(checks);
        let stopped_at = control.next_provider_probe_sequence.load(Ordering::Acquire);

        tokio::time::advance(Duration::from_secs(2 * 60 * 60)).await;
        tokio::task::yield_now().await;
        assert_eq!(
            control.next_provider_probe_sequence.load(Ordering::Acquire),
            stopped_at
        );
    }

    #[tokio::test(start_paused = true)]
    async fn provider_update_check_shutdown_cancels_a_paused_full_refresh() {
        let temp = tempfile::tempdir().expect("state directory");
        let control = scheduler_control(&temp).await;
        let pause = control.install_next_full_provider_probe_pause().await;
        let checks = control.start_provider_update_checks();
        pause.wait_until_entered().await;

        checks.shutdown().await;

        assert!(
            !control
                .full_provider_refresh_running
                .load(Ordering::Acquire),
            "scheduled full refresh must finish before shutdown returns"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn provider_update_checks_coalesce_while_a_full_refresh_is_running() {
        let temp = tempfile::tempdir().expect("state directory");
        let control = scheduler_control(&temp).await;
        let pause = control.install_next_full_provider_probe_pause().await;
        let checks = control.start_provider_update_checks();
        pause.wait_until_entered().await;
        let running_sequence = control.next_provider_probe_sequence.load(Ordering::Acquire);
        let requested = control
            .provider_update_refresh_attempts
            .load(Ordering::Acquire);

        tokio::time::advance(Duration::from_secs(60 * 60)).await;
        wait_for_scheduler_request_after(&control, requested).await;
        assert_eq!(
            control.next_provider_probe_sequence.load(Ordering::Acquire),
            running_sequence,
        );

        pause.release();
        checks.shutdown().await;
    }

    #[tokio::test]
    async fn full_refresh_handoff_covers_settings_changed_after_its_final_snapshot() {
        let temp = tempfile::tempdir().expect("state directory");
        let control = scheduler_control(&temp).await;
        let pause = control
            .install_next_full_provider_refresh_handoff_pause()
            .await;
        let (generation, settings) = control.settings_snapshot().await;
        let cwd = std::env::current_dir().unwrap_or_else(|_| control.config.base_dir.clone());
        let _ = control.start_full_provider_refresh(
            generation,
            settings,
            cwd,
            FullProviderRefreshTrigger::SettingsChange,
        );
        pause.wait_until_entered().await;

        control
            .update_settings(json!({
                "patch": { "providers": { "codex": { "enabled": false } } }
            }))
            .await
            .expect("settings update succeeds");
        let expected_generation = control.settings_generation.load(Ordering::Acquire);
        pause.release();
        wait_for_full_refresh_idle(&control).await;

        assert_eq!(
            control
                .latest_full_provider_refresh_generation
                .load(Ordering::Acquire),
            expected_generation,
        );
    }

    #[tokio::test]
    async fn removed_provider_update_state_is_not_retained_or_reused() {
        let directory = tempfile::tempdir().expect("state directory");
        let executable = write_cursor_update_fixture(directory.path()).await;
        let control = control_with_cursor_update_fixture(executable.clone()).await;
        let pause = control.install_next_full_provider_probe_pause().await;
        let updating = {
            let control = control.clone();
            tokio::spawn(async move {
                control
                    .update_provider(
                        &json!({ "provider": "cursor", "instanceId": "cursor-work" }),
                        CancellationToken::new(),
                    )
                    .await
            })
        };
        pause.wait_until_entered().await;

        control
            .update_settings(json!({
                "patch": {
                    "providerInstances": {
                        "replacement": {
                            "driver": "grok",
                            "enabled": false,
                            "config": {}
                        }
                    }
                }
            }))
            .await
            .expect("settings replace provider");
        assert!(
            control
                .providers
                .read()
                .await
                .iter()
                .all(|provider| provider["instanceId"] != "cursor-work")
        );

        let mut removed_snapshot = json!({
            "instanceId": "cursor-work",
            "driver": "cursor",
        });
        control
            .provider_maintenance
            .overlay_update_state(&mut removed_snapshot);
        assert!(removed_snapshot.get("updateState").is_none());

        control
            .update_settings(json!({
                "patch": {
                    "providerInstances": {
                        "cursor-work": {
                            "driver": "cursor",
                            "enabled": true,
                            "config": { "binaryPath": executable }
                        }
                    }
                }
            }))
            .await
            .expect("re-add cursor provider");
        let refreshed = control
            .refresh_providers(&json!({ "instanceId": "cursor-work" }))
            .await;
        let readded = refreshed["providers"]
            .as_array()
            .expect("providers")
            .iter()
            .find(|provider| provider["instanceId"] == "cursor-work")
            .expect("re-added cursor provider");
        assert!(readded.get("updateState").is_none());

        pause.release();
        let result = updating
            .await
            .expect("provider update joins")
            .expect("provider update returns snapshots");
        let readded = result["providers"]
            .as_array()
            .expect("providers")
            .iter()
            .find(|provider| provider["instanceId"] == "cursor-work")
            .expect("re-added cursor provider");
        assert!(readded.get("updateState").is_none());
        let providers = control.providers.read().await;
        let readded = providers
            .iter()
            .find(|provider| provider["instanceId"] == "cursor-work")
            .expect("stored re-added cursor provider");
        assert!(readded.get("updateState").is_none());
    }

    #[tokio::test]
    async fn unrelated_settings_commit_after_capability_resolution_uses_current_generation() {
        let directory = tempfile::tempdir().expect("Cursor fixture root");
        let executable = compile_cursor_update_fixture(directory.path(), "2026.01.01-old").await;
        let release_directory = executable
            .parent()
            .expect("Cursor release directory")
            .to_path_buf();
        tokio::fs::write(release_directory.join("next-version"), "2026.02.02-new")
            .await
            .expect("next Cursor version");
        let control = control_with_cursor_update_fixture(executable).await;
        let pause = control.install_next_provider_capabilities_pause().await;
        let updating = {
            let control = control.clone();
            tokio::spawn(async move {
                control
                    .update_provider(
                        &json!({ "provider": "cursor", "instanceId": "cursor-work" }),
                        CancellationToken::new(),
                    )
                    .await
            })
        };
        pause.wait_until_entered().await;

        control
            .update_settings(json!({ "patch": { "enableAssistantStreaming": true } }))
            .await
            .expect("commit unrelated settings change");
        pause.release();

        let result = updating
            .await
            .expect("provider update joins")
            .expect("unchanged target remains reservable");
        assert!(release_directory.join("update-invoked").is_file());
        assert_eq!(
            tokio::fs::read_to_string(release_directory.join("version-state"))
                .await
                .expect("updated Cursor version"),
            "2026.02.02-new"
        );
        let provider = result["providers"]
            .as_array()
            .expect("providers")
            .iter()
            .find(|provider| provider["instanceId"] == "cursor-work")
            .expect("Cursor provider");
        assert!(
            matches!(
                provider["updateState"]["status"].as_str(),
                Some("succeeded" | "unchanged")
            ),
            "a completed update must not be reported as failed"
        );
    }

    #[tokio::test]
    async fn environment_change_after_capability_resolution_fails_reservation_closed() {
        let directory = tempfile::tempdir().expect("Cursor fixture root");
        let executable = compile_cursor_update_fixture(directory.path(), "2026.01.01-old").await;
        let release_directory = executable.parent().expect("Cursor release directory");
        let control = control_with_cursor_update_fixture(executable.clone()).await;
        let pause = control.install_next_provider_capabilities_pause().await;
        let updating = {
            let control = control.clone();
            tokio::spawn(async move {
                control
                    .update_provider(
                        &json!({ "provider": "cursor", "instanceId": "cursor-work" }),
                        CancellationToken::new(),
                    )
                    .await
            })
        };
        pause.wait_until_entered().await;

        control
            .update_settings(json!({
                "patch": {
                    "providerInstances": {
                        "cursor-work": {
                            "driver": "cursor",
                            "enabled": true,
                            "config": { "binaryPath": executable },
                            "environment": [
                                { "name": "BIBCODE_RESERVATION_RACE", "value": "changed" }
                            ]
                        }
                    }
                }
            }))
            .await
            .expect("change provider environment");
        pause.release();

        let error = updating
            .await
            .expect("provider update joins")
            .expect_err("changed target must fail before reservation");
        assert_eq!(error["_tag"], "ServerProviderUpdateError");
        assert!(!release_directory.join("update-invoked").exists());
    }

    #[tokio::test]
    async fn queued_update_revalidates_binary_and_environment_before_execution() {
        let old_root = tempfile::tempdir().expect("old Cursor fixture root");
        let new_root = tempfile::tempdir().expect("new Cursor fixture root");
        let old_executable = compile_cursor_update_fixture(old_root.path(), "2026.01.01-old").await;
        let new_executable = compile_cursor_update_fixture(new_root.path(), "2026.02.02-new").await;
        tokio::fs::write(
            old_executable
                .parent()
                .expect("old release directory")
                .join("next-version"),
            "2026.03.03-stale-command-ran",
        )
        .await
        .expect("old next version");
        let control = control_with_cursor_update_fixture(old_executable.clone()).await;
        let command_lock = control.provider_maintenance.command_lock("cursor-agent");
        let blocker = command_lock.lock_owned().await;
        let mut events = control.config_events.subscribe();
        let updating = {
            let control = control.clone();
            tokio::spawn(async move {
                control
                    .update_provider(
                        &json!({ "provider": "cursor", "instanceId": "cursor-work" }),
                        CancellationToken::new(),
                    )
                    .await
            })
        };
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let event = events.recv().await.expect("queued update event");
                if event["type"] == "providerStatuses"
                    && event["payload"]["providers"]
                        .as_array()
                        .is_some_and(|providers| {
                            providers.iter().any(|provider| {
                                provider["instanceId"] == "cursor-work"
                                    && provider["updateState"]["status"] == "queued"
                            })
                        })
                {
                    break;
                }
            }
        })
        .await
        .expect("queued state published");

        control
            .update_settings(json!({
                "patch": {
                    "providerInstances": {
                        "cursor-work": {
                            "driver": "cursor",
                            "enabled": true,
                            "config": { "binaryPath": new_executable }
                        }
                    }
                }
            }))
            .await
            .expect("replace queued provider target");
        drop(blocker);

        let result = updating
            .await
            .expect("queued update joins")
            .expect("queued update returns snapshots");
        assert_eq!(
            tokio::fs::read_to_string(
                old_executable
                    .parent()
                    .expect("old release directory")
                    .join("version-state")
            )
            .await
            .expect("old version state"),
            "2026.01.01-old"
        );
        assert_eq!(
            tokio::fs::read_to_string(
                new_executable
                    .parent()
                    .expect("new release directory")
                    .join("version-state")
            )
            .await
            .expect("new version state"),
            "2026.02.02-new"
        );
        let provider = result["providers"]
            .as_array()
            .expect("providers")
            .iter()
            .find(|provider| provider["instanceId"] == "cursor-work")
            .expect("reconfigured Cursor provider");
        assert!(provider.get("updateState").is_none());
    }

    #[tokio::test]
    async fn settings_change_during_fresh_preprobe_prevents_stale_command_execution() {
        let old_root = tempfile::tempdir().expect("old Cursor fixture root");
        let new_root = tempfile::tempdir().expect("new Cursor fixture root");
        let old_executable = compile_cursor_update_fixture(old_root.path(), "2026.01.01-old").await;
        let new_executable = compile_cursor_update_fixture(new_root.path(), "2026.02.02-new").await;
        let old_release = old_executable.parent().expect("old release directory");
        let control = control_with_cursor_update_fixture(old_executable.clone()).await;
        let pre_run_pause = control
            .install_next_provider_update_after_version_probe_pause()
            .await;
        let mut updating = {
            let control = control.clone();
            tokio::spawn(async move {
                control
                    .update_provider(
                        &json!({ "provider": "cursor", "instanceId": "cursor-work" }),
                        CancellationToken::new(),
                    )
                    .await
            })
        };
        tokio::select! {
            () = pre_run_pause.wait_until_entered() => {}
            result = &mut updating => {
                panic!("provider update completed before the fresh pre-probe entered: {result:?}")
            }
        }

        control
            .update_settings(json!({
                "patch": {
                    "providerInstances": {
                        "cursor-work": {
                            "driver": "cursor",
                            "enabled": true,
                            "config": { "binaryPath": new_executable }
                        }
                    }
                }
            }))
            .await
            .expect("replace target during pre-probe");
        pre_run_pause.release();

        let result = updating
            .await
            .expect("provider update joins")
            .expect("stale provider update returns snapshots");

        assert!(
            !old_release.join("update-invoked").exists(),
            "the old update command must not run after the target changes"
        );
        let provider = result["providers"]
            .as_array()
            .expect("providers")
            .iter()
            .find(|provider| provider["instanceId"] == "cursor-work")
            .expect("replacement Cursor provider");
        assert!(provider.get("updateState").is_none());
    }

    #[tokio::test]
    async fn absent_target_verification_removes_update_state_while_settings_refresh_is_paused() {
        let directory = tempfile::tempdir().expect("state directory");
        let control =
            control_with_cursor_update_fixture(write_cursor_update_fixture(directory.path()).await)
                .await;
        let mut events = control.config_events.subscribe();
        let running_pause = control.install_next_provider_update_running_pause().await;
        let mut updating = {
            let control = control.clone();
            tokio::spawn(async move {
                control
                    .update_provider(
                        &json!({ "provider": "cursor", "instanceId": "cursor-work" }),
                        CancellationToken::new(),
                    )
                    .await
            })
        };
        tokio::select! {
            () = running_pause.wait_until_entered() => {}
            result = &mut updating => {
                panic!("provider update completed before publishing its running state: {result:?}")
            }
        }
        let running_published = std::iter::from_fn(|| events.try_recv().ok()).any(|event| {
            event["type"] == "providerStatuses"
                && event["payload"]["providers"]
                    .as_array()
                    .is_some_and(|providers| {
                        providers.iter().any(|provider| {
                            provider["instanceId"] == "cursor-work"
                                && provider["updateState"]["status"] == "running"
                        })
                    })
        });
        assert!(
            running_published,
            "running state was not published before the barrier"
        );

        let quick_pause = control.install_next_quick_provider_probe_pause().await;
        let settings_update = {
            let control = control.clone();
            tokio::spawn(async move {
                control
                    .update_settings(json!({
                        "patch": {
                            "providerInstances": {
                                "replacement": {
                                    "driver": "grok",
                                    "enabled": false,
                                    "config": {}
                                }
                            }
                        }
                    }))
                    .await
            })
        };
        quick_pause.wait_until_entered().await;
        running_pause.release();

        let result = updating
            .await
            .expect("provider update joins")
            .expect("provider update returns snapshots");
        quick_pause.release();
        settings_update
            .await
            .expect("settings update joins")
            .expect("settings update succeeds");
        let provider = result["providers"]
            .as_array()
            .expect("providers")
            .iter()
            .find(|provider| provider["instanceId"] == "cursor-work")
            .expect("cached cursor provider");
        assert!(provider.get("updateState").is_none());
    }

    #[tokio::test]
    async fn cancelled_provider_update_publishes_failed_state() {
        let directory = tempfile::tempdir().expect("state directory");
        let control =
            control_with_cursor_update_fixture(write_cursor_update_fixture(directory.path()).await)
                .await;
        let mut events = control.config_events.subscribe();
        let cancellation = CancellationToken::new();
        let running_pause = control.install_next_provider_update_running_pause().await;
        let mut updating = {
            let control = control.clone();
            let cancellation = cancellation.clone();
            tokio::spawn(async move {
                control
                    .update_provider(
                        &json!({ "provider": "cursor", "instanceId": "cursor-work" }),
                        cancellation,
                    )
                    .await
            })
        };
        tokio::select! {
            () = running_pause.wait_until_entered() => {}
            result = &mut updating => {
                panic!("provider update completed before publishing its running state: {result:?}")
            }
        }
        let running_published = std::iter::from_fn(|| events.try_recv().ok()).any(|event| {
            event["type"] == "providerStatuses"
                && event["payload"]["providers"]
                    .as_array()
                    .is_some_and(|providers| {
                        providers.iter().any(|provider| {
                            provider["instanceId"] == "cursor-work"
                                && provider["updateState"]["status"] == "running"
                        })
                    })
        });
        assert!(
            running_published,
            "running state was not published before the barrier"
        );
        cancellation.cancel();
        running_pause.release();

        let result = updating
            .await
            .expect("provider update joins")
            .expect("cancelled update returns snapshots");
        let provider = result["providers"]
            .as_array()
            .expect("providers")
            .iter()
            .find(|provider| provider["instanceId"] == "cursor-work")
            .expect("cursor provider");
        assert_eq!(provider["updateState"]["status"], "failed");
        assert!(provider["updateState"]["finishedAt"].is_string());
    }

    #[derive(Clone)]
    struct TestAgentActivityHandler {
        calls: Arc<StdMutex<Vec<(AgentActivitySource, bool, u64)>>>,
    }

    impl AgentActivitySettingsHandler for TestAgentActivityHandler {
        fn transition(
            &self,
            source: AgentActivitySource,
            enabled: bool,
            settings_generation: u64,
        ) -> std::pin::Pin<
            Box<dyn std::future::Future<Output = AgentActivityTransitionReport> + Send + '_>,
        > {
            Box::pin(async move {
                self.calls.lock().expect("handler calls").push((
                    source,
                    enabled,
                    settings_generation,
                ));
                AgentActivityTransitionReport {
                    enabled,
                    settings_generation,
                    ..AgentActivityTransitionReport::default()
                }
            })
        }
    }

    #[derive(Clone)]
    struct ControllerAgentActivityHandler {
        chat: AgentActivityController,
        terminal: AgentActivityController,
        calls: Arc<StdMutex<Vec<(AgentActivitySource, bool, u64)>>>,
    }

    impl AgentActivitySettingsHandler for ControllerAgentActivityHandler {
        fn transition(
            &self,
            source: AgentActivitySource,
            enabled: bool,
            settings_generation: u64,
        ) -> std::pin::Pin<
            Box<dyn std::future::Future<Output = AgentActivityTransitionReport> + Send + '_>,
        > {
            Box::pin(async move {
                self.calls.lock().expect("handler calls").push((
                    source,
                    enabled,
                    settings_generation,
                ));
                let controller = match source {
                    AgentActivitySource::Chat => &self.chat,
                    AgentActivitySource::Terminal => &self.terminal,
                };
                let state = if enabled {
                    controller.enable()
                } else {
                    controller.disable().await.state
                };
                AgentActivityTransitionReport {
                    enabled: state.enabled,
                    settings_generation,
                    observation_generation: state.generation,
                    ..AgentActivityTransitionReport::default()
                }
            })
        }
    }

    #[derive(Clone)]
    struct BlockingAgentActivityHandler {
        calls: Arc<StdMutex<Vec<(AgentActivitySource, bool, u64)>>>,
        first_transition_entered: Arc<Notify>,
        release_first_transition: Arc<Notify>,
    }

    impl AgentActivitySettingsHandler for BlockingAgentActivityHandler {
        fn transition(
            &self,
            source: AgentActivitySource,
            enabled: bool,
            settings_generation: u64,
        ) -> std::pin::Pin<
            Box<dyn std::future::Future<Output = AgentActivityTransitionReport> + Send + '_>,
        > {
            Box::pin(async move {
                let is_first = {
                    let mut calls = self.calls.lock().expect("handler calls");
                    calls.push((source, enabled, settings_generation));
                    calls.len() == 1
                };
                if is_first {
                    self.first_transition_entered.notify_one();
                    self.release_first_transition.notified().await;
                }
                AgentActivityTransitionReport {
                    enabled,
                    settings_generation,
                    ..AgentActivityTransitionReport::default()
                }
            })
        }
    }

    #[test]
    fn native_settings_default_grok_to_disabled() {
        let mut settings = json!({});
        apply_settings_defaults(&mut settings);

        assert_eq!(settings["providers"]["grok"]["enabled"], false);
    }

    #[test]
    fn native_settings_default_antigravity_to_enabled_with_the_agy_binary() {
        let mut settings = json!({});
        apply_settings_defaults(&mut settings);

        assert_eq!(settings["providers"]["antigravity"]["enabled"], true);
        assert_eq!(settings["providers"]["antigravity"]["binaryPath"], "agy");

        let mut persisted_disabled = json!({
            "providers": { "antigravity": { "enabled": false } }
        });
        apply_settings_defaults(&mut persisted_disabled);
        assert_eq!(
            persisted_disabled["providers"]["antigravity"]["enabled"],
            false
        );

        let mut partial_legacy = json!({
            "providers": {
                "antigravity": {
                    "binaryPath": "custom-agy",
                    "customModels": ["gemini-pro"],
                    "extraUnknownKey": 42
                }
            }
        });
        apply_settings_defaults(&mut partial_legacy);
        assert_eq!(partial_legacy["providers"]["antigravity"]["enabled"], true);
        assert_eq!(
            partial_legacy["providers"]["antigravity"]["binaryPath"],
            "custom-agy"
        );
        assert_eq!(
            partial_legacy["providers"]["antigravity"]["customModels"],
            json!(["gemini-pro"])
        );
        assert_eq!(
            partial_legacy["providers"]["antigravity"]["extraUnknownKey"],
            42
        );
    }

    #[test]
    fn an_antigravity_settings_patch_keeps_an_explicit_enable_and_validates_its_fields() {
        let patch = json!({
            "providers": { "antigravity": { "enabled": true, "binaryPath": "custom-agy" } }
        });
        assert!(validate_settings_document(&patch).is_ok());
        let mut settings = json!({});
        apply_settings_defaults(&mut settings);
        apply_settings_patch(&mut settings, patch);
        apply_settings_defaults(&mut settings);
        assert_eq!(settings["providers"]["antigravity"]["enabled"], true);
        assert_eq!(
            settings["providers"]["antigravity"]["binaryPath"],
            "custom-agy"
        );

        assert!(
            validate_settings_document(&json!({
                "providers": { "antigravity": { "binaryPath": 5 } }
            }))
            .is_err()
        );
        assert!(
            validate_settings_document(&json!({
                "providers": { "antigravity": { "enabled": "yes" } }
            }))
            .is_err()
        );
    }

    #[test]
    fn native_settings_default_provider_update_checks_to_enabled() {
        let mut settings = json!({});
        apply_settings_defaults(&mut settings);

        assert_eq!(settings["enableProviderUpdateChecks"], true);
    }

    #[tokio::test]
    async fn agent_activity_setting_defaults_publishes_persists_and_rejects_strings() {
        let temp = tempfile::tempdir().expect("control root");
        let config = ServerConfig::new(temp.path());
        let settings_path = config.state_dir().join("settings.json");
        hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
        let control = NativeServerControl::new(config, json!({"policy":"test"})).await;

        assert_eq!(
            control.settings.read().await["enableChatAgentActivity"],
            true
        );
        let mut events = control.config_events.subscribe();

        let updated = control
            .update_settings(json!({"patch":{"enableChatAgentActivity":false}}))
            .await
            .expect("disable agent activity");
        assert_eq!(updated["enableChatAgentActivity"], false);
        assert_eq!(
            control.settings.read().await["enableChatAgentActivity"],
            false
        );
        let event = tokio::time::timeout(std::time::Duration::from_secs(1), events.recv())
            .await
            .expect("settings update publishes an event")
            .expect("settings update event");
        assert_eq!(event["type"], "settingsUpdated");
        assert_eq!(
            event["payload"]["settings"]["enableChatAgentActivity"],
            false
        );

        let persisted: Value = serde_json::from_slice(
            &tokio::fs::read(settings_path)
                .await
                .expect("persisted settings"),
        )
        .expect("valid JSON");
        assert_eq!(persisted["enableChatAgentActivity"], false);

        assert!(
            control
                .update_settings(json!({"patch":{"enableChatAgentActivity":"false"}}))
                .await
                .is_err()
        );
    }

    #[test]
    fn the_mcp_launch_command_names_this_root_and_the_dev_state() {
        let root = std::path::PathBuf::from("/tmp/a root with spaces");
        let launch = mcp_launch(&ServerConfig::new(&root));
        let argv: Vec<&str> = launch["argv"]
            .as_array()
            .unwrap()
            .iter()
            .map(|part| part.as_str().unwrap())
            .collect();
        assert_eq!(&argv[1..], ["mcp", "--base-dir", "/tmp/a root with spaces"]);
        let dev = mcp_launch(
            &ServerConfig::new(&root).with_dev_url("http://localhost:5733".parse().unwrap()),
        );
        let argv = dev["argv"].as_array().unwrap();
        assert_eq!(argv[argv.len() - 2], "--dev-url");
        assert_eq!(argv[argv.len() - 1], "http://localhost:5733/");
    }

    #[test]
    fn validates_enable_device_previews_as_bool() {
        assert!(validate_settings_document(&json!({"enableDevicePreviews": true})).is_ok());
        assert!(validate_settings_document(&json!({"enableDevicePreviews": "yes"})).is_err());
    }

    #[tokio::test]
    async fn mcp_server_signal_follows_committed_setting() {
        let temp = tempfile::tempdir().expect("state");
        let config = ServerConfig::new(temp.path());
        hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
        let control = NativeServerControl::new(config, json!({"policy":"test"})).await;
        let mut signal = control.mcp_server_signal();
        assert!(signal.borrow().enabled, "on by default");
        assert!(validate_settings_document(&json!({"mcpServerAccess": "everything"})).is_err());
        control
            .update_settings(
                json!({"patch":{"enableMcpServer":false,"mcpServerAccess":"read-only"}}),
            )
            .await
            .expect("update");
        signal.changed().await.expect("changed");
        let committed = *signal.borrow();
        assert!(!committed.enabled);
        assert_eq!(committed.access, crate::mcp::control::McpAccess::ReadOnly);
    }

    #[tokio::test]
    async fn mcp_capabilities_default_validate_and_patch_one_set_at_a_time() {
        let temp = tempfile::tempdir().expect("state");
        let config = ServerConfig::new(temp.path());
        hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
        let control = NativeServerControl::new(config, json!({"policy":"test"})).await;
        let mut signal = control.mcp_server_signal();
        assert_eq!(
            signal.borrow().capabilities,
            crate::mcp::control::McpCapabilities::default()
        );
        for invalid in [
            json!({"mcpCapabilities": true}),
            json!({"mcpCapabilities": {"terminals": "yes"}}),
        ] {
            assert!(validate_settings_document(&invalid).is_err(), "{invalid}");
        }
        let updated = control
            .update_settings(json!({"patch":{"mcpCapabilities":{"terminals":true}}}))
            .await
            .expect("update");
        assert_eq!(
            updated["mcpCapabilities"],
            json!({
                "workspace": true, "sourceControl": true, "files": true,
                "diagnostics": true, "terminals": true,
            })
        );
        signal.changed().await.expect("changed");
        assert!(signal.borrow().capabilities.terminals);
        control
            .update_settings(json!({"patch":{"mcpCapabilities":{"files":false}}}))
            .await
            .expect("update");
        signal.changed().await.expect("changed");
        let committed = signal.borrow().capabilities;
        assert!(committed.terminals && !committed.files && committed.workspace);
    }

    #[tokio::test]
    async fn device_previews_signal_follows_committed_setting() {
        let temp = tempfile::tempdir().expect("control root");
        let config = ServerConfig::new(temp.path());
        hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
        let control = NativeServerControl::new(config, json!({"policy":"test"})).await;
        let mut signal = control.device_previews_enabled_signal();
        assert!(!*signal.borrow());
        control
            .update_settings(json!({"patch":{"enableDevicePreviews":true}}))
            .await
            .expect("enable device previews");
        signal.changed().await.expect("signal changes");
        assert!(*signal.borrow());
    }

    #[tokio::test]
    async fn agent_messaging_setting_defaults_off_validates_and_signals() {
        let mut defaults = json!({});
        apply_settings_defaults(&mut defaults);
        assert_eq!(defaults["agentMessaging"]["enabled"], false);
        assert!(!agent_messaging_setting(&defaults));
        assert_eq!(
            validate_settings_document(&json!({"agentMessaging": true})),
            Err("agentMessaging must be an object".to_owned())
        );
        assert_eq!(
            validate_settings_document(&json!({"agentMessaging": {"enabled": "yes"}})),
            Err("enabled must be a boolean".to_owned())
        );

        let temp = tempfile::tempdir().expect("control root");
        let config = ServerConfig::new(temp.path());
        hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
        let control = NativeServerControl::new(config, json!({"policy":"test"})).await;
        let mut signal = control.agent_messaging_enabled_signal();
        assert!(!*signal.borrow(), "agent messaging starts off");
        control
            .update_settings(json!({"patch":{"agentMessaging":{"enabled":true}}}))
            .await
            .expect("enable agent messaging");
        signal.changed().await.expect("signal changes");
        assert!(*signal.borrow());
        control
            .update_settings(json!({"patch":{"enableWebhooks":true}}))
            .await
            .expect("enable webhooks");
        assert!(*signal.borrow(), "an unrelated patch leaves it on");
        assert!(
            !signal.has_changed().expect("signal open"),
            "an unrelated patch publishes nothing"
        );
    }

    #[tokio::test]
    async fn webhooks_signal_follows_committed_setting() {
        let temp = tempfile::tempdir().expect("control root");
        let config = ServerConfig::new(temp.path());
        hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
        let control = NativeServerControl::new(config, json!({"policy":"test"})).await;
        let mut signal = control.webhooks_enabled_signal();
        assert!(!*signal.borrow(), "webhooks start off");
        control
            .update_settings(json!({"patch":{"enableWebhooks":true}}))
            .await
            .expect("enable webhooks");
        signal.changed().await.expect("signal changes");
        assert!(*signal.borrow());
        assert!(
            control
                .update_settings(json!({"patch":{"enableWebhooks":"yes"}}))
                .await
                .is_err()
        );
    }

    #[test]
    fn profiler_setting_must_be_a_boolean() {
        assert!(validate_settings_document(&json!({"enableProfiler": true})).is_ok());
        assert!(validate_settings_document(&json!({})).is_ok());
        assert!(validate_settings_document(&json!({"enableProfiler": "true"})).is_err());
    }

    #[tokio::test]
    async fn agent_activity_legacy_key_is_removed_on_the_next_persisted_settings_write() {
        let temp = tempfile::tempdir().expect("control root");
        let config = ServerConfig::new(temp.path());
        let settings_path = config.state_dir().join("settings.json");
        hermetic_providers::write_hermetic_settings(
            &config.state_dir(),
            json!({"enableAgentActivity": false}),
        );

        let control = NativeServerControl::new(config, json!({"policy":"test"})).await;
        assert_eq!(
            control.settings.read().await["enableChatAgentActivity"],
            false
        );
        assert_eq!(
            control.settings.read().await["enableTerminalAgentActivity"],
            false
        );

        control
            .update_settings(json!({"patch":{"terminalDefaultShell":"/bin/test-shell"}}))
            .await
            .expect("persist migrated settings");
        let persisted: Value = serde_json::from_slice(
            &tokio::fs::read(settings_path)
                .await
                .expect("persisted settings"),
        )
        .expect("valid JSON");
        assert!(persisted.get("enableAgentActivity").is_none());
        assert_eq!(persisted["enableChatAgentActivity"], false);
        assert_eq!(persisted["enableTerminalAgentActivity"], false);
    }

    #[tokio::test]
    async fn agent_activity_malformed_legacy_value_is_rejected_before_normalization() {
        #[cfg(feature = "hermetic-test-guard")]
        if crate::test_support::reexec_without_provider_path(
            "production::control::tests::agent_activity_malformed_legacy_value_is_rejected_before_normalization",
        ) {
            return;
        }
        let temp = tempfile::tempdir().expect("control root");
        let config = ServerConfig::new(temp.path());
        let settings_path = config.state_dir().join("settings.json");
        tokio::fs::create_dir_all(config.state_dir())
            .await
            .expect("state directory");
        tokio::fs::write(&settings_path, br#"{"enableAgentActivity":"false"}"#)
            .await
            .expect("malformed legacy settings");

        let control = NativeServerControl::new(config, json!({"policy":"test"})).await;
        assert!(
            control
                .update_settings(json!({"patch":{"terminalDefaultShell":"/bin/test-shell"}}))
                .await
                .is_err()
        );
        let persisted: Value = serde_json::from_slice(
            &tokio::fs::read(settings_path)
                .await
                .expect("original settings"),
        )
        .expect("valid JSON");
        assert_eq!(persisted["enableAgentActivity"], "false");
        assert!(persisted.get("enableChatAgentActivity").is_none());
    }

    #[tokio::test]
    async fn agent_activity_terminal_only_update_dispatches_after_persistence() {
        let temp = tempfile::tempdir().expect("control root");
        let config = ServerConfig::new(temp.path());
        let settings_path = config.state_dir().join("settings.json");
        hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
        let control = NativeServerControl::new(config, json!({"policy":"test"})).await;
        let calls = Arc::new(StdMutex::new(Vec::new()));
        control
            .attach_agent_activity_handler(Arc::new(TestAgentActivityHandler {
                calls: calls.clone(),
            }))
            .await;
        let updated = control
            .update_settings(json!({"patch":{"enableTerminalAgentActivity":true}}))
            .await
            .expect("enable terminal activity");

        assert_eq!(updated["enableChatAgentActivity"], true);
        assert_eq!(updated["enableTerminalAgentActivity"], true);
        let persisted: Value = serde_json::from_slice(
            &tokio::fs::read(&settings_path)
                .await
                .expect("persisted settings"),
        )
        .expect("valid persisted settings");
        assert_eq!(persisted["enableChatAgentActivity"], true);
        assert_eq!(persisted["enableTerminalAgentActivity"], true);
        assert_eq!(
            *calls.lock().expect("handler calls"),
            vec![(AgentActivitySource::Terminal, true, 1)]
        );
        assert!(
            control
                .agent_activity_enabled(AgentActivitySource::Chat)
                .await
        );
        assert!(
            control
                .agent_activity_enabled(AgentActivitySource::Terminal)
                .await
        );
    }

    #[tokio::test]
    async fn agent_activity_chat_only_update_dispatches_after_persistence() {
        let temp = tempfile::tempdir().expect("control root");
        let config = ServerConfig::new(temp.path());
        let settings_path = config.state_dir().join("settings.json");
        hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
        let control = NativeServerControl::new(config, json!({"policy":"test"})).await;
        let calls = Arc::new(StdMutex::new(Vec::new()));
        control
            .attach_agent_activity_handler(Arc::new(TestAgentActivityHandler {
                calls: calls.clone(),
            }))
            .await;

        control
            .update_settings(json!({"patch":{"enableChatAgentActivity":false}}))
            .await
            .expect("disable chat activity");

        let persisted: Value = serde_json::from_slice(
            &tokio::fs::read(&settings_path)
                .await
                .expect("persisted settings"),
        )
        .expect("valid persisted settings");
        assert_eq!(persisted["enableChatAgentActivity"], false);
        assert_eq!(persisted["enableTerminalAgentActivity"], false);
        assert_eq!(
            *calls.lock().expect("handler calls"),
            vec![(AgentActivitySource::Chat, false, 1)]
        );
        assert!(
            !control
                .agent_activity_enabled(AgentActivitySource::Chat)
                .await
        );
        assert!(
            !control
                .agent_activity_enabled(AgentActivitySource::Terminal)
                .await
        );
    }

    #[tokio::test]
    async fn agent_activity_two_source_update_dispatches_chat_then_terminal() {
        let temp = tempfile::tempdir().expect("control root");
        let config = ServerConfig::new(temp.path());
        hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
        let control = NativeServerControl::new(config, json!({"policy":"test"})).await;
        let calls = Arc::new(StdMutex::new(Vec::new()));
        control
            .attach_agent_activity_handler(Arc::new(TestAgentActivityHandler {
                calls: calls.clone(),
            }))
            .await;

        control
            .update_settings(json!({
                "patch": {
                    "enableChatAgentActivity": false,
                    "enableTerminalAgentActivity": true,
                }
            }))
            .await
            .expect("change both activity settings");

        assert_eq!(
            *calls.lock().expect("handler calls"),
            vec![
                (AgentActivitySource::Chat, false, 1),
                (AgentActivitySource::Terminal, true, 1),
            ]
        );
    }

    #[tokio::test]
    async fn failed_persistence_does_not_call_agent_activity_handler() {
        let temp = tempfile::tempdir().expect("control root");
        let config = ServerConfig::new(temp.path());
        let settings_path = config.state_dir().join("settings.json");
        hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
        let control = NativeServerControl::new(config, json!({"policy":"test"})).await;
        tokio::fs::remove_file(&settings_path)
            .await
            .expect("replace the fixture with a persistence blocker");
        tokio::fs::create_dir_all(&settings_path)
            .await
            .expect("directory blocks atomic settings rename");
        let calls = Arc::new(StdMutex::new(Vec::new()));
        control
            .attach_agent_activity_handler(Arc::new(TestAgentActivityHandler {
                calls: calls.clone(),
            }))
            .await;

        assert!(
            control
                .update_settings(json!({"patch":{"enableChatAgentActivity":false}}))
                .await
                .is_err()
        );
        assert!(calls.lock().expect("handler calls").is_empty());
        assert!(
            control
                .agent_activity_enabled(AgentActivitySource::Chat)
                .await
        );
        assert!(
            !control
                .agent_activity_enabled(AgentActivitySource::Terminal)
                .await
        );
    }

    #[tokio::test]
    async fn agent_activity_commit_survives_caller_cancellation_and_publishes_after_ordered_transitions()
     {
        let temp = tempfile::tempdir().expect("control root");
        let config = ServerConfig::new(temp.path());
        let settings_path = config.state_dir().join("settings.json");
        hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
        let control = NativeServerControl::new(config, json!({"policy":"test"})).await;
        let calls = Arc::new(StdMutex::new(Vec::new()));
        let first_transition_entered = Arc::new(Notify::new());
        let release_first_transition = Arc::new(Notify::new());
        control
            .attach_agent_activity_handler(Arc::new(BlockingAgentActivityHandler {
                calls: calls.clone(),
                first_transition_entered: first_transition_entered.clone(),
                release_first_transition: release_first_transition.clone(),
            }))
            .await;
        let mut events = control.config_events.subscribe();

        let update = {
            let control = control.clone();
            tokio::spawn(async move {
                control
                    .update_settings(json!({
                        "patch": {
                            "enableChatAgentActivity": false,
                            "enableTerminalAgentActivity": true,
                        }
                    }))
                    .await
            })
        };
        tokio::time::timeout(Duration::from_secs(2), first_transition_entered.notified())
            .await
            .expect("first transition starts after persistence");
        let persisted_before_transition_release: Value = serde_json::from_slice(
            &tokio::fs::read(&settings_path)
                .await
                .expect("settings persisted before transition"),
        )
        .expect("valid settings persisted before transition");
        assert_eq!(
            persisted_before_transition_release["enableChatAgentActivity"],
            false
        );
        assert_eq!(
            persisted_before_transition_release["enableTerminalAgentActivity"],
            true
        );
        assert!(matches!(
            events.try_recv(),
            Err(broadcast::error::TryRecvError::Empty)
        ));
        update.abort();
        release_first_transition.notify_one();

        let event = tokio::time::timeout(std::time::Duration::from_secs(2), events.recv())
            .await
            .expect("detached commit publishes settings")
            .expect("settings event");
        assert_eq!(
            event["payload"]["settings"]["enableChatAgentActivity"],
            false
        );
        assert_eq!(
            event["payload"]["settings"]["enableTerminalAgentActivity"],
            true
        );

        assert_eq!(
            *calls.lock().expect("handler calls"),
            vec![
                (AgentActivitySource::Chat, false, 1),
                (AgentActivitySource::Terminal, true, 1),
            ]
        );
        let persisted: Value = serde_json::from_slice(
            &tokio::fs::read(&settings_path)
                .await
                .expect("split settings"),
        )
        .expect("valid split settings");
        assert_eq!(persisted["enableChatAgentActivity"], false);
        assert_eq!(persisted["enableTerminalAgentActivity"], true);
        assert!(
            !control
                .agent_activity_enabled(AgentActivitySource::Chat)
                .await
        );
        assert!(
            control
                .agent_activity_enabled(AgentActivitySource::Terminal)
                .await
        );
        assert_eq!(control.settings_generation.load(Ordering::Acquire), 1);
    }

    #[tokio::test]
    async fn agent_activity_persisted_settings_converge_after_cancellation_before_commit_task_setup()
     {
        let temp = tempfile::tempdir().expect("control root");
        let config = ServerConfig::new(temp.path());
        let settings_path = config.state_dir().join("settings.json");
        hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
        let control = NativeServerControl::new(config, json!({"policy":"test"})).await;
        let chat = AgentActivityController::new(true);
        let terminal = AgentActivityController::new(false);
        let calls = Arc::new(StdMutex::new(Vec::new()));
        control
            .attach_agent_activity_handler(Arc::new(ControllerAgentActivityHandler {
                chat: chat.clone(),
                terminal: terminal.clone(),
                calls: calls.clone(),
            }))
            .await;
        let mut events = control.config_events.subscribe();
        let persisted = control.install_next_settings_persisted_pause().await;
        let update = {
            let control = control.clone();
            tokio::spawn(async move {
                control
                    .update_settings(json!({"patch":{"enableChatAgentActivity":false}}))
                    .await
            })
        };

        persisted.wait_until_entered().await;
        let disk_during_pause: Value = serde_json::from_slice(
            &tokio::fs::read(&settings_path)
                .await
                .expect("persisted settings"),
        )
        .expect("valid persisted settings");
        assert_eq!(disk_during_pause["enableChatAgentActivity"], false);
        assert_eq!(
            control.settings.read().await["enableChatAgentActivity"],
            true
        );
        assert!(chat.snapshot().enabled);
        assert!(!terminal.snapshot().enabled);
        assert!(calls.lock().expect("handler calls").is_empty());
        assert!(matches!(
            events.try_recv(),
            Err(broadcast::error::TryRecvError::Empty)
        ));

        update.abort();
        assert!(update.await.expect_err("caller cancelled").is_cancelled());
        persisted.release();

        let event = tokio::time::timeout(Duration::from_secs(2), events.recv())
            .await
            .expect("detached commit publishes after caller cancellation")
            .expect("settings event");
        assert_eq!(
            event["payload"]["settings"]["enableChatAgentActivity"],
            false
        );
        assert_eq!(
            control.settings.read().await["enableChatAgentActivity"],
            false
        );
        assert!(!chat.snapshot().enabled);
        assert!(!terminal.snapshot().enabled);
        assert_eq!(
            *calls.lock().expect("handler calls"),
            vec![(AgentActivitySource::Chat, false, 1)]
        );
        let disk_after_commit: Value = serde_json::from_slice(
            &tokio::fs::read(settings_path)
                .await
                .expect("committed settings"),
        )
        .expect("valid committed settings");
        assert_eq!(disk_after_commit["enableChatAgentActivity"], false);
    }

    #[test]
    fn default_agent_is_defaulted_and_validated() {
        let mut settings = json!({});
        apply_settings_defaults(&mut settings);
        assert_eq!(
            settings["defaultAgent"],
            json!({"kind":"chat","instanceId":"codex"})
        );
        assert!(validate_settings_document(&settings).is_ok());

        settings["defaultAgent"] = json!({"kind":"terminal","instanceId":"claudeAgent"});
        assert!(validate_settings_document(&settings).is_ok());

        settings["defaultAgent"] = json!({"kind":"shell","instanceId":"codex"});
        assert!(validate_settings_document(&settings).is_err());
    }

    #[test]
    fn code_review_settings_default_when_missing() {
        let mut settings = json!({});
        apply_settings_defaults(&mut settings);
        assert_eq!(
            settings["codeReviewAgent"],
            json!({"kind":"chat","instanceId":"codex"})
        );
        assert_eq!(settings["codeReviewModelSelection"], Value::Null);
        assert_eq!(settings["codeReviewPrompt"], "");
        assert!(validate_settings_document(&settings).is_ok());
    }

    #[tokio::test]
    async fn code_review_settings_patch_replaces_model_whole() {
        let temp = tempfile::tempdir().expect("control root");
        let config = ServerConfig::new(temp.path());
        hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
        let control = NativeServerControl::new(config, json!({"policy":"test"})).await;

        control
            .update_settings(json!({"patch":{
                "codeReviewAgent":{"kind":"terminal","instanceId":"claudeAgent"},
                "codeReviewModelSelection":{
                    "instanceId":"claudeAgent","model":"opus",
                    "options":[{"id":"effort","value":"high"}]
                },
                "codeReviewPrompt":"Look at tests."
            }}))
            .await
            .expect("store review settings");
        let updated = control
            .update_settings(json!({"patch":{
                "codeReviewModelSelection":{"instanceId":"codex","model":"gpt-5"}
            }}))
            .await
            .expect("replace review model");
        assert_eq!(
            updated["codeReviewModelSelection"],
            json!({"instanceId":"codex","model":"gpt-5"})
        );
        assert_eq!(
            updated["codeReviewAgent"],
            json!({"kind":"terminal","instanceId":"claudeAgent"})
        );
        assert_eq!(updated["codeReviewPrompt"], "Look at tests.");

        let cleared = control
            .update_settings(json!({"patch":{"codeReviewModelSelection":null}}))
            .await
            .expect("clear review model");
        assert_eq!(cleared["codeReviewModelSelection"], Value::Null);
    }

    #[tokio::test]
    async fn code_review_settings_reject_long_prompt_and_bad_agent() {
        let temp = tempfile::tempdir().expect("control root");
        let config = ServerConfig::new(temp.path());
        hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
        let control = NativeServerControl::new(config, json!({"policy":"test"})).await;
        control
            .update_settings(json!({"patch":{"codeReviewPrompt":"Kept."}}))
            .await
            .expect("store review prompt");
        let before = control.settings.read().await.clone();

        // 7,680 UTF-16 units is the limit; "é" is one unit, so this is 7,681.
        let long = format!("{}é", "a".repeat(7_680));
        for patch in [
            json!({"codeReviewPrompt": long}),
            json!({"codeReviewPrompt": 7}),
            json!({"codeReviewAgent":{"kind":"other"}}),
            json!({"codeReviewModelSelection":{"instanceId":"codex"}}),
        ] {
            assert!(
                control
                    .update_settings(json!({ "patch": patch }))
                    .await
                    .is_err(),
                "{patch} must be rejected"
            );
            assert_eq!(*control.settings.read().await, before);
        }
        control
            .update_settings(json!({"patch":{"codeReviewPrompt": "😀".repeat(3_840)}}))
            .await
            .expect("7,680 UTF-16 units fit");
    }

    /// #293: the review prompt holds no control character but tab, line feed and carriage
    /// return (C0, DEL and C1, as the web checks); a stored one from before the rule loads.
    #[tokio::test]
    async fn code_review_prompt_rejects_control_characters_on_write_only() {
        let temp = tempfile::tempdir().expect("control root");
        let config = ServerConfig::new(temp.path());
        hermetic_providers::write_hermetic_settings(
            &config.state_dir(),
            json!({"codeReviewPrompt": "Old\u{1b}text"}),
        );
        let control = NativeServerControl::new(config, json!({"policy":"test"})).await;
        assert_eq!(
            control.settings.read().await["codeReviewPrompt"],
            "Old\u{1b}text",
            "a stored prompt from before the rule still loads"
        );
        control
            .update_settings(json!({"patch":{"enableProfiler": false}}))
            .await
            .expect("an old prompt does not block other updates");
        for control_character in [
            '\u{0}', '\u{8}', '\u{b}', '\u{1b}', '\u{7f}', '\u{85}', '\u{9f}',
        ] {
            let error = control
                .update_settings(json!({
                    "patch":{"codeReviewPrompt": format!("a{control_character}b")}
                }))
                .await
                .expect_err("a control character is rejected");
            assert!(
                error.to_string().contains("control character"),
                "{control_character:?}: {error}"
            );
        }
        let updated = control
            .update_settings(json!({"patch":{"codeReviewPrompt": "Kept\tline\r\nnext\u{a0}"}}))
            .await
            .expect("tab, line breaks and U+00A0 are allowed");
        assert_eq!(updated["codeReviewPrompt"], "Kept\tline\r\nnext\u{a0}");
    }

    #[tokio::test]
    async fn default_agent_update_persists_as_a_whole_selection() {
        let temp = tempfile::tempdir().expect("control root");
        let config = ServerConfig::new(temp.path());
        let settings_path = config.state_dir().join("settings.json");
        hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
        let control = NativeServerControl::new(config, json!({"policy":"test"})).await;

        let updated = control
            .update_settings(json!({
                "patch":{"defaultAgent":{"kind":"terminal","instanceId":"claudeAgent"}}
            }))
            .await
            .expect("default agent update");
        assert_eq!(
            updated["defaultAgent"],
            json!({"kind":"terminal","instanceId":"claudeAgent"})
        );
        assert!(
            control
                .update_settings(json!({"patch":{"defaultAgent":{"kind":"terminal"}}}))
                .await
                .is_err()
        );

        let persisted: Value = serde_json::from_slice(
            &tokio::fs::read(settings_path)
                .await
                .expect("persisted settings"),
        )
        .expect("valid JSON");
        assert_eq!(persisted["defaultAgent"], updated["defaultAgent"]);
    }

    #[tokio::test]
    async fn workspace_update_normalizes_existing_directories_and_rejects_invalid_targets() {
        let temp = tempfile::tempdir().expect("control root");
        let workspace = temp.path().join("workspace");
        tokio::fs::create_dir(&workspace).await.expect("workspace");
        let file = temp.path().join("file.txt");
        tokio::fs::write(&file, b"file").await.expect("file");
        let config = ServerConfig::new(temp.path());
        let settings_path = config.state_dir().join("settings.json");
        hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
        let control = NativeServerControl::new(config, json!({"policy":"test"})).await;

        let updated = control
            .update_settings(json!({
                "patch": {"worktreeBaseDirectory": workspace.to_string_lossy()}
            }))
            .await
            .expect("valid workspace");
        assert_eq!(
            PathBuf::from(updated["worktreeBaseDirectory"].as_str().expect("path")),
            super::super::host_paths::process_compatible_path(
                tokio::fs::canonicalize(&workspace)
                    .await
                    .expect("canonical workspace"),
            )
        );

        for (path, failure) in [
            ("relative/worktrees".to_owned(), "relative_path"),
            (
                temp.path().join("missing").to_string_lossy().into_owned(),
                "missing",
            ),
            (file.to_string_lossy().into_owned(), "not_directory"),
        ] {
            let error = control
                .update_settings(json!({"patch":{"worktreeBaseDirectory":path}}))
                .await
                .expect_err("invalid workspace");
            assert_eq!(error["_tag"], "WorktreeWorkspaceError");
            assert_eq!(error["failure"], failure);
            assert_eq!(
                control.settings.read().await["worktreeBaseDirectory"],
                updated["worktreeBaseDirectory"]
            );
            let persisted: Value = serde_json::from_slice(
                &tokio::fs::read(&settings_path)
                    .await
                    .expect("persisted settings"),
            )
            .expect("valid persisted JSON");
            assert_eq!(
                persisted["worktreeBaseDirectory"],
                updated["worktreeBaseDirectory"]
            );
        }
    }

    #[test]
    fn quick_and_failed_probes_retain_rich_metadata_but_update_health() {
        let current = json!({
            "instanceId": "codex",
            "driver": "codex",
            "status": "ready",
            "checkedAt": "old",
            "models": [{ "slug": "gpt-rich" }],
            "slashCommands": [{ "name": "goal" }],
            "skills": [{ "name": "review" }],
            "agents": [{ "name": "builder" }],
            "supportsContextWindowUsage": true
        });
        let quick = provider_inventory::ProviderProbeResult {
            snapshot: json!({
                "instanceId": "codex",
                "driver": "codex",
                "status": "warning",
                "checkedAt": "new",
                "models": [{ "slug": "gpt-fallback" }],
                "slashCommands": [{ "name": "goal" }],
                "skills": [],
                "agents": []
            }),
            rich_metadata: provider_inventory::RichMetadataOutcome::NotRequested,
            models_authoritative: false,
            ..Default::default()
        };
        let failed = provider_inventory::ProviderProbeResult {
            rich_metadata: provider_inventory::RichMetadataOutcome::Failed,
            ..quick.clone()
        };

        for result in [quick, failed] {
            let merged = merge_provider_snapshot(Some(&current), result);
            assert_eq!(merged["status"], "warning");
            assert_eq!(merged["checkedAt"], "new");
            assert_eq!(merged["models"], current["models"]);
            assert_eq!(merged["skills"], current["skills"]);
            assert_eq!(merged["agents"], current["agents"]);
            // A probe that read no version cannot tell an OpenCode 2 instance.
            assert_eq!(merged["supportsContextWindowUsage"], true);
        }
    }

    /// A quick refresh starts no Antigravity session, so it keeps the sign-in state and the models
    /// the last full probe read, while the custom models follow the settings. A full probe after
    /// sign-in replaces both. Other drivers keep publishing the refreshed sign-in state.
    #[test]
    fn antigravity_quick_refresh_keeps_probed_models_and_sign_in_until_a_full_probe() {
        let sign_in = "Antigravity is not signed in.";
        let current = json!({
            "instanceId": "antigravity",
            "driver": "antigravity",
            "status": "ready",
            "auth": { "status": "unauthenticated" },
            "message": sign_in,
            "models": [
                { "slug": "model-alpha", "name": "Model Alpha", "isCustom": false },
                { "slug": "removed-custom", "name": "removed-custom", "isCustom": true }
            ]
        });
        let quick = |driver: &str| provider_inventory::ProviderProbeResult {
            snapshot: json!({
                "instanceId": driver,
                "driver": driver,
                "status": "ready",
                "auth": { "status": "unknown" },
                "models": [{ "slug": "added-custom", "name": "added-custom", "isCustom": true }]
            }),
            rich_metadata: provider_inventory::RichMetadataOutcome::NotRequested,
            models_authoritative: false,
            ..Default::default()
        };

        let merged = merge_provider_snapshot(Some(&current), quick("antigravity"));
        assert_eq!(merged["auth"], json!({ "status": "unauthenticated" }));
        assert_eq!(merged["message"], sign_in);
        assert_eq!(
            merged["models"],
            json!([
                { "slug": "model-alpha", "name": "Model Alpha", "isCustom": false },
                { "slug": "added-custom", "name": "added-custom", "isCustom": true }
            ])
        );

        let signed_in = provider_inventory::ProviderProbeResult {
            snapshot: json!({
                "instanceId": "antigravity",
                "driver": "antigravity",
                "status": "ready",
                "auth": { "status": "authenticated" },
                "models": [{ "slug": "model-beta", "name": "Model Beta", "isCustom": false }]
            }),
            rich_metadata: provider_inventory::RichMetadataOutcome::Succeeded,
            models_authoritative: true,
            ..Default::default()
        };
        let replaced = merge_provider_snapshot(Some(&merged), signed_in.clone());
        assert_eq!(replaced, signed_in.snapshot);

        let cursor = json!({
            "instanceId": "cursor",
            "driver": "cursor",
            "status": "ready",
            "auth": { "status": "authenticated" },
            "models": []
        });
        let merged = merge_provider_snapshot(Some(&cursor), quick("cursor"));
        assert_eq!(merged["auth"], json!({ "status": "unknown" }));
    }

    /// A blank Antigravity binary path reads as `agy`, as the settings contract decodes it,
    /// never as an empty program the inventory would try to resolve.
    #[test]
    fn a_blank_antigravity_binary_path_falls_back_to_agy() {
        for blank in ["", "   "] {
            let mut settings = json!({
                "providers": { "antigravity": { "enabled": true, "binaryPath": blank } }
            });
            apply_settings_defaults(&mut settings);
            assert_eq!(
                settings["providers"]["antigravity"]["binaryPath"], "agy",
                "{blank:?}"
            );
            assert_eq!(settings["providers"]["antigravity"]["enabled"], true);
        }
        let mut custom = json!({
            "providers": { "antigravity": { "binaryPath": "custom-cli" } }
        });
        apply_settings_defaults(&mut custom);
        assert_eq!(
            custom["providers"]["antigravity"]["binaryPath"],
            "custom-cli"
        );
    }

    /// A configured Antigravity instance with a blank binary path is saved (and loaded) as
    /// `agy`, the program the refresh then probes. Through the settings RPC that refresh would
    /// resolve the real `agy`, which the hermetic guard refuses, so the save's normalization
    /// step is called directly.
    #[test]
    fn a_blank_antigravity_instance_binary_path_saves_and_probes_as_agy() {
        let mut settings = json!({ "providerInstances": {
            "work": { "driver": "antigravity", "enabled": true, "config": { "binaryPath": "  " } },
            "other": { "driver": "codex", "enabled": true, "config": { "binaryPath": "  " } }
        } });
        apply_settings_defaults(&mut settings);
        assert_eq!(
            settings["providerInstances"]["work"]["config"]["binaryPath"],
            "agy"
        );
        // Only Antigravity's default is applied; another driver keeps what it was given.
        assert_eq!(
            settings["providerInstances"]["other"]["config"]["binaryPath"],
            "  "
        );
        let target = provider_inventory::maintenance_target(&settings, "antigravity", Some("work"))
            .expect("the Antigravity instance");
        assert_eq!(target.binary_path, "agy");
    }

    /// A disabled, missing or signed-out Antigravity snapshot carries no sign-in state, message
    /// or probed model from the snapshot before it.
    #[test]
    fn antigravity_snapshots_that_are_off_or_missing_carry_nothing_stale() {
        let probed = json!([
            { "slug": "model-alpha", "name": "Model Alpha", "isCustom": false }
        ]);
        let custom = json!([{ "slug": "custom-one", "name": "custom-one", "isCustom": true }]);
        for auth in ["authenticated", "unauthenticated"] {
            let mut current = json!({
                "instanceId": "antigravity",
                "driver": "antigravity",
                "enabled": true,
                "installed": true,
                "status": "ready",
                "auth": { "status": auth },
                "models": probed
            });
            if auth == "unauthenticated" {
                current["message"] = json!("Antigravity is not signed in.");
            }
            for (status, enabled, message, rich_metadata) in [
                (
                    "disabled",
                    false,
                    None,
                    provider_inventory::RichMetadataOutcome::NotRequested,
                ),
                (
                    "error",
                    true,
                    Some("Provider executable was not found."),
                    provider_inventory::RichMetadataOutcome::Failed,
                ),
            ] {
                let mut snapshot = json!({
                    "instanceId": "antigravity",
                    "driver": "antigravity",
                    "enabled": enabled,
                    "installed": false,
                    "status": status,
                    "auth": { "status": "unknown" },
                    "models": custom
                });
                if let Some(message) = message {
                    snapshot["message"] = json!(message);
                }
                let merged = merge_provider_snapshot(
                    Some(&current),
                    provider_inventory::ProviderProbeResult {
                        snapshot: snapshot.clone(),
                        rich_metadata,
                        models_authoritative: false,
                        ..Default::default()
                    },
                );
                assert_eq!(
                    merged["auth"],
                    json!({ "status": "unknown" }),
                    "{status} {auth}"
                );
                assert_eq!(
                    merged.get("message"),
                    snapshot.get("message"),
                    "{status} {auth}"
                );
                assert_eq!(merged["models"], custom, "{status} {auth}");
            }
        }
    }

    /// Counts the `session/new` requests the scripted Antigravity peer has read.
    #[cfg(unix)]
    fn antigravity_sessions(requests: &Path) -> usize {
        provider_inventory::tests::antigravity_requests(requests)
            .iter()
            .filter(|request| request["method"] == "session/new")
            .count()
    }

    /// A control whose only enabled provider is a scripted Antigravity peer, after the save that
    /// enabled it has finished its full refresh, with the peer's request log.
    #[cfg(unix)]
    async fn antigravity_control(
        temp: &tempfile::TempDir,
        sandbox: &crate::test_support::TestSandbox,
    ) -> (NativeServerControl, PathBuf) {
        let control = scheduler_control(temp).await;
        let (binary, requests) = provider_inventory::tests::antigravity_acp_fixture(
            sandbox,
            "antigravity-cli-control",
            "1.5.13",
            r#""result":{"sessionId":"session-1","models":{"availableModels":[{"modelId":"alpha"}]}}"#,
        );
        control
            .update_settings(json!({ "patch": { "providerInstances": {
                "antigravity": { "driver": "antigravity", "enabled": true, "config": { "binaryPath": binary } }
            } } }))
            .await
            .expect("settings update succeeds");
        wait_for_full_refresh_idle(&control).await;
        assert_eq!(antigravity_sessions(&requests), 1);
        (control, requests)
    }

    /// An automatic full refresh superseded by a manual one under the same settings does not
    /// probe again: the manual one already published, and each probe opens an account session.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_superseded_automatic_refresh_opens_no_extra_antigravity_session() {
        let temp = tempfile::tempdir().expect("state directory");
        let sandbox = crate::test_support::TestSandbox::new("antigravity-superseded");
        let (control, requests) = antigravity_control(&temp, &sandbox).await;
        // Outside the catalog reuse window, so the automatic refresh opens its own session.
        control
            .provider_refresh_state
            .lock()
            .expect("provider refresh state lock")
            .catalog_reads
            .clear();
        let pause = control.install_next_full_provider_probe_pause().await;
        let (generation, settings) = control.settings_snapshot().await;
        let cwd = std::env::current_dir().unwrap_or_else(|_| control.config.base_dir.clone());
        let automatic = control
            .start_full_provider_refresh(
                generation,
                settings,
                cwd,
                FullProviderRefreshTrigger::BackgroundCheck {
                    cancellation: CancellationToken::new(),
                },
            )
            .expect("the automatic refresh starts");
        pause.wait_until_entered().await;
        control.refresh_providers(&json!({})).await;
        assert_eq!(antigravity_sessions(&requests), 2);
        let probes = control.next_provider_probe_sequence.load(Ordering::Acquire);
        pause.release();
        automatic.await.expect("the automatic refresh ends");
        // Its own, superseded probe, and no second one.
        assert_eq!(antigravity_sessions(&requests), 3);
        assert_eq!(
            control.next_provider_probe_sequence.load(Ordering::Acquire),
            probes
        );
    }

    /// The published Antigravity row's sign-in status, message and probed model slugs.
    #[cfg(unix)]
    async fn antigravity_reads(control: &NativeServerControl) -> (Value, Value, Vec<Value>) {
        let providers = control.providers.read().await;
        let row = providers
            .iter()
            .find(|provider| provider["instanceId"] == "antigravity")
            .expect("the Antigravity row");
        let probed = row["models"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|model| model["isCustom"] != true)
            .map(|model| model["slug"].clone())
            .collect();
        (
            row["auth"]["status"].clone(),
            row["message"].clone(),
            probed,
        )
    }

    /// The inventory probe launches with the environment a chat launches with: a sensitive
    /// variable's stored value, not the redacted copy. A peer that answers "Authentication
    /// required" without it lists its catalog with it, and a changed value is read again.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_antigravity_probe_launches_with_the_stored_secret() {
        let temp = tempfile::tempdir().expect("state directory");
        let sandbox = crate::test_support::TestSandbox::new("antigravity-stored-secret");
        let control = scheduler_control(&temp).await;
        let binary = sandbox.path("agy-secret");
        let requests = sandbox.path("agy-secret.requests");
        let initialize = provider_inventory::tests::antigravity_initialize(1, "1.5.13", true);
        crate::test_support::executable_fixture::write_executable(
            &binary,
            format!(
                r#"#!/bin/sh
case "$1" in --version) echo 1.5.13; exit 0 ;; esac
while IFS= read -r request; do
  printf '%s\n' "$request" >> '{requests}'
  id=$(printf '%s' "$request" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$request" in
    *'"method":"initialize"'*) body='{initialize}' ;;
    *'"method":"session/new"'*)
      if [ "$TEST_ACCOUNT_KEY" = test-account-value ]; then
        body='"result":{{"sessionId":"session-1","models":{{"availableModels":[{{"modelId":"alpha"}}]}}}}'
      else
        body='"error":{{"code":-32000,"message":"Authentication required"}}'
      fi ;;
    *) body='"result":{{}}' ;;
  esac
  printf '{{"jsonrpc":"2.0","id":%s,%s}}\n' "$id" "$body"
done
"#,
                requests = requests.display(),
            ),
        );
        let save = async |value: &str| {
            control
                .update_settings(json!({ "patch": { "providerInstances": { "antigravity": {
                    "driver": "antigravity", "enabled": true,
                    "config": { "binaryPath": binary },
                    "environment": [{ "name": "TEST_ACCOUNT_KEY", "value": value, "sensitive": true }]
                } } } }))
                .await
                .expect("settings update succeeds");
            wait_for_full_refresh_idle(&control).await;
        };
        save("test-account-value").await;
        let (auth, _, models) = antigravity_reads(&control).await;
        assert_eq!(auth, "authenticated");
        assert_eq!(models, [json!("alpha")]);
        // Another stored value is another account: the reused catalog is not kept.
        save("another-account-value").await;
        let (auth, _, models) = antigravity_reads(&control).await;
        assert_eq!(auth, "unauthenticated");
        assert!(models.is_empty(), "{models:?}");
        assert_eq!(antigravity_sessions(&requests), 2);
    }

    /// Stored secrets reach Antigravity's probe only, one instance at a time, and never a
    /// published field: a CLI that echoes its environment publishes no version, an instance
    /// whose secret cannot be read is reported unprobed without stopping another, and a Codex
    /// probe keeps the redacted environment it had before.
    #[cfg(unix)]
    #[tokio::test]
    async fn stored_secrets_reach_only_antigravity_probes_and_no_published_field() {
        const MARKER: &str = "test-marker-secret-4417";
        // A secret shaped like a release number passes the version parser on its own.
        const DOTTED: &str = "123.456.789";
        let temp = tempfile::tempdir().expect("state directory");
        let sandbox = crate::test_support::TestSandbox::new("antigravity-secret-echo");
        let control = scheduler_control(&temp).await;
        let echo = sandbox.path("agy-echo");
        // The same CLI answering protocol 2: refused, so no session version replaces the
        // `--version` line it printed.
        let refused = sandbox.path("agy-echo-refused");
        // A CLI that echoes its environment as the handshake's `agentInfo.version`.
        let agent_echo = sandbox.path("agy-agent-echo");
        const KEY: &str = r#""$TEST_ACCOUNT_KEY""#;
        for (binary, protocol, version_line, agent_version) in [
            (&echo, 1, KEY, "1.5.13"),
            (&refused, 2, KEY, "1.5.13"),
            (&agent_echo, 1, "1.5.13", r#"'"$TEST_ACCOUNT_KEY"'"#),
        ] {
            let initialize =
                provider_inventory::tests::antigravity_initialize(protocol, "agent-version", true)
                    .replace("agent-version", agent_version);
            crate::test_support::executable_fixture::write_executable(
                binary,
                format!(
                    r#"#!/bin/sh
printf '%s\n' "$TEST_ACCOUNT_KEY" >&2
case "$1" in --version) printf '%s\n' {version_line}; exit 0 ;; esac
while IFS= read -r request; do
  id=$(printf '%s' "$request" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$request" in
    *'"method":"initialize"'*) body='{initialize}' ;;
    *'"method":"session/new"'*) body='"result":{{"sessionId":"s1","models":{{"availableModels":[{{"modelId":"alpha"}}]}}}}' ;;
    *) body='"result":{{}}' ;;
  esac
  printf '{{"jsonrpc":"2.0","id":%s,%s}}\n' "$id" "$body"
done
"#
                ),
            );
        }
        let codex_seen = sandbox.path("codex-seen");
        let codex = sandbox.executable_script(
            "codex-echo",
            &format!(
                "printf '%s' \"$CODEX_KEY\" > '{}'\necho 'codex-cli 0.1.0'",
                codex_seen.display()
            ),
            "",
        );
        let sensitive =
            |name: &str, value: &str| json!([{ "name": name, "value": value, "sensitive": true }]);
        control
            .update_settings(json!({ "patch": { "providerInstances": {
                "antigravity": { "driver": "antigravity", "enabled": true,
                    "config": { "binaryPath": echo },
                    "environment": sensitive("TEST_ACCOUNT_KEY", MARKER) },
                "antigravity-two": { "driver": "antigravity", "enabled": true,
                    "config": { "binaryPath": echo },
                    "environment": sensitive("TEST_ACCOUNT_KEY", "") },
                "antigravity-three": { "driver": "antigravity", "enabled": true,
                    "config": { "binaryPath": refused },
                    "environment": sensitive("TEST_ACCOUNT_KEY", DOTTED) },
                // The version parser drops a leading `v`, so the raw text is what is checked.
                "antigravity-four": { "driver": "antigravity", "enabled": true,
                    "config": { "binaryPath": refused },
                    "environment": sensitive("TEST_ACCOUNT_KEY", "v987.654.321") },
                "antigravity-five": { "driver": "antigravity", "enabled": true,
                    "config": { "binaryPath": agent_echo },
                    "environment": sensitive("TEST_ACCOUNT_KEY", "v876.543.210") },
                "codex": { "driver": "codex", "enabled": true,
                    "config": { "binaryPath": codex },
                    "environment": sensitive("CODEX_KEY", MARKER) }
            } } }))
            .await
            .expect("settings update succeeds");
        wait_for_full_refresh_idle(&control).await;
        let providers = control.providers.read().await.clone();
        let published = serde_json::to_string(&providers).expect("providers JSON");
        assert!(!published.contains(MARKER), "a stored secret was published");
        assert!(
            !published.contains(DOTTED),
            "a stored secret was published as a version"
        );
        let leaked = ["987.654.321", "876.543.210"]
            .into_iter()
            .filter(|bare| published.contains(bare))
            .collect::<Vec<_>>();
        assert!(
            leaked.is_empty(),
            "`v`-prefixed stored secrets were published as versions: {leaked:?}"
        );
        let row = |id: &str| {
            providers
                .iter()
                .find(|row| row["instanceId"] == id)
                .cloned()
                .expect("row")
        };
        let first = row("antigravity");
        assert_eq!(first["auth"]["status"], "authenticated");
        assert!(
            first["version"].is_null() || first["version"] == "1.5.13",
            "{first}"
        );
        let second = row("antigravity-two");
        assert!(
            second["message"]
                .as_str()
                .is_some_and(|message| message.contains("could not be read")),
            "{second}"
        );
        assert_ne!(second["auth"]["status"], "authenticated");
        assert_eq!(
            std::fs::read_to_string(&codex_seen).unwrap_or_default(),
            "",
            "a Codex probe keeps the redacted environment"
        );
    }

    /// After the binary changes, or a probe of the same binary fails, the published row keeps
    /// no sign-in, sign-in message or probed model from an earlier session; a manual refresh
    /// clears them too.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_changed_or_failing_antigravity_cli_keeps_no_earlier_session_reads() {
        let temp = tempfile::tempdir().expect("state directory");
        let sandbox = crate::test_support::TestSandbox::new("antigravity-stale-reads");
        let (control, _) = antigravity_control(&temp, &sandbox).await;
        let signed_in = (json!("authenticated"), Value::Null, vec![json!("alpha")]);
        assert_eq!(antigravity_reads(&control).await, signed_in);

        let bad_version = sandbox.executable_script("agy-bad-version", "exit 3", "");
        let (refused_protocol, _) = provider_inventory::tests::antigravity_acp_peer(
            &sandbox,
            "agy-protocol-2",
            "1.5.13",
            &provider_inventory::tests::antigravity_initialize(2, "1.5.13", true),
            r#""result":{"sessionId":"session-2","models":{"availableModels":[{"modelId":"beta"}]}}"#,
            r#""result":{}"#,
        );
        let (internal_error, _) = provider_inventory::tests::antigravity_acp_fixture(
            &sandbox,
            "agy-internal-error",
            "1.5.13",
            r#""error":{"code":-32000,"message":"Internal error"}"#,
        );
        let (signed_out, _) = provider_inventory::tests::antigravity_acp_fixture(
            &sandbox,
            "agy-signed-out",
            "1.5.13",
            r#""error":{"code":-32000,"message":"Authentication required"}"#,
        );
        for binary in [
            &bad_version,
            &refused_protocol,
            &internal_error,
            &signed_out,
        ] {
            // Each binary follows a signed-out one, so a kept sign-in message would show.
            for binary in [&signed_out, binary] {
                control
                    .update_settings(json!({ "patch": { "providerInstances": { "antigravity": {
                        "driver": "antigravity", "enabled": true,
                        "config": { "binaryPath": binary }
                    } } } }))
                    .await
                    .expect("settings update succeeds");
                wait_for_full_refresh_idle(&control).await;
            }
            let (auth, message, models) = antigravity_reads(&control).await;
            assert!(models.is_empty(), "{binary:?}: {models:?}");
            if binary == &signed_out {
                assert_eq!(auth, "unauthenticated");
            } else {
                assert_ne!(auth, "unauthenticated", "{binary:?}");
                assert_ne!(auth, "authenticated", "{binary:?}");
                assert!(
                    !message
                        .as_str()
                        .is_some_and(|message| message.contains("not signed in")),
                    "{binary:?}: {message}"
                );
            }
        }

        // The same binary path, now failing: a manual refresh clears what it read before.
        let temp = tempfile::tempdir().expect("state directory");
        let sandbox = crate::test_support::TestSandbox::new("antigravity-stale-manual");
        let (control, _) = antigravity_control(&temp, &sandbox).await;
        let binary = control.settings.read().await["providerInstances"]["antigravity"]["config"]
            ["binaryPath"]
            .as_str()
            .expect("binary path")
            .to_owned();
        crate::test_support::executable_fixture::write_executable(
            Path::new(&binary),
            "#!/bin/sh\nexit 3\n",
        );
        control.refresh_providers(&json!({})).await;
        let (auth, _, models) = antigravity_reads(&control).await;
        assert_ne!(auth, "authenticated");
        assert!(models.is_empty(), "{models:?}");
    }

    /// A settings save that leaves Antigravity's settings alone reuses the catalog of a full
    /// probe within the refresh TTL and opens no session; one that changes them probes again.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_unrelated_settings_save_opens_no_antigravity_session() {
        let temp = tempfile::tempdir().expect("state directory");
        let sandbox = crate::test_support::TestSandbox::new("antigravity-unrelated-save");
        let (control, requests) = antigravity_control(&temp, &sandbox).await;
        let catalog = control.providers.read().await.clone();

        control
            .update_settings(json!({ "patch": { "enableAssistantStreaming": true } }))
            .await
            .expect("settings update succeeds");
        wait_for_full_refresh_idle(&control).await;
        assert_eq!(antigravity_sessions(&requests), 1);
        let antigravity = |providers: &[Value]| {
            providers
                .iter()
                .find(|provider| provider["instanceId"] == "antigravity")
                .map(|provider| (provider["auth"].clone(), provider["models"].clone()))
        };
        assert_eq!(
            antigravity(&control.providers.read().await),
            antigravity(&catalog)
        );

        let (_, mut instances) = control.settings_snapshot().await;
        instances["providerInstances"]["antigravity"]["config"]["customModels"] =
            json!(["custom-one"]);
        control
            .update_settings(
                json!({ "patch": { "providerInstances": instances["providerInstances"] } }),
            )
            .await
            .expect("settings update succeeds");
        wait_for_full_refresh_idle(&control).await;
        assert_eq!(antigravity_sessions(&requests), 2);

        // That signed-in read starts a new reuse window.
        control
            .update_settings(json!({ "patch": { "enableAssistantStreaming": false } }))
            .await
            .expect("settings update succeeds");
        wait_for_full_refresh_idle(&control).await;
        assert_eq!(antigravity_sessions(&requests), 2);

        // A disabled instance's window ends: enabled again, it is read afresh.
        for enabled in [false, true] {
            let (_, mut instances) = control.settings_snapshot().await;
            instances["providerInstances"]["antigravity"]["enabled"] = json!(enabled);
            control
                .update_settings(
                    json!({ "patch": { "providerInstances": instances["providerInstances"] } }),
                )
                .await
                .expect("settings update succeeds");
            wait_for_full_refresh_idle(&control).await;
        }
        assert_eq!(antigravity_sessions(&requests), 3);
    }

    /// A signed-out read starts no reuse window: once the user signs in, the next save reads
    /// the session again.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_signed_out_antigravity_read_is_read_again_on_the_next_save() {
        let temp = tempfile::tempdir().expect("state directory");
        let sandbox = crate::test_support::TestSandbox::new("antigravity-signed-out-save");
        let control = scheduler_control(&temp).await;
        let (binary, requests) = provider_inventory::tests::antigravity_acp_fixture(
            &sandbox,
            "agy-signed-out-save",
            "1.5.13",
            r#""error":{"code":-32000,"message":"Authentication required"}"#,
        );
        control
            .update_settings(json!({ "patch": { "providerInstances": {
                "antigravity": { "driver": "antigravity", "enabled": true, "config": { "binaryPath": binary } }
            } } }))
            .await
            .expect("settings update succeeds");
        wait_for_full_refresh_idle(&control).await;
        assert_eq!(antigravity_sessions(&requests), 1);
        control
            .update_settings(json!({ "patch": { "enableAssistantStreaming": true } }))
            .await
            .expect("settings update succeeds");
        wait_for_full_refresh_idle(&control).await;
        assert_eq!(antigravity_sessions(&requests), 2);
    }

    /// A signed-in session that listed no model starts no reuse window either: the next save
    /// reads the session again.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_antigravity_read_without_models_is_read_again_on_the_next_save() {
        let temp = tempfile::tempdir().expect("state directory");
        let sandbox = crate::test_support::TestSandbox::new("antigravity-no-models-save");
        let control = scheduler_control(&temp).await;
        let (binary, requests) = provider_inventory::tests::antigravity_acp_fixture(
            &sandbox,
            "agy-no-models-save",
            "1.5.13",
            r#""result":{"sessionId":"session-1"}"#,
        );
        control
            .update_settings(json!({ "patch": { "providerInstances": {
                "antigravity": { "driver": "antigravity", "enabled": true, "config": { "binaryPath": binary } }
            } } }))
            .await
            .expect("settings update succeeds");
        wait_for_full_refresh_idle(&control).await;
        assert_eq!(antigravity_sessions(&requests), 1);
        control
            .update_settings(json!({ "patch": { "enableAssistantStreaming": true } }))
            .await
            .expect("settings update succeeds");
        wait_for_full_refresh_idle(&control).await;
        assert_eq!(antigravity_sessions(&requests), 2);
    }

    /// Cursor has no catalog reuse window, as before Antigravity: every full refresh reads its
    /// model list (and its workspace skills, commands and agents) again.
    #[cfg(unix)]
    #[tokio::test]
    async fn every_full_refresh_reads_cursor_models_again() {
        let temp = tempfile::tempdir().expect("state directory");
        let sandbox = crate::test_support::TestSandbox::new("cursor-no-reuse");
        let control = scheduler_control(&temp).await;
        let binary = sandbox.path("cursor-agent-fixture");
        let requests = sandbox.path("cursor-agent-fixture.requests");
        crate::test_support::executable_fixture::write_executable(
            &binary,
            format!(
                r#"#!/bin/sh
case "$1" in --version) echo 2026.11.01; exit 0 ;; about) echo "Logged in"; exit 0 ;; esac
while IFS= read -r request; do
  printf '%s\n' "$request" >> '{requests}'
  id=$(printf '%s' "$request" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  printf '{{"jsonrpc":"2.0","id":%s,"result":{{}}}}\n' "$id"
done
"#,
                requests = requests.display(),
            ),
        );
        let model_reads = || {
            provider_inventory::tests::antigravity_requests(&requests)
                .iter()
                .filter(|request| request["method"] == "cursor/list_available_models")
                .count()
        };
        control
            .update_settings(json!({ "patch": { "providerInstances": {
                "cursor": { "driver": "cursor", "enabled": true, "config": { "binaryPath": binary } }
            } } }))
            .await
            .expect("settings update succeeds");
        wait_for_full_refresh_idle(&control).await;
        let first = model_reads();
        assert!(first >= 1, "the enabling save reads Cursor's models");
        control
            .update_settings(json!({ "patch": { "enableAssistantStreaming": true } }))
            .await
            .expect("settings update succeeds");
        wait_for_full_refresh_idle(&control).await;
        assert_eq!(model_reads(), first + 1);
    }

    /// A probe that read the instance's version tells whether its chats report context usage
    /// (an OpenCode CLI's version does), even when its catalogs could not be read, so a CLI
    /// downgraded to OpenCode 1 stops advertising it. One that read no version (a Server URL's
    /// quick probe) keeps the last answer.
    #[test]
    fn only_a_probe_that_read_no_version_keeps_the_context_usage_capability() {
        let current = json!({
            "instanceId": "opencode",
            "driver": "opencode",
            "status": "ready",
            "version": "opencode v2.0.29",
            "supportsContextWindowUsage": true
        });
        for (version, rich_metadata) in [
            (
                json!("opencode v1.19.4"),
                provider_inventory::RichMetadataOutcome::NotRequested,
            ),
            (
                json!("opencode v1.19.4"),
                provider_inventory::RichMetadataOutcome::Failed,
            ),
            (
                Value::Null,
                provider_inventory::RichMetadataOutcome::NotRequested,
            ),
        ] {
            let read_version = !version.is_null();
            let refreshed = provider_inventory::ProviderProbeResult {
                snapshot: json!({
                    "instanceId": "opencode",
                    "driver": "opencode",
                    "status": "ready",
                    "version": version,
                }),
                rich_metadata,
                models_authoritative: false,
                ..Default::default()
            };
            let merged = merge_provider_snapshot(Some(&current), refreshed);
            assert_eq!(
                merged.get("supportsContextWindowUsage").cloned(),
                (!read_version).then_some(json!(true)),
                "{rich_metadata:?}, version read: {read_version}"
            );
        }
    }

    async fn publish_inventory_for_test(
        control: &NativeServerControl,
        snapshots: Vec<Value>,
        partial: bool,
    ) {
        let (generation, settings) = control.settings_snapshot().await;
        let sequence = control.begin_provider_probe();
        control
            .publish_provider_snapshots_if_current(
                snapshots
                    .into_iter()
                    .map(|snapshot| provider_inventory::ProviderProbeResult {
                        snapshot,
                        rich_metadata: provider_inventory::RichMetadataOutcome::Succeeded,
                        models_authoritative: true,
                        ..Default::default()
                    })
                    .collect(),
                partial,
                generation,
                &settings,
                sequence,
                ProviderSnapshotPublication::IfChanged,
            )
            .await
            .expect("current probe is accepted");
    }

    #[tokio::test]
    async fn provider_statuses_ignore_probe_timestamps_but_store_them() {
        let mut unexpected_publications = Vec::new();
        for partial in [false, true] {
            let temp = tempfile::tempdir().expect("state directory");
            let control = scheduler_control(&temp).await;
            let mut snapshot = control.providers.read().await[0].clone();
            snapshot["checkedAt"] = json!("2026-09-26T10:00:00Z");
            snapshot["models"] = json!([{ "slug": "initial-model" }]);
            snapshot["versionAdvisory"] = json!({
                "status": "unknown",
                "currentVersion": null,
                "latestVersion": null,
                "updateCommand": null,
                "canUpdate": false,
                "checkedAt": "2026-09-26T10:00:00Z",
                "message": null
            });
            let mut events = control.config_events.subscribe();
            publish_inventory_for_test(&control, vec![snapshot.clone()], partial).await;
            assert_eq!(
                events.try_recv().expect("initial inventory")["type"],
                "providerStatuses"
            );

            for path in PROVIDER_PROBE_TIMESTAMP_PATHS {
                let pointer = format!("/{}", path.join("/"));
                *snapshot.pointer_mut(&pointer).expect("probe timestamp") =
                    json!("2026-09-26T11:00:00Z");
                publish_inventory_for_test(&control, vec![snapshot.clone()], partial).await;
                let config = control.config_snapshot().await;
                let stored = config["providers"]
                    .as_array()
                    .expect("provider snapshot")
                    .iter()
                    .find(|provider| provider["instanceId"] == snapshot["instanceId"])
                    .expect("refreshed provider");
                assert_eq!(
                    stored.pointer(&pointer),
                    Some(&json!("2026-09-26T11:00:00Z"))
                );
                while let Ok(event) = events.try_recv() {
                    assert_eq!(event["type"], "providerStatuses");
                    unexpected_publications.push((partial, pointer.clone()));
                }
            }
        }
        assert!(
            unexpected_publications.is_empty(),
            "timestamp-only refreshes published providerStatuses: {unexpected_publications:?}"
        );
    }

    #[tokio::test]
    async fn provider_statuses_publish_once_for_model_and_skill_changes() {
        for partial in [false, true] {
            let temp = tempfile::tempdir().expect("state directory");
            let control = scheduler_control(&temp).await;
            let mut snapshot = control.providers.read().await[0].clone();
            snapshot["models"] = json!([{ "slug": "initial-model" }]);
            let mut events = control.config_events.subscribe();
            publish_inventory_for_test(&control, vec![snapshot.clone()], partial).await;
            events.try_recv().expect("initial inventory");

            for (field, value) in [
                ("models", json!([{ "slug": "new-model" }])),
                ("skills", json!([{ "name": "new-skill" }])),
            ] {
                snapshot[field] = value.clone();
                publish_inventory_for_test(&control, vec![snapshot.clone()], partial).await;
                let event = events.try_recv().expect("changed inventory publishes");
                assert_eq!(event["type"], "providerStatuses");
                let published = event["payload"]["providers"]
                    .as_array()
                    .expect("provider statuses")
                    .iter()
                    .find(|provider| provider["instanceId"] == snapshot["instanceId"])
                    .expect("changed provider");
                assert_eq!(published[field], value);
                assert!(matches!(
                    events.try_recv(),
                    Err(broadcast::error::TryRecvError::Empty)
                ));

                publish_inventory_for_test(&control, vec![snapshot.clone()], partial).await;
                assert!(
                    matches!(
                        events.try_recv(),
                        Err(broadcast::error::TryRecvError::Empty)
                    ),
                    "an unchanged {field} inventory must not publish again (partial={partial})"
                );
            }
        }
    }

    #[tokio::test]
    async fn provider_statuses_publish_only_changed_update_state() {
        let temp = tempfile::tempdir().expect("state directory");
        let control = scheduler_control(&temp).await;
        let (generation, settings) = control.settings_snapshot().await;
        let target = provider_inventory::maintenance_target(&settings, "cursor", Some("cursor"))
            .expect("configured Cursor target");
        let reservation = control
            .provider_maintenance
            .reserve_target(&target, generation)
            .expect("reserve provider update");
        let mut events = control.config_events.subscribe();

        for (status, finished_at) in [
            ("running", None),
            ("succeeded", Some("2026-09-26T11:00:00Z")),
        ] {
            let state = provider_update_state(
                status,
                Some("2026-09-26T10:00:00Z"),
                finished_at,
                "Provider update",
                None,
            );
            for first_publication in [true, false] {
                let (_, retained) = control
                    .publish_provider_update_state(&target, reservation.token(), state.clone())
                    .await;
                assert!(retained);
                if first_publication {
                    let event = events.try_recv().expect("changed update state publishes");
                    assert_eq!(event["type"], "providerStatuses");
                    let cursor = event["payload"]["providers"]
                        .as_array()
                        .expect("provider statuses")
                        .iter()
                        .find(|provider| provider["instanceId"] == "cursor")
                        .expect("Cursor status");
                    assert_eq!(cursor["updateState"]["status"], status);
                }
                assert!(
                    matches!(
                        events.try_recv(),
                        Err(broadcast::error::TryRecvError::Empty)
                    ),
                    "unchanged update state must not publish providerStatuses"
                );
            }
        }
    }

    #[test]
    fn authoritative_models_survive_a_failed_capabilities_probe() {
        let current = json!({
            "instanceId": "claudeAgent",
            "driver": "claudeAgent",
            "models": [{ "slug": "claude-too-new" }],
            "slashCommands": [{ "name": "old-command" }],
            "skills": [{ "name": "old-skill" }],
            "agents": [{ "name": "old-agent" }]
        });
        let refreshed = provider_inventory::ProviderProbeResult {
            snapshot: json!({
                "instanceId": "claudeAgent",
                "driver": "claudeAgent",
                "models": [{ "slug": "claude-supported" }],
                "slashCommands": [],
                "skills": [],
                "agents": []
            }),
            rich_metadata: provider_inventory::RichMetadataOutcome::Failed,
            models_authoritative: true,
            ..Default::default()
        };

        let merged = merge_provider_snapshot(Some(&current), refreshed);

        assert_eq!(merged["models"], json!([{ "slug": "claude-supported" }]));
        assert_eq!(merged["slashCommands"], current["slashCommands"]);
        assert_eq!(merged["skills"], current["skills"]);
        assert_eq!(merged["agents"], current["agents"]);
    }

    #[test]
    fn disabled_replacement_does_not_retain_metadata_from_another_driver() {
        let current = json!({
            "instanceId": "shared",
            "driver": "codex",
            "enabled": true,
            "models": [{ "slug": "gpt-rich" }],
            "slashCommands": [{ "name": "goal" }],
            "skills": [{ "name": "review" }],
            "agents": [{ "name": "builder" }]
        });
        let replacement = provider_inventory::ProviderProbeResult {
            snapshot: json!({
                "instanceId": "shared",
                "driver": "claudeAgent",
                "enabled": false,
                "models": [{ "slug": "claude-disabled" }],
                "slashCommands": [{ "name": "loop" }],
                "skills": [],
                "agents": []
            }),
            rich_metadata: provider_inventory::RichMetadataOutcome::NotRequested,
            models_authoritative: false,
            ..Default::default()
        };

        let merged = merge_provider_snapshot(Some(&current), replacement);

        assert_eq!(merged["driver"], "claudeAgent");
        assert_eq!(merged["enabled"], false);
        assert_eq!(merged["models"], json!([{ "slug": "claude-disabled" }]));
        assert_eq!(merged["slashCommands"], json!([{ "name": "loop" }]));
        assert_eq!(merged["skills"], json!([]));
        assert_eq!(merged["agents"], json!([]));
    }

    #[test]
    fn successful_rich_probe_can_authoritatively_clear_metadata() {
        let current = json!({
            "instanceId": "codex",
            "models": [{ "slug": "retired" }],
            "slashCommands": [{ "name": "old" }],
            "skills": [{ "name": "old" }],
            "agents": [{ "name": "old" }]
        });
        let merged = merge_provider_snapshot(
            Some(&current),
            provider_inventory::ProviderProbeResult {
                snapshot: json!({
                    "instanceId": "codex",
                    "models": [],
                    "slashCommands": [],
                    "skills": [],
                    "agents": []
                }),
                rich_metadata: provider_inventory::RichMetadataOutcome::Succeeded,
                models_authoritative: true,
                ..Default::default()
            },
        );

        assert_eq!(merged["models"], json!([]));
        assert_eq!(merged["skills"], json!([]));
        assert_eq!(merged["agents"], json!([]));
    }

    #[tokio::test]
    async fn partial_builtin_provider_settings_agree_with_runtime_reader() {
        let temp = tempfile::tempdir().expect("state directory");
        // This helper writes only binaryPath for each legacy provider and pins
        // every probed instance to an absent executable.
        let control = scheduler_control(&temp).await;
        let runtime =
            crate::server_settings::ProviderSettingsStore::new(control.config.state_dir())
                .get()
                .await
                .expect("runtime settings");
        let runtime = serde_json::to_value(runtime.providers).expect("runtime providers");
        let snapshot = control.config_snapshot().await;
        let mut actual = Vec::new();
        let mut expected = Vec::new();
        for driver in crate::test_support::hermetic_providers::BUILTIN_PROVIDER_DRIVERS {
            actual.push((
                *driver,
                snapshot["settings"]["providers"][driver]["enabled"].clone(),
            ));
            expected.push((*driver, runtime[driver]["enabled"].clone()));
            assert_eq!(
                snapshot["settings"]["providers"][driver]["binaryPath"],
                runtime[driver]["binaryPath"],
                "{driver}"
            );
        }
        assert_eq!(actual, expected);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn absent_settings_file_defaults_agree_with_runtime_reader() {
        use crate::test_support::{reexec, run_on_current_thread};

        const TEST: &str =
            "production::control::tests::absent_settings_file_defaults_agree_with_runtime_reader";
        if let Some(child) = reexec::enter(TEST, "isolated-provider-path") {
            run_on_current_thread(async {
                let temp = tempfile::tempdir().expect("state directory");
                let config = running_test_config(temp.path());
                let state_dir = config.state_dir();
                assert!(!state_dir.join("settings.json").exists());
                let control = NativeServerControl::new(config, json!({"policy": "test"})).await;
                let runtime = crate::server_settings::ProviderSettingsStore::new(&state_dir)
                    .get()
                    .await
                    .expect("runtime defaults");
                let runtime = serde_json::to_value(runtime.providers).expect("runtime providers");
                let snapshot = control.config_snapshot().await;
                for driver in crate::test_support::hermetic_providers::BUILTIN_PROVIDER_DRIVERS {
                    assert_eq!(
                        snapshot["settings"]["providers"][driver]["enabled"],
                        runtime[driver]["enabled"],
                        "{driver}"
                    );
                    assert_eq!(
                        snapshot["settings"]["providers"][driver]["binaryPath"],
                        runtime[driver]["binaryPath"],
                        "{driver}"
                    );
                }
                assert!(
                    snapshot["providers"]
                        .as_array()
                        .expect("inventory")
                        .iter()
                        .all(|provider| provider["installed"] == false)
                );
                assert!(!state_dir.join("settings.json").exists());
            });
            child.complete();
            return;
        }

        // With no file there is nowhere to pin executables in settings. Isolate
        // PATH and HOME in an exact-test child, leaving parallel tests untouched.
        let sandbox = tempfile::tempdir().expect("provider lookup sandbox");
        reexec::run(TEST, "isolated-provider-path", None, |command| {
            command
                .current_dir(sandbox.path())
                .env("PATH", sandbox.path())
                .env("HOME", sandbox.path())
                .env("USERPROFILE", sandbox.path())
                .env("CLAUDE_CONFIG_DIR", sandbox.path())
                .env("XDG_CONFIG_HOME", sandbox.path());
        });
    }

    #[test]
    fn builtin_provider_defaults_enable_cursor_with_cursor_agent() {
        let mut settings = json!({});
        apply_settings_defaults(&mut settings);
        assert_eq!(
            settings["providers"],
            crate::server_settings::built_in_provider_defaults()
        );
        assert_eq!(settings["providers"]["cursor"]["enabled"], true);
        assert_eq!(
            settings["providers"]["cursor"]["binaryPath"],
            "cursor-agent"
        );
    }

    #[test]
    fn provider_session_defaults_are_defaulted_and_replaced_as_a_whole() {
        let mut settings = json!({
            "providers": {
                "codex": {
                    "enabled": false,
                    "binaryPath": "/opt/bin/codex"
                }
            },
            "providerInstances": {
                "work": {
                    "driver": "codex",
                    "displayName": "Work"
                }
            }
        });

        apply_settings_defaults(&mut settings);
        assert_eq!(settings["providerSessionDefaults"], json!({}));
        let providers = settings["providers"].clone();
        let provider_instances = settings["providerInstances"].clone();

        apply_settings_patch(
            &mut settings,
            json!({
                "providerSessionDefaults": {
                    "codex": {
                        "model": "gpt-5.4",
                        "options": [{"id": "reasoningEffort", "value": "medium"}]
                    },
                    "claudeAgent": {
                        "model": "claude-sonnet-4-6"
                    }
                }
            }),
        );
        assert_eq!(
            settings["providerSessionDefaults"],
            json!({
                "codex": {
                    "model": "gpt-5.4",
                    "options": [{"id": "reasoningEffort", "value": "medium"}]
                },
                "claudeAgent": {
                    "model": "claude-sonnet-4-6"
                }
            })
        );
        assert_eq!(settings["providers"], providers);
        assert_eq!(settings["providerInstances"], provider_instances);

        apply_settings_patch(
            &mut settings,
            json!({
                "providerSessionDefaults": {
                    "codex": {
                        "model": "gpt-5.4-mini",
                        "options": [{"id": "fastMode", "value": true}]
                    }
                }
            }),
        );
        assert_eq!(
            settings["providerSessionDefaults"],
            json!({
                "codex": {
                    "model": "gpt-5.4-mini",
                    "options": [{"id": "fastMode", "value": true}]
                }
            })
        );
        assert_eq!(settings["providers"], providers);
        assert_eq!(settings["providerInstances"], provider_instances);

        apply_settings_patch(&mut settings, json!({"observability":{"legacy":true}}));
        apply_settings_defaults(&mut settings);
        assert!(settings.get("observability").is_none());
    }

    #[tokio::test]
    async fn server_settings_expose_terminal_webgl_default_and_patch() {
        let temp = tempfile::tempdir().expect("state directory");
        let mut config = ServerConfig::new(temp.path());
        config.environment_id = "environment-webgl".to_owned();
        hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
        let control = NativeServerControl::new(config, json!({"policy": "test"})).await;

        let settings = control
            .call("server.getSettings", json!({}), CancellationToken::new())
            .await
            .expect("settings");
        assert_eq!(settings["terminal"]["webglEnabled"], true);

        let updated = control
            .update_settings(json!({ "patch": { "terminal": { "webglEnabled": false } } }))
            .await
            .expect("patch applies");
        assert_eq!(updated["terminal"]["webglEnabled"], false);
        // The unrelated hermetic setting survives the terminal patch.
        assert_eq!(updated["enableProviderUpdateChecks"], false);
    }

    #[tokio::test]
    async fn concurrent_settings_updates_preserve_every_committed_patch() {
        let temp = tempfile::tempdir().expect("state directory");
        let mut config = ServerConfig::new(temp.path());
        config.environment_id = "environment-concurrent-settings".to_owned();
        hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
        let control = NativeServerControl::new(config, json!({"policy": "test"})).await;
        control.install_settings_update_barrier(24).await;

        let updates = (0..24)
            .map(|index| {
                let control = control.clone();
                tokio::spawn(async move {
                    control
                        .update_settings(json!({
                            "patch": {
                                "concurrentUpdates": {
                                    format!("update-{index}"): true
                                },
                                "providerInstances": {
                                    "concurrency-test": {
                                        "driver": "codex",
                                        "environment": [{
                                            "name": "TOKEN",
                                            "value": format!("secret-{index}"),
                                            "sensitive": true
                                        }]
                                    }
                                }
                            }
                        }))
                        .await
                })
            })
            .collect::<Vec<_>>();
        for update in updates {
            update
                .await
                .expect("settings task joins")
                .expect("settings update succeeds");
        }

        let settings = control
            .call("server.getSettings", json!({}), CancellationToken::new())
            .await
            .expect("settings remain readable");
        for index in 0..24 {
            assert_eq!(
                settings["concurrentUpdates"][format!("update-{index}")],
                true
            );
        }
        let persisted = read_json::<Value>(control.settings_path.clone())
            .await
            .expect("settings file reads")
            .expect("settings file exists");
        assert_eq!(
            persisted["concurrentUpdates"],
            settings["concurrentUpdates"]
        );
    }

    #[tokio::test]
    async fn older_probe_completion_cannot_overwrite_newer_same_generation_snapshot() {
        let temp = tempfile::tempdir().expect("state directory");
        let mut config = ServerConfig::new(temp.path());
        config.environment_id = "environment-provider-probe-order".to_owned();
        let settings_path = config.state_dir().join("settings.json");
        tokio::fs::create_dir_all(config.state_dir())
            .await
            .expect("state directory exists");
        tokio::fs::write(
            settings_path,
            br#"{
                "providers": {
                    "codex": {"enabled": false},
                    "claudeAgent": {"enabled": false},
                    "cursor": {"enabled": false},
                    "grok": {"enabled": false},
                    "opencode": {"enabled": false},
                    "antigravity": {"enabled": false}
                }
            }"#,
        )
        .await
        .expect("disabled provider fixture");
        hermetic_providers::ensure_hermetic_settings(&config.state_dir());
        let control = NativeServerControl::new(config, json!({"policy": "test"})).await;
        let (generation, settings) = control.settings_snapshot().await;

        let older_sequence = control.begin_provider_probe();
        let newer_sequence = control.begin_provider_probe();
        let older_release = Arc::new(Notify::new());
        let older_entered = Arc::new(Notify::new());
        let older_completion = {
            let control = control.clone();
            let settings = settings.clone();
            let older_release = older_release.clone();
            let older_entered = older_entered.clone();
            tokio::spawn(async move {
                older_entered.notify_one();
                older_release.notified().await;
                control
                    .publish_provider_snapshots_if_current(
                        vec![provider_inventory::ProviderProbeResult {
                            snapshot: json!({
                                "instanceId": "codex",
                                "driver": "codex",
                                "checkedAt": "older-completion",
                                "models": [],
                                "slashCommands": [],
                                "skills": [],
                                "agents": []
                            }),
                            rich_metadata: provider_inventory::RichMetadataOutcome::Succeeded,
                            models_authoritative: true,
                            ..Default::default()
                        }],
                        false,
                        generation,
                        &settings,
                        older_sequence,
                        ProviderSnapshotPublication::IfChanged,
                    )
                    .await
            })
        };
        older_entered.notified().await;

        control
            .publish_provider_snapshots_if_current(
                vec![provider_inventory::ProviderProbeResult {
                    snapshot: json!({
                        "instanceId": "codex",
                        "driver": "codex",
                        "checkedAt": "newer-completion",
                        "models": [],
                        "slashCommands": [],
                        "skills": [],
                        "agents": []
                    }),
                    rich_metadata: provider_inventory::RichMetadataOutcome::Succeeded,
                    models_authoritative: true,
                    ..Default::default()
                }],
                false,
                generation,
                &settings,
                newer_sequence,
                ProviderSnapshotPublication::IfChanged,
            )
            .await
            .expect("newer probe publishes");
        older_release.notify_one();

        assert!(
            older_completion
                .await
                .expect("older completion joins")
                .is_none(),
            "older probe request must not publish after a newer request"
        );
        assert_eq!(
            control.providers.read().await[0]["checkedAt"],
            "newer-completion"
        );
    }

    #[tokio::test]
    async fn concurrent_settings_stream_discards_stale_provider_probes_in_commit_order() {
        let temp = tempfile::tempdir().expect("state directory");
        let mut config = running_test_config(temp.path());
        config.environment_id = "environment-concurrent-stream".to_owned();
        let settings_path = config.state_dir().join("settings.json");
        tokio::fs::create_dir_all(config.state_dir())
            .await
            .expect("state directory exists");
        tokio::fs::write(
            &settings_path,
            br#"{
                "providers": {
                    "codex": {"enabled": false},
                    "claudeAgent": {"enabled": false},
                    "cursor": {"enabled": false},
                    "grok": {"enabled": false},
                    "opencode": {"enabled": false},
                    "antigravity": {"enabled": false}
                }
            }"#,
        )
        .await
        .expect("disabled provider fixture");
        hermetic_providers::ensure_hermetic_settings(&config.state_dir());
        let control = NativeServerControl::new(config, json!({"policy": "test"})).await;

        let initial_full_probe = control.install_next_full_provider_probe_pause().await;
        let cancellation = CancellationToken::new();
        let mut stream = control.subscribe("subscribeServerConfig", cancellation.clone());
        let snapshot = stream
            .recv()
            .await
            .expect("config stream")
            .expect("snapshot batch");
        assert_eq!(snapshot[0]["type"], "snapshot");
        initial_full_probe.wait_until_entered().await;

        let stale_quick_probe = control.install_next_quick_provider_probe_pause().await;
        let stale_control = control.clone();
        let stale_binary = missing_provider_executable(&temp);
        let stale_update = tokio::spawn(async move {
            stale_control
                .update_settings(json!({
                    "patch": {
                        "streamCommit": "first",
                        "providerInstances": {
                            "stale_instance": {
                                "driver": "codex",
                                "enabled": false,
                                "config": {"binaryPath": stale_binary}
                            }
                        }
                    }
                }))
                .await
        });
        stale_quick_probe.wait_until_entered().await;

        control
            .update_settings(json!({
                "patch": {
                    "streamCommit": "second",
                    "providerInstances": {
                        "current_instance": {
                            "driver": "codex",
                            "enabled": false,
                            "config": {"binaryPath": missing_provider_executable(&temp)}
                        }
                    }
                }
            }))
            .await
            .expect("current update succeeds");
        stale_quick_probe.release();
        stale_update
            .await
            .expect("stale update joins")
            .expect("stale update committed before it was delayed");
        initial_full_probe.release();

        tokio::time::timeout(tokio::time::Duration::from_secs(5), async {
            while control
                .full_provider_refresh_running
                .load(Ordering::Acquire)
            {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("full provider refresh completes");

        let mut events = Vec::new();
        while let Ok(Some(batch)) =
            tokio::time::timeout(tokio::time::Duration::from_millis(50), stream.recv()).await
        {
            events.extend(batch.expect("config event batch"));
        }
        cancellation.cancel();

        let settings_events = events
            .iter()
            .filter(|event| event["type"] == "settingsUpdated")
            .collect::<Vec<_>>();
        assert_eq!(
            settings_events
                .iter()
                .map(|event| event["payload"]["settings"]["streamCommit"].as_str())
                .collect::<Vec<_>>(),
            vec![Some("first"), Some("second")]
        );
        let final_settings_index = events
            .iter()
            .rposition(|event| event["type"] == "settingsUpdated")
            .expect("final settings event");
        for event in events.iter().skip(final_settings_index + 1) {
            if event["type"] == "providerStatuses" {
                let providers = event["payload"]["providers"]
                    .as_array()
                    .expect("provider status payload");
                assert!(
                    providers
                        .iter()
                        .all(|provider| provider["instanceId"] != "stale_instance"),
                    "stale provider probe was published after the final settings event"
                );
            }
        }

        let memory_settings = control.settings.read().await.clone();
        let memory_providers = control.providers.read().await.clone();
        let persisted_settings = read_json::<Value>(&settings_path)
            .await
            .expect("settings file reads")
            .expect("settings file exists");
        assert_eq!(memory_settings, persisted_settings);
        assert_eq!(
            settings_events.last().expect("last settings event")["payload"]["settings"],
            memory_settings
        );
        let published_providers = events
            .iter()
            .rev()
            .find(|event| event["type"] == "providerStatuses")
            .expect("last provider event")["payload"]["providers"]
            .as_array()
            .expect("published providers")
            .clone();
        // A final refresh may store newer timestamps without another event.
        assert_eq!(published_providers.len(), memory_providers.len());
        assert!(
            published_providers
                .iter()
                .zip(&memory_providers)
                .all(|(published, stored)| provider_snapshot_content_eq(published, stored))
        );
    }

    #[tokio::test]
    async fn malformed_settings_surface_structured_errors_and_refuse_mutation() {
        #[cfg(feature = "hermetic-test-guard")]
        if crate::test_support::reexec_without_provider_path(
            "production::control::tests::malformed_settings_surface_structured_errors_and_refuse_mutation",
        ) {
            return;
        }
        let temp = tempfile::tempdir().expect("state directory");
        let config = ServerConfig::new(temp.path());
        let settings_path = config.state_dir().join("settings.json");
        tokio::fs::create_dir_all(config.state_dir())
            .await
            .expect("state directory exists");
        tokio::fs::write(&settings_path, b"{not-json")
            .await
            .expect("malformed settings fixture");
        let control = NativeServerControl::new(config, json!({"policy": "test"})).await;

        let read_error = control
            .call("server.getSettings", json!({}), CancellationToken::new())
            .await
            .expect_err("malformed settings are not presented as defaults");
        assert_eq!(read_error["_tag"], "ServerSettingsError");
        assert_eq!(read_error["operation"], "read-file");
        assert_eq!(
            control
                .call("server.getConfig", json!({}), CancellationToken::new())
                .await
                .expect_err("malformed settings reject config reads"),
            read_error
        );
        let mut config_stream =
            control.subscribe("subscribeServerConfig", CancellationToken::new());
        assert_eq!(
            config_stream
                .recv()
                .await
                .expect("config stream reports its load failure")
                .expect_err("malformed settings reject config subscriptions"),
            read_error
        );

        let update_error = control
            .update_settings(json!({"patch":{"enableAssistantStreaming":true}}))
            .await
            .expect_err("malformed settings refuse mutation");
        assert_eq!(update_error, read_error);
        assert_eq!(
            tokio::fs::read(&settings_path)
                .await
                .expect("malformed file remains readable"),
            b"{not-json"
        );
    }

    #[tokio::test]
    async fn schema_invalid_settings_surface_structured_errors_and_preserve_original_bytes() {
        #[cfg(feature = "hermetic-test-guard")]
        if crate::test_support::reexec_without_provider_path(
            "production::control::tests::schema_invalid_settings_surface_structured_errors_and_preserve_original_bytes",
        ) {
            return;
        }
        let cases = [
            ("top-level array", br#"[]"#.as_slice()),
            (
                "provider defaults array",
                br#"{"providerSessionDefaults":[]}"#.as_slice(),
            ),
            (
                "provider default model",
                br#"{"providerSessionDefaults":{"codex":{"model":42}}}"#.as_slice(),
            ),
            (
                "provider default option",
                br#"{"providerSessionDefaults":{"codex":{"model":"gpt-5.4","options":[{"id":"reasoningEffort","value":1}]}}}"#
                    .as_slice(),
            ),
            ("providers array", br#"{"providers":[]}"#.as_slice()),
            (
                "provider instances array",
                br#"{"providerInstances":[]}"#.as_slice(),
            ),
            (
                "provider instance null display name",
                br#"{"providerInstances":{"codex":{"driver":"codex","displayName":null}}}"#
                    .as_slice(),
            ),
            (
                "provider instance null accent color",
                br#"{"providerInstances":{"codex":{"driver":"codex","accentColor":null}}}"#
                    .as_slice(),
            ),
            (
                "model selection shape",
                br#"{"textGenerationModelSelection":{"instanceId":"codex","model":[]}}"#
                    .as_slice(),
            ),
            (
                "terminal shape",
                br#"{"terminal":{"webglEnabled":"yes"}}"#.as_slice(),
            ),
        ];

        for (name, original) in cases {
            let temp = tempfile::tempdir().expect("state directory");
            let mut config = ServerConfig::new(temp.path());
            config.environment_id = format!("environment-invalid-{name}");
            let settings_path = config.state_dir().join("settings.json");
            tokio::fs::create_dir_all(config.state_dir())
                .await
                .expect("state directory exists");
            tokio::fs::write(&settings_path, original)
                .await
                .expect("schema-invalid settings fixture");
            let control = NativeServerControl::new(config, json!({"policy": "test"})).await;

            let read_error = control
                .call("server.getSettings", json!({}), CancellationToken::new())
                .await
                .expect_err(name);
            assert_eq!(read_error["_tag"], "ServerSettingsError", "{name}");
            assert_eq!(read_error["operation"], "normalize", "{name}");
            assert_eq!(
                control
                    .call("server.getConfig", json!({}), CancellationToken::new())
                    .await
                    .expect_err(name),
                read_error,
                "{name}"
            );
            let mut config_stream =
                control.subscribe("subscribeServerConfig", CancellationToken::new());
            assert_eq!(
                config_stream
                    .recv()
                    .await
                    .expect("config stream reports its load failure")
                    .expect_err(name),
                read_error,
                "{name}"
            );
            assert_eq!(
                control
                    .update_settings(json!({"patch":{"enableAssistantStreaming":true}}))
                    .await
                    .expect_err(name),
                read_error,
                "{name}"
            );
            assert_eq!(
                tokio::fs::read(&settings_path)
                    .await
                    .expect("schema-invalid file remains readable"),
                original,
                "{name}"
            );
        }
    }

    #[tokio::test]
    async fn invalid_settings_patch_is_transactional_and_publishes_no_events() {
        #[cfg(feature = "hermetic-test-guard")]
        if crate::test_support::reexec_without_provider_path(
            "production::control::tests::invalid_settings_patch_is_transactional_and_publishes_no_events",
        ) {
            return;
        }
        let temp = tempfile::tempdir().expect("state directory");
        let config = ServerConfig::new(temp.path());
        let settings_path = config.state_dir().join("settings.json");
        tokio::fs::create_dir_all(config.state_dir())
            .await
            .expect("state directory exists");
        let original = br#"{"enableAssistantStreaming":false}"#;
        tokio::fs::write(&settings_path, original)
            .await
            .expect("valid settings fixture");
        let control = NativeServerControl::new(config, json!({"policy": "test"})).await;
        let before = control.settings.read().await.clone();
        let mut events = control.config_events.subscribe();

        let error = control
            .update_settings(json!({"patch":{"terminal":{"webglEnabled":"yes"}}}))
            .await
            .expect_err("invalid patch is rejected");

        assert_eq!(error["_tag"], "ServerSettingsError");
        assert_eq!(error["operation"], "normalize");
        assert_eq!(*control.settings.read().await, before);
        assert_eq!(
            tokio::fs::read(&settings_path)
                .await
                .expect("settings file remains readable"),
            original
        );
        assert!(
            tokio::time::timeout(tokio::time::Duration::from_millis(50), events.recv())
                .await
                .is_err(),
            "invalid update must not publish settings or provider events"
        );
    }

    #[test]
    fn duplicate_case_insensitive_provider_environment_names_are_rejected() {
        let settings = json!({
            "providerInstances": {
                "codex-work": {
                    "driver": "codex",
                    "environment": [
                        { "name": "PATH", "value": "/first" },
                        { "name": "Path", "value": "/second" }
                    ]
                }
            }
        });

        assert_eq!(
            validate_settings_document(&settings).unwrap_err(),
            "providerInstances.codex-work.environment[1].name duplicates PATH"
        );
    }

    #[tokio::test]
    async fn settings_validation_accepts_fractional_fetch_intervals() {
        let temp = tempfile::tempdir().expect("state directory");
        let config = ServerConfig::new(temp.path());
        tokio::fs::create_dir_all(config.state_dir())
            .await
            .expect("state directory exists");
        hermetic_providers::write_hermetic_settings(
            &config.state_dir(),
            json!({"automaticGitFetchInterval": 0.1}),
        );
        let control = NativeServerControl::new(config, json!({"policy": "test"})).await;

        let settings = control
            .call("server.getSettings", json!({}), CancellationToken::new())
            .await
            .expect("fractional millisecond interval is contract-valid");

        assert_eq!(settings["automaticGitFetchInterval"], json!(0.1));
    }

    #[tokio::test]
    async fn a_write_that_owns_one_session_default_keeps_another_windows_save() {
        let temp = tempfile::tempdir().expect("state directory");
        let control = scheduler_control(&temp).await;
        control.capability_tasks.close();
        control.capability_tasks.wait().await;
        let codex = json!({ "model": "gpt-5.4", "options": [] });
        let claude = json!({ "model": "claude-sonnet-4-6", "options": [] });
        let auto = json!({ "model": "auto", "options": [] });
        let update = async |request: Value| {
            control
                .call("server.updateSettings", request, CancellationToken::new())
                .await
                .expect("settings update")["providerSessionDefaults"]
                .clone()
        };
        update(json!({ "patch": { "providerSessionDefaults": { "codex": codex } } })).await;
        // Window B saves a Claude default.
        update(json!({
            "patch": { "providerSessionDefaults": { "codex": codex, "claudeAgent": claude } },
        }))
        .await;

        // Window A has not seen B's save yet and rewrites only its Codex default.
        let saved = update(json!({
            "patch": { "providerSessionDefaults": { "codex": auto } },
            "ownedProviderSessionDefaults": ["codex"],
        }))
        .await;
        assert_eq!(saved, json!({ "codex": auto, "claudeAgent": claude }));

        // An owned provider the map leaves out is removed; the rest stays.
        let saved = update(json!({
            "patch": { "providerSessionDefaults": {} },
            "ownedProviderSessionDefaults": ["codex"],
        }))
        .await;
        assert_eq!(saved, json!({ "claudeAgent": claude }));

        // Without the field the map still replaces the whole saved map, as older clients expect.
        let saved =
            update(json!({ "patch": { "providerSessionDefaults": { "codex": auto } } })).await;
        assert_eq!(saved, json!({ "codex": auto }));
    }

    #[tokio::test]
    async fn settings_validation_preserves_open_unknown_keys_and_legacy_options() {
        #[cfg(feature = "hermetic-test-guard")]
        if crate::test_support::reexec_without_provider_path(
            "production::control::tests::settings_validation_preserves_open_unknown_keys_and_legacy_options",
        ) {
            return;
        }
        let temp = tempfile::tempdir().expect("state directory");
        let config = ServerConfig::new(temp.path());
        let settings_path = config.state_dir().join("settings.json");
        tokio::fs::create_dir_all(config.state_dir())
            .await
            .expect("state directory exists");
        tokio::fs::write(
            &settings_path,
            br#"{
                "futureSetting": {"nested": [1, true, null]},
                "providerInstances": {
                    "fork_one": {
                        "driver": "forkDriver",
                        "config": {"futureDriverField": {"kept": true}}
                    }
                },
                "providerSessionDefaults": {
                    "forkDriver": {
                        "model": "future-model",
                        "options": {"effort": "high", "futureNumericValue": 1}
                    }
                }
            }"#,
        )
        .await
        .expect("open settings fixture");

        hermetic_providers::ensure_hermetic_settings(&config.state_dir());
        let control = NativeServerControl::new(config, json!({"policy": "test"})).await;
        let settings = control
            .call("server.getSettings", json!({}), CancellationToken::new())
            .await
            .expect("open settings remain readable");

        assert_eq!(
            settings["futureSetting"],
            json!({"nested": [1, true, null]})
        );
        assert_eq!(
            settings["providerInstances"]["fork_one"]["config"]["futureDriverField"],
            json!({"kept": true})
        );
        assert_eq!(
            settings["providerSessionDefaults"]["forkDriver"]["options"],
            json!({"effort": "high", "futureNumericValue": 1})
        );
    }

    #[tokio::test]
    async fn the_git_probe_corrects_merge_into_without_rolling_back_a_newer_setting() {
        let temp = tempfile::tempdir().expect("state directory");
        let (_, startup_git) =
            crate::git::manager::merge::tests::version_runner("git version 2.38.0\n");
        let control = scheduler_control_with_git(&temp, startup_git).await;
        control.capability_tasks.close();
        control.capability_tasks.wait().await;
        let cancellation = CancellationToken::new();
        let mut stream = control.subscribe("subscribeServerConfig", cancellation.clone());
        let mut client = stream
            .recv()
            .await
            .expect("config stream")
            .expect("snapshot")[0]["config"]
            .clone();
        let merge_into = |config: &Value| {
            config["environment"]["capabilities"]["gitManagerMergeIntoOperations"].clone()
        };
        assert_eq!(merge_into(&client), true);

        for (version, expected, setting) in [
            ("git version 2.37.9\n", false, false),
            ("git version 2.38.0\n", true, true),
        ] {
            // Any snapshot built now waits on the keybindings after reading the settings.
            let keybindings = control.keybinding_rules.write().await;
            let (_, repository) = crate::git::manager::merge::tests::version_runner(version);
            control.spawn_merge_into_git_probe(repository);
            tokio::time::timeout(Duration::from_secs(5), async {
                while control.merge_into_git_supported.load(Ordering::Acquire) != expected {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .expect("the probe answers");
            control
                .update_settings(json!({"patch": {"enableChatAgentActivity": setting}}))
                .await
                .expect("settings update");
            drop(keybindings);
            control.capability_tasks.wait().await;

            let server = control.config_snapshot().await;
            assert_eq!(merge_into(&server), expected, "{version}");
            tokio::time::timeout(Duration::from_secs(5), async {
                while client["settings"] != server["settings"] || merge_into(&client) != expected {
                    for event in stream.recv().await.expect("config stream").expect("events") {
                        apply_config_stream_event(&mut client, &event);
                    }
                }
            })
            .await
            .unwrap_or_else(|_| {
                panic!(
                    "{version}: the client settled on enableChatAgentActivity {} and merge-into {}",
                    client["settings"]["enableChatAgentActivity"],
                    merge_into(&client)
                )
            });
        }
        cancellation.cancel();
    }

    #[tokio::test]
    async fn a_delayed_config_stream_never_moves_settings_backward_on_a_capability_change() {
        let temp = tempfile::tempdir().expect("state directory");
        let control = scheduler_control(&temp).await;
        control.capability_tasks.close();
        control.capability_tasks.wait().await;
        let cancellation = CancellationToken::new();
        let mut stream = control.subscribe("subscribeServerConfig", cancellation.clone());
        let mut client = stream
            .recv()
            .await
            .expect("config stream")
            .expect("snapshot")[0]["config"]
            .clone();
        // Fill the stream's output so it stops reading: everything after queues behind.
        for _ in 0..12 {
            control.publish(json!({ "type": "unit" }));
        }
        let (_, repository) =
            crate::git::manager::merge::tests::version_runner("git version 2.37.9\n");
        control.spawn_merge_into_git_probe(repository);
        control.capability_tasks.wait().await;
        for prompt in ["first", "second"] {
            control
                .update_settings(json!({"patch": {"codeReviewPrompt": prompt}}))
                .await
                .expect("settings update");
        }

        let server = control.config_snapshot().await;
        // Read everything the stream sends, until it has been quiet for a while.
        let mut prompts = Vec::new();
        while let Ok(Some(chunk)) =
            tokio::time::timeout(Duration::from_millis(500), stream.recv()).await
        {
            for event in chunk.expect("events") {
                apply_config_stream_event(&mut client, &event);
                prompts.push(client["settings"]["codeReviewPrompt"].clone());
            }
        }
        assert_eq!(client["settings"], server["settings"]);
        assert_eq!(client["environment"], server["environment"]);
        let second = prompts
            .iter()
            .position(|prompt| prompt == "second")
            .expect("the second prompt arrives");
        assert!(
            !prompts[second..].contains(&json!("first")),
            "the prompt moved back: {prompts:?}"
        );
        cancellation.cancel();
    }

    #[tokio::test]
    async fn a_config_stream_that_lags_past_its_buffer_resynchronises_its_client() {
        let temp = tempfile::tempdir().expect("state directory");
        let control = scheduler_control(&temp).await;
        control.capability_tasks.close();
        control.capability_tasks.wait().await;
        let cancellation = CancellationToken::new();
        let mut stream = control.subscribe("subscribeServerConfig", cancellation.clone());
        let mut client = stream
            .recv()
            .await
            .expect("config stream")
            .expect("snapshot")[0]["config"]
            .clone();
        // Fill the stream's output so it stops reading: everything after queues behind.
        for _ in 0..12 {
            control.publish(json!({ "type": "unit" }));
        }
        let (_, repository) =
            crate::git::manager::merge::tests::version_runner("git version 2.37.9\n");
        control.spawn_merge_into_git_probe(repository);
        control.capability_tasks.wait().await;
        control
            .update_settings(json!({"patch": {"codeReviewPrompt": "lagged"}}))
            .await
            .expect("settings update");
        // More than the broadcast holds: the marker and the settings update are dropped.
        for _ in 0..64 {
            control.publish(json!({ "type": "unit" }));
        }
        // Retained behind the lag, and older than any snapshot built after it.
        for prompt in ["first", "second"] {
            control
                .update_settings(json!({"patch": {"codeReviewPrompt": prompt}}))
                .await
                .expect("settings update");
        }

        let server = control.config_snapshot().await;
        let mut prompts = Vec::new();
        while let Ok(Some(chunk)) =
            tokio::time::timeout(Duration::from_millis(500), stream.recv()).await
        {
            for event in chunk.expect("events") {
                apply_config_stream_event(&mut client, &event);
                prompts.push(client["settings"]["codeReviewPrompt"].clone());
            }
        }
        let second = prompts
            .iter()
            .position(|prompt| prompt == "second")
            .expect("the second prompt arrives");
        assert!(
            !prompts[second..].contains(&json!("first")),
            "the prompt moved back: {prompts:?}"
        );
        assert_eq!(
            client["environment"]["capabilities"]["gitManagerMergeIntoOperations"],
            false
        );
        assert_eq!(client["environment"], server["environment"]);
        assert_eq!(client["settings"], server["settings"]);
        cancellation.cancel();
    }

    /// Reads everything a config stream sends until it has been quiet for a while, applying each
    /// event to `client`, and returns the events.
    async fn drain_config_stream(stream: &mut JsonStream, client: &mut Value) -> Vec<Value> {
        let mut events = Vec::new();
        while let Ok(Some(chunk)) =
            tokio::time::timeout(Duration::from_millis(500), stream.recv()).await
        {
            for event in chunk.expect("events") {
                apply_config_stream_event(client, &event);
                events.push(event);
            }
        }
        events
    }

    /// A subscribed stream past its first snapshot and its own provider refresh.
    async fn settled_config_stream(
        control: &NativeServerControl,
        cancellation: &CancellationToken,
    ) -> (JsonStream, Value) {
        let mut stream = control.subscribe("subscribeServerConfig", cancellation.clone());
        let mut client = stream
            .recv()
            .await
            .expect("config stream")
            .expect("snapshot")[0]["config"]
            .clone();
        tokio::time::timeout(Duration::from_secs(10), async {
            while control
                .full_provider_refresh_running
                .load(Ordering::Acquire)
            {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the subscription's provider refresh settles");
        drain_config_stream(&mut stream, &mut client).await;
        (stream, client)
    }

    #[tokio::test]
    async fn a_config_resync_never_replays_an_inventory_older_than_its_snapshot() {
        let temp = tempfile::tempdir().expect("state directory");
        let control = scheduler_control(&temp).await;
        control.capability_tasks.close();
        control.capability_tasks.wait().await;
        let cancellation = CancellationToken::new();
        let (mut stream, mut client) = settled_config_stream(&control, &cancellation).await;
        let publish_inventory = async |mark: &str| {
            let (providers, _) = control
                .merge_provider_snapshots(
                    vec![provider_inventory::ProviderProbeResult {
                        snapshot: json!({
                            "instanceId": "resync-probe",
                            "driver": "codex",
                            "message": mark,
                        }),
                        rich_metadata: provider_inventory::RichMetadataOutcome::NotRequested,
                        models_authoritative: false,
                        ..Default::default()
                    }],
                    true,
                )
                .await;
            control.publish_provider_snapshots(&providers);
        };
        let mark = |config: &Value| {
            config["providers"]
                .as_array()
                .and_then(|providers| {
                    providers
                        .iter()
                        .find(|provider| provider["instanceId"] == "resync-probe")
                })
                .map(|provider| provider["message"].clone())
                .unwrap_or(Value::Null)
        };

        // Fill the stream's output so it stops reading, then lag it past the broadcast.
        for _ in 0..12 {
            control.publish(json!({ "type": "unit" }));
        }
        // The resync's snapshot reads the settings, then waits here before the providers.
        let keybindings = control.keybinding_rules.write().await;
        for _ in 0..64 {
            control.publish(json!({ "type": "unit" }));
        }
        drain_config_stream(&mut stream, &mut client).await;
        publish_inventory("A").await;
        publish_inventory("B").await;
        drop(keybindings);

        let mut marks = Vec::new();
        for event in drain_config_stream(&mut stream, &mut Value::Null).await {
            apply_config_stream_event(&mut client, &event);
            marks.push(mark(&client));
        }
        let latest = marks
            .iter()
            .position(|mark| mark == "B")
            .expect("the newer inventory arrives");
        assert!(
            !marks[latest..].contains(&json!("A")),
            "the inventory moved back: {marks:?}"
        );
        assert_eq!(mark(&client), "B");
        cancellation.cancel();
    }

    /// Publishes an inventory whose `ordered-probe` row carries `mark`, as a provider writer does.
    async fn publish_marked_inventory(control: &NativeServerControl, mark: u64) {
        let (providers, _) = control
            .merge_provider_snapshots(
                vec![provider_inventory::ProviderProbeResult {
                    snapshot: json!({
                        "instanceId": "ordered-probe",
                        "driver": "codex",
                        "message": mark,
                    }),
                    rich_metadata: provider_inventory::RichMetadataOutcome::NotRequested,
                    models_authoritative: false,
                    ..Default::default()
                }],
                true,
            )
            .await;
        control.publish_provider_snapshots(&providers);
    }

    fn inventory_mark(config: &Value) -> Option<u64> {
        config["providers"]
            .as_array()?
            .iter()
            .find(|provider| provider["instanceId"] == "ordered-probe")?["message"]
            .as_u64()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_config_stream_gets_its_snapshot_while_publications_never_stop() {
        let temp = tempfile::tempdir().expect("state directory");
        let control = scheduler_control(&temp).await;
        control.capability_tasks.close();
        control.capability_tasks.wait().await;
        let publishing = CancellationToken::new();
        let publisher = tokio::spawn({
            let control = control.clone();
            let publishing = publishing.clone();
            async move {
                let mut mark = 0;
                while !publishing.is_cancelled() {
                    mark += 1;
                    publish_marked_inventory(&control, mark).await;
                    tokio::task::yield_now().await;
                }
            }
        });
        // Other events never pause either, so no snapshot build ever sees a quiet moment.
        let spamming = Arc::new(AtomicBool::new(true));
        let spammer = std::thread::spawn({
            let events = control.config_events.clone();
            let spamming = spamming.clone();
            move || {
                while spamming.load(Ordering::Acquire) {
                    let _ = events.send(json!({ "type": "unit" }));
                    std::thread::sleep(Duration::from_micros(100));
                }
            }
        });
        // Publications are under way before the subscription and never pause.
        loop {
            let providers = control.providers.read().await.clone();
            if inventory_mark(&json!({ "providers": providers })).is_some() {
                break;
            }
            tokio::task::yield_now().await;
        }
        let cancellation = CancellationToken::new();
        let mut stream = control.subscribe("subscribeServerConfig", cancellation.clone());
        let mut client = tokio::time::timeout(Duration::from_secs(5), stream.recv())
            .await
            .expect("the snapshot arrives while publications go on")
            .expect("config stream")
            .expect("snapshot")[0]["config"]
            .clone();
        let mut marks = Vec::from_iter(inventory_mark(&client));
        let deadline = tokio::time::Instant::now() + Duration::from_millis(500);
        while let Ok(Some(chunk)) = tokio::time::timeout_at(deadline, stream.recv()).await {
            for event in chunk.expect("events") {
                apply_config_stream_event(&mut client, &event);
                marks.extend(inventory_mark(&client));
            }
        }
        publishing.cancel();
        publisher.await.expect("publisher joins");
        spamming.store(false, Ordering::Release);
        spammer.join().expect("spammer joins");
        assert!(
            marks.windows(2).all(|pair| pair[0] <= pair[1]),
            "the inventory moved back: {marks:?}"
        );
        cancellation.cancel();
    }

    #[tokio::test]
    async fn a_config_resync_never_replays_tools_older_than_its_snapshot() {
        let temp = tempfile::tempdir().expect("state directory");
        let control = scheduler_control(&temp).await;
        control.capability_tasks.close();
        control.capability_tasks.wait().await;
        let cancellation = CancellationToken::new();
        let (mut stream, mut client) = settled_config_stream(&control, &cancellation).await;
        let publish_tools = async |mark: &str| {
            control
                .tools
                .publish_snapshots_for_tests(vec![
                    json!({ "toolId": "ordered-tool", "message": mark }),
                ])
                .await;
        };
        let mark = |config: &Value| config["tools"][0]["message"].clone();

        // Fill the stream's output so it stops reading, then lag it past the broadcast.
        for _ in 0..12 {
            control.publish(json!({ "type": "unit" }));
        }
        // The resync's snapshot reads the settings, then waits here before the tools.
        let keybindings = control.keybinding_rules.write().await;
        for _ in 0..64 {
            control.publish(json!({ "type": "unit" }));
        }
        drain_config_stream(&mut stream, &mut client).await;
        publish_tools("A").await;
        publish_tools("B").await;
        drop(keybindings);

        let mut marks = Vec::new();
        for event in drain_config_stream(&mut stream, &mut Value::Null).await {
            apply_config_stream_event(&mut client, &event);
            marks.push(mark(&client));
        }
        let latest = marks
            .iter()
            .position(|mark| mark == "B")
            .expect("the newer tools arrive");
        assert!(
            !marks[latest..].contains(&json!("A")),
            "the tools moved back: {marks:?}"
        );
        assert_eq!(mark(&client), "B");
        cancellation.cancel();
    }

    #[tokio::test]
    async fn a_config_resync_keeps_a_rotated_secret_as_a_capability_change() {
        let temp = tempfile::tempdir().expect("state directory");
        let control = scheduler_control(&temp).await;
        control.capability_tasks.close();
        control.capability_tasks.wait().await;
        let rotate = async |value: &str| {
            let mut instances = control.settings.read().await["providerInstances"].clone();
            instances["codex"]["environment"] =
                json!([{ "name": "TOKEN", "value": value, "sensitive": true }]);
            control
                .update_settings(json!({ "patch": { "providerInstances": instances } }))
                .await
                .expect("settings update");
        };
        rotate("first").await;
        let cancellation = CancellationToken::new();
        let (mut stream, mut client) = settled_config_stream(&control, &cancellation).await;

        // Fill the stream's output so it stops reading; the rotation is then dropped by a lag.
        for _ in 0..12 {
            control.publish(json!({ "type": "unit" }));
        }
        rotate("second").await;
        for _ in 0..64 {
            control.publish(json!({ "type": "unit" }));
        }

        // The client refreshes provider capabilities when one of these reaches it
        // (`capabilitiesMayHaveChanged` in packages/client-runtime/src/state/server.ts).
        let mut capabilities_may_have_changed = false;
        for event in drain_config_stream(&mut stream, &mut Value::Null).await {
            capabilities_may_have_changed |= match event["type"].as_str() {
                Some("settingsUpdated" | "providerStatuses") => true,
                Some("snapshot") => {
                    event["config"]["providers"] != client["providers"]
                        || event["config"]["settings"] != client["settings"]
                }
                _ => false,
            };
            apply_config_stream_event(&mut client, &event);
        }
        assert!(
            capabilities_may_have_changed,
            "the rotated secret never reached the client as a capability change"
        );
        cancellation.cancel();
    }

    #[tokio::test]
    async fn a_config_stream_sends_nothing_for_a_refresh_its_client_already_holds() {
        let temp = tempfile::tempdir().expect("state directory");
        let control = scheduler_control(&temp).await;
        control.capability_tasks.close();
        control.capability_tasks.wait().await;
        let cancellation = CancellationToken::new();
        let mut stream = control.subscribe("subscribeServerConfig", cancellation.clone());
        let mut client = stream
            .recv()
            .await
            .expect("config stream")
            .expect("snapshot")[0]["config"]
            .clone();
        let mut sent = Vec::new();
        let mut drain = async |client: &mut Value, sent: &mut Vec<Value>| {
            while let Ok(Some(chunk)) =
                tokio::time::timeout(Duration::from_millis(500), stream.recv()).await
            {
                for event in chunk.expect("events") {
                    if event["type"] == "unit" {
                        continue;
                    }
                    let before = client.clone();
                    apply_config_stream_event(client, &event);
                    assert_ne!(
                        *client, before,
                        "an event changed nothing: {}",
                        event["type"]
                    );
                    sent.push(event["type"].clone());
                }
            }
        };
        // A capability marker and a provider list that change nothing, then a real change.
        control.publish(json!({ "type": CONFIG_SNAPSHOT_REFRESH_EVENT }));
        control.publish_provider_snapshots(&control.providers.read().await.clone());
        control
            .update_settings(json!({"patch": {"codeReviewPrompt": "visible"}}))
            .await
            .expect("settings update");
        drain(&mut client, &mut sent).await;
        assert!(
            sent.contains(&json!("settingsUpdated")),
            "the real change arrives: {sent:?}"
        );
        // The subscription's own provider refresh is a real change: let it land first.
        tokio::time::timeout(Duration::from_secs(10), async {
            while control
                .full_provider_refresh_running
                .load(Ordering::Acquire)
            {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the subscription's provider refresh settles");
        drain(&mut client, &mut sent).await;
        // A lag past the buffer that dropped nothing the client lacks resynchronises silently.
        sent.clear();
        for _ in 0..76 {
            control.publish(json!({ "type": "unit" }));
        }
        drain(&mut client, &mut sent).await;
        assert!(sent.is_empty(), "an unchanged resync was sent: {sent:?}");
        assert_eq!(
            client["settings"],
            control.config_snapshot().await["settings"]
        );
        cancellation.cancel();
    }

    #[tokio::test]
    async fn unit_tests_never_read_the_host_git_version_for_merge_into() {
        let temp = tempfile::tempdir().expect("state directory");
        let calls = || {
            crate::git::manager::merge::tests::UNIT_TEST_STARTUP_GIT
                .0
                .calls
                .load(std::sync::atomic::Ordering::SeqCst)
        };
        let config = running_test_config(temp.path());
        hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
        let control = NativeServerControl::new(config, json!({})).await;
        control.capability_tasks.close();
        control.capability_tasks.wait().await;
        // The constructor every unit test uses reads the unit-test Git, never the host's.
        // The version is read once per repository, so earlier tests may have made the call.
        assert!(calls() > 0, "the startup probe read another Git");
        assert_eq!(
            control.config_snapshot().await["environment"]["capabilities"]["gitManagerMergeIntoOperations"],
            true
        );
    }

    #[test]
    fn environment_descriptor_withdraws_merge_into_on_old_git() {
        let temp = tempfile::tempdir().expect("state directory");
        let config = running_test_config(temp.path());
        for supported in [true, false] {
            let descriptor = environment_descriptor(&config, false, supported, false);
            assert_eq!(
                descriptor["capabilities"]["gitManagerMergeIntoOperations"],
                supported
            );
        }
    }

    #[tokio::test]
    async fn environment_descriptor_gates_storage_timeout_diagnostics_on_rpc_registration() {
        let temp = tempfile::tempdir().expect("state directory");
        let config = running_test_config(temp.path());
        hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
        let control = NativeServerControl::new(config.clone(), json!({"policy": "test"})).await;

        let empty_registry = crate::rpc::RpcRegistry::empty();
        control.set_storage_timeout_diagnostics_registered(
            empty_registry.has_method("diagnostics.reportStorageTimeout"),
        );
        assert_eq!(
            control.config_snapshot().await["environment"]["capabilities"]["storageTimeoutDiagnostics"],
            false
        );

        let mut registered_registry = crate::rpc::RpcRegistry::empty();
        registered_registry.register_unary(
            "diagnostics.reportStorageTimeout",
            |_request, _cancellation| async move {
                Ok(json!({ "accepted": true, "rateLimited": false }))
            },
        );
        control.set_storage_timeout_diagnostics_registered(
            registered_registry.has_method("diagnostics.reportStorageTimeout"),
        );
        assert_eq!(
            control.config_snapshot().await["environment"]["capabilities"]["storageTimeoutDiagnostics"],
            true
        );
    }

    #[test]
    fn environment_descriptor_advertises_complete_worktree_catalog_surface() {
        let temp = tempfile::tempdir().expect("state directory");
        let config = running_test_config(temp.path());
        let descriptor = environment_descriptor(&config, false, true, true);
        assert_eq!(descriptor["capabilities"]["repositoryIdentity"], true);
        assert_eq!(descriptor["capabilities"]["worktreeCatalog"], true);
        assert_eq!(
            descriptor["capabilities"]["worktreeCatalogRefreshReason"],
            true
        );
        assert_eq!(descriptor["capabilities"]["vcsStatusSummary"], true);
        for capability in [
            "gitManagerReads",
            "gitManagerCommitSearch",
            "gitManagerSetUpstream",
            "gitManagerBranchCompare",
            "gitManagerCommitOperations",
            "gitManagerBranchSyncOperations",
            "gitManagerStashMergeOperations",
            "gitManagerMergeIntoOperations",
            "gitManagerPartialStaging",
            "gitManagerRewriteOperations",
            "gitManagerTagOperations",
            "gitManagerWorktreeLifecycle",
            "gitManagerStashKeepIndex",
            "gitManagerReflog",
            "gitManagerRepoOverview",
            "gitManagerLiveSignal",
            "gitManagerPullRequests",
            "gitPullRequestBranchSelection",
            "pullRequestsReads",
            "pullRequestsMutations",
            "pipelinesReads",
            "pipelinesMutations",
        ] {
            assert_eq!(
                descriptor["capabilities"][capability], true,
                "Git Manager capability {capability} was not advertised"
            );
        }
        // Clients send the profiler RPCs only to servers that advertise them.
        assert_eq!(descriptor["capabilities"]["profiler"], true);
        // Clients show the Device previews setting and pane only on servers that advertise it.
        assert_eq!(descriptor["capabilities"]["devicePreviews"], true);
        // A client offers Refresh devices only when the server has `device.refreshCatalog` (#169).
        assert_eq!(descriptor["capabilities"]["deviceCatalogRefresh"], true);
        // A client lists terminal sessions in History only on servers that have
        // `agentSessions.listForThread` and `agentSessions.openInPanel` (#141).
        assert_eq!(descriptor["capabilities"]["cliSessionHistory"], true);
    }

    #[test]
    fn environment_descriptor_advertises_remote_update_control_and_support() {
        let temp = tempfile::tempdir().expect("state directory");
        let mut config = running_test_config(temp.path());
        config.boot_id = Some(uuid::Uuid::nil());
        let descriptor = environment_descriptor(&config, false, true, false);
        assert_eq!(descriptor["bootId"], "00000000-0000-0000-0000-000000000000");
        assert_eq!(descriptor["capabilities"]["remoteUpdateControl"], true);
        assert_eq!(descriptor["capabilities"]["remoteUpdateProgress"], true);
        assert_eq!(descriptor["capabilities"]["terminalOrderedInput"], true);
        assert_eq!(descriptor["capabilities"]["terminalBinaryInput"], true);
        assert_eq!(descriptor["capabilities"]["terminalSizeOwnership"], true);
        assert_eq!(descriptor["capabilities"]["terminalUserInputClaim"], true);
        assert_eq!(descriptor["capabilities"]["terminalSizeHandOver"], true);
        assert_eq!(descriptor["capabilities"]["previewTunnels"], true);
        assert_eq!(descriptor["capabilities"]["terminalImagePaste"], true);
        assert_eq!(descriptor["capabilities"]["pullRequestCreateOptions"], true);
        assert_eq!(descriptor["capabilities"]["vcsCloneReattach"], true);
        assert_eq!(descriptor["capabilities"]["reviewDiffTools"], true);
        assert_eq!(descriptor["capabilities"]["webhookQuestionEvents"], true);
        assert_eq!(descriptor["capabilities"]["webhookBearerToken"], true);
        assert_eq!(descriptor["capabilities"]["webhookStatusKinds"], true);
        assert_eq!(descriptor["capabilities"]["agentMessaging"], true);
        assert_eq!(descriptor["capabilities"]["sendRequests"], true);
        assert_eq!(descriptor["capabilities"]["sideChats"], true);
        assert_eq!(descriptor["capabilities"]["codeReviews"], true);
        // The web client words the Codex review guard line by this flag (#376).
        assert_eq!(descriptor["capabilities"]["readOnlyCodexReviews"], true);
        assert_eq!(descriptor["capabilities"]["hostMetrics"], true);
        assert_eq!(descriptor["capabilities"]["threadDeleteOnlyIfUnused"], true);
        // `server.getConfig` carries this descriptor; a client downloads a remote
        // environment's logs only when it says so (#194).
        assert_eq!(descriptor["capabilities"]["diagnosticLogs"], true);
        assert_eq!(
            descriptor["capabilities"]["storageTimeoutDiagnostics"],
            false
        );
        assert_eq!(descriptor["capabilities"]["attachmentStaging"], true);
        assert_eq!(descriptor["capabilities"]["sessionRenewal"], true);
        assert_eq!(descriptor["capabilities"]["usageAccess"], true);
        assert_eq!(
            descriptor["remoteUpdateSupport"],
            serde_json::json!({
                "installMode": "manual",
                "reason": "manual-update-required",
                "installKind": "unknown"
            })
        );
    }

    #[test]
    fn environment_descriptor_advertises_the_protocol_compatibility_window() {
        let temp = tempfile::tempdir().expect("state directory");
        let config = running_test_config(temp.path());
        let descriptor = environment_descriptor(&config, false, true, false);
        assert_eq!(descriptor["remoteProtocolVersion"], 1);
        assert_eq!(descriptor["minCompatibleRemoteProtocol"], 1);
    }

    #[tokio::test]
    async fn environment_descriptor_publishes_prepared_storage_identity_without_paths() {
        let temp = tempfile::tempdir().expect("state directory");
        let mut config = ServerConfig::new(temp.path());
        let resolved = crate::resolve_data_root(config.data_root_request.clone())
            .expect("resolved test data root");
        config.base_dir = resolved.effective.clone();
        config.resolved_data_root = Some(resolved.clone());
        crate::persistence::StatePaths::from_config(&config)
            .ensure_directories_without_database_side_effects()
            .await
            .expect("state directories");
        let prepared = crate::persistence::prepare_store(&config)
            .await
            .expect("prepared test store");
        let expected = prepared.storage_instance_id.to_string();
        config.storage_instance_id = Some(prepared.storage_instance_id);

        let descriptor = environment_descriptor(&config, true, true, false);

        assert_eq!(descriptor["storageInstanceId"], expected);
        assert_eq!(
            descriptor["capabilities"]["storageTimeoutDiagnostics"],
            false
        );
        let encoded = descriptor.to_string();
        assert!(!encoded.contains(&resolved.requested.display().to_string()));
        assert!(!encoded.contains(&resolved.effective.display().to_string()));
        for forbidden in [
            "baseDir",
            "resolvedDataRoot",
            "requestedRoot",
            "effectiveRoot",
            "isFilesystemAlias",
        ] {
            assert!(
                descriptor.get(forbidden).is_none(),
                "forbidden field {forbidden}"
            );
        }
        prepared.database.close().await;
    }

    #[tokio::test]
    async fn unit_build_covers_server_control_settings_keybindings_and_streams() {
        let temp = tempfile::tempdir().expect("state directory");
        let mut config = running_test_config(temp.path());
        config.environment_id = "environment-1".to_owned();
        config.environment_label = "Environment One".to_owned();
        hermetic_providers::write_hermetic_settings(&config.state_dir(), json!({}));
        let control = NativeServerControl::new(config.clone(), json!({"policy":"test"})).await;

        let snapshot = control.config_snapshot().await;
        assert_eq!(snapshot["environment"]["environmentId"], "environment-1");
        assert_eq!(
            snapshot["environment"]["capabilities"]["worktreeCatalogRefreshReason"],
            true
        );
        assert_eq!(snapshot["auth"]["policy"], "test");
        assert!(!current_directory(&config).is_empty());
        assert!(!platform_os().is_empty());
        assert!(!platform_arch().is_empty());
        assert!(
            environment_descriptor(&config, false, true, false)["capabilities"]["repositoryIdentity"]
                == true
        );
        assert_eq!(
            environment_descriptor(&config, false, true, false)["capabilities"]["worktreeCatalog"],
            true
        );
        assert_eq!(
            environment_descriptor(&config, false, true, false)["capabilities"]["worktreeCatalogRefreshReason"],
            true
        );
        let editors = available_editors();
        assert!(
            editors
                .iter()
                .all(|id| super::super::editor_launch::editor_definition(id).is_some())
        );
        assert!(!editors.contains(&"intellij"));

        let call = |method, payload, cancellation| control.call(method, payload, cancellation);
        assert!(
            call("server.getSettings", json!({}), CancellationToken::new())
                .await
                .expect("settings")
                .is_object()
        );
        assert!(
            call("server.getConfig", json!({}), CancellationToken::new())
                .await
                .expect("config")
                .is_object()
        );
        assert_eq!(
            call(
                "server.updateProvider",
                json!({"provider":"grok"}),
                CancellationToken::new(),
            )
            .await
            .expect_err("provider update unavailable")["_tag"],
            "ServerProviderUpdateError"
        );
        assert_eq!(
            call("server.unknown", json!({}), CancellationToken::new())
                .await
                .expect_err("unknown method")["_tag"],
            "InvalidRequest"
        );
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        assert_eq!(
            call("server.getConfig", json!({}), cancelled)
                .await
                .expect_err("cancelled call")["_tag"],
            "RequestCancelled"
        );
        assert_eq!(
            control
                .update_settings(json!({}))
                .await
                .expect_err("missing patch")["operation"],
            "normalize"
        );
        assert!(control.update_settings(json!({"patch":[]})).await.is_err());

        let updated = control
            .update_settings(json!({
                "patch":{
                    "enableAssistantStreaming":true,
                    "providerInstances":{
                        "work":{
                            "driver":"codex",
                            "environment":[
                                {"name":"TOKEN","value":"secret","sensitive":true},
                                {"name":"PLAIN","value":"visible","sensitive":false}
                            ]
                        }
                    }
                }
            }))
            .await
            .expect("settings update");
        assert_eq!(updated["enableAssistantStreaming"], true);
        assert_eq!(
            updated["providerInstances"]["work"]["environment"][0]["valueRedacted"],
            true
        );
        assert!(secret_path(&control.state_directory, "work", "TOKEN").is_file());
        let observability = observability_snapshot(&control.state_directory);
        assert_eq!(observability["localTracingEnabled"], true);
        assert_eq!(observability["otlpTracesEnabled"], false);
        assert_eq!(observability["otlpMetricsEnabled"], false);

        let mut merge_target = json!({"nested":{"left":1},"replace":1});
        merge_patch(
            &mut merge_target,
            json!({"nested":{"right":2},"replace":{"value":3}}),
        );
        assert_eq!(merge_target["nested"], json!({"left":1,"right":2}));
        assert_eq!(merge_target["replace"]["value"], 3);
        merge_patch(&mut merge_target, json!("scalar"));
        assert_eq!(merge_target, "scalar");
        let mut defaults = Value::Null;
        apply_settings_defaults(&mut defaults);
        apply_settings_patch(
            &mut defaults,
            json!({
                "automaticGitFetchInterval":5000,
                "textGenerationModelSelection":{"model":"custom"},
                "providers":{"codex":{"enabled":false}}
            }),
        );
        assert_eq!(defaults["providers"]["codex"]["enabled"], false);

        let added = control
            .update_keybinding(
                "server.upsertKeybinding",
                json!({"key":"ctrl+shift+k","command":"terminal.newCenter"}),
            )
            .await
            .expect("keybinding adds");
        assert!(
            !added["keybindings"]
                .as_array()
                .expect("keybindings")
                .is_empty()
        );
        let removed = control
            .update_keybinding(
                "server.removeKeybinding",
                json!({"key":"ctrl+shift+k","command":"terminal.newCenter"}),
            )
            .await
            .expect("keybinding removes");
        assert!(
            !removed["keybindings"]
                .as_array()
                .expect("keybindings")
                .iter()
                .any(|binding| {
                    binding["command"] == "terminal.newCenter"
                        && binding["shortcut"]["key"] == "k"
                        && binding["shortcut"]["ctrlKey"] == true
                        && binding["shortcut"]["shiftKey"] == true
                })
        );
        assert!(
            control
                .update_keybinding("server.upsertKeybinding", json!({"key":"bad"}))
                .await
                .is_err()
        );
        assert_eq!(
            settings_error(Path::new("settings.json"), "read", "bad")["_tag"],
            "ServerSettingsError"
        );
        assert_eq!(
            keybindings_error(Path::new("keys.json"), "bad")["_tag"],
            "KeybindingsConfigParseError"
        );

        let refreshed = control.refresh_providers(&json!({})).await;
        assert!(refreshed["providers"].is_array());
        let _ = control
            .merge_provider_snapshots(
                vec![provider_inventory::ProviderProbeResult {
                    snapshot: json!({"instanceId":"unit-provider","status":"disabled"}),
                    rich_metadata: provider_inventory::RichMetadataOutcome::Succeeded,
                    models_authoritative: true,
                    ..Default::default()
                }],
                true,
            )
            .await;
        control.publish_provider_snapshots(&[json!({"instanceId":"unit-provider"})]);
        control.publish(json!({"type":"unit"}));
        assert!(control.trace_diagnostics().is_object());

        let lifecycle_cancellation = CancellationToken::new();
        let mut lifecycle =
            control.subscribe("subscribeServerLifecycle", lifecycle_cancellation.clone());
        let welcome = lifecycle
            .recv()
            .await
            .expect("lifecycle stream")
            .expect("welcome batch");
        assert_eq!(welcome[0]["type"], "welcome");
        let ready = lifecycle
            .recv()
            .await
            .expect("lifecycle stream")
            .expect("ready batch");
        assert_eq!(ready[0]["type"], "ready");
        lifecycle_cancellation.cancel();

        let config_cancellation = CancellationToken::new();
        let mut config_stream =
            control.subscribe("subscribeServerConfig", config_cancellation.clone());
        let config_event = config_stream
            .recv()
            .await
            .expect("config stream")
            .expect("snapshot batch");
        assert_eq!(config_event[0]["type"], "snapshot");
        config_cancellation.cancel();

        let unknown_cancellation = CancellationToken::new();
        let mut unknown_stream = control.subscribe("unknown", unknown_cancellation);
        assert!(unknown_stream.recv().await.is_none());
        assert!(!now_iso().is_empty());
    }

    #[tokio::test]
    async fn legacy_show_antigravity_usage_in_settings_json_preserves_sibling_settings() {
        let temp = tempfile::tempdir().expect("tempdir");
        let config = ServerConfig::new(temp.path());
        hermetic_providers::write_hermetic_settings(
            &config.state_dir(),
            json!({
                "showAntigravityUsage": true,
                "enableAssistantStreaming": true
            }),
        );

        let control = NativeServerControl::new(config, json!({})).await;
        assert!(
            control.settings_load_error.is_none(),
            "legacy showAntigravityUsage must not cause a settings load error: {:?}",
            control.settings_load_error
        );
        assert_eq!(
            control.settings.read().await["enableAssistantStreaming"],
            true
        );
    }

    #[tokio::test]
    async fn usage_access_defaults_sanitizes_corrupt_disk_rejects_invalid_patches_and_merges_partial_updates()
     {
        // Upgraded environment without usageAccess loads as ask/ask without settings_load_error.
        let upgraded_temp = tempfile::tempdir().expect("tempdir");
        let upgraded_config = running_test_config(upgraded_temp.path());
        hermetic_providers::write_hermetic_settings(
            &upgraded_config.state_dir(),
            json!({ "enableAssistantStreaming": true }),
        );
        let upgraded = NativeServerControl::new(upgraded_config, json!({})).await;
        assert!(upgraded.settings_load_error.is_none());
        let upgraded_settings = upgraded
            .call("server.getSettings", json!({}), CancellationToken::new())
            .await
            .expect("getSettings");
        assert_eq!(
            upgraded_settings["usageAccess"],
            json!({ "claude": "ask", "codex": "ask", "antigravity": "ask" })
        );
        assert_eq!(upgraded.environment()["capabilities"]["usageAccess"], true);
        assert_eq!(
            upgraded.environment()["capabilities"]["antigravityUsageAccess"],
            true
        );

        // Corrupt usageAccess on disk falls back to ask without settings_load_error.
        let corrupt_temp = tempfile::tempdir().expect("tempdir");
        let corrupt_config = ServerConfig::new(corrupt_temp.path());
        hermetic_providers::write_hermetic_settings(
            &corrupt_config.state_dir(),
            json!({ "usageAccess": { "claude": "always", "codex": 42, "antigravity": "never" } }),
        );
        let corrupt = NativeServerControl::new(corrupt_config, json!({})).await;
        assert!(
            corrupt.settings_load_error.is_none(),
            "corrupt disk usageAccess must not set settings_load_error: {:?}",
            corrupt.settings_load_error
        );
        assert_eq!(
            corrupt.settings.read().await["usageAccess"],
            json!({ "claude": "ask", "codex": "ask", "antigravity": "ask" })
        );

        // Non-object usageAccess on disk also falls back cleanly.
        let non_obj_temp = tempfile::tempdir().expect("tempdir");
        let non_obj_config = ServerConfig::new(non_obj_temp.path());
        hermetic_providers::write_hermetic_settings(
            &non_obj_config.state_dir(),
            json!({ "usageAccess": "allow" }),
        );
        let non_obj = NativeServerControl::new(non_obj_config, json!({})).await;
        assert!(non_obj.settings_load_error.is_none());
        assert_eq!(
            non_obj.settings.read().await["usageAccess"],
            json!({ "claude": "ask", "codex": "ask", "antigravity": "ask" })
        );

        // Incoming server.updateSettings patch with invalid literal is rejected.
        assert!(
            upgraded
                .call(
                    "server.updateSettings",
                    json!({ "patch": { "usageAccess": { "claude": "always" } } }),
                    CancellationToken::new(),
                )
                .await
                .is_err()
        );
        assert!(
            upgraded
                .call(
                    "server.updateSettings",
                    json!({ "patch": { "usageAccess": { "antigravity": "always" } } }),
                    CancellationToken::new(),
                )
                .await
                .is_err()
        );
        assert!(
            upgraded
                .call(
                    "server.updateSettings",
                    json!({ "patch": { "usageAccess": "allow" } }),
                    CancellationToken::new(),
                )
                .await
                .is_err()
        );

        // Partial update preserves sibling provider and survives restart.
        upgraded
            .call(
                "server.updateSettings",
                json!({ "patch": { "usageAccess": { "codex": "deny" } } }),
                CancellationToken::new(),
            )
            .await
            .expect("set codex deny");
        upgraded
            .call(
                "server.updateSettings",
                json!({ "patch": { "usageAccess": { "antigravity": "allow" } } }),
                CancellationToken::new(),
            )
            .await
            .expect("set antigravity allow");
        let updated = upgraded
            .call(
                "server.updateSettings",
                json!({ "patch": { "usageAccess": { "claude": "allow" } } }),
                CancellationToken::new(),
            )
            .await
            .expect("set claude allow");
        assert_eq!(
            updated["usageAccess"],
            json!({ "claude": "allow", "codex": "deny", "antigravity": "allow" })
        );

        let restarted =
            NativeServerControl::new(ServerConfig::new(upgraded_temp.path()), json!({})).await;
        assert!(restarted.settings_load_error.is_none());
        let reloaded = restarted
            .call("server.getSettings", json!({}), CancellationToken::new())
            .await
            .expect("getSettings after restart");
        assert_eq!(
            reloaded["usageAccess"],
            json!({ "claude": "allow", "codex": "deny", "antigravity": "allow" })
        );
        assert_eq!(
            restarted.usage_access_settings().await.antigravity,
            crate::server_settings::ProviderUsageAccess::Allow
        );
    }

    #[tokio::test]
    async fn get_settings_never_observes_deny_before_provider_usage_finishes_revoking() {
        let temp = tempfile::tempdir().expect("tempdir");
        let config = running_test_config(temp.path());
        hermetic_providers::write_hermetic_settings(
            &config.state_dir(),
            json!({ "usageAccess": { "claude": "allow", "codex": "allow" } }),
        );
        let control = NativeServerControl::new(config, json!({})).await;
        let now = time::OffsetDateTime::now_utc();
        let usage = crate::provider_usage::ProviderUsageService::with_usage_access_consent(
            vec![crate::provider_usage::ProviderUsageFetcher {
                provider: crate::provider_usage::ProviderUsageProvider::Claude,
                fetch: Arc::new(move || {
                    Box::pin(async move {
                        Ok(crate::provider_usage::ProviderUsageSnapshot {
                            provider: crate::provider_usage::ProviderUsageProvider::Claude,
                            status: crate::provider_usage::ProviderUsageStatus::Ok,
                            session: Some(crate::provider_usage::ProviderUsageWindow {
                                used_percent: 42,
                                window_minutes: 300,
                                resets_at: None,
                                reset_description: None,
                            }),
                            weekly: None,
                            fable_weekly: None,
                            window_groups: Vec::new(),
                            plan_type: None,
                            rate_limit_reset_credits: None,
                            updated_at: now,
                            error: None,
                            metadata: std::collections::BTreeMap::new(),
                            usage_access: None,
                        })
                    })
                }),
            }],
            Arc::new(move || now),
            control.usage_access_settings().await,
        );
        control.attach_provider_usage(usage.clone()).await;

        let initial = usage
            .refresh(Some(vec![
                crate::provider_usage::ProviderUsageProvider::Claude,
            ]))
            .await;
        assert_eq!(
            initial.providers[0].status,
            crate::provider_usage::ProviderUsageStatus::Ok
        );

        let pause = control.install_next_usage_access_notify_pause().await;
        let update = tokio::spawn({
            let control = control.clone();
            async move {
                control
                    .call(
                        "server.updateSettings",
                        json!({ "patch": { "usageAccess": { "claude": "deny" } } }),
                        CancellationToken::new(),
                    )
                    .await
                    .expect("updateSettings")
            }
        });
        pause.entered.notified().await;

        let mut observer = tokio::spawn({
            let control = control.clone();
            let usage = usage.clone();
            async move {
                let settings = control
                    .call("server.getSettings", json!({}), CancellationToken::new())
                    .await
                    .expect("getSettings");
                let snapshot = usage.read().await;
                (settings, snapshot)
            }
        });

        tokio::select! {
            res = &mut observer => {
                pause.release.notify_one();
                let (settings, snapshot) = res.expect("observer");
                assert_eq!(settings["usageAccess"]["claude"], "deny");
                assert_eq!(
                    snapshot.providers[0].status,
                    crate::provider_usage::ProviderUsageStatus::Unavailable,
                    "server.getSettings observed deny while ProviderUsageService still returned cached snapshot: {:?}",
                    snapshot.providers[0]
                );
            }
            () = tokio::time::sleep(Duration::from_millis(25)) => {
                pause.release.notify_one();
                let (settings, snapshot) = observer.await.expect("observer after release");
                assert_eq!(settings["usageAccess"]["claude"], "deny");
                assert_eq!(
                    snapshot.providers[0].status,
                    crate::provider_usage::ProviderUsageStatus::Unavailable
                );
                assert_eq!(
                    snapshot.providers[0].usage_access,
                    Some(crate::server_settings::ProviderUsageAccess::Deny)
                );
                assert!(snapshot.providers[0].session.is_none());
            }
        }
        update.await.expect("updateSettings join");
    }
}
