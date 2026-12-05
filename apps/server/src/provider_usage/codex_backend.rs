use std::{
    collections::HashMap,
    fmt,
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use reqwest::{Client, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{
    CodexRateLimitResetOutcome, ProviderUsageCommandError, ProviderUsageWindow,
    RateLimitResetCredits, parse_reset,
};

const CODEX_BACKEND_BASE: &str = "https://chatgpt.com/backend-api/wham";

#[derive(Clone, Debug)]
pub(super) struct CodexBackendEndpoints {
    usage: String,
    reset_credits: String,
    consume_reset_credit: String,
}

impl CodexBackendEndpoints {
    pub(super) fn production() -> Self {
        Self::for_base(CODEX_BACKEND_BASE)
    }

    fn for_base(base: &str) -> Self {
        let base = base.trim_end_matches('/');
        Self {
            usage: format!("{base}/usage"),
            reset_credits: format!("{base}/rate-limit-reset-credits"),
            consume_reset_credit: format!("{base}/rate-limit-reset-credits/consume"),
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct CodexBackendUsage {
    pub(super) session: Option<ProviderUsageWindow>,
    pub(super) weekly: Option<ProviderUsageWindow>,
    pub(super) plan_type: String,
    pub(super) rate_limit_reset_credits: Option<RateLimitResetCredits>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) enum CodexBackendFetch {
    Success(CodexBackendUsage),
    Fallback(CodexBackendFallback),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum CodexBackendFallbackKind {
    Credentials,
    Authorization,
    Unavailable,
    Incompatible,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct CodexBackendFallback {
    kind: CodexBackendFallbackKind,
    message: &'static str,
}

impl CodexBackendFallback {
    fn new(kind: CodexBackendFallbackKind, message: &'static str) -> Self {
        Self { kind, message }
    }
}

impl fmt::Display for CodexBackendFallback {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.message)
    }
}

#[derive(Deserialize)]
struct CodexAuthFile {
    tokens: Option<CodexAuthTokens>,
}

#[derive(Deserialize)]
struct CodexAuthTokens {
    access_token: Option<String>,
    account_id: Option<String>,
}

struct CodexBackendAuth {
    access_token: String,
    account_id: Option<String>,
}

tokio::task_local! {
    static CODEX_ACCESS_GATE: CodexAccessGate;
}

#[derive(Clone)]
pub(super) struct CodexAccessGate {
    epoch: Arc<AtomicU64>,
    expected_epoch: u64,
}

impl CodexAccessGate {
    pub(super) fn new(epoch: Arc<AtomicU64>, expected_epoch: u64) -> Self {
        Self {
            epoch,
            expected_epoch,
        }
    }

    pub(super) fn is_allowed(&self) -> bool {
        self.epoch.load(Ordering::Acquire) == self.expected_epoch
    }
}

pub(super) fn scope_codex_access_gate<F>(
    gate: CodexAccessGate,
    future: F,
) -> impl Future<Output = F::Output>
where
    F: Future,
{
    CODEX_ACCESS_GATE.scope(gate, future)
}

pub(super) fn current_codex_access_gate() -> Option<CodexAccessGate> {
    CODEX_ACCESS_GATE.try_with(Clone::clone).ok()
}

#[derive(Clone)]
struct AuthReadPermit {
    registry: Arc<AuthReadRegistry>,
    path: PathBuf,
    id: u64,
}

impl AuthReadPermit {
    fn enter_blocking_read(&self) -> bool {
        let mut reads = self
            .registry
            .reads
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        match reads.get(&self.path) {
            Some(current) if current.id == self.id && current.has_allowed_waiter() => true,
            Some(current) if current.id == self.id => {
                reads.remove(&self.path);
                false
            }
            _ => false,
        }
    }
}

type AuthReadFuture = Pin<Box<dyn Future<Output = Result<Vec<u8>, ()>> + Send>>;
type AuthReader = Arc<dyn Fn(PathBuf, AuthReadPermit) -> AuthReadFuture + Send + Sync>;
type BlockingFileRead = Arc<dyn Fn(&Path) -> std::io::Result<Vec<u8>> + Send + Sync>;

#[derive(Clone)]
enum AuthReadOutcome {
    Bytes(Arc<Vec<u8>>),
    Failed,
}

struct ActiveAuthRead {
    id: u64,
    sender: tokio::sync::watch::Sender<Option<AuthReadOutcome>>,
    waiters: Vec<(u64, Option<CodexAccessGate>)>,
    next_waiter_id: u64,
    started: bool,
}

impl ActiveAuthRead {
    fn has_allowed_waiter(&self) -> bool {
        self.waiters
            .iter()
            .any(|(_, gate)| gate.as_ref().is_none_or(CodexAccessGate::is_allowed))
    }
}

struct SharedAuthRead {
    id: u64,
    waiter_id: u64,
    path: PathBuf,
    registry: Arc<AuthReadRegistry>,
    receiver: tokio::sync::watch::Receiver<Option<AuthReadOutcome>>,
}

impl Drop for SharedAuthRead {
    fn drop(&mut self) {
        let mut reads = self
            .registry
            .reads
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(active) = reads.get_mut(&self.path)
            && active.id == self.id
        {
            active
                .waiters
                .retain(|(waiter_id, _)| *waiter_id != self.waiter_id);
            if active.waiters.is_empty() && !active.started {
                reads.remove(&self.path);
            }
        }
    }
}

static PRODUCTION_AUTH_READER: OnceLock<AuthReader> = OnceLock::new();

struct AuthReadRegistry {
    reads: Mutex<HashMap<PathBuf, ActiveAuthRead>>,
    next_id: AtomicU64,
}

impl Default for AuthReadRegistry {
    fn default() -> Self {
        Self {
            reads: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
        }
    }
}

struct AuthReadOwner {
    registry: Arc<AuthReadRegistry>,
    path: PathBuf,
    id: u64,
    sender: Option<tokio::sync::watch::Sender<Option<AuthReadOutcome>>>,
}

impl AuthReadOwner {
    fn claim_start(&self) -> bool {
        let mut reads = self
            .registry
            .reads
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        match reads.get_mut(&self.path) {
            Some(current) if current.id == self.id && current.has_allowed_waiter() => {
                current.started = true;
                true
            }
            Some(current) if current.id == self.id => {
                reads.remove(&self.path);
                false
            }
            _ => false,
        }
    }

    fn publish(mut self, outcome: AuthReadOutcome) {
        self.remove_registration();
        if let Some(sender) = self.sender.take() {
            sender.send_replace(Some(outcome));
        }
    }

    fn remove_registration(&mut self) {
        let mut reads = self
            .registry
            .reads
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if reads
            .get(&self.path)
            .is_some_and(|current| current.id == self.id)
        {
            reads.remove(&self.path);
        }
    }
}

impl Drop for AuthReadOwner {
    fn drop(&mut self) {
        self.remove_registration();
    }
}

static AUTH_READ_REGISTRY: OnceLock<Arc<AuthReadRegistry>> = OnceLock::new();

#[derive(Deserialize)]
struct BackendUsageResponse {
    plan_type: Option<String>,
    rate_limit: Option<BackendRateLimit>,
    rate_limit_reset_credits: Option<BackendRateLimitResetCredits>,
}

#[derive(Deserialize)]
struct BackendRateLimit {
    primary_window: Option<BackendRateLimitWindow>,
    secondary_window: Option<BackendRateLimitWindow>,
}

#[derive(Deserialize)]
struct BackendRateLimitWindow {
    used_percent: Option<f64>,
    limit_window_seconds: Option<f64>,
    reset_at: Option<Value>,
}

#[derive(Deserialize)]
struct BackendRateLimitResetCredits {
    available_count: Option<Value>,
    total_earned_count: Option<Value>,
    credits: Option<Vec<BackendResetCredit>>,
}

#[derive(Deserialize)]
struct BackendResetCredit {
    status: Option<String>,
    expires_at: Option<Value>,
}

#[derive(Serialize)]
struct BackendConsumeRateLimitResetCreditRequest<'a> {
    redeem_request_id: &'a str,
}

#[derive(Deserialize)]
struct BackendConsumeRateLimitResetCreditResponse {
    code: Option<String>,
}

#[cfg(test)]
pub(super) async fn consume_codex_rate_limit_reset_credit(
    codex_home: &Path,
    endpoints: &CodexBackendEndpoints,
    timeout: Duration,
    request_id: &str,
) -> Result<CodexRateLimitResetOutcome, ProviderUsageCommandError> {
    consume_codex_rate_limit_reset_credit_with_gate(
        codex_home,
        endpoints,
        timeout,
        request_id,
        current_codex_access_gate(),
    )
    .await
}

pub(super) async fn consume_codex_rate_limit_reset_credit_with_gate(
    codex_home: &Path,
    endpoints: &CodexBackendEndpoints,
    timeout: Duration,
    request_id: &str,
    gate: Option<CodexAccessGate>,
) -> Result<CodexRateLimitResetOutcome, ProviderUsageCommandError> {
    consume_codex_rate_limit_reset_credit_with_auth_reader_and_gate(
        codex_home,
        endpoints,
        timeout,
        request_id,
        production_auth_reader(),
        gate,
    )
    .await
}

#[cfg(test)]
async fn consume_codex_rate_limit_reset_credit_with_auth_reader(
    codex_home: &Path,
    endpoints: &CodexBackendEndpoints,
    timeout: Duration,
    request_id: &str,
    auth_reader: AuthReader,
) -> Result<CodexRateLimitResetOutcome, ProviderUsageCommandError> {
    consume_codex_rate_limit_reset_credit_with_auth_reader_and_gate(
        codex_home,
        endpoints,
        timeout,
        request_id,
        auth_reader,
        current_codex_access_gate(),
    )
    .await
}

async fn consume_codex_rate_limit_reset_credit_with_auth_reader_and_gate(
    codex_home: &Path,
    endpoints: &CodexBackendEndpoints,
    timeout: Duration,
    request_id: &str,
    auth_reader: AuthReader,
    gate: Option<CodexAccessGate>,
) -> Result<CodexRateLimitResetOutcome, ProviderUsageCommandError> {
    match tokio::time::timeout(
        timeout,
        consume_codex_rate_limit_reset_credit_operation(
            codex_home,
            endpoints,
            timeout,
            request_id,
            auth_reader,
            gate,
        ),
    )
    .await
    {
        Ok(result) => result,
        Err(_) => Err(ProviderUsageCommandError::new(
            "Codex reset request timed out.",
        )),
    }
}

async fn consume_codex_rate_limit_reset_credit_operation(
    codex_home: &Path,
    endpoints: &CodexBackendEndpoints,
    timeout: Duration,
    request_id: &str,
    auth_reader: AuthReader,
    gate: Option<CodexAccessGate>,
) -> Result<CodexRateLimitResetOutcome, ProviderUsageCommandError> {
    if gate.as_ref().is_some_and(|gate| !gate.is_allowed()) {
        return Err(ProviderUsageCommandError::usage_access_denied(
            "Codex usage access is not allowed.",
        ));
    }
    let auth = read_auth_with_reader_with_gate(codex_home, auth_reader, gate.clone())
        .await
        .ok_or_else(|| {
            if gate.as_ref().is_some_and(|gate| !gate.is_allowed()) {
                ProviderUsageCommandError::usage_access_denied("Codex usage access is not allowed.")
            } else {
                ProviderUsageCommandError::new("Codex backend credentials are unavailable.")
            }
        })?;
    if gate.as_ref().is_some_and(|gate| !gate.is_allowed()) {
        return Err(ProviderUsageCommandError::usage_access_denied(
            "Codex usage access is not allowed.",
        ));
    }
    let client = Client::builder()
        .timeout(timeout)
        .build()
        .map_err(|_| ProviderUsageCommandError::new("Codex reset client is unavailable."))?;
    let response = authenticated_post(&client, &endpoints.consume_reset_credit, &auth)
        .json(&BackendConsumeRateLimitResetCreditRequest {
            redeem_request_id: request_id,
        })
        .send()
        .await
        .map_err(|_| ProviderUsageCommandError::new("Codex reset request failed."))?;
    if !response.status().is_success() {
        return Err(ProviderUsageCommandError::new(format!(
            "Codex reset request failed with HTTP {}.",
            response.status().as_u16()
        )));
    }
    let payload = response
        .json::<BackendConsumeRateLimitResetCreditResponse>()
        .await
        .map_err(|_| ProviderUsageCommandError::new("Codex reset response was incompatible."))?;
    match payload.code.as_deref() {
        Some("reset") => Ok(CodexRateLimitResetOutcome::Reset),
        Some("nothing_to_reset") => Ok(CodexRateLimitResetOutcome::NothingToReset),
        Some("no_credit") => Ok(CodexRateLimitResetOutcome::NoCredit),
        Some("already_redeemed") => Ok(CodexRateLimitResetOutcome::AlreadyRedeemed),
        _ => Err(ProviderUsageCommandError::new(
            "Codex reset response had an unknown outcome.",
        )),
    }
}

#[cfg(test)]
pub(super) async fn fetch_codex_backend_usage(
    codex_home: &Path,
    endpoints: &CodexBackendEndpoints,
    timeout: Duration,
) -> CodexBackendFetch {
    fetch_codex_backend_usage_with_gate(codex_home, endpoints, timeout, current_codex_access_gate())
        .await
}

pub(super) async fn fetch_codex_backend_usage_with_gate(
    codex_home: &Path,
    endpoints: &CodexBackendEndpoints,
    timeout: Duration,
    gate: Option<CodexAccessGate>,
) -> CodexBackendFetch {
    fetch_codex_backend_usage_with_auth_reader_and_gate(
        codex_home,
        endpoints,
        timeout,
        production_auth_reader(),
        gate,
    )
    .await
}

#[cfg(test)]
async fn fetch_codex_backend_usage_with_auth_reader(
    codex_home: &Path,
    endpoints: &CodexBackendEndpoints,
    timeout: Duration,
    auth_reader: AuthReader,
) -> CodexBackendFetch {
    fetch_codex_backend_usage_with_auth_reader_and_gate(
        codex_home,
        endpoints,
        timeout,
        auth_reader,
        current_codex_access_gate(),
    )
    .await
}

async fn fetch_codex_backend_usage_with_auth_reader_and_gate(
    codex_home: &Path,
    endpoints: &CodexBackendEndpoints,
    timeout: Duration,
    auth_reader: AuthReader,
    gate: Option<CodexAccessGate>,
) -> CodexBackendFetch {
    match tokio::time::timeout(
        timeout,
        fetch_codex_backend_usage_operation(codex_home, endpoints, timeout, auth_reader, gate),
    )
    .await
    {
        Ok(result) => result,
        Err(_) => fallback(
            CodexBackendFallbackKind::Unavailable,
            "Codex backend usage request timed out.",
        ),
    }
}

async fn fetch_codex_backend_usage_operation(
    codex_home: &Path,
    endpoints: &CodexBackendEndpoints,
    timeout: Duration,
    auth_reader: AuthReader,
    gate: Option<CodexAccessGate>,
) -> CodexBackendFetch {
    if gate.as_ref().is_some_and(|gate| !gate.is_allowed()) {
        return fallback(
            CodexBackendFallbackKind::Authorization,
            "Codex usage access is not allowed.",
        );
    }
    let auth = match read_auth_with_reader_with_gate(codex_home, auth_reader, gate.clone()).await {
        Some(auth) => auth,
        None => {
            if gate.as_ref().is_some_and(|gate| !gate.is_allowed()) {
                return fallback(
                    CodexBackendFallbackKind::Authorization,
                    "Codex usage access is not allowed.",
                );
            }
            return fallback(
                CodexBackendFallbackKind::Credentials,
                "Codex backend credentials are unavailable.",
            );
        }
    };
    if gate.as_ref().is_some_and(|gate| !gate.is_allowed()) {
        return fallback(
            CodexBackendFallbackKind::Authorization,
            "Codex usage access is not allowed.",
        );
    }
    let client = match Client::builder().timeout(timeout).build() {
        Ok(client) => client,
        Err(_) => {
            return fallback(
                CodexBackendFallbackKind::Unavailable,
                "Codex backend client is unavailable.",
            );
        }
    };
    let response = match authenticated_get(&client, &endpoints.usage, &auth)
        .send()
        .await
    {
        Ok(response) => response,
        Err(_) => {
            return fallback(
                CodexBackendFallbackKind::Unavailable,
                "Codex backend usage request failed.",
            );
        }
    };
    if matches!(
        response.status(),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN
    ) {
        return fallback(
            CodexBackendFallbackKind::Authorization,
            "Codex backend authorization was rejected.",
        );
    }
    if !response.status().is_success() {
        return fallback(
            CodexBackendFallbackKind::Unavailable,
            "Codex backend usage request was unsuccessful.",
        );
    }
    let payload = match response.json::<BackendUsageResponse>().await {
        Ok(payload) => payload,
        Err(_) => {
            return fallback(
                CodexBackendFallbackKind::Incompatible,
                "Codex backend usage response was incompatible.",
            );
        }
    };
    let plan_type = match payload.plan_type.map(|plan| plan.trim().to_owned()) {
        Some(plan) if !plan.is_empty() => plan,
        _ => {
            return fallback(
                CodexBackendFallbackKind::Incompatible,
                "Codex backend usage response was missing required fields.",
            );
        }
    };
    let rate_limit = payload.rate_limit;
    let session = rate_limit
        .as_ref()
        .and_then(|limits| map_window(limits.primary_window.as_ref(), 300));
    let weekly = rate_limit
        .as_ref()
        .and_then(|limits| map_window(limits.secondary_window.as_ref(), 10_080));
    let mut credits = payload
        .rate_limit_reset_credits
        .as_ref()
        .and_then(map_reset_credits);
    if credits.as_ref().is_none_or(|credits| {
        credits.total_earned_count.is_none() || credits.next_expires_at.is_none()
    }) && let Some(supplemental) = fetch_reset_credits(&client, endpoints, &auth).await
    {
        credits = Some(merge_reset_credits(credits, supplemental));
    }

    CodexBackendFetch::Success(CodexBackendUsage {
        session,
        weekly,
        plan_type,
        rate_limit_reset_credits: credits,
    })
}

fn fallback(kind: CodexBackendFallbackKind, message: &'static str) -> CodexBackendFetch {
    CodexBackendFetch::Fallback(CodexBackendFallback::new(kind, message))
}

#[cfg(test)]
async fn read_auth(codex_home: &Path) -> Option<CodexBackendAuth> {
    read_auth_with_reader_with_gate(codex_home, production_auth_reader(), None).await
}

fn read_auth_bytes_blocking(
    path: &Path,
    permit: &AuthReadPermit,
    read_file: impl FnOnce(&Path) -> std::io::Result<Vec<u8>>,
) -> Result<Vec<u8>, ()> {
    if !permit.enter_blocking_read() {
        return Err(());
    }
    #[cfg(feature = "hermetic-test-guard")]
    if !crate::hermetic_guard::credential_path_allowed("codex auth.json", path) {
        return Err(());
    }
    read_file(path).map_err(|_| ())
}

fn blocking_auth_reader(read_file: BlockingFileRead) -> AuthReader {
    Arc::new(move |path, permit| {
        let read_file = Arc::clone(&read_file);
        let handle = tokio::task::spawn_blocking(move || {
            read_auth_bytes_blocking(&path, &permit, |path| read_file(path))
        });
        Box::pin(async move { handle.await.unwrap_or(Err(())) })
    })
}

fn production_auth_reader() -> AuthReader {
    PRODUCTION_AUTH_READER
        .get_or_init(|| blocking_auth_reader(Arc::new(|path| std::fs::read(path))))
        .clone()
}

async fn read_auth_with_reader_with_gate(
    codex_home: &Path,
    auth_reader: AuthReader,
    gate: Option<CodexAccessGate>,
) -> Option<CodexBackendAuth> {
    read_auth_with_reader_in_registry_and_gate(
        codex_home,
        auth_reader,
        AUTH_READ_REGISTRY
            .get_or_init(|| Arc::new(AuthReadRegistry::default()))
            .clone(),
        gate,
    )
    .await
}

#[cfg(test)]
async fn read_auth_with_reader_in_registry(
    codex_home: &Path,
    auth_reader: AuthReader,
    registry: Arc<AuthReadRegistry>,
) -> Option<CodexBackendAuth> {
    read_auth_with_reader_in_registry_and_gate(
        codex_home,
        auth_reader,
        registry,
        current_codex_access_gate(),
    )
    .await
}

async fn read_auth_with_reader_in_registry_and_gate(
    codex_home: &Path,
    auth_reader: AuthReader,
    registry: Arc<AuthReadRegistry>,
    gate: Option<CodexAccessGate>,
) -> Option<CodexBackendAuth> {
    if gate.as_ref().is_some_and(|gate| !gate.is_allowed()) {
        return None;
    }
    let mut read = shared_auth_read_with_registry_and_gate(
        codex_home.join("auth.json"),
        auth_reader,
        registry,
        gate,
    );
    let bytes = loop {
        match read.receiver.borrow().clone() {
            Some(AuthReadOutcome::Bytes(bytes)) => break bytes,
            Some(AuthReadOutcome::Failed) => return None,
            None => {}
        }
        if read.receiver.changed().await.is_err() {
            return None;
        }
    };
    let auth: CodexAuthFile = serde_json::from_slice(bytes.as_slice()).ok()?;
    let tokens = auth.tokens?;
    let access_token = non_empty(tokens.access_token?)?;
    let account_id = tokens.account_id.and_then(non_empty);
    Some(CodexBackendAuth {
        access_token,
        account_id,
    })
}

#[cfg(test)]
fn shared_auth_read_with_registry(
    path: PathBuf,
    auth_reader: AuthReader,
    registry: Arc<AuthReadRegistry>,
) -> SharedAuthRead {
    shared_auth_read_with_registry_and_gate(
        path,
        auth_reader,
        registry,
        current_codex_access_gate(),
    )
}

fn shared_auth_read_with_registry_and_gate(
    path: PathBuf,
    auth_reader: AuthReader,
    registry: Arc<AuthReadRegistry>,
    gate: Option<CodexAccessGate>,
) -> SharedAuthRead {
    let mut reads = registry
        .reads
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(existing) = reads.get_mut(&path) {
        let waiter_id = existing.next_waiter_id;
        existing.next_waiter_id = existing.next_waiter_id.saturating_add(1);
        existing.waiters.push((waiter_id, gate));
        return SharedAuthRead {
            id: existing.id,
            waiter_id,
            path,
            registry: Arc::clone(&registry),
            receiver: existing.sender.subscribe(),
        };
    }

    let id = registry.next_id.fetch_add(1, Ordering::Relaxed);
    let waiter_id = 1;
    let (sender, receiver) = tokio::sync::watch::channel(None);
    reads.insert(
        path.clone(),
        ActiveAuthRead {
            id,
            sender: sender.clone(),
            waiters: vec![(waiter_id, gate)],
            next_waiter_id: waiter_id + 1,
            started: false,
        },
    );
    drop(reads);

    let owner = AuthReadOwner {
        registry: Arc::clone(&registry),
        path: path.clone(),
        id,
        sender: Some(sender),
    };
    let permit = AuthReadPermit {
        registry: Arc::clone(&registry),
        path: path.clone(),
        id,
    };
    let shared = SharedAuthRead {
        id,
        waiter_id,
        path: path.clone(),
        registry,
        receiver,
    };

    tokio::spawn(async move {
        if !owner.claim_start() {
            return;
        }
        let outcome = match auth_reader(path, permit).await {
            Ok(bytes) => AuthReadOutcome::Bytes(Arc::new(bytes)),
            Err(()) => AuthReadOutcome::Failed,
        };
        owner.publish(outcome);
    });

    shared
}

fn non_empty(value: String) -> Option<String> {
    let value = value.trim();
    (!value.is_empty()).then(|| value.to_owned())
}

fn authenticated_get(
    client: &Client,
    url: &str,
    auth: &CodexBackendAuth,
) -> reqwest::RequestBuilder {
    authenticated_request(client.get(url), auth)
}

fn authenticated_post(
    client: &Client,
    url: &str,
    auth: &CodexBackendAuth,
) -> reqwest::RequestBuilder {
    authenticated_request(client.post(url), auth)
}

fn authenticated_request(
    request: reqwest::RequestBuilder,
    auth: &CodexBackendAuth,
) -> reqwest::RequestBuilder {
    let request = request
        .bearer_auth(&auth.access_token)
        .header(reqwest::header::USER_AGENT, "codex-cli")
        .header("OpenAI-Beta", "codex-1")
        .header("originator", "Codex Desktop");
    match &auth.account_id {
        Some(account_id) => request.header("ChatGPT-Account-Id", account_id),
        None => request,
    }
}

fn map_window(
    raw: Option<&BackendRateLimitWindow>,
    fallback_window_minutes: u32,
) -> Option<ProviderUsageWindow> {
    let raw = raw?;
    let used_percent = raw.used_percent.filter(|value| value.is_finite())?;
    let window_minutes = raw
        .limit_window_seconds
        .filter(|seconds| seconds.is_finite() && *seconds > 0.0)
        .map(|seconds| (seconds / 60.0).ceil().clamp(1.0, f64::from(u32::MAX)) as u32)
        .unwrap_or(fallback_window_minutes);
    Some(ProviderUsageWindow {
        used_percent: used_percent.clamp(0.0, 100.0).round() as u32,
        window_minutes,
        resets_at: raw.reset_at.as_ref().and_then(parse_reset),
        reset_description: None,
    })
}

fn map_reset_credits(raw: &BackendRateLimitResetCredits) -> Option<RateLimitResetCredits> {
    let available_from_aggregate = raw.available_count.as_ref().and_then(map_count);
    let available_from_entries = raw.credits.as_ref().map(|credits| {
        credits
            .iter()
            .filter(|credit| is_available(credit.status.as_deref()))
            .count()
            .min(u32::MAX as usize) as u32
    });
    let available_count = available_from_aggregate.or(available_from_entries)?;
    let next_expires_at = raw
        .credits
        .iter()
        .flatten()
        .filter(|credit| is_available(credit.status.as_deref()))
        .filter_map(|credit| credit.expires_at.as_ref().and_then(parse_reset))
        .min();
    Some(RateLimitResetCredits {
        available_count,
        total_earned_count: raw.total_earned_count.as_ref().and_then(map_count),
        next_expires_at,
    })
}

fn map_count(value: &Value) -> Option<u32> {
    let value = value.as_f64().filter(|value| value.is_finite())?;
    Some(value.floor().clamp(0.0, f64::from(u32::MAX)) as u32)
}

fn is_available(status: Option<&str>) -> bool {
    status.is_some_and(|status| status.trim().eq_ignore_ascii_case("available"))
}

async fn fetch_reset_credits(
    client: &Client,
    endpoints: &CodexBackendEndpoints,
    auth: &CodexBackendAuth,
) -> Option<RateLimitResetCredits> {
    let response = authenticated_get(client, &endpoints.reset_credits, auth)
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let payload = response.json::<BackendRateLimitResetCredits>().await.ok()?;
    map_reset_credits(&payload)
}

fn merge_reset_credits(
    primary: Option<RateLimitResetCredits>,
    supplemental: RateLimitResetCredits,
) -> RateLimitResetCredits {
    match primary {
        Some(primary) => RateLimitResetCredits {
            available_count: primary.available_count,
            total_earned_count: primary
                .total_earned_count
                .or(supplemental.total_earned_count),
            next_expires_at: primary.next_expires_at.or(supplemental.next_expires_at),
        },
        None => supplemental,
    }
}

#[cfg(test)]
mod tests {
    #[cfg(feature = "hermetic-test-guard")]
    #[tokio::test]
    async fn hermetic_guard_refuses_outside_codex_auth_before_reading() {
        use crate::test_support::TestSandbox;
        const CASE: &str = "guard-codex-auth";
        const TEST: &str = "provider_usage::codex_backend::tests::hermetic_guard_refuses_outside_codex_auth_before_reading";
        let sandbox = TestSandbox::new("guard-codex-auth");
        let raw = r#"{"tokens":{"access_token":"fixture-token","account_id":"fixture-account"}}"#;
        if TestSandbox::is_isolated_case(CASE, TEST) {
            let outside = PathBuf::from(std::env::var_os("BIBCODE_GUARD_CREDENTIAL_HOME").unwrap());
            assert!(read_auth(&outside).await.is_none());
            std::fs::write(sandbox.path("auth.json"), raw).unwrap();
            assert_eq!(
                read_auth(sandbox.root()).await.unwrap().access_token,
                "fixture-token"
            );
            return;
        }
        let allowed_root = sandbox.path("allowed");
        std::fs::create_dir(&allowed_root).unwrap();
        std::fs::write(sandbox.path("auth.json"), raw).unwrap();
        let output = sandbox.run_isolated_case(
            CASE,
            TEST,
            &[
                ("TMPDIR", allowed_root.as_os_str()),
                ("TMP", allowed_root.as_os_str()),
                ("TEMP", allowed_root.as_os_str()),
                ("BIBCODE_GUARD_CREDENTIAL_HOME", sandbox.root().as_os_str()),
                ("BIBCODE_HERMETIC_GUARD", std::ffi::OsStr::new("report")),
            ],
        );
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(
            String::from_utf8_lossy(&output.stderr)
                .contains("hermetic-test-guard: refused codex auth.json")
        );
    }

    use std::{
        sync::{
            Arc, Mutex,
            atomic::{AtomicUsize, Ordering},
        },
        time::Duration,
    };

    use axum::{
        Router,
        body::Bytes,
        http::{HeaderMap, StatusCode},
        response::{IntoResponse, Json},
        routing::{get, post},
    };
    use serde_json::json;

    use super::*;

    async fn spawn_server(app: Router) -> (String, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback server");
        let address = listener.local_addr().expect("loopback address");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve loopback");
        });
        (format!("http://{address}/backend-api/wham"), server)
    }

    fn write_auth(directory: &std::path::Path, account_id: Option<&str>) {
        std::fs::write(
            directory.join("auth.json"),
            json!({
                "tokens": {
                    "access_token": "private-access-token",
                    "account_id": account_id
                }
            })
            .to_string(),
        )
        .expect("write auth fixture");
    }

    #[tokio::test]
    async fn consume_codex_rate_limit_reset_posts_exact_json_and_maps_reset() {
        let observed_body = Arc::new(Mutex::new(None::<Bytes>));
        let app = Router::new().route(
            "/backend-api/wham/rate-limit-reset-credits/consume",
            post({
                let observed_body = observed_body.clone();
                move |body: Bytes| {
                    let observed_body = observed_body.clone();
                    async move {
                        *observed_body.lock().expect("body lock") = Some(body);
                        Json(json!({"code": "reset"}))
                    }
                }
            }),
        );
        let (base, server) = spawn_server(app).await;
        let temporary = tempfile::tempdir().expect("temporary Codex home");
        write_auth(temporary.path(), Some("private-account-id"));

        let outcome = consume_codex_rate_limit_reset_credit(
            temporary.path(),
            &CodexBackendEndpoints::for_base(&base),
            Duration::from_secs(1),
            "request-123",
        )
        .await
        .expect("known reset outcome");
        server.abort();

        assert_eq!(outcome, CodexRateLimitResetOutcome::Reset);
        assert_eq!(
            observed_body.lock().expect("body lock").as_deref(),
            Some(br#"{"redeem_request_id":"request-123"}"#.as_slice())
        );
    }

    #[tokio::test]
    async fn consume_codex_rate_limit_reset_maps_every_known_outcome() {
        let cases = [
            (
                "nothing_to_reset",
                CodexRateLimitResetOutcome::NothingToReset,
            ),
            ("no_credit", CodexRateLimitResetOutcome::NoCredit),
            (
                "already_redeemed",
                CodexRateLimitResetOutcome::AlreadyRedeemed,
            ),
        ];

        for (code, expected) in cases {
            let app = Router::new().route(
                "/backend-api/wham/rate-limit-reset-credits/consume",
                post(move || async move { Json(json!({"code": code})) }),
            );
            let (base, server) = spawn_server(app).await;
            let temporary = tempfile::tempdir().expect("temporary Codex home");
            write_auth(temporary.path(), None);

            let outcome = consume_codex_rate_limit_reset_credit(
                temporary.path(),
                &CodexBackendEndpoints::for_base(&base),
                Duration::from_secs(1),
                "request-123",
            )
            .await
            .expect("known reset outcome");
            server.abort();

            assert_eq!(outcome, expected, "{code}");
        }
    }

    #[tokio::test]
    async fn consume_codex_rate_limit_reset_rejects_unknown_and_http_failures_safely() {
        let cases = [
            (StatusCode::OK, r#"{"code":"future_outcome"}"#),
            (StatusCode::SERVICE_UNAVAILABLE, "private-upstream-detail"),
        ];

        for (status, body) in cases {
            let app = Router::new().route(
                "/backend-api/wham/rate-limit-reset-credits/consume",
                post(move || async move { (status, body).into_response() }),
            );
            let (base, server) = spawn_server(app).await;
            let temporary = tempfile::tempdir().expect("temporary Codex home");
            write_auth(temporary.path(), Some("private-account-id"));

            let error = consume_codex_rate_limit_reset_credit(
                temporary.path(),
                &CodexBackendEndpoints::for_base(&base),
                Duration::from_secs(1),
                "request-123",
            )
            .await
            .expect_err("unknown or unsuccessful response");
            server.abort();

            let formatted = format!("{error:?}");
            assert!(!formatted.contains("private-access-token"));
            assert!(!formatted.contains("private-account-id"));
            assert!(!formatted.contains("private-upstream-detail"));
        }
    }

    #[tokio::test]
    async fn authenticated_usage_maps_windows_plan_and_inline_credits() {
        let observed_headers = Arc::new(Mutex::new(None::<HeaderMap>));
        let headers = observed_headers.clone();
        let app = Router::new().route(
            "/backend-api/wham/usage",
            get(move |request_headers: HeaderMap| {
                let headers = headers.clone();
                async move {
                    *headers.lock().expect("headers lock") = Some(request_headers);
                    Json(json!({
                        "plan_type": "  Plus  ",
                        "rate_limit": {
                            "primary_window": {
                                "used_percent": 12.4,
                                "limit_window_seconds": 3_600,
                                "reset_at": 1_800_000_000
                            },
                            "secondary_window": {
                                "used_percent": 34.6,
                                "limit_window_seconds": 604_800,
                                "reset_at": 1_800_100_000
                            }
                        },
                        "rate_limit_reset_credits": {
                            "available_count": 2,
                            "total_earned_count": 5,
                            "credits": [{
                                "status": "available",
                                "expires_at": "2027-01-15T12:00:00Z"
                            }]
                        }
                    }))
                }
            }),
        );
        let (base, server) = spawn_server(app).await;
        let temporary = tempfile::tempdir().expect("temporary Codex home");
        write_auth(temporary.path(), Some("private-account-id"));

        let result = fetch_codex_backend_usage(
            temporary.path(),
            &CodexBackendEndpoints::for_base(&base),
            Duration::from_secs(1),
        )
        .await;
        server.abort();

        let usage = match result {
            CodexBackendFetch::Success(usage) => usage,
            CodexBackendFetch::Fallback(reason) => panic!("unexpected fallback: {reason}"),
        };
        assert_eq!(usage.plan_type, "Plus");
        let session = usage.session.expect("primary window");
        assert_eq!(session.used_percent, 12);
        assert_eq!(session.window_minutes, 60);
        assert_eq!(
            session.resets_at.expect("primary reset").unix_timestamp(),
            1_800_000_000
        );
        let weekly = usage.weekly.expect("secondary window");
        assert_eq!(weekly.used_percent, 35);
        assert_eq!(weekly.window_minutes, 10_080);
        assert_eq!(
            weekly.resets_at.expect("secondary reset").unix_timestamp(),
            1_800_100_000
        );
        let credits = usage.rate_limit_reset_credits.expect("reset credits");
        assert_eq!(credits.available_count, 2);
        assert_eq!(credits.total_earned_count, Some(5));
        assert_eq!(
            credits
                .next_expires_at
                .expect("available credit expiry")
                .unix_timestamp(),
            1_800_014_400
        );

        let headers = observed_headers
            .lock()
            .expect("headers lock")
            .take()
            .expect("observed headers");
        assert_eq!(
            headers
                .get("authorization")
                .and_then(|value| value.to_str().ok()),
            Some("Bearer private-access-token")
        );
        assert_eq!(
            headers
                .get("chatgpt-account-id")
                .and_then(|value| value.to_str().ok()),
            Some("private-account-id")
        );
        assert_eq!(
            headers
                .get("user-agent")
                .and_then(|value| value.to_str().ok()),
            Some("codex-cli")
        );
        assert_eq!(
            headers
                .get("openai-beta")
                .and_then(|value| value.to_str().ok()),
            Some("codex-1")
        );
        assert_eq!(
            headers
                .get("originator")
                .and_then(|value| value.to_str().ok()),
            Some("Codex Desktop")
        );
    }

    #[tokio::test]
    async fn usage_without_credit_fields_succeeds_when_supplemental_endpoint_is_missing() {
        let app = Router::new().route(
            "/backend-api/wham/usage",
            get(|| async {
                Json(json!({
                    "plan_type": "Plus",
                    "rate_limit": {
                        "primary_window": {
                            "used_percent": 22,
                            "limit_window_seconds": 18_000,
                            "reset_at": 1_800_000_000
                        }
                    }
                }))
            }),
        );
        let (base, server) = spawn_server(app).await;
        let temporary = tempfile::tempdir().expect("temporary Codex home");
        write_auth(temporary.path(), None);

        let result = fetch_codex_backend_usage(
            temporary.path(),
            &CodexBackendEndpoints::for_base(&base),
            Duration::from_secs(1),
        )
        .await;
        server.abort();

        let usage = match result {
            CodexBackendFetch::Success(usage) => usage,
            CodexBackendFetch::Fallback(reason) => panic!("unexpected fallback: {reason}"),
        };
        assert_eq!(usage.plan_type, "Plus");
        assert_eq!(usage.session.expect("primary window").used_percent, 22);
        assert!(usage.weekly.is_none());
        assert!(usage.rate_limit_reset_credits.is_none());
    }

    #[tokio::test]
    async fn missing_account_header_and_expiry_trigger_supplemental_credit_merge() {
        let usage_headers = Arc::new(Mutex::new(None::<HeaderMap>));
        let credit_headers = Arc::new(Mutex::new(None::<HeaderMap>));
        let app = Router::new()
            .route(
                "/backend-api/wham/usage",
                get({
                    let usage_headers = usage_headers.clone();
                    move |headers: HeaderMap| {
                        let usage_headers = usage_headers.clone();
                        async move {
                            *usage_headers.lock().expect("headers lock") = Some(headers);
                            Json(json!({
                                "plan_type": "pro",
                                "rate_limit": {
                                    "primary_window": {"used_percent": 7}
                                },
                                "rate_limit_reset_credits": {
                                    "available_count": 3,
                                    "total_earned_count": 9
                                }
                            }))
                        }
                    }
                }),
            )
            .route(
                "/backend-api/wham/rate-limit-reset-credits",
                get({
                    let credit_headers = credit_headers.clone();
                    move |headers: HeaderMap| {
                        let credit_headers = credit_headers.clone();
                        async move {
                            *credit_headers.lock().expect("headers lock") = Some(headers);
                            Json(json!({
                                "available_count": 4,
                                "total_earned_count": 10,
                                "credits": [{
                                    "status": "AVAILABLE",
                                    "expires_at": "2027-02-01T00:00:00Z"
                                }]
                            }))
                        }
                    }
                }),
            );
        let (base, server) = spawn_server(app).await;
        let temporary = tempfile::tempdir().expect("temporary Codex home");
        write_auth(temporary.path(), None);

        let result = fetch_codex_backend_usage(
            temporary.path(),
            &CodexBackendEndpoints::for_base(&base),
            Duration::from_secs(1),
        )
        .await;
        server.abort();

        let usage = match result {
            CodexBackendFetch::Success(usage) => usage,
            CodexBackendFetch::Fallback(reason) => panic!("unexpected fallback: {reason}"),
        };
        let credits = usage.rate_limit_reset_credits.expect("merged credits");
        assert_eq!(credits.available_count, 3);
        assert_eq!(credits.total_earned_count, Some(9));
        assert_eq!(
            credits
                .next_expires_at
                .expect("supplemental expiry")
                .unix_timestamp(),
            1_801_440_000
        );
        for headers in [&usage_headers, &credit_headers] {
            let headers = headers.lock().expect("headers lock");
            let headers = headers.as_ref().expect("observed request");
            assert!(headers.get("chatgpt-account-id").is_none());
            assert_eq!(
                headers
                    .get("authorization")
                    .and_then(|value| value.to_str().ok()),
                Some("Bearer private-access-token")
            );
        }
    }

    #[tokio::test]
    async fn supplemental_credits_fill_missing_total_without_replacing_inline_values() {
        let supplemental_headers = Arc::new(Mutex::new(None::<HeaderMap>));
        let app = Router::new()
            .route(
                "/backend-api/wham/usage",
                get(|| async {
                    Json(json!({
                        "plan_type": "plus",
                        "rate_limit": {
                            "primary_window": {"used_percent": 8}
                        },
                        "rate_limit_reset_credits": {
                            "available_count": 3,
                            "credits": [{
                                "status": "available",
                                "expires_at": "2027-01-15T12:00:00Z"
                            }]
                        }
                    }))
                }),
            )
            .route(
                "/backend-api/wham/rate-limit-reset-credits",
                get({
                    let supplemental_headers = supplemental_headers.clone();
                    move |headers: HeaderMap| {
                        let supplemental_headers = supplemental_headers.clone();
                        async move {
                            *supplemental_headers.lock().expect("headers lock") = Some(headers);
                            Json(json!({
                                "available_count": 4,
                                "total_earned_count": 10,
                                "credits": [{
                                    "status": "available",
                                    "expires_at": "2027-02-01T00:00:00Z"
                                }]
                            }))
                        }
                    }
                }),
            );
        let (base, server) = spawn_server(app).await;
        let temporary = tempfile::tempdir().expect("temporary Codex home");
        write_auth(temporary.path(), Some("private-account-id"));

        let result = fetch_codex_backend_usage(
            temporary.path(),
            &CodexBackendEndpoints::for_base(&base),
            Duration::from_secs(1),
        )
        .await;
        server.abort();

        let usage = match result {
            CodexBackendFetch::Success(usage) => usage,
            CodexBackendFetch::Fallback(reason) => panic!("unexpected fallback: {reason}"),
        };
        let credits = usage.rate_limit_reset_credits.expect("merged credits");
        assert_eq!(credits.available_count, 3);
        assert_eq!(credits.total_earned_count, Some(10));
        assert_eq!(
            credits
                .next_expires_at
                .expect("preserved inline expiry")
                .unix_timestamp(),
            1_800_014_400
        );
        assert!(
            supplemental_headers.lock().expect("headers lock").is_some(),
            "supplemental credits endpoint was not called"
        );
    }

    async fn fallback_for_response(status: StatusCode, body: &'static str) -> CodexBackendFallback {
        let app = Router::new().route(
            "/backend-api/wham/usage",
            get(move || async move { (status, body).into_response() }),
        );
        let (base, server) = spawn_server(app).await;
        let temporary = tempfile::tempdir().expect("temporary Codex home");
        write_auth(temporary.path(), Some("private-account-id"));
        let result = fetch_codex_backend_usage(
            temporary.path(),
            &CodexBackendEndpoints::for_base(&base),
            Duration::from_secs(1),
        )
        .await;
        server.abort();
        match result {
            CodexBackendFetch::Success(_) => panic!("expected backend fallback"),
            CodexBackendFetch::Fallback(reason) => reason,
        }
    }

    #[tokio::test]
    async fn authorization_malformed_json_and_missing_plan_are_safe_fallbacks() {
        let cases = [
            (
                StatusCode::UNAUTHORIZED,
                "{}",
                CodexBackendFallbackKind::Authorization,
            ),
            (
                StatusCode::OK,
                "{malformed",
                CodexBackendFallbackKind::Incompatible,
            ),
            (
                StatusCode::OK,
                r#"{"rate_limit":{"primary_window":{"used_percent":1}}}"#,
                CodexBackendFallbackKind::Incompatible,
            ),
        ];

        for (status, body, expected_kind) in cases {
            let fallback = fallback_for_response(status, body).await;
            assert_eq!(fallback.kind, expected_kind);
            for formatted in [fallback.to_string(), format!("{fallback:?}")] {
                assert!(!formatted.contains("private-access-token"));
                assert!(!formatted.contains("private-account-id"));
            }
        }
    }

    #[tokio::test]
    async fn stalled_usage_request_is_bounded_and_falls_back() {
        let app = Router::new().route(
            "/backend-api/wham/usage",
            get(|| async {
                std::future::pending::<()>().await;
                Json(json!({}))
            }),
        );
        let (base, server) = spawn_server(app).await;
        let temporary = tempfile::tempdir().expect("temporary Codex home");
        write_auth(temporary.path(), None);

        let result = tokio::time::timeout(
            Duration::from_secs(1),
            fetch_codex_backend_usage(
                temporary.path(),
                &CodexBackendEndpoints::for_base(&base),
                Duration::from_millis(20),
            ),
        )
        .await
        .expect("adapter timeout bound");
        server.abort();

        let fallback = match result {
            CodexBackendFetch::Success(_) => panic!("expected timeout fallback"),
            CodexBackendFetch::Fallback(reason) => reason,
        };
        assert_eq!(fallback.kind, CodexBackendFallbackKind::Unavailable);
    }

    #[tokio::test]
    async fn stalled_credential_reads_share_one_operation_inside_the_backend_deadline() {
        let temporary = tempfile::tempdir().expect("temporary Codex home");
        let calls = Arc::new(AtomicUsize::new(0));
        let release = Arc::new(tokio::sync::Notify::new());
        let (started_tx, mut started_rx) = tokio::sync::mpsc::unbounded_channel();
        let reader: AuthReader = Arc::new({
            let calls = calls.clone();
            let release = release.clone();
            move |_, _| {
                calls.fetch_add(1, Ordering::SeqCst);
                started_tx.send(()).expect("signal credential read");
                let release = release.clone();
                Box::pin(async move {
                    release.notified().await;
                    Ok(Vec::new())
                })
            }
        });
        let endpoints = CodexBackendEndpoints::for_base("http://127.0.0.1:9");
        let timeout = Duration::from_millis(20);

        let mut first = tokio::spawn({
            let home = temporary.path().to_owned();
            let endpoints = endpoints.clone();
            let reader = reader.clone();
            async move {
                fetch_codex_backend_usage_with_auth_reader(&home, &endpoints, timeout, reader).await
            }
        });
        started_rx
            .recv()
            .await
            .expect("first credential read started");
        let mut second = tokio::spawn({
            let home = temporary.path().to_owned();
            let endpoints = endpoints.clone();
            async move {
                fetch_codex_backend_usage_with_auth_reader(&home, &endpoints, timeout, reader).await
            }
        });

        let (first_result, second_result) = tokio::join!(
            tokio::time::timeout(Duration::from_millis(250), &mut first),
            tokio::time::timeout(Duration::from_millis(250), &mut second),
        );
        release.notify_waiters();
        if first_result.is_err() {
            first.abort();
        }
        if second_result.is_err() {
            second.abort();
        }

        assert_eq!(calls.load(Ordering::SeqCst), 1);
        for result in [first_result, second_result] {
            let result = result.expect("backend deadline").expect("fetch task");
            let fallback = match result {
                CodexBackendFetch::Success(_) => panic!("expected credential timeout fallback"),
                CodexBackendFetch::Fallback(fallback) => fallback,
            };
            assert_eq!(fallback.kind, CodexBackendFallbackKind::Unavailable);
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn auth_read_generation_slot_is_reusable_after_owner_abort() {
        let temporary = tempfile::tempdir().expect("temporary Codex home");
        let auth_path = temporary.path().join("auth.json");
        let registry = Arc::new(AuthReadRegistry::default());
        let started = Arc::new(tokio::sync::Semaphore::new(0));
        let stalled_reader: AuthReader = Arc::new({
            let started = started.clone();
            move |_, _| {
                let started = started.clone();
                Box::pin(async move {
                    started.add_permits(1);
                    std::future::pending::<Result<Vec<u8>, ()>>().await
                })
            }
        });
        let (drop_runtime, drop_runtime_receiver) = tokio::sync::oneshot::channel();
        let owner = std::thread::spawn({
            let auth_path = auth_path.clone();
            let registry = registry.clone();
            move || {
                let runtime = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .expect("auth-read owner runtime");
                runtime.block_on(async move {
                    let _read = shared_auth_read_with_registry(auth_path, stalled_reader, registry);
                    drop_runtime_receiver
                        .await
                        .expect("runtime drop release event");
                });
            }
        });
        started
            .acquire()
            .await
            .expect("auth read start event")
            .forget();

        drop_runtime.send(()).expect("drop auth-read owner runtime");
        owner.join().expect("auth-read owner thread");

        let replacement_calls = Arc::new(AtomicUsize::new(0));
        let replacement_reader: AuthReader = Arc::new({
            let replacement_calls = replacement_calls.clone();
            move |_, _| {
                replacement_calls.fetch_add(1, Ordering::SeqCst);
                Box::pin(async {
                    Ok(br#"{"tokens":{"access_token":"replacement-token"}}"#.to_vec())
                })
            }
        });
        let replacement =
            read_auth_with_reader_in_registry(temporary.path(), replacement_reader, registry)
                .await
                .expect("replacement auth read");

        assert_eq!(replacement.access_token, "replacement-token");
        assert_eq!(replacement_calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn auth_read_generation_slot_is_reusable_after_reader_panic() {
        let temporary = tempfile::tempdir().expect("temporary Codex home");
        let registry = Arc::new(AuthReadRegistry::default());
        let panicked_reader: AuthReader = Arc::new(|_, _| {
            Box::pin(async {
                panic!("injected Codex auth reader panic");
            })
        });
        assert!(
            read_auth_with_reader_in_registry(temporary.path(), panicked_reader, registry.clone(),)
                .await
                .is_none()
        );

        let replacement_calls = Arc::new(AtomicUsize::new(0));
        let replacement_reader: AuthReader = Arc::new({
            let replacement_calls = replacement_calls.clone();
            move |_, _| {
                replacement_calls.fetch_add(1, Ordering::SeqCst);
                Box::pin(async {
                    Ok(br#"{"tokens":{"access_token":"replacement-token"}}"#.to_vec())
                })
            }
        });
        let replacement =
            read_auth_with_reader_in_registry(temporary.path(), replacement_reader, registry)
                .await
                .expect("replacement auth read after panic");

        assert_eq!(replacement.access_token, "replacement-token");
        assert_eq!(replacement_calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn reset_redemption_deadline_includes_a_shared_stalled_credential_read() {
        let temporary = tempfile::tempdir().expect("temporary Codex home");
        let calls = Arc::new(AtomicUsize::new(0));
        let release = Arc::new(tokio::sync::Notify::new());
        let reader: AuthReader = Arc::new({
            let calls = calls.clone();
            let release = release.clone();
            move |_, _| {
                calls.fetch_add(1, Ordering::SeqCst);
                let release = release.clone();
                Box::pin(async move {
                    release.notified().await;
                    Ok(Vec::new())
                })
            }
        });
        let endpoints = CodexBackendEndpoints::for_base("http://127.0.0.1:9");
        let timeout = Duration::from_millis(20);

        let usage = fetch_codex_backend_usage_with_auth_reader(
            temporary.path(),
            &endpoints,
            timeout,
            reader,
        )
        .await;
        assert!(matches!(usage, CodexBackendFetch::Fallback(_)));
        let reset = tokio::time::timeout(
            Duration::from_millis(250),
            consume_codex_rate_limit_reset_credit(
                temporary.path(),
                &endpoints,
                timeout,
                "request-123",
            ),
        )
        .await;
        release.notify_waiters();

        let error = reset
            .expect("reset adapter deadline")
            .expect_err("stalled credential reset");
        assert_eq!(error.message, "Codex reset request timed out.");
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn reset_consent_gate_prevents_reading_codex_auth_json_when_ask_or_deny() {
        let temporary = tempfile::tempdir().expect("temporary Codex home");
        std::fs::write(
            temporary.path().join("auth.json"),
            br#"{"tokens":{"access_token":"secret-token"}}"#,
        )
        .expect("write auth.json");
        let auth_calls = Arc::new(AtomicUsize::new(0));
        let auth_reader: AuthReader = Arc::new({
            let auth_calls = auth_calls.clone();
            move |_, _| {
                auth_calls.fetch_add(1, Ordering::SeqCst);
                Box::pin(async { Ok(br#"{"tokens":{"access_token":"secret-token"}}"#.to_vec()) })
            }
        });
        let endpoints = CodexBackendEndpoints::for_base("http://127.0.0.1:9");

        for consent in [
            crate::server_settings::ProviderUsageAccess::Ask,
            crate::server_settings::ProviderUsageAccess::Deny,
        ] {
            let service = crate::provider_usage::ProviderUsageService::with_usage_access_consent(
                Vec::new(),
                Arc::new(time::OffsetDateTime::now_utc),
                crate::server_settings::UsageAccessSettings {
                    claude: crate::server_settings::ProviderUsageAccess::Ask,
                    codex: consent,
                    antigravity: crate::server_settings::ProviderUsageAccess::Ask,
                },
            )
            .with_codex_rate_limit_reset_consumer({
                let codex_home = temporary.path().to_path_buf();
                let endpoints = endpoints.clone();
                let auth_reader = auth_reader.clone();
                move |request_id| {
                    let codex_home = codex_home.clone();
                    let endpoints = endpoints.clone();
                    let auth_reader = auth_reader.clone();
                    async move {
                        consume_codex_rate_limit_reset_credit_with_auth_reader(
                            &codex_home,
                            &endpoints,
                            Duration::from_millis(50),
                            &request_id,
                            auth_reader,
                        )
                        .await
                    }
                }
            });

            let err = service
                .consume_codex_rate_limit_reset("req-unconsented")
                .await
                .expect_err("unconsented reset must be rejected");
            assert_eq!(
                err.code,
                Some(crate::provider_usage::ProviderUsageResetErrorCode::UsageAccessDenied)
            );
            assert_eq!(auth_calls.load(Ordering::SeqCst), 0);
        }
    }

    struct ActiveAuthReadGuard(Arc<AtomicUsize>);

    impl ActiveAuthReadGuard {
        fn enter(active: Arc<AtomicUsize>) -> Self {
            active.fetch_add(1, Ordering::SeqCst);
            Self(active)
        }
    }

    impl Drop for ActiveAuthReadGuard {
        fn drop(&mut self) {
            self.0.fetch_sub(1, Ordering::SeqCst);
        }
    }

    #[tokio::test]
    async fn dropping_queued_shared_auth_read_prevents_invoking_auth_reader() {
        let temporary = tempfile::tempdir().expect("temporary Codex home");
        let auth_path = temporary.path().join("auth.json");
        let registry = Arc::new(AuthReadRegistry::default());
        let calls = Arc::new(AtomicUsize::new(0));
        let auth_reader: AuthReader = Arc::new({
            let calls = calls.clone();
            move |_, _| {
                calls.fetch_add(1, Ordering::SeqCst);
                Box::pin(async { Ok(br#"{"tokens":{"access_token":"secret"}}"#.to_vec()) })
            }
        });

        let read = shared_auth_read_with_registry(auth_path, auth_reader, registry.clone());
        drop(read);
        tokio::task::yield_now().await;
        tokio::time::sleep(Duration::from_millis(20)).await;

        assert_eq!(
            calls.load(Ordering::SeqCst),
            0,
            "queued shared auth read must not invoke auth_reader after waiters drop"
        );

        let replacement_calls = Arc::new(AtomicUsize::new(0));
        let replacement_reader: AuthReader = Arc::new({
            let replacement_calls = replacement_calls.clone();
            move |_, _| {
                replacement_calls.fetch_add(1, Ordering::SeqCst);
                Box::pin(async { Ok(br#"{"tokens":{"access_token":"allowed-token"}}"#.to_vec()) })
            }
        });
        let replacement =
            read_auth_with_reader_in_registry(temporary.path(), replacement_reader, registry)
                .await
                .expect("later allowed auth read succeeds");
        assert_eq!(replacement.access_token, "allowed-token");
        assert_eq!(replacement_calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn stalled_shared_auth_read_keeps_registry_slot_until_reader_completes_then_frees_slot() {
        let temporary = tempfile::tempdir().expect("temporary Codex home");
        let registry = Arc::new(AuthReadRegistry::default());
        let active = Arc::new(AtomicUsize::new(0));
        let calls = Arc::new(AtomicUsize::new(0));
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let entered_tx = Arc::new(Mutex::new(Some(entered_tx)));
        let release = Arc::new(tokio::sync::Notify::new());
        let auth_reader: AuthReader = Arc::new({
            let active = active.clone();
            let calls = calls.clone();
            let entered_tx = entered_tx.clone();
            let release = release.clone();
            move |_, _| {
                calls.fetch_add(1, Ordering::SeqCst);
                let active = active.clone();
                let entered_tx = entered_tx.clone();
                let release = release.clone();
                Box::pin(async move {
                    let _guard = ActiveAuthReadGuard::enter(active);
                    if let Some(tx) = entered_tx.lock().expect("entered tx").take() {
                        let _ = tx.send(());
                    }
                    release.notified().await;
                    Ok(br#"{"tokens":{"access_token":"shared-stalled-token"}}"#.to_vec())
                })
            }
        });

        let task = tokio::spawn({
            let home = temporary.path().to_path_buf();
            let registry = registry.clone();
            async move { read_auth_with_reader_in_registry(&home, auth_reader, registry).await }
        });
        entered_rx.await.expect("auth reader entered");
        assert_eq!(active.load(Ordering::SeqCst), 1);

        task.abort();
        let _ = task.await;

        let replacement_calls = Arc::new(AtomicUsize::new(0));
        let replacement_reader: AuthReader = Arc::new({
            let replacement_calls = replacement_calls.clone();
            move |_, _| {
                replacement_calls.fetch_add(1, Ordering::SeqCst);
                Box::pin(async {
                    Ok(br#"{"tokens":{"access_token":"allowed-after-completion"}}"#.to_vec())
                })
            }
        });
        let joined = tokio::spawn({
            let home = temporary.path().to_path_buf();
            let registry = registry.clone();
            let replacement_reader = replacement_reader.clone();
            async move { read_auth_with_reader_in_registry(&home, replacement_reader, registry).await }
        });
        tokio::task::yield_now().await;
        assert_eq!(
            replacement_calls.load(Ordering::SeqCst),
            0,
            "sequential waiter while stalled read is in-flight must share existing slot"
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        release.notify_waiters();
        let joined_auth = joined
            .await
            .expect("joined waiter completes")
            .expect("joined waiter receives shared stalled auth");
        assert_eq!(joined_auth.access_token, "shared-stalled-token");

        let replacement =
            read_auth_with_reader_in_registry(temporary.path(), replacement_reader, registry)
                .await
                .expect("subsequent auth read after stalled read finishes succeeds");
        assert_eq!(replacement.access_token, "allowed-after-completion");
        assert_eq!(replacement_calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn revoking_codex_while_reset_awaits_auth_reader_cancels_read_and_never_posts() {
        let post_calls = Arc::new(AtomicUsize::new(0));
        let app = Router::new().route(
            "/backend-api/wham/rate-limit-reset-credits/consume",
            post({
                let post_calls = post_calls.clone();
                move || {
                    post_calls.fetch_add(1, Ordering::SeqCst);
                    async { Json(json!({"code": "reset"})) }
                }
            }),
        );
        let (base, server) = spawn_server(app).await;
        let temporary = tempfile::tempdir().expect("temporary Codex home");
        let active_reads = Arc::new(AtomicUsize::new(0));
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let entered_tx = Arc::new(Mutex::new(Some(entered_tx)));
        let release = Arc::new(tokio::sync::Notify::new());
        let auth_reader: AuthReader = Arc::new({
            let active_reads = active_reads.clone();
            let entered_tx = entered_tx.clone();
            let release = release.clone();
            move |_, _| {
                let active_reads = active_reads.clone();
                let entered_tx = entered_tx.clone();
                let release = release.clone();
                Box::pin(async move {
                    let _guard = ActiveAuthReadGuard::enter(active_reads);
                    if let Some(tx) = entered_tx.lock().expect("entered tx").take() {
                        let _ = tx.send(());
                    }
                    release.notified().await;
                    Ok(br#"{"tokens":{"access_token":"secret-token"}}"#.to_vec())
                })
            }
        });
        let endpoints = CodexBackendEndpoints::for_base(&base);
        let service = crate::provider_usage::ProviderUsageService::with_usage_access_consent(
            Vec::new(),
            Arc::new(time::OffsetDateTime::now_utc),
            crate::server_settings::UsageAccessSettings::all_allowed(),
        )
        .with_codex_rate_limit_reset_consumer({
            let codex_home = temporary.path().to_path_buf();
            let endpoints = endpoints.clone();
            move |request_id| {
                let codex_home = codex_home.clone();
                let endpoints = endpoints.clone();
                let auth_reader = auth_reader.clone();
                async move {
                    consume_codex_rate_limit_reset_credit_with_auth_reader(
                        &codex_home,
                        &endpoints,
                        Duration::from_secs(5),
                        &request_id,
                        auth_reader,
                    )
                    .await
                }
            }
        });

        let reset = tokio::spawn({
            let service = service.clone();
            async move { service.consume_codex_rate_limit_reset("req-abort").await }
        });
        entered_rx.await.expect("reset auth reader entered");
        assert_eq!(active_reads.load(Ordering::SeqCst), 1);

        service
            .on_usage_access_changed(crate::server_settings::UsageAccessSettings {
                claude: crate::server_settings::ProviderUsageAccess::Allow,
                codex: crate::server_settings::ProviderUsageAccess::Deny,
                antigravity: crate::server_settings::ProviderUsageAccess::Allow,
            })
            .await;

        let err = tokio::time::timeout(Duration::from_secs(1), reset)
            .await
            .expect("reset aborts immediately on Codex revocation")
            .expect("reset task must not panic")
            .expect_err("revoked reset must return error");
        assert_eq!(
            err.code,
            Some(crate::provider_usage::ProviderUsageResetErrorCode::UsageAccessDenied)
        );

        release.notify_waiters();
        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                if active_reads.load(Ordering::SeqCst) == 0 {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("in-flight stalled reader finishes after release");
        server.abort();
        assert_eq!(post_calls.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn revoking_codex_while_blocking_auth_read_is_queued_never_opens_auth_json() {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .max_blocking_threads(1)
            .enable_all()
            .build()
            .expect("single blocking thread runtime");

        runtime.block_on(async {
            let (pool_busy_tx, pool_busy_rx) = tokio::sync::oneshot::channel();
            let (pool_release_tx, pool_release_rx) = std::sync::mpsc::channel::<()>();
            let blocker = tokio::task::spawn_blocking(move || {
                let _ = pool_busy_tx.send(());
                let _ = pool_release_rx.recv();
            });
            pool_busy_rx.await.expect("blocking pool saturated");

            let post_calls = Arc::new(AtomicUsize::new(0));
            let app = Router::new().route(
                "/backend-api/wham/rate-limit-reset-credits/consume",
                post({
                    let post_calls = post_calls.clone();
                    move || {
                        post_calls.fetch_add(1, Ordering::SeqCst);
                        async { Json(json!({"code": "reset"})) }
                    }
                }),
            );
            let (base, server) = spawn_server(app).await;
            let temporary = tempfile::tempdir().expect("temporary Codex home");
            write_auth(temporary.path(), Some("private-account-id"));

            let open_calls = Arc::new(AtomicUsize::new(0));
            let (queued_tx, queued_rx) = tokio::sync::oneshot::channel();
            let queued_tx = Arc::new(Mutex::new(Some(queued_tx)));
            let (blocking_done_tx, blocking_done_rx) = tokio::sync::oneshot::channel();
            let blocking_done_tx = Arc::new(Mutex::new(Some(blocking_done_tx)));
            let inner_reader = blocking_auth_reader(Arc::new({
                let open_calls = open_calls.clone();
                move |path| {
                    open_calls.fetch_add(1, Ordering::SeqCst);
                    std::fs::read(path)
                }
            }));
            let auth_reader: AuthReader = Arc::new({
                let inner_reader = inner_reader.clone();
                let queued_tx = queued_tx.clone();
                let blocking_done_tx = blocking_done_tx.clone();
                move |path, permit| {
                    let fut = inner_reader(path, permit);
                    if let Some(tx) = queued_tx.lock().expect("queued tx").take() {
                        let _ = tx.send(());
                    }
                    let blocking_done_tx = blocking_done_tx.clone();
                    Box::pin(async move {
                        let result = fut.await;
                        if let Some(tx) = blocking_done_tx.lock().expect("done tx").take() {
                            let _ = tx.send(());
                        }
                        result
                    })
                }
            });

            let endpoints = CodexBackendEndpoints::for_base(&base);
            let service = crate::provider_usage::ProviderUsageService::with_usage_access_consent(
                Vec::new(),
                Arc::new(time::OffsetDateTime::now_utc),
                crate::server_settings::UsageAccessSettings::all_allowed(),
            )
            .with_codex_rate_limit_reset_consumer({
                let codex_home = temporary.path().to_path_buf();
                let endpoints = endpoints.clone();
                move |request_id| {
                    let codex_home = codex_home.clone();
                    let endpoints = endpoints.clone();
                    let auth_reader = auth_reader.clone();
                    async move {
                        consume_codex_rate_limit_reset_credit_with_auth_reader(
                            &codex_home,
                            &endpoints,
                            Duration::from_secs(5),
                            &request_id,
                            auth_reader,
                        )
                        .await
                    }
                }
            });

            let reset = tokio::spawn({
                let service = service.clone();
                async move { service.consume_codex_rate_limit_reset("req-queued").await }
            });
            queued_rx.await.expect("blocking auth read queued");

            service
                .on_usage_access_changed(crate::server_settings::UsageAccessSettings {
                    claude: crate::server_settings::ProviderUsageAccess::Allow,
                    codex: crate::server_settings::ProviderUsageAccess::Deny,
                    antigravity: crate::server_settings::ProviderUsageAccess::Allow,
                })
                .await;

            let err = tokio::time::timeout(Duration::from_secs(1), reset)
                .await
                .expect("revoked reset returns immediately while blocking pool is busy")
                .expect("reset task does not panic")
                .expect_err("revoked reset returns error");
            assert_eq!(
                err.code,
                Some(crate::provider_usage::ProviderUsageResetErrorCode::UsageAccessDenied)
            );

            let _ = pool_release_tx.send(());
            blocker.await.expect("pool blocker finishes");
            blocking_done_rx
                .await
                .expect("queued blocking closure finishes after pool release");
            server.abort();

            assert_eq!(
                open_calls.load(Ordering::SeqCst),
                0,
                "queued blocking auth read must not open auth.json after revocation"
            );
            assert_eq!(post_calls.load(Ordering::SeqCst), 0);

            let auth = read_auth(temporary.path())
                .await
                .expect("subsequent allowed read succeeds once registry slot is freed");
            assert_eq!(auth.access_token, "private-access-token");
        });
    }

    #[test]
    fn revoking_codex_while_blocking_auth_read_is_queued_on_current_thread_never_opens_auth_json() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .max_blocking_threads(1)
            .enable_all()
            .build()
            .expect("current-thread single blocking thread runtime");

        runtime.block_on(async {
            let (pool_busy_tx, pool_busy_rx) = tokio::sync::oneshot::channel();
            let (pool_release_tx, pool_release_rx) = std::sync::mpsc::channel::<()>();
            let blocker = tokio::task::spawn_blocking(move || {
                let _ = pool_busy_tx.send(());
                let _ = pool_release_rx.recv();
            });
            pool_busy_rx.await.expect("blocking pool saturated");

            let post_calls = Arc::new(AtomicUsize::new(0));
            let app = Router::new().route(
                "/backend-api/wham/rate-limit-reset-credits/consume",
                post({
                    let post_calls = post_calls.clone();
                    move || {
                        post_calls.fetch_add(1, Ordering::SeqCst);
                        async { Json(json!({"code": "reset"})) }
                    }
                }),
            );
            let (base, server) = spawn_server(app).await;
            let temporary = tempfile::tempdir().expect("temporary Codex home");
            write_auth(temporary.path(), Some("private-account-id"));

            let open_calls = Arc::new(AtomicUsize::new(0));
            let (queued_tx, queued_rx) = tokio::sync::oneshot::channel();
            let queued_tx = Arc::new(Mutex::new(Some(queued_tx)));
            let (blocking_done_tx, blocking_done_rx) = tokio::sync::oneshot::channel();
            let blocking_done_tx = Arc::new(Mutex::new(Some(blocking_done_tx)));
            let inner_reader = blocking_auth_reader(Arc::new({
                let open_calls = open_calls.clone();
                move |path| {
                    open_calls.fetch_add(1, Ordering::SeqCst);
                    std::fs::read(path)
                }
            }));
            let auth_reader: AuthReader = Arc::new({
                let inner_reader = inner_reader.clone();
                let queued_tx = queued_tx.clone();
                let blocking_done_tx = blocking_done_tx.clone();
                move |path, permit| {
                    let fut = inner_reader(path, permit);
                    if let Some(tx) = queued_tx.lock().expect("queued tx").take() {
                        let _ = tx.send(());
                    }
                    let blocking_done_tx = blocking_done_tx.clone();
                    Box::pin(async move {
                        let result = fut.await;
                        if let Some(tx) = blocking_done_tx.lock().expect("done tx").take() {
                            let _ = tx.send(());
                        }
                        result
                    })
                }
            });

            let endpoints = CodexBackendEndpoints::for_base(&base);
            let service = crate::provider_usage::ProviderUsageService::with_usage_access_consent(
                Vec::new(),
                Arc::new(time::OffsetDateTime::now_utc),
                crate::server_settings::UsageAccessSettings::all_allowed(),
            )
            .with_codex_rate_limit_reset_consumer({
                let codex_home = temporary.path().to_path_buf();
                let endpoints = endpoints.clone();
                let auth_reader = auth_reader.clone();
                move |request_id| {
                    let codex_home = codex_home.clone();
                    let endpoints = endpoints.clone();
                    let auth_reader = auth_reader.clone();
                    async move {
                        consume_codex_rate_limit_reset_credit_with_auth_reader(
                            &codex_home,
                            &endpoints,
                            Duration::from_secs(5),
                            &request_id,
                            auth_reader,
                        )
                        .await
                    }
                }
            });

            let reset = tokio::spawn({
                let service = service.clone();
                async move { service.consume_codex_rate_limit_reset("req-queued").await }
            });
            queued_rx.await.expect("blocking auth read queued");

            service
                .on_usage_access_changed(crate::server_settings::UsageAccessSettings {
                    claude: crate::server_settings::ProviderUsageAccess::Allow,
                    codex: crate::server_settings::ProviderUsageAccess::Deny,
                    antigravity: crate::server_settings::ProviderUsageAccess::Allow,
                })
                .await;

            // Release the single blocking thread BEFORE yielding back to the async runtime.
            let _ = pool_release_tx.send(());
            std::thread::sleep(Duration::from_millis(50));

            assert_eq!(
                open_calls.load(Ordering::SeqCst),
                0,
                "queued blocking auth read must not open auth.json when released before runtime yields"
            );

            blocker.await.expect("pool blocker finishes");
            blocking_done_rx
                .await
                .expect("queued blocking closure finishes after pool release");
            let err = tokio::time::timeout(Duration::from_secs(1), reset)
                .await
                .expect("revoked reset returns")
                .expect("reset task does not panic")
                .expect_err("revoked reset returns error");
            assert_eq!(
                err.code,
                Some(crate::provider_usage::ProviderUsageResetErrorCode::UsageAccessDenied)
            );
            assert_eq!(post_calls.load(Ordering::SeqCst), 0);

            service
                .on_usage_access_changed(crate::server_settings::UsageAccessSettings::all_allowed())
                .await;
            let reallowed = service
                .consume_codex_rate_limit_reset("req-reallowed")
                .await
                .expect("re-allowed reset succeeds cleanly");
            assert_eq!(
                reallowed.outcome,
                crate::provider_usage::CodexRateLimitResetOutcome::Reset
            );
            assert_eq!(open_calls.load(Ordering::SeqCst), 1);
            assert_eq!(post_calls.load(Ordering::SeqCst), 1);
            server.abort();
        });
    }

    #[test]
    fn revoking_codex_while_blocking_refresh_auth_read_is_queued_on_current_thread_never_opens_auth_json()
     {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .max_blocking_threads(1)
            .enable_all()
            .build()
            .expect("current-thread single blocking thread runtime");

        runtime.block_on(async {
            let (pool_busy_tx, pool_busy_rx) = tokio::sync::oneshot::channel();
            let (pool_release_tx, pool_release_rx) = std::sync::mpsc::channel::<()>();
            let blocker = tokio::task::spawn_blocking(move || {
                let _ = pool_busy_tx.send(());
                let _ = pool_release_rx.recv();
            });
            pool_busy_rx.await.expect("blocking pool saturated");

            let usage_calls = Arc::new(AtomicUsize::new(0));
            let app = Router::new().route(
                "/backend-api/wham/usage",
                get({
                    let usage_calls = usage_calls.clone();
                    move || {
                        usage_calls.fetch_add(1, Ordering::SeqCst);
                        async {
                            Json(json!({
                                "plan_type": "Plus",
                                "rate_limit": {
                                    "primary_window": {"used_percent": 15}
                                }
                            }))
                        }
                    }
                }),
            );
            let (base, server) = spawn_server(app).await;
            let temporary = tempfile::tempdir().expect("temporary Codex home");
            write_auth(temporary.path(), Some("private-account-id"));

            let open_calls = Arc::new(AtomicUsize::new(0));
            let (queued_tx, queued_rx) = tokio::sync::oneshot::channel();
            let queued_tx = Arc::new(Mutex::new(Some(queued_tx)));
            let (blocking_done_tx, blocking_done_rx) = tokio::sync::oneshot::channel();
            let blocking_done_tx = Arc::new(Mutex::new(Some(blocking_done_tx)));
            let inner_reader = blocking_auth_reader(Arc::new({
                let open_calls = open_calls.clone();
                move |path| {
                    open_calls.fetch_add(1, Ordering::SeqCst);
                    std::fs::read(path)
                }
            }));
            let auth_reader: AuthReader = Arc::new({
                let inner_reader = inner_reader.clone();
                let queued_tx = queued_tx.clone();
                let blocking_done_tx = blocking_done_tx.clone();
                move |path, permit| {
                    let fut = inner_reader(path, permit);
                    if let Some(tx) = queued_tx.lock().expect("queued tx").take() {
                        let _ = tx.send(());
                    }
                    let blocking_done_tx = blocking_done_tx.clone();
                    Box::pin(async move {
                        let result = fut.await;
                        if let Some(tx) = blocking_done_tx.lock().expect("done tx").take() {
                            let _ = tx.send(());
                        }
                        result
                    })
                }
            });

            let endpoints = CodexBackendEndpoints::for_base(&base);
            let codex_home = temporary.path().to_path_buf();
            let service = crate::provider_usage::ProviderUsageService::with_usage_access_consent(
                vec![crate::provider_usage::ProviderUsageFetcher {
                    provider: crate::provider_usage::ProviderUsageProvider::Codex,
                    fetch: Arc::new({
                        let codex_home = codex_home.clone();
                        let endpoints = endpoints.clone();
                        let auth_reader = auth_reader.clone();
                        move || {
                            let codex_home = codex_home.clone();
                            let endpoints = endpoints.clone();
                            let auth_reader = auth_reader.clone();
                            Box::pin(async move {
                                match fetch_codex_backend_usage_with_auth_reader(
                                    &codex_home,
                                    &endpoints,
                                    Duration::from_secs(5),
                                    auth_reader,
                                )
                                .await
                                {
                                    CodexBackendFetch::Success(usage) => {
                                        Ok(crate::provider_usage::ProviderUsageSnapshot {
                                            provider:
                                                crate::provider_usage::ProviderUsageProvider::Codex,
                                            status: crate::provider_usage::ProviderUsageStatus::Ok,
                                            session: usage.session,
                                            weekly: usage.weekly,
                                            fable_weekly: None,
                                            window_groups: Vec::new(),
                                            plan_type: Some(usage.plan_type),
                                            rate_limit_reset_credits: usage
                                                .rate_limit_reset_credits,
                                            updated_at: time::OffsetDateTime::now_utc(),
                                            error: None,
                                            metadata: Default::default(),
                                            usage_access: None,
                                        })
                                    }
                                    CodexBackendFetch::Fallback(reason) => {
                                        Err(crate::provider_usage::ProviderUsageFetchError::new(
                                            reason.to_string(),
                                        ))
                                    }
                                }
                            })
                        }
                    }),
                }],
                Arc::new(time::OffsetDateTime::now_utc),
                crate::server_settings::UsageAccessSettings::all_allowed(),
            );

            let refresh = tokio::spawn({
                let service = service.clone();
                async move {
                    service
                        .refresh(Some(vec![
                            crate::provider_usage::ProviderUsageProvider::Codex,
                        ]))
                        .await
                }
            });
            queued_rx.await.expect("blocking auth read queued");

            service
                .on_usage_access_changed(crate::server_settings::UsageAccessSettings {
                    claude: crate::server_settings::ProviderUsageAccess::Allow,
                    codex: crate::server_settings::ProviderUsageAccess::Deny,
                    antigravity: crate::server_settings::ProviderUsageAccess::Allow,
                })
                .await;

            // Release the single blocking thread BEFORE yielding back to the async runtime.
            let _ = pool_release_tx.send(());
            std::thread::sleep(Duration::from_millis(50));

            assert_eq!(
                open_calls.load(Ordering::SeqCst),
                0,
                "queued blocking refresh auth read must not open auth.json when released before runtime yields"
            );

            blocker.await.expect("pool blocker finishes");
            blocking_done_rx
                .await
                .expect("queued blocking closure finishes after pool release");
            let result = tokio::time::timeout(Duration::from_secs(1), refresh)
                .await
                .expect("revoked refresh completes")
                .expect("refresh task does not panic");
            let codex = result
                .providers
                .iter()
                .find(|provider| {
                    provider.provider == crate::provider_usage::ProviderUsageProvider::Codex
                })
                .expect("codex snapshot");
            assert_eq!(
                codex.status,
                crate::provider_usage::ProviderUsageStatus::Unavailable
            );
            assert_eq!(usage_calls.load(Ordering::SeqCst), 0);

            service
                .on_usage_access_changed(crate::server_settings::UsageAccessSettings::all_allowed())
                .await;
            let refreshed = service
                .refresh_forced(Some(vec![
                    crate::provider_usage::ProviderUsageProvider::Codex,
                ]))
                .await;
            let codex = refreshed
                .providers
                .iter()
                .find(|provider| {
                    provider.provider == crate::provider_usage::ProviderUsageProvider::Codex
                })
                .expect("codex snapshot");
            assert_eq!(codex.status, crate::provider_usage::ProviderUsageStatus::Ok);
            assert_eq!(open_calls.load(Ordering::SeqCst), 1);
            assert_eq!(usage_calls.load(Ordering::SeqCst), 1);
            server.abort();
        });
    }
}
