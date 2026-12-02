use std::{
    collections::{BTreeMap, BTreeSet},
    ffi::OsStr,
    future::Future,
    path::PathBuf,
    pin::Pin,
    process::Stdio,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
#[cfg(target_os = "macos")]
use sha2::{Digest, Sha256};
use time::OffsetDateTime;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::Mutex,
};

use crate::{
    process::configure_background_command,
    production::provider_runtime::{prepare_provider_launch, resolve_provider_executable},
    provider::environment::sanitize_provider_subprocess_environment,
};

mod antigravity;
mod codex_backend;

pub const MIN_MANUAL_REFRESH_MS: i64 = 30_000;
pub const STALE_THRESHOLD_MS: i64 = 30 * 60_000;
const USAGE_TIMEOUT: Duration = Duration::from_secs(10);
const CLAUDE_USAGE_URL: &str = "https://api.anthropic.com/api/oauth/usage";
const CLAUDE_KEYCHAIN_ACCESS_ENV: &str = "BIBCODE_CLAUDE_KEYCHAIN_ACCESS";
#[cfg(target_os = "macos")]
const CLAUDE_KEYCHAIN_SERVICE: &str = "Claude Code-credentials";
#[cfg(target_os = "macos")]
const MACOS_SECURITY_CLI: &str = "/usr/bin/security";

#[cfg(target_os = "macos")]
#[derive(Debug, Eq, PartialEq)]
struct MacOsKeychainCommand {
    program: &'static str,
    args: Vec<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd)]
pub enum ProviderUsageProvider {
    Claude,
    Codex,
    Antigravity,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ProviderUsageStatus {
    Idle,
    Fetching,
    Ok,
    Error,
    Unavailable,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProviderUsageWindow {
    pub used_percent: u32,
    pub window_minutes: u32,
    pub resets_at: Option<OffsetDateTime>,
    pub reset_description: Option<String>,
}

/// One quota group of a provider that reports several (Antigravity: one per model family).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProviderUsageWindowGroup {
    /// `gemini`, `third-party` or `other`.
    pub id: &'static str,
    pub label: &'static str,
    pub session: Option<ProviderUsageWindow>,
    pub weekly: Option<ProviderUsageWindow>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RateLimitResetCredits {
    pub available_count: u32,
    pub total_earned_count: Option<u32>,
    pub next_expires_at: Option<OffsetDateTime>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProviderUsageSnapshot {
    pub provider: ProviderUsageProvider,
    pub status: ProviderUsageStatus,
    pub session: Option<ProviderUsageWindow>,
    pub weekly: Option<ProviderUsageWindow>,
    pub fable_weekly: Option<ProviderUsageWindow>,
    pub window_groups: Vec<ProviderUsageWindowGroup>,
    pub plan_type: Option<String>,
    pub rate_limit_reset_credits: Option<RateLimitResetCredits>,
    pub updated_at: OffsetDateTime,
    pub error: Option<String>,
    pub metadata: BTreeMap<String, String>,
    pub usage_access: Option<crate::server_settings::ProviderUsageAccess>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProviderUsageResult {
    pub read_at: OffsetDateTime,
    pub is_fetching: bool,
    pub providers: Vec<ProviderUsageSnapshot>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CodexRateLimitResetOutcome {
    Reset,
    NothingToReset,
    NoCredit,
    AlreadyRedeemed,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ConsumeCodexRateLimitResetResult {
    pub outcome: CodexRateLimitResetOutcome,
    pub usage: ProviderUsageResult,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderUsageResetErrorCode {
    UsageAccessDenied,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProviderUsageCommandError {
    pub message: String,
    pub code: Option<ProviderUsageResetErrorCode>,
}

impl ProviderUsageCommandError {
    #[must_use]
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            code: None,
        }
    }

    #[must_use]
    pub fn usage_access_denied(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            code: Some(ProviderUsageResetErrorCode::UsageAccessDenied),
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProviderUsageFetchError {
    pub message: String,
}

impl ProviderUsageFetchError {
    #[must_use]
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

#[derive(Clone)]
enum ClaudeCredentialStore {
    File(PathBuf),
    #[cfg(target_os = "macos")]
    Keychain {
        account: String,
        service: String,
    },
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct ClaudeCredentialStoreSelection {
    file: bool,
    keychain: bool,
}

fn select_claude_credential_stores(
    has_credentials_path: bool,
    keychain_access: Option<&OsStr>,
) -> ClaudeCredentialStoreSelection {
    let keychain_access_enabled = matches!(
        keychain_access.and_then(OsStr::to_str),
        None | Some("enabled")
    );
    ClaudeCredentialStoreSelection {
        file: has_credentials_path,
        keychain: keychain_access_enabled,
    }
}

#[derive(Debug)]
struct ClaudeUsageAttemptError {
    message: String,
    status: Option<u16>,
}

impl ClaudeUsageAttemptError {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            status: None,
        }
    }

    fn http(status: u16) -> Self {
        Self {
            message: format!("Claude usage request failed with HTTP {status}."),
            status: Some(status),
        }
    }
}

impl From<ClaudeUsageAttemptError> for ProviderUsageFetchError {
    fn from(error: ClaudeUsageAttemptError) -> Self {
        Self::new(error.message)
    }
}

type FetchFuture =
    Pin<Box<dyn Future<Output = Result<ProviderUsageSnapshot, ProviderUsageFetchError>> + Send>>;
type ConsumeCodexResetFuture = Pin<
    Box<dyn Future<Output = Result<CodexRateLimitResetOutcome, ProviderUsageCommandError>> + Send>,
>;
type ConsumeCodexReset =
    Arc<dyn Fn(String, codex_backend::CodexAccessGate) -> ConsumeCodexResetFuture + Send + Sync>;

#[derive(Clone)]
pub struct ProviderUsageFetcher {
    pub provider: ProviderUsageProvider,
    pub fetch: Arc<dyn Fn() -> FetchFuture + Send + Sync>,
}

#[derive(Default)]
struct ProviderUsageState {
    usage_access: crate::server_settings::UsageAccessSettings,
    snapshots: BTreeMap<ProviderUsageProvider, ProviderUsageSnapshot>,
    active_refreshes: usize,
    next_refresh_generation: u128,
    provider_refresh_generations: BTreeMap<ProviderUsageProvider, u128>,
    provider_worker_abort_handles:
        BTreeMap<ProviderUsageProvider, BTreeMap<u128, tokio::task::AbortHandle>>,
    next_codex_reset_id: u64,
    codex_reset_abort_handles: BTreeMap<u64, tokio::task::AbortHandle>,
    refresh_started_at_ms: BTreeMap<u128, i64>,
}

impl ProviderUsageState {
    fn remove_worker_abort_handle(
        &mut self,
        provider: ProviderUsageProvider,
        refresh_generation: u128,
    ) {
        if let Some(handles) = self.provider_worker_abort_handles.get_mut(&provider) {
            handles.remove(&refresh_generation);
            if handles.is_empty() {
                self.provider_worker_abort_handles.remove(&provider);
            }
        }
    }
}

#[derive(Clone)]
pub struct ProviderUsageService {
    fetchers: Arc<BTreeMap<ProviderUsageProvider, ProviderUsageFetcher>>,
    now: Arc<dyn Fn() -> OffsetDateTime + Send + Sync>,
    state: Arc<Mutex<ProviderUsageState>>,
    codex_access_epoch: Arc<AtomicU64>,
    consume_codex_reset: ConsumeCodexReset,
    codex_reset_lock: Arc<Mutex<()>>,
}

struct CodexResetWorkerGuard {
    state: Arc<Mutex<ProviderUsageState>>,
    reset_id: u64,
    abort_handle: Option<tokio::task::AbortHandle>,
}

impl CodexResetWorkerGuard {
    fn disarm(&mut self) {
        self.abort_handle = None;
    }
}

impl Drop for CodexResetWorkerGuard {
    fn drop(&mut self) {
        if let Some(handle) = self.abort_handle.take() {
            handle.abort();
            if let Ok(mut state) = self.state.try_lock() {
                state.codex_reset_abort_handles.remove(&self.reset_id);
            } else if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                let state = Arc::clone(&self.state);
                let reset_id = self.reset_id;
                runtime.spawn(async move {
                    state
                        .lock()
                        .await
                        .codex_reset_abort_handles
                        .remove(&reset_id);
                });
            }
        }
    }
}

#[derive(Clone, Copy)]
enum RefreshPolicy {
    Throttled,
    Forced,
}

impl ProviderUsageService {
    #[must_use]
    pub fn new(
        fetchers: Vec<ProviderUsageFetcher>,
        now: Arc<dyn Fn() -> OffsetDateTime + Send + Sync>,
    ) -> Self {
        Self::with_usage_access_consent(
            fetchers,
            now,
            crate::server_settings::UsageAccessSettings::all_allowed(),
        )
    }

    #[must_use]
    pub fn with_usage_access_consent(
        fetchers: Vec<ProviderUsageFetcher>,
        now: Arc<dyn Fn() -> OffsetDateTime + Send + Sync>,
        initial_consent: crate::server_settings::UsageAccessSettings,
    ) -> Self {
        Self {
            fetchers: Arc::new(
                fetchers
                    .into_iter()
                    .map(|fetcher| (fetcher.provider, fetcher))
                    .collect(),
            ),
            now,
            state: Arc::new(Mutex::new(ProviderUsageState {
                usage_access: initial_consent,
                ..ProviderUsageState::default()
            })),
            codex_access_epoch: Arc::new(AtomicU64::new(0)),
            consume_codex_reset: production_codex_rate_limit_reset_consumer(),
            codex_reset_lock: Arc::new(Mutex::new(())),
        }
    }

    pub async fn on_usage_access_changed(&self, next: crate::server_settings::UsageAccessSettings) {
        let mut state = self.state.lock().await;
        let previous_codex_access = state.usage_access.codex;
        state.usage_access = next;
        for (provider, access) in [
            (ProviderUsageProvider::Claude, next.claude),
            (ProviderUsageProvider::Codex, next.codex),
        ] {
            if access != crate::server_settings::ProviderUsageAccess::Allow {
                if provider == ProviderUsageProvider::Codex
                    && previous_codex_access == crate::server_settings::ProviderUsageAccess::Allow
                {
                    self.codex_access_epoch.fetch_add(1, Ordering::Release);
                }
                state.snapshots.remove(&provider);
                state.provider_refresh_generations.remove(&provider);
                if let Some(handles) = state.provider_worker_abort_handles.remove(&provider) {
                    for (_, handle) in handles {
                        handle.abort();
                    }
                }
                if provider == ProviderUsageProvider::Codex {
                    for (_, handle) in std::mem::take(&mut state.codex_reset_abort_handles) {
                        handle.abort();
                    }
                }
            }
        }
    }

    #[cfg(test)]
    #[must_use]
    fn with_codex_rate_limit_reset_consumer<F, Fut>(mut self, consume: F) -> Self
    where
        F: Fn(String) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<CodexRateLimitResetOutcome, ProviderUsageCommandError>>
            + Send
            + 'static,
    {
        self.consume_codex_reset = Arc::new(move |request_id, _gate| Box::pin(consume(request_id)));
        self
    }

    pub async fn read(&self) -> ProviderUsageResult {
        self.read_selected(None).await
    }

    /// The legacy providers, plus any other provider the request names: a client that does not
    /// know a provider never receives it, because it would fail to decode the whole result.
    pub async fn read_selected(
        &self,
        selected: Option<&[ProviderUsageProvider]>,
    ) -> ProviderUsageResult {
        let read_at = (self.now)();
        let state = self.state.lock().await;
        ProviderUsageResult {
            read_at,
            is_fetching: state.active_refreshes > 0,
            providers: response_providers(selected)
                .into_iter()
                .map(|provider| {
                    let consent = usage_access_for_provider(state.usage_access, provider);
                    let mut snapshot = match consent {
                        Some(crate::server_settings::ProviderUsageAccess::Ask) => {
                            unavailable_snapshot(
                                provider,
                                read_at,
                                "Provider usage access has not been allowed.",
                            )
                        }
                        Some(crate::server_settings::ProviderUsageAccess::Deny) => {
                            unavailable_snapshot(
                                provider,
                                read_at,
                                "Provider usage access is denied.",
                            )
                        }
                        Some(crate::server_settings::ProviderUsageAccess::Allow) | None => {
                            state.snapshots.get(&provider).cloned().unwrap_or_else(|| {
                                let message = if provider == ProviderUsageProvider::Antigravity {
                                    antigravity::MESSAGE_UNAVAILABLE
                                } else {
                                    "Provider usage has not been fetched yet."
                                };
                                unavailable_snapshot(provider, read_at, message)
                            })
                        }
                    };
                    snapshot = apply_staleness(snapshot, read_at);
                    snapshot.usage_access = consent;
                    snapshot
                })
                .collect(),
        }
    }

    pub async fn refresh(
        &self,
        selected_providers: Option<Vec<ProviderUsageProvider>>,
    ) -> ProviderUsageResult {
        self.refresh_with_policy(selected_providers, RefreshPolicy::Throttled)
            .await
    }

    pub async fn refresh_forced(
        &self,
        selected_providers: Option<Vec<ProviderUsageProvider>>,
    ) -> ProviderUsageResult {
        self.refresh_with_policy(selected_providers, RefreshPolicy::Forced)
            .await
    }

    pub async fn consume_codex_rate_limit_reset(
        &self,
        request_id: &str,
    ) -> Result<ConsumeCodexRateLimitResetResult, ProviderUsageCommandError> {
        let request_id = request_id.trim();
        if request_id.is_empty() {
            return Err(ProviderUsageCommandError::new(
                "Codex reset request ID is required.",
            ));
        }
        {
            let state = self.state.lock().await;
            if state.usage_access.codex != crate::server_settings::ProviderUsageAccess::Allow {
                return Err(ProviderUsageCommandError::usage_access_denied(
                    "Codex usage access is not allowed.",
                ));
            }
        }
        let redemption_guard = Arc::clone(&self.codex_reset_lock).lock_owned().await;
        let (reset_id, mut worker, abort_handle) = {
            let mut state = self.state.lock().await;
            if state.usage_access.codex != crate::server_settings::ProviderUsageAccess::Allow {
                return Err(ProviderUsageCommandError::usage_access_denied(
                    "Codex usage access is not allowed.",
                ));
            }
            let codex_access_gate = codex_backend::CodexAccessGate::new(
                Arc::clone(&self.codex_access_epoch),
                self.codex_access_epoch.load(Ordering::Acquire),
            );
            state.next_codex_reset_id = state.next_codex_reset_id.saturating_add(1);
            let reset_id = state.next_codex_reset_id;
            let consume_codex_reset = self.consume_codex_reset.clone();
            let owned_request_id = request_id.to_owned();
            let worker = tokio::spawn(async move {
                let result = codex_backend::scope_codex_access_gate(
                    codex_access_gate.clone(),
                    consume_codex_reset(owned_request_id, codex_access_gate),
                )
                .await;
                (result, redemption_guard)
            });
            let abort_handle = worker.abort_handle();
            state
                .codex_reset_abort_handles
                .insert(reset_id, abort_handle.clone());
            (reset_id, worker, abort_handle)
        };
        let mut guard = CodexResetWorkerGuard {
            state: Arc::clone(&self.state),
            reset_id,
            abort_handle: Some(abort_handle),
        };
        let worker_result = (&mut worker).await;
        self.state
            .lock()
            .await
            .codex_reset_abort_handles
            .remove(&reset_id);
        guard.disarm();
        let (outcome, _redemption_guard) = match worker_result {
            Ok((result, redemption_guard)) => (result?, redemption_guard),
            Err(join_err) if join_err.is_cancelled() => {
                return Err(ProviderUsageCommandError::usage_access_denied(
                    "Codex usage access is not allowed.",
                ));
            }
            Err(join_err) if join_err.is_panic() => {
                std::panic::resume_unwind(join_err.into_panic());
            }
            Err(_) => {
                return Err(ProviderUsageCommandError::new(
                    "Codex reset request failed.",
                ));
            }
        };
        let usage = self
            .refresh_with_policy(
                Some(vec![ProviderUsageProvider::Codex]),
                RefreshPolicy::Forced,
            )
            .await;
        Ok(ConsumeCodexRateLimitResetResult { outcome, usage })
    }

    async fn refresh_with_policy(
        &self,
        selected_providers: Option<Vec<ProviderUsageProvider>>,
        policy: RefreshPolicy,
    ) -> ProviderUsageResult {
        // Nothing to fetch: answer from the cache without taking the 30-second slot.
        if selected_providers.as_ref().is_some_and(Vec::is_empty) {
            return self.read_selected(Some(&[])).await;
        }
        // Antigravity quota polling (`agy -p "/usage"`) has been removed (#429): never spawn a
        // fetcher or consume the Claude/Codex refresh throttle for an Antigravity-only request.
        if let Some(named) = selected_providers {
            let pollable: Vec<_> = named
                .iter()
                .copied()
                .filter(|provider| *provider != ProviderUsageProvider::Antigravity)
                .collect();
            if pollable.is_empty() {
                return self.read_selected(Some(&named)).await;
            }
            return self
                .refresh_legacy(Some(pollable), Some(named), policy)
                .await;
        }
        self.refresh_legacy(None, None, policy).await
    }

    /// Runtime shutdown hook kept for teardown sequencing before process ownership freezes.
    pub async fn shutdown(&self) {}

    async fn refresh_legacy(
        &self,
        pollable_providers: Option<Vec<ProviderUsageProvider>>,
        requested_providers: Option<Vec<ProviderUsageProvider>>,
        policy: RefreshPolicy,
    ) -> ProviderUsageResult {
        let (caller_lifetime, caller_dropped) = tokio::sync::oneshot::channel();
        let service = self.clone();
        let operation = tokio::spawn(async move {
            service
                .run_refresh_operation(
                    pollable_providers,
                    requested_providers,
                    policy,
                    caller_dropped,
                )
                .await
        });
        let result = operation
            .await
            .expect("provider usage refresh supervisor panicked");
        drop(caller_lifetime);
        result
    }

    async fn run_refresh_operation(
        &self,
        pollable_providers: Option<Vec<ProviderUsageProvider>>,
        requested_providers: Option<Vec<ProviderUsageProvider>>,
        policy: RefreshPolicy,
        mut caller_dropped: tokio::sync::oneshot::Receiver<()>,
    ) -> ProviderUsageResult {
        let read_at = (self.now)();
        let now_ms = unix_timestamp_ms(read_at);
        let candidates = pollable_providers.unwrap_or_else(providers);
        let (refresh_generation, allowed, workers) = {
            let mut state = self.state.lock().await;
            let mut allowed = Vec::with_capacity(candidates.len());
            for provider in candidates {
                if !allowed.contains(&provider)
                    && usage_access_for_provider(state.usage_access, provider)
                        == Some(crate::server_settings::ProviderUsageAccess::Allow)
                {
                    allowed.push(provider);
                }
            }
            if allowed.is_empty() {
                return drop_and_read_selected(state, self, requested_providers.as_deref()).await;
            }
            state.refresh_started_at_ms.retain(|_, started_at_ms| {
                now_ms.saturating_sub(*started_at_ms) < MIN_MANUAL_REFRESH_MS
            });
            if matches!(policy, RefreshPolicy::Throttled)
                && state.refresh_started_at_ms.last_key_value().is_some()
            {
                return drop_and_read_selected(state, self, requested_providers.as_deref()).await;
            }
            state.active_refreshes = state.active_refreshes.saturating_add(1);
            state.next_refresh_generation = state.next_refresh_generation.saturating_add(1);
            let refresh_generation = state.next_refresh_generation;
            state
                .refresh_started_at_ms
                .insert(refresh_generation, now_ms);
            let codex_access_gate = allowed.contains(&ProviderUsageProvider::Codex).then(|| {
                codex_backend::CodexAccessGate::new(
                    Arc::clone(&self.codex_access_epoch),
                    self.codex_access_epoch.load(Ordering::Acquire),
                )
            });
            let mut workers = Vec::with_capacity(allowed.len());
            for &provider in &allowed {
                state
                    .provider_refresh_generations
                    .insert(provider, refresh_generation);
                let service = self.clone();
                let worker_gate = (provider == ProviderUsageProvider::Codex)
                    .then(|| codex_access_gate.clone())
                    .flatten();
                let worker = tokio::spawn(async move {
                    if let Some(gate) = worker_gate {
                        codex_backend::scope_codex_access_gate(
                            gate,
                            service.fetch_single_provider_snapshot(provider, read_at),
                        )
                        .await
                    } else {
                        service
                            .fetch_single_provider_snapshot(provider, read_at)
                            .await
                    }
                });
                state
                    .provider_worker_abort_handles
                    .entry(provider)
                    .or_default()
                    .insert(refresh_generation, worker.abort_handle());
                workers.push(worker);
            }
            (refresh_generation, allowed, workers)
        };

        let abort_handles: Vec<_> = workers
            .iter()
            .map(tokio::task::JoinHandle::abort_handle)
            .collect();
        let all_workers = futures_util::future::join_all(workers);
        tokio::pin!(all_workers);
        tokio::select! {
            biased;
            _ = &mut caller_dropped => {
                for handle in &abort_handles {
                    handle.abort();
                }
                let _ = all_workers.await;
                self.cancel_refresh(refresh_generation, &allowed, requested_providers.as_deref()).await
            }
            worker_results = &mut all_workers => {
                let mut next_snapshots = Vec::with_capacity(worker_results.len());
                for worker_result in worker_results {
                    match worker_result {
                        Ok(pair) => next_snapshots.push(pair),
                        Err(error) if error.is_cancelled() => {}
                        Err(error) => {
                            self.cancel_refresh(
                                refresh_generation,
                                &allowed,
                                requested_providers.as_deref(),
                            )
                            .await;
                            panic!("provider usage refresh worker failed: {error}");
                        }
                    }
                }
                if next_snapshots.is_empty() {
                    return self
                        .cancel_refresh(
                            refresh_generation,
                            &allowed,
                            requested_providers.as_deref(),
                        )
                        .await;
                }
                self.commit_refresh(
                    refresh_generation,
                    &allowed,
                    next_snapshots,
                    requested_providers.as_deref(),
                )
                .await
            }
        }
    }

    async fn fetch_single_provider_snapshot(
        &self,
        provider: ProviderUsageProvider,
        read_at: OffsetDateTime,
    ) -> (ProviderUsageProvider, ProviderUsageSnapshot) {
        let snapshot = match self.fetchers.get(&provider) {
            Some(fetcher) => match tokio::time::timeout(USAGE_TIMEOUT, (fetcher.fetch)()).await {
                Ok(Ok(snapshot)) => snapshot,
                Ok(Err(error)) => error_snapshot(provider, read_at, error.message),
                Err(_) => error_snapshot(
                    provider,
                    read_at,
                    "Provider usage request timed out.".to_owned(),
                ),
            },
            None => {
                unavailable_snapshot(provider, read_at, "Provider usage fetcher is unavailable.")
            }
        };
        (provider, snapshot)
    }

    async fn commit_refresh(
        &self,
        refresh_generation: u128,
        allowed: &[ProviderUsageProvider],
        next_snapshots: Vec<(ProviderUsageProvider, ProviderUsageSnapshot)>,
        requested_providers: Option<&[ProviderUsageProvider]>,
    ) -> ProviderUsageResult {
        let mut state = self.state.lock().await;
        for provider in allowed {
            state.remove_worker_abort_handle(*provider, refresh_generation);
        }
        for (requested_provider, snapshot) in next_snapshots {
            if snapshot.provider != requested_provider
                || state.provider_refresh_generations.get(&requested_provider)
                    != Some(&refresh_generation)
                || usage_access_for_provider(state.usage_access, requested_provider)
                    != Some(crate::server_settings::ProviderUsageAccess::Allow)
            {
                continue;
            }
            let prior = state.snapshots.get(&requested_provider);
            let snapshot = retain_last_good_usage(prior, snapshot);
            state.snapshots.insert(requested_provider, snapshot);
        }
        state.active_refreshes = state.active_refreshes.saturating_sub(1);
        drop_and_read_selected(state, self, requested_providers).await
    }

    async fn cancel_refresh(
        &self,
        refresh_generation: u128,
        selected: &[ProviderUsageProvider],
        requested_providers: Option<&[ProviderUsageProvider]>,
    ) -> ProviderUsageResult {
        let mut state = self.state.lock().await;
        state.active_refreshes = state.active_refreshes.saturating_sub(1);
        state.refresh_started_at_ms.remove(&refresh_generation);
        for provider in selected {
            if state.provider_refresh_generations.get(provider) == Some(&refresh_generation) {
                state.provider_refresh_generations.remove(provider);
            }
            state.remove_worker_abort_handle(*provider, refresh_generation);
        }
        drop_and_read_selected(state, self, requested_providers).await
    }
}

fn production_codex_rate_limit_reset_consumer() -> ConsumeCodexReset {
    Arc::new(|request_id, gate| {
        Box::pin(async move {
            if !gate.is_allowed() {
                return Err(ProviderUsageCommandError::usage_access_denied(
                    "Codex usage access is not allowed.",
                ));
            }
            let codex_home = std::env::var_os("CODEX_HOME")
                .map(PathBuf::from)
                .or_else(|| dirs::home_dir().map(|home| home.join(".codex")))
                .ok_or_else(|| {
                    ProviderUsageCommandError::new("Codex backend credentials are unavailable.")
                })?;
            codex_backend::consume_codex_rate_limit_reset_credit_with_gate(
                &codex_home,
                &codex_backend::CodexBackendEndpoints::production(),
                USAGE_TIMEOUT,
                &request_id,
                Some(gate),
            )
            .await
        })
    })
}

#[must_use]
pub fn production_fetchers(
    _settings: crate::server_settings::ProviderSettingsStore,
    _attribution: Option<crate::diagnostics::ProcessAttributionRegistry>,
) -> Vec<ProviderUsageFetcher> {
    vec![claude_fetcher(), codex_fetcher()]
}

fn claude_fetcher() -> ProviderUsageFetcher {
    ProviderUsageFetcher {
        provider: ProviderUsageProvider::Claude,
        fetch: Arc::new(|| Box::pin(fetch_claude_usage())),
    }
}

fn codex_fetcher() -> ProviderUsageFetcher {
    ProviderUsageFetcher {
        provider: ProviderUsageProvider::Codex,
        fetch: Arc::new(|| Box::pin(fetch_codex_usage())),
    }
}

async fn fetch_claude_usage() -> Result<ProviderUsageSnapshot, ProviderUsageFetchError> {
    let now = OffsetDateTime::now_utc();
    let config_directory = std::env::var_os("CLAUDE_CONFIG_DIR")
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|home| home.join(".claude")));
    let credentials_path = config_directory
        .as_ref()
        .map(|directory| directory.join(".credentials.json"));
    let store_selection = select_claude_credential_stores(
        credentials_path.is_some(),
        crate::environment_identity::bibcode_env_var(CLAUDE_KEYCHAIN_ACCESS_ENV).as_deref(),
    );
    #[cfg(target_os = "macos")]
    let mut stores = Vec::new();
    #[cfg(not(target_os = "macos"))]
    let mut stores = Vec::new();
    #[cfg(not(target_os = "macos"))]
    let _ = store_selection.keychain;
    #[cfg(target_os = "macos")]
    if store_selection.keychain
        && let Some(account) = claude_keychain_account()
    {
        stores.extend(
            claude_keychain_services(config_directory.as_ref().and_then(|path| path.to_str()))
                .into_iter()
                .map(|service| ClaudeCredentialStore::Keychain {
                    account: account.clone(),
                    service,
                }),
        );
    }
    if store_selection.file
        && let Some(credentials_path) = credentials_path
    {
        stores.push(ClaudeCredentialStore::File(credentials_path));
    }

    fetch_claude_usage_from_stores(stores, CLAUDE_USAGE_URL, now, USAGE_TIMEOUT).await
}

async fn fetch_claude_usage_from_stores(
    stores: Vec<ClaudeCredentialStore>,
    usage_url: &str,
    now: OffsetDateTime,
    timeout: Duration,
) -> Result<ProviderUsageSnapshot, ProviderUsageFetchError> {
    let mut attempted_tokens = BTreeSet::new();
    let mut last_unauthorized = None;
    for store in stores {
        let credentials = match store.load().await {
            Ok(Some(credentials)) => credentials,
            Ok(None) => continue,
            Err(error) => return Err(error),
        };
        let Some(token) = claude_oauth_access_token(&credentials) else {
            continue;
        };
        if !attempted_tokens.insert(token.clone()) {
            continue;
        }
        match request_claude_usage(usage_url, &token, now, timeout).await {
            Ok(snapshot) => return Ok(snapshot),
            Err(error) if error.status == Some(401) => last_unauthorized = Some(error),
            Err(error) => return Err(error.into()),
        }
    }

    if let Some(error) = last_unauthorized {
        return Err(error.into());
    }

    Ok(unavailable_snapshot(
        ProviderUsageProvider::Claude,
        now,
        "Claude OAuth credentials were not found.",
    ))
}

#[cfg(test)]
async fn fetch_claude_usage_from_store(
    store: ClaudeCredentialStore,
    usage_url: &str,
    now: OffsetDateTime,
    timeout: Duration,
) -> Result<ProviderUsageSnapshot, ProviderUsageFetchError> {
    let credentials = store
        .load()
        .await?
        .ok_or_else(|| ProviderUsageFetchError::new("Claude OAuth credentials were not found."))?;
    fetch_claude_usage_from_credentials(&credentials, usage_url, now, timeout)
        .await
        .map_err(Into::into)
}

#[cfg(test)]
async fn fetch_claude_usage_from_credentials(
    credentials: &Value,
    usage_url: &str,
    now: OffsetDateTime,
    timeout: Duration,
) -> Result<ProviderUsageSnapshot, ClaudeUsageAttemptError> {
    let token = claude_oauth_access_token(credentials).ok_or_else(|| {
        ClaudeUsageAttemptError::new("Claude OAuth credentials contain no access token.")
    })?;
    request_claude_usage(usage_url, &token, now, timeout).await
}

async fn request_claude_usage(
    url: &str,
    token: &str,
    now: OffsetDateTime,
    timeout: Duration,
) -> Result<ProviderUsageSnapshot, ClaudeUsageAttemptError> {
    let client = reqwest::Client::builder()
        .timeout(timeout)
        .build()
        .map_err(|error| ClaudeUsageAttemptError::new(error.to_string()))?;
    let response = client
        .get(url)
        .bearer_auth(token)
        .header("anthropic-beta", "oauth-2025-04-20")
        .header("User-Agent", "claude-code/2.1.0")
        .send()
        .await
        .map_err(|error| ClaudeUsageAttemptError::new(error.to_string()))?;
    if !response.status().is_success() {
        return Err(ClaudeUsageAttemptError::http(response.status().as_u16()));
    }
    let payload = response
        .json::<Value>()
        .await
        .map_err(|error| ClaudeUsageAttemptError::new(error.to_string()))?;
    Ok(map_claude_usage(&payload, now))
}

#[cfg(test)]
fn select_claude_oauth_token(
    credentials_file: Option<&str>,
    keychain_credentials: Option<&str>,
) -> Option<String> {
    [credentials_file, keychain_credentials]
        .into_iter()
        .flatten()
        .filter_map(|raw| serde_json::from_str::<Value>(raw).ok())
        .find_map(|credentials| claude_oauth_access_token(&credentials))
}

fn claude_oauth_access_token(credentials: &Value) -> Option<String> {
    credentials
        .pointer("/claudeAiOauth/accessToken")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
}

impl ClaudeCredentialStore {
    async fn load(&self) -> Result<Option<Value>, ProviderUsageFetchError> {
        match self {
            Self::File(path) => {
                #[cfg(feature = "hermetic-test-guard")]
                if !crate::hermetic_guard::credential_path_allowed("claude credentials", path) {
                    return Ok(None);
                }
                match tokio::fs::read_to_string(path).await {
                    Ok(raw) => serde_json::from_str(&raw)
                        .map(Some)
                        .map_err(|error| ProviderUsageFetchError::new(error.to_string())),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
                    Err(error) => Err(ProviderUsageFetchError::new(error.to_string())),
                }
            }
            #[cfg(target_os = "macos")]
            Self::Keychain { account, service } => {
                read_claude_keychain_credentials(account, service)
                    .await
                    .map(|raw| {
                        serde_json::from_str(&raw)
                            .map_err(|error| ProviderUsageFetchError::new(error.to_string()))
                    })
                    .transpose()
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn claude_keychain_account() -> Option<String> {
    std::env::var("USER")
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .or_else(|| {
            dirs::home_dir()?
                .file_name()?
                .to_str()
                .map(ToOwned::to_owned)
        })
}

#[cfg(target_os = "macos")]
fn claude_keychain_services(config_directory: Option<&str>) -> Vec<String> {
    let mut services = Vec::new();
    if let Some(config_directory) = config_directory {
        let digest = Sha256::digest(config_directory.as_bytes());
        services.push(format!(
            "{CLAUDE_KEYCHAIN_SERVICE}-{:02x}{:02x}{:02x}{:02x}",
            digest[0], digest[1], digest[2], digest[3]
        ));
    }
    if !services
        .iter()
        .any(|service| service == CLAUDE_KEYCHAIN_SERVICE)
    {
        services.push(CLAUDE_KEYCHAIN_SERVICE.to_owned());
    }
    services
}

#[cfg(target_os = "macos")]
async fn read_claude_keychain_credentials(account: &str, service: &str) -> Option<String> {
    execute_claude_keychain_read(claude_keychain_read_command(account, service)).await
}

#[cfg(target_os = "macos")]
async fn execute_claude_keychain_read(command_spec: MacOsKeychainCommand) -> Option<String> {
    #[cfg(feature = "hermetic-test-guard")]
    if !crate::hermetic_guard::refuse_access(
        "macOS keychain",
        std::path::Path::new(command_spec.program),
    ) {
        return None;
    }
    let mut command = Command::new(command_spec.program);
    configure_background_command(&mut command);
    command
        .args(command_spec.args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let output = command.output().await.ok()?;
    decode_claude_keychain_credentials(output.status.success(), output.stdout)
}

#[cfg(target_os = "macos")]
fn claude_keychain_read_command(account: &str, service: &str) -> MacOsKeychainCommand {
    MacOsKeychainCommand {
        program: MACOS_SECURITY_CLI,
        args: ["find-generic-password", "-a", account, "-s", service, "-w"]
            .into_iter()
            .map(ToOwned::to_owned)
            .collect(),
    }
}

#[cfg(target_os = "macos")]
fn decode_claude_keychain_credentials(success: bool, bytes: Vec<u8>) -> Option<String> {
    success.then(|| String::from_utf8(bytes).ok()).flatten()
}

async fn fetch_codex_usage() -> Result<ProviderUsageSnapshot, ProviderUsageFetchError> {
    let gate = codex_backend::current_codex_access_gate();
    if gate.as_ref().is_some_and(|gate| !gate.is_allowed()) {
        return Err(ProviderUsageFetchError::new(
            "Codex usage access is not allowed.",
        ));
    }
    let now = OffsetDateTime::now_utc();
    let codex_home = match std::env::var_os("CODEX_HOME") {
        Some(home) => Some(PathBuf::from(home)),
        None => dirs::home_dir().map(|home| home.join(".codex")),
    };
    if !codex_home
        .as_ref()
        .is_some_and(|home| home.join("auth.json").is_file())
    {
        return Ok(unavailable_snapshot(
            ProviderUsageProvider::Codex,
            now,
            "Codex not signed in.",
        ));
    }
    let codex_home = codex_home.expect("Codex home exists when auth.json is present");
    match codex_backend::fetch_codex_backend_usage_with_gate(
        &codex_home,
        &codex_backend::CodexBackendEndpoints::production(),
        USAGE_TIMEOUT,
        gate.clone(),
    )
    .await
    {
        codex_backend::CodexBackendFetch::Success(usage) => {
            return Ok(ProviderUsageSnapshot {
                provider: ProviderUsageProvider::Codex,
                status: ProviderUsageStatus::Ok,
                session: usage.session,
                weekly: usage.weekly,
                fable_weekly: None,
                window_groups: Vec::new(),
                plan_type: Some(usage.plan_type),
                rate_limit_reset_credits: usage.rate_limit_reset_credits,
                updated_at: now,
                error: None,
                metadata: [("source".to_owned(), "backend".to_owned())]
                    .into_iter()
                    .collect(),
                usage_access: None,
            });
        }
        codex_backend::CodexBackendFetch::Fallback(_) => {}
    }
    if gate.as_ref().is_some_and(|gate| !gate.is_allowed()) {
        return Err(ProviderUsageFetchError::new(
            "Codex usage access is not allowed.",
        ));
    }
    fetch_codex_usage_via_app_server(now).await
}

async fn fetch_codex_usage_via_app_server(
    now: OffsetDateTime,
) -> Result<ProviderUsageSnapshot, ProviderUsageFetchError> {
    let binary = match std::env::var("CODEX_BIN") {
        Ok(binary) => binary,
        Err(_) => "codex".to_owned(),
    };
    let executable = resolve_provider_executable(&binary).ok_or_else(|| {
        ProviderUsageFetchError::new(format!("Codex executable was not found: {binary}"))
    })?;
    let launch = prepare_provider_launch(
        &executable,
        ["-s", "read-only", "-a", "untrusted", "app-server"],
    )
    .map_err(ProviderUsageFetchError::new)?;
    let mut command = Command::new(launch.program);
    configure_background_command(&mut command);
    command
        .args(launch.args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    sanitize_provider_subprocess_environment(&mut command);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => return Err(ProviderUsageFetchError::new(error.to_string())),
    };
    let mut stdin = match child.stdin.take() {
        Some(stdin) => stdin,
        None => {
            return Err(ProviderUsageFetchError::new(
                "Codex app-server stdin is unavailable.",
            ));
        }
    };
    let stdout = match child.stdout.take() {
        Some(stdout) => stdout,
        None => {
            return Err(ProviderUsageFetchError::new(
                "Codex app-server stdout is unavailable.",
            ));
        }
    };
    let operation = async {
        write_rpc(
            &mut stdin,
            &json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "clientInfo": {"name": "bibcode", "title": "BiBCode", "version": env!("CARGO_PKG_VERSION")},
                    "capabilities": {"experimentalApi": true}
                }
            }),
        )
        .await?;
        let mut lines = BufReader::new(stdout).lines();
        let initialized = read_rpc_result(&mut lines, 1).await?;
        if let Some(error) = initialized.get("error") {
            return Err(ProviderUsageFetchError::new(rpc_error(
                error,
                "Codex initialize failed.",
            )));
        }
        write_rpc(
            &mut stdin,
            &json!({"jsonrpc":"2.0","method":"initialized","params":{}}),
        )
        .await?;
        write_rpc(
            &mut stdin,
            &json!({"jsonrpc":"2.0","id":2,"method":"account/rateLimits/read","params":{}}),
        )
        .await?;
        let response = read_rpc_result(&mut lines, 2).await?;
        if let Some(error) = response.get("error") {
            return Err(ProviderUsageFetchError::new(rpc_error(
                error,
                "Codex rate-limit read failed.",
            )));
        }
        Ok(map_codex_usage(
            response.get("result").unwrap_or(&Value::Null),
            now,
        ))
    };
    let result = match tokio::time::timeout(USAGE_TIMEOUT, operation).await {
        Ok(result) => result,
        Err(_) => {
            return Err(ProviderUsageFetchError::new(
                "Codex app-server RPC timeout.",
            ));
        }
    };
    let _ = child.start_kill();
    let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
    result
}

async fn write_rpc(
    stdin: &mut tokio::process::ChildStdin,
    message: &Value,
) -> Result<(), ProviderUsageFetchError> {
    let mut bytes = match serde_json::to_vec(message) {
        Ok(bytes) => bytes,
        Err(error) => return Err(ProviderUsageFetchError::new(error.to_string())),
    };
    bytes.push(b'\n');
    match stdin.write_all(&bytes).await {
        Ok(()) => Ok(()),
        Err(error) => Err(ProviderUsageFetchError::new(error.to_string())),
    }
}

async fn read_rpc_result<R: tokio::io::AsyncBufRead + Unpin>(
    lines: &mut tokio::io::Lines<R>,
    id: i64,
) -> Result<Value, ProviderUsageFetchError> {
    while let Some(line) = match lines.next_line().await {
        Ok(line) => line,
        Err(error) => return Err(ProviderUsageFetchError::new(error.to_string())),
    } {
        let Ok(value) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if value.get("id").and_then(Value::as_i64) == Some(id) {
            return Ok(value);
        }
    }
    Err(ProviderUsageFetchError::new(
        "Codex app-server exited before replying.",
    ))
}

fn rpc_error(_value: &Value, fallback: &str) -> String {
    fallback.to_owned()
}

#[must_use]
pub fn map_claude_usage(payload: &Value, now: OffsetDateTime) -> ProviderUsageSnapshot {
    usage_snapshot(
        ProviderUsageProvider::Claude,
        map_window(payload.get("five_hour"), 300),
        map_window(payload.get("seven_day"), 10_080),
        extract_claude_fable_weekly(payload),
        now,
        [
            ("source", "oauth"),
            ("credentialSource", "credentials-file"),
        ],
        "Claude did not report usage windows.",
    )
}

fn map_codex_usage(payload: &Value, now: OffsetDateTime) -> ProviderUsageSnapshot {
    let mut snapshot = usage_snapshot(
        ProviderUsageProvider::Codex,
        map_window(payload.pointer("/rateLimits/primary"), 300),
        map_window(payload.pointer("/rateLimits/secondary"), 10_080),
        None,
        now,
        [("source", "app-server")],
        "Codex did not report rate-limit windows.",
    );
    snapshot.rate_limit_reset_credits = map_codex_app_server_reset_credits(payload);
    snapshot
}

fn map_codex_app_server_reset_credits(payload: &Value) -> Option<RateLimitResetCredits> {
    let raw = payload.get("rateLimitResetCredits")?.as_object()?;
    let available_count = raw.get("availableCount").and_then(nonnegative_count)?;
    let total_earned_count = raw.get("totalEarnedCount").and_then(nonnegative_count);
    let next_expires_at = raw.get("nextExpiresAt").and_then(parse_reset).or_else(|| {
        raw.get("credits")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|credit| {
                credit
                    .get("status")
                    .and_then(Value::as_str)
                    .is_some_and(|status| status.eq_ignore_ascii_case("available"))
            })
            .filter_map(|credit| credit.get("expiresAt").and_then(parse_reset))
            .min()
    });
    Some(RateLimitResetCredits {
        available_count,
        total_earned_count,
        next_expires_at,
    })
}

fn nonnegative_count(value: &Value) -> Option<u32> {
    let number = value.as_f64()?;
    if !number.is_finite() {
        return None;
    }
    Some(number.clamp(0.0, f64::from(u32::MAX)).floor() as u32)
}

fn usage_snapshot<const N: usize>(
    provider: ProviderUsageProvider,
    session: Option<ProviderUsageWindow>,
    weekly: Option<ProviderUsageWindow>,
    fable_weekly: Option<ProviderUsageWindow>,
    now: OffsetDateTime,
    metadata: [(&str, &str); N],
    unavailable_message: &str,
) -> ProviderUsageSnapshot {
    if session.is_none() && weekly.is_none() && fable_weekly.is_none() {
        return unavailable_snapshot(provider, now, unavailable_message);
    }
    ProviderUsageSnapshot {
        provider,
        status: ProviderUsageStatus::Ok,
        session,
        weekly,
        fable_weekly,
        window_groups: Vec::new(),
        plan_type: None,
        rate_limit_reset_credits: None,
        updated_at: now,
        error: None,
        metadata: metadata
            .into_iter()
            .map(|(key, value)| (key.to_owned(), value.to_owned()))
            .collect(),
        usage_access: None,
    }
}

fn map_window(value: Option<&Value>, window_minutes: u32) -> Option<ProviderUsageWindow> {
    let value = value?;
    let used_percent = value
        .get("percent")
        .or_else(|| value.get("utilization"))
        .or_else(|| value.get("used_percentage"))
        .or_else(|| value.get("usedPercent"))
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())?
        .clamp(0.0, 100.0)
        .round() as u32;
    Some(ProviderUsageWindow {
        used_percent,
        window_minutes,
        resets_at: value
            .get("resets_at")
            .or_else(|| value.get("resetsAt"))
            .and_then(parse_reset),
        reset_description: None,
    })
}

fn extract_claude_fable_weekly(payload: &Value) -> Option<ProviderUsageWindow> {
    payload
        .get("limits")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|limit| is_fable_weekly_limit(limit))
        .find_map(|limit| map_window(Some(limit), 10_080))
        .or_else(|| {
            ["fable_weekly", "fable_seven_day", "seven_day_fable"]
                .into_iter()
                .find_map(|key| map_window(payload.get(key), 10_080))
        })
}

fn is_fable_weekly_limit(limit: &Value) -> bool {
    if limit.get("kind").and_then(Value::as_str) != Some("weekly_scoped") {
        return false;
    }
    if !limit
        .get("percent")
        .and_then(Value::as_f64)
        .is_some_and(f64::is_finite)
    {
        return false;
    }
    limit
        .pointer("/scope/model/display_name")
        .and_then(Value::as_str)
        .is_some_and(|name| name.trim().eq_ignore_ascii_case("fable"))
}

fn parse_reset(value: &Value) -> Option<OffsetDateTime> {
    if let Some(number) = value.as_f64() {
        if !number.is_finite() {
            return None;
        }
        let seconds = if number < 10_000_000_000.0 {
            number
        } else {
            number / 1_000.0
        };
        return OffsetDateTime::from_unix_timestamp(seconds.trunc() as i64).ok();
    }
    let raw = value.as_str()?.trim();
    if let Ok(number) = raw.parse::<f64>() {
        return parse_reset(&json!(number));
    }
    OffsetDateTime::parse(raw, &time::format_description::well_known::Rfc3339).ok()
}

const fn usage_access_for_provider(
    settings: crate::server_settings::UsageAccessSettings,
    provider: ProviderUsageProvider,
) -> Option<crate::server_settings::ProviderUsageAccess> {
    match provider {
        ProviderUsageProvider::Claude => Some(settings.claude),
        ProviderUsageProvider::Codex => Some(settings.codex),
        ProviderUsageProvider::Antigravity => None,
    }
}

async fn drop_and_read_selected(
    state: tokio::sync::MutexGuard<'_, ProviderUsageState>,
    service: &ProviderUsageService,
    selected: Option<&[ProviderUsageProvider]>,
) -> ProviderUsageResult {
    drop(state);
    service.read_selected(selected).await
}

fn providers() -> Vec<ProviderUsageProvider> {
    vec![ProviderUsageProvider::Claude, ProviderUsageProvider::Codex]
}

/// The legacy pair, plus Antigravity only when the request names it.
fn response_providers(selected: Option<&[ProviderUsageProvider]>) -> Vec<ProviderUsageProvider> {
    let mut list = providers();
    if selected.is_some_and(|named| named.contains(&ProviderUsageProvider::Antigravity)) {
        list.push(ProviderUsageProvider::Antigravity);
    }
    list
}

fn unavailable_snapshot(
    provider: ProviderUsageProvider,
    now: OffsetDateTime,
    error: impl Into<String>,
) -> ProviderUsageSnapshot {
    ProviderUsageSnapshot {
        provider,
        status: ProviderUsageStatus::Unavailable,
        session: None,
        weekly: None,
        fable_weekly: None,
        window_groups: Vec::new(),
        plan_type: None,
        rate_limit_reset_credits: None,
        updated_at: now,
        error: Some(error.into()),
        metadata: BTreeMap::new(),
        usage_access: None,
    }
}

fn error_snapshot(
    provider: ProviderUsageProvider,
    now: OffsetDateTime,
    error: impl Into<String>,
) -> ProviderUsageSnapshot {
    ProviderUsageSnapshot {
        provider,
        status: ProviderUsageStatus::Error,
        session: None,
        weekly: None,
        fable_weekly: None,
        window_groups: Vec::new(),
        plan_type: None,
        rate_limit_reset_credits: None,
        updated_at: now,
        error: Some(error.into()),
        metadata: BTreeMap::new(),
        usage_access: None,
    }
}

fn apply_staleness(snapshot: ProviderUsageSnapshot, now: OffsetDateTime) -> ProviderUsageSnapshot {
    let age_ms = (now - snapshot.updated_at).whole_milliseconds();
    let expired = age_ms > i128::from(STALE_THRESHOLD_MS);
    if snapshot.provider == ProviderUsageProvider::Antigravity {
        // Its quota moves fast: expired data, also data retained on an error, is not shown.
        return if expired && has_usable_usage(&snapshot) {
            ProviderUsageSnapshot {
                status: ProviderUsageStatus::Unavailable,
                error: Some("Provider usage snapshot is stale.".to_owned()),
                window_groups: Vec::new(),
                ..snapshot
            }
        } else {
            snapshot
        };
    }
    if snapshot.status != ProviderUsageStatus::Ok || !expired {
        return snapshot;
    }
    ProviderUsageSnapshot {
        status: ProviderUsageStatus::Unavailable,
        error: Some("Provider usage snapshot is stale.".to_owned()),
        ..snapshot
    }
}

fn retain_last_good_usage(
    prior: Option<&ProviderUsageSnapshot>,
    failed: ProviderUsageSnapshot,
) -> ProviderUsageSnapshot {
    if failed.status != ProviderUsageStatus::Error {
        return failed;
    }
    let Some(prior) = prior.filter(|snapshot| has_usable_usage(snapshot)) else {
        return failed;
    };
    ProviderUsageSnapshot {
        provider: failed.provider,
        status: failed.status,
        error: failed.error,
        ..prior.clone()
    }
}

fn has_usable_usage(snapshot: &ProviderUsageSnapshot) -> bool {
    snapshot.session.is_some()
        || snapshot.weekly.is_some()
        || snapshot.fable_weekly.is_some()
        || !snapshot.window_groups.is_empty()
        || snapshot.plan_type.is_some()
        || snapshot.rate_limit_reset_credits.is_some()
}

fn unix_timestamp_ms(value: OffsetDateTime) -> i64 {
    let milliseconds = value.unix_timestamp_nanos() / 1_000_000;
    i64::try_from(milliseconds).unwrap_or_else(|_| {
        if milliseconds.is_negative() {
            i64::MIN
        } else {
            i64::MAX
        }
    })
}

#[cfg(test)]
mod tests {
    #[cfg(all(feature = "hermetic-test-guard", target_os = "macos"))]
    #[tokio::test]
    async fn hermetic_guard_refuses_keychain_before_executing_even_a_fixture_command() {
        let Some(executable) = crate::hermetic_guard::refusal_fixture(
            "provider_usage::tests::hermetic_guard_refuses_keychain_before_executing_even_a_fixture_command",
            "security",
        ) else {
            return;
        };
        // Exercise the production execution boundary with an owned tripwire;
        // no regression in the refusal can reach the real macOS keychain.
        let program = Box::leak(executable.display().to_string().into_boxed_str());
        assert!(
            execute_claude_keychain_read(MacOsKeychainCommand {
                program,
                args: vec![]
            })
            .await
            .is_none()
        );
    }

    #[cfg(feature = "hermetic-test-guard")]
    #[tokio::test]
    async fn hermetic_guard_refuses_outside_claude_credentials_before_loading() {
        use crate::test_support::TestSandbox;
        const CASE: &str = "guard-claude-credentials";
        const TEST: &str = "provider_usage::tests::hermetic_guard_refuses_outside_claude_credentials_before_loading";
        let sandbox = TestSandbox::new("guard-claude-credentials");
        let raw = r#"{"claudeAiOauth":{"accessToken":"fixture-token"}}"#;
        if TestSandbox::is_isolated_case(CASE, TEST) {
            let outside = PathBuf::from(std::env::var_os("BIBCODE_GUARD_CREDENTIAL_FILE").unwrap());
            assert!(
                ClaudeCredentialStore::File(outside)
                    .load()
                    .await
                    .unwrap()
                    .is_none()
            );
            let allowed = sandbox.path(".credentials.json");
            std::fs::write(&allowed, raw).unwrap();
            assert!(
                ClaudeCredentialStore::File(allowed)
                    .load()
                    .await
                    .unwrap()
                    .is_some()
            );
            return;
        }
        let allowed_root = sandbox.path("allowed");
        std::fs::create_dir(&allowed_root).unwrap();
        let outside = sandbox.path(".credentials.json");
        std::fs::write(&outside, raw).unwrap();
        let output = sandbox.run_isolated_case(
            CASE,
            TEST,
            &[
                ("TMPDIR", allowed_root.as_os_str()),
                ("TMP", allowed_root.as_os_str()),
                ("TEMP", allowed_root.as_os_str()),
                ("BIBCODE_GUARD_CREDENTIAL_FILE", outside.as_os_str()),
                ("BIBCODE_HERMETIC_GUARD", OsStr::new("report")),
            ],
        );
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(
            String::from_utf8_lossy(&output.stderr)
                .contains("hermetic-test-guard: refused claude credentials")
        );
    }

    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[cfg(target_os = "linux")]
    #[test]
    fn codex_usage_app_server_ignores_appimage_environment() {
        use crate::test_support::{
            ISOLATING_AND_NO_OP_CASES, TestSandbox,
            appimage_environment::{assert_child_environment, check_inherited_environment},
            reexec, run_on_current_thread,
        };

        const TEST_NAME: &str =
            "provider_usage::tests::codex_usage_app_server_ignores_appimage_environment";
        const PHASE: &str = "codex-usage-app-server";

        if let Some(child) = reexec::enter(TEST_NAME, PHASE) {
            let parent = std::env::vars_os().collect::<BTreeMap<_, _>>();
            let snapshot =
                run_on_current_thread(fetch_codex_usage_via_app_server(OffsetDateTime::UNIX_EPOCH))
                    .expect("Codex app-server fixture usage");
            assert_eq!(snapshot.status, ProviderUsageStatus::Ok);
            assert_eq!(snapshot.session.expect("session window").used_percent, 7);
            assert_eq!(snapshot.weekly.expect("weekly window").used_percent, 41);
            assert_eq!(std::env::vars_os().collect::<BTreeMap<_, _>>(), parent);
            child.complete();
            return;
        }

        check_inherited_environment(TEST_NAME, ISOLATING_AND_NO_OP_CASES, |expected| {
            let sandbox = TestSandbox::new("codex-usage-appimage-environment");
            let output_path = sandbox.path("environment");
            let executable = sandbox.executable_script(
                "codex-app-server",
                r#"/usr/bin/env -0 > "$BIBCODE_TEST_PROVIDER_ENVIRONMENT_FILE"
while IFS= read -r request; do
    case "$request" in
        *'"method":"initialize"'*)
            printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{}}'
            ;;
        *'"method":"initialized"'*) ;;
        *'"method":"account/rateLimits/read"'*)
            printf '%s\n' '{"jsonrpc":"2.0","id":2,"result":{"rateLimits":{"primary":{"usedPercent":7},"secondary":{"usedPercent":41}}}}'
            ;;
        *) exit 1 ;;
    esac
done"#,
                "",
            );
            // A second phase supplies the configured executable without
            // mutating this process's inherited AppImage environment.
            reexec::run(TEST_NAME, PHASE, None, |command| {
                command
                    .env("CODEX_BIN", &executable)
                    .env("BIBCODE_TEST_PROVIDER_ENVIRONMENT_FILE", &output_path);
            });
            assert_child_environment(
                &std::fs::read(output_path).expect("Codex usage child environment"),
                expected,
            );
        });
    }

    struct ActiveFetchGuard(Arc<AtomicUsize>);

    impl ActiveFetchGuard {
        fn enter(active: Arc<AtomicUsize>) -> Self {
            active.fetch_add(1, Ordering::SeqCst);
            Self(active)
        }
    }

    impl Drop for ActiveFetchGuard {
        fn drop(&mut self) {
            self.0.fetch_sub(1, Ordering::SeqCst);
        }
    }

    fn codex_snapshot_with_credits(
        updated_at: OffsetDateTime,
        available_count: u32,
    ) -> ProviderUsageSnapshot {
        ProviderUsageSnapshot {
            provider: ProviderUsageProvider::Codex,
            status: ProviderUsageStatus::Ok,
            session: None,
            weekly: None,
            fable_weekly: None,
            window_groups: Vec::new(),
            plan_type: None,
            rate_limit_reset_credits: Some(RateLimitResetCredits {
                available_count,
                total_earned_count: Some(4),
                next_expires_at: None,
            }),
            updated_at,
            error: None,
            metadata: BTreeMap::new(),
            usage_access: None,
        }
    }

    fn snapshot_with_session(
        provider: ProviderUsageProvider,
        updated_at: OffsetDateTime,
        used_percent: u32,
    ) -> ProviderUsageSnapshot {
        ProviderUsageSnapshot {
            provider,
            status: ProviderUsageStatus::Ok,
            session: Some(ProviderUsageWindow {
                used_percent,
                window_minutes: 300,
                resets_at: None,
                reset_description: None,
            }),
            weekly: None,
            fable_weekly: None,
            window_groups: Vec::new(),
            plan_type: None,
            rate_limit_reset_credits: None,
            updated_at,
            error: None,
            metadata: BTreeMap::new(),
            usage_access: None,
        }
    }

    fn test_fetcher<F, Fut>(func: F) -> ProviderUsageFetcher
    where
        F: Fn() -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<ProviderUsageSnapshot, ProviderUsageFetchError>>
            + Send
            + 'static,
    {
        ProviderUsageFetcher {
            provider: ProviderUsageProvider::Codex,
            fetch: Arc::new(move || Box::pin(func())),
        }
    }

    #[tokio::test]
    async fn consume_codex_rate_limit_reset_forces_refresh_for_every_known_outcome() {
        let now = OffsetDateTime::from_unix_timestamp(1_800_000_000).expect("timestamp");
        let outcomes = [
            CodexRateLimitResetOutcome::Reset,
            CodexRateLimitResetOutcome::NothingToReset,
            CodexRateLimitResetOutcome::NoCredit,
            CodexRateLimitResetOutcome::AlreadyRedeemed,
        ];

        for outcome in outcomes {
            let fetch_calls = Arc::new(AtomicUsize::new(0));
            let request_ids = Arc::new(std::sync::Mutex::new(Vec::new()));
            let service = ProviderUsageService::new(
                vec![test_fetcher({
                    let fetch_calls = fetch_calls.clone();
                    move || {
                        let call = fetch_calls.fetch_add(1, Ordering::SeqCst);
                        async move { Ok(codex_snapshot_with_credits(now, 3 - call as u32)) }
                    }
                })],
                Arc::new(move || now),
            )
            .with_codex_rate_limit_reset_consumer({
                let request_ids = request_ids.clone();
                move |request_id| {
                    request_ids.lock().expect("request IDs").push(request_id);
                    async move { Ok(outcome) }
                }
            });

            service
                .refresh(Some(vec![ProviderUsageProvider::Codex]))
                .await;
            let result = service
                .consume_codex_rate_limit_reset("  request-123  ")
                .await
                .expect("known outcome");

            assert_eq!(result.outcome, outcome);
            assert_eq!(fetch_calls.load(Ordering::SeqCst), 2, "{outcome:?}");
            assert_eq!(
                request_ids.lock().expect("request IDs").as_slice(),
                ["request-123"]
            );
            assert_eq!(
                result
                    .usage
                    .providers
                    .iter()
                    .find(|provider| provider.provider == ProviderUsageProvider::Codex)
                    .and_then(|provider| provider.rate_limit_reset_credits.as_ref())
                    .map(|credits| credits.available_count),
                Some(2)
            );
        }
    }

    #[tokio::test]
    async fn consume_codex_rate_limit_reset_rejects_blank_ids_before_consuming() {
        let now = OffsetDateTime::from_unix_timestamp(1_800_000_000).expect("timestamp");
        let consume_calls = Arc::new(AtomicUsize::new(0));
        let service = ProviderUsageService::new(Vec::new(), Arc::new(move || now))
            .with_codex_rate_limit_reset_consumer({
                let consume_calls = consume_calls.clone();
                move |_| {
                    consume_calls.fetch_add(1, Ordering::SeqCst);
                    async { Ok(CodexRateLimitResetOutcome::Reset) }
                }
            });

        let error = service
            .consume_codex_rate_limit_reset(" \t\r\n ")
            .await
            .expect_err("blank request ID");

        assert_eq!(error.message, "Codex reset request ID is required.");
        assert_eq!(consume_calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn consume_codex_rate_limit_reset_failures_preserve_cached_credits() {
        let now = OffsetDateTime::from_unix_timestamp(1_800_000_000).expect("timestamp");
        for message in [
            "Codex reset response had an unknown outcome.",
            "Codex reset request failed with HTTP 503.",
        ] {
            let fetch_calls = Arc::new(AtomicUsize::new(0));
            let service = ProviderUsageService::new(
                vec![test_fetcher({
                    let fetch_calls = fetch_calls.clone();
                    move || {
                        fetch_calls.fetch_add(1, Ordering::SeqCst);
                        async move { Ok(codex_snapshot_with_credits(now, 3)) }
                    }
                })],
                Arc::new(move || now),
            )
            .with_codex_rate_limit_reset_consumer(move |_| async move {
                Err(ProviderUsageCommandError::new(message))
            });

            service
                .refresh(Some(vec![ProviderUsageProvider::Codex]))
                .await;
            let error = service
                .consume_codex_rate_limit_reset("request-123")
                .await
                .expect_err("consume failure");
            let cached = service.read().await;

            assert_eq!(error.message, message);
            assert_eq!(fetch_calls.load(Ordering::SeqCst), 1);
            assert_eq!(
                cached
                    .providers
                    .iter()
                    .find(|provider| provider.provider == ProviderUsageProvider::Codex)
                    .and_then(|provider| provider.rate_limit_reset_credits.as_ref())
                    .map(|credits| credits.available_count),
                Some(3)
            );
        }
    }

    #[tokio::test]
    async fn consume_codex_rate_limit_reset_calls_do_not_overlap() {
        let now = OffsetDateTime::from_unix_timestamp(1_800_000_000).expect("timestamp");
        let active = Arc::new(AtomicUsize::new(0));
        let maximum_active = Arc::new(AtomicUsize::new(0));
        let service = ProviderUsageService::new(
            vec![test_fetcher(move || async move {
                Ok(codex_snapshot_with_credits(now, 1))
            })],
            Arc::new(move || now),
        )
        .with_codex_rate_limit_reset_consumer({
            let active = active.clone();
            let maximum_active = maximum_active.clone();
            move |_| {
                let active = active.clone();
                let maximum_active = maximum_active.clone();
                async move {
                    let current = active.fetch_add(1, Ordering::SeqCst) + 1;
                    maximum_active.fetch_max(current, Ordering::SeqCst);
                    tokio::time::sleep(Duration::from_millis(25)).await;
                    active.fetch_sub(1, Ordering::SeqCst);
                    Ok(CodexRateLimitResetOutcome::Reset)
                }
            }
        });

        let (first, second) = tokio::join!(
            service.consume_codex_rate_limit_reset("request-1"),
            service.consume_codex_rate_limit_reset("request-2")
        );

        first.expect("first reset");
        second.expect("second reset");
        assert_eq!(maximum_active.load(Ordering::SeqCst), 1);
        assert_eq!(active.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn forced_reset_refresh_supersedes_older_refresh_and_tracks_active_work() {
        let now = OffsetDateTime::from_unix_timestamp(1_800_000_000).expect("timestamp");
        let fetch_calls = Arc::new(AtomicUsize::new(0));
        let (ordinary_started_tx, ordinary_started_rx) = tokio::sync::oneshot::channel();
        let (ordinary_release_tx, ordinary_release_rx) = tokio::sync::oneshot::channel();
        let ordinary_started_tx = Arc::new(std::sync::Mutex::new(Some(ordinary_started_tx)));
        let ordinary_release_rx = Arc::new(std::sync::Mutex::new(Some(ordinary_release_rx)));
        let (forced_started_tx, forced_started_rx) = tokio::sync::oneshot::channel();
        let (forced_release_tx, forced_release_rx) = tokio::sync::oneshot::channel();
        let forced_started_tx = Arc::new(std::sync::Mutex::new(Some(forced_started_tx)));
        let forced_release_rx = Arc::new(std::sync::Mutex::new(Some(forced_release_rx)));
        let service = ProviderUsageService::new(
            vec![test_fetcher({
                let fetch_calls = fetch_calls.clone();
                let ordinary_started_tx = ordinary_started_tx.clone();
                let ordinary_release_rx = ordinary_release_rx.clone();
                let forced_started_tx = forced_started_tx.clone();
                let forced_release_rx = forced_release_rx.clone();
                move || {
                    let call = fetch_calls.fetch_add(1, Ordering::SeqCst);
                    let ordinary_started_tx = ordinary_started_tx.clone();
                    let ordinary_release_rx = ordinary_release_rx.clone();
                    let forced_started_tx = forced_started_tx.clone();
                    let forced_release_rx = forced_release_rx.clone();
                    async move {
                        match call {
                            0 => {
                                ordinary_started_tx
                                    .lock()
                                    .expect("ordinary started sender")
                                    .take()
                                    .expect("first ordinary fetch")
                                    .send(())
                                    .expect("signal ordinary start");
                                let release = ordinary_release_rx
                                    .lock()
                                    .expect("ordinary release receiver")
                                    .take()
                                    .expect("first ordinary fetch");
                                release.await.expect("release ordinary fetch");
                                Ok(codex_snapshot_with_credits(now, 3))
                            }
                            1 => {
                                forced_started_tx
                                    .lock()
                                    .expect("forced started sender")
                                    .take()
                                    .expect("forced fetch")
                                    .send(())
                                    .expect("signal forced start");
                                let release = forced_release_rx
                                    .lock()
                                    .expect("forced release receiver")
                                    .take()
                                    .expect("forced fetch");
                                release.await.expect("release forced fetch");
                                Ok(codex_snapshot_with_credits(now, 2))
                            }
                            _ => panic!("unexpected fetch call {call}"),
                        }
                    }
                }
            })],
            Arc::new(move || now),
        )
        .with_codex_rate_limit_reset_consumer(|_| async { Ok(CodexRateLimitResetOutcome::Reset) });

        let ordinary = tokio::spawn({
            let service = service.clone();
            async move {
                service
                    .refresh(Some(vec![ProviderUsageProvider::Codex]))
                    .await
            }
        });
        ordinary_started_rx.await.expect("ordinary fetch started");
        let reset = tokio::spawn({
            let service = service.clone();
            async move {
                service
                    .consume_codex_rate_limit_reset("request-123")
                    .await
                    .expect("reset result")
            }
        });
        forced_started_rx.await.expect("forced fetch started");
        forced_release_tx.send(()).expect("release forced fetch");
        let reset_result = reset.await.expect("reset task");
        let during_ordinary_fetch = service.read().await;
        ordinary_release_tx
            .send(())
            .expect("release ordinary fetch");
        ordinary.await.expect("ordinary task");
        let completed = service.read().await;

        let available_count = |usage: &ProviderUsageResult| {
            usage
                .providers
                .iter()
                .find(|provider| provider.provider == ProviderUsageProvider::Codex)
                .and_then(|provider| provider.rate_limit_reset_credits.as_ref())
                .map(|credits| credits.available_count)
        };
        assert!(during_ordinary_fetch.is_fetching);
        assert_eq!(available_count(&reset_result.usage), Some(2));
        assert_eq!(available_count(&during_ordinary_fetch), Some(2));
        assert!(!completed.is_fetching);
        assert_eq!(available_count(&completed), Some(2));
    }

    #[tokio::test]
    async fn cancelled_refresh_reconciles_fetching_and_does_not_throttle_an_immediate_retry() {
        let now = OffsetDateTime::from_unix_timestamp(1_800_000_000).expect("timestamp");
        let fetch_calls = Arc::new(AtomicUsize::new(0));
        let active_fetches = Arc::new(AtomicUsize::new(0));
        let (first_started_tx, first_started_rx) = tokio::sync::oneshot::channel();
        let first_started_tx = Arc::new(std::sync::Mutex::new(Some(first_started_tx)));
        let service = ProviderUsageService::new(
            vec![test_fetcher({
                let fetch_calls = fetch_calls.clone();
                let active_fetches = active_fetches.clone();
                let first_started_tx = first_started_tx.clone();
                move || {
                    let call = fetch_calls.fetch_add(1, Ordering::SeqCst);
                    let active_fetches = active_fetches.clone();
                    let first_started_tx = first_started_tx.clone();
                    async move {
                        if call == 0 {
                            let _active = ActiveFetchGuard::enter(active_fetches);
                            first_started_tx
                                .lock()
                                .expect("first fetch sender")
                                .take()
                                .expect("first fetch")
                                .send(())
                                .expect("signal first fetch start");
                            return std::future::pending().await;
                        }
                        Ok(codex_snapshot_with_credits(now, 2))
                    }
                }
            })],
            Arc::new(move || now),
        );

        let caller = tokio::spawn({
            let service = service.clone();
            async move {
                service
                    .refresh(Some(vec![ProviderUsageProvider::Codex]))
                    .await
            }
        });
        first_started_rx.await.expect("first fetch started");
        assert!(service.read().await.is_fetching);
        assert_eq!(active_fetches.load(Ordering::SeqCst), 1);

        caller.abort();
        assert!(
            caller
                .await
                .expect_err("caller cancellation")
                .is_cancelled()
        );
        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                if !service.read().await.is_fetching && active_fetches.load(Ordering::SeqCst) == 0 {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("cancelled refresh reconciled");

        let retry = service
            .refresh(Some(vec![ProviderUsageProvider::Codex]))
            .await;
        assert_eq!(fetch_calls.load(Ordering::SeqCst), 2);
        assert_eq!(
            retry
                .providers
                .iter()
                .find(|provider| provider.provider == ProviderUsageProvider::Codex)
                .and_then(|provider| provider.rate_limit_reset_credits.as_ref())
                .map(|credits| credits.available_count),
            Some(2)
        );

        let state = Arc::downgrade(&service.state);
        drop(service);
        tokio::task::yield_now().await;
        assert!(
            state.upgrade().is_none(),
            "refresh task retained service state"
        );
    }

    #[tokio::test]
    async fn cancelled_newest_refresh_does_not_reauthorize_an_older_generation() {
        let now = OffsetDateTime::from_unix_timestamp(1_800_000_000).expect("timestamp");
        let fetch_calls = Arc::new(AtomicUsize::new(0));
        let (older_started_tx, older_started_rx) = tokio::sync::oneshot::channel();
        let (older_release_tx, older_release_rx) = tokio::sync::oneshot::channel();
        let older_started_tx = Arc::new(std::sync::Mutex::new(Some(older_started_tx)));
        let older_release_rx = Arc::new(std::sync::Mutex::new(Some(older_release_rx)));
        let (newer_started_tx, newer_started_rx) = tokio::sync::oneshot::channel();
        let newer_started_tx = Arc::new(std::sync::Mutex::new(Some(newer_started_tx)));
        let service = ProviderUsageService::new(
            vec![test_fetcher({
                let fetch_calls = fetch_calls.clone();
                let older_started_tx = older_started_tx.clone();
                let older_release_rx = older_release_rx.clone();
                let newer_started_tx = newer_started_tx.clone();
                move || {
                    let call = fetch_calls.fetch_add(1, Ordering::SeqCst);
                    let older_started_tx = older_started_tx.clone();
                    let older_release_rx = older_release_rx.clone();
                    let newer_started_tx = newer_started_tx.clone();
                    async move {
                        match call {
                            0 => {
                                older_started_tx
                                    .lock()
                                    .expect("older started sender")
                                    .take()
                                    .expect("older fetch")
                                    .send(())
                                    .expect("signal older fetch start");
                                let release = older_release_rx
                                    .lock()
                                    .expect("older release receiver")
                                    .take()
                                    .expect("older fetch");
                                release.await.expect("release older fetch");
                                Ok(codex_snapshot_with_credits(now, 1))
                            }
                            1 => {
                                newer_started_tx
                                    .lock()
                                    .expect("newer started sender")
                                    .take()
                                    .expect("newer fetch")
                                    .send(())
                                    .expect("signal newer fetch start");
                                std::future::pending().await
                            }
                            2 => Ok(codex_snapshot_with_credits(now, 3)),
                            _ => panic!("unexpected fetch call {call}"),
                        }
                    }
                }
            })],
            Arc::new(move || now),
        );

        let older = tokio::spawn({
            let service = service.clone();
            async move {
                service
                    .refresh_with_policy(
                        Some(vec![ProviderUsageProvider::Codex]),
                        RefreshPolicy::Forced,
                    )
                    .await
            }
        });
        older_started_rx.await.expect("older fetch started");
        let newer = tokio::spawn({
            let service = service.clone();
            async move {
                service
                    .refresh_with_policy(
                        Some(vec![ProviderUsageProvider::Codex]),
                        RefreshPolicy::Forced,
                    )
                    .await
            }
        });
        newer_started_rx.await.expect("newer fetch started");
        newer.abort();
        assert!(newer.await.expect_err("newer cancellation").is_cancelled());

        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                let state = service.state.lock().await;
                let newer_reconciled = state.active_refreshes == 1
                    && !state
                        .provider_refresh_generations
                        .contains_key(&ProviderUsageProvider::Codex);
                drop(state);
                if newer_reconciled {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("newer cancellation reconciled");

        older_release_tx.send(()).expect("release older fetch");
        older.await.expect("older refresh task");
        let after_older = service.read().await;
        assert_eq!(
            after_older
                .providers
                .iter()
                .find(|provider| provider.provider == ProviderUsageProvider::Codex)
                .and_then(|provider| provider.rate_limit_reset_credits.as_ref()),
            None,
            "an absent owner must not authorize the older generation"
        );

        let successor = service
            .refresh_with_policy(
                Some(vec![ProviderUsageProvider::Codex]),
                RefreshPolicy::Forced,
            )
            .await;
        assert_eq!(fetch_calls.load(Ordering::SeqCst), 3);
        assert_eq!(
            successor
                .providers
                .iter()
                .find(|provider| provider.provider == ProviderUsageProvider::Codex)
                .and_then(|provider| provider.rate_limit_reset_credits.as_ref())
                .map(|credits| credits.available_count),
            Some(3)
        );
        assert!(!successor.is_fetching);
    }

    #[tokio::test]
    async fn mismatched_fetcher_snapshot_cannot_overwrite_the_requested_provider() {
        let now = OffsetDateTime::from_unix_timestamp(1_800_000_000).expect("timestamp");
        let legitimate_claude = snapshot_with_session(ProviderUsageProvider::Claude, now, 10);
        let codex_mislabeled_as_claude =
            snapshot_with_session(ProviderUsageProvider::Claude, now, 90);
        let service = ProviderUsageService::new(
            vec![
                ProviderUsageFetcher {
                    provider: ProviderUsageProvider::Claude,
                    fetch: Arc::new(move || {
                        let snapshot = legitimate_claude.clone();
                        Box::pin(async move { Ok(snapshot) })
                    }),
                },
                ProviderUsageFetcher {
                    provider: ProviderUsageProvider::Codex,
                    fetch: Arc::new(move || {
                        let snapshot = codex_mislabeled_as_claude.clone();
                        Box::pin(async move { Ok(snapshot) })
                    }),
                },
            ],
            Arc::new(move || now),
        );

        let usage = service
            .refresh_with_policy(
                Some(vec![
                    ProviderUsageProvider::Claude,
                    ProviderUsageProvider::Codex,
                ]),
                RefreshPolicy::Forced,
            )
            .await;
        let claude = usage
            .providers
            .iter()
            .find(|snapshot| snapshot.provider == ProviderUsageProvider::Claude)
            .expect("Claude snapshot");
        let codex = usage
            .providers
            .iter()
            .find(|snapshot| snapshot.provider == ProviderUsageProvider::Codex)
            .expect("Codex snapshot");

        assert_eq!(
            claude.session.as_ref().map(|window| window.used_percent),
            Some(10),
            "Codex fetch output must not overwrite the requested Claude result"
        );
        assert_eq!(codex.session, None);
        assert_eq!(codex.status, ProviderUsageStatus::Unavailable);
    }

    async fn claude_usage_fixture(
        status: &str,
        body: &str,
    ) -> Result<ProviderUsageSnapshot, ProviderUsageFetchError> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let status = status.to_owned();
        let body = body.to_owned();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = vec![0_u8; 2048];
            let read = stream.read(&mut request).await.unwrap();
            let request = String::from_utf8_lossy(&request[..read]).to_ascii_lowercase();
            assert!(request.starts_with("get /usage "));
            assert!(request.contains("authorization: bearer oauth-token"));
            assert!(request.contains("anthropic-beta: oauth-2025-04-20"));
            let response = format!(
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(response.as_bytes()).await.unwrap();
        });
        let result = request_claude_usage(
            &format!("http://{address}/usage"),
            "oauth-token",
            OffsetDateTime::from_unix_timestamp(1_800_000_000).unwrap(),
            Duration::from_secs(1),
        )
        .await;
        server.await.unwrap();
        result.map_err(Into::into)
    }

    #[test]
    fn claude_oauth_token_falls_back_to_macos_keychain_payload() {
        let token = select_claude_oauth_token(
            None,
            Some(
                r#"{"claudeAiOauth":{"accessToken":"keychain-oauth-token","refreshToken":"ignored"}}"#,
            ),
        );

        assert_eq!(token.as_deref(), Some("keychain-oauth-token"));
    }

    #[test]
    fn claude_oauth_token_uses_access_token_after_local_expiry() {
        let token = select_claude_oauth_token(
            None,
            Some(
                r#"{"claudeAiOauth":{"accessToken":"server-valid-token","refreshToken":"refresh-token","expiresAt":1}}"#,
            ),
        );

        assert_eq!(token.as_deref(), Some("server-valid-token"));
    }

    #[test]
    fn claude_keychain_store_selection_defaults_to_enabled_for_the_default_config() {
        let selection = select_claude_credential_stores(true, None);

        assert!(selection.file);
        assert!(selection.keychain);
    }

    #[test]
    fn claude_keychain_store_selection_honors_exact_overrides_and_preserves_files() {
        let explicitly_enabled =
            select_claude_credential_stores(true, Some(std::ffi::OsStr::new("enabled")));
        let explicitly_disabled =
            select_claude_credential_stores(true, Some(std::ffi::OsStr::new("disabled")));

        assert!(explicitly_enabled.file);
        assert!(explicitly_enabled.keychain);
        assert!(explicitly_disabled.file);
        assert!(!explicitly_disabled.keychain);
    }

    #[test]
    fn claude_keychain_store_selection_uses_keychain_for_explicit_config() {
        let selection =
            select_claude_credential_stores(true, Some(std::ffi::OsStr::new("enabled")));

        assert!(selection.file);
        assert!(selection.keychain);
    }

    #[tokio::test]
    async fn expired_claude_credentials_are_used_without_mutating_the_store() {
        let temporary = tempfile::tempdir().unwrap();
        let credentials_path = temporary.path().join(".credentials.json");
        let credential_bytes = br#"{
  "claudeAiOauth": {
    "accessToken": "externally-owned-token",
    "refreshToken": "must-not-be-used",
    "expiresAt": 1
  },
  "mcpOAuth": { "preserved": true }
}
"#;
        std::fs::write(&credentials_path, credential_bytes).unwrap();
        let usage_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let usage_address = usage_listener.local_addr().unwrap();
        let usage_server = tokio::spawn(async move {
            let (mut stream, _) = usage_listener.accept().await.unwrap();
            let mut request = vec![0_u8; 4096];
            let read = stream.read(&mut request).await.unwrap();
            let request = String::from_utf8_lossy(&request[..read]).to_ascii_lowercase();
            assert!(request.contains("authorization: bearer externally-owned-token"));
            let body = r#"{"five_hour":{"utilization":45},"seven_day":{"utilization":92}}"#;
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(response.as_bytes()).await.unwrap();
        });
        let now = OffsetDateTime::from_unix_timestamp(1_800_000_000).unwrap();

        let snapshot = fetch_claude_usage_from_store(
            ClaudeCredentialStore::File(credentials_path.clone()),
            &format!("http://{usage_address}/api/oauth/usage"),
            now,
            Duration::from_secs(1),
        )
        .await
        .unwrap();
        usage_server.await.unwrap();

        assert_eq!(snapshot.status, ProviderUsageStatus::Ok);
        assert_eq!(snapshot.session.unwrap().used_percent, 45);
        assert_eq!(snapshot.weekly.unwrap().used_percent, 92);
        assert_eq!(std::fs::read(credentials_path).unwrap(), credential_bytes);
    }

    #[tokio::test]
    async fn claude_usage_request_covers_success_http_json_and_transport_failures() {
        let success = claude_usage_fixture(
            "200 OK",
            r#"{"five_hour":{"utilization":25},"seven_day":{"utilization":50}}"#,
        )
        .await
        .unwrap();
        assert_eq!(success.status, ProviderUsageStatus::Ok);

        assert_eq!(
            claude_usage_fixture("429 Too Many Requests", "{}")
                .await
                .unwrap_err()
                .message,
            "Claude usage request failed with HTTP 429."
        );
        assert!(
            claude_usage_fixture("200 OK", "not-json")
                .await
                .unwrap_err()
                .message
                .contains("decod")
        );
        assert!(
            request_claude_usage(
                "http://127.0.0.1:9/usage",
                "oauth-token",
                OffsetDateTime::UNIX_EPOCH,
                Duration::from_millis(100),
            )
            .await
            .is_err()
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn claude_keychain_services_try_scoped_then_legacy() {
        assert_eq!(
            claude_keychain_services(Some("/Users/admin/.claude")),
            vec![
                "Claude Code-credentials-95be5075".to_owned(),
                "Claude Code-credentials".to_owned(),
            ]
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_keychain_read_command_uses_the_system_cli_without_secrets_in_arguments() {
        let read = claude_keychain_read_command("admin", "Claude Code-credentials-95be5075");
        assert_eq!(read.program, "/usr/bin/security");
        assert_eq!(
            read.args,
            [
                "find-generic-password",
                "-a",
                "admin",
                "-s",
                "Claude Code-credentials-95be5075",
                "-w",
            ]
        );

        assert!(!read.args.iter().any(|arg| arg.contains("access-token")));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn decodes_only_successful_utf8_keychain_output() {
        let credentials = decode_claude_keychain_credentials(
            true,
            br#"{"claudeAiOauth":{"accessToken":"keychain-oauth-token","refreshToken":"refresh-token","expiresAt":1900000000000}}"#.to_vec(),
        )
        .expect("keychain credentials");
        let token = select_claude_oauth_token(None, Some(&credentials));

        assert_eq!(token.as_deref(), Some("keychain-oauth-token"));
        assert!(decode_claude_keychain_credentials(false, b"ignored".to_vec()).is_none());
        assert!(decode_claude_keychain_credentials(true, vec![0xff]).is_none());
    }

    #[tokio::test]
    async fn claude_credential_reads_observe_external_replacement() {
        let temporary = tempfile::tempdir().unwrap();
        let path = temporary.path().join(".credentials.json");
        let store = ClaudeCredentialStore::File(path.clone());

        for expected_token in ["token-a", "token-b"] {
            std::fs::write(
                &path,
                json!({ "claudeAiOauth": { "accessToken": expected_token } }).to_string(),
            )
            .unwrap();
            let loaded = store.load().await.unwrap().expect("credentials");
            assert_eq!(
                claude_oauth_access_token(&loaded).as_deref(),
                Some(expected_token)
            );
        }
    }

    #[tokio::test]
    async fn claude_usage_falls_back_to_the_next_distinct_source_only_after_unauthorized() {
        let temporary = tempfile::tempdir().unwrap();
        let first_path = temporary.path().join("first.json");
        let second_path = temporary.path().join("second.json");
        std::fs::write(
            &first_path,
            json!({ "claudeAiOauth": { "accessToken": "token-a" } }).to_string(),
        )
        .unwrap();
        std::fs::write(
            &second_path,
            json!({ "claudeAiOauth": { "accessToken": "token-b" } }).to_string(),
        )
        .unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for (expected_token, status, body) in [
                ("token-a", "401 Unauthorized", "{}"),
                ("token-b", "200 OK", r#"{"five_hour":{"utilization":17}}"#),
            ] {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut request = vec![0_u8; 2048];
                let read = stream.read(&mut request).await.unwrap();
                let request = String::from_utf8_lossy(&request[..read]).to_ascii_lowercase();
                assert!(request.contains(&format!("authorization: bearer {expected_token}")));
                let response = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                );
                stream.write_all(response.as_bytes()).await.unwrap();
            }
        });

        let snapshot = fetch_claude_usage_from_stores(
            vec![
                ClaudeCredentialStore::File(first_path),
                ClaudeCredentialStore::File(second_path),
            ],
            &format!("http://{address}/usage"),
            OffsetDateTime::UNIX_EPOCH,
            Duration::from_secs(1),
        )
        .await
        .unwrap();
        server.await.unwrap();

        assert_eq!(snapshot.session.expect("session").used_percent, 17);
    }

    #[tokio::test]
    async fn claude_usage_does_not_fall_back_after_non_authentication_failures() {
        let temporary = tempfile::tempdir().unwrap();
        let first_path = temporary.path().join("first.json");
        let second_path = temporary.path().join("second.json");
        for (path, token) in [(&first_path, "token-a"), (&second_path, "token-b")] {
            std::fs::write(
                path,
                json!({ "claudeAiOauth": { "accessToken": token } }).to_string(),
            )
            .unwrap();
        }
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = vec![0_u8; 2048];
            let read = stream.read(&mut request).await.unwrap();
            let request = String::from_utf8_lossy(&request[..read]).to_ascii_lowercase();
            assert!(request.contains("authorization: bearer token-a"));
            let body = "{}";
            let response = format!(
                "HTTP/1.1 429 Too Many Requests\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(response.as_bytes()).await.unwrap();
        });

        let error = fetch_claude_usage_from_stores(
            vec![
                ClaudeCredentialStore::File(first_path),
                ClaudeCredentialStore::File(second_path),
            ],
            &format!("http://{address}/usage"),
            OffsetDateTime::UNIX_EPOCH,
            Duration::from_secs(1),
        )
        .await
        .unwrap_err();
        server.await.unwrap();

        assert_eq!(error.message, "Claude usage request failed with HTTP 429.");
    }

    #[tokio::test]
    async fn claude_usage_does_not_retry_the_same_token_from_multiple_sources() {
        let temporary = tempfile::tempdir().unwrap();
        let first_path = temporary.path().join("first.json");
        let second_path = temporary.path().join("second.json");
        for path in [&first_path, &second_path] {
            std::fs::write(
                path,
                json!({ "claudeAiOauth": { "accessToken": "shared-token" } }).to_string(),
            )
            .unwrap();
        }
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = vec![0_u8; 2048];
            let read = stream.read(&mut request).await.unwrap();
            let request = String::from_utf8_lossy(&request[..read]).to_ascii_lowercase();
            assert!(request.contains("authorization: bearer shared-token"));
            let body = "{}";
            let response = format!(
                "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(response.as_bytes()).await.unwrap();
        });

        let error = fetch_claude_usage_from_stores(
            vec![
                ClaudeCredentialStore::File(first_path),
                ClaudeCredentialStore::File(second_path),
            ],
            &format!("http://{address}/usage"),
            OffsetDateTime::UNIX_EPOCH,
            Duration::from_secs(1),
        )
        .await
        .unwrap_err();
        server.await.unwrap();

        assert_eq!(error.message, "Claude usage request failed with HTTP 401.");
    }

    #[test]
    fn maps_claude_oauth_windows() {
        let now = OffsetDateTime::from_unix_timestamp(1_800_000_000).expect("timestamp");
        let snapshot = map_claude_usage(
            &json!({
                "five_hour": {"utilization": 12.4, "resets_at": "2030-01-01T00:00:00Z"},
                "seven_day": {"used_percentage": 88}
            }),
            now,
        );

        assert_eq!(snapshot.status, ProviderUsageStatus::Ok);
        assert_eq!(snapshot.session.expect("session").used_percent, 12);
        assert_eq!(snapshot.weekly.expect("weekly").used_percent, 88);
        assert_eq!(
            snapshot.metadata.get("source").map(String::as_str),
            Some("oauth")
        );
    }

    #[test]
    fn maps_codex_rate_limit_windows() {
        let now = OffsetDateTime::from_unix_timestamp(1_800_000_000).expect("timestamp");
        let snapshot = map_codex_usage(
            &json!({
                "rateLimits": {
                    "primary": {"usedPercent": 7, "resetsAt": 1_900_000_000},
                    "secondary": {"usedPercent": 41, "resetsAt": 1_900_000_000_000_i64}
                }
            }),
            now,
        );

        assert_eq!(snapshot.status, ProviderUsageStatus::Ok);
        assert_eq!(snapshot.session.expect("session").window_minutes, 300);
        assert_eq!(snapshot.weekly.expect("weekly").window_minutes, 10_080);
        assert_eq!(
            snapshot.metadata.get("source").map(String::as_str),
            Some("app-server")
        );
    }

    #[test]
    fn maps_claude_optional_windows_and_reset_formats() {
        let now = OffsetDateTime::from_unix_timestamp(1_800_000_000).expect("timestamp");
        let snapshot = map_claude_usage(
            &json!({
                "five_hour": {
                    "utilization": -4.4,
                    "resets_at": "1900000000000"
                },
                "seven_day": {
                    "utilization": 99.6,
                    "resets_at": "2030-03-17T17:46:40Z"
                }
            }),
            now,
        );

        assert_eq!(snapshot.status, ProviderUsageStatus::Ok);
        let session = snapshot.session.expect("session");
        assert_eq!(session.used_percent, 0);
        assert_eq!(
            session
                .resets_at
                .expect("milliseconds reset")
                .unix_timestamp(),
            1_900_000_000
        );
        let weekly = snapshot.weekly.expect("weekly");
        assert_eq!(weekly.used_percent, 100);
        assert_eq!(
            weekly.resets_at.expect("RFC3339 reset").unix_timestamp(),
            1_900_000_000
        );
        assert_eq!(
            snapshot
                .metadata
                .get("credentialSource")
                .map(String::as_str),
            Some("credentials-file")
        );
    }

    #[test]
    fn rejects_claude_payload_without_valid_windows() {
        let now = OffsetDateTime::from_unix_timestamp(1_800_000_000).expect("timestamp");
        let snapshot = map_claude_usage(
            &json!({
                "five_hour": {"utilization": "invalid"},
                "seven_day": null
            }),
            now,
        );

        assert_eq!(snapshot.status, ProviderUsageStatus::Unavailable);
        assert_eq!(
            snapshot.error.as_deref(),
            Some("Claude did not report usage windows.")
        );
        assert!(snapshot.session.is_none());
        assert!(snapshot.weekly.is_none());
        assert!(snapshot.metadata.is_empty());
    }

    #[test]
    fn maps_codex_payload_with_only_one_window() {
        let now = OffsetDateTime::from_unix_timestamp(1_800_000_000).expect("timestamp");
        let snapshot = map_codex_usage(
            &json!({
                "rateLimits": {
                    "primary": {
                        "used_percentage": 42,
                        "resetsAt": "not-a-time"
                    }
                }
            }),
            now,
        );

        assert_eq!(snapshot.status, ProviderUsageStatus::Ok);
        let session = snapshot.session.expect("session");
        assert_eq!(session.used_percent, 42);
        assert!(session.resets_at.is_none());
        assert!(snapshot.weekly.is_none());
    }

    #[tokio::test]
    async fn service_refreshes_success_error_missing_and_rate_limited_providers() {
        let now = OffsetDateTime::from_unix_timestamp(1_800_000_000).unwrap();
        let success = ProviderUsageFetcher {
            provider: ProviderUsageProvider::Claude,
            fetch: Arc::new(move || {
                Box::pin(async move {
                    Ok(ProviderUsageSnapshot {
                        provider: ProviderUsageProvider::Claude,
                        status: ProviderUsageStatus::Ok,
                        session: Some(ProviderUsageWindow {
                            used_percent: 25,
                            window_minutes: 300,
                            resets_at: None,
                            reset_description: Some("soon".to_owned()),
                        }),
                        weekly: None,
                        fable_weekly: None,
                        window_groups: Vec::new(),
                        plan_type: None,
                        rate_limit_reset_credits: None,
                        updated_at: now,
                        error: None,
                        metadata: BTreeMap::new(),
                        usage_access: None,
                    })
                })
            }),
        };
        let failure = ProviderUsageFetcher {
            provider: ProviderUsageProvider::Codex,
            fetch: Arc::new(|| {
                Box::pin(async { Err(ProviderUsageFetchError::new("fixture failure")) })
            }),
        };
        let service = ProviderUsageService::new(vec![success, failure], Arc::new(move || now));

        let initial = service.read().await;
        assert_eq!(initial.providers.len(), 2);
        assert!(
            initial
                .providers
                .iter()
                .all(|snapshot| snapshot.status == ProviderUsageStatus::Unavailable)
        );

        let refreshed = service.refresh(None).await;
        assert_eq!(refreshed.providers[0].status, ProviderUsageStatus::Ok);
        assert_eq!(refreshed.providers[1].status, ProviderUsageStatus::Error);
        assert_eq!(
            refreshed.providers[1].error.as_deref(),
            Some("fixture failure")
        );

        let rate_limited = service
            .refresh(Some(vec![ProviderUsageProvider::Claude]))
            .await;
        assert_eq!(rate_limited.providers, refreshed.providers);

        let missing = ProviderUsageService::new(Vec::new(), Arc::new(move || now))
            .refresh(Some(vec![ProviderUsageProvider::Claude]))
            .await;
        assert_eq!(
            missing.providers[0].status,
            ProviderUsageStatus::Unavailable
        );
        assert_eq!(
            production_fetchers(
                crate::server_settings::ProviderSettingsStore::new(std::env::temp_dir()),
                None
            )
            .len(),
            2
        );
    }

    #[test]
    fn staleness_error_and_timestamp_helpers_cover_boundary_values() {
        let now = OffsetDateTime::from_unix_timestamp(1_800_000_000).unwrap();
        let fresh = ProviderUsageSnapshot {
            provider: ProviderUsageProvider::Claude,
            status: ProviderUsageStatus::Ok,
            session: None,
            weekly: None,
            fable_weekly: None,
            window_groups: Vec::new(),
            plan_type: None,
            rate_limit_reset_credits: None,
            updated_at: now,
            error: None,
            metadata: BTreeMap::new(),
            usage_access: None,
        };
        assert_eq!(
            apply_staleness(fresh.clone(), now).status,
            ProviderUsageStatus::Ok
        );
        assert_eq!(
            apply_staleness(
                fresh,
                now + time::Duration::milliseconds(STALE_THRESHOLD_MS + 1),
            )
            .status,
            ProviderUsageStatus::Unavailable
        );
        let error = error_snapshot(ProviderUsageProvider::Codex, now, "failed");
        assert_eq!(
            apply_staleness(error, now).status,
            ProviderUsageStatus::Error
        );
        assert_eq!(unix_timestamp_ms(now), 1_800_000_000_000);
        assert_eq!(
            providers(),
            vec![ProviderUsageProvider::Claude, ProviderUsageProvider::Codex]
        );
    }

    #[tokio::test]
    async fn rpc_reader_ignores_noise_and_sanitizes_remote_messages() {
        let input =
            b"not-json\n{\"id\":1,\"result\":{}}\n{\"id\":2,\"error\":{\"message\":\"denied\"}}\n";
        let mut lines = BufReader::new(&input[..]).lines();
        let first = read_rpc_result(&mut lines, 1).await.unwrap();
        assert!(first.get("result").is_some());
        let second = read_rpc_result(&mut lines, 2).await.unwrap();
        assert_eq!(rpc_error(&second["error"], "fallback"), "fallback");

        let mut empty = BufReader::new(&b""[..]).lines();
        assert_eq!(
            read_rpc_result(&mut empty, 3).await.unwrap_err().message,
            "Codex app-server exited before replying."
        );
        assert_eq!(rpc_error(&json!({}), "fallback"), "fallback");
    }

    fn codex_counter(codex: Arc<AtomicUsize>) -> ProviderUsageFetcher {
        test_fetcher(move || {
            let codex = codex.clone();
            async move {
                codex.fetch_add(1, Ordering::SeqCst);
                Ok(snapshot_with_session(
                    ProviderUsageProvider::Codex,
                    OffsetDateTime::now_utc(),
                    10,
                ))
            }
        })
    }

    fn names(result: &ProviderUsageResult) -> Vec<ProviderUsageProvider> {
        result
            .providers
            .iter()
            .map(|snapshot| snapshot.provider)
            .collect()
    }

    fn antigravity_of(result: &ProviderUsageResult) -> &ProviderUsageSnapshot {
        result
            .providers
            .iter()
            .find(|snapshot| snapshot.provider == ProviderUsageProvider::Antigravity)
            .expect("the request named Antigravity")
    }

    fn only_antigravity() -> Option<Vec<ProviderUsageProvider>> {
        Some(vec![ProviderUsageProvider::Antigravity])
    }

    #[tokio::test]
    async fn antigravity_stays_omitted_unless_named_and_never_consumes_legacy_throttle() {
        let codex = Arc::new(AtomicUsize::new(0));
        let service = ProviderUsageService::new(
            vec![codex_counter(codex.clone())],
            Arc::new(OffsetDateTime::now_utc),
        );
        let legacy = vec![ProviderUsageProvider::Claude, ProviderUsageProvider::Codex];
        assert_eq!(names(&service.read().await), legacy);
        assert_eq!(names(&service.refresh(None).await), legacy);
        assert_eq!(codex.load(Ordering::SeqCst), 1);

        let named = service.refresh_forced(only_antigravity()).await;
        assert_eq!(
            names(&named).last(),
            Some(&ProviderUsageProvider::Antigravity)
        );
        assert_eq!(
            antigravity_of(&named).status,
            ProviderUsageStatus::Unavailable
        );
        assert_eq!(
            antigravity_of(&named).error.as_deref(),
            Some(antigravity::MESSAGE_UNAVAILABLE)
        );

        let fresh_codex = Arc::new(AtomicUsize::new(0));
        let fresh_service = ProviderUsageService::new(
            vec![codex_counter(fresh_codex.clone())],
            Arc::new(OffsetDateTime::now_utc),
        );
        fresh_service.refresh(only_antigravity()).await;
        fresh_service
            .refresh(Some(vec![ProviderUsageProvider::Codex]))
            .await;
        assert_eq!(
            fresh_codex.load(Ordering::SeqCst),
            1,
            "an Antigravity-only request must not consume the Claude/Codex refresh throttle"
        );
    }

    #[tokio::test]
    async fn the_codex_reset_result_never_carries_antigravity() {
        let service = ProviderUsageService::new(Vec::new(), Arc::new(OffsetDateTime::now_utc))
            .with_codex_rate_limit_reset_consumer(|_| async {
                Ok(CodexRateLimitResetOutcome::Reset)
            });
        service.refresh_forced(only_antigravity()).await;
        let reset = service
            .consume_codex_rate_limit_reset("request-1")
            .await
            .expect("reset");
        assert_eq!(
            names(&reset.usage),
            [ProviderUsageProvider::Claude, ProviderUsageProvider::Codex]
        );
    }

    #[tokio::test]
    async fn an_empty_provider_list_reserves_no_refresh_slot() {
        let codex = Arc::new(AtomicUsize::new(0));
        let service = ProviderUsageService::new(
            vec![codex_counter(codex.clone())],
            Arc::new(OffsetDateTime::now_utc),
        );
        service.refresh(Some(Vec::new())).await;
        service
            .refresh(Some(vec![
                ProviderUsageProvider::Claude,
                ProviderUsageProvider::Codex,
            ]))
            .await;
        assert_eq!(codex.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn targeted_forced_antigravity_refresh_spawns_no_agy_cli_processes() {
        let temp = tempfile::tempdir().expect("tempdir");
        let state_dir = temp.path().join("state");
        std::fs::create_dir_all(&state_dir).expect("state dir");
        let invocations = temp.path().join("invocations.log");
        #[cfg(unix)]
        let fake_agy = {
            use std::os::unix::fs::PermissionsExt;
            let script = temp.path().join("fake-agy");
            std::fs::write(
                &script,
                format!(
                    "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"{}\"\necho '1.5.13'\n",
                    invocations.display()
                ),
            )
            .expect("write fake agy");
            let mut perms = std::fs::metadata(&script).expect("meta").permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&script, perms).expect("chmod");
            script
        };
        #[cfg(windows)]
        let fake_agy = {
            let script = temp.path().join("fake-agy.cmd");
            std::fs::write(
                &script,
                format!(
                    "@echo off\r\necho %*>>\"{}\"\r\necho 1.5.13\r\n",
                    invocations.display()
                ),
            )
            .expect("write fake agy");
            script
        };

        std::fs::write(
            state_dir.join("settings.json"),
            serde_json::to_string(&json!({
                "providerInstances": {
                    "antigravity": {
                        "driver": "antigravity",
                        "enabled": true,
                        "config": { "binaryPath": fake_agy.to_string_lossy() }
                    }
                }
            }))
            .expect("serialize settings"),
        )
        .expect("write settings");

        let fetchers = production_fetchers(
            crate::server_settings::ProviderSettingsStore::new(&state_dir),
            None,
        );
        let service = ProviderUsageService::new(fetchers, Arc::new(OffsetDateTime::now_utc));
        let refreshed = service
            .refresh_forced(Some(vec![ProviderUsageProvider::Antigravity]))
            .await;
        let antigravity = refreshed
            .providers
            .iter()
            .find(|snapshot| snapshot.provider == ProviderUsageProvider::Antigravity)
            .expect("targeted refresh returns unavailable snapshot");
        assert_eq!(antigravity.status, ProviderUsageStatus::Unavailable);
        assert!(
            !invocations.exists(),
            "targeted forced antigravity refresh must never spawn agy (--version or -p /usage); logged: {:?}",
            std::fs::read_to_string(&invocations).ok()
        );
    }

    #[test]
    fn provider_usage_types_expose_optional_usage_access_and_denied_reset_error_code() {
        let now = OffsetDateTime::UNIX_EPOCH;
        let mut snapshot = unavailable_snapshot(ProviderUsageProvider::Claude, now, "ask");
        assert_eq!(snapshot.usage_access, None);
        snapshot.usage_access = Some(crate::server_settings::ProviderUsageAccess::Ask);
        assert_eq!(
            snapshot.usage_access,
            Some(crate::server_settings::ProviderUsageAccess::Ask)
        );

        let generic = ProviderUsageCommandError::new("generic");
        assert_eq!(generic.code, None);
        let denied =
            ProviderUsageCommandError::usage_access_denied("Codex usage access is not allowed.");
        assert_eq!(
            denied.code,
            Some(ProviderUsageResetErrorCode::UsageAccessDenied)
        );
    }

    #[tokio::test]
    async fn consent_gate_blocks_ask_and_deny_without_touching_fetchers_or_throttle_slot() {
        let now_value = Arc::new(std::sync::Mutex::new(
            OffsetDateTime::from_unix_timestamp(1_800_000_000).expect("timestamp"),
        ));
        let claude_calls = Arc::new(AtomicUsize::new(0));
        let codex_calls = Arc::new(AtomicUsize::new(0));
        let reset_calls = Arc::new(AtomicUsize::new(0));
        let service = ProviderUsageService::with_usage_access_consent(
            vec![
                ProviderUsageFetcher {
                    provider: ProviderUsageProvider::Claude,
                    fetch: Arc::new({
                        let claude_calls = claude_calls.clone();
                        let now_value = now_value.clone();
                        move || {
                            claude_calls.fetch_add(1, Ordering::SeqCst);
                            let now = *now_value.lock().expect("now");
                            Box::pin(async move {
                                Ok(snapshot_with_session(
                                    ProviderUsageProvider::Claude,
                                    now,
                                    30,
                                ))
                            })
                        }
                    }),
                },
                ProviderUsageFetcher {
                    provider: ProviderUsageProvider::Codex,
                    fetch: Arc::new({
                        let codex_calls = codex_calls.clone();
                        let now_value = now_value.clone();
                        move || {
                            codex_calls.fetch_add(1, Ordering::SeqCst);
                            let now = *now_value.lock().expect("now");
                            Box::pin(async move { Ok(codex_snapshot_with_credits(now, 2)) })
                        }
                    }),
                },
            ],
            Arc::new({
                let now_value = now_value.clone();
                move || *now_value.lock().expect("now")
            }),
            crate::server_settings::UsageAccessSettings {
                claude: crate::server_settings::ProviderUsageAccess::Ask,
                codex: crate::server_settings::ProviderUsageAccess::Deny,
            },
        )
        .with_codex_rate_limit_reset_consumer({
            let reset_calls = reset_calls.clone();
            move |_| {
                reset_calls.fetch_add(1, Ordering::SeqCst);
                async { Ok(CodexRateLimitResetOutcome::Reset) }
            }
        });

        for result in [
            service.read().await,
            service.refresh(None).await,
            service
                .refresh(Some(vec![ProviderUsageProvider::Claude]))
                .await,
            service
                .refresh(Some(vec![ProviderUsageProvider::Codex]))
                .await,
            service.refresh_forced(None).await,
            service
                .refresh_forced(Some(vec![
                    ProviderUsageProvider::Claude,
                    ProviderUsageProvider::Codex,
                ]))
                .await,
        ] {
            assert_eq!(result.providers[0].status, ProviderUsageStatus::Unavailable);
            assert_eq!(
                result.providers[0].usage_access,
                Some(crate::server_settings::ProviderUsageAccess::Ask)
            );
            assert_eq!(result.providers[1].status, ProviderUsageStatus::Unavailable);
            assert_eq!(
                result.providers[1].usage_access,
                Some(crate::server_settings::ProviderUsageAccess::Deny)
            );
        }
        assert_eq!(claude_calls.load(Ordering::SeqCst), 0);
        assert_eq!(codex_calls.load(Ordering::SeqCst), 0);

        let reset_err = service
            .consume_codex_rate_limit_reset("req-1")
            .await
            .expect_err("denied codex reset must fail");
        assert_eq!(
            reset_err.code,
            Some(ProviderUsageResetErrorCode::UsageAccessDenied)
        );
        assert_eq!(reset_calls.load(Ordering::SeqCst), 0);

        // Switching Claude ask -> allow without waiting 30s runs immediately with force: true
        // and leaves Codex (deny) untouched, even if a denied call happened 5s earlier.
        *now_value.lock().expect("now") += time::Duration::seconds(5);
        service
            .on_usage_access_changed(crate::server_settings::UsageAccessSettings {
                claude: crate::server_settings::ProviderUsageAccess::Allow,
                codex: crate::server_settings::ProviderUsageAccess::Deny,
            })
            .await;

        let allowed_throttled = service.refresh(None).await;
        assert_eq!(claude_calls.load(Ordering::SeqCst), 1);
        assert_eq!(codex_calls.load(Ordering::SeqCst), 0);
        assert_eq!(
            allowed_throttled.providers[0].status,
            ProviderUsageStatus::Ok
        );
        assert_eq!(
            allowed_throttled.providers[0].usage_access,
            Some(crate::server_settings::ProviderUsageAccess::Allow)
        );
        assert_eq!(
            allowed_throttled.providers[1].status,
            ProviderUsageStatus::Unavailable
        );
        assert_eq!(
            allowed_throttled.providers[1].usage_access,
            Some(crate::server_settings::ProviderUsageAccess::Deny)
        );

        // 5 seconds later (within the 30s throttle), a post-Allow forced refresh bypasses throttle.
        *now_value.lock().expect("now") += time::Duration::seconds(5);
        let forced = service
            .refresh_forced(Some(vec![ProviderUsageProvider::Claude]))
            .await;
        assert_eq!(claude_calls.load(Ordering::SeqCst), 2);
        assert_eq!(codex_calls.load(Ordering::SeqCst), 0);
        assert_eq!(forced.providers[0].status, ProviderUsageStatus::Ok);
    }

    #[tokio::test]
    async fn revoking_claude_mid_mixed_refresh_aborts_only_claude_purges_cache_and_prevents_repopulation()
     {
        let now = OffsetDateTime::from_unix_timestamp(1_800_000_000).expect("timestamp");
        let claude_calls = Arc::new(AtomicUsize::new(0));
        let claude_active = Arc::new(AtomicUsize::new(0));
        let (claude_entered_tx, claude_entered_rx) = tokio::sync::oneshot::channel();
        let (_claude_release_tx, claude_release_rx) = tokio::sync::oneshot::channel::<()>();
        let claude_entered_tx = Arc::new(std::sync::Mutex::new(Some(claude_entered_tx)));
        let claude_release_rx = Arc::new(std::sync::Mutex::new(Some(claude_release_rx)));

        let codex_calls = Arc::new(AtomicUsize::new(0));
        let (codex_entered_tx, codex_entered_rx) = tokio::sync::oneshot::channel();
        let (codex_release_tx, codex_release_rx) = tokio::sync::oneshot::channel();
        let codex_entered_tx = Arc::new(std::sync::Mutex::new(Some(codex_entered_tx)));
        let codex_release_rx = Arc::new(std::sync::Mutex::new(Some(codex_release_rx)));

        let service = ProviderUsageService::with_usage_access_consent(
            vec![
                ProviderUsageFetcher {
                    provider: ProviderUsageProvider::Claude,
                    fetch: Arc::new({
                        let claude_calls = claude_calls.clone();
                        let claude_active = claude_active.clone();
                        let claude_entered_tx = claude_entered_tx.clone();
                        let claude_release_rx = claude_release_rx.clone();
                        move || {
                            let call = claude_calls.fetch_add(1, Ordering::SeqCst);
                            let claude_active = claude_active.clone();
                            let claude_entered_tx = claude_entered_tx.clone();
                            let claude_release_rx = claude_release_rx.clone();
                            Box::pin(async move {
                                if call == 0 {
                                    return Ok(snapshot_with_session(
                                        ProviderUsageProvider::Claude,
                                        now,
                                        25,
                                    ));
                                }
                                let _active = ActiveFetchGuard::enter(claude_active);
                                let tx = claude_entered_tx.lock().expect("tx").take();
                                if let Some(tx) = tx {
                                    let _ = tx.send(());
                                }
                                let rx = claude_release_rx.lock().expect("rx").take();
                                if let Some(rx) = rx {
                                    let _ = rx.await;
                                }
                                Ok(snapshot_with_session(
                                    ProviderUsageProvider::Claude,
                                    now,
                                    99,
                                ))
                            })
                        }
                    }),
                },
                ProviderUsageFetcher {
                    provider: ProviderUsageProvider::Codex,
                    fetch: Arc::new({
                        let codex_calls = codex_calls.clone();
                        let codex_entered_tx = codex_entered_tx.clone();
                        let codex_release_rx = codex_release_rx.clone();
                        move || {
                            let call = codex_calls.fetch_add(1, Ordering::SeqCst);
                            let codex_entered_tx = codex_entered_tx.clone();
                            let codex_release_rx = codex_release_rx.clone();
                            Box::pin(async move {
                                if call == 0 {
                                    return Ok(codex_snapshot_with_credits(now, 1));
                                }
                                let tx = codex_entered_tx.lock().expect("tx").take();
                                if let Some(tx) = tx {
                                    let _ = tx.send(());
                                }
                                let rx = codex_release_rx.lock().expect("rx").take();
                                if let Some(rx) = rx {
                                    let _ = rx.await;
                                }
                                Ok(codex_snapshot_with_credits(now, 4))
                            })
                        }
                    }),
                },
            ],
            Arc::new(move || now),
            crate::server_settings::UsageAccessSettings::all_allowed(),
        );

        // Prime cached "ok" snapshots for both providers.
        let initial = service.refresh(None).await;
        assert_eq!(initial.providers[0].status, ProviderUsageStatus::Ok);
        assert_eq!(initial.providers[1].status, ProviderUsageStatus::Ok);

        // Start a mixed forced refresh where both Claude and Codex block on channels.
        let in_flight = tokio::spawn({
            let service = service.clone();
            async move { service.refresh_forced(None).await }
        });
        claude_entered_rx.await.expect("claude entered");
        codex_entered_rx.await.expect("codex entered");
        assert_eq!(claude_active.load(Ordering::SeqCst), 1);

        // Revoke Claude to ask while Codex stays allow.
        service
            .on_usage_access_changed(crate::server_settings::UsageAccessSettings {
                claude: crate::server_settings::ProviderUsageAccess::Ask,
                codex: crate::server_settings::ProviderUsageAccess::Allow,
            })
            .await;

        // Claude's worker must be aborted without ever releasing its channel.
        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                if claude_active.load(Ordering::SeqCst) == 0 {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("Claude worker must be aborted immediately on revocation");

        // Immediately reading cache shows Claude purged and unavailable, never the prior "ok" snapshot.
        let immediate = service.read().await;
        assert_eq!(
            immediate.providers[0].status,
            ProviderUsageStatus::Unavailable
        );
        assert_eq!(
            immediate.providers[0].usage_access,
            Some(crate::server_settings::ProviderUsageAccess::Ask)
        );
        assert!(immediate.providers[0].session.is_none());

        // Re-allowing Claude before Codex even finishes and releasing Codex must complete cleanly
        // without panicking and without the aborted Claude worker repopulating the cache.
        service
            .on_usage_access_changed(crate::server_settings::UsageAccessSettings {
                claude: crate::server_settings::ProviderUsageAccess::Allow,
                codex: crate::server_settings::ProviderUsageAccess::Allow,
            })
            .await;
        let _ = codex_release_tx.send(());
        let finished = tokio::time::timeout(Duration::from_secs(1), in_flight)
            .await
            .expect("mixed refresh completes once Codex releases")
            .expect("mixed refresh must not panic on abort");
        assert_eq!(
            finished.providers[0].status,
            ProviderUsageStatus::Unavailable
        );
        assert_eq!(
            finished.providers[0].usage_access,
            Some(crate::server_settings::ProviderUsageAccess::Allow)
        );
        assert_eq!(finished.providers[1].status, ProviderUsageStatus::Ok);
        assert_eq!(
            finished.providers[1]
                .rate_limit_reset_credits
                .as_ref()
                .map(|c| c.available_count),
            Some(4)
        );

        let after_reallow = service.read().await;
        assert_eq!(
            after_reallow.providers[0].status,
            ProviderUsageStatus::Unavailable,
            "aborted in-flight Claude worker must not repopulate cache"
        );
        assert!(after_reallow.providers[0].session.is_none());
    }

    #[tokio::test]
    async fn revoking_claude_aborts_all_overlapping_forced_refresh_workers() {
        let now = OffsetDateTime::from_unix_timestamp(1_800_000_000).expect("timestamp");
        let active = Arc::new(AtomicUsize::new(0));
        let post_wait_calls = Arc::new(AtomicUsize::new(0));
        let (entered_tx, mut entered_rx) = tokio::sync::mpsc::unbounded_channel();
        let release = Arc::new(tokio::sync::Notify::new());

        let service = ProviderUsageService::with_usage_access_consent(
            vec![ProviderUsageFetcher {
                provider: ProviderUsageProvider::Claude,
                fetch: Arc::new({
                    let active = active.clone();
                    let post_wait_calls = post_wait_calls.clone();
                    let entered_tx = entered_tx.clone();
                    let release = release.clone();
                    move || {
                        let active = active.clone();
                        let post_wait_calls = post_wait_calls.clone();
                        let entered_tx = entered_tx.clone();
                        let release = release.clone();
                        Box::pin(async move {
                            let _active = ActiveFetchGuard::enter(active);
                            entered_tx.send(()).expect("signal claude fetch start");
                            release.notified().await;
                            post_wait_calls.fetch_add(1, Ordering::SeqCst);
                            Ok(snapshot_with_session(
                                ProviderUsageProvider::Claude,
                                now,
                                99,
                            ))
                        })
                    }
                }),
            }],
            Arc::new(move || now),
            crate::server_settings::UsageAccessSettings::all_allowed(),
        );

        let first = tokio::spawn({
            let service = service.clone();
            async move {
                service
                    .refresh_forced(Some(vec![ProviderUsageProvider::Claude]))
                    .await
            }
        });
        entered_rx.recv().await.expect("first worker entered");

        let second = tokio::spawn({
            let service = service.clone();
            async move {
                service
                    .refresh_forced(Some(vec![ProviderUsageProvider::Claude]))
                    .await
            }
        });
        entered_rx.recv().await.expect("second worker entered");
        assert_eq!(active.load(Ordering::SeqCst), 2);

        service
            .on_usage_access_changed(crate::server_settings::UsageAccessSettings {
                claude: crate::server_settings::ProviderUsageAccess::Ask,
                codex: crate::server_settings::ProviderUsageAccess::Allow,
            })
            .await;

        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                if active.load(Ordering::SeqCst) == 0 {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("both overlapping Claude workers must abort immediately on revocation");

        release.notify_waiters();
        let (first_res, second_res) = tokio::time::timeout(Duration::from_secs(1), async {
            tokio::join!(first, second)
        })
        .await
        .expect("overlapping refresh callers complete after abort");
        assert_eq!(
            first_res.expect("first join").providers[0].status,
            ProviderUsageStatus::Unavailable
        );
        assert_eq!(
            second_res.expect("second join").providers[0].status,
            ProviderUsageStatus::Unavailable
        );
        assert_eq!(post_wait_calls.load(Ordering::SeqCst), 0);
        let state = service.state.lock().await;
        assert!(
            state.provider_worker_abort_handles.is_empty(),
            "abort handles map must be empty after revocation and worker completion"
        );
    }

    #[tokio::test]
    async fn revoking_codex_aborts_in_flight_rate_limit_reset_and_returns_usage_access_denied() {
        let now = OffsetDateTime::from_unix_timestamp(1_800_000_000).expect("timestamp");
        let active = Arc::new(AtomicUsize::new(0));
        let post_calls = Arc::new(AtomicUsize::new(0));
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let entered_tx = Arc::new(std::sync::Mutex::new(Some(entered_tx)));
        let release = Arc::new(tokio::sync::Notify::new());

        let service = ProviderUsageService::with_usage_access_consent(
            Vec::new(),
            Arc::new(move || now),
            crate::server_settings::UsageAccessSettings::all_allowed(),
        )
        .with_codex_rate_limit_reset_consumer({
            let active = active.clone();
            let post_calls = post_calls.clone();
            let entered_tx = entered_tx.clone();
            let release = release.clone();
            move |_| {
                let active = active.clone();
                let post_calls = post_calls.clone();
                let entered_tx = entered_tx.clone();
                let release = release.clone();
                async move {
                    let _active = ActiveFetchGuard::enter(active);
                    if let Some(tx) = entered_tx.lock().expect("entered tx").take() {
                        let _ = tx.send(());
                    }
                    release.notified().await;
                    post_calls.fetch_add(1, Ordering::SeqCst);
                    Ok(CodexRateLimitResetOutcome::Reset)
                }
            }
        });

        let reset_task = tokio::spawn({
            let service = service.clone();
            async move {
                service
                    .consume_codex_rate_limit_reset("req-in-flight")
                    .await
            }
        });
        entered_rx.await.expect("reset consumer entered");
        assert_eq!(active.load(Ordering::SeqCst), 1);

        service
            .on_usage_access_changed(crate::server_settings::UsageAccessSettings {
                claude: crate::server_settings::ProviderUsageAccess::Allow,
                codex: crate::server_settings::ProviderUsageAccess::Deny,
            })
            .await;

        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                if active.load(Ordering::SeqCst) == 0 {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("in-flight Codex reset consumer must abort immediately on revocation");

        release.notify_waiters();
        let result = tokio::time::timeout(Duration::from_secs(1), reset_task)
            .await
            .expect("reset task completes after abort")
            .expect("reset task must not panic on abort");
        let err = result.expect_err("revoked Codex reset must fail with UsageAccessDenied");
        assert_eq!(
            err.code,
            Some(ProviderUsageResetErrorCode::UsageAccessDenied)
        );
        assert_eq!(post_calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn cancelling_codex_reset_rpc_keeps_redemption_lock_until_worker_unwinds() {
        struct SlowUnwindGuard {
            active: Arc<AtomicUsize>,
            drop_finished: Arc<std::sync::atomic::AtomicBool>,
            hold_drop: bool,
        }

        impl Drop for SlowUnwindGuard {
            fn drop(&mut self) {
                if self.hold_drop {
                    std::thread::sleep(Duration::from_millis(40));
                    self.drop_finished.store(true, Ordering::SeqCst);
                }
                self.active.fetch_sub(1, Ordering::SeqCst);
            }
        }

        let now = OffsetDateTime::from_unix_timestamp(1_800_000_000).expect("timestamp");
        let active = Arc::new(AtomicUsize::new(0));
        let maximum_active = Arc::new(AtomicUsize::new(0));
        let drop_finished = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let first_drop_finished_seen_by_second =
            Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let entered_tx = Arc::new(std::sync::Mutex::new(Some(entered_tx)));

        let service = ProviderUsageService::new(
            vec![test_fetcher(move || async move {
                Ok(codex_snapshot_with_credits(now, 1))
            })],
            Arc::new(move || now),
        )
        .with_codex_rate_limit_reset_consumer({
            let active = active.clone();
            let maximum_active = maximum_active.clone();
            let drop_finished = drop_finished.clone();
            let first_drop_finished_seen_by_second = first_drop_finished_seen_by_second.clone();
            let entered_tx = entered_tx.clone();
            move |request_id| {
                let active = active.clone();
                let maximum_active = maximum_active.clone();
                let drop_finished = drop_finished.clone();
                let first_drop_finished_seen_by_second = first_drop_finished_seen_by_second.clone();
                let entered_tx = entered_tx.clone();
                async move {
                    let current = active.fetch_add(1, Ordering::SeqCst) + 1;
                    maximum_active.fetch_max(current, Ordering::SeqCst);
                    let _guard = SlowUnwindGuard {
                        active: active.clone(),
                        drop_finished: drop_finished.clone(),
                        hold_drop: request_id == "req-cancel",
                    };
                    if request_id == "req-cancel" {
                        if let Some(tx) = entered_tx.lock().expect("entered tx").take() {
                            let _ = tx.send(());
                        }
                        std::future::pending::<()>().await;
                    } else {
                        first_drop_finished_seen_by_second
                            .store(drop_finished.load(Ordering::SeqCst), Ordering::SeqCst);
                    }
                    Ok(CodexRateLimitResetOutcome::Reset)
                }
            }
        });

        let first_rpc = tokio::spawn({
            let service = service.clone();
            async move { service.consume_codex_rate_limit_reset("req-cancel").await }
        });
        entered_rx.await.expect("first reset consumer entered");

        first_rpc.abort();
        let _ = first_rpc.await;

        service
            .consume_codex_rate_limit_reset("req-second")
            .await
            .expect("second reset completes after first finishes unwinding");

        assert_eq!(maximum_active.load(Ordering::SeqCst), 1);
        assert!(
            first_drop_finished_seen_by_second.load(Ordering::SeqCst),
            "second reset must not enter until aborted first worker finishes unwinding"
        );
    }

    #[tokio::test]
    async fn cancelling_codex_reset_while_cleanup_waits_for_state_lock_clears_abort_handle() {
        let now = OffsetDateTime::from_unix_timestamp(1_800_000_000).expect("timestamp");
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        let (worker_done_tx, worker_done_rx) = tokio::sync::oneshot::channel();
        let entered_tx = Arc::new(std::sync::Mutex::new(Some(entered_tx)));
        let release_rx = Arc::new(std::sync::Mutex::new(Some(release_rx)));
        let worker_done_tx = Arc::new(std::sync::Mutex::new(Some(worker_done_tx)));

        struct WorkerDoneSignal(Arc<std::sync::Mutex<Option<tokio::sync::oneshot::Sender<()>>>>);
        impl Drop for WorkerDoneSignal {
            fn drop(&mut self) {
                if let Some(tx) = self.0.lock().expect("worker done tx").take() {
                    let _ = tx.send(());
                }
            }
        }

        let service = ProviderUsageService::new(
            vec![test_fetcher(move || async move {
                Ok(codex_snapshot_with_credits(now, 1))
            })],
            Arc::new(move || now),
        )
        .with_codex_rate_limit_reset_consumer({
            let entered_tx = entered_tx.clone();
            let release_rx = release_rx.clone();
            let worker_done_tx = worker_done_tx.clone();
            move |_| {
                let entered_tx = entered_tx.clone();
                let release_rx = release_rx.clone();
                let worker_done_tx = worker_done_tx.clone();
                async move {
                    let _done = WorkerDoneSignal(worker_done_tx);
                    if let Some(tx) = entered_tx.lock().expect("entered tx").take() {
                        let _ = tx.send(());
                    }
                    let rx = release_rx.lock().expect("release rx").take();
                    if let Some(rx) = rx {
                        let _ = rx.await;
                    }
                    Ok(CodexRateLimitResetOutcome::Reset)
                }
            }
        });

        let reset_task = tokio::spawn({
            let service = service.clone();
            async move { service.consume_codex_rate_limit_reset("req-cleanup").await }
        });
        entered_rx.await.expect("reset consumer entered");

        let state_guard = service.state.lock().await;
        assert_eq!(state_guard.codex_reset_abort_handles.len(), 1);
        let _ = release_tx.send(());
        worker_done_rx.await.expect("reset worker completed");
        tokio::time::sleep(Duration::from_millis(20)).await;

        reset_task.abort();
        let _ = reset_task.await;
        drop(state_guard);

        tokio::time::timeout(Duration::from_millis(200), async {
            loop {
                if service
                    .state
                    .lock()
                    .await
                    .codex_reset_abort_handles
                    .is_empty()
                {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("codex_reset_abort_handles must become empty after lock release");
    }

    #[tokio::test]
    async fn concurrent_codex_reset_waits_for_first_post_reset_forced_refresh_before_second_redemption()
     {
        let now = OffsetDateTime::from_unix_timestamp(1_800_000_000).expect("timestamp");
        let fetch_calls = Arc::new(AtomicUsize::new(0));
        let first_fetch_completed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let second_redemption_entered = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (first_fetch_entered_tx, first_fetch_entered_rx) = tokio::sync::oneshot::channel();
        let first_fetch_entered_tx = Arc::new(std::sync::Mutex::new(Some(first_fetch_entered_tx)));
        let first_fetch_release = Arc::new(tokio::sync::Notify::new());
        let second_fetch_release = Arc::new(tokio::sync::Notify::new());

        let service = ProviderUsageService::new(
            vec![test_fetcher({
                let fetch_calls = fetch_calls.clone();
                let first_fetch_completed = first_fetch_completed.clone();
                let first_fetch_entered_tx = first_fetch_entered_tx.clone();
                let first_fetch_release = first_fetch_release.clone();
                let second_fetch_release = second_fetch_release.clone();
                move || {
                    let call = fetch_calls.fetch_add(1, Ordering::SeqCst);
                    let first_fetch_completed = first_fetch_completed.clone();
                    let first_fetch_entered_tx = first_fetch_entered_tx.clone();
                    let first_fetch_release = first_fetch_release.clone();
                    let second_fetch_release = second_fetch_release.clone();
                    async move {
                        match call {
                            0 => Ok(codex_snapshot_with_credits(now, 2)),
                            1 => {
                                if let Some(tx) =
                                    first_fetch_entered_tx.lock().expect("entered tx").take()
                                {
                                    let _ = tx.send(());
                                }
                                first_fetch_release.notified().await;
                                first_fetch_completed.store(true, Ordering::SeqCst);
                                Ok(codex_snapshot_with_credits(now, 1))
                            }
                            _ => {
                                if !first_fetch_completed.load(Ordering::SeqCst) {
                                    second_fetch_release.notified().await;
                                }
                                Ok(codex_snapshot_with_credits(now, 0))
                            }
                        }
                    }
                }
            })],
            Arc::new(move || now),
        )
        .with_codex_rate_limit_reset_consumer({
            let second_redemption_entered = second_redemption_entered.clone();
            move |request_id| {
                let second_redemption_entered = second_redemption_entered.clone();
                async move {
                    if request_id == "req-2" {
                        second_redemption_entered.store(true, Ordering::SeqCst);
                    }
                    Ok(CodexRateLimitResetOutcome::Reset)
                }
            }
        });

        let seeded = service
            .refresh(Some(vec![ProviderUsageProvider::Codex]))
            .await;
        assert_eq!(
            seeded
                .providers
                .iter()
                .find(|provider| provider.provider == ProviderUsageProvider::Codex)
                .and_then(|provider| provider.rate_limit_reset_credits.as_ref())
                .map(|credits| credits.available_count),
            Some(2)
        );

        let first = tokio::spawn({
            let service = service.clone();
            async move { service.consume_codex_rate_limit_reset("req-1").await }
        });
        first_fetch_entered_rx
            .await
            .expect("first forced fetch entered");

        let second = tokio::spawn({
            let service = service.clone();
            async move { service.consume_codex_rate_limit_reset("req-2").await }
        });
        tokio::time::sleep(Duration::from_millis(30)).await;

        assert!(
            !second_redemption_entered.load(Ordering::SeqCst),
            "second reset must not start redemption before first reset's forced refresh completes"
        );
        assert_eq!(
            fetch_calls.load(Ordering::SeqCst),
            2,
            "second reset must not start forced fetch before first reset's forced refresh completes"
        );

        first_fetch_release.notify_waiters();
        let first_result = tokio::time::timeout(Duration::from_secs(1), first)
            .await
            .expect("first reset completes")
            .expect("first reset task must not panic")
            .expect("first reset succeeds");
        assert_eq!(
            first_result
                .usage
                .providers
                .iter()
                .find(|provider| provider.provider == ProviderUsageProvider::Codex)
                .and_then(|provider| provider.rate_limit_reset_credits.as_ref())
                .map(|credits| credits.available_count),
            Some(1),
            "first reset RPC must return post-redemption credit count (1, not stale 2)"
        );

        second_fetch_release.notify_waiters();
        let second_result = tokio::time::timeout(Duration::from_secs(1), second)
            .await
            .expect("second reset completes")
            .expect("second reset task must not panic")
            .expect("second reset succeeds");
        assert_eq!(
            second_result
                .usage
                .providers
                .iter()
                .find(|provider| provider.provider == ProviderUsageProvider::Codex)
                .and_then(|provider| provider.rate_limit_reset_credits.as_ref())
                .map(|credits| credits.available_count),
            Some(0)
        );
        assert_eq!(fetch_calls.load(Ordering::SeqCst), 3);
    }
}
