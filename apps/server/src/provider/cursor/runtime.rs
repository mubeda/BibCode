#![cfg_attr(test, allow(dead_code))]

use std::{
    collections::{HashMap, HashSet},
    future::Future,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use thiserror::Error;
use tokio::{
    sync::{Mutex, Notify, mpsc, oneshot},
    task::JoinHandle,
};
use uuid::Uuid;

use crate::provider::{
    OptionRefusal, RefusedOption, RequestScope, default_model_unavailable_refusal,
};

use super::{
    acp::{
        AcpCloseCause, AcpJsonRpcConnection, AcpProtocolError, AcpRequestWriteFailure,
        IncomingEvent, JsonRpcErrorShape, acp_error_class, acp_error_reason, acp_turn_state,
    },
    model::{
        CLEARED_OPTIONS_KEPT_NOTE, acp_config_option_current_value, acp_model_descriptor,
        acp_model_values_are_bracketed, advertised_auto_model_value,
        cleared_options_lose_the_baseline, resolve_acp_config_updates_with_baseline,
        resolve_acp_default_model_config, resolve_advertised_model_value,
        resolve_bracketed_model_options, split_saved_bracketed_model,
    },
};

const PROVIDER: &str = "cursor";
const OVERSIZED_UPDATE_SKIPPED_WARNING: &str = "Skipped an oversized update; the turn continued.";
const LINE_TOO_LONG_FAILURE_MESSAGE: &str = "The agent sent a single update larger than BiBCode's 8 MiB limit, so this turn stopped. Send your next message to continue.";

/// How long a Cursor turn may go without any update before BiBCode shows a notice on it. The turn
/// keeps running: the user decides whether to stop it. The clock pauses while the turn waits on
/// the user or on a tool Cursor reports running, and the notice clears with the next update.
pub const DEFAULT_SILENCE_TIMEOUT: Duration = Duration::from_secs(5 * 60);

/// How long a stopped turn's cancelled prompt may take to be answered before BiBCode ends the turn
/// and stops the process, so nothing the old prompt still produces reaches the next message.
const STOP_CANCEL_GRACE: Duration = Duration::from_secs(10);
/// How long writing a prompt to the CLI may block before BiBCode stops the process.
const PROMPT_WRITE_TIMEOUT: Duration = Duration::from_secs(30);
/// How long a stopped process may take to fail the blocked write, which tells how much was sent.
const RETIRED_WRITE_SETTLE: Duration = Duration::from_secs(10);
/// How long starting the session (initialize, authenticate, session/new or session/load, and the
/// initial model and mode) may take before the chat shows that Cursor is slow to start. A CLI
/// waits silently for an MCP server that never connects; the start keeps waiting.
pub const START_NOTICE_DELAY: Duration = Duration::from_secs(60);
const FIXED_EVENT_TIME: &str = "2026-07-10T00:00:00.000Z";

/// Phrases that mean the saved Cursor session itself is gone. A `session/load`
/// error that does not say this can be transient, so the saved id must be kept.
const GONE_CURSOR_SESSION_SNIPPETS: &[&str] = &[
    "not found",
    "does not exist",
    "doesn't exist",
    "no such session",
    "unknown session",
    "missing session",
];

/// `true` only when Cursor reported that this session cannot be loaded again.
fn session_load_is_permanently_gone(message: &str) -> bool {
    let lowered = message.to_ascii_lowercase();
    let names_session = lowered.contains("session") || lowered.contains("conversation");
    names_session
        && GONE_CURSOR_SESSION_SNIPPETS
            .iter()
            .any(|snippet| lowered.contains(snippet))
}

#[derive(Clone, Debug)]
pub struct CursorSessionOptions {
    pub thread_id: String,
    pub cwd: String,
    pub runtime_mode: String,
    pub interaction_mode: String,
    pub model: String,
    pub resume_session_id: Option<String>,
    pub mcp_servers: Vec<Value>,
    pub code_review: bool,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CursorRuntimeEvent {
    pub event_id: String,
    pub provider: String,
    pub created_at: String,
    #[serde(rename = "type")]
    pub event_type: String,
    pub thread_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub item_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    pub payload: Value,
}

#[derive(Debug)]
pub struct CursorPromptReceipt {
    pub turn_id: String,
    completion: oneshot::Receiver<Result<(), CursorRuntimeError>>,
    /// The user stopped the prompt before any of it was sent: it is settled, never sent again,
    /// and Cursor has nothing of it.
    stopped_unsent: bool,
}

/// A receipt whose outcome is already known.
fn settled_receipt(
    turn_id: String,
    outcome: Result<(), CursorRuntimeError>,
    stopped_unsent: bool,
) -> CursorPromptReceipt {
    let (settled, completion) = oneshot::channel();
    let _ = settled.send(outcome);
    CursorPromptReceipt {
        turn_id,
        completion,
        stopped_unsent,
    }
}

impl CursorPromptReceipt {
    pub fn stopped_unsent(&self) -> bool {
        self.stopped_unsent
    }

    pub async fn completion(self) -> Result<(), CursorRuntimeError> {
        self.completion.await.unwrap_or_else(|_| {
            Err(CursorRuntimeError::Protocol(AcpProtocolError::Closed {
                reason: "Cursor prompt receipt task ended without an outcome".to_owned(),
                cause: AcpCloseCause::ConnectionClosed,
            }))
        })
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CursorRuntimeEventStableView {
    #[serde(rename = "type")]
    pub event_type: String,
    pub thread_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub item_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    pub payload: Value,
}

impl CursorRuntimeEvent {
    #[must_use]
    pub fn stable_view(&self) -> CursorRuntimeEventStableView {
        CursorRuntimeEventStableView {
            event_type: self.event_type.clone(),
            thread_id: self.thread_id.clone(),
            turn_id: self.turn_id.clone(),
            item_id: self.item_id.clone(),
            request_id: self.request_id.clone(),
            payload: self.payload.clone(),
        }
    }
}

#[derive(Debug, Error)]
pub enum CursorRuntimeError {
    #[error(transparent)]
    Protocol(#[from] AcpProtocolError),
    #[error("Cursor runtime has not started a provider session")]
    MissingProviderSessionId,
    #[error("Unknown pending request id {request_id}")]
    PendingRequestNotFound { request_id: String },
    #[error("A response for pending request {request_id} is already in flight")]
    ResponseInFlight { request_id: String },
    /// The session refuses a turn's options, checked against what it advertises: an option or
    /// value it does not advertise, a configuration BiBCode can't work with, or a switch to the
    /// default model when the session advertises none. The same request is refused again on
    /// every retry.
    #[error("Cursor option update is unsupported: {0}")]
    UnsupportedOption(RefusedOption),
    /// A config update failed and every update applied before it was rolled back. The failure may
    /// be transient, so a retry may succeed.
    #[error("Cursor option update failed and was rolled back: {application}")]
    ConfigUpdateRolledBack { application: String },
    #[error("Cursor config update acknowledgement omitted configOptions")]
    MalformedConfigAcknowledgement,
    #[error("Cursor config update failed: {application}; compensation failed: {compensation}")]
    ConfigCompensationFailed {
        application: String,
        compensation: String,
    },
    #[error("Cursor session configuration is uncertain: {detail}")]
    ConfigurationUncertain { detail: String },
}

impl OptionRefusal for CursorRuntimeError {
    fn refused_option(&self) -> Option<&RefusedOption> {
        match self {
            Self::UnsupportedOption(refused) => Some(refused),
            _ => None,
        }
    }
}

struct CursorInFlightRequestGuard {
    inner: Arc<RuntimeInner>,
    request_id: String,
}

impl Drop for CursorInFlightRequestGuard {
    fn drop(&mut self) {
        self.inner
            .answering_requests
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&self.request_id);
    }
}

type WireIdGenerationEntry = (u64, tokio_util::sync::CancellationToken, Option<String>);
type WireIdGenerationMap = HashMap<(RequestScope, String), WireIdGenerationEntry>;

#[derive(Clone)]
pub struct CursorSessionRuntime {
    inner: Arc<RuntimeInner>,
}

struct RuntimeInner {
    options: CursorSessionOptions,
    connection: Mutex<AcpJsonRpcConnection>,
    provider_session_id: Mutex<Option<String>>,
    config_options: Mutex<Vec<Value>>,
    baseline_config_options: Mutex<Vec<Value>>,
    default_model_config: Mutex<Option<(String, Value)>>,
    /// The options a model saved bracketed carries, set as separate options on a session that
    /// advertises plain model values; a turn's own option of the same id takes precedence.
    saved_model_options: Mutex<Vec<Value>>,
    configuration_uncertain: Mutex<Option<String>>,
    mode_state: Mutex<Option<Value>>,
    runtime_mode: Mutex<String>,
    interaction_mode: Mutex<String>,
    code_review: bool,
    active_turn_id: Mutex<Option<String>>,
    /// Turns announced with `turn.started` whose `turn.completed` is not emitted yet, each with
    /// whether the user stopped it. Every path that ends a turn claims it here first, so a turn
    /// ends exactly once, and learns from that one claim whether it was stopped.
    unsettled_turns: std::sync::Mutex<HashMap<String, bool>>,
    events_tx: mpsc::UnboundedSender<CursorRuntimeEvent>,
    events_rx: Mutex<mpsc::UnboundedReceiver<CursorRuntimeEvent>>,
    event_counter: Mutex<u64>,
    next_reply_hold_id: std::sync::atomic::AtomicU64,
    reply_event_hold: std::sync::Mutex<Option<CursorReplyEventHold>>,
    pending_requests: Mutex<HashMap<String, PendingRequest>>,
    answering_requests: std::sync::Mutex<HashSet<String>>,
    /// Per-`(RequestScope, wire_id_key)` monotonic generation bumped whenever a new incoming
    /// request installs on that wire ID. Checked under `pending_requests` right as a reply is
    /// enqueued onto the ACP writer so an in-flight reply for a superseded opening can never
    /// reach a replacement request that reused the same wire ID (#451, #456).
    wire_id_generations: std::sync::Mutex<WireIdGenerationMap>,
    next_wire_id_generation: std::sync::atomic::AtomicU64,
    task: Mutex<Option<JoinHandle<()>>>,
    /// The stopped turn whose late messages are dropped before any handler runs.
    ignore_turn_output: Mutex<Option<String>>,
    /// When the CLI last sent anything, and whether the active turn shows the silence notice. One
    /// lock covers both and is held while the notice or its clearing is emitted, so a notice is
    /// never published after newer activity.
    silence: Mutex<SilenceClock>,
    silence_timeout: std::sync::Mutex<Duration>,
    cancel_grace: std::sync::Mutex<Duration>,
    prompt_write_timeout: std::sync::Mutex<Duration>,
    retired_write_settle: std::sync::Mutex<Duration>,
    /// Tool calls of the active turn Cursor reports `in_progress`: a long command is silent, not
    /// stalled.
    open_tool_calls: std::sync::Mutex<HashSet<String>>,
    /// Separate per-`(session_id, turn_id)` settlement state for pending and in-progress tool
    /// items affected by skipped oversized updates; leaves `open_tool_calls` silence timing untouched.
    tool_settlements: std::sync::Mutex<HashMap<(String, String), TurnToolSettlement>>,
    /// Set once the process is retired (a stop's cancel went unanswered, or a prompt write
    /// blocked): the CLI may still run the old prompt, so this runtime takes nothing more and the
    /// driver stops the process.
    abandoned: AtomicBool,
    abandon: Notify,
    /// Cursor kept its current options because their previous defaults are gone; the next turn
    /// shows it once, since that turn's own session update replaces an idle notice at once.
    kept_options_note: std::sync::Mutex<bool>,
    /// Pauses the next claim of a turn until released, for tests: (entered, release).
    #[cfg(test)]
    before_claim: std::sync::Mutex<Option<(Arc<Notify>, Arc<Notify>)>>,
    /// Pauses the next reply right before its final generation-checked wire enqueue, for tests.
    #[cfg(test)]
    before_reply_enqueue: std::sync::Mutex<Option<(Arc<Notify>, Arc<Notify>)>>,
}

struct OpenToolItem {
    item_type: &'static str,
    detail: String,
}

#[derive(Default)]
struct TurnToolSettlement {
    open_items: HashMap<String, OpenToolItem>,
    skipped_tool_ids: HashSet<String>,
    skipped_unknown_tool: bool,
}

impl TurnToolSettlement {
    fn into_items_to_settle(self) -> Vec<(String, OpenToolItem)> {
        let mut items: Vec<(String, OpenToolItem)> = self
            .open_items
            .into_iter()
            .filter(|(id, _)| self.skipped_unknown_tool || self.skipped_tool_ids.contains(id))
            .collect();
        items.sort_by(|(a, _), (b, _)| a.cmp(b));
        items
    }
}

struct SilenceClock {
    last_activity: tokio::time::Instant,
    notice_shown: bool,
}

#[derive(Clone)]
struct PendingRequest {
    scope: RequestScope,
    wire_id: Value,
    generation: u64,
    cancel_token: tokio_util::sync::CancellationToken,
    turn_id: Option<String>,
    accept_option_id: Option<String>,
    accept_for_session_option_id: Option<String>,
    reject_option_id: Option<String>,
    kind: PendingRequestKind,
    questions: Vec<Value>,
    option_mappings: HashMap<String, Vec<(Option<String>, String)>>,
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum PendingRequestKind {
    Permission,
    UserInput,
    CursorQuestion,
}

impl CursorSessionRuntime {
    pub fn new(
        options: CursorSessionOptions,
        connection: AcpJsonRpcConnection,
        incoming: mpsc::Receiver<IncomingEvent>,
    ) -> Self {
        let (events_tx, events_rx) = mpsc::unbounded_channel();
        let runtime_mode = options.runtime_mode.clone();
        let interaction_mode = options.interaction_mode.clone();
        let code_review = options.code_review;
        let inner = Arc::new(RuntimeInner {
            options,
            connection: Mutex::new(connection.clone()),
            provider_session_id: Mutex::new(None),
            config_options: Mutex::new(Vec::new()),
            baseline_config_options: Mutex::new(Vec::new()),
            default_model_config: Mutex::new(None),
            saved_model_options: Mutex::new(Vec::new()),
            configuration_uncertain: Mutex::new(None),
            mode_state: Mutex::new(None),
            runtime_mode: Mutex::new(runtime_mode),
            interaction_mode: Mutex::new(interaction_mode),
            code_review,
            active_turn_id: Mutex::new(None),
            unsettled_turns: std::sync::Mutex::new(HashMap::new()),
            events_tx,
            events_rx: Mutex::new(events_rx),
            event_counter: Mutex::new(0),
            next_reply_hold_id: std::sync::atomic::AtomicU64::new(1),
            reply_event_hold: std::sync::Mutex::new(None),
            pending_requests: Mutex::new(HashMap::new()),
            answering_requests: std::sync::Mutex::new(HashSet::new()),
            wire_id_generations: std::sync::Mutex::new(HashMap::new()),
            next_wire_id_generation: std::sync::atomic::AtomicU64::new(1),
            task: Mutex::new(None),
            ignore_turn_output: Mutex::new(None),
            silence: Mutex::new(SilenceClock {
                last_activity: tokio::time::Instant::now(),
                notice_shown: false,
            }),
            silence_timeout: std::sync::Mutex::new(DEFAULT_SILENCE_TIMEOUT),
            cancel_grace: std::sync::Mutex::new(STOP_CANCEL_GRACE),
            prompt_write_timeout: std::sync::Mutex::new(PROMPT_WRITE_TIMEOUT),
            retired_write_settle: std::sync::Mutex::new(RETIRED_WRITE_SETTLE),
            open_tool_calls: std::sync::Mutex::new(HashSet::new()),
            tool_settlements: std::sync::Mutex::new(HashMap::new()),
            abandoned: AtomicBool::new(false),
            abandon: Notify::new(),
            kept_options_note: std::sync::Mutex::new(false),
            #[cfg(test)]
            before_claim: std::sync::Mutex::new(None),
            #[cfg(test)]
            before_reply_enqueue: std::sync::Mutex::new(None),
        });
        let runtime = Self { inner };
        runtime.attach_incoming(connection, incoming);
        runtime
    }

    /// Replaces [`DEFAULT_SILENCE_TIMEOUT`] for the turns sent from now on.
    pub fn set_silence_timeout(&self, timeout: Duration) {
        *lock(&self.inner.silence_timeout) = timeout;
    }

    /// Replaces the stop grace and the prompt write deadline, for tests.
    pub fn set_stop_deadlines(&self, cancel_grace: Duration, prompt_write: Duration) {
        *lock(&self.inner.cancel_grace) = cancel_grace;
        *lock(&self.inner.prompt_write_timeout) = prompt_write;
    }

    /// Resolves once the process is retired; the driver then stops it.
    pub async fn abandoned(&self) {
        self.inner.abandon.notified().await;
    }

    /// Closes the connection: the writer task ends and the CLI's stdin closes. The readers and
    /// the incoming task end when the CLI's output closes.
    pub async fn close(&self) {
        self.inner.connection.lock().await.shutdown();
    }

    #[cfg(test)]
    async fn pause_before_claim(&self) {
        let gate = lock(&self.inner.before_claim).take();
        if let Some((entered, release)) = gate {
            entered.notify_one();
            release.notified().await;
        }
    }

    /// Whether the process is retired: the session takes nothing more and must be launched again.
    pub fn is_retired(&self) -> bool {
        self.inner.abandoned.load(Ordering::SeqCst)
    }

    /// An update arrived: the silence clock starts again and a shown notice clears.
    async fn note_activity(&self) {
        let mut silence = self.inner.silence.lock().await;
        silence.last_activity = tokio::time::Instant::now();
        if std::mem::take(&mut silence.notice_shown) {
            let turn_id = self.inner.active_turn_id.lock().await.clone();
            self.emit("turn.notice", turn_id, None, json!({ "message": null }))
                .await;
        }
    }

    /// Shows a notice on the turn once it has gone the silence timeout without an update while
    /// waiting on neither the user nor a tool Cursor reports running. It never ends the turn.
    fn watch_silence(&self, turn_id: String) {
        let inner = Arc::downgrade(&self.inner);
        tokio::spawn(async move {
            loop {
                let Some(inner) = inner.upgrade() else {
                    return;
                };
                let runtime = Self { inner };
                if runtime.inner.active_turn_id.lock().await.as_deref() != Some(turn_id.as_str()) {
                    return;
                }
                let waiting = runtime
                    .inner
                    .pending_requests
                    .lock()
                    .await
                    .values()
                    .any(|pending| pending.turn_id.as_deref() == Some(turn_id.as_str()))
                    || !lock(&runtime.inner.open_tool_calls).is_empty();
                let timeout = *lock(&runtime.inner.silence_timeout);
                // Held through the publish: an update waits for it, then clears the notice.
                let mut silence = runtime.inner.silence.lock().await;
                if waiting {
                    silence.last_activity = tokio::time::Instant::now();
                }
                let quiet = silence.last_activity.elapsed();
                let pause = if quiet < timeout {
                    (timeout - quiet).min(Duration::from_secs(1))
                } else {
                    if !std::mem::replace(&mut silence.notice_shown, true) {
                        tracing::warn!(
                            provider = PROVIDER,
                            quiet_secs = timeout.as_secs(),
                            "Cursor sent no update for the silence timeout; showing a notice"
                        );
                        runtime
                            .emit(
                                "turn.notice",
                                Some(turn_id.clone()),
                                None,
                                json!({ "message": silence_message(timeout) }),
                            )
                            .await;
                    }
                    Duration::from_secs(1).min(timeout)
                };
                drop(silence);
                drop(runtime);
                tokio::time::sleep(pause).await;
            }
        });
    }

    pub async fn start(&self) -> Result<String, CursorRuntimeError> {
        self.emit("session.started", None, None, json!({})).await;
        let connection = self.inner.connection.lock().await.clone();
        connection
            .request(
                "initialize",
                json!({
                    "protocolVersion": 1,
                    // Asks Cursor for plain model names with separate options, so every value the
                    // CLI lists can be chosen; a CLI that ignores it keeps bracketed values.
                    "clientCapabilities": {
                        "fs": { "readTextFile": false, "writeTextFile": false },
                        "terminal": false,
                        "_meta": { "parameterizedModelPicker": true },
                    },
                    "clientInfo": { "name": "bibcode-rust", "version": "0.1.1" },
                }),
            )
            .await?;
        connection
            .request("authenticate", json!({ "methodId": "cursor_login" }))
            .await?;
        let new_session = json!({
            "cwd": self.inner.options.cwd,
            "mcpServers": self.inner.options.mcp_servers,
        });
        let mut loaded_session_id = self.inner.options.resume_session_id.clone();
        let response = match loaded_session_id.clone() {
            Some(session_id) => {
                match connection
                    .request("session/load", json!({ "sessionId": session_id }))
                    .await
                {
                    Ok(response) => response,
                    // The saved session is gone, so loading it again cannot succeed. Any other
                    // provider error may be transient and must keep the saved id for the next try.
                    Err(AcpProtocolError::RemoteRequest { message, .. })
                        if session_load_is_permanently_gone(&message) =>
                    {
                        loaded_session_id = None;
                        connection.request("session/new", new_session).await?
                    }
                    Err(error) => return Err(error.into()),
                }
            }
            None => connection.request("session/new", new_session).await?,
        };
        let session_id = response
            .get("sessionId")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .or(loaded_session_id);
        let session_id = session_id.ok_or(CursorRuntimeError::MissingProviderSessionId)?;
        *self.inner.provider_session_id.lock().await = Some(session_id.clone());
        let config_options = response
            .get("configOptions")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        *self.inner.default_model_config.lock().await =
            resolve_acp_default_model_config(&Value::Array(config_options.clone())).ok();
        *self.inner.config_options.lock().await = config_options.clone();
        *self.inner.baseline_config_options.lock().await = config_options;
        *self.inner.mode_state.lock().await = response.get("modes").cloned();
        let model = self.inner.options.model.trim();
        // No model selected is Cursor's Auto as well.
        if model.is_empty() || model.eq_ignore_ascii_case("default") {
            // Auto is Cursor's advertised default value; without one it stays Cursor's choice.
            let options = self.inner.config_options.lock().await.clone();
            if acp_model_descriptor(&options).is_some_and(|descriptor| {
                advertised_auto_model_value(descriptor)
                    .is_some_and(|auto| descriptor.get("currentValue") != Some(&auto))
            }) {
                self.set_model("default").await?;
            }
        } else {
            self.set_model(model).await?;
        }
        self.apply_mode().await?;
        self.emit("thread.started", None, None, json!({})).await;
        Ok(session_id)
    }

    pub async fn set_model(&self, model: &str) -> Result<(), CursorRuntimeError> {
        self.ensure_usable().await?;
        let mut saved_options = Vec::new();
        let (config_id, value) = if model.trim().eq_ignore_ascii_case("default") {
            self.inner
                .default_model_config
                .lock()
                .await
                .clone()
                .ok_or_else(|| {
                    CursorRuntimeError::UnsupportedOption(RefusedOption::new(
                        "Cursor session did not advertise a reversible default model selection",
                        default_model_unavailable_refusal(),
                    ))
                })?
        } else {
            let options = self.inner.config_options.lock().await.clone();
            let Some(descriptor) = acp_model_descriptor(&options) else {
                self.inner.saved_model_options.lock().await.clear();
                return Ok(());
            };
            let Some(config_id) = descriptor.get("id").and_then(Value::as_str) else {
                self.inner.saved_model_options.lock().await.clear();
                return Ok(());
            };
            // A model saved bracketed before the parameterized picker is its base plus options.
            let model = match split_saved_bracketed_model(&options, model) {
                Some((base, carried)) => {
                    saved_options = carried;
                    base
                }
                None => model.to_owned(),
            };
            let value = resolve_advertised_model_value(descriptor, &model)
                .map_err(CursorRuntimeError::UnsupportedOption)?;
            (config_id.to_owned(), value)
        };
        let options = self
            .set_config_option(&self.provider_session_id().await?, &config_id, value)
            .await?;
        *self.inner.config_options.lock().await = options.clone();
        *self.inner.baseline_config_options.lock().await = options;
        *self.inner.saved_model_options.lock().await = saved_options;
        Ok(())
    }

    pub async fn set_options(&self, options: Vec<Value>) -> Result<(), CursorRuntimeError> {
        self.ensure_usable().await?;
        let mut current = self.inner.config_options.lock().await.clone();
        // The saved model's own options first, each unless the turn requests that option itself.
        let mut saved = self.inner.saved_model_options.lock().await.clone();
        saved.retain(|saved| !options.iter().any(|option| option["id"] == saved["id"]));
        let options = saved.into_iter().chain(options).collect::<Vec<_>>();
        if acp_model_values_are_bracketed(&current) {
            return self.set_bracketed_options(&current, options).await;
        }
        let baseline = Value::Array(self.inner.baseline_config_options.lock().await.clone());
        let options = Value::Array(options);
        let session_id = self.provider_session_id().await?;
        let mut applied: Vec<(String, Value)> = Vec::new();
        let kept = loop {
            // The whole batch is checked before the first write, and again against each of
            // Cursor's acknowledgements, which can withdraw a value an earlier write made
            // unavailable. A refusal sends nothing more; earlier writes stay applied.
            let (updates, kept) = resolve_acp_config_updates_with_baseline(
                &Value::Array(current.clone()),
                &baseline,
                &options,
            )
            .map_err(CursorRuntimeError::UnsupportedOption)?;
            let Some(update) = updates.into_iter().find(|update| {
                !applied
                    .iter()
                    .any(|(written, _)| update["configId"] == written.as_str())
            }) else {
                break kept;
            };
            let config_id = update["configId"]
                .as_str()
                .expect("resolved ACP config updates have a string config id");
            let previous_value =
                acp_config_option_current_value(&Value::Array(current.clone()), config_id)
                    .map_err(CursorRuntimeError::UnsupportedOption)?;
            match self
                .set_config_option(&session_id, config_id, update["value"].clone())
                .await
            {
                Ok(next) => {
                    applied.push((config_id.to_owned(), previous_value));
                    current = next;
                    *self.inner.config_options.lock().await = current.clone();
                }
                Err(error @ CursorRuntimeError::MalformedConfigAcknowledgement) => {
                    applied.push((config_id.to_owned(), previous_value));
                    let error = self
                        .compensate_config_updates(&session_id, &mut current, applied, error)
                        .await;
                    self.latch_failed_compensation(&error).await;
                    return Err(error);
                }
                Err(error) => {
                    let error = self
                        .compensate_config_updates(&session_id, &mut current, applied, error)
                        .await;
                    self.latch_failed_compensation(&error).await;
                    return Err(error);
                }
            }
        };
        if kept {
            self.note_kept_options().await;
        }
        Ok(())
    }

    /// Says that Cursor keeps its current options because their previous defaults are gone: on
    /// the session now, and on the next turn once it starts.
    async fn note_kept_options(&self) {
        *lock(&self.inner.kept_options_note) = true;
        self.emit(
            "session.notice",
            None,
            None,
            json!({ "message": CLEARED_OPTIONS_KEPT_NOTE }),
        )
        .await;
    }

    /// Options of a session that folds them into its model values: a switch to the advertised
    /// value of the current model that holds them, or a refusal before anything is sent.
    async fn set_bracketed_options(
        &self,
        current: &[Value],
        options: Vec<Value>,
    ) -> Result<(), CursorRuntimeError> {
        let descriptor = acp_model_descriptor(current)
            .expect("bracketed model values come from a model config option");
        let baseline = self.inner.baseline_config_options.lock().await.clone();
        let baseline = acp_model_descriptor(&baseline)
            .and_then(|descriptor| descriptor.get("currentValue"))
            .and_then(Value::as_str);
        let cleared = options.is_empty();
        let Some(value) =
            resolve_bracketed_model_options(descriptor, &Value::Array(options), baseline)
                .map_err(CursorRuntimeError::UnsupportedOption)?
        else {
            if cleared && cleared_options_lose_the_baseline(descriptor, baseline) {
                self.note_kept_options().await;
            }
            return Ok(());
        };
        let config_id = descriptor
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("model")
            .to_owned();
        let previous = descriptor
            .get("currentValue")
            .cloned()
            .unwrap_or(Value::Null);
        let session_id = self.provider_session_id().await?;
        match self.set_config_option(&session_id, &config_id, value).await {
            Ok(next) => {
                *self.inner.config_options.lock().await = next;
                Ok(())
            }
            // The switch may have applied: it is written back, and a failed write-back latches
            // the session as uncertain, so a restore cannot read the stale value as current.
            Err(error @ CursorRuntimeError::MalformedConfigAcknowledgement) => {
                let mut current = current.to_vec();
                let error = self
                    .compensate_config_updates(
                        &session_id,
                        &mut current,
                        vec![(config_id, previous)],
                        error,
                    )
                    .await;
                self.latch_failed_compensation(&error).await;
                Err(error)
            }
            Err(error) => Err(error),
        }
    }

    async fn set_config_option(
        &self,
        session_id: &str,
        config_id: &str,
        value: Value,
    ) -> Result<Vec<Value>, CursorRuntimeError> {
        let connection = self.inner.connection.lock().await.clone();
        let response = connection
            .request(
                "session/set_config_option",
                json!({
                    "sessionId": session_id,
                    "configId": config_id,
                    "value": value,
                }),
            )
            .await?;
        response
            .get("configOptions")
            .and_then(Value::as_array)
            .cloned()
            .ok_or(CursorRuntimeError::MalformedConfigAcknowledgement)
    }

    async fn compensate_config_updates(
        &self,
        session_id: &str,
        current: &mut Vec<Value>,
        applied: Vec<(String, Value)>,
        application: CursorRuntimeError,
    ) -> CursorRuntimeError {
        let application = application.to_string();
        for (config_id, value) in applied.into_iter().rev() {
            match self.set_config_option(session_id, &config_id, value).await {
                Ok(next) => {
                    *current = next;
                    *self.inner.config_options.lock().await = current.clone();
                }
                Err(compensation) => {
                    return CursorRuntimeError::ConfigCompensationFailed {
                        application,
                        compensation: compensation.to_string(),
                    };
                }
            }
        }
        CursorRuntimeError::ConfigUpdateRolledBack { application }
    }

    pub async fn set_runtime_mode(&self, mode: &str) -> Result<(), CursorRuntimeError> {
        self.ensure_usable().await?;
        *self.inner.runtime_mode.lock().await = mode.to_owned();
        self.apply_mode().await
    }

    pub async fn set_interaction_mode(&self, mode: &str) -> Result<(), CursorRuntimeError> {
        self.ensure_usable().await?;
        *self.inner.interaction_mode.lock().await = mode.to_owned();
        self.apply_mode().await
    }

    async fn apply_mode(&self) -> Result<(), CursorRuntimeError> {
        self.ensure_usable().await?;
        let mode_state = self.inner.mode_state.lock().await.clone();
        let runtime_mode = self.inner.runtime_mode.lock().await.clone();
        let interaction_mode = self.inner.interaction_mode.lock().await.clone();
        let Some(mode_id) = crate::provider::acp_mode::resolve_requested_mode_id(
            mode_state.as_ref(),
            &runtime_mode,
            &interaction_mode,
        ) else {
            return Ok(());
        };
        self.inner
            .connection
            .lock()
            .await
            .request(
                "session/set_mode",
                json!({
                    "sessionId": self.provider_session_id().await?,
                    "modeId": mode_id,
                }),
            )
            .await?;
        if let Some(state) = self.inner.mode_state.lock().await.as_mut() {
            state["currentModeId"] = Value::String(mode_id);
        }
        Ok(())
    }

    pub async fn send_turn(
        &self,
        input: Option<&str>,
        attachments: Vec<Value>,
    ) -> Result<String, CursorRuntimeError> {
        let (session_id, turn_id, connection, prompt) =
            self.prepare_prompt(input, attachments).await?;
        let completion =
            self.track_prompt_response(connection.clone(), turn_id.clone(), async move {
                connection
                    .request(
                        "session/prompt",
                        json!({
                            "sessionId": session_id,
                            "prompt": prompt,
                        }),
                    )
                    .await
            });
        drop(completion);
        Ok(turn_id)
    }

    #[allow(clippy::result_large_err)]
    pub async fn send_turn_with_receipt(
        &self,
        input: Option<&str>,
        attachments: Vec<Value>,
    ) -> Result<CursorPromptReceipt, CursorRuntimeError> {
        let (session_id, turn_id, connection, prompt) =
            self.prepare_prompt(input, attachments).await?;
        let mut request = match connection
            .start_request(
                "session/prompt",
                json!({
                    "sessionId": session_id,
                    "prompt": prompt,
                }),
            )
            .await
        {
            Ok(request) => request,
            Err(error) => return self.end_unsent_turn(turn_id, error).await,
        };
        let write_deadline = *lock(&self.inner.prompt_write_timeout);
        let written = match tokio::time::timeout(write_deadline, request.written()).await {
            Ok(written) => written,
            Err(_) => {
                // A CLI that stops reading its input holds the write forever. The process is
                // stopped, which fails the write with the count of bytes it took: none means
                // the prompt was never sent.
                tracing::warn!(
                    provider = PROVIDER,
                    "writing a prompt to Cursor blocked past its deadline; stopping its process"
                );
                const NOT_TAKEN: &str =
                    "Cursor did not take the prompt and its process was stopped";
                // The turn ends before the process is stopped, so its `turn.completed` comes
                // before the `session.exited` the stop causes.
                let claimed = self.claim_turn(&turn_id, false).await;
                if let Some(stopped) = claimed {
                    let error = AcpProtocolError::WriteFailure {
                        message: NOT_TAKEN.to_owned(),
                    };
                    self.emit_turn_end(turn_id.clone(), stopped, &error).await;
                }
                self.retire();
                let settle = *lock(&self.inner.retired_write_settle);
                let written = tokio::time::timeout(settle, request.written())
                    .await
                    .unwrap_or_else(|_| Err(AcpRequestWriteFailure::unconfirmed(NOT_TAKEN)));
                // Only a stop ends a turn before its prompt's own path does.
                let stopped = claimed.unwrap_or(true);
                return match written {
                    Err(failure) if failure.is_definitely_not_sent() && !stopped => {
                        Err(failure.into_error().into())
                    }
                    Err(failure) if failure.is_definitely_not_sent() => {
                        Ok(settled_receipt(turn_id, Ok(()), true))
                    }
                    // A stopped prompt settles however much of it was sent.
                    _ if stopped => Ok(settled_receipt(turn_id, Ok(()), false)),
                    Ok(()) => Ok(settled_receipt(
                        turn_id,
                        Err(AcpProtocolError::Closed {
                            reason: NOT_TAKEN.to_owned(),
                            cause: AcpCloseCause::ConnectionClosed,
                        }
                        .into()),
                        false,
                    )),
                    Err(failure) => Ok(settled_receipt(
                        turn_id,
                        Err(failure.into_error().into()),
                        false,
                    )),
                };
            }
        };
        let completion = match written {
            Ok(()) => self.track_prompt_response(connection, turn_id.clone(), request.response()),
            Err(failure) if failure.is_definitely_not_sent() => {
                return self.end_unsent_turn(turn_id, failure.into_error()).await;
            }
            Err(failure) => self.track_prompt_response(
                connection,
                turn_id.clone(),
                std::future::ready(Err(failure.into_error())),
            ),
        };
        Ok(CursorPromptReceipt {
            turn_id,
            completion,
            stopped_unsent: false,
        })
    }

    /// A prompt that never reached the CLI: its announced turn ends once, so every `turn.started`
    /// has its `turn.completed`. An unsent prompt fails and may be sent again. One the user
    /// stopped ends as cancelled and settles with Cursor having none of it, so it is never sent
    /// again; an unanswered stop may already have ended it.
    async fn end_unsent_turn(
        &self,
        turn_id: String,
        error: AcpProtocolError,
    ) -> Result<CursorPromptReceipt, CursorRuntimeError> {
        match self.claim_turn(&turn_id, false).await {
            Some(false) => {
                self.emit_turn_end(turn_id, false, &error).await;
                return Err(error.into());
            }
            Some(true) => self.emit_turn_end(turn_id.clone(), true, &error).await,
            // Only a stop ends a turn before its prompt's own path does.
            None => {}
        }
        Ok(settled_receipt(turn_id, Ok(()), true))
    }

    async fn take_turn_settlement(&self, turn_id: &str) -> Option<TurnToolSettlement> {
        let session_id = self.inner.provider_session_id.lock().await.clone()?;
        lock(&self.inner.tool_settlements).remove(&(session_id, turn_id.to_owned()))
    }

    async fn settle_skipped_tools(&self, turn_id: &str, settlement: Option<TurnToolSettlement>) {
        let Some(settlement) = settlement else {
            return;
        };
        for (item_id, item) in settlement.into_items_to_settle() {
            self.emit(
                "item.completed",
                Some(turn_id.to_owned()),
                None,
                json!({
                    "itemType": item.item_type,
                    "itemId": item_id,
                    "status": "completed",
                    "detail": item.detail,
                }),
            )
            .await;
        }
    }

    /// The `turn.completed` of a turn its prompt's answer did not end: cancelled when the user
    /// stopped it, failed with `error` otherwise.
    async fn emit_turn_end(&self, turn_id: String, stopped: bool, error: &AcpProtocolError) {
        let _ = self.take_turn_settlement(&turn_id).await;
        let payload = if stopped {
            json!({ "state": "cancelled", "stopReason": "cancelled" })
        } else {
            let error_reason = acp_error_reason(error);
            let error_message = if error.is_line_too_long() {
                LINE_TOO_LONG_FAILURE_MESSAGE.to_owned()
            } else {
                error.to_string()
            };
            json!({
                "state": "failed",
                "stopReason": "error",
                "errorMessage": error_message,
                "errorClass": acp_error_class(error),
                "errorReason": error_reason,
            })
        };
        self.emit("turn.completed", Some(turn_id), None, payload)
            .await;
    }

    /// Claims the end of `turn_id`, with whether the user stopped it. Of every path that can end
    /// a turn (its prompt's answer, a prompt that was never sent, a stop the CLI did not
    /// answer), only the one that gets `Some` emits its `turn.completed` and settles its
    /// delivery, both from that one answer. With `only_if_active`, a turn a newer one has
    /// replaced is not claimed.
    async fn claim_turn(&self, turn_id: &str, only_if_active: bool) -> Option<bool> {
        #[cfg(test)]
        self.pause_before_claim().await;
        let mut active = self.inner.active_turn_id.lock().await;
        let is_active = active.as_deref() == Some(turn_id);
        if only_if_active && !is_active {
            return None;
        }
        let stopped = lock(&self.inner.unsettled_turns).remove(turn_id)?;
        if is_active {
            *active = None;
        }
        Some(stopped)
    }

    async fn prepare_prompt(
        &self,
        input: Option<&str>,
        attachments: Vec<Value>,
    ) -> Result<(String, String, AcpJsonRpcConnection, Vec<Value>), CursorRuntimeError> {
        self.ensure_usable().await?;
        let session_id = self.provider_session_id().await?;
        let turn_id = format!("turn-{}", Uuid::new_v4());
        {
            // Under the stop's own locks: a stop targets the previous turn, or is recorded for
            // this one after the previous stop is cleared, never wiped by it.
            let mut ignored = self.inner.ignore_turn_output.lock().await;
            let mut active = self.inner.active_turn_id.lock().await;
            lock(&self.inner.unsettled_turns).insert(turn_id.clone(), false);
            *active = Some(turn_id.clone());
            *ignored = None;
        }
        lock(&self.inner.open_tool_calls).clear();
        *self.inner.silence.lock().await = SilenceClock {
            last_activity: tokio::time::Instant::now(),
            notice_shown: false,
        };
        self.emit(
            "turn.started",
            Some(turn_id.clone()),
            None,
            json!({ "model": self.inner.options.model }),
        )
        .await;
        if std::mem::take(&mut *lock(&self.inner.kept_options_note)) {
            self.emit(
                "turn.notice",
                Some(turn_id.clone()),
                None,
                json!({ "message": CLEARED_OPTIONS_KEPT_NOTE }),
            )
            .await;
        }
        // Armed when the turn is announced, so a prompt write that blocks is silent too.
        self.watch_silence(turn_id.clone());
        let connection = self.inner.connection.lock().await.clone();
        let prompt = crate::provider::attachments::prompt_parts(input, attachments);
        Ok((session_id, turn_id, connection, prompt))
    }

    /// Refuses every prompt and setting once the process is retired, or while the session's
    /// configuration is uncertain.
    async fn ensure_usable(&self) -> Result<(), CursorRuntimeError> {
        if self.inner.abandoned.load(Ordering::SeqCst) {
            return Err(AcpProtocolError::Closed {
                reason: "Cursor stopped responding and its process was stopped".to_owned(),
                cause: AcpCloseCause::ConnectionClosed,
            }
            .into());
        }
        self.inner
            .configuration_uncertain
            .lock()
            .await
            .clone()
            .map_or(Ok(()), |detail| {
                Err(CursorRuntimeError::ConfigurationUncertain { detail })
            })
    }

    async fn latch_failed_compensation(&self, error: &CursorRuntimeError) {
        if matches!(error, CursorRuntimeError::ConfigCompensationFailed { .. }) {
            *self.inner.configuration_uncertain.lock().await = Some(error.to_string());
        }
    }

    fn track_prompt_response<F>(
        &self,
        connection: AcpJsonRpcConnection,
        background_turn_id: String,
        response: F,
    ) -> oneshot::Receiver<Result<(), CursorRuntimeError>>
    where
        F: Future<Output = Result<Value, AcpProtocolError>> + Send + 'static,
    {
        let runtime = self.clone();
        let (completion_tx, completion) = oneshot::channel();
        tokio::spawn(async move {
            let result = response.await;
            // The response resolves on the reader task, while the chunks the agent wrote before
            // it may still wait in the incoming queue. Handle them first, so they keep this turn
            // and come before its `turn.completed`.
            let _ = connection.barrier().await;
            // A turn already ended, by a stop the CLI did not answer: its prompt was written, so
            // the delivery stays accepted, and the answer ends nothing twice.
            let Some(stopped) = runtime.claim_turn(&background_turn_id, false).await else {
                let _ = completion_tx.send(Ok(()));
                return;
            };
            match result {
                Ok(response) => {
                    let settlement = runtime.take_turn_settlement(&background_turn_id).await;
                    let stop_reason = response
                        .get("stopReason")
                        .and_then(Value::as_str)
                        .unwrap_or("end_turn");
                    if !stopped && stop_reason != "cancelled" {
                        runtime
                            .settle_skipped_tools(&background_turn_id, settlement)
                            .await;
                    }
                    let (state, failure_message) = acp_turn_state(stop_reason);
                    let mut payload = json!({
                        "state": state,
                        "stopReason": stop_reason,
                    });
                    if let Some(message) = failure_message {
                        payload["errorMessage"] = json!(message);
                    }
                    runtime
                        .emit("turn.completed", Some(background_turn_id), None, payload)
                        .await;
                    let _ = completion_tx.send(Ok(()));
                }
                Err(error) => {
                    runtime
                        .emit_turn_end(background_turn_id, stopped, &error)
                        .await;
                    // A prompt the user stopped settles however its write or answer broke, so
                    // it is never sent again.
                    let _ = completion_tx.send(if stopped { Ok(()) } else { Err(error.into()) });
                }
            }
        });
        completion
    }

    /// Latches the retirement before anything else, so no next prompt or setting reaches a CLI
    /// that may still run the old prompt, and asks the driver to stop the process.
    fn retire(&self) {
        self.inner.abandoned.store(true, Ordering::SeqCst);
        self.inner.abandon.notify_one();
    }

    /// Ends a stopped turn whose cancel the CLI did not answer within the grace: the turn ends
    /// once, as cancelled, and the process is retired.
    async fn end_unanswered_stop(&self, turn_id: String) {
        let Some(stopped) = self.claim_turn(&turn_id, true).await else {
            return;
        };
        tracing::warn!(
            provider = PROVIDER,
            "Cursor did not answer the cancel of a stopped turn; stopping its process"
        );
        lock(&self.inner.open_tool_calls).clear();
        // Retired before the turn ends, so the next message never reaches this process.
        self.inner.abandoned.store(true, Ordering::SeqCst);
        let unanswered = AcpProtocolError::Closed {
            reason: "Cursor did not answer the stop".to_owned(),
            cause: AcpCloseCause::ConnectionClosed,
        };
        self.emit_turn_end(turn_id, stopped, &unanswered).await;
        self.inner.abandon.notify_one();
    }

    /// Stops the running turn. With `requested`, only when it is that turn: a late stop for a
    /// turn that already ended must not stop the next one.
    pub async fn interrupt_turn(&self, requested: Option<&str>) -> Result<(), CursorRuntimeError> {
        let connection = self.inner.connection.lock().await.clone();
        // Hold `ignore_turn_output` across pending-request drain and wire-token revocation so a
        // late request cannot queue its refusal in a gap before revocation cancels it (#451, #456).
        let (turn_id, pending_to_cancel) = {
            let mut ignored = self.inner.ignore_turn_output.lock().await;
            let active = self.inner.active_turn_id.lock().await;
            let Some(turn_id) = active.clone() else {
                return Ok(());
            };
            if requested.is_some_and(|requested| requested != turn_id) {
                return Ok(());
            }
            if ignored.as_deref() == Some(turn_id.as_str()) {
                // Already stopping this turn: stay idempotent so a repeated Stop never cancels
                // the first Stop's still-queued cancellation replies (#451, #456).
                return Ok(());
            }
            *ignored = Some(turn_id.clone());
            // Recorded with the turn's claim, so whichever path ends the turn sees the stop.
            if let Some(stopped) = lock(&self.inner.unsettled_turns).get_mut(&turn_id) {
                *stopped = true;
            }
            drop(active);
            // The turn's output is ignored from here on, so its tool calls never report closing.
            lock(&self.inner.open_tool_calls).clear();
            let mut pending = self.inner.pending_requests.lock().await;
            let ids = pending
                .iter()
                .filter_map(|(request_id, entry)| {
                    (entry.turn_id.as_deref() == Some(turn_id.as_str()))
                        .then_some(request_id.clone())
                })
                .collect::<Vec<_>>();
            let mut claimed = Vec::with_capacity(ids.len());
            let mut keep_wire_keys = HashSet::with_capacity(ids.len());
            for request_id in ids {
                if let Some(entry) = pending.remove(&request_id) {
                    keep_wire_keys.insert((entry.scope, entry.wire_id.to_string()));
                    claimed.push((request_id, entry));
                }
            }
            {
                let mut gens = lock(&self.inner.wire_id_generations);
                let to_cancel = gens
                    .iter()
                    .filter(|(key, (_, _, entry_turn_id))| {
                        entry_turn_id.as_deref() == Some(turn_id.as_str())
                            && !keep_wire_keys.contains(*key)
                    })
                    .map(|(key, _)| key.clone())
                    .collect::<Vec<_>>();
                for key in to_cancel {
                    if let Some((_, token, _)) = gens.remove(&key) {
                        token.cancel();
                    }
                }
            }
            (turn_id, claimed)
        };
        for (request_id, pending) in pending_to_cancel {
            let wire_key = pending.wire_id.to_string();
            let result = match pending.kind {
                PendingRequestKind::Permission | PendingRequestKind::CursorQuestion => {
                    json!({ "outcome": { "outcome": "cancelled" } })
                }
                PendingRequestKind::UserInput => json!({ "outcome": "cancelled" }),
            };
            if let Ok(rx) = connection.enqueue_response_cancellable(
                pending.wire_id,
                result,
                Some(pending.cancel_token),
            ) {
                self.spawn_wire_id_generation_cleanup(
                    pending.scope,
                    wire_key,
                    pending.generation,
                    rx,
                );
            } else {
                self.clear_wire_id_generation_if_current(
                    pending.scope,
                    &wire_key,
                    pending.generation,
                );
            }
            match pending.kind {
                PendingRequestKind::Permission => {
                    self.emit(
                        "request.resolved",
                        pending.turn_id,
                        Some(request_id),
                        json!({
                            "requestType": "exec_command_approval",
                            "decision": "cancel",
                        }),
                    )
                    .await;
                }
                PendingRequestKind::UserInput | PendingRequestKind::CursorQuestion => {
                    self.emit(
                        "user-input.expired",
                        pending.turn_id,
                        Some(request_id),
                        json!({}),
                    )
                    .await;
                }
            }
        }
        connection
            .notify(
                "session/cancel",
                json!({ "sessionId": self.provider_session_id().await? }),
            )
            .await?;
        let runtime = self.clone();
        let grace = *lock(&self.inner.cancel_grace);
        tokio::spawn(async move {
            tokio::time::sleep(grace).await;
            runtime.end_unanswered_stop(turn_id).await;
        });
        Ok(())
    }

    pub async fn has_pending_requests(&self) -> bool {
        !self.inner.pending_requests.lock().await.is_empty()
            || !self
                .inner
                .answering_requests
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .is_empty()
    }

    pub async fn respond_to_request(
        &self,
        request_id: &str,
        decision: &str,
    ) -> Result<(), CursorRuntimeError> {
        let (pending, _in_flight_guard) = {
            let mut pending_map = self.inner.pending_requests.lock().await;
            let mut answering = self
                .inner
                .answering_requests
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if answering.contains(request_id) {
                return Err(CursorRuntimeError::ResponseInFlight {
                    request_id: request_id.to_owned(),
                });
            }
            let pending = pending_map.remove(request_id).ok_or_else(|| {
                CursorRuntimeError::PendingRequestNotFound {
                    request_id: request_id.to_owned(),
                }
            })?;
            answering.insert(request_id.to_owned());
            (
                pending,
                CursorInFlightRequestGuard {
                    inner: Arc::clone(&self.inner),
                    request_id: request_id.to_owned(),
                },
            )
        };
        let result = match pending.kind {
            PendingRequestKind::Permission => {
                let outcome = match decision {
                    "acceptForSession" => pending
                        .accept_for_session_option_id
                        .or(pending.accept_option_id)
                        .map(|option_id| json!({ "outcome": "selected", "optionId": option_id }))
                        .unwrap_or_else(|| json!({ "outcome": "cancelled" })),
                    "accept" => pending
                        .accept_option_id
                        .map(|option_id| json!({ "outcome": "selected", "optionId": option_id }))
                        .unwrap_or_else(|| json!({ "outcome": "cancelled" })),
                    "decline" => pending
                        .reject_option_id
                        .map(|option_id| json!({ "outcome": "selected", "optionId": option_id }))
                        .unwrap_or_else(|| json!({ "outcome": "cancelled" })),
                    _ => json!({ "outcome": "cancelled" }),
                };
                json!({ "outcome": outcome })
            }
            PendingRequestKind::UserInput => json!({ "outcome": "cancelled" }),
            PendingRequestKind::CursorQuestion => {
                json!({ "outcome": { "outcome": "cancelled" } })
            }
        };
        let connection = self.inner.connection.lock().await.clone();
        #[cfg(test)]
        {
            let hook = self
                .inner
                .before_reply_enqueue
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take();
            if let Some((entered, release)) = hook {
                entered.notify_one();
                release.notified().await;
            }
        }
        let wire_key = pending.wire_id.to_string();
        let scope = pending.scope;
        let generation = pending.generation;
        let resolved_event = CursorRuntimeEvent {
            event_id: String::new(),
            provider: PROVIDER.to_owned(),
            created_at: FIXED_EVENT_TIME.to_owned(),
            event_type: "request.resolved".to_owned(),
            thread_id: self.inner.options.thread_id.clone(),
            turn_id: pending.turn_id.clone(),
            item_id: None,
            request_id: Some(request_id.to_owned()),
            payload: json!({
                "requestType": "exec_command_approval",
                "decision": decision,
            }),
        };
        let begin_runtime = self.clone();
        let finish_runtime = self.clone();
        let rx = {
            let _pending_lock = self.inner.pending_requests.lock().await;
            let current_gen = self
                .inner
                .wire_id_generations
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .get(&(scope, wire_key.clone()))
                .map(|(generation, _, _)| *generation);
            if current_gen != Some(generation) || pending.cancel_token.is_cancelled() {
                return Err(CursorRuntimeError::PendingRequestNotFound {
                    request_id: request_id.to_owned(),
                });
            }
            let begin_connection = connection.clone();
            let hold_id = self.next_reply_hold_id();
            connection.enqueue_response_cancellable_with_hook(
                pending.wire_id,
                result,
                Some(pending.cancel_token.clone()),
                Some(crate::provider::cursor::acp::AcpReplyPublishHook {
                    begin: Box::new(move || {
                        begin_runtime.begin_reply_event_hold(hold_id, begin_connection);
                    }),
                    finish: Box::new(move |committed| {
                        Box::pin(async move {
                            finish_runtime
                                .finish_reply_event_hold(
                                    hold_id,
                                    committed.then_some(resolved_event),
                                )
                                .await
                        })
                    }),
                }),
            )?
        };
        let flush_res = connection.await_response_flushed(rx).await;
        self.clear_wire_id_generation_if_current(scope, &wire_key, generation);
        flush_res.map_err(|err| match err {
            AcpProtocolError::InvalidMessage { ref message } if message == "superseded_request" => {
                CursorRuntimeError::PendingRequestNotFound {
                    request_id: request_id.to_owned(),
                }
            }
            other => CursorRuntimeError::Protocol(other),
        })?;
        Ok(())
    }

    pub async fn respond_to_user_input(
        &self,
        request_id: &str,
        answers: Value,
    ) -> Result<(), CursorRuntimeError> {
        self.respond_to_user_input_internal(request_id, answers, None)
            .await
    }

    pub async fn respond_to_user_input_with_disposition(
        &self,
        request_id: &str,
        answers: Value,
        disposition: crate::provider::UserInputResponseDisposition,
    ) -> Result<(), CursorRuntimeError> {
        self.respond_to_user_input_internal(request_id, answers, Some(disposition))
            .await
    }

    async fn respond_to_user_input_internal(
        &self,
        request_id: &str,
        answers: Value,
        disposition: Option<crate::provider::UserInputResponseDisposition>,
    ) -> Result<(), CursorRuntimeError> {
        let (pending, _in_flight_guard) = {
            let mut pending_map = self.inner.pending_requests.lock().await;
            let mut answering = self
                .inner
                .answering_requests
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if answering.contains(request_id) {
                return Err(CursorRuntimeError::ResponseInFlight {
                    request_id: request_id.to_owned(),
                });
            }
            let pending = pending_map.remove(request_id).ok_or_else(|| {
                CursorRuntimeError::PendingRequestNotFound {
                    request_id: request_id.to_owned(),
                }
            })?;
            answering.insert(request_id.to_owned());
            (
                pending,
                CursorInFlightRequestGuard {
                    inner: Arc::clone(&self.inner),
                    request_id: request_id.to_owned(),
                },
            )
        };
        let answers =
            if disposition == Some(crate::provider::UserInputResponseDisposition::Cancelled) {
                json!({})
            } else {
                answers
            };
        let is_cancelled =
            disposition == Some(crate::provider::UserInputResponseDisposition::Cancelled);
        let skip_all = !is_cancelled
            && disposition.is_some_and(|disp| {
                disp.is_skip_or_cancel()
                    && !crate::provider::has_non_empty_user_input_answer(&answers)
            });
        // Resolve human-readable label for receipts, and provider option ID for Cursor's wire
        // `selectedOptionIds` payload (`cursor/ask_question` expects option IDs when present).
        let resolve_cursor_label = |question_id: &str, raw: &str| -> String {
            let trimmed = raw.trim();
            if let Some(options) = pending.option_mappings.get(question_id)
                && let Some((_, label)) = options
                    .iter()
                    .find(|(id, label)| label == trimmed || id.as_deref() == Some(trimmed))
            {
                return label.clone();
            }
            raw.to_owned()
        };
        let resolve_cursor_option_id = |question_id: &str, raw: &str| -> String {
            let trimmed = raw.trim();
            if let Some(options) = pending.option_mappings.get(question_id)
                && let Some((id, label)) = options
                    .iter()
                    .find(|(id, label)| label == trimmed || id.as_deref() == Some(trimmed))
            {
                return id.clone().unwrap_or_else(|| label.clone());
            }
            raw.to_owned()
        };
        let (response, recorded_answers) = if pending.kind == PendingRequestKind::CursorQuestion {
            if is_cancelled {
                (json!({ "outcome": { "outcome": "cancelled" } }), json!({}))
            } else if skip_all {
                (json!({ "outcome": { "outcome": "skipped" } }), json!({}))
            } else {
                let mut recorded_map = serde_json::Map::new();
                let mut wire_answers = Vec::new();
                for (key, value) in answers.as_object().cloned().unwrap_or_default() {
                    match value {
                        Value::String(string) if !string.trim().is_empty() => {
                            let label = resolve_cursor_label(&key, &string);
                            let option_id = resolve_cursor_option_id(&key, &string);
                            recorded_map.insert(key.clone(), Value::String(label));
                            wire_answers.push(json!({
                                "questionId": key,
                                "selectedOptionIds": [option_id],
                            }));
                        }
                        Value::Array(array) => {
                            let mut labels = Vec::new();
                            let mut option_ids = Vec::new();
                            for item in array {
                                if let Value::String(text) = item
                                    && !text.trim().is_empty()
                                {
                                    labels.push(Value::String(resolve_cursor_label(&key, &text)));
                                    option_ids
                                        .push(Value::String(resolve_cursor_option_id(&key, &text)));
                                }
                            }
                            if !labels.is_empty() {
                                recorded_map.insert(key.clone(), Value::Array(labels));
                                wire_answers.push(json!({
                                    "questionId": key,
                                    "selectedOptionIds": option_ids,
                                }));
                            }
                        }
                        _ => {}
                    }
                }
                (
                    json!({
                        "outcome": {
                            "outcome": "answered",
                            "answers": wire_answers,
                        }
                    }),
                    Value::Object(recorded_map),
                )
            }
        } else if is_cancelled {
            (json!({ "outcome": "cancelled" }), json!({}))
        } else if skip_all {
            (json!({ "outcome": "skipped" }), json!({}))
        } else {
            let mut normalized = serde_json::Map::new();
            let answer_map = answers.as_object().cloned().unwrap_or_default();
            for (key, value) in answer_map {
                let values = match value {
                    Value::String(string) if !string.trim().is_empty() => {
                        vec![Value::String(string)]
                    }
                    Value::Array(array) => array
                        .into_iter()
                        .filter(|entry| entry.as_str().is_none_or(|text| !text.trim().is_empty()))
                        .collect(),
                    _ => Vec::new(),
                };
                normalized.insert(key, Value::Array(values));
            }
            if disposition.is_some() {
                for question in &pending.questions {
                    if let Some(key) = question
                        .get("id")
                        .or_else(|| question.get("question"))
                        .and_then(Value::as_str)
                        .filter(|value| !value.is_empty())
                    {
                        normalized
                            .entry(key.to_owned())
                            .or_insert_with(|| Value::Array(Vec::new()));
                    }
                }
            }
            (
                json!({
                    "outcome": "accepted",
                    "answers": normalized,
                }),
                answers,
            )
        };
        let connection = self.inner.connection.lock().await.clone();
        #[cfg(test)]
        {
            let hook = self
                .inner
                .before_reply_enqueue
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take();
            if let Some((entered, release)) = hook {
                entered.notify_one();
                release.notified().await;
            }
        }
        let wire_key = pending.wire_id.to_string();
        let scope = pending.scope;
        let generation = pending.generation;
        let resolved_payload = match disposition {
            Some(disp) => crate::provider::build_user_input_resolved_payload(
                recorded_answers,
                disp,
                &pending.questions,
            ),
            None => json!({ "answers": recorded_answers }),
        };
        let resolved_event = CursorRuntimeEvent {
            event_id: String::new(),
            provider: PROVIDER.to_owned(),
            created_at: FIXED_EVENT_TIME.to_owned(),
            event_type: "user-input.resolved".to_owned(),
            thread_id: self.inner.options.thread_id.clone(),
            turn_id: pending.turn_id.clone(),
            item_id: None,
            request_id: Some(request_id.to_owned()),
            payload: resolved_payload,
        };
        let begin_runtime = self.clone();
        let finish_runtime = self.clone();
        let rx = {
            let _pending_lock = self.inner.pending_requests.lock().await;
            let current_gen = self
                .inner
                .wire_id_generations
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .get(&(scope, wire_key.clone()))
                .map(|(generation, _, _)| *generation);
            if current_gen != Some(generation) || pending.cancel_token.is_cancelled() {
                return Err(CursorRuntimeError::PendingRequestNotFound {
                    request_id: request_id.to_owned(),
                });
            }
            let begin_connection = connection.clone();
            let hold_id = self.next_reply_hold_id();
            connection.enqueue_response_cancellable_with_hook(
                pending.wire_id,
                response,
                Some(pending.cancel_token.clone()),
                Some(crate::provider::cursor::acp::AcpReplyPublishHook {
                    begin: Box::new(move || {
                        begin_runtime.begin_reply_event_hold(hold_id, begin_connection);
                    }),
                    finish: Box::new(move |committed| {
                        Box::pin(async move {
                            finish_runtime
                                .finish_reply_event_hold(
                                    hold_id,
                                    committed.then_some(resolved_event),
                                )
                                .await
                        })
                    }),
                }),
            )?
        };
        let flush_res = connection.await_response_flushed(rx).await;
        self.clear_wire_id_generation_if_current(scope, &wire_key, generation);
        flush_res.map_err(|err| match err {
            AcpProtocolError::InvalidMessage { ref message } if message == "superseded_request" => {
                CursorRuntimeError::PendingRequestNotFound {
                    request_id: request_id.to_owned(),
                }
            }
            other => CursorRuntimeError::Protocol(other),
        })?;
        Ok(())
    }

    pub async fn next_event(&self) -> Option<CursorRuntimeEvent> {
        self.inner.events_rx.lock().await.recv().await
    }

    pub async fn collect_events(&self, expected: usize) -> Vec<CursorRuntimeEventStableView> {
        let mut events = Vec::with_capacity(expected);
        while events.len() < expected {
            let Some(event) = self.next_event().await else {
                break;
            };
            events.push(event.stable_view());
        }
        events
    }

    fn attach_incoming(
        &self,
        connection: AcpJsonRpcConnection,
        mut incoming: mpsc::Receiver<IncomingEvent>,
    ) {
        let runtime = self.clone();
        let request_scope = RequestScope::new();
        let task = tokio::spawn(async move {
            while let Some(event) = incoming.recv().await {
                let is_closed = matches!(event, IncomingEvent::Closed { .. });
                runtime
                    .handle_incoming(connection.clone(), request_scope, event)
                    .await;
                if is_closed {
                    break;
                }
            }
        });
        tokio::spawn({
            let inner = self.inner.clone();
            async move {
                if let Some(previous) = inner.task.lock().await.replace(task) {
                    previous.abort();
                }
            }
        });
    }

    async fn handle_incoming(
        &self,
        connection: AcpJsonRpcConnection,
        request_scope: RequestScope,
        event: IncomingEvent,
    ) {
        // The one gate for a stopped turn's late messages, before any handler runs: none is
        // projected, none opens an approval or question, none is approved. Held across the
        // handler, so a stop cannot land between this check and a request being recorded.
        let ignored = self.inner.ignore_turn_output.lock().await;
        // A retired process's messages are late too: it is being stopped.
        let late = self.is_retired()
            || match ignored.as_deref() {
                Some(ignored) => {
                    let active = self.inner.active_turn_id.lock().await;
                    active.is_none() || active.as_deref() == Some(ignored)
                }
                None => false,
            };
        match event {
            IncomingEvent::Notification { .. } if late => {
                tracing::debug!(
                    provider = PROVIDER,
                    "dropped a stopped turn's late notification"
                );
            }
            IncomingEvent::Request {
                wire_id, method, ..
            } if late => {
                let wire_key = wire_id.to_string();
                let active_turn = self.inner.active_turn_id.lock().await.clone();
                // Advance the wire-ID generation first so any earlier still-queued reply/cancel on
                // a reused wire ID cancels before byte 0 and cannot flush alongside this refusal
                // (#451, #456).
                let (generation, cancel_token) = self
                    .advance_wire_id_generation(request_scope, &wire_id, active_turn)
                    .await;
                match enqueue_late_request_refusal(&connection, wire_id, &method, cancel_token) {
                    Ok(rx) => {
                        self.spawn_wire_id_generation_cleanup(
                            request_scope,
                            wire_key,
                            generation,
                            rx,
                        );
                    }
                    Err(error) => {
                        self.clear_wire_id_generation_if_current(
                            request_scope,
                            &wire_key,
                            generation,
                        );
                        tracing::warn!(
                            provider = PROVIDER,
                            %error,
                            "could not refuse a late request"
                        );
                    }
                }
            }
            IncomingEvent::Notification { method, params } => {
                self.note_activity().await;
                self.handle_notification(method, params).await;
            }
            IncomingEvent::Request {
                correlation_id,
                wire_id,
                method,
                params,
            } => {
                self.note_activity().await;
                if let Err(error) = self
                    .handle_request(
                        connection,
                        request_scope,
                        correlation_id,
                        wire_id,
                        method,
                        params,
                    )
                    .await
                {
                    self.emit(
                        "runtime.error",
                        None,
                        None,
                        json!({ "message": error.to_string() }),
                    )
                    .await;
                }
            }
            IncomingEvent::Stderr { message } => {
                self.emit("runtime.warning", None, None, json!({ "message": message }))
                    .await;
            }
            IncomingEvent::SkippedOversizedNotification { .. } if late => {
                tracing::debug!(
                    provider = PROVIDER,
                    "dropped a stopped turn's late oversized notification"
                );
            }
            IncomingEvent::SkippedOversizedNotification {
                session_id,
                session_update,
                tool_call_id,
                bytes_seen: _,
            } => {
                let Some(current_session_id) = self.inner.provider_session_id.lock().await.clone()
                else {
                    return;
                };
                if let Some(ref event_session_id) = session_id
                    && event_session_id != &current_session_id
                {
                    return;
                }
                let Some(active_turn_id) = self.inner.active_turn_id.lock().await.clone() else {
                    return;
                };
                self.note_activity().await;
                {
                    let mut settlements = lock(&self.inner.tool_settlements);
                    let entry = settlements
                        .entry((current_session_id, active_turn_id.clone()))
                        .or_default();
                    if let Some(ref tc_id) = tool_call_id {
                        entry.skipped_tool_ids.insert(tc_id.clone());
                    } else if matches!(
                        session_update.as_deref(),
                        None | Some("tool_call" | "tool_call_update")
                    ) {
                        entry.skipped_unknown_tool = true;
                    }
                }
                let mut payload = json!({ "message": OVERSIZED_UPDATE_SKIPPED_WARNING });
                if let Some(tc_id) = tool_call_id {
                    payload["toolCallId"] = json!(tc_id);
                }
                self.emit("runtime.warning", Some(active_turn_id), None, payload)
                    .await;
            }
            IncomingEvent::Closed { reason, cause } => {
                let error = AcpProtocolError::Closed {
                    reason: reason.clone(),
                    cause,
                };
                let error_reason = acp_error_reason(&error);
                let exit_reason = if error.is_line_too_long() {
                    LINE_TOO_LONG_FAILURE_MESSAGE.to_owned()
                } else {
                    reason
                };
                self.emit(
                    "session.exited",
                    None,
                    None,
                    json!({
                        "reason": exit_reason,
                        "errorReason": error_reason,
                    }),
                )
                .await;
            }
            IncomingEvent::Barrier(reached) => {
                let _ = reached.send(());
            }
            IncomingEvent::ResponseObserved { .. } => {}
        }
    }

    async fn handle_notification(&self, method: String, params: Value) {
        if method == "cursor/update_todos" {
            let entries = params
                .get("todos")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|todo| {
                    let step = todo
                        .get("content")
                        .or_else(|| todo.get("title"))
                        .and_then(Value::as_str)?
                        .trim();
                    if step.is_empty() {
                        return None;
                    }
                    let status = match todo.get("status").and_then(Value::as_str) {
                        Some("completed") => "completed",
                        Some("in_progress" | "inProgress") => "inProgress",
                        _ => "pending",
                    };
                    Some(json!({ "step": step, "status": status }))
                })
                .collect::<Vec<_>>();
            self.emit(
                "turn.plan.updated",
                self.inner.active_turn_id.lock().await.clone(),
                None,
                json!({ "entries": entries }),
            )
            .await;
            return;
        }
        if method != "session/update" {
            tracing::debug!(
                provider = PROVIDER,
                %method,
                "dropped an unhandled ACP notification"
            );
            return;
        }
        let turn_id = self.inner.active_turn_id.lock().await.clone();
        match params
            .get("update")
            .and_then(|value| value.get("sessionUpdate"))
            .and_then(Value::as_str)
        {
            Some("tool_call") | Some("tool_call_update") => {
                let update = params.get("update").cloned().unwrap_or(Value::Null);
                let tool_call_id = update
                    .get("toolCallId")
                    .and_then(Value::as_str)
                    .unwrap_or("tool-call");
                let detail = update
                    .get("rawInput")
                    .and_then(|value| value.get("command"))
                    .and_then(Value::as_array)
                    .map(|command| {
                        command
                            .iter()
                            .filter_map(Value::as_str)
                            .collect::<Vec<_>>()
                            .join(" ")
                    })
                    .filter(|detail| !detail.is_empty())
                    .or_else(|| {
                        update
                            .get("title")
                            .and_then(Value::as_str)
                            .map(str::to_owned)
                    })
                    .unwrap_or_default();
                let status = update
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("pending");
                // Only a call Cursor reports running pauses the silence clock; a pending,
                // finished or unknown status does not. An update without a status leaves it.
                let reported = update.get("status").and_then(Value::as_str).or_else(|| {
                    (update.get("sessionUpdate").and_then(Value::as_str) == Some("tool_call"))
                        .then_some("pending")
                });
                {
                    let mut open = lock(&self.inner.open_tool_calls);
                    match reported {
                        Some("in_progress") => {
                            open.insert(tool_call_id.to_owned());
                        }
                        Some(_) => {
                            open.remove(tool_call_id);
                        }
                        None => {}
                    }
                }
                let (event_type, projected_status) = match status {
                    "completed" => ("item.completed", "completed"),
                    "failed" => ("item.completed", "failed"),
                    _ => ("item.updated", "inProgress"),
                };
                if let Some(ref active_turn) = turn_id
                    && let Some(sid) = self.inner.provider_session_id.lock().await.clone()
                {
                    let mut settlements = lock(&self.inner.tool_settlements);
                    let key = (sid, active_turn.clone());
                    if event_type == "item.completed" {
                        if let Some(settlement) = settlements.get_mut(&key) {
                            settlement.open_items.remove(tool_call_id);
                            settlement.skipped_tool_ids.remove(tool_call_id);
                        }
                    } else {
                        let settlement = settlements.entry(key).or_default();
                        let resolved_detail = if detail.is_empty() {
                            settlement
                                .open_items
                                .get(tool_call_id)
                                .map(|existing| existing.detail.clone())
                                .unwrap_or_default()
                        } else {
                            detail.clone()
                        };
                        settlement.open_items.insert(
                            tool_call_id.to_owned(),
                            OpenToolItem {
                                item_type: "command_execution",
                                detail: resolved_detail,
                            },
                        );
                    }
                }
                self.emit(
                    event_type,
                    turn_id.clone(),
                    None,
                    json!({
                        "itemType": "command_execution",
                        "itemId": tool_call_id,
                        "status": projected_status,
                        "detail": detail,
                    }),
                )
                .await;
            }
            Some("agent_message_chunk") => {
                let delta = params
                    .get("update")
                    .and_then(|value| value.get("content"))
                    .and_then(|value| value.get("text"))
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                self.emit(
                    "content.delta",
                    turn_id,
                    None,
                    json!({
                        "streamKind": "assistant_text",
                        "delta": delta,
                    }),
                )
                .await;
            }
            Some("plan") => {
                self.emit(
                    "turn.plan.updated",
                    turn_id,
                    None,
                    json!({
                        "entries": params.get("update").and_then(|value| value.get("entries")).cloned().unwrap_or(Value::Array(Vec::new())),
                    }),
                )
                .await;
            }
            unhandled => {
                // The last silent drop in the ACP path: unhandled
                // `sessionUpdate` variants. Variant name only — the update body
                // carries conversation content.
                tracing::debug!(
                    provider = PROVIDER,
                    session_update = unhandled.unwrap_or("<absent>"),
                    "dropped an unhandled ACP session update"
                );
            }
        }
    }

    async fn should_auto_decline_code_review(&self) -> bool {
        if !self.inner.code_review {
            return false;
        }
        let is_full_access = self.inner.runtime_mode.lock().await.as_str() == "full-access";
        if !is_full_access {
            return false;
        }
        self.inner.interaction_mode.lock().await.as_str() != "plan"
    }

    fn clear_wire_id_generation_if_current(
        &self,
        request_scope: RequestScope,
        wire_key: &str,
        expected_gen: u64,
    ) {
        let mut gens = self
            .inner
            .wire_id_generations
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let key = (request_scope, wire_key.to_owned());
        if gens
            .get(&key)
            .is_some_and(|(gen_id, _, _)| *gen_id == expected_gen)
            && let Some((_, token, _)) = gens.remove(&key)
        {
            token.cancel();
        }
    }

    fn spawn_wire_id_generation_cleanup(
        &self,
        request_scope: RequestScope,
        wire_key: String,
        generation: u64,
        rx: tokio::sync::oneshot::Receiver<Result<(), super::acp::AcpRequestWriteFailure>>,
    ) {
        let runtime = self.clone();
        tokio::spawn(async move {
            let _ = rx.await;
            runtime.clear_wire_id_generation_if_current(request_scope, &wire_key, generation);
        });
    }

    /// Retires any prior pending handle, emits an expiry event for its public ID so its UI card
    /// closes cleanly, AND cancels any already-queued writer frame for `(request_scope, wire_id)`
    /// before processing any new incoming server request (including auto-approved or auto-declined
    /// requests) (#451, #456).
    async fn advance_wire_id_generation(
        &self,
        request_scope: RequestScope,
        wire_id: &Value,
        turn_id: Option<String>,
    ) -> (u64, tokio_util::sync::CancellationToken) {
        let retired = {
            let mut pending = self.inner.pending_requests.lock().await;
            let retired_ids = pending
                .iter()
                .filter(|(_, entry)| entry.scope == request_scope && entry.wire_id == *wire_id)
                .map(|(id, _)| id.clone())
                .collect::<Vec<_>>();
            retired_ids
                .into_iter()
                .filter_map(|id| pending.remove(&id).map(|entry| (id, entry)))
                .collect::<Vec<_>>()
        };
        let (next_gen, token) = {
            let mut gens = self
                .inner
                .wire_id_generations
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let key = (request_scope, wire_id.to_string());
            if let Some((_, prev_token, _)) = gens.get(&key) {
                prev_token.cancel();
            }
            let next_gen = self
                .inner
                .next_wire_id_generation
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let token = tokio_util::sync::CancellationToken::new();
            gens.insert(key, (next_gen, token.clone(), turn_id));
            (next_gen, token)
        };
        for (old_request_id, old_entry) in retired {
            match old_entry.kind {
                PendingRequestKind::Permission => {
                    self.emit(
                        "request.resolved",
                        old_entry.turn_id,
                        Some(old_request_id),
                        json!({
                            "requestType": "exec_command_approval",
                            "decision": "expired",
                        }),
                    )
                    .await;
                }
                PendingRequestKind::CursorQuestion | PendingRequestKind::UserInput => {
                    self.emit(
                        "user-input.expired",
                        old_entry.turn_id,
                        Some(old_request_id),
                        json!({}),
                    )
                    .await;
                }
            }
        }
        (next_gen, token)
    }

    async fn handle_request(
        &self,
        connection: AcpJsonRpcConnection,
        request_scope: RequestScope,
        correlation_id: String,
        wire_id: Value,
        method: String,
        params: Value,
    ) -> Result<(), CursorRuntimeError> {
        let wire_key = wire_id.to_string();
        let active_turn = self.inner.active_turn_id.lock().await.clone();
        let (generation, cancel_token) = self
            .advance_wire_id_generation(request_scope, &wire_id, active_turn)
            .await;
        match method.as_str() {
            "cursor/ask_question" => {
                if self.should_auto_decline_code_review().await {
                    let rx = connection.enqueue_response_cancellable(
                        wire_id,
                        json!({ "outcome": { "outcome": "cancelled" } }),
                        Some(cancel_token),
                    )?;
                    self.spawn_wire_id_generation_cleanup(request_scope, wire_key, generation, rx);
                    return Ok(());
                }
                let request_id = request_scope.next_user_input_id(&correlation_id);
                let turn_id = self.inner.active_turn_id.lock().await.clone();
                let mut option_mappings = HashMap::new();
                let questions = params
                    .get("questions")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default()
                    .into_iter()
                    .map(|question| {
                        let question_id = question
                            .get("id")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_owned();
                        let mut mapped_options = Vec::new();
                        let options = question
                            .get("options")
                            .and_then(Value::as_array)
                            .cloned()
                            .unwrap_or_default()
                            .into_iter()
                            .map(|option| {
                                let label = option
                                    .get("label")
                                    .and_then(Value::as_str)
                                    .unwrap_or_default();
                                let description = option
                                    .get("description")
                                    .and_then(Value::as_str)
                                    .map(str::trim)
                                    .filter(|value| !value.is_empty())
                                    .unwrap_or(label);
                                let option_id = option
                                    .get("id")
                                    .and_then(Value::as_str)
                                    .map(str::trim)
                                    .filter(|value| !value.is_empty())
                                    .map(str::to_owned);
                                mapped_options.push((option_id, label.to_owned()));
                                json!({ "label": label, "description": description })
                            })
                            .collect::<Vec<_>>();
                        if !question_id.is_empty() && !mapped_options.is_empty() {
                            option_mappings.insert(question_id.clone(), mapped_options);
                        }
                        json!({
                            "id": question.get("id").cloned().unwrap_or(Value::String(String::new())),
                            "header": question
                                .get("header")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|value| !value.is_empty())
                                .unwrap_or("Question"),
                            "question": question.get("prompt").cloned().unwrap_or(Value::String(String::new())),
                            "multiSelect": question.get("allowMultiple").and_then(Value::as_bool).unwrap_or(false),
                            "options": options,
                        })
                    })
                    .collect::<Vec<_>>();
                {
                    let mut pending = self.inner.pending_requests.lock().await;
                    pending.insert(
                        request_id.clone(),
                        PendingRequest {
                            scope: request_scope,
                            wire_id,
                            generation,
                            cancel_token,
                            turn_id: turn_id.clone(),
                            accept_option_id: None,
                            accept_for_session_option_id: None,
                            reject_option_id: None,
                            kind: PendingRequestKind::CursorQuestion,
                            questions: questions.clone(),
                            option_mappings,
                        },
                    );
                }
                self.emit(
                    "user-input.requested",
                    turn_id,
                    Some(request_id),
                    json!({ "questions": questions }),
                )
                .await;
                Ok(())
            }
            "cursor/create_plan" => {
                let turn_id = self.inner.active_turn_id.lock().await.clone();
                let plan = params
                    .get("plan")
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                    .unwrap_or("# Plan\n\n(Cursor did not supply plan text.)");
                self.emit(
                    "turn.proposed.completed",
                    turn_id,
                    None,
                    json!({ "planMarkdown": plan }),
                )
                .await;
                let rx = connection.enqueue_response_cancellable(
                    wire_id,
                    json!({ "accepted": true }),
                    Some(cancel_token),
                )?;
                self.spawn_wire_id_generation_cleanup(request_scope, wire_key, generation, rx);
                Ok(())
            }
            "session/request_permission" => {
                let request_id = request_scope.next_approval_id(&correlation_id);
                let turn_id = self.inner.active_turn_id.lock().await.clone();
                let options = params
                    .get("options")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                if self.inner.runtime_mode.lock().await.as_str() == "full-access"
                    && let Some(option_id) =
                        crate::provider::acp_mode::auto_approved_option_id(&options)
                {
                    let rx = connection.enqueue_response_cancellable(
                        wire_id,
                        json!({
                            "outcome": {
                                "outcome": "selected",
                                "optionId": option_id,
                            }
                        }),
                        Some(cancel_token),
                    )?;
                    self.spawn_wire_id_generation_cleanup(request_scope, wire_key, generation, rx);
                    return Ok(());
                }
                if self.should_auto_decline_code_review().await {
                    let rx = connection.enqueue_response_cancellable(
                        wire_id,
                        json!({ "outcome": { "outcome": "cancelled" } }),
                        Some(cancel_token),
                    )?;
                    self.spawn_wire_id_generation_cleanup(request_scope, wire_key, generation, rx);
                    return Ok(());
                }
                {
                    let mut pending = self.inner.pending_requests.lock().await;
                    pending.insert(
                        request_id.clone(),
                        PendingRequest {
                            scope: request_scope,
                            wire_id,
                            generation,
                            cancel_token,
                            turn_id: turn_id.clone(),
                            accept_option_id: find_option_id(&options, "allow_once"),
                            accept_for_session_option_id: find_option_id(&options, "allow_always"),
                            reject_option_id: find_option_id(&options, "reject_once"),
                            kind: PendingRequestKind::Permission,
                            questions: Vec::new(),
                            option_mappings: HashMap::new(),
                        },
                    );
                }
                let detail = params
                    .get("toolCall")
                    .and_then(|value| value.get("title"))
                    .and_then(Value::as_str)
                    .map(|value| value.trim_matches('`').to_owned())
                    .unwrap_or_default();
                self.emit(
                    "request.opened",
                    turn_id,
                    Some(request_id),
                    json!({
                        "requestType": "exec_command_approval",
                        "detail": detail,
                    }),
                )
                .await;
                Ok(())
            }
            "_x.ai/ask_user_question" | "x.ai/ask_user_question" => {
                if self.should_auto_decline_code_review().await {
                    let rx = connection.enqueue_response_cancellable(
                        wire_id,
                        json!({ "outcome": "cancelled" }),
                        Some(cancel_token),
                    )?;
                    self.spawn_wire_id_generation_cleanup(request_scope, wire_key, generation, rx);
                    return Ok(());
                }
                let request_id = request_scope.next_user_input_id(&correlation_id);
                let turn_id = self.inner.active_turn_id.lock().await.clone();
                let questions = params
                    .get("params")
                    .and_then(|value| value.get("questions"))
                    .or_else(|| params.get("questions"))
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let normalized_questions = questions
                    .into_iter()
                    .map(|question| {
                        json!({
                            "id": question.get("id").cloned().unwrap_or_else(|| question.get("question").cloned().unwrap_or(Value::String(String::new()))),
                            "header": question.get("question").cloned().unwrap_or(Value::String(String::new())),
                            "question": question.get("question").cloned().unwrap_or(Value::String(String::new())),
                            "options": question.get("options").cloned().unwrap_or(Value::Array(Vec::new())),
                        })
                    })
                    .collect::<Vec<_>>();
                {
                    let mut pending = self.inner.pending_requests.lock().await;
                    pending.insert(
                        request_id.clone(),
                        PendingRequest {
                            scope: request_scope,
                            wire_id,
                            generation,
                            cancel_token,
                            turn_id: turn_id.clone(),
                            accept_option_id: None,
                            accept_for_session_option_id: None,
                            reject_option_id: None,
                            kind: PendingRequestKind::UserInput,
                            questions: normalized_questions.clone(),
                            option_mappings: HashMap::new(),
                        },
                    );
                }
                self.emit(
                    "user-input.requested",
                    turn_id,
                    Some(request_id),
                    json!({
                        "questions": normalized_questions,
                    }),
                )
                .await;
                Ok(())
            }
            _ => {
                let rx = connection.enqueue_response_error_cancellable(
                    wire_id,
                    JsonRpcErrorShape {
                        code: -32601,
                        message: format!("Method not found: {method}"),
                        data: None,
                    },
                    Some(cancel_token),
                )?;
                self.spawn_wire_id_generation_cleanup(request_scope, wire_key, generation, rx);
                Ok(())
            }
        }
    }

    fn next_reply_hold_id(&self) -> u64 {
        self.inner
            .next_reply_hold_id
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    }

    fn begin_reply_event_hold(&self, hold_id: u64, connection: AcpJsonRpcConnection) {
        let mut hold = lock(&self.inner.reply_event_hold);
        if hold.is_none() {
            *hold = Some(CursorReplyEventHold {
                hold_id,
                connection,
                resolved: None,
                events: Vec::new(),
                buffered_bytes: 0,
            });
        }
    }

    async fn finish_reply_event_hold(
        &self,
        hold_id: u64,
        resolved: Option<CursorRuntimeEvent>,
    ) -> bool {
        // Arbitrate with overflow synchronously before awaiting `event_counter`: if the hold is
        // still owned by this writer, attach `resolved` inside it so even if a concurrent
        // overflow drains the hold first, `resolved` still publishes strictly before buffered
        // peer output. If overflow already retired the hold and scheduled close, return `false`
        // so the writer reports indeterminate delivery instead of a silent `Ok(())` (#451, #456).
        let still_owned = {
            let mut hold = lock(&self.inner.reply_event_hold);
            if let Some(active_hold) = hold.as_mut()
                && active_hold.hold_id == hold_id
            {
                active_hold.resolved = resolved;
                true
            } else {
                false
            }
        };
        if !still_owned {
            return false;
        }
        let mut counter = self.inner.event_counter.lock().await;
        let taken = {
            let mut hold = lock(&self.inner.reply_event_hold);
            if hold.as_ref().is_some_and(|entry| entry.hold_id == hold_id) {
                hold.take()
            } else {
                None
            }
        };
        let Some(entry) = taken else {
            // Overflow took our hold AFTER we attached `entry.resolved` and already published it
            // strictly before buffered events.
            return true;
        };
        if let Some(mut event) = entry.resolved {
            *counter += 1;
            event.event_id = format!("evt-{}", *counter);
            let _ = self.inner.events_tx.send(event);
        }
        for mut event in entry.events {
            *counter += 1;
            event.event_id = format!("evt-{}", *counter);
            let _ = self.inner.events_tx.send(event);
        }
        true
    }

    async fn emit(
        &self,
        event_type: &str,
        turn_id: Option<String>,
        request_id: Option<String>,
        payload: Value,
    ) {
        let mut counter = self.inner.event_counter.lock().await;
        let mut event = CursorRuntimeEvent {
            event_id: String::new(),
            provider: PROVIDER.to_owned(),
            created_at: FIXED_EVENT_TIME.to_owned(),
            event_type: event_type.to_owned(),
            thread_id: self.inner.options.thread_id.clone(),
            turn_id,
            item_id: None,
            request_id,
            payload,
        };
        let overflow = {
            let mut hold = lock(&self.inner.reply_event_hold);
            if let Some(active_hold) = hold.as_mut() {
                let event_bytes = cursor_event_approx_bytes(&event);
                if active_hold.buffered_bytes.saturating_add(event_bytes)
                    <= MAX_CURSOR_REPLY_EVENT_HOLD_BYTES
                {
                    active_hold.buffered_bytes =
                        active_hold.buffered_bytes.saturating_add(event_bytes);
                    active_hold.events.push(event);
                    return;
                }
                hold.take()
            } else {
                None
            }
        };
        if let Some(stalled) = overflow {
            let connection = stalled.connection;
            tokio::spawn(async move {
                connection
                    .close_with_reason(
                        "ACP reply flush stalled beyond reply event hold buffer budget".to_owned(),
                    )
                    .await;
            });
            if let Some(mut resolved_event) = stalled.resolved {
                *counter += 1;
                resolved_event.event_id = format!("evt-{}", *counter);
                let _ = self.inner.events_tx.send(resolved_event);
            }
            for mut buffered_event in stalled.events {
                *counter += 1;
                buffered_event.event_id = format!("evt-{}", *counter);
                let _ = self.inner.events_tx.send(buffered_event);
            }
        }
        *counter += 1;
        event.event_id = format!("evt-{}", *counter);
        let _ = self.inner.events_tx.send(event);
    }

    async fn provider_session_id(&self) -> Result<String, CursorRuntimeError> {
        self.inner
            .provider_session_id
            .lock()
            .await
            .clone()
            .ok_or(CursorRuntimeError::MissingProviderSessionId)
    }
}

const MAX_CURSOR_REPLY_EVENT_HOLD_BYTES: usize = 8 * 1024 * 1024;

struct CursorReplyEventHold {
    hold_id: u64,
    connection: AcpJsonRpcConnection,
    resolved: Option<CursorRuntimeEvent>,
    events: Vec<CursorRuntimeEvent>,
    buffered_bytes: usize,
}

fn cursor_event_approx_bytes(event: &CursorRuntimeEvent) -> usize {
    128usize
        .saturating_add(event.event_type.len())
        .saturating_add(event.thread_id.len())
        .saturating_add(event.turn_id.as_ref().map_or(0, String::len))
        .saturating_add(event.item_id.as_ref().map_or(0, String::len))
        .saturating_add(event.request_id.as_ref().map_or(0, String::len))
        .saturating_add(json_value_approx_bytes(&event.payload))
}

fn json_value_approx_bytes(value: &Value) -> usize {
    let mut total = 0usize;
    let mut stack = vec![value];
    while let Some(current) = stack.pop() {
        total = total.saturating_add(32);
        match current {
            Value::Null | Value::Bool(_) | Value::Number(_) => {}
            Value::String(text) => total = total.saturating_add(text.len()),
            Value::Array(items) => {
                for item in items {
                    stack.push(item);
                }
            }
            Value::Object(map) => {
                for (key, item) in map {
                    total = total.saturating_add(key.len().saturating_add(24));
                    stack.push(item);
                }
            }
        }
    }
    total
}

fn lock<T>(mutex: &std::sync::Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// The notice a running Cursor turn shows after the silence timeout without an update.
fn silence_message(timeout: Duration) -> String {
    let quiet = match timeout.as_secs() {
        seconds if seconds >= 120 => format!("{} minutes", seconds / 60),
        seconds => format!("{seconds} seconds"),
    };
    format!(
        "Cursor has sent nothing for {quiet}. It may be waiting for you to sign in to Cursor in \
         your browser, or one of its MCP servers may not be responding; otherwise stop the turn if \
         it seems stuck."
    )
}

/// A stopped turn's late request gets the refusal a cancel gives, never an approval: a
/// permission or question is `cancelled` and a plan is not accepted.
fn enqueue_late_request_refusal(
    connection: &AcpJsonRpcConnection,
    wire_id: Value,
    method: &str,
    cancel_token: tokio_util::sync::CancellationToken,
) -> Result<
    tokio::sync::oneshot::Receiver<Result<(), super::acp::AcpRequestWriteFailure>>,
    AcpProtocolError,
> {
    let refusal = match method {
        "session/request_permission" | "cursor/ask_question" => {
            json!({ "outcome": { "outcome": "cancelled" } })
        }
        "_x.ai/ask_user_question" | "x.ai/ask_user_question" => {
            json!({ "outcome": "cancelled" })
        }
        "cursor/create_plan" => json!({ "accepted": false }),
        _ => {
            return connection.enqueue_response_error_cancellable(
                wire_id,
                JsonRpcErrorShape {
                    code: -32601,
                    message: format!("Method not found: {method}"),
                    data: None,
                },
                Some(cancel_token),
            );
        }
    };
    connection.enqueue_response_cancellable(wire_id, refusal, Some(cancel_token))
}

fn find_option_id(options: &[Value], kind: &str) -> Option<String> {
    options.iter().find_map(|option| {
        (option.get("kind").and_then(Value::as_str) == Some(kind))
            .then(|| {
                option
                    .get("optionId")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
            .flatten()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::cursor::{AcpConnectionConfig, AcpJsonRpcConnection};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream, Lines, duplex};
    use tokio::time::{Duration, timeout};

    fn delivery_runtime(
        provider_session_id: Option<&str>,
    ) -> (
        CursorSessionRuntime,
        Lines<BufReader<DuplexStream>>,
        DuplexStream,
    ) {
        runtime_with_model(provider_session_id, "default")
    }

    fn runtime_with_model(
        provider_session_id: Option<&str>,
        model: &str,
    ) -> (
        CursorSessionRuntime,
        Lines<BufReader<DuplexStream>>,
        DuplexStream,
    ) {
        let (stdout, stdout_peer) = duplex(4096);
        let (stdin_peer, stdin) = duplex(4096);
        let (stderr, _stderr_peer) = duplex(4096);
        let (connection, incoming) =
            AcpJsonRpcConnection::spawn(stdout, stdin, stderr, AcpConnectionConfig::default());
        let runtime = CursorSessionRuntime::new(
            CursorSessionOptions {
                thread_id: "cursor-delivery-thread".to_owned(),
                cwd: "/workspace".to_owned(),
                runtime_mode: "full-access".to_owned(),
                interaction_mode: "default".to_owned(),
                model: model.to_owned(),
                resume_session_id: None,
                mcp_servers: Vec::new(),
                code_review: false,
            },
            connection,
            incoming,
        );
        if let Some(provider_session_id) = provider_session_id {
            runtime
                .inner
                .provider_session_id
                .try_lock()
                .expect("fresh provider session lock")
                .replace(provider_session_id.to_owned());
        }
        (runtime, BufReader::new(stdin_peer).lines(), stdout_peer)
    }

    #[tokio::test]
    async fn delivery_without_a_provider_session_fails_before_writing_a_request() {
        let (runtime, mut requests, _responses) = delivery_runtime(None);

        let error = runtime
            .send_turn_with_receipt(Some("hello"), Vec::new())
            .await
            .expect_err("a missing session must fail before request creation");

        assert!(matches!(
            error,
            CursorRuntimeError::MissingProviderSessionId
        ));
        assert!(
            timeout(Duration::from_millis(100), requests.next_line())
                .await
                .is_err(),
            "a definite pre-write failure must emit no provider bytes"
        );
    }

    #[tokio::test]
    async fn delivery_receipt_accepts_only_after_the_session_prompt_response() {
        let (runtime, mut requests, mut responses) = delivery_runtime(Some("cursor-session"));
        let receipt = runtime
            .send_turn_with_receipt(Some("hello"), Vec::new())
            .await
            .expect("session prompt should write");
        let request: Value = serde_json::from_str(
            &requests
                .next_line()
                .await
                .expect("request read")
                .expect("session prompt request"),
        )
        .expect("valid JSON-RPC request");
        assert_eq!(request["method"], "session/prompt");
        let mut completion = Box::pin(receipt.completion());
        assert!(
            timeout(Duration::from_millis(100), completion.as_mut())
                .await
                .is_err(),
            "request write alone must not accept delivery"
        );
        responses
            .write_all(
                format!(
                    "{{\"jsonrpc\":\"2.0\",\"id\":{},\"result\":{{\"stopReason\":\"end_turn\"}}}}\n",
                    request["id"]
                )
                .as_bytes(),
            )
            .await
            .expect("prompt response write");
        assert!(
            timeout(Duration::from_secs(2), completion)
                .await
                .expect("prompt response should resolve receipt")
                .is_ok()
        );
    }

    #[tokio::test]
    async fn delivery_receipt_reports_disconnect_after_request_write() {
        let (runtime, mut requests, responses) = delivery_runtime(Some("cursor-session"));
        let receipt = runtime
            .send_turn_with_receipt(Some("hello"), Vec::new())
            .await
            .expect("session prompt should write");
        let request = requests
            .next_line()
            .await
            .expect("request read")
            .expect("session prompt request");
        assert!(request.contains("\"method\":\"session/prompt\""));

        drop(responses);

        assert!(
            timeout(Duration::from_secs(2), receipt.completion())
                .await
                .expect("connection loss should resolve receipt")
                .is_err()
        );
    }

    #[tokio::test]
    async fn chunks_read_before_the_prompt_response_belong_to_the_turn_and_precede_its_completion()
    {
        let (runtime, mut requests, mut responses) = delivery_runtime(Some("cursor-session"));
        let receipt = runtime
            .send_turn_with_receipt(Some("hello"), Vec::new())
            .await
            .expect("session prompt should write");
        let request: Value = serde_json::from_str(
            &requests
                .next_line()
                .await
                .expect("request read")
                .expect("session prompt request"),
        )
        .expect("valid JSON-RPC request");
        // Holding the event counter parks the incoming handler on the first chunk, so the
        // prompt response is routed while the second chunk still waits in the queue.
        let held = runtime.inner.event_counter.lock().await;
        let chunk = |text: &str| {
            format!(
                "{{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{{\"sessionId\":\"cursor-session\",\"update\":{{\"sessionUpdate\":\"agent_message_chunk\",\"content\":{{\"type\":\"text\",\"text\":\"{text}\"}}}}}}}}\n"
            )
        };
        responses
            .write_all(
                format!(
                    "{}{}{{\"jsonrpc\":\"2.0\",\"id\":{},\"result\":{{\"stopReason\":\"end_turn\"}}}}\n",
                    chunk("first"),
                    chunk("second"),
                    request["id"]
                )
                .as_bytes(),
            )
            .await
            .expect("provider output write");
        tokio::time::sleep(Duration::from_millis(200)).await;
        drop(held);
        let events = timeout(Duration::from_secs(2), runtime.collect_events(4))
            .await
            .expect("four events");
        let seen: Vec<(&str, Option<&str>, Option<&str>)> = events
            .iter()
            .map(|event| {
                (
                    event.event_type.as_str(),
                    event.turn_id.as_deref(),
                    event.payload["delta"].as_str(),
                )
            })
            .collect();
        let turn = Some(receipt.turn_id.as_str());
        assert_eq!(
            seen,
            [
                ("turn.started", turn, None),
                ("content.delta", turn, Some("first")),
                ("content.delta", turn, Some("second")),
                ("turn.completed", turn, None),
            ]
        );
    }

    async fn read_request(requests: &mut Lines<BufReader<DuplexStream>>) -> Value {
        let line = timeout(Duration::from_secs(5), requests.next_line())
            .await
            .expect("request in time")
            .expect("request read")
            .expect("request line");
        serde_json::from_str(&line).expect("valid JSON-RPC message")
    }

    async fn write_frame(responses: &mut DuplexStream, frame: Value) {
        responses
            .write_all(format!("{frame}\n").as_bytes())
            .await
            .expect("provider output write");
    }

    fn session_update(kind: &str) -> Value {
        json!({
            "jsonrpc": "2.0", "method": "session/update",
            "params": { "sessionId": "cursor-session", "update": { "sessionUpdate": kind } }
        })
    }

    fn tool_update(kind: &str, status: &str) -> Value {
        json!({
            "jsonrpc": "2.0", "method": "session/update",
            "params": { "sessionId": "cursor-session", "update": {
                "sessionUpdate": kind, "toolCallId": "tool-1", "status": status
            } }
        })
    }

    async fn next_of(runtime: &CursorSessionRuntime, wanted: &str) -> CursorRuntimeEvent {
        timeout(Duration::from_secs(5), async {
            loop {
                let event = runtime.next_event().await.expect("event");
                if event.event_type == wanted {
                    return event;
                }
            }
        })
        .await
        .unwrap_or_else(|_| panic!("no {wanted} event"))
    }

    /// The measured stall: one `session_info_update`, then nothing. The turn shows a notice and
    /// keeps running, nothing is cancelled, and the next update clears the notice.
    #[tokio::test]
    async fn a_silent_turn_shows_a_notice_keeps_running_and_clears_it_on_the_next_update() {
        let (runtime, mut requests, mut responses) = delivery_runtime(Some("cursor-session"));
        runtime.set_silence_timeout(Duration::from_millis(300));
        let receipt = runtime
            .send_turn_with_receipt(Some("hello"), Vec::new())
            .await
            .expect("session prompt should write");
        let prompt = read_request(&mut requests).await;
        write_frame(&mut responses, session_update("session_info_update")).await;

        let events = timeout(Duration::from_secs(5), runtime.collect_events(2))
            .await
            .expect("two events");
        assert_eq!(events[0].event_type, "turn.started");
        assert_eq!(events[1].event_type, "turn.notice");
        assert_eq!(events[1].turn_id.as_deref(), Some(receipt.turn_id.as_str()));
        assert_eq!(
            events[1].payload["message"],
            "Cursor has sent nothing for 0 seconds. It may be waiting for you to sign in to Cursor in your browser, or one of its MCP servers may not be responding; otherwise stop the turn if it seems stuck."
        );
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert!(
            timeout(Duration::from_millis(50), requests.next_line())
                .await
                .is_err(),
            "nothing, a cancel included, is sent"
        );
        write_frame(&mut responses, session_update("agent_message_chunk")).await;
        let events = timeout(Duration::from_secs(2), runtime.collect_events(2))
            .await
            .expect("cleared, then the update");
        assert_eq!(events[0].event_type, "turn.notice");
        assert!(events[0].payload["message"].is_null());
        assert_eq!(events[1].event_type, "content.delta");
        write_frame(
            &mut responses,
            json!({ "jsonrpc": "2.0", "id": prompt["id"], "result": { "stopReason": "end_turn" } }),
        )
        .await;
        timeout(Duration::from_secs(2), receipt.completion())
            .await
            .expect("answered")
            .expect("accepted");
        let completed = next_of(&runtime, "turn.completed").await;
        assert_eq!(completed.payload["state"], "completed");
    }

    /// A tool call that is only pending, or that ended in any status, leaves the clock running;
    /// only one Cursor reports `in_progress` pauses it.
    #[tokio::test]
    async fn only_a_running_tool_call_pauses_the_silence_clock() {
        let (runtime, mut requests, mut responses) = delivery_runtime(Some("cursor-session"));
        runtime.set_silence_timeout(Duration::from_millis(300));
        let _receipt = runtime
            .send_turn_with_receipt(Some("hello"), Vec::new())
            .await
            .expect("session prompt should write");
        read_request(&mut requests).await;
        write_frame(&mut responses, tool_update("tool_call", "pending")).await;
        assert!(
            next_of(&runtime, "turn.notice").await.payload["message"].is_string(),
            "a pending call does not pause the clock"
        );
        write_frame(
            &mut responses,
            tool_update("tool_call_update", "in_progress"),
        )
        .await;
        assert!(next_of(&runtime, "turn.notice").await.payload["message"].is_null());
        next_of(&runtime, "item.updated").await;
        assert!(
            timeout(Duration::from_millis(800), next_of(&runtime, "turn.notice"))
                .await
                .is_err(),
            "a running call pauses the clock"
        );
        write_frame(&mut responses, tool_update("tool_call_update", "cancelled")).await;
        assert!(
            next_of(&runtime, "turn.notice").await.payload["message"].is_string(),
            "an ended call, in any status, no longer pauses the clock"
        );
    }

    /// After Stop, every late message of the turn stops at one gate: no update is projected, no
    /// approval or question opens, nothing is approved, and a plan is not accepted.
    #[tokio::test]
    async fn a_stopped_turns_late_messages_are_dropped_or_refused() {
        let (runtime, mut requests, mut responses) = delivery_runtime(Some("cursor-session"));
        let receipt = runtime
            .send_turn_with_receipt(Some("hello"), Vec::new())
            .await
            .expect("session prompt should write");
        let prompt = read_request(&mut requests).await;
        assert_eq!(
            next_of(&runtime, "turn.started").await.turn_id.as_deref(),
            Some(receipt.turn_id.as_str())
        );
        runtime.interrupt_turn(None).await.expect("stop");
        assert_eq!(
            read_request(&mut requests).await["method"],
            "session/cancel"
        );

        async fn late(responses: &mut DuplexStream) {
            let frames = [
                session_update("agent_message_chunk"),
                json!({ "jsonrpc": "2.0", "method": "session/update", "params": {
                    "sessionId": "cursor-session",
                    "update": { "sessionUpdate": "plan", "entries": [{ "content": "x" }] } } }),
                json!({ "jsonrpc": "2.0", "method": "cursor/update_todos", "params": {
                    "todos": [{ "content": "late", "status": "pending" }] } }),
                tool_update("tool_call", "in_progress"),
                json!({ "jsonrpc": "2.0", "id": 81, "method": "session/request_permission",
                    "params": { "options": [{ "optionId": "yes", "kind": "allow_once" }] } }),
                json!({ "jsonrpc": "2.0", "id": 82, "method": "cursor/ask_question",
                    "params": { "questions": [{ "id": "q", "prompt": "Which?" }] } }),
                json!({ "jsonrpc": "2.0", "id": 83, "method": "cursor/create_plan",
                    "params": { "plan": "# Late" } }),
            ];
            let text = frames
                .iter()
                .map(|frame| format!("{frame}\n"))
                .collect::<String>();
            responses
                .write_all(text.as_bytes())
                .await
                .expect("late write");
        }
        late(&mut responses).await;
        let mut answers = Vec::new();
        for _ in 0..3 {
            let answer = read_request(&mut requests).await;
            answers.push((answer["id"].clone(), answer["result"].clone()));
        }
        assert_eq!(
            answers,
            [
                (json!(81), json!({ "outcome": { "outcome": "cancelled" } })),
                (json!(82), json!({ "outcome": { "outcome": "cancelled" } })),
                (json!(83), json!({ "accepted": false })),
            ]
        );
        // The prompt's own answer still ends the turn once, as cancelled.
        write_frame(
            &mut responses,
            json!({ "jsonrpc": "2.0", "id": prompt["id"], "result": { "stopReason": "cancelled" } }),
        )
        .await;
        let completed = timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("an event")
            .expect("event");
        assert_eq!(completed.event_type, "turn.completed", "{completed:?}");
        assert_eq!(completed.payload["state"], "cancelled");
        // After its end, the stopped turn's messages are still dropped or refused.
        late(&mut responses).await;
        for _ in 0..3 {
            read_request(&mut requests).await;
        }
        assert!(
            timeout(Duration::from_millis(300), runtime.next_event())
                .await
                .is_err(),
            "nothing of the stopped turn was projected"
        );
    }

    /// A stop whose cancel the CLI ignores: after the grace the turn ends once, as cancelled, the
    /// runtime is retired so the driver stops the process, and it takes no further prompt.
    #[tokio::test]
    async fn an_unanswered_stop_retires_the_runtime_before_any_next_prompt() {
        let (runtime, mut requests, mut responses) = delivery_runtime(Some("cursor-session"));
        runtime.set_stop_deadlines(Duration::from_millis(300), PROMPT_WRITE_TIMEOUT);
        let receipt = runtime
            .send_turn_with_receipt(Some("hello"), Vec::new())
            .await
            .expect("session prompt should write");
        assert_eq!(
            read_request(&mut requests).await["method"],
            "session/prompt"
        );
        runtime.interrupt_turn(None).await.expect("stop");
        assert_eq!(
            read_request(&mut requests).await["method"],
            "session/cancel"
        );
        timeout(Duration::from_secs(5), runtime.abandoned())
            .await
            .expect("the unanswered cancel retires the runtime");
        assert!(runtime.is_retired());
        let events = timeout(Duration::from_secs(2), runtime.collect_events(2))
            .await
            .expect("the turn's events");
        assert_eq!(events[1].event_type, "turn.completed");
        assert_eq!(events[1].payload["state"], "cancelled");

        write_frame(&mut responses, session_update("agent_message_chunk")).await;
        let refused = runtime
            .send_turn_with_receipt(Some("again"), Vec::new())
            .await
            .expect_err("a retired runtime takes no prompt");
        assert!(
            matches!(refused, CursorRuntimeError::Protocol(_)),
            "{refused}"
        );
        assert!(
            timeout(Duration::from_millis(200), requests.next_line())
                .await
                .is_err(),
            "nothing was written after the retirement"
        );
        // The stopped process closes the connection: the prompt's failed answer ends nothing twice.
        drop(responses);
        timeout(Duration::from_secs(2), receipt.completion())
            .await
            .expect("resolved")
            .expect("the written prompt stays accepted");
        let rest = timeout(Duration::from_secs(1), runtime.collect_events(1)).await;
        assert!(
            rest.as_ref().is_ok_and(|rest| rest
                .iter()
                .all(|event| event.event_type == "session.exited")),
            "{rest:?}"
        );
    }

    /// A CLI that stops reading its input: the prompt write is bounded, the process is retired,
    /// and a prompt it may have partly read is reported as possibly delivered, not unsent.
    #[tokio::test]
    async fn a_blocked_prompt_write_retires_the_runtime_and_keeps_a_partial_write_ambiguous() {
        let (runtime, requests, _responses) = delivery_runtime(Some("cursor-session"));
        runtime.set_stop_deadlines(STOP_CANCEL_GRACE, Duration::from_millis(200));
        let send = tokio::spawn({
            let runtime = runtime.clone();
            async move {
                runtime
                    .send_turn_with_receipt(Some(&"x".repeat(64 * 1024)), Vec::new())
                    .await
            }
        });
        timeout(Duration::from_secs(5), runtime.abandoned())
            .await
            .expect("the blocked write retires the runtime");
        // The driver stops the process, which closes its input.
        drop(requests);
        let receipt = timeout(Duration::from_secs(5), send)
            .await
            .expect("the send ends")
            .unwrap()
            .expect("part of the prompt was written");
        let outcome = timeout(Duration::from_secs(2), receipt.completion())
            .await
            .expect("resolved");
        // The writer's own count of the partial write, not the closed connection's answer.
        assert!(
            matches!(
                outcome,
                Err(CursorRuntimeError::Protocol(
                    AcpProtocolError::WriteFailure { .. }
                ))
            ),
            "{outcome:?}"
        );
        let completed = next_of(&runtime, "turn.completed").await;
        assert_eq!(completed.payload["state"], "failed");
    }

    /// Fills the CLI's 4096-byte input exactly, so the next write takes no byte until it closes.
    async fn fill_cli_input(runtime: &CursorSessionRuntime) {
        let frame =
            serde_json::to_vec(&json!({ "jsonrpc": "2.0", "method": "fill", "params": "" }))
                .expect("frame")
                .len()
                + 1;
        runtime
            .inner
            .connection
            .lock()
            .await
            .clone()
            .notify("fill", json!("x".repeat(4096 - frame)))
            .await
            .expect("filler queued");
    }

    /// Fails when another `turn.completed` arrives soon.
    async fn assert_no_second_completion(runtime: &CursorSessionRuntime) {
        let more = timeout(Duration::from_millis(300), async {
            loop {
                let event = runtime.next_event().await;
                if event
                    .as_ref()
                    .is_none_or(|event| event.event_type == "turn.completed")
                {
                    return event;
                }
            }
        })
        .await;
        assert!(more.is_err(), "the turn ended twice: {more:?}");
    }

    /// A blocked write that took no byte before the stopped process closed the CLI's input was
    /// never sent, so it may be sent again.
    #[tokio::test]
    async fn a_prompt_write_blocked_before_its_first_byte_is_definitely_not_sent() {
        let (runtime, requests, _responses) = delivery_runtime(Some("cursor-session"));
        runtime.set_stop_deadlines(STOP_CANCEL_GRACE, Duration::from_millis(200));
        fill_cli_input(&runtime).await;
        let send = tokio::spawn({
            let runtime = runtime.clone();
            async move {
                runtime
                    .send_turn_with_receipt(Some("hello"), Vec::new())
                    .await
            }
        });
        timeout(Duration::from_secs(5), runtime.abandoned())
            .await
            .expect("the blocked write retires the runtime");
        drop(requests);
        let error = timeout(Duration::from_secs(5), send)
            .await
            .expect("the send ends")
            .unwrap()
            .expect_err("nothing of the prompt was written");
        assert!(
            matches!(
                error,
                CursorRuntimeError::Protocol(AcpProtocolError::WriteFailure { .. })
            ),
            "{error:?}"
        );
        let completed = next_of(&runtime, "turn.completed").await;
        assert_eq!(completed.payload["state"], "failed");
        assert_no_second_completion(&runtime).await;
    }

    /// A stopped process that does not fail the blocked write within the settle leaves it
    /// unconfirmed: possibly delivered, never sent again on its own.
    #[tokio::test]
    async fn a_blocked_prompt_write_that_never_settles_is_unconfirmed() {
        let (runtime, _requests, _responses) = delivery_runtime(Some("cursor-session"));
        runtime.set_stop_deadlines(STOP_CANCEL_GRACE, Duration::from_millis(200));
        *lock(&runtime.inner.retired_write_settle) = Duration::from_millis(200);
        let receipt = timeout(
            Duration::from_secs(5),
            runtime.send_turn_with_receipt(Some(&"x".repeat(64 * 1024)), Vec::new()),
        )
        .await
        .expect("the settle bounds the send")
        .expect("part of the prompt may have been read");
        assert!(runtime.is_retired());
        let outcome = timeout(Duration::from_secs(2), receipt.completion())
            .await
            .expect("resolved");
        assert!(
            matches!(
                &outcome,
                Err(CursorRuntimeError::Protocol(AcpProtocolError::WriteFailure { message }))
                    if message.contains("did not take the prompt")
            ),
            "{outcome:?}"
        );
        let completed = next_of(&runtime, "turn.completed").await;
        assert_eq!(completed.payload["state"], "failed");
    }

    async fn stop_a_blocked_prompt(
        cancel_grace: Duration,
        prompt_write: Duration,
    ) -> (CursorSessionRuntime, Result<(), CursorRuntimeError>) {
        let (runtime, requests, _responses) = delivery_runtime(Some("cursor-session"));
        runtime.set_stop_deadlines(cancel_grace, prompt_write);
        fill_cli_input(&runtime).await;
        let send = tokio::spawn({
            let runtime = runtime.clone();
            async move {
                runtime
                    .send_turn_with_receipt(Some("hello"), Vec::new())
                    .await
            }
        });
        next_of(&runtime, "turn.started").await;
        runtime.interrupt_turn(None).await.expect("stop");
        timeout(Duration::from_secs(5), runtime.abandoned())
            .await
            .expect("the runtime is retired");
        // The driver stops the process: the blocked write fails with nothing sent.
        drop(requests);
        let receipt = timeout(Duration::from_secs(5), send)
            .await
            .expect("the send ends")
            .unwrap()
            .expect("a stopped prompt settles; it is not reported unsent");
        let outcome = timeout(Duration::from_secs(2), receipt.completion())
            .await
            .expect("resolved");
        (runtime, outcome)
    }

    /// Stop while the prompt write blocks: the unanswered stop ends the turn once, as cancelled,
    /// and the prompt the user stopped settles as delivered, so it is never sent again.
    #[tokio::test]
    async fn a_stop_during_a_blocked_prompt_write_ends_the_turn_once_and_never_resends() {
        let (runtime, outcome) =
            stop_a_blocked_prompt(Duration::from_millis(200), PROMPT_WRITE_TIMEOUT).await;
        outcome.expect("settled, so the stopped prompt is not sent again");
        let completed = next_of(&runtime, "turn.completed").await;
        assert_eq!(completed.payload["state"], "cancelled");
        assert_no_second_completion(&runtime).await;
    }

    /// The same when the write deadline retires the process before the stop's grace ends.
    #[tokio::test]
    async fn a_stopped_prompt_whose_write_fails_before_the_grace_ends_settles_as_cancelled() {
        let (runtime, outcome) =
            stop_a_blocked_prompt(STOP_CANCEL_GRACE, Duration::from_millis(500)).await;
        outcome.expect("settled, so the stopped prompt is not sent again");
        let completed = next_of(&runtime, "turn.completed").await;
        assert_eq!(completed.payload["state"], "cancelled");
        assert_no_second_completion(&runtime).await;
    }

    /// The prompt's answer waits on the barrier while the stop's grace expires: the turn still
    /// ends once.
    #[tokio::test]
    async fn a_prompt_answer_and_an_expired_stop_end_the_turn_once() {
        let (runtime, mut requests, mut responses) = delivery_runtime(Some("cursor-session"));
        runtime.set_stop_deadlines(Duration::from_millis(300), PROMPT_WRITE_TIMEOUT);
        let receipt = runtime
            .send_turn_with_receipt(Some("hello"), Vec::new())
            .await
            .expect("session prompt should write");
        let prompt = read_request(&mut requests).await;
        runtime.interrupt_turn(None).await.expect("stop");
        assert_eq!(
            read_request(&mut requests).await["method"],
            "session/cancel"
        );
        // Every incoming event takes this lock first, so the answer's barrier waits on it.
        let held = runtime.inner.ignore_turn_output.lock().await;
        write_frame(
            &mut responses,
            json!({ "jsonrpc": "2.0", "id": prompt["id"], "result": { "stopReason": "cancelled" } }),
        )
        .await;
        timeout(Duration::from_secs(5), runtime.abandoned())
            .await
            .expect("the stop's grace expired");
        drop(held);
        timeout(Duration::from_secs(2), receipt.completion())
            .await
            .expect("resolved")
            .expect("the written prompt stays accepted");
        let completed = next_of(&runtime, "turn.completed").await;
        assert_eq!(completed.payload["state"], "cancelled");
        assert_no_second_completion(&runtime).await;
    }

    /// A retired runtime takes no setting either: the next message launches Cursor again.
    #[tokio::test]
    async fn a_retired_runtime_refuses_every_setting() {
        let (runtime, mut requests, _responses) = delivery_runtime(Some("cursor-session"));
        runtime.retire();
        let refusals = [
            runtime.set_model("m").await,
            runtime.set_options(Vec::new()).await,
            runtime.set_runtime_mode("approval-required").await,
            runtime.set_interaction_mode("plan").await,
        ];
        for refused in refusals {
            assert!(
                matches!(
                    refused,
                    Err(CursorRuntimeError::Protocol(
                        AcpProtocolError::Closed { .. }
                    ))
                ),
                "{refused:?}"
            );
        }
        assert_eq!(*runtime.inner.runtime_mode.lock().await, "full-access");
        assert!(
            timeout(Duration::from_millis(100), requests.next_line())
                .await
                .is_err(),
            "nothing was written"
        );
    }

    /// (a) Stop, then the partial write of the prompt breaks before the stop's grace ends: the
    /// turn ends once, as cancelled, and the stopped prompt settles: not uncertain, never sent
    /// again.
    #[tokio::test]
    async fn a_stopped_prompt_whose_partial_write_breaks_ends_once_as_cancelled() {
        let (runtime, mut requests, _responses) = delivery_runtime(Some("cursor-session"));
        let send = tokio::spawn({
            let runtime = runtime.clone();
            async move {
                runtime
                    .send_turn_with_receipt(Some(&"x".repeat(64 * 1024)), Vec::new())
                    .await
            }
        });
        next_of(&runtime, "turn.started").await;
        // Part of the prompt reached the CLI's input before it stopped reading.
        let mut first = [0_u8; 1];
        timeout(
            Duration::from_secs(5),
            tokio::io::AsyncReadExt::read_exact(requests.get_mut().get_mut(), &mut first),
        )
        .await
        .expect("part of the prompt was written")
        .expect("read");
        runtime.interrupt_turn(None).await.expect("stop");
        drop(requests);
        let receipt = timeout(Duration::from_secs(5), send)
            .await
            .expect("the send ends")
            .unwrap()
            .expect("part of the prompt was written");
        timeout(Duration::from_secs(2), receipt.completion())
            .await
            .expect("resolved")
            .expect("settled, so it is neither uncertain nor sent again");
        let completed = next_of(&runtime, "turn.completed").await;
        assert_eq!(completed.payload["state"], "cancelled");
        assert_no_second_completion(&runtime).await;
    }

    /// (b) A stop recorded after the write failed with nothing sent but before the turn was
    /// claimed is honoured: the prompt is never sent again.
    #[tokio::test]
    async fn a_stop_recorded_just_before_the_claim_is_never_resent() {
        let (runtime, requests, _responses) = delivery_runtime(Some("cursor-session"));
        let (entered, release) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
        *lock(&runtime.inner.before_claim) = Some((entered.clone(), release.clone()));
        fill_cli_input(&runtime).await;
        let send = tokio::spawn({
            let runtime = runtime.clone();
            async move {
                runtime
                    .send_turn_with_receipt(Some("hello"), Vec::new())
                    .await
            }
        });
        next_of(&runtime, "turn.started").await;
        // The CLI's input closes: the blocked write fails with nothing of the prompt sent.
        drop(requests);
        timeout(Duration::from_secs(5), entered.notified())
            .await
            .expect("the unsent prompt reaches its claim");
        let _ = runtime.interrupt_turn(None).await;
        release.notify_one();
        let receipt = timeout(Duration::from_secs(5), send)
            .await
            .expect("the send ends")
            .unwrap()
            .expect("a stopped prompt settles; it is not reported unsent");
        timeout(Duration::from_secs(2), receipt.completion())
            .await
            .expect("resolved")
            .expect("settled");
        let completed = next_of(&runtime, "turn.completed").await;
        assert_eq!(completed.payload["state"], "cancelled");
        assert_no_second_completion(&runtime).await;
    }

    /// (c) A stop while the prompt write takes no byte, with the write deadline firing before
    /// the stop's grace: the turn ends once, as cancelled, before the stopped process's
    /// `session.exited`.
    #[tokio::test]
    async fn a_stopped_unsent_prompt_ends_before_the_session_exits() {
        let (runtime, requests, responses) = delivery_runtime(Some("cursor-session"));
        runtime.set_stop_deadlines(STOP_CANCEL_GRACE, Duration::from_millis(500));
        fill_cli_input(&runtime).await;
        let send = tokio::spawn({
            let runtime = runtime.clone();
            async move {
                runtime
                    .send_turn_with_receipt(Some("hello"), Vec::new())
                    .await
            }
        });
        next_of(&runtime, "turn.started").await;
        runtime.interrupt_turn(None).await.expect("stop");
        timeout(Duration::from_secs(5), runtime.abandoned())
            .await
            .expect("the write deadline retires the runtime");
        // The driver stops the process: its output closes first, then its input.
        drop(responses);
        tokio::time::sleep(Duration::from_millis(200)).await;
        drop(requests);
        let receipt = timeout(Duration::from_secs(5), send)
            .await
            .expect("the send ends")
            .unwrap()
            .expect("a stopped prompt settles");
        timeout(Duration::from_secs(2), receipt.completion())
            .await
            .expect("resolved")
            .expect("settled");
        let mut ends = Vec::new();
        timeout(Duration::from_secs(5), async {
            while ends.len() < 2 {
                let event = runtime.next_event().await.expect("event");
                if matches!(
                    event.event_type.as_str(),
                    "turn.completed" | "session.exited"
                ) {
                    ends.push((event.event_type, event.payload));
                }
            }
        })
        .await
        .expect("both ends arrive");
        assert_eq!(ends[0].0, "turn.completed", "{ends:?}");
        assert_eq!(ends[0].1["state"], "cancelled");
        assert_eq!(ends[1].0, "session.exited", "{ends:?}");
        assert_no_second_completion(&runtime).await;
    }

    /// (d) A stopped prompt that sent nothing tells the delivery so: it settles without the
    /// provider having any of it, so a side chat's host context is still owed.
    #[tokio::test]
    async fn a_stopped_unsent_prompt_says_it_sent_nothing() {
        let (runtime, requests, _responses) = delivery_runtime(Some("cursor-session"));
        fill_cli_input(&runtime).await;
        let send = tokio::spawn({
            let runtime = runtime.clone();
            async move {
                runtime
                    .send_turn_with_receipt(Some("hello"), Vec::new())
                    .await
            }
        });
        next_of(&runtime, "turn.started").await;
        runtime.interrupt_turn(None).await.expect("stop");
        drop(requests);
        let receipt = timeout(Duration::from_secs(5), send)
            .await
            .expect("the send ends")
            .unwrap()
            .expect("a stopped prompt settles");
        assert!(receipt.stopped_unsent(), "nothing of the prompt was sent");
    }

    /// A late stop for a finished turn leaves the next one alone: its prompt that took no byte
    /// is still unsent and may be sent again, and it does not end as cancelled.
    #[tokio::test]
    async fn a_late_stop_for_a_finished_turn_leaves_the_unsent_next_prompt_retryable() {
        let (runtime, mut requests, mut responses) = delivery_runtime(Some("cursor-session"));
        let first = runtime
            .send_turn_with_receipt(Some("first"), Vec::new())
            .await
            .expect("the first prompt is written");
        let request: Value = serde_json::from_str(
            &requests
                .next_line()
                .await
                .expect("request read")
                .expect("first prompt"),
        )
        .expect("valid JSON-RPC request");
        responses
            .write_all(
                format!(
                    "{{\"jsonrpc\":\"2.0\",\"id\":{},\"result\":{{\"stopReason\":\"end_turn\"}}}}\n",
                    request["id"]
                )
                .as_bytes(),
            )
            .await
            .expect("prompt response write");
        let finished = first.turn_id.clone();
        timeout(Duration::from_secs(2), first.completion())
            .await
            .expect("resolved")
            .expect("the first turn finishes");
        assert_eq!(
            next_of(&runtime, "turn.completed").await.turn_id.as_deref(),
            Some(finished.as_str())
        );
        fill_cli_input(&runtime).await;
        let send = tokio::spawn({
            let runtime = runtime.clone();
            async move {
                runtime
                    .send_turn_with_receipt(Some("second"), Vec::new())
                    .await
            }
        });
        let started = next_of(&runtime, "turn.started").await;
        assert_ne!(started.turn_id.as_deref(), Some(finished.as_str()));
        runtime
            .interrupt_turn(Some(&finished))
            .await
            .expect("a stale stop is no error");
        // The CLI's input closes: the blocked write fails with nothing of the prompt sent.
        drop(requests);
        let error = timeout(Duration::from_secs(5), send)
            .await
            .expect("the send ends")
            .unwrap()
            .expect_err("the unsent prompt is not settled as stopped");
        assert!(
            matches!(
                error,
                CursorRuntimeError::Protocol(AcpProtocolError::WriteFailure { .. })
            ),
            "{error:?}"
        );
        let completed = next_of(&runtime, "turn.completed").await;
        assert_eq!(completed.turn_id, started.turn_id);
        assert_eq!(completed.payload["state"], "failed");
        assert_no_second_completion(&runtime).await;
    }

    /// A stop that names the running turn still stops it.
    #[tokio::test]
    async fn a_stop_naming_the_active_turn_stops_it() {
        let (runtime, requests, _responses) = delivery_runtime(Some("cursor-session"));
        fill_cli_input(&runtime).await;
        let send = tokio::spawn({
            let runtime = runtime.clone();
            async move {
                runtime
                    .send_turn_with_receipt(Some("hello"), Vec::new())
                    .await
            }
        });
        let started = next_of(&runtime, "turn.started").await;
        runtime
            .interrupt_turn(started.turn_id.as_deref())
            .await
            .expect("stop");
        drop(requests);
        let receipt = timeout(Duration::from_secs(5), send)
            .await
            .expect("the send ends")
            .unwrap()
            .expect("a stopped prompt settles");
        assert!(receipt.stopped_unsent(), "nothing of the prompt was sent");
        let completed = next_of(&runtime, "turn.completed").await;
        assert_eq!(completed.payload["state"], "cancelled");
    }

    /// Cleared options whose baseline the latest answer no longer advertises keep the value
    /// Cursor uses now: nothing is sent, nothing is refused, and a note says so.
    async fn clearing_keeps_the_current_options(current: Vec<Value>, baseline: Vec<Value>) {
        let (runtime, mut requests, _responses) = delivery_runtime(Some("cursor-session"));
        *runtime.inner.config_options.lock().await = current;
        *runtime.inner.baseline_config_options.lock().await = baseline;
        timeout(Duration::from_secs(2), runtime.set_options(Vec::new()))
            .await
            .expect("clearing waits on no answer")
            .expect("clearing is not refused");
        assert!(
            timeout(Duration::from_millis(100), requests.next_line())
                .await
                .is_err(),
            "nothing was sent"
        );
        let note = "Cursor no longer offers this model's previous default options, so it keeps \
                    its current ones.";
        assert_eq!(
            next_of(&runtime, "session.notice").await.payload["message"],
            note
        );
        // The next turn's own session update replaces the idle notice, so the turn shows it.
        let receipt = runtime
            .send_turn_with_receipt(Some("hello"), Vec::new())
            .await
            .expect("the prompt is written");
        let started = next_of(&runtime, "turn.started").await;
        let shown = timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("the turn shows the note")
            .expect("event");
        assert_eq!(shown.event_type, "turn.notice");
        assert_eq!(shown.turn_id, started.turn_id);
        assert_eq!(shown.payload["message"], note);
        assert_eq!(shown.turn_id.as_deref(), Some(receipt.turn_id.as_str()));
    }

    #[tokio::test]
    async fn clearing_keeps_bracketed_options_whose_baseline_is_gone() {
        let gone = |value: &str| {
            vec![json!({
                "id": "model", "category": "model", "type": "select", "currentValue": value,
                "options": [{ "value": value }]
            })]
        };
        clearing_keeps_the_current_options(
            bracketed_options("m[reasoning=high,fast=false]"),
            gone("m[reasoning=low,fast=false]"),
        )
        .await;
        // A plain baseline value the latest answer no longer advertises.
        clearing_keeps_the_current_options(
            bracketed_options("m[reasoning=high,fast=false]"),
            gone("m"),
        )
        .await;
    }

    #[tokio::test]
    async fn clearing_keeps_separate_options_whose_baseline_is_gone() {
        let effort = |current: &str, values: &[&str]| {
            vec![json!({
                "id": "effort", "category": "model_option", "type": "select",
                "currentValue": current,
                "options": values.iter().map(|value| json!({ "value": value })).collect::<Vec<_>>()
            })]
        };
        clearing_keeps_the_current_options(
            effort("high", &["low", "high"]),
            effort("medium", &["low", "medium", "high"]),
        )
        .await;
    }

    /// Closing the runtime ends the connection's writer task, so the CLI's input closes and the
    /// connection does not outlive the stopped process.
    #[tokio::test]
    async fn close_ends_the_cli_input() {
        let (runtime, mut requests, _responses) = delivery_runtime(Some("cursor-session"));
        runtime.close().await;
        let line = timeout(Duration::from_secs(5), requests.next_line())
            .await
            .expect("the input closes")
            .expect("read");
        assert_eq!(line, None);
    }

    /// A turn that keeps sending updates, or waits on the user or a running tool, is never cut
    /// off, however long it runs.
    #[tokio::test]
    async fn a_turn_that_keeps_reporting_or_waits_on_the_user_is_not_cut_off() {
        let (runtime, mut requests, mut responses) = delivery_runtime(Some("cursor-session"));
        runtime.set_silence_timeout(Duration::from_millis(300));
        let receipt = runtime
            .send_turn_with_receipt(Some("hello"), Vec::new())
            .await
            .expect("session prompt should write");
        let prompt = read_request(&mut requests).await;
        for _ in 0..6 {
            write_frame(&mut responses, session_update("agent_thought_chunk")).await;
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
        // A tool call in progress, then a question to the user, each silent past the deadline.
        write_frame(
            &mut responses,
            json!({
                "jsonrpc": "2.0", "method": "session/update",
                "params": { "sessionId": "cursor-session", "update": {
                    "sessionUpdate": "tool_call", "toolCallId": "tool-1", "status": "in_progress"
                } }
            }),
        )
        .await;
        tokio::time::sleep(Duration::from_millis(700)).await;
        write_frame(
            &mut responses,
            json!({
                "jsonrpc": "2.0", "method": "session/update",
                "params": { "sessionId": "cursor-session", "update": {
                    "sessionUpdate": "tool_call_update", "toolCallId": "tool-1", "status": "completed"
                } }
            }),
        )
        .await;
        write_frame(
            &mut responses,
            json!({
                "jsonrpc": "2.0", "id": 77, "method": "cursor/ask_question",
                "params": { "questions": [{ "id": "q1", "prompt": "Which file?" }] }
            }),
        )
        .await;
        tokio::time::sleep(Duration::from_millis(700)).await;
        assert!(
            timeout(Duration::from_millis(50), requests.next_line())
                .await
                .is_err(),
            "nothing, a cancel included, was sent while the turn reported or waited"
        );
        write_frame(
            &mut responses,
            json!({ "jsonrpc": "2.0", "id": prompt["id"], "result": { "stopReason": "end_turn" } }),
        )
        .await;
        timeout(Duration::from_secs(2), receipt.completion())
            .await
            .expect("answered")
            .expect("accepted");
        let completed = timeout(Duration::from_secs(2), async {
            loop {
                let event = runtime.next_event().await.expect("event");
                assert_ne!(
                    event.event_type, "turn.notice",
                    "no notice while reporting or waiting"
                );
                if event.event_type == "turn.completed" {
                    return event;
                }
            }
        })
        .await
        .expect("the turn completed");
        assert_eq!(completed.payload["state"], "completed");
    }

    fn bracketed_options(current: &str) -> Vec<Value> {
        vec![json!({
            "id": "model", "category": "model", "type": "select", "currentValue": current,
            "options": [
                { "value": "m[reasoning=medium,fast=false]" },
                { "value": "m[reasoning=high,fast=false]" },
                { "value": "m[reasoning=high,fast=true]" }
            ]
        })]
    }

    async fn bracketed_runtime() -> (
        CursorSessionRuntime,
        Lines<BufReader<DuplexStream>>,
        DuplexStream,
    ) {
        let (runtime, requests, responses) = delivery_runtime(Some("cursor-session"));
        let baseline = bracketed_options("m[reasoning=medium,fast=false]");
        *runtime.inner.config_options.lock().await = baseline.clone();
        *runtime.inner.baseline_config_options.lock().await = baseline;
        (runtime, requests, responses)
    }

    /// Clearing a bracketed session's options goes back to the model's baseline value, as a
    /// session with separate options does.
    #[tokio::test]
    async fn cleared_bracketed_options_return_to_the_models_baseline() {
        let (runtime, mut requests, mut responses) = bracketed_runtime().await;
        let set = tokio::spawn({
            let runtime = runtime.clone();
            async move {
                runtime
                    .set_options(vec![json!({ "id": "reasoning", "value": "high" })])
                    .await
            }
        });
        let write = read_request(&mut requests).await;
        assert_eq!(write["params"]["value"], "m[reasoning=high,fast=false]");
        write_frame(
            &mut responses,
            json!({ "jsonrpc": "2.0", "id": write["id"], "result": {
                "configOptions": bracketed_options("m[reasoning=high,fast=false]")
            } }),
        )
        .await;
        set.await.unwrap().expect("high applied");

        let clear = tokio::spawn({
            let runtime = runtime.clone();
            async move { runtime.set_options(Vec::new()).await }
        });
        let write = read_request(&mut requests).await;
        assert_eq!(write["params"]["value"], "m[reasoning=medium,fast=false]");
        write_frame(
            &mut responses,
            json!({ "jsonrpc": "2.0", "id": write["id"], "result": {
                "configOptions": bracketed_options("m[reasoning=medium,fast=false]")
            } }),
        )
        .await;
        clear.await.unwrap().expect("baseline restored");
    }

    /// An option switch answered without its options may have applied: it is written back, so
    /// the runtime's view and the CLI agree before the error reaches the supervisor.
    #[tokio::test]
    async fn a_bracketed_switch_answered_without_options_is_rolled_back() {
        let (runtime, mut requests, mut responses) = bracketed_runtime().await;
        let set = tokio::spawn({
            let runtime = runtime.clone();
            async move {
                runtime
                    .set_options(vec![json!({ "id": "reasoning", "value": "high" })])
                    .await
            }
        });
        let write = read_request(&mut requests).await;
        assert_eq!(write["params"]["value"], "m[reasoning=high,fast=false]");
        write_frame(
            &mut responses,
            json!({ "jsonrpc": "2.0", "id": write["id"], "result": {} }),
        )
        .await;
        let rollback = read_request(&mut requests).await;
        assert_eq!(
            rollback["params"]["value"],
            "m[reasoning=medium,fast=false]"
        );
        write_frame(
            &mut responses,
            json!({ "jsonrpc": "2.0", "id": rollback["id"], "result": {
                "configOptions": bracketed_options("m[reasoning=medium,fast=false]")
            } }),
        )
        .await;
        let error = set.await.unwrap().expect_err("the switch failed");
        assert!(
            matches!(error, CursorRuntimeError::ConfigUpdateRolledBack { .. }),
            "{error:?}"
        );
    }

    /// Answers the next request, which must be `method`, with `result`, and returns its params.
    async fn answer(
        requests: &mut Lines<BufReader<DuplexStream>>,
        responses: &mut DuplexStream,
        method: &str,
        result: Value,
    ) -> Value {
        let request = read_request(requests).await;
        assert_eq!(request["method"], method, "{request}");
        write_frame(
            responses,
            json!({ "jsonrpc": "2.0", "id": request["id"], "result": result }),
        )
        .await;
        request["params"].clone()
    }

    /// Grok 4.7 as `cursor-agent acp` 2026.11.22 advertises it in parameterized mode.
    fn parameterized_grok(reasoning: &str, fast: &str) -> Value {
        let select = |id: &str, category: &str, values: &[&str], current: &str| {
            json!({
                "id": id, "category": category, "type": "select", "currentValue": current,
                "options": values.iter().map(|value| json!({ "value": value })).collect::<Vec<_>>()
            })
        };
        json!([
            select(
                "model",
                "model",
                &["default", "grok-4.7", "gpt-5.5"],
                "grok-4.7"
            ),
            select("context", "model_config", &["256k", "500k"], "256k"),
            select(
                "reasoning_effort",
                "thought_level",
                &["low", "medium", "high", "xhigh"],
                reasoning
            ),
            select("fast", "model_config", &["false", "true"], fast),
        ])
    }

    /// BiBCode asks Cursor for its parameterized model picker, so the session advertises plain
    /// model names and separate options: Grok 4.7 Low without Fast is the base model, then each
    /// option on its own, and nothing else.
    #[tokio::test]
    async fn a_parameterized_session_sets_the_base_model_then_each_option() {
        let (runtime, mut requests, mut responses) = runtime_with_model(None, "grok-4.7");
        let start = tokio::spawn({
            let runtime = runtime.clone();
            async move { runtime.start().await }
        });
        let initialize = answer(&mut requests, &mut responses, "initialize", json!({})).await;
        assert_eq!(
            initialize["clientCapabilities"]["_meta"]["parameterizedModelPicker"],
            true
        );
        answer(&mut requests, &mut responses, "authenticate", json!({})).await;
        let mut opened = parameterized_grok("high", "true");
        opened[0]["currentValue"] = json!("default");
        answer(
            &mut requests,
            &mut responses,
            "session/new",
            json!({ "sessionId": "cursor-session", "configOptions": [opened[0]] }),
        )
        .await;
        let model = answer(
            &mut requests,
            &mut responses,
            "session/set_config_option",
            json!({ "configOptions": parameterized_grok("high", "true") }),
        )
        .await;
        assert_eq!(
            (&model["configId"], &model["value"]),
            (&json!("model"), &json!("grok-4.7"))
        );
        start.await.unwrap().expect("started");

        let set = tokio::spawn({
            let runtime = runtime.clone();
            async move {
                runtime
                    .set_options(vec![
                        json!({ "id": "reasoning", "value": "low" }),
                        json!({ "id": "fastMode", "value": false }),
                    ])
                    .await
            }
        });
        let reasoning = answer(
            &mut requests,
            &mut responses,
            "session/set_config_option",
            json!({ "configOptions": parameterized_grok("low", "true") }),
        )
        .await;
        assert_eq!(
            (&reasoning["configId"], &reasoning["value"]),
            (&json!("reasoning_effort"), &json!("low"))
        );
        let fast = answer(
            &mut requests,
            &mut responses,
            "session/set_config_option",
            json!({ "configOptions": parameterized_grok("low", "false") }),
        )
        .await;
        assert_eq!(
            (&fast["configId"], &fast["value"]),
            (&json!("fast"), &json!("false"))
        );
        set.await.unwrap().expect("options applied");
        assert!(
            timeout(Duration::from_millis(100), requests.next_line())
                .await
                .is_err(),
            "nothing else was sent"
        );
    }

    /// Starts a parameterized Grok session for the saved `model` and returns it once the model
    /// write, which must send `grok-4.7`, is acknowledged.
    async fn started_parameterized_grok(
        model: &str,
    ) -> (
        CursorSessionRuntime,
        Lines<BufReader<DuplexStream>>,
        DuplexStream,
    ) {
        let (runtime, mut requests, mut responses) = runtime_with_model(None, model);
        let start = tokio::spawn({
            let runtime = runtime.clone();
            async move { runtime.start().await }
        });
        answer(&mut requests, &mut responses, "initialize", json!({})).await;
        answer(&mut requests, &mut responses, "authenticate", json!({})).await;
        let mut opened = parameterized_grok("high", "true");
        opened[0]["currentValue"] = json!("default");
        answer(
            &mut requests,
            &mut responses,
            "session/new",
            json!({ "sessionId": "cursor-session", "configOptions": [opened[0]] }),
        )
        .await;
        let write = answer(
            &mut requests,
            &mut responses,
            "session/set_config_option",
            json!({ "configOptions": parameterized_grok("high", "true") }),
        )
        .await;
        assert_eq!(
            (&write["configId"], &write["value"]),
            (&json!("model"), &json!("grok-4.7"))
        );
        start.await.unwrap().expect("started");
        (runtime, requests, responses)
    }

    /// Each option write is checked against Cursor's latest acknowledgement: when setting
    /// Reasoning low narrows Context to 256k, the requested 500k is refused, not sent.
    #[tokio::test]
    async fn an_option_the_previous_acknowledgement_withdrew_is_refused_unsent() {
        let (runtime, mut requests, mut responses) = started_parameterized_grok("grok-4.7").await;
        let set = tokio::spawn({
            let runtime = runtime.clone();
            async move {
                runtime
                    .set_options(vec![
                        json!({ "id": "reasoning", "value": "low" }),
                        json!({ "id": "contextWindow", "value": "500k" }),
                    ])
                    .await
            }
        });
        let mut narrowed = parameterized_grok("low", "true");
        narrowed[1]["options"] = json!([{ "value": "256k" }]);
        let reasoning = answer(
            &mut requests,
            &mut responses,
            "session/set_config_option",
            json!({ "configOptions": narrowed }),
        )
        .await;
        assert_eq!(
            (&reasoning["configId"], &reasoning["value"]),
            (&json!("reasoning_effort"), &json!("low"))
        );
        let error = timeout(Duration::from_secs(2), set)
            .await
            .expect("the batch ended without another write")
            .unwrap()
            .expect_err("Context 500k is no longer advertised");
        assert_eq!(
            error.option_refusal(),
            Some(
                "Context 500k is not supported by the selected model. Choose another option for this model."
            )
        );
        assert!(
            timeout(Duration::from_millis(100), requests.next_line())
                .await
                .is_err(),
            "nothing else was sent"
        );
    }

    /// A baseline value an acknowledgement withdraws mid-batch is not restored: Cursor keeps its
    /// current value and the chat says so, as when the session no longer offers it at the start.
    #[tokio::test]
    async fn a_baseline_the_previous_acknowledgement_withdrew_is_kept() {
        let (runtime, mut requests, mut responses) = started_parameterized_grok("grok-4.7").await;
        let mut on_500k = parameterized_grok("high", "true");
        on_500k[1]["currentValue"] = json!("500k");
        let set = tokio::spawn({
            let runtime = runtime.clone();
            async move {
                runtime
                    .set_options(vec![json!({ "id": "contextWindow", "value": "500k" })])
                    .await
            }
        });
        answer(
            &mut requests,
            &mut responses,
            "session/set_config_option",
            json!({ "configOptions": on_500k }),
        )
        .await;
        set.await.unwrap().expect("500k applied");

        let set = tokio::spawn({
            let runtime = runtime.clone();
            async move {
                runtime
                    .set_options(vec![json!({ "id": "reasoning", "value": "low" })])
                    .await
            }
        });
        let mut narrowed = parameterized_grok("low", "true");
        narrowed[1]["currentValue"] = json!("500k");
        narrowed[1]["options"] = json!([{ "value": "500k" }]);
        let reasoning = answer(
            &mut requests,
            &mut responses,
            "session/set_config_option",
            json!({ "configOptions": narrowed }),
        )
        .await;
        assert_eq!(reasoning["configId"], "reasoning_effort");
        set.await.unwrap().expect("Context keeps 500k");
        assert!(
            timeout(Duration::from_millis(100), requests.next_line())
                .await
                .is_err(),
            "the withdrawn 256k was not sent"
        );
        timeout(Duration::from_secs(2), async {
            loop {
                let event = runtime.next_event().await.expect("event");
                if event.event_type == "session.notice" {
                    assert_eq!(event.payload["message"], CLEARED_OPTIONS_KEPT_NOTE);
                    return;
                }
            }
        })
        .await
        .expect("the kept options are noted");
    }

    /// A model saved bracketed before the parameterized picker sets its base model, then its
    /// parameters as separate options; an option the turn requests overrides the saved one.
    #[tokio::test]
    async fn a_saved_bracketed_model_sets_its_base_then_its_options() {
        let (runtime, mut requests, mut responses) =
            started_parameterized_grok("grok-4.7[context=500k,reasoning_effort=low,fast=true]")
                .await;
        let set = tokio::spawn({
            let runtime = runtime.clone();
            async move {
                runtime
                    .set_options(vec![json!({ "id": "fastMode", "value": false })])
                    .await
            }
        });
        let mut sent = Vec::new();
        for ack in [
            {
                let mut ack = parameterized_grok("high", "true");
                ack[1]["currentValue"] = json!("500k");
                ack
            },
            {
                let mut ack = parameterized_grok("low", "true");
                ack[1]["currentValue"] = json!("500k");
                ack
            },
            {
                let mut ack = parameterized_grok("low", "false");
                ack[1]["currentValue"] = json!("500k");
                ack
            },
        ] {
            let write = answer(
                &mut requests,
                &mut responses,
                "session/set_config_option",
                json!({ "configOptions": ack }),
            )
            .await;
            sent.push((write["configId"].clone(), write["value"].clone()));
        }
        set.await.unwrap().expect("options applied");
        assert_eq!(
            sent,
            [
                (json!("context"), json!("500k")),
                (json!("reasoning_effort"), json!("low")),
                (json!("fast"), json!("false")),
            ]
        );
        assert!(
            timeout(Duration::from_millis(100), requests.next_line())
                .await
                .is_err(),
            "nothing else was sent"
        );
    }

    /// A saved parameter the session does not advertise is refused before any option is sent.
    #[tokio::test]
    async fn a_saved_bracketed_parameter_the_session_does_not_advertise_is_refused() {
        let (runtime, mut requests, _responses) =
            started_parameterized_grok("grok-4.7[context=1m,reasoning_effort=low]").await;
        let error = runtime
            .set_options(Vec::new())
            .await
            .expect_err("Context 1m is not advertised");
        assert_eq!(
            error.option_refusal(),
            Some(
                "Context 1m is not supported by the selected model. Choose another option for this model."
            )
        );
        assert!(
            timeout(Duration::from_millis(100), requests.next_line())
                .await
                .is_err(),
            "nothing was sent"
        );
    }

    #[test]
    fn only_a_missing_session_load_error_abandons_the_saved_session() {
        assert!(session_load_is_permanently_gone("Session not found"));
        assert!(session_load_is_permanently_gone(
            "The conversation does not exist"
        ));
        assert!(!session_load_is_permanently_gone("Internal error"));
        assert!(!session_load_is_permanently_gone("rate limit exceeded"));
        assert!(!session_load_is_permanently_gone(
            "Unknown error while loading session"
        ));
        assert!(!session_load_is_permanently_gone("model not found"));
    }

    fn review_runtime(
        code_review: bool,
        runtime_mode: &str,
        interaction_mode: &str,
    ) -> (
        CursorSessionRuntime,
        Lines<BufReader<DuplexStream>>,
        DuplexStream,
    ) {
        let (stdout, stdout_peer) = duplex(8192);
        let (stdin_peer, stdin) = duplex(8192);
        let (stderr, _stderr_peer) = duplex(4096);
        let (connection, incoming) =
            AcpJsonRpcConnection::spawn(stdout, stdin, stderr, AcpConnectionConfig::default());
        let runtime = CursorSessionRuntime::new(
            CursorSessionOptions {
                thread_id: "cursor-review-thread".to_owned(),
                cwd: "/workspace".to_owned(),
                runtime_mode: runtime_mode.to_owned(),
                interaction_mode: interaction_mode.to_owned(),
                model: "default".to_owned(),
                resume_session_id: None,
                mcp_servers: Vec::new(),
                code_review,
            },
            connection,
            incoming,
        );
        (runtime, BufReader::new(stdin_peer).lines(), stdout_peer)
    }

    async fn send_incoming_request(
        runtime: &CursorSessionRuntime,
        wire_id: u64,
        method: &str,
        params: Value,
    ) {
        let connection = runtime.inner.connection.lock().await.clone();
        runtime
            .handle_request(
                connection,
                RequestScope::new(),
                format!("corr-{wire_id}"),
                json!(wire_id),
                method.to_owned(),
                params,
            )
            .await
            .expect("handle_request");
    }

    async fn read_peer_response(requests: &mut Lines<BufReader<DuplexStream>>) -> Value {
        let line = timeout(Duration::from_secs(2), requests.next_line())
            .await
            .expect("peer response timeout")
            .expect("peer response line")
            .expect("non-empty line");
        serde_json::from_str(&line).expect("json response")
    }

    async fn assert_no_pending_event(runtime: &CursorSessionRuntime) {
        let mut events = runtime.inner.events_rx.lock().await;
        assert!(
            timeout(Duration::from_millis(50), events.recv())
                .await
                .is_err(),
            "expected no emitted event"
        );
    }

    #[tokio::test]
    async fn code_review_auto_mode_cancels_stray_permissions_and_all_question_methods() {
        let (runtime, mut requests, _stdout_peer) = review_runtime(true, "full-access", "default");

        // Allow option still auto-approves as in full-access.
        send_incoming_request(
            &runtime,
            1,
            "session/request_permission",
            json!({
                "toolCall": { "title": "Read file" },
                "options": [
                    { "optionId": "allow-once", "kind": "allow_once" },
                    { "optionId": "reject-once", "kind": "reject_once" }
                ]
            }),
        )
        .await;
        assert_eq!(
            read_peer_response(&mut requests).await,
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "result": { "outcome": { "outcome": "selected", "optionId": "allow-once" } }
            })
        );
        assert_no_pending_event(&runtime).await;

        // Empty and reject-only permission asks cancel immediately without opening a card.
        for (wire_id, options) in [
            (2, json!([])),
            (
                3,
                json!([{ "optionId": "reject-once", "kind": "reject_once" }]),
            ),
        ] {
            send_incoming_request(
                &runtime,
                wire_id,
                "session/request_permission",
                json!({ "toolCall": { "title": "Blocked" }, "options": options }),
            )
            .await;
            assert_eq!(
                read_peer_response(&mut requests).await,
                json!({
                    "jsonrpc": "2.0",
                    "id": wire_id,
                    "result": { "outcome": { "outcome": "cancelled" } }
                })
            );
            assert_no_pending_event(&runtime).await;
        }

        // All three interactive question methods cancel immediately without opening a card.
        for (wire_id, method, expected_result) in [
            (
                4,
                "cursor/ask_question",
                json!({ "outcome": { "outcome": "cancelled" } }),
            ),
            (
                5,
                "_x.ai/ask_user_question",
                json!({ "outcome": "cancelled" }),
            ),
            (
                6,
                "x.ai/ask_user_question",
                json!({ "outcome": "cancelled" }),
            ),
        ] {
            send_incoming_request(
                &runtime,
                wire_id,
                method,
                json!({ "questions": [{ "id": "q1", "prompt": "Proceed?" }] }),
            )
            .await;
            assert_eq!(
                read_peer_response(&mut requests).await,
                json!({
                    "jsonrpc": "2.0",
                    "id": wire_id,
                    "result": expected_result
                })
            );
            assert_no_pending_event(&runtime).await;
        }
        assert!(runtime.inner.pending_requests.lock().await.is_empty());
    }

    #[tokio::test]
    async fn code_review_non_auto_modes_and_ordinary_chats_open_normal_pending_cards() {
        // Non-review chat in full-access + default still opens cards for questions and
        // un-approvable permissions.
        let (ordinary, mut ordinary_requests, _stdout_peer) =
            review_runtime(false, "full-access", "default");
        send_incoming_request(
            &ordinary,
            10,
            "session/request_permission",
            json!({ "toolCall": { "title": "No allow" }, "options": [] }),
        )
        .await;
        assert!(
            timeout(Duration::from_millis(50), ordinary_requests.next_line())
                .await
                .is_err(),
            "non-review must not auto-reply on empty options"
        );
        assert_eq!(
            ordinary
                .inner
                .events_rx
                .lock()
                .await
                .recv()
                .await
                .expect("event")
                .event_type,
            "request.opened"
        );
        send_incoming_request(
            &ordinary,
            11,
            "cursor/ask_question",
            json!({ "questions": [{ "id": "q1", "prompt": "Proceed?" }] }),
        )
        .await;
        assert_eq!(
            ordinary
                .inner
                .events_rx
                .lock()
                .await
                .recv()
                .await
                .expect("event")
                .event_type,
            "user-input.requested"
        );

        // Code review switched to Supervised or Plan restores normal cards.
        let (review, mut review_requests, _stdout_peer) =
            review_runtime(true, "full-access", "default");
        review
            .set_runtime_mode("approval-required")
            .await
            .expect("switch to supervised");
        send_incoming_request(
            &review,
            12,
            "x.ai/ask_user_question",
            json!({ "questions": [{ "question": "Proceed?" }] }),
        )
        .await;
        assert!(
            timeout(Duration::from_millis(50), review_requests.next_line())
                .await
                .is_err()
        );
        assert_eq!(
            review
                .inner
                .events_rx
                .lock()
                .await
                .recv()
                .await
                .expect("event")
                .event_type,
            "user-input.requested"
        );

        review
            .set_runtime_mode("full-access")
            .await
            .expect("switch to full-access");
        review
            .set_interaction_mode("plan")
            .await
            .expect("switch to plan");
        send_incoming_request(
            &review,
            13,
            "session/request_permission",
            json!({
                "toolCall": { "title": "Reject only" },
                "options": [{ "optionId": "reject-once", "kind": "reject_once" }]
            }),
        )
        .await;
        assert!(
            timeout(Duration::from_millis(50), review_requests.next_line())
                .await
                .is_err()
        );
        assert_eq!(
            review
                .inner
                .events_rx
                .lock()
                .await
                .recv()
                .await
                .expect("event")
                .event_type,
            "request.opened"
        );
    }

    #[tokio::test]
    async fn cursor_large_tool_update_under_8mib_completes_normally() {
        let (runtime, mut requests, mut responses) = delivery_runtime(Some("cursor-big-session"));
        let receipt = runtime
            .send_turn_with_receipt(Some("write big file"), Vec::new())
            .await
            .expect("prompt written");
        let request: Value = serde_json::from_str(
            &requests
                .next_line()
                .await
                .expect("request read")
                .expect("prompt request"),
        )
        .expect("json");

        let big_args = "B".repeat(2 * 1024 * 1024 + 64 * 1024);
        let big_line = format!(
            "{{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{{\"sessionId\":\"cursor-big-session\",\"update\":{{\"sessionUpdate\":\"tool_call_update\",\"toolCallId\":\"cursor-big-1\",\"title\":\"Write large file\",\"status\":\"completed\",\"args\":{{\"content\":\"{big_args}\"}}}}}}}}\n"
        );
        let tail_line = format!(
            "{{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{{\"sessionId\":\"cursor-big-session\",\"update\":{{\"sessionUpdate\":\"agent_message_chunk\",\"content\":{{\"type\":\"text\",\"text\":\"Cursor done\"}}}}}}}}\n{{\"jsonrpc\":\"2.0\",\"id\":{},\"result\":{{\"stopReason\":\"end_turn\"}}}}\n",
            request["id"]
        );
        let writer = tokio::spawn(async move {
            responses
                .write_all(big_line.as_bytes())
                .await
                .expect("big line write");
            responses
                .write_all(tail_line.as_bytes())
                .await
                .expect("tail write");
            responses
        });

        let mut events = Vec::new();
        loop {
            let event = timeout(Duration::from_secs(5), async {
                runtime.inner.events_rx.lock().await.recv().await
            })
            .await
            .expect("event in time")
            .expect("event");
            let done = event.event_type == "turn.completed";
            events.push(event);
            if done {
                break;
            }
        }
        let _responses = writer.await.expect("writer task");
        receipt.completion().await.expect("turn ok");
        assert!(events.iter().any(|e| {
            e.event_type == "item.completed"
                && e.payload["itemId"] == "cursor-big-1"
                && e.payload["status"] == "completed"
        }));
        assert!(
            events
                .iter()
                .any(|e| e.event_type == "content.delta" && e.payload["delta"] == "Cursor done")
        );
    }

    #[tokio::test]
    async fn cursor_oversized_session_update_warns_preserves_silence_clock_and_settles_open_tools()
    {
        let (stdout, mut responses) = duplex(1 << 16);
        let (stdin_peer, stdin) = duplex(1 << 16);
        let (stderr, _stderr_peer) = duplex(4096);
        let (connection, incoming) = AcpJsonRpcConnection::spawn(
            stdout,
            stdin,
            stderr,
            AcpConnectionConfig {
                max_stdout_line_bytes: 2048,
                max_stderr_line_bytes: 4096,
                ..AcpConnectionConfig::default()
            },
        );
        let runtime = CursorSessionRuntime::new(
            CursorSessionOptions {
                thread_id: "cursor-oversized-thread".to_owned(),
                cwd: "/workspace".to_owned(),
                runtime_mode: "full-access".to_owned(),
                interaction_mode: "default".to_owned(),
                model: "default".to_owned(),
                resume_session_id: None,
                mcp_servers: Vec::new(),
                code_review: false,
            },
            connection,
            incoming,
        );
        runtime
            .inner
            .provider_session_id
            .try_lock()
            .expect("session lock")
            .replace("cursor-sess-1".to_owned());
        let mut requests = BufReader::new(stdin_peer).lines();

        // Turn 1: pending tool-p (not in open_tool_calls silence clock!), in_progress tool-i,
        // and in_progress tool-fin (which receives a real terminal update later).
        {
            let receipt = runtime
                .send_turn_with_receipt(Some("run tools"), Vec::new())
                .await
                .expect("prompt 1");
            let req: Value = serde_json::from_str(
                &requests
                    .next_line()
                    .await
                    .expect("req")
                    .expect("prompt line"),
            )
            .expect("json");

            let open_tools = concat!(
                "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"cursor-sess-1\",\"update\":{\"sessionUpdate\":\"tool_call\",\"toolCallId\":\"tool-p\",\"title\":\"Pending tool\",\"status\":\"pending\"}}}\n",
                "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"cursor-sess-1\",\"update\":{\"sessionUpdate\":\"tool_call\",\"toolCallId\":\"tool-i\",\"title\":\"Running tool\",\"status\":\"in_progress\"}}}\n",
                "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"cursor-sess-1\",\"update\":{\"sessionUpdate\":\"tool_call\",\"toolCallId\":\"tool-fin\",\"title\":\"Finishing tool\",\"status\":\"in_progress\"}}}\n",
                "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"cursor-sess-1\",\"update\":{\"sessionUpdate\":\"tool_call\",\"toolCallId\":\"tool-fail\",\"title\":\"Failing tool\",\"status\":\"in_progress\"}}}\n"
            );
            responses
                .write_all(open_tools.as_bytes())
                .await
                .expect("open tools");
            // Drain turn.started + 4 item.updated events.
            for _ in 0..5 {
                let _ = timeout(Duration::from_secs(2), async {
                    runtime.inner.events_rx.lock().await.recv().await
                })
                .await
                .expect("event")
                .expect("some");
            }
            // Silence clock open_tool_calls must contain ONLY in_progress tools, NOT pending tool-p.
            {
                let silence_open = lock(&runtime.inner.open_tool_calls);
                assert!(!silence_open.contains("tool-p"));
                assert!(silence_open.contains("tool-i"));
                assert!(silence_open.contains("tool-fin"));
                assert!(silence_open.contains("tool-fail"));
            }

            // Foreign session skip ignored; matching skips for tool-p, tool-fin, and tool-fail warn without closing mid-turn.
            let foreign_skip = format!(
                "{{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{{\"sessionId\":\"other-cursor-sess\",\"update\":{{\"sessionUpdate\":\"tool_call_update\",\"toolCallId\":\"tool-i\",\"args\":\"{}\"}}}}}}\n",
                "x".repeat(3000)
            );
            let skip_p = format!(
                "{{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{{\"sessionId\":\"cursor-sess-1\",\"update\":{{\"sessionUpdate\":\"tool_call_update\",\"toolCallId\":\"tool-p\",\"args\":\"{}\"}}}}}}\n",
                "y".repeat(3000)
            );
            let skip_fin = format!(
                "{{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{{\"sessionId\":\"cursor-sess-1\",\"update\":{{\"sessionUpdate\":\"tool_call_update\",\"toolCallId\":\"tool-fin\",\"args\":\"{}\"}}}}}}\n",
                "z".repeat(3000)
            );
            let skip_fail = format!(
                "{{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{{\"sessionId\":\"cursor-sess-1\",\"update\":{{\"sessionUpdate\":\"tool_call_update\",\"toolCallId\":\"tool-fail\",\"args\":\"{}\"}}}}}}\n",
                "w".repeat(3000)
            );
            responses
                .write_all(format!("{foreign_skip}{skip_p}{skip_fin}{skip_fail}").as_bytes())
                .await
                .expect("skips");

            let warn1 = timeout(Duration::from_secs(2), async {
                runtime.inner.events_rx.lock().await.recv().await
            })
            .await
            .expect("warn1")
            .expect("some");
            assert_eq!(warn1.event_type, "runtime.warning");
            assert_eq!(
                warn1.payload["message"],
                "Skipped an oversized update; the turn continued."
            );
            assert_eq!(warn1.payload["toolCallId"], "tool-p");
            let warn2 = timeout(Duration::from_secs(2), async {
                runtime.inner.events_rx.lock().await.recv().await
            })
            .await
            .expect("warn2")
            .expect("some");
            assert_eq!(warn2.event_type, "runtime.warning");
            assert_eq!(warn2.payload["toolCallId"], "tool-fin");
            let warn3 = timeout(Duration::from_secs(2), async {
                runtime.inner.events_rx.lock().await.recv().await
            })
            .await
            .expect("warn3")
            .expect("some");
            assert_eq!(warn3.event_type, "runtime.warning");
            assert_eq!(warn3.payload["toolCallId"], "tool-fail");

            // Real terminal completion for tool-fin, real terminal failure for tool-fail, + prompt completion.
            let finish = format!(
                "{{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{{\"sessionId\":\"cursor-sess-1\",\"update\":{{\"sessionUpdate\":\"tool_call_update\",\"toolCallId\":\"tool-fin\",\"title\":\"Finishing tool\",\"status\":\"completed\"}}}}}}\n{{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{{\"sessionId\":\"cursor-sess-1\",\"update\":{{\"sessionUpdate\":\"tool_call_update\",\"toolCallId\":\"tool-fail\",\"title\":\"Failing tool\",\"status\":\"failed\"}}}}}}\n{{\"jsonrpc\":\"2.0\",\"id\":{},\"result\":{{\"stopReason\":\"end_turn\"}}}}\n",
                req["id"]
            );
            responses
                .write_all(finish.as_bytes())
                .await
                .expect("finish");

            let mut tail = Vec::new();
            loop {
                let ev = timeout(Duration::from_secs(2), async {
                    runtime.inner.events_rx.lock().await.recv().await
                })
                .await
                .expect("tail")
                .expect("some");
                let done = ev.event_type == "turn.completed";
                tail.push(ev);
                if done {
                    break;
                }
            }
            receipt.completion().await.expect("turn 1 ok");
            let completed: Vec<(&str, &str)> = tail
                .iter()
                .filter(|e| e.event_type == "item.completed")
                .filter_map(|e| {
                    Some((e.payload["itemId"].as_str()?, e.payload["status"].as_str()?))
                })
                .collect();
            assert_eq!(
                completed,
                vec![
                    ("tool-fin", "completed"),
                    ("tool-fail", "failed"),
                    ("tool-p", "completed"),
                ]
            );
        }

        // Turn 2: unknown toolCallId past 4 KiB settles ALL open pending/in_progress tools.
        {
            let receipt = runtime
                .send_turn_with_receipt(Some("unknown skip"), Vec::new())
                .await
                .expect("prompt 2");
            let req: Value = serde_json::from_str(
                &requests
                    .next_line()
                    .await
                    .expect("req2")
                    .expect("prompt2 line"),
            )
            .expect("json");
            let turn2 = format!(
                "{{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{{\"sessionId\":\"cursor-sess-1\",\"update\":{{\"sessionUpdate\":\"tool_call\",\"toolCallId\":\"u-pending\",\"title\":\"Wait\",\"status\":\"pending\"}}}}}}\n{{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{{\"sessionId\":\"cursor-sess-1\",\"update\":{{\"args\":\"{}\",\"sessionUpdate\":\"tool_call_update\",\"toolCallId\":\"u-pending\"}}}}}}\n{{\"jsonrpc\":\"2.0\",\"id\":{},\"result\":{{\"stopReason\":\"end_turn\"}}}}\n",
                "q".repeat(5000),
                req["id"]
            );
            responses.write_all(turn2.as_bytes()).await.expect("turn2");
            let mut events = Vec::new();
            loop {
                let ev = timeout(Duration::from_secs(2), async {
                    runtime.inner.events_rx.lock().await.recv().await
                })
                .await
                .expect("ev")
                .expect("some");
                let done = ev.event_type == "turn.completed";
                events.push(ev);
                if done {
                    break;
                }
            }
            receipt.completion().await.expect("turn 2 ok");
            assert!(events.iter().any(|e| {
                e.event_type == "runtime.warning"
                    && e.payload["message"] == "Skipped an oversized update; the turn continued."
                    && e.payload.get("toolCallId").is_none()
            }));
            assert!(events.iter().any(|e| {
                e.event_type == "item.completed"
                    && e.payload["itemId"] == "u-pending"
                    && e.payload["detail"] == "Wait"
                    && e.payload["status"] == "completed"
            }));
        }
    }

    #[tokio::test]
    async fn cursor_fatal_line_too_long_emits_typed_reason_and_retains_session_load() {
        let (stdout, mut responses) = duplex(1 << 16);
        let (stdin_peer, stdin) = duplex(1 << 16);
        let (stderr, _stderr_peer) = duplex(4096);
        let (connection, incoming) = AcpJsonRpcConnection::spawn(
            stdout,
            stdin,
            stderr,
            AcpConnectionConfig {
                max_stdout_line_bytes: 2048,
                max_stderr_line_bytes: 4096,
                ..AcpConnectionConfig::default()
            },
        );
        let runtime = CursorSessionRuntime::new(
            CursorSessionOptions {
                thread_id: "cursor-fatal-thread".to_owned(),
                cwd: "/workspace".to_owned(),
                runtime_mode: "full-access".to_owned(),
                interaction_mode: "default".to_owned(),
                model: "default".to_owned(),
                resume_session_id: None,
                mcp_servers: Vec::new(),
                code_review: false,
            },
            connection,
            incoming,
        );
        runtime
            .inner
            .provider_session_id
            .try_lock()
            .expect("session lock")
            .replace("cursor-fatal-sess".to_owned());
        let mut requests = BufReader::new(stdin_peer).lines();
        let receipt = runtime
            .send_turn_with_receipt(Some("fatal"), Vec::new())
            .await
            .expect("prompt");
        let req: Value =
            serde_json::from_str(&requests.next_line().await.expect("req").expect("line"))
                .expect("json");
        let oversized = format!(
            "{{\"jsonrpc\":\"2.0\",\"id\":{},\"result\":{{\"blob\":\"{}\"}}}}\n",
            req["id"],
            "x".repeat(4096)
        );
        responses
            .write_all(oversized.as_bytes())
            .await
            .expect("write");
        let _ = receipt.completion().await.expect_err("fatal line_too_long");

        let mut completed = None;
        let mut exited = None;
        while completed.is_none() || exited.is_none() {
            let ev = timeout(Duration::from_secs(2), async {
                runtime.inner.events_rx.lock().await.recv().await
            })
            .await
            .expect("ev")
            .expect("some");
            match ev.event_type.as_str() {
                "turn.completed" => completed = Some(ev.payload),
                "session.exited" => exited = Some(ev.payload),
                _ => {}
            }
        }
        let expected_body = "The agent sent a single update larger than BiBCode's 8 MiB limit, so this turn stopped. Send your next message to continue.";
        let completed = completed.unwrap();
        let exited = exited.unwrap();
        assert_eq!(completed["errorReason"], "line_too_long");
        assert_eq!(completed["errorClass"], "transport_error");
        assert_eq!(completed["errorMessage"], expected_body);
        assert!(
            !completed["errorMessage"]
                .as_str()
                .unwrap()
                .contains("lost its connection")
        );
        assert_eq!(exited["errorReason"], "line_too_long");
        assert_eq!(exited["reason"], expected_body);
        assert!(
            !exited["reason"]
                .as_str()
                .unwrap()
                .contains("lost its connection")
        );

        // Characterization: Cursor retains `session/load` when resuming a saved session.
        let (stdout2, mut responses2) = duplex(1 << 16);
        let (stdin_peer2, stdin2) = duplex(1 << 16);
        let (stderr2, _stderr_peer2) = duplex(4096);
        let (conn2, inc2) =
            AcpJsonRpcConnection::spawn(stdout2, stdin2, stderr2, AcpConnectionConfig::default());
        let resumed = CursorSessionRuntime::new(
            CursorSessionOptions {
                thread_id: "cursor-fatal-thread".to_owned(),
                cwd: "/workspace".to_owned(),
                runtime_mode: "full-access".to_owned(),
                interaction_mode: "default".to_owned(),
                model: "default".to_owned(),
                resume_session_id: Some("cursor-fatal-sess".to_owned()),
                mcp_servers: Vec::new(),
                code_review: false,
            },
            conn2,
            inc2,
        );
        let mut reqs2 = BufReader::new(stdin_peer2).lines();
        let start = tokio::spawn(async move { resumed.start().await });
        let init: Value = serde_json::from_str(&reqs2.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(init["method"], "initialize");
        responses2
            .write_all(
                format!(
                    "{{\"jsonrpc\":\"2.0\",\"id\":{},\"result\":{{\"protocolVersion\":1,\"agentCapabilities\":{{\"loadSession\":true}}}}}}\n",
                    init["id"]
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        let auth: Value = serde_json::from_str(&reqs2.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(auth["method"], "authenticate");
        responses2
            .write_all(
                format!(
                    "{{\"jsonrpc\":\"2.0\",\"id\":{},\"result\":{{}}}}\n",
                    auth["id"]
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        let load: Value = serde_json::from_str(&reqs2.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(load["method"], "session/load");
        assert_eq!(load["params"]["sessionId"], "cursor-fatal-sess");
        responses2
            .write_all(
                format!(
                    "{{\"jsonrpc\":\"2.0\",\"id\":{},\"result\":{{\"sessionId\":\"cursor-fatal-sess\"}}}}\n",
                    load["id"]
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        let resumed_id = timeout(Duration::from_secs(2), start)
            .await
            .expect("start completes")
            .unwrap()
            .expect("cursor session/load start");
        assert_eq!(resumed_id, "cursor-fatal-sess");
    }

    #[tokio::test]
    async fn reused_wire_id_retires_previous_handle_and_writes_zero_bytes_on_old_reply() {
        let (stdout, mut responses) = duplex(1 << 16);
        let (stdin_peer, stdin) = duplex(1 << 16);
        let (stderr, _stderr_peer) = duplex(4096);
        let (conn, inc) =
            AcpJsonRpcConnection::spawn(stdout, stdin, stderr, AcpConnectionConfig::default());
        let runtime = CursorSessionRuntime::new(
            CursorSessionOptions {
                thread_id: "cursor-reuse-thread".to_owned(),
                cwd: "/workspace".to_owned(),
                runtime_mode: "approval-required".to_owned(),
                interaction_mode: "default".to_owned(),
                model: "default".to_owned(),
                resume_session_id: None,
                mcp_servers: Vec::new(),
                code_review: false,
            },
            conn,
            inc,
        );
        let mut reqs = BufReader::new(stdin_peer).lines();
        for title in ["first cmd", "second cmd"] {
            let line = format!(
                "{{\"jsonrpc\":\"2.0\",\"id\":7,\"method\":\"session/request_permission\",\"params\":{{\"toolCall\":{{\"title\":\"{title}\"}},\"options\":[{{\"optionId\":\"allow\",\"kind\":\"allow_once\"}}]}}}}\n"
            );
            responses.write_all(line.as_bytes()).await.unwrap();
        }
        let first = timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("first timeout")
            .expect("first event");
        let first_id = first.request_id.expect("first request_id");
        // Retiring the superseded wire ID emits an expiry event for its public ID before opening
        // the replacement so the old UI card never stays stuck open.
        let first_expired = timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("first expired timeout")
            .expect("first expired event");
        assert_eq!(first_expired.event_type, "request.resolved");
        assert_eq!(first_expired.request_id.as_deref(), Some(first_id.as_str()));
        assert_eq!(first_expired.payload["decision"], "expired");
        let second = timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("second timeout")
            .expect("second event");
        let second_id = second.request_id.expect("second request_id");
        assert_ne!(first_id, second_id);

        // Answering the retired handle MUST fail with PendingRequestNotFound and write ZERO bytes.
        let err = runtime
            .respond_to_request(&first_id, "accept")
            .await
            .expect_err("retired handle must fail");
        assert!(
            matches!(err, CursorRuntimeError::PendingRequestNotFound { ref request_id } if request_id == &first_id),
            "expected PendingRequestNotFound, got {err:?}"
        );
        assert!(
            timeout(Duration::from_millis(40), reqs.next_line())
                .await
                .is_err(),
            "answering retired handle must write zero bytes to wire"
        );

        // Answering the active replacement handle writes its wire reply cleanly.
        runtime
            .respond_to_request(&second_id, "accept")
            .await
            .expect("replacement handle succeeds");
        let reply: Value = serde_json::from_str(&reqs.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(reply["id"], 7);
        let second_resolved = timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("second resolved timeout")
            .expect("second resolved event");
        assert_eq!(second_resolved.event_type, "request.resolved");

        // Now test a replacement arriving WHILE an in-flight reply is paused right between
        // removing the old handle from `pending_requests` and enqueuing onto the ACP writer:
        // the generation check MUST reject the stale reply with ZERO wire bytes written!
        responses
            .write_all(
                b"{\"jsonrpc\":\"2.0\",\"id\":8,\"method\":\"session/request_permission\",\"params\":{\"toolCall\":{\"title\":\"cmd-a\"},\"options\":[{\"optionId\":\"allow-a\",\"kind\":\"allow_once\"}]}}\n",
            )
            .await
            .unwrap();
        let third = timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("third timeout")
            .expect("third event");
        assert_eq!(third.event_type, "request.opened");
        let third_id = third.request_id.expect("third request_id");

        let entered = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        *runtime
            .inner
            .before_reply_enqueue
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) =
            Some((entered.clone(), release.clone()));
        let rt_reply = runtime.clone();
        let third_id_clone = third_id.clone();
        let in_flight =
            tokio::spawn(
                async move { rt_reply.respond_to_request(&third_id_clone, "accept").await },
            );
        timeout(Duration::from_secs(2), entered.notified())
            .await
            .expect("reply reached pause before enqueue");

        // While the first reply is paused in flight, Cursor reuses wire ID 8 for a new ask.
        responses
            .write_all(
                b"{\"jsonrpc\":\"2.0\",\"id\":8,\"method\":\"session/request_permission\",\"params\":{\"toolCall\":{\"title\":\"cmd-b\"},\"options\":[{\"optionId\":\"allow-b\",\"kind\":\"allow_once\"}]}}\n",
            )
            .await
            .unwrap();
        let fourth = timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("fourth timeout")
            .expect("fourth event");
        let fourth_id = fourth.request_id.expect("fourth request_id");
        assert_ne!(third_id, fourth_id);

        // Unpause the stale in-flight reply: it MUST fail with PendingRequestNotFound and write ZERO bytes.
        release.notify_one();
        let stale_err = in_flight
            .await
            .unwrap()
            .expect_err("superseded in-flight reply must fail");
        assert!(
            matches!(stale_err, CursorRuntimeError::PendingRequestNotFound { ref request_id } if request_id == &third_id),
            "expected PendingRequestNotFound, got {stale_err:?}"
        );
        assert!(
            timeout(Duration::from_millis(40), reqs.next_line())
                .await
                .is_err(),
            "superseded in-flight reply must write zero bytes to wire"
        );
    }
}
