//! A terminal process's input writer (#139 slice T review).
//!
//! A PTY write blocks while the child reads no input. Every write to one process goes
//! through its [`TerminalWriter`]: callers enqueue under whatever lock orders them, without
//! waiting, and one thread of the writer's own writes the queue in order. So a stuck write
//! holds neither a runtime thread, Tokio's shared blocking pool, nor the terminal's
//! publication lock, and later input queues behind it instead of racing it. The queue is
//! bounded in bytes, and the thread retires after it has been idle for a while.

use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc,
    },
    time::Duration,
};

use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use super::{PtyProcess, TerminalError, input::TerminalInputError};

/// The bytes one process may have queued or in flight before more input is refused.
pub(crate) const MOST_QUEUED_INPUT_BYTES: usize = 1 << 20;
/// How long an idle writer thread waits for input before it retires.
const IDLE: Duration = Duration::from_secs(30);

/// Payload queued on [`TerminalWriter`]: UTF-8 text or raw binary bytes (#461).
pub(crate) enum WritePayload {
    Text(String),
    Bytes(Vec<u8>),
}

impl WritePayload {
    fn len(&self) -> usize {
        match self {
            Self::Text(text) => text.len(),
            Self::Bytes(bytes) => bytes.len(),
        }
    }
}

struct Job {
    data: WritePayload,
    cancel: CancellationToken,
    done: oneshot::Sender<Result<(), TerminalError>>,
    guard: Option<WriteGuard>,
}

/// A last check made on the writer's thread right before the bytes reach the process; false
/// drops the write, which then answers as cancelled.
pub type WriteGuard = Box<dyn FnOnce() -> bool + Send>;

/// One process's input queue and, while it has work, the thread that drains it.
#[derive(Default)]
pub(crate) struct TerminalWriter {
    /// The running thread's queue; `None` while no thread runs. Jobs are sent under this lock,
    /// so a retiring thread that finds its queue empty under it can never miss one.
    queue: Arc<Mutex<Option<mpsc::Sender<Job>>>>,
    queued: Arc<AtomicUsize>,
    /// Whether a writer thread runs; it clears this as it exits.
    alive: Arc<AtomicBool>,
    /// Set by [`Self::stop`]: no input is written or queued after it.
    stopped: Arc<AtomicBool>,
}

/// Clears the writer's `alive` flag however its thread ends.
struct Alive(Arc<AtomicBool>);

impl Drop for Alive {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

impl std::fmt::Debug for TerminalWriter {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("TerminalWriter")
            .field("queued", &self.queued.load(Ordering::Relaxed))
            .finish_non_exhaustive()
    }
}

/// A queued write. [`Self::wait`] reads its outcome; a write made with `cancel_on_drop` that
/// has not started is dropped with it.
pub(crate) struct PendingWrite {
    done: oneshot::Receiver<Result<(), TerminalError>>,
    cancel: CancellationToken,
    cancel_on_drop: bool,
}

impl PendingWrite {
    /// Drops the write unless the writer has already started it.
    pub(crate) fn cancel(&self) {
        self.cancel.cancel();
    }

    /// The write's outcome: written, failed, or cancelled before it started.
    pub(crate) async fn wait(&mut self) -> Result<(), TerminalError> {
        (&mut self.done).await.unwrap_or_else(|_| {
            Err(TerminalError::Io(
                "the terminal's input writer stopped".to_owned(),
            ))
        })
    }
}

impl Drop for PendingWrite {
    fn drop(&mut self) {
        if self.cancel_on_drop {
            self.cancel.cancel();
        }
    }
}

impl TerminalWriter {
    /// Queues `data` for `process` without waiting. Refused when the queue would pass
    /// [`MOST_QUEUED_INPUT_BYTES`], or when no writer thread can start.
    pub(crate) fn enqueue(
        &self,
        process: &Arc<dyn PtyProcess>,
        data: &str,
        cancel_on_drop: bool,
    ) -> Result<PendingWrite, TerminalError> {
        self.push(
            process,
            WritePayload::Text(data.to_owned()),
            cancel_on_drop,
            false,
            None,
        )
        .map(|pending| pending.expect("an unguarded write always queues"))
    }

    /// Queues raw `data` bytes for `process` without waiting (#461).
    pub(crate) fn enqueue_bytes(
        &self,
        process: &Arc<dyn PtyProcess>,
        data: Vec<u8>,
        cancel_on_drop: bool,
    ) -> Result<PendingWrite, TerminalError> {
        self.push(
            process,
            WritePayload::Bytes(data),
            cancel_on_drop,
            false,
            None,
        )
        .map(|pending| pending.expect("an unguarded write always queues"))
    }

    /// Queues `data` for `process` without waiting, checking `guard` on the writer's thread
    /// immediately before `process.write` so a cancelled lease cannot deliver a queued paste
    /// behind an earlier blocked write (#431).
    pub(crate) fn enqueue_guarded(
        &self,
        process: &Arc<dyn PtyProcess>,
        data: &str,
        cancel_on_drop: bool,
        guard: WriteGuard,
    ) -> Result<PendingWrite, TerminalError> {
        self.push(
            process,
            WritePayload::Text(data.to_owned()),
            cancel_on_drop,
            false,
            Some(guard),
        )
        .map(|pending| pending.expect("a non-exclusive write always queues"))
    }

    /// Queues raw `data` bytes for `process` with a pre-write cancellation guard (#461).
    pub(crate) fn enqueue_bytes_guarded(
        &self,
        process: &Arc<dyn PtyProcess>,
        data: Vec<u8>,
        cancel_on_drop: bool,
        guard: WriteGuard,
    ) -> Result<PendingWrite, TerminalError> {
        self.push(
            process,
            WritePayload::Bytes(data),
            cancel_on_drop,
            false,
            Some(guard),
        )
        .map(|pending| pending.expect("a non-exclusive write always queues"))
    }

    /// Queues `data` only when no input is queued or being written before it, and writes it only
    /// if `guard` still allows it on the writer's thread right before the write. `None` when
    /// earlier input is still pending; dropping the returned write drops it unless it started.
    pub(crate) fn enqueue_alone(
        &self,
        process: &Arc<dyn PtyProcess>,
        data: &str,
        guard: WriteGuard,
    ) -> Result<Option<PendingWrite>, TerminalError> {
        self.push(
            process,
            WritePayload::Text(data.to_owned()),
            true,
            true,
            Some(guard),
        )
    }

    fn push(
        &self,
        process: &Arc<dyn PtyProcess>,
        data: WritePayload,
        cancel_on_drop: bool,
        alone: bool,
        guard: Option<WriteGuard>,
    ) -> Result<Option<PendingWrite>, TerminalError> {
        let length = data.len();
        let mut queue = self
            .queue
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if self.stopped.load(Ordering::Acquire) {
            return Err(TerminalError::PublicationCancelled);
        }
        if alone && self.queued.load(Ordering::Acquire) != 0 {
            return Ok(None);
        }
        if self.queued.load(Ordering::Acquire) + length > MOST_QUEUED_INPUT_BYTES {
            return Err(TerminalInputError::queue_full().into());
        }
        if queue.is_none() {
            *queue = Some(self.start(Arc::clone(process))?);
        }
        let (done, receiver) = oneshot::channel();
        let cancel = CancellationToken::new();
        let job = Job {
            data,
            cancel: cancel.clone(),
            done,
            guard,
        };
        self.queued.fetch_add(length, Ordering::AcqRel);
        if let Err(mpsc::SendError(job)) = queue.as_ref().expect("a writer thread").send(job) {
            // The thread is gone (a panic in the PTY): start another for this job.
            let sender = self.start(Arc::clone(process))?;
            let _ = sender.send(job);
            *queue = Some(sender);
        }
        Ok(Some(PendingWrite {
            done: receiver,
            cancel,
            cancel_on_drop,
        }))
    }

    fn start(&self, process: Arc<dyn PtyProcess>) -> Result<mpsc::Sender<Job>, TerminalError> {
        let (sender, receiver) = mpsc::channel::<Job>();
        let queue = Arc::clone(&self.queue);
        let queued = Arc::clone(&self.queued);
        let stopped = Arc::clone(&self.stopped);
        self.alive.store(true, Ordering::Release);
        let alive = Alive(Arc::clone(&self.alive));
        std::thread::Builder::new()
            .name("terminal-input".to_owned())
            .spawn(move || {
                let _alive = alive;
                drain(&*process, &receiver, &queue, &queued, &stopped);
            })
            .map_err(|error| {
                self.alive.store(false, Ordering::Release);
                TerminalError::Io(format!("no terminal input writer: {error}"))
            })?;
        Ok(sender)
    }

    /// Stops the writer for good, when its process's terminal ends (close, exit, restart or
    /// shutdown). Input still queued is answered as cancelled, later input is refused, and
    /// the thread, with its hold on the process, ends as soon as any write in the kernel
    /// returns; the process's end makes that write fail. Nothing waits for it, so a write
    /// stuck in the kernel leaves only a detached thread.
    pub(crate) fn stop(&self) {
        let mut queue = self
            .queue
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.stopped.store(true, Ordering::Release);
        // The only sender outside the thread: dropping it disconnects the thread's queue.
        *queue = None;
    }

    /// Whether a writer thread is running.
    #[cfg(test)]
    pub(crate) fn thread_alive(&self) -> bool {
        self.alive.load(Ordering::Acquire)
    }
}

fn drain(
    process: &dyn PtyProcess,
    receiver: &mpsc::Receiver<Job>,
    queue: &Mutex<Option<mpsc::Sender<Job>>>,
    queued: &AtomicUsize,
    stopped: &AtomicBool,
) {
    loop {
        let job = match receiver.recv_timeout(IDLE) {
            Ok(job) => job,
            Err(mpsc::RecvTimeoutError::Disconnected) => return,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                let mut queue = queue
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                match receiver.try_recv() {
                    Ok(job) => job,
                    Err(_) => {
                        // Retire: the next write starts a new thread.
                        *queue = None;
                        return;
                    }
                }
            }
        };
        let Job {
            data,
            cancel,
            done,
            guard,
        } = job;
        let refused = || cancel.is_cancelled() || stopped.load(Ordering::Acquire);
        // The guard may wait for a lock: a write given up meanwhile is not made after it.
        let data_len = data.len();
        let result = if refused() || !guard.is_none_or(|guard| guard()) || refused() {
            Err(TerminalError::PublicationCancelled)
        } else {
            match &data {
                WritePayload::Text(text) => process.write(text).map_err(TerminalError::Io),
                WritePayload::Bytes(bytes) => process.write_bytes(bytes).map_err(TerminalError::Io),
            }
        };
        queued.fetch_sub(data_len, Ordering::AcqRel);
        let _ = done.send(result);
    }
}
