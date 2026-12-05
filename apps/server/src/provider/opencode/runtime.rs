use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{
        Arc, Mutex as StdMutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use reqwest::header::{AUTHORIZATION, HeaderMap, HeaderValue};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use thiserror::Error;
use tokio::{
    sync::{Mutex, mpsc},
    task::JoinHandle,
};
use tokio_util::sync::CancellationToken;
use url::Url;
use uuid::Uuid;

use crate::activity::{
    ActivityCapabilities, ActivityHistoryRecovery, ActivityObservationState, ActivitySection,
    ActivitySectionHealth, ProviderActivityMutation,
};

use crate::provider::{
    OptionRefusal, RefusedOption, option_needs_value_refusal, option_on_or_off_refusal,
    option_without_id_refusal, options_conflict_refusal, options_need_model_refusal,
    unsupported_option_refusal,
};

use super::{
    activity::{MAX_LINEAGE_DEPTH, OpenCodeActivityTracker, TEXT_COALESCE_MS, valid_key},
    model::{
        FAST_MODE_LABEL, OpenCodeChildSessionDto, OpenCodeMessageDto, OpenCodeSessionStatusDto,
        OpenCodeStatusMapDto, VARIANT_LABEL, infer_default_variant, merge_assistant_text,
        parse_model_slug,
    },
    sse::OpenCodeSseDecoder,
    v2::{self, FormField, V2Output, V2TurnTranslator},
    v2_activity::{self, V2ActivityNormalizer},
};

const PROVIDER: &str = "opencode";
const FIXED_EVENT_TIME: &str = "2026-07-10T00:00:00.000Z";
const RECONCILIATION_HINT_CAPACITY: usize = 1;
const RECONCILIATION_DEBOUNCE: Duration = Duration::from_millis(250);
const RECONCILIATION_DEFERRED_DELAY: Duration = Duration::from_millis(10);
const RECONCILIATION_TIMEOUT: Duration = Duration::from_secs(5);
/// Bounds each request of an OpenCode 2 rewind, which the provider supervisor awaits.
const REWIND_REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
/// Bounds the whole history scan that finds a rewind's target, however many pages it reads.
const REWIND_SCAN_TIMEOUT: Duration = Duration::from_secs(30);
/// Shown while a rewind's outcome is unknown; reverting again settles it.
const UNFINISHED_REVERT: &str =
    "A checkpoint revert didn't finish. Revert to that checkpoint again to finish it.";
/// OpenCode 2's largest message-list page.
const MESSAGE_PAGE_LIMIT: usize = 200;
/// Bounds the OpenCode 2 skill and command reads that route a slash invocation.
const SLASH_CATALOG_TIMEOUT: Duration = Duration::from_secs(5);
const RECONCILIATION_RETRY_MIN: Duration = Duration::from_millis(100);
const RECONCILIATION_RETRY_MAX: Duration = Duration::from_secs(2);
const RECONCILIATION_CHILD_LIMIT: usize = 50;
const RECONCILIATION_HISTORY_LIMIT: usize = 200;
const RECONCILIATION_MUTATION_LIMIT: usize = 256;
const RECONCILIATION_SCOPE_MUTATION_COUNT: usize = 3;
const RECONCILIATION_RECORD_MUTATION_LIMIT: usize =
    RECONCILIATION_MUTATION_LIMIT - RECONCILIATION_SCOPE_MUTATION_COUNT;
const RECONCILIATION_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const RECONCILIATION_HISTORY_SLICE_BUDGET: usize = 4;
const ACTIVITY_TEXT_COALESCE_DELAY: Duration = Duration::from_millis(TEXT_COALESCE_MS);

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenCodeSessionSnapshot {
    pub thread_id: String,
    pub turns: Vec<Value>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenCodeRuntimeEvent {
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub native_event_id: Option<String>,
    #[serde(skip)]
    pub activity: Vec<ProviderActivityMutation>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenCodeRuntimeEventStableView {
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

impl OpenCodeRuntimeEvent {
    #[must_use]
    pub fn stable_view(&self) -> OpenCodeRuntimeEventStableView {
        OpenCodeRuntimeEventStableView {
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
pub enum OpenCodeRuntimeError {
    #[error("OpenCode HTTP request failed: {0}")]
    Http(String),
    #[error("OpenCode response was invalid: {0}")]
    InvalidResponse(String),
    /// The session refuses a turn's options: their shape, or a value the selected model does not
    /// advertise. The same request is refused again on every retry.
    #[error("{0}")]
    UnsupportedOption(RefusedOption),
    #[error("Unknown pending question id {0}")]
    UnknownQuestion(String),
    #[error("Unknown pending permission id {0}")]
    UnknownPermission(String),
    #[error("A response for pending request {0} is already in flight")]
    ResponseInFlight(String),
    #[error("OpenCode is still reconciling pending request {0} after reconnecting; please retry")]
    RecoveryPending(String),
    #[error(
        "Pending request {0} was already settled by another response while local delivery failed"
    )]
    SettledExternally(String),
    #[error("Session is not started")]
    MissingSession,
    /// A request failed before the turn itself was submitted, so it was not sent.
    #[error("OpenCode request failed before the turn was sent: {0}")]
    NotSent(String),
    /// OpenCode answered the turn's own request with a 4xx, so it did not accept the turn.
    #[error("OpenCode refused this message: {0}")]
    RequestRefused(String),
    /// OpenCode answered the turn's own request with 408 or 429: it did not accept the turn, and
    /// it may be sent again, after `retry_after` when OpenCode named it.
    /// OpenCode already has the delivery's message, so it is not sent again.
    #[error("OpenCode already has this message")]
    AlreadyDelivered,
    #[error("OpenCode could not take this message yet: {detail}")]
    RetryLater {
        detail: String,
        retry_after: Option<Duration>,
    },
}

/// How long the lookup before a delivery's send may take; a stalled one would hold the thread's
/// delivery, so it ends as not sent and the delivery is retried.
const DELIVERY_LOOKUP_TIMEOUT: Duration = Duration::from_secs(10);
/// Bounds the model-catalog read a prompt makes once for the context meter's maximum.
const CONTEXT_WINDOW_LOOKUP_TIMEOUT: Duration = Duration::from_secs(2);
/// A resume's read of the pending asks (or the session tree) that failed is tried again, off
/// the event pump, after a backoff that doubles from the first delay up to the longest, for at
/// most `RESUME_READ_ATTEMPTS` reads once the event stream is connected.
const RESUME_READ_RETRY_FIRST: Duration = Duration::from_millis(250);
const RESUME_READ_RETRY_LONGEST: Duration = Duration::from_secs(10);
const RESUME_READ_ATTEMPTS: usize = 8;
/// How long a resumed session waits, once its event stream opens, for OpenCode's
/// `server.connected` before its ask read counts as failed, so its queue is not held for good
/// (#187).
const SUBSCRIPTION_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
/// How many OpenCode 1 settlements of asks not routed yet are remembered for a recovery read.
const MAX_TRACKED_SETTLEMENTS: usize = 256;
/// The bound on a request made for the event stream (a form cancel, a failed message's removal,
/// a best-effort read). The client sets no request timeout, since the event stream is a single
/// long-lived response; each other request carries its own bound so a stalled one cannot hold
/// what waits on it.
const SIDE_REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
/// How long OpenCode may take to answer the event stream's request with its headers.
const EVENT_STREAM_CONNECT_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Default)]
struct BoundedIdSet {
    ids: HashSet<String>,
    order: std::collections::VecDeque<String>,
}

impl BoundedIdSet {
    fn contains(&self, id: &str) -> bool {
        self.ids.contains(id)
    }

    fn insert(&mut self, id: String) -> bool {
        if self.ids.contains(&id) {
            return false;
        }
        while self.order.len() >= MAX_TRACKED_SETTLEMENTS {
            if let Some(oldest) = self.order.pop_front() {
                self.ids.remove(&oldest);
            }
        }
        self.ids.insert(id.clone());
        self.order.push_back(id);
        true
    }

    fn clear(&mut self) {
        self.ids.clear();
        self.order.clear();
    }

    fn iter(&self) -> impl Iterator<Item = &String> {
        self.ids.iter()
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum AutoDeclineKind {
    V1Permission,
    V1Question,
    V2Permission,
    V2Form,
}

fn claim_auto_decline(
    v2: &mut V2State,
    kind: AutoDeclineKind,
    request_id: &str,
) -> Option<CancellationToken> {
    if v2.auto_decline_settled.contains(request_id) {
        return None;
    }
    match kind {
        AutoDeclineKind::V1Permission | AutoDeclineKind::V1Question => {
            if v2.v1_settled.contains(request_id) {
                return None;
            }
        }
        AutoDeclineKind::V2Permission | AutoDeclineKind::V2Form => {
            if v2.settled.contains(request_id) {
                return None;
            }
        }
    }
    if v2.auto_decline_in_flight.contains_key(request_id) {
        return None;
    }
    let settled_token = CancellationToken::new();
    v2.auto_decline_in_flight
        .insert(request_id.to_owned(), settled_token.clone());
    Some(settled_token)
}

fn record_auto_decline_settlement(
    v2: &mut V2State,
    kind: AutoDeclineKind,
    request_id: &str,
) -> bool {
    v2.auto_decline_unsettled_listed.remove(request_id);
    let newly_settled = v2.auto_decline_settled.insert(request_id.to_owned());
    match kind {
        AutoDeclineKind::V1Permission | AutoDeclineKind::V1Question => {
            v2.v1_settled.insert(request_id.to_owned());
        }
        AutoDeclineKind::V2Permission | AutoDeclineKind::V2Form => {
            v2.settled.insert(request_id.to_owned());
        }
    }
    newly_settled
}

async fn within_rewind_deadline<T>(
    request: impl std::future::Future<Output = Result<T, OpenCodeRuntimeError>>,
) -> Result<T, OpenCodeRuntimeError> {
    tokio::time::timeout(REWIND_REQUEST_TIMEOUT, request)
        .await
        .unwrap_or_else(|_| {
            Err(OpenCodeRuntimeError::Http(
                "OpenCode did not answer in time".to_owned(),
            ))
        })
}

/// Sends a request made for the event stream within `SIDE_REQUEST_TIMEOUT`; a non-success status
/// is an error.
async fn bounded_send(request: reqwest::RequestBuilder) -> Result<(), String> {
    let response = tokio::time::timeout(SIDE_REQUEST_TIMEOUT, request.send())
        .await
        .map_err(|_| "timed out".to_owned())?
        .map_err(|error| error.to_string())?;
    if response.status().is_success() {
        Ok(())
    } else {
        Err(format!("HTTP {}", response.status()))
    }
}

/// The questions of an OpenCode 1 question request, as BiBCode shows them.
/// Preserves the header as the question ID when unique and non-empty, and disambiguates repeated
/// or empty headers by index so distinct questions never overwrite each other in drafts/receipts.
fn v1_questions(request: &Value) -> Vec<Value> {
    let mut used_ids = HashSet::new();
    request
        .get("questions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .enumerate()
        .map(|(index, question)| {
            let header = question
                .get("header")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let id = if !header.is_empty() && used_ids.insert(header.to_owned()) {
                header.to_owned()
            } else {
                let base = if header.is_empty() {
                    format!("q{index}")
                } else {
                    format!("{header}_{index}")
                };
                let mut candidate = base.clone();
                let mut suffix = 1usize;
                while !used_ids.insert(candidate.clone()) {
                    candidate = format!("{base}_{suffix}");
                    suffix += 1;
                }
                candidate
            };
            json!({
                "id": id,
                "header": question.get("header").cloned().unwrap_or(Value::String(String::new())),
                "question": question.get("question").cloned().unwrap_or(Value::String(String::new())),
                "options": question.get("options").cloned().unwrap_or(Value::Array(Vec::new())),
            })
        })
        .collect()
}

/// What an OpenCode 1 permission request asks for, as shown to the user.
fn v1_permission_detail(request: &Value) -> String {
    let permission = request
        .get("permission")
        .and_then(Value::as_str)
        .unwrap_or("tool");
    let patterns = request
        .get("patterns")
        .and_then(Value::as_array)
        .map(|values| {
            values
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(", ")
        })
        .unwrap_or_default();
    if patterns.is_empty() {
        permission.to_owned()
    } else {
        format!("{permission}: {patterns}")
    }
}

/// The id of an OpenCode 1 permission or question request.
fn v1_request_id(request: &Value) -> Option<&str> {
    request
        .get("id")
        .or_else(|| request.get("requestID"))
        .and_then(Value::as_str)
}

/// A failed HTTP request made before the turn's own request did not send the turn.
fn not_sent(error: OpenCodeRuntimeError) -> OpenCodeRuntimeError {
    match error {
        OpenCodeRuntimeError::Http(detail) => OpenCodeRuntimeError::NotSent(detail),
        error => error,
    }
}

/// The turn's own request failed in transport: one whose connection never opened was not sent,
/// and any later failure may have followed acceptance.
fn turn_transport_error(error: reqwest::Error) -> OpenCodeRuntimeError {
    if error.is_connect() {
        OpenCodeRuntimeError::NotSent(error.to_string())
    } else {
        OpenCodeRuntimeError::Http(error.to_string())
    }
}

/// The turn's own request was answered with an error. A 408 or 429 was not accepted and may be
/// sent again; any other 4xx is a refusal; a server or gateway error may have followed acceptance.
fn turn_status_error(response: &reqwest::Response, request: &str) -> OpenCodeRuntimeError {
    let status = response.status();
    let detail = format!("{request} returned HTTP {status}");
    if matches!(
        status,
        reqwest::StatusCode::REQUEST_TIMEOUT | reqwest::StatusCode::TOO_MANY_REQUESTS
    ) {
        OpenCodeRuntimeError::RetryLater {
            detail,
            retry_after: retry_after(response.headers()),
        }
    } else if status.is_client_error() {
        OpenCodeRuntimeError::RequestRefused(detail)
    } else {
        OpenCodeRuntimeError::Http(detail)
    }
}

/// A `Retry-After` header, in seconds or as an HTTP date.
fn retry_after(headers: &reqwest::header::HeaderMap) -> Option<Duration> {
    let value = headers
        .get(reqwest::header::RETRY_AFTER)?
        .to_str()
        .ok()?
        .trim();
    value
        .parse::<u64>()
        .map(Duration::from_secs)
        .ok()
        .or_else(|| {
            httpdate::parse_http_date(value)
                .ok()?
                .duration_since(std::time::SystemTime::now())
                .ok()
        })
}

/// A message lookup answered with an error. A 408 or 429 keeps OpenCode's `Retry-After`, so a
/// delivery that looks its message up first waits as asked.
fn lookup_status_error(response: &reqwest::Response) -> OpenCodeRuntimeError {
    match turn_status_error(response, "message lookup") {
        retry @ OpenCodeRuntimeError::RetryLater { .. } => retry,
        _ => OpenCodeRuntimeError::Http(format!(
            "message lookup returned HTTP {}",
            response.status()
        )),
    }
}

/// Whether OpenCode never accepted the turn's own request.
fn turn_was_not_accepted(error: &OpenCodeRuntimeError) -> bool {
    matches!(
        error,
        OpenCodeRuntimeError::NotSent(_)
            | OpenCodeRuntimeError::RequestRefused(_)
            | OpenCodeRuntimeError::RetryLater { .. }
    )
}

impl OptionRefusal for OpenCodeRuntimeError {
    fn refused_option(&self) -> Option<&RefusedOption> {
        match self {
            Self::UnsupportedOption(refused) => Some(refused),
            _ => None,
        }
    }
}

impl OpenCodeRuntimeError {
    fn refused(detail: impl Into<String>, refusal: impl Into<String>) -> Self {
        Self::UnsupportedOption(RefusedOption::new(detail, refusal))
    }
}

#[derive(Clone)]
pub struct OpenCodeSessionRuntime {
    inner: Arc<RuntimeInner>,
    _external_owner: Option<Arc<RuntimeOwnerLiveness>>,
}

struct RuntimeInner {
    client: reqwest::Client,
    base_url: String,
    thread_id: String,
    directory: String,
    model: Mutex<Option<(String, String)>>,
    selected_variant: Mutex<Option<String>>,
    agent: Option<String>,
    runtime_mode: Mutex<String>,
    session_id: Mutex<Option<String>>,
    active_turn_id: Mutex<Option<String>>,
    active_user_message_id: Mutex<Option<String>>,
    assistant_message_ids: Mutex<HashSet<String>>,
    assistant_text: Mutex<HashMap<String, String>>,
    events_tx: mpsc::UnboundedSender<OpenCodeRuntimeEvent>,
    events_rx: Mutex<mpsc::UnboundedReceiver<OpenCodeRuntimeEvent>>,
    event_stream_ended: CancellationToken,
    /// Numbers the events; held while one is sent, so the order they are numbered in is the
    /// order they are received in.
    event_counter: Mutex<u64>,
    /// Set, under `event_counter`, once `session.exited` was sent: nothing is sent after it.
    /// A reconciliation still running when the event stream ends would otherwise publish a
    /// snapshot calling the exited session live.
    events_sealed: AtomicBool,
    /// Latest `event_counter` sequence at which each `request_id` was emitted as opened
    /// (`request.opened` / `user-input.requested`) so `requests.listed` never expires a live
    /// request opened via SSE after the recovery list read started (#451, #456).
    opened_request_events: StdMutex<HashMap<String, u64>>,
    /// Ref-counted request IDs whose reply handlers are currently transitioning from `answering`
    /// to queueing their settlement event (`request.resolved` / `user-input.resolved`) onto
    /// `events_tx`, checked under `event_counter` in `emit_listed_since` so `requests.listed` can
    /// never expire an accepted reply before its settlement event enters the FIFO channel
    /// (#451, #456).
    settling_in_flight: StdMutex<HashMap<String, usize>>,
    pending_questions: Mutex<HashMap<String, PendingQuestion>>,
    v1_question_sync: Mutex<V1QuestionSync>,
    pending_permissions: Mutex<HashMap<String, Option<String>>>,
    v1_permission_sync: Mutex<V1PermissionSync>,
    event_pump: Mutex<Option<JoinHandle<()>>>,
    reconciliation_hint_tx: mpsc::Sender<()>,
    reconciliation_requests: StdMutex<ReconciliationRequestState>,
    reconciliation_task: StdMutex<Option<JoinHandle<()>>>,
    reconciliation_cancellation: CancellationToken,
    activity_flush_generation: AtomicU64,
    activity_flush_task: StdMutex<Option<ActivityFlushTask>>,
    activity_flush_gate: Mutex<()>,
    owner_state: Arc<RuntimeOwnerState>,
    activity: Mutex<OpenCodeRuntimeActivityState>,
    /// The server speaks the OpenCode 2 `/api/*` wire. Set once, before `start` or `resume`.
    protocol_v2: AtomicBool,
    /// Coherent snapshot of resumed ask-recovery completeness AND OpenCode 1 listed ask IDs
    /// whose session ownership is unresolved (missing/empty `sessionID` or incomplete
    /// child-session resolution), kept behind one mutex so a responder never observes a torn
    /// `(is_unowned == false, incomplete == false)` window during a reread (#451, #456).
    v1_recovery_state: StdMutex<V1RecoveryState>,
    /// Single-flight gate for bounded on-demand OpenCode 1 list rereads triggered when a user
    /// clicks a persisted ask whose ownership was still unresolved after initial retries (#451, #456).
    v1_reread_in_flight: AtomicBool,
    code_review: AtomicBool,
    /// Cancelled and replaced whenever a turn starts or ends so a stale auto-decline retry worker
    /// never interrupts a subsequent turn.
    auto_decline_turn_cancellation: StdMutex<CancellationToken>,
    /// Serializes new user turn admission against an exhausted auto-decline worker's final
    /// ownership check and session-wide interrupt.
    auto_decline_interrupt_gate: Mutex<()>,
    v2: Mutex<V2State>,
    /// Serializes OpenCode 2 rewinds with the settling a prompt does first, so each unsettled
    /// revert is accounted for once.
    v2_rewind: Mutex<()>,
}

#[derive(Default)]
struct V1RecoveryState {
    incomplete: bool,
    unowned_listed_ids: HashSet<String>,
}

struct SettlingRequestGuard {
    inner: Arc<RuntimeInner>,
    request_id: String,
}

impl Drop for SettlingRequestGuard {
    fn drop(&mut self) {
        let mut settling = self
            .inner
            .settling_in_flight
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(count) = settling.get_mut(&self.request_id) {
            if *count <= 1 {
                settling.remove(&self.request_id);
            } else {
                *count -= 1;
            }
        }
    }
}

/// OpenCode 2 session state: the root-turn translator, the asks waiting for an answer (keyed by
/// request or form id, with the turn and the session that asked), and the model and agent last
/// sent to the session.
#[derive(Clone, Debug)]
struct SettledOutcome {
    disposition: crate::provider::UserInputResponseDisposition,
    /// Provider-confirmed answers when explicitly supplied by SSE (`None` on dismiss/cancel or
    /// events that omit an answer payload; `Some({})` when an explicit empty answer was recorded).
    answers: Option<Value>,
}

fn v1_extract_validated_ids(items: &[Value]) -> Option<Vec<String>> {
    let mut ids = Vec::with_capacity(items.len());
    for item in items {
        let id = v1_request_id(item).filter(|value| !value.is_empty())?;
        ids.push(id.to_owned());
    }
    Some(ids)
}

fn v2_request_id(item: &Value) -> Option<&str> {
    item.get("id")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
}

fn v2_extract_validated_ids(items: &[Value]) -> Option<Vec<String>> {
    let mut ids = Vec::with_capacity(items.len());
    for item in items {
        let id = v2_request_id(item)?;
        ids.push(id.to_owned());
    }
    Some(ids)
}

fn sse_user_input_outcome_conflicts(
    sent_ok: bool,
    is_skip_or_cancel_only: bool,
    expected_sse_answers: &Value,
    sse_outcome: Option<&SettledOutcome>,
) -> bool {
    let Some(outcome) = sse_outcome else {
        return false;
    };
    if outcome.disposition.is_skip_or_cancel() != is_skip_or_cancel_only {
        return true;
    }
    if is_skip_or_cancel_only {
        return false;
    }
    if !sent_ok {
        return outcome.answers.as_ref() != Some(expected_sse_answers);
    }
    outcome
        .answers
        .as_ref()
        .is_some_and(|confirmed| confirmed != expected_sse_answers)
}

fn resolve_settled_user_input_outcome(
    sent_ok: bool,
    is_skip_or_cancel_only: bool,
    caller_answers: Value,
    expected_sse_answers: &Value,
    caller_disposition: Option<crate::provider::UserInputResponseDisposition>,
    sse_outcome: Option<SettledOutcome>,
) -> (Value, Option<crate::provider::UserInputResponseDisposition>) {
    let Some(outcome) = sse_outcome else {
        if !sent_ok {
            return (json!({}), None);
        }
        return (
            if is_skip_or_cancel_only {
                json!({})
            } else {
                caller_answers
            },
            caller_disposition,
        );
    };
    if outcome.disposition.is_skip_or_cancel() {
        let final_disposition = if sent_ok && is_skip_or_cancel_only {
            caller_disposition.or(Some(outcome.disposition))
        } else {
            Some(outcome.disposition)
        };
        return (json!({}), final_disposition);
    }
    if is_skip_or_cancel_only {
        return (
            outcome.answers.unwrap_or_else(|| json!({})),
            Some(outcome.disposition),
        );
    }
    match outcome.answers {
        Some(ref confirmed) if confirmed == expected_sse_answers => {
            (caller_answers, caller_disposition)
        }
        Some(confirmed) => (confirmed, Some(outcome.disposition)),
        None if sent_ok => (
            caller_answers,
            caller_disposition.or(Some(outcome.disposition)),
        ),
        None => (json!({}), Some(outcome.disposition)),
    }
}

/// Normalizes OpenCode v1 `question.replied` SSE answers (`string[][]` ordered by question index,
/// or an already-keyed object) into a question-ID-keyed object for `user-input.resolved` receipts.
fn parse_v1_sse_question_answers(raw: &Value, questions: &[Value]) -> Value {
    if raw.is_object() {
        return raw.clone();
    }
    let Some(entries) = raw.as_array() else {
        return json!({});
    };
    let mut map = serde_json::Map::new();
    for (index, entry) in entries.iter().enumerate() {
        let values: Vec<Value> = match entry {
            Value::Array(items) => items
                .iter()
                .filter_map(|item| {
                    item.as_str()
                        .map(str::trim)
                        .filter(|text| !text.is_empty())
                        .map(|text| Value::String(text.to_owned()))
                })
                .collect(),
            Value::String(text) if !text.trim().is_empty() => {
                vec![Value::String(text.trim().to_owned())]
            }
            _ => Vec::new(),
        };
        if values.is_empty() {
            continue;
        }
        let key = questions
            .get(index)
            .and_then(|question| {
                question
                    .get("id")
                    .and_then(Value::as_str)
                    .or_else(|| question.get("header").and_then(Value::as_str))
            })
            .map(str::to_owned)
            .unwrap_or_else(|| format!("q{index}"));
        map.insert(key, Value::Array(values));
    }
    Value::Object(map)
}

#[derive(Default)]
struct V2State {
    translator: Option<V2TurnTranslator>,
    normalizer: V2ActivityNormalizer,
    permissions: HashMap<String, (Option<String>, String)>,
    forms: HashMap<String, V2PendingForm>,
    /// Asks BiBCode is replying to: OpenCode's own settlement of them is left to the reply, so
    /// the resolution carries BiBCode's decision and is reported once.
    answering: HashSet<String>,
    /// Asks OpenCode settled while BiBCode's reply was in flight: the reply succeeded even if its
    /// HTTP response was lost, carrying the provider-confirmed SSE outcome for forms.
    settled_while_answering: HashMap<String, Option<SettledOutcome>>,
    /// Permissions OpenCode settled via `permission.replied` SSE while BiBCode's reply was in
    /// flight, carrying the provider-confirmed SSE decision when present.
    permission_settled_while_answering: HashMap<String, Option<String>>,
    synced_model: Option<(String, String, Option<String>)>,
    synced_agent: bool,
    /// The runtime mode whose permission rules the session has.
    synced_runtime_mode: Option<String>,
    /// Each model's context window (provider id, model id), read from `GET /api/model`.
    context_windows: HashMap<(String, String), u64>,
    /// The models a read of the catalog answered for: every model it listed, then each selected
    /// model it did not list. `None` until a read succeeds.
    context_windows_answered: Option<HashSet<(String, String)>>,
    /// A resumed session checks for a running execution once its event stream is connected, so
    /// the execution's end cannot slip between the check and the subscription.
    adopt_on_connect: bool,
    /// Asks OpenCode was waiting on when the session resumed, shown once the event stream is
    /// connected and they are confirmed still pending.
    recovered_asks: Vec<(&'static str, String, Value)>,
    /// Forms BiBCode cannot show that OpenCode was waiting on when the session resumed (form id,
    /// session id), cancelled once the event stream is connected, as a live one is.
    recovered_unanswerable: Vec<(String, String)>,
    /// Forms BiBCode cannot show that it already cancelled, so a form seen both on resume and
    /// live is cancelled, and reported, once.
    cancelled_forms: HashSet<String>,
    /// OpenCode 1 asks settled on the event stream since the session resumed, so a recovery read
    /// that still listed them does not show them again.
    v1_settled: BoundedIdSet,
    /// OpenCode 2 asks settled on the event stream, so a recovery read that still listed them
    /// does not route them again.
    settled: BoundedIdSet,
    /// Verified descendant sessions of the OpenCode 1 root session (tracked regardless of whether
    /// Chat Activity is enabled) so V1 code-review auto-decline handles subagent asks.
    v1_verified_children: BoundedIdSet,
    /// Asks currently being auto-declined/cancelled in code-review auto mode, keyed to a
    /// per-request cancellation token signalled on provider settlement.
    auto_decline_in_flight: HashMap<String, CancellationToken>,
    /// Asks confirmed settled (2xx, 404, or provider settlement event) in code-review auto mode.
    auto_decline_settled: BoundedIdSet,
    /// Permissions where auto-decline received HTTP 404 (settled elsewhere, decision unknown), so
    /// a subsequent authoritative `permission.replied` SSE with a confirmed decision can still
    /// record that decision instead of dropping it (#451, #456).
    auto_decline_404_pending_sse: HashSet<String>,
    /// Asks whose code-review auto-decline exhausted retries on a still-listed 404 and whose
    /// fallback turn interrupt did not succeed; kept retryable (`RecoveryPending`) until settled
    /// or absent from a validated list read (#451, #456).
    auto_decline_unsettled_listed: HashSet<String>,
    /// A resumed session reconciles its pending asks once the event stream connects.
    reconcile_asks_on_connect: bool,
    /// Root executions started or ended as the event stream reported them, so an off-pump check
    /// for a running execution knows whether the stream overtook it.
    executions_seen: u64,
    /// The resume's check for a running execution has not answered conclusively, and the stream
    /// has not reported an execution starting or ending: root output gets a turn of its own.
    adopt_pending: bool,
    /// The progress of a checkpoint rewind that has not reported success, counted from BiBCode's
    /// unchanged transcript. See `v2_rollback`.
    rewind: V2RewindProgress,
    /// The last rewind that reported success, as kept with the session: a retry of it (same key,
    /// from a BiBCode transcript that did not record its completion) drops nothing more.
    finished_rewind: Option<V2RewindProgress>,
}

#[derive(Clone, Default, Eq, PartialEq)]
struct V2RewindProgress {
    /// The checkpoint revert's idempotency key: the BiBCode transcript the turns are counted
    /// from. A rewind with another key starts afresh.
    key: Option<String>,
    /// Turns OpenCode is known to have dropped.
    dropped: usize,
    /// A revert whose outcome is unknown: the turns it drops and the user message it staged at.
    unsettled: Option<(usize, String)>,
    /// The rewind reported success.
    finished: bool,
}

impl V2RewindProgress {
    fn for_key(key: &str) -> Self {
        Self {
            key: Some(key.to_owned()),
            ..Self::default()
        }
    }

    /// Turns dropped, or a revert in doubt, that BiBCode's transcript does not show yet.
    fn is_unfinished(&self) -> bool {
        !self.finished && (self.dropped > 0 || self.unsettled.is_some())
    }

    /// The progress as kept in the OpenCode 2 session's metadata (`bibcode.rewind`).
    fn to_json(&self) -> Value {
        let mut record = json!({ "key": self.key, "dropped": self.dropped });
        if let Some((turns, target)) = &self.unsettled {
            record["unsettled"] = json!({ "turns": turns, "target": target });
        }
        if self.finished {
            record["finished"] = json!(true);
        }
        record
    }

    fn from_json(record: &Value) -> Option<Self> {
        let dropped = usize::try_from(record.get("dropped")?.as_u64()?).ok()?;
        let unsettled = match record.get("unsettled") {
            None | Some(Value::Null) => None,
            Some(unsettled) => Some((
                usize::try_from(unsettled.get("turns")?.as_u64()?).ok()?,
                unsettled.get("target")?.as_str()?.to_owned(),
            )),
        };
        Some(Self {
            key: record.get("key").and_then(Value::as_str).map(str::to_owned),
            dropped,
            unsettled,
            finished: record.get("finished").and_then(Value::as_bool) == Some(true),
        })
    }
}

struct V2PendingForm {
    turn_id: Option<String>,
    session_id: String,
    fields: Vec<FormField>,
    questions: Vec<Value>,
}

#[derive(Default)]
struct V1PermissionSync {
    answering: HashSet<String>,
    /// Request ids already settled and emitted by `permission.replied` SSE while local HTTP was
    /// in flight, carrying the provider-confirmed SSE decision when present.
    settled_while_answering: HashMap<String, Option<String>>,
    recently_settled: std::collections::VecDeque<String>,
}

fn permission_wire_reply(decision: &str) -> &'static str {
    match decision {
        "acceptForSession" => "always",
        "accept" => "once",
        _ => "reject",
    }
}

fn v1_permission_decision_from_event(properties: &Value) -> Option<String> {
    let raw = properties
        .get("reply")
        .or_else(|| properties.get("decision"))
        .and_then(Value::as_str)?
        .trim();
    match raw {
        "always" | "acceptForSession" => Some("acceptForSession".to_owned()),
        "once" | "accept" => Some("accept".to_owned()),
        "reject" | "decline" => Some("decline".to_owned()),
        "cancel" => Some("cancel".to_owned()),
        _ => None,
    }
}

impl V1PermissionSync {
    fn mark_settled(&mut self, request_id: &str) {
        if self
            .recently_settled
            .iter()
            .any(|entry| entry == request_id)
        {
            return;
        }
        if self.recently_settled.len() >= 256 {
            self.recently_settled.pop_front();
        }
        self.recently_settled.push_back(request_id.to_owned());
    }

    fn is_settled(&self, request_id: &str) -> bool {
        self.recently_settled
            .iter()
            .any(|entry| entry == request_id)
    }
}

#[derive(Default)]
struct V1QuestionSync {
    answering: HashSet<String>,
    settled_while_answering: HashMap<String, SettledOutcome>,
    /// Bounded record of v1 questions confirmed settled by HTTP reply/reject or SSE, consulted
    /// under lock by recovery so a racing `/question` list cannot reopen a settled prompt.
    recently_settled: std::collections::VecDeque<String>,
}

impl V1QuestionSync {
    fn mark_settled(&mut self, request_id: &str) {
        if self
            .recently_settled
            .iter()
            .any(|entry| entry == request_id)
        {
            return;
        }
        if self.recently_settled.len() >= 256 {
            self.recently_settled.pop_front();
        }
        self.recently_settled.push_back(request_id.to_owned());
    }

    fn is_recently_settled(&self, request_id: &str) -> bool {
        self.recently_settled
            .iter()
            .any(|entry| entry == request_id)
    }
}

struct RuntimeOwnerState {
    active: StdMutex<bool>,
    cancellation: CancellationToken,
}

impl RuntimeOwnerState {
    fn new() -> Self {
        Self {
            active: StdMutex::new(true),
            cancellation: CancellationToken::new(),
        }
    }

    fn is_active(&self) -> bool {
        *self
            .active
            .lock()
            .expect("OpenCode runtime owner-state mutex poisoned")
    }

    fn deactivate(&self) {
        let mut active = self
            .active
            .lock()
            .expect("OpenCode runtime owner-state mutex poisoned");
        if *active {
            *active = false;
            self.cancellation.cancel();
        }
    }
}

struct RuntimeOwnerLiveness {
    state: Arc<RuntimeOwnerState>,
}

impl Drop for RuntimeOwnerLiveness {
    fn drop(&mut self) {
        self.state.deactivate();
    }
}

impl Drop for RuntimeInner {
    fn drop(&mut self) {
        self.reconciliation_cancellation.cancel();
        let task = self
            .activity_flush_task
            .get_mut()
            .expect("OpenCode activity flush task mutex poisoned")
            .take();
        if let Some(task) = task {
            task.cancellation.cancel();
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                runtime.spawn(async move {
                    let _ = task.handle.await;
                });
            } else {
                task.handle.abort();
            }
        }
    }
}

#[derive(Clone)]
struct PendingQuestion {
    turn_id: Option<String>,
    questions: Vec<Value>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum EndpointSupport {
    Unknown,
    Supported,
    Unsupported,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum OpenCodeEventRoute {
    Root,
    VerifiedChild,
    Foreign,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum PayloadSessionIdentity<'a> {
    Agreed(&'a str),
    Missing,
    Conflicting,
}

struct ActivityFlushTask {
    cancellation: CancellationToken,
    handle: JoinHandle<()>,
}

#[derive(Clone, Debug)]
struct ReconciliationHint {
    immediate: bool,
    force_history: bool,
    dirty_session_ids: HashSet<String>,
}

impl ReconciliationHint {
    fn consume_accepted_snapshot(&mut self) {
        self.force_history = false;
        self.dirty_session_ids.clear();
    }
}

struct ReconciliationRequestState {
    pending_hint: Option<ReconciliationHint>,
    identity: ReconciliationIdentityState,
}

struct ReconciliationIdentityState {
    activity_head: [u8; 32],
    last_reconciliation_fingerprint: Option<[u8; 32]>,
    last_reconciliation_occurrence: Option<[u8; 32]>,
    last_reconciliation_activity_head: Option<[u8; 32]>,
}

impl ReconciliationIdentityState {
    fn new(thread_id: &str, revision: u64) -> Self {
        Self {
            activity_head: initial_reconciliation_causal_head(thread_id, revision),
            last_reconciliation_fingerprint: None,
            last_reconciliation_occurrence: None,
            last_reconciliation_activity_head: None,
        }
    }

    fn reconciliation_occurrence(&mut self, activity: &[ProviderActivityMutation]) -> [u8; 32] {
        let fingerprint = activity_batch_fingerprint(activity);
        if self.last_reconciliation_fingerprint == Some(fingerprint)
            && self.last_reconciliation_activity_head == Some(self.activity_head)
        {
            return self
                .last_reconciliation_occurrence
                .expect("matching reconciliation fingerprint has an occurrence");
        }

        let occurrence = next_reconciliation_causal_occurrence(&self.activity_head, &fingerprint);
        self.activity_head =
            next_activity_causal_head(&self.activity_head, b"reconciliation", &fingerprint);
        self.last_reconciliation_fingerprint = Some(fingerprint);
        self.last_reconciliation_occurrence = Some(occurrence);
        self.last_reconciliation_activity_head = Some(self.activity_head);
        occurrence
    }

    fn observe_activity(&mut self, activity: &[ProviderActivityMutation]) {
        let fingerprint = activity_batch_fingerprint(activity);
        self.activity_head =
            next_activity_causal_head(&self.activity_head, b"provider-event", &fingerprint);
    }
}

#[derive(Clone, Debug, Default)]
struct ReconciliationHistoryCursor {
    signature: String,
    message_index: usize,
    part_index: usize,
}

struct OpenCodeRuntimeActivityState {
    agent_activity_enabled: bool,
    generation: u64,
    reconciliation_pass_cancellation: CancellationToken,
    tracker: Option<OpenCodeActivityTracker>,
    root_session_id: Option<String>,
    child_support: EndpointSupport,
    status_support: EndpointSupport,
    history_support: EndpointSupport,
    history_signatures: HashMap<String, String>,
    history_cursors: HashMap<String, ReconciliationHistoryCursor>,
    capabilities: ActivityCapabilities,
}

enum ReconciliationPassResult {
    Success,
    Deferred,
    Retry,
}

enum ReconciliationApiResult<T> {
    Supported(T),
    NotFound,
}

struct ReconciliationSnapshot {
    child_batches: Vec<(String, Vec<OpenCodeChildSessionDto>)>,
    statuses: OpenCodeStatusMapDto,
    histories: Vec<(String, Vec<OpenCodeMessageDto>, String)>,
    child_support: EndpointSupport,
    status_support: EndpointSupport,
    history_support: EndpointSupport,
}

impl OpenCodeSessionRuntime {
    pub fn new(base_url: &str, thread_id: &str, directory: &str, model: Option<&str>) -> Self {
        Self::new_with_password(base_url, thread_id, directory, model, None)
            .expect("OpenCode client without credentials must be valid")
    }

    pub fn new_with_password(
        base_url: &str,
        thread_id: &str,
        directory: &str,
        model: Option<&str>,
        password: Option<&str>,
    ) -> Result<Self, OpenCodeRuntimeError> {
        Self::new_with_options(base_url, thread_id, directory, model, password, None)
    }

    pub fn new_with_options(
        base_url: &str,
        thread_id: &str,
        directory: &str,
        model: Option<&str>,
        password: Option<&str>,
        agent: Option<&str>,
    ) -> Result<Self, OpenCodeRuntimeError> {
        Self::new_with_options_and_reconciliation_revision(
            base_url, thread_id, directory, model, password, agent, 0,
        )
    }

    /// Creates a runtime whose reconciliation identities continue from a durable activity scope.
    #[must_use]
    pub fn new_with_reconciliation_revision(
        base_url: &str,
        thread_id: &str,
        directory: &str,
        model: Option<&str>,
        reconciliation_revision: u64,
    ) -> Self {
        Self::new_with_options_and_reconciliation_revision(
            base_url,
            thread_id,
            directory,
            model,
            None,
            None,
            reconciliation_revision,
        )
        .expect("OpenCode client without credentials must be valid")
    }

    pub(crate) fn new_with_options_and_reconciliation_revision(
        base_url: &str,
        thread_id: &str,
        directory: &str,
        model: Option<&str>,
        password: Option<&str>,
        agent: Option<&str>,
        reconciliation_revision: u64,
    ) -> Result<Self, OpenCodeRuntimeError> {
        Self::new_with_options_reconciliation_revision_and_agent_activity(
            base_url,
            thread_id,
            directory,
            model,
            password,
            agent,
            reconciliation_revision,
            true,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn new_with_options_reconciliation_revision_and_agent_activity(
        base_url: &str,
        thread_id: &str,
        directory: &str,
        model: Option<&str>,
        password: Option<&str>,
        agent: Option<&str>,
        reconciliation_revision: u64,
        agent_activity_enabled: bool,
    ) -> Result<Self, OpenCodeRuntimeError> {
        let (events_tx, events_rx) = mpsc::unbounded_channel();
        let (reconciliation_hint_tx, reconciliation_hint_rx) =
            mpsc::channel(RECONCILIATION_HINT_CAPACITY);
        let reconciliation_cancellation = CancellationToken::new();
        let owner_state = Arc::new(RuntimeOwnerState::new());
        let external_owner = Arc::new(RuntimeOwnerLiveness {
            state: owner_state.clone(),
        });
        let mut headers = HeaderMap::new();
        if let Some(password) = password.filter(|value| !value.is_empty()) {
            let credentials = STANDARD.encode(format!("opencode:{password}"));
            let header = HeaderValue::from_str(&format!("Basic {credentials}"))
                .map_err(|error| OpenCodeRuntimeError::Http(error.to_string()))?;
            headers.insert(AUTHORIZATION, header);
        }
        let client = reqwest::Client::builder()
            .default_headers(headers)
            .build()
            .map_err(|error| OpenCodeRuntimeError::Http(error.to_string()))?;
        let runtime = Self {
            _external_owner: Some(external_owner),
            inner: Arc::new(RuntimeInner {
                client,
                base_url: base_url.trim_end_matches('/').to_owned(),
                thread_id: thread_id.to_owned(),
                directory: directory.to_owned(),
                model: Mutex::new(model.and_then(parse_model_slug)),
                selected_variant: Mutex::new(None),
                agent: agent
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(str::to_owned),
                runtime_mode: Mutex::new("approval-required".to_owned()),
                session_id: Mutex::new(None),
                active_turn_id: Mutex::new(None),
                active_user_message_id: Mutex::new(None),
                assistant_message_ids: Mutex::new(HashSet::new()),
                assistant_text: Mutex::new(HashMap::new()),
                events_tx,
                events_rx: Mutex::new(events_rx),
                event_stream_ended: CancellationToken::new(),
                event_counter: Mutex::new(0),
                events_sealed: AtomicBool::new(false),
                opened_request_events: StdMutex::new(HashMap::new()),
                settling_in_flight: StdMutex::new(HashMap::new()),
                pending_questions: Mutex::new(HashMap::new()),
                v1_question_sync: Mutex::new(V1QuestionSync::default()),
                pending_permissions: Mutex::new(HashMap::new()),
                v1_permission_sync: Mutex::new(V1PermissionSync::default()),
                event_pump: Mutex::new(None),
                reconciliation_hint_tx,
                reconciliation_requests: StdMutex::new(ReconciliationRequestState {
                    pending_hint: None,
                    identity: ReconciliationIdentityState::new(thread_id, reconciliation_revision),
                }),
                reconciliation_task: StdMutex::new(None),
                reconciliation_cancellation,
                activity_flush_generation: AtomicU64::new(0),
                activity_flush_task: StdMutex::new(None),
                activity_flush_gate: Mutex::new(()),
                owner_state,
                activity: Mutex::new(OpenCodeRuntimeActivityState {
                    agent_activity_enabled,
                    generation: 0,
                    reconciliation_pass_cancellation: CancellationToken::new(),
                    tracker: None,
                    root_session_id: None,
                    child_support: EndpointSupport::Unknown,
                    status_support: EndpointSupport::Unknown,
                    history_support: EndpointSupport::Unknown,
                    history_signatures: HashMap::new(),
                    history_cursors: HashMap::new(),
                    capabilities: ActivityCapabilities::none(),
                }),
                protocol_v2: AtomicBool::new(false),
                v1_recovery_state: StdMutex::new(V1RecoveryState::default()),
                v1_reread_in_flight: AtomicBool::new(false),
                code_review: AtomicBool::new(false),
                auto_decline_turn_cancellation: StdMutex::new(CancellationToken::new()),
                auto_decline_interrupt_gate: Mutex::new(()),
                v2: Mutex::new(V2State::default()),
                v2_rewind: Mutex::new(()),
            }),
        };
        runtime.start_reconciliation_worker(reconciliation_hint_rx);
        Ok(runtime)
    }

    pub async fn set_agent_activity_enabled(&self, enabled: bool) {
        {
            let mut activity = self.inner.activity.lock().await;
            if activity.agent_activity_enabled == enabled {
                return;
            }
            activity.agent_activity_enabled = enabled;
            activity.generation = activity.generation.wrapping_add(1);
            activity.reconciliation_pass_cancellation.cancel();
            activity.reconciliation_pass_cancellation = CancellationToken::new();
            let root_session_id = activity.root_session_id.clone();
            activity.tracker = if enabled {
                root_session_id
                    .as_deref()
                    .filter(|root| valid_key(root))
                    .map(OpenCodeActivityTracker::new)
            } else {
                None
            };
            activity.child_support = EndpointSupport::Unknown;
            activity.status_support = EndpointSupport::Unknown;
            activity.history_support = EndpointSupport::Unknown;
            activity.history_signatures.clear();
            activity.history_cursors.clear();
            activity.capabilities = ActivityCapabilities::none();
            if let Some(tracker) = activity.tracker.as_mut() {
                tracker.begin_detail_baseline();
            }
            self.inner
                .reconciliation_requests
                .lock()
                .expect("OpenCode reconciliation request mutex poisoned")
                .pending_hint = None;
        }
        self.cancel_activity_text_flush().await;
        if enabled && self.inner.session_id.lock().await.is_some() {
            self.request_reconciliation(true, None, true).await;
        }
    }

    fn internal(inner: Arc<RuntimeInner>) -> Self {
        Self {
            inner,
            _external_owner: None,
        }
    }

    /// Speak the OpenCode 2 `/api/*` wire. Call before `start` or `resume`.
    pub(crate) fn use_v2_api(&self) {
        self.inner.protocol_v2.store(true, Ordering::SeqCst);
    }

    fn is_v2(&self) -> bool {
        self.inner.protocol_v2.load(Ordering::SeqCst)
    }

    /// The OpenCode API generation this session speaks: 2 for the `/api/*` wire, else 1. Its
    /// rewind keeps files only on 2 (#279).
    pub(crate) fn api_version(&self) -> u32 {
        if self.is_v2() { 2 } else { 1 }
    }

    pub async fn start(&self) -> Result<String, OpenCodeRuntimeError> {
        let session_id = if self.is_v2() {
            self.v2_create_session().await?
        } else {
            self.v1_create_session().await?
        };
        self.started(&session_id, json!({})).await?;
        Ok(session_id)
    }

    async fn started(&self, session_id: &str, payload: Value) -> Result<(), OpenCodeRuntimeError> {
        *self.inner.session_id.lock().await = Some(session_id.to_owned());
        {
            self.reset_auto_decline_turn_cancellation();
            let mut v2 = self.inner.v2.lock().await;
            for (_, token) in v2.auto_decline_in_flight.drain() {
                token.cancel();
            }
            v2.auto_decline_settled.clear();
            v2.v1_verified_children.clear();
            if self.is_v2() {
                v2.translator = Some(V2TurnTranslator::new(session_id));
                v2.normalizer = V2ActivityNormalizer::default();
                v2.permissions.clear();
                v2.forms.clear();
                v2.answering.clear();
                v2.settled_while_answering.clear();
                v2.permission_settled_while_answering.clear();
                v2.cancelled_forms.clear();
                v2.settled.clear();
            }
        }
        let resumed = payload.get("resumed").is_some();
        let read_start_event = *self.inner.event_counter.lock().await;
        let (recovered_asks, listed) = match (resumed, self.is_v2()) {
            (true, true) => self.v2_restore_pending_asks(session_id).await,
            (true, false) => self.v1_restore_pending_asks(session_id).await,
            (false, _) => (Vec::new(), None),
        };
        self.inner
            .v1_recovery_state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .incomplete = resumed && listed.is_none();
        self.reset_activity_root(session_id).await;
        self.emit("session.started", None, None, payload).await;
        self.emit("thread.started", None, None, json!({})).await;
        // A completed read of the pending lists proves that an ask BiBCode still shows but
        // OpenCode no longer lists cannot be answered; a read that failed proves nothing (#187).
        if let Some(listed) = listed {
            self.emit_listed_since(listed, read_start_event).await;
        }
        // OpenCode does not replay asks made while BiBCode was away; they are shown once the
        // event stream connects (see `v1_show_recovered_asks` and `v2_show_recovered_asks`).
        self.inner.v2.lock().await.recovered_asks = recovered_asks;
        // A resumed session may still be executing (OpenCode kept working while BiBCode was away),
        // and reconciles its pending asks once subscribed.
        if resumed {
            let mut v2 = self.inner.v2.lock().await;
            v2.adopt_on_connect = true;
            v2.reconcile_asks_on_connect = true;
        }
        self.start_event_pump().await?;
        self.request_reconciliation(true, None, true).await;
        Ok(())
    }

    async fn v2_create_session(&self) -> Result<String, OpenCodeRuntimeError> {
        let runtime_mode = self.inner.runtime_mode.lock().await.clone();
        let model = self.inner.model.lock().await.clone();
        let variant = self.inner.selected_variant.lock().await.clone();
        let body = v2::session_create_body(
            &format!("BiBCode {}", self.inner.thread_id),
            &self.inner.directory,
            &runtime_mode,
            self.inner.agent.as_deref(),
            model.as_ref().map(|(provider_id, model_id)| {
                v2::model_ref(provider_id, model_id, variant.as_deref())
            }),
        );
        let response = self
            .inner
            .client
            .post(self.v2_url(&["session"], false)?)
            .json(&body)
            .send()
            .await
            .map_err(|error| OpenCodeRuntimeError::Http(error.to_string()))?;
        if !response.status().is_success() {
            return Err(OpenCodeRuntimeError::Http(format!(
                "session.create returned HTTP {}",
                response.status()
            )));
        }
        let value = response
            .json::<Value>()
            .await
            .map_err(|error| OpenCodeRuntimeError::InvalidResponse(error.to_string()))?;
        let session_id = value
            .pointer("/data/id")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                OpenCodeRuntimeError::InvalidResponse("session.create missing id".to_owned())
            })?
            .to_owned();
        let mut v2 = self.inner.v2.lock().await;
        v2.synced_model = model.map(|(provider_id, model_id)| (provider_id, model_id, variant));
        v2.synced_agent = true;
        v2.synced_runtime_mode = Some(runtime_mode);
        Ok(session_id)
    }

    async fn v1_create_session(&self) -> Result<String, OpenCodeRuntimeError> {
        let permission = build_permission_rules(&self.inner.runtime_mode.lock().await);
        let response = self
            .inner
            .client
            .post(self.request_url("/session")?)
            .json(&json!({
                "title": format!("BiBCode {}", self.inner.thread_id),
                "permission": permission,
            }))
            .send()
            .await
            .map_err(|error| OpenCodeRuntimeError::Http(error.to_string()))?;
        let value = response
            .json::<Value>()
            .await
            .map_err(|error| OpenCodeRuntimeError::Http(error.to_string()))?;
        let session_id = value
            .get("id")
            .or_else(|| value.get("data").and_then(|data| data.get("id")))
            .and_then(Value::as_str)
            .ok_or_else(|| {
                OpenCodeRuntimeError::InvalidResponse("session.create missing id".to_owned())
            })?
            .to_owned();
        Ok(session_id)
    }

    pub async fn resume(&self, session_id: &str) -> Result<String, OpenCodeRuntimeError> {
        let session_id = session_id.trim();
        if session_id.is_empty() {
            return Err(OpenCodeRuntimeError::MissingSession);
        }
        let url = if self.is_v2() {
            self.v2_url(&["session", session_id], false)?
        } else {
            self.request_url(&format!("/session/{session_id}"))?
        };
        let response = self
            .inner
            .client
            .get(url)
            .send()
            .await
            .map_err(|error| OpenCodeRuntimeError::Http(error.to_string()))?;
        // The server no longer has the session, so retrying cannot resume it. Any other failure
        // may be transient and keeps the saved session for the next attempt.
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return self.start().await;
        }
        if !response.status().is_success() {
            return Err(OpenCodeRuntimeError::Http(format!(
                "session resume returned HTTP {}",
                response.status()
            )));
        }
        if self.is_v2() {
            // A stage left by a rewind that did not finish would commit with the next prompt.
            let session = response
                .json::<Value>()
                .await
                .map_err(|error| OpenCodeRuntimeError::InvalidResponse(error.to_string()))?;
            if session
                .pointer("/data/revert")
                .is_some_and(|revert| !revert.is_null())
            {
                within_rewind_deadline(self.v2_clear_revert(session_id)).await?;
            }
            // A checkpoint rewind that had not reported success when the runtime went away
            // continues from the progress kept with the session.
            if let Some(progress) = session
                .pointer("/data/metadata/bibcode/rewind")
                .and_then(V2RewindProgress::from_json)
            {
                let mut v2 = self.inner.v2.lock().await;
                if progress.finished {
                    v2.finished_rewind = Some(progress);
                } else {
                    v2.rewind = progress;
                }
            }
            // The resumed session keeps the model, agent and permission rules it had. A runtime
            // mode change relaunches with a resume, and OpenCode may keep working on its own, so
            // the permission rules apply now; the model and agent go with the next prompt.
            {
                let mut v2 = self.inner.v2.lock().await;
                v2.synced_model = None;
                v2.synced_agent = false;
                v2.synced_runtime_mode = None;
            }
            self.v2_sync_permissions(session_id).await?;
        }
        self.started(session_id, json!({ "resumed": true })).await?;
        Ok(session_id.to_owned())
    }

    pub async fn add_mcp_server(
        &self,
        name: &str,
        url: &str,
        authorization_header: &str,
    ) -> Result<(), OpenCodeRuntimeError> {
        if self.is_v2() {
            // OpenCode 2 registers MCP servers only on an experimental route.
            let response = self
                .inner
                .client
                .put(self.v2_url(&["experimental", "mcp", name], true)?)
                .json(&json!({
                    "config": {
                        "type": "remote",
                        "url": url,
                        "headers": { "Authorization": authorization_header },
                        "oauth": false,
                    }
                }))
                .send()
                .await
                .map_err(|error| OpenCodeRuntimeError::Http(error.to_string()))?;
            if !response.status().is_success() {
                return Err(OpenCodeRuntimeError::Http(format!(
                    "OpenCode MCP registration returned HTTP {}",
                    response.status()
                )));
            }
            return Ok(());
        }
        let mut endpoint = Url::parse(&format!("{}/mcp", self.inner.base_url))
            .map_err(|error| OpenCodeRuntimeError::Http(error.to_string()))?;
        endpoint
            .query_pairs_mut()
            .append_pair("directory", &self.inner.directory);
        let response = self
            .inner
            .client
            .post(endpoint)
            .json(&json!({
                "name": name,
                "config": {
                    "type": "remote",
                    "url": url,
                    "headers": { "Authorization": authorization_header },
                    "oauth": false,
                }
            }))
            .send()
            .await
            .map_err(|error| OpenCodeRuntimeError::Http(error.to_string()))?;
        if !response.status().is_success() {
            return Err(OpenCodeRuntimeError::Http(format!(
                "OpenCode MCP registration returned HTTP {}",
                response.status()
            )));
        }
        Ok(())
    }

    pub async fn send_turn(
        &self,
        text: Option<&str>,
        attachments: Vec<Value>,
        message_id: Option<&str>,
    ) -> Result<String, OpenCodeRuntimeError> {
        let session_id = self.session_id().await?;
        if let Some(turn_id) = self.ensure_not_delivered(message_id).await? {
            return Ok(turn_id);
        }
        if self.is_v2() {
            let message_id = message_id.map(v2::message_id);
            // The checks run before the turn is announced: when one fails nothing was sent, and
            // a started turn would wait for a completion that never comes.
            let mut body = v2::prompt_body(text, &attachments, message_id.as_deref());
            self.v2_settle_rewind_before_prompt(&session_id).await?;
            self.v2_sync_selection(&session_id)
                .await
                .map_err(not_sent)?;
            // A slash skill with attachments arrives here rather than as a command.
            if let Some((name, rest)) = text.and_then(crate::provider::parse_provider_command)
                && self.v2_is_skill(name).await?
            {
                body = v2::prompt_body(Some(rest), &attachments, message_id.as_deref());
                body["skills"] = json!([{ "id": name }]);
            }
            let turn_id = self.begin_turn().await;
            let result = async {
                let response = self
                    .inner
                    .client
                    .post(self.v2_url(&["session", &session_id, "prompt"], false)?)
                    .json(&body)
                    .send()
                    .await
                    .map_err(turn_transport_error)?;
                if !response.status().is_success() {
                    return Err(turn_status_error(&response, "prompt"));
                }
                Ok(())
            }
            .await;
            if let Err(error) = result {
                // Only a request OpenCode never accepted settles the turn now; one it may have
                // accepted keeps its turn, which OpenCode's own events end.
                if turn_was_not_accepted(&error) {
                    self.settle_unsent_turn(turn_id).await;
                }
                return Err(error);
            }
            return Ok(turn_id);
        }
        let turn_id = self.begin_turn().await;
        let mut body = json!({
            "sessionID": session_id,
            "parts": crate::provider::attachments::prompt_parts(text, attachments),
        });
        if let Some(message_id) = message_id {
            body["messageID"] = json!(v2::message_id(message_id));
        }
        if let Some((provider_id, model_id)) = self.inner.model.lock().await.as_ref() {
            body["model"] = json!({
                "providerID": provider_id,
                "modelID": model_id,
            });
        }
        if let Some(variant) = self.inner.selected_variant.lock().await.clone() {
            body["variant"] = Value::String(variant);
        }
        if let Some(agent) = self.inner.agent.as_ref() {
            body["agent"] = json!(agent);
        }
        let result = async {
            let response = self
                .inner
                .client
                .post(self.request_url(&format!("/session/{session_id}/prompt_async"))?)
                .json(&body)
                .send()
                .await
                .map_err(turn_transport_error)?;
            if !response.status().is_success() {
                return Err(turn_status_error(&response, "prompt_async"));
            }
            Ok(())
        }
        .await;
        if let Err(error) = result {
            // Only a request OpenCode never accepted settles the turn now; one it may have
            // accepted keeps its turn, which OpenCode's own events end.
            if turn_was_not_accepted(&error) {
                self.settle_unsent_turn(turn_id).await;
            }
            return Err(error);
        }
        Ok(turn_id)
    }

    /// A delivery OpenCode already has is not sent again: OpenCode 1 runs the model again for an
    /// older message id it already has, and OpenCode 2 starts an empty execution. Every resend of
    /// a delivery (an explicit retry, a retry after a 408 or 429) passes through here. A lookup
    /// that fails sent nothing, so the delivery is retried.
    ///
    /// Finding the message proves delivery, not that its turn ended. While this runtime still
    /// holds a turn (one whose request answer was lost), the delivery reports that turn as
    /// accepted (`Ok(Some)`), so it is projected running until OpenCode ends it. A runtime that
    /// does not hold it (after a restart) asks OpenCode: while the session still works the
    /// delivery waits as not sent, and once it is idle it is `AlreadyDelivered`, with no turn.
    async fn ensure_not_delivered(
        &self,
        message_id: Option<&str>,
    ) -> Result<Option<String>, OpenCodeRuntimeError> {
        let Some(message_id) = message_id else {
            return Ok(None);
        };
        let exists = tokio::time::timeout(DELIVERY_LOOKUP_TIMEOUT, self.message_exists(message_id))
            .await
            .unwrap_or_else(|_| {
                Err(OpenCodeRuntimeError::Http(
                    "the message lookup took too long".to_owned(),
                ))
            })
            .map_err(not_sent)?;
        if !exists {
            return Ok(None);
        }
        if let Some(turn_id) = self.inner.active_turn_id.lock().await.clone() {
            return Ok(Some(turn_id));
        }
        let session_id = self.session_id().await?;
        let working = tokio::time::timeout(
            DELIVERY_LOOKUP_TIMEOUT,
            self.session_still_working(&session_id),
        )
        .await
        .unwrap_or(Err(()));
        match working {
            // A server without a status endpoint cannot tell, so it counts as idle here.
            Ok(Some(false) | None) => Err(OpenCodeRuntimeError::AlreadyDelivered),
            Ok(Some(true)) => Err(OpenCodeRuntimeError::NotSent(
                "OpenCode is still working on this message".to_owned(),
            )),
            Err(()) => Err(OpenCodeRuntimeError::NotSent(
                "OpenCode's session status could not be read".to_owned(),
            )),
        }
    }

    /// Whether the session is idle: no turn held here and OpenCode reports it not working.
    /// `None` when the server has no status endpoint to ask.
    pub async fn session_idle(&self) -> Result<Option<bool>, OpenCodeRuntimeError> {
        if self.has_active_turn().await {
            return Ok(Some(false));
        }
        let session_id = self.session_id().await?;
        tokio::time::timeout(
            DELIVERY_LOOKUP_TIMEOUT,
            self.session_still_working(&session_id),
        )
        .await
        .unwrap_or(Err(()))
        .map(|working| working.map(|working| !working))
        .map_err(|()| {
            OpenCodeRuntimeError::Http("OpenCode's session status could not be read".to_owned())
        })
    }

    /// Whether OpenCode reports the session busy or retrying; `None` when the server has no
    /// status endpoint.
    async fn session_still_working(&self, session_id: &str) -> Result<Option<bool>, ()> {
        let statuses = if self.is_v2() {
            self.fetch_reconciliation_v2::<OpenCodeStatusMapDto>(
                self.v2_url(&["session", "active"], false).map_err(|_| ())?,
                v2_activity::statuses,
            )
            .await?
        } else {
            self.fetch_reconciliation_json::<OpenCodeStatusMapDto>(
                self.request_url("/session/status").map_err(|_| ())?,
            )
            .await?
        };
        Ok(match statuses {
            ReconciliationApiResult::Supported(statuses) => Some(
                statuses
                    .get(session_id)
                    .is_some_and(|status| !matches!(status, OpenCodeSessionStatusDto::Idle)),
            ),
            ReconciliationApiResult::NotFound => None,
        })
    }

    /// Whether OpenCode has the delivery's message, bounded so a lookup that is never answered
    /// cannot outlive its caller's retries.
    pub async fn message_exists(&self, message_id: &str) -> Result<bool, OpenCodeRuntimeError> {
        tokio::time::timeout(
            DELIVERY_LOOKUP_TIMEOUT,
            self.message_exists_unbounded(message_id),
        )
        .await
        .unwrap_or_else(|_| {
            Err(OpenCodeRuntimeError::Http(
                "the message lookup took too long".to_owned(),
            ))
        })
    }

    async fn message_exists_unbounded(
        &self,
        message_id: &str,
    ) -> Result<bool, OpenCodeRuntimeError> {
        let session_id = self.session_id().await?;
        if self.is_v2() {
            return self
                .v2_user_message_exists(&session_id, &v2::message_id(message_id))
                .await;
        }
        // Deliveries are sent under the key's `msg_` id. One sent before that carried the raw key
        // (OpenCode accepted it before 1.18), so a delivery found under either form exists.
        let derived = v2::message_id(message_id);
        if self.v1_user_message_exists(&session_id, &derived).await? {
            return Ok(true);
        }
        if derived == message_id {
            return Ok(false);
        }
        self.v1_user_message_exists(&session_id, message_id).await
    }

    /// Whether an OpenCode 1 session has the user message `message_id`. A refused id (HTTP 400:
    /// OpenCode 1.18 and later accept only `msg` ids) cannot name a message there.
    async fn v1_user_message_exists(
        &self,
        session_id: &str,
        message_id: &str,
    ) -> Result<bool, OpenCodeRuntimeError> {
        let response = self
            .inner
            .client
            .get(self.session_request_url(session_id, &["message", message_id])?)
            .send()
            .await
            .map_err(|error| OpenCodeRuntimeError::Http(error.to_string()))?;
        if response.status() == reqwest::StatusCode::NOT_FOUND
            || (response.status() == reqwest::StatusCode::BAD_REQUEST
                && !message_id.starts_with("msg"))
        {
            return Ok(false);
        }
        if !response.status().is_success() {
            return Err(lookup_status_error(&response));
        }
        let value: Value = response
            .json()
            .await
            .map_err(|error| OpenCodeRuntimeError::InvalidResponse(error.to_string()))?;
        let info = value
            .get("info")
            .and_then(Value::as_object)
            .ok_or_else(|| {
                OpenCodeRuntimeError::InvalidResponse(
                    "message lookup response missing info".to_owned(),
                )
            })?;
        if info.get("id").and_then(Value::as_str) != Some(message_id)
            || info.get("sessionID").and_then(Value::as_str) != Some(session_id)
            || info.get("role").and_then(Value::as_str) != Some("user")
            || value.get("parts").and_then(Value::as_array).is_none()
        {
            return Err(OpenCodeRuntimeError::InvalidResponse(
                "message lookup response has invalid identity or shape".to_owned(),
            ));
        }
        Ok(true)
    }

    pub async fn send_command(
        &self,
        command: &str,
        arguments: &str,
        message_id: Option<&str>,
    ) -> Result<String, OpenCodeRuntimeError> {
        let session_id = self.session_id().await?;
        let command = command.trim().trim_start_matches('/');
        if command.is_empty() {
            return Err(OpenCodeRuntimeError::InvalidResponse(
                "command name cannot be empty".to_owned(),
            ));
        }
        // An OpenCode 2 command carries no message id, so its lookup finds nothing (a compaction
        // or a slash skill does).
        if let Some(turn_id) = self.ensure_not_delivered(message_id).await? {
            return Ok(turn_id);
        }
        if self.is_v2() {
            // OpenCode 2 takes no message id for a command, so a command's delivery cannot be
            // looked up exactly afterwards: if BiBCode stops between OpenCode accepting the
            // command and recording the delivery, restart recovery finds no message and sends
            // it again. The window is that of one database write.
            // The checks run before the turn is announced: when one fails nothing was sent.
            self.v2_settle_rewind_before_prompt(&session_id).await?;
            self.v2_sync_selection(&session_id)
                .await
                .map_err(not_sent)?;
            // `/compact` is OpenCode 2's compaction, which takes no instructions. Its request
            // takes a message id (a compaction is a session message), so it is looked up exactly.
            // OpenCode 2 skills are not commands: a slash skill is a prompt that attaches the
            // skill (and, unlike a command, takes a message id, so it is looked up exactly).
            let (route, body) = if command == "compact" && arguments.trim().is_empty() {
                let mut body = json!({ "delivery": "steer" });
                if let Some(message_id) = message_id {
                    body["id"] = json!(v2::message_id(message_id));
                }
                ("compact", body)
            } else if self.v2_is_skill(command).await? {
                let mut body = v2::prompt_body(
                    Some(arguments.trim()),
                    &[],
                    message_id.map(v2::message_id).as_deref(),
                );
                body["skills"] = json!([{ "id": command }]);
                ("prompt", body)
            } else {
                ("command", v2::command_body(command, arguments.trim()))
            };
            let turn_id = self.begin_turn().await;
            let result = async {
                let response = self
                    .inner
                    .client
                    .post(self.v2_url(&["session", &session_id, route], false)?)
                    .json(&body)
                    .send()
                    .await
                    .map_err(turn_transport_error)?;
                if !response.status().is_success() {
                    return Err(turn_status_error(&response, route));
                }
                Ok(())
            }
            .await;
            if let Err(error) = result {
                // Only a request OpenCode never accepted settles the turn now; one it may have
                // accepted keeps its turn, which OpenCode's own events end.
                if turn_was_not_accepted(&error) {
                    self.settle_unsent_turn(turn_id).await;
                }
                return Err(error);
            }
            return Ok(turn_id);
        }
        let turn_id = self.begin_turn().await;
        let mut body = json!({
            "command": command,
            "arguments": arguments.trim(),
        });
        if let Some(message_id) = message_id {
            body["messageID"] = json!(v2::message_id(message_id));
        }
        if let Some(agent) = self.inner.agent.as_ref() {
            body["agent"] = json!(agent);
        }
        if let Some((provider_id, model_id)) = self.inner.model.lock().await.as_ref() {
            body["model"] = json!(format!("{provider_id}/{model_id}"));
        }
        if let Some(variant) = self.inner.selected_variant.lock().await.clone() {
            body["variant"] = Value::String(variant);
        }
        let result = async {
            let response = self
                .inner
                .client
                .post(self.request_url(&format!("/session/{session_id}/command"))?)
                .json(&body)
                .send()
                .await
                .map_err(turn_transport_error)?;
            if !response.status().is_success() {
                return Err(turn_status_error(&response, "command"));
            }
            Ok(())
        }
        .await;
        if let Err(error) = result {
            // Only a request OpenCode never accepted settles the turn now; one it may have
            // accepted keeps its turn, which OpenCode's own events end.
            if turn_was_not_accepted(&error) {
                self.settle_unsent_turn(turn_id).await;
            }
            return Err(error);
        }
        Ok(turn_id)
    }

    pub async fn set_model(&self, model: &str) -> Result<(), OpenCodeRuntimeError> {
        let parsed = parse_model_slug(model).ok_or_else(|| {
            OpenCodeRuntimeError::InvalidResponse(
                "model selection must use the provider/model format".to_owned(),
            )
        })?;
        *self.inner.model.lock().await = Some(parsed);
        Ok(())
    }

    pub async fn set_variant(&self, variant: Option<String>) {
        *self.inner.selected_variant.lock().await = variant;
    }

    pub async fn set_options(&self, options: Vec<Value>) -> Result<(), OpenCodeRuntimeError> {
        if options.is_empty() {
            self.set_variant(None).await;
            return Ok(());
        }

        let mut fast_mode = None;
        let mut requested_variant = None;
        for option in options {
            let id = option.get("id").and_then(Value::as_str).ok_or_else(|| {
                OpenCodeRuntimeError::refused(
                    "option id must be a string",
                    option_without_id_refusal(),
                )
            })?;
            match id {
                "fastMode" if fast_mode.is_none() => {
                    fast_mode = Some(option.get("value").and_then(Value::as_bool).ok_or_else(
                        || {
                            OpenCodeRuntimeError::refused(
                                "option fastMode requires a boolean value",
                                option_on_or_off_refusal(FAST_MODE_LABEL),
                            )
                        },
                    )?);
                }
                "variant" if requested_variant.is_none() => {
                    requested_variant = Some(
                        option
                            .get("value")
                            .and_then(Value::as_str)
                            .filter(|value| !value.is_empty())
                            .map(str::to_owned)
                            .ok_or_else(|| {
                                OpenCodeRuntimeError::refused(
                                    "option variant requires a non-empty string value",
                                    option_needs_value_refusal(VARIANT_LABEL),
                                )
                            })?,
                    );
                }
                _ => {
                    return Err(OpenCodeRuntimeError::refused(
                        format!("option {id} is not supported by the selected model/session"),
                        unsupported_option_refusal(id),
                    ));
                }
            }
        }

        let (provider_id, variants) = self.advertised_variants().await?;
        let has_variant = |variant: &str| variants.iter().any(|candidate| candidate == variant);
        let selected = match fast_mode {
            Some(true) => {
                if requested_variant.is_some() {
                    return Err(OpenCodeRuntimeError::refused(
                        "fastMode=true conflicts with variant",
                        options_conflict_refusal(FAST_MODE_LABEL, VARIANT_LABEL),
                    ));
                }
                if !has_variant("fast") {
                    return Err(OpenCodeRuntimeError::refused(
                        "option fastMode is not supported by the selected model/session",
                        unsupported_option_refusal(FAST_MODE_LABEL),
                    ));
                }
                Some("fast".to_owned())
            }
            Some(false) | None => match requested_variant {
                Some(variant) if variant != "fast" && has_variant(&variant) => Some(variant),
                Some(variant) => {
                    return Err(OpenCodeRuntimeError::refused(
                        format!("variant {variant} is not advertised by the selected model"),
                        unsupported_option_refusal(&format!("{VARIANT_LABEL} {variant}")),
                    ));
                }
                None => self
                    .inner
                    .selected_variant
                    .lock()
                    .await
                    .as_deref()
                    .filter(|variant| *variant != "fast" && has_variant(variant))
                    .map(str::to_owned)
                    .or_else(|| {
                        let non_fast = variants
                            .iter()
                            .filter(|variant| variant.as_str() != "fast")
                            .map(String::as_str)
                            .collect::<Vec<_>>();
                        infer_default_variant(&provider_id, &non_fast)
                    }),
            },
        };
        self.set_variant(selected).await;
        Ok(())
    }

    async fn advertised_variants(&self) -> Result<(String, Vec<String>), OpenCodeRuntimeError> {
        let (provider_id, model_id) = self.inner.model.lock().await.clone().ok_or_else(|| {
            OpenCodeRuntimeError::refused(
                "options require a selected provider/model",
                options_need_model_refusal(),
            )
        })?;
        if self.is_v2() {
            let response = self
                .inner
                .client
                .get(self.v2_url(&["model"], true)?)
                .send()
                .await
                .map_err(|error| OpenCodeRuntimeError::Http(error.to_string()))?;
            if !response.status().is_success() {
                return Err(OpenCodeRuntimeError::Http(format!(
                    "model inventory returned HTTP {}",
                    response.status()
                )));
            }
            let models = response
                .json::<Value>()
                .await
                .map_err(|error| OpenCodeRuntimeError::InvalidResponse(error.to_string()))?;
            let variants =
                v2::model_variants(&models, &provider_id, &model_id).ok_or_else(|| {
                    OpenCodeRuntimeError::InvalidResponse(
                        "selected model has no advertised variants".to_owned(),
                    )
                })?;
            return Ok((provider_id, variants));
        }
        let response = self
            .inner
            .client
            .get(self.request_url("/provider")?)
            .send()
            .await
            .map_err(|error| OpenCodeRuntimeError::Http(error.to_string()))?;
        if !response.status().is_success() {
            return Err(OpenCodeRuntimeError::Http(format!(
                "provider inventory returned HTTP {}",
                response.status()
            )));
        }
        let providers = response
            .json::<Value>()
            .await
            .map_err(|error| OpenCodeRuntimeError::InvalidResponse(error.to_string()))?;
        let variants = providers
            .get("all")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .find(|provider| provider.get("id").and_then(Value::as_str) == Some(&provider_id))
            .and_then(|provider| provider.get("models"))
            .and_then(Value::as_object)
            .and_then(|models| models.get(&model_id))
            .and_then(|model| model.get("variants"))
            .and_then(Value::as_object)
            .map(|variants| variants.keys().cloned().collect::<Vec<_>>())
            .ok_or_else(|| {
                OpenCodeRuntimeError::InvalidResponse(
                    "selected model has no advertised variants".to_owned(),
                )
            })?;
        Ok((provider_id, variants))
    }

    /// Settles a turn announced for a request that failed. The turn is announced before its
    /// request because OpenCode can stream the execution's first events before the request
    /// returns, and they belong to it; when the request fails, the start would otherwise wait for
    /// a completion that never comes (and the supervisor's idle deadline with it). It settles as
    /// cancelled, not failed: the delivery reports the failure and retries or resolves it.
    fn current_auto_decline_turn_cancellation(&self) -> CancellationToken {
        self.inner
            .auto_decline_turn_cancellation
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    fn reset_auto_decline_turn_cancellation(&self) {
        let mut guard = self
            .inner
            .auto_decline_turn_cancellation
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.cancel();
        *guard = CancellationToken::new();
    }

    async fn settle_unsent_turn(&self, turn_id: String) {
        // The completion is published while the turn is still held, so a turn OpenCode starts
        // next (seen once it is cleared) cannot be announced before this one has ended.
        let mut active = self.inner.active_turn_id.lock().await;
        if active.as_deref() != Some(turn_id.as_str()) {
            // OpenCode already settled it (its own events ended the turn).
            return;
        }
        self.reset_auto_decline_turn_cancellation();
        self.emit(
            "turn.completed",
            Some(turn_id),
            None,
            json!({ "state": "cancelled", "stopReason": "not_sent" }),
        )
        .await;
        *active = None;
    }

    async fn begin_turn(&self) -> String {
        let _gate = self.inner.auto_decline_interrupt_gate.lock().await;
        self.begin_turn_with(json!({}), true).await
    }

    /// A turn OpenCode started on its own (or a resumed running execution adopted on connect).
    /// Preserves already-running recovery auto-decline workers so adopting the same execution
    /// does not cancel them.
    async fn begin_provider_started_turn(&self) -> String {
        self.begin_turn_with(json!({ "providerStarted": true }), false)
            .await
    }

    async fn begin_turn_with(
        &self,
        payload: Value,
        cancel_in_flight_auto_declines: bool,
    ) -> String {
        let turn_id = format!("turn-{}", Uuid::new_v4());
        if cancel_in_flight_auto_declines {
            self.reset_auto_decline_turn_cancellation();
        }
        *self.inner.active_user_message_id.lock().await = None;
        self.inner.assistant_message_ids.lock().await.clear();
        self.inner.assistant_text.lock().await.clear();
        *self.inner.active_turn_id.lock().await = Some(turn_id.clone());
        self.emit("turn.started", Some(turn_id.clone()), None, payload)
            .await;
        turn_id
    }

    pub async fn configure_runtime_mode(&self, mode: &str) {
        *self.inner.runtime_mode.lock().await = mode.to_owned();
    }

    pub fn set_code_review(&self, enabled: bool) {
        self.inner.code_review.store(enabled, Ordering::Release);
    }

    async fn should_auto_decline_code_review(&self) -> bool {
        self.inner.code_review.load(Ordering::Acquire)
            && self.inner.runtime_mode.lock().await.as_str() == "full-access"
    }

    fn guard_settling_request(&self, request_id: &str) -> SettlingRequestGuard {
        let mut settling = self
            .inner
            .settling_in_flight
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *settling.entry(request_id.to_owned()).or_insert(0) += 1;
        SettlingRequestGuard {
            inner: Arc::clone(&self.inner),
            request_id: request_id.to_owned(),
        }
    }

    fn is_settling(&self, request_id: &str) -> bool {
        self.inner
            .settling_in_flight
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .contains_key(request_id)
    }

    async fn is_auto_decline_in_flight(&self, request_id: &str) -> bool {
        self.inner
            .v2
            .lock()
            .await
            .auto_decline_in_flight
            .contains_key(request_id)
    }

    async fn is_auto_decline_settled(&self, request_id: &str) -> bool {
        let v2 = self.inner.v2.lock().await;
        v2.v1_settled.contains(request_id) || v2.auto_decline_settled.contains(request_id)
    }

    async fn is_auto_decline_unsettled_listed(&self, request_id: &str) -> bool {
        self.inner
            .v2
            .lock()
            .await
            .auto_decline_unsettled_listed
            .contains(request_id)
    }

    pub async fn respond_to_permission(
        &self,
        request_id: &str,
        decision: &str,
    ) -> Result<(), OpenCodeRuntimeError> {
        if self.is_v2() {
            // The ask stays pending until OpenCode accepts the reply, so a failed reply can be
            // retried.
            let session_id = {
                let mut v2 = self.inner.v2.lock().await;
                if v2.answering.contains(request_id)
                    || v2.auto_decline_in_flight.contains_key(request_id)
                    || self.is_settling(request_id)
                {
                    return Err(OpenCodeRuntimeError::ResponseInFlight(
                        request_id.to_owned(),
                    ));
                }
                let (_, session_id) = v2.permissions.get(request_id).cloned().ok_or_else(|| {
                    if v2.settled.contains(request_id)
                        || v2.auto_decline_settled.contains(request_id)
                    {
                        OpenCodeRuntimeError::SettledExternally(request_id.to_owned())
                    } else if self.is_ask_recovery_incomplete()
                        || v2.auto_decline_unsettled_listed.contains(request_id)
                    {
                        OpenCodeRuntimeError::RecoveryPending(request_id.to_owned())
                    } else {
                        OpenCodeRuntimeError::UnknownPermission(request_id.to_owned())
                    }
                })?;
                v2.answering.insert(request_id.to_owned());
                session_id
            };
            let sent = async {
                let response = tokio::time::timeout(
                    SIDE_REQUEST_TIMEOUT,
                    self.inner
                        .client
                        .post(self.v2_url(
                            &["session", &session_id, "permission", request_id, "reply"],
                            false,
                        )?)
                        .json(&json!({ "decision": v2::permission_decision(decision) }))
                        .send(),
                )
                .await
                .map_err(|_| OpenCodeRuntimeError::Http("permission reply timed out".to_owned()))?
                .map_err(|error| OpenCodeRuntimeError::Http(error.to_string()))?;
                if response.status() == reqwest::StatusCode::NOT_FOUND {
                    return Ok(false);
                }
                if !response.status().is_success() {
                    return Err(OpenCodeRuntimeError::Http(format!(
                        "permission reply returned HTTP {}",
                        response.status()
                    )));
                }
                Ok(true)
            }
            .await;
            // On HTTP 404 without an SSE event, verify against OpenCode 2's session-scoped
            // `/session/{session_id}/permission` `data` array before retiring the card so a missed
            // SSE never strands the composer retrying 404, while a malformed response stays safe.
            let confirmed_gone_on_404 = if matches!(sent, Ok(false)) {
                match self
                    .v1_get_json_checked(
                        self.v2_url(&["session", &session_id, "permission"], false)?,
                        SIDE_REQUEST_TIMEOUT,
                    )
                    .await
                {
                    Ok(Some(list)) => list
                        .get("data")
                        .and_then(Value::as_array)
                        .and_then(|items| v2_extract_validated_ids(items))
                        .is_some_and(|ids| !ids.iter().any(|id| id == request_id)),
                    _ => false,
                }
            } else {
                false
            };
            let _settling_guard = self.guard_settling_request(request_id);
            let (pending, sse_decision, sent_ok) = {
                let mut v2 = self.inner.v2.lock().await;
                v2.answering.remove(request_id);
                let sent_ok = matches!(sent, Ok(true));
                let sse_entry = v2.permission_settled_while_answering.remove(request_id);
                if sse_entry.is_none() {
                    sent?;
                    if !sent_ok && !confirmed_gone_on_404 {
                        return Err(OpenCodeRuntimeError::Http(
                            "permission reply returned HTTP 404 Not Found".to_owned(),
                        ));
                    }
                }
                v2.settled.insert(request_id.to_owned());
                (
                    v2.permissions.remove(request_id),
                    sse_entry.flatten(),
                    sent_ok,
                )
            };
            let sse_conflicts = sse_decision.as_deref().is_some_and(|confirmed| {
                permission_wire_reply(confirmed) != permission_wire_reply(decision)
            });
            if let Some((turn_id, _)) = pending {
                let mut payload = json!({
                    "requestType": "exec_command_approval",
                });
                if let Some(confirmed) = sse_decision.as_deref() {
                    payload["decision"] = json!(confirmed);
                } else if sent_ok {
                    payload["decision"] = json!(decision);
                }
                self.emit(
                    "request.resolved",
                    turn_id,
                    Some(request_id.to_owned()),
                    payload,
                )
                .await;
            }
            if !sent_ok || sse_conflicts {
                return Err(OpenCodeRuntimeError::SettledExternally(
                    request_id.to_owned(),
                ));
            }
            return Ok(());
        }
        // OpenCode v1: keep the permission pending until HTTP succeeds or SSE confirms settlement,
        // so an unconfirmed transport failure can be retried while a confirmed `permission.replied`
        // wins over a lost HTTP response and emits exactly one resolution.
        {
            let pending = self.inner.pending_permissions.lock().await;
            let mut sync = self.inner.v1_permission_sync.lock().await;
            if sync.answering.contains(request_id) || self.is_settling(request_id) {
                return Err(OpenCodeRuntimeError::ResponseInFlight(
                    request_id.to_owned(),
                ));
            }
            if !pending.contains_key(request_id) {
                let locally_settled = sync.is_settled(request_id);
                // Read both `incomplete` and `unowned_listed_ids` from ONE coherent snapshot
                // while still holding `pending` so a concurrent reread can never produce a torn
                // `(is_unowned == false, recovery_incomplete == false)` read (#451, #456).
                let (recovery_incomplete, is_unowned) = self.v1_recovery_snapshot(request_id);
                drop(sync);
                drop(pending);
                if self.is_auto_decline_in_flight(request_id).await {
                    return Err(OpenCodeRuntimeError::ResponseInFlight(
                        request_id.to_owned(),
                    ));
                }
                if locally_settled || self.is_auto_decline_settled(request_id).await {
                    return Err(OpenCodeRuntimeError::SettledExternally(
                        request_id.to_owned(),
                    ));
                }
                if recovery_incomplete
                    || is_unowned
                    || self.is_auto_decline_unsettled_listed(request_id).await
                {
                    if recovery_incomplete || is_unowned {
                        self.trigger_v1_unowned_reread();
                    }
                    return Err(OpenCodeRuntimeError::RecoveryPending(request_id.to_owned()));
                }
                return Err(OpenCodeRuntimeError::UnknownPermission(
                    request_id.to_owned(),
                ));
            }
            sync.answering.insert(request_id.to_owned());
        }
        let reply = match decision {
            "acceptForSession" => "always",
            "accept" => "once",
            _ => "reject",
        };
        let sent = async {
            let response = tokio::time::timeout(
                SIDE_REQUEST_TIMEOUT,
                self.inner
                    .client
                    .post(self.request_url(&format!("/permission/{request_id}/reply"))?)
                    .json(&json!({ "reply": reply }))
                    .send(),
            )
            .await
            .map_err(|_| OpenCodeRuntimeError::Http("permission reply timed out".to_owned()))?
            .map_err(|error| OpenCodeRuntimeError::Http(error.to_string()))?;
            if response.status() == reqwest::StatusCode::NOT_FOUND {
                return Ok(false);
            }
            if !response.status().is_success() {
                return Err(OpenCodeRuntimeError::Http(format!(
                    "permission reply returned HTTP {}",
                    response.status()
                )));
            }
            Ok(true)
        }
        .await;
        // On HTTP 404 without SSE, reconcile against OpenCode's live `/permission` array so an
        // externally settled permission whose SSE was missed settles durably instead of looping,
        // while a malformed non-array JSON body is never treated as proof of absence.
        let confirmed_gone_on_404 = if matches!(sent, Ok(false)) {
            match self
                .v1_get_json_checked(self.request_url("/permission")?, SIDE_REQUEST_TIMEOUT)
                .await
            {
                Ok(Some(list)) => list
                    .as_array()
                    .and_then(|items| v1_extract_validated_ids(items))
                    .is_some_and(|ids| !ids.iter().any(|id| id == request_id)),
                _ => false,
            }
        } else {
            false
        };
        let _settling_guard = self.guard_settling_request(request_id);
        let (turn_id, settled_via_404) = {
            let mut pending = self.inner.pending_permissions.lock().await;
            let mut sync = self.inner.v1_permission_sync.lock().await;
            sync.answering.remove(request_id);
            let sent_ok = matches!(sent, Ok(true));
            if let Some(sse_decision) = sync.settled_while_answering.remove(request_id) {
                let sse_conflicts = sse_decision.as_deref().is_some_and(|confirmed| {
                    permission_wire_reply(confirmed) != permission_wire_reply(decision)
                });
                if sent_ok && !sse_conflicts {
                    return Ok(());
                }
                return Err(OpenCodeRuntimeError::SettledExternally(
                    request_id.to_owned(),
                ));
            }
            sent?;
            if !sent_ok && !confirmed_gone_on_404 {
                return Err(OpenCodeRuntimeError::Http(
                    "permission reply returned HTTP 404 Not Found".to_owned(),
                ));
            }
            sync.mark_settled(request_id);
            (pending.remove(request_id), !sent_ok)
        };
        if let Some(turn_id) = turn_id {
            let mut payload = json!({
                "requestType": "exec_command_approval",
            });
            if !settled_via_404 {
                payload["decision"] = json!(decision);
            }
            self.emit(
                "request.resolved",
                turn_id,
                Some(request_id.to_owned()),
                payload,
            )
            .await;
        }
        if settled_via_404 {
            return Err(OpenCodeRuntimeError::SettledExternally(
                request_id.to_owned(),
            ));
        }
        Ok(())
    }

    pub async fn interrupt_turn(&self) -> Result<(), OpenCodeRuntimeError> {
        let session_id = self.session_id().await?;
        if self.is_v2() {
            let response = self
                .inner
                .client
                .post(self.v2_url(&["session", &session_id, "interrupt"], false)?)
                .send()
                .await
                .map_err(|error| OpenCodeRuntimeError::Http(error.to_string()))?;
            if !response.status().is_success() {
                return Err(OpenCodeRuntimeError::Http(format!(
                    "interrupt returned HTTP {}",
                    response.status()
                )));
            }
            return Ok(());
        }
        let response = self
            .inner
            .client
            .post(self.request_url(&format!("/session/{session_id}/abort"))?)
            .send()
            .await
            .map_err(|error| OpenCodeRuntimeError::Http(error.to_string()))?;
        if !response.status().is_success() {
            return Err(OpenCodeRuntimeError::Http(format!(
                "abort returned HTTP {}",
                response.status()
            )));
        }
        Ok(())
    }

    pub async fn respond_to_user_input(
        &self,
        request_id: &str,
        answers: Value,
    ) -> Result<(), OpenCodeRuntimeError> {
        self.respond_to_user_input_internal(request_id, answers, None)
            .await
    }

    pub async fn respond_to_user_input_with_disposition(
        &self,
        request_id: &str,
        answers: Value,
        disposition: crate::provider::UserInputResponseDisposition,
    ) -> Result<(), OpenCodeRuntimeError> {
        self.respond_to_user_input_internal(request_id, answers, Some(disposition))
            .await
    }

    async fn respond_to_user_input_internal(
        &self,
        request_id: &str,
        answers: Value,
        disposition: Option<crate::provider::UserInputResponseDisposition>,
    ) -> Result<(), OpenCodeRuntimeError> {
        let answers =
            if disposition == Some(crate::provider::UserInputResponseDisposition::Cancelled) {
                json!({})
            } else {
                answers
            };
        let is_skip_or_cancel_only = disposition.is_some_and(|disp| {
            disp.is_skip_or_cancel() && !crate::provider::has_non_empty_user_input_answer(&answers)
        });
        if self.is_v2() {
            // The form stays pending until OpenCode accepts the answer or dismiss, so a failed
            // HTTP reply before settlement can be retried, while a lost HTTP reply after SSE
            // settlement emits exactly one confirmed receipt and blocks duplicate submission.
            let (session_id, answer) = {
                let mut v2 = self.inner.v2.lock().await;
                if v2.answering.contains(request_id)
                    || v2.auto_decline_in_flight.contains_key(request_id)
                    || self.is_settling(request_id)
                {
                    return Err(OpenCodeRuntimeError::ResponseInFlight(
                        request_id.to_owned(),
                    ));
                }
                let form = v2.forms.get(request_id).ok_or_else(|| {
                    if v2.settled.contains(request_id)
                        || v2.auto_decline_settled.contains(request_id)
                    {
                        OpenCodeRuntimeError::SettledExternally(request_id.to_owned())
                    } else if self.is_ask_recovery_incomplete()
                        || v2.auto_decline_unsettled_listed.contains(request_id)
                    {
                        OpenCodeRuntimeError::RecoveryPending(request_id.to_owned())
                    } else {
                        OpenCodeRuntimeError::UnknownQuestion(request_id.to_owned())
                    }
                })?;
                let pending = (
                    form.session_id.clone(),
                    v2::form_answer(&form.fields, &answers),
                );
                v2.answering.insert(request_id.to_owned());
                pending
            };
            let sent = async {
                let request = if is_skip_or_cancel_only {
                    self.inner
                        .client
                        .delete(self.v2_url(&["session", &session_id, "form", request_id], false)?)
                } else {
                    self.inner
                        .client
                        .post(self.v2_url(
                            &["session", &session_id, "form", request_id, "reply"],
                            false,
                        )?)
                        .json(&json!({ "answer": answer }))
                };
                let response = tokio::time::timeout(SIDE_REQUEST_TIMEOUT, request.send())
                    .await
                    .map_err(|_| {
                        OpenCodeRuntimeError::Http(format!(
                            "form {} timed out",
                            if is_skip_or_cancel_only {
                                "dismiss"
                            } else {
                                "reply"
                            }
                        ))
                    })?
                    .map_err(|error| OpenCodeRuntimeError::Http(error.to_string()))?;
                if response.status() == reqwest::StatusCode::NOT_FOUND {
                    return Ok(false);
                }
                if !response.status().is_success() {
                    return Err(OpenCodeRuntimeError::Http(format!(
                        "form {} returned HTTP {}",
                        if is_skip_or_cancel_only {
                            "dismiss"
                        } else {
                            "reply"
                        },
                        response.status()
                    )));
                }
                Ok(true)
            }
            .await;
            let confirmed_gone_on_404 = if matches!(sent, Ok(false)) {
                match self
                    .v1_get_json_checked(
                        self.v2_url(&["session", &session_id, "form"], false)?,
                        SIDE_REQUEST_TIMEOUT,
                    )
                    .await
                {
                    Ok(Some(list)) => list
                        .get("data")
                        .and_then(Value::as_array)
                        .and_then(|items| v2_extract_validated_ids(items))
                        .is_some_and(|ids| !ids.iter().any(|id| id == request_id)),
                    _ => false,
                }
            } else {
                false
            };
            let _settling_guard = self.guard_settling_request(request_id);
            let (pending, sse_outcome, sent_ok) = {
                let mut v2 = self.inner.v2.lock().await;
                v2.answering.remove(request_id);
                let settled = v2.settled_while_answering.remove(request_id);
                let sent_ok = matches!(sent, Ok(true));
                if settled.is_none() {
                    sent?;
                    if !sent_ok && !confirmed_gone_on_404 {
                        return Err(OpenCodeRuntimeError::Http(format!(
                            "form {} returned HTTP 404 Not Found",
                            if is_skip_or_cancel_only {
                                "dismiss"
                            } else {
                                "reply"
                            }
                        )));
                    }
                }
                v2.settled.insert(request_id.to_owned());
                (v2.forms.remove(request_id), settled.flatten(), sent_ok)
            };
            let sse_conflicts = sse_user_input_outcome_conflicts(
                sent_ok,
                is_skip_or_cancel_only,
                &answer,
                sse_outcome.as_ref(),
            );
            if let Some(form) = pending {
                let (recorded_answers, final_disposition) = resolve_settled_user_input_outcome(
                    sent_ok,
                    is_skip_or_cancel_only,
                    answers,
                    &answer,
                    disposition,
                    sse_outcome,
                );
                let resolved_payload = match final_disposition {
                    Some(disp) => crate::provider::build_user_input_resolved_payload(
                        recorded_answers,
                        disp,
                        &form.questions,
                    ),
                    None => json!({ "answers": recorded_answers }),
                };
                self.emit(
                    "user-input.resolved",
                    form.turn_id,
                    Some(request_id.to_owned()),
                    resolved_payload,
                )
                .await;
            }
            if sse_conflicts || (!sent_ok && confirmed_gone_on_404) {
                return Err(OpenCodeRuntimeError::SettledExternally(
                    request_id.to_owned(),
                ));
            }
            return Ok(());
        }
        // OpenCode v1: keep the question pending until HTTP succeeds or SSE confirms settlement.
        let pending_questions_snapshot = {
            let pending_map = self.inner.pending_questions.lock().await;
            let mut sync = self.inner.v1_question_sync.lock().await;
            if sync.answering.contains(request_id) || self.is_settling(request_id) {
                return Err(OpenCodeRuntimeError::ResponseInFlight(
                    request_id.to_owned(),
                ));
            }
            let Some(pending) = pending_map.get(request_id) else {
                let locally_settled = sync.is_recently_settled(request_id);
                // Read both `incomplete` and `unowned_listed_ids` from ONE coherent snapshot
                // while still holding `pending_map` so a concurrent reread can never produce a
                // torn `(is_unowned == false, recovery_incomplete == false)` read (#451, #456).
                let (recovery_incomplete, is_unowned) = self.v1_recovery_snapshot(request_id);
                drop(sync);
                drop(pending_map);
                if self.is_auto_decline_in_flight(request_id).await {
                    return Err(OpenCodeRuntimeError::ResponseInFlight(
                        request_id.to_owned(),
                    ));
                }
                if locally_settled || self.is_auto_decline_settled(request_id).await {
                    return Err(OpenCodeRuntimeError::SettledExternally(
                        request_id.to_owned(),
                    ));
                }
                if recovery_incomplete
                    || is_unowned
                    || self.is_auto_decline_unsettled_listed(request_id).await
                {
                    if recovery_incomplete || is_unowned {
                        self.trigger_v1_unowned_reread();
                    }
                    return Err(OpenCodeRuntimeError::RecoveryPending(request_id.to_owned()));
                }
                return Err(OpenCodeRuntimeError::UnknownQuestion(request_id.to_owned()));
            };
            sync.answering.insert(request_id.to_owned());
            pending.questions.clone()
        };
        let normalized = pending_questions_snapshot
            .iter()
            .map(|question| {
                let id_key = question.get("id").and_then(Value::as_str);
                let header_key = question.get("header").and_then(Value::as_str);
                let value = id_key
                    .and_then(|key| answers.get(key))
                    .or_else(|| header_key.and_then(|key| answers.get(key)))
                    .cloned()
                    .unwrap_or(Value::Array(Vec::new()));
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
                Value::Array(values)
            })
            .collect::<Vec<_>>();
        let sent = async {
            let request = if is_skip_or_cancel_only {
                self.inner
                    .client
                    .post(self.request_url(&format!("/question/{request_id}/reject"))?)
            } else {
                self.inner
                    .client
                    .post(self.request_url(&format!("/question/{request_id}/reply"))?)
                    .json(&json!({ "answers": normalized }))
            };
            let response = tokio::time::timeout(SIDE_REQUEST_TIMEOUT, request.send())
                .await
                .map_err(|_| {
                    OpenCodeRuntimeError::Http(format!(
                        "question {} timed out",
                        if is_skip_or_cancel_only {
                            "reject"
                        } else {
                            "reply"
                        }
                    ))
                })?
                .map_err(|error| OpenCodeRuntimeError::Http(error.to_string()))?;
            if response.status() == reqwest::StatusCode::NOT_FOUND {
                return Ok(false);
            }
            if !response.status().is_success() {
                return Err(OpenCodeRuntimeError::Http(format!(
                    "question {} returned HTTP {}",
                    if is_skip_or_cancel_only {
                        "reject"
                    } else {
                        "reply"
                    },
                    response.status()
                )));
            }
            Ok(true)
        }
        .await;
        let confirmed_gone_on_404 = if matches!(sent, Ok(false)) {
            match self
                .v1_get_json_checked(self.request_url("/question")?, SIDE_REQUEST_TIMEOUT)
                .await
            {
                Ok(Some(list)) => list
                    .as_array()
                    .and_then(|items| v1_extract_validated_ids(items))
                    .is_some_and(|ids| !ids.iter().any(|id| id == request_id)),
                _ => false,
            }
        } else {
            false
        };
        let _settling_guard = self.guard_settling_request(request_id);
        let (pending, sse_outcome, sent_ok) = {
            let mut pending_map = self.inner.pending_questions.lock().await;
            let mut sync = self.inner.v1_question_sync.lock().await;
            sync.answering.remove(request_id);
            let settled = sync.settled_while_answering.remove(request_id);
            let sent_ok = matches!(sent, Ok(true));
            if settled.is_none() {
                sent?;
                if !sent_ok && !confirmed_gone_on_404 {
                    return Err(OpenCodeRuntimeError::Http(format!(
                        "question {} returned HTTP 404 Not Found",
                        if is_skip_or_cancel_only {
                            "reject"
                        } else {
                            "reply"
                        }
                    )));
                }
            }
            sync.mark_settled(request_id);
            (pending_map.remove(request_id), settled, sent_ok)
        };
        let mut sse_conflicts = false;
        if let Some(pending) = pending {
            let expected_sse_answers =
                parse_v1_sse_question_answers(&Value::Array(normalized), &pending.questions);
            sse_conflicts = sse_user_input_outcome_conflicts(
                sent_ok,
                is_skip_or_cancel_only,
                &expected_sse_answers,
                sse_outcome.as_ref(),
            );
            let (recorded_answers, final_disposition) = resolve_settled_user_input_outcome(
                sent_ok,
                is_skip_or_cancel_only,
                answers,
                &expected_sse_answers,
                disposition,
                sse_outcome,
            );
            let resolved_payload = match final_disposition {
                Some(disp) => crate::provider::build_user_input_resolved_payload(
                    recorded_answers,
                    disp,
                    &pending.questions,
                ),
                None => json!({ "answers": recorded_answers }),
            };
            self.emit(
                "user-input.resolved",
                pending.turn_id,
                Some(request_id.to_owned()),
                resolved_payload,
            )
            .await;
        }
        if sse_conflicts || (!sent_ok && confirmed_gone_on_404) {
            return Err(OpenCodeRuntimeError::SettledExternally(
                request_id.to_owned(),
            ));
        }
        Ok(())
    }

    /// `rewind_key` identifies the checkpoint revert (the BiBCode transcript it counts from), so
    /// a retry is applied once. OpenCode 1 reverts in one request and does not use it.
    pub async fn rollback_thread(
        &self,
        num_turns: usize,
        rewind_key: &str,
    ) -> Result<OpenCodeSessionSnapshot, OpenCodeRuntimeError> {
        if self.is_v2() {
            return self.v2_rollback(num_turns, rewind_key).await;
        }
        let session_id = self.session_id().await?;
        let messages = self
            .inner
            .client
            .get(self.request_url(&format!("/session/{session_id}/message"))?)
            .send()
            .await
            .map_err(|error| OpenCodeRuntimeError::Http(error.to_string()))?
            .json::<Value>()
            .await
            .map_err(|error| OpenCodeRuntimeError::Http(error.to_string()))?;
        let assistant_messages = messages
            .get("data")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter(|entry| {
                entry
                    .get("info")
                    .and_then(|info| info.get("role"))
                    .and_then(Value::as_str)
                    == Some("assistant")
            })
            .collect::<Vec<_>>();
        let target_message_id = if assistant_messages.len() > num_turns {
            assistant_messages
                .get(assistant_messages.len() - num_turns - 1)
                .and_then(|entry| entry.get("info"))
                .and_then(|info| info.get("id"))
                .and_then(Value::as_str)
        } else {
            None
        };
        self.inner
            .client
            .post(self.request_url(&format!("/session/{session_id}/revert"))?)
            .json(&match target_message_id {
                Some(message_id) => json!({ "messageID": message_id }),
                None => json!({}),
            })
            .send()
            .await
            .map_err(|error| OpenCodeRuntimeError::Http(error.to_string()))?;
        let refreshed = self
            .inner
            .client
            .get(self.request_url(&format!("/session/{session_id}/message"))?)
            .send()
            .await
            .map_err(|error| OpenCodeRuntimeError::Http(error.to_string()))?
            .json::<Value>()
            .await
            .map_err(|error| OpenCodeRuntimeError::Http(error.to_string()))?;
        Ok(OpenCodeSessionSnapshot {
            thread_id: self.inner.thread_id.clone(),
            turns: refreshed
                .get("data")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default(),
        })
    }

    pub async fn stop(&self) -> Result<(), OpenCodeRuntimeError> {
        if let Some(task) = self.inner.event_pump.lock().await.take() {
            task.abort();
            let _ = task.await;
        }
        self.cancel_activity_text_flush().await;
        self.inner.reconciliation_cancellation.cancel();
        self.inner
            .activity
            .lock()
            .await
            .reconciliation_pass_cancellation
            .cancel();
        let reconciliation_task = self
            .inner
            .reconciliation_task
            .lock()
            .expect("OpenCode reconciliation task mutex poisoned")
            .take();
        if let Some(task) = reconciliation_task {
            let _ = task.await;
        }
        self.emit(
            "session.exited",
            None,
            None,
            json!({ "reason": "Session stopped." }),
        )
        .await;
        self.end_event_stream();
        Ok(())
    }

    pub async fn next_event(&self) -> Option<OpenCodeRuntimeEvent> {
        let mut events = self.inner.events_rx.lock().await;
        loop {
            if self.inner.event_stream_ended.is_cancelled() {
                return events.try_recv().ok();
            }
            tokio::select! {
                biased;
                event = events.recv() => return event,
                () = self.inner.event_stream_ended.cancelled() => {}
            }
        }
    }

    pub async fn collect_events(&self, expected: usize) -> Vec<OpenCodeRuntimeEventStableView> {
        let mut events = Vec::with_capacity(expected);
        while events.len() < expected {
            let Some(event) = self.next_event().await else {
                break;
            };
            if !event.activity.is_empty() {
                continue;
            }
            events.push(event.stable_view());
        }
        events
    }

    async fn start_event_pump(&self) -> Result<(), OpenCodeRuntimeError> {
        let session_id = self.session_id().await?;
        let runtime = Arc::downgrade(&self.inner);
        let client = self.inner.client.clone();
        let cancellation = self.inner.reconciliation_cancellation.clone();
        let v2 = self.is_v2();
        let url = if v2 {
            self.v2_url(&["event"], false)?
        } else {
            self.request_url("/event")?
        };
        let task = tokio::spawn(async move {
            let response = match tokio::select! {
                () = cancellation.cancelled() => return,
                response = tokio::time::timeout(EVENT_STREAM_CONNECT_TIMEOUT, client.get(url).send()) => {
                    match response {
                        Ok(response) => response.map_err(|error| error.to_string()),
                        Err(_) => Err("OpenCode did not open its event stream in time".to_owned()),
                    }
                }
            } {
                Ok(response) => response,
                Err(error) => {
                    if let Some(inner) = runtime.upgrade() {
                        let runtime = OpenCodeSessionRuntime::internal(inner);
                        runtime
                            .emit(
                                "runtime.error",
                                None,
                                None,
                                json!({
                                    "message": error.to_string(),
                                    "class": "transport_error",
                                }),
                            )
                            .await;
                        runtime.end_event_stream();
                    }
                    return;
                }
            };
            // The status used to go unchecked, so an auth failure or a 5xx was
            // parsed as SSE and surfaced as "invalid JSON" — or as nothing at
            // all — with the status lost.
            if !response.status().is_success() {
                let status = response.status();
                let body = tokio::time::timeout(SIDE_REQUEST_TIMEOUT, response.text())
                    .await
                    .ok()
                    .and_then(Result::ok)
                    .unwrap_or_default();
                let detail = body.trim().chars().take(300).collect::<String>();
                let message = if detail.is_empty() {
                    format!("OpenCode rejected the event stream with HTTP {status}.")
                } else {
                    format!("OpenCode rejected the event stream with HTTP {status}: {detail}")
                };
                let class = if matches!(status.as_u16(), 401 | 403) {
                    "permission_error"
                } else {
                    "provider_error"
                };
                if let Some(inner) = runtime.upgrade() {
                    let runtime = OpenCodeSessionRuntime::internal(inner);
                    runtime
                        .emit(
                            "runtime.error",
                            None,
                            None,
                            json!({ "message": message, "class": class }),
                        )
                        .await;
                    runtime.end_event_stream();
                }
                return;
            }
            if let Some(inner) = runtime.upgrade() {
                OpenCodeSessionRuntime::internal(inner)
                    .bound_subscription_handshake(SUBSCRIPTION_HANDSHAKE_TIMEOUT);
            }
            let mut decoder = OpenCodeSseDecoder::default();
            let mut response = response;
            loop {
                let chunk = tokio::select! {
                    () = cancellation.cancelled() => return,
                    chunk = response.chunk() => chunk,
                };
                match chunk {
                    Ok(Some(bytes)) => {
                        if let Err(error) = decoder.push(bytes.as_ref()) {
                            if let Some(inner) = runtime.upgrade() {
                                let runtime = OpenCodeSessionRuntime::internal(inner);
                                runtime
                                    .emit("runtime.error", None, None, json!({ "message": error }))
                                    .await;
                                runtime.request_reconciliation(true, None, true).await;
                            }
                            continue;
                        }
                        loop {
                            let buffered_length = decoder.buffered_len();
                            let event = match decoder.take_event() {
                                Ok(Some(event)) => event,
                                Ok(None) if decoder.buffered_len() < buffered_length => continue,
                                Ok(None) => break,
                                Err(error) => {
                                    if let Some(inner) = runtime.upgrade() {
                                        let runtime = OpenCodeSessionRuntime::internal(inner);
                                        runtime
                                            .emit(
                                                "runtime.error",
                                                None,
                                                None,
                                                json!({ "message": error }),
                                            )
                                            .await;
                                        runtime.request_reconciliation(true, None, true).await;
                                    }
                                    continue;
                                }
                            };
                            let Some(inner) = runtime.upgrade() else {
                                return;
                            };
                            let runtime = OpenCodeSessionRuntime::internal(inner);
                            if v2 {
                                runtime.handle_v2_event(event).await;
                            } else {
                                runtime
                                    .handle_sse_event_observed_at(
                                        &session_id,
                                        event,
                                        observation_time_ms(),
                                    )
                                    .await;
                            }
                        }
                    }
                    Ok(None) => {
                        // The stream ending is how a crashed or killed opencode
                        // server presents. Saying nothing made that look like a
                        // hung BiBCode.
                        if let Some(inner) = runtime.upgrade() {
                            let runtime = OpenCodeSessionRuntime::internal(inner);
                            runtime
                                .emit(
                                    "session.exited",
                                    None,
                                    None,
                                    json!({ "reason": "OpenCode closed its event stream." }),
                                )
                                .await;
                            runtime.end_event_stream();
                        }
                        break;
                    }
                    Err(error) => {
                        if let Some(inner) = runtime.upgrade() {
                            let runtime = OpenCodeSessionRuntime::internal(inner);
                            runtime
                                .emit(
                                    "runtime.error",
                                    None,
                                    None,
                                    json!({ "message": error.to_string() }),
                                )
                                .await;
                            runtime.end_event_stream();
                        }
                        break;
                    }
                }
            }
        });
        *self.inner.event_pump.lock().await = Some(task);
        Ok(())
    }

    #[cfg(test)]
    async fn handle_sse_event(&self, session_id: &str, event: Value) {
        self.handle_sse_event_observed_at(session_id, event, 0)
            .await;
    }

    /// Feeds one OpenCode 1-shaped event to activity tracking: verified children update the
    /// tracker, and events about known sessions schedule reconciliation. OpenCode 2 events reach
    /// it through `v2_activity`. Returns whether the event belongs to the root session's chat.
    async fn observe_activity_event(
        &self,
        session_id: &str,
        event: &Value,
        received_at_ms: u64,
    ) -> OpenCodeEventRoute {
        let event_type = event
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let properties = event.get("properties").cloned().unwrap_or(Value::Null);
        let payload_identity = payload_session_identity(event_type, &properties);
        if event_type == "server.connected" {
            if payload_identity == PayloadSessionIdentity::Missing {
                self.request_reconciliation(false, None, true).await;
            }
            return OpenCodeEventRoute::Foreign;
        }
        let payload_session_id = match payload_identity {
            PayloadSessionIdentity::Agreed(session_id) => Some(session_id),
            PayloadSessionIdentity::Missing | PayloadSessionIdentity::Conflicting => None,
        };
        if matches!(event_type, "session.created" | "session.updated")
            && let PayloadSessionIdentity::Agreed(agreed_session_id) = payload_identity
            && let Some(child_id) = properties
                .pointer("/info/id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|candidate| {
                    valid_key(candidate)
                        && *candidate != session_id
                        && *candidate == agreed_session_id
                })
            && let Some(parent_id) = properties
                .pointer("/info/parentID")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|candidate| valid_key(candidate))
        {
            let parent_verified_in_activity = {
                let activity = self.inner.activity.lock().await;
                activity
                    .tracker
                    .as_ref()
                    .is_some_and(|tracker| tracker.is_verified_child(parent_id))
            };
            let mut v2 = self.inner.v2.lock().await;
            let parent_verified = parent_id == session_id
                || parent_verified_in_activity
                || v2.v1_verified_children.contains(parent_id);
            if parent_verified {
                v2.v1_verified_children.insert(child_id.to_owned());
            }
        }
        let (route, candidate_is_known, parent_is_known) = {
            let activity = self.inner.activity.lock().await;
            let route = match payload_identity {
                // opencode marks `session.error`'s `sessionID` optional. Routing
                // an identity-less error to `Foreign` dropped it and left the
                // turn open, so the following `session.status{idle}` reported
                // the upstream failure as a completed turn. This stream drives
                // exactly one root session, so attribute it there rather than
                // lose it. `Conflicting` stays foreign — that one is genuinely
                // ambiguous.
                PayloadSessionIdentity::Missing if event_type == "session.error" => {
                    OpenCodeEventRoute::Root
                }
                PayloadSessionIdentity::Missing | PayloadSessionIdentity::Conflicting => {
                    OpenCodeEventRoute::Foreign
                }
                PayloadSessionIdentity::Agreed(candidate) if candidate == session_id => {
                    OpenCodeEventRoute::Root
                }
                PayloadSessionIdentity::Agreed(candidate)
                    if activity
                        .tracker
                        .as_ref()
                        .is_some_and(|tracker| tracker.is_verified_child(candidate)) =>
                {
                    OpenCodeEventRoute::VerifiedChild
                }
                PayloadSessionIdentity::Agreed(_) => OpenCodeEventRoute::Foreign,
            };
            let candidate_is_known = payload_session_id
                .filter(|candidate| valid_key(candidate))
                .is_some_and(|candidate| {
                    activity.root_session_id.as_deref() == Some(candidate)
                        || activity
                            .tracker
                            .as_ref()
                            .is_some_and(|tracker| tracker.is_verified_child(candidate))
                });
            let parent_is_known = properties
                .pointer("/info/parentID")
                .and_then(Value::as_str)
                .filter(|value| valid_key(value))
                .is_some_and(|parent_id| {
                    activity.root_session_id.as_deref() == Some(parent_id)
                        || activity
                            .tracker
                            .as_ref()
                            .is_some_and(|tracker| tracker.is_verified_child(parent_id))
                });
            (route, candidate_is_known, parent_is_known)
        };
        if matches!(
            event_type,
            "session.created"
                | "session.updated"
                | "session.status"
                | "message.updated"
                | "message.part.updated"
                | "message.part.delta"
                | "session.error"
        ) {
            let mut schedule = false;
            let mut dirty_session_id = None;
            if let Some(candidate) = payload_session_id {
                schedule = candidate_is_known
                    || (matches!(event_type, "session.created" | "session.updated")
                        && parent_is_known);
                dirty_session_id =
                    (candidate_is_known && candidate != session_id).then_some(candidate);
            }
            if schedule {
                self.request_reconciliation(false, dirty_session_id, false)
                    .await;
            }
        }
        match route {
            OpenCodeEventRoute::Foreign => OpenCodeEventRoute::Foreign,
            OpenCodeEventRoute::VerifiedChild => {
                let (activity, generation) = {
                    let mut activity = self.inner.activity.lock().await;
                    let generation = activity.generation;
                    let mutations = activity
                        .tracker
                        .as_mut()
                        .map(|tracker| {
                            tracker
                                .handle_observed_event_at(event, received_at_ms)
                                .mutations
                        })
                        .unwrap_or_default();
                    (mutations, generation)
                };
                self.emit_activity(activity, generation).await;
                if is_activity_text_event(event_type, &properties) {
                    self.schedule_activity_text_flush(generation).await;
                }
                OpenCodeEventRoute::VerifiedChild
            }
            OpenCodeEventRoute::Root => OpenCodeEventRoute::Root,
        }
    }

    async fn handle_sse_event_observed_at(
        &self,
        session_id: &str,
        event: Value,
        received_at_ms: u64,
    ) {
        if event.get("type").and_then(Value::as_str) == Some("server.connected") {
            let (asks, adopt) = {
                let mut v2 = self.inner.v2.lock().await;
                (
                    std::mem::take(&mut v2.recovered_asks),
                    std::mem::take(&mut v2.adopt_on_connect),
                )
            };
            // A resumed session (`adopt_on_connect`) reconciles its pending asks now that it is
            // subscribed, even when the resume found none.
            if adopt {
                self.spawn_v1_show_recovered_asks(asks);
                self.v1_adopt_running_execution(session_id).await;
            }
        }
        let route = self
            .observe_activity_event(session_id, &event, received_at_ms)
            .await;
        let event_type = event
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let properties = event.get("properties").cloned().unwrap_or(Value::Null);
        if route != OpenCodeEventRoute::Root {
            let is_verified_child = route == OpenCodeEventRoute::VerifiedChild
                || matches!(
                    payload_session_identity(event_type, &properties),
                    PayloadSessionIdentity::Agreed(candidate)
                        if self.inner.v2.lock().await.v1_verified_children.contains(candidate)
                );
            if !is_verified_child {
                return;
            }
            let turn_id = self.inner.active_turn_id.lock().await.clone();
            match event_type {
                "question.asked" if self.should_auto_decline_code_review().await => {
                    let request_id = v1_request_id(&properties)
                        .unwrap_or("question-1")
                        .to_owned();
                    self.schedule_code_review_auto_decline(
                        AutoDeclineKind::V1Question,
                        request_id,
                        None,
                        turn_id,
                    )
                    .await;
                }
                "permission.asked" if self.should_auto_decline_code_review().await => {
                    let request_id = v1_request_id(&properties)
                        .unwrap_or("permission-1")
                        .to_owned();
                    self.schedule_code_review_auto_decline(
                        AutoDeclineKind::V1Permission,
                        request_id,
                        None,
                        turn_id,
                    )
                    .await;
                }
                "permission.replied" | "question.replied" | "question.rejected"
                    if self.inner.code_review.load(Ordering::Acquire) =>
                {
                    if let Some(request_id) = properties
                        .get("requestID")
                        .or_else(|| properties.get("permissionID"))
                        .or_else(|| properties.get("id"))
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                    {
                        let kind = if event_type == "permission.replied" {
                            AutoDeclineKind::V1Permission
                        } else {
                            AutoDeclineKind::V1Question
                        };
                        if self
                            .record_provider_settlement_for_auto_decline(kind, &request_id)
                            .await
                        {
                            if kind == AutoDeclineKind::V1Permission {
                                let mut payload = json!({ "requestType": "exec_command_approval" });
                                if let Some(decision) =
                                    v1_permission_decision_from_event(&properties)
                                {
                                    payload["decision"] = json!(decision);
                                }
                                self.emit("request.resolved", turn_id, Some(request_id), payload)
                                    .await;
                            } else {
                                self.emit_auto_decline_resolved(kind, request_id, turn_id)
                                    .await;
                            }
                        }
                    }
                }
                _ => {}
            }
            return;
        }
        let turn_id = self.inner.active_turn_id.lock().await.clone();
        match event_type {
            "message.updated" => {
                let Some(info) = properties.get("info") else {
                    return;
                };
                match info.get("role").and_then(Value::as_str) {
                    Some("user") if turn_id.is_some() => {
                        if let Some(message_id) = info.get("id").and_then(Value::as_str) {
                            *self.inner.active_user_message_id.lock().await =
                                Some(message_id.to_owned());
                        }
                    }
                    Some("assistant") => {
                        if let Some(message_id) = info.get("id").and_then(Value::as_str) {
                            self.inner
                                .assistant_message_ids
                                .lock()
                                .await
                                .insert(message_id.to_owned());
                            if info
                                .pointer("/time/completed")
                                .is_some_and(|completed| !completed.is_null())
                            {
                                self.emit_with_item_id(
                                    "message.assistant.completed",
                                    turn_id,
                                    Some(message_id.to_owned()),
                                    None,
                                    json!({}),
                                )
                                .await;
                            }
                        }
                    }
                    _ => {}
                }
            }
            "message.part.updated" => {
                let nested_part = properties.get("part");
                let part = nested_part.unwrap_or(&properties);
                if part
                    .get("type")
                    .and_then(Value::as_str)
                    .is_some_and(|kind| kind != "text")
                {
                    return;
                }
                let item_id = part
                    .get("messageID")
                    .and_then(Value::as_str)
                    .or_else(|| part.get("messageId").and_then(Value::as_str))
                    .map(str::to_owned);
                let message_id = item_id.as_deref().unwrap_or("assistant");
                if nested_part.is_some()
                    && !self
                        .inner
                        .assistant_message_ids
                        .lock()
                        .await
                        .contains(message_id)
                {
                    return;
                }
                let next_text = part.get("text").and_then(Value::as_str).unwrap_or_default();
                let mut assistant_text = self.inner.assistant_text.lock().await;
                let previous = assistant_text.get(message_id).cloned();
                let (latest, delta) = merge_assistant_text(previous.as_deref(), next_text);
                assistant_text.insert(message_id.to_owned(), latest);
                drop(assistant_text);
                if !delta.is_empty() {
                    self.emit_with_item_id(
                        "content.delta",
                        turn_id,
                        item_id,
                        None,
                        json!({ "streamKind": "assistant_text", "delta": delta }),
                    )
                    .await;
                }
            }
            "session.status"
                if properties
                    .get("status")
                    .and_then(|status| status.get("type"))
                    .and_then(Value::as_str)
                    == Some("idle") =>
            {
                if let Some(completed_turn_id) = self.inner.active_turn_id.lock().await.take() {
                    self.reset_auto_decline_turn_cancellation();
                    self.emit(
                        "turn.completed",
                        Some(completed_turn_id),
                        None,
                        json!({ "state": "completed", "stopReason": "completed" }),
                    )
                    .await;
                    self.inner.assistant_message_ids.lock().await.clear();
                    self.inner.assistant_text.lock().await.clear();
                    *self.inner.active_user_message_id.lock().await = None;
                }
            }
            "session.error" => {
                let failure =
                    classify_opencode_error(properties.get("error").unwrap_or(&Value::Null));
                let Some(failed_turn_id) = self.inner.active_turn_id.lock().await.take() else {
                    // An error outside a tracked turn used to return silently,
                    // so anything failing post-idle, during compaction, or on a
                    // background path was invisible. Report it as a runtime
                    // error instead of losing it.
                    self.emit(
                        "runtime.error",
                        None,
                        None,
                        json!({ "message": failure.message, "class": failure.class }),
                    )
                    .await;
                    return;
                };
                self.reset_auto_decline_turn_cancellation();
                let has_assistant_message =
                    !self.inner.assistant_message_ids.lock().await.is_empty();
                let failed_user_message = self.inner.active_user_message_id.lock().await.take();
                if !has_assistant_message
                    && let Some(message_id) = failed_user_message
                    && let Ok(url) =
                        self.request_url(&format!("/session/{session_id}/message/{message_id}"))
                {
                    // Off the event stream and bounded: nothing that follows waits on it.
                    let request = self.inner.client.delete(url);
                    tokio::spawn(async move {
                        if let Err(error) = bounded_send(request).await {
                            tracing::warn!(
                                provider = "opencode",
                                %error,
                                "could not remove a failed OpenCode message"
                            );
                        }
                    });
                }
                // `state`/`stopReason` were hardcoded to a failure, so an
                // abort — the user's own interrupt — was reported as a provider
                // error. `errorMessage` is the contract-canonical field.
                self.emit(
                    "turn.completed",
                    Some(failed_turn_id),
                    None,
                    failure.completion_payload(),
                )
                .await;
                self.inner.assistant_message_ids.lock().await.clear();
                self.inner.assistant_text.lock().await.clear();
            }
            "question.asked" => {
                let request_id = v1_request_id(&properties)
                    .unwrap_or("question-1")
                    .to_owned();
                if self.should_auto_decline_code_review().await
                    && !self
                        .inner
                        .pending_questions
                        .lock()
                        .await
                        .contains_key(&request_id)
                {
                    self.schedule_code_review_auto_decline(
                        AutoDeclineKind::V1Question,
                        request_id,
                        None,
                        turn_id,
                    )
                    .await;
                    return;
                }
                let questions = v1_questions(&properties);
                // One the resume already showed keeps its route and is not shown again.
                if self
                    .inner
                    .pending_questions
                    .lock()
                    .await
                    .insert(
                        request_id.clone(),
                        PendingQuestion {
                            turn_id: turn_id.clone(),
                            questions: questions.clone(),
                        },
                    )
                    .is_some()
                {
                    return;
                }
                self.emit(
                    "user-input.requested",
                    turn_id,
                    Some(request_id),
                    json!({ "questions": questions }),
                )
                .await;
            }
            "permission.asked" => {
                let request_id = v1_request_id(&properties)
                    .unwrap_or("permission-1")
                    .to_owned();
                if self.should_auto_decline_code_review().await
                    && !self
                        .inner
                        .pending_permissions
                        .lock()
                        .await
                        .contains_key(&request_id)
                {
                    self.schedule_code_review_auto_decline(
                        AutoDeclineKind::V1Permission,
                        request_id,
                        None,
                        turn_id,
                    )
                    .await;
                    return;
                }
                let detail = v1_permission_detail(&properties);
                // One the resume already showed keeps its route and is not shown again.
                if self
                    .inner
                    .pending_permissions
                    .lock()
                    .await
                    .insert(request_id.clone(), turn_id.clone())
                    .is_some()
                {
                    return;
                }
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
            }
            // Answered elsewhere, such as in the OpenCode terminal: a shown ask is resolved, and
            // one not routed yet is remembered so a recovery read does not show it.
            "permission.replied" | "question.replied" | "question.rejected" => {
                let Some(request_id) = properties
                    .get("requestID")
                    .or_else(|| properties.get("permissionID"))
                    .or_else(|| properties.get("id"))
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                else {
                    return;
                };
                // Every settlement is remembered under the route's lock, which recovery holds
                // while it routes, so a recovery read that still lists the ask never shows it.
                // Hold a settlement guard across map removal and `self.emit` so neither recovery
                // (`requests.listed`) nor a duplicate reply can race in the gap before the
                // settlement event enters `events_tx` (#451, #456).
                let _settling_guard = self.guard_settling_request(&request_id);
                let resolved = if event_type == "permission.replied" {
                    let sse_decision = v1_permission_decision_from_event(&properties);
                    let mut pending = self.inner.pending_permissions.lock().await;
                    let mut sync = self.inner.v1_permission_sync.lock().await;
                    let auto_settled = self
                        .record_provider_settlement_for_auto_decline(
                            AutoDeclineKind::V1Permission,
                            &request_id,
                        )
                        .await;
                    sync.mark_settled(&request_id);
                    if sync.answering.contains(&request_id) {
                        sync.settled_while_answering
                            .insert(request_id.clone(), sse_decision.clone());
                    }
                    // Always settle and emit immediately from the authoritative SSE event so a
                    // stalled permission POST cannot hold an already-decided card open (#451, #456).
                    let mut payload = json!({ "requestType": "exec_command_approval" });
                    if let Some(decision) = sse_decision {
                        payload["decision"] = json!(decision);
                    }
                    pending
                        .remove(&request_id)
                        .map(|turn_id| ("request.resolved", turn_id, payload.clone()))
                        .or_else(|| {
                            auto_settled.then(|| ("request.resolved", turn_id.clone(), payload))
                        })
                } else {
                    let mut pending = self.inner.pending_questions.lock().await;
                    let mut sync = self.inner.v1_question_sync.lock().await;
                    let auto_settled = self
                        .record_provider_settlement_for_auto_decline(
                            AutoDeclineKind::V1Question,
                            &request_id,
                        )
                        .await;
                    sync.mark_settled(&request_id);
                    let disposition = if event_type == "question.rejected" {
                        crate::provider::UserInputResponseDisposition::Skipped
                    } else {
                        crate::provider::UserInputResponseDisposition::Answered
                    };
                    let sse_answers = if event_type == "question.rejected" {
                        None
                    } else {
                        properties.get("answers").map(|raw| {
                            let pending_questions = pending
                                .get(&request_id)
                                .map(|question| question.questions.as_slice())
                                .unwrap_or(&[]);
                            parse_v1_sse_question_answers(raw, pending_questions)
                        })
                    };
                    if sync.answering.contains(&request_id) {
                        sync.settled_while_answering.insert(
                            request_id.clone(),
                            SettledOutcome {
                                disposition,
                                answers: sse_answers,
                            },
                        );
                        None
                    } else {
                        pending
                            .remove(&request_id)
                            .map(|question| {
                                (
                                    "user-input.resolved",
                                    question.turn_id,
                                    crate::provider::build_user_input_resolved_payload(
                                        sse_answers.unwrap_or_else(|| json!({})),
                                        disposition,
                                        &question.questions,
                                    ),
                                )
                            })
                            .or_else(|| {
                                auto_settled.then(|| {
                                    (
                                        "user-input.resolved",
                                        turn_id.clone(),
                                        json!({ "answers": {} }),
                                    )
                                })
                            })
                    }
                };
                if let Some((event_type, turn_id, payload)) = resolved {
                    self.emit(event_type, turn_id, Some(request_id), payload)
                        .await;
                }
            }
            unhandled => {
                // Unknown SSE event types were discarded unlogged, with no
                // metric either. Event type only — properties carry content.
                tracing::debug!(
                    provider = "opencode",
                    event_type = unhandled,
                    "dropped an unhandled opencode event"
                );
            }
        }
    }

    /// Whether the resume's check for a running execution is still pending.
    #[cfg(test)]
    pub(super) async fn adopt_pending(&self) -> bool {
        self.inner.v2.lock().await.adopt_pending
    }

    pub(super) async fn handle_v2_event(&self, event: Value) {
        let normalized = self.inner.v2.lock().await.normalizer.normalize(&event);
        if !normalized.is_empty()
            && let Ok(root_session_id) = self.session_id().await
        {
            let received_at_ms = observation_time_ms();
            for activity_event in normalized {
                self.observe_activity_event(&root_session_id, &activity_event, received_at_ms)
                    .await;
            }
        }
        if event.get("type").and_then(Value::as_str) == Some("server.connected") {
            let (asks, reconcile) = {
                let mut v2 = self.inner.v2.lock().await;
                (
                    std::mem::take(&mut v2.recovered_asks),
                    std::mem::take(&mut v2.reconcile_asks_on_connect),
                )
            };
            if reconcile {
                self.spawn_v2_show_recovered_asks(asks);
            }
            let unanswerable =
                std::mem::take(&mut self.inner.v2.lock().await.recovered_unanswerable);
            for (form_id, session_id) in unanswerable {
                self.spawn_v2_cancel_unanswerable_form(form_id, session_id, None)
                    .await;
            }
            let adopt = std::mem::take(&mut self.inner.v2.lock().await.adopt_on_connect);
            if adopt && let Ok(session_id) = self.session_id().await {
                self.spawn_v2_adopt_running_execution(session_id).await;
            }
        }
        let outputs = {
            let mut v2 = self.inner.v2.lock().await;
            let Some(translator) = v2.translator.as_mut() else {
                return;
            };
            let outputs = translator.handle(&event);
            let executions = outputs
                .iter()
                .filter(|output| {
                    matches!(output, V2Output::ExecutionStarted | V2Output::TurnEnded(_))
                })
                .count() as u64;
            v2.executions_seen = v2.executions_seen.wrapping_add(executions);
            // The stream reported the execution's lifecycle, so it no longer needs the check.
            if executions > 0 {
                v2.adopt_pending = false;
            }
            outputs
        };
        for output in outputs {
            // Output of an execution the resume's check has not confirmed yet shows it running:
            // it gets its turn before the output is forwarded, so the reply and its completion
            // share one turn.
            if matches!(
                output,
                V2Output::TextDelta { .. } | V2Output::AssistantCompleted { .. }
            ) {
                let v2 = self.inner.v2.lock().await;
                if v2.adopt_pending && self.inner.active_turn_id.lock().await.is_none() {
                    self.begin_provider_started_turn().await;
                }
                drop(v2);
            }
            let turn_id = self.inner.active_turn_id.lock().await.clone();
            match output {
                V2Output::ExecutionStarted => {
                    // OpenCode 2 starts executions on its own, such as to deliver a background
                    // subagent's result. Report them as turns rather than hiding them.
                    if turn_id.is_none() {
                        self.begin_provider_started_turn().await;
                    }
                }
                V2Output::TextDelta { message_id, delta } => {
                    self.emit_with_item_id(
                        "content.delta",
                        turn_id,
                        Some(message_id),
                        None,
                        json!({ "streamKind": "assistant_text", "delta": delta }),
                    )
                    .await;
                }
                V2Output::AssistantCompleted { message_id } => {
                    self.emit_with_item_id(
                        "message.assistant.completed",
                        turn_id,
                        Some(message_id),
                        None,
                        json!({}),
                    )
                    .await;
                }
                V2Output::TurnEnded(failure) => {
                    let Some(completed_turn_id) = self.inner.active_turn_id.lock().await.take()
                    else {
                        if let Some(failure) = failure.filter(|failure| failure.state == "failed") {
                            self.emit(
                                "runtime.error",
                                None,
                                None,
                                json!({ "message": failure.message, "class": failure.class }),
                            )
                            .await;
                        }
                        continue;
                    };
                    self.reset_auto_decline_turn_cancellation();
                    let payload = match failure {
                        None => json!({ "state": "completed", "stopReason": "completed" }),
                        Some(failure) => failure.completion_payload(),
                    };
                    self.emit("turn.completed", Some(completed_turn_id), None, payload)
                        .await;
                }
                V2Output::PermissionAsked {
                    request_id,
                    session_id,
                    detail,
                } => {
                    if self.should_auto_decline_code_review().await
                        && !self
                            .inner
                            .v2
                            .lock()
                            .await
                            .permissions
                            .contains_key(&request_id)
                    {
                        self.schedule_code_review_auto_decline(
                            AutoDeclineKind::V2Permission,
                            request_id,
                            Some(session_id),
                            turn_id,
                        )
                        .await;
                        continue;
                    }
                    // One the resume already routed and showed is not shown again.
                    {
                        let mut v2 = self.inner.v2.lock().await;
                        if v2.permissions.contains_key(&request_id) {
                            continue;
                        }
                        v2.permissions
                            .insert(request_id.clone(), (turn_id.clone(), session_id));
                    }
                    self.emit(
                        "request.opened",
                        turn_id,
                        Some(request_id),
                        json!({ "requestType": "exec_command_approval", "detail": detail }),
                    )
                    .await;
                }
                V2Output::PermissionSettled {
                    request_id,
                    decision,
                } => {
                    // Answered elsewhere, such as in the OpenCode terminal.
                    let _settling_guard = self.guard_settling_request(&request_id);
                    let (pending, auto_settled, was_404_pending_sse) = {
                        let mut v2 = self.inner.v2.lock().await;
                        let was_in_flight = v2
                            .auto_decline_in_flight
                            .remove(&request_id)
                            .inspect(CancellationToken::cancel)
                            .is_some();
                        let was_404 = v2.auto_decline_404_pending_sse.remove(&request_id);
                        let newly_settled = record_auto_decline_settlement(
                            &mut v2,
                            AutoDeclineKind::V2Permission,
                            &request_id,
                        );
                        let pending = if v2.answering.contains(&request_id) {
                            v2.permission_settled_while_answering
                                .insert(request_id.clone(), decision.clone());
                            None
                        } else {
                            v2.permissions.remove(&request_id)
                        };
                        (pending, was_in_flight && newly_settled, was_404)
                    };
                    if let Some((turn_id, _)) = pending {
                        let mut payload = json!({ "requestType": "exec_command_approval" });
                        if let Some(confirmed) = decision {
                            payload["decision"] = json!(confirmed);
                        }
                        self.emit("request.resolved", turn_id, Some(request_id), payload)
                            .await;
                    } else if auto_settled {
                        let mut payload = json!({ "requestType": "exec_command_approval" });
                        if let Some(confirmed) = decision {
                            payload["decision"] = json!(confirmed);
                        }
                        self.emit("request.resolved", turn_id, Some(request_id), payload)
                            .await;
                    } else if was_404_pending_sse && let Some(confirmed) = decision {
                        self.emit(
                            "request.resolved",
                            turn_id,
                            Some(request_id),
                            json!({
                                "requestType": "exec_command_approval",
                                "decision": confirmed,
                            }),
                        )
                        .await;
                    }
                }
                V2Output::FormAsked {
                    form_id,
                    session_id,
                    questions,
                    fields,
                } => {
                    if self.should_auto_decline_code_review().await
                        && !self.inner.v2.lock().await.forms.contains_key(&form_id)
                    {
                        self.schedule_code_review_auto_decline(
                            AutoDeclineKind::V2Form,
                            form_id,
                            Some(session_id),
                            turn_id,
                        )
                        .await;
                        continue;
                    }
                    // One the resume already routed and showed is not shown again.
                    {
                        let mut v2 = self.inner.v2.lock().await;
                        if v2.forms.contains_key(&form_id) {
                            continue;
                        }
                        v2.forms.insert(
                            form_id.clone(),
                            V2PendingForm {
                                turn_id: turn_id.clone(),
                                session_id,
                                fields,
                                questions: questions.clone(),
                            },
                        );
                    }
                    self.emit(
                        "user-input.requested",
                        turn_id,
                        Some(form_id),
                        json!({ "questions": questions }),
                    )
                    .await;
                }
                V2Output::FormUnanswerable {
                    form_id,
                    session_id,
                } => {
                    if self.should_auto_decline_code_review().await {
                        self.schedule_code_review_auto_decline(
                            AutoDeclineKind::V2Form,
                            form_id,
                            Some(session_id),
                            turn_id,
                        )
                        .await;
                        continue;
                    }
                    // A form BiBCode cannot show (such as a sign-in link) would block the agent;
                    // cancelling it tells the agent nobody answered.
                    self.spawn_v2_cancel_unanswerable_form(form_id, session_id, turn_id)
                        .await;
                }
                V2Output::FormSettled {
                    form_id,
                    cancelled,
                    answers,
                } => {
                    let disposition = if cancelled {
                        crate::provider::UserInputResponseDisposition::Cancelled
                    } else {
                        crate::provider::UserInputResponseDisposition::Answered
                    };
                    let outcome = SettledOutcome {
                        disposition,
                        answers: if cancelled { None } else { answers },
                    };
                    let _settling_guard = self.guard_settling_request(&form_id);
                    let (pending, auto_settled) = {
                        let mut v2 = self.inner.v2.lock().await;
                        let was_in_flight = v2
                            .auto_decline_in_flight
                            .remove(&form_id)
                            .inspect(CancellationToken::cancel)
                            .is_some();
                        let newly_settled = record_auto_decline_settlement(
                            &mut v2,
                            AutoDeclineKind::V2Form,
                            &form_id,
                        );
                        let pending = if v2.answering.contains(&form_id) {
                            v2.settled_while_answering
                                .insert(form_id.clone(), Some(outcome.clone()));
                            None
                        } else {
                            v2.forms.remove(&form_id)
                        };
                        (pending, was_in_flight && newly_settled)
                    };
                    if let Some(form) = pending {
                        self.emit(
                            "user-input.resolved",
                            form.turn_id,
                            Some(form_id),
                            crate::provider::build_user_input_resolved_payload(
                                outcome.answers.unwrap_or_else(|| json!({})),
                                outcome.disposition,
                                &form.questions,
                            ),
                        )
                        .await;
                    } else if auto_settled {
                        self.emit_auto_decline_resolved(AutoDeclineKind::V2Form, form_id, turn_id)
                            .await;
                    }
                }
                V2Output::Usage { mut usage, model } => {
                    let max_tokens = match model {
                        Some(model) => self
                            .inner
                            .v2
                            .lock()
                            .await
                            .context_windows
                            .get(&model)
                            .copied(),
                        None => None,
                    };
                    if let Some(max_tokens) = max_tokens {
                        usage["maxTokens"] = json!(max_tokens);
                    }
                    self.emit(
                        "thread.token-usage.updated",
                        turn_id,
                        None,
                        json!({ "usage": usage }),
                    )
                    .await;
                }
                V2Output::Compaction {
                    item_id,
                    status,
                    detail,
                } => {
                    let mut payload = json!({
                        "itemType": "context_compaction",
                        "status": status,
                        "title": "Conversation compaction",
                    });
                    if let Some(detail) = detail {
                        payload["detail"] = json!(detail);
                    }
                    let event_type = if status == "inProgress" {
                        "item.started"
                    } else {
                        "item.completed"
                    };
                    self.emit_with_item_id(event_type, turn_id, Some(item_id), None, payload)
                        .await;
                }
                V2Output::Retry { message, class } => {
                    self.emit(
                        "runtime.warning",
                        turn_id,
                        None,
                        json!({ "message": message, "class": class }),
                    )
                    .await;
                }
            }
        }
    }

    /// Reads each model's context window for the context meter: once, and once more for a
    /// selected model the last read did not list (one added to the server since). A catalog that
    /// cannot be read is read again before the next prompt, and the meter shows usage without a
    /// maximum meanwhile.
    async fn v2_load_context_windows(&self, selected: Option<(String, String)>) {
        if self
            .inner
            .v2
            .lock()
            .await
            .context_windows_answered
            .as_ref()
            .is_some_and(|answered| {
                selected
                    .as_ref()
                    .is_none_or(|model| answered.contains(model))
            })
        {
            return;
        }
        let Ok(url) = self.v2_url(&["model"], true) else {
            return;
        };
        let read = async {
            let response = self.inner.client.get(url).send().await.ok()?;
            if !response.status().is_success() {
                return None;
            }
            response.json::<Value>().await.ok()
        };
        match tokio::time::timeout(CONTEXT_WINDOW_LOOKUP_TIMEOUT, read).await {
            Ok(Some(models)) => {
                let windows = v2::context_windows(&models);
                let mut v2 = self.inner.v2.lock().await;
                let answered = v2.context_windows_answered.get_or_insert_default();
                answered.extend(windows.keys().cloned());
                answered.extend(selected);
                v2.context_windows = windows;
            }
            _ => tracing::debug!(
                provider = "opencode",
                "the OpenCode 2 model catalog could not be read for context windows"
            ),
        }
    }

    /// Sends BiBCode's agent and model selection to an OpenCode 2 session when it changed, since
    /// OpenCode 2 keeps them as session state rather than per prompt.
    async fn v2_sync_selection(&self, session_id: &str) -> Result<(), OpenCodeRuntimeError> {
        let model = self.inner.model.lock().await.clone();
        let selected = model.clone();
        let variant = self.inner.selected_variant.lock().await.clone();
        let (synced_model, synced_agent, synced_runtime_mode) = {
            let v2 = self.inner.v2.lock().await;
            (
                v2.synced_model.clone(),
                v2.synced_agent,
                v2.synced_runtime_mode.clone(),
            )
        };
        if synced_runtime_mode.as_deref() != Some(self.inner.runtime_mode.lock().await.as_str()) {
            self.v2_sync_permissions(session_id).await?;
        }
        if !synced_agent {
            // A resumed session keeps the agent it last had, so no selected agent means
            // OpenCode's default one, as a new session would get.
            let agent = match self.inner.agent.clone() {
                Some(agent) => Some(agent),
                None => self.v2_default_agent().await?,
            };
            if let Some(agent) = agent.as_deref() {
                let response = self
                    .inner
                    .client
                    .post(self.v2_url(&["session", session_id, "agent"], false)?)
                    .json(&json!({ "agent": agent }))
                    .send()
                    .await
                    .map_err(|error| OpenCodeRuntimeError::Http(error.to_string()))?;
                if !response.status().is_success() {
                    return Err(OpenCodeRuntimeError::Http(format!(
                        "agent selection returned HTTP {}",
                        response.status()
                    )));
                }
            }
            self.inner.v2.lock().await.synced_agent = true;
        }
        if let Some((provider_id, model_id)) = model {
            let desired = (provider_id, model_id, variant);
            if synced_model.as_ref() != Some(&desired) {
                let response = self
                    .inner
                    .client
                    .post(self.v2_url(&["session", session_id, "model"], false)?)
                    .json(&json!({
                        "model": v2::model_ref(&desired.0, &desired.1, desired.2.as_deref()),
                    }))
                    .send()
                    .await
                    .map_err(|error| OpenCodeRuntimeError::Http(error.to_string()))?;
                if !response.status().is_success() {
                    return Err(OpenCodeRuntimeError::Http(format!(
                        "model selection returned HTTP {}",
                        response.status()
                    )));
                }
                self.inner.v2.lock().await.synced_model = Some(desired);
            }
        }
        self.v2_load_context_windows(selected).await;
        Ok(())
    }

    /// Routes replies to the permission requests and forms a resumed session and its descendants
    /// are still waiting on: OpenCode's event stream does not replay asks made before BiBCode
    /// connected. Those BiBCode can show are returned to be shown once the stream connects; those
    /// it cannot are queued for cancellation. A read that failed leaves the reconciliation after
    /// the subscription to try again.
    /// Also returns, when every read completed, the ids of every ask listed (#187).
    async fn v2_restore_pending_asks(
        &self,
        root_session_id: &str,
    ) -> (Vec<(&'static str, String, Value)>, Option<Vec<String>>) {
        let (complete, pending) = self.v2_read_pending_asks(root_session_id).await;
        let listed = if complete {
            let mut ids = Vec::with_capacity(pending.len());
            let mut all_valid = true;
            for (_, _, ask) in &pending {
                match v2_request_id(ask) {
                    Some(id) => ids.push(id.to_owned()),
                    None => {
                        all_valid = false;
                        break;
                    }
                }
            }
            all_valid.then_some(ids)
        } else {
            None
        };
        let (recovered, unanswerable) = self.v2_route_pending_asks(pending).await;
        self.inner
            .v2
            .lock()
            .await
            .recovered_unanswerable
            .extend(unanswerable);
        (recovered, listed)
    }

    /// Reads the session tree under the root and each session's pending permissions and forms,
    /// each read bounded. Returns whether every read succeeded (a failure is logged) and the
    /// asks found as (session id, kind, ask).
    async fn v2_read_pending_asks(
        &self,
        root_session_id: &str,
    ) -> (bool, Vec<(String, &'static str, Value)>) {
        let mut complete = true;
        let mut sessions = vec![root_session_id.to_owned()];
        let mut queue = VecDeque::from([(root_session_id.to_owned(), 0_usize)]);
        while let Some((parent, depth)) = queue.pop_front() {
            if depth == MAX_LINEAGE_DEPTH || sessions.len() >= RECONCILIATION_CHILD_LIMIT {
                // Subagents past the bound may hold asks of their own.
                complete = false;
                continue;
            }
            let url = match self
                .v2_url(&["session"], false)
                .and_then(|url| append_query_pair(url, "parentID", &parent))
            {
                Ok(url) => url,
                Err(_) => {
                    complete = false;
                    break;
                }
            };
            // Only a well-formed list is authoritative: a response without its `data` array
            // lists nothing, so the read is incomplete, never complete and empty (#187).
            let Some(children) = self
                .v2_get_json(url)
                .await
                .and_then(|children| children.get("data").and_then(Value::as_array).cloned())
            else {
                tracing::warn!(
                    provider = "opencode",
                    "a resumed OpenCode 2 session's subagents could not be listed"
                );
                complete = false;
                continue;
            };
            let mut found = Vec::new();
            for child in &children {
                match child
                    .get("id")
                    .and_then(Value::as_str)
                    .filter(|child| valid_key(child))
                {
                    Some(child) => found.push(child.to_owned()),
                    // A subagent BiBCode cannot name may hold asks it cannot read (#187).
                    None => complete = false,
                }
            }
            for child in found {
                if !sessions.contains(&child) {
                    queue.push_back((child.clone(), depth + 1));
                    sessions.push(child);
                }
            }
        }
        let mut asks = Vec::new();
        for session_id in &sessions {
            if let Some(translator) = self.inner.v2.lock().await.translator.as_mut() {
                translator.track_descendant(session_id);
            }
            for kind in ["permission", "form"] {
                let list = match self.v2_url(&["session", session_id, kind], false) {
                    Ok(url) => self.v2_get_json(url).await,
                    Err(_) => None,
                };
                let Some(items) = list
                    .as_ref()
                    .and_then(|list| list.get("data"))
                    .and_then(Value::as_array)
                else {
                    tracing::warn!(
                        provider = "opencode",
                        kind,
                        "a resumed OpenCode 2 session's pending asks could not be listed"
                    );
                    complete = false;
                    continue;
                };
                if v2_extract_validated_ids(items).is_none() {
                    tracing::warn!(
                        provider = "opencode",
                        kind,
                        "a resumed OpenCode 2 session's pending ask list contained an entry without an id"
                    );
                    complete = false;
                }
                asks.extend(
                    items
                        .iter()
                        .map(|item| (session_id.clone(), kind, item.clone())),
                );
            }
        }
        (complete, asks)
    }

    /// Routes the listed asks not routed, settled or cancelled yet. Returns those to show, marked
    /// `recovered`, and the forms BiBCode cannot show, to be cancelled.
    async fn v2_route_pending_asks(
        &self,
        asks: Vec<(String, &'static str, Value)>,
    ) -> (Vec<(&'static str, String, Value)>, Vec<(String, String)>) {
        let auto_decline = self.should_auto_decline_code_review().await;
        let mut recovered = Vec::new();
        let mut unanswerable = Vec::new();
        let mut to_auto_decline = Vec::new();
        {
            let mut v2 = self.inner.v2.lock().await;
            for (session_id, kind, ask) in asks {
                let Some(id) = v2_request_id(&ask) else {
                    continue;
                };
                if v2.settled.contains(id) {
                    continue;
                }
                if auto_decline {
                    let decl_kind = if kind == "permission" {
                        if v2.permissions.contains_key(id) {
                            continue;
                        }
                        AutoDeclineKind::V2Permission
                    } else {
                        if v2.forms.contains_key(id) || v2.cancelled_forms.contains(id) {
                            continue;
                        }
                        AutoDeclineKind::V2Form
                    };
                    if let Some(settled_token) = claim_auto_decline(&mut v2, decl_kind, id) {
                        to_auto_decline.push((decl_kind, id.to_owned(), session_id, settled_token));
                    }
                    continue;
                }
                if kind == "permission" {
                    if v2.permissions.contains_key(id) {
                        continue;
                    }
                    v2.permissions
                        .insert(id.to_owned(), (None, session_id.clone()));
                    recovered.push((
                        "request.opened",
                        id.to_owned(),
                        json!({
                            "requestType": "exec_command_approval",
                            "detail": v2::permission_detail(&ask),
                            "recovered": true,
                        }),
                    ));
                    continue;
                }
                if v2.forms.contains_key(id) || v2.cancelled_forms.contains(id) {
                    continue;
                }
                // One BiBCode cannot show is cancelled, as a live one is.
                let Some((questions, fields)) = v2::form_questions(&ask) else {
                    if !unanswerable.iter().any(|(form_id, _)| form_id == id) {
                        unanswerable.push((id.to_owned(), session_id.clone()));
                    }
                    continue;
                };
                v2.forms.insert(
                    id.to_owned(),
                    V2PendingForm {
                        turn_id: None,
                        session_id: session_id.clone(),
                        fields,
                        questions: questions.clone(),
                    },
                );
                recovered.push((
                    "user-input.requested",
                    id.to_owned(),
                    json!({ "questions": questions, "recovered": true }),
                ));
            }
        }
        for (kind, id, session_id, settled_token) in to_auto_decline {
            self.spawn_claimed_auto_decline(kind, id, Some(session_id), None, settled_token);
        }
        (recovered, unanswerable)
    }

    async fn record_provider_settlement_for_auto_decline(
        &self,
        kind: AutoDeclineKind,
        request_id: &str,
    ) -> bool {
        let mut v2 = self.inner.v2.lock().await;
        let was_in_flight = v2
            .auto_decline_in_flight
            .remove(request_id)
            .inspect(CancellationToken::cancel)
            .is_some();
        let was_404 = v2.auto_decline_404_pending_sse.remove(request_id);
        let newly_settled = record_auto_decline_settlement(&mut v2, kind, request_id);
        (was_in_flight && newly_settled) || was_404
    }

    /// Best-effort OpenCode 1 JSON read that distinguishes 404 (`Ok(None)`) from transient
    /// transport/5xx errors (`Err(())`), bounded to a per-call timeout.
    async fn v1_get_json_checked(
        &self,
        url: String,
        timeout: Duration,
    ) -> Result<Option<Value>, ()> {
        let read = async {
            let response = self.inner.client.get(url).send().await.map_err(|_| ())?;
            if response.status() == reqwest::StatusCode::NOT_FOUND {
                return Ok(None);
            }
            if !response.status().is_success() {
                return Err(());
            }
            response.json::<Value>().await.map(Some).map_err(|_| ())
        };
        tokio::time::timeout(timeout, read).await.map_err(|_| ())?
    }

    /// Resolves whether any unknown candidate `sessionID`s present in pending OpenCode 1 asks
    /// belong to verified descendants of `root_session_id`. Performs zero HTTP requests when all
    /// pending asks already belong to the root or cached verified children. Returns the allowed
    /// session IDs plus whether ownership resolution was complete (false on transient errors or
    /// deadline expiry so recovery retries).
    async fn v1_resolve_review_ownership(
        &self,
        root_session_id: &str,
        candidates: &HashSet<String>,
    ) -> (HashSet<String>, bool) {
        const V1_OWNERSHIP_DEADLINE: Duration = Duration::from_secs(3);

        let mut allowed = HashSet::new();
        allowed.insert(root_session_id.to_owned());
        {
            let v2 = self.inner.v2.lock().await;
            for child in v2.v1_verified_children.iter() {
                allowed.insert(child.clone());
            }
        }
        let mut unknown: Vec<String> = candidates
            .iter()
            .filter(|sid| valid_key(sid) && !allowed.contains(*sid))
            .cloned()
            .collect();
        if unknown.is_empty() {
            return (allowed, true);
        }
        unknown.sort();

        let deadline = tokio::time::Instant::now() + V1_OWNERSHIP_DEADLINE;
        let mut needs_children_bfs = false;
        let mut transient_failure = false;

        // 1. Fast upward walk via `GET /session/{id}` (`parentID` chain): O(depth) calls per
        //    candidate instead of walking unrelated sibling subtrees.
        for candidate in &unknown {
            let mut current = candidate.clone();
            let mut chain: Vec<String> = Vec::new();
            let mut visited = HashSet::new();
            for _ in 0..8 {
                if allowed.contains(&current) {
                    let mut v2 = self.inner.v2.lock().await;
                    for id in chain {
                        v2.v1_verified_children.insert(id.clone());
                        allowed.insert(id);
                    }
                    break;
                }
                if !visited.insert(current.clone()) {
                    break;
                }
                let Some(remaining) = deadline.checked_duration_since(tokio::time::Instant::now())
                else {
                    return (allowed, false);
                };
                let Ok(url) = self.session_request_url(&current, &[]) else {
                    break;
                };
                match self.v1_get_json_checked(url, remaining).await {
                    Ok(Some(session)) => {
                        let parent = session
                            .get("parentID")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|id| valid_key(id));
                        match parent {
                            Some(parent_id) => {
                                chain.push(current);
                                current = parent_id.to_owned();
                            }
                            None => {
                                // Either a foreign root session or a server that omits `parentID`
                                // on `/session/{id}` (fall back to `/children` check).
                                if session.get("parentID").is_none() {
                                    needs_children_bfs = true;
                                }
                                break;
                            }
                        }
                    }
                    Ok(None) => {
                        needs_children_bfs = true;
                        break;
                    }
                    Err(()) => {
                        transient_failure = true;
                        needs_children_bfs = true;
                        break;
                    }
                }
            }
        }

        // 2. Fallback to bounded `/session/{parent}/children` BFS only when upward lookup left
        //    unknown candidates unresolved, still within the single overall deadline.
        if needs_children_bfs && unknown.iter().any(|id| !allowed.contains(id)) {
            let mut bfs_transient = false;
            let mut queue = std::collections::VecDeque::new();
            let mut visited_parents = HashSet::new();
            queue.push_back((root_session_id.to_owned(), 0usize));
            visited_parents.insert(root_session_id.to_owned());
            while let Some((parent_id, depth)) = queue.pop_front() {
                if depth >= 4 || allowed.len() > MAX_TRACKED_SETTLEMENTS {
                    break;
                }
                if !unknown.iter().any(|id| !allowed.contains(id)) {
                    break;
                }
                let Some(remaining) = deadline.checked_duration_since(tokio::time::Instant::now())
                else {
                    return (allowed, false);
                };
                let Ok(url) = self.session_request_url(&parent_id, &["children"]) else {
                    continue;
                };
                let children = match self.v1_get_json_checked(url, remaining).await {
                    Ok(Some(Value::Array(children))) => children,
                    Ok(_) => continue,
                    Err(()) => {
                        bfs_transient = true;
                        continue;
                    }
                };
                let mut v2 = self.inner.v2.lock().await;
                for child in children {
                    let Some(child_id) = child
                        .get("id")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|id| valid_key(id) && *id != root_session_id)
                    else {
                        continue;
                    };
                    let child_parent = child.get("parentID").and_then(Value::as_str).map(str::trim);
                    if child_parent != Some(parent_id.as_str()) {
                        continue;
                    }
                    v2.v1_verified_children.insert(child_id.to_owned());
                    if allowed.insert(child_id.to_owned())
                        && visited_parents.insert(child_id.to_owned())
                    {
                        queue.push_back((child_id.to_owned(), depth + 1));
                    }
                }
            }
            transient_failure = bfs_transient;
        }

        let complete = !transient_failure || unknown.iter().all(|id| allowed.contains(id));
        (allowed, complete)
    }

    /// The permissions and questions an OpenCode 1 session was waiting on when it resumed, read
    /// from OpenCode's pending lists (they span every session, so only this one's are kept). Each
    /// gets its reply route now and is shown once the event stream connects. OpenCode 1 asks are
    /// shown whatever their fields, as live ones are.
    /// Also returns, when both lists were read, the ids of every ask they list, any session's,
    /// as OpenCode's ids are unique (#187).
    async fn v1_restore_pending_asks(
        &self,
        session_id: &str,
    ) -> (Vec<(&'static str, String, Value)>, Option<Vec<String>>) {
        self.inner.v2.lock().await.v1_settled.clear();
        let auto_decline = self.should_auto_decline_code_review().await;
        let mut recovered = Vec::new();
        let permissions = match self.request_url("/permission") {
            Ok(url) => self.v2_get_json(url).await,
            Err(_) => None,
        };
        let questions = match self.request_url("/question") {
            Ok(url) => self.v2_get_json(url).await,
            Err(_) => None,
        };
        let (allowed_sessions, ownership_complete) = if auto_decline {
            let candidates = permissions
                .iter()
                .chain(questions.iter())
                .filter_map(Value::as_array)
                .flatten()
                .filter_map(|request| request.get("sessionID").and_then(Value::as_str))
                .map(str::to_owned)
                .collect::<HashSet<_>>();
            self.v1_resolve_review_ownership(session_id, &candidates)
                .await
        } else {
            (HashSet::from([session_id.to_owned()]), true)
        };
        let mut unowned_ids = HashSet::new();
        for request in permissions
            .iter()
            .chain(questions.iter())
            .filter_map(Value::as_array)
            .flatten()
        {
            let Some(request_id) = v1_request_id(request) else {
                continue;
            };
            let session_field = request
                .get("sessionID")
                .and_then(Value::as_str)
                .filter(|sid| !sid.is_empty());
            if session_field.is_none()
                || (!ownership_complete
                    && session_field.is_some_and(|sid| !allowed_sessions.contains(sid)))
            {
                unowned_ids.insert(request_id.to_owned());
            }
        }
        let listed_ids = |list: &Option<Value>| {
            list.as_ref()
                .and_then(Value::as_array)
                .and_then(|requests| v1_extract_validated_ids(requests))
        };
        let listed = listed_ids(&permissions).zip(listed_ids(&questions)).map(
            |(mut permissions, questions)| {
                permissions.extend(questions);
                permissions
            },
        );
        let of_session = |list: &Option<Value>| {
            list.iter()
                .filter_map(Value::as_array)
                .flatten()
                .filter(|request| {
                    request
                        .get("sessionID")
                        .and_then(Value::as_str)
                        .is_some_and(|sid| allowed_sessions.contains(sid))
                })
                .cloned()
                .collect::<Vec<_>>()
        };
        if auto_decline {
            let mut to_auto_decline = Vec::new();
            {
                let mut v2 = self.inner.v2.lock().await;
                for request in of_session(&permissions) {
                    if let Some(request_id) = v1_request_id(&request)
                        && let Some(settled_token) =
                            claim_auto_decline(&mut v2, AutoDeclineKind::V1Permission, request_id)
                    {
                        to_auto_decline.push((
                            AutoDeclineKind::V1Permission,
                            request_id.to_owned(),
                            settled_token,
                        ));
                    }
                }
                for request in of_session(&questions) {
                    if let Some(request_id) = v1_request_id(&request)
                        && let Some(settled_token) =
                            claim_auto_decline(&mut v2, AutoDeclineKind::V1Question, request_id)
                    {
                        to_auto_decline.push((
                            AutoDeclineKind::V1Question,
                            request_id.to_owned(),
                            settled_token,
                        ));
                    }
                }
            }
            for (kind, request_id, settled_token) in to_auto_decline {
                self.spawn_claimed_auto_decline(kind, request_id, None, None, settled_token);
            }
        } else {
            {
                let mut pending = self.inner.pending_permissions.lock().await;
                for request in of_session(&permissions) {
                    let Some(request_id) = v1_request_id(&request) else {
                        continue;
                    };
                    if pending.contains_key(request_id) {
                        continue;
                    }
                    pending.insert(request_id.to_owned(), None);
                    recovered.push((
                        "request.opened",
                        request_id.to_owned(),
                        json!({
                            "requestType": "exec_command_approval",
                            "detail": v1_permission_detail(&request),
                            "recovered": true,
                        }),
                    ));
                }
            }
            let mut pending = self.inner.pending_questions.lock().await;
            for request in of_session(&questions) {
                let Some(request_id) = v1_request_id(&request) else {
                    continue;
                };
                if pending.contains_key(request_id) {
                    continue;
                }
                let questions = v1_questions(&request);
                pending.insert(
                    request_id.to_owned(),
                    PendingQuestion {
                        turn_id: None,
                        questions: questions.clone(),
                    },
                );
                recovered.push((
                    "user-input.requested",
                    request_id.to_owned(),
                    json!({ "questions": questions, "recovered": true }),
                ));
            }
        }
        self.update_v1_unowned_listed_ids(unowned_ids, listed.is_some());
        (recovered, listed)
    }

    fn trigger_v1_unowned_reread(&self) {
        if self
            .inner
            .v1_reread_in_flight
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        struct ResetFlag(Arc<RuntimeInner>);
        impl Drop for ResetFlag {
            fn drop(&mut self) {
                self.0.v1_reread_in_flight.store(false, Ordering::Release);
            }
        }
        let runtime = Arc::downgrade(&self.inner);
        let cancellation = self.inner.reconciliation_cancellation.clone();
        let owner_cancellation = self.inner.owner_state.cancellation.clone();
        tokio::spawn(async move {
            let Some(inner) = runtime.upgrade() else {
                return;
            };
            let _reset = ResetFlag(Arc::clone(&inner));
            let runtime = OpenCodeSessionRuntime::internal(inner);
            tokio::select! {
                () = cancellation.cancelled() => {}
                () = owner_cancellation.cancelled() => {}
                () = async {
                    let Ok(session_id) = runtime.session_id().await else {
                        return;
                    };
                    let read_start_event = *runtime.inner.event_counter.lock().await;
                    let fresh = runtime.v1_read_pending_lists().await;
                    let _ = runtime.v1_route_listed(&session_id, &fresh).await;
                    runtime.emit_v1_listed(&fresh, read_start_event).await;
                } => {}
            }
        });
    }

    fn is_ask_recovery_incomplete(&self) -> bool {
        self.inner
            .v1_recovery_state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .incomplete
    }

    fn v1_recovery_snapshot(&self, request_id: &str) -> (bool, bool) {
        let state = self
            .inner
            .v1_recovery_state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        (
            state.incomplete,
            state.unowned_listed_ids.contains(request_id),
        )
    }

    fn update_v1_unowned_listed_ids(&self, unresolved: HashSet<String>, complete_read: bool) {
        let mut guard = self
            .inner
            .v1_recovery_state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if complete_read {
            guard.unowned_listed_ids = unresolved;
        } else {
            guard.unowned_listed_ids.extend(unresolved);
        }
    }

    fn clear_v1_unowned_listed_id(&self, request_id: &str) {
        self.inner
            .v1_recovery_state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .unowned_listed_ids
            .remove(request_id);
    }

    /// Shows the asks an OpenCode 1 session recovered on resume, off the event pump, as
    /// `v2_show_recovered_asks` does: each is checked against a fresh read of its pending list,
    /// so one answered between the resume's read and the subscription is resolved instead of
    /// shown. A reply sent meanwhile already took its route, so it is skipped.
    fn spawn_v1_show_recovered_asks(&self, asks: Vec<(&'static str, String, Value)>) {
        let runtime = Arc::downgrade(&self.inner);
        let cancellation = self.inner.reconciliation_cancellation.clone();
        let owner_cancellation = self.inner.owner_state.cancellation.clone();
        tokio::spawn(async move {
            let Some(inner) = runtime.upgrade() else {
                return;
            };
            let runtime = OpenCodeSessionRuntime::internal(inner);
            tokio::select! {
                () = cancellation.cancelled() => {}
                () = owner_cancellation.cancelled() => {}
                () = runtime.v1_show_recovered_asks(asks) => {}
            }
        });
    }

    async fn v1_show_recovered_asks(&self, asks: Vec<(&'static str, String, Value)>) {
        let Ok(session_id) = self.session_id().await else {
            self.emit_recovery_read().await;
            return;
        };
        // Each list read afresh, now that the event stream is subscribed; `None` when it could
        // not be read (or was malformed), and its recovered asks are then shown.
        let mut read_start_event = *self.inner.event_counter.lock().await;
        let mut fresh = self.v1_read_pending_lists().await;
        let listed = |path: &str, request_id: &str| match fresh.get(path) {
            Some(Some(requests)) => requests
                .iter()
                .any(|request| v1_request_id(request) == Some(request_id)),
            _ => true,
        };
        for (event_type, request_id, ask) in asks {
            if event_type == "request.opened" {
                let mut pending = self.inner.pending_permissions.lock().await;
                if self
                    .inner
                    .v1_permission_sync
                    .lock()
                    .await
                    .answering
                    .contains(&request_id)
                {
                    // A reply in flight owns this entry and reports its settlement (#451, #456).
                    continue;
                }
                if !pending.contains_key(&request_id) {
                    continue;
                }
                if listed("/permission", &request_id) {
                    self.emit(event_type, None, Some(request_id), ask).await;
                } else {
                    let _settling_guard = self.guard_settling_request(&request_id);
                    pending.remove(&request_id);
                    self.inner
                        .v1_permission_sync
                        .lock()
                        .await
                        .mark_settled(&request_id);
                    drop(pending);
                    self.emit(
                        "request.resolved",
                        None,
                        Some(request_id),
                        json!({ "requestType": "exec_command_approval" }),
                    )
                    .await;
                }
            } else {
                let mut pending = self.inner.pending_questions.lock().await;
                if self
                    .inner
                    .v1_question_sync
                    .lock()
                    .await
                    .answering
                    .contains(&request_id)
                {
                    // A reply in flight owns this entry and reports its settlement (#451, #456).
                    continue;
                }
                if !pending.contains_key(&request_id) {
                    continue;
                }
                if listed("/question", &request_id) {
                    self.emit(event_type, None, Some(request_id), ask).await;
                } else {
                    let _settling_guard = self.guard_settling_request(&request_id);
                    pending.remove(&request_id);
                    self.inner
                        .v1_question_sync
                        .lock()
                        .await
                        .mark_settled(&request_id);
                    drop(pending);
                    self.emit(
                        "user-input.resolved",
                        None,
                        Some(request_id),
                        json!({ "answers": {} }),
                    )
                    .await;
                }
            }
        }
        let mut ownership_complete = self.v1_route_listed(&session_id, &fresh).await;
        self.emit_v1_listed(&fresh, read_start_event).await;
        // The first read since the subscription finished, completed or not: the asks it found
        // are shown, so queued messages may go (#187).
        self.emit_recovery_read().await;
        // A list (or child-ownership check) that could not be read is read again with a backoff,
        // each failure logged, so the asks it holds still appear or auto-decline.
        let mut delay = RESUME_READ_RETRY_FIRST;
        let mut attempt = 1;
        while fresh.values().any(Option::is_none) || !ownership_complete {
            if attempt == RESUME_READ_ATTEMPTS {
                tracing::warn!(
                    provider = "opencode",
                    "gave up reading a resumed OpenCode 1 session's pending asks"
                );
                break;
            }
            tracing::warn!(
                provider = "opencode",
                attempt,
                "reading a resumed OpenCode 1 session's pending asks again"
            );
            tokio::time::sleep(delay).await;
            delay = delay.saturating_mul(2).min(RESUME_READ_RETRY_LONGEST);
            attempt += 1;
            read_start_event = *self.inner.event_counter.lock().await;
            fresh = self.v1_read_pending_lists().await;
            ownership_complete = self.v1_route_listed(&session_id, &fresh).await;
            self.emit_v1_listed(&fresh, read_start_event).await;
        }
        self.inner.v2.lock().await.v1_settled.clear();
    }

    /// Reports, after a read of both OpenCode 1 lists, the id of every ask they list, any
    /// session's, as OpenCode's ids are unique; a list that could not be read or contains an
    /// entry without a valid id reports nothing.
    async fn emit_v1_listed(
        &self,
        lists: &HashMap<&'static str, Option<Vec<Value>>>,
        read_start_event: u64,
    ) {
        let mut listed = Vec::new();
        for path in ["/permission", "/question"] {
            let Some(Some(requests)) = lists.get(path) else {
                return;
            };
            let Some(ids) = v1_extract_validated_ids(requests) else {
                return;
            };
            listed.extend(ids);
        }
        self.emit_listed_since(listed, read_start_event).await;
    }

    /// Reports the asks a completed read of the provider's pending lists holds, so the server
    /// expires the ones it shows that are gone (#187). Unions any live request opened on SSE
    /// since `read_start_event` under `event_counter` so a concurrent open between list reads can
    /// never be expired (#451, #456).
    async fn emit_listed_since(&self, listed: Vec<String>, read_start_event: u64) {
        self.inner
            .v1_recovery_state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .incomplete = false;
        let auto_decline = self.should_auto_decline_code_review().await;
        let (settled_exclusions, v2_answering, auto_decline_in_flight): (
            HashSet<String>,
            Vec<String>,
            Vec<String>,
        ) = {
            let mut v2 = self.inner.v2.lock().await;
            let listed_set: HashSet<&str> = listed.iter().map(String::as_str).collect();
            v2.auto_decline_unsettled_listed
                .retain(|id| listed_set.contains(id.as_str()));
            let settled = if auto_decline {
                v2.auto_decline_settled
                    .iter()
                    .chain(v2.v1_settled.iter())
                    .chain(v2.settled.iter())
                    .cloned()
                    .collect()
            } else {
                HashSet::new()
            };
            (
                settled,
                v2.answering.iter().cloned().collect(),
                v2.auto_decline_in_flight.keys().cloned().collect(),
            )
        };
        let v1_perm_answering: Vec<String> = self
            .inner
            .v1_permission_sync
            .lock()
            .await
            .answering
            .iter()
            .cloned()
            .collect();
        let v1_q_answering: Vec<String> = self
            .inner
            .v1_question_sync
            .lock()
            .await
            .answering
            .iter()
            .cloned()
            .collect();
        let mut counter = self.inner.event_counter.lock().await;
        if self.inner.events_sealed.load(Ordering::SeqCst) {
            return;
        }
        let mut merged: Vec<String> = listed
            .into_iter()
            .filter(|id| !settled_exclusions.contains(id))
            .collect();
        let mut seen: HashSet<String> = merged.iter().cloned().collect();
        // Keep any request whose reply POST or auto-decline worker is currently in flight OR
        // transitioning to queue its settlement event in `requests.listed` so recovery never
        // expires a card ahead of the in-flight handler's resolution event (#451, #456).
        for request_id in v2_answering
            .into_iter()
            .chain(v1_perm_answering)
            .chain(v1_q_answering)
        {
            if !settled_exclusions.contains(&request_id) && seen.insert(request_id.clone()) {
                merged.push(request_id);
            }
        }
        for request_id in auto_decline_in_flight {
            if seen.insert(request_id.clone()) {
                merged.push(request_id);
            }
        }
        {
            let settling = self
                .inner
                .settling_in_flight
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            for request_id in settling.keys() {
                // Always keep guarded settling IDs protected (even in code-review mode) until
                // their own settlement event has been pushed onto `events_tx` (#451, #456).
                if seen.insert(request_id.clone()) {
                    merged.push(request_id.clone());
                }
            }
        }
        {
            let opened = self
                .inner
                .opened_request_events
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            for (request_id, opened_seq) in opened.iter() {
                if *opened_seq > read_start_event
                    && !settled_exclusions.contains(request_id)
                    && seen.insert(request_id.clone())
                {
                    merged.push(request_id.clone());
                }
            }
        }
        *counter += 1;
        let _ = self.inner.events_tx.send(OpenCodeRuntimeEvent {
            event_id: format!("evt-{}", *counter),
            provider: PROVIDER.to_owned(),
            created_at: FIXED_EVENT_TIME.to_owned(),
            event_type: "requests.listed".to_owned(),
            thread_id: self.inner.thread_id.clone(),
            turn_id: None,
            item_id: None,
            request_id: None,
            payload: json!({ "requestIds": merged }),
            native_event_id: None,
            activity: Vec::new(),
        });
    }

    /// A resumed session reads its pending asks once OpenCode confirms the subscription
    /// (`server.connected`). One still unconfirmed `after` the stream opened counts as a failed
    /// read: it is logged and reported, which releases the session's queued messages (#187). A
    /// later confirmation still reads and shows the asks.
    fn bound_subscription_handshake(&self, after: Duration) {
        let runtime = Arc::downgrade(&self.inner);
        let cancellation = self.inner.reconciliation_cancellation.clone();
        tokio::spawn(async move {
            tokio::select! {
                () = cancellation.cancelled() => return,
                () = tokio::time::sleep(after) => {}
            }
            let Some(inner) = runtime.upgrade() else {
                return;
            };
            let runtime = OpenCodeSessionRuntime::internal(inner);
            let unconfirmed = {
                let v2 = runtime.inner.v2.lock().await;
                if runtime.is_v2() {
                    v2.reconcile_asks_on_connect
                } else {
                    v2.adopt_on_connect
                }
            };
            if unconfirmed {
                tracing::warn!(
                    provider = "opencode",
                    "OpenCode did not confirm a resumed session's event subscription in time"
                );
                runtime.emit_recovery_read().await;
            }
        });
    }

    /// Reports that a resumed session's first read of its pending asks since subscribing
    /// finished, completed or failed, after showing what it found (#187).
    async fn emit_recovery_read(&self) {
        self.emit("requests.recovery-read", None, None, json!({}))
            .await;
    }

    /// OpenCode 1's pending permission and question lists, each read bounded; `None` for one
    /// that could not be read (logged) or was malformed.
    async fn v1_read_pending_lists(&self) -> HashMap<&'static str, Option<Vec<Value>>> {
        let mut lists = HashMap::new();
        for path in ["/permission", "/question"] {
            let requests = match self.request_url(path) {
                Ok(url) => self.v2_get_json(url).await,
                Err(_) => None,
            }
            .and_then(|list| list.as_array().cloned())
            .filter(|items| v1_extract_validated_ids(items).is_some());
            if requests.is_none() {
                tracing::warn!(
                    provider = "opencode",
                    path,
                    "a resumed OpenCode 1 session's pending asks could not be listed"
                );
            }
            lists.insert(path, requests);
        }
        lists
    }

    /// Routes and shows this session's listed asks not routed or settled yet. Returns whether
    /// child-session ownership for any listed review asks was resolved conclusively.
    async fn v1_route_listed(
        &self,
        session_id: &str,
        fresh: &HashMap<&'static str, Option<Vec<Value>>>,
    ) -> bool {
        // An ask created between the resume's read and the subscription is in the fresh lists
        // only (OpenCode does not replay it); one the event stream already delivered has its
        // route and is skipped.
        let auto_decline = self.should_auto_decline_code_review().await;
        let (allowed_sessions, ownership_complete) = if auto_decline {
            let candidates = fresh
                .values()
                .flatten()
                .flatten()
                .filter_map(|request| request.get("sessionID").and_then(Value::as_str))
                .map(str::to_owned)
                .collect::<HashSet<_>>();
            self.v1_resolve_review_ownership(session_id, &candidates)
                .await
        } else {
            (HashSet::from([session_id.to_owned()]), true)
        };
        let mut unresolved_ids = HashSet::new();
        for request in fresh.values().flatten().flatten() {
            let Some(request_id) = v1_request_id(request) else {
                continue;
            };
            let session_field = request
                .get("sessionID")
                .and_then(Value::as_str)
                .filter(|sid| !sid.is_empty());
            if session_field.is_none()
                || (!ownership_complete
                    && session_field.is_some_and(|sid| !allowed_sessions.contains(sid)))
            {
                unresolved_ids.insert(request_id.to_owned());
            }
        }
        let complete_validated_read = ["/permission", "/question"].iter().all(|path| {
            fresh
                .get(path)
                .and_then(Option::as_ref)
                .and_then(|items| v1_extract_validated_ids(items))
                .is_some()
        });
        let has_unresolved = !unresolved_ids.is_empty();
        let of_session = |path: &str| {
            fresh
                .get(path)
                .cloned()
                .flatten()
                .unwrap_or_default()
                .into_iter()
                .filter(|request| {
                    request
                        .get("sessionID")
                        .and_then(Value::as_str)
                        .is_some_and(|sid| allowed_sessions.contains(sid))
                })
                .collect::<Vec<_>>()
        };
        let settled = |request_id: &str| {
            let request_id = request_id.to_owned();
            async move { self.inner.v2.lock().await.v1_settled.contains(&request_id) }
        };
        for request in of_session("/permission") {
            let Some(request_id) = v1_request_id(&request).map(str::to_owned) else {
                continue;
            };
            if auto_decline {
                let already_pending = self
                    .inner
                    .pending_permissions
                    .lock()
                    .await
                    .contains_key(&request_id);
                if !already_pending && !settled(&request_id).await {
                    self.schedule_code_review_auto_decline(
                        AutoDeclineKind::V1Permission,
                        request_id,
                        None,
                        None,
                    )
                    .await;
                }
                continue;
            }
            let mut pending = self.inner.pending_permissions.lock().await;
            let perm_sync = self.inner.v1_permission_sync.lock().await;
            if pending.contains_key(&request_id)
                || perm_sync.is_settled(&request_id)
                || perm_sync.answering.contains(&request_id)
                || settled(&request_id).await
            {
                continue;
            }
            drop(perm_sync);
            pending.insert(request_id.clone(), None);
            self.clear_v1_unowned_listed_id(&request_id);
            self.emit(
                "request.opened",
                None,
                Some(request_id),
                json!({
                    "requestType": "exec_command_approval",
                    "detail": v1_permission_detail(&request),
                    "recovered": true,
                }),
            )
            .await;
        }
        for request in of_session("/question") {
            let Some(request_id) = v1_request_id(&request).map(str::to_owned) else {
                continue;
            };
            if auto_decline {
                let already_pending = self
                    .inner
                    .pending_questions
                    .lock()
                    .await
                    .contains_key(&request_id);
                if !already_pending && !settled(&request_id).await {
                    self.schedule_code_review_auto_decline(
                        AutoDeclineKind::V1Question,
                        request_id,
                        None,
                        None,
                    )
                    .await;
                }
                continue;
            }
            let mut pending = self.inner.pending_questions.lock().await;
            let sync = self.inner.v1_question_sync.lock().await;
            if pending.contains_key(&request_id)
                || sync.is_recently_settled(&request_id)
                || settled(&request_id).await
            {
                continue;
            }
            drop(sync);
            let questions = v1_questions(&request);
            pending.insert(
                request_id.clone(),
                PendingQuestion {
                    turn_id: None,
                    questions: questions.clone(),
                },
            );
            self.clear_v1_unowned_listed_id(&request_id);
            self.emit(
                "user-input.requested",
                None,
                Some(request_id),
                json!({ "questions": questions, "recovered": true }),
            )
            .await;
        }
        // Update `v1_unowned_listed_ids` ONLY AFTER all newly owned permission/question routes
        // have been inserted into `pending_permissions` / `pending_questions` so a concurrent
        // click never sees both the route and the recovery marker absent (#451, #456).
        self.update_v1_unowned_listed_ids(unresolved_ids, complete_validated_read);
        ownership_complete && !has_unresolved
    }

    async fn emit_auto_decline_resolved(
        &self,
        kind: AutoDeclineKind,
        request_id: String,
        turn_id: Option<String>,
    ) {
        match kind {
            AutoDeclineKind::V1Permission | AutoDeclineKind::V2Permission => {
                self.emit(
                    "request.resolved",
                    turn_id,
                    Some(request_id),
                    json!({
                        "requestType": "exec_command_approval",
                        "decision": "decline",
                    }),
                )
                .await;
            }
            AutoDeclineKind::V1Question | AutoDeclineKind::V2Form => {
                self.emit(
                    "user-input.resolved",
                    turn_id,
                    Some(request_id),
                    json!({ "answers": {} }),
                )
                .await;
            }
        }
    }

    async fn schedule_code_review_auto_decline(
        &self,
        kind: AutoDeclineKind,
        request_id: String,
        session_id: Option<String>,
        turn_id: Option<String>,
    ) {
        let claimed = {
            let mut v2 = self.inner.v2.lock().await;
            claim_auto_decline(&mut v2, kind, &request_id)
        };
        if let Some(settled_token) = claimed {
            self.spawn_claimed_auto_decline(kind, request_id, session_id, turn_id, settled_token);
        }
    }

    fn build_auto_decline_request(
        &self,
        kind: AutoDeclineKind,
        request_id: &str,
        session_id: Option<&str>,
    ) -> Result<reqwest::RequestBuilder, OpenCodeRuntimeError> {
        match kind {
            AutoDeclineKind::V1Permission => Ok(self
                .inner
                .client
                .post(self.request_url(&format!("/permission/{request_id}/reply"))?)
                .json(&json!({ "reply": "reject" }))),
            AutoDeclineKind::V1Question => Ok(self
                .inner
                .client
                .post(self.request_url(&format!("/question/{request_id}/reject"))?)),
            AutoDeclineKind::V2Permission => {
                let session_id = session_id.ok_or(OpenCodeRuntimeError::MissingSession)?;
                Ok(self
                    .inner
                    .client
                    .post(self.v2_url(
                        &["session", session_id, "permission", request_id, "reply"],
                        false,
                    )?)
                    .json(&json!({ "decision": v2::permission_decision("decline") })))
            }
            AutoDeclineKind::V2Form => {
                let session_id = session_id.ok_or(OpenCodeRuntimeError::MissingSession)?;
                Ok(self
                    .inner
                    .client
                    .delete(self.v2_url(&["session", session_id, "form", request_id], false)?))
            }
        }
    }

    async fn confirm_auto_decline_gone_on_404(
        &self,
        kind: AutoDeclineKind,
        request_id: &str,
        session_id: Option<&str>,
    ) -> bool {
        match kind {
            AutoDeclineKind::V1Permission => {
                let Ok(url) = self.request_url("/permission") else {
                    return false;
                };
                match self.v1_get_json_checked(url, SIDE_REQUEST_TIMEOUT).await {
                    Ok(Some(list)) => list
                        .as_array()
                        .and_then(|items| v1_extract_validated_ids(items))
                        .is_some_and(|ids| !ids.iter().any(|id| id == request_id)),
                    _ => false,
                }
            }
            AutoDeclineKind::V1Question => {
                let Ok(url) = self.request_url("/question") else {
                    return false;
                };
                match self.v1_get_json_checked(url, SIDE_REQUEST_TIMEOUT).await {
                    Ok(Some(list)) => list
                        .as_array()
                        .and_then(|items| v1_extract_validated_ids(items))
                        .is_some_and(|ids| !ids.iter().any(|id| id == request_id)),
                    _ => false,
                }
            }
            AutoDeclineKind::V2Permission => {
                let Some(session_id) = session_id else {
                    return false;
                };
                let Ok(url) = self.v2_url(&["session", session_id, "permission"], false) else {
                    return false;
                };
                match self.v1_get_json_checked(url, SIDE_REQUEST_TIMEOUT).await {
                    Ok(Some(list)) => list
                        .get("data")
                        .and_then(Value::as_array)
                        .and_then(|items| v2_extract_validated_ids(items))
                        .is_some_and(|ids| !ids.iter().any(|id| id == request_id)),
                    _ => false,
                }
            }
            AutoDeclineKind::V2Form => {
                let Some(session_id) = session_id else {
                    return false;
                };
                let Ok(url) = self.v2_url(&["session", session_id, "form"], false) else {
                    return false;
                };
                match self.v1_get_json_checked(url, SIDE_REQUEST_TIMEOUT).await {
                    Ok(Some(list)) => list
                        .get("data")
                        .and_then(Value::as_array)
                        .and_then(|items| v2_extract_validated_ids(items))
                        .is_some_and(|ids| !ids.iter().any(|id| id == request_id)),
                    _ => false,
                }
            }
        }
    }

    fn spawn_claimed_auto_decline(
        &self,
        kind: AutoDeclineKind,
        request_id: String,
        session_id: Option<String>,
        turn_id: Option<String>,
        settled_token: CancellationToken,
    ) {
        const AUTO_DECLINE_MAX_ATTEMPTS: usize = 3;
        const AUTO_DECLINE_BACKOFF: [Duration; 2] =
            [Duration::from_millis(25), Duration::from_millis(75)];

        let runtime = Arc::downgrade(&self.inner);
        let cancellation = self.inner.reconciliation_cancellation.clone();
        let owner_cancellation = self.inner.owner_state.cancellation.clone();
        let turn_cancellation = self.current_auto_decline_turn_cancellation();
        tokio::spawn(async move {
            let Some(inner) = runtime.upgrade() else {
                return;
            };
            let runtime = OpenCodeSessionRuntime::internal(inner);
            async fn is_turn_superseded(
                runtime: &OpenCodeSessionRuntime,
                turn_id: Option<&str>,
                turn_cancellation: &CancellationToken,
            ) -> bool {
                if turn_cancellation.is_cancelled() {
                    return true;
                }
                if let Some(expected_turn) = turn_id {
                    return runtime.inner.active_turn_id.lock().await.as_deref()
                        != Some(expected_turn);
                }
                false
            }

            let mut last_404_still_listed = false;
            for attempt in 1..=AUTO_DECLINE_MAX_ATTEMPTS {
                if cancellation.is_cancelled()
                    || owner_cancellation.is_cancelled()
                    || settled_token.is_cancelled()
                    || is_turn_superseded(&runtime, turn_id.as_deref(), &turn_cancellation).await
                {
                    runtime
                        .inner
                        .v2
                        .lock()
                        .await
                        .auto_decline_in_flight
                        .remove(&request_id);
                    return;
                }
                let Ok(request) =
                    runtime.build_auto_decline_request(kind, &request_id, session_id.as_deref())
                else {
                    break;
                };
                let outcome = tokio::select! {
                    () = cancellation.cancelled() => {
                        runtime.inner.v2.lock().await.auto_decline_in_flight.remove(&request_id);
                        return;
                    }
                    () = owner_cancellation.cancelled() => {
                        runtime.inner.v2.lock().await.auto_decline_in_flight.remove(&request_id);
                        return;
                    }
                    () = turn_cancellation.cancelled() => {
                        runtime.inner.v2.lock().await.auto_decline_in_flight.remove(&request_id);
                        return;
                    }
                    () = settled_token.cancelled() => {
                        runtime.inner.v2.lock().await.auto_decline_in_flight.remove(&request_id);
                        return;
                    }
                    result = tokio::time::timeout(SIDE_REQUEST_TIMEOUT, request.send()) => result,
                };
                match outcome {
                    Ok(Ok(response))
                        if response.status().is_success()
                            || response.status() == reqwest::StatusCode::NOT_FOUND =>
                    {
                        let is_not_found = response.status() == reqwest::StatusCode::NOT_FOUND;
                        if is_not_found {
                            let confirmed_gone = tokio::select! {
                                () = cancellation.cancelled() => {
                                    runtime.inner.v2.lock().await.auto_decline_in_flight.remove(&request_id);
                                    return;
                                }
                                () = owner_cancellation.cancelled() => {
                                    runtime.inner.v2.lock().await.auto_decline_in_flight.remove(&request_id);
                                    return;
                                }
                                () = turn_cancellation.cancelled() => {
                                    runtime.inner.v2.lock().await.auto_decline_in_flight.remove(&request_id);
                                    return;
                                }
                                () = settled_token.cancelled() => {
                                    runtime.inner.v2.lock().await.auto_decline_in_flight.remove(&request_id);
                                    return;
                                }
                                gone = runtime.confirm_auto_decline_gone_on_404(
                                    kind,
                                    &request_id,
                                    session_id.as_deref(),
                                ) => gone,
                            };
                            if !confirmed_gone {
                                last_404_still_listed = true;
                                tracing::warn!(
                                    provider = "opencode",
                                    attempt,
                                    "OpenCode code-review auto-decline returned HTTP 404 while the ask was still listed or unverifiable"
                                );
                                // Fall through to retry/backoff (or final fallback) without
                                // recording settlement so reconciliation never filters out a
                                // still-live ask (#451, #456).
                            } else {
                                // Hold a settlement guard from before recording settlement through
                                // event enqueue so a concurrent `requests.listed` never expires a
                                // persisted card ahead of this worker's resolution event
                                // (#451, #456).
                                let _settling_guard = runtime.guard_settling_request(&request_id);
                                let emit = {
                                    let mut v2 = runtime.inner.v2.lock().await;
                                    v2.auto_decline_in_flight.remove(&request_id);
                                    let newly_settled =
                                        record_auto_decline_settlement(&mut v2, kind, &request_id);
                                    if newly_settled
                                        && matches!(
                                            kind,
                                            AutoDeclineKind::V1Permission
                                                | AutoDeclineKind::V2Permission
                                        )
                                    {
                                        v2.auto_decline_404_pending_sse.insert(request_id.clone());
                                    }
                                    newly_settled
                                };
                                if emit {
                                    if matches!(
                                        kind,
                                        AutoDeclineKind::V1Permission
                                            | AutoDeclineKind::V2Permission
                                    ) {
                                        // Confirmed-gone HTTP 404 means the permission was already
                                        // settled elsewhere with an unknown decision; emit
                                        // resolution without fabricating `"decline"` so a later
                                        // authoritative SSE can still supply the real decision
                                        // (#451, #456).
                                        runtime
                                            .emit(
                                                "request.resolved",
                                                turn_id,
                                                Some(request_id),
                                                json!({
                                                    "requestType": "exec_command_approval",
                                                }),
                                            )
                                            .await;
                                    } else {
                                        runtime
                                            .emit_auto_decline_resolved(kind, request_id, turn_id)
                                            .await;
                                    }
                                }
                                return;
                            }
                        } else {
                            // Hold a settlement guard from before recording settlement through
                            // event enqueue so a concurrent `requests.listed` never expires a
                            // persisted card ahead of this worker's resolution event (#451, #456).
                            let _settling_guard = runtime.guard_settling_request(&request_id);
                            let emit = {
                                let mut v2 = runtime.inner.v2.lock().await;
                                v2.auto_decline_in_flight.remove(&request_id);
                                record_auto_decline_settlement(&mut v2, kind, &request_id)
                            };
                            if emit {
                                runtime
                                    .emit_auto_decline_resolved(kind, request_id, turn_id)
                                    .await;
                            }
                            return;
                        }
                    }
                    Ok(Ok(response))
                        if response.status().is_client_error()
                            && !matches!(
                                response.status(),
                                reqwest::StatusCode::REQUEST_TIMEOUT
                                    | reqwest::StatusCode::TOO_MANY_REQUESTS
                            ) =>
                    {
                        tracing::warn!(
                            provider = "opencode",
                            status = %response.status(),
                            "OpenCode code-review auto-decline was refused"
                        );
                        break;
                    }
                    Ok(Ok(response)) => {
                        tracing::warn!(
                            provider = "opencode",
                            attempt,
                            status = %response.status(),
                            "OpenCode code-review auto-decline attempt failed transiently"
                        );
                    }
                    Ok(Err(error)) => {
                        let error = error.without_url();
                        tracing::warn!(
                            provider = "opencode",
                            attempt,
                            %error,
                            "OpenCode code-review auto-decline HTTP request failed"
                        );
                    }
                    Err(_) => {
                        tracing::warn!(
                            provider = "opencode",
                            attempt,
                            "OpenCode code-review auto-decline attempt timed out"
                        );
                    }
                }
                if attempt < AUTO_DECLINE_MAX_ATTEMPTS {
                    let delay = AUTO_DECLINE_BACKOFF[attempt - 1];
                    tokio::select! {
                        () = cancellation.cancelled() => {
                            runtime.inner.v2.lock().await.auto_decline_in_flight.remove(&request_id);
                            return;
                        }
                        () = owner_cancellation.cancelled() => {
                            runtime.inner.v2.lock().await.auto_decline_in_flight.remove(&request_id);
                            return;
                        }
                        () = turn_cancellation.cancelled() => {
                            runtime.inner.v2.lock().await.auto_decline_in_flight.remove(&request_id);
                            return;
                        }
                        () = settled_token.cancelled() => {
                            runtime.inner.v2.lock().await.auto_decline_in_flight.remove(&request_id);
                            return;
                        }
                        () = tokio::time::sleep(delay) => {}
                    }
                }
            }

            let _interrupt_gate = runtime.inner.auto_decline_interrupt_gate.lock().await;
            if settled_token.is_cancelled()
                || cancellation.is_cancelled()
                || owner_cancellation.is_cancelled()
                || is_turn_superseded(&runtime, turn_id.as_deref(), &turn_cancellation).await
            {
                runtime
                    .inner
                    .v2
                    .lock()
                    .await
                    .auto_decline_in_flight
                    .remove(&request_id);
                return;
            }
            runtime
                .emit(
                    "runtime.error",
                    turn_id,
                    None,
                    json!({
                        "message": "OpenCode code review could not decline a stray prompt after retries, so the turn is being stopped.",
                        "class": "provider_error",
                    }),
                )
                .await;
            let interrupt_ok = if !settled_token.is_cancelled() && !turn_cancellation.is_cancelled()
            {
                tokio::select! {
                    () = settled_token.cancelled() => true,
                    () = turn_cancellation.cancelled() => true,
                    res = tokio::time::timeout(SIDE_REQUEST_TIMEOUT, runtime.interrupt_turn()) => {
                        matches!(res, Ok(Ok(())))
                    }
                }
            } else {
                true
            };
            {
                let mut v2 = runtime.inner.v2.lock().await;
                v2.auto_decline_in_flight.remove(&request_id);
                if !interrupt_ok
                    && last_404_still_listed
                    && !v2.auto_decline_settled.contains(&request_id)
                    && !v2.v1_settled.contains(&request_id)
                    && !v2.settled.contains(&request_id)
                {
                    v2.auto_decline_unsettled_listed.insert(request_id.clone());
                }
            }
        });
    }

    /// Cancels a form BiBCode cannot show, live or recovered on resume, once per form: off the
    /// event pump and bounded, so a cancel that never answers does not hold later events (or
    /// Stop). The chat is told either way: the agent was told nobody answered, or, when the cancel
    /// failed, it is still waiting. A form already gone (HTTP 404) was settled elsewhere.
    async fn spawn_v2_cancel_unanswerable_form(
        &self,
        form_id: String,
        session_id: String,
        turn_id: Option<String>,
    ) {
        if !self
            .inner
            .v2
            .lock()
            .await
            .cancelled_forms
            .insert(form_id.clone())
        {
            return;
        }
        let request = self
            .v2_url(&["session", &session_id, "form", &form_id], false)
            .map(|url| self.inner.client.delete(url));
        let runtime = Arc::downgrade(&self.inner);
        let cancellation = self.inner.reconciliation_cancellation.clone();
        let owner_cancellation = self.inner.owner_state.cancellation.clone();
        tokio::spawn(async move {
            let cancelled = tokio::select! {
                () = cancellation.cancelled() => return,
                () = owner_cancellation.cancelled() => return,
                cancelled = async {
                    match request {
                        Ok(request) => bounded_send(request).await,
                        Err(error) => Err(error.to_string()),
                    }
                } => cancelled,
            };
            match cancelled {
                Ok(()) => {
                    tracing::warn!(
                        provider = "opencode",
                        "cancelled an OpenCode form BiBCode cannot show"
                    );
                    if let Some(inner) = runtime.upgrade() {
                        OpenCodeSessionRuntime::internal(inner)
                            .emit(
                                "runtime.warning",
                                turn_id,
                                None,
                                json!({
                                    "message": "OpenCode asked for an answer BiBCode can't show, such as free text or a sign-in link, so it was cancelled and the agent was told nobody answered.",
                                }),
                            )
                            .await;
                    }
                }
                Err(error) if error.starts_with("HTTP 404") => tracing::debug!(
                    provider = "opencode",
                    "an OpenCode form BiBCode cannot show was already settled"
                ),
                Err(error) => {
                    tracing::warn!(
                        provider = "opencode",
                        %error,
                        "could not cancel an OpenCode form BiBCode cannot show"
                    );
                    if let Some(inner) = runtime.upgrade() {
                        OpenCodeSessionRuntime::internal(inner)
                            .emit(
                                "runtime.error",
                                turn_id,
                                None,
                                json!({
                                    "message": "OpenCode is waiting for an answer BiBCode can't show. Answer it in the OpenCode terminal, or stop the turn.",
                                    "class": "provider_error",
                                }),
                            )
                            .await;
                    }
                }
            }
        });
    }

    /// Shows the asks recovered on resume, off the event pump so its events keep flowing. The
    /// event stream is connected by now, so an ask answered later arrives as its settlement; one
    /// answered between the resume's read and the subscription is caught by reading the pending
    /// asks again, and resolved instead of shown (its settlement never arrives). An ask is shown
    /// only while its routing entry still stands, under the lock its settlement takes, so a
    /// settlement is never shown before its ask; a reply in flight keeps its entry.
    fn spawn_v2_show_recovered_asks(&self, asks: Vec<(&'static str, String, Value)>) {
        let runtime = Arc::downgrade(&self.inner);
        let cancellation = self.inner.reconciliation_cancellation.clone();
        let owner_cancellation = self.inner.owner_state.cancellation.clone();
        tokio::spawn(async move {
            let Some(inner) = runtime.upgrade() else {
                return;
            };
            let runtime = OpenCodeSessionRuntime::internal(inner);
            // A stopped runtime, or one whose owner dropped it, releases it at once.
            tokio::select! {
                () = cancellation.cancelled() => {}
                () = owner_cancellation.cancelled() => {}
                () = async {
                    runtime.v2_show_recovered_asks(asks).await;
                    runtime.v2_read_asks_again().await;
                } => {}
            }
        });
    }

    /// Once subscribed, reads the pending asks again: one created between the resume's read and
    /// the subscription is listed only now (OpenCode does not replay it), and a read that failed
    /// is tried again with a backoff, each failure logged, until every read succeeds or the
    /// attempts run out. Newly found asks are shown (or, if BiBCode cannot show them, cancelled).
    async fn v2_read_asks_again(&self) {
        let Ok(root_session_id) = self.session_id().await else {
            self.emit_recovery_read().await;
            return;
        };
        let mut delay = RESUME_READ_RETRY_FIRST;
        for attempt in 1..=RESUME_READ_ATTEMPTS {
            let read_start_event = *self.inner.event_counter.lock().await;
            let (complete, pending) = self.v2_read_pending_asks(&root_session_id).await;
            let listed = if complete {
                let mut ids = Vec::with_capacity(pending.len());
                let mut all_valid = true;
                for (_, _, ask) in &pending {
                    match v2_request_id(ask) {
                        Some(id) => ids.push(id.to_owned()),
                        None => {
                            all_valid = false;
                            break;
                        }
                    }
                }
                all_valid.then_some(ids)
            } else {
                None
            };
            let (asks, unanswerable) = self.v2_route_pending_asks(pending).await;
            for (event_type, request_id, ask) in asks {
                // Shown while still routed, under the lock its settlement takes.
                let v2 = self.inner.v2.lock().await;
                if v2.permissions.contains_key(&request_id) || v2.forms.contains_key(&request_id) {
                    self.emit(event_type, None, Some(request_id), ask).await;
                }
                drop(v2);
            }
            for (form_id, session_id) in unanswerable {
                self.spawn_v2_cancel_unanswerable_form(form_id, session_id, None)
                    .await;
            }
            if let Some(listed) = listed {
                self.emit_listed_since(listed, read_start_event).await;
            }
            // The first read since the subscription finished, completed or not: the asks it
            // found are shown, so queued messages may go (#187).
            if attempt == 1 {
                self.emit_recovery_read().await;
            }
            if complete {
                return;
            }
            if attempt < RESUME_READ_ATTEMPTS {
                tracing::warn!(
                    provider = "opencode",
                    attempt,
                    "reading a resumed OpenCode 2 session's pending asks again"
                );
                tokio::time::sleep(delay).await;
                delay = delay.saturating_mul(2).min(RESUME_READ_RETRY_LONGEST);
            }
        }
        tracing::warn!(
            provider = "opencode",
            "gave up reading a resumed OpenCode 2 session's pending asks"
        );
    }

    async fn v2_show_recovered_asks(&self, asks: Vec<(&'static str, String, Value)>) {
        // Where each ask is listed: its session and kind of list.
        let listed_in = |v2: &V2State, request_id: &str| -> Option<(String, &'static str)> {
            v2.permissions
                .get(request_id)
                .map(|(_, session_id)| (session_id.clone(), "permission"))
                .or_else(|| {
                    v2.forms
                        .get(request_id)
                        .map(|form| (form.session_id.clone(), "form"))
                })
        };
        let lists = {
            let v2 = self.inner.v2.lock().await;
            let mut lists = asks
                .iter()
                .filter_map(|(_, request_id, _)| listed_in(&v2, request_id))
                .collect::<Vec<_>>();
            lists.sort();
            lists.dedup();
            lists
        };
        // Each list read afresh; one that cannot be read leaves its asks shown.
        let mut pending = HashMap::new();
        for (session_id, kind) in lists {
            let read = match self.v2_url(&["session", &session_id, kind], false) {
                Ok(url) => tokio::time::timeout(DELIVERY_LOOKUP_TIMEOUT, self.v2_get_json(url))
                    .await
                    .ok()
                    .flatten(),
                Err(_) => None,
            };
            // Only a well-formed list whose every entry carries a non-empty id is authoritative.
            let ids = read.and_then(|list| {
                list.get("data")
                    .and_then(Value::as_array)
                    .and_then(|asks| v2_extract_validated_ids(asks))
                    .map(|ids| ids.into_iter().collect::<HashSet<_>>())
            });
            pending.insert((session_id, kind), ids);
        }
        for (event_type, request_id, ask) in asks {
            let mut v2 = self.inner.v2.lock().await;
            // A reply in flight owns its entry and reports its settlement.
            if v2.answering.contains(&request_id) {
                continue;
            }
            let Some(list) = listed_in(&v2, &request_id) else {
                continue;
            };
            let still_pending = match pending.get(&list) {
                Some(Some(ids)) => ids.contains(&request_id),
                _ => true,
            };
            if still_pending {
                self.emit(event_type, None, Some(request_id), ask).await;
            } else if v2.permissions.remove(&request_id).is_some() {
                // Settled before the subscription, so its settlement never arrives: one BiBCode
                // already showed is resolved here. Mark settled and guard through emit so a
                // duplicate reply cannot race with UnknownPermission (#451, #456).
                let _settling_guard = self.guard_settling_request(&request_id);
                v2.settled.insert(request_id.clone());
                drop(v2);
                self.emit(
                    "request.resolved",
                    None,
                    Some(request_id),
                    json!({ "requestType": "exec_command_approval" }),
                )
                .await;
            } else if v2.forms.remove(&request_id).is_some() {
                let _settling_guard = self.guard_settling_request(&request_id);
                v2.settled.insert(request_id.clone());
                drop(v2);
                self.emit(
                    "user-input.resolved",
                    None,
                    Some(request_id),
                    json!({ "answers": {} }),
                )
                .await;
            }
        }
    }

    /// An OpenCode 1 session resumed while still executing: its start is not replayed, so report
    /// it as a turn now, which binds the turn marker of a message found after a restart, and let
    /// its `session.status` idle complete it.
    async fn v1_adopt_running_execution(&self, session_id: &str) {
        // The event pump awaits this, so a stalled read must not hold its events.
        let working = tokio::time::timeout(
            DELIVERY_LOOKUP_TIMEOUT,
            self.session_still_working(session_id),
        )
        .await;
        if matches!(working, Ok(Ok(Some(true)))) && self.inner.active_turn_id.lock().await.is_none()
        {
            self.begin_provider_started_turn().await;
        }
    }

    /// A resumed session may still be executing (OpenCode kept working while BiBCode was away);
    /// its start is not replayed, so report it as a turn and let its end complete it. The check
    /// runs off the event pump, bounded, so a stalled read never holds its events (or Stop). If
    /// the stream reports an execution starting or ending meanwhile, it already speaks for the
    /// session and the check's answer is dropped; a check that times out adopts nothing.
    async fn spawn_v2_adopt_running_execution(&self, session_id: String) {
        let seen = {
            let mut v2 = self.inner.v2.lock().await;
            v2.adopt_pending = true;
            v2.executions_seen
        };
        let runtime = Arc::downgrade(&self.inner);
        let cancellation = self.inner.reconciliation_cancellation.clone();
        let owner_cancellation = self.inner.owner_state.cancellation.clone();
        tokio::spawn(async move {
            let Some(inner) = runtime.upgrade() else {
                return;
            };
            let runtime = OpenCodeSessionRuntime::internal(inner);
            tokio::select! {
                () = cancellation.cancelled() => {}
                () = owner_cancellation.cancelled() => {}
                () = runtime.v2_adopt_running_execution(&session_id, seen) => {}
            }
        });
    }

    async fn v2_adopt_running_execution(&self, session_id: &str, seen: u64) {
        let Ok(url) = self.v2_url(&["session", "active"], false) else {
            return;
        };
        // `None` when the read failed or timed out: inconclusive.
        let running = tokio::time::timeout(DELIVERY_LOOKUP_TIMEOUT, self.v2_get_json(url))
            .await
            .ok()
            .flatten()
            .and_then(|active| {
                active
                    .get("data")
                    .and_then(Value::as_object)
                    .map(|sessions| sessions.contains_key(session_id))
            });
        // Under the lock the pump takes to translate events, so no execution event slips in
        // between this check and the turn it starts.
        let mut v2 = self.inner.v2.lock().await;
        let Some(running) = running else {
            // Inconclusive: the stream's own output still establishes the execution's turn.
            return;
        };
        v2.adopt_pending = false;
        if running && v2.executions_seen == seen && self.inner.active_turn_id.lock().await.is_none()
        {
            self.begin_provider_started_turn().await;
        }
        drop(v2);
    }

    /// A best-effort OpenCode 2 read, bounded; failures are logged and read as absent.
    async fn v2_get_json(&self, url: String) -> Option<Value> {
        let read = async {
            let response = self
                .inner
                .client
                .get(url)
                .send()
                .await
                .map_err(|error| error.to_string())?;
            if !response.status().is_success() {
                return Err(format!("HTTP {}", response.status()));
            }
            response
                .json::<Value>()
                .await
                .map_err(|error| error.to_string())
        };
        let result = tokio::time::timeout(SIDE_REQUEST_TIMEOUT, read)
            .await
            .unwrap_or_else(|_| Err("timed out".to_owned()));
        result
            .inspect_err(|error| {
                tracing::warn!(provider = "opencode", %error, "OpenCode 2 read failed");
            })
            .ok()
    }

    /// Whether `name` is an OpenCode 2 skill that no command shares: a command wins a name
    /// collision, as it does in the slash menu. An unreadable list fails the turn before it is
    /// sent rather than guess the route.
    async fn v2_is_skill(&self, name: &str) -> Result<bool, OpenCodeRuntimeError> {
        let catalog = |kind: &'static str| async move {
            let url = self.v2_url(&[kind], true)?;
            tokio::time::timeout(SLASH_CATALOG_TIMEOUT, self.v2_get_json(url))
                .await
                .ok()
                .flatten()
                .ok_or_else(|| {
                    OpenCodeRuntimeError::NotSent(format!("the {kind} list could not be read"))
                })
        };
        Ok(v2::catalog::is_skill(&catalog("skill").await?, name)
            && !v2::catalog::is_command(&catalog("command").await?, name))
    }

    /// OpenCode 2 reverts in two phases. Staging at a message drops it and everything after it, so
    /// staging at the first message of the n-th most recent turn drops exactly n turns (every turn
    /// when there are fewer); committing makes that final. Only the conversation is reverted
    /// (`files: false`): checkpoint revert restores the files itself.
    ///
    /// Once a commit lands the conversation has changed for good, so it counts even if its answer
    /// is lost (the target message is gone), and the final read is best effort. A stage that does
    /// not commit is cleared, since OpenCode would commit it with the next prompt. Until a rewind
    /// reports success BiBCode's transcript is unchanged, so the turns already dropped (and a
    /// revert whose outcome could not be read) are remembered: a retry, or a rewind to another
    /// checkpoint, drops only the turns still missing, and prompts wait. The memory lives in this
    /// runtime and, so a BiBCode restart finds it, in the OpenCode session's own metadata
    /// (`bibcode.rewind`), keyed by the checkpoint revert's `rewind_key`: it is written before
    /// each stage and marked finished when the rewind succeeds, and a resumed session restores
    /// it. A retry with the same key continues from it, or drops nothing more once it finished,
    /// so the rewind is applied once even if BiBCode lost its completion; a rewind with another
    /// key starts afresh. The driver keeps the session from idle suspension while it is
    /// unfinished (`has_unfinished_rewind`).
    async fn v2_rollback(
        &self,
        num_turns: usize,
        rewind_key: &str,
    ) -> Result<OpenCodeSessionSnapshot, OpenCodeRuntimeError> {
        let session_id = self.session_id().await?;
        let _rewinding = self.inner.v2_rewind.lock().await;
        // A revert in doubt settles first, whatever rewind it belonged to.
        self.v2_settle_unsettled_revert(&session_id).await?;
        {
            let mut v2 = self.inner.v2.lock().await;
            if v2.rewind.key.is_none() && v2.rewind.is_unfinished() {
                // Progress restored from a record that predates keys: this is its retry.
                v2.rewind.key = Some(rewind_key.to_owned());
            } else if v2.rewind.key.as_deref() != Some(rewind_key) {
                // Progress of another rewind: BiBCode's transcript moved on since. A finished
                // rewind with this key is a retry of it.
                let finished = v2
                    .finished_rewind
                    .take()
                    .filter(|finished| finished.key.as_deref() == Some(rewind_key));
                v2.rewind = finished
                    .map(|finished| V2RewindProgress {
                        finished: false,
                        ..finished
                    })
                    .unwrap_or_else(|| V2RewindProgress::for_key(rewind_key));
            }
        }
        let dropped = self.inner.v2.lock().await.rewind.dropped;
        let remaining = num_turns.checked_sub(dropped).ok_or_else(|| {
            OpenCodeRuntimeError::Http("OpenCode already rewound past this checkpoint".to_owned())
        })?;
        if remaining > 0
            && let Some(target) = tokio::time::timeout(
                REWIND_SCAN_TIMEOUT,
                self.v2_nth_latest_turn_start(&session_id, remaining),
            )
            .await
            .unwrap_or_else(|_| {
                Err(OpenCodeRuntimeError::Http(
                    "OpenCode's history took too long to read".to_owned(),
                ))
            })?
        {
            // Kept with the session before anything changes, so a restart mid-rewind settles it.
            let intent = V2RewindProgress {
                key: Some(rewind_key.to_owned()),
                dropped,
                unsettled: Some((remaining, target.clone())),
                finished: false,
            };
            self.v2_store_rewind(&session_id, &intent).await?;
            let revert = |phase: &'static str| {
                self.v2_url(&["session", &session_id, "revert", phase], false)
            };
            let committed = async {
                within_rewind_deadline(
                    self.v2_send(
                        self.inner
                            .client
                            .post(revert("stage")?)
                            .json(&json!({ "messageID": target, "files": false })),
                        "revert staging",
                    ),
                )
                .await?;
                within_rewind_deadline(
                    self.v2_send(self.inner.client.post(revert("commit")?), "revert commit"),
                )
                .await
            }
            .await;
            if let Err(error) = committed {
                self.inner.v2.lock().await.rewind.unsettled = Some((remaining, target));
                // The commit may have landed with only its answer lost.
                if let Err(settling) = self.v2_settle_unsettled_revert(&session_id).await {
                    tracing::warn!(
                        provider = "opencode",
                        error = %settling,
                        "OpenCode 2 rewind outcome is unknown"
                    );
                    return Err(error);
                }
                if self.inner.v2.lock().await.rewind.dropped < num_turns {
                    return Err(error);
                }
            }
        }
        // Every turn is dropped, but BiBCode's transcript shows that only once this reports
        // success; until then the progress holds prompts and a retry drops nothing more.
        self.inner.v2.lock().await.rewind = V2RewindProgress {
            key: Some(rewind_key.to_owned()),
            dropped: num_turns,
            unsettled: None,
            finished: false,
        };
        // Success needs the record marked finished, or a later runtime would restore the progress
        // and hold prompts for a retry that never comes. A failed write may still have landed, and
        // a later runtime would then release prompts while BiBCode's transcript still shows the
        // dropped turns, so the record is read back: a finished one for this rewind succeeds.
        // Anything else fails the rewind, and its retry (same key) marks it finished without
        // dropping more.
        let finished = V2RewindProgress {
            finished: true,
            ..self.inner.v2.lock().await.rewind.clone()
        };
        if let Err(error) = self.v2_store_rewind(&session_id, &finished).await {
            let recorded = within_rewind_deadline(async {
                Ok(self
                    .v2_get_json(self.v2_url(&["session", &session_id], false)?)
                    .await)
            })
            .await
            .ok()
            .flatten()
            .and_then(|session| {
                session
                    .pointer("/data/metadata/bibcode/rewind")
                    .and_then(V2RewindProgress::from_json)
            });
            if recorded.as_ref() != Some(&finished) {
                return Err(error);
            }
        }
        {
            let mut v2 = self.inner.v2.lock().await;
            v2.rewind = V2RewindProgress::default();
            v2.finished_rewind = Some(finished);
            // The dropped turns may have switched the model or agent; the next prompt sets them.
            v2.synced_model = None;
            v2.synced_agent = false;
        }
        let turns = within_rewind_deadline(async {
            Ok(self
                .v2_get_json(self.v2_url(&["session", &session_id, "message"], false)?)
                .await)
        })
        .await
        .ok()
        .flatten()
        .and_then(|messages| messages.get("data").and_then(Value::as_array).cloned())
        .unwrap_or_default();
        Ok(OpenCodeSessionSnapshot {
            thread_id: self.inner.thread_id.clone(),
            turns,
        })
    }

    /// Settles a revert whose outcome is unknown: one that landed (its target message is gone)
    /// counts its turns as dropped, and one that did not is cleared so OpenCode cannot commit it
    /// with the next prompt. Fails, keeping it unsettled, when neither can be confirmed.
    async fn v2_settle_unsettled_revert(
        &self,
        session_id: &str,
    ) -> Result<(), OpenCodeRuntimeError> {
        let Some((turns, target)) = self.inner.v2.lock().await.rewind.unsettled.clone() else {
            return Ok(());
        };
        // A revert still staged on the session has not landed, whatever its target's lookup says.
        let staged = within_rewind_deadline(async {
            self.v2_get_json(self.v2_url(&["session", session_id], false)?)
                .await
                .ok_or_else(|| {
                    OpenCodeRuntimeError::Http("the session could not be read".to_owned())
                })
        })
        .await?
        .pointer("/data/revert")
        .is_some_and(|revert| !revert.is_null());
        if staged
            || within_rewind_deadline(self.v2_message_type(session_id, &target))
                .await?
                .is_some()
        {
            within_rewind_deadline(self.v2_clear_revert(session_id)).await?;
        } else {
            self.inner.v2.lock().await.rewind.dropped += turns;
        }
        let progress = {
            let mut v2 = self.inner.v2.lock().await;
            v2.rewind.unsettled = None;
            v2.rewind.clone()
        };
        // The kept record still names the unsettled revert, which settles the same way again.
        if let Err(error) = self.v2_store_rewind(session_id, &progress).await {
            tracing::warn!(
                provider = "opencode",
                %error,
                "OpenCode 2 rewind progress could not be kept with the session"
            );
        }
        Ok(())
    }

    /// Keeps the rewind progress in the OpenCode 2 session's metadata (`bibcode.rewind`), so a
    /// BiBCode restart finds it; an empty progress removes it. OpenCode replaces the metadata
    /// whole, so the rest of it is read and written back.
    async fn v2_store_rewind(
        &self,
        session_id: &str,
        progress: &V2RewindProgress,
    ) -> Result<(), OpenCodeRuntimeError> {
        let url = self.v2_url(&["session", session_id], false)?;
        let session = within_rewind_deadline(async {
            self.v2_get_json(url.clone()).await.ok_or_else(|| {
                OpenCodeRuntimeError::Http("the session could not be read".to_owned())
            })
        })
        .await?;
        let mut metadata = session
            .pointer("/data/metadata")
            .filter(|metadata| metadata.is_object())
            .cloned()
            .unwrap_or_else(|| json!({}));
        let mut bibcode = metadata
            .get("bibcode")
            .filter(|bibcode| bibcode.is_object())
            .cloned()
            .unwrap_or_else(|| json!({}));
        let empty = *progress == V2RewindProgress::default();
        if empty && bibcode.get("rewind").is_none() {
            return Ok(());
        }
        if let Some(bibcode) = bibcode.as_object_mut() {
            if empty {
                bibcode.remove("rewind");
            } else {
                bibcode.insert("rewind".to_owned(), progress.to_json());
            }
        }
        if let Some(entries) = metadata.as_object_mut() {
            if bibcode.as_object().is_some_and(serde_json::Map::is_empty) {
                entries.remove("bibcode");
            } else {
                entries.insert("bibcode".to_owned(), bibcode);
            }
        }
        within_rewind_deadline(
            self.v2_send(
                self.inner
                    .client
                    .patch(url)
                    .json(&json!({ "metadata": metadata })),
                "rewind progress",
            ),
        )
        .await
    }

    async fn v2_clear_revert(&self, session_id: &str) -> Result<(), OpenCodeRuntimeError> {
        self.v2_send(
            self.inner
                .client
                .delete(self.v2_url(&["session", session_id, "revert"], false)?),
            "revert clearing",
        )
        .await
    }

    /// Whether a turn is announced and not yet ended, such as one OpenCode may still be running
    /// after its request's answer was lost.
    pub async fn has_active_turn(&self) -> bool {
        self.inner.active_turn_id.lock().await.is_some()
    }

    pub async fn has_pending_requests(&self) -> bool {
        if !self.inner.pending_permissions.lock().await.is_empty()
            || !self.inner.pending_questions.lock().await.is_empty()
        {
            return true;
        }
        let v2 = self.inner.v2.lock().await;
        !v2.permissions.is_empty() || !v2.forms.is_empty()
    }

    /// Whether a checkpoint rewind has not reported success yet (turns already dropped, or a
    /// revert whose outcome is unknown). Only this runtime remembers it, so the session must not
    /// be suspended meanwhile.
    pub async fn has_unfinished_rewind(&self) -> bool {
        self.inner.v2.lock().await.rewind.is_unfinished()
    }

    /// A prompt waits while a checkpoint rewind is unfinished: OpenCode's conversation would no
    /// longer match BiBCode's transcript, and a leftover stage would commit with the prompt.
    async fn v2_settle_rewind_before_prompt(
        &self,
        session_id: &str,
    ) -> Result<(), OpenCodeRuntimeError> {
        let _rewinding = self.inner.v2_rewind.lock().await;
        let settled = self.v2_settle_unsettled_revert(session_id).await;
        if settled.is_err() || self.inner.v2.lock().await.rewind.is_unfinished() {
            return Err(OpenCodeRuntimeError::NotSent(UNFINISHED_REVERT.to_owned()));
        }
        Ok(())
    }

    /// The first message of the n-th most recent turn, or of the oldest turn when there are
    /// fewer. Pages through the history, newest first, within OpenCode's page-size limit.
    async fn v2_nth_latest_turn_start(
        &self,
        session_id: &str,
        n: usize,
    ) -> Result<Option<String>, OpenCodeRuntimeError> {
        let mut turns = v2::TurnStartFinder::default();
        let mut cursor: Option<String> = None;
        loop {
            let mut url = Url::parse(&self.v2_url(&["session", session_id, "message"], false)?)
                .map_err(|error| OpenCodeRuntimeError::InvalidResponse(error.to_string()))?;
            {
                let mut query = url.query_pairs_mut();
                query.append_pair("limit", &MESSAGE_PAGE_LIMIT.to_string());
                match cursor.as_deref() {
                    Some(cursor) => query.append_pair("cursor", cursor),
                    None => query.append_pair("order", "desc"),
                };
            }
            let page =
                within_rewind_deadline(async { Ok(self.v2_get_json(url.to_string()).await) })
                    .await?
                    .ok_or_else(|| {
                        OpenCodeRuntimeError::Http("the message list could not be read".to_owned())
                    })?;
            let messages = page
                .get("data")
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or_default();
            for message in messages {
                if let Some(start) = turns.push(message, n) {
                    return Ok(Some(start));
                }
            }
            cursor = page
                .pointer("/cursor/next")
                .and_then(Value::as_str)
                .map(str::to_owned);
            if messages.is_empty() || cursor.is_none() {
                return Ok(turns.finish(n));
            }
        }
    }

    async fn v2_user_message_exists(
        &self,
        session_id: &str,
        message_id: &str,
    ) -> Result<bool, OpenCodeRuntimeError> {
        match self.v2_message_type(session_id, message_id).await? {
            None => Ok(false),
            // A compaction BiBCode requested is a session message under the delivery's id.
            Some(kind) if kind == "user" || kind == "compaction" => Ok(true),
            Some(_) => Err(OpenCodeRuntimeError::InvalidResponse(
                "message lookup response has invalid identity or shape".to_owned(),
            )),
        }
    }

    /// The type of a session message, or `None` when the session has no such message.
    async fn v2_message_type(
        &self,
        session_id: &str,
        message_id: &str,
    ) -> Result<Option<String>, OpenCodeRuntimeError> {
        let response = self
            .inner
            .client
            .get(self.v2_url(&["session", session_id, "message", message_id], false)?)
            .send()
            .await
            .map_err(|error| OpenCodeRuntimeError::Http(error.to_string()))?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if !response.status().is_success() {
            return Err(lookup_status_error(&response));
        }
        let value: Value = response
            .json()
            .await
            .map_err(|error| OpenCodeRuntimeError::InvalidResponse(error.to_string()))?;
        let message = value.get("data").unwrap_or(&Value::Null);
        match (
            message.get("id").and_then(Value::as_str),
            message.get("type").and_then(Value::as_str),
        ) {
            (Some(id), Some(kind)) if id == message_id => Ok(Some(kind.to_owned())),
            _ => Err(OpenCodeRuntimeError::InvalidResponse(
                "message lookup response has invalid identity or shape".to_owned(),
            )),
        }
    }

    async fn v2_send(
        &self,
        request: reqwest::RequestBuilder,
        what: &str,
    ) -> Result<(), OpenCodeRuntimeError> {
        let response = request
            .send()
            .await
            .map_err(|error| OpenCodeRuntimeError::Http(error.to_string()))?;
        if !response.status().is_success() {
            return Err(OpenCodeRuntimeError::Http(format!(
                "{what} returned HTTP {}",
                response.status()
            )));
        }
        Ok(())
    }

    /// Gives an OpenCode 2 session the permission rules of BiBCode's runtime mode.
    async fn v2_sync_permissions(&self, session_id: &str) -> Result<(), OpenCodeRuntimeError> {
        let runtime_mode = self.inner.runtime_mode.lock().await.clone();
        let response = self
            .inner
            .client
            .patch(self.v2_url(&["session", session_id], false)?)
            .json(&json!({ "permissions": v2::permission_rules(&runtime_mode) }))
            .send()
            .await
            .map_err(|error| OpenCodeRuntimeError::Http(error.to_string()))?;
        if !response.status().is_success() {
            return Err(OpenCodeRuntimeError::Http(format!(
                "permission rules update returned HTTP {}",
                response.status()
            )));
        }
        self.inner.v2.lock().await.synced_runtime_mode = Some(runtime_mode);
        Ok(())
    }

    /// OpenCode 2's default agent: the first visible primary agent it lists (`build` unless
    /// configured otherwise).
    async fn v2_default_agent(&self) -> Result<Option<String>, OpenCodeRuntimeError> {
        let response = self
            .inner
            .client
            .get(self.v2_url(&["agent"], true)?)
            .send()
            .await
            .map_err(|error| OpenCodeRuntimeError::Http(error.to_string()))?;
        if !response.status().is_success() {
            return Err(OpenCodeRuntimeError::Http(format!(
                "agent list returned HTTP {}",
                response.status()
            )));
        }
        let agents = response
            .json::<Value>()
            .await
            .map_err(|error| OpenCodeRuntimeError::InvalidResponse(error.to_string()))?;
        Ok(agents
            .get("data")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .find(|agent| {
                agent.get("mode").and_then(Value::as_str) == Some("primary")
                    && agent.get("hidden").and_then(Value::as_bool) != Some(true)
            })
            .and_then(|agent| agent.get("id").and_then(Value::as_str))
            .map(str::to_owned))
    }

    /// An OpenCode 2 `/api/...` URL. `location` scopes catalog reads to the session directory.
    fn v2_url(&self, segments: &[&str], location: bool) -> Result<String, OpenCodeRuntimeError> {
        let mut url = Url::parse(&self.inner.base_url).map_err(|error| {
            OpenCodeRuntimeError::InvalidResponse(format!("invalid base URL: {error}"))
        })?;
        {
            let mut path = url.path_segments_mut().map_err(|()| {
                OpenCodeRuntimeError::InvalidResponse(
                    "OpenCode base URL cannot accept relative paths".to_owned(),
                )
            })?;
            path.pop_if_empty();
            path.push("api");
            for segment in segments {
                path.push(segment);
            }
        }
        if location {
            url.query_pairs_mut()
                .append_pair("location[directory]", &self.inner.directory);
        }
        Ok(url.to_string())
    }

    async fn emit(
        &self,
        event_type: &str,
        turn_id: Option<String>,
        request_id: Option<String>,
        payload: Value,
    ) {
        self.emit_with_item_id(event_type, turn_id, None, request_id, payload)
            .await;
    }

    async fn emit_with_item_id(
        &self,
        event_type: &str,
        turn_id: Option<String>,
        item_id: Option<String>,
        request_id: Option<String>,
        payload: Value,
    ) {
        let mut counter = self.inner.event_counter.lock().await;
        if self.inner.events_sealed.load(Ordering::SeqCst) {
            return;
        }
        if event_type == "session.exited" {
            self.inner.events_sealed.store(true, Ordering::SeqCst);
        }
        *counter += 1;
        if matches!(event_type, "request.opened" | "user-input.requested")
            && let Some(req_id) = request_id.as_deref().filter(|value| !value.is_empty())
        {
            self.inner
                .opened_request_events
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .insert(req_id.to_owned(), *counter);
        }
        let _ = self.inner.events_tx.send(OpenCodeRuntimeEvent {
            event_id: format!("evt-{}", *counter),
            provider: PROVIDER.to_owned(),
            created_at: FIXED_EVENT_TIME.to_owned(),
            event_type: event_type.to_owned(),
            thread_id: self.inner.thread_id.clone(),
            turn_id,
            item_id,
            request_id,
            payload,
            native_event_id: None,
            activity: Vec::new(),
        });
    }

    fn end_event_stream(&self) {
        self.inner.event_stream_ended.cancel();
    }

    async fn reset_activity_root(&self, root_session_id: &str) {
        self.cancel_activity_text_flush().await;
        let mut activity = self.inner.activity.lock().await;
        if !valid_key(root_session_id) {
            activity.tracker = None;
            activity.root_session_id = None;
            activity.child_support = EndpointSupport::Unsupported;
            activity.status_support = EndpointSupport::Unsupported;
            activity.history_support = EndpointSupport::Unsupported;
            activity.history_signatures.clear();
            activity.history_cursors.clear();
            activity.capabilities = ActivityCapabilities::none();
            return;
        }
        if activity.root_session_id.as_deref() == Some(root_session_id)
            && (!activity.agent_activity_enabled || activity.tracker.is_some())
        {
            return;
        }
        activity.tracker = activity
            .agent_activity_enabled
            .then(|| OpenCodeActivityTracker::new(root_session_id));
        activity.root_session_id = Some(root_session_id.to_owned());
        activity.child_support = EndpointSupport::Unknown;
        activity.status_support = EndpointSupport::Unknown;
        activity.history_support = EndpointSupport::Unknown;
        activity.history_signatures.clear();
        activity.history_cursors.clear();
        activity.capabilities = ActivityCapabilities::none();
    }

    async fn schedule_activity_text_flush(&self, activity_generation: u64) {
        {
            let activity = self.inner.activity.lock().await;
            if !activity.agent_activity_enabled || activity.generation != activity_generation {
                return;
            }
        }
        let generation = {
            let _flush_gate = self.inner.activity_flush_gate.lock().await;
            self.inner
                .activity_flush_generation
                .fetch_add(1, Ordering::SeqCst)
                .wrapping_add(1)
        };
        let cancellation = CancellationToken::new();
        let task_cancellation = cancellation.clone();
        let owner_cancellation = self.inner.owner_state.cancellation.clone();
        let runtime = Arc::downgrade(&self.inner);
        let handle = tokio::spawn(async move {
            tokio::select! {
                () = task_cancellation.cancelled() => return,
                () = owner_cancellation.cancelled() => return,
                () = tokio::time::sleep(ACTIVITY_TEXT_COALESCE_DELAY) => {}
            }
            let Some(inner) = runtime.upgrade() else {
                return;
            };
            let _flush_gate = inner.activity_flush_gate.lock().await;
            if !activity_flush_is_current(&inner, generation, &task_cancellation) {
                return;
            }
            let mutations = {
                let mut activity = inner.activity.lock().await;
                if !activity_flush_is_current(&inner, generation, &task_cancellation) {
                    return;
                }
                if !activity.agent_activity_enabled || activity.generation != activity_generation {
                    return;
                }
                activity
                    .tracker
                    .as_mut()
                    .map(|tracker| tracker.flush_text().mutations)
                    .unwrap_or_default()
            };
            if !activity_flush_is_current(&inner, generation, &task_cancellation) {
                return;
            }
            OpenCodeSessionRuntime::internal(inner.clone())
                .emit_activity_for_flush(
                    mutations,
                    activity_generation,
                    generation,
                    &task_cancellation,
                )
                .await;
        });
        let previous = self
            .inner
            .activity_flush_task
            .lock()
            .expect("OpenCode activity flush task mutex poisoned")
            .replace(ActivityFlushTask {
                cancellation,
                handle,
            });
        if let Some(previous) = previous {
            previous.cancellation.cancel();
            let _ = previous.handle.await;
        }
    }

    async fn cancel_activity_text_flush(&self) {
        {
            let _flush_gate = self.inner.activity_flush_gate.lock().await;
            self.inner
                .activity_flush_generation
                .fetch_add(1, Ordering::SeqCst);
        }
        let task = self
            .inner
            .activity_flush_task
            .lock()
            .expect("OpenCode activity flush task mutex poisoned")
            .take();
        if let Some(task) = task {
            task.cancellation.cancel();
            let _ = task.handle.await;
        }
    }

    fn start_reconciliation_worker(&self, mut hints: mpsc::Receiver<()>) {
        let runtime = Arc::downgrade(&self.inner);
        let cancellation = self.inner.reconciliation_cancellation.clone();
        let task = tokio::spawn(async move {
            let mut retry_delay = RECONCILIATION_RETRY_MIN;
            let mut retry_hint: Option<ReconciliationHint> = None;
            let mut continuation_hint: Option<ReconciliationHint> = None;
            loop {
                let mut hint = if let Some(mut hint) = continuation_hint.take() {
                    tokio::select! {
                        () = cancellation.cancelled() => return,
                        () = tokio::time::sleep(RECONCILIATION_DEFERRED_DELAY) => {}
                    }
                    let Some(inner) = runtime.upgrade() else {
                        return;
                    };
                    let next = OpenCodeSessionRuntime::internal(inner).take_reconciliation_hint();
                    merge_one_pending_reconciliation_hint(&mut hint, next);
                    hint
                } else if let Some(hint) = retry_hint.take() {
                    tokio::select! {
                        () = cancellation.cancelled() => return,
                        () = tokio::time::sleep(retry_delay) => {}
                    }
                    retry_delay = retry_delay
                        .checked_mul(2)
                        .unwrap_or(RECONCILIATION_RETRY_MAX)
                        .min(RECONCILIATION_RETRY_MAX);
                    hint
                } else {
                    tokio::select! {
                        () = cancellation.cancelled() => return,
                        hint = hints.recv() => if hint.is_none() {
                            return;
                        }
                    }
                    let Some(inner) = runtime.upgrade() else {
                        return;
                    };
                    let Some(mut hint) =
                        OpenCodeSessionRuntime::internal(inner).take_reconciliation_hint()
                    else {
                        continue;
                    };
                    if !hint.immediate {
                        let deadline = tokio::time::Instant::now() + RECONCILIATION_DEBOUNCE;
                        loop {
                            tokio::select! {
                                biased;
                                () = cancellation.cancelled() => return,
                                wake = hints.recv() => {
                                    if wake.is_none() {
                                        return;
                                    }
                                    let Some(inner) = runtime.upgrade() else {
                                        return;
                                    };
                                    if let Some(next) = OpenCodeSessionRuntime::internal(inner)
                                        .take_reconciliation_hint()
                                    {
                                        merge_reconciliation_hint(&mut hint, next);
                                        if hint.immediate {
                                            break;
                                        }
                                    }
                                }
                                () = tokio::time::sleep_until(deadline) => break,
                            }
                        }
                    }
                    hint
                };

                let Some(inner) = runtime.upgrade() else {
                    return;
                };
                let pass = OpenCodeSessionRuntime::internal(inner)
                    .reconcile_once(&mut hint)
                    .await;
                match pass {
                    ReconciliationPassResult::Success => {
                        retry_delay = RECONCILIATION_RETRY_MIN;
                    }
                    ReconciliationPassResult::Deferred => {
                        retry_delay = RECONCILIATION_RETRY_MIN;
                        continuation_hint = Some(hint);
                    }
                    ReconciliationPassResult::Retry => {
                        retry_hint = Some(hint);
                    }
                }
            }
        });
        let previous = self
            .inner
            .reconciliation_task
            .lock()
            .expect("OpenCode reconciliation task mutex poisoned")
            .replace(task);
        debug_assert!(previous.is_none());
    }

    async fn request_reconciliation(
        &self,
        immediate: bool,
        dirty_session_id: Option<&str>,
        force_history: bool,
    ) {
        let activity = self.inner.activity.lock().await;
        if !activity.agent_activity_enabled {
            return;
        }
        let should_wake = {
            let mut requests = self
                .inner
                .reconciliation_requests
                .lock()
                .expect("OpenCode reconciliation request mutex poisoned");
            let mut next = ReconciliationHint {
                immediate,
                force_history,
                dirty_session_ids: HashSet::new(),
            };
            if let Some(session_id) = dirty_session_id.filter(|value| valid_key(value)) {
                next.dirty_session_ids.insert(session_id.to_owned());
            }
            match requests.pending_hint.as_mut() {
                Some(existing) => {
                    merge_reconciliation_hint(existing, next);
                    false
                }
                None => {
                    requests.pending_hint = Some(next);
                    true
                }
            }
        };
        drop(activity);
        if should_wake {
            let _ = self.inner.reconciliation_hint_tx.try_send(());
        }
    }

    fn take_reconciliation_hint(&self) -> Option<ReconciliationHint> {
        self.inner
            .reconciliation_requests
            .lock()
            .expect("OpenCode reconciliation request mutex poisoned")
            .pending_hint
            .take()
    }

    async fn reconcile_once(&self, hint: &mut ReconciliationHint) -> ReconciliationPassResult {
        let root_session_id = match self.session_id().await {
            Ok(root_session_id) => root_session_id,
            Err(_) => return ReconciliationPassResult::Success,
        };
        if !valid_key(&root_session_id) {
            return ReconciliationPassResult::Success;
        }
        let (generation, cancellation, signatures) = {
            let activity = self.inner.activity.lock().await;
            if !activity.agent_activity_enabled {
                return ReconciliationPassResult::Success;
            }
            (
                activity.generation,
                activity.reconciliation_pass_cancellation.clone(),
                activity.history_signatures.clone(),
            )
        };
        let snapshot = tokio::select! {
            () = cancellation.cancelled() => return ReconciliationPassResult::Success,
            result = tokio::time::timeout(
                RECONCILIATION_TIMEOUT,
                self.fetch_reconciliation_snapshot(&root_session_id, &signatures, hint),
            ) => result,
        };
        let snapshot = match snapshot {
            Ok(Ok(snapshot)) => snapshot,
            Ok(Err(())) | Err(_) => {
                self.emit_stale_reconciliation(generation).await;
                return ReconciliationPassResult::Retry;
            }
        };
        hint.consume_accepted_snapshot();
        if self
            .apply_reconciliation_snapshot(&root_session_id, snapshot, generation)
            .await
        {
            ReconciliationPassResult::Deferred
        } else {
            ReconciliationPassResult::Success
        }
    }

    async fn fetch_reconciliation_snapshot(
        &self,
        root_session_id: &str,
        previous_signatures: &HashMap<String, String>,
        hint: &ReconciliationHint,
    ) -> Result<ReconciliationSnapshot, ()> {
        let (known_child_support, known_status_support, known_history_support) = {
            let activity = self.inner.activity.lock().await;
            (
                activity.child_support,
                activity.status_support,
                activity.history_support,
            )
        };
        if known_child_support == EndpointSupport::Unsupported {
            return Ok(ReconciliationSnapshot {
                child_batches: Vec::new(),
                statuses: OpenCodeStatusMapDto::new(),
                histories: Vec::new(),
                child_support: EndpointSupport::Unsupported,
                status_support: known_status_support,
                history_support: known_history_support,
            });
        }
        let mut child_batches = Vec::new();
        let mut admitted = HashSet::from([root_session_id.to_owned()]);
        let mut queue = VecDeque::from([(root_session_id.to_owned(), 0_usize)]);
        let mut sessions = HashMap::new();
        let mut child_support = EndpointSupport::Supported;

        while let Some((parent_session_id, parent_depth)) = queue.pop_front() {
            if parent_depth == MAX_LINEAGE_DEPTH {
                continue;
            }
            let response = if self.is_v2() {
                // One page as large as the reconciliation's child budget covers it.
                let url = self
                    .v2_url(&["session"], false)
                    .and_then(|url| append_query_pair(url, "parentID", &parent_session_id))
                    .and_then(|url| {
                        append_query_pair(url, "limit", &RECONCILIATION_CHILD_LIMIT.to_string())
                    })
                    .map_err(|_| ())?;
                self.fetch_reconciliation_v2(url, v2_activity::children)
                    .await?
            } else {
                let url = self
                    .session_request_url(&parent_session_id, &["children"])
                    .map_err(|_| ())?;
                self.fetch_reconciliation_json::<Vec<OpenCodeChildSessionDto>>(url)
                    .await?
            };
            let mut response = match response {
                ReconciliationApiResult::Supported(response) => response,
                ReconciliationApiResult::NotFound => {
                    if parent_session_id == root_session_id {
                        child_support = EndpointSupport::Unsupported;
                        child_batches.clear();
                        sessions.clear();
                        break;
                    }
                    continue;
                }
            };
            response.sort_by(|left, right| left.id.cmp(&right.id));
            let mut accepted = Vec::new();
            for child in response {
                if sessions.len() == RECONCILIATION_CHILD_LIMIT {
                    break;
                }
                if child.parent_id.as_deref() != Some(parent_session_id.as_str())
                    || !valid_key(&child.id)
                    || child.id == root_session_id
                    || !admitted.insert(child.id.clone())
                {
                    continue;
                }
                queue.push_back((child.id.clone(), parent_depth + 1));
                sessions.insert(child.id.clone(), child.clone());
                accepted.push(child);
            }
            child_batches.push((parent_session_id, accepted));
        }

        if child_support == EndpointSupport::Unsupported {
            return Ok(ReconciliationSnapshot {
                child_batches,
                statuses: OpenCodeStatusMapDto::new(),
                histories: Vec::new(),
                child_support,
                status_support: known_status_support,
                history_support: known_history_support,
            });
        }

        let (statuses, status_support) = if known_status_support == EndpointSupport::Unsupported {
            (OpenCodeStatusMapDto::new(), EndpointSupport::Unsupported)
        } else {
            let response = if self.is_v2() {
                self.fetch_reconciliation_v2(
                    self.v2_url(&["session", "active"], false).map_err(|_| ())?,
                    v2_activity::statuses,
                )
                .await?
            } else {
                self.fetch_reconciliation_json::<OpenCodeStatusMapDto>(
                    self.request_url("/session/status").map_err(|_| ())?,
                )
                .await?
            };
            match response {
                ReconciliationApiResult::Supported(statuses) => {
                    (statuses, EndpointSupport::Supported)
                }
                ReconciliationApiResult::NotFound => {
                    (OpenCodeStatusMapDto::new(), EndpointSupport::Unsupported)
                }
            }
        };

        let mut history_support = known_history_support;
        let mut histories = Vec::new();
        let mut session_ids = sessions.keys().cloned().collect::<Vec<_>>();
        session_ids.sort();
        for session_id in session_ids {
            if history_support == EndpointSupport::Unsupported {
                break;
            }
            let session = sessions
                .get(&session_id)
                .expect("reconciliation session ID comes from the session map");
            let signature = reconciliation_signature(session, statuses.get(&session_id));
            if previous_signatures.get(&session_id) == Some(&signature)
                && !hint.force_history
                && !hint.dirty_session_ids.contains(&session_id)
            {
                continue;
            }
            let response = if self.is_v2() {
                let url = self
                    .v2_url(&["session", &session_id, "message"], false)
                    .and_then(|url| {
                        append_query_pair(url, "limit", &RECONCILIATION_HISTORY_LIMIT.to_string())
                    })
                    .map_err(|_| ())?;
                let history_session_id = session_id.clone();
                self.fetch_reconciliation_v2(url, move |response| {
                    v2_activity::history(&history_session_id, response)
                })
                .await?
            } else {
                let url = self
                    .session_request_url(&session_id, &["message"])
                    .map_err(|_| ())?;
                let url =
                    append_query_pair(url, "limit", &RECONCILIATION_HISTORY_LIMIT.to_string())
                        .map_err(|_| ())?;
                self.fetch_reconciliation_json::<Vec<OpenCodeMessageDto>>(url)
                    .await?
            };
            let messages = match response {
                ReconciliationApiResult::Supported(messages) => {
                    history_support = EndpointSupport::Supported;
                    bound_history(messages)
                }
                ReconciliationApiResult::NotFound => {
                    // OpenCode 2 always has message history; a 404 is a session that went away.
                    if history_support == EndpointSupport::Unknown && self.is_v2() {
                        history_support = EndpointSupport::Supported;
                    } else if history_support == EndpointSupport::Unknown {
                        match self.fetch_root_history_capability(root_session_id).await? {
                            EndpointSupport::Supported => {
                                history_support = EndpointSupport::Supported;
                            }
                            EndpointSupport::Unsupported => {
                                history_support = EndpointSupport::Unsupported;
                                break;
                            }
                            EndpointSupport::Unknown => unreachable!(
                                "root history capability probe returns a stable decision"
                            ),
                        }
                    }
                    continue;
                }
            };
            histories.push((session_id, messages, signature));
        }
        Ok(ReconciliationSnapshot {
            child_batches,
            statuses,
            histories,
            child_support,
            status_support,
            history_support,
        })
    }

    /// An OpenCode 2 reconciliation read, mapped onto the OpenCode 1 shape the tracker reads.
    async fn fetch_reconciliation_v2<T: DeserializeOwned>(
        &self,
        url: String,
        map: impl FnOnce(&Value) -> Value,
    ) -> Result<ReconciliationApiResult<T>, ()> {
        match self.fetch_reconciliation_json::<Value>(url).await? {
            ReconciliationApiResult::Supported(response) => serde_json::from_value(map(&response))
                .map(ReconciliationApiResult::Supported)
                .map_err(|_| ()),
            ReconciliationApiResult::NotFound => Ok(ReconciliationApiResult::NotFound),
        }
    }

    async fn fetch_reconciliation_json<T: DeserializeOwned>(
        &self,
        url: String,
    ) -> Result<ReconciliationApiResult<T>, ()> {
        let mut response = self.inner.client.get(url).send().await.map_err(|_| ())?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(ReconciliationApiResult::NotFound);
        }
        if !response.status().is_success() {
            return Err(());
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| ())? {
            if bytes
                .len()
                .checked_add(chunk.len())
                .is_none_or(|length| length > RECONCILIATION_RESPONSE_BYTES)
            {
                return Err(());
            }
            bytes.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&bytes)
            .map(ReconciliationApiResult::Supported)
            .map_err(|_| ())
    }

    async fn fetch_root_history_capability(
        &self,
        root_session_id: &str,
    ) -> Result<EndpointSupport, ()> {
        let url = self
            .session_request_url(root_session_id, &["message"])
            .map_err(|_| ())?;
        let url = append_query_pair(url, "limit", "1").map_err(|_| ())?;
        match self
            .fetch_reconciliation_json::<Vec<OpenCodeMessageDto>>(url)
            .await?
        {
            ReconciliationApiResult::Supported(_) => Ok(EndpointSupport::Supported),
            ReconciliationApiResult::NotFound => Ok(EndpointSupport::Unsupported),
        }
    }

    async fn apply_reconciliation_snapshot(
        &self,
        root_session_id: &str,
        snapshot: ReconciliationSnapshot,
        generation: u64,
    ) -> bool {
        let mut activity = self.inner.activity.lock().await;
        if !activity.agent_activity_enabled
            || activity.generation != generation
            || activity.root_session_id.as_deref() != Some(root_session_id)
        {
            return false;
        }
        let mut record_mutations = Vec::new();
        let previous_cursors = activity.history_cursors.clone();
        let Some(tracker) = activity.tracker.as_mut() else {
            return false;
        };
        for (parent_session_id, children) in &snapshot.child_batches {
            let value = serde_json::to_value(children)
                .expect("OpenCode child reconciliation DTOs serialize");
            append_bounded_mutations(
                &mut record_mutations,
                tracker
                    .reconcile_children(parent_session_id, &value)
                    .mutations,
                RECONCILIATION_RECORD_MUTATION_LIMIT,
            );
        }
        let mut status_ids = snapshot.statuses.keys().cloned().collect::<Vec<_>>();
        status_ids.sort();
        for session_id in status_ids {
            if !tracker.is_verified_child(&session_id) {
                continue;
            }
            let status = snapshot
                .statuses
                .get(&session_id)
                .expect("status ID comes from the status map");
            let event = json!({
                "type": "session.status",
                "properties": {
                    "sessionID": session_id,
                    "status": status,
                }
            });
            append_bounded_mutations(
                &mut record_mutations,
                tracker.handle_event(&event).mutations,
                RECONCILIATION_RECORD_MUTATION_LIMIT,
            );
        }
        let record_limit = RECONCILIATION_RECORD_MUTATION_LIMIT;
        let mut completed_signatures = Vec::new();
        let mut cursor_updates = Vec::new();
        let mut drained_text_in_history = false;
        for (session_id, messages, signature) in &snapshot.histories {
            let mut cursor = previous_cursors
                .get(session_id)
                .filter(|cursor| cursor.signature == *signature)
                .cloned()
                .unwrap_or_else(|| ReconciliationHistoryCursor {
                    signature: signature.clone(),
                    ..ReconciliationHistoryCursor::default()
                });
            while let Some(message) = messages.get(cursor.message_index) {
                let remaining = record_limit.saturating_sub(record_mutations.len());
                if remaining == 0 {
                    break;
                }
                let mut bounded_message = message.clone();
                if message.parts.is_empty() {
                    if cursor.part_index > 0 {
                        cursor.message_index += 1;
                        cursor.part_index = 0;
                        continue;
                    }
                    bounded_message.parts.clear();
                } else {
                    let Some(part) = message.parts.get(cursor.part_index).cloned() else {
                        cursor.message_index += 1;
                        cursor.part_index = 0;
                        continue;
                    };
                    bounded_message.parts = vec![part];
                }
                let value = serde_json::to_value([bounded_message])
                    .expect("OpenCode history reconciliation DTOs serialize");
                let slice_limit = remaining.min(RECONCILIATION_HISTORY_SLICE_BUDGET);
                let mut candidate = tracker.clone();
                let mut output = candidate.handle_history(session_id, &value).mutations;
                if output.len() > slice_limit {
                    break;
                }
                let flush_limit = slice_limit.saturating_sub(output.len());
                let drained = candidate.flush_text_bounded(flush_limit).mutations;
                drained_text_in_history |= !drained.is_empty();
                output.extend(drained);
                *tracker = candidate;
                record_mutations.extend(output);
                if message.parts.is_empty() {
                    cursor.message_index += 1;
                    cursor.part_index = 0;
                } else {
                    cursor.part_index += 1;
                    if cursor.part_index == message.parts.len() {
                        cursor.message_index += 1;
                        cursor.part_index = 0;
                    }
                }
            }
            if cursor.message_index == messages.len() {
                completed_signatures.push((session_id.clone(), signature.clone()));
                cursor_updates.push((session_id.clone(), None));
            } else {
                cursor_updates.push((session_id.clone(), Some(cursor)));
            }
        }
        if !drained_text_in_history {
            let remaining = record_limit.saturating_sub(record_mutations.len());
            record_mutations.extend(
                tracker
                    .flush_text_bounded(remaining.min(RECONCILIATION_HISTORY_SLICE_BUDGET))
                    .mutations,
            );
        }
        let deferred =
            cursor_updates.iter().any(|(_, cursor)| cursor.is_some()) || tracker.has_pending_text();
        if !deferred {
            tracker.finish_detail_baseline();
        }

        activity.child_support = snapshot.child_support;
        activity.status_support = snapshot.status_support;
        activity.history_support = snapshot.history_support;
        for (session_id, signature) in completed_signatures {
            activity.history_signatures.insert(session_id, signature);
        }
        for (session_id, cursor) in cursor_updates {
            if let Some(cursor) = cursor {
                activity.history_signatures.remove(&session_id);
                activity.history_cursors.insert(session_id, cursor);
            } else {
                activity.history_cursors.remove(&session_id);
            }
        }
        let capabilities = reconciliation_capabilities(
            activity.child_support,
            activity.status_support,
            activity.history_support,
        );
        activity.capabilities = capabilities.clone();
        drop(activity);

        let mut mutations =
            reconciliation_scope_mutations(capabilities, ActivityObservationState::Live);
        append_bounded_mutations(
            &mut mutations,
            record_mutations,
            RECONCILIATION_MUTATION_LIMIT,
        );
        self.emit_reconciliation_activity(mutations, generation)
            .await;
        deferred
    }

    async fn emit_stale_reconciliation(&self, generation: u64) {
        let capabilities = {
            let activity = self.inner.activity.lock().await;
            if !activity.agent_activity_enabled || activity.generation != generation {
                return;
            }
            activity.capabilities.clone()
        };
        self.emit_reconciliation_activity(
            reconciliation_scope_mutations(capabilities, ActivityObservationState::Stale),
            generation,
        )
        .await;
    }

    async fn emit_activity(&self, activity: Vec<ProviderActivityMutation>, generation: u64) {
        self.emit_activity_inner(activity, false, generation, None)
            .await;
    }

    async fn emit_reconciliation_activity(
        &self,
        activity: Vec<ProviderActivityMutation>,
        generation: u64,
    ) {
        self.emit_activity_inner(activity, true, generation, None)
            .await;
    }

    async fn emit_activity_for_flush(
        &self,
        activity: Vec<ProviderActivityMutation>,
        activity_generation: u64,
        flush_generation: u64,
        cancellation: &CancellationToken,
    ) {
        self.emit_activity_inner(
            activity,
            false,
            activity_generation,
            Some((flush_generation, cancellation)),
        )
        .await;
    }

    async fn emit_activity_inner(
        &self,
        activity: Vec<ProviderActivityMutation>,
        is_reconciliation: bool,
        expected_generation: u64,
        flush: Option<(u64, &CancellationToken)>,
    ) {
        if activity.is_empty() {
            return;
        }
        let state = self.inner.activity.lock().await;
        if !state.agent_activity_enabled || state.generation != expected_generation {
            return;
        }
        let root_session_id = state.root_session_id.clone().unwrap_or_default();
        let mut counter = self.inner.event_counter.lock().await;
        let _owner_active = if let Some((generation, cancellation)) = flush {
            let active = self
                .inner
                .owner_state
                .active
                .lock()
                .expect("OpenCode runtime owner-state mutex poisoned");
            if !*active
                || cancellation.is_cancelled()
                || self.inner.activity_flush_generation.load(Ordering::SeqCst) != generation
            {
                return;
            }
            Some(active)
        } else {
            None
        };
        let reconciliation_occurrence = {
            let mut requests = self
                .inner
                .reconciliation_requests
                .lock()
                .expect("OpenCode reconciliation request mutex poisoned");
            if is_reconciliation {
                Some(requests.identity.reconciliation_occurrence(&activity))
            } else {
                requests.identity.observe_activity(&activity);
                None
            }
        };
        let native_event_id = reconciliation_native_event_id(
            &self.inner.thread_id,
            &root_session_id,
            reconciliation_occurrence,
            &activity,
        );
        if self.inner.events_sealed.load(Ordering::SeqCst) {
            return;
        }
        *counter += 1;
        let _ = self.inner.events_tx.send(OpenCodeRuntimeEvent {
            event_id: format!("evt-{}", *counter),
            provider: PROVIDER.to_owned(),
            created_at: FIXED_EVENT_TIME.to_owned(),
            event_type: "activity.native".to_owned(),
            thread_id: self.inner.thread_id.clone(),
            turn_id: None,
            item_id: None,
            request_id: None,
            payload: json!({}),
            native_event_id: Some(native_event_id),
            activity,
        });
    }

    async fn session_id(&self) -> Result<String, OpenCodeRuntimeError> {
        self.inner
            .session_id
            .lock()
            .await
            .clone()
            .ok_or(OpenCodeRuntimeError::MissingSession)
    }

    fn request_url(&self, path: &str) -> Result<String, OpenCodeRuntimeError> {
        let mut url =
            url::Url::parse(&format!("{}{}", self.inner.base_url, path)).map_err(|error| {
                OpenCodeRuntimeError::InvalidResponse(format!("invalid base URL: {error}"))
            })?;
        url.query_pairs_mut()
            .append_pair("directory", &self.inner.directory);
        Ok(url.to_string())
    }

    fn session_request_url(
        &self,
        session_id: &str,
        suffix: &[&str],
    ) -> Result<String, OpenCodeRuntimeError> {
        let mut url = Url::parse(&self.inner.base_url).map_err(|error| {
            OpenCodeRuntimeError::InvalidResponse(format!("invalid base URL: {error}"))
        })?;
        {
            let mut segments = url.path_segments_mut().map_err(|()| {
                OpenCodeRuntimeError::InvalidResponse(
                    "OpenCode base URL cannot accept relative paths".to_owned(),
                )
            })?;
            segments.pop_if_empty();
            segments.push("session");
            segments.push(session_id);
            for segment in suffix {
                segments.push(segment);
            }
        }
        url.query_pairs_mut()
            .append_pair("directory", &self.inner.directory);
        Ok(url.to_string())
    }
}

fn append_query_pair(url: String, key: &str, value: &str) -> Result<String, OpenCodeRuntimeError> {
    let mut url = Url::parse(&url)
        .map_err(|error| OpenCodeRuntimeError::InvalidResponse(error.to_string()))?;
    url.query_pairs_mut().append_pair(key, value);
    Ok(url.to_string())
}

fn merge_reconciliation_hint(target: &mut ReconciliationHint, next: ReconciliationHint) {
    target.immediate |= next.immediate;
    target.force_history |= next.force_history;
    if target.force_history {
        target.dirty_session_ids.clear();
        return;
    }
    for session_id in next.dirty_session_ids {
        if target.dirty_session_ids.contains(&session_id) {
            continue;
        }
        if target.dirty_session_ids.len() == RECONCILIATION_CHILD_LIMIT {
            target.force_history = true;
            target.dirty_session_ids.clear();
            return;
        }
        target.dirty_session_ids.insert(session_id);
    }
}

fn merge_one_pending_reconciliation_hint(
    continuation: &mut ReconciliationHint,
    pending: Option<ReconciliationHint>,
) {
    if let Some(pending) = pending {
        merge_reconciliation_hint(continuation, pending);
    }
}

fn initial_reconciliation_causal_head(thread_id: &str, revision: u64) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(b"opencode:reconciliation-causal:v1");
    hasher.update([0]);
    hasher.update(
        u64::try_from(thread_id.len())
            .expect("OpenCode thread ID length fits u64")
            .to_be_bytes(),
    );
    hasher.update(thread_id.as_bytes());
    hasher.update(revision.to_be_bytes());
    hasher.finalize().into()
}

fn next_reconciliation_causal_occurrence(current: &[u8; 32], fingerprint: &[u8; 32]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(b"opencode:reconciliation-occurrence:v2");
    hasher.update([0]);
    hasher.update(current);
    hasher.update(fingerprint);
    hasher.finalize().into()
}

fn next_activity_causal_head(
    current: &[u8; 32],
    source: &[u8],
    fingerprint: &[u8; 32],
) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(b"opencode:activity-causal-head:v2");
    hasher.update([0]);
    hasher.update(current);
    hasher.update(
        u64::try_from(source.len())
            .expect("activity causal source length fits u64")
            .to_be_bytes(),
    );
    hasher.update(source);
    hasher.update(fingerprint);
    hasher.finalize().into()
}

fn activity_batch_fingerprint(activity: &[ProviderActivityMutation]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(b"opencode:activity-mutations:v2");
    hasher.update([0]);
    hasher.update(
        u64::try_from(activity.len())
            .expect("activity mutation count fits u64")
            .to_be_bytes(),
    );
    for mutation in activity {
        match mutation {
            ProviderActivityMutation::SetScope {
                capabilities,
                observation_state,
            } => {
                hasher.update([0]);
                update_serialized_fingerprint(&mut hasher, &(capabilities, observation_state));
            }
            ProviderActivityMutation::SetSectionHealth { section, health } => {
                hasher.update([1]);
                update_serialized_fingerprint(&mut hasher, &(section, health));
            }
            ProviderActivityMutation::UpsertActor(actor) => {
                hasher.update([2]);
                update_serialized_fingerprint(&mut hasher, actor);
            }
            ProviderActivityMutation::RemoveActor { actor_id } => {
                hasher.update([3]);
                update_serialized_fingerprint(&mut hasher, actor_id);
            }
            ProviderActivityMutation::UpsertWorkItem(work_item) => {
                hasher.update([4]);
                update_serialized_fingerprint(&mut hasher, work_item);
            }
            ProviderActivityMutation::RemoveWorkItem { work_item_id } => {
                hasher.update([5]);
                update_serialized_fingerprint(&mut hasher, work_item_id);
            }
            ProviderActivityMutation::AppendEntry(entry) => {
                hasher.update([6]);
                update_serialized_fingerprint(&mut hasher, entry);
            }
        }
    }
    hasher.finalize().into()
}

fn update_serialized_fingerprint<T: Serialize>(hasher: &mut Sha256, value: &T) {
    let encoded = serde_json::to_vec(value).expect("provider activity mutation fields serialize");
    hasher.update(
        u64::try_from(encoded.len())
            .expect("serialized activity mutation length fits u64")
            .to_be_bytes(),
    );
    hasher.update(encoded);
}

fn reconciliation_native_event_id(
    thread_id: &str,
    root_session_id: &str,
    reconciliation_occurrence: Option<[u8; 32]>,
    activity: &[ProviderActivityMutation],
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(thread_id.as_bytes());
    hasher.update([0]);
    hasher.update(root_session_id.as_bytes());
    hasher.update([0]);
    if let Some(occurrence) = reconciliation_occurrence {
        hasher.update(b"reconciliation");
        hasher.update([0]);
        hasher.update(occurrence);
        hasher.update([0]);
        hasher.update(activity_batch_fingerprint(activity));
    } else {
        // Preserve the established content-addressed IDs for live provider activity frames.
        hasher.update(format!("{activity:?}").as_bytes());
    }
    let digest = hasher.finalize();
    let suffix = digest
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    format!("opencode:activity:{suffix}")
}

fn reconciliation_signature(
    session: &OpenCodeChildSessionDto,
    status: Option<&OpenCodeSessionStatusDto>,
) -> String {
    let value = serde_json::to_vec(&(session, status))
        .expect("OpenCode reconciliation signature DTOs serialize");
    let mut hasher = Sha256::new();
    hasher.update(value);
    hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn bound_history(messages: Vec<OpenCodeMessageDto>) -> Vec<OpenCodeMessageDto> {
    let mut bounded = Vec::new();
    let mut part_count = 0;
    for mut message in messages.into_iter().take(RECONCILIATION_HISTORY_LIMIT) {
        let remaining = RECONCILIATION_HISTORY_LIMIT.saturating_sub(part_count);
        message.parts.truncate(remaining);
        part_count = part_count.saturating_add(message.parts.len());
        bounded.push(message);
        if part_count == RECONCILIATION_HISTORY_LIMIT {
            break;
        }
    }
    bounded
}

fn append_bounded_mutations(
    target: &mut Vec<ProviderActivityMutation>,
    mutations: Vec<ProviderActivityMutation>,
    limit: usize,
) {
    let remaining = limit.saturating_sub(target.len());
    target.extend(mutations.into_iter().take(remaining));
}

fn observation_time_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|duration| u64::try_from(duration.as_millis()).ok())
        .unwrap_or_default()
}

fn reconciliation_scope_mutations(
    capabilities: ActivityCapabilities,
    observation_state: ActivityObservationState,
) -> Vec<ProviderActivityMutation> {
    let subagent_health = if observation_state == ActivityObservationState::Stale {
        ActivitySectionHealth::try_stale(
            "OpenCode subagent observation is temporarily unavailable",
            true,
        )
        .expect("bounded OpenCode subagent stale health")
    } else if capabilities.actors {
        ActivitySectionHealth::live()
    } else {
        ActivitySectionHealth::try_stale(
            "OpenCode subagent activity is unavailable for this runtime",
            false,
        )
        .expect("bounded OpenCode subagent unavailable health")
    };
    vec![
        ProviderActivityMutation::SetScope {
            capabilities,
            observation_state,
        },
        ProviderActivityMutation::SetSectionHealth {
            section: ActivitySection::Subagents,
            health: subagent_health,
        },
        ProviderActivityMutation::SetSectionHealth {
            section: ActivitySection::BackgroundTasks,
            health: ActivitySectionHealth::unsupported(),
        },
    ]
}

fn reconciliation_capabilities(
    child_support: EndpointSupport,
    status_support: EndpointSupport,
    history_support: EndpointSupport,
) -> ActivityCapabilities {
    if child_support != EndpointSupport::Supported {
        return ActivityCapabilities::none();
    }
    ActivityCapabilities {
        actors: true,
        attributed_activity: true,
        background_work: false,
        history_recovery: if status_support == EndpointSupport::Supported
            && history_support == EndpointSupport::Supported
        {
            ActivityHistoryRecovery::Full
        } else {
            ActivityHistoryRecovery::Bounded
        },
        terminal_observation: false,
        targeted_actor_cancellation: false,
    }
}

fn build_permission_rules(runtime_mode: &str) -> Vec<Value> {
    if runtime_mode == "full-access" {
        return vec![json!({ "permission": "*", "pattern": "*", "action": "allow" })];
    }
    [
        "*",
        "bash",
        "edit",
        "webfetch",
        "websearch",
        "codesearch",
        "external_directory",
        "doom_loop",
    ]
    .into_iter()
    .map(|permission| json!({ "permission": permission, "pattern": "*", "action": "ask" }))
    .chain(std::iter::once(json!({
        "permission": "question",
        "pattern": "*",
        "action": "allow",
    })))
    .collect()
}

/// A classified opencode failure: the canonical turn state, the stop reason,
/// the `RuntimeErrorClass`, and a message that is useful even when opencode
/// supplied no text.
#[derive(Debug)]
pub(crate) struct OpenCodeFailure {
    pub(crate) state: &'static str,
    pub(crate) stop_reason: &'static str,
    pub(crate) class: &'static str,
    pub(crate) message: String,
    /// OpenCode's own name for the failure (`APIError`, or OpenCode 2's `provider_auth`), the
    /// Profiler's provider reason.
    pub(crate) reason: Option<String>,
}

impl OpenCodeFailure {
    /// A failed turn's `turn.completed` payload.
    pub(crate) fn completion_payload(&self) -> Value {
        let mut payload = json!({
            "state": self.state,
            "stopReason": self.stop_reason,
            "errorMessage": self.message,
            "errorClass": self.class,
        });
        if let Some(reason) = &self.reason {
            payload["providerReason"] = json!(reason);
        }
        payload
    }
}

/// Classify an opencode error object, which is discriminated on `name`.
///
/// opencode already computes the distinction this needs. Reading only
/// `data.message` reported an aborted turn as a provider failure, and left
/// `MessageOutputLengthError` — whose data is empty — indistinguishable from an
/// unexplained BiBCode fault.
/// Verified against the opencode SDK's generated types: the discriminant is
/// literally `"APIError"` (all caps) even though the TypeScript alias is
/// `ApiError`, and `ProviderAuthError`, `UnknownError`,
/// `MessageOutputLengthError` and `MessageAbortedError` are the rest of the
/// documented union. `ContextOverflowError`, `ContentFilterError` and
/// `StructuredOutputError` were read out of the installed 1.18.18 binary but do
/// not appear in the current SDK types; their arms are harmless if the name
/// never arrives, and the `_` arm covers anything unrecognised.
pub(crate) fn classify_opencode_error(error: &Value) -> OpenCodeFailure {
    let name = error.get("name").and_then(Value::as_str);
    let (state, stop_reason, class, fallback) = match name {
        // An abort is the user's own doing, not a provider failure.
        Some("MessageAbortedError") => {
            ("cancelled", "cancelled", "unknown", "The turn was stopped.")
        }
        Some("MessageOutputLengthError") => (
            "failed",
            "max_tokens",
            "provider_error",
            "The model reached its maximum output length.",
        ),
        Some("ContentFilterError") => (
            "failed",
            "refusal",
            "provider_error",
            "The provider's content filter stopped this turn.",
        ),
        Some("ProviderAuthError") => (
            "failed",
            "error",
            "permission_error",
            "The upstream provider rejected the credentials.",
        ),
        Some("ContextOverflowError") => (
            "failed",
            "error",
            "provider_error",
            "The conversation exceeded the model's context window.",
        ),
        Some("APIError") => (
            "failed",
            "error",
            "provider_error",
            "The upstream provider's API returned an error.",
        ),
        _ => (
            "failed",
            "error",
            "provider_error",
            "OpenCode session failed.",
        ),
    };
    let mut message = error
        .pointer("/data/message")
        .and_then(Value::as_str)
        .or_else(|| error.get("message").and_then(Value::as_str))
        .or_else(|| error.as_str())
        .map(str::trim)
        .filter(|message| !message.is_empty())
        .unwrap_or(fallback)
        .to_owned();
    // Detail opencode already carries and BiBCode used to drop. It is what tells
    // the user this was the upstream API rather than BiBCode.
    if let Some(provider) = error.pointer("/data/providerID").and_then(Value::as_str) {
        message.push_str(&format!(" (provider: {provider})"));
    }
    if let Some(status) = error.pointer("/data/statusCode").and_then(Value::as_i64) {
        message.push_str(&format!(" (HTTP {status})"));
    }
    if error.pointer("/data/isRetryable").and_then(Value::as_bool) == Some(true) {
        message.push_str(" (the provider reported this as retryable)");
    }
    OpenCodeFailure {
        state,
        stop_reason,
        class,
        message,
        reason: name.map(str::to_owned),
    }
}

fn payload_session_identity<'a>(
    event_type: &str,
    properties: &'a Value,
) -> PayloadSessionIdentity<'a> {
    let mut fields = vec![
        properties.get("sessionID"),
        properties.pointer("/info/sessionID"),
        properties.pointer("/part/sessionID"),
    ];
    if matches!(event_type, "session.created" | "session.updated") {
        fields.push(properties.pointer("/info/id"));
    }
    let mut agreed = None;
    for field in fields.into_iter().flatten() {
        let Some(candidate) = field
            .as_str()
            .map(str::trim)
            .filter(|candidate| valid_key(candidate))
        else {
            return PayloadSessionIdentity::Conflicting;
        };
        if agreed.is_some_and(|current| current != candidate) {
            return PayloadSessionIdentity::Conflicting;
        }
        agreed = Some(candidate);
    }
    agreed.map_or(
        PayloadSessionIdentity::Missing,
        PayloadSessionIdentity::Agreed,
    )
}

fn is_activity_text_event(event_type: &str, properties: &Value) -> bool {
    match event_type {
        "message.part.updated" => {
            properties
                .get("part")
                .unwrap_or(properties)
                .get("type")
                .and_then(Value::as_str)
                == Some("text")
        }
        "message.part.delta" => properties.get("field").and_then(Value::as_str) == Some("text"),
        _ => false,
    }
}

fn activity_flush_is_current(
    inner: &RuntimeInner,
    generation: u64,
    cancellation: &CancellationToken,
) -> bool {
    inner.owner_state.is_active()
        && !cancellation.is_cancelled()
        && inner.activity_flush_generation.load(Ordering::SeqCst) == generation
}

#[cfg(test)]
mod error_classification_tests {
    use super::classify_opencode_error;
    use serde_json::json;

    #[test]
    fn an_abort_is_not_reported_as_a_provider_failure() {
        // opencode names a user abort `MessageAbortedError`. BiBCode read only
        // `data.message` and hardcoded `stopReason: "error"`, so the user's own
        // interrupt was presented as a provider failure.
        let failure = classify_opencode_error(&json!({
            "name": "MessageAbortedError",
            "data": { "message": "aborted" }
        }));
        assert_eq!(failure.state, "cancelled");
        assert_eq!(failure.stop_reason, "cancelled");
    }

    #[test]
    fn an_empty_output_length_error_still_explains_itself() {
        // `MessageOutputLengthError` carries no data, so the old code fell
        // through to the literal "OpenCode session failed." — a benign
        // max-output stop was indistinguishable from an unexplained fault.
        let failure = classify_opencode_error(&json!({ "name": "MessageOutputLengthError" }));
        assert_eq!(failure.state, "failed");
        assert_eq!(failure.stop_reason, "max_tokens");
        assert!(
            failure.message.contains("maximum output length"),
            "got {:?}",
            failure.message
        );
        assert_ne!(failure.message, "OpenCode session failed.");
    }

    #[test]
    fn an_auth_failure_is_a_permission_error_and_names_the_provider() {
        let failure = classify_opencode_error(&json!({
            "name": "ProviderAuthError",
            "data": { "message": "no key", "providerID": "anthropic" }
        }));
        assert_eq!(failure.class, "permission_error");
        assert!(
            failure.message.contains("anthropic"),
            "got {:?}",
            failure.message
        );
    }

    #[test]
    fn an_api_error_carries_the_upstream_status_and_retryability() {
        // The discriminant is literally "APIError" (all caps) in opencode's
        // generated SDK types, even though the TypeScript alias is `ApiError`.
        let failure = classify_opencode_error(&json!({
            "name": "APIError",
            "data": { "message": "overloaded", "statusCode": 529, "isRetryable": true }
        }));
        assert_eq!(failure.class, "provider_error");
        assert!(failure.message.contains("529"), "got {:?}", failure.message);
        assert!(
            failure.message.contains("retryable"),
            "got {:?}",
            failure.message
        );
    }

    #[test]
    fn a_failed_turn_names_opencodes_own_reason_for_the_profiler() {
        let failure = classify_opencode_error(&json!({
            "name": "APIError",
            "data": { "message": "overloaded" }
        }));
        assert_eq!(failure.reason.as_deref(), Some("APIError"));
        assert_eq!(failure.completion_payload()["providerReason"], "APIError");
        let unnamed = classify_opencode_error(&json!("plain text"));
        assert!(unnamed.completion_payload().get("providerReason").is_none());
    }

    #[test]
    fn an_unrecognised_error_name_still_fails_closed_with_a_message() {
        let failure = classify_opencode_error(&json!({ "name": "SomethingNewerOpenCodeSends" }));
        assert_eq!(failure.state, "failed");
        assert_eq!(failure.class, "provider_error");
        assert!(!failure.message.is_empty());
    }
}

#[cfg(test)]
mod tests {
    use std::{collections::HashMap, sync::Arc};

    use axum::{
        Json, Router,
        extract::{Path, State},
        http::StatusCode,
        response::IntoResponse,
        routing::{get, post},
    };
    use serde_json::json;
    use tokio::{net::TcpListener, sync::Mutex};

    async fn runtime_with_verified_child(
        history_support: super::EndpointSupport,
    ) -> super::OpenCodeSessionRuntime {
        let runtime = super::OpenCodeSessionRuntime::new(
            "http://127.0.0.1:1",
            "unit-thread",
            "/tmp/unit",
            None,
        );
        runtime.reset_activity_root("root").await;
        let mut activity = runtime.inner.activity.lock().await;
        activity
            .tracker
            .as_mut()
            .expect("activity tracker")
            .reconcile_children(
                "root",
                &json!([{
                    "id": "child",
                    "parentID": "root",
                    "title": "Verified child",
                    "time": { "created": 1, "updated": 1 }
                }]),
            );
        activity.history_support = history_support;
        drop(activity);
        runtime
            .handle_sse_event(
                "root",
                json!({
                    "id": "child-message",
                    "type": "message.updated",
                    "properties": {
                        "sessionID": "child",
                        "info": {
                            "id": "message",
                            "sessionID": "child",
                            "role": "assistant"
                        }
                    }
                }),
            )
            .await;
        runtime
    }

    /// A turn announced for a request OpenCode 1 refused (or that never reached it) settles as
    /// cancelled, so its start does not wait for a completion that never comes.
    #[tokio::test]
    async fn a_failed_opencode_1_request_settles_the_turn_it_announced() {
        let app = Router::new()
            .route(
                "/session/{session_id}/prompt_async",
                post(|| async { StatusCode::BAD_REQUEST }),
            )
            .route(
                "/session/{session_id}/command",
                post(|| async { StatusCode::BAD_REQUEST }),
            );
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let address = listener.local_addr().expect("address");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve");
        });
        let runtime = super::OpenCodeSessionRuntime::new(
            &format!("http://{address}"),
            "unit-thread",
            "/tmp/unit",
            None,
        );
        *runtime.inner.session_id.lock().await = Some("session-1".to_owned());

        let prompt = runtime
            .send_turn(Some("hello"), Vec::new(), Some("delivery-1"))
            .await
            .expect_err("the prompt is refused");
        let command = runtime
            .send_command("review", "", Some("delivery-2"))
            .await
            .expect_err("the command is refused");
        for error in [&prompt, &command] {
            assert!(
                matches!(error, super::OpenCodeRuntimeError::RequestRefused(_)),
                "{error}"
            );
        }

        for _ in 0..2 {
            let started = runtime.next_event().await.expect("turn.started");
            assert_eq!(started.event_type, "turn.started");
            let completed = runtime.next_event().await.expect("turn.completed");
            assert_eq!(completed.event_type, "turn.completed");
            assert_eq!(completed.turn_id, started.turn_id);
            assert_eq!(completed.payload["state"], "cancelled");
        }
        assert!(runtime.inner.active_turn_id.lock().await.is_none());
        server.abort();
    }

    /// A gateway error can follow acceptance (OpenCode behind a proxy), so it keeps the turn too.
    #[tokio::test]
    async fn a_gateway_error_keeps_the_turn_it_announced() {
        let app = Router::new().route(
            "/session/{session_id}/prompt_async",
            post(|| async { StatusCode::GATEWAY_TIMEOUT }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let address = listener.local_addr().expect("address");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve");
        });
        let runtime = super::OpenCodeSessionRuntime::new(
            &format!("http://{address}"),
            "unit-thread",
            "/tmp/unit",
            None,
        );
        *runtime.inner.session_id.lock().await = Some("session-1".to_owned());

        let error = runtime
            .send_turn(Some("hello"), Vec::new(), Some("delivery-1"))
            .await
            .expect_err("the gateway timed out");
        assert!(
            matches!(error, super::OpenCodeRuntimeError::Http(_)),
            "{error}"
        );
        let started = runtime.next_event().await.expect("turn.started");
        assert_eq!(started.event_type, "turn.started");
        assert_no_queued_event(&runtime).await;
        assert_eq!(
            runtime.inner.active_turn_id.lock().await.as_deref(),
            started.turn_id.as_deref()
        );
        server.abort();
    }

    /// A request whose connection drops after it was sent may have been accepted: its turn stays
    /// active, for OpenCode's own events to end, rather than being settled as not sent.
    #[tokio::test]
    async fn an_ambiguous_opencode_request_keeps_the_turn_it_announced() {
        use tokio::io::AsyncReadExt;
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let address = listener.local_addr().expect("address");
        let server = tokio::spawn(async move {
            // Read the request, then drop the connection without answering.
            let (mut socket, _) = listener.accept().await.expect("accept");
            let mut buffer = [0_u8; 4096];
            let _ = socket.read(&mut buffer).await;
        });
        let runtime = super::OpenCodeSessionRuntime::new(
            &format!("http://{address}"),
            "unit-thread",
            "/tmp/unit",
            None,
        );
        *runtime.inner.session_id.lock().await = Some("session-1".to_owned());

        let turn = runtime
            .send_turn(Some("hello"), Vec::new(), None)
            .await
            .expect_err("the answer is lost");
        assert!(
            matches!(turn, super::OpenCodeRuntimeError::Http(_)),
            "{turn:?}"
        );
        let started = runtime.next_event().await.expect("turn.started");
        assert_eq!(started.event_type, "turn.started", "{turn:?}");
        assert_no_queued_event(&runtime).await;
        assert_eq!(
            runtime.inner.active_turn_id.lock().await.as_deref(),
            started.turn_id.as_deref()
        );
        // The session must stay up for OpenCode's events to end it.
        assert!(runtime.has_active_turn().await);
        server.abort();
    }

    /// A 408 or 429 is no refusal: the turn settles as not sent, and the error carries OpenCode's
    /// `Retry-After` so the delivery is sent again no sooner.
    #[tokio::test]
    async fn a_busy_answer_settles_the_turn_and_asks_to_retry_later() {
        let app = Router::new()
            .route(
                "/session/{session_id}/prompt_async",
                post(|| async {
                    (StatusCode::TOO_MANY_REQUESTS, [("retry-after", "2")]).into_response()
                }),
            )
            .route(
                "/session/{session_id}/command",
                post(|| async { StatusCode::REQUEST_TIMEOUT }),
            );
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let address = listener.local_addr().expect("address");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve");
        });
        let runtime = super::OpenCodeSessionRuntime::new(
            &format!("http://{address}"),
            "unit-thread",
            "/tmp/unit",
            None,
        );
        *runtime.inner.session_id.lock().await = Some("session-1".to_owned());

        let prompt = runtime
            .send_turn(Some("hello"), Vec::new(), Some("delivery-1"))
            .await
            .expect_err("OpenCode is busy");
        assert!(
            matches!(
                prompt,
                super::OpenCodeRuntimeError::RetryLater { retry_after: Some(delay), .. }
                    if delay == std::time::Duration::from_secs(2)
            ),
            "{prompt:?}"
        );
        let command = runtime
            .send_command("review", "", Some("delivery-2"))
            .await
            .expect_err("OpenCode timed out the request");
        assert!(
            matches!(
                command,
                super::OpenCodeRuntimeError::RetryLater {
                    retry_after: None,
                    ..
                }
            ),
            "{command:?}"
        );
        for _ in 0..2 {
            let started = runtime.next_event().await.expect("turn.started");
            let completed = runtime.next_event().await.expect("turn.completed");
            assert_eq!(completed.turn_id, started.turn_id);
            assert_eq!(completed.payload["stopReason"], "not_sent");
        }
        server.abort();
    }

    /// A resumed OpenCode 1 session that is still busy reports its execution as a turn once its
    /// events connect, and its idle status completes it, so a found message's marker settles.
    #[tokio::test]
    async fn a_resumed_busy_opencode_1_session_is_adopted_until_idle() {
        let app = Router::new().route(
            "/session/status",
            get(|| async { Json(json!({ "session-1": { "type": "busy" } })) }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let address = listener.local_addr().expect("address");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve");
        });
        let runtime = super::OpenCodeSessionRuntime::new(
            &format!("http://{address}"),
            "unit-thread",
            "/tmp/unit",
            None,
        );
        *runtime.inner.session_id.lock().await = Some("session-1".to_owned());
        runtime.inner.v2.lock().await.adopt_on_connect = true;

        runtime
            .handle_sse_event(
                "session-1",
                json!({ "type": "server.connected", "properties": {} }),
            )
            .await;
        let started = runtime.next_event().await.expect("turn.started");
        assert_eq!(started.event_type, "turn.started");
        assert_eq!(started.payload["providerStarted"], true);
        assert_eq!(runtime.session_idle().await.expect("status"), Some(false));

        runtime
            .handle_sse_event(
                "session-1",
                json!({
                    "type": "session.status",
                    "properties": { "sessionID": "session-1", "status": { "type": "idle" } }
                }),
            )
            .await;
        let completed = runtime.next_event().await.expect("turn.completed");
        assert_eq!(completed.event_type, "turn.completed");
        assert_eq!(completed.turn_id, started.turn_id);
        server.abort();
    }

    /// A resume reports which asks OpenCode still lists only when both of its lists were read:
    /// a failed read proves nothing about the asks BiBCode shows, so none of them expires (#187).
    #[tokio::test]
    async fn opencode_1_resume_lists_its_asks_only_from_a_completed_read() {
        for permission_read_fails in [true, false] {
            let app = Router::new()
                .route(
                    "/permission",
                    get(move || async move {
                        if permission_read_fails {
                            StatusCode::INTERNAL_SERVER_ERROR.into_response()
                        } else {
                            Json(json!([
                                { "id": "per_root", "sessionID": "session-1", "permission": "bash" },
                                { "id": "per_child", "sessionID": "child-1", "permission": "bash" }
                            ]))
                            .into_response()
                        }
                    }),
                )
                .route(
                    "/question",
                    get(|| async {
                        Json(json!([{
                            "id": "que_root", "sessionID": "session-1",
                            "questions": [{ "question": "Which?", "header": "Which", "options": [] }]
                        }]))
                    }),
                );
            let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
            let address = listener.local_addr().expect("address");
            let server = tokio::spawn(async move {
                axum::serve(listener, app).await.expect("serve");
            });
            let runtime = super::OpenCodeSessionRuntime::new(
                &format!("http://{address}"),
                "unit-thread",
                "/tmp/unit",
                None,
            );

            let (recovered, listed) = runtime.v1_restore_pending_asks("session-1").await;
            let mut recovered = recovered
                .into_iter()
                .map(|(_, request_id, _)| request_id)
                .collect::<Vec<_>>();
            recovered.sort();
            if permission_read_fails {
                assert_eq!(
                    recovered,
                    ["que_root"],
                    "the question read still shows its ask"
                );
                assert_eq!(listed, None, "a failed permission read lists nothing");
            } else {
                assert_eq!(recovered, ["per_root", "que_root"]);
                let mut listed = listed.expect("a completed read lists its asks");
                listed.sort();
                assert_eq!(
                    listed,
                    ["per_child", "per_root", "que_root"],
                    "every session's asks count: OpenCode's ids are unique"
                );
            }
            server.abort();
        }
    }

    /// A resumed OpenCode 1 session's first read since subscribing shows an ask BiBCode never
    /// recorded before it reports the read finished, which releases queued messages; a failed
    /// first read releases them too, and the retry that completes lists its asks (#187).
    #[tokio::test]
    async fn opencode_1_first_recovery_read_shows_new_asks_then_releases_and_retries_list() {
        for first_read_fails in [false, true] {
            let reads = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let app = Router::new()
                .route(
                    "/permission",
                    get({
                        let reads = reads.clone();
                        move || {
                            let reads = reads.clone();
                            async move {
                                if first_read_fails
                                    && reads.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0
                                {
                                    return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                                }
                                Json(json!([
                                    { "id": "per_new", "sessionID": "session-1", "permission": "bash" }
                                ]))
                                .into_response()
                            }
                        }
                    }),
                )
                .route("/question", get(|| async { Json(json!([])) }));
            let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
            let address = listener.local_addr().expect("address");
            let server = tokio::spawn(async move {
                axum::serve(listener, app).await.expect("serve");
            });
            let runtime = super::OpenCodeSessionRuntime::new(
                &format!("http://{address}"),
                "unit-thread",
                "/tmp/unit",
                None,
            );
            *runtime.inner.session_id.lock().await = Some("session-1".to_owned());

            runtime.v1_show_recovered_asks(Vec::new()).await;
            let mut events = Vec::new();
            while let Ok(Some(event)) =
                tokio::time::timeout(std::time::Duration::from_millis(50), runtime.next_event())
                    .await
            {
                events.push((event.event_type, event.request_id));
            }
            let event = |event_type: &str, request_id: Option<&str>| {
                (event_type.to_owned(), request_id.map(str::to_owned))
            };
            let expected = if first_read_fails {
                vec![
                    // The failed read released the queue: today's behavior without a read.
                    event("requests.recovery-read", None),
                    event("request.opened", Some("per_new")),
                    event("requests.listed", None),
                ]
            } else {
                vec![
                    event("request.opened", Some("per_new")),
                    event("requests.listed", None),
                    event("requests.recovery-read", None),
                ]
            };
            assert_eq!(events, expected, "first read fails: {first_read_fails}");
            server.abort();
        }
    }

    /// A subagent list answered without its `data` array is not an empty list: the tree read is
    /// incomplete, so it never expires an ask a subagent may hold (#187).
    #[tokio::test]
    async fn a_malformed_opencode_2_subagent_list_leaves_the_tree_read_incomplete() {
        for (children, complete) in [
            (json!({"data": []}), true),
            (json!({"ok": true}), false),
            (json!({"data": [{}]}), false),
        ] {
            let app = Router::new()
                .route(
                    "/api/session",
                    get(move || {
                        let children = children.clone();
                        async move { Json(children) }
                    }),
                )
                .route(
                    "/api/session/{session_id}/{kind}",
                    get(|| async { Json(json!({"data": []})) }),
                );
            let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
            let address = listener.local_addr().expect("address");
            let server = tokio::spawn(async move {
                axum::serve(listener, app).await.expect("serve");
            });
            let runtime = super::OpenCodeSessionRuntime::new(
                &format!("http://{address}"),
                "unit-thread",
                "/tmp/unit",
                None,
            );
            runtime.use_v2_api();
            let (read_complete, asks) = runtime.v2_read_pending_asks("session-1").await;
            assert_eq!(read_complete, complete);
            assert!(asks.is_empty());
            server.abort();
        }
    }

    /// A resumed session whose subscription OpenCode never confirms reports its ask read failed
    /// once the handshake bound passes, which releases its queue; a confirmed one reports
    /// nothing extra (#187).
    #[tokio::test]
    async fn an_unconfirmed_subscription_counts_as_a_failed_recovery_read() {
        for confirmed in [false, true] {
            let runtime = super::OpenCodeSessionRuntime::new(
                "http://127.0.0.1:9",
                "unit-thread",
                "/tmp/unit",
                None,
            );
            runtime.inner.v2.lock().await.adopt_on_connect = !confirmed;
            runtime.bound_subscription_handshake(std::time::Duration::from_millis(20));
            let event =
                tokio::time::timeout(std::time::Duration::from_millis(300), runtime.next_event())
                    .await;
            if confirmed {
                assert!(event.is_err(), "a confirmed subscription reports nothing");
            } else {
                let event = event.expect("reported in time").expect("event");
                assert_eq!(event.event_type, "requests.recovery-read");
            }
        }
    }

    /// A recovery read that still lists an ask the event stream already settled, routed or not,
    /// does not show it again.
    #[tokio::test]
    async fn opencode_1_recovery_does_not_show_an_ask_settled_meanwhile() {
        let app = Router::new()
            .route(
                "/permission",
                get(|| async {
                    Json(json!([
                        { "id": "per_routed", "sessionID": "session-1", "permission": "bash" },
                        { "id": "per_unrouted", "sessionID": "session-1", "permission": "bash" }
                    ]))
                }),
            )
            .route("/question", get(|| async { Json(json!([])) }));
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let address = listener.local_addr().expect("address");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve");
        });
        let runtime = super::OpenCodeSessionRuntime::new(
            &format!("http://{address}"),
            "unit-thread",
            "/tmp/unit",
            None,
        );
        *runtime.inner.session_id.lock().await = Some("session-1".to_owned());
        runtime
            .inner
            .pending_permissions
            .lock()
            .await
            .insert("per_routed".to_owned(), None);
        for request_id in ["per_routed", "per_unrouted"] {
            runtime
                .handle_sse_event(
                    "session-1",
                    json!({"type":"permission.replied","properties":{
                        "sessionID":"session-1","requestID":request_id,"reply":"once"
                    }}),
                )
                .await;
        }
        let resolved = runtime.next_event().await.expect("resolution");
        assert_eq!(resolved.event_type, "request.resolved");
        runtime.v1_show_recovered_asks(Vec::new()).await;
        // The completed read reports what it lists, then that the recovery read finished (#187).
        let listed = runtime.next_event().await.expect("listed");
        assert_eq!(listed.event_type, "requests.listed");
        assert_eq!(
            listed.payload["requestIds"],
            json!(["per_routed", "per_unrouted"])
        );
        let read = runtime.next_event().await.expect("recovery read");
        assert_eq!(read.event_type, "requests.recovery-read");
        assert_no_queued_event(&runtime).await;
        assert!(runtime.inner.pending_permissions.lock().await.is_empty());
        server.abort();
    }

    /// A rate-limited lookup before a send keeps OpenCode's `Retry-After`; nothing is sent.
    #[tokio::test]
    async fn a_rate_limited_lookup_asks_to_retry_later() {
        let app = Router::new().route(
            "/session/{session_id}/message/{message_id}",
            get(|| async {
                (StatusCode::TOO_MANY_REQUESTS, [("retry-after", "3")]).into_response()
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let address = listener.local_addr().expect("address");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve");
        });
        let runtime = super::OpenCodeSessionRuntime::new(
            &format!("http://{address}"),
            "unit-thread",
            "/tmp/unit",
            None,
        );
        *runtime.inner.session_id.lock().await = Some("session-1".to_owned());

        let error = runtime
            .send_turn(Some("hello"), Vec::new(), Some("msg_delivery1"))
            .await
            .expect_err("the lookup is rate limited");
        assert!(
            matches!(
                error,
                super::OpenCodeRuntimeError::RetryLater { retry_after: Some(delay), .. }
                    if delay == std::time::Duration::from_secs(3)
            ),
            "{error:?}"
        );
        assert_no_queued_event(&runtime).await;
        server.abort();
    }

    /// A request whose connection never opens was not sent: it reports `NotSent`, which the
    /// delivery retries. A keyed send fails at its lookup, before any turn is announced; an
    /// unkeyed prompt settles the turn it announced.
    #[tokio::test]
    async fn a_connection_that_never_opens_settles_the_turn_as_not_sent() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let address = listener.local_addr().expect("address");
        drop(listener);
        let runtime = super::OpenCodeSessionRuntime::new(
            &format!("http://{address}"),
            "unit-thread",
            "/tmp/unit",
            None,
        );
        *runtime.inner.session_id.lock().await = Some("session-1".to_owned());

        let keyed = runtime
            .send_turn(Some("hello"), Vec::new(), Some("delivery-1"))
            .await
            .expect_err("the lookup's connection never opens");
        assert!(
            matches!(keyed, super::OpenCodeRuntimeError::NotSent(_)),
            "{keyed}"
        );
        assert_no_queued_event(&runtime).await;
        let error = runtime
            .send_turn(Some("hello"), Vec::new(), None)
            .await
            .expect_err("the connection never opens");
        assert!(
            matches!(error, super::OpenCodeRuntimeError::NotSent(_)),
            "{error}"
        );
        let started = runtime.next_event().await.expect("turn.started");
        let completed = runtime.next_event().await.expect("turn.completed");
        assert_eq!(completed.turn_id, started.turn_id);
        assert_eq!(completed.payload["stopReason"], "not_sent");
        assert!(runtime.inner.active_turn_id.lock().await.is_none());
    }

    /// A delivery OpenCode already has is not sent again (OpenCode 1 would run the model again)
    /// and announces no turn.
    #[tokio::test]
    async fn a_delivery_opencode_already_has_is_not_sent_again() {
        let prompts = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let posted = prompts.clone();
        let busy = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let status = busy.clone();
        let app = Router::new()
            .route(
                "/session/status",
                get(move || {
                    let busy = status.load(std::sync::atomic::Ordering::SeqCst);
                    async move {
                        if busy {
                            Json(json!({ "session-1": { "type": "busy" } }))
                        } else {
                            Json(json!({}))
                        }
                    }
                }),
            )
            .route(
                "/session/{session_id}/message/{message_id}",
                get(
                    |Path((session_id, message_id)): Path<(String, String)>| async move {
                        Json(json!({
                            "info": { "id": message_id, "sessionID": session_id, "role": "user" },
                            "parts": []
                        }))
                    },
                ),
            )
            .route(
                "/session/{session_id}/prompt_async",
                post(move || {
                    posted.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    async { StatusCode::NO_CONTENT }
                }),
            );
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let address = listener.local_addr().expect("address");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve");
        });
        let runtime = super::OpenCodeSessionRuntime::new(
            &format!("http://{address}"),
            "unit-thread",
            "/tmp/unit",
            None,
        );
        *runtime.inner.session_id.lock().await = Some("session-1".to_owned());

        let error = runtime
            .send_turn(Some("hello"), Vec::new(), Some("delivery-1"))
            .await
            .expect_err("OpenCode already has it");
        assert!(
            matches!(error, super::OpenCodeRuntimeError::AlreadyDelivered),
            "{error}"
        );
        assert_eq!(prompts.load(std::sync::atomic::Ordering::SeqCst), 0);
        assert_no_queued_event(&runtime).await;

        // A runtime that holds no turn (after a restart) waits while OpenCode still works.
        busy.store(true, std::sync::atomic::Ordering::SeqCst);
        let waiting = runtime
            .send_turn(Some("hello"), Vec::new(), Some("delivery-1"))
            .await
            .expect_err("OpenCode still works on it");
        assert!(
            matches!(waiting, super::OpenCodeRuntimeError::NotSent(_)),
            "{waiting}"
        );
        busy.store(false, std::sync::atomic::Ordering::SeqCst);

        // While the turn whose answer was lost still runs, the retry reports that turn, so it is
        // projected running until OpenCode ends it.
        *runtime.inner.active_turn_id.lock().await = Some("turn-still-running".to_owned());
        let turn = runtime
            .send_turn(Some("hello"), Vec::new(), Some("delivery-1"))
            .await
            .expect("the running turn is reported");
        assert_eq!(turn, "turn-still-running");
        assert_eq!(prompts.load(std::sync::atomic::Ordering::SeqCst), 0);
        assert_no_queued_event(&runtime).await;
        server.abort();
    }

    #[tokio::test]
    async fn prompt_async_serializes_the_delivery_key_as_message_id() {
        type Bodies = Arc<Mutex<Vec<serde_json::Value>>>;

        async fn prompt(
            State(bodies): State<Bodies>,
            Json(body): Json<serde_json::Value>,
        ) -> StatusCode {
            bodies.lock().await.push(body);
            StatusCode::NO_CONTENT
        }

        let bodies: Bodies = Arc::new(Mutex::new(Vec::new()));
        let app = Router::new()
            .route("/session/{session_id}/prompt_async", post(prompt))
            .with_state(bodies.clone());
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let address = listener.local_addr().expect("address");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve");
        });
        let runtime = super::OpenCodeSessionRuntime::new(
            &format!("http://{address}"),
            "unit-thread",
            "/tmp/unit",
            None,
        );
        *runtime.inner.session_id.lock().await = Some("session-1".to_owned());

        runtime
            .send_turn(Some("hello"), Vec::new(), Some("delivery-1"))
            .await
            .expect("send turn");
        // Durable delivery keys are UUIDs; OpenCode 1.18 rejects a `messageID` that does not
        // start with `msg` (HTTP 400), so the key becomes a deterministic `msg_` id.
        runtime
            .send_turn(
                Some("hello"),
                Vec::new(),
                Some("e310d932-acde-44f5-aa48-2a07b9c93343"),
            )
            .await
            .expect("send turn");

        assert_eq!(
            bodies.lock().await.as_slice(),
            [
                json!({
                    "sessionID": "session-1",
                    "messageID": "msg_delivery1",
                    "parts": [{"type": "text", "text": "hello"}]
                }),
                json!({
                    "sessionID": "session-1",
                    "messageID": "msg_e310d932acde44f5aa482a07b9c93343",
                    "parts": [{"type": "text", "text": "hello"}]
                })
            ]
        );
        server.abort();
    }

    /// Delivers a turn under a UUID delivery key to a real OpenCode 1 server and reads it back.
    /// Set `BIBCODE_OPENCODE_V1_LIVE` (the server URL), `BIBCODE_OPENCODE_V1_PASSWORD` and
    /// `BIBCODE_OPENCODE_V1_MODEL`, a scripted local endpoint so no provider credits are spent.
    #[tokio::test]
    #[ignore = "needs a live OpenCode 1 server"]
    async fn live_opencode_1_durable_delivery() {
        let var = |name: &str| std::env::var(name).unwrap_or_else(|_| panic!("{name} is not set"));
        let runtime =
            super::OpenCodeSessionRuntime::new_with_options_reconciliation_revision_and_agent_activity(
                &var("BIBCODE_OPENCODE_V1_LIVE"),
                "live-thread",
                "/tmp",
                Some(&var("BIBCODE_OPENCODE_V1_MODEL")),
                Some(&var("BIBCODE_OPENCODE_V1_PASSWORD")),
                None,
                0,
                false,
            )
            .expect("runtime");
        runtime.start().await.expect("session starts");
        let key = uuid::Uuid::new_v4().to_string();
        runtime
            .send_turn(Some("SAY_HELLO please"), Vec::new(), Some(&key))
            .await
            .expect("OpenCode 1 accepts the delivery");
        // `prompt_async` stores the message after it answers.
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while !runtime.message_exists(&key).await.expect("lookup") {
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("the delivered message reads back");
        assert!(
            !runtime
                .message_exists(&uuid::Uuid::new_v4().to_string())
                .await
                .expect("lookup")
        );
        runtime.stop().await.expect("stop");
    }

    /// OpenCode 1 runs the model again when an older accepted message id is sent after a later
    /// message, so a delivery OpenCode already has is never sent again. Set the
    /// `BIBCODE_OPENCODE_V1_*` variables above and `BIBCODE_OPENCODE_MOCK_REQUESTS`, the scripted
    /// model's request log, whose agent calls are counted.
    #[tokio::test]
    #[ignore = "needs a live OpenCode 1 server and the scripted model's request log"]
    async fn live_opencode_1_resent_delivery_runs_the_model_once() {
        let var = |name: &str| std::env::var(name).unwrap_or_else(|_| panic!("{name} is not set"));
        let log = var("BIBCODE_OPENCODE_MOCK_REQUESTS");
        // Agent calls (those offering tools) whose newest user message names `marker`.
        let calls = |marker: &str| {
            std::fs::read_to_string(&log)
                .unwrap_or_default()
                .lines()
                .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
                .filter(|request| request.get("tools").is_some_and(|tools| !tools.is_null()))
                .filter(|request| {
                    request["messages"]
                        .as_array()
                        .and_then(|messages| messages.iter().rev().find(|m| m["role"] == "user"))
                        .is_some_and(|user| user.to_string().contains(marker))
                })
                .count()
        };
        let runtime =
            super::OpenCodeSessionRuntime::new_with_options_reconciliation_revision_and_agent_activity(
                &var("BIBCODE_OPENCODE_V1_LIVE"),
                "live-thread",
                "/tmp",
                Some(&var("BIBCODE_OPENCODE_V1_MODEL")),
                Some(&var("BIBCODE_OPENCODE_V1_PASSWORD")),
                None,
                0,
                false,
            )
            .expect("runtime");
        runtime.start().await.expect("session starts");
        let first = uuid::Uuid::new_v4().to_string();
        let second = uuid::Uuid::new_v4().to_string();
        let settle = || tokio::time::sleep(std::time::Duration::from_secs(4));
        runtime
            .send_turn(
                Some(&format!("SAY_HELLO {first}")),
                Vec::new(),
                Some(&first),
            )
            .await
            .expect("the first message is accepted");
        settle().await;
        runtime
            .send_turn(
                Some(&format!("SAY_HELLO {second}")),
                Vec::new(),
                Some(&second),
            )
            .await
            .expect("the second message is accepted");
        settle().await;
        assert_eq!((calls(&first), calls(&second)), (1, 1));

        let resent = runtime
            .send_turn(
                Some(&format!("SAY_HELLO {first}")),
                Vec::new(),
                Some(&first),
            )
            .await;
        settle().await;
        assert_eq!(
            (calls(&first), calls(&second)),
            (1, 1),
            "the model ran again for a resent message: {resent:?}"
        );
        assert!(
            matches!(resent, Err(super::OpenCodeRuntimeError::AlreadyDelivered)),
            "{resent:?}"
        );
        runtime.stop().await.expect("stop");
    }

    /// A delivery sent before BiBCode derived `msg_` ids carried the raw key as its OpenCode 1
    /// message id (accepted before 1.18). Reconciliation finds it under either form, so it is not
    /// sent again; OpenCode 1.18 and later refuse a raw id (HTTP 400), which means no such
    /// message exists there.
    #[tokio::test]
    async fn reconciliation_finds_a_delivery_under_its_legacy_raw_id() {
        const LEGACY: &str = "e310d932-acde-44f5-aa48-2a07b9c93343";
        const REFUSED: &str = "3f0c2a5e-0000-4000-8000-000000000001";
        const ABSENT: &str = "3f0c2a5e-0000-4000-8000-000000000002";
        async fn message(
            Path((_session_id, message_id)): Path<(String, String)>,
        ) -> impl IntoResponse {
            if message_id == LEGACY {
                return Json(json!({
                    "info": { "id": LEGACY, "sessionID": "session-1", "role": "user" },
                    "parts": []
                }))
                .into_response();
            }
            if message_id == REFUSED {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "name": "BadRequest", "data": { "kind": "Params" } })),
                )
                    .into_response();
            }
            StatusCode::NOT_FOUND.into_response()
        }

        let app = Router::new().route("/session/{session_id}/message/{message_id}", get(message));
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let address = listener.local_addr().expect("address");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve");
        });
        let runtime = super::OpenCodeSessionRuntime::new(
            &format!("http://{address}"),
            "unit-thread",
            "/tmp/unit",
            None,
        );
        *runtime.inner.session_id.lock().await = Some("session-1".to_owned());

        assert!(runtime.message_exists(LEGACY).await.expect("lookup"));
        assert!(!runtime.message_exists(REFUSED).await.expect("lookup"));
        assert!(!runtime.message_exists(ABSENT).await.expect("lookup"));
        server.abort();
    }

    #[tokio::test]
    async fn exact_message_readback_distinguishes_found_absent_and_unavailable() {
        async fn message(
            Path((_session_id, message_id)): Path<(String, String)>,
        ) -> impl IntoResponse {
            match message_id.as_str() {
                "msg_deliveryfound" => Json(json!({
                    "info": {
                        "id": "msg_deliveryfound",
                        "sessionID": "session-1",
                        "role": "user"
                    },
                    "parts": []
                }))
                .into_response(),
                "msg_deliveryabsent" | "delivery-absent" => StatusCode::NOT_FOUND.into_response(),
                "msg_deliverymalformed" => Json(json!({})).into_response(),
                "msg_deliveryassistant" => Json(json!({
                    "info": {
                        "id": "msg_deliveryassistant",
                        "sessionID": "session-1",
                        "role": "assistant"
                    },
                    "parts": []
                }))
                .into_response(),
                "msg_deliverysystem" => Json(json!({
                    "info": {
                        "id": "msg_deliverysystem",
                        "sessionID": "session-1",
                        "role": "system"
                    },
                    "parts": []
                }))
                .into_response(),
                "msg_deliverymissingrole" => Json(json!({
                    "info": {
                        "id": "msg_deliverymissingrole",
                        "sessionID": "session-1"
                    },
                    "parts": []
                }))
                .into_response(),
                "msg_deliverynonstringrole" => Json(json!({
                    "info": {
                        "id": "msg_deliverynonstringrole",
                        "sessionID": "session-1",
                        "role": 7
                    },
                    "parts": []
                }))
                .into_response(),
                _ => StatusCode::BAD_GATEWAY.into_response(),
            }
        }

        let app = Router::new().route("/session/{session_id}/message/{message_id}", get(message));
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let address = listener.local_addr().expect("address");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve");
        });
        let runtime = super::OpenCodeSessionRuntime::new(
            &format!("http://{address}"),
            "unit-thread",
            "/tmp/unit",
            None,
        );
        *runtime.inner.session_id.lock().await = Some("session-1".to_owned());

        assert!(runtime.message_exists("delivery-found").await.unwrap());
        assert!(!runtime.message_exists("delivery-absent").await.unwrap());
        assert!(runtime.message_exists("delivery-malformed").await.is_err());
        for message_id in [
            "delivery-assistant",
            "delivery-system",
            "delivery-missing-role",
            "delivery-non-string-role",
        ] {
            assert!(
                runtime.message_exists(message_id).await.is_err(),
                "{message_id} must not reconcile as the durable user message"
            );
        }
        assert!(
            runtime
                .message_exists("delivery-unavailable")
                .await
                .is_err()
        );
        server.abort();
    }

    async fn assert_no_queued_event(runtime: &super::OpenCodeSessionRuntime) {
        assert!(matches!(
            runtime.inner.events_rx.lock().await.try_recv(),
            Err(tokio::sync::mpsc::error::TryRecvError::Empty)
        ));
    }

    async fn next_activity_event(
        runtime: &super::OpenCodeSessionRuntime,
    ) -> super::OpenCodeRuntimeEvent {
        loop {
            let event = runtime.next_event().await.expect("runtime event");
            if !event.activity.is_empty() {
                return event;
            }
        }
    }

    /// `session.exited` is the runtime's last event. A reconciliation still running when the
    /// event stream ends (as a crashed opencode server's does) must not publish after it: its
    /// snapshot would call the exited session live.
    #[tokio::test(start_paused = true)]
    async fn no_activity_follows_session_exited() {
        let runtime = runtime_with_verified_child(super::EndpointSupport::Unsupported).await;
        while runtime.inner.events_rx.lock().await.try_recv().is_ok() {}
        let generation = runtime.inner.activity.lock().await.generation;
        runtime
            .emit(
                "session.exited",
                None,
                None,
                json!({ "reason": "OpenCode closed its event stream." }),
            )
            .await;
        runtime
            .emit_reconciliation_activity(
                vec![super::ProviderActivityMutation::SetSectionHealth {
                    section: super::ActivitySection::BackgroundTasks,
                    health: super::ActivitySectionHealth::unsupported(),
                }],
                generation,
            )
            .await;
        runtime.emit("runtime.error", None, None, json!({})).await;
        let exited = runtime
            .inner
            .events_rx
            .lock()
            .await
            .try_recv()
            .expect("session exited event");
        assert_eq!(exited.event_type, "session.exited");
        assert_no_queued_event(&runtime).await;
    }

    #[tokio::test(start_paused = true)]
    async fn lone_child_snapshot_flushes_at_coalescing_boundary_when_history_is_unsupported() {
        let runtime = runtime_with_verified_child(super::EndpointSupport::Unsupported).await;
        runtime
            .handle_sse_event(
                "root",
                json!({
                    "id": "child-snapshot",
                    "type": "message.part.updated",
                    "properties": {
                        "sessionID": "child",
                        "part": {
                            "id": "part",
                            "sessionID": "child",
                            "messageID": "message",
                            "type": "text",
                            "text": "lone snapshot"
                        }
                    }
                }),
            )
            .await;

        tokio::task::yield_now().await;
        tokio::time::advance(std::time::Duration::from_millis(99)).await;
        assert_no_queued_event(&runtime).await;
        tokio::time::advance(std::time::Duration::from_millis(1)).await;
        tokio::task::yield_now().await;

        let event = runtime
            .inner
            .events_rx
            .lock()
            .await
            .try_recv()
            .expect("coalesced snapshot activity");
        assert_eq!(event.event_type, "activity.native");
        assert!(event.native_event_id.is_some());
        assert!(matches!(
            event.activity.as_slice(),
            [crate::activity::ProviderActivityMutation::AppendEntry(entry)]
                if entry.detail.as_deref() == Some("lone snapshot")
        ));
    }

    #[tokio::test(start_paused = true)]
    async fn lone_child_delta_flushes_when_history_is_transiently_unavailable() {
        let runtime = runtime_with_verified_child(super::EndpointSupport::Unknown).await;
        runtime
            .handle_sse_event(
                "root",
                json!({
                    "id": "child-delta",
                    "type": "message.part.delta",
                    "properties": {
                        "sessionID": "child",
                        "messageID": "message",
                        "partID": "part",
                        "field": "text",
                        "delta": "lone delta"
                    }
                }),
            )
            .await;

        tokio::task::yield_now().await;
        tokio::time::advance(std::time::Duration::from_millis(100)).await;
        tokio::task::yield_now().await;

        let event = runtime
            .inner
            .events_rx
            .lock()
            .await
            .try_recv()
            .expect("coalesced delta activity");
        assert!(matches!(
            event.activity.as_slice(),
            [crate::activity::ProviderActivityMutation::AppendEntry(entry)]
                if entry.detail.as_deref() == Some("lone delta")
        ));
    }

    #[tokio::test(start_paused = true)]
    async fn empty_history_does_not_strand_lone_child_text() {
        let runtime = runtime_with_verified_child(super::EndpointSupport::Supported).await;
        runtime
            .inner
            .activity
            .lock()
            .await
            .tracker
            .as_mut()
            .expect("activity tracker")
            .handle_history("child", &json!([]));
        runtime
            .handle_sse_event(
                "root",
                json!({
                    "id": "child-delta-empty-history",
                    "type": "message.part.delta",
                    "properties": {
                        "sessionID": "child",
                        "messageID": "message",
                        "partID": "part",
                        "field": "text",
                        "delta": "after empty history"
                    }
                }),
            )
            .await;

        tokio::task::yield_now().await;
        tokio::time::advance(std::time::Duration::from_millis(100)).await;
        tokio::task::yield_now().await;
        assert!(runtime.inner.events_rx.lock().await.try_recv().is_ok());
    }

    #[tokio::test(start_paused = true)]
    async fn rescheduled_child_text_flush_emits_one_batch_from_latest_generation() {
        let runtime = runtime_with_verified_child(super::EndpointSupport::Unsupported).await;
        for (id, delta) in [("first", "first "), ("second", "second")] {
            runtime
                .handle_sse_event(
                    "root",
                    json!({
                        "id": id,
                        "type": "message.part.delta",
                        "properties": {
                            "sessionID": "child",
                            "messageID": "message",
                            "partID": "part",
                            "field": "text",
                            "delta": delta
                        }
                    }),
                )
                .await;
            tokio::task::yield_now().await;
            if id == "first" {
                tokio::time::advance(std::time::Duration::from_millis(50)).await;
            }
        }

        tokio::time::advance(std::time::Duration::from_millis(99)).await;
        assert_no_queued_event(&runtime).await;
        tokio::time::advance(std::time::Duration::from_millis(1)).await;
        tokio::task::yield_now().await;
        let event = runtime
            .inner
            .events_rx
            .lock()
            .await
            .try_recv()
            .expect("latest generation flush");
        assert_eq!(event.activity.len(), 2);
        tokio::time::advance(std::time::Duration::from_millis(100)).await;
        tokio::task::yield_now().await;
        assert_no_queued_event(&runtime).await;
    }

    #[tokio::test(start_paused = true)]
    async fn root_reset_and_stop_cancel_pending_child_text_flushes() {
        let reset_runtime = runtime_with_verified_child(super::EndpointSupport::Unsupported).await;
        reset_runtime
            .handle_sse_event(
                "root",
                json!({
                    "id": "before-reset",
                    "type": "message.part.delta",
                    "properties": {
                        "sessionID": "child",
                        "messageID": "message",
                        "partID": "part",
                        "field": "text",
                        "delta": "must not escape reset"
                    }
                }),
            )
            .await;
        tokio::task::yield_now().await;
        reset_runtime.reset_activity_root("replacement-root").await;
        tokio::time::advance(std::time::Duration::from_millis(100)).await;
        tokio::task::yield_now().await;
        assert_no_queued_event(&reset_runtime).await;

        let stop_runtime = runtime_with_verified_child(super::EndpointSupport::Unsupported).await;
        stop_runtime
            .handle_sse_event(
                "root",
                json!({
                    "id": "before-stop",
                    "type": "message.part.delta",
                    "properties": {
                        "sessionID": "child",
                        "messageID": "message",
                        "partID": "part",
                        "field": "text",
                        "delta": "must not escape stop"
                    }
                }),
            )
            .await;
        tokio::task::yield_now().await;
        stop_runtime.stop().await.expect("stop");
        let stopped = stop_runtime
            .inner
            .events_rx
            .lock()
            .await
            .try_recv()
            .expect("session exited event");
        assert_eq!(stopped.event_type, "session.exited");
        tokio::time::advance(std::time::Duration::from_millis(100)).await;
        tokio::task::yield_now().await;
        assert_no_queued_event(&stop_runtime).await;
    }

    #[tokio::test(start_paused = true)]
    async fn disabling_activity_cancels_pending_child_text_flush() {
        let runtime = runtime_with_verified_child(super::EndpointSupport::Unsupported).await;
        runtime
            .handle_sse_event(
                "root",
                json!({
                    "id": "before-disable",
                    "type": "message.part.delta",
                    "properties": {
                        "sessionID": "child",
                        "messageID": "message",
                        "partID": "part",
                        "field": "text",
                        "delta": "must not escape disabled activity"
                    }
                }),
            )
            .await;
        tokio::task::yield_now().await;

        runtime.set_agent_activity_enabled(false).await;
        tokio::time::advance(std::time::Duration::from_millis(100)).await;
        tokio::task::yield_now().await;

        assert_no_queued_event(&runtime).await;
    }

    #[tokio::test(start_paused = true)]
    async fn owner_drop_releases_pending_child_text_flush_task() {
        let runtime = runtime_with_verified_child(super::EndpointSupport::Unsupported).await;
        runtime
            .handle_sse_event(
                "root",
                json!({
                    "id": "before-owner-drop",
                    "type": "message.part.delta",
                    "properties": {
                        "sessionID": "child",
                        "messageID": "message",
                        "partID": "part",
                        "field": "text",
                        "delta": "must not retain owner"
                    }
                }),
            )
            .await;
        tokio::task::yield_now().await;
        let owner = std::sync::Arc::downgrade(&runtime.inner);
        drop(runtime);
        tokio::task::yield_now().await;
        assert!(owner.upgrade().is_none());
        tokio::time::advance(std::time::Duration::from_millis(100)).await;
        tokio::task::yield_now().await;
        assert!(owner.upgrade().is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn owner_drop_after_timer_wake_cancels_blocked_flush_without_late_event() {
        let runtime = runtime_with_verified_child(super::EndpointSupport::Unsupported).await;
        runtime
            .handle_sse_event(
                "root",
                json!({
                    "id": "after-wake-owner-drop",
                    "type": "message.part.delta",
                    "properties": {
                        "sessionID": "child",
                        "messageID": "message",
                        "partID": "part",
                        "field": "text",
                        "delta": "must not emit after owner drop"
                    }
                }),
            )
            .await;
        tokio::task::yield_now().await;

        let gate_acquired = std::sync::Arc::new(tokio::sync::Notify::new());
        let release_gate = std::sync::Arc::new(tokio::sync::Notify::new());
        let blocker_runtime = std::sync::Arc::downgrade(&runtime.inner);
        let blocker_gate_acquired = gate_acquired.clone();
        let blocker_release_gate = release_gate.clone();
        let blocker = tokio::spawn(async move {
            let inner = blocker_runtime
                .upgrade()
                .expect("runtime before owner drop");
            let _flush_gate = inner.activity_flush_gate.lock().await;
            blocker_gate_acquired.notify_one();
            blocker_release_gate.notified().await;
        });
        gate_acquired.notified().await;

        tokio::time::advance(std::time::Duration::from_millis(100)).await;
        for _ in 0..10 {
            if std::sync::Arc::strong_count(&runtime.inner) >= 3 {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert_eq!(
            std::sync::Arc::strong_count(&runtime.inner),
            3,
            "external owner, gate blocker, and awakened flush task must each retain the runtime"
        );

        let (_replacement_tx, replacement_rx) = tokio::sync::mpsc::unbounded_channel();
        let mut late_events = {
            let mut events = runtime.inner.events_rx.lock().await;
            std::mem::replace(&mut *events, replacement_rx)
        };
        let runtime_weak = std::sync::Arc::downgrade(&runtime.inner);
        drop(runtime);
        release_gate.notify_one();
        blocker.await.expect("gate blocker");
        for _ in 0..10 {
            tokio::task::yield_now().await;
        }

        let late_event = late_events.try_recv();
        assert!(
            matches!(
                late_event,
                Err(tokio::sync::mpsc::error::TryRecvError::Empty
                    | tokio::sync::mpsc::error::TryRecvError::Disconnected)
            ),
            "late event after owner drop: {late_event:?}"
        );
        assert!(
            runtime_weak.upgrade().is_none(),
            "awakened flush task must release the runtime after external-owner loss"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn dropping_one_external_clone_keeps_pending_text_for_the_remaining_owner() {
        let runtime = runtime_with_verified_child(super::EndpointSupport::Unsupported).await;
        let remaining_owner = runtime.clone();
        runtime
            .handle_sse_event(
                "root",
                json!({
                    "id": "drop-one-owner",
                    "type": "message.part.delta",
                    "properties": {
                        "sessionID": "child",
                        "messageID": "message",
                        "partID": "part",
                        "field": "text",
                        "delta": "remaining owner receives this"
                    }
                }),
            )
            .await;
        tokio::task::yield_now().await;
        drop(runtime);
        tokio::time::advance(std::time::Duration::from_millis(100)).await;
        tokio::task::yield_now().await;

        let event = remaining_owner
            .inner
            .events_rx
            .lock()
            .await
            .try_recv()
            .expect("remaining external owner activity");
        assert!(matches!(
            event.activity.as_slice(),
            [crate::activity::ProviderActivityMutation::AppendEntry(entry)]
                if entry.detail.as_deref() == Some("remaining owner receives this")
        ));
    }

    #[tokio::test]
    async fn conflicting_and_missing_session_ids_cannot_mutate_root_state() {
        let runtime = runtime_with_verified_child(super::EndpointSupport::Unsupported).await;
        let turn_id = runtime.begin_turn().await;
        assert_eq!(
            runtime
                .inner
                .events_rx
                .lock()
                .await
                .try_recv()
                .expect("turn started")
                .turn_id
                .as_deref(),
            Some(turn_id.as_str())
        );

        for event in [
            json!({
                "type": "message.updated",
                "properties": {
                    "sessionID": "root",
                    "info": {
                        "id": "conflicting-child-message",
                        "sessionID": "child",
                        "role": "assistant"
                    }
                }
            }),
            json!({
                "type": "message.updated",
                "properties": {
                    "sessionID": "root",
                    "info": {
                        "id": "conflicting-foreign-message",
                        "sessionID": "foreign",
                        "role": "assistant"
                    }
                }
            }),
            json!({
                "type": "question.asked",
                "properties": {
                    "requestID": "sessionless-question",
                    "questions": [{ "header": "Choice", "question": "Continue?" }]
                }
            }),
            json!({
                "type": "permission.asked",
                "properties": {
                    "requestID": "sessionless-permission",
                    "permission": "bash"
                }
            }),
            json!({
                "type": "session.status",
                "properties": { "status": { "type": "idle" } }
            }),
        ] {
            runtime.handle_sse_event("root", event).await;
        }

        assert!(runtime.inner.assistant_message_ids.lock().await.is_empty());
        assert!(runtime.inner.pending_questions.lock().await.is_empty());
        assert!(runtime.inner.pending_permissions.lock().await.is_empty());
        assert_eq!(
            runtime.inner.active_turn_id.lock().await.as_deref(),
            Some(turn_id.as_str())
        );
        assert_no_queued_event(&runtime).await;
    }

    #[test]
    fn permission_rules_match_runtime_mode() {
        assert_eq!(
            super::build_permission_rules("full-access"),
            vec![json!({ "permission": "*", "pattern": "*", "action": "allow" })]
        );
        let approval = super::build_permission_rules("approval-required");
        assert!(approval.contains(&json!({
            "permission": "bash",
            "pattern": "*",
            "action": "ask"
        })));
        assert!(approval.contains(&json!({
            "permission": "question",
            "pattern": "*",
            "action": "allow"
        })));
    }

    #[test]
    fn reconciliation_identity_reuses_only_without_an_intervening_activity_emission() {
        let stale = super::reconciliation_scope_mutations(
            crate::activity::ActivityCapabilities::none(),
            crate::activity::ActivityObservationState::Stale,
        );
        let ordinary = super::reconciliation_scope_mutations(
            crate::activity::ActivityCapabilities::none(),
            crate::activity::ActivityObservationState::Live,
        );
        let mut identity = super::ReconciliationIdentityState::new("identity-thread", 7);

        let first = identity.reconciliation_occurrence(&stale);
        assert_eq!(
            first,
            identity.reconciliation_occurrence(&stale),
            "a consecutive transport retry reuses its native occurrence"
        );

        identity.observe_activity(&ordinary);
        assert_ne!(
            first,
            identity.reconciliation_occurrence(&stale),
            "ordinary activity is a causal barrier even when the retry mutations are identical"
        );
    }

    #[test]
    fn retained_continuation_merges_one_queued_force_history_hint_without_losing_it() {
        let mut continuation = super::ReconciliationHint {
            immediate: false,
            force_history: false,
            dirty_session_ids: std::collections::HashSet::from(["a".to_owned()]),
        };
        let queued = super::ReconciliationHint {
            immediate: true,
            force_history: true,
            dirty_session_ids: std::collections::HashSet::from(["z".to_owned()]),
        };

        super::merge_one_pending_reconciliation_hint(&mut continuation, Some(queued));

        assert!(continuation.immediate);
        assert!(continuation.force_history);
        assert!(
            continuation.dirty_session_ids.is_empty(),
            "force-history must dominate both retained and queued dirty hints"
        );
    }

    #[tokio::test]
    async fn retained_text_continuation_cannot_starve_a_queued_dirty_reconciliation() {
        type Histories = Arc<Mutex<HashMap<String, serde_json::Value>>>;

        async fn children(Path(session_id): Path<String>) -> Json<serde_json::Value> {
            if session_id == "root" {
                Json(json!([
                    {
                        "id": "a",
                        "parentID": "root",
                        "title": "A",
                        "time": { "created": 1 }
                    },
                    {
                        "id": "z",
                        "parentID": "root",
                        "title": "Z",
                        "time": { "created": 1 }
                    }
                ]))
            } else {
                Json(json!([]))
            }
        }

        async fn statuses() -> Json<serde_json::Value> {
            Json(json!({}))
        }

        async fn messages(
            Path(session_id): Path<String>,
            State(histories): State<Histories>,
        ) -> Json<serde_json::Value> {
            Json(
                histories
                    .lock()
                    .await
                    .get(&session_id)
                    .cloned()
                    .unwrap_or_else(|| json!([])),
            )
        }

        let histories: Histories = Arc::new(Mutex::new(HashMap::from([
            ("a".to_owned(), json!([])),
            ("z".to_owned(), json!([])),
        ])));
        let app = Router::new()
            .route("/session/{session_id}/children", get(children))
            .route("/session/status", get(statuses))
            .route("/session/{session_id}/message", get(messages))
            .with_state(histories.clone());
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let address = listener.local_addr().expect("address");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve");
        });
        let runtime = super::OpenCodeSessionRuntime::new(
            &format!("http://{address}"),
            "queued-reconciliation",
            "/tmp/unit",
            None,
        );
        *runtime.inner.session_id.lock().await = Some("root".to_owned());
        runtime.reset_activity_root("root").await;
        runtime.request_reconciliation(true, None, true).await;
        let initial = next_activity_event(&runtime).await;
        assert!(initial.activity.iter().any(|mutation| matches!(
            mutation,
            crate::activity::ProviderActivityMutation::UpsertActor(actor)
                if actor.id == "opencode:session:z"
        )));

        {
            let mut activity = runtime.inner.activity.lock().await;
            let tracker = activity.tracker.as_mut().expect("tracker");
            tracker.handle_event(&json!({
                "id": "a-message",
                "type": "message.updated",
                "properties": {
                    "sessionID": "a",
                    "info": {
                        "id": "a-assistant",
                        "sessionID": "a",
                        "role": "assistant"
                    }
                }
            }));
            for index in 0..256 {
                let output = tracker.handle_event_at(
                    &json!({
                        "id": format!("a-delta-{index}"),
                        "type": "message.part.delta",
                        "properties": {
                            "sessionID": "a",
                            "messageID": "a-assistant",
                            "partID": "a-text",
                            "field": "text",
                            "delta": format!("a-{index}")
                        }
                    }),
                    1,
                );
                assert!(output.mutations.is_empty());
            }
        }
        histories.lock().await.insert(
            "z".to_owned(),
            json!([{
                "info": {
                    "id": "z-assistant",
                    "sessionID": "z",
                    "role": "assistant",
                    "time": { "created": 2 }
                },
                "parts": [{
                    "id": "z-text",
                    "sessionID": "z",
                    "messageID": "z-assistant",
                    "type": "text",
                    "text": "queued z history",
                    "time": { "end": 3 }
                }]
            }]),
        );

        runtime.request_reconciliation(true, Some("a"), false).await;
        let first_continuation = next_activity_event(&runtime).await;
        assert_eq!(
            first_continuation
                .activity
                .iter()
                .filter(|mutation| matches!(
                    mutation,
                    crate::activity::ProviderActivityMutation::AppendEntry(_)
                ))
                .count(),
            4
        );
        runtime.request_reconciliation(true, Some("z"), false).await;

        let mut recovered_z = false;
        for _ in 0..3 {
            let event = next_activity_event(&runtime).await;
            assert!(event.activity.len() <= 256);
            recovered_z |= event.activity.iter().any(|mutation| {
                matches!(
                    mutation,
                    crate::activity::ProviderActivityMutation::AppendEntry(entry)
                        if entry.detail.as_deref() == Some("queued z history")
                )
            });
            if recovered_z {
                break;
            }
        }
        assert!(
            recovered_z,
            "sustained retained-text continuation must yield to queued z reconciliation"
        );

        runtime.stop().await.expect("stop");
        server.abort();
    }

    #[tokio::test]
    async fn unit_runtime_events_cover_constructor_collection_and_sse_fallbacks() {
        let runtime = super::OpenCodeSessionRuntime::new(
            "http://127.0.0.1:1/",
            "unit-thread",
            "/tmp/unit",
            Some("openai/gpt-5"),
        );
        let password_runtime = super::OpenCodeSessionRuntime::new_with_password(
            "http://127.0.0.1:1",
            "password-thread",
            "/tmp/unit",
            None,
            Some("secret"),
        )
        .unwrap();
        assert!(
            password_runtime
                .request_url("/event")
                .unwrap()
                .contains("directory=")
        );
        let invalid = super::OpenCodeSessionRuntime::new(
            "not a valid base",
            "invalid-thread",
            "/tmp/unit",
            None,
        );
        assert!(invalid.request_url("/event").is_err());

        runtime
            .handle_sse_event(
                "session-1",
                json!({"type":"message.updated","properties":{"sessionID":"other"}}),
            )
            .await;
        runtime
            .handle_sse_event(
                "session-1",
                json!({"type":"message.updated","properties":{}}),
            )
            .await;
        let turn_id = runtime.begin_turn().await;
        runtime.handle_sse_event("session-1", json!({"type":"message.updated","properties":{"info":{"sessionID":"session-1","role":"assistant","id":"assistant-1"}}})).await;
        runtime.handle_sse_event("session-1", json!({"type":"message.part.updated","properties":{"part":{"sessionID":"session-1","type":"tool","messageID":"assistant-1"}}})).await;
        runtime.handle_sse_event("session-1", json!({"type":"message.part.updated","properties":{"part":{"sessionID":"session-1","type":"text","messageID":"assistant-1","text":"hello"}}})).await;
        runtime.handle_sse_event("session-1", json!({"type":"question.asked","properties":{"sessionID":"session-1","questions":[{"header":"Choice","question":"Continue?"}]}})).await;
        runtime.handle_sse_event("session-1", json!({"type":"permission.asked","properties":{"sessionID":"session-1","permission":"bash","patterns":["git status"]}})).await;
        runtime.handle_sse_event("session-1", json!({"type":"session.status","properties":{"sessionID":"session-1","status":{"type":"idle"}}})).await;
        runtime
            .handle_sse_event(
                "session-1",
                json!({"type":"session.error","properties":{"sessionID":"session-1"}}),
            )
            .await;

        let events = runtime.collect_events(5).await;
        assert_eq!(events[0].event_type, "turn.started");
        assert_eq!(events[0].turn_id.as_deref(), Some(turn_id.as_str()));
        assert_eq!(events[1].event_type, "content.delta");
        assert_eq!(events[2].event_type, "user-input.requested");
        assert_eq!(events[3].event_type, "request.opened");
        assert_eq!(events[4].event_type, "turn.completed");

        // An ask answered elsewhere (the OpenCode terminal) is resolved; one not shown yet is
        // remembered so a recovery read does not show it.
        runtime.handle_sse_event("session-1", json!({"type":"permission.asked","properties":{"sessionID":"session-1","id":"per_elsewhere","permission":"bash"}})).await;
        runtime.handle_sse_event("session-1", json!({"type":"permission.replied","properties":{"sessionID":"session-1","requestID":"per_elsewhere","reply":"once"}})).await;
        runtime.handle_sse_event("session-1", json!({"type":"question.replied","properties":{"sessionID":"session-1","requestID":"que_unrouted"}})).await;
        // The earlier error outside a turn is still queued ahead of them.
        let events = runtime
            .collect_events(3)
            .await
            .into_iter()
            .filter(|event| event.event_type != "runtime.error")
            .collect::<Vec<_>>();
        assert_eq!(events[0].event_type, "request.opened");
        assert_eq!(events[1].event_type, "request.resolved");
        assert_eq!(events[1].request_id.as_deref(), Some("per_elsewhere"));
        assert!(
            runtime
                .inner
                .v2
                .lock()
                .await
                .v1_settled
                .contains("que_unrouted")
        );
    }
}

#[cfg(test)]
mod code_review_auto_decline_tests {
    use std::sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    };

    use axum::{
        Json, Router,
        extract::Path,
        http::StatusCode,
        response::{
            IntoResponse,
            sse::{Event, Sse},
        },
        routing::{delete, get, post},
    };
    use serde_json::{Value, json};
    use tokio::{
        net::TcpListener,
        sync::{Mutex, mpsc},
        time::{Duration, timeout},
    };
    use tokio_stream::wrappers::UnboundedReceiverStream;

    use super::*;

    fn review_runtime(base_url: &str, v2: bool) -> OpenCodeSessionRuntime {
        let runtime =
            OpenCodeSessionRuntime::new(base_url, "opencode-review-thread", "/tmp/review", None);
        if v2 {
            runtime.use_v2_api();
        }
        runtime.set_code_review(true);
        runtime
    }

    async fn collect_until(
        runtime: &OpenCodeSessionRuntime,
        mut done: impl FnMut(&[OpenCodeRuntimeEvent]) -> bool,
    ) -> Vec<OpenCodeRuntimeEvent> {
        let mut events = Vec::new();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while !done(&events) {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            let event = timeout(remaining, runtime.next_event())
                .await
                .expect("timed out waiting for expected runtime event")
                .expect("runtime event stream closed");
            events.push(event);
        }
        events
    }

    #[tokio::test]
    async fn code_review_v1_auto_declines_live_recovered_and_retry_listed_asks() {
        #[derive(Default)]
        struct ServerState {
            permissions_calls: AtomicUsize,
            empty_initial_then_retry: AtomicBool,
            permission_replies: Mutex<Vec<(String, Value)>>,
            question_rejects: Mutex<Vec<String>>,
            sse_tx: Mutex<Option<mpsc::UnboundedSender<Value>>>,
        }

        let state = Arc::new(ServerState::default());
        let app = Router::new()
            .route(
                "/session/{session_id}",
                get(|Path(id): Path<String>| async move { Json(json!({ "id": id })) }),
            )
            .route(
                "/permission",
                get({
                    let state = state.clone();
                    move || {
                        let state = state.clone();
                        async move {
                            let n = state.permissions_calls.fetch_add(1, Ordering::SeqCst);
                            if !state.empty_initial_then_retry.load(Ordering::SeqCst) {
                                if n == 0 {
                                    Json(json!([{
                                        "id": "per_rec_1",
                                        "sessionID": "ses-v1",
                                        "permission": "bash",
                                        "patterns": ["git status"]
                                    }]))
                                    .into_response()
                                } else {
                                    Json(json!([])).into_response()
                                }
                            } else if n == 0 {
                                Json(json!([])).into_response()
                            } else if n == 1 {
                                StatusCode::INTERNAL_SERVER_ERROR.into_response()
                            } else {
                                Json(json!([{
                                    "id": "per_retry_1",
                                    "sessionID": "ses-v1",
                                    "permission": "edit",
                                    "patterns": ["a.rs"]
                                }]))
                                .into_response()
                            }
                        }
                    }
                }),
            )
            .route(
                "/question",
                get(|| async {
                    Json(json!([{
                        "id": "que_rec_1",
                        "sessionID": "ses-v1",
                        "questions": [{ "header": "Q", "question": "Proceed?" }]
                    }]))
                }),
            )
            .route(
                "/permission/{id}/reply",
                post({
                    let state = state.clone();
                    move |Path(id): Path<String>, Json(body): Json<Value>| {
                        let state = state.clone();
                        async move {
                            state.permission_replies.lock().await.push((id, body));
                            StatusCode::OK
                        }
                    }
                }),
            )
            .route(
                "/question/{id}/reject",
                post({
                    let state = state.clone();
                    move |Path(id): Path<String>| {
                        let state = state.clone();
                        async move {
                            state.question_rejects.lock().await.push(id);
                            StatusCode::OK
                        }
                    }
                }),
            )
            .route(
                "/event",
                get({
                    let state = state.clone();
                    move || {
                        let state = state.clone();
                        async move {
                            let (tx, rx) = mpsc::unbounded_channel();
                            let _ = tx.send(json!({
                                "type": "server.connected",
                                "properties": {}
                            }));
                            *state.sse_tx.lock().await = Some(tx);
                            let stream = futures_util::StreamExt::map(
                                UnboundedReceiverStream::new(rx),
                                |event| {
                                    Ok::<Event, std::convert::Infallible>(
                                        Event::default().data(event.to_string()),
                                    )
                                },
                            );
                            Sse::new(stream)
                        }
                    }
                }),
            )
            .with_state(state.clone());

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let address = listener.local_addr().expect("addr");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve");
        });

        // Part 1: recovered V1 asks + live V1 asks + duplicate delivery dedupe.
        let runtime = review_runtime(&format!("http://{address}"), false);
        runtime.configure_runtime_mode("full-access").await;
        runtime.resume("ses-v1").await.expect("resume");

        let recovered_events = collect_until(&runtime, |events| {
            events.iter().any(|event| {
                event.event_type == "request.resolved"
                    && event.request_id.as_deref() == Some("per_rec_1")
            }) && events.iter().any(|event| {
                event.event_type == "user-input.resolved"
                    && event.request_id.as_deref() == Some("que_rec_1")
            }) && events
                .iter()
                .any(|event| event.event_type == "requests.recovery-read")
        })
        .await;
        assert!(
            !recovered_events.iter().any(|event| matches!(
                event.event_type.as_str(),
                "request.opened" | "user-input.requested"
            )),
            "code_review resume must not emit pending cards: {recovered_events:#?}"
        );

        let sse_tx = state.sse_tx.lock().await.clone().expect("live sse sender");
        for event in [
            json!({
                "type": "permission.asked",
                "properties": {
                    "id": "per_live_1",
                    "sessionID": "ses-v1",
                    "permission": "bash",
                    "patterns": ["rm -rf"]
                }
            }),
            json!({
                "type": "permission.asked",
                "properties": {
                    "id": "per_live_1",
                    "sessionID": "ses-v1",
                    "permission": "bash",
                    "patterns": ["rm -rf"]
                }
            }),
            json!({
                "type": "question.asked",
                "properties": {
                    "id": "que_live_1",
                    "sessionID": "ses-v1",
                    "questions": [{ "header": "Mode", "question": "Continue?" }]
                }
            }),
        ] {
            sse_tx.send(event).expect("send live sse");
        }
        let live_events = collect_until(&runtime, |events| {
            events.iter().any(|event| {
                event.event_type == "request.resolved"
                    && event.request_id.as_deref() == Some("per_live_1")
            }) && events.iter().any(|event| {
                event.event_type == "user-input.resolved"
                    && event.request_id.as_deref() == Some("que_live_1")
            })
        })
        .await;
        assert!(
            !live_events.iter().any(|event| matches!(
                event.event_type.as_str(),
                "request.opened" | "user-input.requested"
            )),
            "live code_review asks must not emit pending cards: {live_events:#?}"
        );

        let perm_replies = state.permission_replies.lock().await.clone();
        assert_eq!(
            perm_replies,
            vec![
                ("per_rec_1".to_owned(), json!({ "reply": "reject" })),
                ("per_live_1".to_owned(), json!({ "reply": "reject" })),
            ]
        );
        assert_eq!(
            state.question_rejects.lock().await.as_slice(),
            ["que_rec_1", "que_live_1"]
        );
        runtime.stop().await.expect("stop");

        // Part 2: empty initial /permission read followed by post-subscription error & retry read
        // preserves `requests.recovery-read` and still auto-declines `per_retry_1`.
        state.permissions_calls.store(0, Ordering::SeqCst);
        state.empty_initial_then_retry.store(true, Ordering::SeqCst);
        state.permission_replies.lock().await.clear();

        let runtime2 = review_runtime(&format!("http://{address}"), false);
        runtime2.configure_runtime_mode("full-access").await;
        *runtime2.inner.session_id.lock().await = Some("ses-v1".to_owned());
        let (recovered, _) = runtime2.v1_restore_pending_asks("ses-v1").await;
        assert!(recovered.is_empty());
        runtime2.v1_show_recovered_asks(recovered).await;
        let retry_events = collect_until(&runtime2, |events| {
            events.iter().any(|event| {
                event.event_type == "request.resolved"
                    && event.request_id.as_deref() == Some("per_retry_1")
            })
        })
        .await;
        assert!(
            retry_events
                .iter()
                .any(|event| event.event_type == "requests.recovery-read"),
            "initial recovery read event must be preserved: {retry_events:#?}"
        );
        assert!(
            !retry_events.iter().any(|event| matches!(
                event.event_type.as_str(),
                "request.opened" | "user-input.requested"
            )),
            "retry-read asks must not emit pending cards: {retry_events:#?}"
        );
        assert_eq!(
            state.permission_replies.lock().await.as_slice(),
            [("per_retry_1".to_owned(), json!({ "reply": "reject" }))]
        );
        server.abort();
    }

    #[tokio::test]
    async fn code_review_v2_auto_declines_live_recovered_and_unanswerable_asks() {
        #[derive(Default)]
        struct V2ServerState {
            permission_replies: Mutex<Vec<(String, String, Value)>>,
            form_deletes: Mutex<Vec<(String, String)>>,
        }

        let state = Arc::new(V2ServerState::default());
        let app = Router::new()
            .route(
                "/api/session/{session_id}/permission/{id}/reply",
                post({
                    let state = state.clone();
                    move |Path((sid, id)): Path<(String, String)>, Json(body): Json<Value>| {
                        let state = state.clone();
                        async move {
                            state.permission_replies.lock().await.push((sid, id, body));
                            StatusCode::OK
                        }
                    }
                }),
            )
            .route(
                "/api/session/{session_id}/form/{id}",
                delete({
                    let state = state.clone();
                    move |Path((sid, id)): Path<(String, String)>| {
                        let state = state.clone();
                        async move {
                            state.form_deletes.lock().await.push((sid, id));
                            StatusCode::OK
                        }
                    }
                }),
            )
            .with_state(state.clone());

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let address = listener.local_addr().expect("addr");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve");
        });

        let runtime = review_runtime(&format!("http://{address}"), true);
        runtime.configure_runtime_mode("full-access").await;
        *runtime.inner.session_id.lock().await = Some("ses-v2".to_owned());
        runtime.inner.v2.lock().await.translator = Some(v2::V2TurnTranslator::new("ses-v2"));

        // Recovered asks (permission + answerable form + unanswerable form) route via auto-decline
        // and duplicate recovery calls never re-send.
        let pending = vec![
            (
                "ses-v2".to_owned(),
                "permission",
                json!({ "id": "v2_perm_rec", "sessionID": "ses-v2", "permission": "shell" }),
            ),
            (
                "ses-v2".to_owned(),
                "form",
                json!({
                    "id": "v2_form_rec",
                    "sessionID": "ses-v2",
                    "title": "Pick",
                    "fields": [{
                        "key": "choice",
                        "type": "string",
                        "options": [{ "value": "a", "label": "A" }]
                    }]
                }),
            ),
            (
                "ses-v2".to_owned(),
                "form",
                json!({
                    "id": "v2_form_unans_rec",
                    "sessionID": "ses-v2",
                    "title": "Secret",
                    "fields": [{ "key": "secret", "type": "string" }]
                }),
            ),
        ];
        let (recovered, unanswerable) = runtime.v2_route_pending_asks(pending.clone()).await;
        assert!(recovered.is_empty(), "{recovered:#?}");
        assert!(unanswerable.is_empty(), "{unanswerable:#?}");
        let (recovered_dup, unanswerable_dup) = runtime.v2_route_pending_asks(pending).await;
        assert!(recovered_dup.is_empty());
        assert!(unanswerable_dup.is_empty());

        // Live V2 PermissionAsked, FormAsked, FormUnanswerable.
        for sse_event in [
            json!({
                "type": "permission.asked",
                "data": { "id": "v2_perm_live", "sessionID": "ses-v2", "permission": "shell" }
            }),
            json!({
                "type": "form.created",
                "data": {
                    "form": {
                        "id": "v2_form_live",
                        "sessionID": "ses-v2",
                        "title": "Confirm",
                        "fields": [{
                            "key": "choice",
                            "type": "string",
                            "options": [{ "value": "y", "label": "Yes" }]
                        }]
                    }
                }
            }),
            json!({
                "type": "form.created",
                "data": {
                    "form": {
                        "id": "v2_form_unans_live",
                        "sessionID": "ses-v2",
                        "title": "Free text",
                        "fields": [{ "key": "token", "type": "string" }]
                    }
                }
            }),
        ] {
            runtime.handle_v2_event(sse_event).await;
        }

        let events = collect_until(&runtime, |events| {
            let resolved_ids: Vec<_> = events
                .iter()
                .filter_map(|event| event.request_id.as_deref())
                .collect();
            [
                "v2_perm_rec",
                "v2_form_rec",
                "v2_form_unans_rec",
                "v2_perm_live",
                "v2_form_live",
                "v2_form_unans_live",
            ]
            .into_iter()
            .all(|id| resolved_ids.contains(&id))
        })
        .await;
        assert!(
            !events.iter().any(|event| matches!(
                event.event_type.as_str(),
                "request.opened" | "user-input.requested" | "runtime.error"
            )),
            "V2 code_review must auto-settle without cards or errors: {events:#?}"
        );

        let perms = state.permission_replies.lock().await.clone();
        assert_eq!(perms.len(), 2, "{perms:?}");
        assert!(
            perms.iter().all(|(sid, _, body)| {
                sid == "ses-v2" && body == &json!({ "decision": "reject" })
            })
        );
        let deletes = state.form_deletes.lock().await.clone();
        assert_eq!(deletes.len(), 4, "{deletes:?}");
        server.abort();
    }

    #[tokio::test]
    async fn code_review_auto_decline_retries_404_provider_settlement_and_exhaustion() {
        #[derive(Default)]
        struct RetryServerState {
            attempts: Mutex<HashMap<String, usize>>,
            interrupts: AtomicUsize,
            aborts: AtomicUsize,
        }

        let state = Arc::new(RetryServerState::default());
        let app = Router::new()
            .route(
                "/permission",
                get(|| async {
                    Json(json!([
                        { "id": "v1_404_still_listed", "sessionID": "ses-v1", "permission": "bash" }
                    ]))
                }),
            )
            .route(
                "/permission/{id}/reply",
                post({
                    let state = state.clone();
                    move |Path(id): Path<String>| {
                        let state = state.clone();
                        async move {
                            let mut attempts = state.attempts.lock().await;
                            let n = attempts.entry(id.clone()).or_default();
                            *n += 1;
                            match id.as_str() {
                                "v1_retry_ok" if *n < 3 => StatusCode::SERVICE_UNAVAILABLE,
                                "v1_retry_ok" => StatusCode::OK,
                                "v1_404" | "v1_404_still_listed" => StatusCode::NOT_FOUND,
                                _ => StatusCode::INTERNAL_SERVER_ERROR,
                            }
                        }
                    }
                }),
            )
            .route(
                "/session/{sid}/abort",
                post({
                    let state = state.clone();
                    move || {
                        let state = state.clone();
                        async move {
                            state.aborts.fetch_add(1, Ordering::SeqCst);
                            StatusCode::OK
                        }
                    }
                }),
            )
            .route(
                "/api/session/{sid}/permission/{id}/reply",
                post({
                    let state = state.clone();
                    move |Path((_, id)): Path<(String, String)>| {
                        let state = state.clone();
                        async move {
                            let mut attempts = state.attempts.lock().await;
                            let n = attempts.entry(id).or_default();
                            *n += 1;
                            StatusCode::INTERNAL_SERVER_ERROR
                        }
                    }
                }),
            )
            .route(
                "/api/session/{sid}/interrupt",
                post({
                    let state = state.clone();
                    move || {
                        let state = state.clone();
                        async move {
                            state.interrupts.fetch_add(1, Ordering::SeqCst);
                            StatusCode::OK
                        }
                    }
                }),
            )
            .with_state(state.clone());

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let address = listener.local_addr().expect("addr");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve");
        });

        // 1. V1 transient failure retries up to 3 attempts -> 2xx, and 404 settles without retries.
        let v1 = review_runtime(&format!("http://{address}"), false);
        v1.configure_runtime_mode("full-access").await;
        *v1.inner.session_id.lock().await = Some("ses-v1".to_owned());
        v1.handle_sse_event(
            "ses-v1",
            json!({
                "type": "permission.asked",
                "properties": { "id": "v1_retry_ok", "sessionID": "ses-v1", "permission": "bash" }
            }),
        )
        .await;
        v1.handle_sse_event(
            "ses-v1",
            json!({
                "type": "permission.asked",
                "properties": { "id": "v1_404", "sessionID": "ses-v1", "permission": "bash" }
            }),
        )
        .await;
        let ok_events = collect_until(&v1, |events| {
            events
                .iter()
                .any(|e| e.request_id.as_deref() == Some("v1_retry_ok"))
                && events
                    .iter()
                    .any(|e| e.request_id.as_deref() == Some("v1_404"))
        })
        .await;
        assert!(
            !ok_events.iter().any(|e| e.event_type == "runtime.error"),
            "{ok_events:#?}"
        );
        {
            let attempts = state.attempts.lock().await;
            assert_eq!(attempts.get("v1_retry_ok"), Some(&3));
            assert_eq!(attempts.get("v1_404"), Some(&1));
        }

        // 1b. A 404 for an ask STILL listed in `/permission` must NOT be recorded as settled.
        v1.handle_sse_event(
            "ses-v1",
            json!({
                "type": "permission.asked",
                "properties": { "id": "v1_404_still_listed", "sessionID": "ses-v1", "permission": "bash" }
            }),
        )
        .await;
        let _err_still_listed = collect_until(&v1, |events| {
            events
                .iter()
                .any(|e| e.event_type == "runtime.error" && e.payload["class"] == "provider_error")
        })
        .await;
        assert!(
            !v1.inner
                .v2
                .lock()
                .await
                .v1_settled
                .contains("v1_404_still_listed"),
            "bare 404 while still listed must never record settlement"
        );
        {
            let attempts = state.attempts.lock().await;
            assert_eq!(attempts.get("v1_404_still_listed"), Some(&3));
        }
        state.aborts.store(0, Ordering::SeqCst);

        // 2. V1 exhaustion emits runtime.error(provider_error) + calls /abort.
        v1.handle_sse_event(
            "ses-v1",
            json!({
                "type": "permission.asked",
                "properties": { "id": "v1_exhaust", "sessionID": "ses-v1", "permission": "bash" }
            }),
        )
        .await;
        let v1_err_events = collect_until(&v1, |events| {
            events
                .iter()
                .any(|e| e.event_type == "runtime.error" && e.payload["class"] == "provider_error")
        })
        .await;
        assert!(!v1_err_events.is_empty());
        timeout(Duration::from_secs(2), async {
            while state.aborts.load(Ordering::SeqCst) == 0 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("v1 abort invoked");
        assert_eq!(state.attempts.lock().await.get("v1_exhaust"), Some(&3));

        // 3. V2 provider settlement stops retries early after attempt 1; exhaustion emits
        //    runtime.error(provider_error) + calls /api/session/{sid}/interrupt.
        let v2 = review_runtime(&format!("http://{address}"), true);
        v2.configure_runtime_mode("full-access").await;
        *v2.inner.session_id.lock().await = Some("ses-v2".to_owned());
        v2.inner.v2.lock().await.translator = Some(v2::V2TurnTranslator::new("ses-v2"));
        v2.handle_v2_event(json!({
            "type": "permission.asked",
            "data": { "id": "v2_settled_early", "sessionID": "ses-v2", "permission": "shell" }
        }))
        .await;
        timeout(Duration::from_secs(2), async {
            while state
                .attempts
                .lock()
                .await
                .get("v2_settled_early")
                .copied()
                .unwrap_or(0)
                == 0
            {
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
        })
        .await
        .expect("attempt 1 started");
        v2.handle_v2_event(json!({
            "type": "permission.replied",
            "data": { "requestID": "v2_settled_early" }
        }))
        .await;
        let settled_events = collect_until(&v2, |events| {
            events.iter().any(|e| {
                e.event_type == "request.resolved"
                    && e.request_id.as_deref() == Some("v2_settled_early")
            })
        })
        .await;
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert_eq!(
            state.attempts.lock().await.get("v2_settled_early"),
            Some(&1),
            "provider settlement must cancel remaining retries"
        );
        assert!(
            !settled_events
                .iter()
                .any(|e| e.event_type == "runtime.error"),
            "{settled_events:#?}"
        );

        v2.handle_v2_event(json!({
            "type": "permission.asked",
            "data": { "id": "v2_exhaust", "sessionID": "ses-v2", "permission": "shell" }
        }))
        .await;
        let v2_err_events = collect_until(&v2, |events| {
            events
                .iter()
                .any(|e| e.event_type == "runtime.error" && e.payload["class"] == "provider_error")
        })
        .await;
        assert!(!v2_err_events.is_empty());
        timeout(Duration::from_secs(2), async {
            while state.interrupts.load(Ordering::SeqCst) == 0 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("v2 interrupt invoked");
        assert_eq!(state.attempts.lock().await.get("v2_exhaust"), Some(&3));
        server.abort();
    }

    #[tokio::test]
    async fn code_review_auto_decline_stale_turn_worker_does_not_interrupt_next_turn() {
        let aborts = Arc::new(AtomicUsize::new(0));
        let first_attempt_seen = Arc::new(tokio::sync::Notify::new());
        let release_attempt = Arc::new(tokio::sync::Notify::new());
        let app = Router::new()
            .route(
                "/permission/{id}/reply",
                post({
                    let first_attempt_seen = first_attempt_seen.clone();
                    let release_attempt = release_attempt.clone();
                    move || {
                        let first_attempt_seen = first_attempt_seen.clone();
                        let release_attempt = release_attempt.clone();
                        async move {
                            first_attempt_seen.notify_one();
                            release_attempt.notified().await;
                            StatusCode::INTERNAL_SERVER_ERROR
                        }
                    }
                }),
            )
            .route(
                "/session/{sid}/abort",
                post({
                    let aborts = aborts.clone();
                    move || {
                        let aborts = aborts.clone();
                        async move {
                            aborts.fetch_add(1, Ordering::SeqCst);
                            StatusCode::OK
                        }
                    }
                }),
            );
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let address = listener.local_addr().expect("addr");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve");
        });

        let v1 = review_runtime(&format!("http://{address}"), false);
        v1.configure_runtime_mode("full-access").await;
        *v1.inner.session_id.lock().await = Some("ses-turn-iso".to_owned());

        // Turn A starts and receives an ask whose auto-decline hangs on attempt 1.
        let _turn_a = v1.begin_turn().await;
        v1.handle_sse_event(
            "ses-turn-iso",
            json!({
                "type": "permission.asked",
                "properties": { "id": "perm_turn_a", "sessionID": "ses-turn-iso", "permission": "bash" }
            }),
        )
        .await;
        timeout(Duration::from_secs(2), first_attempt_seen.notified())
            .await
            .expect("attempt 1 started");

        // Turn A completes and Turn B begins before Turn A's decline finishes.
        v1.handle_sse_event(
            "ses-turn-iso",
            json!({
                "type": "session.status",
                "properties": { "sessionID": "ses-turn-iso", "status": { "type": "idle" } }
            }),
        )
        .await;
        let _turn_b = v1.begin_turn().await;
        release_attempt.notify_waiters();
        tokio::time::sleep(Duration::from_millis(200)).await;

        assert_eq!(
            aborts.load(Ordering::SeqCst),
            0,
            "stale turn A auto-decline must never abort turn B"
        );
        let mut rx = v1.inner.events_rx.lock().await;
        while let Ok(event) = rx.try_recv() {
            assert_ne!(
                event.event_type, "runtime.error",
                "stale turn A worker must not emit runtime.error into turn B: {event:#?}"
            );
        }
        server.abort();
    }

    #[tokio::test]
    async fn code_review_v1_auto_declines_verified_child_live_and_resume_excluding_foreign() {
        let perm_replies: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let question_rejects: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let app = Router::new()
            .route(
                "/session/ses-root/children",
                get(|| async {
                    Json(json!([
                        { "id": "ses-child-resume", "parentID": "ses-root" },
                        { "id": "ses-spoofed", "parentID": "ses-other" }
                    ]))
                }),
            )
            .route(
                "/session/ses-child-resume/children",
                get(|| async { Json(json!([])) }),
            )
            .route(
                "/permission",
                get(|| async {
                    Json(json!([
                        { "id": "perm_child_resume", "sessionID": "ses-child-resume", "permission": "bash" },
                        { "id": "perm_foreign_resume", "sessionID": "ses-foreign", "permission": "bash" },
                        { "id": "perm_spoofed_resume", "sessionID": "ses-spoofed", "permission": "bash" }
                    ]))
                }),
            )
            .route(
                "/question",
                get(|| async {
                    Json(json!([
                        { "id": "que_child_resume", "sessionID": "ses-child-resume", "questions": [{ "question": "Proceed?" }] },
                        { "id": "que_foreign_resume", "sessionID": "ses-foreign", "questions": [{ "question": "Foreign?" }] }
                    ]))
                }),
            )
            .route(
                "/permission/{id}/reply",
                post({
                    let perm_replies = perm_replies.clone();
                    move |Path(id): Path<String>| {
                        let perm_replies = perm_replies.clone();
                        async move {
                            perm_replies.lock().await.push(id);
                            StatusCode::OK
                        }
                    }
                }),
            )
            .route(
                "/question/{id}/reject",
                post({
                    let question_rejects = question_rejects.clone();
                    move |Path(id): Path<String>| {
                        let question_rejects = question_rejects.clone();
                        async move {
                            question_rejects.lock().await.push(id);
                            StatusCode::OK
                        }
                    }
                }),
            );
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let address = listener.local_addr().expect("addr");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve");
        });

        let v1 = review_runtime(&format!("http://{address}"), false);
        v1.configure_runtime_mode("full-access").await;
        *v1.inner.session_id.lock().await = Some("ses-root".to_owned());

        // 1. Live verified child ask auto-declines even with Chat Activity disabled; foreign is ignored.
        v1.handle_sse_event(
            "ses-root",
            json!({
                "type": "session.created",
                "properties": { "info": { "id": "ses-child-live", "parentID": "ses-root" } }
            }),
        )
        .await;
        v1.handle_sse_event(
            "ses-root",
            json!({
                "type": "question.asked",
                "properties": { "id": "que_child_live", "sessionID": "ses-child-live", "questions": [{ "question": "Child?" }] }
            }),
        )
        .await;
        v1.handle_sse_event(
            "ses-root",
            json!({
                "type": "question.asked",
                "properties": { "id": "que_foreign_live", "sessionID": "ses-foreign", "questions": [{ "question": "Foreign?" }] }
            }),
        )
        .await;

        // 2. Resume recovery declines verified child asks and ignores foreign/spoofed sessions.
        let (recovered, _) = v1.v1_restore_pending_asks("ses-root").await;
        assert!(
            recovered.is_empty(),
            "auto-decline must not open recovered cards"
        );

        timeout(Duration::from_secs(2), async {
            loop {
                let perms = perm_replies.lock().await;
                let ques = question_rejects.lock().await;
                if perms.iter().any(|id| id == "perm_child_resume")
                    && ques.iter().any(|id| id == "que_child_live")
                    && ques.iter().any(|id| id == "que_child_resume")
                {
                    break;
                }
                drop(perms);
                drop(ques);
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("verified child asks auto-declined");
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert_eq!(
            *perm_replies.lock().await,
            vec!["perm_child_resume".to_owned()]
        );
        let mut rejects = question_rejects.lock().await.clone();
        rejects.sort();
        assert_eq!(
            rejects,
            vec!["que_child_live".to_owned(), "que_child_resume".to_owned()]
        );
        server.abort();
    }

    #[tokio::test]
    async fn code_review_auto_decline_settlement_past_256_wakes_in_flight_worker() {
        let attempts = Arc::new(AtomicUsize::new(0));
        let aborts = Arc::new(AtomicUsize::new(0));
        let attempt_seen = Arc::new(tokio::sync::Notify::new());
        let app = Router::new()
            .route(
                "/permission/{id}/reply",
                post({
                    let attempts = attempts.clone();
                    let attempt_seen = attempt_seen.clone();
                    move || {
                        let attempts = attempts.clone();
                        let attempt_seen = attempt_seen.clone();
                        async move {
                            attempts.fetch_add(1, Ordering::SeqCst);
                            attempt_seen.notify_one();
                            StatusCode::INTERNAL_SERVER_ERROR
                        }
                    }
                }),
            )
            .route(
                "/session/{sid}/abort",
                post({
                    let aborts = aborts.clone();
                    move || {
                        let aborts = aborts.clone();
                        async move {
                            aborts.fetch_add(1, Ordering::SeqCst);
                            StatusCode::OK
                        }
                    }
                }),
            );
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let address = listener.local_addr().expect("addr");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve");
        });

        let v1 = review_runtime(&format!("http://{address}"), false);
        v1.configure_runtime_mode("full-access").await;
        *v1.inner.session_id.lock().await = Some("ses-257".to_owned());
        {
            let mut v2 = v1.inner.v2.lock().await;
            for i in 0..MAX_TRACKED_SETTLEMENTS {
                record_auto_decline_settlement(
                    &mut v2,
                    AutoDeclineKind::V1Permission,
                    &format!("old_{i}"),
                );
            }
        }

        v1.handle_sse_event(
            "ses-257",
            json!({
                "type": "permission.asked",
                "properties": { "id": "perm_257", "sessionID": "ses-257", "permission": "bash" }
            }),
        )
        .await;
        timeout(Duration::from_secs(2), attempt_seen.notified())
            .await
            .expect("attempt 1 started");
        v1.handle_sse_event(
            "ses-257",
            json!({
                "type": "permission.replied",
                "properties": { "requestID": "perm_257", "sessionID": "ses-257", "reply": "reject" }
            }),
        )
        .await;
        let events = collect_until(&v1, |events| {
            events.iter().any(|e| {
                e.event_type == "request.resolved" && e.request_id.as_deref() == Some("perm_257")
            })
        })
        .await;
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert_eq!(attempts.load(Ordering::SeqCst), 1);
        assert_eq!(aborts.load(Ordering::SeqCst), 0);
        assert!(
            !events.iter().any(|e| e.event_type == "runtime.error"),
            "{events:#?}"
        );
        server.abort();
    }

    #[tokio::test]
    async fn code_review_v1_adopting_running_execution_preserves_recovered_auto_decline() {
        let reject_entered = Arc::new(tokio::sync::Notify::new());
        let release_reject = Arc::new(tokio::sync::Notify::new());
        let rejected = Arc::new(AtomicUsize::new(0));
        let app = Router::new()
            .route("/permission", get(|| async { Json(json!([])) }))
            .route(
                "/question",
                get(|| async {
                    Json(json!([{
                        "id": "que_busy_adopt",
                        "sessionID": "ses-busy",
                        "questions": [{ "question": "Proceed?" }]
                    }]))
                }),
            )
            .route(
                "/session/status",
                get(|| async { Json(json!({ "ses-busy": { "type": "busy" } })) }),
            )
            .route(
                "/question/{id}/reject",
                post({
                    let reject_entered = reject_entered.clone();
                    let release_reject = release_reject.clone();
                    let rejected = rejected.clone();
                    move || {
                        let reject_entered = reject_entered.clone();
                        let release_reject = release_reject.clone();
                        let rejected = rejected.clone();
                        async move {
                            reject_entered.notify_one();
                            release_reject.notified().await;
                            rejected.fetch_add(1, Ordering::SeqCst);
                            StatusCode::OK
                        }
                    }
                }),
            );
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let address = listener.local_addr().expect("addr");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve");
        });

        let v1 = review_runtime(&format!("http://{address}"), false);
        v1.configure_runtime_mode("full-access").await;
        *v1.inner.session_id.lock().await = Some("ses-busy".to_owned());

        let (recovered, _) = v1.v1_restore_pending_asks("ses-busy").await;
        assert!(recovered.is_empty());
        timeout(Duration::from_secs(2), reject_entered.notified())
            .await
            .expect("recovered reject started");

        // Adopting the busy running execution must NOT cancel the recovered auto-decline worker.
        v1.v1_adopt_running_execution("ses-busy").await;
        assert!(v1.inner.active_turn_id.lock().await.is_some());

        release_reject.notify_waiters();
        let events = collect_until(&v1, |events| {
            events.iter().any(|e| {
                e.event_type == "user-input.resolved"
                    && e.request_id.as_deref() == Some("que_busy_adopt")
            })
        })
        .await;
        assert_eq!(rejected.load(Ordering::SeqCst), 1);
        assert!(
            !events.iter().any(|e| e.event_type == "runtime.error"),
            "{events:#?}"
        );
        server.abort();
    }

    #[tokio::test]
    async fn code_review_v1_conflicting_event_cache_rollover_lazy_lookup_and_transient_retry() {
        let children_calls = Arc::new(AtomicUsize::new(0));
        let rejects: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let return_pending = Arc::new(AtomicBool::new(false));
        let fail_first_children = Arc::new(AtomicBool::new(true));
        let app = Router::new()
            .route("/permission", get(|| async { Json(json!([])) }))
            .route(
                "/question",
                get({
                    let return_pending = return_pending.clone();
                    move || {
                        let return_pending = return_pending.clone();
                        async move {
                            if return_pending.load(Ordering::SeqCst) {
                                Json(json!([{
                                    "id": "que_retry_child",
                                    "sessionID": "ses-late-child",
                                    "questions": [{ "question": "Retry child?" }]
                                }]))
                            } else {
                                Json(json!([]))
                            }
                        }
                    }
                }),
            )
            .route("/session/{id}", get(|| async { StatusCode::NOT_FOUND }))
            .route(
                "/session/ses-lazy-root/children",
                get({
                    let children_calls = children_calls.clone();
                    let fail_first_children = fail_first_children.clone();
                    move || {
                        let children_calls = children_calls.clone();
                        let fail_first_children = fail_first_children.clone();
                        async move {
                            children_calls.fetch_add(1, Ordering::SeqCst);
                            if fail_first_children.swap(false, Ordering::SeqCst) {
                                axum::response::IntoResponse::into_response(
                                    StatusCode::INTERNAL_SERVER_ERROR,
                                )
                            } else {
                                axum::response::IntoResponse::into_response(Json(json!([
                                    { "id": "ses-late-child", "parentID": "ses-lazy-root" }
                                ])))
                            }
                        }
                    }
                }),
            )
            .route(
                "/session/ses-late-child/children",
                get(|| async { Json(json!([])) }),
            )
            .route(
                "/question/{id}/reject",
                post({
                    let rejects = rejects.clone();
                    move |Path(id): Path<String>| {
                        let rejects = rejects.clone();
                        async move {
                            rejects.lock().await.push(id);
                            StatusCode::OK
                        }
                    }
                }),
            );
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let address = listener.local_addr().expect("addr");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve");
        });

        let v1 = review_runtime(&format!("http://{address}"), false);
        v1.configure_runtime_mode("full-access").await;
        *v1.inner.session_id.lock().await = Some("ses-lazy-root".to_owned());

        // 1. When pending lists are empty, resume makes ZERO /children calls.
        let _ = v1.v1_restore_pending_asks("ses-lazy-root").await;
        assert_eq!(
            children_calls.load(Ordering::SeqCst),
            0,
            "empty pending lists must not walk /children"
        );

        // 2. Conflicting session.created must NOT register the foreign child.
        v1.handle_sse_event(
            "ses-lazy-root",
            json!({
                "type": "session.created",
                "properties": {
                    "sessionID": "ses-foreign-mismatch",
                    "info": { "id": "ses-spoofed-conflict", "parentID": "ses-lazy-root" }
                }
            }),
        )
        .await;
        v1.handle_sse_event(
            "ses-lazy-root",
            json!({
                "type": "question.asked",
                "properties": {
                    "id": "que_conflict_foreign",
                    "sessionID": "ses-spoofed-conflict",
                    "questions": [{ "question": "Spoofed?" }]
                }
            }),
        )
        .await;

        // 3. Children created past 50 entries are still tracked and auto-declined.
        for i in 0..60 {
            v1.handle_sse_event(
                "ses-lazy-root",
                json!({
                    "type": "session.created",
                    "properties": { "info": { "id": format!("ses-child-{i}"), "parentID": "ses-lazy-root" } }
                }),
            )
            .await;
        }
        v1.handle_sse_event(
            "ses-lazy-root",
            json!({
                "type": "question.asked",
                "properties": {
                    "id": "que_child_59",
                    "sessionID": "ses-child-59",
                    "questions": [{ "question": "Late child?" }]
                }
            }),
        )
        .await;

        // 4. Transient 500 on /children while /permission & /question succeed triggers retry and
        //    eventually declines the child ask.
        return_pending.store(true, Ordering::SeqCst);
        v1.v1_show_recovered_asks(Vec::new()).await;

        timeout(Duration::from_secs(3), async {
            loop {
                let list = rejects.lock().await;
                if list.iter().any(|id| id == "que_child_59")
                    && list.iter().any(|id| id == "que_retry_child")
                {
                    break;
                }
                drop(list);
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("late child and retried ownership child asks both auto-declined");
        tokio::time::sleep(Duration::from_millis(80)).await;
        let mut rejected = rejects.lock().await.clone();
        rejected.sort();
        assert_eq!(
            rejected,
            vec!["que_child_59".to_owned(), "que_retry_child".to_owned()],
            "conflicting foreign session must never be auto-declined"
        );
        assert!(children_calls.load(Ordering::SeqCst) >= 2);
        server.abort();
    }

    #[tokio::test]
    async fn v1_user_input_handles_reject_partial_and_both_settlement_race_orderings() {
        use axum::{Router, extract::Path as AxumPath, http::StatusCode, routing::post};
        use std::sync::atomic::AtomicUsize;

        let reply_calls = Arc::new(AtomicUsize::new(0));
        let reject_calls = Arc::new(AtomicUsize::new(0));
        let fail_first_reply = Arc::new(AtomicBool::new(true));
        let lost_reply_after_sse = Arc::new(AtomicBool::new(false));
        let sse_trigger = Arc::new(tokio::sync::Notify::new());
        let sse_done = Arc::new(tokio::sync::Notify::new());
        let last_reply_body = Arc::new(Mutex::new(Value::Null));

        let r_calls = Arc::clone(&reply_calls);
        let j_calls = Arc::clone(&reject_calls);
        let f_first = Arc::clone(&fail_first_reply);
        let l_after = Arc::clone(&lost_reply_after_sse);
        let s_trig = Arc::clone(&sse_trigger);
        let s_done = Arc::clone(&sse_done);
        let l_body = Arc::clone(&last_reply_body);

        let app = Router::new()
            .route(
                "/question/{id}/reply",
                post(
                    move |AxumPath(_id): AxumPath<String>, axum::Json(body): axum::Json<Value>| {
                        let r_calls = Arc::clone(&r_calls);
                        let f_first = Arc::clone(&f_first);
                        let l_after = Arc::clone(&l_after);
                        let s_trig = Arc::clone(&s_trig);
                        let s_done = Arc::clone(&s_done);
                        let l_body = Arc::clone(&l_body);
                        async move {
                            r_calls.fetch_add(1, Ordering::SeqCst);
                            *l_body.lock().await = body;
                            if f_first.swap(false, Ordering::SeqCst) {
                                return StatusCode::INTERNAL_SERVER_ERROR;
                            }
                            if l_after.swap(false, Ordering::SeqCst) {
                                s_trig.notify_one();
                                s_done.notified().await;
                                return StatusCode::INTERNAL_SERVER_ERROR;
                            }
                            StatusCode::NO_CONTENT
                        }
                    },
                ),
            )
            .route(
                "/question/{id}/reject",
                post(move |AxumPath(_id): AxumPath<String>| {
                    let j_calls = Arc::clone(&j_calls);
                    async move {
                        j_calls.fetch_add(1, Ordering::SeqCst);
                        StatusCode::NO_CONTENT
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let addr = listener.local_addr().expect("addr");
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let runtime = OpenCodeSessionRuntime::new(
            &format!("http://{addr}"),
            "oc-v1-q-430",
            "/tmp/oc-v1",
            None,
        );

        // 1. Pre-settlement HTTP 500 keeps request pending & retryable with ZERO user-input.resolved.
        runtime
            .handle_sse_event(
                "ses-1",
                json!({
                    "type": "question.asked",
                    "properties": {
                        "id": "q-retry",
                        "sessionID": "ses-1",
                        "questions": [
                            { "header": "Scope", "question": "Which scope?", "options": [{ "label": "Workspace", "description": "Repo" }] },
                            { "header": "Notes", "question": "Any notes?", "options": [] }
                        ]
                    }
                }),
            )
            .await;
        let _asked = runtime.next_event().await.expect("asked");
        let err = runtime
            .respond_to_user_input_with_disposition(
                "q-retry",
                json!({ "Scope": "Workspace" }),
                crate::provider::UserInputResponseDisposition::Answered,
            )
            .await;
        assert!(err.is_err(), "pre-settlement HTTP 500 must fail");
        assert!(
            timeout(Duration::from_millis(40), runtime.next_event())
                .await
                .is_err(),
            "zero user-input.resolved may be emitted on pre-settlement failure"
        );
        // Retry succeeds and emits one resolved receipt with partial answer.
        runtime
            .respond_to_user_input_with_disposition(
                "q-retry",
                json!({ "Scope": "Workspace" }),
                crate::provider::UserInputResponseDisposition::Answered,
            )
            .await
            .expect("retry succeeds");
        assert_eq!(
            *last_reply_body.lock().await,
            json!({ "answers": [["Workspace"], []] })
        );
        let resolved = runtime.next_event().await.expect("resolved");
        assert_eq!(resolved.event_type, "user-input.resolved");
        assert_eq!(resolved.payload["disposition"], json!("answered"));
        assert_eq!(
            resolved.payload["questions"].as_array().map(Vec::len),
            Some(2)
        );

        // 2a. HTTP 500 AFTER SSE settlement that confirms matching answers succeeds and emits
        // EXACTLY ONE confirmed receipt.
        runtime
            .handle_sse_event(
                "ses-1",
                json!({
                    "type": "question.asked",
                    "properties": {
                        "id": "q-race",
                        "sessionID": "ses-1",
                        "questions": [{ "header": "Scope", "question": "Which scope?", "options": [] }]
                    }
                }),
            )
            .await;
        let _asked2 = runtime.next_event().await.expect("asked2");
        lost_reply_after_sse.store(true, Ordering::SeqCst);
        let rt_clone = runtime.clone();
        let sse_trigger_2a = sse_trigger.clone();
        let sse_done_2a = sse_done.clone();
        let sse_task = tokio::spawn(async move {
            sse_trigger_2a.notified().await;
            rt_clone
                .handle_sse_event(
                    "ses-1",
                    json!({
                        "type": "question.replied",
                        "properties": {
                            "id": "q-race",
                            "sessionID": "ses-1",
                            "answers": [["Workspace"]]
                        }
                    }),
                )
                .await;
            sse_done_2a.notify_one();
        });
        runtime
            .respond_to_user_input_with_disposition(
                "q-race",
                json!({ "Scope": "Workspace" }),
                crate::provider::UserInputResponseDisposition::Answered,
            )
            .await
            .expect("SSE-confirmed matching answers succeed even if HTTP reply returns 500");
        sse_task.await.expect("sse task");
        let resolved_race = runtime.next_event().await.expect("resolved race");
        assert_eq!(resolved_race.event_type, "user-input.resolved");
        assert_eq!(
            resolved_race.payload["answers"],
            json!({ "Scope": "Workspace" })
        );
        assert!(
            timeout(Duration::from_millis(40), runtime.next_event())
                .await
                .is_err(),
            "must emit exactly one receipt"
        );
        assert!(
            runtime
                .respond_to_user_input_with_disposition(
                    "q-race",
                    json!({ "Scope": "Workspace" }),
                    crate::provider::UserInputResponseDisposition::Answered,
                )
                .await
                .is_err(),
            "duplicate submission after settlement must fail"
        );

        // 2b. HTTP 500 AFTER SSE settlement that OMITS answers must NOT record BiBCode's
        // unconfirmed answers and must return SettledExternally (#451, #456).
        runtime
            .handle_sse_event(
                "ses-1",
                json!({
                    "type": "question.asked",
                    "properties": {
                        "id": "q-race-unconfirmed",
                        "sessionID": "ses-1",
                        "questions": [{ "header": "Scope", "question": "Which scope?", "options": [] }]
                    }
                }),
            )
            .await;
        let _asked2b = runtime.next_event().await.expect("asked2b");
        lost_reply_after_sse.store(true, Ordering::SeqCst);
        let rt_clone2 = runtime.clone();
        let sse_task2 = tokio::spawn(async move {
            sse_trigger.notified().await;
            rt_clone2
                .handle_sse_event(
                    "ses-1",
                    json!({
                        "type": "question.replied",
                        "properties": { "id": "q-race-unconfirmed", "sessionID": "ses-1" }
                    }),
                )
                .await;
            sse_done.notify_one();
        });
        let unconfirmed_err = runtime
            .respond_to_user_input_with_disposition(
                "q-race-unconfirmed",
                json!({ "Scope": "Workspace" }),
                crate::provider::UserInputResponseDisposition::Answered,
            )
            .await
            .expect_err(
                "unconfirmed SSE without answers + HTTP 500 must fail as SettledExternally",
            );
        assert!(
            matches!(unconfirmed_err, OpenCodeRuntimeError::SettledExternally(ref id) if id == "q-race-unconfirmed"),
            "unexpected error: {unconfirmed_err:?}"
        );
        sse_task2.await.expect("sse task 2");
        let resolved_unconfirmed = runtime.next_event().await.expect("resolved unconfirmed");
        assert_eq!(resolved_unconfirmed.event_type, "user-input.resolved");
        assert_eq!(
            resolved_unconfirmed.payload["answers"],
            json!({}),
            "must not persist unconfirmed caller answers when HTTP failed and SSE omitted answers"
        );

        // 3. Skip-all / Close routes to POST /question/{id}/reject.
        runtime
            .handle_sse_event(
                "ses-1",
                json!({
                    "type": "question.asked",
                    "properties": {
                        "id": "q-skip",
                        "sessionID": "ses-1",
                        "questions": [{ "header": "Scope", "question": "Which scope?", "options": [] }]
                    }
                }),
            )
            .await;
        let _asked3 = runtime.next_event().await.expect("asked3");
        runtime
            .respond_to_user_input_with_disposition(
                "q-skip",
                json!({}),
                crate::provider::UserInputResponseDisposition::Skipped,
            )
            .await
            .expect("reject succeeds");
        assert_eq!(reject_calls.load(Ordering::SeqCst), 1);
        let resolved_skip = runtime.next_event().await.expect("resolved skip");
        assert_eq!(resolved_skip.payload["disposition"], json!("skipped"));
        assert_eq!(resolved_skip.payload["answers"], json!({}));

        // 4. External client reply via `question.replied` SSE with ordered `string[][]` answers.
        runtime
            .handle_sse_event(
                "ses-1",
                json!({
                    "type": "question.asked",
                    "properties": {
                        "id": "q-ext",
                        "sessionID": "ses-1",
                        "questions": [
                            { "header": "Scope", "question": "Which scope?", "options": [] },
                            { "header": "Target", "question": "Which target?", "options": [] }
                        ]
                    }
                }),
            )
            .await;
        let _asked4 = runtime.next_event().await.expect("asked4");
        runtime
            .handle_sse_event(
                "ses-1",
                json!({
                    "type": "question.replied",
                    "properties": {
                        "requestID": "q-ext",
                        "sessionID": "ses-1",
                        "answers": [["Workspace"], ["macOS", "Linux"]]
                    }
                }),
            )
            .await;
        let resolved_ext = runtime.next_event().await.expect("resolved external");
        assert_eq!(resolved_ext.payload["disposition"], json!("answered"));
        assert_eq!(
            resolved_ext.payload["answers"],
            json!({ "Scope": ["Workspace"], "Target": ["macOS", "Linux"] })
        );

        server.abort();
    }

    #[test]
    fn v1_questions_disambiguates_duplicate_headers_and_sse_settlement_respects_competing_races() {
        let questions = v1_questions(&json!({
            "questions": [
                { "header": "Target", "question": "Primary target?", "options": [] },
                { "header": "Target", "question": "Secondary target?", "options": [] }
            ]
        }));
        assert_eq!(questions[0]["id"], json!("Target"));
        assert_eq!(questions[1]["id"], json!("Target_1"));
        let parsed = parse_v1_sse_question_answers(&json!([["macOS"], ["Linux"]]), &questions);
        assert_eq!(
            parsed,
            json!({ "Target": ["macOS"], "Target_1": ["Linux"] })
        );

        // Competing v1 rejection wins over a local answer even when HTTP returned 200.
        let (ans, disp) = resolve_settled_user_input_outcome(
            true,
            false,
            json!({ "Target": "macOS" }),
            &json!({ "Target": ["macOS"] }),
            Some(crate::provider::UserInputResponseDisposition::Answered),
            Some(SettledOutcome {
                disposition: crate::provider::UserInputResponseDisposition::Skipped,
                answers: None,
            }),
        );
        assert_eq!(ans, json!({}));
        assert_eq!(
            disp,
            Some(crate::provider::UserInputResponseDisposition::Skipped)
        );

        // Competing explicit empty answer (`[[]]` / `{}`) is preserved instead of substituting local answers.
        let (ans, disp) = resolve_settled_user_input_outcome(
            false,
            false,
            json!({ "Target": "macOS" }),
            &json!({ "Target": ["macOS"] }),
            Some(crate::provider::UserInputResponseDisposition::Answered),
            Some(SettledOutcome {
                disposition: crate::provider::UserInputResponseDisposition::Answered,
                answers: Some(json!({})),
            }),
        );
        assert_eq!(ans, json!({}));
        assert_eq!(
            disp,
            Some(crate::provider::UserInputResponseDisposition::Answered)
        );

        // Failed local Skip while another client cancelled records Cancelled, not Skipped.
        let (ans, disp) = resolve_settled_user_input_outcome(
            false,
            true,
            json!({}),
            &json!({}),
            Some(crate::provider::UserInputResponseDisposition::Skipped),
            Some(SettledOutcome {
                disposition: crate::provider::UserInputResponseDisposition::Cancelled,
                answers: None,
            }),
        );
        assert_eq!(ans, json!({}));
        assert_eq!(
            disp,
            Some(crate::provider::UserInputResponseDisposition::Cancelled)
        );
    }

    #[tokio::test]
    async fn v1_permission_retry_succeeds_after_unconfirmed_http_failure_and_confirmed_sse_wins() {
        let runtime = OpenCodeSessionRuntime::new("http://127.0.0.1:9", "oc-perm-test", ".", None);
        *runtime.inner.session_id.lock().await = Some("sess-perm-1".to_owned());
        runtime
            .inner
            .pending_permissions
            .lock()
            .await
            .insert("perm-1".to_owned(), Some("turn-1".to_owned()));

        // Duplicate while answering returns ResponseInFlight (never UnknownPermission).
        runtime
            .inner
            .v1_permission_sync
            .lock()
            .await
            .answering
            .insert("perm-1".to_owned());
        let dup = runtime.respond_to_permission("perm-1", "accept").await;
        assert!(
            matches!(dup, Err(OpenCodeRuntimeError::ResponseInFlight(ref id)) if id == "perm-1"),
            "expected ResponseInFlight, got {dup:?}"
        );
        runtime
            .inner
            .v1_permission_sync
            .lock()
            .await
            .answering
            .remove("perm-1");

        // Unconfirmed transport failure leaves perm-1 pending for retry (not UnknownPermission).
        let failed = runtime.respond_to_permission("perm-1", "accept").await;
        assert!(
            matches!(failed, Err(OpenCodeRuntimeError::Http(_))),
            "expected Http error, got {failed:?}"
        );
        assert!(
            runtime
                .inner
                .pending_permissions
                .lock()
                .await
                .contains_key("perm-1"),
            "unconfirmed HTTP failure must keep perm-1 pending for retry"
        );

        // While ask recovery is incomplete on a resumed session, a local miss returns retryable
        // RecoveryPending (NEVER UnknownPermission / StaleRequest).
        runtime
            .inner
            .v1_recovery_state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .incomplete = true;
        let recovering = runtime
            .respond_to_permission("perm-unrecovered", "accept")
            .await;
        assert!(
            matches!(recovering, Err(OpenCodeRuntimeError::RecoveryPending(ref id)) if id == "perm-unrecovered"),
            "expected RecoveryPending while recovery is incomplete, got {recovering:?}"
        );
        runtime
            .inner
            .v1_recovery_state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .incomplete = false;

        // If permission.replied arrives mid-flight from another client declining while local HTTP
        // was sending accept, SSE immediately removes perm-1 and emits the authoritative decline
        // decision; the finishing HTTP call suppresses transport failure and emits no duplicate.
        runtime
            .inner
            .v1_permission_sync
            .lock()
            .await
            .answering
            .insert("perm-1".to_owned());
        runtime
            .handle_sse_event(
                "sess-perm-1",
                json!({
                    "type": "permission.replied",
                    "properties": {
                        "sessionID": "sess-perm-1",
                        "requestID": "perm-1",
                        "reply": "reject"
                    }
                }),
            )
            .await;
        assert!(
            !runtime
                .inner
                .pending_permissions
                .lock()
                .await
                .contains_key("perm-1"),
            "SSE permission.replied must remove perm-1 immediately even while POST is in flight"
        );
        // Simulate local POST finishing after SSE already settled perm-1.
        runtime
            .inner
            .v1_permission_sync
            .lock()
            .await
            .answering
            .remove("perm-1");
        runtime
            .inner
            .pending_permissions
            .lock()
            .await
            .insert("perm-1".to_owned(), Some("turn-1".to_owned()));
        let confirmed = runtime.respond_to_permission("perm-1", "accept").await;
        assert!(
            matches!(confirmed, Err(OpenCodeRuntimeError::SettledExternally(ref id)) if id == "perm-1"),
            "failed local HTTP after competing SSE settlement must return SettledExternally (never Ok): {confirmed:?}"
        );
        let mut resolved_decisions = Vec::new();
        let mut rx = runtime.inner.events_rx.lock().await;
        while let Ok(event) = rx.try_recv() {
            if event.event_type == "request.resolved"
                && event.request_id.as_deref() == Some("perm-1")
            {
                resolved_decisions.push(
                    event
                        .payload
                        .get("decision")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                );
            }
        }
        assert_eq!(
            resolved_decisions,
            vec![Some("decline".to_owned())],
            "must emit exactly one request.resolved with the authoritative SSE decision"
        );
    }

    #[tokio::test]
    async fn v1_and_v2_duplicate_in_flight_questions_return_response_in_flight() {
        // v1 duplicate in-flight question returns ResponseInFlight (never UnknownQuestion).
        let v1_runtime = OpenCodeSessionRuntime::new("http://127.0.0.1:9", "oc-q-v1", ".", None);
        v1_runtime.inner.pending_questions.lock().await.insert(
            "q-1".to_owned(),
            PendingQuestion {
                turn_id: Some("turn-1".to_owned()),
                questions: vec![],
            },
        );
        v1_runtime
            .inner
            .v1_question_sync
            .lock()
            .await
            .answering
            .insert("q-1".to_owned());
        let v1_dup = v1_runtime
            .respond_to_user_input("q-1", json!({ "a": "b" }))
            .await;
        assert!(
            matches!(v1_dup, Err(OpenCodeRuntimeError::ResponseInFlight(ref id)) if id == "q-1"),
            "expected v1 ResponseInFlight, got {v1_dup:?}"
        );

        // v2 duplicate in-flight question returns ResponseInFlight (never UnknownQuestion).
        let v2_runtime = OpenCodeSessionRuntime::new("http://127.0.0.1:9", "oc-q-v2", ".", None);
        v2_runtime.inner.protocol_v2.store(true, Ordering::SeqCst);
        {
            let mut v2 = v2_runtime.inner.v2.lock().await;
            v2.forms.insert(
                "q-2".to_owned(),
                V2PendingForm {
                    session_id: "sess-2".to_owned(),
                    turn_id: Some("turn-2".to_owned()),
                    fields: vec![],
                    questions: vec![],
                },
            );
            v2.answering.insert("q-2".to_owned());
        }
        let v2_dup = v2_runtime
            .respond_to_user_input("q-2", json!({ "a": "b" }))
            .await;
        assert!(
            matches!(v2_dup, Err(OpenCodeRuntimeError::ResponseInFlight(ref id)) if id == "q-2"),
            "expected v2 ResponseInFlight, got {v2_dup:?}"
        );
    }

    #[tokio::test]
    async fn v1_listed_asks_without_session_id_remain_retryable_recovery_pending() {
        let app = Router::new()
            .route(
                "/permission",
                get(|| async { Json(json!([{ "id": "perm-missing-sid", "permission": "bash" }])) }),
            )
            .route(
                "/question",
                get(|| async { Json(json!([{ "id": "q-missing-sid", "questions": [] }])) }),
            );
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let address = listener.local_addr().expect("addr");
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve");
        });

        let runtime =
            OpenCodeSessionRuntime::new(&format!("http://{address}"), "oc-unowned", ".", None);
        let (_recovered, listed) = runtime.v1_restore_pending_asks("sess-1").await;
        assert_eq!(
            listed,
            Some(vec![
                "perm-missing-sid".to_owned(),
                "q-missing-sid".to_owned()
            ])
        );
        let perm_err = runtime
            .respond_to_permission("perm-missing-sid", "accept")
            .await
            .expect_err("unowned listed permission must stay retryable");
        assert!(
            matches!(perm_err, OpenCodeRuntimeError::RecoveryPending(ref id) if id == "perm-missing-sid"),
            "expected RecoveryPending for permission without sessionID, got {perm_err:?}"
        );
        let q_err = runtime
            .respond_to_user_input("q-missing-sid", json!({}))
            .await
            .expect_err("unowned listed question must stay retryable");
        assert!(
            matches!(q_err, OpenCodeRuntimeError::RecoveryPending(ref id) if id == "q-missing-sid"),
            "expected RecoveryPending for question without sessionID, got {q_err:?}"
        );
        server.abort();
    }
}
