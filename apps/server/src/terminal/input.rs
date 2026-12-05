use std::{
    any::Any,
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
    time::Duration,
};

use serde::{Deserialize, Serialize};
use tokio::sync::{Notify, OwnedSemaphorePermit, Semaphore};
use tokio::time::{Instant, sleep_until};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::manager::{TerminalError, TerminalSessionIdentity};
use super::model::TerminalInputOrigin;

const MAX_FRAMES: usize = 16;
const MAX_FRAME_BYTES: usize = 16 * 1024;
const MAX_CONNECTION_BYTES: usize = 256 * 1024;
const MAX_STAGED_PASTE_BYTES: usize = super::writer::MOST_QUEUED_INPUT_BYTES;
const MAX_CONNECTIONS: usize = 1024;
const MAX_LEASES: usize = 1024;
const MAX_CONNECTION_LEASES: usize = 64;
const MAX_SEQUENCE: u64 = 9_007_199_254_740_991;
const GAP_TIMEOUT: Duration = Duration::from_secs(5);
const STAGED_PASTE_TIMEOUT: Duration = Duration::from_secs(10);
const BRACKETED_PASTE_START: &str = "\x1b[200~";
const BRACKETED_PASTE_END: &str = "\x1b[201~";

/// Returns whether `data` forms one valid complete `\x1b[200~...\x1b[201~` envelope with no
/// embedded `\x1b[201~` closing delimiter inside its body (#431).
fn is_valid_bracketed_paste_envelope(data: &str) -> bool {
    if !data.starts_with(BRACKETED_PASTE_START) || !data.ends_with(BRACKETED_PASTE_END) {
        return false;
    }
    let min_len = BRACKETED_PASTE_START.len() + BRACKETED_PASTE_END.len();
    if data.len() < min_len {
        return false;
    }
    let body = &data[BRACKETED_PASTE_START.len()..data.len() - BRACKETED_PASTE_END.len()];
    !body.contains(BRACKETED_PASTE_END)
}

/// Optional multi-frame bracketed-paste staging marker (#431).
#[derive(Clone, Copy, Debug, Eq, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum TerminalPasteStage {
    /// Appends the frame to the lease's bounded staged paste buffer and acknowledges immediately
    /// so in-flight frame and byte permits are released before later frames arrive.
    Chunk,
    /// Appends the final frame and writes the complete assembled paste atomically to the PTY.
    Commit,
}

/// Optional payload encoding for `terminal.write` and `terminal.writeInput` (#461).
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum TerminalInputEncoding {
    #[default]
    Utf8,
    Base64,
}

enum PreparedInputData<'a> {
    Text(&'a str),
    Bytes(Vec<u8>),
}

#[derive(Clone, Debug, thiserror::Error, Serialize)]
#[error("{message}")]
pub struct TerminalInputError {
    pub code: &'static str,
    pub message: String,
}

impl TerminalInputError {
    fn new(code: &'static str, message: &str) -> Self {
        Self {
            code,
            message: message.to_owned(),
        }
    }

    /// A terminal whose program is not reading has as much input queued as it may hold.
    pub(crate) fn queue_full() -> Self {
        Self::new(
            "capacity",
            "The terminal's program is not reading its input, and its input queue is full.",
        )
    }

    fn closed() -> Self {
        Self::new(
            "closed",
            "Terminal input is no longer attached. Reconnect the terminal before typing again.",
        )
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TerminalInputLease {
    pub input_id: String,
}

/// Work admission an input session holds until the session ends or a re-admission replaces
/// it, so its frames need no admission of their own. Cancelling `lost` while the admission is
/// current seals the session like a closed connection.
pub(crate) struct TerminalInputAdmission {
    lost: CancellationToken,
    hold: Arc<dyn Any + Send + Sync>,
    /// The project whose root the admitted workspace is, when the thread has no worktree of
    /// its own: a move of that root re-admits the session.
    inherited_root_of: Option<String>,
}

impl TerminalInputAdmission {
    pub(crate) fn new(
        lost: CancellationToken,
        hold: impl Any + Send + Sync,
        inherited_root_of: Option<String>,
    ) -> Self {
        Self {
            lost,
            hold: Arc::new(hold),
            inherited_root_of,
        }
    }
}

/// Which live input sessions a re-admission round covers.
#[derive(Clone, Copy)]
pub(crate) enum InputReadmissionScope<'a> {
    /// The thread's sessions: its workspace may have changed.
    Thread(&'a str),
    /// Sessions admitted for this project's root: the root may have moved. Sessions whose
    /// workspace is still being re-resolved are included, as their origin is not known yet.
    InheritedRootOf(&'a str),
    /// Every session: the change is unknown.
    All,
    /// One session, by input id: a begin catching up with a change that raced it.
    Session(&'a str),
}

impl InputReadmissionScope<'_> {
    fn covers(self, input_id: &str, thread_id: &str, admission: &LeaseAdmission) -> bool {
        match self {
            Self::Thread(thread) => thread == thread_id,
            Self::Session(session) => session == input_id,
            Self::InheritedRootOf(project) => {
                admission.pending > admission.revision
                    || admission
                        .current
                        .as_ref()
                        .and_then(|admission| admission.inherited_root_of.as_deref())
                        == Some(project)
            }
            Self::All => true,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TerminalInputAcknowledgement {
    pub input_id: String,
    pub sequence: u64,
}

#[derive(Default)]
struct RegistryState {
    leases: HashMap<String, Arc<InputLease>>,
    connections: HashMap<Uuid, Connection>,
    /// Counts re-admission rounds, so a begin can tell one started while it resolved.
    readmissions: u64,
}

struct Connection {
    closed: CancellationToken,
    frames: Arc<Semaphore>,
    bytes: Arc<Semaphore>,
    leases: HashMap<(String, String), String>,
}

#[derive(Clone, Default)]
pub(super) struct TerminalInputRegistry(Arc<Mutex<RegistryState>>);

impl TerminalInputRegistry {
    pub(super) fn begin(
        &self,
        connection_id: Uuid,
        connection_closed: CancellationToken,
        manager_closed: CancellationToken,
        identity: TerminalSessionIdentity,
        attachment_sequence: u64,
        admission: Option<TerminalInputAdmission>,
    ) -> Result<TerminalInputLease, TerminalInputError> {
        if connection_closed.is_cancelled() || manager_closed.is_cancelled() {
            return Err(TerminalInputError::closed());
        }
        if attachment_sequence > MAX_SEQUENCE {
            return Err(TerminalInputError::new(
                "sequence",
                "Invalid terminal attachment sequence.",
            ));
        }
        let key = identity.input_key();
        let generation_closed = identity.input_cancellation();
        if generation_closed.is_cancelled() {
            return Err(TerminalInputError::closed());
        }
        let mut state = self.0.lock().expect("terminal input registry");
        if !state.connections.contains_key(&connection_id) {
            if state.connections.len() >= MAX_CONNECTIONS {
                return Err(TerminalInputError::new(
                    "capacity",
                    "Too many terminal input connections.",
                ));
            }
            state.connections.insert(
                connection_id,
                Connection {
                    closed: connection_closed.clone(),
                    frames: Arc::new(Semaphore::new(MAX_FRAMES)),
                    bytes: Arc::new(Semaphore::new(MAX_CONNECTION_BYTES)),
                    leases: HashMap::new(),
                },
            );
            let registry = Arc::downgrade(&self.0);
            let closed = connection_closed.clone();
            let shutdown = manager_closed.clone();
            tokio::spawn(async move {
                tokio::select! {
                    () = closed.cancelled() => {},
                    () = shutdown.cancelled() => {},
                }
                if let Some(registry) = registry.upgrade() {
                    let mut state = registry.lock().expect("terminal input registry");
                    if let Some(connection) = state.connections.remove(&connection_id) {
                        for input_id in connection.leases.into_values() {
                            if let Some(lease) = state.leases.remove(&input_id) {
                                lease.fail(TerminalInputError::closed());
                            }
                        }
                    }
                }
            });
        }
        let connection = state
            .connections
            .get(&connection_id)
            .expect("input connection");
        if connection.closed.is_cancelled() {
            return Err(TerminalInputError::closed());
        }
        let previous = connection.leases.get(&key).cloned();
        if previous
            .as_ref()
            .and_then(|input_id| state.leases.get(input_id))
            .is_some_and(|lease| lease.attachment_sequence >= attachment_sequence)
        {
            return Err(TerminalInputError::new(
                "closed",
                "A newer terminal input attachment is already active.",
            ));
        }
        if previous.is_none()
            && (connection.leases.len() >= MAX_CONNECTION_LEASES
                || state.leases.len() >= MAX_LEASES)
        {
            return Err(TerminalInputError::new(
                "capacity",
                "Too many attached terminal input leases.",
            ));
        }
        let input_id = Uuid::new_v4().to_string();
        let lease = Arc::new(InputLease {
            input_id: input_id.clone(),
            connection_id,
            attachment_sequence,
            key: key.clone(),
            identity,
            connection_closed,
            generation_closed,
            admission: Mutex::new(LeaseAdmission {
                current: admission,
                revision: 0,
                pending: 0,
                sealed_by: None,
            }),
            admission_changed: Notify::new(),
            closed: CancellationToken::new(),
            frames: connection.frames.clone(),
            bytes: connection.bytes.clone(),
            state: Mutex::new(SequenceState::default()),
            changed: Notify::new(),
        });
        if let Some(previous) = previous.and_then(|input_id| state.leases.remove(&input_id)) {
            previous.fail(TerminalInputError::closed());
        }
        state
            .connections
            .get_mut(&connection_id)
            .expect("input connection")
            .leases
            .insert(key, input_id.clone());
        state.leases.insert(input_id.clone(), lease.clone());
        drop(state);

        let registry = Arc::downgrade(&self.0);
        let cleanup_id = input_id.clone();
        tokio::spawn(async move {
            loop {
                let replaced = lease.admission_changed.notified();
                tokio::pin!(replaced);
                replaced.as_mut().enable();
                let paste_changed = lease.changed.notified();
                tokio::pin!(paste_changed);
                paste_changed.as_mut().enable();
                let lost = lease.admission_lost();
                let paste_deadline = lease.staged_paste_deadline();
                tokio::select! {
                    () = lease.connection_closed.cancelled() => break,
                    () = lease.generation_closed.cancelled() => break,
                    () = lease.closed.cancelled() => break,
                    () = manager_closed.cancelled() => break,
                    // A replaced admission's loss no longer concerns this session.
                    () = async { if let Some(lost) = &lost { lost.cancelled().await } else { std::future::pending().await } } => {
                        if lease.seal_on_current_admission_loss() {
                            break;
                        }
                    }
                    () = async {
                        if let Some(deadline) = paste_deadline {
                            sleep_until(deadline).await;
                        } else {
                            std::future::pending::<()>().await;
                        }
                    } => {
                        if lease.fail_expired_staged_paste() {
                            break;
                        }
                    }
                    () = &mut replaced => {}
                    () = &mut paste_changed => {}
                }
            }
            // Removing the lease drops its admission once in-flight frames settle.
            lease.fail(TerminalInputError::closed());
            if let Some(registry) = registry.upgrade() {
                let mut state = registry.lock().expect("terminal input registry");
                state.leases.remove(&cleanup_id);
                if let Some(connection) = state.connections.get_mut(&connection_id)
                    && connection.leases.get(&lease.key) == Some(&cleanup_id)
                {
                    connection.leases.remove(&lease.key);
                }
            }
        });
        Ok(TerminalInputLease { input_id })
    }

    fn get(
        &self,
        connection_id: Uuid,
        thread_id: &str,
        terminal_id: &str,
        input_id: &str,
    ) -> Result<Arc<InputLease>, TerminalInputError> {
        let state = self.0.lock().expect("terminal input registry");
        let lease = state
            .leases
            .get(input_id)
            .ok_or_else(TerminalInputError::closed)?;
        if lease.connection_id != connection_id
            || lease.key.0 != thread_id
            || lease.key.1 != terminal_id
        {
            return Err(TerminalInputError::closed());
        }
        Ok(lease.clone())
    }

    pub(super) fn cancel(
        &self,
        connection_id: Uuid,
        thread_id: &str,
        terminal_id: &str,
        input_id: &str,
    ) -> Result<(), TerminalInputError> {
        let state = self.0.lock().expect("terminal input registry");
        let Some(lease) = state.leases.get(input_id) else {
            return Ok(());
        };
        if lease.connection_id != connection_id
            || lease.key.0 != thread_id
            || lease.key.1 != terminal_id
        {
            return Err(TerminalInputError::closed());
        }
        lease.fail(TerminalInputError::closed());
        Ok(())
    }

    pub(super) fn readmission_epoch(&self) -> u64 {
        self.0.lock().expect("terminal input registry").readmissions
    }

    /// Starts re-admission round `revision` for the live sessions in `scope`, and returns it
    /// with their `(input_id, thread_id)`. Their frames wait until the round's result arrives;
    /// other sessions are untouched. A begin that registers after this call sees the epoch
    /// move and re-admits itself.
    pub(super) fn start_readmission(
        &self,
        scope: InputReadmissionScope<'_>,
    ) -> (u64, Vec<(String, String)>) {
        let mut state = self.0.lock().expect("terminal input registry");
        state.readmissions += 1;
        let revision = state.readmissions;
        let sessions = state
            .leases
            .iter()
            .filter_map(|(input_id, lease)| {
                let mut admission = lease.admission.lock().expect("terminal input admission");
                scope.covers(input_id, &lease.key.0, &admission).then(|| {
                    admission.pending = revision;
                    (input_id.clone(), lease.key.0.clone())
                })
            })
            .collect();
        (revision, sessions)
    }

    /// Applies the result of re-admission round `revision`: replaces the session's admission,
    /// keeping its frames and their order, or seals the session when no admission could be
    /// taken (`None`). A result older than one already applied, or than the latest round
    /// started for the session, is ignored. Returns whether the result applied.
    pub(super) fn readmit(
        &self,
        input_id: &str,
        revision: u64,
        admission: Option<TerminalInputAdmission>,
    ) -> bool {
        let Some(lease) = self
            .0
            .lock()
            .expect("terminal input registry")
            .leases
            .get(input_id)
            .cloned()
        else {
            return false;
        };
        let mut current = lease.admission.lock().expect("terminal input admission");
        // An applied result is newer, or a newer round is still resolving and decides.
        if revision <= current.revision || revision < current.pending {
            return false;
        }
        current.revision = revision;
        let previous = match admission {
            Some(admission) => current.current.replace(admission),
            None => {
                // Sealed under the admission lock, so no newer result can interleave.
                lease.fail(TerminalInputError::closed());
                None
            }
        };
        drop(current);
        drop(previous);
        lease.admission_changed.notify_waiters();
        lease.changed.notify_waiters();
        true
    }

    /// Whether the session is still registered and not sealed.
    pub(super) fn check_open(&self, input_id: &str) -> Result<(), TerminalInputError> {
        let lease = self
            .0
            .lock()
            .expect("terminal input registry")
            .leases
            .get(input_id)
            .cloned()
            .ok_or_else(TerminalInputError::closed)?;
        let state = lease.state.lock().expect("terminal input sequence");
        lease.failure(&state).map_or(Ok(()), Err)
    }

    pub(super) fn prepare_write<'a>(
        &self,
        connection_id: Uuid,
        thread_id: &str,
        terminal_id: &str,
        input_id: &'a str,
        sequence: u64,
        data: &'a str,
    ) -> Result<PreparedTerminalInput<'a>, TerminalError> {
        let lease = self.get(connection_id, thread_id, terminal_id, input_id)?;
        let frame = lease.admit(sequence, data.len())?;
        Ok(PreparedTerminalInput {
            frame,
            input_id,
            sequence,
            data: PreparedInputData::Text(data),
            origin: TerminalInputOrigin::Unmarked,
            paste_stage: None,
        })
    }

    pub(super) fn prepare_write_bytes<'a>(
        &self,
        connection_id: Uuid,
        thread_id: &str,
        terminal_id: &str,
        input_id: &'a str,
        sequence: u64,
        data: Vec<u8>,
    ) -> Result<PreparedTerminalInput<'a>, TerminalError> {
        let lease = self.get(connection_id, thread_id, terminal_id, input_id)?;
        let frame = lease.admit(sequence, data.len())?;
        Ok(PreparedTerminalInput {
            frame,
            input_id,
            sequence,
            data: PreparedInputData::Bytes(data),
            origin: TerminalInputOrigin::Unmarked,
            paste_stage: None,
        })
    }
}

pub(crate) struct TerminalInputSeal(Arc<InputLease>);

impl TerminalInputSeal {
    /// What the lost admission that sealed the session holds, if a loss sealed it.
    pub(crate) fn lost_admission(&self) -> Option<Arc<dyn Any + Send + Sync>> {
        self.0
            .admission
            .lock()
            .expect("terminal input admission")
            .sealed_by
            .clone()
    }
}

pub(crate) struct PreparedTerminalInput<'a> {
    frame: InputFrame,
    input_id: &'a str,
    sequence: u64,
    data: PreparedInputData<'a>,
    origin: TerminalInputOrigin<'a>,
    paste_stage: Option<TerminalPasteStage>,
}

impl<'a> PreparedTerminalInput<'a> {
    /// Who produced this frame; unmarked by default, as an older client's.
    pub(crate) fn with_origin(mut self, origin: TerminalInputOrigin<'a>) -> Self {
        self.origin = origin;
        self
    }

    /// Multi-frame bracketed-paste staging marker (`chunk` / `commit`), when present (#431).
    pub(crate) fn with_paste_stage(mut self, paste_stage: Option<TerminalPasteStage>) -> Self {
        self.paste_stage = paste_stage;
        self
    }

    /// Tells, once the write has failed, whether the session was sealed by the loss of its
    /// current admission.
    pub(crate) fn seal(&self) -> TerminalInputSeal {
        TerminalInputSeal(self.frame.lease.clone())
    }

    pub(crate) async fn write(mut self) -> Result<TerminalInputAcknowledgement, TerminalError> {
        let lease = self.frame.lease.clone();
        let sequence = self.sequence;
        let origin = self.origin;
        let paste_stage = self.paste_stage;
        lease.wait_turn(sequence).await?;

        let raw_bytes: Option<Vec<u8>> = match &mut self.data {
            PreparedInputData::Bytes(bytes) => {
                if paste_stage.is_some() {
                    let error = TerminalInputError::new(
                        "sequence",
                        "Binary terminal input cannot use paste staging.",
                    );
                    lease.fail(error.clone());
                    return Err(error.into());
                }
                let interrupted = {
                    let mut state = lease.state.lock().expect("terminal input sequence");
                    if state.staged_paste.is_some() {
                        state.staged_paste = None;
                        true
                    } else {
                        false
                    }
                };
                if interrupted {
                    let error = TerminalInputError::new(
                        "sequence",
                        "Terminal paste was interrupted before completion. Reconnect the terminal before typing again.",
                    );
                    lease.fail(error.clone());
                    return Err(error.into());
                }
                Some(std::mem::take(bytes))
            }
            PreparedInputData::Text(_) => None,
        };

        let payload_to_write: Option<std::borrow::Cow<'a, str>> = match self.data {
            PreparedInputData::Bytes(_) => None,
            PreparedInputData::Text(data) => Some(match paste_stage {
                Some(TerminalPasteStage::Chunk) => {
                    let outcome = {
                        let mut state = lease.state.lock().expect("terminal input sequence");
                        if let Some(error) = lease.failure(&state) {
                            Err(error)
                        } else if state
                            .staged_paste
                            .as_ref()
                            .is_some_and(|staged| staged.deadline <= Instant::now())
                        {
                            state.staged_paste = None;
                            Err(TerminalInputError::new(
                                "sequence",
                                "Terminal paste did not finish in time. Reconnect the terminal before typing again.",
                            ))
                        } else {
                            let existing_len = state
                                .staged_paste
                                .as_ref()
                                .map_or(0, |staged| staged.buffer.len());
                            if state.staged_paste.is_none()
                                && !data.starts_with(BRACKETED_PASTE_START)
                            {
                                Err(TerminalInputError::new(
                                    "sequence",
                                    "Terminal paste envelope is malformed. Reconnect the terminal before typing again.",
                                ))
                            } else if existing_len.saturating_add(data.len())
                                > MAX_STAGED_PASTE_BYTES
                            {
                                state.staged_paste = None;
                                Err(TerminalInputError::new(
                                    "capacity",
                                    "Terminal paste exceeded the 1 MiB limit. Reconnect the terminal before typing again.",
                                ))
                            } else {
                                let deadline = Instant::now() + STAGED_PASTE_TIMEOUT;
                                let staged =
                                    state.staged_paste.get_or_insert_with(|| StagedPaste {
                                        buffer: String::new(),
                                        deadline,
                                    });
                                staged.buffer.push_str(data);
                                staged.deadline = deadline;
                                state.pending.remove(&sequence);
                                state.next += 1;
                                state.writing = false;
                                state.update_gap();
                                Ok(())
                            }
                        }
                    };
                    if let Err(error) = outcome {
                        lease.fail(error.clone());
                        return Err(error.into());
                    }
                    self.frame.settled = true;
                    lease.changed.notify_waiters();
                    return Ok(TerminalInputAcknowledgement {
                        input_id: self.input_id.to_owned(),
                        sequence,
                    });
                }
                Some(TerminalPasteStage::Commit) => {
                    let assembled = {
                        let mut state = lease.state.lock().expect("terminal input sequence");
                        if let Some(error) = lease.failure(&state) {
                            Err(error)
                        } else if state
                            .staged_paste
                            .as_ref()
                            .is_some_and(|staged| staged.deadline <= Instant::now())
                        {
                            state.staged_paste = None;
                            Err(TerminalInputError::new(
                                "sequence",
                                "Terminal paste did not finish in time. Reconnect the terminal before typing again.",
                            ))
                        } else if let Some(mut paste) = state.staged_paste.take() {
                            if paste.buffer.len().saturating_add(data.len())
                                > MAX_STAGED_PASTE_BYTES
                            {
                                Err(TerminalInputError::new(
                                    "capacity",
                                    "Terminal paste exceeded the 1 MiB limit. Reconnect the terminal before typing again.",
                                ))
                            } else {
                                paste.buffer.push_str(data);
                                if !is_valid_bracketed_paste_envelope(&paste.buffer) {
                                    Err(TerminalInputError::new(
                                        "sequence",
                                        "Terminal paste envelope is malformed. Reconnect the terminal before typing again.",
                                    ))
                                } else {
                                    Ok(std::borrow::Cow::Owned(paste.buffer))
                                }
                            }
                        } else {
                            Err(TerminalInputError::new(
                                "sequence",
                                "Terminal paste commit arrived without a staged prefix. Reconnect the terminal before typing again.",
                            ))
                        }
                    };
                    match assembled {
                        Ok(payload) => payload,
                        Err(error) => {
                            lease.fail(error.clone());
                            return Err(error.into());
                        }
                    }
                }
                None => {
                    let interrupted = {
                        let mut state = lease.state.lock().expect("terminal input sequence");
                        if state.staged_paste.is_some() {
                            state.staged_paste = None;
                            true
                        } else {
                            false
                        }
                    };
                    if interrupted {
                        let error = TerminalInputError::new(
                            "sequence",
                            "Terminal paste was interrupted before completion. Reconnect the terminal before typing again.",
                        );
                        lease.fail(error.clone());
                        return Err(error.into());
                    }
                    std::borrow::Cow::Borrowed(data)
                }
            }),
        };

        // Loss of the current admission stops the write at once, without waiting for the
        // cleanup task; a replaced admission's loss does not. The frame is queued once: a
        // replacement before it is queued tries again, and after it only changes whose loss
        // is watched while the terminal's writer gets to it.
        let queued = loop {
            let replaced = lease.admission_changed.notified();
            tokio::pin!(replaced);
            replaced.as_mut().enable();
            let lost = lease.admission_lost();
            let enqueue = async {
                if let Some(bytes) = raw_bytes.as_deref() {
                    lease
                        .identity
                        .enqueue_input_bytes(
                            bytes,
                            origin,
                            &lease.input_id,
                            &lease.closed,
                            &lease.connection_closed,
                        )
                        .await
                } else {
                    lease
                        .identity
                        .enqueue_input(
                            payload_to_write
                                .as_deref()
                                .expect("text payload present when raw_bytes is None"),
                            origin,
                            &lease.input_id,
                            paste_stage.is_none(),
                            &lease.closed,
                            &lease.connection_closed,
                        )
                        .await
                }
            };
            tokio::select! {
                biased;
                () = async { if let Some(lost) = &lost { lost.cancelled().await } else { std::future::pending().await } } => {
                    if lease.seal_on_current_admission_loss() {
                        break Err(TerminalError::PublicationCancelled);
                    }
                }
                // Watch the replacement's loss instead; nothing was published yet.
                () = &mut replaced => {}
                queued = enqueue => break queued,
            }
        };
        let written = match queued {
            Err(error) => Err(error),
            Ok(mut pending) => loop {
                let replaced = lease.admission_changed.notified();
                tokio::pin!(replaced);
                replaced.as_mut().enable();
                let lost = lease.admission_lost();
                tokio::select! {
                    biased;
                    () = lease.closed.cancelled() => {
                        pending.cancel();
                        break Err(TerminalError::PublicationCancelled);
                    }
                    () = lease.connection_closed.cancelled() => {
                        pending.cancel();
                        break Err(TerminalError::PublicationCancelled);
                    }
                    written = pending.wait() => break written,
                    () = async { if let Some(lost) = &lost { lost.cancelled().await } else { std::future::pending().await } } => {
                        if lease.seal_on_current_admission_loss() {
                            // Dropped unless the writer already started it; either way the
                            // sealed session answers a failure.
                            pending.cancel();
                            break Err(TerminalError::PublicationCancelled);
                        }
                    }
                    () = &mut replaced => {}
                }
            },
        };
        if let Err(error) = written {
            let failure = TerminalInputError::new(
                "write",
                &format!(
                    "Terminal input failed: {error}. Reconnect the terminal before typing again."
                ),
            );
            lease.fail(failure.clone());
            return Err(failure.into());
        }
        {
            let mut state = lease.state.lock().expect("terminal input sequence");
            if let Some(error) = lease.failure(&state) {
                return Err(error.into());
            }
            state.pending.remove(&sequence);
            state.next += 1;
            state.writing = false;
            state.update_gap();
        }
        self.frame.settled = true;
        lease.changed.notify_waiters();
        Ok(TerminalInputAcknowledgement {
            input_id: self.input_id.to_owned(),
            sequence,
        })
    }
}

struct StagedPaste {
    buffer: String,
    deadline: Instant,
}

#[derive(Default)]
struct SequenceState {
    next: u64,
    pending: HashSet<u64>,
    writing: bool,
    failure: Option<TerminalInputError>,
    gap_deadline: Option<Instant>,
    staged_paste: Option<StagedPaste>,
}

impl SequenceState {
    fn update_gap(&mut self) {
        if !self.writing && !self.pending.is_empty() && !self.pending.contains(&self.next) {
            self.gap_deadline
                .get_or_insert_with(|| Instant::now() + GAP_TIMEOUT);
        } else {
            self.gap_deadline = None;
        }
    }
}

struct LeaseAdmission {
    current: Option<TerminalInputAdmission>,
    /// The re-admission round whose result `current` is, or 0 for the begin's own.
    revision: u64,
    /// The latest re-admission round started for this session.
    pending: u64,
    /// What the admission whose loss sealed the session holds.
    sealed_by: Option<Arc<dyn Any + Send + Sync>>,
}

struct InputLease {
    input_id: String,
    connection_id: Uuid,
    attachment_sequence: u64,
    key: (String, String),
    identity: TerminalSessionIdentity,
    connection_closed: CancellationToken,
    generation_closed: CancellationToken,
    admission: Mutex<LeaseAdmission>,
    admission_changed: Notify,
    closed: CancellationToken,
    frames: Arc<Semaphore>,
    bytes: Arc<Semaphore>,
    state: Mutex<SequenceState>,
    changed: Notify,
}

impl InputLease {
    fn admission_lost(&self) -> Option<CancellationToken> {
        self.admission
            .lock()
            .expect("terminal input admission")
            .current
            .as_ref()
            .map(|admission| admission.lost.clone())
    }

    /// Seals the session if its current admission is lost, recording which, atomically with
    /// re-admission. Returns whether it sealed.
    fn seal_on_current_admission_loss(&self) -> bool {
        let mut admission = self.admission.lock().expect("terminal input admission");
        if admission.sealed_by.is_some() {
            return true;
        }
        let Some(lost) = admission
            .current
            .as_ref()
            .filter(|current| current.lost.is_cancelled())
            .map(|current| current.hold.clone())
        else {
            return false;
        };
        admission.sealed_by = Some(lost);
        self.fail(TerminalInputError::closed());
        true
    }

    fn failure(&self, state: &SequenceState) -> Option<TerminalInputError> {
        state.failure.clone().or_else(|| {
            (self.closed.is_cancelled()
                || self.connection_closed.is_cancelled()
                || self.generation_closed.is_cancelled())
            .then(TerminalInputError::closed)
        })
    }

    fn staged_paste_deadline(&self) -> Option<Instant> {
        self.state
            .lock()
            .expect("terminal input sequence")
            .staged_paste
            .as_ref()
            .map(|staged| staged.deadline)
    }

    fn fail_expired_staged_paste(&self) -> bool {
        let expired = self
            .state
            .lock()
            .expect("terminal input sequence")
            .staged_paste
            .as_ref()
            .is_some_and(|staged| staged.deadline <= Instant::now());
        if expired {
            self.fail(TerminalInputError::new(
                "sequence",
                "Terminal paste did not finish in time. Reconnect the terminal before typing again.",
            ));
        }
        expired
    }

    fn fail(&self, error: TerminalInputError) {
        let mut state = self.state.lock().expect("terminal input sequence");
        state.failure.get_or_insert(error);
        state.pending.clear();
        state.staged_paste = None;
        drop(state);
        self.identity.release_delimiter_fence(&self.input_id);
        self.closed.cancel();
        self.changed.notify_waiters();
    }

    fn admit(
        self: &Arc<Self>,
        sequence: u64,
        bytes: usize,
    ) -> Result<InputFrame, TerminalInputError> {
        let capacity = || {
            TerminalInputError::new(
                "capacity",
                "Terminal input exceeded its buffer limit. Reconnect the terminal before typing again.",
            )
        };
        if bytes == 0 || bytes > MAX_FRAME_BYTES {
            let error = capacity();
            self.fail(error.clone());
            return Err(error);
        }
        let permits = self.frames.clone().try_acquire_owned().and_then(|frame| {
            self.bytes
                .clone()
                .try_acquire_many_owned(u32::try_from(bytes).expect("bounded frame bytes"))
                .map(|bytes| (frame, bytes))
        });
        let Ok((frame, bytes)) = permits else {
            let error = capacity();
            self.fail(error.clone());
            return Err(error);
        };
        let mut state = self.state.lock().expect("terminal input sequence");
        if let Some(error) = self.failure(&state) {
            return Err(error);
        }
        if state
            .staged_paste
            .as_ref()
            .is_some_and(|staged| staged.deadline <= Instant::now())
        {
            drop(state);
            let error = TerminalInputError::new(
                "sequence",
                "Terminal paste did not finish in time. Reconnect the terminal before typing again.",
            );
            self.fail(error.clone());
            return Err(error);
        }
        if state
            .gap_deadline
            .is_some_and(|deadline| deadline <= Instant::now())
        {
            drop(state);
            let error = TerminalInputError::new(
                "sequence",
                "Terminal input is incomplete. Reconnect the terminal before typing again.",
            );
            self.fail(error.clone());
            return Err(error);
        }
        if sequence > MAX_SEQUENCE
            || sequence < state.next
            || sequence - state.next >= MAX_FRAMES as u64
            || !state.pending.insert(sequence)
        {
            drop(state);
            let error = TerminalInputError::new(
                "sequence",
                "Terminal input arrived with an invalid or duplicate sequence. Reconnect the terminal before typing again.",
            );
            self.fail(error.clone());
            return Err(error);
        }
        state.update_gap();
        drop(state);
        self.changed.notify_waiters();
        Ok(InputFrame {
            lease: self.clone(),
            settled: false,
            _frame: frame,
            _bytes: bytes,
        })
    }

    async fn wait_turn(&self, sequence: u64) -> Result<(), TerminalInputError> {
        loop {
            let notified = self.changed.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            // A lost current admission seals here, without waiting for the cleanup task.
            self.seal_on_current_admission_loss();
            let deadline = {
                // Admission before `state`, as sealing takes them; held across the claim so no
                // re-admission round can start between its check and the turn.
                let admission = self.admission.lock().expect("terminal input admission");
                let mut state = self.state.lock().expect("terminal input sequence");
                if let Some(error) = self.failure(&state) {
                    return Err(error);
                }
                if !state.writing
                    && state.next == sequence
                    && admission.pending <= admission.revision
                {
                    state.writing = true;
                    state.gap_deadline = None;
                    return Ok(());
                }
                state.gap_deadline
            };
            tokio::select! {
                biased;
                () = self.closed.cancelled() => return Err(TerminalInputError::closed()),
                () = self.connection_closed.cancelled() => return Err(TerminalInputError::closed()),
                () = self.generation_closed.cancelled() => return Err(TerminalInputError::closed()),
                () = &mut notified => {},
                () = async { if let Some(deadline) = deadline { sleep_until(deadline).await; } else { std::future::pending::<()>().await; } } => {
                    let expired = self.state.lock().expect("terminal input sequence").gap_deadline.is_some_and(|deadline| deadline <= Instant::now());
                    if expired {
                        let error = TerminalInputError::new("sequence", "Terminal input is incomplete. Reconnect the terminal before typing again.");
                        self.fail(error.clone());
                        return Err(error);
                    }
                }
            }
        }
    }
}

struct InputFrame {
    lease: Arc<InputLease>,
    settled: bool,
    _frame: OwnedSemaphorePermit,
    _bytes: OwnedSemaphorePermit,
}

impl Drop for InputFrame {
    fn drop(&mut self) {
        if !self.settled {
            self.lease.fail(TerminalInputError::closed());
        }
    }
}
