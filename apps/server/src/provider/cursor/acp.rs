use std::{
    collections::{BTreeSet, HashMap, HashSet},
    fmt, io,
    sync::{
        Arc, Mutex as StdMutex, MutexGuard, PoisonError,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
};

use serde::{
    Deserialize, Serialize,
    de::{self, Deserializer, IgnoredAny, MapAccess, Visitor},
};
use serde_json::{Map, Value, json};
use thiserror::Error;
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader},
    sync::{Mutex, mpsc, oneshot},
    task::JoinHandle,
};
use tokio_util::sync::CancellationToken;

pub const DEFAULT_MAX_STDOUT_LINE_BYTES: usize = 8 * 1024 * 1024;
pub const DEFAULT_MAX_STDERR_LINE_BYTES: usize = 64 * 1024;
pub const DEFAULT_MAX_OVERSIZED_DRAIN_BYTES: usize = 64 * 1024 * 1024;
const INCOMING_CHANNEL_CAPACITY: usize = 256;
const OVERSIZED_PREFIX_INSPECT_BYTES: usize = 4 * 1024;

#[derive(Clone, Copy, Debug)]
pub struct AcpConnectionConfig {
    pub max_stdout_line_bytes: usize,
    pub max_stderr_line_bytes: usize,
    pub max_oversized_drain_bytes: usize,
}

impl Default for AcpConnectionConfig {
    fn default() -> Self {
        Self {
            max_stdout_line_bytes: DEFAULT_MAX_STDOUT_LINE_BYTES,
            max_stderr_line_bytes: DEFAULT_MAX_STDERR_LINE_BYTES,
            max_oversized_drain_bytes: DEFAULT_MAX_OVERSIZED_DRAIN_BYTES,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum AcpCloseCause {
    LineTooLong,
    ReadFailure,
    WriteFailure,
    InvalidMessage,
    UnknownResponse,
    #[default]
    ConnectionClosed,
}

impl AcpCloseCause {
    #[must_use]
    pub fn from_error(error: &AcpProtocolError) -> Self {
        match error {
            AcpProtocolError::LineTooLong { .. } => Self::LineTooLong,
            AcpProtocolError::ReadFailure { .. } => Self::ReadFailure,
            AcpProtocolError::WriteFailure { .. } => Self::WriteFailure,
            AcpProtocolError::InvalidMessage { .. } => Self::InvalidMessage,
            AcpProtocolError::UnknownResponse { .. } => Self::UnknownResponse,
            AcpProtocolError::Closed { cause, .. } => *cause,
            AcpProtocolError::RemoteRequest { .. } => Self::ConnectionClosed,
        }
    }

    #[must_use]
    pub const fn as_reason_str(self) -> &'static str {
        match self {
            Self::LineTooLong => "line_too_long",
            Self::ReadFailure => "read_failure",
            Self::WriteFailure => "write_failure",
            Self::InvalidMessage => "invalid_message",
            Self::UnknownResponse => "unknown_response",
            Self::ConnectionClosed => "connection_closed",
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JsonRpcErrorShape {
    pub code: i64,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

#[derive(Debug)]
pub enum IncomingEvent {
    Notification {
        method: String,
        params: Value,
    },
    Request {
        correlation_id: String,
        wire_id: Value,
        method: String,
        params: Value,
    },
    Stderr {
        message: String,
    },
    SkippedOversizedNotification {
        session_id: Option<String>,
        session_update: Option<String>,
        tool_call_id: Option<String>,
        bytes_seen: usize,
    },
    Closed {
        reason: String,
        cause: AcpCloseCause,
    },
    /// Queued by `AcpJsonRpcConnection::barrier`; the consumer answers it when it reaches it.
    Barrier(oneshot::Sender<()>),
    /// Emitted in exact stdout wire order when a correlated JSON-RPC response arrives on stdout,
    /// strictly between earlier notifications and later notifications.
    ResponseObserved {
        correlation_id: String,
    },
}

#[derive(Clone, Debug, Error)]
pub enum AcpProtocolError {
    #[error("ACP JSON-RPC connection is closed: {reason}")]
    Closed {
        reason: String,
        cause: AcpCloseCause,
    },
    #[error("ACP JSON-RPC read line exceeded {maximum} bytes on {stream}")]
    LineTooLong {
        stream: &'static str,
        maximum: usize,
    },
    #[error("ACP JSON-RPC read failed on {stream}: {message}")]
    ReadFailure {
        stream: &'static str,
        message: String,
    },
    #[error("ACP JSON-RPC write failed: {message}")]
    WriteFailure { message: String },
    #[error("ACP JSON-RPC message was invalid: {message}")]
    InvalidMessage { message: String },
    #[error("ACP JSON-RPC response for id {request_id} was not correlated")]
    UnknownResponse { request_id: String },
    #[error("ACP JSON-RPC request {method} failed ({code}): {message}")]
    RemoteRequest {
        method: String,
        request_id: String,
        code: i64,
        message: String,
        data: Option<Value>,
    },
}

impl AcpProtocolError {
    #[must_use]
    pub fn is_line_too_long(&self) -> bool {
        matches!(
            self,
            Self::LineTooLong { .. }
                | Self::Closed {
                    cause: AcpCloseCause::LineTooLong,
                    ..
                }
        )
    }
}

#[derive(Clone)]
pub struct AcpJsonRpcConnection {
    inner: Arc<Inner>,
}

struct Inner {
    writer: mpsc::UnboundedSender<WriterMessage>,
    pending: StdMutex<HashMap<String, PendingRequest>>,
    closed: AtomicBool,
    closed_signal: CancellationToken,
    close_reason: Mutex<Option<(String, AcpCloseCause)>>,
    next_request_id: AtomicU64,
    tasks: Mutex<Vec<JoinHandle<()>>>,
    /// Weak, so the incoming channel still closes when the reader, writer and stderr tasks end.
    incoming: mpsc::WeakSender<IncomingEvent>,
}

impl Inner {
    fn pending(&self) -> MutexGuard<'_, HashMap<String, PendingRequest>> {
        self.pending.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

struct PendingRequest {
    method: String,
    responder: oneshot::Sender<Result<Value, AcpProtocolError>>,
}

struct PendingResponseRegistration {
    inner: Arc<Inner>,
    correlation_id: Option<String>,
}

impl PendingResponseRegistration {
    fn remove(&mut self) {
        let Some(correlation_id) = self.correlation_id.take() else {
            return;
        };
        self.inner.pending().remove(&correlation_id);
    }

    fn disarm(&mut self) {
        self.correlation_id = None;
    }
}

impl Drop for PendingResponseRegistration {
    fn drop(&mut self) {
        let Some(correlation_id) = self.correlation_id.take() else {
            return;
        };
        self.inner.pending().remove(&correlation_id);
    }
}

pub type AcpFlushedHook = std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send>>;

pub struct AcpReplyPublishHook {
    pub begin: Box<dyn FnOnce() + Send>,
    pub finish: Box<dyn FnOnce(bool) -> AcpFlushedHook + Send>,
}

enum WriterMessage {
    Json(Value),
    EncodedRequest {
        bytes: Vec<u8>,
        written: oneshot::Sender<Result<(), AcpRequestWriteFailure>>,
        cancel: Option<CancellationToken>,
        publish_hook: Option<AcpReplyPublishHook>,
    },
    /// Ends the writer task, which owns the agent's stdin.
    Shutdown,
}

#[derive(Debug)]
pub struct AcpRequestWriteFailure {
    error: AcpProtocolError,
    bytes_written: Option<usize>,
}

impl AcpRequestWriteFailure {
    #[must_use]
    pub fn is_definitely_not_sent(&self) -> bool {
        self.bytes_written == Some(0)
    }

    /// A write whose outcome is unknown: some of it may have reached the agent.
    #[must_use]
    pub fn unconfirmed(message: &str) -> Self {
        Self {
            error: AcpProtocolError::WriteFailure {
                message: message.to_owned(),
            },
            bytes_written: None,
        }
    }

    #[must_use]
    pub fn into_error(self) -> AcpProtocolError {
        self.error
    }
}

pub struct AcpRequestReceipt {
    written: Option<oneshot::Receiver<Result<(), AcpRequestWriteFailure>>>,
    response: oneshot::Receiver<Result<Value, AcpProtocolError>>,
    registration: PendingResponseRegistration,
}

impl AcpRequestReceipt {
    #[must_use]
    pub fn correlation_id(&self) -> Option<&str> {
        self.registration.correlation_id.as_deref()
    }

    /// Cancel-safe: a caller that stops waiting, such as a timeout, can wait again and still gets
    /// the writer's answer. The confirmation is dropped only once it has resolved.
    #[allow(clippy::result_large_err)]
    pub async fn written(&mut self) -> Result<(), AcpRequestWriteFailure> {
        let Some(written) = self.written.as_mut() else {
            return Ok(());
        };
        let confirmation = written.await;
        self.written = None;
        match confirmation {
            Ok(result) => result,
            Err(_) => {
                self.registration.remove();
                Err(AcpRequestWriteFailure {
                    error: AcpProtocolError::WriteFailure {
                        message: "writer stopped before confirming the request".to_owned(),
                    },
                    bytes_written: None,
                })
            }
        }
    }

    pub async fn response(mut self) -> Result<Value, AcpProtocolError> {
        let result = (&mut self.response).await.unwrap_or_else(|_| {
            Err(AcpProtocolError::Closed {
                reason: "response waiter dropped".to_owned(),
                cause: AcpCloseCause::ConnectionClosed,
            })
        });
        self.registration.disarm();
        result
    }
}

impl AcpJsonRpcConnection {
    /// Resolves once the incoming consumer has handled every message routed before this call,
    /// such as the notifications the agent wrote before a response this caller just received.
    /// It resolves at once with an error when the incoming channel is closed.
    pub async fn barrier(&self) -> Result<(), oneshot::error::RecvError> {
        let (reached, receiver) = oneshot::channel();
        let Some(incoming) = self.inner.incoming.upgrade() else {
            drop(reached);
            return receiver.await;
        };
        let _ = incoming.send(IncomingEvent::Barrier(reached)).await;
        receiver.await
    }

    pub fn spawn<R, W, E>(
        stdout: R,
        stdin: W,
        stderr: E,
        config: AcpConnectionConfig,
    ) -> (Self, mpsc::Receiver<IncomingEvent>)
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
        E: AsyncRead + Unpin + Send + 'static,
    {
        let (incoming_tx, incoming_rx) = mpsc::channel(INCOMING_CHANNEL_CAPACITY);
        let (writer_tx, mut writer_rx) = mpsc::unbounded_channel();
        let inner = Arc::new(Inner {
            writer: writer_tx,
            pending: StdMutex::new(HashMap::new()),
            closed: AtomicBool::new(false),
            closed_signal: CancellationToken::new(),
            close_reason: Mutex::new(None),
            next_request_id: AtomicU64::new(1),
            tasks: Mutex::new(Vec::new()),
            incoming: incoming_tx.downgrade(),
        });
        let connection = Self {
            inner: inner.clone(),
        };

        let writer_inner = inner.clone();
        let writer_incoming = incoming_tx.clone();
        let writer_task = tokio::spawn(async move {
            let mut sink = stdin;
            while let Some(message) = writer_rx.recv().await {
                match message {
                    WriterMessage::Json(payload) => {
                        let encoded = match serde_json::to_vec(&payload) {
                            Ok(mut bytes) => {
                                bytes.push(b'\n');
                                bytes
                            }
                            Err(error) => {
                                fail_connection(
                                    &writer_inner,
                                    &writer_incoming,
                                    AcpProtocolError::InvalidMessage {
                                        message: error.to_string(),
                                    },
                                )
                                .await;
                                break;
                            }
                        };
                        let mut bytes_written = 0;
                        let write_result = tokio::select! {
                            biased;
                            () = writer_inner.closed_signal.cancelled() => break,
                            result = write_all_counted(&mut sink, &encoded, &mut bytes_written) => result,
                        };
                        if let Err(error) = write_result {
                            fail_connection(
                                &writer_inner,
                                &writer_incoming,
                                AcpProtocolError::WriteFailure {
                                    message: error.to_string(),
                                },
                            )
                            .await;
                            break;
                        }
                        let flush_result = tokio::select! {
                            biased;
                            () = writer_inner.closed_signal.cancelled() => break,
                            result = sink.flush() => result,
                        };
                        if let Err(error) = flush_result {
                            fail_connection(
                                &writer_inner,
                                &writer_incoming,
                                AcpProtocolError::WriteFailure {
                                    message: error.to_string(),
                                },
                            )
                            .await;
                            break;
                        }
                    }
                    WriterMessage::EncodedRequest {
                        bytes,
                        written,
                        cancel,
                        mut publish_hook,
                    } => {
                        if cancel.as_ref().is_some_and(CancellationToken::is_cancelled) {
                            let _ = written.send(Err(AcpRequestWriteFailure {
                                error: AcpProtocolError::InvalidMessage {
                                    message: "superseded_request".to_owned(),
                                },
                                bytes_written: Some(0),
                            }));
                            continue;
                        }
                        // Begin buffering runtime event publication before byte 0 without blocking
                        // the incoming task or stdout reader: if cancelled or failed, buffered
                        // events flush in order without resolution; if written + flushed, the
                        // resolution event publishes strictly before any buffered peer output
                        // (#451, #456).
                        let finish_hook = publish_hook.take().map(|hook| {
                            (hook.begin)();
                            hook.finish
                        });
                        let mut bytes_written = 0;
                        // Before byte 0 is written, observe cancellation even while stdin is full
                        // and `sink.write` is pending so a superseded request never leaks onto a
                        // reused wire ID when stdin drains (#451, #456). Once >= 1 byte is written,
                        // finish the frame without mid-line cancellation.
                        enum FirstWriteOutcome {
                            Closed,
                            Superseded,
                            Written(io::Result<usize>),
                        }
                        let first_write = if bytes.is_empty() {
                            FirstWriteOutcome::Written(Ok(0))
                        } else {
                            tokio::select! {
                                biased;
                                () = writer_inner.closed_signal.cancelled() => FirstWriteOutcome::Closed,
                                () = async {
                                    match cancel.as_ref() {
                                        Some(token) => token.cancelled().await,
                                        None => std::future::pending::<()>().await,
                                    }
                                } => FirstWriteOutcome::Superseded,
                                result = sink.write(&bytes) => FirstWriteOutcome::Written(result),
                            }
                        };
                        let write_outcome = match first_write {
                            FirstWriteOutcome::Closed => None,
                            FirstWriteOutcome::Superseded => {
                                if let Some(finish) = finish_hook {
                                    finish(false).await;
                                }
                                let _ = written.send(Err(AcpRequestWriteFailure {
                                    error: AcpProtocolError::InvalidMessage {
                                        message: "superseded_request".to_owned(),
                                    },
                                    bytes_written: Some(0),
                                }));
                                continue;
                            }
                            FirstWriteOutcome::Written(Err(error)) => Some(Err(error)),
                            FirstWriteOutcome::Written(Ok(0)) if !bytes.is_empty() => {
                                Some(Err(io::Error::new(
                                    io::ErrorKind::WriteZero,
                                    "failed to write whole buffer",
                                )))
                            }
                            FirstWriteOutcome::Written(Ok(n)) => {
                                bytes_written = n;
                                if bytes_written < bytes.len() {
                                    tokio::select! {
                                        biased;
                                        () = writer_inner.closed_signal.cancelled() => None,
                                        result = write_all_counted(&mut sink, &bytes, &mut bytes_written) => Some(result),
                                    }
                                } else {
                                    Some(Ok(()))
                                }
                            }
                        };
                        let Some(write_result) = write_outcome else {
                            if let Some(finish) = finish_hook {
                                finish(false).await;
                            }
                            let (reason, cause) = writer_inner
                                .close_reason
                                .lock()
                                .await
                                .clone()
                                .unwrap_or_else(|| {
                                    ("closed".to_owned(), AcpCloseCause::ConnectionClosed)
                                });
                            let _ = written.send(Err(AcpRequestWriteFailure {
                                error: AcpProtocolError::Closed { reason, cause },
                                bytes_written: Some(bytes_written),
                            }));
                            break;
                        };
                        if let Err(error) = write_result {
                            if let Some(finish) = finish_hook {
                                finish(false).await;
                            }
                            let message = error.to_string();
                            let _ = written.send(Err(AcpRequestWriteFailure {
                                error: AcpProtocolError::WriteFailure {
                                    message: message.clone(),
                                },
                                bytes_written: Some(bytes_written),
                            }));
                            fail_connection(
                                &writer_inner,
                                &writer_incoming,
                                AcpProtocolError::WriteFailure { message },
                            )
                            .await;
                            break;
                        }
                        let flush_outcome = tokio::select! {
                            biased;
                            () = writer_inner.closed_signal.cancelled() => None,
                            result = sink.flush() => Some(result),
                        };
                        let Some(flush_result) = flush_outcome else {
                            if let Some(finish) = finish_hook {
                                finish(false).await;
                            }
                            let (reason, cause) = writer_inner
                                .close_reason
                                .lock()
                                .await
                                .clone()
                                .unwrap_or_else(|| {
                                    ("closed".to_owned(), AcpCloseCause::ConnectionClosed)
                                });
                            let _ = written.send(Err(AcpRequestWriteFailure {
                                error: AcpProtocolError::Closed { reason, cause },
                                bytes_written: Some(bytes.len()),
                            }));
                            break;
                        };
                        if let Err(error) = flush_result {
                            if let Some(finish) = finish_hook {
                                finish(false).await;
                            }
                            let message = error.to_string();
                            let _ = written.send(Err(AcpRequestWriteFailure {
                                error: AcpProtocolError::WriteFailure {
                                    message: message.clone(),
                                },
                                bytes_written: Some(bytes.len()),
                            }));
                            fail_connection(
                                &writer_inner,
                                &writer_incoming,
                                AcpProtocolError::WriteFailure { message },
                            )
                            .await;
                            break;
                        }
                        let published = match finish_hook {
                            Some(finish) => finish(true).await,
                            None => true,
                        };
                        if published {
                            let _ = written.send(Ok(()));
                        } else {
                            let _ = written.send(Err(AcpRequestWriteFailure {
                                error: AcpProtocolError::Closed {
                                    reason: "reply event hold retired before resolution could be published"
                                        .to_owned(),
                                    cause: AcpCloseCause::ConnectionClosed,
                                },
                                bytes_written: Some(bytes.len()),
                            }));
                        }
                    }
                    WriterMessage::Shutdown => break,
                }
            }
        });

        let reader_inner = inner.clone();
        let reader_incoming = incoming_tx.clone();
        let stdout_task = tokio::spawn(async move {
            let mut reader = BufReader::new(stdout);
            let outcome = tokio::select! {
                biased;
                () = reader_inner.closed_signal.cancelled() => Ok(()),
                result = read_stdout_loop(
                    &mut reader,
                    config.max_stdout_line_bytes,
                    config.max_oversized_drain_bytes,
                    &reader_inner,
                    &reader_incoming,
                ) => result,
            };
            if let Err(error) = outcome {
                fail_connection(&reader_inner, &reader_incoming, error).await;
            }
        });

        let stderr_inner = inner.clone();
        let stderr_incoming = incoming_tx.clone();
        let stderr_task = tokio::spawn(async move {
            let mut reader = BufReader::new(stderr);
            match read_stderr_loop(&mut reader, config.max_stderr_line_bytes, &stderr_incoming)
                .await
            {
                Ok(()) => {}
                Err(error) => fail_connection(&stderr_inner, &stderr_incoming, error).await,
            }
        });

        tokio::spawn({
            let inner = inner.clone();
            async move {
                let mut tasks = inner.tasks.lock().await;
                tasks.push(writer_task);
                tasks.push(stdout_task);
                tasks.push(stderr_task);
            }
        });

        (connection, incoming_rx)
    }

    /// Ends the writer task and closes the agent's stdin; later writes fail as closed. The
    /// writer holds this connection's own sender, so without it the task and the pipe outlive
    /// the agent. The readers end when the agent's output closes. Safe to call from `Drop`.
    pub fn shutdown(&self) {
        let _ = self.inner.writer.send(WriterMessage::Shutdown);
    }

    /// Force-closes a stalled or failed connection immediately, waking any in-flight write/flush
    /// via `closed_signal`, failing pending requests, and emitting `IncomingEvent::Closed`.
    pub async fn close_with_reason(&self, reason: String) {
        let _ = self.inner.writer.send(WriterMessage::Shutdown);
        let error = AcpProtocolError::WriteFailure { message: reason };
        if let Some(incoming) = self.inner.incoming.upgrade() {
            fail_connection(&self.inner, &incoming, error).await;
            return;
        }
        let cause = AcpCloseCause::from_error(&error);
        let reason = error.to_string();
        if self.inner.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        *self.inner.close_reason.lock().await = Some((reason.clone(), cause));
        self.inner.closed_signal.cancel();
        let pending = std::mem::take(&mut *self.inner.pending());
        for (_, request) in pending {
            let _ = request.responder.send(Err(AcpProtocolError::Closed {
                reason: reason.clone(),
                cause,
            }));
        }
    }

    /// Whether the transport has failed or closed and can no longer serve requests.
    #[must_use]
    pub fn is_closed(&self) -> bool {
        self.inner.closed.load(Ordering::SeqCst)
    }

    pub async fn request(&self, method: &str, params: Value) -> Result<Value, AcpProtocolError> {
        let mut receipt = self.start_request(method, params).await?;
        receipt
            .written()
            .await
            .map_err(AcpRequestWriteFailure::into_error)?;
        receipt.response().await
    }

    #[cfg(test)]
    pub(crate) async fn pending_request_count(&self) -> usize {
        self.inner.pending().len()
    }

    pub async fn start_request(
        &self,
        method: &str,
        params: Value,
    ) -> Result<AcpRequestReceipt, AcpProtocolError> {
        self.ensure_open().await?;
        let request_id = self.inner.next_request_id.fetch_add(1, Ordering::SeqCst);
        let correlation_id = request_id.to_string();
        let payload = json!({
            "jsonrpc": "2.0",
            "id": request_id,
            "method": method,
            "params": params,
        });
        let mut bytes =
            serde_json::to_vec(&payload).map_err(|error| AcpProtocolError::InvalidMessage {
                message: error.to_string(),
            })?;
        bytes.push(b'\n');
        let (responder, receiver) = oneshot::channel();
        let (written, write_confirmation) = oneshot::channel();
        let registered = {
            let mut pending = self.inner.pending();
            if self.inner.closed.load(Ordering::SeqCst) {
                false
            } else {
                pending.insert(
                    correlation_id.clone(),
                    PendingRequest {
                        method: method.to_owned(),
                        responder,
                    },
                );
                true
            }
        };
        if !registered {
            let (reason, cause) = self.close_reason().await;
            return Err(AcpProtocolError::Closed { reason, cause });
        }
        let mut registration = PendingResponseRegistration {
            inner: self.inner.clone(),
            correlation_id: Some(correlation_id.clone()),
        };
        if self
            .inner
            .writer
            .send(WriterMessage::EncodedRequest {
                bytes,
                written,
                cancel: None,
                publish_hook: None,
            })
            .is_err()
        {
            registration.remove();
            let (reason, cause) = self.close_reason().await;
            return Err(AcpProtocolError::Closed { reason, cause });
        }
        Ok(AcpRequestReceipt {
            written: Some(write_confirmation),
            response: receiver,
            registration,
        })
    }

    pub async fn notify(&self, method: &str, params: Value) -> Result<(), AcpProtocolError> {
        self.ensure_open().await?;
        self.inner
            .writer
            .send(WriterMessage::Json(json!({
                "jsonrpc": "2.0",
                "method": method,
                "params": params,
            })))
            .map_err(|_| AcpProtocolError::Closed {
                reason: "writer dropped".to_owned(),
                cause: AcpCloseCause::ConnectionClosed,
            })
    }

    pub async fn respond(&self, wire_id: Value, result: Value) -> Result<(), AcpProtocolError> {
        self.ensure_open().await?;
        self.inner
            .writer
            .send(WriterMessage::Json(json!({
                "jsonrpc": "2.0",
                "id": wire_id,
                "result": result,
            })))
            .map_err(|_| AcpProtocolError::Closed {
                reason: "writer dropped".to_owned(),
                cause: AcpCloseCause::ConnectionClosed,
            })
    }

    /// Synchronously enqueues a JSON-RPC response onto the writer task's unbounded channel without
    /// blocking on stdin I/O, returning a oneshot that resolves once `write_all` + `flush` finish.
    /// Callers may invoke this while holding a fast generation lock to prevent a racing wire-ID
    /// replacement from slipping between validation and enqueue, then drop the lock before
    /// awaiting [`Self::await_response_flushed`] (#451, #456).
    pub fn enqueue_response(
        &self,
        wire_id: Value,
        result: Value,
    ) -> Result<oneshot::Receiver<Result<(), AcpRequestWriteFailure>>, AcpProtocolError> {
        self.enqueue_response_cancellable(wire_id, result, None)
    }

    /// Synchronously enqueues a JSON-RPC response carrying an optional cancellation token checked
    /// by the writer task right before writing byte 0, so a superseded reply already queued
    /// behind an earlier frame still writes zero bytes (#451, #456).
    pub fn enqueue_response_cancellable(
        &self,
        wire_id: Value,
        result: Value,
        cancel: Option<CancellationToken>,
    ) -> Result<oneshot::Receiver<Result<(), AcpRequestWriteFailure>>, AcpProtocolError> {
        self.enqueue_response_cancellable_with_hook(wire_id, result, cancel, None)
    }

    pub fn enqueue_response_cancellable_with_hook(
        &self,
        wire_id: Value,
        result: Value,
        cancel: Option<CancellationToken>,
        publish_hook: Option<AcpReplyPublishHook>,
    ) -> Result<oneshot::Receiver<Result<(), AcpRequestWriteFailure>>, AcpProtocolError> {
        if self.inner.closed.load(Ordering::SeqCst) {
            return Err(AcpProtocolError::Closed {
                reason: "connection closed".to_owned(),
                cause: AcpCloseCause::ConnectionClosed,
            });
        }
        let mut bytes = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": wire_id,
            "result": result,
        }))
        .map_err(|error| AcpProtocolError::InvalidMessage {
            message: error.to_string(),
        })?;
        bytes.push(b'\n');
        let (tx, rx) = oneshot::channel();
        self.inner
            .writer
            .send(WriterMessage::EncodedRequest {
                bytes,
                written: tx,
                cancel,
                publish_hook,
            })
            .map_err(|_| AcpProtocolError::Closed {
                reason: "writer dropped".to_owned(),
                cause: AcpCloseCause::ConnectionClosed,
            })?;
        Ok(rx)
    }

    pub async fn await_response_flushed(
        &self,
        rx: oneshot::Receiver<Result<(), AcpRequestWriteFailure>>,
    ) -> Result<(), AcpProtocolError> {
        match rx.await {
            Ok(Ok(())) => Ok(()),
            Ok(Err(failure)) => Err(failure.error),
            Err(_) => {
                let (reason, cause) = self.close_reason().await;
                Err(AcpProtocolError::Closed { reason, cause })
            }
        }
    }

    /// Sends a JSON-RPC response and waits for the writer task to finish `write_all` + `flush`
    /// on the child stdin pipe before returning, so broken-pipe failures are reported instead of
    /// emitting a fake `request.resolved` / `user-input.resolved` event (#451, #456).
    pub async fn respond_flushed(
        &self,
        wire_id: Value,
        result: Value,
    ) -> Result<(), AcpProtocolError> {
        self.ensure_open().await?;
        let rx = self.enqueue_response(wire_id, result)?;
        self.await_response_flushed(rx).await
    }

    pub async fn respond_cancellable(
        &self,
        wire_id: Value,
        result: Value,
        cancel: Option<CancellationToken>,
    ) -> Result<(), AcpProtocolError> {
        self.ensure_open().await?;
        let _rx = self.enqueue_response_cancellable(wire_id, result, cancel)?;
        Ok(())
    }

    pub async fn respond_error(
        &self,
        wire_id: Value,
        error: JsonRpcErrorShape,
    ) -> Result<(), AcpProtocolError> {
        self.respond_error_cancellable(wire_id, error, None).await
    }

    pub fn enqueue_response_error_cancellable(
        &self,
        wire_id: Value,
        error: JsonRpcErrorShape,
        cancel: Option<CancellationToken>,
    ) -> Result<oneshot::Receiver<Result<(), AcpRequestWriteFailure>>, AcpProtocolError> {
        if self.inner.closed.load(Ordering::SeqCst) {
            return Err(AcpProtocolError::Closed {
                reason: "connection closed".to_owned(),
                cause: AcpCloseCause::ConnectionClosed,
            });
        }
        let mut bytes = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": wire_id,
            "error": {
                "code": error.code,
                "message": error.message,
                "data": error.data,
            },
        }))
        .map_err(|err| AcpProtocolError::InvalidMessage {
            message: err.to_string(),
        })?;
        bytes.push(b'\n');
        let (tx, rx) = oneshot::channel();
        self.inner
            .writer
            .send(WriterMessage::EncodedRequest {
                bytes,
                written: tx,
                cancel,
                publish_hook: None,
            })
            .map_err(|_| AcpProtocolError::Closed {
                reason: "writer dropped".to_owned(),
                cause: AcpCloseCause::ConnectionClosed,
            })?;
        Ok(rx)
    }

    pub async fn respond_error_cancellable(
        &self,
        wire_id: Value,
        error: JsonRpcErrorShape,
        cancel: Option<CancellationToken>,
    ) -> Result<(), AcpProtocolError> {
        self.ensure_open().await?;
        let _rx = self.enqueue_response_error_cancellable(wire_id, error, cancel)?;
        Ok(())
    }
    async fn ensure_open(&self) -> Result<(), AcpProtocolError> {
        if self.inner.closed.load(Ordering::SeqCst) {
            let (reason, cause) = self.close_reason().await;
            Err(AcpProtocolError::Closed { reason, cause })
        } else {
            Ok(())
        }
    }

    async fn close_reason(&self) -> (String, AcpCloseCause) {
        self.inner
            .close_reason
            .lock()
            .await
            .clone()
            .unwrap_or_else(|| ("closed".to_owned(), AcpCloseCause::ConnectionClosed))
    }
}

async fn write_all_counted<W: AsyncWrite + Unpin>(
    sink: &mut W,
    bytes: &[u8],
    bytes_written: &mut usize,
) -> Result<(), io::Error> {
    while *bytes_written < bytes.len() {
        match sink.write(&bytes[*bytes_written..]).await {
            Ok(0) => {
                return Err(io::Error::new(
                    io::ErrorKind::WriteZero,
                    "failed to write whole buffer",
                ));
            }
            Ok(written) => *bytes_written += written,
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

struct StdoutRpcEnvelope {
    id: Option<Value>,
    method: Option<String>,
    params: Option<Value>,
    result: Option<Value>,
    error: Option<Value>,
}

struct SessionUpdateObjectStrippingArgs(Value);

impl<'de> Deserialize<'de> for SessionUpdateObjectStrippingArgs {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct UpdateVisitor;

        impl<'de> Visitor<'de> for UpdateVisitor {
            type Value = SessionUpdateObjectStrippingArgs;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("a JSON value for session/update params.update")
            }

            fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
            where
                A: MapAccess<'de>,
            {
                let mut out = Map::new();
                while let Some(key) = map.next_key::<String>()? {
                    if key == "args" {
                        let _ = map.next_value::<IgnoredAny>()?;
                    } else {
                        let value = map.next_value::<Value>()?;
                        out.insert(key, value);
                    }
                }
                Ok(SessionUpdateObjectStrippingArgs(Value::Object(out)))
            }

            fn visit_bool<E>(self, v: bool) -> Result<Self::Value, E> {
                Ok(SessionUpdateObjectStrippingArgs(Value::Bool(v)))
            }

            fn visit_i64<E>(self, v: i64) -> Result<Self::Value, E> {
                Ok(SessionUpdateObjectStrippingArgs(Value::from(v)))
            }

            fn visit_u64<E>(self, v: u64) -> Result<Self::Value, E> {
                Ok(SessionUpdateObjectStrippingArgs(Value::from(v)))
            }

            fn visit_f64<E>(self, v: f64) -> Result<Self::Value, E> {
                Ok(SessionUpdateObjectStrippingArgs(Value::from(v)))
            }

            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                Ok(SessionUpdateObjectStrippingArgs(Value::String(
                    v.to_owned(),
                )))
            }

            fn visit_string<E>(self, v: String) -> Result<Self::Value, E> {
                Ok(SessionUpdateObjectStrippingArgs(Value::String(v)))
            }

            fn visit_none<E>(self) -> Result<Self::Value, E> {
                Ok(SessionUpdateObjectStrippingArgs(Value::Null))
            }

            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(SessionUpdateObjectStrippingArgs(Value::Null))
            }

            fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
            where
                A: de::SeqAccess<'de>,
            {
                let mut items = Vec::new();
                while let Some(item) = seq.next_element::<Value>()? {
                    items.push(item);
                }
                Ok(SessionUpdateObjectStrippingArgs(Value::Array(items)))
            }
        }

        deserializer.deserialize_any(UpdateVisitor)
    }
}

struct ParamsStrippingUpdateArgs(Value);

impl<'de> Deserialize<'de> for ParamsStrippingUpdateArgs {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct ParamsVisitor;

        impl<'de> Visitor<'de> for ParamsVisitor {
            type Value = ParamsStrippingUpdateArgs;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("a JSON value for JSON-RPC params")
            }

            fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
            where
                A: MapAccess<'de>,
            {
                let mut out = Map::new();
                while let Some(key) = map.next_key::<String>()? {
                    if key == "update" {
                        let update = map.next_value::<SessionUpdateObjectStrippingArgs>()?;
                        out.insert(key, update.0);
                    } else {
                        let value = map.next_value::<Value>()?;
                        out.insert(key, value);
                    }
                }
                Ok(ParamsStrippingUpdateArgs(Value::Object(out)))
            }

            fn visit_bool<E>(self, v: bool) -> Result<Self::Value, E> {
                Ok(ParamsStrippingUpdateArgs(Value::Bool(v)))
            }

            fn visit_i64<E>(self, v: i64) -> Result<Self::Value, E> {
                Ok(ParamsStrippingUpdateArgs(Value::from(v)))
            }

            fn visit_u64<E>(self, v: u64) -> Result<Self::Value, E> {
                Ok(ParamsStrippingUpdateArgs(Value::from(v)))
            }

            fn visit_f64<E>(self, v: f64) -> Result<Self::Value, E> {
                Ok(ParamsStrippingUpdateArgs(Value::from(v)))
            }

            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                Ok(ParamsStrippingUpdateArgs(Value::String(v.to_owned())))
            }

            fn visit_string<E>(self, v: String) -> Result<Self::Value, E> {
                Ok(ParamsStrippingUpdateArgs(Value::String(v)))
            }

            fn visit_none<E>(self) -> Result<Self::Value, E> {
                Ok(ParamsStrippingUpdateArgs(Value::Null))
            }

            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(ParamsStrippingUpdateArgs(Value::Null))
            }

            fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
            where
                A: de::SeqAccess<'de>,
            {
                let mut items = Vec::new();
                while let Some(item) = seq.next_element::<Value>()? {
                    items.push(item);
                }
                Ok(ParamsStrippingUpdateArgs(Value::Array(items)))
            }
        }

        deserializer.deserialize_any(ParamsVisitor)
    }
}

impl<'de> Deserialize<'de> for StdoutRpcEnvelope {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct EnvelopeVisitor;

        impl<'de> Visitor<'de> for EnvelopeVisitor {
            type Value = StdoutRpcEnvelope;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("JSON-RPC payload must be an object")
            }

            fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
            where
                A: MapAccess<'de>,
            {
                let mut id = None;
                let mut method = None;
                let mut params = None;
                let mut result = None;
                let mut error = None;
                while let Some(key) = map.next_key::<String>()? {
                    match key.as_str() {
                        "id" => id = Some(map.next_value::<Value>()?),
                        "method" => {
                            let val = map.next_value::<Value>()?;
                            method = val.as_str().map(str::to_owned);
                        }
                        "params" => {
                            params = Some(map.next_value::<ParamsStrippingUpdateArgs>()?.0);
                        }
                        "result" => result = Some(map.next_value::<Value>()?),
                        "error" => error = Some(map.next_value::<Value>()?),
                        _ => {
                            let _ = map.next_value::<IgnoredAny>()?;
                        }
                    }
                }
                Ok(StdoutRpcEnvelope {
                    id,
                    method,
                    params,
                    result,
                    error,
                })
            }
        }

        deserializer.deserialize_map(EnvelopeVisitor)
    }
}

#[derive(Debug, Default)]
struct OversizedPrefixInfo {
    top_level_method: Option<String>,
    has_top_level_id: bool,
    has_top_level_response_field: bool,
    has_duplicate_top_level_key: bool,
    malformed_before_cut: bool,
    session_id: Option<String>,
    raw_session_update: Option<String>,
    tool_call_id: Option<String>,
}

impl OversizedPrefixInfo {
    fn is_drainable_session_update(&self) -> bool {
        self.top_level_method.as_deref() == Some("session/update")
            && !self.has_top_level_id
            && !self.has_top_level_response_field
            && !self.has_duplicate_top_level_key
            && !self.malformed_before_cut
    }
}

fn allowlisted_method(raw: Option<&str>) -> &'static str {
    match raw {
        Some("session/update") => "session/update",
        Some("session/prompt") => "session/prompt",
        Some("session/new") => "session/new",
        Some("session/load") => "session/load",
        Some("session/resume") => "session/resume",
        Some("session/cancel") => "session/cancel",
        Some("session/request_permission") => "session/request_permission",
        Some("initialize") => "initialize",
        Some("authenticate") => "authenticate",
        Some(_) => "other",
        None => "unknown",
    }
}

fn allowlisted_session_update(raw: Option<&str>) -> &'static str {
    match raw {
        Some("agent_message_chunk") => "agent_message_chunk",
        Some("agent_thought_chunk") => "agent_thought_chunk",
        Some("user_message_chunk") => "user_message_chunk",
        Some("tool_call") => "tool_call",
        Some("tool_call_update") => "tool_call_update",
        Some("plan") => "plan",
        Some("available_commands_update") => "available_commands_update",
        Some("current_mode_update") => "current_mode_update",
        Some("config_option_update") => "config_option_update",
        Some("session_info_update") => "session_info_update",
        Some("usage_update") => "usage_update",
        Some(_) => "other",
        None => "unknown",
    }
}

fn allowlisted_session_update_opt(raw: Option<&str>) -> Option<String> {
    match allowlisted_session_update(raw) {
        "other" | "unknown" => None,
        known => Some(known.to_owned()),
    }
}

enum JsonStringRead {
    Complete(Option<String>),
    Truncated,
    Malformed,
}

fn decode_hex4(bytes: &[u8]) -> Option<u16> {
    if bytes.len() < 4 {
        return None;
    }
    let mut val = 0_u16;
    for &b in &bytes[..4] {
        let digit = match b {
            b'0'..=b'9' => u16::from(b - b'0'),
            b'a'..=b'f' => u16::from(b - b'a' + 10),
            b'A'..=b'F' => u16::from(b - b'A' + 10),
            _ => return None,
        };
        val = (val << 4) | digit;
    }
    Some(val)
}

/// Decodes a JSON string starting right at its opening `"` inside `prefix`.
/// Returns `Complete(Some(s))` when `s.len() <= max_capture`, `Complete(None)` for longer valid
/// strings whose closing `"` appears before the end of `prefix`, `Truncated` when the prefix cut
/// falls inside the string, and `Malformed` on invalid escapes or control chars.
fn read_json_string(prefix: &[u8], pos: &mut usize, max_capture: usize) -> JsonStringRead {
    if *pos >= prefix.len() || prefix[*pos] != b'"' {
        return JsonStringRead::Malformed;
    }
    *pos += 1;
    let mut out = String::new();
    let mut overflow = false;
    while *pos < prefix.len() {
        let b = prefix[*pos];
        if b == b'"' {
            *pos += 1;
            return JsonStringRead::Complete((!overflow).then_some(out));
        }
        if b < 0x20 {
            return JsonStringRead::Malformed;
        }
        if b == b'\\' {
            *pos += 1;
            if *pos >= prefix.len() {
                return JsonStringRead::Truncated;
            }
            let esc = prefix[*pos];
            *pos += 1;
            let ch = match esc {
                b'"' => '"',
                b'\\' => '\\',
                b'/' => '/',
                b'b' => '\u{0008}',
                b'f' => '\u{000C}',
                b'n' => '\n',
                b'r' => '\r',
                b't' => '\t',
                b'u' => {
                    if *pos + 4 > prefix.len() {
                        return JsonStringRead::Truncated;
                    }
                    let Some(first) = decode_hex4(&prefix[*pos..*pos + 4]) else {
                        return JsonStringRead::Malformed;
                    };
                    *pos += 4;
                    if (0xD800..=0xDBFF).contains(&first) {
                        if *pos + 6 > prefix.len() {
                            return JsonStringRead::Truncated;
                        }
                        if prefix[*pos] != b'\\' || prefix[*pos + 1] != b'u' {
                            return JsonStringRead::Malformed;
                        }
                        let Some(second) = decode_hex4(&prefix[*pos + 2..*pos + 6]) else {
                            return JsonStringRead::Malformed;
                        };
                        if !(0xDC00..=0xDFFF).contains(&second) {
                            return JsonStringRead::Malformed;
                        }
                        *pos += 6;
                        let code = 0x10000
                            + ((u32::from(first) - 0xD800) << 10)
                            + (u32::from(second) - 0xDC00);
                        let Some(decoded) = char::from_u32(code) else {
                            return JsonStringRead::Malformed;
                        };
                        decoded
                    } else if (0xDC00..=0xDFFF).contains(&first) {
                        return JsonStringRead::Malformed;
                    } else {
                        let Some(decoded) = char::from_u32(u32::from(first)) else {
                            return JsonStringRead::Malformed;
                        };
                        decoded
                    }
                }
                _ => return JsonStringRead::Malformed,
            };
            if !overflow {
                if out.len() + ch.len_utf8() <= max_capture {
                    out.push(ch);
                } else {
                    overflow = true;
                }
            }
            continue;
        }
        if b < 0x80 {
            *pos += 1;
            if !overflow {
                if out.len() < max_capture {
                    out.push(char::from(b));
                } else {
                    overflow = true;
                }
            }
            continue;
        }
        // Multi-byte UTF-8 sequence; handle truncation cleanly at the 4 KiB prefix cut.
        let rest = &prefix[*pos..];
        match std::str::from_utf8(rest) {
            Ok(valid) => {
                let ch = valid.chars().next().unwrap();
                *pos += ch.len_utf8();
                if !overflow {
                    if out.len() + ch.len_utf8() <= max_capture {
                        out.push(ch);
                    } else {
                        overflow = true;
                    }
                }
            }
            Err(err) => {
                if err.valid_up_to() > 0 {
                    let valid = &rest[..err.valid_up_to()];
                    let ch = std::str::from_utf8(valid).unwrap().chars().next().unwrap();
                    *pos += ch.len_utf8();
                    if !overflow {
                        if out.len() + ch.len_utf8() <= max_capture {
                            out.push(ch);
                        } else {
                            overflow = true;
                        }
                    }
                } else if err.error_len().is_none() {
                    return JsonStringRead::Truncated;
                } else {
                    return JsonStringRead::Malformed;
                }
            }
        }
    }
    JsonStringRead::Truncated
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ContainerKind {
    RootObject,
    ParamsObject,
    UpdateObject,
    OtherObject,
    Array,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Expect {
    KeyOrEnd,
    Colon,
    Value,
    CommaOrEnd,
}

struct ContainerFrame {
    kind: ContainerKind,
    expect: Expect,
    current_key: Option<String>,
}

fn skip_json_ws(prefix: &[u8], pos: &mut usize) {
    while *pos < prefix.len() && matches!(prefix[*pos], b' ' | b'\t' | b'\r' | b'\n') {
        *pos += 1;
    }
}

/// Depth-aware JSON prefix inspector for oversized stdout frames (4 KiB max).
fn inspect_oversized_prefix(prefix: &[u8]) -> OversizedPrefixInfo {
    let mut info = OversizedPrefixInfo::default();
    let mut pos = 0;
    skip_json_ws(prefix, &mut pos);
    if pos >= prefix.len() || prefix[pos] != b'{' {
        info.malformed_before_cut = true;
        return info;
    }
    pos += 1;

    let mut stack = vec![ContainerFrame {
        kind: ContainerKind::RootObject,
        expect: Expect::KeyOrEnd,
        current_key: None,
    }];
    let mut seen_top_level_keys: HashSet<String> = HashSet::new();

    while let Some(frame) = stack.last_mut() {
        skip_json_ws(prefix, &mut pos);
        if pos >= prefix.len() {
            break;
        }
        let b = prefix[pos];
        match frame.expect {
            Expect::KeyOrEnd => {
                if b == b'}' {
                    pos += 1;
                    stack.pop();
                    if let Some(parent) = stack.last_mut() {
                        parent.expect = Expect::CommaOrEnd;
                        parent.current_key = None;
                    }
                    continue;
                }
                if b != b'"' {
                    info.malformed_before_cut = true;
                    break;
                }
                match read_json_string(prefix, &mut pos, 256) {
                    JsonStringRead::Complete(key_opt) => {
                        if frame.kind == ContainerKind::RootObject {
                            if let Some(ref key) = key_opt {
                                if !seen_top_level_keys.insert(key.clone()) {
                                    info.has_duplicate_top_level_key = true;
                                }
                                match key.as_str() {
                                    "id" => info.has_top_level_id = true,
                                    "result" | "error" => info.has_top_level_response_field = true,
                                    _ => {}
                                }
                            } else {
                                // Oversized top-level key (>256 bytes) is unexpected for ACP.
                                info.malformed_before_cut = true;
                                break;
                            }
                        }
                        frame.current_key = key_opt;
                        frame.expect = Expect::Colon;
                    }
                    JsonStringRead::Truncated => break,
                    JsonStringRead::Malformed => {
                        info.malformed_before_cut = true;
                        break;
                    }
                }
            }
            Expect::Colon => {
                if b != b':' {
                    info.malformed_before_cut = true;
                    break;
                }
                pos += 1;
                frame.expect = Expect::Value;
            }
            Expect::CommaOrEnd => {
                let closing = if frame.kind == ContainerKind::Array {
                    b']'
                } else {
                    b'}'
                };
                if b == closing {
                    pos += 1;
                    stack.pop();
                    if let Some(parent) = stack.last_mut() {
                        parent.expect = Expect::CommaOrEnd;
                        parent.current_key = None;
                    }
                    continue;
                }
                if b != b',' {
                    info.malformed_before_cut = true;
                    break;
                }
                pos += 1;
                frame.expect = if frame.kind == ContainerKind::Array {
                    Expect::Value
                } else {
                    Expect::KeyOrEnd
                };
                frame.current_key = None;
            }
            Expect::Value => {
                if frame.kind == ContainerKind::Array && b == b']' {
                    pos += 1;
                    stack.pop();
                    if let Some(parent) = stack.last_mut() {
                        parent.expect = Expect::CommaOrEnd;
                        parent.current_key = None;
                    }
                    continue;
                }
                match b {
                    b'{' => {
                        pos += 1;
                        let child_kind = match (frame.kind, frame.current_key.as_deref()) {
                            (ContainerKind::RootObject, Some("params")) => {
                                ContainerKind::ParamsObject
                            }
                            (ContainerKind::ParamsObject, Some("update")) => {
                                ContainerKind::UpdateObject
                            }
                            _ => ContainerKind::OtherObject,
                        };
                        frame.expect = Expect::CommaOrEnd;
                        stack.push(ContainerFrame {
                            kind: child_kind,
                            expect: Expect::KeyOrEnd,
                            current_key: None,
                        });
                    }
                    b'[' => {
                        pos += 1;
                        frame.expect = Expect::CommaOrEnd;
                        stack.push(ContainerFrame {
                            kind: ContainerKind::Array,
                            expect: Expect::Value,
                            current_key: None,
                        });
                    }
                    b'"' => match read_json_string(prefix, &mut pos, 256) {
                        JsonStringRead::Complete(val_opt) => {
                            if let Some(val) = val_opt {
                                match (frame.kind, frame.current_key.as_deref()) {
                                    (ContainerKind::RootObject, Some("method")) => {
                                        info.top_level_method = Some(val);
                                    }
                                    (ContainerKind::ParamsObject, Some("sessionId")) => {
                                        info.session_id = Some(val);
                                    }
                                    (ContainerKind::UpdateObject, Some("sessionUpdate")) => {
                                        info.raw_session_update = Some(val);
                                    }
                                    (ContainerKind::UpdateObject, Some("toolCallId")) => {
                                        info.tool_call_id = Some(val);
                                    }
                                    _ => {}
                                }
                            }
                            frame.expect = Expect::CommaOrEnd;
                            frame.current_key = None;
                        }
                        JsonStringRead::Truncated => break,
                        JsonStringRead::Malformed => {
                            info.malformed_before_cut = true;
                            break;
                        }
                    },
                    b't' => {
                        if pos + 4 > prefix.len() {
                            break;
                        }
                        if &prefix[pos..pos + 4] != b"true" {
                            info.malformed_before_cut = true;
                            break;
                        }
                        pos += 4;
                        frame.expect = Expect::CommaOrEnd;
                        frame.current_key = None;
                    }
                    b'f' => {
                        if pos + 5 > prefix.len() {
                            break;
                        }
                        if &prefix[pos..pos + 5] != b"false" {
                            info.malformed_before_cut = true;
                            break;
                        }
                        pos += 5;
                        frame.expect = Expect::CommaOrEnd;
                        frame.current_key = None;
                    }
                    b'n' => {
                        if pos + 4 > prefix.len() {
                            break;
                        }
                        if &prefix[pos..pos + 4] != b"null" {
                            info.malformed_before_cut = true;
                            break;
                        }
                        pos += 4;
                        frame.expect = Expect::CommaOrEnd;
                        frame.current_key = None;
                    }
                    b'-' | b'0'..=b'9' => {
                        while pos < prefix.len()
                            && matches!(prefix[pos], b'0'..=b'9' | b'-' | b'+' | b'.' | b'e' | b'E')
                        {
                            pos += 1;
                        }
                        if pos >= prefix.len() {
                            break;
                        }
                        frame.expect = Expect::CommaOrEnd;
                        frame.current_key = None;
                    }
                    _ => {
                        info.malformed_before_cut = true;
                        break;
                    }
                }
            }
        }
    }

    if stack.is_empty() {
        skip_json_ws(prefix, &mut pos);
        if pos < prefix.len() {
            info.malformed_before_cut = true;
        }
    }

    info
}

fn deduplicated_pending_methods(inner: &Inner) -> String {
    let methods: BTreeSet<String> = inner
        .pending()
        .values()
        .map(|pending| allowlisted_method(Some(pending.method.as_str())).to_owned())
        .collect();
    methods.into_iter().collect::<Vec<_>>().join(", ")
}

enum StdoutReadOutcome {
    Eof,
    Line(Vec<u8>),
    Oversized {
        prefix: Vec<u8>,
        bytes_seen: usize,
        lf_observed: bool,
    },
}

async fn read_stdout_frame<R: AsyncRead + Unpin>(
    reader: &mut BufReader<R>,
    max_bytes: usize,
    max_drain_bytes: usize,
) -> Result<StdoutReadOutcome, AcpProtocolError> {
    let mut bytes = Vec::new();
    loop {
        let buf = reader
            .fill_buf()
            .await
            .map_err(|error| AcpProtocolError::ReadFailure {
                stream: "stdout",
                message: error.to_string(),
            })?;
        if buf.is_empty() {
            if bytes.is_empty() {
                return Ok(StdoutReadOutcome::Eof);
            }
            trim_trailing_cr_in_place(&mut bytes);
            if bytes.len() > max_bytes {
                let prefix_len = bytes.len().min(OVERSIZED_PREFIX_INSPECT_BYTES);
                let prefix = bytes[..prefix_len].to_vec();
                let bytes_seen = bytes.len();
                return Ok(StdoutReadOutcome::Oversized {
                    prefix,
                    bytes_seen,
                    lf_observed: false,
                });
            }
            return Ok(StdoutReadOutcome::Line(bytes));
        }
        if let Some(newline_pos) = buf.iter().position(|&b| b == b'\n') {
            let chunk = &buf[..newline_pos];
            // Allow exact max_bytes plus a single trailing '\r' before '\n'.
            let total_before_lf = bytes.len().saturating_add(chunk.len());
            let trailing_cr =
                chunk.last().copied().or_else(|| bytes.last().copied()) == Some(b'\r');
            let content_len = if trailing_cr && total_before_lf > 0 {
                total_before_lf - 1
            } else {
                total_before_lf
            };
            if content_len > max_bytes {
                let mut prefix = Vec::with_capacity(OVERSIZED_PREFIX_INSPECT_BYTES);
                let take_from_bytes = bytes.len().min(OVERSIZED_PREFIX_INSPECT_BYTES);
                prefix.extend_from_slice(&bytes[..take_from_bytes]);
                if prefix.len() < OVERSIZED_PREFIX_INSPECT_BYTES {
                    let need = OVERSIZED_PREFIX_INSPECT_BYTES - prefix.len();
                    let take_from_chunk = chunk.len().min(need);
                    prefix.extend_from_slice(&chunk[..take_from_chunk]);
                }
                reader.consume(newline_pos + 1);
                return Ok(StdoutReadOutcome::Oversized {
                    prefix,
                    bytes_seen: total_before_lf,
                    lf_observed: true,
                });
            }
            bytes.extend_from_slice(chunk);
            reader.consume(newline_pos + 1);
            trim_trailing_cr_in_place(&mut bytes);
            return Ok(StdoutReadOutcome::Line(bytes));
        }

        // No '\n' in this chunk.
        let buf_len = buf.len();
        let projected = bytes.len().saturating_add(buf_len);
        // Only a single trailing '\r' right at max_bytes + 1 can still fit once '\n' arrives next.
        let allowed_pending_cr =
            projected == max_bytes.saturating_add(1) && buf[buf_len - 1] == b'\r';
        if projected > max_bytes && !allowed_pending_cr {
            let mut prefix = Vec::with_capacity(OVERSIZED_PREFIX_INSPECT_BYTES);
            let take_from_bytes = bytes.len().min(OVERSIZED_PREFIX_INSPECT_BYTES);
            prefix.extend_from_slice(&bytes[..take_from_bytes]);
            if prefix.len() < OVERSIZED_PREFIX_INSPECT_BYTES {
                let need = OVERSIZED_PREFIX_INSPECT_BYTES - prefix.len();
                let take_from_chunk = buf_len.min(need);
                prefix.extend_from_slice(&buf[..take_from_chunk]);
            }
            reader.consume(buf_len);
            let mut bytes_seen = projected;
            let mut lf_observed = false;
            // When max_bytes < 4 KiB and reads arrive in short chunks, keep filling the 4 KiB
            // inspection prefix until '\n', EOF, prefix cap, or drain cap so classification does
            // not depend on chunk boundaries.
            while prefix.len() < OVERSIZED_PREFIX_INSPECT_BYTES && bytes_seen <= max_drain_bytes {
                let next_buf =
                    reader
                        .fill_buf()
                        .await
                        .map_err(|error| AcpProtocolError::ReadFailure {
                            stream: "stdout",
                            message: error.to_string(),
                        })?;
                if next_buf.is_empty() {
                    break;
                }
                if let Some(newline_pos) = next_buf.iter().position(|&b| b == b'\n') {
                    let chunk = &next_buf[..newline_pos];
                    let need = OVERSIZED_PREFIX_INSPECT_BYTES - prefix.len();
                    prefix.extend_from_slice(&chunk[..chunk.len().min(need)]);
                    bytes_seen = bytes_seen.saturating_add(newline_pos);
                    reader.consume(newline_pos + 1);
                    lf_observed = true;
                    break;
                }
                let next_len = next_buf.len();
                let need = OVERSIZED_PREFIX_INSPECT_BYTES - prefix.len();
                prefix.extend_from_slice(&next_buf[..next_len.min(need)]);
                bytes_seen = bytes_seen.saturating_add(next_len);
                reader.consume(next_len);
            }
            return Ok(StdoutReadOutcome::Oversized {
                prefix,
                bytes_seen,
                lf_observed,
            });
        }
        bytes.extend_from_slice(buf);
        reader.consume(buf_len);
    }
}

async fn drain_oversized_until_lf<R: AsyncRead + Unpin>(
    reader: &mut BufReader<R>,
    initial_bytes_seen: usize,
    max_drain_bytes: usize,
) -> Result<(usize, bool), AcpProtocolError> {
    let mut bytes_seen = initial_bytes_seen;
    if bytes_seen > max_drain_bytes {
        return Ok((bytes_seen, false));
    }
    loop {
        let buf = reader
            .fill_buf()
            .await
            .map_err(|error| AcpProtocolError::ReadFailure {
                stream: "stdout",
                message: error.to_string(),
            })?;
        if buf.is_empty() {
            return Ok((bytes_seen, false));
        }
        if let Some(newline_pos) = buf.iter().position(|&b| b == b'\n') {
            bytes_seen = bytes_seen.saturating_add(newline_pos);
            reader.consume(newline_pos + 1);
            return Ok((bytes_seen, true));
        }
        let buf_len = buf.len();
        bytes_seen = bytes_seen.saturating_add(buf_len);
        reader.consume(buf_len);
        if bytes_seen > max_drain_bytes {
            return Ok((bytes_seen, false));
        }
    }
}

async fn read_stdout_loop<R: AsyncRead + Unpin>(
    reader: &mut BufReader<R>,
    max_bytes: usize,
    max_drain_bytes: usize,
    inner: &Arc<Inner>,
    incoming: &mpsc::Sender<IncomingEvent>,
) -> Result<(), AcpProtocolError> {
    loop {
        match read_stdout_frame(reader, max_bytes, max_drain_bytes).await? {
            StdoutReadOutcome::Eof => {
                return Err(AcpProtocolError::Closed {
                    reason: "stdout ended".to_owned(),
                    cause: AcpCloseCause::ConnectionClosed,
                });
            }
            StdoutReadOutcome::Line(line_bytes) => {
                if line_bytes.iter().all(u8::is_ascii_whitespace) {
                    continue;
                }
                let envelope: StdoutRpcEnvelope = match serde_json::from_slice(&line_bytes) {
                    Ok(envelope) => envelope,
                    Err(slice_error) => {
                        if std::str::from_utf8(&line_bytes).is_err() {
                            let lossy = String::from_utf8_lossy(&line_bytes);
                            serde_json::from_str(&lossy).map_err(|error| {
                                AcpProtocolError::InvalidMessage {
                                    message: error.to_string(),
                                }
                            })?
                        } else {
                            return Err(AcpProtocolError::InvalidMessage {
                                message: slice_error.to_string(),
                            });
                        }
                    }
                };
                route_stdout_envelope(envelope, inner, incoming).await?;
            }
            StdoutReadOutcome::Oversized {
                prefix,
                mut bytes_seen,
                mut lf_observed,
            } => {
                let info = inspect_oversized_prefix(&prefix);
                let pending_methods = deduplicated_pending_methods(inner);
                let method = allowlisted_method(info.top_level_method.as_deref());
                let session_update = allowlisted_session_update(info.raw_session_update.as_deref());

                if info.is_drainable_session_update() {
                    if !lf_observed {
                        let (drained_bytes, drained_lf) =
                            drain_oversized_until_lf(reader, bytes_seen, max_drain_bytes).await?;
                        bytes_seen = drained_bytes;
                        lf_observed = drained_lf;
                    }
                    if lf_observed && bytes_seen <= max_drain_bytes {
                        tracing::warn!(
                            stream = "stdout",
                            maximum = max_bytes,
                            bytes_seen,
                            lf_observed = true,
                            method,
                            session_update,
                            pending_methods = %pending_methods,
                            "skipped oversized ACP session/update notification"
                        );
                        incoming
                            .send(IncomingEvent::SkippedOversizedNotification {
                                session_id: info.session_id,
                                session_update: allowlisted_session_update_opt(
                                    info.raw_session_update.as_deref(),
                                ),
                                tool_call_id: info.tool_call_id,
                                bytes_seen,
                            })
                            .await
                            .map_err(|_| AcpProtocolError::Closed {
                                reason: "incoming receiver dropped".to_owned(),
                                cause: AcpCloseCause::ConnectionClosed,
                            })?;
                        continue;
                    }
                }

                tracing::warn!(
                    stream = "stdout",
                    maximum = max_bytes,
                    bytes_seen,
                    lf_observed,
                    method,
                    session_update,
                    pending_methods = %pending_methods,
                    "ACP JSON-RPC stdout frame exceeded limit and closed connection"
                );
                return Err(AcpProtocolError::LineTooLong {
                    stream: "stdout",
                    maximum: max_bytes,
                });
            }
        }
    }
}

async fn route_stdout_envelope(
    envelope: StdoutRpcEnvelope,
    inner: &Arc<Inner>,
    incoming: &mpsc::Sender<IncomingEvent>,
) -> Result<(), AcpProtocolError> {
    if inner.closed.load(Ordering::SeqCst) {
        let (reason, cause) = inner
            .close_reason
            .lock()
            .await
            .clone()
            .unwrap_or_else(|| ("closed".to_owned(), AcpCloseCause::ConnectionClosed));
        return Err(AcpProtocolError::Closed { reason, cause });
    }
    if let Some(method) = envelope.method {
        if let Some(wire_id) = envelope.id {
            incoming
                .send(IncomingEvent::Request {
                    correlation_id: normalize_request_id(&wire_id)?,
                    wire_id,
                    method,
                    params: envelope.params.unwrap_or(Value::Null),
                })
                .await
                .map_err(|_| AcpProtocolError::Closed {
                    reason: "incoming receiver dropped".to_owned(),
                    cause: AcpCloseCause::ConnectionClosed,
                })?;
            return Ok(());
        }
        incoming
            .send(IncomingEvent::Notification {
                method,
                params: envelope.params.unwrap_or(Value::Null),
            })
            .await
            .map_err(|_| AcpProtocolError::Closed {
                reason: "incoming receiver dropped".to_owned(),
                cause: AcpCloseCause::ConnectionClosed,
            })?;
        return Ok(());
    }

    if let Some(wire_id) = envelope.id {
        let correlation_id = normalize_request_id(&wire_id)?;
        // Outbound ids are numbers: a string id answers none of them, whatever its text.
        let outbound = wire_id.is_number();
        let pending = outbound
            .then(|| inner.pending().remove(&correlation_id))
            .flatten();
        let Some(pending) = pending else {
            if outbound && is_stale_outbound_response(&correlation_id, inner) {
                return Ok(());
            }
            return Err(AcpProtocolError::UnknownResponse {
                request_id: correlation_id,
            });
        };
        if let Some(error) = envelope.error {
            let shape: JsonRpcErrorShape = match serde_json::from_value(error) {
                Ok(shape) => shape,
                Err(decode_error) => {
                    let message = decode_error.to_string();
                    let _ = pending
                        .responder
                        .send(Err(AcpProtocolError::InvalidMessage {
                            message: message.clone(),
                        }));
                    return Err(AcpProtocolError::InvalidMessage { message });
                }
            };
            let _ = incoming
                .send(IncomingEvent::ResponseObserved {
                    correlation_id: correlation_id.clone(),
                })
                .await;
            let _ = pending.responder.send(Err(AcpProtocolError::RemoteRequest {
                method: pending.method,
                request_id: correlation_id,
                code: shape.code,
                message: shape.message,
                data: shape.data,
            }));
            return Ok(());
        }
        let _ = incoming
            .send(IncomingEvent::ResponseObserved { correlation_id })
            .await;
        let _ = pending
            .responder
            .send(Ok(envelope.result.unwrap_or(Value::Null)));
        return Ok(());
    }

    Err(AcpProtocolError::InvalidMessage {
        message: "message was neither request, notification, nor response".to_owned(),
    })
}

#[cfg(test)]
async fn route_stdout_message(
    message: Value,
    inner: &Arc<Inner>,
    incoming: &mpsc::Sender<IncomingEvent>,
) -> Result<(), AcpProtocolError> {
    let Value::Object(mut object) = message else {
        return Err(AcpProtocolError::InvalidMessage {
            message: "JSON-RPC payload must be an object".to_owned(),
        });
    };
    let envelope = StdoutRpcEnvelope {
        id: object.remove("id"),
        method: object
            .remove("method")
            .and_then(|value| value.as_str().map(str::to_owned)),
        params: object.remove("params"),
        result: object.remove("result"),
        error: object.remove("error"),
    };
    route_stdout_envelope(envelope, inner, incoming).await
}

fn is_stale_outbound_response(correlation_id: &str, inner: &Inner) -> bool {
    correlation_id.parse::<u64>().is_ok_and(|request_id| {
        request_id > 0
            && correlation_id == request_id.to_string()
            && request_id < inner.next_request_id.load(Ordering::SeqCst)
    })
}

async fn read_stderr_loop<R: AsyncRead + Unpin>(
    reader: &mut BufReader<R>,
    max_bytes: usize,
    incoming: &mpsc::Sender<IncomingEvent>,
) -> Result<(), AcpProtocolError> {
    while let Some(line) = read_bounded_or_truncated_line(reader, max_bytes).await? {
        if line.trim().is_empty() {
            continue;
        }
        incoming
            .send(IncomingEvent::Stderr { message: line })
            .await
            .map_err(|_| AcpProtocolError::Closed {
                reason: "incoming receiver dropped".to_owned(),
                cause: AcpCloseCause::ConnectionClosed,
            })?;
    }
    Ok(())
}

#[cfg(test)]
async fn read_bounded_line<R: AsyncRead + Unpin>(
    reader: &mut BufReader<R>,
    max_bytes: usize,
    stream: &'static str,
) -> Result<Option<String>, AcpProtocolError> {
    match read_stdout_frame(reader, max_bytes, max_bytes).await {
        Ok(StdoutReadOutcome::Eof) => Ok(None),
        Ok(StdoutReadOutcome::Line(bytes)) => Ok(Some(bytes_to_lossy_string(bytes))),
        Ok(StdoutReadOutcome::Oversized { .. }) => Err(AcpProtocolError::LineTooLong {
            stream,
            maximum: max_bytes,
        }),
        Err(AcpProtocolError::ReadFailure { message, .. }) => {
            Err(AcpProtocolError::ReadFailure { stream, message })
        }
        Err(other) => Err(other),
    }
}

async fn read_bounded_or_truncated_line<R: AsyncRead + Unpin>(
    reader: &mut BufReader<R>,
    max_bytes: usize,
) -> Result<Option<String>, AcpProtocolError> {
    let mut bytes = Vec::new();
    let mut truncated = false;
    loop {
        let buf = reader
            .fill_buf()
            .await
            .map_err(|error| AcpProtocolError::ReadFailure {
                stream: "stderr",
                message: error.to_string(),
            })?;
        if buf.is_empty() {
            if bytes.is_empty() && !truncated {
                return Ok(None);
            }
            trim_trailing_cr_in_place(&mut bytes);
            let mut message = bytes_to_lossy_string(bytes);
            if truncated {
                message.push_str(" [truncated]");
            }
            return Ok(Some(message));
        }
        if let Some(newline_pos) = buf.iter().position(|&b| b == b'\n') {
            let chunk = &buf[..newline_pos];
            if !truncated {
                let remaining = max_bytes.saturating_sub(bytes.len());
                if chunk.len() <= remaining {
                    bytes.extend_from_slice(chunk);
                } else {
                    bytes.extend_from_slice(&chunk[..remaining]);
                    truncated = true;
                }
            }
            reader.consume(newline_pos + 1);
            trim_trailing_cr_in_place(&mut bytes);
            let mut message = bytes_to_lossy_string(bytes);
            if truncated {
                message.push_str(" [truncated]");
            }
            return Ok(Some(message));
        }
        let buf_len = buf.len();
        if !truncated {
            let remaining = max_bytes.saturating_sub(bytes.len());
            if buf_len <= remaining {
                bytes.extend_from_slice(buf);
            } else {
                bytes.extend_from_slice(&buf[..remaining]);
                truncated = true;
            }
        }
        reader.consume(buf_len);
    }
}

async fn fail_connection(
    inner: &Arc<Inner>,
    incoming: &mpsc::Sender<IncomingEvent>,
    error: AcpProtocolError,
) {
    let cause = AcpCloseCause::from_error(&error);
    let reason = error.to_string();
    if inner.closed.swap(true, Ordering::SeqCst) {
        return;
    }
    *inner.close_reason.lock().await = Some((reason.clone(), cause));
    inner.closed_signal.cancel();
    let pending = std::mem::take(&mut *inner.pending());
    for (_, request) in pending {
        let _ = request.responder.send(Err(AcpProtocolError::Closed {
            reason: reason.clone(),
            cause,
        }));
    }
    let _ = incoming.send(IncomingEvent::Closed { reason, cause }).await;
}

fn normalize_request_id(value: &Value) -> Result<String, AcpProtocolError> {
    match value {
        Value::String(string) => Ok(string.clone()),
        Value::Number(number) => Ok(number.to_string()),
        _ => Err(AcpProtocolError::InvalidMessage {
            message: "JSON-RPC id must be a string or number".to_owned(),
        }),
    }
}

fn trim_trailing_cr_in_place(bytes: &mut Vec<u8>) {
    if bytes.last() == Some(&b'\r') {
        bytes.pop();
    }
}

fn bytes_to_lossy_string(bytes: Vec<u8>) -> String {
    match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(err) => String::from_utf8_lossy(err.as_bytes()).into_owned(),
    }
}

/// Which side a failed ACP turn should be attributed to.
///
/// `RemoteRequest` is the agent answering with a JSON-RPC error — the provider
/// reported it. Every other variant is BiBCode's own stdio transport to the
/// agent. The discriminant exists here and used to die at the `to_string()`
/// boundary, leaving a provider outage and a broken pipe indistinguishable.
/// The same split already drives delivery outcomes in
/// `provider_runtime::deliver`. Shared with grok, which re-exports this module.
pub(crate) fn acp_error_class(error: &AcpProtocolError) -> &'static str {
    match error {
        AcpProtocolError::RemoteRequest { .. } => "provider_error",
        AcpProtocolError::Closed { .. }
        | AcpProtocolError::LineTooLong { .. }
        | AcpProtocolError::ReadFailure { .. }
        | AcpProtocolError::WriteFailure { .. }
        | AcpProtocolError::InvalidMessage { .. }
        | AcpProtocolError::UnknownResponse { .. } => "transport_error",
    }
}

/// Sanitized transport or protocol failure reason safe for logs, telemetry, and delivery notices.
///
/// `fail_connection` wraps underlying transport failures into `Closed { reason, cause }`
/// carrying the typed `AcpCloseCause`, so `Closed` maps directly without parsing display text.
pub(crate) fn acp_error_reason(error: &AcpProtocolError) -> &'static str {
    match error {
        AcpProtocolError::RemoteRequest { .. } => "remote_request",
        AcpProtocolError::LineTooLong { .. } => "line_too_long",
        AcpProtocolError::ReadFailure { .. } => "read_failure",
        AcpProtocolError::WriteFailure { .. } => "write_failure",
        AcpProtocolError::InvalidMessage { .. } => "invalid_message",
        AcpProtocolError::UnknownResponse { .. } => "unknown_response",
        AcpProtocolError::Closed { cause, .. } => cause.as_reason_str(),
    }
}

/// Map an ACP `stopReason` to a canonical turn state and, when the turn did not
/// succeed, a message explaining why.
///
/// Every reason other than `cancelled` was previously mapped to `completed`, so
/// a refusal or a truncated turn was reported to the user as a successful one.
/// Unrecognised reasons stay `completed` so a future benign reason does not
/// raise a false failure; the raw `stopReason` travels in the payload either
/// way. Shared with grok, which re-exports this module.
pub(crate) fn acp_turn_state(stop_reason: &str) -> (&'static str, Option<&'static str>) {
    match stop_reason {
        "cancelled" => ("cancelled", None),
        "refusal" => ("failed", Some("The agent refused to continue this turn.")),
        "max_tokens" => (
            "failed",
            Some("The agent stopped early: the model's output limit was reached."),
        ),
        "max_turn_requests" => (
            "failed",
            Some("The agent stopped early: the turn's request limit was reached."),
        ),
        _ => ("completed", None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io,
        pin::Pin,
        task::{Context, Poll},
    };

    #[test]
    fn acp_failures_are_attributed_by_variant_not_by_their_string() {
        // A JSON-RPC error is the agent answering; everything else is our stdio
        // transport. Both used to collapse into one string, so a provider
        // outage and a broken pipe were indistinguishable.
        assert_eq!(
            acp_error_class(&AcpProtocolError::RemoteRequest {
                method: "session/prompt".to_owned(),
                request_id: "1".to_owned(),
                code: -32000,
                message: "prompt rejected".to_owned(),
                data: None,
            }),
            "provider_error"
        );
        for transport in [
            AcpProtocolError::Closed {
                reason: "stdout ended".to_owned(),
                cause: AcpCloseCause::ConnectionClosed,
            },
            AcpProtocolError::ReadFailure {
                stream: "stdout",
                message: "pipe".to_owned(),
            },
            AcpProtocolError::WriteFailure {
                message: "pipe".to_owned(),
            },
            AcpProtocolError::LineTooLong {
                stream: "stdout",
                maximum: 1,
            },
            AcpProtocolError::InvalidMessage {
                message: "bad".to_owned(),
            },
            AcpProtocolError::UnknownResponse {
                request_id: "9".to_owned(),
            },
        ] {
            assert_eq!(
                acp_error_class(&transport),
                "transport_error",
                "{transport:?} is BiBCode's transport, not the agent's fault"
            );
        }
    }

    #[test]
    fn acp_error_reason_distinguishes_direct_and_closed_wrapped_variants() {
        let cases = [
            (
                AcpProtocolError::RemoteRequest {
                    method: "session/prompt".to_owned(),
                    request_id: "1".to_owned(),
                    code: -32000,
                    message: "prompt rejected".to_owned(),
                    data: None,
                },
                "remote_request",
            ),
            (
                AcpProtocolError::Closed {
                    reason: "stdout ended".to_owned(),
                    cause: AcpCloseCause::ConnectionClosed,
                },
                "connection_closed",
            ),
            (
                AcpProtocolError::LineTooLong {
                    stream: "stdout",
                    maximum: 128 * 1024,
                },
                "line_too_long",
            ),
            (
                AcpProtocolError::ReadFailure {
                    stream: "stdout",
                    message: "broken pipe".to_owned(),
                },
                "read_failure",
            ),
            (
                AcpProtocolError::WriteFailure {
                    message: "broken pipe".to_owned(),
                },
                "write_failure",
            ),
            (
                AcpProtocolError::InvalidMessage {
                    message: "expected value".to_owned(),
                },
                "invalid_message",
            ),
            (
                AcpProtocolError::UnknownResponse {
                    request_id: "99".to_owned(),
                },
                "unknown_response",
            ),
        ];

        for (error, expected) in cases {
            assert_eq!(acp_error_reason(&error), expected, "{error:?}");
            if expected != "remote_request" {
                let wrapped = AcpProtocolError::Closed {
                    reason: error.to_string(),
                    cause: AcpCloseCause::from_error(&error),
                };
                assert_eq!(
                    acp_error_reason(&wrapped),
                    expected,
                    "Closed-wrapped {wrapped:?} must preserve {expected}"
                );
                let double_wrapped = AcpProtocolError::Closed {
                    reason: wrapped.to_string(),
                    cause: AcpCloseCause::from_error(&wrapped),
                };
                assert_eq!(
                    acp_error_reason(&double_wrapped),
                    expected,
                    "Double-wrapped {double_wrapped:?} must preserve {expected}"
                );
            }
        }
    }

    #[tokio::test]
    async fn malformed_error_reply_for_matching_id_reports_invalid_message_to_waiter() {
        let (stdout, mut output) = tokio::io::duplex(4096);
        let (mut requests, stdin) = tokio::io::duplex(4096);
        let (stderr_reader, _stderr) = tokio::io::duplex(1024);
        let (connection, _incoming) = AcpJsonRpcConnection::spawn(
            stdout,
            stdin,
            stderr_reader,
            AcpConnectionConfig::default(),
        );
        let mut receipt = connection
            .start_request("session/prompt", json!({}))
            .await
            .expect("request started");
        let mut req_buf = [0u8; 512];
        let _ = requests.read(&mut req_buf).await.expect("read request");
        receipt.written().await.expect("written");
        // Matching numeric id 1, but `error` is malformed (missing numeric code/string message).
        output
            .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":\"not-an-object\"}\n")
            .await
            .expect("write malformed error");
        let error = receipt
            .response()
            .await
            .expect_err("malformed error reply must fail");
        assert_eq!(
            acp_error_reason(&error),
            "invalid_message",
            "expected invalid_message instead of connection_closed: {error:?}"
        );
    }

    #[tokio::test]
    async fn blocked_request_write_wakes_immediately_when_transport_closes() {
        struct PendingWrite;
        impl AsyncWrite for PendingWrite {
            fn poll_write(
                self: Pin<&mut Self>,
                _cx: &mut Context<'_>,
                _buf: &[u8],
            ) -> Poll<io::Result<usize>> {
                Poll::Pending
            }
            fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
                Poll::Pending
            }
            fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
                Poll::Ready(Ok(()))
            }
        }

        let (stdout, output) = tokio::io::duplex(1024);
        let (stderr_reader, _stderr) = tokio::io::duplex(1024);
        let (connection, _incoming) = AcpJsonRpcConnection::spawn(
            stdout,
            PendingWrite,
            stderr_reader,
            AcpConnectionConfig::default(),
        );
        let mut receipt = connection
            .start_request("session/prompt", json!({ "prompt": "blocked" }))
            .await
            .expect("request queued");
        drop(output);
        let failure = tokio::time::timeout(std::time::Duration::from_secs(2), receipt.written())
            .await
            .expect("blocked write must wake when transport closes")
            .expect_err("closed transport fails write");
        assert!(
            failure.is_definitely_not_sent(),
            "zero bytes written before transport close must remain definitely unsent: {failure:?}"
        );
        assert_eq!(acp_error_reason(&failure.into_error()), "connection_closed");
    }

    #[test]
    fn unsuccessful_acp_stop_reasons_are_not_reported_as_completed() {
        // Every reason other than `cancelled` used to map to `completed`, so a
        // refusal or a truncated turn reached the user as a successful turn.
        for reason in ["refusal", "max_tokens", "max_turn_requests"] {
            let (state, message) = acp_turn_state(reason);
            assert_eq!(state, "failed", "{reason} must not be reported as success");
            assert!(
                message.is_some(),
                "{reason} must explain why the turn stopped"
            );
        }

        assert_eq!(acp_turn_state("cancelled"), ("cancelled", None));
        assert_eq!(acp_turn_state("end_turn"), ("completed", None));
        // An unrecognised future reason stays a completion rather than raising a
        // false failure; the raw stopReason still travels in the payload.
        assert_eq!(
            acp_turn_state("a_reason_from_a_later_agent"),
            ("completed", None)
        );
    }
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, ReadBuf, duplex};

    struct FailingReader;

    impl AsyncRead for FailingReader {
        fn poll_read(
            self: Pin<&mut Self>,
            _context: &mut Context<'_>,
            _buffer: &mut ReadBuf<'_>,
        ) -> Poll<io::Result<()>> {
            Poll::Ready(Err(io::Error::other("intentional read failure")))
        }
    }

    fn connection_with_writer(
        writer: mpsc::UnboundedSender<WriterMessage>,
    ) -> (AcpJsonRpcConnection, Arc<Inner>) {
        let inner = Arc::new(Inner {
            writer,
            pending: StdMutex::new(HashMap::new()),
            closed: AtomicBool::new(false),
            closed_signal: CancellationToken::new(),
            close_reason: Mutex::new(None),
            next_request_id: AtomicU64::new(1),
            tasks: Mutex::new(Vec::new()),
            incoming: mpsc::channel(16).0.downgrade(),
        });
        (
            AcpJsonRpcConnection {
                inner: inner.clone(),
            },
            inner,
        )
    }

    #[test]
    fn dropping_request_receipt_after_runtime_shutdown_removes_pending_registration() {
        let runtime = tokio::runtime::Runtime::new().expect("runtime");
        let (writer, _writer_rx) = mpsc::unbounded_channel();
        let (connection, _inner) = connection_with_writer(writer);
        let receipt = runtime.block_on(async {
            let receipt = connection
                .start_request("session/prompt", Value::Null)
                .await
                .expect("request receipt");
            assert_eq!(connection.pending_request_count().await, 1);
            receipt
        });
        drop(runtime);

        let dropped = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| drop(receipt)));
        let inspector = tokio::runtime::Runtime::new().expect("inspection runtime");
        let pending_count = inspector.block_on(connection.pending_request_count());

        assert_eq!(
            (dropped.is_ok(), pending_count),
            (true, 0),
            "receipt drop must not require a Tokio runtime and must remove its correlation"
        );
    }

    #[tokio::test]
    async fn late_response_for_dropped_written_receipt_does_not_close_connection() {
        let (stdout, mut stdout_peer) = duplex(4096);
        let (stdin_peer, stdin) = duplex(4096);
        let (stderr, _stderr_peer) = duplex(4096);
        let (connection, mut incoming) =
            AcpJsonRpcConnection::spawn(stdout, stdin, stderr, AcpConnectionConfig::default());
        let mut output = BufReader::new(stdin_peer).lines();

        let mut retired = connection
            .start_request("session/prompt", json!({"prompt":"a"}))
            .await
            .expect("request A receipt");
        retired.written().await.expect("request A written");
        let request_a: Value = serde_json::from_str(
            &output
                .next_line()
                .await
                .expect("read request A")
                .expect("request A line"),
        )
        .expect("request A JSON");

        let mut active = connection
            .start_request("session/prompt", json!({"prompt":"b"}))
            .await
            .expect("request B receipt");
        active.written().await.expect("request B written");
        let request_b: Value = serde_json::from_str(
            &output
                .next_line()
                .await
                .expect("read request B")
                .expect("request B line"),
        )
        .expect("request B JSON");

        assert_eq!(connection.pending_request_count().await, 2);
        drop(retired);
        assert_eq!(connection.pending_request_count().await, 1);

        let mut late_response = serde_json::to_vec(&json!({
            "jsonrpc":"2.0",
            "id":request_a["id"],
            "result":{"stopReason":"cancelled"}
        }))
        .expect("late response JSON");
        late_response.push(b'\n');
        stdout_peer
            .write_all(&late_response)
            .await
            .expect("write late response A");
        stdout_peer
            .write_all(b"{\"jsonrpc\":\"2.0\",\"method\":\"test/barrier\"}\n")
            .await
            .expect("write barrier");
        stdout_peer.flush().await.expect("flush response A");

        assert!(matches!(
            incoming.recv().await,
            Some(IncomingEvent::Notification { method, .. }) if method == "test/barrier"
        ));
        assert_eq!(connection.pending_request_count().await, 1);

        let mut response_b = serde_json::to_vec(&json!({
            "jsonrpc":"2.0",
            "id":request_b["id"],
            "result":{"stopReason":"end_turn"}
        }))
        .expect("response B JSON");
        response_b.push(b'\n');
        stdout_peer
            .write_all(&response_b)
            .await
            .expect("write response B");
        stdout_peer.flush().await.expect("flush response B");

        assert_eq!(
            active.response().await.expect("request B response"),
            json!({"stopReason":"end_turn"})
        );
    }

    /// Outbound ids are numbers, so a response whose id is the string "1" never answers request
    /// 1: it is not correlated, and the request never takes its result.
    #[tokio::test]
    async fn a_string_response_id_never_answers_a_numeric_request() {
        let (stdout, mut stdout_peer) = duplex(4096);
        let (_stdin_peer, stdin) = duplex(4096);
        let (stderr, _stderr_peer) = duplex(4096);
        let (connection, _incoming) =
            AcpJsonRpcConnection::spawn(stdout, stdin, stderr, AcpConnectionConfig::default());
        let mut receipt = connection
            .start_request("session/new", json!({}))
            .await
            .expect("request receipt");
        receipt.written().await.expect("request written");

        stdout_peer
            .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":\"1\",\"result\":{\"forged\":true}}\n")
            .await
            .expect("write string-id response");
        stdout_peer.flush().await.expect("flush string-id response");

        assert!(matches!(
            receipt.response().await,
            Err(AcpProtocolError::Closed { reason, cause: AcpCloseCause::UnknownResponse })
                if reason.contains("response for id 1 was not correlated")
        ));
    }

    #[tokio::test]
    async fn genuinely_unknown_response_id_fails_connection_closed() {
        let (stdout, mut stdout_peer) = duplex(4096);
        let (_stdin_peer, stdin) = duplex(4096);
        let (stderr, _stderr_peer) = duplex(4096);
        let (connection, mut incoming) =
            AcpJsonRpcConnection::spawn(stdout, stdin, stderr, AcpConnectionConfig::default());

        stdout_peer
            .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":404,\"result\":null}\n")
            .await
            .expect("write unknown response");
        stdout_peer.flush().await.expect("flush unknown response");

        assert!(matches!(
            incoming.recv().await,
            Some(IncomingEvent::Closed { reason, cause: AcpCloseCause::UnknownResponse })
                if reason.contains("response for id 404 was not correlated")
        ));
        assert!(matches!(
            connection.notify("after-close", Value::Null).await,
            Err(AcpProtocolError::Closed { reason, cause: AcpCloseCause::UnknownResponse })
                if reason.contains("response for id 404 was not correlated")
        ));
    }

    /// #316 / #447: Antigravity, Cursor, and Grok share the 8 MiB stdout bound. Pending requests
    /// must fail with the nested detail and typed `AcpCloseCause::LineTooLong` with or without
    /// a trailing LF.
    #[tokio::test]
    async fn oversized_stdout_closes_pending_requests_with_the_classified_detail() {
        for trailing_lf in [false, true] {
            let (stdout, mut stdout_peer) = duplex(64 * 1024);
            let (stdin, stdin_peer) = duplex(1024);
            let (stderr, _stderr_peer) = duplex(1024);
            let (connection, mut incoming) =
                AcpJsonRpcConnection::spawn(stdout, stdin, stderr, AcpConnectionConfig::default());
            let peer = async move {
                let mut request = String::new();
                BufReader::new(stdin_peer)
                    .read_line(&mut request)
                    .await
                    .unwrap();
                let mut payload = vec![b'x'; 8 * 1024 * 1024 + 1];
                if trailing_lf {
                    payload.push(b'\n');
                }
                let _ = stdout_peer.write_all(&payload).await;
            };
            let (result, ()) = tokio::join!(connection.request("session/new", json!({})), peer);
            let error = result.unwrap_err();
            assert_eq!(
                error.to_string(),
                "ACP JSON-RPC connection is closed: ACP JSON-RPC read line exceeded 8388608 bytes on stdout"
            );
            assert!(error.is_line_too_long());
            assert_eq!(acp_error_class(&error), "transport_error");
            assert_eq!(acp_error_reason(&error), "line_too_long");
            assert!(matches!(
                incoming.recv().await,
                Some(IncomingEvent::Closed {
                    cause: AcpCloseCause::LineTooLong,
                    ..
                })
            ));
        }
    }

    #[test]
    fn stale_response_ids_are_canonical_and_already_issued() {
        let (writer, _writer_rx) = mpsc::unbounded_channel();
        let (_connection, inner) = connection_with_writer(writer);
        inner.next_request_id.store(4, Ordering::SeqCst);

        assert!(is_stale_outbound_response("3", &inner));
        for correlation_id in ["0", "03", "+3", "4", "404", "request-3"] {
            assert!(!is_stale_outbound_response(correlation_id, &inner));
        }
    }

    #[test]
    fn request_registration_rechecks_connection_closed_after_the_initial_open_check() {
        // Mutation caught: removing the closed recheck under the pending-map lock strands the
        // response waiter when fail_connection drains immediately before registration.
        let (writer, mut writer_rx) = mpsc::unbounded_channel();
        let (connection, inner) = connection_with_writer(writer);
        let pending = inner.pending();
        let request = std::thread::spawn(move || {
            tokio::runtime::Runtime::new()
                .expect("request runtime")
                .block_on(connection.start_request("session/prompt", Value::Null))
        });
        while inner.next_request_id.load(Ordering::SeqCst) == 1 {
            std::thread::yield_now();
        }

        inner.closed.store(true, Ordering::SeqCst);
        *inner.close_reason.blocking_lock() =
            Some(("stdout ended".to_owned(), AcpCloseCause::ConnectionClosed));
        assert!(
            pending.is_empty(),
            "connection close drained pending requests"
        );
        drop(pending);

        assert!(matches!(
            request.join().expect("request thread"),
            Err(AcpProtocolError::Closed { reason, .. }) if reason == "stdout ended"
        ));
        assert!(inner.pending().is_empty());
        assert!(
            writer_rx.try_recv().is_err(),
            "closed request must not be queued"
        );
    }

    #[tokio::test]
    async fn outbound_notifications_and_responses_use_acp_json_rpc_shapes() {
        let (stdout, stdout_peer) = duplex(4096);
        let (stdin_peer, stdin) = duplex(4096);
        let (stderr, _stderr_peer) = duplex(4096);
        let (connection, mut incoming) =
            AcpJsonRpcConnection::spawn(stdout, stdin, stderr, AcpConnectionConfig::default());
        let mut output = BufReader::new(stdin_peer).lines();

        connection
            .notify("session/update", json!({"status":"ready"}))
            .await
            .expect("notification should write");
        assert_eq!(
            serde_json::from_str::<Value>(
                &output
                    .next_line()
                    .await
                    .unwrap()
                    .expect("notification line"),
            )
            .unwrap(),
            json!({
                "jsonrpc":"2.0",
                "method":"session/update",
                "params":{"status":"ready"}
            }),
        );

        connection
            .respond(json!("request-1"), json!({"accepted":true}))
            .await
            .expect("response should write");
        assert_eq!(
            serde_json::from_str::<Value>(
                &output.next_line().await.unwrap().expect("response line"),
            )
            .unwrap(),
            json!({"jsonrpc":"2.0","id":"request-1","result":{"accepted":true}}),
        );

        connection
            .respond_error(
                json!(2),
                JsonRpcErrorShape {
                    code: -32000,
                    message: "denied".to_owned(),
                    data: Some(json!({"retry":false})),
                },
            )
            .await
            .expect("error response should write");
        assert_eq!(
            serde_json::from_str::<Value>(
                &output
                    .next_line()
                    .await
                    .unwrap()
                    .expect("error response line"),
            )
            .unwrap(),
            json!({
                "jsonrpc":"2.0",
                "id":2,
                "error":{"code":-32000,"message":"denied","data":{"retry":false}}
            }),
        );

        drop(stdout_peer);
        let closed = incoming.recv().await.expect("closed event");
        assert!(matches!(closed, IncomingEvent::Closed { .. }));
        assert!(matches!(
            connection.notify("after-close", Value::Null).await,
            Err(AcpProtocolError::Closed { reason, .. }) if reason.contains("stdout ended")
        ));
    }

    #[tokio::test]
    async fn inbound_routing_and_stream_bounds_cover_acp_failure_contracts() {
        let (writer, _writer_rx) = mpsc::unbounded_channel();
        let inner = Arc::new(Inner {
            writer,
            pending: StdMutex::new(HashMap::new()),
            closed: AtomicBool::new(false),
            closed_signal: CancellationToken::new(),
            close_reason: Mutex::new(None),
            next_request_id: AtomicU64::new(1),
            tasks: Mutex::new(Vec::new()),
            incoming: mpsc::channel(16).0.downgrade(),
        });
        let (incoming_tx, mut incoming_rx) = mpsc::channel(16);

        route_stdout_message(
            json!({"method":"session/update","params":{"ready":true}}),
            &inner,
            &incoming_tx,
        )
        .await
        .expect("notification should route");
        assert!(matches!(
            incoming_rx.recv().await,
            Some(IncomingEvent::Notification { method, params })
                if method == "session/update" && params == json!({"ready":true})
        ));

        route_stdout_message(
            json!({"id":"request-1","method":"approve"}),
            &inner,
            &incoming_tx,
        )
        .await
        .expect("request should route");
        assert!(matches!(
            incoming_rx.recv().await,
            Some(IncomingEvent::Request { correlation_id, wire_id, method, params })
                if correlation_id == "request-1"
                    && wire_id == json!("request-1")
                    && method == "approve"
                    && params == Value::Null
        ));

        let (success_tx, success_rx) = oneshot::channel();
        inner.pending().insert(
            "2".to_owned(),
            PendingRequest {
                method: "success".to_owned(),
                responder: success_tx,
            },
        );
        route_stdout_message(json!({"id":2,"result":{"ok":true}}), &inner, &incoming_tx)
            .await
            .expect("success response should route");
        assert_eq!(success_rx.await.unwrap().unwrap(), json!({"ok":true}));

        let (error_tx, error_rx) = oneshot::channel();
        inner.pending().insert(
            "3".to_owned(),
            PendingRequest {
                method: "failure".to_owned(),
                responder: error_tx,
            },
        );
        route_stdout_message(
            json!({"id":3,"error":{"code":-1,"message":"denied","data":{"retry":false}}}),
            &inner,
            &incoming_tx,
        )
        .await
        .expect("remote error should route");
        assert!(matches!(
            error_rx.await.unwrap(),
            Err(AcpProtocolError::RemoteRequest { method, request_id, code: -1, message, data })
                if method == "failure"
                    && request_id == "3"
                    && message == "denied"
                    && data == Some(json!({"retry":false}))
        ));

        assert!(matches!(
            route_stdout_message(json!({"id":404}), &inner, &incoming_tx).await,
            Err(AcpProtocolError::UnknownResponse { request_id }) if request_id == "404"
        ));
        assert!(matches!(
            route_stdout_message(json!({"id":true,"method":"invalid"}), &inner, &incoming_tx).await,
            Err(AcpProtocolError::InvalidMessage { .. })
        ));
        assert!(matches!(
            route_stdout_message(json!({"unexpected":true}), &inner, &incoming_tx).await,
            Err(AcpProtocolError::InvalidMessage { .. })
        ));
        assert!(matches!(
            route_stdout_message(json!(["not-an-object"]), &inner, &incoming_tx).await,
            Err(AcpProtocolError::InvalidMessage { .. })
        ));

        drop(incoming_rx);
        assert!(matches!(
            route_stdout_message(json!({"method":"dropped"}), &inner, &incoming_tx).await,
            Err(AcpProtocolError::Closed { reason, .. }) if reason == "incoming receiver dropped"
        ));

        let (reader, mut peer) = duplex(64);
        peer.write_all(b"abcd\r\n").await.unwrap();
        peer.shutdown().await.unwrap();
        let mut reader = BufReader::new(reader);
        assert_eq!(
            read_bounded_line(&mut reader, 8, "stdout").await.unwrap(),
            Some("abcd".to_owned())
        );
        assert_eq!(
            read_bounded_line(&mut reader, 8, "stdout").await.unwrap(),
            None
        );

        let (reader, mut peer) = duplex(64);
        peer.write_all(b"abcdef\n").await.unwrap();
        peer.shutdown().await.unwrap();
        let mut reader = BufReader::new(reader);
        assert_eq!(
            read_bounded_or_truncated_line(&mut reader, 3)
                .await
                .unwrap(),
            Some("abc [truncated]".to_owned())
        );

        let (reader, mut peer) = duplex(64);
        peer.write_all(b"toolong\n").await.unwrap();
        let mut reader = BufReader::new(reader);
        assert!(matches!(
            read_bounded_line(&mut reader, 3, "stdout").await,
            Err(AcpProtocolError::LineTooLong {
                stream: "stdout",
                maximum: 3
            })
        ));
    }

    #[tokio::test]
    async fn dropped_writer_waiter_and_receivers_report_protocol_errors() {
        let (writer, writer_rx) = mpsc::unbounded_channel();
        drop(writer_rx);
        let (connection, _inner) = connection_with_writer(writer);
        for result in [
            connection.notify("notify", Value::Null).await,
            connection.respond(json!(1), Value::Null).await,
            connection
                .respond_error(
                    json!(2),
                    JsonRpcErrorShape {
                        code: -1,
                        message: "failure".to_owned(),
                        data: None,
                    },
                )
                .await,
        ] {
            assert!(matches!(result, Err(AcpProtocolError::Closed { .. })));
        }

        let (writer, mut writer_rx) = mpsc::unbounded_channel();
        let (connection, inner) = connection_with_writer(writer);
        let request = tokio::spawn(async move { connection.request("wait", Value::Null).await });
        let Some(WriterMessage::EncodedRequest { written, .. }) = writer_rx.recv().await else {
            panic!("request should queue an encoded request with a write receipt");
        };
        written.send(Ok(())).expect("request awaits write receipt");
        drop(inner.pending().remove("1").expect("pending request"));
        assert!(matches!(
            request.await.expect("request task"),
            Err(AcpProtocolError::Closed { reason, .. }) if reason == "response waiter dropped"
        ));

        let (writer, _writer_rx) = mpsc::unbounded_channel();
        let (connection, inner) = connection_with_writer(writer);
        inner.closed.store(true, Ordering::SeqCst);
        assert!(matches!(
            connection.notify("closed", Value::Null).await,
            Err(AcpProtocolError::Closed { reason, .. }) if reason == "closed"
        ));

        let (open_writer, _open_writer_rx) = mpsc::unbounded_channel();
        let (_open_connection, open_inner) = connection_with_writer(open_writer);
        let (incoming, incoming_rx) = mpsc::channel(16);
        drop(incoming_rx);
        assert!(matches!(
            route_stdout_message(
                json!({"id":"request","method":"approval"}),
                &open_inner,
                &incoming,
            )
            .await,
            Err(AcpProtocolError::Closed { reason, .. }) if reason == "incoming receiver dropped"
        ));

        let (error_tx, _error_rx) = oneshot::channel();
        open_inner.pending().insert(
            "2".to_owned(),
            PendingRequest {
                method: "failure".to_owned(),
                responder: error_tx,
            },
        );
        assert!(matches!(
            route_stdout_message(
                json!({"id":2,"error":{"code":"invalid"}}),
                &open_inner,
                &incoming,
            )
            .await,
            Err(AcpProtocolError::InvalidMessage { .. })
        ));

        let (stderr, mut peer) = duplex(64);
        peer.write_all(b"warning\n").await.unwrap();
        let mut stderr = BufReader::new(stderr);
        assert!(matches!(
            read_stderr_loop(&mut stderr, 64, &incoming).await,
            Err(AcpProtocolError::Closed { reason, .. }) if reason == "incoming receiver dropped"
        ));
    }

    #[tokio::test]
    async fn failing_readers_identify_acp_streams() {
        let mut stdout = BufReader::new(FailingReader);
        assert!(matches!(
            read_bounded_line(&mut stdout, 64, "stdout").await,
            Err(AcpProtocolError::ReadFailure {
                stream: "stdout",
                ..
            })
        ));

        let mut stderr = BufReader::new(FailingReader);
        assert!(matches!(
            read_bounded_or_truncated_line(&mut stderr, 64).await,
            Err(AcpProtocolError::ReadFailure {
                stream: "stderr",
                ..
            })
        ));
    }

    struct ChunkedReader {
        data: Vec<u8>,
        offset: usize,
        chunk_size: usize,
    }

    impl AsyncRead for ChunkedReader {
        fn poll_read(
            mut self: Pin<&mut Self>,
            _cx: &mut Context<'_>,
            buf: &mut ReadBuf<'_>,
        ) -> Poll<io::Result<()>> {
            if self.offset >= self.data.len() {
                return Poll::Ready(Ok(()));
            }
            let remaining = self.data.len() - self.offset;
            let take = remaining.min(self.chunk_size).min(buf.remaining());
            buf.put_slice(&self.data[self.offset..self.offset + take]);
            self.offset += take;
            Poll::Ready(Ok(()))
        }
    }

    #[derive(Clone, Default)]
    struct TraceCapture(Arc<StdMutex<Vec<u8>>>);

    impl TraceCapture {
        fn text(&self) -> String {
            String::from_utf8_lossy(&self.0.lock().unwrap_or_else(PoisonError::into_inner))
                .to_string()
        }
    }

    struct TraceWriter(Arc<StdMutex<Vec<u8>>>);

    impl io::Write for TraceWriter {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.0
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for TraceCapture {
        type Writer = TraceWriter;
        fn make_writer(&'a self) -> Self::Writer {
            TraceWriter(self.0.clone())
        }
    }

    #[tokio::test]
    async fn stdout_frame_boundaries_args_stripping_and_split_utf8_succeed() {
        let config = AcpConnectionConfig::default();
        assert_eq!(config.max_stdout_line_bytes, 8 * 1024 * 1024);
        assert_eq!(config.max_stderr_line_bytes, 64 * 1024);
        assert_eq!(config.max_oversized_drain_bytes, 64 * 1024 * 1024);

        // Exact limit with LF and CRLF both succeed; limit + 1 fails.
        for suffix in [b"\n".as_slice(), b"\r\n".as_slice()] {
            let prefix =
                b"{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"pad\":\"";
            let tail = b"\"}}";
            let max_bytes = 256;
            let pad_len = max_bytes - prefix.len() - tail.len();
            let mut line = Vec::with_capacity(max_bytes + suffix.len());
            line.extend_from_slice(prefix);
            line.resize(prefix.len() + pad_len, b'a');
            line.extend_from_slice(tail);
            line.extend_from_slice(suffix);

            let reader = ChunkedReader {
                data: line,
                offset: 0,
                chunk_size: 7,
            };
            let (_stdin_peer, stdin) = duplex(64);
            let (stderr, _stderr_peer) = duplex(64);
            let (_conn, mut incoming) = AcpJsonRpcConnection::spawn(
                reader,
                stdin,
                stderr,
                AcpConnectionConfig {
                    max_stdout_line_bytes: max_bytes,
                    max_stderr_line_bytes: 64,
                    max_oversized_drain_bytes: 1024,
                },
            );
            assert!(matches!(
                incoming.recv().await,
                Some(IncomingEvent::Notification { method, .. }) if method == "session/update"
            ));
        }

        // >2 MiB tool_call_update strips `args` during parse and preserves multi-byte UTF-8 split across chunks.
        let canary = "SECRET_ARGS_CANARY_447";
        let big_args = format!("{canary}{}", "x".repeat(2 * 1024 * 1024 + 4096));
        let line = format!(
            "{{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{{\"sessionId\":\"sess-1\",\"update\":{{\"sessionUpdate\":\"tool_call_update\",\"toolCallId\":\"tc-1\",\"title\":\"hello \u{1F680} caf\u{00E9}\",\"args\":{{\"content\":\"{big_args}\"}},\"status\":\"completed\"}}}}}}\n"
        );
        let reader = ChunkedReader {
            data: line.into_bytes(),
            offset: 0,
            chunk_size: 3, // splits every 4-byte emoji and 2-byte UTF-8 character across chunks
        };
        let (_stdin_peer, stdin) = duplex(64);
        let (stderr, _stderr_peer) = duplex(64);
        let (_conn, mut incoming) =
            AcpJsonRpcConnection::spawn(reader, stdin, stderr, AcpConnectionConfig::default());
        let Some(IncomingEvent::Notification { method, params }) = incoming.recv().await else {
            panic!("expected notification for >2 MiB tool_call_update");
        };
        assert_eq!(method, "session/update");
        assert_eq!(params["update"]["title"], "hello \u{1F680} caf\u{00E9}");
        assert!(
            params["update"].get("args").is_none(),
            "args must be stripped during parse before queueing"
        );
        assert!(!params.to_string().contains(canary));
    }

    #[tokio::test]
    async fn bounded_channel_preserves_barrier_ordering_and_closed_delivery_at_capacity() {
        let (stdout, mut stdout_peer) = duplex(256 * 1024);
        let (_stdin_peer, stdin) = duplex(1024);
        let (stderr, _stderr_peer) = duplex(1024);
        let (connection, mut incoming) = AcpJsonRpcConnection::spawn(
            stdout,
            stdin,
            stderr,
            AcpConnectionConfig {
                max_stdout_line_bytes: 512,
                max_stderr_line_bytes: 512,
                max_oversized_drain_bytes: 2048,
            },
        );

        let writer = tokio::spawn(async move {
            for i in 0..260_u32 {
                let line = format!(
                    "{{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{{\"seq\":{i}}}}}\n"
                );
                stdout_peer.write_all(line.as_bytes()).await.unwrap();
            }
            stdout_peer.flush().await.unwrap();
            stdout_peer
        });

        // Wait briefly so the 256-entry bounded channel fills and applies backpressure.
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        let barrier_conn = connection.clone();
        let barrier_task = tokio::spawn(async move { barrier_conn.barrier().await });
        tokio::task::yield_now().await;

        let mut received = 0_u32;
        while received < 260 {
            let Some(event) = incoming.recv().await else {
                panic!("channel closed prematurely at {received}");
            };
            match event {
                IncomingEvent::Notification { params, .. } => {
                    assert_eq!(params["seq"].as_u64(), Some(u64::from(received)));
                    received += 1;
                }
                IncomingEvent::Barrier(ack) => {
                    assert!(
                        received >= 256,
                        "barrier must not overtake the 256 queued events (received={received})"
                    );
                    let _ = ack.send(());
                }
                other => panic!("unexpected event before 260 notifications: {other:?}"),
            }
        }
        // Drain barrier if it arrived after notification 260.
        let mut barrier_resolved = false;
        if !barrier_task.is_finished() {
            if let Some(IncomingEvent::Barrier(ack)) = incoming.recv().await {
                let _ = ack.send(());
                barrier_resolved = true;
            }
        } else {
            barrier_resolved = true;
        }
        assert!(barrier_resolved);
        barrier_task
            .await
            .expect("barrier task")
            .expect("barrier ack");

        // Now send a fatal oversized response; Closed must still be delivered with LineTooLong.
        let mut stdout_peer = writer.await.unwrap();
        let fatal = format!(
            "{{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":\"{}\"}}\n",
            "z".repeat(700)
        );
        let _ = stdout_peer.write_all(fatal.as_bytes()).await;
        let _ = stdout_peer.flush().await;
        assert!(matches!(
            incoming.recv().await,
            Some(IncomingEvent::Closed {
                cause: AcpCloseCause::LineTooLong,
                ..
            })
        ));
    }

    #[tokio::test]
    async fn oversized_session_update_drains_and_recovers_metadata_before_and_after_4kib() {
        let max_bytes = 6 * 1024;
        let max_drain = 32 * 1024;

        // Case 1: sessionId, sessionUpdate, toolCallId all within 4 KiB prefix.
        let first_oversized = format!(
            "{{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{{\"sessionId\":\"sess-A\",\"update\":{{\"sessionUpdate\":\"tool_call_update\",\"toolCallId\":\"tc-early\",\"args\":\"{}\"}}}}}}\n",
            "a".repeat(8 * 1024)
        );
        // Case 2: toolCallId falls past 4 KiB prefix (and multi-byte UTF-8 sits right on the 4 KiB cut).
        let filler_before_cut = format!("{}\u{1F680}", "b".repeat(4000));
        let second_oversized = format!(
            "{{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{{\"sessionId\":\"sess-B\",\"update\":{{\"sessionUpdate\":\"tool_call_update\",\"pad\":\"{filler_before_cut}\",\"toolCallId\":\"tc-late\",\"args\":\"{}\"}}}}}}\r\n",
            "c".repeat(8 * 1024)
        );
        let follow_up = "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"sess-B\",\"update\":{\"sessionUpdate\":\"agent_message_chunk\",\"text\":\"ok\"}}}\n";

        let mut stream = Vec::new();
        stream.extend_from_slice(first_oversized.as_bytes());
        stream.extend_from_slice(second_oversized.as_bytes());
        stream.extend_from_slice(follow_up.as_bytes());

        let reader = ChunkedReader {
            data: stream,
            offset: 0,
            chunk_size: 257,
        };
        let (_stdin_peer, stdin) = duplex(1024);
        let (stderr, _stderr_peer) = duplex(1024);
        let (_conn, mut incoming) = AcpJsonRpcConnection::spawn(
            reader,
            stdin,
            stderr,
            AcpConnectionConfig {
                max_stdout_line_bytes: max_bytes,
                max_stderr_line_bytes: 1024,
                max_oversized_drain_bytes: max_drain,
            },
        );

        let Some(IncomingEvent::SkippedOversizedNotification {
            session_id,
            session_update,
            tool_call_id,
            bytes_seen,
        }) = incoming.recv().await
        else {
            panic!("expected first SkippedOversizedNotification");
        };
        assert_eq!(session_id.as_deref(), Some("sess-A"));
        assert_eq!(session_update.as_deref(), Some("tool_call_update"));
        assert_eq!(tool_call_id.as_deref(), Some("tc-early"));
        assert!(bytes_seen > max_bytes);

        let Some(IncomingEvent::SkippedOversizedNotification {
            session_id,
            session_update,
            tool_call_id,
            bytes_seen,
        }) = incoming.recv().await
        else {
            panic!("expected second SkippedOversizedNotification");
        };
        assert_eq!(session_id.as_deref(), Some("sess-B"));
        assert_eq!(session_update.as_deref(), Some("tool_call_update"));
        assert_eq!(tool_call_id, None);
        assert!(bytes_seen > max_bytes);

        assert!(matches!(
            incoming.recv().await,
            Some(IncomingEvent::Notification { method, params })
                if method == "session/update" && params["update"]["text"] == "ok"
        ));
    }

    #[tokio::test]
    async fn depth_aware_tokenizer_and_drainer_fail_closed_on_unsafe_or_unbounded_frames() {
        let max_bytes = 512;
        let max_drain = 2048;
        let pad = "p".repeat(600);
        let cases: [(&str, String); 9] = [
            (
                "oversized response",
                format!("{{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":\"{pad}\"}}\n"),
            ),
            (
                "oversized server request",
                format!(
                    "{{\"jsonrpc\":\"2.0\",\"id\":7,\"method\":\"session/update\",\"params\":\"{pad}\"}}\n"
                ),
            ),
            (
                "nested method session/update",
                format!(
                    "{{\"jsonrpc\":\"2.0\",\"params\":{{\"method\":\"session/update\",\"x\":\"{pad}\"}}}}\n"
                ),
            ),
            (
                "escaped top-level id key",
                format!(
                    "{{\"jsonrpc\":\"2.0\",\"\\u0069d\":9,\"method\":\"session/update\",\"params\":\"{pad}\"}}\n"
                ),
            ),
            (
                "duplicate top-level keys",
                format!(
                    "{{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"method\":\"other\",\"params\":\"{pad}\"}}\n"
                ),
            ),
            (
                "method as depth-1 value",
                format!(
                    "{{\"jsonrpc\":\"2.0\",\"other\":\"method\",\"x\":\"session/update\",\"pad\":\"{pad}\"}}\n"
                ),
            ),
            (
                "concatenated root object followed by response",
                format!(
                    "{{\"jsonrpc\":\"2.0\",\"method\":\"session/update\"}}{{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":\"{pad}\"}}\n"
                ),
            ),
            (
                "eof before lf on session/update",
                format!(
                    "{{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":\"{pad}\"}}"
                ),
            ),
            (
                "exceeds max_oversized_drain_bytes",
                format!(
                    "{{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":\"{}\"}}\n",
                    "q".repeat(max_drain + 128)
                ),
            ),
        ];

        for (label, payload) in cases {
            let reader = ChunkedReader {
                data: payload.into_bytes(),
                offset: 0,
                chunk_size: 131,
            };
            let (_stdin_peer, stdin) = duplex(1024);
            let (stderr, _stderr_peer) = duplex(1024);
            let (_conn, mut incoming) = AcpJsonRpcConnection::spawn(
                reader,
                stdin,
                stderr,
                AcpConnectionConfig {
                    max_stdout_line_bytes: max_bytes,
                    max_stderr_line_bytes: 512,
                    max_oversized_drain_bytes: max_drain,
                },
            );
            let event = incoming.recv().await;
            assert!(
                matches!(
                    event,
                    Some(IncomingEvent::Closed {
                        cause: AcpCloseCause::LineTooLong,
                        ..
                    })
                ),
                "{label}: expected fatal Closed(LineTooLong), got {event:?}"
            );
        }
    }

    #[test]
    fn oversized_warning_logs_allowlist_labels_and_redact_canaries() {
        let capture = TraceCapture::default();
        let subscriber = tracing_subscriber::fmt()
            .with_ansi(false)
            .with_max_level(tracing::Level::WARN)
            .with_writer(capture.clone())
            .finish();
        let _guard = tracing::subscriber::set_default(subscriber);

        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();

        let method_canary = "SECRET_METHOD_CANARY_999";
        let update_canary = "SECRET_UPDATE_CANARY_888";
        let args_canary = "SECRET_ARGS_CANARY_777";

        // 1. Skipped oversized session/update with unknown sessionUpdate canary + args canary.
        rt.block_on(async {
            let (stdout, mut stdout_peer) = duplex(16 * 1024);
            let (_stdin_peer, stdin) = duplex(1024);
            let (stderr, _stderr_peer) = duplex(1024);
            let (conn, mut incoming) = AcpJsonRpcConnection::spawn(
                stdout,
                stdin,
                stderr,
                AcpConnectionConfig {
                    max_stdout_line_bytes: 512,
                    max_stderr_line_bytes: 512,
                    max_oversized_drain_bytes: 8192,
                },
            );
            let _pending1 = conn.start_request("session/prompt", json!({})).await.unwrap();
            let _pending2 = conn.start_request("session/prompt", json!({})).await.unwrap();
            let skipped = format!(
                "{{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{{\"sessionId\":\"s1\",\"update\":{{\"sessionUpdate\":\"{update_canary}\",\"args\":\"{args_canary}{}\"}}}}}}\n",
                "x".repeat(1024)
            );
            stdout_peer.write_all(skipped.as_bytes()).await.unwrap();
            stdout_peer.flush().await.unwrap();
            assert!(matches!(
                incoming.recv().await,
                Some(IncomingEvent::SkippedOversizedNotification {
                    session_update: None,
                    ..
                })
            ));
            // 2. Fatal oversized unknown method with method canary and EOF before LF.
            let fatal = format!(
                "{{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"{method_canary}\",\"params\":\"{args_canary}{}\"}}",
                "y".repeat(1024)
            );
            let _ = stdout_peer.write_all(fatal.as_bytes()).await;
            drop(stdout_peer);
            assert!(matches!(
                incoming.recv().await,
                Some(IncomingEvent::Closed {
                    cause: AcpCloseCause::LineTooLong,
                    ..
                })
            ));

            // 3. Drainable notification whose LF arrives just beyond max_oversized_drain_bytes
            // (through drain_oversized_until_lf with max_bytes > 4 KiB) must fail closed while
            // still logging lf_observed=true.
            let over_cap_prefix = "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":\"";
            let over_cap_suffix = "\"}";
            let over_cap_len = 6146;
            let over_cap_pad = over_cap_len - over_cap_prefix.len() - over_cap_suffix.len();
            let over_cap_frame = format!(
                "{over_cap_prefix}{}{over_cap_suffix}\n",
                "z".repeat(over_cap_pad)
            );
            let reader = ChunkedReader {
                data: over_cap_frame.into_bytes(),
                offset: 0,
                chunk_size: 128,
            };
            let (_stdin_peer3, stdin3) = duplex(1024);
            let (stderr3, _stderr_peer3) = duplex(1024);
            let (_conn3, mut incoming3) = AcpJsonRpcConnection::spawn(
                reader,
                stdin3,
                stderr3,
                AcpConnectionConfig {
                    max_stdout_line_bytes: 5 * 1024,
                    max_stderr_line_bytes: 512,
                    max_oversized_drain_bytes: 6 * 1024,
                },
            );
            assert!(matches!(
                incoming3.recv().await,
                Some(IncomingEvent::Closed {
                    cause: AcpCloseCause::LineTooLong,
                    ..
                })
            ));
        });

        let logs = capture.text();
        assert!(logs.contains("stream=\"stdout\""), "logs: {logs}");
        assert!(logs.contains("maximum=512"), "logs: {logs}");
        assert!(logs.contains("bytes_seen="), "logs: {logs}");
        assert!(logs.contains("lf_observed=true"), "logs: {logs}");
        assert!(logs.contains("lf_observed=false"), "logs: {logs}");
        assert!(
            logs.contains("bytes_seen=6146 lf_observed=true")
                && logs.contains("ACP JSON-RPC stdout frame exceeded limit and closed connection"),
            "expected lf_observed=true on terminated over-cap drain frame: {logs}"
        );
        assert!(logs.contains("method=\"session/update\""), "logs: {logs}");
        assert!(logs.contains("method=\"other\""), "logs: {logs}");
        assert!(logs.contains("session_update=\"other\""), "logs: {logs}");
        assert!(logs.contains("pending_methods="), "logs: {logs}");
        assert!(
            logs.contains("session/prompt") && !logs.contains("session/prompt, session/prompt"),
            "pending_methods must be deduplicated: {logs}"
        );
        assert!(
            !logs.contains(method_canary),
            "method canary leaked: {logs}"
        );
        assert!(
            !logs.contains(update_canary),
            "update canary leaked: {logs}"
        );
        assert!(!logs.contains(args_canary), "args canary leaked: {logs}");
    }

    #[tokio::test]
    async fn normal_stdout_line_with_invalid_utf8_decodes_lossily() {
        let mut payload =
            b"{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"x\":\"".to_vec();
        payload.push(0xff);
        payload.extend_from_slice(b"\"}}\n");
        let reader = ChunkedReader {
            data: payload,
            offset: 0,
            chunk_size: 32,
        };
        let (_stdin_peer, stdin) = duplex(1024);
        let (stderr, _stderr_peer) = duplex(1024);
        let (_conn, mut incoming) = AcpJsonRpcConnection::spawn(
            reader,
            stdin,
            stderr,
            AcpConnectionConfig {
                max_stdout_line_bytes: 1024,
                max_stderr_line_bytes: 512,
                max_oversized_drain_bytes: 4096,
            },
        );
        match incoming.recv().await {
            Some(IncomingEvent::Notification { method, params }) => {
                assert_eq!(method, "session/update");
                assert_eq!(params["x"].as_str(), Some("\u{FFFD}"));
            }
            other => panic!("expected lossy Notification, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn short_reads_still_collect_full_4kib_prefix_before_classification() {
        // Place top-level "method":"session/update" around byte ~1,000 (well inside 4 KiB) while
        // max_stdout_line_bytes is 512, and test across multiple short chunk sizes.
        let params_pad = "p".repeat(950);
        let frame = format!(
            "{{\"jsonrpc\":\"2.0\",\"params\":{{\"sessionId\":\"sess-short\",\"update\":{{\"sessionUpdate\":\"tool_call_update\",\"toolCallId\":\"tc-short\",\"pad\":\"{params_pad}\"}}}},\"method\":\"session/update\"}}\n"
        );
        let follow_up =
            "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"ok\":true}}\n";
        for chunk_size in [64_usize, 128, 512, 4096] {
            let mut stream = Vec::new();
            stream.extend_from_slice(frame.as_bytes());
            stream.extend_from_slice(follow_up.as_bytes());
            let reader = ChunkedReader {
                data: stream,
                offset: 0,
                chunk_size,
            };
            let (_stdin_peer, stdin) = duplex(1024);
            let (stderr, _stderr_peer) = duplex(1024);
            let (_conn, mut incoming) = AcpJsonRpcConnection::spawn(
                reader,
                stdin,
                stderr,
                AcpConnectionConfig {
                    max_stdout_line_bytes: 512,
                    max_stderr_line_bytes: 512,
                    max_oversized_drain_bytes: 8192,
                },
            );
            match incoming.recv().await {
                Some(IncomingEvent::SkippedOversizedNotification {
                    session_id,
                    session_update,
                    tool_call_id,
                    ..
                }) => {
                    assert_eq!(session_id.as_deref(), Some("sess-short"));
                    assert_eq!(session_update.as_deref(), Some("tool_call_update"));
                    assert_eq!(tool_call_id.as_deref(), Some("tc-short"));
                }
                other => {
                    panic!(
                        "chunk_size={chunk_size}: expected SkippedOversizedNotification, got {other:?}"
                    )
                }
            }
            assert!(matches!(
                incoming.recv().await,
                Some(IncomingEvent::Notification { method, params })
                    if method == "session/update" && params["ok"] == true
            ));
        }
    }
}
