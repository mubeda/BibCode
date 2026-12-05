use std::{
    collections::{BTreeSet, HashMap, HashSet, VecDeque},
    sync::{Arc, Mutex as StdMutex, Weak},
    time::Duration,
};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use thiserror::Error;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use tokio::{
    sync::{Mutex, mpsc, oneshot},
    task::JoinHandle,
};
use tokio_util::sync::CancellationToken;

use crate::activity::{
    ActivityCapabilities, ActivityHistoryRecovery, ActivityObservationState, ActivitySection,
    ActivitySectionHealth, ProviderActivityMutation,
};
#[cfg(test)]
use crate::test_support::FixtureEvent;

use super::{
    activity::{
        BackgroundSnapshotAuthority, CodexActivityTracker, MAX_TRACKED_ACTORS,
        MAX_TRACKED_WORK_ITEMS, usable_native_id,
    },
    mcp_status::{
        McpOpenCompletion, McpOpenReservation, McpStatusEffect, McpStatusHandle,
        mcp_server_status_from_notification, run_actor,
    },
    model::{
        BuildTurnStartInput, CODEX_HISTORY_TURNS_PAGE_LIMIT, CODEX_REMOTE_JSON_TOO_LARGE,
        CodexProviderSnapshot, CodexRuntimeMode, ReconciliationThread,
        ThreadBackgroundTerminalsListParams, ThreadListParams, ThreadReadParams,
        ThreadReadResponse, TurnsPager, build_initialize_params, build_turn_start_params,
        build_turn_steer_params, configured_model, decode_background_terminals_list_response,
        decode_thread_list_response, decode_thread_read_response, decode_turns_page,
        delivery_key_in_turns, is_recoverable_thread_resume_error, parse_model_list_response,
        parse_model_list_with_default, parse_skills_list_response, parse_thread_snapshot,
        reasoning_effort_label, reported_default_model, turn_option_label,
    },
    protocol::{IncomingEvent, JsonRpcConnection, ProtocolError},
};
use crate::provider::{
    OptionRefusal, RefusedOption, RequestScope, model_unavailable_refusal,
    unsupported_option_refusal,
};

const PROVIDER: &str = "codex";
const FIXED_EVENT_TIME: &str = "2026-07-10T00:00:00.000Z";
const FATAL_STDERR_SNIPPETS: &[&str] = &["failed to connect to websocket"];
const RECONCILIATION_HINT_CAPACITY: usize = 1;
const RECONCILIATION_DESCENDANT_LIMIT: u16 = 50;
const RECONCILIATION_HINT_FRESHNESS_LIMIT: usize = 256;
const RECONCILIATION_DESCENDANT_PAGE_LIMIT: usize = 8;
const RECONCILIATION_BACKGROUND_LIMIT: u16 = 128;
const RECONCILIATION_BACKGROUND_PAGE_LIMIT: usize = 8;
const RECONCILIATION_MUTATION_LIMIT: usize = 256;
const RECONCILIATION_SCOPE_MUTATION_COUNT: usize = 2;
const RECONCILIATION_PENDING_MUTATION_LIMIT: usize =
    MAX_TRACKED_ACTORS * 3 + MAX_TRACKED_WORK_ITEMS * 3 + RECONCILIATION_MUTATION_LIMIT;
const MCP_STATUS_PRE_ROOT_BUFFER_LIMIT: usize = 64;

/// Opaque RAII guard handle kept alive across a Codex async follow-up `turn/start` RPC.
pub(crate) type FollowupTurnGuardHandle = Box<dyn std::any::Any + Send>;

/// Async callback invoked right before Codex starts a follow-up turn for an async user-input
/// answer (either post-turn or after `turn/steer` learns the turn just ended).
pub(crate) type FollowupTurnGuardFn = Arc<
    dyn Fn() -> std::pin::Pin<
            Box<dyn std::future::Future<Output = Result<FollowupTurnGuardHandle, String>> + Send>,
        > + Send
        + Sync,
>;

fn stderr_activity(raw: &str) -> Option<(&'static str, String)> {
    let (clean, _) = crate::ansi::strip_escapes(raw);
    let line = clean.trim();
    if line.is_empty() {
        return None;
    }
    let line = line
        .split_once(char::is_whitespace)
        .filter(|(timestamp, _)| OffsetDateTime::parse(timestamp, &Rfc3339).is_ok())
        .map_or(line, |(_, rest)| rest.trim_start());
    let (level, rest) = line.split_once(char::is_whitespace).unwrap_or((line, ""));
    let (event_type, message) = match level {
        "INFO" | "DEBUG" | "TRACE" => return None,
        "WARN" | "ERROR" => {
            let rest = rest.trim_start();
            let (source, message) = rest
                .split_once(": ")
                .filter(|(source, _)| {
                    !source.is_empty()
                        && source
                            .chars()
                            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == ':')
                })
                .unwrap_or(("", rest));
            // Router error fields are failed tool results already delivered to the model.
            if level == "ERROR"
                && source == "codex_core::tools::router"
                && message.starts_with("error=")
            {
                return None;
            }
            (
                if level == "ERROR" {
                    "runtime.error"
                } else {
                    "runtime.warning"
                },
                if message.is_empty() { line } else { message },
            )
        }
        _ => ("runtime.warning", line),
    };
    let lower = message.to_ascii_lowercase();
    let event_type = if !matches!(level, "WARN" | "ERROR")
        && (lower.starts_with("error:")
            || lower.contains("panicked at")
            || FATAL_STDERR_SNIPPETS
                .iter()
                .any(|snippet| lower.contains(snippet)))
    {
        "runtime.error"
    } else {
        event_type
    };
    Some((event_type, message.trim().to_owned()))
}

#[derive(Clone, Debug)]
pub struct CodexSessionOptions {
    pub version: String,
    pub thread_id: String,
    pub cwd: String,
    pub runtime_mode: CodexRuntimeMode,
    pub model: Option<String>,
    pub service_tier: Option<String>,
    pub effort: Option<String>,
    pub resume_cursor: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PendingRequestKind {
    CommandApproval,
    FileChangeApproval,
    UserInput,
    AsyncQuestion,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSession {
    pub provider: String,
    pub status: String,
    pub runtime_mode: CodexRuntimeMode,
    pub thread_id: String,
    pub cwd: String,
    pub model: Option<String>,
    pub resume_cursor: Option<String>,
    pub active_turn_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnStartResult {
    pub thread_id: String,
    pub turn_id: String,
    pub resume_cursor: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeEvent {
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
    pub activity: Vec<crate::activity::ProviderActivityMutation>,
    #[serde(skip)]
    pub(crate) activity_controls: Vec<crate::activity::ProviderActivityControlUpdate>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeEventStableView {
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

impl RuntimeEvent {
    #[must_use]
    pub fn stable_view(&self) -> RuntimeEventStableView {
        RuntimeEventStableView {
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
pub enum RuntimeError {
    #[error(transparent)]
    Protocol(#[from] ProtocolError),
    #[error("Codex session is missing a provider thread id")]
    MissingProviderThreadId,
    #[error("Unknown pending request id {request_id}")]
    PendingRequestNotFound { request_id: String },
    #[error("A response for pending request {request_id} is already in flight")]
    ResponseInFlight { request_id: String },
    #[error("Invalid Codex payload: {message}")]
    InvalidPayload { message: String },
    /// Codex's model list refuses the turn: it does not offer the session's model, or the model
    /// does not advertise one of the turn's option values. The same request is refused again on
    /// every retry.
    #[error("{0}")]
    UnsupportedOption(RefusedOption),
    /// The thread reports no `historyMode` (a Codex that predates history modes), or Codex
    /// rejects `thread/turns/list` or `thread/revert` as missing (`thread/revert` arrived in
    /// 0.148). Codex 0.151 is the first to create the paginated threads it rewinds.
    #[error(
        "This Codex version can't rewind conversations. Update Codex to 0.151.0 or later, then start a new thread to use Revert."
    )]
    RewindNeedsNewerCodex,
    /// The thread has legacy history, which `thread/revert` rejects.
    #[error(
        "This conversation uses Codex's older history format, which can't be rewound. Start a new thread on Codex 0.151.0 or later to use Revert."
    )]
    RewindNeedsNewThread,
}

impl OptionRefusal for RuntimeError {
    fn refused_option(&self) -> Option<&RefusedOption> {
        match self {
            Self::UnsupportedOption(refused) => Some(refused),
            _ => None,
        }
    }
}

type WireIdGenerationEntry = (u64, CancellationToken, Option<String>, Option<String>, bool);
type WireIdGenerationMap = HashMap<(RequestScope, String), WireIdGenerationEntry>;
type StopCancelledGenerationMap =
    HashMap<(RequestScope, String, u64), (Option<String>, Option<String>)>;

#[derive(Clone)]
pub struct CodexSessionRuntime {
    inner: Arc<RuntimeInner>,
}

struct RuntimeInner {
    options: CodexSessionOptions,
    turn_options: Mutex<CodexTurnOptions>,
    connection: Mutex<(JsonRpcConnection, RequestScope)>,
    session: Mutex<ProviderSession>,
    events_tx: mpsc::UnboundedSender<RuntimeEvent>,
    events_rx: Mutex<mpsc::UnboundedReceiver<RuntimeEvent>>,
    event_counter: Mutex<u64>,
    next_reply_hold_id: std::sync::atomic::AtomicU64,
    /// Temporary event buffer active ONLY while the writer task is writing/flushing a hooked
    /// user reply (`respond_to_request` / `respond_to_user_input`). Scoped to the originating
    /// connection's `RequestScope` and bounded by `MAX_REPLY_EVENT_HOLD_BYTES` so `incoming_task`
    /// and `stdout_task` stay unblocked while guaranteeing `request.resolved` /
    /// `user-input.resolved` strictly precede peer output triggered by the reply (#451, #456).
    active_request_scope: StdMutex<Option<RequestScope>>,
    reply_event_hold: StdMutex<Option<ReplyEventHold>>,
    pending_requests: Mutex<HashMap<String, PendingRequest>>,
    /// Request ids currently being delivered (e.g. async question steer/follow-up) so a concurrent
    /// duplicate answer returns `ResponseInFlight` instead of `PendingRequestNotFound` (#451, #456).
    answering_requests: StdMutex<HashSet<String>>,
    /// Generation, cancellation token, owning provider thread + turn, and whether a reply has been
    /// claimed per `(RequestScope, wire_id)` so a superseded, withdrawn, or turn-ended reply can
    /// never flush onto a reused wire ID, while Stop only cancels already-claimed replies
    /// (#451, #456).
    wire_id_generations: StdMutex<WireIdGenerationMap>,
    /// Claimed generations cancelled specifically by targeted child Stop (`interrupt_targeted_turn`),
    /// keyed with their owning `(provider_thread_id, turn_id)`. If Codex rejects the child
    /// interrupt, the reply handler sees this marker under `pending_requests`, restores the
    /// pending entry with a fresh token (and re-arms any auto-resolution deadline), and returns a
    /// transient error instead of expiring a live child card (#451, #456).
    stop_cancelled_generations: StdMutex<StopCancelledGenerationMap>,
    /// Claimed wire generations cancelled by root `interrupt_turn` for requests that have no
    /// covering root `turn/interrupt` (either because the root turn already completed or because
    /// the request belongs to a child thread). If the cancelled reply handler observes
    /// `superseded_request` (proving byte 0 was never written), it consumes this marker and sends
    /// exactly one wire refusal so the child is never stranded (#451, #456).
    root_stop_decline_generations: StdMutex<StopCancelledGenerationMap>,
    /// Monotonic counter incremented under `pending_requests` on every non-ignored root
    /// `interrupt_turn` so an in-flight `AsyncQuestion` answer whose delivery fails after Stop
    /// never reinserts the expired question and strands `holds_unsettled_work()` (#451, #456).
    stop_generation: std::sync::atomic::AtomicU64,
    stop_notify: tokio::sync::Notify,
    /// Bounded set of `(RequestScope, turn_id)` pairs explicitly stopped by `interrupt_turn` or
    /// follow-up cleanup so a late request or queued `item/completed` `AsyncQuestion` for an
    /// already-stopped turn cannot open a card after Stop, without affecting a reconnected scope
    /// (#451, #456).
    stopped_turn_ids: StdMutex<VecDeque<(RequestScope, String)>>,
    /// Most recently completed root turn ID (with its originating `RequestScope`) so an unnamed
    /// Stop after `turn/completed` can also reject any late `AsyncQuestion` for that turn without
    /// leaking across reconnects (#451, #456).
    last_completed_turn_id: StdMutex<Option<(RequestScope, String)>>,
    next_wire_id_generation: std::sync::atomic::AtomicU64,
    next_pending_instance_id: std::sync::atomic::AtomicU64,
    task: StdMutex<Option<JoinHandle<()>>>,
    reconciliation_hint_tx: mpsc::Sender<()>,
    reconciliation_pending_hint: StdMutex<Option<ReconciliationHint>>,
    reconciliation_task: StdMutex<Option<JoinHandle<()>>>,
    reconciliation_cancellation: CancellationToken,
    explicit_close: Mutex<bool>,
    /// The provider thread's `historyMode`; only a `paginated` thread can be rewound.
    history_mode: Mutex<Option<String>>,
    /// The last `summaryIndex` streamed per reasoning item, until the item completes: a new
    /// part starts after a blank line, the separator its completed summary uses.
    reasoning_summary_parts: Mutex<HashMap<String, u64>>,
    /// The compaction BiBCode asked for, which tags the turn Codex starts for it.
    compaction: StdMutex<CodexCompactionTag>,
    activity: Mutex<RuntimeActivityState>,
    mcp_status: McpStatusHandle,
    mcp_opening: Mutex<Option<McpOpenReservation>>,
    mcp_status_actor_task: StdMutex<Option<JoinHandle<()>>>,
    mcp_status_effect_task: StdMutex<Option<JoinHandle<()>>>,
    #[cfg(test)]
    mcp_status_publication_barrier: Mutex<Option<(oneshot::Sender<()>, oneshot::Receiver<()>)>>,
    #[cfg(test)]
    mcp_status_completion_barrier: Mutex<Option<(oneshot::Sender<()>, oneshot::Receiver<()>)>>,
    #[cfg(test)]
    startup_response_events: StdMutex<Option<(Arc<FixtureEvent>, Arc<FixtureEvent>)>>,
}

struct InFlightRequestGuard {
    answering: Arc<RuntimeInner>,
    request_id: String,
}

impl Drop for InFlightRequestGuard {
    fn drop(&mut self) {
        self.answering
            .answering_requests
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&self.request_id);
    }
}

#[derive(Clone, Default)]
struct CodexTurnOptions {
    service_tier: Option<String>,
    effort: Option<String>,
}

struct RuntimeActivityState {
    agent_activity_enabled: bool,
    tracker: CodexActivityTracker,
    next_receive_sequence: u128,
    next_reconciliation_sequence: u64,
    reconciled_root_thread_id: Option<String>,
    thread_list_support: ReconciliationMethodSupport,
    thread_read_support: ReconciliationMethodSupport,
    background_list_support: ReconciliationMethodSupport,
    warned_incompatible_methods: HashSet<&'static str>,
    warned_undecodable_replies: HashSet<(&'static str, &'static str)>,
    capabilities: ActivityCapabilities,
    reconciliation_epoch: u64,
    reconciliation_pass_cancellation: CancellationToken,
    pending_hinted_descendants: VecDeque<String>,
    pending_hinted_descendant_ids: HashSet<String>,
    resolved_hinted_descendant_ids: HashSet<String>,
    hint_source_versions: HashMap<String, Option<u64>>,
    pending_reconciliation_mutations: Vec<ProviderActivityMutation>,
    pending_reconciliation_controls: Vec<StagedReconciliationControl>,
    control_revision: u64,
    control_revision_exhausted: bool,
    live_control_revisions: HashMap<ActivityControlSubject, u64>,
    pending_reconciliation_topology_valid: bool,
}

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
enum ActivityControlSubject {
    Actor(String),
    Work(String),
}

#[derive(Clone, Debug)]
struct StagedReconciliationControl {
    update: crate::activity::ProviderActivityControlUpdate,
    observed_control_revision: u64,
}

fn activity_control_subject(
    update: &crate::activity::ProviderActivityControlUpdate,
) -> ActivityControlSubject {
    match update {
        crate::activity::ProviderActivityControlUpdate::ActorTarget { actor_id, .. } => {
            ActivityControlSubject::Actor(actor_id.clone())
        }
        crate::activity::ProviderActivityControlUpdate::WorkTarget { work_item_id, .. } => {
            ActivityControlSubject::Work(work_item_id.clone())
        }
    }
}

impl RuntimeActivityState {
    fn refresh_history_recovery_capability(&mut self) {
        self.capabilities.history_recovery =
            history_recovery_for_support(self.thread_list_support, self.thread_read_support);
    }

    fn enqueue_hinted_descendants(&mut self, native_thread_ids: &[String]) {
        if self.thread_read_support == ReconciliationMethodSupport::Unsupported {
            return;
        }
        for native_thread_id in native_thread_ids {
            if native_thread_id.is_empty()
                || self
                    .pending_hinted_descendant_ids
                    .contains(native_thread_id)
                || self.pending_hinted_descendants.len()
                    == usize::from(RECONCILIATION_DESCENDANT_LIMIT)
            {
                continue;
            }
            self.pending_hinted_descendants
                .push_back(native_thread_id.clone());
            self.pending_hinted_descendant_ids
                .insert(native_thread_id.clone());
        }
    }

    fn resolved_hints_for_source(
        &self,
        source_thread_id: &str,
        source_version: Option<u64>,
    ) -> HashSet<String> {
        if self.hint_source_versions.get(source_thread_id) == Some(&source_version) {
            return self.resolved_hinted_descendant_ids.clone();
        }
        HashSet::new()
    }

    fn record_hint_source_version(
        &mut self,
        source_thread_id: &str,
        source_version: Option<u64>,
        hinted_descendant_ids: &[String],
    ) {
        if self.hint_source_versions.get(source_thread_id) != Some(&source_version) {
            for native_thread_id in hinted_descendant_ids {
                self.resolved_hinted_descendant_ids.remove(native_thread_id);
            }
        }
        if !self.hint_source_versions.contains_key(source_thread_id)
            && self.hint_source_versions.len() == RECONCILIATION_HINT_FRESHNESS_LIMIT
        {
            self.hint_source_versions.clear();
        }
        self.hint_source_versions
            .insert(source_thread_id.to_owned(), source_version);
    }

    fn mark_hinted_descendant_resolved(&mut self, native_thread_id: &str) {
        if self.resolved_hinted_descendant_ids.len() == RECONCILIATION_HINT_FRESHNESS_LIMIT
            && !self
                .resolved_hinted_descendant_ids
                .contains(native_thread_id)
        {
            self.resolved_hinted_descendant_ids.clear();
            self.hint_source_versions.clear();
        }
        self.resolved_hinted_descendant_ids
            .insert(native_thread_id.to_owned());
    }

    fn pending_hinted_descendants_snapshot(&self) -> Vec<String> {
        self.pending_hinted_descendants.iter().cloned().collect()
    }

    fn remove_pending_hinted_descendant(&mut self, native_thread_id: &str) {
        if !self.pending_hinted_descendant_ids.remove(native_thread_id) {
            return;
        }
        self.pending_hinted_descendants
            .retain(|pending| pending != native_thread_id);
    }

    fn retain_retry_source(&mut self, native_thread_id: &str) {
        if self
            .pending_hinted_descendant_ids
            .contains(native_thread_id)
        {
            return;
        }
        if self.pending_hinted_descendants.len() == usize::from(RECONCILIATION_DESCENDANT_LIMIT)
            && let Some(displaced) = self.pending_hinted_descendants.pop_back()
        {
            self.pending_hinted_descendant_ids.remove(&displaced);
        }
        self.enqueue_hinted_descendants(&[native_thread_id.to_owned()]);
    }

    fn clear_pending_hinted_descendants(&mut self) {
        self.pending_hinted_descendants.clear();
        self.pending_hinted_descendant_ids.clear();
    }

    fn clear_hint_freshness(&mut self) {
        self.resolved_hinted_descendant_ids.clear();
        self.hint_source_versions.clear();
    }

    fn stage_reconciliation_mutations(
        &mut self,
        mutations: impl IntoIterator<Item = ProviderActivityMutation>,
    ) {
        self.pending_reconciliation_mutations.extend(mutations);
        let pending = bounded_pending_reconciliation_mutations(std::mem::take(
            &mut self.pending_reconciliation_mutations,
        ));
        self.pending_reconciliation_mutations = pending.mutations;
        self.pending_reconciliation_topology_valid = pending.topology_valid;
    }

    fn stage_reconciliation_controls(
        &mut self,
        observed_control_revision: u64,
        controls: impl IntoIterator<Item = crate::activity::ProviderActivityControlUpdate>,
    ) {
        if self.control_revision_exhausted {
            return;
        }
        for update in controls {
            let subject = activity_control_subject(&update);
            if self
                .live_control_revisions
                .get(&subject)
                .is_some_and(|revision| *revision > observed_control_revision)
            {
                continue;
            }
            self.pending_reconciliation_controls
                .retain(|pending| activity_control_subject(&pending.update) != subject);
            if self.pending_reconciliation_controls.len() < RECONCILIATION_MUTATION_LIMIT {
                self.pending_reconciliation_controls
                    .push(StagedReconciliationControl {
                        update,
                        observed_control_revision,
                    });
            }
        }
    }

    fn record_live_controls(
        &mut self,
        controls: &[crate::activity::ProviderActivityControlUpdate],
    ) {
        if controls.is_empty() {
            return;
        }
        let Some(revision) = self.control_revision.checked_add(1) else {
            self.control_revision_exhausted = true;
            self.pending_reconciliation_controls.clear();
            return;
        };
        self.control_revision = revision;
        for update in controls {
            let subject = activity_control_subject(update);
            self.live_control_revisions
                .insert(subject.clone(), revision);
            self.pending_reconciliation_controls
                .retain(|pending| activity_control_subject(&pending.update) != subject);
        }
    }

    fn current_reconciliation_controls(
        &self,
    ) -> Vec<crate::activity::ProviderActivityControlUpdate> {
        if self.control_revision_exhausted {
            return Vec::new();
        }
        self.pending_reconciliation_controls
            .iter()
            .filter(|pending| {
                let subject = activity_control_subject(&pending.update);
                self.live_control_revisions
                    .get(&subject)
                    .is_none_or(|revision| *revision <= pending.observed_control_revision)
            })
            .map(|pending| pending.update.clone())
            .collect()
    }

    fn reconciliation_actor_was_superseded(
        &self,
        observed_control_revision: u64,
        native_thread_id: &str,
    ) -> bool {
        if self.control_revision_exhausted {
            return true;
        }
        let Some(actor_id) = self.tracker.actor_control_id(native_thread_id) else {
            return false;
        };
        self.live_control_revisions
            .get(&ActivityControlSubject::Actor(actor_id.to_owned()))
            .is_some_and(|revision| *revision > observed_control_revision)
    }

    fn exclude_superseded_reconciliation_hint_receivers(
        &mut self,
        observed_control_revision: u64,
        thread: &ReconciliationThread,
        excluded_native_thread_ids: &mut HashSet<String>,
    ) -> bool {
        let receiver_ids = self
            .tracker
            .validated_reconciliation_hint_receiver_ids(thread);
        let mut excluded_any = false;
        for native_thread_id in receiver_ids {
            if self
                .reconciliation_actor_was_superseded(observed_control_revision, &native_thread_id)
            {
                excluded_native_thread_ids.insert(native_thread_id.clone());
                self.retain_retry_source(&native_thread_id);
                excluded_any = true;
            }
        }
        excluded_any
    }

    fn install_root_thread_id(&mut self, native_thread_id: &str) {
        if !self.tracker.is_root_thread(native_thread_id) {
            self.clear_pending_hinted_descendants();
            self.clear_hint_freshness();
            self.pending_reconciliation_mutations.clear();
            self.pending_reconciliation_controls.clear();
            self.control_revision = 0;
            self.control_revision_exhausted = false;
            self.live_control_revisions.clear();
            self.pending_reconciliation_topology_valid = true;
        }
        self.tracker.set_root_thread_id(native_thread_id);
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ReconciliationMethodSupport {
    Unknown,
    Supported,
    Unsupported,
}

fn history_recovery_for_support(
    list_support: ReconciliationMethodSupport,
    read_support: ReconciliationMethodSupport,
) -> ActivityHistoryRecovery {
    match (list_support, read_support) {
        (ReconciliationMethodSupport::Supported, ReconciliationMethodSupport::Supported) => {
            ActivityHistoryRecovery::Full
        }
        (ReconciliationMethodSupport::Unsupported, ReconciliationMethodSupport::Unsupported) => {
            ActivityHistoryRecovery::None
        }
        _ => ActivityHistoryRecovery::Bounded,
    }
}

#[derive(Clone, Copy, Debug)]
struct ReconciliationHint {
    immediate: bool,
    epoch: u64,
}

#[derive(Clone, Debug)]
struct ReconciliationPass {
    epoch: u64,
    root_thread_id: String,
    cancellation: CancellationToken,
    observed_control_revision: u64,
}

enum ReconciliationEmission {
    Successful {
        capabilities: ActivityCapabilities,
        mutations: Vec<ProviderActivityMutation>,
    },
    Stale,
    Warning(&'static str),
}

#[derive(Clone)]
struct PendingRequest {
    instance_id: u64,
    kind: PendingRequestKind,
    scope: RequestScope,
    /// Originating JSON-RPC connection bound at registration so a reconnect between claim and
    /// send can never route an old reply onto the replacement connection's matching wire ID
    /// (`None` for local `AsyncQuestion` entries) (#451, #456).
    connection: Option<JsonRpcConnection>,
    wire_id: Value,
    generation: u64,
    cancel_token: CancellationToken,
    provider_thread_id: Option<String>,
    turn_id: Option<String>,
    questions: Vec<Value>,
    auto_resolve_cancel: Option<CancellationToken>,
    auto_resolve_deadline: Option<tokio::time::Instant>,
}

impl PendingRequest {
    fn cancel_auto_resolve(&self) {
        if let Some(cancel) = &self.auto_resolve_cancel {
            cancel.cancel();
        }
    }
}

fn is_codex_steer_turn_ended_error(error: &RuntimeError) -> bool {
    matches!(
        error,
        RuntimeError::Protocol(ProtocolError::RemoteRequest { method, .. })
            if method == "turn/steer"
    )
}

/// The model Codex runs for a request that names none: the one its configuration names, else
/// the one `model/list` marks as default. `None` when Codex reports neither.
async fn effective_default_model(connection: &JsonRpcConnection) -> Option<String> {
    if let Some(model) = bounded_lookup(connection, "config/read")
        .await
        .as_ref()
        .and_then(configured_model)
    {
        return Some(model);
    }
    let list = bounded_lookup(connection, "model/list").await?;
    reported_default_model(list.get("data")?.as_array()?)
}

/// How long a lookup made while a session opens may take. The provider supervisor awaits the
/// open for every session, so a Codex that does not answer must not hold it.
const DEFAULT_MODEL_LOOKUP_TIMEOUT: Duration = Duration::from_secs(5);

/// One request whose failure or silence means "unknown", never a failed launch.
async fn bounded_lookup(connection: &JsonRpcConnection, method: &str) -> Option<Value> {
    tokio::time::timeout(
        DEFAULT_MODEL_LOOKUP_TIMEOUT,
        connection.request(method, json!({})),
    )
    .await
    .ok()?
    .ok()
}

pub async fn probe_provider(
    connection: &JsonRpcConnection,
    version: &str,
    cwd: &str,
    custom_models: &[String],
) -> Result<CodexProviderSnapshot, RuntimeError> {
    connection
        .request("initialize", build_initialize_params(version))
        .await?;
    connection.notify_without_params("initialized").await?;
    let account = connection.request("account/read", json!({})).await?;

    let mut raw_models = Vec::new();
    let mut cursor: Option<String> = None;
    loop {
        let request_payload = cursor
            .as_ref()
            .map_or_else(|| json!({}), |value| json!({ "cursor": value }));
        let response = connection.request("model/list", request_payload).await?;
        raw_models.extend(
            response
                .get("data")
                .and_then(Value::as_array)
                .cloned()
                .ok_or_else(|| RuntimeError::InvalidPayload {
                    message: "model/list response missing data array".to_owned(),
                })?,
        );
        cursor = response
            .get("nextCursor")
            .and_then(Value::as_str)
            .map(str::to_owned);
        if cursor.is_none() {
            break;
        }
    }
    // What the "Codex default" entry is named after. A Codex without `config/read` names the
    // listed default.
    let configured = bounded_lookup(connection, "config/read")
        .await
        .as_ref()
        .and_then(configured_model);
    let models = parse_model_list_with_default(
        &json!({ "data": raw_models }),
        custom_models,
        configured.as_deref(),
    )
    .map_err(|message| RuntimeError::InvalidPayload { message })?;

    let skills_response = connection
        .request("skills/list", json!({ "cwds": [cwd] }))
        .await?;
    let skills = parse_skills_list_response(&skills_response, cwd)
        .map_err(|message| RuntimeError::InvalidPayload { message })?;

    Ok(CodexProviderSnapshot {
        account,
        version: Some(version.to_owned()),
        models,
        skills,
    })
}

async fn run_mcp_status_effects(
    runtime: Weak<RuntimeInner>,
    mut effects_rx: mpsc::UnboundedReceiver<McpStatusEffect>,
    cancellation: CancellationToken,
) {
    loop {
        let effect = tokio::select! {
            biased;
            () = cancellation.cancelled() => break,
            effect = effects_rx.recv() => match effect {
                Some(effect) => effect,
                None => break,
            },
        };
        match effect {
            McpStatusEffect::Snapshot(servers) => {
                let Some(inner) = runtime.upgrade() else {
                    break;
                };
                #[cfg(test)]
                if let Some((blocked, release)) =
                    inner.mcp_status_publication_barrier.lock().await.take()
                {
                    let _ = blocked.send(());
                    let _ = release.await;
                }
                CodexSessionRuntime { inner }
                    .emit(
                        "mcp.status.updated",
                        None,
                        None,
                        json!({ "servers": servers }),
                    )
                    .await;
            }
            McpStatusEffect::Complete(waiters) => {
                #[cfg(test)]
                if let Some(inner) = runtime.upgrade()
                    && let Some((blocked, release)) =
                        inner.mcp_status_completion_barrier.lock().await.take()
                {
                    let _ = blocked.send(());
                    let _ = release.await;
                }
                for waiter in waiters {
                    let _ = waiter.send(Ok(()));
                }
            }
        }
    }
}

fn mcp_status_error(message: String) -> RuntimeError {
    RuntimeError::InvalidPayload { message }
}

async fn await_mcp_status_completion(
    completion: impl std::future::Future<Output = Result<Result<(), String>, oneshot::error::RecvError>>,
) -> Result<(), RuntimeError> {
    completion
        .await
        .map_err(|_| mcp_status_error("MCP status actor dropped a completion waiter".to_owned()))?
        .map_err(mcp_status_error)
}

impl CodexSessionRuntime {
    pub fn new(
        options: CodexSessionOptions,
        connection: JsonRpcConnection,
        incoming: mpsc::UnboundedReceiver<IncomingEvent>,
    ) -> Self {
        Self::new_with_agent_activity_enabled(options, connection, incoming, true)
    }

    pub(crate) fn new_with_agent_activity_enabled(
        options: CodexSessionOptions,
        connection: JsonRpcConnection,
        incoming: mpsc::UnboundedReceiver<IncomingEvent>,
        agent_activity_enabled: bool,
    ) -> Self {
        let (events_tx, events_rx) = mpsc::unbounded_channel();
        let (reconciliation_hint_tx, reconciliation_hint_rx) =
            mpsc::channel(RECONCILIATION_HINT_CAPACITY);
        let reconciliation_cancellation = CancellationToken::new();
        let (mcp_status, mcp_status_rx) =
            McpStatusHandle::channel(MCP_STATUS_PRE_ROOT_BUFFER_LIMIT);
        let mcp_opening = mcp_status
            .reserve_open()
            .expect("fresh Codex MCP status mailbox accepts its opening");
        let (mcp_status_effects_tx, mcp_status_effects_rx) = mpsc::unbounded_channel();
        let turn_options = CodexTurnOptions {
            service_tier: options.service_tier.clone(),
            effort: options.effort.clone(),
        };
        let session = ProviderSession {
            provider: PROVIDER.to_owned(),
            status: "connecting".to_owned(),
            runtime_mode: options.runtime_mode,
            thread_id: options.thread_id.clone(),
            cwd: options.cwd.clone(),
            model: options.model.clone(),
            resume_cursor: options.resume_cursor.clone(),
            active_turn_id: None,
        };
        let initial_scope = RequestScope::new();
        let inner = Arc::new(RuntimeInner {
            options,
            turn_options: Mutex::new(turn_options),
            connection: Mutex::new((connection.clone(), initial_scope)),
            session: Mutex::new(session),
            events_tx,
            events_rx: Mutex::new(events_rx),
            event_counter: Mutex::new(0),
            next_reply_hold_id: std::sync::atomic::AtomicU64::new(1),
            active_request_scope: StdMutex::new(Some(initial_scope)),
            reply_event_hold: StdMutex::new(None),
            pending_requests: Mutex::new(HashMap::new()),
            answering_requests: StdMutex::new(HashSet::new()),
            wire_id_generations: StdMutex::new(HashMap::new()),
            stop_cancelled_generations: StdMutex::new(HashMap::new()),
            root_stop_decline_generations: StdMutex::new(HashMap::new()),
            stop_generation: std::sync::atomic::AtomicU64::new(0),
            stop_notify: tokio::sync::Notify::new(),
            stopped_turn_ids: StdMutex::new(VecDeque::new()),
            last_completed_turn_id: StdMutex::new(None),
            next_wire_id_generation: std::sync::atomic::AtomicU64::new(1),
            next_pending_instance_id: std::sync::atomic::AtomicU64::new(1),
            task: StdMutex::new(None),
            reconciliation_hint_tx,
            reconciliation_pending_hint: StdMutex::new(None),
            reconciliation_task: StdMutex::new(None),
            reconciliation_cancellation: reconciliation_cancellation.clone(),
            explicit_close: Mutex::new(false),
            history_mode: Mutex::new(None),
            reasoning_summary_parts: Mutex::new(HashMap::new()),
            compaction: StdMutex::new(CodexCompactionTag::default()),
            mcp_status: mcp_status.clone(),
            mcp_opening: Mutex::new(Some(mcp_opening)),
            mcp_status_actor_task: StdMutex::new(None),
            mcp_status_effect_task: StdMutex::new(None),
            #[cfg(test)]
            mcp_status_publication_barrier: Mutex::new(None),
            #[cfg(test)]
            mcp_status_completion_barrier: Mutex::new(None),
            #[cfg(test)]
            startup_response_events: StdMutex::new(None),
            activity: Mutex::new(RuntimeActivityState {
                agent_activity_enabled,
                tracker: CodexActivityTracker::new(None),
                next_receive_sequence: 0,
                next_reconciliation_sequence: 0,
                reconciled_root_thread_id: None,
                thread_list_support: ReconciliationMethodSupport::Unknown,
                thread_read_support: ReconciliationMethodSupport::Unknown,
                background_list_support: ReconciliationMethodSupport::Unknown,
                warned_incompatible_methods: HashSet::new(),
                warned_undecodable_replies: HashSet::new(),
                capabilities: ActivityCapabilities {
                    actors: true,
                    attributed_activity: true,
                    background_work: false,
                    history_recovery: ActivityHistoryRecovery::Bounded,
                    terminal_observation: false,
                    targeted_actor_cancellation: true,
                },
                reconciliation_epoch: 0,
                reconciliation_pass_cancellation: CancellationToken::new(),
                pending_hinted_descendants: VecDeque::new(),
                pending_hinted_descendant_ids: HashSet::new(),
                resolved_hinted_descendant_ids: HashSet::new(),
                hint_source_versions: HashMap::new(),
                pending_reconciliation_mutations: Vec::new(),
                pending_reconciliation_controls: Vec::new(),
                control_revision: 0,
                control_revision_exhausted: false,
                live_control_revisions: HashMap::new(),
                pending_reconciliation_topology_valid: true,
            }),
        });
        let runtime = Self { inner };
        let actor_task = tokio::spawn(run_actor(mcp_status_rx, mcp_status_effects_tx));
        let effect_task = tokio::spawn(run_mcp_status_effects(
            Arc::downgrade(&runtime.inner),
            mcp_status_effects_rx,
            reconciliation_cancellation,
        ));
        *runtime
            .inner
            .mcp_status_actor_task
            .lock()
            .expect("Codex MCP status actor task mutex poisoned") = Some(actor_task);
        *runtime
            .inner
            .mcp_status_effect_task
            .lock()
            .expect("Codex MCP status effect task mutex poisoned") = Some(effect_task);
        runtime.start_reconciliation_worker(reconciliation_hint_rx);
        let previous = runtime.attach_incoming_with_scope(connection, incoming, initial_scope);
        debug_assert!(previous.is_none());
        runtime
    }

    pub async fn set_agent_activity_enabled(&self, enabled: bool) {
        let root_thread_id = self.inner.session.lock().await.resume_cursor.clone();
        let should_reconcile = {
            let mut activity = self.inner.activity.lock().await;
            if activity.agent_activity_enabled == enabled {
                return;
            }
            activity.agent_activity_enabled = enabled;
            activity.reconciliation_epoch = activity.reconciliation_epoch.wrapping_add(1);
            activity.reconciliation_pass_cancellation.cancel();
            activity.reconciliation_pass_cancellation = CancellationToken::new();
            activity.tracker = CodexActivityTracker::new(root_thread_id.as_deref());
            activity.clear_pending_hinted_descendants();
            activity.clear_hint_freshness();
            activity.pending_reconciliation_mutations.clear();
            activity.pending_reconciliation_controls.clear();
            activity.control_revision = 0;
            activity.control_revision_exhausted = false;
            activity.live_control_revisions.clear();
            activity.pending_reconciliation_topology_valid = true;
            if enabled {
                activity.tracker.begin_detail_baseline();
            }
            activity.reconciled_root_thread_id = None;
            self.inner
                .reconciliation_pending_hint
                .lock()
                .expect("Codex reconciliation pending-hint mutex poisoned")
                .take();
            enabled && root_thread_id.is_some()
        };
        if should_reconcile {
            self.request_reconciliation(true).await;
        }
    }

    pub async fn set_turn_options(&self, service_tier: Option<String>, effort: Option<String>) {
        *self.inner.turn_options.lock().await = CodexTurnOptions {
            service_tier,
            effort,
        };
    }

    /// Checks the turn's options against Codex's model list, which, as in the catalog, also
    /// offers the instance's `custom_models` with the options of the first listed model.
    /// `provider_label` is the instance's label, which the refusal for a model offered by neither
    /// names.
    pub async fn validate_turn_options(
        &self,
        service_tier: Option<&str>,
        effort: Option<&str>,
        provider_label: &str,
        custom_models: &[String],
    ) -> Result<(), RuntimeError> {
        if service_tier.is_none() && effort.is_none() {
            return Ok(());
        }
        let model = self
            .inner
            .session
            .lock()
            .await
            .model
            .clone()
            .ok_or_else(|| RuntimeError::InvalidPayload {
                message: "Codex did not report the initialized model".to_owned(),
            })?;
        let connection = self.current_connection().await;
        let mut data = Vec::new();
        let mut cursor = None;
        loop {
            let response = connection
                .request(
                    "model/list",
                    cursor
                        .as_ref()
                        .map_or_else(|| json!({}), |value| json!({ "cursor": value })),
                )
                .await?;
            data.extend(
                response
                    .get("data")
                    .and_then(Value::as_array)
                    .cloned()
                    .ok_or_else(|| RuntimeError::InvalidPayload {
                        message: "model/list response missing data array".to_owned(),
                    })?,
            );
            cursor = response
                .get("nextCursor")
                .and_then(Value::as_str)
                .map(str::to_owned);
            if cursor.is_none() {
                break;
            }
        }
        let models = parse_model_list_response(&json!({ "data": data }), custom_models)
            .map_err(|message| RuntimeError::InvalidPayload { message })?;
        let capabilities = models
            .into_iter()
            .find(|candidate| candidate.slug == model)
            .map(|candidate| candidate.capabilities)
            .ok_or_else(|| {
                RuntimeError::UnsupportedOption(RefusedOption::new(
                    format!("Codex did not advertise capabilities for model {model}"),
                    model_unavailable_refusal(&model, provider_label),
                ))
            })?;
        for (id, value) in [("serviceTier", service_tier), ("reasoningEffort", effort)] {
            let Some(value) = value else {
                continue;
            };
            let descriptor = capabilities
                .get("optionDescriptors")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .find(|descriptor| descriptor.get("id").and_then(Value::as_str) == Some(id));
            let supported = descriptor
                .and_then(|descriptor| descriptor.get("options"))
                .and_then(Value::as_array)
                .is_some_and(|options| {
                    options
                        .iter()
                        .any(|option| option.get("id").and_then(Value::as_str) == Some(value))
                });
            if !supported {
                let label = descriptor
                    .and_then(|descriptor| descriptor.get("label"))
                    .and_then(Value::as_str)
                    .unwrap_or_else(|| turn_option_label(id));
                let value_label = if id == "reasoningEffort" {
                    reasoning_effort_label(value)
                } else {
                    value
                };
                return Err(RuntimeError::UnsupportedOption(RefusedOption::new(
                    format!("Codex model {model} does not advertise {id}={value}"),
                    unsupported_option_refusal(&format!("{label} {value_label}")),
                )));
            }
        }
        Ok(())
    }

    pub async fn start(&self) -> Result<ProviderSession, RuntimeError> {
        let mcp_completion = self.claim_mcp_opening().await?;
        self.start_with_mcp_opening(mcp_completion).await
    }

    #[cfg(test)]
    pub(crate) fn observe_startup_responses_for_test(
        &self,
        initialize_response_ready: Arc<FixtureEvent>,
        thread_response_ready: Arc<FixtureEvent>,
    ) {
        *self
            .inner
            .startup_response_events
            .lock()
            .expect("Codex startup response event mutex poisoned") =
            Some((initialize_response_ready, thread_response_ready));
    }

    #[cfg(test)]
    pub(crate) async fn observe_initialize_request_queued_for_test(
        &self,
        event: Arc<FixtureEvent>,
    ) {
        self.inner
            .connection
            .lock()
            .await
            .0
            .observe_request_queued_for_test("initialize", event);
    }

    #[cfg(test)]
    fn publish_initialize_response_ready(&self) {
        if let Some((event, _)) = self
            .inner
            .startup_response_events
            .lock()
            .expect("Codex startup response event mutex poisoned")
            .as_ref()
        {
            event.publish();
        }
    }

    #[cfg(test)]
    fn publish_thread_response_ready(&self) {
        if let Some((_, event)) = self
            .inner
            .startup_response_events
            .lock()
            .expect("Codex startup response event mutex poisoned")
            .as_ref()
        {
            event.publish();
        }
    }

    async fn claim_mcp_opening(&self) -> Result<McpOpenCompletion, RuntimeError> {
        let reservation = self.inner.mcp_opening.lock().await.take();
        let completion = if let Some(reservation) = reservation {
            reservation
                .into_completion()
                .await
                .map_err(mcp_status_error)?
        } else {
            self.inner
                .mcp_status
                .begin_open()
                .await
                .map_err(mcp_status_error)?
        };
        Ok(completion)
    }

    async fn start_with_mcp_opening(
        &self,
        mcp_completion: McpOpenCompletion,
    ) -> Result<ProviderSession, RuntimeError> {
        self.emit("session.connecting", None, None, json!({})).await;
        let connection = self.current_connection().await;
        let open_payload = json!({
            "cwd": self.inner.options.cwd,
            "approvalPolicy": match self.inner.options.runtime_mode {
                CodexRuntimeMode::ApprovalRequired => "untrusted",
                CodexRuntimeMode::AutoAcceptEdits => "on-request",
                CodexRuntimeMode::FullAccess => "never",
                CodexRuntimeMode::CodeReview => "never",
            },
            "sandbox": match self.inner.options.runtime_mode {
                CodexRuntimeMode::ApprovalRequired => "read-only",
                CodexRuntimeMode::AutoAcceptEdits => "workspace-write",
                CodexRuntimeMode::FullAccess => "danger-full-access",
                CodexRuntimeMode::CodeReview => "read-only",
            },
            "model": self.inner.options.model,
            "serviceTier": self.inner.options.service_tier,
        });

        let resume_thread_id = self
            .inner
            .session
            .lock()
            .await
            .resume_cursor
            .clone()
            .or_else(|| self.inner.options.resume_cursor.clone());

        let open_result = async {
            connection
                .request(
                    "initialize",
                    build_initialize_params(&self.inner.options.version),
                )
                .await?;
            #[cfg(test)]
            self.publish_initialize_response_ready();
            connection.notify_without_params("initialized").await?;
            let opened = if let Some(resume_thread_id) = resume_thread_id {
                // A thread resumed without a model keeps the one it ran before (measured on
                // codex-cli 0.169.0). "No model chosen" means Codex's default, so a resume
                // names the model a new thread would run. When Codex reports none, it names none.
                let resume_model = match self.inner.options.model.clone() {
                    Some(model) => Some(model),
                    None => effective_default_model(&connection).await,
                };
                match connection
                    .request(
                        "thread/resume",
                        json!({
                            "threadId": resume_thread_id,
                            "cwd": self.inner.options.cwd,
                            "approvalPolicy": match self.inner.options.runtime_mode {
                                CodexRuntimeMode::ApprovalRequired => "untrusted",
                                CodexRuntimeMode::AutoAcceptEdits => "on-request",
                                CodexRuntimeMode::FullAccess => "never",
                                CodexRuntimeMode::CodeReview => "never",
                            },
                            "sandbox": match self.inner.options.runtime_mode {
                                CodexRuntimeMode::ApprovalRequired => "read-only",
                                CodexRuntimeMode::AutoAcceptEdits => "workspace-write",
                                CodexRuntimeMode::FullAccess => "danger-full-access",
                                CodexRuntimeMode::CodeReview => "read-only",
                            },
                            "model": resume_model,
                            "serviceTier": self.inner.options.service_tier,
                        }),
                    )
                    .await
                {
                    Ok(response) => response,
                    Err(ProtocolError::RemoteRequest { message, .. })
                        if is_recoverable_thread_resume_error(&message) =>
                    {
                        connection.request("thread/start", open_payload).await?
                    }
                    Err(error) => return Err(error.into()),
                }
            } else {
                connection.request("thread/start", open_payload).await?
            };
            #[cfg(test)]
            self.publish_thread_response_ready();
            let provider_thread_id = opened
                .get("thread")
                .and_then(|thread| thread.get("id"))
                .and_then(Value::as_str)
                .ok_or_else(|| RuntimeError::InvalidPayload {
                    message: "thread/start response missing thread.id".to_owned(),
                })?
                .to_owned();
            Ok::<_, RuntimeError>((opened, provider_thread_id))
        }
        .await;
        let (opened, provider_thread_id) = match open_result {
            Ok(opened) => opened,
            Err(error) => {
                mcp_completion.cancel().await;
                return Err(error);
            }
        };

        let mut session = self.inner.session.lock().await;
        session.status = "ready".to_owned();
        session.cwd = opened
            .get("cwd")
            .and_then(Value::as_str)
            .unwrap_or(&self.inner.options.cwd)
            .to_owned();
        session.model = opened
            .get("model")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .or_else(|| self.inner.options.model.clone());
        session.resume_cursor = Some(provider_thread_id.clone());
        drop(session);
        *self.inner.history_mode.lock().await = thread_history_mode(opened.get("thread"));
        let mut activity = self.inner.activity.lock().await;
        if activity.agent_activity_enabled {
            activity.install_root_thread_id(&provider_thread_id);
        }
        drop(activity);

        self.inner
            .mcp_status
            .bind_root(provider_thread_id)
            .await
            .map_err(mcp_status_error)?;
        await_mcp_status_completion(mcp_completion).await?;
        self.emit("session.ready", None, None, json!({})).await;
        Ok(self.inner.session.lock().await.clone())
    }

    /// Shows the person one warning line in the thread.
    pub async fn warn(&self, message: &str) {
        self.emit("runtime.warning", None, None, json!({ "message": message }))
            .await;
    }

    pub async fn refresh_mcp_status(&self) {
        let completion = match self.inner.mcp_status.refresh().await {
            Ok(completion) => completion,
            Err(message) => {
                self.emit("runtime.warning", None, None, json!({ "message": message }))
                    .await;
                return;
            }
        };
        if let Err(error) = await_mcp_status_completion(completion).await {
            self.emit(
                "runtime.warning",
                None,
                None,
                json!({ "message": error.to_string() }),
            )
            .await;
        }
    }

    pub async fn reconnect(
        &self,
        connection: JsonRpcConnection,
        incoming: mpsc::UnboundedReceiver<IncomingEvent>,
    ) -> Result<ProviderSession, RuntimeError> {
        *self.inner.explicit_close.lock().await = false;
        {
            let mut activity = self.inner.activity.lock().await;
            activity.reconciliation_epoch = activity.reconciliation_epoch.wrapping_add(1);
            activity.reconciliation_pass_cancellation.cancel();
            activity.reconciliation_pass_cancellation = CancellationToken::new();
            activity.hint_source_versions.clear();
        }
        // Retire `active_request_scope` under `session` BEFORE detaching the old incoming task so
        // any concurrent `send_turn_inner` / `steer_turn_inner` holding `session` either finishes
        // enqueueing before detach or observes the retired scope before enqueueing (#451, #456).
        {
            let _session = self.inner.session.lock().await;
            *self
                .inner
                .active_request_scope
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
            self.inner.stop_notify.notify_waiters();
        }
        if let Some(previous) = self.detach_incoming() {
            let _ = previous.await;
        }
        self.retire_reply_event_hold().await;
        let mcp_completion = self.claim_mcp_opening().await?;
        let new_scope = RequestScope::new();
        {
            let mut conn_slot = self.inner.connection.lock().await;
            *conn_slot = (connection.clone(), new_scope);
            let previous = self.attach_incoming_with_scope(connection, incoming, new_scope);
            debug_assert!(previous.is_none());
        }
        let resume_cursor = self.inner.session.lock().await.resume_cursor.clone();
        self.inner.options_resume_cursor_set(resume_cursor).await;
        let session = self.start_with_mcp_opening(mcp_completion).await?;
        self.request_reconciliation_immediate().await;
        Ok(session)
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

    fn next_pending_instance_id(&self) -> u64 {
        self.inner
            .next_pending_instance_id
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    }

    pub async fn send_turn(
        &self,
        input: Option<String>,
        attachments: Vec<Value>,
        interaction_mode: Option<String>,
        client_user_message_id: Option<String>,
    ) -> Result<TurnStartResult, RuntimeError> {
        self.send_turn_inner(
            input,
            attachments,
            interaction_mode,
            client_user_message_id,
            true,
            None,
            None,
        )
        .await
        .map_err(SendTurnOutcomeError::into_runtime_error)
    }

    async fn current_connection(&self) -> JsonRpcConnection {
        self.inner.connection.lock().await.0.clone()
    }

    async fn current_connection_with_scope(&self) -> (JsonRpcConnection, RequestScope) {
        self.inner.connection.lock().await.clone()
    }

    async fn cleanup_stopped_followup_turn(
        &self,
        scope: RequestScope,
        connection: &JsonRpcConnection,
        provider_thread_id: &str,
        turn_id: &str,
    ) -> tokio::task::JoinHandle<bool> {
        let wire_requests_to_decline = {
            let mut pending = self.inner.pending_requests.lock().await;
            self.record_stopped_turn(scope, turn_id);
            let matching_ids = pending
                .iter()
                .filter(|(_, entry)| {
                    entry.scope == scope && entry.turn_id.as_deref() == Some(turn_id)
                })
                .map(|(request_id, _)| request_id.clone())
                .collect::<Vec<_>>();
            let drained = matching_ids
                .into_iter()
                .filter_map(|request_id| {
                    pending.remove(&request_id).map(|entry| (request_id, entry))
                })
                .collect::<Vec<_>>();
            let mut keep_wire_keys = std::collections::HashSet::new();
            let mut wire_requests_to_decline = Vec::new();
            for (request_id, entry) in drained {
                entry.cancel_auto_resolve();
                let kind = entry.kind;
                let entry_turn_id = entry.turn_id.clone();
                if kind == PendingRequestKind::AsyncQuestion {
                    entry.cancel_token.cancel();
                } else {
                    keep_wire_keys.insert((
                        entry.scope,
                        entry.wire_id.to_string(),
                        entry.generation,
                    ));
                    wire_requests_to_decline.push(entry);
                }
                match kind {
                    PendingRequestKind::CommandApproval
                    | PendingRequestKind::FileChangeApproval => {
                        self.emit(
                            "request.resolved",
                            entry_turn_id,
                            Some(request_id),
                            json!({
                                "requestType": request_type(kind),
                                "decision": "expired",
                                "reason": "interrupted",
                            }),
                        )
                        .await;
                    }
                    PendingRequestKind::UserInput | PendingRequestKind::AsyncQuestion => {
                        self.emit(
                            "user-input.expired",
                            entry_turn_id,
                            Some(request_id),
                            json!({ "reason": "interrupted" }),
                        )
                        .await;
                    }
                }
            }
            let mut gens = self
                .inner
                .wire_id_generations
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let mut root_stop_declines = self
                .inner
                .root_stop_decline_generations
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            // Cancel ONLY already-claimed user replies for `(scope, turn_id)` (never unclaimed
            // incoming requests whose `handle_request` is about to inspect `is_turn_stopped` and
            // send the sole wire decline!). Record cancelled claimed generations in
            // `root_stop_decline_generations` so their reply handler emits a replacement decline
            // if cancelled before byte 0 (#451, #456).
            let to_cancel = gens
                .iter()
                .filter(|(key, (gen_id, _, _, entry_turn_id, claimed))| {
                    *claimed
                        && key.0 == scope
                        && entry_turn_id.as_deref() == Some(turn_id)
                        && !keep_wire_keys.contains(&(key.0, key.1.clone(), *gen_id))
                })
                .map(|(key, _)| key.clone())
                .collect::<Vec<_>>();
            for key in to_cancel {
                if let Some((gen_id, token, entry_thread_id, entry_turn_id, _)) = gens.remove(&key)
                {
                    root_stop_declines
                        .insert((key.0, key.1, gen_id), (entry_thread_id, entry_turn_id));
                    token.cancel();
                }
            }
            wire_requests_to_decline
        };
        // Decline any drained wire requests directly on the originating connection so even if
        // Codex rejects or times out on `turn/interrupt`, the peer is never left blocked on a
        // locally expired card (#451, #456).
        for entry in wire_requests_to_decline {
            let wire_key = entry.wire_id.to_string();
            let reply = match entry.kind {
                PendingRequestKind::CommandApproval | PendingRequestKind::FileChangeApproval => {
                    json!({ "decision": "decline" })
                }
                PendingRequestKind::UserInput => json!({ "answers": {} }),
                PendingRequestKind::AsyncQuestion => continue,
            };
            let entry_connection = entry.connection.as_ref().unwrap_or(connection);
            match entry_connection
                .respond_cancellable(entry.wire_id, reply, Some(entry.cancel_token))
                .await
            {
                Ok(rx) => {
                    self.spawn_wire_id_generation_cleanup(
                        entry.scope,
                        wire_key,
                        entry.generation,
                        rx,
                    );
                }
                Err(_) => {
                    self.clear_wire_id_generation_if_current(
                        entry.scope,
                        &wire_key,
                        entry.generation,
                    );
                }
            }
        }
        // Enqueue `turn/interrupt` synchronously onto the originating connection and await its
        // acknowledgement with a bounded timeout in a detached task so neither `followup_guard`
        // nor the answer handler can hang on a stalled peer, while rejections and timeouts are
        // surfaced explicitly (#451, #456).
        let pending_interrupt = match connection
            .enqueue_request(
                "turn/interrupt",
                json!({
                    "threadId": provider_thread_id,
                    "turnId": turn_id,
                }),
            )
            .await
        {
            Ok(pending) => pending,
            Err(ProtocolError::Closed { .. }) => {
                // Transport is already closed: treat as indeterminate so reconciliation never
                // reinserts an undeliverable card onto a dead connection (#451, #456).
                return tokio::spawn(async { false });
            }
            Err(error) => {
                tracing::warn!(
                    provider = PROVIDER,
                    turn_id,
                    error = %error,
                    "failed to enqueue turn/interrupt for stopped Codex follow-up turn"
                );
                return tokio::spawn(async { false });
            }
        };
        let runtime = self.clone();
        let conn = connection.clone();
        let turn_id_owned = turn_id.to_owned();
        tokio::spawn(async move {
            match tokio::time::timeout(FOLLOWUP_INTERRUPT_TIMEOUT, pending_interrupt.wait(None))
                .await
            {
                Ok(Ok(_)) => true,
                Ok(Err(ProtocolError::Closed { .. })) => false,
                Ok(Err(error)) => {
                    tracing::warn!(
                        provider = PROVIDER,
                        turn_id = %turn_id_owned,
                        error = %error,
                        "Codex rejected turn/interrupt for stopped follow-up turn"
                    );
                    if runtime.is_request_scope_active(scope) {
                        runtime
                            .emit(
                                "runtime.warning",
                                Some(turn_id_owned),
                                None,
                                json!({
                                    "message": format!(
                                        "Codex rejected interrupting a stopped follow-up turn: {error}"
                                    ),
                                }),
                            )
                            .await;
                    }
                    false
                }
                Err(_) => {
                    tracing::warn!(
                        provider = PROVIDER,
                        turn_id = %turn_id_owned,
                        timeout_secs = FOLLOWUP_INTERRUPT_TIMEOUT.as_secs(),
                        "Codex timed out while interrupting a stopped follow-up turn"
                    );
                    if runtime.is_request_scope_active(scope) {
                        runtime
                            .emit(
                                "runtime.warning",
                                Some(turn_id_owned),
                                None,
                                json!({
                                    "message": "Codex timed out while interrupting a stopped follow-up turn; closing connection.",
                                }),
                            )
                            .await;
                    }
                    // Fail-close the hung originating connection so `IncomingEvent::Closed` is
                    // delivered and the runtime clears any active follow-up turn state even if
                    // reconnect already moved `active_request_scope` (#451, #456).
                    conn.close_with_failure(
                        "Codex timed out while interrupting a stopped follow-up turn".to_owned(),
                    )
                    .await;
                    false
                }
            }
        })
    }

    fn is_async_fence_stale(
        &self,
        fence: &AsyncQuestionFence<'_>,
        current_scope: Option<RequestScope>,
    ) -> bool {
        self.inner
            .stop_generation
            .load(std::sync::atomic::Ordering::Acquire)
            != fence.stop_gen
            || current_scope.is_some_and(|scope| scope != fence.scope)
            || !self.is_request_scope_active(fence.scope)
            || fence
                .owning_turn_id
                .is_some_and(|tid| self.is_turn_stopped(fence.scope, tid))
    }

    #[allow(clippy::too_many_arguments)]
    async fn send_turn_inner(
        &self,
        input: Option<String>,
        attachments: Vec<Value>,
        interaction_mode: Option<String>,
        client_user_message_id: Option<String>,
        expire_async_questions: bool,
        async_fence: Option<AsyncQuestionFence<'_>>,
        response_timeout: Option<Duration>,
    ) -> Result<TurnStartResult, SendTurnOutcomeError> {
        let superseded_ids = if expire_async_questions {
            self.inner
                .pending_requests
                .lock()
                .await
                .iter()
                .filter(|(_, entry)| entry.kind == PendingRequestKind::AsyncQuestion)
                .map(|(request_id, entry)| (request_id.clone(), entry.instance_id))
                .collect::<Vec<_>>()
        } else {
            Vec::new()
        };
        let provider_thread_id = self
            .provider_thread_id()
            .await
            .map_err(SendTurnOutcomeError::Runtime)?;
        let turn_options = self.inner.turn_options.lock().await.clone();
        let (connection, scope) = self.current_connection_with_scope().await;
        // Check `async_fence` (Stop generation, originating RequestScope, and owning turn
        // termination) AND enqueue `"turn/start"` while holding `session` so Stop, reconnect, or
        // failed/interrupted completion cannot slip in between check and wire enqueue (#451, #456).
        let pending_response = {
            let session_guard = self.inner.session.lock().await;
            if let Some(ref fence) = async_fence
                && self.is_async_fence_stale(fence, Some(scope))
            {
                return Err(SendTurnOutcomeError::Runtime(
                    RuntimeError::PendingRequestNotFound {
                        request_id: fence.request_id.to_owned(),
                    },
                ));
            }
            let payload = build_turn_start_params(&BuildTurnStartInput {
                thread_id: provider_thread_id.clone(),
                runtime_mode: self.inner.options.runtime_mode,
                client_user_message_id,
                prompt: input,
                attachments,
                model: self.inner.options.model.clone(),
                reported_model: session_guard.model.clone(),
                service_tier: turn_options.service_tier,
                effort: turn_options.effort,
                interaction_mode,
            });
            connection
                .enqueue_request("turn/start", payload)
                .await
                .map_err(|err| SendTurnOutcomeError::Runtime(err.into()))?
        };
        let response = if let Some(timeout_dur) = response_timeout {
            // Keep ownership of `rx` across `tokio::time::timeout(..., &mut rx)` so even if
            // `tx.send(result)` lands right at the deadline, the timeout branch still consumes
            // `rx` and never loses a late `turn.id` (#451, #456).
            let (tx, mut rx) = tokio::sync::oneshot::channel();
            tokio::spawn(async move {
                let result = pending_response.wait(None).await;
                let _ = tx.send(result);
            });
            match tokio::time::timeout(timeout_dur, &mut rx).await {
                Ok(Ok(result)) => {
                    result.map_err(|err| SendTurnOutcomeError::Runtime(err.into()))?
                }
                Ok(Err(_)) => {
                    return Err(SendTurnOutcomeError::Runtime(
                        RuntimeError::InvalidPayload {
                            message: "Codex follow-up turn watcher exited unexpectedly.".to_owned(),
                        },
                    ));
                }
                Err(_) => {
                    return Err(SendTurnOutcomeError::TimedOut(PendingFollowupTimeout {
                        rx,
                        scope,
                        connection,
                        provider_thread_id,
                    }));
                }
            }
        } else {
            pending_response
                .wait(None)
                .await
                .map_err(|err| SendTurnOutcomeError::Runtime(err.into()))?
        };
        let turn_id = response
            .get("turn")
            .and_then(|turn| turn.get("id"))
            .and_then(Value::as_str)
            .ok_or_else(|| {
                SendTurnOutcomeError::Runtime(RuntimeError::InvalidPayload {
                    message: "turn/start response missing turn.id".to_owned(),
                })
            })?
            .to_owned();
        if !superseded_ids.is_empty() {
            let superseded = {
                let mut pending = self.inner.pending_requests.lock().await;
                superseded_ids
                    .into_iter()
                    .filter_map(|(request_id, instance_id)| {
                        let matches = pending
                            .get(&request_id)
                            .is_some_and(|entry| entry.instance_id == instance_id);
                        if matches {
                            pending.remove(&request_id).map(|entry| (request_id, entry))
                        } else {
                            None
                        }
                    })
                    .collect::<Vec<_>>()
            };
            for (request_id, entry) in superseded {
                entry.cancel_auto_resolve();
                entry.cancel_token.cancel();
                self.clear_wire_id_generation_if_current(
                    entry.scope,
                    &entry.wire_id.to_string(),
                    entry.generation,
                );
                self.emit(
                    "user-input.expired",
                    entry.turn_id,
                    Some(request_id),
                    json!({ "reason": "superseded" }),
                )
                .await;
            }
        }
        // Check `async_fence` AND install `active_turn_id` under ONE `session` lock so Stop,
        // reconnect, or failed completion cannot run in between and miss `turn_id` (#451, #456).
        let mut session = self.inner.session.lock().await;
        if let Some(ref fence) = async_fence
            && self.is_async_fence_stale(fence, Some(scope))
        {
            drop(session);
            // Stop/reconnect/failure ran while `turn/start` was awaiting its `turn.id`: record
            // `(scope, turn_id)` as stopped, expire & decline any already-opened pending requests
            // for it, and enqueue a bounded `turn/interrupt` (#451, #456).
            drop(
                self.cleanup_stopped_followup_turn(
                    scope,
                    &connection,
                    &provider_thread_id,
                    &turn_id,
                )
                .await,
            );
            return Err(SendTurnOutcomeError::Runtime(
                RuntimeError::PendingRequestNotFound {
                    request_id: fence.request_id.to_owned(),
                },
            ));
        }
        if session.status != "running" || session.active_turn_id.is_none() {
            session.active_turn_id = Some(turn_id.clone());
        }
        session.status = "running".to_owned();
        Ok(TurnStartResult {
            thread_id: session.thread_id.clone(),
            turn_id,
            resume_cursor: session.resume_cursor.clone(),
        })
    }

    pub async fn steer_turn(
        &self,
        input: Option<String>,
        attachments: Vec<Value>,
        expected_turn_id: String,
        client_user_message_id: Option<String>,
    ) -> Result<String, RuntimeError> {
        self.steer_turn_inner(
            input,
            attachments,
            expected_turn_id,
            client_user_message_id,
            None,
        )
        .await
    }

    async fn steer_turn_inner(
        &self,
        input: Option<String>,
        attachments: Vec<Value>,
        expected_turn_id: String,
        client_user_message_id: Option<String>,
        async_fence: Option<AsyncQuestionFence<'_>>,
    ) -> Result<String, RuntimeError> {
        let thread_id = self.provider_thread_id().await?;
        let payload = build_turn_steer_params(
            &thread_id,
            input.as_deref(),
            &attachments,
            &expected_turn_id,
            client_user_message_id.as_deref(),
        );
        let (connection, scope) = self.current_connection_with_scope().await;
        let pending_response = {
            let _session_guard = self.inner.session.lock().await;
            if let Some(ref fence) = async_fence
                && self.is_async_fence_stale(fence, Some(scope))
            {
                return Err(RuntimeError::PendingRequestNotFound {
                    request_id: fence.request_id.to_owned(),
                });
            }
            connection.enqueue_request("turn/steer", payload).await?
        };
        let response = pending_response.wait(None).await?;
        response
            .get("turnId")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .map(str::to_owned)
            .ok_or_else(|| RuntimeError::InvalidPayload {
                message: "turn/steer response missing turnId".to_owned(),
            })
    }

    /// Pages the thread newest first for the user message delivered with `delivery_key`. Absent
    /// is proven only by the last page; a thread that cannot be paged to its end is an error, so
    /// a delivered message is never sent twice.
    pub async fn delivery_exists(&self, delivery_key: &str) -> Result<bool, RuntimeError> {
        let provider_thread_id = self.provider_thread_id().await?;
        let connection = self.current_connection().await;
        let invalid = |message| RuntimeError::InvalidPayload { message };
        let mut cursor: Option<String> = None;
        let mut seen_cursors = HashSet::new();
        for _ in 0..DELIVERY_READBACK_PAGE_LIMIT {
            let mut params = json!({
                "threadId": provider_thread_id,
                "limit": CODEX_HISTORY_TURNS_PAGE_LIMIT,
                "sortDirection": "desc",
                "itemsView": "full",
            });
            if let Some(cursor) = &cursor {
                params["cursor"] = json!(cursor);
            }
            let page = connection.request("thread/turns/list", params).await?;
            let (turns, next_cursor) = decode_turns_page(page).map_err(invalid)?;
            if delivery_key_in_turns(&turns, delivery_key).map_err(invalid)? {
                return Ok(true);
            }
            let Some(next_cursor) = next_cursor else {
                return Ok(false);
            };
            if !seen_cursors.insert(next_cursor.clone()) {
                return Err(invalid(
                    "thread/turns/list repeated a cursor before the last page".to_owned(),
                ));
            }
            cursor = Some(next_cursor);
        }
        Err(invalid(format!(
            "thread/turns/list had more than {DELIVERY_READBACK_PAGE_LIMIT} pages"
        )))
    }

    pub async fn set_goal(&self, objective: &str) -> Result<(), RuntimeError> {
        let objective = objective.trim();
        if objective.is_empty() || objective.chars().count() > 4_000 {
            return Err(RuntimeError::InvalidPayload {
                message: "goal objective must contain between 1 and 4000 characters".to_owned(),
            });
        }
        let provider_thread_id = self.provider_thread_id().await?;
        self.current_connection()
            .await
            .request(
                "thread/goal/set",
                json!({
                    "threadId": provider_thread_id,
                    "objective": objective,
                    "status": "active",
                }),
            )
            .await?;
        Ok(())
    }

    /// Asks Codex to compact the thread's conversation. Codex answers `{}` at once and reports the
    /// compaction as a turn (`turn/started`, a `contextCompaction` item, `turn/completed`); the
    /// turn's id is returned when Codex started it before answering. A turn that was already
    /// active is not the compaction's.
    /// Asks Codex to compact the thread for BiBCode's compaction `compaction_id`: the root turn
    /// Codex starts next is that compaction's, and its `turn.started` and `turn.completed` carry
    /// the id. A request Codex refuses leaves no tag behind.
    pub async fn compact_thread_tagged(
        &self,
        compaction_id: String,
    ) -> Result<Option<String>, RuntimeError> {
        self.inner.compaction_tag().pending = Some(compaction_id);
        let result = self.compact_thread().await;
        if result.is_err() {
            self.inner.compaction_tag().pending = None;
        }
        result
    }

    pub async fn compact_thread(&self) -> Result<Option<String>, RuntimeError> {
        let provider_thread_id = self.provider_thread_id().await?;
        let active_before = self.inner.session.lock().await.active_turn_id.clone();
        self.current_connection()
            .await
            .request(
                "thread/compact/start",
                json!({ "threadId": provider_thread_id }),
            )
            .await?;
        let active_after = self.inner.session.lock().await.active_turn_id.clone();
        Ok(active_after.filter(|turn_id| active_before.as_ref() != Some(turn_id)))
    }

    pub async fn interrupt_turn(&self, turn_id: Option<String>) -> Result<(), RuntimeError> {
        let provider_thread_id = self.provider_thread_id().await?;
        // Check the live root turn under `session` + `pending_requests` before draining so:
        //  1. A delayed named Stop for an earlier turn A after turn B started never drains B's
        //     pending requests or sends `turn/interrupt` for A.
        //  2. An explicit Stop drains every open local pending entry (including `AsyncQuestion`,
        //     which SQLite already expired at admission so `holds_unsettled_work()` cannot stay
        //     stuck true).
        //  3. Any drained wire request not covered by a root `turn/interrupt` (either because the
        //     root turn already completed so `active_turn_id` is `None`, or because the request
        //     belongs to a child subagent thread) is explicitly declined on its wire ID so the
        //     child never stays blocked waiting for an expired card (#451, #456).
        let (active_turn_id, wire_requests_to_decline) = {
            let session = self.inner.session.lock().await;
            let live_turn_id = session.active_turn_id.clone();
            let targeting_other_turn = matches!(
                (turn_id.as_deref(), live_turn_id.as_deref()),
                (Some(requested), Some(live)) if requested != live
            );
            let active_turn_id = turn_id.clone().or(live_turn_id);
            let mut pending = self.inner.pending_requests.lock().await;
            let drained: Vec<(String, PendingRequest)> = if targeting_other_turn {
                let target_id = turn_id.as_deref();
                let matching_ids = pending
                    .iter()
                    .filter(|(_, entry)| entry.turn_id.as_deref() == target_id)
                    .map(|(request_id, _)| request_id.clone())
                    .collect::<Vec<_>>();
                matching_ids
                    .into_iter()
                    .filter_map(|request_id| {
                        pending.remove(&request_id).map(|entry| (request_id, entry))
                    })
                    .collect()
            } else {
                self.inner
                    .stop_generation
                    .fetch_add(1, std::sync::atomic::Ordering::Release);
                self.inner.stop_notify.notify_waiters();
                if let Some(current_scope) = self.current_request_scope() {
                    if let Some(ref tid) = active_turn_id {
                        self.record_stopped_turn(current_scope, tid);
                    } else if let Some((last_scope, last_tid)) = self
                        .inner
                        .last_completed_turn_id
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                        .clone()
                        && last_scope == current_scope
                    {
                        self.record_stopped_turn(current_scope, &last_tid);
                    }
                }
                pending.drain().collect()
            };
            let mut drained_wire_keys = std::collections::HashSet::with_capacity(drained.len());
            let mut keep_wire_keys = std::collections::HashSet::new();
            let mut wire_requests_to_decline = Vec::new();
            let mut terminated_events = Vec::with_capacity(drained.len());
            for (request_id, entry) in drained {
                entry.cancel_auto_resolve();
                terminated_events.push((request_id, entry.kind, entry.turn_id.clone()));
                if entry.kind == PendingRequestKind::AsyncQuestion {
                    entry.cancel_token.cancel();
                    continue;
                }
                let is_child_request = entry
                    .provider_thread_id
                    .as_deref()
                    .is_some_and(|tid| tid != provider_thread_id);
                let wire_key_tuple = (entry.scope, entry.wire_id.to_string(), entry.generation);
                if active_turn_id.is_none() || is_child_request {
                    keep_wire_keys.insert(wire_key_tuple);
                    wire_requests_to_decline.push(entry);
                } else {
                    entry.cancel_token.cancel();
                    drained_wire_keys.insert(wire_key_tuple);
                }
            }
            {
                // Lock `wire_id_generations` BEFORE `stop_cancelled_generations` (matching
                // `interrupt_targeted_turn`'s exact lock order) so an overlapping targeted child
                // Stop cannot move a claimed generation between our two reads and let the reply
                // handler restore a card after root Stop (#451, #456).
                let mut gens = self
                    .inner
                    .wire_id_generations
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                let mut root_stop_declines = self
                    .inner
                    .root_stop_decline_generations
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if !targeting_other_turn {
                    let mut stop_cancelled = self
                        .inner
                        .stop_cancelled_generations
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    for (k, v) in stop_cancelled.drain() {
                        root_stop_declines.insert(k, v);
                    }
                }
                let to_cancel = gens
                    .iter()
                    .filter(|(key, (gen_id, _, _, entry_turn_id, claimed))| {
                        let wire_key_tuple = (key.0, key.1.clone(), *gen_id);
                        if keep_wire_keys.contains(&wire_key_tuple) {
                            return false;
                        }
                        if targeting_other_turn {
                            (*claimed && entry_turn_id.as_deref() == turn_id.as_deref())
                                || drained_wire_keys.contains(&wire_key_tuple)
                        } else {
                            *claimed || drained_wire_keys.contains(&wire_key_tuple)
                        }
                    })
                    .map(|(key, _)| key.clone())
                    .collect::<Vec<_>>();
                for key in to_cancel {
                    if let Some((gen_id, token, entry_thread_id, entry_turn_id, claimed)) =
                        gens.remove(&key)
                    {
                        let is_child_request = entry_thread_id
                            .as_deref()
                            .is_some_and(|tid| tid != provider_thread_id);
                        if claimed && (active_turn_id.is_none() || is_child_request) {
                            root_stop_declines
                                .insert((key.0, key.1, gen_id), (entry_thread_id, entry_turn_id));
                        }
                        token.cancel();
                    }
                }
            }
            drop(session);
            // Emit ordered, idempotent termination events while still holding `pending_requests`
            // so a concurrent `request.opened` / `user-input.requested` (which also holds
            // `pending_requests` while emitting) can never appear after Stop's expiry (#451, #456).
            for (request_id, kind, turn_id) in terminated_events {
                match kind {
                    PendingRequestKind::CommandApproval
                    | PendingRequestKind::FileChangeApproval => {
                        self.emit(
                            "request.resolved",
                            turn_id,
                            Some(request_id),
                            json!({
                                "requestType": request_type(kind),
                                "decision": "expired",
                            }),
                        )
                        .await;
                    }
                    PendingRequestKind::UserInput | PendingRequestKind::AsyncQuestion => {
                        self.emit("user-input.expired", turn_id, Some(request_id), json!({}))
                            .await;
                    }
                }
            }
            (active_turn_id, wire_requests_to_decline)
        };
        let connection = self.current_connection().await;
        for entry in wire_requests_to_decline {
            let wire_key = entry.wire_id.to_string();
            let reply = match entry.kind {
                PendingRequestKind::CommandApproval | PendingRequestKind::FileChangeApproval => {
                    json!({ "decision": "decline" })
                }
                PendingRequestKind::UserInput => json!({ "answers": {} }),
                PendingRequestKind::AsyncQuestion => continue,
            };
            let entry_connection = entry.connection.as_ref().unwrap_or(&connection);
            match entry_connection
                .respond_cancellable(entry.wire_id, reply, Some(entry.cancel_token))
                .await
            {
                Ok(rx) => {
                    self.spawn_wire_id_generation_cleanup(
                        entry.scope,
                        wire_key,
                        entry.generation,
                        rx,
                    );
                }
                Err(_) => {
                    self.clear_wire_id_generation_if_current(
                        entry.scope,
                        &wire_key,
                        entry.generation,
                    );
                }
            }
        }
        let Some(active_turn_id) = active_turn_id else {
            return Ok(());
        };
        connection
            .request(
                "turn/interrupt",
                json!({
                    "threadId": provider_thread_id,
                    "turnId": active_turn_id,
                }),
            )
            .await?;
        Ok(())
    }

    pub async fn interrupt_targeted_turn(
        &self,
        thread_id: &str,
        turn_id: &str,
    ) -> Result<(), RuntimeError> {
        if !usable_native_id(thread_id) || !usable_native_id(turn_id) {
            return Err(RuntimeError::InvalidPayload {
                message:
                    "targeted native IDs must satisfy the non-empty 256-byte whitespace-free bound"
                        .to_owned(),
            });
        }
        let provider_thread_id = self.provider_thread_id().await?;
        if thread_id == provider_thread_id {
            return Err(RuntimeError::InvalidPayload {
                message: "the root provider thread cannot be targeted as a child".to_owned(),
            });
        }
        let is_current_target = self
            .inner
            .activity
            .lock()
            .await
            .tracker
            .is_current_target(thread_id, turn_id);
        if !is_current_target {
            return Err(RuntimeError::InvalidPayload {
                message: "the targeted child turn is not the current active turn".to_owned(),
            });
        }
        // Cancel only already-claimed in-flight unwritten replies for this child turn before
        // enqueueing `turn/interrupt`, preserving unclaimed entries (including any incoming
        // request still between generation registration and `pending_requests` insertion) so a
        // failed or rejected interrupt never invalidates a live child approval card (#451, #456).
        {
            let mut gens = self
                .inner
                .wire_id_generations
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let to_cancel = gens
                .iter()
                .filter(|(_, (_, _, entry_thread_id, entry_turn_id, claimed))| {
                    *claimed
                        && entry_turn_id.as_deref() == Some(turn_id)
                        && (entry_thread_id.is_none()
                            || entry_thread_id.as_deref() == Some(thread_id))
                })
                .map(|(key, _)| key.clone())
                .collect::<Vec<_>>();
            for key in to_cancel {
                if let Some((gen_id, token, entry_thread_id, entry_turn_id, _)) = gens.remove(&key)
                {
                    self.inner
                        .stop_cancelled_generations
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                        .insert((key.0, key.1, gen_id), (entry_thread_id, entry_turn_id));
                    token.cancel();
                }
            }
        }
        let connection = self.current_connection().await;
        connection
            .request(
                "turn/interrupt",
                json!({
                    "threadId": thread_id,
                    "turnId": turn_id,
                }),
            )
            .await?;
        Ok(())
    }

    /// Drops the newest `num_turns` turns from the Codex conversation history with
    /// `thread/revert`. Codex does not touch files; checkpoint revert restores them from
    /// BiBCode's own Git refs once this succeeds.
    pub async fn rollback_thread(&self, num_turns: u64) -> Result<(), RuntimeError> {
        if num_turns == 0 {
            return Ok(());
        }
        let provider_thread_id = self.provider_thread_id().await?;
        match self.inner.history_mode.lock().await.as_deref() {
            Some("paginated") => {}
            Some(_) => return Err(RuntimeError::RewindNeedsNewThread),
            None => return Err(RuntimeError::RewindNeedsNewerCodex),
        }
        let connection = self.current_connection().await;
        let rewind = async {
            let before_turn_id =
                oldest_rolled_back_turn_id(&connection, &provider_thread_id, num_turns).await?;
            Ok::<_, RuntimeError>(
                connection
                    .request(
                        "thread/revert",
                        json!({
                            "threadId": provider_thread_id,
                            "beforeTurnId": before_turn_id,
                        }),
                    )
                    .await?,
            )
        };
        let response = rewind.await.map_err(|error| match error {
            RuntimeError::Protocol(error) if error.is_missing_method() => {
                RuntimeError::RewindNeedsNewerCodex
            }
            error => error,
        })?;
        parse_thread_snapshot(&response)
            .map_err(|message| RuntimeError::InvalidPayload { message })?;
        let mut session = self.inner.session.lock().await;
        session.status = "ready".to_owned();
        session.active_turn_id = None;
        Ok(())
    }

    pub async fn shutdown(&self) -> Result<(), RuntimeError> {
        *self.inner.explicit_close.lock().await = true;
        // Retire the active scope and drain any in-flight reply-event hold atomically under
        // `session` -> `event_counter` BEFORE aborting the incoming reader so neither an
        // in-flight follow-up `turn/start` nor an explicit-close `Closed` guard can leave the
        // scope active or strand buffered events (#451, #456).
        {
            let mut session = self.inner.session.lock().await;
            session.active_turn_id = None;
            session.status = "closed".to_owned();
            let mut counter = self.inner.event_counter.lock().await;
            let taken = {
                *self
                    .inner
                    .active_request_scope
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
                self.inner.stop_notify.notify_waiters();
                self.inner
                    .reply_event_hold
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .take()
            };
            drop(session);
            if let Some(entry) = taken {
                self.drain_reply_event_hold_locked(&mut counter, entry, true);
            }
        }
        let task = self
            .inner
            .task
            .lock()
            .expect("Codex incoming task mutex poisoned")
            .take();
        if let Some(task) = task {
            task.abort();
            let _ = task.await;
        }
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
            .expect("Codex reconciliation task mutex poisoned")
            .take();
        if let Some(task) = reconciliation_task {
            let _ = task.await;
        }
        let _ = self.inner.mcp_status.shutdown().await;
        let mcp_actor_task = self
            .inner
            .mcp_status_actor_task
            .lock()
            .expect("Codex MCP status actor task mutex poisoned")
            .take();
        if let Some(task) = mcp_actor_task {
            let _ = task.await;
        }
        let mcp_effect_task = self
            .inner
            .mcp_status_effect_task
            .lock()
            .expect("Codex MCP status effect task mutex poisoned")
            .take();
        if let Some(task) = mcp_effect_task {
            let _ = task.await;
        }
        let connection = self.current_connection().await;
        let _ = connection.request("shutdown", Value::Null).await;
        connection.close().await;
        Ok(())
    }

    pub async fn respond_to_request(
        &self,
        request_id: &str,
        decision: &str,
    ) -> Result<(), RuntimeError> {
        let (pending, _in_flight_guard) = {
            let mut pending_map = self.inner.pending_requests.lock().await;
            let mut answering = self
                .inner
                .answering_requests
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if answering.contains(request_id) {
                return Err(RuntimeError::ResponseInFlight {
                    request_id: request_id.to_owned(),
                });
            }
            let pending = pending_map.remove(request_id).ok_or_else(|| {
                RuntimeError::PendingRequestNotFound {
                    request_id: request_id.to_owned(),
                }
            })?;
            self.mark_wire_id_claimed(
                pending.scope,
                &pending.wire_id.to_string(),
                pending.generation,
            );
            answering.insert(request_id.to_owned());
            let guard = InFlightRequestGuard {
                answering: Arc::clone(&self.inner),
                request_id: request_id.to_owned(),
            };
            (pending, guard)
        };
        pending.cancel_auto_resolve();
        let Some(connection) = pending.connection.clone() else {
            return Err(RuntimeError::PendingRequestNotFound {
                request_id: request_id.to_owned(),
            });
        };
        let scope = pending.scope;
        let wire_key = pending.wire_id.to_string();
        let generation = pending.generation;
        let resolved_event = RuntimeEvent {
            event_id: String::new(),
            provider: PROVIDER.to_owned(),
            created_at: FIXED_EVENT_TIME.to_owned(),
            event_type: "request.resolved".to_owned(),
            thread_id: self.inner.options.thread_id.clone(),
            turn_id: pending.turn_id.clone(),
            item_id: None,
            request_id: Some(request_id.to_owned()),
            payload: json!({
                "requestType": request_type(pending.kind),
                "decision": decision,
            }),
            native_event_id: None,
            activity: Vec::new(),
            activity_controls: Vec::new(),
        };
        let begin_runtime = self.clone();
        let begin_connection = connection.clone();
        let finish_runtime = self.clone();
        let hold_id = self.next_reply_hold_id();
        let flush_res = connection
            .respond_flushed_cancellable_with_hook(
                pending.wire_id.clone(),
                json!({
                    "decision": decision,
                }),
                Some(pending.cancel_token.clone()),
                Some(crate::provider::codex::protocol::ReplyPublishHook {
                    begin: Box::new(move || {
                        begin_runtime.begin_reply_event_hold(hold_id, scope, begin_connection);
                    }),
                    finish: Box::new(move |committed| {
                        Box::pin(async move {
                            finish_runtime
                                .finish_reply_event_hold(
                                    hold_id,
                                    scope,
                                    committed.then_some(resolved_event),
                                )
                                .await
                        })
                    }),
                }),
            )
            .await;
        self.clear_wire_id_generation_if_current(scope, &wire_key, generation);
        match flush_res {
            Ok(()) => {
                self.inner
                    .root_stop_decline_generations
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .remove(&(scope, wire_key, generation));
            }
            Err(ProtocolError::InvalidMessage { message }) if message == "superseded_request" => {
                if self
                    .restore_stop_cancelled_pending(
                        request_id,
                        pending.clone(),
                        scope,
                        &wire_key,
                        generation,
                    )
                    .await
                {
                    return Err(RuntimeError::Protocol(ProtocolError::InvalidMessage {
                        message: "Pending request reply cancelled by turn interrupt; retry if the turn is still active.".to_owned(),
                    }));
                }
                self.send_root_stop_replacement_decline(
                    &connection,
                    &pending,
                    scope,
                    &wire_key,
                    generation,
                )
                .await;
                return Err(RuntimeError::PendingRequestNotFound {
                    request_id: request_id.to_owned(),
                });
            }
            Err(error) => {
                self.inner
                    .root_stop_decline_generations
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .remove(&(scope, wire_key, generation));
                return Err(error.into());
            }
        }
        Ok(())
    }

    pub async fn respond_to_user_input(
        &self,
        request_id: &str,
        answers: Value,
    ) -> Result<(), RuntimeError> {
        self.respond_to_user_input_internal(request_id, answers, None, None)
            .await
    }

    pub async fn respond_to_user_input_with_disposition(
        &self,
        request_id: &str,
        answers: Value,
        disposition: crate::provider::UserInputResponseDisposition,
    ) -> Result<(), RuntimeError> {
        self.respond_to_user_input_internal(request_id, answers, Some(disposition), None)
            .await
    }

    pub(crate) async fn respond_to_user_input_with_disposition_and_guard(
        &self,
        request_id: &str,
        answers: Value,
        disposition: crate::provider::UserInputResponseDisposition,
        followup_guard: Option<FollowupTurnGuardFn>,
    ) -> Result<(), RuntimeError> {
        self.respond_to_user_input_internal(request_id, answers, Some(disposition), followup_guard)
            .await
    }

    async fn start_async_followup_turn(
        &self,
        fence: AsyncQuestionFence<'_>,
        steer_text: String,
        answer_timeout: Duration,
        followup_guard: Option<&FollowupTurnGuardFn>,
    ) -> Result<(), SendTurnOutcomeError> {
        let _guard = match followup_guard {
            Some(guard) => Some(guard().await.map_err(|message| {
                SendTurnOutcomeError::Runtime(RuntimeError::InvalidPayload { message })
            })?),
            None => None,
        };
        if self.is_async_fence_stale(&fence, None) {
            return Err(SendTurnOutcomeError::Runtime(
                RuntimeError::PendingRequestNotFound {
                    request_id: fence.request_id.to_owned(),
                },
            ));
        }
        self.send_turn_inner(
            Some(steer_text),
            Vec::new(),
            None,
            None,
            false,
            Some(fence),
            Some(answer_timeout),
        )
        .await
        .map(|_| ())
    }

    fn is_async_question_stopped(&self, pending: &PendingRequest, stop_gen_at_claim: u64) -> bool {
        self.inner
            .stop_generation
            .load(std::sync::atomic::Ordering::Acquire)
            != stop_gen_at_claim
            || !self.is_request_scope_active(pending.scope)
            || pending
                .turn_id
                .as_deref()
                .is_some_and(|tid| self.is_turn_stopped(pending.scope, tid))
    }

    async fn respond_to_user_input_internal(
        &self,
        request_id: &str,
        answers: Value,
        disposition: Option<crate::provider::UserInputResponseDisposition>,
        followup_guard: Option<FollowupTurnGuardFn>,
    ) -> Result<(), RuntimeError> {
        let (pending, stop_gen_at_claim, _in_flight_guard) = {
            let mut pending_map = self.inner.pending_requests.lock().await;
            let mut answering = self
                .inner
                .answering_requests
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if answering.contains(request_id) {
                return Err(RuntimeError::ResponseInFlight {
                    request_id: request_id.to_owned(),
                });
            }
            let pending = pending_map.remove(request_id).ok_or_else(|| {
                RuntimeError::PendingRequestNotFound {
                    request_id: request_id.to_owned(),
                }
            })?;
            let stop_gen_at_claim = self
                .inner
                .stop_generation
                .load(std::sync::atomic::Ordering::Acquire);
            self.mark_wire_id_claimed(
                pending.scope,
                &pending.wire_id.to_string(),
                pending.generation,
            );
            answering.insert(request_id.to_owned());
            let guard = InFlightRequestGuard {
                answering: Arc::clone(&self.inner),
                request_id: request_id.to_owned(),
            };
            (pending, stop_gen_at_claim, guard)
        };
        pending.cancel_auto_resolve();
        let answers =
            if disposition == Some(crate::provider::UserInputResponseDisposition::Cancelled) {
                json!({})
            } else {
                answers
            };
        let skip_all = disposition.is_some_and(|disp| disp.is_effective_skip_or_cancel(&answers));
        if pending.kind == PendingRequestKind::AsyncQuestion {
            if !skip_all {
                let steer_text = format_async_question_steer_prompt(&pending.questions, &answers);
                if steer_text.is_empty() {
                    let mut pending_map = self.inner.pending_requests.lock().await;
                    let stopped = self.is_async_question_stopped(&pending, stop_gen_at_claim);
                    if !stopped {
                        pending_map.insert(request_id.to_owned(), pending);
                    }
                    drop(pending_map);
                    drop(_in_flight_guard);
                    if stopped {
                        return Err(RuntimeError::PendingRequestNotFound {
                            request_id: request_id.to_owned(),
                        });
                    }
                    return Err(RuntimeError::InvalidPayload {
                        message: "Answer did not match any pending question.".to_owned(),
                    });
                }
                let answer_timeout = Duration::from_secs(15);
                let active_turn_id = {
                    let session_guard = self.inner.session.lock().await;
                    if self.is_async_question_stopped(&pending, stop_gen_at_claim) {
                        return Err(RuntimeError::PendingRequestNotFound {
                            request_id: request_id.to_owned(),
                        });
                    }
                    // Never steer a turn that was already recorded as stopped/failed in this scope
                    // (e.g. a timed-out follow-up turn whose `turn/started` beat `turn/completed`).
                    session_guard
                        .active_turn_id
                        .clone()
                        .filter(|tid| !self.is_turn_stopped(pending.scope, tid))
                };
                let async_fence = AsyncQuestionFence {
                    stop_gen: stop_gen_at_claim,
                    request_id,
                    scope: pending.scope,
                    owning_turn_id: pending.turn_id.as_deref(),
                };
                let delivery_result: Result<(), SendTurnOutcomeError> =
                    if let Some(expected_turn_id) = active_turn_id {
                        match tokio::time::timeout(
                            answer_timeout,
                            self.steer_turn_inner(
                                Some(steer_text.clone()),
                                Vec::new(),
                                expected_turn_id,
                                None,
                                Some(async_fence),
                            ),
                        )
                        .await
                        {
                            Ok(Ok(_)) => Ok(()),
                            Ok(Err(steer_error))
                                if is_codex_steer_turn_ended_error(&steer_error) =>
                            {
                                // Codex confirmed the turn already ended on `turn/steer`; guard and
                                // start a follow-up turn with the answers instead of failing the card.
                                self.start_async_followup_turn(
                                    async_fence,
                                    steer_text,
                                    answer_timeout,
                                    followup_guard.as_ref(),
                                )
                                .await
                            }
                            Ok(Err(steer_error)) => Err(SendTurnOutcomeError::Runtime(steer_error)),
                            Err(_) => Err(SendTurnOutcomeError::Runtime(
                                RuntimeError::InvalidPayload {
                                    message: "Codex timed out while delivering your answer."
                                        .to_owned(),
                                },
                            )),
                        }
                    } else {
                        self.start_async_followup_turn(
                            async_fence,
                            steer_text,
                            answer_timeout,
                            followup_guard.as_ref(),
                        )
                        .await
                    };
                match delivery_result {
                    Ok(()) => {}
                    Err(SendTurnOutcomeError::TimedOut(mut timed_out)) => {
                        // Keep `request_id` in `answering_requests` (holding `_in_flight_guard`)
                        // until the original `turn/start` reconciles OR Stop/reconnect fires, so a
                        // concurrent retry cannot steer the same half-started turn while the
                        // reconciliation task is about to interrupt it (#451, #456).
                        let runtime = self.clone();
                        let request_id_owned = request_id.to_owned();
                        tokio::spawn(async move {
                            let mut pending_slot = Some(pending);
                            let mut guard_slot = Some(_in_flight_guard);
                            let late_result = loop {
                                let notified = runtime.inner.stop_notify.notified();
                                tokio::pin!(notified);
                                notified.as_mut().enable();
                                if let Some(ref pending_ref) = pending_slot
                                    && runtime
                                        .is_async_question_stopped(pending_ref, stop_gen_at_claim)
                                {
                                    pending_slot = None;
                                    guard_slot = None;
                                    break timed_out.rx.await;
                                }
                                if guard_slot.is_none() {
                                    break timed_out.rx.await;
                                }
                                tokio::select! {
                                    res = &mut timed_out.rx => break res,
                                    () = notified => {}
                                }
                            };
                            let mut allow_restore = true;
                            match late_result {
                                Ok(Ok(late_response)) => {
                                    if let Some(late_turn_id) = late_response
                                        .get("turn")
                                        .and_then(|turn| turn.get("id"))
                                        .and_then(Value::as_str)
                                        .filter(|id| usable_native_id(id))
                                        .map(str::to_owned)
                                    {
                                        let mut interrupt_handle = runtime
                                            .cleanup_stopped_followup_turn(
                                                timed_out.scope,
                                                &timed_out.connection,
                                                &timed_out.provider_thread_id,
                                                &late_turn_id,
                                            )
                                            .await;
                                        // Keep `guard_slot` alive until the bounded `turn/interrupt`
                                        // finishes (or Stop/reconnect fires) so a retry cannot steer
                                        // the half-stopped follow-up turn or double-deliver the
                                        // answer if Codex rejected the interrupt (#451, #456).
                                        let interrupt_succeeded = loop {
                                            let notified = runtime.inner.stop_notify.notified();
                                            tokio::pin!(notified);
                                            notified.as_mut().enable();
                                            if let Some(ref pending_ref) = pending_slot
                                                && runtime.is_async_question_stopped(
                                                    pending_ref,
                                                    stop_gen_at_claim,
                                                )
                                            {
                                                pending_slot = None;
                                                guard_slot = None;
                                                break false;
                                            }
                                            if guard_slot.is_none() {
                                                break false;
                                            }
                                            tokio::select! {
                                                res = &mut interrupt_handle => {
                                                    break res.unwrap_or(false);
                                                }
                                                () = notified => {}
                                            }
                                        };
                                        if !interrupt_succeeded {
                                            allow_restore = false;
                                            if let Some(expired_pending) = pending_slot.take() {
                                                runtime
                                                    .emit(
                                                        "user-input.expired",
                                                        expired_pending.turn_id,
                                                        Some(request_id_owned.clone()),
                                                        json!({ "reason": "interrupted" }),
                                                    )
                                                    .await;
                                            }
                                        }
                                    } else {
                                        // Codex accepted `turn/start` without a usable `turn.id`:
                                        // indeterminate delivery; expire the card instead of
                                        // restoring it for double delivery (#451, #456).
                                        allow_restore = false;
                                        if let Some(expired_pending) = pending_slot.take() {
                                            runtime
                                                .emit(
                                                    "user-input.expired",
                                                    expired_pending.turn_id,
                                                    Some(request_id_owned.clone()),
                                                    json!({ "reason": "interrupted" }),
                                                )
                                                .await;
                                        }
                                    }
                                }
                                Ok(Err(ProtocolError::Closed { .. })) | Err(_) => {
                                    // Transport closed before `turn/start` settled: expire the
                                    // card instead of reinserting it onto a dead connection.
                                    allow_restore = false;
                                    if let Some(expired_pending) = pending_slot.take() {
                                        runtime
                                            .emit(
                                                "user-input.expired",
                                                expired_pending.turn_id,
                                                Some(request_id_owned.clone()),
                                                json!({ "reason": "interrupted" }),
                                            )
                                            .await;
                                    }
                                }
                                Ok(Err(_)) => {
                                    // Explicit RPC rejection (e.g. validation error): no turn
                                    // started; safe to restore if still live.
                                }
                            }
                            if allow_restore && let Some(pending_to_restore) = pending_slot {
                                let mut pending_map = runtime.inner.pending_requests.lock().await;
                                if !runtime.is_async_question_stopped(
                                    &pending_to_restore,
                                    stop_gen_at_claim,
                                ) {
                                    pending_map.insert(request_id_owned, pending_to_restore);
                                }
                            }
                            drop(guard_slot);
                        });
                        return Err(RuntimeError::InvalidPayload {
                            message:
                                "Codex timed out while starting a follow-up turn for your answer."
                                    .to_owned(),
                        });
                    }
                    Err(SendTurnOutcomeError::Runtime(error)) => {
                        let mut pending_map = self.inner.pending_requests.lock().await;
                        let stopped = self.is_async_question_stopped(&pending, stop_gen_at_claim);
                        if !stopped {
                            pending_map.insert(request_id.to_owned(), pending);
                        }
                        drop(pending_map);
                        drop(_in_flight_guard);
                        if stopped {
                            return Err(RuntimeError::PendingRequestNotFound {
                                request_id: request_id.to_owned(),
                            });
                        }
                        return Err(error);
                    }
                }
            }
            let resolved_answers = if skip_all { json!({}) } else { answers };
            let resolved_payload = match disposition {
                Some(disp) => crate::provider::build_user_input_resolved_payload(
                    resolved_answers,
                    disp,
                    &pending.questions,
                ),
                None => json!({ "answers": resolved_answers }),
            };
            self.emit(
                "user-input.resolved",
                pending.turn_id,
                Some(request_id.to_owned()),
                resolved_payload,
            )
            .await;
            return Ok(());
        }
        let mut wire_answers = serde_json::Map::new();
        if !skip_all {
            for (question_id, value) in answers.as_object().cloned().unwrap_or_default() {
                let items = match value {
                    Value::String(answer) if !answer.trim().is_empty() => {
                        vec![Value::String(answer)]
                    }
                    Value::Array(array) => array
                        .into_iter()
                        .filter(|entry| entry.as_str().is_none_or(|text| !text.trim().is_empty()))
                        .collect(),
                    _ => Vec::new(),
                };
                wire_answers.insert(question_id, json!({ "answers": items }));
            }
        }
        if disposition.is_some() {
            for question in &pending.questions {
                if let Some(question_id) = question
                    .get("id")
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                {
                    wire_answers
                        .entry(question_id.to_owned())
                        .or_insert_with(|| json!({ "answers": [] }));
                }
            }
        }
        let Some(connection) = pending.connection.clone() else {
            return Err(RuntimeError::PendingRequestNotFound {
                request_id: request_id.to_owned(),
            });
        };
        let scope = pending.scope;
        let wire_key = pending.wire_id.to_string();
        let generation = pending.generation;
        let normalized_answers = normalize_user_input_answers(Value::Object(wire_answers.clone()));
        let resolved_payload = match disposition {
            Some(disp) => crate::provider::build_user_input_resolved_payload(
                if skip_all {
                    json!({})
                } else {
                    normalized_answers
                },
                disp,
                &pending.questions,
            ),
            None => json!({ "answers": normalized_answers }),
        };
        let resolved_event = RuntimeEvent {
            event_id: String::new(),
            provider: PROVIDER.to_owned(),
            created_at: FIXED_EVENT_TIME.to_owned(),
            event_type: "user-input.resolved".to_owned(),
            thread_id: self.inner.options.thread_id.clone(),
            turn_id: pending.turn_id.clone(),
            item_id: None,
            request_id: Some(request_id.to_owned()),
            payload: resolved_payload,
            native_event_id: None,
            activity: Vec::new(),
            activity_controls: Vec::new(),
        };
        let begin_runtime = self.clone();
        let begin_connection = connection.clone();
        let finish_runtime = self.clone();
        let hold_id = self.next_reply_hold_id();
        let flush_res = connection
            .respond_flushed_cancellable_with_hook(
                pending.wire_id.clone(),
                json!({
                    "answers": Value::Object(wire_answers),
                }),
                Some(pending.cancel_token.clone()),
                Some(crate::provider::codex::protocol::ReplyPublishHook {
                    begin: Box::new(move || {
                        begin_runtime.begin_reply_event_hold(hold_id, scope, begin_connection);
                    }),
                    finish: Box::new(move |committed| {
                        Box::pin(async move {
                            finish_runtime
                                .finish_reply_event_hold(
                                    hold_id,
                                    scope,
                                    committed.then_some(resolved_event),
                                )
                                .await
                        })
                    }),
                }),
            )
            .await;
        self.clear_wire_id_generation_if_current(scope, &wire_key, generation);
        match flush_res {
            Ok(()) => {
                self.inner
                    .root_stop_decline_generations
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .remove(&(scope, wire_key, generation));
            }
            Err(ProtocolError::InvalidMessage { message }) if message == "superseded_request" => {
                if self
                    .restore_stop_cancelled_pending(
                        request_id,
                        pending.clone(),
                        scope,
                        &wire_key,
                        generation,
                    )
                    .await
                {
                    return Err(RuntimeError::Protocol(ProtocolError::InvalidMessage {
                        message: "Pending request reply cancelled by turn interrupt; retry if the turn is still active.".to_owned(),
                    }));
                }
                self.send_root_stop_replacement_decline(
                    &connection,
                    &pending,
                    scope,
                    &wire_key,
                    generation,
                )
                .await;
                return Err(RuntimeError::PendingRequestNotFound {
                    request_id: request_id.to_owned(),
                });
            }
            Err(error) => {
                self.inner
                    .root_stop_decline_generations
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .remove(&(scope, wire_key, generation));
                return Err(error.into());
            }
        }
        Ok(())
    }

    pub async fn next_event(&self) -> Option<RuntimeEvent> {
        self.inner.events_rx.lock().await.recv().await
    }

    pub async fn collect_events(&self, expected: usize) -> Vec<RuntimeEventStableView> {
        let mut events = Vec::with_capacity(expected);
        while events.len() < expected {
            let Some(event) = self.next_event().await else {
                break;
            };
            events.push(event.stable_view());
        }
        events
    }

    #[cfg(test)]
    fn attach_incoming(
        &self,
        connection: JsonRpcConnection,
        incoming: mpsc::UnboundedReceiver<IncomingEvent>,
    ) -> Option<JoinHandle<()>> {
        self.attach_incoming_with_scope(connection, incoming, RequestScope::new())
    }

    fn attach_incoming_with_scope(
        &self,
        connection: JsonRpcConnection,
        mut incoming: mpsc::UnboundedReceiver<IncomingEvent>,
        request_scope: RequestScope,
    ) -> Option<JoinHandle<()>> {
        let previous = self.detach_incoming();
        let runtime = self.clone();
        *self
            .inner
            .active_request_scope
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(request_scope);
        self.inner.stop_notify.notify_waiters();
        let task = tokio::spawn(async move {
            runtime.flush_stale_reply_event_hold(request_scope).await;
            // Retire any pending requests belonging to a previous connection scope so reused wire
            // IDs across reconnects can never settle or collide with the new connection.
            {
                let mut pending = runtime.inner.pending_requests.lock().await;
                pending.retain(|_, entry| {
                    let keep = entry.scope == request_scope;
                    if !keep {
                        entry.cancel_auto_resolve();
                    }
                    keep
                });
            }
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
        *self
            .inner
            .task
            .lock()
            .expect("Codex incoming task mutex poisoned") = Some(task);
        previous
    }

    fn detach_incoming(&self) -> Option<JoinHandle<()>> {
        let mut task_slot = self
            .inner
            .task
            .lock()
            .expect("Codex incoming task mutex poisoned");
        let previous = task_slot.take();
        if let Some(previous) = previous.as_ref() {
            previous.abort();
        }
        previous
    }

    fn start_reconciliation_worker(&self, mut hints: mpsc::Receiver<()>) {
        let runtime = self.clone();
        let cancellation = self.inner.reconciliation_cancellation.clone();
        let task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    () = cancellation.cancelled() => return,
                    hint = hints.recv() => if hint.is_none() {
                        return;
                    },
                }
                let Some(mut hint) = runtime.take_reconciliation_hint() else {
                    continue;
                };
                if hint.epoch != runtime.reconciliation_epoch().await {
                    continue;
                }
                if !hint.immediate {
                    let deadline = tokio::time::Instant::now() + Duration::from_millis(250);
                    loop {
                        tokio::select! {
                            biased;
                            () = cancellation.cancelled() => return,
                            wake = hints.recv() => {
                                if wake.is_none() {
                                    return;
                                }
                                if let Some(next) = runtime.take_reconciliation_hint() {
                                    hint = merge_reconciliation_hints(hint, next);
                                    if hint.immediate {
                                        break;
                                    }
                                }
                            }
                            () = tokio::time::sleep_until(deadline) => break,
                        }
                    }
                }
                if hint.epoch != runtime.reconciliation_epoch().await {
                    continue;
                }
                runtime.reconcile_once().await;
            }
        });
        let previous = self
            .inner
            .reconciliation_task
            .lock()
            .expect("Codex reconciliation task mutex poisoned")
            .replace(task);
        debug_assert!(previous.is_none());
    }

    async fn request_reconciliation(&self, immediate: bool) {
        let epoch = {
            let activity = self.inner.activity.lock().await;
            if !activity.agent_activity_enabled {
                return;
            }
            activity.reconciliation_epoch
        };
        let next = ReconciliationHint { immediate, epoch };
        let mut pending = self
            .inner
            .reconciliation_pending_hint
            .lock()
            .expect("Codex reconciliation pending-hint mutex poisoned");
        *pending = Some(
            pending
                .take()
                .map_or(next, |current| merge_reconciliation_hints(current, next)),
        );
        drop(pending);
        let _ = self.inner.reconciliation_hint_tx.try_send(());
    }

    async fn request_reconciliation_immediate(&self) {
        self.request_reconciliation(true).await;
    }

    fn take_reconciliation_hint(&self) -> Option<ReconciliationHint> {
        self.inner
            .reconciliation_pending_hint
            .lock()
            .expect("Codex reconciliation pending-hint mutex poisoned")
            .take()
    }

    /// A reconciliation reply that does not decode is a failed read, never a missing method: the
    /// thread or page is skipped and the next pass asks again. Logs once per method and cause,
    /// with no reply content.
    async fn warn_undecodable_reply(&self, method: &'static str, thread_id: &str, error: &str) {
        let cause = if error == CODEX_REMOTE_JSON_TOO_LARGE {
            "too_large"
        } else {
            "unexpected_shape"
        };
        if self
            .inner
            .activity
            .lock()
            .await
            .warned_undecodable_replies
            .insert((method, cause))
        {
            tracing::warn!(
                provider = PROVIDER,
                method,
                thread_id,
                cause,
                "skipped a Codex reconciliation reply activity cannot decode; later passes ask again"
            );
        }
    }

    async fn reconcile_once(&self) {
        let root_thread_id = match self.provider_thread_id().await {
            Ok(root_thread_id) => root_thread_id,
            Err(_) => return,
        };
        let (epoch, cancellation, observed_control_revision) = {
            let activity = self.inner.activity.lock().await;
            if !activity.agent_activity_enabled || !activity.tracker.is_root_thread(&root_thread_id)
            {
                return;
            }
            (
                activity.reconciliation_epoch,
                activity.reconciliation_pass_cancellation.clone(),
                activity.control_revision,
            )
        };
        let pass = ReconciliationPass {
            epoch,
            root_thread_id: root_thread_id.clone(),
            cancellation,
            observed_control_revision,
        };
        let connection = self.current_connection().await;
        let pending_hinted_descendants = self
            .inner
            .activity
            .lock()
            .await
            .pending_hinted_descendants_snapshot();
        let mut read_candidates = VecDeque::new();
        let mut queued_read_candidate_ids = HashSet::new();
        let mut deferred_read_candidates = false;
        for thread_id in pending_hinted_descendants {
            enqueue_reconciliation_candidate(
                &mut read_candidates,
                &mut queued_read_candidate_ids,
                thread_id,
            );
        }
        let root_read_enabled = self.inner.activity.lock().await.thread_read_support
            != ReconciliationMethodSupport::Unsupported;
        let mut read_succeeded = false;
        let mut read_incompatible: Option<&'static str> = None;
        if root_read_enabled {
            let response =
                match read_thread_history(&connection, &root_thread_id, &pass.cancellation).await {
                    Ok(response) => Some(response),
                    Err(HistoryReadFailure::MissingMethod(method)) => {
                        read_incompatible = Some(method);
                        None
                    }
                    Err(HistoryReadFailure::Undecodable { method, error }) => {
                        self.warn_undecodable_reply(method, &root_thread_id, &error)
                            .await;
                        None
                    }
                    Err(HistoryReadFailure::Cancelled) => return,
                    Err(HistoryReadFailure::Request) => {
                        self.emit_reconciliation(&pass, ReconciliationEmission::Stale)
                            .await;
                        return;
                    }
                };
            if let Some(response) = response
                .filter(|response| response.thread.id.as_deref() == Some(root_thread_id.as_str()))
            {
                read_succeeded = true;
                let mut activity = self.inner.activity.lock().await;
                if !self.reconciliation_is_current_locked(&pass, &activity) {
                    return;
                }
                let source_version = response.thread.updated_at;
                let mut excluded_hints =
                    activity.resolved_hints_for_source(&root_thread_id, source_version);
                if activity.exclude_superseded_reconciliation_hint_receivers(
                    pass.observed_control_revision,
                    &response.thread,
                    &mut excluded_hints,
                ) {
                    deferred_read_candidates = true;
                }
                let hints = activity
                    .tracker
                    .reconcile_sub_agent_hints_with_projection_limit_excluding(
                        &response.thread,
                        usize::from(RECONCILIATION_DESCENDANT_LIMIT)
                            .saturating_sub(queued_read_candidate_ids.len()),
                        &excluded_hints,
                    );
                let hinted_descendant_ids = hints.hinted_descendant_ids.clone();
                activity.record_hint_source_version(
                    &root_thread_id,
                    source_version,
                    &hinted_descendant_ids,
                );
                activity.enqueue_hinted_descendants(&hinted_descendant_ids);
                activity.stage_reconciliation_mutations(hints.mutations);
                activity
                    .stage_reconciliation_controls(pass.observed_control_revision, hints.controls);
                drop(activity);
                for thread_id in hinted_descendant_ids {
                    if !thread_id.is_empty()
                        && !queued_read_candidate_ids.contains(&thread_id)
                        && queued_read_candidate_ids.len()
                            == usize::from(RECONCILIATION_DESCENDANT_LIMIT)
                    {
                        deferred_read_candidates = true;
                    }
                    enqueue_reconciliation_candidate(
                        &mut read_candidates,
                        &mut queued_read_candidate_ids,
                        thread_id,
                    );
                }
            }
        }
        if read_incompatible.is_some() || read_succeeded {
            let emit_read_warning = {
                let mut activity = self.inner.activity.lock().await;
                if !self.reconciliation_is_current_locked(&pass, &activity) {
                    return;
                }
                if read_incompatible.is_some() {
                    activity.thread_read_support = ReconciliationMethodSupport::Unsupported;
                    activity.clear_pending_hinted_descendants();
                } else {
                    activity.thread_read_support = ReconciliationMethodSupport::Supported;
                }
                activity.refresh_history_recovery_capability();
                read_incompatible
                    .filter(|method| activity.warned_incompatible_methods.insert(method))
            };
            if let Some(method) = emit_read_warning {
                self.emit_reconciliation(
                    &pass,
                    ReconciliationEmission::Warning(unsupported_history_method_warning(method)),
                )
                .await;
            }
        }

        let mut listed_threads = Vec::new();
        let list_enabled = self.inner.activity.lock().await.thread_list_support
            != ReconciliationMethodSupport::Unsupported;
        let mut list_succeeded = false;
        let mut list_incompatible = false;
        if list_enabled {
            let mut cursor = None;
            let mut seen_cursors = HashSet::new();
            let mut page_count = 0;
            while page_count < RECONCILIATION_DESCENDANT_PAGE_LIMIT {
                page_count += 1;
                let params = serde_json::to_value(ThreadListParams {
                    ancestor_thread_id: &root_thread_id,
                    limit: RECONCILIATION_DESCENDANT_LIMIT,
                    cursor: cursor.as_deref(),
                })
                .expect("Codex thread/list params serialize");
                let response = match connection
                    .request_cancellable("thread/list", params, &pass.cancellation)
                    .await
                {
                    Ok(response) => response,
                    Err(error) if error.is_missing_method() => {
                        list_incompatible = true;
                        break;
                    }
                    Err(ProtocolError::Cancelled { .. }) => return,
                    Err(_) => {
                        self.emit_reconciliation(&pass, ReconciliationEmission::Stale)
                            .await;
                        return;
                    }
                };
                let response = match decode_thread_list_response(response) {
                    Ok(response) => response,
                    Err(error) => {
                        self.warn_undecodable_reply("thread/list", &root_thread_id, &error)
                            .await;
                        break;
                    }
                };
                list_succeeded = true;
                listed_threads.extend(
                    response
                        .data
                        .into_iter()
                        .take(usize::from(RECONCILIATION_DESCENDANT_LIMIT)),
                );
                let Some(next_cursor) = response.next_cursor else {
                    break;
                };
                if !seen_cursors.insert(next_cursor.clone()) {
                    break;
                }
                cursor = Some(next_cursor);
            }
        }
        let (list_support, emit_list_warning) = {
            let mut activity = self.inner.activity.lock().await;
            if !self.reconciliation_is_current_locked(&pass, &activity) {
                return;
            }
            if list_incompatible {
                activity.thread_list_support = ReconciliationMethodSupport::Unsupported;
            } else if list_succeeded {
                activity.thread_list_support = ReconciliationMethodSupport::Supported;
            }
            activity.refresh_history_recovery_capability();
            let emit_warning =
                list_incompatible && activity.warned_incompatible_methods.insert("thread/list");
            (activity.thread_list_support, emit_warning)
        };
        if emit_list_warning {
            self.emit_reconciliation(
                &pass,
                ReconciliationEmission::Warning("Codex activity method thread/list is unsupported"),
            )
            .await;
        }

        let descendants = {
            let mut activity = self.inner.activity.lock().await;
            if !self.reconciliation_is_current_locked(&pass, &activity) {
                return;
            }
            let mut current_listed_threads = Vec::with_capacity(listed_threads.len());
            for thread in &listed_threads {
                let Some(native_thread_id) = thread.id.as_deref() else {
                    current_listed_threads.push(thread.clone());
                    continue;
                };
                if activity.reconciliation_actor_was_superseded(
                    pass.observed_control_revision,
                    native_thread_id,
                ) {
                    activity.retain_retry_source(native_thread_id);
                    deferred_read_candidates = true;
                } else {
                    current_listed_threads.push(thread.clone());
                }
            }
            let mut descendants = activity
                .tracker
                .reconcile_descendants_with_projection_limit(
                    &current_listed_threads,
                    usize::from(RECONCILIATION_DESCENDANT_LIMIT)
                        .saturating_sub(queued_read_candidate_ids.len()),
                );
            activity
                .stage_reconciliation_mutations(std::mem::take(&mut descendants.output.mutations));
            activity.stage_reconciliation_controls(
                pass.observed_control_revision,
                std::mem::take(&mut descendants.output.controls),
            );
            descendants
        };
        let read_enabled = read_incompatible.is_none()
            && self.inner.activity.lock().await.thread_read_support
                != ReconciliationMethodSupport::Unsupported;
        for thread_id in descendants.threads_to_read {
            enqueue_reconciliation_candidate(
                &mut read_candidates,
                &mut queued_read_candidate_ids,
                thread_id,
            );
        }
        if read_enabled {
            while let Some(thread_id) = read_candidates.pop_front() {
                let response =
                    match read_thread_history(&connection, &thread_id, &pass.cancellation).await {
                        Ok(response) => response,
                        Err(HistoryReadFailure::MissingMethod(method)) => {
                            read_incompatible = Some(method);
                            break;
                        }
                        Err(HistoryReadFailure::Undecodable { method, error }) => {
                            self.warn_undecodable_reply(method, &thread_id, &error)
                                .await;
                            continue;
                        }
                        Err(HistoryReadFailure::Cancelled) => return,
                        Err(HistoryReadFailure::Request) => {
                            self.emit_reconciliation(&pass, ReconciliationEmission::Stale)
                                .await;
                            return;
                        }
                    };
                if response.thread.id.as_deref() != Some(thread_id.as_str()) {
                    let mut activity = self.inner.activity.lock().await;
                    if !self.reconciliation_is_current_locked(&pass, &activity) {
                        return;
                    }
                    activity.remove_pending_hinted_descendant(&thread_id);
                    activity.mark_hinted_descendant_resolved(&thread_id);
                    continue;
                }
                let nested_hinted_descendants = {
                    let mut activity = self.inner.activity.lock().await;
                    if !self.reconciliation_is_current_locked(&pass, &activity) {
                        return;
                    }
                    if activity.reconciliation_actor_was_superseded(
                        pass.observed_control_revision,
                        &thread_id,
                    ) {
                        activity.retain_retry_source(&thread_id);
                        deferred_read_candidates = true;
                        continue;
                    }
                    let descendants = activity
                        .tracker
                        .reconcile_descendants(std::slice::from_ref(&response.thread));
                    let accepted = descendants
                        .accepted_thread_ids
                        .iter()
                        .any(|accepted| accepted == &thread_id);
                    activity.stage_reconciliation_mutations(descendants.output.mutations);
                    activity.stage_reconciliation_controls(
                        pass.observed_control_revision,
                        descendants.output.controls,
                    );
                    if !accepted {
                        activity.remove_pending_hinted_descendant(&thread_id);
                        activity.mark_hinted_descendant_resolved(&thread_id);
                        continue;
                    }
                    let source_version = response.thread.updated_at;
                    let mut excluded_hints =
                        activity.resolved_hints_for_source(&thread_id, source_version);
                    if activity.exclude_superseded_reconciliation_hint_receivers(
                        pass.observed_control_revision,
                        &response.thread,
                        &mut excluded_hints,
                    ) {
                        deferred_read_candidates = true;
                    }
                    let hints = activity
                        .tracker
                        .reconcile_sub_agent_hints_with_projection_limit_excluding(
                            &response.thread,
                            usize::from(RECONCILIATION_DESCENDANT_LIMIT)
                                .saturating_sub(queued_read_candidate_ids.len()),
                            &excluded_hints,
                        );
                    let nested_hinted_descendants = hints.hinted_descendant_ids.clone();
                    activity.remove_pending_hinted_descendant(&thread_id);
                    activity.record_hint_source_version(
                        &thread_id,
                        source_version,
                        &nested_hinted_descendants,
                    );
                    activity.enqueue_hinted_descendants(&nested_hinted_descendants);
                    activity.stage_reconciliation_mutations(hints.mutations);
                    activity.stage_reconciliation_controls(
                        pass.observed_control_revision,
                        hints.controls,
                    );
                    let history = activity.tracker.reconcile_thread_history(&response.thread);
                    activity.stage_reconciliation_mutations(history.mutations);
                    activity.stage_reconciliation_controls(
                        pass.observed_control_revision,
                        history.controls,
                    );
                    nested_hinted_descendants
                };
                read_succeeded = true;
                for nested_thread_id in &nested_hinted_descendants {
                    if !nested_thread_id.is_empty()
                        && !queued_read_candidate_ids.contains(nested_thread_id)
                        && queued_read_candidate_ids.len()
                            == usize::from(RECONCILIATION_DESCENDANT_LIMIT)
                    {
                        deferred_read_candidates = true;
                    }
                    enqueue_reconciliation_candidate(
                        &mut read_candidates,
                        &mut queued_read_candidate_ids,
                        nested_thread_id.clone(),
                    );
                }
                let mut activity = self.inner.activity.lock().await;
                if !self.reconciliation_is_current_locked(&pass, &activity) {
                    return;
                }
                let all_nested_hints_retained =
                    nested_hinted_descendants.iter().all(|nested_thread_id| {
                        queued_read_candidate_ids.contains(nested_thread_id)
                            || activity
                                .pending_hinted_descendant_ids
                                .contains(nested_thread_id)
                    });
                if all_nested_hints_retained {
                    activity.mark_hinted_descendant_resolved(&thread_id);
                } else {
                    activity.retain_retry_source(&thread_id);
                    deferred_read_candidates = true;
                }
            }
        }
        let (read_support, emit_read_warning) = {
            let mut activity = self.inner.activity.lock().await;
            if !self.reconciliation_is_current_locked(&pass, &activity) {
                return;
            }
            if read_incompatible.is_some() {
                activity.thread_read_support = ReconciliationMethodSupport::Unsupported;
                activity.clear_pending_hinted_descendants();
            } else if read_succeeded {
                activity.thread_read_support = ReconciliationMethodSupport::Supported;
            }
            activity.refresh_history_recovery_capability();
            let emit_warning = read_incompatible
                .filter(|method| activity.warned_incompatible_methods.insert(method));
            (activity.thread_read_support, emit_warning)
        };
        if let Some(method) = emit_read_warning {
            self.emit_reconciliation(
                &pass,
                ReconciliationEmission::Warning(unsupported_history_method_warning(method)),
            )
            .await;
        }

        let background_enabled = self.inner.activity.lock().await.background_list_support
            != ReconciliationMethodSupport::Unsupported;
        let mut background_terminals = Vec::new();
        let mut background_page_decoded = false;
        let mut background_authority = BackgroundSnapshotAuthority::Partial;
        let mut background_incompatible = false;
        if background_enabled {
            let mut background_cursor = None;
            let mut seen_background_cursors = HashSet::new();
            let mut page_count = 0;
            loop {
                if page_count == RECONCILIATION_BACKGROUND_PAGE_LIMIT {
                    break;
                }
                page_count += 1;
                let params = serde_json::to_value(ThreadBackgroundTerminalsListParams {
                    thread_id: &root_thread_id,
                    limit: RECONCILIATION_BACKGROUND_LIMIT,
                    cursor: background_cursor.as_deref(),
                })
                .expect("Codex background-terminal list params serialize");
                let response = match connection
                    .request_cancellable(
                        "thread/backgroundTerminals/list",
                        params,
                        &pass.cancellation,
                    )
                    .await
                {
                    Ok(response) => response,
                    Err(error) if error.is_missing_method() => {
                        background_incompatible = true;
                        break;
                    }
                    Err(ProtocolError::Cancelled { .. }) => return,
                    Err(_) => {
                        self.emit_reconciliation(&pass, ReconciliationEmission::Stale)
                            .await;
                        return;
                    }
                };
                let response = match decode_background_terminals_list_response(response) {
                    Ok(response) => response,
                    Err(error) => {
                        self.warn_undecodable_reply(
                            "thread/backgroundTerminals/list",
                            &root_thread_id,
                            &error,
                        )
                        .await;
                        break;
                    }
                };
                background_page_decoded = true;
                background_terminals.extend(
                    response
                        .data
                        .into_iter()
                        .take(usize::from(RECONCILIATION_BACKGROUND_LIMIT)),
                );
                let Some(next_cursor) = response.next_cursor else {
                    background_authority = BackgroundSnapshotAuthority::Complete;
                    break;
                };
                if !seen_background_cursors.insert(next_cursor.clone()) {
                    break;
                }
                background_cursor = Some(next_cursor);
            }
        }
        if background_page_decoded {
            let observed_at = current_timestamp();
            let mut activity = self.inner.activity.lock().await;
            if !self.reconciliation_is_current_locked(&pass, &activity) {
                return;
            }
            let background = activity.tracker.reconcile_background_terminals(
                &background_terminals,
                &observed_at,
                background_authority,
            );
            activity.stage_reconciliation_mutations(background.mutations);
        }
        let (background_support, emit_background_warning) = {
            let mut activity = self.inner.activity.lock().await;
            if !self.reconciliation_is_current_locked(&pass, &activity) {
                return;
            }
            if background_incompatible {
                activity.background_list_support = ReconciliationMethodSupport::Unsupported;
            } else if background_page_decoded {
                activity.background_list_support = ReconciliationMethodSupport::Supported;
            }
            let emit_warning = background_incompatible
                && activity
                    .warned_incompatible_methods
                    .insert("thread/backgroundTerminals/list");
            (activity.background_list_support, emit_warning)
        };
        if emit_background_warning {
            self.emit_reconciliation(
                &pass,
                ReconciliationEmission::Warning(
                    "Codex activity method thread/backgroundTerminals/list is unsupported",
                ),
            )
            .await;
        }

        {
            let mut activity = self.inner.activity.lock().await;
            if !self.reconciliation_is_current_locked(&pass, &activity) {
                return;
            }
            activity.tracker.finish_detail_baseline();
        }

        let capabilities = ActivityCapabilities {
            actors: true,
            attributed_activity: true,
            background_work: background_support == ReconciliationMethodSupport::Supported,
            history_recovery: history_recovery_for_support(list_support, read_support),
            terminal_observation: false,
            targeted_actor_cancellation: true,
        };
        let background_health = match background_support {
            ReconciliationMethodSupport::Supported => ActivitySectionHealth::live(),
            ReconciliationMethodSupport::Unsupported => ActivitySectionHealth::try_error(
                "Codex background tasks are unavailable for this runtime",
                false,
            )
            .expect("bounded background activity health"),
            ReconciliationMethodSupport::Unknown => ActivitySectionHealth::unsupported(),
        };
        let scope_mutations = vec![
            ProviderActivityMutation::SetScope {
                capabilities: capabilities.clone(),
                observation_state: ActivityObservationState::Live,
            },
            ProviderActivityMutation::SetSectionHealth {
                section: ActivitySection::BackgroundTasks,
                health: background_health,
            },
        ];
        self.emit_reconciliation(
            &pass,
            ReconciliationEmission::Successful {
                capabilities,
                mutations: scope_mutations,
            },
        )
        .await;
        if deferred_read_candidates {
            self.request_reconciliation(false).await;
        }
    }

    async fn handle_incoming(
        &self,
        connection: JsonRpcConnection,
        request_scope: RequestScope,
        event: IncomingEvent,
    ) {
        if *self.inner.explicit_close.lock().await {
            return;
        }
        match event {
            IncomingEvent::Notification {
                method,
                params,
                emitted_at_ms,
            } => {
                self.handle_notification_with_scope(request_scope, method, params, emitted_at_ms)
                    .await;
            }
            IncomingEvent::NotificationBarrier { processed } => {
                let _ = processed.send(());
            }
            IncomingEvent::Request {
                correlation_id,
                wire_id,
                method,
                params,
            } => {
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
                let Some((event_type, message)) = stderr_activity(&message) else {
                    return;
                };
                let payload = if event_type == "runtime.error" {
                    json!({
                        "message": message,
                        "class": "provider_error",
                    })
                } else {
                    json!({
                        "message": message,
                    })
                };
                self.emit(event_type, None, None, payload).await;
            }
            IncomingEvent::Closed { reason } => {
                if *self.inner.explicit_close.lock().await {
                    let _ = self.retire_scope_and_drain_hold(request_scope, false).await;
                    return;
                }
                let active_turn_id = self.retire_scope_and_drain_hold(request_scope, true).await;
                if let Some(turn_id) = active_turn_id {
                    self.emit(
                        "turn.completed",
                        Some(turn_id),
                        None,
                        json!({
                            "state": "failed",
                            "errorMessage": reason.clone(),
                        }),
                    )
                    .await;
                }
                self.emit("session.exited", None, None, json!({ "reason": reason }))
                    .await;
            }
        }
    }

    #[cfg(test)]
    async fn handle_notification(&self, method: String, params: Value, emitted_at_ms: u64) {
        self.handle_notification_with_scope(RequestScope::new(), method, params, emitted_at_ms)
            .await;
    }

    async fn handle_notification_with_scope(
        &self,
        request_scope: RequestScope,
        method: String,
        params: Value,
        emitted_at_ms: u64,
    ) {
        if method == "mcpServer/startupStatus/updated" {
            let notification_root = match params.get("threadId") {
                None | Some(Value::Null) => None,
                Some(Value::String(thread_id)) => Some(thread_id.clone()),
                Some(_) => return,
            };
            if let Some(server) = mcp_server_status_from_notification(&params) {
                let _ = self
                    .inner
                    .mcp_status
                    .notification(notification_root, server)
                    .await;
            }
            return;
        }
        let notification_thread_id = params.get("threadId").and_then(Value::as_str);
        let session_root_thread_id = self.inner.session.lock().await.resume_cursor.clone();
        let (
            receive_sequence,
            activity_epoch,
            activity,
            activity_controls,
            request_reconciliation,
            is_root,
            is_verified_child,
        ) = {
            let mut state = self.inner.activity.lock().await;
            if !state.agent_activity_enabled {
                let is_root = notification_thread_id
                    .is_none_or(|thread_id| session_root_thread_id.as_deref() == Some(thread_id));
                (
                    0,
                    state.reconciliation_epoch,
                    Vec::new(),
                    Vec::new(),
                    false,
                    is_root,
                    false,
                )
            } else {
                let receive_sequence = state.next_receive_sequence;
                let Some(next_receive_sequence) = state.next_receive_sequence.checked_add(1) else {
                    return;
                };
                state.next_receive_sequence = next_receive_sequence;
                let output = state.tracker.handle_notification(
                    &method,
                    &params,
                    emitted_at_ms,
                    receive_sequence,
                );
                state.enqueue_hinted_descendants(&output.hinted_descendant_ids);
                state.record_live_controls(&output.controls);
                let is_root = notification_thread_id
                    .is_some_and(|thread_id| state.tracker.is_root_thread(thread_id));
                let is_verified_child = notification_thread_id
                    .is_some_and(|thread_id| state.tracker.is_verified_child(thread_id));
                (
                    receive_sequence,
                    state.reconciliation_epoch,
                    output.mutations,
                    output.controls,
                    output.request_reconciliation,
                    is_root,
                    is_verified_child,
                )
            }
        };
        if !activity.is_empty() || !activity_controls.is_empty() {
            self.emit_activity(
                receive_sequence,
                activity_epoch,
                activity,
                activity_controls,
            )
            .await;
        }
        if request_reconciliation {
            self.request_reconciliation(false).await;
        }
        // Settle `serverRequest/resolved` against the connection-scoped pending table BEFORE
        // filtering child-thread notifications so resolved child requests are never stranded.
        if method == "serverRequest/resolved" {
            if let Some(wire_request_id) = params.get("requestId") {
                let wire_key = wire_request_id.to_string();
                let resolved = {
                    let mut pending = self.inner.pending_requests.lock().await;
                    // Clear any Stop-cancellation recovery marker and cancel any in-flight
                    // unwritten reply for this wire ID under `pending_requests` so a resolved
                    // request can never be restored by a racing reply handler (#451, #456).
                    {
                        let mut gens = self
                            .inner
                            .wire_id_generations
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                        if let Some((_, token, _, _, _)) =
                            gens.remove(&(request_scope, wire_key.clone()))
                        {
                            token.cancel();
                        }
                        self.inner
                            .stop_cancelled_generations
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner)
                            .retain(|(scope, key, _), _| {
                                !(*scope == request_scope && key == &wire_key)
                            });
                        self.inner
                            .root_stop_decline_generations
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner)
                            .retain(|(scope, key, _), _| {
                                !(*scope == request_scope && key == &wire_key)
                            });
                    }
                    let matched_key = pending
                        .iter()
                        .find(|(_, entry)| {
                            entry.scope == request_scope
                                && entry.kind != PendingRequestKind::AsyncQuestion
                                && entry.wire_id == *wire_request_id
                        })
                        .map(|(request_id, _)| request_id.clone());
                    matched_key.and_then(|request_id| {
                        pending.remove(&request_id).map(|entry| (request_id, entry))
                    })
                };
                if let Some((request_id, entry)) = resolved {
                    entry.cancel_auto_resolve();
                    if entry.kind == PendingRequestKind::UserInput {
                        self.emit(
                            "user-input.expired",
                            entry.turn_id,
                            Some(request_id),
                            json!({ "reason": "server_request_resolved" }),
                        )
                        .await;
                    } else {
                        self.emit(
                            "request.resolved",
                            entry.turn_id,
                            Some(request_id),
                            json!({
                                "requestType": request_type(entry.kind),
                                "decision": "cancel",
                            }),
                        )
                        .await;
                    }
                }
            }
            return;
        }
        if is_verified_child || (notification_thread_id.is_some() && !is_root) {
            // A completed child turn must still revoke its own wire-ID generations, pending
            // requests, and Stop recovery markers even when Chat Activity tracking is disabled
            // (`is_verified_child == false`), matching by `(scope, thread_id, turn_id)` (#451, #456).
            if method == "turn/completed"
                && let Some(child_turn_id) = params
                    .get("turn")
                    .and_then(|turn| turn.get("id"))
                    .and_then(Value::as_str)
            {
                let matches_thread = |entry_thread_id: Option<&str>| {
                    notification_thread_id.is_none()
                        || entry_thread_id.is_none()
                        || entry_thread_id == notification_thread_id
                };
                let expired_child = {
                    let mut pending = self.inner.pending_requests.lock().await;
                    let mut gens = self
                        .inner
                        .wire_id_generations
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    let to_cancel = gens
                        .iter()
                        .filter(|(key, (_, _, entry_thread_id, entry_turn_id, _))| {
                            key.0 == request_scope
                                && matches_thread(entry_thread_id.as_deref())
                                && entry_turn_id.as_deref() == Some(child_turn_id)
                        })
                        .map(|(key, _)| key.clone())
                        .collect::<Vec<_>>();
                    for key in to_cancel {
                        if let Some((_, token, _, _, _)) = gens.remove(&key) {
                            token.cancel();
                        }
                    }
                    self.inner
                        .stop_cancelled_generations
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                        .retain(|(scope, _, _), (entry_thread_id, entry_turn_id)| {
                            !(*scope == request_scope
                                && matches_thread(entry_thread_id.as_deref())
                                && entry_turn_id.as_deref() == Some(child_turn_id))
                        });
                    self.inner
                        .root_stop_decline_generations
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                        .retain(|(scope, _, _), (entry_thread_id, entry_turn_id)| {
                            !(*scope == request_scope
                                && matches_thread(entry_thread_id.as_deref())
                                && entry_turn_id.as_deref() == Some(child_turn_id))
                        });
                    let matching_ids = pending
                        .iter()
                        .filter(|(_, entry)| {
                            entry.scope == request_scope
                                && matches_thread(entry.provider_thread_id.as_deref())
                                && entry.turn_id.as_deref() == Some(child_turn_id)
                        })
                        .map(|(request_id, _)| request_id.clone())
                        .collect::<Vec<_>>();
                    matching_ids
                        .into_iter()
                        .filter_map(|request_id| {
                            pending.remove(&request_id).map(|entry| (request_id, entry))
                        })
                        .collect::<Vec<_>>()
                };
                for (request_id, entry) in expired_child {
                    entry.cancel_auto_resolve();
                    entry.cancel_token.cancel();
                    if matches!(
                        entry.kind,
                        PendingRequestKind::UserInput | PendingRequestKind::AsyncQuestion
                    ) {
                        self.emit(
                            "user-input.expired",
                            entry.turn_id,
                            Some(request_id),
                            json!({ "reason": "turn_completed" }),
                        )
                        .await;
                    } else {
                        self.emit(
                            "request.resolved",
                            entry.turn_id,
                            Some(request_id),
                            json!({
                                "requestType": request_type(entry.kind),
                                "decision": "cancel",
                            }),
                        )
                        .await;
                    }
                }
            }
            return;
        }
        match method.as_str() {
            "thread/started" => {
                if let Some(thread_id) = params
                    .get("thread")
                    .and_then(|thread| thread.get("id"))
                    .and_then(Value::as_str)
                {
                    self.inner.session.lock().await.resume_cursor = Some(thread_id.to_owned());
                    *self.inner.history_mode.lock().await =
                        thread_history_mode(params.get("thread"));
                    let request_reconciliation = {
                        let mut activity = self.inner.activity.lock().await;
                        if !activity.agent_activity_enabled {
                            false
                        } else {
                            activity.install_root_thread_id(thread_id);
                            if activity.reconciled_root_thread_id.as_deref() == Some(thread_id) {
                                false
                            } else {
                                activity.reconciled_root_thread_id = Some(thread_id.to_owned());
                                true
                            }
                        }
                    };
                    if request_reconciliation {
                        self.request_reconciliation(true).await;
                    }
                }
            }
            "turn/started" => {
                let turn_id = params
                    .get("turn")
                    .and_then(|turn| turn.get("id"))
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                if let Some(turn_id) = turn_id.clone() {
                    let mut session = self.inner.session.lock().await;
                    session.status = "running".to_owned();
                    session.active_turn_id = Some(turn_id.clone());
                    drop(session);
                    let mut payload = json!({});
                    if let Some(compaction_id) = self.inner.tag_compaction_turn(&turn_id) {
                        payload["compactionId"] = json!(compaction_id);
                    }
                    self.emit("turn.started", Some(turn_id), None, payload)
                        .await;
                }
            }
            "thread/tokenUsage/updated" => {
                let root_thread_id = self.inner.session.lock().await.resume_cursor.clone();
                if let Some(root_thread_id) = root_thread_id
                    && let Some((turn_id, payload)) =
                        normalize_token_usage_notification(&params, &root_thread_id)
                {
                    self.emit("thread.token-usage.updated", turn_id, None, payload)
                        .await;
                }
            }
            "turn/completed" => {
                let turn_id = params
                    .get("turn")
                    .and_then(|turn| turn.get("id"))
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let reported_state = params
                    .get("turn")
                    .and_then(|turn| turn.get("status"))
                    .and_then(Value::as_str);
                let error = params
                    .get("turn")
                    .and_then(|turn| turn.get("error"))
                    .filter(|error| codex_error_is_informative(error))
                    .cloned();
                // A turn carrying an error is never a success. `status` used to
                // default to "completed", so a frame with a missing,
                // non-string, or unrecognised status reported the provider's
                // own failure to the user as a completed turn.
                //
                // The documented codex vocabulary is `completed | interrupted |
                // failed`; an interrupt is the user's doing and keeps its state
                // even when codex attaches an error explaining the abort.
                let state = if error.is_some()
                    && !matches!(reported_state, Some("interrupted" | "cancelled"))
                {
                    "failed"
                } else {
                    reported_state.unwrap_or("completed")
                };
                let mut session = self.inner.session.lock().await;
                session.status = if state == "failed" { "error" } else { "ready" }.to_owned();
                session.active_turn_id = None;
                if let Some(ref tid) = turn_id {
                    *self
                        .inner
                        .last_completed_turn_id
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner) =
                        Some((request_scope, tid.clone()));
                    if state != "completed" {
                        // Record failed/interrupted completion BEFORE dropping `session` so a
                        // claimed `AsyncQuestion` cannot acquire `session` in the gap, pass the
                        // fence, and launch a follow-up turn (#451, #456).
                        self.record_stopped_turn(request_scope, tid);
                    }
                }
                drop(session);
                // Expire any unanswered blocking requests (and non-blocking async questions if the
                // turn was interrupted or failed). A normal `completed` turn keeps `AsyncQuestion`
                // open because Codex finishes its turn right after `request_user_input_async` and
                // waits for the user's card answers to arrive in the next turn.
                let expired_pending = {
                    let mut pending = self.inner.pending_requests.lock().await;
                    // Clear Stop-cancellation recovery markers and cancel any already-claimed
                    // in-flight unwritten replies for this turn under `pending_requests` so a
                    // completed turn's cancelled reply can never be restored (#451, #456).
                    {
                        let mut gens = self
                            .inner
                            .wire_id_generations
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                        let to_cancel = gens
                            .iter()
                            .filter(|(key, (_, _, entry_thread_id, entry_turn_id, _))| {
                                key.0 == request_scope
                                    && (notification_thread_id.is_none()
                                        || entry_thread_id.is_none()
                                        || entry_thread_id.as_deref() == notification_thread_id)
                                    && (entry_turn_id.is_none() || *entry_turn_id == turn_id)
                            })
                            .map(|(key, _)| key.clone())
                            .collect::<Vec<_>>();
                        for key in to_cancel {
                            if let Some((_, token, _, _, _)) = gens.remove(&key) {
                                token.cancel();
                            }
                        }
                        self.inner
                            .stop_cancelled_generations
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner)
                            .retain(|(scope, _, _), (entry_thread_id, entry_turn_id)| {
                                !(*scope == request_scope
                                    && (notification_thread_id.is_none()
                                        || entry_thread_id.is_none()
                                        || entry_thread_id.as_deref() == notification_thread_id)
                                    && (entry_turn_id.is_none() || *entry_turn_id == turn_id))
                            });
                        self.inner
                            .root_stop_decline_generations
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner)
                            .retain(|(scope, _, _), (entry_thread_id, entry_turn_id)| {
                                !(*scope == request_scope
                                    && (notification_thread_id.is_none()
                                        || entry_thread_id.is_none()
                                        || entry_thread_id.as_deref() == notification_thread_id)
                                    && (entry_turn_id.is_none() || *entry_turn_id == turn_id))
                            });
                    }
                    let matching_ids = pending
                        .iter()
                        .filter(|(_, entry)| {
                            (entry.turn_id.is_none() || entry.turn_id == turn_id)
                                && !(state == "completed"
                                    && entry.kind == PendingRequestKind::AsyncQuestion)
                        })
                        .map(|(request_id, _)| request_id.clone())
                        .collect::<Vec<_>>();
                    matching_ids
                        .into_iter()
                        .filter_map(|request_id| {
                            pending.remove(&request_id).map(|entry| (request_id, entry))
                        })
                        .collect::<Vec<_>>()
                };
                for (request_id, entry) in expired_pending {
                    entry.cancel_auto_resolve();
                    entry.cancel_token.cancel();
                    self.clear_wire_id_generation_if_current(
                        entry.scope,
                        &entry.wire_id.to_string(),
                        entry.generation,
                    );
                    let resolved_turn_id = entry.turn_id.or_else(|| turn_id.clone());
                    if matches!(
                        entry.kind,
                        PendingRequestKind::UserInput | PendingRequestKind::AsyncQuestion
                    ) {
                        self.emit(
                            "user-input.expired",
                            resolved_turn_id,
                            Some(request_id),
                            json!({ "reason": "turn_completed" }),
                        )
                        .await;
                    } else {
                        self.emit(
                            "request.resolved",
                            resolved_turn_id,
                            Some(request_id),
                            json!({
                                "requestType": request_type(entry.kind),
                                "decision": "cancel",
                            }),
                        )
                        .await;
                    }
                }
                let mut payload = json!({ "state": state });
                if let Some(error) = error {
                    // Codex classifies its own failures in `codexErrorInfo`.
                    // Copying the wire object verbatim leaked a provider shape
                    // into the payload and discarded that classification, so the
                    // user saw neither what failed nor whose fault it was.
                    let classified = classify_codex_error(&error);
                    payload["errorMessage"] = json!(classified.message);
                    payload["errorClass"] = json!(classified.class);
                    if let Some(variant) = codex_error_variant(&error) {
                        payload["providerReason"] = json!(variant);
                    }
                }
                if let Some(compaction_id) = turn_id
                    .as_deref()
                    .and_then(|turn_id| self.inner.end_compaction_turn(turn_id))
                {
                    payload["compactionId"] = json!(compaction_id);
                }
                self.emit("turn.completed", turn_id, None, payload).await;
            }
            "item/agentMessage/delta" => {
                let turn_id = params
                    .get("turnId")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let item_id = params
                    .get("itemId")
                    .and_then(Value::as_str)
                    .filter(|item_id| !item_id.is_empty())
                    .map(str::to_owned);
                let delta = params
                    .get("delta")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                self.emit_with_item_id(
                    "content.delta",
                    turn_id,
                    item_id,
                    None,
                    json!({
                        "streamKind": "assistant_text",
                        "delta": delta,
                    }),
                )
                .await;
            }
            // An upstream failure. One Codex does not retry also ends the turn, which
            // `turn/completed` reports.
            "error" => {
                if params.get("willRetry").and_then(Value::as_bool) == Some(true)
                    && let Some(error) = params.get("error")
                {
                    let failure = classify_codex_error(error);
                    self.emit(
                        "runtime.warning",
                        params
                            .get("turnId")
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                        None,
                        json!({
                            "message": format!(
                                "Codex is retrying after an upstream error: {}",
                                failure.message
                            ),
                            "class": failure.class,
                        }),
                    )
                    .await;
                }
            }
            // Reasoning summaries become chat reasoning (#173). Raw reasoning
            // (`item/reasoning/textDelta`, an item's `content`) is never projected.
            "item/reasoning/summaryTextDelta" => {
                let item_id = params
                    .get("itemId")
                    .and_then(Value::as_str)
                    .filter(|item_id| !item_id.is_empty())
                    .map(str::to_owned);
                let summary_index = params
                    .get("summaryIndex")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let mut delta = params
                    .get("delta")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned();
                if let Some(item_id) = &item_id {
                    let mut parts = self.inner.reasoning_summary_parts.lock().await;
                    let previous = parts.insert(item_id.clone(), summary_index);
                    if previous.is_some_and(|previous| summary_index > previous) {
                        delta.insert_str(0, "\n\n");
                    }
                }
                self.emit_with_item_id(
                    "content.delta",
                    params
                        .get("turnId")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    item_id,
                    None,
                    json!({
                        "streamKind": "reasoning_summary_text",
                        "summaryIndex": summary_index,
                        "delta": delta,
                    }),
                )
                .await;
            }
            "item/started" => {
                if let Some((turn_id, item_id)) = context_compaction_item(&params) {
                    self.emit_with_item_id(
                        "item.started",
                        Some(turn_id),
                        Some(item_id),
                        None,
                        context_compaction_payload("inProgress"),
                    )
                    .await;
                } else if let Some((turn_id, payload)) = command_item_event_payload(&params, false)
                {
                    self.emit("item.started", Some(turn_id), None, payload)
                        .await;
                }
            }
            "item/completed" => {
                if params.pointer("/item/type").and_then(Value::as_str) == Some("agentMessage")
                    && let Some(turn_id) = params
                        .get("turnId")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                    && let Some(item_id) = params
                        .pointer("/item/id")
                        .and_then(Value::as_str)
                        .filter(|item_id| !item_id.is_empty())
                        .map(str::to_owned)
                {
                    self.emit_with_item_id(
                        "message.assistant.completed",
                        Some(turn_id.clone()),
                        Some(item_id.clone()),
                        None,
                        json!({}),
                    )
                    .await;
                    if self.inner.options.runtime_mode != CodexRuntimeMode::CodeReview
                        && params.pointer("/item/delivery").and_then(Value::as_str) == Some("async")
                        && let Some(raw_questions) =
                            params.pointer("/item/questions").and_then(Value::as_array)
                    {
                        let questions = normalize_async_agent_message_questions(raw_questions);
                        if !questions.is_empty() {
                            let request_id =
                                request_scope.next_user_input_id(&format!("async:{item_id}"));
                            let instance_id = self.next_pending_instance_id();
                            let mut pending = self.inner.pending_requests.lock().await;
                            if !self.is_turn_stopped(request_scope, &turn_id) {
                                pending.insert(
                                    request_id.clone(),
                                    PendingRequest {
                                        instance_id,
                                        kind: PendingRequestKind::AsyncQuestion,
                                        scope: request_scope,
                                        connection: None,
                                        wire_id: Value::Null,
                                        generation: 0,
                                        cancel_token: CancellationToken::new(),
                                        provider_thread_id: notification_thread_id
                                            .map(str::to_owned),
                                        turn_id: Some(turn_id.clone()),
                                        questions: questions.clone(),
                                        auto_resolve_cancel: None,
                                        auto_resolve_deadline: None,
                                    },
                                );
                                self.emit(
                                    "user-input.requested",
                                    Some(turn_id),
                                    Some(request_id),
                                    json!({
                                        "questions": questions,
                                        "isBlocking": false,
                                    }),
                                )
                                .await;
                            }
                        }
                    }
                } else if let Some((turn_id, item_id)) = context_compaction_item(&params) {
                    self.emit_with_item_id(
                        "item.completed",
                        Some(turn_id),
                        Some(item_id),
                        None,
                        context_compaction_payload("completed"),
                    )
                    .await;
                } else if params.pointer("/item/type").and_then(Value::as_str) == Some("reasoning")
                {
                    let item_id = params
                        .pointer("/item/id")
                        .and_then(Value::as_str)
                        .filter(|item_id| !item_id.is_empty())
                        .map(str::to_owned);
                    if let Some(item_id) = &item_id {
                        self.inner
                            .reasoning_summary_parts
                            .lock()
                            .await
                            .remove(item_id);
                    }
                    // The completed summary is authoritative over what streamed.
                    let mut payload = json!({ "itemType": "reasoning" });
                    if let Some(text) = params
                        .pointer("/item/summary")
                        .and_then(Value::as_array)
                        .map(|parts| codex_reasoning_summary_text(parts))
                        .filter(|text| !text.is_empty())
                    {
                        payload["text"] = json!(text);
                    }
                    self.emit_with_item_id(
                        "item.completed",
                        params
                            .get("turnId")
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                        item_id,
                        None,
                        payload,
                    )
                    .await;
                } else if let Some((turn_id, payload)) = command_item_event_payload(&params, true) {
                    self.emit("item.completed", Some(turn_id), None, payload)
                        .await;
                }
            }
            unhandled => {
                // Unknown notification methods were dropped in total silence,
                // so we had no field evidence of what codex sends that BiBCode
                // ignores. Method names only — params carry conversation content.
                tracing::debug!(
                    provider = PROVIDER,
                    method = unhandled,
                    "dropped an unhandled codex notification"
                );
            }
        }
    }

    async fn restore_stop_cancelled_pending(
        &self,
        request_id: &str,
        mut pending: PendingRequest,
        scope: RequestScope,
        wire_key: &str,
        generation: u64,
    ) -> bool {
        let rearm = {
            let mut pending_map = self.inner.pending_requests.lock().await;
            let was_stop_cancelled = self
                .inner
                .stop_cancelled_generations
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .remove(&(scope, wire_key.to_owned(), generation))
                .is_some();
            if !was_stop_cancelled {
                return false;
            }
            let mut gens = self
                .inner
                .wire_id_generations
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let key = (scope, wire_key.to_owned());
            if gens.contains_key(&key) {
                return false;
            }
            let next_gen = self
                .inner
                .next_wire_id_generation
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let new_token = CancellationToken::new();
            gens.insert(
                key,
                (
                    next_gen,
                    new_token.clone(),
                    pending.provider_thread_id.clone(),
                    pending.turn_id.clone(),
                    false,
                ),
            );
            pending.generation = next_gen;
            pending.cancel_token = new_token;
            let rearm = pending.auto_resolve_deadline.map(|deadline| {
                let new_cancel = CancellationToken::new();
                pending.auto_resolve_cancel = Some(new_cancel.clone());
                (
                    pending.instance_id,
                    deadline,
                    new_cancel,
                    pending.connection.clone(),
                )
            });
            pending_map.insert(request_id.to_owned(), pending);
            rearm
        };
        if let Some((instance_id, deadline, cancel, pending_connection)) = rearm {
            let connection = match pending_connection {
                Some(conn) => conn,
                None => self.current_connection().await,
            };
            self.spawn_auto_resolve_timer(
                connection,
                request_id.to_owned(),
                instance_id,
                deadline,
                cancel,
            );
        }
        true
    }

    async fn send_root_stop_replacement_decline(
        &self,
        connection: &JsonRpcConnection,
        pending: &PendingRequest,
        scope: RequestScope,
        wire_key: &str,
        generation: u64,
    ) {
        let reply = match pending.kind {
            PendingRequestKind::CommandApproval | PendingRequestKind::FileChangeApproval => {
                json!({ "decision": "decline" })
            }
            PendingRequestKind::UserInput => json!({ "answers": {} }),
            PendingRequestKind::AsyncQuestion => return,
        };
        let replacement = {
            let mut gens = self
                .inner
                .wire_id_generations
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let removed = self
                .inner
                .root_stop_decline_generations
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .remove(&(scope, wire_key.to_owned(), generation))
                .is_some();
            if !removed {
                return;
            }
            let key = (scope, wire_key.to_owned());
            if gens.contains_key(&key) {
                return;
            }
            let next_gen = self
                .inner
                .next_wire_id_generation
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let token = CancellationToken::new();
            gens.insert(
                key,
                (
                    next_gen,
                    token.clone(),
                    pending.provider_thread_id.clone(),
                    pending.turn_id.clone(),
                    false,
                ),
            );
            (next_gen, token)
        };
        let (decline_gen, decline_token) = replacement;
        match connection
            .respond_cancellable(pending.wire_id.clone(), reply, Some(decline_token))
            .await
        {
            Ok(rx) => {
                self.spawn_wire_id_generation_cleanup(scope, wire_key.to_owned(), decline_gen, rx);
            }
            Err(_) => {
                self.clear_wire_id_generation_if_current(scope, wire_key, decline_gen);
            }
        }
    }

    fn spawn_auto_resolve_timer(
        &self,
        connection: JsonRpcConnection,
        req_id: String,
        instance_id: u64,
        deadline: tokio::time::Instant,
        cancel: CancellationToken,
    ) {
        let runtime = self.clone();
        tokio::spawn(async move {
            tokio::select! {
                biased;
                () = cancel.cancelled() => return,
                () = tokio::time::sleep_until(deadline) => {}
            }
            let expired = {
                let mut pending = runtime.inner.pending_requests.lock().await;
                let matches_instance = pending
                    .get(&req_id)
                    .is_some_and(|entry| entry.instance_id == instance_id);
                if matches_instance {
                    // Keep `claimed = false`: this timer emits an automatic empty-answer reply
                    // (never an approval), so a rejected child Stop must not cancel it and strand
                    // Codex with no card, while wire-ID reuse, `serverRequest/resolved`, and
                    // `turn/completed` still cancel it before byte 0 (#451, #456).
                    pending.remove(&req_id)
                } else {
                    None
                }
            };
            if let Some(entry) = expired {
                let mut empty_answers = serde_json::Map::new();
                for question in &entry.questions {
                    if let Some(question_id) = question
                        .get("id")
                        .and_then(Value::as_str)
                        .filter(|value| !value.is_empty())
                    {
                        empty_answers.insert(question_id.to_owned(), json!({ "answers": [] }));
                    }
                }
                let entry_wire_key = entry.wire_id.to_string();
                if let Ok(rx) = connection
                    .respond_cancellable(
                        entry.wire_id,
                        json!({ "answers": Value::Object(empty_answers) }),
                        Some(entry.cancel_token),
                    )
                    .await
                {
                    runtime.spawn_wire_id_generation_cleanup(
                        entry.scope,
                        entry_wire_key,
                        entry.generation,
                        rx,
                    );
                }
                runtime
                    .emit(
                        "user-input.expired",
                        entry.turn_id,
                        Some(req_id),
                        json!({ "reason": "auto_resolved" }),
                    )
                    .await;
            }
        });
    }

    fn mark_wire_id_claimed(&self, request_scope: RequestScope, wire_key: &str, expected_gen: u64) {
        let mut gens = self
            .inner
            .wire_id_generations
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let key = (request_scope, wire_key.to_owned());
        if let Some((gen_id, _, _, _, claimed)) = gens.get_mut(&key)
            && *gen_id == expected_gen
        {
            *claimed = true;
        }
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
            .is_some_and(|(gen_id, _, _, _, _)| *gen_id == expected_gen)
            && let Some((_, token, _, _, _)) = gens.remove(&key)
        {
            token.cancel();
        }
    }

    fn spawn_wire_id_generation_cleanup(
        &self,
        request_scope: RequestScope,
        wire_key: String,
        generation: u64,
        rx: tokio::sync::oneshot::Receiver<Result<(), ProtocolError>>,
    ) {
        let runtime = self.clone();
        tokio::spawn(async move {
            let _ = rx.await;
            runtime.clear_wire_id_generation_if_current(request_scope, &wire_key, generation);
        });
    }

    async fn advance_wire_id_generation(
        &self,
        request_scope: RequestScope,
        wire_id: &Value,
        provider_thread_id: Option<String>,
        turn_id: Option<String>,
    ) -> (u64, CancellationToken) {
        let (retired, next_gen, token) = {
            let mut pending = self.inner.pending_requests.lock().await;
            let retired_ids = pending
                .iter()
                .filter(|(_, entry)| {
                    entry.scope == request_scope
                        && entry.wire_id == *wire_id
                        && entry.kind != PendingRequestKind::AsyncQuestion
                })
                .map(|(id, _)| id.clone())
                .collect::<Vec<_>>();
            let retired = retired_ids
                .into_iter()
                .filter_map(|id| pending.remove(&id).map(|entry| (id, entry)))
                .collect::<Vec<_>>();
            let mut gens = self
                .inner
                .wire_id_generations
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let key = (request_scope, wire_id.to_string());
            if let Some((_, prev_token, _, _, _)) = gens.get(&key) {
                prev_token.cancel();
            }
            self.inner
                .stop_cancelled_generations
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .retain(|(scope, k, _), _| !(*scope == request_scope && k == &key.1));
            self.inner
                .root_stop_decline_generations
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .retain(|(scope, k, _), _| !(*scope == request_scope && k == &key.1));
            let next_gen = self
                .inner
                .next_wire_id_generation
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let token = CancellationToken::new();
            gens.insert(
                key,
                (next_gen, token.clone(), provider_thread_id, turn_id, false),
            );
            (retired, next_gen, token)
        };
        for (old_request_id, old_entry) in retired {
            old_entry.cancel_auto_resolve();
            match old_entry.kind {
                PendingRequestKind::CommandApproval | PendingRequestKind::FileChangeApproval => {
                    self.emit(
                        "request.resolved",
                        old_entry.turn_id,
                        Some(old_request_id),
                        json!({
                            "requestType": request_type(old_entry.kind),
                            "decision": "expired",
                        }),
                    )
                    .await;
                }
                PendingRequestKind::UserInput | PendingRequestKind::AsyncQuestion => {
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
        connection: JsonRpcConnection,
        request_scope: RequestScope,
        correlation_id: String,
        wire_id: Value,
        method: String,
        params: Value,
    ) -> Result<(), RuntimeError> {
        let wire_key = wire_id.to_string();
        let request_provider_thread_id = params
            .get("threadId")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let request_turn_id = params
            .get("turnId")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let (generation, cancel_token) = self
            .advance_wire_id_generation(
                request_scope,
                &wire_id,
                request_provider_thread_id.clone(),
                request_turn_id,
            )
            .await;
        match method.as_str() {
            // A code review runs on its own (#376): nobody answers a card, so it is declined at
            // once and never recorded as pending, and the turn goes on.
            "item/commandExecution/requestApproval"
            | "item/fileChange/requestApproval"
            | "item/tool/requestUserInput"
                if self.inner.options.runtime_mode == CodexRuntimeMode::CodeReview =>
            {
                let reply = if method == "item/tool/requestUserInput" {
                    json!({ "answers": {} })
                } else {
                    json!({ "decision": "decline" })
                };
                tracing::info!(
                    provider = PROVIDER,
                    method = method.as_str(),
                    "declined a Codex request in a code review"
                );
                // Keep `claimed = false`: this is an automatic decline/empty-answer (never an
                // approval), so a rejected Stop must not cancel it and strand Codex, while
                // wire-ID reuse, `serverRequest/resolved`, and `turn/completed` still cancel it.
                let rx = connection
                    .respond_cancellable(wire_id, reply, Some(cancel_token))
                    .await?;
                self.spawn_wire_id_generation_cleanup(request_scope, wire_key, generation, rx);
                Ok(())
            }
            "item/commandExecution/requestApproval" => {
                let request_id = request_scope.next_approval_id(&correlation_id);
                let turn_id = params
                    .get("turnId")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let instance_id = self.next_pending_instance_id();
                let detail = params
                    .get("reason")
                    .and_then(Value::as_str)
                    .or_else(|| params.get("command").and_then(Value::as_str))
                    .unwrap_or_default();
                let mut decline_stopped = false;
                {
                    let mut pending = self.inner.pending_requests.lock().await;
                    if turn_id
                        .as_deref()
                        .is_some_and(|tid| self.is_turn_stopped(request_scope, tid))
                    {
                        decline_stopped = true;
                    } else {
                        pending.insert(
                            request_id.clone(),
                            PendingRequest {
                                instance_id,
                                kind: PendingRequestKind::CommandApproval,
                                scope: request_scope,
                                connection: Some(connection.clone()),
                                wire_id: wire_id.clone(),
                                generation,
                                cancel_token: cancel_token.clone(),
                                provider_thread_id: request_provider_thread_id,
                                turn_id: turn_id.clone(),
                                questions: Vec::new(),
                                auto_resolve_cancel: None,
                                auto_resolve_deadline: None,
                            },
                        );
                        self.emit(
                            "request.opened",
                            turn_id,
                            Some(request_id),
                            json!({
                                "requestType": request_type(PendingRequestKind::CommandApproval),
                                "detail": detail,
                            }),
                        )
                        .await;
                    }
                }
                if decline_stopped {
                    let rx = connection
                        .respond_cancellable(
                            wire_id,
                            json!({ "decision": "decline" }),
                            Some(cancel_token),
                        )
                        .await?;
                    self.spawn_wire_id_generation_cleanup(request_scope, wire_key, generation, rx);
                }
                Ok(())
            }
            "item/fileChange/requestApproval" => {
                let request_id = request_scope.next_approval_id(&correlation_id);
                let turn_id = params
                    .get("turnId")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let instance_id = self.next_pending_instance_id();
                let detail = params
                    .get("reason")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let mut decline_stopped = false;
                {
                    let mut pending = self.inner.pending_requests.lock().await;
                    if turn_id
                        .as_deref()
                        .is_some_and(|tid| self.is_turn_stopped(request_scope, tid))
                    {
                        decline_stopped = true;
                    } else {
                        pending.insert(
                            request_id.clone(),
                            PendingRequest {
                                instance_id,
                                kind: PendingRequestKind::FileChangeApproval,
                                scope: request_scope,
                                connection: Some(connection.clone()),
                                wire_id: wire_id.clone(),
                                generation,
                                cancel_token: cancel_token.clone(),
                                provider_thread_id: request_provider_thread_id,
                                turn_id: turn_id.clone(),
                                questions: Vec::new(),
                                auto_resolve_cancel: None,
                                auto_resolve_deadline: None,
                            },
                        );
                        self.emit(
                            "request.opened",
                            turn_id,
                            Some(request_id),
                            json!({
                                "requestType": request_type(PendingRequestKind::FileChangeApproval),
                                "detail": detail,
                            }),
                        )
                        .await;
                    }
                }
                if decline_stopped {
                    let rx = connection
                        .respond_cancellable(
                            wire_id,
                            json!({ "decision": "decline" }),
                            Some(cancel_token),
                        )
                        .await?;
                    self.spawn_wire_id_generation_cleanup(request_scope, wire_key, generation, rx);
                }
                Ok(())
            }
            "item/tool/requestUserInput" => {
                let request_id = request_scope.next_user_input_id(&correlation_id);
                let turn_id = params
                    .get("turnId")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let questions =
                    normalize_questions(params.get("questions").cloned().unwrap_or(Value::Null));
                let question_list = questions.as_array().cloned().unwrap_or_default();
                if question_list
                    .iter()
                    .any(|question| question.get("isSecret").and_then(Value::as_bool) == Some(true))
                {
                    let mut empty_answers = serde_json::Map::new();
                    for question in &question_list {
                        if let Some(question_id) = question
                            .get("id")
                            .and_then(Value::as_str)
                            .filter(|value| !value.is_empty())
                        {
                            empty_answers.insert(question_id.to_owned(), json!({ "answers": [] }));
                        }
                    }
                    // Keep `claimed = false`: this is an automatic empty-answer refusal (never an
                    // approval), so a rejected Stop must not cancel it and strand Codex waiting
                    // with no card, while wire-ID reuse, `serverRequest/resolved`, and
                    // `turn/completed` still cancel it before byte 0 (#451, #456).
                    let rx = connection
                        .respond_cancellable(
                            wire_id,
                            json!({ "answers": Value::Object(empty_answers) }),
                            Some(cancel_token),
                        )
                        .await?;
                    self.spawn_wire_id_generation_cleanup(request_scope, wire_key, generation, rx);
                    self.emit(
                        "runtime.warning",
                        turn_id,
                        None,
                        json!({
                            "message": "Codex requested a secret input, which BiBCode declined to avoid storing secrets in thread history.",
                        }),
                    )
                    .await;
                    return Ok(());
                }
                let is_blocking_flag = params
                    .get("isBlocking")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let auto_resolution_ms = params
                    .get("autoResolutionMs")
                    .and_then(Value::as_u64)
                    .filter(|ms| *ms > 0);
                // Only treat an RPC `requestUserInput` as non-blocking when it carries a bounded
                // `autoResolutionMs` timeout: without one, Codex's tool handler stays suspended
                // awaiting a client JSON-RPC reply on `wire_id`, so the card must stay blocking.
                let effective_non_blocking = !is_blocking_flag && auto_resolution_ms.is_some();
                let instance_id = self.next_pending_instance_id();
                let auto_resolve_cancel = effective_non_blocking.then(CancellationToken::new);
                let auto_resolve_deadline = auto_resolution_ms
                    .filter(|_| effective_non_blocking)
                    .map(|ms| tokio::time::Instant::now() + Duration::from_millis(ms));
                let mut payload = json!({
                    "questions": questions,
                });
                if effective_non_blocking {
                    payload["isBlocking"] = json!(false);
                }
                let mut decline_stopped = false;
                {
                    let mut pending = self.inner.pending_requests.lock().await;
                    if turn_id
                        .as_deref()
                        .is_some_and(|tid| self.is_turn_stopped(request_scope, tid))
                    {
                        decline_stopped = true;
                    } else {
                        pending.insert(
                            request_id.clone(),
                            PendingRequest {
                                instance_id,
                                kind: PendingRequestKind::UserInput,
                                scope: request_scope,
                                connection: Some(connection.clone()),
                                wire_id: wire_id.clone(),
                                generation,
                                cancel_token: cancel_token.clone(),
                                provider_thread_id: request_provider_thread_id,
                                turn_id: turn_id.clone(),
                                questions: question_list,
                                auto_resolve_cancel: auto_resolve_cancel.clone(),
                                auto_resolve_deadline,
                            },
                        );
                        self.emit(
                            "user-input.requested",
                            turn_id,
                            Some(request_id.clone()),
                            payload,
                        )
                        .await;
                    }
                }
                if decline_stopped {
                    let rx = connection
                        .respond_cancellable(wire_id, json!({ "answers": {} }), Some(cancel_token))
                        .await?;
                    self.spawn_wire_id_generation_cleanup(request_scope, wire_key, generation, rx);
                    return Ok(());
                }
                if let (Some(deadline), Some(cancel)) = (auto_resolve_deadline, auto_resolve_cancel)
                {
                    self.spawn_auto_resolve_timer(
                        connection.clone(),
                        request_id,
                        instance_id,
                        deadline,
                        cancel,
                    );
                }
                Ok(())
            }
            _ => {
                let rx = connection
                    .respond_error_cancellable(
                        wire_id,
                        super::protocol::JsonRpcErrorShape {
                            code: -32601,
                            message: format!("Method not found: {method}"),
                            data: None,
                        },
                        Some(cancel_token),
                    )
                    .await?;
                self.spawn_wire_id_generation_cleanup(request_scope, wire_key, generation, rx);
                Ok(())
            }
        }
    }

    fn current_request_scope(&self) -> Option<RequestScope> {
        *self
            .inner
            .active_request_scope
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn is_request_scope_active(&self, scope: RequestScope) -> bool {
        self.current_request_scope() == Some(scope)
    }

    fn next_reply_hold_id(&self) -> u64 {
        self.inner
            .next_reply_hold_id
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    }

    fn record_stopped_turn(&self, scope: RequestScope, turn_id: &str) {
        let mut stopped = self
            .inner
            .stopped_turn_ids
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if stopped.iter().any(|(existing_scope, existing_turn)| {
            *existing_scope == scope && existing_turn == turn_id
        }) {
            return;
        }
        if stopped.len() >= 64 {
            stopped.pop_front();
        }
        stopped.push_back((scope, turn_id.to_owned()));
        self.inner.stop_notify.notify_waiters();
    }

    fn is_turn_stopped(&self, scope: RequestScope, turn_id: &str) -> bool {
        self.inner
            .stopped_turn_ids
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .iter()
            .any(|(existing_scope, existing_turn)| {
                *existing_scope == scope && existing_turn == turn_id
            })
    }

    fn begin_reply_event_hold(
        &self,
        hold_id: u64,
        scope: RequestScope,
        connection: JsonRpcConnection,
    ) {
        let active = self
            .inner
            .active_request_scope
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if *active != Some(scope) {
            return;
        }
        let mut hold = self
            .inner
            .reply_event_hold
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if hold.is_none() {
            *hold = Some(ReplyEventHold {
                hold_id,
                scope,
                connection,
                resolved: None,
                published: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                events: Vec::new(),
                buffered_bytes: 0,
            });
        }
    }

    async fn finish_reply_event_hold(
        &self,
        hold_id: u64,
        scope: RequestScope,
        resolved: Option<RuntimeEvent>,
    ) -> bool {
        // Arbitrate with overflow synchronously before awaiting `event_counter`: if this hold is
        // still active and owned by this writer, attach `resolved` inside it and retain its
        // `published` flag so even if overflow publishes `resolved` and reconnect subsequently
        // retires the scope before we acquire `event_counter`, we still report the exact
        // publication outcome (#451, #456).
        let published = {
            let active = self
                .inner
                .active_request_scope
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let is_active = *active == Some(scope);
            let mut hold = self
                .inner
                .reply_event_hold
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if is_active
                && let Some(active_hold) = hold.as_mut()
                && active_hold.hold_id == hold_id
                && active_hold.scope == scope
            {
                active_hold.resolved = resolved;
                Some(Arc::clone(&active_hold.published))
            } else {
                None
            }
        };
        let Some(published) = published else {
            return false;
        };
        let mut counter = self.inner.event_counter.lock().await;
        let (is_active, taken) = {
            let active = self
                .inner
                .active_request_scope
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let is_active = *active == Some(scope);
            let mut hold = self
                .inner
                .reply_event_hold
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let taken = if hold
                .as_ref()
                .is_some_and(|entry| entry.hold_id == hold_id && entry.scope == scope)
            {
                hold.take()
            } else {
                None
            };
            (is_active, taken)
        };
        let Some(entry) = taken else {
            return published.load(std::sync::atomic::Ordering::Acquire);
        };
        if is_active && let Some(mut event) = entry.resolved {
            *counter += 1;
            event.event_id = format!("evt-{}", *counter);
            let _ = self.inner.events_tx.send(event);
            published.store(true, std::sync::atomic::Ordering::Release);
        }
        for mut event in entry.events {
            *counter += 1;
            event.event_id = format!("evt-{}", *counter);
            let _ = self.inner.events_tx.send(event);
        }
        published.load(std::sync::atomic::Ordering::Acquire)
    }

    async fn retire_reply_event_hold(&self) {
        let mut counter = self.inner.event_counter.lock().await;
        let buffered = {
            let mut active = self
                .inner
                .active_request_scope
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            *active = None;
            self.inner.stop_notify.notify_waiters();
            self.inner
                .reply_event_hold
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take()
                .map_or_else(Vec::new, |entry| entry.events)
        };
        for mut event in buffered {
            *counter += 1;
            event.event_id = format!("evt-{}", *counter);
            let _ = self.inner.events_tx.send(event);
        }
    }

    fn drain_reply_event_hold_locked(
        &self,
        counter: &mut u64,
        entry: ReplyEventHold,
        publish_resolved: bool,
    ) {
        if publish_resolved && let Some(mut event) = entry.resolved {
            *counter += 1;
            event.event_id = format!("evt-{}", *counter);
            let _ = self.inner.events_tx.send(event);
            entry
                .published
                .store(true, std::sync::atomic::Ordering::Release);
        }
        for mut event in entry.events {
            *counter += 1;
            event.event_id = format!("evt-{}", *counter);
            let _ = self.inner.events_tx.send(event);
        }
    }

    /// Atomically retires `target_scope` and takes its `reply_event_hold` under
    /// `session` -> `event_counter` so:
    /// 1. A concurrent follow-up `turn/start` cannot slip between `session.status = "closed"` and
    ///    scope retirement.
    /// 2. A concurrent `finish_reply_event_hold` that already attached `resolved` and is awaiting
    ///    `event_counter` either acquires `event_counter` first (while the scope is still active)
    ///    or arrives second (after this drain already published `entry.resolved` and marked
    ///    `entry.published = true`), never losing a committed resolution (#451, #456).
    async fn retire_scope_and_drain_hold(
        &self,
        target_scope: RequestScope,
        close_session: bool,
    ) -> Option<String> {
        let mut session = self.inner.session.lock().await;
        let active_turn_id = if close_session {
            session.status = "closed".to_owned();
            session.active_turn_id.take()
        } else {
            None
        };
        let mut counter = self.inner.event_counter.lock().await;
        let taken = {
            let mut active = self
                .inner
                .active_request_scope
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if *active == Some(target_scope) {
                *active = None;
                self.inner.stop_notify.notify_waiters();
            }
            let mut hold = self
                .inner
                .reply_event_hold
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if hold
                .as_ref()
                .is_some_and(|entry| entry.scope == target_scope)
            {
                hold.take()
            } else {
                None
            }
        };
        drop(session);
        if let Some(entry) = taken {
            self.drain_reply_event_hold_locked(&mut counter, entry, true);
        }
        active_turn_id
    }

    async fn flush_stale_reply_event_hold(&self, current_scope: RequestScope) {
        let mut counter = self.inner.event_counter.lock().await;
        let buffered = {
            let mut hold = self
                .inner
                .reply_event_hold
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if hold
                .as_ref()
                .is_some_and(|entry| entry.scope != current_scope)
            {
                hold.take().map_or_else(Vec::new, |entry| entry.events)
            } else {
                Vec::new()
            }
        };
        for mut event in buffered {
            *counter += 1;
            event.event_id = format!("evt-{}", *counter);
            let _ = self.inner.events_tx.send(event);
        }
    }

    fn dispatch_event_locked(&self, counter: &mut u64, mut event: RuntimeEvent) -> bool {
        let overflow = {
            let mut hold = self
                .inner
                .reply_event_hold
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(active_hold) = hold.as_mut() {
                let event_bytes = runtime_event_approx_bytes(&event);
                if active_hold.buffered_bytes.saturating_add(event_bytes)
                    <= MAX_REPLY_EVENT_HOLD_BYTES
                {
                    active_hold.buffered_bytes =
                        active_hold.buffered_bytes.saturating_add(event_bytes);
                    active_hold.events.push(event);
                    return !self.inner.events_tx.is_closed();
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
                    .close_with_failure(
                        "Codex reply flush stalled beyond reply event hold buffer budget"
                            .to_owned(),
                    )
                    .await;
            });
            if let Some(mut resolved_event) = stalled.resolved {
                *counter += 1;
                resolved_event.event_id = format!("evt-{}", *counter);
                if self.inner.events_tx.send(resolved_event).is_err() {
                    return false;
                }
                stalled
                    .published
                    .store(true, std::sync::atomic::Ordering::Release);
            }
            for mut buffered_event in stalled.events {
                *counter += 1;
                buffered_event.event_id = format!("evt-{}", *counter);
                if self.inner.events_tx.send(buffered_event).is_err() {
                    return false;
                }
            }
        }
        *counter += 1;
        event.event_id = format!("evt-{}", *counter);
        self.inner.events_tx.send(event).is_ok()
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
        let event = RuntimeEvent {
            event_id: String::new(),
            provider: PROVIDER.to_owned(),
            created_at: FIXED_EVENT_TIME.to_owned(),
            event_type: event_type.to_owned(),
            thread_id: self.inner.options.thread_id.clone(),
            turn_id,
            item_id,
            request_id,
            payload,
            native_event_id: None,
            activity: Vec::new(),
            activity_controls: Vec::new(),
        };
        self.dispatch_event_locked(&mut counter, event);
    }

    async fn emit_activity(
        &self,
        receive_sequence: u128,
        activity_epoch: u64,
        activity: Vec<crate::activity::ProviderActivityMutation>,
        activity_controls: Vec<crate::activity::ProviderActivityControlUpdate>,
    ) {
        let mut counter = self.inner.event_counter.lock().await;
        let state = self.inner.activity.lock().await;
        if !state.agent_activity_enabled || state.reconciliation_epoch != activity_epoch {
            return;
        }
        let event = RuntimeEvent {
            event_id: String::new(),
            provider: PROVIDER.to_owned(),
            created_at: FIXED_EVENT_TIME.to_owned(),
            event_type: "activity.native".to_owned(),
            thread_id: self.inner.options.thread_id.clone(),
            turn_id: None,
            item_id: None,
            request_id: None,
            payload: json!({}),
            native_event_id: Some(format!("codex:activity:{receive_sequence}")),
            activity,
            activity_controls,
        };
        self.dispatch_event_locked(&mut counter, event);
    }

    fn reconciliation_is_current_locked(
        &self,
        pass: &ReconciliationPass,
        activity: &RuntimeActivityState,
    ) -> bool {
        !pass.cancellation.is_cancelled()
            && activity.agent_activity_enabled
            && activity.reconciliation_epoch == pass.epoch
            && activity.tracker.is_root_thread(&pass.root_thread_id)
    }

    async fn reconciliation_epoch(&self) -> u64 {
        self.inner.activity.lock().await.reconciliation_epoch
    }

    async fn emit_reconciliation(
        &self,
        pass: &ReconciliationPass,
        emission: ReconciliationEmission,
    ) {
        let mut counter = self.inner.event_counter.lock().await;
        let mut activity_state = self.inner.activity.lock().await;
        if !self.reconciliation_is_current_locked(pass, &activity_state) {
            return;
        }
        if let ReconciliationEmission::Successful {
            capabilities,
            mutations,
        } = emission
        {
            activity_state.capabilities = capabilities;
            if !activity_state.pending_reconciliation_topology_valid {
                let _ = self.dispatch_event_locked(
                    &mut counter,
                    RuntimeEvent {
                        event_id: String::new(),
                        provider: PROVIDER.to_owned(),
                        created_at: FIXED_EVENT_TIME.to_owned(),
                        event_type: "runtime.warning".to_owned(),
                        thread_id: self.inner.options.thread_id.clone(),
                        turn_id: None,
                        item_id: None,
                        request_id: None,
                        payload: json!({
                            "message": "Codex activity reconciliation cannot safely order staged topology"
                        }),
                        native_event_id: None,
                        activity: Vec::new(),
                        activity_controls: Vec::new(),
                    },
                );
                return;
            }
            let mut scope_mutations = Some(mutations);
            loop {
                let prefix = scope_mutations.take().unwrap_or_default();
                let record_capacity = RECONCILIATION_MUTATION_LIMIT - prefix.len();
                let record_count =
                    record_capacity.min(activity_state.pending_reconciliation_mutations.len());
                let final_batch =
                    record_count == activity_state.pending_reconciliation_mutations.len();
                let mut activity = prefix;
                activity.extend(
                    activity_state.pending_reconciliation_mutations[..record_count]
                        .iter()
                        .cloned(),
                );

                let sequence = activity_state.next_reconciliation_sequence;
                let Some(next) = sequence.checked_add(1) else {
                    return;
                };
                activity_state.next_reconciliation_sequence = next;
                let event = RuntimeEvent {
                    event_id: String::new(),
                    provider: PROVIDER.to_owned(),
                    created_at: FIXED_EVENT_TIME.to_owned(),
                    event_type: "activity.native".to_owned(),
                    thread_id: self.inner.options.thread_id.clone(),
                    turn_id: None,
                    item_id: None,
                    request_id: None,
                    payload: json!({}),
                    native_event_id: Some(format!("codex:reconciliation:{sequence}")),
                    activity,
                    activity_controls: if final_batch {
                        activity_state.current_reconciliation_controls()
                    } else {
                        Vec::new()
                    },
                };
                if !self.dispatch_event_locked(&mut counter, event) {
                    return;
                }
                activity_state
                    .pending_reconciliation_mutations
                    .drain(..record_count);
                if final_batch {
                    activity_state.pending_reconciliation_controls.clear();
                }
                if activity_state.pending_reconciliation_mutations.is_empty() {
                    return;
                }
            }
        }
        let (event_type, payload, native_event_id, activity) = match emission {
            ReconciliationEmission::Successful { .. } => unreachable!("handled above"),
            ReconciliationEmission::Stale => {
                let sequence = activity_state.next_reconciliation_sequence;
                let Some(next) = sequence.checked_add(1) else {
                    return;
                };
                activity_state.next_reconciliation_sequence = next;
                (
                    "activity.native",
                    json!({}),
                    Some(format!("codex:reconciliation:{sequence}")),
                    vec![ProviderActivityMutation::SetScope {
                        capabilities: activity_state.capabilities.clone(),
                        observation_state: ActivityObservationState::Stale,
                    }],
                )
            }
            ReconciliationEmission::Warning(message) => (
                "runtime.warning",
                json!({"message": message}),
                None,
                Vec::new(),
            ),
        };
        let event = RuntimeEvent {
            event_id: String::new(),
            provider: PROVIDER.to_owned(),
            created_at: FIXED_EVENT_TIME.to_owned(),
            event_type: event_type.to_owned(),
            thread_id: self.inner.options.thread_id.clone(),
            turn_id: None,
            item_id: None,
            request_id: None,
            payload,
            native_event_id,
            activity,
            activity_controls: Vec::new(),
        };
        let _ = self.dispatch_event_locked(&mut counter, event);
    }

    async fn provider_thread_id(&self) -> Result<String, RuntimeError> {
        self.inner
            .session
            .lock()
            .await
            .resume_cursor
            .clone()
            .ok_or(RuntimeError::MissingProviderThreadId)
    }
}

const MAX_REPLY_EVENT_HOLD_BYTES: usize = 8 * 1024 * 1024;
const FOLLOWUP_INTERRUPT_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Copy)]
struct AsyncQuestionFence<'a> {
    stop_gen: u64,
    request_id: &'a str,
    scope: RequestScope,
    owning_turn_id: Option<&'a str>,
}

struct PendingFollowupTimeout {
    rx: tokio::sync::oneshot::Receiver<Result<Value, ProtocolError>>,
    scope: RequestScope,
    connection: JsonRpcConnection,
    provider_thread_id: String,
}

enum SendTurnOutcomeError {
    Runtime(RuntimeError),
    TimedOut(PendingFollowupTimeout),
}

impl SendTurnOutcomeError {
    fn into_runtime_error(self) -> RuntimeError {
        match self {
            Self::Runtime(err) => err,
            Self::TimedOut(_) => RuntimeError::InvalidPayload {
                message: "Codex timed out while starting a follow-up turn for your answer."
                    .to_owned(),
            },
        }
    }
}

struct ReplyEventHold {
    hold_id: u64,
    scope: RequestScope,
    connection: JsonRpcConnection,
    resolved: Option<RuntimeEvent>,
    published: Arc<std::sync::atomic::AtomicBool>,
    events: Vec<RuntimeEvent>,
    buffered_bytes: usize,
}

fn runtime_event_approx_bytes(event: &RuntimeEvent) -> usize {
    let activity_bytes = event
        .activity
        .iter()
        .fold(0usize, |acc, item| acc.saturating_add(item.approx_bytes()));
    let control_bytes = event
        .activity_controls
        .iter()
        .fold(0usize, |acc, item| acc.saturating_add(item.approx_bytes()));
    128usize
        .saturating_add(event.event_type.len())
        .saturating_add(event.thread_id.len())
        .saturating_add(event.turn_id.as_ref().map_or(0, String::len))
        .saturating_add(event.item_id.as_ref().map_or(0, String::len))
        .saturating_add(event.request_id.as_ref().map_or(0, String::len))
        .saturating_add(event.native_event_id.as_ref().map_or(0, String::len))
        .saturating_add(json_value_approx_bytes(&event.payload))
        .saturating_add(activity_bytes)
        .saturating_add(control_bytes)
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

/// Which root turn runs the compaction BiBCode asked for.
#[derive(Debug, Default)]
struct CodexCompactionTag {
    /// Asked for; the next root turn Codex starts is its turn.
    pending: Option<String>,
    /// The compaction's turn, with its compaction id, until it completes.
    turn: Option<(String, String)>,
}

impl RuntimeInner {
    fn compaction_tag(&self) -> std::sync::MutexGuard<'_, CodexCompactionTag> {
        self.compaction
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// The compaction id a starting root turn runs, if BiBCode asked for one.
    fn tag_compaction_turn(&self, turn_id: &str) -> Option<String> {
        let mut tag = self.compaction_tag();
        let compaction_id = tag.pending.take()?;
        tag.turn = Some((turn_id.to_owned(), compaction_id.clone()));
        Some(compaction_id)
    }

    /// The compaction id of a completing turn, if it was a compaction's.
    fn end_compaction_turn(&self, turn_id: &str) -> Option<String> {
        let mut tag = self.compaction_tag();
        if tag.turn.as_ref().is_some_and(|(turn, _)| turn == turn_id) {
            return tag.turn.take().map(|(_, compaction_id)| compaction_id);
        }
        None
    }

    async fn options_resume_cursor_set(&self, resume_cursor: Option<String>) {
        let mut session = self.session.lock().await;
        session.resume_cursor = resume_cursor;
    }
}

fn merge_reconciliation_hints(
    current: ReconciliationHint,
    next: ReconciliationHint,
) -> ReconciliationHint {
    match next.epoch.cmp(&current.epoch) {
        std::cmp::Ordering::Greater => next,
        std::cmp::Ordering::Equal => ReconciliationHint {
            immediate: current.immediate || next.immediate,
            epoch: current.epoch,
        },
        std::cmp::Ordering::Less => current,
    }
}

fn enqueue_reconciliation_candidate(
    candidates: &mut VecDeque<String>,
    candidate_ids: &mut HashSet<String>,
    native_thread_id: String,
) {
    if native_thread_id.is_empty()
        || candidate_ids.len() == usize::from(RECONCILIATION_DESCENDANT_LIMIT)
        || !candidate_ids.insert(native_thread_id.clone())
    {
        return;
    }
    candidates.push_back(native_thread_id);
}

#[cfg(test)]
fn bounded_reconciliation_mutations(
    mut scope_mutations: Vec<ProviderActivityMutation>,
    record_mutations: Vec<ProviderActivityMutation>,
) -> Vec<ProviderActivityMutation> {
    let record_capacity = RECONCILIATION_MUTATION_LIMIT - scope_mutations.len();
    scope_mutations.extend(bounded_record_reconciliation_mutations(
        record_mutations,
        record_capacity,
        true,
    ));
    scope_mutations
}

#[cfg(test)]
fn bounded_record_reconciliation_mutations(
    record_mutations: Vec<ProviderActivityMutation>,
    capacity: usize,
    assert_structural_bound: bool,
) -> Vec<ProviderActivityMutation> {
    let mut structural_mutations = Vec::new();
    let mut history_entries = Vec::new();
    for (index, mutation) in record_mutations.into_iter().enumerate() {
        match mutation {
            ProviderActivityMutation::AppendEntry(entry) => {
                history_entries.push((index, entry));
            }
            mutation => structural_mutations.push(mutation),
        }
    }

    let mut retained_actor_upserts = HashMap::new();
    structural_mutations = structural_mutations
        .into_iter()
        .rev()
        .filter(|mutation| {
            let ProviderActivityMutation::UpsertActor(actor) = mutation else {
                return true;
            };
            let retained = retained_actor_upserts.entry(actor.id.clone()).or_insert(0);
            if *retained == 2 {
                return false;
            }
            *retained += 1;
            true
        })
        .collect::<Vec<_>>();
    structural_mutations.reverse();

    // Reconciliation admits at most 50 descendants and 128 background items.
    // Root-history hints can add a provisional actor upsert before the existing
    // discovery and terminal upserts. Retaining only the newest two states for
    // each actor preserves the established structural budget and final state.
    if assert_structural_bound {
        assert!(
            structural_mutations.len() <= capacity,
            "bounded Codex reconciliation structural mutations"
        );
    } else if structural_mutations.len() > capacity {
        structural_mutations.drain(..structural_mutations.len() - capacity);
    }
    let history_capacity = capacity - structural_mutations.len();
    history_entries.sort_by(|(left_index, left), (right_index, right)| {
        left.created_at
            .cmp(&right.created_at)
            .then_with(|| left_index.cmp(right_index))
    });
    let drop_count = history_entries.len().saturating_sub(history_capacity);

    structural_mutations.extend(
        history_entries
            .into_iter()
            .skip(drop_count)
            .map(|(_, entry)| ProviderActivityMutation::AppendEntry(entry)),
    );
    structural_mutations
}

struct BoundedPendingReconciliation {
    mutations: Vec<ProviderActivityMutation>,
    topology_valid: bool,
}

struct PendingActorOrdering {
    mutations: Vec<ProviderActivityMutation>,
    topology_valid: bool,
}

struct PendingActorMutationState {
    original_index: usize,
    actor: crate::activity::ActivityActorSummary,
}

fn bounded_pending_reconciliation_mutations(
    mutations: Vec<ProviderActivityMutation>,
) -> BoundedPendingReconciliation {
    let mut actor_upserts = Vec::new();
    let mut work_item_upserts = Vec::new();
    let mut actor_removals = Vec::new();
    let mut work_item_removals = Vec::new();
    let mut history_entries = Vec::new();
    let mut other_mutations = Vec::new();
    for (index, mutation) in mutations.into_iter().enumerate() {
        match mutation {
            ProviderActivityMutation::UpsertActor(actor) => actor_upserts.push((index, actor)),
            ProviderActivityMutation::UpsertWorkItem(work_item) => {
                work_item_upserts.push((index, work_item));
            }
            ProviderActivityMutation::RemoveActor { actor_id } => {
                actor_removals.push((index, actor_id));
            }
            ProviderActivityMutation::RemoveWorkItem { work_item_id } => {
                work_item_removals.push((index, work_item_id));
            }
            ProviderActivityMutation::AppendEntry(entry) => history_entries.push((index, entry)),
            mutation => other_mutations.push((index, mutation)),
        }
    }

    let mut retained_actor_upserts = HashMap::new();
    actor_upserts = actor_upserts
        .into_iter()
        .rev()
        .filter(|(_, actor)| {
            let retained = retained_actor_upserts.entry(actor.id.clone()).or_insert(0);
            if *retained == 2 {
                return false;
            }
            *retained += 1;
            true
        })
        .collect();
    actor_upserts.reverse();
    let latest_actor_upsert = actor_upserts
        .iter()
        .map(|(index, actor)| (actor.id.clone(), *index))
        .collect::<HashMap<_, _>>();

    let mut retained_work_item_upserts = HashMap::new();
    work_item_upserts = work_item_upserts
        .into_iter()
        .rev()
        .filter(|(_, work_item)| {
            let retained = retained_work_item_upserts
                .entry(work_item.id.clone())
                .or_insert(0);
            if *retained == 2 {
                return false;
            }
            *retained += 1;
            true
        })
        .collect();
    work_item_upserts.reverse();
    let latest_work_item_upsert = work_item_upserts
        .iter()
        .map(|(index, work_item)| (work_item.id.clone(), *index))
        .collect::<HashMap<_, _>>();

    let mut retained_actor_removals = HashSet::new();
    actor_removals = actor_removals
        .into_iter()
        .rev()
        .filter(|(index, actor_id)| {
            retained_actor_removals.insert(actor_id.clone())
                && latest_actor_upsert
                    .get(actor_id)
                    .is_none_or(|upsert_index| index > upsert_index)
        })
        .collect();
    actor_removals.reverse();
    let mut retained_work_item_removals = HashSet::new();
    work_item_removals = work_item_removals
        .into_iter()
        .rev()
        .filter(|(index, work_item_id)| {
            retained_work_item_removals.insert(work_item_id.clone())
                && latest_work_item_upsert
                    .get(work_item_id)
                    .is_none_or(|upsert_index| index > upsert_index)
        })
        .collect();
    work_item_removals.reverse();

    let actor_upserts = topologically_order_pending_actor_upserts(actor_upserts);
    other_mutations.sort_by_key(|(index, _)| *index);
    work_item_upserts.sort_by_key(|(index, _)| *index);
    work_item_removals.sort_by_key(|(index, _)| *index);
    actor_removals.sort_by_key(|(index, _)| *index);
    let structural_count = other_mutations.len()
        + actor_upserts.mutations.len()
        + work_item_upserts.len()
        + work_item_removals.len()
        + actor_removals.len();
    assert!(
        structural_count <= RECONCILIATION_PENDING_MUTATION_LIMIT,
        "bounded Codex pending reconciliation structural mutations"
    );

    history_entries.sort_by(|(left_index, left), (right_index, right)| {
        left.created_at
            .cmp(&right.created_at)
            .then_with(|| left_index.cmp(right_index))
    });
    let first_event_record_capacity =
        RECONCILIATION_MUTATION_LIMIT - RECONCILIATION_SCOPE_MUTATION_COUNT;
    let history_capacity = if structural_count <= first_event_record_capacity {
        first_event_record_capacity - structural_count
    } else {
        RECONCILIATION_PENDING_MUTATION_LIMIT - structural_count
    };
    let drop_count = history_entries.len().saturating_sub(history_capacity);

    let mutations = other_mutations
        .into_iter()
        .map(|(_, mutation)| mutation)
        .chain(actor_upserts.mutations)
        .chain(
            work_item_upserts
                .into_iter()
                .map(|(_, work_item)| ProviderActivityMutation::UpsertWorkItem(work_item)),
        )
        .chain(
            history_entries
                .into_iter()
                .skip(drop_count)
                .map(|(_, entry)| ProviderActivityMutation::AppendEntry(entry)),
        )
        .chain(
            work_item_removals
                .into_iter()
                .map(|(_, work_item_id)| ProviderActivityMutation::RemoveWorkItem { work_item_id }),
        )
        .chain(
            actor_removals
                .into_iter()
                .map(|(_, actor_id)| ProviderActivityMutation::RemoveActor { actor_id }),
        )
        .collect();
    BoundedPendingReconciliation {
        mutations,
        topology_valid: actor_upserts.topology_valid,
    }
}

fn topologically_order_pending_actor_upserts(
    actor_upserts: Vec<(usize, crate::activity::ActivityActorSummary)>,
) -> PendingActorOrdering {
    let states = actor_upserts
        .into_iter()
        .map(|(original_index, actor)| PendingActorMutationState {
            original_index,
            actor,
        })
        .collect::<Vec<_>>();
    let fallback = || {
        states
            .iter()
            .map(|state| ProviderActivityMutation::UpsertActor(state.actor.clone()))
            .collect::<Vec<_>>()
    };
    let mut states_by_actor = HashMap::<String, Vec<usize>>::new();
    for (state_index, state) in states.iter().enumerate() {
        states_by_actor
            .entry(state.actor.id.clone())
            .or_default()
            .push(state_index);
    }

    let mut outgoing = vec![Vec::<usize>::new(); states.len()];
    let mut indegree = vec![0_usize; states.len()];
    let mut add_edge = |from: usize, to: usize| {
        if from != to && !outgoing[from].contains(&to) {
            outgoing[from].push(to);
            indegree[to] += 1;
        }
    };
    for actor_states in states_by_actor.values() {
        for pair in actor_states.windows(2) {
            add_edge(pair[0], pair[1]);
        }
    }
    for (state_index, state) in states.iter().enumerate() {
        if state.actor.name.is_empty() {
            continue;
        }
        let Some(parent_actor_id) = state.actor.parent_actor_id.as_ref() else {
            continue;
        };
        let Some(parent_states) = states_by_actor.get(parent_actor_id) else {
            continue;
        };
        let parent_state = parent_states
            .iter()
            .rev()
            .copied()
            .find(|parent_state| {
                !states[*parent_state].actor.name.is_empty()
                    && states[*parent_state].original_index <= state.original_index
            })
            .or_else(|| {
                parent_states
                    .iter()
                    .copied()
                    .find(|parent_state| !states[*parent_state].actor.name.is_empty())
            });
        if let Some(parent_state) = parent_state {
            add_edge(parent_state, state_index);
        }
    }

    let mut ready = states
        .iter()
        .enumerate()
        .filter(|(state_index, _)| indegree[*state_index] == 0)
        .map(|(state_index, state)| (state.original_index, state_index))
        .collect::<BTreeSet<_>>();
    let mut ordered_indexes = Vec::with_capacity(states.len());
    while let Some((_, state_index)) = ready.pop_first() {
        ordered_indexes.push(state_index);
        for dependent in &outgoing[state_index] {
            indegree[*dependent] -= 1;
            if indegree[*dependent] == 0 {
                ready.insert((states[*dependent].original_index, *dependent));
            }
        }
    }
    if ordered_indexes.len() != states.len()
        || !pending_actor_transitions_are_valid(&states, &ordered_indexes)
    {
        return PendingActorOrdering {
            mutations: fallback(),
            topology_valid: false,
        };
    }
    PendingActorOrdering {
        mutations: ordered_indexes
            .into_iter()
            .map(|state_index| {
                ProviderActivityMutation::UpsertActor(states[state_index].actor.clone())
            })
            .collect(),
        topology_valid: true,
    }
}

fn pending_actor_transitions_are_valid(
    states: &[PendingActorMutationState],
    ordered_indexes: &[usize],
) -> bool {
    let materializing_actor_ids = states
        .iter()
        .filter_map(|state| {
            let actor = &state.actor;
            (!actor.name.is_empty()).then(|| actor.id.clone())
        })
        .collect::<HashSet<_>>();
    let mut materialized = HashSet::new();
    let mut parents = HashMap::<String, Option<String>>::new();
    for state_index in ordered_indexes {
        let actor = &states[*state_index].actor;
        if actor.name.is_empty() {
            continue;
        }
        if actor
            .parent_actor_id
            .as_ref()
            .is_some_and(|parent_actor_id| {
                materializing_actor_ids.contains(parent_actor_id)
                    && !materialized.contains(parent_actor_id)
            })
        {
            return false;
        }
        parents.insert(actor.id.clone(), actor.parent_actor_id.clone());
        materialized.insert(actor.id.clone());

        let mut ancestry = HashSet::from([actor.id.as_str()]);
        let mut cursor = actor.parent_actor_id.as_deref();
        while let Some(parent_actor_id) = cursor {
            if !ancestry.insert(parent_actor_id) {
                return false;
            }
            cursor = parents
                .get(parent_actor_id)
                .and_then(|parent| parent.as_deref());
        }
    }
    true
}

/// The thread's `historyMode` (`legacy` or `paginated`), absent from Codex before history modes.
fn thread_history_mode(thread: Option<&Value>) -> Option<String> {
    thread
        .and_then(|thread| thread.get("historyMode"))
        .and_then(Value::as_str)
        .map(str::to_owned)
}

/// Codex's `thread/turns/list` page-size ceiling.
const TURNS_PAGE_LIMIT: u64 = 100;

/// `thread/revert` drops `beforeTurnId` and every later turn, so dropping `num_turns` turns
/// targets the `num_turns`-th newest one. When Codex holds fewer turns (a fallback
/// `thread/start` replaced the thread), its oldest turn is the target and all are dropped.
async fn oldest_rolled_back_turn_id(
    connection: &JsonRpcConnection,
    thread_id: &str,
    num_turns: u64,
) -> Result<String, RuntimeError> {
    let mut remaining = num_turns;
    let mut cursor: Option<String> = None;
    let mut oldest = None;
    loop {
        let mut params = json!({
            "threadId": thread_id,
            "limit": remaining.min(TURNS_PAGE_LIMIT),
            "sortDirection": "desc",
            "itemsView": "notLoaded",
        });
        if let Some(cursor) = &cursor {
            params["cursor"] = json!(cursor);
        }
        let page = connection.request("thread/turns/list", params).await?;
        let turns = page.get("data").and_then(Value::as_array).ok_or_else(|| {
            RuntimeError::InvalidPayload {
                message: "thread/turns/list response missing data array".to_owned(),
            }
        })?;
        for turn in turns {
            if remaining == 0 {
                break;
            }
            let turn_id = turn
                .get("id")
                .and_then(Value::as_str)
                .filter(|turn_id| !turn_id.is_empty())
                .ok_or_else(|| RuntimeError::InvalidPayload {
                    message: "thread/turns/list turn missing id".to_owned(),
                })?;
            oldest = Some(turn_id.to_owned());
            remaining -= 1;
        }
        let next_cursor = page.get("nextCursor").and_then(Value::as_str);
        if remaining == 0
            || turns.is_empty()
            || next_cursor.is_none_or(|next| cursor.as_deref() == Some(next))
        {
            break;
        }
        cursor = next_cursor.map(str::to_owned);
    }
    oldest.ok_or_else(|| RuntimeError::InvalidPayload {
        message: "thread/turns/list returned no turns to revert".to_owned(),
    })
}

/// Pages delivery readback scans (2,000 turns) before the delivery is reported unknown.
const DELIVERY_READBACK_PAGE_LIMIT: usize = 100;

/// Why a reconciliation history read produced no thread.
enum HistoryReadFailure {
    /// Codex answered that this method does not exist.
    MissingMethod(&'static str),
    /// Codex answered, but the reply does not decode or exceeds the bound after trimming.
    Undecodable {
        method: &'static str,
        error: String,
    },
    Cancelled,
    /// Any other request failure, which makes the pass stale.
    Request,
}

fn history_request_failure(method: &'static str, error: ProtocolError) -> HistoryReadFailure {
    if error.is_missing_method() {
        HistoryReadFailure::MissingMethod(method)
    } else if matches!(error, ProtocolError::Cancelled { .. }) {
        HistoryReadFailure::Cancelled
    } else {
        HistoryReadFailure::Request
    }
}

fn unsupported_history_method_warning(method: &str) -> &'static str {
    if method == "thread/turns/list" {
        "Codex activity method thread/turns/list is unsupported"
    } else {
        "Codex activity method thread/read is unsupported"
    }
}

/// Reads a thread's metadata, then its newest turns from `thread/turns/list`, newest first,
/// until activity has the turns it keeps. A reply for another thread is returned without turns.
async fn read_thread_history(
    connection: &JsonRpcConnection,
    thread_id: &str,
    cancellation: &CancellationToken,
) -> Result<ThreadReadResponse, HistoryReadFailure> {
    let params = serde_json::to_value(ThreadReadParams {
        thread_id,
        include_turns: false,
    })
    .expect("Codex thread/read params serialize");
    let metadata = connection
        .request_cancellable("thread/read", params, cancellation)
        .await
        .map_err(|error| history_request_failure("thread/read", error))?;
    if metadata.pointer("/thread/id").and_then(Value::as_str) != Some(thread_id) {
        return decode_thread_read_response(metadata).map_err(|error| {
            HistoryReadFailure::Undecodable {
                method: "thread/read",
                error,
            }
        });
    }
    let undecodable = |error| HistoryReadFailure::Undecodable {
        method: "thread/turns/list",
        error,
    };
    let mut pager = TurnsPager::new(thread_id);
    while let Some(params) = pager.next_params() {
        let page = connection
            .request_cancellable("thread/turns/list", params, cancellation)
            .await
            .map_err(|error| history_request_failure("thread/turns/list", error))?;
        pager.accept_page(page).map_err(undecodable)?;
    }
    pager.into_thread(metadata).map_err(undecodable)
}

fn current_timestamp() -> String {
    format_observation_timestamp(OffsetDateTime::now_utc())
}

fn format_observation_timestamp(timestamp: OffsetDateTime) -> String {
    timestamp
        .format(&Rfc3339)
        .expect("current UTC observation time must format as RFC 3339")
}

/// A classified codex failure.
pub(crate) struct CodexFailure {
    pub(crate) class: &'static str,
    pub(crate) message: String,
}

/// Whether a `turn/completed` error field actually describes a failure.
///
/// `Value::get` yields `Some(Null)` for a present-but-null key and codex emits
/// `"error": null` on a healthy turn, so treating the option itself as "a
/// failure happened" reported every successful turn as failed — with the
/// generic fallback text, precisely because there was nothing to describe.
///
/// Requiring real content is also the safer rule rather than a looser one: a
/// turn that codex genuinely failed still says so in `status`, which
/// `reported_state` honours on its own. This clause exists only to catch a
/// missing or unrecognised status, and for that an empty error carries no
/// signal at all.
fn codex_error_is_informative(error: &Value) -> bool {
    match error {
        Value::Null => false,
        Value::String(message) => !message.trim().is_empty(),
        Value::Object(fields) => !fields.is_empty(),
        Value::Array(items) => !items.is_empty(),
        _ => true,
    }
}

/// The text for a failure whose `codexErrorInfo` is absent or newer than the
/// variants BiBCode knows.
const CODEX_UNCLASSIFIED_FAILURE: &str = "Codex reported a failed turn.";

/// The error class and fallback text for one `codexErrorInfo` variant, or
/// `None` for a variant newer than the supported codex schema.
///
/// Names are the app-server v2 wire names: serde `rename_all = "camelCase"`
/// on `CodexErrorInfo` in `codex-rs/app-server-protocol`. The PascalCase
/// names in the prose App Server docs are the Rust identifiers and never
/// reach the wire; the snake_case form belongs to core rollout records, which
/// the app server translates before sending.
fn describe_codex_error_variant(variant: &str) -> Option<(&'static str, &'static str)> {
    let described = match variant {
        "unauthorized" => (
            "permission_error",
            "Codex is not authorized to reach the upstream API.",
        ),
        "badRequest" => ("validation_error", "The upstream API rejected the request."),
        "activeTurnNotSteerable" => (
            "validation_error",
            "The active turn cannot accept new input until it finishes.",
        ),
        // The thread offers to compact the conversation for this class.
        "contextWindowExceeded" => (
            "context_limit",
            "Codex's context window is full. Compact the conversation, then send your message \
             again.",
        ),
        "sessionBudgetExceeded" => ("provider_error", "The session's budget was exhausted."),
        "usageLimitExceeded" => (
            "provider_error",
            "The upstream API usage limit was exceeded.",
        ),
        "rateLimitExceeded" => (
            "provider_error",
            "The upstream API rate limit was exceeded.",
        ),
        "flexUnavailable" => (
            "provider_error",
            "Flex processing is not available right now.",
        ),
        "serverOverloaded" => ("provider_error", "The upstream API is overloaded."),
        "cyberPolicy" => (
            "provider_error",
            "The request was blocked by the cybersecurity policy.",
        ),
        "misalignmentPolicyViolation" => (
            "provider_error",
            "The request was blocked by the misalignment policy.",
        ),
        "tooManyDenials" => (
            "provider_error",
            "Codex stopped after too many denied requests.",
        ),
        "httpConnectionFailed" => (
            "provider_error",
            "Codex could not connect to the upstream API.",
        ),
        "responseStreamConnectionFailed" | "responseStreamDisconnected" => (
            "provider_error",
            "The upstream API response stream was interrupted.",
        ),
        "responseTooManyFailedAttempts" => (
            "provider_error",
            "The upstream API failed repeatedly and Codex stopped retrying.",
        ),
        "internalServerError" => (
            "provider_error",
            "The upstream API reported an internal error.",
        ),
        "threadRollbackFailed" => ("provider_error", "Codex could not roll back the thread."),
        "sandboxError" => ("provider_error", "Codex's sandbox reported an error."),
        "other" => ("provider_error", "Codex reported an unclassified error."),
        _ => return None,
    };
    Some(described)
}

/// Classify a codex `TurnError` by its `codexErrorInfo` discriminator.
///
/// On the app-server v2 wire a unit variant is a camelCase string
/// (`"unauthorized"`), and a variant with data is an externally tagged
/// single-key object (`{"httpConnectionFailed": {"httpStatusCode": 502}}`)
/// whose upstream HTTP status, when known, sits inside the variant object.
/// A variant newer than the supported schema keeps the generic text but still
/// names itself in the message.
/// The `codexErrorInfo` variant of a failure, such as `contextWindowExceeded`: the Profiler's
/// provider reason.
fn codex_error_variant(error: &Value) -> Option<String> {
    match error.get("codexErrorInfo")? {
        Value::String(variant) => Some(variant.clone()),
        Value::Object(tagged) if tagged.len() == 1 => tagged.keys().next().cloned(),
        _ => None,
    }
}

pub(crate) fn classify_codex_error(error: &Value) -> CodexFailure {
    let (info, detail) = match error.get("codexErrorInfo") {
        Some(Value::String(variant)) => (Some(variant.as_str()), None),
        Some(Value::Object(tagged)) if tagged.len() == 1 => tagged
            .iter()
            .next()
            .map_or((None, None), |(variant, detail)| {
                (Some(variant.as_str()), Some(detail))
            }),
        _ => (None, None),
    };
    let (class, fallback) = info
        .and_then(describe_codex_error_variant)
        .unwrap_or(("provider_error", CODEX_UNCLASSIFIED_FAILURE));
    let reported = error
        .get("message")
        .and_then(Value::as_str)
        .or_else(|| error.as_str())
        .map(str::trim)
        .filter(|message| !message.is_empty());
    // A context limit leads with what to do, then keeps what Codex said.
    let mut message = match reported {
        Some(reported) if class == "context_limit" => {
            format!("{fallback} Codex reported: {reported}")
        }
        Some(reported) => reported.to_owned(),
        None => fallback.to_owned(),
    };
    if let Some(info) = info
        && !message.contains(info)
    {
        message.push_str(&format!(" ({info})"));
    }
    if let Some(status) = detail
        .and_then(|detail| detail.get("httpStatusCode"))
        .and_then(Value::as_i64)
    {
        message.push_str(&format!(" (HTTP {status})"));
    }
    CodexFailure { class, message }
}

fn request_type(kind: PendingRequestKind) -> &'static str {
    match kind {
        PendingRequestKind::CommandApproval => "command_execution_approval",
        PendingRequestKind::FileChangeApproval => "file_change_approval",
        PendingRequestKind::UserInput | PendingRequestKind::AsyncQuestion => "tool_user_input",
    }
}

fn normalize_async_agent_message_questions(raw_questions: &[Value]) -> Vec<Value> {
    raw_questions
        .iter()
        .enumerate()
        .filter_map(|(index, entry)| {
            let title = entry
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())?;
            let options: Vec<Value> = entry
                .get("options")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|opt| !opt.is_empty())
                .map(|opt| json!({ "label": opt, "description": opt }))
                .collect();
            Some(json!({
                "id": format!("async-q-{}", index + 1),
                "header": format!("Question {}", index + 1),
                "question": title,
                "options": options,
                "multiSelect": false,
            }))
        })
        .collect()
}

fn format_async_question_steer_prompt(questions: &[Value], answers: &Value) -> String {
    let Some(answer_map) = answers.as_object() else {
        return String::new();
    };
    let mut lines = Vec::new();
    for question in questions {
        let Some(id) = question.get("id").and_then(Value::as_str) else {
            continue;
        };
        let Some(raw) = answer_map.get(id) else {
            continue;
        };
        let answer_text = match raw {
            Value::String(s) if !s.trim().is_empty() => s.trim().to_owned(),
            Value::Array(arr) => arr
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .collect::<Vec<_>>()
                .join(", "),
            _ => String::new(),
        };
        if answer_text.is_empty() {
            continue;
        }
        let prompt = question
            .get("question")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .unwrap_or(id);
        lines.push(format!("- {prompt}: {answer_text}"));
    }
    if lines.is_empty() {
        String::new()
    } else {
        format!("Clarifying question answers:\n{}", lines.join("\n"))
    }
}

/// The turn and item ids of a `contextCompaction` item notification: Codex compacting the
/// conversation, automatically or for `thread/compact/start`.
fn context_compaction_item(params: &Value) -> Option<(String, String)> {
    if params.pointer("/item/type").and_then(Value::as_str) != Some("contextCompaction") {
        return None;
    }
    let turn_id = params.get("turnId").and_then(Value::as_str)?.to_owned();
    let item_id = params
        .pointer("/item/id")
        .and_then(Value::as_str)
        .filter(|item_id| !item_id.is_empty())?
        .to_owned();
    Some((turn_id, item_id))
}

/// A compaction as the Conversation compaction step Claude's and OpenCode's compactions show.
fn context_compaction_payload(status: &str) -> Value {
    json!({
        "itemType": "context_compaction",
        "status": status,
        "title": "Conversation compaction",
    })
}

/// A reasoning item's summary parts joined by blank lines, the separator its streamed parts use.
fn codex_reasoning_summary_text(parts: &[Value]) -> String {
    parts
        .iter()
        .filter_map(|part| {
            part.as_str()
                .or_else(|| part.get("text").and_then(Value::as_str))
        })
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn command_item_event_payload(params: &Value, completed: bool) -> Option<(String, Value)> {
    let turn_id = params.get("turnId").and_then(Value::as_str)?.to_owned();
    let item = params.get("item")?;
    if item.get("type").and_then(Value::as_str) != Some("commandExecution") {
        return None;
    }
    let detail = item
        .get("command")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let payload = if completed {
        json!({
            "itemType": "command_execution",
            "status": "completed",
            "title": "Ran command",
            "detail": detail,
        })
    } else {
        json!({
            "itemType": "command_execution",
            "title": "Ran command",
            "detail": detail,
        })
    };
    Some((turn_id, payload))
}

fn normalize_questions(value: Value) -> Value {
    let questions = value.as_array().cloned().unwrap_or_default();
    Value::Array(
        questions
            .into_iter()
            .filter_map(|question| {
                let id = question.get("id").and_then(Value::as_str)?;
                let header = question.get("header").and_then(Value::as_str)?;
                let prompt = question.get("question").and_then(Value::as_str)?;
                let options = question
                    .get("options")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let is_secret = question
                    .get("isSecret")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let mut normalized = json!({
                    "id": id,
                    "header": header,
                    "question": prompt,
                    "options": options,
                    "multiSelect": false,
                });
                if is_secret {
                    normalized["isSecret"] = json!(true);
                }
                Some(normalized)
            })
            .collect(),
    )
}

fn normalize_user_input_answers(value: Value) -> Value {
    let answers = value.as_object().cloned().unwrap_or_default();
    let mut normalized = serde_json::Map::new();
    for (question_id, answer_value) in answers {
        let answer_array = answer_value
            .get("answers")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if answer_array.len() == 1 {
            normalized.insert(question_id, answer_array[0].clone());
        } else {
            normalized.insert(question_id, Value::Array(answer_array));
        }
    }
    Value::Object(normalized)
}

fn normalize_token_usage_notification(
    params: &Value,
    root_thread_id: &str,
) -> Option<(Option<String>, Value)> {
    if params.get("threadId").and_then(Value::as_str)? != root_thread_id {
        return None;
    }
    let token_usage = params.get("tokenUsage")?;
    let last = token_usage.get("last")?;
    let used_tokens = last.get("totalTokens").and_then(Value::as_u64)?;
    if used_tokens == 0 {
        return None;
    }

    let mut usage = serde_json::Map::new();
    usage.insert("usedTokens".to_owned(), json!(used_tokens));
    usage.insert("lastUsedTokens".to_owned(), json!(used_tokens));

    if let Some(total_processed_tokens) = token_usage
        .get("total")
        .and_then(|total| total.get("totalTokens"))
        .and_then(Value::as_u64)
    {
        usage.insert(
            "totalProcessedTokens".to_owned(),
            json!(total_processed_tokens),
        );
    }
    if let Some(max_tokens) = token_usage
        .get("modelContextWindow")
        .and_then(Value::as_u64)
        .filter(|max_tokens| *max_tokens > 0)
    {
        usage.insert("maxTokens".to_owned(), json!(max_tokens));
    }
    for (source_key, usage_key, last_usage_key) in [
        ("inputTokens", "inputTokens", "lastInputTokens"),
        (
            "cachedInputTokens",
            "cachedInputTokens",
            "lastCachedInputTokens",
        ),
        ("outputTokens", "outputTokens", "lastOutputTokens"),
        (
            "reasoningOutputTokens",
            "reasoningOutputTokens",
            "lastReasoningOutputTokens",
        ),
    ] {
        if let Some(value) = last.get(source_key).and_then(Value::as_u64) {
            usage.insert(usage_key.to_owned(), json!(value));
            usage.insert(last_usage_key.to_owned(), json!(value));
        }
    }
    usage.insert("compactsAutomatically".to_owned(), Value::Bool(true));

    let turn_id = params
        .get("turnId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    Some((turn_id, json!({ "usage": usage })))
}

#[cfg(test)]
mod tests {
    use std::{future::Future, task::Poll};

    use super::*;
    use crate::{
        activity::{
            ActivityProjection, ActivityRecordKind, ActivityRecordSummary, ActivityRepository,
            ActivityScopeRef, ActivityScopeSeed,
        },
        persistence::{Database, run_migrations},
        provider::codex::{
            mcp_status::{McpServerState, McpServerStatus},
            model::ReconciliationThread,
            protocol::ConnectionConfig,
        },
    };
    use tokio::{
        io::{
            AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader, DuplexStream,
            duplex,
        },
        sync::oneshot,
        time::timeout,
    };

    fn runtime_test_connection() -> (
        JsonRpcConnection,
        mpsc::UnboundedReceiver<IncomingEvent>,
        DuplexStream,
        DuplexStream,
        DuplexStream,
    ) {
        let (runtime_stdout, peer_stdout) = duplex(16 * 1024);
        let (peer_stdin, runtime_stdin) = duplex(16 * 1024);
        let (peer_stderr, runtime_stderr) = duplex(16 * 1024);
        let (connection, incoming) = JsonRpcConnection::spawn(
            runtime_stdout,
            runtime_stdin,
            runtime_stderr,
            ConnectionConfig::default(),
        );
        (connection, incoming, peer_stdout, peer_stdin, peer_stderr)
    }

    async fn read_runtime_test_json(reader: &mut (impl AsyncBufRead + Unpin)) -> Value {
        let mut line = String::new();
        reader.read_line(&mut line).await.expect("JSON-RPC line");
        serde_json::from_str(&line).expect("JSON-RPC message")
    }

    /// Serves the `thread/turns/list` page the runtime asks for after a metadata `thread/read`
    /// whose reply names the requested thread. A pass cancelled meanwhile asks for none.
    async fn answer_runtime_test_turn_pages(
        reader: &mut (impl AsyncBufRead + Unpin),
        writer: &mut (impl AsyncWrite + Unpin),
        read: &Value,
        read_result: &Value,
    ) {
        assert_eq!(read["params"]["includeTurns"], false);
        if read_result.pointer("/thread/id") != read["params"].get("threadId") {
            return;
        }
        let Ok(page) =
            tokio::time::timeout(Duration::from_millis(500), read_runtime_test_json(reader)).await
        else {
            return;
        };
        assert_eq!(page["method"], "thread/turns/list");
        assert_eq!(page["params"]["threadId"], read["params"]["threadId"]);
        let mut turns = read_result
            .pointer("/thread/turns")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        turns.reverse();
        write_runtime_test_json(
            writer,
            json!({
                "id": page["id"].clone(),
                "result": {"data": turns, "nextCursor": null, "backwardsCursor": null}
            }),
        )
        .await;
    }

    /// Writes a `thread/read` reply, then serves the turns page the runtime asks for next.
    async fn write_runtime_test_history(
        reader: &mut (impl AsyncBufRead + Unpin),
        writer: &mut (impl AsyncWrite + Unpin),
        read: &Value,
        reply: Value,
    ) {
        let result = reply["result"].clone();
        write_runtime_test_json(writer, reply).await;
        answer_runtime_test_turn_pages(reader, writer, read, &result).await;
    }

    async fn write_runtime_test_json(writer: &mut (impl AsyncWrite + Unpin), message: Value) {
        writer
            .write_all(
                format!(
                    "{}\n",
                    serde_json::to_string(&message).expect("JSON-RPC serialization")
                )
                .as_bytes(),
            )
            .await
            .expect("JSON-RPC write");
        writer.flush().await.expect("JSON-RPC flush");
    }

    fn reconciliation_test_options() -> CodexSessionOptions {
        CodexSessionOptions {
            version: "0.1.1".to_owned(),
            thread_id: "fixture-thread".to_owned(),
            cwd: "/tmp/project".to_owned(),
            runtime_mode: CodexRuntimeMode::FullAccess,
            model: Some("gpt-5.3-codex".to_owned()),
            service_tier: None,
            effort: None,
            resume_cursor: None,
        }
    }

    #[tokio::test]
    async fn send_turn_keeps_the_active_turn_id_while_running() {
        // A follow-up response must not redirect Stop away from the provider's active turn.
        let (connection, incoming, peer_stdout, peer_stdin, _peer_stderr) =
            runtime_test_connection();
        let runtime = CodexSessionRuntime::new(reconciliation_test_options(), connection, incoming);
        runtime.inner.session.lock().await.resume_cursor = Some("provider-thread".to_owned());
        let peer = tokio::spawn(async move {
            let mut reader = BufReader::new(peer_stdin);
            let mut writer = peer_stdout;
            for id in ["active", "follow-up"] {
                let request = read_runtime_test_json(&mut reader).await;
                assert_eq!(request["method"], "turn/start");
                write_runtime_test_json(
                    &mut writer,
                    json!({"id":request["id"], "result":{"turn":{"id":id}}}),
                )
                .await;
            }
            let interrupt = read_runtime_test_json(&mut reader).await;
            write_runtime_test_json(&mut writer, json!({"id":interrupt["id"], "result":{}})).await;
            interrupt
        });
        for _ in 0..2 {
            runtime
                .send_turn(Some("hello".into()), vec![], None, None)
                .await
                .unwrap();
        }
        runtime.interrupt_turn(None).await.unwrap();
        let interrupt = peer.await.unwrap();
        assert_eq!(interrupt["params"]["turnId"], "active");
    }

    #[tokio::test]
    async fn codex_option_update_changes_the_next_turn_payload() {
        let (connection, incoming, peer_stdout, peer_stdin, _peer_stderr) =
            runtime_test_connection();
        let runtime = CodexSessionRuntime::new(reconciliation_test_options(), connection, incoming);
        runtime.inner.session.lock().await.resume_cursor = Some("provider-thread".to_owned());
        runtime
            .set_turn_options(Some("fast".to_owned()), Some("high".to_owned()))
            .await;

        let peer = tokio::spawn(async move {
            let mut reader = BufReader::new(peer_stdin);
            let mut writer = peer_stdout;
            let request = read_runtime_test_json(&mut reader).await;
            assert_eq!(request["method"], "turn/start");
            assert_eq!(request["params"]["serviceTier"], "fast");
            assert_eq!(request["params"]["effort"], "high");
            write_runtime_test_json(
                &mut writer,
                json!({
                    "jsonrpc": "2.0",
                    "id": request["id"],
                    "result": { "turn": { "id": "turn-1" } },
                }),
            )
            .await;
        });

        runtime
            .send_turn(Some("hello".to_owned()), Vec::new(), None, None)
            .await
            .expect("turn start");
        peer.await.expect("peer");
    }

    #[tokio::test]
    async fn codex_turn_option_validation_uses_the_exact_paginated_model() {
        let (connection, incoming, peer_stdout, peer_stdin, _peer_stderr) =
            runtime_test_connection();
        let runtime = CodexSessionRuntime::new(reconciliation_test_options(), connection, incoming);
        runtime.inner.session.lock().await.model = Some("gpt-target".to_owned());
        let peer = tokio::spawn(async move {
            let mut reader = BufReader::new(peer_stdin);
            let mut writer = peer_stdout;
            for (cursor, response) in [
                (
                    None,
                    json!({
                        "data": [{
                            "model": "gpt-other",
                            "serviceTiers": [{ "id": "slow" }],
                            "supportedReasoningEfforts": [{ "reasoningEffort": "low" }]
                        }],
                        "nextCursor": "next"
                    }),
                ),
                (
                    Some("next"),
                    json!({
                        "data": [{
                            "model": "gpt-target",
                            "serviceTiers": [{ "id": "fast" }],
                            "supportedReasoningEfforts": [{ "reasoningEffort": "high" }]
                        }],
                        "nextCursor": null
                    }),
                ),
                (
                    None,
                    json!({
                        "data": [{
                            "model": "gpt-target",
                            "serviceTiers": [{ "id": "fast" }],
                            "supportedReasoningEfforts": [{ "reasoningEffort": "high" }]
                        }],
                        "nextCursor": null
                    }),
                ),
                (
                    None,
                    json!({
                        "data": [{
                            "model": "gpt-other",
                            "serviceTiers": [{ "id": "fast" }],
                            "supportedReasoningEfforts": [{ "reasoningEffort": "high" }]
                        }],
                        "nextCursor": null
                    }),
                ),
                (
                    None,
                    json!({
                        "data": [{
                            "model": "gpt-other",
                            "serviceTiers": [{ "id": "fast" }],
                            "supportedReasoningEfforts": [{ "reasoningEffort": "high" }]
                        }],
                        "nextCursor": null
                    }),
                ),
            ] {
                let request = read_runtime_test_json(&mut reader).await;
                assert_eq!(request["method"], "model/list");
                assert_eq!(
                    request["params"],
                    cursor.map_or_else(|| json!({}), |value| json!({ "cursor": value }))
                );
                write_runtime_test_json(
                    &mut writer,
                    json!({ "jsonrpc": "2.0", "id": request["id"], "result": response }),
                )
                .await;
            }
            let request = read_runtime_test_json(&mut reader).await;
            assert_eq!(request["method"], "model/list");
            write_runtime_test_json(
                &mut writer,
                json!({
                    "jsonrpc": "2.0", "id": request["id"],
                    "error": { "code": -32000, "message": "model list unavailable" }
                }),
            )
            .await;
        });

        runtime
            .validate_turn_options(Some("fast"), Some("high"), "Work Codex", &[])
            .await
            .expect("exact model options are advertised");
        let refused = runtime
            .validate_turn_options(Some("slow"), Some("high"), "Work Codex", &[])
            .await
            .expect_err("an unadvertised service tier is refused");
        assert_eq!(
            refused.option_refusal(),
            Some(
                "Service Tier slow is not supported by the selected model. Choose another option for this model."
            )
        );
        // A model the list does not offer is refused on every retry too, naming the instance.
        let missing = runtime
            .validate_turn_options(Some("fast"), None, "Work Codex", &[])
            .await
            .expect_err("a model missing from the list is refused");
        assert_eq!(
            missing.option_refusal(),
            Some("gpt-target is not available in Work Codex.")
        );
        // As a custom model of the instance, the same model has the first listed model's options.
        runtime
            .validate_turn_options(
                Some("fast"),
                Some("high"),
                "Work Codex",
                &["gpt-target".to_owned()],
            )
            .await
            .expect("a custom model takes the catalog's fallback options");
        // A failed model list says nothing about the options, so a retry may succeed.
        let unavailable = runtime
            .validate_turn_options(Some("fast"), None, "Work Codex", &[])
            .await
            .expect_err("a failed model list fails validation");
        assert_eq!(unavailable.option_refusal(), None, "{unavailable}");
        peer.await.expect("peer");
    }

    #[derive(Debug, Eq, PartialEq)]
    struct ReconciliationStateSnapshot {
        tracker: String,
        thread_list_support: ReconciliationMethodSupport,
        thread_read_support: ReconciliationMethodSupport,
        background_list_support: ReconciliationMethodSupport,
        warned_incompatible_methods: Vec<&'static str>,
        capabilities: ActivityCapabilities,
        next_reconciliation_sequence: u64,
    }

    fn reconciliation_state_snapshot(state: &RuntimeActivityState) -> ReconciliationStateSnapshot {
        let mut warned_incompatible_methods = state
            .warned_incompatible_methods
            .iter()
            .copied()
            .collect::<Vec<_>>();
        warned_incompatible_methods.sort_unstable();
        ReconciliationStateSnapshot {
            tracker: format!("{:?}", state.tracker),
            thread_list_support: state.thread_list_support,
            thread_read_support: state.thread_read_support,
            background_list_support: state.background_list_support,
            warned_incompatible_methods,
            capabilities: state.capabilities.clone(),
            next_reconciliation_sequence: state.next_reconciliation_sequence,
        }
    }

    #[test]
    fn history_recovery_support_matrix_has_only_two_endpoint_combinations() {
        let support_levels = [
            ReconciliationMethodSupport::Unknown,
            ReconciliationMethodSupport::Supported,
            ReconciliationMethodSupport::Unsupported,
        ];
        for list_support in support_levels {
            for read_support in support_levels {
                let expected = match (list_support, read_support) {
                    (
                        ReconciliationMethodSupport::Supported,
                        ReconciliationMethodSupport::Supported,
                    ) => ActivityHistoryRecovery::Full,
                    (
                        ReconciliationMethodSupport::Unsupported,
                        ReconciliationMethodSupport::Unsupported,
                    ) => ActivityHistoryRecovery::None,
                    _ => ActivityHistoryRecovery::Bounded,
                };
                assert_eq!(
                    history_recovery_for_support(list_support, read_support),
                    expected,
                    "unexpected history recovery for {list_support:?}/{read_support:?}"
                );
            }
        }
    }

    /// #148: a command's events name the command; its output stays off them.
    #[test]
    fn command_item_events_carry_the_command_and_not_its_output() {
        let params = json!({
            "turnId": "turn-1",
            "item": {
                "type": "commandExecution",
                "command": "cat build.log",
                "aggregatedOutput": "private-command-output"
            }
        });
        for completed in [false, true] {
            let (_, payload) = command_item_event_payload(&params, completed).expect("command");
            assert_eq!(payload["detail"], "cat build.log");
            assert!(
                !payload.to_string().contains("private-command-output"),
                "{payload}"
            );
        }
    }

    async fn drain_runtime_events(runtime: &CodexSessionRuntime) -> Vec<RuntimeEvent> {
        let mut receiver = runtime.inner.events_rx.lock().await;
        let mut events = Vec::new();
        while let Ok(event) = receiver.try_recv() {
            events.push(event);
        }
        events
    }

    fn actor_control_targets(
        events: &[RuntimeEvent],
        expected_actor_id: &str,
    ) -> Vec<Option<(String, String)>> {
        events
            .iter()
            .flat_map(|event| &event.activity_controls)
            .filter_map(|update| match update {
                crate::activity::ProviderActivityControlUpdate::ActorTarget {
                    actor_id,
                    target,
                } if actor_id == expected_actor_id => Some(
                    target
                        .as_ref()
                        .and_then(|target| target.codex_turn_ids())
                        .map(|(thread_id, turn_id)| (thread_id.to_owned(), turn_id.to_owned())),
                ),
                crate::activity::ProviderActivityControlUpdate::ActorTarget { .. }
                | crate::activity::ProviderActivityControlUpdate::WorkTarget { .. } => None,
            })
            .collect()
    }

    #[tokio::test]
    async fn turn_completed_carrying_an_error_is_never_reported_as_success() {
        // `status` used to default to "completed", so any frame whose status was
        // missing, non-string, or unrecognised projected the provider's own
        // failure to the user as a completed turn.
        for status in [
            None,
            Some(json!(null)),
            Some(json!(7)),
            Some(json!("something-this-build-does-not-know")),
            Some(json!("completed")),
        ] {
            let (connection, incoming, _stdout, _stdin, _stderr) = runtime_test_connection();
            let runtime = CodexSessionRuntime::new(
                reconciliation_test_options(),
                connection.clone(),
                incoming,
            );
            let mut turn = serde_json::Map::new();
            turn.insert("id".to_owned(), json!("turn-1"));
            turn.insert("error".to_owned(), json!({ "message": "upstream refused" }));
            if let Some(status) = status.clone() {
                turn.insert("status".to_owned(), status);
            }

            runtime
                .handle_notification(
                    "turn/completed".to_owned(),
                    json!({ "turn": Value::Object(turn) }),
                    1_000,
                )
                .await;

            let events = drain_runtime_events(&runtime).await;
            let completion = events
                .iter()
                .find(|event| event.event_type == "turn.completed")
                .expect("completion event");
            assert_eq!(
                completion.payload["state"], "failed",
                "a turn carrying an error must not be reported as success (status {status:?})"
            );
            assert_eq!(
                runtime.inner.session.lock().await.status,
                "error",
                "session status must follow the failed turn (status {status:?})"
            );
        }
    }

    #[tokio::test]
    async fn turn_completed_without_an_error_keeps_its_reported_state() {
        for (status, expected) in [
            (Some(json!("completed")), "completed"),
            (Some(json!("cancelled")), "cancelled"),
            (None, "completed"),
        ] {
            let (connection, incoming, _stdout, _stdin, _stderr) = runtime_test_connection();
            let runtime = CodexSessionRuntime::new(
                reconciliation_test_options(),
                connection.clone(),
                incoming,
            );
            let mut turn = serde_json::Map::new();
            turn.insert("id".to_owned(), json!("turn-1"));
            if let Some(status) = status.clone() {
                turn.insert("status".to_owned(), status);
            }

            runtime
                .handle_notification(
                    "turn/completed".to_owned(),
                    json!({ "turn": Value::Object(turn) }),
                    1_000,
                )
                .await;

            let events = drain_runtime_events(&runtime).await;
            let completion = events
                .iter()
                .find(|event| event.event_type == "turn.completed")
                .expect("completion event");
            assert_eq!(completion.payload["state"], expected);
        }
    }

    #[tokio::test]
    async fn interrupted_codex_turn_carrying_an_error_stays_interrupted() {
        // `interrupted` is codex's documented status for a user abort; flipping
        // it to `failed` because codex attached an explanation would report the
        // user's own interrupt as a provider failure.
        let (connection, incoming, _stdout, _stdin, _stderr) = runtime_test_connection();
        let runtime =
            CodexSessionRuntime::new(reconciliation_test_options(), connection.clone(), incoming);

        runtime
            .handle_notification(
                "turn/completed".to_owned(),
                json!({
                    "turn": {
                        "id": "turn-1",
                        "status": "interrupted",
                        "error": { "message": "aborted by user" }
                    }
                }),
                1_000,
            )
            .await;

        let events = drain_runtime_events(&runtime).await;
        let completion = events
            .iter()
            .find(|event| event.event_type == "turn.completed")
            .expect("completion event");
        assert_eq!(completion.payload["state"], "interrupted");
    }

    #[tokio::test]
    async fn a_successful_codex_turn_with_an_explicit_null_error_stays_completed() {
        // codex emits `"error": null` on a healthy turn. `Value::get` returns
        // `Some(Null)` for a present-but-null key, so treating the option as
        // "an error exists" reported every successful turn as failed — with the
        // generic fallback message, because there was no error to describe.
        for error in [json!(null), json!(""), json!("   "), json!({})] {
            let (connection, incoming, _stdout, _stdin, _stderr) = runtime_test_connection();
            let runtime = CodexSessionRuntime::new(
                reconciliation_test_options(),
                connection.clone(),
                incoming,
            );

            runtime
                .handle_notification(
                    "turn/completed".to_owned(),
                    json!({ "turn": { "id": "turn-1", "status": "completed", "error": error } }),
                    1_000,
                )
                .await;

            let events = drain_runtime_events(&runtime).await;
            let completion = events
                .iter()
                .find(|event| event.event_type == "turn.completed")
                .expect("completion event");
            assert_eq!(completion.payload["state"], "completed", "error={error}");
        }
    }

    /// `turn/completed` frames shaped like codex app-server 0.163.0's
    /// `TurnError`: `codexErrorInfo` is a camelCase string for unit variants and
    /// an externally tagged single-key object for variants with data, whose
    /// `httpStatusCode` lives inside the variant object.
    #[tokio::test]
    async fn codex_failure_carries_its_wire_error_classification() {
        for (info, expected_name, expected_status, expected_class) in [
            (
                json!("unauthorized"),
                "unauthorized",
                None,
                "permission_error",
            ),
            (json!("badRequest"), "badRequest", None, "validation_error"),
            (
                json!("usageLimitExceeded"),
                "usageLimitExceeded",
                None,
                "provider_error",
            ),
            (
                json!({ "httpConnectionFailed": { "httpStatusCode": 502 } }),
                "httpConnectionFailed",
                Some(502),
                "provider_error",
            ),
            (
                json!({ "responseStreamDisconnected": { "httpStatusCode": null } }),
                "responseStreamDisconnected",
                None,
                "provider_error",
            ),
            (
                json!({ "activeTurnNotSteerable": { "turnKind": "review" } }),
                "activeTurnNotSteerable",
                None,
                "validation_error",
            ),
        ] {
            let (connection, incoming, _stdout, _stdin, _stderr) = runtime_test_connection();
            let runtime = CodexSessionRuntime::new(
                reconciliation_test_options(),
                connection.clone(),
                incoming,
            );

            runtime
                .handle_notification(
                    "turn/completed".to_owned(),
                    json!({
                        "turn": {
                            "id": "turn-1",
                            "items": [],
                            "status": "failed",
                            "error": {
                                "message": "upstream said no",
                                "codexErrorInfo": info,
                                "additionalDetails": null
                            }
                        }
                    }),
                    1_000,
                )
                .await;

            let events = drain_runtime_events(&runtime).await;
            let completion = events
                .iter()
                .find(|event| event.event_type == "turn.completed")
                .expect("completion event");
            assert_eq!(completion.payload["state"], "failed");
            assert_eq!(
                completion.payload["errorClass"], expected_class,
                "{expected_name}"
            );
            // The variant is the Profiler's provider reason.
            assert_eq!(
                completion.payload["providerReason"], expected_name,
                "{expected_name}"
            );
            let message = completion.payload["errorMessage"]
                .as_str()
                .expect("error message");
            assert!(
                message.starts_with("upstream said no"),
                "codex's own message must lead: {message:?}"
            );
            assert!(
                message.contains(&format!("({expected_name})")),
                "{expected_name} missing from {message:?}"
            );
            match expected_status {
                Some(status) => assert!(
                    message.contains(&format!("(HTTP {status})")),
                    "HTTP {status} missing from {message:?}"
                ),
                None => assert!(!message.contains("HTTP"), "{message:?}"),
            }
            // The provider's wire object must not leak into the payload.
            assert!(completion.payload.get("error").is_none());
        }
    }

    /// Every `CodexErrorInfo` variant in the schema generated from the supported
    /// codex binary has its own classification arm. Regenerating the fixture
    /// for a newer codex that adds a variant fails here until it gets one.
    #[test]
    fn every_codex_error_info_schema_variant_has_a_classification() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../tests/fixtures/codex/codex-error-info-schema.json"
        ))
        .expect("codex error info schema fixture");
        let members = fixture
            .pointer("/CodexErrorInfo/anyOf")
            .and_then(Value::as_array)
            .expect("CodexErrorInfo anyOf");
        let mut wire_values = Vec::new();
        for member in members {
            if let Some(names) = member.get("enum").and_then(Value::as_array) {
                wire_values.extend(names.iter().map(|name| {
                    let name = name.as_str().expect("string variant").to_owned();
                    (name.clone(), json!(name))
                }));
            } else if let Some(required) = member.get("required").and_then(Value::as_array) {
                let [key] = required.as_slice() else {
                    panic!("an object variant is externally tagged by one key: {member}");
                };
                let key = key.as_str().expect("variant key").to_owned();
                wire_values.push((key.clone(), json!({ key: {} })));
            }
        }
        assert!(
            wire_values.len() >= 20,
            "the fixture parsed fewer variants than 0.163.0 defines (15 + 5)"
        );

        for (name, wire) in wire_values {
            let failure = classify_codex_error(&json!({
                "message": "",
                "codexErrorInfo": wire,
            }));
            assert!(
                !failure.message.starts_with(CODEX_UNCLASSIFIED_FAILURE),
                "{name} has no classification arm: {:?}",
                failure.message
            );
            assert!(
                failure.message.ends_with(&format!("({name})")),
                "{name} missing from {:?}",
                failure.message
            );
        }
    }

    /// A variant newer than the supported schema still reaches the user by name
    /// instead of disappearing into the generic text.
    #[test]
    fn unknown_codex_error_info_variant_keeps_its_name() {
        for wire in [
            json!("futureError"),
            json!({ "futureError": { "httpStatusCode": 503 } }),
        ] {
            let failure = classify_codex_error(&json!({
                "message": "",
                "codexErrorInfo": wire,
            }));
            assert_eq!(failure.class, "provider_error");
            assert!(
                failure.message.starts_with(CODEX_UNCLASSIFIED_FAILURE),
                "{:?}",
                failure.message
            );
            assert!(
                failure.message.contains("(futureError)"),
                "{:?}",
                failure.message
            );
        }
    }

    /// The compaction and retry shapes generated from codex-cli 0.164.0.
    fn compaction_schema() -> Value {
        serde_json::from_str(include_str!(
            "../../../tests/fixtures/codex/codex-compaction-schema.json"
        ))
        .expect("codex compaction schema fixture")
    }

    /// A runtime whose root thread is `provider-thread`, without Activity, so a notification
    /// naming that thread is the root's.
    fn root_thread_runtime() -> (CodexSessionRuntime, DuplexStream, DuplexStream) {
        let (connection, incoming, peer_stdout, peer_stdin, _peer_stderr) =
            runtime_test_connection();
        let runtime = CodexSessionRuntime::new_with_agent_activity_enabled(
            reconciliation_test_options(),
            connection,
            incoming,
            false,
        );
        (runtime, peer_stdout, peer_stdin)
    }

    #[tokio::test]
    async fn a_retried_codex_error_is_a_warning_and_a_final_one_waits_for_its_turn() {
        let schema = compaction_schema();
        assert_eq!(
            schema["ErrorNotification"]["required"],
            json!(["error", "threadId", "turnId", "willRetry"])
        );
        let method = schema["errorNotificationMethod"]
            .as_str()
            .expect("error method");
        let (runtime, _stdout, _stdin) = root_thread_runtime();
        runtime.inner.session.lock().await.resume_cursor = Some("provider-thread".to_owned());
        let error = json!({
            "message": "stream disconnected before completion",
            "codexErrorInfo": { "responseStreamDisconnected": { "httpStatusCode": 502 } },
            "additionalDetails": null
        });
        for (thread_id, will_retry) in [
            ("provider-thread", true),
            ("provider-thread", false),
            ("child-thread", true),
        ] {
            runtime
                .handle_notification(
                    method.to_owned(),
                    json!({
                        "error": error,
                        "threadId": thread_id,
                        "turnId": "turn-1",
                        "willRetry": will_retry
                    }),
                    1_000,
                )
                .await;
        }

        let events = drain_runtime_events(&runtime).await;
        let warnings = events
            .iter()
            .filter(|event| event.event_type == "runtime.warning")
            .collect::<Vec<_>>();
        assert_eq!(warnings.len(), 1, "{events:?}");
        assert_eq!(warnings[0].turn_id.as_deref(), Some("turn-1"));
        assert_eq!(
            warnings[0].payload,
            json!({
                "message": "Codex is retrying after an upstream error: stream disconnected before completion (responseStreamDisconnected) (HTTP 502)",
                "class": "provider_error"
            })
        );
    }

    #[tokio::test]
    async fn codex_context_compaction_items_show_as_a_conversation_compaction() {
        let schema = compaction_schema();
        let item_type = schema
            .pointer("/ContextCompactionThreadItem/properties/type/enum/0")
            .expect("contextCompaction type")
            .clone();
        let (runtime, _stdout, _stdin) = root_thread_runtime();
        runtime.inner.session.lock().await.resume_cursor = Some("provider-thread".to_owned());
        for method in ["item/started", "item/completed"] {
            runtime
                .handle_notification(
                    method.to_owned(),
                    json!({
                        "item": { "type": item_type, "id": "compaction-item" },
                        "threadId": "provider-thread",
                        "turnId": "turn-1",
                        "startedAtMs": 1,
                        "completedAtMs": 2
                    }),
                    1_000,
                )
                .await;
        }

        let events = drain_runtime_events(&runtime).await;
        let shown = events
            .iter()
            .map(|event| {
                (
                    event.event_type.as_str(),
                    event.turn_id.as_deref(),
                    event.item_id.as_deref(),
                    event.payload.clone(),
                )
            })
            .collect::<Vec<_>>();
        assert_eq!(
            shown,
            [
                (
                    "item.started",
                    Some("turn-1"),
                    Some("compaction-item"),
                    json!({
                        "itemType": "context_compaction",
                        "status": "inProgress",
                        "title": "Conversation compaction"
                    })
                ),
                (
                    "item.completed",
                    Some("turn-1"),
                    Some("compaction-item"),
                    json!({
                        "itemType": "context_compaction",
                        "status": "completed",
                        "title": "Conversation compaction"
                    })
                ),
            ]
        );
    }

    /// A conversation that no longer fits fails with the class that offers Compact
    /// conversation, says what to do, and keeps what Codex said.
    #[test]
    fn a_codex_context_window_failure_is_an_actionable_context_limit() {
        let reported = classify_codex_error(&json!({
            "message": "Codex ran out of room in the model's context window.",
            "codexErrorInfo": "contextWindowExceeded",
        }));
        assert_eq!(reported.class, "context_limit");
        assert_eq!(
            reported.message,
            "Codex's context window is full. Compact the conversation, then send your message again. Codex reported: Codex ran out of room in the model's context window. (contextWindowExceeded)"
        );
        let silent = classify_codex_error(&json!({
            "message": "",
            "codexErrorInfo": "contextWindowExceeded",
        }));
        assert_eq!(silent.class, "context_limit");
        assert_eq!(
            silent.message,
            "Codex's context window is full. Compact the conversation, then send your message again. (contextWindowExceeded)"
        );
    }

    /// The root turn Codex starts after BiBCode asked it to compact is that compaction's turn:
    /// its `turn.started` and `turn.completed` carry the compaction id, and no later turn does.
    #[tokio::test]
    async fn the_turn_codex_starts_for_a_compaction_is_tagged_with_its_id() {
        let (runtime, _peer_stdout, _peer_stdin) = root_thread_runtime();
        runtime.inner.compaction_tag().pending = Some("compaction:1".to_owned());
        for (method, turn, status) in [
            ("turn/started", "compaction-turn", None),
            ("turn/completed", "compaction-turn", Some("completed")),
            ("turn/started", "next-turn", None),
            ("turn/completed", "next-turn", Some("completed")),
        ] {
            let mut turn_value = json!({ "id": turn });
            if let Some(status) = status {
                turn_value["status"] = json!(status);
            }
            runtime
                .handle_notification(method.to_owned(), json!({ "turn": turn_value }), 1_000)
                .await;
        }
        let events = drain_runtime_events(&runtime).await;
        let tagged = |kind: &str, turn: &str| {
            events
                .iter()
                .find(|event| event.event_type == kind && event.turn_id.as_deref() == Some(turn))
                .unwrap_or_else(|| panic!("{kind} for {turn}"))
                .payload
                .get("compactionId")
                .cloned()
        };
        assert_eq!(
            tagged("turn.started", "compaction-turn"),
            Some(json!("compaction:1"))
        );
        assert_eq!(
            tagged("turn.completed", "compaction-turn"),
            Some(json!("compaction:1"))
        );
        assert_eq!(tagged("turn.started", "next-turn"), None);
        assert_eq!(tagged("turn.completed", "next-turn"), None);
    }

    #[tokio::test]
    async fn compact_thread_asks_codex_to_compact_the_root_thread() {
        let schema = compaction_schema();
        assert_eq!(
            schema["ThreadCompactStartParams"]["required"],
            json!(["threadId"])
        );
        let (runtime, peer_stdout, peer_stdin) = root_thread_runtime();
        runtime.inner.session.lock().await.resume_cursor = Some("provider-thread".to_owned());
        let peer = tokio::spawn(async move {
            let mut reader = BufReader::new(peer_stdin);
            let mut writer = peer_stdout;
            let request = read_runtime_test_json(&mut reader).await;
            write_runtime_test_json(&mut writer, json!({ "id": request["id"], "result": {} }))
                .await;
            request
        });

        // A request that never reaches the peer, or an answer that never arrives, fails here.
        let compacted = timeout(Duration::from_secs(5), runtime.compact_thread())
            .await
            .expect("compact_thread answers");
        assert_eq!(compacted.unwrap(), None);
        let request = timeout(Duration::from_secs(5), peer)
            .await
            .expect("the peer reads the request")
            .unwrap();
        assert_eq!(request["method"], "thread/compact/start");
        assert_eq!(request["params"], json!({ "threadId": "provider-thread" }));
    }

    #[tokio::test]
    async fn cancelled_turn_carrying_an_error_stays_cancelled() {
        let (connection, incoming, _stdout, _stdin, _stderr) = runtime_test_connection();
        let runtime =
            CodexSessionRuntime::new(reconciliation_test_options(), connection.clone(), incoming);

        runtime
            .handle_notification(
                "turn/completed".to_owned(),
                json!({
                    "turn": {
                        "id": "turn-1",
                        "status": "cancelled",
                        "error": { "message": "aborted by user" }
                    }
                }),
                1_000,
            )
            .await;

        let events = drain_runtime_events(&runtime).await;
        let completion = events
            .iter()
            .find(|event| event.event_type == "turn.completed")
            .expect("completion event");
        assert_eq!(completion.payload["state"], "cancelled");
    }

    #[tokio::test]
    async fn unexpected_transport_close_fails_the_active_turn_before_session_exit() {
        let (connection, incoming, _stdout, _stdin, _stderr) = runtime_test_connection();
        let runtime =
            CodexSessionRuntime::new(reconciliation_test_options(), connection.clone(), incoming);
        {
            let mut session = runtime.inner.session.lock().await;
            session.status = "running".to_owned();
            session.active_turn_id = Some("turn-1".to_owned());
        }

        runtime
            .handle_incoming(
                connection,
                RequestScope::new(),
                IncomingEvent::Closed {
                    reason: "transport failed".to_owned(),
                },
            )
            .await;

        let events = drain_runtime_events(&runtime).await;
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].event_type, "turn.completed");
        assert_eq!(events[0].turn_id.as_deref(), Some("turn-1"));
        assert_eq!(
            events[0].payload,
            json!({
                "state": "failed",
                "errorMessage": "transport failed",
            })
        );
        assert_eq!(events[1].event_type, "session.exited");
        assert_eq!(events[1].payload, json!({ "reason": "transport failed" }));

        let session = runtime.inner.session.lock().await;
        assert_eq!(session.status, "closed");
        assert_eq!(session.active_turn_id, None);
        drop(session);
        assert!(
            tokio::time::timeout(Duration::from_millis(10), runtime.next_event())
                .await
                .is_err(),
            "the runtime retains its event sender after loss; consumers must handle session.exited"
        );
    }

    #[tokio::test]
    async fn replacing_codex_incoming_connection_changes_the_request_scope() {
        let (connection_a, _protocol_a, _stdout_a, _stdin_a, _stderr_a) = runtime_test_connection();
        let (sender_a, incoming_a) = mpsc::unbounded_channel();
        let runtime =
            CodexSessionRuntime::new(reconciliation_test_options(), connection_a, incoming_a);
        let request = || IncomingEvent::Request {
            correlation_id: "1".to_owned(),
            wire_id: json!(1),
            method: "item/commandExecution/requestApproval".to_owned(),
            params: json!({"reason":"Approve"}),
        };
        sender_a.send(request()).expect("first request");
        let first = runtime.next_event().await.expect("first event");
        assert_eq!(first.event_type, "request.opened");

        let (connection_b, _protocol_b, _stdout_b, _stdin_b, _stderr_b) = runtime_test_connection();
        let (sender_b, incoming_b) = mpsc::unbounded_channel();
        if let Some(previous) = runtime.attach_incoming(connection_b, incoming_b) {
            let _ = previous.await;
        }
        sender_b.send(request()).expect("second request");
        let second = runtime.next_event().await.expect("second event");
        assert_eq!(second.event_type, "request.opened");
        assert_ne!(first.request_id, second.request_id);
    }

    #[tokio::test]
    async fn code_review_session_declines_codex_requests_without_a_pending_card() {
        let requests = [
            ("1", "item/commandExecution/requestApproval"),
            ("2", "item/fileChange/requestApproval"),
            ("3", "item/tool/requestUserInput"),
        ];
        for code_review in [true, false] {
            let (connection, _protocol, _peer_stdout, peer_stdin, _peer_stderr) =
                runtime_test_connection();
            let (sender, incoming) = mpsc::unbounded_channel();
            let mut options = reconciliation_test_options();
            if code_review {
                options.runtime_mode = CodexRuntimeMode::CodeReview;
            }
            let runtime = CodexSessionRuntime::new(options, connection, incoming);
            for (id, method) in requests {
                sender
                    .send(IncomingEvent::Request {
                        correlation_id: id.to_owned(),
                        wire_id: json!(id.parse::<u64>().unwrap()),
                        method: method.to_owned(),
                        params: json!({"turnId":"turn-1","reason":"Approve","questions":[]}),
                    })
                    .expect("request");
            }
            if code_review {
                let mut reader = BufReader::new(peer_stdin);
                let mut replies = Vec::new();
                for _ in requests {
                    let reply = read_runtime_test_json(&mut reader).await;
                    replies.push((reply["id"].as_u64().unwrap(), reply["result"].clone()));
                }
                replies.sort_by_key(|(id, _)| *id);
                assert_eq!(
                    replies,
                    [
                        (1, json!({"decision":"decline"})),
                        (2, json!({"decision":"decline"})),
                        (3, json!({"answers":{}})),
                    ]
                );
                assert!(runtime.inner.pending_requests.lock().await.is_empty());
                assert!(
                    tokio::time::timeout(Duration::from_millis(50), runtime.next_event())
                        .await
                        .is_err(),
                    "a declined request publishes no request.opened"
                );
            } else {
                let mut kinds = Vec::new();
                for _ in requests {
                    kinds.push(runtime.next_event().await.expect("event").event_type);
                }
                assert_eq!(
                    kinds,
                    ["request.opened", "request.opened", "user-input.requested"]
                );
                assert_eq!(runtime.inner.pending_requests.lock().await.len(), 3);
            }
        }
    }

    #[tokio::test]
    async fn mcp_catalogue_oversize_thread_resumes_and_completes_followup_turns() {
        // The peer would kill this transport if asked for its synthetic tool catalogue.
        for resume in [true, false] {
            let (connection, incoming, peer_stdout, peer_stdin, _peer_stderr) =
                runtime_test_connection();
            let mut options = reconciliation_test_options();
            if resume {
                options.resume_cursor = Some("provider-root".into());
            }
            let runtime = CodexSessionRuntime::new_with_agent_activity_enabled(
                options, connection, incoming, false,
            );
            let (completed_tx, mut completed_rx) = mpsc::channel(1);
            let peer = tokio::spawn(async move {
                let mut reader = BufReader::new(peer_stdin);
                let mut writer = peer_stdout;
                let initialize = read_runtime_test_json(&mut reader).await;
                assert_eq!(initialize["method"], "initialize");
                write_runtime_test_json(&mut writer, json!({"id":initialize["id"], "result":{}}))
                    .await;
                assert_eq!(
                    read_runtime_test_json(&mut reader).await["method"],
                    "initialized"
                );
                let open = read_runtime_test_json(&mut reader).await;
                assert_eq!(
                    open["method"],
                    if resume {
                        "thread/resume"
                    } else {
                        "thread/start"
                    }
                );
                if resume {
                    assert_eq!(open["params"]["threadId"], "provider-root");
                }
                write_runtime_test_json(
                    &mut writer,
                    json!({"method":"mcpServer/startupStatus/updated",
                    "params":{"threadId":"provider-root", "name":"docs", "status":"ready"}}),
                )
                .await;
                write_runtime_test_json(
                    &mut writer,
                    json!({"id":open["id"], "result":{"thread":{"id":"provider-root"}}}),
                )
                .await;
                let mut turns = 0;
                loop {
                    let request = read_runtime_test_json(&mut reader).await;
                    match request["method"].as_str().unwrap() {
                        "mcpServerStatus/list" => {
                            let response = json!({"id":request["id"], "result":{"data":[{
                                "name":"docs", "authStatus":"unsupported", "tools":{
                                    "large":{"name":"large", "description":"x".repeat(9_000_000), "inputSchema":{}}
                                }
                            }], "nextCursor":null}});
                            let mut bytes = serde_json::to_vec(&response).unwrap();
                            bytes.push(b'\n');
                            assert!(bytes.len() > crate::provider::codex::protocol::CODEX_TRANSPORT_MESSAGE_MAX_BYTES);
                            let _ = writer.write_all(&bytes).await;
                            return turns;
                        }
                        "turn/start" => {
                            assert_eq!(request["params"]["threadId"], "provider-root");
                            turns += 1;
                            let id = format!("turn-{turns}");
                            write_runtime_test_json(
                                &mut writer,
                                json!({"id":request["id"], "result":{"turn":{"id":id}}}),
                            )
                            .await;
                            completed_rx.recv().await.unwrap();
                            write_runtime_test_json(&mut writer, json!({"method":"turn/completed", "params":{
                                "threadId":"provider-root", "turn":{"id":id, "status":"completed"}
                            }})).await;
                        }
                        "shutdown" => {
                            write_runtime_test_json(
                                &mut writer,
                                json!({"id":request["id"], "result":null}),
                            )
                            .await;
                            return turns;
                        }
                        method => panic!("unexpected method: {method}"),
                    }
                }
            });
            timeout(Duration::from_secs(5), async {
                let session = runtime
                    .start()
                    .await
                    .expect("start/resume survives the MCP catalogue");
                assert_eq!(session.resume_cursor.as_deref(), Some("provider-root"));
                let opening_events = drain_runtime_events(&runtime).await;
                assert!(
                    opening_events
                        .iter()
                        .any(|event| event.event_type == "session.ready")
                );
                assert!(opening_events.iter().any(|event| event.event_type
                    == "mcp.status.updated"
                    && event.payload == json!({"servers":[{"name":"docs", "state":"connected"}]})));
                for index in 1..=2 {
                    runtime.refresh_mcp_status().await;
                    let result = runtime
                        .send_turn(Some("synthetic followup".into()), vec![], None, None)
                        .await
                        .expect("same-thread followup accepted");
                    assert_eq!(result.resume_cursor.as_deref(), Some("provider-root"));
                    assert_eq!(result.turn_id, format!("turn-{index}"));
                    completed_tx.send(()).await.unwrap();
                    loop {
                        let event = runtime.next_event().await.unwrap();
                        if event.event_type == "turn.completed" {
                            assert_eq!(event.turn_id.as_deref(), Some(result.turn_id.as_str()));
                            assert_eq!(event.payload["state"], "completed");
                            break;
                        }
                    }
                }
                runtime.shutdown().await.unwrap();
                assert_eq!(peer.await.unwrap(), 2);
            })
            .await
            .expect("same-thread recovery and continued delivery complete");
        }
    }

    #[test]
    fn mcp_status_official_startup_notifications_map_exactly() {
        let cases = [
            (
                json!({ "name": "context7", "status": "starting" }),
                McpServerStatus {
                    name: "context7".to_owned(),
                    state: McpServerState::Starting,
                    detail: None,
                },
            ),
            (
                json!({ "name": "context7", "status": "ready" }),
                McpServerStatus {
                    name: "context7".to_owned(),
                    state: McpServerState::Connected,
                    detail: None,
                },
            ),
            (
                json!({ "name": "context7", "status": "cancelled" }),
                McpServerStatus {
                    name: "context7".to_owned(),
                    state: McpServerState::Disconnected,
                    detail: None,
                },
            ),
            (
                json!({
                    "name": "context7",
                    "status": "failed",
                    "error": " transport failed "
                }),
                McpServerStatus {
                    name: "context7".to_owned(),
                    state: McpServerState::Error,
                    detail: Some("transport failed".to_owned()),
                },
            ),
            (
                json!({
                    "name": "context7",
                    "status": "failed",
                    "error": " OAuth expired ",
                    "failureReason": "reauthenticationRequired"
                }),
                McpServerStatus {
                    name: "context7".to_owned(),
                    state: McpServerState::NeedsAuth,
                    detail: Some("OAuth expired".to_owned()),
                },
            ),
        ];

        for (params, expected) in cases {
            assert_eq!(mcp_server_status_from_notification(&params), Some(expected));
        }
    }

    #[tokio::test]
    async fn mcp_status_initial_notifications_before_initialize_are_staged_and_malformed_roots_are_ignored()
     {
        let (connection, incoming, peer_stdout, peer_stdin, _peer_stderr) =
            runtime_test_connection();
        let runtime = CodexSessionRuntime::new_with_agent_activity_enabled(
            reconciliation_test_options(),
            connection,
            incoming,
            false,
        );
        let peer = tokio::spawn(async move {
            let mut reader = BufReader::new(peer_stdin);
            let mut writer = peer_stdout;
            let initialize = read_runtime_test_json(&mut reader).await;
            assert_eq!(initialize["method"], "initialize");

            for params in [
                json!({ "threadId": "provider-root", "name": "matching", "status": "ready" }),
                json!({ "name": "app-missing", "status": "ready" }),
                json!({ "threadId": null, "name": "app-null", "status": "ready" }),
                json!({ "threadId": "foreign-root", "name": "foreign", "status": "ready" }),
                json!({ "threadId": 7, "name": "numeric", "status": "ready" }),
                json!({ "threadId": {}, "name": "object", "status": "ready" }),
                json!({ "threadId": [], "name": "array", "status": "ready" }),
            ] {
                write_runtime_test_json(
                    &mut writer,
                    json!({
                        "method": "mcpServer/startupStatus/updated",
                        "params": params
                    }),
                )
                .await;
            }

            write_runtime_test_json(&mut writer, json!({ "id": initialize["id"], "result": {} }))
                .await;
            assert_eq!(
                read_runtime_test_json(&mut reader).await["method"],
                "initialized"
            );
            let start = read_runtime_test_json(&mut reader).await;
            assert_eq!(start["method"], "thread/start");
            write_runtime_test_json(
                &mut writer,
                json!({ "id": start["id"], "result": { "thread": { "id": "provider-root" } } }),
            )
            .await;

            let shutdown = read_runtime_test_json(&mut reader).await;
            assert_eq!(shutdown["method"], "shutdown");
            write_runtime_test_json(&mut writer, json!({ "id": shutdown["id"], "result": null }))
                .await;
        });

        runtime.start().await.expect("runtime starts");
        let events = drain_runtime_events(&runtime).await;
        assert_eq!(
            events
                .iter()
                .map(|event| (event.event_type.as_str(), event.payload.clone()))
                .collect::<Vec<_>>(),
            vec![
                ("session.connecting", json!({})),
                (
                    "mcp.status.updated",
                    json!({
                        "servers": [
                            { "name": "app-missing", "state": "connected" },
                            { "name": "app-null", "state": "connected" },
                            { "name": "matching", "state": "connected" }
                        ]
                    }),
                ),
                ("session.ready", json!({})),
            ]
        );

        runtime.shutdown().await.expect("runtime shuts down");
        peer.await.expect("peer");
    }

    #[tokio::test]
    async fn mcp_status_reconnect_stages_new_and_app_scoped_notifications_before_initialize() {
        let (connection, incoming, peer_stdout, peer_stdin, _peer_stderr) =
            runtime_test_connection();
        let runtime = CodexSessionRuntime::new_with_agent_activity_enabled(
            reconciliation_test_options(),
            connection,
            incoming,
            false,
        );
        let (release_old_peer, hold_old_peer) = oneshot::channel();
        let old_peer = tokio::spawn(async move {
            let mut reader = BufReader::new(peer_stdin);
            let mut writer = peer_stdout;
            let initialize = read_runtime_test_json(&mut reader).await;
            write_runtime_test_json(&mut writer, json!({ "id": initialize["id"], "result": {} }))
                .await;
            assert_eq!(
                read_runtime_test_json(&mut reader).await["method"],
                "initialized"
            );
            let start = read_runtime_test_json(&mut reader).await;
            write_runtime_test_json(
                &mut writer,
                json!({"method":"mcpServer/startupStatus/updated", "params":{
                    "threadId":"old-root", "name":"old-only", "status":"ready"
                }}),
            )
            .await;
            write_runtime_test_json(
                &mut writer,
                json!({ "id": start["id"], "result": { "thread": { "id": "old-root" } } }),
            )
            .await;
            let _ = hold_old_peer.await;
        });
        runtime.start().await.expect("initial runtime starts");
        let _ = drain_runtime_events(&runtime).await;

        let (replacement, replacement_incoming, new_stdout, new_stdin, _new_stderr) =
            runtime_test_connection();
        let new_peer = tokio::spawn(async move {
            let mut reader = BufReader::new(new_stdin);
            let mut writer = new_stdout;
            let initialize = read_runtime_test_json(&mut reader).await;
            assert_eq!(initialize["method"], "initialize");

            for params in [
                json!({ "threadId": "new-root", "name": "new-root-update", "status": "ready" }),
                json!({ "name": "app-missing", "status": "ready" }),
                json!({ "threadId": null, "name": "app-null", "status": "ready" }),
                json!({ "threadId": "old-root", "name": "late-old", "status": "ready" }),
            ] {
                write_runtime_test_json(
                    &mut writer,
                    json!({
                        "method": "mcpServer/startupStatus/updated",
                        "params": params
                    }),
                )
                .await;
            }

            write_runtime_test_json(&mut writer, json!({ "id": initialize["id"], "result": {} }))
                .await;
            assert_eq!(
                read_runtime_test_json(&mut reader).await["method"],
                "initialized"
            );
            let resume = read_runtime_test_json(&mut reader).await;
            assert_eq!(resume["method"], "thread/resume");
            assert_eq!(resume["params"]["threadId"], "old-root");
            write_runtime_test_json(
                &mut writer,
                json!({ "id": resume["id"], "result": { "thread": { "id": "new-root" } } }),
            )
            .await;

            let shutdown = read_runtime_test_json(&mut reader).await;
            assert_eq!(shutdown["method"], "shutdown");
            write_runtime_test_json(&mut writer, json!({ "id": shutdown["id"], "result": null }))
                .await;
        });

        runtime
            .reconnect(replacement, replacement_incoming)
            .await
            .expect("runtime reconnects");
        let events = drain_runtime_events(&runtime).await;
        assert_eq!(
            events
                .iter()
                .map(|event| (event.event_type.as_str(), event.payload.clone()))
                .collect::<Vec<_>>(),
            vec![
                ("session.connecting", json!({})),
                (
                    "mcp.status.updated",
                    json!({
                        "servers": [
                            { "name": "app-missing", "state": "connected" },
                            { "name": "app-null", "state": "connected" },
                            { "name": "new-root-update", "state": "connected" }
                        ]
                    }),
                ),
                ("session.ready", json!({})),
            ]
        );

        runtime.shutdown().await.expect("runtime shuts down");
        new_peer.await.expect("replacement peer");
        release_old_peer.send(()).expect("release old peer");
        old_peer.await.expect("old peer");
    }

    #[tokio::test]
    async fn mcp_status_open_and_two_public_refreshes_share_one_snapshot_without_requests() {
        let (connection, incoming, peer_stdout, peer_stdin, _peer_stderr) =
            runtime_test_connection();
        let runtime = CodexSessionRuntime::new_with_agent_activity_enabled(
            reconciliation_test_options(),
            connection,
            incoming,
            false,
        );
        let (opening_seen_tx, opening_seen_rx) = oneshot::channel();
        let (bind_root_tx, bind_root_rx) = oneshot::channel();
        let peer = tokio::spawn(async move {
            let mut reader = BufReader::new(peer_stdin);
            let mut writer = peer_stdout;
            let initialize = read_runtime_test_json(&mut reader).await;
            write_runtime_test_json(&mut writer, json!({ "id": initialize["id"], "result": {} }))
                .await;
            assert_eq!(
                read_runtime_test_json(&mut reader).await["method"],
                "initialized"
            );
            let start = read_runtime_test_json(&mut reader).await;
            assert_eq!(start["method"], "thread/start");
            opening_seen_tx.send(()).expect("report opening request");
            bind_root_rx.await.expect("release root binding");
            write_runtime_test_json(
                &mut writer,
                json!({"method":"mcpServer/startupStatus/updated", "params":{
                    "threadId":"provider-root", "name":"shared", "status":"starting"
                }}),
            )
            .await;
            write_runtime_test_json(
                &mut writer,
                json!({ "id": start["id"], "result": { "thread": { "id": "provider-root" } } }),
            )
            .await;

            let request = read_runtime_test_json(&mut reader).await;
            assert_eq!(request["method"], "shutdown");
            write_runtime_test_json(&mut writer, json!({"id":request["id"], "result":null})).await;
        });

        let start_runtime = runtime.clone();
        let start = tokio::spawn(async move { start_runtime.start().await });
        opening_seen_rx.await.expect("opening request arrives");
        let mut first_refresh = Box::pin(runtime.refresh_mcp_status());
        let mut second_refresh = Box::pin(runtime.refresh_mcp_status());
        assert!(
            std::future::poll_fn(|cx| Poll::Ready(first_refresh.as_mut().poll(cx)))
                .await
                .is_pending()
        );
        assert!(
            std::future::poll_fn(|cx| Poll::Ready(second_refresh.as_mut().poll(cx)))
                .await
                .is_pending()
        );
        let (completion_blocked_tx, completion_blocked_rx) = oneshot::channel();
        let (release_completion_tx, release_completion_rx) = oneshot::channel();
        *runtime.inner.mcp_status_completion_barrier.lock().await =
            Some((completion_blocked_tx, release_completion_rx));

        bind_root_tx.send(()).expect("bind provider root");
        let connecting = runtime.next_event().await.expect("connecting event");
        assert_eq!(connecting.event_type, "session.connecting");
        let shared_snapshot = runtime.next_event().await.expect("shared MCP snapshot");
        assert_eq!(shared_snapshot.event_type, "mcp.status.updated");
        assert_eq!(
            shared_snapshot.payload,
            json!({
                "servers": [{ "name": "shared", "state": "starting" }]
            })
        );
        completion_blocked_rx
            .await
            .expect("completion remains blocked after snapshot publication");
        assert!(
            std::future::poll_fn(|cx| Poll::Ready(first_refresh.as_mut().poll(cx)))
                .await
                .is_pending()
        );
        assert!(
            std::future::poll_fn(|cx| Poll::Ready(second_refresh.as_mut().poll(cx)))
                .await
                .is_pending()
        );

        release_completion_tx
            .send(())
            .expect("release shared caller completion");
        let ((), (), started) = tokio::join!(&mut first_refresh, &mut second_refresh, start);
        started
            .expect("start task")
            .expect("runtime starts after the shared snapshot");
        let ready = runtime.next_event().await.expect("session ready event");
        assert_eq!(
            (ready.event_type.as_str(), ready.payload),
            ("session.ready", json!({}))
        );
        assert!(drain_runtime_events(&runtime).await.is_empty());

        runtime.shutdown().await.expect("runtime shuts down");
        peer.await.expect("peer");
    }

    #[tokio::test]
    async fn mcp_status_matching_root_lifecycle_after_ready_emits_and_foreign_root_does_not() {
        let (connection, incoming, peer_stdout, peer_stdin, _peer_stderr) =
            runtime_test_connection();
        let runtime = CodexSessionRuntime::new_with_agent_activity_enabled(
            reconciliation_test_options(),
            connection,
            incoming,
            false,
        );
        let (send_updates, receive_updates) = oneshot::channel();
        let peer = tokio::spawn(async move {
            let mut reader = BufReader::new(peer_stdin);
            let mut writer = peer_stdout;
            let initialize = read_runtime_test_json(&mut reader).await;
            write_runtime_test_json(&mut writer, json!({ "id": initialize["id"], "result": {} }))
                .await;
            assert_eq!(
                read_runtime_test_json(&mut reader).await["method"],
                "initialized"
            );
            let start = read_runtime_test_json(&mut reader).await;
            write_runtime_test_json(
                &mut writer,
                json!({ "id": start["id"], "result": { "thread": { "id": "provider-root" } } }),
            )
            .await;

            receive_updates
                .await
                .expect("release lifecycle notifications");
            for notification in [
                json!({
                    "method": "mcpServer/startupStatus/updated",
                    "params": {
                        "threadId": "foreign-root",
                        "name": "foreign",
                        "status": "ready"
                    }
                }),
                json!({
                    "method": "mcpServer/startupStatus/updated",
                    "params": {
                        "threadId": "provider-root",
                        "name": "context7",
                        "status": "ready"
                    }
                }),
            ] {
                write_runtime_test_json(&mut writer, notification).await;
            }

            let shutdown = read_runtime_test_json(&mut reader).await;
            assert_eq!(shutdown["method"], "shutdown");
            write_runtime_test_json(&mut writer, json!({ "id": shutdown["id"], "result": null }))
                .await;
        });

        runtime.start().await.expect("runtime starts");
        let ready_events = drain_runtime_events(&runtime).await;
        assert_eq!(
            ready_events
                .iter()
                .map(|event| (event.event_type.as_str(), event.payload.clone()))
                .collect::<Vec<_>>(),
            vec![
                ("session.connecting", json!({})),
                ("mcp.status.updated", json!({ "servers": [] })),
                ("session.ready", json!({})),
            ]
        );
        send_updates.send(()).expect("send lifecycle notifications");
        let lifecycle = timeout(Duration::from_secs(1), runtime.next_event())
            .await
            .expect("matching lifecycle event arrives")
            .expect("runtime event channel remains open");
        assert_eq!(lifecycle.event_type, "mcp.status.updated");
        assert_eq!(
            lifecycle.payload,
            json!({
                "servers": [{ "name": "context7", "state": "connected" }]
            })
        );
        tokio::task::yield_now().await;
        assert!(drain_runtime_events(&runtime).await.is_empty());

        runtime.refresh_mcp_status().await;
        let refreshed = drain_runtime_events(&runtime).await;
        assert_eq!(refreshed.len(), 1);
        assert_eq!(refreshed[0].payload, lifecycle.payload);

        runtime.shutdown().await.expect("runtime shuts down");
        peer.await.expect("peer");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn mcp_status_effect_worker_preserves_committed_snapshot_order() {
        let (connection, incoming, peer_stdout, peer_stdin, _peer_stderr) =
            runtime_test_connection();
        let runtime = CodexSessionRuntime::new_with_agent_activity_enabled(
            reconciliation_test_options(),
            connection,
            incoming,
            false,
        );
        let peer = tokio::spawn(async move {
            let mut reader = BufReader::new(peer_stdin);
            let mut writer = peer_stdout;
            let initialize = read_runtime_test_json(&mut reader).await;
            write_runtime_test_json(&mut writer, json!({ "id": initialize["id"], "result": {} }))
                .await;
            assert_eq!(
                read_runtime_test_json(&mut reader).await["method"],
                "initialized"
            );
            let start = read_runtime_test_json(&mut reader).await;
            write_runtime_test_json(
                &mut writer,
                json!({ "id": start["id"], "result": { "thread": { "id": "provider-root" } } }),
            )
            .await;

            let shutdown = read_runtime_test_json(&mut reader).await;
            assert_eq!(shutdown["method"], "shutdown");
            write_runtime_test_json(&mut writer, json!({ "id": shutdown["id"], "result": null }))
                .await;
        });

        runtime.start().await.expect("runtime starts");
        let _ = drain_runtime_events(&runtime).await;
        let (snapshot_a_blocked_tx, snapshot_a_blocked_rx) = oneshot::channel();
        let (release_snapshot_a_tx, release_snapshot_a_rx) = oneshot::channel();
        *runtime.inner.mcp_status_publication_barrier.lock().await =
            Some((snapshot_a_blocked_tx, release_snapshot_a_rx));

        runtime
            .handle_notification(
                "mcpServer/startupStatus/updated".to_owned(),
                json!({
                    "threadId": "provider-root",
                    "name": "alpha",
                    "status": "ready"
                }),
                0,
            )
            .await;
        snapshot_a_blocked_rx
            .await
            .expect("snapshot A reaches publication barrier");
        runtime
            .handle_notification(
                "mcpServer/startupStatus/updated".to_owned(),
                json!({
                    "threadId": "provider-root",
                    "name": "beta",
                    "status": "ready"
                }),
                0,
            )
            .await;
        let actor_snapshot_b = runtime
            .inner
            .mcp_status
            .snapshot_for_test()
            .await
            .expect("actor snapshot B");
        assert_eq!(
            actor_snapshot_b
                .iter()
                .map(|server| server.name.as_str())
                .collect::<Vec<_>>(),
            vec!["alpha", "beta"]
        );

        release_snapshot_a_tx
            .send(())
            .expect("release snapshot A publication");
        let first = timeout(Duration::from_secs(1), runtime.next_event())
            .await
            .expect("snapshot A arrives")
            .expect("runtime event channel remains open");
        let second = timeout(Duration::from_secs(1), runtime.next_event())
            .await
            .expect("snapshot B arrives")
            .expect("runtime event channel remains open");
        assert_eq!(
            [first.payload, second.payload],
            [
                json!({
                    "servers": [{ "name": "alpha", "state": "connected" }]
                }),
                json!({ "servers": actor_snapshot_b }),
            ]
        );

        runtime.shutdown().await.expect("runtime shuts down");
        peer.await.expect("peer");
    }

    #[tokio::test]
    async fn mcp_status_failed_open_does_not_strand_later_refresh() {
        let (connection, incoming, peer_stdout, peer_stdin, _peer_stderr) =
            runtime_test_connection();
        let runtime = CodexSessionRuntime::new_with_agent_activity_enabled(
            reconciliation_test_options(),
            connection,
            incoming,
            false,
        );
        let peer = tokio::spawn(async move {
            let mut reader = BufReader::new(peer_stdin);
            let mut writer = peer_stdout;
            let initialize = read_runtime_test_json(&mut reader).await;
            write_runtime_test_json(&mut writer, json!({ "id": initialize["id"], "result": {} }))
                .await;
            assert_eq!(
                read_runtime_test_json(&mut reader).await["method"],
                "initialized"
            );
            let start = read_runtime_test_json(&mut reader).await;
            assert_eq!(start["method"], "thread/start");
            write_runtime_test_json(
                &mut writer,
                json!({
                    "id": start["id"],
                    "error": { "code": -32000, "message": "thread open failed" }
                }),
            )
            .await;

            let shutdown = read_runtime_test_json(&mut reader).await;
            assert_eq!(shutdown["method"], "shutdown");
            write_runtime_test_json(&mut writer, json!({ "id": shutdown["id"], "result": null }))
                .await;
        });

        assert!(runtime.start().await.is_err());
        timeout(Duration::from_millis(100), runtime.refresh_mcp_status())
            .await
            .expect("refresh after failed open must resolve");

        runtime.shutdown().await.expect("runtime shuts down");
        peer.await.expect("peer");
    }

    #[tokio::test]
    async fn mcp_status_aborted_start_releases_opening_for_refresh_and_retry() {
        let (connection, incoming, peer_stdout, peer_stdin, _peer_stderr) =
            runtime_test_connection();
        let runtime = CodexSessionRuntime::new_with_agent_activity_enabled(
            reconciliation_test_options(),
            connection,
            incoming,
            false,
        );
        let (start_seen_tx, start_seen_rx) = oneshot::channel();
        let peer = tokio::spawn(async move {
            let mut reader = BufReader::new(peer_stdin);
            let mut writer = peer_stdout;

            let initialize = read_runtime_test_json(&mut reader).await;
            write_runtime_test_json(&mut writer, json!({ "id": initialize["id"], "result": {} }))
                .await;
            assert_eq!(
                read_runtime_test_json(&mut reader).await["method"],
                "initialized"
            );
            let abandoned_start = read_runtime_test_json(&mut reader).await;
            assert_eq!(abandoned_start["method"], "thread/start");
            start_seen_tx.send(()).expect("report abandoned start");

            let retry_initialize = read_runtime_test_json(&mut reader).await;
            assert_eq!(retry_initialize["method"], "initialize");
            write_runtime_test_json(
                &mut writer,
                json!({ "id": retry_initialize["id"], "result": {} }),
            )
            .await;
            assert_eq!(
                read_runtime_test_json(&mut reader).await["method"],
                "initialized"
            );
            let retry_start = read_runtime_test_json(&mut reader).await;
            assert_eq!(retry_start["method"], "thread/start");
            write_runtime_test_json(
                &mut writer,
                json!({ "id": retry_start["id"], "result": { "thread": { "id": "provider-root" } } }),
            )
            .await;

            let shutdown = read_runtime_test_json(&mut reader).await;
            assert_eq!(shutdown["method"], "shutdown");
            write_runtime_test_json(&mut writer, json!({ "id": shutdown["id"], "result": null }))
                .await;
        });

        let abandoned = tokio::spawn({
            let runtime = runtime.clone();
            async move { runtime.start().await }
        });
        start_seen_rx.await.expect("peer receives abandoned start");
        abandoned.abort();
        assert!(
            abandoned
                .await
                .expect_err("start task must be aborted")
                .is_cancelled()
        );

        timeout(Duration::from_millis(100), runtime.refresh_mcp_status())
            .await
            .expect("refresh after aborted start must resolve");
        runtime.start().await.expect("retry start succeeds");

        runtime.shutdown().await.expect("runtime shuts down");
        peer.await.expect("peer");
    }

    #[tokio::test]
    async fn mcp_status_aborted_reconnect_preserves_old_root_for_refresh_and_retry() {
        let (connection, incoming, peer_stdout, peer_stdin, _peer_stderr) =
            runtime_test_connection();
        let runtime = CodexSessionRuntime::new_with_agent_activity_enabled(
            reconciliation_test_options(),
            connection,
            incoming,
            false,
        );
        let (release_old_peer, hold_old_peer) = oneshot::channel();
        let old_peer = tokio::spawn(async move {
            let mut reader = BufReader::new(peer_stdin);
            let mut writer = peer_stdout;
            let initialize = read_runtime_test_json(&mut reader).await;
            write_runtime_test_json(&mut writer, json!({ "id": initialize["id"], "result": {} }))
                .await;
            assert_eq!(
                read_runtime_test_json(&mut reader).await["method"],
                "initialized"
            );
            let start = read_runtime_test_json(&mut reader).await;
            write_runtime_test_json(
                &mut writer,
                json!({"method":"mcpServer/startupStatus/updated", "params":{
                    "threadId":"old-root", "name":"old-only", "status":"ready"
                }}),
            )
            .await;
            write_runtime_test_json(
                &mut writer,
                json!({ "id": start["id"], "result": { "thread": { "id": "old-root" } } }),
            )
            .await;
            let _ = hold_old_peer.await;
        });
        runtime.start().await.expect("initial runtime starts");
        let _ = drain_runtime_events(&runtime).await;

        let (replacement, replacement_incoming, new_stdout, new_stdin, _new_stderr) =
            runtime_test_connection();
        let (resume_seen_tx, resume_seen_rx) = oneshot::channel();
        let new_peer = tokio::spawn(async move {
            let mut reader = BufReader::new(new_stdin);
            let mut writer = new_stdout;
            let initialize = read_runtime_test_json(&mut reader).await;
            write_runtime_test_json(&mut writer, json!({ "id": initialize["id"], "result": {} }))
                .await;
            assert_eq!(
                read_runtime_test_json(&mut reader).await["method"],
                "initialized"
            );
            let abandoned_resume = read_runtime_test_json(&mut reader).await;
            assert_eq!(abandoned_resume["method"], "thread/resume");
            assert_eq!(abandoned_resume["params"]["threadId"], "old-root");
            resume_seen_tx.send(()).expect("report abandoned resume");

            let retry_initialize = read_runtime_test_json(&mut reader).await;
            assert_eq!(retry_initialize["method"], "initialize");
            write_runtime_test_json(
                &mut writer,
                json!({ "id": retry_initialize["id"], "result": {} }),
            )
            .await;
            assert_eq!(
                read_runtime_test_json(&mut reader).await["method"],
                "initialized"
            );
            let retry_resume = read_runtime_test_json(&mut reader).await;
            assert_eq!(retry_resume["method"], "thread/resume");
            assert_eq!(retry_resume["params"]["threadId"], "old-root");
            write_runtime_test_json(
                &mut writer,
                json!({ "id": retry_resume["id"], "result": { "thread": { "id": "old-root" } } }),
            )
            .await;

            let shutdown = read_runtime_test_json(&mut reader).await;
            assert_eq!(shutdown["method"], "shutdown");
            write_runtime_test_json(&mut writer, json!({ "id": shutdown["id"], "result": null }))
                .await;
        });

        let abandoned = tokio::spawn({
            let runtime = runtime.clone();
            async move { runtime.reconnect(replacement, replacement_incoming).await }
        });
        resume_seen_rx
            .await
            .expect("peer receives abandoned resume");
        abandoned.abort();
        assert!(
            abandoned
                .await
                .expect_err("reconnect task must be aborted")
                .is_cancelled()
        );

        timeout(Duration::from_millis(100), runtime.refresh_mcp_status())
            .await
            .expect("old-root refresh after aborted reconnect must resolve");
        assert_eq!(
            runtime
                .inner
                .mcp_status
                .snapshot_for_test()
                .await
                .expect("actor snapshot")
                .iter()
                .map(|server| server.name.as_str())
                .collect::<Vec<_>>(),
            vec!["old-only"]
        );
        runtime.start().await.expect("retry resume succeeds");

        runtime.shutdown().await.expect("runtime shuts down");
        new_peer.await.expect("replacement peer");
        release_old_peer.send(()).expect("release old peer");
        old_peer.await.expect("old peer");
    }

    #[tokio::test]
    async fn mcp_status_failed_reconnect_leaves_old_root_refreshable() {
        let (connection, incoming, peer_stdout, peer_stdin, _peer_stderr) =
            runtime_test_connection();
        let runtime = CodexSessionRuntime::new_with_agent_activity_enabled(
            reconciliation_test_options(),
            connection,
            incoming,
            false,
        );
        let (release_old_peer, hold_old_peer) = oneshot::channel();
        let old_peer = tokio::spawn(async move {
            let mut reader = BufReader::new(peer_stdin);
            let mut writer = peer_stdout;
            let initialize = read_runtime_test_json(&mut reader).await;
            write_runtime_test_json(&mut writer, json!({ "id": initialize["id"], "result": {} }))
                .await;
            assert_eq!(
                read_runtime_test_json(&mut reader).await["method"],
                "initialized"
            );
            let start = read_runtime_test_json(&mut reader).await;
            write_runtime_test_json(
                &mut writer,
                json!({ "id": start["id"], "result": { "thread": { "id": "old-root" } } }),
            )
            .await;
            let _ = hold_old_peer.await;
        });
        runtime.start().await.expect("initial runtime starts");
        let _ = drain_runtime_events(&runtime).await;

        let (replacement, replacement_incoming, new_stdout, new_stdin, _new_stderr) =
            runtime_test_connection();
        let new_peer = tokio::spawn(async move {
            let mut reader = BufReader::new(new_stdin);
            let mut writer = new_stdout;
            let initialize = read_runtime_test_json(&mut reader).await;
            write_runtime_test_json(&mut writer, json!({ "id": initialize["id"], "result": {} }))
                .await;
            assert_eq!(
                read_runtime_test_json(&mut reader).await["method"],
                "initialized"
            );
            let resume = read_runtime_test_json(&mut reader).await;
            assert_eq!(resume["method"], "thread/resume");
            write_runtime_test_json(
                &mut writer,
                json!({
                    "id": resume["id"],
                    "error": { "code": -32000, "message": "replacement unavailable" }
                }),
            )
            .await;

            let shutdown = read_runtime_test_json(&mut reader).await;
            write_runtime_test_json(&mut writer, json!({ "id": shutdown["id"], "result": null }))
                .await;
        });

        assert!(
            runtime
                .reconnect(replacement, replacement_incoming)
                .await
                .is_err()
        );
        timeout(Duration::from_millis(100), runtime.refresh_mcp_status())
            .await
            .expect("old-root refresh after failed reconnect must resolve");

        runtime.shutdown().await.expect("runtime shuts down");
        new_peer.await.expect("replacement peer");
        release_old_peer.send(()).expect("release old peer");
        old_peer.await.expect("old peer");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn cancelled_old_epoch_cannot_mutate_or_emit_after_response_wins() {
        let (connection_a, incoming_a, peer_stdout_a, peer_stdin_a, _peer_stderr_a) =
            runtime_test_connection();
        let runtime =
            CodexSessionRuntime::new(reconciliation_test_options(), connection_a, incoming_a);
        let (send_root_tx, send_root_rx) = oneshot::channel();
        let (background_seen_tx, background_seen_rx) = oneshot::channel();
        let (release_background_tx, release_background_rx) = oneshot::channel();
        let (background_replied_tx, background_replied_rx) = oneshot::channel();
        let old_peer = tokio::spawn(async move {
            let mut reader = BufReader::new(peer_stdin_a);
            let mut writer = peer_stdout_a;
            let initialize = read_runtime_test_json(&mut reader).await;
            write_runtime_test_json(
                &mut writer,
                json!({"id": initialize["id"].clone(), "result": {}}),
            )
            .await;
            assert_eq!(
                read_runtime_test_json(&mut reader).await["method"],
                "initialized"
            );
            let start = read_runtime_test_json(&mut reader).await;
            write_runtime_test_json(
                &mut writer,
                json!({
                    "id": start["id"].clone(),
                    "result": {
                        "thread": {"id": "old-root"},
                        "cwd": "/tmp/project",
                        "model": "gpt-5.3-codex"
                    }
                }),
            )
            .await;
            send_root_rx.await.expect("release old root notification");
            write_runtime_test_json(
                &mut writer,
                json!({
                    "method": "thread/started",
                    "params": {"thread": {"id": "old-root"}},
                    "emittedAtMs": 1_000
                }),
            )
            .await;
            let root_read = read_runtime_test_json(&mut reader).await;
            assert_eq!(root_read["method"], "thread/read");
            assert_eq!(root_read["params"]["threadId"], "old-root");
            write_runtime_test_json(
                &mut writer,
                json!({
                    "id": root_read["id"].clone(),
                    "result": {
                        "thread": {
                            "id": "old-root",
                            "createdAt": 1,
                            "updatedAt": 2,
                            "status": {"type": "idle"},
                            "turns": []
                        }
                    }
                }),
            )
            .await;
            answer_runtime_test_turn_pages(
                &mut reader,
                &mut writer,
                &root_read,
                &json!({
                    "thread": {
                        "id": "old-root",
                        "createdAt": 1,
                        "updatedAt": 2,
                        "status": {"type": "idle"},
                        "turns": []
                    }
                }),
            )
            .await;
            let list = read_runtime_test_json(&mut reader).await;
            assert_eq!(list["method"], "thread/list");
            write_runtime_test_json(
                &mut writer,
                json!({
                    "id": list["id"].clone(),
                    "result": {
                        "data": [{
                            "id": "old-child",
                            "parentThreadId": "old-root",
                            "createdAt": 1,
                            "updatedAt": 2,
                            "status": {"type": "idle"}
                        }],
                        "nextCursor": null,
                        "backwardsCursor": null
                    }
                }),
            )
            .await;
            let read = read_runtime_test_json(&mut reader).await;
            assert_eq!(read["method"], "thread/read");
            write_runtime_test_json(
                &mut writer,
                json!({
                    "id": read["id"].clone(),
                    "result": {
                        "thread": {
                            "id": "old-child",
                            "parentThreadId": "old-root",
                            "createdAt": 1,
                            "updatedAt": 2,
                            "status": {"type": "idle"},
                            "turns": []
                        }
                    }
                }),
            )
            .await;
            answer_runtime_test_turn_pages(
                &mut reader,
                &mut writer,
                &read,
                &json!({
                    "thread": {
                        "id": "old-child",
                        "parentThreadId": "old-root",
                        "createdAt": 1,
                        "updatedAt": 2,
                        "status": {"type": "idle"},
                        "turns": []
                    }
                }),
            )
            .await;
            let background = read_runtime_test_json(&mut reader).await;
            assert_eq!(background["method"], "thread/backgroundTerminals/list");
            let _ = background_seen_tx.send(());
            release_background_rx
                .await
                .expect("release old background response");
            write_runtime_test_json(
                &mut writer,
                json!({
                    "id": background["id"].clone(),
                    "result": {
                        "data": [{
                            "itemId": "old-background",
                            "processId": "old-process",
                            "command": "old command"
                        }],
                        "nextCursor": null
                    }
                }),
            )
            .await;
            let _ = background_replied_tx.send(());
        });

        runtime.start().await.expect("old runtime starts");
        runtime.collect_events(2).await;
        send_root_tx.send(()).expect("send old root notification");
        background_seen_rx
            .await
            .expect("old pass reaches final request");
        let activity_guard = runtime.inner.activity.lock().await;
        let old_pass_cancellation = activity_guard.reconciliation_pass_cancellation.clone();

        let (connection_b, incoming_b, peer_stdout_b, peer_stdin_b, _peer_stderr_b) =
            runtime_test_connection();
        let (initialize_seen_tx, initialize_seen_rx) = oneshot::channel();
        let (release_initialize_tx, release_initialize_rx) = oneshot::channel();
        let new_peer = tokio::spawn(async move {
            let mut reader = BufReader::new(peer_stdin_b);
            let mut writer = peer_stdout_b;
            let initialize = read_runtime_test_json(&mut reader).await;
            initialize_seen_tx
                .send(())
                .expect("record replacement initialize");
            release_initialize_rx
                .await
                .expect("release replacement initialize");
            write_runtime_test_json(
                &mut writer,
                json!({"id": initialize["id"].clone(), "result": {}}),
            )
            .await;
            assert_eq!(
                read_runtime_test_json(&mut reader).await["method"],
                "initialized"
            );
            let resume = read_runtime_test_json(&mut reader).await;
            assert_eq!(resume["method"], "thread/resume");
            assert_eq!(resume["params"]["threadId"], "old-root");
            write_runtime_test_json(
                &mut writer,
                json!({
                    "id": resume["id"].clone(),
                    "result": {
                        "thread": {"id": "new-root"},
                        "cwd": "/tmp/project",
                        "model": "gpt-5.3-codex"
                    }
                }),
            )
            .await;
            let root_read = read_runtime_test_json(&mut reader).await;
            assert_eq!(root_read["method"], "thread/read");
            assert_eq!(root_read["params"]["threadId"], "new-root");
            write_runtime_test_json(
                &mut writer,
                json!({
                    "id": root_read["id"].clone(),
                    "result": {
                        "thread": {
                            "id": "new-root",
                            "createdAt": 1,
                            "updatedAt": 2,
                            "status": {"type": "idle"},
                            "turns": []
                        }
                    }
                }),
            )
            .await;
            answer_runtime_test_turn_pages(
                &mut reader,
                &mut writer,
                &root_read,
                &json!({
                    "thread": {
                        "id": "new-root",
                        "createdAt": 1,
                        "updatedAt": 2,
                        "status": {"type": "idle"},
                        "turns": []
                    }
                }),
            )
            .await;
            let list = read_runtime_test_json(&mut reader).await;
            assert_eq!(list["method"], "thread/list");
            assert_eq!(list["params"]["ancestorThreadId"], "new-root");
            write_runtime_test_json(
                &mut writer,
                json!({
                    "id": list["id"].clone(),
                    "result": {
                        "data": [],
                        "nextCursor": null,
                        "backwardsCursor": null
                    }
                }),
            )
            .await;
            let background = read_runtime_test_json(&mut reader).await;
            assert_eq!(background["method"], "thread/backgroundTerminals/list");
            assert_eq!(background["params"]["threadId"], "new-root");
            write_runtime_test_json(
                &mut writer,
                json!({
                    "id": background["id"].clone(),
                    "result": {"data": [], "nextCursor": null}
                }),
            )
            .await;
            let shutdown = read_runtime_test_json(&mut reader).await;
            assert_eq!(shutdown["method"], "shutdown");
            write_runtime_test_json(
                &mut writer,
                json!({"id": shutdown["id"].clone(), "result": null}),
            )
            .await;
        });
        let reconnect_runtime = runtime.clone();
        let reconnect =
            tokio::spawn(
                async move { reconnect_runtime.reconnect(connection_b, incoming_b).await },
            );
        assert!(
            timeout(
                Duration::from_millis(100),
                old_pass_cancellation.cancelled()
            )
            .await
            .is_err(),
            "the replacement transition must serialize behind the activity state boundary"
        );
        release_background_tx
            .send(())
            .expect("release old background response");
        background_replied_rx
            .await
            .expect("old response is on the transport");
        tokio::task::yield_now().await;
        let state_before_transition = reconciliation_state_snapshot(&activity_guard);
        let _ = drain_runtime_events(&runtime).await;
        drop(activity_guard);
        initialize_seen_rx
            .await
            .expect("replacement transition reaches initialize");
        let state_after_transition = {
            let activity = runtime.inner.activity.lock().await;
            reconciliation_state_snapshot(&activity)
        };
        assert_eq!(
            state_after_transition, state_before_transition,
            "the old pass must not mutate reconciliation state after the replacement transition"
        );
        let leaked_events = drain_runtime_events(&runtime)
            .await
            .into_iter()
            .filter(|event| {
                event
                    .native_event_id
                    .as_deref()
                    .is_some_and(|native_id| native_id.starts_with("codex:reconciliation:"))
                    || (event.event_type == "runtime.warning"
                        && event.payload["message"]
                            .as_str()
                            .is_some_and(|message| message.contains("Codex activity method")))
            })
            .collect::<Vec<_>>();
        assert!(
            leaked_events.is_empty(),
            "the old pass must not publish reconciliation events after the replacement transition"
        );
        release_initialize_tx
            .send(())
            .expect("release replacement initialize");
        reconnect
            .await
            .expect("reconnect task")
            .expect("runtime reconnects");

        let reconciliation = timeout(Duration::from_secs(1), async {
            loop {
                let event = runtime.next_event().await.expect("runtime event");
                if event.native_event_id.as_deref() == Some("codex:reconciliation:0") {
                    break event;
                }
            }
        })
        .await
        .expect("new-root reconciliation");
        assert!(
            reconciliation
                .activity
                .iter()
                .all(|mutation| match mutation {
                    ProviderActivityMutation::UpsertActor(actor) => {
                        actor.id != "codex:thread:old-child"
                    }
                    ProviderActivityMutation::UpsertWorkItem(work_item) => {
                        work_item.id != "codex:item:old-background"
                    }
                    _ => true,
                }),
            "the cancelled old epoch must not emit records into the replacement scope"
        );
        assert_eq!(
            runtime.inner.activity.lock().await.tracker.state_counts(),
            crate::provider::codex::activity::CodexActivityStateCounts {
                actors: 0,
                work_items: 0,
                seen_events: 0,
                pending_deltas: 0,
            }
        );

        runtime.shutdown().await.expect("runtime shuts down");
        old_peer.await.expect("old peer");
        new_peer.await.expect("new peer");
    }

    #[tokio::test]
    async fn immediate_hint_supersedes_a_queued_deferred_hint() {
        let (connection, incoming, peer_stdout, peer_stdin, _peer_stderr) =
            runtime_test_connection();
        let runtime = CodexSessionRuntime::new(reconciliation_test_options(), connection, incoming);
        runtime.inner.session.lock().await.resume_cursor = Some("provider-root".to_owned());
        runtime
            .inner
            .activity
            .lock()
            .await
            .tracker
            .set_root_thread_id("provider-root");

        let (list_seen_tx, list_seen_rx) = oneshot::channel();
        let peer = tokio::spawn(async move {
            let mut reader = BufReader::new(peer_stdin);
            let mut writer = peer_stdout;
            let mut list_seen_tx = Some(list_seen_tx);
            loop {
                let request = read_runtime_test_json(&mut reader).await;
                match request["method"].as_str().expect("request method") {
                    "thread/read" => {
                        assert_eq!(request["params"]["threadId"], "provider-root");
                        write_runtime_test_json(
                            &mut writer,
                            json!({
                                "id": request["id"].clone(),
                                "result": {
                                    "thread": {
                                        "id": "provider-root",
                                        "createdAt": 1,
                                        "updatedAt": 2,
                                        "status": {"type": "idle"},
                                        "turns": []
                                    }
                                }
                            }),
                        )
                        .await;
                    }
                    "thread/turns/list" => {
                        write_runtime_test_json(
                            &mut writer,
                            json!({
                                "id": request["id"].clone(),
                                "result": {"data": [], "nextCursor": null}
                            }),
                        )
                        .await;
                    }
                    "thread/list" => {
                        if let Some(list_seen_tx) = list_seen_tx.take() {
                            let _ = list_seen_tx.send(());
                        }
                        write_runtime_test_json(
                            &mut writer,
                            json!({
                                "id": request["id"].clone(),
                                "result": {
                                    "data": [],
                                    "nextCursor": null,
                                    "backwardsCursor": null
                                }
                            }),
                        )
                        .await;
                    }
                    "thread/backgroundTerminals/list" => {
                        write_runtime_test_json(
                            &mut writer,
                            json!({
                                "id": request["id"].clone(),
                                "result": {"data": [], "nextCursor": null}
                            }),
                        )
                        .await;
                    }
                    "shutdown" => {
                        write_runtime_test_json(
                            &mut writer,
                            json!({"id": request["id"].clone(), "result": null}),
                        )
                        .await;
                        break;
                    }
                    other => panic!("unexpected immediate-hint request: {other}"),
                }
            }
        });

        runtime.request_reconciliation(false).await;
        runtime.request_reconciliation(true).await;
        let immediate = timeout(Duration::from_millis(100), list_seen_rx).await;

        runtime.shutdown().await.expect("runtime shuts down");
        peer.await.expect("peer");
        assert!(
            immediate.is_ok(),
            "an immediate hint must replace a queued deferred hint without waiting 250ms"
        );
    }

    async fn configure_reconciliation_test_runtime(runtime: &CodexSessionRuntime) {
        runtime.inner.session.lock().await.resume_cursor = Some("provider-root".to_owned());
        let mut activity = runtime.inner.activity.lock().await;
        activity.install_root_thread_id("provider-root");
        activity.tracker.begin_detail_baseline();
    }

    #[test]
    fn background_observation_timestamp_format_is_canonical() {
        let observed_at = OffsetDateTime::from_unix_timestamp_nanos(1_786_710_896_789_000_000)
            .expect("fixed observation timestamp");

        assert_eq!(
            format_observation_timestamp(observed_at),
            "2026-08-14T12:34:56.789Z"
        );
    }

    #[tokio::test]
    async fn background_reconciliation_stamps_work_with_its_observation_time() {
        let (connection, incoming, peer_stdout, peer_stdin, _peer_stderr) =
            runtime_test_connection();
        let runtime = CodexSessionRuntime::new(reconciliation_test_options(), connection, incoming);
        configure_reconciliation_test_runtime(&runtime).await;
        let peer = tokio::spawn(async move {
            let mut reader = BufReader::new(peer_stdin);
            let mut writer = peer_stdout;

            let root_read = read_runtime_test_json(&mut reader).await;
            assert_eq!(root_read["method"], "thread/read");
            write_runtime_test_history(
                &mut reader,
                &mut writer,
                &root_read,
                root_reconciliation_response(&root_read),
            )
            .await;

            let thread_list = read_runtime_test_json(&mut reader).await;
            assert_eq!(thread_list["method"], "thread/list");
            write_runtime_test_json(
                &mut writer,
                json!({
                    "id": thread_list["id"].clone(),
                    "result": {"data": [], "nextCursor": null, "backwardsCursor": null}
                }),
            )
            .await;

            let background = read_runtime_test_json(&mut reader).await;
            assert_eq!(background["method"], "thread/backgroundTerminals/list");
            write_runtime_test_json(
                &mut writer,
                json!({
                    "id": background["id"].clone(),
                    "result": {
                        "data": [{
                            "itemId": "background-live",
                            "processId": "process-live",
                            "command": "sleep 90"
                        }],
                        "nextCursor": null
                    }
                }),
            )
            .await;
        });

        let before_ms = OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000;
        runtime.reconcile_once().await;
        let after_ms = OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000;
        peer.await.expect("reconciliation peer");

        let events = drain_runtime_events(&runtime).await;
        let started_at = events
            .iter()
            .flat_map(|event| &event.activity)
            .find_map(|mutation| match mutation {
                ProviderActivityMutation::UpsertWorkItem(work_item)
                    if work_item.id == "codex:item:background-live" =>
                {
                    Some(work_item.started_at.as_str())
                }
                _ => None,
            })
            .expect("reconciled background work item");
        let started_at_ms = OffsetDateTime::parse(started_at, &Rfc3339)
            .expect("canonical RFC 3339 background timestamp")
            .unix_timestamp_nanos()
            / 1_000_000;

        assert!(
            (before_ms..=after_ms).contains(&started_at_ms),
            "background observation timestamp {started_at_ms}ms must be within reconciliation bounds {before_ms}ms..={after_ms}ms"
        );
    }

    fn verified_reconciliation_child() -> ReconciliationThread {
        decode_thread_read_response(json!({
            "thread": {
                "id": "durable-child",
                "parentThreadId": "provider-root",
                "createdAt": 1,
                "updatedAt": 2,
                "status": {"type": "active", "activeFlags": []},
                "turns": []
            }
        }))
        .expect("verified child")
        .thread
    }

    async fn emit_successful_reconciliation(runtime: &CodexSessionRuntime) {
        let (pass, capabilities) = {
            let activity = runtime.inner.activity.lock().await;
            (
                ReconciliationPass {
                    epoch: activity.reconciliation_epoch,
                    root_thread_id: "provider-root".to_owned(),
                    cancellation: activity.reconciliation_pass_cancellation.clone(),
                    observed_control_revision: activity.control_revision,
                },
                activity.capabilities.clone(),
            )
        };
        runtime
            .emit_reconciliation(
                &pass,
                ReconciliationEmission::Successful {
                    capabilities,
                    mutations: Vec::new(),
                },
            )
            .await;
    }

    #[tokio::test]
    async fn newer_live_start_supersedes_staged_reconciliation_revocation() {
        // Mutation caught: publishing an old reconciled None after a newer live target.
        let (connection, incoming, _stdout, _stdin, _stderr) = runtime_test_connection();
        let runtime = CodexSessionRuntime::new(reconciliation_test_options(), connection, incoming);
        configure_reconciliation_test_runtime(&runtime).await;
        {
            let mut activity = runtime.inner.activity.lock().await;
            activity
                .tracker
                .reconcile_descendants(&[verified_reconciliation_child()]);
            activity.tracker.handle_notification(
                "turn/started",
                &json!({
                    "threadId": "durable-child",
                    "turn": {"id": "turn-1", "status": "inProgress", "startedAt": 3}
                }),
                3_000,
                0,
            );
            let terminal = activity.tracker.handle_notification(
                "turn/completed",
                &json!({
                    "threadId": "durable-child",
                    "turn": {"id": "turn-1", "status": "completed", "completedAt": 4}
                }),
                4_000,
                1,
            );
            let observed_control_revision = activity.control_revision;
            activity.stage_reconciliation_controls(observed_control_revision, terminal.controls);
        }

        runtime
            .handle_notification(
                "turn/started".to_owned(),
                json!({
                    "threadId": "durable-child",
                    "turn": {"id": "turn-2", "status": "inProgress", "startedAt": 5}
                }),
                5_000,
            )
            .await;
        emit_successful_reconciliation(&runtime).await;

        let events = drain_runtime_events(&runtime).await;
        let reconciliation = events
            .iter()
            .find(|event| {
                event
                    .native_event_id
                    .as_deref()
                    .is_some_and(|id| id.starts_with("codex:reconciliation:"))
            })
            .expect("reconciliation event");
        assert!(reconciliation.activity_controls.is_empty());
        assert!(
            runtime
                .inner
                .activity
                .lock()
                .await
                .tracker
                .is_current_target("durable-child", "turn-2")
        );
    }

    #[tokio::test]
    async fn newer_live_completion_supersedes_staged_reconciliation_target() {
        // Mutation caught: publishing an old reconciled Some after live completion.
        let (connection, incoming, _stdout, _stdin, _stderr) = runtime_test_connection();
        let runtime = CodexSessionRuntime::new(reconciliation_test_options(), connection, incoming);
        configure_reconciliation_test_runtime(&runtime).await;
        {
            let mut activity = runtime.inner.activity.lock().await;
            activity
                .tracker
                .reconcile_descendants(&[verified_reconciliation_child()]);
            let active = activity.tracker.handle_notification(
                "turn/started",
                &json!({
                    "threadId": "durable-child",
                    "turn": {"id": "turn-1", "status": "inProgress", "startedAt": 3}
                }),
                3_000,
                0,
            );
            let observed_control_revision = activity.control_revision;
            activity.stage_reconciliation_controls(observed_control_revision, active.controls);
        }

        runtime
            .handle_notification(
                "turn/completed".to_owned(),
                json!({
                    "threadId": "durable-child",
                    "turn": {"id": "turn-1", "status": "completed", "completedAt": 4}
                }),
                4_000,
            )
            .await;
        emit_successful_reconciliation(&runtime).await;

        let events = drain_runtime_events(&runtime).await;
        let reconciliation = events
            .iter()
            .find(|event| {
                event
                    .native_event_id
                    .as_deref()
                    .is_some_and(|id| id.starts_with("codex:reconciliation:"))
            })
            .expect("reconciliation event");
        assert!(reconciliation.activity_controls.is_empty());
        assert!(
            !runtime
                .inner
                .activity
                .lock()
                .await
                .tracker
                .is_current_target("durable-child", "turn-1")
        );
    }

    async fn run_reverse_control_race_peer(
        peer_stdin: DuplexStream,
        peer_stdout: DuplexStream,
        child_read_seen: oneshot::Sender<()>,
        stale_child_response: oneshot::Receiver<Value>,
        expect_interrupt: bool,
    ) -> Option<Value> {
        let mut reader = BufReader::new(peer_stdin);
        let mut writer = peer_stdout;

        let root_read = read_runtime_test_json(&mut reader).await;
        assert_eq!(root_read["method"], "thread/read");
        write_runtime_test_history(
            &mut reader,
            &mut writer,
            &root_read,
            root_reconciliation_response(&root_read),
        )
        .await;

        let list = read_runtime_test_json(&mut reader).await;
        assert_eq!(list["method"], "thread/list");
        write_runtime_test_json(
            &mut writer,
            json!({
                "id": list["id"].clone(),
                "result": {
                    "data": [
                        {
                            "id": "durable-child",
                            "parentThreadId": "provider-root",
                            "createdAt": 1,
                            "updatedAt": 2,
                            "status": {"type": "active", "activeFlags": []}
                        },
                        {
                            "id": "unrelated-child",
                            "parentThreadId": "provider-root",
                            "createdAt": 1,
                            "updatedAt": 2,
                            "status": {"type": "active", "activeFlags": []}
                        }
                    ],
                    "nextCursor": null,
                    "backwardsCursor": null
                }
            }),
        )
        .await;

        let child_read = read_runtime_test_json(&mut reader).await;
        assert_eq!(child_read["method"], "thread/read");
        assert_eq!(child_read["params"]["threadId"], "durable-child");
        child_read_seen.send(()).expect("signal pending child read");
        let mut stale = stale_child_response
            .await
            .expect("release stale child read");
        stale["id"] = child_read["id"].clone();
        write_runtime_test_history(&mut reader, &mut writer, &child_read, stale).await;

        let unrelated_read = read_runtime_test_json(&mut reader).await;
        assert_eq!(unrelated_read["method"], "thread/read");
        assert_eq!(unrelated_read["params"]["threadId"], "unrelated-child");
        write_runtime_test_json(
            &mut writer,
            json!({
                "id": unrelated_read["id"].clone(),
                "result": {
                    "thread": {
                        "id": "unrelated-child",
                        "parentThreadId": "provider-root",
                        "createdAt": 1,
                        "updatedAt": 6,
                        "status": {"type": "active", "activeFlags": []},
                        "turns": [{
                            "id": "unrelated-turn",
                            "status": "inProgress",
                            "startedAt": 6,
                            "items": []
                        }]
                    }
                }
            }),
        )
        .await;
        answer_runtime_test_turn_pages(
            &mut reader,
            &mut writer,
            &unrelated_read,
            &json!({
                "thread": {
                    "id": "unrelated-child",
                    "parentThreadId": "provider-root",
                    "createdAt": 1,
                    "updatedAt": 6,
                    "status": {"type": "active", "activeFlags": []},
                    "turns": [{
                        "id": "unrelated-turn",
                        "status": "inProgress",
                        "startedAt": 6,
                        "items": []
                    }]
                }
            }),
        )
        .await;

        let background = read_runtime_test_json(&mut reader).await;
        assert_eq!(background["method"], "thread/backgroundTerminals/list");
        write_runtime_test_json(
            &mut writer,
            json!({
                "id": background["id"].clone(),
                "result": {"data": [], "nextCursor": null}
            }),
        )
        .await;

        let request = timeout(
            Duration::from_millis(500),
            read_runtime_test_json(&mut reader),
        )
        .await;
        match (expect_interrupt, request) {
            (true, Ok(request)) => {
                write_runtime_test_json(
                    &mut writer,
                    json!({"id": request["id"].clone(), "result": {}}),
                )
                .await;
                Some(request)
            }
            (false, Err(_)) => None,
            (true, Err(_)) => panic!("expected exact child interrupt"),
            (false, Ok(request)) => Some(request),
        }
    }

    fn hint_race_history_response(
        request: &Value,
        owner_thread_id: &str,
        durable_hint_kind: &str,
    ) -> Value {
        let mut thread = json!({
            "id": owner_thread_id,
            "createdAt": 1,
            "updatedAt": 5,
            "status": {"type": "active", "activeFlags": []},
            "turns": [{
                "id": "hint-turn",
                "startedAt": 5,
                "completedAt": 5,
                "items": [
                    {
                        "id": "stale-interrupt",
                        "type": "subAgentActivity",
                        "agentThreadId": "durable-child",
                        "agentPath": "/root/durable-child",
                        "kind": durable_hint_kind
                    },
                    {
                        "id": "unrelated-start",
                        "type": "subAgentActivity",
                        "agentThreadId": "unrelated-child",
                        "agentPath": "/root/unrelated-child",
                        "kind": "started"
                    }
                ]
            }]
        });
        if owner_thread_id != "provider-root" {
            thread["parentThreadId"] = json!("provider-root");
        }
        json!({"id": request["id"].clone(), "result": {"thread": thread}})
    }

    async fn run_hint_control_race_peer(
        peer_stdin: DuplexStream,
        peer_stdout: DuplexStream,
        nested_owner: bool,
        durable_hint_kind: &'static str,
        hint_read_seen: oneshot::Sender<()>,
        release_hint_read: oneshot::Receiver<()>,
        expect_interrupt: bool,
    ) -> Option<Value> {
        let mut reader = BufReader::new(peer_stdin);
        let mut writer = peer_stdout;
        let mut hint_read_seen = Some(hint_read_seen);
        let mut release_hint_read = Some(release_hint_read);

        let root_read = read_runtime_test_json(&mut reader).await;
        assert_eq!(root_read["method"], "thread/read");
        if nested_owner {
            write_runtime_test_history(
                &mut reader,
                &mut writer,
                &root_read,
                root_reconciliation_response(&root_read),
            )
            .await;
        } else {
            hint_read_seen
                .take()
                .expect("root hint signal")
                .send(())
                .expect("signal pending root history");
            release_hint_read
                .take()
                .expect("root hint release")
                .await
                .expect("release root history");
            write_runtime_test_history(
                &mut reader,
                &mut writer,
                &root_read,
                hint_race_history_response(&root_read, "provider-root", durable_hint_kind),
            )
            .await;
        }

        let list = read_runtime_test_json(&mut reader).await;
        assert_eq!(list["method"], "thread/list");
        write_runtime_test_json(
            &mut writer,
            json!({
                "id": list["id"].clone(),
                "result": {"data": [], "nextCursor": null, "backwardsCursor": null}
            }),
        )
        .await;

        if nested_owner {
            let parent_read = read_runtime_test_json(&mut reader).await;
            assert_eq!(parent_read["method"], "thread/read");
            assert_eq!(parent_read["params"]["threadId"], "nested-parent");
            hint_read_seen
                .take()
                .expect("nested hint signal")
                .send(())
                .expect("signal pending nested history");
            release_hint_read
                .take()
                .expect("nested hint release")
                .await
                .expect("release nested history");
            write_runtime_test_history(
                &mut reader,
                &mut writer,
                &parent_read,
                hint_race_history_response(&parent_read, "nested-parent", durable_hint_kind),
            )
            .await;
        }

        loop {
            let request = read_runtime_test_json(&mut reader).await;
            if request["method"] == "thread/backgroundTerminals/list" {
                write_runtime_test_json(
                    &mut writer,
                    json!({"id": request["id"].clone(), "result": {"data": [], "nextCursor": null}}),
                )
                .await;
                break;
            }
            assert_eq!(request["method"], "thread/read");
            let child_thread_id = request["params"]["threadId"]
                .as_str()
                .expect("child thread ID");
            assert!(matches!(
                child_thread_id,
                "durable-child" | "unrelated-child"
            ));
            let turns = if child_thread_id == "unrelated-child" {
                json!([{
                    "id": "unrelated-turn",
                    "status": "inProgress",
                    "startedAt": 6,
                    "items": []
                }])
            } else {
                json!([])
            };
            let parent_thread_id = if nested_owner {
                "nested-parent"
            } else {
                "provider-root"
            };
            write_runtime_test_json(
                &mut writer,
                json!({
                    "id": request["id"].clone(),
                    "result": {
                        "thread": {
                            "id": child_thread_id,
                            "parentThreadId": parent_thread_id,
                            "createdAt": 1,
                            "updatedAt": 6,
                            "status": {"type": "active", "activeFlags": []},
                            "turns": turns
                        }
                    }
                }),
            )
            .await;
            answer_runtime_test_turn_pages(
                &mut reader,
                &mut writer,
                &request,
                &json!({
                    "thread": {
                        "id": child_thread_id,
                        "parentThreadId": parent_thread_id,
                        "createdAt": 1,
                        "updatedAt": 6,
                        "status": {"type": "active", "activeFlags": []},
                        "turns": turns
                    }
                }),
            )
            .await;
        }

        let request = timeout(
            Duration::from_millis(500),
            read_runtime_test_json(&mut reader),
        )
        .await;
        let Ok(request) = request else {
            assert!(!expect_interrupt, "expected exact interrupt request");
            return None;
        };
        if request["method"] == "turn/interrupt" {
            write_runtime_test_json(
                &mut writer,
                json!({"id": request["id"].clone(), "result": {}}),
            )
            .await;
        }
        Some(request)
    }

    async fn assert_live_target_survives_stale_hint_history(nested_owner: bool) {
        let (connection, incoming, peer_stdout, peer_stdin, _peer_stderr) =
            runtime_test_connection();
        let runtime = CodexSessionRuntime::new(reconciliation_test_options(), connection, incoming);
        configure_reconciliation_test_runtime(&runtime).await;
        let durable_parent_id = if nested_owner {
            "nested-parent"
        } else {
            "provider-root"
        };
        let descendants = [
            decode_thread_read_response(json!({
                "thread": {
                    "id": "nested-parent",
                    "parentThreadId": "provider-root",
                    "createdAt": 1,
                    "updatedAt": 2,
                    "status": {"type": "active", "activeFlags": []},
                    "turns": []
                }
            }))
            .expect("nested parent")
            .thread,
            decode_thread_read_response(json!({
                "thread": {
                    "id": "durable-child",
                    "parentThreadId": durable_parent_id,
                    "createdAt": 1,
                    "updatedAt": 2,
                    "status": {"type": "active", "activeFlags": []},
                    "turns": []
                }
            }))
            .expect("durable child")
            .thread,
        ];
        {
            let mut activity = runtime.inner.activity.lock().await;
            activity.tracker.reconcile_descendants(&descendants);
            if nested_owner {
                activity.enqueue_hinted_descendants(&["nested-parent".to_owned()]);
            }
        }
        let (read_seen_tx, read_seen_rx) = oneshot::channel();
        let (release_tx, release_rx) = oneshot::channel();
        let peer = tokio::spawn(run_hint_control_race_peer(
            peer_stdin,
            peer_stdout,
            nested_owner,
            "interrupted",
            read_seen_tx,
            release_rx,
            true,
        ));
        let reconcile_runtime = runtime.clone();
        let reconciliation = tokio::spawn(async move {
            reconcile_runtime.reconcile_once().await;
        });
        read_seen_rx.await.expect("hint history read is pending");

        runtime
            .handle_notification(
                "turn/started".to_owned(),
                json!({
                    "threadId": "durable-child",
                    "turn": {"id": "live-turn", "status": "inProgress", "startedAt": 5}
                }),
                5_000,
            )
            .await;
        release_tx.send(()).expect("release stale hint history");
        reconciliation.await.expect("reconciliation task");

        let activity = runtime.inner.activity.lock().await;
        assert!(
            activity
                .tracker
                .is_current_target("durable-child", "live-turn"),
            "a stale hinted receiver must not mutate the newer live tracker target"
        );
        assert!(
            activity
                .tracker
                .is_current_target("unrelated-child", "unrelated-turn"),
            "unrelated hinted receivers must still reconcile"
        );
        assert!(
            activity
                .pending_hinted_descendants_snapshot()
                .iter()
                .any(|thread_id| thread_id == "durable-child"),
            "the superseded receiver must remain queued for a bounded fresh retry"
        );
        drop(activity);
        let events = drain_runtime_events(&runtime).await;
        assert_eq!(
            actor_control_targets(&events, "codex:thread:durable-child").last(),
            Some(&Some(("durable-child".to_owned(), "live-turn".to_owned())))
        );
        assert_eq!(
            actor_control_targets(&events, "codex:thread:unrelated-child").last(),
            Some(&Some((
                "unrelated-child".to_owned(),
                "unrelated-turn".to_owned()
            )))
        );
        runtime
            .interrupt_targeted_turn("durable-child", "live-turn")
            .await
            .expect("newer live target remains cancellable");
        let request = peer.await.expect("peer").expect("interrupt request");
        assert_eq!(request["method"], "turn/interrupt");
        assert_eq!(
            request["params"],
            json!({"threadId": "durable-child", "turnId": "live-turn"})
        );
    }

    #[tokio::test]
    async fn live_start_before_stale_root_hint_preserves_tracker_overlay_and_exact_interrupt() {
        assert_live_target_survives_stale_hint_history(false).await;
    }

    #[tokio::test]
    async fn targeted_interrupts_do_not_wait_for_an_unrelated_provider_response() {
        let (connection, incoming, peer_stdout, peer_stdin, _peer_stderr) =
            runtime_test_connection();
        let runtime = CodexSessionRuntime::new(reconciliation_test_options(), connection, incoming);
        configure_reconciliation_test_runtime(&runtime).await;
        let descendants = [
            decode_thread_read_response(json!({
                "thread": {
                    "id": "child-a",
                    "parentThreadId": "provider-root",
                    "createdAt": 1,
                    "updatedAt": 2,
                    "status": {"type": "active", "activeFlags": []},
                    "turns": []
                }
            }))
            .expect("child a")
            .thread,
            decode_thread_read_response(json!({
                "thread": {
                    "id": "child-b",
                    "parentThreadId": "provider-root",
                    "createdAt": 1,
                    "updatedAt": 2,
                    "status": {"type": "active", "activeFlags": []},
                    "turns": []
                }
            }))
            .expect("child b")
            .thread,
        ];
        runtime
            .inner
            .activity
            .lock()
            .await
            .tracker
            .reconcile_descendants(&descendants);
        for (thread_id, turn_id) in [("child-a", "turn-a"), ("child-b", "turn-b")] {
            runtime
                .handle_notification(
                    "turn/started".to_owned(),
                    json!({
                        "threadId": thread_id,
                        "turn": {"id": turn_id, "status": "inProgress", "startedAt": 3}
                    }),
                    3_000,
                )
                .await;
        }

        let first_runtime = runtime.clone();
        let first = tokio::spawn(async move {
            first_runtime
                .interrupt_targeted_turn("child-a", "turn-a")
                .await
        });
        let mut reader = BufReader::new(peer_stdin);
        let mut writer = peer_stdout;
        let first_request = read_runtime_test_json(&mut reader).await;
        assert_eq!(first_request["method"], "turn/interrupt");
        assert_eq!(
            first_request["params"],
            json!({"threadId": "child-a", "turnId": "turn-a"})
        );

        let second_runtime = runtime.clone();
        let second = tokio::spawn(async move {
            second_runtime
                .interrupt_targeted_turn("child-b", "turn-b")
                .await
        });
        let second_request = timeout(Duration::from_secs(1), read_runtime_test_json(&mut reader))
            .await
            .expect("a second exact interrupt must not wait for the first provider response");
        assert_eq!(second_request["method"], "turn/interrupt");
        assert_eq!(
            second_request["params"],
            json!({"threadId": "child-b", "turnId": "turn-b"})
        );

        write_runtime_test_json(
            &mut writer,
            json!({"id": second_request["id"].clone(), "result": {}}),
        )
        .await;
        write_runtime_test_json(
            &mut writer,
            json!({"id": first_request["id"].clone(), "result": {}}),
        )
        .await;
        second
            .await
            .expect("second interrupt task")
            .expect("second interrupt succeeds");
        first
            .await
            .expect("first interrupt task")
            .expect("first interrupt succeeds");
    }

    #[tokio::test]
    async fn live_start_before_stale_nested_hint_preserves_receiver_target_and_exact_interrupt() {
        assert_live_target_survives_stale_hint_history(true).await;
    }

    #[tokio::test]
    async fn live_completion_before_stale_active_root_hint_preserves_terminal_target_without_io() {
        let (connection, incoming, peer_stdout, peer_stdin, _peer_stderr) =
            runtime_test_connection();
        let runtime = CodexSessionRuntime::new(reconciliation_test_options(), connection, incoming);
        configure_reconciliation_test_runtime(&runtime).await;
        runtime
            .inner
            .activity
            .lock()
            .await
            .tracker
            .reconcile_descendants(&[verified_reconciliation_child()]);
        runtime
            .handle_notification(
                "turn/started".to_owned(),
                json!({
                    "threadId": "durable-child",
                    "turn": {"id": "live-turn", "status": "inProgress", "startedAt": 3}
                }),
                3_000,
            )
            .await;
        let (read_seen_tx, read_seen_rx) = oneshot::channel();
        let (release_tx, release_rx) = oneshot::channel();
        let peer = tokio::spawn(run_hint_control_race_peer(
            peer_stdin,
            peer_stdout,
            false,
            "started",
            read_seen_tx,
            release_rx,
            false,
        ));
        let reconcile_runtime = runtime.clone();
        let reconciliation = tokio::spawn(async move {
            reconcile_runtime.reconcile_once().await;
        });
        read_seen_rx.await.expect("root hint history is pending");

        runtime
            .handle_notification(
                "turn/completed".to_owned(),
                json!({
                    "threadId": "durable-child",
                    "turn": {"id": "live-turn", "status": "completed", "completedAt": 5}
                }),
                5_000,
            )
            .await;
        release_tx.send(()).expect("release stale active hint");
        reconciliation.await.expect("reconciliation task");

        let activity = runtime.inner.activity.lock().await;
        assert!(
            !activity
                .tracker
                .is_current_target("durable-child", "live-turn")
        );
        assert!(
            activity
                .tracker
                .is_current_target("unrelated-child", "unrelated-turn")
        );
        assert!(
            activity
                .pending_hinted_descendants_snapshot()
                .iter()
                .any(|thread_id| thread_id == "durable-child")
        );
        drop(activity);
        let events = drain_runtime_events(&runtime).await;
        assert_eq!(
            actor_control_targets(&events, "codex:thread:durable-child").last(),
            Some(&None)
        );
        let error = runtime
            .interrupt_targeted_turn("durable-child", "live-turn")
            .await
            .expect_err("completed target must fail before provider I/O");
        assert!(error.to_string().contains("active"));
        let follow_up = peer.await.expect("peer");
        assert!(
            follow_up
                .as_ref()
                .is_none_or(|request| request["method"] != "turn/interrupt"),
            "a fresh bounded reconciliation retry is allowed, but targeted provider I/O is not"
        );
    }

    #[tokio::test]
    async fn live_start_before_stale_child_read_revocation_preserves_tracker_and_exact_interrupt() {
        // Mutation caught: filtering stale publication only after reconciliation erased tracker state.
        let (connection, incoming, peer_stdout, peer_stdin, _peer_stderr) =
            runtime_test_connection();
        let runtime = CodexSessionRuntime::new(reconciliation_test_options(), connection, incoming);
        configure_reconciliation_test_runtime(&runtime).await;
        runtime
            .inner
            .activity
            .lock()
            .await
            .tracker
            .reconcile_descendants(&[verified_reconciliation_child()]);
        let (read_seen_tx, read_seen_rx) = oneshot::channel();
        let (release_tx, release_rx) = oneshot::channel();
        let peer = tokio::spawn(run_reverse_control_race_peer(
            peer_stdin,
            peer_stdout,
            read_seen_tx,
            release_rx,
            true,
        ));
        let reconcile_runtime = runtime.clone();
        let reconciliation = tokio::spawn(async move {
            reconcile_runtime.reconcile_once().await;
        });
        read_seen_rx.await.expect("child read is pending");

        runtime
            .handle_notification(
                "turn/started".to_owned(),
                json!({
                    "threadId": "durable-child",
                    "turn": {"id": "live-turn", "status": "inProgress", "startedAt": 5}
                }),
                5_000,
            )
            .await;
        release_tx
            .send(json!({
                "result": {
                    "thread": {
                        "id": "durable-child",
                        "parentThreadId": "provider-root",
                        "createdAt": 1,
                        "updatedAt": 4,
                        "status": {"type": "idle"},
                        "turns": []
                    }
                }
            }))
            .expect("release stale revocation");
        reconciliation.await.expect("reconciliation task");

        assert!(
            runtime
                .inner
                .activity
                .lock()
                .await
                .tracker
                .is_current_target("durable-child", "live-turn")
        );
        assert!(
            runtime
                .inner
                .activity
                .lock()
                .await
                .tracker
                .is_current_target("unrelated-child", "unrelated-turn")
        );
        let events = drain_runtime_events(&runtime).await;
        assert_eq!(
            actor_control_targets(&events, "codex:thread:durable-child").last(),
            Some(&Some(("durable-child".to_owned(), "live-turn".to_owned())))
        );
        assert_eq!(
            actor_control_targets(&events, "codex:thread:unrelated-child").last(),
            Some(&Some((
                "unrelated-child".to_owned(),
                "unrelated-turn".to_owned()
            )))
        );
        runtime
            .interrupt_targeted_turn("durable-child", "live-turn")
            .await
            .expect("live target remains cancellable");
        let request = peer.await.expect("peer").expect("interrupt request");
        assert_eq!(request["method"], "turn/interrupt");
        assert_eq!(
            request["params"],
            json!({"threadId": "durable-child", "turnId": "live-turn"})
        );
    }

    #[tokio::test]
    async fn live_completion_before_stale_child_read_target_preserves_terminal_tracker_without_io()
    {
        // Mutation caught: filtering stale publication only after reconciliation reinstalled a target.
        let (connection, incoming, peer_stdout, peer_stdin, _peer_stderr) =
            runtime_test_connection();
        let runtime = CodexSessionRuntime::new(reconciliation_test_options(), connection, incoming);
        configure_reconciliation_test_runtime(&runtime).await;
        runtime
            .inner
            .activity
            .lock()
            .await
            .tracker
            .reconcile_descendants(&[verified_reconciliation_child()]);
        runtime
            .handle_notification(
                "turn/started".to_owned(),
                json!({
                    "threadId": "durable-child",
                    "turn": {"id": "live-turn", "status": "inProgress", "startedAt": 3}
                }),
                3_000,
            )
            .await;
        let (read_seen_tx, read_seen_rx) = oneshot::channel();
        let (release_tx, release_rx) = oneshot::channel();
        let peer = tokio::spawn(run_reverse_control_race_peer(
            peer_stdin,
            peer_stdout,
            read_seen_tx,
            release_rx,
            false,
        ));
        let reconcile_runtime = runtime.clone();
        let reconciliation = tokio::spawn(async move {
            reconcile_runtime.reconcile_once().await;
        });
        read_seen_rx.await.expect("child read is pending");

        runtime
            .handle_notification(
                "turn/completed".to_owned(),
                json!({
                    "threadId": "durable-child",
                    "turn": {"id": "live-turn", "status": "completed", "completedAt": 4}
                }),
                4_000,
            )
            .await;
        release_tx
            .send(json!({
                "result": {
                    "thread": {
                        "id": "durable-child",
                        "parentThreadId": "provider-root",
                        "createdAt": 1,
                        "updatedAt": 5,
                        "status": {"type": "active", "activeFlags": []},
                        "turns": [{
                            "id": "live-turn",
                            "status": "inProgress",
                            "startedAt": 3,
                            "items": []
                        }]
                    }
                }
            }))
            .expect("release stale active turn");
        reconciliation.await.expect("reconciliation task");

        assert!(
            !runtime
                .inner
                .activity
                .lock()
                .await
                .tracker
                .is_current_target("durable-child", "live-turn")
        );
        assert!(
            runtime
                .inner
                .activity
                .lock()
                .await
                .tracker
                .is_current_target("unrelated-child", "unrelated-turn")
        );
        let events = drain_runtime_events(&runtime).await;
        assert_eq!(
            actor_control_targets(&events, "codex:thread:durable-child").last(),
            Some(&None)
        );
        assert_eq!(
            actor_control_targets(&events, "codex:thread:unrelated-child").last(),
            Some(&Some((
                "unrelated-child".to_owned(),
                "unrelated-turn".to_owned()
            )))
        );
        let error = runtime
            .interrupt_targeted_turn("durable-child", "live-turn")
            .await
            .expect_err("completed target must fail before provider I/O");
        assert!(error.to_string().contains("active"));
        let follow_up = peer.await.expect("peer");
        assert!(
            follow_up
                .as_ref()
                .is_none_or(|request| request["method"] != "turn/interrupt"),
            "a fresh bounded reconciliation retry is allowed, but targeted provider I/O is not"
        );
    }

    fn root_reconciliation_response(request: &Value) -> Value {
        json!({
            "id": request["id"].clone(),
            "result": {
                "thread": {
                    "id": "provider-root",
                    "createdAt": 1,
                    "updatedAt": 2,
                    "status": {"type": "idle"},
                    "turns": []
                }
            }
        })
    }

    fn child_list_reconciliation_response(request: &Value) -> Value {
        json!({
            "id": request["id"].clone(),
            "result": {
                "data": [{
                    "id": "durable-child",
                    "parentThreadId": "provider-root",
                    "agentNickname": "Durable child",
                    "createdAt": 3,
                    "updatedAt": 4,
                    "status": {"type": "active", "activeFlags": []}
                }],
                "nextCursor": null,
                "backwardsCursor": null
            }
        })
    }

    fn child_read_reconciliation_response(request: &Value) -> Value {
        json!({
            "id": request["id"].clone(),
            "result": {
                "thread": {
                    "id": "durable-child",
                    "parentThreadId": "provider-root",
                    "agentNickname": "Durable child",
                    "createdAt": 3,
                    "updatedAt": 4,
                    "status": {"type": "active", "activeFlags": []},
                    "turns": []
                }
            }
        })
    }

    fn durable_child_actor_mutation_count(events: &[RuntimeEvent]) -> usize {
        events
            .iter()
            .flat_map(|event| event.activity.iter())
            .filter(|mutation| {
                matches!(
                    mutation,
                    ProviderActivityMutation::UpsertActor(actor)
                        if actor.name == "Durable child"
                )
            })
            .count()
    }

    #[tokio::test]
    async fn reconciliation_retries_unpublished_child_after_later_transient_failure() {
        let (connection, incoming, peer_stdout, peer_stdin, _peer_stderr) =
            runtime_test_connection();
        let runtime = CodexSessionRuntime::new(reconciliation_test_options(), connection, incoming);
        configure_reconciliation_test_runtime(&runtime).await;
        let peer = tokio::spawn(async move {
            let mut reader = BufReader::new(peer_stdin);
            let mut writer = peer_stdout;
            for pass in 0..2 {
                let root_read = read_runtime_test_json(&mut reader).await;
                assert_eq!(root_read["method"], "thread/read");
                write_runtime_test_history(
                    &mut reader,
                    &mut writer,
                    &root_read,
                    root_reconciliation_response(&root_read),
                )
                .await;

                let list = read_runtime_test_json(&mut reader).await;
                assert_eq!(list["method"], "thread/list");
                write_runtime_test_json(&mut writer, child_list_reconciliation_response(&list))
                    .await;

                if pass == 0 {
                    let child_read = read_runtime_test_json(&mut reader).await;
                    assert_eq!(child_read["method"], "thread/read");
                    assert_eq!(child_read["params"]["threadId"], "durable-child");
                    write_runtime_test_history(
                        &mut reader,
                        &mut writer,
                        &child_read,
                        child_read_reconciliation_response(&child_read),
                    )
                    .await;
                }

                let background = read_runtime_test_json(&mut reader).await;
                assert_eq!(background["method"], "thread/backgroundTerminals/list");
                let response = if pass == 0 {
                    json!({
                        "id": background["id"].clone(),
                        "error": {"code": -32000, "message": "temporary failure"}
                    })
                } else {
                    json!({
                        "id": background["id"].clone(),
                        "result": {"data": [], "nextCursor": null}
                    })
                };
                write_runtime_test_json(&mut writer, response).await;
            }
        });

        runtime.reconcile_once().await;
        runtime.reconcile_once().await;
        peer.await.expect("reconciliation peer");

        let events = drain_runtime_events(&runtime).await;
        assert_eq!(
            durable_child_actor_mutation_count(&events),
            1,
            "the unchanged recovery pass must publish the child mutation retained before the transient failure"
        );
        assert_eq!(
            events
                .iter()
                .filter(|event| event
                    .native_event_id
                    .as_deref()
                    .is_some_and(|id| { id.starts_with("codex:reconciliation:") }))
                .count(),
            2,
            "the failed pass should publish only stale health and the recovery pass one current snapshot"
        );
    }

    #[tokio::test]
    async fn same_root_generation_replacement_retries_unpublished_child_without_old_pass_leakage() {
        let (connection, incoming, peer_stdout, peer_stdin, _peer_stderr) =
            runtime_test_connection();
        let runtime = CodexSessionRuntime::new(reconciliation_test_options(), connection, incoming);
        configure_reconciliation_test_runtime(&runtime).await;
        let (background_seen_tx, background_seen_rx) = oneshot::channel();
        let peer = tokio::spawn(async move {
            let mut reader = BufReader::new(peer_stdin);
            let mut writer = peer_stdout;

            let root_read = read_runtime_test_json(&mut reader).await;
            write_runtime_test_history(
                &mut reader,
                &mut writer,
                &root_read,
                root_reconciliation_response(&root_read),
            )
            .await;
            let list = read_runtime_test_json(&mut reader).await;
            write_runtime_test_json(&mut writer, child_list_reconciliation_response(&list)).await;
            let child_read = read_runtime_test_json(&mut reader).await;
            write_runtime_test_history(
                &mut reader,
                &mut writer,
                &child_read,
                child_read_reconciliation_response(&child_read),
            )
            .await;
            let cancelled_background = read_runtime_test_json(&mut reader).await;
            assert_eq!(
                cancelled_background["method"],
                "thread/backgroundTerminals/list"
            );
            background_seen_tx
                .send(())
                .expect("report cancellable background request");

            let root_read = read_runtime_test_json(&mut reader).await;
            write_runtime_test_history(
                &mut reader,
                &mut writer,
                &root_read,
                root_reconciliation_response(&root_read),
            )
            .await;
            let list = read_runtime_test_json(&mut reader).await;
            write_runtime_test_json(&mut writer, child_list_reconciliation_response(&list)).await;
            let background = read_runtime_test_json(&mut reader).await;
            write_runtime_test_json(
                &mut writer,
                json!({
                    "id": background["id"].clone(),
                    "result": {"data": [], "nextCursor": null}
                }),
            )
            .await;
        });

        let first_runtime = runtime.clone();
        let first_pass = tokio::spawn(async move { first_runtime.reconcile_once().await });
        background_seen_rx
            .await
            .expect("first pass reaches the final request after child processing");
        {
            let mut activity = runtime.inner.activity.lock().await;
            activity.reconciliation_epoch = activity.reconciliation_epoch.wrapping_add(1);
            activity.reconciliation_pass_cancellation.cancel();
            activity.reconciliation_pass_cancellation = CancellationToken::new();
            activity.hint_source_versions.clear();
        }
        first_pass.await.expect("cancelled reconciliation task");
        assert!(
            drain_runtime_events(&runtime).await.is_empty(),
            "the cancelled old pass must not publish its staged child"
        );

        runtime.reconcile_once().await;
        peer.await.expect("same-root recovery peer");
        let events = drain_runtime_events(&runtime).await;
        assert_eq!(durable_child_actor_mutation_count(&events), 1);
        assert_eq!(
            events
                .iter()
                .filter(|event| event
                    .native_event_id
                    .as_deref()
                    .is_some_and(|id| { id.starts_with("codex:reconciliation:") }))
                .count(),
            1,
            "only the current generation may publish reconciliation data"
        );
    }

    #[test]
    fn bounded_reconciliation_discards_only_superseded_provisional_actor_upserts() {
        let mut record_mutations = Vec::new();
        for child_index in 0..usize::from(RECONCILIATION_DESCENDANT_LIMIT) {
            let actor_id = format!("codex:thread:child-{child_index}");
            for status in ["starting", "running", "completed"] {
                record_mutations.push(
                    ProviderActivityMutation::upsert_actor(
                        actor_id.clone(),
                        None,
                        format!("Child {child_index}"),
                        status,
                    )
                    .expect("valid actor mutation"),
                );
            }
        }
        for work_index in 0..usize::from(RECONCILIATION_BACKGROUND_LIMIT) {
            record_mutations.push(
                ProviderActivityMutation::remove_work_item(format!(
                    "codex:item:background-{work_index}"
                ))
                .expect("valid work mutation"),
            );
        }
        let scope_mutations = vec![
            ProviderActivityMutation::remove_actor("codex:scope:one")
                .expect("valid scope placeholder"),
            ProviderActivityMutation::remove_actor("codex:scope:two")
                .expect("valid scope placeholder"),
        ];

        let mutations = bounded_reconciliation_mutations(scope_mutations, record_mutations);

        assert_eq!(mutations.len(), 230);
        for child_index in 0..usize::from(RECONCILIATION_DESCENDANT_LIMIT) {
            let actor_id = format!("codex:thread:child-{child_index}");
            let actors = mutations
                .iter()
                .filter_map(|mutation| match mutation {
                    ProviderActivityMutation::UpsertActor(actor) if actor.id == actor_id => {
                        Some(actor)
                    }
                    _ => None,
                })
                .collect::<Vec<_>>();
            assert_eq!(actors.len(), 2);
            assert_eq!(
                actors[0].status,
                crate::activity::ActivityLifecycle::Running
            );
            assert_eq!(
                actors[1].status,
                crate::activity::ActivityLifecycle::Completed
            );
        }
    }

    #[tokio::test]
    async fn pending_reconciliation_buffer_reserves_capacity_for_current_scope_health() {
        let pending = (0..RECONCILIATION_MUTATION_LIMIT)
            .map(|index| {
                ProviderActivityMutation::upsert_actor(
                    format!("codex:thread:pending-{index}"),
                    None,
                    format!("Pending {index}"),
                    "running",
                )
                .expect("valid pending actor")
            })
            .collect::<Vec<_>>();
        let (connection, incoming, _peer_stdout, _peer_stdin, _peer_stderr) =
            runtime_test_connection();
        let runtime = CodexSessionRuntime::new(reconciliation_test_options(), connection, incoming);
        configure_reconciliation_test_runtime(&runtime).await;
        runtime
            .inner
            .activity
            .lock()
            .await
            .stage_reconciliation_mutations(pending);
        let pass = {
            let activity = runtime.inner.activity.lock().await;
            ReconciliationPass {
                epoch: activity.reconciliation_epoch,
                root_thread_id: "provider-root".to_owned(),
                cancellation: activity.reconciliation_pass_cancellation.clone(),
                observed_control_revision: activity.control_revision,
            }
        };
        let capabilities = ActivityCapabilities::structured_full(false);
        let scope = vec![
            ProviderActivityMutation::SetScope {
                capabilities: capabilities.clone(),
                observation_state: ActivityObservationState::Live,
            },
            ProviderActivityMutation::SetSectionHealth {
                section: ActivitySection::BackgroundTasks,
                health: ActivitySectionHealth::live(),
            },
        ];
        runtime
            .emit_reconciliation(
                &pass,
                ReconciliationEmission::Successful {
                    capabilities,
                    mutations: scope,
                },
            )
            .await;
        let publications = drain_runtime_events(&runtime).await;

        assert_eq!(publications.len(), 2);
        assert_eq!(
            publications[0].activity.len(),
            RECONCILIATION_MUTATION_LIMIT
        );
        assert_eq!(publications[1].activity.len(), 2);
        assert!(matches!(
            publications[0].activity.first(),
            Some(ProviderActivityMutation::SetScope { .. })
        ));
        assert!(matches!(
            publications[0].activity.get(1),
            Some(ProviderActivityMutation::SetSectionHealth { .. })
        ));
    }

    #[tokio::test]
    async fn saturated_pending_reconciliation_preserves_actor_topology_across_published_batches() {
        let (connection, incoming, _peer_stdout, _peer_stdin, _peer_stderr) =
            runtime_test_connection();
        let runtime = CodexSessionRuntime::new(reconciliation_test_options(), connection, incoming);
        configure_reconciliation_test_runtime(&runtime).await;

        let parent_id = "codex:thread:saturation-parent";
        let child_id = "codex:thread:saturation-child";
        let mut acknowledged = vec![
            ProviderActivityMutation::upsert_actor(parent_id, None, "Saturation parent", "running")
                .expect("valid parent actor"),
        ];
        acknowledged.extend((0..253).map(|index| {
            ProviderActivityMutation::upsert_actor(
                format!("codex:thread:saturation-filler-{index:03}"),
                None,
                format!("Saturation filler {index:03}"),
                "running",
            )
            .expect("valid filler actor")
        }));
        acknowledged.push(
            ProviderActivityMutation::upsert_actor(
                child_id,
                Some(parent_id),
                "Saturation child",
                "running",
            )
            .expect("valid child actor"),
        );
        {
            let mut activity = runtime.inner.activity.lock().await;
            activity.stage_reconciliation_mutations(acknowledged);
        }
        let pass = {
            let activity = runtime.inner.activity.lock().await;
            ReconciliationPass {
                epoch: activity.reconciliation_epoch,
                root_thread_id: "provider-root".to_owned(),
                cancellation: activity.reconciliation_pass_cancellation.clone(),
                observed_control_revision: activity.control_revision,
            }
        };
        let capabilities = ActivityCapabilities::structured_full(false);
        runtime
            .emit_reconciliation(
                &pass,
                ReconciliationEmission::Successful {
                    capabilities: capabilities.clone(),
                    mutations: vec![
                        ProviderActivityMutation::SetScope {
                            capabilities: capabilities.clone(),
                            observation_state: ActivityObservationState::Live,
                        },
                        ProviderActivityMutation::SetSectionHealth {
                            section: ActivitySection::BackgroundTasks,
                            health: ActivitySectionHealth::live(),
                        },
                    ],
                },
            )
            .await;

        let events = drain_runtime_events(&runtime).await;
        assert!(
            !events.is_empty(),
            "saturation must publish reconciliation data"
        );
        assert!(
            events
                .iter()
                .all(|event| event.activity.len() <= RECONCILIATION_MUTATION_LIMIT),
            "every published batch must stay within the repository limit"
        );

        let database = Database::open_in_memory().await.expect("activity database");
        database
            .call(|connection| {
                run_migrations(connection, None)?;
                Ok(())
            })
            .await
            .expect("activity migrations");
        let projection = ActivityProjection::new(ActivityRepository::new(database));
        let scope = ActivityScopeSeed::thread(
            "scope:codex:saturation",
            "fixture-thread",
            PROVIDER,
            Some(PROVIDER),
            capabilities,
        )
        .expect("valid activity scope");
        projection
            .ensure_scope(scope.clone())
            .await
            .expect("activity scope");
        for event in &events {
            projection
                .apply(
                    &scope.scope_id,
                    event
                        .native_event_id
                        .clone()
                        .expect("reconciliation event key"),
                    event.activity.clone(),
                    event.created_at.clone(),
                )
                .await
                .expect("every published batch must be repository-valid");
        }

        let snapshot = projection
            .snapshot(&ActivityScopeRef::Thread {
                thread_id: "fixture-thread".to_owned(),
            })
            .await
            .expect("projected activity snapshot");
        assert_eq!(snapshot.counts.subagents.active, 255);
        for (actor_id, expected_parent) in [(parent_id, None), (child_id, Some(parent_id))] {
            let detail = projection
                .list_detail(
                    &scope.scope,
                    &scope.scope_id,
                    ActivityRecordKind::Actor,
                    actor_id,
                    None,
                    1,
                )
                .await
                .expect("acknowledged actor must be retained");
            let ActivityRecordSummary::Actor(actor) = detail.record else {
                panic!("actor detail returned a work item");
            };
            assert_eq!(actor.parent_actor_id.as_deref(), expected_parent);
        }
        assert!(
            runtime
                .inner
                .activity
                .lock()
                .await
                .pending_reconciliation_mutations
                .is_empty(),
            "successful publication must acknowledge every staged mutation"
        );
    }

    #[tokio::test]
    async fn saturated_pending_reconciliation_orders_each_retained_reparent_state() {
        let (connection, incoming, _peer_stdout, _peer_stdin, _peer_stderr) =
            runtime_test_connection();
        let runtime = CodexSessionRuntime::new(reconciliation_test_options(), connection, incoming);
        configure_reconciliation_test_runtime(&runtime).await;

        let parent_one = "codex:thread:reparent-p1";
        let child = "codex:thread:reparent-c";
        let parent_two = "codex:thread:reparent-p2";
        let grandparent = "codex:thread:reparent-d";
        let mut acknowledged = vec![
            ProviderActivityMutation::upsert_actor(parent_one, None, "Parent one", "running")
                .expect("valid first parent state"),
            ProviderActivityMutation::upsert_actor(
                child,
                Some(parent_one),
                "Reparented child",
                "running",
            )
            .expect("valid first child state"),
            ProviderActivityMutation::upsert_actor(parent_two, None, "Parent two", "running")
                .expect("valid second parent"),
            ProviderActivityMutation::upsert_actor(
                child,
                Some(parent_two),
                "Reparented child",
                "waiting",
            )
            .expect("valid second child state"),
            ProviderActivityMutation::upsert_actor(grandparent, None, "Grandparent", "running")
                .expect("valid grandparent"),
            ProviderActivityMutation::upsert_actor(
                parent_one,
                Some(grandparent),
                "Parent one",
                "waiting",
            )
            .expect("valid reparented first parent"),
        ];
        acknowledged.extend((0..249).map(|index| {
            ProviderActivityMutation::upsert_actor(
                format!("codex:thread:reparent-filler-{index:03}"),
                None,
                format!("Reparent filler {index:03}"),
                "running",
            )
            .expect("valid filler actor")
        }));
        {
            let mut activity = runtime.inner.activity.lock().await;
            activity.stage_reconciliation_mutations(acknowledged);
        }
        let pass = {
            let activity = runtime.inner.activity.lock().await;
            ReconciliationPass {
                epoch: activity.reconciliation_epoch,
                root_thread_id: "provider-root".to_owned(),
                cancellation: activity.reconciliation_pass_cancellation.clone(),
                observed_control_revision: activity.control_revision,
            }
        };
        let capabilities = ActivityCapabilities::structured_full(false);
        runtime
            .emit_reconciliation(
                &pass,
                ReconciliationEmission::Successful {
                    capabilities: capabilities.clone(),
                    mutations: vec![
                        ProviderActivityMutation::SetScope {
                            capabilities: capabilities.clone(),
                            observation_state: ActivityObservationState::Live,
                        },
                        ProviderActivityMutation::SetSectionHealth {
                            section: ActivitySection::BackgroundTasks,
                            health: ActivitySectionHealth::live(),
                        },
                    ],
                },
            )
            .await;

        let events = drain_runtime_events(&runtime).await;
        assert_eq!(events.len(), 2, "saturation must exercise continuation");
        assert!(
            events
                .iter()
                .all(|event| event.activity.len() <= RECONCILIATION_MUTATION_LIMIT)
        );
        let retained_parents = |actor_id: &str| {
            events
                .iter()
                .flat_map(|event| event.activity.iter())
                .filter_map(|mutation| match mutation {
                    ProviderActivityMutation::UpsertActor(actor) if actor.id == actor_id => {
                        Some(actor.parent_actor_id.as_deref())
                    }
                    _ => None,
                })
                .collect::<Vec<_>>()
        };
        assert_eq!(
            retained_parents(child),
            [Some(parent_one), Some(parent_two)]
        );
        assert_eq!(retained_parents(parent_one), [None, Some(grandparent)]);

        let database = Database::open_in_memory().await.expect("activity database");
        database
            .call(|connection| {
                run_migrations(connection, None)?;
                Ok(())
            })
            .await
            .expect("activity migrations");
        let projection = ActivityProjection::new(ActivityRepository::new(database));
        let scope = ActivityScopeSeed::thread(
            "scope:codex:reparent",
            "fixture-thread",
            PROVIDER,
            Some(PROVIDER),
            capabilities,
        )
        .expect("valid activity scope");
        projection
            .ensure_scope(scope.clone())
            .await
            .expect("activity scope");
        for event in &events {
            projection
                .apply(
                    &scope.scope_id,
                    event
                        .native_event_id
                        .clone()
                        .expect("reconciliation event key"),
                    event.activity.clone(),
                    event.created_at.clone(),
                )
                .await
                .expect("every retained reparent state must be repository-valid");
        }

        let snapshot = projection
            .snapshot(&scope.scope)
            .await
            .expect("projected activity snapshot");
        assert_eq!(snapshot.counts.subagents.active, 253);
        for (actor_id, expected_parent) in
            [(child, Some(parent_two)), (parent_one, Some(grandparent))]
        {
            let detail = projection
                .list_detail(
                    &scope.scope,
                    &scope.scope_id,
                    ActivityRecordKind::Actor,
                    actor_id,
                    None,
                    1,
                )
                .await
                .expect("reparented actor detail");
            let ActivityRecordSummary::Actor(actor) = detail.record else {
                panic!("actor detail returned a work item");
            };
            assert_eq!(actor.parent_actor_id.as_deref(), expected_parent);
        }
    }

    #[tokio::test]
    async fn cyclic_pending_reconciliation_warns_without_acknowledging_staged_states() {
        let (connection, incoming, _peer_stdout, _peer_stdin, _peer_stderr) =
            runtime_test_connection();
        let runtime = CodexSessionRuntime::new(reconciliation_test_options(), connection, incoming);
        configure_reconciliation_test_runtime(&runtime).await;
        let capabilities = ActivityCapabilities::structured_full(false);
        let database = Database::open_in_memory().await.expect("activity database");
        database
            .call(|connection| {
                run_migrations(connection, None)?;
                Ok(())
            })
            .await
            .expect("activity migrations");
        let projection = ActivityProjection::new(ActivityRepository::new(database));
        let scope = ActivityScopeSeed::thread(
            "scope:codex:cycle",
            "fixture-thread",
            PROVIDER,
            Some(PROVIDER),
            capabilities.clone(),
        )
        .expect("valid activity scope");
        projection
            .ensure_scope(scope.clone())
            .await
            .expect("activity scope");
        let snapshot_before = projection
            .snapshot(&scope.scope)
            .await
            .expect("activity snapshot before cyclic reconciliation");
        {
            let mut activity = runtime.inner.activity.lock().await;
            activity.stage_reconciliation_mutations([
                ProviderActivityMutation::upsert_actor(
                    "codex:thread:cycle-a",
                    None,
                    "Cycle A",
                    "running",
                )
                .expect("valid initial actor"),
                ProviderActivityMutation::upsert_actor(
                    "codex:thread:cycle-b",
                    Some("codex:thread:cycle-a"),
                    "Cycle B",
                    "running",
                )
                .expect("valid child actor"),
                ProviderActivityMutation::upsert_actor(
                    "codex:thread:cycle-a",
                    Some("codex:thread:cycle-b"),
                    "Cycle A",
                    "waiting",
                )
                .expect("individually valid cyclic reparent"),
            ]);
            assert!(!activity.pending_reconciliation_topology_valid);
        }
        let pass = {
            let activity = runtime.inner.activity.lock().await;
            ReconciliationPass {
                epoch: activity.reconciliation_epoch,
                root_thread_id: "provider-root".to_owned(),
                cancellation: activity.reconciliation_pass_cancellation.clone(),
                observed_control_revision: activity.control_revision,
            }
        };
        runtime
            .emit_reconciliation(
                &pass,
                ReconciliationEmission::Successful {
                    capabilities: capabilities.clone(),
                    mutations: vec![ProviderActivityMutation::SetScope {
                        capabilities,
                        observation_state: ActivityObservationState::Live,
                    }],
                },
            )
            .await;

        let events = drain_runtime_events(&runtime).await;
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].event_type, "runtime.warning");
        assert!(events[0].activity.is_empty());
        let mut applied_activity_batches = 0;
        for event in &events {
            if event.activity.is_empty() {
                continue;
            }
            applied_activity_batches += 1;
            projection
                .apply(
                    &scope.scope_id,
                    event.native_event_id.clone().expect("activity event key"),
                    event.activity.clone(),
                    event.created_at.clone(),
                )
                .await
                .expect("every emitted activity batch must be repository-valid");
        }
        assert_eq!(
            applied_activity_batches, 0,
            "unsafe topology must not emit an activity batch"
        );
        let snapshot_after = projection
            .snapshot(&scope.scope)
            .await
            .expect("activity snapshot after cyclic reconciliation");
        assert_eq!(
            snapshot_after, snapshot_before,
            "warning-only reconciliation must not mutate the repository scope or records"
        );
        assert!(snapshot_after.actors.is_empty());
        assert!(snapshot_after.work_items.is_empty());
        let activity = runtime.inner.activity.lock().await;
        assert_eq!(activity.pending_reconciliation_mutations.len(), 3);
        assert!(!activity.pending_reconciliation_topology_valid);
    }

    #[test]
    fn user_input_normalization_filters_questions_and_flattens_single_answers() {
        assert_eq!(
            normalize_questions(json!([
                {
                    "id":"choice",
                    "header":"Choice",
                    "question":"Pick one",
                    "options":[{"label":"A","description":"First"}]
                },
                {"id":"missing-fields"}
            ])),
            json!([{
                "id":"choice",
                "header":"Choice",
                "question":"Pick one",
                "options":[{"label":"A","description":"First"}],
                "multiSelect":false
            }])
        );
        assert_eq!(normalize_questions(Value::Null), json!([]));
        assert_eq!(
            normalize_user_input_answers(json!({
                "choice":{"answers":["A"]},
                "multiple":{"answers":["A","B"]},
                "missing":{}
            })),
            json!({"choice":"A","multiple":["A","B"],"missing":[]})
        );
        assert_eq!(normalize_user_input_answers(Value::Null), json!({}));
    }

    #[test]
    fn token_usage_normalization_separates_active_and_lifetime_totals() {
        let params = json!({
            "threadId": "root-1",
            "turnId": "turn-1",
            "tokenUsage": {
                "last": {
                    "inputTokens": 1_000,
                    "cachedInputTokens": 500,
                    "outputTokens": 50,
                    "reasoningOutputTokens": 25,
                    "totalTokens": 1_075
                },
                "total": {
                    "inputTokens": 9_000,
                    "cachedInputTokens": 5_000,
                    "outputTokens": 800,
                    "reasoningOutputTokens": 400,
                    "totalTokens": 10_200
                },
                "modelContextWindow": 258_400
            }
        });

        let (turn_id, payload) =
            normalize_token_usage_notification(&params, "root-1").expect("valid root usage");
        assert_eq!(turn_id.as_deref(), Some("turn-1"));
        assert_eq!(
            payload,
            json!({
                "usage": {
                    "usedTokens": 1_075,
                    "totalProcessedTokens": 10_200,
                    "maxTokens": 258_400,
                    "inputTokens": 1_000,
                    "cachedInputTokens": 500,
                    "outputTokens": 50,
                    "reasoningOutputTokens": 25,
                    "lastUsedTokens": 1_075,
                    "lastInputTokens": 1_000,
                    "lastCachedInputTokens": 500,
                    "lastOutputTokens": 50,
                    "lastReasoningOutputTokens": 25,
                    "compactsAutomatically": true
                }
            })
        );
    }

    #[test]
    fn token_usage_normalization_rejects_non_root_or_invalid_active_usage() {
        let cases = [
            (
                "child thread",
                json!({
                    "threadId": "child-1",
                    "tokenUsage": { "last": { "totalTokens": 1 } }
                }),
            ),
            (
                "zero active usage",
                json!({
                    "threadId": "root-1",
                    "tokenUsage": { "last": { "totalTokens": 0 } }
                }),
            ),
            (
                "missing active usage",
                json!({
                    "threadId": "root-1",
                    "tokenUsage": { "last": {} }
                }),
            ),
            (
                "negative usage",
                json!({
                    "threadId": "root-1",
                    "tokenUsage": { "last": { "totalTokens": -1 } }
                }),
            ),
        ];

        for (name, params) in cases {
            assert!(
                normalize_token_usage_notification(&params, "root-1").is_none(),
                "{name} must be ignored"
            );
        }
    }

    #[test]
    fn token_usage_normalization_omits_malformed_optional_categories() {
        let params = json!({
            "threadId": "root-1",
            "turnId": "turn-1",
            "tokenUsage": {
                "last": {
                    "totalTokens": 12,
                    "inputTokens": "invalid",
                    "cachedInputTokens": -1,
                    "outputTokens": 0,
                    "reasoningOutputTokens": 2
                },
                "total": { "totalTokens": "invalid" },
                "modelContextWindow": 0
            }
        });

        let (_, payload) =
            normalize_token_usage_notification(&params, "root-1").expect("valid active usage");
        assert_eq!(
            payload,
            json!({
                "usage": {
                    "usedTokens": 12,
                    "outputTokens": 0,
                    "reasoningOutputTokens": 2,
                    "lastUsedTokens": 12,
                    "lastOutputTokens": 0,
                    "lastReasoningOutputTokens": 2,
                    "compactsAutomatically": true
                }
            })
        );
    }

    #[tokio::test]
    async fn respond_to_user_input_with_disposition_wraps_partial_and_skipped_answers() {
        let (connection, incoming, mut server_write, server_read, _peer_stderr) =
            runtime_test_connection();
        let runtime = CodexSessionRuntime::new(reconciliation_test_options(), connection, incoming);
        let mut reader = BufReader::new(server_read);

        // 1. Partial submit wraps answered q1 and empty [] for skipped q2.
        write_runtime_test_json(
            &mut server_write,
            json!({
                "jsonrpc": "2.0",
                "id": 701,
                "method": "item/tool/requestUserInput",
                "params": {
                    "turnId": "turn-1",
                    "questions": [
                        { "id": "q1", "header": "Scope", "question": "Which scope?", "options": [{ "label": "Workspace", "description": "Repo" }] },
                        { "id": "q2", "header": "Notes", "question": "Any notes?", "options": [] }
                    ]
                }
            }),
        )
        .await;
        let requested = tokio::time::timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("requested timeout")
            .expect("requested");
        assert_eq!(requested.event_type, "user-input.requested");
        let req_id = requested.request_id.expect("request id");
        runtime
            .respond_to_user_input_with_disposition(
                &req_id,
                json!({ "q1": "Workspace" }),
                crate::provider::UserInputResponseDisposition::Answered,
            )
            .await
            .expect("partial respond");
        let wire = read_runtime_test_json(&mut reader).await;
        assert_eq!(
            wire["result"]["answers"],
            json!({
                "q1": { "answers": ["Workspace"] },
                "q2": { "answers": [] }
            })
        );
        let resolved = tokio::time::timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("resolved timeout")
            .expect("resolved");
        assert_eq!(resolved.event_type, "user-input.resolved");
        assert_eq!(resolved.payload["disposition"], json!("answered"));
        assert_eq!(
            resolved.payload["questions"].as_array().map(Vec::len),
            Some(2)
        );

        // 2. Skip-all sends empty [] for both questions and records disposition "skipped".
        write_runtime_test_json(
            &mut server_write,
            json!({
                "jsonrpc": "2.0",
                "id": 702,
                "method": "item/tool/requestUserInput",
                "params": {
                    "turnId": "turn-1",
                    "questions": [
                        { "id": "q1", "header": "Scope", "question": "Which scope?", "options": [{ "label": "Workspace", "description": "Repo" }] },
                        { "id": "q2", "header": "Notes", "question": "Any notes?", "options": [] }
                    ]
                }
            }),
        )
        .await;
        let requested2 = tokio::time::timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("requested2 timeout")
            .expect("requested2");
        let req_id_2 = requested2.request_id.expect("request id 2");
        runtime
            .respond_to_user_input_with_disposition(
                &req_id_2,
                json!({}),
                crate::provider::UserInputResponseDisposition::Skipped,
            )
            .await
            .expect("skip respond");
        let wire2 = read_runtime_test_json(&mut reader).await;
        assert_eq!(
            wire2["result"]["answers"],
            json!({
                "q1": { "answers": [] },
                "q2": { "answers": [] }
            })
        );
        let resolved2 = tokio::time::timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("resolved2 timeout")
            .expect("resolved2");
        assert_eq!(resolved2.payload["disposition"], json!("skipped"));
        assert_eq!(resolved2.payload["answers"], json!({}));
    }

    #[tokio::test]
    async fn non_blocking_user_input_propagates_flag_and_expires_on_server_resolved_or_turn_complete()
     {
        let (connection, incoming, mut server_write, server_read, _peer_stderr) =
            runtime_test_connection();
        let runtime = CodexSessionRuntime::new(reconciliation_test_options(), connection, incoming);
        let mut reader = BufReader::new(server_read);

        // Register root thread id so thread-scoped notifications pass the root filter.
        write_runtime_test_json(
            &mut server_write,
            json!({
                "jsonrpc": "2.0",
                "method": "thread/started",
                "params": { "thread": { "id": "codex-root-1" } }
            }),
        )
        .await;
        write_runtime_test_json(
            &mut server_write,
            json!({
                "jsonrpc": "2.0",
                "method": "turn/started",
                "params": { "threadId": "codex-root-1", "turn": { "id": "turn-async-1" } }
            }),
        )
        .await;
        let started = tokio::time::timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("turn started timeout")
            .expect("turn started");
        assert_eq!(started.event_type, "turn.started");

        // 1. Non-blocking RPC request WITHOUT `autoResolutionMs` stays blocking (Codex's tool
        // handler still awaits a client JSON-RPC reply on `wire_id`).
        write_runtime_test_json(
            &mut server_write,
            json!({
                "jsonrpc": "2.0",
                "id": 801,
                "method": "item/tool/requestUserInput",
                "params": {
                    "threadId": "codex-root-1",
                    "turnId": "turn-async-1",
                    "itemId": "item-1",
                    "isBlocking": false,
                    "autoResolutionMs": null,
                    "questions": [
                        { "id": "q1", "header": "Style", "question": "Prefer tabs or spaces?", "options": [{ "label": "Spaces", "description": "2 spaces" }] }
                    ]
                }
            }),
        )
        .await;
        let requested = tokio::time::timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("requested timeout")
            .expect("requested");
        assert_eq!(requested.event_type, "user-input.requested");
        assert_eq!(requested.payload.get("isBlocking"), None);
        let req_id_1 = requested.request_id.expect("request id 1");

        runtime
            .respond_to_user_input_with_disposition(
                &req_id_1,
                json!({ "q1": "Spaces" }),
                crate::provider::UserInputResponseDisposition::Answered,
            )
            .await
            .expect("answer succeeds");
        // Drain any background reconciliation request (e.g. `thread/read`) before reading the reply.
        let wire = loop {
            let frame = read_runtime_test_json(&mut reader).await;
            if frame.get("method").is_none() {
                break frame;
            }
        };
        assert_eq!(wire["id"], json!(801));
        assert_eq!(
            wire["result"]["answers"],
            json!({ "q1": { "answers": ["Spaces"] } })
        );
        let resolved = tokio::time::timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("resolved timeout")
            .expect("resolved");
        assert_eq!(resolved.event_type, "user-input.resolved");
        assert_eq!(resolved.payload["disposition"], json!("answered"));

        // 2. Non-blocking RPC request WITH `autoResolutionMs` emits `isBlocking: false` and
        // expires on `serverRequest/resolved` when Codex settles it first.
        write_runtime_test_json(
            &mut server_write,
            json!({
                "jsonrpc": "2.0",
                "id": "req-802",
                "method": "item/tool/requestUserInput",
                "params": {
                    "threadId": "codex-root-1",
                    "turnId": "turn-async-1",
                    "itemId": "item-2",
                    "isBlocking": false,
                    "autoResolutionMs": 5000,
                    "questions": [
                        { "id": "q2", "header": "Hint", "question": "Any extra hint?", "options": [] }
                    ]
                }
            }),
        )
        .await;
        let requested_2 = tokio::time::timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("requested 2 timeout")
            .expect("requested 2");
        assert_eq!(requested_2.event_type, "user-input.requested");
        assert_eq!(requested_2.payload["isBlocking"], json!(false));
        let req_id_2 = requested_2.request_id.expect("request id 2");

        write_runtime_test_json(
            &mut server_write,
            json!({
                "jsonrpc": "2.0",
                "method": "serverRequest/resolved",
                "params": {
                    "threadId": "codex-root-1",
                    "requestId": "req-802"
                }
            }),
        )
        .await;
        let expired_2 = tokio::time::timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("expired 2 timeout")
            .expect("expired 2");
        assert_eq!(expired_2.event_type, "user-input.expired");
        assert_eq!(expired_2.request_id.as_deref(), Some(req_id_2.as_str()));
        assert_eq!(
            expired_2.payload["reason"],
            json!("server_request_resolved")
        );

        // Answering after serverRequest/resolved fails cleanly as not found.
        let err = runtime
            .respond_to_user_input_with_disposition(
                &req_id_2,
                json!({ "q2": "Too late" }),
                crate::provider::UserInputResponseDisposition::Answered,
            )
            .await
            .expect_err("stale request must fail");
        assert!(matches!(err, RuntimeError::PendingRequestNotFound { .. }));

        // 3. Bounded `autoResolutionMs` auto-releases Codex on the wire if left unanswered.
        write_runtime_test_json(
            &mut server_write,
            json!({
                "jsonrpc": "2.0",
                "id": 804,
                "method": "item/tool/requestUserInput",
                "params": {
                    "threadId": "codex-root-1",
                    "turnId": "turn-async-1",
                    "itemId": "item-auto",
                    "isBlocking": false,
                    "autoResolutionMs": 30,
                    "questions": [
                        { "id": "q4", "header": "Auto", "question": "Optional preference?", "options": [] }
                    ]
                }
            }),
        )
        .await;
        let requested_4 = tokio::time::timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("requested 4 timeout")
            .expect("requested 4");
        assert_eq!(requested_4.payload["isBlocking"], json!(false));
        let req_id_4 = requested_4.request_id.expect("request id 4");
        let auto_wire = loop {
            let frame = read_runtime_test_json(&mut reader).await;
            if frame.get("method").is_none() {
                break frame;
            }
        };
        assert_eq!(auto_wire["id"], json!(804));
        assert_eq!(
            auto_wire["result"]["answers"],
            json!({ "q4": { "answers": [] } })
        );
        let expired_4 = tokio::time::timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("expired 4 timeout")
            .expect("expired 4");
        assert_eq!(expired_4.event_type, "user-input.expired");
        assert_eq!(expired_4.request_id.as_deref(), Some(req_id_4.as_str()));
        assert_eq!(expired_4.payload["reason"], json!("auto_resolved"));

        // 4. Genuine async `agentMessage` (`delivery: "async"`, `questions`) opens a non-blocking
        // card whose answer steers the active turn via `turn/steer`.
        write_runtime_test_json(
            &mut server_write,
            json!({
                "jsonrpc": "2.0",
                "method": "item/completed",
                "params": {
                    "threadId": "codex-root-1",
                    "turnId": "turn-async-1",
                    "item": {
                        "type": "agentMessage",
                        "id": "msg-async-1",
                        "text": "Quick question while I work",
                        "delivery": "async",
                        "questions": [
                            { "title": "Target branch?", "options": ["main", "develop"] }
                        ]
                    }
                }
            }),
        )
        .await;
        let completed_msg = tokio::time::timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("assistant completed timeout")
            .expect("assistant completed");
        assert_eq!(completed_msg.event_type, "message.assistant.completed");
        let async_requested = tokio::time::timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("async requested timeout")
            .expect("async requested");
        assert_eq!(async_requested.event_type, "user-input.requested");
        assert_eq!(async_requested.payload["isBlocking"], json!(false));
        assert_eq!(
            async_requested.payload["questions"][0]["options"][0]["description"],
            json!("main")
        );
        let async_req_id = async_requested.request_id.expect("async req id");

        let runtime_for_answer = runtime.clone();
        let async_req_id_clone = async_req_id.clone();
        let answer_task = tokio::spawn(async move {
            runtime_for_answer
                .respond_to_user_input_with_disposition(
                    &async_req_id_clone,
                    json!({ "async-q-1": "main" }),
                    crate::provider::UserInputResponseDisposition::Answered,
                )
                .await
        });
        let steer_frame = loop {
            let frame = read_runtime_test_json(&mut reader).await;
            if frame.get("method").and_then(Value::as_str) == Some("turn/steer") {
                break frame;
            }
        };
        assert_eq!(
            steer_frame["params"]["expectedTurnId"],
            json!("turn-async-1")
        );
        write_runtime_test_json(
            &mut server_write,
            json!({
                "jsonrpc": "2.0",
                "id": steer_frame["id"],
                "result": { "turnId": "turn-async-1" }
            }),
        )
        .await;
        answer_task
            .await
            .expect("join")
            .expect("answering async agentMessage steers active turn");
        let async_resolved = tokio::time::timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("async resolved timeout")
            .expect("async resolved");
        assert_eq!(async_resolved.event_type, "user-input.resolved");
        assert_eq!(
            async_resolved.request_id.as_deref(),
            Some(async_req_id.as_str())
        );

        // 5. Unanswered non-blocking async question stays open across a normal `turn/completed`
        // (Codex finishes its turn right after `request_user_input_async`), and answering it after
        // completion starts a follow-up `turn/start` with the user's responses.
        write_runtime_test_json(
            &mut server_write,
            json!({
                "jsonrpc": "2.0",
                "method": "item/completed",
                "params": {
                    "threadId": "codex-root-1",
                    "turnId": "turn-async-1",
                    "item": {
                        "type": "agentMessage",
                        "id": "msg-async-2",
                        "text": "One more optional question",
                        "delivery": "async",
                        "questions": [
                            { "title": "Want docs too?", "options": ["Yes", "No"] }
                        ]
                    }
                }
            }),
        )
        .await;
        let _ = tokio::time::timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("assistant completed 2");
        let requested_3 = tokio::time::timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("requested 3 timeout")
            .expect("requested 3");
        let req_id_3 = requested_3.request_id.expect("request id 3");

        write_runtime_test_json(
            &mut server_write,
            json!({
                "jsonrpc": "2.0",
                "method": "turn/completed",
                "params": {
                    "threadId": "codex-root-1",
                    "turn": { "id": "turn-async-1", "status": "completed" }
                }
            }),
        )
        .await;
        let completed = tokio::time::timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("turn completed timeout")
            .expect("turn completed");
        assert_eq!(completed.event_type, "turn.completed");
        assert_eq!(completed.payload["state"], json!("completed"));

        // Answering the still-open async question after `turn/completed` sends `turn/start`.
        let post_turn_answer_handle = tokio::spawn({
            let runtime = runtime.clone();
            let req_id_3 = req_id_3.clone();
            async move {
                runtime
                    .respond_to_user_input_with_disposition(
                        &req_id_3,
                        json!({ "async-q-1": "Yes" }),
                        crate::provider::UserInputResponseDisposition::Answered,
                    )
                    .await
            }
        });
        let follow_up_start = tokio::time::timeout(Duration::from_secs(2), async {
            read_runtime_test_json(&mut reader).await
        })
        .await
        .expect("follow-up turn/start timeout");
        assert_eq!(follow_up_start["method"], json!("turn/start"));
        assert!(
            follow_up_start["params"]["input"][0]["text"]
                .as_str()
                .is_some_and(|text| text.contains("Want docs too?") && text.contains("Yes"))
        );
        write_runtime_test_json(
            &mut server_write,
            json!({
                "jsonrpc": "2.0",
                "id": follow_up_start["id"],
                "result": { "turn": { "id": "turn-async-2", "status": "inProgress" } }
            }),
        )
        .await;
        post_turn_answer_handle
            .await
            .expect("post-turn answer join")
            .expect("answering async question after turn completion starts follow-up turn");
        let resolved_3 = tokio::time::timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("resolved 3 timeout")
            .expect("resolved 3");
        assert_eq!(resolved_3.event_type, "user-input.resolved");
        assert_eq!(resolved_3.request_id.as_deref(), Some(req_id_3.as_str()));

        // 6. An unanswered async question expires when superseded by a new user turn (`send_turn`).
        write_runtime_test_json(
            &mut server_write,
            json!({
                "jsonrpc": "2.0",
                "method": "item/completed",
                "params": {
                    "threadId": "codex-root-1",
                    "turnId": "turn-async-2",
                    "item": {
                        "type": "agentMessage",
                        "id": "msg-async-3",
                        "text": "Superseded question",
                        "delivery": "async",
                        "questions": [
                            { "title": "Skip me?", "options": null }
                        ]
                    }
                }
            }),
        )
        .await;
        let _ = tokio::time::timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("assistant completed 3");
        let requested_4 = tokio::time::timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("requested 4 timeout")
            .expect("requested 4");
        let req_id_4 = requested_4.request_id.expect("request id 4");
        write_runtime_test_json(
            &mut server_write,
            json!({
                "jsonrpc": "2.0",
                "method": "turn/completed",
                "params": {
                    "threadId": "codex-root-1",
                    "turn": { "id": "turn-async-2", "status": "completed" }
                }
            }),
        )
        .await;
        let _ = tokio::time::timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("turn completed 2");

        let new_turn_handle = tokio::spawn({
            let runtime = runtime.clone();
            async move {
                runtime
                    .send_turn(Some("Fresh prompt".to_owned()), Vec::new(), None, None)
                    .await
            }
        });
        let fresh_start = tokio::time::timeout(Duration::from_secs(2), async {
            read_runtime_test_json(&mut reader).await
        })
        .await
        .expect("fresh turn/start timeout");
        assert_eq!(fresh_start["method"], json!("turn/start"));
        write_runtime_test_json(
            &mut server_write,
            json!({
                "jsonrpc": "2.0",
                "id": fresh_start["id"],
                "result": { "turn": { "id": "turn-async-3", "status": "inProgress" } }
            }),
        )
        .await;
        new_turn_handle
            .await
            .expect("new turn join")
            .expect("fresh turn ok");
        let expired_4 = tokio::time::timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("expired 4 timeout")
            .expect("expired 4");
        assert_eq!(expired_4.event_type, "user-input.expired");
        assert_eq!(expired_4.request_id.as_deref(), Some(req_id_4.as_str()));
        assert_eq!(expired_4.payload["reason"], json!("superseded"));
    }

    #[tokio::test]
    async fn server_request_resolved_is_scoped_to_current_connection_across_reconnect() {
        let (connection_a, _protocol_a, _stdout_a, _stdin_a, _stderr_a) = runtime_test_connection();
        let (sender_a, incoming_a) = mpsc::unbounded_channel();
        let runtime =
            CodexSessionRuntime::new(reconciliation_test_options(), connection_a, incoming_a);

        // Open wire ID 1 on connection A.
        sender_a
            .send(IncomingEvent::Request {
                correlation_id: "1".to_owned(),
                wire_id: json!(1),
                method: "item/tool/requestUserInput".to_owned(),
                params: json!({
                    "turnId": "turn-a",
                    "questions": [{ "id": "q1", "header": "A", "question": "Old?", "options": [] }]
                }),
            })
            .expect("send req A");
        let first = runtime.next_event().await.expect("first ask");
        assert_eq!(first.event_type, "user-input.requested");

        // Reconnect with connection B and open wire ID 1 again.
        let (connection_b, _protocol_b, _stdout_b, _stdin_b, _stderr_b) = runtime_test_connection();
        let (sender_b, incoming_b) = mpsc::unbounded_channel();
        if let Some(previous) = runtime.attach_incoming(connection_b, incoming_b) {
            let _ = previous.await;
        }
        sender_b
            .send(IncomingEvent::Request {
                correlation_id: "1".to_owned(),
                wire_id: json!(1),
                method: "item/tool/requestUserInput".to_owned(),
                params: json!({
                    "turnId": "turn-b",
                    "questions": [{ "id": "q1", "header": "B", "question": "New?", "options": [] }]
                }),
            })
            .expect("send req B");
        let second = runtime.next_event().await.expect("second ask");
        assert_eq!(second.event_type, "user-input.requested");
        let second_id = second.request_id.expect("second request id");
        assert_ne!(first.request_id.as_deref(), Some(second_id.as_str()));

        // `serverRequest/resolved` for wire ID 1 on connection B settles ONLY connection B's entry.
        sender_b
            .send(IncomingEvent::Notification {
                method: "serverRequest/resolved".to_owned(),
                params: json!({ "requestId": 1 }),
                emitted_at_ms: 1,
            })
            .expect("send resolved B");
        let expired = runtime.next_event().await.expect("expired B");
        assert_eq!(expired.event_type, "user-input.expired");
        assert_eq!(expired.request_id.as_deref(), Some(second_id.as_str()));
    }

    #[tokio::test]
    async fn async_followup_guard_runs_on_steer_turn_ended_and_preserves_pending_on_refusal() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let (connection, incoming, mut server_write, server_read, _stderr) =
            runtime_test_connection();
        let runtime = CodexSessionRuntime::new(reconciliation_test_options(), connection, incoming);
        let mut reader = BufReader::new(server_read);

        write_runtime_test_json(
            &mut server_write,
            json!({
                "jsonrpc": "2.0",
                "method": "thread/started",
                "params": { "thread": { "id": "codex-thread-guard" } }
            }),
        )
        .await;
        write_runtime_test_json(
            &mut server_write,
            json!({
                "jsonrpc": "2.0",
                "method": "turn/started",
                "params": { "threadId": "codex-thread-guard", "turn": { "id": "turn-ending" } }
            }),
        )
        .await;
        let started = tokio::time::timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("turn started timeout")
            .expect("turn started");
        assert_eq!(started.event_type, "turn.started");

        write_runtime_test_json(
            &mut server_write,
            json!({
                "jsonrpc": "2.0",
                "method": "item/completed",
                "params": {
                    "threadId": "codex-thread-guard",
                    "turnId": "turn-ending",
                    "item": {
                        "id": "msg-guard-1",
                        "type": "agentMessage",
                        "delivery": "async",
                        "text": "Pick one",
                        "questions": [
                            { "title": "Roast?", "options": ["Light", "Dark"] }
                        ]
                    }
                }
            }),
        )
        .await;
        let _completed_msg = tokio::time::timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("assistant msg timeout")
            .expect("assistant msg");
        let requested = tokio::time::timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("requested timeout")
            .expect("requested event");
        assert_eq!(requested.event_type, "user-input.requested");
        let req_id = requested.request_id.expect("request id");

        let guard_calls = Arc::new(AtomicUsize::new(0));
        let refuse_guard: FollowupTurnGuardFn = {
            let guard_calls = guard_calls.clone();
            Arc::new(move || {
                guard_calls.fetch_add(1, Ordering::SeqCst);
                Box::pin(async { Err("checkpoint capture still pending".to_owned()) })
            })
        };

        // First attempt: `turn/steer` reports that the turn just ended, so Codex invokes the
        // follow-up guard before calling `turn/start`. The guard refuses, so `turn/start` is NOT
        // sent and the pending card stays open for retry.
        let runtime_first = runtime.clone();
        let req_id_first = req_id.clone();
        let first_handle = tokio::spawn(async move {
            runtime_first
                .respond_to_user_input_with_disposition_and_guard(
                    &req_id_first,
                    json!({ "async-q-1": "Light" }),
                    crate::provider::UserInputResponseDisposition::Answered,
                    Some(refuse_guard),
                )
                .await
        });
        let steer_msg = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let frame = read_runtime_test_json(&mut reader).await;
                if frame["method"] == "turn/steer" {
                    break frame;
                }
            }
        })
        .await
        .expect("turn/steer timeout");
        assert_eq!(steer_msg["method"], "turn/steer");
        write_runtime_test_json(
            &mut server_write,
            json!({
                "jsonrpc": "2.0",
                "id": steer_msg["id"],
                "error": { "code": -32000, "message": "no active turn to steer" }
            }),
        )
        .await;
        let first_err = first_handle
            .await
            .expect("first join")
            .expect_err("guard refusal should fail delivery");
        assert!(
            first_err
                .to_string()
                .contains("checkpoint capture still pending"),
            "unexpected error: {first_err}"
        );
        assert_eq!(guard_calls.load(Ordering::SeqCst), 1);
        assert!(
            runtime.has_pending_requests().await,
            "pending request must remain open after guard refusal"
        );

        // Retry after guard clears: `turn/start` proceeds and settles the card cleanly.
        write_runtime_test_json(
            &mut server_write,
            json!({
                "jsonrpc": "2.0",
                "method": "turn/completed",
                "params": {
                    "threadId": "codex-thread-guard",
                    "turn": { "id": "turn-ending", "status": "completed" }
                }
            }),
        )
        .await;
        let _turn_done = tokio::time::timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("turn completed timeout")
            .expect("turn completed");
        let allow_guard: FollowupTurnGuardFn = {
            let guard_calls = guard_calls.clone();
            Arc::new(move || {
                guard_calls.fetch_add(1, Ordering::SeqCst);
                Box::pin(async { Ok(Box::new(()) as FollowupTurnGuardHandle) })
            })
        };
        let runtime_retry = runtime.clone();
        let req_id_retry = req_id.clone();
        let retry_handle = tokio::spawn(async move {
            runtime_retry
                .respond_to_user_input_with_disposition_and_guard(
                    &req_id_retry,
                    json!({ "async-q-1": "Light" }),
                    crate::provider::UserInputResponseDisposition::Skipped,
                    Some(allow_guard),
                )
                .await
        });
        let start_msg = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let frame = read_runtime_test_json(&mut reader).await;
                if frame["method"] == "turn/start" {
                    break frame;
                }
            }
        })
        .await
        .expect("turn/start timeout");
        assert_eq!(start_msg["method"], "turn/start");
        write_runtime_test_json(
            &mut server_write,
            json!({
                "jsonrpc": "2.0",
                "id": start_msg["id"],
                "result": { "turn": { "id": "turn-followup-1", "status": "inProgress" } }
            }),
        )
        .await;
        retry_handle
            .await
            .expect("retry join")
            .expect("retry succeeds once guard admits");
        assert_eq!(guard_calls.load(Ordering::SeqCst), 2);
        assert!(!runtime.has_pending_requests().await);
    }

    #[tokio::test]
    async fn interrupt_without_root_turn_declines_child_wire_request_and_clears_async_question() {
        let (connection, incoming, mut server_write, server_read, _stderr) =
            runtime_test_connection();
        let runtime = CodexSessionRuntime::new(reconciliation_test_options(), connection, incoming);
        let mut reader = BufReader::new(server_read);

        write_runtime_test_json(
            &mut server_write,
            json!({
                "jsonrpc": "2.0",
                "method": "thread/started",
                "params": { "thread": { "id": "codex-root-stop" } }
            }),
        )
        .await;
        write_runtime_test_json(
            &mut server_write,
            json!({
                "jsonrpc": "2.0",
                "method": "turn/started",
                "params": { "threadId": "codex-root-stop", "turn": { "id": "turn-root-1" } }
            }),
        )
        .await;
        let _started = tokio::time::timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("turn started timeout")
            .expect("turn started");

        // Open an AsyncQuestion on the root turn, then complete the root turn (which preserves it).
        write_runtime_test_json(
            &mut server_write,
            json!({
                "jsonrpc": "2.0",
                "method": "item/completed",
                "params": {
                    "threadId": "codex-root-stop",
                    "turnId": "turn-root-1",
                    "item": {
                        "id": "msg-async-1",
                        "type": "agentMessage",
                        "delivery": "async",
                        "text": "Pick one",
                        "questions": [{ "title": "Mode?", "options": ["Fast", "Safe"] }]
                    }
                }
            }),
        )
        .await;
        let _msg = tokio::time::timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("msg timeout")
            .expect("msg");
        let async_q = tokio::time::timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("async q timeout")
            .expect("async q");
        assert_eq!(async_q.event_type, "user-input.requested");

        write_runtime_test_json(
            &mut server_write,
            json!({
                "jsonrpc": "2.0",
                "method": "turn/completed",
                "params": {
                    "threadId": "codex-root-stop",
                    "turn": { "id": "turn-root-1", "status": "completed" }
                }
            }),
        )
        .await;
        let _done = tokio::time::timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("turn completed timeout")
            .expect("turn completed");
        assert!(runtime.has_pending_requests().await);

        // A child subagent asks for command approval after the root turn completed (`active_turn_id == None`).
        write_runtime_test_json(
            &mut server_write,
            json!({
                "jsonrpc": "2.0",
                "id": 91,
                "method": "item/commandExecution/requestApproval",
                "params": {
                    "threadId": "codex-child-91",
                    "turnId": "turn-child-91",
                    "command": "rm -rf /tmp/demo"
                }
            }),
        )
        .await;
        let child_req = tokio::time::timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("child approval timeout")
            .expect("child approval");
        assert_eq!(child_req.event_type, "request.opened");

        // Explicit root Stop with no turn ID must decline the child request on wire ID 91 AND
        // clear the preserved AsyncQuestion so `has_pending_requests()` becomes false.
        runtime
            .interrupt_turn(None)
            .await
            .expect("interrupt_turn succeeds");
        let wire_reply = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let frame = read_runtime_test_json(&mut reader).await;
                if frame["id"] == 91 {
                    break frame;
                }
            }
        })
        .await
        .expect("child wire decline timeout");
        assert_eq!(wire_reply["id"], 91);
        assert_eq!(wire_reply["result"]["decision"], "decline");
        assert!(
            !runtime.has_pending_requests().await,
            "explicit Stop must drain AsyncQuestion and child approvals so idle suspension is unblocked"
        );
    }

    #[tokio::test]
    async fn approval_resolution_precedes_peer_output_even_while_flush_is_held() {
        use std::{
            pin::Pin,
            sync::atomic::{AtomicBool, Ordering},
            task::{Context, Poll},
        };
        use tokio::io::AsyncWrite;

        struct HoldFlushWriter {
            inner: tokio::io::DuplexStream,
            armed: Arc<AtomicBool>,
            release: Arc<AtomicBool>,
            waker: Arc<StdMutex<Option<std::task::Waker>>>,
        }

        impl AsyncWrite for HoldFlushWriter {
            fn poll_write(
                mut self: Pin<&mut Self>,
                cx: &mut Context<'_>,
                buf: &[u8],
            ) -> Poll<std::io::Result<usize>> {
                Pin::new(&mut self.inner).poll_write(cx, buf)
            }

            fn poll_flush(
                mut self: Pin<&mut Self>,
                cx: &mut Context<'_>,
            ) -> Poll<std::io::Result<()>> {
                if self.armed.load(Ordering::Acquire) && !self.release.load(Ordering::Acquire) {
                    *self
                        .waker
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner) =
                        Some(cx.waker().clone());
                    return Poll::Pending;
                }
                Pin::new(&mut self.inner).poll_flush(cx)
            }

            fn poll_shutdown(
                mut self: Pin<&mut Self>,
                cx: &mut Context<'_>,
            ) -> Poll<std::io::Result<()>> {
                Pin::new(&mut self.inner).poll_shutdown(cx)
            }
        }

        let (stdout_client, mut server_write) = tokio::io::duplex(64 * 1024);
        let (server_read, stdin_client) = tokio::io::duplex(64 * 1024);
        let (stderr_client, _stderr_write) = tokio::io::duplex(1024);
        let arm_flush = Arc::new(AtomicBool::new(false));
        let release_flush = Arc::new(AtomicBool::new(false));
        let flush_waker: Arc<StdMutex<Option<std::task::Waker>>> = Arc::new(StdMutex::new(None));
        let writer = HoldFlushWriter {
            inner: stdin_client,
            armed: Arc::clone(&arm_flush),
            release: Arc::clone(&release_flush),
            waker: Arc::clone(&flush_waker),
        };
        let (connection, incoming) = JsonRpcConnection::spawn(
            stdout_client,
            writer,
            stderr_client,
            ConnectionConfig::default(),
        );
        let runtime = CodexSessionRuntime::new(reconciliation_test_options(), connection, incoming);
        let mut reader = BufReader::new(server_read);

        write_runtime_test_json(
            &mut server_write,
            json!({
                "jsonrpc": "2.0",
                "method": "thread/started",
                "params": { "thread": { "id": "codex-flush-order" } }
            }),
        )
        .await;
        write_runtime_test_json(
            &mut server_write,
            json!({
                "jsonrpc": "2.0",
                "method": "turn/started",
                "params": { "threadId": "codex-flush-order", "turn": { "id": "turn-flush-1" } }
            }),
        )
        .await;
        let _started = tokio::time::timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("turn started timeout")
            .expect("turn started");

        write_runtime_test_json(
            &mut server_write,
            json!({
                "jsonrpc": "2.0",
                "id": 77,
                "method": "item/commandExecution/requestApproval",
                "params": {
                    "threadId": "codex-flush-order",
                    "turnId": "turn-flush-1",
                    "command": "echo hi"
                }
            }),
        )
        .await;
        let opened = tokio::time::timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("opened timeout")
            .expect("opened");
        let req_id = opened.request_id.expect("request id");

        arm_flush.store(true, Ordering::Release);
        let runtime_reply = runtime.clone();
        let req_id_clone = req_id.clone();
        let reply_task = tokio::spawn(async move {
            runtime_reply
                .respond_to_request(&req_id_clone, "accept")
                .await
        });

        // Wait until the reply frame is visible on stdin WHILE poll_flush is still held!
        let wire_reply = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let frame = read_runtime_test_json(&mut reader).await;
                if frame["id"] == 77 {
                    break frame;
                }
            }
        })
        .await
        .expect("reply visible before flush completes");
        assert_eq!(wire_reply["result"]["decision"], "accept");

        // Immediately push peer output + turn completion BEFORE releasing poll_flush!
        write_runtime_test_json(
            &mut server_write,
            json!({
                "jsonrpc": "2.0",
                "method": "item/agentMessage/delta",
                "params": {
                    "threadId": "codex-flush-order",
                    "turnId": "turn-flush-1",
                    "itemId": "item-77",
                    "delta": "after approval"
                }
            }),
        )
        .await;
        write_runtime_test_json(
            &mut server_write,
            json!({
                "jsonrpc": "2.0",
                "method": "turn/completed",
                "params": {
                    "threadId": "codex-flush-order",
                    "turn": { "id": "turn-flush-1", "status": "completed" }
                }
            }),
        )
        .await;
        // Deterministically wait until the incoming handler has processed and buffered BOTH
        // `content.delta` and `turn.completed` inside `reply_event_hold` while flush is held!
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let buffered_len = runtime
                    .inner
                    .reply_event_hold
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .as_ref()
                    .map_or(0, |hold| hold.events.len());
                if buffered_len >= 2 {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("incoming handler buffered peer output while flush held");

        // Release poll_flush and verify request.resolved strictly precedes content.delta & turn.completed.
        release_flush.store(true, Ordering::Release);
        if let Some(waker) = flush_waker
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
        {
            waker.wake();
        }
        reply_task
            .await
            .expect("reply task join")
            .expect("reply succeeds");

        let mut seen = Vec::new();
        for _ in 0..3 {
            let ev = tokio::time::timeout(Duration::from_secs(2), runtime.next_event())
                .await
                .expect("event timeout")
                .expect("event");
            seen.push(ev.event_type);
        }
        assert_eq!(
            seen,
            vec!["request.resolved", "content.delta", "turn.completed"]
        );
    }

    #[tokio::test]
    async fn full_stdin_allows_incoming_wire_reuse_to_cancel_unwritten_approval() {
        use std::{
            pin::Pin,
            sync::atomic::{AtomicBool, Ordering},
            task::{Context, Poll},
        };
        use tokio::io::AsyncWrite;

        struct HoldWriteWriter {
            inner: tokio::io::DuplexStream,
            armed: Arc<AtomicBool>,
            release: Arc<AtomicBool>,
            waker: Arc<StdMutex<Option<std::task::Waker>>>,
        }

        impl AsyncWrite for HoldWriteWriter {
            fn poll_write(
                mut self: Pin<&mut Self>,
                cx: &mut Context<'_>,
                buf: &[u8],
            ) -> Poll<std::io::Result<usize>> {
                if self.armed.load(Ordering::Acquire) && !self.release.load(Ordering::Acquire) {
                    *self
                        .waker
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner) =
                        Some(cx.waker().clone());
                    return Poll::Pending;
                }
                Pin::new(&mut self.inner).poll_write(cx, buf)
            }

            fn poll_flush(
                mut self: Pin<&mut Self>,
                cx: &mut Context<'_>,
            ) -> Poll<std::io::Result<()>> {
                Pin::new(&mut self.inner).poll_flush(cx)
            }

            fn poll_shutdown(
                mut self: Pin<&mut Self>,
                cx: &mut Context<'_>,
            ) -> Poll<std::io::Result<()>> {
                Pin::new(&mut self.inner).poll_shutdown(cx)
            }
        }

        let (stdout_client, mut server_write) = tokio::io::duplex(64 * 1024);
        let (server_read, stdin_client) = tokio::io::duplex(64 * 1024);
        let (stderr_client, _stderr_write) = tokio::io::duplex(1024);
        let arm_write = Arc::new(AtomicBool::new(false));
        let release_write = Arc::new(AtomicBool::new(false));
        let write_waker: Arc<StdMutex<Option<std::task::Waker>>> = Arc::new(StdMutex::new(None));
        let writer = HoldWriteWriter {
            inner: stdin_client,
            armed: Arc::clone(&arm_write),
            release: Arc::clone(&release_write),
            waker: Arc::clone(&write_waker),
        };
        let (connection, incoming) = JsonRpcConnection::spawn(
            stdout_client,
            writer,
            stderr_client,
            ConnectionConfig::default(),
        );
        let runtime = CodexSessionRuntime::new(reconciliation_test_options(), connection, incoming);
        let mut reader = BufReader::new(server_read);

        write_runtime_test_json(
            &mut server_write,
            json!({
                "jsonrpc": "2.0",
                "method": "thread/started",
                "params": { "thread": { "id": "codex-full-stdin" } }
            }),
        )
        .await;
        write_runtime_test_json(
            &mut server_write,
            json!({
                "jsonrpc": "2.0",
                "id": 88,
                "method": "item/commandExecution/requestApproval",
                "params": {
                    "threadId": "codex-full-stdin",
                    "turnId": "turn-stdin-1",
                    "command": "first"
                }
            }),
        )
        .await;
        let first_open = tokio::time::timeout(Duration::from_secs(2), runtime.next_event())
            .await
            .expect("first open timeout")
            .expect("first open");
        let first_id = first_open.request_id.expect("first id");

        // Block stdin BEFORE byte 0 of the first approval reply.
        arm_write.store(true, Ordering::Release);
        let rt_reply = runtime.clone();
        let first_id_clone = first_id.clone();
        let old_reply =
            tokio::spawn(
                async move { rt_reply.respond_to_request(&first_id_clone, "accept").await },
            );

        // Wait until the writer task actually holds the reply buffer (blocked in poll_write).
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let holding = runtime
                    .inner
                    .reply_event_hold
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .is_some();
                if holding {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("writer entered hold before byte 0");

        // While stdin is full, peer reuses wire ID 88 for a brand new approval request.
        write_runtime_test_json(
            &mut server_write,
            json!({
                "jsonrpc": "2.0",
                "id": 88,
                "method": "item/commandExecution/requestApproval",
                "params": {
                    "threadId": "codex-full-stdin",
                    "turnId": "turn-stdin-1",
                    "command": "second"
                }
            }),
        )
        .await;

        // Incoming handler MUST NOT block on the writer: it cancels the old token immediately,
        // so the old reply fails with PendingRequestNotFound and writes ZERO bytes even when
        // stdin subsequently drains!
        let old_err = tokio::time::timeout(Duration::from_secs(2), old_reply)
            .await
            .expect("old reply must cancel while stdin is still full")
            .expect("join")
            .expect_err("old reply must fail as superseded");
        assert!(matches!(
            old_err,
            RuntimeError::PendingRequestNotFound { .. }
        ));

        // Unblock stdin and verify the new request opened and NO reply for wire ID 88 was written!
        release_write.store(true, Ordering::Release);
        if let Some(waker) = write_waker
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
        {
            waker.wake();
        }
        let second_open = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let ev = runtime.next_event().await.expect("event");
                if ev.event_type == "request.opened" {
                    break ev;
                }
            }
        })
        .await
        .expect("second open must flush once old reply cancels");
        assert_ne!(second_open.request_id.as_deref(), Some(first_id.as_str()));
        let stray_wire = tokio::time::timeout(Duration::from_millis(40), async {
            loop {
                let frame = read_runtime_test_json(&mut reader).await;
                if frame["id"] == 88 {
                    break frame;
                }
            }
        })
        .await;
        assert!(
            stray_wire.is_err(),
            "old approval must write zero bytes onto reused wire ID 88, got {stray_wire:?}"
        );
    }
}
